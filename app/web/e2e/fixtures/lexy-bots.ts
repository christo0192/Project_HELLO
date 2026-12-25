/**
 * Structured Lexy interview bots (design v3, sections 2.3, 3.2, 6.2, 7) for the e2e router, in the shapes
 * of the API's `routes/r1-bots.ts` (`presentListItem`, `presentBot`) and of `src/lib/lexy-bots.ts`.
 *
 * DEFAULT: nothing is armed. `/api/me` carries no `lexy_bots`, so no page asks for a bot, and every
 * `/api/r1-bots…` row answers 404 `not_enabled`, as the API does with the builder switched off. Every
 * existing spec therefore sees today's pages. `armLexyBots(db)` turns the builder on for one page's
 * dataset only (lexy-bots.e2e.ts): `me.lexy_bots`, four bots, jobs with a live mapping, past interviews
 * for Calibrate, and two structured rows on the R1 interviews list.
 *
 *   invalid   "Inside sales: first draft", a draft with seven publish errors and one warning
 *   ready     "Customer success screen", a draft that passes every publish rule
 *   live      "Sales advisor screen", live as version 2 on one AI screening job, with the full script:
 *             a warm-up, two must-have checks, two sections of six topics (every kind and every depth,
 *             a requirement box on most, one question written by Hiku, one fitted to the resume), the
 *             closing, facts Lexy may share and a custom-weighted scorecard
 *   archived  "Old BDA screen", seen only with Show archived
 *
 * Writes change the state for the length of a test, so the editor autosaves, publishes, attaches and
 * reads back as it does against the API: saves are conditional on the revision, publishing runs the
 * publish rules (a subset of `validateForPublish`, the codes the editor words), and a version holds the
 * content it was published with. Every person, job and sentence is invented.
 */
import type { R1QueueRound } from '../../src/lib/r1-types';
import type { Dataset } from './data';
import { FROZEN_NOW_MS } from './env';

// The script and scorecard shapes (design 2.3), written out here rather than imported from
// `src/lib/lexy-bots.ts`: that module reads `import.meta.env` through the API client, which the e2e
// program (no `vite/client` types) cannot type-check.
type TopicKind = 'competency' | 'criteria' | 'open_ended';
type TopicDepth = 'minimal' | 'probing' | 'deep_dive';
interface LexyTopic {
  id: string;
  kind: TopicKind;
  title: string;
  requirements: string;
  pass_rule: string;
  question: { mode: 'typed' | 'generated'; text: string; from_sha: string | null };
  personalise: boolean;
  depth: TopicDepth;
  levels: { strong_no: string; no: string; mixed: string; yes: string; strong_yes: string; from_sha: string } | null;
}
interface LexySection {
  id: string;
  title: string;
  goal: string;
  topics: LexyTopic[];
}
export interface LexyScript {
  schema: 1;
  intro: { intro_text: string; small_talk: boolean; topics: LexyTopic[] };
  qualifications: { topics: LexyTopic[] };
  core: { sections: LexySection[] };
  wrapup: { topics: LexyTopic[]; answer_candidate_questions: boolean; closing_note: string };
}
interface LexyScorecard {
  schema: 1;
  weights_mode: 'equal' | 'custom';
  items: Array<{ topic_id: string; rated: boolean; weight_bps: number }>;
  criteria: Array<{ topic_id: string; when_not_met: 'reject' | 'at_most_borderline' | 'no_effect'; rated: boolean }>;
  select_min: number;
  borderline_min: number;
  select_needs_coverage_pct: number;
  strong_no_caps_at_borderline: boolean;
}
interface LexyBotSettings {
  name: string;
  role_name: string;
  max_minutes: number;
  job_description: string;
  candidate_facts: string;
}
interface LexyIssue {
  path: string;
  code: string;
}

interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  body: Record<string, unknown> | null;
}
interface MockResponse {
  status: number;
  json?: unknown;
}
type Handler = (req: MockRequest, db: Dataset) => MockResponse;

const ok = (json: unknown): MockResponse => ({ status: 200, json });
const created = (json: unknown): MockResponse => ({ status: 201, json });
const refuse = (status: number, error: string, extra: Record<string, unknown> = {}): MockResponse => ({ status, json: { error, ...extra } });
const iso = (minutesAgo: number) => new Date(FROZEN_NOW_MS - minutesAgo * 60_000).toISOString();
const clone = <T>(value: T): T => structuredClone(value);

export const LB_BOT_INVALID = '1b000000-0000-4000-8000-000000000001';
export const LB_BOT_READY = '1b000000-0000-4000-8000-000000000002';
export const LB_BOT_LIVE = '1b000000-0000-4000-8000-000000000003';
export const LB_BOT_ARCHIVED = '1b000000-0000-4000-8000-000000000004';

export const LB_NAME_INVALID = 'Inside sales: first draft';
export const LB_NAME_READY = 'Customer success screen';
export const LB_NAME_LIVE = 'Sales advisor screen';
export const LB_NAME_ARCHIVED = 'Old BDA screen';

/** The jobs with a live mapping (indexes into `db.ashby.jobs`, so Ashby Live Jobs' names apply). */
const JOB_INDEX = { enterprise: 8, midMarket: 9, sre: 5, android: 10 } as const;
export const LB_JOB_TITLES = {
  enterprise: 'Account Executive, Enterprise',
  midMarket: 'Account Executive, Mid-Market',
  sre: 'Site Reliability Engineer',
  android: 'Android Engineer',
} as const;

/** Interviews booked and not started for a job, as the Remove dialog counts them. */
export const LB_BOOKED = { booked: 3, job_tied: 2, send_tied: 1 } as const;

// ---------------------------------------------------------------------------------------------
// The estimate (design 2.4), written out here, not imported from the page's mirror
// ---------------------------------------------------------------------------------------------

const SECONDS: Record<TopicKind, Record<TopicDepth, number>> = {
  competency: { minimal: 90, probing: 240, deep_dive: 420 },
  criteria: { minimal: 30, probing: 60, deep_dive: 90 },
  open_ended: { minimal: 90, probing: 180, deep_dive: 300 },
};

function allTopics(script: LexyScript): LexyTopic[] {
  return [
    ...script.intro.topics,
    ...script.qualifications.topics,
    ...script.core.sections.flatMap((s) => s.topics),
    ...script.wrapup.topics,
  ];
}

