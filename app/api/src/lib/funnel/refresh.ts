/**
 * lib/funnel/refresh.ts — one recompute of the funnel roll-up, for the timer
 * loop and (M045 S6) for every read of the stored figures: the two summary
 * routes and Ask Hiku's funnel views.
 *
 * `FUNNEL_ROLLUP_MODE` (lib/funnel/config.ts) picks the RPC:
 *
 *   rebuild (default)  `refresh_funnel_rollup`, exactly today's call with
 *                      today's arguments; a summary read never refreshes and
 *                      `verifiedAt()` is always null, so the summary's meta is
 *                      exactly today's.
 *   diff               `refresh_funnel_rollup_diff` (0184): the same rows, but
 *                      only changed ones are written and nothing at all when
 *                      nothing changed (no heartbeat either). Because the
 *                      heartbeat then moves only on a change, this process
 *                      remembers when it last PROVED the stored figures equal
 *                      the live views (`verifiedAt`, the database's own
 *                      `checked_at`), and the summary reports the later of the
 *                      two as "last recalculated" — the figures were
 *                      recalculated then, and found unchanged.
 *
 * REFRESH ON VIEW (diff only). `ensureFresh()` runs before a summary read: when
 * this process has not attempted a pass for `freshMs` (default 60 s), it starts
 * one and waits for it at most `waitMs` (2 s). Single-flight: while a pass is in
 * flight — started by a viewer or by the timer — every caller joins it, so ten
 * simultaneous requests make ONE call. Nobody waits beyond 2 s after the PASS
 * started, and nobody waits at all while the last pass took longer than that
 * (the figures would be served stored anyway). In diff mode the RPC is aborted
 * after 30 s, so a hung call can never hold the single flight. `busy` (another machine holds the
 * advisory lock), an error, a throw or the wait running out all serve what is
 * stored; an unfinished pass keeps running and still counts when it lands. A
 * failed attempt is not retried for `freshMs` either, so a failing database is
 * asked at most once a minute per machine by viewers, and every failure is ONE
 * warn line however many requests were waiting on it.
 *
 * NEVER THROWS from `runPass` or `ensureFresh`: a summary must load whatever
 * happens to the refresh.
 */

import { createLogger } from '../logger.js';
import { supabase } from '../supabase.js';
import {
  FUNNEL_FRESH_MS_DEFAULT,
  loadFunnelRuntimeConfig,
  type FunnelRollupMode,
  type FunnelRuntimeConfig,
} from './config.js';

/** The longest a summary read waits for an on-view refresh before serving what is stored. */
export const FUNNEL_ON_VIEW_WAIT_MS = 2_000;

/** diff mode: a refresh RPC still running after this is aborted and the pass ends as an error. */
export const FUNNEL_REFRESH_ABORT_MS = 30_000;

/** The one method this module calls: structural, so tests stub it in one line. */
export interface FunnelRpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

export interface FunnelPassOutcome {
  /** ok: the RPC ran; busy: another caller held the lock, nothing done; error: failed or threw. */
  status: 'ok' | 'busy' | 'error';
  /** The RPC's `rows` (the role table's desired rows), when it answered one. */
  rows?: unknown;
  /** diff only: rows written by the pass (0 when nothing changed). */
  changed?: number;
}

export interface FunnelRefresher {
  readonly mode: FunnelRollupMode;
  /** One pass in the configured mode (joins a pass already in flight). Never throws. */
  runPass(): Promise<FunnelPassOutcome>;
  /** diff: refresh first when this process has not tried for `freshMs`; waits at most `waitMs`. */
  ensureFresh(): Promise<void>;
  /** diff: ISO time (database clock) of the last pass that proved the roll-up current; else null. */
  verifiedAt(): string | null;
}

export interface FunnelRefresherOptions {
  client: FunnelRpcClient;
  config: FunnelRuntimeConfig;
  /** Test seams. */
  now?: () => number;
  waitMs?: number;
  abortMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export function createFunnelRefresher(options: FunnelRefresherOptions): FunnelRefresher {
  const { client, config } = options;
  const mode: FunnelRollupMode = config.mode ?? 'rebuild';
  const freshMs = config.freshMs ?? FUNNEL_FRESH_MS_DEFAULT;
  const waitMs = options.waitMs ?? FUNNEL_ON_VIEW_WAIT_MS;
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => {
    const h = setTimeout(fn, ms);
    if (typeof h.unref === 'function') h.unref();
    return h;
  });
  const clearTimer = options.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  // The same logger name the timer loop always used, so a rebuild-mode warn
  // line is byte-for-byte today's.
  const logger = createLogger('funnel-runtime');

  let inflight: Promise<FunnelPassOutcome> | null = null;
  let inflightStartedAt = 0;
  let lastAttemptAt: number | null = null;
  let lastVerifiedAt: string | null = null;
  /** How long the last pass that ended took (ms); null before the first. */
  let lastPassMs: number | null = null;
  const abortMs = options.abortMs ?? FUNNEL_REFRESH_ABORT_MS;

