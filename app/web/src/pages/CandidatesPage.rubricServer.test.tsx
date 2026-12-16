/**
 * M045 S11 / S11b: the rubric filter in server mode against an API that does NOT count ratings yet
 * (its counts answer has no `rubric` field, and it refuses `rubric` with 422 `unsupported_filter`): the
 * fallback kept for a deploy in progress. A query with rubric ticks, or one whose chosen job's agent has
 * a rubric, is then shown from the legacy list, exactly as on main; every other query from the server.
 * (CandidatesPage.rubricParity.test.tsx covers the API that does count them.) The journey goes
 * both ways without stale rows or counts, a link with ticks opens on the legacy list, the group's own
 * lines read as on main, and "Next not reviewed" from a rubric view hands over the legacy id lists.
 *
 * The setup above the tests is the rubric filter's own page test (CandidatesPage.rubricFilter.test.tsx).
 * Every name, email and id here is made up.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pickOption } from '../components/design/__tests__/helpers';
import { closeFilters, groupFacets, openFilters } from '../test/candidateFilters';
import { funnelTotals } from '../test/funnel';
import { mockCandidate, mockRole } from '../test/helpers';
import { CandidatesPage } from './CandidatesPage';
import { resetServerListForTests } from '../lib/candidate-list-server';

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

const ROLE_SALES = 'role-sales';
const ROLE_SUPPORT = 'role-support';
const JOB_SALES = 'aaaaaaaa-0000-4000-8000-000000000001';
const JOB_SUPPORT = 'aaaaaaaa-0000-4000-8000-000000000002';
const JOB_MEET = 'aaaaaaaa-0000-4000-8000-000000000003';

const ROLES = [
  { ...mockRole, id: ROLE_SALES, title: 'Sales Advisor', agent_name: 'Asha · sales', has_ashby_mapping: true, ashby_mapping_statuses: ['enabled'] },
  { ...mockRole, id: ROLE_SUPPORT, title: 'Support Associate', agent_name: null, has_ashby_mapping: true, ashby_mapping_statuses: ['enabled'] },
];

/** Definition fingerprints, built from numbers. */
const def = (n: number) => n.toString(16).padStart(12, '0');
const D = { comm: def(1), commBefore: def(2), comp: def(3), stab: def(4), night: def(5), supComm: def(6), prof: def(7) };

const SALES_METRICS = [
  { key: 'communication', name: 'Communication', weight_pct: 50, retired: false, def: D.comm },
  { key: 'compensation_fit', name: 'Compensation fit', weight_pct: 25, retired: false, def: D.comp },
  { key: 'stability', name: 'Stability', weight_pct: 25, retired: false, def: D.stab },
  // Retired, and no Sales candidate carries it: not offered.
  { key: 'night_shift_fit', name: 'Night-shift fit', weight_pct: 20, retired: true, def: D.night },
];
const SUPPORT_METRICS = [
  { key: 'communication', name: 'Communication', weight_pct: 70, retired: false, def: D.supComm },
  { key: 'profile_relevance', name: 'Profile relevance', weight_pct: 30, retired: false, def: D.prof },
];

const JOBS = [
  { id: JOB_SALES, name: 'Sales Advisor India', status: 'enabled', role_id: ROLE_SALES, rubric_metrics: SALES_METRICS },
  { id: JOB_SUPPORT, name: 'Support Associate', status: 'enabled', role_id: ROLE_SUPPORT, rubric_metrics: SUPPORT_METRICS },
  { id: JOB_MEET, name: 'AI interview', status: 'enabled', role_id: null, rubric_metrics: [] },
];

type Ratings = Record<string, [1 | 2 | 3 | 4 | null, string]>;
const cand = (id: string, name: string, job: string, rec: 'advance' | 'hold' | 'reject' | null, rubric: { role: string; ratings: Ratings } | null) => ({
  ...mockCandidate,
  id,
  name,
  email: `${id}@example.com`,
  phone_e164: null,
  status: rec ? 'screened' : 'new',
  role_id: job === JOB_SUPPORT ? ROLE_SUPPORT : ROLE_SALES,
  ashby_job_status: 'enabled',
  ashby_job_id: job,
  latest_recommendation: rec,
  latest_score: rec ? 70 : null,
  review_state: rec ? 'not_reviewed' : null,
  reviewed_at: null,
  reviewed_by: null,
  rubric: rubric ? { role_id: rubric.role, ratings: rubric.ratings } : null,
});

