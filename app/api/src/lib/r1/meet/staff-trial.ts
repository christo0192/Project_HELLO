/**
 * The staff-trial marker of a Meet booking (M044 S01, dark): an admin marks a booking as a staff
 * trial on the Meet bookings page, so `R1_MEET_VIDEO_SOURCE=staff` (video-config.ts) creates its bot
 * with the candidate-only video while every other booking keeps today's. The route is
 * `PUT /api/interview-rounds/meet-bookings/{id}/staff-trial` (routes/r1-meet-bookings.ts), which
 * audits every change.
 *
 * ONLY WHILE THE BOOKING HAS NO BOT. A bot's recording config is fixed for good when Recall makes it,
 * so a mark after that would say something untrue about the bot. The marker changes only while the
 * booking is in one of the four statuses that never hold a bot (`R1_MEET_STAFF_TRIAL_STATUSES`:
 * pending, unmatched_application, unmapped_scheduler and blocked, the undispatched statuses of
 * runtime-store.ts without bot_scheduled) AND `recall_bot_id` is null (the database's own word). From
 * bot_scheduled on, and on every finished booking, it is `locked`. The change is ONE conditional
 * UPDATE that repeats both conditions and the value it replaces, so a bot attached (or another admin's
 * change) between the read and the write can never be overwritten; the row's status, generation, key
 * and `updated_at` (which the runtime's stuck-pending sweep reads) are left as they are.
 *
 * A race the database cannot close: a bot create already in flight when the mark lands was built from
 * the booking as it was read before the mark. That bot then records today's video, and the booking's
 * `video_source` says so (`speaker`, bot-flow.ts), so the record is never wrong about the bot.
 *
 * IDEMPOTENT. Asking for the value the booking already has is `ok` with `changed: false` whatever the
 * status, and writes nothing (so nothing is audited).
 *
 * The client is an argument (type-only import of `lib/supabase`): loading this module reads no
 * environment and performs no I/O. Nothing here logs, and no row value is put in an error.
 */

import type { supabase } from '../../supabase.js';
import type { R1StaffActor } from '../recording/access.js';
import { readR1MeetBooking, type R1MeetBookingView } from './bookings-read.js';

type Db = typeof supabase;

/** The statuses in which a booking holds no bot (0142's machine), so its marker may change. Frozen. */
export const R1_MEET_STAFF_TRIAL_STATUSES = Object.freeze([
  'pending',
  'unmatched_application',
  'unmapped_scheduler',
  'blocked',
] as const);

export type R1MeetStaffTrialResult =
  | { readonly kind: 'ok'; readonly changed: boolean; readonly booking: R1MeetBookingView }
  | { readonly kind: 'locked' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'unavailable' };

const FORBIDDEN = Object.freeze({ kind: 'forbidden' as const });
const LOCKED = Object.freeze({ kind: 'locked' as const });
const NOT_FOUND = Object.freeze({ kind: 'not_found' as const });
const UNAVAILABLE = Object.freeze({ kind: 'unavailable' as const });

const STATE_SELECT = 'id, status, recall_bot_id, staff_trial';
const OPEN: ReadonlySet<string> = new Set(R1_MEET_STAFF_TRIAL_STATUSES);
const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface State {
  readonly open: boolean;
  readonly staffTrial: boolean;
}

/** The marker and whether it may change, or null (no row), or `unavailable` (an error or drift). */
async function readState(db: Db, bookingId: string): Promise<State | null | 'unavailable'> {
  const { data, error } = await db.from('r1_meet_bookings').select(STATE_SELECT).eq('id', bookingId).maybeSingle();
  if (error) return 'unavailable';
  if (data === null || data === undefined) return null;
  const row = data as Record<string, unknown>;
  const { status, recall_bot_id: botId, staff_trial: staffTrial } = row;
  if (typeof status !== 'string' || typeof staffTrial !== 'boolean') return 'unavailable';
  if (botId !== null && typeof botId !== 'string') return 'unavailable';
  return { open: OPEN.has(status) && botId === null, staffTrial };
}

/** The booking as the HR read answers it, after the change (or the no-change). */
async function answer(db: Db, actor: R1StaffActor, bookingId: string, changed: boolean): Promise<R1MeetStaffTrialResult> {
  const read = await readR1MeetBooking(db, actor, bookingId);
  if (read.kind === 'ok') return Object.freeze({ kind: 'ok' as const, changed, booking: read.booking });
  return read.kind === 'not_found' ? NOT_FOUND : UNAVAILABLE;
}

/**
 * Mark (`staffTrial: true`) or unmark one booking. `bookingId` must already be a lower-case uuid (the
 * route canonicalises it). Admin only, and active. Never rejects.
 */
export async function setR1MeetStaffTrial(
  db: Db,
  actor: R1StaffActor,
  bookingId: string,
  staffTrial: boolean,
): Promise<R1MeetStaffTrialResult> {
  if (actor.active !== true || actor.appRole !== 'admin') return FORBIDDEN;
  if (!LOWER_UUID.test(bookingId) || typeof staffTrial !== 'boolean') return NOT_FOUND;
  try {
    const before = await readState(db, bookingId);
    if (before === 'unavailable') return UNAVAILABLE;
    if (before === null) return NOT_FOUND;
    if (before.staffTrial === staffTrial) return answer(db, actor, bookingId, false);
    if (!before.open) return LOCKED;

    const { data, error } = await db
      .from('r1_meet_bookings')
      .update({ staff_trial: staffTrial })
      .eq('id', bookingId)
      .in('status', [...R1_MEET_STAFF_TRIAL_STATUSES])
      .is('recall_bot_id', null)
      .eq('staff_trial', !staffTrial)
      .select('id');
    if (error || !Array.isArray(data)) return UNAVAILABLE;
    if (data.length === 1) return answer(db, actor, bookingId, true);

    // Nothing matched: the booking moved on (a bot was attached) or someone set this value first.
    const after = await readState(db, bookingId);
    if (after === 'unavailable') return UNAVAILABLE;
    if (after === null) return NOT_FOUND;
    return after.staffTrial === staffTrial ? answer(db, actor, bookingId, false) : LOCKED;
  } catch {
    return UNAVAILABLE;
  }
}
