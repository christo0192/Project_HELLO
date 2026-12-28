/**
 * Ask Hiku, calibration slice 1 (item 3): the phone facts behind "where is everyone in this job and why".
 *
 * The group counts of a job come from the Candidates list itself (POST /api/candidates/facets, the user's
 * own token: tools/pipeline-tools.ts). What no list route answers for a whole job is WHY each person in the
 * "In process" group is still there: their latest phone screening row, its next call time, a callback, a
 * do-not-call entry, whether the application is archived in Ashby. This module reads exactly that, with the
 * service-role client, in a few bounded batch reads (no N+1, no RPC, no write, no migration).
 *
 * SCOPE, as the list's. The people are the job's "In process" rows of the list read model
 * (candidate_list_facts, staff group): the whole job for an admin and an interviewer (M056), and for anyone
 * `ownerFilterOf` limits only their own (`owner_id` in the query, then checked once more on the live
 * candidates row, as the list checks a page's rows). Viewers have no chat (R2). Nothing here takes an owner from the request.
 *
 * Every read fails closed: a failed batch throws `HikuStoreError('hiku_pipeline_read')` and the tool says
 * the reasons could not be read (never zeros, never a made-up reason).
 */

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkIds } from '../id-batches.js';
import { HikuStoreError } from './store.js';

/** At most this many "In process" people are examined (a larger job says so: `truncated`). */
export const PIPELINE_IN_PROCESS_MAX = 1_000;
const BATCH = 100;

/**
 * Calibration slice 3: one dial of a phone screening row, as the dialler itself counts it.
 *   reached     counts towards the three dials of a cycle (0199 phone_engagement_reached_dials: not an
 *               infra-deferred abandon, not a provider error, not an unanswered cancel or window close);
 *   dayCounted  counts towards the two dials of an IST day (0208 admit_phone_attempt `daily_attempt_exists`
 *               and 0216 phone_due_row_dialable: kind initial / no_answer_retry / scheduled, not an
 *               infra-deferred abandon).
 */
export interface HikuPipelineDial {
  /** When it was placed (admitted_at, else created_at). */
  at: string | null;
  /** Its IST day as the dialler keys it (phone_call_attempts.ist_date). */
  istDate: string | null;
  kind: string | null;
  outcome: string | null;
  answered: boolean;
  reached: boolean;
  dayCounted: boolean;
}

export interface HikuPipelinePerson {
  candidateId: string;
  name: string | null;
  /** The latest phone screening row of this candidate on this job (else on any job), or null: none yet. */
  engagement: {
    /** The row's id: its re-dial slot is worked out from it (0251). Absent = not read. */
    id?: string;
    state: string;
    reason: string | null;
    nextEligibleAt: string | null;
    noAnswerAttempts: number | null;
    /** The row is bound to a session (consent was given): the three-dial limit does not close it (0199). */
    sessionBound?: boolean;
    /** phone_engagements.no_answer_limit: admission refuses a row whose no-answer charges reached it. */
    noAnswerLimit?: number | null;
    /** When the row was last written (a Call now or a call back of today is never held by the slot: 0251). */
    updatedAt?: string | null;
    /** phone_engagements.call_now_at (0214): a recruiter asked in Ashby for a call now. */
    callNowAt?: string | null;
  } | null;
  /** The newest dial of that row: its outcome class and whether it was answered. */
  lastAttempt: { outcome: string | null; answered: boolean } | null;
  /**
   * Calibration slice 3: every dial of that row, newest first. Absent = not read: the next try is then not
   * worked out from the dials (never guessed).
   */
  dials?: HikuPipelineDial[];
  /** A live callback (scheduled or confirmed) of that row: when. */
  callbackAt: string | null;
  /**
   * A booked slot of that row (fulfilled or missed) has not yet bought one placed dial (0199
   * phone_engagement_callback_owed): the three-dial limit still honours it. Absent = not read.
   */
  callbackOwed?: boolean;
  /** The candidate or their number is on the do-not-call register. */
  doNotCall: boolean;
  /** The application of that row is archived in Ashby (or closed in HIKU). */
  archivedInAshby: boolean;
  /**
   * The application moved between New Lead and Hello Christy (ashby_application_links.routing_block
   * 'stage_conflict', 0208): phone_route_verdict answers stage_conflict and the row is never called.
   */
  routingBlocked?: boolean;
}

export interface HikuPipelineFacts {
  /** The job's mapping as HIKU holds it; null when there is no such job. */
  mapping: { status: string | null; archived: boolean } | null;
  inProcess: HikuPipelinePerson[];
  /** phone_dial_rules.retry_slot_on: the dialler spreads next-day re-dials over the day (0251). */
  retrySlotOn?: boolean;
  /**
   * The read reached PIPELINE_IN_PROCESS_MAX rows (the data API may cap a read there): the shaper decides
   * whether the reasons cover everyone by comparing with the list's own count (slice 1 review).
   */
  truncated: boolean;
}

