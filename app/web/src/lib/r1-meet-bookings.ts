/**
 * The Meet bookings client (M034 S10, dark): `GET /api/interview-rounds/meet-bookings` as
 * app/api/src/lib/r1/meet/bookings-read.ts answers it, the words the page says about a booking and
 * what its address means. Pure: no React, no DOM, no clock. The request itself is
 * `api.listR1MeetBookings`.
 *
 * Invariants:
 *   - The server decides whether Meet is on. While it is off the answer is `meet_enabled: false`,
 *     and that always reads as an empty page here, whatever came with it.
 *   - A row is copied field by field, exactly the eleven fields of the contract. A field the API should
 *     never send (a Meet URL, a bot id, an attester) cannot reach the page through this file.
 *   - A body that is not in the contract shape is refused whole as `r1_meet_bookings_malformed`.
 *     A status or reason this file does not know is not malformed: an API ahead of this page keeps
 *     its row, in words that never print the code (D-S10-10).
 *   - A booking's source (M035) is not like that: it is required and one of its two values, so an
 *     absent one, or any other, refuses the page.
 *   - A source reads as one of two plain words, "Ashby" or "Public link", never its code (M035 S08).
 *   - A reason reads the same for both sources but one: a public booking was never in Ashby, so one
 *     cancelled with `cancelled` says the Ashby application is no longer active (S05's pre-slot
 *     re-check, the only path that cancels a public booking with that reason).
 *   - The public booking link the staff page offers is the page's own origin plus `/book`, the one
 *     public booking page. It is never a manage path, a token or a Meet link.
 *   - Every word that names the interviewer says Lexy.
 *   - Every day and time is India time, named at each conversion (`ist-datetime`), never the host's.
 *
 * `r1-meet-bookings.test.ts` compares the three vocabularies and the eleven fields with openapi.yaml,
 * so a change on the API side goes red there.
 */

import type { TagTone } from '../components/design/Tag';
import { ApiError } from './api-client';
import { NOT_AVAILABLE, formatDateTime } from './datetime';
import {
  IST_TIME_ZONE,
  addIstDays,
  formatIstDayLabel,
  formatIstTime,
  formatIstTimeRange,
  isIstDate,
  istDateOf,
  istDayStartUtcIso,
} from './ist-datetime';
import type { IstDate } from './ist-datetime';
import {
  R1_MEET_BOOKING_SOURCES,
  R1_MEET_BOOKING_STATUSES,
  R1_MEET_BOOKING_VIDEO_SOURCES,
} from './r1-meet-bookings-types';
import type {
  R1MeetBooking,
  R1MeetBookingReason,
  R1MeetBookingSource,
  R1MeetBookingStatus,
  R1MeetBookingVideoSource,
  R1MeetBookingsBody,
  R1MeetBookingsQuery,
} from './r1-meet-bookings-types';
import { R1_BOOK_PATH } from './r1/r1-book-link';

// The wire shapes live in a module with no runtime import, so the e2e harness can type its fixture
// against them; every caller keeps reading them from here.
export {
  R1_MEET_BOOKING_REASONS,
  R1_MEET_BOOKING_SOURCES,
  R1_MEET_BOOKING_STATUSES,
  R1_MEET_BOOKING_VIDEO_SOURCES,
} from './r1-meet-bookings-types';
export type {
  R1MeetBooking,
  R1MeetBookingReason,
  R1MeetBookingSource,
  R1MeetBookingStatus,
  R1MeetBookingVideoSource,
  R1MeetBookingsBody,
  R1MeetBookingsQuery,
} from './r1-meet-bookings-types';

export const R1_MEET_BOOKINGS_PATH = '/api/interview-rounds/meet-bookings';

/** The read's path. The API refuses any parameter it does not know, so nothing else is ever sent. */
export function r1MeetBookingsPath(query: R1MeetBookingsQuery = {}): string {
  const params = new URLSearchParams();
  if (query.status) params.set('status', query.status);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.cursor) params.set('cursor', query.cursor);
  const search = params.toString();
  return search ? `${R1_MEET_BOOKINGS_PATH}?${search}` : R1_MEET_BOOKINGS_PATH;
}

