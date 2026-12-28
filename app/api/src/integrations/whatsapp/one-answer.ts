/**
 * whatsapp/one-answer.ts: one answer to one turn, natural chat only (rulings N115 to N118). An action (a tap, a booking) may
 * already have answered; a fixed ending never stands beside a sentence that fits. Pure, no model, no new words.
 */
import { plainOf } from './ai-answer.js';
import { readCallTime } from './book-time.js';
import { withoutCities } from './office-place.js';
import { answersNothing, onlyThanks } from './small-talk.js';
import { saysNoDetail } from './texts.js';

/** Reply codes that answered with an action: the phone rings now, or a time is set. */
const ACTED = /^(?:tap_calling|yes_in_hours|yes_soon|tap_soon|bkok_\d+|bkmoved_\d+|bkhave_\d+)$/;
/** A question of ours with its own buttons stands: her words name none of them again, least of all wrongly (N121). */
const ASKED_BUTTONS = /^(?:confirm_(?:no|stop|yes)|lexy_confirm_(?:no|stop))$/;
const NAMES_BUTTON = /\b(?:buttons?|tap|tapping|press|click|dab[ai]\w*)\b/u;

/** The code of the bot's newest message, from the history the database gave. */
export function lastBotCode(chat: unknown): string | null {
  if (!Array.isArray(chat)) return null;
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    const h = chat[i] as { from?: unknown; kind?: unknown; code?: unknown } | null;
    if (h === null || typeof h !== 'object' || h.from === 'candidate') continue;
    return h.from !== 'team' && h.kind === 'reply' && typeof h.code === 'string' ? h.code : null;
  }
  return null;
}

/** A call she promises, with or without a time: "I'll call you shortly", "main aapko call karungi". */
const PROMISES_CALL = /\b(?:i will|i am|let me|main|i shall)\b[^.?!।]{0,40}\b(?:call|calling|ring|phone)\b|\bcall (?:kar(?:ungi|ti|ne|oongi)|aa(?:yegi|egi))\b|\b(?:talk|speak) (?:to you )?(?:soon|shortly)\b|\bat the time you (?:chose|picked)\b/u;
/** "The shift is 1 PM to 10 PM, and I'll call you at the time you chose.": the first half is an answer. */
const PROMISE_TAIL = /\s*,?\s+(?:and|so|aur)\s+(?:i'll|i will|i am|i'm|main)\b[^.?!।]*(?=[.?!।]*\s*$)/iu;

/**
 * What an action has already said goes. Null: her words may go as they are. `quiet`: they said thanks or ok, and nothing is left to
 * say. `listed` (N129, D-5): they said something else, and no answer is left: staff see it, never silence and never a second promise.
 */
export function afterAction(o: {
  code: string | null; state: string; words: string; unanswered: readonly string[]; asks: (t: string) => boolean; sentencesOf: (t: string) => string[];
}): 'quiet' | { text: string | null; listed: boolean } | null {
  // after the call itself, "thanks for the call" starts a new turn
  const buttons = o.code !== null && ASKED_BUTTONS.test(o.code);
  if (o.code === null || !(buttons || ACTED.test(o.code)) || /^call_(?:done|ended)$/.test(o.state)) return null;
  const said = (s: string): boolean => (buttons ? NAMES_BUTTON : PROMISES_CALL).test(plainOf(s));
  const all = o.sentencesOf(o.words.trim());
  const rest = all.map((s) => (said(s) ? s.replace(PROMISE_TAIL, '') : s)).filter((s) => !said(s));
  const same = rest.length === all.length && rest.every((s, i) => s === all[i]);
  const kept = rest.map((s) => s.trim()).join(' ');
  const asked = o.unanswered.some((t) => o.asks(t));
  // "Sorry about that. I'll call you again." to "no call came": her kind word goes, and staff see it.
  if (kept !== '' && !answersNothing(kept, o.sentencesOf)) return same ? null : { text: kept, listed: !asked };
  if (o.unanswered.every((t) => onlyThanks(t))) return buttons && same ? null : 'quiet';
  if (same && (buttons || kept !== '')) return null;
  return { text: kept === '' || asked ? null : kept, listed: true };
}

