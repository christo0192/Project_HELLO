/**
 * The staff-trial marker of a Meet booking (M044 S01, dark): an admin or an interviewer marks a booking as a staff
 * trial on the Meet bookings page, so `R1_MEET_VIDEO_SOURCE=staff` (video-config.ts) creates its bot
 * with the candidate-only video while every other booking keeps today's. The route is
 * `PUT /api/interview-rounds/meet-bookings/{id}/staff-trial` (routes/r1-meet-bookings.ts), which
 * audits every change of the marker.
 *
 * WHEN IT MAY CHANGE.
 *  - No bot yet (pending, unmatched_application, unmapped_scheduler or blocked, and no
 *    `recall_bot_id`): the marker is stored; the bot, when it is made, reads it.
 *  - `bot_scheduled` (Recall has not sent the bot to the call): the marker may change too. When the
 *    change would NOT alter the body that bot was created with (video off, or `R1_MEET_VIDEO_SOURCE`
 *    other than `staff`, or the bot already records what the new marker asks for), only the marker is
 *    stored and the bot is left alone. When it WOULD (video on, `staff`, and the bot's recorded source
 *    differs from the new effective one), the scheduled bot is REPLACED by the machinery the public
 *    move uses (public/manage.ts), in its order and with its guards:
 *      1. the move's cutoff: never within `R1_MEET_PUBLIC_MANAGE_CUTOFF_MINUTES` (default 30) of the
 *         slot start, which also keeps the next bot a scheduled one (join_at well over Recall's 10-minute
 *         lead, so it can never get 507), and never when the replace could not take a new generation;
 *      2. `releaseRecallBot(..., 'undispatched_only')`: one GET, then DELETE of a bot Recall has not
 *         dispatched. Dispatched (the GET says so, or the DELETE answers 405) = nothing is removed and
 *         the answer is `locked`;
 *      3. `set_bot('replace')`: version + 1 and key_attempt 0, so the next create's Idempotency-Key
 *         (`...-v<version>-k0`) is new and can never meet the cached answer of the first create;
 *      4. the marker, on the new generation only (a conditional update on `pending`, no bot, that
 *         version and the value it replaces), BEFORE
 *      5. the existing `ensure_bot` job, which creates the next bot from the persisted row and writes
 *         what it records (`video_source`) when it attaches it.
 *    A failure after Recall removed the bot is recovered as the move recovers it: a lost DELETE reply
 *    gets one confirming GET; a replace never answered is sent once while the booking still names the
 *    removed bot at the same generation; `ensure_bot` is always queued, so the booking always gets a
 *    bot (and maintenance re-drives a pending booking left untouched for 10 minutes).
 *  - Anything else (the bot is joining or in the call, or the booking is finished): `locked`.
 *
 * TRUTHFUL. The marker is written only after the bot it would describe is gone, on the generation
 * whose bot `ensure_bot` will make from it; `video_source` always describes the bot actually attached.
 * So a failure part-way leaves either the old bot and the old marker, or the old marker and a new bot
 * made from it: never a marker that claims a bot it did not get, and the staff read shows both.
 *
 * IDEMPOTENT. Asking for the value the booking already has is `ok` with `changed: false`, whatever the
 * status, and writes nothing (so nothing is audited). Logs are closed words only: never an id.
 *
 * The client and ports are arguments: loading this module reads no environment and performs no I/O.
 */

import type { supabase } from '../../supabase.js';
import { hasFullAccess } from '../../rbac.js';
import type { R1StaffActor } from '../recording/access.js';
import { readR1MeetBooking, type R1MeetBookingView } from './bookings-read.js';
import { R1MeetJobError, R1_MEET_MAX_VERSION, r1MeetJobs, type R1MeetJobSpec } from './jobs.js';
import { r1MeetBotEnded, releaseRecallBot, type R1MeetLog, type R1MeetReleasePort } from './recall-actions.js';
import { createR1MeetStore, type R1MeetBooking, type R1MeetStore } from './runtime-store.js';
import { r1MeetEffectiveVideoSource, r1MeetVideoSourceSwitch, r1MeetVideoSwitch } from './video-config.js';