const sales = (comm: 1 | 2 | 3 | 4 | null, comp: 1 | 2 | 3 | 4 | null, stab: 1 | 2 | 3 | 4 | null, commDef = D.comm) =>
  ({ role: ROLE_SALES, ratings: { communication: [comm, commDef], compensation_fit: [comp, D.comp], stability: [stab, D.stab] } as Ratings });
const ROWS = [
  cand('c1', 'Avery Sales', JOB_SALES, 'advance', sales(4, 3, 2)),
  cand('c2', 'Blake Sales', JOB_SALES, 'advance', sales(3, 1, null)),
  cand('c3', 'Casey Sales', JOB_SALES, 'hold', sales(4, 3, 3)),
  // On the Sales job, but scored on the SUPPORT agent's rubric: never matches a Sales metric.
  cand('c4', 'Devon Crossed', JOB_SALES, 'advance', { role: ROLE_SUPPORT, ratings: { communication: [4, D.supComm], profile_relevance: [4, D.prof] } }),
  // An older five-point (or legacy) screening: the API sends null.
  cand('c5', 'Emery Older', JOB_SALES, 'advance', null),
  cand('c6', 'Finley Support', JOB_SUPPORT, 'advance', { role: ROLE_SUPPORT, ratings: { communication: [4, D.supComm], profile_relevance: [2, D.prof] } }),
  cand('c7', 'Gray New', JOB_SALES, null, null),
  // On the Sales agent's rubric, but Communication under an EARLIER definition: never counted for it.
  cand('c8', 'Harper Earlier', JOB_SALES, 'advance', sales(4, 3, 2, D.commBefore)),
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
const rubricGroup = () => within(openFilters()).getByRole('group', { name: 'Rubric' });
const queryRubricGroup = () => within(openFilters()).queryByRole('group', { name: 'Rubric' });
const metricGroup = (name: string) => within(rubricGroup()).getByRole('group', { name });
const tick = (metric: string, level: string) =>
  fireEvent.click(within(metricGroup(metric)).getByRole('checkbox', { name: `${metric}: ${level}` }));

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.listRoles.mockResolvedValue(ROLES);
  mockApi.listCandidates.mockResolvedValue(ROWS);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: JOBS });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: ROWS.length }) });
});


const request = vi.hoisted(() => vi.fn());
const refuseRubric = vi.hoisted(() => ({ make: (): Error => new Error('unset') }));
vi.mock('../lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
  return { ...actual, apiClient: { ...actual.apiClient, request: (...args: unknown[]) => request(...args) } };
});
const SERVER_ME = vi.hoisted(() => ({ userId: 'user-0001', email: null, role: 'admin', active: true, principal: 'staff', serverCandidateList: true }));
vi.mock('../lib/auth', async () => {
  const actual = await vi.importActual<typeof import('../lib/auth')>('../lib/auth');
  return {
    ...actual,
    // One answer object, as the provider keeps it (a new object is a new /api/me answer).
    useAuthMe: () => SERVER_ME,
    useAuthUserId: () => 'user-0001',
  };
});

/** The server's rows: the legacy fields without the rubric ratings (the server does not send them). */
const serverRow = (row: (typeof ROWS)[number]) => {
  const { rubric: _ratings, ...rest } = row;
  return rest;
};
const FACETS = {
  total: ROWS.length, status: { screened: 7, new: 1 }, recommendation: { advance: 6, hold: 1 }, resume_review: {}, intake_type: {},
  assessed_total: 7, assessed: 7, job_state: { all: ROWS.length, active: ROWS.length, paused: 0 },
  // The candidate groups (2026-12-16), counted the page's way over the same rows.
  ...groupFacets(ROWS as never),
  review: { all: ROWS.length, not_reviewed: 7, reviewed: 0 }, visible: ROWS.length, arriving: { count: 0, oldest_created_at: null },
  phone_progress_unknown: false, phone_searchable: false, search_capped: false, facts_as_of: null, pending_refresh: 0,
};
const pageAnswer = (rows: unknown[]) => ({
  rows, page: 1, size: 10, total: rows.length, total_capped: false, has_more: false, capped: false, page_limit: 200,
  anchor_missing: false, facts_as_of: null, pending_refresh: 0,
});
const serverReads = (path: string) => request.mock.calls.filter(([p]) => String(p).startsWith(path));
const carriesRubric = (path: unknown, init: unknown) =>
  String(path).includes('rubric') || String((init as RequestInit | undefined)?.body ?? '').includes('rubric');

