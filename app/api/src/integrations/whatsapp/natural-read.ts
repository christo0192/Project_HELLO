/**
 * whatsapp/natural-read.ts: what a short typed answer says, for M066 "Natural chat" (rulings N6, N7, N11).
 *
 * It names the word, never the action: whether a "yes" calls, books, closes or only asks again is decided in
 * the database by the question it answers (0260 `whatsapp_natural_route`). Today's class (classify.ts) is not
 * changed by it. Read only while WHATSAPP_NATURAL_ENABLED is on.
 *
 *   yes      a clear yes (`plain` only for the English words yes, yeah, yep, yup: ruling N6)
 *   ok       ok, theek hai, ji: agreement to our own fresh question, or only a closing word
 *   want     they ask for the call or say they are interested ("call me", "I am interested")
 *   no       a plain no
 *   not_int  words that say not interested
 *   thumb    a thumbs up, or a yes or no typed as a question ("yes?"): the question goes once more
 *   (none)   anything else: the chat answers it
 *
 * Unsure means none, or one more short question; never an action. No model, no network, never throws, never logs.
 */
import { asksForCallNow, classifyInbound, normaliseInbound, POLITE_WORDS } from './classify.js';

export type NaturalAnswer = 'yes' | 'ok' | 'want' | 'no' | 'not_int' | 'thumb';

export interface NaturalRead {
  ans?: NaturalAnswer;
  plain?: true;
  role?: 'a' | 'b' | 'c';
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

const MAX_SHORT_WORDS = 6;
/** One or more thumbs up in any skin tone, nothing else. */
const THUMBS_UP = /^(?:\s*\u{1F44D}[\u{1F3FB}-\u{1F3FF}]?\uFE0F?\s*)+$/u;
const ROLE = /^\s*(?:(?:option|number|no\.?|role)\s*)?([123])\s*[.)]?\s*$/i;

export function isThumbsUp(text: unknown): boolean {
  return typeof text === 'string' && text.length <= 64 && THUMBS_UP.test(text);
}

export function readNatural(text: string): NaturalRead {
  try {
    if (typeof text !== 'string' || text.trim() === '') return {};
    if (isThumbsUp(text)) return { ans: 'thumb' };
    const role = ROLE.exec(text);
    if (role !== null) return { role: role[1] === '1' ? 'a' : role[1] === '2' ? 'b' : 'c' };
    const cls = classifyInbound(text);
    if (cls === 'stop' || cls === 'stop_maybe' || cls === 'tomorrow') return {};
    if (asksForCallNow(text)) return { ans: 'want' };
    const question = /[?？]/.test(text);
    // A yes or a no typed as a question is not an answer: our question goes once more.
    if (question) return cls === 'yes' || cls === 'no' ? { ans: 'thumb' } : {};
    const words = normaliseInbound(text).filter((t) => !POLITE_WORDS.has(t));
    if (words.length === 0) return {};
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
    if (has(YES_WORDS)) return only(PLAIN_YES) ? { ans: 'yes', plain: true } : { ans: 'yes' };
    return { ans: 'ok' };
  } catch {
    return {};
  }
}