export function lexyEstimateSeconds(script: LexyScript): number {
  return 60 + (script.intro.small_talk ? 60 : 0) + 10 * script.core.sections.length + 30
    + allTopics(script).reduce((sum, t) => sum + SECONDS[t.kind][t.depth], 0);
}

// ---------------------------------------------------------------------------------------------
// Source hashes: a question or rating levels written from inputs that have changed since are "out of date"
// ---------------------------------------------------------------------------------------------

/** A stand-in for the API's sha256 source hash: 64 hex characters, the same for the same inputs. */
function sourceHash(parts: string[]): string {
  let out = '';
  for (let round = 0; round < 8; round += 1) {
    let h = 0x811c9dc5 ^ round;
    for (const ch of `${round}|${parts.join('\u0001')}`) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out += h.toString(16).padStart(8, '0');
  }
  return out;
}

function questionSha(topic: LexyTopic, sectionGoal: string, roleName: string, jobDescription: string): string {
  return sourceHash(['q', topic.title, topic.kind, topic.requirements, sectionGoal, roleName, jobDescription]);
}

function levelsSha(requirements: string, sectionGoal: string): string {
  return sourceHash(['l', requirements, sectionGoal]);
}

// ---------------------------------------------------------------------------------------------
// Scripts and scorecards
// ---------------------------------------------------------------------------------------------

function topic(id: string, over: Partial<LexyTopic>): LexyTopic {
  return {
    id,
    kind: 'competency',
    title: '',
    requirements: '',
    pass_rule: '',
    question: { mode: 'typed', text: '', from_sha: null },
    personalise: false,
    depth: 'minimal',
    levels: null,
    ...over,
  };
}

const yourQuestions = (id: string): LexyTopic => topic(id, {
  kind: 'open_ended',
  title: 'Your questions',
  question: { mode: 'typed', text: 'What would you like to ask me about the role or the team?', from_sha: null },
});

/** Rateable main-interview topics in script order: Competency, Open-ended with requirements, Yes/no criteria. */
function rateable(script: LexyScript): LexyTopic[] {
  return script.core.sections.flatMap((s) => s.topics).filter((t) => t.kind !== 'open_ended' || t.requirements.trim() !== '');
}

/** The default scorecard (design 6.2.3): every rateable topic rated with equal weights, criteria not rated. */
function defaultScorecard(script: LexyScript): LexyScorecard {
  const items: LexyScorecard['items'] = [];
  const criteria: LexyScorecard['criteria'] = [];
  for (const t of rateable(script)) {
    if (t.kind === 'criteria') {
      criteria.push({ topic_id: t.id, when_not_met: 'at_most_borderline', rated: false });
      items.push({ topic_id: t.id, rated: false, weight_bps: 0 });
    } else {
      items.push({ topic_id: t.id, rated: true, weight_bps: 0 });
    }
  }
  const rated = items.filter((i) => i.rated);
  const base = rated.length ? Math.floor(10000 / rated.length) : 0;
  const extra = 10000 - base * rated.length;
  rated.forEach((item, index) => { item.weight_bps = base + (index < extra ? 1 : 0); });
  return {
    schema: 1,
    weights_mode: 'equal',
    items,
    criteria,
    select_min: 65,
    borderline_min: 45,
    select_needs_coverage_pct: 60,
    strong_no_caps_at_borderline: true,
  };
}

const LIVE_ROLE = 'Sales Program Advisor';
const LIVE_JD = [
  'The Sales Program Advisor speaks with working professionals who have asked about our interview preparation programmes.',
  'You will understand what each person wants from their next role, explain how the programme fits, and help them decide.',
  'You will work from our Bengaluru office with a team of twelve advisors and one team lead.',
].join(' ');
const LIVE_FACTS = [
  'The role is based in our Bengaluru office, five days a week.',
  'The shift is 11 am to 8 pm, Monday to Saturday, with one weekday off.',
  'New advisors spend their first two weeks in paid classroom training.',
  'The hiring steps are this interview, a role-play with a team lead, and a final talk with the sales head.',
].join('\n');

const S1_GOAL = 'Find out how much real, target-carrying sales work the candidate has done and how they run a sales conversation.';
const S2_GOAL = 'Understand how the candidate handles a full day of calls and what they do with feedback.';

