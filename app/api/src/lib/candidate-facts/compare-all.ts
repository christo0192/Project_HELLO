/**
 * lib/candidate-facts/compare-all.ts — the COMPLETE comparison of the read model with the legacy
 * list, on demand (M045 S9; the orchestrator's replacement for "3 days of shadow sampling").
 *
 * Walks EVERY candidate in id order, in bounded batches, and for each batch runs the legacy list's
 * own enrichment (`enrichCandidateListRows` in routes/candidates.ts, injected: the exact code
 * `GET /api/candidates` runs) as an admin, reads the stored facts of the same candidates, and
 * compares them field by field (facts.ts). It answers counts only: candidates compared, stored rows
 * missing, stored rows extra (facts without a candidate), and per field name the mismatches and the
 * rows the legacy answer could not vouch for. No id, name, email, number or value, in the answer or
 * in a log.
 *
 * Safe on production during the day: read-only (it writes nothing, not even a mark), one batch at a
 * time (default 200 candidates, at most 500), a pause between batches, and a time budget per run
 * after which it stops and answers `next_offset` to resume from. The cursor is an OFFSET into the id
 * order, not an id, so the answer holds none; a candidate created or deleted during a long walk can
 * shift the offsets by that many rows (compared twice or not at all), which a second run settles.
 *
 * Mismatches on candidates that hold a dirty mark are counted apart (`mismatched_rows_pending_refresh`):
 * a refresh is due for them, they are not a defect. A consistent read model answers
 * missing 0, extra 0 and mismatched_rows 0.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { readJobMappingStatuses, type ListCandidateRow } from '../candidate-list-enrichment.js';
import type { CandidateFactsStore } from './store.js';
import { addToTally, compareListRowWithFacts, emptyTally, pendingRefreshOf, type ComparisonTally } from './facts.js';
import { factsVersion } from './config.js';

export type LegacyEnrich = (
  rows: ListCandidateRow[],
  role: string | null | undefined,
) => Promise<{ ok: true; rows: ReadonlyArray<Record<string, unknown>> } | { ok: false }>;

export interface CompareAllDeps {
  client: SupabaseClient;
  store: CandidateFactsStore;
  /** The legacy list's enrichment (routes/candidates.ts `enrichCandidateListRows`). */
  enrich: LegacyEnrich;
  /** The legacy list's candidate columns (routes/candidates.ts `LIST_CANDIDATE_COLUMNS`). */
  candidateColumns: string;
  now?: () => number;
  /** The facts version a current row has (config.factsVersion()); an older row's mismatch is pending. */
  version?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface CompareAllOptions {
  /** Candidates already compared in id order (0 to start). */
  offset: number;
  /** Candidates per batch, 1..500. */
  batchSize: number;
  /** Stop starting new batches after this long (ms). */
  budgetMs: number;
  /** Pause between batches (ms). */
  pauseMs: number;
}

export interface CompareAllResult {
  tally: ComparisonTally;
  /** Stored rows whose candidate no longer exists (whole table; read once per run). Null if unread. */
  extra: number | null;
  /** Batches the legacy enrichment answered 503 for (their candidates are not counted). */
  failed_batches: number;
  /** Where to resume; null when the walk reached the end. */
  next_offset: number | null;
}

export const COMPARE_ALL_MAX_BATCH = 500;

export async function compareAllCandidates(deps: CompareAllDeps, opts: CompareAllOptions): Promise<CompareAllResult> {
  const now = deps.now ?? Date.now;
  const version = (deps.version ?? (() => factsVersion()))();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const batchSize = Math.min(Math.max(1, Math.trunc(opts.batchSize)), COMPARE_ALL_MAX_BATCH);
  const started = now();
  const tally = emptyTally();
  let offset = Math.max(0, Math.trunc(opts.offset));
  let failedBatches = 0;

  let extra: number | null = null;
  try {
    const health = await deps.store.health(0);
    extra = typeof health.facts_without_candidate === 'number' ? health.facts_without_candidate : null;
  } catch {
    extra = null;
  }

  for (;;) {
    const { data, error } = await deps.client
      .from('candidates')
      .select(deps.candidateColumns)
      .order('id', { ascending: true })
      .range(offset, offset + batchSize - 1);
    if (error || !Array.isArray(data)) throw new Error('candidate_facts_compare_read_failed');
    const rows = data as unknown as ListCandidateRow[];
    if (rows.length === 0) return { tally, extra, failed_batches: failedBatches, next_offset: null };

    const legacy = await deps.enrich(rows, 'admin');
    if (!legacy.ok) {
      failedBatches += 1;
    } else {
      const ids = rows.map((r) => r.id);
      const facts = await deps.store.readFacts(ids);
      const mappingIds = [...new Set([...facts.values()].map((f) => f.ashby_job_mapping_id).filter((m): m is string => !!m))];
      const mappingStatus = await readJobMappingStatuses(mappingIds);
      if (mappingStatus === null) throw new Error('candidate_facts_compare_mappings_failed');
      const dirty = await deps.store.readDirty(ids);
      for (const row of legacy.rows) {
        const id = typeof row.id === 'string' ? row.id : '';
        addToTally(tally, compareListRowWithFacts(row, facts.get(id), { mappingStatus, role: 'admin' }),
          pendingRefreshOf(facts.get(id), dirty.has(id), version));
      }
    }
    offset += rows.length;
    if (rows.length < batchSize) return { tally, extra, failed_batches: failedBatches, next_offset: null };
    if (now() - started >= opts.budgetMs) return { tally, extra, failed_batches: failedBatches, next_offset: offset };
    if (opts.pauseMs > 0) await sleep(opts.pauseMs);
  }
}
