/**
 * CandidatesPage hands its order and its not-reviewed rows to the candidate page, for "Next not reviewed"
 * (owner-approved sample, 2026-12-10): in router state, on the name link and the row's Review button, with
 * the filters and the sort as they are, every page of the list. None against an API without review states.
 *
 * Every name, email and id here is made up.
 */
import { render, screen } from '@testing-library/react';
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

let seen: { path: string; state: unknown } = { path: '', state: null };
function Probe() {
  const location = useLocation();
  seen = { path: location.pathname, state: location.state };
  return <output data-testid="location">{location.search}</output>;
}

function renderPage(entry = '/candidates') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/candidates" element={<><CandidatesPage /><Probe /></>} />
        <Route path="/candidates/:id" element={<Probe />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.listRoles.mockResolvedValue([{ ...mockRole, id: 'role-1', title: 'Advisor Example' }]);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: 4 }) });
});

describe('the list hands its review queue to the candidate page', () => {
  it('in the order shown, with the filters applied, on the name link', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage('/candidates?status=screened');
    await userEvent.click(await screen.findByRole('link', { name: 'Blake Example' }));
    expect(seen.path).toBe('/candidates/c2');
    expect(seen.state).toEqual({
      listSearch: '?status=screened',
      reviewQueue: { order: ['c1', 'c2', 'c3'], open: ['c2', 'c3'] },
    });
  });

  it("on the row's Review button too", async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage();
    await screen.findByRole('link', { name: 'Avery Example' });
    const review = screen.getAllByRole('link').find((link) => link.getAttribute('href') === '/candidates/c1?tab=phone')!;
    expect(review, screen.getAllByRole('link').map((link) => `${link.textContent} ${link.getAttribute('href')}`).join(' | ')).toBeDefined();
    await userEvent.click(review);
    expect((seen.state as { reviewQueue?: unknown }).reviewQueue).toEqual({ order: ['c1', 'c2', 'c3', 'c4'], open: ['c2', 'c3'] });
  });

  it('hands none over against an API without review states', async () => {
    const older = ROWS.map(({ review_state: _s, reviewed_at: _a, reviewed_by: _b, ...row }) => row);
    mockApi.listCandidates.mockResolvedValue(older);
    renderPage();
    await userEvent.click(await screen.findByRole('link', { name: 'Blake Example' }));
    expect(seen.state).toEqual({ listSearch: '', reviewQueue: null });
  });
});
