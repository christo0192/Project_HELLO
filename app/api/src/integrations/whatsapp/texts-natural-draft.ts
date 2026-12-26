/**
 * whatsapp/texts-natural-draft.ts: the texts of M066 release C ("Natural chat": manners and Hinglish).
 *
 * NO TEXT HERE IS confirmed: the owner has not read them (the confirmed ones are in texts-natural.ts). Two locks keep
 * them away from candidates (rulings N47, N48):
 *   Hinglish      a row's voice is `hi` only while the database switch `natural_hinglish_on` AND `natural_on` are on
 *   T14 and T15   only when NATURAL_NO_DETAIL_CONFIRMED below is true; until then today's no-detail lines go
 *
 * Roman letters, plain ASCII, no dashes, no emoji. Button labels stay English: the typed forms and Meta's templates use
 * them. Times and days come from code, in the same words as in English.
 */

/** Ruling N48: set to true only after the owner approved T14 and T15 word for word. */
export const NATURAL_NO_DETAIL_CONFIRMED: boolean = false;

// ── T14, T15: she has no answer ─────────────────────────────────────────────────────────────────────────────────

/** not yet confirmed (T14): the first time. The second sentence names only what is possible at this moment. */
export const NATURAL_NO_DETAIL = "I don't have that detail here.";
export const NATURAL_NO_DETAIL_ROLE = 'I can tell you more about the role.';
export const NATURAL_NO_DETAIL_ROLE_TIME = 'I can tell you more about the role or set a time for the call.';
/** not yet confirmed (T15): twice in a row. The work and the location only when the job text has them and they did not just ask (N51). */
export const NATURAL_NO_DETAIL_AGAIN = "That one I don't know either.";
export const NATURAL_ASK_ELSE = 'You can ask me anything else about the role.';
export const NATURAL_ASK_WORK_PLACE = 'You can ask me about the work or the location.';
export const NATURAL_ASK_WORK = 'You can ask me about the work.';
export const NATURAL_ASK_PLACE = 'You can ask me about the location.';

/** not yet confirmed: the same in Hinglish. */
export const NATURAL_NO_DETAIL_HI = 'Yeh detail mere paas nahi hai.';
export const NATURAL_NO_DETAIL_ROLE_HI = 'Main role ke baare mein aur bata sakti hoon.';
export const NATURAL_NO_DETAIL_ROLE_TIME_HI = 'Main role ke baare mein aur bata sakti hoon, ya call ka time set kar sakti hoon.';
export const NATURAL_NO_DETAIL_AGAIN_HI = 'Yeh bhi mujhe nahi pata.';
export const NATURAL_ASK_ELSE_HI = 'Aap role ke baare mein kuch aur pooch sakte hain.';
export const NATURAL_ASK_WORK_PLACE_HI = 'Aap kaam ya location ke baare mein pooch sakte hain.';
export const NATURAL_ASK_WORK_HI = 'Aap kaam ke baare mein pooch sakte hain.';
export const NATURAL_ASK_PLACE_HI = 'Aap location ke baare mein pooch sakte hain.';

// ── The fixed replies in Hinglish, by their stored code ─────────────────────────────────────────────────────────

const FALLBACK_HI = 'Sorry, main samajh nahi paayi. Kya aap thoda alag tarike se likh sakte hain?';
const FALLBACK_COLD_HI = 'Sorry, main samajh nahi paayi. Kya main aapko is role ke baare mein call karun?';
const WHEN_HI = 'Koi baat nahi. Jo time theek lage, bhej dijiye, jaise: kal 11 am.';
const MISSED_HI = 'Sorry, call nahi ho paayi. Jab aap free hon, Call me now tap kijiye, main phir call karungi.';

/**
 * not yet confirmed, every one. Not here, so they stay English in a Hinglish chat: `handoff` (goes only for an English
 * question), `late_yes`, `media` (never sent by natural chat) and Lexy's own fixed texts but her fallback.
 */
