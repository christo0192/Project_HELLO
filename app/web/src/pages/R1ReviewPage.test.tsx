/**
 * The R1 review page: every state it can be in, what each role is offered, and how a position moves
 * between the scorecard, the strip, the player and the transcript.
 *
 * Media elements are driven by hand, as in R1RecordingPlayer.test.tsx: jsdom plays nothing, so a test
 * stubs the element's position and fires the events a browser would.
 */
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type {
  R1RecordingSummary,
  R1ReviewAssessment,
  R1ReviewAttempt,
  R1ReviewResponse,
  R1ReviewTurn,
  R1TurnPhase,
} from '../lib/r1-types';
import { R1ReviewPage } from './R1ReviewPage';
import { signedIn } from '../test/signed-in';
import type { MeResponse } from '../types';
import { installPointerEvent, pointerDown, pointerMove } from '../test/pointer';
import { rememberReturnTo, resetReturnToReplay } from '../lib/return-to';
import { readR1Integrity } from '../lib/r1-integrity';
import { NEVER_CONNECTED_HEALTH } from '../test/integrity-fixtures';
import { createAppQueryClient } from '../lib/query/client';
import { areaKeys, queryKeys, queryPrefix } from '../lib/query/keys';

const mockApi = vi.hoisted(() => ({
  getR1Review: vi.fn(),
  getR1Recording: vi.fn(),
  cancelR1PendingReject: vi.fn(),
  getMe: vi.fn(),
  listRoundNotes: vi.fn(),
  addNote: vi.fn(),
  markR1Reviewed: vi.fn(),
  unmarkR1Reviewed: vi.fn(),
  getR1Integrity: vi.fn(),
  getR1IntegrityFrame: vi.fn(),
  saveR1IntegrityReview: vi.fn(),
}));

class TestApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

vi.mock('../api', () => ({
  api: mockApi,
  ApiError: class extends Error {
    status = 0;
  },
}));

// M045 S8: the page reads who is asking from the sign-in check (`signedIn.me`), never a `getMe` of its
// own. Null stands for "not known", where the page offers no write.
vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);
afterEach(() => {
  expect(mockApi.getMe).not.toHaveBeenCalled();
});

/** An /api/me answer from the two fields these tests care about. */
const asMe = (me: { userId: string; role: MeResponse['role'] }): MeResponse => ({ email: null, active: true, ...me });

const ROUND = 'round-1';
const CANDIDATE = 'cand-1';
const START = 1_800_000_000_000;
const ME_ADMIN = asMe({ userId: 'admin-1', role: 'admin' });

const recording = (over: Partial<R1RecordingSummary> = {}): R1RecordingSummary => ({
  state: 'ready', reason: null, mode: 'single', has_video: true, started_at_ms: START, duration_ms: 1_500_000,
  camera_off_ms: 0, degraded_at_ms: null, retention_until: '2027-02-01T00:00:00.000Z', deleted_at: null, ...over,
});

const turn = (index: number, sec: number | null, speaker: 'bot' | 'candidate', phase: R1TurnPhase | null, text: string): R1ReviewTurn => ({
  turn_index: index, speaker, text, turn_started_at_ms: sec === null ? null : START + sec * 1000, is_gate: false, phase, interrupted: false,
});

const TURNS: R1ReviewTurn[] = [
  turn(0, 5, 'bot', 'opening', 'Hello, I am Dex.'),
  turn(1, 30, 'candidate', 'icebreaker', 'Happy to be here today.'),
  turn(2, 120, 'bot', 'roleplay', 'Hi, I saw your course.'),
  turn(3, 125, 'candidate', 'roleplay', 'What made you look at it now?'),
  turn(4, 200, 'bot', 'roleplay', 'My plant is closing.'),
  turn(5, 400, 'candidate', 'wrapup', 'Thank you for your time.'),
];

const attempt = (over: Partial<R1ReviewAttempt> = {}): R1ReviewAttempt => ({
  session_id: 's1', attempt_number: 1, counted: true, outcome: 'complete', recording: recording(), persona_id: 'p1_career_switcher',
  persona_label: 'Career switcher', learner_name: 'Priya Nair', session_status: 'completed', started_at: '2026-11-02T10:00:00.000Z',
  ended_at: '2026-11-02T10:30:00.000Z', consent_withdrawn: false, transcript_hidden: false, in_progress: false, turns: TURNS, ...over,
});

const METRICS = ['Probing & discovery', 'Objection handling', 'Urgency & close', 'Negotiation & discount discipline', 'Communication & rapport'];

const assessment = (over: Partial<R1ReviewAssessment> = {}): R1ReviewAssessment => ({
  id: 'a1', session_id: 's1', recommendation: 'hold', raw_recommendation: 'hold', overall_score: 58, scoring_status: 'complete',
  score_scale_max: 4, created_at: '2026-11-02T10:40:00.000Z',
  metric_results: METRICS.map((name, index) => ({
    metric_id: `m${index}`, name, weight_bps: 2000, score: 3, evidence_status: 'scored', rationale: `${name} rationale.`,
    evidence: index === 0 ? [{ turn_index: 3, quote: 'What made you look at it now' }] : [],
  })),
  r1: { outcome: 'scored', valid: true, code: null, gate: { passed: true, failures: [] }, administration_quality: { status: 'ok', failures: [] }, agreement: { runs_agree: true, disagreement: 0 }, thresholds: { advance: 65, hold: 45 } },
  ...over,
});

const review = (over: Partial<R1ReviewResponse> = {}): R1ReviewResponse => ({
  round: {
    id: ROUND, candidate_id: CANDIDATE, status: 'completed', expires_at: '2099-01-01T00:00:00.000Z', attempts_allowed: 2, attempts_counted: 1,
    recommendation: 'hold', overall: 58, status_write: null, pending_reject_until: null, scores_withheld: false, is_staff_dry_run: false,
    created_at: '2026-11-01T00:00:00.000Z', created_by: 'user-1',
  },
  candidate: {
    id: CANDIDATE, name: 'Ava Example', role_title: 'Sales Program Advisor', skills: ['Sales'], experience_years: 4,
    resume: { summary: 'Sold courses for four years.', recent_role: { title: 'Advisor', employer: 'Example Co' }, education: ['BA Economics'] },
  },
  attempts: [attempt()],
  assessment: assessment(),
  events: [{ session_id: 's1', event_type: 'need_revealed', turn_index: 4, family_id: null, need: 'H1', kind: null, created_at: null }],
  phone_screening: null,
  rubric: METRICS.map((name, index) => ({ key: `m${index}`, name, weight_bps: 2000, levels: { 1: `${name} level one.`, 2: 'Two.', 3: 'Three.', 4: 'Four.' } })),
  ...over,
});

let address = '';
function Address() {
  const location = useLocation();
  address = `${location.pathname}${location.search}`;
  return null;
}

function open(search = '', state: unknown = null) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: `/interviews/${ROUND}`, search, state }]}>
      <Address />
      <Routes>
        <Route path="/interviews/:roundId" element={<R1ReviewPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const opened = async (body: R1ReviewResponse = review(), search = '', state: unknown = null) => {
  mockApi.getR1Review.mockResolvedValue(body);
  const view = open(search, state);
  await screen.findByRole('tablist', { name: 'R1 review sections' });
  return view;
};

const tab = (name: string) => screen.getByRole('tab', { name });
const panel = (name: string) => screen.getByRole('tabpanel', { name });

interface Driven {
  currentTime: number;
  paused: boolean;
  sets: number[];
}

function drive(el: HTMLMediaElement): Driven {
  const state: Driven = { currentTime: 0, paused: true, sets: [] };
  Object.defineProperty(el, 'currentTime', { configurable: true, get: () => state.currentTime, set: (v: number) => { state.currentTime = v; state.sets.push(v); } });
  Object.defineProperty(el, 'paused', { configurable: true, get: () => state.paused });
  el.play = vi.fn(() => { state.paused = false; return Promise.resolve(); }) as unknown as HTMLMediaElement['play'];
  el.pause = vi.fn(() => { state.paused = true; }) as unknown as HTMLMediaElement['pause'];
  return state;
}

/** Press play and get the driven element, with metadata loaded. */
async function chooseSpeed(label: string) {
  await userEvent.click(screen.getByRole('button', { name: /^Speed/, expanded: false }));
  await userEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: label }));
}

async function pressPlay() {
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  const el = await waitFor(() => {
    const found = document.querySelector('video');
    expect(found).not.toBeNull();
    return found as HTMLVideoElement;
  });
  const state = drive(el);
  fireEvent.loadedMetadata(el);
  return { el, state };
}

const moveTo = (el: HTMLMediaElement, state: Driven, sec: number) => {
  state.currentTime = sec;
  fireEvent.timeUpdate(el);
};

const lit = () => [...document.querySelectorAll('[data-turn-row][aria-current="true"]')].map((row) => row.getAttribute('data-turn-row'));

beforeEach(() => {
  vi.clearAllMocks();
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  signedIn.me = ME_ADMIN;
  mockApi.getR1Recording.mockResolvedValue({ ...recording(), url: 'https://media.example.com/r1.mp4?sig=abc', content_type: 'video/mp4', expires_in_sec: 300 });
  mockApi.cancelR1PendingReject.mockResolvedValue({ ok: true, auto_status_disabled: false });
  mockApi.listRoundNotes.mockResolvedValue({ notes: [] });
  // M044: an API without the integrity route yet. The tab is not drawn.
  mockApi.getR1Integrity.mockRejectedValue(new TestApiError('not_found', 404));
  mockApi.addNote.mockImplementation((candidateId: string, note: string, anchor: Record<string, unknown>) =>
    Promise.resolve({ id: 'n-new', candidate_id: candidateId, author_id: ME_ADMIN.userId, note, created_at: '2026-11-06T09:30:00.000Z', media_ms: null, ...anchor }));
});

