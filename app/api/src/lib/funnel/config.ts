/**
 * lib/funnel/config.ts — the bounded shape of the funnel-observability
 * rollup-refresh runtime. The 0090 values arrive already clamped from
 * `lib/env.ts`; the M045 S6 switches are read here (the runtime's own config
 * module), never throw, and fall back to today's behaviour on any value they do
 * not recognise.
 */

import { env } from '../env.js';

/**
 * How the roll-up is recomputed (M045 S6, `FUNNEL_ROLLUP_MODE`).
 *
 *   rebuild  (default) today's behaviour exactly: the timer loop calls
 *            `refresh_funnel_rollup` (delete and re-insert the window and stamp
 *            the heartbeat on every pass); a summary read never refreshes.
 *   diff     the timer loop calls `refresh_funnel_rollup_diff` (0184), which
 *            writes only the rows that changed and NOTHING when nothing did;
 *            and `GET /api/funnel/summary` refreshes first (the same diff,
 *            single-flight per process, at most 2 s waited) when this process
 *            has not checked the roll-up for `freshMs`.
 *
 * Way back: unset it, or set `rebuild`. Nothing is stored by the switch itself.
 */
export type FunnelRollupMode = 'rebuild' | 'diff';

/** Default freshness bound of the on-view refresh (ms): "at most a minute old". */
export const FUNNEL_FRESH_MS_DEFAULT = 60_000;
/** Bounds of `FUNNEL_FRESH_MS`; a value outside them is the default. */
export const FUNNEL_FRESH_MS_MIN = 10_000;
export const FUNNEL_FRESH_MS_MAX = 900_000;

/** `diff` only when it says exactly that (case and spaces aside); anything else is `rebuild`. */
export function funnelRollupModeFrom(raw: unknown): FunnelRollupMode {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'diff' ? 'diff' : 'rebuild';
}

/** An integer number of ms inside the bounds, else the default. Never throws. */
export function funnelFreshMsFrom(raw: unknown): number {
  const n = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < FUNNEL_FRESH_MS_MIN || n > FUNNEL_FRESH_MS_MAX) {
    return FUNNEL_FRESH_MS_DEFAULT;
  }
  return n;
}

export interface FunnelRuntimeConfig {
  /** Master gate. When false, createFunnelRuntime() constructs nothing. */
  enabled: boolean;
  /** Base cadence (ms) of the rollup recompute loop. */
  refreshIntervalMs: number;
  /** Trailing window (days) each recompute reaches back over. */
  windowDays: number;
  /** M045 S6. Absent means `rebuild`, today's behaviour. */
  mode?: FunnelRollupMode;
  /** M045 S6. Freshness bound of the on-view refresh; absent means 60 s. */
  freshMs?: number;
}

/** Read the runtime shape from the process env (already clamped there). */
export function loadFunnelRuntimeConfig(): FunnelRuntimeConfig {
  return {
    enabled: env.funnelObservabilityEnabled,
    refreshIntervalMs: env.funnelRollupIntervalMs,
    windowDays: env.funnelRollupWindowDays,
    mode: funnelRollupModeFrom(process.env.FUNNEL_ROLLUP_MODE),
    freshMs: funnelFreshMsFrom(process.env.FUNNEL_FRESH_MS),
  };
}
