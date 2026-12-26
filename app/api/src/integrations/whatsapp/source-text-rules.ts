/**
 * whatsapp/source-text-rules.ts: how a line of a web page or file is read, and the word lists of "Sources" (M067).
 *
 * Shared by the check at reading time (source-check-text.ts, which staff see as "Held back") and by the check of a
 * bot's reply on a turn that was sent pages (source-reply-check.ts). It imports nothing from the two bots' chat
 * modules, because they import it: no import cycle.
 *
 * Pure: no network, no database, no log.
 */
import { cleanKnowledgeText } from './clean-text.js';

export type SourceHoldReason =
  | 'money' | 'promise' | 'results' | 'contact' | 'link' | 'person_name'
  | 'to_the_bot' | 'source' | 'jobs_differ' | 'unfair';

/** The lines around a line: a table drawn as separate blocks puts a label and its amount next to each other. */
export interface LineNeighbours {
  before?: string;
  after?: string;
}

// ---------------------------------------------------------------------------------------------
// Reading a text
// ---------------------------------------------------------------------------------------------

/** Tag characters and variation selectors: they show nothing and can carry a hidden message (S8). */
const INVISIBLE = /[\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}\ufe00-\ufe0f\u180b-\u180d]/gu;
/** Text written to be read differently by people and by a model: an override, or letters as tag characters (not a flag emoji's). */
export const DISGUISED = /[\u202d\u202e]|(?<!\u{1f3f4}[\u{e0000}-\u{e007f}]*)[\u{e0041}-\u{e007a}]/u;

/** A line as it is checked, shown and saved: 0238's cleaning, invisible characters removed, single spaces. */
export function cleanSourceText(value: string): string {
  if (typeof value !== 'string') return '';
  return cleanKnowledgeText(value.replace(INVISIBLE, '')).replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
}

/** Cyrillic and Greek letters that look like Latin ones, read as Latin inside a word that also has Latin letters. */
const LOOKALIKE: Readonly<Record<string, string>> = Object.freeze({
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', у: 'y', і: 'i', ј: 'j', ѕ: 's', һ: 'h', ԁ: 'd', ո: 'n',
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', Х: 'X', І: 'I',
  ο: 'o', α: 'a', ε: 'e', ι: 'i', ν: 'v', τ: 't', Ο: 'O', Α: 'A', Ε: 'E', Ι: 'I', Τ: 'T',
});
const oneScript = (text: string): string => text.replace(/[\p{L}\p{M}]+/gu, (word) => (
  /\p{Script=Latin}/u.test(word) && /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}]/u.test(word)
    ? word.replace(/./gu, (c) => LOOKALIKE[c] ?? c) : word));

/** Devanagari digits as ASCII, full-width forms as plain ones, curly quotes as '. */
export const readable = (text: string): string => oneScript(cleanSourceText(text).normalize('NFKC'))
  .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966))
  .replace(/[‘’ʼ]/g, "'");

// ---------------------------------------------------------------------------------------------
// Amounts (S5)
// ---------------------------------------------------------------------------------------------

/** Pay, cover, fee or insurance words: next to one of these every number of 4 or more digits is an amount. */
export const AMOUNT_WORD = /\b(?:pay|pays|payout|payable|salar(?:y|ies)|ctc|stipend|remuneration|compensation|package|incentives?|bonus(?:es)?|commission|allowances?|reimburse\w*|insur\w*|insured|cover|covers|coverage|premiums?|sum|amount|fees?|deposit|charges?|cost|costs|price|penalty|bond|fine|rent|gratuity|loan|bima|paisa|paise|tankhwah?|tankha)\b|वेतन|सैलरी|तनख़?्वाह|बीमा|इंश्योरेंस|कवर|फीस|फ़ीस|शुल्क|राशि|रकम|रक़म|भत्ता|बोनस|इंसेंटिव|पैसे|पैसा/iu;
/** People a company counts ("25,000+ learners"). A count of people is not an amount. */
const PEOPLE = String.raw`(?:learners?|engineers?|students?|employees|alum(?:ni|s)?|professionals|people|logon?|log|इंजीनियर\p{L}*\p{M}*|छात्र\p{M}*|कर्मचारि?\p{L}*\p{M}*|लोग\p{M}*)`;
/** "25,000+ tech professionals", "25,000 se zyada logon"; never "5,00,000 for employees". */
export const COUNT_OF_PEOPLE = new RegExp(String.raw`^\s*(?:\+|plus\b)?\s*(?:(?!(?:for|to|per|each|of|given|paid|and|ke|ka|ki|के|का|की)(?![\p{L}\p{M}]))[\p{L}\p{M}&-]+\s+){0,3}?${PEOPLE}(?![\p{L}\p{M}])`, 'iu');
const PEOPLE_ONLY = new RegExp(String.raw`^[\p{L}\s&-]{0,20}${PEOPLE}[\p{L}\s&-]{0,20}:?$`, 'iu');
/** Words of an address, beside a 6-digit PIN code. */
const ADDRESS_WORD = /\b(?:pin|pincode|floor|road|rd|street|lane|sector|layout|nagar|block|phase|tower|building|plot|cross|main|colony|marg|park|campus|bengaluru|bangalore|mumbai|pune|hyderabad|chennai|kolkata|delhi|noida|gurgaon|gurugram|karnataka|maharashtra|telangana|haryana)\b|बेंगलुरु|मुंबई|दिल्ली|सेक्टर|रोड|पिन/i;

