/**
 * M045 S11: the R1 review's "Next not reviewed" in SERVER mode. With no id lists handed over (the R1
 * list hands its address; a bare link hands nothing) the page asks `/api/interview-rounds/review-next`
 * with the R1 list's query and asks again after a mark. A history entry holding #551's id lists keeps
 * the legacy walk; legacy mode is unchanged.
 *
 * The setup above the tests is the legacy walk's (R1ReviewPage.nextNotReviewed.test.tsx). Every name,
 * email and id here is made up.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  R1RecordingSummary,
  R1ReviewAssessment,
  R1ReviewAttempt,
  R1ReviewResponse,
  R1ReviewTurn,
  R1TurnPhase,
} from '../lib/r1-types';
import { R1ReviewRoute } from './R1ReviewPage';
import { SHARED_VIEWER, signedIn } from '../test/signed-in';

const mockApi = vi.hoisted(() => ({
  getR1Review: vi.fn(),
  getR1Recording: vi.fn(),
  cancelR1PendingReject: vi.fn(),
  getMe: vi.fn(),
  listRoundNotes: vi.fn(),
  addNote: vi.fn(),
  markR1Reviewed: vi.fn(),
  unmarkR1Reviewed: vi.fn(),
  listR1Queue: vi.fn(),
}));

// M045 S8: who is asking (and whether they are a shared viewer) comes from the sign-in check.
vi.mock('../lib/auth', async (importOriginal) =>
  (await import('../test/signed-in')).authModuleWith(await importOriginal()),
);

vi.mock('../api', () => ({
  api: mockApi,
  ApiError: class extends Error {
    status = 0;
  },
}));

/** Made-up UUIDs: a queue takes ids of that shape only. */
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROUND = uuid(1);
const R2 = uuid(2);
const CANDIDATE = 'cand-1';
const START = 1_800_000_000_000;
const ME_ADMIN = { userId: 'admin-1', email: null, role: 'admin' as const, active: true };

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

let addressState: unknown = null;
function Address() {
  const location = useLocation();
  addressState = location.state;
  return null;
}

function open(search = '', state: unknown = null) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: `/interviews/${ROUND}`, search, state }]}>
      <Address />
      <Routes>
        <Route path="/interviews/:roundId" element={<R1ReviewRoute />} />
      </Routes>
    </MemoryRouter>,
  );
}

/** Each round answers its own review: the one on screen is `body`, any other a made-up person of its own. */
const opened = async (body: R1ReviewResponse = review(), search = '', state: unknown = null) => {
  mockApi.getR1Review.mockImplementation((id: string) => Promise.resolve(id === ROUND ? body : otherRound(id)));
  const view = open(search, state);
  await screen.findByRole('tablist', { name: 'R1 review sections' });
  return view;
};

const MARK = { reviewed_at: '2026-12-11T09:00:00.000Z', reviewed_by: 'admin-1', attempt_session_id: 's1', stale: false };
const otherRound = (id: string) =>
  review({ round: { ...review().round, id, review_mark: null }, candidate: { ...review().candidate, id: `cand-${id}`, name: `Person ${id.slice(-3)}` } });
const unmarked = () => review({ round: { ...review().round, review_mark: null } });
const nextLink = () => screen.queryByRole('link', { name: /^Next not reviewed/ });
const showing = () => document.querySelector('[data-next-not-reviewed]')?.getAttribute('data-next-not-reviewed') ?? null;

beforeEach(() => {
  vi.clearAllMocks();
  signedIn.me = ME_ADMIN;
  mockApi.listRoundNotes.mockResolvedValue({ notes: [] });
  mockApi.getR1Recording.mockReturnValue(new Promise(() => {}));
});

// M045 S8: each round is its own page (`R1ReviewRoute` keys it by id), so its effects run again on every
// press. None of them may ask who is asking.
afterEach(() => {
  expect(mockApi.getMe).not.toHaveBeenCalled();
});


