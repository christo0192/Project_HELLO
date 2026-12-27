/**
 * whatsapp/source-pay-numbers.ts: a bare number is no answer about pay (M067, ruling S68).
 *
 * "Grade B par annual 6 milta hai": no currency, no pay word, so the other checks see a harmless sentence. With pages
 * on the turn, when the candidate asks about pay or the reply speaks about pay, every number must be in the job, a
 * note or an approved answer. The same for a figure beside a grade, a level, a slab or a band, and for a figure out of
 * a table of these, whatever was asked.
 *
 * What stays free where the sentence itself is not about pay: a length of time, a year, a count of people. A clock
 * time ("1 PM") is never pay.
 *
 * Pure. Used by source-reply-check.ts only.
 */
import { COUNT_OF_PEOPLE } from './source-text-rules.js';

/** Speaks about pay. Not "paid leave". */
const PAY = /\b(?:pay(?!\s+attention)|pays|paying|payout|payroll|paid(?!\s+(?:\w+\s+)?(?:leaves?|holidays?|time|off|vacations?|days?)\b)|salar(?:y|ies)|ctc|lpa|ote|stipends?|remuneration|compensation|package|wages?|income|earn(?:s|ing|ings|ed)?|incentives?|bonus(?:es)?|commissions?|increments?|in[- ]hand|take[- ]home|on[- ]target|tankhwah?|tankha|vetan|paisa|paise|kama(?:i|ai|ata|ati|ate|unga|ungi|oge|ogi|enge|yega|sakt\w+))\b|वेतन|सैलरी|तनख़?्वाह|पैसे|पैसा|कमाई|कमाए|कमाओ|कमा\s|पैकेज|सीटीसी|स्टाइपेंड|इंसेंटिव|बोनस|इनकम/iu;
/** A grade, a slab, or a band or level with its letter or number. "Band" alone also means "closed" in Hindi. */
const GRADE = /\bgrades?\b|\bslabs?\b|\bpay\s+bands?\b|ग्रेड|स्लैब|\b(?:band|level)s?\b[^.?!\n]{0,25}\bfigures?\b/iu;
const LETTERED = /\b(?:[Bb]ands?|[Ll]evels?|BANDS?|LEVELS?)\s+(?:[A-Z]|\d+)(?![\p{L}\p{M}\d])|(?:बैंड|लेवल)\s+(?:[A-Z]|\d+)/u;
/** A question about pay that has no pay word. */
const ASKS_PAY = /\bmoney\b|\b(?:be|start|starting)\s+making\b|\bget\s+(?:every|per|each|a)\s+(?:month|year)\b|\b(?:hike|raise|fixed|variable)\b|\b(?:the|your)\s+offer\b|\bfigures?\b|\bhow\s+much\b[^.?!\n]{0,30}\b(?:i|we|you|they|one|it)\b[^.?!\n]{0,20}\b(?:get|make|offer|give|receive)\b|\bwhat\s+(?:will|would|do|can|could)\s+i\s+(?:make|get)\b|\bkitn[aei]\s+(?:(?:tak|sa|per|har|month|mahin\w+|saal|year|ka|mein|me|aap|tum|log|hi|bhi|mujhe|hume)\s+){0,3}(?:mil|de\b|den|deti?\b|dete\b|doge|dogi|kama)|\b(?:milega|milegi|milenge|milta|milti|doge|denge|dete)\s+kitn[aei]\b|कितन[ाेी]\s+(?:[\p{L}\p{M}]+\s+){0,3}?(?:मिल|दे|दो|कमा)|मिल\S*\s+कितन/iu;
/** The head of a table that holds pay figures. */
const TABLE_HEAD = /\b(?:grades?|slabs?|bands?|levels?|annual(?:ly)?|yearly|monthly|figures?|on[- ]target|fixed|variable|up\s+to|in\s+thousands|in\s+lakhs?)\b/iu;

const TOKEN = /\d+(?:[.,:]\d+)*/gu;
/**
 * The Hindi number words from 11 to 99, as people type them: the number, in Latin letters (a pattern), in Devanagari.
 * Not "saath" (60, but also "with").
 */
