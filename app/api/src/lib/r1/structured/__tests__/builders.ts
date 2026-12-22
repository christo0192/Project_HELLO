/**
 * Plain-data builders for the structured-bot contract tests (design v3, sections 2.3, 2.4, 6.2, 6.5).
 * No product imports: these are the shapes the design writes down, typed locally, so the tests
 * describe the contract without depending on how the builder names its types.
 */

export type Depth = 'minimal' | 'probing' | 'deep_dive';
export type TopicKind = 'competency' | 'criteria' | 'open_ended';
export type Block = 'intro' | 'qualify' | 'core' | 'wrapup';
export type TopicStatus =
  | 'covered' | 'partial' | 'declined' | 'unanswered'
  | 'skipped_time' | 'skipped_gate' | 'not_reached' | 'ended_early';

export interface LevelsJson {
  strong_no: string; no: string; mixed: string; yes: string; strong_yes: string; from_sha: string;
}
export interface QuestionJson { mode: 'typed' | 'generated'; text: string; from_sha: string | null }
export interface TopicJson {
  id: string; kind: TopicKind; title: string; requirements: string; pass_rule: string;
  question: QuestionJson; personalise: boolean; depth: Depth; levels: LevelsJson | null;
}
export interface SectionJson { id: string; title: string; goal: string; topics: TopicJson[] }
export interface ScriptJson {
  schema: 1;
  intro: { intro_text: string; small_talk: boolean; topics: TopicJson[] };
  qualifications: { topics: TopicJson[] };
  core: { sections: SectionJson[] };
  wrapup: { topics: TopicJson[]; answer_candidate_questions: boolean; closing_note: string };
}
export interface ScorecardItemJson { topic_id: string; rated: boolean; weight_bps: number }
export interface ScorecardCriteriaJson {
  topic_id: string; when_not_met: 'reject' | 'at_most_borderline' | 'no_effect'; rated: boolean;
}
export interface ScorecardJson {
  schema: 1;
  weights_mode: 'equal' | 'custom';
  items: ScorecardItemJson[];
  criteria: ScorecardCriteriaJson[];
  select_min: number;
  borderline_min: number;
  select_needs_coverage_pct: number;
  strong_no_caps_at_borderline: boolean;
}
/** The spoken settings stored in a version (`r1_bot_versions.spoken`, section 2.2). */
export interface SpokenJson { max_minutes: number; role_name: string; job_description: string; candidate_facts: string }

export const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const ALNUM = /^[a-z0-9]+$/;
function padId(prefix: 't_' | 's_', name: string): string {
  if (!ALNUM.test(name) || name.length > 10) throw new Error(`bad test id name: ${name}`);
  return `${prefix}${(name + '0000000000').slice(0, 10)}`;
}
/** A topic id that matches `^t_[a-z0-9]{10}$`. */
export const tid = (name: string): string => padId('t_', name);
/** A section id that matches `^s_[a-z0-9]{10}$`. */
export const sid = (name: string): string => padId('s_', name);

export const hex64 = (ch: string): string => ch.repeat(64);

export function typed(text: string): QuestionJson {
  return { mode: 'typed', text, from_sha: null };
}

export function levelsJson(fromSha = hex64('d')): LevelsJson {
  return {
    strong_no: 'No relevant experience at all.',
    no: 'Some exposure but nothing hands-on.',
    mixed: 'Hands-on work with clear gaps.',
    yes: 'Solid hands-on work with sound reasons.',
    strong_yes: 'Led the work and explains the trade-offs well.',
    from_sha: fromSha,
  };
}

/** A complete, publish-valid topic of the given kind (typed question, no levels). */
export function topic(name: string, kind: TopicKind = 'competency', depth: Depth = 'probing', over: Partial<TopicJson> = {}): TopicJson {
  return {
    id: tid(name),
    kind,
    title: `Topic ${name}`,
    requirements: kind === 'open_ended' && depth === 'minimal' && over.requirements === undefined
      ? 'Explains what they want to learn in this role.'
      : 'Has built and run retrieval systems in production and can explain the design choices.',
    pass_rule: '',
    question: typed('Can you walk me through a recent project you led and the choices you made?'),
    personalise: false,
    depth,
    levels: null,
    ...over,
  };
}

/** A warm-up (intro) or closing (wrapup) topic: open-ended, Light, no pass rule. */
export function openMinimal(name: string, over: Partial<TopicJson> = {}): TopicJson {
  return topic(name, 'open_ended', 'minimal', { requirements: '', ...over });
}

export function section(name: string, topics: TopicJson[], over: Partial<SectionJson> = {}): SectionJson {
  return { id: sid(name), title: `Section ${name}`, goal: 'Learn how the candidate designs and runs systems.', topics, ...over };
}

