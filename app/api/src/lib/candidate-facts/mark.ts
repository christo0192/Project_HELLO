/**
 * lib/candidate-facts/mark.ts — mark candidates dirty from the API, where the database cannot.
 *
 * phone_review_marks carries no trigger, on purpose (0171: nothing may stand in the way of writing or
 * erasing a mark), so its only writer, routes/review-marks.ts, calls this after every write and every
 * undo of a phone review mark. candidate-facts-trigger-coverage.test.ts fails if a write site appears
 * without it. The drift check stays the backstop (its stamp covers the marks).
 *
 * Fire and forget: it returns at once, never throws, never delays or fails the request, and does
 * nothing at all while CANDIDATE_LIST_MODE is `legacy` (the drift check catches up when the switch
 * goes on). A failure is logged as a fixed code, never with an id.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLogger } from '../logger.js';
import { supabase } from '../supabase.js';
import { loadCandidateFactsConfig } from './config.js';
import { createCandidateFactsStore } from './store.js';

const logger = createLogger('candidate-facts');

export function markCandidateFactsDirty(candidateIds: ReadonlyArray<string | null | undefined>): void {
  try {
    if (loadCandidateFactsConfig().mode === 'legacy') return;
    const ids = [...new Set(candidateIds.filter((id): id is string => typeof id === 'string' && id !== ''))];
    if (ids.length === 0) return;
    createCandidateFactsStore(supabase as unknown as SupabaseClient).markDirty(ids).catch(() => {
      logger.warn('unknown_event', { error_category: 'candidate_facts_mark', error_type: 'mark_failed' });
    });
  } catch {
    logger.warn('unknown_event', { error_category: 'candidate_facts_mark', error_type: 'mark_threw' });
  }
}