function liveScript(closingNote: string): LexyScript {
  const objections = topic('t_liveobject', {
    kind: 'competency',
    title: 'Handling objections',
    requirements: 'Can describe a real objection about price or value and how they answered it without offering a discount first.',
    depth: 'probing',
  });
  objections.question = {
    mode: 'generated',
    text: 'Tell me about a time a buyer said the price was too high. What did you say next, and how did it end?',
    from_sha: questionSha(objections, S1_GOAL, LIVE_ROLE, LIVE_JD),
  };
  const consultative = topic('t_liveconsul', {
    kind: 'competency',
    title: 'Consultative selling',
    requirements: 'Has sold to individual buyers over the phone or on video, asks questions before pitching, and can describe how they matched a product to a need.',
    question: { mode: 'typed', text: 'Walk me through a sale you are proud of, from the first call to the close.', from_sha: null },
    personalise: true,
    depth: 'deep_dive',
  });
  consultative.levels = {
    strong_no: 'Cannot describe a sale they ran; talks only about products.',
    no: 'Describes a sale in general terms, with no questions asked of the buyer.',
    mixed: 'One real example, but the buyer\'s need is guessed rather than found out.',
    yes: 'A clear example where questions came first and the pitch followed the need.',
    strong_yes: 'Several examples, with the questions they asked and why the pitch changed because of the answers.',
    from_sha: levelsSha(consultative.requirements, S1_GOAL),
  };
  const sections: LexySection[] = [
    {
      id: 's_livesales',
      title: 'Sales experience',
      goal: S1_GOAL,
      topics: [
        consultative,
        objections,
        topic('t_livetarget', {
          kind: 'criteria',
          title: 'Has carried a monthly target',
          requirements: 'Has worked against a monthly or quarterly sales target for at least six months.',
          question: { mode: 'typed', text: 'Have you worked against a monthly sales target? For how long?', from_sha: null },
        }),
      ],
    },
    {
      id: 's_livestyle',
      title: 'Working style',
      goal: S2_GOAL,
      topics: [
        topic('t_livecalls1', {
          kind: 'open_ended',
          title: 'A day of calls',
          requirements: 'Plans the day, keeps notes in a CRM and follows up without being chased.',
          question: { mode: 'typed', text: 'How do you plan a day with sixty or more calls?', from_sha: null },
          depth: 'probing',
        }),
        topic('t_livelostd1', {
          kind: 'open_ended',
          title: 'Learning from a lost deal',
          question: { mode: 'typed', text: 'Tell me about a deal you lost and what you changed afterwards.', from_sha: null },
        }),
        topic('t_livecoach1', {
          kind: 'competency',
          title: 'Coachability',
          requirements: 'Gives an example of feedback from a manager and a specific change they made because of it.',
          question: { mode: 'typed', text: 'What is the most useful feedback a manager has given you, and what did you do with it?', from_sha: null },
        }),
      ],
    },
  ];
  return {
    schema: 1,
    intro: {
      intro_text: "I'll be talking with you today about the Sales Program Advisor role. I'll ask about your background and your sales experience, and you'll have time for your own questions at the end.",
      small_talk: true,
      topics: [
        topic('t_livewarm01', {
          kind: 'open_ended',
          title: 'What drew you to sales',
          question: { mode: 'typed', text: 'What drew you to a career in sales?', from_sha: null },
        }),
      ],
    },
    qualifications: {
      topics: [
        topic('t_livenotice', {
          kind: 'criteria',
          title: 'Notice period',
          pass_rule: 'Can join within 30 days',
          question: { mode: 'typed', text: 'If we made you an offer, how soon could you join?', from_sha: null },
          depth: 'probing',
        }),
        topic('t_liveoffice', {
          kind: 'criteria',
          title: 'Works from Bengaluru',
          pass_rule: 'Can work from the Bengaluru office five days a week',
          question: { mode: 'typed', text: 'This role is based in our Bengaluru office five days a week. Does that work for you?', from_sha: null },
        }),
      ],
    },
    core: { sections },
    wrapup: { topics: [yourQuestions('t_liveclose1')], answer_candidate_questions: true, closing_note: closingNote },
  };
}

/** Custom weights over the live bot's rated topics (35, 25, 20, 20); a missed target means Reject. */
function liveScorecard(): LexyScorecard {
  return {
    schema: 1,
    weights_mode: 'custom',
    items: [
      { topic_id: 't_liveconsul', rated: true, weight_bps: 3500 },
      { topic_id: 't_liveobject', rated: true, weight_bps: 2500 },
      { topic_id: 't_livetarget', rated: false, weight_bps: 0 },
      { topic_id: 't_livecalls1', rated: true, weight_bps: 2000 },
      { topic_id: 't_livecoach1', rated: true, weight_bps: 2000 },
    ],
    criteria: [{ topic_id: 't_livetarget', when_not_met: 'reject', rated: false }],
    select_min: 70,
    borderline_min: 50,
    select_needs_coverage_pct: 60,
    strong_no_caps_at_borderline: true,
  };
}

const LIVE_CLOSING = 'Thank you for your time today. The hiring team will be in touch within three working days.';

function readyScript(): LexyScript {
  return {
    schema: 1,
    intro: {
      intro_text: "I'll be talking with you today about the Customer Success Associate role. I'll ask about how you look after customers, and you'll have time for your own questions at the end.",
      small_talk: false,
      topics: [],
    },
    qualifications: {
      topics: [
        topic('t_readyshift', {
          kind: 'open_ended',
          title: 'Shift timings',
          pass_rule: 'Can work the 11 am to 8 pm shift',
          question: { mode: 'typed', text: 'The role works the 11 am to 8 pm shift. Would that work for you?', from_sha: null },
        }),
      ],
    },
    core: {
      sections: [
        {
          id: 's_readyconvo',
          title: 'Customer conversations',
          goal: 'See how the candidate keeps an unhappy customer and explains a fix in plain words.',
          topics: [
            topic('t_readycalm1', {
              kind: 'competency',
              title: 'Calming an upset customer',
              requirements: 'Describes a real upset customer, how they listened first, and what they did to fix the problem.',
              question: { mode: 'typed', text: 'Tell me about a customer who was upset with you. What did you do?', from_sha: null },
              depth: 'probing',
            }),
            topic('t_readywhycs', {
              kind: 'open_ended',
              title: 'Why customer success',
              question: { mode: 'typed', text: 'Why do you want to work in customer success?', from_sha: null },
            }),
          ],
        },
      ],
    },
    wrapup: { topics: [yourQuestions('t_readyclose')], answer_candidate_questions: true, closing_note: '' },
  };
}

function invalidScript(): LexyScript {
  return {
    schema: 1,
    intro: { intro_text: 'Hello there.', small_talk: true, topics: [] },
    qualifications: {
      topics: [topic('t_badnotice1', { kind: 'criteria', title: 'Notice period' })],
    },
    core: {
      sections: [
        {
          id: 's_badskills',
          title: 'Sales skills',
          goal: '',
          topics: [
            topic('t_badselling', {
              kind: 'competency',
              requirements: 'Sells',
              question: { mode: 'typed', text: 'Tell me about your sales experience.', from_sha: null },
            }),
          ],
        },
        { id: 's_badempty1', title: '', goal: '', topics: [] },
      ],
    },
    wrapup: { topics: [yourQuestions('t_badclose1')], answer_candidate_questions: true, closing_note: '' },
  };
}

function archivedScript(): LexyScript {
  return {
    schema: 1,
    intro: { intro_text: "I'll be talking with you today about the Business Development Associate role.", small_talk: true, topics: [] },
    qualifications: { topics: [] },
    core: {
      sections: [{
        id: 's_oldbdasec',
        title: 'Calling',
        goal: '',
        topics: [topic('t_oldbdacall', {
          title: 'Cold calling',
          requirements: 'Has made outbound calls to people who did not ask to be called.',
          question: { mode: 'typed', text: 'How do you open a cold call?', from_sha: null },
        })],
      }],
    },
    wrapup: { topics: [yourQuestions('t_oldbdaclos')], answer_candidate_questions: true, closing_note: '' },
  };
}

