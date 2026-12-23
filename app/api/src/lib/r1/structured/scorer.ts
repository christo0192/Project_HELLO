/**
 * Structured Lexy bots: score the topics of one interview (design v3, section 6.4; ruling V2-M5).
 *
 * PARTS. Topics are taken in script order within each block (must-have checks, then the main
 * interview) and packed into parts of at most `R1_STRUCTURED_PART_MAX_TOPICS` topics and at most
 * `R1_STRUCTURED_PART_MAX_TRANSCRIPT_CHARS` characters of transcript: a topic's span plus 2 turns each
 * side; a topic whose span alone is over the budget is its own part, trimmed to its first ask and
 * answer and its newest turns (`window_trimmed`). So no call carries the whole interview, and one
 * section of 8 Deep topics is at least 2 parts. A topic with no candidate turn in its span is not sent
 * to the model (it has no level), unless the ledger says the candidate declined to answer it (ruling
 * R2, confirm F1); a silent `unanswered` topic stays unrated.
 *
 * RUNS. Three runs per part: run 0 for every part, then runs 1 and 2; at most
 * `R1_STRUCTURED_CONCURRENCY` calls at once. A run is one call; an answer whose shape is wrong, or
 * whose quotes do not validate, gets ONE repair resample with a fixed sentence (a quote that still
 * does not validate is dropped). A run whose call or repair fails is retried once. A part needs at
 * least 2 good runs; otherwise the whole scoring throws (the provider's own error when there is one,
 * so the queue can tell an outage), and the caller stores nothing: a partial result is never stored.
 *
 * TIME. Every call is raced against `R1_STRUCTURED_CALL_TIMEOUT_MS` (120 s), and no call starts once
 * `R1_STRUCTURED_TIME_BUDGET_MS` (2700 s) have passed since the job started: it throws
 * `r1_structured_time_budget`. Worst case (8 parts, 3 runs, 4 calls each, 120 s, 4 at once) is 2880 s
 * of calls, so the budget ends it first, inside the 3600 s absolute lease.
 *
 * MEDIANS. A level is the median of the good runs' levels (a level needs at least half of the good
 * runs to give one); a yes/no reading is the majority, no majority `unclear`. A `not_met` counts only
 * when every good run says `not_met` and at least one quote validates in the topic's own turns (M5);
 * otherwise it is `unclear`. A must-have check with no pass rule never reads `not_met` (ruling Q8).
 *
 * The model boundary is `infer`; nothing here reads the database, a switch or the clock directly.
 */

import { ProviderError } from '../../provider-resilience.js';
import { normalizeForQuote } from '../evidence.js';
import {
  STRUCTURED_EVIDENCE_REPAIR_SENTENCE,
  checkStructuredEvidence,
  type StructuredEvidence,
  type StructuredEvidenceCode,
} from './evidence.js';
import {
  R1_STRUCTURED_EVIDENCE_MAX,
  R1_STRUCTURED_PART_MAX_TOPICS,
  R1_STRUCTURED_PART_MAX_TRANSCRIPT_CHARS,
  R1_STRUCTURED_PROMPT_MAX_CHARS,
  R1_STRUCTURED_RATIONALE_MAX,
  STRUCTURED_SHAPE_REPAIR_SENTENCE,
  buildStructuredPartPrompt,
  structuredRepairSuffix,
  type StructuredPromptTopic,
  type StructuredShapeCode,
} from './prompt.js';
import { R1_STRUCTURED_CALL_TIMEOUT_MS } from './scoring-runner.js';
import {
  formatStructuredLine,
  topicWindow,
  windowChars,
  type StructuredTurn,
  type TopicSpan,
} from './transcript.js';

