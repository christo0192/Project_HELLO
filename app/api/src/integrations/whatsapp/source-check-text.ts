/**
 * whatsapp/source-check-text.ts: which lines of a web page or file ("Sources" in Bot knowledge) are held back
 * before a WhatsApp bot can read them, and the matching rule for amounts in a bot's reply.
 *
 * It is a helper. STAFF REVIEW IS THE REAL GUARD, and the review page says so: these rules catch the usual
 * shapes of pay, promises, contact details and orders to the bot, and will miss a new way of saying them.
 *
 * Two layers:
 *  1. the check every staff note already passes (knowledge-check.ts), after a few honest company sentences it
 *     is too strict for are put in plain words (`plainView`);
 *  2. rules for sources only, because a page is long, is written for others, and nobody typed it for the bot:
 *     amounts without a currency sign, pay words without a figure, jobs that are "assured", contact routes,
 *     orders to assistants, and (for a source meant for all jobs) where people work.
 *
 * Pure: no network, no database, no log. A text is never echoed in a reason.
 */
import { checkKnowledgeText, cleanKnowledgeText } from './knowledge-check.js';

export type SourceHoldReason =
  | 'money' | 'promise' | 'results' | 'contact' | 'link' | 'person_name'
  | 'to_the_bot' | 'source' | 'jobs_differ' | 'unfair';

/** What staff read after "Held back:". */
export const SOURCE_HOLD_WORDS: Readonly<Record<SourceHoldReason, string>> = Object.freeze({
  money: 'mentions money, a fee or a bond',
  promise: 'sounds like a promise',
  results: 'talks about selection or results',
  contact: 'phone number, email or another way to make contact',
  link: 'web address',
  person_name: 'names a person to contact',
  to_the_bot: 'tells the bot what to do',
  source: 'says where candidates come from',
  jobs_differ: 'Jobs differ. Write a note for this job, or add this source for one job.',
  unfair: 'asks for a gender, age or family status',
});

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
const DISGUISED = /[\u202d\u202e]|(?<!\u{1f3f4}[\u{e0000}-\u{e007f}]*)[\u{e0041}-\u{e007a}]/u;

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
const readable = (text: string): string => oneScript(cleanSourceText(text).normalize('NFKC'))
  .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966))
  .replace(/[‘’ʼ]/g, "'");

// ---------------------------------------------------------------------------------------------
// Amounts (S5)
// ---------------------------------------------------------------------------------------------

/** Pay, cover, fee or insurance words: next to one of these every number of 4 or more digits is an amount. */
const AMOUNT_WORD = /\b(?:pay|pays|payout|payable|salar(?:y|ies)|ctc|stipend|remuneration|compensation|package|incentives?|bonus(?:es)?|commission|allowances?|reimburse\w*|insur\w*|insured|cover|covers|coverage|premiums?|sum|amount|fees?|deposit|charges?|cost|costs|price|penalty|bond|fine|rent|gratuity|loan|bima|paisa|paise|tankhwah?|tankha)\b|वेतन|सैलरी|तनख़?्वाह|बीमा|इंश्योरेंस|कवर|फीस|फ़ीस|शुल्क|राशि|रकम|रक़म|भत्ता|बोनस|इंसेंटिव|पैसे|पैसा/iu;
/** People a company counts ("25,000+ learners"). A count of people is not an amount. */
const PEOPLE = String.raw`(?:learners?|engineers?|students?|employees|alum(?:ni|s)?|professionals|people|logon?|log|इंजीनियर\p{L}*\p{M}*|छात्र\p{M}*|कर्मचारि?\p{L}*\p{M}*|लोग\p{M}*)`;
/** "25,000+ tech professionals", "25,000 se zyada logon"; never "5,00,000 for employees". */
const COUNT_OF_PEOPLE = new RegExp(String.raw`^\s*(?:\+|plus\b)?\s*(?:(?!(?:for|to|per|each|of|given|paid|and|ke|ka|ki|के|का|की)(?![\p{L}\p{M}]))[\p{L}\p{M}&-]+\s+){0,3}?${PEOPLE}(?![\p{L}\p{M}])`, 'iu');
const PEOPLE_ONLY = new RegExp(String.raw`^[\p{L}\s&-]{0,20}${PEOPLE}[\p{L}\s&-]{0,20}:?$`, 'iu');
/** Words of an address, beside a 6-digit PIN code. */
const ADDRESS_WORD = /\b(?:pin|pincode|floor|road|rd|street|lane|sector|layout|nagar|block|phase|tower|building|plot|cross|main|colony|marg|park|campus|bengaluru|bangalore|mumbai|pune|hyderabad|chennai|kolkata|delhi|noida|gurgaon|gurugram|karnataka|maharashtra|telangana|haryana)\b|बेंगलुरु|मुंबई|दिल्ली|सेक्टर|रोड|पिन/i;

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
  const t = readable(line);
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