/** The staff-trial marker's path (M044 S01, interviewer and up): PUT `{ staff_trial }` there. */
export function r1MeetStaffTrialPath(bookingId: string): string {
  return `${R1_MEET_BOOKINGS_PATH}/${encodeURIComponent(bookingId)}/staff-trial`;
}

/** The body of that PUT, exactly what the API takes. */
export function r1MeetStaffTrialBody(staffTrial: boolean): string {
  return JSON.stringify({ staff_trial: staffTrial === true });
}

/* ── The strict reader ────────────────────────────────────────────── */

const MALFORMED = 'r1_meet_bookings_malformed';

function malformed(): never {
  throw new ApiError(MALFORMED, 200, MALFORMED);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** With its zone: `Date.parse` alone would read a zoneless time in the viewer's own zone. */
const ZONED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const isUuidOrNull = (value: unknown): value is string | null => value === null || isUuid(value);
const isInstant = (value: unknown): value is string =>
  typeof value === 'string' && ZONED_INSTANT.test(value) && !Number.isNaN(Date.parse(value));
const isWholeNumber = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
/** Exactly one of the two, by value: no case folding, and nothing inherited from a prototype. */
const isSource = (value: unknown): value is R1MeetBookingSource =>
  R1_MEET_BOOKING_SOURCES.some((source) => source === value);
const isVideoSource = (value: unknown): value is R1MeetBookingVideoSource =>
  R1_MEET_BOOKING_VIDEO_SOURCES.some((source) => source === value);

function readBooking(row: unknown): R1MeetBooking {
  if (!isRecord(row)) malformed();
  const { id, candidate_id, round_id, status, reason, start_at, end_at, created_at, updated_at, version, source } = row;
  if (!isUuid(id) || !isUuidOrNull(candidate_id) || !isUuidOrNull(round_id)) malformed();
  if (!isText(status) || !isText(reason)) malformed();
  if (!isInstant(start_at) || !isInstant(end_at) || !isInstant(created_at) || !isInstant(updated_at)) malformed();
  if (!isWholeNumber(version)) malformed();
  if (!isSource(source)) malformed();
  // M044 S01. Absent (an API older than this page) reads as not said; present, it must be its type.
  const { staff_trial: staffTrial, video_source: videoSource } = row;
  if (staffTrial !== undefined && typeof staffTrial !== 'boolean') malformed();
  if (videoSource !== undefined && videoSource !== null && typeof videoSource !== 'string') malformed();
  return {
    id,
    candidate_id,
    round_id,
    status,
    reason,
    start_at,
    end_at,
    created_at,
    updated_at,
    version,
    source,
    staff_trial: staffTrial === undefined ? null : staffTrial,
    video_source: isVideoSource(videoSource) ? videoSource : null,
  };
}

/** The staff-trial PUT's answer: the booking now, and whether its scheduled bot was replaced. */
export interface R1MeetStaffTrialAnswer {
  booking: R1MeetBooking;
  bot_replaced: boolean;
}

/**
 * The answer of the staff-trial PUT (M044 S01): the booking as it is now, read like a row of the list,
 * and `bot_replaced` (absent = false), or `r1_meet_bookings_malformed`. `changed` is not needed here.
 */
export function readR1MeetStaffTrialAnswer(body: unknown): R1MeetStaffTrialAnswer {
  const booking = readBooking(body);
  if (booking.staff_trial === null) malformed();
  const replaced = (body as { bot_replaced?: unknown }).bot_replaced;
  if (replaced !== undefined && typeof replaced !== 'boolean') malformed();
  return { booking, bot_replaced: replaced === true };
}

/**
 * The page, or `r1_meet_bookings_malformed`. One bad row refuses the page: the API never sends a page
 * that silently drops a booking, and this does not make one. The off answer is decided on the frame
 * alone, so a row that came with it is not even read.
 */
export function readR1MeetBookings(body: unknown): R1MeetBookingsBody {
  if (!isRecord(body)) malformed();
  const { meet_enabled, bookings, next_cursor } = body;
  if (typeof meet_enabled !== 'boolean' || !Array.isArray(bookings)) malformed();
  if (next_cursor !== null && !isText(next_cursor)) malformed();
  if (!meet_enabled) return { meet_enabled: false, bookings: [], next_cursor: null };
  return { meet_enabled: true, bookings: (bookings as unknown[]).map(readBooking), next_cursor };
}

/* ── The words ────────────────────────────────────────────────────── */

export interface MeetBookingTerm {
  label: string;
  tone: TagTone;
}

const STATUS_TERM: Readonly<Record<R1MeetBookingStatus, MeetBookingTerm>> = {
  pending: { label: 'Booked', tone: 'moving' },
  unmatched_application: { label: 'No matching candidate', tone: 'unresolved' },
  unmapped_scheduler: { label: 'Scheduler not matched', tone: 'unresolved' },
  blocked: { label: 'Blocked', tone: 'unresolved' },
  bot_scheduled: { label: 'Lexy scheduled', tone: 'moving' },
  bot_joining: { label: 'Lexy joining', tone: 'moving' },
  human_present: { label: 'Someone has joined', tone: 'moving' },
  in_call: { label: 'Interview in progress', tone: 'moving' },
  completed: { label: 'Completed', tone: 'ready' },
  cancelled: { label: 'Cancelled', tone: 'closed' },
  // Nobody on our side failed (a no-show, a second person): unfinished, as on every other screen.
  failed: { label: 'Not completed', tone: 'unresolved' },
  drained: { label: 'Stopped', tone: 'closed' },
};

/** The two ways a booking fails that are a fault on our side, so the only ones that say Failed. */
const OUR_FAULT: ReadonlySet<string> = new Set<R1MeetBookingReason>(['bot_create_failed', 'bot_fatal']);
const FAILED_TERM: MeetBookingTerm = { label: 'Failed', tone: 'negative' };
const UNKNOWN_TERM: MeetBookingTerm = { label: 'Not recognised', tone: 'neutral' };

const isMeetStatus = (value: unknown): value is R1MeetBookingStatus =>
  typeof value === 'string' && Object.hasOwn(STATUS_TERM, value);

/** A booking's status word and its family. An unknown status has no meaning, and its code stays off the page. */
export function meetBookingTerm(status: string, reason?: string): MeetBookingTerm {
  if (!isMeetStatus(status)) return UNKNOWN_TERM;
  if (status === 'failed' && reason !== undefined && OUR_FAULT.has(reason)) return FAILED_TERM;
  return STATUS_TERM[status];
}

const REASON_TEXT: Readonly<Record<R1MeetBookingReason, string | null>> = {
  dex_absent: 'Lexy is no longer an interviewer in Ashby.',
  cancelled: 'Cancelled in Ashby.',
  in_past: 'The slot had already started.',
  not_scheduled: 'Ashby does not show this interview as scheduled.',
  no_attester: 'Ashby does not say who scheduled this interview.',
  no_meet_link: 'Ashby has no Google Meet link for this interview.',
  // Nothing is in the way, so there is nothing to say.
  eligible: null,
  application_unknown: 'The Ashby application is not linked to a candidate in HIKU yet.',
  application_terminal: 'The Ashby application has ended.',
  scheduler_unmapped: 'The person who scheduled it in Ashby has no HIKU account.',
  created_by_unknown: 'The HIKU account for this booking could not be found.',
  disabled: 'R1 is switched off.',
  paused: 'R1 is paused.',
  candidate_ineligible: 'This candidate is not eligible for R1.',
  role_not_configured: 'The Sales Program Advisor role has not been set up yet.',
  round_active: 'The candidate already has an R1 round open.',
  phone_engagement_active: 'A phone screening is in progress or scheduled for this candidate.',
  phone_assessment_pending: 'The candidate’s phone screening is still being scored.',
  capacity_exhausted: 'This month’s R1 allowance is used up.',
  consent_template_unavailable: 'No active R1 notice is available.',
  slot_too_far: 'The slot is too far ahead to set up yet.',
  bot_cap_reached: 'The daily limit of Meet interviews was reached for that day.',
  bot_create_failed: 'The meeting bot could not be set up.',
  bot_fatal: 'The meeting bot stopped with an error.',
  event_removed: 'The interview was removed in Ashby.',
  round_cancelled: 'The R1 round was cancelled in HIKU.',
  round_expired: 'The R1 round expired first.',
  no_show: 'No one joined the meeting in time.',
  admission_refused: 'R1 did not let the interview start.',
  multiple_humans: 'More than one person was in the meeting.',
  attempt_settled: 'The interview has ended.',
  flag_off: 'Google Meet interviews were turned off.',
  candidate_cancelled: 'The candidate cancelled it with the link in their calendar invite.',
  invite_undeliverable: 'Lexy’s calendar invite could not be sent to the candidate.',
  media_off: 'Lexy ended the interview because the candidate’s camera or microphone stayed off.',
};

// A public booking was never in Ashby, so "Cancelled in Ashby." would be false for it. S05's pre-slot
// re-check is the only path that cancels a public booking with reason `cancelled`: its Ashby
// application is no longer Active. Every other reason reads the same for both sources.
const PUBLIC_REASON_TEXT: Readonly<Partial<Record<R1MeetBookingReason, string>>> = {
  cancelled: 'Cancelled because the Ashby application is no longer active.',
};

/**
 * Why a booking is where it is, or null when there is nothing to say. Never the reason's code. The
 * source is required, so no caller can forget that one reason reads differently for a public booking.
 */
export function meetBookingReasonText(reason: string, source: R1MeetBookingSource): string | null {
  const publicWords =
    source === 'public_page' && Object.hasOwn(PUBLIC_REASON_TEXT, reason)
      ? PUBLIC_REASON_TEXT[reason as R1MeetBookingReason]
      : undefined;
  if (publicWords !== undefined) return publicWords;
  return Object.hasOwn(REASON_TEXT, reason)
    ? REASON_TEXT[reason as R1MeetBookingReason]
    : 'This page does not know the reason.';
}

const SOURCE_TEXT: Readonly<Record<R1MeetBookingSource, string>> = { ashby: 'Ashby', public_page: 'Public link' };

/** Where a booking came from, in words. The reader admits only the two sources; anything else never prints its code. */
export function meetBookingSourceText(source: R1MeetBookingSource): string {
  return Object.hasOwn(SOURCE_TEXT, source) ? SOURCE_TEXT[source] : 'Not recognised';
}

/* ── The staff-trial marker (M044 S01, interviewer and up) ───────────────── */

/** The statuses in which a booking has no interview bot yet: the marker is simply stored. */
export const R1_MEET_STAFF_TRIAL_OPEN_STATUSES: readonly string[] = [
  'pending',
  'unmatched_application',
  'unmapped_scheduler',
  'blocked',
];

/**
 * How close to the slot a scheduled bot can no longer be replaced: the API's default (the public move's
 * cutoff, R1_MEET_PUBLIC_MANAGE_CUTOFF_MINUTES). The API decides; this only keeps the switch from
 * offering a change it would refuse. A refusal for any other reason is still said after the click.
 */
export const R1_MEET_STAFF_TRIAL_CUTOFF_MS = 30 * 60 * 1000;

/**
 * Whether the marker can change now, from the page's point of view:
 *   open       no bot yet: the marker is stored;
 *   scheduled  the bot is scheduled and not yet due: the API may replace it (under the staff setting);
 *   locked     with the plain reason the switch is disabled for;
 *   unknown    the API did not say what the marker is: no switch at all.
 */
export type MeetStaffTrialState =
  | { readonly kind: 'open' }
  | { readonly kind: 'scheduled' }
  | { readonly kind: 'locked'; readonly reason: string }
  | { readonly kind: 'unknown' };

const STARTED: ReadonlySet<string> = new Set(['bot_joining', 'human_present', 'in_call']);
const FINISHED: ReadonlySet<string> = new Set(['completed', 'cancelled', 'failed', 'drained']);

export function meetStaffTrialState(
  booking: Pick<R1MeetBooking, 'status' | 'staff_trial' | 'start_at'>,
  nowMs: number,
): MeetStaffTrialState {
  if (booking.staff_trial === null) return { kind: 'unknown' };
  if (R1_MEET_STAFF_TRIAL_OPEN_STATUSES.includes(booking.status)) return { kind: 'open' };
  if (booking.status === 'bot_scheduled') {
    return nowMs >= Date.parse(booking.start_at) - R1_MEET_STAFF_TRIAL_CUTOFF_MS
      ? { kind: 'locked', reason: 'The interview is about to start.' }
      : { kind: 'scheduled' };
  }
  if (STARTED.has(booking.status)) return { kind: 'locked', reason: 'The interview has started.' };
  if (FINISHED.has(booking.status)) return { kind: 'locked', reason: 'This booking is finished.' };
  return { kind: 'locked', reason: 'This booking cannot change now.' };
}

/** What the booking's bot records, in words, or null when nothing is said. */
export function meetVideoSourceText(videoSource: R1MeetBookingVideoSource | null): string | null {
  if (videoSource === 'candidate') return 'Video shows the candidate only';
  if (videoSource === 'speaker') return 'Video shows the usual speaker view';
  return null;
}

/** Why a staff-trial change was refused, by HTTP status, or null for the general words. */
export function meetStaffTrialRefusalText(status: number): string | null {
  if (status === 409) return 'This can no longer change: the interview bot is on its way or the interview is about to start.';
  if (status === 403) return 'Only admins can change this.';
  if (status === 404) return 'This booking is no longer available.';
  return null;
}

/** The status filter. `failed` covers both of its words, so its option says both. */
export const R1_MEET_STATUS_OPTIONS: ReadonlyArray<{ value: R1MeetBookingStatus | ''; label: string }> = [
  { value: '', label: 'Any status' },
  ...R1_MEET_BOOKING_STATUSES.map((value) => ({
    value,
    label: value === 'failed' ? 'Not completed or failed' : STATUS_TERM[value].label,
  })),
];

/* ── The public booking link ──────────────────────────────────────── */

/**
 * The one public booking page's address, as the staff page's card shows it for the Ashby email
 * template: this page's own origin plus `/book`. Never a manage path, a token or a Meet link.
 */
export function meetPublicBookingUrl(origin: string): string {
  return `${origin}${R1_BOOK_PATH}`;
}

/* ── The times ────────────────────────────────────────────────────── */

export interface MeetBookingSlot {
  day: string;
  time: string;
  /**
   * Both, for a link's own name, with the range said with "to": a screen reader announces an en dash as a
   * pause or not at all, which would turn the slot into two bare times (as `formatIstBandLabel` says).
   */
  text: string;
}

/** `Tue 24 Nov 2026`: the year too, since a booking can be months away on either side. */
function dayWithYear(date: IstDate | null): string {
  const label = formatIstDayLabel(date ?? '');
  return isIstDate(date) ? `${label} ${date.slice(0, 4)}` : label;
}

/** A booking's slot in India time. A slot that crosses midnight there names the day it ends on. */
export function meetBookingSlot(startIso: string, endIso: string): MeetBookingSlot {
  const startDate = istDateOf(startIso);
  const endDate = istDateOf(endIso);
  const day = dayWithYear(startDate);
  const crossesMidnight = startDate !== null && endDate !== null && startDate !== endDate;
  const time = crossesMidnight
    ? `${formatIstTime(startIso)} to ${dayWithYear(endDate)}, ${formatIstTime(endIso)}`
    : formatIstTimeRange(startIso, endIso);
  // `formatIstTimeRange` joins its two times with its one en dash; the eye keeps it, the name says "to".
  const spoken = crossesMidnight ? time : time.replace('–', ' to ');
  return { day, time, text: `${day}, ${spoken}` };
}

const STAMP: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: IST_TIME_ZONE,
};

