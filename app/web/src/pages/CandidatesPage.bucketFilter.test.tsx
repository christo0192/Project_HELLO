/**
 * CandidatesPage — a bucket as a filter (0227, owner: "make this as well").
 *
 * - In server mode the Buckets dropdown's rows are toggles: choosing one narrows the list in place
 *   (`?bucket=<id>`, sent with every other filter to the page, the counts and the walk); a separate "Open"
 *   link goes to the bucket page. The button names the bucket; the Active filters line holds a removable
 *   "Bucket: <name>"; Clear all takes it off; the selection bar's "Add to bucket" leaves it out.
 * - The colour bar's eight add up to its total under a bucket (the server's answer).
 * - Fallbacks: the legacy list, a 422 naming `bucket` (an API or database before 0227), and buckets off all
 *   drop `?bucket=` from the address with no error (a bucket just chosen opens its page instead); a bucket
 *   the reader cannot open is the empty list with a plain sentence and a way out.
 *
 * Every name, email and id here is made up.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockCandidate, mockRole } from '../test/helpers';
import { groupFigure } from '../test/candidateFilters';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  listBuckets: vi.fn(),
  editBucketMembers: vi.fn(),
};
vi.mock('../api', () => ({
  api: {
    listRoles: (...args: unknown[]) => mockApi.listRoles(...args),
    listCandidates: (...args: unknown[]) => mockApi.listCandidates(...args),
    listCandidateAshbyJobs: (...args: unknown[]) => mockApi.listCandidateAshbyJobs(...args),
    listBuckets: (...args: unknown[]) => mockApi.listBuckets(...args),
    editBucketMembers: (...args: unknown[]) => mockApi.editBucketMembers(...args),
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
import { resetBucketsForTests } from '../lib/buckets';

const STRONG = 'b0c4e700-0000-4000-8000-000000000100';
const PANEL = 'b0c4e700-0000-4000-8000-000000000101';
const GONE = 'b0c4e700-0000-4000-8000-000000000199';
const bucket = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, colour: 'terracotta', kind: 'picked', owner_name: 'Priya Nair', mine: true, size: 3, marked: 0, messages: 0,
  last_message_at: null, shared_with: 0, is_new: false, shared_at: null, ...over,
});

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
/** The server's answer for the three people in "Strong on APIs": every count narrowed to them. */
const BUCKET_FACETS = {
  ...FACETS,
  total: 3,
  status: { screened: 2, new: 1 },
  recommendation: { advance: 2 },
  assessed_total: 2,
  assessed: 2,
  job_state: { all: 3, active: 0, paused: 0 },
  group: { select: 2, in_process: 1 },
  group_total: 3,
  review: { all: 3, not_reviewed: 2, reviewed: 0 },
  visible: 3,
};
const EMPTY_FACETS = {
  ...FACETS,
  total: 0, status: {}, recommendation: {}, assessed_total: 0, assessed: 0, job_state: { all: 0, active: 0, paused: 0 },
  group: {}, group_total: 0, review: { all: 0, not_reviewed: 0, reviewed: 0 }, visible: 0,
};
const pageOf = (rows: unknown[], over: Record<string, unknown> = {}) => ({
  rows, page: 1, size: 10, total: 27, total_capped: false, has_more: true, capped: false, page_limit: 200,
  anchor_missing: false, facts_as_of: null, pending_refresh: 0, ...over,
});
const ALL_ROWS = pageOf(Array.from({ length: 10 }, (_, i) => row(i + 1)));
const BUCKET_ROWS = pageOf([row(21), row(22), row(23, { status: 'new', latest_recommendation: null })], { total: 3, has_more: false });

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
        <Route path="/buckets/:id" element={<><p>bucket page</p><Probe /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

const calls = (prefix: string) => request.mock.calls.filter(([path]) => String(path).startsWith(prefix)).map(([path]) => String(path));
const menuButton = () => screen.getByRole('button', { name: /^Buckets, / });
const GROUPS = ['in_process', 'select', 'borderline', 'reject', 'no_response', 'disconnected', 'advanced', 'hired'];
const eight = () => GROUPS.map((g) => Number(groupFigure(g) ?? 0)).reduce((a, b) => a + b, 0);
const barTotal = () => Number(document.querySelector('[data-group-total] span')?.textContent?.replace(/[,+]/g, ''));
const unsupportedBucket = () => new ApiError('unsupported_filter', 422, 'unsupported_filter', null, ['bucket']);

beforeEach(() => {
  vi.clearAllMocks();
  resetServerListForTests();
  resetBucketsForTests();
  me = ME;
  mockApi.listRoles.mockResolvedValue([{ ...mockRole, id: 'role-1', title: 'Advisor Example' }]);
  mockApi.listCandidateAshbyJobs.mockResolvedValue({ jobs: [] });
  mockApi.listCandidates.mockResolvedValue([row(1), row(2)]);
  mockApi.listBuckets.mockResolvedValue({ buckets: [bucket(STRONG, 'Strong on APIs'), bucket(PANEL, 'Panel picks', { mine: false, owner_name: 'Rahul Verma', size: 2 })] });
  request.mockImplementation(serve);
  routes = {
    '/api/candidates/page': (path: string) => (path.includes(`bucket=${STRONG}`) ? BUCKET_ROWS : path.includes('bucket=') ? pageOf([], { total: 0, has_more: false }) : ALL_ROWS),
    '/api/candidates/facets': (path: string) => (path.includes(`bucket=${STRONG}`) ? BUCKET_FACETS : path.includes('bucket=') ? EMPTY_FACETS : FACETS),
  };
});
afterEach(() => resetServerListForTests());

describe('a bucket as a filter, server list', () => {
  it('choosing a bucket in the dropdown narrows the list in place; the rows are toggles with their own Open link', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('link', { name: 'Made Up 1' });
    await user.click(await screen.findByRole('button', { name: 'Buckets, 2' }));
    expect(screen.getByText('Choose a bucket to show only its candidates.')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Buckets' });
    const strong = within(list).getByRole('button', { name: /Strong on APIs/ });
    expect(strong).toHaveAttribute('aria-pressed', 'false');
    expect(within(list).getByRole('link', { name: 'Open Strong on APIs' })).toHaveAttribute('href', `/buckets/${STRONG}`);
    expect(within(list).getByRole('link', { name: 'Open Panel picks' })).toHaveAttribute('href', `/buckets/${PANEL}`);
    await user.click(strong);

    expect(await screen.findByRole('link', { name: 'Made Up 21' })).toBeInTheDocument();
    expect(seen.search).toBe(`?bucket=${STRONG}`);
    expect(calls('/api/candidates/page').at(-1)).toBe(`/api/candidates/page?bucket=${STRONG}`);
    expect(calls('/api/candidates/facets').at(-1)).toBe(`/api/candidates/facets?bucket=${STRONG}`);
    expect(screen.queryByRole('link', { name: 'Made Up 1' })).not.toBeInTheDocument();
    // The button says which bucket the list shows, in words; focus is back on it.
    const button = screen.getByRole('button', { name: 'Buckets, 2, showing Strong on APIs' });
    expect(button).toHaveFocus();
    expect(button.querySelector('[data-buckets-active]')).toHaveTextContent('Bucket:Strong on APIs');
    // The Active filters line holds it.
    const activeLine = document.querySelector('[data-active-filters]') as HTMLElement;
    expect(within(activeLine).getByText('Bucket: Strong on APIs')).toBeInTheDocument();
    // Counts and the colour bar are the server's answer for the bucket, and the eight add up.
    expect(screen.getByRole('heading', { name: /^All candidates/ })).toHaveTextContent('3');
    expect(barTotal()).toBe(3);
    expect(eight()).toBe(3);

    // Pressing it again (a toggle) shows every candidate again.
    await user.click(button);
    expect(within(screen.getByRole('list', { name: 'Buckets' })).getByRole('button', { name: /Strong on APIs/ })).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(screen.getByRole('list', { name: 'Buckets' })).getByRole('button', { name: /Strong on APIs/ }));
    await waitFor(() => expect(seen.search).toBe(''));
    expect(await screen.findByRole('link', { name: 'Made Up 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buckets, 2' })).toBeInTheDocument();
  });

  it('combines with every other filter, and the chip and Clear all take it off', async () => {
    const user = userEvent.setup();
    renderPage(`/candidates?status=screened&bucket=${STRONG}`);
    await screen.findByRole('link', { name: 'Made Up 21' });
    expect(calls('/api/candidates/page')[0]).toBe(`/api/candidates/page?status=screened&bucket=${STRONG}`);
    expect(calls('/api/candidates/facets')[0]).toBe(`/api/candidates/facets?status=screened&bucket=${STRONG}`);
    await user.click(screen.getByRole('button', { name: 'Remove filter Bucket: Strong on APIs' }));
    await waitFor(() => expect(seen.search).toBe('?status=screened'));
    expect(await screen.findByRole('link', { name: 'Made Up 1' })).toBeInTheDocument();
  });

  it('Clear all on the Active filters line takes the bucket off with the rest', async () => {
    const user = userEvent.setup();
    renderPage(`/candidates?lead=warm&bucket=${STRONG}`);
    await screen.findByRole('link', { name: 'Made Up 21' });
    const activeLine = document.querySelector('[data-active-filters]') as HTMLElement;
    await user.click(within(activeLine).getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(seen.search).toBe(''));
  });

  it('a link with an upper-case bucket id sends it lower-cased', async () => {
    renderPage(`/candidates?bucket=${STRONG.toUpperCase()}`);
    await screen.findByRole('link', { name: 'Made Up 21' });
    expect(calls('/api/candidates/page')[0]).toBe(`/api/candidates/page?bucket=${STRONG}`);
  });

  it('a link with a bucket that is not an id lists everyone and sends nothing of it', async () => {
    renderPage('/candidates?bucket=not-a-bucket');
    await screen.findByRole('link', { name: 'Made Up 1' });
    expect(calls('/api/candidates/page')[0]).toBe('/api/candidates/page');
    expect(document.querySelector('[data-active-filters]')).toBeNull();
  });

  it('the walk to a candidate keeps the bucket in the list query it hands over', async () => {
    const user = userEvent.setup();
    renderPage(`/candidates?bucket=${STRONG}&status=screened`);
    await user.click(await screen.findByRole('link', { name: 'Made Up 21' }));
    expect(seen.path).toBe(`/candidates/${cid(21)}`);
    expect((seen.state as { listQuery?: string }).listQuery).toBe(`?status=screened&bucket=${STRONG}`);
  });

  it('"Add to bucket" in the selection bar leaves out the bucket the list is filtered by', async () => {
    const user = userEvent.setup();
    mockApi.listBuckets.mockResolvedValue({ buckets: [bucket(STRONG, 'Strong on APIs'), bucket(PANEL, 'Panel picks')] });
    renderPage(`/candidates?bucket=${STRONG}`);
    await user.click(await screen.findByRole('checkbox', { name: 'Select Made Up 21' }));
    await user.click(within(screen.getByRole('region', { name: 'Selected candidates' })).getByRole('button', { name: 'Add to bucket' }));
    expect(await screen.findByRole('menuitem', { name: 'Panel picks' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Strong on APIs' })).not.toBeInTheDocument();
  });

  it('a bucket that is gone or no longer shared: the empty list, a plain sentence and a way to take it off', async () => {
    const user = userEvent.setup();
    renderPage(`/candidates?bucket=${GONE}`);
    expect(await screen.findByText('This bucket is not available')).toBeInTheDocument();
    expect(screen.getByText('It may have been deleted, or it is no longer shared with you.')).toBeInTheDocument();
    expect(screen.queryByText('No candidates yet')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buckets, 2, showing not available' })).toBeInTheDocument();
    expect(within(document.querySelector('[data-active-filters]') as HTMLElement).getByText('Bucket: not available')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove bucket filter' }));
    await waitFor(() => expect(seen.search).toBe(''));
    expect(await screen.findByRole('link', { name: 'Made Up 1' })).toBeInTheDocument();
  });
});

describe('a bucket as a filter, fallbacks', () => {
  it('an API or database before 0227 (422 naming bucket): the address drops it, no error, the server list stays', async () => {
    routes['/api/candidates/page'] = (path: string) => (path.includes('bucket=') ? unsupportedBucket() : ALL_ROWS);
    routes['/api/candidates/facets'] = (path: string) => (path.includes('bucket=') ? unsupportedBucket() : FACETS);
    renderPage(`/candidates?status=screened&bucket=${STRONG}`);
    expect(await screen.findByRole('link', { name: 'Made Up 1' })).toBeInTheDocument();
    await waitFor(() => expect(seen.search).toBe('?status=screened'));
    expect(mockApi.listCandidates).not.toHaveBeenCalled();
    expect(screen.queryByText(/couldn't load/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // From then on, a bucket in the dropdown opens its page.
    const user = userEvent.setup();
    await user.click(menuButton());
    expect(within(screen.getByRole('list', { name: 'Buckets' })).getByRole('link', { name: /Strong on APIs/ })).toHaveAttribute('href', `/buckets/${STRONG}`);
    expect(within(screen.getByRole('list', { name: 'Buckets' })).queryByRole('button')).toBeNull();
  });

  it('a bucket just chosen that the server refuses (422) opens the bucket page instead', async () => {
    routes['/api/candidates/page'] = (path: string) => (path.includes('bucket=') ? unsupportedBucket() : ALL_ROWS);
    routes['/api/candidates/facets'] = (path: string) => (path.includes('bucket=') ? unsupportedBucket() : FACETS);
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('link', { name: 'Made Up 1' });
    await user.click(await screen.findByRole('button', { name: 'Buckets, 2' }));
    await user.click(within(screen.getByRole('list', { name: 'Buckets' })).getByRole('button', { name: /Strong on APIs/ }));
    expect(await screen.findByText('bucket page')).toBeInTheDocument();
    expect(seen.path).toBe(`/buckets/${STRONG}`);
  });

  it('the legacy list: ?bucket= is ignored without an error, and a bucket in the dropdown opens its page', async () => {
    me = { ...ME, serverCandidateList: false };
    const user = userEvent.setup();
    renderPage(`/candidates?bucket=${STRONG}`);
    expect(await screen.findByRole('link', { name: 'Made Up 1' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Made Up 2' })).toBeInTheDocument();
    await waitFor(() => expect(seen.search).toBe(''));
    expect(calls('/api/candidates/')).toEqual([]);
    expect(document.querySelector('[data-active-filters]')).toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Buckets, 2' }));
    const link = within(screen.getByRole('list', { name: 'Buckets' })).getByRole('link', { name: /Strong on APIs/ });
    expect(link).toHaveAttribute('href', `/buckets/${STRONG}`);
    expect(screen.queryByText('Choose a bucket to show only its candidates.')).not.toBeInTheDocument();
    await user.click(link);
    expect(await screen.findByText('bucket page')).toBeInTheDocument();
  });

  it('buckets off on this API: nothing new shows and ?bucket= is dropped', async () => {
    mockApi.listBuckets.mockRejectedValue(new ApiError('not_found', 404, 'not_found'));
    renderPage(`/candidates?bucket=${STRONG}`);
    await waitFor(() => expect(seen.search).toBe(''));
    expect(await screen.findByRole('link', { name: 'Made Up 1' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Buckets/ })).not.toBeInTheDocument();
    expect(document.querySelector('[data-active-filters]')).toBeNull();
    expect(screen.queryByText(/bucket/i)).not.toBeInTheDocument();
  });
});
