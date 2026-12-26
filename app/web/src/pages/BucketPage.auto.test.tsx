/**
 * The bucket page of a bucket that fills itself (release 3, 0228), and what release 3 changes on a picked
 * bucket's page (the Move menu lists picked buckets only).
 *
 * - Owner: "Fills itself: <the filters in words>" and "Open as filters"; a colleague: whose filters, nothing more.
 * - "Showing the first 500 of N", "50,000 or more", "Checked <time>".
 * - No move or remove on its rows.
 * - Nobody listed: the owner lost access (paused), a saved filter stopped working (stale job / metric / filter),
 *   or nobody matches; the owner also reads how to change the filters.
 * - Read every 60 s (a picked bucket every 20 s), and not while the tab is hidden.
 * - A chat asked for (a notification) stays open for someone who no longer matches.
 *
 * Every name, email and id here is made up.
 */
import { Profiler } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getBucket: vi.fn(),
  listBuckets: vi.fn(),
  getBucketThread: vi.fn(),
  postBucketMessage: vi.fn(),
  moveBucketMembers: vi.fn(),
  editBucketMembers: vi.fn(),
  listCandidateAshbyJobs: vi.fn(),
  listRoles: vi.fn(),
}));
vi.mock('../api', () => ({ api: m, ApiError: class extends Error {} }));

let sharedViewer = false;
vi.mock('../lib/auth', async () => {
  const actual = await vi.importActual<typeof import('../lib/auth')>('../lib/auth');
  return { ...actual, useAuthUserId: () => 'user-0001', useAuthMe: () => null, useIsSharedViewer: () => sharedViewer };
});

import { AUTO_POLL_MS, BucketPage } from './BucketPage';
import { BUCKET_NOTIFICATIONS_STALE, resetBucketsForTests } from '../lib/buckets';
import type { BucketOpenResponse, BucketRow } from '../lib/buckets-types';