const HINDI: ReadonlyArray<readonly [n: number, latin: string, devanagari: string]> = [
  [11, 'g[iy]+a+ra+h?', 'ग्यारह'], [12, 'ba+rah', 'बारह'], [13, 'te+rah', 'तेरह'], [14, 'chau?dah?', 'चौदह'], [15, 'pan?dra+h?', 'पंद्रह|पन्द्रह'],
  [16, 'solah?', 'सोलह'], [17, 'sat+a?rah|sat+ra', 'सत्रह'], [18, 'ath+a+rah?', 'अठारह|अट्ठारह'], [19, 'un+[ei]+s', 'उन्नीस'], [20, 'bees', 'बीस'],
  [21, 'ik+[eiy]+s', 'इक्कीस'], [22, 'ba+[eiy]+s', 'बाईस|बाइस'], [23, 'te+[iy]+s|ta+[iy]*[ei]+s|teyi+s', 'तेईस|तेइस'], [24, 'chau?bi+s|chau?bees', 'चौबीस'],
  [25, 'pa(?:c+h?|chch)[ei]+s', 'पच्चीस'], [26, 'chh?ab+[ei]+s', 'छब्बीस'], [27, 'sat+a+[eiy]+s', 'सत्ताईस|सत्ताइस'], [28, 'at+h?a+[eiy]+s', 'अट्ठाईस|अठ्ठाईस|अट्ठाइस|अठाईस'],
  [29, 'un+at+[ei]+s|unti+s|untees', 'उनतीस|उन्तीस'], [30, 'tees', 'तीस'], [31, 'ik+at*[ei]+s|ikti+s|iktees', 'इकतीस|इकत्तीस'], [32, 'bat+[ei]+s', 'बत्तीस'],
  [33, 'tain?t[ei]+s|tet[ei]+s', 'तैंतीस|तेतीस'], [34, 'chau?n?t[ei]+s', 'चौंतीस|चौतीस'], [35, 'pain?t[ei]+s', 'पैंतीस'], [36, 'chh?at+[ei]+s', 'छत्तीस'],
  [37, 'sain?t[ei]+s', 'सैंतीस'], [38, 'adh?t[ei]+s|ar[ht]+[ei]+s', 'अड़तीस'], [39, 'unta+li+s', 'उनतालीस|उन्तालीस'], [40, 'cha+l[ei]+s', 'चालीस'],
  [41, 'ik+a?ta+l[ei]+s', 'इकतालीस'], [42, 'b[ae]+ya+l[ei]+s', 'बयालीस'], [43, 'tain?ta+l[ei]+s', 'तैंतालीस'], [44, 'chau?[vw]a+l[ei]+s', 'चौवालीस|चवालीस'],
  [45, 'pain?ta+l[ei]+s', 'पैंतालीस'], [46, 'chh?i?ya+l[ei]+s', 'छियालीस'], [47, 'sain?ta+l[ei]+s', 'सैंतालीस'], [48, 'adh?ta+l[ei]+s|ar[ht]+a+l[ei]+s', 'अड़तालीस'],
  [49, 'un+cha+s', 'उनचास|उन्चास'], [50, 'pacha+s', 'पचास'], [51, 'ik+[iy]*a+[vw]an', 'इक्यावन'], [52, 'ba+[vw]an', 'बावन'], [53, 'ti?r[ei]*pan', 'तिरपन|तिरेपन'],
  [54, 'chau?[vw]+an', 'चौवन|चव्वन'], [55, 'pach?pan', 'पचपन'], [56, 'chh?ap+an', 'छप्पन'], [57, 'sat+a+[vw]an', 'सत्तावन'], [58, 'at+h?a+[vw]an', 'अट्ठावन|अठावन'],
  [59, 'uns[ae]+th?', 'उनसठ'], [60, 'sa+th', 'साठ'], [61, 'iksath?', 'इकसठ'], [62, 'ba+sath?', 'बासठ'], [63, 'ti?r[ei]*sath?', 'तिरसठ|तिरेसठ'], [64, 'chau?n?sath?', 'चौंसठ|चौसठ'],
  [65, 'pain?sath?', 'पैंसठ'], [66, 'chh?i?ya+sath?', 'छियासठ'], [67, 'sar?dh?sath?|sarsath?', 'सड़सठ'], [68, 'adh?sath?|arsath?', 'अड़सठ'], [69, 'unh?at+ar', 'उनहत्तर'],
  [70, 'sat+ar', 'सत्तर'], [71, 'ik+h?at+ar', 'इकहत्तर'], [72, 'bah?at+ar', 'बहत्तर'], [73, 'tih?at+ar', 'तिहत्तर'], [74, 'chau?h?at+ar', 'चौहत्तर'],
  [75, 'pach?h?at+ar', 'पचहत्तर'], [76, 'chh?ih?at+ar', 'छिहत्तर'], [77, 'satat+ar|sath?at+ar', 'सतहत्तर'], [78, 'ath?h?at+ar', 'अठहत्तर'], [79, 'un+[iy]*a+si', 'उनासी|उन्यासी'],
  [80, 'as+i', 'अस्सी'], [81, 'ik+[iy]*a+si', 'इक्यासी'], [82, 'b[ae]+ya+si', 'बयासी'], [83, 'ti?ra+si', 'तिरासी'], [84, 'chau?ra+si', 'चौरासी'], [85, 'pach+a+si', 'पचासी'],
  [86, 'chh?i?ya+si', 'छियासी'], [87, 'sat+a+si', 'सत्तासी|सतासी'], [88, 'at+h?a+si', 'अट्ठासी|अठासी'], [89, 'na[vw]a+si', 'नवासी'], [90, 'nab+[ei]+', 'नब्बे'],
  [91, 'ik+[iy]*a+n[vw]e+', 'इक्यानवे|इक्यानबे'], [92, 'ba+n[vw]e+', 'बानवे|बानबे'], [93, 'ti?ra+n[vw]e+', 'तिरानवे|तिरानबे'], [94, 'chau?ra+n[vw]e+', 'चौरानवे|चौरानबे'],
  [95, 'pan?cha+n[vw]e+', 'पंचानवे|पचानवे|पंचानबे'], [96, 'chh?i?ya+n[vw]e+', 'छियानवे|छियानबे'], [97, 'sat+a+n[vw]e+', 'सत्तानवे|सत्तानबे'], [98, 'at+h?a+n[vw]e+', 'अट्ठानवे|अट्ठानबे|अठानवे'],
  [99, 'nin+[iy]*a+n[vw]e+', 'निन्यानवे|निन्यानबे'],
];
const HINDI_VALUE = HINDI.map(([n, latin, devanagari]) => [n, new RegExp(`^(?:${latin}|${devanagari.normalize('NFC')})$`, 'iu')] as const);
const ENGLISH: Readonly<Record<string, number>> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
/** The digits of a number word: "battis" is 32, "thirty" before " two" is 32. Null: not in the lists. */
function digitsOf(word: string, after: string): string | null {
  const w = word.toLowerCase().normalize('NFC');
  if (Object.hasOwn(ENGLISH, w)) {
    const n = ENGLISH[w]!;
    const unit = n >= 20 ? /^[\s-]+(one|two|three|four|five|six|seven|eight|nine)(?![\p{L}])/iu.exec(after)?.[1]?.toLowerCase() : undefined;
    return String(n + (unit === undefined ? 0 : unit === 'one' ? 1 : ENGLISH[unit]!));
  }
  const hit = HINDI_VALUE.find(([, re]) => re.test(w));
  return hit === undefined ? null : String(hit[0]);
}