/** A new bot (POST /api/r1-bots): the API's starter script with its neutral introduction (2.3.4). */
function starterScript(newId: (prefix: 't_' | 's_') => string): LexyScript {
  return {
    schema: 1,
    intro: { intro_text: "I'll be talking with you today about this role. I'll ask about your background and experience.", small_talk: true, topics: [] },
    qualifications: { topics: [] },
    core: { sections: [{ id: newId('s_'), title: 'Section 1', goal: '', topics: [topic(newId('t_'), { kind: 'competency' })] }] },
    wrapup: { topics: [yourQuestions(newId('t_'))], answer_candidate_questions: true, closing_note: '' },
  };
}

// ---------------------------------------------------------------------------------------------
// The publish rules the editor words (a subset of the API's `validateForPublish`, same paths and codes)
// ---------------------------------------------------------------------------------------------

interface Report {
  errors: LexyIssue[];
  warnings: LexyIssue[];
}

export function lexyPublishReport(script: LexyScript, settings: LexyBotSettings): Report {
  const errors: LexyIssue[] = [];
  const warnings: LexyIssue[] = [];
  if (settings.role_name.trim() === '') errors.push({ path: 'spoken.role_name', code: 'role_name_required' });
  const intro = script.intro.intro_text.trim();
  if (intro.length < 20 || intro.length > 600) errors.push({ path: 'script.intro.intro_text', code: 'intro_text_required' });
  if (script.core.sections.length === 0) errors.push({ path: 'script.core.sections', code: 'core_empty' });
  script.core.sections.forEach((section, s) => {
    const path = `script.core.sections[${s}]`;
    if (section.topics.length === 0) errors.push({ path: `${path}.topics`, code: 'section_empty' });
    if (section.title.trim() === '') errors.push({ path: `${path}.title`, code: 'section_title_required' });
  });
  const placed: Array<{ topic: LexyTopic; block: 'intro' | 'qualify' | 'core' | 'wrapup'; path: string; goal: string }> = [
    ...script.intro.topics.map((t, i) => ({ topic: t, block: 'intro' as const, path: `script.intro.topics[${i}]`, goal: '' })),
    ...script.qualifications.topics.map((t, i) => ({ topic: t, block: 'qualify' as const, path: `script.qualifications.topics[${i}]`, goal: '' })),
    ...script.core.sections.flatMap((section, s) => section.topics.map((t, i) => ({ topic: t, block: 'core' as const, path: `script.core.sections[${s}].topics[${i}]`, goal: section.goal }))),
    ...script.wrapup.topics.map((t, i) => ({ topic: t, block: 'wrapup' as const, path: `script.wrapup.topics[${i}]`, goal: '' })),
  ];
  for (const { topic: t, block, path, goal } of placed) {
    if (t.title.trim() === '') errors.push({ path: `${path}.title`, code: 'title_required' });
    const question = t.question.text.trim();
    if (question === '' || question.length > 400) {
      errors.push({ path: `${path}.question.text`, code: question === '' && t.question.mode === 'generated' ? 'question_not_generated' : 'question_required' });
    }
    const hasPassRule = t.pass_rule.trim() !== '';
    if (block === 'intro' || block === 'wrapup') {
      if (t.kind !== 'open_ended' || t.depth !== 'minimal' || hasPassRule) errors.push({ path, code: block === 'intro' ? 'intro_kind' : 'wrapup_kind' });
    } else if (block === 'qualify') {
      if (t.kind === 'competency') errors.push({ path: `${path}.kind`, code: 'qualification_kind' });
      if (t.depth === 'deep_dive') errors.push({ path: `${path}.depth`, code: 'qualification_depth' });
      if (!hasPassRule) warnings.push({ path: `${path}.pass_rule`, code: 'check_cannot_fail' });
    } else {
      if (hasPassRule) errors.push({ path: `${path}.pass_rule`, code: 'pass_rule_misplaced' });
      const length = t.requirements.trim().length;
      if ((t.kind === 'competency' || t.kind === 'criteria') && (length < 10 || length > 1500)) {
        errors.push({ path: `${path}.requirements`, code: 'requirements_required' });
      }
    }
    if (t.question.mode === 'generated' && question !== '' && t.question.from_sha !== questionSha(t, goal, settings.role_name, settings.job_description)) {
      warnings.push({ path: `${path}.question`, code: 'question_stale' });
    }
    if (t.levels !== null && t.levels.from_sha !== levelsSha(t.requirements, goal)) {
      warnings.push({ path: `${path}.levels`, code: 'levels_stale' });
    }
  }
  // No maximum length (owner, 2026-12-25): only the 60-minute safety stop is said, as a warning.
  if (lexyEstimateSeconds(script) > 3600) warnings.push({ path: 'script', code: 'estimate_over_safety_stop' });
  return { errors, warnings };
}

// ---------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------

interface VersionRec {
  id: string;
  version: number;
  created_at: string;
  created_by_name: string;
  summary: string;
  script: LexyScript;
  scorecard: LexyScorecard;
  spoken: Omit<LexyBotSettings, 'name'>;
}

