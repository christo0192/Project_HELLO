/**
 * lib/query/r1.ts — the R1 staff pages on the browser data cache (M045 S14, design 4b and 4d): the R1
 * list (/interviews), one R1 review (/interviews/:roundId), the Meet bookings (/interviews/meet-bookings)
 * and the R1 settings (/admin/r1). Every key is under `areaKeys.r1` (the settings under `areaKeys.admin`),
 * so a write here, or on another page, reaches them by prefix.
 *
 * What each read is (checked in app/api/src):
 *   - `GET /api/interview-rounds` and `POST /api/interview-rounds/search` (the list): write nothing on an
 *     answer (routes/r1.ts answerR1Queue; the search runs the STABLE `r1_queue_search`). FRESH.r1List.
 *   - `GET /api/interview-rounds/:id/review`: AUDITED (routes/r1.ts, `recordAudit` on every answer).
 *     FRESH.audited: read once on every visit, never prefetched, never on focus.
 *   - `GET /api/interview-rounds/:id/integrity`: AUDITED too (routes/r1-integrity-staff.ts, `recordAudit`).
 *   - `GET /api/notes/rounds/:id`: writes nothing (routes/notes.ts). FRESH.r1Review.
 *   - `GET /api/interview-rounds/meet-bookings`: writes nothing (routes/r1-meet-bookings.ts). FRESH.r1List.
 *   - `GET /api/admin/r1/settings`: writes nothing (routes/r1.ts). FRESH.admin.
 *
 * Pages read through two calls (the page passes its own `api.*` call, so the page still names every
 * request it makes, as the structure guards pin). `readOnVisit`: the visit's read, through the cache (a fresh answer costs
 * no request; a read already on its way is joined). `readAgain`: a Retry or a refresh after a write, which
 * always asks, after dropping a read of the same key still on its way (so an answer from before a write can
 * never land after it). Both read with NO observer, so nothing here is ever refetched behind a page's back:
 * not on focus, not by another page's invalidation. An audited read therefore costs exactly the requests the
 * page makes today. `heldAnswer` is what a revisit paints at once while its read runs.
 *
 * The api functions take no abort signal, so a dropped read is ignored, not aborted (api.ts is unchanged).
 * A search is a candidate's name: its answer is never held once the page lets go of it (`gcTime` 0), so it
 * leaves memory with the search box, as it leaves the address bar today. Memory only: nothing persisted.
 */
import type { QueryKey, UseQueryResult } from '@tanstack/react-query';
import { api } from '../../api';
import type { IntegrityRead, IntegrityReview } from '../r1-integrity';
import type { R1MeetBooking, R1MeetBookingsBody, R1MeetBookingsQuery } from '../r1-meet-bookings';
import { r1MeetBookingsPath } from '../r1-meet-bookings';
import type { R1QueueQuery, R1QueueResponse, R1ReviewMark, R1ReviewResponse, R1SettingsResponse } from '../r1-types';
import { areaKeys, FRESH, queryKeys } from './keys';
import type { QueryPrefix } from './keys';
import { cachedAnswer, fetchThroughCache, markOld, useAppQuery, useAppQueryClient, useQueryPrefix } from './scope';
import type { AppQueryClient } from './scope';

/* ── Reading through the cache, imperatively ───────────────────────────── */

/** The answer held for `key`, fresh or not: what a revisit paints at once. Undefined outside the provider. */
export function heldAnswer<T>(app: AppQueryClient, key: QueryKey): T | undefined {
  return cachedAnswer<T>(app, key, 0)?.data;
}

/** The visit's read: a fresh held answer costs no request; otherwise one read (joined with one on its way). */
export function readOnVisit<T>(app: AppQueryClient, key: QueryKey, read: () => Promise<T>, staleTime: number): Promise<T> {
  return fetchThroughCache(app, key, () => read(), { staleTime });
}

/**
 * Read again now (a Retry, after a write): always one request; a read of the key still on its way is dropped.
 * `silent`: whoever waits for the dropped read gets this read's answer, not the old one held before it.
 */
export function readAgain<T>(app: AppQueryClient, key: QueryKey, read: () => Promise<T>, staleTime: number): Promise<T> {
  void app.client.cancelQueries({ queryKey: key, exact: true }, { silent: true });
  return fetchThroughCache(app, key, () => read(), { staleTime, fresh: true });
}

/** `readAgain` when `again`, else `readOnVisit`. */
export function readThroughCache<T>(app: AppQueryClient, key: QueryKey, read: () => Promise<T>, staleTime: number, again: boolean): Promise<T> {
  return again ? readAgain(app, key, read, staleTime) : readOnVisit(app, key, read, staleTime);
}

