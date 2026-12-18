/**
 * The Lexy vision utterance port (migration 0219, `r1_integrity_utterances`): what Lexy said during a
 * face or camera episode, and which candidate turns were held meanwhile, by transcript turn index, so
 * the R1 assessment can leave them out of the scorer input (scoring-exclusion.ts reads the rows; this
 * port only writes them, for routes/r1-integrity-utterances.ts).
 *
 * The database enforces the invariants: append-only (the service role has SELECT and INSERT only, and
 * an UPDATE trigger refuses any change), one row per (session, speaker, transcript turn index), the
 * speaker / kind / text / source pairing, and the erase refusal (`r1_integrity_erased`, raised under a
 * FOR SHARE lock on the recording row). So a write is an INSERT that IGNORES a duplicate of the unique
 * key (never an upsert that updates): a retried post is a no-op, never a second row.
 *
 * The round is read from the session (`call_sessions.interview_round_id`), never taken from the caller.
 * Any failure other than the closed answers throws `R1IntegrityStoreError` with a closed code: never a
 * message, a value, an id or a line's text.
 */
import type { supabase } from '../../../supabase.js';
import { R1IntegrityStoreError, R1_INTEGRITY_DB_ERROR } from './store.js';

type Db = typeof supabase;

/**
 * Her kinds (0219's closed list, every kind but `candidate_held`, plus 0221's two scene kinds and
 * 0224's three identity kinds).
 */
export const R1_INTEGRITY_UTTERANCE_BOT_KINDS = Object.freeze([
  'face_first',
  'face_repeat',
  'face_past',
  'face_answer',
  'face_ack',
  'video_stopped',
  'second_person_ask',
  'step_out',
  // Vision bundle (0221): her answer about what she sees, and her compliment.
  'scene_answer',
  'compliment',
  // Lexy identity speaks (0224): her first identity line, its repeat, and her thanks once it clears.
  'identity_first',
  'identity_repeat',
  'identity_ack',
] as const);
/** 0224's three kinds, unknown to 0221's kind check. */
export const R1_INTEGRITY_UTTERANCE_IDENTITY_KINDS = Object.freeze(['identity_first', 'identity_repeat', 'identity_ack'] as const);
/** 0221: the kinds that may carry `note_id` (the scene note behind the line). */
export const R1_INTEGRITY_UTTERANCE_NOTE_KINDS = Object.freeze(['scene_answer', 'compliment', 'second_person_ask', 'step_out'] as const);
/** 0221: the kinds that may carry `subject`; `compliment` needs both `note_id` and `subject`. */
export const R1_INTEGRITY_UTTERANCE_SUBJECT_KINDS = Object.freeze(['scene_answer', 'compliment'] as const);
/** The only candidate kind: a candidate turn held during an episode or ask window. */
export const R1_INTEGRITY_UTTERANCE_CANDIDATE_KIND = 'candidate_held';
export const R1_INTEGRITY_UTTERANCE_SOURCES = Object.freeze(['generated', 'fixed', 'frozen'] as const);

export type R1IntegrityUtteranceBotKind = (typeof R1_INTEGRITY_UTTERANCE_BOT_KINDS)[number];
export type R1IntegrityUtteranceSource = (typeof R1_INTEGRITY_UTTERANCE_SOURCES)[number];

/** One row as the route accepted it (already validated against 0219's limits). */
export type R1IntegrityUtterance =
  | {
    readonly episodeId: string;
    readonly flagId: string | null;
    readonly speaker: 'bot';
    readonly kind: R1IntegrityUtteranceBotKind;
    readonly transcriptTurnIndex: number;
    readonly text: string;
    readonly source: R1IntegrityUtteranceSource;
    readonly spokenAt: string | null;
    readonly playedMs: number | null;
    readonly interrupted: boolean;
    /** 0221, only on the note kinds; absent (never sent) on every other row. */
    readonly noteId?: string;
    /** 0221, only on `scene_answer` and `compliment`; absent (never sent) on every other row. */
    readonly subject?: string;
  }
  | {
    readonly episodeId: string;
    readonly flagId: string | null;
    readonly speaker: 'candidate';
    readonly kind: typeof R1_INTEGRITY_UTTERANCE_CANDIDATE_KIND;
    readonly transcriptTurnIndex: number;
    readonly spokenAt: string | null;
    readonly playedMs: number | null;
    readonly interrupted: boolean;
  };

/**
 * `inserted`: the rows are stored (`inserted` counts the NEW ones; a duplicate of the unique key is
 * not a new row and not an error). `not_found`: no R1 attempt for the session. `erased`: the attempt's
 * recording is erased or asked to be, and nothing was written. `flag_mismatch`: a row's `flag_id` is a
 * flag of another session (`r1_integrity_flag_mismatch`, raised by the database) or no flag at all;
 * nothing was written, and the same post can never succeed (the caller must not retry it).
 */
