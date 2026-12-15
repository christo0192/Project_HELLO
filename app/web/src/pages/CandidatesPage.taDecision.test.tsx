/**
 * CandidatesPage — the TA decision sub-status (0198).
 *
 * Inside the Filters panel, nested in AI recommendation: "TA screening (Christy)" with TA accepted, TA
 * rejected and TA pending, counted over the ticked recommendations (all three when none is ticked), and
 * a line of its own under it says how many are not tracked in Ashby. Ticks narrow the list (AND with the
 * recommendation), become chips and live in the URL as `ta`. Each row with a decision says it after the
 * verdict, in plain secondary ink. Rows that carry no TA decision (the server has it switched off, or
 * an older API) hide the group, keep a link's `ta` and its chips, narrow nothing and say so.
 *
 * Every name, email and id here is made up.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { closeFilters, filtersButton, openFilters } from '../test/candidateFilters';
import { funnelTotals } from '../test/funnel';
import { mockCandidate, mockRole } from '../test/helpers';
import { CandidatesPage } from './CandidatesPage';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  uploadResume: vi.fn(),
  getScreeningFunnel: vi.fn(),
};

vi.mock('../api', () => ({
  api: {
    listRoles: (...args: any[]) => mockApi.listRoles(...args),
    listCandidates: (...args: any[]) => mockApi.listCandidates(...args),
    listCandidateAshbyJobs: (...args: any[]) => mockApi.listCandidateAshbyJobs(...args),
    uploadResume: (...args: any[]) => mockApi.uploadResume(...args),
    getScreeningFunnel: (...args: any[]) => mockApi.getScreeningFunnel(...args),
    startLiveKitScreening: vi.fn().mockRejectedValue(new Error('mock')),
  },
  ApiError: class extends Error {},
}));

const ROLE = 'role-sales';
const JOB = 'aaaaaaaa-0000-4000-8000-000000000001';
const ROLES = [{ ...mockRole, id: ROLE, title: 'Sales Advisor', has_ashby_mapping: true, ashby_mapping_statuses: ['enabled'] }];
const JOBS = [{ id: JOB, name: 'Sales Advisor India', status: 'enabled', role_id: ROLE, rubric_metrics: [] }];

type Ta = 'accepted' | 'rejected' | 'pending' | null;
const cand = (id: string, name: string, rec: 'advance' | 'hold' | 'reject' | null, ta: Ta) => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  phone_e164: null,
  status: rec ? 'screened' : 'new',
  role_id: ROLE,
  ashby_job_status: 'enabled',
  ashby_job_id: JOB,
  latest_recommendation: rec,
  latest_score: rec ? 70 : null,
  review_state: rec ? 'not_reviewed' : null,
  reviewed_at: null,
  reviewed_by: null,
  rubric: null,
  ta_decision: ta,
});

const ROWS = [
  cand('c1', 'Avery Accepted', 'advance', 'accepted'),
  cand('c2', 'Blake Pending', 'advance', 'pending'),
  cand('c3', 'Casey Rejected', 'hold', 'rejected'),
  // A Select with no tracked Ashby application: not tracked in Ashby.
  cand('c4', 'Devon Untracked', 'advance', null),
  cand('c5', 'Emery Pending', 'hold', 'pending'),
  cand('c6', 'Gray New', null, null),
];

let seen: { path: string; state: unknown; search: string } = { path: '', state: null, search: '' };
function Probe() {
  const location = useLocation();
  seen = { path: location.pathname, state: location.state, search: location.search };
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

const names = () =>
  Array.from(screen.getByRole('table').querySelectorAll('tbody tr')).map((row) => row.querySelector('a')?.textContent ?? '');
const search = () => decodeURIComponent(screen.getByTestId('location').textContent ?? '');
const recGroup = () => within(openFilters()).getByRole('group', { name: 'AI recommendation' });
const queryTaGroup = () => within(openFilters()).queryByRole('group', { name: 'TA screening (Christy)' });
const taGroup = () => within(recGroup()).getByRole('group', { name: 'TA screening (Christy)' });
const taCount = (value: string) => taGroup().querySelector(`[data-option-count="${value}"]`)?.textContent;
const chips = () =>
  Array.from(document.querySelectorAll('[data-active-filters] [data-chip-remove]')).map((b) => b.getAttribute('aria-label'));

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.listRoles.mockResolvedValue(ROLES);
  mockApi.listCandidates.mockResolvedValue(ROWS);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: JOBS });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: ROWS.length }) });
});

describe('the TA screening group', () => {
  it('sits inside AI recommendation with a count per decision, and says how many are not tracked in Ashby', async () => {
    renderPage();
    await screen.findByText('Avery Accepted');
    await waitFor(() => expect(queryTaGroup()).not.toBeNull());
    expect(within(taGroup()).getAllByRole('checkbox').map((c) => c.getAttribute('data-filter-option')))
      .toEqual(['accepted', 'rejected', 'pending']);
    expect(within(taGroup()).getByRole('checkbox', { name: 'TA pending' })).toHaveAccessibleDescription('2 candidates');
    expect(['accepted', 'rejected', 'pending'].map(taCount)).toEqual(['1', '1', '2']);
    // Its own line under the TA group, on the base of the three counts; the "Of N" line is unchanged.
    expect(recGroup().querySelector('[data-ta-group] [data-ta-untracked]')).toHaveTextContent(/^1 not tracked in Ashby$/);
    const ofLine = within(recGroup()).getByText(/^Of 5 with a recommendation\.$/);
    expect(ofLine.textContent).not.toContain('Ashby');
  });

  it('with Select ticked the untracked line counts Select only, and "Of N" still counts every recommendation', async () => {
    renderPage('/candidates?recommendation=advance');
    await screen.findByText('Avery Accepted');
    await waitFor(() => expect(queryTaGroup()).not.toBeNull());
    expect(['accepted', 'rejected', 'pending'].map(taCount)).toEqual(['1', '0', '1']);
    expect(recGroup().querySelector('[data-ta-group] [data-ta-untracked]')).toHaveTextContent(/^1 not tracked in Ashby$/);
    expect(within(recGroup()).getByText(/^Of 5 with a recommendation\.$/)).toBeTruthy();
  });

  it('counts only the ticked recommendations', async () => {
    renderPage('/candidates?recommendation=hold');
    await screen.findByText('Casey Rejected');
    await waitFor(() => expect(queryTaGroup()).not.toBeNull());
    expect(['accepted', 'rejected', 'pending'].map(taCount)).toEqual(['0', '1', '1']);
    // No untracked Borderline: the line says nothing about Ashby.
    expect(recGroup().querySelector('[data-ta-untracked]')).toBeNull();
  });

  it('narrows the list with the recommendation (AND); the URL, the chips and the bubble follow', async () => {
    renderPage();
    await screen.findByText('Avery Accepted');
    await waitFor(() => expect(queryTaGroup()).not.toBeNull());
    fireEvent.click(within(taGroup()).getByRole('checkbox', { name: 'TA pending' }));
    await waitFor(() => expect(search()).toContain('ta=pending'));
    closeFilters();
    await waitFor(() => expect(names().sort()).toEqual(['Blake Pending', 'Emery Pending']));
    fireEvent.click(within(recGroup()).getByRole('checkbox', { name: /Select/ }));
    closeFilters();
    await waitFor(() => expect(names()).toEqual(['Blake Pending']));
    expect(search()).toMatch(/recommendation=advance&ta=pending/);
    expect(chips()).toEqual(expect.arrayContaining(['Remove filter Rec: Select', 'Remove filter TA pending']));
    expect(filtersButton()).toHaveAccessibleName('Filters, 2 active');
    // Untracked is in none of the three: Devon (Select, not tracked) never matches.
    fireEvent.click(within(taGroup()).getByRole('checkbox', { name: 'TA accepted' }));
    fireEvent.click(within(taGroup()).getByRole('checkbox', { name: 'TA rejected' }));
    closeFilters();
    await waitFor(() => expect(search()).toContain('ta=accepted,rejected,pending'));
    expect(names().sort()).toEqual(['Avery Accepted', 'Blake Pending']);
  });

  it('removes a decision with its chip, and every one with the panel\'s Clear all', async () => {
    renderPage('/candidates?ta=accepted,rejected');
    await screen.findByText('Avery Accepted');
    await waitFor(() => expect(names().sort()).toEqual(['Avery Accepted', 'Casey Rejected']));
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter TA rejected' }));
    await waitFor(() => expect(names()).toEqual(['Avery Accepted']));
    expect(search()).toContain('ta=accepted');
    fireEvent.click(within(openFilters()).getByRole('button', { name: 'Clear all filters in this panel' }));
    await waitFor(() => expect(search()).not.toContain('ta='));
  });

  it('labels each row with a decision after its verdict, and no row without one', async () => {
    renderPage();
    await screen.findByText('Avery Accepted');
    const row = (name: string) => screen.getByRole('link', { name }).closest('tr')!;
    expect(row('Avery Accepted').querySelector('[data-ta-decision]')?.textContent).toBe('TA accepted');
    expect(row('Casey Rejected').querySelector('[data-ta-decision]')?.textContent).toBe('TA rejected');
    expect(row('Blake Pending').querySelector('[data-ta-decision]')?.textContent).toBe('TA pending');
    expect(row('Devon Untracked').querySelector('[data-ta-decision]')).toBeNull();
    expect(row('Gray New').querySelector('[data-ta-decision]')).toBeNull();
  });
});

describe('rows with no TA decision (switched off, or an older API)', () => {
  it('hide the group, keep a link\'s ta and its chip, narrow nothing and say so; rows that carry it restore the filter', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS.map(({ ta_decision: _t, ...row }) => row));
    const first = renderPage('/candidates?ta=pending');
    await screen.findByText('Avery Accepted');
    await waitFor(() => expect(document.querySelector('[data-ta-unavailable]')?.textContent)
      .toBe('TA decisions are not available right now, so the TA filter is not applied.'));
    expect(names()).toContain('Avery Accepted');
    expect(names()).toContain('Gray New');
    expect(search()).toContain('ta=pending');
    expect(chips()).toContain('Remove filter TA pending');
    expect(queryTaGroup()).toBeNull();
    expect(document.querySelector('[data-ta-decision]')).toBeNull();
    closeFilters();
    const kept = search();
    first.unmount();

    mockApi.listCandidates.mockResolvedValue(ROWS);
    renderPage(`/candidates${kept}`);
    await screen.findByText('Blake Pending');
    await waitFor(() => expect(names().sort()).toEqual(['Blake Pending', 'Emery Pending']));
    expect(document.querySelector('[data-ta-unavailable]')).toBeNull();
  });
});

describe('"Next not reviewed" follows the TA filter', () => {
  it('hands over only the rows the TA filter lets through', async () => {
    renderPage('/candidates?ta=pending');
    await screen.findByText('Blake Pending');
    await waitFor(() => expect(names().sort()).toEqual(['Blake Pending', 'Emery Pending']));
    await userEvent.click(screen.getByRole('link', { name: 'Blake Pending' }));
    const queue = (seen.state as { reviewQueue?: { order: string[]; open: string[] } }).reviewQueue!;
    expect([...queue.order].sort()).toEqual(['c2', 'c5']);
  });
});