const r1Next = vi.hoisted(() => vi.fn());
import { resetWalkCacheForTests } from '../components/review/ServerNextNotReviewed';
vi.mock('../lib/candidate-list-server', async () => {
  const actual = await vi.importActual<typeof import('../lib/candidate-list-server')>('../lib/candidate-list-server');
  return { ...actual, fetchR1ReviewNext: (...args: unknown[]) => r1Next(...args) };
});

const SERVER_ADMIN = { ...ME_ADMIN, serverCandidateList: true as const };

describe('Next not reviewed on the R1 review, server mode', () => {
  beforeEach(() => {
    resetWalkCacheForTests();
    signedIn.me = SERVER_ADMIN;
    r1Next.mockReset();
  });

  it('asks the server with the R1 list query it came from, reads no queue page, and links to its target', async () => {
    r1Next.mockResolvedValue({ available: true, next_id: R2, others_not_reviewed: 3, at_least: false, beyond: false, current_open: true });
    await opened(unmarked(), '', { listSearch: '?view=to-review&sort=newest&page=2' });
    const link = await screen.findByRole('link', { name: /^Next not reviewed/ });
    expect(link).toHaveAttribute('href', `/interviews/${R2}`);
    expect(link).toHaveAccessibleDescription('3 others not reviewed in this list');
    expect(r1Next.mock.calls[0]![0]).toBe('view=to-review&sort=newest&page=2');
    expect(r1Next.mock.calls[0]![1]).toBe(ROUND);
    expect(mockApi.listR1Queue).not.toHaveBeenCalled();
    await userEvent.click(link);
    expect(addressState).toEqual({ listSearch: '?view=to-review&sort=newest&page=2', listQuery: 'view=to-review&sort=newest&page=2' });
  });

  it('a bare link asks with no list query (the first page of Not reviewed, oldest first)', async () => {
    r1Next.mockResolvedValue({ available: true, next_id: null, others_not_reviewed: 2, at_least: true, beyond: true, current_open: false });
    await opened(unmarked());
    await waitFor(() => expect(showing()).toBe('more'));
    expect(r1Next.mock.calls[0]![0]).toBe('');
    expect(screen.getByText('More on other pages')).toBeInTheDocument();
  });

  it('asks again after a mark', async () => {
    mockApi.markR1Reviewed.mockResolvedValue({ review_mark: MARK });
    r1Next.mockResolvedValueOnce({ available: true, next_id: null, others_not_reviewed: 0, at_least: false, beyond: false, current_open: true });
    r1Next.mockResolvedValueOnce({ available: true, next_id: null, others_not_reviewed: 0, at_least: false, beyond: false, current_open: false });
    await opened(unmarked());
    await waitFor(() => expect(showing()).toBe('only'));
    await userEvent.click(await screen.findByRole('button', { name: 'Mark reviewed' }));
    await waitFor(() => expect(r1Next).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(showing()).toBe('all'));
  });

  it('no link when the server says the walk is unavailable (no marks)', async () => {
    r1Next.mockResolvedValue({ available: false, next_id: null, others_not_reviewed: 0, at_least: false, beyond: false, current_open: false });
    await opened(unmarked());
    await waitFor(() => expect(r1Next).toHaveBeenCalled());
    await waitFor(() => expect(document.querySelector('[data-next-not-reviewed-pending]')).toBeNull());
    expect(nextLink()).toBeNull();
  });

  it("a history entry holding #551's id lists keeps the legacy walk and asks the server nothing", async () => {
    await opened(unmarked(), '', { reviewQueue: { order: [ROUND, R2], open: [ROUND, R2] } });
    expect(await screen.findByRole('link', { name: /^Next not reviewed/ })).toHaveAttribute('href', `/interviews/${R2}`);
    expect(r1Next).not.toHaveBeenCalled();
  });

  it('a shared viewer gets no link and nothing is asked', async () => {
    signedIn.me = { ...SHARED_VIEWER, serverCandidateList: true as const };
    await opened(unmarked());
    expect(nextLink()).toBeNull();
    expect(r1Next).not.toHaveBeenCalled();
  });
});
