/**
 * whatsapp/natural-read.ts: what a short typed answer says, for M066 "Natural chat" (rulings N6, N7, N11).
 *
 * It names the word, never the action: whether a "yes" calls, books, closes or only asks again is decided in
 * the database by the question it answers (0260 `whatsapp_natural_route`). Today's class (classify.ts) is not
 * changed by it. Read only while WHATSAPP_NATURAL_ENABLED is on.
 *
 *   yes      a clear yes (`plain` only for the English words yes, yeah, yep, yup: ruling N6)
 *   ok       ok, theek hai, ji: agreement to our own fresh question, or only a closing word
 *            (the whole messages of N43 are never `plain`: none of them can close an application); `call` when it
 *            speaks of a call ("yes call", "yes you can"): never a yes to "stop all calls?" (N56)
 *   want     they ask for the call or say they are interested ("call me", "I am interested")
 *   no       a plain no
 *   not_int  words that say not interested
 *   thumb    a thumbs up, or a yes or no typed as a question ("yes?"): the question goes once more
 *   filler   not an answer at all ("hmm", "umm", "..."): straight after our question it gets no reply (N59)
 *   (none)   anything else: the chat answers it
 *
 * Unsure means none, or one more short question; never an action. No model, no network, never throws, never logs.
 */
import { asksForCallNow, classifyInbound, normaliseInbound, POLITE_WORDS } from './classify.js';

export type NaturalAnswer = 'yes' | 'ok' | 'want' | 'no' | 'not_int' | 'thumb';

export interface NaturalRead {
  ans?: NaturalAnswer;
  plain?: true;
  call?: true;
  role?: 'a' | 'b' | 'c';
  filler?: true;
}

const keys = (words: readonly string[]): ReadonlySet<string> => new Set(words.flatMap((w) => normaliseInbound(w)));

/** The only words that close an application when asked "Are you not interested?" (N6). */
const PLAIN_YES = keys(['yes', 'yeah', 'yea', 'yep', 'yup']);
const YES_WORDS = new Set([...PLAIN_YES, ...keys(['ya', 'haan', 'हाँ', 'sure', 'definitely', 'absolutely'])]);
const OK_WORDS = keys(['ok', 'okay', 'theek', 'ठीक', 'ji', 'जी']);
const NO_WORDS = keys(['no', 'nope', 'nah', 'nahi', 'नहीं']);
const CALL_WORDS = keys(['call', 'phone', 'ring', 'fone', 'कॉल', 'फोन']);
/** Words that may stand next to a yes or an ok without changing it ("ok done", "haan call then"). */
const BESIDE = new Set([...CALL_WORDS, ...keys(['karo', 'kar', 'do', 'lo', 'me', 'करो', 'done', 'then', 'fine', 'hai', 'है', 'thanks'])]);
/** Interest or looking for a job: with a "no" it is "not interested", with a "yes" it is "interested". */
const INTEREST = keys(['interested', 'interest', 'looking', 'chahiye', 'चाहिए', 'रुचि', 'दिलचस्पी', 'इंटरेस्टेड']);

/**
 * Short answers of everyday Indian chat (N43). The WHOLE message only (after sir, please and the like), so none of
 * these words changes what a longer sentence says. Left out on purpose: "y" (often "why?") and "accha" (often only
 * "I see"); the chat answers those.
 */
const WHOLE: ReadonlyMap<string, NaturalAnswer> = new Map(([
  ['yes', ['hanji', 'haanji', 'ha', 'jee haan', 'bilkul', 'zaroor', 'haan kar dijiye',
    'ys', 'yes that works', 'yes you can', 'yes confirm', 'confirm', 'confirmed']],
  ['ok', ['done', 'fine', 'k', 'chalega', 'alright', 'cool', 'thik h']],
  ['no', ['na', 'noo', 'mat karo']],
  ['not_int', ['ok not interested']],
  ['want', ['call', 'you can call', 'yes call']],
] as [NaturalAnswer, string[]][]).flatMap(([ans, all]) => all.map((x) => [normaliseInbound(x).join(' '), ans] as const)));

