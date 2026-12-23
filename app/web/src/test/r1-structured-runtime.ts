/**
 * S9 (structured Lexy bots, web runtime): fixtures and readers shared by the runtime page tests.
 *
 * Written by the independent test writer from design v3 (sections 1.2, 1.3, 3.5, 6.6, 6.7, 7, 8,
 * the S9 row of section 9 and section 9.1) and the API contract, without the builder's code:
 *
 *   - the review answer of `GET /api/interview-rounds/:id/review` for a role-play round (today's
 *     shape) and for a structured round, whose `structured` block follows the scoring slice's
 *     projection (`app/api/src/lib/r1/structured/review.ts`, `StructuredReviewBlock`) for a staff
 *     reader and for a shared viewer, in every state it can be in;
 *   - readers of what a page shows, in TEXT: the rendered text nodes in order, a topic's card found
 *     from its title, and the words that must never reach a reader (raw ids and internal words).
 *
 * Every fixture is plain JSON, served at the network boundary (the fetch router of
 * `lexy-bots-harness.tsx`), so the tests depend on no type or module the builder adds. Every name,
 * quote and number here is made up.
 */
import { within } from '@testing-library/react';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Ids and clocks
// ─────────────────────────────────────────────────────────────────────────────────────────────

export const ROUND_ID = '44444444-4444-4444-8444-444444444444';
export const CANDIDATE_ID = '55555555-5555-4555-8555-555555555555';
export const BOT_ID = '22222222-2222-4222-8222-222222222222';
export const BOT_VERSION_ID = '33333333-3333-4333-8333-333333333333';
export const SESSION_ID = '66666666-6666-4666-8666-666666666666';
export const BOT_NAME = 'Applied AI screen';
export const ROLE_NAME = 'Applied AI Engineer';

/**
 * Absolute times are set at 11:00 UTC, so their calendar date is the same from UTC-10 to UTC+12;
 * anything a page prints relative to now ("Ended 3 hours ago") is built from the clock.
 */
export const REC_START_MS = Date.parse('2026-11-02T11:00:00.000Z');
const HOUR_MS = 3_600_000;
export const hoursAgo = (hours: number): string => new Date(Date.now() - hours * HOUR_MS).toISOString();
export const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Reading a page as text
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** A clock reading ("10:42", "3:05 pm") reads the same in every time zone once masked. */
function maskClock(text: string): string {
  return text.replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AaPp]\.?[Mm]\.?)?/g, '#:#');
}

/** Every non-empty text node under `root`, trimmed, in document order (scripts and styles left out). */
export function textItems(root: Element = document.body): string[] {
  const out: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (parent && (parent.closest('script') || parent.closest('style'))) continue;
    const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text) out.push(maskClock(text));
  }
  return out;
}

/** The whole text of `root` with its parts separated, so words of two nodes never run together. */
export function pageText(root: Element = document.body): string {
  return textItems(root).join(' | ');
}

/** The words a verdict is shown in (design 0, m15). */
export const VERDICT_WORDS = /\b(Select|Selected|Borderline|Reject|Rejected)\b/;

/** A topic or section id (design 2.3.3) printed raw. */
export const RAW_ID = /\b[ts]_[a-z0-9]{10}\b/;

/**
 * Words of the API and the stored assessment that are never shown to a reader: projection states,
 * warning codes, reason codes, ledger statuses, signal keys, depths, kinds, audit flags.
 */
export const INTERNAL_WORDS = [
  'cut_short',
  'not_scored',
  'too_little_interview',
  'no_candidate_speech',
  'scoring_failed',
  'runs_disagree',
  'integrity_incomplete',
  'ledger_missing',
  'ledger_not_final',
  'lexy_audit',
  'strong_no',
  'strong_yes',
  'not_met',
  'not_clear',
  'skipped_time',
  'skipped_gate',
  'not_reached',
  'must_have_not_met',
  'gate_unconfirmed',
  'coverage_cap',
  'strong_no_cap',
  'criteria_cap',
  'criteria_only_cap',
  'criteria_reject',
  'not_enough_rated',
  'scorecard_invalid',
  'deep_dive',
  'open_ended',
  'structured_v1',
  'date_to_candidate',
  'pay_figure',
  'weight_bps',
  'verdict_word',
  'audit_note',
  'undefined',
  'NaN',
  '[object Object]',
] as const;

