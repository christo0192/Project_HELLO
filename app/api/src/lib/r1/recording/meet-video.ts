/**
 * Meet interview video, the recording lane's job `r1.recording.meet_video` and its sweep.
 *
 * A Meet bot created with video (bot-flow.ts, `R1_MEET_VIDEO_ENABLED`) records the mixed meeting MP4
 * at Recall. When the booking binds its attempt session a row opens `awaiting` (0155). This job, once
 * the call is over and Recall has finished processing, copies that MP4 into OUR R2 bucket at
 * `r1/<round>/<session>/meet-video.mp4` (inside the attempt's recording prefix, so every existing erase
 * covers it), verifies it, then deletes the media at Recall (`delete_media`). Recall's 48 h retention
 * is the backstop. Everything here is BEST EFFORT: no failure touches the booking, the attempt, the
 * scoring or the scorecard; the worker's audio recording stays the scored source and the fallback.
 *
 * ONE RUN (a session id):
 *   1. claim: awaiting|fetching -> fetching (attempts + 1; past 12 attempts -> failed fetch_exhausted);
 *   2. the attempt's recording row must exist and not be erased or asked to be (else none
 *      `no_recording`, or deleted by the erase trigger); the booking must not be live (else wait);
 *   3. Recall `getBotMedia`: no mixed video -> none `no_video` at once when Recall has no recording or
 *      has finished it (the switch was off, or the create fell back to no video), else wait up to
 *      30 min, then none `no_video`; processing -> wait (5 min) up to 6 h, then failed
 *      `recall_not_ready`; failed/deleted at Recall -> failed;
 *   4. the download host must be on the closed allow-list (meet-video-facts.ts), else ONE alert
 *      `r1_meet_video_host_not_allowed` (a closed host class, never the URL), failed `host_not_allowed`
 *      and the media is LEFT at Recall for its 48 h (the sweep never deletes it) so nothing is lost;
 *   5. stream it (no Authorization header) into a multipart upload, one 16 MiB part in memory at a
 *      time, hashing as it goes, scanning the MP4 facts; more than 2 GiB -> failed `too_large`; an
 *      expired link (403/410) is asked for again once per run. Every part but the last is EXACTLY
 *      R1_MEET_VIDEO_PART_BYTES: R2 rejects a CompleteMultipartUpload whose non-trailing parts differ
 *      in size (S3 does not), so a network chunk is split at the part boundary and the rest carried;
 *   6. before completing, the recording row is read again: erased or asked to be -> abort, failed;
 *   7. complete, HEAD (bytes), mark ready; one info line `r1_meet_video_stored` with closed buckets
 *      (size, duration, height) so the first real files teach us their shape without opening them;
 *   8. `delete_media` at Recall: done, or 409 (already deleting) -> recorded; anything else -> the sweep.
 *
 * THE CANDIDATE LANE (M044 A4, optional `deps.candidate`, lib/r1/meet/integrity/recording-lane.ts). Absent,
 * or for a row whose bot did not record the candidate source, every step above is exactly as written.
 * For a candidate-source row it decides at step 4 (`plan`): copy the mixed file as above with the
 * row's `content` (one person on camera, or the `mixed` setting), or have the watcher compose a
 * candidate-only file (the row turns `composing`; each later run is one `poll`). Every settled run (and
 * every run on a settled row) ends in `settled`, which drops the watcher's capture and drives the
 * after-call pass while that switch is on; it answers today's result whenever it has nothing to do.
 * M044 A6 (the orchestrator's ruling): a Meet interview never ends with no stored video while Recall
 * has a usable mixed MP4. A plan wait marked `free` (the per-participant list, the worker audio, a
 * read that failed) gives its claim back, so those waits never spend the 12 attempts; they have their
 * own 6 h deadline in the lane. Whenever the candidate-only file cannot be made, the lane answers
 * `copy` with `mixed_multi` and the mixed file is stored as below.
 *
 * LOGS. Closed categories and words only: never a URL, key, id, upload id or byte of the file. A
 * storage failure (create, part, complete, head) logs ONE warn `r1_meet_video_storage_failed` whose
 * type is `<step>_<R1StoreError code>[_<http status>]` (`<step>_unknown` for anything else).
 */
