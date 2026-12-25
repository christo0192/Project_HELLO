/**
 * Structured Lexy bots: the script contract, the draft rules and the publish rules
 * (design v3, sections 2.3, 2.3.1 to 2.3.4, 2.4 and 3.4).
 *
 * Pure: no I/O, no model, no switch. The worker's parser (`r1_structured_script.py`, S5) mirrors
 * the schema; the builder routes (S4) call `validateDraft` on every save and `validateForPublish`
 * before `r1_bot_publish`.
 */
import { z } from 'zod';
import { buildAnswerLines } from './answer-lines.js';
import { CANONICAL_MAX_DEPTH, isWellFormedText, levelsSourceSha, questionSourceSha, type SpokenSettings } from './canonical.js';
import { estimateMinutes, estimateOverSafetyStop, estimateScript } from './estimate.js';
import {
  ScorecardV1, defaultScorecard, scorecardPublishIssues, scorecardSyncIssues, type ScorecardV1Value,
} from './scorecard.js';
import { hasInstructionEcho, textUnsafe } from './speech-guard.js';

// ---------------------------------------------------------------------------------------------
// Schemas (2.3)
// ---------------------------------------------------------------------------------------------

export const TOPIC_ID = /^t_[a-z0-9]{10}$/;
export const SECTION_ID = /^s_[a-z0-9]{10}$/;
export const Depth = z.enum(['minimal', 'probing', 'deep_dive']);
export const TopicKind = z.enum(['competency', 'criteria', 'open_ended']);
const Sha = z.string().regex(/^[a-f0-9]{64}$/);

export const Levels = z.object({
  strong_no: z.string().min(1).max(300),
  no: z.string().min(1).max(300),
  mixed: z.string().min(1).max(300),
  yes: z.string().min(1).max(300),
  strong_yes: z.string().min(1).max(300),
  from_sha: Sha,
}).strict();

export const Question = z.object({
  mode: z.enum(['typed', 'generated']),
  text: z.string().max(400),
  from_sha: Sha.nullable(),
}).strict();

export const Topic = z.object({
  id: z.string().regex(TOPIC_ID),
  kind: TopicKind,
  title: z.string().max(80),
  requirements: z.string().max(1500),
  pass_rule: z.string().max(300),
  question: Question,
  personalise: z.boolean(),
  depth: Depth,
  levels: Levels.nullable(),
}).strict();

export const Section = z.object({
  id: z.string().regex(SECTION_ID),
  title: z.string().max(80),
  goal: z.string().max(600),
  topics: z.array(Topic).max(8),
}).strict();

export const ScriptV1 = z.object({
  schema: z.literal(1),
  intro: z.object({ intro_text: z.string().max(600), small_talk: z.boolean(), topics: z.array(Topic).max(3) }).strict(),
  qualifications: z.object({ topics: z.array(Topic).max(5) }).strict(),
  core: z.object({ sections: z.array(Section).max(8) }).strict(),
  wrapup: z.object({
    topics: z.array(Topic).max(3),
    answer_candidate_questions: z.boolean(),
    closing_note: z.string().max(400),
  }).strict(),
}).strict();

/**
 * `max_minutes` is RETIRED IN PLACE (no time pressure, 2026-12-25): it stays in the bot's column, in
 * every version's `spoken` and in the worker context, always 30, and no code paces, validates or shows
 * it. The API writes `R1_STRUCTURED_RETIRED_MINUTES` on every save and publish and ignores what a client
 * sends. The estimate (`estimate.ts`) is the only length; `R1_STRUCTURED_SAFETY_STOP_MINUTES` (60) is the
 * fixed safety stop, not a bot limit. MIN / MAX are only the bounds versions were stored with (the
 * database's `r1_bot_publish` still accepts 10..30), read so a stored version parses.
 */
