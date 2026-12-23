/**
 * Structured Lexy bots: the `structured` block of the R1 review answer (design v3, sections 1.3, 6.6;
 * m11). `lib/r1/review.ts` reads the round's pin, the pinned version, the bot and the deciding
 * assessment, and calls `projectStructuredReview` with what it read; this module is pure.
 *
 * WHAT IT SHOWS (1.3): the verdict (its word; the number only when there is one) and the reason texts
 * the scorecard produced (`applyScorecard`'s own text, never rebuilt), the coverage, the warnings; the
 * must-have checks (passed / not met / not clear, live and after the call, evidence); the main
 * interview topics by section (signal and its word, weight, one-line reason, quotes that seek the
 * recording, status, follow-ups used); the skipped topics; the cut-short state; the after-call audit
 * flags of Lexy's turns (G7.6); the bot name, its version and its scorecard version.
 *
 * WHO SEES WHAT (m11). `staff`: everything above plus each topic's requirements, pass rule, level
 * texts, weight and the section goals. `shared` (a shared viewer, lib/shared-viewer-routes.ts): topic
 * titles, signals, reasons and quotes, never requirements, pass rules, level texts, weights or goals.
 * With the candidate's words hidden (a withdrawn consent), every rationale and quote is dropped, as the
 * role-play review drops them. While an appeal withholds scores, nothing of the result is shown.
 */

import {
  STRUCTURED_SIGNAL_WORDS,
  levelTexts,
  type StructuredSignal,
} from './prompt.js';
import { levelsSourceSha } from './canonical.js';
import { ScriptV1, type ScriptV1Value, type TopicValue } from './script.js';

export type StructuredReviewAudience = 'staff' | 'shared';

/** The verdict words HR reads everywhere (Select / Borderline / Reject). */
export const STRUCTURED_VERDICT_WORDS = Object.freeze({ advance: 'Select', hold: 'Borderline', reject: 'Reject' } as const);
/** The review page's words for a must-have reading. */
export const STRUCTURED_CHECK_WORDS = Object.freeze({ passed: 'Passed', not_met: 'Not met', not_clear: 'Not clear' } as const);
/** What the page says above the audit flags (G7.6). */
export const STRUCTURED_AUDIT_NOTE = 'Lexy may have said something about pay, dates or terms';
/** Ruling N2: what a shared viewer and the Ashby card read instead of a reason that repeats hidden texts. */
export const STRUCTURED_HIDDEN_RATIONALE_TEXT = 'The reason for this rating is shown to the hiring team only.';
/** Ruling N2: this many words in a row of a hidden text make a reason a restatement. */
export const HIDDEN_RUN_WORDS = 6;

function foldWords(text: string): string[] {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
}

/** The TA's texts a shared viewer never sees (m11): requirements, the pass rule, the level texts. */
export function hiddenTextsOf(topic: TopicValue): string[] {
  const out = [topic.requirements, topic.pass_rule];
  if (topic.levels) out.push(topic.levels.strong_no, topic.levels.no, topic.levels.mixed, topic.levels.yes, topic.levels.strong_yes);
  return out.filter((text) => text.trim() !== '');
}

/** Ruling N2: true when `rationale` contains a run of `HIDDEN_RUN_WORDS` or more words of one of `hidden`. */
export function restatesHiddenText(rationale: string, hidden: readonly string[]): boolean {
  const words = foldWords(rationale);
  if (words.length < HIDDEN_RUN_WORDS) return false;
  const runs = new Set<string>();
  for (const text of hidden) {
    const hiddenWords = foldWords(text);
    for (let i = 0; i + HIDDEN_RUN_WORDS <= hiddenWords.length; i += 1) runs.add(hiddenWords.slice(i, i + HIDDEN_RUN_WORDS).join(' '));
  }
  if (runs.size === 0) return false;
  for (let i = 0; i + HIDDEN_RUN_WORDS <= words.length; i += 1) {
    if (runs.has(words.slice(i, i + HIDDEN_RUN_WORDS).join(' '))) return true;
  }
  return false;
}

/** 1.3: a cut-short interview. */
export const STRUCTURED_CUT_SHORT_WORDS = 'Cut short: not enough of the interview to rate';

export interface StructuredReviewEvidence {
  turn_index: number;
  quote: string;
  /** A candidate turn of the same block, outside the topic's own turns (m14). */
  outside_topic: boolean;
}