  const rpcName = mode === 'diff' ? 'refresh_funnel_rollup_diff' : 'refresh_funnel_rollup';
  // The event-name union is closed; the detail travels in error_category, as before.
  const errorCategory = mode === 'diff' ? 'funnel_rollup_diff_error' : 'funnel_rollup_refresh_error';
  const throwCategory = mode === 'diff' ? 'funnel_rollup_diff_throw' : 'funnel_rollup_refresh_throw';

  /**
   * The RPC call. diff: bounded by `abortMs` (30 s) — the request is aborted
   * where the client supports it, and the pass ends as an error either way, so
   * `inflight` always clears. rebuild: the unbounded call exactly as before.
   */
  async function callRpc(): Promise<{ data: unknown; error: unknown }> {
    const call = client.rpc(rpcName, { p_window_days: config.windowDays });
    if (mode !== 'diff') return await call;
    const controller = new AbortController();
    let handle: unknown;
    const aborted = new Promise<never>((_, reject) => {
      handle = setTimer(() => {
        controller.abort();
        reject(new Error('funnel_rollup_diff_timeout'));
      }, abortMs);
    });
    const withSignal = call as unknown as { abortSignal?: (s: AbortSignal) => PromiseLike<{ data: unknown; error: unknown }> };
    const bounded = typeof withSignal.abortSignal === 'function' ? withSignal.abortSignal(controller.signal) : call;
    try {
      return await Promise.race([bounded, aborted]);
    } finally {
      clearTimer(handle);
    }
  }

  async function onePass(): Promise<FunnelPassOutcome> {
    try {
      const { data, error } = await callRpc();
      if (error) {
        // Sanitized: the error text can carry provider/DB detail.
        logger.warn('unknown_event', { error_category: errorCategory });
        return { status: 'error' };
      }
      const row = (data ?? {}) as { status?: unknown; rows?: unknown; changed?: unknown; checked_at?: unknown };
      if (row.status !== 'ok') return { status: row.status === 'busy' ? 'busy' : 'error' };
      if (mode === 'diff') {
        // Only a pass that completed proves the stored figures current. The
        // database's clock, so it compares honestly with the heartbeat it wrote.
        if (typeof row.checked_at === 'string' && Number.isFinite(Date.parse(row.checked_at))) {
          lastVerifiedAt = row.checked_at;
        } else {
          lastVerifiedAt = new Date(now()).toISOString();
        }
      }
      return {
        status: 'ok',
        rows: row.rows,
        ...(typeof row.changed === 'number' ? { changed: row.changed } : {}),
      };
    } catch (e) {
      const timedOut = e instanceof Error && e.message === 'funnel_rollup_diff_timeout';
      logger.warn('unknown_event', { error_category: timedOut ? 'funnel_rollup_diff_timeout' : throwCategory });
      return { status: 'error' };
    }
  }

  function runPass(): Promise<FunnelPassOutcome> {
    if (inflight) return inflight;
    const startedAt = now();
    lastAttemptAt = startedAt;
    inflightStartedAt = startedAt;
    const p = onePass().finally(() => {
      lastPassMs = Math.max(0, now() - startedAt);
      if (inflight === p) inflight = null;
    });
    inflight = p;
    return p;
  }

  /**
   * Wait for `p` at most until `waitMs` after the PASS started (not after this
   * request arrived), so joining a pass that has run 1.9 s waits 0.1 s. When
   * the last pass took longer than the whole budget, do not wait at all: the
   * figures would be served stored anyway, and a viewer must not pay 2 s for
   * nothing. The pass carries on and counts when it lands.
   */
  async function waitWithinBudget(p: Promise<unknown>): Promise<void> {
    if (lastPassMs !== null && lastPassMs > waitMs) return;
    const remaining = waitMs - Math.max(0, now() - inflightStartedAt);
    if (remaining <= 0) return;
    let handle: unknown;
    const timeout = new Promise<void>((resolve) => {
      handle = setTimer(resolve, remaining);
    });
    try {
      await Promise.race([p.then(() => undefined, () => undefined), timeout]);
    } finally {
      clearTimer(handle);
    }
  }

  async function ensureFresh(): Promise<void> {
    if (mode !== 'diff' || !config.enabled) return;
    if (inflight) {
      await waitWithinBudget(inflight);
      return;
    }
    if (lastAttemptAt !== null && now() - lastAttemptAt < freshMs) return;
    await waitWithinBudget(runPass());
  }

  return {
    mode,
    runPass,
    ensureFresh,
    verifiedAt: () => (mode === 'diff' ? lastVerifiedAt : null),
  };
}

let shared: FunnelRefresher | null = null;

/**
 * The process's one refresher, shared by the timer loop (lib/funnel/runtime.ts)
 * and the summary route, so their passes are single-flight together and a pass
 * either makes counts as this process's last check. Built on first use from
 * the process env.
 */
export function getFunnelRefresher(): FunnelRefresher {
  if (!shared) {
    shared = createFunnelRefresher({
      client: supabase as unknown as FunnelRpcClient,
      config: loadFunnelRuntimeConfig(),
    });
  }
  return shared;
}

/** Tests only: forget the shared refresher so the next use reads the env again. */
export function resetFunnelRefresherForTests(): void {
  shared = null;
}
