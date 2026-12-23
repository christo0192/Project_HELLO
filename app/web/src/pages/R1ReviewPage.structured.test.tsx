/**
 * S9 (structured Lexy bots, web runtime): the R1 review page of a structured round, and the
 * role-play review exactly as today.
 *
 * Written by the independent test writer from design v3 (1.3, 6.6, 7.3, 8, the S9 row of 9 and 9.1)
 * and the scoring slice's review projection, without the builder's code. The page is driven at the
 * network boundary: the global fetch is the API (test/lexy-bots-harness.tsx), and the review answer
 * is the API's JSON (test/r1-structured-runtime.ts). Everything is found by role, accessible name or
 * the words on the page; nothing by class or test id.
 *
 *   - ROLE-PLAY UNCHANGED. A role-play round renders the same text and makes the same requests as
 *     today, with `/api/me` saying nothing about Lexy bots and with `lexy_bots: true`. The expected
 *     text and requests were taken from this page before the change (2026-12-23).
 *   - STRUCTURED, STAFF. The verdict word with no overall number; the reasons as sent; coverage;
 *     must-have checks with their result; sections and topics, each signal in words; quotes that
 *     open the recording at their turn; skipped topics as not asked; warnings; the audit note with
 *     links to the flagged turns; requirements, pass rules, level texts, weights and goals.
 *   - SHARED VIEWER. Titles, signals, reasons and quotes; never requirements, pass rules, level
 *     texts, weights or goals, and nothing breaks without them.
 *   - STATES. Cut short (no verdict), pending, withheld on an appeal, withdrawn consent (no quote or
 *     rationale); no raw topic id or internal word in any of them.
 *   - ACCESSIBILITY. Headings in order, every control named, quotes reachable by keyboard, axe.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// ── The page under test (exists today; design 7.3, S9 row) ──
import { R1ReviewPage } from './R1ReviewPage';
// ── Test harness ──
import {
  ADMIN_ME,
  INTERVIEWER_ME,
  allByRoles,
  fail,
  installLexyApi,
  lexyAuth,
  namelessControls,
  ok,
  withFlag,
  type LexyApi,
  type MeWithFlag,
} from '../test/lexy-bots-harness';
import {
  BOT_NAME,
  ROLE_NAME,
  ROUND_ID,
  S,
  SHARED_VIEWER_ME,
  TOPIC_TITLES,
  TURN_SEC,
  VERDICT_WORDS,
  cardsOf,
  headingLevels,
  leaks,
  pageText,
  recording,
  roleplayReview,
  structuredReview,
  textItems,
  type StructuredOptions,
} from '../test/r1-structured-runtime';

vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/lexy-bots-harness')).authModuleForLexy(await importOriginal()),
);

let api: LexyApi;
let address = '';

function Address() {
  const location = useLocation();
  address = `${location.pathname}${location.search}`;
  return null;
}

function serve(body: unknown) {
  api.on('GET', '/api/interview-rounds/:id/review', ok(body));
  // An API without the integrity route: the tab is not drawn (as R1ReviewPage.test.tsx).
  api.on('GET', '/api/interview-rounds/:id/integrity', fail(404, { error: 'not_found' }));
  api.on('GET', '/api/notes/rounds/:id', ok({ notes: [] }));
  api.on('GET', '/api/notes/sessions/:id', ok({ notes: [] }));
  api.on(
    'GET',
    '/api/interview-rounds/:id/recording',
    ok({ ...recording(), url: 'https://media.example.com/r1.mp4?sig=abc', content_type: 'video/mp4', expires_in_sec: 300 }),
  );
}

/** Let every read land and every effect run. */
async function quiet() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function opened(body: unknown, me: MeWithFlag = withFlag(ADMIN_ME), search = '') {
  lexyAuth.me = me;
  serve(body);
  const view = render(
    <MemoryRouter initialEntries={[{ pathname: `/interviews/${ROUND_ID}`, search }]}>
      <Address />
      <Routes>
        <Route path="/interviews/:roundId" element={<R1ReviewPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('tablist', { name: 'R1 review sections' });
  await quiet();
  return view;
}

const structured = (o: StructuredOptions = {}) => structuredReview(o);
const overview = () => screen.getByRole('tabpanel', { name: 'Overview' });

/** Open every closed disclosure inside `root` (a level text or a requirement may sit behind one). */
async function expandAll(root: HTMLElement) {
  for (let pass = 0; pass < 3; pass += 1) {
    const closed = within(root)
      .queryAllByRole('button')
      .filter((b) => b.getAttribute('aria-expanded') === 'false');
    if (!closed.length) return;
    for (const button of closed) await userEvent.click(button);
  }
}

/** The card of a topic that says `pattern` (a title may also be named in a list elsewhere). */
function cardSaying(title: string, pattern: RegExp | string, root: HTMLElement = overview()): HTMLElement | undefined {
  return cardsOf(title, TOPIC_TITLES, root).find((card) =>
    typeof pattern === 'string' ? (card.textContent ?? '').includes(pattern) : pattern.test(pageText(card)),
  );
}

/**
 * What a screen reader reads in `root`: its text outside `aria-hidden` subtrees, and the labels
 * (`aria-label`) of elements outside them. A signal drawn only as a colour or a shape is not in it.
 */
function spokenTextOutsideHidden(root: HTMLElement): string {
  const out: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || parent.closest('[aria-hidden="true"]')) continue;
    const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text) out.push(text);
  }
  const labels = [root, ...Array.from(root.querySelectorAll('[aria-label]'))]
    .filter((el) => el.hasAttribute('aria-label') && !el.closest('[aria-hidden="true"]'))
    .map((el) => el.getAttribute('aria-label') ?? '');
  return [...out, ...labels].join(' | ');
}