export interface StructuredReviewTopic {
  topic_id: string;
  title: string;
  kind: string | null;
  block: 'qualify' | 'core';
  section_id: string | null;
  section_title: string | null;
  /** The worker's ledger status (`covered`, `partial`, `declined`, `unanswered`, `skipped_time`, ...). */
  status: string | null;
  rated: boolean;
  /** The median level 1..5 (halves are normal), or null. */
  level: number | null;
  signal: StructuredSignal | null;
  signal_word: string | null;
  /** Yes/no topics and checks: `met`, `not_met` (only confirmed), `unclear`; null otherwise. */
  criteria: string | null;
  confirmed: boolean;
  /** Must-have checks: the after-call reading in words' keys (`passed`, `not_met`, `not_clear`). */
  result: 'passed' | 'not_met' | 'not_clear' | null;
  /** The live gate reading (`pass`, `fail`, `unclear`), or null. */
  live_gate: string | null;
  rationale: string | null;
  evidence: StructuredReviewEvidence[];
  follow_ups: number | null;
  depth_planned: string | null;
  depth_used: string | null;
  flags: string[];
  /** Staff only. */
  weight_bps?: number | null;
  requirements?: string;
  pass_rule?: string;
  question?: string;
  levels?: Record<StructuredSignal, string>;
  /** Staff only: `topic` when the topic's own level texts were used, `general` otherwise. */
  levels_source?: 'topic' | 'general';
}

export interface StructuredReviewSection {
  section_id: string | null;
  title: string | null;
  /** Staff only. */
  goal?: string;
  topics: StructuredReviewTopic[];
}

export interface StructuredReviewBlock {
  bot: {
    id: string | null;
    name: string | null;
    /** The pinned version number, or null before the pin. */
    version: number | null;
    version_id: string | null;
    scorecard_sha: string | null;
  };
  role_name: string | null;
  /**
   * `pending`: no result yet; `withheld`: an appeal withholds it; `verdict`; `cut_short`: no verdict
   * (too little of the interview, 6.5 step 0); `not_scored`: a placeholder (no speech, scoring failed).
   */
  state: 'pending' | 'withheld' | 'verdict' | 'cut_short' | 'not_scored';
  outcome: string | null;
  recommendation: 'advance' | 'hold' | 'reject' | null;
  verdict_word: string | null;
  /** 0..100, or null (a structured verdict may have none: the word is shown). */
  overall: number | null;
  reasons: Array<{ code: string; text: string; topic_id?: string }>;
  coverage: { rated: number; scored: number; eligible: number; answered: number; pct: number | null } | null;
  /**
   * Closed words: `runs_disagree`, `integrity_incomplete` (staff only), `ledger_missing`,
   * `ledger_not_final`, `lexy_audit`.
   */
  warnings: string[];
  cut_short: boolean;
  must_haves: StructuredReviewTopic[];
  sections: StructuredReviewSection[];
  skipped: Array<{ topic_id: string; title: string; status: string }>;
  /** Lexy's turns the after-call audit flagged (never changes the verdict). */
  audit: Array<{ turn_index: number; flags: string[] }>;
  audit_note: string | null;
}

export interface StructuredReviewInput {
  readonly audience: StructuredReviewAudience;
  readonly bot: { readonly id: string | null; readonly name: string | null };
  /** The pinned version row (`r1_bot_versions`), or null before the pin. */
  readonly version: Record<string, unknown> | null;
  /** The deciding assessment row (columns and `raw`), or null. */
  readonly assessment: Record<string, unknown> | null;
  readonly scoresWithheld: boolean;
  /** The candidate's words are hidden (consent withdrawn): no rationale, no quote. */
  readonly hideWords: boolean;
  /** The role name before the pin (the bot's draft), when there is no version. */
  readonly fallbackRoleName?: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const SIGNALS: ReadonlySet<string> = new Set(Object.keys(STRUCTURED_SIGNAL_WORDS));
const SKIPPED: ReadonlySet<string> = new Set(['skipped_time', 'skipped_gate', 'not_reached']);

function verdictOf(value: unknown): 'advance' | 'hold' | 'reject' | null {
  return value === 'advance' || value === 'hold' || value === 'reject' ? value : null;
}

function evidenceOf(value: unknown): StructuredReviewEvidence[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isRecord(item)) return [];
    const turn = num(item.turn_index);
    const quote = str(item.quote);
    return turn !== null && Number.isSafeInteger(turn) && quote ? [{ turn_index: turn, quote, outside_topic: item.outside_topic === true }] : [];
  });
}

function stringList(value: unknown, max: number): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, max) : [];
}

