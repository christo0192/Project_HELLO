/**
 * An offline world for the candidate recording lane (lib/r1/meet/integrity/recording-lane.ts) on top of
 * the Meet video lane's world (r1-meet-video-world.ts): an in-memory integrity job store that behaves
 * like 0174 (registered running only, one running job per kind, finish once, the erase refusal) and
 * 0173's flag rules (the post-call link once, the status forward), a scripted read-only Recall port for
 * the per-participant list, a download that serves the parts JSON at its own link, and a fake watcher
 * that PLAYS the watcher: it PUTs the composite through the presigned part URLs into the real in-memory
 * R2 store; with `jobHeldBy` set it keeps every job on one machine, as the real app keeps a job in one
 * machine's memory. No network, no database, no real ids.
 */
import { createHash } from 'node:crypto';
import type { RecallBotRecording, RecallVideoSeparate } from '../../integrations/recall/types.js';
import type {
  R1IntegrityJob,
  R1IntegrityJobsStore,
  R1IntegrityLaneBooking,
  R1IntegrityLaneRecording,
  R1IntegrityReconcileFlag,
} from '../../lib/r1/meet/integrity/jobs-store.js';
import { createR1CandidateLane } from '../../lib/r1/meet/integrity/recording-lane.js';
import type { R1IntegrityCandidateRow } from '../../lib/r1/meet/integrity/store.js';
import type {
  R1CaptureStatus,
  R1ComposeRequest,
  R1ComposeStatus,
  R1PostcallRequest,
  R1PostcallStatus,
  R1WatchAnswer,
  R1WatchJobError,
  R1WatchJobsClient,
} from '../../lib/r1/meet/integrity/watch-client.js';
import { parseR1WatchMachineIds } from '../../lib/r1/meet/integrity/watch-client.js';
import { deleteAtRecall, type R1MeetVideoDeps, type R1MeetVideoDownload } from '../../lib/r1/recording/meet-video.js';
import { BOOKING, BOT, ROUND, SESSION, T0, createMeetVideoWorld } from './r1-meet-video-world.js';
import { box, mvhd, syntheticMp4 } from './r1-mp4-fixture.js';

export const RECORDING_ID = '7f155000-0000-4000-8000-005000000001';
export const PARTS_URL = 'https://us-west-2-recallai-production-bot-data.s3.amazonaws.com/parts.json?X-Amz-Signature=partsig';
export const PART_URL = (n: number): string => `https://us-west-2-recallai-production-bot-data.s3.amazonaws.com/p${n}.mp4?X-Amz-Signature=p${n}sig`;
export const WATCH_SECRET = 'w'.repeat(40);
export const AUDIO_KEY = `r1/${ROUND}/${SESSION}/audio.ogg`;

function tkhd(width: number, height: number): Buffer {
  const p = Buffer.alloc(84);
  p.writeUInt32BE(width << 16, 76);
  p.writeUInt32BE(height << 16, 80);
  return box('tkhd', p);
}
function hdlr(type: string): Buffer {
  const p = Buffer.alloc(24);
  p.write(type, 8, 'latin1');
  return box('hdlr', p);
}

/** A synthetic MP4 with a video track and, unless told otherwise, a sound track. */
export function syntheticAvMp4(mdatBytes: number, opts: { audio?: boolean; width?: number; height?: number; seconds?: number } = {}): Buffer {
  const traks = [box('trak', Buffer.concat([tkhd(opts.width ?? 1280, opts.height ?? 720), box('mdia', hdlr('vide'))]))];
  if (opts.audio !== false) traks.push(box('trak', Buffer.concat([tkhd(0, 0), box('mdia', hdlr('soun'))])));
  const moov = box('moov', Buffer.concat([mvhd(1000, (opts.seconds ?? 1200) * 1000), ...traks]));
  return Buffer.concat([box('ftyp', Buffer.from('isom0000isomiso2', 'latin1')), box('mdat', Buffer.alloc(mdatBytes, 9)), moov]);
}

export interface PartSpec { participantId: number; isHost?: boolean; type?: 'webcam' | 'screenshare'; host?: string }

/** Recall's parts JSON, names and emails included (the lane must never keep them). */
export function partsJson(parts: readonly PartSpec[]): Buffer {
  return Buffer.from(JSON.stringify(parts.map((part, i) => ({
    id: `part-${i}`,
    participant: { id: part.participantId, name: `Person Name ${i}`, is_host: part.isHost ?? false, platform: 'google_meet', extra_data: null, email: `person${i}@example.test` },
    start_timestamp: { absolute: new Date(T0 + i * 1000).toISOString(), relative: i },
    duration: 600.5,
    type: part.type ?? 'webcam',
    download_url: part.host === undefined ? PART_URL(i + 1) : `https://${part.host}/p${i + 1}.mp4`,
  }))), 'utf8');
}

