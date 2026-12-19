/**
 * The candidate recording lane (M044 A4; design 1.3 "Multi-person handling", 1.5, 1.8, contracts 4.4 to
 * 4.6, ruling R15), plugged into the Meet video lane (lib/r1/recording/meet-video.ts) as its optional
 * `candidate` port. For every row whose booking's bot did NOT record the candidate source it answers
 * `speaker` and today's copy runs exactly as before; with `R1_MEET_INTEGRITY` off its `settled` step
 * reads nothing and answers today's result.
 *
 * PLAN (a candidate-source row whose mixed MP4 is done at Recall):
 *   1. Recall's per-participant video list (`video_separate`, after the call): the bot's recording id,
 *      the list's status, then its parts JSON through the same download port and host allow-list as
 *      the mixed file (meet-video-facts.ts). Still being made: wait (5 min), at most 6 h from Recall's
 *      recording start (else the row's opening), then it counts as unavailable. These waits, the
 *      worker-audio wait and a booking or map read that failed give their claim back (M044 A6), so they
 *      never spend the row's 12 attempts. The participants' names and emails in that JSON are never read
 *      (recall/client.ts parseRecallVideoSeparateParts).
 *   2. Classification. With a candidate map (0173) that names a candidate: multi-person when any webcam
 *      or screen-share part belongs to a participant whose latest role is `other` or `host`, or who is
 *      not in the map at all (a person on camera nobody classified is never assumed to be the
 *      candidate); `provisional` (the candidate's own rejoin, until matched) is not. Without one
 *      (integrity off, or the watcher never connected): more than one participant with video is
 *      multi-person, and the candidate is the only non-host among them. `classified_by` says which.
 *      Without the parts list: the map alone (anyone `other` or `host` makes it multi-person); with
 *      neither, the call cannot be classified.
 *   3. One person: copy the mixed file exactly as today, `content = mixed_single`.
 *      Multi-person (alert `r1_meet_video_multi_person`): with `R1_MEET_MULTI_PERSON_VIDEO=mixed`, copy
 *      it as today with `content = mixed_multi`; by default (`candidate`) never copy it: compose.
 *   4. THE MIXED-FILE FALLBACK (M044 A6, the orchestrator's ruling: a Meet interview never ends with no
 *      stored video while Recall has a usable mixed MP4). Whenever the candidate-only file cannot be made
 *      (the call cannot be classified, its candidate is unknown, no watcher is configured, no worker
 *      audio, a compose that fails for good, or the list never came within its 6 h) Recall's mixed MP4 is
 *      stored exactly as today with `content = mixed_multi` (other people may be visible),
 *      `classified_by` = what the decision was made from (`unclassified` when nothing could say), and
 *      ONE alert `r1_meet_video_mixed_fallback` whose type is the reason. A compose that fails for good
 *      aborts its upload, puts the row back to `awaiting` with that content decided, and the next run
 *      copies the mixed file.
 *
 * COMPOSE (the row turns `composing`; every later run is ONE poll, a minute apart, never a long wait):
 *   - a multipart upload to the row's key (`r1/<round>/<session>/meet-video.mp4`), a registered compose
 *     job, then `POST /v1/compose` with presigned part PUTs (16 MiB parts, enough for the 2 GiB cap), a
 *     presigned GET of the worker's stereo OGG, the candidate's own Recall parts as `fallback_parts`, and
 *     the worker audio's first-sample time (`audio_started_at_ms`, R22; `av_offset_ms` is the calibration
 *     constant 0); all links live 30 minutes and are Secret-class (never logged, stored or returned).
 *     The job goes to the machine that says it holds the capture (`GET /v1/capture/<booking>` on each
 *     machine of R1_WATCH_MACHINE_IDS, or once on the base URL; R23) with `fly-force-instance-id`; when
 *     none does, through any machine, to compose from the 360p parts. Neither a capture nor a part: no
 *     job (failed `compose_no_inputs`).
 *   - JOB POLLS (2026-12-14): a job lives in one machine's memory. A job pinned to a listed machine is
 *     asked on that machine; while no machine ids are listed, through the base URL once. A job started
 *     through the proxy (no machine id, or an id no longer listed) is asked on EVERY listed machine side
 *     by side: the first machine that knows it answers, and it is `not_found` (the watcher lost it) only
 *     when every machine says so; any other failure means poll again. Before this, a status call that
 *     the proxy sent to the other machine read as a lost job (three tries recorded `watcher_lost` for one
 *     call although the watcher finished each). Known limits: a listed id that keeps failing (a stale id)
 *     means a truly lost job is never `watcher_lost`; it ends on the poll budget (`compose_timeout`,
 *     `postcall_timeout`) instead, and the pre-wake alerts on stale ids. And a RUNNING machine that is
 *     missing from R1_WATCH_MACHINE_IDS is never asked: a job the proxy started on it reads as
 *     `watcher_lost`, so the list must name every machine of the watcher app (the setup script does).
 *   - at most 12 polls across every try (a failed start counts as one), at most 3 tries; only a start
 *     that did not reach the watcher, or a job the watcher lost, is tried again.
 *   - done: complete the upload with the reported etags (or find it already complete), HEAD it (the
 *     bytes must be the reported size), read it back once to hash it (the sha256 must be the reported
 *     one) and scan its MP4 facts: an MP4 with a video AND a sound track, or nothing is stored. Then
 *     `ready` with `content` from the job, the Recall-side delete, the capture delete.
 *   - failed, out of polls, refused, or the watcher unreachable: the mixed-file fallback (PLAN 4).
 *   - the recording erased or asked to be, at any point: the upload is aborted, the job ends `erased`,
 *     the row ends `none` (the erase trigger may already have made it `deleted`), the capture goes.
 *
 * SETTLED (every run that ended, and every run on a settled row), only while `R1_MEET_INTEGRITY` is on
 * and the booking's effective mode is not off:
 *   - a run that just settled asks the watcher to delete its capture (contracts 4.6; best effort, every
 *     machine of `R1_WATCH_MACHINE_IDS` when set);
 *   - with `R1_MEET_INTEGRITY_POSTCALL` on: the post-call pass (postcall.ts, contracts 4.4 and 1.5 R19,
 *     R20). Started once the worker's audio is stored (or known absent): `video_url` only for a
 *     candidate-only file (mixed_single or a composite); a candidate-source call whose stored file is not
 *     candidate-only (mixed_multi, or none) hands over `candidate_only_inputs` (whether a machine holds
 *     the capture, and the candidate's own Recall parts) instead; a speaker-view file is never handed
 *     over (it may show Lexy's tile). At least one of the stored video and the worker audio, or no job.
 *     Polled a minute apart (at most 12 polls per try, 3 tries), on the machines as COMPOSE's JOB POLLS
 *     says (a job started with no machine id, as every candidate-only file's is, is asked on every listed
 *     machine and is lost only when every machine says `not_found`); then the coverage, both measured
 *     offsets and the source are kept on the job row and the live flags are reconciled.
 *
 * Nothing here changes a status, a score or a verdict. Logs: closed words and bounded buckets only.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { RecallBotMedia, RecallBotRecording, RecallVideoSeparate, RecallVideoSeparatePart } from '../../../../integrations/recall/types.js';
import { parseRecallVideoSeparateParts } from '../../../../integrations/recall/client.js';
import { isUnderPrefix } from '../../recording/keys.js';
import {
  R1_MEET_VIDEO_MAX_BYTES,
  R1_MEET_VIDEO_NOT_READY_AFTER_MS,
  R1_MEET_VIDEO_PART_BYTES,
  r1MeetVideoKey,
  type R1MeetVideoCandidateLane,
  type R1MeetVideoDownload,
  type R1MeetVideoLog,
  type R1MeetVideoPlan,
  type R1MeetVideoResult,
} from '../../recording/meet-video.js';
import { createMp4TrackScanner, r1MeetVideoFactsBuckets, r1MeetVideoHostAllowed, r1MeetVideoHostClass } from '../../recording/meet-video-facts.js';
import type { R1MeetVideoRow, R1MeetVideoStore } from '../../recording/meet-video-store.js';
import type { R1ObjectStore } from '../../recording/store.js';
import type { R1IntegrityJob, R1IntegrityJobsStore, R1IntegrityLaneBooking, R1IntegrityLaneRecording } from './jobs-store.js';
import { finalizeR1PostCallCoverage, markR1PostCallPending } from './postcall.js';
import { R1_INTEGRITY_SETTINGS_INVALID, r1IntegrityRulesForWatcher, resolveR1IntegrityRules } from './rules.js';
import type { R1IntegrityCandidateRow } from './store.js';
import { r1MeetVideoSourceSwitch } from '../video-config.js';
import { R1_MEET_INTEGRITY_POSTCALL_INVALID, R1_MEET_INTEGRITY_SWITCH_INVALID, r1IntegrityEffectiveMode, r1IntegrityPostcallSwitch, r1IntegritySwitch } from './switch.js';
import type { R1ComposeRequest, R1ComposeStatus, R1PostcallRequest, R1WatchAnswer, R1WatchJobsClient, R1WatchPart } from './watch-client.js';

export const R1_LANE_POLL_SECONDS = 60;
export const R1_LANE_WAIT_SECONDS = 300;
export const R1_COMPOSE_MAX_POLLS = 12;
export const R1_COMPOSE_MAX_TRIES = 3;
export const R1_POSTCALL_MAX_POLLS = 12;
export const R1_POSTCALL_MAX_TRIES = 3;
/** Every link handed to the watcher lives this long (the 12-poll window plus slack). */
export const R1_WATCH_LINK_TTL_SEC = 30 * 60;
/** The composite's part size: R2 needs every part but the last the SAME size (as the copy). */
export const R1_COMPOSE_PART_BYTES = R1_MEET_VIDEO_PART_BYTES;
/** Enough part PUTs for the owner's 2 GiB cap. */
export const R1_COMPOSE_PART_URLS = Math.ceil(R1_MEET_VIDEO_MAX_BYTES / R1_COMPOSE_PART_BYTES);
export const R1_PARTS_JSON_MAX_BYTES = 1024 * 1024;
/** The per-participant list, and the worker's audio, are waited for this long from the row's opening. */
export const R1_LANE_INPUT_WAIT_MS = R1_MEET_VIDEO_NOT_READY_AFTER_MS;
/** A composing row or running job untouched this long gets its run again (the sweep). */
export const R1_LANE_REDRIVE_AFTER_MS = 10 * 60 * 1000;
export const R1_LANE_SWEEP_BATCH = 25;

