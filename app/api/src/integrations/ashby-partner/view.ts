/**
 * ashby-partner/view.ts — what Ashby should show for one HIKU assessment (M042 part B, S6; design 5.1/5.2).
 *
 * PURE. Input: one `partner_assessment_view` answer (0166) and the R1 "always acts" switch. Output: a
 * closed view code and the `assessment.update` body without its `timestamp` (the sender adds the send
 * time), plus `ashbyViewDigest`: sha256 of the canonical JSON of that body. Being state-based, a
 * duplicate or out-of-order event can never send an older state: the sender sends what the rows say now,
 * and skips the send when the digest equals what Ashby was last told.
 *
 * FIRST MATCH, from the most final state down:
 *   cancelled_in_ashby  the assessment was cancelled by Ashby            -> nothing to send
 *   expired             the invitation ran out unused                     -> cancelled_reason
 *   cancelled_here      cancelled in HIKU (a round cancelled by staff)     -> cancelled_reason
 *   withheld            a result exists but the candidate's decision use is blocked (an appeal)
 *                                                                       -> status "Result under review"
 *   result              the shown verdict has a verdict and an overall    -> Completed + score + link
 *   not_scored          the shown verdict has none (incl. too little of the mock call)
 *                                                                       -> Completed + "Not scored" + link
 *   started             the round is running, finished, or an attempt counted
 *   booked              a live booking (a moved booking re-sends its new time)
 *   booking_cancelled   the candidate cancelled the booking; the invitation is still open
 *   missed              the booking failed or was drained, or the round expired, before an attempt
 *   awaiting_booking    'ashby' mode (0211), nothing above has happened: we cannot know whether the
 *                       recruiter has sent the /book link, so never "Invited"
 *   invite_failed       the invitation mail failed, was suppressed, bounced or drew a complaint
 *   invite_emailed      the invitation mail was sent
 *   invited             nothing has happened yet ('hiku' mode)
 *
 * THE MODE is the ASSESSMENT's (`assessment.inviteMailBy`, fixed at start), never the connection's
 * current one: an assessment started in 'hiku' mode keeps its mail and its wording after the
 * connection switches to 'ashby', and the reverse. The start answer's inline status
 * (`ashbyStartStatus`) is exactly what this view computes before anything has happened.
 *
 * CHRISTY'S PHONE SCREENING (product and channel `phone`, 0213) has its own table in view-phone.ts; a
 * phone row never reaches the R1 table below, and an R1 row never reaches the phone one.
 *
 * NEVER IN A BODY: transcript text, a name, an address, a phone number, the Meet or manage link, the
 * invitation link, or any id other than Ashby's own `assessment_id` and the round id inside the one
 * report link (`<WEB_ORIGIN>/interviews/<round id>`, a page that enforces staff sign-in). `isInternal`
 * is never set: Ashby documents it as "generated internally by Ashby", not as a way to hide a value.
 */

import { createHash } from 'node:crypto';
import { r1ShownVerdictOfSelect } from '../../lib/r1/verdict.js';
import { firstWebOrigin } from './invite-token.js';
import type { InviteMailBy, PartnerAssessmentView } from './store.js';
import { PHONE_VIEW_CODES, computeAshbyPhoneView } from './view-phone.js';

/** Ashby's `AssessmentDataValue.type` (OpenAPI, read 2026-12-09). */
export const ASHBY_VALUE_TYPES = [
  'boolean_success',
  'numeric_score',
  'numeric_duration_milliseconds',
  'numeric_duration_minutes',
  'single_sign_on_url',
  'string',
  'numeric_timestamp_milliseconds',
  'url',
] as const;
export type AshbyValueType = (typeof ASHBY_VALUE_TYPES)[number];

export interface AshbyDataValue {
  identifier: string;
  label: string;
  description?: string;
  type: AshbyValueType;
  value: string | number | boolean;
}

/** `AssessmentUpdateRequest` without `timestamp`. */
export interface AshbyUpdateBody {
  assessment_id: string;
  assessment_status?: AshbyDataValue;
  assessment_result?: AshbyDataValue;
  assessment_profile_url?: AshbyDataValue;
  cancelled_reason?: AshbyDataValue;
  metadata?: AshbyDataValue[];
}

export type AshbyUpdateRequest = AshbyUpdateBody & { timestamp: number };