export function createCandidateLaneWorld(opts: { videoSource?: 'candidate' | 'speaker' | null; integrity?: string; postcall?: string } = {}) {
  const w = createMeetVideoWorld();
  w.download.bytes = syntheticMp4(2 * 1024 * 1024);
  const env: NodeJS.ProcessEnv = {
    // Bots are created for the candidate source (M044 A6 N1: with the source unset the lane reads nothing).
    R1_MEET_VIDEO_SOURCE: 'candidate',
    R1_WATCH_URL: 'https://watch.example.test',
    R1_WATCH_INBOUND_SECRET: WATCH_SECRET,
    ...(opts.integrity === undefined ? {} : { R1_MEET_INTEGRITY: opts.integrity }),
    ...(opts.postcall === undefined ? {} : { R1_MEET_INTEGRITY_POSTCALL: opts.postcall }),
  };
  let ids = 0;
  const newId = (): string => `7f155000-0000-4000-8000-0060${String(++ids).padStart(8, '0')}`;

  // ── Integrity data ────────────────────────────────────────────────────────────────────────────
  const booking: { value: R1IntegrityLaneBooking | null } = {
    value: { id: BOOKING, status: 'completed', recallBotId: null, staffTrial: true, videoSource: opts.videoSource === undefined ? 'candidate' : opts.videoSource },
  };
  const map: R1IntegrityCandidateRow[] = [];
  const recording: { value: R1IntegrityLaneRecording | null } = {
    value: { status: 'ready', deleteRequested: false, bucket: 'ik-r1-recordings', prefix: `r1/${ROUND}/${SESSION}/`, audioKey: AUDIO_KEY, audioEtag: '"a"', startedAtMs: T0 + 1500 },
  };
  const jobs: Array<R1IntegrityJob & { content?: string | null; offsetFileMs?: number; coverageVideoS?: number; coverageAudioS?: number;
    offsetFileConfidence?: string; offsetAudioMs?: number; offsetAudioConfidence?: string; source?: string }> = [];
  const flags: Array<R1IntegrityReconcileFlag & { flag8: string }> = [];
  const storeCalls: string[] = [];
  const jobsStore: R1IntegrityJobsStore = {
    async booking() { storeCalls.push('booking'); return booking.value; },
    async candidateMap() { storeCalls.push('candidateMap'); return [...map]; },
    async recording() { storeCalls.push('recording'); return recording.value; },
    async storedRules() { return null; },
    async register(job) {
      storeCalls.push(`register:${job.kind}`);
      const rec = recording.value;
      if (rec !== null && (rec.status === 'deleted' || rec.deleteRequested)) return 'erased';
      if (jobs.some((j) => j.sessionId === job.sessionId && j.kind === job.kind && (j.status === 'running' || j.attempt === job.attempt))) return 'conflict';
      jobs.push({ ...job, status: 'running', polls: 0, error: null, finishedAt: null, updatedAt: job.startedAt, withVideo: job.kind === 'post_call' ? job.withVideo : false });
      return 'ok';
    },
    async get(id) { const j = jobs.find((x) => x.id === id); return j ? { ...j } : null; },
    async jobs(sessionId, kind) { return jobs.filter((j) => j.sessionId === sessionId && j.kind === kind).sort((a, b) => a.attempt - b.attempt).map((j) => ({ ...j })); },
    async setPolls(id, polls) { const j = jobs.find((x) => x.id === id); if (j && polls > j.polls) Object.assign(j, { polls: Math.min(polls, 100) }); },
    async finish(id, finish, at) {
      const j = jobs.find((x) => x.id === id);
      if (!j || j.status !== 'running') return false;
      Object.assign(j, { status: finish.status, error: finish.error, finishedAt: at, content: finish.content ?? null,
        offsetFileMs: finish.offsetFileMs, coverageVideoS: finish.coverageVideoS, coverageAudioS: finish.coverageAudioS,
        offsetFileConfidence: finish.offsetFileConfidence, offsetAudioMs: finish.offsetAudioMs,
        offsetAudioConfidence: finish.offsetAudioConfidence, source: finish.source });
      return true;
    },
    async staleRunning() { storeCalls.push('staleRunning'); return [...new Set(jobs.filter((j) => j.status === 'running').map((j) => j.sessionId))]; },
    async staleComposing() { storeCalls.push('staleComposing'); return [...w.rows.values()].filter((r) => r.status === 'composing').map((r) => String(r.session_id)); },
    async sessionFlags(sessionId) { return flags.filter((f) => sessionId === SESSION).map((f) => ({ ...f })); },
    async linkPostCall(flagId, detectionId) {
      const f = flags.find((x) => x.id === flagId);
      if (!f || f.postCallDetectionId !== null || !['none', 'pending'].includes(f.postCallStatus)) return false;
      if (flags.some((x) => x.postCallDetectionId === detectionId)) return false;
      Object.assign(f, { postCallDetectionId: detectionId, postCallStatus: 'confirmed' });
      return true;
    },
    async setPostCallStatus(flagId, from, to) {
      const f = flags.find((x) => x.id === flagId);
      if (!f || !from.includes(f.postCallStatus)) return false;
      Object.assign(f, { postCallStatus: to });
      return true;
    },
  };

  // ── Recall (read-only) ────────────────────────────────────────────────────────────────────────
  const separateCalls: string[] = [];
  const separate: { list: RecallVideoSeparate | Error; recording: RecallBotRecording | Error } = {
    list: { count: 1, status: 'done', downloadUrl: PARTS_URL, format: 'mp4' },
    recording: { id: BOT, recordingId: RECORDING_ID },
  };
  const candidateRecall = {
    async getBotRecording(id: string) { separateCalls.push(`recording:${id}`); if (separate.recording instanceof Error) throw separate.recording; return separate.recording; },
    async listVideoSeparate(id: string) { separateCalls.push(`separate:${id}`); if (separate.list instanceof Error) throw separate.list; return separate.list; },
  };
  const parts = { json: partsJson([{ participantId: 101 }]), status: 200 };
  const download: R1MeetVideoDownload = async (url, signal) => {
    if (url === PARTS_URL) {
      const bytes = parts.json;
      return {
        status: parts.status, contentLength: bytes.length,
        body: parts.status === 200 ? (async function* () { yield new Uint8Array(bytes); })() : null,
      };
    }
    return w.deps.download(url, signal);
  };

  // ── The watcher ───────────────────────────────────────────────────────────────────────────────
  const watcher = {
    composeBodies: [] as R1ComposeRequest[],
    composeMachines: [] as Array<string | null>,
    postcallMachines: [] as Array<string | null>,
    postcallBodies: [] as R1PostcallRequest[],
    captureDeletes: [] as Array<string | null>,
    startError: [] as R1WatchJobError[],
    /** What each compose status poll answers, in order; empty = `running`. */
    composeScript: [] as Array<'running' | 'failed' | 'done' | R1WatchJobError>,
    postcallScript: [] as Array<'running' | 'failed' | 'done' | R1WatchJobError>,
    composite: syntheticAvMp4(3 * 1024 * 1024),
    compositeContent: 'composite_source' as 'composite_source' | 'composite_360',
    lieAboutSha: false,
    postcallResult: { coverage: { videoS: 1500, audioS: 1500, eyesSmallFrames: 3 }, offsetFileMs: 240, offsetFileConfidence: 'good' as const,
      offsetAudioMs: -35, offsetAudioConfidence: 'low' as const, source: 'file' as const },
    configured: true,
    /** R23: which machine (null = the base URL) holds the capture; undefined = none. */
    captureHeldBy: null as string | null | undefined,
    captureAsks: [] as Array<string | null>,
    /** Every job status call, in the order it was made. */
    statusAsks: [] as Array<{ kind: 'compose' | 'post_call'; jobId: string; machine: string | null }>,
    /**
     * Which machine (null = the base URL) holds the jobs. Undefined (the default): every status call plays
     * the script. Set: a call to any other machine answers `not_found` and leaves the script alone.
     */
    jobHeldBy: undefined as string | null | undefined,
    /** A machine listed here answers this error to a status call and leaves the script alone. */
    machineError: new Map<string, R1WatchJobError>(),
  };
  const ok = <T>(value: T): R1WatchAnswer<T> => ({ ok: true, value });
  const fail = (error: R1WatchJobError): R1WatchAnswer<never> => ({ ok: false, error });
  /** What one status call answers before the script is read, or null when the script plays. */
  const statusGate = (kind: 'compose' | 'post_call', jobId: string, machine: string | null): R1WatchAnswer<never> | null => {
    watcher.statusAsks.push({ kind, jobId, machine });
    // As the real client: nothing is sent while unconfigured.
    if (!watcher.configured) return fail('unconfigured');
    const error = machine === null ? undefined : watcher.machineError.get(machine);
    if (error !== undefined) return fail(error);
    if (watcher.jobHeldBy !== undefined && watcher.jobHeldBy !== machine) return fail('not_found');
    return null;
  };
  const watchClient: R1WatchJobsClient = {
    configured: () => watcher.configured,
    // As the real client: the parsed R1_WATCH_MACHINE_IDS, or [null] (the base URL once); [] while unconfigured.
    machines: () => {
      const listed = parseR1WatchMachineIds(env.R1_WATCH_MACHINE_IDS);
      if (!watcher.configured || !listed.ok) return [];
      return listed.ids.length > 0 ? listed.ids : [null];
    },
    async startCompose(body, machine) {
      watcher.composeBodies.push(body);
      watcher.composeMachines.push(machine);
      const error = watcher.startError.shift();
      return error === undefined ? ok(null) : fail(error);
    },
    async composeStatus(jobId, machine): Promise<R1WatchAnswer<R1ComposeStatus>> {
      const gate = statusGate('compose', jobId, machine);
      if (gate !== null) return gate;
      const next = watcher.composeScript.shift() ?? 'running';
      if (next === 'running') return ok({ status: 'running', error: null, result: null });
      if (next === 'failed') return ok({ status: 'failed', error: 'capture_short', result: null });
      if (next !== 'done') return fail(next);
      // Play the watcher: PUT the composite through the presigned part URLs it was given.
      const body = watcher.composeBodies.at(-1)!;
      const file = watcher.composite;
      const out: Array<{ n: number; etag: string }> = [];
      for (let at = 0, n = 1; at < file.length; at += body.upload.part_bytes, n += 1) {
        const response = await w.r2.httpFetch(body.upload.part_urls[n - 1]!, { method: 'PUT', body: file.subarray(at, at + body.upload.part_bytes) });
        out.push({ n, etag: response.headers.get('etag') ?? '' });
      }
      const sha256 = watcher.lieAboutSha ? 'f'.repeat(64) : createHash('sha256').update(file).digest('hex');
      return ok({ status: 'done', error: null, result: { content: watcher.compositeContent, bytes: file.length, sha256, durationMs: 1_200_000, width: 1280, height: 720, parts: out } });
    },
    async startPostcall(body, machine) {
      watcher.postcallBodies.push(body);
      watcher.postcallMachines.push(machine);
      const error = watcher.startError.shift();
      return error === undefined ? ok(null) : fail(error);
    },
    async postcallStatus(jobId, machine): Promise<R1WatchAnswer<R1PostcallStatus>> {
      const gate = statusGate('post_call', jobId, machine);
      if (gate !== null) return gate;
      const next = watcher.postcallScript.shift() ?? 'running';
      if (next === 'running') return ok({ status: 'running', error: null, result: null });
      if (next === 'failed') return ok({ status: 'failed', error: 'decode_failed', result: null });
      if (next !== 'done') return fail(next);
      return ok({ status: 'done', error: null, result: watcher.postcallResult });
    },
    async deleteCapture(_bookingId, machine) { watcher.captureDeletes.push(machine); return ok(null); },
    async captureStatus(_bookingId, machine): Promise<R1WatchAnswer<R1CaptureStatus>> {
      watcher.captureAsks.push(machine);
      const held = watcher.captureHeldBy !== undefined && watcher.captureHeldBy === machine;
      return ok({ held, live: false, webcamS: held ? 1400 : 0, shareS: 0, complete: held, machine: machine ?? 'a1b2c3d4e5f607' });
    },
  };

  // The worker's audio, stored where the recording row says.
  void w.r2.putObject(AUDIO_KEY, Buffer.from('OggS-audio'), 'audio/ogg');

  const candidate = createR1CandidateLane({
    rows: w.deps.rows,
    jobs: jobsStore,
    storage: w.deps.storage,
    recall: () => candidateRecall,
    download,
    watcher: watchClient,
    deleteAtRecall: (row) => deleteAtRecall(w.deps, row),
    env: () => env,
    now: w.deps.now,
    log: w.deps.log,
    newId,
  });
  const deps: R1MeetVideoDeps = { ...w.deps, candidate };
  return { ...w, deps, env, booking, map, recording, jobs, flags, jobsStore, storeCalls, separate, separateCalls, parts, watcher, candidate };
}