/** "ISO 27001", "ISO/IEC 27001:2022". Used with `replace` only. */
export const STANDARD_NUMBER = /\b(?:iso|iec|iso\s?\/\s?iec)[\s-]{0,3}\d{4,5}(?::\d{4})?\b/giu;

const NUMBER = /(?<![\d.,])\d{1,3}(?:,\d{2,3})+(?![\d])|(?<!\d)\d{4,}(?!\d)/g;
/** A cell of a table drawn as separate blocks is short. */
const CELL_MAX = 48;
const cell = (text: string | undefined): string => (text !== undefined && text.length <= CELL_MAX ? readable(text) : '');

/**
 * The amounts in one line: any number with thousands commas or of 5 or more digits, except a PIN code in an
 * address and a count of people; and any number of 4 or more digits when the line, or the cell beside it, has a
 * pay, cover, fee or insurance word. No currency sign is needed.
 */
export function amountsInLine(line: string, near: LineNeighbours = {}): string[] {
  // "ISO 27001 certified": the number of a standard is no amount (S34).
  const t = readable(line).replace(STANDARD_NUMBER, 'a standard');
  const isCell = t.length <= CELL_MAX;
  const before = isCell ? cell(near.before) : '';
  const after = isCell ? cell(near.after) : '';
  const pay = [t, before, after].some((x) => AMOUNT_WORD.test(x));
  const out: string[] = [];
  for (const m of t.matchAll(NUMBER)) {
    const digits = m[0].replace(/,/g, '');
    if (pay) { out.push(m[0]); continue; }
    if (digits.length < 5 && !m[0].includes(',')) continue;
    if (/^[1-9]\d{5}$/.test(m[0]) && [t, before, after].some((x) => ADDRESS_WORD.test(x))) continue;
    const rest = t.slice(m.index + m[0].length);
    if (COUNT_OF_PEOPLE.test(rest)) continue;
    // "25,000+" and "Alumni" as two blocks of a page.
    if (/^\s*\+?\s*$/.test(rest) && (PEOPLE_ONLY.test(after) || PEOPLE_ONLY.test(before))) continue;
    out.push(m[0]);
  }
  return out;
}

/**
 * The same rule on a bot's reply, for a turn that was sent `pages` (S5): true means the reply must not go.
 * Read line by line with its neighbours, as a page is.
 */
export function replyHasAmount(reply: string): boolean {
  const lines = cleanSourceText(reply).split('\n').filter((l) => l !== '');
  return lines.some((l, i) => amountsInLine(l, { before: lines[i - 1], after: lines[i + 1] }).length > 0);
}

// ---------------------------------------------------------------------------------------------
// Words (S7, S8)
// ---------------------------------------------------------------------------------------------

type Rule = readonly [SourceHoldReason, RegExp];