const AUTO = 'b0c4e700-0000-4000-8000-000000000300';
const PICKED = 'b0c4e700-0000-4000-8000-000000000100';
const OTHER = 'b0c4e700-0000-4000-8000-000000000101';
const JOB = 'aaaaaaaa-0000-4000-8000-000000000001';
const cid = (i: number) => `0d000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

const card = (over: Record<string, unknown> = {}) => ({
  id: AUTO, name: 'Fresh advance', colour: 'blue', kind: 'auto', owner_name: 'Priya Nair', mine: true, size: null, marked: 1,
  messages: 2, last_message_at: null, shared_with: 0, is_new: false, shared_at: null, ...over,
});
const row = (i: number, over: Partial<BucketRow> = {}): BucketRow => ({
  candidate_id: cid(i), name: `Made Up ${i}`, role_title: 'Advisor Example', experience_years: 4, recommendation: 'advance', score: 72,
  status: 'screened', group: 'select', group_sub: null, lead_lane: null, added_at: null, created_at: '2026-12-01T10:00:00.000Z',
  pending: false, can_open: true, marks: [], message_count: 0, ...over,
});
const open = (over: Partial<BucketOpenResponse> = {}, bucketOver: Record<string, unknown> = {}): BucketOpenResponse => ({
  bucket: card(bucketOver) as BucketOpenResponse['bucket'],
  rows: [row(1), row(2)],
  shares: [],
  total: 2,
  total_capped: false,
  paused: false,
  stale: null,
  facts_as_of: '2026-12-22T08:35:00.000Z',
  rule_params: `status=screened&added=7d&job=${JOB}`,
  ...over,
});
const colleague = (over: Partial<BucketOpenResponse> = {}) =>
  open({ shares: null, rule_params: null, ...over }, { mine: false, owner_name: 'Rahul Verma', shared_with: null });

let seen = '';
function Probe() {
  const location = useLocation();
  seen = `${location.pathname}${location.search}`;
  return null;
}
function renderBucket(id = AUTO, query = '', state: unknown = null) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: `/buckets/${id}`, search: query, state }]}>
      <Routes>
        <Route path="/buckets/:id" element={<><BucketPage /><Probe /></>} />
        <Route path="/candidates" element={<><p>candidates page</p><Probe /></>} />
      </Routes>
    </MemoryRouter>,
  );
}
const header = () => document.querySelector('[data-bucket-rule]') as HTMLElement;

beforeEach(() => {
  Object.values(m).forEach((fn) => fn.mockReset());
  resetBucketsForTests();
  sharedViewer = false;
  m.getBucket.mockResolvedValue(open());
  m.listBuckets.mockResolvedValue({ auto: true, buckets: [card()] });
  m.getBucketThread.mockResolvedValue({ messages: [], can_post: true, matches: true });
  m.listCandidateAshbyJobs.mockResolvedValue({
    jobs: [{ id: JOB, name: 'Sales Advisor', role_id: 'role-1', rubric_metrics: [] }],
  });
  m.listRoles.mockResolvedValue([{ id: 'role-1', title: 'Advisor Example' }]);
});
afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
});

describe('the owner of a bucket that fills itself', () => {
  it('reads its filters in words and can open them as filters on the Candidates page', async () => {
    const user = userEvent.setup();
    renderBucket();
    await screen.findByRole('heading', { level: 1, name: /Fresh advance/ });
    await waitFor(() => expect(header()).toHaveTextContent('Fills itself: Added: Last 7 days; Job: Sales Advisor; Status: Screened'));
    expect(header()).toHaveTextContent('2 candidates match now');
    expect(header()).toHaveTextContent('Checked 22 Dec,');
    const link = screen.getByRole('link', { name: 'Open as filters' });
    expect(link).toHaveAttribute('href', `/candidates?status=screened&added=7d&job=${JOB}`);
    // Rename, colour, delete and share stay as for a picked bucket.
    expect(screen.getByRole('button', { name: 'Rename or recolour' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete bucket' })).toBeInTheDocument();
    await user.click(link);
    expect(seen).toBe(`/candidates?status=screened&added=7d&job=${JOB}`);
  });

  it('has no move or remove on its rows, and no "added" count', async () => {
    renderBucket();
    await screen.findAllByText('Made Up 1');
    expect(screen.queryByRole('button', { name: /More actions for/ })).toBeNull();
    expect(screen.getByText(/Yours · Reviewed 1$/)).toBeInTheDocument();
  });

  it('says "Showing the first 500 of N" when more match than are listed', async () => {
    m.getBucket.mockResolvedValue(open({ rows: Array.from({ length: 500 }, (_, i) => row(i + 1)), total: 812 }));
    renderBucket();
    await waitFor(() => expect(header()).toHaveTextContent('Showing the first 500 of 812'));
  });

  it('says "50,000 or more" when the count is capped', async () => {
    m.getBucket.mockResolvedValue(open({ rows: Array.from({ length: 500 }, (_, i) => row(i + 1)), total: 50000, total_capped: true }));
    renderBucket();
    await waitFor(() => expect(header()).toHaveTextContent('Showing the first 500 of 50,000 or more'));
  });

  it('paused: the owner reads that it is their own access that went, with no way to change the filters or open them', async () => {
    m.getBucket.mockResolvedValue(open({ rows: [], total: null, facts_as_of: null, paused: true }));
    renderBucket();
    const nobody = await waitFor(() => {
      const el = document.querySelector('[data-bucket-nobody]') as HTMLElement;
      expect(el).not.toBeNull();
      return el;
    });
    expect(nobody).toHaveTextContent('You no longer have access to candidates, so nobody is listed.');
    expect(nobody).not.toHaveTextContent('The owner no longer has access');
    expect(nobody).not.toHaveTextContent('To change the filters');
    expect(screen.queryByRole('link', { name: 'Open as filters' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete bucket' })).toBeInTheDocument();
  });

  it.each([
    ['stale job', { stale: 'job' as const }, 'The job in this bucket’s filters is closed, so nobody is listed.'],
    ['stale metric', { stale: 'metric' as const }, 'A scorecard question in this bucket’s filters was removed, so nobody is listed.'],
    ['stale filter', { stale: 'filter' as const }, 'One of this bucket’s filters no longer exists, so nobody is listed.'],
  ])('%s: nobody is listed, with the reason and how to change the filters', async (_what, over, reason) => {
    m.getBucket.mockResolvedValue(open({ rows: [], total: 0, facts_as_of: null, ...over }));
    renderBucket();
    const nobody = await waitFor(() => {
      const el = document.querySelector('[data-bucket-nobody]') as HTMLElement;
      expect(el).not.toBeNull();
      return el;
    });
    expect(nobody).toHaveTextContent(reason);
    expect(nobody).toHaveTextContent('To change the filters, delete this bucket and save a new one.');
    expect(header()).not.toHaveTextContent('match now');
    // Its filters no longer work, so they are not offered as filters either.
    expect(screen.queryByRole('link', { name: 'Open as filters' })).toBeNull();
  });

  it('nobody matching right now is said plainly', async () => {
    m.getBucket.mockResolvedValue(open({ rows: [], total: 0 }));
    renderBucket();
    expect(await screen.findByText('Nobody matches these filters right now.')).toBeInTheDocument();
    expect(screen.queryByText('To change the filters, delete this bucket and save a new one.')).toBeNull();
  });
});

describe('a colleague it is shared with', () => {
  it('reads whose filters they are, and no filters, no "Open as filters"', async () => {
    m.getBucket.mockResolvedValue(colleague());
    renderBucket();
    await screen.findAllByText('Made Up 1');
    expect(header()).toHaveTextContent('Fills itself from Rahul Verma’s filters');
    expect(header()).not.toHaveTextContent('Status: Screened');
    expect(screen.queryByRole('link', { name: 'Open as filters' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rename or recolour' })).toBeNull();
    expect(m.listCandidateAshbyJobs).not.toHaveBeenCalled();
  });

  it('paused: the reason, without the owner\'s line', async () => {
    m.getBucket.mockResolvedValue(colleague({ rows: [], total: 0, paused: true, facts_as_of: null }));
    renderBucket();
    expect(await screen.findByText('The owner no longer has access, so nobody is listed.')).toBeInTheDocument();
    expect(screen.queryByText('To change the filters, delete this bucket and save a new one.')).toBeNull();
  });

  it('a row they may not open is drawn as release 1 draws it: the name only, no link', async () => {
    m.getBucket.mockResolvedValue(colleague({ rows: [row(1, { can_open: false, score: null, status: null, recommendation: null, group: null })] }));
    renderBucket();
    expect((await screen.findAllByText('Made Up 1')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('link', { name: 'Made Up 1' })).toBeNull();
  });
});

describe('reading it again', () => {
  const visibility = (state: 'visible' | 'hidden') =>
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });

  it('every 60 s for a bucket that fills itself, not every 20 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderBucket();
    await screen.findAllByText('Made Up 1');
    expect(m.getBucket).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(m.getBucket).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_POLL_MS - 20_000);
    });
    expect(m.getBucket).toHaveBeenCalledTimes(2);
  });

  it('not while the tab is hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderBucket();
    await screen.findAllByText('Made Up 1');
    visibility('hidden');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_POLL_MS * 2);
    });
    expect(m.getBucket).toHaveBeenCalledTimes(1);
  });

  it('a picked bucket keeps its 20 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    m.getBucket.mockResolvedValue(open({ total: null, rule_params: null }, { id: PICKED, kind: 'picked', size: 2 }));
    renderBucket(PICKED);
    await screen.findAllByText('Made Up 1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(m.getBucket).toHaveBeenCalledTimes(2);
  });
});

describe('a repeat read', () => {
  const picked = (rows = [row(1), row(2)]) =>
    open({ total: null, rule_params: null, facts_as_of: null, rows }, { id: PICKED, kind: 'picked', size: rows.length });
  const later = () => act(async () => { await vi.advanceTimersByTimeAsync(20_000); });

  it('that says nothing new does not wake the bell; one with news does, and is drawn', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const bell = vi.fn();
    window.addEventListener(BUCKET_NOTIFICATIONS_STALE, bell);
    try {
      m.getBucket.mockImplementation(async () => picked());
      renderBucket(PICKED);
      await screen.findAllByText('Made Up 1');
      await waitFor(() => expect(m.getBucketThread).toHaveBeenCalledTimes(1));
      // Once for the bucket that opened and once for the chat beside it.
      await waitFor(() => expect(bell).toHaveBeenCalledTimes(2));

      await later();
      await later();
      expect(m.getBucket).toHaveBeenCalledTimes(3);
      expect(m.getBucketThread).toHaveBeenCalledTimes(3);
      expect(bell).toHaveBeenCalledTimes(2);

      m.getBucketThread.mockResolvedValue({
        messages: [{ id: 'm1', author_name: 'Made Up Colleague', mine: false, mark: null, body: 'Have a look.', created_at: '2026-12-21T10:00:00.000Z' }],
        can_post: true, matches: true,
      });
      await later();
      expect(await screen.findByText('Have a look.')).toBeInTheDocument();
      expect(bell).toHaveBeenCalledTimes(3);

      m.getBucket.mockImplementation(async () => picked([row(1), row(2), row(3)]));
      await later();
      expect((await screen.findAllByText('Made Up 3')).length).toBeGreaterThan(0);
      expect(bell).toHaveBeenCalledTimes(4);
    } finally {
      window.removeEventListener(BUCKET_NOTIFICATIONS_STALE, bell);
    }
  });

  it('that brings only a new "Checked" time draws it and does not wake the bell', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const bell = vi.fn();
    window.addEventListener(BUCKET_NOTIFICATIONS_STALE, bell);
    try {
      let minute = 35;
      m.getBucket.mockImplementation(async () => open({ facts_as_of: `2026-12-22T08:${minute}:00.000Z` }));
      renderBucket();
      await screen.findAllByText('Made Up 1');
      await waitFor(() => expect(bell).toHaveBeenCalledTimes(2));
      const first = header().textContent;

      minute = 36;
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_POLL_MS); });
      await waitFor(() => expect(header().textContent).not.toBe(first));
      expect(m.getBucket).toHaveBeenCalledTimes(2);
      expect(bell).toHaveBeenCalledTimes(2);

      m.getBucket.mockImplementation(async () => open({ facts_as_of: '2026-12-22T08:37:00.000Z', rows: [row(1), row(2), row(3)], total: 3 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_POLL_MS); });
      await waitFor(() => expect(bell).toHaveBeenCalledTimes(3));
    } finally {
      window.removeEventListener(BUCKET_NOTIFICATIONS_STALE, bell);
    }
  });

  it('that says nothing new redraws neither the rows nor the chat', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const message = { id: 'm1', author_name: 'Made Up Colleague', mine: false, mark: null, body: 'Have a look.', created_at: '2026-12-21T10:00:00.000Z' };
    // Every read answers with new objects, as the network does.
    m.getBucket.mockImplementation(async () => picked());
    m.getBucketThread.mockImplementation(async () => ({ messages: [{ ...message }], can_post: true, matches: true }));
    const drawn = vi.fn();
    render(
      <MemoryRouter initialEntries={[`/buckets/${PICKED}`]}>
        <Routes>
          <Route path="/buckets/:id" element={<Profiler id="page" onRender={drawn}><BucketPage /></Profiler>} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('Have a look.');
    await later();
    const before = drawn.mock.calls.length;
    await later();
    await later();
    expect(m.getBucket).toHaveBeenCalledTimes(4);
    expect(m.getBucketThread).toHaveBeenCalledTimes(4);
    expect(drawn.mock.calls.length).toBe(before);
  });

  it('that says nothing new still takes a failed read off the screen', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    m.getBucket.mockImplementation(async () => picked());
    renderBucket(PICKED);
    await screen.findAllByText('Made Up 1');
    m.getBucket.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 503 }));
    await later();
    expect(screen.getByText('This bucket could not be loaded.')).toBeInTheDocument();
    await later();
    expect(screen.queryByText('This bucket could not be loaded.')).toBeNull();
    expect(screen.getAllByText('Made Up 1').length).toBeGreaterThan(0);
  });
});

describe('the chat', () => {
  it('a notification for someone no longer listed opens their chat, which says so and has no composer', async () => {
    m.getBucketThread.mockResolvedValue({
      messages: [{ id: 'm1', author_name: 'Rahul Verma', mine: false, mark: 'yes', body: 'Strong answers.', created_at: '2026-12-21T10:00:00.000Z' }],
      can_post: false,
      matches: false,
    });
    renderBucket(AUTO, `?candidate=${cid(9)}`);
    const chat = await screen.findByRole('complementary', { name: 'Chat' });
    await waitFor(() => expect(m.getBucketThread).toHaveBeenCalledWith(AUTO, cid(9)));
    expect(await within(chat).findByText('This candidate no longer matches this bucket’s filters.')).toBeInTheDocument();
    expect(within(chat).getByText('Strong answers.')).toBeInTheDocument();
    expect(within(chat).queryByRole('button', { name: 'Send' })).toBeNull();
  });

  it('from the bell, which hands over the name, the sentence names the person', async () => {
    m.getBucketThread.mockResolvedValue({ messages: [], can_post: false, matches: false });
    renderBucket(AUTO, `?candidate=${cid(9)}`, { candidateName: 'Meera Iyer' });
    const chat = await screen.findByRole('complementary', { name: 'Chat' });
    expect(await within(chat).findByText('Meera Iyer no longer matches this bucket’s filters.')).toBeInTheDocument();
  });
});

describe('the chat stays on its person (review 674 S3)', () => {
  const heading = () => (within(screen.getByRole('complementary', { name: 'Chat' })).getByRole('heading', { level: 3 }) as HTMLElement).textContent;

  it('a read that sorts someone new first never moves the chat, clears what is typed or takes the focus', async () => {
    const user = userEvent.setup();
    renderBucket();
    await screen.findAllByText('Made Up 1');
    const box = await screen.findByRole('textbox', { name: /Comment/ });
    expect(heading()).toBe('Made Up 1');
    await user.type(box, 'Strong on APIs, call her');
    // Someone who has just arrived matches and sorts first.
    m.getBucket.mockResolvedValue(open({ rows: [row(3), row(1), row(2)], total: 3 }));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await new Promise((r) => setTimeout(r, 50));
    });
    await screen.findAllByText('Made Up 3');
    expect(heading()).toBe('Made Up 1');
    const now = screen.getByRole('textbox', { name: /Comment/ }) as HTMLTextAreaElement;
    expect(now.value).toBe('Strong on APIs, call her');
    expect(document.activeElement).toBe(now);
  });

  it('the pinned person stops matching: the chat stays on them and says so', async () => {
    renderBucket();
    await screen.findAllByText('Made Up 1');
    expect(heading()).toBe('Made Up 1');
    m.getBucket.mockResolvedValue(open({ rows: [row(2)], total: 1 }));
    m.getBucketThread.mockResolvedValue({ messages: [], can_post: false, matches: false });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await new Promise((r) => setTimeout(r, 50));
    });
    const chat = screen.getByRole('complementary', { name: 'Chat' });
    expect(await within(chat).findByText('Made Up 1 no longer matches this bucket’s filters.')).toBeInTheDocument();
    expect(heading()).toBe('Made Up 1');
  });

  it('choosing someone moves the chat to them, and it stays there', async () => {
    const user = userEvent.setup();
    renderBucket();
    await screen.findAllByText('Made Up 2');
    await user.click(screen.getByRole('button', { name: 'Chat about Made Up 2' }));
    await waitFor(() => expect(heading()).toBe('Made Up 2'));
    m.getBucket.mockResolvedValue(open({ rows: [row(3), row(1), row(2)], total: 3 }));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await new Promise((r) => setTimeout(r, 50));
    });
    await screen.findAllByText('Made Up 3');
    expect(heading()).toBe('Made Up 2');
  });

  it('a picked bucket: a chat asked for someone no longer in it falls back to the first row (release 1)', async () => {
    m.getBucket.mockResolvedValue(open({ total: null, rule_params: null }, { id: PICKED, name: 'Strong on APIs', kind: 'picked', size: 2 }));
    renderBucket(PICKED, `?candidate=${cid(9)}`);
    await screen.findAllByText('Made Up 1');
    await waitFor(() => expect(heading()).toBe('Made Up 1'));
    expect(m.getBucketThread).not.toHaveBeenCalledWith(PICKED, cid(9));
  });
});

describe('a chat answered 404 (review 674 N4)', () => {
  it('while the bucket still opens: the person is not in this bucket', async () => {
    m.getBucketThread.mockRejectedValue(Object.assign(new Error('not_found'), { status: 404, code: 'not_found' }));
    renderBucket();
    const chat = await screen.findByRole('complementary', { name: 'Chat' });
    expect(await within(chat).findByRole('alert')).toHaveTextContent('This person is not in this bucket.');
    expect(screen.queryByText('This bucket could not be found')).toBeNull();
  });

  it('when the bucket itself went (deleted, or no longer shared): the page says the bucket could not be found', async () => {
    m.getBucket.mockResolvedValueOnce(open({ total: null, rule_params: null }, { id: PICKED, kind: 'picked', size: 2 }));
    m.getBucket.mockRejectedValue(Object.assign(new Error('not_found'), { status: 404, code: 'not_found' }));
    m.getBucketThread.mockRejectedValue(Object.assign(new Error('not_found'), { status: 404, code: 'not_found' }));
    renderBucket(PICKED);
    expect(await screen.findByText('This bucket could not be found')).toBeInTheDocument();
    expect(screen.queryByText('This person is not in this bucket.')).toBeNull();
  });
});

describe('a picked bucket\'s page', () => {
  it('"Move to" lists picked buckets only', async () => {
    const user = userEvent.setup();
    m.getBucket.mockResolvedValue(open({ total: null, rule_params: null }, { id: PICKED, name: 'Strong on APIs', kind: 'picked', size: 2 }));
    m.listBuckets.mockResolvedValue({
      auto: true,
      buckets: [
        card({ id: PICKED, name: 'Strong on APIs', kind: 'picked', size: 2 }),
        card({ id: OTHER, name: 'Panel picks', kind: 'picked', size: 1 }),
        card(),
      ],
    });
    renderBucket(PICKED);
    await screen.findAllByText('Made Up 1');
    await waitFor(() => expect(m.listBuckets).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'More actions for Made Up 1' }));
    expect(await screen.findByRole('menuitem', { name: 'Move to Panel picks' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Move to Fresh advance' })).toBeNull();
  });

  it('a move refused with auto_bucket (a stale list) is said in words and the list is read again', async () => {
    const user = userEvent.setup();
    m.getBucket.mockResolvedValue(open({ total: null, rule_params: null }, { id: PICKED, name: 'Strong on APIs', kind: 'picked', size: 2 }));
    m.listBuckets.mockResolvedValue({
      auto: true,
      buckets: [card({ id: PICKED, name: 'Strong on APIs', kind: 'picked', size: 2 }), card({ id: OTHER, name: 'Panel picks', kind: 'picked', size: 1 })],
    });
    m.moveBucketMembers.mockRejectedValue(Object.assign(new Error('auto_bucket'), { status: 422, code: 'auto_bucket' }));
    renderBucket(PICKED);
    await screen.findAllByText('Made Up 1');
    await waitFor(() => expect(m.listBuckets).toHaveBeenCalled());
    const reads = m.listBuckets.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'More actions for Made Up 1' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move to Panel picks' }));
    expect(await screen.findByText('This bucket fills itself from filters, so people cannot be added or removed by hand.')).toBeInTheDocument();
    await waitFor(() => expect(m.listBuckets.mock.calls.length).toBeGreaterThan(reads));
  });
});