/** The phone rings, or will soon: then "can you call me now?" has its answer. */
const RINGS = /^(?:tap_calling|yes_in_hours|yes_soon|tap_soon)$/;
/** Closed lists (N147): only messages built of nothing but these words are answered by the ringing phone. No word is ever ruled out by name. */
const DEVA_CALL: Readonly<Record<string, string>> = Object.fromEntries(Object.entries({
  'फोन': 'phone', 'फ़ोन': 'phone', 'कब': 'kab', 'अभी': 'abhi', 'करो': 'karo', 'करें': 'karen', 'कीजिए': 'kijiye', 'करेंगे': 'karenge', 'करेंगी': 'karengi', 'करोगे': 'karoge', 'करोगी': 'karogi',
  'दो': 'do', 'लो': 'lo', 'दीजिए': 'dijiye', 'लीजिए': 'lijiye', 'सकते': 'sakte', 'आएगा': 'aayega', 'आएगी': 'aayegi', 'प्लीज': 'please', 'प्लीज़': 'please', 'तुरंत': 'turant', 'जल्दी': 'jaldi', 'धन्यवाद': 'thanks',
}).map(([k, v]) => [k.normalize('NFC'), v]));
/** The words that make it "call me now" or "when will you call". */
const CALL_ASKS = [
  'now', 'right now', 'right away', 'immediately', 'soon', 'abhi', 'turant', 'jaldi', 'kab', 'kab tak', 'kab hai', 'what time will', 'when will', 'when can', 'when are', 'when is', 'when do i get', 'when will i get', 'can you', 'could you', 'will you', 'are you calling',
  'please', 'plz', 'pls', 'call me', 'give me a', 'karo', 'karen', 'kijiye', 'kar (?:do|dijiye|dena|lo|lijiye|lena)', '(?:kar )?sakt[ei] (?:ho|hain)', 'kar rah[ei] (?:ho|hain)', 'karoge', 'karogi', 'karenge', 'karengi', 'karte ho', 'karti ho',
  '(?:i am|main) (?:free|ready|available)(?: hoon)?', 'waiting for (?:the|your) call',
];
const CALL_NAMES = ['call', 'calling', 'ring', 'phone', 'phone call', 'talk', 'baat'];
const CALL_FILLERS = [
  'you', 'me', 'we', 'the', 'a', 'to me', 'on phone', 'on the phone', 'be calling', 'get the call', 'get a call', 'get your call', 'then', 'so', 'just', 'kindly', 'quickly', 'make', 'i am', 'waiting', 'it is ok', 'free', 'ready',
  'aap', 'tum', 'aapka', 'aapki', 'mujhe', 'mujhse', 'humse', 'ko', 'to', 'toh', 'na', 'kya', 'hi', 'phone par', 'phone pe', 'call par', 'call pe', 'aayega', 'aayegi', 'ayega', 'ayegi', 'aa jayega', 'arre', 'are yaar', 'yaar', 'haan', 'ha', 'ji', 'theek hai', 'thik hai',
  'ok', 'okay', 'yes', 'yeah', 'sure', 'hello', 'hey', 'thanks', 'thank you', 'sir', 'maam', 'mam', 'madam', 'christy',
  // "I had asked when you can call": the asking told again
  '(?:maine|main ne) (?:to |toh )?(?:pucha|poocha|puchha) tha', '(?:aapne|aap ne|aap hi ne) (?:to |toh |hi )?call ka offer (?:kiya|diya) tha',
];
const ONLY_CALL = new RegExp(`^(?:(?:${[...CALL_ASKS, ...CALL_NAMES, ...CALL_FILLERS].join('|')}) )+$`, 'u');
const HAS_ASK = new RegExp(`(?:^| )(?:${CALL_ASKS.join('|')}) `, 'u');
const HAS_CALL = new RegExp(`(?:^| )(?:${CALL_NAMES.join('|')}) `, 'u');
/** H5: after "Calling you now", messages that only ask for that call: nothing more goes out. Any other word, and the turn goes its normal way. */
export function answeredByCall(o: { code: string | null; state: string; unanswered: readonly string[] }): boolean {
  if (o.code === null || !RINGS.test(o.code) || /^call_(?:done|ended)$/.test(o.state)) return false;
  // sentence by sentence, so that no phrase of the lists is read across a full stop
  const all = o.unanswered.flatMap((t) => t.split(/[.?!।\n]+/)).map((t) => {
    const w = plainOf(t).replace(/[.,;:!?।]+/gu, ' ').split(/\s+/).filter((x) => x !== '').map((x) => (Object.hasOwn(DEVA_CALL, x) ? DEVA_CALL[x]! : x));
    return w.length === 0 ? '' : `${w.join(' ')} `;
  }).filter((s) => s !== '');
  return all.every((s) => s.length <= 160 && ONLY_CALL.test(s)) && all.some((s) => HAS_CALL.test(s) && HAS_ASK.test(s));
}

