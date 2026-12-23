/**
 * Structured Lexy bots: the transcript model of the after-call scorer (design v3, section 6.4).
 *
 * The role-play transcript model (lib/r1/transcript.ts) keeps only the role-play phases and labels
 * the AI learner; a structured interview has its own phases (`intro`, `qualify`, `core`, plus the
 * shared `opening`, `wrapup`, `closing`) and one AI voice, Lexy, who asks the questions. Nothing here
 * changes the role-play model: it reuses its one-line rule, its turn cap and its name mask only.
 *
 * Also here:
 *  - the worker's ledger, read tolerantly (`parseStructuredLedger`): the API's LedgerV1 schema lives
 *    in the builder slice, and the scorer must never fail on a ledger it cannot fully read;
 *  - each topic's span (the turns the ledger says it ran over) and the transcript window a scoring
 *    part shows (span plus 2 turns each side, trimmed to the budget, keeping the first ask and answer);
 *  - the facts-box exclusion of the after-call audit (`spokenTextForAudit`).
 *
 * Pure: reads nothing, writes nothing.
 */

import { MAX_TURN_CHARS, maskCandidateName } from '../transcript.js';
import { normalizeForQuote } from '../evidence.js';
import type { ScriptBlock } from './script.js';
import { guardSentences } from './speech-guard.js';

export interface StructuredTurnRow {
  readonly turn_index: number;
  readonly speaker: string;
  readonly text: string;
  readonly phase: string | null;
  readonly interrupted: boolean | null;
}

export interface StructuredTurn {
  readonly index: number;
  readonly speaker: 'bot' | 'candidate';
  /** The stored phase label, or null when the row has none. */
  readonly phase: string | null;
  readonly text: string;
  readonly interrupted: boolean;
}

/** The phase each script block runs in (design 5.3). */
export const STRUCTURED_BLOCK_PHASE: Readonly<Record<ScriptBlock, string>> = Object.freeze({
  intro: 'intro',
  qualify: 'qualify',
  core: 'core',
  wrapup: 'wrapup',
});

/** Phases in which a structured candidate's words count as speech (6.4, `no_candidate_speech`). */
export const STRUCTURED_SPEECH_PHASES: ReadonlySet<string> = new Set(['intro', 'qualify', 'core', 'wrapup']);
/** Phases whose candidate speech means the rated part was reached (V4). */
export const STRUCTURED_RATED_PHASES: ReadonlySet<string> = new Set(['qualify', 'core']);

const PHASE_RE = /^[a-z_]{1,32}$/;

function oneLine(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > MAX_TURN_CHARS ? `${collapsed.slice(0, MAX_TURN_CHARS)} [truncated]` : collapsed;
}

/** Rows to turns: unknown speakers, empty text and bad indexes dropped, ordered by turn index. */
export function toStructuredTurns(rows: readonly StructuredTurnRow[]): StructuredTurn[] {
  const turns: StructuredTurn[] = [];
  for (const row of rows) {
    if (row.speaker !== 'bot' && row.speaker !== 'candidate') continue;
    if (!Number.isInteger(row.turn_index) || row.turn_index < 0) continue;
    const text = oneLine(typeof row.text === 'string' ? row.text : '');
    if (!text) continue;
    turns.push({
      index: row.turn_index,
      speaker: row.speaker,
      phase: typeof row.phase === 'string' && PHASE_RE.test(row.phase) ? row.phase : null,
      text,
      interrupted: row.interrupted === true,
    });
  }
  return turns.sort((a, b) => a.index - b.index);
}

/** The candidate's name masked in every turn (the role-play mask; there are no learner lines to mask). */
export function maskStructuredTurns(turns: readonly StructuredTurn[], candidateName: string | null): StructuredTurn[] {
  return turns.map((turn) => ({ ...turn, text: maskCandidateName(turn.text, candidateName) }));
}

/** True when the candidate said something in a structured phase (6.4: else `no_candidate_speech`). */
export function hasStructuredCandidateSpeech(turns: readonly StructuredTurn[]): boolean {
  return turns.some((turn) => turn.speaker === 'candidate' && turn.phase !== null && STRUCTURED_SPEECH_PHASES.has(turn.phase)
    && /\p{L}/u.test(turn.text));
}

/** True when the candidate spoke in a must-have check or the main interview (V4, used without a ledger). */
export function reachedRatedPart(turns: readonly StructuredTurn[]): boolean {
  return turns.some((turn) => turn.speaker === 'candidate' && turn.phase !== null && STRUCTURED_RATED_PHASES.has(turn.phase)
    && /\p{L}/u.test(turn.text));
}

