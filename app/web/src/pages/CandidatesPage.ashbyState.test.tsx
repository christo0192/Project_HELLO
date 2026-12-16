/**
 * CandidatesPage — the Active / Paused Ashby job scope is gone (owner, 2026-12-16): no control, and an
 * old `?ashby=` link opens the full list with the key taken out of the address. Also: the search box
 * living in the filter row, and the list's edge states.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import userEvent from '@testing-library/user-event';
import { pickOption } from '../components/design/__tests__/helpers';
import { CandidatesPage } from './CandidatesPage';
import { mockCandidate, mockRole } from '../test/helpers';
import { EMPTY_FUNNEL_TOTALS } from '../test/funnel';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  uploadResume: vi.fn(),
  getScreeningFunnel: vi.fn(),
};

vi.mock('../api', () => ({
  api: {
    listRoles: (...args: any[]) => mockApi.listRoles(...args),
    listCandidates: (...args: any[]) => mockApi.listCandidates(...args),
    uploadResume: (...args: any[]) => mockApi.uploadResume(...args),
    getScreeningFunnel: (...args: any[]) => mockApi.getScreeningFunnel(...args),
    startLiveKitScreening: vi.fn().mockRejectedValue(new Error('mock')),
  },
  ApiError: class extends Error {},
}));

const role = (id: string, title: string, statuses?: string[]) => ({
  ...mockRole,
  id,
  title,
  has_ashby_mapping: (statuses ?? []).length > 0,
  ...(statuses ? { ashby_mapping_statuses: statuses } : {}),
});

const ROLES = [
  role('r-live', 'Live Role', ['enabled']),
  role('r-paused', 'Paused Role', ['paused']),
  role('r-drift', 'Drift Role', ['drift']),
  role('r-none', 'Unmapped Role', []),
];

const cand = (id: string, name: string, roleId: string | null, status = 'new') => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  role_id: roleId,
  status,
});

const CANDIDATES = [
  cand('c1', 'Livia Live', 'r-live'),
  cand('c2', 'Lars Live', 'r-live', 'screened'),
  cand('c3', 'Paula Paused', 'r-paused'),
  cand('c4', 'Dara Drift', 'r-drift'),
  cand('c5', 'Nobody Role', null),
];

function Probe() {
  return <output data-testid="location">{useLocation().search}</output>;
}

function renderPage(entry = '/candidates') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <CandidatesPage />
      <Probe />
    </MemoryRouter>,
  );
}

const names = () =>
  Array.from(screen.getByRole('table').querySelectorAll('tbody tr')).map(
    (row) => row.querySelector('a')?.textContent ?? '',
  );

describe('CandidatesPage: the Active / Paused box is gone (owner, 2026-12-16)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.listRoles.mockResolvedValue(ROLES);
    mockApi.listCandidates.mockResolvedValue(CANDIDATES);
    mockApi.getScreeningFunnel.mockResolvedValue({ totals: EMPTY_FUNNEL_TOTALS });
  });

  it('draws no Active / Paused control', async () => {
    renderPage();
    await screen.findByText('Livia Live');
    expect(screen.queryByRole('group', { name: 'Filter by Ashby job status' })).not.toBeInTheDocument();
    expect(names()).toHaveLength(5);
  });

  it('an old ?ashby= link opens the full list, and the key leaves the address (page and sort kept)', async () => {
    renderPage('/candidates?ashby=paused&status=new&sort=date');
    await screen.findByText('Livia Live');
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?status=new&sort=date'));
    expect(screen.queryByText(/Ashby jobs:/)).not.toBeInTheDocument();
    // Every candidate with status new, whatever its job's state.
    expect(names().sort()).toEqual(['Dara Drift', 'Livia Live', 'Nobody Role', 'Paula Paused']);
  });

  it('an ?ashby= alone leaves an empty address and no "Active filters" line', async () => {
    renderPage('/candidates?ashby=active');
    await screen.findByText('Livia Live');
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(''));
    expect(screen.queryByText('Active filters:')).not.toBeInTheDocument();
    expect(names()).toHaveLength(5);
  });
});

describe('CandidatesPage search lives in the filter row', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.listRoles.mockResolvedValue(ROLES);
    mockApi.listCandidates.mockResolvedValue(CANDIDATES);
    mockApi.getScreeningFunnel.mockResolvedValue({ totals: EMPTY_FUNNEL_TOTALS });
  });

  it('puts the searchbox in the Filters panel, so the rows start higher up the page', async () => {
    renderPage();
    const box = await screen.findByRole('searchbox', { name: 'Search candidates' });
    expect(screen.getByRole('region', { name: 'Filters' }).contains(box)).toBe(true);
    const panel = screen.getByRole('region', { name: 'Candidate list' });
    expect(panel.contains(screen.getByRole('table'))).toBe(true);
  });

  it('keeps the box mounted when a search matches nothing, so it can be cleared', async () => {
    renderPage('/candidates?q=zzzznomatch');
    expect(await screen.findByText(/No candidates match/)).toBeInTheDocument();
    const box = screen.getByRole('searchbox', { name: 'Search candidates' });
    expect(box).toHaveValue('zzzznomatch');
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear search' })[0]);
    expect(await screen.findByText('Livia Live')).toBeInTheDocument();
  });
});

// ─── PR #359 review fixes ────────────────────────────────────────────────

/** Candidates that carry the per-candidate `ashby_job_status` (current API). */
const withStatus = (c: ReturnType<typeof cand>, ashby_job_status: 'enabled' | 'paused' | 'drift' | null) => ({
  ...c,
  ashby_job_status,
});

