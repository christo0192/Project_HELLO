/**
 * Arms, warms (drains), inspects or disarms the Business impact read model (M045 S12, migration
 * 0190), for an operator. Prints counts only. Never called by a route.
 *
 * On production, inside the API machine (it has the service-role environment; the script is compiled
 * into the image as dist/scripts/impact-facts-warm.js):
 *
 *   fly ssh console -a <api app> -C "node dist/scripts/impact-facts-warm.js --health"
 *   fly ssh console -a <api app> -C "node dist/scripts/impact-facts-warm.js --arm"
 *   fly ssh console -a <api app> -C "node dist/scripts/impact-facts-warm.js"
 *   fly ssh console -a <api app> -C "node dist/scripts/impact-facts-warm.js --disarm"
 *
 * Locally with a service-role .env: `npx tsx scripts/impact-facts-warm.ts`.
 *
 * Options (all optional; --health, --arm and --disarm are exclusive):
 *   --health          print the health counts (armed: all / some / none) and stop
 *   --arm             ARM first: create the 48 triggers and the two refresh indexes, mark every
 *                     application (one transaction; takes the 16 watched tables at once with NOWAIT
 *                     and refuses with impact_facts_lock_busy if a write holds one: run it when no call
 *                     is live, and simply re-run it), then drain
 *   --disarm          DISARM and stop: drop the triggers and the indexes, delete every facts row and
 *                     every mark (same lock rule; set IMPACT_SOURCE=view first)
 *   --mark-all        mark every application before draining (a full rebuild)
 *   --max-links <n>   applications per pass, 1..5000; default 200
 *   --budget-ms <n>   stop starting passes after this long; default 120000 (max 1800000)
 *   --pause-ms <n>    pause between passes; default 100 (max 10000)
 *
 * The drain prints ONE JSON object: armed, marked, passes, busy_passes, failed_passes, links, done,
 * pending, elapsed_ms, and the health counts after the run. `done: true` means nothing is pending. If
 * it stops with done false, run it again (the marks are the cursor). failed_passes > 0, or a pending
 * that never clears, means a mark keeps failing: read `marks_failed_before` in the health counts and
 * the Postgres log; do not switch to `facts` (the API keeps answering from the view anyway while
 * anything is pending). Never TRUNCATE the mark table by hand: use --disarm.
 */
import { pathToFileURL } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import { supabase } from '../src/lib/supabase.js';
import { createImpactFactsStore } from '../src/lib/impact-facts/store.js';
import { warmImpactFacts } from '../src/lib/impact-facts/warm.js';

export interface WarmArgs {
  action: 'drain' | 'health' | 'arm' | 'disarm';
  maxLinks: number;
  budgetMs: number;
  pauseMs: number;
  markAll: boolean;
}

/** Parses the options; anything unknown, out of range or contradictory is refused (exit 2). */
export function parseWarmArgs(argv: readonly string[]): WarmArgs | string {
  const out: WarmArgs = { action: 'drain', maxLinks: 200, budgetMs: 120_000, pauseMs: 100, markAll: false };
  const bounds: Record<string, [keyof WarmArgs, number, number]> = {
    '--max-links': ['maxLinks', 1, 5000],
    '--budget-ms': ['budgetMs', 1_000, 1_800_000],
    '--pause-ms': ['pauseMs', 0, 10_000],
  };
  const actions: Record<string, WarmArgs['action']> = { '--health': 'health', '--arm': 'arm', '--disarm': 'disarm' };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag in actions) {
      if (out.action !== 'drain') return 'use one of --health, --arm, --disarm';
      out.action = actions[flag];
      continue;
    }
    if (flag === '--mark-all') { out.markAll = true; continue; }
    const bound = bounds[flag];
    if (!bound) return `unknown option ${flag}`;
    const n = Number(argv[i + 1]);
    if (!Number.isInteger(n) || n < bound[1] || n > bound[2]) return `${flag} needs a whole number in ${bound[1]}..${bound[2]}`;
    (out as unknown as Record<string, number>)[bound[0]] = n;
    i += 1;
  }
  if (out.markAll && (out.action === 'health' || out.action === 'disarm')) return '--mark-all drains: not with --health or --disarm';
  return out;
}

async function main(): Promise<void> {
  const args = parseWarmArgs(process.argv.slice(2));
  if (typeof args === 'string') {
    process.stderr.write(`${args}\n`);
    process.exit(2);
  }
  const store = createImpactFactsStore(supabase as unknown as SupabaseClient);
  if (args.action === 'health') {
    process.stdout.write(`${JSON.stringify({ health: await store.health() })}\n`);
    return;
  }
  if (args.action === 'disarm') {
    process.stdout.write(`${JSON.stringify({ disarm: await store.disarm(), health: await store.health() })}\n`);
    return;
  }
  const armed = args.action === 'arm' ? await store.arm() : null;
  const result = await warmImpactFacts(store, {
    maxLinks: args.maxLinks, leaseSeconds: 60, budgetMs: args.budgetMs, pauseMs: args.pauseMs, markAll: args.markAll,
  });
  process.stdout.write(`${JSON.stringify({ ...(armed ? { arm: armed } : {}), ...result, health: await store.health() })}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() => {
    // The error is not printed: it can carry a driver message or a URL. A refused arm or disarm
    // (impact_facts_lock_busy) lands here too: re-run it when no call is live.
    process.stderr.write('impact_facts_warm_failed\n');
    process.exit(1);
  });
}