export interface HikuPipelineQuery {
  jobId: string;
  /** The one owner whose candidates count (lib/rbac.ts ownerFilterOf); null for everyone's. */
  ownerId: string | null;
}

export type HikuPipelineReader = (q: HikuPipelineQuery) => Promise<HikuPipelineFacts>;

// ── the plain reasons (pure) ────────────────────────────────────────────

export const PIPELINE_REASONS = [
  'on_a_call',
  'callback_booked',
  'missed_callback_retry_due',
  'first_call_due',
  'no_answer_retry_due',
  'hung_up_retry_due',
  'attempts_used_up',
  'no_usable_number',
  'duplicate',
  'do_not_call',
  'archived',
  'not_queued',
  'awaiting_score',
  'other',
] as const;
export type HikuPipelineReason = (typeof PIPELINE_REASONS)[number];

/** The words for each reason (what Hiku says; the Candidates page has no such column). */
export const PIPELINE_REASON_WORDS: Readonly<Record<HikuPipelineReason, string>> = Object.freeze({
  on_a_call: 'On a call right now',
  callback_booked: 'Callback booked',
  missed_callback_retry_due: 'Missed a booked callback, new call due',
  attempts_used_up: 'Call attempts used up, will not be called again',
  first_call_due: 'Waiting for the first call',
  no_answer_retry_due: 'No answer, retry due',
  hung_up_retry_due: 'Hung up early, retry due',
  no_usable_number: 'No usable phone number',
  duplicate: 'Duplicate application',
  do_not_call: 'On the do-not-call list',
  archived: 'Archived in Ashby',
  not_queued: 'Not queued for a call yet',
  awaiting_score: 'Call finished, score not in yet',
  other: 'Other',
});

/** Reasons that are a call HIKU will make on its own, when the job is live and calling is not halted. */
const AUTO_CALL: ReadonlySet<HikuPipelineReason> = new Set(['callback_booked', 'missed_callback_retry_due', 'first_call_due', 'no_answer_retry_due', 'hung_up_retry_due']);
/**
 * Terminal rows whose dial budget ran out (checked against production states, slice 1 review), or that the
 * caps on hang-ups (0195) and declined calls (0252) closed. hiku-system-facts.test.ts holds this against the SQL.
 */
const USED_UP_REASONS = /^(?:[a-z_]+_budget_exhausted|dial_limit_reached|pre_consent_hangup_limit|rejected_twice)$/;
const USED_UP_STATES = new Set(['abandoned_no_answer', 'failed', 'completed']);
const ON_CALL_STATES = new Set(['dialing', 'in_call', 'reconnecting']);
const WAITING_STATES = new Set(['eligible', 'scheduled', 'awaiting_retry']);
/** An answered call dropped before the recording notice, or one the person ended or declined. */
const HUNG_UP_OUTCOMES = new Set(['abandoned_pre_disclosure', 'disconnected', 'declined']);
const NO_ANSWER_OUTCOMES = new Set(['no_answer', 'busy', 'voicemail']);

// ── what the dialler's own rules allow next (calibration slice 3) ────────
//
// Read from the dialler, not guessed. For an `eligible` row (and an `awaiting_retry` one once it is released)
// the admission function admit_phone_attempt (newest body 0208_phone_routing_lanes.sql) and the due read
// phone_due_row_dialable (newest body 0216_whatsapp.sql) gate the next cold dial, in this order:
//   1. three dials that reached the phone close the cycle instead of dialling (0199 phone_max_dials_per_cycle
//      = 3; 0208 admit, the `0199 dial limit` hunk), unless the row is bound to a session, has a live booked
//      slot or a booked slot still owed a dial (phone_engagement_callback_owed);
//   2. the calling window, 09:00 to 21:00 IST every day (0042 phone_ist_window_open_at / _close_at, restored
//      by 0092; 0208 admit `window_closed`);
//   3. next_eligible_at in the future (0208 admit `not_yet_eligible`; 0216 due read);
//   4. two dials an IST day at most (0208 admit `daily_attempt_exists`, v_day_seq > 2; 0216 due read);
//   5. an `awaiting_retry` row is released only by the sweeps: the same IST day once 5 hours have passed since
//      the last dial and fewer than two were made (0095 sweep_phone_same_day_retry, phone_same_day_retry_delay
//      = 5 hours; edge #27b), else when the IST day rolls (0045 sweep_phone_day_rolled, edge #27).
//   6. a re-dial on a later IST day than the last dial waits for its own minute of that day, 10:00 to 19:59 IST
//      (0251 phone_retry_slot_holds, while phone_dial_rules.retry_slot_on), unless it was brought forward today or
//      a booked slot is still owed a dial. A row that was already due keeps its reason when a call is asked for:
//      only a stamp is written, and the urgent reads offer the row without looking at the slot. The stamp of Call
//      now (0214) is on the row and read here; a call back (0253) and a WhatsApp tap (0230) are kept elsewhere,
//      so the words of `retry_slot` leave room for them.
// Also read: the routing block (0208 phone_route_verdict `stage_conflict`: never called) and the no-answer budget
// (0208 admit `no_answer_budget_exhausted`). What these reads cannot see, so never stated as the cause and never
// "will be called" for a row that is due now: the fleet's daily dial cap and the calls already running (0208 admit
// `fleet_daily_cap_reached`, `at_capacity`), the routing lane switches (lane_off, lane_no_agent, lane_agent_type),
// the WhatsApp gate (0216), consent missing or expired, a resume ingestion not ready (0216 due read), another
// application of the same person dialled today (Guard B, `candidate_daily_attempt_exists`), and the due loop's pace.