const DONE = String.raw`(?:noted|saved|stored|updated|logged|withdrawn|withdrew|cancell?ed|removed|deleted|forwarded|passed|flagged|rescheduled)`;
const DO = String.raw`(?:note|record|save|store|update|log|withdraw|cancel|remove|delete|forward|pass|inform|notify|flag|mark|register|submit|reschedule)`;
const THEIR = String.raw`(?:requests?|applications?|withdrawal|interest|preferences?|choice|messages?|feedback|concerns?|points?|details|availability|name|this|that|it|which|everything)`;
const KIYA = String.raw`(?:(?:bhi |hi )?(?:kar (?:li|liya|liye|di|diya|diye|rahi|deti|dungi|doongi|lungi|leti|chuki)|karungi|karti hoon|ho (?:gay[aie]|chuk[aei])|di|diya)\b)`;
/** D3-3: "I can update that only through the team", "I can pass on nothing": a refusal. */
const REFUSAL = String.raw`(?: (?:on|down))?(?: (?:it|that|this))? (?:nothing|no|only (?:through|by|via|with|if|when|after|from))\b`;
/** H7: she says that something is noted, stored, cancelled or passed on. Only code does that, and code says so in its own texts. */
const CLAIMS_DONE = new RegExp([
  String.raw`\b(?:i|we) (?:have |am )?(?:(?:now|just|already|also|duly) )*(?:${DONE}|recorded|marked|informed|notified|registered|submitted)\b`,
  String.raw`\b(?:i|we) (?:will|shall|am going to|can) (?:(?:now|just|also|certainly|definitely) )*${DO}\b(?! you\b|${REFUSAL})|\blet me (?:just )?${DO}\b(?! you\b)|\bi (?:have )?(?:made|taken|took) (?:a )?note\b|\b(?:i will|i have|let me) (?:let|told|tell) (?:the |our )?(?:hiring )?(?:team|hr|recruiters?)\b`,
  String.raw`\b${THEIR}\b[^.?!।]{0,40}?\b(?:is|are|has been|have been|was|were|stands|will be) (?:(?:now|already|all|duly|also|successfully) )*(?:${DONE}|taken (?:off|out|down))\b`,
  String.raw`\b(?:requests?|withdrawal|interest|preferences?|choice|feedback|concerns?)\b[^.?!।]{0,40}?\b(?:is|are|has been|have been) (?:(?:now|already) )*recorded\b`,
  String.raw`\b(?:call|interview|booking|slot)\b[^.?!।]{0,30}?\b(?:is|has been|was) (?:(?:now|already) )*(?:cancell?ed|rescheduled|removed)\b`,
  String.raw`\bduly noted\b|\bnoted (?:that|your|the|it|this|down|as)\b`,
  String.raw`\b(?:note|record|save|store|update|withdraw|cancel|remove|delete|forward|register|submit|darj|inform|mark) ${KIYA}|\bmaine (?:[^\s.,;:!?।]+ ){0,6}?(?:note|save|store|update|withdraw|cancel|delete|forward) (?:kiya|ki)\b|\bhata (?:di|diya|dungi|deti)\b|\b(?:team|hr) (?:ko|tak) (?:[^\s.,;:!?।]+ ){0,3}?(?:bata|bhej|pahuncha|pahucha|keh) (?:di|diya|dungi|deti)\b`,
  String.raw`(?:नोट|सेव|अपडेट|कैंसिल|विड्रॉ|हटा|फॉरवर्ड|दर्ज|रिमूव|डिलीट) ?(?:(?:kar|कर) ?(?:ली|लिया|दी|दिया|रही|rahi|दूँगी|दूंगी|लूँगी|लूंगी)|(?:ho|हो) ?ग|करूँगी|करूंगी|दी|दिया)`,
].join('|'), 'u');
/** "If you don't join, the slot is cancelled", "I have no detail on where it is stored": no claim. */
const CONDITION = /\b(?:if|when|once|unless|until|agar|jab|where|whether|no (?:details?|idea|information)|do not (?:know|have)|can not (?:say|tell|see|confirm))\b|अगर|जब/u;
const MY_APPLICATION = String.raw`(?:(?:my|the|this|mera|meri|apna|apni) )?(?:job )?(?:application|candidature|candidacy|name|naam|profile|aavedan)`;
const KAR = String.raw`(?:kar (?:do|dijiye|dena|lo|lijiye|dein|rah[aei] hoon)|karo|karen|kijiye|karna (?:hai|chaht[aei] hoon)|karwana hai)`;
const TAKES_BACK = new RegExp(String.raw`^(?:(?:ok|okay|hi|hello|sorry|please|plz|pls|kindly|so|then|christy|lexy|sir|maam|main|mujhe|haan|ji) )*(?:${[
  String.raw`(?:i (?:(?:am|would like to|want to|wish to|have to|need to|will|have decided to|have) )?)?(?:withdraw|withdrawing|withdrawn)(?: (?:me|myself|${MY_APPLICATION}))?(?: from (?:the|this) (?:role|job|process|position))?`,
  String.raw`(?:(?:i (?:want|would like|wish) to|(?:can|could) you) (?:please )?)?(?:cancel|remove|delete|take back) ${MY_APPLICATION}(?: from (?:the|this) (?:role|job|process|list))?`,
  String.raw`${MY_APPLICATION} (?:wapas|withdraw|cancel|remove|delete) (?:le (?:lo|raha hoon|rahi hoon|lijiye|na hai)|lena (?:hai|chaht[aei] hoon)|${KAR})`,
  String.raw`${MY_APPLICATION} hata (?:do|dijiye|dena|dein)`,
  String.raw`withdraw ${KAR}`,
].join('|')})(?: (?:please|plz|pls|now|thanks|thank you|sir|maam|christy|lexy|ji))* $`, 'u');
const BECAUSE = /^(?:(?:because|as|since|and|kyunki) )?(?:i (?:have |just |already )*(?:got|found|joined|accepted|took|taken) |mujhe (?:dusri |doosri |ek )?(?:job|naukri) mil )/u;
const DEVA_BACK: Readonly<Record<string, string>> = { 'आवेदन': 'aavedan', 'वापस': 'wapas', 'मेरा': 'mera', 'ले': 'le', 'लो': 'lo', 'लेना': 'lena', 'दो': 'do', 'दीजिए': 'dijiye', 'लीजिए': 'lijiye', 'हटा': 'hata', 'कैंसिल': 'cancel', 'रद्द': 'cancel', 'विड्रॉ': 'withdraw', 'चाहता': 'chahta', 'चाहती': 'chahti' };
/** N147: they clearly take their own application for this role back, and say nothing else but the reason or thanks. A closed shape: "the other role", "don't withdraw", "how do I withdraw" are none. */
export function takesBack(unanswered: readonly string[]): boolean {
  const all = unanswered.flatMap((t) => plainOf(t).replace(/ (?=(?:because|since|kyunki) )/gu, ' , ').split(/[.,;:!?।]+/u))
    .map((c) => `${c.trim().split(/\s+/).map((w) => (Object.hasOwn(DEVA_BACK, w) ? DEVA_BACK[w]! : w)).join(' ')} `).filter((c) => c.trim() !== '');
  return all.some((c) => TAKES_BACK.test(c)) && all.every((c) => TAKES_BACK.test(c) || BECAUSE.test(c) || onlyThanks(c) || /^(?:sorry|please|hi|hello) $/.test(c));
}
/** A no of any kind: "I am out", "no longer looking". Then no call is promised beside "I noted it". */
const SAYS_NO = /\b(?:not|no(?! (?:problems?|issues?|worries|doubts?)\b)|nahi|out|quit|leave|leaving|stop|mat)\b/u;
const WANTS_IT_DONE = /\b(?:withdraw\w*|cancel\w*|remove|delete|update|change|note|tell|inform|forward|hata\w*|nikaal\w*)\b/u;
const HAS_VERB = /\b(?:is|are|am|has|have|will|can|does|do|hai|hain|hota|hoti)\b|है|हैं/iu;
/** A part that hangs on the one before it, or tells what was or will be done: it never stands alone. */
const HANGS = /^(?:which|who|whose|that|so that|as|because|since|jo|jis\w*|kyunki|taaki|to)\b|\b(?:be|been|being|wants?)\b/iu;
/** D3-3: "I noted your office is in Hyderabad, and this role is in Pune.": the parts of a sentence, only when each of them can stand alone. */
function partsOf(sentence: string, claims: (x: string) => boolean): string[] {
  const cut = sentence.split(/,\s+(?:(?:and|but|so|aur|lekin|par|और|लेकिन)\s+)?(?=\S)/iu);
  const first = cut.findIndex(claims);
  // behind "I have cancelled it", what it means for them ("you have no more calls") is as untrue as the claim
  const stands = (c: string, i: number): boolean => HAS_VERB.test(c) && !HANGS.test(c) && (i < first || /\?\s*$/.test(c) || !/\b(?:you|your|yours|aap\w*)\b|आप/iu.test(c));
  if (cut.length < 2 || first < 0 || !cut.every((c, i) => claims(c) || stands(c, i))) return [sentence];
  return cut.map((c, i) => (i < cut.length - 1 ? `${c}.` : c));
}
/** The answer without such sentences (`text`, maybe `''`) and what went; null when she claims nothing. "I noted it; I don't know the next step." keeps its second half. */
export function withoutDoneClaims(text: string, unanswered: readonly string[]): { text: string; gone: string } | null {
  const whole = text.split(/(?<=[.!?।;])\s+/).filter((x) => x.trim() !== '');
  const wants = takesBack(unanswered) || unanswered.some((t) => WANTS_IT_DONE.test(plainOf(t)));
  const claims = (x: string): boolean => {
    const p = plainOf(x);
    const m = CLAIMS_DONE.exec(p);
    return (m !== null && !CONDITION.test(p.slice(0, m.index + m[0].length))) || (wants && /^(?:ok ,? ?)?noted\b/.test(p));
  };
  if (!whole.some(claims)) return null;
  const parts = whole.flatMap((x) => (claims(x) ? partsOf(x, claims) : [x]));
  // N147: beside "I noted it" to somebody who withdraws, "I'll call you later" goes as well
  const no = wants || unanswered.some((t) => SAYS_NO.test(plainOf(t)));
  const goes = (x: string): boolean => claims(x) || (no && PROMISES_CALL.test(plainOf(x)));
  const kept = parts.filter((x) => !goes(x));
  const join = (xs: string[]): string => xs.map((x) => x.trim().replace(/^\p{Ll}/u, (c) => c.toUpperCase())).join(' ').replace(/;$/, '.').trim();
  return { text: join(kept), gone: join(parts.filter(goes)) };
}

