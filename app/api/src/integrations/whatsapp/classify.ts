/**
 * Deterministic reading of a candidate's typed WhatsApp message (M050 rulings W9, W10, W11).
 *
 * No model, no network, no state. The inbound code decides what a class does:
 * - `stop`: the whole message is a STOP phrase (after removing politeness words such as please,
 *   sir, madam, me). Acts at once: number-wide do-not-call (W11).
 * - `stop_maybe`: a STOP phrase inside a longer message. Holds this application and sends the
 *   confirmation with "Stop all calls" / "Call me later"; never a do-not-call by itself (W11).
 * - `yes`: the whole message is on the yes-list and has no negation or delay word (W10).
 * - `no`: the whole message is a "no" or "not interested" form (W10).
 * - `tomorrow`: the whole message asks for a call tomorrow.
 * - `other`: anything else, including emoji only and long messages. Unclear is never a yes.
 *
 * Lists cover English, Hindi script and Hinglish. "block" is deliberately NOT a STOP word (W11).
 * Never logs; the text never leaves this function.
 */

export type InboundClass = 'stop' | 'stop_maybe' | 'yes' | 'no' | 'tomorrow' | 'other';

/** WhatsApp text messages are at most 4,096 characters; anything past that is not read. */
const MAX_INPUT_CHARS = 4096;
/** A whole-message match is only tried on short messages. */
const MAX_WHOLE_TOKENS = 12;

/** Common spellings mapped to one form, token by token. */
const SPELLING: Readonly<Record<string, string>> = Object.freeze({
  // English
  pls: 'please', plz: 'please', plss: 'please', plzz: 'please', pleaseee: 'please', plese: 'please',
  okk: 'ok', okkk: 'ok', okey: 'ok', oky: 'ok', okie: 'ok', okies: 'ok', kk: 'ok',
  yess: 'yes', yesss: 'yes', yeas: 'yes', yas: 'yes', yeah: 'yeah', yeahh: 'yeah', yah: 'yeah',
  yupp: 'yup', yepp: 'yep',
  intrested: 'interested', intersted: 'interested', interseted: 'interested', interestd: 'interested',
  interted: 'interested', instrested: 'interested',
  tmrw: 'tomorrow', tmr: 'tomorrow', tmrow: 'tomorrow', tomorow: 'tomorrow', tommorow: 'tomorrow',
  tommorrow: 'tomorrow', tomorroww: 'tomorrow', tommrow: 'tomorrow', tomoro: 'tomorrow', tomm: 'tomorrow',
  msg: 'message', msgs: 'messages', mesage: 'message', massage: 'message', messege: 'message',
  u: 'you', ur: 'your', r: 'are',
  // Hinglish
  mt: 'mat', matt: 'mat', kro: 'karo', kariye: 'karo', kijiye: 'karo', kijie: 'karo',
  krna: 'karna', krne: 'karne', kr: 'kar', bandh: 'band', bnd: 'band',
  nhi: 'nahi', nahin: 'nahi', nai: 'nahi', nahii: 'nahi', nahiii: 'nahi', nahee: 'nahi', nehi: 'nahi',
  haa: 'haan', haaa: 'haan', han: 'haan', haann: 'haan', hn: 'haan',
  thik: 'theek', thek: 'theek', thikh: 'theek',
  pareshaan: 'pareshan', preshan: 'pareshan', hu: 'hoon', hun: 'hoon', hoo: 'hoon',
  // Hindi script: anusvara and chandrabindu forms of "haan", nukta-free spellings
  'हां': 'हाँ', 'हा': 'हाँ', 'नही': 'नहीं', 'फ़ोन': 'फोन',
});

/** Removed anywhere before any list is matched. */
const POLITE: ReadonlySet<string> = new Set([
  'please', 'kindly', 'sir', 'madam', 'mam', 'maam', 'maams', 'dear', 'bhai', 'bhaiya', 'sirji',
  'madamji', 'mem', 'pleasee', 'प्लीज', 'सर', 'मैडम',
]);

/** Also removed before the STOP list is matched (W11: "me"). */
const STOP_EXTRA: ReadonlySet<string> = new Set(['me', 'us', 'mujhe', 'hume', 'humein', 'mujhko', 'मुझे', 'हमें']);

/** Any of these anywhere means the message is not a yes (W10). */
const NEGATION_OR_DELAY: ReadonlySet<string> = new Set([
  'no', 'not', 'nope', 'never', 'dont', 'cant', 'cannot', 'wont', 'didnt', 'isnt', 'nahi', 'mat', 'na',
  'later', 'tomorrow', 'kal', 'baad', 'busy', 'wait', 'after', 'evening', 'night', 'tonight', 'morning',
  'today', 'stop', 'maybe', 'नहीं', 'मत', 'कल', 'बाद', 'ना',
]);