const ONE_ROLE_TWO_JOBS = [
  withStatus(cand('c1', 'Livia Live', 'r-live'), 'enabled'),
  withStatus(cand('c2', 'Pavel Paused', 'r-live'), 'paused'),
  withStatus(cand('c3', 'Nora NoLink', 'r-live'), null),
  withStatus(cand('c4', 'Pia Paused', 'r-paused'), 'paused'),
];

/** The API's role filter: only rows of the asked role come back. */
const byRole = (rows: any[]) => (roleId?: string) =>
  Promise.resolve(roleId ? rows.filter((r) => r.role_id === roleId) : rows);

describe('Candidates list edge states', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.listRoles.mockResolvedValue(ROLES);
    mockApi.listCandidates.mockImplementation(byRole(ONE_ROLE_TWO_JOBS));
    mockApi.getScreeningFunnel.mockResolvedValue({ totals: EMPTY_FUNNEL_TOTALS });
  });

  it('never shows the loading panel and "No candidates yet" together', async () => {
    // Roles never settle, candidates are empty.
    mockApi.listRoles.mockReturnValue(new Promise(() => {}));
    mockApi.listCandidates.mockResolvedValue([]);
    renderPage('/candidates');
    // The list no longer waits for the roles (no Active / Paused scope needs them): it says it is empty.
    expect(await screen.findByText('No candidates yet')).toBeInTheDocument();
    expect(screen.queryByText('Loading candidates…')).not.toBeInTheDocument();
  });

  it('keeps the search box and its live region mounted across a reload', async () => {
    renderPage();
    const box = await screen.findByRole('searchbox', { name: 'Search candidates' });
    const liveRegion = () => document.querySelector('[data-search-status]');
    const region = liveRegion();
    let release: (rows: unknown[]) => void = () => {};
    mockApi.listCandidates.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    await pickOption(userEvent.setup(), /^Filter by role/, 'Live Role');
    // Mid-reload: same DOM nodes, loading shown inside the panel.
    expect(await screen.findByText('Loading candidates…')).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Search candidates' })).toBe(box);
    expect(liveRegion()).toBe(region);
    release(ONE_ROLE_TWO_JOBS.filter((c) => c.role_id === 'r-live'));
    expect(await screen.findByText('Livia Live')).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Search candidates' })).toBe(box);
  });

  it('keeps the search box when a role-scoped load is empty but ?q= is set', async () => {
    mockApi.listCandidates.mockImplementation(byRole([]));
    renderPage('/candidates?role=r-live&q=zed');
    const box = await screen.findByRole('searchbox', { name: 'Search candidates' });
    expect(box).toHaveValue('zed');
    expect(screen.queryByText('No candidates yet')).not.toBeInTheDocument();
    expect(screen.getByText('No candidates match these filters')).toBeInTheDocument();
  });
});