/** Three runs per part (6.4). */
export const R1_STRUCTURED_RUNS = 3;
/** A part needs at least this many good runs. */
export const R1_STRUCTURED_MIN_GOOD_RUNS = 2;
/** At most this many calls at once (6.4). */
export const R1_STRUCTURED_CONCURRENCY = 4;
/** No call starts after this long since the job started (6.4). */
export const R1_STRUCTURED_TIME_BUDGET_MS = 2_700_000;
/** The room a repair note needs on top of a prompt. */
const REPAIR_MARGIN_CHARS = 1_000;

export const R1_STRUCTURED_TIME_BUDGET_CODE = 'r1_structured_time_budget';
export const R1_STRUCTURED_PART_FAILED_CODE = 'r1_structured_part_failed';
export const R1_STRUCTURED_CALL_TIMEOUT_CODE = 'r1_structured_call_timeout';

export type CriteriaReading = 'met' | 'not_met' | 'unclear';

export interface StructuredScoringTopic {
  readonly prompt: StructuredPromptTopic;
  readonly span: TopicSpan;
  /** The phase of the topic's block (evidence outside the span must be in it). */
  readonly blockPhase: string;
  /**
   * The ledger says the candidate heard the question and said they would not or could not answer
   * (`declined`): only then may a level of 1 or 2 stand without a quote (ruling R2, confirm F1). A
   * silent `unanswered` topic never gets this: it is left unrated (the question may not have been heard).
   */
  readonly declined?: boolean;
}

export interface StructuredScoreInput {
  readonly roleName: string;
  /** The topics to rate, in script order (must-have checks first). */
  readonly topics: readonly StructuredScoringTopic[];
  /** The scored turns (integrity-held turns left out), names masked. */
  readonly turns: readonly StructuredTurn[];
  readonly sentinel?: string;
}

export interface StructuredScoreDeps {
  readonly infer: (prompt: string) => Promise<unknown>;
  /** Epoch ms (tests pass a fake clock). */
  readonly now?: () => number;
  /** When the job started (epoch ms): the time budget counts from here. */
  readonly startedAtMs?: number;
  readonly callTimeoutMs?: number;
  readonly budgetMs?: number;
  readonly concurrency?: number;
}

export interface StructuredRunReading {
  readonly level: number | null;
  readonly criteria: CriteriaReading | null;
}

export interface StructuredTopicScore {
  readonly topic_id: string;
  /** Median level 1..5 (halves are normal), or null. Null for yes/no topics and checks. */
  readonly level: number | null;
  /** Yes/no topics and checks: the reading after the confirmation rule; null otherwise. */
  readonly criteria: CriteriaReading | null;
  /** True for a `not_met` that every good run gave with a quote in the topic's own turns (M5). */
  readonly confirmed: boolean;
  readonly evidence: readonly StructuredEvidence[];
  readonly rationale: string;
  /** Each good run's reading (no model text). */
  readonly runs: readonly StructuredRunReading[];
  /** The good runs agreed: levels within one of each other, the same yes/no reading. */
  readonly agree: boolean;
  /** The topic was sent to the model (it had a candidate answer). */
  readonly asked_model: boolean;
  readonly window_trimmed: boolean;
}

export interface StructuredScoreStats {
  readonly parts: number;
  readonly calls: number;
  readonly repairs: number;
  readonly retries: number;
  /** The longest prompt sent (characters), repair note included. */
  readonly max_prompt_chars: number;
  /** Good runs per part, in part order. */
  readonly good_runs: readonly number[];
  /** Topic ids per part, in part order. */
  readonly part_topics: readonly (readonly string[])[];
}

export interface StructuredScoreResult {
  readonly topics: ReadonlyMap<string, StructuredTopicScore>;
  readonly runsAgree: boolean;
  /** Topic ids whose runs did not agree. */
  readonly disagreement: readonly string[];
  readonly stats: StructuredScoreStats;
}

/** A wrong answer shape: repairable once. Carries the fixed code only. */
export class StructuredOutputError extends Error {
  readonly code: StructuredShapeCode;

