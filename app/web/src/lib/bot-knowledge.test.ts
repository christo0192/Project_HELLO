/**
 * Bot knowledge (M057): the shell's and the route gate's overview read. Admins only for the sidebar; an
 * interviewer asks once when visiting the page and a 403 means no access; viewers and the shared viewer
 * never ask. One read per 60 seconds per person; any error means hidden. Plus the page's sums.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getBotKnowledgeOverview = vi.hoisted(() => vi.fn());
vi.mock('../api', () => ({ api: { getBotKnowledgeOverview: (...a: unknown[]) => getBotKnowledgeOverview(...a) } }));

let mockAuth: { user: { id: string } | null; principal?: 'staff' | 'shared_viewer' | null } = { user: { id: 'u1' } };
vi.mock('./auth', () => ({ useAuth: () => mockAuth }));

import {
  ARMED_CACHE_MS,
  meterLevel,
  projectPool,
  readBotKnowledgeOverview,
  resetBotKnowledgeArmedCache,
  useBotKnowledgeAccess,
  useBotKnowledgeArmed,
  wordDiff,
} from './bot-knowledge';
import type { KnowledgeItem } from './bot-knowledge-types';

const armed = { armed: true, deployed: true, role: 'admin' };

beforeEach(() => {
  resetBotKnowledgeArmedCache();
  getBotKnowledgeOverview.mockReset();
  getBotKnowledgeOverview.mockResolvedValue(armed);
  mockAuth = { user: { id: 'u1' } };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useBotKnowledgeArmed / useBotKnowledgeAccess', () => {
  it('useBotKnowledgeArmed makes no request for an interviewer, a viewer or a shared viewer', async () => {
    for (const role of ['interviewer', 'viewer', null] as const) {
      const { result } = renderHook(() => useBotKnowledgeArmed(role));
      expect(result.current).toBe(false);
    }
    mockAuth = { user: { id: 'u2' }, principal: 'shared_viewer' };
    const shared = renderHook(() => useBotKnowledgeArmed('admin'));
    expect(shared.result.current).toBe(false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(getBotKnowledgeOverview).not.toHaveBeenCalled();
  });

  it('shows for an admin only once the answer is in (nothing flashes in)', async () => {
    const { result } = renderHook(() => useBotKnowledgeArmed('admin'));
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toBe(true));
  });

  it('useBotKnowledgeAccess asks once for an interviewer and treats 403 as no access', async () => {
    getBotKnowledgeOverview.mockRejectedValue(Object.assign(new Error('admin_only'), { status: 403 }));
    const { result } = renderHook(() => useBotKnowledgeAccess('interviewer'));
    await waitFor(() => expect(result.current).toBe(false));
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(1);

    resetBotKnowledgeArmedCache();
    getBotKnowledgeOverview.mockResolvedValue({ ...armed, role: 'interviewer' });
    const second = renderHook(() => useBotKnowledgeAccess('interviewer'));
    await waitFor(() => expect(second.result.current).toBe(true));

    const viewer = renderHook(() => useBotKnowledgeAccess('viewer'));
    expect(viewer.result.current).toBe(false);
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(2);
  });

  it('caches for 60 seconds', async () => {
    const t0 = 1_000_000;
    await readBotKnowledgeOverview('u1', { now: t0 });
    await readBotKnowledgeOverview('u1', { now: t0 + ARMED_CACHE_MS - 1 });
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(1);
    await readBotKnowledgeOverview('u1', { now: t0 + ARMED_CACHE_MS });
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(2);
    // Another person signs in: their own read.
    await readBotKnowledgeOverview('u9', { now: t0 + ARMED_CACHE_MS + 1 });
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(3);
    // `fresh` always asks.
    await readBotKnowledgeOverview('u9', { now: t0 + ARMED_CACHE_MS + 2, fresh: true });
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(4);

    const a = renderHook(() => useBotKnowledgeArmed('admin'));
    await waitFor(() => expect(a.result.current).toBe(true));
    const b = renderHook(() => useBotKnowledgeArmed('admin'));
    await waitFor(() => expect(b.result.current).toBe(true));
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(5);
  });

  it('any error means hidden', async () => {
    getBotKnowledgeOverview.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));
    const one = renderHook(() => useBotKnowledgeArmed('admin'));
    await waitFor(() => expect(one.result.current).toBe(false));
    resetBotKnowledgeArmedCache();
    getBotKnowledgeOverview.mockResolvedValue({ armed: false });
    const two = renderHook(() => useBotKnowledgeArmed('admin'));
    await waitFor(() => expect(two.result.current).toBe(false));
    resetBotKnowledgeArmedCache();
    getBotKnowledgeOverview.mockResolvedValue('not an overview');
    const three = renderHook(() => useBotKnowledgeArmed('admin'));
    await waitFor(() => expect(three.result.current).toBe(false));
    resetBotKnowledgeArmedCache();
    getBotKnowledgeOverview.mockImplementation(() => {
      throw new TypeError('api.getBotKnowledgeOverview is not a function');
    });
    const four = renderHook(() => useBotKnowledgeArmed('admin'));
    await waitFor(() => expect(four.result.current).toBe(false));
  });
});

describe('the route gate and the cache (M4)', () => {
  it('the gate sends a person away only on a refusal or armed false; any other failure lets the page say so', async () => {
    const fail = (status: number | null) => () =>
      Promise.reject(status === null ? new TypeError('Failed to fetch') : Object.assign(new Error('refused'), { status }));
    const answers: Array<[() => Promise<unknown>, boolean]> = [
      [fail(403), false],
      [fail(401), false],
      [() => Promise.resolve({ armed: false }), false],
      [fail(500), true],
      [fail(503), true],
      [fail(429), true],
      [fail(null), true],
      [() => Promise.resolve('not an overview'), true],
    ];
    for (const [answer, expected] of answers) {
      resetBotKnowledgeArmedCache();
      getBotKnowledgeOverview.mockImplementationOnce(answer);
      const { result, unmount } = renderHook(() => useBotKnowledgeAccess('admin'));
      await waitFor(() => expect(result.current).toBe(expected));
      unmount();
    }
  });

  it('a failed answer is never cached: the next caller asks again', async () => {
    getBotKnowledgeOverview.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }));
    const first = await readBotKnowledgeOverview('u1', { now: 1_000 });
    expect(first.kind).toBe('error');
    const second = await readBotKnowledgeOverview('u1', { now: 1_001 });
    expect(second.kind).toBe('ok');
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(2);
    // And the good answer is kept.
    await readBotKnowledgeOverview('u1', { now: 1_002 });
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(2);
  });

  it('a fresh re-read after a write that fails leaves the good cached answer in place', async () => {
    const good = await readBotKnowledgeOverview('u1', { now: 5_000 });
    expect(good).toEqual({ kind: 'ok', overview: armed });
    getBotKnowledgeOverview.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 503 }));
    const fresh = await readBotKnowledgeOverview('u1', { now: 6_000, fresh: true });
    expect(fresh.kind).toBe('error');
    // The sidebar's next read (within 60 s) still has the good answer, with no new request.
    const after = await readBotKnowledgeOverview('u1', { now: 7_000 });
    expect(after).toEqual({ kind: 'ok', overview: armed });
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(2);
    // A fresh read that works replaces it.
    getBotKnowledgeOverview.mockResolvedValueOnce({ ...armed, role: 'interviewer' });
    await readBotKnowledgeOverview('u1', { now: 8_000, fresh: true });
    expect(await readBotKnowledgeOverview('u1', { now: 9_000 })).toEqual({ kind: 'ok', overview: { ...armed, role: 'interviewer' } });
    expect(getBotKnowledgeOverview).toHaveBeenCalledTimes(3);
  });
});

describe('the page sums', () => {
  it('meter levels: amber from 80 percent, red at the cap', () => {
    expect(meterLevel(31, 1000, 40, 8000)).toBe('ok');
    expect(meterLevel(32, 1000, 40, 8000)).toBe('warn');
    expect(meterLevel(1, 6400, 40, 8000)).toBe('warn');
    expect(meterLevel(40, 0, 40, 8000)).toBe('full');
    expect(meterLevel(0, 8001, 40, 8000)).toBe('full');
  });

  it('projects a one-job item into its pool and an all-jobs item into the fullest pool; pay is not counted', () => {
    const pools = [
      { bot: 'christy' as const, job_mapping_id: 'j1', items: 10, chars: 2000 },
      { bot: 'christy' as const, job_mapping_id: 'j2', items: 30, chars: 7000 },
      { bot: 'christy' as const, job_mapping_id: null, items: 2, chars: 300 },
    ];
    expect(projectPool(pools, { bot: 'christy', job_mapping_id: 'j1', heading: 'timings', question: null, body: 'x'.repeat(100) }, null, 40, 8000)).toEqual({
      bot: 'christy',
      job_mapping_id: 'j1',
      items: 11,
      chars: 2100,
    });
    expect(projectPool(pools, { bot: 'christy', job_mapping_id: null, heading: 'timings', question: 'q?', body: 'abc' }, null, 40, 8000)).toEqual({
      bot: 'christy',
      job_mapping_id: 'j2',
      items: 31,
      chars: 7005,
    });
    expect(projectPool(pools, { bot: 'christy', job_mapping_id: 'j1', heading: 'pay', question: null, body: 'Pay' }, null, 40, 8000)).toBeNull();
    // A live item already counted leaves before its new text joins.
    const live = {
      status: 'live',
      live: { bot: 'christy', job_mapping_id: 'j1', heading: 'timings', kind: 'note', question: null, body: 'y'.repeat(50), at: '', by_name: null },
    } as unknown as KnowledgeItem;
    expect(projectPool(pools, { bot: 'christy', job_mapping_id: 'j1', heading: 'timings', question: null, body: 'x'.repeat(80) }, live, 40, 8000)).toMatchObject({
      items: 10,
      chars: 2030,
    });
  });

  it('word diff marks removed and added words', () => {
    expect(wordDiff('The call takes 10 minutes', 'The call takes about 15 minutes')).toEqual([
      { kind: 'same', text: 'The call takes' },
      { kind: 'removed', text: '10' },
      { kind: 'added', text: 'about 15' },
      { kind: 'same', text: 'minutes' },
    ]);
  });
});
