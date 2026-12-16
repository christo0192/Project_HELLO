/**
 * ashby-partner/view-phone.ts — what Ashby shows for Christy's AI phone screening (the `phone` product,
 * migration 0213). view.ts calls it for a row of product and channel `phone`; the R1 view is untouched.
 *
 * PURE. Input: one `partner_assessment_view` answer whose `phone` key is `partner_phone_facts`, parsed
 * closed by store.ts, and WEB_ORIGIN. Output: a closed view code and the `assessment.update` body without
 * its `timestamp`, exactly like the R1 view, so the update sender, its digest and its "send only what
 * changed" rule are the same for both products.
 *
 * STARTING THE ASSESSMENT NEVER CALLS ANYONE. The Ashby stage move (Hello Christy, or New Lead with cold
 * calling on) is what makes Christy call; this view only reports what the phone rows say.
 *
 * FIRST MATCH:
 *   cancelled_in_ashby   the assessment was cancelled by Ashby                -> nothing to send
 *   phone_expired        no screening took place in 30 days                    -> cancelled_reason
 *   phone_unscored       the call was not scored in 7 days (ruling R-A)        -> cancelled_reason
 *   cancelled_here       any other close in HIKU                               -> cancelled_reason
 *   phone_settled        the row is already completed and what the facts say now is not a final
 *                        answer (a re-screen, a later hold): nothing is sent, a settled row is final
 *                        (ruling R-B). A later score is shown only through a new start.
 *   withheld             a result, but the candidate's decision use is blocked -> "Result under review"
 *   result               a verdict and a score -> Completed, score, recommendation, link (thin: a check)
 *   not_scored           a result without a verdict -> Completed, "Not scored", link
 *   phone_waiting        not imported yet, within 30 minutes of the start
 *   phone_not_received   not imported 30 minutes after the start
 *   phone_not_interested the candidate said no to the opening question
 *   phone_not_called     the cycle was closed because the application moved between New Lead and
 *                        Hello Christy (complete)
 *   (every ended row above completes the assessment, whatever the block says: Ashby can then start
 *    the application again, since 0213's start never settles an old live row)
 *   phone_stopped        calls stopped from Ashby, or the cycle cancelled in HIKU
 *   phone_not_reached    no answer after every call (or hung up before the screening, three times)
 *   phone_declined       the candidate declined the AI call
 *   phone_wrong_number   wrong number
 *   phone_left_early     the call ended before any planned question was answered
 *   phone_failed         the screening could not be completed
 *   phone_scoring        the call finished; the result is not in yet
 *   phone_calling        dialing, in a call, or reconnecting (a block never hides a live call)
 *   phone_not_called     an open cycle with a block: the stage conflict ("Not called", moved between
 *                        New Lead and Hello Christy), or any other block ("Not being called" + one
 *                        sentence); not complete
 *   phone_booked         a call is booked (its time)
 *   phone_retry          waiting after at least one call ("Calls made" n of 3)
 *   phone_waiting        waiting
 * Every ended row carries "Open in HIKU": `<WEB_ORIGIN>/candidates/<candidate id>`, a staff page that
 * enforces sign-in. A result needs that link (Ashby requires a profile URL with a result): without a
 * usable WEB_ORIGIN nothing is sent (`report_link_unavailable`), as for R1.
 *
 * NEVER IN A BODY: a phone number, a name, an address, a transcript, the candidate's words, or any id
 * other than Ashby's own `assessment_id` and the candidate id inside the one link. Unreadable facts are
 * never guessed at: `phone_facts_unreadable`, nothing sent.
 *
 * CALL NOW (CHRISTY) (0214). A Call now row reports exactly as above (same codes, same status, same
 * result); while the row is open and not ended it also carries one "Call now" line: a plain sentence
 * for the request's outcome (CALL_NOW_SENTENCES). No line before the first press, after the call, or
 * for a cancelled or closed request, nor when the request cannot be read, nor while the call-now
 * switch is off (N20).
 */

import { firstWebOrigin } from './invite-token.js';
import type { CallNowFacts, CallNowOutcome, PartnerAssessmentView, PhoneBlock, PhoneFacts, PhoneWhatsappState } from './store.js';
import type { AshbyDataValue, AshbyUpdateBody, AshbyView } from './view.js';

