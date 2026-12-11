/**
 * lib/impact-facts/refresher.ts — the Business impact read model's two refreshers (M045 S12).
 *
 * The facts are computed IN SQL (impact_facts_refresh runs the view's own definition for the
 * claimed links, in one transaction, single-flight), so the API only decides WHEN to ask:
 *
 *   ensureImpactFactsFresh   the read repair of every impact read in `facts` mode: refresh passes
 *                            until no mark is pending or the time budget runs out. Bounded by TIME,
 *                            not rows. A pass answering `busy` (another machine's lane holds the
 *                            lock) is retried after a short wait. Answers `ready` only when the last
 *                            pass left nothing pending: the caller then reads the facts, otherwise
 *                            the view, so an answer is never stale.
 *   createImpactFactsLane    the background lane: one pass per tick while it finds work; idle, at
 *                            most one database request per `idleCheckMs` (a tick that is not due
 *                            asks nothing), so an idle API is silent apart from that.
 *
 * Both never reject. Logs carry counts and fixed codes only.
 */
import { createLogger } from '../logger.js';
import type { ImpactFactsStore, ImpactRefreshResult } from './store.js';

const logger = createLogger('impact-facts');

function warn(code: string): void {
  logger.warn('unknown_event', { error_category: 'impact_facts_refresh', error_type: code });
}

export interface FreshnessOutcome {
  /** Nothing was pending after the last pass: the stored facts can be read. */
  ready: boolean;
  /** Marks left after the last pass; null when no pass answered. */
  pending: number | null;
  /** Passes made (busy answers included). */
  passes: number;
}

export interface FreshnessOptions {
  budgetMs: number;
  batchSize: number;
  busyRetryMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    (t as { unref?: () => void }).unref?.();
  });

/**
 * One pass, at least, then more while marks are pending and the budget lasts. With a budget of 0 it
 * makes exactly one pass (which is also how `pending` is learned).
 */
export async function ensureImpactFactsFresh(
  store: ImpactFactsStore,
  opts: FreshnessOptions,
): Promise<FreshnessOutcome> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const deadline = now() + Math.max(0, opts.budgetMs);
  let passes = 0;
  let last: ImpactRefreshResult | null = null;
  for (;;) {
    passes += 1;
    try {
      last = await store.refresh(opts.batchSize);
    } catch {
      warn('read_repair_failed');
      return { ready: false, pending: last?.pending ?? null, passes };
    }
    if (!last.busy && last.pending === 0) return { ready: true, pending: 0, passes };
    if (last.failed > 0) warn(`failed:${last.failed}`);
    // Nothing claimable is left (only backed-off marks): another pass now cannot help.
    if (!last.busy && last.claimed === 0) break;
    if (now() >= deadline) break;
    if (last.busy) await sleep(opts.busyRetryMs);
  }
  return { ready: false, pending: last?.pending ?? null, passes };
}

export interface ImpactFactsLaneOptions {
  batchSize: number;
  idleCheckMs: number;
  now?: () => number;
}

/** The lane's tick: resolves true when it refreshed something (the scheduler then keeps its pace). */
export function createImpactFactsLane(store: ImpactFactsStore, opts: ImpactFactsLaneOptions): () => Promise<boolean> {
  const now = opts.now ?? Date.now;
  // Null until the first request: the first tick after start always asks once.
  let lastIdleCheckAt: number | null = null;
  let busy = false;
  return async (): Promise<boolean> => {
    if (!busy && lastIdleCheckAt !== null && now() - lastIdleCheckAt < opts.idleCheckMs) return false;
    let r: ImpactRefreshResult;
    try {
      r = await store.refresh(opts.batchSize);
    } catch {
      warn('lane_failed');
      busy = false;
      lastIdleCheckAt = now();
      return false;
    }
    if (r.failed > 0) warn(`failed:${r.failed}`);
    // Busy: another refresh is draining; ask again on the next tick. Marks left after real work:
    // keep going. Otherwise idle until the next check is due.
    busy = r.busy || (r.claimed > 0 && r.pending > 0);
    if (!busy) lastIdleCheckAt = now();
    return r.claimed > 0;
  };
}
