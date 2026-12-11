/**
 * lib/candidate-facts/shadow.ts — shadow mode (design 3e), the second line of proof beside the
 * complete comparison (compare-all.ts).
 *
 * With CANDIDATE_LIST_MODE=shadow, AFTER `GET /api/candidates` has sent its answer, 1 request in
 * 10 (at most one comparison in flight per process) reads the stored facts of the same candidates
 * and compares them field by field with the answer just sent, for the role it was sent to. It logs
 * counts only:
 *   candidate_facts_shadow        rows:<n>:missing:<n>:mismatched:<n>:pending:<n>
 *   candidate_facts_shadow_field  <field>:<n>   (one line per field with a mismatch)
 *   candidate_facts_shadow_not_compared <field>:<n>  (a field the facts deliberately do not hold,
 *                                 listed in facts.ts NOT_COMPARED_FIELDS; none since 0194 stores `rubric`)
 *   candidate_facts_shadow_unlisted <field>:<n>  (warn: a list field the comparison does not know)
 * No id, no value. `pending` counts mismatched rows whose candidate is marked dirty (a refresh is
 * due, not a defect). A failed read logs `candidate_facts_shadow` / `read_failed` and nothing else.
 *
 * With the switch at any other value this returns at once: no timer, no read.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLogger } from '../logger.js';
import { supabase } from '../supabase.js';
import { readJobMappingStatuses } from '../candidate-list-enrichment.js';
import { loadCandidateFactsConfig } from './config.js';
import { createCandidateFactsStore, type CandidateFactsStore } from './store.js';
import { factsVersion } from './config.js';
import { addToTally, compareListRowWithFacts, emptyTally, pendingRefreshOf, type ComparisonTally } from './facts.js';

const logger = createLogger('candidate-facts');

let counter = 0;
let inFlight: Promise<void> | null = null;

/** The shadow comparison of one list answer, awaited (tests; the route uses the scheduler below). */
export async function runShadowComparison(
  rows: ReadonlyArray<Record<string, unknown>>,
  role: string | null | undefined,
  store: CandidateFactsStore = createCandidateFactsStore(supabase as unknown as SupabaseClient),
  version: number = factsVersion(),
): Promise<ComparisonTally | null> {
  try {
    const ids = rows.map((r) => r.id).filter((id): id is string => typeof id === 'string');
    const facts = await store.readFacts(ids);
    const mappingIds = [...new Set([...facts.values()].map((f) => f.ashby_job_mapping_id).filter((m): m is string => !!m))];
    const mappingStatus = await readJobMappingStatuses(mappingIds);
    if (mappingStatus === null) throw new Error('mappings');
    const dirty = await store.readDirty(ids);
    const tally = emptyTally();
    for (const row of rows) {
      const id = typeof row.id === 'string' ? row.id : '';
      addToTally(tally, compareListRowWithFacts(row, facts.get(id), { mappingStatus, role }), pendingRefreshOf(facts.get(id), dirty.has(id), version));
    }
    logger.info('unknown_event', {
      error_type: 'candidate_facts_shadow',
      error_category: `rows:${tally.compared}:missing:${tally.missing}:mismatched:${tally.mismatched_rows}:pending:${tally.mismatched_rows_pending_refresh}`,
    });
    for (const [field, n] of Object.entries(tally.fields)) {
      logger.info('unknown_event', { error_type: 'candidate_facts_shadow_field', error_category: `${field}:${n}` });
    }
    // Derived fields the facts deliberately do not hold (facts.ts NOT_COMPARED_FIELDS), and fields the
    // comparison does not know at all (a list field added later): names and counts only.
    for (const [field, n] of Object.entries(tally.not_compared)) {
      logger.info('unknown_event', { error_type: 'candidate_facts_shadow_not_compared', error_category: `${field}:${n}` });
    }
    for (const [field, n] of Object.entries(tally.unlisted_fields)) {
      logger.warn('unknown_event', { error_type: 'candidate_facts_shadow_unlisted', error_category: `${field}:${n}` });
    }
    return tally;
  } catch {
    logger.warn('unknown_event', { error_type: 'candidate_facts_shadow', error_category: 'read_failed' });
    return null;
  }
}

/**
 * Called by the list route after `res.json`. Returns at once; the comparison (when sampled) runs
 * on a later turn of the event loop and can neither delay nor change the answer.
 */
export function scheduleCandidateFactsShadow(
  rows: ReadonlyArray<Record<string, unknown>>,
  role: string | null | undefined,
): void {
  const config = loadCandidateFactsConfig();
  if (config.mode !== 'shadow') return;
  counter = (counter + 1) % config.shadowSampleEvery;
  if (counter !== 0 || inFlight) return;
  const timer = setTimeout(() => {
    inFlight = runShadowComparison(rows, role).then(() => undefined, () => undefined).finally(() => { inFlight = null; });
  }, 0);
  (timer as { unref?: () => void }).unref?.();
}

/** Tests only: reset the sampling counter. */
export function resetShadowSamplingForTests(): void {
  counter = 0;
  inFlight = null;
}
