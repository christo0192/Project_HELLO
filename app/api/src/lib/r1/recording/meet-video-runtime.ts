/**
 * The Meet video lane wired into the R1 storage runner (lib/r1/runtime.ts): the job handler of
 * `r1.recording.meet_video` and the sweep step run after the recording sweep. The Recall client is
 * built from the Meet configuration (the same key and base URL as the Meet runtime) on first use;
 * without it (Meet off, no key) the lane waits. The download is a plain `fetch` of the pre-signed link
 * with NO Authorization header and no redirects.
 */
import { createRecallClient } from '../../../integrations/recall/client.js';
import type { QueueHandler } from '../../queue/runner.js';
import type { R1DbClient } from '../../../services/r1-assessment.js';
import type { R1MeetConfig } from '../meet/config.js';
import type { R1RecordingConfig } from './config.js';
import {
  R1_MEET_VIDEO_QUEUE,
  runR1MeetVideoFetch,
  sweepR1MeetVideos,
  type R1MeetVideoDeps,
  type R1MeetVideoDownload,
  type R1MeetVideoLog,
  type R1MeetVideoRecallPort,
} from './meet-video.js';
import { createR1MeetVideoStore } from './meet-video-store.js';
import type { R1ObjectStore } from './store.js';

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
}

/** The plain GET of a pre-signed link: no Authorization header, no redirect, the signal honoured. */
export const fetchMeetVideo: R1MeetVideoDownload = async (url, signal) => {
  const response = await fetch(url, { method: 'GET', redirect: 'error', signal });
  const declared = response.headers.get('content-length');
  const length = declared !== null && /^\d{1,15}$/.test(declared) ? Number(declared) : null;
  return { status: response.status, contentLength: length, body: response.body as unknown as AsyncIterable<Uint8Array> | null };
};

export function createR1MeetVideoLane(deps: R1MeetVideoLaneDeps): {
  readonly queue: string;
  readonly handler: QueueHandler;
  readonly sweep: () => Promise<void>;
} {
  let recall: R1MeetVideoRecallPort | null = deps.recall ?? null;
  const videoDeps: R1MeetVideoDeps = {
    rows: createR1MeetVideoStore(deps.db),
    storage: () => {
      const config = deps.recordingConfig();
      return config.enabled ? { store: deps.recordingStore(config), bucket: config.s3.bucket } : null;
    },
    recall: () => {
      if (recall !== null) return recall;
      const meet = deps.meetConfig();
      if (!meet.enabled) return null;
      recall = createRecallClient({ apiKey: meet.recall.apiKey, baseUrl: meet.recall.baseUrl });
      return recall;
    },
    download: deps.download ?? fetchMeetVideo,
    now: deps.now ?? Date.now,
    log: deps.log,
  };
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
