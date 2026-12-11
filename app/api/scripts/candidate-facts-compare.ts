/**
 * The complete comparison of the Candidates list read model with the legacy list (M045 S9), for an
 * operator. Read-only, counts only. See src/lib/candidate-facts/compare-all.ts for what it checks.
 *
 * On production, inside the API machine (it has the service-role environment; the script is
 * compiled into the image as dist/scripts/candidate-facts-compare.js):
 *
 *   fly ssh console -a <api app> -C "node dist/scripts/candidate-facts-compare.js"
 *   fly ssh console -a <api app> -C "node dist/scripts/candidate-facts-compare.js --from 4000"
 *
 * Locally with a service-role .env: `npx tsx scripts/candidate-facts-compare.ts`.
 *
 * Options (all optional):
 *   --from <n>        resume at this offset in id order (the previous run's next_offset); default 0
 *   --batch <n>       candidates per batch, 1..500; default 200
 *   --budget-ms <n>   stop starting batches after this long; default 60000 (max 600000)
 *   --pause-ms <n>    pause between batches; default 250
 *   --health          print the read model's health counts and stop
 *
 * Prints ONE JSON object: compared, missing, extra, mismatched_rows, mismatched_rows_pending_refresh,
 * failed_batches, fields (mismatches per field name), skipped (per field name), next_offset (null when
 * done), elapsed_ms, and the health counts. Never an id, a name, an email, a number or a value. Run it
 * again with --from <next_offset> until next_offset is null; add the counts up.
 *
 * Memory: a second Node process on the API machine, about 100 MB while it runs.
 */
import { pathToFileURL } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import { supabase } from '../src/lib/supabase.js';
import { enrichCandidateListRows, LIST_CANDIDATE_COLUMNS } from '../src/routes/candidates.js';
import { compareAllCandidates } from '../src/lib/candidate-facts/compare-all.js';
import { createCandidateFactsStore } from '../src/lib/candidate-facts/store.js';
import { factsVersion } from '../src/lib/candidate-facts/config.js';

export interface CompareArgs {
  from: number;
  batch: number;
  budgetMs: number;
  pauseMs: number;
  health: boolean;
}

/** Parses the options; anything unknown or out of range is refused (exit 2), never guessed. */
export function parseCompareArgs(argv: readonly string[]): CompareArgs | string {
  const out: CompareArgs = { from: 0, batch: 200, budgetMs: 60_000, pauseMs: 250, health: false };
  const bounds: Record<string, [keyof CompareArgs, number, number]> = {
    '--from': ['from', 0, 100_000_000],
    '--batch': ['batch', 1, 500],
    '--budget-ms': ['budgetMs', 1_000, 600_000],
    '--pause-ms': ['pauseMs', 0, 10_000],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--health') { out.health = true; continue; }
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
  const args = parseCompareArgs(process.argv.slice(2));
  if (typeof args === 'string') {
    process.stderr.write(`${args}\n`);
    process.exit(2);
  }
  const client = supabase as unknown as SupabaseClient;
  const store = createCandidateFactsStore(client);
  const version = factsVersion();
  const health = await store.health(version);
  if (args.health) {
    process.stdout.write(`${JSON.stringify({ facts_version: version, health })}\n`);
    return;
  }
  const started = Date.now();
  const result = await compareAllCandidates(
    { client, store, enrich: enrichCandidateListRows, candidateColumns: LIST_CANDIDATE_COLUMNS },
    { offset: args.from, batchSize: args.batch, budgetMs: args.budgetMs, pauseMs: args.pauseMs },
  );
  process.stdout.write(`${JSON.stringify({
    from: args.from,
    compared: result.tally.compared,
    missing: result.tally.missing,
    extra: result.extra,
    mismatched_rows: result.tally.mismatched_rows,
    mismatched_rows_pending_refresh: result.tally.mismatched_rows_pending_refresh,
    failed_batches: result.failed_batches,
    fields: result.tally.fields,
    skipped: result.tally.skipped,
    not_compared: result.tally.not_compared,
    unlisted_fields: result.tally.unlisted_fields,
    next_offset: result.next_offset,
    elapsed_ms: Date.now() - started,
    facts_version: version,
    health,
    // The one mismatch class that is not a stale fact: on an exact tie (two Ashby links of a candidate
    // with the same updated_at, or two phone cycles with the same created_at and cycle number) the
    // legacy list picks either one, while the read model breaks the tie by id. Such a candidate can
    // show a mismatch in resume_review, intake_type, ashby_job_* or the phone fields.
    known_mismatch_classes: ['exact_tie_link_or_cycle'],
  })}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() => {
    // The error is not printed: it can carry a driver message or a URL.
    process.stderr.write('candidate_facts_compare_failed\n');
    process.exit(1);
  });
}
