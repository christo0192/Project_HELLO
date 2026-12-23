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
 *    CANDIDATE row (a turn held during the episode), and held turns only within a plausible share
 *    (see `R1IntegrityUtteranceAudit`);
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
/**
 * The utterance row read the assessment makes (0219): these three columns only, never the text. The
 * `episode_id` groups the held rows for the per-kind cap (A0 P5: `id-` = identity, else face).
 */
export const R1_INTEGRITY_UTTERANCE_COLUMNS = 'speaker,transcript_turn_index,episode_id';
/** A0 P5: an identity episode's id starts with this (contract 0.7: `id-face-…`, `id-voice-…`, …). */
export const R1_INTEGRITY_IDENTITY_EPISODE_PREFIX = 'id-';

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
 * The number of DISTINCT utterance rows among `rows`: distinct (`speaker`, `transcript_turn_index`)
 * keys, the unit `session_facts.integrity_utterances` counts (review S2). A row it cannot read is not
 * counted. Pure.
 */
export function r1IntegrityDistinctUtterances(rows: readonly unknown[] | null | undefined): number {
  const keys = new Set<string>();
  for (const row of rows ?? []) {
    if (typeof row !== 'object' || row === null) continue;
    const { speaker, transcript_turn_index: value } = row as Record<string, unknown>;
    const index = turnIndex(value);
    if (index === null || (speaker !== 'bot' && speaker !== 'candidate')) continue;
    keys.add(`${speaker}:${index}`);
  }
  return keys.size;
}

/**
 * `session_facts.integrity_utterances` (review S2) is "the number of distinct rows the route stored
 * for this session (distinct speaker + transcript turn index), never attempts, retries or refused
 * rows": the voice counts a row once, when the route first answers 200 for its key. This reads it:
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
  /** Read for the held-turn cap only (`roleplay`, `icebreaker`, `wrapup` are scored). */
  readonly phase?: unknown;
}

/** The candidate phases the scorer takes evidence from (transcript.ts `computeTranscriptStats`). */
const SCORED_PHASES: ReadonlySet<unknown> = new Set(['roleplay', 'icebreaker', 'wrapup']);
/** The phase the held-turn cap counts (the role-play's scored phase). */
const CAP_PHASES: ReadonlySet<unknown> = new Set(['roleplay']);

/**
 * Structured Lexy bots (design v3, 6.4 M10): the phase sets the structured scorer passes. The cap
 * counts the rated phases (must-have checks and the main interview); the "never every scored turn"
 * check counts every phase a structured interview takes candidate speech in.
 */
export const R1_STRUCTURED_INTEGRITY_PHASES: Readonly<R1IntegrityPhaseSets> = Object.freeze({
  capPhases: new Set<unknown>(['qualify', 'core']),
  scoredPhases: new Set<unknown>(['intro', 'qualify', 'core', 'wrapup']),
});

/**
 * Optional phase sets for `r1IntegrityTurnsToScore`. Absent (every role-play caller), the cap counts
 * `roleplay` and the scored phases are `roleplay`, `icebreaker`, `wrapup`: exactly the behaviour
 * before structured bots.
 */
export interface R1IntegrityPhaseSets {
  /** The candidate phases the held-turn cap counts (default `{'roleplay'}`). */
  readonly capPhases?: ReadonlySet<unknown>;
  /** The candidate phases the scorer can use (default `roleplay`, `icebreaker`, `wrapup`). */
  readonly scoredPhases?: ReadonlySet<unknown>;
}

/**
 * What the utterance rows did to one transcript (review M3; the owner's rule: nothing here may block
 * or fail a verdict).
 *  - A row whose `transcript_turn_index` names no transcript row (`unknownIndex`), or a row of the
 *    other speaker (`speakerMismatch`), is ignored and counted, never an error.
 *  - Bot rows (her face and camera lines) are always left out.
 *  - `candidate_held` rows are left out only while they are plausible, per group (A0 P5): the rows
 *    of identity episodes (`episode_id` starting `id-`) and every other row (face; a row without an
 *    `episode_id` is face) are capped apart, each at most HALF of the candidate's role-play turns (the
 *    scored phase). A group past its cap is ignored ALONE (those turns are scored as normal), so a long
 *    identity episode never takes the face-missing exclusions with it. The groups that passed must
 *    never leave out every candidate turn the scorer could use (role-play, icebreaker, wrap-up); if
 *    they would, no held row is left out. When any held row is ignored (`heldApplied: false`) the
 *    assessment records `implausible` with `heldTurns` and `candidateTurns` (the role-play counts).
 *    With no identity rows this is exactly the single cap of before.
 */
export interface R1IntegrityUtteranceAudit {
  /** Every held group applied (`heldAppliedFace && heldAppliedIdentity`). */
  readonly heldApplied: boolean;
  /** Held rows on the candidate's role-play turns (both groups), and those turns. */
  readonly heldTurns: number;
  readonly candidateTurns: number;
  readonly unknownIndex: number;
  readonly speakerMismatch: number;
  /** A0 P5: whether each group's held rows were left out (an empty group counts as applied). */
  readonly heldAppliedFace: boolean;
  readonly heldAppliedIdentity: boolean;
  /** A0 P5: the identity group's held rows on role-play turns. */
  readonly heldTurnsIdentity: number;
}