export const R1_STRUCTURED_RETIRED_MINUTES = 30;
export const R1_STRUCTURED_MIN_MINUTES = 10;
export const R1_STRUCTURED_MAX_MINUTES = 30;
export const R1_STRUCTURED_DEFAULT_MINUTES = R1_STRUCTURED_RETIRED_MINUTES;
export { R1_STRUCTURED_SAFETY_STOP_MINUTES } from './estimate.js';
/** Total topics across all four blocks (2.3.1). */
export const MAX_TOPICS = 30;

/** The spoken settings of a version (`r1_bot_versions.spoken`); `max_minutes` retired (always 30 from now on). */
export const SpokenV1 = z.object({
  max_minutes: z.number().int().min(R1_STRUCTURED_MIN_MINUTES).max(R1_STRUCTURED_MAX_MINUTES),
  role_name: z.string().max(120),
  job_description: z.string().max(6000),
  candidate_facts: z.string().max(2000),
}).strict();

// The column bounds (10..60): publish reads with these, so an older row's value is never a shape error.
const SpokenStored = SpokenV1.extend({ max_minutes: z.number().int().min(R1_STRUCTURED_MIN_MINUTES).max(60) }).strict();

export type ScriptV1Value = z.infer<typeof ScriptV1>;
export type TopicValue = z.infer<typeof Topic>;
export type SectionValue = z.infer<typeof Section>;
export type LevelsValue = z.infer<typeof Levels>;
export type QuestionValue = z.infer<typeof Question>;
export type TopicDepth = z.infer<typeof Depth>;
export type TopicKindValue = z.infer<typeof TopicKind>;
export type SpokenV1Value = z.infer<typeof SpokenV1>;
export type ScriptBlock = 'intro' | 'qualify' | 'core' | 'wrapup';

// ---------------------------------------------------------------------------------------------
// Ids (2.3.3) and the starter script (2.3.4)
// ---------------------------------------------------------------------------------------------

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** `prefix` plus 10 characters of `[a-z0-9]` from `crypto.getRandomValues`. */
export function newStructuredId(prefix: 't_' | 's_'): string {
  const bytes = new Uint8Array(16);
  const length = prefix.length + 10;
  let out: string = prefix;
  while (out.length < length) {
    globalThis.crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (out.length >= length) break;
      // 252 = 7 * 36: rejecting 252..255 keeps every character equally likely.
      if (byte < 252) out += ID_ALPHABET[byte % 36];
    }
  }
  return out;
}

export const STARTER_SECTION_TITLE = 'Section 1';
export const STARTER_CLOSING_TITLE = 'Your questions';
export const STARTER_CLOSING_QUESTION = 'What would you like to ask me about the role or the team?';

/**
 * The prefilled introduction (1.1). Braces are refused at publish, so the role name is written in
 * when known ("Sales role" loses its trailing "role" first, P4); without one the text says "this
 * role" and the TA edits it. The promise of time for the candidate's own questions is made only
 * when `questionsAtEnd` (the closing has a topic or answers the candidate's questions, P4).
 */
export function starterIntroText(roleName = '', opts: { questionsAtEnd?: boolean } = {}): string {
  const role = roleName.trim().replace(/\s+/g, ' ').replace(/(?:^|\s+)role$/i, '').trim();
  const about = role === '' ? 'this role' : `the ${role} role`;
  const ask = 'I\'ll ask about your background and experience';
  return opts.questionsAtEnd === false
    ? `I'll be talking with you today about ${about}. ${ask}.`
    : `I'll be talking with you today about ${about}. ${ask}, and you'll have time for your own questions at the end.`;
}

function blankTopic(id: string, kind: TopicKindValue, title: string, depth: TopicDepth, question = ''): TopicValue {
  return {
    id,
    kind,
    title,
    requirements: '',
    pass_rule: '',
    question: { mode: 'typed', text: question, from_sha: null },
    personalise: false,
    depth,
    levels: null,
  };
}

/**
 * The starter script (2.3.4): prefilled intro text, small talk on, no warm-ups; no must-have
 * checks; "Section 1" with one empty Competency topic at depth Light; closing "Your questions"
 * with its question, answering on, empty closing note.
 */