/** The recruiter-visible words. Plain, no em dash. */
export const PHONE_VIEW_WORDS = Object.freeze({
  /** The name of the one phone assessment type (admin CLI default). */
  typeName: 'AI phone screening (Christy)',
  waiting: 'Waiting for Christy',
  notReceived: 'Not received by HIKU yet',
  notReceivedHelp: 'Christy calls candidates in the Hello Christy stage, and in New Lead when cold calling is on. Check the stage and the job.',
  notInterested: 'Candidate is not interested',
  notCalled: 'Not called',
  notCalledStageHelp: 'The candidate moved between New Lead and Hello Christy.',
  stoppedFromAshby: 'Calls stopped from Ashby',
  stoppedFromAshbyHelp: 'Ask for a re-screen in HIKU to call again.',
  cancelledInHikuCycle: 'Screening cancelled in HIKU',
  notReached: 'Not reached',
  hungUpHelp: 'The candidate hung up before the screening started.',
  declined: 'Candidate declined the AI call',
  wrongNumber: 'Wrong number',
  wrongNumberHelp: 'Correct the number, then ask for a re-screen in HIKU.',
  leftEarly: 'Candidate left the call early',
  failed: 'Screening could not be completed',
  failedHelp: 'Ask for a re-screen in HIKU.',
  scoring: 'Call finished, scoring',
  calling: 'Christy is calling',
  notBeingCalled: 'Not being called',
  booked: 'Call booked',
  retry: 'Christy will call again',
  completed: 'Completed',
  withheld: 'Result under review',
  notScored: 'Not scored',
  thin: 'Short call: limited evidence',
  expired: 'No screening took place in 30 days',
  unscored: 'The call was not scored in 7 days. Ask for a re-screen in HIKU.',
  cancelledHere: 'Cancelled in HIKU',
  // 0216 / 0217 (M050): the WhatsApp message before the call.
  whatsappLabel: 'WhatsApp',
  whatsappNo: 'Said no on WhatsApp.',
  whatsappNoReply: 'No reply on WhatsApp in 48 hours, so Christy did not call.',
  whatsappUndeliverable: 'The WhatsApp message could not be delivered, so Christy did not call.',
  whatsappOptOut: 'Candidate stopped the calls on WhatsApp',
});

/** 0217 (M050): one plain sentence per WhatsApp state, shown on an open row as a "WhatsApp" line. */
export const PHONE_WHATSAPP_SENTENCES: Readonly<Record<PhoneWhatsappState, string>> = Object.freeze({
  not_asked: 'Not asked on WhatsApp yet. Christy calls New Lead candidates only after a yes.',
  asked: 'Asked on WhatsApp. Christy calls after the candidate says yes.',
  yes: 'Said yes on WhatsApp.',
  deferred: 'Asked on WhatsApp to be called later.',
  late_yes: 'Said yes on WhatsApp after the question closed. The hiring team follows up.',
  no: PHONE_VIEW_WORDS.whatsappNo,
  no_reply: PHONE_VIEW_WORDS.whatsappNoReply,
  undeliverable: PHONE_VIEW_WORDS.whatsappUndeliverable,
  opted_out: 'Stopped the calls on WhatsApp.',
  notice_sent: 'Told on WhatsApp before the call.',
  notice_failed: 'The WhatsApp message could not be sent. Christy calls anyway.',
  notice_skipped: 'No WhatsApp message was sent. Christy calls anyway.',
});

/** One plain sentence per reason Christy is not calling (`partner_phone_facts.block`). */
export const PHONE_BLOCK_SENTENCES: Readonly<Record<PhoneBlock, string>> = Object.freeze({
  link_closed: 'The application is no longer open in HIKU.',
  stage_conflict: PHONE_VIEW_WORDS.notCalledStageHelp,
  job_paused: "Christy's calling is paused for this job in HIKU.",
  no_phone: "The candidate's phone number is missing or not valid. Correct it in Ashby.",
  duplicate: 'The candidate is already being screened through another application.',
  do_not_call: 'This number must not be called.',
  lane_off: 'Calling is switched off for this stage in HIKU.',
  lane_no_agent: 'No Christy bot is set up for this stage of the job in HIKU.',
  lane_agent_type: 'The bot set up for this job does not match the stage: New Lead needs the cold calling bot, Hello Christy the warm one.',
});

/** The existing words for the three verdicts (the custom integration's recommendation tags). */
const VERDICT_WORDS: Readonly<Record<string, string>> = Object.freeze({ advance: 'Select', hold: 'Borderline', reject: 'Reject' });