/** The label a prompt line shows. Lexy's lines are never evidence. */
export function structuredSpeakerLabel(turn: StructuredTurn): string {
  return turn.speaker === 'candidate' ? 'Candidate' : 'Lexy (AI interviewer; never evidence)';
}

/** One prompt line: `[T12 | core] Candidate: ...`. */
export function formatStructuredLine(turn: StructuredTurn): string {
  const flag = turn.interrupted ? ' [interrupted]' : '';
  return `[T${turn.index} | ${turn.phase ?? 'unknown'}] ${structuredSpeakerLabel(turn)}: ${turn.text}${flag}`;
}

// ---------------------------------------------------------------------------------------------
// The worker's ledger (LedgerV1, design 3.3), read tolerantly
// ---------------------------------------------------------------------------------------------

export const LEDGER_TOPIC_STATUSES = [
  'covered', 'partial', 'declined', 'unanswered', 'skipped_time', 'skipped_gate', 'not_reached', 'ended_early',
] as const;
export type LedgerTopicStatus = (typeof LEDGER_TOPIC_STATUSES)[number];

export interface StructuredLedgerTopic {
  readonly topic_id: string;
  readonly block: ScriptBlock | null;
  readonly status: LedgerTopicStatus | null;
  readonly first_turn: number | null;
  readonly last_turn: number | null;
  readonly follow_ups: number | null;
  readonly rewordings: number | null;
  readonly holds: number | null;
  readonly depth_planned: string | null;
  readonly depth_used: string | null;
  readonly question_source: string | null;
  readonly live_gate: 'pass' | 'fail' | 'unclear' | null;
  readonly flags: readonly string[];
}

export interface StructuredLedger {
  readonly bot_version_id: string | null;
  readonly end_reason: string | null;
  readonly rated_part_reached: boolean | null;
  readonly gate: { readonly status: string; readonly failed_topic_id: string | null; readonly confirmed: boolean; readonly heard: string | null } | null;
  readonly topics: readonly StructuredLedgerTopic[];
  readonly interview_seconds: number | null;
  /**
   * The turn indexes of Lexy's MODEL-WORDED lines (follow-ups, rewordings, reactions, the worded camera
   * answer), the only lines the after-call audit reads. Null when the worker did not send the list:
   * the stored turns cannot tell model-worded from fixed lines, so then nothing is audited.
   */
  readonly lexy_model_turns: readonly number[] | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const TOPIC_ID_RE = /^t_[a-z0-9]{10}$/;
const BLOCKS: ReadonlySet<string> = new Set(['intro', 'qualify', 'core', 'wrapup']);
const STATUSES: ReadonlySet<string> = new Set(LEDGER_TOPIC_STATUSES);
const LEDGER_FLAG_RE = /^[a-z_]{1,32}$/;

function turnOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function countOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100 ? value : null;
}

function wordOrNull(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z_]{1,32}$/.test(value) ? value : null;
}

/**
 * The worker's ledger as the scorer reads it. Anything it cannot read is left out (a topic with a bad
 * id is dropped; a bad field reads as null); never throws. Null for a value that is not an object.
 */
