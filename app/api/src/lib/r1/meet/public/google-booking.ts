/**
 * Private, precommit Google preparation for public booking (D-S06-9..11). Only S05 sends invites.
 * The caller gates this port before construction/use and supplies the REQUEST's monotonic deadline.
 * No DB/queue work occurs here. Never spread a prepared result into an HTTP response.
 *
 * Started calls are awaited, even after admission expires. S03 bounds API calls to 5 seconds here;
 * shared token mints retain their own 10-second bound. Cleanup has a separate admission allowance.
 * These are admission bounds, not a hard wall-clock socket cutoff. Process loss can leave an
 * attendee-free event (or a standalone space, for which the client has no deletion API).
 */
import { randomUUID } from 'node:crypto';
import { getR1MeetGoogle, type R1MeetGoogle } from '../../../../integrations/google/client.js';
import { isGoogleIsoDateTime, type GoogleCalendarEvent } from '../../../../integrations/google/calendar.js';
import { GoogleError } from '../../../../integrations/google/errors.js';
import { GOOGLE_MEET_SPACE_NAME_RE, type GoogleMeetSpace } from '../../../../integrations/google/meet.js';
import { googleMeetCode, normalizeGoogleMeetUrl } from '../../../../integrations/google-meet/url.js';
import { r1MeetGoogleClientLogger } from '../calendar-sync.js';
import type { R1MeetPublicConfig } from '../config.js';
import type { R1MeetLog } from '../recall-actions.js';
import { R1_MEET_PUBLIC_EVENT_SUMMARY } from './invite-copy.js';

export const R1_PUBLIC_GOOGLE_BOOKING = Object.freeze({
  apiTimeoutMs: 5000, maxPollGets: 10, pollIntervalMs: 250, cleanupBudgetMs: 5000,
});
export const R1_PUBLIC_GOOGLE_BOOKING_ALERTS = Object.freeze({
  organizerMismatch: 'r1_meet_public_organizer_mismatch',
  meetNotOpen: 'r1_meet_public_meet_not_open',
  googleAuthFailed: 'r1_meet_public_google_auth_failed',
  setupError: 'r1_meet_public_setup_error',
});
type Category = typeof R1_PUBLIC_GOOGLE_BOOKING_ALERTS[keyof typeof R1_PUBLIC_GOOGLE_BOOKING_ALERTS];
type FailureWord = 'input_invalid' | 'deadline' | 'inactive' | 'event_invalid' | 'organizer_mismatch'
  | 'conference_failed' | 'conference_missing' | 'conference_timeout' | 'link_invalid' | 'link_mismatch'
  | 'space_invalid' | 'space_missing' | 'space_changed' | 'not_open' | 'space_event_conflict';
class PreparationFailure extends Error {
  constructor(readonly word: FailureWord, readonly category: Category = R1_PUBLIC_GOOGLE_BOOKING_ALERTS.setupError) {
    super('r1_public_google_preparation_failed');
  }
}

export interface R1PublicGoogleBookingDeps {
  readonly config: Pick<Extract<R1MeetPublicConfig, { status: 'on' }>, 'google' | 'meetMode'>;
  readonly log: R1MeetLog;
  /** Same monotonic clock/deadline as the HTTP request, including time already spent matching. */
  readonly monotonicNow: () => number;
  readonly deadlineAt: number;
  readonly active: () => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly randomUuid?: () => string;
  /** Tests only: otherwise every invocation uses the shared production token factory. */
  readonly google?: R1MeetGoogle;
  /** Bounded test seams: 1..10 GETs, 0..1000 ms waits, 1..5000 ms cleanup admission. */
  readonly maxPollGets?: number;
  readonly pollIntervalMs?: number;
  readonly cleanupBudgetMs?: number;
}
export interface R1PublicGoogleBookingInput { readonly startAt: string; readonly endAt: string }
export interface R1PublicPreparedGoogleBooking {
  readonly status: 'prepared';
  readonly bookingId: string;
  readonly eventId: string;
  readonly meetUrl: string;
}
export type R1PublicGoogleBookingAnswer = R1PublicPreparedGoogleBooking | { readonly status: 'unavailable' };
const UNAVAILABLE = Object.freeze({ status: 'unavailable' as const });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT_ID = /^[0-9a-f]{32}$/;