describe('loading and failing', () => {
  it('keeps every block at its final size while it loads', () => {
    mockApi.getR1Review.mockReturnValue(new Promise(() => undefined));
    open();
    expect(screen.getByRole('status', { name: 'Loading the R1 review' })).toBeInTheDocument();
    expect(document.querySelector('[data-review-skeleton="header"]')).not.toBeNull();
    expect(document.querySelector('[data-review-skeleton="tabs"]')).not.toBeNull();
    expect(document.querySelector('[data-review-skeleton="body"]')).not.toBeNull();
  });

  it('says what went wrong in plain words, and Retry reads again', async () => {
    mockApi.getR1Review.mockRejectedValueOnce(new TestApiError('service_unavailable', 503));
    open();
    const alert = await screen.findByRole('alert');
    expect(alert).not.toHaveTextContent('service_unavailable');
    expect(alert).toHaveTextContent(/try again/i);
    mockApi.getR1Review.mockResolvedValue(review());
    await userEvent.click(within(alert).getByRole('button', { name: /try again/i }));
    expect(await screen.findByRole('tablist', { name: 'R1 review sections' })).toBeInTheDocument();
    expect(mockApi.getR1Review).toHaveBeenCalledTimes(2);
  });

  it.each([[400, 'invalid_id'], [403, 'access_denied'], [404, 'not_found']])('shows one generic state for a %i, with nothing to retry', async (status, code) => {
    mockApi.getR1Review.mockRejectedValue(new TestApiError(code, status));
    open();
    expect(await screen.findByText('This interview is not available.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });

  it('consumes a parked sign-in return-to on mount (the review was reached)', async () => {
    resetReturnToReplay();
    rememberReturnTo('/interviews/00000000-0000-4000-8000-000000000001');
    expect(window.sessionStorage.getItem('ashby.returnTo')).not.toBeNull();
    mockApi.getR1Review.mockReturnValue(new Promise(() => undefined));
    open();
    await waitFor(() => expect(window.sessionStorage.getItem('ashby.returnTo')).toBeNull());
  });

  it('asks for the round once, by the id in the address', async () => {
    await opened();
    expect(mockApi.getR1Review).toHaveBeenCalledTimes(1);
    expect(mockApi.getR1Review).toHaveBeenCalledWith(ROUND);
  });
});

describe('the header', () => {
  it('carries the breadcrumb and the title, with the name linking to the candidate', async () => {
    await opened();
    const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(crumbs).getByRole('link', { name: 'R1 interviews' })).toHaveAttribute('href', '/interviews');
    expect(crumbs).toHaveTextContent('Ava Example');
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveTextContent('Sales Program Advisor role-play, Ava Example');
    expect(within(heading).getByRole('link', { name: 'Ava Example' })).toHaveAttribute('href', `/candidates/${CANDIDATE}?tab=r1`);
  });

  it('carries the chips: ended, role, attempt, recording and how long it is kept', async () => {
    await opened(review({ attempts: [attempt({ ended_at: new Date(Date.now() - 3 * 3_600_000).toISOString() })] }));
    const chips = screen.getByRole('list', { name: 'About this interview' });
    expect(chips).toHaveTextContent(/Ended .+ ago/);
    expect(chips).toHaveTextContent('Sales Program Advisor');
    expect(chips).toHaveTextContent('Attempt 1 (counted)');
    expect(chips).toHaveTextContent('Ready');
    expect(chips).toHaveTextContent(/Kept until/);
  });

  it('leaves out a role it does not know, rather than guessing', async () => {
    const body = review();
    body.candidate.role_title = null;
    await opened(body);
    expect(screen.getByRole('list', { name: 'About this interview' })).not.toHaveTextContent('Sales Program Advisor');
  });

  it('offers a switcher when there are two attempts, and it changes the recording', async () => {
    const second = attempt({ session_id: 's2', attempt_number: 2, turns: [turn(0, 2, 'bot', 'opening', 'Welcome back.')] });
    await opened(review({ attempts: [attempt(), second] }));
    const switcher = screen.getByRole('group', { name: 'Attempt' });
    await userEvent.click(within(switcher).getByRole('button', { name: 'Attempt 2 (retake)' }));
    expect(address).toContain('attempt=2');
    await userEvent.click(tab('Recording'));
    expect(await within(panel('Recording')).findByText('Welcome back.')).toBeInTheDocument();
    expect(within(panel('Recording')).queryByText('Hello, I am Dex.')).not.toBeInTheDocument();
  });

  it('has no feedback tab and no placeholder for one', async () => {
    await opened();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Overview', 'Briefing', 'Resume', 'Recording']);
  });
});

describe('the breadcrumb', () => {
  const PLACE = '?view=reviewed&sort=oldest&page=3&dry_runs=include';
  const crumb = () => within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByRole('link', { name: 'R1 interviews' });

  it('goes to the queue from a bare link', async () => {
    await opened();
    expect(crumb()).toHaveAttribute('href', '/interviews');
  });

  it('goes back to the view and page the row was opened from', async () => {
    await opened(review(), '', { listSearch: PLACE });
    expect(crumb()).toHaveAttribute('href', `/interviews${PLACE}`);
  });

  it.each([['a path', '//example.com'], ['a word', 'view=all'], ['a number', 7]])('takes only a query string from router state, not %s', async (_what, listSearch) => {
    await opened(review(), '', { listSearch });
    expect(crumb()).toHaveAttribute('href', '/interviews');
  });

  it('keeps the place through a change of tab, of attempt and a jump to a turn, which all replace the address', async () => {
    await opened(review({ attempts: [attempt(), attempt({ session_id: 's2', attempt_number: 2 })] }), '', { listSearch: PLACE });
    await userEvent.click(screen.getByRole('button', { name: /What made you look at it now/ }));
    await waitFor(() => expect(address).toContain('tab=recording'));
    expect(crumb()).toHaveAttribute('href', `/interviews${PLACE}`);
    await userEvent.click(within(screen.getByRole('group', { name: 'Attempt' })).getByRole('button', { name: 'Attempt 2 (retake)' }));
    await waitFor(() => expect(address).toContain('attempt=2'));
    expect(crumb()).toHaveAttribute('href', `/interviews${PLACE}`);
    await userEvent.click(tab('Briefing'));
    await waitFor(() => expect(address).toContain('tab=briefing'));
    expect(crumb()).toHaveAttribute('href', `/interviews${PLACE}`);
  });
});

describe('the address', () => {
  it('opens the tab it names, and keeps the choice in it', async () => {
    await opened(review(), '?tab=resume');
    expect(tab('Resume')).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(tab('Briefing'));
    expect(address).toContain('tab=briefing');
  });

  it('opens Overview for a tab this build does not have', async () => {
    await opened(review(), '?tab=feedback');
    expect(tab('Overview')).toHaveAttribute('aria-selected', 'true');
  });

  it('opens the named attempt', async () => {
    const second = attempt({ session_id: 's2', attempt_number: 2, turns: [turn(0, 2, 'bot', 'opening', 'Welcome back.')] });
    await opened(review({ attempts: [attempt(), second] }), '?tab=recording&attempt=2');
    expect(within(panel('Recording')).getByText('Welcome back.')).toBeInTheDocument();
  });

  it('cues the position it names, without minting a link', async () => {
    await opened(review(), '?tab=recording&t=125');
    expect(lit()).toEqual(['3']);
    expect(mockApi.getR1Recording).not.toHaveBeenCalled();
  });
});

describe('Overview, scored', () => {
  it('labels the result as AI and says it is not a decision', async () => {
    await opened();
    const result = screen.getByRole('region', { name: 'AI recommendation' });
    expect(result).toHaveTextContent('Borderline');
    expect(result).toHaveTextContent('58');
    expect(result).toHaveTextContent('Not a hiring decision');
  });

  it('draws the verdict in position and word, in its family and never crimson or orange', async () => {
    await opened();
    const mark = document.querySelector('[data-verdict-mark]')!;
    expect(mark).toHaveAttribute('data-verdict-mark', 'half');
    expect(mark).toHaveClass('text-unresolved');
    expect(mark.getAttribute('class') ?? '').not.toMatch(/voice|danger|error|wash/);
  });

  it('rates a metric row in its family: pips, word and figure, with the name in ink', async () => {
    const body = review();
    body.assessment!.metric_results = body.assessment!.metric_results.map((metric, index) => ({ ...metric, score: index === 0 ? 4 : index === 1 ? 2 : 1 }));
    await opened(body);
    const rows = within(screen.getByRole('list', { name: 'AI rubric ratings' })).getAllByRole('listitem');
    for (const [row, family, figure] of [[rows[0], 'ready', '4/4'], [rows[1], 'unresolved', '2/4'], [rows[2], 'closed', '1/4']] as const) {
      expect(within(row).getByText(figure)).toHaveClass(`text-${family}-text`);
      expect(row.querySelector('.data-fill')).toHaveClass(`bg-${family}`);
      expect(row.querySelector('.text-sm.font-semibold')).toHaveClass('text-ink');
    }
  });

  it('shows all five metric rows open, each with its rationale', async () => {
    await opened();
    const rows = screen.getByRole('list', { name: 'AI rubric ratings' });
    expect(within(rows).getAllByRole('listitem')).toHaveLength(5);
    for (const name of METRICS) expect(within(rows).getByText(`${name} rationale.`)).toBeInTheDocument();
  });

  it('marks a metric with no score as insufficient evidence, never as zero', async () => {
    const body = review();
    body.assessment!.metric_results[1] = { ...body.assessment!.metric_results[1], score: null, evidence_status: 'insufficient_evidence' };
    await opened(body);
    const insufficient = within(screen.getByRole('list', { name: 'AI rubric ratings' })).getByText('Insufficient evidence');
    expect(insufficient).toBeInTheDocument();
    // No rating to take a family from: it needs a second look.
    expect(insufficient).toHaveAttribute('data-status-badge', 'warning');
    expect(insufficient).toHaveClass('bg-warning-soft', 'text-warning-text');
  });

  it('says a provisional score is one, in the words the phone scorecard uses', async () => {
    const body = review();
    body.assessment!.scoring_status = 'incomplete_evidence';
    body.assessment!.metric_results[1] = { ...body.assessment!.metric_results[1], score: null };
    await opened(body);
    const notice = screen.getByText(/^Provisional: scored from 4 of 5 metrics/);
    expect(notice).toBeInTheDocument();
    // In the family of the "Provisional" stamp above it.
    expect(notice.closest('div')).toHaveClass('bg-warning-soft');
    expect(notice.closest('div')).not.toHaveClass('bg-surface-secondary');
    expect(notice.closest('div')?.querySelector('[aria-hidden="true"]')).toHaveClass('bg-warning');
  });

  it('opens Recording at the cited turn from a quote, and plays it (owner, 2026-12-08)', async () => {
    await opened();
    await userEvent.click(screen.getByRole('button', { name: /What made you look at it now/ }));
    expect(tab('Recording')).toHaveAttribute('aria-selected', 'true');
    expect(address).toContain('tab=recording');
    expect(address).toContain('t=125');
    expect(lit()).toEqual(['3']);
    // A quote is a jump button: it plays its turn, so the link is minted by that press.
    await waitFor(() => expect(mockApi.getR1Recording).toHaveBeenCalledTimes(1));
  });

  it('opens the attempt that was scored, not the one on screen', async () => {
    const second = attempt({ session_id: 's2', attempt_number: 2, turns: [] });
    await opened(review({ attempts: [attempt(), second] }), '?attempt=2');
    await userEvent.click(screen.getByRole('button', { name: /What made you look at it now/ }));
    expect(address).toContain('attempt=1');
    expect(within(panel('Recording')).getByText('Hello, I am Dex.')).toBeInTheDocument();
  });

  it('leaves a quote it cannot place as plain text', async () => {
    const body = review();
    body.assessment!.metric_results[0].evidence = [{ turn_index: 99, quote: 'A quote with no turn' }];
    await opened(body);
    expect(screen.getByText(/A quote with no turn/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /A quote with no turn/ })).not.toBeInTheDocument();
  });

  it('lists what to check, and nothing when every check passed', async () => {
    await opened();
    expect(screen.getByRole('region', { name: 'Check before trusting it' })).toHaveTextContent('Nothing to flag.');
  });

  it('names failed checks and a disagreement in plain words', async () => {
    const body = review();
    body.assessment!.r1 = { ...body.assessment!.r1, gate: { passed: false, failures: ['roleplay_too_short'] }, agreement: { runs_agree: false } };
    await opened(body);
    const checks = screen.getByRole('region', { name: 'Check before trusting it' });
    expect(checks).toHaveTextContent('The role-play was too short to score reliably.');
    expect(checks).toHaveTextContent('The scoring runs disagreed.');
  });

  it('labels the ratings as AI, as it does the result', async () => {
    await opened();
    expect(screen.getByRole('region', { name: 'AI rubric ratings' })).toBeInTheDocument();
  });

  it('names the attempt the result is for when there are two: the switcher looks page-wide', async () => {
    const second = attempt({ session_id: 's2', attempt_number: 2 });
    await opened(review({ attempts: [attempt(), second] }), '?attempt=2');
    expect(screen.getByRole('region', { name: 'AI recommendation' })).toHaveTextContent('This result is for Attempt 1 (counted).');
  });

  it('shows the scorecard of an attempt a later one replaced, and says it no longer stands', async () => {
    const first = attempt({ session_id: 's1' });
    const retake = attempt({ session_id: 's2', attempt_number: 2 });
    const replaced = assessment({ id: 'a-first', session_id: 's1', recommendation: 'reject', overall_score: 31, raw_recommendation: 'reject' });
    const deciding = assessment({ session_id: 's2' });
    await opened(review({ attempts: [first, retake], assessment: deciding, replaced_assessments: [replaced] }), '?attempt=1');
    const result = screen.getByRole('region', { name: 'AI recommendation' });
    expect(result).toHaveTextContent('Reject');
    expect(result).toHaveTextContent('31');
    expect(result).toHaveTextContent('This result is for Attempt 1 (counted). A later attempt replaced it as the result of this round.');
  });

  it('keeps to the deciding scorecard on the attempt that set it', async () => {
    const first = attempt({ session_id: 's1' });
    const retake = attempt({ session_id: 's2', attempt_number: 2 });
    const replaced = assessment({ id: 'a-first', session_id: 's1', recommendation: 'reject', overall_score: 31 });
    await opened(review({ attempts: [first, retake], assessment: assessment({ session_id: 's2' }), replaced_assessments: [replaced] }), '?attempt=2');
    const result = screen.getByRole('region', { name: 'AI recommendation' });
    expect(result).not.toHaveTextContent('A later attempt replaced it');
    expect(result).not.toHaveTextContent('31');
  });

  it('needs no attempt named when there is only one', async () => {
    await opened();
    expect(screen.getByRole('region', { name: 'AI recommendation' })).not.toHaveTextContent('This result is for');
  });

  it('lists the needs, revealed or not, each revealed one seeking to its turn', async () => {
    await opened();
    const needs = screen.getByRole('region', { name: 'Needs revealed' });
    expect(needs).toHaveTextContent('1 of 3 revealed');
    expect(needs).toHaveTextContent('Need 2');
    expect(within(needs).getAllByText('Not revealed')).toHaveLength(2);
    await userEvent.click(within(needs).getByRole('button', { name: /T4/ }));
    expect(tab('Recording')).toHaveAttribute('aria-selected', 'true');
    expect(lit()).toEqual(['4']);
  });

  it('counts a need whose turn is unknown as revealed, and says the turn is what is unknown', async () => {
    await opened(review({ events: [{ session_id: 's1', event_type: 'need_revealed', turn_index: null, family_id: null, need: 'H2', kind: null, created_at: null }] }));
    const needs = screen.getByRole('region', { name: 'Needs revealed' });
    expect(needs).toHaveTextContent('1 of 3 revealed');
    expect(needs).toHaveTextContent('Revealed, turn unknown');
    expect(within(needs).getAllByText('Not revealed')).toHaveLength(2);
  });

  it('checks the recording of the attempt that was scored, not the one on screen', async () => {
    const second = attempt({ session_id: 's2', attempt_number: 2, recording: recording({ has_video: false }) });
    await opened(review({ attempts: [attempt(), second] }), '?attempt=2');
    expect(screen.getByRole('region', { name: 'Check before trusting it' })).toHaveTextContent('Nothing to flag.');
  });

  it('adds one line of phone context with a link', async () => {
    await opened(review({ phone_screening: { recommendation: 'advance', overall_score: 71, created_at: '2026-10-30T00:00:00.000Z', evidence_grade: 'decision', scoring_status: 'complete' } }));
    const line = screen.getByText(/Phone screening/);
    expect(line).toHaveTextContent('Select 71 (AI)');
    expect(within(line).getByRole('link', { name: 'Open the candidate' })).toHaveAttribute('href', `/candidates/${CANDIDATE}?tab=phone`);
  });

  it('never sets a held phone score beside the verdict as a result', async () => {
    await opened(review({ phone_screening: { recommendation: 'reject', overall_score: 30, created_at: null, evidence_grade: 'insufficient', scoring_status: 'complete' } }));
    const line = screen.getByText(/Phone screening/);
    expect(line).toHaveTextContent('Held: not enough evidence (AI)');
    expect(line).not.toHaveTextContent('Reject');
    expect(line).not.toHaveTextContent('30');
  });

  it('says a provisional phone score is one', async () => {
    await opened(review({ phone_screening: { recommendation: 'reject', overall_score: 30, created_at: null, evidence_grade: 'decision', scoring_status: 'incomplete_evidence' } }));
    expect(screen.getByText(/Phone screening/)).toHaveTextContent('Reject 30, provisional (AI)');
  });

  describe('the phone line prints its verdict in that verdict family', () => {
    const phone = (over: Partial<NonNullable<R1ReviewResponse['phone_screening']>>) => ({
      recommendation: 'advance', overall_score: 71, created_at: null, evidence_grade: 'decision', scoring_status: 'complete', ...over,
    });

    it.each([
      ['advance', 71, 'Select 71', 'text-ready-text'],
      ['hold', 50, 'Borderline 50', 'text-unresolved-text'],
      ['reject', 30, 'Reject 30', 'text-closed-text'],
    ])('%s prints in its family, with the rest of the line as it was', async (recommendation, overall_score, words, shade) => {
      await opened(review({ phone_screening: phone({ recommendation, overall_score }) }));
      expect(screen.getByText(words)).toHaveClass(shade);
      expect(screen.getByText(/Phone screening/)).toHaveTextContent(`Phone screening: ${words} (AI). Open the candidate`);
      expect(screen.getByText(/Phone screening/)).toHaveClass('text-ink-secondary');
    });

    it('has no hue on a held score, whatever it was going to say', async () => {
      await opened(review({ phone_screening: phone({ evidence_grade: 'insufficient' }) }));
      expect(screen.getByText('Held: not enough evidence').className).not.toMatch(/ready|unresolved|closed/);
    });

    it('has no hue on a figure with no verdict', async () => {
      await opened(review({ phone_screening: phone({ recommendation: null, overall_score: 71 }) }));
      expect(screen.getByText('71').className).not.toMatch(/ready|unresolved|closed/);
      expect(screen.getByText(/Phone screening/)).toHaveTextContent('Phone screening: 71 (AI). Open the candidate');
    });

    it('prints the bare line when there is nothing to say', async () => {
      await opened(review({ phone_screening: phone({ recommendation: null, overall_score: null }) }));
      expect(screen.getByText(/Phone screening/)).toHaveTextContent(/^Phone screening: Open the candidate$/);
    });
  });
});

describe('Overview, in every other state', () => {
  const noResult = () => {
    expect(screen.queryByRole('region', { name: 'AI recommendation' })).not.toBeInTheDocument();
    expect(document.querySelector('[data-verdict-mark]')).toBeNull();
  };

  it('invited: when the link runs out, and no review content yet', async () => {
    await opened(review({ assessment: null, attempts: [], round: { ...review().round, status: 'invited', recommendation: null, overall: null } }));
    expect(panel('Overview')).toHaveTextContent(/Link valid until/);
    noResult();
  });

  const live = () => review({
    assessment: null,
    attempts: [attempt({ session_status: 'in_progress', ended_at: null, in_progress: true, turns: [], recording: recording({ state: 'recording', started_at_ms: null, duration_ms: null }) })],
    round: { ...review().round, status: 'in_progress', recommendation: null, overall: null },
  });

  it('in progress: says so, says when the link runs out, and shows no result', async () => {
    await opened(live());
    expect(panel('Overview')).toHaveTextContent('The interview is in progress.');
    expect(panel('Overview')).toHaveTextContent(/Link valid until/);
    noResult();
  });

  it('in progress: the header says so too', async () => {
    await opened(live());
    expect(screen.getByRole('list', { name: 'About this interview' })).toHaveTextContent('In progress');
  });

  const waiting = (over: Partial<R1ReviewAttempt> = {}) => review({
    assessment: null,
    attempts: [attempt({ counted: false, outcome: 'provider_error', session_status: 'failed', ended_at: new Date(Date.now() - 60_000).toISOString(), ...over })],
    round: { ...review().round, status: 'in_progress', attempts_counted: 0, recommendation: null, overall: null },
  });

  it('an attempt that ended uncounted: nobody is in it, and the link is still open', async () => {
    await opened(waiting());
    expect(panel('Overview')).toHaveTextContent('No interview is running.');
    expect(panel('Overview')).toHaveTextContent(/Link valid until/);
    expect(panel('Overview')).not.toHaveTextContent('in progress');
    const chips = screen.getByRole('list', { name: 'About this interview' });
    expect(chips).toHaveTextContent('Link open');
    expect(chips).not.toHaveTextContent('In progress');
    noResult();
  });

  it('a link past its expiry: nobody is told to wait on it, whatever the stored status says', async () => {
    const lapsed = waiting();
    await opened({ ...lapsed, round: { ...lapsed.round, expires_at: '2026-11-04T00:00:00.000Z' } });
    expect(panel('Overview')).toHaveTextContent('This round ended without a scored interview.');
    expect(panel('Overview')).not.toHaveTextContent(/Link valid until/);
    const chips = screen.getByRole('list', { name: 'About this interview' });
    expect(chips).toHaveTextContent('Expired');
    expect(chips).not.toHaveTextContent('Link open');
    // The tone follows the word, not the live status still stored.
    expect(within(chips).getByText('Expired')).toHaveClass('bg-closed-soft');
  });

  it('an attempt that ended uncounted: Check again sees a new start, because the page does not poll', async () => {
    await opened(waiting());
    mockApi.getR1Review.mockResolvedValue(live());
    await userEvent.click(within(panel('Overview')).getByRole('button', { name: 'Check again' }));
    expect(await within(panel('Overview')).findByText(/The interview is in progress/)).toBeInTheDocument();
  });

  it('a withdrawal in the opening reads no differently: nothing says an interview is running', async () => {
    await opened(waiting({
      outcome: 'candidate_left', consent_withdrawn: true, transcript_hidden: true, turns: [],
      recording: recording({ state: 'deleted', reason: 'consent_withdrawn', started_at_ms: null, duration_ms: null, mode: null, has_video: null, retention_until: null }),
    }));
    expect(screen.getByText('The transcript is hidden.')).toBeInTheDocument();
    expect(panel('Overview')).toHaveTextContent('No interview is running.');
    expect(panel('Overview')).not.toHaveTextContent('in progress');
  });

  it('in progress: no transcript yet, and it says why rather than that none was saved', async () => {
    await opened(live(), '?tab=recording');
    expect(panel('Recording')).toHaveTextContent('The transcript appears here once the interview ends.');
    expect(panel('Recording')).not.toHaveTextContent('No transcript lines were saved');
  });

  const scoring = () => review({
    assessment: null,
    attempts: [attempt({ ended_at: new Date(Date.now() - 60_000).toISOString() })],
    round: { ...review().round, recommendation: null, overall: null },
  });

  it('scoring: says so, and shows no result', async () => {
    await opened(scoring());
    expect(panel('Overview')).toHaveTextContent('Scoring in progress.');
    noResult();
  });

  it('scoring: Check again reads the round, and the result takes over: the page does not poll', async () => {
    await opened(scoring());
    mockApi.getR1Review.mockResolvedValue(review());
    await userEvent.click(within(panel('Overview')).getByRole('button', { name: 'Check again' }));
    expect(await screen.findByRole('region', { name: 'AI recommendation' })).toBeInTheDocument();
    expect(mockApi.getR1Review).toHaveBeenCalledTimes(2);
  });

  const stale = 'This page could not be refreshed, so it may be out of date.';

  it('a Check again that fails says so, keeps the page, and offers another try', async () => {
    await opened(scoring());
    mockApi.getR1Review.mockRejectedValueOnce(new TestApiError('service_unavailable', 503));
    await userEvent.click(within(panel('Overview')).getByRole('button', { name: 'Check again' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(stale);
    expect(alert).not.toHaveTextContent('service_unavailable');
    expect(panel('Overview')).toHaveTextContent('Scoring in progress.');

    mockApi.getR1Review.mockResolvedValue(review());
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('region', { name: 'AI recommendation' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a second failure is news again: the notice comes back rather than sit there unchanged', async () => {
    await opened(scoring());
    mockApi.getR1Review.mockRejectedValue(new TestApiError('service_unavailable', 503));
    await userEvent.click(within(panel('Overview')).getByRole('button', { name: 'Check again' }));
    const first = await screen.findByRole('alert');
    await userEvent.click(within(first).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(mockApi.getR1Review).toHaveBeenCalledTimes(3));
    const second = await screen.findByRole('alert');
    expect(second).toHaveTextContent(stale);
    expect(second).not.toBe(first);
  });

  it('a Check again that finds the round gone says so, rather than warn about an old page', async () => {
    await opened(scoring());
    mockApi.getR1Review.mockRejectedValue(new TestApiError('not_found', 404));
    await userEvent.click(within(panel('Overview')).getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('This interview is not available.')).toBeInTheDocument();
  });

  it('a round whose consent was withdrawn never says a score is coming', async () => {
    const left = attempt({
      session_status: 'failed', outcome: 'candidate_left', ended_at: new Date(Date.now() - 60_000).toISOString(), consent_withdrawn: true, transcript_hidden: true, turns: [],
      recording: recording({ state: 'deleted', reason: 'consent_withdrawn', started_at_ms: null, duration_ms: null, mode: null, has_video: null, retention_until: null }),
    });
    await opened(review({ assessment: null, attempts: [left], round: { ...review().round, recommendation: null, overall: null } }));
    expect(panel('Overview')).toHaveTextContent('This round ended without a scored interview.');
    expect(panel('Overview')).not.toHaveTextContent('Scoring in progress');
    expect(within(panel('Overview')).queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();
  });

  it('a round that scoring never reached ends the same way, a day on', async () => {
    const old = attempt({ ended_at: new Date(Date.now() - 2 * 24 * 3_600_000).toISOString() });
    await opened(review({ assessment: null, attempts: [old], round: { ...review().round, recommendation: null, overall: null } }));
    expect(panel('Overview')).toHaveTextContent('This round ended without a scored interview.');
  });

  it('closed: says the round ended with nothing to review', async () => {
    await opened(review({ assessment: null, attempts: [], round: { ...review().round, status: 'expired', recommendation: null, overall: null } }));
    expect(panel('Overview')).toHaveTextContent('This round ended without a scored interview.');
  });

  it('human review: "Not scored" with the reason, and no verdict or figure', async () => {
    const a = assessment({ recommendation: null, raw_recommendation: 'human_review', overall_score: null, r1: { ...assessment().r1, outcome: 'no_candidate_speech', valid: false } });
    await opened(review({ assessment: a, round: { ...review().round, recommendation: null, overall: null } }));
    expect(panel('Overview')).toHaveTextContent('Not scored: the candidate said too little in the scored phases.');
    expect(document.querySelector('[data-verdict-mark]')).toBeNull();
  });

  it('human review with ratings: says plainly they gave no usable result, under the AI label', async () => {
    const a = assessment({ recommendation: null, raw_recommendation: 'human_review', overall_score: null, r1: { ...assessment().r1, outcome: 'scored', valid: false, gate: { passed: false, failures: ['runs_disagree'] } } });
    await opened(review({ assessment: a, round: { ...review().round, recommendation: null, overall: null } }));
    expect(panel('Overview')).toHaveTextContent('Not scored: the interview did not pass its checks.');
    const ratings = screen.getByRole('region', { name: 'AI rubric ratings' });
    expect(ratings).toHaveTextContent('These AI ratings gave no usable result. They are here for human review only.');
    expect(within(ratings).getAllByRole('listitem')).toHaveLength(5);
  });

  it('human review with ratings: gives them no family, because the page has just disowned them', async () => {
    const a = assessment({ recommendation: null, raw_recommendation: 'human_review', overall_score: null, r1: { ...assessment().r1, outcome: 'scored', valid: false, gate: { passed: false, failures: ['runs_disagree'] } } });
    await opened(review({ assessment: a, round: { ...review().round, recommendation: null, overall: null } }));
    const ratings = screen.getByRole('list', { name: 'AI rubric ratings' });
    for (const row of within(ratings).getAllByRole('listitem')) {
      expect(within(row).getByText('Good')).toHaveClass('text-ink');
      expect(within(row).getByText('3/4')).toHaveClass('text-ink-tertiary');
      expect(row.querySelector('.data-fill')).toHaveClass('bg-info');
      expect(row.innerHTML).not.toMatch(/(?:bg|text)-(?:ready|unresolved|closed)/);
    }
  });

  it('a usable result carries no such warning', async () => {
    await opened();
    expect(panel('Overview')).not.toHaveTextContent('no usable result');
  });

  it('an appeal: the existing notices, and no score anywhere', async () => {
    await opened(review({ assessment: null, round: { ...review().round, recommendation: null, overall: null, scores_withheld: true } }));
    expect(screen.getByText('Decision use is paused — open appeal')).toBeInTheDocument();
    expect(panel('Overview')).toHaveTextContent('Scorecards are suppressed while an appeal is under review.');
    noResult();
    expect(screen.queryByRole('region', { name: 'Check before trusting it' })).not.toBeInTheDocument();
  });

  it('an appeal keeps the interview itself: the transcript still reads', async () => {
    await opened(review({ assessment: null, round: { ...review().round, recommendation: null, overall: null, scores_withheld: true } }), '?tab=recording');
    expect(within(panel('Recording')).getByText('Hello, I am Dex.')).toBeInTheDocument();
  });
});

describe('the header chips say the same as the candidate Overview', () => {
  const chip = (word: string | RegExp) =>
    within(screen.getByRole('list', { name: 'About this interview' })).getByText(word);

  it.each([
    ['cancelled', 'Cancelled', 'bg-closed-soft'],
    ['expired', 'Expired', 'bg-closed-soft'],
    ['invited', 'Link sent', 'bg-moving-soft'],
    // The API says in progress, nobody is on the call yet: still underway.
    ['in_progress', 'Link open', 'bg-moving-soft'],
  ] as const)('a %s round prints %s on %s', async (status, word, wash) => {
    await opened(review({ round: { ...review().round, status } }));
    expect(chip(word)).toHaveClass(wash);
  });

  it('prints a running attempt as in progress, underway', async () => {
    const running = attempt({ in_progress: true, ended_at: null });
    await opened(review({ round: { ...review().round, status: 'in_progress' }, attempts: [running] }));
    expect(chip('In progress')).toHaveClass('bg-moving-soft');
  });

  it.each([
    ['ready', 'bg-ready-soft'],
    ['partial', 'bg-unresolved-soft'],
    ['processing', 'bg-moving-soft'],
    ['deleted', 'bg-closed-soft'],
  ] as const)('a %s recording takes %s', async (state, wash) => {
    await opened(review({ attempts: [attempt({ recording: recording({ state }) })] }));
    expect(chip('Recording:').parentElement).toHaveClass(wash);
  });

  it('leaves a chip with no state of its own neutral', async () => {
    await opened();
    expect(chip('Sales Program Advisor')).not.toHaveClass('bg-moving-soft');
    expect(chip('Sales Program Advisor').className).toContain('--c-border-light');
    expect(chip(/^Ended /).className).toContain('--c-border-light');
  });
});

describe('a staff dry run', () => {
  it('is marked in the header and in a banner', async () => {
    await opened(review({ round: { ...review().round, is_staff_dry_run: true } }));
    expect(screen.getByRole('list', { name: 'About this interview' })).toHaveTextContent('Staff dry run');
    expect(screen.getByRole('note')).toHaveTextContent('Not used for any decision');
  });

  it('is not marked otherwise', async () => {
    await opened();
    expect(screen.queryByText('Not used for any decision')).not.toBeInTheDocument();
  });
});

describe('the R1 interview’s own status (0156)', () => {
  it.each([
    ['advanced', 'R1 status: Selected'],
    ['rejected', 'R1 status: Rejected'],
    ['pending_reject_cancelled', 'R1 status: Reject cancelled by HR'],
  ])('%s shows as a plain chip that says it is R1’s', async (write, words) => {
    await opened(review({ round: { ...review().round, status_write: write } }));
    const chip = within(screen.getByRole('list', { name: 'About this interview' })).getByText(words);
    expect(chip.className).toContain('--c-border-light');
    expect(chip).not.toHaveClass('bg-closed-soft');
    expect(chip).not.toHaveClass('bg-ready-soft');
  });

  it('says nothing for Borderline: the verdict carries it, whether automatic R1 status is on or off', async () => {
    await opened(review({ round: { ...review().round, recommendation: 'hold', status_write: 'hold_flag' } }));
    expect(screen.getByRole('list', { name: 'About this interview' })).not.toHaveTextContent(/R1 status:/);
  });

  it('says nothing for an effect not applied (automatic R1 status off)', async () => {
    await opened(review({ round: { ...review().round, recommendation: 'advance', status_write: 'flag_off' } }));
    expect(screen.getByRole('list', { name: 'About this interview' })).not.toHaveTextContent(/R1 status:/);
  });
});

describe('a pending rejection', () => {
  const pending = () => review({ round: { ...review().round, recommendation: 'reject', status_write: 'pending_reject', pending_reject_until: '2026-11-06T10:00:00.000Z', created_by: 'interviewer-1' } });

  it('stays in ink: it only follows from the AI verdict, which carries the family', async () => {
    await opened(pending());
    const tag = within(screen.getByRole('list', { name: 'About this interview' })).getByText(/R1 status: Reject pending until/);
    expect(tag.className).toContain('--c-border-light');
    expect(tag).not.toHaveClass('bg-unresolved-soft');
    expect(tag).not.toHaveClass('bg-closed-soft');
  });

  it('shows in the header, and Cancel asks first', async () => {
    await opened(pending());
    expect(screen.getByRole('list', { name: 'About this interview' })).toHaveTextContent(/R1 status: Reject pending until/);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel rejection' }));
    expect(mockApi.cancelR1PendingReject).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Cancel this pending rejection?');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep it pending' }));
    expect(mockApi.cancelR1PendingReject).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('cancels on confirm, and reads the round again', async () => {
    await opened(pending());
    await userEvent.click(screen.getByRole('button', { name: 'Cancel rejection' }));
    mockApi.getR1Review.mockResolvedValue(review());
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel the rejection' }));
    await waitFor(() => expect(mockApi.cancelR1PendingReject).toHaveBeenCalledWith(ROUND));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mockApi.getR1Review).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('list', { name: 'About this interview' })).not.toHaveTextContent(/Reject pending/);
  });

  it('shows a cancel that worked even when the re-read after it fails', async () => {
    await opened(pending());
    await userEvent.click(screen.getByRole('button', { name: 'Cancel rejection' }));
    mockApi.getR1Review.mockRejectedValue(new TestApiError('service_unavailable', 503));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel the rejection' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This page could not be refreshed, so it may be out of date.');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'About this interview' })).not.toHaveTextContent(/Reject pending/);
    expect(screen.queryByRole('button', { name: 'Cancel rejection' })).not.toBeInTheDocument();
  });

  it('says so in plain words when it was no longer pending, and refreshes', async () => {
    mockApi.cancelR1PendingReject.mockRejectedValue(new TestApiError('not_pending', 409));
    await opened(pending());
    await userEvent.click(screen.getByRole('button', { name: 'Cancel rejection' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel the rejection' }));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('This rejection is no longer pending.');
    expect(mockApi.getR1Review).toHaveBeenCalledTimes(2);
  });

  it('offers Cancel to the interviewer who sent the round, and to nobody else', async () => {
    signedIn.me = asMe({ userId: 'interviewer-1', role: 'interviewer' });
    const { unmount } = await opened(pending());
    expect(await screen.findByRole('button', { name: 'Cancel rejection' })).toBeInTheDocument();
    unmount();

    signedIn.me = asMe({ userId: 'someone-else', role: 'interviewer' });
    const other = await opened(pending());
    expect(screen.queryByRole('button', { name: 'Cancel rejection' })).not.toBeInTheDocument();
    other.unmount();

    signedIn.me = asMe({ userId: 'viewer-1', role: 'viewer' });
    await opened(pending());
    expect(screen.queryByRole('button', { name: 'Cancel rejection' })).not.toBeInTheDocument();
  });

  // Was "cannot be read": the page reads nothing of its own now; no answer held is the same unknown.
  it('offers nothing when who is asking is not known', async () => {
    signedIn.me = null;
    await opened(pending());
    expect(screen.queryByRole('button', { name: 'Cancel rejection' })).not.toBeInTheDocument();
  });

  // 0122 leaves the date on the row once the rejection lands, and a click would only answer not_pending.
  it('is over once the rejection has landed, though the date stays on the round', async () => {
    await opened(review({ round: { ...pending().round, status_write: 'rejected' } }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('list', { name: 'About this interview' })).not.toHaveTextContent(/Reject pending/);
    expect(screen.queryByRole('button', { name: 'Cancel rejection' })).not.toBeInTheDocument();
  });
});

describe('Briefing', () => {
  it('shows what the candidate saw, from the scenario card', async () => {
    await opened(review(), '?tab=briefing');
    const briefing = panel('Briefing');
    expect(briefing).toHaveTextContent('$9,000');
    expect(briefing).toHaveTextContent('6 months');
    expect(briefing).toHaveTextContent('Your goal: understand their needs');
  });

  it('shows every rubric level', async () => {
    await opened(review(), '?tab=briefing');
    const briefing = panel('Briefing');
    for (const name of METRICS) expect(within(briefing).getByText(`${name} level one.`)).toBeInTheDocument();
  });

  it('shows the phases, with the two role-play clock readings', async () => {
    await opened(review(), '?tab=briefing');
    expect(panel('Briefing')).toHaveTextContent('14:00');
    expect(panel('Briefing')).toHaveTextContent('20:00');
  });

  it('says who the learner was, and nothing of what she held back', async () => {
    await opened(review(), '?tab=briefing');
    const persona = within(panel('Briefing')).getByRole('region', { name: 'The AI learner' });
    expect(persona).toHaveTextContent('Priya Nair');
    expect(persona).toHaveTextContent('Career switcher');
  });
});

describe('Resume', () => {
  it('shows the parsed facts', async () => {
    await opened(review(), '?tab=resume');
    const resume = panel('Resume');
    expect(resume).toHaveTextContent('Sold courses for four years.');
    expect(resume).toHaveTextContent('Advisor · Example Co');
    expect(resume).toHaveTextContent('BA Economics');
    expect(resume).toHaveTextContent('Sales');
  });

  it('says so when there is none', async () => {
    const body = review();
    body.candidate = { ...body.candidate, resume: null, skills: [], experience_years: null };
    await opened(body, '?tab=resume');
    expect(panel('Resume')).toHaveTextContent('No resume on file');
  });
});

describe('Recording: the controls', () => {
  const recordingTab = () => opened(review(), '?tab=recording');

  it('mints nothing until the first play, then plays', async () => {
    await recordingTab();
    expect(mockApi.getR1Recording).not.toHaveBeenCalled();
    const { state } = await pressPlay();
    expect(mockApi.getR1Recording).toHaveBeenCalledTimes(1);
    expect(mockApi.getR1Recording).toHaveBeenCalledWith(ROUND, 's1');
    expect(state.paused).toBe(false);
  });

  it('turns Play into Pause while it plays', async () => {
    await recordingTab();
    const { el, state } = await pressPlay();
    fireEvent.play(el);
    const pause = await screen.findByRole('button', { name: 'Pause' });
    fireEvent.click(pause);
    expect(state.paused).toBe(true);
    fireEvent.pause(el);
    expect(await screen.findByRole('button', { name: 'Play' })).toBeInTheDocument();
  });

  it('skips back and forward 15 seconds', async () => {
    await recordingTab();
    const { el, state } = await pressPlay();
    moveTo(el, state, 100);
    fireEvent.click(screen.getByRole('button', { name: 'Forward 15 seconds' }));
    expect(state.currentTime).toBe(115);
    fireEvent.click(screen.getByRole('button', { name: 'Back 15 seconds' }));
    expect(state.currentTime).toBe(100);
  });

  it('moves the cued position without a link, and never mints for it', async () => {
    await recordingTab();
    fireEvent.click(screen.getByRole('button', { name: 'Forward 15 seconds' }));
    fireEvent.click(screen.getByRole('button', { name: 'Forward 15 seconds' }));
    expect(screen.getByTestId('position')).toHaveTextContent('0:30');
    expect(lit()).toEqual(['1']);
    expect(mockApi.getR1Recording).not.toHaveBeenCalled();
  });

  it('plays from the cued position', async () => {
    await opened(review(), '?tab=recording&t=200');
    const { state } = await pressPlay();
    expect(state.sets.at(-1)).toBeCloseTo(199.75);
  });

  it('skips within a recording whose length is not known yet', async () => {
    const body = review();
    body.attempts[0] = attempt({ recording: recording({ duration_ms: null }), turns: [] });
    await opened(body, '?tab=recording');
    const { el, state } = await pressPlay();
    moveTo(el, state, 40);
    fireEvent.click(screen.getByRole('button', { name: 'Forward 15 seconds' }));
    expect(state.currentTime).toBe(55);
  });

  it('never skips past either end', async () => {
    await recordingTab();
    const { el, state } = await pressPlay();
    moveTo(el, state, 5);
    fireEvent.click(screen.getByRole('button', { name: 'Back 15 seconds' }));
    expect(state.currentTime).toBe(0);
    moveTo(el, state, 1495);
    fireEvent.click(screen.getByRole('button', { name: 'Forward 15 seconds' }));
    expect(state.currentTime).toBe(1500);
  });

  it('shows the time and the length', async () => {
    await recordingTab();
    const { el, state } = await pressPlay();
    moveTo(el, state, 75);
    expect(screen.getByTestId('position')).toHaveTextContent('1:15');
    expect(screen.getByTestId('length')).toHaveTextContent('25:00');
  });

  it('offers the speeds from 0.75x to 2x, and applies one', async () => {
    await recordingTab();
    const { el } = await pressPlay();
    await userEvent.click(screen.getByRole('button', { name: /^Speed/, expanded: false }));
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent)).toEqual(['0.75x', '1x', '1.25x', '1.5x', '1.75x', '2x']);
    await userEvent.keyboard('{Escape}');
    await chooseSpeed('1.5x');
    expect(el.playbackRate).toBe(1.5);
  });

  it('mutes and sets the volume', async () => {
    await recordingTab();
    const { el } = await pressPlay();
    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
    expect(el.muted).toBe(true);
    expect(screen.getByRole('button', { name: 'Unmute' })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('slider', { name: 'Volume' }), { target: { value: '40' } });
    expect(el.volume).toBeCloseTo(0.4);
  });

  it('puts a speed, a volume and a mute chosen before the first play on the media', async () => {
    await recordingTab();
    await chooseSpeed('1.5x');
    fireEvent.change(screen.getByRole('slider', { name: 'Volume' }), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
    const { el } = await pressPlay();
    expect(el.playbackRate).toBe(1.5);
    expect(el.volume).toBeCloseTo(0.4);
    expect(el.muted).toBe(true);
  });

  it('keeps them on the fresh link a re-mint brings: a new source resets the media', async () => {
    await recordingTab();
    const { el } = await pressPlay();
    await chooseSpeed('1.25x');
    fireEvent.change(screen.getByRole('slider', { name: 'Volume' }), { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));

    mockApi.getR1Recording.mockResolvedValue({ ...recording(), url: 'https://media.example.com/r1.mp4?sig=fresh', content_type: 'video/mp4', expires_in_sec: 300 });
    fireEvent.error(el);
    await waitFor(() => expect(el.getAttribute('src')).toContain('sig=fresh'));
    el.playbackRate = 1;
    el.volume = 1;
    el.muted = false;
    fireEvent.loadedMetadata(el);
    expect(el.playbackRate).toBe(1.25);
    expect(el.volume).toBeCloseTo(0.6);
    expect(el.muted).toBe(true);
  });

  it('keeps nodownload on the video', async () => {
    await recordingTab();
    const { el } = await pressPlay();
    expect(el).toHaveAttribute('controlslist', 'nodownload');
    expect(el).not.toHaveAttribute('controls');
  });
});

describe('Recording: what the stored Google Meet video shows (M044, 0174)', () => {
  /** The API's `withMeetVideo` with 0174's file facts (recording/summary.ts). */
  const meet = (over: Record<string, unknown> = {}) =>
    review({ attempts: [attempt({ recording: recording({ meet_video: 'ready', meet_video_content: 'mixed_single', meet_video_width: 1280, meet_video_height: 720, ...(over as Partial<R1RecordingSummary>) }) })] });
  const player = () => screen.getByRole('group', { name: 'Recording player' });
  const LINE = /This video|Only one person|Stored/;
  const callsMade = () => Object.entries(mockApi).map(([name, fn]) => [name, fn.mock.calls.length]);

  it('says the candidate only, in words, after the controls and in the reading order, with no stored size', async () => {
    await opened(meet({ meet_video_content: 'composite_source' }), '?tab=recording');
    const line = within(player()).getByText('This video shows the candidate only.');
    expect(line).toHaveTextContent(/^This video shows the candidate only\.$/);
    expect(line.tagName).toBe('P');
    // In the reading order: after Play and the strip, never only a colour or an icon.
    const play = within(player()).getByRole('button', { name: 'Play' });
    expect(play.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line).not.toHaveAttribute('aria-hidden');
  });

  it('says only one person was on camera for the call\'s own file with one camera, and not who', async () => {
    await opened(meet(), '?tab=recording');
    const line = within(player()).getByText('Only one person was on camera in this call.');
    expect(line).toHaveTextContent(/^Only one person was on camera in this call\.$/);
  });

  it('says plainly, and without blame, that other people may appear in a whole-call video', async () => {
    await opened(meet({ meet_video_content: 'mixed_multi' }), '?tab=recording');
    expect(within(player()).getByText(
      'This video is not limited to the candidate: other people in the call may appear in it. A version showing the candidate only was not made.',
    )).toBeInTheDocument();
  });

  it('says the lower quality of the candidate-only file built from the smaller parts, and never a size', async () => {
    await opened(meet({ meet_video_content: 'composite_360' }), '?tab=recording');
    expect(within(player()).getByText('This video shows the candidate only, at lower quality.')).toBeInTheDocument();
    expect(within(player()).queryByText(/Stored/)).not.toBeInTheDocument();
  });

  it('draws no line at all for an unknown word, and still renders', async () => {
    await opened(meet({ meet_video_content: 'gallery_later' }), '?tab=recording');
    expect(within(player()).getByRole('button', { name: 'Play' })).toBeInTheDocument();
    expect(within(player()).queryByText(LINE)).not.toBeInTheDocument();
    expect(player().querySelector('[data-meet-video-line]')).toBeNull();
  });

  it('draws nothing more and asks for nothing more without the word: every interview today', async () => {
    const today = await opened(review({ attempts: [attempt({ recording: recording({ meet_video: 'ready' }) })] }), '?tab=recording');
    await waitFor(() => expect(mockApi.listRoundNotes).toHaveBeenCalled());
    expect(within(player()).queryByText(LINE)).not.toBeInTheDocument();
    expect(player().querySelector('[data-meet-video-line]')).toBeNull();
    const todayCalls = callsMade();
    today.unmount();

    vi.clearAllMocks();
    await opened(meet(), '?tab=recording');
    await waitFor(() => expect(mockApi.listRoundNotes).toHaveBeenCalled());
    // The line is read from the summary the page already has: no read of its own, and no mint.
    expect(callsMade()).toEqual(todayCalls);
    expect(mockApi.getR1Recording).not.toHaveBeenCalled();
  });
});

describe('Recording: bringing focus in', () => {
  const picture = () => document.querySelector('[data-r1-recording-state]') as HTMLElement;

  it('lands on Play when the tab is pressed, so K and Space answer at once', async () => {
    await opened();
    await userEvent.click(tab('Recording'));
    const play = screen.getByRole('button', { name: 'Play' });
    expect(play).toHaveFocus();
    fireEvent.keyDown(play, { key: 'k' });
    await waitFor(() => expect(mockApi.getR1Recording).toHaveBeenCalledTimes(1));
  });

  it('leaves the arrow keys with the tabs', async () => {
    await opened(review(), '?tab=resume');
    tab('Resume').focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(tab('Recording')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Recording')).toHaveFocus();
  });

  it('does not take focus from the attempt switcher', async () => {
    const second = attempt({ session_id: 's2', attempt_number: 2, turns: [turn(0, 2, 'bot', 'opening', 'Welcome back.')] });
    await opened(review({ attempts: [attempt(), second] }));
    await userEvent.click(tab('Recording'));
    const next = within(screen.getByRole('group', { name: 'Attempt' })).getByRole('button', { name: 'Attempt 2 (retake)' });
    await userEvent.click(next);
    expect(screen.getByRole('button', { name: 'Play' })).not.toHaveFocus();
  });

  it('plays and pauses from a click on the picture', async () => {
    await opened(review(), '?tab=recording');
    fireEvent.click(picture());
    const el = await waitFor(() => {
      const found = document.querySelector('video');
      expect(found).not.toBeNull();
      return found as HTMLVideoElement;
    });
    const state = drive(el);
    fireEvent.loadedMetadata(el);
    expect(state.paused).toBe(false);
    fireEvent.click(el);
    expect(state.paused).toBe(true);
    fireEvent.click(el);
    expect(state.paused).toBe(false);
  });

  it('takes focus into the panel from that click, so the keys answer after it', async () => {
    await opened(review(), '?tab=recording');
    await userEvent.click(picture());
    expect(screen.getByRole('group', { name: 'Recording player' })).toHaveFocus();
  });

  it('takes neither Try again nor the error block for the picture', async () => {
    mockApi.getR1Recording.mockRejectedValueOnce(new TestApiError('service_unavailable', 503));
    await opened(review(), '?tab=recording');
    fireEvent.click(picture());
    const alert = await within(panel('Recording')).findByRole('alert');
    expect(mockApi.getR1Recording).toHaveBeenCalledTimes(1);
    fireEvent.click(within(alert).getByText(/Could not load/));
    expect(mockApi.getR1Recording).toHaveBeenCalledTimes(1);
    fireEvent.click(within(alert).getByRole('button', { name: /^Try again/ }));
    await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
    expect(mockApi.getR1Recording).toHaveBeenCalledTimes(2);
  });
});

describe('Recording: when the media fails', () => {
  const minted = (sig: string) => ({ ...recording(), url: `https://media.example.com/r1.mp4?sig=${sig}`, content_type: 'video/mp4', expires_in_sec: 300 });

  /** Play, then two errors inside 30 s: the player drops the element. */
  async function dropped() {
    mockApi.getR1Recording.mockResolvedValueOnce(minted('one')).mockResolvedValueOnce(minted('two'));
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    fireEvent.play(el);
    await screen.findByRole('button', { name: 'Pause' });
    moveTo(el, state, 100);
    fireEvent.error(el);
    await waitFor(() => expect(el.getAttribute('src')).toContain('sig=two'));
    fireEvent.loadedMetadata(el);
    fireEvent.error(el);
    return within(panel('Recording')).findByRole('alert');
  }

  it('goes back to Play when the element is dropped: it never sends its pause', async () => {
    await dropped();
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();
  });

  it('plays again from the button after Try again, at the same place', async () => {
    const alert = await dropped();
    fireEvent.click(within(alert).getByRole('button', { name: /^Try again/ }));
    const el = await waitFor(() => {
      const found = document.querySelector('video');
      expect(found).not.toBeNull();
      return found as HTMLVideoElement;
    });
    const state = drive(el);
    fireEvent.loadedMetadata(el);
    expect(state.currentTime).toBe(100);
    expect(state.paused).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(state.paused).toBe(false);
  });

  it('decides from the media, not from the button: a media that stopped silently plays on a press of Pause', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    fireEvent.play(el);
    state.paused = true;
    fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
    expect(state.paused).toBe(false);
  });

  it('keeps the clicked moment through a failed first load: Try again, then Play, starts at that turn', async () => {
    mockApi.getR1Recording.mockRejectedValueOnce(new TestApiError('service_unavailable', 503));
    await opened(review(), '?tab=recording');
    fireEvent.click(screen.getByRole('button', { name: /^Play from 2:05/ }));
    const alert = await within(panel('Recording')).findByRole('alert');
    expect(screen.getByTestId('position')).toHaveTextContent('2:05');
    fireEvent.click(within(alert).getByRole('button', { name: /^Try again/ }));
    const el = await waitFor(() => {
      const found = document.querySelector('video');
      expect(found).not.toBeNull();
      return found as HTMLVideoElement;
    });
    const state = drive(el);
    fireEvent.loadedMetadata(el);
    expect(state.sets).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(state.sets).toEqual([124.75]);
    expect(state.paused).toBe(false);
    expect(screen.getByTestId('position')).toHaveTextContent('2:05');
    expect(lit()).toEqual(['3']);
  });

  it('skips from the reader\'s place after that, not from the start of the media', async () => {
    mockApi.getR1Recording.mockRejectedValueOnce(new TestApiError('service_unavailable', 503));
    await opened(review(), '?tab=recording');
    fireEvent.click(screen.getByRole('button', { name: /^Play from 2:05/ }));
    const alert = await within(panel('Recording')).findByRole('alert');
    fireEvent.click(within(alert).getByRole('button', { name: /^Try again/ }));
    await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Forward 15 seconds' }));
    expect(screen.getByTestId('position')).toHaveTextContent('2:20');
  });
});

describe('Recording: the keyboard', () => {
  const inside = () => screen.getByRole('button', { name: 'Forward 15 seconds' });

  it('plays and pauses on K and Space, from anywhere in the player', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    fireEvent.play(el);
    fireEvent.keyDown(inside(), { key: 'k' });
    expect(state.paused).toBe(true);
    fireEvent.pause(el);
    fireEvent.keyDown(screen.getByRole('group', { name: 'Recording player' }), { key: ' ' });
    expect(state.paused).toBe(false);
  });

  it('leaves Space to a button a keyboard user has focused: one press is one action', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    fireEvent.play(el);
    inside().focus();
    fireEvent.keyDown(inside(), { key: ' ' });
    expect(state.paused).toBe(false);
  });

  it('takes Space after a button was pressed with the pointer: it pauses, and the page does not scroll', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    fireEvent.play(el);
    // A mouse press: the pointer lands on it first, and the click leaves focus on it.
    fireEvent.pointerDown(inside());
    fireEvent.click(inside());
    inside().focus();
    const event = createEvent.keyDown(inside(), { key: ' ' });
    fireEvent(inside(), event);
    expect(state.paused).toBe(true);
    expect(event.defaultPrevented).toBe(true);
  });

  it('takes Space from anywhere on the page while Recording is open, but not from a text field', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    fireEvent.play(el);
    fireEvent.keyDown(document.body, { key: ' ' });
    expect(state.paused).toBe(true);
    fireEvent.pause(el);
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search the transcript' }), { key: ' ' });
    expect(state.paused).toBe(true);
  });

  it('skips 15 seconds on J and L, and 5 on the arrows', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    moveTo(el, state, 100);
    fireEvent.keyDown(inside(), { key: 'l' });
    expect(state.currentTime).toBe(115);
    fireEvent.keyDown(inside(), { key: 'j' });
    expect(state.currentTime).toBe(100);
    fireEvent.keyDown(inside(), { key: 'ArrowRight' });
    expect(state.currentTime).toBe(105);
    fireEvent.keyDown(inside(), { key: 'ArrowLeft' });
    expect(state.currentTime).toBe(100);
  });

  it('changes the speed on [ and ]', async () => {
    await opened(review(), '?tab=recording');
    const { el } = await pressPlay();
    fireEvent.keyDown(inside(), { key: ']' });
    expect(el.playbackRate).toBe(1.25);
    fireEvent.keyDown(inside(), { key: '[' });
    fireEvent.keyDown(inside(), { key: '[' });
    expect(el.playbackRate).toBe(0.75);
    fireEvent.keyDown(inside(), { key: '[' });
    expect(el.playbackRate).toBe(0.75);
  });

  it('leaves its keys to the speed list: arrows there move the list, not the recording', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    moveTo(el, state, 100);
    fireEvent.keyDown(screen.getByRole('button', { name: /^Speed/ }), { key: 'ArrowRight' });
    fireEvent.keyDown(screen.getByRole('button', { name: /^Speed/ }), { key: 'k' });
    expect(state.currentTime).toBe(100);
    expect(state.paused).toBe(false);
  });

  it('takes no key from the transcript search, or with a modifier held', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    moveTo(el, state, 100);
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search the transcript' }), { key: 'l' });
    expect(state.currentTime).toBe(100);
    fireEvent.keyDown(inside(), { key: 'l', ctrlKey: true });
    expect(state.currentTime).toBe(100);
  });
});

