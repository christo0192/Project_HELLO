/**
 * M045 S11: the Candidates page in SERVER mode (`/api/me` says `serverCandidateList: true`). One page of
 * rows from `/api/candidates/page` and every count from `/api/candidates/facets`, asked in parallel;
 * never the whole list. A failed count read keeps the rows, a failed row read keeps the counts; a 404
 * (the API switched back) and a 422 (a filter the server cannot apply) fall back to the legacy list,
 * for the session and for that query respectively. The rows hand the record their list's query.
 *
 * Every name, email and id here is made up.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockCandidate, mockRole } from '../test/helpers';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
};
vi.mock('../api', () => ({
  api: {
    listRoles: (...args: unknown[]) => mockApi.listRoles(...args),
    listCandidates: (...args: unknown[]) => mockApi.listCandidates(...args),
    listCandidateAshbyJobs: (...args: unknown[]) => mockApi.listCandidateAshbyJobs(...args),
    uploadResume: vi.fn(),
  },
  ApiError: class extends Error {},
}));

const request = vi.fn();
vi.mock('../lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
  return { ...actual, apiClient: { ...actual.apiClient, request: (...args: unknown[]) => request(...args) } };
});

const ME = { userId: 'user-0001', email: null, role: 'admin', active: true, principal: 'staff', serverCandidateList: true };
let me: Record<string, unknown> | null = ME;
vi.mock('../lib/auth', async () => {
  const actual = await vi.importActual<typeof import('../lib/auth')>('../lib/auth');
  return { ...actual, useAuthMe: () => me, useAuthUserId: () => 'user-0001' };
});

import { CandidatesPage } from './CandidatesPage';
import { ApiError } from '../lib/api-client';
import { resetServerListForTests } from '../lib/candidate-list-server';

const cid = (i: number) => `0d000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const row = (i: number, over: Record<string, unknown> = {}) => ({
  ...mockCandidate,
  id: cid(i),
  name: `Made Up ${i}`,
  email: `made.up.${i}@example.test`,
  phone_e164: null,
  status: 'screened',
  role_id: 'role-1',
  latest_recommendation: 'advance',
  latest_score: 70,
  ashby_job_status: null,
  ashby_job_id: null,
  review_state: 'not_reviewed',
  reviewed_at: null,
  reviewed_by: null,
  ...over,
});

const FACETS = {
  total: 27,
  status: { screened: 20, new: 7 },
  recommendation: { advance: 20 },
  resume_review: {},
  intake_type: {},
  assessed_total: 20,
  assessed: 20,
  job_state: { all: 27, active: 0, paused: 0 },
  // The candidate groups (2026-12-16): an API without them is shown from the legacy list.
  group: { select: 20, in_process: 7 },
  group_sub: {},
  group_total: 27,
  review: { all: 27, not_reviewed: 12, reviewed: 3 },
  visible: 27,
  arriving: { count: 0, oldest_created_at: null },
  phone_progress_unknown: false,
  phone_searchable: false,
  search_capped: false,
  facts_as_of: null,
  pending_refresh: 0,
};
const pageOf = (rows: unknown[], over: Record<string, unknown> = {}) => ({
  rows, page: 1, size: 10, total: 27, total_capped: false, has_more: true, capped: false, page_limit: 200,
  anchor_missing: false, facts_as_of: null, pending_refresh: 0, ...over,
});

type Answer = unknown | ((path: string, init?: RequestInit) => unknown);
let routes: Record<string, Answer> = {};
function serve(path: string, init?: RequestInit) {
  const key = Object.keys(routes).find((prefix) => path.startsWith(prefix));
  if (!key) return Promise.reject(new Error(`unexpected ${path}`));
  const answer = routes[key];
  try {
    const value = typeof answer === 'function' ? (answer as (p: string, i?: RequestInit) => unknown)(path, init) : answer;
    return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  } catch (error) {
    return Promise.reject(error);
  }
}

let seen: { path: string; search: string; state: unknown } = { path: '', search: '', state: null };
function Probe() {
  const location = useLocation();
  seen = { path: location.pathname, search: location.search, state: location.state };
  return null;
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

const calls = (prefix: string) => request.mock.calls.filter(([path]) => String(path).startsWith(prefix));

beforeEach(() => {
  vi.clearAllMocks();
  resetServerListForTests();
  me = ME;
  mockApi.listRoles.mockResolvedValue([{ ...mockRole, id: 'role-1', title: 'Advisor Example' }]);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
  mockApi.listCandidates.mockResolvedValue([row(1), row(2)]);
  request.mockImplementation(serve);
  routes = {
    '/api/candidates/page': pageOf(Array.from({ length: 10 }, (_, i) => row(i + 1))),
    '/api/candidates/facets': FACETS,
  };
});
afterEach(() => resetServerListForTests());

describe('CandidatesPage, server mode', () => {
  it('reads one page and the counts, never the whole list, and shows them as the legacy page does', async () => {
    renderPage();
    expect(await screen.findByRole('link', { name: 'Made Up 1' })).toBeInTheDocument();
    expect(mockApi.listCandidates).not.toHaveBeenCalled();
    expect(calls('/api/candidates/page')).toHaveLength(1);
    expect(calls('/api/candidates/facets')).toHaveLength(1);
    expect(screen.getByRole('heading', { name: /^All candidates/ })).toHaveTextContent('27');
    expect(screen.getByText(/Showing/)).toHaveTextContent('Showing 1–10 of 27 candidates');
    // The Review control counts come from the server.
    const review = screen.getByRole('group', { name: /filter by review mark/ });
    expect(within(review).getByText('12')).toBeInTheDocument();
  });

  it('sends the URL\'s filters and view, and a narrowed list reads "N of M"', async () => {
    routes['/api/candidates/facets'] = { ...FACETS, visible: 3, review: { all: 3, not_reviewed: 1, reviewed: 1 } };
    routes['/api/candidates/page'] = pageOf([row(1), row(2), row(3)], { total: 3, has_more: false });
    renderPage('/candidates?status=screened&sort=score&dir=asc&size=25');
    await screen.findByRole('link', { name: 'Made Up 3' });
    expect(String(calls('/api/candidates/page')[0]![0])).toBe('/api/candidates/page?status=screened&sort=score&dir=asc&size=25');
    expect(String(calls('/api/candidates/facets')[0]![0])).toBe('/api/candidates/facets?status=screened');
    expect(screen.getByRole('heading', { name: /^All candidates/ })).toHaveTextContent('3 of 27');
  });

  it('pages through the server: Next writes the page to the URL and reads only rows', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('link', { name: 'Made Up 1' });
    routes['/api/candidates/page'] = pageOf([row(11)], { page: 2 });
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByRole('link', { name: 'Made Up 11' });
    expect(seen.search).toBe('?page=2');
    expect(String(calls('/api/candidates/page')[1]![0])).toBe('/api/candidates/page?page=2');
    expect(calls('/api/candidates/facets')).toHaveLength(1);
  });

  it('a search is sent in a POST body after the typing settles, never in the address', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('link', { name: 'Made Up 1' });
    routes['/api/candidates/page'] = pageOf([row(2)], { total: 1, has_more: false });
    routes['/api/candidates/facets'] = { ...FACETS, visible: 1 };
    await user.type(screen.getByRole('searchbox', { name: 'Search candidates' }), 'made');
    await waitFor(() => expect(seen.search).toBe('?q=made'));
    await waitFor(() => expect(calls('/api/candidates/page').length).toBeGreaterThan(1));
    const [path, init] = calls('/api/candidates/page').at(-1)!;
    expect(path).toBe('/api/candidates/page');
    expect((init as RequestInit).method).toBe('POST');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ q: 'made' });
    // Typing four letters asked once, not four times.
    expect(calls('/api/candidates/page')).toHaveLength(2);
  });

  it('hands the record the list\'s query, not id lists', async () => {
    const user = userEvent.setup();
    renderPage('/candidates?status=screened');
    await user.click(await screen.findByRole('link', { name: 'Made Up 1' }));
    expect(seen.path).toBe(`/candidates/${cid(1)}`);
    expect(seen.state).toEqual({ listSearch: '?status=screened', listQuery: '?status=screened' });
  });

  it('a failed count read keeps the rows and says so, with a Retry', async () => {
    routes['/api/candidates/facets'] = new ApiError('service_unavailable', 503, 'service_unavailable');
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole('link', { name: 'Made Up 1' })).toBeInTheDocument();
    expect(await screen.findByText("The filter counts couldn't load.")).toBeInTheDocument();
    routes['/api/candidates/facets'] = FACETS;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText("The filter counts couldn't load.")).not.toBeInTheDocument());
    expect(screen.getByRole('heading', { name: /^All candidates/ })).toHaveTextContent('27');
  });

  it('a failed row read is the list failing, and the counts stay', async () => {
    routes['/api/candidates/page'] = new ApiError('service_unavailable', 503, 'service_unavailable');
    renderPage();
    expect(await screen.findByText(/The candidate list couldn't load/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /^All candidates/ })).toHaveTextContent('27');
  });

  it('a 404 (the API switched back) falls back to the legacy list for the session', async () => {
    routes['/api/candidates/page'] = new ApiError('not_found', 404, 'not_found');
    routes['/api/candidates/facets'] = new ApiError('not_found', 404, 'not_found');
    renderPage();
    expect(await screen.findByRole('link', { name: 'Made Up 2' })).toBeInTheDocument();
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/couldn't load/)).not.toBeInTheDocument();
  });

  it('a 422 (a filter the server cannot apply) shows THAT query from the legacy list, and the next from the server', async () => {
    const user = userEvent.setup();
    routes['/api/candidates/page'] = (path: string) =>
      path.includes('status=new') ? new ApiError('unsupported_filter', 422, 'unsupported_filter') : pageOf([row(5)], { total: 1, has_more: false });
    routes['/api/candidates/facets'] = (path: string) =>
      path.includes('status=new') ? new ApiError('unsupported_filter', 422, 'unsupported_filter') : FACETS;
    mockApi.listCandidates.mockResolvedValue([row(1, { status: 'new', review_state: null }), row(2)]);
    renderPage('/candidates?status=new');
    expect(await screen.findByRole('link', { name: 'Made Up 1' })).toBeInTheDocument();
    expect(mockApi.listCandidates).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('link', { name: 'Made Up 2' })).not.toBeInTheDocument();
    // Clearing the filter goes back to the server.
    await user.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(await screen.findByRole('link', { name: 'Made Up 5' })).toBeInTheDocument();
    expect(screen.queryByText(/couldn't load/)).not.toBeInTheDocument();
  });

  it('a search past 50,000 matches says "50,000+" and gives the Review choices no number', async () => {
    routes['/api/candidates/page'] = pageOf([row(1)], { total: 50000, total_capped: true });
    routes['/api/candidates/facets'] = { ...FACETS, total: 90000, visible: 50000, search_capped: true };
    renderPage('/candidates?q=made');
    await screen.findByRole('link', { name: 'Made Up 1' });
    expect(screen.getByRole('heading', { name: /^All candidates/ })).toHaveTextContent('50,000+ of 90000');
    expect(screen.getByText(/Showing/)).toHaveTextContent('of 50,000+ candidates');
    const review = screen.getByRole('group', { name: /filter by review mark/ });
    expect(within(review).queryByText('12')).not.toBeInTheDocument();
  });

  it('with no candidates at all, says so as the legacy page does', async () => {
    routes['/api/candidates/page'] = pageOf([], { total: 0, has_more: false });
    routes['/api/candidates/facets'] = { ...FACETS, total: 0, visible: 0, status: {}, recommendation: {}, assessed_total: 0, job_state: { all: 0, active: 0, paused: 0 }, review: { all: 0, not_reviewed: 0, reviewed: 0 } };
    renderPage();
    expect(await screen.findByText('No candidates yet')).toBeInTheDocument();
  });

  it('nothing matching the filters reads as it does today', async () => {
    routes['/api/candidates/page'] = pageOf([], { total: 0, has_more: false });
    routes['/api/candidates/facets'] = { ...FACETS, visible: 0 };
    renderPage('/candidates?status=rejected');
    expect(await screen.findByText('No candidates match these filters')).toBeInTheDocument();
  });

  it('S1: a reload past row 2,000 lands on the last numbered page, the address follows, and Next moves on', async () => {
    const user = userEvent.setup();
    const big = (from: number) => Array.from({ length: 10 }, (_, i) => row(from + i));
    routes['/api/candidates/facets'] = { ...FACETS, total: 5000, visible: 5000 };
    routes['/api/candidates/page'] = (path: string) =>
      path.includes('after=') ? pageOf(big(2001), { page: null, total: 5000 }) : pageOf(big(1991), { page: 200, total: 5000 });
    renderPage('/candidates?page=201');
    await screen.findByRole('link', { name: 'Made Up 1991' });
    await waitFor(() => expect(seen.search).toBe('?page=200'));
    expect(calls('/api/candidates/page')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByRole('link', { name: 'Made Up 2001' });
    expect(seen.search).toBe('?page=201');
    expect(String(calls('/api/candidates/page').at(-1)![0])).toBe(`/api/candidates/page?after=${cid(2000)}`);
  });

  it('S2: a link to a page the list no longer has lands on its last page, with rows and a pager', async () => {
    routes['/api/candidates/page'] = (path: string) =>
      path.includes('page=3') ? pageOf([row(21), row(22)], { page: 3, total: 22, has_more: false }) : pageOf([], { page: 200, total: 22, has_more: false });
    renderPage('/candidates?page=260');
    expect(await screen.findByRole('link', { name: 'Made Up 22' })).toBeInTheDocument();
    await waitFor(() => expect(seen.search).toBe('?page=3'));
    expect(screen.getByText(/Showing/)).toHaveTextContent('Showing 21–22 of 22 candidates');
  });

  it('S3: counts that never answered leave the Filters button and the Review control, with no numbers', async () => {
    routes['/api/candidates/facets'] = new ApiError('service_unavailable', 503, 'service_unavailable');
    renderPage();
    await screen.findByRole('link', { name: 'Made Up 1' });
    expect(await screen.findByText("The filter counts couldn't load.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Filters(, \d+ active)?$/ })).toBeInTheDocument();
    const review = screen.getByRole('group', { name: /filter by review mark/ });
    expect(within(review).getByRole('button', { name: /Not reviewed/ })).toBeInTheDocument();
    expect(review.textContent).not.toMatch(/\d/);
    // The panel offers every group, without a number; the colour bar draws no bar and no numbers.
    expect(document.querySelector('[data-group-track]')).toBeNull();
    expect(document.querySelector('[data-group-count]')).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: /^Filters(, \d+ active)?$/ }));
    const panel = screen.getByRole('dialog', { name: 'Filters' });
    expect(within(within(panel).getByRole('group', { name: 'Status' })).getByRole('checkbox', { name: 'Select' })).toBeInTheDocument();
    expect(panel.querySelector('[data-option-count]')).toBeNull();
  });

  it('S4: while the counts keep failing, typing does not put the alert back (it is announced once)', async () => {
    routes['/api/candidates/facets'] = new ApiError('service_unavailable', 503, 'service_unavailable');
    const user = userEvent.setup();
    renderPage();
    const first = await screen.findByText("The filter counts couldn't load.");
    const alert = first.closest('[role="alert"]');
    expect(alert).not.toBeNull();
    await user.type(screen.getByRole('searchbox', { name: 'Search candidates' }), 'mad');
    await waitFor(() => expect(calls('/api/candidates/facets').length).toBeGreaterThan(1));
    expect(screen.getAllByRole('alert').filter((el) => el.textContent?.includes('filter counts'))).toEqual([alert]);
    expect(first.isConnected).toBe(true);
  });

  it('N2: counts from an earlier address are marked busy, and "N of M" comes from one counts answer', async () => {
    renderPage();
    await screen.findByRole('link', { name: 'Made Up 1' });
    let release!: (value: unknown) => void;
    routes['/api/candidates/facets'] = () => new Promise((resolve) => { release = resolve; });
    routes['/api/candidates/page'] = pageOf([row(1)], { total: 1, has_more: false });
    const user = userEvent.setup();
    await user.type(screen.getByRole('searchbox', { name: 'Search candidates' }), 'one');
    await waitFor(() => expect(seen.search).toBe('?q=one'));
    const heading = screen.getByRole('heading', { name: /^All candidates/ });
    // The rows answered; the counts still describe the unfiltered list: busy, and not "1 of 27".
    await waitFor(() => expect(heading.querySelector('[aria-busy="true"]')).not.toBeNull());
    expect(heading).not.toHaveTextContent('1 of 27');
    release({ ...FACETS, visible: 1 });
    await waitFor(() => expect(heading).toHaveTextContent('1 of 27'));
    expect(heading.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it('pending_refresh: "Updating counts…", then after the one re-ask a quiet line with Refresh', async () => {
    routes['/api/candidates/facets'] = { ...FACETS, pending_refresh: 4 };
    renderPage();
    expect(await screen.findByText('Updating counts…')).toBeInTheDocument();
    expect(screen.queryByText(/Updating 4/)).not.toBeInTheDocument();
    expect(await screen.findByText('Counts may be a few seconds behind.', undefined, { timeout: 4000 })).toBeInTheDocument();
    // The line shows as the one re-ask is sent, so wait for that request before counting the button's own.
    await waitFor(() => expect(calls('/api/candidates/facets').length).toBe(2));
    const before = 2;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(calls('/api/candidates/facets').length).toBe(before + 1));
  });

  it('the /api/me flag turning off (no 404) moves the page to the legacy list and asks the server nothing more', async () => {
    const view = renderPage();
    await screen.findByRole('link', { name: 'Made Up 1' });
    const asked = request.mock.calls.length;
    me = { ...ME, serverCandidateList: undefined };
    view.rerender(
      <MemoryRouter initialEntries={['/candidates']}>
        <Routes>
          <Route path="/candidates" element={<><CandidatesPage /><Probe /></>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('link', { name: 'Made Up 2' })).toBeInTheDocument();
    expect(mockApi.listCandidates).toHaveBeenCalled();
    expect(request.mock.calls.length).toBe(asked);
  });

  it('in legacy mode (no field on /api/me) it never asks the server routes', async () => {
    me = { ...ME, serverCandidateList: undefined };
    renderPage();
    expect(await screen.findByRole('link', { name: 'Made Up 2' })).toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
  });
});