export const PHONE_VIEW_CODES = [
  'phone_waiting',
  'phone_not_received',
  'phone_not_interested',
  'phone_not_called',
  'phone_stopped',
  'phone_not_reached',
  'phone_declined',
  'phone_wrong_number',
  'phone_left_early',
  'phone_failed',
  'phone_scoring',
  'phone_calling',
  'phone_booked',
  'phone_retry',
  'phone_expired',
  'phone_unscored',
  'phone_facts_unreadable',
  'phone_settled',
] as const;
export type PhoneViewCode = (typeof PHONE_VIEW_CODES)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The same origin rule as the R1 report link (view.ts); a test proves the two agree. */
const ORIGIN_RE = /^(?:https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|http:\/\/(?:localhost|127\.0\.0\.1))(?::[0-9]{1,5})?$/;
const LIVE = new Set(['dialing', 'in_call', 'reconnecting']);

function status(value: string, description?: string): AshbyDataValue {
  return { identifier: 'status', label: 'Status', type: 'string', value, ...(description === undefined ? {} : { description }) };
}

function cancelledReason(value: string): AshbyDataValue {
  return { identifier: 'cancelled_reason', label: 'Cancelled', type: 'string', value };
}

function callsMade(f: PhoneFacts): AshbyDataValue {
  return { identifier: 'calls_made', label: 'Calls made', type: 'string', value: `${f.callsMade} of ${f.callsMax}` };
}

/** The candidate's page in HIKU (staff sign-in). Null when WEB_ORIGIN or the id is not usable. */
export function hikuCandidateLink(webOrigin: string, candidateId: string | null): string | null {
  if (candidateId === null) return null;
  const origin = firstWebOrigin(webOrigin);
  const id = candidateId.toLowerCase();
  if (!ORIGIN_RE.test(origin) || !UUID_RE.test(id)) return null;
  return `${origin}/candidates/${id}`;
}

interface PhoneParts {
  code: 'withheld' | 'result' | 'not_scored' | Exclude<PhoneViewCode, 'phone_expired' | 'phone_unscored' | 'phone_facts_unreadable' | 'phone_settled'>;
  status: AshbyDataValue;
  result?: AshbyDataValue;
  meta: AshbyDataValue[];
  /** A final answer for Ashby: the update completes the assessment (0210 record_sent). */
  complete: boolean;
  /** Ended: the "Open in HIKU" link goes with it when there is a candidate. */
  ended: boolean;
}

/**
 * The open rows of the table, from the facts alone (the assessment is starting or active). 0217: an
 * open row (not complete) with WhatsApp facts carries one more line, "WhatsApp", in a plain sentence.
 * Without the `whatsapp` key the answer is exactly the 0213 one.
 */
function phoneParts(f: PhoneFacts): PhoneParts {
  const parts = phonePartsBefore0217(f);
  if (f.whatsapp === undefined || parts.complete) return parts;
  const line: AshbyDataValue = {
    identifier: 'whatsapp',
    label: PHONE_VIEW_WORDS.whatsappLabel,
    type: 'string',
    value: PHONE_WHATSAPP_SENTENCES[f.whatsapp.state],
  };
  return { ...parts, meta: [...parts.meta, line] };
}