describe('Recording: seeking from the transcript', () => {
  const timecode = (label: string) => screen.getByRole('button', { name: new RegExp(`^Play from ${label}`) });

  it('makes the timecode the button, and leaves the words selectable', async () => {
    await opened(review(), '?tab=recording');
    const words = screen.getByText('Hi, I saw your course.');
    expect(words.closest('button')).toBeNull();
    expect(timecode('2:00')).toBeInTheDocument();
  });

  it('mints on the first click and lands just before the turn', async () => {
    await opened(review(), '?tab=recording');
    fireEvent.click(timecode('2:05'));
    const el = await waitFor(() => {
      const found = document.querySelector('video');
      expect(found).not.toBeNull();
      return found as HTMLVideoElement;
    });
    const state = drive(el);
    fireEvent.loadedMetadata(el);
    expect(state.sets).toEqual([124.75]);
    expect(state.paused).toBe(false);
  });

  it('lights the clicked row at once, and holds it through the lead-in', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    fireEvent.click(timecode('2:05'));
    expect(lit()).toEqual(['3']);
    // The lead-in: by the highlight rule this position belongs to the row before.
    moveTo(el, state, 124.75);
    expect(lit()).toEqual(['3']);
    moveTo(el, state, 125);
    expect(lit()).toEqual(['3']);
    // Past the start the rule is back, and the row after can take over.
    moveTo(el, state, 200);
    expect(lit()).toEqual(['4']);
  });

  it('keeps a click that lands the moment new rows commit, before that render has settled', async () => {
    const pending = { ...review().round, recommendation: 'reject' as const, status_write: 'pending_reject' as const, pending_reject_until: '2026-11-06T10:00:00.000Z' };
    await opened(review({ round: pending }), '?tab=recording');
    const { el, state } = await pressPlay();

    // A re-read brings a row the page did not have.
    mockApi.getR1Review.mockResolvedValue(review({ attempts: [attempt({ turns: [...TURNS, turn(6, 500, 'bot', 'closing', 'Goodbye for now.')] })] }));

    // React runs a render's passive effects in a later task, so a click queued behind that render lands
    // between the two. A mutation observer is a microtask: this click lands there every time.
    const watcher = new MutationObserver(() => {
      const row = document.querySelector<HTMLButtonElement>('button[aria-label^="Play from 8:20"]');
      if (!row) return;
      watcher.disconnect();
      row.click();
    });
    watcher.observe(document.body, { childList: true, subtree: true });
    onTestFinished(() => watcher.disconnect());

    await userEvent.click(screen.getByRole('button', { name: 'Cancel rejection' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel the rejection' }));
    await screen.findByText('Goodbye for now.');
    await waitFor(() => expect(state.sets.at(-1)).toBe(499.75));

    // The lead-in: by the highlight rule this position belongs to the row before, so only a hold that
    // survived the commit keeps the clicked row lit.
    moveTo(el, state, 499.75);
    expect(lit()).toEqual(['6']);
  });

  it('ends the hold on a scrub out of the lead-in', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    fireEvent.click(timecode('2:05'));
    moveTo(el, state, 40);
    expect(lit()).toEqual(['1']);
  });

  it('lets no row stay lit when the click failed', async () => {
    mockApi.getR1Recording.mockRejectedValue(new TestApiError('service_unavailable', 503));
    await opened(review(), '?tab=recording');
    fireEvent.click(timecode('2:05'));
    expect(lit()).toEqual(['3']);
    await within(panel('Recording')).findByRole('alert');
    expect(lit()).toEqual([]);
  });

  it('ignores the position while a seek is on its way', async () => {
    await opened(review(), '?tab=recording');
    fireEvent.click(timecode('2:05'));
    const el = await waitFor(() => {
      const found = document.querySelector('video');
      expect(found).not.toBeNull();
      return found as HTMLVideoElement;
    });
    const state = drive(el);
    moveTo(el, state, 0);
    expect(lit()).toEqual(['3']);
  });

  it('takes a quote to the media when it is already loaded, and holds the row through the lead-in', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    await userEvent.click(tab('Overview'));
    await userEvent.click(screen.getByRole('button', { name: /What made you look at it now/ }));
    expect(state.currentTime).toBe(124.75);
    moveTo(el, state, 124.75);
    expect(lit()).toEqual(['3']);
  });

  it('seeks from an evidence tick on the strip', async () => {
    await opened(review(), '?tab=recording');
    const { state } = await pressPlay();
    fireEvent.click(screen.getByRole('button', { name: /^Evidence 1/ }));
    expect(state.currentTime).toBe(124.75);
    expect(lit()).toEqual(['3']);
  });

  it('seeks from a logged moment on the strip', async () => {
    await opened(review(), '?tab=recording');
    const { state } = await pressPlay();
    fireEvent.click(screen.getByRole('button', { name: /^Need 1 revealed/ }));
    expect(state.currentTime).toBe(199.75);
  });

  it('a recording with no stored start is placed from its first turn: "≈" on every time, and each still plays', async () => {
    const body = review();
    body.attempts[0] = attempt({ recording: recording({ started_at_ms: null }) });
    await opened(body, '?tab=recording');
    expect(screen.getByText('Times in this call (≈) are estimated from its first turn, so playback can start a moment early or late.')).toBeInTheDocument();
    // The first turn, at 5 s, is the file's start: the turn at 125 s plays at about 2:00.
    const estimated = screen.getByRole('button', { name: 'Play from about 2:00, turn 3' });
    expect(estimated).toHaveTextContent('≈2:00');
    fireEvent.click(estimated);
    const el = await waitFor(() => {
      const found = document.querySelector('video');
      expect(found).not.toBeNull();
      return found as HTMLVideoElement;
    });
    const state = drive(el);
    fireEvent.loadedMetadata(el);
    expect(state.sets).toEqual([119.75]);
    expect(state.paused).toBe(false);
  });

  it('says nothing is estimated when the recording has its start', async () => {
    await opened(review(), '?tab=recording');
    expect(screen.queryByText(/are estimated from its first turn/)).not.toBeInTheDocument();
    expect(timecode('2:05')).not.toHaveTextContent('≈');
  });

  it('marks a turn with no time plainly, and offers no button for it', async () => {
    const body = review();
    body.attempts[0].turns = [turn(0, null, 'bot', 'opening', 'A line with no time.')];
    await opened(body, '?tab=recording');
    expect(screen.queryByRole('button', { name: /^Play from/ })).not.toBeInTheDocument();
    expect(screen.getByText('No time')).toBeInTheDocument();
  });
});

