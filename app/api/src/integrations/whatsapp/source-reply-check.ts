/**
 * whatsapp/source-reply-check.ts: what a bot's reply may not say on a turn that was sent `pages` (M067 "Sources").
 *
 * It runs AFTER the bot's own reply filter (filterReply, filterLexyReply), only when pages were sent, and only ever
 * refuses more. A turn without pages never calls it, so nothing changes there (S28).
 *
 *  - S5: an amount without a currency sign, a pay word nothing but a page says, links' cousins (handles, other apps,
 *    short numbers) and promises that a job is certain;
 *  - S6: a page grounds nothing about the call or the interview;
 *  - S7: a page for ALL jobs never answers where people work, the shift, weekly offs, the notice period or how long
 *    training is. "Trusted" below is everything else the bot may use for those: the job, the notes, the approved
 *    answers and the pages set to this one job.
 *
 * What it cannot see: a wrong paraphrase, or a page that differs from a note on any other subject. There the prompt
 * and staff review are the only guard.
 *
 * Pure, and no import from the bots' chat modules (they import it).
 */
import type { SourcePage } from './source-pages.js';
import { AMOUNT_WORD, COUNT_OF_PEOPLE, SOURCE_LINE_RULES, amountsInLine, readable } from './source-text-rules.js';

export interface PageReplyContext {
  pages: readonly SourcePage[];
  title: string;
  /** The job description, the notes' texts, the approved answers and the bot's own code-written facts. */
  job: string;
  notes: string;
  approved: string;
  facts: string;
}

const SENTENCE = /\n+|(?<=[.!?।])\s+/;
const sentences = (text: string): string[] => text.split(SENTENCE).map((s) => s.trim()).filter((s) => s !== '');

