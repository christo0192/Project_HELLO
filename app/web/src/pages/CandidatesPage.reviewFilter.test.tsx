/**
 * CandidatesPage — "Review: All / Not reviewed / Reviewed" (0171).
 *
 * One always-visible row under the toolbar, with counts, filters the loaded rows client-side on each
 * candidate's latest phone screening, lives in the URL (`?review=`) and AND-s with every other filter. A
 * reviewed row carries a quiet "Reviewed" tick beside the name. An API that does not answer review states
 * (no `review_state` on the rows) shows no control at all, and a `review` in the URL then filters nothing.
 *
 * Every name, email and id here is made up.
 */
import { render, screen, within, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import userEvent from '@testing-library/user-event';
import { CandidatesPage } from './CandidatesPage';
import { mockCandidate, mockRole } from '../test/helpers';
import { funnelTotals } from '../test/funnel';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  getScreeningFunnel: vi.fn(),
};

vi.mock('../api', () => ({
  api: {
    listRoles: (...args: any[]) => mockApi.listRoles(...args),
    listCandidates: (...args: any[]) => mockApi.listCandidates(...args),
    listCandidateAshbyJobs: (...args: any[]) => mockApi.listCandidateAshbyJobs(...args),
    getScreeningFunnel: (...args: any[]) => mockApi.getScreeningFunnel(...args),
    uploadResume: vi.fn(),
    startLiveKitScreening: vi.fn().mockRejectedValue(new Error('mock')),
  },
  ApiError: class extends Error {},
}));

const REVIEWER = 'user-reviewer-0000-0000-000000000001';

const cand = (id: string, name: string, state: 'reviewed' | 'not_reviewed' | null, status = 'screened') => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  phone_e164: null,
  status,
  review_state: state,
  reviewed_at: state === 'reviewed' ? '2026-12-10T09:00:00.000Z' : null,
  reviewed_by: state === 'reviewed' ? REVIEWER : null,
});

const ROWS = [
  cand('c1', 'Avery Example', 'reviewed'),
  cand('c2', 'Blake Example', 'not_reviewed'),
  cand('c3', 'Casey Example', 'not_reviewed'),
  cand('c4', 'Devon Example', null, 'queued'),
];

function Probe() {
  return <output data-testid="location">{useLocation().search}</output>;
}

function renderPage(entry = '/candidates') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/candidates" element={<><CandidatesPage /><Probe /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

const reviewControl = () => screen.getByRole('group', { name: /filter by review mark/i });
const names = () =>
  screen.queryAllByRole('link')
    .filter((link) => /^\/candidates\/c\d$/.test(link.getAttribute('href') ?? ''))
    .map((link) => link.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.listRoles.mockResolvedValue([{ ...mockRole, id: 'role-1', title: 'Advisor Example' }]);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: 4 }) });
});

describe('the review filter', () => {
  it('shows one row with the three choices and their counts', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage();
    const control = await waitFor(reviewControl);
    const buttons = within(control).getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual(['All4', 'Not reviewed2', 'Reviewed1']);
    expect(within(control).getByRole('button', { name: /^All/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Review:')).toBeInTheDocument();
  });

  it('shows only the not reviewed rows in one press, and puts the choice in the URL', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage();
    await userEvent.click(within(await waitFor(reviewControl)).getByRole('button', { name: /^Not reviewed/ }));
    await waitFor(() => expect(names()).toEqual(['Blake Example', 'Casey Example']));
    expect(screen.getByTestId('location').textContent).toContain('review=not_reviewed');
  });

  it('opens on a link\'s choice, and AND-s it with the search', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage('/candidates?review=not_reviewed&q=casey');
    await waitFor(() => expect(names()).toEqual(['Casey Example']));
    // The counts follow the other filters and the search.
    expect(within(reviewControl()).getAllByRole('button').map((button) => button.textContent)).toEqual(['All1', 'Not reviewed1', 'Reviewed0']);
  });

  it('leaves a candidate with nothing to review out of both choices', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage('/candidates?review=reviewed');
    await waitFor(() => expect(names()).toEqual(['Avery Example']));
  });

  it('gives a reviewed row a quiet tick beside the name, with who and when', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage();
    await waitFor(reviewControl);
    const ticks = document.querySelectorAll('[data-reviewed-tick]');
    expect(ticks).toHaveLength(1);
    expect(ticks[0].textContent).toContain('Reviewed');
    expect(ticks[0].getAttribute('title')).toMatch(/^Reviewed by Reviewer user · /);
  });
});

describe('against an API that does not answer review states', () => {
  it('shows no review control, no tick, and filters nothing for a review in the URL', async () => {
    const older = ROWS.map(({ review_state: _s, reviewed_at: _a, reviewed_by: _b, ...row }) => row);
    mockApi.listCandidates.mockResolvedValue(older);
    renderPage('/candidates?review=not_reviewed');
    await waitFor(() => expect(names()).toHaveLength(4));
    expect(screen.queryByRole('group', { name: /filter by review mark/i })).toBeNull();
    expect(document.querySelectorAll('[data-reviewed-tick]')).toHaveLength(0);
  });
});
