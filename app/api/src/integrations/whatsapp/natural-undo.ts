/**
 * whatsapp/natural-undo.ts: what a typed message takes back, and which job it names (natural chat only, 0271).
 *
 *   call    "cancel the call at 5", "aaj ki call cancel kar do": the call goes, the application stays
 *   out     "I'd like to withdraw my application for the sales role", "no calls for the sales job": that application closes
 *   maybe   a withdrawal among other words that is not plain enough: the question "are you not interested in this role?"
 *   only    "only for the sales job", after our question whether all calls shall stop
 *   done    "is that done now?", after they withdrew
 *
 * It names the words, never the action: the database looks at what is booked, due and open, and decides (0271
 * `whatsapp_natural_undo`). Closed shapes on purpose: a question ("how do I withdraw?"), a negation ("don't cancel"), a
 * condition or a new time ("cancel and call me at 6") is none of them, and the message goes its usual way.
 * Pure: no model, no I/O, never throws, never logs.
 */
import { plainOf } from './ai-answer.js';
import { readCallTime } from './book-time.js';
import { asksForCall, classifyInbound, mentionsCallNow } from './classify.js';
import { readTimeWish } from './natural-time.js';

export type Undo =
  /** `at`: the clock times they may mean ("5" is 05:00 or 17:00); `day`: the IST day they name; `bare`: only "cancel". */
  | { k: 'call'; at?: string[]; day?: string; bare?: true; of?: string }
  /**
   * `of`: the words that name the job; `here`: "this role"; `stop`: not said as a withdrawal ("don't call me for ...", "not
   * interested in ..."): it closes that job only beside a second open application, else the words go their usual way.
   */
  | { k: 'out' | 'maybe'; of?: string; stop?: true; here?: true; all?: true }
  | { k: 'only'; of: string }
  | { k: 'done' };

const DEVA: Readonly<Record<string, string>> = Object.fromEntries(Object.entries({
  'कॉल': 'call', 'काल': 'call', 'फोन': 'call', 'फ़ोन': 'call', 'कैंसल': 'cancel', 'कैंसिल': 'cancel', 'कैन्सल': 'cancel', 'कैन्सिल': 'cancel', 'रद्द': 'cancel',
  'कर': 'kar', 'करो': 'karo', 'करें': 'karen', 'कीजिए': 'kijiye', 'कीजिये': 'kijiye', 'करिए': 'kariye', 'करना': 'karna', 'दो': 'do', 'दीजिए': 'dijiye', 'दीजिये': 'dijiye', 'देना': 'dena', 'दें': 'dein',
  'दोनों': 'dono', 'दोनो': 'dono', 'सभी': 'sabhi', 'सारी': 'saari', 'सारे': 'saari', 'सब': 'sab', 'किसी': 'kisi', 'कोई': 'koi', 'भी': 'bhi', 'में': 'mein', 'से': 'se', 'अब': 'ab', 'आ': 'aa', 'रहा': 'raha', 'रही': 'rahi', 'आना': 'aana',
  'बंद': 'band', 'बन्द': 'band', 'निकाल': 'nikal', 'करनी': 'karni', 'रखो': 'rakho', 'रखना': 'rakhna', 'रखिए': 'rakhiye', 'ठीक': 'theek', 'चलेगा': 'chalega', 'चलेगी': 'chalegi', 'नाम': 'naam', 'जॉब्स': 'jobs', 'नौकरियों': 'jobs',
  'कंटेंट': 'content', 'कॉन्टेंट': 'content', 'काउंसलर': 'counsellor', 'काउन्सलर': 'counsellor', 'एडमिशन': 'admissions', 'एडमिशन्स': 'admissions', 'सेल्स': 'sales', 'ऑपरेशन': 'operations', 'ऑपरेशन्स': 'operations', 'मैनेजर': 'manager', 'मार्केटिंग': 'marketing', 'एनालिस्ट': 'analyst',
  'मेरी': 'meri', 'मेरा': 'mera', 'आज': 'aaj', 'कल': 'kal', 'की': 'ki', 'का': 'ka', 'के': 'ke', 'को': 'ko', 'वाली': 'wali', 'वाला': 'wala', 'बजे': 'baje', 'शाम': 'shaam', 'सुबह': 'subah', 'दोपहर': 'dopahar',
  'प्लीज': 'please', 'प्लीज़': 'please', 'कृपया': 'please', 'लिए': 'liye', 'मत': 'mat', 'नहीं': 'nahi', 'चाहिए': 'chahiye', 'वापस': 'wapas', 'आवेदन': 'application', 'एप्लीकेशन': 'application', 'एप्लिकेशन': 'application',
  'ले': 'le', 'लो': 'lo', 'लेना': 'lena', 'लीजिए': 'lijiye', 'है': 'hai', 'हटा': 'hata', 'विड्रॉ': 'withdraw', 'विथड्रॉ': 'withdraw', 'जॉब': 'job', 'नौकरी': 'job', 'रोल': 'role', 'मुझे': 'mujhe', 'मैं': 'main',
  'चाहता': 'chahta', 'चाहती': 'chahti', 'हूँ': 'hoon', 'हूं': 'hoon', 'सिर्फ': 'sirf', 'सिर्फ़': 'sirf', 'इस': 'is', 'यह': 'yeh', 'वो': 'wo', 'अपनी': 'apni', 'अपना': 'apna', 'जी': 'ji',
}).map(([k, v]) => [k.normalize('NFC'), v]));
const SAME: Readonly<Record<string, string>> = Object.freeze({
  // plainOf writes some Hinglish words in its own way; the shapes below know one spelling of each
  krdo: 'kar do', kardo: 'kar do', krdijiye: 'kar dijiye', kardijiye: 'kar dijiye', kr: 'kar', kro: 'karo', cancle: 'cancel', cancell: 'cancel', canel: 'cancel', cancelled: 'cancelled', canceled: 'cancelled', cancelling: 'cancel', phone: 'call', calls: 'call',
  nikaal: 'nikal', naukri: 'job', nokri: 'job', naukriyon: 'jobs', donon: 'dono', thik: 'theek', karni: 'karni', nhi: 'nahi', nahin: 'nahi', liy: 'liye', vapas: 'wapas', vaapas: 'wapas', wapis: 'wapas', vapis: 'wapas', roll: 'role', aplication: 'application', applicaton: 'application', aplicaton: 'application', widraw: 'withdraw', withdrawl: 'withdrawal', withdrow: 'withdraw', sham: 'shaam', tmrw: 'tomorrow', tmr: 'tomorrow',
});

