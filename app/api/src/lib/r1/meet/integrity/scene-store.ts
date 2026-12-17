/**
 * The vision bundle's data port (migration 0221, `r1_integrity_scene_notes`): one row per KEPT scene
 * note (a note that backed something Lexy said), written once with its stored frame's key and size;
 * and the one read the voice's look and keep routes need (the booking of a session).
 *
 * The database enforces the invariants: append-only (the service role has SELECT and INSERT only, and
 * an UPDATE trigger refuses any change), one row per (session, note id), and the erase refusal
 * (`r1_integrity_erased`, raised under a FOR SHARE lock on the recording row). So a write is an INSERT
 * that IGNORES a duplicate of the unique key: a retried still-done is a no-op, never a second row.
 *
 * There is NO reader of the notes here or anywhere else in the API (owner ruling M11: no staff page,
 * review, export or Ask Hiku read of notes or frames in this bundle).
 *
 * Before 0221 is applied the table does not exist: the insert fails with a closed
 * `R1IntegrityStoreError` (the route answers 503 and the watcher drops that one post), never a 500.
 * Failures never carry a message, a value, an id or a note.
 */
import type { supabase } from '../../../supabase.js';
import { R1IntegrityStoreError, R1_INTEGRITY_DB_ERROR } from './store.js';
import type { R1LexySceneNote, R1LexySceneReason } from './scene.js';

type Db = typeof supabase;

/** The unique key a duplicate is ignored on (0221 `uq_r1_integrity_scene_notes_note`). */
export const R1_INTEGRITY_SCENE_NOTE_KEY = 'session_id,note_id';

export interface R1IntegritySceneNoteRow {
  readonly sessionId: string;
  readonly roundId: string;
  readonly noteId: string;
  readonly epoch: number;
  readonly reason: R1LexySceneReason;
  readonly note: R1LexySceneNote;
  readonly frameKey: string;
  readonly frameBytes: number;
  readonly model: string;
  readonly latencyMs: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
}

/**
 * `inserted`: a new row. `duplicate`: the (session, note id) row was already stored (success).
 * `erased`: the attempt's recording is erased or asked to be; nothing was written. `not_found`: the
 * (session, round) pair is not an R1 attempt.
 */
export type R1IntegritySceneNoteAnswer = 'inserted' | 'duplicate' | 'erased' | 'not_found';

export interface R1IntegritySceneStore {
  /** The booking whose attempt is this session, or null (none, or more than one). */
  bookingIdOfSession(sessionId: string): Promise<string | null>;
  insertNote(row: R1IntegritySceneNoteRow): Promise<R1IntegritySceneNoteAnswer>;
  /**
   * True only when the (session, note id) row is known to be stored. One indexed read (the unique
   * key), at most R1_INTEGRITY_SCENE_NOTE_READ_MS; a failed, slow or refused read (0221 not applied)
   * is false. Never throws.
   */
  noteStored(sessionId: string, noteId: string): Promise<boolean>;
}

/** The bound on the stored-note read of /scene/still-url (D3b). */
export const R1_INTEGRITY_SCENE_NOTE_READ_MS = 1_500;

const FOREIGN_KEY_VIOLATION = '23503';

interface DbAnswer {
  readonly data: unknown;
  readonly error: { readonly code?: unknown; readonly message?: unknown } | null;
}

async function run(query: PromiseLike<unknown>): Promise<DbAnswer> {
  let answer: unknown;
  try {
    answer = await query;
  } catch {
    throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
  }
  if (answer === null || typeof answer !== 'object') throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
  return answer as DbAnswer;
}

function rowsOf(answer: DbAnswer): Record<string, unknown>[] {
  if (answer.error) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
  if (answer.data === null || answer.data === undefined) return [];
  if (!Array.isArray(answer.data)) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
  return answer.data as Record<string, unknown>[];
}

export function createR1IntegritySceneStore(db: Db): R1IntegritySceneStore {
  return Object.freeze({
    async bookingIdOfSession(sessionId: string): Promise<string | null> {
      const rows = rowsOf(await run(db.from('r1_meet_bookings').select('id').eq('session_id', sessionId).limit(2)));
      if (rows.length !== 1) return null;
      const id = rows[0]!.id;
      return typeof id === 'string' && id.length > 0 ? id : null;
    },

    async insertNote(row: R1IntegritySceneNoteRow): Promise<R1IntegritySceneNoteAnswer> {
      const answer = await run(
        db.from('r1_integrity_scene_notes')
          .upsert([{
            session_id: row.sessionId,
            round_id: row.roundId,
            note_id: row.noteId,
            epoch: row.epoch,
            reason: row.reason,
            note: row.note,
            frame_key: row.frameKey,
            frame_bytes: row.frameBytes,
            model: row.model,
            latency_ms: row.latencyMs,
            tokens_in: row.tokensIn,
            tokens_out: row.tokensOut,
          }], { onConflict: R1_INTEGRITY_SCENE_NOTE_KEY, ignoreDuplicates: true })
          .select('id'),
      );
      if (answer.error) {
        const message = typeof answer.error.message === 'string' ? answer.error.message : '';
        if (message.includes('r1_integrity_erased')) return 'erased';
        if (answer.error.code === FOREIGN_KEY_VIOLATION) return 'not_found';
        throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
      }
      return rowsOf(answer).length > 0 ? 'inserted' : 'duplicate';
    },

    async noteStored(sessionId: string, noteId: string): Promise<boolean> {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), R1_INTEGRITY_SCENE_NOTE_READ_MS);
      });
      const read = (async (): Promise<boolean> => {
        try {
          const rows = rowsOf(await run(
            db.from('r1_integrity_scene_notes').select('id').eq('session_id', sessionId).eq('note_id', noteId).limit(1),
          ));
          return rows.length > 0;
        } catch {
          return false;
        }
      })();
      try {
        return await Promise.race([read, late]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  });
}