export const ASHBY_VIEW_CODES = [
  'invited',
  'awaiting_booking',
  'invite_emailed',
  'invite_failed',
  'booked',
  'booking_cancelled',
  'missed',
  'started',
  'result',
  'not_scored',
  'withheld',
  'expired',
  'cancelled_here',
  'cancelled_in_ashby',
  'unsupported',
  'report_link_unavailable',
  // Christy's phone screening (view-phone.ts, 0213)
  ...PHONE_VIEW_CODES,
] as const;
export type AshbyViewCode = (typeof ASHBY_VIEW_CODES)[number];

export type AshbyView =
  | { code: AshbyViewCode; body: AshbyUpdateBody; complete: boolean }
  | { code: 'cancelled_in_ashby' | 'unsupported' | 'report_link_unavailable' | 'phone_facts_unreadable' | 'phone_settled'; body: null; complete: false };

export interface AshbyViewInput {
  view: PartnerAssessmentView;
  /** `R1_VERDICT_ALWAYS_ACTS` (lib/r1/config.ts), read per job by the caller. */
  alwaysActs: boolean;
  /** WEB_ORIGIN (its first entry is the report link's origin). */
  webOrigin: string;
  /**
   * ASHBY_PARTNER_CALL_NOW_ENABLED (0214), read per job by the caller. Off (or absent), a phone row
   * never carries the Call now line (N20): a stale "Christy is calling next" is never sent.
   */
  callNow?: boolean;
}

/** The recruiter-visible words. Never "role-play": the exercise is a mock call. */
export const ASHBY_VIEW_WORDS = Object.freeze({
  invited: 'Invited',
  /** 'ashby' mode: the recruiter sends the /book link from Ashby; we cannot know whether it went. */
  awaitingBooking: 'Waiting for the candidate to book',
  awaitingBookingHelp: 'Send the candidate the HIKU booking link from Ashby if you have not yet.',
  inviteEmailed: 'Invitation emailed',
  inviteFailed: 'Invitation email could not be delivered',
  inviteFailedHelp: "Check the candidate's email address in Ashby, cancel this assessment and start it again.",
  booked: 'Interview booked',
  bookingCancelled: 'Booking cancelled by the candidate',
  missed: 'Interview did not take place',
  started: 'Started',
  completed: 'Completed',
  withheld: 'Result under review',
  notScored: 'Not scored',
  notScoredShort: 'Not scored: too little of the mock call',
  checks: 'Checks to review',
  expired: 'Invitation expired before the candidate booked',
  expiredAfterBooking: 'Invitation expired; the booked interview did not take place',
  cancelledHere: 'Cancelled in HIKU',
});

/** The existing words for the three verdicts (the custom integration's recommendation tags). */
const VERDICT_WORDS: Readonly<Record<string, string>> = Object.freeze({ advance: 'Select', hold: 'Borderline', reject: 'Reject' });

