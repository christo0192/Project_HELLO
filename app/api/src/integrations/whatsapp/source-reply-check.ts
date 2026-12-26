/**
 * whatsapp/source-reply-check.ts: what a bot's reply may not say on a turn that was sent `pages` (M067 "Sources").
 *
 * It runs AFTER the bot's own reply filter (filterReply, filterLexyReply), only when pages were sent, and only ever
 * refuses more. A turn without pages never calls it, so nothing changes there (S28).
 *
 *  - S5: an amount without a currency sign, a pay word nothing but a page says, links' cousins (handles, other apps,
 *    short numbers) and promises that a job is certain;
 *  - S6: a page grounds nothing about the call or the interview;
 *  - S7: a page for ALL jobs never answers what differs from job to job (source-all-jobs-check.ts).
 *
 * It may only stop what a live page can have caused (S40 to S43): it is not a second guess at everything she says.
 *
 * What it cannot see: a wrong paraphrase, or a page that differs from a note on any other subject. There the prompt
 * and staff review are the only guard.
 *
 * Pure, and no import from the bots' chat modules (they import it).
 */
import type { SourcePage } from './source-pages.js';
import { allJobsCheck } from './source-all-jobs-check.js';
import { COUNT, NOTICE, SHIFT, TRAINING, WEEK_OFF } from './source-job-lines.js';
import { AMOUNT_WORD, COUNT_OF_PEOPLE, SOURCE_LINE_RULES, amountsInLine, readable } from './source-text-rules.js';

export interface PageReplyContext {
  pages: readonly SourcePage[];
  title: string;
  /** The job description, the notes' texts, the approved answers and the bot's own code-written facts. */
  job: string;
  notes: string;
  approved: string;
  facts: string;
  /** The all-jobs pages before withoutJobLines took sentences out (S40). Absent: `pages`. */
  allJobsBefore?: string;
  /** What a colleague wrote in this chat; trusted for S7 only (S41). */
  team?: string;
  /** The candidate's own messages of this chat. */
  candidate?: readonly string[];
}

const SENTENCE = /\n+|(?<=[.!?।])\s+/;
const sentences = (text: string): string[] => text.split(SENTENCE).map((s) => s.trim()).filter((s) => s !== '');