function phonePartsBefore0217(f: PhoneFacts): PhoneParts {
  const part = (code: PhoneParts['code'], s: AshbyDataValue, o: Partial<Omit<PhoneParts, 'code' | 'status'>> = {}): PhoneParts =>
    ({ code, status: s, meta: o.meta ?? [], complete: o.complete ?? false, ended: o.ended ?? false, ...(o.result ? { result: o.result } : {}) });
  const ended = (code: PhoneParts['code'], s: AshbyDataValue, meta: AshbyDataValue[] = []): PhoneParts =>
    part(code, s, { meta, complete: true, ended: true });

  // A result exists.
  if (f.result !== null) {
    if (f.decisionBlocked) return part('withheld', status(PHONE_VIEW_WORDS.withheld));
    const word = f.result.recommendation === null ? undefined : VERDICT_WORDS[f.result.recommendation];
    if (word !== undefined && f.result.overallScore !== null) {
      const meta: AshbyDataValue[] = [{ identifier: 'hiku_recommendation', label: 'HIKU recommendation', type: 'string', value: word }];
      if (f.result.thin) meta.push({ identifier: 'hiku_checks', label: 'Checks', type: 'string', value: PHONE_VIEW_WORDS.thin });
      return part('result', status(PHONE_VIEW_WORDS.completed), {
        result: { identifier: 'hiku_score', label: 'HIKU score', type: 'numeric_score', value: Math.round(f.result.overallScore * 10) / 10 },
        meta,
        complete: true,
        ended: true,
      });
    }
    return part('not_scored', status(PHONE_VIEW_WORDS.completed), {
      result: { identifier: 'hiku_score', label: 'HIKU score', type: 'string', value: PHONE_VIEW_WORDS.notScored },
      complete: true,
      ended: true,
    });
  }

  // Not imported yet: normal with Ashby's stage automation (the start can arrive first).
  if (!f.linked) {
    return f.late
      ? part('phone_not_received', status(PHONE_VIEW_WORDS.notReceived, PHONE_VIEW_WORDS.notReceivedHelp))
      : part('phone_waiting', status(PHONE_VIEW_WORDS.waiting));
  }

  const state = f.engagement?.state ?? null;
  const reason = f.engagement?.reason ?? null;
  const live = state !== null && LIVE.has(state);

  if (state === 'cancelled' && reason === 'candidate_not_interested') return ended('phone_not_interested', status(PHONE_VIEW_WORDS.notInterested));
  if (state === 'cancelled' && reason === 'stage_conflict') {
    return ended('phone_not_called', status(PHONE_VIEW_WORDS.notCalled, PHONE_VIEW_WORDS.notCalledStageHelp));
  }
  // 0216: the WhatsApp message before the call closed the cycle; Christy never called.
  if (state === 'cancelled' && reason === 'whatsapp_not_interested') {
    return ended('phone_not_interested', status(PHONE_VIEW_WORDS.notInterested, PHONE_VIEW_WORDS.whatsappNo));
  }
  if (state === 'cancelled' && reason === 'whatsapp_no_reply') {
    return ended('phone_not_called', status(PHONE_VIEW_WORDS.notCalled, PHONE_VIEW_WORDS.whatsappNoReply));
  }
  if (state === 'cancelled' && reason === 'whatsapp_undeliverable') {
    return ended('phone_not_called', status(PHONE_VIEW_WORDS.notCalled, PHONE_VIEW_WORDS.whatsappUndeliverable));
  }
  if (state === 'cancelled' && reason === 'whatsapp_opt_out') return ended('phone_declined', status(PHONE_VIEW_WORDS.whatsappOptOut));
  if (state === 'cancelled' && reason === 'cancelled_in_ashby') {
    return ended('phone_stopped', status(PHONE_VIEW_WORDS.stoppedFromAshby, PHONE_VIEW_WORDS.stoppedFromAshbyHelp));
  }
  if (state === 'cancelled') return ended('phone_stopped', status(PHONE_VIEW_WORDS.cancelledInHikuCycle));
  if (state === 'abandoned_no_answer') {
    return ended('phone_not_reached', reason === 'pre_consent_hangup_limit'
      ? status(PHONE_VIEW_WORDS.notReached, PHONE_VIEW_WORDS.hungUpHelp)
      : status(PHONE_VIEW_WORDS.notReached), [callsMade(f)]);
  }
  if (state === 'opted_out') return ended('phone_declined', status(PHONE_VIEW_WORDS.declined));
  if (state === 'wrong_number') return ended('phone_wrong_number', status(PHONE_VIEW_WORDS.wrongNumber, PHONE_VIEW_WORDS.wrongNumberHelp));
  if (state === 'failed' && reason === 'screening_abandoned') return ended('phone_left_early', status(PHONE_VIEW_WORDS.leftEarly));
  if (state === 'failed') return ended('phone_failed', status(PHONE_VIEW_WORDS.failed, PHONE_VIEW_WORDS.failedHelp));
  if (state === 'completed') return part('phone_scoring', status(PHONE_VIEW_WORDS.scoring));
  if (live) return part('phone_calling', status(PHONE_VIEW_WORDS.calling));
  // A block speaks only for an OPEN cycle (or none): a closed cycle above always completes, so Ashby can
  // start the application again (0213's start does not settle an old live row).
  if (f.block === 'stage_conflict') return part('phone_not_called', status(PHONE_VIEW_WORDS.notCalled, PHONE_VIEW_WORDS.notCalledStageHelp));
  if (f.block !== null) return part('phone_not_called', status(PHONE_VIEW_WORDS.notBeingCalled, PHONE_BLOCK_SENTENCES[f.block]));
  if (state === 'scheduled') {
    const ms = f.callAt === null ? null : Date.parse(f.callAt);
    const meta: AshbyDataValue[] = ms === null || !Number.isFinite(ms)
      ? []
      : [{ identifier: 'call_at', label: 'Call time', type: 'numeric_timestamp_milliseconds', value: ms }];
    return part('phone_booked', status(PHONE_VIEW_WORDS.booked), { meta });
  }
  if (f.callsMade > 0) return part('phone_retry', status(PHONE_VIEW_WORDS.retry), { meta: [callsMade(f)] });
  return part('phone_waiting', status(PHONE_VIEW_WORDS.waiting));
}