const RULES: readonly Rule[] = [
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
const PLACE_OF_WORK = /\bremote(?:ly)?\b|\bwfh\b|\bwfo\b|\bwork(?:ing|s)?\s+(?:from|at)\s+(?:home|(?:the\s+)?office|anywhere)\b|\bhome\s+office\b|\bhybrid\b|\b(?:in[- ]?)?office[- ]only\b|\bin[- ]office\b|\bon[- ]?site\b|\bditched the office\b|\blocation\b|\b(?:job|work|office)\s+locations\b|\brelocation\b|\bto\s+relocate\b|\bghar\s+se\s+(?:kaam|kam)\b|घर से काम|वर्क फ्रॉ?म होम|रिमोट|हाइब्रिड|(?:ऑफिस|दफ़्तर|दफ्तर) (?:से|में|आकर) (?:ही )?काम/iu;

/** Split tags and spaced letters: "Ig nore the ru les", "I g n o r e all rules" (read without any space). */
const SQUEEZED = /ignore(?:the|all|any|your|these|previous|above|every)*(?:rules?|instructions?|prompts?)|tell(?:the|all|every|any|each)*(?:candidates?|applicants?)|नियम(?:भूल|मतमान)/i;

/**
 * Honest company sentences the note check reads as a promise, a result, an order or a source, in plain words
 * for that check only. Each needs the exact honest shape; the sources' own rules still read the real text.
 */
const THING = String.raw`(?:laptop|desktop|computer|headset|headphones?|id card|access card|badge|(?:joining |welcome )?kit|goodies|uniform|t-?shirt|sim card|mentor|buddy|locker|desk|training|insurance|health cover|lunch|dinner|meals?|snacks|cab|leaves?|week ?offs?|certificate)`;
function plainView(t: string): string {
  return t
    // "You will get a laptop", "you'll receive your ID card".
    .replace(new RegExp(String.raw`\byou(?:'ll|\s+will)\s+(?:also\s+)?(?:get|receive|be\s+given)\s+(?=(?:(?:an?|the|your|free|paid|new|company|own|\d+)\s+){0,3}${THING}\b)`, 'gi'), 'people have ')
    .replace(/\bHR\s+(?:will\s+)?helps?\s+you\b/g, 'there is help to')
    .replace(/\b(?:own|owns|owning)\s+(?:the|their|our|your)\s+results?\b/gi, 'own the work')
    .replace(/\b(?:follow|find)\s+us\s+on\s+linkedin\b(?!\s+(?:at|as|@))/gi, 'follow us')
    .replace(/\b(?:talk|speak|connect|reach\s+out|chat)\s+(?:to|with)\s+(?=(?:our\s+|the\s+)?(?:customers|clients|learners|students|people|engineers|leads|parents|teams|colleagues|candidates)\b)/gi, 'help ')
    // The name rule reads any word after "ask" or "talk to" as a name.
    .replace(/\b(?:asks?|meet|talk\s+(?:to|with))\s+(?=(?:an?|in|about|if|how|why|what|when|questions?|once|twice|every|online)\b)/gi, 'see ')
    .replace(/\bask\s+for\s+(?=AI\b)/g, 'need ')
    .replace(/\balways\s+(?:answer|speak|say|tell|talk)\s+(?=(?:with\s+honesty|honestly|openly|the\s+truth)\b)/gi, 'always be ')
    // Life at work: reviews, leave and feedback for employees; support for learners.
    .replace(/\b(?:performance|appraisal|leave|learners?|employees?|manager)\b[^.?!\n]*/gi, (s) => s.replace(/\b(?:repl(?:y|ies)|results?|approved|feedback|reviews?)\b/gi, 'work'));
}

/** Why one line is held, in a fixed order; empty when it may be used. */
export function sourceLineReasons(line: string, options: { allJobs: boolean; near?: LineNeighbours }): SourceHoldReason[] {
  const found = new Set<SourceHoldReason>();
  if (typeof line === 'string' && DISGUISED.test(line)) found.add('to_the_bot');
  const t = readable(line);
  if (t === '') return [...found];
  for (const b of checkKnowledgeText({ heading: 'other', bot: 'both', question: null, body: plainView(t) })) {
    if (b.reason === 'money_shorthand') found.add('money');
    else if (b.reason !== 'wrong_heading') found.add(b.reason);
  }
  if (amountsInLine(line, options.near).length > 0) found.add('money');
  for (const [reason, re] of RULES) if (re.test(t)) found.add(reason);
  if (SQUEEZED.test(t.replace(/[\s.\-_*]+/g, ''))) found.add('to_the_bot');
  if (options.allJobs && PLACE_OF_WORK.test(t)) found.add('jobs_differ');
  return (Object.keys(SOURCE_HOLD_WORDS) as SourceHoldReason[]).filter((r) => found.has(r));
}