interface BotRec {
  id: string;
  name: string;
  status: 'draft' | 'live' | 'archived';
  settings: LexyBotSettings;
  script: LexyScript;
  scorecard: LexyScorecard;
  revision: number;
  versions: VersionRec[];
  events: Array<{ at: string; actor_name: string; text: string }>;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

interface JobRec {
  external_job_id: string;
  job_label: string;
  mapping_kind: 'screening' | 'r1_interview';
  mapping_status: 'enabled' | 'paused';
  bot_id: string | null;
  attached_at: string | null;
}

export interface LexyWrite {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

interface LbState {
  armed: boolean;
  bots: BotRec[];
  jobs: JobRec[];
  /** The candidate whose job uses the live bot (the send dialog's suggestion). */
  suggestFor: string | null;
  writes: LexyWrite[];
  seq: number;
}

const STATES = new WeakMap<Dataset, LbState>();

function stateOf(db: Dataset): LbState {
  let s = STATES.get(db);
  if (!s) {
    s = { armed: false, bots: [], jobs: [], suggestFor: null, writes: [], seq: 100 };
    STATES.set(db, s);
  }
  return s;
}

function mintUuid(s: LbState): string {
  s.seq += 1;
  return `1b000000-0000-4000-8000-${String(s.seq).padStart(12, '0')}`;
}

function mintStructuredId(s: LbState, prefix: 't_' | 's_'): string {
  s.seq += 1;
  return `${prefix}new${String(s.seq).padStart(7, '0')}`;
}

const ADMIN_NAME = 'Sample Admin';

/** The spoken settings a version holds: the API writes the retired `max_minutes` as 30 on every publish. */
function spokenOf(settings: LexyBotSettings): Omit<LexyBotSettings, 'name'> {
  const { role_name, job_description, candidate_facts } = settings;
  return { role_name, max_minutes: 30, job_description, candidate_facts };
}

/** Sorted-key JSON, so equal content prints the same (the API compares content hashes). */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

const contentOf = (script: LexyScript, scorecard: LexyScorecard, spoken: Omit<LexyBotSettings, 'name'>) => stableJson({ script, scorecard, spoken });
const latestOf = (bot: BotRec): VersionRec | null => bot.versions.reduce<VersionRec | null>((best, v) => (best === null || v.version > best.version ? v : best), null);

function hasChanges(bot: BotRec): boolean {
  const latest = latestOf(bot);
  if (!latest) return false;
  return contentOf(bot.script, bot.scorecard, spokenOf(bot.settings)) !== contentOf(latest.script, latest.scorecard, latest.spoken);
}

function listItem(s: LbState, bot: BotRec) {
  const seconds = lexyEstimateSeconds(bot.script);
  const latest = latestOf(bot);
  return {
    id: bot.id,
    name: bot.name,
    bot_type: 'structured' as const,
    status: bot.status,
    owner_id: null,
    can_edit: true,
    role_name: bot.settings.role_name,
    max_minutes: bot.settings.max_minutes,
    estimate_seconds: seconds,
    over_limit: seconds > bot.settings.max_minutes * 60,
    jobs_count: s.jobs.filter((j) => j.bot_id === bot.id).length,
    latest_version: latest
      ? { id: latest.id, version: latest.version, created_at: latest.created_at, created_by: null, content_sha: sourceHash([contentOf(latest.script, latest.scorecard, latest.spoken)]), scorecard_sha: sourceHash([stableJson(latest.scorecard)]) }
      : null,
    has_unpublished_changes: hasChanges(bot),
    created_at: bot.created_at,
    updated_at: bot.updated_at,
    archived_at: bot.archived_at,
  };
}

function presentBot(s: LbState, bot: BotRec) {
  const report = lexyPublishReport(bot.script, bot.settings);
  const valid = report.errors.length === 0;
  const seconds = lexyEstimateSeconds(bot.script);
  const settings = clone(bot.settings);
  return {
    ...listItem(s, bot),
    revision: bot.revision,
    valid,
    issues: report,
    small_talk_on: null,
    settings,
    draft: { revision: bot.revision, script: clone(bot.script), scorecard: clone(bot.scorecard), settings, valid, errors: report.errors, warnings: report.warnings },
    estimate: {
      total_seconds: seconds,
      minutes: Math.ceil(seconds / 60),
      max_minutes: bot.settings.max_minutes,
      over_limit: seconds > bot.settings.max_minutes * 60,
      topics: allTopics(bot.script).map((t) => ({ topic_id: t.id, seconds: SECONDS[t.kind][t.depth] })),
    },
  };
}

function makeBot(fields: Omit<BotRec, 'versions' | 'events' | 'created_at' | 'updated_at' | 'archived_at'> & Partial<Pick<BotRec, 'versions' | 'events' | 'archived_at'>>, minutesAgo: number): BotRec {
  return {
    versions: [],
    events: [],
    archived_at: null,
    created_at: iso(minutesAgo + 2 * 24 * 60),
    updated_at: iso(minutesAgo),
    ...fields,
  };
}

/**
 * Turn the builder on for this page's dataset: the flag on `/api/me`, four bots, the jobs, the send
 * dialog's suggestion for `sendCandidateId`, and two structured rows on the R1 interviews list.
 */
export function armLexyBots(db: Dataset, options: { sendCandidateId?: string } = {}): void {
  const s = stateOf(db);
  s.armed = true;
  db.me = { ...db.me, lexy_bots: true };
  s.suggestFor = options.sendCandidateId ?? null;

  const liveSettings: LexyBotSettings = { name: LB_NAME_LIVE, role_name: LIVE_ROLE, max_minutes: 30, job_description: LIVE_JD, candidate_facts: LIVE_FACTS };
  const live = makeBot({
    id: LB_BOT_LIVE,
    name: LB_NAME_LIVE,
    status: 'live',
    settings: liveSettings,
    script: liveScript(LIVE_CLOSING),
    scorecard: liveScorecard(),
    revision: 14,
  }, 3 * 24 * 60);
  live.versions = [
    {
      id: '1b000000-0000-4000-8000-000000000202',
      version: 2,
      created_at: iso(3 * 24 * 60),
      created_by_name: ADMIN_NAME,
      summary: 'Closing words changed. Coachability added to Working style.',
      script: clone(live.script),
      scorecard: clone(live.scorecard),
      spoken: spokenOf(liveSettings),
    },
    {
      id: '1b000000-0000-4000-8000-000000000201',
      version: 1,
      created_at: iso(9 * 24 * 60),
      created_by_name: ADMIN_NAME,
      summary: 'First version.',
      script: liveScript(''),
      scorecard: liveScorecard(),
      spoken: spokenOf(liveSettings),
    },
  ];
  live.events = [
    { at: iso(3 * 24 * 60 - 5), actor_name: ADMIN_NAME, text: `Attached to ${LB_JOB_TITLES.enterprise}.` },
    { at: iso(3 * 24 * 60), actor_name: ADMIN_NAME, text: 'Changes published as version 2.' },
    { at: iso(9 * 24 * 60), actor_name: ADMIN_NAME, text: 'Went live as version 1.' },
  ];

  const readySettings: LexyBotSettings = {
    name: LB_NAME_READY,
    role_name: 'Customer Success Associate',
    max_minutes: 20,
    job_description: 'The Customer Success Associate looks after learners once they have joined a programme, by phone and chat.',
    candidate_facts: 'The role is based in our Bengaluru office.\nThe shift is 11 am to 8 pm.',
  };
  const readyDraft = readyScript();
  const ready = makeBot({ id: LB_BOT_READY, name: LB_NAME_READY, status: 'draft', settings: readySettings, script: readyDraft, scorecard: defaultScorecard(readyDraft), revision: 6 }, 90);

  const invalidSettings: LexyBotSettings = { name: LB_NAME_INVALID, role_name: '', max_minutes: 30, job_description: '', candidate_facts: '' };
  const invalidDraft = invalidScript();
  const invalid = makeBot({ id: LB_BOT_INVALID, name: LB_NAME_INVALID, status: 'draft', settings: invalidSettings, script: invalidDraft, scorecard: defaultScorecard(invalidDraft), revision: 3 }, 40);

  const archivedDraft = archivedScript();
  const archivedSettings: LexyBotSettings = { name: LB_NAME_ARCHIVED, role_name: 'Business Development Associate', max_minutes: 15, job_description: '', candidate_facts: '' };
  const archived = makeBot({
    id: LB_BOT_ARCHIVED,
    name: LB_NAME_ARCHIVED,
    status: 'archived',
    settings: archivedSettings,
    script: archivedDraft,
    scorecard: defaultScorecard(archivedDraft),
    revision: 9,
    archived_at: iso(20 * 24 * 60),
  }, 20 * 24 * 60);
  archived.versions = [{ id: '1b000000-0000-4000-8000-000000000301', version: 1, created_at: iso(40 * 24 * 60), created_by_name: ADMIN_NAME, summary: 'First version.', script: clone(archivedDraft), scorecard: clone(archived.scorecard), spoken: spokenOf(archivedSettings) }];

  s.bots = [invalid, ready, live, archived];

  const jobId = (key: keyof typeof JOB_INDEX) => db.ashby.jobs[JOB_INDEX[key]]?.id ?? `job-${key}`;
  s.jobs = [
    { external_job_id: jobId('enterprise'), job_label: LB_JOB_TITLES.enterprise, mapping_kind: 'r1_interview', mapping_status: 'enabled', bot_id: LB_BOT_LIVE, attached_at: iso(3 * 24 * 60 - 5) },
    { external_job_id: jobId('midMarket'), job_label: LB_JOB_TITLES.midMarket, mapping_kind: 'r1_interview', mapping_status: 'enabled', bot_id: null, attached_at: null },
    { external_job_id: jobId('sre'), job_label: LB_JOB_TITLES.sre, mapping_kind: 'screening', mapping_status: 'enabled', bot_id: null, attached_at: null },
    { external_job_id: jobId('android'), job_label: LB_JOB_TITLES.android, mapping_kind: 'screening', mapping_status: 'paused', bot_id: null, attached_at: null },
  ];

  // Two structured rows on the R1 interviews list (design 3.5, 6.6): a verdict and a cut-short interview.
  const base = db.r1.queue.find((round) => round.status === 'completed') ?? db.r1.queue[0];
  if (base) {
    const structured = (n: number, name: string, result: NonNullable<R1QueueRound['result']>): R1QueueRound => ({
      ...clone(base),
      id: `1b000000-0000-4000-8000-0000000004${String(n).padStart(2, '0')}`,
      candidate_id: `1b000000-0000-4000-8000-0000000005${String(n).padStart(2, '0')}`,
      candidate_name: name,
      created_at: iso(n * 60),
      recommendation: result.recommendation,
      overall: result.overall,
      status_write: null,
      bot_name: LB_NAME_LIVE,
      result,
    });
    db.r1.queue.push(
      structured(1, 'Priya Nair', { state: 'verdict', recommendation: 'hold', overall: 62, source: 'decided', has_warnings: false, qualifying_turns: null, min_turns: 8, structured: true }),
      structured(2, 'Sameer Khanna', { state: 'cut_short', recommendation: null, overall: null, source: null, has_warnings: false, qualifying_turns: null, min_turns: 8, structured: true }),
    );
  }
}

/** Every write the builder sent, for a spec to read. */
export function lexyWrites(db: Dataset): ReadonlyArray<LexyWrite> {
  return stateOf(db).writes;
}

/** The bot as the fake API holds it now. */
export function lexyBotState(db: Dataset, id: string): Readonly<BotRec> | undefined {
  return stateOf(db).bots.find((b) => b.id === id);
}

// ---------------------------------------------------------------------------------------------
// Past interviews of the live bot (Calibrate)
// ---------------------------------------------------------------------------------------------

const CALIBRATION_ROUNDS = [
  { round_id: '1b000000-0000-4000-8000-000000000601', candidate_name: 'Ritika Sharma', version: 2, verdict: 'advance', outcome: 'scored', overall: 78, ta_decision: 'accepted', agreement: 'agree', scored_at: iso(2 * 24 * 60) },
  { round_id: '1b000000-0000-4000-8000-000000000602', candidate_name: 'Mohit Agarwal', version: 2, verdict: 'hold', outcome: 'scored', overall: 61, ta_decision: 'accepted', agreement: 'borderline', scored_at: iso(2 * 24 * 60 + 90) },
  { round_id: '1b000000-0000-4000-8000-000000000603', candidate_name: 'Divya Raman', version: 2, verdict: 'reject', outcome: 'scored', overall: 38, ta_decision: 'rejected', agreement: 'agree', scored_at: iso(3 * 24 * 60 - 60) },
  { round_id: '1b000000-0000-4000-8000-000000000604', candidate_name: 'Karan Malhotra', version: 1, verdict: 'hold', outcome: 'scored', overall: 66, ta_decision: 'rejected', agreement: 'disagree', scored_at: iso(5 * 24 * 60) },
  { round_id: '1b000000-0000-4000-8000-000000000605', candidate_name: 'Ayesha Siddiqui', version: 1, verdict: null, outcome: 'cut_short', overall: null, ta_decision: 'pending', agreement: 'pending', scored_at: iso(6 * 24 * 60) },
];

const CALIBRATION_PREVIEW = {
  before: { advance: 1, hold: 2, reject: 1, no_verdict: 1 },
  after: { advance: 1, hold: 1, reject: 2, no_verdict: 1 },
  agreement_before: { agree: 2, disagree: 1, borderline: 1, withdrawn: 0, pending: 1 },
  agreement_after: { agree: 3, disagree: 0, borderline: 1, withdrawn: 0, pending: 1 },
  changed: [{
    round_id: '1b000000-0000-4000-8000-000000000604',
    candidate_name: 'Karan Malhotra',
    ta_decision: 'rejected',
    before: 'hold',
    after: 'reject',
    overall_before: 66,
    overall_after: 47,
    agreement_before: 'disagree',
    agreement_after: 'agree',
    reasons: ['The score, 47, is under Borderline at 50.', 'Has carried a monthly target: not met, which means Reject.'],
  }],
};

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

/** Answers only while armed; otherwise 404 `not_enabled`, as the API with the builder switched off. */
function armed(handler: (req: MockRequest, s: LbState, db: Dataset) => MockResponse): Handler {
  return (req, db) => {
    const s = stateOf(db);
    if (!s.armed) return refuse(404, 'not_enabled');
    if (req.method !== 'GET') s.writes.push({ method: req.method, path: req.path, body: req.body });
    return handler(req, s, db);
  };
}

/** A bot that exists (404 `not_found`) and, for a write, is not archived (409 `archived`). */
function withBot(handler: (req: MockRequest, s: LbState, bot: BotRec) => MockResponse, { write = true } = {}): Handler {
  return armed((req, s) => {
    const found = s.bots.find((b) => b.id === req.params.id);
    if (!found) return refuse(404, 'not_found');
    if (write && found.status === 'archived') return refuse(409, 'archived');
    return handler(req, s, found);
  });
}

function touch(bot: BotRec): void {
  bot.updated_at = new Date(FROZEN_NOW_MS).toISOString();
}

function attachedJobs(s: LbState, botId: string) {
  return s.jobs.filter((j) => j.bot_id === botId).map((j) => ({
    external_job_id: j.external_job_id,
    job_label: j.job_label,
    mapping_kind: j.mapping_kind,
    mapping_status: j.mapping_status,
    attached_at: j.attached_at,
  }));
}

export function lexyBotRoutes(): Array<[string, string, Handler]> {
  return [
    ['GET', '/api/r1-bots', armed(({ query }, s) => ok({
      bots: s.bots.filter((b) => query.get('archived') === '1' || b.status !== 'archived').map((b) => listItem(s, b)),
      roleplay: { name: 'Mock call role-play', built_in: true },
      small_talk_on: null,
    }))],
    ['POST', '/api/r1-bots', armed(({ body }, s) => {
      const name = String(body?.name ?? '').trim();
      if (s.bots.some((b) => b.name.toLowerCase() === name.toLowerCase())) return refuse(409, 'name_taken');
      const script = starterScript((prefix) => mintStructuredId(s, prefix));
      const created_ = makeBot({
        id: mintUuid(s),
        name,
        status: 'draft',
        settings: { name, role_name: '', max_minutes: 30, job_description: '', candidate_facts: '' },
        script,
        scorecard: defaultScorecard(script),
        revision: 1,
      }, 0);
      s.bots.unshift(created_);
      return created(presentBot(s, created_));
    })],
    // Literal paths before `/:id`, as the API mounts them.
    ['GET', '/api/r1-bots/suggest', armed(({ query }, s) => {
      const liveBot = s.bots.find((b) => b.id === LB_BOT_LIVE && b.status === 'live');
      if (query.get('candidate_id') === s.suggestFor && liveBot) {
        return ok({ bot: { id: liveBot.id, name: liveBot.name, version: latestOf(liveBot)?.version ?? null }, reason: 'job_bot' });
      }
      return ok({ bot: null, reason: 'job_has_no_bot' });
    })],
    ['GET', '/api/r1-bots/job-options', armed((_r, s) => ok({
      jobs: s.jobs.map((j) => {
        const owner = j.bot_id ? s.bots.find((b) => b.id === j.bot_id) : undefined;
        return {
          external_job_id: j.external_job_id,
          job_label: j.job_label,
          mapping_kind: j.mapping_kind,
          mapping_status: j.mapping_status,
          bot: owner ? { id: owner.id, name: owner.name } : null,
        };
      }),
    }))],
    ['GET', '/api/r1-bots/jobs/:externalJobId/booked', armed(() => ok({ ...LB_BOOKED }))],
    ['GET', '/api/r1-bots/:id', withBot((_r, s, b) => ok(presentBot(s, b)), { write: false })],
    ['PUT', '/api/r1-bots/:id/draft', withBot(({ body }, s, b) => {
      if (Number(body?.revision) !== b.revision) return refuse(409, 'revision_conflict', { revision: b.revision });
      const settings = body?.settings as LexyBotSettings;
      if (s.bots.some((other) => other.id !== b.id && other.name.toLowerCase() === settings.name.trim().toLowerCase())) return refuse(409, 'name_taken');
      b.script = clone(body?.script as LexyScript);
      b.scorecard = clone(body?.scorecard as LexyScorecard);
      // `max_minutes` is retired at 30: the API writes 30 whatever is sent.
      b.settings = { ...clone(settings), max_minutes: 30 };
      b.name = settings.name;
      b.revision += 1;
      touch(b);
      const report = lexyPublishReport(b.script, b.settings);
      return ok({
        revision: b.revision,
        valid: report.errors.length === 0,
        errors: report.errors,
        warnings: report.warnings,
        estimate_seconds: lexyEstimateSeconds(b.script),
        scorecard: clone(b.scorecard),
      });
    })],
    ['POST', '/api/r1-bots/:id/publish', withBot(({ body }, _s, b) => {
      if (Number(body?.revision) !== b.revision) return refuse(409, 'revision_conflict', { revision: b.revision });
      const report = lexyPublishReport(b.script, b.settings);
      if (report.errors.length > 0) return refuse(409, 'draft_invalid', { errors: report.errors, warnings: report.warnings });
      const latest = latestOf(b);
      const changed = latest === null || hasChanges(b);
      const version = changed ? (latest?.version ?? 0) + 1 : latest!.version;
      if (changed) {
        b.versions.unshift({
          id: `1b000000-0000-4000-8000-0000000007${String(version).padStart(2, '0')}`,
          version,
          created_at: new Date(FROZEN_NOW_MS).toISOString(),
          created_by_name: ADMIN_NAME,
          summary: latest === null ? 'First version.' : 'Changes published.',
          script: clone(b.script),
          scorecard: clone(b.scorecard),
          spoken: spokenOf(b.settings),
        });
      }
      const wentLive = body?.go_live === true && b.status !== 'live';
      if (wentLive) b.status = 'live';
      b.events.unshift({ at: new Date(FROZEN_NOW_MS).toISOString(), actor_name: ADMIN_NAME, text: wentLive ? `Went live as version ${version}.` : `Changes published as version ${version}.` });
      touch(b);
      return ok({ version, version_id: b.versions[0]?.id ?? null, created: changed, status: b.status, warnings: report.warnings });
    })],
    ['POST', '/api/r1-bots/:id/discard', withBot(({ body }, s, b) => {
      if (Number(body?.revision) !== b.revision) return refuse(409, 'revision_conflict', { revision: b.revision });
      const latest = latestOf(b);
      if (!latest) return refuse(409, 'no_version');
      b.script = clone(latest.script);
      b.scorecard = clone(latest.scorecard);
      b.settings = { ...b.settings, ...latest.spoken };
      b.revision += 1;
      touch(b);
      return ok(presentBot(s, b));
    })],
    ['POST', '/api/r1-bots/:id/status', withBot((_r, s, b) => {
      if (s.jobs.some((j) => j.bot_id === b.id)) return refuse(409, 'attached_to_jobs');
      b.status = 'draft';
      b.events.unshift({ at: new Date(FROZEN_NOW_MS).toISOString(), actor_name: ADMIN_NAME, text: 'Taken offline.' });
      touch(b);
      return ok({ status: 'draft' });
    })],
    ['POST', '/api/r1-bots/:id/archive', withBot((_r, s, b) => {
      if (s.jobs.some((j) => j.bot_id === b.id)) return refuse(409, 'attached_to_jobs');
      b.status = 'archived';
      b.archived_at = new Date(FROZEN_NOW_MS).toISOString();
      touch(b);
      return ok({ status: 'archived' });
    })],
    ['POST', '/api/r1-bots/:id/duplicate', withBot((_r, s, b) => {
      let name = `Copy of ${b.name}`;
      for (let n = 2; s.bots.some((other) => other.name === name); n += 1) name = `Copy of ${b.name} (${n})`;
      const copy = makeBot({ id: mintUuid(s), name, status: 'draft', settings: { ...clone(b.settings), name }, script: clone(b.script), scorecard: clone(b.scorecard), revision: 1 }, 0);
      s.bots.unshift(copy);
      return created(presentBot(s, copy));
    }, { write: false })],
    ['POST', '/api/r1-bots/:id/generate/question', withBot(({ body }) => {
      const t = body?.topic as LexyTopic;
      const goal = String(body?.section_goal ?? '');
      const subject = (t.title.trim() || 'this').replace(/[.?!]+$/, '');
      const text = t.kind === 'criteria'
        ? `Could you tell me whether this is true for you: ${t.requirements.trim().replace(/[.?!]+$/, '').toLowerCase()}?`
        : `Tell me about a time when ${subject.charAt(0).toLowerCase()}${subject.slice(1)} really mattered in your work. What did you do, and what happened?`;
      return ok({ text, from_sha: questionSha(t, goal, String(body?.role_name ?? ''), String(body?.job_description ?? '')) });
    })],
    ['POST', '/api/r1-bots/:id/generate/levels', withBot(({ body }) => {
      const t = body?.topic as LexyTopic;
      const goal = String(body?.section_goal ?? '');
      return ok({
        levels: {
          strong_no: 'Gives no real example and cannot say what they did.',
          no: 'Talks in general terms; the example has no detail of their own part.',
          mixed: 'One real example, thin on what they chose and why.',
          yes: 'A clear example with their own choices explained.',
          strong_yes: 'Several specific examples, with the trade-offs behind each choice.',
          from_sha: levelsSha(t.requirements, goal),
        },
      });
    })],
    ['GET', '/api/r1-bots/:id/jobs', withBot((_r, s, b) => ok({ jobs: attachedJobs(s, b.id) }), { write: false })],
    ['POST', '/api/r1-bots/:id/jobs', withBot(({ body }, s, b) => {
      const job = s.jobs.find((j) => j.external_job_id === String(body?.external_job_id ?? ''));
      if (!job) return refuse(409, 'no_live_mapping');
      if (b.status !== 'live') return refuse(409, 'bot_not_live');
      if (job.bot_id === b.id) return ok({ tied: 0, unchanged: true });
      if (job.bot_id !== null && body?.replace !== true) return refuse(409, 'job_has_bot');
      const replaced = job.bot_id;
      job.bot_id = b.id;
      job.attached_at = new Date(FROZEN_NOW_MS).toISOString();
      b.events.unshift({ at: job.attached_at, actor_name: ADMIN_NAME, text: `Attached to ${job.job_label}.` });
      // Interviews booked before the attach keep the Google Meet bot they already have (its 45-minute
      // timer): the API counts them so the dialog can say so. Length never refuses an attach.
      return created({ tied: LB_BOOKED.job_tied, unchanged: false, replaced_bot_id: replaced, booked_before_attach: LB_BOOKED.job_tied });
    })],
    ['DELETE', '/api/r1-bots/:id/jobs/:externalJobId', withBot(({ params, query }, s, b) => {
      const job = s.jobs.find((j) => j.external_job_id === params.externalJobId && j.bot_id === b.id);
      if (!job) return refuse(409, 'not_attached');
      job.bot_id = null;
      job.attached_at = null;
      b.events.unshift({ at: new Date(FROZEN_NOW_MS).toISOString(), actor_name: ADMIN_NAME, text: `Removed from ${job.job_label}.` });
      const keep = query.get('keep_booked') === '1';
      return ok({ kept: keep ? LB_BOOKED.job_tied : 0, untied: keep ? 0 : LB_BOOKED.job_tied });
    }, { write: false })],
    ['GET', '/api/r1-bots/:id/history', withBot((_r, _s, b) => ok({
      versions: [...b.versions].sort((x, y) => y.version - x.version).map((v) => ({ ...clone(v), created_by: null })),
      events: b.events.map((e) => ({ ...e })),
    }), { write: false })],
    ['GET', '/api/r1-bots/:id/calibration', withBot((_r, _s, b) => ok(
      b.id === LB_BOT_LIVE ? { rounds: CALIBRATION_ROUNDS, ta_decision_available: true } : { rounds: [], ta_decision_available: true },
    ), { write: false })],
    ['POST', '/api/r1-bots/:id/calibration/preview', withBot(() => ok(clone(CALIBRATION_PREVIEW)), { write: false })],
  ];
}