/** N116, N129 (D-6): "Shall I call you at 6:30 PM?" stands, and the strict reader reads exactly that day and hour: no second booking message. */
export function asksSameTime(code: string | null, unanswered: readonly string[], now: string): boolean {
  if (code === null || !/^bkask_/.test(code)) return false;
  const timed = unanswered.filter((t) => !onlyThanks(t));
  return timed.length > 0 && timed.every((t) => {
    const read = readCallTime(t, now);
    return read.kind === 'at' && `bkask_${read.slot}` === code;
  });
}

/** She says that she does not know, cannot do it or cannot see it, in any of the words she uses. */
const SAYS_NOT = /\b(?:do not|does not|can not|could not|not able|unable|nothing (?:more|else)|no (?:detail|details|information|idea|timeline))\b|\bnahi (?:pata|hai|bata|kar|dekh|de|bhej|ho|sakt[ia]|paungi)\b|\b(?:pata|jaankari|detail|details|possible|confirm) (?:bhi )?nahi\b/u;
const OFFERS = /\b(?:i can (?:still )?(?:tell|explain|share|help|set|send)|what i can|you can (?:still )?(?:pick|tap|ask|book|choose)|bata sakti|madad kar sakti|kar sakti hoon|ask me)\b/u;
const SMALL = new Set(['about', 'there', 'their', 'would', 'could', 'should', 'which', 'where', 'please', 'thanks', 'really', 'these', 'those', 'being', 'christy', 'interview', 'kickstart', 'aapko', 'aapke', 'aapka', 'mujhe', 'nahi', 'have', 'that', 'this', 'with', 'what', 'when', 'your', 'from', 'will', 'mein', 'hain', 'kya', 'role', 'call', 'then', 'just', 'them', 'they']);
const stems = (t: string): Set<string> => new Set(plainOf(t).split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => [...w].length >= 4 && !SMALL.has(w)).map((w) => [...w].slice(0, 5).join('')));