function scriptOf(version: Record<string, unknown> | null): ScriptV1Value | null {
  if (!version) return null;
  const parsed = ScriptV1.safeParse(version.script);
  return parsed.success ? parsed.data : null;
}

/** The structured block of the review answer (see the header). Pure; never throws on odd input. */
export function projectStructuredReview(input: StructuredReviewInput): StructuredReviewBlock {
  const staff = input.audience === 'staff';
  const script = scriptOf(input.version);
  const spoken = isRecord(input.version?.spoken) ? input.version!.spoken as Record<string, unknown> : {};
  const block: StructuredReviewBlock = {
    bot: {
      id: input.bot.id,
      name: input.bot.name,
      version: num(input.version?.version),
      version_id: str(input.version?.id),
      scorecard_sha: str(input.version?.scorecard_sha),
    },
    role_name: str(spoken.role_name) ?? input.fallbackRoleName ?? null,
    state: 'pending',
    outcome: null,
    recommendation: null,
    verdict_word: null,
    overall: null,
    reasons: [],
    coverage: null,
    warnings: [],
    cut_short: false,
    must_haves: [],
    sections: [],
    skipped: [],
    audit: [],
    audit_note: null,
  };
  if (input.scoresWithheld) return { ...block, state: 'withheld' };
  const row = input.assessment;
  if (!row) return block;

  const raw = isRecord(row.raw) ? row.raw : {};
  const r1 = isRecord(raw.r1) ? raw.r1 : {};
  const structured = isRecord(r1.structured) ? r1.structured : {};
  // A secondary read that degraded (no bot, no version): what the assessment itself stored.
  if (block.bot.name === null) block.bot.name = str(structured.bot_name);
  if (block.bot.id === null) block.bot.id = str(structured.bot_id);
  if (block.bot.version === null) block.bot.version = num(structured.version);
  if (block.bot.version_id === null) block.bot.version_id = str(structured.bot_version_id);
  if (block.bot.scorecard_sha === null) block.bot.scorecard_sha = str(structured.scorecard_sha);
  if (block.role_name === null) block.role_name = str(structured.role_name);
  const outcome = str(r1.outcome);
  const recommendation = verdictOf(row.recommendation);
  const cutShort = outcome === 'too_little_interview';
  block.outcome = outcome;
  block.cut_short = cutShort;
  block.state = cutShort ? 'cut_short' : recommendation !== null ? 'verdict' : 'not_scored';
  block.recommendation = cutShort ? null : recommendation;
  block.verdict_word = block.recommendation ? STRUCTURED_VERDICT_WORDS[block.recommendation] : null;
  block.overall = cutShort ? null : num(row.overall_score);
  block.reasons = Array.isArray(structured.reasons)
    ? structured.reasons.flatMap((reason) => (isRecord(reason) && typeof reason.code === 'string' && typeof reason.text === 'string'
      ? [{ code: reason.code, text: reason.text, ...(typeof reason.topic_id === 'string' ? { topic_id: reason.topic_id } : {}) }]
      : [])).slice(0, 16)
    : [];
  if (cutShort && block.reasons.length === 0) block.reasons = [{ code: 'too_little_interview', text: STRUCTURED_CUT_SHORT_WORDS }];
  const coverage = isRecord(structured.coverage) ? structured.coverage : null;
  block.coverage = coverage ? {
    rated: num(coverage.rated) ?? 0,
    scored: num(coverage.scored) ?? 0,
    eligible: num(coverage.eligible) ?? 0,
    answered: num(coverage.answered) ?? 0,
    pct: num(coverage.pct),
  } : null;

  const agreement = isRecord(r1.agreement) ? r1.agreement : {};
  if (agreement.runs_agree === false) block.warnings.push('runs_disagree');
  // Integrity information is for staff only: a shared (view-only) viewer never receives it.
  if (staff && isRecord(r1.integrity_exclusion)) block.warnings.push('integrity_incomplete');
  const ledger = isRecord(structured.ledger) ? structured.ledger : null;
  if (ledger && ledger.present === false) block.warnings.push('ledger_missing');
  else if (ledger && ledger.final === false) block.warnings.push('ledger_not_final');

  // Lexy's turns the after-call audit flagged: turn index and closed flags only.
  block.audit = Array.isArray(structured.audit)
    ? structured.audit.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const turn = num(entry.turn_index);
      const flags = stringList(entry.flags, 8).filter((flag) => /^[a-z_]{1,32}$/.test(flag));
      return turn !== null && Number.isSafeInteger(turn) && flags.length > 0 ? [{ turn_index: turn, flags }] : [];
    }).slice(0, 200)
    : [];
  if (block.audit.length > 0) {
    block.warnings.push('lexy_audit');
    block.audit_note = STRUCTURED_AUDIT_NOTE;
  }

  // The topics: the stored results, in the pinned script's order and sections.
  const results = new Map<string, Record<string, unknown>>();
  for (const result of Array.isArray(row.metric_results) ? row.metric_results : []) {
    if (isRecord(result) && typeof result.metricKey === 'string') results.set(result.metricKey, result);
  }
  const topicOf = (
    id: string,
    blockName: 'qualify' | 'core',
    scriptTopic: TopicValue | null,
    section: { id: string | null; title: string | null; goal: string },
  ): StructuredReviewTopic => {
    const result = results.get(id) ?? {};
    const level = num(result.level);
    const signal = typeof result.signal === 'string' && SIGNALS.has(result.signal) ? (result.signal as StructuredSignal) : null;
    const criteria = str(result.criteria);
    const confirmed = result.confirmed === true;
    const topic: StructuredReviewTopic = {
      topic_id: id,
      title: scriptTopic?.title ?? str(result.name) ?? '',
      kind: scriptTopic?.kind ?? str(result.kind),
      block: blockName,
      section_id: section.id,
      section_title: section.title,
      status: str(result.status),
      rated: result.rated === true,
      level,
      signal,
      signal_word: signal ? STRUCTURED_SIGNAL_WORDS[signal] : null,
      criteria,
      confirmed,
      result: blockName === 'qualify'
        ? (criteria === 'met' ? 'passed' : criteria === 'not_met' && confirmed ? 'not_met' : 'not_clear')
        : null,
      live_gate: str(result.live_gate),
      rationale: input.hideWords ? null
        : !staff && str(result.rationale) !== null && (result.rationale_restates_hidden === true
          || (scriptTopic !== null && restatesHiddenText(String(result.rationale), hiddenTextsOf(scriptTopic))))
          ? STRUCTURED_HIDDEN_RATIONALE_TEXT
          : str(result.rationale),
      evidence: input.hideWords ? [] : evidenceOf(result.evidence),
      follow_ups: num(result.follow_ups),
      depth_planned: str(result.depth_planned),
      depth_used: str(result.depth_used),
      flags: stringList(result.flags, 12),
    };
    if (staff) {
      topic.weight_bps = num(result.weight_bps);
      if (scriptTopic) {
        const fresh = scriptTopic.levels !== null
          && scriptTopic.levels.from_sha === levelsSourceSha({ requirements: scriptTopic.requirements, section_goal: section.goal });
        topic.requirements = scriptTopic.requirements;
        topic.pass_rule = scriptTopic.pass_rule;
        topic.question = scriptTopic.question.text;
        topic.levels = { ...levelTexts(scriptTopic.levels, fresh) };
        topic.levels_source = fresh && scriptTopic.levels !== null ? 'topic' : 'general';
      }
    }
    return topic;
  };

  if (script) {
    block.must_haves = script.qualifications.topics.map((topic) => topicOf(topic.id, 'qualify', topic, { id: null, title: null, goal: '' }));
    block.sections = script.core.sections.map((section) => ({
      section_id: section.id,
      title: section.title,
      ...(staff ? { goal: section.goal } : {}),
      topics: section.topics.map((topic) => topicOf(topic.id, 'core', topic, { id: section.id, title: section.title, goal: section.goal })),
    }));
  } else {
    // No readable version: the stored results alone, grouped by the section they recorded.
    const bySection = new Map<string, StructuredReviewSection>();
    for (const [id, result] of results) {
      if (result.block === 'qualify') {
        block.must_haves.push(topicOf(id, 'qualify', null, { id: null, title: null, goal: '' }));
        continue;
      }
      const sectionId = str(result.section_id);
      const key = sectionId ?? '';
      if (!bySection.has(key)) bySection.set(key, { section_id: sectionId, title: str(result.section_title), topics: [] });
      bySection.get(key)!.topics.push(topicOf(id, 'core', null, { id: sectionId, title: str(result.section_title), goal: '' }));
    }
    block.sections = [...bySection.values()];
  }
  block.skipped = [...block.must_haves, ...block.sections.flatMap((section) => section.topics)]
    .filter((topic) => topic.status !== null && SKIPPED.has(topic.status))
    .map((topic) => ({ topic_id: topic.topic_id, title: topic.title, status: topic.status as string }));
  return block;
}