beforeEach(async () => {
  vi.clearAllMocks();
  resetServerListForTests();
  const { ApiError } = await import('../lib/api-client');
  refuseRubric.make = () => new ApiError('unsupported_filter', 422, 'unsupported_filter');
  mockApi.listRoles.mockResolvedValue(ROLES);
  mockApi.listCandidates.mockResolvedValue(ROWS);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: JOBS });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: ROWS.length }) });
  request.mockImplementation((path: string, init?: RequestInit) => {
    if (carriesRubric(path, init)) return Promise.reject(refuseRubric.make());
    if (path.startsWith('/api/candidates/page')) {
      const job = new URLSearchParams(path.split('?')[1] ?? '').get('job');
      return Promise.resolve(pageAnswer(ROWS.filter((r) => !job || r.ashby_job_id === job).map(serverRow)));
    }
    if (path.startsWith('/api/candidates/facets')) return Promise.resolve(FACETS);
    return Promise.reject(new Error(`unexpected ${path}`));
  });
});

describe('the rubric filter in server mode', () => {
  it('with no job chosen: the server list, and the group says to choose a job (as on main)', async () => {
    renderPage();
    await screen.findByText('Avery Sales');
    expect(serverReads('/api/candidates/page')).toHaveLength(1);
    expect(mockApi.listCandidates).not.toHaveBeenCalled();
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    expect(rubricGroup()).toHaveTextContent('Choose a job in the jobs list to filter by its rubric ratings.');
  });

  it("a job whose agent has no rubric stays on the server, and the group says so (as on main)", async () => {
    renderPage(`/candidates?job=${JOB_MEET}`);
    await waitFor(() => expect(serverReads('/api/candidates/page')).toHaveLength(1));
    expect(mockApi.listCandidates).not.toHaveBeenCalled();
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    expect(rubricGroup()).toHaveTextContent("This job's agent has no rubric to filter by.");
  });

  it('server list → a job with a rubric (legacy) → tick a rating (legacy) → clear it → clear the job (server), never stale', async () => {
    renderPage();
    await screen.findByText('Avery Sales');
    expect(names()).toContain('Finley Support');
    // Choose the Sales job, whose agent has a rubric: that view is the legacy list's.
    request.mockClear();
    await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Sales Advisor India');
    await waitFor(() => expect(search()).toContain(`job=${JOB_SALES}`));
    await waitFor(() => expect(mockApi.listCandidates).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    // The group as on main: metrics, counts over the loaded rows' own ratings, the earlier-definition line.
    expect(rubricGroup()).toHaveTextContent('Of 4 with a rubric on this job.');
    expect(rubricGroup()).toHaveTextContent('1 rated on an earlier version of this rubric are not counted.');
    expect(names()).not.toContain('Finley Support');
    tick('Communication', 'Excellent');
    closeFilters();
    await waitFor(() => expect(search()).toContain('rubric=communication:4'));
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    // No server read for any rubric view (no 422 round trip either).
    expect(request).not.toHaveBeenCalled();
    // Clear the rating: still the Sales job, still the legacy list, every Sales row back.
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Communication: Excellent' }));
    await waitFor(() => expect(names()).toContain('Blake Sales'));
    expect(request).not.toHaveBeenCalled();
    // Clear the job: the server again, with its own rows (no legacy rows left over).
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Job: Sales Advisor India' }));
    await waitFor(() => expect(serverReads('/api/candidates/page').length).toBeGreaterThan(0));
    await waitFor(() => expect(names()).toContain('Finley Support'));
    expect(search()).not.toContain('job=');
  });

  it('a link opened with rubric ticks opens on the legacy list, narrowed, with its chips', async () => {
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4;stability:2')}`);
    await screen.findByText('Avery Sales');
    await waitFor(() => expect(names()).toEqual(['Avery Sales']));
    expect(mockApi.listCandidates).toHaveBeenCalled();
    // The first view of the session is a rubric view: the server is asked once, refuses `rubric`, and
    // that query is the legacy list's.
    expect(request.mock.calls.every(([path, init]) => carriesRubric(path, init))).toBe(true);
    expect(screen.getByRole('button', { name: 'Remove filter Stability: Average' })).toBeInTheDocument();
  });

  it('ratings that cannot be read say so as on main, and the ticks stay in the address', async () => {
    mockApi.listCandidates.mockResolvedValue(ROWS.map(serverRow));
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`);
    await screen.findByText('Avery Sales');
    expect(await screen.findByText('Rubric ratings are unavailable right now.')).toBeInTheDocument();
    expect(search()).toContain('rubric=communication:4');
  });

  it('"Next not reviewed" from a rubric view hands over the legacy id lists, not a query the server would refuse', async () => {
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`);
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    fireEvent.click(screen.getByRole('link', { name: 'Avery Sales' }));
    const state = seen.state as { listQuery?: unknown; reviewQueue?: { order: string[]; open: string[] } };
    expect(state.listQuery).toBeUndefined();
    expect(state.reviewQueue?.order.slice().sort()).toEqual(['c1', 'c3']);
  });

  it('N1: server view → rubric job (one full read) → server view → rubric job again (no second full read), rows right each time', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Finley Support');
    await pickOption(user, /^Filter by Ashby job/, 'Sales Advisor India');
    await waitFor(() => expect(names()).not.toContain('Finley Support'));
    expect(names()).toContain('Avery Sales');
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(1);
    // Back to every job: the server again.
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Job: Sales Advisor India' }));
    await waitFor(() => expect(names()).toContain('Finley Support'));
    // The rubric job again: the list held from the first time, no second full read.
    await pickOption(user, /^Filter by Ashby job/, 'Sales Advisor India');
    await waitFor(() => expect(names()).not.toContain('Finley Support'));
    expect(names()).toContain('Avery Sales');
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(1);
  });

  it('a job link with ticks while the jobs read is slow: nothing is asked until it answers, then a refused rubric query is the legacy list\'s', async () => {
    let answerJobs!: (value: unknown) => void;
    mockApi.listCandidateAshbyJobs.mockReturnValue(new Promise((resolve) => { answerJobs = resolve; }));
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`);
    await new Promise((r) => setTimeout(r, 50));
    expect(request).not.toHaveBeenCalled();
    answerJobs({ jobs: JOBS });
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    expect(mockApi.listCandidates).toHaveBeenCalled();
    // Exactly one ask for that address (its rows and its counts, both refused), and nothing after: no
    // server read ever carries rubric again for it.
    const carrying = request.mock.calls.filter(([path, init]) => carriesRubric(path, init));
    expect(carrying.map(([path]) => String(path).split('?')[0]).sort()).toEqual(['/api/candidates/facets', '/api/candidates/page']);
    expect(request.mock.calls.length).toBe(carrying.length);
  });

  it('a job with ticks and a failing jobs read: the job and its ticks are dropped as on main, and the server answers the rest', async () => {
    mockApi.listCandidateAshbyJobs.mockRejectedValue(new Error('jobs read failed'));
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`);
    await waitFor(() => expect(search()).not.toContain('job='));
    expect(search()).not.toContain('rubric=');
    await waitFor(() => expect(serverReads('/api/candidates/page').length).toBeGreaterThan(0));
    await waitFor(() => expect(names()).toContain('Finley Support'));
    // No server read ever carries rubric: the ticks are sent only with a job whose agent metrics the
    // jobs read gave.
    expect(request.mock.calls.filter(([path, init]) => carriesRubric(path, init))).toEqual([]);
  });
});
