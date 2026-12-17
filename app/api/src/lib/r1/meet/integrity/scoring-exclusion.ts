/**
 * The ONE place integrity touches scoring (design 6.3 and 10.1, M044 S02): a PURE helper the R1
 * assessment imports to leave Lexy's integrity checks out of the scorer input. It never adds,
 * changes or re-numbers a turn; it only leaves turns out, so the stored turn indexes, the raw turns
 * the quotes are checked against, and every other part of the assessment are exactly as before.
 *
 * Left out:
 *  - the BOT row at an intervention's `line_turn_index` (Lexy's integrity line);
 *  - the CANDIDATE rows at its `reply_turn_indexes` (the held replies, never answered by the model);
 *  - the row at each utterance's `transcript_turn_index` (Lexy vision, migration 0219): a bot
 *    utterance leaves out only a BOT row (her face or camera line), a candidate utterance only a
 *    CANDIDATE row (a turn held during the episode);
 *  - as a backstop, a BOT row whose text is exactly one of Lexy's integrity rule lines or the neutral
 *    answer (lines.ts `R1_INTEGRITY_BACKSTOP_TEXTS`): the worker's report may not have arrived, or
 *    its line index may be null (ruling R4).
 * An index is applied only to a row of the matching speaker, so a wrong index can never remove the
 * other side's words.
 *
 * With no intervention rows, no utterance rows and no integrity line in the transcript (every session
 * while the switches are off), the rows come back unchanged: same rows, same order.
 *
 * Imports nothing but the frozen lines: no database, no scorer, no verdict, no status lane (pinned by
 * r1-integrity-scoring-isolation.test.ts).
 */
import { R1_INTEGRITY_BACKSTOP_TEXTS } from './lines.js';

const BACKSTOP: ReadonlySet<string> = new Set(R1_INTEGRITY_BACKSTOP_TEXTS);
/** The intervention row read the assessment makes: these two columns only. */
export const R1_INTEGRITY_EXCLUSION_COLUMNS = 'line_turn_index,reply_turn_indexes';
/** The utterance row read the assessment makes (0219): these two columns only, never the text. */
export const R1_INTEGRITY_UTTERANCE_COLUMNS = 'speaker,transcript_turn_index';

export interface R1IntegrityExcludedTurns {
  /** Bot rows (Lexy's lines). */
  readonly bot: ReadonlySet<number>;
  /** Candidate rows (held replies). */
  readonly candidate: ReadonlySet<number>;
}

function turnIndex(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * The turn indexes the intervention rows name (`line_turn_index`, `reply_turn_indexes`) and, when
 * given, the utterance rows (`speaker`, `transcript_turn_index`): each utterance adds its index to
 * its OWN speaker's set. A row or value it cannot read is skipped: a malformed report leaves nothing
 * out (the backstop still holds).
 */
export function r1IntegrityExcludedTurns(
  rows: readonly unknown[] | null | undefined,
  utteranceRows?: readonly unknown[] | null,
): R1IntegrityExcludedTurns {
  const bot = new Set<number>();
  const candidate = new Set<number>();
  for (const row of rows ?? []) {
    if (typeof row !== 'object' || row === null) continue;
    const { line_turn_index: line, reply_turn_indexes: replies } = row as Record<string, unknown>;
    const lineIndex = turnIndex(line);
    if (lineIndex !== null) bot.add(lineIndex);
    if (Array.isArray(replies)) {
      for (const reply of replies) {
        const replyIndex = turnIndex(reply);
        if (replyIndex !== null) candidate.add(replyIndex);
      }
    }
  }
  for (const row of utteranceRows ?? []) {
    if (typeof row !== 'object' || row === null) continue;
    const { speaker, transcript_turn_index: index } = row as Record<string, unknown>;
    const utteranceIndex = turnIndex(index);
    if (utteranceIndex === null) continue;
    if (speaker === 'bot') bot.add(utteranceIndex);
    else if (speaker === 'candidate') candidate.add(utteranceIndex);
  }
  return { bot, candidate };
}

/**
 * How many utterance rows the voice says it posted for the session: the non-negative integer
 * `integrity_utterances` of the LATEST `session_facts` row (latest by `created_at`, as the
 * administration log parser reads it, lib/r1/admin-log.ts), or null when there is no such row or the
 * value is missing or malformed. Pure.
 */
export function r1IntegrityUtteranceCount(adminRows: readonly unknown[] | null | undefined): number | null {
  let latest: Record<string, unknown> | null = null;
  let latestAt = '';
  for (const row of adminRows ?? []) {
    if (typeof row !== 'object' || row === null) continue;
    const record = row as Record<string, unknown>;
    if (record.event_type !== 'session_facts') continue;
    const at = String(record.created_at ?? '');
    // Ties keep the later row in input order, like the parser's stable sort.
    if (latest === null || at.localeCompare(latestAt) >= 0) {
      latest = record;
      latestAt = at;
    }
  }
  if (latest === null) return null;
  const payload = latest.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const value = (payload as Record<string, unknown>).integrity_utterances;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The shape of a transcript row this helper reads; every other field is passed through untouched. */
export interface R1IntegrityTurnRowLike {
  readonly turn_index: unknown;
  readonly speaker: unknown;
  readonly text: unknown;
}

/** Whether one row is left out (see the header). */
function excluded(row: R1IntegrityTurnRowLike, turns: R1IntegrityExcludedTurns): boolean {
  const index = turnIndex(row.turn_index);
  if (row.speaker === 'bot') {
    if (index !== null && turns.bot.has(index)) return true;
    return typeof row.text === 'string' && BACKSTOP.has(row.text.trim());
  }
  if (row.speaker === 'candidate') return index !== null && turns.candidate.has(index);
  return false;
}

/**
 * The transcript rows without Lexy's integrity checks (see the header). Pure; the input is not
 * modified and the kept rows are the same objects, in the same order.
 */
export function withoutR1IntegrityTurns<T extends R1IntegrityTurnRowLike>(
  rows: readonly T[],
  interventionRows: readonly unknown[] | null | undefined,
  utteranceRows?: readonly unknown[] | null,
): T[] {
  const turns = r1IntegrityExcludedTurns(interventionRows, utteranceRows);
  return rows.filter((row) => !excluded(row, turns));
}