import { createHash } from 'node:crypto';
import type { RecallBotMedia } from '../../../integrations/recall/types.js';
import { isRecallError } from '../../../integrations/recall/errors.js';
import {
  createMp4FactsScanner,
  r1MeetVideoFactsBuckets,
  r1MeetVideoHostAllowed,
  r1MeetVideoHostClass,
  type R1MeetVideoHostClass,
} from './meet-video-facts.js';
import type { R1MeetVideoRow, R1MeetVideoStore } from './meet-video-store.js';
import { isR1StoreError, type R1ObjectStore } from './store.js';

export const R1_MEET_VIDEO_QUEUE = 'r1.recording.meet_video';
export const R1_MEET_VIDEO_FILE = 'meet-video.mp4';
/** The owner's cap: 2 GiB. */
export const R1_MEET_VIDEO_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * One part held in memory at a time. Every part but the last is EXACTLY this size: R2 needs at least
 * 5 MiB for every part but the last, and all of those the SAME size.
 */
export const R1_MEET_VIDEO_PART_BYTES = 16 * 1024 * 1024;
export const R1_MEET_VIDEO_MAX_ATTEMPTS = 12;
export const R1_MEET_VIDEO_NO_VIDEO_AFTER_MS = 30 * 60 * 1000;
export const R1_MEET_VIDEO_NOT_READY_AFTER_MS = 6 * 60 * 60 * 1000;
export const R1_MEET_VIDEO_WAIT_SECONDS = 300;
export const R1_MEET_VIDEO_CALL_WAIT_SECONDS = 120;

/** The closed log categories of this lane. */
export const R1_MEET_VIDEO_LOGS = Object.freeze({
  stored: 'r1_meet_video_stored',
  failed: 'r1_meet_video_failed',
  hostNotAllowed: 'r1_meet_video_host_not_allowed',
  recallDeleted: 'r1_meet_video_recall_deleted',
  recallDeleteFailed: 'r1_meet_video_recall_delete_failed',
  recallDeleteOverdue: 'r1_meet_video_recall_delete_overdue',
  storageFailed: 'r1_meet_video_storage_failed',
} as const);

/** The storage steps of a copy, as the storage-failure line names them. */
type R1MeetVideoStorageStep = 'create' | 'part' | 'complete' | 'head';

/**
 * ONE warn line for a storage failure: the step and the closed R1StoreError code (plus the HTTP status
 * when the provider gave one). Never the provider text, URL, key, bucket or any id.
 */
function logStorageFailure(deps: R1MeetVideoDeps, step: R1MeetVideoStorageStep, error: unknown): void {
  let code = 'unknown';
  if (isR1StoreError(error)) {
    const status = error.status;
    code = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? `${error.code}_${status}` : error.code;
  }
  deps.log.warn({ error_category: R1_MEET_VIDEO_LOGS.storageFailed, error_type: `${step}_${code}` });
}

/** A recording Recall has finished with: its media list is final. */
const R1_MEET_VIDEO_RECORDING_SETTLED = new Set(['done', 'failed', 'deleted']);
const LIVE_BOOKING = new Set(['pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call']);

/** The two Recall calls the lane makes. */
export interface R1MeetVideoRecallPort {
  getBotMedia(botId: string): Promise<RecallBotMedia>;
  deleteBotMedia(botId: string): Promise<void>;
}

/**
 * The download: a plain GET of a pre-signed URL, with NO Authorization header. A redirect is never
 * followed blindly: each hop is checked against the same host allow-list, at most
 * R1_MEET_VIDEO_MAX_REDIRECTS hops; a refused hop answers `refusedHost` (its closed class) and no
 * request is sent to it. `hostClass` is the class of the host that served the bytes.
 */
