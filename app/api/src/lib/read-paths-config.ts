/**
 * M045 S13: two read paths that move work into SQL (migration 0185), each behind its own switch.
 *
 * Both default to the read the API made before 0185, so an unset or unknown value changes nothing.
 * The way back from `sql` is to unset the variable (or set it to anything else). Read lazily on each
 * request, never by env.ts, and never throws.
 *
 *   R1_QUEUE_SEARCH_MODE       scan (default) | sql
 *     scan  POST /api/interview-rounds/search reads every round of its view, 1,000 a page, and
 *           matches the name in TypeScript (lib/r1/queue.ts).
 *     sql   one call of `r1_queue_search` narrows the view to a superset of the matches in SQL; the
 *           same TypeScript match is applied to that list, which is paged here, and the page's rows
 *           are read by id through the same filters. A failed call falls back to `scan`.
 *
 *   CANDIDATE_WORD_COUNT_MODE  turns (default) | sql
 *     turns GET /api/candidates/:id transfers every non-gate transcript turn of the candidate's
 *           sessions, 500 a round trip, to count the candidate's words in TypeScript.
 *     sql   one call of `candidate_session_word_counts` returns the counts. A failed call falls back
 *           to `turns`.
 */

function modeOf(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export type R1QueueSearchMode = 'scan' | 'sql';

export function r1QueueSearchMode(source: NodeJS.ProcessEnv = process.env): R1QueueSearchMode {
  const raw: unknown = source === process.env ? process.env.R1_QUEUE_SEARCH_MODE : source?.R1_QUEUE_SEARCH_MODE;
  return modeOf(raw) === 'sql' ? 'sql' : 'scan';
}

export type CandidateWordCountMode = 'turns' | 'sql';

export function candidateWordCountMode(source: NodeJS.ProcessEnv = process.env): CandidateWordCountMode {
  const raw: unknown = source === process.env ? process.env.CANDIDATE_WORD_COUNT_MODE : source?.CANDIDATE_WORD_COUNT_MODE;
  return modeOf(raw) === 'sql' ? 'sql' : 'turns';
}