/**
 * The status the `assessment.start` answer carries inline for a phone assessment: exactly the status
 * the full view computes for it now. Null when the assessment is closed or its facts are unreadable
 * (the caller then says "Waiting for Christy", which is what a fresh, unimported start shows).
 */
export function ashbyPhoneStartStatus(view: PartnerAssessmentView): AshbyDataValue | null {
  const a = view.assessment;
  if (a.state !== 'starting' && a.state !== 'active' && a.state !== 'completed') return null;
  const read = view.phone;
  if (!read || !read.ok) return null;
  return phoneParts(read.facts).status;
}

/** The status of a fresh start whose application HIKU has not imported yet. */
export function ashbyPhoneWaitingStatus(): AshbyDataValue {
  return status(PHONE_VIEW_WORDS.waiting);
}

/**
 * 0214: the "Call now" line, per request outcome. Plain sentences, no em dash, no ids. Null: no line
 * (the call went out, the request was cancelled, or the assessment closed). `callNowSentence` words
 * `refused_booked` with the booked time, `waiting_window` with the time calling hours open,
 * `waiting_hold` with the hold's time (and says when the candidate asked to be called later) and
 * `lapsed` with the request's day, all from the facts; these are the fallbacks when a time is missing.
 * Each sentence is true for every case its outcome covers.
 */
export const CALL_NOW_SENTENCES: Readonly<Record<CallNowOutcome, string | null>> = Object.freeze({
  stamped: 'Christy is calling next.',
  waiting_not_imported: 'Waiting for the candidate to be moved to Hello Christy or New Lead.',
  waiting_stage: 'Waiting for the candidate to be moved to Hello Christy or New Lead.',
  // pending_prereqs (details, a duplicate or identity hold), the import, consent.
  waiting_prereqs: "Christy cannot call yet: HIKU is waiting on the candidate's details, consent or a hold. HIKU checks again every minute.",
  waiting_window: 'Calling hours are closed. HIKU checks again every minute.',
  waiting_cold_off: 'Cold calling is off.',
  waiting_warm_off: 'Calling from Hello Christy is off.',
  waiting_no_agent: 'No Christy agent is set up for this job.',
  waiting_job_paused: 'This job is paused in HIKU.',
  waiting_in_call: 'A call with this candidate is in progress.',
  // Only when a missed call's retry cannot be brought forward and no other reason explains it (N15).
  waiting_retry: 'Christy is waiting for the next retry time. HIKU checks again every minute.',
  waiting_not_dialable: 'Christy cannot call yet. HIKU checks again every minute.',
  // N18: a hold is never shortened (the candidate asked to be called later, provider pacing, a grace).
  waiting_hold: 'Christy cannot call this candidate yet. HIKU checks again every minute.',
  refused_booked: 'The candidate booked a call.',
  refused_finished: 'The screening is finished. Ask for a re-screen in HIKU.',
  refused_three_calls: 'Already called 3 times. Ask for a re-screen in HIKU.',
  // Final for the request only: Christy's ordinary queue may still call on the next IST day.
  refused_two_today: 'Already called twice today. Christy can try again tomorrow.',
  // Guard B counts any other cycle of the person or line (another application, or an earlier cycle).
  refused_called_today: 'Christy already called this person today. She can try again tomorrow.',
  refused_do_not_call: 'The candidate asked not to be called.',
  refused_no_number: 'No valid phone number.',
  refused_closed: 'The application is closed in HIKU.',
  refused_stage_conflict: 'The candidate is in a stage Christy does not call from.',
  lapsed: 'No call went out that day. Start Call now again to ask for another day.',
  called: null,
  cancelled: null,
  closed: null,
});