export function parseStructuredLedger(value: unknown): StructuredLedger | null {
  if (!isRecord(value)) return null;
  const topics: StructuredLedgerTopic[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(value.topics) ? value.topics.slice(0, 60) : []) {
    if (!isRecord(raw) || typeof raw.topic_id !== 'string' || !TOPIC_ID_RE.test(raw.topic_id) || seen.has(raw.topic_id)) continue;
    seen.add(raw.topic_id);
    const liveGate = raw.live_gate === 'pass' || raw.live_gate === 'fail' || raw.live_gate === 'unclear' ? raw.live_gate : null;
    topics.push({
      topic_id: raw.topic_id,
      block: typeof raw.block === 'string' && BLOCKS.has(raw.block) ? (raw.block as ScriptBlock) : null,
      status: typeof raw.status === 'string' && STATUSES.has(raw.status) ? (raw.status as LedgerTopicStatus) : null,
      first_turn: turnOrNull(raw.first_turn),
      last_turn: turnOrNull(raw.last_turn),
      follow_ups: countOrNull(raw.follow_ups),
      rewordings: countOrNull(raw.rewordings),
      holds: countOrNull(raw.holds),
      depth_planned: wordOrNull(raw.depth_planned),
      depth_used: wordOrNull(raw.depth_used),
      question_source: wordOrNull(raw.question_source),
      live_gate: liveGate,
      flags: Array.isArray(raw.flags)
        ? raw.flags.filter((flag): flag is string => typeof flag === 'string' && LEDGER_FLAG_RE.test(flag)).slice(0, 8)
        : [],
    });
  }
  const gate = isRecord(value.gate) && typeof value.gate.status === 'string'
    ? {
      status: value.gate.status,
      failed_topic_id: typeof value.gate.failed_topic_id === 'string' && TOPIC_ID_RE.test(value.gate.failed_topic_id)
        ? value.gate.failed_topic_id : null,
      confirmed: value.gate.confirmed === true,
      heard: typeof value.gate.heard === 'string' ? value.gate.heard.slice(0, 120) : null,
    }
    : null;
  return {
    bot_version_id: typeof value.bot_version_id === 'string' ? value.bot_version_id : null,
    end_reason: typeof value.end_reason === 'string' ? value.end_reason : null,
    rated_part_reached: typeof value.rated_part_reached === 'boolean' ? value.rated_part_reached : null,
    gate,
    topics,
    interview_seconds: typeof value.interview_seconds === 'number' && Number.isFinite(value.interview_seconds)
      ? value.interview_seconds : null,
    lexy_model_turns: Array.isArray(value.lexy_model_turns)
      ? value.lexy_model_turns.filter((index): index is number => turnOrNull(index) !== null).slice(0, 2000)
      : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Spans and windows (6.4 "Split calls")
// ---------------------------------------------------------------------------------------------

/** Turns of context each side of a topic's span. */
export const SPAN_CONTEXT_TURNS = 2;

export interface TopicSpan {
  /** Candidate turns that belong to the topic (evidence "in span"). */
  readonly candidate: ReadonlySet<number>;
  /** Every turn index of the topic's span (both speakers), in order. */
  readonly span: readonly number[];
  /** True when the ledger had no usable span for the topic: the span is its block's phase. */
  readonly noLedger: boolean;
}

/** Ledger statuses that mean the candidate answered, wholly or in part. */
const ANSWERED_STATUSES: ReadonlySet<string> = new Set(['covered', 'partial']);

/**
 * The turns a topic ran over (simulation blocker, 2026-12-23):
 *  - a topic MISSING from the ledger (or no ledger at all): every turn of its block's phase (M15),
 *    marked `noLedger` (the result then never decides on its own, ruling R4);
 *  - a topic in the ledger with a first turn: from `first_turn` to `last_turn`; with no last turn, to
 *    the turn before the next topic's first turn, else to the last turn of its block's phase; never
 *    the whole phase;
 *  - a topic in the ledger with no first turn: an EMPTY span (no level, never sent to the model as if
 *    it had evidence), unless the ledger says it was answered (`covered`, `partial`): then the
 *    whole-phase fallback, marked `noLedger` like a missing topic.
 */
export function topicSpan(
  turns: readonly StructuredTurn[],
  block: ScriptBlock,
  ledgerTopic: StructuredLedgerTopic | null,
  ledgerTopics: readonly StructuredLedgerTopic[] = [],
): TopicSpan {
  const phase = STRUCTURED_BLOCK_PHASE[block];
  const first = ledgerTopic?.first_turn ?? null;
  if (ledgerTopic !== null && first !== null) {
    let last = ledgerTopic.last_turn;
    if (last === null) {
      const nextFirst = ledgerTopics
        .map((topic) => topic.first_turn)
        .filter((index): index is number => index !== null && index > first)
        .reduce((min, index) => Math.min(min, index), Number.MAX_SAFE_INTEGER);
      const phaseEnd = turns
        .filter((turn) => turn.phase === phase && turn.index >= first)
        .reduce((max, turn) => Math.max(max, turn.index), first);
      last = nextFirst === Number.MAX_SAFE_INTEGER ? phaseEnd : Math.min(phaseEnd, nextFirst - 1);
    }
    const end = Math.max(first, last);
    const inSpan = turns.filter((turn) => turn.index >= first && turn.index <= end);
    return {
      candidate: new Set(inSpan.filter((turn) => turn.speaker === 'candidate').map((turn) => turn.index)),
      span: inSpan.map((turn) => turn.index),
      noLedger: false,
    };
  }
  if (ledgerTopic !== null && !(ledgerTopic.status !== null && ANSWERED_STATUSES.has(ledgerTopic.status))) {
    return { candidate: new Set(), span: [], noLedger: false };
  }
  const inPhase = turns.filter((turn) => turn.phase === phase);
  return {
    candidate: new Set(inPhase.filter((turn) => turn.speaker === 'candidate').map((turn) => turn.index)),
    span: inPhase.map((turn) => turn.index),
    noLedger: true,
  };
}

export interface TopicWindow {
  /** The turn indexes a part shows for this topic, in order. */
  readonly indexes: readonly number[];
  /** The span alone was over the budget: the first ask and answer and the newest turns were kept. */
  readonly trimmed: boolean;
}

/** The characters a set of turns takes in a prompt (one line each, a newline between). */
export function windowChars(indexes: Iterable<number>, byIndex: ReadonlyMap<number, StructuredTurn>): number {
  let total = 0;
  for (const index of indexes) {
    const turn = byIndex.get(index);
    if (turn) total += formatStructuredLine(turn).length + 1;
  }
  return total;
}

/**
 * The turns a scoring part shows for one topic: its span plus `SPAN_CONTEXT_TURNS` turns each side.
 * Over `budget` characters, the window keeps the span's first Lexy ask and the candidate's first answer
 * after it, then the newest span turns that still fit, and says so (`trimmed`, 6.4 `window_trimmed`).
 */
export function topicWindow(
  turns: readonly StructuredTurn[],
  span: TopicSpan,
  budget: number,
): TopicWindow {
  if (span.span.length === 0) return { indexes: [], trimmed: false };
  const byIndex = new Map(turns.map((turn) => [turn.index, turn]));
  const positions = new Map(turns.map((turn, i) => [turn.index, i]));
  const firstPos = positions.get(span.span[0]!) ?? 0;
  const lastPos = positions.get(span.span[span.span.length - 1]!) ?? firstPos;
  const from = Math.max(0, firstPos - SPAN_CONTEXT_TURNS);
  const to = Math.min(turns.length - 1, lastPos + SPAN_CONTEXT_TURNS);
  const full = turns.slice(from, to + 1).map((turn) => turn.index);
  if (windowChars(full, byIndex) <= budget) return { indexes: full, trimmed: false };
  const spanSet = new Set(span.span);
  // Try the span alone (no context) first.
  if (windowChars(span.span, byIndex) <= budget) return { indexes: [...span.span], trimmed: false };
  const kept = new Set<number>();
  let used = 0;
  const keep = (index: number): boolean => {
    const turn = byIndex.get(index);
    if (!turn || kept.has(index)) return true;
    const cost = formatStructuredLine(turn).length + 1;
    if (used + cost > budget) return false;
    kept.add(index);
    used += cost;
    return true;
  };
  const firstAsk = span.span.find((index) => byIndex.get(index)?.speaker === 'bot');
  if (firstAsk !== undefined) keep(firstAsk);
  const firstAnswer = span.span.find((index) => byIndex.get(index)?.speaker === 'candidate'
    && (firstAsk === undefined || index > firstAsk));
  if (firstAnswer !== undefined) keep(firstAnswer);
  for (let i = span.span.length - 1; i >= 0; i -= 1) {
    if (!keep(span.span[i]!)) break;
  }
  return { indexes: [...kept].filter((index) => spanSet.has(index)).sort((a, b) => a - b), trimmed: true };
}

// ---------------------------------------------------------------------------------------------
// The after-call audit: lines read from the TA's facts box are excluded (design 6.6, ruling G7.6)
// ---------------------------------------------------------------------------------------------

/**
 * The part of one Lexy turn the after-call audit reads: the turn without the sentences Lexy read as
 * written from the TA's facts box (the TA wrote those lines to be read out, A2). Ruling N3: a sentence
 * counts as read from the facts box only when the WHOLE sentence equals a whole facts line, or a whole
 * sentence of one (case, punctuation and spacing ignored, as the quote check compares); never on a
 * partial overlap. The other sentences are kept as spoken, so the audit still sees their punctuation;
 * an empty string means the whole turn was facts lines.
 */
export function spokenTextForAudit(text: string, factsLines: readonly string[]): string {
  const facts = new Set<string>();
  for (const line of factsLines) {
    const whole = normalizeForQuote(line);
    if (whole !== '') facts.add(whole);
    for (const sentence of guardSentences(line)) {
      const words = normalizeForQuote(sentence);
      if (words !== '') facts.add(words);
    }
  }
  if (facts.size === 0) return text;
  const sentences = guardSentences(text);
  const kept = sentences.filter((sentence) => {
    const words = normalizeForQuote(sentence);
    return words !== '' && !facts.has(words);
  });
  if (kept.length === sentences.length) return text;
  return kept.join(' ').trim();
}
