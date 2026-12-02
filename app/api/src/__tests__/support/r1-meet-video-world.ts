/**
 * An offline world for the Meet video lane (lib/r1/recording/meet-video.ts): an in-memory row store
 * that behaves like the 0155 table's compare-and-set, the REAL in-memory R2 store, a scripted Recall
 * port and a scripted download that streams synthetic MP4 bytes in chunks while counting how many
 * bytes are buffered in the lane at once. No network, no database, no real ids.
 */
import { RecallError } from '../../integrations/recall/errors.js';
import type { RecallBotMedia } from '../../integrations/recall/types.js';
import { MemoryR1ObjectStore } from '../../lib/r1/recording/memory-store.js';
import type { R1MeetVideoDeps, R1MeetVideoDownload } from '../../lib/r1/recording/meet-video.js';
import type { R1MeetVideoPurgeRow, R1MeetVideoRow, R1MeetVideoStatus, R1MeetVideoStore } from '../../lib/r1/recording/meet-video-store.js';

export const ROUND = '7f155000-0000-4000-8000-001100000001';
export const SESSION = '7f155000-0000-4000-8000-001200000001';
export const BOOKING = '7f155000-0000-4000-8000-004000000001';
export const BOT = '7f155000-0000-4000-8000-003000000001';
export const RECALL_URL = 'https://us-west-2-recallai-production-bot-data.s3.amazonaws.com/v.mp4?X-Amz-Signature=sig';
export const T0 = Date.parse('2026-12-03T05:00:00.000Z');

export function createMeetVideoWorld() {
  let nowMs = T0 + 60 * 60 * 1000;
  const logs: Array<{ level: string; meta: Record<string, unknown> }> = [];
  const row: Record<string, unknown> = {
    session_id: SESSION, round_id: ROUND, booking_id: BOOKING, recall_bot_id: BOT, status: 'awaiting', bucket: null,
    key: null, upload_id: null, bytes: null, etag: null, recording_started_at: null, attempts: 0, failure_reason: null,
    recall_media_deleted_at: null, recall_delete_attempts: 0, created_at: new Date(T0).toISOString(), updated_at: new Date(T0).toISOString(),
  };
  const rows = new Map<string, Record<string, unknown>>([[SESSION, row]]);
  const purge: Array<R1MeetVideoPurgeRow & { done_at?: string | null; last_error_code?: string }> = [];
  const openMissing = { calls: 0, pending: 0 };
  const state = { recording: { status: 'ready', deleteRequested: false } as { status: string; deleteRequested: boolean } | null, booking: 'completed' as string | null };
  const store: R1MeetVideoStore = {
    async get(id) { const r = rows.get(id); return r ? (structuredClone(r) as unknown as R1MeetVideoRow) : null; },
    async update(id, from, patch) {
      const r = rows.get(id);
      if (!r || !(from as readonly string[]).includes(r.status as R1MeetVideoStatus)) return null;
      Object.assign(r, patch);
      return structuredClone(r) as unknown as R1MeetVideoRow;
    },
    async patch(id, patch) { const r = rows.get(id); if (r) Object.assign(r, patch); },
    async recording() { return state.recording; },
    async bookingStatus() { return state.booking; },
    async listOpen(before) {
      return [...rows.values()].filter((r) => ['awaiting', 'fetching'].includes(String(r.status)) && String(r.updated_at) <= before)
        .map((r) => structuredClone(r) as unknown as R1MeetVideoRow);
    },
    async listRecallOwed() {
      return [...rows.values()].filter((r) => r.recall_media_deleted_at === null && ['ready', 'none', 'failed', 'deleted'].includes(String(r.status)))
        .map((r) => structuredClone(r) as unknown as R1MeetVideoRow);
    },
    async listPurge() { return purge.filter((p) => !p.done_at).map((p) => ({ ...p })); },
    async openMissing(limit) { openMissing.calls += 1; const n = Math.min(openMissing.pending, limit); openMissing.pending -= n; return n; },
    async settlePurge(id, patch) { Object.assign(purge.find((p) => p.id === id)!, patch); },
  };
  const r2 = new MemoryR1ObjectStore({ now: () => nowMs, minPartSize: 5 * 1024 * 1024 });
  const recallCalls: string[] = [];
  const mediaScript: Array<RecallBotMedia | Error> = [];
  const deleteScript: Array<Error | null> = [];
  const recall = {
    async getBotMedia(id: string): Promise<RecallBotMedia> {
      recallCalls.push(`get:${id}`);
      const next = mediaScript.shift() ?? { id, recordingCount: 1, recordingStartedAt: new Date(T0).toISOString(), recordingStatus: 'done',
        mixedVideo: { status: 'done', downloadUrl: RECALL_URL } };
      if (next instanceof Error) throw next;
      return next;
    },
    async deleteBotMedia(id: string): Promise<void> {
      recallCalls.push(`delete:${id}`);
      const next = deleteScript.shift();
      if (next) throw next;
    },
  };
  const download = { bytes: Buffer.alloc(0) as Buffer, chunk: 1024 * 1024, status: 200, fail: false, inFlightPeak: 0, urls: [] as string[], statusScript: [] as number[],
    extra: {} as { redirects?: number; hostClass?: 'recall' | 'recall_s3' | 's3_other'; refusedHost?: 'aws_other' | 'other' } };
  const downloader: R1MeetVideoDownload = async (url) => {
    download.urls.push(url);
    const status = download.statusScript.shift() ?? download.status;
    const bytes = download.bytes;
    const chunk = download.chunk;
    async function* body(): AsyncIterable<Uint8Array> {
      for (let at = 0; at < bytes.length; at += chunk) {
        if (download.fail && at > bytes.length / 2) throw new Error('reset');
        yield bytes.subarray(at, at + chunk);
      }
    }
    if (download.extra.refusedHost !== undefined) return { status: 0, contentLength: null, body: null, ...download.extra };
    return { status, contentLength: bytes.length, body: status === 200 ? body() : null, ...download.extra };
  };
  const deps: R1MeetVideoDeps = {
    rows: store,
    storage: () => ({ store: r2, bucket: 'ik-r1-recordings' }),
    recall: () => recall,
    download: downloader,
    now: () => nowMs,
    log: {
      info: (meta) => { logs.push({ level: 'info', meta }); },
      warn: (meta) => { logs.push({ level: 'warn', meta }); },
      error: (meta) => { logs.push({ level: 'error', meta }); },
    },
  };
  return {
    deps, row, rows, purge, state, openMissing, r2, recallCalls, mediaScript, deleteScript, download, logs,
    advance: (ms: number) => { nowMs += ms; },
    recallError: (status: number) => new RecallError(status >= 500 ? 'http_server_error' : status === 404 ? 'not_found' : status === 409 ? 'conflict' : 'bad_request',
      { operation: 'bot.delete_media', httpStatus: status }),
  };
}
