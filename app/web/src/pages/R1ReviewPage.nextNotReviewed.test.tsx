/**
 * R1 review page: "Next not reviewed" (owner-approved sample, 2026-12-10). The next round in the queue's Not
 * reviewed view, in its order. A Next press hands the queue on in router state, so the next page reads
 * nothing for it; the view is read once per page open (one page of 50, the list's page, sort and dry-run
 * setting when the reviewer came from that view) only when no queue was handed over, or the handed one has
 * no other round left. No link for a shared viewer, nor on an API that does not answer marks. Each round is
 * its own page: a Next press never leaves the round before on screen.
 *
 * Every name and id here is made up.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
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
const R0 = uuid(100);
const R2 = uuid(2);
const R3 = uuid(3);
const R9 = uuid(9);
const R1B = uuid(11);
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

let address = '';
let addressState: unknown = null;
function Address() {
  const location = useLocation();
  address = `${location.pathname}${location.search}`;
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
const queueRound = (id: string) => ({ id, candidate_id: `cand-${id}`, candidate_name: `Person ${id}`, status: 'completed', attempts: [], review_mark: null });
const queueAnswer = (ids: string[], counts: unknown = { 'to-review': ids.length, 'in-progress': 0, reviewed: 0, all: ids.length }) => ({
  view: 'to-review', sort: 'oldest', page: 1, page_size: 50, total: ids.length, rounds: ids.map(queueRound), r1_deployed: true, counts,
});
const sized = (toReview: number) => ({ 'to-review': toReview, 'in-progress': 0, reviewed: 0, all: toReview });
const unmarked = () => review({ round: { ...review().round, review_mark: null } });
const nextLink = () => screen.queryByRole('link', { name: /^Next not reviewed/ });
const READ_FIRST_PAGE = { view: 'to-review', sort: 'oldest', page: 1, includeDryRuns: false, pageSize: 50 };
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

describe('Next not reviewed on the R1 review', () => {
  it('reads one page of 50 of the Not reviewed view once, in its order, and links to the round after this one', async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([R0, ROUND, R2]));
    await opened(unmarked(), '', { listSearch: '?view=to-review' });
    const link = await waitFor(() => {
      const found = nextLink();
      expect(found).not.toBeNull();
      return found!;
    });
    expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1);
    expect(mockApi.listR1Queue).toHaveBeenCalledWith(READ_FIRST_PAGE);
    expect(link).toHaveAttribute('href', `/interviews/${R2}`);
    expect(link).toHaveAccessibleDescription('2 others not reviewed in this list');
    await userEvent.click(link);
    expect(address).toBe(`/interviews/${R2}`);
    expect(addressState).toEqual({ listSearch: '?view=to-review', reviewQueue: { order: [R0, ROUND, R2], open: [R0, ROUND, R2] } });
    // The next page had a round after it in the queue it was handed: no read of the view for that press.
    await screen.findByRole('tablist', { name: 'R1 review sections' });
    expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1);
  });

  it("reads the list's own page, order and dry-run setting when the reviewer came from that view", async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([ROUND, R9]));
    await opened(unmarked(), '', { listSearch: '?view=to-review&sort=newest&page=2' });
    await waitFor(() => expect(nextLink()).not.toBeNull());
    // List page 2 (rows 26 to 50, 25 a page) is on the first page of 50.
    expect(mockApi.listR1Queue).toHaveBeenCalledWith({ ...READ_FIRST_PAGE, sort: 'newest', page: 1 });
  });

  it.each([
    ['?page=3', 2, false],
    ['?view=to-review&page=4&dry_runs=include', 2, true],
    ['?page=5', 3, false],
  ] as const)('from the list at %s, reads page %i of 50 (dry runs: %s)', async (listSearch, page, includeDryRuns) => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([ROUND, R9]));
    await opened(unmarked(), '', { listSearch });
    await waitFor(() => expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1));
    expect(mockApi.listR1Queue).toHaveBeenCalledWith({ ...READ_FIRST_PAGE, page, includeDryRuns });
  });

  it('reads the first page, oldest first, without dry runs, when the reviewer came from another view', async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([ROUND, R9]));
    await opened(unmarked(), '', { listSearch: '?view=all&sort=newest&page=3&dry_runs=include' });
    await waitFor(() => expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1));
    expect(mockApi.listR1Queue).toHaveBeenCalledWith(READ_FIRST_PAGE);
  });

  it("counts the view's other pages from its count", async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([R0, ROUND, R2], sized(120)));
    await opened(unmarked());
    await waitFor(() => expect(nextLink()).not.toBeNull());
    // Two others on this page, 117 on the others.
    expect(nextLink()).toHaveAccessibleDescription('119 others not reviewed in this list');
    expect(nextLink()).toHaveAttribute('title', '119 others not reviewed in this list');
  });

  it('says "at least" when this round is not on the page read, as it may be one of those counted on the others', async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([R0, R2], sized(120)));
    await opened(unmarked());
    await waitFor(() => expect(nextLink()).not.toBeNull());
    expect(nextLink()).toHaveAccessibleDescription('At least 119 others not reviewed in this list');
  });

  it('says more are on other pages when the page read holds none but this round and the count says more', async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([ROUND], sized(51)));
    await opened(unmarked(), '', { listSearch: '?page=3' });
    await waitFor(() => expect(showing()).toBe('more'));
    expect(screen.getByText('More on other pages')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to the list' })).toHaveAttribute('href', '/interviews?page=3');
    expect(nextLink()).toBeNull();
  });

  it('reads nothing when a Next press handed the queue on, and a mark here leaves this round out of what it hands on', async () => {
    mockApi.markR1Reviewed.mockResolvedValue({ review_mark: MARK });
    const handed = { listSearch: '?view=all', reviewQueue: { order: [R0, ROUND, R2], open: [ROUND, R2] } };
    await opened(unmarked(), '', handed);
    expect(await screen.findByRole('link', { name: /^Next not reviewed/ })).toHaveAttribute('href', `/interviews/${R2}`);
    expect(nextLink()).toHaveAccessibleDescription('1 other not reviewed in this list');
    await userEvent.click(await screen.findByRole('button', { name: 'Mark reviewed' }));
    await screen.findByRole('button', { name: /Undo/ });
    expect(mockApi.listR1Queue).not.toHaveBeenCalled();
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([R2]));
    await userEvent.click(nextLink()!);
    expect(addressState).toEqual({ listSearch: '?view=all', reviewQueue: { order: [R0, ROUND, R2], open: [R2] } });
    // On R2 the handed queue has no other round left: the list is checked once, as it is now.
    await waitFor(() => expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1));
    expect(mockApi.listR1Queue).toHaveBeenCalledWith(READ_FIRST_PAGE);
  });

  it('hands the count of the other pages on with the queue', async () => {
    const handed = { reviewQueue: { order: [ROUND, R2], open: [ROUND, R2], beyond: 30 } };
    await opened(unmarked(), '', handed);
    expect(await screen.findByRole('link', { name: /^Next not reviewed/ })).toHaveAccessibleDescription('31 others not reviewed in this list');
    await userEvent.click(nextLink()!);
    expect(addressState).toEqual({ reviewQueue: { order: [ROUND, R2], open: [ROUND, R2], beyond: 30 } });
  });

  it('wraps once to the start of the list', async () => {
    const handed = { reviewQueue: { order: [R0, R1B, ROUND], open: [R0, ROUND] } };
    await opened(unmarked(), '', handed);
    expect(await screen.findByRole('link', { name: /^Next not reviewed/ })).toHaveAttribute('href', `/interviews/${R0}`);
  });

  it('checks the list once more when the handed queue has nothing left, then says all are reviewed', async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([]));
    const handed = { listSearch: '?view=to-review', reviewQueue: { order: [ROUND], open: [] } };
    await opened(review({ round: { ...review().round, review_mark: MARK } }), '', handed);
    await waitFor(() => expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1));
    const done = await waitFor(() => {
      const found = document.querySelector('[data-next-not-reviewed="all"]');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(within(done).getByText('All reviewed in this list')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to the list' })).toHaveAttribute('href', '/interviews?view=to-review');
    expect(nextLink()).toBeNull();
  });

  it('says only this one is left while it is not marked, and all reviewed once it is', async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([ROUND]));
    mockApi.markR1Reviewed.mockResolvedValue({ review_mark: MARK });
    await opened(unmarked());
    await waitFor(() => expect(showing()).toBe('only'));
    expect(screen.getByText('All others reviewed')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Mark reviewed' }));
    await waitFor(() => expect(showing()).toBe('all'));
    expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1);
  });

  it('says all are reviewed, not "all others", for an unmarked round that is not in the list (unfinished, blocked)', async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([]));
    await opened(unmarked());
    await waitFor(() => expect(showing()).toBe('all'));
  });

  it('says all are reviewed for a round whose mark went stale, as any mark keeps it out of the view', async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([]));
    await opened(review({ round: { ...review().round, review_mark: { ...MARK, stale: true } } }));
    await waitFor(() => expect(showing()).toBe('all'));
  });

  it('shows no link and reads nothing on an API that does not answer marks', async () => {
    await opened(review());
    expect(nextLink()).toBeNull();
    expect(mockApi.listR1Queue).not.toHaveBeenCalled();
  });

  it('shows no link when the view does not follow marks on this API (no counts)', async () => {
    const { counts: _none, ...older } = queueAnswer([R0, ROUND]);
    mockApi.listR1Queue.mockResolvedValue(older);
    await opened(unmarked());
    await waitFor(() => expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(nextLink()).toBeNull();
    expect(document.querySelector('[data-next-not-reviewed]')).toBeNull();
  });

  it('shows no link and reads nothing for a shared viewer, even with a queue in its history', async () => {
    signedIn.me = SHARED_VIEWER;
    await opened(unmarked(), '', { reviewQueue: { order: [ROUND, R2], open: [ROUND, R2] } });
    expect(nextLink()).toBeNull();
    expect(mockApi.listR1Queue).not.toHaveBeenCalled();
  });
});

describe('a crafted id never reaches an address', () => {
  it.each(['../settings', 'x?tab=profile'])('a handed queue holding %s is no queue: the view is read instead, and no link carries it', async (crafted) => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([ROUND]));
    await opened(unmarked(), '', { reviewQueue: { order: [ROUND, crafted], open: [ROUND, crafted] } });
    await waitFor(() => expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(showing()).toBe('only'));
    expect(nextLink()).toBeNull();
    for (const link of screen.queryAllByRole('link')) expect(link.getAttribute('href') ?? '').not.toContain(crafted.slice(0, 4));
  });

  it('a view answer holding an id of the wrong shape gives no queue and no link', async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([ROUND, '../settings']));
    await opened(unmarked());
    await waitFor(() => expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(nextLink()).toBeNull();
    expect(document.querySelector('[data-next-not-reviewed]')).toBeNull();
  });
});

describe('a Next press opens the next round on a page of its own', () => {
  const pending = () => {
    let settle: { resolve: (value: unknown) => void; reject: (error: unknown) => void } = { resolve: () => undefined, reject: () => undefined };
    const promise = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    return { promise, ...settle };
  };

  async function pressNext() {
    const handed = { listSearch: '?view=to-review', reviewQueue: { order: [ROUND, R2, R3], open: [ROUND, R2, R3] } };
    const first = unmarked();
    const next = pending();
    mockApi.getR1Review.mockImplementation((id: string) => (id === ROUND ? Promise.resolve(first) : next.promise));
    open('', handed);
    await screen.findByRole('tablist', { name: 'R1 review sections' });
    expect(screen.getAllByText('Ava Example').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Mark reviewed' })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('link', { name: /^Next not reviewed/ }));
    expect(address).toBe(`/interviews/${R2}`);
    return next;
  }

  it("shows the next round loading while its read is out, with nothing of the round before", async () => {
    const next = await pressNext();
    expect(screen.getByRole('status', { name: 'Loading the R1 review' })).toBeInTheDocument();
    expect(screen.queryAllByText('Ava Example')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Mark reviewed' })).toBeNull();
    expect(nextLink()).toBeNull();
    await act(async () => next.resolve(otherRound(R2)));
    await screen.findByRole('tablist', { name: 'R1 review sections' });
    expect(screen.getAllByText('Person 002').length).toBeGreaterThan(0);
    expect(screen.queryAllByText('Ava Example')).toHaveLength(0);
    // READS for the press: the round's own review (a new page), none of the view, and never who is
    // asking (M045 S8: the sign-in check already holds it).
    expect(mockApi.listR1Queue).not.toHaveBeenCalled();
    expect(mockApi.getR1Review).toHaveBeenCalledTimes(2);
    expect(mockApi.getMe).not.toHaveBeenCalled();
    // The admin's controls are on the new page at once, from that held answer.
    expect(screen.getByRole('button', { name: 'Mark reviewed' })).toBeInTheDocument();
    expect(nextLink()).toHaveAttribute('href', `/interviews/${R3}`);
  });

  it('shows an error, not the round before, when the next round cannot be read', async () => {
    const next = await pressNext();
    await act(async () => next.reject(Object.assign(new Error('Server error'), { status: 500 })));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryAllByText('Ava Example')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Mark reviewed' })).toBeNull();
    expect(screen.queryByText('This page could not be refreshed, so it may be out of date.')).toBeNull();
    expect(address).toBe(`/interviews/${R2}`);
  });
});
