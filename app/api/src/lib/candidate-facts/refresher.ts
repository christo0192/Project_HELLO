/**
 * lib/candidate-facts/refresher.ts — claim dirty marks, compute the facts, apply them (M045 S9).
 *
 * One pass: claim up to `limit` marks (the RPC answers each candidate's source stamp as it stood at
 * the claim, BEFORE anything is read), compute the facts with the legacy list's code, apply them.
 * A failed computation or apply RELEASES the claim, so its marks are claimable again at once (a
 * failed batch re-marks); a crash before either leaves the lease to run out (120 s), after which
 * any machine claims the marks again. A pass never rejects.
 *
 * Read repair (`repairDirty`) runs passes for at most `budgetMs` and then answers, whatever is
 * still in flight: bounded by TIME, not rows (design 3m). A pass still running when the budget
 * ends carries on in the background and applies normally; the reader just does not wait for it.
 */
import { createLogger } from '../logger.js';
import { computeCandidateFacts, type ComputeResult } from './compute.js';
import type { CandidateFactsStore, Claim } from './store.js';
import type { StampedFactsRow } from './facts.js';

const logger = createLogger('candidate-facts');

export interface RefresherDeps {
  store: CandidateFactsStore;
  /** The facts version to write (config.factsVersion()). */
  version: () => number;
  /** Test seam; the legacy list's code in production. */
  compute?: (ids: readonly string[]) => Promise<ComputeResult>;
  leaseSeconds: number;
}

export interface PassOutcome {
  /** Candidates claimed. */
  claimed: number;
  /** Rows written. */
  written: number;
  /** The pass failed and its marks were released (or left to their lease). */
  failed: boolean;
}

const NOTHING: PassOutcome = Object.freeze({ claimed: 0, written: 0, failed: false });

function warn(code: string): void {
  logger.warn('unknown_event', { error_category: 'candidate_facts_refresh', error_type: code });
}

/** One claim-compute-apply pass. Never rejects. */
export async function refreshOnce(
  deps: RefresherDeps,
  opts: { limit: number; ownerId?: string | null },
): Promise<PassOutcome> {
  let claimed: Claim | null;
  try {
    claimed = await deps.store.claim(opts.limit, deps.leaseSeconds, opts.ownerId ?? null);
  } catch {
    warn('claim_failed');
    return { ...NOTHING, failed: true };
  }
  if (!claimed || claimed.candidates.length === 0) return NOTHING;
  const claim: Claim = claimed;

  const release = async (code: string): Promise<PassOutcome> => {
    warn(code);
    try { await deps.store.release(claim.token); } catch { warn('release_failed'); }
    return { claimed: claim.candidates.length, written: 0, failed: true };
  };

  const ids = claim.candidates.map((c) => c.candidate_id);
  let result: ComputeResult;
  try {
    result = await (deps.compute ?? computeCandidateFacts)(ids);
  } catch {
    result = { ok: false, reason: 'compute_threw' };
  }
  if (!result.ok) return release(result.reason);

  const stampOf = new Map(claim.candidates.map((c) => [c.candidate_id, c.source_stamp]));
  const rows: StampedFactsRow[] = [];
  // Claimed while missing, found on the read: created between the claim and the read is not
  // possible (a candidate's first mark commits with it), so this is a defensive path. It is marked
  // again rather than stored without a stamp.
  const markAgain: string[] = [];
  for (const row of result.rows) {
    const stamp = stampOf.get(row.candidate_id);
    if (typeof stamp === 'string') rows.push({ ...row, source_stamp: stamp });
    else markAgain.push(row.candidate_id);
  }
  let written = 0;
  try {
    const applied = await deps.store.apply(claim, deps.version(), rows, result.missing);
    written = applied.written;
  } catch {
    return release('apply_failed');
  }
  if (markAgain.length > 0) {
    try { await deps.store.markDirty(markAgain); } catch { warn('remark_failed'); }
  }
  return { claimed: claim.candidates.length, written, failed: false };
}

export interface RepairOutcome {
  /** Candidates refreshed within the budget. */
  refreshed: number;
  /** Candidates still marked in the scope when the read answers; null when the count failed. */
  pending: number | null;
  /** The budget ran out before the dirty rows did. */
  timedOut: boolean;
}

/**
 * Read repair: refresh the scope's dirty rows for at most `budgetMs`, in batches of `batchSize`,
 * then answer how many are still pending. The pending count is one more short query. With a budget
 * of 0 nothing is refreshed and only the count is read.
 */
export async function repairDirty(
  deps: RefresherDeps,
  opts: { budgetMs: number; batchSize: number; ownerId?: string | null; now?: () => number },
): Promise<RepairOutcome> {
  const now = opts.now ?? Date.now;
  const deadline = now() + Math.max(0, opts.budgetMs);
  let refreshed = 0;
  let timedOut = false;
  while (now() < deadline) {
    const remaining = deadline - now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), remaining);
      (timer as { unref?: () => void }).unref?.();
    });
    const pass = refreshOnce(deps, { limit: opts.batchSize, ownerId: opts.ownerId ?? null });
    const outcome = await Promise.race([pass, timeout]);
    if (timer) clearTimeout(timer);
    if (outcome === 'timeout') {
      timedOut = true;
      break;
    }
    refreshed += outcome.failed ? 0 : outcome.claimed;
    if (outcome.claimed === 0 || outcome.failed) break;
  }
  if (!timedOut && now() >= deadline && opts.budgetMs > 0) timedOut = true;
  let pending: number | null = null;
  try {
    pending = await deps.store.dirtyCount(opts.ownerId ?? null);
  } catch {
    pending = null;
  }
  return { refreshed, pending, timedOut: timedOut && (pending ?? 1) > 0 };
}
