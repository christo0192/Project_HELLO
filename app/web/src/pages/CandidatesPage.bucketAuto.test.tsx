/**
 * CandidatesPage: buckets that fill themselves (release 3, 0228), the Candidates page part.
 *
 * - The switch: only when `GET /api/buckets` says `auto`, the Buckets dropdown's footer has "+ Bucket from these
 *   filters" beside "+ New bucket". It is disabled with its reason in words (no filter, search text, a bucket
 *   filter), and otherwise opens the bucket dialog with "Fills itself: <the filters in words>" and "Matches now".
 * - It saves the page's own address as `rule_params` (sorted and on page 2 too), never `candidate_ids`, and
 *   says every refusal in words.
 * - A bucket that fills itself shows "Fills itself" in place of a count, and is never the list's bucket filter:
 *   its owner gets its filters, a colleague its page; a link with its id is turned into the same.
 * - "Add to bucket" offers picked buckets only, and says a stale list's 422 `auto_bucket` in words.
 *
 * Every name, email and id here is made up.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockCandidate, mockRole } from '../test/helpers';

const mockApi = {
  listRoles: vi.fn(),
  listCandidates: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  listBuckets: vi.fn(),
  editBucketMembers: vi.fn(),
  createBucket: vi.fn(),
  getBucketsForCandidate: vi.fn(),
  getBucket: vi.fn(),
  moveBucketMembers: vi.fn(),
  getBucketThread: vi.fn(),
  getBucketNotifications: vi.fn(),
};
vi.mock('../api', () => ({
  api: {
    listRoles: (...args: unknown[]) => mockApi.listRoles(...args),
    listCandidates: (...args: unknown[]) => mockApi.listCandidates(...args),
    listCandidateAshbyJobs: (...args: unknown[]) => mockApi.listCandidateAshbyJobs(...args),
    listBuckets: (...args: unknown[]) => mockApi.listBuckets(...args),
    editBucketMembers: (...args: unknown[]) => mockApi.editBucketMembers(...args),
    createBucket: (...args: unknown[]) => mockApi.createBucket(...args),
    getBucketsForCandidate: (...args: unknown[]) => mockApi.getBucketsForCandidate(...args),
    getBucket: (...args: unknown[]) => mockApi.getBucket(...args),
    moveBucketMembers: (...args: unknown[]) => mockApi.moveBucketMembers(...args),
    getBucketThread: (...args: unknown[]) => mockApi.getBucketThread(...args),
    getBucketNotifications: (...args: unknown[]) => mockApi.getBucketNotifications(...args),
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
import { BUCKET_KIND_WAIT_MS, refreshBuckets, resetBucketsForTests } from '../lib/buckets';

const STRONG = 'b0c4e700-0000-4000-8000-000000000100';
const PANEL = 'b0c4e700-0000-4000-8000-000000000101';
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

const AUTO = 'b0c4e700-0000-4000-8000-000000000300';
const THEIRS = 'b0c4e700-0000-4000-8000-000000000301';
const ODD = 'b0c4e700-0000-4000-8000-000000000302';
const autoBucket = (id: string, name: string, over: Record<string, unknown> = {}) => bucket(id, name, { kind: 'auto', size: null, ...over });
/** The list as an API with 0228 answers it: two picked buckets, mine and a colleague's bucket that fill themselves. */
const AUTO_LIST = {
  auto: true,
  buckets: [
    bucket(STRONG, 'Strong on APIs'),
    bucket(PANEL, 'Panel picks', { mine: false, owner_name: 'Rahul Verma', size: 2 }),
    autoBucket(AUTO, 'Fresh advance'),
    autoBucket(THEIRS, 'Warm leads this week', { mine: false, owner_name: 'Rahul Verma' }),
  ],
};
const SAVED = 'status=screened&added=7d';
const footer = () => document.querySelector('[data-buckets-panel]') as HTMLElement;
const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole('button', { name: /^Buckets?\b/ }));
  return footer();
};
const fromFilters = () => within(footer()).queryByRole('button', { name: '+ Bucket from these filters' });