export type R1MeetVideoDownload = (url: string, signal: AbortSignal) => Promise<{
  readonly status: number;
  readonly contentLength: number | null;
  readonly body: AsyncIterable<Uint8Array> | null;
  readonly redirects?: number;
  readonly hostClass?: R1MeetVideoHostClass;
  readonly refusedHost?: R1MeetVideoHostClass;
}>;
export const R1_MEET_VIDEO_MAX_REDIRECTS = 3;

/** M044 A4: what the candidate lane decided for a row whose mixed video is done at Recall. */
export type R1MeetVideoPlan =
  /** Not a candidate-source row: today's copy, exactly. */
  | { readonly kind: 'speaker' }
  /** Copy the mixed file as today, and write what it shows with the ready row. */
  | {
      readonly kind: 'copy';
      readonly content: 'mixed_single' | 'mixed_multi';
      /** `unclassified` (M044 A6): neither the parts nor the candidate map could say. */
      readonly classifiedBy: 'candidate_map' | 'recall_parts' | 'unclassified';
    }
  /**
   * Not yet decidable (the per-participant list is still being made): back to awaiting. `free` (M044
   * A6): the claim is given back, so the wait never spends the row's attempts (the lane bounds it).
   */
  | { readonly kind: 'wait'; readonly code: string; readonly seconds: number; readonly free?: boolean }
  /** The lane moved the row to `composing` itself (or ended it): its answer. */
  | { readonly kind: 'composing'; readonly result: R1MeetVideoResult };

/** M044 A4: the candidate recording lane (see the header). */
export interface R1MeetVideoCandidateLane {
  plan(row: R1MeetVideoRow, media: RecallBotMedia): Promise<R1MeetVideoPlan>;
  /** One poll of a `composing` row. */
  poll(row: R1MeetVideoRow): Promise<R1MeetVideoResult>;
  /** After a run that ended (`done`), or a run on a settled row: today's `result` when nothing is owed. */
  settled(sessionId: string, result: R1MeetVideoResult): Promise<R1MeetVideoResult>;
  /** Re-enqueue composing rows and running watcher jobs whose run went quiet. */
  sweep(enqueue: (sessionId: string) => Promise<unknown>): Promise<void>;
}

export interface R1MeetVideoLog {
  info(meta: Record<string, unknown>): void;
  warn(meta: Record<string, unknown>): void;
  error(meta: Record<string, unknown>): void;
}

export interface R1MeetVideoDeps {
  readonly rows: R1MeetVideoStore;
  /** The R2 store and its bucket, or null while the recording secrets are not configured. */
  readonly storage: () => { readonly store: R1ObjectStore; readonly bucket: string } | null;
  /** The Recall port, or null while no Recall key is configured. */
  readonly recall: () => R1MeetVideoRecallPort | null;
  readonly download: R1MeetVideoDownload;
  readonly now: () => number;
  readonly log: R1MeetVideoLog;
  /** M044 A4: the candidate lane; absent = today's lane for every row. */
  readonly candidate?: R1MeetVideoCandidateLane;
}

export type R1MeetVideoResult =
  | { readonly outcome: 'done'; readonly code: string }
  | { readonly outcome: 'defer'; readonly code: string; readonly delaySeconds: number };

const done = (code: string): R1MeetVideoResult => Object.freeze({ outcome: 'done' as const, code });
const wait = (code: string, delaySeconds: number): R1MeetVideoResult =>
  Object.freeze({ outcome: 'defer' as const, code, delaySeconds });

/** The object key of a row: inside the attempt's recording prefix (0155 CHECK). */
export function r1MeetVideoKey(row: Pick<R1MeetVideoRow, 'round_id' | 'session_id'>): string {
  return `r1/${row.round_id}/${row.session_id}/${R1_MEET_VIDEO_FILE}`;
}

function ageMs(deps: R1MeetVideoDeps, row: R1MeetVideoRow): number {
  const created = Date.parse(row.created_at);
  return Number.isFinite(created) ? deps.now() - created : 0;
}

