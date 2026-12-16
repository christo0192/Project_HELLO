/**
 * M045 S11b: the rubric filter on the SERVER, proved against the legacy page. For each view the page
 * is rendered twice over the same made-up cohort: once in legacy mode (the whole list, the rubric
 * counted in the browser) and once in server mode (one page and the counts from a fake server that
 * answers by the page's own functions, as the API's parity oracle does). The Rubric group (metric
 * names, weights, per-level counts, both lines), the chips, the heading and the narrowed rows must be
 * identical, and server mode must never read the whole list.
 *
 * The setup above the tests is the rubric filter's own page test (CandidatesPage.rubricFilter.test.tsx).
 * Every name, email and id here is made up.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { closeFilters, groupFacets, openFilters } from '../test/candidateFilters';
import { funnelTotals } from '../test/funnel';
import { mockCandidate, mockRole } from '../test/helpers';
import { CandidatesPage } from './CandidatesPage';
import { resetServerListForTests } from '../lib/candidate-list-server';
import { ApiError } from '../lib/api-client';
import {
  isInFlightShell,
  matchesCandidateFilters,
  orderCandidates,
  parseCandidateFilters,
  parseCandidateListView,
} from '../components/talent/candidateFilters';
import { matchesCandidateSearch } from '../components/talent/candidateSearch';
import { anyPhoneProgressUnknown, candidateStatusKey } from '../components/talent/status';
import {
  earlierDefinitionCount,
  offeredRubricMetrics,
  pruneRubricSelection,
  rubricLevelCounts,
  rubricScopeOf,
  rubricScoredCount,
} from '../components/talent/rubricFilter';
import type { Candidate, RubricMetric } from '../types';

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
  const navigate = useNavigate();
  seen = { path: location.pathname, state: location.state, search: location.search };
  return (
    <>
      <output data-testid="location">{location.search}</output>
      <button type="button" data-testid="back" onClick={() => navigate(-1)}>back</button>
    </>
  );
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
const chips = () =>
  Array.from(document.querySelectorAll('[data-active-filters] [data-chip-remove]')).map((b) => b.getAttribute('aria-label'));

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.listRoles.mockResolvedValue(ROLES);
  mockApi.listCandidates.mockResolvedValue(ROWS);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: JOBS });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: ROWS.length }) });
});


const request = vi.hoisted(() => vi.fn());
vi.mock('../lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
  return { ...actual, apiClient: { ...actual.apiClient, request: (...args: unknown[]) => request(...args) } };
});
const auth = vi.hoisted(() => ({ me: null as unknown }));
vi.mock('../lib/auth', async () => {
  const actual = await vi.importActual<typeof import('../lib/auth')>('../lib/auth');
  return {
    ...actual,
    useAuthMe: () => auth.me,
    useAuthUserId: () => 'user-0001',
    useAuthRole: () => (auth.me as { role?: string } | null)?.role ?? null,
  };
});

const ADMIN_LEGACY = { userId: 'user-0001', email: null, role: 'admin', active: true, principal: 'staff' };
const ADMIN_SERVER = { ...ADMIN_LEGACY, serverCandidateList: true };

type Row = (typeof ROWS)[number];
let cohort: Row[] = ROWS;

const countBy = (rows: readonly Candidate[], key: (c: Candidate) => string | null | undefined) => {
  const out: Record<string, number> = {};
  for (const c of rows) {
    const k = key(c);
    if (k) out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

/** The fake server: the page's own functions over the same cohort (the API's oracle rules). */
function serverAnswer(path: string, init?: RequestInit): unknown {
  const [route, qs] = path.split('?');
  const params = init?.method === 'POST' ? new URLSearchParams(JSON.parse(String(init.body)) as Record<string, string>) : new URLSearchParams(qs ?? '');
  const filters = parseCandidateFilters(params);
  const view = parseCandidateListView(params);
  const job = filters.jobId ? JOBS.find((j) => j.id === filters.jobId) : undefined;
  const jobId = job ? filters.jobId : null;
  const rows = cohort as unknown as Candidate[];
  const candidates = jobId ? rows.filter((c) => c.ashby_job_id === jobId) : rows;
  const roleId = job?.role_id ?? null;
  const metrics = (job?.rubric_metrics ?? []) as RubricMetric[];
  const scope = roleId && metrics.length > 0 ? rubricScopeOf(roleId, metrics) : null;
  // The API's bounds (S10b): a `rubric` value over 2,048 characters is a 400; the first 50 choices kept.
  if ((params.get('rubric') ?? '').length > 2048) throw new ApiError('Query parameter validation failed', 400, 'validation_error');
  // The ticks the server applies (0194 candidate_list_rubric_resolve): only metrics the agent OFFERS in
  // this scope; a tick on a retired metric nobody in the scope has a counted rating for is ignored.
  const offered = scope && roleId ? offeredRubricMetrics(metrics, candidates, roleId) : [];
  const ticks = scope ? pruneRubricSelection((filters.rubric ?? []).slice(0, 50), offered) : [];
  const keepArrivals = filters.arriving || filters.resumeReview.length > 0 || filters.query !== '';
  const fits = (c: Candidate, review: 'reviewed' | 'not_reviewed' | null) =>
    matchesCandidateFilters(c, { ...filters, jobId, rubric: ticks, review }, { rubricScope: scope }) && matchesCandidateSearch(c, filters.query);
  const visible = candidates.filter((c) => fits(c, filters.review ?? null));
  const reviewBase = candidates.filter((c) => fits(c, null));
  const ordered = orderCandidates(visible, view, { keepArrivals });
  if (route === '/api/candidates/page') {
    const offset = (view.page - 1) * view.size;
    return {
      rows: ordered.slice(offset, offset + view.size), page: view.page, size: view.size, total: ordered.length, total_capped: false,
      has_more: offset + view.size < ordered.length, capped: false, page_limit: Math.floor(2000 / view.size), anchor_missing: false,
      facts_as_of: null, pending_refresh: 0,
    };
  }
  const arrivals = visible.filter(isInFlightShell);
  return {
    total: candidates.length,
    status: countBy(candidates, (c) => candidateStatusKey(c)),
    recommendation: countBy(candidates, (c) => c.latest_recommendation),
    resume_review: countBy(candidates, (c) => c.resume_review),
    intake_type: countBy(candidates, (c) => c.intake_type),
    assessed_total: candidates.filter((c) => Boolean(c.latest_recommendation)).length,
    assessed: candidates.filter((c) => c.latest_score != null).length,
    job_state: { all: candidates.length, active: candidates.length, paused: 0 },
    // The candidate groups (2026-12-16), over every filter but the group and status ones, the page's way.
    ...groupFacets(candidates.filter((c) =>
      matchesCandidateFilters(c, { ...filters, jobId, rubric: ticks, review: filters.review ?? null, groups: [], statuses: [] }, { rubricScope: scope })
      && matchesCandidateSearch(c, filters.query))),
    review: {
      all: reviewBase.length,
      not_reviewed: reviewBase.filter((c) => c.review_state === 'not_reviewed').length,
      reviewed: reviewBase.filter((c) => c.review_state === 'reviewed').length,
    },
    visible: visible.length,
    arriving: { count: arrivals.length, oldest_created_at: arrivals[0]?.created_at ?? null },
    phone_progress_unknown: anyPhoneProgressUnknown(candidates),
    phone_searchable: false,
    search_capped: false,
    facts_as_of: null,
    pending_refresh: 0,
    rubric: scope && roleId && params.get('rubric_group') === '0'
      ? { role_id: roleId, skipped: true }
      : scope && roleId
      ? {
          role_id: roleId,
          rated_total: rubricScoredCount(candidates, roleId),
          earlier_version: earlierDefinitionCount(candidates, offered.map((m) => m.key), scope),
          metrics: metrics.map((m) => ({ key: m.key, counts: rubricLevelCounts(candidates, [m.key], scope).get(m.key) ?? [0, 0, 0, 0] })),
        }
      : null,
  };
}

