/**
 * lib/impact-facts/refresher.ts — when the Business impact read model asks the database (M045 S12).
 *
 * The facts are computed IN SQL (impact_facts_claim + impact_facts_apply run the view's own definition
 * for the claimed applications), so the API only decides WHEN to ask:
 *
 *   createArmedCache     impact_facts_armed(), cached per process (60 s). Only 'all' counts as armed.
 *                        One log line per change of state (`impact_facts_not_armed` /
 *                        `impact_facts_armed`), never one per request.
 *   runPass              one claim and, when it claimed, its apply. Never rejects.
 *   createImpactFactsRepairer
 *                        the read repair of an impact read in `facts` mode. ONE repair per process,
 *                        shared by the summary, the list and concurrent requests. A request waits for
 *                        it at most its own deadline (a race), then answers from the view; the repair
 *                        may finish in the background, but no request starts a new one while one is in
 *                        flight. While another claim is live it waits 150 to 250 ms, never polls hot.
 *                        `ready` only when the last pass left nothing pending.
 *   createImpactFactsLane
 *                        the background lane, only while armed: one pass per tick while it finds
 *                        work; idle, at most one request per idle check; the drift check hourly.
 *
 * Logs carry counts and fixed codes only.
 */
import { createLogger } from '../logger.js';
import type { ImpactFactsStore } from './store.js';

const logger = createLogger('impact-facts');

function warn(category: string, code: string): void {
  logger.warn('unknown_event', { error_category: category, error_type: code });
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    (t as { unref?: () => void }).unref?.();
  });

// ── The armed state ──────────────────────────────────────────────────────

export interface ArmedCache {
  /** True only when every trigger exists; a failed read counts as not armed. */
  isArmed(): Promise<boolean>;
}

export function createArmedCache(store: ImpactFactsStore, opts: { ttlMs: number; now?: () => number }): ArmedCache {
  const now = opts.now ?? Date.now;
  let value: boolean | null = null;
  let readAt = 0;
  let inFlight: Promise<boolean> | null = null;
  let logged: boolean | null = null;
  const read = async (): Promise<boolean> => {
    let armed = false;
    let state = 'error';
    try {
      state = await store.armed();
      armed = state === 'all';
    } catch {
      armed = false;
    }
    value = armed;
    readAt = now();
    if (logged !== armed) {
      logged = armed;
      if (armed) logger.info('unknown_event', { error_category: 'impact_facts_gate', error_type: 'impact_facts_armed' });
      else warn('impact_facts_gate', `impact_facts_not_armed:${state}`);
    }
    return armed;
  };
  return {
    isArmed: async () => {
      if (value !== null && now() - readAt < opts.ttlMs) return value;
      inFlight ??= read().finally(() => { inFlight = null; });
      return inFlight;
    },
  };
}

// ── One pass ─────────────────────────────────────────────────────────────

export interface PassOutcome {
  /** Another claim was live: nothing was done. */
  busy: boolean;
  /** Applications recomputed (0 when nothing was claimable). */
  links: number;
  /** The claim took something. */
  claimed: boolean;
  /** A mark is still left after the pass (null: unknown, the pass failed). */
  pending: boolean | null;
  /** Marks that have failed before (from the claim). */
  failedBefore: number;
  /** The apply failed (its marks were backed off) or a call failed. */
  failed: boolean;
}

export async function runPass(store: ImpactFactsStore, maxLinks: number, leaseSeconds: number): Promise<PassOutcome> {
  const none: PassOutcome = { busy: false, links: 0, claimed: false, pending: null, failedBefore: 0, failed: true };
  let claim;
  try {
    claim = await store.claim(maxLinks, leaseSeconds);
  } catch {
    warn('impact_facts_refresh', 'claim_failed');
    return none;
  }
  if (claim.busy) return { ...none, busy: true, failed: false };
  if (claim.expired > 0) warn('impact_facts_refresh', `expired:${claim.expired}`);
  if (claim.token === null) {
    return { busy: false, links: 0, claimed: false, pending: claim.pending, failedBefore: claim.failedBefore, failed: false };
  }
  try {
    const applied = await store.apply(claim.token);
    if (applied.status !== 'ok') warn('impact_facts_refresh', `apply_${applied.status}:${applied.failed}`);
    return {
      busy: false,
      links: applied.links,
      claimed: true,
      pending: applied.pending,
      failedBefore: claim.failedBefore,
      failed: applied.status !== 'ok',
    };
  } catch {
    // The claim's lease runs out; the next claim records it as a failure.
    warn('impact_facts_refresh', 'apply_call_failed');
    return { ...none, claimed: true, failedBefore: claim.failedBefore };
  }
}