function wordsOf(text: string): string {
  const digits = text.normalize('NFC').replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966)).replace(/(\d{1,2})[.:](\d{2})(?!\d)/g, '$1h$2');
  // "naukri se mera profile hata do", "naukri.com": the job portal, not the job
  const plain = plainOf(digits).replace(/\bnaukri(?: ?(?:\.|dot)? ?com\b|(?= (?:(?:ki|ka|ke|wali|wala|wale) )?(?:se|par|pe|app|portal|profile|website|site|account)\b))/g, 'naukriportal');
  return plain.split(/\s+/).map((w) => (Object.hasOwn(DEVA, w) ? DEVA[w]! : w)).map((w) => (Object.hasOwn(SAME, w) ? SAME[w]! : w)).join(' ')
    .replace(/(\d)(?:\s*)(am|pm|baje)\b/g, '$1 $2').replace(/\bp \. ?m\b(?: \.)?/g, 'pm').replace(/\ba \. ?m\b(?: \.)?/g, 'am').replace(/\s+/g, ' ').trim();
}
const clausesOf = (words: string): string[] => words
  .replace(/ (?=(?:because|since|kyunki|but|lekin|magar) )/g, ' , ').split(/[.,;:!?।]+/u).map((c) => c.trim()).filter((c) => c !== '');

const LEAD = String.raw`(?:(?:ok|okay|hi|hello|hey|sorry|please|plz|pls|kindly|so|then|christy|sir|maam|madam|mam|actually|also|and|but|no|yes|haan|ji|i think|main|mujhe|just|now|dear|team) )*`;
const TAIL = String.raw`(?: (?:please|plz|pls|now|thanks|thank you|sir|maam|madam|christy|ji|na|for now|abhi|then|ok|immediately|asap|right away|right now|also|as well))*`;
const KAR = String.raw`(?:kar (?:do|dijiye|dijiyega|dena|dein|lo|lijiye)|karo|karen|karein|kijiye|kijiyega|kariye|kariyega|karna (?:hai|chaht[aei] hoon)|karwa (?:do|dijiye)|karwana hai|karva do|hata do|do)`;

// ── cancel the call ──────────────────────────────────────────────────────────────────────────────────────────────

const CLOCK = String.raw`\d{1,2}(?:h\d{2})?(?: (?:am|pm|baje|o'?clock))?`;
const DAY = String.raw`(?:today|todays|tonight|tonights|tomorrow|tomorrows|aaj|kal|monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?`;
const PART = String.raw`(?:morning|afternoon|evening|night|subah|dopahar|shaam|raat)`;
const WHEN_WORD = String.raw`(?:at|on|for|of|by|in the|this|is|the|my|our|ki|ka|ke|wali|wala|ko|around|${CLOCK}|${DAY}|${PART})`;
const WHEN = String.raw`(?:${WHEN_WORD} )*`;
const WHEN_END = String.raw`(?: ${WHEN_WORD})*`;
const CALL = String.raw`(?:(?:the|my|this|that|your|our|meri|mera|is|yeh|wo|a|scheduled|booked|phone|screening|upcoming) )*(?:call|appointment|booking|slot)(?: (?:booking|appointment|slot))?`;
const FOR_JOB = String.raw`(?: (?:for|about|of|regarding) (?:the |my )?(?<of>(?:(?!at\b|on\b|today\b|tomorrow\b|please\b|and\b)[^\s\d]+ ){1,5}?)(?:role|job|position|post|opening|application|interview))?`;
const ASK = String.raw`(?:(?:can|could|will|would) (?:you|we|u) (?:please )?|(?:i (?:want|need|would like|wish|have) to|i will have to|i must|let us) (?:please )?|(?:do|please do) )?`;
const CANCEL_CALL = [
  new RegExp(String.raw`^${LEAD}${ASK}(?:cancel|scrap|call off) ${WHEN}${CALL}${FOR_JOB}${WHEN_END}${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}${ASK}(?:cancel|call off) (?:the |my |that |this )?(?=\d|${DAY})(?:${WHEN}(?:one|time|slot)|${WHEN_WORD}${WHEN_END})${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}${WHEN}${CALL} ${WHEN}(?:ko )?(?:cancel|drop) ${KAR}${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}${CALL} ${WHEN}(?:is|to be|should be|needs to be|must be|has to be) cancelled${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}cancel ${KAR} ${WHEN}${CALL}${WHEN_END}${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?=\d|${DAY})${WHEN}(?:cancel) ${KAR}${TAIL}$`, 'u'),
];
const BARE_CANCEL = new RegExp(String.raw`^${LEAD}${ASK}cancel(?: (?:it|this|that|${KAR}))?${TAIL}$`, 'u');
/** Beside a cancel these change nothing: the reason, thanks, "I can't talk today". Never "call me", a time or a question. */
const HARMLESS = /^(?!.*\b(?:call me|instead|reschedule|shift|move|change|what|when|how|why|who|which|kya|kab|kaise|kyun)\b)(?!.*\d)/u;

function clockOptions(words: string): string[] {
  const out: string[] = [];
  for (const m of words.matchAll(/\b(\d{1,2})(?:h(\d{2}))?(?: (am|pm))?\b(?! (?:days?|minutes?|hours?|years?))/g)) {
    const h = Number(m[1]);
    const min = m[2] ?? '00';
    if (h > 23 || Number(min) > 59) continue;
    const early = /\b(?:morning|subah)\b/.test(words);
    const late = /\b(?:evening|afternoon|night|tonight|shaam|dopahar|raat)\b/.test(words);
    const both = m[3] === undefined && !early && !late && h <= 12;
    const hours = both ? [h % 12, (h % 12) + 12] : m[3] === 'pm' || (m[3] === undefined && late && h <= 12) ? [(h % 12) + 12] : m[3] === 'am' || (early && h <= 12) ? [h % 12] : [h];
    for (const x of hours) out.push(`${String(x).padStart(2, '0')}${min}`);
  }
  return [...new Set(out)];
}

const WEEK = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
function dayOf(words: string, nowIso: string): string | undefined {
  const base = new Date(nowIso).getTime() + 330 * 60_000;
  if (!Number.isFinite(base)) return undefined;
  const on = (n: number): string => new Date(base + n * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '');
  if (/\b(?:today|todays|tonight|tonights|aaj)\b/.test(words)) return on(0);
  if (/\b(?:tomorrow|tomorrows|kal)\b/.test(words)) return on(1);
  const d = WEEK.findIndex((w) => new RegExp(String.raw`\b${w}s?\b`).test(words));
  return d < 0 ? undefined : on((d - new Date(base).getUTCDay() + 7) % 7);
}

/** With a question mark these ask what we did or will do: "my call is cancelled?", "will you cancel the call?". */
const ASKS_IF_CANCELLED = /\bis cancelled\b|^(?:\S+ ){0,3}(?:will|would) (?:you|we|u) (?!please\b)/u;