/** When a booking was made or last changed, in India time. One shared formatter, as it runs per row. */
export function meetBookingStamp(iso: string): string {
  const text = formatDateTime(iso, STAMP);
  return text === NOT_AVAILABLE ? text : `${text} IST`;
}

/* ── The address ──────────────────────────────────────────────────── */

/** What the page is showing. Days are India days, and To includes its own day. */
export interface MeetFilters {
  status: R1MeetBookingStatus | null;
  from: IstDate | null;
  to: IstDate | null;
}

/**
 * The days a filter may hold. The end matters: the day after 9999-12-31 is not a `YYYY-MM-DD` day, so
 * the API's exclusive `to` could not be made from it.
 */
export const MEET_FILTER_FIRST_DATE: IstDate = '2020-01-01';
export const MEET_FILTER_LAST_DATE: IstDate = '2099-12-31';

export function isMeetFilterDate(value: unknown): value is IstDate {
  return isIstDate(value) && value >= MEET_FILTER_FIRST_DATE && value <= MEET_FILTER_LAST_DATE;
}

/**
 * The filters an address names. No `from` is today (the API sorts the earliest slot first, so without
 * it the page would open on the oldest history) and an empty one is no lower bound. No `from` with a
 * `to` before today is no lower bound as well: a From nobody chose never refuses a To somebody did, so
 * "To = yesterday" lists everything up to yesterday. Anything this page cannot read is read as absent,
 * never as an error.
 */
