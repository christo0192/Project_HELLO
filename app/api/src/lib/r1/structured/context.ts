/**
 * Structured Lexy bots: what the voice worker and the candidate's join page are told about a round
 * pinned (or tied) to a structured bot (design v3, sections 3.4, 3.5, 4 and 5.6).
 *
 * THE WORKER CONTEXT (`POST /api/internal/r1/context`, `routes/r1.ts`). A round pinned to a version
 * gets today's body plus `interview_mode: 'structured_v1'` and `structured` (schema
 * `R1StructuredContext` in the OpenAPI document), built here from the PINNED version only:
 *
 *   schema, bot_version_id, content_sha, max_minutes (RETIRED: always 30, whatever the version
 *   stored; the new worker ignores it, an older worker paces to it) and role_name; intro {intro_text, small_talk, topics}; qualifications [topics]; sections [{id, title,
 *   goal, topics}]; wrapup {topics, answer_candidate_questions, closing_note, answer_lines}.
 *   Each topic: id, kind, title, requirements, pass_rule, depth, question (the first ask, spoken as
 *   written), question_source (typed | generated | personalised) and estimate_seconds.
 *
 * What never crosses: rating levels, the scorecard, resume text or parsed resume fields, contact
 * details, the TA's ids, other candidates' data, and any job-description sentence that is not an
 * answer line (`buildAnswerLines`: facts lines, and job-description lines without figures, pay or
 * date words that pass `textUnsafe` and the speech guard). With `answer_candidate_questions` off the
 * worker gets no answer line at all.
 *
 * A topic marked "Fit it to each candidate's resume" gets its personalised text only from a `ready`
 * or `partial` preparation of the pinned version, and only when that text still passes the
 * generation validator and the structured speech guard (`questionProblem`); otherwise its base
 * question. Nothing waits for preparation: a failed preparation read leaves every base question.
 *
 * THE JOIN PAGE (`POST /api/r1/status`). A round with an explicit (tied) or pinned bot answers the
 * bot's role name as `role_title` and `structuredFormat(minutes)` as `format`. The minutes are the
 * ESTIMATE of the version the round is pinned or tied to, rounded up and capped at 60 (no time pressure,
 * rulings R2.6), read once per version and remembered (`readVersionFacts`); with no version yet, null:
 * the page then shows its text without a number.
 */
import { buildAnswerLines, type AnswerLine } from './answer-lines.js';
import { spokenMinutes, topicEstimateSeconds } from './estimate.js';
import { questionProblem } from './generate.js';
import {
  R1_STRUCTURED_RETIRED_MINUTES, ScriptV1, SpokenV1,
  type SpokenV1Value, type TopicValue,
} from './script.js';
import { readVersionFacts, type StructuredDb } from './store.js';

/** The worker's capability word (`r1_context.py` sends it in `capabilities`) and the interview mode. */
export const STRUCTURED_INTERVIEW_MODE = 'structured_v1' as const;

/** What the join page is told about a structured interview (design 3.5). */
export interface StructuredFormat {
  /** The estimate rounded up, 1..60; null when not known (the page shows its text without a number). */
  duration_minutes: number | null;
  camera_required: true;
  microphone_required: true;
  interviewer: 'ai';
  includes_role_play: false;
  interview_mode: typeof STRUCTURED_INTERVIEW_MODE;
}

/** `R1_STRUCTURED_FORMAT` for an interview of about `minutes` (the capped estimate), or null. */
export function structuredFormat(minutes: number | null): StructuredFormat {
  return {
    duration_minutes: minutes,
    camera_required: true,
    microphone_required: true,
    interviewer: 'ai',
    includes_role_play: false,
    interview_mode: STRUCTURED_INTERVIEW_MODE,
  };
}

export interface StructuredContextTopic {
  id: string;
  kind: TopicValue['kind'];
  title: string;
  requirements: string;
  pass_rule: string;
  depth: TopicValue['depth'];
  question: string;
  question_source: 'typed' | 'generated' | 'personalised';
  estimate_seconds: number;
}

