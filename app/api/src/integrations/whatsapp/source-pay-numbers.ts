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
const ASKS_PAY = /\bmoney\b|\bfigures?\b|\bhow\s+much\b[^.?!\n]{0,30}\b(?:i|we|you|they|one|it)\b[^.?!\n]{0,20}\b(?:get|make|offer|give|receive)\b|\bwhat\s+(?:will|would|do|can|could)\s+i\s+(?:make|get)\b|\bkitn[aei]\s+(?:(?:tak|sa|per|har|month|mahin\w+|saal|year|ka|mein|me|aap|tum|log|hi|bhi|mujhe|hume)\s+){0,3}(?:mil|de\b|den|deti?\b|dete\b|doge|dogi|kama)|\b(?:milega|milegi|milenge|milta|milti|doge|denge|dete)\s+kitn[aei]\b|कितन[ाेी]\s+(?:[\p{L}\p{M}]+\s+){0,3}?(?:मिल|दे|दो|कमा)|मिल\S*\s+कितन/iu;
/** The head of a table that holds pay figures. */
const TABLE_HEAD = /\b(?:grades?|slabs?|bands?|levels?|annual(?:ly)?|yearly|monthly|figures?|on[- ]target|in\s+thousands|in\s+lakhs?)\b/iu;

const TOKEN = /\d+(?:[.,:]\d+)*/gu;
/** Number words that are nothing else: not "one", "ek", "do" ("do you"), "saath" ("with") or "दो" ("give"). */
const WORD = /(?<![\p{L}\p{M}])(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|teen|cha+r|pa+nch|chhe|chh?ah|saat|aath|nau|das|dhai|dedh|saa?dhe|sava|paune|bees|tees|pachas|तीन|चार|पाँच|पांच|छह|छः|छे|सात|आठ|नौ|दस|ढाई|डेढ़|डेढ़|साढ़े|साढ़े|बीस|तीस|चालीस|पचास)(?![\p{L}\p{M}])/giu;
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
  // The last three messages: "What is the salary?", then "and B?".
  const asked = t.candidate.slice(-3).some((m) => about(m) || ASKS_PAY.test(m));
  const tables = t.pages.filter((p) => p.includes('|') && (TABLE_HEAD.test(p) || PAY.test(p))).join('\n');
  // The bots check the whole reply first and then its sentences: "A gets 4.5." stays held without "We have grades."
  let spoke = false;
  return (text) => {
    const all = t.sentences(text);
    spoke ||= all.some((s) => about(t.asserted(s)));
    return all.some((s) => {
      const pay = about(t.asserted(s));
      for (const re of [TOKEN, WORD]) {
        for (const m of s.matchAll(re)) {
          const n = m[0];
          const before = s.slice(0, m.index);
          const after = s.slice(m.index + n.length);
          // "B2B" is a word.
          if (/\p{L}$/u.test(before) && /^\p{L}/u.test(after)) continue;
          if (!asked && !spoke && !(re === TOKEN && states(tables, n))) continue;
          if (states(t.approved, n) || CLOCK.test(after) || HOW_MANY.test(after)) continue;
          // In a sentence about pay the job must state it about pay too: its "6 months" is no 6 of grade B.
          if (t.lines.some((l) => states(l, n) && (!pay || about(l)))) continue;
          if (!pay && (SPELL.test(after) || COUNT_OF_PEOPLE.test(after) || (YEAR.test(n) && (YEAR_BEFORE.test(before) || YEAR_AFTER.test(after))))) continue;
          return true;
        }
      }
      return false;
    });
  };
}
