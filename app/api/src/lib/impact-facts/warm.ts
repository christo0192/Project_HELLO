/**
 * lib/impact-facts/warm.ts — the operator's drain of the Business impact read model (M045 S12):
 * refresh passes, bounded in size (`batch` marks each) and in time (`budgetMs`), with a pause
 * between passes so a warm-up never crowds the database. Resumable by nature: the marks ARE the
 * cursor, so a second run continues where the first stopped. Counts only.
 */
import type { ImpactFactsStore } from './store.js';

export interface WarmOptions {
  batch: number;
  budgetMs: number;
  pauseMs: number;
  /** Mark every link first (a full rebuild). */
  markAll: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface WarmResult {
  marked: number;
  passes: number;
  busy_passes: number;
  claimed: number;
  links: number;
  written: number;
  removed: number;
  failed: number;
  /** Marks left when the run stopped (backed-off ones included). */
  pending: number | null;
  /** True when nothing is pending: the facts are warm. */
  done: boolean;
  elapsed_ms: number;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function warmImpactFacts(store: ImpactFactsStore, opts: WarmOptions): Promise<WarmResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const started = now();
  const out: WarmResult = {
    marked: 0, passes: 0, busy_passes: 0, claimed: 0, links: 0, written: 0, removed: 0, failed: 0,
    pending: null, done: false, elapsed_ms: 0,
  };
  if (opts.markAll) out.marked = await store.markAll();
  for (;;) {
    const r = await store.refresh(opts.batch);
    out.passes += 1;
    if (r.busy) out.busy_passes += 1;
    out.claimed += r.claimed;
    out.links += r.links;
    out.written += r.written;
    out.removed += r.removed;
    out.failed += r.failed;
    out.pending = r.pending;
    if (!r.busy && r.pending === 0) { out.done = true; break; }
    // Only backed-off marks left: they become claimable later; a run now cannot clear them.
    if (!r.busy && r.claimed === 0) break;
    if (now() - started >= opts.budgetMs) break;
    if (opts.pauseMs > 0 || r.busy) await sleep(Math.max(opts.pauseMs, r.busy ? 250 : 0));
  }
  out.elapsed_ms = now() - started;
  return out;
}