/** The requests of a test, as `METHOD path?query body`, in order. */
const requests = () =>
  api.calls.map((c) => {
    const query = c.query.toString();
    return `${c.method} ${c.path}${query ? `?${query}` : ''}${c.body === null ? '' : ` ${JSON.stringify(c.body)}`}`;
  });

beforeEach(() => {
  vi.clearAllMocks();
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  address = '';
  api = installLexyApi();
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Role-play: exactly as today
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** The role-play review page's text before the change (taken 2026-12-23 from this page). */
const ROLEPLAY_TEXT: readonly string[] = [
  'R1 interviews',
  '/',
  'Ava Example',
  'Sales Program Advisor role-play,',
  'Ava Example',
  'Ended',
  '3 hours ago',
  'Sales Program Advisor',
  'Attempt 1 (counted)',
  'Recording:',
  'Ready',
  '· Kept until 1 Feb 2027',
  'Overview',
  'Briefing',
  'Resume',
  'Recording',
  'AI recommendation',
  'AI scoring of this interview. Not a hiring decision.',
  'Borderline',
  '58',
  '/100',
  'Reject',
  'Borderline',
  '45',
  'Select',
  '65',
  '100',
  'AI rubric ratings',
  'Weight, rating out of',
  '4',
  'Probing & discovery',
  '20%',
  'Good',
  '3',
  '/',
  '4',
  '3',
  'out of',
  '4',
  'Probing & discovery rationale.',
  '1',
  'T',
  '3',
  '· #:#',
  'What made you look at it now',
  'Objection handling',
  '20%',
  'Good',
  '3',
  '/',
  '4',
  '3',
  'out of',
  '4',
  'Objection handling rationale.',
  'Urgency & close',
  '20%',
  'Good',
  '3',
  '/',
  '4',
  '3',
  'out of',
  '4',
  'Urgency & close rationale.',
  'Negotiation & discount discipline',
  '20%',
  'Good',
  '3',
  '/',
  '4',
  '3',
  'out of',
  '4',
  'Negotiation & discount discipline rationale.',
  'Communication & rapport',
  '20%',
  'Good',
  '3',
  '/',
  '4',
  '3',
  'out of',
  '4',
  'Communication & rapport rationale.',
  'Check before trusting it',
  'Nothing to flag.',
  'Needs revealed',
  '0',
  'of',
  '3',
  'revealed',
  'Need 1',
  'Not revealed',
  'Need 2',
  'Not revealed',
  'Need 3',
  'Not revealed',
  'What the candidate saw',
  'Filled in a form about the Data Science course. You are the Program Advisor, calling back.',
  'List price',
  '$9,000',
  'Duration',
  '6 months',
  'Discounts',
  '$500, $1,000 or $1,500, depending on the payment plan',
  'Your goal: understand their needs, handle their concerns, and help them enrol or agree a next step.',
  'The interviewer stays in character until they say, “Let’s pause the mock call here.”',
  'The AI learner',
  'Priya Nair (AI learner)',
  'Career switcher',
  'How the interview runs',
  'Opening',
  'Lexy (AI interviewer) introduces the interview.',
  'Icebreaker',
  'A short conversation about the candidate, over by #:# into the interview.',
  'Transition',
  'Lexy sets up the role-play and takes questions. It starts only when the candidate is ready.',
  'Role-play',
  'The candidate is the Program Advisor; the AI learner is the prospective student. It runs up to #:# on its own clock, which stops during an aside. From #:# Lexy may offer to wrap up.',
  'Wrap-up',
  'Lexy asks whether the candidate has questions about the role or the next steps.',
  'Closing',
  'Lexy closes the interview.',
  'Rubric',
  'Probing & discovery',
  '20%',
  'Poor',
  ',',
  '1',
  '/4',
  'Probing & discovery level one.',
  'Average',
  ',',
  '2',
  '/4',
  'Two.',
  'Good',
  ',',
  '3',
  '/4',
  'Three.',
  'Excellent',
  ',',
  '4',
  '/4',
  'Four.',
  'Objection handling',
  '20%',
  'Poor',
  ',',
  '1',
  '/4',
  'Objection handling level one.',
  'Average',
  ',',
  '2',
  '/4',
  'Two.',
  'Good',
  ',',
  '3',
  '/4',
  'Three.',
  'Excellent',
  ',',
  '4',
  '/4',
  'Four.',
  'Urgency & close',
  '20%',
  'Poor',
  ',',
  '1',
  '/4',
  'Urgency & close level one.',
  'Average',
  ',',
  '2',
  '/4',
  'Two.',
  'Good',
  ',',
  '3',
  '/4',
  'Three.',
  'Excellent',
  ',',
  '4',
  '/4',
  'Four.',
  'Negotiation & discount discipline',
  '20%',
  'Poor',
  ',',
  '1',
  '/4',
  'Negotiation & discount discipline level one.',
  'Average',
  ',',
  '2',
  '/4',
  'Two.',
  'Good',
  ',',
  '3',
  '/4',
  'Three.',
  'Excellent',
  ',',
  '4',
  '/4',
  'Four.',
  'Communication & rapport',
  '20%',
  'Poor',
  ',',
  '1',
  '/4',
  'Communication & rapport level one.',
  'Average',
  ',',
  '2',
  '/4',
  'Two.',
  'Good',
  ',',
  '3',
  '/4',
  'Three.',
  'Excellent',
  ',',
  '4',
  '/4',
  'Four.',
  'Built services for four years.',
  'Experience',
  '4',
  'years',
  'Skills',
  'Skill:',
  'Python',
  'Resume evidence',
  'Latest role',
  'Engineer · Example Co',
  'Education',
  'BSc Computing',
  'Recording loads when you press play. The link expires.',
  '#:#',
  '/',
  '#:#',
  '1x',
  'The recording runs #:#. Ava Example took 3 turns, Lexy (AI interviewer) took 1 turn, Priya Nair (AI learner) took 2 turns. Phases: Opening from #:#, Icebreaker from #:#, Role-play from #:#, Wrap-up from #:#. 1 evidence quote and 0 logged moments are marked. The transcript beside it has every turn.',
  'Phases',
  'Ava Example',
  'Lexy (AI interviewer)',
  'Priya Nair (AI learner)',
  'Moments',
  'Hide speakers',
  'Role-play',
  'Wrap-up',
  '1',
  '#:#',
  '#:#',
  '#:#',
  '#:#',
  '#:#',
  '#:#',
  'Transcript',
  'Notes',
  'Transcript',
  '6 turns',
  'All turns',
  'Candidate only',
  'Opening',
  '#:#',
  'T',
  '0',
  'Lexy (AI interviewer)',
  'Hello, I am Lexy.',
  'Icebreaker',
  '#:#',
  'T',
  '1',
  'Ava Example',
  'Happy to be here today.',
  'Role-play',
  '#:#',
  'T',
  '2',
  'Priya Nair (AI learner)',
  'Hi, I saw your course.',
  '#:#',
  'T',
  '3',
  'Ava Example',
  'Cited ·',
  'Probing & discovery',
  'What made you look at it now',
  '?',
  '#:#',
  'T',
  '4',
  'Priya Nair (AI learner)',
  'My plant is closing.',
  'Wrap-up',
  '#:#',
  'T',
  '5',
  'Ava Example',
  'Thank you for your time.',
  'Notes',
  '0 notes',
  'Add note at',
  '#:#',
  'No notes on this attempt yet.',
];

/** The requests the role-play review page made before the change. */
const ROLEPLAY_REQUESTS: readonly string[] = [
  'GET /api/interview-rounds/44444444-4444-4444-8444-444444444444/review',
  'GET /api/interview-rounds/44444444-4444-4444-8444-444444444444/integrity',
  'GET /api/notes/rounds/44444444-4444-4444-8444-444444444444',
];

describe('a role-play round reads and asks exactly as today', () => {
  it.each([
    ['with no Lexy bots flag', ADMIN_ME],
    ['with the Lexy bots flag off', withFlag(ADMIN_ME, false)],
    ['with the Lexy bots flag on', withFlag(ADMIN_ME)],
  ])('renders the same text and makes the same requests %s', async (_when, me) => {
    await opened(roleplayReview(), me);
    expect(textItems()).toEqual(ROLEPLAY_TEXT);
    expect(requests()).toEqual(ROLEPLAY_REQUESTS);
  });

  it('asks nothing about Lexy bots for a role-play round, flag on', async () => {
    await opened(roleplayReview(), withFlag(INTERVIEWER_ME));
    expect(api.callsTo('GET', /^\/api\/r1-bots/)).toEqual([]);
    expect(api.callsTo('GET', '/api/me')).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Structured round, staff
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('a structured round, read by staff', () => {
  it('shows the verdict word even though there is no overall number', async () => {
    await opened(structured());
    const text = pageText(overview());
    expect(text).toMatch(/\bBorderline\b/);
    expect(text).not.toMatch(/\bnull\b|NaN|undefined/);
  });

  it('shows the reasons as the API sends them, never their codes', async () => {
    await opened(structured());
    const text = pageText(overview());
    expect(text).toContain(S.reason1);
    expect(text).toContain(S.reason2);
    expect(text).not.toContain('coverage_cap');
  });

  it('shows the coverage', async () => {
    await opened(structured());
    expect(pageText(overview())).toMatch(/67\s?%|\b2 of 3\b/);
  });

  it('lists each must-have check with its result in words', async () => {
    await opened(structured());
    expect(cardSaying(S.checkPass, /\bPassed\b/), 'the passed check says Passed').toBeDefined();
    expect(cardSaying(S.checkUnclear, /\bNot clear\b/i), 'the unclear check says Not clear').toBeDefined();
    expect(pageText(overview())).not.toMatch(/not_clear|\bnot_met\b/);
  });

  it('groups the main-interview topics by section, each signal said in words', async () => {
    await opened(structured());
    const text = pageText(overview());
    expect(text).toContain(S.sectionPython);
    expect(text).toContain(S.sectionDelivery);
    const python = cardSaying(S.python, S.rationalePython);
    const shipping = cardSaying(S.shipping, S.rationaleShipping);
    expect(python, 'Python depth has a card with its reason').toBeDefined();
    expect(shipping, 'Shipping work has a card with its reason').toBeDefined();
    // Not colour alone: the word is in the text a screen reader reads.
    expect(spokenTextOutsideHidden(python!)).toMatch(/\bYes\b/);
    expect(spokenTextOutsideHidden(shipping!)).toMatch(/\bMixed\b/);
    expect(text).not.toMatch(/strong_yes|strong_no/);
  });

  it('opens the recording at the turn a quote came from', async () => {
    await opened(structured());
    const python = cardSaying(S.python, S.quotePython1)!;
    expect(python, 'Python depth shows its quote').toBeDefined();
    const quote = allByRoles(['button', 'link'], new RegExp(S.quotePython1), python)[0];
    expect(quote, 'the quote is a button or a link').toBeDefined();
    await userEvent.click(quote);
    await waitFor(() => expect(address).toContain('tab=recording'));
    expect(address).toContain(`t=${TURN_SEC[5]}`);
  });

  it('offers every quote of a topic as a way to its turn', async () => {
    await opened(structured());
    const python = cardSaying(S.python, S.quotePython2)!;
    expect(allByRoles(['button', 'link'], new RegExp(S.quotePython2), python)).toHaveLength(1);
    const shipping = cardSaying(S.shipping, S.quoteShipping)!;
    const quote = allByRoles(['button', 'link'], new RegExp(S.quoteShipping), shipping)[0];
    await userEvent.click(quote);
    await waitFor(() => expect(address).toContain(`t=${TURN_SEC[9]}`));
  });

  it('reads a skipped topic as not asked', async () => {
    await opened(structured());
    expect(cardSaying(S.skipped, /not asked/i), 'System design says it was not asked').toBeDefined();
    expect(pageText(overview())).not.toContain('skipped_time');
  });

  it('says the warnings in words', async () => {
    await opened(structured());
    const text = pageText(overview());
    expect(text).toMatch(/disagree/i);
    expect(text).not.toMatch(/runs_disagree|lexy_audit/);
  });

  it('shows the audit note with a way to each flagged turn', async () => {
    await opened(structured());
    const note = within(overview()).getAllByText((_c, el) =>
      Array.from(el?.childNodes ?? []).some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').includes(S.auditNote)),
    )[0];
    expect(note).toBeDefined();
    // The nearest block around the note that offers a control; quotes of topics are not its links.
    const quotes = [S.quoteCheckPass, S.quotePython1, S.quotePython2, S.quoteShipping];
    let block: HTMLElement | null = note;
    let links: HTMLElement[] = [];
    while (block && block !== overview()) {
      links = allByRoles(['button', 'link'], /.*/, block).filter((el) => !quotes.some((q) => (el.textContent ?? '').includes(q)));
      if (links.length) break;
      block = block.parentElement;
    }
    expect(links.length, 'a link to the flagged turn sits with the note').toBeGreaterThan(0);
    await userEvent.click(links[0]);
    await waitFor(() => expect(address).toContain('tab=recording'));
    expect(address).toContain(`t=${TURN_SEC[8]}`);
  });

  it('shows what staff set: requirements, pass rules, level texts, weights and section goals', async () => {
    await opened(structured());
    await expandAll(overview());
    const text = pageText(overview());
    for (const part of [S.reqPython, S.reqShipping, S.passRuleCheckPass, S.levelPythonStrongYes, S.goalPython, S.goalDelivery]) {
      expect(text, part).toContain(part);
    }
    const python = cardSaying(S.python, S.reqPython)!;
    const shipping = cardSaying(S.shipping, S.reqShipping)!;
    expect(pageText(python)).toMatch(/\b40\s?%/);
    expect(pageText(shipping)).toMatch(/\b30\s?%/);
  });

  it('names the bot and its version', async () => {
    await opened(structured());
    const text = pageText(document.body);
    expect(text).toContain(BOT_NAME);
    expect(text).toMatch(/version 3\b|\bv3\b/i);
  });

  it('never calls the structured result a role-play', async () => {
    await opened(structured());
    expect(pageText(overview())).not.toMatch(/role-play|roleplay/i);
  });

  it('gives the role Lexy said, never the sales role-play title (header: outside the S9 file list)', async () => {
    await opened(structured());
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).not.toHaveTextContent(/Sales Program Advisor|role-play/i);
    expect(pageText(document.body)).toContain(ROLE_NAME);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Structured round, shared viewer (m11)
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('a structured round, read by a shared viewer', () => {
  it('shows titles, signals, reasons and quotes', async () => {
    await opened(structured({ audience: 'shared' }), SHARED_VIEWER_ME);
    const text = pageText(overview());
    for (const part of [S.python, S.shipping, S.checkPass, S.reason1, S.reason2, S.quotePython1, S.quoteShipping]) {
      expect(text, part).toContain(part);
    }
    expect(text).toMatch(/\bBorderline\b/);
    expect(spokenTextOutsideHidden(cardSaying(S.python, S.quotePython1)!)).toMatch(/\bYes\b/);
  });

  it('shows no requirement, pass rule, level text, weight or section goal, and no empty place for one', async () => {
    await opened(structured({ audience: 'shared' }), SHARED_VIEWER_ME);
    await expandAll(overview());
    const text = pageText(document.body);
    for (const part of [S.reqPython, S.reqShipping, S.reqCheckPass, S.passRuleCheckPass, S.levelPythonStrongYes, S.levelShippingStrongNo, S.goalPython, S.goalDelivery]) {
      expect(text, part).not.toContain(part);
    }
    // No weight figure on a topic, and no label left standing over an empty value.
    for (const title of [S.python, S.shipping, S.skipped]) {
      for (const card of cardsOf(title, TOPIC_TITLES, overview())) expect(pageText(card), title).not.toMatch(/\b\d+\s?%/);
    }
    expect(pageText(overview())).not.toMatch(/What you are looking for|Counts as a pass when|What you want to learn|\bWeight\b/i);
    expect(leaks(text)).toEqual([]);
  });

  it('asks for nothing a shared viewer may not read', async () => {
    await opened(structured({ audience: 'shared' }), SHARED_VIEWER_ME);
    expect(api.callsTo('GET', /\/integrity$/)).toEqual([]);
    expect(api.callsTo('GET', /^\/api\/r1-bots/)).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// States
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('the states of a structured round', () => {
  it('says an interview was cut short, and shows no verdict', async () => {
    await opened(structured({ state: 'cut_short' }));
    const text = pageText(overview());
    expect(text).toMatch(/cut short/i);
    expect(text).not.toMatch(VERDICT_WORDS);
    expect(text).not.toMatch(/role-play/i);
  });

  it('says the result is not ready while it is pending, and shows no verdict', async () => {
    await opened(structured({ state: 'pending' }));
    const text = pageText(overview());
    expect(text).not.toMatch(VERDICT_WORDS);
    expect(text).toMatch(/in progress|not ready|not yet|once it is ready|pending|being (scored|rated)/i);
  });

  it('withholds the result while an appeal is under review', async () => {
    await opened(structured({ state: 'withheld' }));
    const text = pageText(overview());
    expect(text).toMatch(/appeal/i);
    expect(text).not.toMatch(VERDICT_WORDS);
    expect(text).not.toContain(S.reason1);
  });

  it('shows no quote and no rationale once consent is withdrawn, and keeps the ratings', async () => {
    await opened(structured({ hideWords: true }));
    const text = pageText(document.body);
    for (const part of [S.quoteCheckPass, S.quotePython1, S.quotePython2, S.quoteShipping, S.rationalePython, S.rationaleShipping, S.rationaleCheckPass]) {
      expect(text, part).not.toContain(part);
    }
    expect(pageText(overview())).toContain(S.python);
    expect(spokenTextOutsideHidden(cardsOf(S.python, TOPIC_TITLES, overview())[0])).toMatch(/\bYes\b/);
  });

  it.each([
    ['staff, verdict', {}, withFlag(ADMIN_ME)],
    ['staff, cut short', { state: 'cut_short' }, withFlag(ADMIN_ME)],
    ['staff, pending', { state: 'pending' }, withFlag(ADMIN_ME)],
    ['staff, withheld', { state: 'withheld' }, withFlag(ADMIN_ME)],
    ['staff, consent withdrawn', { hideWords: true }, withFlag(ADMIN_ME)],
    ['shared viewer, verdict', { audience: 'shared' }, SHARED_VIEWER_ME],
    ['shared viewer, cut short', { audience: 'shared', state: 'cut_short' }, SHARED_VIEWER_ME],
  ] as Array<[string, StructuredOptions, MeWithFlag]>)('never prints a raw topic id or an internal word (%s)', async (_name, options, me) => {
    await opened(structured(options), me);
    await expandAll(overview());
    expect(leaks(pageText(document.body))).toEqual([]);
    // Nothing in snake case on the result at all.
    expect(pageText(overview())).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Accessibility
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('the structured review is accessible', () => {
  it('keeps one page heading and never skips a heading level', async () => {
    await opened(structured());
    const levels = headingLevels();
    expect(levels.filter((level) => level === 1)).toHaveLength(1);
    for (let i = 1; i < levels.length; i += 1) {
      expect(levels[i] - levels[i - 1], `heading ${i} after level ${levels[i - 1]}`).toBeLessThanOrEqual(1);
    }
  });

  it('names every control', async () => {
    await opened(structured());
    await expandAll(overview());
    expect(namelessControls(overview())).toEqual([]);
  });

  it('reaches a quote with the keyboard', async () => {
    await opened(structured());
    const python = cardSaying(S.python, S.quotePython1)!;
    const quote = allByRoles(['button', 'link'], new RegExp(S.quotePython1), python)[0];
    (document.activeElement as HTMLElement | null)?.blur();
    for (let i = 0; i < 300 && document.activeElement !== quote; i += 1) await userEvent.tab();
    expect(document.activeElement).toBe(quote);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(address).toContain(`t=${TURN_SEC[5]}`));
  });

  it('has no axe violations in the result', async () => {
    await opened(structured());
    await expect(overview()).toHaveNoViolations();
  });
});
