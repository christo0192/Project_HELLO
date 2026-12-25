/**
 * The structured bot's script in the editor: ids, new topics, keeping the scorecard in step, the words
 * for kinds, depths and signals, and the plain sentence for every draft and publish issue.
 *
 * The API stays authoritative (it re-checks and re-syncs on every save, design 2.3.1); this mirror only
 * keeps what is on screen true between saves. `syncScorecard` follows the API's
 * `lib/r1/structured/scorecard.ts` rule for rule.
 */
import type {
  LexyBotSettings,
  LexyIssue,
  LexyScorecard,
  LexyScript,
  LexySection,
  LexyTopic,
  ScorecardCriteria,
  ScorecardItem,
  ScriptBlock,
  TopicDepth,
  TopicKind,
} from '../../lib/lexy-bots';
import { publicSlotSentence, SAFETY_STOP_SENTENCE } from '../../lib/lexy-bots';

// ---------------------------------------------------------------------------------------------
// Ids (design 2.3.3)
// ---------------------------------------------------------------------------------------------

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** `t_` or `s_` plus 10 characters of `[a-z0-9]` from `crypto.getRandomValues`, stable across edits. */
export function newStructuredId(prefix: 't_' | 's_'): string {
  const bytes = new Uint8Array(16);
  let out: string = prefix;
  while (out.length < prefix.length + 10) {
    globalThis.crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (out.length >= prefix.length + 10) break;
      if (byte < 252) out += ID_ALPHABET[byte % 36];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------

export const KIND_LABEL: Record<TopicKind, string> = {
  competency: 'Competency',
  criteria: 'Yes/no criteria',
  open_ended: 'Open-ended',
};

export const KIND_HELP: Record<TopicKind, string> = {
  competency: 'Rate how strong the candidate is in one skill or area.',
  criteria: 'A condition the candidate must meet. What happens when it is not met is set on the Scorecard tab.',
  open_ended: 'A free answer. Rated only if you say what you are looking for.',
};

export const DEPTH_LABEL: Record<TopicDepth, string> = {
  minimal: 'Light',
  probing: 'Probing',
  deep_dive: 'Deep',
};

/**
 * What each follow-up level does, said under the control for the selected level only: what Lexy does
 * and how many follow-ups to expect, never a time (the level alone bounds a topic, at any minute).
 */
export const DEPTH_HELP: Record<TopicDepth, string> = {
  minimal: 'Follows up only when an answer is vague or misses something. 0 to 1 follow-ups.',
  probing: 'Always goes one level deeper, and asks again if something is still missing. 1 to 2 follow-ups.',
  deep_dive: 'Keeps digging, each question building on the last answer. 2 to 4 follow-ups.',
};

/** The same for a Yes/no criteria topic: Lexy asks again only while the answer is not a clear yes or no. */
export const CRITERIA_DEPTH_HELP: Record<TopicDepth, string> = {
  minimal: 'Asks once more if the answer is not a clear yes or no.',
  probing: 'Asks up to twice more if the answer is not a clear yes or no.',
  deep_dive: 'Asks up to twice more if the answer is not a clear yes or no.',
};

/** The one help line under a topic's follow-up control. */
export function depthHelp(kind: TopicKind, depth: TopicDepth): string {
  return kind === 'criteria' ? CRITERIA_DEPTH_HELP[depth] : DEPTH_HELP[depth];
}

export const SIGNALS = [
  { key: 'strong_no', label: 'Strong no' },
  { key: 'no', label: 'No' },
  { key: 'mixed', label: 'Mixed' },
  { key: 'yes', label: 'Yes' },
  { key: 'strong_yes', label: 'Strong yes' },
] as const;
export type SignalKey = (typeof SIGNALS)[number]['key'];

export const BLOCK_LABEL: Record<ScriptBlock, string> = {
  intro: 'Introduction',
  qualify: 'Must-have checks',
  core: 'Main interview',
  wrapup: 'Closing',
};

// ---------------------------------------------------------------------------------------------
// New topics and sections
// ---------------------------------------------------------------------------------------------

/** A blank topic for `block`. Warm-ups and closing topics are open-ended and Light (2.3.2). */
export function blankTopic(block: ScriptBlock, kind: TopicKind): LexyTopic {
  const fixed = block === 'intro' || block === 'wrapup';
  return {
    id: newStructuredId('t_'),
    kind: fixed ? 'open_ended' : kind,
    title: '',
    requirements: '',
    pass_rule: '',
    question: { mode: 'typed', text: '', from_sha: null },
    personalise: false,
    depth: 'minimal',
    levels: null,
  };
}

export function blankSection(n: number): LexySection {
  return { id: newStructuredId('s_'), title: `Section ${n}`, goal: '', topics: [] };
}

export function countTopics(script: LexyScript): number {
  return script.intro.topics.length
    + script.qualifications.topics.length
    + script.core.sections.reduce((sum, section) => sum + section.topics.length, 0)
    + script.wrapup.topics.length;
}

export interface PlacedTopic {
  topic: LexyTopic;
  block: ScriptBlock;
  section: LexySection | null;
}

export function placedTopics(script: LexyScript): PlacedTopic[] {
  return [
    ...script.intro.topics.map((topic) => ({ topic, block: 'intro' as const, section: null })),
    ...script.qualifications.topics.map((topic) => ({ topic, block: 'qualify' as const, section: null })),
    ...script.core.sections.flatMap((section) => section.topics.map((topic) => ({ topic, block: 'core' as const, section }))),
    ...script.wrapup.topics.map((topic) => ({ topic, block: 'wrapup' as const, section: null })),
  ];
}

/** A topic's name for a sentence: its title, or "Topic N" of its list when it has none yet. */
export function topicName(topic: LexyTopic, index: number): string {
  return topic.title.trim() || `Topic ${index + 1}`;
}

// ---------------------------------------------------------------------------------------------
// Scorecard in step with the script (mirror of the API's syncScorecard, 2.3.1)
// ---------------------------------------------------------------------------------------------

export interface RateableTopic {
  topic_id: string;
  role: 'item' | 'criteria';
  kind: TopicKind;
  title: string;
  section_id: string;
  section_title: string;
}

/** Main-interview topics a scorecard can rate: Competency, Open-ended with requirements, Yes/no criteria. */
export function rateableTopics(script: LexyScript): RateableTopic[] {
  const out: RateableTopic[] = [];
  for (const section of script.core.sections) {
    for (const topic of section.topics) {
      const base = { topic_id: topic.id, kind: topic.kind, title: topic.title, section_id: section.id, section_title: section.title };
      if (topic.kind === 'criteria') out.push({ ...base, role: 'criteria' });
      else if (topic.kind === 'competency' || topic.requirements.trim() !== '') out.push({ ...base, role: 'item' });
    }
  }
  return out;
}

/** `count` equal weights summing to 10000 bps; the first `10000 mod count` get one more. */
export function equalWeightsBps(count: number): number[] {
  if (count <= 0) return [];
  const base = Math.floor(10000 / count);
  const extra = 10000 - base * count;
  return Array.from({ length: count }, (_, index) => base + (index < extra ? 1 : 0));
}

/** The topic ids counted as rated (a criteria topic by its `criteria.rated`, any other by `items.rated`). */
export function ratedIds(scorecard: LexyScorecard): Set<string> {
  const criteria = new Map(scorecard.criteria.map((entry) => [entry.topic_id, entry]));
  const rated = new Set<string>();
  for (const item of scorecard.items) if (!criteria.has(item.topic_id) && item.rated) rated.add(item.topic_id);
  for (const entry of scorecard.criteria) if (entry.rated) rated.add(entry.topic_id);
  return rated;
}

function withEqualWeights(scorecard: LexyScorecard): LexyScorecard {
  const rated = ratedIds(scorecard);
  const ratedItems = scorecard.items.filter((item) => rated.has(item.topic_id));
  const weights = equalWeightsBps(ratedItems.length);
  const byId = new Map(ratedItems.map((item, index) => [item.topic_id, weights[index] as number]));
  return { ...scorecard, items: scorecard.items.map((item) => ({ ...item, weight_bps: byId.get(item.topic_id) ?? 0 })) };
}

export function syncScorecard(script: LexyScript, scorecard: LexyScorecard): LexyScorecard {
  const oldItems = new Map(scorecard.items.map((item) => [item.topic_id, item]));
  const oldCriteria = new Map(scorecard.criteria.map((entry) => [entry.topic_id, entry]));
  const criteria: ScorecardCriteria[] = [];
  const items: ScorecardItem[] = [];
  for (const topic of rateableTopics(script)) {
    const previous = oldItems.get(topic.topic_id);
    if (topic.role === 'criteria') {
      const entry = oldCriteria.get(topic.topic_id) ?? { topic_id: topic.topic_id, when_not_met: 'at_most_borderline' as const, rated: false };
      criteria.push({ ...entry });
      items.push({ topic_id: topic.topic_id, rated: entry.rated, weight_bps: previous?.weight_bps ?? 0 });
    } else {
      items.push(previous ? { ...previous } : { topic_id: topic.topic_id, rated: true, weight_bps: 0 });
    }
  }
  const synced: LexyScorecard = { ...scorecard, items, criteria };
  return synced.weights_mode === 'equal' ? withEqualWeights(synced) : synced;
}

/** Equal weights over the rated items, recomputed (used when the TA switches back to equal). */
export function equaliseScorecard(scorecard: LexyScorecard): LexyScorecard {
  return withEqualWeights(scorecard);
}

/**
 * The scorecard once a topic's kind changed (`script` holds the new kind): the topic's entries are
 * dropped, so it gets exactly what a newly added topic of that kind gets (rated or not, a weight of 0
 * with custom weights, the Yes/no criteria default), and equal weights re-balance as for an added topic.
 */
export function scorecardForKindChange(script: LexyScript, scorecard: LexyScorecard, topicId: string): LexyScorecard {
  return syncScorecard(script, {
    ...scorecard,
    items: scorecard.items.filter((item) => item.topic_id !== topicId),
    criteria: scorecard.criteria.filter((entry) => entry.topic_id !== topicId),
  });
}

function topicScoring(scorecard: LexyScorecard, topicId: string): string {
  return stableJson({
    item: scorecard.items.find((item) => item.topic_id === topicId) ?? null,
    criteria: scorecard.criteria.find((entry) => entry.topic_id === topicId) ?? null,
  });
}

/** What a kind change does to the topic's own scoring, in one plain line; null when it stays the same. */
export function kindChangeScoringLine(before: LexyScorecard, after: LexyScorecard, topicId: string): string | null {
  if (topicScoring(before, topicId) === topicScoring(after, topicId)) return null;
  const item = after.items.find((entry) => entry.topic_id === topicId);
  if (!item) return 'Its scoring is reset: it will not be rated until you say what you are looking for.';
  if (after.criteria.some((entry) => entry.topic_id === topicId)) {
    return 'Its scoring is reset to the default for a Yes/no criteria topic: If not met, at most Borderline.';
  }
  return 'Its scoring is reset to the default: it will be rated on five levels and counted in the score.';
}

// ---------------------------------------------------------------------------------------------
// Issues: words, where they are, and which field they belong to
// ---------------------------------------------------------------------------------------------

/** The old API's length codes: its 30-minute maximum still holds until the interview engine is updated. */
const OLD_LIMIT_SENTENCE = "The estimated length is over this bot's 30-minute limit. Until the interview engine is updated, Lexy closes at 30 minutes.";

const ISSUE_WORDS: Record<string, string> = {
  role_name_required: 'Add the role name Lexy says (Settings).',
  intro_text_required: 'Write the introduction: 20 to 600 characters.',
  core_empty: 'Add at least one section to the main interview.',
  section_empty: 'Add at least one topic to this section.',
  section_title_required: 'Give this section a name.',
  title_required: 'Give this topic a name.',
  question_required: 'Write the question, up to 400 characters.',
  question_not_generated: 'Write the question, or press "Write question".',
  text_unsafe: 'Lexy cannot say this as written. Take out links, e-mail addresses, phone numbers, curly brackets and long runs of capital letters.',
  text_ill_formed: 'This text has a character Lexy cannot read. Type it again.',
  requirements_required: 'Say what you are looking for: 10 to 1,500 characters.',
  intro_kind: 'A warm-up question is open-ended, with Light follow-ups and no pass rule.',
  wrapup_kind: 'A closing question is open-ended, with Light follow-ups and no pass rule.',
  qualification_kind: 'A must-have check is Yes/no criteria or Open-ended.',
  qualification_depth: 'A must-have check uses Light or Probing follow-ups.',
  pass_rule_misplaced: 'Only must-have checks have a pass rule.',
  scorecard_weights_total: 'The weights of rated topics must add up to exactly 100%, and each must be above 0.',
  scorecard_thresholds: 'Borderline must be at least 5 below Select.',
  scorecard_nothing_rated: 'Rate at least one topic, or give a Yes/no criteria topic an effect when it is not met.',
  scorecard_out_of_sync: 'The scorecard does not match the questions yet. Wait for the save, then try again.',
  scorecard_unknown_topic: 'The scorecard names a topic that no longer exists. Wait for the save, then try again.',
  too_many_topics: 'A bot can have at most 30 topics.',
  duplicate_id: 'Two items share an id. Reload the page.',
  shape_invalid: 'Part of this bot could not be read. Reload the page.',
  unknown_key: 'Part of this bot could not be read. Reload the page.',
  // Warnings
  check_cannot_fail: 'This check has no pass rule, so it can never fail. Lexy only makes sure she gets an answer.',
  question_stale: 'This question was written before the role details or the topic last changed. Write it again if it no longer fits.',
  levels_stale: 'The rating levels were written before the topic last changed.',
  estimate_over_safety_stop: SAFETY_STOP_SENTENCE,
  public_slot_too_short: publicSlotSentence(null, null),
  // The API before the maximum length was retired: true while the interview engine still stops at 30.
  estimate_over_limit: OLD_LIMIT_SENTENCE,
  max_minutes_over_limit: OLD_LIMIT_SENTENCE,
  no_select_possible: 'This bot can give Borderline or Reject but never Select. Rate at least one Competency or Open-ended topic to allow Select.',
  jd_lines_dropped: 'Some job description sentences will never be read out: they have figures, dates, pay words or text Lexy cannot say.',
};

/**
 * An issue's sentence. A code this page does not know reads as a change to make when it is an error,
 * and only as something to check when it is a warning (a warning never blocks publishing).
 */
export function issueWords(code: string, kind: 'error' | 'warning' = 'error'): string {
  return ISSUE_WORDS[code] ?? (kind === 'warning' ? 'One more thing to check before going live.' : 'Something here needs a change before publishing.');
}

/** An issue's sentence, with the two numbers of a public slot warning when the API sent them. */
export function issueSentence(issue: LexyIssue, kind: 'error' | 'warning' = 'error'): string {
  if (issue.code === 'public_slot_too_short' && issue.estimate_minutes !== undefined && issue.slot_minutes !== undefined) {
    return publicSlotSentence(issue.estimate_minutes, issue.slot_minutes);
  }
  return issueWords(issue.code, kind);
}

/**
 * An issue as one line of a list: "where: sentence". Issues about the whole bot (its length) are on the
 * Questions tab with no place more exact, so they read as the sentence alone. Both lists use this.
 */
export function issueLine(issue: LexyIssue, script: LexyScript, kind: 'error' | 'warning'): string {
  const where = issueTarget(issue, script).where;
  const sentence = issueSentence(issue, kind);
  return where === 'Questions' ? sentence : `${where}: ${sentence}`;
}

export type EditorTab = 'questions' | 'scorecard' | 'settings' | 'jobs' | 'changes';

export interface IssueTarget {
  tab: EditorTab;
  /** The DOM id of the field, or of the nearest control, that the issue belongs to. */
  fieldId: string;
  /** Where it is, in words ("Main interview, Section 2, Topic 1"). */
  where: string;
  /** Collapsed parts to open first: `block:<b>`, `section:<id>`, `topic:<id>`. */
  open: string[];
}

export const fieldIds = {
  introText: 'lexy-intro-text',
  closingNote: 'lexy-closing-note',
  addSection: 'lexy-core-add-section',
  topic: (topicId: string, field: string) => `lexy-topic-${topicId}-${field}`,
  section: (sectionId: string, field: string) => `lexy-section-${sectionId}-${field}`,
  setting: (field: keyof LexyBotSettings) => `lexy-setting-${field}`,
  scorecardWeights: 'lexy-scorecard-weights',
  scorecardBorderline: 'lexy-scorecard-borderline',
  scorecardRated: 'lexy-scorecard-rated',
};

/** The id of the "Estimated length" read-out at the top of the Questions tab. */
export const LENGTH_FIELD_ID = 'lexy-estimated-length';
/** Issues about the bot's length; with the path `script` they point at the read-out. */
const LENGTH_CODES: ReadonlySet<string> = new Set(['estimate_over_safety_stop', 'public_slot_too_short', 'estimate_over_limit', 'max_minutes_over_limit']);

/** Field names a topic's issue path ends in, mapped to the editor's field. */
const TOPIC_FIELD: Record<string, string> = {
  title: 'title',
  question: 'question',
  'question.text': 'question',
  requirements: 'requirements',
  pass_rule: 'pass_rule',
  kind: 'kind',
  depth: 'depth',
  levels: 'levels',
};

/** Where an issue's `path` points, in the editor. */
export function issueTarget(issue: LexyIssue, script: LexyScript): IssueTarget {
  const path = issue.path;
  // The bot's length (the estimate; `max_minutes` is retired and never shown): the read-out on Questions.
  if (path === 'spoken.max_minutes' || (path === 'script' && LENGTH_CODES.has(issue.code))) {
    return { tab: 'questions', fieldId: LENGTH_FIELD_ID, where: 'Questions', open: [] };
  }
  if (path.startsWith('spoken.')) {
    const field = path.slice('spoken.'.length).replace(/\[.*$/, '') as keyof LexyBotSettings;
    const known = ['role_name', 'job_description', 'candidate_facts'].includes(field);
    const names: Record<string, string> = {
      role_name: 'Role name Lexy says', job_description: 'Job description', candidate_facts: 'Facts Lexy may share',
    };
    return {
      tab: 'settings',
      fieldId: fieldIds.setting(known ? field : 'role_name'),
      where: `Settings, ${names[field] ?? 'Role name Lexy says'}`,
      open: [],
    };
  }
  if (path.startsWith('scorecard')) {
    const fieldId = path.includes('borderline_min') || path.includes('select_min')
      ? fieldIds.scorecardBorderline
      : issue.code === 'scorecard_weights_total' ? fieldIds.scorecardWeights : fieldIds.scorecardRated;
    return { tab: 'scorecard', fieldId, where: 'Scorecard', open: [] };
  }
  if (path === 'script.intro.intro_text') {
    return { tab: 'questions', fieldId: fieldIds.introText, where: 'Introduction', open: ['block:intro'] };
  }
  if (path === 'script.wrapup.closing_note') {
    return { tab: 'questions', fieldId: fieldIds.closingNote, where: 'Closing', open: ['block:wrapup'] };
  }
  if (path === 'script.core.sections' || path === 'script.core') {
    return { tab: 'questions', fieldId: fieldIds.addSection, where: 'Main interview', open: ['block:core'] };
  }
  const section = /^script\.core\.sections\[(\d+)\](?:\.(.*))?$/.exec(path);
  if (section) {
    const s = script.core.sections[Number(section[1])];
    const rest = section[2] ?? '';
    if (s) {
      const sectionWhere = `Main interview, ${s.title.trim() || `Section ${Number(section[1]) + 1}`}`;
      const topicMatch = /^topics\[(\d+)\](?:\.(.*))?$/.exec(rest);
      if (topicMatch) {
        const t = s.topics[Number(topicMatch[1])];
        if (t) {
          const field = TOPIC_FIELD[topicMatch[2] ?? ''] ?? 'title';
          return {
            tab: 'questions',
            fieldId: fieldIds.topic(t.id, field),
            where: `${sectionWhere}, ${topicName(t, Number(topicMatch[1]))}`,
            open: ['block:core', `section:${s.id}`, `topic:${t.id}`],
          };
        }
      }
      const field = rest === 'title' ? 'title' : rest === 'goal' ? 'goal' : 'add-topic';
      return { tab: 'questions', fieldId: fieldIds.section(s.id, field), where: sectionWhere, open: ['block:core', `section:${s.id}`] };
    }
    return { tab: 'questions', fieldId: fieldIds.addSection, where: 'Main interview', open: ['block:core'] };
  }
  const listed = /^script\.(intro|qualifications|wrapup)\.topics\[(\d+)\](?:\.(.*))?$/.exec(path);
  if (listed) {
    const key = listed[1] as 'intro' | 'qualifications' | 'wrapup';
    const block: ScriptBlock = key === 'qualifications' ? 'qualify' : key;
    const list = key === 'intro' ? script.intro.topics : key === 'qualifications' ? script.qualifications.topics : script.wrapup.topics;
    const t = list[Number(listed[2])];
    if (t) {
      const field = TOPIC_FIELD[listed[3] ?? ''] ?? 'title';
      return {
        tab: 'questions',
        fieldId: fieldIds.topic(t.id, field),
        where: `${BLOCK_LABEL[block]}, ${topicName(t, Number(listed[2]))}`,
        open: [`block:${block}`, `topic:${t.id}`],
      };
    }
  }
  return { tab: 'questions', fieldId: fieldIds.introText, where: 'Questions', open: [] };
}

/** A topic's fields in the order the card shows them. */
const TOPIC_FIELD_ORDER = ['title', 'kind', 'requirements', 'question', 'pass_rule', 'depth', 'levels'];

function topicFieldRank(rest: string | undefined): number {
  const field = TOPIC_FIELD[rest ?? ''] ?? (rest ? 'title' : '');
  const at = TOPIC_FIELD_ORDER.indexOf(field);
  return at < 0 ? 0 : at;
}

/** Where a tab's issues fall in page order (Questions, then Scorecard, then Settings). */
export function tabRank(tab: EditorTab): number {
  return tab === 'scorecard' ? 5 : tab === 'settings' ? 6 : tab === 'questions' ? 0 : 7;
}

/**
 * An issue's place in page order, to compare as a list of numbers: the length read-out, Introduction,
 * Must-have checks, Main interview (by section, then topic, then field), Closing, then Scorecard and
 * Settings. The validator's own order is not the page's.
 */
export function issueOrder(issue: LexyIssue): number[] {
  const path = issue.path;
  if (path === 'spoken.max_minutes' || (path === 'script' && LENGTH_CODES.has(issue.code))) return [0];
  if (path.startsWith('scorecard')) return [5];
  if (path.startsWith('spoken.')) return [6];
  if (path === 'script.intro.intro_text') return [1, 0];
  let m = /^script\.intro\.topics\[(\d+)\](?:\.(.*))?$/.exec(path);
  if (m) return [1, 1, Number(m[1]), topicFieldRank(m[2])];
  m = /^script\.qualifications\.topics\[(\d+)\](?:\.(.*))?$/.exec(path);
  if (m) return [2, Number(m[1]), topicFieldRank(m[2])];
  if (path === 'script.core' || path === 'script.core.sections') return [3, -1];
  m = /^script\.core\.sections\[(\d+)\](?:\.(.*))?$/.exec(path);
  if (m) {
    const rest = m[2] ?? '';
    const t = /^topics\[(\d+)\](?:\.(.*))?$/.exec(rest);
    if (t) return [3, Number(m[1]), 2, Number(t[1]), topicFieldRank(t[2])];
    return [3, Number(m[1]), rest === 'title' || rest === '' ? 0 : rest === 'goal' ? 1 : 3];
  }
  m = /^script\.wrapup\.topics\[(\d+)\](?:\.(.*))?$/.exec(path);
  if (m) return [4, 0, Number(m[1]), topicFieldRank(m[2])];
  if (path === 'script.wrapup.closing_note') return [4, 1];
  return [7];
}

/** Compare two page-order keys. */
export function compareOrder(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

/** The topic id an issue belongs to, or null (for badges such as "Out of date"). */
export function issueTopicId(issue: LexyIssue, script: LexyScript): string | null {
  const target = issueTarget(issue, script);
  const hit = /^lexy-topic-(t_[a-z0-9]{10})-/.exec(target.fieldId);
  return hit ? hit[1] : null;
}

/** JSON with object keys sorted, so two equal values always print the same. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The draft's content as a published version holds it: script, scorecard and the spoken settings. The
 * retired `max_minutes` is left out: it is always 30 now, and an older version's value is no change
 * anybody can see or make.
 */
export function draftContent(draft: { script: unknown; scorecard: unknown; settings: LexyBotSettings }): string {
  const { role_name, job_description, candidate_facts } = draft.settings;
  return stableJson({ script: draft.script, scorecard: draft.scorecard, spoken: { role_name, job_description, candidate_facts } });
}