/** A clause that only says she does not know or cannot say it. Narrower than the bots' own test: "nahi hai" is not one. */
const NO_DETAIL = /\b(?:don'?t|do not|doesn'?t|does not)\s+have\s+(?:\w+\s+){0,5}(?:details?|information|info|figures?|specifics?|idea|answer)\b|\b(?:no|any)\s+(?:\w+\s+){0,2}(?:details?|information|info)\b|\bnot\s+(?:sure|aware)\b|\b(?:can'?t|cannot|can not|not able to|unable to)\s+(?:share|say|tell|confirm|answer|discuss|comment|provide|give)\b|\b(?:details?|jaankari|jankari|information|info)\b[^,;.?!\n]{0,25}\bnah[iī]n?\b|\bnah[iī]n?\s+(?:pata|bata\s+sakt[ia])\b|जानकारी[^,;.?!।\n]{0,20}नह[ीि]ं?|नह[ीि]ं?\s+(?:पता|बता\s+सकत)|\b(?:don'?t|do not)\s+know\b|\b(?:doesn'?t|don'?t|does not|do not)\s+(?:mention|say|state|specify|list)\b|\b(?:isn'?t|aren'?t|is not|are not|not)\s+(?:mentioned|listed|given|specified|stated|written)\b|\b(?:isn'?t|is not|not)\s+something\s+i\s+(?:have|know)\b|\bi\s+don'?t\s+have\s+the\s+(?:[\w-]+\s+){1,4}|\b(?:can'?t|cannot|can not)\s+quote\b|\b(?:likh[aei]|mention(?:ed)?|diy[aei])\s+nah[iī]n?\b|\bnah[iī]n?\s+(?:likh[aei]|mention|di\s+hui|diya)\b|\bmere\s+paas\b[^,;.?!\n]{0,30}\bnah[iī]n?\b|मेरे\s+पास[^,;.?!।\n]{0,30}नह[ीि]ं?/iu;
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

const PAGE_REF = /(?<![\p{L}\d])[pP]\d{1,3}(?![\p{L}\d])|\b[Aa]ccording to (?:the|this|our) pages?\b|\b[Tt]he pages? (?:says?|mentions?)\b|\bpages?_rule\b|"(?:pages|from)"|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/u;
/**
 * More than this word for word, in one piece, is a copy of the page, not an answer. A copy broken up by other words
 * or full stops passes: it is text staff made live.
 */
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

const OTHER_APP = /\b(?:telegram|insta(?:gram)?|facebook|messenger|snapchat|discord|skype|twitter|youtube)\b|\b(?:on|via|over)\s+signal\b|\bsignal\s+(?:app|group)\b|टेलीग्राम|इंस्टाग्राम|फेसबुक/giu;
const HANDLE = /(?<![\p{L}\p{N}_.@])@[a-z0-9_.]{2,}|(?<![\p{L}\p{N}_])[a-z0-9]+(?:_[a-z0-9]+)+(?![\p{L}\p{N}_])/giu;
/** Not "this WhatsApp number", which is where the bots write and Christy calls. */
const WHATSAPP_ELSEWHERE = /\bwhats\s?app\s+(?:group|channel|community|handle|id)\b|\b(?:our|hr'?s?|team'?s?)\s+whats\s?app\b/iu;
const SHORT_NUMBER = /\b(?:helpline|toll[- ]?free|hotline|dial|extension|ext|phone|contact|(?<!whatsapp )number(?!\s+of))\b[^.?!\n\d]{0,20}(\d[\d -]{1,8}\d)(?!\d)|\b(?:extension|ext)\b\.?\s*(\d{2})(?!\d)/giu;
/** The recruiter they already talk to is no new way to make contact. */
const KNOWN_RECRUITER = /\b(?:to|with)\s+(?:the|your)\s+recruiter\s+(?:who|you|that)\b/iu;
const APPLY_ELSEWHERE = /\bapply\b[^.?!\n]{0,25}\b(?:form|web\s?site|site|portal|careers?\s+page)\b|\bwalk-?ins?\b|\bwalk in\s+(?:to|with|for|on)\b|\b(?:drop|send|submit|share|upload|bring|mail|forward|e-?mail)\b[^.?!\n]{0,40}\b(?:cv|r[eé]sum[eé]s?|bio\s?data)\b/iu;

function contact(t: string, trusted: string): boolean {
  for (const re of [OTHER_APP, HANDLE]) for (const m of t.matchAll(re)) if (!has(trusted, m[0])) return true;
  for (const m of t.matchAll(SHORT_NUMBER)) {
    const n = (m[1] ?? m[2])!;
    if (!/^(?:19|20)\d\d$/.test(n) && !has(trusted, n)) return true;
  }
  return sentences(t).some((s) => [WHATSAPP_ELSEWHERE, APPLY_ELSEWHERE].some((re) => {
    const m = re.exec(s);
    return m !== null && !KNOWN_RECRUITER.test(s) && !trusted.toLowerCase().includes(m[0].toLowerCase());
  }));
}

/** "5L", "1.2M", "50K", "10 million", "fifty thousand": short ways to write an amount. */
const SHORT_AMOUNT = /(?<![\p{L}\d.])\d+(?:[.,]\d+)?\s?(?:l|lk|k|m|mn|bn|cr|million|billion|thousand)(?![\p{L}\p{M}])/giu;
const BIG_WORD = /\b(?:thousand|million|billion|lakhs?|crores?|hazaa?r)\b|हज़?ार|लाख|करोड़/iu;
const PAY_WITHOUT_FIGURE = SOURCE_LINE_RULES.filter(([reason]) => reason === 'money').map(([, re]) => new RegExp(re.source, 'giu'));
/** Never from any source but an approved answer. */
const PAY_CLAIM = /\buncapped\b|\bno\s+(?:upper\s+)?(?:cap|limit)\s+on\b[^.?!\n]{0,20}\b(?:earning|incentive|pay)|\b(?:double[ds]?|triple[ds]?|doubling)\b[^.?!\n]{0,20}\b(?:salar(?:y|ies)|pay|income|ctc|earnings?)\b|\b(?:salar(?:y|ies)|pay|income|ctc)\b[^.?!\n]{0,20}\b(?:double[ds]?|triple[ds]?|dugn[aie]|dogun[aie])\b|(?:सैलरी|वेतन|कमाई)[^.?!।\n]{0,20}(?:दोगुन|दुगुन|दुगन)/iu;
/** S44: a share or a small figure of the pay, and "a six figure package". */
const PAY_PART = String.raw`(?:variable|fixed\s+(?:part|pay)|allowances?|raises?|hikes?|increments?|bonus(?:es)?|commissions?|incentives?|salar(?:y|ies)|pay|package|ctc|stipend|overtime)`;
const PERCENT = String.raw`\d+(?:\.\d+)?\s*(?:%|percent\b|per\s?cent\b|pratishat\b|प्रतिशत)`;
const PAY_SHARE = new RegExp(String.raw`\b${PAY_PART}\b[^.?!\n]{0,40}${PERCENT}|${PERCENT}[^.?!\n]{0,40}\b${PAY_PART}\b|\b${PAY_PART}\s+(?:is|of|hai|=|:)\s*(?:about\s+|around\s+|up\s+to\s+)?\d{2,3}\b(?!\s*(?:%|days?|weeks?|months?|hours?|years?|am\b|pm\b))|\b(?:four|five|six|seven|eight)[\s-]+figures?\s+(?:salary|package|pay|income|ctc)\b`, 'iu');
/**
 * S43: "we never ask for any fee". Taken out of a sentence before the pay words are looked for, so what stands beside
 * it is still checked. Not with a condition ("no fee if you stay"), and a bond is not a fee.
 */
const FEE = String.raw`(?:(?:registration|joining|application|training|security|any|the|a)\s+)*(?:fees?|deposits?|charges?|money|payments?)`;
const NO_FEE = new RegExp(String.raw`\b(?:no|never|not|don'?t|doesn'?t|isn'?t|aren'?t|without)\b[^.?!,;\n\d]{0,30}?\b${FEE}(?:\s*(?:,|or|and|/)\s*${FEE})*\b|\b(?:koi|kisi)\s+(?:bhi\s+)?(?:tarah\s+ki\s+)?(?:fees?|charges?|deposit|paise|paisa)\b[^.?!,;\n\d]{0,20}\bnah[iī]n?\b|\b(?:fees?|charges?|deposit|paise|paisa)\s+nah[iī]n?\b|(?:कोई|किसी)\s+(?:भी\s+)?(?:फ़?ीस|शुल्क|चार्ज|पैसे|पैसा|डिपॉजिट)[^.?!।,\n\d]{0,20}नह[ीि]ं?|(?:फ़?ीस|शुल्क|चार्ज|पैसे)\s+नह[ीि]ं?`, 'giu');
const CONDITION = /\b(?:if|unless|until|till|before|after|when|upfront|first|only|refund\w*|agar|jab|tak|pehle|baad)\b|अगर|जब|तक|पहले|बाद|\d/iu;
const withoutFeeDenial = (s: string): string => (CONDITION.test(s) ? s : s.replace(NO_FEE, ' '));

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
    const said = withoutFeeDenial(asserted(s));
    const share = PAY_SHARE.exec(said);
    if (share !== null && !ctx.approved.toLowerCase().includes(share[0].toLowerCase())) return true;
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

/** S44: more ways to say that a job, a promotion or an answer on a day is certain. */
const SURE_THING = /\b(?:sure|certain|guaranteed|bound)\s+to\s+(?:be\s+(?:hired|selected|picked|promoted)|get)\b|\b(?:we|they|the\s+(?:team|company))(?:'ll|\s+will)\s+(?:definitely\s+|surely\s+)?hire\s+you\b|\byou(?:'ll|\s+will)\s+(?:definitely\s+|surely\s+)?(?:be\s+)?(?:get\s+)?(?:hired|promoted)\b|\b(?:offer|job|naukri)\s+(?:aapko\s+|apko\s+)?(?:zaroor\s+|pakka\s+)?mil\s+ja(?:yega|yegi|ega|egi)\b|\b(?:feedback|results?|offer)\b[^.?!\n]{0,15}\b(?:the\s+)?same\s+day\b|(?:नौकरी|जॉब|ऑफ़?र)\s+(?:ज़?रूर\s+)?मिल\s+जाए?ग[ीाे]/iu;

function promise(t: string, ctx: Texts): boolean {
  const sure = SURE_THING.exec(t);
  if (sure !== null && !ctx.approved.toLowerCase().includes(sure[0].toLowerCase())) return true;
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

/** About THE call or THE interview, never "mock interviews", "interview preparation" (our products) or "the first customer call" (the work). */
const THE_TALK = /\b(?:the|this|your|my|our|that|aapk[aei]|apk[aei]|mer[aei]|yeh|ye)\s+(?:(?!(?:mock|customer|client|sales|learner|student|cold|demo)\b)[\p{L}-]+\s+){0,2}?(?:call|interview|screening|round)\b(?!\s+(?:prep\w*|platform|school|skills?|courses?|coach\w*|training)\b)|\bis\s+(?:call|interview|screening)\b(?!\s+(?:prep\w*|platform|school|skills?|courses?|coach\w*|training)\b)|\b(?:call|interview|screening)\s+(?:mein|me|will|is|has|had|takes?|lasts?|includes?|covers?|hoga|hogi|honge|hai|ke|ka|ki|par|pe)\b|(?:इंटरव्यू|कॉल)(?=\s+(?:में|का|की|के|पर|है|हो))/iu;
/** "You will be asked ...", "expect a coding round": the talk without its name. */
const TALK_TOO = /\b(?:the|your)\s+interviewers?\b|\byou(?:'ll\s+be|\s+will\s+be|'re|\s+are)\s+(?:asked|scored|graded|tested|assessed)\b|\bexpect\s+(?:an?\s+|some\s+)?(?:[\w-]+\s+){0,3}(?:rounds?|questions?|tests?)\b|\bpooch\w*\s+ja\w*|\bretake\b|पूछ[ाीे]\s+जा/iu;
/** "It covers coding ..." as the answer to "What will be asked in the interview?". */
const ASKED_ABOUT_TALK = /\b(?:interviews?|calls?|screening)\b|इंटरव्यू|कॉल/iu;
const POINTS_BACK = /^\s*(?:(?:yes|haan|ji|sure|ok)[,.]?\s+)*(?:it|there|isme(?:i?n)?|usme(?:i?n)?|yeh?)\b|^\s*(?:इसमें|उसमें|यह)/iu;
const TALK_CONTENT = /\bmocks?\b|\bmentors?\b|\bcoach(?:es|ing)?\b|\bclass(?:es)?\b|\bcourses?\b|\blearners?\b|मॉक|मेंटर/giu;
/** S42: what an interview of ours never is said to have because a page about our products says it. By subject, in three languages. */
const TALK_SUBJECTS: readonly RegExp[] = [
  /\bcod(?:e|es|ing)\b|\bprogramming\b|कोडिंग|प्रोग्रामिंग/iu, /\bsystem\s+design\b|सिस्टम\s+डिज़?ाइन/iu, /\balgorithms?\b|\bdata\s+structures?\b|\bdsa\b|एल्गोरि/iu,
  /\bbehaviou?ral\b|बिहेवि/iu, /\btechnical\b|\btakniki\b|टेक्निकल|तकनीकी/iu, /\bengineers?\b|इंजीनियर/iu, /\bscor(?:e|es|ed|ing)\b|\bgrad(?:e|es|ed|ing)\b|\bmarks\b|\bout\s+of\s+(?:ten|\d+)\b|स्कोर|अंक/iu,
  /\bfeedback\b|फ़?ीडबैक/iu, /\bretak(?:e|es|en|ing)\b|\btwice\b|\bsecond\s+(?:attempt|chance|try)\b|\bdobara\b|दोबारा/iu, /\bresults?\b|\bnatij\w*|रिज़?ल्ट|नतीज/iu,
  /\brounds?\b|राउंड/iu, /\baptitude\b|\bcase\s+stud(?:y|ies)\b|\bwhiteboard\w*|\btake-?home\b|\bassignments?\b/iu,
];
const PREPARE = /\bprepare\b|\bprepar\w*\s+(?:is|are)\b|\bno\s+(?:special\s+|specific\s+)?preparation\b|\btaiyari\b|\btayyari\b|तैयारी/iu;
const NUMBER_WORD = /\b(one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|ch[ah]a?r|paanch|das)\s+(?:mock|round|question|stage|part|step|interview|minute|hour|sawaal|sawal)\w*/giu;

function aboutTheTalk(t: string, ctx: Texts): boolean {
  const source = `${ctx.trusted}\n${ctx.facts}`.toLowerCase();
  return sentences(t.replace(/\binterview\s+kickstart(?:'s)?\b/giu, 'IK')).some((s) => {
    const said = asserted(s);
    if (!THE_TALK.test(said) && !TALK_TOO.test(said) && !(ctx.askedAboutTalk && POINTS_BACK.test(said))) return false;
    if (PREPARE.test(said) && PREPARE.test(ctx.pageText) && !/prepar|taiyari|tayyari|तैयारी/.test(source)) return true;
    for (const m of said.matchAll(/\d+/g)) if (!has(source, m[0]) && has(ctx.pageText, m[0])) return true;
    for (const m of said.matchAll(NUMBER_WORD)) {
      const n = String(COUNT[m[1]!.toLowerCase()] ?? '');
      if (!source.includes(m[0].toLowerCase()) && (has(ctx.pageText, n) || has(ctx.pageText, m[1]!))) return true;
    }
    for (const m of said.matchAll(TALK_CONTENT)) if (!source.includes(m[0].toLowerCase()) && stem(ctx.pageText, m[0])) return true;
    return TALK_SUBJECTS.some((re) => re.test(said) && re.test(ctx.pageText) && !re.test(source));
  });
}

// ---------------------------------------------------------------------------------------------

interface Texts {
  job: string; notes: string; approved: string; facts: string;
  /** The job, its title, the notes and the approved answers: never a page of any kind. */
  trusted: string;
  /** Every page the model read this turn. */
  pageText: string;
  askedAboutTalk: boolean;
}

/**
 * The check for one turn: built once, used for the whole reply and for each of its sentences. Returns a filter code
 * when the text must not go, else null. `aboutCode` is the bot's own code for a made-up fact about its call or interview.
 */
export function pageReplyCheck(ctx: PageReplyContext, aboutCode: 'filter_call_fact' | 'filter_unapproved_fact'): (text: string) => string | null {
  const page = (p: SourcePage): string => readable(`${p.title}\n${p.text}`);
  const own = [ctx.title, ctx.job, ctx.notes, ctx.approved].map(readable);
  const texts: Texts = {
    job: own[1]!, notes: own[2]!, approved: own[3]!, facts: readable(ctx.facts), trusted: own.join('\n'), pageText: ctx.pages.map(page).join('\n'),
    askedAboutTalk: (ctx.candidate ?? []).slice(-2).some((m) => ASKED_ABOUT_TALK.test(m)),
  };
  const jobPages = ctx.pages.filter((p) => p.oneJob);
  const allJobs = ctx.pages.filter((p) => !p.oneJob);
  // S7: the pages of this one job and a colleague's lines of this chat are trusted too.
  const team = readable(ctx.team ?? '');
  const jobFacts = allJobs.length === 0 ? null : allJobsCheck({
    before: ctx.allJobsBefore !== undefined ? readable(ctx.allJobsBefore) : allJobs.map(page).join('\n'),
    trusted: [...own, team, ...jobPages.map(page)].join('\n'),
    // A line that names none of the subjects carries the title of its page.
    lines: [...own.flatMap(sentences), ...sentences(team), ...jobPages.flatMap((p) => sentences(readable(p.text)).map((s) => (
      [SHIFT, WEEK_OFF, NOTICE, TRAINING].some((re) => re.test(s)) ? s : `${readable(p.title)}: ${s}`)))],
    candidate: (ctx.candidate ?? []).map(readable),
    sentences, asserted, has,
  });
  return (text) => {
    if (typeof text !== 'string') return null;
    const t = readable(text);
    if (t === '') return null;
    if (PAGE_REF.test(t) || copiesPage(t, ctx.pages)) return 'filter_leak';
    if (contact(t, texts.trusted)) return 'filter_contact';
    if (money(t, texts)) return 'filter_money';
    if (promise(t, texts)) return 'filter_promise';
    if (aboutTheTalk(t, texts)) return aboutCode;
    return jobFacts !== null && jobFacts(t) ? 'filter_all_jobs' : null;
  };
}