const YES_PHRASES = [
  'yes', 'ya', 'yeah', 'yea', 'yep', 'yup', 'ok', 'okay', 'sure', 'haan', 'haan ji', 'ji', 'ji haan',
  'yes ok', 'yes okay', 'ok yes', 'okay yes', 'yes sure', 'ok sure', 'okay sure', 'sure yes',
  'interested', 'i am interested', 'im interested', 'i m interested', 'yes interested', 'yes i am interested',
  'yes im interested', 'very interested', 'i am very interested', 'im very interested', 'yes very interested',
  'yes i am very interested', 'yes im very interested',
  'interested call me', 'yes interested call me', 'call me', 'yes call me', 'ok call me', 'okay call me',
  'sure call me', 'yes you can call me', 'you can call me', 'yes you can call', 'call me now', 'yes call me now',
  'go ahead', 'yes go ahead', 'sure go ahead', 'of course', 'yes of course', 'definitely', 'yes definitely',
  'haan call karo', 'haan ji call karo', 'ji haan call karo', 'call karo', 'call kar lo', 'call kar do',
  'ok call karo', 'theek hai', 'theek hai call karo', 'haan theek hai', 'haan interested', 'haan interested hoon',
  'interested hoon', 'haan ji interested', 'ha call karo', 'ha ji',
  'हाँ', 'हाँ जी', 'जी', 'जी हाँ', 'ठीक है', 'कॉल करो', 'हाँ कॉल करो', 'जी हाँ कॉल करो', 'हाँ इंटरेस्टेड',
];

const NO_PHRASES = [
  'no', 'nope', 'nah', 'nahi', 'no thanks', 'no thank you', 'no thankyou', 'not interested',
  'no not interested', 'i am not interested', 'im not interested', 'i m not interested',
  'no i am not interested', 'no im not interested', 'not interested thanks', 'not interested thank you',
  'sorry not interested', 'no sorry', 'no interest', 'no need', 'not looking', 'not looking for a job',
  'not looking for job', 'not looking for a change', 'not looking for change', 'i am not looking',
  'im not looking', 'not looking for new job', 'not looking for a new job', 'nahi chahiye', 'interested nahi',
  'interested nahi hoon', 'interest nahi hai', 'mujhe interest nahi hai', 'nahi interested',
  'नहीं', 'नहीं चाहिए', 'रुचि नहीं है', 'दिलचस्पी नहीं है', 'इंटरेस्टेड नहीं',
];

const TOMORROW_PHRASES = [
  'tomorrow', 'call tomorrow', 'call me tomorrow', 'tomorrow call me', 'call me tomorrow instead',
  'tomorrow is better', 'tomorrow morning', 'call me tomorrow morning', 'call tomorrow morning',
  'not today tomorrow', 'not today call tomorrow', 'not today call me tomorrow', 'busy today call tomorrow',
  'busy today call me tomorrow', 'today busy call tomorrow', 'can you call tomorrow',
  'can you call me tomorrow', 'kal', 'kal call karo', 'kal karo', 'kal call karna', 'kal baat karte hai',
  'kal baat karenge', 'aaj nahi kal', 'aaj nahi kal call karo', 'aaj busy hoon kal call karo', 'kal call kar lo',
  'कल', 'कल कॉल करो', 'कल करो', 'कल बात करते हैं', 'आज नहीं कल', 'कल कॉल करना',
];

const STOP_PHRASES = [
  'stop', 'stop it', 'stop this', 'stop now', 'unsubscribe', 'opt out', 'optout',
  'dont call', 'do not call', 'dont call again', 'do not call again', 'never call', 'never call again',
  'dont contact', 'do not contact', 'dont message', 'do not message', 'dont text', 'do not text',
  'dont whatsapp', 'stop calling', 'stop messaging', 'stop texting', 'stop calls', 'stop messages',
  'stop all calls', 'stop contacting', 'stop sending messages', 'stop the calls', 'remove my number',
  'delete my number', 'remove number', 'no more calls', 'no more messages', 'leave alone',
  'dont disturb', 'do not disturb', 'stop disturbing',
  'band karo', 'band kar do', 'call band karo', 'call mat karo', 'mat karo call', 'call mat karna',
  'message mat karo', 'mat karo message', 'message mat karna', 'pareshan mat karo', 'phone mat karo',
  'disturb mat karo', 'call band kar do',
  'बंद करो', 'बंद कर दो', 'कॉल मत करो', 'कॉल मत करना', 'मैसेज मत करो', 'परेशान मत करो', 'फोन मत करो',
];