export function emptyScript(over: { smallTalk?: boolean } = {}): ScriptJson {
  return {
    schema: 1,
    intro: { intro_text: '', small_talk: over.smallTalk ?? true, topics: [] },
    qualifications: { topics: [] },
    core: { sections: [] },
    wrapup: { topics: [], answer_candidate_questions: true, closing_note: '' },
  };
}

export const INTRO_TEXT =
  "I'll be talking with you today about the Applied AI Engineer role. I'll ask about your background and experience, and you'll have time for your own questions at the end.";

/**
 * The starter script of section 2.3.4: prefilled intro text, small talk on, no warm-ups, no
 * must-have checks, "Section 1" with one empty Competency topic at depth Light, closing topic
 * "Your questions" with its question, answering on, empty closing note.
 */
export function starterScript(): ScriptJson {
  return {
    schema: 1,
    intro: { intro_text: INTRO_TEXT, small_talk: true, topics: [] },
    qualifications: { topics: [] },
    core: {
      sections: [{
        id: sid('starter1'), title: 'Section 1', goal: '',
        topics: [{
          id: tid('starter1'), kind: 'competency', title: '', requirements: '', pass_rule: '',
          question: typed(''), personalise: false, depth: 'minimal', levels: null,
        }],
      }],
    },
    wrapup: {
      topics: [{
        id: tid('starter2'), kind: 'open_ended', title: 'Your questions', requirements: '', pass_rule: '',
        question: typed('What would you like to ask me about the role or the team?'),
        personalise: false, depth: 'minimal', levels: null,
      }],
      answer_candidate_questions: true,
      closing_note: '',
    },
  };
}

/** Ids of the baseline script's topics. */
export const B = {
  warm: tid('warm1'),
  check: tid('check1'),
  comp: tid('comp1'),
  open: tid('open1'),
  close: tid('close1'),
  section: sid('core1'),
} as const;

/**
 * A complete script that should publish with no error and no warning: one warm-up, one
 * must-have check with a pass rule, one main section (a Probing competency and a Light open-ended
 * topic with requirements), the "Your questions" closing topic and a short closing note.
 * Estimate (section 2.4): 60 + 60 (small talk) + 10 (one bridge) + 30 (closing) + 90 + 30 + 240 + 90 + 90 = 700 s.
 */
export function baselineScript(): ScriptJson {
  return {
    schema: 1,
    intro: {
      intro_text: INTRO_TEXT,
      small_talk: true,
      topics: [openMinimal('warm1', { title: 'Getting started', question: typed('What got you interested in this kind of work?') })],
    },
    qualifications: {
      topics: [topic('check1', 'criteria', 'minimal', {
        title: 'Right to work',
        requirements: 'The candidate can legally work in India without sponsorship.',
        pass_rule: 'Says they can work in India without sponsorship.',
        question: typed('Are you able to work in India without sponsorship?'),
      })],
    },
    core: {
      sections: [section('core1', [
        topic('comp1', 'competency', 'probing', { title: 'Retrieval systems' }),
        topic('open1', 'open_ended', 'minimal', {
          title: 'Working with others',
          requirements: 'Gives a concrete example of resolving a disagreement with a teammate.',
          question: typed('Tell me about a time you and a teammate disagreed on a design.'),
        }),
      ], { title: 'Technical depth' })],
    },
    wrapup: {
      topics: [openMinimal('close1', { title: 'Your questions', question: typed('What would you like to ask me about the role or the team?') })],
      answer_candidate_questions: true,
      closing_note: 'Thank you for your time today.',
    },
  };
}

/** The defaults of section 6.2.3 over the baseline script's two rated topics. */
export function baselineScorecard(): ScorecardJson {
  return {
    schema: 1,
    weights_mode: 'equal',
    items: [
      { topic_id: B.comp, rated: true, weight_bps: 5000 },
      { topic_id: B.open, rated: true, weight_bps: 5000 },
    ],
    criteria: [],
    select_min: 65,
    borderline_min: 45,
    select_needs_coverage_pct: 60,
    strong_no_caps_at_borderline: true,
  };
}

export function baselineSpoken(): SpokenJson {
  return {
    max_minutes: 30,
    role_name: 'Applied AI Engineer',
    job_description: 'You will build retrieval systems with the platform team.\nYou will work closely with product managers.',
    candidate_facts: 'The role is based in Bengaluru.\nThe team works from the office three days a week.',
  };
}

/** Every topic of a script in script order (intro, checks, sections in order, closing). */
export function allTopics(s: ScriptJson): TopicJson[] {
  return [
    ...s.intro.topics,
    ...s.qualifications.topics,
    ...s.core.sections.flatMap((x) => x.topics),
    ...s.wrapup.topics,
  ];
}

/** A tiny deterministic random source for the property sweeps (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