function readCancel(all: readonly string[], nowIso: string, question: boolean): Undo | null {
  let hit: Undo | null = null;
  for (const c of all) {
    if (question && ASKS_IF_CANCELLED.test(c)) return null;
    const m = CANCEL_CALL.map((re) => re.exec(c)).find((x) => x !== null) ?? null;
    if (m !== null) {
      const at = clockOptions(c);
      const day = dayOf(c, nowIso);
      const of = m.groups?.of?.trim();
      hit = { k: 'call', ...(at.length > 0 ? { at } : {}), ...(day === undefined ? {} : { day }), ...(of ? { of } : {}) };
    } else if (BARE_CANCEL.test(c)) hit ??= { k: 'call', bare: true };
    else if (!HARMLESS.test(c)) return null;
  }
  return hit;
}

// ── withdraw ─────────────────────────────────────────────────────────────────────────────────────────────────────

const APPLICATION = String.raw`(?:(?:my|the|this|that|mera|meri|mere|apna|apni|both|all|dono|donon|sab|sabhi|saari|of|job) )*(?:applications?|candidature|candidacy|name|profile)`;
const ROLE_WORD = String.raw`(?:roles?|jobs?|positions?|posts?|openings?|profile|vacancy|opportunity|process|application)`;
/** "for the sales role", "from this process", "for sales advisor": the words of the job, without "the" and "role". */
const FOR_ROLE = String.raw`(?: (?:for|from|to|of|as|in|about|regarding) (?<of>(?:(?!because\b|since\b|as i\b|and\b|if\b|please\b)[^\s]+ ?){1,8}?))?`;
const WITHDRAW = [
  new RegExp(String.raw`^${LEAD}(?:i (?:(?:am|would like to|want to|wish to|have to|need to|will|will have to|have decided to|have|must|am going to|would rather|decided to) )?(?:please |hereby |also )?)?(?:withdraw|withdrawing|withdrawn|pulling out|pull out|take back|taking back)(?: (?:me|myself|${APPLICATION}))?${FOR_ROLE}${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?:(?:i (?:want|would like|wish|need) to|(?:can|could) (?:you|u)|(?:will|would) (?:you|u)(?= please\b)) (?:please )?)?(?:cancel|remove|delete|withdraw|take back|close) ${APPLICATION}${FOR_ROLE}${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?:(?<of>(?:[^\s]+ ){1,5}?)(?:(?:role|job|position|post|wali|wala|ke|liye|ki|ka|se) )*)?${APPLICATION} (?:ko )?(?:(?:withdraw|cancel|remove|delete|wapas|hata|nikal|band|close) (?:${KAR}|le (?:lo|lijiye|raha hoon|rahi hoon|na hai)|lena (?:hai|chaht[aei] hoon)))${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?<of>(?:[^\s]+ ){1,5}?)(?:role|job|position|post) (?:se |ke liye |wali |ko )*(?:withdraw|(?:apna|mera) naam (?:hata|wapas)) (?:${KAR}|le lo)${TAIL}$`, 'u'),
];
/** "Remove me from admissions counsellor", "take me off the sales role", "content operations se mera naam hata do". */
const OFF_JOB = [
  new RegExp(String.raw`^${LEAD}(?:(?:i (?:want|would like) (?:you )?to|(?:can|could) (?:you|u)|(?:will|would) (?:you|u)(?= please\b)) (?:please )?)?(?:remove (?:me|my name) (?:from|for)|take (?:me|my name) (?:off|out of)) (?<of>(?:(?!because\b|since\b|and\b|if\b|please\b|now\b)[^\s]+ ?){1,7}?)${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?<of>(?:[^\s]+ ){1,5}?)(?:se|ke liye) (?:mera |meri |apna )?(?:naam|name) (?:hata|nikal|remove|delete) ${KAR}${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?:mera |meri |apna )?(?:naam|name) (?:hata|nikal|remove|delete) ${KAR} (?<of>(?:[^\s]+ ){1,5}?)se${TAIL}$`, 'u'),
];
/** What else a name is taken off: that is about messages or calls, and stays what it was. */
const NO_JOB = /\b(?:lists?|groups?|whats ?app|database|data|records?|system|contacts?|numbers?|messages?|messaging|sms|mails?|mailing|emails?|calls?|calling|chats?|thread|loop|updates?|notifications?|reminders?|broadcast|channel|speaker|hold|blacklist|spam|everything|here|there|yahan|yaha|wahan|idhar|isme|isse|kahin|phone)\b/u;
/** "drop" is also "hand in": alone it is asked about, with "both" or "all" it is a withdrawal. */
const EVERY = String.raw`(?:both|all|dono|donon|sab|sabhi|saari)`;
const DROP = new RegExp(String.raw`^${LEAD}(?:(?:i (?:want|would like|wish|need|have) to|(?:can|could) (?:you|u)|(?:will|would) (?:you|u)(?= please\b)|i (?:am|will)) (?:please )?)?(?:drop|dropping) (?:(?:my|the|both|all|of|these|those) )*(?:applications?|candidature|candidacy)${FOR_ROLE}${TAIL}$`, 'u');
/** The whole message, no job named: "withdraw everything", "drop both", "dono se withdraw kar do". */
const WITHDRAW_ALL = [
  new RegExp(String.raw`^${LEAD}(?:(?:i (?:want|would like|wish|need|have) to|(?:can|could) (?:you|u)) (?:please )?|i (?:am |will )?)?(?:(?:withdraw|withdrawing|pull out|pulling out|opt out|opting out)(?: me| myself)?(?: (?:of|from))?|drop|dropping) (?:everything|(?:my |the )?${EVERY}(?: (?:of )?(?:them|these|those|it))?|(?:from )?${EVERY} (?:of )?(?:the |my |these |those )?(?:roles|jobs|positions|openings|processes))${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?:main |mujhe )?${EVERY} (?:(?:roles?|jobs?|positions?|applications?) )?(?:se |ko )?(?:(?:withdraw|cancel) ${KAR}|(?:withdraw|cancel) karna (?:hai|chaht[aei] hoon)|wapas le (?:lo|lijiye|raha hoon|rahi hoon|na hai))${TAIL}$`, 'u'),
  // from here on with the role or job word on purpose: "neither works for me" answers a time
  // with the job word: "sab band kar do" alone is about messages
  new RegExp(String.raw`^${LEAD}(?:main |mujhe )?${EVERY} (?:roles?|jobs?|positions?|applications?) (?:se |ko |ke liye )?(?:(?:mera|meri|apna) (?:naam|name|application) )?(?:band|close|hata|nikal|remove|delete) ${KAR}${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?:main |mujhe )?${EVERY} (?:(?:roles?|jobs?|positions?|applications?) )?se (?:mera|meri|apna) (?:naam|name|application) (?:band|close|hata|nikal|remove|delete|wapas) (?:${KAR}|le (?:lo|lijiye))${TAIL}$`, 'u'),
  // "neither of your 2 roles for me", "I don't want either job", "kisi bhi job ke liye nahi aana"
  new RegExp(String.raw`^(?=.*\b(?:for me|(?:suits?|interests?|fits?) me|want|need)\b)${LEAD}(?:i (?:want|need) )?neither (?:(?:of|the|your|these|those|two|2|both|my) )*(?:roles?|jobs?|positions?|openings?|applications?)(?: (?:is|are|works?|suits?|interests?|fits?|for|me|right|now|any ?more|at the moment|at present|i (?:want|need)|please))*$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?:i )?(?:do not|no longer) (?:want|need) (?:either|any) (?:of )?(?:(?:the|your|these|those|two|2|my) )*(?:roles?|jobs?|positions?|openings?|applications?)(?: (?:any ?more|now|at the moment|at present|for now))*${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?:(?:main|mujhe|hum|ab|abhi|in|aapki|aapke) )*(?:(?:kisi|koi)(?: bhi)?|dono mein se (?:kisi|koi)(?: bhi)?) (?:roles?|jobs?|positions?|applications?) (?:(?:ke liye|mein|ke|ab|main) )*(?:nahi (?:aa (?:raha|rahi|sakta|sakti)|aana|aaunga|aaungi|aunga|aungi|karna|karni|karunga|karungi|chahiye)|interest nahi)(?: (?:hai|hoon|ab))*${TAIL}$`, 'u'),
];
/** Only with the job named, and the database asks for a second open application: else these words go their usual way (N28). */
const NOT_THIS_JOB = [
  new RegExp(String.raw`^${LEAD}(?:i (?:am )?)?(?:no longer|not)(?: any ?more)? interested (?:in|for) (?<of>(?:[^\s]+ ){1,8}?)(?:role|job|position|post|opening|profile|one)(?: any ?more)?${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}i do not want (?<of>(?:[^\s]+ ){1,8}?)(?:role|job|position|post|opening)(?: any ?more)?${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?<of>(?:[^\s]+ ){1,5}?)(?:role|job|position|post|wali|wala)(?: (?:job|role|wali|wala))* (?:nahi chahiye|mein interest nahi(?: hai)?|main interest nahi(?: hai)?|nahi karn[ai](?: hai)?|(?:mera |meri )?(?:mat rakh(?:o|na|iye)|nahi rakhna(?: hai)?))(?: mera| meri| mere liye)?${TAIL}$`, 'u'),
];
/** Beside a job they do not want: the other one is fine ("admissions counsellor chalega"). */
const OTHER_FINE = /^(?:(?:aur|lekin|magar|but|and|mujhe) )*(?:[^\s]+ ){1,5}?(?:(?:wali|wala|role|job|one) )*(?:i (?:still |do )*want|chahiye|chalega|chalegi|(?:theek|thik|ok|okay|sahi|fine)(?: hai)?|is (?:fine|ok|okay|good))(?: (?:mere liye|for me|ji|please))*$/u;
const NO_CALLS = String.raw`(?:(?:do not|never|stop|no more|no|no need to|without) (?:any |more |any more |the )?(?:call|calling|contact|contacting|message|messaging|ring|ringing)(?: (?:me|us|again|any ?more))*)`;
const NO_CALLS_FOR = [
  new RegExp(String.raw`^${LEAD}(?:i (?:want|need) )?${NO_CALLS} (?:for|about|regarding|on|related to|from) (?<of>(?:[^\s]+ ){1,7}?)(?:role|job|position|post|opening|profile|application|one)(?: any ?more| again)*${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?:for|about|regarding) (?<of>(?:[^\s]+ ){1,7}?)(?:role|job|position|post|opening|profile|application) ${NO_CALLS}${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?<of>(?:[^\s]+ ){1,5}?)(?:role|job|position|post|wali|wala)(?: (?:job|role|wali|wala))*(?: (?:ke|ki|ka|ko))?(?: liye)? (?:mujhe )?(?:call|message|contact) (?:(?:mat|nahi|na) (?:karo|karna|karen|karein|kijiye|kariye|kare)|nahi chahiye|band (?:karo|kar do|kijiye))${TAIL}$`, 'u'),
];
const NO_CALLS_ALONE = new RegExp(String.raw`^${LEAD}${NO_CALLS}${TAIL}$`, 'u');
const ONLY_FOR = new RegExp(String.raw`^${LEAD}(?:it is |that is |i (?:meant|mean|said) |stop )?(?:(?:only|just|sirf|bas) (?:for |stop |the )*(?<of>(?:[^\s]+ ){1,5}?)(?:role|job|position|post|one|wali|wala)(?: (?:job|role|ke liye|ka|ki))*|(?:for )?(?:the )?(?<of2>(?:[^\s]+ ){1,5}?)(?:role|job|position|post|one) only)${TAIL}$`, 'u');
const IS_DONE = new RegExp(String.raw`^${LEAD}(?:(?:is|has|have) (?:it|that|this|you|my (?:request|application|withdrawal))(?: (?:been|now|already))* (?:done|cancelled|withdrawn|removed|closed|confirmed|sorted|taken care of|withdraw|cancel)(?: (?:it|that|now|already|my application))*|(?:it is |that is )?(?:done|cancelled|withdrawn|confirmed)(?: now)?|(?:please )?confirm(?: (?:it|that|this|please|once))*|(?:did|have) you (?:withdraw|withdrawn|cancel|cancelled|remove|removed|close|closed)(?: (?:it|that|my application))?|ho gaya(?: kya)?|kya ho gaya|(?:cancel|withdraw) ho (?:gaya|gayi)(?: kya)?)${TAIL}$`, 'u');