async function end(deps: R1MeetVideoDeps, row: R1MeetVideoRow, status: 'none' | 'failed', reason: string,
  extra: Record<string, unknown> = {}): Promise<R1MeetVideoResult> {
  await deps.rows.update(row.session_id, ['fetching'], {
    status, failure_reason: reason, upload_id: null, updated_at: new Date(deps.now()).toISOString(), ...extra,
  });
  if (status === 'failed') deps.log.warn({ error_category: R1_MEET_VIDEO_LOGS.failed, error_type: reason });
  return done(`${status}_${reason}`);
}

/**
 * Back to awaiting so the sweep re-enqueues it later; the attempt is not lost. `free` (M044 A6): the
 * claim this run took is given back (a wait the candidate lane bounds by its own deadline).
 */
async function later(deps: R1MeetVideoDeps, row: R1MeetVideoRow, code: string, seconds: number, free = false): Promise<R1MeetVideoResult> {
  await deps.rows.update(row.session_id, ['fetching'], {
    status: 'awaiting', upload_id: null, updated_at: new Date(deps.now()).toISOString(),
    ...(free ? { attempts: Math.max(0, row.attempts - 1) } : {}),
  });
  return wait(code, seconds);
}

/** One run of the job (see the header). Never throws for a Recall, download or storage failure. */
export async function runR1MeetVideoFetch(deps: R1MeetVideoDeps, sessionId: string): Promise<R1MeetVideoResult> {
  const result = await runFetch(deps, sessionId);
  if (deps.candidate === undefined || result.outcome !== 'done' || result.code === 'row_missing' || result.code === 'claim_lost') return result;
  return deps.candidate.settled(sessionId, result);
}

async function runFetch(deps: R1MeetVideoDeps, sessionId: string): Promise<R1MeetVideoResult> {
  const current = await deps.rows.get(sessionId);
  if (current === null) return done('row_missing');
  if (current.status === 'composing' && deps.candidate !== undefined) return deps.candidate.poll(current);
  if (current.status !== 'awaiting' && current.status !== 'fetching') return done(`already_${current.status}`);
  const nowIso = new Date(deps.now()).toISOString();
  if (current.attempts >= R1_MEET_VIDEO_MAX_ATTEMPTS) {
    await deps.rows.update(sessionId, ['awaiting', 'fetching'], { status: 'failed', failure_reason: 'fetch_exhausted', upload_id: null, updated_at: nowIso });
    deps.log.warn({ error_category: R1_MEET_VIDEO_LOGS.failed, error_type: 'fetch_exhausted' });
    return done('failed_fetch_exhausted');
  }
  const row = await deps.rows.update(sessionId, ['awaiting', 'fetching'], { status: 'fetching', attempts: current.attempts + 1, updated_at: nowIso });
  if (row === null) return done('claim_lost');

  const recording = await deps.rows.recording(sessionId);
  if (recording === null) return end(deps, row, 'none', 'no_recording');
  if (recording.status === 'deleted' || recording.deleteRequested) return end(deps, row, 'none', 'recording_erased');
  if (row.booking_id !== null && LIVE_BOOKING.has((await deps.rows.bookingStatus(row.booking_id)) ?? '')) {
    return later(deps, row, 'call_live', R1_MEET_VIDEO_CALL_WAIT_SECONDS);
  }
  const recall = deps.recall();
  const storage = deps.storage();
  if (recall === null || storage === null) return later(deps, row, 'unconfigured', R1_MEET_VIDEO_WAIT_SECONDS);

  let plan: R1MeetVideoPlan | null = null;
  for (let refresh = 0; refresh < 2; refresh += 1) {
    let media: RecallBotMedia;
    try {
      media = await recall.getBotMedia(row.recall_bot_id);
    } catch (error) {
      if (isRecallError(error) && error.httpStatus === 404) {
        return end(deps, row, 'failed', 'recall_bot_gone', { recall_media_deleted_at: nowIso });
      }
      return later(deps, row, 'recall_unavailable', R1_MEET_VIDEO_WAIT_SECONDS);
    }
    const video = media.mixedVideo;
    if (video === null) {
      // No video was asked for (the switch was off, or the create fell back to no video): Recall has
      // no recording at all, or has finished it without a mixed video. Ended at once, on this ONE
      // read: no wait, no alert, and the staff view keeps today's audio-only note.
      if (media.recordingCount === 0 || R1_MEET_VIDEO_RECORDING_SETTLED.has(media.recordingStatus ?? '')) {
        return end(deps, row, 'none', 'no_video', { recall_media_deleted_at: nowIso });
      }
      return ageMs(deps, row) >= R1_MEET_VIDEO_NO_VIDEO_AFTER_MS
        ? end(deps, row, 'none', 'no_video', { recall_media_deleted_at: nowIso })
        : later(deps, row, 'no_video_yet', R1_MEET_VIDEO_WAIT_SECONDS);
    }
    if (video.status === 'failed') return end(deps, row, 'failed', 'recall_video_failed');
    if (video.status === 'deleted') return end(deps, row, 'failed', 'recall_media_gone', { recall_media_deleted_at: nowIso });
    if (video.status !== 'done' || video.downloadUrl === null) {
      return ageMs(deps, row) >= R1_MEET_VIDEO_NOT_READY_AFTER_MS
        ? end(deps, row, 'failed', 'recall_not_ready')
        : later(deps, row, 'recall_processing', R1_MEET_VIDEO_WAIT_SECONDS);
    }
    const hostClass = r1MeetVideoHostClass(video.downloadUrl);
    if (!r1MeetVideoHostAllowed(hostClass)) {
      deps.log.error({ error_category: R1_MEET_VIDEO_LOGS.hostNotAllowed, error_type: hostClass });
      // Left at Recall for its 48 h: the sweep never deletes a host_not_allowed row's media.
      return end(deps, row, 'failed', 'host_not_allowed');
    }
    // M044 A4: the candidate lane decides once per run (an expired link re-reads only the media).
    if (deps.candidate !== undefined && plan === null) {
      plan = await deps.candidate.plan(row, media);
      if (plan.kind === 'wait') return later(deps, row, plan.code, plan.seconds, plan.free === true);
      if (plan.kind === 'composing') return plan.result;
    }
    const extra = plan !== null && plan.kind === 'copy' ? { content: plan.content, classified_by: plan.classifiedBy } : undefined;
    const copied = await copyToStore(deps, row, storage, video.downloadUrl, media.recordingStartedAt, hostClass, extra);
    if (copied === 'expired') continue;
    return copied;
  }
  return later(deps, row, 'link_expired', R1_MEET_VIDEO_WAIT_SECONDS);
}

