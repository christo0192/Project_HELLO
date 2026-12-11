/**
 * lib/impact-facts/warm.ts — the operator's drain of the Business impact read model (M045 S12):
 * claim + apply passes, each bounded by `maxLinks` applications, the run bounded in time
 * (`budgetMs`), with a pause between passes so a warm-up never crowds the database. Resumable by
 * nature: the marks ARE the cursor, so a second run continues where the first stopped. Refuses to
 * drain an unarmed database (nothing keeps the facts current there). Counts only.
 */
import { runPass } from './refresher.js';
import type { ImpactFactsStore } from './store.js';

export interface WarmOptions {
  maxLinks: number;
  leaseSeconds: number;
  budgetMs: number;
  pauseMs: number;
  /** Mark every application first (a full rebuild). */
  markAll: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface WarmResult {
  armed: string;
  marked: number;
  passes: number;
  busy_passes: number;
  failed_passes: number;
  links: number;
  /** True when nothing is pending: the facts are warm. */
  done: boolean;
  /** Something is left that no pass can take now (backed-off marks), or the budget ran out. */
  pending: boolean | null;
  elapsed_ms: number;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function warmImpactFacts(store: ImpactFactsStore, opts: WarmOptions): Promise<WarmResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const started = now();
  const out: WarmResult = {
    armed: await store.armed(), marked: 0, passes: 0, busy_passes: 0, failed_passes: 0, links: 0,
    done: false, pending: null, elapsed_ms: 0,
  };
  if (out.armed !== 'all') {
    out.elapsed_ms = now() - started;
    return out;
  }
  if (opts.markAll) out.marked = Number((await store.markAll()).marked ?? 0);
  for (;;) {
    const pass = await runPass(store, opts.maxLinks, opts.leaseSeconds);
    out.passes += 1;
    if (pass.busy) out.busy_passes += 1;
    if (pass.failed) out.failed_passes += 1;
    out.links += pass.links;
    out.pending = pass.pending;
    if (!pass.busy && !pass.failed && pass.pending === false) { out.done = true; break; }
    // Only backed-off marks left: they become claimable later; a run now cannot clear them.
    if (!pass.busy && !pass.claimed && !pass.failed) break;
    if (now() - started >= opts.budgetMs) break;
    if (opts.pauseMs > 0 || pass.busy) await sleep(Math.max(opts.pauseMs, pass.busy ? 250 : 0));
  }
  out.elapsed_ms = now() - started;
  return out;
}
