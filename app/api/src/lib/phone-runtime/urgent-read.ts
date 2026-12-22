/**
 * lib/phone-runtime/urgent-read.ts — the due pass's ONE urgent read, built
 * from the two urgent queues that can feed it (M053):
 *
 *   * WhatsApp "Call me now" taps (0230, `list_phone_wa_tap_due`), and
 *   * Ashby partner Call now (0214, `list_phone_call_now_due`).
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
 *   2. Both halves read with the same input. Taps first (the candidate is
 *      waiting on their phone), then Call now, each in its own order.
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
): UrgentReadFn | undefined {
  // Rule 1. A single half is passed through untouched (today's reader when
  // only Call now is on: the same calls, the same rows, the same errors).
  if (callNow === undefined && waTap === undefined) return undefined;
  if (waTap === undefined) return callNow;
  if (callNow === undefined) return waTap;

  return async (input: PhoneDialableDueInput): Promise<readonly DuePhoneEngagement[]> => {
    const limit = !Number.isFinite(input.limit) || input.limit < 1 ? 1 : Math.floor(input.limit);
    // Rule 2 and 5: both halves read (in parallel), each failure kept apart (a failed half reads as null).
    const settle = (read: UrgentReadFn): Promise<readonly DuePhoneEngagement[] | null> =>
      Promise.resolve().then(() => read(input)).then((rows) => rows, () => null);
    const [taps, calls] = await Promise.all([settle(waTap), settle(callNow)]);
    if (taps === null && calls === null) {
      throw new Error('phone_runtime_urgent_read_error');
    }
    const out: DuePhoneEngagement[] = [];
    const seen = new Set<string>();
    for (const half of [taps, calls]) {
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