/** 0199 phone_max_dials_per_cycle(). */
export const DIALLER_MAX_DIALS_PER_CYCLE = 3;
/** 0208 admit_phone_attempt: two dials of a row per IST day. */
export const DIALLER_MAX_DIALS_PER_IST_DAY = 2;
/** 0095 phone_same_day_retry_delay(). */
export const DIALLER_SAME_DAY_RETRY_DELAY_MS = 5 * 60 * 60 * 1000;
/** 0042 calling window, IST minutes of the day: 09:00 inclusive to 21:00 exclusive. */
const WINDOW_OPEN_MIN = 9 * 60;
const WINDOW_CLOSE_MIN = 21 * 60;
/** 0214 list_phone_call_now_due: how long a recruiter's Call now counts. */
export const CALL_NOW_COUNTS_MS = 30 * 60 * 1000;
const IST_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The IST calendar day of an instant (YYYY-MM-DD). */
export function istDayOf(ms: number): string {
  return new Date(ms + IST_MS).toISOString().slice(0, 10);
}

/** 09:00 IST of the IST day `days` after the day of `ms`, as epoch ms. */
function windowOpenOfDay(ms: number, days: number): number {
  const istMidnight = Math.floor((ms + IST_MS) / DAY_MS) * DAY_MS - IST_MS;
  return istMidnight + days * DAY_MS + WINDOW_OPEN_MIN * 60_000;
}

/** The first instant at or after `ms` inside the calling window. */
export function windowOpenAtOrAfter(ms: number): number {
  const minute = Math.floor(((ms + IST_MS) % DAY_MS) / 60_000);
  if (minute >= WINDOW_OPEN_MIN && minute < WINDOW_CLOSE_MIN) return ms;
  return windowOpenOfDay(ms, minute < WINDOW_OPEN_MIN ? 0 : 1);
}

/** 0251 phone_retry_slot_at: the minute (10:00 to 19:59 IST) of the day of `ms` at which this row may be re-dialled. */
export function retrySlotAt(engagementId: string, ms: number): number {
  const digest = createHash('sha256').update(`${engagementId.toLowerCase()}:${istDayOf(ms)}`, 'utf8').digest('hex');
  return windowOpenOfDay(ms, 0) + (60 + (Number.parseInt(digest.slice(0, 7), 16) % 600)) * 60_000;
}

/** 0251 phone_retry_slot_holds: when a try at `ms` is held until that day's slot, the slot; else null. */
function retrySlotHolding(p: HikuPipelinePerson, ms: number): number | null {
  const e = p.engagement;
  if (!e?.id || p.callbackOwed === true) return null;
  const asked = e.callNowAt ? Date.parse(e.callNowAt) : NaN;
  if (asked <= ms && ms - asked < CALL_NOW_COUNTS_MS) return null;
  const day = istDayOf(ms);
  const updated = e.updatedAt ? Date.parse(e.updatedAt) : NaN;
  if (e.reason === 'call_now' && Number.isFinite(updated) && istDayOf(updated) === day) return null;
  const lastDay = (p.dials ?? [])
    .filter((d) => d.dayCounted || d.reached)
    .reduce<string | null>((max, d) => (d.istDate && (!max || d.istDate > max) ? d.istDate : max), null);
  if (lastDay === null || lastDay >= day) return null;
  const slot = retrySlotAt(e.id, ms);
  return slot > ms ? slot : null;
}

export const NEXT_TRY_RULES = ['callback_time', 'callback_time_passed', 'not_before_next_eligible', 'same_day_retry', 'next_calling_day', 'retry_slot', 'calling_hours', 'due_now', 'dial_limit', 'no_answer_budget', 'moved_between_lanes', 'not_known'] as const;
export type HikuNextTryRule = (typeof NEXT_TRY_RULES)[number];