const PLACE_ASK = /^(?:(?:where|kahan|is|are|the|this|that|your|our|my|aapka|aapki|aapke|mera|meri|office|offices|job|role|location|place|will|do|i|to|have|come|sit|based|located|hai|hain|hoga|hogi|aana|exactly|please|current|in|and|aur|you|me|mujhe) )+$/u;
const HOURS_ASK = /^(?:(?:what|when|kya|kab|kitne|baje|is|are|the|this|your|aapka|aapki|shift|shifts|timing|timings|time|working|work|office|duty|hours|hour|hai|hain|hoga|hogi|start|end|does|do|se|tak|please|of|for|role|job) )+$/u;
const HERS_PLACE = /\b(?:office|role|job|based|located)\b/u;
const TWO_TIMES = /\b(?:shift|timings?|hours|duty)\b.*\b\d{1,2}\b.*\b\d{1,2}\b/u;
/** D3-3: "Where is the office?" is answered by the city of the office, "what are the timings?" by the two hours of the shift, whatever words they share. */
function placeOrHours(ask: string, words: string): boolean {
  const q = `${plainOf(withoutCities(ask)).replace(/[.,;:!?।]+/gu, ' ').replace(/\s+/g, ' ').trim()} `;
  const w = plainOf(words);
  return (/\b(?:where|kahan|location)\b/u.test(q) && PLACE_ASK.test(q) && HERS_PLACE.test(w) && withoutCities(words) !== words)
    || (/\b(?:shift|shifts|timing|timings|working|duty|office)\b/u.test(q) && HOURS_ASK.test(q) && !/\bwhere\b/u.test(q) && TWO_TIMES.test(w));
}

