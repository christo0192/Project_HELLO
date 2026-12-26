/**
 * lib/funnel/runtime.ts — the composition root for funnel-rollup refresh.
 *
 * A FIFTH independent runtime alongside Ashby / recording / phone / worker-
 * orchestration, built and started the same way in `index.ts`: its own gate,
 * its own try/catch, so it can neither prevent nor be prevented by the others
 * or the HTTP server. It owns ONE loop.
 *
 *   funnel-rollup-refresh  recomputes screening_v2.funnel_stage_daily via the
 *                          advisory-locked SECURITY DEFINER RPC
 *                          `refresh_funnel_rollup`. The RPC is idempotent and
 *                          bounded (a trailing window), and returns
 *                          status='busy' with no work done when another
 *                          replica already holds the advisory lock —
 *                          `auto_start_machines` means the replica count is not
 *                          ours to assume, and the DB lock, not this process,
 *                          is the coordination point.
 *
 * M045 S6: `FUNNEL_ROLLUP_MODE=diff` makes the same loop call
 * `refresh_funnel_rollup_diff` (0184), which writes only changed rows and
 * nothing when nothing changed; the default `rebuild` is today's call exactly.
 * In that mode every reader also refreshes on view, so the interval is not what
 * keeps the figures fresh.
 *
 * With the shipped default `FUNNEL_OBSERVABILITY_ENABLED=false` nothing is
 * constructed: no scheduler, no timer, no DB call. The rollup is purely
 * DERIVED from the operational tables, so leaving it stale while disabled
 * costs nothing but freshness — there is no backlog to accumulate.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { createLoopScheduler, type LoopSchedulerHandle } from '../scheduler.js';
import { supabase } from '../supabase.js';
import { loadFunnelRuntimeConfig, type FunnelRuntimeConfig } from './config.js';
import { createFunnelRefresher, getFunnelRefresher, type FunnelRpcClient } from './refresh.js';

export interface FunnelRuntimeOptions {
  client?: SupabaseClient;
  config?: FunnelRuntimeConfig;
  /** Test seams for the scheduler's timers/jitter/clock. */
  scheduler?: {
    setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
    clearTimer?: (handle: unknown) => void;
    random?: () => number;
    now?: () => number;
  };
}

export interface FunnelRuntimeHandle {
  scheduler: LoopSchedulerHandle;
  loopIntervalsMs: Record<string, number>;
  /** Drive one refresh pass (tests; never used in production). */
  tickOnce(): Promise<boolean>;
  stop(): Promise<void>;
}

/**
 * Build the runtime, or return null when the gate is closed.
 */
export function createFunnelRuntime(
  options: FunnelRuntimeOptions = {},
): FunnelRuntimeHandle | null {
  const config = options.config ?? loadFunnelRuntimeConfig();
  if (!config.enabled) return null;

  // M045 S6: the pass itself lives in lib/funnel/refresh.ts so the summary
  // route's refresh-on-view (diff mode) shares it single-flight. In production
  // (no injected client or config) this is the process's shared refresher; a
  // test that injects either gets its own. In the default `rebuild` mode the
  // pass is exactly the call, arguments and warn lines this loop always made.
  const refresher = options.client || options.config
    ? createFunnelRefresher({
        client: (options.client ?? (supabase as unknown as SupabaseClient)) as unknown as FunnelRpcClient,
        config,
      })
    : getFunnelRefresher();

  // One bounded, never-throwing pass. rebuild: true only when the RPC actually
  // recomputed (status='ok' with rows), as before. diff: true only when a row
  // changed. 'busy' (another replica held the lock), an unchanged diff and any
  // error resolve to false so the loop backs off rather than treating a no-op
  // or a transient outage as useful work.
  const tick = async (): Promise<boolean> => {
    const outcome = await refresher.runPass();
    if (outcome.status !== 'ok') return false;
    if (refresher.mode === 'diff') return (outcome.changed ?? 0) > 0;
    return typeof outcome.rows === 'number' && outcome.rows > 0;
  };

  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'funnel',
    loops: [
      {
        name: 'funnel-rollup-refresh',
        // The configured interval is the real one under SCHEDULER_INTERVAL_MODE=honor.
        // Whoever looks at the figures brings them up to date first (`ensureFresh()`
        // in lib/funnel/refresh.ts), so this timer only keeps the roll-up moving
        // while nobody looks. Only `diff` refreshes on view: in `rebuild` a pass that
        // changed nothing is repeated after a minute, or the figures could be a whole
        // interval old.
        intervalMs: config.refreshIntervalMs,
        ...(refresher.mode === 'diff' ? {} : { idleCeilingMs: 60_000 }),
        tick,
      },
    ],
  });

  return {
    scheduler,
    loopIntervalsMs: { 'funnel-rollup-refresh': config.refreshIntervalMs },
    async tickOnce(): Promise<boolean> {
      return tick();
    },
    async stop(): Promise<void> {
      await scheduler.stop();
    },
  };
}