type Db = typeof supabase;

/** The statuses in which a booking holds no bot (0142's machine), so its marker is only stored. Frozen. */
export const R1_MEET_STAFF_TRIAL_STATUSES = Object.freeze([
  'pending',
  'unmatched_application',
  'unmapped_scheduler',
  'blocked',
] as const);

/** The one status in which the bot exists but has not been sent to the call: it may be replaced. */
export const R1_MEET_STAFF_TRIAL_REPLACEABLE_STATUS = 'bot_scheduled';

/** The move's own cutoff default (R1_MEET_PUBLIC_MANAGE_CUTOFF_MINUTES, config.ts), used while that knob is unset. */
export const R1_MEET_STAFF_TRIAL_DEFAULT_CUTOFF_MINUTES = 30;

/** Why the marker cannot change now. Closed words, also the 409 body's `reason`. */
export type R1MeetStaffTrialLock =
  | 'bot_dispatched'
  | 'starting_soon'
  | 'finished'
  | 'booking_changed'
  | 'no_generation';

export type R1MeetStaffTrialResult =
  | {
      readonly kind: 'ok';
      readonly changed: boolean;
      /** The scheduled bot was removed and the next one queued (it records the new marker). */
      readonly botReplaced: boolean;
      readonly booking: R1MeetBookingView;
    }
  | { readonly kind: 'locked'; readonly reason: R1MeetStaffTrialLock }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'unavailable' };

export interface R1MeetStaffTrialDeps {
  readonly db: Db;
  readonly now: () => number;
  /** Where `R1_MEET_VIDEO_ENABLED` and `R1_MEET_VIDEO_SOURCE` are read. */
  readonly env: NodeJS.ProcessEnv;
  /** The move's cutoff in minutes (R1_MEET_PUBLIC_MANAGE_CUTOFF_MINUTES). */
  readonly cutoffMinutes: number;
  /** The release-only Recall port, or null while Meet's Recall side is not configured. */
  readonly recall: () => R1MeetReleasePort | null;
  /** The existing queue: forwards the spec's payload, dedupKey and maxAttempts unchanged. */
  readonly enqueue: (spec: R1MeetJobSpec) => Promise<void>;
  readonly log: R1MeetLog;
}

/** Closed log words. */
export const R1_MEET_STAFF_TRIAL_LOGS = Object.freeze({
  /** info: the scheduled bot was removed and the next one queued. */
  botReplaced: 'r1_meet_staff_trial_bot_replaced',
  /** error: a step of the replace failed; `error_type` names the step. */
  replaceFailed: 'r1_meet_staff_trial_replace_failed',
});

const FORBIDDEN = Object.freeze({ kind: 'forbidden' as const });
const NOT_FOUND = Object.freeze({ kind: 'not_found' as const });
const UNAVAILABLE = Object.freeze({ kind: 'unavailable' as const });
const locked = (reason: R1MeetStaffTrialLock) => Object.freeze({ kind: 'locked' as const, reason });

const OPEN: ReadonlySet<string> = new Set(R1_MEET_STAFF_TRIAL_STATUSES);
const TERMINAL: ReadonlySet<string> = new Set(['completed', 'cancelled', 'failed', 'drained']);
const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The booking as the HR read answers it, after the change (or the no-change). */
async function answer(
  deps: R1MeetStaffTrialDeps,
  actor: R1StaffActor,
  bookingId: string,
  changed: boolean,
  botReplaced: boolean,
): Promise<R1MeetStaffTrialResult> {
  const read = await readR1MeetBooking(deps.db, actor, bookingId);
  if (read.kind === 'ok') return Object.freeze({ kind: 'ok' as const, changed, botReplaced, booking: read.booking });
  return read.kind === 'not_found' ? NOT_FOUND : UNAVAILABLE;
}