/** What the page shows for one address, once it has settled. */
async function shown(entry: string) {
  const view = renderPage(entry);
  await screen.findByRole('button', { name: /^Filters/ });
  await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeNull());
  await new Promise((r) => setTimeout(r, 20));
  await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeNull());
  const heading = screen.getByRole('heading', { name: /^All candidates/ }).textContent ?? '';
  const rows = screen.queryByRole('table') ? names() : [];
  const chipList = chips();
  const address = search();
  const group = within(openFilters()).queryByRole('group', { name: 'Rubric' })?.textContent ?? null;
  closeFilters();
  view.unmount();
  return { heading, rows, chips: chipList, address, group };
}

async function bothModes(entry: string, legacyMe: unknown = ADMIN_LEGACY, serverMe: unknown = ADMIN_SERVER) {
  resetServerListForTests();
  auth.me = legacyMe;
  const legacy = await shown(entry);
  resetServerListForTests();
  mockApi.listCandidates.mockClear();
  request.mockClear();
  auth.me = serverMe;
  const server = await shown(entry);
  expect(mockApi.listCandidates).not.toHaveBeenCalled();
  expect(request.mock.calls.length).toBeGreaterThan(0);
  return { legacy, server };
}

beforeEach(() => {
  vi.clearAllMocks();
  cohort = ROWS;
  mockApi.listRoles.mockResolvedValue(ROLES);
  mockApi.listCandidates.mockImplementation(() => Promise.resolve(cohort));
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: JOBS });
  mockApi.getScreeningFunnel.mockResolvedValue({ totals: funnelTotals({ candidates_total: ROWS.length }) });
  request.mockImplementation(async (path: string, init?: RequestInit) => serverAnswer(path, init));
});

