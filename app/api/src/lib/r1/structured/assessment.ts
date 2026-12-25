/**
 * Structured Lexy bots: score ONE completed interview of a round pinned to a structured bot (design
 * v3, sections 6.4 to 6.6; rulings V2-M5, V1 to V7, G7.5, G7.6, G7.7f, G8).
 *
 * `services/r1-assessment.ts` sends a session here when its round has `r1_bot_version_id` (the pin is
 * round data, never a switch), after its own `loadSession`. Everything role-play stays there,
 * untouched. The database helpers (the assessment insert, the round settlement, the integrity reads)
 * are passed in by that service, so this module imports nothing of it but types, and integrity is
 * still imported on the scoring side by that service alone.
 *
 * FLOW
 *  1. A stored structured row that is not a placeholder is ADOPTED: no model call, the two settlement
 *     RPCs again (M4: a retried job after a settlement failure never scores twice).
 *  2. Read the pinned version (script, scorecard, spoken settings) and the bot's name; a version
 *     that cannot be read as a published script and scorecard gets the `scoring_failed` placeholder
 *     with `r1_structured_version_invalid` (no model call, no retry: retrying cannot fix it).
 *  3. Wait up to 20 s for the worker's final ledger (M15), polling every 2 s; then go on with what is
 *     there (a topic missing from the ledger is scored from its block's phase).
 *  4. The transcript, with integrity-held turns left out under the structured phase sets (M10), and
 *     the candidate's name masked.
 *  5. No candidate speech in `intro`/`qualify`/`core`/`wrapup`: the `no_candidate_speech` placeholder.
 *  6. The cut-short floor, from the ledger and the transcript BEFORE any scoring call (owner A2 of
 *     decisions-3): below it, no verdict, no overall, no status effect (`too_little_interview`). A
 *     must-have decision is exempt (6.5 steps 1 and 2): when a must-have check was answered, only the
 *     checks are scored, and a confirmed fail still gives Reject.
 *  7. Score (scorer.ts), then `applyScorecard` with the pinned scorecard, every must-have topic id of
 *     the pinned script (`gate.must_have_topic_ids`) and the ledger with `rated_part_reached`.
 *  8. The after-call audit: `auditSpokenTurn` over every Lexy turn except the lines read from the
 *     TA's facts box; the flags are stored with the assessment. It never changes the verdict.
 *  9. Insert the assessment, then settle the round with `decides: true` for a verdict (the status
 *     effect follows the verdict exactly as a role-play verdict's does; a live decision alone never
 *     acts: the verdict comes only from the after-call review).
 * A failure throws the stable code; the existing job retry runs everything again from the start. On
 * the final attempt (unless the queue will defer the job) the `scoring_failed` placeholder is written,
 * as for the role-play. A partial result is never stored.
 */

import { POSTGREST_MAX_ROWS, readAllPages, type PageResult } from '../../id-batches.js';
import { createLogger } from '../../logger.js';
import { createProvenance } from '../../model-provenance.js';
import type {
  R1AssessmentOptions,
  R1AssessmentResult,
  R1DbClient,
  R1IntegrityExclusion,
} from '../../../services/r1-assessment.js';
import type { R1Recommendation } from '../scorer.js';
import { r1ScoringModel } from '../deepseek-runner.js';
import { buildAnswerLines } from './answer-lines.js';
import { levelsSourceSha } from './canonical.js';
import {
  ScorecardV1,
  applyScorecard,
  ratedTopicIds,
  type MustHaveReview,
  type ScorecardLedger,
  type ScorecardOutcome,
  type ScorecardV1Value,
  type TopicRating,
} from './scorecard.js';
import { ScriptV1, SpokenV1, type ScriptV1Value, type SectionValue, type TopicValue } from './script.js';
import { auditSpokenTurn, type AuditFlag } from './speech-guard.js';
import {
  R1_STRUCTURED_SCORING_PROMPT_VERSION,
  levelTexts,
  signalOfLevel,
  type StructuredPromptTopic,
} from './prompt.js';
import { createR1StructuredInfer } from './scoring-runner.js';
import { hiddenTextsOf, restatesHiddenText } from './review.js';
import {
  scoreStructuredTopics,
  type StructuredScoreResult,
  type StructuredScoringTopic,
  type StructuredTopicScore,
} from './scorer.js';
import {
  STRUCTURED_BLOCK_PHASE,
  hasStructuredCandidateSpeech,
  maskStructuredTurns,
  parseStructuredLedger,
  reachedRatedPart,
  spokenTextForAudit,
  toStructuredTurns,
  topicSpan,
  type StructuredLedger,
  type StructuredLedgerTopic,
  type StructuredTurn,
  type StructuredTurnRow,
  type TopicSpan,
} from './transcript.js';

const log = createLogger('r1-structured-assessment');

/**
 * The transcript and the admin log of one interview are read in pages of 1000 rows (PostgREST's
 * `max_rows` truncates silently) until a short page: at most this many pages' worth of rows each
 * (10,000 and 20,000 rows). A read that holds more fails the job (`r1_transcript_read_error` /
 * `r1_admin_log_read_error`): a truncated read is never scored (no time pressure, rulings R2.4:
 * interviews run up to 60 minutes). A read of exactly the ceiling is not a failure (`readCappedPages`).
 */
export const STRUCTURED_TRANSCRIPT_MAX_PAGES = 10;
export const STRUCTURED_ADMIN_LOG_MAX_PAGES = 20;

/**
 * Every row of a paged read, or null when the read fails or holds more than `maxPages` full pages of
 * rows. One page more than the ceiling is allowed to be asked for, so a read of exactly
 * `maxPages * 1000` rows ends on an empty probe page instead of failing (`readAllPages` alone reports
 * `maxPages` full pages as exceeded); anything past the ceiling still fails closed.
 */
async function readCappedPages<T>(page: (from: number, to: number) => PageResult, maxPages: number): Promise<T[] | null> {
  const read = await readAllPages<T>(page, maxPages + 1);
  if (!read.ok || read.rows.length > maxPages * POSTGREST_MAX_ROWS) return null;
  return read.rows;
}

/**
 * The transcript rows with each `turn_index` once (the first read kept), in the read's order. Offset
 * paging can read a row twice when a turn with a lower index lands between two page reads (the outbox
 * may deliver late and out of order): the last row of one page is then also the first of the next, and
 * must not be scored twice. `turn_index` is unique per session (0004 `uq_transcript_turns_session_turn`).
 */