/** The booking, `null` when there is none, or `unavailable` on a database error or a drifted row. */
async function readBooking(store: R1MeetStore, bookingId: string): Promise<R1MeetBooking | null | 'unavailable'> {
  try {
    return await store.getBooking(bookingId);
  } catch (error) {
    if (error instanceof R1MeetJobError) return 'unavailable';
    throw error;
  }
}

/**
 * Would changing the marker of this scheduled booking change the body of its bot? Only when video is
 * on, `R1_MEET_VIDEO_SOURCE` is `staff` and the new effective source is not what the attached bot
 * records (a bot whose source was never said recorded today's video). A malformed setting reads as
 * `speaker` here as at create (its alert is the create's): then nothing would change.
 */
export function r1MeetStaffTrialNeedsReplace(
  env: NodeJS.ProcessEnv,
  booking: Pick<R1MeetBookingView, 'video_source'>,
  staffTrial: boolean,
): boolean {
  if (!r1MeetVideoSwitch(env).enabled) return false;
  const setting = r1MeetVideoSourceSwitch(env).setting;
  if (setting !== 'staff') return false;
  return r1MeetEffectiveVideoSource(setting, staffTrial) !== (booking.video_source ?? 'speaker');
}

/** The conditions a marker write repeats, besides the booking id and the value it replaces. */
type MarkerGuard =
  | { readonly kind: 'no_bot' }
  | { readonly kind: 'scheduled'; readonly botId: string }
  | { readonly kind: 'new_generation'; readonly version: number };

/** Store the marker with one conditional update; `true` when it changed. */
async function storeMarker(db: Db, bookingId: string, staffTrial: boolean, guard: MarkerGuard): Promise<boolean | 'unavailable'> {
  let q = db.from('r1_meet_bookings').update({ staff_trial: staffTrial }).eq('id', bookingId);
  if (guard.kind === 'no_bot') q = q.in('status', [...R1_MEET_STAFF_TRIAL_STATUSES]).is('recall_bot_id', null);
  else if (guard.kind === 'scheduled') q = q.eq('status', R1_MEET_STAFF_TRIAL_REPLACEABLE_STATUS).eq('recall_bot_id', guard.botId);
  else q = q.eq('status', 'pending').is('recall_bot_id', null).eq('version', guard.version);
  const { data, error } = await q.eq('staff_trial', !staffTrial).select('id');
  if (error || !Array.isArray(data)) return 'unavailable';
  return data.length === 1;
}

/** After a conditional update matched nothing: someone set the value first, or the booking moved on. */
async function settle(
  deps: R1MeetStaffTrialDeps,
  actor: R1StaffActor,
  store: R1MeetStore,
  bookingId: string,
  staffTrial: boolean,
): Promise<R1MeetStaffTrialResult> {
  const after = await readBooking(store, bookingId);
  if (after === 'unavailable') return UNAVAILABLE;
  if (after === null) return NOT_FOUND;
  if (after.staffTrial === staffTrial) return answer(deps, actor, bookingId, false, false);
  return locked(TERMINAL.has(after.status) ? 'finished' : 'booking_changed');
}

/**
 * Mark (`staffTrial: true`) or unmark one booking. `bookingId` must already be a lower-case uuid (the
 * route canonicalises it). Admin or interviewer (M056), and active. Never rejects.
 */