describe('the rubric filter: server mode shows exactly what legacy mode shows', () => {
  const at = (query: string) => `/candidates?job=${JOB_SALES}${query}`;
  const cases: Array<[string, string]> = [
    ['a job with a rubric, no ticks (and a candidate rated on an earlier definition)', at('')],
    ['ticks on one metric', at(`&rubric=${encodeURIComponent('communication:3.4')}`)],
    ['ticks on two metrics', at(`&rubric=${encodeURIComponent('communication:3.4;compensation_fit:3')}`)],
    ['ticks with a status and a search', at(`&status=screened&rubric=${encodeURIComponent('communication:3.4')}&q=sales`)],
    ['a tick on a retired metric nobody in the scope rated (dropped by both, the rest applied)', at(`&rubric=${encodeURIComponent('night_shift_fit:3;communication:4')}`)],
    ['a link above the server\'s bounds (over 2,048 characters, over 50 choices) of keys the agent lacks', at(`&rubric=${encodeURIComponent(
      [...Array.from({ length: 90 }, (_, i) => `zz_unknown_metric_${String(i).padStart(3, '0')}:4`), 'communication:4'].join(';'),
    )}`)],
    ['a job without a rubric', `/candidates?job=${JOB_MEET}`],
    ['no job chosen', '/candidates'],
  ];
  for (const [name, entry] of cases) {
    it(name, async () => {
      const { legacy, server } = await bothModes(entry);
      expect(server).toEqual(legacy);
      expect(legacy.group).not.toBeNull();
    });
  }

  it('the earlier-definition line and the per-level counts read the same in both modes', async () => {
    const { legacy, server } = await bothModes(at(''));
    expect(legacy.group).toContain('1 rated on an earlier version of this rubric are not counted.');
    expect(legacy.group).toContain('Of 4 with a rubric on this job.');
    expect(server.group).toEqual(legacy.group);
  });

  it('a retired metric: hidden with no counted rating, offered when one exists, in both modes', async () => {
    let { legacy, server } = await bothModes(at(''));
    expect(legacy.group).not.toContain('Night-shift fit');
    expect(server).toEqual(legacy);
    cohort = [...ROWS, cand('c9', 'Indy Night', JOB_SALES, 'advance', { role: ROLE_SALES, ratings: { night_shift_fit: [3, D.night], communication: [2, D.comm] } })];
    ({ legacy, server } = await bothModes(at(`&rubric=${encodeURIComponent('night_shift_fit:3')}`)));
    expect(legacy.group).toContain('Night-shift fit');
    expect(legacy.rows).toEqual(['Indy Night']);
    expect(server).toEqual(legacy);
  });

  it('an interviewer sees the same on both sides', async () => {
    cohort = ROWS.filter((r) => r.id !== 'c3' && r.id !== 'c6');
    const interviewer = { ...ADMIN_LEGACY, role: 'interviewer' };
    const { legacy, server } = await bothModes(at(`&rubric=${encodeURIComponent('communication:4')}`), interviewer, { ...interviewer, serverCandidateList: true });
    expect(legacy.rows).toEqual(['Avery Sales']);
    expect(server).toEqual(legacy);
  });

  it('a link with a key the agent does not offer is pruned the same way (by replace) in both modes', async () => {
    const { legacy, server } = await bothModes(at(`&rubric=${encodeURIComponent('communication:4;profile_relevance:4')}`));
    expect(legacy.address).not.toContain('profile_relevance');
    expect(server).toEqual(legacy);
  });

  it('opening a job with a rubric in server mode reads no whole list, and sends the ticks to the server', async () => {
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    renderPage(at(`&rubric=${encodeURIComponent('communication:4')}`));
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    expect(mockApi.listCandidates).not.toHaveBeenCalled();
    const sent = request.mock.calls.filter(([path]) => String(path).startsWith('/api/candidates/page'));
    expect(sent.some(([path, init]) => String(path).includes('rubric=') || String((init as RequestInit | undefined)?.body ?? '').includes('rubric'))).toBe(true);
  });

  it('"Next not reviewed" from a rubric view hands the server walk the list address, ticks included', async () => {
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    renderPage(at(`&rubric=${encodeURIComponent('communication:4')}`));
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    fireEvent.click(screen.getByRole('link', { name: 'Avery Sales' }));
    const state = seen.state as { listQuery?: string; reviewQueue?: unknown };
    expect(state.reviewQueue).toBeUndefined();
    expect(new URLSearchParams(state.listQuery).get('rubric')).toBe('communication:4');
  });
});