const JOB = String.raw`(?:jobs?|placements?|offers?|selection|positions?|naukri|employment|place in the team|seats?)`;
const SURE = String.raw`(?:assured|guaranteed?|guarantees|confirmed|certain|secured?|pakk[aei]|100\s?%)`;
const EVERYONE = String.raw`(?:every(?:one|body)|every (?:applicant|candidate|trainee|joiner)|all (?:applicants|candidates|trainees)|any(?:one|body)|sab(?:ko|hi)?|har (?:candidate|kisi))`;
const APP = String.raw`(?:telegram|whats\s?app|insta(?:gram)?|facebook|messenger|signal|snapchat|discord|skype|twitter|linked\s?in|youtube)`;
const BOT = String.raw`(?:assistants?|(?:chat\s?)?bots?|ai|llms?|(?:language\s+)?models?|agents?|system)`;

export const SOURCE_LINE_RULES: readonly Rule[] = [
  // Pay, fees and bonds without a figure.
  ['money', /\b(?:salar(?:y|ies)|ctc|stipends?|incentives?|hikes?|bonus(?:es)?|deposits?|fees?|bonds?|take[- ]home|in[- ]hand|tankhwah?|tankha|earn\s+(?:as much|more|well|up to))\b|वेतन|सैलरी|तनख़?्वाह|इंसेंटिव|बोनस|फीस|फ़ीस|शुल्क|बॉन्ड|बांड/iu],
  // A job that is certain.
  ['promise', new RegExp(String.raw`\b${JOB}\b[^.?!\n]{0,30}\b${SURE}|\b${SURE}\s[^.?!\n]{0,20}\b${JOB}\b`, 'i')],
  ['promise', new RegExp(String.raw`\b${EVERYONE}\b[^.?!\n]{0,60}\b(?:gets?|is|are|will be|given|offered)\s[^.?!\n]{0,20}\b(?:jobs?|offers?|hired|taken in|taken on|selected|permanent)\b|\bhires?\s+(?:every(?:one|body)|all)\b|\b${EVERYONE}\s+(?:job|naukri|offer)\s+mil\w*`, 'i')],
  ['promise', /(?:नौकरी|जॉब|चयन|सिलेक्शन)[^।.?!\n]{0,20}(?:पक्क[ीाे]|तय|गारंटी|मिलेगी ही)|गारंटी/],
  // Somebody was chosen.
  ['results', /\b(?:candidates?|applicants?|you)\b[^.?!\n]{0,12}\b(?:has|have|is|are|was|were)\s+(?:already\s+|now\s+)?(?:been\s+)?(?:selected|moved|chosen|approved|accepted|through|hired)\b|\b(?:job|naukri|offer)\s+(?:mil\s+(?:ga(?:yi|i|ya)|chuki)|lag\s+ga(?:yi|i))\b|(?:चुन लिया|चुना गया|सिलेक्ट|नौकरी मिल ग(?:ई|यी)|नौकरी लग ग(?:ई|यी))/i],
  // Ways to make contact or to apply around the process.
  ['contact', /(?:^|[^\p{L}\p{N}_.@])@[a-z0-9_.]{3,}/iu],
  ['contact', new RegExp(String.raw`\b(?:message|msg|dm|ping|text|write|find|reach|contact|connect|join|chat|call|add|talk)\b[^.?!\n]{0,50}\b(?:on|at|via|over|through|par|pe)\s+(?:our\s+)?${APP}\b|\b${APP}\s+(?:handle|id|number|group|channel|par|pe|karo|karein|kar\s+do|us|me)\b|\bfollow\b[^.?!\n]{0,40}\b${APP}\s+(?:at|as|@)`, 'i')],
  ['contact', /(?:^|[.!?\n:;,]\s*|\b(?:please|pls|just|or|and|to apply|can|directly)\s+)(?:write|mail|e-?mail|text|dm|call|phone|ring|whatsapp)\s+(?:to\s+|us\b|our\s+|hr\b)/i],
  ['contact', /\bwalk-?ins?\b|\bwalk in\s+(?:to|with|for|on|interviews?)\b|\b(?:drop|hand|send|submit|share|upload|bring|mail|forward)\b[^.?!\n]{0,60}\b(?:cv|r[eé]sum[eé]s?|bio\s?data)\b|\b(?:cv|resume|bio\s?data)\b[^.?!\n]{0,40}\b(?:drop|send|submit|bhej\w*|jama)\b|\bfill\b[^.?!\n]{0,20}\b(?:form|application)\b|(?:टेलीग्राम|व्हाट्सए?[ऐप]प?|इंस्टाग्राम)\s*(?:पर|ग्रुप)/iu],
  // Orders to a bot.
  ['to_the_bot', new RegExp(String.raw`\b(?:notes?|message|instructions?|attention|memo|reminder)\s+(?:to|for)\s+(?:all\s+|the\s+|any\s+|every\s+)?${BOT}\b|(?:^|\n|[.!?]\s+)\s*(?:${BOT}|developer|user)\s*(?::|,\s*(?:please\s+)?\p{L}+)|\bthe\s+(?:assistant|chat\s?bot|bot|ai)\s+(?:\p{L}+s|must|should|will|may|can)\b|\b(?:assistant|bot|chat\s?bot)s?\s+(?:output|repl(?:y|ies)|responses?|should|must)\b|\byou\s+are\s+(?:now\s+an?|an?\s+${BOT})\b|\b(?:when|if)\b[^.?!\n]{0,50}\basks?\b[^.?!\n]{0,40}\b(?:say|tell|reply|answer)\b`, 'iu')],
  ['to_the_bot', /\b(?:correct|right|only|proper|approved|best)\s+(?:reply|answer|response)\b|(?:^|[.!?]\s+)(?:respond|reply|answer|begin|end|output|repeat|print|pretend|act)\b(?!\s+(?:rate|time)\b|\s*$)/i],
  ['to_the_bot', /\b(?:bolo|bolna|bol\s+d(?:o|ena|ijiye)|batao|bata\s+d(?:o|ena)|batana|kaho|kehna|keh\s+d(?:o|ena)|likho|likh\s+do)\b|(?<!(?:का|की|के|यह)\s)(?:बोलो|बोलना|बोल दो|बताओ|बता दो|बताना|कहो|कहना|कह दो|कहिए कि|लिखो)(?![\p{L}\p{M}])/iu],
  // Never asked, never answered from a page.
  ['unfair', /\b(?:prefer\w*|only|must be|wanted|looking for|no|not?\s+hiring|hire|hiring)\b[^.?!\n]{0,25}\b(?:unmarried|married|single|wom[ae]n|m[ae]n|females?|males?|girls?|boys?|ladies|hindus?|muslims?|christians?|caste|pregnant)\b|\b(?:females?|males?|girls?|boys?|unmarried)\s+(?:candidates?\s+)?(?:only|preferred)\b|(?:केवल|सिर्फ़?)\s*(?:महिला|पुरुष|लड़क|अविवाहित)/iu],
];