export const HINGLISH_TEXT_CODES: Readonly<Record<string, string>> = Object.freeze({
  fallback: FALLBACK_HI,
  lexy_fallback: FALLBACK_HI,
  nat_fb: FALLBACK_HI,
  fallback_buttons: FALLBACK_COLD_HI,
  nat_fb_b: FALLBACK_COLD_HI,
  nat_call: 'Kya main aapko is role ke baare mein call karun?',
  nat_now: 'Kya main aapko abhi call karun?',
  nat_bye: 'Theek hai. Aap yahan kabhi bhi message kar sakte hain.',
  nat_still: 'Batane ke liye shukriya. Aapki application mein kuch nahi badla hai.',
  nat_done: 'Aapki screening call ho chuki hai, shukriya. Agle step ki koi jaankari mere paas nahi hai.',
  nat_voice: 'Sorry, main yahan voice note nahi sun sakti. Kya aap type kar sakte hain?',
  nat_file: 'Main is chat mein files nahi khol sakti. Jo batana ho, please type kar dijiye.',
  nat_other: 'Sorry, main ise yahan nahi khol sakti. Kya aap ise naye message mein type kar sakte hain?',
  nat_ack: 'Theek hai. Main aapko 9 AM se 9 PM ke beech call karungi.',
  nat_when: WHEN_HI,
  nat_when_call: `${WHEN_HI} Nahi to main 9 AM se 9 PM ke beech call karungi.`,
  nat_none: 'Sorry, is role ke liye main ab call nahi kar sakti.',
  // N50: a positive question, because "haan" to "are you not interested?" says nothing. Yes closes, no keeps.
  // N75: "close", never "band": "band kar do" is a STOP for the whole number, at any moment.
  confirm_no: 'Kya main is role ki application close kar dun?',
  confirm_yes: 'Bas pooch rahi hoon: kya main aapko is role ke baare mein call karun? Button tap kijiye.',
  confirm_tomorrow: 'Kya main aapko kal call karun? Button tap kijiye.',
  confirm_stop: 'Kya aap chahte hain ki hum is number par saari calls aur messages band kar dein? Sirf time badalna ho to Call me later tap kijiye.',
  yes_in_hours: 'Shukriya. Main aapko thodi der mein call karungi.',
  yes_soon: 'Shukriya. Main aapko jaldi call karungi.',
  yes_out_of_hours: 'Shukriya. Hamare calling hours 9 AM se shuru hote hain, main tab call karungi.',
  tomorrow: 'Theek hai. Main aapko kal call karungi.',
  no_more_deferrals: 'Main call ko aur aage nahi badha sakti. Hiring team aapka message dekhegi.',
  not_interested: 'Batane ke liye shukriya. Is role ke liye hum aapko call nahi karenge.',
  stop: 'Samajh gayi. Ab hamari taraf se koi call ya message nahi aayega.',
  tap_calling: 'Abhi call kar rahi hoon. Aapka phone do-teen minute mein bajna chahiye.',
  tap_soon: 'Shukriya. Main isi minute call nahi kar sakti, lekin 9 AM se 9 PM ke beech jaldi se jaldi call karungi.',
  tap_out_of_hours: 'Shukriya. Main 9 AM se 9 PM ke beech hi call kar sakti hoon. 9 AM ke baad call karungi.',
  tap_tomorrow: 'Shukriya. Aaj main dobara call nahi kar sakti, isliye kal 9 AM se 9 PM ke beech call karungi.',
  tap_booked: 'Aapki call pehle se book hai. Main usi time par call karungi.',
  tap_closed: 'Sorry, is role ke liye main ab call nahi kar sakti. Hiring team aapka message dekhegi.',
  tap_missed: MISSED_HI,
  tap_lapsed: 'Sorry, call nahi ho paayi. Jab aap free hon, Call me now tap kijiye, main phir koshish karungi.',
  bknone: 'Sorry, abhi main call ka time book nahi kar sakti. Hiring team aapka message dekhegi.',
  bkcancelled: 'Ho gaya, woh time cancel kar diya. Ab main kal 9 AM se 9 PM ke beech call karungi. Khud time chunna ho to Other times tap kijiye.',
  // The codes with a day and a time or a list: by their kind, the slot is filled in by code.
  bkask: 'Kya main aapko {day} ko {time} par call karun? Yes, call then tap kijiye, ya doosre time ke liye Other times.',
  bkok: 'Ho gaya. Main aapko {day} ko {time} ke aas-paas call karungi. Time badalna ho to Change time tap kijiye.',
  bkmoved: 'Ho gaya. Aapki call ab {day} ko {time} ke aas-paas book hai. Phir badalna ho to Change time tap kijiye.',
  bkhave: 'Aapki call {day} ko {time} ke aas-paas book hai. Badalne ke liye Change time tap kijiye.',
  bktaken: 'Aapki call pehle se {day} ko {time} ke aas-paas book hai. Main ise yahan nahi badal sakti. Hiring team aapka message dekhegi.',
  bklist: 'Kaunsa time theek rahega? See times tap kijiye, ya time likhiye, jaise: kal 11 am.',
  bklistx: 'Sorry, us time par call book nahi ho sakti. Doosra time chunne ke liye See times tap kijiye.',
  bklistg: 'Sorry, woh time ab free nahi hai. Doosra time chunne ke liye See times tap kijiye.',
  bklisth: 'Main sirf 9 AM se 9 PM ke beech call kar sakti hoon. Time chunne ke liye See times tap kijiye.',
  bklistf: 'Main sirf aaj ya agle 3 din ke liye call book kar sakti hoon. Time chunne ke liye See times tap kijiye.',
});

/** not yet confirmed (T9): the first line of the stored "which application" text; the titles stay as they are. */
export const NATURAL_WHICH_ROLE_HI = 'Aapki hamare saath ek se zyada applications hain. Yeh kis role ke baare mein hai?';

/** not yet confirmed: ruling W16's contact after a fallback, in Hinglish (only when a contact is configured). */
export const HANDOFF_TAIL_HI = 'Kisi aur baat ke liye yahan likhiye:';

/** The Hinglish words of a stored code (a booking code by its kind), or null: then the English words go. */
export function hinglishTextOf(code: string): string | null {
  const key = /^(bk[a-z]+)_/.exec(code)?.[1] ?? code;
  return Object.hasOwn(HINGLISH_TEXT_CODES, key) ? HINGLISH_TEXT_CODES[key]! : null;
}

/** Every text of this file, for the owner's table and the text tests. */
export const NATURAL_DRAFT_TEXTS: readonly string[] = Object.freeze([
  NATURAL_NO_DETAIL, NATURAL_NO_DETAIL_ROLE, NATURAL_NO_DETAIL_ROLE_TIME, NATURAL_NO_DETAIL_AGAIN,
  NATURAL_ASK_ELSE, NATURAL_ASK_WORK_PLACE, NATURAL_ASK_WORK, NATURAL_ASK_PLACE,
  NATURAL_NO_DETAIL_HI, NATURAL_NO_DETAIL_ROLE_HI, NATURAL_NO_DETAIL_ROLE_TIME_HI, NATURAL_NO_DETAIL_AGAIN_HI,
  NATURAL_ASK_ELSE_HI, NATURAL_ASK_WORK_PLACE_HI, NATURAL_ASK_WORK_HI, NATURAL_ASK_PLACE_HI,
  ...new Set(Object.values(HINGLISH_TEXT_CODES)), NATURAL_WHICH_ROLE_HI, HANDOFF_TAIL_HI,
]);