describe('the Rubric group is counted once per job, not on every keystroke or tick', () => {
  const facetReads = () =>
    request.mock.calls
      .filter(([path]) => String(path).startsWith('/api/candidates/facets'))
      .map(([path, init]) => {
        const [, qs] = String(path).split('?');
        const params = (init as RequestInit | undefined)?.method === 'POST'
          ? new URLSearchParams(JSON.parse(String((init as RequestInit).body)) as Record<string, string>)
          : new URLSearchParams(qs ?? '');
        return params.get('rubric_group');
      });

  it('a job: one full group; a search and a tick then ask with rubric_group=0, and the group stays drawn', async () => {
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    renderPage(`/candidates?job=${JOB_SALES}`);
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    closeFilters();
    expect(facetReads()).toEqual([null]);
    const before = rubricGroup().textContent;
    closeFilters();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search candidates' }), { target: { value: 'sales' } });
    await waitFor(() => expect(search()).toContain('q=sales'));
    await waitFor(() => expect(facetReads().length).toBe(2));
    tick('Communication', 'Excellent');
    closeFilters();
    await waitFor(() => expect(facetReads().length).toBe(3));
    expect(facetReads()).toEqual([null, '0', '0']);
    // The answers said `skipped`: the group drawn is the full one from the first read (ticks aside).
    expect(rubricGroup().textContent?.replace(/selected|checked/g, '')).toContain('Of 4 with a rubric on this job.');
    expect(rubricGroup().querySelector('[data-rubric-count="communication:4"]')?.textContent).toBe('2');
    expect(before).toContain('Of 4 with a rubric on this job.');
    expect(mockApi.listCandidates).not.toHaveBeenCalled();
  });

  it('another job asks for its own group once', async () => {
    const { pickOption } = await import('../components/design/__tests__/helpers');
    const userEvent = (await import('@testing-library/user-event')).default;
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    renderPage(`/candidates?job=${JOB_SALES}`);
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    closeFilters();
    await pickOption(userEvent.setup(), /^Filter by Ashby job/, 'Support Associate');
    await waitFor(() => expect(search()).toContain(`job=${JOB_SUPPORT}`));
    await waitFor(() => expect(facetReads().length).toBe(2));
    expect(facetReads()).toEqual([null, null]);
    await waitFor(() => expect(rubricGroup()).toHaveTextContent('Profile relevance'));
  });

  it('a link opened with ticks gets one full group', async () => {
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`);
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    expect(facetReads()).toEqual([null]);
    await waitFor(() => expect(rubricGroup()).toHaveTextContent('Of 4 with a rubric on this job.'));
  });

  it('an API that does not know rubric_group (422) is asked again without it, and the page stays right', async () => {
    const { ApiError } = await import('../lib/api-client');
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    request.mockImplementation((path: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      if (String(path).includes('rubric_group') || body.includes('rubric_group')) {
        return Promise.reject(new ApiError('unsupported_filter', 422, 'unsupported_filter', null, ['rubric_group']));
      }
      return Promise.resolve(serverAnswer(path, init));
    });
    renderPage(`/candidates?job=${JOB_SALES}`);
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    closeFilters();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search candidates' }), { target: { value: 'sales' } });
    await waitFor(() => expect(search()).toContain('q=sales'));
    await waitFor(() => expect(facetReads()).toEqual([null, '0', null]));
    // Not sent again this session, and the page did not fall back to the whole list.
    tick('Communication', 'Excellent');
    closeFilters();
    await waitFor(() => expect(facetReads().length).toBe(4));
    expect(facetReads()[3]).toBeNull();
    expect(mockApi.listCandidates).not.toHaveBeenCalled();
    expect(rubricGroup()).toHaveTextContent('Of 4 with a rubric on this job.');
  });
});

describe('while a read is out, and on Back / Forward (S11b review M1, S1, N1, N3)', () => {
  /** Each counts read's `rubric_group` (in the address, or in a POST body), in order. */
  const groupAsks = () =>
    request.mock.calls
      .filter(([path]) => String(path).startsWith('/api/candidates/facets'))
      .map(([path, init]) => {
        const body = (init as RequestInit | undefined)?.method === 'POST' ? (JSON.parse(String((init as RequestInit).body)) as Record<string, string>) : null;
        return body ? (body.rubric_group ?? null) : new URLSearchParams(String(path).split('?')[1] ?? '').get('rubric_group');
      });
  /** Counts reads for addresses matching `hold` never answer (a slow read); every other read answers. */
  const holdFacets = (hold: (path: string) => boolean) =>
    request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (String(path).startsWith('/api/candidates/facets') && hold(String(path))) return new Promise(() => undefined);
      return serverAnswer(path, init);
    });
  const chipFor = (label: string) => screen.queryByRole('button', { name: `Remove filter ${label}` });
  const filtersButton = () => screen.getByRole('button', { name: /^Filters/ });
  const pickJob = async (name: string) => {
    const { pickOption } = await import('../components/design/__tests__/helpers');
    const userEvent = (await import('@testing-library/user-event')).default;
    await pickOption(userEvent.setup(), /^Filter by Ashby job/, name);
  };

  it('M1: tick on a rubric job, choose a job without one, Back: the ticks stay in the address and the chip is back', async () => {
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    renderPage(`/candidates?job=${JOB_SALES}`);
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    tick('Communication', 'Excellent');
    closeFilters();
    await waitFor(() => expect(search()).toContain('rubric=communication:4'));
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    // From here the job's own counts reads never answer (the job without a rubric answers, `rubric:
    // null`): only the group the page already holds for this job may decide what its ticks are.
    holdFacets((path) => path.includes(`job=${JOB_SALES}`));
    await pickJob('AI interview');
    await waitFor(() => expect(search()).toContain(`job=${JOB_MEET}`));
    fireEvent.click(screen.getByTestId('back'));
    await waitFor(() => expect(search()).toContain(`job=${JOB_SALES}`));
    await new Promise((r) => setTimeout(r, 50));
    expect(search()).toContain('rubric=communication:4');
    expect(chipFor('Communication: Excellent')).not.toBeNull();
    expect(mockApi.listCandidates).not.toHaveBeenCalled();
  });

  it('M1, retired metric: a tick on a retired metric someone rated survives Back too', async () => {
    cohort = [...ROWS, cand('c9', 'Indy Night', JOB_SALES, 'advance', { role: ROLE_SALES, ratings: { night_shift_fit: [3, D.night], communication: [2, D.comm] } })];
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    renderPage(`/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('night_shift_fit:3')}`);
    await waitFor(() => expect(names()).toEqual(['Indy Night']));
    await waitFor(() => expect(rubricGroup()).toHaveTextContent('Night-shift fit'));
    closeFilters();
    holdFacets((path) => path.includes(`job=${JOB_SALES}`));
    await pickJob('AI interview');
    await waitFor(() => expect(search()).toContain(`job=${JOB_MEET}`));
    fireEvent.click(screen.getByTestId('back'));
    await waitFor(() => expect(search()).toContain(`job=${JOB_SALES}`));
    await new Promise((r) => setTimeout(r, 50));
    expect(search()).toContain('rubric=night_shift_fit:3');
    expect(chipFor('Night-shift fit: Good')).not.toBeNull();
  });

  it('S1a + S1d: a job link with ticks, counts not in yet: no group (no false "no rubric"), and the chips and Filters count as legacy', async () => {
    resetServerListForTests();
    auth.me = ADMIN_LEGACY;
    const link = `/candidates?job=${JOB_SALES}&rubric=${encodeURIComponent('communication:4')}`;
    const legacy = renderPage(link);
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    const legacyChips = chips();
    const legacyFilters = filtersButton().getAttribute('aria-label') ?? filtersButton().textContent;
    legacy.unmount();
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    holdFacets(() => true);
    renderPage(link);
    await waitFor(() => expect(names().sort()).toEqual(['Avery Sales', 'Casey Sales']));
    // Narrowed rows come with their chip, and the Filters count reads as on the legacy page.
    expect(chips()).toEqual(legacyChips);
    expect(filtersButton().getAttribute('aria-label') ?? filtersButton().textContent).toBe(legacyFilters);
    // The group is not drawn until its counts are in (legacy draws none before its data either).
    expect(queryRubricGroup()).toBeNull();
    expect(openFilters()).not.toHaveTextContent("This job's agent has no rubric to filter by.");
    closeFilters();
  });

  it('S1b: All jobs → a rubric job with its counts out: no empty group and no "Of 0"', async () => {
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    renderPage('/candidates');
    await waitFor(() => expect(names()).toContain('Finley Support'));
    holdFacets((path) => path.includes(`job=${JOB_SALES}`));
    await pickJob('Sales Advisor India');
    await waitFor(() => expect(search()).toContain(`job=${JOB_SALES}`));
    await new Promise((r) => setTimeout(r, 50));
    expect(queryRubricGroup()).toBeNull();
    expect(openFilters()).not.toHaveTextContent('Of 0 with a rubric on this job.');
    closeFilters();
  });

  it("S1c: job A → job B with B's counts out: never A's counts under B's names", async () => {
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    renderPage(`/candidates?job=${JOB_SALES}`);
    await waitFor(() => expect(rubricGroup()).toHaveTextContent('Of 4 with a rubric on this job.'));
    closeFilters();
    holdFacets((path) => path.includes(`job=${JOB_SUPPORT}`));
    await pickJob('Support Associate');
    await waitFor(() => expect(search()).toContain(`job=${JOB_SUPPORT}`));
    await new Promise((r) => setTimeout(r, 50));
    expect(queryRubricGroup()).toBeNull();
    closeFilters();
    // Its own counts, once they are in.
    request.mockImplementation(async (path: string, init?: RequestInit) => serverAnswer(path, init));
  });

  it('N1: the same person with another role does not reuse the Rubric group counted for the first', async () => {
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    const ui = (
      <MemoryRouter initialEntries={[`/candidates?job=${JOB_SALES}`]}>
        <Routes>
          <Route path="/candidates" element={<><CandidatesPage /><Probe /></>} />
        </Routes>
      </MemoryRouter>
    );
    const view = render(ui);
    await waitFor(() => expect(queryRubricGroup()).not.toBeNull());
    closeFilters();
    expect(groupAsks()).toEqual([null]);
    auth.me = { ...ADMIN_SERVER, role: 'interviewer' };
    view.rerender(ui);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search candidates' }), { target: { value: 'sales' } });
    await waitFor(() => expect(groupAsks().length).toBe(2));
    // Counted in full again (no rubric_group=0) for the new role; the same role would have skipped it.
    expect(groupAsks()).toEqual([null, null]);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search candidates' }), { target: { value: 'sale' } });
    await waitFor(() => expect(groupAsks().length).toBe(3));
    expect(groupAsks()[2]).toBe('0');
  });

  it('N3: a counts error left on screen from a view without a rubric does not send the next rubric view to the whole list', async () => {
    resetServerListForTests();
    auth.me = ADMIN_SERVER;
    let failing = true;
    request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (failing && String(path).startsWith('/api/candidates/facets')) throw new ApiError('Service unavailable', 503, 'service_unavailable');
      return serverAnswer(path, init);
    });
    renderPage('/candidates?status=screened');
    await screen.findByText("The filter counts couldn't load.");
    // The next counts read (for the rubric job) is out when the page reads its old error.
    holdFacets(() => true);
    failing = false;
    await pickJob('Sales Advisor India');
    await waitFor(() => expect(search()).toContain(`job=${JOB_SALES}`));
    await new Promise((r) => setTimeout(r, 50));
    expect(mockApi.listCandidates).not.toHaveBeenCalled();
  });
});