describe('Recording: dragging the strip', () => {
  const rail = () => screen.getByRole('slider', { name: 'Position in the recording' });
  const position = () => screen.getByTestId('position').textContent;
  const sized = () => {
    rail().getBoundingClientRect = () => ({ left: 0, width: 1500, top: 0, height: 100, right: 1500, bottom: 100, x: 0, y: 0, toJSON: () => ({}) });
  };

  beforeEach(installPointerEvent);

  it('moves only the clock while dragging, holds off the media, and seeks once where it is let go', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    sized();
    // 1 px is 1 s on a 1500 s scale.
    pointerDown(rail(), 300);
    expect(position()).toBe('5:00');
    moveTo(el, state, 40);
    expect(position()).toBe('5:00');
    pointerMove(rail(), 600);
    fireEvent.pointerUp(rail(), { pointerId: 1, pointerType: 'mouse', clientX: 600 });
    expect(state.sets.at(-1)).toBe(600);
    expect(position()).toBe('10:00');
    expect(rail()).toHaveAttribute('aria-valuetext', '10 minutes of 25 minutes');
  });

  it('puts the position back when the drag is given up, and seeks nothing', async () => {
    await opened(review(), '?tab=recording');
    const { state } = await pressPlay();
    sized();
    const before = state.sets.length;
    pointerDown(rail(), 300);
    fireEvent.keyDown(rail(), { key: 'Escape' });
    expect(position()).toBe('0:00');
    expect(state.sets).toHaveLength(before);
  });

  it('a press on the strip plays from there, minting the link when there is none (owner, 2026-12-08)', async () => {
    await opened(review(), '?tab=recording');
    sized();
    pointerDown(rail(), 300);
    fireEvent.pointerUp(rail(), { pointerId: 1, pointerType: 'mouse', clientX: 300 });
    expect(position()).toBe('5:00');
    await waitFor(() => expect(mockApi.getR1Recording).toHaveBeenCalledTimes(1));
    const el = await waitFor(() => {
      const found = document.querySelector('video');
      expect(found).not.toBeNull();
      return found as HTMLVideoElement;
    });
    const state = drive(el);
    fireEvent.loadedMetadata(el);
    await waitFor(() => expect(state.sets).toEqual([300]));
  });

  it('a key on the strip steps the position only, and mints nothing', async () => {
    await opened(review(), '?tab=recording');
    fireEvent.keyDown(rail(), { key: 'ArrowRight' });
    expect(position()).toBe('0:05');
    expect(mockApi.getR1Recording).not.toHaveBeenCalled();
  });
});

describe('Recording: the transcript panel', () => {
  it('names each speaker, AI as AI', async () => {
    await opened(review(), '?tab=recording');
    const transcript = screen.getByRole('region', { name: 'Transcript' });
    expect(within(transcript).getAllByText('Lexy (AI interviewer)').length).toBeGreaterThan(0);
    expect(within(transcript).getAllByText('Priya Nair (AI learner)').length).toBeGreaterThan(0);
    expect(within(transcript).getAllByText('Ava Example').length).toBeGreaterThan(0);
  });

  it('labels a turn by the stored voice where there is one', async () => {
    const body = review();
    body.attempts[0].turns = [{ ...turn(0, 5, 'bot', 'aside', 'I really have to go soon.'), ai_voice: 'learner' }];
    await opened(body, '?tab=recording');
    expect(document.querySelector('[data-turn-row="0"]')).toHaveTextContent('Priya Nair (AI learner)');
  });

  it('draws a talk bar where an end is stored, and a tick everywhere else', async () => {
    const body = review();
    body.attempts[0].turns = [
      { ...turn(0, 5, 'candidate', 'roleplay', 'Timed end.'), turn_ended_at_ms: START + 20_000 },
      turn(1, 30, 'candidate', 'roleplay', 'No end.'),
      { ...turn(2, 40, 'bot', 'roleplay', 'A cut line.'), turn_ended_at_ms: START + 60_000, interrupted: true },
    ];
    await opened(body, '?tab=recording');
    expect(document.querySelectorAll('[data-talk-bar]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-turn-tick]')).toHaveLength(2);
  });

  it('falls back to "AI learner"', async () => {
    const body = review();
    body.attempts[0].learner_name = null;
    await opened(body, '?tab=recording');
    expect(within(screen.getByRole('region', { name: 'Transcript' })).getAllByText('AI learner').length).toBeGreaterThan(0);
  });

  it('divides the transcript by phase', async () => {
    await opened(review(), '?tab=recording');
    const dividers = [...document.querySelectorAll('[data-phase-divider]')].map((d) => d.textContent);
    expect(dividers).toEqual(['Opening', 'Icebreaker', 'Role-play', 'Wrap-up']);
  });

  it('labels a cited turn with its metric and highlights the words', async () => {
    await opened(review(), '?tab=recording');
    const row = document.querySelector('[data-turn-row="3"]') as HTMLElement;
    expect(row).toHaveTextContent('Cited · Probing & discovery');
    expect(row.querySelector('mark')).toHaveTextContent('What made you look at it now');
  });

  it('says when a turn was cut off', async () => {
    const body = review();
    body.attempts[0].turns = [{ ...turn(0, 5, 'bot', 'roleplay', 'I was saying'), interrupted: true }];
    await opened(body, '?tab=recording');
    expect(document.querySelector('[data-turn-row="0"]')).toHaveTextContent('Cut off');
  });

  it('searches the words, and says how many it found', async () => {
    await opened(review(), '?tab=recording');
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search the transcript' }), 'plant');
    expect(screen.getByText('My plant is closing.')).toBeInTheDocument();
    expect(screen.queryByText('Hello, I am Dex.')).not.toBeInTheDocument();
    expect(screen.getByText('1 of 6 turns')).toBeInTheDocument();
  });

  it('says when nothing matched', async () => {
    await opened(review(), '?tab=recording');
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search the transcript' }), 'zebra');
    expect(screen.getByText('No turn matches.')).toBeInTheDocument();
  });

  it('filters to the candidate', async () => {
    await opened(review(), '?tab=recording');
    await userEvent.click(screen.getByRole('button', { name: 'Candidate only' }));
    expect(screen.getByText('Happy to be here today.')).toBeInTheDocument();
    expect(screen.queryByText('Hello, I am Dex.')).not.toBeInTheDocument();
  });

  it('stops following when the reader scrolls, and Back to current brings them back', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    moveTo(el, state, 40);
    expect(screen.queryByRole('button', { name: 'Back to current' })).not.toBeInTheDocument();
    const scroller = screen.getByRole('region', { name: 'Transcript turns' });
    fireEvent.wheel(scroller);
    const back = await screen.findByRole('button', { name: 'Back to current' });
    scroller.scrollTop = 0;
    fireEvent.click(back);
    expect(screen.queryByRole('button', { name: 'Back to current' })).not.toBeInTheDocument();
  });

  it('follows again from a row the reader plays', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    moveTo(el, state, 40);
    fireEvent.wheel(screen.getByRole('region', { name: 'Transcript turns' }));
    await screen.findByRole('button', { name: 'Back to current' });
    fireEvent.click(screen.getByRole('button', { name: /^Play from 2:05/ }));
    expect(screen.queryByRole('button', { name: 'Back to current' })).not.toBeInTheDocument();
  });
});