const MAX_SHORT_WORDS = 6;
/** One or more thumbs up in any skin tone, nothing else. */
const THUMBS_UP = /^(?:\s*\u{1F44D}[\u{1F3FB}-\u{1F3FF}]?\uFE0F?\s*)+$/u;
/** A sound of thinking, or dots alone (N59). "mhm" and "uh huh" can mean yes, so they are not here: the chat answers. */
const FILLER_WORD = /^(?:h+m+|u+m+|u+h+|e+r+m*|m{2,}|हम(?:्म)+)$/;
const DOTS = /^[\s.\u2026]+$/;
const ROLE = /^\s*(?:(?:option|number|no\.?|role)\s*)?([123])\s*[.)]?\s*$/i;

export function isThumbsUp(text: unknown): boolean {
  return typeof text === 'string' && text.length <= 64 && THUMBS_UP.test(text);
}

/** N43: "please call" asks for the call; "call" and "yes call" without the please are read as before. */
function readWhole(text: string): NaturalAnswer | null {
  const all = normaliseInbound(text);
  const words = all.filter((t) => !POLITE_WORDS.has(t)).join(' ');
  if ((words === 'call' || words === 'yes call') && !all.includes('please')) return null;
  return WHOLE.get(words) ?? null;
}

/** N43: "please call", "you can call": the call itself is asked for, as in "call me". */
export function asksForCallShort(text: string): boolean {
  return readNatural(text).ans === 'want' && readWhole(text) === 'want';
}

export function readNatural(text: string): NaturalRead {
  try {
    if (typeof text !== 'string' || text.trim() === '') return {};
    if (isThumbsUp(text)) return { ans: 'thumb' };
    const role = ROLE.exec(text);
    if (role !== null) return { role: role[1] === '1' ? 'a' : role[1] === '2' ? 'b' : 'c' };
    if (text.length <= 64 && DOTS.test(text)) return { filler: true };
    const cls = classifyInbound(text);
    if (cls === 'stop' || cls === 'stop_maybe' || cls === 'tomorrow') return {};
    if (asksForCallNow(text)) return { ans: 'want' };
    const question = /[?？]/.test(text);
    // A yes or a no typed as a question is not an answer: our question goes once more.
    if (question) return cls === 'yes' || cls === 'no' ? { ans: 'thumb' } : {};
    const words = normaliseInbound(text).filter((t) => !POLITE_WORDS.has(t));
    if (words.length === 0) return {};
    if (cls === 'other' && words.length <= 3 && words.every((w) => FILLER_WORD.test(w))) {
      return text.includes('\u{1F44D}') ? { ans: 'thumb' } : { filler: true };   // the thumb is the answer (N64)
    }
    const whole = readWhole(text);
    if (whole !== null) return whole === 'yes' && /\byou can\b/.test(words.join(' ')) ? { ans: whole, call: true } : { ans: whole };
    const has = (set: ReadonlySet<string>): boolean => words.some((w) => set.has(w));
    const only = (...sets: ReadonlySet<string>[]): boolean => words.every((w) => sets.some((s) => s.has(w)));
    if (cls === 'no') return { ans: has(INTEREST) ? 'not_int' : 'no' };
    if (cls === 'yes') {
      if (has(CALL_WORDS) || has(INTEREST)) return { ans: 'want' };
      if (only(PLAIN_YES)) return { ans: 'yes', plain: true };
      return { ans: only(OK_WORDS, BESIDE) ? 'ok' : 'yes' };
    }
    // Not on today's lists: only a short message made of nothing but these words is read.
    const rest = words.join(' ').replace(/\bthank you\b/g, 'thanks').split(' ');
    if (rest.length > MAX_SHORT_WORDS) return {};
    const all = (...sets: ReadonlySet<string>[]): boolean => rest.every((w) => sets.some((s) => s.has(w)));
    if (has(NO_WORDS)) {
      return all(NO_WORDS, OK_WORDS, keys(['thanks'])) && !rest.some((w) => w === 'ok' || w === 'okay' || w === 'theek') ? { ans: 'no' } : {};
    }
    if (!has(YES_WORDS) && !has(OK_WORDS)) return {};
    if (!all(YES_WORDS, OK_WORDS, BESIDE)) return {};
    if (has(YES_WORDS)) {
      if (only(PLAIN_YES)) return { ans: 'yes', plain: true };
      return has(CALL_WORDS) ? { ans: 'yes', call: true } : { ans: 'yes' };
    }
    return { ans: 'ok' };
  } catch {
    return {};
  }
}