/**
 * The transcript rows to score (see `withoutR1IntegrityTurns`) and what the utterance rows did
 * (`R1IntegrityUtteranceAudit`). Pure; the input is not modified and the kept rows are the same
 * objects, in the same order.
 */
export function r1IntegrityTurnsToScore<T extends R1IntegrityTurnRowLike>(
  rows: readonly T[],
  interventionRows: readonly unknown[] | null | undefined,
  utteranceRows?: readonly unknown[] | null,
  phases?: R1IntegrityPhaseSets,
): { rows: T[]; audit: R1IntegrityUtteranceAudit } {
  const capPhases = phases?.capPhases ?? CAP_PHASES;
  const scoredPhases = phases?.scoredPhases ?? SCORED_PHASES;
  const fromInterventions = r1IntegrityExcludedTurns(interventionRows);
  const bot = new Set(fromInterventions.bot);
  const candidate = new Set(fromInterventions.candidate);
  const speakersAt = new Map<number, Set<unknown>>();
  for (const row of rows) {
    const index = turnIndex(row.turn_index);
    if (index === null) continue;
    const speakers = speakersAt.get(index) ?? new Set<unknown>();
    speakers.add(row.speaker);
    speakersAt.set(index, speakers);
  }
  // A0 P5: each held index in its group (the first row read for an index decides; the table holds one
  // row per session, speaker and turn, so an index never has two).
  const heldFace = new Set<number>();
  const heldIdentity = new Set<number>();
  let unknownIndex = 0;
  let speakerMismatch = 0;
  for (const row of utteranceRows ?? []) {
    if (typeof row !== 'object' || row === null) continue;
    const { speaker, transcript_turn_index: value, episode_id: episodeId } = row as Record<string, unknown>;
    const index = turnIndex(value);
    if (index === null || (speaker !== 'bot' && speaker !== 'candidate')) continue;
    const speakers = speakersAt.get(index);
    if (speakers === undefined) {
      unknownIndex += 1;
    } else if (!speakers.has(speaker)) {
      speakerMismatch += 1;
    } else if (speaker === 'bot') {
      bot.add(index);
    } else if (!heldFace.has(index) && !heldIdentity.has(index)) {
      if (r1IntegrityIdentityEpisode(episodeId)) heldIdentity.add(index);
      else heldFace.add(index);
    }
  }
  let candidateTurns = 0;
  let heldTurnsFace = 0;
  let heldTurnsIdentity = 0;
  for (const row of rows) {
    if (row.speaker !== 'candidate' || !capPhases.has(row.phase)) continue;
    const index = turnIndex(row.turn_index);
    candidateTurns += 1;
    if (index !== null && heldFace.has(index)) heldTurnsFace += 1;
    else if (index !== null && heldIdentity.has(index)) heldTurnsIdentity += 1;
  }
  // Each group capped on its own (an empty group passes, as the single cap did with no held row).
  const faceUnderCap = heldTurnsFace * 2 <= candidateTurns;
  const identityUnderCap = heldTurnsIdentity * 2 <= candidateTurns;
  const passed = new Set<number>([...(faceUnderCap ? heldFace : []), ...(identityUnderCap ? heldIdentity : [])]);
  // Never every scored candidate turn, checked on the union of the groups that passed.
  let scoredTurns = 0;
  let scoredLeft = 0;
  for (const row of rows) {
    if (row.speaker !== 'candidate' || !scoredPhases.has(row.phase)) continue;
    const index = turnIndex(row.turn_index);
    scoredTurns += 1;
    if (!(index !== null && (passed.has(index) || candidate.has(index)))) scoredLeft += 1;
  }
  const unionOk = !(scoredTurns > 0 && scoredLeft === 0 && passed.size > 0);
  const heldAppliedFace = faceUnderCap && unionOk;
  const heldAppliedIdentity = identityUnderCap && unionOk;
  if (unionOk) for (const index of passed) candidate.add(index);
  const turns: R1IntegrityExcludedTurns = { bot, candidate };
  return {
    rows: rows.filter((row) => !excluded(row, turns)),
    audit: {
      heldApplied: heldAppliedFace && heldAppliedIdentity,
      heldTurns: heldTurnsFace + heldTurnsIdentity,
      candidateTurns,
      unknownIndex,
      speakerMismatch,
      heldAppliedFace,
      heldAppliedIdentity,
      heldTurnsIdentity,
    },
  };
}

/** A0 P5: whether an utterance row's `episode_id` is an identity episode's (`id-…`). Pure. */
export function r1IntegrityIdentityEpisode(episodeId: unknown): boolean {
  return typeof episodeId === 'string' && episodeId.startsWith(R1_INTEGRITY_IDENTITY_EPISODE_PREFIX);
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
  return r1IntegrityTurnsToScore(rows, interventionRows, utteranceRows).rows;
}