const IST_OFFSET_MS = 330 * 60_000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** "Thu 17 Dec, 3:30 PM" in IST, from an ISO instant; null when it cannot be read. */
export function istDayTime(iso: string): string | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + IST_OFFSET_MS);
  const h24 = d.getUTCHours();
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${h12}:${mm} ${h24 < 12 ? 'AM' : 'PM'}`;
}

/** "Thu 17 Dec" from an IST day (YYYY-MM-DD); null when it cannot be read. */
export function istDay(day: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (m === null) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (!Number.isFinite(d.getTime()) || d.getUTCDate() !== Number(m[3])) return null;
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** The sentence for one request, or null (no line). Times come from the facts, never assumed. */
export function callNowSentence(f: CallNowFacts): string | null {
  if (f.outcome === null) return null;
  if (f.outcome === 'refused_booked' && f.callAt !== null) {
    const when = istDayTime(f.callAt);
    if (when !== null) return `The candidate booked a call for ${when} IST.`;
  }
  if (f.outcome === 'waiting_window') {
    const when = istDayTime(f.opensAt);
    if (when !== null) return `Calling hours are closed. Christy can call from ${when} IST.`;
  }
  if (f.outcome === 'waiting_hold') {
    const when = f.holdUntil === null ? null : istDayTime(f.holdUntil);
    const asked = f.askedLater ? 'The candidate asked to be called later. ' : '';
    if (when !== null) return `${asked}Christy can call this candidate from ${when} IST.`;
    if (f.askedLater) return 'The candidate asked to be called later. HIKU checks again every minute.';
  }
  if (f.outcome === 'lapsed') {
    const day = istDay(f.day);
    if (day !== null) return `No call went out on ${day}. Start Call now again to ask for another day.`;
  }
  return CALL_NOW_SENTENCES[f.outcome];
}

/** view.ts calls this for a row of product and channel `phone` with a lower-case UUID id. */
export function computeAshbyPhoneView(
  view: PartnerAssessmentView,
  assessmentId: string,
  webOrigin: string,
  callNowOn = false,
): AshbyView {
  const a = view.assessment;
  const base = { assessment_id: assessmentId };

  // 1. Closed (before the facts: a cancel is always reported, even when the facts cannot be read).
  if (a.state === 'cancelled' || a.state === 'failed') {
    if (a.cancelCode === 'cancelled_in_ashby') return { code: 'cancelled_in_ashby', body: null, complete: false };
    if (a.cancelCode === 'phone_expired') {
      return { code: 'phone_expired', body: { ...base, cancelled_reason: cancelledReason(PHONE_VIEW_WORDS.expired) }, complete: false };
    }
    if (a.cancelCode === 'phone_unscored') {
      return { code: 'phone_unscored', body: { ...base, cancelled_reason: cancelledReason(PHONE_VIEW_WORDS.unscored) }, complete: false };
    }
    return { code: 'cancelled_here', body: { ...base, cancelled_reason: cancelledReason(PHONE_VIEW_WORDS.cancelledHere) }, complete: false };
  }

  // 2. R-B: a settled phone row is final. Ashby already holds its final answer; anything the facts say
  //    now that is not itself final (a re-screen in progress, a hold filed later) is never sent, and
  //    unreadable facts on a settled row are not retried either.
  const settled = a.state === 'completed';
  const read = view.phone;
  if (!read || !read.ok) {
    return settled ? { code: 'phone_settled', body: null, complete: false } : { code: 'phone_facts_unreadable', body: null, complete: false };
  }
  const facts = read.facts;
  const parts = phoneParts(facts);
  if (settled && !parts.complete) return { code: 'phone_settled', body: null, complete: false };
  const link = parts.ended ? hikuCandidateLink(webOrigin, facts.candidateId ?? a.candidateId) : null;
  if (parts.result !== undefined && link === null) return { code: 'report_link_unavailable', body: null, complete: false };

  // 0214: the Call now line, on an open row only (never with a result or an ended cycle), and only
  // while the call-now switch is on (N20).
  const callNowRead = view.callNow;
  const callNowLine = callNowOn && !parts.ended && !parts.complete && !settled && callNowRead && callNowRead.ok
    ? callNowSentence(callNowRead)
    : null;
  const meta: AshbyDataValue[] = callNowLine === null
    ? parts.meta
    : [...parts.meta, { identifier: 'call_now', label: 'Call now', type: 'string', value: callNowLine }];

  const body: AshbyUpdateBody = {
    ...base,
    assessment_status: parts.status,
    ...(parts.result === undefined ? {} : { assessment_result: parts.result }),
    ...(link === null ? {} : { assessment_profile_url: { identifier: 'hiku_report', label: 'Open in HIKU', type: 'url', value: link } }),
    ...(meta.length > 0 ? { metadata: meta } : {}),
  };
  return { code: parts.code, body, complete: parts.complete };
}
