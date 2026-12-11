/**
 * lib/funnel/refresh.ts — the mode switch and the refresh on view (M045 S6).
 *
 * The default (`rebuild`, or the switch unset or unrecognised) must be today's
 * behaviour exactly: the same RPC with the same arguments, and a summary read
 * that never refreshes. `diff` refreshes before a read when this process has
 * not tried for `freshMs`, single-flight, and never lets a refresh problem
 * reach the read.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createFunnelRefresher,
  FUNNEL_ON_VIEW_WAIT_MS,
  FUNNEL_REFRESH_ABORT_MS,
  type FunnelRpcClient,
} from '../refresh.js';
import {
  funnelRollupModeFrom,
  funnelFreshMsFrom,
  loadFunnelRuntimeConfig,
  FUNNEL_FRESH_MS_DEFAULT,
  type FunnelRuntimeConfig,
} from '../config.js';

const warn = vi.fn();
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: (...a: unknown[]) => warn(...a), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const BASE: FunnelRuntimeConfig = { enabled: true, refreshIntervalMs: 900_000, windowDays: 30 };
const DIFF: FunnelRuntimeConfig = { ...BASE, mode: 'diff', freshMs: 60_000 };
const OK_DIFF = { status: 'ok', rows: 3, changed: 0, checked_at: '2026-12-11T10:00:05.000Z' };

/** A deferred RPC: each call waits until the test releases it. */
function deferredClient() {
  const pending: Array<(v: { data: unknown; error: unknown }) => void> = [];
  const rpc = vi.fn(
    () => new Promise<{ data: unknown; error: unknown }>((resolve) => pending.push(resolve)),
  );
  return { client: { rpc } as FunnelRpcClient, rpc, release: (v: { data: unknown; error: unknown }) => pending.shift()!(v) };
}

function clientReturning(result: { data?: unknown; error?: unknown }) {
  const rpc = vi.fn().mockResolvedValue({ data: result.data ?? null, error: result.error ?? null });
  return { client: { rpc } as FunnelRpcClient, rpc };
}

/** Let every queued promise callback run. */
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => warn.mockReset());

describe('FUNNEL_ROLLUP_MODE parsing', () => {
  it('is rebuild unless it says diff', () => {
    expect(funnelRollupModeFrom(undefined)).toBe('rebuild');
    expect(funnelRollupModeFrom('')).toBe('rebuild');
    expect(funnelRollupModeFrom('rebuild')).toBe('rebuild');
    expect(funnelRollupModeFrom('on_view')).toBe('rebuild');
    expect(funnelRollupModeFrom('true')).toBe('rebuild');
    expect(funnelRollupModeFrom('diff')).toBe('diff');
    expect(funnelRollupModeFrom(' DIFF ')).toBe('diff');
  });

  it('FUNNEL_FRESH_MS is 60 s unless an integer inside 10 s to 15 min', () => {
    expect(funnelFreshMsFrom(undefined)).toBe(FUNNEL_FRESH_MS_DEFAULT);
    expect(FUNNEL_FRESH_MS_DEFAULT).toBe(60_000);
    expect(funnelFreshMsFrom('30000')).toBe(30_000);
    expect(funnelFreshMsFrom('9999')).toBe(60_000);
    expect(funnelFreshMsFrom('900001')).toBe(60_000);
    expect(funnelFreshMsFrom('1.5e4')).toBe(15_000);
    expect(funnelFreshMsFrom('abc')).toBe(60_000);
    expect(funnelFreshMsFrom('30000.5')).toBe(60_000);
  });

  describe('from the process env', () => {
    const saved = { mode: process.env.FUNNEL_ROLLUP_MODE, fresh: process.env.FUNNEL_FRESH_MS };
    afterEach(() => {
      if (saved.mode === undefined) delete process.env.FUNNEL_ROLLUP_MODE;
      else process.env.FUNNEL_ROLLUP_MODE = saved.mode;
      if (saved.fresh === undefined) delete process.env.FUNNEL_FRESH_MS;
      else process.env.FUNNEL_FRESH_MS = saved.fresh;
    });

    it('defaults to rebuild and 60 s when unset', () => {
      delete process.env.FUNNEL_ROLLUP_MODE;
      delete process.env.FUNNEL_FRESH_MS;
      expect(loadFunnelRuntimeConfig()).toMatchObject({ mode: 'rebuild', freshMs: 60_000 });
    });

    it('reads diff and a freshness bound', () => {
      process.env.FUNNEL_ROLLUP_MODE = 'diff';
      process.env.FUNNEL_FRESH_MS = '45000';
      expect(loadFunnelRuntimeConfig()).toMatchObject({ mode: 'diff', freshMs: 45_000 });
    });
  });
});