export const R1_MEET_MULTI_PERSON_VIDEO_INVALID = 'r1_meet_multi_person_video_invalid';
/** M044 A6: the one alert of the mixed-file fallback (type = the closed reason). */
export const R1_MEET_VIDEO_MIXED_FALLBACK = 'r1_meet_video_mixed_fallback';

/** The closed log categories of this lane. */
export const R1_CANDIDATE_LANE_LOGS = Object.freeze({
  multiPerson: 'r1_meet_video_multi_person',
  partsUnavailable: 'r1_meet_video_parts_unavailable',
  composeStarted: 'r1_meet_video_compose_started',
  composed: 'r1_meet_video_composed',
  mixedFallback: R1_MEET_VIDEO_MIXED_FALLBACK,
  captureDeleteFailed: 'r1_integrity_capture_delete_failed',
  postcallStarted: 'r1_integrity_postcall_started',
  postcallDone: 'r1_integrity_postcall_done',
  postcallFailed: 'r1_integrity_postcall_failed',
  postcallSkipped: 'r1_integrity_postcall_skipped',
  /**
   * A0 P7: a post-call job started with video but no worker audio (its speech-gated rules cannot be
   * re-detected; type = `video` or `inputs`). Closed words only: no id, time or URL.
   */
  postcallAudioMissing: 'postcall_audio_missing',
  /** A job started through Fly's proxy was found by asking each listed machine (type = kind and end). */
  jobFoundByAsking: 'r1_integrity_job_found_by_asking',
} as const);

const SETTING_NAME = 'R1_MEET_MULTI_PERSON_VIDEO';

/**
 * `R1_MEET_MULTI_PERSON_VIDEO` (owner question Q1; one setting, default candidate-only):
 *   unset, blank, `candidate`   a call where another person was on camera stores the candidate only
 *   `mixed`                     it stores Recall's mixed file, other people visible (`mixed_multi`)
 *   anything else               `candidate` (the owner's ruling), with the closed alert
 *                               `r1_meet_multi_person_video_invalid`
 */
export function r1MeetMultiPersonVideo(env: NodeJS.ProcessEnv): { readonly setting: 'candidate' | 'mixed'; readonly invalid: boolean } {
  // Read by name like switch.ts `readWord` (the Meet env fence: only meet/config.ts reads Meet
  // variables as properties); a throwing getter reads as invalid.
  let raw: unknown;
  try { raw = env[SETTING_NAME]; } catch { raw = 0; }
  if (raw === undefined || raw === null) return { setting: 'candidate', invalid: false };
  if (typeof raw !== 'string') return { setting: 'candidate', invalid: true };
  const word = raw.trim().toLowerCase();
  if (word === '' || word === 'candidate') return { setting: 'candidate', invalid: false };
  if (word === 'mixed') return { setting: 'mixed', invalid: false };
  return { setting: 'candidate', invalid: true };
}

/** The Recall calls this lane makes (read-only). */
export interface R1CandidateRecallPort {
  getBotRecording(botId: string): Promise<RecallBotRecording>;
  listVideoSeparate(recordingId: string): Promise<RecallVideoSeparate>;
}

