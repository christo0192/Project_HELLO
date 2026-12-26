/**
 * whatsapp/texts-times.ts: every new fixed text of M066 "Everyday times" (release B), in one place (ruling N22).
 *
 * EVERY TEXT HERE IS not yet confirmed: the owner has to read it before `natural_times_on` is switched on. English
 * only (the Hinglish wordings belong to release C); no dashes, no curly quotes, no emoji. The codes are written by 0261
 * and only while that switch and natural chat are both on.
 */
import { slotDayLabel, slotInstant, slotOf, slotTimeLabel } from './book-time.js';

/** not yet confirmed (T3), with up to three times as buttons. */
export const TIMES_OFFER = "Which time suits you? Tap one and I'll call you then.";
/** not yet confirmed (T4), with up to three times: no call before the time they named. {when} = "6 PM today". */
export const TIMES_OFFER_HOLD = 'Okay, not before {when}. Which time suits you?';
/** not yet confirmed (T4b), with up to three times: a call is booked and stays unless they tap one. */
export const TIMES_OFFER_MOVE = 'Your call is booked for {day} at {time}. To move it, tap a new time.';
/** not yet confirmed (T5), a call is planned; with Other times / Not interested. */
export const TIMES_SOFT = "No problem. I'll still call you within calling hours, or you can pick a time.";
/** not yet confirmed (T5, cold question not answered); with Yes, call me / Not interested. */
export const TIMES_SOFT_COLD = 'No problem. Tap a button whenever you decide.';

export const TIMES_CANDIDATE_TEXTS: readonly string[] = Object.freeze([
  TIMES_OFFER, TIMES_OFFER_HOLD, TIMES_OFFER_MOVE, TIMES_SOFT, TIMES_SOFT_COLD,
]);

/** `<days after d0>` and the clock time ("01800" = 18:00 on d0) as an IST slot; null when it is no real time. */
function slotAfter(d0: string, code: string): string | null {
  const start = slotInstant(`${d0}0000`);
  if (start === null) return null;
  const slot = `${slotOf(new Date(start.getTime() + Number(code[0]) * 86_400_000)).slice(0, 8)}${code.slice(1)}`;
  return slotInstant(slot) === null ? null : slot;
}

/** "6 PM today", "9 AM tomorrow", "2:30 PM on Mon 28 Dec", seen from the day the text goes out. */
export function whenLabel(slot: string, d0: string): string {
  const days = Math.round(((slotInstant(`${slot.slice(0, 8)}0000`)?.getTime() ?? 0) - (slotInstant(`${d0}0000`)?.getTime() ?? 0)) / 86_400_000);
  const time = slotTimeLabel(slot);
  return days === 0 ? `${time} today` : days === 1 ? `${time} tomorrow` : `${time} on ${slotDayLabel(slot)}`;
}

/** What a `bkopt*` code of 0261 says: the text and the one to three slots of its buttons. Null when it is malformed. */
export function readTimesCode(code: string): { body: string; slots: string[] } | null {
  const m = /^(?:bkopt|bkopt([hm])_([0-9]{5}))_([0-9]{8})((?:_[0-9]{5}){1,3})$/.exec(code);
  if (m === null) return null;
  const d0 = m[3]!;
  const slots = m[4]!.slice(1).split('_').map((c) => slotAfter(d0, c));
  if (slots.some((s) => s === null)) return null;
  const at = m[2] === undefined ? null : slotAfter(d0, m[2]);
  if (m[1] !== undefined && at === null) return null;
  const body = m[1] === 'h' ? TIMES_OFFER_HOLD.replace('{when}', whenLabel(at!, d0))
    : m[1] === 'm' ? TIMES_OFFER_MOVE.replace('{day}', slotDayLabel(at!)).replace('{time}', slotTimeLabel(at!))
      : TIMES_OFFER;
  return { body, slots: slots as string[] };
}

/** "Sat 26 Dec, 6 PM": the button names day and time (at most 20 characters, WhatsApp's limit). */
export function timeButtonLabel(slot: string): string {
  return `${slotDayLabel(slot)}, ${slotTimeLabel(slot)}`;
}

/**
 * The one line the model gets while a hold of ours is set (N16), in place of the usual call status. `until` is the
 * IST slot of the hold. Never shown to a candidate.
 */
export function timesHoldStatus(until: string, mayPromise: boolean): string {
  return `The candidate asked not to be called before ${slotTimeLabel(until)} on ${slotDayLabel(until)}. No call goes out before that. ${
    mayPromise ? 'You will call after that, within calling hours; you cannot say exactly when.' : 'Never say or hint that you will call.'}`;
}