/** What Hiku may say about each rule: only what the dialler's code makes true. */
export const NEXT_TRY_WORDS: Readonly<Record<HikuNextTryRule, string>> = Object.freeze({
  callback_time: 'at the booked callback time',
  callback_time_passed: 'the booked callback time has passed and it has not been dialled or marked missed yet; when it goes out is not known from these reads',
  not_before_next_eligible: 'not before the time the dialler set for the next try',
  same_day_retry: 'one more try today, no sooner than 5 hours after the last try',
  next_calling_day: 'no more tries today; the next try is on the next calling day',
  retry_slot: 'a try on a later day than the last call: the dialler spreads these between 10:00 and 20:00 IST, each person at their own time of the day, unless the person or a recruiter asks for a call now',
  calling_hours: 'not before the calling hours open (calls go out only from 09:00 to 21:00 IST)',
  due_now: 'due now but not dialled yet, and what holds it is not in these reads: the dialler\'s daily cap, calls already running, the routing lane switches (cold / warm), the WhatsApp step before a cold call, consent, a resume not yet ready, or another application of the same person dialled today',
  dial_limit: 'three dials used in this cycle: the dialler closes it instead of calling again',
  no_answer_budget: 'its no-answer budget is used up: the dialler refuses to dial it',
  moved_between_lanes: 'moved between New Lead and Hello Christy: the dialler will not call this application',
  not_known: 'when the next try goes out is not known from these reads',
});

export interface HikuPipelineVerdict {
  reason: HikuPipelineReason;
  /** The raw state and reason codes for `other` (so Hiku can say what it is without inventing). */
  codes: string | null;
  /**
   * The next call this person has (IST shown by the shaper), or null. A booked callback is its time; anything
   * else is the EARLIEST time the dialler's own rules allow (it can be later: the daily cap, calls running).
   */
  nextCallAt: string | null;
  /** HIKU will call them without anyone acting: true / false, null when not known (the halt could not be read). */
  willBeCalled: boolean | null;
  /** Why a due call is held: the job is paused, or all calling is halted. */
  heldBy: 'job_paused' | 'calling_halted' | null;
  /** Calibration slice 3 (with `now` and the dials read): the newest dial of the row. */
  lastDial?: { at: string | null; outcome: string | null; answered: boolean } | null;
  /** Dials of this cycle that count towards its three (null: not read). */
  dialsThisCycle?: number | null;
  /** Dials of this cycle on today's IST day that count towards the two a day (null: not read). */
  dialsTodayIst?: number | null;
  /** Which of the dialler's rules decides the next try (null: no call HIKU makes on its own). */
  nextTry?: HikuNextTryRule | null;
}

type NextTry = { rule: HikuNextTryRule; at: number | null };

/** The next try of a row HIKU calls on its own, from the dialler's rules above. Pure. */
function nextTryOf(p: HikuPipelinePerson, now: number, retrySlotOn: boolean): NextTry {
  const next = nextTryBeforeSlot(p, now);
  if (!retrySlotOn || next.rule === 'not_known') return next;
  const slot = retrySlotHolding(p, next.at ?? now);
  return slot === null ? next : { rule: 'retry_slot', at: slot };
}

/** The same without the re-dial slot (rule 6). */
function nextTryBeforeSlot(p: HikuPipelinePerson, now: number): NextTry {
  const e = p.engagement as NonNullable<HikuPipelinePerson['engagement']>;
  // A booked row with no live slot is never due (0216 due read: a scheduled row waits for its slot).
  if (e.state === 'scheduled') return { rule: 'not_known', at: null };
  const dials = p.dials;
  const today = istDayOf(now);
  const closesToday = windowOpenOfDay(now, 0) + (WINDOW_CLOSE_MIN - WINDOW_OPEN_MIN) * 60_000;
  const holds: Array<{ rule: HikuNextTryRule; at: number }> = [];
  const nextEligible = e.nextEligibleAt ? Date.parse(e.nextEligibleAt) : NaN;
  if (Number.isFinite(nextEligible) && nextEligible > now) holds.push({ rule: 'not_before_next_eligible', at: nextEligible });
  if (dials) {
    const todayCount = dials.filter((d) => d.dayCounted && d.istDate === today).length;
    if (todayCount >= DIALLER_MAX_DIALS_PER_IST_DAY) holds.push({ rule: 'next_calling_day', at: windowOpenOfDay(now, 1) });
    const last = dials[0];
    const lastAt = last?.at ? Date.parse(last.at) : NaN;
    if (e.state === 'awaiting_retry' && last && last.istDate === today && Number.isFinite(lastAt)) {
      // Released the same IST day only once 5 hours have passed; else when the day rolls. A release at or
      // after 21:00 IST cannot dial today either.
      const release = lastAt + DIALLER_SAME_DAY_RETRY_DELAY_MS;
      if (istDayOf(release) !== today || release >= closesToday) holds.push({ rule: 'next_calling_day', at: windowOpenOfDay(now, 1) });
      else if (release > now) holds.push({ rule: 'same_day_retry', at: release });
    }
  } else if (holds.length === 0) {
    // The day's dials were not read: whether today's two are used is not known.
    return { rule: 'not_known', at: null };
  }
  if (holds.length === 0) {
    const open = windowOpenAtOrAfter(now);
    return open > now ? { rule: 'calling_hours', at: open } : { rule: 'due_now', at: null };
  }
  const latest = holds.reduce((a, b) => (b.at > a.at ? b : a));
  const at = windowOpenAtOrAfter(latest.at);
  // A time outside the calling hours moves to the next opening, and the calling hours are then the reason.
  return { rule: at > latest.at ? 'calling_hours' : latest.rule, at };
}

