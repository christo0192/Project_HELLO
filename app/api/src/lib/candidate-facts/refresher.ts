/**
 * lib/candidate-facts/refresher.ts — claim dirty marks, compute the facts, apply them (M045 S9).
 *
 * One pass: claim up to `limit` marks (the RPC answers each candidate's source stamp as it stood at
 * the claim, BEFORE anything is read, and the stamp and version of its stored row). A candidate whose
 * stamp and version have not moved is not recomputed: its marks are just cleared. The rest are
 * computed with the legacy list's code and applied (the RPC writes only what changed).
 *
 * ONE BAD CANDIDATE CANNOT STALL THE QUEUE. A batch whose computation or apply fails is split in
 * halves, down to single candidates, so a candidate that always fails (a "poison" row) is isolated and
 * every other candidate of the batch is refreshed. When BOTH halves of a failing set fail, the cause
 * is not one candidate (an outage, or several bad rows), so the splitting stops there: at most
 * 1 + 2·log2(n) computations for one poison candidate, 3 for an outage. The candidates that still
 * fail are released with a growing back-off (5 s doubling to 10 minutes, in the RPC), so they are
 * retried later and newer marks go first. The number of failing candidates is logged (a count only:
 * `candidate_facts_refresh` / `failed:<n>`). A crash before apply leaves the lease to run out
 * (120 s), after which any machine claims the marks again. A pass never rejects.
 *
 * Read repair (`repairDirty`) runs passes for at most `budgetMs` and then answers, whatever is still
 * in flight: bounded by TIME, not rows (design 3m). A pass still running when the budget ends carries
 * on in the background and applies normally; the reader just does not wait for it.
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
  /** Rows written (a refreshed candidate whose facts did not change writes none). */
  written: number;
  /** Candidates whose stamp had not moved: marks cleared, nothing recomputed. */
  unchanged: number;
  /** Candidates that failed and were released with a back-off. */
  failedCandidates: number;
  /** Nothing claimed was refreshed (the claim, or every candidate of it, failed). */
  failed: boolean;
}

const NOTHING: PassOutcome = Object.freeze({ claimed: 0, written: 0, unchanged: 0, failedCandidates: 0, failed: false });

function warn(code: string): void {
  logger.warn('unknown_event', { error_category: 'candidate_facts_refresh', error_type: code });
}

function halves(ids: readonly string[]): [string[], string[]] {
  const mid = Math.ceil(ids.length / 2);
  return [ids.slice(0, mid), ids.slice(mid)];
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
  const version = deps.version();
  const compute = deps.compute ?? computeCandidateFacts;
  const stampOf = new Map(claim.candidates.map((c) => [c.candidate_id, c.source_stamp]));

  const unchanged = claim.candidates
    .filter((c) => c.source_stamp !== null && c.source_stamp === c.stored_stamp && c.stored_version === version)
    .map((c) => c.candidate_id);
  const unchangedSet = new Set(unchanged);
  const work = claim.candidates.map((c) => c.candidate_id).filter((id) => !unchangedSet.has(id));

  let written = 0;
  const failed: string[] = [];
  // Found on the read though claimed as gone: not possible (a candidate's first mark commits with
  // it), so a defensive path. Released (re-tried after the back-off) rather than stored unstamped.
  const unstamped: string[] = [];

  /** Computes and applies one set; true when every candidate of it was handled. */
  const run = async (ids: string[]): Promise<boolean> => {
    let result: ComputeResult;
    try {
      result = await compute(ids);
    } catch {
      result = { ok: false, reason: 'compute_threw' };
    }
    if (!result.ok) return false;
    // Candidates whose own read failed (compute.ts `failed`): backed off alone, the rest applied.
    for (const f of result.failed ?? []) failed.push(f.id);
    const rows: StampedFactsRow[] = [];
    for (const row of result.rows) {
      const stamp = stampOf.get(row.candidate_id);
      if (typeof stamp === 'string') rows.push({ ...row, source_stamp: stamp });
      else unstamped.push(row.candidate_id);
    }
    try {
      const applied = await deps.store.apply(claim, version, rows, result.missing, []);
      written += applied.written;
      return true;
    } catch {
      return false;
    }
  };

  /** A set known to fail: halve it until the failing candidates are alone. */
  const isolate = async (ids: string[]): Promise<void> => {
    if (ids.length <= 1) {
      failed.push(...ids);
      return;
    }
    const [a, b] = halves(ids);
    const okA = await run(a);
    const okB = await run(b);
    if (!okA && !okB) {
      failed.push(...a, ...b);
      return;
    }
    if (!okA) await isolate(a);
    if (!okB) await isolate(b);
  };

  let unchangedFailed = false;
  if (unchanged.length > 0) {
    try {
      await deps.store.apply(claim, version, [], [], unchanged);
    } catch {
      unchangedFailed = true;
      failed.push(...unchanged);
    }
  }
  if (work.length > 0 && !(await run(work))) await isolate(work);

  const release = [...new Set([...failed, ...unstamped])];
  if (release.length > 0) {
    try { await deps.store.release(claim.token, release); } catch { warn('release_failed'); }
  }
  const failedCount = new Set(failed).size;
  if (failedCount > 0) warn(`failed:${failedCount}`);
  return {
    claimed: claim.candidates.length,
    written,
    unchanged: unchangedFailed ? 0 : unchanged.length,
    failedCandidates: failedCount,
    failed: failedCount >= claim.candidates.length,
  };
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
    refreshed += outcome.claimed - outcome.failedCandidates;
    if (outcome.claimed === 0 || outcome.failed) break;
  }
  let pending: number | null = null;
  try {
    pending = await deps.store.dirtyCount(opts.ownerId ?? null);
  } catch {
    pending = null;
  }
  return { refreshed, pending, timedOut: timedOut && (pending ?? 1) > 0 };
}