beforeEach(() => {
  mockApi.listBuckets.mockResolvedValue(AUTO_LIST);
  mockApi.getBucket.mockImplementation(async (id: string) => ({
    bucket: id === AUTO ? autoBucket(AUTO, 'Fresh advance') : autoBucket(THEIRS, 'Warm leads this week', { mine: false }),
    rows: [], shares: id === AUTO ? [] : null, total: 0, total_capped: false, paused: false, stale: null, facts_as_of: null,
    rule_params: id === AUTO ? SAVED : null,
  }));
});

describe('the switch: an API or database without buckets that fill themselves', () => {
  it('draws nothing new: no "+ Bucket from these filters", and a bucket shows its count', async () => {
    const user = userEvent.setup();
    mockApi.listBuckets.mockResolvedValue({ buckets: [bucket(STRONG, 'Strong on APIs')] });
    renderPage('/candidates?status=screened');
    await screen.findByRole('link', { name: 'Made Up 1' });
    const panel = await openMenu(user);
    expect(within(panel).getByRole('button', { name: '+ New bucket' })).toBeInTheDocument();
    expect(fromFilters()).toBeNull();
    expect(within(panel).queryByText('Fills itself')).toBeNull();
    expect(within(panel).getByRole('button', { name: /Strong on APIs/ })).toHaveTextContent('3 candidates');
  });
});