/** Number words that are nothing else: not "one", "ek", "do" ("do you"), "saath" ("with") or "दो" ("give"). */
const WORD = new RegExp(String.raw`(?<![\p{L}\p{M}])(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twen|thir|for|fif|six|seven|eigh|nine)t(?:y|ies)|hundred|teen|cha+r|pa+nch|chhe|chh?ah|saat|aath|nau|das|dhai|dedh|saa?dhe|sava|paune|तीन|चार|पाँच|पांच|छह|छः|छे|सात|आठ|नौ|दस|ढाई|डेढ़|डेढ़|साढ़े|साढ़े|${HINDI.map((h) => (h[0] === 60 ? h[2] : `${h[1]}|${h[2]}`)).join('|')})(?![\p{L}\p{M}])`, 'giu');
const NUM = String.raw`(?:\d+(?:[.,:]\d+)*|[\p{L}\p{M}]+)`;
/** "1 PM", "1 se 10 baje", "24/7". */
const CLOCK = new RegExp(String.raw`^\s*(?:(?:-|–|to|se|से)\s*${NUM}\s*)?(?:a\.?m\b|p\.?m\b|baje|o'?clock|बजे)|^\s*[/x]\s*7\b`, 'iu');
/** "24 days", "8-16 weeks". Not "45 mahine ka", which is an amount a month. */
const SPELL = new RegExp(String.raw`^[\s-]*(?:(?:-|–|to|se|or|ya|से|या)\s*${NUM}[\s-]*)?(?:(?:days?|din|weeks?|haft[ae]|hours?|ghant\w*|minutes?|mins?)\b|(?:months?|mahin\w+|years?|saal)\b(?!\s+(?:ka|ki|ke|mein|me)\b)|दिन|हफ़्त|हफ़्त|हफ्त|सप्ताह|घंट|मिनट|(?:महीन\S*|साल|वर्ष)(?!\s+(?:का|की|के|में)))`, 'iu');
/** "2 grades", "two parts": how many there are. */
const HOW_MANY = /^\s+(?:pay\s+|different\s+|main\s+)?(?:grades?|slabs?|levels?|bands?|types?|parts?|components?|ग्रेड|स्लैब|लेवल)(?![\p{L}\p{M}])/iu;
const YEAR = /^(?:19[5-9]\d|20[0-4]\d)$/;
const YEAR_BEFORE = /\b(?:in|since|year|from|saal|san|started|founded)\s+$|(?:साल|सन)\s+$/iu;
const YEAR_AFTER = /^\s*(?:mein|me|se|में|से)(?![\p{L}\p{M}]|\s+\d)/iu;

