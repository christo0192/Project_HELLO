/**
 * Warms (drains) the Business impact read model (M045 S12, migration 0190), for an operator, BEFORE
 * IMPACT_SOURCE is set to `facts`. Writes only through impact_facts_refresh / impact_facts_mark_all;
 * prints counts only. Safe to run while IMPACT_SOURCE is `view` and while the API serves.
 *
 * On production, inside the API machine (it has the service-role environment; the script is compiled
 * into the image as dist/scripts/impact-facts-warm.js):
 *
 *   fly ssh console -a <api app> -C "node dist/scripts/impact-facts-warm.js"
 *   fly ssh console -a <api app> -C "node dist/scripts/impact-facts-warm.js --health"
 *
 * Locally with a service-role .env: `npx tsx scripts/impact-facts-warm.ts`.
 *
 * Options (all optional):
 *   --batch <n>       marks per refresh pass, 1..1000; default 200
 *   --budget-ms <n>   stop starting passes after this long; default 120000 (max 1800000)
 *   --pause-ms <n>    pause between passes; default 100 (max 10000)
 *   --mark-all        mark every application link first (a full rebuild; not needed after the
 *                     migration, which marks every link that has no facts row)
 *   --health          print the health counts and stop
 *
 * Prints ONE JSON object: marked, passes, busy_passes, claimed, links, written, removed, failed,
 * pending, done, elapsed_ms, and the health counts after the run. `done: true` means nothing is
 * pending. If it stops with done false, run it again (the marks are the cursor). `failed` > 0 or a
 * pending count that never reaches 0 means a mark keeps failing: read `marks_failed_before` in the
 * health counts and the Postgres log; do not switch to `facts` (the API would keep answering from
 * the view anyway while anything is pending).
 */
import { pathToFileURL } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import { supabase } from '../src/lib/supabase.js';
import { createImpactFactsStore } from '../src/lib/impact-facts/store.js';
import { warmImpactFacts } from '../src/lib/impact-facts/warm.js';

export interface WarmArgs {
  batch: number;
  budgetMs: number;
  pauseMs: number;
  markAll: boolean;
  health: boolean;
}

/** Parses the options; anything unknown or out of range is refused (exit 2), never guessed. */
export function parseWarmArgs(argv: readonly string[]): WarmArgs | string {
  const out: WarmArgs = { batch: 200, budgetMs: 120_000, pauseMs: 100, markAll: false, health: false };
  const bounds: Record<string, [keyof WarmArgs, number, number]> = {
    '--batch': ['batch', 1, 1000],
    '--budget-ms': ['budgetMs', 1_000, 1_800_000],
    '--pause-ms': ['pauseMs', 0, 10_000],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--health') { out.health = true; continue; }
    if (flag === '--mark-all') { out.markAll = true; continue; }
    const bound = bounds[flag];
    if (!bound) return `unknown option ${flag}`;
    const n = Number(argv[i + 1]);
    if (!Number.isInteger(n) || n < bound[1] || n > bound[2]) return `${flag} needs a whole number in ${bound[1]}..${bound[2]}`;
    (out as unknown as Record<string, number>)[bound[0]] = n;
    i += 1;
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseWarmArgs(process.argv.slice(2));
  if (typeof args === 'string') {
    process.stderr.write(`${args}\n`);
    process.exit(2);
  }
  const store = createImpactFactsStore(supabase as unknown as SupabaseClient);
  if (args.health) {
    process.stdout.write(`${JSON.stringify({ health: await store.health() })}\n`);
    return;
  }
  const result = await warmImpactFacts(store, {
    batch: args.batch, budgetMs: args.budgetMs, pauseMs: args.pauseMs, markAll: args.markAll,
  });
  process.stdout.write(`${JSON.stringify({ ...result, health: await store.health() })}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() => {
    // The error is not printed: it can carry a driver message or a URL.
    process.stderr.write('impact_facts_warm_failed\n');
    process.exit(1);
  });
}
