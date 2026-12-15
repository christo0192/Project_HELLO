/**
 * lib/candidate-scored-reads.ts — the database reads of `GET /api/candidates/scored`
 * (lib/candidate-scored.ts says what each one is for). Every read is paged past the PostgREST row cap
 * and bounded; any error, throw or truncation answers null (the route then answers 503, never zeros).
 * No error text, id or value is logged here.
 */
import { supabase } from './supabase.js';
import { chunkIds, mapChunks, readAllPages } from './id-batches.js';
import {
  jobMappingByCandidate,
  loadAssessmentRows,
  loadR1SessionIdsAmong,
  readCandidateLinkRows,
  type LatestAssessmentRow,
} from './candidate-list-enrichment.js';
import { SCORED_CANDIDATE_COLUMNS, type ScoredReads, type ScoredScope } from './candidate-scored.js';

/** 20 pages of 1,000: twenty thousand assessments created in at most 31 days. Past it: a failure. */
const WINDOW_MAX_PAGES = 20;
/** Pages of one batch of 100 candidates (one row per candidate: one page). */
const CANDIDATE_MAX_PAGES = 2;

export function createScoredReads(): ScoredReads {
  return {
    async assessmentsInWindow(start, end) {
      const read = await readAllPages<{ candidate_id: string }>((from, to) => supabase
        .from('assessments')
        .select('candidate_id')
        .gte('created_at', start)
        .lt('created_at', end)
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to), WINDOW_MAX_PAGES);
      return read.ok ? read.rows : null;
    },

    assessmentsOf(ids: readonly string[]): Promise<LatestAssessmentRow[] | null> {
      return loadAssessmentRows(ids);
    },

    r1SessionsAmong(rows) {
      return loadR1SessionIdsAmong(rows);
    },

    async candidates(ids: readonly string[], scope: ScoredScope, roleId: string | null) {
      try {
        const batches = await mapChunks(chunkIds(ids), async (chunk) => {
          const read = await readAllPages<Record<string, unknown>>((from, to) => {
            let q = supabase.from('candidates').select(SCORED_CANDIDATE_COLUMNS).in('id', chunk);
            if (scope.kind === 'owner') q = q.eq('owner_id', scope.ownerId);
            if (roleId) q = q.eq('role_id', roleId);
            return q.order('id', { ascending: true }).range(from, to);
          }, CANDIDATE_MAX_PAGES);
          return read.ok ? read.rows : null;
        }, { stopWhen: (b) => b === null });
        if (batches.some((b) => !b)) return null;
        return (batches as Array<Array<Record<string, unknown>>>).flat();
      } catch {
        return null;
      }
    },

    async jobsOf(ids: readonly string[]) {
      if (ids.length === 0) return new Map();
      try {
        const read = await readCandidateLinkRows(ids);
        if (read.failed || !read.complete) return null;
        return jobMappingByCandidate(read.rows);
      } catch {
        return null;
      }
    },
  };
}