export interface StructuredContext {
  schema: 1;
  bot_version_id: string;
  content_sha: string;
  max_minutes: number;
  role_name: string;
  intro: { intro_text: string; small_talk: boolean; topics: StructuredContextTopic[] };
  qualifications: StructuredContextTopic[];
  sections: Array<{ id: string; title: string; goal: string; topics: StructuredContextTopic[] }>;
  wrapup: {
    topics: StructuredContextTopic[];
    answer_candidate_questions: boolean;
    closing_note: string;
    answer_lines: AnswerLine[];
  };
}

/** The pinned version as read from `r1_bot_versions` (only these columns are selected). */
export interface PinnedVersionRow {
  id: string;
  content_sha: string;
  script: unknown;
  spoken: unknown;
}

const VERSION_CONTEXT_COLUMNS = 'id,content_sha,script,spoken';
const SHA = /^[a-f0-9]{64}$/;
/** Preparations whose questions the worker may get (0233 `chk_r1_round_preparations_status`). */
const USABLE_PREPARATIONS = ['ready', 'partial'];

/** The personalised questions of a preparation row, by topic id. Anything malformed is left out. */
export function preparedQuestions(questions: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(questions)) return out;
  for (const entry of questions) {
    if (entry === null || typeof entry !== 'object') continue;
    const { topic_id: topicId, text } = entry as { topic_id?: unknown; text?: unknown };
    if (typeof topicId === 'string' && typeof text === 'string' && !out.has(topicId)) out.set(topicId, text);
  }
  return out;
}

function contextTopic(topic: TopicValue, prepared: ReadonlyMap<string, string>): StructuredContextTopic {
  let question = topic.question.text.trim();
  let source: StructuredContextTopic['question_source'] = topic.question.mode;
  const personal = topic.personalise ? prepared.get(topic.id) : undefined;
  if (personal !== undefined) {
    const text = personal.replace(/\s+/g, ' ').trim();
    // Checked again at context time (design 4): the generation validator, which ends with the
    // structured speech guard in question mode. A text that fails keeps the base question.
    if (questionProblem(text, topic.requirements) === null) {
      question = text;
      source = 'personalised';
    }
  }
  return {
    id: topic.id,
    kind: topic.kind,
    title: topic.title,
    requirements: topic.requirements,
    pass_rule: topic.pass_rule,
    depth: topic.depth,
    question,
    question_source: source,
    estimate_seconds: topicEstimateSeconds(topic.kind, topic.depth),
  };
}

export type BuildContextResult = { ok: true; structured: StructuredContext } | { ok: false; reason: 'version_invalid' };

/**
 * The `structured` block of a pinned version, with the personalised questions of its preparation
 * (an empty map for none). Pure. `version_invalid` when the stored version does not parse as a
 * release 1 version (it never runs as the mock call: the route refuses).
 */
export function buildStructuredContext(version: PinnedVersionRow, prepared: ReadonlyMap<string, string>): BuildContextResult {
  const script = ScriptV1.safeParse(version.script);
  const spoken = SpokenV1.safeParse(version.spoken);
  if (!script.success || !spoken.success || typeof version.id !== 'string' || !SHA.test(String(version.content_sha))) {
    return { ok: false, reason: 'version_invalid' };
  }
  const s = script.data;
  const settings: SpokenV1Value = spoken.data;
  const topics = (list: TopicValue[]) => list.map((topic) => contextTopic(topic, prepared));
  const answerLines = s.wrapup.answer_candidate_questions
    ? buildAnswerLines({ candidate_facts: settings.candidate_facts, job_description: settings.job_description }).lines
    : [];
  return {
    ok: true,
    structured: {
      schema: 1,
      bot_version_id: version.id,
      content_sha: version.content_sha,
      // Retired in place (rulings R2.7): always 30, so an older worker on rollback runs today's engine at 30.
      max_minutes: R1_STRUCTURED_RETIRED_MINUTES,
      role_name: settings.role_name,
      intro: { intro_text: s.intro.intro_text, small_talk: s.intro.small_talk, topics: topics(s.intro.topics) },
      qualifications: topics(s.qualifications.topics),
      sections: s.core.sections.map((section) => ({
        id: section.id, title: section.title, goal: section.goal, topics: topics(section.topics),
      })),
      wrapup: {
        topics: topics(s.wrapup.topics),
        answer_candidate_questions: s.wrapup.answer_candidate_questions,
        closing_note: s.wrapup.closing_note,
        answer_lines: answerLines,
      },
    },
  };
}

