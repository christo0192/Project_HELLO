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
/** The only times she may name while no call can go out (0267): within calling hours, or as soon as she can. */
const TRUE_WHEN = /\b(?:within|during|in|between)? ?(?:our |my |the )?calling hours?\b(?: ke beech| (?:mein|main|me)\b)?|\bas soon as (?:i can|possible)\b|\bjaldi se jaldi\b|जल्द se जल्द|\bbetween 9 ?am (?:and|to) 9 ?pm\b|\b9 ?am se 9 ?pm(?: ke (?:beech|बीच))?|सुबह 9 se रात 9 बजे ke बीच/gu;
const CAN_NOT_CALL = /\b(?:can not|not (?:be )?able to|unable to) (?:\w+ ){0,2}?(?:call|ring|phone)\b|(?:\bcall|कॉल) nahi (?:kar|ho|laga)\b/u;
const CAN_NOT_SAY_WHEN = /\b(?:can not|not able to|unable to) (?:say|tell|promise)\b.*\b(?:when|time)\b|\bkab\b.*\bnahi (?:bata|keh)\b/u;
const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));
/** Closed lists, as for H5: a sentence stands only when it is built of nothing else. No word is ever ruled out by name. */
const HELD_WORDS = words('truewhen i am we are will shall be you your me the a it that is so sorry just still but and because unfortunately then to of thank thanks yes ok okay can not able unable call ring phone say tell promise exactly exact when what time main hum aap aapko ko ki kab nahi kar karungi karoongi करूंगी करूँगी कॉल लेकिन और आपको sakti सकती paungi hoon yeh bata keh lekin magar aur ho');
const NOW_WORDS = words('right now at this moment minute second abhi अभी isi इसी मिनट');
/** "You're right, it is calling time now". */
const ABOUT_NOW = /^(?:(?:yes|sorry|ok|okay|right|right now|at the moment|abhi|(?:you are|that is) right|i (?:know|understand|see)) ?)*(?:it is (?:still )?(?:truewhen|calling time)(?: right)?(?: now)?)?$/u;
const PROMISE_WORD = /\b(?:call|calling|ring|phone|will|shall|karungi|karoongi)\b|कॉल|करूंगी|करूँगी/u;
/** While no call can go out: "I can't call you right now, but I'll call you within calling hours." is true. */
export function saysCanNotCall(sentence: string): boolean {
  let found = false;
  for (const half of plainOf(sentence).replace(/[.?!।]/gu, ' ').replace(/\s+/g, ' ').replace(TRUE_WHEN, ' truewhen ').split(/ [,:;] | (?:but|and|so|because|lekin|magar|aur|par|phir) |लेकिन|मगर|और/u)) {
    const h = half.replace(/\s+/g, ' ').trim();
    if (ABOUT_NOW.test(h)) continue;
    const no = CAN_NOT_CALL.exec(h);
    const promise = no === null ? h : h.slice(no.index + no[0].length);
    if (no !== null || CAN_NOT_SAY_WHEN.test(h)) found = true;
    const says = PROMISE_WORD.test(promise) && !(no === null && CAN_NOT_SAY_WHEN.test(h));
    if (says && !/\btruewhen\b/.test(promise)) return false;
    if (!h.split(' ').every((w) => HELD_WORDS.has(w) || (no !== null && !says && NOW_WORDS.has(w)))) return false;
  }
  return found;
}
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
  // after "I can't call you this minute" her own true sentence of the same kind is an answer, not a second promise (0267)
  const thanked = o.unanswered.every((t) => onlyThanks(t));
  const said = (s: string): boolean => (buttons ? NAMES_BUTTON : PROMISES_CALL).test(plainOf(s)) && !(o.code === 'tap_soon' && !thanked && saysCanNotCall(s));
  const all = o.sentencesOf(o.words.trim());
  const rest = all.map((s) => (said(s) ? s.replace(PROMISE_TAIL, '') : s)).filter((s) => !said(s));
  const same = rest.length === all.length && rest.every((s, i) => s === all[i]);
  const kept = rest.map((s) => s.trim()).join(' ');
  const asked = o.unanswered.some((t) => o.asks(t));
  // "Sorry about that. I'll call you again." to "no call came": her kind word goes, and staff see it.
  if (kept !== '' && !answersNothing(kept, o.sentencesOf)) return same ? null : { text: kept, listed: !asked };
  if (thanked) return buttons && same ? null : 'quiet';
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
const ASKS_WHEN = /\b(?:when|what time|kab)\b/u;
/** H5: after "Calling you now", messages that only ask for that call: nothing more goes out. Any other word, and the turn goes its normal way. "I'll call you soon" and "shortly" are no answer to "when?" (N27, N158). */
export function answeredByCall(o: { code: string | null; state: string; unanswered: readonly string[] }): boolean {
  if (o.code === null || !RINGS.test(o.code) || /^call_(?:done|ended)$/.test(o.state)) return false;
  // sentence by sentence, so that no phrase of the lists is read across a full stop
  const all = o.unanswered.flatMap((t) => t.split(/[.?!।\n]+/)).map((t) => {
    const w = plainOf(t).replace(/[.,;:!?।]+/gu, ' ').split(/\s+/).filter((x) => x !== '').map((x) => (Object.hasOwn(DEVA_CALL, x) ? DEVA_CALL[x]! : x));
    return w.length === 0 ? '' : `${w.join(' ')} `;
  }).filter((s) => s !== '');
  if (o.code !== 'tap_calling' && all.some((s) => ASKS_WHEN.test(s))) return false;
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
const JOB_HERE = String.raw`(?:(?:the|this|that|your|a|any|yeh|is) )?(?:role|job|position|process|opening|company|offer|recruitment|naukri)s?\b`;
const NOT_JUST_NOW = String.raw`(?! (?:right|just|now|today|tonight|at|before|after|between|until|till|for|in|on|while|when)\b)`;
const THEN = String.raw`\b(?:abhi|aaj|kal|pehle|baad|tak|baje|subah|dopahar|shaam|raat|din)\b`;
const DEVA_NO: Readonly<Record<string, string>> = { 'करो': 'karo', 'करना': 'karna', 'करनी': 'karni', 'करें': 'karen', 'कीजिए': 'kijiye', 'करिए': 'kariye', 'फोन': 'phone', ['फ़ोन'.normalize('NFC')]: 'phone', 'अभी': 'abhi', 'आज': 'aaj', 'कल': 'kal', 'पहले': 'pehle', 'बाद': 'baad', 'तक': 'tak', 'बजे': 'baje', 'सुबह': 'subah', 'शाम': 'shaam', 'रात': 'raat', 'अब': 'ab' };
/** They plainly end it (a closed list): then no call is promised beside "I noted it". "Not now", "no questions", "I am out till 5" end nothing. */
const ENDS_IT = new RegExp([
  String.raw`\b(?:no longer|not) (?:interested|available|looking|applying|continuing|proceeding|joining)(?: (?:in|for|with|to))? ${JOB_HERE}|\bno longer (?:interested|available|looking|applying|want)\b(?! (?:in|for|at)\b)`,
  String.raw`\bnot interested(?= *(?:$|[.,!?]|any ?more|now|thanks|thank|sorry|sir|maam))|\b(?:leaving|leave|quit|quitting) (?:the|this|your) (?:process|recruitment|role|position|interview process|hiring process)\b|\bopt(?:ing)?(?: me)? out\b`,
  String.raw`\bnot want (?:to (?:continue|proceed|join|apply|do this)\b|${JOB_HERE}|(?:any |a |the |your )?(?:more )?calls?\b${NOT_JUST_NOW})`,
  String.raw`\b(?:do not|never|stop) (?:call|calling|contact|contacting|phone|phoning|ring|message|messaging)(?: me)?(?: (?:again|any ?more|please))*${NOT_JUST_NOW}(?! [\p{L}\p{N}])`,
  String.raw`${JOB_HERE} (?:mein )?(?:nahi (?:chahiye|karna|karni|chahta|chahti)|mein interest nahi)|\binterest(?:ed)? nahi\b|\bab nahi (?:karna|karni)\b`,
  // no call at all, in other words ("abhi call mat karo", "6 baje se pehle call mat karna" are none); and "not this job"
  String.raw`\bno need (?:to|for|of) (?:(?:a|any|the|your) )?(?:call|calling|phone)(?: me)?(?: (?:again|any ?more|please|sir|maam))*[ .!]*$|\b(?:do not|never|stop) (?:call|calling|phone|phoning) me (?:sir|maam|on this number|again and again)[ .!]*$`,
  String.raw`(?<!${THEN}[^.?!।]*)\b(?:call|phone) (?:(?:mat|nahi) (?:karo|karna|karen|kijiye|kariye)|nahi chahiye)(?: (?:please|sir|maam|ji))*[ .!।]*$`,
  String.raw`\bnot need ${JOB_HERE}|\b(?:will not|can not|not able to|do not want to) (?:join|continue|proceed)[ .!]*$|(?<!\b(?:not|never) (?:\S+ )?)\b(?:back|backing|drop|dropping) out[ .!]*$|\bno more interested\b(?! in\b)`,
  String.raw`^(?:mujhe )?nahi chahiye[ .!।]*$|^(?:i do not want|not interested in) (?:this|it)[ .!]*$`,
  // these only as the whole message: "I am out, call me in the evening", "I quit my last job"
  String.raw`^(?:(?:ok|okay|sorry|hi|hello|please|so|then|no|now)[ ,.!]+)*(?:i am|count me) out(?: of (?:this|it|here|${JOB_HERE}))?(?:[ ,.!]+(?:thanks|thank you|sorry|sir|maam|bye))*[ .!]*$`,
  String.raw`^(?:(?:ok|okay|sorry|so|then)[ ,.!]+)*i quit(?:[ ,.!]+(?:thanks|thank you|sorry|sir|maam|bye))*[ .!]*$`,
].join('|'), 'u');
const endsIt = (t: string): boolean => ENDS_IT.test(plainOf(t).split(' ').map((w) => (Object.hasOwn(DEVA_NO, w) ? DEVA_NO[w]! : w)).join(' '));
const WANTS_IT_DONE = /\b(?:withdraw\w*|cancel\w*|remove|delete|update|change|note|tell|inform|forward|hata\w*|nikaal\w*)\b/u;
const HAS_VERB = /\b(?:is|are|am|has|have|will|can|does|do|hai|hain|hota|hoti)\b|है|हैं/iu;
/** A part that hangs on the one before it, or tells what was or will be done: it never stands alone. */
const HANGS = /^(?:which|who|whose|that|so that|as|because|since|jo|jis\w*|kyunki|taaki|to)\b|\b(?:be|been|being|wants?)\b/iu;
const NOTES = /\b(?:noted|note|recorded|record)\b|\u0928\u094b\u091f/u;
const OF_THE_JOB = /\b(?:role|job|shift|office|training|salary|lunch|rounds?|freshers)\b|ऑफिस|शिफ्ट|नौकरी|जॉब/u;
/** A fact about the job by its number or its city: "the role has two rounds", not "the role is closed now". */
const COUNTED = /\d|\b(?:one|two|three|four|five|six|seven|teen|chaar|paanch)\b|\bdo (?:hafte|round|rounds|mahine|din)\b/u;
/** A call, an interview or a change of their case: "nobody will call", "the role is closed now". Never beside a false claim, noted or done. */
const OF_THEIR_CASE = /\b(?:calls?|calling|ring|rings|interviews?|meeting|slot|now|new|today|tomorrow|tonight|from|ab|aaj|kal|naya|nayi|off|closed|cancelled|confirmed|changed|moved|rescheduled|scheduled|booked|selected|rejected|shortlisted|hired|cleared|passed|approved|accepted|offer|result|deleted|removed|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|कॉल|इंटरव्यू|अब|आज|कल/u;
/** "You will call leads" is the job, no call to them. */
const THEY_CALL = /\byou (?:will |would |have to |need to )?(?:call|make calls|take calls)\b(?! (?:me|us|back)\b)/gu;
/** D3-3: "I noted your office is in Hyderabad, and this role is in Pune.": the parts of a sentence, only when each of them can stand alone. */
function partsOf(sentence: string, claims: (x: string) => boolean): string[] {
  const cut = sentence.split(/,\s+(?:(?:and|but|so|aur|lekin|par|और|लेकिन)\s+)?(?=\S)/iu);
  const first = cut.findIndex(claims);
  // No half stays that speaks of their case: "nobody will call", "Monday is confirmed" are as untrue as "I have cancelled it" or "I noted it".
  // It must name the job (behind the claim: and not "you"); beside a deed ("cancelled", "updated"; not "noted") be a fact by its number or city as well.
  const deed = cut.some((c) => claims(c) && !NOTES.test(plainOf(c)));
  const ofCase = (c: string): boolean => OF_THEIR_CASE.test(plainOf(c).replace(THEY_CALL, ' '));
  const ofJob = (c: string): boolean => OF_THE_JOB.test(plainOf(c)) && (!deed || COUNTED.test(plainOf(c)) || withoutCities(c) !== c);
  const stands = (c: string, i: number): boolean => HAS_VERB.test(c) && !HANGS.test(c)
    && ((i > first && /\?\s*$/.test(c)) || (!ofCase(c) && (i < first ? ofJob(c) || (!deed && plainOf(c).search(THEY_CALL) >= 0) : ofJob(c) && !/\b(?:you|your|yours|aap\w*)\b|आप/iu.test(c))));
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
  const no = wants || unanswered.some((t) => endsIt(t));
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

const PLACE_ASK = /^(?:(?:where|kahan|is|it|for|are|the|this|that|your|our|my|aapka|aapki|aapke|mera|meri|office|offices|job|role|location|place|will|do|i|to|have|come|sit|based|located|hai|hain|hoga|hogi|aana|exactly|please|current|in|and|aur|you|me|mujhe) )+$/u;
const HOURS_ASK = /^(?:(?:what|when|kya|kab|kitne|baje|is|are|the|this|your|aapka|aapki|shift|shifts|timing|timings|time|working|work|office|duty|hours|hour|hai|hain|hoga|hogi|start|end|does|do|se|tak|please|of|for|role|job) )+$/u;
const HERS_PLACE = /\b(?:office|role|job|based|located)\b/u;
const TWO_TIMES = /\b(?:shift|timings?|hours|duty)\b.*\b\d{1,2}\b.*\b\d{1,2}\b/u;
/** "Really?", "Sir?", "Can you tell me?": every word is on this closed list, so beside another question it asks nothing of its own. */
const NAMES_NOTHING = /^(?:(?:really|right|sure|ok|okay|correct|true|sir|maam|mam|madam|christy|lexy|hello|hi|hey|please|pls|plz|kindly|tell|help|say|me|us|can|could|you|will|would|i|is|it|this|that|so|and|or|also|batao|bataiye|bolo|boliye|na|kya|haan|ji|sach|theek|thik|hai|yaar|bro) )+$/u;
/** D3-3: "Where is the office?" is answered by the city of the office, "what are the timings?" by the two hours of the shift, whatever words they share. */
function placeOrHours(ask: string, words: string): boolean {
  const q = `${plainOf(withoutCities(ask)).replace(/[.,;:!?।]+/gu, ' ').replace(/\s+/g, ' ').trim()} `;
  const w = plainOf(words);
  return ((/\b(?:where|kahan|location)\b/u.test(q) || withoutCities(ask) !== ask) && PLACE_ASK.test(q) && HERS_PLACE.test(w) && withoutCities(words) !== words)
    || (/\b(?:shift|shifts|timing|timings|working|duty|office)\b/u.test(q) && HOURS_ASK.test(q) && !/\bwhere\b/u.test(q) && TWO_TIMES.test(w));
}

/** "Yes, ...", "Nahi, ...": the answer to a yes-or-no question, whatever other words it uses. */
const YES_OR_NO = /^(?:yes|no|nope|not really|haan|han|ji|nahi|nahin|हाँ|हां|जी|नहीं|नही)(?![\p{L}\p{M}])[\s,.:!-]*(?!(?:worries|worry|problem|issue)\b)(?:\S+\s+){2,}\S/iu;
/** Kind words with no fact in them: the question is still open. */
const ONLY_KIND = /\b(?:good|great|nice)\s+question\b|\b(?:happy|glad|here)\s+to\s+help\b|\bhelp\s+you\b|\bmadad\b|\btake\s+your\s+time\b|\bi\s+understand\b|मदद|सवाल/iu;
const ASKS_YES_OR_NO = /^(?:(?:and|so|but|ok|hi|hello|also|aur|to|toh)[\s,]+)*(?:is|are|am|was|do|does|did|can|could|will|would|should|shall|has|have|may|must|if i|kya|क्या)(?![\p{L}\p{M}])|\b(?:kya|na|hai|hoga|hogi|milega|milegi|chalega)\s*\??$|(?:क्या|है|होगा|होगी|मिलेगा|मिलेगी)\s*[?।]?$/iu;
const ASKS_WHAT = /\b(?:what|when|where|which|who|why|how|kab|kahan|kaun\w*|kaise|kyu\w*|kitn\w+)\b|कब|कहाँ|कहां|कौन|कैसे|क्यों|कितन/iu;
/** One question of the yes-or-no kind, and her words begin with yes or no and go on: it did not stay open. */
function answersTheOne(words: string, asked: readonly string[]): boolean {
  const one = asked.length === 1 ? asked[0]!.trim() : null;
  if (one === null || !ASKS_YES_OR_NO.test(one) || ASKS_WHAT.test(one) || !YES_OR_NO.test(words.trim()) || ONLY_KIND.test(words)) return false;
  // "Will there be any test or assignment?" - "Yes, ... an assignment ...": one of "any", by its name, answers it.
  if (/(?:,|\s)(?:and|aur|और)\s/iu.test(one)) return false;
  const sides = one.split(/\s(?:or|ya|या)\s/iu);
  if (sides.length === 1) return true;
  if (!/\b(?:any|koi)\b|कोई/iu.test(one)) return false;
  const hers = stems(words);
  const last = (t: string): string | undefined => [...stems(t)].pop();
  return sides.length === 2 && SAYS_YES.test(words.trim()) && [last(sides[0]!), [...stems(sides[1]!)][0]].some((w) => w !== undefined && hers.has(w));
}
const SAYS_YES = /^(?:yes|haan|han|ji|हाँ|हां|जी)(?![\p{L}\p{M}])(?![\s,]+(?:nahi|nahin|नहीं)(?![\p{L}\p{M}]))/iu;

/**
 * N115, N129 (D-11): do her words need a fixed ending? Not when she says that she does not know, or offers something. Else they must
 * speak of more than half of what each question names; the words of the job title and its city say nothing.
 */
export function needsEnding(words: string, unanswered: readonly string[], asks: (t: string) => boolean, title: string): boolean {
  const s = plainOf(words);
  if (saysNoDetail(words) || SAYS_NOT.test(s) || OFFERS.test(s)) return false;
  if (answersTheOne(words, unanswered.filter((t) => asks(t)).flatMap((t) => t.split(/(?<=[.?!।])\s+/).filter((x) => asks(x))))) return false;
  const hers = stems(words);
  const known = stems(title);
  return unanswered.filter((t) => asks(t)).some((t) => {
    // the sentences that ask; "I work in Hyderabad now." before them is no question
    const some = t.split(/(?<=[.?!।])\s+/).filter((x) => asks(x));
    const own = some.filter((x) => !NAMES_NOTHING.test(`${plainOf(x).replace(/[.,;:!?।]+/gu, ' ').replace(/\s+/g, ' ').trim()} `));
    const left = (own.length > 0 ? own : [t]).filter((x) => !placeOrHours(x, words));
    if (left.length === 0) return false;
    const each = left.map((x) => [...stems(withoutCities(x))].filter((w) => !known.has(w)));
    const theirs = [...new Set(each.flat())];
    // more than half of all they name, and something of every single question
    return theirs.filter((w) => hers.has(w)).length * 2 <= theirs.length || each.some((x) => !x.some((w) => hers.has(w)));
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