export async function setR1MeetStaffTrial(
  deps: R1MeetStaffTrialDeps,
  actor: R1StaffActor,
  bookingId: string,
  staffTrial: boolean,
): Promise<R1MeetStaffTrialResult> {
  if (actor.active !== true || !hasFullAccess(actor.appRole)) return FORBIDDEN;
  if (!LOWER_UUID.test(bookingId) || typeof staffTrial !== 'boolean') return NOT_FOUND;
  try {
    const store = createR1MeetStore(deps.db);
    const booking = await readBooking(store, bookingId);
    if (booking === 'unavailable') return UNAVAILABLE;
    if (booking === null) return NOT_FOUND;
    if (booking.staffTrial === staffTrial) return answer(deps, actor, bookingId, false, false);

    // No bot yet: the bot, when it is made, reads the marker.
    if (OPEN.has(booking.status) && booking.recallBotId === null) {
      const stored = await storeMarker(deps.db, bookingId, staffTrial, { kind: 'no_bot' });
      if (stored === 'unavailable') return UNAVAILABLE;
      return stored ? answer(deps, actor, bookingId, true, false) : settle(deps, actor, store, bookingId, staffTrial);
    }
    if (TERMINAL.has(booking.status)) return locked('finished');
    if (booking.status !== R1_MEET_STAFF_TRIAL_REPLACEABLE_STATUS || booking.recallBotId === null) {
      return locked('bot_dispatched');
    }

    // A scheduled bot. What it records, as the admin read says it.
    const view = await readR1MeetBooking(deps.db, actor, bookingId);
    if (view.kind !== 'ok') return view.kind === 'not_found' ? NOT_FOUND : UNAVAILABLE;
    if (!r1MeetStaffTrialNeedsReplace(deps.env, view.booking, staffTrial)) {
      // The marker changes nothing about this bot: store it, leave the bot alone.
      const stored = await storeMarker(deps.db, bookingId, staffTrial, { kind: 'scheduled', botId: booking.recallBotId });
      if (stored === 'unavailable') return UNAVAILABLE;
      return stored ? answer(deps, actor, bookingId, true, false) : settle(deps, actor, store, bookingId, staffTrial);
    }
    return replaceScheduledBot(deps, actor, store, booking, staffTrial);
  } catch {
    return UNAVAILABLE;
  }
}

/** What Recall did with the scheduled bot, and whether the replace CAS was answered (public/manage.ts). */
interface Held {
  release: 'kept' | 'unknown' | 'removed';
  replace: 'none' | 'unknown' | 'answered';
}

/** The replace, in the move's order (see the header). */
async function replaceScheduledBot(
  deps: R1MeetStaffTrialDeps,
  actor: R1StaffActor,
  store: R1MeetStore,
  booking: R1MeetBooking,
  staffTrial: boolean,
): Promise<R1MeetStaffTrialResult> {
  const botId = booking.recallBotId!;
  // The move's guards, before anything is removed.
  if (deps.now() >= Date.parse(booking.startAt) - deps.cutoffMinutes * 60_000) return locked('starting_soon');
  if (booking.version >= R1_MEET_MAX_VERSION) return locked('no_generation');
  const recall = deps.recall();
  if (recall === null) return UNAVAILABLE;

  const held: Held = { release: 'kept', replace: 'none' };
  const fail = (step: string) => deps.log.error({ error_category: R1_MEET_STAFF_TRIAL_LOGS.replaceFailed, error_type: step });
  try {
    const released = await releaseRecallBot(
      {
        getBot: (id) => recall.getBot(id),
        async deleteScheduledBot(id) {
          // From here a thrown reply may hide a removal: the recovery confirms it with one GET.
          held.release = 'unknown';
          await recall.deleteScheduledBot(id);
        },
        // Never reached in undispatched_only mode; a call in progress is never interrupted.
        async leaveCall() {
          throw new Error('r1_meet_staff_trial_release_dispatched');
        },
      },
      botId,
      'undispatched_only',
    );
    if (released === 'dispatched') {
      held.release = 'kept';
      return locked('bot_dispatched');
    }
    if (released !== 'gone' && released !== 'ended' && released !== 'deleted') throw new Error('r1_meet_staff_trial_release_unexpected');
    held.release = 'removed';

    held.replace = 'unknown';
    const replaced = await store.setBot({
      bookingId: booking.id,
      action: 'replace',
      expectedVersion: booking.version,
      expectedKeyAttempt: booking.keyAttempt,
      nowIso: new Date(deps.now()).toISOString(),
    });
    held.replace = 'answered';
    if (replaced.status !== 'ok') {
      // Another writer moved the booking on first: it owns the next step; ensure_bot converges.
      fail('replace_refused');
      await queueNextBot(deps, booking.id, fail);
      return locked('booking_changed');
    }
    if (replaced.bookingId !== booking.id || replaced.version !== booking.version + 1
      || replaced.keyAttempt !== 0 || replaced.bookingStatus !== 'pending') {
      throw new Error('r1_meet_staff_trial_replace_inconsistent');
    }

    // The marker on the new generation, before ensure_bot reads the row.
    let stored: boolean | 'unavailable' = 'unavailable';
    try {
      stored = await storeMarker(deps.db, booking.id, staffTrial, { kind: 'new_generation', version: replaced.version });
    } catch {
      stored = 'unavailable';
    }
    // Never lose the interview: the next bot is queued whatever happened to the marker.
    await queueNextBot(deps, booking.id, fail);
    deps.log.info({ error_category: R1_MEET_STAFF_TRIAL_LOGS.botReplaced, error_type: staffTrial ? 'marked' : 'unmarked' });
    if (stored !== true) {
      fail('marker_not_written');
      return UNAVAILABLE;
    }
    return answer(deps, actor, booking.id, true, true);
  } catch {
    if (held.release !== 'kept') await recover(deps, recall, store, booking, held, fail);
    else fail('release_failed');
    return UNAVAILABLE;
  }
}

