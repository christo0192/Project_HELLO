/**
 * whatsapp/texts-times.ts: every new fixed text of M066 "Everyday times" (release B), in one place (ruling N22).
 *
 * EVERY TEXT HERE IS confirmed 2026-12-27, word for word: a changed word needs a new yes (N105). English and,
 * for a chat in Hinglish, the same in Hinglish (N90); the Hinglish one never promises more. No dashes, no curly quotes, no emoji. The codes are written by 0261
 * and only while that switch and natural chat are both on.
 */
import { slotDayLabel, slotInstant, slotOf, slotTimeLabel } from './book-time.js';

/** confirmed 2026-12-27 (T3), with up to three times as buttons. */
export const TIMES_OFFER = "Which time suits you? Tap one and I'll call you then.";
/** confirmed 2026-12-27 (T4), with up to three times: no call before the time they named. {when} = "6 PM today". */
export const TIMES_OFFER_HOLD = 'Okay, not before {when}. Which time suits you?';
/** confirmed 2026-12-27 (T4b), with up to three times: a call is booked and stays unless they tap one. */
export const TIMES_OFFER_MOVE = 'Your call is booked for {day} at {time}. To move it, tap a new time.';
/** confirmed 2026-12-27 (T5), a call is planned; with Other times / Not interested. */
export const TIMES_SOFT = "No problem. I'll still call you within calling hours, or you can pick a time.";
/** confirmed 2026-12-27 (T5, cold question not answered); with Yes, call me / Not interested. */
export const TIMES_SOFT_COLD = 'No problem. Tap a button whenever you decide.';

/** confirmed 2026-12-27 (T3 in Hinglish). */
export const TIMES_OFFER_HINGLISH = 'Kaunsa time aapko theek rahega? Ek time tap kijiye, main tab call karungi.';
/** confirmed 2026-12-27 (T4 in Hinglish). {when} = "aaj 6 PM". */
export const TIMES_OFFER_HOLD_HINGLISH = 'Theek hai, {when} se pehle nahi. Kaunsa time aapko theek rahega?';
/** confirmed 2026-12-27 (T4b in Hinglish). */
export const TIMES_OFFER_MOVE_HINGLISH = 'Aapki call {day} ko {time} par booked hai. Time badalna ho to naya time tap kijiye.';
/** confirmed 2026-12-27 (T5 in Hinglish). */
export const TIMES_SOFT_HINGLISH = 'Koi baat nahi. Main aapko calling hours mein call karungi, ya aap ek time chun sakte hain.';
/** confirmed 2026-12-27 (T5, cold, in Hinglish). */
export const TIMES_SOFT_COLD_HINGLISH = 'Koi baat nahi. Jab aap decide kar lein, tab ek button tap kijiye.';

export const TIMES_CANDIDATE_TEXTS: readonly string[] = Object.freeze([
  TIMES_OFFER, TIMES_OFFER_HOLD, TIMES_OFFER_MOVE, TIMES_SOFT, TIMES_SOFT_COLD,
  TIMES_OFFER_HINGLISH, TIMES_OFFER_HOLD_HINGLISH, TIMES_OFFER_MOVE_HINGLISH, TIMES_SOFT_HINGLISH, TIMES_SOFT_COLD_HINGLISH,
]);

/** The language of the chat, where the caller knows it. */
export type TimesLanguage = 'en' | 'hinglish';

/** `<days after d0>` and the clock time ("01800" = 18:00 on d0) as an IST slot; null when it is no real time. */
function slotAfter(d0: string, code: string): string | null {
  const start = slotInstant(`${d0}0000`);
  if (start === null) return null;
  const slot = `${slotOf(new Date(start.getTime() + Number(code[0]) * 86_400_000)).slice(0, 8)}${code.slice(1)}`;
  return slotInstant(slot) === null ? null : slot;
}

/** "6 PM today", "9 AM tomorrow", "2:30 PM on Mon 28 Dec", seen from the day the text goes out; "aaj 6 PM" in Hinglish. */
export function whenLabel(slot: string, d0: string, language: TimesLanguage = 'en'): string {
  const days = Math.round(((slotInstant(`${slot.slice(0, 8)}0000`)?.getTime() ?? 0) - (slotInstant(`${d0}0000`)?.getTime() ?? 0)) / 86_400_000);
  const time = slotTimeLabel(slot);
  if (language === 'hinglish') return `${days === 0 ? 'aaj' : days === 1 ? 'kal' : slotDayLabel(slot)} ${time}`;
  return days === 0 ? `${time} today` : days === 1 ? `${time} tomorrow` : `${time} on ${slotDayLabel(slot)}`;
}

/** What a `bkopt*` code of 0261 says: the text and the one to three slots of its buttons. Null when it is malformed. */
export function readTimesCode(code: string, language: TimesLanguage = 'en'): { body: string; slots: string[] } | null {
  const m = /^(?:bkopt|bkopt([hm])_([0-9]{5}))_([0-9]{8})((?:_[0-9]{5}){1,3})$/.exec(code);
  if (m === null) return null;
  const d0 = m[3]!;
  const slots = m[4]!.slice(1).split('_').map((c) => slotAfter(d0, c));
  if (slots.some((s) => s === null)) return null;
  const at = m[2] === undefined ? null : slotAfter(d0, m[2]);
  if (m[1] !== undefined && at === null) return null;
  const [offer, hold, move] = language === 'hinglish' ? [TIMES_OFFER_HINGLISH, TIMES_OFFER_HOLD_HINGLISH, TIMES_OFFER_MOVE_HINGLISH]
    : [TIMES_OFFER, TIMES_OFFER_HOLD, TIMES_OFFER_MOVE];
  const body = m[1] === 'h' ? hold.replace('{when}', whenLabel(at!, d0, language))
    : m[1] === 'm' ? move.replace('{day}', slotDayLabel(at!)).replace('{time}', slotTimeLabel(at!))
      : offer;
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
