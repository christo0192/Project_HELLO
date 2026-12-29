/**
 * whatsapp/missed-interview.ts: what is true about the invite link and a missed interview (Lexy, natural chat only).
 *
 * The personal link in the calendar invite (/book/manage) reads its booking with r1_meet_public_manage_read (0143): it moves
 * and cancels only until some minutes before the start (R1_MEET_PUBLIC_MANAGE_CUTOFF_MINUTES), and it is dead once the booked
 * time is over or the booking has ended, as after a missed interview. LEXY_FACTS only says "it works until the interview
 * ends", so she told people who had missed it to move it there. A new time exists only on the booking page, and only
 * where the database says "not_booked".
 *
 * Pure: no model, no network, no text for a candidate.
 */
import type { LexyInviteStatus } from './lexy-chat.js';

/** The interview itself, not its link, its invite, a phone call or a meeting at their work. */
const IT = String.raw`(?:(?:my|the|our|this|that|today's|yesterday's|scheduled|booked|online|video|first|first[\s-]round|google|meet|lexy|whole|entire)\s+)*interview(?:\s+slot)?\b(?!\s+(?:links?|invites?|invitations?|e-?mails?|messages?|details?|calls?|time)\b)`;
const HINDI_BETWEEN = String.raw`(?:\s+(?:kal|aaj|ko|bhi|hi|main|mai|maine|mein|me|mera|meri|ka|ki|time|slot|abhi|already|subah|shaam|sham))*`;
/** Only what is over: "paya", "saka", "miss ho gaya"; never "paunga", "nahi kar sakta", "miss ho jayega". */
const MISSED: readonly RegExp[] = [
  new RegExp(String.raw`(?<!(?:\b(?:not|never|almost|nearly|have\s+i)|n't)\s+)\bmissed\s+${IT}`, 'iu'),
  new RegExp(String.raw`\b(?:could|was|did)\s?(?:n['o]?t|\s*not)\s+(?:able\s+to\s+)?(?:attend|join|give|make\s+it\s+(?:to|for))\s+${IT}`, 'iu'),
  new RegExp(String.raw`\b(?:was\s+unable|forgot)\s+to\s+(?:attend|join)\s+${IT}`, 'iu'),
  new RegExp(String.raw`\bwas\s?(?:n['o]?t|\s*not)\s+(?:there|present|available|online)\s+(?:for|at|in|during)\s+${IT}`, 'iu'),
  /\binterview(?:'s)?\s+(?:time|slot)\s+(?:(?:has|had|is|was|already)\s+)*(?:passed|gone|over)\b(?!\s+(?:at|by)\b)/iu,
  new RegExp(String.raw`\binterview${HINDI_BETWEEN}\s+(?:miss\s+(?:ho\s*(?:gaya|gya|gayi|gyi|gai|chuka|chuki)|kar\s+(?:diya|di))|(?:nikal|chh?[uo]+t)\s+(?:gaya|gya|gayi|gyi|gai))\b(?!\s+(?:to|toh|kya)\b)`, 'iu'),
  new RegExp(String.raw`\binterview${HINDI_BETWEEN}\s+(?:(?:attend|join|de)\s+n(?:ahin?|hi)\s+(?:(?:kar|ho)\s+)?|n(?:ahin?|hi)\s+(?:(?:attend|join)\s+)?(?:kar|de|ho)\s+)(?:pa+ya|pa+yi|pa+i|saka|saki|kiya|hua)\b(?!\s+(?:to|toh|kya)\b)`, 'iu'),
  /इंटरव्यू(?:\s+(?:कल|आज|को|भी|मैं|मैंने|का|की|समय|टाइम|में))*\s+(?:मिस\s+(?:हो\s+(?:गया|गई|गयी|चुका)|कर\s+(?:दिया|दी))|(?:छूट|निकल)\s+(?:गया|गई|गयी)|(?:(?:अटेंड|अटेण्ड|जॉइन|ज्वाइन)\s+)?नहीं\s+(?:कर|दे|हो)\s+(?:पाया|पाई|पायी|सका|सकी))(?![\p{L}\p{M}])(?!\s+(?:तो|क्या)(?![\p{L}\p{M}]))/iu,
];
/** Before it: "if I miss it", "what if I missed it", "is my interview time over?". */
const NOT_YET = /\b(?:if|in\s+case|agar|suppose|when\s+someone|hope|would\s+have)\b|अगर|^\s*(?:is|has|was)\s+(?:my|the|it)\b/iu;
/** Another day or another interview of theirs. */
const NOT_THIS_ONE = /\b(?:tomorrow|next\s+(?:week|month|\w+day)|last\s+(?:month|year)|pichh?le\s+(?:saal|mahine)|(?:another|other)\s+compan\w+|yet|abhi\s+tak)\b/iu;
/** Their own word, or the message that code sends when it finds a booking: there is a new interview. */
const BOOKED_NOW = /^Thank you, your interview is booked\./;
const THEY_BOOKED = /\bi(?:'ve|\s+have)?\s+(?:(?:just|now)\s+(?:re-?)?(?:booked|scheduled|picked|chosen)|re-?(?:booked|scheduled)|(?:booked|picked|chosen)\b[^.?!\n]{0,20}\b(?:again|now|new|another))\b|\b(?:phir\s+se|dobara|wapas|naya|nayi|abhi)\b[^.?!\n]{0,20}\bbook\s+kar\s+(?:liya|li|diya|di)\b|(?:फिर\s+से|दोबारा|नया|अभी)[^.?!।\n]{0,20}बुक\s+कर\s+(?:लिया|ली|दिया)/iu;

function saysMissed(text: string): boolean {
  return text.normalize('NFC').replace(/[\u2018\u2019]/g, "'").split(/(?<=[.?!।\n])/u).some((s) => !NOT_THIS_ONE.test(s) && MISSED.some((r) => {
    const at = s.search(r);
    return at >= 0 && !NOT_YET.test(s.slice(0, at));
  }));
}

/** They wrote that they missed the interview, and nothing after that names a new booking. */
export function missedInterview(chat: readonly { from: string; text: string }[]): boolean {
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    const m = chat[i]!;
    if (m.from === 'candidate') {
      if (saysMissed(m.text)) return true;
      if (THEY_BOOKED.test(m.text)) return false;
    } else if (m.from === 'lexy' && BOOKED_NOW.test(m.text)) return false;
  }
  return false;
}

const LINK_FACT = /^To move, cancel or withdraw, use the personal link/;
const BEFORE_ONLY = 'To move, cancel or withdraw, use the personal link in the calendar invite, well before the interview starts. Shortly before the start it no longer moves or cancels anything, and once the booked time is over or the interview was missed it no longer works.';
/** LEXY_FACTS with what the invite link can really do; after a missed interview also what is left. */
export function factsOnTheLink(facts: readonly string[], missed: boolean, status: LexyInviteStatus): string[] {
  const left = !missed || status === 'interviewed' ? []
    : status === 'not_booked' ? ['They write that they missed the interview. The invite link cannot move it. They can pick a new time on the booking page.']
      : ['They write that they missed the interview. The invite link cannot move it, and you do not know if or how they get a new time: action "unknown", topic "booking".'];
  return [...facts.map((f) => (LINK_FACT.test(f) ? BEFORE_ONLY : f)), ...left];
}

const CLAUSES = /\s*[,;:–—]\s*|\s+(?:and|but|so|or|aur|lekin|par|magar|और|लेकिन|या)\s+/iu;
/** "can't move it", "nahi badal sakta": in the same clause as the move only. */
const DENIED = /\b(?:can(?:'t|not|\s+not)|no\s+longer|won't|will\s+not|does(?:n't|\s+not)|not\s+(?:possible|work\w*)|(?:don't|do\s+not)\s+(?:have|know))\b|\bn(?:ahin?|hi)\s+(?:kar|ho|badal|chal\w*|kaam|mil\w*|sakt\w*|pata|hai)\b|\b(?:sakt\w*|hoga|milega|pata|detail)\s+nahin?\b|नहीं/iu;
/** The link in the old invite. */
const DEAD_LINK = /\b(?:personal|same|old|earlier|previous|manage)\s+(?:link|one)\b|(?<!\bmeet\s)\blinks?\s+(?:in|from|of|inside)\s+(?:(?:the|your|that|this|calendar|google)\s+)*(?:invite|invitation|e-?mail|calendar)\b|\b(?:from|with|through|via|use)\s+(?:(?:the|your|that|calendar)\s+)*(?:invite|invitation)\b(?!\s+(?:goes|comes|is\s+sent))|\b(?:invite|invitation|calendar|e-?mail)\s+(?:(?:ke|ka|ki|wala|wale|mein|me|diye|gaye)\s+)*link\b|(?:इनवाइट|इन्वाइट|कैलेंडर|ईमेल|पर्सनल)[^।?!,]{0,20}लिंक/iu;
const WORKS_UNTIL = /\blinks?\b[^.,;]{0,20}\b(?:works?|valid|active|open)\b/iu;
const STILL_BOOKED = /\bstill\s+(?:booked|scheduled|valid|on)\b|\byour\s+(?:interview(?:\s+slot)?|slot|booking)\s+is\s+(?:already\s+)?(?:booked|scheduled|confirmed)\b|\b(?:interview|slot)\s+(?:abhi\s+bhi\s+)?book(?:ed)?\s+hai\b|(?:इंटरव्यू|स्लॉट)[^।?!,]{0,15}बुक\s+है/iu;
const NEW_TIME = String.raw`(?:(?:new|another|different|fresh|naya|nayi|dusra|doosra)\s+(?:interview\s+)?(?:time|slot|date|interview|link|booking|samay|chance|opportunity|mauka)|next\s+(?:interview\s+)?(?:time|slot|date|chance))`;
const WILL_GET = new RegExp(String.raw`\byou(?:'ll|\s+will)\s+(?:\w+\s+)?(?:get|receive|have|be\s+given)\s+(?:an?\s+)?${NEW_TIME}\b|\b${NEW_TIME}\s+(?:mil\s+ja\w+|milega|milegi)\b`, 'iu');
/**
 * While the database still says "booked", she knows of no way to a new time. The verbs count only with their object: "The
 * shift time is ...", "You join a team of ten.", "You send links to learners." are answers about the job.
 */
const ANY_WAY = new RegExp([
  String.raw`\b${NEW_TIME}\b|\bre-?(?:book|schedul)\w*|\bbook(?:ing)?\s+(?:it\s+)?again\b|\b(?:phir|dobara|wapas)\b[^.,;]{0,15}\bbook\b`,
  String.raw`\b(?:move|change|cancel|pick|choose)\s+(?:(?:the|your|an?|this|that|same)\s+)*(?:it|interview|slot|time|date|booking)\b`,
  String.raw`(?<!\b(?:the|your|an?|this|night|day|morning|evening|of|is)\s+)\bshift\s+(?:it|(?:the|your|this)\s+(?:interview|slot|time|date|booking))\b`,
  String.raw`\bjoin\s+(?:(?:the|your|this|same|still|with|on|in)\s+)*(?:it|interview|now|meet|link)\b`,
  String.raw`(?<!\bshift\s+(?:ka\s+|ki\s+)?)\b(?:time|slot|date|samay|interview|booking)\b[^.,;]{0,20}\bbadal(?!t[aie]\b)\w*`,
  String.raw`(?<!\bshift\s+(?:ka\s+|ki\s+)?)\b(?:time|slot|date|samay|interview|booking)\s+(?:(?:ko|bhi|phir\s+se)\s+)*(?:change|shift|move|cancel)\s+(?:kar\s+(?:sak|l|d)|kara|ho\s+(?:sak|ja))|(?<!शिफ्ट\s+(?:का\s+)?)(?:समय|टाइम|स्लॉट|इंटरव्यू)\s+(?:चेंज|शिफ्ट|कैंसल)\s+(?:कर\s+(?:सक|ल)|हो\s+(?:सक|जा))`,
  String.raw`\b(?:the|same|your|that|this|meet|invite)\s+link\b|\blink\s+(?:se|par|pe|works?)\b`,
  String.raw`(?:नया|दूसरा)\s+(?:समय|टाइम|स्लॉट)|(?<!शिफ्ट\s+(?:का\s+)?)(?:समय|टाइम|स्लॉट|इंटरव्यू)[^।?!,]{0,20}बदल(?!त)|रीशेड्यूल|रिशेड्यूल|लिंक`,
].join('|'), 'iu');
/** What is not true after a missed interview: the link in the invite does nothing, nothing is booked, and nobody sends a new time. */
export function falseAfterAMiss(sentence: string, stillBooked: boolean): boolean {
  return sentence.replace(/[\u2018\u2019]/g, "'").split(CLAUSES).some((c) => !DENIED.test(c)
    && (DEAD_LINK.test(c) || STILL_BOOKED.test(c) || WILL_GET.test(c) || (stillBooked && (ANY_WAY.test(c) || WORKS_UNTIL.test(c)))));
}