export function meetFiltersFrom(params: URLSearchParams, today: IstDate): MeetFilters {
  const status = params.get('status');
  const from = params.get('from');
  const rawTo = params.get('to');
  const to = isMeetFilterDate(rawTo) ? rawTo : null;
  const implicitFrom = to !== null && to < today ? null : today;
  return {
    status: isMeetStatus(status) ? status : null,
    from: from === '' ? null : isMeetFilterDate(from) ? from : implicitFrom,
    to,
  };
}

/** Whether an address names the page as it opens: every status, from today on. */
export function meetFiltersAreDefault(params: URLSearchParams): boolean {
  const from = params.get('from');
  return (
    !isMeetStatus(params.get('status')) && from !== '' && !isMeetFilterDate(from) && !isMeetFilterDate(params.get('to'))
  );
}

/** Why these filters cannot be asked for, or null. The page makes no request while there is a reason. */
export function meetDateError(filters: MeetFilters): string | null {
  const { from, to } = filters;
  return from !== null && to !== null && to < from ? 'The To date is before the From date.' : null;
}

/** The request for these filters. The API's `to` is exclusive, so the To day ends where the next begins. */
export function meetBookingsQuery(filters: MeetFilters, cursor: string | null = null): R1MeetBookingsQuery {
  return {
    status: filters.status,
    from: filters.from === null ? null : istDayStartUtcIso(filters.from),
    to: filters.to === null ? null : istDayStartUtcIso(addIstDays(filters.to, 1)),
    cursor,
  };
}

/**
 * The API's one order: the slot's start, then the id. Postgres compares a uuid as its bytes, which is the
 * order of its lower-case hex. Every row passed the reader, so its start is a readable instant.
 */
function bySlot(left: R1MeetBooking, right: R1MeetBooking): number {
  const apart = Date.parse(left.start_at) - Date.parse(right.start_at);
  if (apart !== 0 && !Number.isNaN(apart)) return apart;
  const a = left.id.toLowerCase();
  const b = right.id.toLowerCase();
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * One more page after what is shown, earliest first as the count line says. A booking rescheduled
 * between two reads can come back on a later page: the copy just read is the newer one and replaces the
 * old one, so no booking shows twice, and it goes where its new slot falls. A booking moved to before the
 * pages already read is on no later page, so it keeps the slot it was read with until the list is read
 * again (a keyset page cannot know of it).
 */
export function mergeMeetBookings(
  shown: readonly R1MeetBooking[],
  next: readonly R1MeetBooking[],
): R1MeetBooking[] {
  const byId = new Map(shown.map((booking) => [booking.id, booking]));
  for (const booking of next) byId.set(booking.id, booking);
  return [...byId.values()].sort(bySlot);
}