export function starterScript(opts: { roleName?: string; newId?: (prefix: 't_' | 's_') => string } = {}): ScriptV1Value {
  const newId = opts.newId ?? newStructuredId;
  return {
    schema: 1,
    // The starter closing has the "Your questions" topic and answers questions, so the promise holds.
    intro: { intro_text: starterIntroText(opts.roleName, { questionsAtEnd: true }), small_talk: true, topics: [] },
    qualifications: { topics: [] },
    core: {
      sections: [{ id: newId('s_'), title: STARTER_SECTION_TITLE, goal: '', topics: [blankTopic(newId('t_'), 'competency', '', 'minimal')] }],
    },
    wrapup: {
      topics: [blankTopic(newId('t_'), 'open_ended', STARTER_CLOSING_TITLE, 'minimal', STARTER_CLOSING_QUESTION)],
      answer_candidate_questions: true,
      closing_note: '',
    },
  };
}

/** A new bot's draft: the starter script and its default scorecard (6.2.3). */
export function starterDraft(opts: { roleName?: string; newId?: (prefix: 't_' | 's_') => string } = {}): {
  script: ScriptV1Value;
  scorecard: ScorecardV1Value;
} {
  const script = starterScript(opts);
  return { script, scorecard: defaultScorecard(script) };
}

// ---------------------------------------------------------------------------------------------
// Walking the script
// ---------------------------------------------------------------------------------------------

export interface PlacedTopic {
  topic: TopicValue;
  block: ScriptBlock;
  /** The JSON path of the topic, e.g. `script.core.sections[0].topics[1]`. */
  path: string;
  /** The main-interview section, or null outside it. */
  section: SectionValue | null;
}

/** Every topic in script order: warm-ups, must-have checks, main interview, closing topics. */
export function scriptTopics(script: ScriptV1Value): PlacedTopic[] {
  const out: PlacedTopic[] = [];
  script.intro.topics.forEach((topic, i) => out.push({ topic, block: 'intro', path: `script.intro.topics[${i}]`, section: null }));
  script.qualifications.topics.forEach((topic, i) => out.push({ topic, block: 'qualify', path: `script.qualifications.topics[${i}]`, section: null }));
  script.core.sections.forEach((section, s) => section.topics.forEach((topic, i) => out.push({
    topic, block: 'core', path: `script.core.sections[${s}].topics[${i}]`, section,
  })));
  script.wrapup.topics.forEach((topic, i) => out.push({ topic, block: 'wrapup', path: `script.wrapup.topics[${i}]`, section: null }));
  return out;
}

// ---------------------------------------------------------------------------------------------
// Draft rules (2.3.1) and publish rules (2.3.2)
// ---------------------------------------------------------------------------------------------

export interface ScriptIssue {
  path: string;
  code: string;
}

export interface ValidationReport {
  errors: ScriptIssue[];
  warnings: ScriptIssue[];
}