// ── The read repair ──────────────────────────────────────────────────────

export interface FreshnessOutcome {
  /** Nothing was pending after the last pass: the stored facts can be read. */
  ready: boolean;
  /** Why not: the deadline passed, marks are left (backed off or behind a live claim), or an error. */
  reason: 'ok' | 'deadline' | 'pending' | 'error';
}

export interface RepairOptions {
  maxLinks: number;
  leaseSeconds: number;
  busyRetryMs: number;
  busyRetryJitterMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface ImpactFactsRepairer {
  /** Waits for the shared repair at most `deadlineMs`; answers `ready` only if it finished clean. */
  fresh(deadlineMs: number): Promise<FreshnessOutcome>;
}

export function createImpactFactsRepairer(store: ImpactFactsStore, opts: RepairOptions): ImpactFactsRepairer {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const random = opts.random ?? Math.random;
  let inFlight: Promise<FreshnessOutcome> | null = null;

  const repair = async (budgetMs: number): Promise<FreshnessOutcome> => {
    const deadline = now() + Math.max(0, budgetMs);
    for (;;) {
      const pass = await runPass(store, opts.maxLinks, opts.leaseSeconds);
      if (pass.failed) return { ready: false, reason: 'error' };
      if (!pass.busy && pass.pending === false) return { ready: true, reason: 'ok' };
      // Something is left but nothing was claimable (only backed-off marks): another pass cannot help.
      if (!pass.busy && !pass.claimed) return { ready: false, reason: 'pending' };
      if (now() >= deadline) return { ready: false, reason: 'deadline' };
      if (pass.busy) await sleep(opts.busyRetryMs + Math.floor(random() * opts.busyRetryJitterMs));
    }
  };

  return {
    fresh: (deadlineMs) => {
      inFlight ??= repair(deadlineMs).finally(() => { inFlight = null; });
      if (deadlineMs <= 0) return inFlight;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<FreshnessOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ ready: false, reason: 'deadline' }), deadlineMs);
        (timer as { unref?: () => void }).unref?.();
      });
      return Promise.race([inFlight, late]).finally(() => { if (timer) clearTimeout(timer); });
    },
  };
}

// ── The lane ─────────────────────────────────────────────────────────────

export interface ImpactFactsLaneOptions {
  maxLinks: number;
  leaseSeconds: number;
  idleCheckMs: number;
  driftEveryMs: number;
  driftLimit: number;
  now?: () => number;
}

/** The lane's tick: resolves true when it refreshed something (the scheduler then keeps its pace). */
export function createImpactFactsLane(
  store: ImpactFactsStore,
  armed: ArmedCache,
  opts: ImpactFactsLaneOptions,
): () => Promise<boolean> {
  const now = opts.now ?? Date.now;
  // Null until the first request: the first armed tick after start always asks once.
  let lastIdleCheckAt: number | null = null;
  let busy = false;
  // The first drift check an hour after start, then hourly.
  let lastDriftAt = now();
  let loggedFailedBefore = 0;
  return async (): Promise<boolean> => {
    if (!(await armed.isArmed())) return false;
    if (now() - lastDriftAt >= opts.driftEveryMs) {
      lastDriftAt = now();
      try {
        const d = await store.markDrift(opts.driftLimit);
        logger.info('unknown_event', {
          error_category: 'impact_facts_drift',
          error_type: `drifted:${Number(d.drifted ?? 0)}:marked:${Number(d.marked ?? 0)}`,
        });
      } catch {
        warn('impact_facts_drift', 'drift_failed');
      }
    }
    if (!busy && lastIdleCheckAt !== null && now() - lastIdleCheckAt < opts.idleCheckMs) return false;
    const pass = await runPass(store, opts.maxLinks, opts.leaseSeconds);
    if (pass.failedBefore > 0 && pass.failedBefore !== loggedFailedBefore) {
      warn('impact_facts_refresh', `marks_failed_before:${pass.failedBefore}`);
    }
    loggedFailedBefore = pass.failedBefore;
    // Busy: another claim is live; ask again next tick. Marks left after real work: keep going.
    busy = pass.busy || (pass.claimed && pass.pending === true && !pass.failed);
    if (!busy) lastIdleCheckAt = now();
    return pass.claimed && !pass.failed;
  };
}