/** Abort an upload, best effort (a failed abort is the sweep's orphan cleanup). */
async function abortQuietly(store: R1ObjectStore, key: string, uploadId: string): Promise<void> {
  try { await store.abortMultipart(key, uploadId); } catch { /* the sweep aborts orphans */ }
}

/**
 * Stream the link into a multipart upload: ONE part (16 MiB) in memory at a time, hashed and scanned
 * as it passes. Every part but the last is exactly R1_MEET_VIDEO_PART_BYTES (R2's uniform-part rule):
 * a chunk that crosses the boundary is split and its rest starts the next part, so memory stays at
 * about one part plus one chunk. Answers the run's result, or `expired` when the link must be asked
 * for again.
 */
async function copyToStore(
  deps: R1MeetVideoDeps,
  row: R1MeetVideoRow,
  storage: { readonly store: R1ObjectStore; readonly bucket: string },
  url: string,
  recordingStartedAt: string | null,
  hostClass: R1MeetVideoHostClass,
  /** M044 A4: what the candidate lane writes with the ready row (absent for every other row). */
  extra?: Readonly<Record<string, unknown>>,
): Promise<R1MeetVideoResult | 'expired'> {
  const { store, bucket } = storage;
  const key = r1MeetVideoKey(row);
  const controller = new AbortController();
  let response: Awaited<ReturnType<R1MeetVideoDownload>>;
  try {
    response = await deps.download(url, controller.signal);
  } catch {
    return later(deps, row, 'download_unavailable', R1_MEET_VIDEO_WAIT_SECONDS);
  }
  if (response.refusedHost !== undefined) {
    // A redirect to a host off the allow-list: nothing was sent to it; the media stays at Recall.
    deps.log.error({ error_category: R1_MEET_VIDEO_LOGS.hostNotAllowed, error_type: `redirect_${response.refusedHost}` });
    return end(deps, row, 'failed', 'host_not_allowed');
  }
  if (response.status === 403 || response.status === 410) return 'expired';
  if (response.status !== 200 || response.body === null) return later(deps, row, `download_http_${response.status >= 500 ? '5xx' : 'other'}`, R1_MEET_VIDEO_WAIT_SECONDS);
  if (response.contentLength !== null && response.contentLength > R1_MEET_VIDEO_MAX_BYTES) {
    controller.abort();
    return end(deps, row, 'failed', 'too_large');
  }

  let uploadId: string;
  try {
    uploadId = await store.createMultipart(key, 'video/mp4');
  } catch (error) {
    logStorageFailure(deps, 'create', error);
    controller.abort();
    return later(deps, row, 'storage_unavailable', R1_MEET_VIDEO_WAIT_SECONDS);
  }
  await deps.rows.patch(row.session_id, { upload_id: uploadId, bucket, updated_at: new Date(deps.now()).toISOString() });

  const hash = createHash('sha256');
  const facts = createMp4FactsScanner();
  const parts: Array<{ n: number; etag: string }> = [];
  // The bytes of the part being filled: views of the stream's chunks, never more than one part's worth.
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let total = 0;
  const flush = async (): Promise<void> => {
    if (pendingBytes === 0) return; // never a zero-length part (an exact multiple ends on a full part)
    const body = Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    const n = parts.length + 1;
    let etag: string;
    try {
      etag = await store.uploadPart(key, uploadId, n, body);
    } catch (error) {
      // Logged here so the line tells a storage failure from a download stream break (both defer
      // `copy_interrupted` below).
      logStorageFailure(deps, 'part', error);
      throw error;
    }
    parts.push({ n, etag });
  };
  try {
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > R1_MEET_VIDEO_MAX_BYTES) {
        controller.abort();
        await abortQuietly(store, key, uploadId);
        return end(deps, row, 'failed', 'too_large');
      }
      hash.update(chunk);
      facts.push(chunk);
      let rest = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      while (rest.length > 0) {
        // Take only what completes the current part; the rest of the chunk starts the next one.
        const take = Math.min(rest.length, R1_MEET_VIDEO_PART_BYTES - pendingBytes);
        pending.push(take === rest.length ? rest : rest.subarray(0, take));
        pendingBytes += take;
        rest = rest.subarray(take);
        if (pendingBytes === R1_MEET_VIDEO_PART_BYTES) await flush();
      }
    }
    await flush();
  } catch {
    controller.abort();
    await abortQuietly(store, key, uploadId);
    return later(deps, row, 'copy_interrupted', R1_MEET_VIDEO_WAIT_SECONDS);
  }
  const seen = facts.facts();
  if (total === 0 || !seen.isMp4) {
    await abortQuietly(store, key, uploadId);
    return end(deps, row, 'failed', total === 0 ? 'empty_file' : 'not_mp4');
  }
  // The recording may have been erased while we copied: never store after an erase.
  const recording = await deps.rows.recording(row.session_id);
  if (recording === null || recording.status === 'deleted' || recording.deleteRequested) {
    await abortQuietly(store, key, uploadId);
    return end(deps, row, 'none', 'recording_erased');
  }
  try {
    await store.completeMultipart(key, uploadId, parts);
  } catch (error) {
    logStorageFailure(deps, 'complete', error);
    await abortQuietly(store, key, uploadId);
    return later(deps, row, 'storage_unavailable', R1_MEET_VIDEO_WAIT_SECONDS);
  }
  let head: Awaited<ReturnType<R1ObjectStore['head']>>;
  try {
    head = await store.head(key);
  } catch (error) {
    logStorageFailure(deps, 'head', error);
    // The upload is already complete (this abort finds nothing); the next run copies over the object.
    await abortQuietly(store, key, uploadId);
    return later(deps, row, 'storage_unavailable', R1_MEET_VIDEO_WAIT_SECONDS);
  }
  if (head === null || head.bytes !== total) {
    await store.remove([key]).catch(() => undefined);
    return later(deps, row, 'verify_failed', R1_MEET_VIDEO_WAIT_SECONDS);
  }
  const etag = head.etag;
  const nowIso = new Date(deps.now()).toISOString();
  const stored = await deps.rows.update(row.session_id, ['fetching'], {
    status: 'ready', bucket, key, upload_id: null, bytes: total, sha256: hash.digest('hex'), etag, content_type: 'video/mp4',
    recording_started_at: recordingStartedAt, duration_ms: seen.durationMs, width: seen.width, height: seen.height,
    failure_reason: null, fetched_at: nowIso, updated_at: nowIso, ...extra,
  });
  if (stored === null) {
    // An erase took the row meanwhile: our copy is under the erased prefix; remove it now.
    await store.remove([key]).catch(() => undefined);
    return done('erased_meanwhile');
  }
  // The closed host class (and how many checked redirects) rides with the buckets, so the allow-list
  // can be tightened once the first real files show where Recall serves them from.
  const servedBy = response.hostClass ?? hostClass;
  deps.log.info({
    error_category: R1_MEET_VIDEO_LOGS.stored,
    error_type: `${r1MeetVideoFactsBuckets(total, seen.durationMs, seen.height)}_host_${servedBy}_redir_${Math.min(response.redirects ?? 0, 9)}`,
  });
  await deleteAtRecall(deps, stored);
  return done('stored');
}