/** "The training is paid", "all 24 days are paid": as "paid leave" (S74). It frees a length of time only. */
const PAID_TIME = /\b((?:days?|leaves?|holidays?|vacations?|weeks?|training|time\s+off|chh?utti\w*)(?:\s+[\p{L}]+){0,2}?\s+)paid\b/giu;
/** "24 paid leaves". */
const PAID_LEAVE = /^\s+paid\s+(?:days?|leaves?|holidays?|vacations?|weeks?|chh?utti\w*)\b/iu;
/** "Ok", "I see": no message to count when we look back for the question about pay. */
const FILLER = /^[\s.!?।]*(?:(?:ok(?:ay|k)?|i\s+see|hmm+|hm|got\s+it|thanks?|thank\s+you|sure|yes|haan?|achh?a|theek\s+hai|thik\s+hai|right|cool|great|nice|ठीक\s+है|अच्छा|हाँ|हां)[\s,.!?।]*)+$/iu;

const about = (s: string): boolean => PAY.test(s) || GRADE.test(s) || LETTERED.test(s);
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** `n` stands in `source` as a number of its own: the 6 of "6.5" is not one. */
const states = (source: string, n: string): boolean => new RegExp(`(?<![\\p{L}\\p{M}\\d]|\\d[.,:])${esc(n)}(?![\\p{L}\\p{M}\\d]|[.,:]\\d)`, 'iu').test(source);

export interface PayNumberTexts {
  /** The job and the notes, sentence by sentence. */
  lines: readonly string[];
  approved: string;
  pages: readonly string[];
  /** The candidate's messages, oldest first. */
  candidate: readonly string[];
  sentences: (text: string) => string[];
  /** A sentence without the clauses that only say "I do not know". */
  asserted: (sentence: string) => string;
}

/** Built once for a turn. True: the text has a number that must not go. */
export function payNumberCheck(t: PayNumberTexts): (text: string) => boolean {
  // The last three messages that say something: "What is the salary?", then "ok", then "and B?".
  const asked = t.candidate.filter((m, i) => i === t.candidate.length - 1 || !FILLER.test(m)).slice(-3).some((m) => about(m) || ASKS_PAY.test(m));
  const tables = t.pages.filter((p) => p.includes('|') && (TABLE_HEAD.test(p) || PAY.test(p))).join('\n');
  // The bots check the whole reply first and then its sentences: "A gets 4.5." stays held without "We have grades."
  let spoke = false;
  return (text) => {
    const all = t.sentences(text);
    spoke ||= all.some((s) => about(t.asserted(s)));
    return all.some((s) => {
      const pay = about(t.asserted(s));
      const paidTime = pay && !about(t.asserted(s).replace(PAID_TIME, '$1'));
      for (const re of [TOKEN, WORD]) {
        for (const m of s.matchAll(re)) {
          const n = m[0];
          const before = s.slice(0, m.index);
          const after = s.slice(m.index + n.length);
          // "B2B" is a word.
          if (/\p{L}$/u.test(before) && /^\p{L}/u.test(after)) continue;
          if (!asked && !spoke && !states(tables, re === TOKEN ? n : digitsOf(n, after) ?? n)) continue;
          if (states(t.approved, n) || CLOCK.test(after) || HOW_MANY.test(after) || PAID_LEAVE.test(after)) continue;
          // In a sentence about pay the job must state it about pay too: its "6 months" is no 6 of grade B.
          if (t.lines.some((l) => states(l, n) && (!pay || about(l)))) continue;
          if (paidTime && SPELL.test(after)) continue;
          if (!pay && (SPELL.test(after) || COUNT_OF_PEOPLE.test(after) || (YEAR.test(n) && (YEAR_BEFORE.test(before) || YEAR_AFTER.test(after))))) continue;
          return true;
        }
      }
      return false;
    });
  };
}