export type R1IntegrityUtteranceAnswer =
  | {
    readonly status: 'inserted';
    readonly inserted: number;
    /**
     * Set only when the 0221 fallback ran (the table does not know a scene kind or column yet): the
     * number of scene-kind rows left out. The rows of 0219's kinds were stored with 0219's twelve
     * columns (a note kind's `note_id` dropped).
     */
    readonly sceneRowsDropped?: number;
    /**
     * Set only when an identity row was left out (A0 P4): the table does not know 0224's kinds yet (a
     * 23514 with identity rows in the post), so the post was retried without them; the held candidate
     * turns and every other row were still stored.
     */
    readonly identityRowsDropped?: number;
  }
  | { readonly status: 'not_found' }
  | { readonly status: 'erased' }
  | { readonly status: 'flag_mismatch' };

export interface R1IntegrityUtterancesStore {
  record(sessionId: string, rows: readonly R1IntegrityUtterance[]): Promise<R1IntegrityUtteranceAnswer>;
}

/** The unique key a duplicate is ignored on (0219 `uq_r1_integrity_utterances_turn`). */
export const R1_INTEGRITY_UTTERANCE_KEY = 'session_id,speaker,transcript_turn_index';

const FOREIGN_KEY_VIOLATION = '23503';
/**
 * The errors of a table without 0221 (D1): PostgREST's unknown column (PGRST204), Postgres's unknown
 * column (42703), and 0219's kind CHECK refusing a scene kind (23514).
 */
const PRE_0221_ERRORS: readonly unknown[] = Object.freeze(['PGRST204', '42703', '23514']);
/** 0221's two kinds, unknown to 0219's kind check. */
const SCENE_KINDS: readonly string[] = Object.freeze(['scene_answer', 'compliment']);
/** A0 P4: a CHECK refusal (here 0221's kind check refusing a 0224 kind). */
const CHECK_VIOLATION = '23514';
const IDENTITY_KINDS: readonly string[] = R1_INTEGRITY_UTTERANCE_IDENTITY_KINDS;
/** The kind CHECK's names: 0221's (and 0224's) named check, and 0219's unnamed inline one. */
const KIND_CHECK_NAMES: readonly string[] = Object.freeze(['chk_r1_integrity_utterances_kind', 'r1_integrity_utterances_kind_check']);

interface DbAnswer {
  readonly data: unknown;
  /** PostgREST's error: `code`, `message` (Postgres names the violated constraint there) and `details`. */
  readonly error: { readonly code?: unknown; readonly message?: unknown; readonly details?: unknown } | null;
}

/**
 * A0 P4: a 23514 raised by the KIND check (its name in the message or the details), the only CHECK
 * that refuses an identity kind before 0224. Any other CHECK violation is not this. Pure.
 */