/** The internal words and raw ids found in `text` (empty when it is clean). */
export function leaks(text: string): string[] {
  const found: string[] = INTERNAL_WORDS.filter((word) => text.includes(word));
  const id = RAW_ID.exec(text);
  if (id) found.push(id[0]);
  return found;
}

/**
 * The cards of a topic (or check) titled `title`: for each element that shows the title, its
 * highest ancestor that shows no OTHER topic title. `others` are every other topic title on the
 * page. A card is found by what it says, never by a class or a test id.
 */
export function cardsOf(title: string, others: readonly string[], root: HTMLElement = document.body): HTMLElement[] {
  const holders = within(root)
    .queryAllByText((_content, element) => {
      if (!element) return false;
      const own = Array.from(element.childNodes)
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent ?? '')
        .join('');
      return own.includes(title);
    })
    .filter((el) => el !== root);
  const foreign = others.filter((other) => other !== title);
  return holders.map((holder) => {
    let card: HTMLElement = holder;
    let parent = card.parentElement;
    while (parent && parent !== root && !foreign.some((other) => (parent!.textContent ?? '').includes(other))) {
      card = parent;
      parent = card.parentElement;
    }
    return card;
  });
}

/** Every heading level on the page in document order (h1..h6 and role="heading"). */
export function headingLevels(root: Element = document.body): number[] {
  return Array.from(root.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')).map((el) => {
    const aria = Number(el.getAttribute('aria-level'));
    if (Number.isInteger(aria) && aria > 0) return aria;
    return Number(el.tagName.slice(1)) || 2;
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The review answer: shared parts
// ─────────────────────────────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

export const recording = (over: Json = {}): Json => ({
  state: 'ready',
  reason: null,
  mode: 'single',
  has_video: true,
  started_at_ms: REC_START_MS,
  duration_ms: 1_500_000,
  camera_off_ms: 0,
  degraded_at_ms: null,
  retention_until: '2027-02-01T11:00:00.000Z',
  deleted_at: null,
  ...over,
});

export const deletedRecording = (): Json =>
  recording({
    state: 'deleted',
    reason: 'consent_withdrawn',
    started_at_ms: null,
    duration_ms: null,
    mode: null,
    has_video: null,
    retention_until: null,
  });

export const turn = (index: number, sec: number, speaker: 'bot' | 'candidate', phase: string, text: string): Json => ({
  turn_index: index,
  speaker,
  text,
  turn_started_at_ms: REC_START_MS + sec * 1000,
  is_gate: false,
  phase,
  interrupted: false,
});

/** The role-play rubric the API sends on every review (`rubric`), in made-up words. */
const RUBRIC_NAMES = ['Probing & discovery', 'Objection handling', 'Urgency & close', 'Negotiation & discount discipline', 'Communication & rapport'];
export const RUBRIC = RUBRIC_NAMES.map((name, index) => ({
  key: `m${index}`,
  name,
  weight_bps: 2000,
  levels: { 1: `${name} level one.`, 2: 'Two.', 3: 'Three.', 4: 'Four.' },
}));

export const CANDIDATE = (roleTitle: string | null): Json => ({
  id: CANDIDATE_ID,
  name: 'Ava Example',
  role_title: roleTitle,
  skills: ['Python'],
  experience_years: 4,
  resume: { summary: 'Built services for four years.', recent_role: { title: 'Engineer', employer: 'Example Co' }, education: ['BSc Computing'] },
});

const round = (over: Json = {}): Json => ({
  id: ROUND_ID,
  candidate_id: CANDIDATE_ID,
  status: 'completed',
  expires_at: '2099-01-01T11:00:00.000Z',
  attempts_allowed: 2,
  attempts_counted: 1,
  recommendation: 'hold',
  overall: 58,
  status_write: null,
  pending_reject_until: null,
  scores_withheld: false,
  is_staff_dry_run: false,
  created_at: '2026-11-01T11:00:00.000Z',
  created_by: 'u-admin',
  ...over,
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// A role-play round, exactly as today's API answers it
// ─────────────────────────────────────────────────────────────────────────────────────────────

export const ROLEPLAY_TURNS = [
  turn(0, 5, 'bot', 'opening', 'Hello, I am Lexy.'),
  turn(1, 30, 'candidate', 'icebreaker', 'Happy to be here today.'),
  turn(2, 120, 'bot', 'roleplay', 'Hi, I saw your course.'),
  turn(3, 125, 'candidate', 'roleplay', 'What made you look at it now?'),
  turn(4, 200, 'bot', 'roleplay', 'My plant is closing.'),
  turn(5, 400, 'candidate', 'wrapup', 'Thank you for your time.'),
];

export function roleplayReview(): Json {
  return {
    round: round({ recommendation: 'hold', overall: 58 }),
    candidate: CANDIDATE('Sales Program Advisor'),
    attempts: [
      {
        session_id: SESSION_ID,
        attempt_number: 1,
        counted: true,
        outcome: 'complete',
        recording: recording(),
        persona_id: 'p1_career_switcher',
        persona_label: 'Career switcher',
        learner_name: 'Priya Nair',
        session_status: 'completed',
        started_at: hoursAgo(3.5),
        ended_at: hoursAgo(3),
        consent_withdrawn: false,
        transcript_hidden: false,
        in_progress: false,
        turns: ROLEPLAY_TURNS,
      },
    ],
    assessment: {
      id: 'a-roleplay',
      session_id: SESSION_ID,
      recommendation: 'hold',
      raw_recommendation: 'hold',
      shown: { state: 'verdict', recommendation: 'hold', overall: 58, source: 'decided', has_warnings: false, qualifying_turns: 9, min_turns: 8 },
      overall_score: 58,
      scoring_status: 'complete',
      score_scale_max: 4,
      created_at: hoursAgo(2.5),
      metric_results: RUBRIC_NAMES.map((name, index) => ({
        metric_id: `m${index}`,
        name,
        weight_bps: 2000,
        score: 3,
        evidence_status: 'scored',
        rationale: `${name} rationale.`,
        evidence: index === 0 ? [{ turn_index: 3, quote: 'What made you look at it now' }] : [],
      })),
      r1: {
        outcome: 'scored',
        valid: true,
        code: null,
        gate: { passed: true, failures: [] },
        administration_quality: { status: 'ok', failures: [] },
        agreement: { runs_agree: true, disagreement: 0 },
        thresholds: { advance: 65, hold: 45 },
      },
    },
    events: [],
    phone_screening: null,
    rubric: RUBRIC,
  };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// A structured round (design 1.3, 6.6; the scoring slice's `structured` block)
// ─────────────────────────────────────────────────────────────────────────────────────────────

export const STRUCTURED_TURNS = [
  turn(0, 5, 'bot', 'intro', "Hi Ava, I'm Lexy, an AI interviewer from Interview Kickstart."),
  turn(1, 20, 'candidate', 'intro', 'Hi Lexy, glad to be here.'),
  turn(2, 60, 'bot', 'qualify', 'Are you able to work from our Bengaluru office three days a week?'),
  turn(3, 75, 'candidate', 'qualify', 'Yes, I live in Bengaluru and can come in three days a week.'),
  turn(4, 120, 'bot', 'core', 'Tell me about a Python service you built.'),
  turn(5, 135, 'candidate', 'core', 'I built a billing service in Python with FastAPI and Postgres.'),
  turn(6, 200, 'bot', 'core', 'What did you change when it got slow?'),
  turn(7, 215, 'candidate', 'core', 'I added caching and moved the reports to a queue.'),
  turn(8, 300, 'bot', 'core', 'How did you ship the change, and when could you join us?'),
  turn(9, 315, 'candidate', 'core', 'We shipped it behind a flag over two weeks.'),
  turn(10, 400, 'bot', 'closing', 'Thank you, that is all from me today.'),
];

/** Seconds from the recording's start of each turn above, for the `t=` a seek writes. */
export const TURN_SEC: Record<number, number> = { 3: 75, 5: 135, 7: 215, 8: 300, 9: 315 };

/** What each part of the fixture says, so tests name it once. */
export const S = {
  checkPass: 'Can work from Bengaluru',
  checkUnclear: 'Has a work permit for India',
  python: 'Python depth',
  shipping: 'Shipping work',
  skipped: 'System design',
  sectionPython: 'Python',
  sectionDelivery: 'Delivery',
  goalPython: 'Learn how deep their Python work goes.',
  goalDelivery: 'See how they get their work into production.',
  reqCheckPass: 'Can work from the Bengaluru office three days a week.',
  passRuleCheckPass: 'Says yes to three office days a week.',
  reqCheckUnclear: 'Can work in India without a sponsor.',
  passRuleCheckUnclear: 'Says they hold a valid permit to work in India.',
  reqPython: 'Has built and run Python services in production.',
  reqShipping: 'Gets changes into production safely and on time.',
  reqSkipped: 'Can design a service end to end and explain the trade-offs.',
  levelPythonStrongYes: 'Deep, specific Python work and the trade-offs behind it.',
  levelShippingStrongNo: 'Cannot describe shipping any change.',
  rationaleCheckPass: 'Said they live in Bengaluru and can come in on the days asked.',
  rationaleCheckUnclear: 'The answer did not say whether a permit is held.',
  rationalePython: 'Explained the caching change and why it helped.',
  rationaleShipping: 'Shipped behind a flag but gave few details of how.',
  quoteCheckPass: 'I live in Bengaluru and can come in three days a week',
  quotePython1: 'I built a billing service in Python',
  quotePython2: 'I added caching and moved the reports to a queue',
  quoteShipping: 'We shipped it behind a flag over two weeks',
  reason1: 'Not enough of the rated topics were answered to allow the top result.',
  reason2: 'The weighted rating sits between the two thresholds.',
  auditNote: 'Lexy may have said something about pay, dates or terms',
} as const;

/** Every topic and check title of the structured fixture (the boundaries of `cardsOf`). */
export const TOPIC_TITLES = [S.checkPass, S.checkUnclear, S.python, S.shipping, S.skipped] as const;

const GENERAL_LEVELS = {
  strong_no: 'No real evidence for this area.',
  no: 'Little evidence, general terms only.',
  mixed: 'Some evidence, thin on detail.',
  yes: 'Clear evidence with specific examples.',
  strong_yes: 'Strong, specific evidence throughout.',
};

interface TopicSpec {
  id: string;
  title: string;
  kind: 'competency' | 'criteria' | 'open_ended';
  block: 'qualify' | 'core';
  section: { id: string; title: string } | null;
  status: string;
  rated: boolean;
  level: number | null;
  signal: 'strong_no' | 'no' | 'mixed' | 'yes' | 'strong_yes' | null;
  criteria: string | null;
  confirmed: boolean;
  result: 'passed' | 'not_met' | 'not_clear' | null;
  live_gate: string | null;
  rationale: string | null;
  evidence: Array<{ turn_index: number; quote: string }>;
  follow_ups: number;
  depth_planned: string;
  depth_used: string | null;
  weight_bps: number | null;
  requirements: string;
  pass_rule: string;
  question: string;
  levels: Record<string, string>;
  levels_source: 'topic' | 'general';
}

const SIGNAL_WORD: Record<string, string> = { strong_no: 'Strong no', no: 'No', mixed: 'Mixed', yes: 'Yes', strong_yes: 'Strong yes' };

const PYTHON_SECTION = { id: 's_python0001', title: S.sectionPython };
const DELIVERY_SECTION = { id: 's_deliver001', title: S.sectionDelivery };

const TOPICS: TopicSpec[] = [
  {
    id: 't_check00001', title: S.checkPass, kind: 'criteria', block: 'qualify', section: null, status: 'covered', rated: false,
    level: null, signal: null, criteria: 'met', confirmed: true, result: 'passed', live_gate: 'pass',
    rationale: S.rationaleCheckPass, evidence: [{ turn_index: 3, quote: S.quoteCheckPass }], follow_ups: 0,
    depth_planned: 'minimal', depth_used: 'minimal', weight_bps: null, requirements: S.reqCheckPass, pass_rule: S.passRuleCheckPass,
    question: 'Are you able to work from our Bengaluru office three days a week?', levels: GENERAL_LEVELS, levels_source: 'general',
  },
  {
    id: 't_check00002', title: S.checkUnclear, kind: 'criteria', block: 'qualify', section: null, status: 'partial', rated: false,
    level: null, signal: null, criteria: 'unclear', confirmed: false, result: 'not_clear', live_gate: 'unclear',
    rationale: S.rationaleCheckUnclear, evidence: [], follow_ups: 1,
    depth_planned: 'probing', depth_used: 'probing', weight_bps: null, requirements: S.reqCheckUnclear, pass_rule: S.passRuleCheckUnclear,
    question: 'Do you hold a permit to work in India?', levels: GENERAL_LEVELS, levels_source: 'general',
  },
  {
    id: 't_python0001', title: S.python, kind: 'competency', block: 'core', section: PYTHON_SECTION, status: 'covered', rated: true,
    level: 4, signal: 'yes', criteria: null, confirmed: false, result: null, live_gate: null,
    rationale: S.rationalePython,
    evidence: [{ turn_index: 5, quote: S.quotePython1 }, { turn_index: 7, quote: S.quotePython2 }],
    follow_ups: 1, depth_planned: 'probing', depth_used: 'probing', weight_bps: 4000, requirements: S.reqPython, pass_rule: '',
    question: 'Tell me about a Python service you built.',
    levels: {
      strong_no: 'Cannot describe any Python work.',
      no: 'Talks about Python in general terms only.',
      mixed: 'Some real Python work, thin on detail.',
      yes: 'Clear examples of Python services and the choices behind them.',
      strong_yes: S.levelPythonStrongYes,
    },
    levels_source: 'topic',
  },
  {
    id: 't_deliver001', title: S.shipping, kind: 'competency', block: 'core', section: DELIVERY_SECTION, status: 'covered', rated: true,
    level: 3, signal: 'mixed', criteria: null, confirmed: false, result: null, live_gate: null,
    rationale: S.rationaleShipping, evidence: [{ turn_index: 9, quote: S.quoteShipping }],
    follow_ups: 0, depth_planned: 'minimal', depth_used: 'minimal', weight_bps: 3000, requirements: S.reqShipping, pass_rule: '',
    question: 'How did you ship the change?',
    levels: {
      strong_no: S.levelShippingStrongNo,
      no: 'Ships rarely and cannot say how.',
      mixed: 'Ships, with little care for risk.',
      yes: 'Ships often, with checks before and after.',
      strong_yes: 'Ships safely and can explain every step.',
    },
    levels_source: 'topic',
  },
  {
    id: 't_deliver002', title: S.skipped, kind: 'competency', block: 'core', section: DELIVERY_SECTION, status: 'skipped_time', rated: true,
    level: null, signal: null, criteria: null, confirmed: false, result: null, live_gate: null,
    rationale: null, evidence: [],
    follow_ups: 0, depth_planned: 'deep_dive', depth_used: null, weight_bps: 3000, requirements: S.reqSkipped, pass_rule: '',
    question: 'Walk me through how you would design a payments service.', levels: GENERAL_LEVELS, levels_source: 'general',
  },
];

export type Audience = 'staff' | 'shared';

export interface StructuredOptions {
  audience?: Audience;
  /** `verdict` (default), `cut_short`, `pending` (no assessment yet) or `withheld` (an appeal). */
  state?: 'verdict' | 'cut_short' | 'pending' | 'withheld';
  /** Consent withdrawn after the attempt: the transcript is hidden, rationales and quotes dropped. */
  hideWords?: boolean;
}

function topicOut(spec: TopicSpec, audience: Audience, hideWords: boolean, cutShort: boolean): Json {
  const answered = !cutShort || spec.block === 'qualify';
  const signal = answered ? spec.signal : null;
  const out: Json = {
    topic_id: spec.id,
    title: spec.title,
    kind: spec.kind,
    block: spec.block,
    section_id: spec.section?.id ?? null,
    section_title: spec.section?.title ?? null,
    status: answered ? spec.status : spec.status === 'skipped_time' ? 'skipped_time' : 'not_reached',
    rated: spec.rated,
    level: answered ? spec.level : null,
    signal,
    signal_word: signal ? SIGNAL_WORD[signal] : null,
    criteria: spec.criteria,
    confirmed: spec.confirmed,
    result: spec.result,
    live_gate: spec.live_gate,
    rationale: hideWords || !answered ? null : spec.rationale,
    evidence: hideWords || !answered ? [] : spec.evidence.map((e) => ({ ...e, outside_topic: false })),
    follow_ups: answered ? spec.follow_ups : null,
    depth_planned: spec.depth_planned,
    depth_used: answered ? spec.depth_used : null,
    flags: [],
  };
  if (audience === 'staff') {
    out.weight_bps = spec.weight_bps;
    out.requirements = spec.requirements;
    out.pass_rule = spec.pass_rule;
    out.question = spec.question;
    out.levels = spec.levels;
    out.levels_source = spec.levels_source;
  }
  return out;
}

/** The `structured` block of the review answer, as the scoring slice projects it. */
export function structuredBlock(o: StructuredOptions = {}): Json {
  const audience = o.audience ?? 'staff';
  const state = o.state ?? 'verdict';
  const hideWords = o.hideWords ?? false;
  const base: Json = {
    bot: { id: BOT_ID, name: BOT_NAME, version: 3, version_id: BOT_VERSION_ID, scorecard_sha: 'c'.repeat(64) },
    role_name: ROLE_NAME,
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
  if (state === 'withheld') return { ...base, state: 'withheld' };
  if (state === 'pending') return base;
  const cutShort = state === 'cut_short';
  const topics = TOPICS.map((spec) => topicOut(spec, audience, hideWords, cutShort));
  const section = (id: string, title: string, goal: string): Json => ({
    section_id: id,
    title,
    ...(audience === 'staff' ? { goal } : {}),
    topics: topics.filter((t) => t.section_id === id),
  });
  const skipped = topics
    .filter((t) => ['skipped_time', 'skipped_gate', 'not_reached'].includes(String(t.status)))
    .map((t) => ({ topic_id: t.topic_id, title: t.title, status: t.status }));
  return {
    ...base,
    state: cutShort ? 'cut_short' : 'verdict',
    outcome: cutShort ? 'too_little_interview' : 'scored',
    recommendation: cutShort ? null : 'hold',
    verdict_word: cutShort ? null : 'Borderline',
    overall: null,
    reasons: cutShort
      ? [{ code: 'too_little_interview', text: 'Cut short: not enough of the interview to rate' }]
      : [
          { code: 'coverage_cap', text: S.reason1 },
          { code: 'score', text: S.reason2 },
        ],
    coverage: cutShort
      ? { rated: 3, scored: 0, eligible: 3, answered: 0, pct: 0 }
      : { rated: 3, scored: 2, eligible: 3, answered: 2, pct: 67 },
    warnings: cutShort ? [] : ['runs_disagree', 'lexy_audit'],
    cut_short: cutShort,
    must_haves: topics.filter((t) => t.block === 'qualify'),
    sections: [
      section(PYTHON_SECTION.id, PYTHON_SECTION.title, S.goalPython),
      section(DELIVERY_SECTION.id, DELIVERY_SECTION.title, S.goalDelivery),
    ],
    skipped,
    audit: cutShort ? [] : [{ turn_index: 8, flags: ['date_to_candidate'] }],
    audit_note: cutShort ? null : S.auditNote,
  };
}

/** The plain assessment of a structured round as the review read projects it (`assessmentOf`). */
function structuredAssessment(o: StructuredOptions): Json | null {
  const state = o.state ?? 'verdict';
  if (state === 'pending' || state === 'withheld') return null;
  const cutShort = state === 'cut_short';
  const hide = o.hideWords ?? false;
  return {
    id: 'a-structured',
    session_id: SESSION_ID,
    recommendation: cutShort ? null : 'hold',
    raw_recommendation: cutShort ? null : 'hold',
    shown: cutShort
      ? { state: 'cut_short', recommendation: null, overall: null, source: null, has_warnings: false, qualifying_turns: null, min_turns: 8, structured: true }
      : { state: 'verdict', recommendation: 'hold', overall: null, source: 'decided', has_warnings: true, qualifying_turns: null, min_turns: 8, structured: true },
    overall_score: null,
    scoring_status: cutShort ? 'incomplete_evidence' : 'complete',
    score_scale_max: 5,
    created_at: hoursAgo(2.5),
    metric_results: TOPICS.map((spec) => ({
      metric_id: '',
      name: null,
      weight_bps: null,
      score: cutShort ? null : spec.level,
      evidence_status: !cutShort && spec.level !== null ? 'scored' : 'insufficient_evidence',
      rationale: hide || cutShort ? null : spec.rationale,
      evidence: hide || cutShort ? [] : spec.evidence,
    })),
    r1: {
      outcome: cutShort ? 'too_little_interview' : 'scored',
      valid: true,
      code: null,
      gate: { passed: true, failures: [] },
      administration_quality: null,
      agreement: { runs_agree: cutShort, disagreement: cutShort ? 0 : 1 },
      thresholds: null,
    },
  };
}

/** The whole review answer of a structured round. */
export function structuredReview(o: StructuredOptions = {}): Json {
  const state = o.state ?? 'verdict';
  const hide = o.hideWords ?? false;
  const withheld = state === 'withheld';
  const pending = state === 'pending';
  const cutShort = state === 'cut_short';
  return {
    round: round({
      recommendation: withheld || pending || cutShort ? null : 'hold',
      overall: null,
      scores_withheld: withheld,
      status: 'completed',
    }),
    candidate: CANDIDATE(ROLE_NAME),
    attempts: [
      {
        session_id: SESSION_ID,
        attempt_number: 1,
        counted: true,
        outcome: cutShort ? 'candidate_left' : 'complete',
        recording: hide ? deletedRecording() : recording(),
        persona_id: 'structured',
        persona_label: null,
        learner_name: null,
        session_status: 'completed',
        started_at: pending ? minutesAgo(32) : hoursAgo(3.5),
        ended_at: pending ? minutesAgo(2) : hoursAgo(3),
        consent_withdrawn: hide,
        transcript_hidden: hide,
        in_progress: false,
        turns: hide ? [] : STRUCTURED_TURNS,
      },
    ],
    assessment: structuredAssessment(o),
    events: [],
    phone_screening: null,
    rubric: RUBRIC,
    structured: structuredBlock(o),
  };
}

/** Who is asking, as `/api/me` answers a shared viewer (M039). */
export const SHARED_VIEWER_ME = {
  userId: 'shared-1',
  email: 'person@example.com',
  role: 'viewer' as const,
  active: true,
  principal: 'shared_viewer' as const,
};