// Stable per logger; never pass raw Google records (or vendor objects) to the application logger.
const loggers = new WeakMap<R1MeetLog, ReturnType<typeof r1MeetGoogleClientLogger>>();
function clients(deps: R1PublicGoogleBookingDeps): R1MeetGoogle {
  if (deps.google !== undefined) return deps.google;
  let logger = loggers.get(deps.log);
  if (logger === undefined) { logger = r1MeetGoogleClientLogger(deps.log); loggers.set(deps.log, logger); }
  return getR1MeetGoogle({ settings: deps.config.google, meetMode: deps.config.meetMode,
    timeoutMs: R1_PUBLIC_GOOGLE_BOOKING.apiTimeoutMs, logger });
}
function alert(deps: R1PublicGoogleBookingDeps, error: unknown, cleanup = false): void {
  let category: Category = R1_PUBLIC_GOOGLE_BOOKING_ALERTS.setupError;
  let word = cleanup ? 'cleanup_failed' : 'unexpected';
  let httpStatus: number | null = null;
  if (!cleanup && error instanceof PreparationFailure) { category = error.category; word = error.word; }
  else if (error instanceof GoogleError) {
    if (!cleanup && (error.code === 'auth_revoked' || error.code === 'unauthorized')) category = R1_PUBLIC_GOOGLE_BOOKING_ALERTS.googleAuthFailed;
    word = cleanup ? `cleanup:${error.code}` : error.code;
    httpStatus = error.httpStatus;
  }
  // Logging failure must never skip compensation or replace the primary unavailable result.
  try { deps.log.error({ error_category: category, error_type: word,
    ...(httpStatus === null ? {} : { http_status: httpStatus }) }); } catch { /* metadata only, best effort */ }
}
function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < min || result > max) throw new PreparationFailure('input_invalid');
  return result;
}
function check(deps: R1PublicGoogleBookingDeps): number {
  const now = deps.monotonicNow();
  if (!Number.isFinite(now) || !Number.isFinite(deps.deadlineAt) || now < 0 || now >= deps.deadlineAt) throw new PreparationFailure('deadline');
  if (!deps.active()) throw new PreparationFailure('inactive');
  return deps.deadlineAt - now;
}
function validateEvent(event: GoogleCalendarEvent | null, id: string, input: R1PublicGoogleBookingInput, organizer: string): asserts event is GoogleCalendarEvent {
  if (event === null || typeof event !== 'object' || event.id !== id
    || !['confirmed', 'tentative'].includes(event.status)
    || !Array.isArray(event.attendeeEmails) || event.attendeeEmails.length !== 0
    || !isGoogleIsoDateTime(event.startAt) || !isGoogleIsoDateTime(event.endAt)
    || Date.parse(event.startAt) !== Date.parse(input.startAt) || Date.parse(event.endAt) !== Date.parse(input.endAt)) {
    throw new PreparationFailure('event_invalid');
  }
  if (event.organizerEmail !== organizer) throw new PreparationFailure('organizer_mismatch', R1_PUBLIC_GOOGLE_BOOKING_ALERTS.organizerMismatch);
}
function calendarLink(event: GoogleCalendarEvent): string {
  if (event.conferenceStatus === 'failure') throw new PreparationFailure('conference_failed');
  if (event.conferenceStatus !== 'success') throw new PreparationFailure('conference_missing');
  const url = normalizeGoogleMeetUrl(event.hangoutLink);
  if (url === null) throw new PreparationFailure('link_invalid');
  if (googleMeetCode(url) !== event.conferenceId) throw new PreparationFailure('link_mismatch');
  return url;
}
function validateSpace(space: GoogleMeetSpace | null, url: string, expectedName?: string): asserts space is GoogleMeetSpace {
  const refuse = (word: FailureWord): never => { throw new PreparationFailure(word, R1_PUBLIC_GOOGLE_BOOKING_ALERTS.meetNotOpen); };
  if (space === null) throw new PreparationFailure('space_missing', R1_PUBLIC_GOOGLE_BOOKING_ALERTS.meetNotOpen);
  if (!GOOGLE_MEET_SPACE_NAME_RE.test(space.name)) refuse('space_invalid');
  if (expectedName !== undefined && space.name !== expectedName) refuse('space_changed');
  if (space.meetingCode !== googleMeetCode(url) || normalizeGoogleMeetUrl(space.meetingUri) !== url) refuse('link_mismatch');
}

/**
 * Idempotent event-only compensation with sendUpdates none. The caller MUST establish a definite
 * losing attempt before using this after create was attempted; an empty DB read is not that proof.
 * Cleanup remains allowed after flag-off/deadline. No automatic retry, space deletion or invite.
 */
export async function compensateR1PublicGoogleBooking(deps: R1PublicGoogleBookingDeps, eventId: string): Promise<boolean> {
  try {
    const allowance = bounded(deps.cleanupBudgetMs, R1_PUBLIC_GOOGLE_BOOKING.cleanupBudgetMs, 1, 5000);
    const startedAt = deps.monotonicNow();
    if (!Number.isFinite(startedAt) || startedAt < 0 || !EVENT_ID.test(eventId)) throw new PreparationFailure('input_invalid');
    const google = clients(deps);
    const elapsed = deps.monotonicNow() - startedAt;
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= allowance) throw new PreparationFailure('deadline');
    const result = await google.calendar.deleteEvent(eventId, 'none');
    if (result !== 'deleted' && result !== 'gone') throw new PreparationFailure('event_invalid');
    return true;
  } catch (error) { alert(deps, error, true); return false; }
}