  constructor(code: StructuredShapeCode) {
    super(`r1_structured_output_${code}`);
    this.name = 'StructuredOutputError';
    this.code = code;
  }
}

interface ParsedTopic {
  readonly level: number | null;
  readonly criteria: CriteriaReading | null;
  readonly evidence: readonly string[];
  readonly rationale: string;
}

interface PartPlan {
  readonly topics: readonly StructuredScoringTopic[];
  readonly prompt: string;
  readonly trimmed: ReadonlySet<string>;
}

interface GoodRun {
  readonly topics: ReadonlyMap<string, { readonly parsed: ParsedTopic; readonly evidence: readonly StructuredEvidence[] }>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** True for a topic whose reading is yes/no: a must-have check or a criteria topic. */
export function readsCriteria(topic: StructuredPromptTopic): boolean {
  return topic.block === 'qualify' || topic.kind === 'criteria';
}

/** A must-have check with no pass rule on an open-ended question can never fail (ruling Q8). */
export function cannotFail(topic: StructuredPromptTopic): boolean {
  return topic.block === 'qualify' && topic.kind !== 'criteria' && topic.pass_rule.trim() === '';
}

/** Read one answer of the model for a part (6.4 output). Throws `StructuredOutputError`. */
export function parseStructuredPartOutput(
  raw: unknown,
  topics: readonly StructuredPromptTopic[],
): ReadonlyMap<string, ParsedTopic> {
  if (!isRecord(raw)) throw new StructuredOutputError('output_not_object');
  if (!Array.isArray(raw.topics)) throw new StructuredOutputError('topics_missing');
  const byId = new Map(topics.map((topic) => [topic.topic_id, topic]));
  const out = new Map<string, ParsedTopic>();
  for (const entry of raw.topics) {
    if (!isRecord(entry)) throw new StructuredOutputError('topic_not_object');
    const id = entry.topic_id;
    if (typeof id !== 'string' || !byId.has(id) || out.has(id)) throw new StructuredOutputError('topic_ids');
    const topic = byId.get(id)!;
    const level = entry.level;
    if (level !== null && level !== undefined && !(typeof level === 'number' && Number.isInteger(level) && level >= 1 && level <= 5)) {
      throw new StructuredOutputError('level_invalid');
    }
    let criteria: CriteriaReading | null = null;
    if (readsCriteria(topic)) {
      const value = entry.criteria;
      if (value === null || value === undefined) criteria = 'unclear';
      else if (value === 'met' || value === 'not_met' || value === 'unclear') criteria = value;
      else throw new StructuredOutputError('criteria_invalid');
      if (criteria === 'not_met' && cannotFail(topic)) criteria = 'unclear';
    }
    const evidence = entry.evidence ?? [];
    if (!Array.isArray(evidence) || !evidence.every((item) => typeof item === 'string')) {
      throw new StructuredOutputError('evidence_invalid');
    }
    const rationale = entry.rationale ?? '';
    if (typeof rationale !== 'string') throw new StructuredOutputError('rationale_invalid');
    out.set(id, {
      level: readsCriteria(topic) ? null : (typeof level === 'number' ? level : null),
      criteria,
      evidence: (evidence as string[]).slice(0, R1_STRUCTURED_EVIDENCE_MAX).map((ref) => ref.slice(0, 200)),
      rationale: boundRationale(rationale),
    });
  }
  if (out.size !== topics.length) throw new StructuredOutputError('topic_ids');
  return out;
}

function boundRationale(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > R1_STRUCTURED_RATIONALE_MAX ? `${one.slice(0, R1_STRUCTURED_RATIONALE_MAX - 1).trimEnd()}…` : one;
}

/** At most `max` tasks hold a slot at once; a released slot passes straight to the next waiter. */
function createLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < max) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => { waiting.push(resolve); });
  };
  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };
  return async <T>(task: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await task();
    } finally {
      release();
    }
  };
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    handle = setTimeout(() => reject(new Error(R1_STRUCTURED_CALL_TIMEOUT_CODE)), ms);
    (handle as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (handle !== undefined) clearTimeout(handle);
  }
}