const BECAUSE = /^(?:(?:because|as|since|and|kyunki|but) )?(?:(?:i (?:have |am |just |already )*)?got placed\b|i (?:have |am |just |already |do |did |can |would |will )*(?:not )?(?:got|found|joined|joining|accepted|took|taken|moving|relocating|staying)\b|mujhe (?:dusri |doosri |ek )?(?:job|naukri) mil |the (?:pay|salary|location|shift|timing)|(?:personal|family|health) (?:reasons?|issues?)|due to )/u;
const POLITE = /^(?:(?:thanks?|thank you|sorry|please|hi|hello|hey|ok|okay|christy|sir|maam|madam|ji|regards|so much|a lot|for (?:the|your) (?:time|opportunity|call|understanding)|for understanding|dhanyavaad|shukriya|very|much|dear|team|good (?:morning|afternoon|evening)|bye) ?)+$/u;
/** The other application stays: "but I'm still interested in the marketing role", "keep the other one". Not "I am still interested". */
const KEEPS_OTHER = /^(?:(?:but|and|please|also|lekin|magar) )*(?:keep|i (?:am|will be) (?:still )?(?:interested|open|ok|fine|keen)|i (?:still )?want|only|you can (?:still )?call|(?:the )?other (?:one|role|job))\b(?=.*\b(?:other|role|job|position|one)\b)(?!.*\b(?:not|this|it|same)\b)/u;
/** Not our application: the job they have now, somebody else's, a question they take back. */
const NOT_OURS = /\bnaukriportal\b|\b(?:current|present|previous|existing|last|old) (?:role|job|position|company|employer|organi[sz]ation|office)\b|\b(?:friend|brother|sister|colleague|cousin|wife|husband|his|her|their|he|she|they)\b|\bwithdraw(?:ing|n)? (?:my |the |that |this )?(?:question|complaint|statement|comment|request|resignation|message|offer)\b/u;
const NOT_WITHDRAW = /\b(?:not|never|nahi|mat|without|before|if|how|what happens|unless|should|can i|could i|do i|(?:will|would) (?:you|u|they|it)|kaise|agar|kya|doge|denge|karoge|karenge)\b/u;
const SPEAKS_OF_IT = new RegExp(String.raw`\bwithdraw(?:ing|n|al)?\b.*\b(?:role|job|application|candidature|candidacy|process|position|name|profile|myself|me)\b|\b(?:role|job|application|candidature|process|position|name|profile)\b.*\bwithdraw(?:ing|n|al)?\b|\b(?:cancel|remove|delete|take back|wapas|hata) (?:my |mera |meri |apna |apni )?(?:application|candidature|candidacy)\b|\b(?:application|candidature) (?:ko )?(?:cancel|remove|delete|wapas|hata|withdraw)\b|^${LEAD}i (?:am |will |want to |would like to |have to )?(?:withdraw|withdrawing)\b(?! (?:money|cash|pf|from (?:my )?(?:bank|account|college|school)))`, 'u');