/** Is a Recall delete answer a success? 2xx, 409 (already deleting) and 404 (the bot is gone). */
function recallDeleteSettled(error: unknown): boolean {
  return isRecallError(error) && (error.httpStatus === 409 || error.httpStatus === 404);
}

/**
 * Delete the row's media at Recall. A success (or 409/404) records `recall_media_deleted_at`; anything
 * else (400 while still in progress, 5xx, no key) is left to the sweep with a closed error code.
 */
export async function deleteAtRecall(deps: R1MeetVideoDeps, row: R1MeetVideoRow): Promise<boolean> {
  const nowIso = new Date(deps.now()).toISOString();
  const recall = deps.recall();
  if (recall === null) return false;
  try {
    await recall.deleteBotMedia(row.recall_bot_id);
  } catch (error) {
    if (!recallDeleteSettled(error)) {
      const code = isRecallError(error) ? `${error.category}${error.httpStatus === null ? '' : `:${error.httpStatus}`}` : 'unknown';
      await deps.rows.patch(row.session_id, { recall_delete_attempts: row.recall_delete_attempts + 1, recall_delete_error: code.slice(0, 64) });
      deps.log.warn({ error_category: R1_MEET_VIDEO_LOGS.recallDeleteFailed, error_type: code.slice(0, 64) });
      return false;
    }
  }
  await deps.rows.patch(row.session_id, { recall_media_deleted_at: nowIso, recall_delete_error: null });
  deps.log.info({ error_category: R1_MEET_VIDEO_LOGS.recallDeleted, error_type: row.status });
  return true;
}