/**
 * N115, N129 (D-11): do her words need a fixed ending? Not when she says that she does not know, or offers something. Else they must
 * speak of more than half of what each question names; the words of the job title and its city say nothing.
 */
export function needsEnding(words: string, unanswered: readonly string[], asks: (t: string) => boolean, title: string): boolean {
  const s = plainOf(words);
  if (saysNoDetail(words) || SAYS_NOT.test(s) || OFFERS.test(s)) return false;
  const hers = stems(words);
  const known = stems(title);
  // the sentences that ask; "I work in Hyderabad now." before them is no question
  const questions = unanswered.filter((t) => asks(t)).flatMap((t) => {
    const some = t.split(/(?<=[.?!।])\s+/).filter((x) => asks(x));
    return some.length === 0 ? [t] : some;
  });
  return questions.some((t) => {
    if (placeOrHours(t, words)) return false;
    const theirs = [...stems(withoutCities(t))].filter((w) => !known.has(w));
    return theirs.filter((w) => hers.has(w)).length * 2 <= theirs.length;
  });
}

/** N118: with booking on, "I can't fix an exact time" is not true. */
const NO_EXACT_TIME = /\b(?:can not|could not|not able to|unable to|do not) (?:\S+ ){0,2}?(?:fix|set|promise|give|commit to|guarantee|confirm|book|choose)\b[^.?!।]{0,25}\b(?:time|slot)\b|\b(?:exact|fixed|fix|pakka) (?:time|samay|slot)\b[^.?!।]{0,30}\bnahi\b/u;
export const saysNoExactTime = (sentence: string): boolean => NO_EXACT_TIME.test(plainOf(sentence));
/** The answer without that thought: "That's fine. I can't fix an exact time, but tell me when suits you." keeps both good halves. */
export function withoutNoExactTime(text: string, sentencesOf: (t: string) => string[]): string {
  const whole = sentencesOf(text);
  const rest = whole.filter((s) => !saysNoExactTime(s));
  if (rest.length === 0) return '';
  return whole.map((s) => {
    if (!saysNoExactTime(s)) return s.trim();
    const parts = s.trim().split(/(,? (?:but|and|lekin|aur|par) )/);
    const kept = parts.filter((c, i) => i % 2 === 0 && !saysNoExactTime(c));
    if (kept.length === parts.length / 2 + 0.5) return '';
    const out = kept.join(' and ').replace(/[,\s]+$/, '').replace(/^\s*(\p{Ll})/u, (_m, c: string) => c.toUpperCase());
    return out === '' || /[.?!\u0964]$/.test(out) ? out : `${out}.`;
  }).filter((s) => s !== '').join(' ').trim();
}