export interface R1CandidateLaneDeps {
  readonly rows: R1MeetVideoStore;
  readonly jobs: R1IntegrityJobsStore;
  readonly storage: () => { readonly store: R1ObjectStore; readonly bucket: string } | null;
  readonly recall: () => R1CandidateRecallPort | null;
  readonly download: R1MeetVideoDownload;
  readonly watcher: R1WatchJobsClient;
  /** meet-video.ts deleteAtRecall, bound to the lane's deps. */
  readonly deleteAtRecall: (row: R1MeetVideoRow) => Promise<boolean>;
  readonly env: () => NodeJS.ProcessEnv;
  readonly now: () => number;
  readonly log: R1MeetVideoLog;
  readonly newId?: () => string;
}

/** What the classification concluded (pure; exported for the tests). */
export interface R1CallClassification {
  /** False: neither the parts nor the map can say (the call cannot be classified). */
  readonly known: boolean;
  readonly multi: boolean;
  readonly basis: 'candidate_map' | 'recall_parts';
  /** The participant ids that are the candidate (empty: unknown). */
  readonly candidateIds: ReadonlySet<number>;
}

/** Design 1.5 step 2 (see the header). Pure. */
export function classifyR1MeetCall(
  parts: readonly Pick<RecallVideoSeparatePart, 'participantId' | 'isHost'>[] | null,
  map: readonly R1IntegrityCandidateRow[],
): R1CallClassification {
  const role = new Map(map.map((row) => [row.participantId, row.role]));
  const mapped = new Set(map.filter((row) => row.role === 'candidate').map((row) => row.participantId));
  if (mapped.size > 0) {
    const multi = parts !== null
      ? parts.some((part) => {
        const r = role.get(part.participantId);
        return r === undefined || r === 'other' || r === 'host';
      })
      : map.some((row) => row.role === 'other' || row.role === 'host');
    return Object.freeze({ known: true, multi, basis: 'candidate_map', candidateIds: mapped });
  }
  if (parts === null) return Object.freeze({ known: false, multi: false, basis: 'recall_parts', candidateIds: new Set<number>() });
  const withVideo = new Set(parts.map((part) => part.participantId));
  if (withVideo.size <= 1) return Object.freeze({ known: true, multi: false, basis: 'recall_parts', candidateIds: withVideo });
  const nonHost = new Set(parts.filter((part) => part.isHost !== true).map((part) => part.participantId));
  return Object.freeze({ known: true, multi: true, basis: 'recall_parts', candidateIds: nonHost.size === 1 ? nonHost : new Set<number>() });
}

type PartsRead =
  | { readonly kind: 'parts'; readonly parts: readonly RecallVideoSeparatePart[] }
  | { readonly kind: 'wait'; readonly code: string }
  | { readonly kind: 'unavailable'; readonly reason: string };

type AudioRead =
  | { readonly kind: 'ok'; readonly recording: R1IntegrityLaneRecording; readonly key: string }
  | { readonly kind: 'wait' }
  | { readonly kind: 'erased' }
  | { readonly kind: 'none' };

const done = (code: string): R1MeetVideoResult => Object.freeze({ outcome: 'done' as const, code });
const defer = (code: string, delaySeconds: number): R1MeetVideoResult => Object.freeze({ outcome: 'defer' as const, code, delaySeconds });
const SPEAKER: R1MeetVideoPlan = Object.freeze({ kind: 'speaker' });
const SETTLED = new Set(['ready', 'none', 'failed']);
const RECORDING_IN_PROGRESS = new Set(['preparing', 'uploading', 'finishing']);

