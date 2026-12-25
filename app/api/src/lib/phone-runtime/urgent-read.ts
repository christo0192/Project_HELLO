/**
 * lib/phone-runtime/urgent-read.ts — the due pass's ONE urgent read, built
 * from the urgent queues that can feed it (M053, M063):
 *
 *   * WhatsApp "Call me now" taps (0230, `list_phone_wa_tap_due`),
 *   * M063 WhatsApp-booked calls at their slot (0246, `list_phone_wa_book_due`),
 *     present only while WHATSAPP_BOOK_ENABLED is on,
 *   * Ashby partner Call now (0214, `list_phone_call_now_due`), and
 *   * M064 call-back presses (0253, `list_phone_callback_due`), the FOURTH
 *     argument, read first when present (only while PLIVO_CALLBACK_ENABLED is on).
 *
 * The due pass (`due-loop.ts`) takes a single `listCallNowDue` reader and is
 * NOT edited: its urgent lane, its cap of 5 offers a pass, and its halt, test
 * gate and calling-window guards stay exactly as they are. This file only
 * decides what that one reader returns.
 *
 * ── THE RULES ─────────────────────────────────────────────────────────
 *   1. Neither half present: no reader at all (`undefined`), so a pass with
 *      both switches off is today's exactly (no urgent read, no `callNow`
 *      field in its result).
 *   2. Every present half reads with the same input. Taps first (the
 *      candidate is waiting on their phone), then booked calls (a promised
 *      time), then Call now, each in its own order. With the booked half
 *      absent the composite is exactly today's (M063 parity).
 *   3. One engagement once: a row in both lists is kept at its first place.
 *   4. At most `input.limit` rows (the pass's remaining urgent budget).
 *   5. One failing half never hides the other: the reader throws only when
 *      EVERY present half threw (the pass then reports one failed urgent read,
 *      as today). The error is a bare stable code.
 */

import type { DuePhoneEngagement } from './read.js';
import type { PhoneDialableDueInput } from './due-read.js';

/** One urgent read: the shape `listCallNowDue` / `listWaTapDue` share. */
export type UrgentReadFn = (input: PhoneDialableDueInput) => Promise<readonly DuePhoneEngagement[]>;

export function composeUrgentRead(
  callNow?: UrgentReadFn,
  waTap?: UrgentReadFn,
  waBook?: UrgentReadFn,
  callBack?: UrgentReadFn,
): UrgentReadFn | undefined {
  // Rule 2: the present halves in their order (call-back, taps, booked, Call now).
  const halves = [callBack, waTap, waBook, callNow].filter((h): h is UrgentReadFn => h !== undefined);
  // Rule 1. No half: no reader. A single half is passed through untouched
  // (today's reader when only Call now is on: the same calls, the same rows,
  // the same errors).
  if (halves.length === 0) return undefined;
  if (halves.length === 1) return halves[0];

  return async (input: PhoneDialableDueInput): Promise<readonly DuePhoneEngagement[]> => {
    const limit = !Number.isFinite(input.limit) || input.limit < 1 ? 1 : Math.floor(input.limit);
    // Rule 2 and 5: every half reads (in parallel), each failure kept apart (a failed half reads as null).
    const settle = (read: UrgentReadFn): Promise<readonly DuePhoneEngagement[] | null> =>
      Promise.resolve().then(() => read(input)).then((rows) => rows, () => null);
    const read = await Promise.all(halves.map(settle));
    if (read.every((half) => half === null)) {
      throw new Error('phone_runtime_urgent_read_error');
    }
    const out: DuePhoneEngagement[] = [];
    const seen = new Set<string>();
    for (const half of read) {
      if (half === null) continue;
      for (const row of half) {
        if (out.length >= limit) return out; // Rule 4
        if (seen.has(row.engagementId)) continue; // Rule 3
        seen.add(row.engagementId);
        out.push(row);
      }
    }
    return out;
  };
}
