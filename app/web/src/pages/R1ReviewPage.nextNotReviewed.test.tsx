/**
 * R1 review page: "Next not reviewed" (owner-approved sample, 2026-12-10). The next round in the queue's Not
 * reviewed view, in its order. A Next press hands the queue on in router state, so the next page reads
 * nothing; the view is read once (its first page) only when no queue was handed over, or the handed one has
 * no other round left. No link for a shared viewer, nor on an API that does not answer marks.
 *
 * Every name and id here is made up.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  R1RecordingSummary,
  R1ReviewAssessment,
  R1ReviewAttempt,
  R1ReviewResponse,
  R1ReviewTurn,
  R1TurnPhase,
} from '../lib/r1-types';
import { R1ReviewPage } from './R1ReviewPage';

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

const shared = vi.hoisted(() => ({ on: false }));
vi.mock('../lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/auth')>()),
  useIsSharedViewer: () => shared.on,
}));

vi.mock('../api', () => ({
  api: mockApi,
  ApiError: class extends Error {
    status = 0;
  },
}));

const ROUND = 'round-1';
const CANDIDATE = 'cand-1';
const START = 1_800_000_000_000;
const ME_ADMIN = { userId: 'admin-1', role: 'admin' };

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


const MARK = { reviewed_at: '2026-12-11T09:00:00.000Z', reviewed_by: 'admin-1', attempt_session_id: 's1', stale: false };
const queueRound = (id: string) => ({ id, candidate_id: `cand-${id}`, candidate_name: `Person ${id}`, status: 'completed', attempts: [], review_mark: null });
const queueAnswer = (ids: string[], counts: unknown = { 'to-review': ids.length, 'in-progress': 0, reviewed: 0, all: ids.length }) => ({
  view: 'to-review', sort: 'oldest', page: 1, page_size: 25, total: ids.length, rounds: ids.map(queueRound), r1_deployed: true, counts,
});
const unmarked = () => review({ round: { ...review().round, review_mark: null } });
const nextLink = () => screen.queryByRole('link', { name: /^Next not reviewed/ });

beforeEach(() => {
  vi.clearAllMocks();
  shared.on = false;
  mockApi.getMe.mockResolvedValue(ME_ADMIN);
  mockApi.listRoundNotes.mockResolvedValue({ notes: [] });
  mockApi.getR1Recording.mockReturnValue(new Promise(() => {}));
});

describe('Next not reviewed on the R1 review', () => {
  it('reads the Not reviewed view once, in its order, and links to the round after this one', async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer(['round-0', ROUND, 'round-2']));
    await opened(unmarked(), '', { listSearch: '?view=to-review' });
    const link = await waitFor(() => {
      const found = nextLink();
      expect(found).not.toBeNull();
      return found!;
    });
    expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1);
    expect(mockApi.listR1Queue).toHaveBeenCalledWith({ view: 'to-review', sort: 'oldest' });
    expect(link).toHaveAttribute('href', '/interviews/round-2');
    expect(link).toHaveAccessibleDescription('2 others not reviewed in this list');
    await userEvent.click(link);
    expect(address).toBe('/interviews/round-2');
    expect(addressState).toEqual({ listSearch: '?view=to-review', reviewQueue: { order: ['round-0', ROUND, 'round-2'], open: ['round-0', ROUND, 'round-2'] } });
  });

  it("reads in the list's own order when the reviewer came from that view", async () => {
    mockApi.listR1Queue.mockResolvedValue(queueAnswer([ROUND, 'round-9']));
    await opened(unmarked(), '', { listSearch: '?view=to-review&sort=newest&page=2' });
    await waitFor(() => expect(nextLink()).not.toBeNull());
    expect(mockApi.listR1Queue).toHaveBeenCalledWith({ view: 'to-review', sort: 'newest' });
  });

  it('reads nothing when a Next press handed the queue on, and a mark here leaves this round out of what it hands on', async () => {
    mockApi.markR1Reviewed.mockResolvedValue({ review_mark: MARK });
    const handed = { listSearch: '?view=all', reviewQueue: { order: ['round-0', ROUND, 'round-2'], open: [ROUND, 'round-2'] } };
    await opened(unmarked(), '', handed);
    expect(await screen.findByRole('link', { name: /^Next not reviewed/ })).toHaveAttribute('href', '/interviews/round-2');
    expect(nextLink()).toHaveAccessibleDescription('1 other not reviewed in this list');
    await userEvent.click(await screen.findByRole('button', { name: 'Mark reviewed' }));
    await screen.findByRole('button', { name: /Undo/ });
    expect(mockApi.listR1Queue).not.toHaveBeenCalled();
    mockApi.listR1Queue.mockResolvedValue(queueAnswer(['round-2']));
    await userEvent.click(nextLink()!);
    expect(addressState).toEqual({ listSearch: '?view=all', reviewQueue: { order: ['round-0', ROUND, 'round-2'], open: ['round-2'] } });
    // On round-2 the handed queue has no other round left: the list is checked once, as it is now.
    await waitFor(() => expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1));
  });

  it('wraps once to the start of the list', async () => {
    const handed = { reviewQueue: { order: ['round-0', 'round-1b', ROUND], open: ['round-0', ROUND] } };
    await opened(unmarked(), '', handed);
    expect(await screen.findByRole('link', { name: /^Next not reviewed/ })).toHaveAttribute('href', '/interviews/round-0');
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
    await waitFor(() => expect(document.querySelector('[data-next-not-reviewed="only"]')).not.toBeNull());
    expect(screen.getByText('All others reviewed')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Mark reviewed' }));
    await waitFor(() => expect(document.querySelector('[data-next-not-reviewed="all"]')).not.toBeNull());
    expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1);
  });

  it('shows no link and reads nothing on an API that does not answer marks', async () => {
    await opened(review());
    expect(nextLink()).toBeNull();
    expect(mockApi.listR1Queue).not.toHaveBeenCalled();
  });

  it('shows no link when the view does not follow marks on this API (no counts)', async () => {
    const { counts: _none, ...older } = queueAnswer(['round-0', ROUND]);
    mockApi.listR1Queue.mockResolvedValue(older);
    await opened(unmarked());
    await waitFor(() => expect(mockApi.listR1Queue).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(nextLink()).toBeNull();
    expect(document.querySelector('[data-next-not-reviewed]')).toBeNull();
  });

  it('shows no link and reads nothing for a shared viewer, even with a queue in its history', async () => {
    shared.on = true;
    await opened(unmarked(), '', { reviewQueue: { order: [ROUND, 'round-2'], open: [ROUND, 'round-2'] } });
    expect(nextLink()).toBeNull();
    expect(mockApi.listR1Queue).not.toHaveBeenCalled();
  });
});