function zodIssues(prefix: string, error: z.ZodError): ScriptIssue[] {
  return error.issues.map((issue) => ({
    path: [prefix, ...issue.path.map((part) => (typeof part === 'number' ? `[${part}]` : String(part)))]
      .join('.')
      .replace(/\.\[/g, '['),
    code: issue.code === 'unrecognized_keys' ? 'unknown_key' : 'shape_invalid',
  }));
}

/** The draft rules that need parsed values: unique ids, at most 30 topics, scorecard ids exist. */
function draftRuleIssues(script: ScriptV1Value, scorecard: ScorecardV1Value | null): ScriptIssue[] {
  const issues: ScriptIssue[] = [];
  const seen = new Set<string>();
  script.core.sections.forEach((section, s) => {
    if (seen.has(section.id)) issues.push({ path: `script.core.sections[${s}].id`, code: 'duplicate_id' });
    seen.add(section.id);
  });
  const topics = scriptTopics(script);
  for (const placed of topics) {
    if (seen.has(placed.topic.id)) issues.push({ path: `${placed.path}.id`, code: 'duplicate_id' });
    seen.add(placed.topic.id);
  }
  if (topics.length > MAX_TOPICS) issues.push({ path: 'script', code: 'too_many_topics' });
  if (scorecard) {
    const topicIds = new Set(topics.map((placed) => placed.topic.id));
    scorecard.items.forEach((item, i) => {
      if (!topicIds.has(item.topic_id)) issues.push({ path: `scorecard.items[${i}].topic_id`, code: 'scorecard_unknown_topic' });
    });
    scorecard.criteria.forEach((entry, i) => {
      if (!topicIds.has(entry.topic_id)) issues.push({ path: `scorecard.criteria[${i}].topic_id`, code: 'scorecard_unknown_topic' });
    });
  }
  return issues;
}

/** Paths of strings with a lone surrogate (P3), in any text field or key. Depth-bounded. */
function illFormedIssues(value: unknown, path: string, out: ScriptIssue[], depth = 0): void {
  if (depth > CANONICAL_MAX_DEPTH) return;
  if (typeof value === 'string') {
    if (!isWellFormedText(value)) out.push({ path, code: 'text_ill_formed' });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => illFormedIssues(item, `${path}[${index}]`, out, depth + 1));
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (!isWellFormedText(key)) out.push({ path: `${path}.<key>`, code: 'text_ill_formed' });
      illFormedIssues(item, `${path}.${key}`, out, depth + 1);
    }
  }
}

export type DraftResult =
  | { ok: true; script: ScriptV1Value; scorecard: ScorecardV1Value | null; errors: [] }
  | { ok: false; errors: ScriptIssue[] };

/**
 * The draft rules (2.3.1), run on every save: shapes parse (unknown keys refused), ids unique
 * across the script, at most 30 topics, every scorecard topic id exists in the script. Pass
 * `scorecard: undefined` to check the script alone.
 */
export function validateDraft(script: unknown, scorecard?: unknown): DraftResult {
  const errors: ScriptIssue[] = [];
  const parsedScript = ScriptV1.safeParse(script);
  if (!parsedScript.success) errors.push(...zodIssues('script', parsedScript.error));
  let parsedScorecard: ScorecardV1Value | null = null;
  if (scorecard !== undefined) {
    const result = ScorecardV1.safeParse(scorecard);
    if (result.success) parsedScorecard = result.data;
    else errors.push(...zodIssues('scorecard', result.error));
  }
  if (!parsedScript.success || errors.length > 0) return { ok: false, errors };
  const ruleIssues = draftRuleIssues(parsedScript.data, parsedScorecard);
  illFormedIssues(parsedScript.data, 'script', ruleIssues);
  if (ruleIssues.length > 0) return { ok: false, errors: ruleIssues };
  return { ok: true, script: parsedScript.data, scorecard: parsedScorecard, errors: [] };
}

/** What the publish rules need to know beyond the draft (from the API). */
export interface PublishContext {
  /** The bot is attached to a job (a live attachment). */
  attached_to_job?: boolean;
  /** Public booking is on (the Meet booking setting). */
  public_booking_on?: boolean;
  /** The public booking slot length in minutes (default 45). */
  public_slot_minutes?: number | null;
}

/**
 * The public-slot rule (rulings R2.3): an attached bot, public booking on, and an estimate (whole
 * minutes, rounded up) longer than the slot. Only ever a warning (`public_slot_too_short`).
 */
export function longerThanSlot(estimateMinutesValue: number, context: PublishContext): boolean {
  return context.attached_to_job === true
    && context.public_booking_on === true
    && typeof context.public_slot_minutes === 'number'
    && estimateMinutesValue > context.public_slot_minutes;
}

export interface PublishInput {
  script: unknown;
  scorecard: unknown;
  spoken: unknown;
  context?: PublishContext;
}