export function uniqueTurns<T extends { readonly turn_index: number }>(rows: readonly T[]): T[] {
  const seen = new Set<number>();
  return rows.filter((row) => {
    if (seen.has(row.turn_index)) return false;
    seen.add(row.turn_index);
    return true;
  });
}

/** `raw.r1.structured.schema` of every structured assessment (verdict.ts reads it by JSON path). */
export const R1_STRUCTURED_ASSESSMENT_SCHEMA = 1;
/** The outcome (and placeholder code) of an interview below the cut-short floor (6.5 step 0). */
export const R1_STRUCTURED_TOO_LITTLE = 'too_little_interview';
/** The cut-short words (1.3): the lists, the review page and the reason. */
export const R1_STRUCTURED_CUT_SHORT_TEXT = 'Cut short: not enough of the interview to rate';
/** A version that cannot be read as a published bot. No model call, no retry. */
export const R1_STRUCTURED_VERSION_INVALID = 'r1_structured_version_invalid';
/** The pinned scorecard cannot be applied (applyScorecard's `scorecard_invalid`). No model call, no retry. */
export const R1_STRUCTURED_SCORECARD_INVALID = 'scorecard_invalid';

/** The final ledger wait (M15): poll every 2 s for at most 20 s. */
export const R1_STRUCTURED_LEDGER_POLL_MS = 2_000;
export const R1_STRUCTURED_LEDGER_WAIT_MS = 20_000;
/** The structured score scale (five levels). */
export const R1_STRUCTURED_SCALE_MAX = 5;

export type StructuredPlaceholderOutcome = 'scoring_failed' | 'no_candidate_speech';

/** A reason as stored: `applyScorecard`'s own, or one this slice adds (`ledger_missing`, ruling R4). */
export interface StoredReason {
  readonly code: string;
  readonly text: string;
  readonly topic_id?: string;
}
/** `applyScorecard`'s outcome as stored, after the ledger cap (ruling R4). */
export type StoredOutcome = Omit<ScorecardOutcome, 'reasons'> & { readonly reasons: readonly StoredReason[] };

/** Ruling R4: the reason added when the interview record (the worker's final ledger) is missing. */
export const R1_STRUCTURED_LEDGER_MISSING = 'ledger_missing';
export const R1_STRUCTURED_LEDGER_MISSING_TEXT =
  'The interview record was incomplete, so the result is at most Borderline. A person should decide.';

/**
 * Ruling R4: with no usable final ledger (none, not final, or not covering every rated topic) the
 * result never decides on its own: a Select or a Reject becomes Borderline, and the reason
 * `ledger_missing` is added to the scorecard's reasons. A Reject from a must-have confirmed not met
 * (6.5 step 1, quotes under R3) stands, and a cut-short interview stays without a verdict.
 */
export function capWithoutLedger(outcome: ScorecardOutcome, ledgerUsable: boolean): StoredOutcome {
  if (ledgerUsable || outcome.outcome !== 'verdict') return outcome;
  if (outcome.reasons.some((reason) => reason.code === 'must_have_not_met')) return outcome;
  return {
    ...outcome,
    recommendation: outcome.recommendation === null ? null : 'hold',
    reasons: [...outcome.reasons, { code: R1_STRUCTURED_LEDGER_MISSING, text: R1_STRUCTURED_LEDGER_MISSING_TEXT }],
  };
}

const PLACEHOLDER_OUTCOMES: ReadonlySet<unknown> = new Set(['scoring_failed', 'no_candidate_speech']);

/** A stored assessment row as the services read it. */
export interface StructuredStoredAssessment {
  readonly id: string;
  readonly revision: number;
  readonly recommendation: string | null;
  readonly overall_score: number | string | null;
  readonly raw: unknown;
}

export interface StructuredSettleArgs {
  readonly roundId: string;
  readonly sessionId: string;
  readonly assessmentId: string;
  readonly recommendation: R1Recommendation;
  readonly overall: number | null;
  readonly decides: boolean;
  readonly audit: Record<string, unknown>;
  readonly now: Date;
}

/** What `services/r1-assessment.ts` hands over: the session, the pin, its database helpers. */
export interface StructuredAssessmentContext {
  readonly client: R1DbClient;
  readonly session: {
    readonly id: string;
    readonly candidate_id: string;
    readonly status: string;
    readonly terminal_reason: string | null;
  };
  readonly roundId: string;
  readonly botId: string | null;
  readonly botVersionId: string;
  readonly options: R1AssessmentOptions;
  readonly helpers: {
    loadLatest(): Promise<StructuredStoredAssessment | null>;
    insert(payload: Record<string, unknown>): Promise<StructuredStoredAssessment>;
    settle(args: StructuredSettleArgs): Promise<{ attach: string; statusWrite: string | null }>;
    /**
     * The scored rows: integrity-held turns left out with the structured phase sets (M10), and what
     * may be incomplete about that (absent or null: complete).
     */
    integrity(rows: readonly StructuredTurnRow[], adminRows: readonly unknown[], finalAttempt: boolean):
      Promise<{ rows: StructuredTurnRow[]; exclusion: R1IntegrityExclusion | null }>;
    integrityField(value: R1IntegrityExclusion | null | undefined): Record<string, unknown>;
    errorCode(err: unknown): string;
    httpStatus(err: unknown): number | null;
  };
}

// ---------------------------------------------------------------------------------------------
// Small readers
// ---------------------------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function fail(code: string): never {
  throw new Error(code);
}

function rawR1(raw: unknown): Record<string, unknown> {
  const r1 = isRecord(raw) ? raw.r1 : null;
  return isRecord(r1) ? r1 : {};
}

/** True for a stored structured placeholder a re-run supersedes (`scoring_failed`, `no_candidate_speech`). */
export function isStructuredPlaceholder(stored: StructuredStoredAssessment): boolean {
  return PLACEHOLDER_OUTCOMES.has(rawR1(stored.raw).outcome);
}

