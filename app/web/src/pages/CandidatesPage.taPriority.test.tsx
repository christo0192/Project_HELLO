/**
 * CandidatesPage: the review priority (0244, M058), the legacy list.
 *
 * A TA-pending candidate with a band shows "High priority" (and so on) beside "TA pending", in words with a
 * hover; nobody else does. Inside the existing Filters panel, under "TA pending", a "Review priority" group
 * narrows the TA-pending candidates to the ticked bands and lives in the URL as `priority`; ticking one ticks
 * "TA pending". No new row of controls. Rows that carry no priority (switched off, an older API) hide the
 * group, keep a link's `priority` and its chips, narrow nothing by it and say so.
 *
 * Every name, email and id here is made up.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openFilters } from '../test/candidateFilters';
import { funnelTotals } from '../test/funnel';
import { mockCandidate, mockRole } from '../test/helpers';
import { CandidatesPage } from './CandidatesPage';
import { TA_PRIORITY_HOVER, TA_PRIORITY_UNAVAILABLE_NOTE } from '../components/talent/candidateFilters';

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
type Band = 'high' | 'medium' | 'low' | null;
const cand = (id: string, name: string, ta: Ta, band: Band, withField = true) => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  phone_e164: null,
  status: 'screened',
  role_id: ROLE,
  ashby_job_status: 'enabled',
  ashby_job_id: JOB,
  latest_recommendation: 'advance',
  latest_score: 70,
  review_state: 'not_reviewed',
  reviewed_at: null,
  reviewed_by: null,
  rubric: null,
  ta_decision: ta,
  ...(withField ? { ta_priority: band } : {}),
});

const ROWS = [
  cand('c1', 'Avery Accepted', 'accepted', null),
  cand('c2', 'Blake High', 'pending', 'high'),
  cand('c3', 'Casey Low', 'pending', 'low'),
  cand('c4', 'Devon Unbanded', 'pending', null),
  cand('c5', 'Emery Medium', 'pending', 'medium'),
];

function Probe() {
  const location = useLocation();
  return <output data-testid="location">{location.search}</output>;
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

const names = () =>
  Array.from(screen.getByRole('table').querySelectorAll('tbody tr')).map((row) => row.querySelector('a')?.textContent ?? '');
const search = () => decodeURIComponent(screen.getByTestId('location').textContent ?? '');
const taGroup = () => within(openFilters()).getByRole('group', { name: 'TA screening (Christy)' });
const queryPriorityGroup = () => within(openFilters()).queryByRole('group', { name: 'Review priority' });
const chips = () =>
  Array.from(document.querySelectorAll('[data-active-filters] [data-chip-remove]')).map((b) => b.getAttribute('aria-label'));

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.listRoles.mockResolvedValue(ROLES);
  mockApi.listCandidates.mockResolvedValue(ROWS);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: JOBS });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: ROWS.length }) });
});

describe('the review priority chip', () => {
  it('shows beside TA pending only, in words, with the hover', async () => {
    renderPage();
    await screen.findByText('Blake High');
    const chip = (name: string) => screen.getByText(name).closest('tr')!.querySelector('[data-ta-priority]');
    expect(chip('Blake High')!.textContent).toBe('High priority');
    expect(chip('Blake High')!.getAttribute('title')).toBe(TA_PRIORITY_HOVER.high);
    expect(chip('Emery Medium')!.textContent).toBe('Medium priority');
    expect(chip('Casey Low')!.textContent).toBe('Low priority');
    expect(chip('Devon Unbanded')).toBeNull();
    expect(chip('Avery Accepted')).toBeNull();
    // It follows the TA pending words in the same cell.
    const cell = chip('Blake High')!.closest('td')!;
    const pending = cell.querySelector('[data-ta-decision="pending"]')!;
    expect(pending.compareDocumentPosition(chip('Blake High')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('the Review priority filter', () => {
  it('lives in the panel under TA pending; ticking High ticks TA pending and narrows the list to High', async () => {
    renderPage();
    await screen.findByText('Blake High');
    await waitFor(() => expect(queryPriorityGroup()).not.toBeNull());
    const group = within(taGroup()).getByRole('group', { name: 'Review priority' });
    fireEvent.click(within(group).getByRole('checkbox', { name: 'High' }));
    await waitFor(() => expect(search()).toBe('?ta=pending&priority=high'));
    expect(names()).toEqual(['Blake High']);
    expect(chips()).toEqual(expect.arrayContaining(['Remove filter TA pending', 'Remove filter High priority']));
    // The Filters button counts the priority once.
    expect(screen.getByRole('button', { name: /^Filters/ })).toHaveAccessibleName('Filters, 2 active');
  });

  it('two bands from a link; removing the TA pending chip clears them too', async () => {
    renderPage('/candidates?ta=pending&priority=high,low');
    await screen.findByText('Blake High');
    expect(names().sort()).toEqual(['Blake High', 'Casey Low']);
    const remove = document.querySelector('[data-active-filters] [aria-label="Remove filter TA pending"]') as HTMLElement;
    fireEvent.click(remove);
    await waitFor(() => expect(search()).toBe(''));
  });

  it('rows that carry no priority: the group is hidden, a link keeps its chips, narrows nothing by it, and says so', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS.map((r) => {
      const { ta_priority: _p, ...rest } = r as Record<string, unknown>;
      return rest;
    }));
    renderPage('/candidates?ta=pending&priority=high');
    await screen.findByText('Blake High');
    expect(names().sort()).toEqual(['Blake High', 'Casey Low', 'Devon Unbanded', 'Emery Medium']);
    expect(screen.getByText(TA_PRIORITY_UNAVAILABLE_NOTE)).toBeInTheDocument();
    expect(chips()).toContain('Remove filter High priority');
    // The tick can still be taken off from the panel.
    const group = within(taGroup()).getByRole('group', { name: 'Review priority' });
    expect(within(group).getByRole('checkbox', { name: 'High' })).toBeChecked();
  });

  it('is not offered when the rows carry no priority and none is chosen', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS.map((r) => {
      const { ta_priority: _p, ...rest } = r as Record<string, unknown>;
      return rest;
    }));
    renderPage();
    await screen.findByText('Blake High');
    expect(queryPriorityGroup()).toBeNull();
    expect(document.querySelector('[data-ta-priority]')).toBeNull();
  });
});