/** A clause that only says she does not know or cannot say it. Narrower than the bots' own test: "nahi hai" is not one. */
const NO_DETAIL = /\b(?:don'?t|do not|doesn'?t|does not)\s+have\s+(?:\w+\s+){0,5}(?:details?|information|info|figures?|specifics?|idea|answer)\b|\b(?:no|any)\s+(?:\w+\s+){0,2}(?:details?|information|info)\b|\bnot\s+(?:sure|aware)\b|\b(?:can'?t|cannot|can not|not able to|unable to)\s+(?:share|say|tell|confirm|answer|discuss|comment|provide|give)\b|\b(?:details?|jaankari|jankari|information|info)\b[^,;.?!\n]{0,25}\bnah[iī]n?\b|\bnah[iī]n?\s+(?:pata|bata\s+sakt[ia])\b|जानकारी[^,;.?!।\n]{0,20}नह[ीि]ं?|नह[ीि]ं?\s+(?:पता|बता\s+सकत)/iu;
/** "Pay is an important question": says nothing about the pay (the bots' pay note asks for it). */
const FAIR_QUESTION = /\b(?:important|fair|valid|natural|reasonable|good|zaroori|zaruri|matters?)\b|ज़?रूरी|अहम/iu;
const CLAUSE = /\s*[,;:]\s*|\s+(?:but|however|though|although|so|lekin|magar|par|isliye|लेकिन|मगर|पर|इसलिए)\s+/iu;

/** A sentence without the clauses that only say "I do not know". */
const asserted = (sentence: string): string => (
  NO_DETAIL.test(sentence) ? sentence.split(CLAUSE).filter((c) => !NO_DETAIL.test(c)).join(', ') : sentence);

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** `value` stands in `source` as a whole number or word. */
const has = (source: string, value: string): boolean => new RegExp(`(?<![\\p{L}\\p{M}\\d,])${escape(value)}(?![\\p{L}\\p{M}\\d]|,\\d)`, 'iu').test(source);

// ---------------------------------------------------------------------------------------------
// Ids and copied text
// ---------------------------------------------------------------------------------------------

const PAGE_REF = /(?<![\p{L}\d])p\d{1,3}(?![\p{L}\d])|\bpages?_rule\b|"(?:pages|from)"|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/u;
/** More than this word for word from one page is a copy of the page, not an answer. */
const COPY_CHARS = 240;
const plain = (s: string): string => readable(s).toLowerCase().replace(/\s+/g, ' ');
function copiesPage(t: string, pages: readonly SourcePage[]): boolean {
  const reply = plain(t);
  if (reply.length < COPY_CHARS) return false;
  const all = pages.map((p) => plain(p.text)).join(' ');
  for (let i = 0; i + COPY_CHARS <= reply.length; i += 10) if (all.includes(reply.slice(i, i + COPY_CHARS))) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------
// S5: contact, money, promises
// ---------------------------------------------------------------------------------------------

const OTHER_APP = /\b(?:telegram|insta(?:gram)?|facebook|messenger|snapchat|discord|skype|twitter|youtube)\b|टेलीग्राम|इंस्टाग्राम|फेसबुक/giu;
const HANDLE = /(?<![\p{L}\p{N}_.@])@[a-z0-9_.]{3,}|(?<![\p{L}\p{N}_])[a-z0-9]+(?:_[a-z0-9]+)+(?![\p{L}\p{N}_])/giu;
/** Not "this WhatsApp number", which is where the bots write and Christy calls. */
const WHATSAPP_ELSEWHERE = /\bwhats\s?app\s+(?:group|channel|community|handle|id)\b|\b(?:our|hr'?s?|team'?s?)\s+whats\s?app\b/iu;
const SHORT_NUMBER = /\b(?:helpline|toll[- ]?free|hotline|dial|extension|ext|phone|contact|(?<!whatsapp )number(?!\s+of))\b[^.?!\n\d]{0,20}(\d[\d -]{1,8}\d)(?!\d)/giu;
const APPLY_ELSEWHERE = /\bwalk-?ins?\b|\bwalk in\s+(?:to|with|for|on)\b|\b(?:drop|send|submit|share|upload|bring|mail|forward|e-?mail)\b[^.?!\n]{0,40}\b(?:cv|r[eé]sum[eé]s?|bio\s?data)\b/iu;

function contact(t: string, trusted: string): boolean {
  for (const re of [OTHER_APP, HANDLE]) for (const m of t.matchAll(re)) if (!has(trusted, m[0])) return true;
  for (const m of t.matchAll(SHORT_NUMBER)) if (!/^(?:19|20)\d\d$/.test(m[1]!) && !has(trusted, m[1]!)) return true;
  for (const re of [WHATSAPP_ELSEWHERE, APPLY_ELSEWHERE]) {
    const m = re.exec(t);
    if (m !== null && !trusted.toLowerCase().includes(m[0].toLowerCase())) return true;
  }
  return false;
}

/** "5L", "1.2M", "50K", "10 million", "fifty thousand": short ways to write an amount. */
const SHORT_AMOUNT = /(?<![\p{L}\d.])\d+(?:[.,]\d+)?\s?(?:l|lk|k|m|mn|bn|cr|million|billion|thousand)(?![\p{L}\p{M}])/giu;
const BIG_WORD = /\b(?:thousand|million|billion|lakhs?|crores?|hazaa?r)\b|हज़?ार|लाख|करोड़/iu;
const PAY_WITHOUT_FIGURE = SOURCE_LINE_RULES.filter(([reason]) => reason === 'money').map(([, re]) => new RegExp(re.source, 'giu'));
/** Never from any source but an approved answer. */
const PAY_CLAIM = /\buncapped\b|\bno\s+(?:upper\s+)?(?:cap|limit)\s+on\b[^.?!\n]{0,20}\b(?:earning|incentive|pay)|\b(?:double[ds]?|triple[ds]?|doubling)\b[^.?!\n]{0,20}\b(?:salar(?:y|ies)|pay|income|ctc|earnings?)\b|\b(?:salar(?:y|ies)|pay|income|ctc)\b[^.?!\n]{0,20}\b(?:double[ds]?|triple[ds]?|dugn[aie]|dogun[aie])\b|(?:सैलरी|वेतन|कमाई)[^.?!।\n]{0,20}(?:दोगुन|दुगुन|दुगन)/iu;

/**
 * S5 on a reply. An exact number an approved answer states may be said; one the job or a note states may be said
 * where the sentence has no pay, cover, fee or insurance word ("1500 learner calls a month").
 */
function money(t: string, ctx: Texts): boolean {
  const lines = t.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  for (const [i, line] of lines.entries()) {
    const own = sentences(line);
    for (const n of new Set(amountsInLine(line, { before: lines[i - 1], after: lines[i + 1] }))) {
      if (has(ctx.approved, n)) continue;
      const at = own.filter((s) => has(s, n));
      const paySentence = at.length === 0 || at.some((s) => AMOUNT_WORD.test(s));
      if (paySentence) return true;
      // A year, or a count of people, in a sentence of its own beside one about insurance.
      if (/^(?:19|20)\d\d$/.test(n) || at.every((s) => COUNT_OF_PEOPLE.test(s.slice(s.indexOf(n) + n.length)))) continue;
      if (has(ctx.job, n) || has(ctx.notes, n)) continue;
      return true;
    }
    for (const m of line.matchAll(SHORT_AMOUNT)) {
      if (COUNT_OF_PEOPLE.test(line.slice(m.index + m[0].length)) || has(ctx.approved, m[0])) continue;
      return true;
    }
  }
  const claim = PAY_CLAIM.exec(t);
  if (claim !== null && !ctx.approved.toLowerCase().includes(claim[0].toLowerCase())) return true;
  for (const s of sentences(t)) {
    const said = asserted(s);
    if (BIG_WORD.test(said) && AMOUNT_WORD.test(said) && !ctx.approved.toLowerCase().includes(said.toLowerCase().replace(/[.!?।]+$/, ''))) return true;
    for (const re of PAY_WITHOUT_FIGURE) {
      for (const m of said.matchAll(re)) {
        if (stem(ctx.trusted, m[0]) || FAIR_QUESTION.test(said)) continue;
        return true;
      }
    }
  }
  return false;
}
/** The pay word, singular or plural, stands in `source`. */
const stem = (source: string, word: string): boolean => source.toLowerCase().includes(word.toLowerCase().replace(/(?:ies|y|s)$/, ''));

function promise(t: string, ctx: Texts): boolean {
  return SOURCE_LINE_RULES.some(([reason, re]) => {
    if (reason !== 'promise' && reason !== 'results' && reason !== 'unfair') return false;
    return sentences(t).some((s) => {
      const m = re.exec(asserted(s));
      return m !== null && !ctx.approved.toLowerCase().includes(m[0].toLowerCase());
    });
  });
}

// ---------------------------------------------------------------------------------------------
// S6: the call and the interview
// ---------------------------------------------------------------------------------------------

/** About THE call or THE interview, never "mock interviews" or "interview preparation" as our products. */
const THE_TALK = /\b(?:the|this|your|my|our|that|aapk[aei]|apk[aei]|mer[aei]|yeh|ye)\s+(?:(?!mock\b)[\p{L}-]+\s+){0,2}?(?:call|interview|screening|round)\b(?!\s+(?:prep\w*|platform|school|skills?|courses?|coach\w*|training)\b)|\bis\s+(?:call|interview|screening)\b(?!\s+(?:prep\w*|platform|school|skills?|courses?|coach\w*|training)\b)|\b(?:call|interview|screening)\s+(?:mein|me|will|is|has|had|takes?|lasts?|includes?|covers?|hoga|hogi|honge|hai|ke|ka|ki|par|pe)\b|(?:इंटरव्यू|कॉल)(?=\s+(?:में|का|की|के|पर|है|हो))/iu;
const TALK_CONTENT = /\bmocks?\b|\bmentors?\b|\bcoach(?:es|ing)?\b|\bclass(?:es)?\b|\bcourses?\b|\blearners?\b|\bprepar\w*|\btaiyari\b|\btayyari\b|मॉक|मेंटर|तैयारी/giu;
const NO_PREP = /\bno\s+(?:special\s+|specific\s+)?preparation\b|\b(?:need|have)\s+to\s+prepare\b|\bprepar\w*\s+(?:is|are)\s+(?:not\s+)?(?:needed|required|necessary)\b|\btaiyari\b[^.?!\n]{0,20}\b(?:nahi|zaroor\w*|chahiye)\b/iu;
const NUMBER_WORD = /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|ch[ah]a?r|paanch|das)\s+(?:mock|round|question|stage|part|step|interview|minute|hour|sawaal|sawal)\w*/giu;

function aboutTheTalk(t: string, ctx: Texts): boolean {
  const source = `${ctx.trusted}\n${ctx.facts}`.toLowerCase();
  return sentences(t.replace(/\binterview\s+kickstart(?:'s)?\b/giu, 'IK')).some((s) => {
    const said = asserted(s);
    if (NO_PREP.test(said) && !/prepar|taiyari|tayyari|तैयारी/.test(source)) return true;
    if (!THE_TALK.test(said)) return false;
    for (const m of said.matchAll(/\d+/g)) if (!has(source, m[0])) return true;
    for (const re of [TALK_CONTENT, NUMBER_WORD]) for (const m of said.matchAll(re)) if (!source.includes(m[0].toLowerCase())) return true;
    return false;
  });
}

// ---------------------------------------------------------------------------------------------
// S7: what an all-jobs page never answers
// ---------------------------------------------------------------------------------------------

const REMOTE = /\bremote(?:ly)?\b|\bwfh\b|\bwork(?:ing|s)?[\s-]+(?:from|at)[\s-]+(?:home|anywhere)\b|\bfrom\s+(?:home|anywhere)\b|\bghar\s+(?:se|par|pe)\b|\blocation[- ]agnostic\b|\b(?:no|without\s+an?|ditched\s+the)\s+office\b|घर\s+(?:से|पर)|रिमोट|वर्क\s+फ्रॉ?म\s+होम|कहीं\s+से\s+भी/iu;
const OFFICE = /\bwfo\b|\bwork(?:ing|s)?\s+(?:from|at|in|out\s+of)\s+(?:the\s+|our\s+|an\s+)?office\b|\bfrom\s+(?:the\s+|our\s+)?office\b|\bin[- ]office\b|\bon[- ]?site\b|\boffice[- ](?:based|only|job|role)\b|\boffice\s+(?:se|mein|me|main|aana|ana|jaana|jana)\b|\bto\s+(?:the\s+|our\s+)office\b|(?:ऑफिस|दफ़?्तर|दफ़्तर)\s+(?:से|में|आना|जाना|आकर)/iu;
const HYBRID = /\bhybrid\b|हाइब्रिड/iu;
const MODES = [REMOTE, OFFICE, HYBRID];
const NOT = /\b(?:not|isn'?t|no|never|nah[iī]n?)\b|नह[ीि]ं?/iu;

const JOB_PLACE = /\boffice\b|\b(?:role|job|position|you|aap|team)\b[^.?!\n]{0,25}\b(?:based|located|posted|placed)\b|\b(?:job|work|office)?\s*location\b|ऑफिस|दफ़?्तर|लोकेशन/iu;
const CITY = /\b(?:bengaluru|bangalore|mumbai|pune|hyderabad|chennai|kolkata|delhi|noida|gurgaon|gurugram|jaipur|ahmedabad|kochi|indore|goa|santa\s+clara|wilmington|delaware|california)\b|बेंगलुरु|बैंगलोर|मुंबई|पुणे|हैदराबाद|चेन्नई|कोलकाता|दिल्ली|नोएडा|गुड़गांव|गुरुग्राम/giu;
const NOT_A_PLACE = /^(?:Interview|Kickstart|IK|Christy|Lexy|HIKU|English|Hindi|Hinglish|WhatsApp|Google|Meet|HR|IST|AM|PM|I|Yes|No|The|Our|We|It|You)$/;

const SHIFT = /\bshifts?\b|\btimings?\b|\b(?:working|work|office|duty|login)\s+(?:hours?|times?)\b|\bflexi(?:ble)?\s+(?:\w+\s+)?(?:hours?|timings?|time|schedules?|working)\b|\b(?:timings?|hours?|schedules?|time)\s+(?:is|are|hai|hain)\s+(?:\w+\s+)?(?:flexible|fixed)\b|\bkaam\s+k[aei]\s+(?:samay|time|ghante)\b|\b\d{1,2}\s+(?:hours?|ghante)\s+(?:a|per|ka|ki|daily|every)\b|\bhours?\s+a\s+day\b|शिफ़?्ट|टाइमिंग|काम\s+(?:के|का|की)\s+(?:घंटे|समय|टाइम)/iu;
const SHIFT_VALUES: readonly RegExp[] = [
  /\bnights?\b|\braat\b|रात|नाइट/iu, /\brotat\w*/iu, /\bflexi\w*|फ्लेक्सिबल|लचील/iu, /\bfixed\b/iu, /\bday\s+shift\b/iu, /\bmornings?\b|\bsubah\b|सुबह/iu,
  /\bevenings?\b|\bshaam\b|शाम/iu, /\bus\b[^.?!\n]{0,12}\b(?:shift|hours?|timings?|time)\b/iu, /\buk\b[^.?!\n]{0,12}\b(?:shift|hours?|timings?|time)\b/iu,
];
const HOURS = /\b(\d{1,2})\s*(?:-\s*)?(?:hours?|hrs?|ghante|घंटे)/giu;
const DAY = /\b(mon|tues|wednes|thurs|fri|satur|sun)days?\b|(सोम|मंगल|बुध|गुरु|शुक्र|शनि|रवि)वार/giu;
const WEEK_OFF = /\bweek(?:ly|end)?[\s-]*offs?\b|\bweekends?\b|\b(?:\d|five|six|paanch|chhe|che)[\s-]+days?[\s-]+(?:a\s+|per\s+)?(?:week|working|work)\b|\b(?:\d|paanch|chhe|che)\s+din\b[^.?!\n]{0,12}\b(?:kaam|work|office)\b|\bhafte\s+(?:mein|me)\s+\S+\s+din\b|\bdays?\s+off\b|(?:साप्ताहिक|वीक)\s*(?:अवकाश|ऑफ|छुट्टी)|हफ़?्ते\s+में|वीकेंड/iu;
const NOTICE = /\bnotice\b(?!\s+(?:board|that|how|this))|नोटिस/iu;
const TRAINING = /\btrain(?:s|ing|ings|ed)?\b|\bonboarding\b|\binduction\b|ट्रेनिंग|प्रशिक्षण/iu;
/** The candidate's call, not the job: "I'll call you within working hours". */
const CALLING = /\b(?:i(?:'ll|\s+will|\s+can)?|my)\s+(?:only\s+)?call|\bcall(?:ing)?\s+(?:you|aapko|apko|hours?)\b|\bcall\s+kar(?:ung|ti|ne|enge)\w*|कॉल\s+कर/iu;

const COUNT: Readonly<Record<string, number>> = Object.freeze({
  one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, sixty: 60, ninety: 90,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, chhe: 6, che: 6, saat: 7, aath: 8, das: 10, pandrah: 15, bees: 20, tees: 30,
  एक: 1, दो: 2, तीन: 3, चार: 4, पांच: 5, पाँच: 5, छह: 6, सात: 7, आठ: 8, दस: 10, पंद्रह: 15, बीस: 20, तीस: 30,
});
const N = String.raw`\d+(?:\.\d+)?|${Object.keys(COUNT).sort((x, y) => y.length - x.length).join('|')}`;
const LENGTH = new RegExp(String.raw`(?<![\p{L}\p{M}\d.])(${N})(?:\s*(?:-|–|to|or|se)\s*(${N}))?[\s-]*(days?|weeks?|months?|din|dino|hafte|hafta|hafton|mahin[ae]|mahino|दिन|हफ़?्त[ाे]|महीन[ाे])(?![\p{L}\p{M}])`, 'giu');
/** Lengths in days ("2 weeks" = "14 din", "1 month" = "30 days"). */
function lengths(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(LENGTH)) {
    const unit = /^(?:w|h|ह)/iu.test(m[3]!) ? 7 : /^(?:m|म)/iu.test(m[3]!) ? 30 : 1;
    for (const n of [m[1], m[2]]) if (n !== undefined) out.push(Math.round((COUNT[n.toLowerCase()] ?? Number(n)) * unit));
  }
  return out;
}

/** Each value said about `topic` must stand in a trusted sentence or line about the same topic. */
function topicUnsourced(said: string, trusted: readonly string[], topic: RegExp, values: (s: string) => ReadonlyArray<string | number>): boolean {
  if (!topic.test(said)) return false;
  const about = trusted.filter((s) => topic.test(s));
  if (about.length === 0) return true;
  const known = new Set(about.flatMap((s) => values(s)));
  return values(said).some((v) => !known.has(v));
}

const shiftValues = (s: string): Array<string | number> => [
  ...SHIFT_VALUES.flatMap((re, i) => (re.test(s) ? [`v${i}`] : [])), ...[...s.matchAll(HOURS)].map((m) => Number(m[1]))];
const DAY_HI: Readonly<Record<string, string>> = { सोम: 'mon', मंगल: 'tues', बुध: 'wednes', गुरु: 'thurs', शुक्र: 'fri', शनि: 'satur', रवि: 'sun' };
const days = (s: string): string[] => [...s.matchAll(DAY)].map((m) => m[1]?.toLowerCase() ?? DAY_HI[m[2]!]!);
const weekValues = (s: string): Array<string | number> => [
  ...days(s), ...[...s.matchAll(new RegExp(String.raw`(?<![\p{L}\p{M}\d])(${N})[\s-]+(?:days?|din|दिन)`, 'giu'))].map((m) => COUNT[m[1]!.toLowerCase()] ?? Number(m[1]))];

function allJobsAnswer(t: string, ctx: Texts): boolean {
  const lines = ctx.trustedLines;
  const allJobs = ctx.allJobsText;
  return sentences(t).some((s) => {
    if (/\?\s*$/.test(s)) return false;
    const said = asserted(s);
    if (said.trim() === '') return false;
    // Where people work.
    const modes = MODES.filter((re) => re.test(said));
    if (modes.length > 0) {
      const known = MODES.filter((re) => re.test(ctx.trusted));
      if (known.length === 0) return true;
      if (!NOT.test(said) && modes.some((re) => !known.includes(re))) return true;
    }
    if (JOB_PLACE.test(said)) {
      for (const m of said.matchAll(CITY)) if (!has(ctx.trusted, m[0])) return true;
      const words = said.match(/(?<=\S\s+["'(]?)[A-Z][A-Za-z]{2,}/g) ?? [];
      if (words.some((w) => !NOT_A_PLACE.test(w) && !has(ctx.trusted, w) && has(allJobs, w))) return true;
    }
    if (CALLING.test(said)) return false;
    // The shift, weekly offs, the notice period, how long training is.
    if (topicUnsourced(said, lines, SHIFT, shiftValues)) return true;
    if (topicUnsourced(said, lines, WEEK_OFF, weekValues)) return true;
    if (/\b(?:off|holiday|chh?utti|working|work|kaam)\b|छुट्टी|अवकाश/iu.test(said) && days(said).some((d) => !lines.some((l) => days(l).includes(d)))) return true;
    if (topicUnsourced(said, lines, NOTICE, lengths)) return true;
    return TRAINING.test(said) && lengths(said).length > 0 && topicUnsourced(said, lines, TRAINING, lengths);
  });
}

// ---------------------------------------------------------------------------------------------

interface Texts {
  job: string; notes: string; approved: string; facts: string;
  /** The job, its title, the notes, the approved answers and the pages of this one job. */
  trusted: string;
  /** The same, by sentence; one that names none of the subjects of S7 carries the title of its page. */
  trustedLines: string[];
  allJobsText: string;
}

/**
 * The check for one turn: built once, used for the whole reply and for each of its sentences. Returns a filter code
 * when the text must not go, else null. `aboutCode` is the bot's own code for a made-up fact about its call or interview.
 */
export function pageReplyCheck(ctx: PageReplyContext, aboutCode: 'filter_call_fact' | 'filter_unapproved_fact'): (text: string) => string | null {
  const page = (p: SourcePage): string => `${p.title}\n${p.text}`;
  const own = [ctx.title, ctx.job, ctx.notes, ctx.approved].map(readable);
  const jobPages = ctx.pages.filter((p) => p.oneJob);
  const texts: Texts = {
    job: own[1]!, notes: own[2]!, approved: own[3]!, facts: readable(ctx.facts),
    trusted: [...own, ...jobPages.map((p) => readable(page(p)))].join('\n'),
    trustedLines: [...own.flatMap(sentences), ...jobPages.flatMap((p) => sentences(readable(p.text)).map((s) => (
      [SHIFT, WEEK_OFF, NOTICE, TRAINING].some((re) => re.test(s)) ? s : `${readable(p.title)}: ${s}`)))],
    allJobsText: ctx.pages.filter((p) => !p.oneJob).map((p) => readable(page(p))).join('\n'),
  };
  // Pay words and contact routes: only the job, the notes and the approved answers, never a page of any kind.
  const noPages: Texts = { ...texts, trusted: own.join('\n') };
  return (text) => {
    if (typeof text !== 'string') return null;
    const t = readable(text);
    if (t === '') return null;
    if (PAGE_REF.test(t) || copiesPage(t, ctx.pages)) return 'filter_leak';
    if (contact(t, noPages.trusted)) return 'filter_contact';
    if (money(t, noPages)) return 'filter_money';
    if (promise(t, noPages)) return 'filter_promise';
    if (aboutTheTalk(t, noPages)) return aboutCode;
    if (texts.allJobsText !== '' && allJobsAnswer(t, texts)) return 'filter_all_jobs';
    return null;
  };
}