export type ReadContextResult =
  | { ok: true; structured: StructuredContext; prepared: 'none' | 'used' | 'unreadable' }
  | { ok: false; reason: 'version_unreadable' | 'version_missing' | 'version_invalid' };

/**
 * Read the pinned version and its preparation for this round, then build the block. A failed or
 * missing version read is an error (the route answers 503 or refuses); a failed preparation read is
 * not (every topic keeps its base question).
 */
export async function readStructuredContext(db: StructuredDb, roundId: string, versionId: string): Promise<ReadContextResult> {
  let versionRead: { data: unknown; error: unknown };
  let preparationRead: { data: unknown; error: unknown } | null;
  try {
    [versionRead, preparationRead] = await Promise.all([
      db.from('r1_bot_versions').select(VERSION_CONTEXT_COLUMNS).eq('id', versionId).maybeSingle(),
      Promise.resolve(
        db.from('r1_round_preparations').select('status,questions')
          .eq('round_id', roundId).eq('bot_version_id', versionId).in('status', USABLE_PREPARATIONS).maybeSingle(),
      ).catch(() => null),
    ]);
  } catch {
    return { ok: false, reason: 'version_unreadable' };
  }
  if (versionRead.error) return { ok: false, reason: 'version_unreadable' };
  if (versionRead.data === null || typeof versionRead.data !== 'object') return { ok: false, reason: 'version_missing' };
  const usable = preparationRead !== null && !preparationRead.error;
  const row = usable && preparationRead!.data !== null && typeof preparationRead!.data === 'object'
    ? preparationRead!.data as { questions?: unknown }
    : null;
  const built = buildStructuredContext(versionRead.data as PinnedVersionRow, preparedQuestions(row?.questions));
  if (!built.ok) return { ok: false, reason: built.reason };
  return { ok: true, structured: built.structured, prepared: !usable ? 'unreadable' : row ? 'used' : 'none' };
}

/** The round columns the join page's structured answer needs. */
export interface StatusRound {
  r1_bot_id?: string | null;
  r1_bot_version_id?: string | null;
}

export type StructuredStatusResult =
  | { ok: true; value: { role_title: string | null; format: StructuredFormat } }
  | { ok: false };

function statusOf(roleName: unknown, totalSeconds: number | null): StructuredStatusResult {
  const role = typeof roleName === 'string' && roleName.trim() !== '' ? roleName.trim() : null;
  return { ok: true, value: { role_title: role, format: structuredFormat(totalSeconds === null ? null : spokenMinutes(totalSeconds)) } };
}

/**
 * The join page's role title and format for a round with a tied or pinned bot: the pinned version's
 * role name and estimate (rounded up, capped at 60); before the pin, the bot's latest version's (what
 * the pin will fix); while the bot has no version, its own role name and no number. A version's facts
 * are read once and remembered by version id (a version never changes), so a status call usually reads
 * no script. A version whose script cannot be read gives no number. `ok: false` when a read fails or
 * the version is missing (the route answers 503 rather than show the mock call's format for a
 * structured interview).
 */
export async function readStructuredStatus(db: StructuredDb, round: StatusRound): Promise<StructuredStatusResult> {
  try {
    let versionId = typeof round.r1_bot_version_id === 'string' && round.r1_bot_version_id !== '' ? round.r1_bot_version_id : null;
    if (versionId === null) {
      const botId = typeof round.r1_bot_id === 'string' && round.r1_bot_id !== '' ? round.r1_bot_id : null;
      if (botId === null) return { ok: false };
      const bot = await db.from('r1_bots').select('role_name,latest_version_id').eq('id', botId).maybeSingle();
      if (bot.error || bot.data === null || typeof bot.data !== 'object') return { ok: false };
      const row = bot.data as { role_name?: unknown; latest_version_id?: unknown };
      if (typeof row.latest_version_id !== 'string' || row.latest_version_id === '') return statusOf(row.role_name, null);
      versionId = row.latest_version_id;
    }
    const facts = (await readVersionFacts(db, [versionId])).get(versionId);
    if (!facts) return { ok: false };
    return statusOf(facts.role_name, facts.total_seconds);
  } catch {
    return { ok: false };
  }
}