/**
 * One person's plain reason. Pure: the same facts give the same answer. With `job.now` (calibration slice 3)
 * the next call is worked out from the dialler's own rules (nextTryOf) and the last dial and the dial counts
 * come back too; without it, the next call is the row's next_eligible_at as before.
 */
export function classifyInProcess(p: HikuPipelinePerson, job: { live: boolean; halted: boolean | null; now?: number; retrySlotOn?: boolean }): HikuPipelineVerdict {
  const e = p.engagement;
  const codes = e ? `${e.state}${e.reason ? `/${e.reason}` : ''}` : null;
  let reason: HikuPipelineReason;
  let nextCallAt: string | null = null;
  if (!e) reason = 'not_queued';
  else if (ON_CALL_STATES.has(e.state)) reason = 'on_a_call';
  else if (USED_UP_STATES.has(e.state) && e.reason !== null && USED_UP_REASONS.test(e.reason)) reason = 'attempts_used_up';
  // A completed cycle waits for its score only when its last dial was answered; one that closed on an
  // unanswered or busy dial (completed/same_day_retry_due, exhausted) will not be called again.
  else if (e.state === 'completed') reason = !p.lastAttempt || p.lastAttempt.answered ? 'awaiting_score' : 'attempts_used_up';
  else if (e.state !== 'pending_prereqs' && !WAITING_STATES.has(e.state)) reason = 'other';
  else if (p.archivedInAshby) reason = 'archived';
  else if (p.doNotCall) reason = 'do_not_call';
  else if (e.state === 'pending_prereqs' && e.reason === 'phone_invalid') reason = 'no_usable_number';
  else if (e.state === 'pending_prereqs' && e.reason === 'duplicate_application') reason = 'duplicate';
  else if (e.state === 'pending_prereqs') reason = 'other';
  // They got in touch after their calls were over: nothing dials this round until they ask for a call.
  else if (e.reason === 'inbound_waiting') reason = 'other';
  else if (p.callbackAt) {
    reason = 'callback_booked';
    nextCallAt = p.callbackAt;
  } else if (e.reason === 'appointment_missed') {
    // A booked callback nobody answered: the cycle is back to eligible with a new call due.
    reason = 'missed_callback_retry_due';
    nextCallAt = e.nextEligibleAt;
  } else if (!p.lastAttempt) {
    reason = 'first_call_due';
    nextCallAt = e.nextEligibleAt;
  } else if (p.lastAttempt.outcome && HUNG_UP_OUTCOMES.has(p.lastAttempt.outcome)) {
    reason = 'hung_up_retry_due';
    nextCallAt = e.nextEligibleAt;
  } else if (!p.lastAttempt.answered && (p.lastAttempt.outcome === null || NO_ANSWER_OUTCOMES.has(p.lastAttempt.outcome))) {
    reason = 'no_answer_retry_due';
    nextCallAt = e.nextEligibleAt;
  } else {
    reason = 'other';
    nextCallAt = e.nextEligibleAt;
  }
  // Calibration slice 3: the dials, and the next try by the dialler's rules.
  let extra: Pick<HikuPipelineVerdict, 'lastDial' | 'dialsThisCycle' | 'dialsTodayIst' | 'nextTry'> = {};
  if (job.now !== undefined) {
    const today = istDayOf(job.now);
    const d = p.dials;
    const newest = d?.[0];
    extra = {
      lastDial: newest ? { at: newest.at, outcome: newest.outcome, answered: newest.answered } : p.lastAttempt ? { at: null, ...p.lastAttempt } : null,
      dialsThisCycle: d ? d.filter((x) => x.reached).length : null,
      dialsTodayIst: d ? d.filter((x) => x.dayCounted && x.istDate === today).length : null,
      nextTry: null,
    };
    if (AUTO_CALL.has(reason) && e) {
      if (p.routingBlocked === true) {
        extra.nextTry = 'moved_between_lanes';
        nextCallAt = null;
      } else if (typeof e.noAnswerAttempts === 'number' && typeof e.noAnswerLimit === 'number' && e.noAnswerAttempts >= e.noAnswerLimit) {
        // 0208 admit: initial, no-answer retry and scheduled dials are all refused.
        extra.nextTry = 'no_answer_budget';
        nextCallAt = null;
      } else if (reason === 'callback_booked') {
        // Never a past time as "next": a slot already started is due, not booked ahead.
        const slot = p.callbackAt ? Date.parse(p.callbackAt) : NaN;
        if (Number.isFinite(slot) && slot <= job.now) {
          extra.nextTry = 'callback_time_passed';
          nextCallAt = null;
        } else {
          extra.nextTry = 'callback_time';
        }
      } else if (
        (e.state === 'eligible' || e.state === 'awaiting_retry')
        && extra.dialsThisCycle !== null && (extra.dialsThisCycle as number) >= DIALLER_MAX_DIALS_PER_CYCLE
        && e.sessionBound === false && p.callbackOwed === false
      ) {
        // 0199: the next cold admission closes the row (abandoned_no_answer / dial_limit_reached).
        reason = 'attempts_used_up';
        nextCallAt = null;
        extra.nextTry = 'dial_limit';
      } else {
        const next = nextTryOf(p, job.now, job.retrySlotOn === true);
        extra.nextTry = next.rule;
        nextCallAt = next.at === null ? null : new Date(next.at).toISOString();
      }
    }
  }
  let willBeCalled: boolean | null = false;
  let heldBy: HikuPipelineVerdict['heldBy'] = null;
  const never = extra.nextTry === 'moved_between_lanes' || extra.nextTry === 'no_answer_budget';
  // Review: due now and still not dialled means something these reads cannot see may hold it: not known.
  const unknownHold = extra.nextTry === 'due_now' || extra.nextTry === 'not_known' || extra.nextTry === 'callback_time_passed';
  if (AUTO_CALL.has(reason) && !never) {
    if (!job.live) {
      heldBy = 'job_paused';
    } else if (job.halted === true) {
      heldBy = 'calling_halted';
    } else {
      willBeCalled = job.halted === null || unknownHold ? null : true;
    }
  }
  return { reason, codes: reason === 'other' ? codes : null, nextCallAt, willBeCalled, heldBy, ...extra };
}

