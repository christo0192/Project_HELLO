/**
 * The complete comparison of the Business impact read model with the view (M045 S12, migration
 * 0190), for an operator. Read-only unless --repair. Counts and column names only: never an id, a
 * name or a value.
 *
 * On production, inside the API machine (compiled into the image as dist/scripts/impact-facts-compare.js):
 *
 *   fly ssh console -a <api app> -C "node dist/scripts/impact-facts-compare.js"
 *   fly ssh console -a <api app> -C "node dist/scripts/impact-facts-compare.js --repair"
 *
 * Locally with a service-role .env: `npx tsx scripts/impact-facts-compare.ts`.
 *
 * Options:
 *   --repair   after comparing, mark every application whose stored facts differ (missing, extra or
 *              changed) so the next refresh rewrites it; then run scripts/impact-facts-warm.ts and
 *              compare again
 *
 * Prints ONE JSON object: armed, view_rows, facts_rows, missing, extra, mismatched_rows, columns
 * (mismatches per column name), pending_marks, ok (armed 'all' and missing, extra and mismatched_rows
 * all 0), and with --repair `repair` (drifted, marked; refused with not_armed on an unarmed database).
 * One full evaluation of the view (what one Business impact page view costs today).
 *
 * A mismatch while marks are pending is expected (the change is waiting for its refresh): drain
 * first (impact-facts-warm), then compare. A mismatch with nothing pending is a missed mark: repair it
 * and say so.
 */
import { pathToFileURL } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import { supabase } from '../src/lib/supabase.js';
import { createImpactFactsStore } from '../src/lib/impact-facts/store.js';

/** Parses the options; anything unknown is refused (exit 2). */
export function parseCompareArgs(argv: readonly string[]): { repair: boolean } | string {
  let repair = false;
  for (const flag of argv) {
    if (flag === '--repair') { repair = true; continue; }
    return `unknown option ${flag}`;
  }
  return { repair };
}

/** True when the comparison found nothing missing, extra or different. */
export function compareIsClean(r: Record<string, unknown>): boolean {
  return r.armed === 'all' && r.missing === 0 && r.extra === 0 && r.mismatched_rows === 0;
}

async function main(): Promise<void> {
  const args = parseCompareArgs(process.argv.slice(2));
  if (typeof args === 'string') {
    process.stderr.write(`${args}\n`);
    process.exit(2);
  }
  const store = createImpactFactsStore(supabase as unknown as SupabaseClient);
  const r = await store.compare();
  const out: Record<string, unknown> = { ...r, ok: compareIsClean(r) };
  if (args.repair) out.repair = await store.markDrift(100_000);
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() => {
    // The error is not printed: it can carry a driver message or a URL.
    process.stderr.write('impact_facts_compare_failed\n');
    process.exit(1);
  });
}
