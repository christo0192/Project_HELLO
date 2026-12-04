/**
 * M039: the shared candidate page, every state of design 3.5, and what it must
 * never do: render a link, print a raw enum, show anything the projection did
 * not carry, or call anything but the one shared route for its link.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SharedCandidateView, SharedR1Round } from '../types';
import { SharedCandidatePage, SHARED_DAILY_LIMIT, SHARED_NOT_AVAILABLE } from './SharedCandidatePage';
import { rememberReturnTo, resetReturnToReplay } from '../lib/return-to';

const mockApi = vi.hoisted(() => ({
  getSharedCandidate: vi.fn(),
  getSharedInterviewRound: vi.fn(),
}));

vi.mock('../api', () => ({
  api: mockApi,
  ApiError: class extends Error {
    status = 0;
  },
}));

const auth = vi.hoisted(() => ({
  signOut: vi.fn(),
  user: { email: 'manager@dexity.com' } as { email: string } | null,
}));

vi.mock('../lib/auth', () => ({
  useAuth: () => ({ user: auth.user, signOut: auth.signOut }),
}));

class TestApiError extends Error {
  status: number;
  code: string | null;
  constructor(status: number, code: string | null = null) {
    super(code ?? `status ${status}`);
    this.status = status;
    this.code = code;
  }
}

const CANDIDATE = '11111111-1111-4111-8111-111111111111';
const ROUND = '22222222-2222-4222-8222-222222222222';

const round = (over: Partial<SharedR1Round> = {}): SharedR1Round => ({
  sent_at: '2026-11-20T10:00:00.000Z',
  status: 'completed',
  channel: 'browser',
  result: { state: 'verdict', recommendation: 'hold', overall: 58, has_warnings: false },
  scorecard: {
    scored_at: '2026-11-20T11:00:00.000Z',
    metrics: [
      { name: 'Objection handling', weight_bps: 2500, score: 3, evidence_status: 'scored', rationale: 'Handled the price worry calmly.' },
      { name: 'Urgency & close', weight_bps: 2500, score: null, evidence_status: 'insufficient_evidence', rationale: null },
    ],
  },
  ...over,
});

const view = (over: Partial<SharedCandidateView> = {}): SharedCandidateView => ({
  candidate: { display_name: 'Ava Example', role_title: 'Sales Program Advisor' },
  withheld: false,
  phone: {
    scorecard: {
      scored_at: '2026-11-18T09:00:00.000Z',
      kind: 'v2',
      recommendation: 'advance',
      overall_score: 78,
      score_scale_max: 4,
      weighted_score: 3.1,
      status: 'complete',
      held: false,
      held_reason: null,
      partial: false,
      metrics: [
        { name: 'Communication', weight_bps: 4000, score: 3, evidence_status: 'scored', rationale: 'Clear, structured answers.' },
        { name: 'Motivation', weight_bps: 6000, score: 4, evidence_status: 'scored', rationale: 'Wants to move into sales.' },
      ],
      dimensions: null,
    },
  },
  r1: { rounds: [round()] },
  ...over,
});

function LoginProbe() {
  return <div data-testid="login-page">Login</div>;
}

function renderPage(target: { kind: 'candidate' | 'interview_round'; id: string } = { kind: 'candidate', id: CANDIDATE }) {
  const path = target.kind === 'candidate' ? `/candidates/${target.id}` : `/interviews/${target.id}`;
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/candidates/:id" element={<SharedCandidatePage target={target} />} />
        <Route path="/interviews/:id" element={<SharedCandidatePage target={target} />} />
        <Route path="/unauthorized" element={<div data-testid="unauthorized-page">Blocked</div>} />
        <Route path="/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function ready(body: SharedCandidateView = view()) {
  mockApi.getSharedCandidate.mockResolvedValue(body);
  const rendered = renderPage();
  await screen.findByRole('heading', { level: 1 });
  return rendered;
}

/** Raw stored values that must never reach the screen (M6). */
const RAW_ENUMS = /\b(advance|human_review|in_progress|not_enough_roleplay|not_scored|incomplete_evidence|insufficient_evidence|no_candidate_speech|partial_thin|infra_interrupted|shared_viewer|completed|invited|expired|cancelled|browser|meet)\b/;

beforeEach(() => {
  vi.clearAllMocks();
  auth.user = { email: 'manager@dexity.com' };
  auth.signOut.mockResolvedValue(undefined);
  resetReturnToReplay();
  window.sessionStorage.clear();
});

