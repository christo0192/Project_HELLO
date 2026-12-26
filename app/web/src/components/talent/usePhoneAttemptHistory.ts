/**
 * usePhoneAttemptHistory — the candidate's phone-attempt list, loaded once.
 *
 * Its own module (not CandidateOverviewSections.tsx) so that component file
 * keeps exporting only components (react-refresh/only-export-components).
 *
 * The first page goes through the tab's data cache (15 s, like the record; the read writes no audit row):
 * coming back shows the held calls at once. Older pages and `reload` always ask.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { FRESH, queryKeys } from '../../lib/query/keys';
import { forgetAnswer, heldAnswer, readThroughCache } from '../../lib/query/r1';
import { useAppQueryClient, useQueryPrefix } from '../../lib/query/scope';
import type { CandidatePhoneAttempt } from '../../types';

type AttemptPage = Awaited<ReturnType<typeof api.getCandidatePhoneAttempts>>;

/**
 * The attempt list for one candidate, loaded once and shareable.
 *
 * `CandidateDetailPage` renders the list in two places (the Overview rail,
 * and the Review tab's empty state), each mounted only while its tab is open
 * so there is one player on the page. Self-loading copies would refetch
 * `/phone-attempts` on every tab switch; the page calls this hook ONCE and
 * hands the result to both copies. A copy given no `source` loads its own
 * (`enabled` stays true).
 */
export interface PhoneAttemptHistorySource {
  attempts: CandidatePhoneAttempt[] | null;
  nextCursor: string | null;
  error: boolean;
  reload: () => void;
  loadOlder: () => void;
}

export function usePhoneAttemptHistory(candidateId: string, enabled = true): PhoneAttemptHistorySource {
  const app = useAppQueryClient();
  const prefix = useQueryPrefix();
  const key = useMemo(() => queryKeys.candidateSub(prefix, candidateId, 'phone-attempts'), [prefix, candidateId]);
  const held = useCallback(() => (enabled ? heldAnswer<AttemptPage>(app, key) : undefined), [app, key, enabled]);
  const [attempts, setAttempts] = useState<CandidatePhoneAttempt[] | null>(() => held()?.attempts ?? null);
  // Set by an answer only: older pages added while the first page is being read would drop its new calls.
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState(false);
  // A response for a previous candidate (or a superseded reload) is ignored.
  const generation = useRef(0);

  const load = useCallback((before?: string, again = false) => {
    if (!enabled) return;
    const gen = ++generation.current;
    setError(false);
    if (before === undefined) setNextCursor(null);
    // Candidate-scoped embedded hosts can provide a reduced API adapter. The
    // production adapter always has this method; absence is a truthful empty
    // state for those legacy hosts rather than a render failure.
    if (typeof api.getCandidatePhoneAttempts !== 'function') {
      setAttempts([]);
      setNextCursor(null);
      return;
    }
    Promise.resolve()
      .then(() => {
        const read = () => api.getCandidatePhoneAttempts(candidateId, before);
        return before === undefined ? readThroughCache(app, key, read, FRESH.candidate, again) : read();
      })
      .then((result) => {
        if (gen !== generation.current) return;
        setAttempts((current) => before !== undefined && current ? [...current, ...result.attempts] : result.attempts);
        setNextCursor(result.next_cursor);
      })
      .catch((cause: unknown) => {
        // This list is refused with a 404 (not this person's candidate): never paint it on the next visit.
        if ((cause as { status?: unknown } | null)?.status === 404) forgetAnswer(app, key);
        if (gen !== generation.current) return;
        setAttempts(null);
        setError(true);
      });
  }, [app, key, candidateId, enabled]);

  // A different candidate (or the list being switched off) starts from what is
  // held for them, or nothing: never render, or offer to play, the previous
  // candidate's attempts while the next one's fetch is in flight.
  useEffect(() => {
    setAttempts(held()?.attempts ?? null);
    setError(false);
    load();
    return () => { generation.current += 1; };
  }, [held, load]);

  return {
    attempts,
    nextCursor,
    error,
    reload: () => load(undefined, true),
    loadOlder: () => { if (nextCursor) load(nextCursor); },
  };
}
