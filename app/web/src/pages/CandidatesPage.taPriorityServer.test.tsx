/**
 * CandidatesPage: the review priority (0244, M058) in SERVER mode. The rows carry `ta_priority`; the chip shows
 * beside "TA pending"; the Review priority group lives in the Filters panel under "TA pending"; a tick is sent
 * as `priority` (and ticks "TA pending"). A server that cannot apply it answers 422 naming `priority`: that
 * query is the legacy list's, whose rows carry no priority here, so the tick is kept, said, and not applied.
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

const TA = { advance: { accepted: 1, rejected: 0, pending: 3, untracked: 0 }, hold: { accepted: 0, rejected: 0, pending: 0, untracked: 0 }, reject: { accepted: 0, rejected: 0, pending: 0, untracked: 0 } };
const PRI_ROWS = [
  row(1, { ta_decision: 'pending', ta_priority: 'high' }),
  row(2, { ta_decision: 'pending', ta_priority: 'low' }),
  row(3, { ta_decision: 'accepted', ta_priority: null }),
  row(4, { ta_decision: 'pending', ta_priority: null }),
];

describe('the review priority, server mode', () => {
  it('shows the chip beside TA pending only, and a tick is sent as priority with TA pending', async () => {
    routes['/api/candidates/facets'] = { ...FACETS, ta_decision: TA };
    routes['/api/candidates/page'] = (path: string) =>
      path.includes('priority=high') ? pageOf([PRI_ROWS[0]], { total: 1, has_more: false }) : pageOf(PRI_ROWS, { total: 4, has_more: false });
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('link', { name: 'Made Up 1' });
    const chipOf = (name: string) => screen.getByRole('link', { name }).closest('tr')!.querySelector('[data-ta-priority]');
    expect(chipOf('Made Up 1')!.textContent).toBe('High priority');
    expect(chipOf('Made Up 2')!.textContent).toBe('Low priority');
    expect(chipOf('Made Up 3')).toBeNull();
    expect(chipOf('Made Up 4')).toBeNull();
    await user.click(screen.getByRole('button', { name: /^Filters/ }));
    const panel = screen.getByRole('dialog', { name: 'Filters' });
    const ta = within(panel).getByRole('group', { name: 'TA screening (Christy)' });
    const group = within(ta).getByRole('group', { name: 'Review priority' });
    await user.click(within(group).getByRole('checkbox', { name: 'High' }));
    await waitFor(() => expect(seen.search).toBe('?ta=pending&priority=high'));
    await waitFor(() => expect(calls('/api/candidates/page').some(([path]) => String(path).includes('ta=pending&priority=high'))).toBe(true));
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Made Up 2' })).toBeNull());
    expect(screen.getByRole('link', { name: 'Made Up 1' })).toBeInTheDocument();
  });

  it('a 422 naming priority: the legacy list for that query, the tick kept and said not to apply', async () => {
    routes['/api/candidates/page'] = (path: string) =>
      path.includes('priority=') ? new ApiError('unsupported_filter', 422, 'unsupported_filter', null, ['priority']) : pageOf([row(1)]);
    routes['/api/candidates/facets'] = (path: string) =>
      path.includes('priority=') ? new ApiError('unsupported_filter', 422, 'unsupported_filter', null, ['priority']) : FACETS;
    mockApi.listCandidates.mockResolvedValue([row(1, { ta_decision: 'pending' }), row(2, { ta_decision: 'accepted' })]);
    renderPage('/candidates?ta=pending&priority=high');
    expect(await screen.findByRole('link', { name: 'Made Up 1' })).toBeInTheDocument();
    await waitFor(() => expect(mockApi.listCandidates).toHaveBeenCalled());
    expect(await screen.findByText('Review priority is not available right now, so that filter is not applied.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Made Up 2' })).toBeNull();
    expect(seen.search).toBe('?ta=pending&priority=high');
  });
});