describe('rebuild (the default): today exactly', () => {
  it('a pass is the one call the loop always made, with the same argument', async () => {
    const { client, rpc } = clientReturning({ data: { status: 'ok', rows: 4 } });
    const r = createFunnelRefresher({ client, config: { ...BASE, windowDays: 14 } });
    expect(r.mode).toBe('rebuild');
    await expect(r.runPass()).resolves.toEqual({ status: 'ok', rows: 4 });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('refresh_funnel_rollup', { p_window_days: 14 });
  });

  it('an explicit rebuild is the same', async () => {
    const { client, rpc } = clientReturning({ data: { status: 'ok', rows: 1 } });
    await createFunnelRefresher({ client, config: { ...BASE, mode: 'rebuild' } }).runPass();
    expect(rpc).toHaveBeenCalledWith('refresh_funnel_rollup', { p_window_days: 30 });
  });

  it('a summary read never refreshes and reports no verification', async () => {
    const { client, rpc } = clientReturning({ data: { status: 'ok', rows: 4 } });
    const r = createFunnelRefresher({ client, config: BASE });
    await r.ensureFresh();
    await r.ensureFresh();
    expect(rpc).not.toHaveBeenCalled();
    await r.runPass();
    expect(r.verifiedAt()).toBeNull();
  });

  it('keeps today\'s warn lines', async () => {
    const failing = clientReturning({ error: { message: 'boom' } });
    await expect(createFunnelRefresher({ client: failing.client, config: BASE }).runPass())
      .resolves.toEqual({ status: 'error' });
    expect(warn).toHaveBeenLastCalledWith('unknown_event', { error_category: 'funnel_rollup_refresh_error' });

    const rpc = vi.fn().mockRejectedValue(new Error('network'));
    await expect(createFunnelRefresher({ client: { rpc }, config: BASE }).runPass())
      .resolves.toEqual({ status: 'error' });
    expect(warn).toHaveBeenLastCalledWith('unknown_event', { error_category: 'funnel_rollup_refresh_throw' });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('busy is no work and no warn', async () => {
    const { client } = clientReturning({ data: { status: 'busy' } });
    await expect(createFunnelRefresher({ client, config: BASE }).runPass()).resolves.toEqual({ status: 'busy' });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('diff: the timer pass', () => {
  it('calls refresh_funnel_rollup_diff with the window and records the database\'s checked_at', async () => {
    const { client, rpc } = clientReturning({ data: { ...OK_DIFF, changed: 2 } });
    const r = createFunnelRefresher({ client, config: { ...DIFF, windowDays: 21 } });
    await expect(r.runPass()).resolves.toEqual({ status: 'ok', rows: 3, changed: 2 });
    expect(rpc).toHaveBeenCalledWith('refresh_funnel_rollup_diff', { p_window_days: 21 });
    expect(r.verifiedAt()).toBe(OK_DIFF.checked_at);
  });

  it('busy and errors do not count as verified', async () => {
    const busy = createFunnelRefresher({ client: clientReturning({ data: { status: 'busy' } }).client, config: DIFF });
    await busy.runPass();
    expect(busy.verifiedAt()).toBeNull();
    const err = createFunnelRefresher({ client: clientReturning({ error: { message: 'x' } }).client, config: DIFF });
    await err.runPass();
    expect(err.verifiedAt()).toBeNull();
    expect(warn).toHaveBeenLastCalledWith('unknown_event', { error_category: 'funnel_rollup_diff_error' });
  });
});

describe('diff: refresh on view', () => {
  let clock = 0;
  const now = () => clock;
  beforeEach(() => {
    clock = Date.parse('2026-12-11T10:00:00Z');
  });

  it('older than freshMs: ten concurrent reads make ONE refresh and all wait for it', async () => {
    const d = deferredClient();
    const r = createFunnelRefresher({ client: d.client, config: DIFF, now });
    let done = 0;
    const reads = Array.from({ length: 10 }, () => r.ensureFresh().then(() => { done += 1; }));
    await flush();
    expect(d.rpc).toHaveBeenCalledTimes(1);
    expect(done).toBe(0);
    d.release({ data: OK_DIFF, error: null });
    await Promise.all(reads);
    expect(done).toBe(10);
    expect(d.rpc).toHaveBeenCalledTimes(1);
    expect(r.verifiedAt()).toBe(OK_DIFF.checked_at);
  });

  it('fresher than freshMs: no refresh', async () => {
    const { client, rpc } = clientReturning({ data: OK_DIFF });
    const r = createFunnelRefresher({ client, config: DIFF, now });
    await r.ensureFresh();
    expect(rpc).toHaveBeenCalledTimes(1);
    clock += 59_999;
    await r.ensureFresh();
    expect(rpc).toHaveBeenCalledTimes(1);
    clock += 1;
    await r.ensureFresh();
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('a timer pass counts as the check: a read right after it does not refresh again', async () => {
    const { client, rpc } = clientReturning({ data: OK_DIFF });
    const r = createFunnelRefresher({ client, config: DIFF, now });
    await r.runPass();
    clock += 30_000;
    await r.ensureFresh();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('a read while the timer pass is in flight joins it instead of starting another', async () => {
    const d = deferredClient();
    const r = createFunnelRefresher({ client: d.client, config: DIFF, now });
    const timer = r.runPass();
    const read = r.ensureFresh();
    await flush();
    expect(d.rpc).toHaveBeenCalledTimes(1);
    d.release({ data: OK_DIFF, error: null });
    await Promise.all([timer, read]);
    expect(d.rpc).toHaveBeenCalledTimes(1);
  });

  it('lock busy: serves what is stored, not verified, and does not retry within freshMs', async () => {
    const { client, rpc } = clientReturning({ data: { status: 'busy' } });
    const r = createFunnelRefresher({ client, config: DIFF, now });
    await expect(r.ensureFresh()).resolves.toBeUndefined();
    expect(r.verifiedAt()).toBeNull();
    clock += 10_000;
    await r.ensureFresh();
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a refresh error serves stale, logs ONCE for ten waiting reads, and is not retried within freshMs', async () => {
    const d = deferredClient();
    const r = createFunnelRefresher({ client: d.client, config: DIFF, now });
    const reads = Array.from({ length: 10 }, () => r.ensureFresh());
    await flush();
    d.release({ data: null, error: { message: 'permission denied' } });
    await expect(Promise.all(reads)).resolves.toHaveLength(10);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('unknown_event', { error_category: 'funnel_rollup_diff_error' });
    // Nothing of the database's message reaches the log line.
    expect(JSON.stringify(warn.mock.calls)).not.toContain('permission denied');
    clock += 30_000;
    await r.ensureFresh();
    expect(d.rpc).toHaveBeenCalledTimes(1);
    expect(r.verifiedAt()).toBeNull();
  });

  it('a throwing client serves stale and logs once', async () => {
    const rpc = vi.fn().mockRejectedValue(new Error('socket hang up'));
    const r = createFunnelRefresher({ client: { rpc }, config: DIFF, now });
    await expect(Promise.all([r.ensureFresh(), r.ensureFresh(), r.ensureFresh()])).resolves.toHaveLength(3);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('unknown_event', { error_category: 'funnel_rollup_diff_throw' });
  });

  it('waits at most waitMs, then serves what is stored; the pass still counts when it lands', async () => {
    const d = deferredClient();
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const r = createFunnelRefresher({
      client: d.client,
      config: DIFF,
      now,
      setTimer: (fn, ms) => {
        const t = { fn, ms };
        timers.push(t);
        return t;
      },
      clearTimer: () => {},
    });
    let served = false;
    const read = r.ensureFresh().then(() => { served = true; });
    await flush();
    const wait = timers.find((t) => t.ms === FUNNEL_ON_VIEW_WAIT_MS)!;
    expect(wait).toBeDefined();
    expect(FUNNEL_ON_VIEW_WAIT_MS).toBe(2_000);
    expect(served).toBe(false);
    wait.fn(); // the 2 s run out
    await read;
    expect(served).toBe(true);
    expect(r.verifiedAt()).toBeNull();
    d.release({ data: OK_DIFF, error: null });
    await flush();
    expect(r.verifiedAt()).toBe(OK_DIFF.checked_at);
  });

  it('does nothing when the funnel runtime gate is closed', async () => {
    const { client, rpc } = clientReturning({ data: OK_DIFF });
    await createFunnelRefresher({ client, config: { ...DIFF, enabled: false }, now }).ensureFresh();
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('diff: a viewer never pays the wait budget for nothing', () => {
  let clock = 0;
  const now = () => clock;
  type T = { fn: () => void; ms: number; cleared?: boolean };
  let timers: T[];
  const seams = () => ({
    now,
    setTimer: (fn: () => void, ms: number) => {
      const t: T = { fn, ms };
      timers.push(t);
      return t;
    },
    clearTimer: (h: unknown) => {
      if (h) (h as T).cleared = true;
    },
  });
  const waits = () => timers.filter((t) => t.ms !== FUNNEL_REFRESH_ABORT_MS);
  beforeEach(() => {
    clock = Date.parse('2026-12-11T10:00:00Z');
    timers = [];
  });

  it('after a pass slower than the budget, the next read starts a pass but does not wait for it', async () => {
    const d = deferredClient();
    const r = createFunnelRefresher({ client: d.client, config: DIFF, ...seams() });
    const first = r.ensureFresh();
    await flush();
    clock += 5_000; // this pass took 5 s
    d.release({ data: OK_DIFF, error: null });
    await first;

    clock += 60_000;
    timers = [];
    let served = false;
    const read = r.ensureFresh().then(() => { served = true; });
    await flush();
    expect(d.rpc).toHaveBeenCalledTimes(2); // the pass still runs
    expect(served).toBe(true);              // ...but nobody waits for it
    expect(waits()).toHaveLength(0);
    await read;
    d.release({ data: OK_DIFF, error: null });
    await flush();
  });

  it('joining a pass that started 1.5 s ago waits at most the 0.5 s left', async () => {
    const d = deferredClient();
    const r = createFunnelRefresher({ client: d.client, config: DIFF, ...seams() });
    const timerPass = r.runPass();
    clock += 1_500;
    const read = r.ensureFresh();
    await flush();
    expect(d.rpc).toHaveBeenCalledTimes(1);
    expect(waits().map((t) => t.ms)).toEqual([500]);
    d.release({ data: OK_DIFF, error: null });
    await Promise.all([timerPass, read]);
  });

  it('joining a pass that has already run the whole budget does not wait', async () => {
    const d = deferredClient();
    const r = createFunnelRefresher({ client: d.client, config: DIFF, ...seams() });
    const timerPass = r.runPass();
    clock += 2_500;
    let served = false;
    void r.ensureFresh().then(() => { served = true; });
    await flush();
    expect(served).toBe(true);
    expect(waits()).toHaveLength(0);
    d.release({ data: OK_DIFF, error: null });
    await timerPass;
  });

  it('aborts the diff RPC after 30 s: the pass ends as an error, one warn line, and the flight clears', async () => {
    let signal: AbortSignal | undefined;
    const pending = new Promise<{ data: unknown; error: unknown }>(() => {});
    const rpc = vi.fn(() => ({
      then: pending.then.bind(pending),
      abortSignal: (s: AbortSignal) => {
        signal = s;
        return pending;
      },
    }));
    const r = createFunnelRefresher({ client: { rpc } as unknown as FunnelRpcClient, config: DIFF, ...seams() });
    const pass = r.runPass();
    await flush();
    const abort = timers.find((t) => t.ms === FUNNEL_REFRESH_ABORT_MS)!;
    expect(FUNNEL_REFRESH_ABORT_MS).toBe(30_000);
    expect(abort).toBeDefined();
    expect(signal?.aborted).toBe(false);
    abort.fn();
    await expect(pass).resolves.toEqual({ status: 'error' });
    expect(signal?.aborted).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('unknown_event', { error_category: 'funnel_rollup_diff_timeout' });
    expect(r.verifiedAt()).toBeNull();
    // The single flight is free again: the next pass makes a new call.
    void r.runPass();
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('a pass that ends in time clears its abort timer', async () => {
    const { client } = clientReturning({ data: OK_DIFF });
    const r = createFunnelRefresher({ client, config: DIFF, ...seams() });
    await r.runPass();
    const abort = timers.find((t) => t.ms === FUNNEL_REFRESH_ABORT_MS)!;
    expect(abort.cleared).toBe(true);
  });

  it('rebuild (the default) arms no abort timer: the call is unbounded exactly as before', async () => {
    const { client } = clientReturning({ data: { status: 'ok', rows: 1 } });
    const r = createFunnelRefresher({ client, config: BASE, ...seams() });
    await r.runPass();
    expect(timers).toHaveLength(0);
  });
});