/** Forget one answer (a read refused or gone: never painted on the next visit). */
export function forgetAnswer({ client, caching }: AppQueryClient, key: QueryKey): void {
  if (caching) client.removeQueries({ queryKey: key, exact: true });
}

const sameKey = (a: QueryKey, b: QueryKey) => JSON.stringify(a) === JSON.stringify(b);

/* ── Keys composed here (each under an area root from keys.ts) ─────────── */

/**
 * The list's request as one canonical string: the query string `api.listR1Queue` sends, plus the search
 * (`q`), which the API takes in a POST body. The list page and the review page's "Not reviewed" read share
 * an answer when they ask the same thing.
 */
export function r1RoundsQueryString({ view, sort, page, pageSize, search, includeDryRuns }: R1QueueQuery): string {
  const params = new URLSearchParams();
  if (view) params.set('view', view);
  if (sort) params.set('sort', sort);
  if (page) params.set('page', String(page));
  if (pageSize) params.set('page_size', String(pageSize));
  if (includeDryRuns) params.set('dry_runs', 'include');
  if (search) params.set('q', search);
  return params.toString();
}

export const r1Keys = {
  /** Every list read (any view, page or search). */
  rounds: (p: QueryPrefix): QueryKey => [...areaKeys.r1(p), 'rounds'],
  list: (p: QueryPrefix, query: R1QueueQuery): QueryKey => queryKeys.r1Rounds(p, r1RoundsQueryString(query)),
  review: (p: QueryPrefix, roundId: string): QueryKey => queryKeys.r1Review(p, roundId),
  integrity: (p: QueryPrefix, roundId: string): QueryKey => [...areaKeys.r1(p), 'integrity', roundId],
  roundNotes: (p: QueryPrefix, roundId: string): QueryKey => [...areaKeys.r1(p), 'round-notes', roundId],
  /** The first page of the Meet bookings for one set of filters (`Load more` pages are not held). */
  meetBookings: (p: QueryPrefix, query: R1MeetBookingsQuery): QueryKey => [
    ...areaKeys.r1(p),
    'meet-bookings',
    r1MeetBookingsPath({ ...query, cursor: null }),
  ],
  settings: (p: QueryPrefix): QueryKey => queryKeys.admin(p, 'r1-settings'),
  /** Whether R1 can be sent now (`GET /api/interview-rounds/availability`, writes nothing), for `R1Section`. */
  availability: (p: QueryPrefix): QueryKey => [...areaKeys.r1(p), 'availability'],
} as const;

/* ── The R1 list ────────────────────────────────────────────────────────── */

/**
 * One page of the list. Kept for FRESH.r1List and read again on a visit once older than that; never read on
 * focus or on reconnect (before the cache a tab switch made no request). A changed view, sort, page or
 * search is a new key, so the page clears its rows while the new answer comes, exactly as today (no
 * previous rows are kept on screen).
 *
 * `retry` is the error panel's Try again: the read's state is put back to "nothing read yet" and it is
 * read again (one request), so the page shows its loading look while it reads, as it did before the cache.
 */
export function useR1Rounds(query: R1QueueQuery): { rounds: UseQueryResult<R1QueueResponse, Error>; retry: () => void } {
  const prefix = useQueryPrefix();
  const cache = useAppQueryClient();
  const queryKey = r1Keys.list(prefix, query);
  const rounds = useAppQuery<R1QueueResponse>(
    {
      queryKey,
      queryFn: () => api.listR1Queue(query),
      staleTime: FRESH.r1List,
      // A search is a candidate's name: not held once nothing shows it.
      ...(query.search ? { gcTime: 0 } : {}),
    },
    cache,
  );
  const retry = () => {
    void cache.client.resetQueries({ queryKey, exact: true });
  };
  return { rounds, retry };
}

/* ── One R1 review (audited) ────────────────────────────────────────────── */

/** The integrity read as the page now shows it (a decision saved on the page put over it). */
export function storeR1Integrity({ client, caching }: AppQueryClient, key: QueryKey, read: IntegrityRead): void {
  if (caching && client.getQueryState(key)) client.setQueryData<IntegrityRead>(key, read);
}

/** A decision saved on the page: the held read carries it, so a revisit paints it. */
export function r1IntegrityDecisionSaved({ client, caching }: AppQueryClient, key: QueryKey, flagId: string, review: IntegrityReview): void {
  if (!caching) return;
  client.setQueryData<IntegrityRead>(key, (held) =>
    held && held.state === 'ready'
      ? {
          ...held,
          attempts: held.attempts.map((entry) => ({
            ...entry,
            flags: entry.flags.map((flag) => (flag.flag_id === flagId ? { ...flag, review } : flag)),
          })),
        }
      : held,
  );
}

