/**
 * lib/impact-facts/config.ts — the switch and the bounds of the Business impact read model
 * (M045 S12, migration 0190).
 *
 * IMPACT_SOURCE (one switch, read at use, so an operator flip needs no code change):
 *   view   (the default; also empty or unset): the impact routes call impact_summary and
 *          impact_candidates over the view exactly as before. Nothing of the read model runs: no
 *          refresh lane, no read repair, no database request of any kind from this module.
 *   facts  the routes first repair the stored facts (impact_facts_refresh, at most
 *          IMPACT_READ_REPAIR_MS) and, when no mark is left pending, answer from impact_summary_v2 /
 *          impact_candidates_v2 over the stored facts; when marks are still pending they answer from
 *          the view, exactly as in `view` (the answer is never stale). A refresh lane on the
 *          candidate-facts scheduler keeps the backlog small.
 *   Any other value is `view`, with ONE warn line per process (`impact_source_unrecognised`).
 * Turn `facts` on only after scripts/impact-facts-warm.ts has drained every mark and
 * scripts/impact-facts-compare.ts reports zero missing, extra and mismatched rows. Way back: set it
 * to `view` (or unset it) and restart; the stored facts and marks are left as they are.
 *
 * IMPACT_READ_REPAIR_MS: how long an impact read in `facts` mode may spend refreshing marks before it
 * answers. A whole number of ms in 0..5000, default 1000; 0 turns the repair off (the read then
 * answers from the facts only when nothing is pending, else from the view).
 */
import { createLogger } from '../logger.js';

export type ImpactSource = 'view' | 'facts';

export const IMPACT_SOURCES: readonly ImpactSource[] = ['view', 'facts'];

export interface ParsedImpactSource {
  source: ImpactSource;
  /** False when a non-empty value was neither `view` nor `facts` (it then means `view`). */
  recognised: boolean;
}

/** The source from a raw value (trimmed, any case). Empty or unset is `view`, recognised. */
export function parseImpactSource(raw: unknown): ParsedImpactSource {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === '' || value === 'view') return { source: 'view', recognised: true };
  if (value === 'facts') return { source: 'facts', recognised: true };
  return { source: 'view', recognised: false };
}

const logger = createLogger('impact-facts');
let warnedUnrecognised = false;

/** The current source, read from the environment at the moment of the call. Warns once per process. */
export function impactSource(raw: unknown = process.env.IMPACT_SOURCE): ImpactSource {
  const parsed = parseImpactSource(raw);
  if (!parsed.recognised && !warnedUnrecognised) {
    warnedUnrecognised = true;
    // The value itself is not logged: only that it was not one of the two.
    logger.warn('unknown_event', { error_category: 'impact_facts_config', error_type: 'impact_source_unrecognised' });
  }
  return parsed.source;
}

/** Tests only: forget that the warn line was written. */
export function resetImpactSourceWarningForTests(): void {
  warnedUnrecognised = false;
}

/** The read repair budget from a raw value: a whole number of ms in 0..5000, else the default 1000. */
export function parseImpactReadRepairMs(raw: unknown): number {
  if (typeof raw !== 'string' || raw.trim() === '') return 1000;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0) return 1000;
  return Math.min(n, 5000);
}

export interface ImpactFactsConfig {
  source: ImpactSource;
  /** Read repair budget per impact read (ms). 0 = off. */
  readRepairMs: number;
  /** Marks claimed per refresh pass (lane and read repair). */
  batchSize: number;
  /** Lane cadence while it finds work (ms). */
  refreshIntervalMs: number;
  /**
   * Idle, the lane asks the database at most this often (ms): the scheduler still ticks at its 60 s
   * ceiling, but a tick that is not due makes no request. Read repair keeps every answer exact
   * meanwhile, so this only bounds how large the backlog can grow between page views.
   */
  idleCheckMs: number;
  /** Read repair: how long to wait before asking again while another refresh holds the lock (ms). */
  busyRetryMs: number;
}

/** The current configuration, read from the environment at the moment of the call. */
export function loadImpactFactsConfig(): ImpactFactsConfig {
  return {
    source: impactSource(process.env.IMPACT_SOURCE),
    readRepairMs: parseImpactReadRepairMs(process.env.IMPACT_READ_REPAIR_MS),
    batchSize: 200,
    refreshIntervalMs: 2_000,
    idleCheckMs: 300_000,
    busyRetryMs: 25,
  };
}