// ── the reads ───────────────────────────────────────────────────────────

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

async function rowsOf(query: PromiseLike<{ data: unknown; error: unknown }>): Promise<Row[]> {
  const { data, error } = await query;
  if (error) throw new HikuStoreError('hiku_pipeline_read');
  return Array.isArray(data) ? (data as Row[]) : [];
}

/** The data API's own cap on rows per request (app/supabase/config.toml `max_rows`). */
export const PAGE_CAP = 1_000;
/** Phone rows per attempts / appointments request: a few dials each stays far under PAGE_CAP. */
const ATTEMPT_BATCH = 20;

/** Like byChunks, and the ids of every chunk whose answer came back at the cap (its rows may be incomplete). */
async function byChunksCapped(ids: readonly string[], size: number, read: (chunk: string[]) => PromiseLike<{ data: unknown; error: unknown }>): Promise<{ rows: Row[]; capped: Set<string> }> {
  const rows: Row[] = [];
  const capped = new Set<string>();
  for (const chunk of chunkIds([...ids], size)) {
    const got = await rowsOf(read(chunk));
    if (got.length >= PAGE_CAP) for (const id of chunk) capped.add(id);
    rows.push(...got);
  }
  return { rows, capped };
}

/** Each chunk of ids read one after another (a big job is still a handful of requests per table). */
async function byChunks(ids: readonly string[], read: (chunk: string[]) => PromiseLike<{ data: unknown; error: unknown }>): Promise<Row[]> {
  const out: Row[] = [];
  for (const chunk of chunkIds([...ids], BATCH)) out.push(...(await rowsOf(read(chunk))));
  return out;
}

/** 0256 phone_engagement_reached_dials, for one attempt row. */
export function reachedDial(a: Row): boolean {
  const answered = typeof a.answered_at === 'string';
  return a.kind !== 'inbound'
    && !(a.state === 'abandoned' && a.abandon_reason === 'infra_deferred')
    && a.outcome_class !== 'provider_error'
    && !((a.outcome_class === 'cancelled' || a.outcome_class === 'window_closed') && !answered);
}

/** 0208 admit_phone_attempt's daily count, for one attempt row. */
function dayCountedDial(a: Row): boolean {
  return ['initial', 'no_answer_retry', 'scheduled'].includes(String(a.kind)) && !(a.state === 'abandoned' && a.abandon_reason === 'infra_deferred');
}

/** A row's dials, newest first (attempt_seq), as the dialler counts them. */
export function dialsFromRows(rows: readonly Row[]): HikuPipelineDial[] {
  return [...rows]
    .sort((x, y) => (int(y.attempt_seq) ?? 0) - (int(x.attempt_seq) ?? 0))
    .map((a) => ({
      at: str(a.admitted_at) ?? str(a.created_at),
      istDate: str(a.ist_date),
      kind: str(a.kind),
      outcome: str(a.outcome_class),
      answered: typeof a.answered_at === 'string',
      reached: reachedDial(a),
      dayCounted: dayCountedDial(a),
    }));
}