export function readR1RoundNotes(app: AppQueryClient, key: QueryKey, roundId: string, again: boolean) {
  return readThroughCache(app, key, () => api.listRoundNotes(roundId), FRESH.r1Review, again);
}

/** Whatever the R1 list and the candidate show about a round: stale, read again on their next visit. */
function roundShownElsewhereChanged({ client }: AppQueryClient, prefix: QueryPrefix, candidateId: string | null) {
  void client.invalidateQueries({ queryKey: r1Keys.rounds(prefix) });
  if (candidateId) void client.invalidateQueries({ queryKey: areaKeys.candidate(prefix, candidateId) });
  void client.invalidateQueries({ queryKey: areaKeys.candidates(prefix) });
  void client.invalidateQueries({ queryKey: areaKeys.dashboard(prefix) });
}

/**
 * Marked reviewed or unmarked (PUT / DELETE /api/review-marks/r1/:id): the held review carries the mark
 * the page now shows, and every list, the candidate and the Dashboard read again on their next visit
 * (design 4d). The review itself is not read again: the page shows the mark the write answered, as today.
 */
export function r1ReviewMarked(app: AppQueryClient, prefix: QueryPrefix, roundId: string, candidateId: string | null, mark: R1ReviewMark | null): void {
  if (!app.caching) return;
  app.client.setQueryData<R1ReviewResponse>(r1Keys.review(prefix, roundId), (held) =>
    held ? { ...held, round: { ...held.round, review_mark: mark } } : held,
  );
  roundShownElsewhereChanged(app, prefix, candidateId);
}

/** A pending rejection cancelled (or the attempt failed and the round may have moved): the page reads the review again itself. */
export function r1RoundChanged(app: AppQueryClient, prefix: QueryPrefix, candidateId: string | null): void {
  if (!app.caching) return;
  roundShownElsewhereChanged(app, prefix, candidateId);
}

/** A note added on the review (POST /api/notes): this round's notes and the candidate's notes are read again next time. */
export function r1NoteAdded({ client, caching }: AppQueryClient, prefix: QueryPrefix, roundId: string, candidateId: string): void {
  if (!caching) return;
  void client.invalidateQueries({ queryKey: r1Keys.roundNotes(prefix, roundId) });
  void client.invalidateQueries({ queryKey: queryKeys.candidateSub(prefix, candidateId, 'notes') });
}

/* ── Meet bookings ──────────────────────────────────────────────────────── */

/**
 * A staff-trial mark changed (PUT .../staff-trial): the held first page carries the row the write
 * answered, and nothing is read now (the list must not move, as today); every other R1 answer and the
 * candidate are read again on their next visit.
 */
export function r1MeetStaffTrialChanged({ client, caching }: AppQueryClient, prefix: QueryPrefix, key: QueryKey, updated: R1MeetBooking): void {
  if (!caching) return;
  void client.invalidateQueries({ queryKey: areaKeys.r1(prefix), refetchType: 'none' });
  if (updated.candidate_id) void client.invalidateQueries({ queryKey: areaKeys.candidate(prefix, updated.candidate_id), refetchType: 'none' });
  // After the invalidation, so the page's own list is held as it now shows (and still read again next visit).
  client.setQueryData<R1MeetBookingsBody>(key, (held) =>
    held ? { ...held, bookings: held.bookings.map((row) => (row.id === updated.id ? updated : row)) } : held,
  );
  void client.invalidateQueries({ queryKey: key, exact: true, refetchType: 'none' });
}

/* ── R1 settings (admin) ────────────────────────────────────────────────── */

/**
 * A save landed (main form, reading or integrity checks): the held settings are the row the page now shows,
 * so a revisit paints it, and every other admin read (Mission Control's R1 snapshot among them) is read
 * again on its next visit. The settings key itself is not read again: the page already shows the answer.
 */
export function r1SettingsSaved({ client, caching }: AppQueryClient, prefix: QueryPrefix, saved: R1SettingsResponse): void {
  if (!caching) return;
  const key = r1Keys.settings(prefix);
  client.setQueryData<R1SettingsResponse>(key, saved);
  void client.invalidateQueries({ queryKey: areaKeys.admin(prefix), predicate: (query) => !sameKey(query.queryKey, key) });
  // A pause, a limit or the switch decides whether R1 can be sent.
  markOld(client, r1Keys.availability(prefix));
}