/** Attendee-free preparation only; a failed attempt compensates before returning closed unavailable. */
export async function prepareR1PublicGoogleBooking(deps: R1PublicGoogleBookingDeps, input: R1PublicGoogleBookingInput): Promise<R1PublicGoogleBookingAnswer> {
  let insertedId: string | null = null;
  try {
    check(deps);
    const maxGets = bounded(deps.maxPollGets, R1_PUBLIC_GOOGLE_BOOKING.maxPollGets, 1, 10);
    const waitMs = bounded(deps.pollIntervalMs, R1_PUBLIC_GOOGLE_BOOKING.pollIntervalMs, 0, 1000);
    bounded(deps.cleanupBudgetMs, R1_PUBLIC_GOOGLE_BOOKING.cleanupBudgetMs, 1, 5000);
    if (typeof input !== 'object' || input === null || Object.keys(input).some((key) => key !== 'startAt' && key !== 'endAt')
      || !isGoogleIsoDateTime(input.startAt) || !isGoogleIsoDateTime(input.endAt)
      || Date.parse(input.endAt) - Date.parse(input.startAt) < 30 * 60000
      || Date.parse(input.endAt) - Date.parse(input.startAt) > 60 * 60000
      || !['calendar', 'space'].includes(deps.config.meetMode)) throw new PreparationFailure('input_invalid');
    const bookingId = (deps.randomUuid ?? randomUUID)().toLowerCase();
    if (!UUID.test(bookingId)) throw new PreparationFailure('input_invalid');
    const eventId = bookingId.replace(/-/g, '');
    const google = clients(deps);
    let url: string | null = null;
    let spaceName: string | undefined;
    if (deps.config.meetMode === 'space') {
      check(deps);
      const created = await google.meet.createOpenSpace();
      check(deps);
      url = normalizeGoogleMeetUrl(created?.meetingUri);
      if (url === null) throw new PreparationFailure('link_invalid');
      validateSpace(created, url);
      spaceName = created.name;
    }
    check(deps);
    // From this point even a timeout/malformed/transport-lost answer may have created the event.
    insertedId = eventId;
    let event: GoogleCalendarEvent | null;
    let gets = 0;
    try {
      event = await google.calendar.insertEvent({ id: eventId, bookingId, requestId: bookingId,
        summary: R1_MEET_PUBLIC_EVENT_SUMMARY, description: '', startAt: input.startAt, endAt: input.endAt,
        withConference: deps.config.meetMode === 'calendar', location: url });
    } catch (error) {
      if (!(error instanceof GoogleError) || error.code !== 'already_exists') throw error;
      check(deps);
      event = await google.calendar.getEvent(eventId);
      gets++;
      // The S03 closed event does not expose location. A conflicting space-mode event cannot be
      // proved to contain this newly created space; fail closed rather than adopt an unproven link.
      if (deps.config.meetMode === 'space') throw new PreparationFailure('space_event_conflict');
    }
    check(deps);
    validateEvent(event, eventId, input, deps.config.google.dexEmail);
    if (deps.config.meetMode === 'calendar') {
      while (event.conferenceStatus === 'pending' && gets < maxGets) {
        if (gets > 0 && waitMs > 0) {
          if (check(deps) <= waitMs) throw new PreparationFailure('deadline');
          await deps.sleep(waitMs);
        }
        check(deps);
        event = await google.calendar.getEvent(eventId);
        gets++;
        check(deps);
        validateEvent(event, eventId, input, deps.config.google.dexEmail);
      }
      if (event.conferenceStatus === 'pending') throw new PreparationFailure('conference_timeout');
      url = calendarLink(event);
    } else if (event.hangoutLink !== null && normalizeGoogleMeetUrl(event.hangoutLink) !== url) {
      throw new PreparationFailure('link_mismatch');
    }
    if (url === null) throw new PreparationFailure('link_invalid');
    check(deps);
    let space = await google.meet.getSpace(spaceName ?? googleMeetCode(url)!);
    check(deps);
    validateSpace(space, url, spaceName);
    spaceName = space.name;
    if (space.accessType !== 'OPEN') {
      check(deps);
      const patched = await google.meet.makeSpaceOpen(spaceName);
      check(deps);
      validateSpace(patched, url, spaceName);
      check(deps);
      space = await google.meet.getSpace(spaceName);
      check(deps);
      validateSpace(space, url, spaceName);
    }
    if (space.accessType !== 'OPEN' || space.entryPointAccess !== 'ALL') {
      throw new PreparationFailure('not_open', R1_PUBLIC_GOOGLE_BOOKING_ALERTS.meetNotOpen);
    }
    check(deps);
    return Object.freeze({ status: 'prepared', bookingId, eventId, meetUrl: url });
  } catch (error) {
    alert(deps, error);
    if (insertedId !== null) await compensateR1PublicGoogleBooking(deps, insertedId);
    return UNAVAILABLE;
  }
}
