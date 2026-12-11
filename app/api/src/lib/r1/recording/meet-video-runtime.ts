/**
 * The Meet video lane wired into the R1 storage runner (lib/r1/runtime.ts): the job handler of
 * `r1.recording.meet_video` and the sweep step run after the recording sweep. The Recall client is
 * built from the Meet configuration (the same key and base URL as the Meet runtime) on first use;
 * without it (Meet off, no key) the lane waits. The download is a plain `fetch` of the pre-signed link
 * with NO Authorization header; a redirect is re-checked against the host allow-list hop by hop.
 *
 * M044 A4: the candidate lane (lib/r1/meet/integrity/recording-lane.ts) is plugged in as the lane's
 * `candidate` port: rows whose bot did not record the candidate source keep today's lane exactly, and
 * with R1_MEET_INTEGRITY off its after-step reads nothing. Its Recall port is read-only (the recording
 * id and the per-participant video list) and shares the client built here.
 */
import { createRecallClient } from '../../../integrations/recall/client.js';
import type { QueueHandler } from '../../queue/runner.js';
import type { R1DbClient } from '../../../services/r1-assessment.js';
import type { R1MeetConfig } from '../meet/config.js';
import type { R1RecordingConfig } from './config.js';
import { r1MeetVideoHostAllowed, r1MeetVideoHostClass } from './meet-video-facts.js';
import {
  R1_MEET_VIDEO_MAX_REDIRECTS,
  R1_MEET_VIDEO_QUEUE,
  deleteAtRecall,
  runR1MeetVideoFetch,
  sweepR1MeetVideos,
  type R1MeetVideoDeps,
  type R1MeetVideoDownload,
  type R1MeetVideoLog,
  type R1MeetVideoRecallPort,
} from './meet-video.js';
import { createR1MeetVideoStore } from './meet-video-store.js';
import type { R1ObjectStore } from './store.js';
import { createR1IntegrityJobsStore, type R1IntegrityJobsStore } from '../meet/integrity/jobs-store.js';
import { createR1CandidateLane, type R1CandidateRecallPort } from '../meet/integrity/recording-lane.js';
import { R1_WATCH_SECRET_INVALID, createR1WatchJobsClient, type R1WatchJobsClient } from '../meet/integrity/watch-client.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface R1MeetVideoLaneDeps {
  readonly db: R1DbClient;
  readonly recordingConfig: () => R1RecordingConfig;
  readonly recordingStore: (config: Extract<R1RecordingConfig, { enabled: true }>) => R1ObjectStore;
  readonly meetConfig: () => R1MeetConfig;
  readonly enqueue: (name: string, payload: unknown, options: { dedupKey: string; maxAttempts: number }) => Promise<unknown>;
  readonly log: R1MeetVideoLog;
  readonly now?: () => number;
  /** Test seams. */
  readonly recall?: R1MeetVideoRecallPort;
  readonly download?: R1MeetVideoDownload;
  /** M044 A4 test seams (production: the integrity job store, the watcher client, the Meet Recall client). */
  readonly candidateRecall?: R1CandidateRecallPort;
  readonly jobs?: R1IntegrityJobsStore;
  readonly watcher?: R1WatchJobsClient;
  readonly env?: () => NodeJS.ProcessEnv;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * The plain GET of a pre-signed link: no Authorization header, the signal honoured. Redirects are
 * never followed blindly (`redirect: 'manual'`): each Location is resolved, classified against the
 * same allow-list and only then requested, at most R1_MEET_VIDEO_MAX_REDIRECTS hops. A hop off the
 * list answers `refusedHost` without any request to it; a missing Location or too many hops throws
 * (the run waits and tries again).
 */
export const fetchMeetVideo: R1MeetVideoDownload = async (url, signal) => {
  let current = url;
  for (let hop = 0; ; hop += 1) {
    const hostClass = r1MeetVideoHostClass(current);
    if (!r1MeetVideoHostAllowed(hostClass)) return { status: 0, contentLength: null, body: null, redirects: hop, refusedHost: hostClass };
    const response = await fetch(current, { method: 'GET', redirect: 'manual', signal });
    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get('location');
      if (location === null || hop >= R1_MEET_VIDEO_MAX_REDIRECTS) throw new Error('meet_video_redirect_refused');
      current = new URL(location, current).toString();
      continue;
    }
    const declared = response.headers.get('content-length');
    const length = declared !== null && /^\d{1,15}$/.test(declared) ? Number(declared) : null;
    return {
      status: response.status, contentLength: length, redirects: hop, hostClass,
      body: response.body as unknown as AsyncIterable<Uint8Array> | null,
    };
  }
};