const SMALL_WORDS = /^(?:the|a|an|my|your|this|that|these|those|is|yeh|wo|us|it|for|from|of|in|to|as|with|role|roles|job|jobs|position|positions|post|opening|openings|profile|vacancy|opportunity|process|application|applications|interview|one|current|same|both|all|company|at|kickstart|please|now|wali|wala|ke|ki|ka|ko|se|liye|any|more|anymore|dono|donon|sab|sabhi|saari|everything|either|meri|mera|apni|apna|mujhe|aap|aapki|you|yours|here|only|first|second|tell|me|about|what|which|how|where|when|who|regarding|details|more|does|do|are|i|know|candidature|candidacy|withdraw|withdrawing|main|mein|and)$/u;
/** The words that can name a job; `here`: "this role". */
function jobWords(raw: string | undefined): { of?: string; here?: true; all?: true } {
  if (raw === undefined) return {};
  const w = raw.split(' ').filter((x) => x !== '');
  const own = w.filter((x) => !SMALL_WORDS.test(x));
  if (own.length > 0) return { of: own.join(' ').slice(0, 120) };
  return { ...(w.some((x) => /^(?:this|is|yeh|that|the|your)$/.test(x)) ? { here: true as const } : {}), ...(w.some((x) => /^(?:both|all|dono|donon|sab|sabhi|saari|everything)$/.test(x)) ? { all: true as const } : {}) };
}
const groupOf = (c: string, shapes: readonly RegExp[]): { of: string | undefined } | null => {
  for (const re of shapes) {
    const m = re.exec(c);
    if (m !== null) return { of: m.groups?.of };
  }
  return null;
};