const LIVE_BOOKING = new Set(['pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** An https origin (http only for a loopback host), nothing else. */
const ORIGIN_RE = /^(?:https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|http:\/\/(?:localhost|127\.0\.0\.1))(?::[0-9]{1,5})?$/;

function status(value: string, description?: string): AshbyDataValue {
  return { identifier: 'status', label: 'Status', type: 'string', value, ...(description === undefined ? {} : { description }) };
}

function cancelledReason(value: string): AshbyDataValue {
  return { identifier: 'cancelled_reason', label: 'Cancelled', type: 'string', value };
}

function instantMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function timeValue(identifier: string, label: string, iso: string | null | undefined): AshbyDataValue[] {
  const ms = instantMs(iso);
  return ms === null ? [] : [{ identifier, label, type: 'numeric_timestamp_milliseconds', value: ms }];
}

/**
 * The status the `assessment.start` answer carries inline (routes.ts) for a fresh invitation in this
 * mode. The first computed view (nothing has happened yet) says exactly the same.
 */
export function ashbyStartStatus(inviteMailBy: InviteMailBy): AshbyDataValue {
  return inviteMailBy === 'ashby'
    ? status(ASHBY_VIEW_WORDS.awaitingBooking, ASHBY_VIEW_WORDS.awaitingBookingHelp)
    : status(ASHBY_VIEW_WORDS.invited);
}

/**
 * Structured Lexy bots (design v3, 6.6, S-4): is this verdict row a structured interview's? Yes when
 * it carries `r1_structured` (the `R1_SHOWN_VERDICT_COLUMNS` marker), or, in the partner read's
 * fields, when the verdict column holds a verdict with no overall on a scored row: a combination the
 * role-play never writes (its verdict always comes with an overall, lib/r1/verdict.ts
 * `decideR1Verdict`), so every role-play row reads exactly as before.
 */
export function isStructuredVerdictRow(row: Record<string, unknown> | null): boolean {
  if (row === null) return false;
  if (row.r1_structured === 1 || row.r1_structured === '1') return true;
  const verdict = row.recommendation === 'advance' || row.recommendation === 'hold' || row.recommendation === 'reject';
  const overallMissing = row.overall_score === null || row.overall_score === undefined || row.overall_score === '';
  return verdict && overallMissing && row.r1_outcome === 'scored';
}

/** The report link: the R1 review page of the round. Null when WEB_ORIGIN or the id is not usable. */
export function hikuReportLink(webOrigin: string, roundId: string): string | null {
  const origin = firstWebOrigin(webOrigin);
  if (!ORIGIN_RE.test(origin) || !UUID_RE.test(roundId)) return null;
  return `${origin}/interviews/${roundId}`;
}

export function computeAshbyView(input: AshbyViewInput): AshbyView {
  const { view, alwaysActs } = input;
  const a = view.assessment;
  const assessmentId = a.id.toLowerCase();
  // Christy's phone screening has its own table (view-phone.ts); nothing below changes for R1.
  if (a.product === 'phone' && a.channel === 'phone' && UUID_RE.test(assessmentId)) {
    return computeAshbyPhoneView(view, assessmentId, input.webOrigin, input.callNow === true);
  }
  if (a.product !== 'r1' || a.channel !== 'book' || !UUID_RE.test(assessmentId)) {
    return { code: 'unsupported', body: null, complete: false };
  }
  const base = { assessment_id: assessmentId };
  const send = (code: AshbyViewCode, extra: Omit<AshbyUpdateBody, 'assessment_id'>, complete = false): AshbyView =>
    ({ code, body: { ...base, ...extra }, complete });
  // The booking deadline is shown for a partner invitation (a home candidate keeps plain /book, R8).
  const bookBy = a.origin === 'partner' ? timeValue('book_by', 'Book by', a.inviteExpiresAt) : [];
  const withMeta = (meta: AshbyDataValue[]): { metadata?: AshbyDataValue[] } => (meta.length > 0 ? { metadata: meta } : {});

  // 1. Closed.
  if (a.state === 'cancelled' || a.state === 'failed') {
    if (a.cancelCode === 'cancelled_in_ashby') return { code: 'cancelled_in_ashby', body: null, complete: false };
    if (a.cancelCode === 'invite_expired') return send('expired', { cancelled_reason: cancelledReason(ASHBY_VIEW_WORDS.expired) });
    if (a.cancelCode === 'round_expired') return send('expired', { cancelled_reason: cancelledReason(ASHBY_VIEW_WORDS.expiredAfterBooking) });
    return send('cancelled_here', { cancelled_reason: cancelledReason(ASHBY_VIEW_WORDS.cancelledHere) });
  }

  const round = view.round;
  const booking = view.booking;

  // 2. A result exists.
  if (round !== null && round.assessmentId !== null && view.verdict !== null) {
    if (view.decisionUseBlockedAt !== null) return send('withheld', { assessment_status: status(ASHBY_VIEW_WORDS.withheld) });
    const link = hikuReportLink(input.webOrigin, round.id.toLowerCase());
    if (link === null) return { code: 'report_link_unavailable', body: null, complete: false };
    const profile: AshbyDataValue = { identifier: 'hiku_report', label: 'Open in HIKU', type: 'url', value: link };
    const structured = isStructuredVerdictRow(view.verdict);
    const shown = r1ShownVerdictOfSelect(structured ? { ...view.verdict, r1_structured: '1' } : view.verdict, alwaysActs);
    const word = shown.recommendation === null ? undefined : VERDICT_WORDS[shown.recommendation];
    // Structured Lexy bots (design v3, 6.6, S-4): a verdict with no overall is sent as the verdict word,
    // in the existing string form of `assessment_result`. A structured verdict with an overall is sent
    // exactly like a role-play one, below.
    if (structured && shown.state === 'verdict' && shown.overall === null && word !== undefined) {
      const meta: AshbyDataValue[] = [{ identifier: 'hiku_recommendation', label: 'HIKU recommendation', type: 'string', value: word }];
      if (shown.has_warnings) meta.push({ identifier: 'hiku_checks', label: 'Checks', type: 'string', value: ASHBY_VIEW_WORDS.checks });
      return send('result', {
        assessment_status: status(ASHBY_VIEW_WORDS.completed),
        assessment_result: { identifier: 'hiku_score', label: 'HIKU score', type: 'string', value: word },
        assessment_profile_url: profile,
        metadata: meta,
      }, true);
    }
    if (shown.state === 'verdict' && shown.overall !== null && word !== undefined) {
      const meta: AshbyDataValue[] = [{ identifier: 'hiku_recommendation', label: 'HIKU recommendation', type: 'string', value: word }];
      if (shown.has_warnings) meta.push({ identifier: 'hiku_checks', label: 'Checks', type: 'string', value: ASHBY_VIEW_WORDS.checks });
      return send('result', {
        assessment_status: status(ASHBY_VIEW_WORDS.completed),
        assessment_result: { identifier: 'hiku_score', label: 'HIKU score', type: 'numeric_score', value: Math.round(shown.overall * 10) / 10 },
        assessment_profile_url: profile,
        metadata: meta,
      }, true);
    }
    // Not scored: the floor (too little of the mock call) or no verdict at all. A structured interview
    // cut short is sent as today's plain not-scored answer (it was not a mock call).
    const words = shown.state === 'not_scored' || shown.state === 'cut_short'
      ? ASHBY_VIEW_WORDS.notScored : ASHBY_VIEW_WORDS.notScoredShort;
    return send('not_scored', {
      assessment_status: status(ASHBY_VIEW_WORDS.completed),
      assessment_result: { identifier: 'hiku_score', label: 'HIKU score', type: 'string', value: words },
      assessment_profile_url: profile,
    }, true);
  }

  // 3. The mock call is running, finished (scoring pending), or an attempt was counted.
  if (round !== null && (round.status === 'in_progress' || round.status === 'completed' || round.attemptsCounted > 0)) {
    return send('started', { assessment_status: status(ASHBY_VIEW_WORDS.started) });
  }

  // 4. The booking.
  if (booking !== null) {
    if (LIVE_BOOKING.has(booking.status)) {
      return send('booked', { assessment_status: status(ASHBY_VIEW_WORDS.booked), ...withMeta(timeValue('interview_at', 'Interview time', booking.startAt)) });
    }
    if (booking.status === 'completed') return send('started', { assessment_status: status(ASHBY_VIEW_WORDS.started) });
    if (booking.status === 'cancelled' && booking.reason === 'cancelled') {
      return send('booking_cancelled', { assessment_status: status(ASHBY_VIEW_WORDS.bookingCancelled), ...withMeta(bookBy) });
    }
    if (booking.status === 'cancelled' || booking.status === 'failed' || booking.status === 'drained') {
      return send('missed', { assessment_status: status(ASHBY_VIEW_WORDS.missed), ...withMeta(bookBy) });
    }
  }
  if (round !== null && (round.status === 'expired' || round.status === 'cancelled')) {
    return send('missed', { assessment_status: status(ASHBY_VIEW_WORDS.missed), ...withMeta(bookBy) });
  }

  // 5. 'ashby' mode: no HIKU mail exists, and whether the recruiter sent the link is unknown.
  if (a.inviteMailBy === 'ashby') return send('awaiting_booking', { assessment_status: ashbyStartStatus('ashby') });

  // 6. The invitation mail.
  const mail = view.mail;
  if (mail !== null) {
    if (mail.deliveryEvent === 'bounced' || mail.deliveryEvent === 'complained' || mail.status === 'failed' || mail.status === 'suppressed') {
      return send('invite_failed', { assessment_status: status(ASHBY_VIEW_WORDS.inviteFailed, ASHBY_VIEW_WORDS.inviteFailedHelp) });
    }
    if (mail.status === 'sent') {
      return send('invite_emailed', {
        assessment_status: status(ASHBY_VIEW_WORDS.inviteEmailed),
        ...withMeta([...timeValue('invite_sent_at', 'Invitation emailed at', mail.sentAt), ...bookBy]),
      });
    }
  }
  return send('invited', { assessment_status: ashbyStartStatus('hiku') });
}

/** JSON with every object's keys sorted, so equal bodies always serialise equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** sha256 hex of the canonical body. A `timestamp` key, if one is passed, is left out. */
export function ashbyViewDigest(body: AshbyUpdateBody | AshbyUpdateRequest): string {
  const { timestamp: _ignored, ...rest } = body as AshbyUpdateRequest;
  void _ignored;
  return createHash('sha256').update(canonicalJson(rest), 'utf8').digest('hex');
}

/** The request Ashby receives: the body plus the send time in milliseconds. */
export function ashbyUpdateRequest(body: AshbyUpdateBody, nowMs: number): AshbyUpdateRequest {
  return { ...body, timestamp: Math.trunc(nowMs) };
}