/**
 * Release B (T5): the WHOLE message only puts the decision off. No yes, no no: nothing is booked, held or closed by it.
 * A longer sentence with the same words is the chat's.
 */
const SOFT_NO: ReadonlySet<string> = new Set([
  'dekhte hain', 'dekhte hai', 'dekhte h', 'dekhta hoon', 'dekhta hu', 'dekhti hoon', 'dekhti hu', 'dekhunga', 'dekhungi', 'dekhenge',
  'will try', 'i will try', 'ill try', "i'll try", 'let me see', 'let me think', 'let me check', 'let me check and tell you',
  'will let you know', 'i will let you know', "i'll let you know", 'let you know', 'will let u know', 'i will let u know', 'let me think about it',
  'will tell you', 'i will tell you', 'i will think about it', 'will think about it', 'i need to think', 'i need some time to think',
  'bata dunga', 'bata dungi', 'bata doonga', 'bata doongi', 'bataunga', 'bataungi', 'main bata dunga', 'main bata dungi', 'baad mein bata dunga',
  'baad mein bata dungi', 'baad me bata dunga', 'baad me bata dungi', 'soch ke bata dunga', 'soch ke bata dungi', 'soch ke bataunga', 'soch ke bataungi',
  // N90: the same in other words
  'maybe later', 'not sure yet', 'not sure', 'not sure now', 'let me discuss with my family', 'let me discuss with family', 'i will discuss with my family',
  'will discuss with my family', 'i need to discuss with my family', 'thinking about it', 'i am thinking about it', "i'm thinking about it", 'im thinking about it', 'still thinking',
  'baad mein dekhte hain', 'baad me dekhte hain', 'baad mein dekhenge', 'abhi sure nahi hoon', 'abhi sure nahi hu', 'sure nahi hoon', 'sure nahi hu', 'abhi pakka nahi hai', 'pakka nahi hai',
  'family se baat karke batata hoon', 'family se baat karke batata hu', 'family se baat karke bataunga', 'family se baat karke bataungi', 'ghar pe baat karke bataunga', 'ghar pe baat karke bataungi',
  'ghar walon se baat karke bataunga', 'ghar walon se baat karke bataungi', 'soch raha hoon', 'soch raha hu', 'soch rahi hoon', 'soch rahi hu', 'abhi soch raha hoon', 'abhi soch rahi hoon',
  'sochta hoon', 'sochta hu', 'sochti hoon', 'sochti hu', 'देखते हैं', 'बता दूंगा', 'बता दूंगी', 'सोचकर बताऊंगा', 'सोचकर बताऊंगी',
].map((x) => normaliseInbound(x).filter((w) => !POLITE_WORDS.has(w)).join(' ')).filter((x) => x !== ''));

export function isSoftNo(text: string): boolean {
  try {
    if (typeof text !== 'string' || text.length > 100 || /[?？]/.test(text)) return false;
    return SOFT_NO.has(normaliseInbound(text).filter((w) => !POLITE_WORDS.has(w)).join(' '));
  } catch {
    return false;
  }
}