/**
 * Lower case, NFKC, curly quotes folded, apostrophes dropped (don't -> dont), every run of
 * characters that is not a letter, combining mark or digit becomes one space (punctuation and
 * emoji go), spellings mapped token by token.
 */
export function normaliseInbound(text: unknown): string[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  const flat = text
    .slice(0, MAX_INPUT_CHARS)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['‘’ʼ`´]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
  if (flat === '') return [];
  return flat.split(' ').map((t) => SPELLING[t] ?? t);
}

function phraseKey(phrase: string): string {
  return normaliseInbound(phrase).join(' ');
}

function buildSet(phrases: readonly string[]): ReadonlySet<string> {
  return new Set(phrases.map(phraseKey).filter((p) => p.length > 0));
}

const YES = buildSet(YES_PHRASES);
const NO = buildSet(NO_PHRASES);
const TOMORROW = buildSet(TOMORROW_PHRASES);
const STOP = buildSet(STOP_PHRASES);
/** STOP phrases searched inside longer messages: every phrase of two or more words, plus single words that cannot mean anything else. */
const STOP_INSIDE: readonly string[] = [...STOP].filter((p) => p.includes(' ') || p === 'unsubscribe' || p === 'optout');
const NEGATION_KEYS: ReadonlySet<string> = new Set([...NEGATION_OR_DELAY].map(phraseKey));

/** Exposed for tests: the lists after normalisation. */
export const INBOUND_LISTS = Object.freeze({ yes: YES, no: NO, tomorrow: TOMORROW, stop: STOP });

function without(tokens: readonly string[], drop: ReadonlySet<string>): string[] {
  return tokens.filter((t) => !drop.has(t));
}

function containsPhrase(joined: string, phrase: string): boolean {
  return ` ${joined} `.includes(` ${phrase} `);
}

/** Classify one typed message. Never throws. */
export function classifyInbound(text: string): InboundClass {
  let tokens: string[];
  try {
    tokens = normaliseInbound(text);
  } catch {
    return 'other';
  }
  if (tokens.length === 0) return 'other';

  const polite = without(tokens, POLITE);
  const stopTokens = without(polite, STOP_EXTRA);
  const stopJoined = stopTokens.join(' ');

  if (stopTokens.length > 0 && stopTokens.length <= MAX_WHOLE_TOKENS && STOP.has(stopJoined)) return 'stop';

  if (polite.length > 0 && polite.length <= MAX_WHOLE_TOKENS) {
    const joined = polite.join(' ');
    if (YES.has(joined) && !polite.some((t) => NEGATION_KEYS.has(t))) return 'yes';
    if (NO.has(joined)) return 'no';
    if (TOMORROW.has(joined)) return 'tomorrow';
  } else if (polite.length === 0) {
    // Only politeness words ("ji" is kept, so this is "sir", "please" and the like).
    return 'other';
  }

  const allJoined = without(tokens, POLITE).join(' ');
  if (stopTokens[0] === 'stop' && stopTokens.length > 1) return 'stop_maybe';
  // Simulation 2026-12-22 (problem 7): a phrase inside a longer message is not a STOP when it is negated
  // ("No no, don't stop calls") or only names a time ("please don't call before 5.30"). A whole-message
  // STOP (above) and a message that also says "again", "ever", "anymore" or "at all" are never excused.
  const forever = FOREVER.some((w) => containsPhrase(allJoined, w));
  for (const phrase of STOP_INSIDE) {
    for (const joined of [stopJoined, allJoined]) {
      if (!containsPhrase(joined, phrase)) continue;
      if (!forever && excusedStopPhrase(joined.split(' '), phrase.split(' '))) continue;
      return 'stop_maybe';
    }
  }
  return 'other';
}

/** Words that make a "don't call" absolute, whatever time it names. */
const FOREVER: readonly string[] = ['again', 'ever', 'anymore', 'any more', 'at all', 'kabhi', 'kabhi bhi', 'dobara', 'phir se', 'कभी', 'दोबारा'];
/** Words before a STOP phrase that negate it ("dont stop calls"). */
const STOP_NEGATORS: ReadonlySet<string> = new Set(['dont', 'not', 'never', 'na', 'mat', 'नहीं', 'मत', 'mt']);
/** Words after a "don't call" that make it a time ("don't call before 5.30", "call mat karo abhi"). */
const TIME_AFTER: ReadonlySet<string> = new Set([
  'before', 'till', 'until', 'untill', 'between', 'during', 'now', 'today', 'tonight', 'right', 'in', 'at', 'after',
  'abhi', 'aaj', 'subah', 'shaam', 'sham', 'raat', 'dopahar', 'pehle', 'baad', 'अभी', 'आज', 'पहले', 'बाद',
]);
/** Words just before a "don't call" that make it a time ("abhi call mat karo", "aaj call mat karna"). */
const TIME_BEFORE: ReadonlySet<string> = new Set(['abhi', 'aaj', 'now', 'today', 'अभी', 'आज']);

function indexOfPhrase(tokens: readonly string[], phrase: readonly string[]): number[] {
  const out: number[] = [];
  for (let i = 0; i + phrase.length <= tokens.length; i += 1) {
    if (phrase.every((p, k) => tokens[i + k] === p)) out.push(i);
  }
  return out;
}

/**
 * Every occurrence of `phrase` in `tokens` is excused: negated just before it ("dont stop calls"), or a
 * "don't call" kind of phrase followed (after an optional me/us) by a time word, or preceded by one.
 */
function excusedStopPhrase(tokens: readonly string[], phrase: readonly string[]): boolean {
  const at = indexOfPhrase(tokens, phrase);
  if (at.length === 0) return false;
  const dontCall = phrase.includes('call') || phrase.includes('calls') || phrase.includes('calling') || phrase.includes('कॉल')
    || phrase.includes('phone') || phrase.includes('फोन');
  return at.every((i) => {
    const before = tokens.slice(Math.max(0, i - 2), i);
    if (before.some((t) => STOP_NEGATORS.has(t)) && (phrase[0] === 'stop' || phrase[0] === 'band' || phrase[0] === 'बंद')) return true;
    if (!dontCall) return false;
    let j = i + phrase.length;
    while (j < tokens.length && (tokens[j] === 'me' || tokens[j] === 'us' || tokens[j] === 'mujhe')) j += 1;
    const next = tokens[j];
    // A clock time right after it ("call mat karo 6 baje tak").
    if (next !== undefined && /^\d/.test(next)) return true;
    if (next !== undefined && TIME_AFTER.has(next)) {
      // "after" or "at" count only with a number next ("after 6"), so "after this" stays a STOP.
      if ((next === 'after' || next === 'at' || next === 'in') && !/^\d/.test(tokens[j + 1] ?? '') && tokens[j + 1] !== 'the') return false;
      return true;
    }
    return before.some((t) => TIME_BEFORE.has(t));
  });
}

/** Words that make a whole-message yes a request for a phone call ("call me", "call karo"). */
const CALL_WORDS: ReadonlySet<string> = new Set(['call', 'phone', 'ring', 'fone', 'कॉल', 'फोन']);

/**
 * M052 fix F8: a typed whole-message yes that asks for a CALL. For Christy it is a yes like any other
 * (she calls). On a Lexy thread there is no call to make, so the database sends it to the chat instead
 * of the link (inbound.ts marks the item `call_ask`). Never throws.
 */
export function asksForCall(text: string): boolean {
  try {
    if (classifyInbound(text) !== 'yes') return false;
    return normaliseInbound(text).some((t) => CALL_WORDS.has(t));
  } catch {
    return false;
  }
}

// ── M053 "Call me now": a typed request for the call NOW (design 4.4) ───────────────────────────────

/**
 * Whole messages (after politeness words) that ask for the call now. English, Hinglish and Hindi.
 * not yet confirmed (M053): the owner has not read this list.
 */
const NOW_PHRASES = [
  // English (M053 FX-3: statements only; nothing bare or ambiguous such as "I am free", "I am ready")
  'call me now', 'call now', 'call me right now', 'call right now', 'you can call me now', 'can you call me now',
  'can you call now', 'can you call me right now', 'call me now please', 'yes call me now', 'ok call me now',
  'okay call me now', 'yes now', 'now is fine', 'now is good', 'now works', 'i am free now', 'im free now',
  'i m free now', 'free now', 'free now call me', 'i am available now', 'im available now', 'available now',
  'i can talk now', 'can talk now',
  // Hinglish
  'abhi call karo', 'abhi call kar do', 'abhi call kar lo', 'call karo abhi', 'abhi free hoon', 'main abhi free hoon',
  'abhi baat kar sakte hai', 'abhi baat karte hai', 'haan abhi call karo',
  // Hindi
  'अभी कॉल करो', 'अभी कॉल कर दो', 'अभी कॉल कर लो', 'कॉल करो अभी', 'अभी फ्री हूँ', 'मैं अभी फ्री हूँ',
  'अभी बात कर सकते हैं', 'हाँ अभी कॉल करो',
];
/**
 * M053 FX-3: a message with a question mark is a request only in these explicit forms ("can you call me
 * now?"); "call me now?", "free now?", "abhi?" ask something else.
 */
const NOW_QUESTION_PHRASES = ['can you call me now', 'can you call now', 'can you call me right now'];

/** Extra spellings read only here, so `classifyInbound` stays exactly as it was. */
const NOW_SPELLING: Readonly<Record<string, string>> = Object.freeze({ abi: 'abhi', abhie: 'abhi', fre: 'free' });

function nowTokens(text: string): string[] {
  return normaliseInbound(text).map((t) => NOW_SPELLING[t] ?? t);
}

const NOW: ReadonlySet<string> = new Set(NOW_PHRASES.map((p) => nowTokens(p).join(' ')).filter((p) => p.length > 0));
const NOW_QUESTION: ReadonlySet<string> = new Set(NOW_QUESTION_PHRASES.map((p) => nowTokens(p).join(' ')));
/** `today` alone does not make a now request a delay ("free today, call now" is still now). */
const NOW_BLOCKERS: ReadonlySet<string> = new Set([...NEGATION_KEYS].filter((t) => t !== 'today'));

/** Exposed for tests: the now phrases after normalisation. */
export const NOW_PHRASE_KEYS: ReadonlySet<string> = NOW;

/**
 * M053: the whole message asks for the call NOW ("call me now", "I'm free now", "abhi call karo").
 * Only a `yes` or `other` message can be one (a stop, no or tomorrow never is); no negation or delay
 * word; at most 12 tokens after politeness words; with a question mark only "can you call (me) now". `classifyInbound` is not changed by this: the
 * inbound code adds `tap: true` to the item and keeps its class. Never throws.
 */
export function asksForCallNow(text: string): boolean {
  try {
    const cls = classifyInbound(text);
    if (cls !== 'yes' && cls !== 'other') return false;
    const polite = without(nowTokens(text), POLITE);
    if (polite.length === 0 || polite.length > MAX_WHOLE_TOKENS) return false;
    if (polite.some((t) => NOW_BLOCKERS.has(t))) return false;
    const key = polite.join(' ');
    // FX-3: a question is a request only in its explicit form.
    if (/[?？]/.test(text)) return NOW_QUESTION.has(key);
    return NOW.has(key);
  } catch {
    return false;
  }
}

// ── Simulation 2026-12-22 (problem 6): "call me now" inside a longer message ─────────────────────────

/** Call words and "now" words for the in-sentence check (English, Hinglish, Hindi). */
const CALL_TOKENS: ReadonlySet<string> = new Set(['call', 'phone', 'ring', 'fone', 'कॉल', 'फोन']);
const NOW_TOKENS: ReadonlySet<string> = new Set(['now', 'abhi', 'abi', 'turant', 'अभी', 'तुरंत']);
/** A negation or delay anywhere near makes it not a request now ("don't call me now", "abhi nahi"). */
// "na" / "ना" are left out: in "call karo na" and "kah diya na" they only stress the request.
const NOT_NOW: ReadonlySet<string> = new Set(['dont', 'not', 'never', 'cant', 'cannot', 'nahi', 'mat', 'busy', 'later', 'baad',
  'tomorrow', 'kal', 'नहीं', 'मत', 'बाद', 'कल']);

/**
 * The candidate asks for the call now somewhere in a message ("Yes please, call me now. I'm free.", "haan
 * abhi call kar lo, main free hoon", "अभी कॉल कर दीजिए"): a call word and a now word at most three words
 * apart, with no negation or delay word in the message and no question mark. Never acts by itself (rulings
 * D2: only the exact phrases of `asksForCallNow` act without a tap); it only picks which line the chat
 * sends. Never throws.
 */
export function mentionsCallNow(text: string): boolean {
  try {
    if (typeof text !== 'string' || /[?？]/.test(text)) return false;
    const tokens = nowTokens(text);
    if (tokens.length === 0 || tokens.some((t) => NOT_NOW.has(t))) return false;
    for (let i = 0; i < tokens.length; i += 1) {
      if (!CALL_TOKENS.has(tokens[i]!)) continue;
      for (let j = Math.max(0, i - 3); j <= Math.min(tokens.length - 1, i + 3); j += 1) {
        if (NOW_TOKENS.has(tokens[j]!)) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}