describe('SharedCandidatePage: loading and the header', () => {
  it('shows a loading state, and nothing else, while the read is out', () => {
    mockApi.getSharedCandidate.mockReturnValue(new Promise(() => undefined));
    renderPage();
    expect(screen.getByText('Loading scorecards…')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
  });

  it('heads the page with the name and the role title only, who is signed in, and Sign out', async () => {
    await ready();
    expect(screen.getByRole('heading', { level: 1, name: 'Ava Example' })).toBeInTheDocument();
    expect(screen.getByText('Sales Program Advisor')).toBeInTheDocument();
    expect(screen.getByText('Signed in as manager@dexity.com')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('asks the candidate route once, by the id of the link, and nothing else', async () => {
    await ready();
    expect(mockApi.getSharedCandidate).toHaveBeenCalledTimes(1);
    expect(mockApi.getSharedCandidate).toHaveBeenCalledWith(CANDIDATE);
    expect(mockApi.getSharedInterviewRound).not.toHaveBeenCalled();
  });

  it('asks the round route for an R1 review link, and shows the same page', async () => {
    mockApi.getSharedInterviewRound.mockResolvedValue(view());
    renderPage({ kind: 'interview_round', id: ROUND });
    expect(await screen.findByRole('heading', { level: 1, name: 'Ava Example' })).toBeInTheDocument();
    expect(mockApi.getSharedInterviewRound).toHaveBeenCalledWith(ROUND);
    expect(mockApi.getSharedCandidate).not.toHaveBeenCalled();
  });

  it('consumes a parked sign-in return-to on arrival', async () => {
    rememberReturnTo(`/candidates/${CANDIDATE}`);
    expect(window.sessionStorage.getItem('ashby.returnTo')).not.toBeNull();
    mockApi.getSharedCandidate.mockReturnValue(new Promise(() => undefined));
    renderPage();
    expect(window.sessionStorage.getItem('ashby.returnTo')).toBeNull();
  });

  it('Sign out signs out and goes to the sign-in page', async () => {
    await ready();
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(auth.signOut).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('login-page')).toBeInTheDocument();
  });
});

describe('SharedCandidatePage: the scorecards', () => {
  it('has no axe violations', async () => {
    const { container } = await ready();
    await expect(container).toHaveNoViolations();
  });

  it('renders no link of any kind, and no raw stored value', async () => {
    const { container } = await ready();
    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(container.textContent ?? '').not.toMatch(RAW_ENUMS);
  });

  it('shows the phone scorecard with the staff words, metrics and reasons', async () => {
    await ready();
    const phone = screen.getByRole('region', { name: 'Phone screening scorecard' });
    expect(within(phone).getByText('Select')).toBeInTheDocument();
    expect(within(phone).getByText('78')).toBeInTheDocument();
    expect(within(phone).getByText('Communication')).toBeInTheDocument();
    expect(within(phone).getByText('Clear, structured answers.')).toBeInTheDocument();
    expect(within(phone).getByText('Weight 40%')).toBeInTheDocument();
    // No evidence quotes on this page, ever.
    expect(within(phone).queryByText('Evidence')).not.toBeInTheDocument();
  });

  it('shows the R1 verdict, ratings and reasons in the review page\'s words', async () => {
    await ready();
    const r1 = screen.getByRole('region', { name: 'R1 interview scorecard' });
    expect(within(r1).getByText('Borderline')).toBeInTheDocument();
    expect(within(r1).getByText('Completed')).toBeInTheDocument();
    expect(within(r1).getByText('Objection handling')).toBeInTheDocument();
    expect(within(r1).getByText('Good')).toBeInTheDocument();
    expect(within(r1).getByText('Handled the price worry calmly.')).toBeInTheDocument();
    expect(within(r1).getByText('Insufficient evidence')).toBeInTheDocument();
    expect(within(r1).queryByText('With warnings')).not.toBeInTheDocument();
  });

  it('says Needs human review for a human_review phone result', async () => {
    const body = view();
    body.phone.scorecard!.recommendation = 'human_review';
    await ready(body);
    const phone = screen.getByRole('region', { name: 'Phone screening scorecard' });
    expect(within(phone).getByText('Needs human review')).toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(RAW_ENUMS);
  });

  it('holds a thin-evidence phone card with the Review tab\'s notice and reason', async () => {
    const body = view();
    body.phone.scorecard = { ...body.phone.scorecard!, held: true, held_reason: 'no_candidate_speech' };
    await ready(body);
    expect(screen.getByText('Not enough interview evidence to decide')).toBeInTheDocument();
    expect(screen.getByText('The candidate did not answer any screening question.')).toBeInTheDocument();
    // The staff notice's HR lines are not this page's to say.
    expect(document.body.textContent ?? '').not.toMatch(/Ashby|re-screen/i);
  });

  it('a held card with no recorded reason says so in the staff words', async () => {
    const body = view();
    body.phone.scorecard = { ...body.phone.scorecard!, held: true, held_reason: null };
    await ready(body);
    expect(screen.getByText('How much of the interview took place could not be confirmed.')).toBeInTheDocument();
  });

  it('shows a v1 card by its dimensions, leaving out the ones with no score', async () => {
    const body = view();
    body.phone.scorecard = {
      ...body.phone.scorecard!,
      kind: 'v1',
      recommendation: 'reject',
      overall_score: 41,
      metrics: [],
      dimensions: { english: null, tone: null, communication: 6, motivation: 5, role_fit: 4 },
    };
    await ready(body);
    const phone = screen.getByRole('region', { name: 'Phone screening scorecard' });
    expect(within(phone).getByText('Reject')).toBeInTheDocument();
    expect(within(phone).getByText('Communication')).toBeInTheDocument();
    expect(within(phone).getByText('Motivation')).toBeInTheDocument();
    expect(within(phone).getByText('Role fit')).toBeInTheDocument();
    expect(within(phone).queryByText('English')).not.toBeInTheDocument();
    expect(within(phone).queryByText('Tone')).not.toBeInTheDocument();
  });

  it('says the scores are withheld while an appeal blocks decision use, and shows none', async () => {
    await ready(
      view({
        withheld: true,
        phone: { scorecard: null },
        r1: { rounds: [round({ result: null, scorecard: null })] },
      }),
    );
    expect(screen.getAllByText('Scorecards are suppressed while an appeal is under review.').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('Borderline')).not.toBeInTheDocument();
    expect(screen.queryByText('No phone screening scorecard yet.')).not.toBeInTheDocument();
  });

  it('says when there is no phone scorecard and no R1 interview yet', async () => {
    await ready(view({ phone: { scorecard: null }, r1: { rounds: [] } }));
    expect(screen.getByText('No phone screening scorecard yet.')).toBeInTheDocument();
    expect(screen.getByText('No R1 interview yet.')).toBeInTheDocument();
  });

  it('shows only the status of a round that is invited or in progress', async () => {
    await ready(
      view({
        r1: {
          rounds: [
            round({ status: 'invited', result: null, scorecard: null }),
            round({ status: 'in_progress', channel: 'meet', result: null, scorecard: null }),
          ],
        },
      }),
    );
    const r1 = screen.getByRole('region', { name: 'R1 interview scorecard' });
    expect(within(r1).getByText('Link sent')).toBeInTheDocument();
    expect(within(r1).getByText('In progress')).toBeInTheDocument();
    expect(within(r1).getByText('Via Meet')).toBeInTheDocument();
    expect(within(r1).queryByText(/AI result/)).not.toBeInTheDocument();
  });

  it('says not enough role-play, and not scored, in the R1 tab\'s words', async () => {
    await ready(
      view({
        r1: {
          rounds: [
            round({ result: { state: 'not_enough_roleplay', recommendation: null, overall: null, has_warnings: false }, scorecard: null }),
            round({ result: { state: 'not_scored', recommendation: null, overall: null, has_warnings: false } }),
          ],
        },
      }),
    );
    expect(screen.getByText('AI result: not scored. There was not enough role-play to score.')).toBeInTheDocument();
    expect(screen.getByText('AI result: not scored.')).toBeInTheDocument();
    // A not-scored round's ratings are no usable result, and said to be.
    expect(screen.getByText('These AI ratings gave no usable result. They are here for human review only.')).toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(RAW_ENUMS);
  });

  it('marks a verdict with warnings', async () => {
    await ready(view({ r1: { rounds: [round({ result: { state: 'verdict', recommendation: 'advance', overall: 71, has_warnings: true } })] } }));
    expect(screen.getByText('With warnings')).toBeInTheDocument();
    expect(screen.getAllByText('Select').length).toBeGreaterThanOrEqual(1);
  });
});

describe('SharedCandidatePage: when the read does not succeed', () => {
  it('a 404 is one plain "not available", with nothing to retry', async () => {
    mockApi.getSharedCandidate.mockRejectedValue(new TestApiError(404, 'not_found'));
    renderPage();
    expect(await screen.findByText(SHARED_NOT_AVAILABLE)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('the daily limit says so, with nothing to retry', async () => {
    mockApi.getSharedCandidate.mockRejectedValue(new TestApiError(429, 'shared_view_daily_limit'));
    renderPage();
    expect(await screen.findByText(SHARED_DAILY_LIMIT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument();
  });

  it.each([
    ['the per-minute limit', new TestApiError(429, 'rate_limit_exceeded')],
    ['a 503', new TestApiError(503, 'service_unavailable')],
    ['a 500', new TestApiError(500)],
    ['the network', new TestApiError(0)],
  ])('%s is an error with a Retry that reads again', async (_label, failure) => {
    mockApi.getSharedCandidate.mockRejectedValueOnce(failure);
    renderPage();
    const retry = await screen.findByRole('button', { name: /try again/i });
    expect(document.body.textContent ?? '').not.toMatch(/service_unavailable|rate_limit_exceeded/);
    mockApi.getSharedCandidate.mockResolvedValue(view());
    await userEvent.click(retry);
    expect(await screen.findByRole('heading', { level: 1, name: 'Ava Example' })).toBeInTheDocument();
    expect(mockApi.getSharedCandidate).toHaveBeenCalledTimes(2);
  });

  it('a 403 (switched off, or access revoked) goes to the blocked page', async () => {
    mockApi.getSharedCandidate.mockRejectedValue(new TestApiError(403, 'authorization_error'));
    renderPage();
    expect(await screen.findByTestId('unauthorized-page')).toBeInTheDocument();
    await waitFor(() => expect(mockApi.getSharedCandidate).toHaveBeenCalledTimes(1));
  });
});
