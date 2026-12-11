/**
 * The Meet video rows (migration 0155) over the service-role client: narrow reads and compare-and-set
 * writes for the recording lane (meet-video.ts). Errors are the closed `r1_meet_video_db_error`; no
 * row value, key or URL ever reaches a message.
 */
import type { R1DbClient } from '../../../services/r1-assessment.js';

export const R1_MEET_VIDEOS_TABLE = 'interview_round_meet_videos';
export const R1_MEET_VIDEO_PURGE_TABLE = 'r1_meet_video_recall_purge';
export const R1_MEET_VIDEO_OPEN_MISSING_RPC = 'open_missing_r1_meet_video_rows';
export const R1_MEET_VIDEO_DB_ERROR = 'r1_meet_video_db_error';

/** `composing` (0174, M044 A4): the integrity watcher is building the candidate-only file. */
export type R1MeetVideoStatus = 'awaiting' | 'fetching' | 'composing' | 'ready' | 'none' | 'failed' | 'deleted';
/** 0174: what a stored file shows (null before 0174 and for rows that did not record the candidate source). */
export type R1MeetVideoContent = 'mixed_single' | 'mixed_multi' | 'composite_source' | 'composite_360';

export interface R1MeetVideoRow {
  readonly session_id: string;
  readonly round_id: string;
  readonly booking_id: string | null;
  readonly recall_bot_id: string;
  readonly status: R1MeetVideoStatus;
  readonly bucket: string | null;
  readonly key: string | null;
  readonly upload_id: string | null;
  readonly bytes: number | null;
  readonly etag: string | null;
  readonly recording_started_at: string | null;
  readonly duration_ms: number | null;
  readonly attempts: number;
  readonly failure_reason: string | null;
  readonly recall_media_deleted_at: string | null;
  readonly recall_delete_attempts: number;
  readonly created_at: string;
  readonly updated_at: string;
  /** The stored file's own facts (0155; display only). */
  readonly width?: number | null;
  readonly height?: number | null;
  /** 0174 (M044 A4). */
  readonly content?: R1MeetVideoContent | null;
  /** `unclassified` (M044 A6): a mixed file stored when neither the parts nor the map could say. */
  readonly classified_by?: 'candidate_map' | 'recall_parts' | 'unclassified' | null;
}

const COLUMNS = 'session_id,round_id,booking_id,recall_bot_id,status,bucket,key,upload_id,bytes,etag,recording_started_at,duration_ms,'
  + 'attempts,failure_reason,recall_media_deleted_at,recall_delete_attempts,created_at,updated_at,width,height,content,classified_by';

export interface R1MeetVideoPurgeRow {
  readonly id: string;
  readonly recall_bot_id: string;
  readonly attempts: number;
  readonly queued_at: string;
}

export interface R1MeetVideoStore {
  get(sessionId: string): Promise<R1MeetVideoRow | null>;
  /** Compare-and-set: only from one of `from`. Answers the row after the write, or null when it lost. */
  update(sessionId: string, from: readonly R1MeetVideoStatus[], patch: Record<string, unknown>): Promise<R1MeetVideoRow | null>;
  /** A plain write that does not move the status (Recall-side delete bookkeeping). */
  patch(sessionId: string, patch: Record<string, unknown>): Promise<void>;
  /** The attempt's recording row (0127), its status and whether an erase was asked for; null when none. */
  recording(sessionId: string): Promise<{ status: string; deleteRequested: boolean } | null>;
  /** The booking's status, or null when the booking is gone. */
  bookingStatus(bookingId: string): Promise<string | null>;
  /** Rows awaiting or fetching, untouched since `before`, oldest first. */
  listOpen(before: string, limit: number): Promise<R1MeetVideoRow[]>;
  /** Rows that still owe their Recall-side delete, oldest first. */
  listRecallOwed(limit: number): Promise<R1MeetVideoRow[]>;
  listPurge(limit: number): Promise<R1MeetVideoPurgeRow[]>;
  /** 0155 open_missing_r1_meet_video_rows: open the rows the bind trigger skipped; answers how many. */
  openMissing(limit: number, nowIso: string): Promise<number>;
  settlePurge(id: string, patch: Record<string, unknown>): Promise<void>;
}

const fail = (): never => {
  throw new Error(R1_MEET_VIDEO_DB_ERROR);
};
type Answer = { data: unknown; error: unknown };
async function run(query: PromiseLike<Answer>): Promise<unknown> {
  let answer: Answer;
  try { answer = await query; } catch { return fail(); }
  if (!answer || answer.error) return fail();
  return answer.data;
}
const rows = <T>(data: unknown): T[] => (Array.isArray(data) ? (data as T[]) : fail());

export function createR1MeetVideoStore(db: R1DbClient): R1MeetVideoStore {
  const table = () => db.from(R1_MEET_VIDEOS_TABLE);
  return Object.freeze({
    async get(sessionId: string) {
      return (await run(table().select(COLUMNS).eq('session_id', sessionId).maybeSingle())) as R1MeetVideoRow | null;
    },
    async update(sessionId: string, from: readonly R1MeetVideoStatus[], patch: Record<string, unknown>) {
      const data = await run(table().update(patch).eq('session_id', sessionId).in('status', [...from]).select(COLUMNS));
      const list = rows<R1MeetVideoRow>(data);
      return list[0] ?? null;
    },
    async patch(sessionId: string, patch: Record<string, unknown>) {
      await run(table().update(patch).eq('session_id', sessionId));
    },
    async recording(sessionId: string) {
      const row = (await run(db.from('interview_round_recordings').select('status,delete_requested_at')
        .eq('session_id', sessionId).maybeSingle())) as { status: string; delete_requested_at: string | null } | null;
      return row === null ? null : { status: row.status, deleteRequested: row.delete_requested_at !== null };
    },
    async bookingStatus(bookingId: string) {
      const row = (await run(db.from('r1_meet_bookings').select('status').eq('id', bookingId).maybeSingle())) as { status: string } | null;
      return row?.status ?? null;
    },
    async listOpen(before: string, limit: number) {
      return rows<R1MeetVideoRow>(await run(table().select(COLUMNS).in('status', ['awaiting', 'fetching'])
        .lte('updated_at', before).order('updated_at', { ascending: true }).limit(limit)));
    },
    async listRecallOwed(limit: number) {
      return rows<R1MeetVideoRow>(await run(table().select(COLUMNS).is('recall_media_deleted_at', null)
        .in('status', ['ready', 'none', 'failed', 'deleted']).order('updated_at', { ascending: true }).limit(limit)));
    },
    async listPurge(limit: number) {
      return rows<R1MeetVideoPurgeRow>(await run(db.from(R1_MEET_VIDEO_PURGE_TABLE).select('id,recall_bot_id,attempts,queued_at')
        .is('done_at', null).order('queued_at', { ascending: true }).limit(limit)));
    },
    async openMissing(limit: number, nowIso: string) {
      const opened = await run(db.rpc(R1_MEET_VIDEO_OPEN_MISSING_RPC, { p_limit: limit, p_now: nowIso }));
      return typeof opened === 'number' && Number.isInteger(opened) && opened >= 0 ? opened : fail();
    },
    async settlePurge(id: string, patch: Record<string, unknown>) {
      await run(db.from(R1_MEET_VIDEO_PURGE_TABLE).update(patch).eq('id', id));
    },
  });
}