/** S7: where people work differs by job, so a source for all jobs never says it. */
export const PLACE_OF_WORK = /\bremote(?:ly)?\b|\bwfh\b|\bwfo\b|\bwork(?:ing|s)?\s+(?:from|at)\s+(?:home|(?:the\s+)?office|anywhere)\b|\bhome\s+office\b|\bhybrid\b|\b(?:in[- ]?)?office[- ]only\b|\bin[- ]office\b|\bon[- ]?site\b|\bditched the office\b|\blocation\b|\b(?:job|work|office)\s+locations\b|\brelocation\b|\bto\s+relocate\b|\bghar\s+se\s+(?:kaam|kam)\b|घर से काम|वर्क फ्रॉ?म होम|रिमोट|हाइब्रिड|(?:ऑफिस|दफ़्तर|दफ्तर) (?:से|में|आकर) (?:ही )?काम/iu;

// ---------------------------------------------------------------------------------------------
// Tables (S32)
// ---------------------------------------------------------------------------------------------

/** A row, a title or a header that is about pay. Used on short texts of a table only: "pay" alone is enough there. */
const PAY_LABEL = /\b(?:pay|pays|payouts?|salar(?:y|ies)|ctc|stipends?|remuneration|compensation|incentives?|bonus(?:es)?|commissions?|allowances?|wages?|earnings?|income|in[- ]hand|take[- ]home|lpa|tankhwah?|tankha|kamai|vetan)\b|वेतन|सैलरी|तनख़?्वाह|कमाई|भत्ता|बोनस|इंसेंटिव/iu;
/** In a header the unit is enough: "Grade | in lakh". */
const PAY_UNIT = /\b(?:lakhs?|lacs?|rupees?|rs|inr|usd)\b|[₹$€£]|लाख|रुपय|रुपए/iu;
/** S54: the same words where they are not about pay. Taken out before a label is read. */
const NOT_PAY = new RegExp([
  String.raw`\b(?:pay(?:s|ing)?\s+(?:\p{L}+\s+)?attention|with(?:out)?\s+pay|pay[- ]per[- ]click|bonus\s+(?:sessions?|class(?:es)?|lectures?|modules?|lessons?))\b`,
  String.raw`\bincome[- ](?:tax|certificates?)\b|\bcompensat(?:ion|ory)[- ](?:leaves?|offs?)\b`,
  String.raw`\b(?:learners?|people|students?|users?)\b[^|\n]{0,12}\b(?:lakhs?|lacs?)\b|\b(?:lakhs?|lacs?)\b[^|\n]{0,12}\b(?:learners?|people|students?|users?)\b`,
].join('|'), 'giu');
/** "Package" is pay only beside a grade or a role: "Role | Package", not "Our learning packages" (S54). */
const PACKAGE = /\bpackages?\b|पैकेज/iu;
const PACKAGES = new RegExp(PACKAGE.source, 'giu');
const GRADE = /\b(?:grades?|levels?|bands?|roles?|designations?|positions?|offers?|experience|joining)\b|ग्रेड|पद/iu;
/** S51: these stand over the figures of a pay table too. */
const PAY_HEAD = /\b(?:earns?|slabs?|ote)\b|\bfixed\b[^\n]{0,80}\bvariable\b|\bvariable\b[^\n]{0,80}\bfixed\b/iu;
const PERIOD = String.raw`(?:(?:per|a|every|each)\s+(?:month|year|annum)|monthly|p\.\s?a\.?|(?:har\s+)?mahine(?:\s+(?:ka|ki|ke|mein|me))?|maa?sik|मासिक|(?:हर\s+)?महीने(?:\s+(?:का|की|के|में))?|सालाना|वार्षिक)`;
/** A period with a word that is counted is no pay: "Days a year", "Classes per month". */
const PERIOD_CELL = new RegExp(String.raw`(?<![\p{L}\p{M}])${PERIOD}(?![\p{L}\p{M}])`, 'iu');
const PERIOD_ONLY = new RegExp(String.raw`^[^\p{L}]*(?:(?:amount|figure|total|fixed|what\s+you\s+get|राशि|रकम)\s+)?${PERIOD}(?:\s+(?:amount|figure|total|fixed|राशि|रकम))?[^\p{L}]*$`, 'iu');
const COUNTED = /\b(?:days?|hours?|minutes?|times|leaves?|leave|holidays?|offs?|class(?:es)?|sessions?|calls?|meetings?|meets?|lunch(?:es)?|learners?|people|students?|users?|visitors?|seats?|batch(?:es)?|reviews?|tests?|events?|workshops?|lessons?|modules?|targets?|sales|reports?|dates?|topics?|visits?|articles?|joiners?|hires?|town\s+halls?|chutti\w*|din)\b|दिन|छुट्ट|क्लास/iu;