const NO_CALLS_HINDI = [
  new RegExp(String.raw`^${LEAD}(?:(?:dobara|dubara|phir|aage|se|ab|abhi|mujhe|kabhi|bhi|koi|kisi|is|number|par|pe) )*(?:call|message|contact|msg)(?: ya (?:call|message|msg))? (?:mat|nahi|na) (?:kar(?:o|na|en|ein|iye|iyega|e)?|kijiye|kijiyega|chahiye)${TAIL}$`, 'u'),
  new RegExp(String.raw`^${LEAD}(?:(?:mujhe|sab|saari|sabhi|ye|yeh|apni|ab|phir) )*(?:call|message|msg|contact)(?: aur (?:call|message|msg))? (?:karna )?band ${KAR}${TAIL}$`, 'u'),
];
/** Only for a while: "don't call me today". "Never call me after this" is for good. */
const FOR_A_WHILE = /\b(?:today|tonight|tomorrow|aaj|kal|until|till|tak|before|after|baad|during|between|week|weekend|month|hours?|morning|afternoon|evening|night|subah|dopahar|shaam|raat|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\d/u;
const FOR_GOOD = /\b(?:never|ever|kabhi|dobara|aaj ke baad|aaj se|ab se|from (?:today|now)|after (?:this|today))\b/u;
/** This clause wants no call at all any more, whatever the job: that is the STOP question's, and it goes before a withdrawal. */
function refusesAllCalls(c: string): boolean {
  if (FOR_A_WHILE.test(c) && !FOR_GOOD.test(c)) return false;
  const about = groupOf(c, NO_CALLS_FOR);
  if (about !== null) {
    const job = jobWords(about.of);
    return job.of === undefined && job.here !== true;   // "for any job"
  }
  if (ONLY_FOR.test(c) || DROP.test(c) || [...WITHDRAW, ...WITHDRAW_ALL, ...OFF_JOB, ...NOT_THIS_JOB].some((re) => re.test(c))) return false;
  return (NO_CALLS_ALONE.test(c) && !/\b(?:no need|without)\b/.test(c)) || NO_CALLS_HINDI.some((re) => re.test(c)) || /^stop/.test(classifyInbound(c));
}

const A_JOB = /\b(?:applications?|candidature|candidacy|roles?|jobs?|positions?|openings?|process(?:es)?)\b/u;
const NOT_ANY = new RegExp(String.raw`^${LEAD}(?:i (?:am )?)?(?:no longer|not)(?: any ?more)? interested (?:in|for) (?:${EVERY}|any|either) (?:of )?(?:the |my |these |those |your )?(?:roles?|jobs?|positions?|openings?|applications?|them|these)(?: any ?more)?${TAIL}$`, 'u');
const ALL_OF_THEM = /\b(?:both|all|dono|donon|sab|sabhi|saari|everything)\b/u;

function readOut(all: readonly string[], question: boolean): Undo | null {
  let hit: Undo | null = null;
  // closed at once only when the whole message is the withdrawal, with a politeness, a reason or "keep the other one"
  let plain = !question;
  let unnamed = false;
  let keepsOne = false;
  let keepsNamed = false;
  for (const c of all) {
    if (NOT_OURS.test(c) && !BECAUSE.test(c)) {
      plain = false;
      continue;
    }
    const dropped = DROP.exec(c);
    const everything = WITHDRAW_ALL.some((re) => re.test(c)) || (dropped !== null && jobWords(dropped.groups?.of).of === undefined && ALL_OF_THEM.test(c));
    const said = everything ? null : groupOf(c, WITHDRAW);
    const off = everything || said !== null || NO_JOB.test(c) ? null : groupOf(c, OFF_JOB);
    // "remove me from this", "from all", "from your company": from what?
    if (off !== null && jobWords(off.of).of === undefined && !A_JOB.test(c)) plain = false;
    const back = everything ? { of: undefined } : said ?? off ?? (dropped === null ? null : { of: dropped.groups?.of });
    if (dropped !== null && !everything) plain = false;
    // "sab cancel kar do", "drop both": both calls, or both applications? Asked.
    if (everything && /\b(?:cancel|drop|dropping|hata|nikal|band|close|remove|delete)\b/.test(c) && !all.some((x) => A_JOB.test(x))) plain = false;
    if (everything && /\babhi\b|\baa sakt/.test(c)) plain = false;   // "I can't come for any job just now": asked
    if (NOT_ANY.test(c)) {
      hit ??= { k: 'out', all: true };   // asked, never closed at once
      plain = false;
      continue;
    }
    if (back === null && hit !== null && OTHER_FINE.test(c)) {
      // only beside a withdrawal that names another job
      const mine = hit.k === 'out' && hit.all !== true ? hit.of?.split(' ') : undefined;
      if (mine === undefined || c.split(' ').some((x) => mine.includes(x))) plain = false;
      continue;
    }
    if (KEEPS_OTHER.test(c)) {
      keepsOne = true;
      keepsNamed ||= c.split(' ').some((x) => !SMALL_WORDS.test(x) && !/^(?:but|also|lekin|magar|keep|am|m|im|be|will|still|interested|open|ok|fine|keen|want|can|call|other|only|very|really)$/.test(x));
    }
    const named = back ?? groupOf(c, NO_CALLS_FOR) ?? groupOf(c, NOT_THIS_JOB);
    if (named !== null) {
      const job = jobWords(named.of);
      const stop = back === null;
      // "don't call me for this role", "not interested in this job": without a name, the words go their usual way
      if (back === null && job.of === undefined) {
        unnamed = true;
        continue;
      }
      const every = everything || (job.of === undefined && ALL_OF_THEM.test(c));
      const next: Undo = { k: 'out', ...job, ...(stop ? { stop: true as const } : {}), ...(every ? { all: true as const } : {}) };
      if (hit !== null && JSON.stringify(hit) !== JSON.stringify(next)) plain = false;
      hit ??= next;
    } else if (!(BECAUSE.test(c) || POLITE.test(c) || KEEPS_OTHER.test(c) || IS_DONE.test(c) || NO_CALLS_ALONE.test(c))) plain = false;
  }
  if (hit === null && unnamed) return null;
  // "withdraw both, I still want the sales role"
  if (keepsOne && hit !== null && 'all' in hit) plain = false;
  // "withdraw my application, I still want the marketing role": the one that goes has no name
  if (keepsNamed && hit !== null && !('of' in hit)) plain = false;
  if (hit !== null) return plain ? hit : hit.k === 'out' && hit.stop === true ? null : { ...hit, k: 'maybe' } as Undo;
  const loose = question ? undefined : all.find((c) => SPEAKS_OF_IT.test(c) && !NOT_WITHDRAW.test(c) && !NOT_OURS.test(c));
  if (loose === undefined) return null;
  return { k: 'maybe', ...jobWords(nameNear(loose)) };
}

/** The words right before "role" or right after "role of": who names a job says it so. */
function nameNear(c: string): string | undefined {
  const m = /((?:[^\s]+ ){1,4})(?:role|job|position|post|opening|profile|vacancy)\b/u.exec(c) ?? /\b(?:role|job|position|post|opening) (?:of|as|for) (?:an? |the )?((?:[^\s]+ ?){1,4})/u.exec(c);
  return m?.[1];
}

const MACHINE = / (?:ai|bots?|robots?|machine|एआई|एआइ|रोबोट|मशीन|बॉट) /u;
const TALK = '(?:interview|call|baat|इंटरव्यू|इंटरव्यु|कॉल|बात)';
const NOT = '(?:nahi|nahin|nhi|नहीं|नही)';
const WILL = '(?:dunga|dungi|doonga|doongi|karunga|karungi|karna|karni|deni|dena|दूँगा|दूंगा|दूँगी|दूंगी|करूँगा|करूंगा|करूँगी|करूंगी|करना|करनी|देना|देनी)';
const NOT_BY_MACHINE = new RegExp(String.raw` ${TALK} (?:\S+ ){0,2}${NOT} ${WILL} | ${NOT} ${WILL} (?:\S+ ){0,3}${TALK} | (?:${NOT} (?:manzoor|manjoor|मंज़ूर|मंजूर)|(?:manzoor|manjoor|मंज़ूर|मंजूर) ${NOT}|not with (?:an? |the )?(?:ai|bot|robot|machine|computer)|(?:do not|don t|dont) want to (?:talk|speak) (?:to|with) (?:an? |the )?(?:ai|bot|robot|machine|computer)) `.normalize('NFC'), 'u');
const CALL_WANTED = / (?:call (?:me|karo|karen|karein|kijiye|kariye|kar do|kar lo)|कॉल (?:करो|करें|कीजिए|करिए|कर दो)) /u;
/** "Only a human can interview me, not a program", "insaan se hi interview dunga, robot se nahi". Not "insaan se baat karni hai": a wish for a person. */
const ONLY_HUMAN = / only (?:an? |real |actual )*(?:human|person|human being|people|humans) (?:can|may|should|must|will|could) (?:interview|call|talk to|speak to|speak with|talk with) me /u;
const NOT_A_PROGRAM = / (?:not (?:with|to|by) (?:an? |the )?(?:computer )?(?:program|software)|(?:do not|don t|dont) want to (?:talk|speak) (?:to|with) (?:an? |the )?(?:computer )?(?:program|software)|will not (?:talk|speak) (?:to|with) (?:an? |the )?(?:computer )?(?:program|software)) $/u;
const HUMAN_SE = new RegExp(String.raw` (?:insaan|insan|human|इंसान) (?:se|से) (?:\S+ )?(?:interview|इंटरव्यू) (?:dunga|dungi|doonga|doongi|दूँगा|दूंगा|दूँगी|दूंगी) `.normalize('NFC'), 'u');
/** "Robot ko kya pata mera experience, rehne do": two clauses, both needed. */
const WHAT_DOES_IT_KNOW = / (?:ai|bots?|robots?|machine|एआई|एआइ|रोबोट|मशीन|बॉट) (?:ko|को) (?:kya|क्या) (?:pata|patha|maloom|samajh|पता|मालूम|समझ) | (?:ai|bots?|robots?|machine|एआई|एआइ|रोबोट|मशीन|बॉट) (?:kya|क्या) (?:samjhega|samjhegi|jaane|janega|janegi|समझेगा|समझेगी|जाने) /u;
const LEAVE_IT = /^ (?:(?:to|toh|please|bhai|sir|तो) )*(?:rehne|rahne|rehn|chhod|chod|chhodo|रहने|छोड़|छोड) (?:do|dijiye|दो|दीजिए) $|^ (?:chhodo|chodo|छोड़ो|pass|no thanks|no thank you) $/u;
/** They refuse to be interviewed by a machine: asked whether they are not interested. Never a question, nor beside "call me". */
function refusesMachine(text: string): boolean {
  if (/[?？]/.test(text)) return false;
  const parts = text.normalize('NFC').toLowerCase().replace(/\ba\.\s?i\b\.?/g, 'ai').split(/[.,;:!।\n]+/u)
    .map((c) => ` ${c.split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => w !== '').join(' ')} `);
  const all = parts.join('');
  if (parts.some((c) => ONLY_HUMAN.test(c))) return true;
  if (!CALL_WANTED.test(all) && (parts.some((c) => NOT_A_PROGRAM.test(c)) || (MACHINE.test(all) && parts.some((c) => HUMAN_SE.test(c))))) return true;
  if (parts.some((c) => WHAT_DOES_IT_KNOW.test(c)) && parts.some((c) => LEAVE_IT.test(c)) && !CALL_WANTED.test(all)) return true;
  return MACHINE.test(all) && !CALL_WANTED.test(all) && !/ (?:kya|क्या) /u.test(all) && parts.some((c) => NOT_BY_MACHINE.test(c));
}

/** What the message takes back; null: nothing, or not plainly enough to act on. */
export function readUndo(text: string, nowIso: string | null): Undo | null {
  try {
    if (typeof text !== 'string' || text.trim() === '' || text.length > 1_500) return null;
    const words = wordsOf(text);
    const all = clausesOf(words);
    if (all.length === 0) return null;
    // "Withdraw my application, never call me again" is `readLeave`'s; here the message goes on as a STOP phrase. Do not
    // call never gets weaker: we ask about all calls, and no call comes before the answer. Without a STOP phrase: asked, held.
    const noCalls = all.some(refusesAllCalls);
    if (noCalls && /^stop/.test(classifyInbound(text))) return null;
    const out = readOut(all, /[?？]/.test(text));
    if (out !== null) return noCalls && out.k === 'out' ? { ...out, k: 'maybe' } : out;
    if (refusesMachine(text)) return { k: 'maybe' };
    if (all.length <= 6 && nowIso !== null) {
      const cancel = readCancel(all, nowIso, /[?？]/.test(text));
      if (cancel !== null) return cancel;
    }
    if (all.length <= 2) {
      const only = all.map((c) => ONLY_FOR.exec(c)).find((m) => m !== null);
      const of = only ? jobWords(only.groups?.of ?? only.groups?.of2).of : undefined;
      if (of !== undefined && all.every((c) => ONLY_FOR.test(c) || POLITE.test(c) || IS_DONE.test(c))) return { k: 'only', of };
      if (all.some((c) => IS_DONE.test(c)) && all.every((c) => IS_DONE.test(c) || POLITE.test(c))) return { k: 'done' };
    }
    return null;
  } catch {
    return null;
  }
}

const AND_NO_CALLS = / (?:and|aur|or|then|phir) (?=(?:(?:please|plz|kindly|also|just|dobara|mujhe|phir|ab|kabhi|you) )*(?:never|do not|don t|dont|stop|no more|call|calls|phone|contact|message)\b)/gu;
/** A withdrawal and a refusal of all calls for good in one message ("withdraw my application, never call me again"): what they
 *  withdraw, `maybe` when it is not plain. 0272 does both; a database without it asks the STOP question and holds the call. */
export function readLeave(text: string): Undo | null {
  try {
    if (typeof text !== 'string' || text.trim() === '' || text.length > 1_500) return null;
    const all = clausesOf(wordsOf(text).replace(AND_NO_CALLS, ' , '));
    if (!all.some(refusesAllCalls)) return null;
    const question = /[?？]/.test(text);
    const rest = all.filter((c) => !refusesAllCalls(c));
    const sure = rest.length === 0 ? null : readOut(rest, question);
    const out = sure ?? readOut(all, question);
    if (out === null || (out.k !== 'out' && out.k !== 'maybe') || out.stop === true) return null;
    return sure === null ? { ...out, k: 'maybe' } : out;
  } catch {
    return null;
  }
}

/** They withdraw, surely or perhaps, and name no job: a named one is the database's to find, it may not be the job of this chat. */
export function withdraws(text: string): boolean {
  const u = readUndo(text, null);
  return u !== null && (u.k === 'out' || u.k === 'maybe') && u.stop !== true && u.of === undefined;
}

const NOT_THAT_DAY = new RegExp(String.raw`\b(?:not|nahi|mat|except|do not)(?: (?:on|for|this|call|me|kar\w*))* (?:${DAY}|now|abhi)\b|\b(?:${DAY}|abhi)(?: (?:ko|to|toh|call|phone))* (?:not|nahi|mat|except)\b`, 'u');
/** They ask for a call, now or not, in any of their words: "I am free, call me", "mujhe call karo". */
export function wantsCall(text: string): boolean {
  try {
    if (mentionsCallNow(text)) return true;
    // "call me, not today", "call karo lekin aaj nahi"
    const all = clausesOf(wordsOf(text));
    if (all.some((c) => NOT_THAT_DAY.test(c))) return false;
    return asksForCall(text) || all.some((c) => /\b(?:call|ring) (?:me|karo|karen|karein|kijiye|kariye|kar (?:do|lo|dijiye|lijiye|dena|lena))\b/.test(c) && !/\b(?:not|never|stop|no|mat|nahi|na|did|why|kyun)\b/.test(c));
  } catch {
    return false;
  }
}

const TAKES_BACK = /\b(?:withdraw\w*|pull(?:ing)? out|back(?:ing)? out|opt(?:ing)? out|not (?:be )?interested|no longer interested|not looking)\b|\b(?:cancel\w*|remov\w*|delet\w*|wapas|hata\w*|do not want|not want|nahi (?:chahiye|karn\w*)|interest nahi)\b.*\b(?:applications?|candidature|candidacy|roles?|jobs?|positions?|process|interviews?|profile|both|dono|sab|everything)\b|\b(?:applications?|candidature|candidacy|roles?|jobs?|positions?|process|interviews?|profile|both|dono|sab|everything)\b.*\b(?:cancel\w*|remov\w*|delet\w*|wapas|hata\w*|do not want|not want|nahi (?:chahiye|karn\w*)|interest nahi)\b|\bdrop\w* (?:(?:my|the|this|that|these|those|both|all|of|one|from|meri|apni|dono|sab) )*(?:applications?|candidature|candidacy|roles?|jobs?|positions?)\b|\b(?:applications?|candidature|candidacy|roles?|jobs?|positions?) (?:ko |se )?drop\b/u;
/** Wide on purpose: only for a turn the model gave nothing for. The question goes then, and nothing is closed. */
export function mayTakeBack(text: string): boolean {
  try {
    return typeof text === 'string' && text.length <= 1_500 && TAKES_BACK.test(wordsOf(text));
  } catch {
    return false;
  }
}

const ASKING = /[?？]|\b(?:what|which|how|where|when|who|why|tell|about|regarding|know|details?|kya|kaise|kitn[aie]|kahan|kab|batao|bataiye|bata)\b/iu;
/**
 * The words with which a question names a job ("what about the sales role?"); undefined: none. The database matches them.
 * Only a question: "I have three years in a sales job" speaks of their past.
 */
export function namesJob(text: string): string | undefined {
  try {
    if (typeof text !== 'string' || text.length > 1_500 || !ASKING.test(text)) return undefined;
    const names = clausesOf(wordsOf(text)).map((c) => jobWords(nameNear(c)).of).filter((x): x is string => x !== undefined);
    return names.length === 0 ? undefined : names.join(' ').slice(0, 200);
  } catch {
    return undefined;
  }
}

// ── answer first ─────────────────────────────────────────────────────────────────────────────────────────────────

/** A call or a time for it is spoken of. Wide on purpose: then the times may go, as before. */
const CALL_OR_TIME = /(?<![\p{L}\p{N}])(?:call|ring|talk|speak|baat|slot|slots|schedule|reschedule|book|booking|appointment|time|timing|when|kab|later|baad|busy|free|available|morning|afternoon|evening|night|tonight|today|tomorrow|subah|shaam|dopahar|raat|aaj|kal|parso|baje|connect|noon|lunch|dinner|hours?|minutes?|mins?|min|ghant[ae]|anytime|any time|ready|week|soon|\d (?:am|pm)|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend|cancel|instead)\b/u;
/** A number that is no clock time: "9 years experience", "60 days notice", "6 lpa". */
const AMOUNT = /\b\d+(?:h\d+)? ?(?:\+ ?)?(?:years?|yrs?|yr|saal|months?|mahine|days?|din|lpa|lakhs?|lacs?|k|percent|%)(?![\p{L}])/gu;
const NOT_THE_CALL = /\b(?:notice|shift|working|office|work|job|training|joining|join|full|part) (?:period|time|timings?|hours?)\b|\b(?:timings?|hours) (?:of|for) (?:the |this )?(?:job|role|shift|work|office)\b|\b(?:shift|office|job|work) (?:ka |ki |ke )?(?:time|timing|timings)\b|\b(?:full|part) time\b|\bcall (?:cent(?:er|re)|leads|customers)\b/gu;
/** "I don't want to book before this is clear", "no time for now", "pehle yeh batao". */
const REFUSES_TIMES = /\b(?:do not|not|will not|can not) (?:want to |wish to |going to |like to )?(?:book|pick|choose|fix|schedule|select|give|set)\b(?! (?:me )?(?:up )?(?:at|on) \d)|\bbefore (?:i|we) (?:book|pick|choose|schedule|fix|decide|talk)\b|\b(?:not|no (?:call|time|slot|booking)) (?:\w+ )?(?:before|until|till|unless)\b|\bfirst (?:tell|answer|clear|clarify|let me know|i (?:want|need) to know)\b|\bpehle (?:yeh |ye |mujhe )?(?:bata|clear|jawab)\w*|\bnot looking for (?:a |any |the )?(?:job|change|role|new)\b/u;
const ASKS_CALL = /\b(?:call|ring) (?:me|kar\w*|now)\b|\b(?:can|could|shall|will|let us|when) (?:you |we |i )?(?:please )?(?:call|talk|speak|connect|book|schedule)\b|\b(?:book|schedule|fix|set|pick|choose) (?:a |the |my |me )?(?:call|time|slot)\b|\bcall (?:kab|karo|kijiye)\b/u;

/** They do not want a time now, and have not asked for a call or a time since: no time buttons. */
export function refusedTimes(chat: readonly { from: string; text: string }[], nowIso: string): boolean {
  try {
    for (let i = chat.length - 1; i >= 0; i -= 1) {
      const m = chat[i]!;
      if (m.from !== 'candidate') continue;
      const w = wordsOf(m.text);
      if (REFUSES_TIMES.test(w)) return true;
      const when = readTimeWish(m.text, nowIso);
      if (ASKS_CALL.test(w) || readCallTime(m.text, nowIso).kind === 'at' || (when.k !== 'none' && !('bare' in when && when.bare === true))
        || /^(?:other times|see times|change time|call me now|yes, call then)$/i.test(m.text.trim())) return false;
    }
    return false;
  } catch {
    return false;
  }
}

/** They ask something, and nothing they wrote speaks of the call or of a time, nor did she just ask for one: no times for that. */
export function nothingAboutTimes(unanswered: readonly string[], hers: string | null): boolean {
  const about = (t: string): boolean => {
    const w = wordsOf(t).replace(NOT_THE_CALL, ' ').replace(AMOUNT, ' ');
    return CALL_OR_TIME.test(w) || /\b\d{1,2}(?:h\d{2})?\b/.test(w);   // "make it 7"
  };
  return unanswered.some((t) => ASKING.test(t) || FIT_ASK.test(wordsOf(t))) && !unanswered.some(about) && !(hers !== null && /\?|see times/i.test(hers) && about(hers));
}

const FIT_ASK = /\b(?:experience|exp|notice|years?|yrs?|saal|gap|age|degree|graduat\w*|qualif\w*|fresher|background|eligible|percentage|marks|backlogs?|problem|issue|dikkat|fit|chalega)\b/u;
const FIT_OK = /\b(?:no|not an?|not be an?|not any|koi|without any) (?:problem|issue|concern|dikkat|worry|worries|trouble)\b|\b(?:problem|issue|dikkat) nahi\b|\b(?:that is|it is|this is|that should be|it should be|that will be|it will be|that would be|which is|(?:your )?(?:experience|notice period|notice|background|profile|days|years|gap|degree) (?:is|are|will be|should be|works?)) (?:\w+ )?(?:fine|ok|okay|good|enough|alright|acceptable|suitable|perfect|great|well)\b|\byou (?:are|would be|will be|seem|look) (?:\w+ )?(?:a )?(?:good|great|perfect|right|strong|suitable|eligible|qualified|ideal)\b|\byou (?:qualify|fit)\b|\bfits? (?:\w+ )?(?:well|perfectly|the role)\b|\bchal(?:ega|egi|ta hai)\b|\bshould not be (?:a |an )?(?:problem|issue)\b/u;
/** They ask whether they fit, and her sentence says yes. She does not decide that. */
export function decidesTheirFit(sentence: string, unanswered: readonly string[]): boolean {
  return FIT_OK.test(wordsOf(sentence)) && unanswered.some((t) => /\?|\b(?:is|will|kya|can|does|do|am)\b/u.test(wordsOf(t)) && FIT_ASK.test(wordsOf(t)));
}