export function createR1MeetVideoLane(deps: R1MeetVideoLaneDeps): {
  readonly queue: string;
  readonly handler: QueueHandler;
  readonly sweep: () => Promise<void>;
} {
  let recall: R1MeetVideoRecallPort | null = deps.recall ?? null;
  let candidateRecall: R1CandidateRecallPort | null = deps.candidateRecall ?? null;
  let client: ReturnType<typeof createRecallClient> | null = null;
  const meetClient = (): ReturnType<typeof createRecallClient> | null => {
    if (client !== null) return client;
    const meet = deps.meetConfig();
    if (!meet.enabled) return null;
    client = createRecallClient({ apiKey: meet.recall.apiKey, baseUrl: meet.recall.baseUrl });
    return client;
  };
  const baseDeps: R1MeetVideoDeps = {
    rows: createR1MeetVideoStore(deps.db),
    storage: () => {
      const config = deps.recordingConfig();
      return config.enabled ? { store: deps.recordingStore(config), bucket: config.s3.bucket } : null;
    },
    recall: () => {
      if (recall !== null) return recall;
      const meet = meetClient();
      if (meet === null) return null;
      // ONLY the two media calls: the lane holds no handle that could make a bot leave or end a call.
      recall = Object.freeze({
        getBotMedia: (id: string) => meet.getBotMedia(id),
        deleteBotMedia: (id: string) => meet.deleteBotMedia(id),
      });
      return recall;
    },
    download: deps.download ?? fetchMeetVideo,
    now: deps.now ?? Date.now,
    log: deps.log,
  };
  // M044 A4: the candidate lane (read-only Recall calls: the recording id and the per-participant list).
  const videoDeps: R1MeetVideoDeps = { ...baseDeps, candidate: createR1CandidateLane({
    rows: baseDeps.rows,
    jobs: deps.jobs ?? createR1IntegrityJobsStore(deps.db as never),
    storage: baseDeps.storage,
    recall: () => {
      if (candidateRecall !== null) return candidateRecall;
      const meet = meetClient();
      if (meet === null) return null;
      candidateRecall = Object.freeze({
        getBotRecording: (id: string) => meet.getBotRecording(id),
        listVideoSeparate: (recordingId: string) => meet.listVideoSeparate(recordingId),
      });
      return candidateRecall;
    },
    download: baseDeps.download,
    watcher: deps.watcher ?? createR1WatchJobsClient({
      env: deps.env,
      onSecretInvalid: () => deps.log.error({ error_category: R1_WATCH_SECRET_INVALID }),
    }),
    deleteAtRecall: (row) => deleteAtRecall(baseDeps, row),
    env: deps.env ?? ((): NodeJS.ProcessEnv => process.env),
    now: baseDeps.now,
    log: deps.log,
  }) };
  const enqueueFetch = (sessionId: string) =>
    deps.enqueue(R1_MEET_VIDEO_QUEUE, { session_id: sessionId }, { dedupKey: `${R1_MEET_VIDEO_QUEUE}:${sessionId}`, maxAttempts: 5 });
  return Object.freeze({
    queue: R1_MEET_VIDEO_QUEUE,
    handler: async (job) => {
      const sessionId = (job.payload as { session_id?: unknown } | null)?.session_id;
      if (typeof sessionId !== 'string' || !UUID.test(sessionId)) throw new Error('malformed_r1_meet_video_payload');
      const result = await runR1MeetVideoFetch(videoDeps, sessionId.toLowerCase());
      if (result.outcome === 'defer') return { outcome: 'defer', reasonCode: `meet_video_${result.code}`.slice(0, 64), delaySeconds: result.delaySeconds };
      return undefined;
    },
    sweep: async () => {
      try { await sweepR1MeetVideos(videoDeps, enqueueFetch); } catch { /* the next sweep */ }
    },
  });
}