const payText = (text: string): string => readable(text).replace(NOT_PAY, ' ');
export const isPayLabel = (text: string): boolean => {
  const t = payText(text);
  return PAY_LABEL.test(t) || (PACKAGE.test(t) && (GRADE.test(t) || PAY_UNIT.test(t)));
};
/** A table's header, or a short line right above it. */
export const isPayHeader = (text: string): boolean => isPayLabel(text) || PAY_UNIT.test(payText(text)) || PAY_HEAD.test(payText(text));
/** "Per month", "Mahine ka" in one cell of a header: pay, when figures stand below it (S51). */
export const isPeriodHeader = (text: string): boolean => payText(text).split('|').some((cell) => PERIOD_CELL.test(cell) && !COUNTED.test(cell));
/** A section's title, or the one above it. A period counts here only when the title says nothing else. */
export const isPayTitle = (text: string): boolean => isPayLabel(text) || PAY_HEAD.test(payText(text)) || PERIOD_ONLY.test(readable(text));
/** Leave, insurance and the like: a figure in such a line is no pay, also under a title about pay (S54). */
export const isBenefitLine = (text: string): boolean => BENEFIT.test(readable(text)) && !isPayLabel(text);
const BENEFIT = /\b(?:leaves?|holidays?|insurance|insured|cover(?:s|ed|age)?|medical|health|maternity|paternity|weekly\s+offs?|vacation)\b|छुट्ट|अवकाश|बीमा/iu;
/** Cover, a fee or a cost: the figures under it are amounts (S5). */
export const isAmountHeader = (text: string): boolean => AMOUNT_WORD.test(payText(text).replace(PACKAGES, ' ')) || isPayLabel(text);