export function createR1CandidateLane(deps: R1CandidateLaneDeps): R1MeetVideoCandidateLane {
  const newId = deps.newId ?? randomUUID;
  const nowIso = (): string => new Date(deps.now()).toISOString();
  /**
   * M044 A6: how long the inputs (the per-participant list, the worker audio) have been waited for:
   * from Recall's recording start when known (the media, else the row), else from the row's opening.
   */
  const inputAgeMs = (row: R1MeetVideoRow, media: RecallBotMedia | null = null): number => {
    for (const at of [media?.recordingStartedAt ?? null, row.recording_started_at, row.created_at]) {
      const ms = at === null ? Number.NaN : Date.parse(at);
      if (Number.isFinite(ms)) return deps.now() - ms;
    }
    return 0;
  };
  /** A wait within the inputs' deadline gives its claim back (meet-video.ts `later`, M044 A6). */
  const inputWait = (row: R1MeetVideoRow, media: RecallBotMedia | null, code: string): R1MeetVideoPlan =>
    ({ kind: 'wait', code, seconds: R1_LANE_WAIT_SECONDS, free: inputAgeMs(row, media) < R1_LANE_INPUT_WAIT_MS });
  /**
   * A booking, map or audio read that failed: a free wait within the inputs' deadline; past it the
   * mixed-file fallback (PLAN 4), never a row that ends with no video while Recall has the mixed file.
   */
  const readFailed = (row: R1MeetVideoRow, media: RecallBotMedia): R1MeetVideoPlan =>
    (inputAgeMs(row, media) < R1_LANE_INPUT_WAIT_MS
      ? inputWait(row, media, 'candidate_lane_unavailable')
      : mixedFallback('candidate_lane_unavailable', 'unclassified'));
  /** PLAN 4: Recall's mixed file as `mixed_multi`, with ONE alert naming why. */
  const mixedFallback = (reason: string, classifiedBy: 'candidate_map' | 'recall_parts' | 'unclassified'): R1MeetVideoPlan => {
    deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.mixedFallback, error_type: reason });
    return { kind: 'copy', content: 'mixed_multi', classifiedBy };
  };

  // ── Inputs ──────────────────────────────────────────────────────────────────────────────────────

  /** Recall's per-participant parts of the row's bot (see the header, PLAN 1). Never throws. */
  async function readParts(row: R1MeetVideoRow, media: RecallBotMedia | null = null): Promise<PartsRead> {
    const recall = deps.recall();
    if (recall === null) return { kind: 'wait', code: 'unconfigured' };
    const pending = (code: string): PartsRead => (inputAgeMs(row, media) >= R1_LANE_INPUT_WAIT_MS ? { kind: 'unavailable', reason: 'parts_timeout' } : { kind: 'wait', code });
    let list: RecallVideoSeparate;
    try {
      const recording = await recall.getBotRecording(row.recall_bot_id);
      if (recording.recordingId === null) return { kind: 'unavailable', reason: 'parts_no_recording' };
      list = await recall.listVideoSeparate(recording.recordingId);
    } catch {
      return pending('recall_unavailable');
    }
    if (list.status === 'failed' || list.status === 'deleted') return { kind: 'unavailable', reason: 'parts_failed' };
    if (list.count === 0 || list.status !== 'done' || list.downloadUrl === null) return pending('parts_pending');
    const hostClass = r1MeetVideoHostClass(list.downloadUrl);
    if (!r1MeetVideoHostAllowed(hostClass)) {
      deps.log.error({ error_category: 'r1_meet_video_host_not_allowed', error_type: `parts_${hostClass}` });
      return { kind: 'unavailable', reason: 'parts_host_not_allowed' };
    }
    const controller = new AbortController();
    let response: Awaited<ReturnType<R1MeetVideoDownload>>;
    try {
      response = await deps.download(list.downloadUrl, controller.signal);
    } catch {
      return pending('parts_download_unavailable');
    }
    if (response.refusedHost !== undefined) {
      deps.log.error({ error_category: 'r1_meet_video_host_not_allowed', error_type: `parts_redirect_${response.refusedHost}` });
      return { kind: 'unavailable', reason: 'parts_host_not_allowed' };
    }
    if (response.status !== 200 || response.body === null) return pending(`parts_http_${response.status >= 500 ? '5xx' : 'other'}`);
    if (response.contentLength !== null && response.contentLength > R1_PARTS_JSON_MAX_BYTES) {
      controller.abort();
      return { kind: 'unavailable', reason: 'parts_too_large' };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > R1_PARTS_JSON_MAX_BYTES) {
          controller.abort();
          return { kind: 'unavailable', reason: 'parts_too_large' };
        }
        chunks.push(Buffer.from(chunk));
      }
    } catch {
      return pending('parts_download_interrupted');
    }
    let json: unknown;
    try {
      json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return { kind: 'unavailable', reason: 'parts_malformed' };
    }
    const parts = parseRecallVideoSeparateParts(json);
    return parts === null ? { kind: 'unavailable', reason: 'parts_malformed' } : { kind: 'parts', parts };
  }

  /** The attempt's stored worker audio (the stereo OGG). */
  async function readAudio(row: R1MeetVideoRow, media: RecallBotMedia | null = null): Promise<AudioRead> {
    const recording = await deps.jobs.recording(row.session_id);
    if (recording === null) return { kind: 'none' };
    if (recording.status === 'deleted' || recording.deleteRequested) return { kind: 'erased' };
    if ((recording.status === 'ready' || recording.status === 'partial') && recording.audioKey !== null
        && isUnderPrefix(recording.audioKey, recording.prefix)) {
      return { kind: 'ok', recording, key: recording.audioKey };
    }
    if (RECORDING_IN_PROGRESS.has(recording.status) && inputAgeMs(row, media) < R1_LANE_INPUT_WAIT_MS) return { kind: 'wait' };
    return { kind: 'none' };
  }

  /**
   * R23: which machine holds the booking's capture. Asks each machine of R1_WATCH_MACHINE_IDS (or the
   * base URL once when none are set); the first that says `held` wins. Unreachable machines count as
   * not holding it.
   */
  async function locateCapture(bookingId: string): Promise<{ readonly held: boolean; readonly machine: string | null }> {
    const machines = deps.watcher.machines();
    for (const machine of machines) {
      const answer = await deps.watcher.captureStatus(bookingId, machine);
      if (answer.ok && answer.value.held) return { held: true, machine: machine ?? answer.value.machine };
    }
    return { held: false, machine: null };
  }

  /**
   * One status poll of a running watcher job (compose or post-call), as ONE answer (2026-12-14). A job
   * lives in one machine's memory. A job pinned to a listed machine, or any job while no machine ids are
   * listed (or the client is unconfigured), is asked once, exactly as before. A job started through Fly's
   * proxy (no machine id, or an id no longer listed, which the client would drop) is asked on every
   * listed machine side by side, so a poll waits one call timeout, not one per machine. In list order:
   * the first `ok` wins; `not_found` only when every machine says so; otherwise the first other failure,
   * which means poll again.
   */
  async function jobStatus<T extends { readonly status: string }>(job: R1IntegrityJob,
    ask: (jobId: string, machine: string | null) => Promise<R1WatchAnswer<T>>): Promise<R1WatchAnswer<T>> {
    const machines = deps.watcher.machines();
    const noIds = machines.length === 0 || (machines.length === 1 && machines[0] === null);
    if (noIds || (job.machineId !== null && machines.includes(job.machineId))) return ask(job.id, job.machineId);
    const answers = await Promise.all(machines.map((machine) => ask(job.id, machine)));
    const found = answers.find((answer) => answer.ok);
    if (found !== undefined) {
      // Only on the answer that ends the job, so normally one line per job (a finish that is deferred
      // and polled again writes it again).
      if (found.ok && (found.value.status === 'done' || found.value.status === 'failed')) {
        deps.log.info({ error_category: R1_CANDIDATE_LANE_LOGS.jobFoundByAsking, error_type: `${job.kind}_${found.value.status}` });
      }
      return found;
    }
    return answers.find((answer) => !answer.ok && answer.error !== 'not_found') ?? answers[0]!;
  }

  /** The candidate's own Recall parts with fresh links (never another participant's); [] when unavailable. */
  async function candidateParts(row: R1MeetVideoRow, bookingId: string | null): Promise<readonly R1WatchPart[]> {
    if (bookingId === null) return [];
    const read = await readParts(row);
    if (read.kind !== 'parts') return [];
    const map = await deps.jobs.candidateMap(bookingId, row.recall_bot_id).catch(() => [] as readonly R1IntegrityCandidateRow[]);
    const call = classifyR1MeetCall(read.parts, map);
    if (row.classified_by !== undefined && row.classified_by !== null && call.basis !== row.classified_by) return [];
    return read.parts
      .filter((part) => call.candidateIds.has(part.participantId) && r1MeetVideoHostAllowed(r1MeetVideoHostClass(part.url)))
      .map((part) => ({ participant_id: part.participantId, type: part.type, start_abs_ms: part.startAbsMs, duration_ms: part.durationMs, url: part.url }));
  }

  /** The absolute time of the worker audio's first sample (the recording row), else Recall's start. */
  function audioStartMs(recording: R1IntegrityLaneRecording | null, row: R1MeetVideoRow): number | null {
    if (recording !== null && recording.startedAtMs !== null) return recording.startedAtMs;
    const recall = row.recording_started_at === null ? Number.NaN : Date.parse(row.recording_started_at);
    return Number.isFinite(recall) ? recall : null;
  }

  // ── Plan ────────────────────────────────────────────────────────────────────────────────────────

  async function plan(row: R1MeetVideoRow, media: RecallBotMedia): Promise<R1MeetVideoPlan> {
    if (row.booking_id === null) return SPEAKER;
    // M044 A6 (review N1): with R1_MEET_VIDEO_SOURCE speaker (unset, blank, `speaker`, or invalid) no bot
    // is created for the candidate source, so the booking is not read (an env read only).
    if (r1MeetVideoSourceSwitch(deps.env()).setting === 'speaker') return SPEAKER;
    let booking: R1IntegrityLaneBooking | null;
    try {
      booking = await deps.jobs.booking(row.booking_id);
    } catch {
      return readFailed(row, media);
    }
    // Only a bot created for the candidate source (0172). A booking whose current bot is another one
    // than the row's keeps today's lane (the video source describes the bot last attached).
    if (booking === null || booking.videoSource !== 'candidate') return SPEAKER;
    if (booking.recallBotId !== null && booking.recallBotId !== row.recall_bot_id) return SPEAKER;
    // PLAN 4: a compose that failed for good already decided the mixed file (its alert was raised then).
    if (row.content === 'mixed_multi') return { kind: 'copy', content: 'mixed_multi', classifiedBy: row.classified_by ?? 'unclassified' };

    const setting = r1MeetMultiPersonVideo(deps.env());
    if (setting.invalid) deps.log.error({ error_category: R1_MEET_MULTI_PERSON_VIDEO_INVALID });
    const read = await readParts(row, media);
    if (read.kind === 'wait') return inputWait(row, media, read.code);
    if (read.kind === 'unavailable') deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.partsUnavailable, error_type: read.reason });
    let map: readonly R1IntegrityCandidateRow[];
    try {
      map = await deps.jobs.candidateMap(booking.id, row.recall_bot_id);
    } catch {
      return readFailed(row, media);
    }
    const call = classifyR1MeetCall(read.kind === 'parts' ? read.parts : null, map);
    if (!call.known) {
      return setting.setting === 'mixed'
        ? { kind: 'copy', content: 'mixed_multi', classifiedBy: 'unclassified' }
        : mixedFallback('parts_unavailable', 'unclassified');
    }
    if (!call.multi) return { kind: 'copy', content: 'mixed_single', classifiedBy: call.basis };
    const decision = setting.setting === 'mixed' ? 'mixed' : call.candidateIds.size === 0 ? 'candidate_unknown' : 'compose';
    deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.multiPerson, error_type: `${call.basis}_${decision}` });
    if (decision === 'mixed') return { kind: 'copy', content: 'mixed_multi', classifiedBy: call.basis };
    if (decision === 'candidate_unknown') return mixedFallback('candidate_unknown', call.basis);
    if (!deps.watcher.configured()) return mixedFallback('watcher_unconfigured', call.basis);
    let audio: AudioRead;
    try {
      audio = await readAudio(row, media);
    } catch {
      return readFailed(row, media);
    }
    if (audio.kind === 'wait') return inputWait(row, media, 'audio_pending');
    if (audio.kind === 'none') return mixedFallback('no_audio', call.basis);
    if (audio.kind === 'erased') return { kind: 'composing', result: await endFetching(row, 'none', 'recording_erased') };
    return { kind: 'composing', result: await beginCompose(row, booking, media, call.basis) };
  }

  // ── Compose ─────────────────────────────────────────────────────────────────────────────────────

  /** The row is `fetching` and the worker audio is stored: open the upload, turn it `composing`, then the first try. */
  async function beginCompose(row: R1MeetVideoRow, booking: R1IntegrityLaneBooking, media: RecallBotMedia,
    basis: 'candidate_map' | 'recall_parts'): Promise<R1MeetVideoResult> {
    const back = async (code: string): Promise<R1MeetVideoResult> => {
      await deps.rows.update(row.session_id, ['fetching'], { status: 'awaiting', upload_id: null, updated_at: nowIso() });
      return defer(code, R1_LANE_WAIT_SECONDS);
    };
    const storage = deps.storage();
    if (storage === null) return back('unconfigured');
    const key = r1MeetVideoKey(row);
    let uploadId: string;
    try {
      uploadId = await storage.store.createMultipart(key, 'video/mp4');
    } catch {
      deps.log.warn({ error_category: 'r1_meet_video_storage_failed', error_type: 'compose_create' });
      return back('storage_unavailable');
    }
    const composing = await deps.rows.update(row.session_id, ['fetching'], {
      status: 'composing', upload_id: uploadId, bucket: storage.bucket, recording_started_at: media.recordingStartedAt,
      classified_by: basis, failure_reason: null, updated_at: nowIso(),
    });
    if (composing === null) {
      await abortQuietly(storage.store, key, uploadId);
      return done('claim_lost');
    }
    return tryCompose(composing, booking, 1, 0);
  }

  async function endFetching(row: R1MeetVideoRow, status: 'none', reason: string): Promise<R1MeetVideoResult> {
    await deps.rows.update(row.session_id, ['fetching'], { status, failure_reason: reason, upload_id: null, updated_at: nowIso() });
    return done(`${status}_${reason}`);
  }

  /** One try: register the job, hand the watcher its links, start it. `spent` = polls spent so far. */
  async function tryCompose(row: R1MeetVideoRow, booking: R1IntegrityLaneBooking | null, attempt: number, spent: number): Promise<R1MeetVideoResult> {
    const storage = deps.storage();
    if (storage === null || row.upload_id === null) return failCompose(row, 'storage_unavailable');
    const audio = await readAudio(row);
    if (audio.kind === 'erased') return erasedDuringCompose(row);
    if (audio.kind !== 'ok') return failCompose(row, 'no_audio');
    const capture = row.booking_id === null ? { held: false, machine: null } : await locateCapture(row.booking_id);
    const fallback = await candidateParts(row, booking?.id ?? null);
    if (!capture.held && fallback.length === 0) return failCompose(row, 'compose_no_inputs');
    const jobId = newId();
    const registered = await deps.jobs.register({
      id: jobId, kind: 'compose', bookingId: row.booking_id, sessionId: row.session_id, roundId: row.round_id,
      attempt, machineId: capture.machine, withVideo: false, startedAt: nowIso(),
    });
    if (registered === 'erased') return erasedDuringCompose(row);
    if (registered === 'conflict') return defer('compose_running', R1_LANE_POLL_SECONDS);
    let body: R1ComposeRequest;
    try {
      body = await composeBody(row, storage.store, audio, jobId, fallback);
    } catch {
      await deps.jobs.finish(jobId, { status: 'failed', error: 'storage_unavailable' }, nowIso());
      return retryOrFail(row, attempt, spent + 1, 'storage_unavailable');
    }
    const started = await deps.watcher.startCompose(body, capture.machine);
    if (started.ok) {
      deps.log.info({ error_category: R1_CANDIDATE_LANE_LOGS.composeStarted, error_type: `try_${attempt}` });
      await deps.rows.update(row.session_id, ['composing'], { updated_at: nowIso() });
      return defer('compose_running', R1_LANE_POLL_SECONDS);
    }
    await deps.jobs.finish(jobId, { status: 'failed', error: `watcher_${started.error}` }, nowIso());
    // A start the watcher refused (4xx) is final; one that did not reach it is tried again.
    if (started.error === 'http_4xx' || started.error === 'not_found' || started.error === 'malformed' || started.error === 'unconfigured') {
      return failCompose(row, started.error === 'unconfigured' ? 'watcher_unconfigured' : 'compose_refused');
    }
    return retryOrFail(row, attempt, spent + 1, 'watcher_unreachable');
  }

  function retryOrFail(row: R1MeetVideoRow, attempt: number, spent: number, reason: string): Promise<R1MeetVideoResult> | R1MeetVideoResult {
    if (attempt >= R1_COMPOSE_MAX_TRIES || spent >= R1_COMPOSE_MAX_POLLS) return failCompose(row, reason);
    return defer('compose_retry', R1_LANE_POLL_SECONDS);
  }

  /** The compose request (contracts 4.5, R22). Every link is Secret-class: built here, sent, forgotten. */
  async function composeBody(row: R1MeetVideoRow, store: R1ObjectStore, audio: Extract<AudioRead, { kind: 'ok' }>, jobId: string,
    fallback: readonly R1WatchPart[]): Promise<R1ComposeRequest> {
    const key = r1MeetVideoKey(row);
    const uploadId = row.upload_id!;
    const started = audioStartMs(audio.recording, row);
    if (started === null) throw new Error('no_audio_clock');
    const partUrls: string[] = [];
    for (let n = 1; n <= R1_COMPOSE_PART_URLS; n += 1) partUrls.push(await store.presignPart(key, uploadId, n, R1_WATCH_LINK_TTL_SEC));
    const audioUrl = await store.presignGet(audio.key, R1_WATCH_LINK_TTL_SEC, { contentType: 'audio/ogg' });
    return {
      job_id: jobId,
      booking_id: row.booking_id ?? '',
      session_id: row.session_id,
      audio_url: audioUrl,
      audio_started_at_ms: started,
      upload: { upload_id: uploadId, part_urls: partUrls, part_bytes: R1_COMPOSE_PART_BYTES },
      fallback_parts: fallback,
      // R22: the calibration constant only.
      av_offset_ms: 0,
    };
  }

  /** One poll of a composing row (see the header). */
  async function poll(row: R1MeetVideoRow): Promise<R1MeetVideoResult> {
    const recording = await deps.jobs.recording(row.session_id);
    if (recording !== null && (recording.status === 'deleted' || recording.deleteRequested)) return erasedDuringCompose(row);
    const tries = await deps.jobs.jobs(row.session_id, 'compose');
    const running = tries.find((job) => job.status === 'running') ?? null;
    const spent = tries.reduce((sum, job) => sum + job.polls + (job.status === 'failed' ? 1 : 0), 0);
    if (running === null) {
      if (tries.length >= R1_COMPOSE_MAX_TRIES || spent >= R1_COMPOSE_MAX_POLLS) {
        const lastError = tries.at(-1)?.error ?? '';
        return failCompose(row, lastError.startsWith('watcher_') ? 'watcher_unreachable' : 'compose_timeout');
      }
      const booking = row.booking_id === null ? null : await deps.jobs.booking(row.booking_id);
      return tryCompose(row, booking, tries.length + 1, spent);
    }
    if (spent >= R1_COMPOSE_MAX_POLLS) {
      await deps.jobs.finish(running.id, { status: 'failed', error: 'compose_timeout' }, nowIso());
      return failCompose(row, 'compose_timeout');
    }
    const answer = await jobStatus(running, (id, machine) => deps.watcher.composeStatus(id, machine));
    await deps.jobs.setPolls(running.id, running.polls + 1, nowIso());
    await deps.rows.update(row.session_id, ['composing'], { updated_at: nowIso() });
    if (!answer.ok) {
      if (answer.error === 'not_found') {
        // The watcher lost the job (a machine stop): a new try, within the budget.
        await deps.jobs.finish(running.id, { status: 'failed', error: 'watcher_lost' }, nowIso());
        return retryOrFail(row, running.attempt, spent + 2, 'watcher_lost');
      }
      return spent + 1 >= R1_COMPOSE_MAX_POLLS ? pollBudgetGone(row, running) : defer('compose_poll_failed', R1_LANE_POLL_SECONDS);
    }
    const status = answer.value;
    if (status.status === 'queued' || status.status === 'running') {
      return spent + 1 >= R1_COMPOSE_MAX_POLLS ? pollBudgetGone(row, running) : defer('compose_running', R1_LANE_POLL_SECONDS);
    }
    if (status.status === 'failed' || status.result === null) {
      await deps.jobs.finish(running.id, { status: 'failed', error: status.error ?? 'compose_failed' }, nowIso());
      return failCompose(row, 'compose_failed');
    }
    return finishCompose(row, running, status.result);
  }

  async function pollBudgetGone(row: R1MeetVideoRow, running: R1IntegrityJob): Promise<R1MeetVideoResult> {
    await deps.jobs.finish(running.id, { status: 'failed', error: 'compose_timeout' }, nowIso());
    return failCompose(row, 'compose_timeout');
  }

  /** The watcher is done: complete, verify, store (see the header). */
  async function finishCompose(row: R1MeetVideoRow, job: R1IntegrityJob, result: NonNullable<R1ComposeStatus['result']>): Promise<R1MeetVideoResult> {
    const storage = deps.storage();
    if (storage === null) return defer('unconfigured', R1_LANE_POLL_SECONDS);
    const { store, bucket } = storage;
    const key = r1MeetVideoKey(row);
    const failVerify = async (reason: string): Promise<R1MeetVideoResult> => {
      await store.remove([key]).catch(() => undefined);
      await deps.jobs.finish(job.id, { status: 'failed', error: reason }, nowIso());
      return failCompose(row, reason);
    };
    let head = await store.head(key).catch(() => null);
    if (head === null || head.bytes !== result.bytes) {
      if (row.upload_id === null) return failVerify('compose_upload_failed');
      try {
        await store.completeMultipart(key, row.upload_id, result.parts);
      } catch {
        deps.log.warn({ error_category: 'r1_meet_video_storage_failed', error_type: 'compose_complete' });
        return failVerify('compose_upload_failed');
      }
      head = await store.head(key).catch(() => null);
    }
    if (head === null || head.bytes !== result.bytes || head.bytes > R1_MEET_VIDEO_MAX_BYTES) return failVerify('compose_verify_failed');
    // Read it back once: the hash must be the watcher's, and it must be an MP4 with video AND sound.
    const scan = createMp4TrackScanner();
    const hash = createHash('sha256');
    let total = 0;
    try {
      for await (const chunk of await store.read(key)) {
        total += chunk.byteLength;
        hash.update(chunk);
        scan.push(chunk);
      }
    } catch {
      // The object is complete; the next poll verifies it again (the job stays running).
      return defer('compose_verify_retry', R1_LANE_POLL_SECONDS);
    }
    const sha256 = hash.digest('hex');
    const facts = scan.facts();
    if (total !== result.bytes || sha256 !== result.sha256) return failVerify('compose_verify_failed');
    if (!facts.isMp4 || !facts.hasVideo) return failVerify('compose_not_mp4');
    if (!facts.hasAudio) return failVerify('compose_no_audio');
    // Never store after an erase (asked for meanwhile).
    const recording = await deps.jobs.recording(row.session_id);
    if (recording !== null && (recording.status === 'deleted' || recording.deleteRequested)) {
      await store.remove([key]).catch(() => undefined);
      return erasedDuringCompose(row);
    }
    const at = nowIso();
    const stored = await deps.rows.update(row.session_id, ['composing'], {
      status: 'ready', bucket, key, upload_id: null, bytes: total, sha256, etag: head.etag, content_type: 'video/mp4',
      duration_ms: facts.durationMs ?? (result.durationMs > 0 ? result.durationMs : null),
      width: facts.width ?? result.width, height: facts.height ?? result.height,
      content: result.content, failure_reason: null, fetched_at: at, updated_at: at,
    });
    if (stored === null) {
      await store.remove([key]).catch(() => undefined);
      await deps.jobs.finish(job.id, { status: 'failed', error: 'erased' }, at);
      return done('erased_meanwhile');
    }
    await deps.jobs.finish(job.id, { status: 'done', error: null, content: result.content }, at);
    deps.log.info({
      error_category: R1_CANDIDATE_LANE_LOGS.composed,
      error_type: `${result.content}_${r1MeetVideoFactsBuckets(total, stored.duration_ms, stored.height ?? null)}`,
    });
    await deps.deleteAtRecall(stored);
    return done('stored_composite');
  }

  /**
   * A compose that fails for good (PLAN 4): the upload is aborted and the row goes back to `awaiting`
   * with the mixed file decided (`mixed_multi`, its basis kept), so the next run copies Recall's mixed
   * MP4 exactly as today. ONE alert. Recall's media was never deleted while composing.
   */
  async function failCompose(row: R1MeetVideoRow, reason: string): Promise<R1MeetVideoResult> {
    const storage = deps.storage();
    if (storage !== null && row.upload_id !== null) await abortQuietly(storage.store, r1MeetVideoKey(row), row.upload_id);
    const back = await deps.rows.update(row.session_id, ['composing'], {
      status: 'awaiting', content: 'mixed_multi', classified_by: row.classified_by ?? 'unclassified',
      failure_reason: null, upload_id: null, updated_at: nowIso(),
    });
    if (back === null) return done('claim_lost');
    deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.mixedFallback, error_type: reason });
    return defer('mixed_fallback', R1_LANE_POLL_SECONDS);
  }

  async function erasedDuringCompose(row: R1MeetVideoRow): Promise<R1MeetVideoResult> {
    const storage = deps.storage();
    if (storage !== null && row.upload_id !== null) await abortQuietly(storage.store, r1MeetVideoKey(row), row.upload_id);
    for (const job of await deps.jobs.jobs(row.session_id, 'compose').catch(() => [] as readonly R1IntegrityJob[])) {
      if (job.status === 'running') await deps.jobs.finish(job.id, { status: 'failed', error: 'erased' }, nowIso()).catch(() => false);
    }
    await deps.rows.update(row.session_id, ['composing'], { status: 'none', failure_reason: 'recording_erased', upload_id: null, updated_at: nowIso() });
    return done('none_recording_erased');
  }

  // ── Settled: the capture and the post-call pass ────────────────────────────────────────────────

  async function deleteCapture(bookingId: string): Promise<void> {
    if (!deps.watcher.configured()) return;
    const machines = deps.watcher.machines();
    for (const machine of machines) {
      const answer = await deps.watcher.deleteCapture(bookingId, machine);
      if (!answer.ok) deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.captureDeleteFailed, error_type: answer.error });
    }
  }

  async function settled(sessionId: string, result: R1MeetVideoResult): Promise<R1MeetVideoResult> {
    const env = deps.env();
    const master = r1IntegritySwitch(env);
    // Off (the default): nothing read, nothing written, today's answer.
    if (master.setting === 'off') return result;
    if (master.invalid) deps.log.error({ error_category: R1_MEET_INTEGRITY_SWITCH_INVALID });
    try {
      const row = await deps.rows.get(sessionId);
      if (row === null || row.booking_id === null) return result;
      const booking = await deps.jobs.booking(row.booking_id);
      if (booking === null || r1IntegrityEffectiveMode(master.setting, booking.staffTrial) === 'off') return result;
      if (!result.code.startsWith('already_') && (SETTLED.has(row.status) || row.status === 'deleted')) await deleteCapture(booking.id);
      const postcall = r1IntegrityPostcallSwitch(env);
      if (postcall.invalid) deps.log.error({ error_category: R1_MEET_INTEGRITY_POSTCALL_INVALID });
      if (!postcall.on || !SETTLED.has(row.status)) return result;
      return await drivePostcall(row, booking, result);
    } catch {
      // Integrity never fails the video lane: the next run (or the sweep) carries on.
      deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.postcallFailed, error_type: 'lane_error' });
      return result;
    }
  }

  async function drivePostcall(row: R1MeetVideoRow, booking: R1IntegrityLaneBooking, result: R1MeetVideoResult): Promise<R1MeetVideoResult> {
    const tries = await deps.jobs.jobs(row.session_id, 'post_call');
    const last = tries.at(-1) ?? null;
    if (last !== null && last.status === 'running') return pollPostcall(row, last, tries.length, result);
    if (last !== null && last.status === 'done') return result;
    if (tries.length >= R1_POSTCALL_MAX_TRIES) {
      await finalizeR1PostCallCoverage(deps.jobs, { sessionId: row.session_id, withVideo: false }, { done: false });
      return result;
    }
    return startPostcall(row, booking, tries.length + 1, result);
  }

  async function startPostcall(row: R1MeetVideoRow, booking: R1IntegrityLaneBooking, attempt: number, result: R1MeetVideoResult): Promise<R1MeetVideoResult> {
    if (!deps.watcher.configured()) {
      deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.postcallSkipped, error_type: 'watcher_unconfigured' });
      return result;
    }
    const audio = await readAudio(row);
    if (audio.kind === 'wait') return defer('postcall_audio_pending', R1_LANE_WAIT_SECONDS);
    if (audio.kind === 'erased') {
      deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.postcallSkipped, error_type: 'erased' });
      return result;
    }
    const storage = deps.storage();
    if (storage === null) return defer('unconfigured', R1_LANE_WAIT_SECONDS);
    // R19: the stored video only when it is candidate-only (mixed_single or a composite). A candidate-
    // source call whose stored file is not (mixed_multi, or none stored) hands over the candidate's own
    // inputs instead. A speaker-view file is never handed over (it may show Lexy's tile).
    const candidateFile = row.status === 'ready' && row.key !== null
      && (row.content === 'mixed_single' || row.content === 'composite_source' || row.content === 'composite_360');
    let inputs: R1PostcallRequest['candidate_only_inputs'] = null;
    let machine: string | null = null;
    if (!candidateFile && booking.videoSource === 'candidate') {
      const capture = await locateCapture(booking.id);
      const parts = await candidateParts(row, booking.id);
      if (capture.held || parts.length > 0) {
        inputs = { capture: capture.held, parts };
        machine = capture.machine;
      }
    }
    const recording = audio.kind === 'ok' ? audio.recording : await deps.jobs.recording(row.session_id).catch(() => null);
    const audioStart = audioStartMs(recording, row);
    const clockMs = row.recording_started_at !== null && Number.isFinite(Date.parse(row.recording_started_at))
      ? Date.parse(row.recording_started_at) : audioStart;
    if (audio.kind !== 'ok' && !candidateFile) {
      deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.postcallSkipped, error_type: 'no_inputs' });
      return result;
    }
    if (audioStart === null || clockMs === null) {
      deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.postcallSkipped, error_type: 'no_clock' });
      return result;
    }
    const withVideo = candidateFile || inputs !== null;
    const resolved = resolveR1IntegrityRules(await deps.jobs.storedRules());
    if (resolved.invalid !== 'none') deps.log.error({ error_category: R1_INTEGRITY_SETTINGS_INVALID, error_type: resolved.invalid });
    const jobId = newId();
    const registered = await deps.jobs.register({
      id: jobId, kind: 'post_call', bookingId: booking.id, sessionId: row.session_id, roundId: row.round_id,
      attempt, machineId: machine, withVideo, startedAt: nowIso(),
    });
    if (registered === 'erased') return result;
    if (registered === 'conflict') return defer('postcall_running', R1_LANE_POLL_SECONDS);
    let videoUrl: string | null = null;
    let audioUrl: string | null = null;
    try {
      if (candidateFile) videoUrl = await storage.store.presignGet(row.key!, R1_WATCH_LINK_TTL_SEC, { contentType: 'video/mp4' });
      if (audio.kind === 'ok') audioUrl = await storage.store.presignGet(audio.key, R1_WATCH_LINK_TTL_SEC, { contentType: 'audio/ogg' });
    } catch {
      await deps.jobs.finish(jobId, { status: 'failed', error: 'storage_unavailable' }, nowIso());
      return postcallRetry(row, attempt, result);
    }
    const started = await deps.watcher.startPostcall({
      job_id: jobId,
      booking_id: booking.id,
      session_id: row.session_id,
      round_id: row.round_id,
      recording_started_at: new Date(clockMs).toISOString(),
      video_url: videoUrl,
      audio_url: audioUrl,
      audio_started_at_ms: audioStart,
      rules: r1IntegrityRulesForWatcher(resolved.rules),
      candidate_only_inputs: inputs,
    }, machine);
    if (!started.ok) {
      await deps.jobs.finish(jobId, { status: 'failed', error: `watcher_${started.error}` }, nowIso());
      deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.postcallFailed, error_type: `start_${started.error}` });
      return postcallRetry(row, attempt, result);
    }
    await markR1PostCallPending(deps.jobs, row.session_id);
    const kind = candidateFile ? 'video' : inputs !== null ? 'inputs' : 'audio';
    deps.log.info({ error_category: R1_CANDIDATE_LANE_LOGS.postcallStarted, error_type: `${kind}_try_${attempt}` });
    if (withVideo && audioUrl === null) deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.postcallAudioMissing, error_type: kind });
    return defer('postcall_running', R1_LANE_POLL_SECONDS);
  }

  async function postcallRetry(row: R1MeetVideoRow, attempt: number, result: R1MeetVideoResult): Promise<R1MeetVideoResult> {
    if (attempt < R1_POSTCALL_MAX_TRIES) return defer('postcall_retry', R1_LANE_POLL_SECONDS);
    await finalizeR1PostCallCoverage(deps.jobs, { sessionId: row.session_id, withVideo: false }, { done: false });
    deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.postcallFailed, error_type: 'tries_exhausted' });
    return result;
  }

  async function pollPostcall(row: R1MeetVideoRow, job: R1IntegrityJob, tries: number, result: R1MeetVideoResult): Promise<R1MeetVideoResult> {
    if (job.polls >= R1_POSTCALL_MAX_POLLS) {
      await deps.jobs.finish(job.id, { status: 'failed', error: 'postcall_timeout' }, nowIso());
      return postcallRetry(row, tries, result);
    }
    const answer = await jobStatus(job, (id, machine) => deps.watcher.postcallStatus(id, machine));
    await deps.jobs.setPolls(job.id, job.polls + 1, nowIso());
    if (!answer.ok) {
      if (answer.error === 'not_found') {
        await deps.jobs.finish(job.id, { status: 'failed', error: 'watcher_lost' }, nowIso());
        return postcallRetry(row, tries, result);
      }
      return defer('postcall_poll_failed', R1_LANE_POLL_SECONDS);
    }
    const status = answer.value;
    if (status.status === 'queued' || status.status === 'running') return defer('postcall_running', R1_LANE_POLL_SECONDS);
    if (status.status === 'failed' || status.result === null) {
      await deps.jobs.finish(job.id, { status: 'failed', error: status.error ?? 'postcall_failed' }, nowIso());
      deps.log.warn({ error_category: R1_CANDIDATE_LANE_LOGS.postcallFailed, error_type: 'watcher_failed' });
      return postcallRetry(row, tries, result);
    }
    const outcome = status.result;
    const finished = await deps.jobs.finish(job.id, {
      status: 'done', error: null,
      coverageVideoS: outcome.coverage.videoS, coverageAudioS: outcome.coverage.audioS, eyesSmallFrames: outcome.coverage.eyesSmallFrames,
      offsetFileMs: outcome.offsetFileMs, offsetFileConfidence: outcome.offsetFileConfidence,
      offsetAudioMs: outcome.offsetAudioMs, offsetAudioConfidence: outcome.offsetAudioConfidence, source: outcome.source,
    }, nowIso());
    if (!finished) return result;
    const recording = await deps.jobs.recording(row.session_id).catch(() => null);
    const videoStart = row.recording_started_at === null ? Number.NaN : Date.parse(row.recording_started_at);
    const counts = await finalizeR1PostCallCoverage(deps.jobs, job, {
      done: true,
      videoS: outcome.coverage.videoS,
      audioS: outcome.coverage.audioS,
      videoStartMs: job.withVideo && Number.isFinite(videoStart) ? videoStart : null,
      audioStartMs: recording === null ? null : audioStartMs(recording, row),
    });
    deps.log.info({
      error_category: R1_CANDIDATE_LANE_LOGS.postcallDone,
      error_type: `${job.withVideo ? 'video' : 'audio'}_offset_${outcome.offsetFileConfidence}_unmatched_${Math.min(counts.notConfirmed, 99)}`,
    });
    return result;
  }

  // ── Sweep ───────────────────────────────────────────────────────────────────────────────────────

  /**
   * Re-drives stale composing rows and running watcher jobs. Only while a watcher is configured (an env
   * read, review 552 S3): without one no compose or post-call job can be running, so nothing is read.
   * A composing row's own job ends it (the mixed-file fallback) even if the watcher was removed since.
   */
  async function sweep(enqueue: (sessionId: string) => Promise<unknown>): Promise<void> {
    if (!deps.watcher.configured()) return;
    const before = new Date(deps.now() - R1_LANE_REDRIVE_AFTER_MS).toISOString();
    const sessions = new Set<string>();
    try { for (const id of await deps.jobs.staleComposing(before, R1_LANE_SWEEP_BATCH)) sessions.add(id); } catch { /* the next run */ }
    try { for (const id of await deps.jobs.staleRunning(before, R1_LANE_SWEEP_BATCH)) sessions.add(id); } catch { /* the next run */ }
    for (const id of sessions) await enqueue(id).catch(() => undefined);
  }

  return Object.freeze({ plan, poll, settled, sweep });
}

async function abortQuietly(store: R1ObjectStore, key: string, uploadId: string): Promise<void> {
  try { await store.abortMultipart(key, uploadId); } catch { /* the erase and the sweep abort orphans */ }
}
