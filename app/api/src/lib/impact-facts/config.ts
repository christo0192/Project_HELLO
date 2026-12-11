/**
 * lib/impact-facts/config.ts — the switch and the bounds of the Business impact read model
 * (M045 S12, migration 0190).
 *
 * IMPACT_SOURCE (one switch, read at use, so an operator flip needs no code change):
 *   view   (the default; also empty or unset): the impact routes call impact_summary and
 *          impact_candidates over the view exactly as before. Nothing of the read model runs: no
 *          refresh lane, no read repair, no database request of any kind from this module.
 *   facts  the routes answer from impact_summary_v2 / impact_candidates_v2 over the stored facts ONLY
 *          when the database is fully ARMED (impact_facts_armed() = 'all', read at most once a
 *          minute) AND the read repair (claim + apply passes, at most IMPACT_READ_REPAIR_MS) leaves
 *          no mark pending; otherwise from the view, exactly as in `view`. Unarmed, `facts` is `view`
 *          plus that one cached read a minute (and one log line per change of the armed state). A
 *          lane on the candidate-facts scheduler keeps the backlog small and runs the hourly drift
 *          check, only while armed.
 *   Any other value is `view`, with ONE warn line per process (`impact_source_unrecognised`).
 * Switch-on (scripts/impact-facts-warm.ts): arm (when no call is live) -> warm -> compare must be ok
 * -> IMPACT_SOURCE=facts. Way back: IMPACT_SOURCE=view, restart, then disarm (drops the triggers,
 * deletes the facts and the marks). Leaving it armed for more than a short test means disarm.
 *
 * IMPACT_READ_REPAIR_MS: the deadline of an impact read's repair in `facts` mode. A whole number of
 * ms in 0..5000, default 1000; at the deadline the read answers from the view (a pass in flight may
 * finish in the background). 0: no repair; the facts are read only when nothing is pending.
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
  /** Applications recomputed per pass at most (impact_facts_claim's max_links). */
  maxLinks: number;
  /** A claim's lease (s): an apply that never finishes is recorded as a failure after it. */
  leaseSeconds: number;
  /** Lane cadence while it finds work (ms). */
  refreshIntervalMs: number;
  /**
   * Idle, the lane asks the database at most this often (ms): the scheduler still ticks at its 60 s
   * ceiling, but a tick that is not due makes no request. Read repair keeps every answer exact
   * meanwhile, so this only bounds how large the backlog can grow between page views.
   */
  idleCheckMs: number;
  /** How long the armed state is cached per process (ms). */
  armedCacheMs: number;
  /** Read repair: wait this long (plus jitter up to busyRetryJitterMs) while another claim is live. */
  busyRetryMs: number;
  busyRetryJitterMs: number;
  /** The lane's drift check (impact_facts_mark_drift) runs at most this often while armed (ms). */
  driftEveryMs: number;
  /** At most this many drifted applications are marked per drift check. */
  driftLimit: number;
}

/** The current configuration, read from the environment at the moment of the call. */
export function loadImpactFactsConfig(): ImpactFactsConfig {
  return {
    source: impactSource(process.env.IMPACT_SOURCE),
    readRepairMs: parseImpactReadRepairMs(process.env.IMPACT_READ_REPAIR_MS),
    maxLinks: 200,
    leaseSeconds: 60,
    refreshIntervalMs: 2_000,
    idleCheckMs: 300_000,
    armedCacheMs: 60_000,
    busyRetryMs: 150,
    busyRetryJitterMs: 100,
    driftEveryMs: 3_600_000,
    driftLimit: 10_000,
  };
}