describe('Recording: notes', () => {
  const note = (over: Record<string, unknown> = {}) => ({
    id: 'n1', candidate_id: CANDIDATE, author_id: ME_ADMIN.userId, note: 'Good recovery on the price.', created_at: '2026-11-05T09:30:00.000Z',
    round_id: ROUND, session_id: 's1', media_ms: 200_000, ...over,
  });
  const seeded = (notes: unknown[]) => mockApi.listRoundNotes.mockResolvedValue({ notes });
  const notesTab = () => tab('Notes');
  const openNotes = () => userEvent.click(notesTab());
  const notesRegion = () => screen.getByRole('region', { name: 'Notes' });
  const addButton = () => within(notesRegion()).findByRole('button', { name: /^Add note/ });
  const textbox = () => within(notesRegion()).getByRole('textbox');
  const save = () => within(notesRegion()).getByRole('button', { name: 'Save note' });

  it('sits beside the transcript, which stays the one shown first', async () => {
    await opened(review(), '?tab=recording');
    const tabs = within(screen.getByRole('tablist', { name: 'Transcript and notes' })).getAllByRole('tab');
    expect(tabs.map((item) => item.textContent)).toEqual(['Transcript', 'Notes']);
    expect(tab('Transcript')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Transcript' })).toBeInTheDocument();
    await openNotes();
    expect(notesRegion()).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Transcript' })).not.toBeInTheDocument();
  });

  it('asks for the round\'s notes once, by the round', async () => {
    await opened(review(), '?tab=recording');
    await waitFor(() => expect(mockApi.listRoundNotes).toHaveBeenCalledWith(ROUND));
    await openNotes();
    expect(mockApi.listRoundNotes).toHaveBeenCalledTimes(1);
  });

  it('says so when an attempt has none', async () => {
    await opened(review(), '?tab=recording');
    await openNotes();
    expect(await within(notesRegion()).findByText('No notes on this attempt yet.')).toBeInTheDocument();
  });

  it('shows who wrote a note and when, and the words as they were typed', async () => {
    seeded([note({ note: 'Line one\nLine two' }), note({ id: 'n2', author_id: '9c0d1111-0000-4000-8000-000000000000', media_ms: 300_000 })]);
    await opened(review(), '?tab=recording');
    await openNotes();
    const rows = await waitFor(() => {
      const found = [...document.querySelectorAll('[data-note-row]')];
      expect(found).toHaveLength(2);
      return found as HTMLElement[];
    });
    expect(rows[0]).toHaveTextContent('You');
    expect(rows[0].querySelector('time')).toHaveAttribute('dateTime', '2026-11-05T09:30:00.000Z');
    expect(rows[0].querySelector('time')?.textContent).toMatch(/2026/);
    expect(within(rows[0]).getByText(/Line one/).textContent).toBe('Line one\nLine two');
    expect(rows[1]).toHaveTextContent('Reviewer 9c0d');
  });

  it('never calls a note AI, in the tab or on the strip', async () => {
    seeded([note()]);
    await opened(review(), '?tab=recording');
    await openNotes();
    const region = notesRegion();
    await within(region).findByText('Good recovery on the price.');
    expect(region).not.toHaveTextContent(/\bAI\b/);
    expect(screen.getByRole('button', { name: 'Note, 3:20' }).getAttribute('aria-label')).not.toMatch(/\bAI\b/);
  });

  it('adds a note at the playhead, and draws its tick', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    moveTo(el, state, 462);
    await openNotes();
    await userEvent.click(await within(notesRegion()).findByRole('button', { name: 'Add note at 7:42' }));
    await userEvent.type(textbox(), 'Good recovery.');
    await userEvent.click(save());
    await waitFor(() => expect(mockApi.addNote).toHaveBeenCalledWith(CANDIDATE, 'Good recovery.', { round_id: ROUND, session_id: 's1', media_ms: 462_000 }));
    expect(await within(notesRegion()).findByText('Good recovery.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Note, 7:42' })).toBeInTheDocument();
    expect(screen.getByText('Note added at 7:42.')).toBeInTheDocument();
  });

  it('follows the playhead on the button without any render of its own', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    await openNotes();
    const button = await addButton();
    moveTo(el, state, 61);
    expect(button).toHaveTextContent('Add note at 1:01');
    moveTo(el, state, 125);
    expect(button).toHaveTextContent('Add note at 2:05');
  });

  it('keeps the moment it was pressed at while the reader types and the call plays on', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    moveTo(el, state, 100);
    await openNotes();
    await userEvent.click(await addButton());
    expect(within(notesRegion()).getByLabelText('Note at 1:40')).toBe(textbox());
    moveTo(el, state, 130);
    await userEvent.type(textbox(), 'Words.');
    await userEvent.click(save());
    await waitFor(() => expect(mockApi.addNote).toHaveBeenCalledWith(CANDIDATE, 'Words.', expect.objectContaining({ media_ms: 100_000 })));
  });

  it('takes the note where the reader has cued, before anything has played', async () => {
    await opened(review(), '?tab=recording&t=125');
    await openNotes();
    expect(await addButton()).toHaveTextContent('Add note at 2:05');
    expect(mockApi.getR1Recording).not.toHaveBeenCalled();
  });

  it('puts the reader in the box, and back on the button afterwards', async () => {
    await opened(review(), '?tab=recording');
    await openNotes();
    await userEvent.click(await addButton());
    expect(textbox()).toHaveFocus();
    await userEvent.click(within(notesRegion()).getByRole('button', { name: 'Cancel' }));
    expect(await addButton()).toHaveFocus();
  });

  it('sends nothing for an empty note', async () => {
    await opened(review(), '?tab=recording');
    await openNotes();
    await userEvent.click(await addButton());
    expect(save()).toBeDisabled();
    await userEvent.type(textbox(), '   ');
    expect(save()).toBeDisabled();
    expect(mockApi.addNote).not.toHaveBeenCalled();
  });

  it('bounds the words at what the API takes', async () => {
    await opened(review(), '?tab=recording');
    await openNotes();
    await userEvent.click(await addButton());
    expect(textbox()).toHaveAttribute('maxLength', '2000');
  });

  it('saves once, whatever a double press does: an append-only note cannot be taken back', async () => {
    let finish: (value: unknown) => void = () => undefined;
    mockApi.addNote.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await opened(review(), '?tab=recording');
    await openNotes();
    await userEvent.click(await addButton());
    await userEvent.type(textbox(), 'Once.');
    const button = save();
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.submit(button.closest('form') as HTMLFormElement);
    expect(mockApi.addNote).toHaveBeenCalledTimes(1);
    await act(async () => { finish(note({ note: 'Once.' })); });
  });

  it('keeps the words when a save fails, says so plainly, and Try again saves them', async () => {
    mockApi.addNote.mockRejectedValueOnce(new TestApiError('service_unavailable', 503));
    await opened(review(), '?tab=recording');
    await openNotes();
    await userEvent.click(await addButton());
    await userEvent.type(textbox(), 'Keep me.');
    await userEvent.click(save());
    const alert = await within(notesRegion()).findByRole('alert');
    expect(alert).toHaveTextContent('This note was not saved. Your words are still here.');
    expect(alert).not.toHaveTextContent('service_unavailable');
    expect(textbox()).toHaveValue('Keep me.');
    await userEvent.click(within(alert).getByRole('button', { name: /try again/i }));
    expect(await within(notesRegion()).findByText('Keep me.')).toBeInTheDocument();
    expect(mockApi.addNote).toHaveBeenCalledTimes(2);
    expect(within(notesRegion()).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says plainly when the notes cannot be read, offers no box to write in, and Try again reads again', async () => {
    mockApi.listRoundNotes.mockRejectedValueOnce(new TestApiError('service_unavailable', 503));
    await opened(review(), '?tab=recording');
    await openNotes();
    const alert = await within(notesRegion()).findByRole('alert');
    expect(alert).toHaveTextContent('These notes could not be read.');
    expect(alert).not.toHaveTextContent('service_unavailable');
    expect(within(notesRegion()).queryByRole('button', { name: /^Add note/ })).not.toBeInTheDocument();
    seeded([note()]);
    await userEvent.click(within(alert).getByRole('button', { name: /try again/i }));
    expect(await within(notesRegion()).findByText('Good recovery on the price.')).toBeInTheDocument();
    expect(await addButton()).toBeInTheDocument();
    expect(mockApi.listRoundNotes).toHaveBeenCalledTimes(2);
  });

  it('keeps the rest of the page working when the notes cannot be read', async () => {
    mockApi.listRoundNotes.mockRejectedValue(new TestApiError('service_unavailable', 503));
    await opened(review(), '?tab=recording');
    expect(screen.getByRole('region', { name: 'Transcript' })).toHaveTextContent('Hello, I am Dex.');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('seeks from a note\'s timecode, lights the turn there, and leaves play or pause alone', async () => {
    seeded([note()]);
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    await openNotes();
    const button = await within(notesRegion()).findByRole('button', { name: /^Go to 3:20/ });
    const wasPaused = state.paused;
    (el.play as ReturnType<typeof vi.fn>).mockClear();
    (el.pause as ReturnType<typeof vi.fn>).mockClear();
    await userEvent.click(button);
    expect(state.currentTime).toBe(200);
    expect(state.paused).toBe(wasPaused);
    expect(el.play).not.toHaveBeenCalled();
    expect(el.pause).not.toHaveBeenCalled();
    expect(lit()).toEqual(['4']);
    expect(screen.getByTestId('position')).toHaveTextContent('3:20');
  });

  it('cues a note before anything has played, mints nothing, and Play starts from there', async () => {
    seeded([note({ media_ms: 210_500 })]);
    await opened(review(), '?tab=recording');
    await openNotes();
    await userEvent.click(await within(notesRegion()).findByRole('button', { name: /^Go to 3:30/ }));
    expect(mockApi.getR1Recording).not.toHaveBeenCalled();
    expect(screen.getByTestId('position')).toHaveTextContent('3:30');
    const { el, state } = await pressPlay();
    fireEvent.canPlay(el);
    await waitFor(() => expect(state.sets).toContain(210.5));
  });

  it('seeks from its tick on the strip, and opens the note', async () => {
    seeded([note()]);
    await opened(review(), '?tab=recording');
    const { state } = await pressPlay();
    expect(tab('Transcript')).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(await screen.findByRole('button', { name: 'Note, 3:20' }));
    expect(state.currentTime).toBe(200);
    expect(notesTab()).toHaveAttribute('aria-selected', 'true');
    expect(notesRegion()).toHaveTextContent('Good recovery on the price.');
  });

  it('counts the notes in the words beside the strip', async () => {
    seeded([note(), note({ id: 'n2', media_ms: 300_000 })]);
    await opened(review(), '?tab=recording');
    await screen.findByRole('button', { name: 'Note, 5:00' });
    expect(within(screen.getByRole('group', { name: 'Call strip' })).getByText(/2 notes are marked/)).toBeInTheDocument();
  });

  it('shows each attempt its own notes and ticks', async () => {
    seeded([note(), note({ id: 'n2', session_id: 's2', note: 'On the retake.', media_ms: 1000 })]);
    const second = attempt({ session_id: 's2', attempt_number: 2, turns: [turn(0, 2, 'bot', 'opening', 'Welcome back.')] });
    await opened(review({ attempts: [attempt(), second] }), '?tab=recording&attempt=1');
    await openNotes();
    expect(await within(notesRegion()).findByText('Good recovery on the price.')).toBeInTheDocument();
    expect(within(notesRegion()).queryByText('On the retake.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Note, 0:01' })).not.toBeInTheDocument();
  });

  it('writes a note to the attempt on screen', async () => {
    const second = attempt({ session_id: 's2', attempt_number: 2, turns: [turn(0, 2, 'bot', 'opening', 'Welcome back.')] });
    await opened(review({ attempts: [attempt(), second] }), '?tab=recording&attempt=2');
    await openNotes();
    await userEvent.click(await addButton());
    await userEvent.type(textbox(), 'Retake.');
    await userEvent.click(save());
    await waitFor(() => expect(mockApi.addNote).toHaveBeenCalledWith(CANDIDATE, 'Retake.', expect.objectContaining({ session_id: 's2' })));
  });

  it('prints a note with no time plainly, with no seek and no tick', async () => {
    seeded([note({ media_ms: null })]);
    await opened(review(), '?tab=recording');
    await openNotes();
    expect(await within(notesRegion()).findByText('No time')).toBeInTheDocument();
    expect(within(notesRegion()).queryByRole('button', { name: /^Go to/ })).not.toBeInTheDocument();
    expect(document.querySelector('[data-note-flag]')).toBeNull();
  });

  it('with nothing to play, a note is the attempt\'s, and carries no time', async () => {
    seeded([note()]);
    await opened(review({ attempts: [attempt({ recording: recording({ state: 'none', started_at_ms: null, duration_ms: null }) })] }), '?tab=recording');
    await openNotes();
    await within(notesRegion()).findByText('Good recovery on the price.');
    expect(within(notesRegion()).queryByRole('button', { name: /^Go to/ })).not.toBeInTheDocument();
    await userEvent.click(await within(notesRegion()).findByRole('button', { name: 'Add note' }));
    await userEvent.type(textbox(), 'No recording here.');
    await userEvent.click(save());
    await waitFor(() => expect(mockApi.addNote).toHaveBeenCalledWith(CANDIDATE, 'No recording here.', { round_id: ROUND, session_id: 's1' }));
  });

  it('offers a viewer the notes, and no way to write one', async () => {
    signedIn.me = asMe({ userId: 'viewer-1', role: 'viewer' });
    seeded([note()]);
    await opened(review(), '?tab=recording');
    await openNotes();
    await within(notesRegion()).findByText('Good recovery on the price.');
    expect(within(notesRegion()).queryByRole('button', { name: /^Add note/ })).not.toBeInTheDocument();
  });

  it('offers an interviewer the box: reaching this page means they own the candidate', async () => {
    signedIn.me = asMe({ userId: 'interviewer-1', role: 'interviewer' });
    await opened(review(), '?tab=recording');
    await openNotes();
    expect(await addButton()).toBeInTheDocument();
  });

  // Was "cannot be read": the page reads nothing of its own now; no answer held is the same unknown.
  it('offers no write when who is asking is not known', async () => {
    signedIn.me = null;
    seeded([note()]);
    await opened(review(), '?tab=recording');
    await openNotes();
    await within(notesRegion()).findByText('Good recovery on the price.');
    expect(within(notesRegion()).queryByRole('button', { name: /^Add note/ })).not.toBeInTheDocument();
  });

  it('leaves the arrow keys with the tabs: one press changes the tab and does not skip the recording', async () => {
    await opened(review(), '?tab=recording');
    const { state } = await pressPlay();
    state.currentTime = 100;
    state.sets.length = 0;
    fireEvent.keyDown(tab('Transcript'), { key: 'ArrowRight' });
    expect(notesTab()).toHaveAttribute('aria-selected', 'true');
    expect(state.sets).toEqual([]);
  });

  it('keeps the player\'s keys out of the box while a note is typed', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    moveTo(el, state, 100);
    state.sets.length = 0;
    await openNotes();
    await userEvent.click(await addButton());
    (el.play as ReturnType<typeof vi.fn>).mockClear();
    await userEvent.type(textbox(), 'kjl [[ ]');
    expect(textbox()).toHaveValue('kjl [ ]');
    expect(el.play).not.toHaveBeenCalled();
    expect(state.sets).toEqual([]);
  });

  it('stays on the tab the reader chose when the page is read again', async () => {
    seeded([note()]);
    await opened(review(), '?tab=recording');
    await openNotes();
    await within(notesRegion()).findByText('Good recovery on the price.');
    await userEvent.click(tab('Overview'));
    await userEvent.click(tab('Recording'));
    expect(notesTab()).toHaveAttribute('aria-selected', 'true');
  });

  it('takes no typing while a save is on its way, so no word is lost after it', async () => {
    let finish: (value: unknown) => void = () => undefined;
    mockApi.addNote.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await opened(review(), '?tab=recording');
    await openNotes();
    await userEvent.click(await addButton());
    await userEvent.type(textbox(), 'First thought');
    await userEvent.click(save());
    await waitFor(() => expect(textbox()).toHaveAttribute('readOnly'));
    await userEvent.type(textbox(), ' and a second one');
    expect(textbox()).toHaveValue('First thought');
    expect(mockApi.addNote).toHaveBeenCalledWith(CANDIDATE, 'First thought', expect.anything());
    await act(async () => { finish(note({ id: 'n9', note: 'First thought' })); });
    expect(await within(notesRegion()).findByText('First thought')).toBeInTheDocument();
  });

  it('gives the box back for typing when a save fails', async () => {
    mockApi.addNote.mockRejectedValueOnce(new TestApiError('service_unavailable', 503));
    await opened(review(), '?tab=recording');
    await openNotes();
    await userEvent.click(await addButton());
    await userEvent.type(textbox(), 'Keep me');
    await userEvent.click(save());
    await within(notesRegion()).findByRole('alert');
    expect(textbox()).not.toHaveAttribute('readOnly');
    await userEvent.type(textbox(), ' and more');
    expect(textbox()).toHaveValue('Keep me and more');
  });

  describe('a moment that names a row, with Notes left open', () => {
    const transcriptShown = () => {
      expect(tab('Transcript')).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('region', { name: 'Transcript' })).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Notes' })).not.toBeInTheDocument();
    };

    it('brings the transcript back for a quote on Overview, so the lit row is in view', async () => {
      await opened(review(), '?tab=recording');
      await openNotes();
      await userEvent.click(tab('Overview'));
      await userEvent.click(screen.getByRole('button', { name: /What made you look at it now/ }));
      await waitFor(() => expect(lit()).toEqual(['3']));
      transcriptShown();
    });

    it('brings it back for an evidence box on the strip', async () => {
      await opened(review(), '?tab=recording');
      await openNotes();
      await userEvent.click(screen.getByRole('button', { name: /^Evidence 1,/ }));
      await waitFor(() => expect(lit()).toEqual(['3']));
      transcriptShown();
    });

    it('brings it back for a logged tick on the strip', async () => {
      await opened(review(), '?tab=recording');
      await openNotes();
      await userEvent.click(screen.getByRole('button', { name: /^Need 1 revealed/ }));
      await waitFor(() => expect(lit()).toEqual(['4']));
      transcriptShown();
    });

    it('stays on Notes for a note\'s own flag', async () => {
      seeded([note()]);
      await opened(review(), '?tab=recording');
      await openNotes();
      await userEvent.click(await screen.findByRole('button', { name: 'Note, 3:20' }));
      expect(notesTab()).toHaveAttribute('aria-selected', 'true');
    });

    it('keeps the words in the box, one tab away', async () => {
      await opened(review(), '?tab=recording');
      await openNotes();
      await userEvent.click(await addButton());
      await userEvent.type(textbox(), 'Half a thought');
      await userEvent.click(screen.getByRole('button', { name: /^Evidence 1,/ }));
      transcriptShown();
      await openNotes();
      expect(textbox()).toHaveValue('Half a thought');
    });
  });

  describe('moving between attempts', () => {
    const second = () => attempt({ session_id: 's2', attempt_number: 2, turns: [turn(0, 2, 'bot', 'opening', 'Welcome back.')] });
    const two = () => review({ attempts: [attempt(), second()] });
    const goTo = (name: string) => userEvent.click(within(screen.getByRole('group', { name: 'Attempt' })).getByRole('button', { name }));
    const FIRST = 'Attempt 1 (counted)';
    const RETAKE = 'Attempt 2 (retake)';

    /** The first attempt, with a note half written at 3:20. */
    async function writing(words: string) {
      await opened(two(), '?tab=recording&attempt=1&t=200');
      await openNotes();
      await userEvent.click(await addButton());
      await userEvent.type(textbox(), words);
    }

    it('brings an unsaved note back with its attempt, at the second it was pinned', async () => {
      await writing('A long thought.');
      await goTo(RETAKE);
      expect(within(notesRegion()).queryByRole('textbox')).not.toBeInTheDocument();
      expect(await addButton()).toBeInTheDocument();
      await goTo(FIRST);
      expect(textbox()).toHaveValue('A long thought.');
      expect(within(notesRegion()).getByLabelText('Note at 3:20')).toBe(textbox());
      await userEvent.click(save());
      await waitFor(() => expect(mockApi.addNote).toHaveBeenCalledWith(CANDIDATE, 'A long thought.', { round_id: ROUND, session_id: 's1', media_ms: 200_000 }));
    });

    it('keeps each attempt\'s draft apart', async () => {
      await writing('On the first.');
      await goTo(RETAKE);
      await userEvent.click(await addButton());
      await userEvent.type(textbox(), 'On the retake.');
      await goTo(FIRST);
      expect(textbox()).toHaveValue('On the first.');
      await goTo(RETAKE);
      expect(textbox()).toHaveValue('On the retake.');
    });

    it('keeps the words when a quote from the other attempt is what moved the page', async () => {
      await opened(review({ attempts: [second(), attempt()] }), '?tab=recording&attempt=1');
      await openNotes();
      await userEvent.click(await addButton());
      await userEvent.type(textbox(), 'Before the quote.');
      await userEvent.click(tab('Overview'));
      await userEvent.click(screen.getByRole('button', { name: /What made you look at it now/ }));
      await waitFor(() => expect(lit()).toEqual(['3']));
      await goTo('Attempt 2 (counted)');
      await openNotes();
      expect(textbox()).toHaveValue('Before the quote.');
    });

    it('leaves the reader\'s focus alone when the box comes back', async () => {
      await writing('Words.');
      await goTo(RETAKE);
      await goTo(FIRST);
      expect(textbox()).not.toHaveFocus();
      expect(within(screen.getByRole('group', { name: 'Attempt' })).getByRole('button', { name: FIRST })).toHaveFocus();
    });

    it('stays on Notes, for someone comparing what was written on each', async () => {
      seeded([note(), note({ id: 'n2', session_id: 's2', note: 'On the retake.', media_ms: 1000 })]);
      await opened(two(), '?tab=recording&attempt=1');
      await openNotes();
      await goTo(RETAKE);
      expect(notesTab()).toHaveAttribute('aria-selected', 'true');
      expect(await within(notesRegion()).findByText('On the retake.')).toBeInTheDocument();
    });

    it('forgets a draft the reader cancelled', async () => {
      await writing('Never mind.');
      await userEvent.click(within(notesRegion()).getByRole('button', { name: 'Cancel' }));
      await goTo(RETAKE);
      await goTo(FIRST);
      expect(within(notesRegion()).queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('forgets a draft once it is saved', async () => {
      await writing('Saved.');
      await userEvent.click(save());
      expect(await within(notesRegion()).findByText('Saved.')).toBeInTheDocument();
      await goTo(RETAKE);
      await goTo(FIRST);
      expect(within(notesRegion()).queryByRole('textbox')).not.toBeInTheDocument();
    });

    describe('with a save still on its way', () => {
      /** A save that stays out until the test ends it, pressed on the first attempt. */
      async function saving(words: string) {
        const out: { finish: (value: unknown) => void; fail: (reason: unknown) => void } = { finish: () => undefined, fail: () => undefined };
        mockApi.addNote.mockReturnValueOnce(new Promise((resolve, reject) => { out.finish = resolve; out.fail = reject; }));
        await writing(words);
        await userEvent.click(save());
        return out;
      }
      const saved = (words: string) => note({ id: 'n9', note: words });
      const rows = () => within(notesRegion()).queryAllByText(/^Saved here\.$/);

      it('shows the box the reader comes back to as saving, and never offers the words a second time', async () => {
        const out = await saving('Once only.');
        await goTo(RETAKE);
        await goTo(FIRST);
        expect(textbox()).toHaveValue('Once only.');
        expect(textbox()).toHaveAttribute('readOnly');
        expect(save()).toBeDisabled();
        expect(within(notesRegion()).getByRole('button', { name: 'Cancel' })).toBeDisabled();
        fireEvent.submit(save().closest('form') as HTMLFormElement);
        expect(mockApi.addNote).toHaveBeenCalledTimes(1);
        await act(async () => { out.finish(saved('Once only.')); });
      });

      it('gives the words back, and says so, when that save fails after the reader has moved on', async () => {
        const out = await saving('Not lost.');
        await goTo(RETAKE);
        await act(async () => { out.fail(new TestApiError('service_unavailable', 503)); });
        await goTo(FIRST);
        expect(textbox()).toHaveValue('Not lost.');
        expect(within(notesRegion()).getByRole('alert')).toHaveTextContent('This note was not saved. Your words are still here.');
      });

      it('says so on the box the reader is back at, when the save fails after they return', async () => {
        const out = await saving('Not lost.');
        await goTo(RETAKE);
        await goTo(FIRST);
        await act(async () => { out.fail(new TestApiError('service_unavailable', 503)); });
        expect(textbox()).toHaveValue('Not lost.');
        expect(textbox()).not.toHaveAttribute('readOnly');
        const alert = within(notesRegion()).getByRole('alert');
        expect(alert).toHaveTextContent('This note was not saved. Your words are still here.');
        await userEvent.click(within(alert).getByRole('button', { name: /try again/i }));
        expect(await within(notesRegion()).findByText('Not lost.')).toBeInTheDocument();
        expect(mockApi.addNote).toHaveBeenCalledTimes(2);
        expect(within(notesRegion()).queryByRole('textbox')).not.toBeInTheDocument();
      });

      it('lists the note, flags it and says so, when the save lands after the reader is back and the read has answered', async () => {
        const out = await saving('Saved here.');
        await goTo(RETAKE);
        await goTo(FIRST);
        await within(notesRegion()).findByText('0 notes');
        await act(async () => { out.finish(saved('Saved here.')); });
        expect(rows()).toHaveLength(1);
        expect(within(notesRegion()).getByText('1 note')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Note, 3:20' })).toBeInTheDocument();
        expect(screen.getByText('Note added at 3:20.')).toBeInTheDocument();
        expect(within(notesRegion()).queryByRole('textbox')).not.toBeInTheDocument();
      });

      it('leaves the reader\'s focus where it went when that save lands', async () => {
        const out = await saving('Saved here.');
        await goTo(RETAKE);
        await goTo(FIRST);
        await act(async () => { out.finish(saved('Saved here.')); });
        expect(within(screen.getByRole('group', { name: 'Attempt' })).getByRole('button', { name: FIRST })).toHaveFocus();
      });

      it('lists the note on the attempt it was written on, and only there, when it lands while the reader is away', async () => {
        const out = await saving('Saved here.');
        await goTo(RETAKE);
        await act(async () => { out.finish(saved('Saved here.')); });
        expect(rows()).toHaveLength(0);
        await goTo(FIRST);
        expect(await within(notesRegion()).findByText('Saved here.')).toBeInTheDocument();
        expect(within(notesRegion()).queryByRole('textbox')).not.toBeInTheDocument();
      });

      it('counts a note once when the read that follows it has it too', async () => {
        const out = await saving('Saved here.');
        await goTo(RETAKE);
        await act(async () => { out.finish(saved('Saved here.')); });
        seeded([saved('Saved here.')]);
        await goTo(FIRST);
        await within(notesRegion()).findByText('Saved here.');
        expect(rows()).toHaveLength(1);
        expect(within(notesRegion()).getByText('1 note')).toBeInTheDocument();
      });
    });

    it('keeps a note saved while the read is still out, though the read answers without it', async () => {
      await writing('Saved here.');
      await goTo(RETAKE);
      let answer: (value: unknown) => void = () => undefined;
      mockApi.listRoundNotes.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      await goTo(FIRST);
      expect(within(notesRegion()).getByText('Loading notes…')).toBeInTheDocument();
      await userEvent.click(save());
      await screen.findByText('Note added at 3:20.');
      await act(async () => { answer({ notes: [] }); });
      expect(await within(notesRegion()).findByText('Saved here.')).toBeInTheDocument();
      expect(within(notesRegion()).getByText('1 note')).toBeInTheDocument();
    });
  });

  describe('a recording with no stored length', () => {
    const unknownLength = () => review({ attempts: [attempt({ recording: recording({ duration_ms: null }) })] });

    it('goes to a note pinned past the last turn, before the media has loaded', async () => {
      seeded([note({ media_ms: 430_000 })]);
      await opened(unknownLength(), '?tab=recording');
      await openNotes();
      await userEvent.click(await within(notesRegion()).findByRole('button', { name: /^Go to 7:10/ }));
      expect(screen.getByTestId('position')).toHaveTextContent('7:10');
      expect(mockApi.getR1Recording).not.toHaveBeenCalled();
    });

    it('plays from there', async () => {
      seeded([note({ media_ms: 430_000 })]);
      await opened(unknownLength(), '?tab=recording');
      await openNotes();
      await userEvent.click(await within(notesRegion()).findByRole('button', { name: /^Go to 7:10/ }));
      const { el, state } = await pressPlay();
      fireEvent.canPlay(el);
      await waitFor(() => expect(state.sets).toContain(430));
    });

    it('draws the scale out to the note, so its flag sits on the strip and not past it', async () => {
      seeded([note({ media_ms: 430_000 }), note({ id: 'n2', media_ms: 415_000 })]);
      await opened(unknownLength(), '?tab=recording');
      const flag = await screen.findByRole('button', { name: 'Note, 6:55' });
      expect(parseFloat(flag.style.left)).toBeCloseTo((415 / 430) * 100, 3);
      expect(screen.getByRole('slider', { name: 'Position in the recording' })).toHaveAttribute('aria-valuemax', '430');
    });
  });
});

describe('Recording: following', () => {
  const scroller = () => screen.getByRole('region', { name: 'Transcript turns' });
  const back = () => screen.queryByRole('button', { name: 'Back to current' });

  async function following() {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    moveTo(el, state, 40);
  }

  it('stops on a scrollbar drag, which sends nothing but `scroll`', async () => {
    await following();
    scroller().scrollTop = 500;
    fireEvent.scroll(scroller());
    expect(await screen.findByRole('button', { name: 'Back to current' })).toBeInTheDocument();
  });

  it('keeps following through a `scroll` of its own', async () => {
    await following();
    fireEvent.scroll(scroller());
    expect(back()).not.toBeInTheDocument();
  });

  it('stops on a press in the words: selecting text must not be pulled away', async () => {
    await following();
    fireEvent.pointerDown(screen.getByText('Hi, I saw your course.'));
    expect(await screen.findByRole('button', { name: 'Back to current' })).toBeInTheDocument();
  });

  it('does not flash Back to current on a press of a timecode', async () => {
    await following();
    fireEvent.pointerDown(screen.getByRole('button', { name: /^Play from 2:05/ }));
    expect(back()).not.toBeInTheDocument();
  });
});

describe('Recording: the strip in words', () => {
  const words = () => document.querySelector('[data-call-strip] figcaption')?.textContent ?? '';

  it('names every phase, however narrow its box', async () => {
    await opened(review(), '?tab=recording');
    expect(words()).toContain('Phases: Opening from 0:05, Icebreaker from 0:30, Role-play from 2:00, Wrap-up from 6:40.');
  });

  it('says where the two role-play lines fall', async () => {
    const body = review();
    body.attempts[0].turns = [turn(0, 100, 'bot', 'roleplay', 'Hi.'), turn(1, 1400, 'candidate', 'wrapup', 'Bye.')];
    await opened(body, '?tab=recording');
    expect(words()).toContain('Earliest offer to wrap up at 15:40, End of the role-play at 21:40.');
  });
});

describe('Recording: when there is nothing to play', () => {
  it.each([
    ['none', { state: 'none' as const, started_at_ms: null, duration_ms: null, retention_until: null }, 'No recording was made for this attempt.'],
    ['failed', { state: 'failed' as const, reason: 'capture_failed', started_at_ms: null, duration_ms: null }, 'Recording failed during the interview.'],
    ['deleted', { state: 'deleted' as const, reason: 'retention', deleted_at: '2026-11-04T00:00:00.000Z', started_at_ms: null, duration_ms: null }, 'after the retention period'],
  ])('%s: the state sentence, no player, and the transcript still reads', async (_name, over, sentence) => {
    const body = review();
    body.attempts[0].recording = recording(over);
    await opened(body, '?tab=recording');
    const recordingPanel = panel('Recording');
    expect(recordingPanel).toHaveTextContent(sentence);
    expect(screen.queryByRole('button', { name: 'Play' })).not.toBeInTheDocument();
    expect(within(recordingPanel).getByText('Hello, I am Dex.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Play from/ })).not.toBeInTheDocument();
  });

  it('keeps a time into the call on a row with no recording, as plain text', async () => {
    const body = review();
    body.attempts[0].recording = recording({ state: 'none', started_at_ms: null, duration_ms: null });
    await opened(body, '?tab=recording');
    expect(document.querySelector('[data-turn-row="1"]')).toHaveTextContent('0:25');
  });

  it('asks again for a recording still being prepared', async () => {
    const body = review();
    body.attempts[0].recording = recording({ state: 'processing', started_at_ms: null, duration_ms: null });
    await opened(body, '?tab=recording');
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(mockApi.getR1Review).toHaveBeenCalledTimes(2));
  });

  it('says so when no attempt exists yet', async () => {
    await opened(review({ assessment: null, attempts: [], round: { ...review().round, status: 'invited' } }), '?tab=recording');
    expect(panel('Recording')).toHaveTextContent('There is no recording yet.');
  });
});

describe('Recording: partial and audio-only', () => {
  it('notices a partial recording, and bands it on the strip', async () => {
    const body = review();
    body.attempts[0].recording = recording({ state: 'partial', reason: 'crash_recovered' });
    await opened(body, '?tab=recording');
    expect(panel('Recording')).toHaveTextContent('Recovered after an interruption; it may end early.');
    expect(document.querySelector('[data-band]')).toHaveTextContent('Partial recording');
  });

  it('notices an audio-only recording, and bands it on the strip', async () => {
    const body = review();
    body.attempts[0].recording = recording({ has_video: false, reason: 'video_unavailable' });
    await opened(body, '?tab=recording');
    expect(panel('Recording')).toHaveTextContent('The camera was not available, so this is an audio-only recording.');
    expect(document.querySelector('[data-band]')).toHaveTextContent('Audio only');
  });

  it('carries both to Overview, under Check before trusting it', async () => {
    const body = review();
    body.attempts[0].recording = recording({ has_video: false, reason: 'video_unavailable' });
    await opened(body);
    expect(screen.getByRole('region', { name: 'Check before trusting it' })).toHaveTextContent('audio-only recording');
  });
});

describe('after consent is withdrawn', () => {
  const withdrawn = () => {
    const body = review();
    body.attempts[0] = attempt({
      consent_withdrawn: true, transcript_hidden: true, turns: [],
      recording: recording({ state: 'deleted', reason: 'consent_withdrawn', started_at_ms: null, duration_ms: null, mode: null, has_video: null, retention_until: null }),
    });
    // The API drops the rationales and the quotes with the transcript.
    body.assessment!.metric_results = body.assessment!.metric_results.map((metric) => ({ ...metric, evidence: [], rationale: null }));
    return body;
  };

  it('disables the Recording tab and gives the reason in the existing words', async () => {
    await opened(withdrawn());
    expect(tab('Recording')).toBeDisabled();
    expect(screen.getByText('This recording was deleted because consent was withdrawn.')).toBeInTheDocument();
  });

  it('says the transcript is hidden', async () => {
    await opened(withdrawn());
    expect(screen.getByText('The transcript is hidden.')).toBeInTheDocument();
  });

  it('gives the reason when there was no recording to delete', async () => {
    const body = withdrawn();
    body.attempts[0].recording = recording({ state: 'none', started_at_ms: null, duration_ms: null, mode: null, has_video: null, retention_until: null });
    await opened(body);
    expect(screen.getByText('No recording was made for this attempt.')).toBeInTheDocument();
    expect(screen.getByText('The transcript is hidden because consent was withdrawn.')).toBeInTheDocument();
    expect(tab('Recording')).toBeDisabled();
  });

  it('says each rating\'s detail is hidden, and keeps the rating', async () => {
    await opened(withdrawn());
    const ratings = screen.getByRole('region', { name: 'AI rubric ratings' });
    expect(within(ratings).getAllByText('Detail hidden with the transcript.')).toHaveLength(5);
    expect(within(ratings).getAllByText('3/4')).toHaveLength(5);
  });

  it('hides no detail of a scored attempt that kept its transcript', async () => {
    await opened();
    expect(screen.queryByText('Detail hidden with the transcript.')).not.toBeInTheDocument();
  });

  it('falls back to Overview from an address that names Recording', async () => {
    await opened(withdrawn(), '?tab=recording');
    expect(tab('Overview')).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps Recording for an attempt made after the withdrawal', async () => {
    const body = withdrawn();
    body.attempts.push(attempt({ session_id: 's2', attempt_number: 2 }));
    await opened(body, '?attempt=2');
    expect(tab('Recording')).not.toBeDisabled();
  });
});

describe('never a link in the page', () => {
  it('keeps the signed link out of the text and every attribute but src', async () => {
    await opened(review(), '?tab=recording');
    await pressPlay();
    expect(document.body.textContent).not.toContain('sig=abc');
    for (const node of document.body.querySelectorAll('*')) {
      for (const attribute of node.attributes) {
        if (attribute.name !== 'src') expect(attribute.value).not.toContain('sig=abc');
      }
    }
  });
});

describe('a hidden tab', () => {
  it('pauses the recording, and keeps the place', async () => {
    await opened(review(), '?tab=recording');
    const { el, state } = await pressPlay();
    // The position first: once `play` starts the frame loop only a frame reports it, and the click below
    // can pause the media before one runs.
    moveTo(el, state, 100);
    fireEvent.play(el);
    await userEvent.click(tab('Overview'));
    expect(state.paused).toBe(true);
    await userEvent.click(tab('Recording'));
    expect(screen.getByTestId('position')).toHaveTextContent('1:40');
  });
});

describe('a restart: two attempts with one number', () => {
  const failedStart = () => attempt({
    session_id: 's0', counted: false, outcome: 'provider_error', session_status: 'failed',
    turns: [turn(0, 2, 'bot', 'opening', 'A line from the failed start.')],
  });
  const orders: Array<[string, () => R1ReviewAttempt[]]> = [
    ['the failed start first', () => [failedStart(), attempt()]],
    ['the scored run first', () => [attempt(), failedStart()]],
  ];
  const switcher = () => screen.getByRole('group', { name: 'Attempt' });
  const transcript = () => within(panel('Recording'));

  it.each(orders)('takes a quote to the run it came from, with %s', async (_order, attempts) => {
    await opened(review({ attempts: attempts() }));
    await userEvent.click(screen.getByRole('button', { name: /What made you look at it now/ }));
    expect(await transcript().findByText('Hi, I saw your course.')).toBeInTheDocument();
    expect(transcript().queryByText('A line from the failed start.')).not.toBeInTheDocument();
    expect(lit()).toEqual(['3']);
    expect(address).toContain('t=125');
  });

  it('puts the place in the list in the address, not the number they share', async () => {
    await opened(review({ attempts: [failedStart(), attempt()] }));
    await userEvent.click(screen.getByRole('button', { name: /What made you look at it now/ }));
    expect(address).toContain('attempt=2');
  });

  it.each(orders)('reaches each from the switcher, with %s', async (_order, attempts) => {
    await opened(review({ attempts: attempts() }), '?tab=recording');
    await userEvent.click(within(switcher()).getByRole('button', { name: 'Attempt 1 (not counted)' }));
    expect(await transcript().findByText('A line from the failed start.')).toBeInTheDocument();
    await userEvent.click(within(switcher()).getByRole('button', { name: 'Attempt 1 (counted)' }));
    expect(await transcript().findByText('Hi, I saw your course.')).toBeInTheDocument();
    expect(transcript().queryByText('A line from the failed start.')).not.toBeInTheDocument();
  });

  it('marks one of them as chosen, and gives React no duplicate key', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    onTestFinished(() => logged.mockRestore());
    await opened(review({ attempts: [failedStart(), attempt()] }));
    const pressed = within(switcher()).getAllByRole('button').filter((button) => button.getAttribute('aria-pressed') === 'true');
    expect(pressed.map((button) => button.textContent)).toEqual(['Attempt 1 (counted)']);
    expect(logged.mock.calls.flat().join(' ')).not.toContain('same key');
  });

  it('opens the address it wrote: the place survives a reload', async () => {
    await opened(review({ attempts: [failedStart(), attempt()] }), '?tab=recording&attempt=1');
    expect(transcript().getByText('A line from the failed start.')).toBeInTheDocument();
  });
});

describe('between attempts', () => {
  it('starts the player over, on the new attempt', async () => {
    const second = attempt({ session_id: 's2', attempt_number: 2, turns: [turn(0, 2, 'bot', 'opening', 'Welcome back.')] });
    await opened(review({ attempts: [attempt(), second] }), '?tab=recording&attempt=1');
    await pressPlay();
    await act(async () => {
      await userEvent.click(within(screen.getByRole('group', { name: 'Attempt' })).getByRole('button', { name: 'Attempt 2 (retake)' }));
    });
    expect(document.querySelector('video')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(mockApi.getR1Recording).toHaveBeenLastCalledWith(ROUND, 's2'));
  });
});

describe('a round held over Google Meet', () => {
  const chips = () => screen.getByRole('list', { name: 'About this interview' });
  const meetRound = (over: Partial<R1ReviewResponse['round']> = {}) => ({ ...review().round, channel: 'meet' as const, ...over });

  it('is marked Via Meet in the header, as its own item, in words a screen reader hears on their own', async () => {
    await opened(review({ round: meetRound() }));
    const marker = within(chips()).getByText('Via Meet');
    expect(marker).toHaveTextContent('Interview: Via Meet');
    expect(within(marker).getByText('Interview:')).toHaveClass('sr-only');
    expect(marker.closest('li')?.parentElement).toBe(chips());
    expect(marker.className).toContain('--c-border-light');
  });

  it.each<[string, Partial<R1ReviewResponse['round']>]>([
    ['a browser round', { channel: 'browser' }],
    ['a null channel', { channel: null }],
    ['no channel at all (an older API)', {}],
    ['a channel this page does not know', { channel: 'zoom' as unknown as R1ReviewResponse['round']['channel'] }],
  ])('is not marked for %s, and adds no empty item', async (_name, over) => {
    await opened(review({ round: { ...review().round, ...over } }));
    expect(chips()).not.toHaveTextContent('Via Meet');
    for (const item of within(chips()).getAllByRole('listitem')) expect(item.textContent).not.toBe('');
  });

  it('invited: says nobody has started and when it closes, with no link', async () => {
    await opened(review({ assessment: null, attempts: [], round: meetRound({ status: 'invited', recommendation: null, overall: null }) }));
    expect(within(chips()).getByText('Not started')).toHaveClass('bg-moving-soft');
    expect(panel('Overview')).toHaveTextContent(/Open until .*\./);
    expect(panel('Overview')).not.toHaveTextContent(/link/i);
    expect(chips()).not.toHaveTextContent('Link sent');
  });

  it('in progress: says so, and when it closes, with no link', async () => {
    await opened(review({
      assessment: null,
      attempts: [attempt({ session_status: 'in_progress', ended_at: null, in_progress: true, turns: [], recording: recording({ state: 'recording', started_at_ms: null, duration_ms: null }) })],
      round: meetRound({ status: 'in_progress', recommendation: null, overall: null }),
    }));
    expect(panel('Overview')).toHaveTextContent('The interview is in progress. The review opens here once it ends. Open until');
    expect(panel('Overview')).not.toHaveTextContent(/Link valid until/);
    expect(within(chips()).getByText('In progress')).toHaveClass('bg-moving-soft');
  });

  it('an attempt that ended uncounted: nobody is in it, and the round is still open, with no link', async () => {
    await opened(review({
      assessment: null,
      attempts: [attempt({ counted: false, outcome: 'provider_error', session_status: 'failed', ended_at: new Date(Date.now() - 60_000).toISOString() })],
      round: meetRound({ status: 'in_progress', attempts_counted: 0, recommendation: null, overall: null }),
    }));
    expect(panel('Overview')).toHaveTextContent('No interview is running. Open until');
    expect(panel('Overview')).not.toHaveTextContent(/Link valid until/);
    expect(within(chips()).getByText('Open')).toHaveClass('bg-moving-soft');
    expect(chips()).not.toHaveTextContent('Link open');
  });

  it('a scored Meet round reads as any other, with its marker', async () => {
    await opened(review({ round: meetRound() }));
    expect(screen.getByRole('region', { name: 'AI recommendation' })).toBeInTheDocument();
    expect(chips()).toHaveTextContent('Via Meet');
  });

  it('has no axe violations in the header with the marker', async () => {
    const { container } = await opened(review({ assessment: null, attempts: [], round: meetRound({ status: 'invited', recommendation: null, overall: null }) }));
    await expect(container.querySelector('header') as HTMLElement).toHaveNoViolations();
  });
});

/* ── M037 S07: the staged role-play's call map and second score ─────── */

describe('Staged role-play (M037)', () => {
  const stagedMap = () => ({
    schema: 1, mode: 'staged_v1', content_version: 'r1-content-v59+f589e504a536', complete: true, truncated: false,
    events: [
      { seq: 1, kind: 'stage_entered', stage_id: 'discovery', r_sec: 0, s_sec: 120, turn_index: 2 },
      { seq: 2, kind: 'fact_probed', stage_id: 'discovery', r_sec: 5, s_sec: 125, turn_index: 3, fact_id: 'time', evidence_span: [0, 9] },
      { seq: 3, kind: 'red_flag', stage_id: 'discovery', r_sec: 5, s_sec: 125, turn_index: 3, code: 'job_guarantee', source: 'rule', certainty: 'deck_conflict' },
      { seq: 4, kind: 'stage_exited', stage_id: 'discovery', r_sec: 80, s_sec: 200, turn_index: 4, exit_reason: 'evidence' },
      { seq: 5, kind: 'stage_entered', stage_id: 'time', r_sec: 80, s_sec: 200, turn_index: 4 },
      { seq: 6, kind: 'enrolment_outcome', stage_id: 'time', r_sec: 90, s_sec: 210, turn_index: 4, outcome: 'conditional_enrolment', condition_ids: ['payment_schedule'] },
    ],
    overflow_counts: {},
  });
  // One `call_maps` entry as the API's projection sends it (`R1ReviewCallMap`, app/api/src/lib/r1/call-map.ts).
  const stagedEntry = (over: Record<string, unknown> = {}) => ({
    session_id: 's1', mode: 'staged_v1', status: 'complete', withheld: false, map: stagedMap(),
    quotes: [{ seq: 2, turn_index: 3, quote: 'look at it now', clipped: false, whole_turn: false }], ...over,
  });
  const part = (earned: number | null, max: number, turns: number[] = []) => ({ earned, max, evidence_turn_indices: turns });
  const STAGED_SCORE = {
    version: 'm037-v1', status: 'complete', overall: 71,
    components: { discovery: part(18.75, 25, [3]), objection_fit: part(25, 40), pricing_fit: part(10, 20), next_step: part(10, 15) },
    coverage: { facts: 3, answers: 4 }, calibrated: false, affects_decision: false, reason_codes: [],
  };
  const stagedReview = (over: Partial<R1ReviewResponse> = {}) => {
    const base = assessment();
    return review({
      assessment: { ...base, r1: { ...base.r1, staged_score: STAGED_SCORE } },
      call_maps: [stagedEntry()],
      ...over,
    });
  };
  const strip = () => screen.getByRole('group', { name: 'Call strip' });

  it('leaves a legacy attempt exactly as it was: no second score, no call map, the 14:00 and 20:00 briefing', async () => {
    await opened();
    expect(screen.queryByText('Current score')).not.toBeInTheDocument();
    expect(screen.queryByText('Staged score · uncalibrated')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Role-play call map' })).not.toBeInTheDocument();
    await userEvent.click(tab('Briefing'));
    expect(panel('Briefing')).toHaveTextContent('From 14:00 Lexy may offer to wrap up.');
    await userEvent.click(tab('Recording'));
    expect(within(strip()).queryByText('Role-play stages')).not.toBeInTheDocument();
    expect(document.querySelectorAll('[data-stage]')).toHaveLength(0);
  });

  it('draws the staged score beside the current one, and the recommendation is unchanged', async () => {
    await opened(stagedReview());
    const result = screen.getByRole('region', { name: 'AI recommendation' });
    expect(within(result).getByText('Current score')).toBeInTheDocument();
    expect(within(result).getByText('Staged score · uncalibrated')).toBeInTheDocument();
    expect(result).toHaveTextContent('Borderline');
    expect(result).toHaveTextContent('58');
    expect(result.querySelector('[data-verdict-mark]')).toHaveAttribute('data-verdict-mark', 'half');
    expect(result.querySelector('[data-staged-score="complete"]')).toHaveTextContent('71');
    // The outcome is its own line, not a verdict, with the red flag beside the yes.
    expect(within(result).getByText('Enrolment: conditional yes')).toBeInTheDocument();
    expect(within(result).getByText('1 red flag for HR to check')).toBeInTheDocument();
  });

  it('shows the call map inside Overview, with no fifth tab', async () => {
    await opened(stagedReview());
    expect(within(screen.getByRole('tablist', { name: 'R1 review sections' })).getAllByRole('tab')).toHaveLength(4);
    const map = screen.getByRole('region', { name: 'Role-play call map' });
    expect(map).toHaveTextContent('Discovery');
    expect(map).toHaveTextContent('Ended on what was said.');
    expect(map).toHaveTextContent('Red flags for HR');
  });

  it('opens the recording at the turn from a call-map button, by keyboard', async () => {
    await opened(stagedReview());
    const fact = screen.getByRole('button', { name: /Study time: Asked before any cue/ });
    expect(fact).toHaveTextContent('look at it now');
    fact.focus();
    await userEvent.keyboard('{Enter}');
    expect(tab('Recording')).toHaveAttribute('aria-selected', 'true');
    expect(address).toContain('t=125');
    expect(lit()).toEqual(['3']);
    // A jump button plays its turn.
    await waitFor(() => expect(mockApi.getR1Recording).toHaveBeenCalledTimes(1));
  });

  it('never prints a quote that belongs to another session', async () => {
    await opened(stagedReview({ call_maps: [stagedEntry({ quotes: [{ seq: 2, turn_index: 3, quote: 'from elsewhere', clipped: false, whole_turn: false, session_id: 's2' }] })] }));
    expect(screen.getByRole('button', { name: /Study time: Asked before any cue/ })).not.toHaveTextContent('from elsewhere');
    expect(screen.queryByText(/from elsewhere/)).not.toBeInTheDocument();
  });

  it('says an unreadable map is unavailable, and ignores a malformed call_maps field', async () => {
    const { unmount } = await opened(stagedReview({ call_maps: [stagedEntry({ map: 7 })] }));
    expect(screen.getByRole('region', { name: 'Role-play call map' })).toHaveTextContent('missing or could not be read');
    unmount();
    await opened(review({ call_maps: 'garbage' as unknown as R1ReviewResponse['call_maps'] }));
    expect(screen.queryByRole('region', { name: 'Role-play call map' })).not.toBeInTheDocument();
  });

  it('says a staged attempt with no map yet is incomplete, not unreadable', async () => {
    await opened(stagedReview({ call_maps: [stagedEntry({ status: 'incomplete', map: null, quotes: [] })] }));
    const map = screen.getByRole('region', { name: 'Role-play call map' });
    expect(map).toHaveTextContent('This call map is incomplete');
    expect(map).not.toHaveTextContent('missing or could not be read');
  });

  it('reads a malformed staged score as absent: the current score renders as today', async () => {
    const base = assessment();
    await opened(review({ assessment: { ...base, r1: { ...base.r1, staged_score: { ...STAGED_SCORE, calibrated: true } } } }));
    expect(screen.queryByText('Staged score · uncalibrated')).not.toBeInTheDocument();
    expect(screen.queryByText('Current score')).not.toBeInTheDocument();
  });

  it('keeps only the stage timings while an appeal withholds the result', async () => {
    await opened(stagedReview({ assessment: null, round: { ...review().round, recommendation: null, overall: null, scores_withheld: true } }));
    const map = screen.getByRole('region', { name: 'Role-play call map' });
    expect(map).toHaveTextContent('only the stage timings are shown');
    expect(map).not.toHaveTextContent('Red flags for HR');
    expect(map).not.toHaveTextContent('look at it now');
    expect(screen.queryByText('Staged score · uncalibrated')).not.toBeInTheDocument();
  });

  it('says the staged plan in Briefing for the staged attempt only', async () => {
    await opened(stagedReview(), '?tab=briefing');
    expect(panel('Briefing')).toHaveTextContent('It runs up to 25:00 on its own clock');
    expect(panel('Briefing')).not.toHaveTextContent('From 14:00');
  });

  it('draws the actual stages on the recording strip, from the map’s turns', async () => {
    await opened(stagedReview(), '?tab=recording');
    expect(within(strip()).getByText('Role-play stages')).toBeInTheDocument();
    expect([...document.querySelectorAll('[data-stage]')].map((stage) => stage.getAttribute('title'))).toEqual(['Discovery', 'Time worry']);
    expect(within(strip()).getByText(/Role-play stages: Discovery from 2:00, Time worry from 3:20\./)).toBeInTheDocument();
    // The red flag is a named moment: a button the keyboard reaches.
    expect(within(strip()).getByRole('button', { name: 'Red flag: A job or placement guarantee, 2:05' })).toBeInTheDocument();
  });
});

describe('the review mark (0171)', () => {
  const MARK = { reviewed_at: '2026-12-10T09:00:00.000Z', reviewed_by: 'admin-1', attempt_session_id: 's1', stale: false };

  it('marks the round reviewed in one press, in the chips row, and says so', async () => {
    mockApi.markR1Reviewed.mockResolvedValue({ review_mark: MARK });
    await opened(review({ round: { ...review().round, review_mark: null } }));
    const about = screen.getByRole('list', { name: 'About this interview' });
    await userEvent.click(await within(about).findByRole('button', { name: 'Mark reviewed' }));
    expect(mockApi.markR1Reviewed).toHaveBeenCalledWith(ROUND);
    expect(await within(about).findByText(/^Reviewed by you · /)).toBeInTheDocument();
    expect(within(about).getByRole('button', { name: 'Undo review mark' })).toBeInTheDocument();
  });

  it('reads a mark made before a newer attempt finished as not reviewed', async () => {
    await opened(review({ round: { ...review().round, review_mark: { ...MARK, stale: true } } }));
    expect(await screen.findByRole('button', { name: 'Mark reviewed' })).toBeInTheDocument();
    expect(document.querySelector('[data-review-mark-line]')).toBeNull();
  });

  it('shows no review control on an API that does not answer marks', async () => {
    await opened();
    expect(screen.queryByRole('button', { name: 'Mark reviewed' })).toBeNull();
    expect(screen.queryByText('Not reviewed')).toBeNull();
  });

  it.each([
    ['in progress', { status: 'in_progress' as const, attempts_counted: 0 }],
    ['a lapsed link with nothing counted', { status: 'invited' as const, attempts_counted: 0, expires_at: '2026-01-01T00:00:00.000Z' }],
  ])('offers no mark on a round that has not finished (%s): the API sends no review_mark for it', async (_label, over) => {
    await opened(review({ round: { ...review().round, ...over } }));
    await screen.findByRole('tablist', { name: 'R1 review sections' });
    expect(screen.queryByRole('button', { name: 'Mark reviewed' })).toBeNull();
    expect(document.querySelector('[data-review-mark]')).toBeNull();
  });

  it('shows a viewer the mark, with no button', async () => {
    signedIn.me = asMe({ userId: 'viewer-1', role: 'viewer' });
    await opened(review({ round: { ...review().round, review_mark: MARK } }));
    expect(await screen.findByText(/^Reviewed by Reviewer admi · /)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /review mark|Mark reviewed/ })).toBeNull();
  });
});

describe('Integrity (M044)', () => {
  const IS1 = '11111111-1111-4111-8111-111111111111';
  const IS2 = '55555555-5555-4555-8555-555555555555';
  const IF1 = '22222222-2222-4222-8222-222222222222';
  const announcer = () => document.querySelector('[data-review-announcer]');

  const integrityReview = (over: Partial<R1ReviewResponse> = {}) =>
    review({ attempts: [attempt({ session_id: IS1 })], assessment: assessment({ session_id: IS1 }), events: [], ...over });

  const wireFlag = (over: Record<string, unknown> = {}) => ({
    flag_id: IF1, rule_id: 'face_absent', engine: 'pb', origin: 'live', post_call_status: 'none', participant_role: 'candidate',
    started_at: '2026-12-14T09:42:05.000Z', ended_at: '2026-12-14T09:42:47.000Z', offset_ms: 123_000, offset_estimated: false,
    phase: 'icebreaker', excluded: false, calibrating: true, measured: { duration_s: 42 }, thresholds: {}, evidence_frames: 0,
    interventions: [], review: null, ...over,
  });

  const integrityRead = (attempts: unknown[], over: Record<string, unknown> = {}) =>
    readR1Integrity({ round_id: ROUND, can_review: true, attempts, ...over });

  const withFlag = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    integrityRead([{ session_id: IS1, health: null, flags: [wireFlag(over)], ...extra }]);

  const tabNames = () => within(screen.getByRole('tablist', { name: 'R1 review sections' })).getAllByRole('tab').map((t) => t.textContent);

  it('asks for the round’s integrity observations once, beside the review', async () => {
    await opened(integrityReview());
    await waitFor(() => expect(mockApi.getR1Integrity).toHaveBeenCalledWith(ROUND));
    expect(mockApi.getR1Integrity).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an API without the route (404)', () => mockApi.getR1Integrity.mockRejectedValue(new TestApiError('not_found', 404))],
    ['a round this person cannot read (403)', () => mockApi.getR1Integrity.mockRejectedValue(new TestApiError('forbidden', 403))],
    ['an answer with no attempts list', () => mockApi.getR1Integrity.mockResolvedValue(readR1Integrity({ round_id: ROUND }))],
    ['an empty list', () => mockApi.getR1Integrity.mockResolvedValue(integrityRead([]))],
    ['attempts with no coverage and no flags', () => mockApi.getR1Integrity.mockResolvedValue(integrityRead([{ session_id: IS1, health: null, flags: [] }]))],
  ])('draws no tab for %s', async (_label, arrange) => {
    arrange();
    await opened(integrityReview());
    await waitFor(() => expect(mockApi.getR1Integrity).toHaveBeenCalled());
    await act(async () => {});
    expect(tabNames()).toEqual(['Overview', 'Briefing', 'Resume', 'Recording']);
  });

  it('draws the tab last when an attempt has an observation, and opens it from the address', async () => {
    mockApi.getR1Integrity.mockResolvedValue(withFlag());
    await opened(integrityReview(), '?tab=integrity');
    expect(await screen.findByRole('tab', { name: 'Integrity' })).toHaveAttribute('aria-selected', 'true');
    expect(tabNames()).toEqual(['Overview', 'Briefing', 'Resume', 'Recording', 'Integrity']);
    const integrity = panel('Integrity');
    expect(integrity).toHaveTextContent('Automatic observations of camera and audio. They describe behaviour, not misconduct. Watch each moment before deciding.');
    expect(within(integrity).getByRole('article', { name: '2:03, Face not in view' })).toBeInTheDocument();
  });

  it('draws the tab for coverage alone', async () => {
    mockApi.getR1Integrity.mockResolvedValue(integrityRead([{ session_id: IS1, health: { call_s: 1440, live_watched_s: 1440, post_call: 'off' }, flags: [] }]));
    await opened(integrityReview());
    await userEvent.click(await screen.findByRole('tab', { name: 'Integrity' }));
    expect(panel('Integrity')).toHaveTextContent('Nothing was flagged in this attempt.');
    expect(panel('Integrity')).toHaveTextContent('Not checked again after the call: that check is off, so everything here is from the live watch.');
  });

  it('draws the tab for an attempt whose checks did not run, with one line, no count and nothing to act on (R32)', async () => {
    mockApi.getR1Integrity.mockResolvedValue(integrityRead([{ session_id: IS1, health: NEVER_CONNECTED_HEALTH, flags: [] }]));
    await opened(integrityReview());
    await userEvent.click(await screen.findByRole('tab', { name: 'Integrity' }));
    // The tab's name is its word alone: the attempt adds no count.
    expect(tabNames()).toEqual(['Overview', 'Briefing', 'Resume', 'Recording', 'Integrity']);
    const integrity = panel('Integrity');
    expect(integrity).toHaveTextContent('The integrity checks did not run for this attempt, so there is nothing to review here.');
    expect(within(integrity).queryByRole('article')).not.toBeInTheDocument();
    expect(within(integrity).queryByRole('button')).not.toBeInTheDocument();
    expect(within(integrity).queryByRole('radio')).not.toBeInTheDocument();
    expect(integrity).not.toHaveTextContent(/observation|Nothing was flagged|Watch each moment/);
    expect(mockApi.getR1IntegrityFrame).not.toHaveBeenCalled();
  });

  it('opens Overview for an Integrity address when there is nothing to show', async () => {
    mockApi.getR1Integrity.mockResolvedValue(integrityRead([]));
    await opened(integrityReview(), '?tab=integrity');
    await waitFor(() => expect(tab('Overview')).toHaveAttribute('aria-selected', 'true'));
    expect(screen.queryByRole('tab', { name: 'Integrity' })).not.toBeInTheDocument();
  });

  it('holds an Integrity address on a loading tab while the read is out', async () => {
    let answer: (value: unknown) => void = () => undefined;
    mockApi.getR1Integrity.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await opened(integrityReview(), '?tab=integrity');
    expect(tab('Integrity')).toHaveAttribute('aria-selected', 'true');
    expect(within(panel('Integrity')).getByRole('status', { name: 'Loading the integrity observations' })).toBeInTheDocument();
    await act(async () => answer(withFlag()));
    expect(await within(panel('Integrity')).findByRole('article')).toBeInTheDocument();
  });

  // B1: with integrity off, nothing new may appear on a review page, whatever the read did.
  it.each([
    ['a failed read (503)', () => mockApi.getR1Integrity.mockRejectedValue(new TestApiError('boom', 503))],
    ['a rate-limited read (429)', () => mockApi.getR1Integrity.mockRejectedValue(new TestApiError('rate_limited', 429))],
    ['a timed-out read', () => mockApi.getR1Integrity.mockRejectedValue(new TypeError('Failed to fetch'))],
    ['an answer that is not in the contract shape', () => mockApi.getR1Integrity.mockResolvedValue(readR1Integrity({ attempts: [{ session_id: 'nope' }] }))],
  ])('draws nothing new for %s when the address did not ask for Integrity: no tab, no warning, no console noise', async (_label, arrange) => {
    const error = vi.spyOn(console, 'error');
    const warn = vi.spyOn(console, 'warn');
    onTestFinished(() => {
      error.mockRestore();
      warn.mockRestore();
    });
    arrange();
    await opened(integrityReview());
    await waitFor(() => expect(mockApi.getR1Integrity).toHaveBeenCalled());
    await act(async () => {});
    expect(tabNames()).toEqual(['Overview', 'Briefing', 'Resume', 'Recording']);
    expect(screen.queryByText(/integrity observations/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('says a failed read on the tab the address asked for, and reads again on Try again', async () => {
    mockApi.getR1Integrity.mockRejectedValueOnce(new TestApiError('boom', 503)).mockResolvedValueOnce(withFlag());
    await opened(integrityReview(), '?tab=integrity');
    expect(await within(panel('Integrity')).findByRole('alert')).toHaveTextContent('The integrity observations could not be loaded.');
    await userEvent.click(within(panel('Integrity')).getByRole('button', { name: 'Try again' }));
    expect(await within(panel('Integrity')).findByRole('article')).toBeInTheDocument();
    expect(mockApi.getR1Integrity).toHaveBeenCalledTimes(2);
  });

  it('says an unreadable answer on the tab the address asked for', async () => {
    mockApi.getR1Integrity.mockResolvedValue(readR1Integrity({ attempts: [{ session_id: 'nope' }] }));
    await opened(integrityReview(), '?tab=integrity');
    expect(await within(panel('Integrity')).findByText(/could not be read, so none are shown/)).toBeInTheDocument();
  });

  describe('a read again (S5)', () => {
    // A round the page offers Check again on (an attempt that ended uncounted), so a test can read again.
    const waitingRound = () =>
      integrityReview({
        assessment: null,
        attempts: [attempt({ session_id: IS1, counted: false, outcome: 'provider_error', session_status: 'failed', ended_at: new Date(Date.now() - 60_000).toISOString() })],
        round: { ...review().round, status: 'in_progress', attempts_counted: 0, recommendation: null, overall: null },
      });
    const checkAgain = async () => {
      await userEvent.click(tab('Overview'));
      await userEvent.click(within(panel('Overview')).getByRole('button', { name: 'Check again' }));
      await waitFor(() => expect(mockApi.getR1Integrity).toHaveBeenCalledTimes(2));
      await act(async () => {});
      await userEvent.click(tab('Integrity'));
    };

    it.each([
      ['fails', () => mockApi.getR1Integrity.mockRejectedValueOnce(new TestApiError('boom', 503))],
      ['cannot be read', () => mockApi.getR1Integrity.mockResolvedValueOnce(readR1Integrity({ attempts: [{ session_id: 'nope' }] }))],
    ])('that %s keeps the last good read on screen, marked stale, with a half-typed note', async (_label, arrange) => {
      mockApi.getR1Integrity.mockResolvedValueOnce(withFlag());
      await opened(waitingRound(), '?tab=integrity');
      const note = await within(panel('Integrity')).findByRole('textbox', { name: 'Note (optional)' });
      await userEvent.type(note, 'Half a thought');
      arrange();
      await checkAgain();
      expect(within(panel('Integrity')).getByRole('alert')).toHaveTextContent('The integrity observations could not be refreshed, so they may be out of date.');
      expect(within(panel('Integrity')).getByRole('textbox', { name: 'Note (optional)' })).toBe(note);
      expect(note).toHaveValue('Half a thought');
      // Try again reads once more, still with the read on screen, and the notice goes once it lands.
      mockApi.getR1Integrity.mockResolvedValueOnce(withFlag());
      await userEvent.click(within(panel('Integrity')).getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(within(panel('Integrity')).queryByRole('alert')).not.toBeInTheDocument());
      expect(within(panel('Integrity')).getByRole('textbox', { name: 'Note (optional)' })).toHaveValue('Half a thought');
    });

    it('that started before a decision was saved does not put the old decision back', async () => {
      mockApi.getR1Integrity.mockResolvedValueOnce(withFlag());
      await opened(waitingRound(), '?tab=integrity');
      await within(panel('Integrity')).findByRole('article');
      let answer: (value: unknown) => void = () => undefined;
      mockApi.getR1Integrity.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      await checkAgain();
      // The read is out; now the decision is saved.
      mockApi.saveR1IntegrityReview.mockResolvedValue({ decision: 'concern', note: '', reviewer_label: 'You', at: '2026-12-14T10:30:00.000Z' });
      await userEvent.click(screen.getByRole('radio', { name: 'Concern' }));
      await userEvent.click(screen.getByRole('button', { name: 'Save decision' }));
      expect(await screen.findByText(/^Latest decision: Concern, by you, /)).toBeInTheDocument();
      // The read that started before the save lands with no decision on the flag.
      await act(async () => answer(withFlag()));
      expect(screen.getByText(/^Latest decision: Concern, by you, /)).toBeInTheDocument();
      expect(screen.queryByText('No decision yet.')).not.toBeInTheDocument();
    });
  });

  it('starts another round from nothing: no observation of the last one, and no tab it did not earn', async () => {
    const ROUND_2 = '66666666-6666-4666-8666-666666666666';
    let go: (to: string) => void = () => undefined;
    function Go() {
      const navigate = useNavigate();
      go = navigate;
      return null;
    }
    mockApi.getR1Integrity.mockResolvedValueOnce(withFlag());
    mockApi.getR1Review.mockResolvedValue(integrityReview());
    render(
      <MemoryRouter initialEntries={[`/interviews/${ROUND}?tab=integrity`]}>
        <Go />
        <Routes>
          <Route path="/interviews/:roundId" element={<R1ReviewPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await within(await screen.findByRole('tabpanel', { name: 'Integrity' })).findByRole('article')).toBeInTheDocument();
    let answer: (value: unknown) => void = () => undefined;
    mockApi.getR1Integrity.mockReturnValueOnce(new Promise((_resolve, reject) => { answer = reject; }));
    await act(async () => go(`/interviews/${ROUND_2}`));
    await waitFor(() => expect(mockApi.getR1Integrity).toHaveBeenLastCalledWith(ROUND_2));
    // The first round's observations are gone at once, and while the read is out there is no tab.
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Integrity' })).not.toBeInTheDocument();
    // The first round had content; this one has not: a failure here draws nothing (B1).
    await act(async () => answer(new TestApiError('boom', 503)));
    expect(screen.queryByRole('tab', { name: 'Integrity' })).not.toBeInTheDocument();
  });

  it('plays the moment: Recording, three seconds before, playing, and says so', async () => {
    mockApi.getR1Integrity.mockResolvedValue(withFlag());
    await opened(integrityReview(), '?tab=integrity');
    await userEvent.click(await screen.findByRole('button', { name: 'Play from 2:00' }));
    expect(tab('Recording')).toHaveAttribute('aria-selected', 'true');
    expect(address).toContain('tab=recording');
    expect(address).toContain('attempt=1');
    expect(address).toContain('t=120');
    expect(announcer()).toHaveTextContent('Playing from 2:00');
    expect(announcer()).toHaveAttribute('aria-live', 'polite');
    const el = await waitFor(() => {
      const found = document.querySelector('video');
      expect(found).not.toBeNull();
      return found as HTMLVideoElement;
    });
    const state = drive(el);
    fireEvent.loadedMetadata(el);
    expect(state.sets).toEqual([120]);
    expect(state.paused).toBe(false);
    expect(mockApi.getR1Recording).toHaveBeenCalledTimes(1);
  });

  it('plays a moment of the other attempt in that attempt', async () => {
    mockApi.getR1Integrity.mockResolvedValue(integrityRead([{ session_id: IS2, health: null, flags: [wireFlag({ offset_estimated: true })] }]));
    await opened(
      integrityReview({ attempts: [attempt({ session_id: IS1 }), attempt({ session_id: IS2, attempt_number: 2 })] }),
      '?tab=integrity&attempt=1',
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Play from about 2:00' }));
    expect(address).toContain('attempt=2');
    expect(announcer()).toHaveTextContent('Playing from about 2:00');
  });

  it('labels the integrity line and the held replies in the transcript, from the indexes the API names', async () => {
    mockApi.getR1Integrity.mockResolvedValue(withFlag({}, { integrity_turn_indexes: [2, 3] }));
    await opened(integrityReview(), '?tab=recording');
    await waitFor(() => expect(document.querySelectorAll('[data-integrity-turn]')).toHaveLength(2));
    const labelled = [...document.querySelectorAll('[data-integrity-turn]')].map((label) => label.closest('[data-turn-row]')?.getAttribute('data-turn-row'));
    expect(labelled).toEqual(['2', '3']);
    expect(document.querySelector('[data-integrity-turn]')).toHaveTextContent('Integrity check');
  });

  it('labels nothing when the API does not name the turns: the words are never guessed from', async () => {
    mockApi.getR1Integrity.mockResolvedValue(withFlag());
    await opened(
      integrityReview({ attempts: [attempt({ session_id: IS1, turns: [...TURNS, turn(6, 450, 'bot', 'wrapup', 'Before we go on, a quick routine check. Please look at your camera, turn your head slowly to one side and back, and tell me your full name.')] })] }),
      '?tab=recording',
    );
    await screen.findByRole('tab', { name: 'Integrity' });
    expect(document.querySelectorAll('[data-integrity-turn]')).toHaveLength(0);
  });

  it('keeps a saved decision on the page', async () => {
    mockApi.getR1Integrity.mockResolvedValue(withFlag());
    mockApi.saveR1IntegrityReview.mockResolvedValue({ decision: 'no_concern', note: '', reviewer_label: 'You', at: '2026-12-14T10:30:00.000Z' });
    await opened(integrityReview(), '?tab=integrity');
    await userEvent.click(await screen.findByRole('radio', { name: 'No concern' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save decision' }));
    expect(await screen.findByText(/^Latest decision: No concern, by you, /)).toBeInTheDocument();
    expect(announcer()).toHaveTextContent('Decision saved: No concern.');
    expect(mockApi.saveR1IntegrityReview).toHaveBeenCalledWith(ROUND, IF1, { decision: 'no_concern', note: '' });
  });

  it('offers a viewer the observations with the decision disabled, as the API says', async () => {
    signedIn.me = asMe({ userId: 'viewer-1', role: 'viewer' });
    mockApi.getR1Integrity.mockResolvedValue(integrityRead([{ session_id: IS1, health: null, flags: [wireFlag()] }], { can_review: false }));
    await opened(integrityReview(), '?tab=integrity');
    expect(await screen.findByRole('group', { name: 'Your decision' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Play from 2:00' })).toBeEnabled();
  });
});

describe('through the data cache (M045 S14)', () => {
  const MARK = { reviewed_at: '2026-12-10T09:00:00.000Z', reviewed_by: 'admin-1', attempt_session_id: 's1', stale: false };
  // No session user outside the sign-in provider; the role is the signed-in answer's (`signedIn.me`, an admin).
  const prefix = queryPrefix(null, ME_ADMIN.role);
  const reviewKey = queryKeys.r1Review(prefix, ROUND);

  function openCached(client: QueryClient, search = '') {
    return render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[{ pathname: `/interviews/${ROUND}`, search }]}>
          <Routes>
            <Route path="/interviews/:roundId" element={<R1ReviewPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  const settle = () => act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('reads the audited review once on every visit, and a revisit paints the held one at once', async () => {
    const client = createAppQueryClient();
    mockApi.getR1Review.mockResolvedValue(review());
    const first = openCached(client);
    await screen.findByRole('tablist', { name: 'R1 review sections' });
    first.unmount();
    expect(mockApi.getR1Review).toHaveBeenCalledTimes(1);
    expect(mockApi.getR1Integrity).toHaveBeenCalledTimes(1);

    let answer: (value: R1ReviewResponse) => void = () => undefined;
    mockApi.getR1Review.mockReturnValue(new Promise<R1ReviewResponse>((resolve) => { answer = resolve; }));
    openCached(client);
    // At once, with no skeleton, while this visit's one read is out.
    expect(screen.getByRole('tablist', { name: 'R1 review sections' })).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading the R1 review' })).toBeNull();
    expect(mockApi.getR1Review).toHaveBeenCalledTimes(2);
    await act(async () => answer(review({ candidate: { ...review().candidate, name: 'Ava Renamed' } })));
    expect(await screen.findByRole('heading', { level: 1, name: /Ava Renamed/ })).toBeInTheDocument();
    expect(mockApi.getR1Review).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it('never reads it again on focus, and the cache never refetches it by itself', async () => {
    const client = createAppQueryClient();
    mockApi.getR1Review.mockResolvedValue(review());
    openCached(client);
    await screen.findByRole('tablist', { name: 'R1 review sections' });
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await client.invalidateQueries({ queryKey: areaKeys.r1(prefix) });
    });
    await settle();
    expect(mockApi.getR1Review).toHaveBeenCalledTimes(1);
    expect(mockApi.getR1Integrity).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('a held round that is now refused or gone shows the plain state and is forgotten', async () => {
    const client = createAppQueryClient();
    client.setQueryData(reviewKey, review());
    mockApi.getR1Review.mockRejectedValue(new TestApiError('not_found', 404));
    openCached(client);
    expect(await screen.findByText('This interview is not available.')).toBeInTheDocument();
    expect(client.getQueryState(reviewKey)).toBeUndefined();
    client.clear();
  });

  it('a held round whose read fails stays on screen and says it may be out of date', async () => {
    const client = createAppQueryClient();
    client.setQueryData(reviewKey, review());
    mockApi.getR1Review.mockRejectedValue(new TestApiError('service_unavailable', 503));
    openCached(client);
    expect(screen.getByRole('tablist', { name: 'R1 review sections' })).toBeInTheDocument();
    expect(await screen.findByText('This page could not be refreshed, so it may be out of date.')).toBeInTheDocument();
    client.clear();
  });

  it('a mark is held with the review, and the R1 list, the candidate and the Dashboard read again next time', async () => {
    const client = createAppQueryClient();
    const listKey = queryKeys.r1Rounds(prefix, 'view=to-review');
    const candidateKey = queryKeys.candidate(prefix, CANDIDATE);
    const dashboardKey = queryKeys.dashboardSummary(prefix, 'legacy');
    for (const key of [listKey, candidateKey, dashboardKey]) client.setQueryData(key, { held: true });
    mockApi.markR1Reviewed.mockResolvedValue({ review_mark: MARK });
    mockApi.getR1Review.mockResolvedValue(review({ round: { ...review().round, review_mark: null } }));
    openCached(client);
    const about = await screen.findByRole('list', { name: 'About this interview' });
    await userEvent.click(await within(about).findByRole('button', { name: 'Mark reviewed' }));
    expect(await within(about).findByText(/^Reviewed by you · /)).toBeInTheDocument();
    expect(client.getQueryData<R1ReviewResponse>(reviewKey)?.round.review_mark).toEqual(MARK);
    for (const key of [listKey, candidateKey, dashboardKey]) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    // The review itself is not read again for the mark: the page shows what the write answered.
    expect(mockApi.getR1Review).toHaveBeenCalledTimes(1);
    client.clear();
  });
});
