/**
 * lib/query/phone-calendar.ts — the Phone calendar's cache keys beyond keys.ts, and what its writes
 * mark stale (M045 S14, design 4d).
 *
 * The page's reads are written in the page itself (pages/PhoneCalendarPage.tsx: the phone surface's
 * source guard pins which `api.*` calls it makes): the week (`queryKeys.phoneCalendar`, AUDITED, read on
 * every visit) and the Agent picker's names (the shared `queryKeys.roles`, 5 minutes). The booking
 * form's legacy candidate list is the shared `queryKeys.candidateList(prefix, null)`.
 */
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { areaKeys } from './keys';
import type { QueryPrefix } from './keys';

/** Every phone calendar week (this page's weeks and the Dashboard's seven-day schedule), not the halt switch. */
export function phoneCalendarRoot(prefix: QueryPrefix): QueryKey {
  return [...areaKeys.phone(prefix), 'calendar'];
}

/**
 * After a booking, a reschedule or a cancellation (and after a refusal that says the view is stale,
 * where the write may have gone through): every calendar week, the candidate's record and sub-reads,
 * every Candidates list read and every Dashboard read are marked stale. None is read here
 * (`refetchType: 'none'`): the page reads its own week again itself, once, and every other page reads
 * what it shows on its next visit. Reading them here would add requests (two of them audited) the page
 * never made before, and a second read of the week on screen.
 */
export function invalidateAfterPhoneWrite(client: QueryClient, prefix: QueryPrefix, candidateId: string | null): void {
  const stale = (queryKey: QueryKey) => void client.invalidateQueries({ queryKey, refetchType: 'none' });
  stale(phoneCalendarRoot(prefix));
  stale(areaKeys.candidates(prefix));
  stale(areaKeys.dashboard(prefix));
  if (candidateId) stale(areaKeys.candidate(prefix, candidateId));
}