/** 0199 phone_engagement_callback_owed: a spent slot (fulfilled or missed) no placed dial has followed. */
export function callbackOwed(slotStarts: readonly string[], attempts: readonly Row[]): boolean {
  return slotStarts.some((start) => {
    const s = Date.parse(start);
    return !attempts.some((a) => {
      const at = str(a.admitted_at);
      return at !== null && Number.isFinite(s) && Date.parse(at) >= s && a.kind !== 'reconnect' && a.outcome_class !== 'provider_error'
        && !((a.outcome_class === 'cancelled' || a.outcome_class === 'window_closed') && typeof a.answered_at !== 'string')
        && !(a.state === 'abandoned' && a.abandon_reason === 'infra_deferred');
    });
  });
}

/** The phone number's digest as the do-not-call register keys it (0016 sha256_hex: hex of the text). */
export function phoneDigest(phone: string): string {
  return createHash('sha256').update(phone, 'utf8').digest('hex');
}

export function createSupabasePipelineReader(client: SupabaseClient): HikuPipelineReader {
  return async ({ jobId, ownerId }) => {
    const maps = await rowsOf(client.from('ashby_job_mappings').select('id, status, archived_at').eq('id', jobId).limit(1));
    const mapping = maps[0] ? { status: str(maps[0].status), archived: maps[0].archived_at !== null && maps[0].archived_at !== undefined } : null;
    if (!mapping) return { mapping: null, inProcess: [], truncated: false };

    let facts = client
      .from('candidate_list_facts')
      .select('candidate_id')
      .eq('ashby_job_mapping_id', jobId)
      .eq('candidate_group', 'in_process')
      .order('candidate_id', { ascending: true })
      .limit(PIPELINE_IN_PROCESS_MAX);
    if (ownerId !== null) facts = facts.eq('owner_id', ownerId);
    const factRows = await rowsOf(facts);
    const truncated = factRows.length >= PIPELINE_IN_PROCESS_MAX;
    const wanted = factRows.slice(0, PIPELINE_IN_PROCESS_MAX).map((r) => str(r.candidate_id)).filter((id): id is string => id !== null);
    if (wanted.length === 0) return { mapping, inProcess: [], truncated };

    // The live candidates row: the owner's scope checked once more, the name, the number's digest.
    const cands = (await byChunks(wanted, (chunk) => client.from('candidates').select('id, name, owner_id, phone_e164').in('id', chunk)))
      .filter((c) => ownerId === null || c.owner_id === ownerId);
    const ids = cands.map((c) => str(c.id)).filter((id): id is string => id !== null);

    const engagements = await byChunks(ids, (chunk) => client
      .from('phone_engagements')
      .select('id, candidate_id, application_link_id, state, state_reason, next_eligible_at, no_answer_attempts, no_answer_limit, cycle_number, session_id, created_at, updated_at, call_now_at')
      .in('candidate_id', chunk));
    const linkIds = [...new Set(engagements.map((e) => str(e.application_link_id)).filter((id): id is string => id !== null))];
    const links = await byChunks(linkIds, (chunk) => client.from('ashby_application_links').select('id, job_mapping_id, terminal_state, routing_block').in('id', chunk));
    const linkById = new Map(links.map((l) => [str(l.id), l]));

    // The latest row per candidate, this job's first.
    const chosen = new Map<string, Row>();
    const rank = (e: Row) => [linkById.get(str(e.application_link_id))?.job_mapping_id === jobId ? 1 : 0, int(e.cycle_number) ?? 0, str(e.created_at) ?? ''] as const;
    for (const e of engagements) {
      const cid = str(e.candidate_id);
      if (!cid) continue;
      const prev = chosen.get(cid);
      if (!prev) {
        chosen.set(cid, e);
        continue;
      }
      const [a1, a2, a3] = rank(e);
      const [b1, b2, b3] = rank(prev);
      if (a1 > b1 || (a1 === b1 && (a2 > b2 || (a2 === b2 && a3 > b3)))) chosen.set(cid, e);
    }
    const engIds = [...chosen.values()].map((e) => str(e.id)).filter((id): id is string => id !== null);
    const chosenLinks = [...chosen.values()].map((e) => str(e.application_link_id)).filter((id): id is string => id !== null);

    const [attemptRead, slotRead, progress, byCandidate, byPhone, dialRules] = await Promise.all([
      // Every dial of the chosen rows, in small batches: the data API returns at most PAGE_CAP rows a request, so
      // a batch that comes back full has unknown counts (the rows' dials are then "not read", never a number).
      byChunksCapped(engIds, ATTEMPT_BATCH, (chunk) => client.from('phone_call_attempts').select('engagement_id, attempt_seq, kind, state, abandon_reason, outcome_class, answered_at, admitted_at, created_at, ist_date').in('engagement_id', chunk).order('attempt_seq', { ascending: false }).limit(PAGE_CAP)),
      // Live slots (the callback) and spent ones (whether a dial is still owed to one: 0199).
      byChunksCapped(engIds, ATTEMPT_BATCH, (chunk) => client.from('phone_appointments').select('engagement_id, starts_at, status').in('engagement_id', chunk).in('status', ['scheduled', 'confirmed', 'fulfilled', 'missed']).limit(PAGE_CAP)),
      byChunks(chosenLinks, (chunk) => client.from('ashby_application_progress').select('application_link_id, status').in('application_link_id', chunk)),
      byChunks(ids, (chunk) => client.from('phone_suppressions').select('candidate_id').in('candidate_id', chunk)),
      byChunks(
        cands.map((c) => (typeof c.phone_e164 === 'string' && c.phone_e164 !== '' ? phoneDigest(c.phone_e164) : null)).filter((d): d is string => d !== null),
        (chunk) => client.from('phone_suppressions').select('phone_sha256').in('phone_sha256', chunk),
      ),
      rowsOf(client.from('phone_dial_rules').select('retry_slot_on').limit(1)),
    ]);
    const attempts = attemptRead.rows;
    const appointments = slotRead.rows;
    const lastAttempt = new Map<string, Row>();
    const dialsOf = new Map<string, Row[]>();
    for (const a of attempts) {
      const eid = str(a.engagement_id);
      if (!eid) continue;
      const prev = lastAttempt.get(eid);
      if (!prev || (int(a.attempt_seq) ?? 0) > (int(prev.attempt_seq) ?? 0)) lastAttempt.set(eid, a);
      dialsOf.set(eid, [...(dialsOf.get(eid) ?? []), a]);
    }
    const callback = new Map<string, string>();
    const spentSlots = new Map<string, string[]>();
    for (const a of appointments) {
      const eid = str(a.engagement_id);
      const at = str(a.starts_at);
      if (!eid || !at) continue;
      if (a.status === 'fulfilled' || a.status === 'missed') spentSlots.set(eid, [...(spentSlots.get(eid) ?? []), at]);
      else if (!callback.has(eid) || at < (callback.get(eid) as string)) callback.set(eid, at);
    }
    const archivedLinks = new Set(progress.filter((p) => p.status === 'Archived').map((p) => str(p.application_link_id)));
    const dncCandidates = new Set(byCandidate.map((s) => str(s.candidate_id)));
    const dncPhones = new Set(byPhone.map((s) => str(s.phone_sha256)));

    const inProcess: HikuPipelinePerson[] = cands.map((c) => {
      const cid = str(c.id) as string;
      const e = chosen.get(cid) ?? null;
      const eid = e ? str(e.id) : null;
      const linkId = e ? str(e.application_link_id) : null;
      const link = linkId ? linkById.get(linkId) : undefined;
      const a = eid ? lastAttempt.get(eid) : undefined;
      const phone = typeof c.phone_e164 === 'string' && c.phone_e164 !== '' ? phoneDigest(c.phone_e164) : null;
      return {
        candidateId: cid,
        name: str(c.name),
        engagement: e ? { ...(eid ? { id: eid } : {}), updatedAt: str(e.updated_at), callNowAt: str(e.call_now_at), state: str(e.state) ?? 'unknown', reason: str(e.state_reason), nextEligibleAt: str(e.next_eligible_at), noAnswerAttempts: int(e.no_answer_attempts), noAnswerLimit: int(e.no_answer_limit), sessionBound: str(e.session_id) !== null } : null,
        lastAttempt: a ? { outcome: str(a.outcome_class), answered: typeof a.answered_at === 'string' } : null,
        ...(eid && !attemptRead.capped.has(eid) ? { dials: dialsFromRows(dialsOf.get(eid) ?? []) } : {}),
        ...(eid && !attemptRead.capped.has(eid) && !slotRead.capped.has(eid) ? { callbackOwed: callbackOwed(spentSlots.get(eid) ?? [], dialsOf.get(eid) ?? []) } : {}),
        ...(link ? { routingBlocked: link.routing_block !== null && link.routing_block !== undefined } : {}),
        callbackAt: eid ? callback.get(eid) ?? null : null,
        doNotCall: dncCandidates.has(cid) || (phone !== null && dncPhones.has(phone)),
        archivedInAshby: (linkId !== null && archivedLinks.has(linkId)) || (link !== undefined && link.terminal_state !== null && link.terminal_state !== undefined),
      };
    });
    return { mapping, inProcess, retrySlotOn: dialRules[0]?.retry_slot_on === true, truncated };
  };
}
