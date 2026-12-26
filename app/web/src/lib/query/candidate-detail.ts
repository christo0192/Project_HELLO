/**
 * lib/query/candidate-detail.ts — a candidate's page through the data cache (M045 S14, design 4b-4e).
 *
 * Reads (every one checked in app/api/src):
 *   - `GET /api/candidates/:id`                 unaudited: fresh 15 s, prefetched from a Candidates row
 *                                                (design 4c).
 *   - `GET /api/candidates/:id/ashby-workflow`  unaudited: fresh 15 s.
 *   - `GET /api/candidates/:id/hiku-review`     unaudited: fresh 15 s (admins, phone tab only; M047).
 *   - `GET /api/notes?candidate_id`             unaudited: fresh 15 s.
 *   - `GET /api/appeals?candidate_id`           unaudited: fresh 15 s.
 *   None is read again on window focus or on reconnect (as before the cache, a tab switch asks nothing);
 *   a revisit paints the held answer and reads again when it is stale.
 *   - `GET /api/candidates/:id/phone-cycles`    AUDITED (a `resource.read` row per read): fresh 0, so it
 *                                                is read on every visit as today (one audit row per real
 *                                                view), shown from the cache while it reads; never on
 *                                                focus, never prefetched.
 * The call list (`/phone-attempts`, first page, `usePhoneAttemptHistory`) and the R1 rounds (`R1Section`)
 * read through the cache imperatively, from their own files: unaudited, fresh 15 s, under this candidate's key.
 *
 * Every key holds EXACTLY what the `api.*` function answered (pages that share a key share one answer);
 * the component picks what it shows. The one exception: an answer of undefined (a malformed adapter) is
 * held as null, because the cache cannot hold undefined; the page treats it as it treated an unread value
 * before (still loading).
 */
import { queryOptions } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import type { AppealListResponse, AshbyCandidateWorkflowResponse, CandidateDetail, HikuReviewResponse, NoteListResponse, PhoneScreeningsResponse } from '../../types';
import { areaKeys, FRESH, queryKeys } from './keys';
import type { QueryPrefix } from './keys';
import { useAppQuery, useQueryPrefix } from './scope';
import type { AppQueryClient } from './scope';

/** `GET /api/candidates/:id`, as the page and the row prefetch both read it (one key, one shape). */
export function candidateQueryOptions(prefix: QueryPrefix, candidateId: string) {
  return queryOptions<CandidateDetail | null, Error>({
    queryKey: queryKeys.candidate(prefix, candidateId),
    queryFn: async () => (await api.getCandidate(candidateId)) ?? null,
    staleTime: FRESH.candidate,
  });
}

/** The candidate's record (`cache`: the page's client, which also writes this key; see scope.ts). */
export function useCandidateDetailQuery(candidateId: string | undefined, cache?: AppQueryClient) {
  const prefix = useQueryPrefix();
  return useAppQuery<CandidateDetail | null>(
    {
      ...candidateQueryOptions(prefix, candidateId ?? ''),
      enabled: Boolean(candidateId),
    },
    cache,
  );
}

/**
 * The Ashby workflow card's read. GUARDED as the page always was: an adapter without the endpoint
 * answers `null` ("unsupported"), never a crash.
 */
export function useCandidateAshbyWorkflowQuery(candidateId: string | undefined) {
  const prefix = useQueryPrefix();
  return useAppQuery<AshbyCandidateWorkflowResponse | null>({
    queryKey: queryKeys.candidateSub(prefix, candidateId ?? '', 'ashby-workflow'),
    queryFn: async () =>
      typeof api.getCandidateAshbyWorkflow === 'function' ? ((await api.getCandidateAshbyWorkflow(candidateId ?? '')) ?? null) : null,
    staleTime: FRESH.candidate,
    enabled: Boolean(candidateId),
  });
}

/**
 * Hiku's own review of the phone screening call (M047). Unaudited: fresh 15 s, never on focus. Read only when
 * `enabled` (an admin or an interviewer, with the phone screening tab open); a 404
 * (the reviews switch is off, or the candidate is not visible) is an error the panel treats as "nothing to show".
 */
export function useCandidateHikuReviewQuery(candidateId: string | undefined, enabled: boolean) {
  const prefix = useQueryPrefix();
  return useAppQuery<HikuReviewResponse | null>({
    queryKey: queryKeys.candidateSub(prefix, candidateId ?? '', 'hiku-review'),
    queryFn: async () => (await api.getCandidateHikuReview(candidateId ?? '')) ?? null,
    staleTime: FRESH.candidate,
    enabled: Boolean(candidateId) && enabled,
  });
}

/** The Profile tab's notes (`cache`: the section's client, which also re-reads this key). */
export function useCandidateNotesQuery(candidateId: string, cache?: AppQueryClient) {
  const prefix = useQueryPrefix();
  return useAppQuery<NoteListResponse | null>(
    {
      queryKey: queryKeys.candidateSub(prefix, candidateId, 'notes'),
      queryFn: async () => (await api.listNotes(candidateId)) ?? null,
      staleTime: FRESH.candidate,
    },
    cache,
  );
}

/** The Profile tab's appeals. */
export function useCandidateAppealsQuery(candidateId: string) {
  const prefix = useQueryPrefix();
  return useAppQuery<AppealListResponse | null>({
    queryKey: queryKeys.candidateSub(prefix, candidateId, 'appeals'),
    queryFn: async () => (await api.listAppeals(candidateId)) ?? null,
    staleTime: FRESH.candidate,
  });
}

/** The phone cycle card's read: AUDITED, so read on every visit and never on focus (see above). */
export function useCandidatePhoneCyclesQuery(candidateId: string) {
  const prefix = useQueryPrefix();
  return useAppQuery<PhoneScreeningsResponse | null>({
    queryKey: queryKeys.candidateSub(prefix, candidateId, 'phone-cycles'),
    queryFn: async () => (await api.getCandidatePhoneScreenings(candidateId)) ?? null,
    staleTime: FRESH.audited,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/**
 * After a write on this candidate's phone cycle (call request, re-screen, booking, move, cancel, release,
 * number check), design 4d: the record, the call list and every Candidates list read are marked stale, so
 * the next visit reads them again. Nothing is read again now: the page re-reads the card as it always did, and
 * the header keeps what it shows until the next visit, as before the cache.
 */
export function markCandidateWritten(client: QueryClient, prefix: QueryPrefix, candidateId: string): void {
  void client.invalidateQueries({ queryKey: queryKeys.candidate(prefix, candidateId), exact: true, refetchType: 'none' });
  void client.invalidateQueries({ queryKey: queryKeys.candidateSub(prefix, candidateId, 'phone-attempts'), refetchType: 'none' });
  void client.invalidateQueries({ queryKey: areaKeys.candidates(prefix), refetchType: 'none' });
  void client.invalidateQueries({ queryKey: areaKeys.dashboard(prefix), refetchType: 'none' });
}

/**
 * After a review mark or unmark (design 4d): the record already holds the API's answer (the page puts it
 * there); every Candidates list read, their counts, "next not reviewed" and the Dashboard are marked
 * stale, so the next visit reads them again.
 */
export function markReviewMarkWritten(client: QueryClient, prefix: QueryPrefix): void {
  void client.invalidateQueries({ queryKey: areaKeys.candidates(prefix), refetchType: 'none' });
  void client.invalidateQueries({ queryKey: areaKeys.dashboard(prefix), refetchType: 'none' });
}