function isVerdict(value: unknown): value is 'advance' | 'hold' | 'reject' {
  return value === 'advance' || value === 'hold' || value === 'reject';
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

// ---------------------------------------------------------------------------------------------
// The pinned version
// ---------------------------------------------------------------------------------------------

export interface PinnedVersion {
  readonly id: string;
  readonly botId: string;
  readonly version: number;
  readonly script: ScriptV1Value;
  readonly scorecard: ScorecardV1Value;
  readonly roleName: string;
  readonly candidateFacts: string;
  readonly jobDescription: string;
  readonly contentSha: string | null;
  readonly scorecardSha: string | null;
}

/** The version row, read as a published bot; null when it does not parse. */
export function readPinnedVersion(row: unknown): PinnedVersion | null {
  if (!isRecord(row) || typeof row.id !== 'string' || typeof row.bot_id !== 'string') return null;
  const script = ScriptV1.safeParse(row.script);
  const scorecard = ScorecardV1.safeParse(row.scorecard);
  // The stored spoken settings carry the column bounds; read them loosely for the role name and facts.
  const spoken = isRecord(row.spoken) ? row.spoken : {};
  if (!script.success || !scorecard.success) return null;
  const strict = SpokenV1.safeParse(spoken);
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  return {
    id: row.id,
    botId: row.bot_id,
    version: typeof row.version === 'number' ? row.version : Number(row.version) || 0,
    script: script.data,
    scorecard: scorecard.data,
    roleName: strict.success ? strict.data.role_name : text(spoken.role_name),
    candidateFacts: strict.success ? strict.data.candidate_facts : text(spoken.candidate_facts),
    jobDescription: strict.success ? strict.data.job_description : text(spoken.job_description),
    contentSha: typeof row.content_sha === 'string' ? row.content_sha : null,
    scorecardSha: typeof row.scorecard_sha === 'string' ? row.scorecard_sha : null,
  };
}

async function loadVersion(client: R1DbClient, versionId: string): Promise<{ row: unknown }> {
  const { data, error } = await client
    .from('r1_bot_versions')
    .select('id,bot_id,version,script,scorecard,spoken,content_sha,scorecard_sha')
    .eq('id', versionId)
    .maybeSingle();
  if (error) fail('r1_structured_version_read_error');
  if (!data) fail('r1_structured_version_missing');
  return { row: data };
}

/** The bot's name now (best effort: a failed read leaves it out). */
async function loadBotName(client: R1DbClient, botId: string): Promise<string | null> {
  try {
    const { data, error } = await client.from('r1_bots').select('id,name').eq('id', botId).maybeSingle();
    if (error || !isRecord(data) || typeof data.name !== 'string') return null;
    return data.name;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// The ledger (M15)
// ---------------------------------------------------------------------------------------------

export interface LoadedLedger {
  readonly ledger: StructuredLedger | null;
  readonly final: boolean;
  readonly seq: number | null;
}

async function readLedgerRow(client: R1DbClient, sessionId: string): Promise<Record<string, unknown> | null> {
  try {
    const { data, error } = await client
      .from('r1_structured_runs')
      .select('session_id,bot_version_id,seq,final,ledger')
      .eq('session_id', sessionId)
      .maybeSingle();
    return error || !isRecord(data) ? null : data;
  } catch {
    return null;
  }
}

/**
 * The worker's ledger: waits up to 20 s for `final: true`, polling every 2 s, then returns what it has
 * (a stale checkpoint or nothing). A ledger of another version is ignored. Never throws.
 */
export async function loadStructuredLedger(
  client: R1DbClient,
  sessionId: string,
  versionId: string,
  waits: { sleep: (ms: number) => Promise<void>; clock: () => number },
): Promise<LoadedLedger> {
  const started = waits.clock();
  const maxPolls = R1_STRUCTURED_LEDGER_WAIT_MS / R1_STRUCTURED_LEDGER_POLL_MS;
  let row = await readLedgerRow(client, sessionId);
  // Bounded by time and by the number of polls (a clock that does not move still ends the wait).
  for (let polls = 0; polls < maxPolls && !(row !== null && row.final === true)
    && waits.clock() - started < R1_STRUCTURED_LEDGER_WAIT_MS; polls += 1) {
    await waits.sleep(R1_STRUCTURED_LEDGER_POLL_MS);
    const again = await readLedgerRow(client, sessionId);
    if (again !== null) row = again;
  }
  if (row === null || row.bot_version_id !== versionId) return { ledger: null, final: false, seq: null };
  const ledger = parseStructuredLedger(row.ledger);
  if (ledger !== null && ledger.bot_version_id !== null && ledger.bot_version_id !== versionId) {
    return { ledger: null, final: false, seq: null };
  }
  return {
    ledger,
    final: row.final === true,
    seq: typeof row.seq === 'number' && Number.isSafeInteger(row.seq) ? row.seq : null,
  };
}

// ---------------------------------------------------------------------------------------------
// The topics
// ---------------------------------------------------------------------------------------------

/** One must-have check or main-interview topic, with what the scorer and the stored row need. */
export interface StructuredTopicPlan {
  readonly topic: TopicValue;
  readonly block: 'qualify' | 'core';
  readonly section: SectionValue | null;
  /** Sent to the model when it has a candidate answer: must-have checks and rateable core topics. */
  readonly scoreable: boolean;
  readonly rated: boolean;
  readonly weightBps: number | null;
  readonly ledger: StructuredLedgerTopic | null;
  readonly span: TopicSpan;
  readonly prompt: StructuredPromptTopic;
}

/** Rateable in the main interview (scorecard.ts `rateableTopics`): competency, criteria, open-ended with requirements. */
function rateableCore(topic: TopicValue): boolean {
  return topic.kind === 'competency' || topic.kind === 'criteria' || topic.requirements.trim() !== '';
}

export function planStructuredTopics(
  version: PinnedVersion,
  ledger: StructuredLedger | null,
  turns: readonly StructuredTurn[],
): StructuredTopicPlan[] {
  const ledgerById = new Map((ledger?.topics ?? []).map((topic) => [topic.topic_id, topic]));
  const rated = new Set(ratedTopicIds(version.scorecard));
  const weights = new Map(version.scorecard.items.map((item) => [item.topic_id, item.weight_bps]));
  const placed: Array<{ topic: TopicValue; block: 'qualify' | 'core'; section: SectionValue | null }> = [
    ...version.script.qualifications.topics.map((topic) => ({ topic, block: 'qualify' as const, section: null })),
    ...version.script.core.sections.flatMap((section) => section.topics.map((topic) => ({ topic, block: 'core' as const, section }))),
  ];
  return placed.map(({ topic, block, section }) => {
    const ledgerTopic = ledgerById.get(topic.id) ?? null;
    const span = topicSpan(turns, block, ledgerTopic, ledger?.topics ?? []);
    const fresh = topic.levels !== null
      && topic.levels.from_sha === levelsSourceSha({ requirements: topic.requirements, section_goal: section?.goal ?? '' });
    const isRated = block === 'core' && rated.has(topic.id);
    return {
      topic,
      block,
      section,
      scoreable: block === 'qualify' || rateableCore(topic),
      rated: isRated,
      weightBps: isRated ? (weights.get(topic.id) ?? 0) : null,
      ledger: ledgerTopic,
      span,
      prompt: {
        topic_id: topic.id,
        kind: topic.kind,
        block,
        title: topic.title,
        section_title: section?.title ?? null,
        section_goal: section?.goal ?? '',
        requirements: topic.requirements,
        pass_rule: topic.pass_rule,
        question: topic.question.text,
        levels: levelTexts(topic.levels, fresh),
        turns: null,
      },
    };
  });
}

/** The ledger as `applyScorecard` reads it, with `rated_part_reached` (V4: from the transcript without a ledger). */
export function verdictLedger(ledger: StructuredLedger | null, turns: readonly StructuredTurn[]): ScorecardLedger {
  return {
    topics: (ledger?.topics ?? []).flatMap((topic) => (topic.status === null
      ? [] : [{ topic_id: topic.topic_id, status: topic.status, ...(topic.block ? { block: topic.block } : {}) }])),
    gate: ledger?.gate ? { status: ledger.gate.status, failed_topic_id: ledger.gate.failed_topic_id, confirmed: ledger.gate.confirmed } : null,
    rated_part_reached: ledger?.rated_part_reached ?? reachedRatedPart(turns),
  };
}

function ratingsOf(plans: readonly StructuredTopicPlan[], scores: ReadonlyMap<string, StructuredTopicScore>): TopicRating[] {
  return plans.filter((plan) => plan.block === 'core').flatMap((plan) => {
    const score = scores.get(plan.topic.id);
    if (!score) return [];
    return [{
      topic_id: plan.topic.id,
      title: plan.topic.title,
      level: score.level,
      criteria: score.criteria,
      confirmed: score.confirmed,
    }];
  });
}

function checksOf(plans: readonly StructuredTopicPlan[], scores: ReadonlyMap<string, StructuredTopicScore>): MustHaveReview[] {
  const checks = plans.filter((plan) => plan.block === 'qualify');
  return checks.map((plan) => {
    const score = scores.get(plan.topic.id);
    // A check on the whole-phase fallback (missing from the ledger) is never confirmed as failed from
    // another check's answers: a fail is confirmed there only when it is the one check of the phase.
    const ownTurns = !plan.span.noLedger || checks.length === 1;
    const confirmed = score?.confirmed === true && ownTurns;
    return {
      topic_id: plan.topic.id,
      title: plan.topic.title,
      result: score?.criteria === 'not_met' && !confirmed ? 'unclear' : (score?.criteria ?? 'unclear'),
      confirmed,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// The after-call audit (G7.6)
// ---------------------------------------------------------------------------------------------

export interface StructuredAuditEntry {
  readonly turn_index: number;
  readonly flags: readonly AuditFlag[];
}

/**
 * `auditSpokenTurn` over Lexy's MODEL-WORDED turns only (follow-ups, rewordings, reactions, the worded
 * camera answer): their indexes come from the worker's ledger (`lexy_model_turns`). Fixed script lines,
 * S-lines, opening extras, proctoring lines, the TA's typed text and the answer lines are never audited.
 * Without that list nothing is audited (the stored turns cannot tell the two apart, and the audit does
 * not guess from text). Sentences read as written from the facts box are excluded too. Only turns with a
 * flag are kept. Never changes a verdict.
 */
export function auditLexyTurns(
  rows: readonly StructuredTurnRow[],
  factsLines: readonly string[],
  modelTurns: readonly number[] | null,
): StructuredAuditEntry[] {
  if (modelTurns === null) return [];
  const worded = new Set(modelTurns);
  const out: StructuredAuditEntry[] = [];
  for (const row of rows) {
    if (row.speaker !== 'bot' || typeof row.text !== 'string' || !Number.isSafeInteger(row.turn_index)) continue;
    if (!worded.has(row.turn_index)) continue;
    const text = spokenTextForAudit(row.text, factsLines);
    if (text.trim() === '') continue;
    const { flags } = auditSpokenTurn(text);
    if (flags.length > 0) out.push({ turn_index: row.turn_index, flags });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The stored row (6.6)
// ---------------------------------------------------------------------------------------------

/** The scorecard `metric_results` entry of one topic (6.6). */
export function structuredMetricResult(plan: StructuredTopicPlan, score: StructuredTopicScore | null): Record<string, unknown> {
  const level = score?.level ?? null;
  const criteria = score?.criteria ?? null;
  const valued = level !== null || criteria === 'met' || (criteria === 'not_met' && score?.confirmed === true);
  const flags = [...(plan.ledger?.flags ?? [])];
  if (score?.window_trimmed) flags.push('window_trimmed');
  if (plan.span.noLedger) flags.push('no_ledger');
  if (score && !score.agree) flags.push('runs_disagree');
  const evidence = score?.evidence ?? [];
  return {
    configMetricId: plan.topic.id,
    metricKey: plan.topic.id,
    metric: { key: plan.topic.id, name: plan.topic.title, weightBps: plan.weightBps },
    name: plan.topic.title,
    kind: plan.topic.kind,
    block: plan.block,
    section_id: plan.section?.id ?? null,
    section_title: plan.section?.title ?? null,
    status: plan.ledger?.status ?? null,
    rated: plan.rated,
    weight_bps: plan.weightBps,
    level,
    signal: signalOfLevel(level),
    criteria,
    confirmed: score?.confirmed === true,
    evidenceStatus: valued ? 'scored' : 'insufficient_evidence',
    score: level,
    rationale: score?.rationale ?? '',
    // Ruling N2: the reason repeats 6 or more words in a row of the TA's hidden texts; a shared viewer
    // and the Ashby card get a neutral line instead.
    ...(score?.rationale && restatesHiddenText(score.rationale, hiddenTextsOf(plan.topic)) ? { rationale_restates_hidden: true } : {}),
    evidenceRefs: evidence.map((item) => `T${item.turn_index}: ${item.quote}`),
    // The note is written only on a quote outside the topic's own turns (m14).
    evidence: evidence.map((item) => ({ turn_index: item.turn_index, quote: item.quote, ...(item.outside_topic ? { outside_topic: true } : {}) })),
    follow_ups: plan.ledger?.follow_ups ?? null,
    rewordings: plan.ledger?.rewordings ?? null,
    holds: plan.ledger?.holds ?? null,
    depth_planned: plan.ledger?.depth_planned ?? plan.topic.depth,
    depth_used: plan.ledger?.depth_used ?? null,
    question_source: plan.ledger?.question_source ?? null,
    live_gate: plan.ledger?.live_gate ?? null,
    flags,
  };
}

interface StructuredRawInput {
  readonly version: PinnedVersion | null;
  readonly botId: string | null;
  readonly botVersionId: string;
  readonly botName: string | null;
  readonly outcome: StoredOutcome | null;
  readonly checks: readonly MustHaveReview[];
  readonly ratings: readonly TopicRating[];
  readonly mustHaveIds: readonly string[];
  readonly ledger: LoadedLedger | null;
  readonly ledgerForVerdict: ScorecardLedger | null;
  readonly score: StructuredScoreResult | null;
  readonly audit: readonly StructuredAuditEntry[];
  readonly skipped: readonly string[];
  readonly cutShort: boolean;
}

/** `raw.r1.structured` (6.6). No model text: levels, readings, counts and the reason texts only. */
function structuredRaw(input: StructuredRawInput): Record<string, unknown> {
  const runsByTopic: Record<string, unknown> = {};
  for (const [id, score] of input.score?.topics ?? []) {
    if (score.runs.length > 0) runsByTopic[id] = score.runs;
  }
  return {
    schema: R1_STRUCTURED_ASSESSMENT_SCHEMA,
    bot_id: input.version?.botId ?? input.botId,
    bot_version_id: input.botVersionId,
    bot_name: input.botName,
    version: input.version?.version ?? null,
    role_name: input.version?.roleName ?? null,
    content_sha: input.version?.contentSha ?? null,
    scorecard_sha: input.version?.scorecardSha ?? null,
    outcome: input.outcome?.outcome ?? null,
    cut_short: input.cutShort,
    reasons: input.outcome?.reasons ?? (input.cutShort ? [{ code: R1_STRUCTURED_TOO_LITTLE, text: R1_STRUCTURED_CUT_SHORT_TEXT }] : []),
    coverage: input.outcome?.coverage ?? null,
    gate: {
      live: input.ledgerForVerdict?.gate ?? null,
      checks: input.checks,
      must_have_topic_ids: input.mustHaveIds,
    },
    ratings: input.ratings,
    ledger: {
      present: input.ledger?.ledger !== null && input.ledger?.ledger !== undefined,
      final: input.ledger?.final === true,
      seq: input.ledger?.seq ?? null,
      rated_part_reached: input.ledgerForVerdict?.rated_part_reached ?? null,
      end_reason: input.ledger?.ledger?.end_reason ?? null,
      interview_seconds: input.ledger?.ledger?.interview_seconds ?? null,
      topics: input.ledgerForVerdict?.topics ?? [],
    },
    disagreement: input.score?.disagreement ?? [],
    runs: input.score ? { ...input.score.stats, by_topic: runsByTopic } : null,
    skipped: input.skipped,
    audit: input.audit,
    // `model_turns`: the worker listed its model-worded lines and they were audited; `unavailable`: no list.
    audit_source: input.ledger?.ledger?.lexy_model_turns ? 'model_turns' : 'unavailable',
    versions: { scorer: R1_STRUCTURED_SCORING_PROMPT_VERSION, model: r1ScoringModel() },
  };
}

function provenance(now: Date): ReturnType<typeof createProvenance> {
  return createProvenance({
    provider: 'deepseek',
    requestedModel: r1ScoringModel(),
    workload: 'scoring',
    prompt_template_version: R1_STRUCTURED_SCORING_PROMPT_VERSION,
    timestamp: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  });
}

interface PayloadBase {
  readonly sessionId: string;
  readonly candidateId: string;
  readonly revision: number;
  readonly supersedes: string | null;
  readonly now: Date;
}

/** A scored structured row: a verdict, or a cut-short interview whose checks were read (no verdict). */
function buildResultPayload(base: PayloadBase, input: {
  readonly metricResults: readonly Record<string, unknown>[];
  readonly outcome: StoredOutcome;
  readonly recommendation: R1Recommendation;
  readonly runsAgree: boolean;
  readonly disagreement: readonly string[];
  readonly structured: Record<string, unknown>;
  readonly integrityField: Record<string, unknown>;
  readonly r1Outcome: 'scored' | typeof R1_STRUCTURED_TOO_LITTLE;
}): Record<string, unknown> {
  const weighted = input.outcome.weighted_score_5;
  const status = weighted === null ? 'incomplete_evidence' : 'complete';
  const metricResults = [...input.metricResults];
  return {
    session_id: base.sessionId,
    candidate_id: base.candidateId,
    source: 'r1',
    schema_version: 2,
    revision: base.revision,
    ...(base.supersedes ? { supersedes_assessment_id: base.supersedes } : {}),
    scorecard_version_id: null,
    metric_results: metricResults,
    score_scale_max: R1_STRUCTURED_SCALE_MAX,
    weighted_score_5: weighted,
    scoring_status: status,
    overall_score: input.outcome.overall,
    // chk_assessments_recommendation admits only advance|hold|reject.
    recommendation: input.recommendation === 'human_review' ? null : input.recommendation,
    raw: {
      schemaVersion: 2,
      scorecardVersionId: null,
      revision: base.revision,
      status,
      metricResults,
      scoreScaleMax: R1_STRUCTURED_SCALE_MAX,
      weightedScore5: weighted,
      overallScore: input.outcome.overall,
      recommendation: input.recommendation,
      r1: {
        outcome: input.r1Outcome,
        ...(input.r1Outcome === R1_STRUCTURED_TOO_LITTLE ? { code: R1_STRUCTURED_TOO_LITTLE } : {}),
        valid: input.runsAgree,
        verdict_policy: 'always_acts',
        scored_recommendation: input.recommendation,
        gate: {
          passed: input.r1Outcome === 'scored',
          failures: input.r1Outcome === 'scored' ? [] : [R1_STRUCTURED_TOO_LITTLE],
        },
        agreement: { runs_agree: input.runsAgree, disagreement: [...input.disagreement] },
        versions: { scorer: R1_STRUCTURED_SCORING_PROMPT_VERSION, model: r1ScoringModel() },
        structured: input.structured,
        ...input.integrityField,
      },
    },
    provenance: provenance(base.now),
  };
}

const PLACEHOLDER_TEXT: Readonly<Record<string, string>> = Object.freeze({
  no_candidate_speech: 'The candidate said too little in the interview to assess; human review is required.',
  [R1_STRUCTURED_TOO_LITTLE]: `${R1_STRUCTURED_CUT_SHORT_TEXT}.`,
});

/** A placeholder row: no score, no verdict (`scoring_failed`, `no_candidate_speech`, `too_little_interview`). */
function buildPlaceholderPayload(base: PayloadBase, input: {
  readonly outcome: StructuredPlaceholderOutcome | typeof R1_STRUCTURED_TOO_LITTLE;
  readonly code: string;
  readonly metricResults: readonly Record<string, unknown>[];
  readonly structured: Record<string, unknown>;
  readonly integrityField: Record<string, unknown>;
}): Record<string, unknown> {
  const reason = PLACEHOLDER_TEXT[input.outcome]
    ?? `Scoring could not be completed (${input.code}); human review is required.`;
  const metricResults = input.metricResults.map((result) => ({
    ...result,
    level: null,
    signal: null,
    criteria: null,
    confirmed: false,
    score: null,
    evidenceStatus: 'insufficient_evidence',
    rationale: reason,
    evidenceRefs: [],
    evidence: [],
  }));
  return {
    session_id: base.sessionId,
    candidate_id: base.candidateId,
    source: 'r1',
    schema_version: 2,
    revision: base.revision,
    ...(base.supersedes ? { supersedes_assessment_id: base.supersedes } : {}),
    scorecard_version_id: null,
    metric_results: metricResults,
    score_scale_max: R1_STRUCTURED_SCALE_MAX,
    weighted_score_5: null,
    scoring_status: 'incomplete_evidence',
    overall_score: null,
    recommendation: null,
    raw: {
      schemaVersion: 2,
      scorecardVersionId: null,
      revision: base.revision,
      status: 'incomplete_evidence',
      metricResults,
      scoreScaleMax: R1_STRUCTURED_SCALE_MAX,
      weightedScore5: null,
      overallScore: null,
      recommendation: 'human_review',
      r1: {
        outcome: input.outcome,
        valid: false,
        code: input.code,
        gate: { passed: false, failures: [input.outcome === 'scoring_failed' ? 'scoring_failed' : input.outcome] },
        versions: { scorer: R1_STRUCTURED_SCORING_PROMPT_VERSION, model: r1ScoringModel() },
        structured: input.structured,
        ...input.integrityField,
      },
    },
    provenance: provenance(base.now),
  };
}

/** The settlement audit metadata: versions, thresholds and stable codes only. */
function auditMeta(input: {
  readonly outcome: string;
  readonly botId: string | null;
  readonly botVersionId: string;
  readonly version: PinnedVersion | null;
  readonly runsAgree?: boolean;
  readonly reasons?: readonly string[];
}): Record<string, unknown> {
  return {
    scorer_version: R1_STRUCTURED_SCORING_PROMPT_VERSION,
    model: r1ScoringModel(),
    outcome: input.outcome,
    interview_mode: 'structured_v1',
    bot_id: input.version?.botId ?? input.botId,
    bot_version_id: input.botVersionId,
    ...(input.version ? {
      thresholds: { select: input.version.scorecard.select_min, borderline: input.version.scorecard.borderline_min },
      scorecard_sha: input.version.scorecardSha ?? 'unknown',
    } : {}),
    ...(input.runsAgree === undefined ? {} : { runs_agree: input.runsAgree }),
    ...(input.reasons === undefined ? {} : { reasons: input.reasons.slice(0, 8) }),
    verdict_policy: 'always_acts',
  };
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

/** Re-drive the settlement of a stored structured row without calling the model (M4). */
async function adoptStructured(ctx: StructuredAssessmentContext, stored: StructuredStoredAssessment, now: () => Date): Promise<R1AssessmentResult> {
  const r1 = rawR1(stored.raw);
  const structured = isRecord(r1.structured) ? r1.structured : {};
  const recommendation: R1Recommendation = isVerdict(stored.recommendation) ? stored.recommendation : 'human_review';
  const decides = recommendation !== 'human_review';
  const overallNumber = stored.overall_score === null ? null : Number(stored.overall_score);
  const settled = await ctx.helpers.settle({
    roundId: ctx.roundId,
    sessionId: ctx.session.id,
    assessmentId: stored.id,
    recommendation,
    overall: overallNumber !== null && Number.isFinite(overallNumber) ? overallNumber : null,
    decides,
    audit: auditMeta({
      outcome: 'reused',
      botId: typeof structured.bot_id === 'string' ? structured.bot_id : ctx.botId,
      botVersionId: ctx.botVersionId,
      version: null,
    }),
    now: now(),
  });
  return {
    sessionId: ctx.session.id,
    roundId: ctx.roundId,
    assessmentId: stored.id,
    recommendation,
    valid: r1.valid === true,
    decides,
    reused: true,
    attach: settled.attach,
    statusWrite: settled.statusWrite,
  };
}

/** Score one structured session (see the header). */
export async function runR1StructuredAssessment(ctx: StructuredAssessmentContext): Promise<R1AssessmentResult> {
  const { client, session, options } = ctx;
  const now = options.now ?? ((): Date => new Date());
  const startedAtMs = now().getTime();
  const sessionId = session.id;

  const existing = await ctx.helpers.loadLatest();
  if (existing && !isStructuredPlaceholder(existing)) return adoptStructured(ctx, existing, now);

  const revision = (existing?.revision ?? 0) + 1;
  const supersedes = existing?.id ?? null;
  const base = (): PayloadBase => ({ sessionId, candidateId: session.candidate_id, revision, supersedes, now: now() });
  let inserted = false;
  let version: PinnedVersion | null = null;
  let botName: string | null = null;
  let plans: StructuredTopicPlan[] = [];
  let integrityExclusion: R1IntegrityExclusion | null = null;

  const minimalStructured = (cutShort: boolean): Record<string, unknown> => structuredRaw({
    version, botId: ctx.botId, botVersionId: ctx.botVersionId, botName, outcome: null, checks: [], ratings: [],
    mustHaveIds: version ? version.script.qualifications.topics.map((topic) => topic.id) : [],
    ledger: null, ledgerForVerdict: null, score: null, audit: [], skipped: [], cutShort,
  });

  /** Store a placeholder and settle it with no verdict. */
  const persistPlaceholder = async (
    outcome: StructuredPlaceholderOutcome | typeof R1_STRUCTURED_TOO_LITTLE,
    code: string,
    structured: Record<string, unknown>,
  ): Promise<R1AssessmentResult> => {
    const stored = await ctx.helpers.insert(buildPlaceholderPayload(base(), {
      outcome,
      code,
      metricResults: plans.map((plan) => structuredMetricResult(plan, null)),
      structured,
      integrityField: ctx.helpers.integrityField(integrityExclusion),
    }));
    inserted = true;
    const settled = await ctx.helpers.settle({
      roundId: ctx.roundId,
      sessionId,
      assessmentId: stored.id,
      recommendation: 'human_review',
      overall: null,
      decides: false,
      audit: auditMeta({ outcome, botId: ctx.botId, botVersionId: ctx.botVersionId, version, reasons: [code] }),
      now: now(),
    });
    return {
      sessionId, roundId: ctx.roundId, assessmentId: stored.id, recommendation: 'human_review',
      valid: false, decides: false, reused: false, attach: settled.attach, statusWrite: settled.statusWrite,
    };
  };

  try {
    // 2. The pinned version.
    const loaded = await loadVersion(client, ctx.botVersionId);
    version = readPinnedVersion(loaded.row);
    const versionBotId = isRecord(loaded.row) && typeof loaded.row.bot_id === 'string' ? loaded.row.bot_id : ctx.botId;
    botName = versionBotId ? await loadBotName(client, versionBotId) : null;
    if (version === null) {
      // A script that cannot be read is a version fault; a scorecard that cannot be read is the
      // scorecard's (`scorecard_invalid`, the reason applyScorecard gives it). Either way: no model
      // call, no verdict, no status effect, never retried.
      const scriptOk = isRecord(loaded.row) && ScriptV1.safeParse(loaded.row.script).success;
      const code = scriptOk ? R1_STRUCTURED_SCORECARD_INVALID : R1_STRUCTURED_VERSION_INVALID;
      log.warn('unknown_event', { error_category: 'r1_structured_assessment_failed', rejection_reason: code });
      return await persistPlaceholder('scoring_failed', code, {
        ...minimalStructured(false),
        reasons: [{ code, text: 'The bot\'s scorecard could not be applied to this interview, so there is no result. A person should decide.' }],
      });
    }

    // 3. The final ledger (M15).
    const sleep = options.sleep ?? realSleep;
    const ledger = await loadStructuredLedger(client, sessionId, ctx.botVersionId, { sleep, clock: () => now().getTime() });

    // 4. The transcript, integrity-held turns left out, names masked. Both reads page through every row
    // (R2.4): a long interview's tail, and its newest integrity events, are never dropped.
    const turnRows = await readCappedPages<StructuredTurnRow>(
      (from, to) => client
        .from('transcript_turns')
        .select('turn_index,speaker,text,phase,interrupted')
        .eq('session_id', sessionId)
        .eq('is_gate', false)
        .order('turn_index', { ascending: true })
        .range(from, to) as unknown as PageResult,
      STRUCTURED_TRANSCRIPT_MAX_PAGES,
    );
    if (turnRows === null) fail('r1_transcript_read_error');
    const logRows = await readCappedPages<unknown>(
      (from, to) => client
        .from('r1_admin_log')
        .select('event_type,turn_index,family_id,payload,created_at')
        .eq('session_id', sessionId)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to) as unknown as PageResult,
      STRUCTURED_ADMIN_LOG_MAX_PAGES,
    );
    if (logRows === null) fail('r1_admin_log_read_error');
    const rows = uniqueTurns(turnRows);
    const integrity = await ctx.helpers.integrity(rows, logRows, options.finalAttempt === true);
    integrityExclusion = integrity.exclusion;
    // Ruling N1: a name that cannot be read is never sent unmasked: the job fails and is retried.
    const { data: candidate, error: candidateError } = await client.from('candidates').select('name').eq('id', session.candidate_id).maybeSingle();
    if (candidateError) fail('r1_candidate_read_error');
    const candidateName = isRecord(candidate) && typeof candidate.name === 'string' ? candidate.name : null;
    const turns = maskStructuredTurns(toStructuredTurns(integrity.rows), candidateName);

    plans = planStructuredTopics(version, ledger.ledger, turns);
    const mustHaveIds = version.script.qualifications.topics.map((topic) => topic.id);
    const ledgerForVerdict = verdictLedger(ledger.ledger, turns);
    const skipped = (ledger.ledger?.topics ?? [])
      .filter((topic) => topic.status === 'skipped_time' || topic.status === 'skipped_gate' || topic.status === 'not_reached')
      .map((topic) => topic.topic_id);
    const factsLines = buildAnswerLines({ candidate_facts: version.candidateFacts, job_description: version.jobDescription })
      .lines.filter((line) => line.source === 'facts').map((line) => line.text);
    const audit = auditLexyTurns(rows, factsLines, ledger.ledger?.lexy_model_turns ?? null);
    const rawFor = (outcome: StoredOutcome | null, checks: MustHaveReview[], ratings: TopicRating[],
      score: StructuredScoreResult | null, cutShort: boolean): Record<string, unknown> => structuredRaw({
      version, botId: ctx.botId, botVersionId: ctx.botVersionId, botName, outcome, checks, ratings, mustHaveIds,
      ledger, ledgerForVerdict, score, audit, skipped, cutShort,
    });

    // 5. Nothing the candidate said can be rated.
    if (!hasStructuredCandidateSpeech(turns)) {
      return await persistPlaceholder('no_candidate_speech', 'no_candidate_speech', rawFor(null, [], [], null, false));
    }

    const gateInput = (checks: MustHaveReview[]) => ({ checks, must_have_topic_ids: mustHaveIds });
    const scoringTopics = (only: 'qualify' | null): StructuredScoringTopic[] => plans
      .filter((plan) => plan.scoreable && (only === null || plan.block === only))
      .map((plan) => ({
        prompt: plan.prompt,
        span: plan.span,
        blockPhase: STRUCTURED_BLOCK_PHASE[plan.block],
        // Confirm F1: only a declined topic may keep a low level without a quote; silence is never rated.
        declined: plan.ledger?.status === 'declined',
      }));
    const score = (only: 'qualify' | null): Promise<StructuredScoreResult> => scoreStructuredTopics(
      {
        infer: options.infer ?? createR1StructuredInfer(),
        now: () => now().getTime(),
        startedAtMs,
      },
      { roleName: version!.roleName, topics: scoringTopics(only), turns, sentinel: options.sentinel },
    );

    // 6. The cut-short floor before any scoring call, when the ledger reads every rated topic.
    const ratedIds = ratedTopicIds(version.scorecard);
    const statusKnown = new Set(ledgerForVerdict.topics.map((topic) => topic.topic_id));
    const floorReadable = ledger.ledger !== null && ratedIds.every((id) => statusKnown.has(id));
    const pre = floorReadable
      ? applyScorecard([], ledgerForVerdict, version.scorecard, gateInput([]), version.script)
      : null;
    let scored: StructuredScoreResult;
    if (pre !== null && pre.outcome === 'too_little_interview') {
      const checksAnswered = plans.some((plan) => plan.block === 'qualify' && plan.span.candidate.size > 0);
      if (!checksAnswered) {
        // No model call: no verdict, no overall, no status effect (owner A2 of decisions-3).
        return await persistPlaceholder(R1_STRUCTURED_TOO_LITTLE, R1_STRUCTURED_TOO_LITTLE, rawFor(pre, [], [], null, true));
      }
      // A must-have decision is a result even below the floor (6.5 steps 1 and 2): read the checks only.
      scored = await score('qualify');
    } else {
      scored = await score(null);
    }

    // 7. The verdict.
    const checks = checksOf(plans, scored.topics);
    const ratings = ratingsOf(plans, scored.topics);
    const applied = applyScorecard(ratings, ledgerForVerdict, version.scorecard, gateInput(checks), version.script);
    if (applied.outcome === 'no_result') {
      return await persistPlaceholder('scoring_failed', R1_STRUCTURED_SCORECARD_INVALID, rawFor(applied, checks, ratings, scored, false));
    }
    // R4: the cap and its reason, applied here, after applyScorecard (the merged S2 module is unchanged).
    // Usable: a final ledger with a status for every rated topic, and no rated or criteria topic on the
    // whole-phase fallback (a topic missing from the ledger never decides on its own).
    const ledgerUsable = ledger.ledger !== null && ledger.final && ratedIds.every((id) => statusKnown.has(id))
      // Confirm F2: a criteria topic counts too, rated or not (its Reject effect needs its own turns).
      && !plans.some((plan) => (plan.rated || (plan.block === 'core' && plan.topic.kind === 'criteria')) && plan.span.noLedger);
    const outcome = capWithoutLedger(applied, ledgerUsable);
    const cutShort = outcome.outcome === 'too_little_interview';
    const recommendation: R1Recommendation = outcome.outcome === 'verdict' && isVerdict(outcome.recommendation)
      ? outcome.recommendation : 'human_review';
    const metricResults = plans.map((plan) => structuredMetricResult(plan, scored.topics.get(plan.topic.id) ?? null));

    // 8 and 9. Store, then settle.
    const stored = await ctx.helpers.insert(buildResultPayload(base(), {
      metricResults,
      outcome,
      recommendation,
      runsAgree: scored.runsAgree,
      disagreement: scored.disagreement,
      structured: rawFor(outcome, checks, ratings, scored, cutShort),
      integrityField: ctx.helpers.integrityField(integrityExclusion),
      r1Outcome: cutShort ? R1_STRUCTURED_TOO_LITTLE : 'scored',
    }));
    // From here the stored row is the truth: a settlement failure never stacks a placeholder on it.
    inserted = true;
    const decides = recommendation !== 'human_review';
    const settled = await ctx.helpers.settle({
      roundId: ctx.roundId,
      sessionId,
      assessmentId: stored.id,
      recommendation,
      overall: decides ? outcome.overall : null,
      decides,
      audit: auditMeta({
        outcome: cutShort ? R1_STRUCTURED_TOO_LITTLE : 'scored',
        botId: ctx.botId,
        botVersionId: ctx.botVersionId,
        version,
        runsAgree: scored.runsAgree,
        reasons: outcome.reasons.map((reason) => reason.code),
      }),
      now: now(),
    });
    return {
      sessionId,
      roundId: ctx.roundId,
      assessmentId: stored.id,
      recommendation,
      valid: scored.runsAgree,
      decides,
      reused: false,
      attach: settled.attach,
      statusWrite: settled.statusWrite,
    };
  } catch (err) {
    const code = ctx.helpers.errorCode(err);
    const httpStatus = ctx.helpers.httpStatus(err);
    log.warn('unknown_event', {
      error_category: 'r1_structured_assessment_failed',
      rejection_reason: code,
      ...(httpStatus === null ? {} : { http_status: httpStatus }),
    });
    const deferring = options.willDefer?.(code) === true;
    if (options.finalAttempt === true && !deferring) {
      // Last attempt: leave HR a "needs human review" record before the job dead-letters, unless a
      // row was already stored (its settlement failed): that row stays the truth.
      try {
        if (!existing && !inserted) await persistPlaceholder('scoring_failed', code, minimalStructured(false));
      } catch {
        log.warn('unknown_event', { error_category: 'r1_structured_placeholder_failed' });
      }
    }
    throw new Error(code, { cause: err });
  }
}

/**
 * The `scoring_failed` placeholder written from outside the run (the queue guard's final-deferral
 * path, `recordR1ScoringFailure`): nothing when the session already has any v2 assessment.
 */
export async function recordR1StructuredScoringFailure(
  ctx: Pick<StructuredAssessmentContext, 'client' | 'session' | 'roundId' | 'botId' | 'botVersionId' | 'helpers'>,
  code: string,
  now: () => Date,
): Promise<'recorded' | 'exists'> {
  const existing = await ctx.helpers.loadLatest();
  if (existing) return 'exists';
  const stored = await ctx.helpers.insert(buildPlaceholderPayload(
    { sessionId: ctx.session.id, candidateId: ctx.session.candidate_id, revision: 1, supersedes: null, now: now() },
    {
      outcome: 'scoring_failed',
      code,
      metricResults: [],
      structured: structuredRaw({
        version: null, botId: ctx.botId, botVersionId: ctx.botVersionId, botName: null, outcome: null, checks: [],
        ratings: [], mustHaveIds: [], ledger: null, ledgerForVerdict: null, score: null, audit: [], skipped: [], cutShort: false,
      }),
      integrityField: {},
    },
  ));
  await ctx.helpers.settle({
    roundId: ctx.roundId,
    sessionId: ctx.session.id,
    assessmentId: stored.id,
    recommendation: 'human_review',
    overall: null,
    decides: false,
    audit: auditMeta({ outcome: 'scoring_failed', botId: ctx.botId, botVersionId: ctx.botVersionId, version: null, reasons: [code] }),
    now: now(),
  });
  return 'recorded';
}