/** Queue the existing ensure_bot job; a failure is an alert (maintenance re-drives a stuck pending booking). */
async function queueNextBot(deps: R1MeetStaffTrialDeps, bookingId: string, fail: (step: string) => void): Promise<void> {
  try {
    await deps.enqueue(r1MeetJobs.ensureBot(bookingId));
  } catch {
    fail('enqueue_failed');
  }
}

/**
 * Nothing was decided after Recall was asked to remove the bot (public/manage.ts's recovery): a lost
 * DELETE reply gets ONE confirming GET (gone or ended = removed; still there = nothing to repair; an
 * unreadable answer stays uncertain and alerts); a replace never answered is sent once while the
 * booking still names the removed bot at the same generation; then ensure_bot is queued. The marker
 * is not written on this path.
 */
async function recover(
  deps: R1MeetStaffTrialDeps,
  recall: R1MeetReleasePort,
  store: R1MeetStore,
  booking: R1MeetBooking,
  held: Held,
  fail: (step: string) => void,
): Promise<void> {
  const botId = booking.recallBotId!;
  try {
    if (held.replace !== 'answered') {
      if (held.release === 'unknown') {
        let removed: boolean;
        try {
          removed = r1MeetBotEnded(await recall.getBot(botId));
        } catch (error) {
          if ((error as { category?: unknown } | null)?.category !== 'not_found') {
            fail('release_uncertain');
            return;
          }
          removed = true;
        }
        if (!removed) {
          fail('release_failed');
          return;
        }
      }
      const current = await store.getBooking(booking.id);
      if (current !== null && current.status === R1_MEET_STAFF_TRIAL_REPLACEABLE_STATUS && current.recallBotId === botId
        && current.version === booking.version && current.keyAttempt === booking.keyAttempt) {
        await store.setBot({
          bookingId: booking.id,
          action: 'replace',
          expectedVersion: booking.version,
          expectedKeyAttempt: booking.keyAttempt,
          nowIso: new Date(deps.now()).toISOString(),
        });
      }
    }
    fail('recovered');
    await queueNextBot(deps, booking.id, fail);
  } catch {
    fail('recovery_failed');
  }
}