describe('"+ Bucket from these filters"', () => {
  it.each([
    ['no filter', '/candidates', 'Choose at least one filter first.'],
    ['search text', '/candidates?status=screened&q=made', 'Clear the search first: search text is not saved.'],
    ['a bucket filter', `/candidates?status=screened&bucket=${STRONG}`, 'Remove the bucket filter first.'],
    // 0244: a bucket is never filled by priority.
    ['a review priority', '/candidates?ta=pending&priority=high', 'Remove the review priority filter first: a bucket is never filled by priority.'],
  ])('with %s it is disabled, says why in words a screen reader also gets, and opens nothing', async (_what, entry, reason) => {
    const user = userEvent.setup();
    renderPage(entry);
    await screen.findAllByRole('link', { name: /Made Up/ });
    await openMenu(user);
    const button = fromFilters()!;
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(reason);
    expect(within(footer()).getByText(reason)).toBeVisible();
    await user.click(button);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mockApi.createBucket).not.toHaveBeenCalled();
  });

  it('enabled with a filter: the dialog says what it fills itself with and how many match now', async () => {
    const user = userEvent.setup();
    renderPage('/candidates?status=screened&lead=warm');
    await screen.findByRole('link', { name: 'Made Up 1' });
    await openMenu(user);
    const button = fromFilters()!;
    expect(button).not.toHaveAttribute('aria-disabled');
    await user.click(button);
    const dialog = await screen.findByRole('dialog', { name: 'Bucket from these filters' });
    const facts = dialog.querySelector('[data-bucket-facts]') as HTMLElement;
    // The same words as the Active filters chips.
    expect(facts).toHaveTextContent('Fills itself: Lead type: Warm · Hello Christy; Status: Screened');
    expect(facts).toHaveTextContent('Matches now: 27');
  });

  it.each([
    ['sorted', '/candidates?status=screened&sort=score&dir=asc', 'status=screened'],
    ['on page 2', '/candidates?recommendation=advance&page=2', 'recommendation=advance'],
  ])('saves the filters the page applies when %s (never the sort or page, never candidate ids); then says so with a way to open it', async (_what, entry, sent) => {
    const user = userEvent.setup();
    mockApi.createBucket.mockResolvedValue({ bucket: autoBucket(AUTO, 'Fresh advance'), added: 0, skipped: 0 });
    renderPage(entry);
    await screen.findAllByRole('link', { name: /Made Up/ });
    await openMenu(user);
    await user.click(fromFilters()!);
    const dialog = await screen.findByRole('dialog', { name: 'Bucket from these filters' });
    await user.type(within(dialog).getByRole('textbox', { name: /Bucket name/ }), 'Fresh advance');
    const reads = mockApi.listBuckets.mock.calls.length;
    await user.click(within(dialog).getByRole('button', { name: 'Save bucket' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mockApi.createBucket).toHaveBeenCalledWith({ name: 'Fresh advance', colour: 'terracotta', rule_params: sent });
    expect(mockApi.createBucket.mock.calls[0][0]).not.toHaveProperty('candidate_ids');
    expect(mockApi.listBuckets.mock.calls.length).toBeGreaterThan(reads);
    const saved = footer().querySelector('[data-bucket-saved]') as HTMLElement;
    expect(saved).toHaveTextContent('Saved. It lists whoever matches these filters.');
    expect(within(saved).getByRole('link', { name: 'Open Fresh advance' })).toHaveAttribute('href', `/buckets/${AUTO}`);
    // Read out too: the menu's live region, mounted before the words arrive.
    expect(document.querySelector('[data-buckets-menu] > [role="status"]')).toHaveTextContent('Saved. It lists whoever matches these filters.');
  });

  it.each([
    ['invalid_rule', new ApiError('invalid_rule', 422, 'invalid_rule'), 'These filters cannot be saved as a bucket. One of them may no longer apply, for example a closed job. Check the filters and try again.'],
    ['unsupported_filter', new ApiError('unsupported_filter', 422, 'unsupported_filter', null, ['ta', 'zz_unknown']), 'These filters cannot be saved in a bucket: TA screening (Christy), \u201czz_unknown\u201d in the address. Remove them and try again.'],
    ['invalid_name', new ApiError('invalid_name', 422, 'invalid_name'), 'Give the bucket a name of 1 to 60 characters.'],
    ['name_taken', new ApiError('name_taken', 409, 'name_taken'), 'You already have a bucket with that name.'],
    ['bucket_limit', new ApiError('bucket_limit', 409, 'bucket_limit'), 'You have 100 buckets already. Delete one first.'],
    ['403', new ApiError('forbidden', 403, 'forbidden'), 'You can read buckets shared with you, but you cannot make one.'],
  ])('%s: said in plain words; the dialog stays open with the name', async (_code, error, words) => {
    const user = userEvent.setup();
    mockApi.createBucket.mockRejectedValue(error);
    renderPage('/candidates?status=screened');
    await screen.findByRole('link', { name: 'Made Up 1' });
    await openMenu(user);
    await user.click(fromFilters()!);
    const dialog = await screen.findByRole('dialog', { name: 'Bucket from these filters' });
    await user.type(within(dialog).getByRole('textbox', { name: /Bucket name/ }), 'Fresh advance');
    await user.click(within(dialog).getByRole('button', { name: 'Save bucket' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(words);
    expect(within(dialog).getByRole('textbox', { name: /Bucket name/ })).toHaveValue('Fresh advance');
  });
});

describe('a bucket that fills itself in the dropdown', () => {
  it('says "Fills itself" in words where a picked bucket shows its count, and is no toggle', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('link', { name: 'Made Up 1' });
    const panel = await openMenu(user);
    const list = within(panel).getByRole('list', { name: 'Buckets' });
    const mine = within(list).getByRole('button', { name: /Fresh advance/ });
    expect(mine).toHaveTextContent('Fills itself');
    expect(mine).not.toHaveTextContent('candidates');
    expect(mine).not.toHaveAttribute('aria-pressed');
    expect(within(list).getByRole('button', { name: /Strong on APIs/ })).toHaveTextContent('3 candidates');
  });

  it('its owner gets its saved filters on this page (read from the open answer); the list is never asked for it', async () => {
    const user = userEvent.setup();
    renderPage('/candidates?lead=cold');
    await screen.findByRole('link', { name: 'Made Up 1' });
    const panel = await openMenu(user);
    await user.click(within(panel).getByRole('button', { name: /Fresh advance/ }));
    await waitFor(() => expect(seen.search).toBe(`?${SAVED}`));
    expect(seen.path).toBe('/candidates');
    expect(mockApi.getBucket).toHaveBeenCalledWith(AUTO);
    await waitFor(() => expect(calls('/api/candidates/page').at(-1)).toContain('status=screened'));
    expect(calls('/api/candidates/').every((path) => !path.includes(`bucket=${AUTO}`))).toBe(true);
  });

  it('a colleague gets the bucket page, without reading its filters', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('link', { name: 'Made Up 1' });
    const panel = await openMenu(user);
    await user.click(within(panel).getByRole('button', { name: /Warm leads this week/ }));
    await waitFor(() => expect(seen.path).toBe(`/buckets/${THEIRS}`));
    expect(mockApi.getBucket).not.toHaveBeenCalled();
  });

  it('an owner whose filters cannot be read gets the bucket page, which says why', async () => {
    const user = userEvent.setup();
    mockApi.getBucket.mockRejectedValue(new ApiError('service_unavailable', 503, 'service_unavailable'));
    renderPage();
    await screen.findByRole('link', { name: 'Made Up 1' });
    const panel = await openMenu(user);
    await user.click(within(panel).getByRole('button', { name: /Fresh advance/ }));
    await waitFor(() => expect(seen.path).toBe(`/buckets/${AUTO}`));
  });
});

describe('a link with the id of a bucket that fills itself', () => {
  it('for its owner: the bucket is replaced by its filters, and the list never carries it', async () => {
    renderPage(`/candidates?bucket=${AUTO}&recommendation=advance`);
    await waitFor(() => expect(seen.search).toBe(`?${SAVED}`));
    await screen.findAllByRole('link', { name: /Made Up/ });
    expect(calls('/api/candidates/').every((path) => !path.includes('bucket='))).toBe(true);
    // Held until its filters are in the address: never a wider list first.
    expect(calls('/api/candidates/page')[0]).toContain('status=screened');
    expect(screen.queryByText(/Bucket: Fresh advance/)).toBeNull();
  });

  it('for a colleague: its page opens; no empty list is shown under its name', async () => {
    renderPage(`/candidates?bucket=${THEIRS}`);
    await waitFor(() => expect(seen.path).toBe(`/buckets/${THEIRS}`));
    expect(screen.getByText('bucket page')).toBeInTheDocument();
    // Nothing is listed under its name on the way: not one list read went out.
    expect(calls('/api/candidates/page')).toEqual([]);
  });

  it('a picked bucket\'s link still filters the list (release 2 unchanged)', async () => {
    renderPage(`/candidates?bucket=${STRONG}`);
    await screen.findByRole('link', { name: 'Made Up 21' });
    expect(calls('/api/candidates/page')[0]).toBe(`/api/candidates/page?bucket=${STRONG}`);
  });
});

describe('"Add to bucket" in the selection bar', () => {
  it('offers picked buckets only (never one that fills itself, nor a kind this page does not know)', async () => {
    const user = userEvent.setup();
    mockApi.listBuckets.mockResolvedValue({
      ...AUTO_LIST,
      buckets: [...AUTO_LIST.buckets, bucket(ODD, 'Some newer kind', { kind: 'smart' })],
    });
    renderPage();
    await user.click(await screen.findByRole('checkbox', { name: 'Select Made Up 1' }));
    await user.click(within(screen.getByRole('region', { name: 'Selected candidates' })).getByRole('button', { name: 'Add to bucket' }));
    expect(await screen.findByRole('menuitem', { name: 'Strong on APIs' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Fresh advance' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Some newer kind' })).toBeNull();
  });

  it('a stale list answered 422 auto_bucket: said in words, and the list is read again', async () => {
    const user = userEvent.setup();
    mockApi.editBucketMembers.mockRejectedValue(new ApiError('auto_bucket', 422, 'auto_bucket'));
    renderPage();
    await user.click(await screen.findByRole('checkbox', { name: 'Select Made Up 1' }));
    const reads = mockApi.listBuckets.mock.calls.length;
    await user.click(within(screen.getByRole('region', { name: 'Selected candidates' })).getByRole('button', { name: 'Add to bucket' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Strong on APIs' }));
    expect(await screen.findByText('This bucket fills itself from filters, so people cannot be added or removed by hand.')).toBeInTheDocument();
    await waitFor(() => expect(mockApi.listBuckets.mock.calls.length).toBeGreaterThan(reads));
  });
});

/* ── Review of PR #674: the fixes ───────────────────────────────────── */

/** Saves the dialog with a name; returns its words and what was posted. */
async function saveFromFilters(user: ReturnType<typeof userEvent.setup>) {
  await openMenu(user);
  await user.click(fromFilters()!);
  const dialog = await screen.findByRole('dialog', { name: 'Bucket from these filters' });
  const facts = (dialog.querySelector('[data-bucket-facts]') as HTMLElement).textContent ?? '';
  await user.type(within(dialog).getByRole('textbox', { name: /Bucket name/ }), 'Proof');
  await user.click(within(dialog).getByRole('button', { name: 'Save bucket' }));
  await waitFor(() => expect(mockApi.createBucket).toHaveBeenCalled());
  return { facts, sent: (mockApi.createBucket.mock.calls[0][0] as { rule_params: string }).rule_params };
}

describe('a link\'s bucket waits for a fresh read of the person\'s buckets (review 674 S1)', () => {
  it('a blip on the first read: read once more, and the list is never asked for a bucket that fills itself', async () => {
    mockApi.listBuckets.mockRejectedValueOnce(new ApiError('bad gateway', 502, 'bad_gateway')).mockResolvedValue(AUTO_LIST);
    renderPage(`/candidates?bucket=${AUTO}`);
    await waitFor(() => expect(seen.search).toBe(`?${SAVED}`));
    expect(mockApi.listBuckets).toHaveBeenCalledTimes(2);
    await screen.findAllByRole('link', { name: /Made Up/ });
    expect(calls('/api/candidates/').every((path) => !path.includes('bucket='))).toBe(true);
  });

  it('two failed reads: let go after the second, and the server decides (release 2)', async () => {
    mockApi.listBuckets.mockRejectedValue(new ApiError('bad gateway', 502, 'bad_gateway'));
    renderPage(`/candidates?bucket=${STRONG}`);
    await waitFor(() => expect(calls('/api/candidates/page')[0]).toBe(`/api/candidates/page?bucket=${STRONG}`));
    expect(mockApi.listBuckets).toHaveBeenCalledTimes(2);
  });

  it('a held list without the bucket (shared a moment ago): read again first; no list and no "Bucket" chip under its name', async () => {
    mockApi.listBuckets.mockResolvedValue({ auto: true, buckets: [bucket(STRONG, 'Strong on APIs')] });
    await refreshBuckets('user-0001');
    mockApi.listBuckets.mockResolvedValue(AUTO_LIST);
    let chip = false;
    const watch = new MutationObserver(() => {
      if (document.querySelector('[data-active-filters]')?.textContent?.includes('Bucket')) chip = true;
    });
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    renderPage(`/candidates?bucket=${THEIRS}`);
    await waitFor(() => expect(seen.path).toBe(`/buckets/${THEIRS}`));
    watch.disconnect();
    expect(calls('/api/candidates/page')).toEqual([]);
    expect(chip).toBe(false);
  });

  it('a read that never answers holds the list for a bounded time only, then lets go', async () => {
    mockApi.listBuckets.mockImplementation(() => new Promise(() => {}));
    renderPage(`/candidates?bucket=${STRONG}`);
    await new Promise((r) => setTimeout(r, 300));
    expect(calls('/api/candidates/page')).toEqual([]);
    await waitFor(() => expect(calls('/api/candidates/page')[0]).toBe(`/api/candidates/page?bucket=${STRONG}`), { timeout: BUCKET_KIND_WAIT_MS + 1500 });
  });

  it('a picked bucket already in the held list loads at once: no wait for a new read (release 2 speed)', async () => {
    await refreshBuckets('user-0001');
    mockApi.listBuckets.mockImplementation(() => new Promise(() => {}));
    renderPage(`/candidates?bucket=${STRONG}`);
    await screen.findByRole('link', { name: 'Made Up 21' }, { timeout: 800 });
    expect(calls('/api/candidates/page')[0]).toBe(`/api/candidates/page?bucket=${STRONG}`);
  });
});

describe('"Matches now" is the count for this address only (review 674 S2)', () => {
  const SCREENED = { ...FACETS, visible: 20 };
  function renderWithLink() {
    return render(
      <MemoryRouter initialEntries={['/candidates?status=screened']}>
        <Routes>
          <Route path="/candidates" element={<><Link to="/candidates?status=new">go new</Link><CandidatesPage /><Probe /></>} />
        </Routes>
      </MemoryRouter>,
    );
  }
  async function matchesNowAfterMove(user: ReturnType<typeof userEvent.setup>) {
    renderWithLink();
    await screen.findByRole('link', { name: 'Made Up 1' });
    await user.click(screen.getByRole('link', { name: 'go new' }));
    await waitFor(() => expect(calls('/api/candidates/facets').some((p) => p.includes('status=new'))).toBe(true));
    await new Promise((r) => setTimeout(r, 100));
    await openMenu(user);
    await user.click(fromFilters()!);
    const dialog = await screen.findByRole('dialog', { name: 'Bucket from these filters' });
    return (dialog.querySelector('[data-bucket-facts]') as HTMLElement).textContent ?? '';
  }

  it('while the new count is out: "not known yet", never the last filters\' count nor everybody', async () => {
    const user = userEvent.setup();
    routes['/api/candidates/facets'] = (path: string) => (path.includes('status=new') ? new Promise(() => {}) : SCREENED);
    routes['/api/candidates/page'] = (path: string) => (path.includes('status=new') ? new Promise(() => {}) : ALL_ROWS);
    const facts = await matchesNowAfterMove(user);
    expect(facts).toContain('Fills itself: Status: New');
    expect(facts).toContain('Matches now: not known yet');
    expect(facts).not.toContain('20');
    expect(facts).not.toContain('27');
  });

  it('after the new count failed: "not known yet"', async () => {
    const user = userEvent.setup();
    routes['/api/candidates/facets'] = (path: string) => (path.includes('status=new') ? new ApiError('upstream', 503, 'service_unavailable') : SCREENED);
    routes['/api/candidates/page'] = (path: string) => (path.includes('status=new') ? new Promise(() => {}) : ALL_ROWS);
    const facts = await matchesNowAfterMove(user);
    expect(facts).toContain('Matches now: not known yet');
    expect(facts).not.toContain('20');
  });

  it('once read: the filtered count, not everybody in scope', async () => {
    const user = userEvent.setup();
    routes['/api/candidates/facets'] = (path: string) => (path.includes('status=new') ? { ...FACETS, visible: 7 } : SCREENED);
    const facts = await matchesNowAfterMove(user);
    expect(facts).toContain('Matches now: 7');
  });
});

describe('search text still being typed counts as search text (review 674 S4)', () => {
  it('the footer button is disabled with the search reason before the text reaches the address', async () => {
    const user = userEvent.setup();
    renderPage('/candidates?status=screened');
    await screen.findByRole('link', { name: 'Made Up 1' });
    await user.type(screen.getByRole('searchbox'), 'meera');
    // Before the search is written to the address.
    expect(seen.search).not.toContain('q=');
    await openMenu(user);
    const button = fromFilters()!;
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('Clear the search first: search text is not saved.');
  });

  it('a search typed while the dialog is open: Save posts nothing and the dialog says why', async () => {
    const user = userEvent.setup();
    renderPage('/candidates?status=screened');
    await screen.findByRole('link', { name: 'Made Up 1' });
    await openMenu(user);
    await user.click(fromFilters()!);
    const dialog = await screen.findByRole('dialog', { name: 'Bucket from these filters' });
    await user.type(within(dialog).getByRole('textbox', { name: /Bucket name/ }), 'Proof');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'meera' } });
    await user.click(within(dialog).getByRole('button', { name: 'Save bucket' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Clear the search first: search text is not saved.');
    expect(mockApi.createBucket).not.toHaveBeenCalled();
  });
});

describe('what is saved is the filters the page applies, and the words say exactly that (review 674 N1)', () => {
  it.each([
    ['status', '/candidates?status=screened', 'status=screened', 'Status: Screened'],
    ['recommendation', '/candidates?recommendation=advance', 'recommendation=advance', 'Rec: Select'],
    ['resume', '/candidates?resume=needs_review', 'resume=needs_review', 'Resume'],
    ['intake', '/candidates?intake=phone_parsing', 'intake=phone_parsing', 'Phone'],
    ['arriving', '/candidates?arriving=1', 'arriving=1', 'Arriving'],
    ['assessed', '/candidates?assessed=1', 'assessed=1', 'Assessed'],
    ['role', '/candidates?role=role-1', 'role=role-1', 'Role: Advisor Example'],
    ['group', '/candidates?group=select', 'group=select', 'Select'],
    ['date added', '/candidates?added=7d', 'added=7d', 'Added'],
    ['scorecard date', '/candidates?scored=7d', 'scored=7d', 'Scorecard'],
    ['lead', '/candidates?lead=warm', 'lead=warm', 'Lead type: Warm'],
    ['review', '/candidates?review=reviewed&status=screened', 'status=screened&review=reviewed', 'Reviewed'],
  ])('%s: posted once, and named in the words', async (_kind, entry, sent, word) => {
    const user = userEvent.setup();
    renderPage(entry);
    await screen.findAllByRole('link', { name: /Made Up/ });
    const { facts, sent: posted } = await saveFromFilters(user);
    expect(posted).toBe(sent);
    expect(facts).toContain(word);
    // One phrase in the words per key posted: nothing more, nothing less.
    const phrases = facts.replace(/^Fills itself: /, '').replace(/Matches now:.*$/, '').split('; ').filter(Boolean);
    expect(phrases).toHaveLength(new URLSearchParams(posted).size);
  });

  it('a repeated key: the page applies the first, and posts it once (never a 400)', async () => {
    const user = userEvent.setup();
    renderPage('/candidates?status=screened&status=new');
    await screen.findByRole('link', { name: 'Made Up 1' });
    const { facts, sent } = await saveFromFilters(user);
    expect(sent).toBe('status=screened');
    expect(facts).toContain('Status: Screened');
    expect(facts).not.toContain('New');
  });

  it('keys the page does not apply (an old link, an unknown key, the view) are never posted', async () => {
    const user = userEvent.setup();
    renderPage('/candidates?ashby=active&zz=1&status=screened&sort=score&dir=asc&page=2');
    await screen.findAllByRole('link', { name: /Made Up/ });
    const { sent } = await saveFromFilters(user);
    expect(sent).toBe('status=screened');
  });

  it('filters not applied right now (TA screening without the server\'s TA counts): disabled with the reason', async () => {
    const user = userEvent.setup();
    renderPage('/candidates?status=screened&ta=rejected');
    await screen.findAllByRole('link', { name: /Made Up/ });
    await openMenu(user);
    const button = fromFilters()!;
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('Some of these filters are not applied right now. Try again in a moment.');
  });
});

describe('the owner\'s link to a bucket that fills itself (review 674 N11)', () => {
  it('a leading "?" in the saved filters is not doubled in the address', async () => {
    mockApi.getBucket.mockResolvedValue({
      bucket: autoBucket(AUTO, 'Fresh advance'), rows: [], shares: [], total: 0, total_capped: false, paused: false, stale: null,
      facts_as_of: null, rule_params: `?${SAVED}`,
    });
    renderPage(`/candidates?bucket=${AUTO}`);
    await waitFor(() => expect(seen.search).toBe(`?${SAVED}`));
  });

  it('a later address wins over filters read too late', async () => {
    let answer: (value: unknown) => void = () => {};
    mockApi.getBucket.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    render(
      <MemoryRouter initialEntries={[`/candidates?bucket=${AUTO}`]}>
        <Routes>
          <Route path="/candidates" element={<><Link to="/candidates?status=new">go new</Link><CandidatesPage /><Probe /></>} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(mockApi.getBucket).toHaveBeenCalledWith(AUTO));
    await userEvent.click(screen.getByRole('link', { name: 'go new' }));
    await waitFor(() => expect(seen.search).toBe('?status=new'));
    answer({ bucket: autoBucket(AUTO, 'Fresh advance'), rows: [], shares: [], rule_params: SAVED });
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.search).toBe('?status=new');
  });

  it('the older list (not the server list) also waits for the kind, then gives the owner its filters', async () => {
    me = { ...ME, serverCandidateList: false };
    let answer: (value: unknown) => void = () => {};
    mockApi.listBuckets.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    renderPage(`/candidates?bucket=${AUTO}`);
    await new Promise((r) => setTimeout(r, 200));
    expect(seen.search).toBe(`?bucket=${AUTO}`);
    answer(AUTO_LIST);
    await waitFor(() => expect(seen.search).toBe(`?${SAVED}`));
  });
});