function isTimeBudget(err: unknown): boolean {
  return err instanceof Error && err.message === R1_STRUCTURED_TIME_BUDGET_CODE;
}

/** A provider failure (the R1 runner's `DeepseekError`, by name, or a `ProviderError`): rethrown as it is. */
function isProviderFailure(err: unknown): boolean {
  return err instanceof ProviderError || (err instanceof Error && err.name === 'DeepseekError');
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Sent to the model: the candidate answered, or declined the topic (R2, F1). Never a silent topic. */
function isRateable(topic: StructuredScoringTopic): boolean {
  return topic.span.candidate.size > 0 || (topic.declined === true && topic.span.span.length > 0);
}

/** Pack the topics into parts (see the header) and build each part's prompt. */
export function planStructuredParts(input: StructuredScoreInput): PartPlan[] {
  const byIndex = new Map(input.turns.map((turn) => [turn.index, turn]));
  const plans: PartPlan[] = [];
  type Open = { topics: StructuredScoringTopic[]; indexes: Set<number>; trimmed: Set<string> };
  const finish = (open: Open | null): void => {
    if (!open || open.topics.length === 0) return;
    plans.push(buildPlan(input, open.topics, open.indexes, open.trimmed, byIndex));
  };
  let open: Open | null = null;
  let openBlock: string | null = null;
  for (const topic of input.topics) {
    // A topic with no candidate turn is rated only when the ledger says the candidate declined it and its
    // turns (Lexy's ask) are there: a low level may then stand without a quote (ruling R2, confirm F1).
    if (!isRateable(topic)) continue;
    const window = topicWindow(input.turns, topic.span, R1_STRUCTURED_PART_MAX_TRANSCRIPT_CHARS);
    const union = new Set([...(open?.indexes ?? []), ...window.indexes]);
    const fits = open !== null
      && openBlock === topic.prompt.block
      && open.topics.length < R1_STRUCTURED_PART_MAX_TOPICS
      && !window.trimmed
      && open.trimmed.size === 0
      && windowChars(union, byIndex) <= R1_STRUCTURED_PART_MAX_TRANSCRIPT_CHARS;
    if (fits && open) {
      open.topics.push(topic);
      open.indexes = union;
    } else {
      finish(open);
      open = { topics: [topic], indexes: new Set(window.indexes), trimmed: new Set(window.trimmed ? [topic.prompt.topic_id] : []) };
      openBlock = topic.prompt.block;
    }
  }
  finish(open);
  return plans;
}

function buildPlan(
  input: StructuredScoreInput,
  topics: readonly StructuredScoringTopic[],
  indexes: ReadonlySet<number>,
  trimmed: ReadonlySet<string>,
  byIndex: ReadonlyMap<number, StructuredTurn>,
): PartPlan {
  const render = (shown: ReadonlySet<number>): string => {
    const promptTopics = topics.map((topic) => {
      const own = topic.span.span.filter((index) => shown.has(index));
      return {
        ...topic.prompt,
        turns: topic.span.noLedger || own.length === 0 ? null : { first: own[0]!, last: own[own.length - 1]! },
      };
    });
    const transcript = [...shown].sort((a, b) => a - b)
      .flatMap((index) => { const turn = byIndex.get(index); return turn ? [formatStructuredLine(turn)] : []; })
      .join('\n');
    return buildStructuredPartPrompt({ roleName: input.roleName, topics: promptTopics, transcript, sentinel: input.sentinel });
  };
  let prompt = render(indexes);
  const limit = R1_STRUCTURED_PROMPT_MAX_CHARS - REPAIR_MARGIN_CHARS;
  if (prompt.length > limit) {
    // Never expected from the script limits; the cap holds anyway: each topic's window is cut down to
    // its share of what is left, keeping its first ask and answer and its newest turns.
    const over = prompt.length - limit;
    const budget = Math.max(1_000, windowChars(indexes, byIndex) - over);
    const share = Math.max(500, Math.floor(budget / topics.length));
    const shown = new Set<number>();
    const cut = new Set(trimmed);
    for (const topic of topics) {
      const window = topicWindow(input.turns, topic.span, share);
      for (const index of window.indexes) shown.add(index);
      if (window.trimmed) cut.add(topic.prompt.topic_id);
    }
    prompt = render(shown);
    return { topics, prompt, trimmed: cut };
  }
  return { topics, prompt, trimmed };
}

/** Score every topic (see the header). Throws when a part lacks 2 good runs or the time runs out. */
export async function scoreStructuredTopics(deps: StructuredScoreDeps, input: StructuredScoreInput): Promise<StructuredScoreResult> {
  const now = deps.now ?? ((): number => Date.now());
  const startedAt = deps.startedAtMs ?? now();
  const budgetMs = deps.budgetMs ?? R1_STRUCTURED_TIME_BUDGET_MS;
  const callTimeoutMs = deps.callTimeoutMs ?? R1_STRUCTURED_CALL_TIMEOUT_MS;
  const limit = createLimiter(Math.max(1, deps.concurrency ?? R1_STRUCTURED_CONCURRENCY));
  const plans = planStructuredParts(input);
  const turnsByIndex = new Map(input.turns.map((turn) => [turn.index, turn]));

  let calls = 0;
  let repairs = 0;
  let retries = 0;
  let maxPromptChars = 0;

  // Ruling N4: once the budget stops the job, no call starts again; a call that timed out keeps its
  // limiter slot until it settles (the runner bounds it), so at most `concurrency` calls are ever in flight.
  let stopped = false;
  const call = (prompt: string): Promise<unknown> => limit(async () => {
    if (stopped || now() - startedAt >= budgetMs) {
      stopped = true;
      throw new Error(R1_STRUCTURED_TIME_BUDGET_CODE);
    }
    calls += 1;
    maxPromptChars = Math.max(maxPromptChars, prompt.length);
    const work = Promise.resolve().then(() => deps.infer(prompt));
    try {
      return await withTimeout(work, callTimeoutMs);
    } catch (err) {
      if (err instanceof Error && err.message === R1_STRUCTURED_CALL_TIMEOUT_CODE) await work.catch(() => undefined);
      throw err;
    }
  });

  /** Ruling R2: a level of 3 or more always needs a quote; 1 or 2 too, unless the candidate did not answer. */
  const needsQuote = (topic: StructuredScoringTopic, level: number): boolean => level >= 3 || topic.declined !== true;
  /** Confirm F3: a level of 4 or 5 needs a confirm-grade quote (3 words or 15 characters, not filler). */
  const quoteBacks = (level: number, inSpan: readonly StructuredEvidence[]): boolean =>
    (level >= 4 ? inSpan.some((item) => item.confirms) : inSpan.length > 0);

  const checkAll = (plan: PartPlan, parsed: ReadonlyMap<string, ParsedTopic>) => {
    const violations: StructuredEvidenceCode[] = [];
    const topics = new Map<string, { parsed: ParsedTopic; evidence: readonly StructuredEvidence[] }>();
    for (const topic of plan.topics) {
      const reading = parsed.get(topic.prompt.topic_id)!;
      const check = checkStructuredEvidence(reading.evidence, {
        turnsByIndex, spanCandidate: topic.span.candidate, blockPhase: topic.blockPhase,
      });
      violations.push(...check.violations);
      const inSpan = check.valid.filter((item) => !item.outside_topic);
      // R3: a not-met needs a quote that can confirm it. R2: a level needs a quote in the topic's span.
      const missing = (reading.criteria === 'not_met' && !inSpan.some((item) => item.confirms))
        || (reading.level !== null && needsQuote(topic, reading.level) && !quoteBacks(reading.level, inSpan));
      if (missing) violations.push('structured_evidence_missing');
      topics.set(topic.prompt.topic_id, { parsed: reading, evidence: check.valid });
    }
    return { topics, violations };
  };

  /** One attempt of a run: a call, at most one repair. Throws when it cannot give a good run. */
  const attemptRun = async (plan: PartPlan): Promise<GoodRun> => {
    const topicsOf = plan.topics.map((topic) => topic.prompt);
    let repaired = false;
    let parsed: ReadonlyMap<string, ParsedTopic>;
    try {
      parsed = parseStructuredPartOutput(await call(plan.prompt), topicsOf);
    } catch (err) {
      if (!(err instanceof StructuredOutputError)) throw err;
      repaired = true;
      repairs += 1;
      parsed = parseStructuredPartOutput(
        await call(plan.prompt + structuredRepairSuffix(STRUCTURED_SHAPE_REPAIR_SENTENCE[err.code])), topicsOf);
    }
    let checked = checkAll(plan, parsed);
    if (checked.violations.length > 0 && !repaired) {
      repairs += 1;
      const first = checked.violations[0]!;
      try {
        const second = parseStructuredPartOutput(
          await call(plan.prompt + structuredRepairSuffix(STRUCTURED_EVIDENCE_REPAIR_SENTENCE[first])), topicsOf);
        checked = checkAll(plan, second);
      } catch (err) {
        // The first answer stands, its unverifiable quotes dropped; only the clock stops the job here.
        if (isTimeBudget(err)) throw err;
      }
    }
    // R2: after the one repair, a level still without its quote is "no level" for this topic in this
    // run; the run itself stays good.
    const topics = new Map<string, { parsed: ParsedTopic; evidence: readonly StructuredEvidence[] }>();
    for (const topic of plan.topics) {
      const entry = checked.topics.get(topic.prompt.topic_id)!;
      const level = entry.parsed.level;
      const inSpan = entry.evidence.filter((item) => !item.outside_topic);
      topics.set(topic.prompt.topic_id, level !== null && needsQuote(topic, level) && !quoteBacks(level, inSpan)
        ? { parsed: { ...entry.parsed, level: null }, evidence: entry.evidence }
        : entry);
    }
    return { topics };
  };

  const good: GoodRun[][] = plans.map(() => []);
  const lastError: unknown[] = plans.map(() => null);
  const runPart = async (partIndex: number): Promise<void> => {
    const plan = plans[partIndex]!;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) retries += 1;
      try {
        good[partIndex]!.push(await attemptRun(plan));
        return;
      } catch (err) {
        if (isTimeBudget(err)) throw err;
        lastError[partIndex] = err;
      }
    }
  };

  await Promise.all(plans.map((_plan, i) => runPart(i)));
  await Promise.all(plans.flatMap((_plan, i) => [runPart(i), runPart(i)]));

  for (let i = 0; i < plans.length; i += 1) {
    if (good[i]!.length >= R1_STRUCTURED_MIN_GOOD_RUNS) continue;
    const err = lastError[i];
    if (isProviderFailure(err)) throw err;
    throw new Error(R1_STRUCTURED_PART_FAILED_CODE);
  }

  const topics = new Map<string, StructuredTopicScore>();
  const disagreement: string[] = [];
  plans.forEach((plan, i) => {
    for (const topic of plan.topics) {
      const score = aggregateTopic(topic, good[i]!, plan.trimmed.has(topic.prompt.topic_id));
      topics.set(topic.prompt.topic_id, score);
      if (!score.agree) disagreement.push(topic.prompt.topic_id);
    }
  });
  for (const topic of input.topics) {
    if (topics.has(topic.prompt.topic_id)) continue;
    topics.set(topic.prompt.topic_id, {
      topic_id: topic.prompt.topic_id,
      level: null,
      criteria: readsCriteria(topic.prompt) ? 'unclear' : null,
      confirmed: false,
      evidence: [],
      rationale: '',
      runs: [],
      agree: true,
      asked_model: false,
      window_trimmed: false,
    });
  }
  return {
    topics,
    runsAgree: disagreement.length === 0,
    disagreement,
    stats: {
      parts: plans.length,
      calls,
      repairs,
      retries,
      max_prompt_chars: maxPromptChars,
      good_runs: good.map((runs) => runs.length),
      part_topics: plans.map((plan) => plan.topics.map((topic) => topic.prompt.topic_id)),
    },
  };
}