/** The sweep's bounds. */
export const R1_MEET_VIDEO_SWEEP_BATCH = 25;
/** An awaiting row untouched this long gets its job again. */
export const R1_MEET_VIDEO_REDRIVE_AFTER_MS = 10 * 60 * 1000;
/** A row still owing its Recall delete this long after it was opened raises the overdue alert. */
export const R1_MEET_VIDEO_RECALL_OVERDUE_MS = 24 * 60 * 60 * 1000;
/** Past Recall's 48 h retention (plus slack) the media is gone at Recall by itself. */
export const R1_MEET_VIDEO_RECALL_RETAINED_MS = 50 * 60 * 60 * 1000;

export interface R1MeetVideoSweepReport {
  opened: number;
  redriven: number;
  recallDeleted: number;
  recallFailed: number;
  overdue: number;
  purged: number;
}

/**
 * The lane's sweep (called from `r1.sweep`, every 15 minutes): re-enqueue open rows whose job went
 * quiet; send every Recall delete still owed (never for a `host_not_allowed` row, whose media stays at
 * Recall for its 48 h); drain the purge outbox of deleted rows; alert once per run when any delete is
 * overdue (more than 24 h). Bounded; each part try/caught so one failure never stops the others.
 */
export async function sweepR1MeetVideos(
  deps: R1MeetVideoDeps,
  enqueue: (sessionId: string) => Promise<unknown>,
): Promise<R1MeetVideoSweepReport> {
  const report: R1MeetVideoSweepReport = { opened: 0, redriven: 0, recallDeleted: 0, recallFailed: 0, overdue: 0, purged: 0 };
  const nowMs = deps.now();
  try {
    // The bind trigger never fails the bind: a row it could not open is opened here (bounded, idempotent).
    report.opened = await deps.rows.openMissing(R1_MEET_VIDEO_SWEEP_BATCH, new Date(nowMs).toISOString());
  } catch { /* the next run */ }
  try {
    for (const row of await deps.rows.listOpen(new Date(nowMs - R1_MEET_VIDEO_REDRIVE_AFTER_MS).toISOString(), R1_MEET_VIDEO_SWEEP_BATCH)) {
      if (row.status === 'fetching' && row.upload_id !== null && row.key === null) {
        // A run that died mid-copy: its upload is aborted by the next run's fresh start.
        const storage = deps.storage();
        if (storage !== null) await abortQuietly(storage.store, r1MeetVideoKey(row), row.upload_id);
      }
      await enqueue(row.session_id);
      report.redriven += 1;
    }
  } catch { /* the next run */ }
  try {
    for (const row of await deps.rows.listRecallOwed(R1_MEET_VIDEO_SWEEP_BATCH)) {
      const age = nowMs - Date.parse(row.created_at);
      if (row.status === 'failed') {
        // A failed copy (not_mp4, too_large, fetch_exhausted, host_not_allowed, ...) is never deleted
        // by us: the media stays at Recall for its 48 h so it can be recovered by hand (runbook), and
        // Recall's own retention removes it. Recorded once that has passed. An erase turns the row
        // `deleted` first, and a deleted row's media IS deleted here.
        if (age >= R1_MEET_VIDEO_RECALL_RETAINED_MS) await deps.rows.patch(row.session_id, { recall_media_deleted_at: new Date(nowMs).toISOString() });
        continue;
      }
      if (age >= R1_MEET_VIDEO_RECALL_OVERDUE_MS) report.overdue += 1;
      if (await deleteAtRecall(deps, row)) report.recallDeleted += 1; else report.recallFailed += 1;
    }
  } catch { /* the next run */ }
  try {
    const recall = deps.recall();
    for (const purge of recall === null ? [] : await deps.rows.listPurge(R1_MEET_VIDEO_SWEEP_BATCH)) {
      try {
        await recall!.deleteBotMedia(purge.recall_bot_id);
      } catch (error) {
        if (!recallDeleteSettled(error)) {
          await deps.rows.settlePurge(purge.id, { attempts: purge.attempts + 1, last_error_code: isRecallError(error) ? error.category : 'unknown' });
          if (nowMs - Date.parse(purge.queued_at) >= R1_MEET_VIDEO_RECALL_OVERDUE_MS) report.overdue += 1;
          continue;
        }
      }
      await deps.rows.settlePurge(purge.id, { done_at: new Date(nowMs).toISOString() });
      report.purged += 1;
    }
  } catch { /* the next run */ }
  if (deps.candidate !== undefined) {
    try { await deps.candidate.sweep(enqueue); } catch { /* the next run */ }
  }
  if (report.overdue > 0) deps.log.error({ error_category: R1_MEET_VIDEO_LOGS.recallDeleteOverdue, error_type: `rows_${Math.min(report.overdue, 99)}` });
  return report;
}