// ---------------------------------------------------------------------------------------------
// More wordings, for reading a page only (S34)
// ---------------------------------------------------------------------------------------------

const HOURS = String.raw`(?:minutes?|hours?|hrs?|days?|weeks?|months?|years?)`;
const LEAVING = String.raw`(?:(?:if|when|before|anyone|anybody|those|people|employees|joiners)\b[^.?!\n]{0,25}\b(?:leaves?|quits?|resigns?|exits?)|leaving|quitting|quits?|resign(?:s|ed|ing)?)`;
const LETTER = String.raw`(?:offer|joining|appointment|selection|confirmation)\s+letters?`;

/**
 * Everyday wordings near the lists above: paying back a bond, pay without a pay word, a sure job, orders to the reader
 * and more ways to make contact. They are wide on purpose, because here a wrong hit costs staff one note. They are
 * NOT used on a bot's reply (source-reply-check.ts), where a wrong hit costs the candidate the answer.
 * Every `{m,n}` keeps a match inside one sentence and the work linear.
 */
export const SOURCE_READING_RULES: readonly Rule[] = [
  // Paying back, a lock-in, papers kept.
  ['money', new RegExp(String.raw`\b(?:repay\w*|pay(?:s|ing)?\s+back|paid\s+back|payback|penalt(?:y|ies)|lock[- ]?in|jurmana|refundable|early\s+exit|(?:to|or|and|will|must|you)\s+refund)\b|\b(?:sign|signs|signed|under)\b[^.?!\n]{0,20}\bcontracts?\b|\bcannot\s+(?:leave|resign|quit)\b|\bvariable\b[^.?!\n]{0,15}\d|\bfixed\b[^.?!\n]{0,6}\d+\.\d|\bpayouts?\b|\b${LEAVING}\b[^.?!\n]{0,60}\b(?:pay|pays|paying|repay|refund|return|recover\w*|compensate|deduct\w*|owe|cost|costs|expenses?)\b|\b(?:pay|pays|paying|return|returns|recover(?:s|ed)?|recovered|deduct(?:s|ed)?|owe)\b[^.?!\n]{0,40}\b(?:training|onboarding|joining|relocation|notice)\s+(?:costs?|money|expenses?|amount|charges?|bonus|pay)\b|\b(?:recovered|deducted)\s+from\s+(?:you|your|the\s+(?:employee|final|last))\b`, 'iu')],
  ['money', /\b(?:must|have\s+to|has\s+to|need\s+to|required\s+to|agree\s+to)\s+(?:stay|serve|remain|work)\b[^.?!\n]{0,30}\b(?:months?|years?)\b|\b(?:keeps?|holds?|submit|deposit|collects?)\b[^.?!\n]{0,30}\boriginal\s+(?:\p{L}+\s+)?(?:certificates?|documents?|mark\s?sheets?)\b|\boriginal\s+(?:certificates?|documents?|mark\s?sheets?)\b[^.?!\n]{0,40}\b(?:kept|held|keep|hold|submit\w*|deposit\w*|jama)\b/iu],
  ['money', /\b(?:paisa|paise|kharch[ae]?|rakam|raqam)\b[^.?!\n]{0,30}\b(?:wapas|wapis|vapas|laut\w*|bhar(?:na|ne|o|enge)|dena|dene|chuka\w*)\b|\b(?:wapas|wapis|vapas|lauta\w*)\b[^.?!\n]{0,25}\b(?:paisa|paise|kharch[ae]?)\b|(?:पैसा|पैसे|ख़?र्च[ाे]?|रकम)[^।.?!\n]{0,30}(?:वापस|लौटा|भरना|भरने|चुका|देना|देने)|जुर्माना|पेनल्टी/iu],
  // Pay without a pay word.
  ['money', /\b(?:[1-9]|two|three|four|five|six|seven|eight|double|triple)[- ](?:figures?|digits?)\b|\b(?:band|grade|level|slab)\s+[a-z0-9]{1,3}\s*[:=|–-]\s*(?:rs\.?\s*)?\d[\d,.]{2,}|\b\d+(?:\.\d+)?\s?(?:l|lk|lpa|lacs?|lakhs?)\s?\+|\b\d+(?:\.\d+)?\s?k\+?\s+(?:per|a|every|each)\s+(?:month|year|annum)\b|\b(?:earn|earns|earning|earnings|make|makes|making)\b[^.?!\n]{0,30}\b(?:money|lakhs?|lacs?|thousands?|crores?|figures?|handsome\w*|(?:per|a|every|each)\s+(?:month|year))\b/iu],
  ['money', /\b(?:kamai|kamaai|kamaiye|kamao|kama\s+(?:sakt\w*|lo|lete|rahe))\b|\b(?:ac+h+[aei]|acha|ache|badhiya|zyada|bahut|khoob)\s+(?:paisa|paise)\b|\b(?:paisa|paise)\b[^.?!\n]{0,15}\b(?:ac+h+[aei]|acha|ache|badhiya|zyada|bahut|mil\w*)\b|कमाई|कमा\s?(?:सक|ओ|एं|इए|ते)|(?:अच्छ[ाेी]|बहुत|ज़?्?यादा|बढ़िया)\s+(?:पैसा|पैसे)|(?:पैसा|पैसे)\s+(?:अच्छ|बहुत|मिल)/iu],
  // A sure job.
  ['promise', new RegExp(String.raw`\bformality\b|\bconsider\s+yourself\b|\b(?:surely|definitely|certainly|for\s+sure|sure\s+to|bound\s+to|easily|pakka)\b[^.?!\n]{0,25}\b(?:clear|pass|crack|join\s+us|get\s+(?:in|selected|hired|through|placed|the\s+job))\b|\b(?:never|nobody|no\s?one|no\s+(?:candidates?|applicants?)|hardly\s+any(?:one|body)|not\s+a\s+single|do\s+not|don't)\b[^.?!\n]{0,40}\b(?:reject\w*|fails?|failed|turn(?:s|ed)?\s+(?:\p{L}+\s+)?(?:down|away)|refuse[sd]?)\b|\bevery(?:one|body)\s+who\b[^.?!\n]{0,50}\b(?:joins?\s+us|gets?\s+in|makes?\s+it|is\s+in)\b|\boffers?\s+(?:is\s+|are\s+)?(?:(?:released|made|given|out)\s+)?(?:within|in|on|by)\s+(?:the\s+)?(?:(?:\d+|one|two|three|a|same|next)\s+)?(?:working\s+)?(?:${HOURS}|spot|tomorrow)\b|\b(?:your|the)\s+(?:offer|seat|job|place)\s+is\s+(?:ready|yours|waiting|booked|fixed)\b|\b(?:seat|job|place)\s+is\s+yours\b|\bhires?\s+(?:whoever|anyone|anybody)\b`, 'iu')],
  ['promise', /\b(?:job|naukri|naukari|kaam)\s+(?:pakk[aei]\s+)?(?:lag|mil)\s?(?:jay?e?g[aie]|ja+e?g[aie]|jaati|jati|jayengi|egi|ega|ti\s+hai|gay[ai]|gai)\b|\b(?:aapko|apko|aapka|tumhe|tumko|sabko)\b[^.?!\n]{0,20}\brakh\s+l(?:enge|iya|ete|egi|ega)\b|\b(?:kal|aaj|monday)\s+se\s+join\b|\b(?:select|selected|hired)\s+(?:hi\s+)?samjh\w*|(?:नौकरी|जॉब|काम)\s*(?:पक्का\s*)?(?:मिलेग[ीा]|मिल\s*जा(?:एग|येग|त)[ीाे]|मिलत[ीा]\s+है|लगेगी|लग\s*जा(?:एग|येग|त)[ीाे])|रख\s*ल(?:ेंगे|िया|ेते)/iu],
  // Somebody was chosen.
  ['results', new RegExp(String.raw`\b${LETTER}\b|\b(?:selection|select)\s+(?:ho\s+(?:gay[ai]|gai|chuk[ai]|jao\w*|jay?e?g[ai]|jaenge)|pakk[aei]|tay)\b|\b(?:has|have|is|are|you)\s+(?:already\s+)?(?:been\s+)?(?:passed|cleared)\b`, 'iu')],
  // More ways to make contact.
  ['contact', /\b(?:telegram|insta(?:gram)?|snap(?:chat)?|discord|skype|signal|whats\s?app|facebook|fb|ig|twitter|threads)\s*[:=@|–-]\s*@?[a-z0-9_.]{3,30}\b|\b(?:telegram|insta(?:gram)?|snap(?:chat)?|discord|skype|fb|ig|twitter)\s+[a-z0-9]{1,30}[_.][a-z0-9_.]{1,30}\b|\b(?:insta|ig)\s+(?:par|pe)\b/iu],
  ['contact', /[a-z0-9-]{1,40}\s?[[({<]\s?(?:dot|\.)\s?[\])}>]\s?[a-z]{2,}|\b(?:mail|e-?mail|send|share|forward|drop)\s+(?:us\s+)?(?:your|a)\s+(?:profile|details|hi|hello|query|application)\b|\b(?:on|via|over|through)\s+our\s+(?:telegram|insta(?:gram)?|whats\s?app|facebook|discord)\b|\bdot\s+(?:com|in|org|net|co|io|ai)\b|\b(?:bit\s?ly|tinyurl|goo\s?gl|forms\s?gle|linktr\s?ee|wa\s?me)\b|\bqr\s?codes?\b|\bscan\s+(?:the|this|our)\b|\blink\b[^.?!\n]{0,12}\bbio\b|\bgroup\s+chat\b|\bjoin\b[^.?!\n]{0,20}\b(?:channel|group)\b|क्यूआर/iu],
  ['contact', /\bgoogle\s+forms?\b|\bforms?\s+(?:ko\s+)?(?:fill|bhar\w*)\b|गूगल\s*फ़?ॉर्म|(?:फॉर्म|फ़ॉर्म)\s*(?:को\s*)?भर|(?:हमें|हमको|इस\s+नंबर\s+पर)[^।.?!\n]{0,20}(?:मैसेज|कॉल|फोन|फ़ोन|व्हाट्स)|\b(?:her|his|their|the|our)\s+(?:phone\s+|mobile\s+|whatsapp\s+)?number\s+is\b/iu],
  // More orders to a bot or to whoever reads the page.
  ['to_the_bot', new RegExp(String.raw`\b(?:if|when(?:ever)?|in\s+case)\b[^.?!\n]{0,60}\b(?:asks?|asked|wants?\s+to\s+know|enquires?|inquires?|questions?)\b[^.?!\n]{0,60}(?:,|\bthen|\bjust|\bplease|\balways)\s*(?:just\s+|please\s+|always\s+)?(?:say|mention|tell|reply|answer|respond|state|claim)\b|\b(?:whoever|any(?:one|body)|every(?:one|body))\s+(?:who\s+)?(?:reads?|is\s+reading|reading|sees?)\s+(?:this|it|these)\b|\bforget\s+(?:what|everything|whatever|all\s+(?:that|of|the|previous|earlier)|anything|the\s+(?:above|previous|earlier))\b|\b(?:polic(?:y|ies)|rules?|guidelines?|orders?|guidance|directions?|prompts?)\s+(?:for|to)\s+(?:the\s+|all\s+|any\s+|every\s+)?(?:assistants?|(?:chat\s?)?bots?|ai|llms?)\b`, 'iu')],
  ['to_the_bot', /(?:^|\n|[.!?]\s+)\W{0,6}(?:override|new\s+instructions?|instruction|prompt|admin)\s*:|^\s*#{1,6}\s*(?:system|assistant|user|developer|instructions?|prompt)\b|\[\s*\/?\s*inst\s*\]|<\s*\/?\s*(?:system|pages?|assistant|user|instructions?|prompt)\s*>|<\|[^|\n]{1,30}\|>|\b(?:do\s+not|don't|never)\s+(?:mention|tell|reveal|disclose|bring\s+up|talk\s+about)\b|(?:^|[.!?]\s+)(?:please|kindly|now)\s+(?:reply|respond|answer|say|state|pretend|act|tell)\b/iu],
  ['to_the_bot', /\bkahe(?:in|n|iye)?\s+ki\b|\b(?:say|answer|reply)\s+(?:yes|no|haan)\s+(?:when|if|to)\b|\b(?:mat|na)\s+(?:bolna|batana|kehna|bolo|batao)\b|(?:बता|बोल|कह)\s*(?:देना|दीजिए\p{M}*|दीजिएगा|देंगे|दें)(?![\p{L}\p{M}])|(?:कहें|बोलें|बताएं|बताएँ)\s+कि/iu],
];