/** The median and majority of one topic over its part's good runs (see the header). */
function aggregateTopic(topic: StructuredScoringTopic, runs: readonly GoodRun[], trimmed: boolean): StructuredTopicScore {
  const id = topic.prompt.topic_id;
  const readings = runs.map((run) => run.topics.get(id)!);
  const isCriteria = readsCriteria(topic.prompt);

  let level: number | null = null;
  const levels = readings.flatMap((reading) => (reading.parsed.level === null ? [] : [reading.parsed.level]));
  // Ruling R1: at least 2 runs gave a level, and they are a strict majority of the good runs.
  if (!isCriteria && levels.length >= 2 && levels.length * 2 > readings.length) level = median(levels);

  let criteria: CriteriaReading | null = null;
  let confirmed = false;
  if (isCriteria) {
    const counts = new Map<CriteriaReading, number>();
    for (const reading of readings) {
      const value = reading.parsed.criteria ?? 'unclear';
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    criteria = 'unclear';
    for (const [value, count] of counts) if (count * 2 > readings.length) criteria = value;
    if (criteria === 'not_met') {
      const unanimous = readings.every((reading) => reading.parsed.criteria === 'not_met');
      // R3: only a quote that can confirm a fail (whole words, 3 words or 15 characters, not filler).
      const quoted = readings.some((reading) => reading.evidence.some((item) => !item.outside_topic && item.confirms));
      confirmed = unanimous && quoted;
      if (!confirmed) criteria = 'unclear';
    }
  }

  // Quotes: every good run's validated quotes, the topic's own turns first, distinct, at most five.
  const seen = new Set<string>();
  const evidence: StructuredEvidence[] = [];
  const all = readings.flatMap((reading) => reading.evidence);
  for (const item of [...all.filter((e) => !e.outside_topic), ...all.filter((e) => e.outside_topic)]) {
    const key = `${item.turn_index}:${normalizeForQuote(item.quote)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    evidence.push(item);
    if (evidence.length >= R1_STRUCTURED_EVIDENCE_MAX) break;
  }

  // The rationale of the run closest to the result.
  const distance = (reading: (typeof readings)[number]): number => {
    if (isCriteria) return reading.parsed.criteria === criteria ? 0 : 1;
    if (level === null) return reading.parsed.level === null ? 0 : 1;
    return reading.parsed.level === null ? 10 : Math.abs(reading.parsed.level - level);
  };
  const closest = [...readings].sort((a, b) => distance(a) - distance(b))[0];

  const nonNull = readings.map((reading) => reading.parsed.level !== null);
  const agree = isCriteria
    ? readings.every((reading) => reading.parsed.criteria === readings[0]?.parsed.criteria)
    : nonNull.every((value) => value === nonNull[0]) && (levels.length === 0 || Math.max(...levels) - Math.min(...levels) <= 1);

  return {
    topic_id: id,
    level,
    criteria,
    confirmed,
    evidence,
    rationale: closest?.parsed.rationale ?? '',
    runs: readings.map((reading) => ({ level: reading.parsed.level, criteria: reading.parsed.criteria })),
    agree,
    asked_model: true,
    window_trimmed: trimmed,
  };
}