export const INTRO_TEXT_MIN = 20;
export const INTRO_TEXT_MAX = 600;
export const QUESTION_MAX = 400;
export const REQUIREMENTS_MIN = 10;
export const REQUIREMENTS_MAX = 1500;

/**
 * The publish rules (2.3.2): `{errors, warnings}` of `{path, code}`. Errors block publishing;
 * warnings do not. Nothing about length is an error (rulings R2.3): `estimate_over_safety_stop` and
 * `public_slot_too_short` are warnings at path `script`. Shape and draft-rule failures are reported as errors too (`shape_invalid`,
 * `unknown_key`, `duplicate_id`, `too_many_topics`, `scorecard_unknown_topic`), and then the
 * content rules are skipped.
 */
export function validateForPublish(input: PublishInput): ValidationReport {
  const errors: ScriptIssue[] = [];
  const warnings: ScriptIssue[] = [];
  const context = input.context ?? {};

  // Spoken settings, read with the column bounds. `max_minutes` is retired: never checked against
  // anything (the API writes 30), so it has no code of its own.
  const spokenResult = SpokenStored.safeParse(input.spoken);
  let spoken: SpokenSettings | null = null;
  if (spokenResult.success) {
    const illFormed: ScriptIssue[] = [];
    illFormedIssues(spokenResult.data, 'spoken', illFormed);
    if (illFormed.length > 0) errors.push(...illFormed);
    else spoken = spokenResult.data;
  } else {
    errors.push(...zodIssues('spoken', spokenResult.error));
  }

  const draft = validateDraft(input.script, input.scorecard === undefined ? null : input.scorecard);
  if (!draft.ok) {
    errors.push(...draft.errors);
    return { errors, warnings };
  }
  const script = draft.script;
  const scorecard = draft.scorecard as ScorecardV1Value;

  // Spoken settings.
  if (spoken) {
    if (spoken.role_name.trim() === '') errors.push({ path: 'spoken.role_name', code: 'role_name_required' });
    else if (textUnsafe(spoken.role_name) !== null) errors.push({ path: 'spoken.role_name', code: 'text_unsafe' });
    spoken.candidate_facts.split(/\r\n|\r|\n/).forEach((line, i) => {
      if (line.trim() !== '' && textUnsafe(line, { facts: true }) !== null) {
        errors.push({ path: `spoken.candidate_facts[${i}]`, code: 'text_unsafe' });
      }
    });
  }

  // Introduction.
  const introText = script.intro.intro_text.trim();
  if (introText.length < INTRO_TEXT_MIN || introText.length > INTRO_TEXT_MAX) {
    errors.push({ path: 'script.intro.intro_text', code: 'intro_text_required' });
  } else if (textUnsafe(introText) !== null) {
    errors.push({ path: 'script.intro.intro_text', code: 'text_unsafe' });
  }

  // Main interview sections.
  if (script.core.sections.length === 0) errors.push({ path: 'script.core.sections', code: 'core_empty' });
  script.core.sections.forEach((section, s) => {
    const path = `script.core.sections[${s}]`;
    if (section.topics.length === 0) errors.push({ path: `${path}.topics`, code: 'section_empty' });
    if (section.title.trim() === '') errors.push({ path: `${path}.title`, code: 'section_title_required' });
    else if (textUnsafe(section.title) !== null) errors.push({ path: `${path}.title`, code: 'text_unsafe' });
  });

  // Topics.
  const roleName = spoken?.role_name ?? '';
  const jobDescription = spoken?.job_description ?? '';
  for (const { topic, block, path, section } of scriptTopics(script)) {
    if (topic.title.trim() === '') errors.push({ path: `${path}.title`, code: 'title_required' });
    // P1, and G7.5: a title is spoken in S-REWORD-FALLBACK, so it also passes the instruction-echo rule.
    else if (textUnsafe(topic.title) !== null || hasInstructionEcho(topic.title)) {
      errors.push({ path: `${path}.title`, code: 'text_unsafe' });
    }

    const questionText = topic.question.text.trim();
    if (questionText === '') {
      errors.push({
        path: `${path}.question.text`,
        code: topic.question.mode === 'generated' ? 'question_not_generated' : 'question_required',
      });
    } else if (questionText.length > QUESTION_MAX) {
      errors.push({ path: `${path}.question.text`, code: 'question_required' });
    } else if (textUnsafe(questionText) !== null) {
      errors.push({ path: `${path}.question.text`, code: 'text_unsafe' });
    }

    const hasPassRule = topic.pass_rule.trim() !== '';
    if (block === 'intro' || block === 'wrapup') {
      if (topic.kind !== 'open_ended' || topic.depth !== 'minimal' || hasPassRule) {
        errors.push({ path, code: block === 'intro' ? 'intro_kind' : 'wrapup_kind' });
      }
      if (hasPassRule) errors.push({ path: `${path}.pass_rule`, code: 'pass_rule_misplaced' });
    } else if (block === 'qualify') {
      if (topic.kind === 'competency') errors.push({ path: `${path}.kind`, code: 'qualification_kind' });
      if (topic.depth === 'deep_dive') errors.push({ path: `${path}.depth`, code: 'qualification_depth' });
      if (!hasPassRule) warnings.push({ path: `${path}.pass_rule`, code: 'check_cannot_fail' });
    } else {
      if (hasPassRule) errors.push({ path: `${path}.pass_rule`, code: 'pass_rule_misplaced' });
      if (topic.kind === 'competency' || topic.kind === 'criteria') {
        const length = topic.requirements.trim().length;
        if (length < REQUIREMENTS_MIN || length > REQUIREMENTS_MAX) {
          errors.push({ path: `${path}.requirements`, code: 'requirements_required' });
        }
      }
    }

    const sectionGoal = section?.goal ?? '';
    if (topic.question.mode === 'generated' && questionText !== '') {
      const current = questionSourceSha({
        title: topic.title,
        kind: topic.kind,
        requirements: topic.requirements,
        section_goal: sectionGoal,
        role_name: roleName,
        job_description: jobDescription,
      });
      if (topic.question.from_sha !== current) warnings.push({ path: `${path}.question`, code: 'question_stale' });
    }
    if (topic.levels !== null) {
      const current = levelsSourceSha({ requirements: topic.requirements, section_goal: sectionGoal });
      if (topic.levels.from_sha !== current) warnings.push({ path: `${path}.levels`, code: 'levels_stale' });
    }
  }

  // Closing.
  const closingNote = script.wrapup.closing_note.trim();
  if (closingNote !== '' && textUnsafe(closingNote) !== null) {
    errors.push({ path: 'script.wrapup.closing_note', code: 'text_unsafe' });
  }

  // Scorecard: it must match the script (P2), then its own rules.
  errors.push(...scorecardSyncIssues(script, scorecard));
  const scorecardIssues = scorecardPublishIssues(scorecard);
  errors.push(...scorecardIssues.errors);
  warnings.push(...scorecardIssues.warnings);

  // Length (no time pressure, rulings R2.3): the estimate is never a refusal. Over 60 minutes, a warning
  // that Lexy closes at 60; attached to a job while public booking is on, a warning when the estimate is
  // longer than the public slot (an interview can run into the next slot).
  const totalSeconds = estimateScript(script).total_seconds;
  if (estimateOverSafetyStop(totalSeconds)) warnings.push({ path: 'script', code: 'estimate_over_safety_stop' });
  if (longerThanSlot(estimateMinutes(totalSeconds), context)) warnings.push({ path: 'script', code: 'public_slot_too_short' });

  // The job description.
  if (spoken) {
    if (spoken.job_description.trim() !== '') {
      const lines = buildAnswerLines({ candidate_facts: '', job_description: spoken.job_description });
      if (lines.dropped_jd.length > 0) warnings.push({ path: 'spoken.job_description', code: 'jd_lines_dropped' });
    }
  }

  return { errors, warnings };
}