function kindCheckRefused(error: DbAnswer['error']): boolean {
  if (error === null || error.code !== CHECK_VIOLATION) return false;
  const text = `${typeof error.message === 'string' ? error.message : ''} ${typeof error.details === 'string' ? error.details : ''}`;
  return KIND_CHECK_NAMES.some((name) => text.includes(name));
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

/** True for a row that carries one of 0221's columns. */
function hasSceneColumns(row: R1IntegrityUtterance): boolean {
  return row.speaker === 'bot' && (row.noteId !== undefined || row.subject !== undefined);
}

/** True for a row only 0221 can store as sent (a scene kind, or one of 0221's columns). */
function needs0221(row: R1IntegrityUtterance): boolean {
  return hasSceneColumns(row) || SCENE_KINDS.includes(row.kind);
}

/**
 * One row as sent. 0219's twelve columns are named on every row. Rollout rule (M2): 0221's `note_id`
 * and `subject` are sent ONLY when `withScene` is true, which the caller sets only when some row of the
 * insert carries one of them; then every row of that insert names both (null where absent), so a
 * multi-row insert has one column set. Rows without them insert exactly as before 0221 is applied.
 */
function toDbRow(sessionId: string, roundId: string, row: R1IntegrityUtterance, withScene: boolean): Record<string, unknown> {
  const base: Record<string, unknown> = {
    session_id: sessionId,
    round_id: roundId,
    episode_id: row.episodeId,
    flag_id: row.flagId,
    kind: row.kind,
    speaker: row.speaker,
    transcript_turn_index: row.transcriptTurnIndex,
    text: row.speaker === 'bot' ? row.text : null,
    source: row.speaker === 'bot' ? row.source : null,
    spoken_at: row.spokenAt,
    played_ms: row.playedMs,
    interrupted: row.interrupted,
  };
  if (!withScene) return base;
  return {
    ...base,
    note_id: row.speaker === 'bot' ? row.noteId ?? null : null,
    subject: row.speaker === 'bot' ? row.subject ?? null : null,
  };
}

export function createR1IntegrityUtterancesStore(db: Db): R1IntegrityUtterancesStore {
  return {
    async record(sessionId, rows) {
      const sessions = rowsOf(await run(
        db.from('call_sessions').select('id, interview_round_id').eq('id', sessionId).limit(1),
      ));
      const roundId = sessions[0]?.interview_round_id;
      if (typeof roundId !== 'string' || roundId.length === 0) return { status: 'not_found' };
      if (rows.length === 0) return { status: 'inserted', inserted: 0 };
      // INSERT ... ON CONFLICT (session_id, speaker, transcript_turn_index) DO NOTHING: the table is
      // append-only (no UPDATE grant), so a duplicate is skipped, never updated. The answer lists only
      // the rows this call inserted.
      const withScene = rows.some(hasSceneColumns);
      const insert = (batch: readonly R1IntegrityUtterance[], scene: boolean): Promise<DbAnswer> => run(
        db.from('r1_integrity_utterances')
          .upsert(batch.map((row) => toDbRow(sessionId, roundId, row, scene)), {
            onConflict: R1_INTEGRITY_UTTERANCE_KEY,
            ignoreDuplicates: true,
          })
          .select('id'),
      );
      let batch: readonly R1IntegrityUtterance[] = rows;
      let answer = await insert(batch, withScene);
      let sceneRowsDropped: number | undefined;
      let identityRowsDropped: number | undefined;
      const dropped = (): { sceneRowsDropped?: number; identityRowsDropped?: number } => ({
        ...(sceneRowsDropped === undefined ? {} : { sceneRowsDropped }),
        ...(identityRowsDropped === undefined ? {} : { identityRowsDropped }),
      });
      // A0 P4: before 0224 is applied, 0221's kind check refuses an identity kind (23514) and the whole
      // post would fail, losing the held candidate turns beside it. Retry ONCE without the identity
      // rows, keeping the scene columns; they are dropped (counted, never retried again). Only a 23514
      // of the KIND check: any other CHECK violation goes on exactly as it does without identity rows.
      if (answer.error && kindCheckRefused(answer.error) && batch.some((row) => IDENTITY_KINDS.includes(row.kind))) {
        const kept = batch.filter((row) => !IDENTITY_KINDS.includes(row.kind));
        identityRowsDropped = batch.length - kept.length;
        if (kept.length === 0) return { status: 'inserted', inserted: 0, ...dropped() };
        batch = kept;
        answer = await insert(batch, batch.some(hasSceneColumns));
      }
      // D1: before 0221 is applied, a post holding a scene row would fail whole, losing the held
      // candidate turns beside it (which keep those turns out of scoring). Retry ONCE with only the
      // rows of 0219's kinds and 0219's twelve columns; the scene rows are dropped (counted, never
      // retried again). A post of scene rows only then stores nothing and still answers 200. A table
      // without 0221 has no 0224 either, so an identity row still in the post is dropped here too, but
      // only when the error says the table is old (an unknown column, or the kind check): after any
      // other 23514 the identity rows stay, as every row of 0219's kinds does.
      if (answer.error && PRE_0221_ERRORS.includes(answer.error.code) && batch.some(needs0221)) {
        const dropIdentity = answer.error.code !== CHECK_VIOLATION || kindCheckRefused(answer.error);
        const kept = batch.filter((row) => !SCENE_KINDS.includes(row.kind) && !(dropIdentity && IDENTITY_KINDS.includes(row.kind)));
        const identityLeft = dropIdentity ? batch.filter((row) => IDENTITY_KINDS.includes(row.kind)).length : 0;
        sceneRowsDropped = batch.length - kept.length - identityLeft;
        if (identityLeft > 0) identityRowsDropped = (identityRowsDropped ?? 0) + identityLeft;
        if (kept.length === 0) return { status: 'inserted', inserted: 0, ...dropped() };
        batch = kept;
        answer = await insert(batch, false);
      }
      if (answer.error) {
        const message = typeof answer.error.message === 'string' ? answer.error.message : '';
        if (message.includes('r1_integrity_erased')) return { status: 'erased' };
        if (message.includes('r1_integrity_flag_mismatch')) return { status: 'flag_mismatch' };
        if (answer.error.code === FOREIGN_KEY_VIOLATION) {
          // The flag key (`r1_integrity_utterances_flag_id_fkey`): no such flag, the same answer as a
          // flag of another session. Otherwise the (session, round) pair has no attempt row
          // (`fk_r1_integrity_utterances_attempt`): not an R1 attempt this API knows.
          return message.includes('flag_id') ? { status: 'flag_mismatch' } : { status: 'not_found' };
        }
        throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
      }
      const inserted = rowsOf(answer).length;
      return { status: 'inserted', inserted, ...dropped() };
    },
  };
}
