/**
 * whatsapp/source-all-jobs-check.ts: a page for ALL jobs never answers what differs from job to job (M067, S7):
 * where people work, the shift, weekly offs, the notice period and how long training is.
 *
 * It may only stop what a live page can have caused (S40, S41), so
 *  - a subject is checked only when an all-jobs page, as staff made it live, speaks of that subject, or when the job, a
 *    note or an approved answer states the place or the shift (S46: what it states cannot be contradicted);
 *  - what the job, a note, an approved answer, a page of this one job or a colleague in this chat says is known, and
 *    so is what follows from it ("Monday to Friday" = five days, Saturday and Sunday off; "6 PM to 3 AM" = a night shift);
 *  - a sentence about the call, the interview or a slot, about the candidate's own notice period or hours, or one that
 *    only says she does not know, is no answer about the job. This is decided clause by clause (S48).
 *
 * It works by words, so it misses other wordings. Whether a page may be live at all is decided when it is read, where
 * staff see it. Pure.
 */
import { COUNT, MODES, N, NOTICE, SHIFT, TRAINING, WEEK_OFF, lengths, saysLearningTime } from './source-job-lines.js';

type Value = string | number;

// ---------------------------------------------------------------------------------------------
// Place
// ---------------------------------------------------------------------------------------------

const [REMOTE, OFFICE] = MODES as [RegExp, RegExp, RegExp];
const JOB_PLACE = /\boffice\b|\b(?:role|job|position|you|aap|team)\b[^.?!\n]{0,25}\b(?:based|located|posted|placed)\b|\b(?:job|work|office)?\s*location\b|ऑफिस|दफ़?्तर|लोकेशन/iu;
const CITY = /\b(?:bengaluru|bangalore|mumbai|pune|hyderabad|chennai|kolkata|delhi|noida|gurgaon|gurugram|jaipur|ahmedabad|kochi|indore|goa|santa\s+clara|wilmington|delaware|california)\b|बेंगलुरु|बैंगलोर|मुंबई|पुणे|हैदराबाद|चेन्नई|कोलकाता|दिल्ली|नोएडा|गुड़गांव|गुरुग्राम/giu;
const NOT_A_PLACE = /^(?:Interview|Kickstart|IK|Christy|Lexy|HIKU|English|Hindi|Hinglish|WhatsApp|Google|Meet|HR|IST|AM|PM|I|Yes|No|The|Our|We|It|You)$/;
/** "in our Bengaluru office": people work in an office. Not "there is no office". */
const AN_OFFICE = /\boffice\b|ऑफिस|दफ़?्तर/iu;
const NO_OFFICE = /\b(?:no|without|never|not)\b[^.?!\n]{0,20}\boffice\b|\boffice\b[^.?!\n]{0,12}\bnah[iī]n?\b|(?:ऑफिस|दफ़?्तर)[^.?!।\n]{0,12}नह[ीि]ं?/iu;

/** Where a stretch of words ends for a "not" (S49): it excuses only the mode it stands beside. */
const EDGE = /[,;:.!?()]|\b(?:and|but|or|aur|lekin|magar|because|kyunki|so)\b|और|लेकिन|क्योंकि/iu;
const NOT_BEFORE = /\b(?:not|no|never|without|(?:is|are|do|does|did|wo|ca|would|need|have)n'?t|cannot)\b[^\n]{0,40}$/iu;
const NOT_AFTER = /^[^\n]{0,25}?(?:\b(?:not|isn'?t|aren'?t|never|nah[iī]n?)\b|नह[ीि]ं?)/iu;
const COMMUTE = /\bcommut\w+/iu;
const EVERY_MODE = MODES.map((re) => new RegExp(re.source, 'giu'));
/** The modes a text says, and those it says are not so. An office nobody has to come to is remote work. */
function modesSaid(text: string): { yes: Set<RegExp>; no: Set<RegExp> } {
  const s = text.replace(/^\s*(?:no|nah[iī]n?|नह[ीि]ं?)\s*[,.]\s*/iu, '');
  const yes = new Set<RegExp>();
  const no = new Set<RegExp>();
  for (const [i, mode] of MODES.entries()) {
    for (const m of s.matchAll(EVERY_MODE[i]!)) {
      const before = s.slice(0, m.index).split(EDGE).at(-1)!;
      const after = s.slice(m.index + m[0].length).split(EDGE)[0]!;
      const negated = NOT_BEFORE.test(before) || NOT_AFTER.test(after);
      const said = COMMUTE.test(m[0]) ? OFFICE : mode;
      if (!negated) yes.add(said);
      else { no.add(said); if (said === OFFICE) yes.add(REMOTE); }
    }
  }
  return { yes, no };
}

// ---------------------------------------------------------------------------------------------
// Shift
// ---------------------------------------------------------------------------------------------

const SHIFT_VALUES: ReadonlyArray<readonly [string, RegExp]> = [
  ['night', /\bnights?\b|\braat\b|रात|नाइट/iu], ['rotating', /\brotat\w*/iu], ['flexible', /\bflexi\w*|\bup\s+to\s+you\b|\byour\s+own\b(?!\s+(?:home|city))|\bin\s+your\s+hands\b|\baapk[ei]\s+hisaab\b|फ्लेक्सिबल|लचील/iu], ['fixed', /\bfixed\b/iu],
  ['day', /\bday\s+shift\b/iu], ['morning', /\bmornings?\b|\bsubah\b|सुबह/iu], ['evening', /\bevenings?\b|\bsha?am\b|शाम/iu],
  ['us', /\bus\b[^.?!\n]{0,12}\b(?:shift|hours?|timings?|time)\b/iu], ['uk', /\buk\b[^.?!\n]{0,12}\b(?:shift|hours?|timings?|time)\b/iu],
];
const HOURS = /\b(\d{1,2})\s*(?:-\s*)?(?:hours?|hrs?|ghante|घंटे)/giu;
const DAY_PART = String.raw`(?:subah|dopahar|dopeher|sha?am|raat|सुबह|दोपहर|शाम|रात)`;
const HALF = String.raw`(?:a\.?m\b\.?|p\.?m\b\.?|baje|बजे)`;
/** "6 PM to 3 AM", "11 - 8 PM", "dopahar 2 baje se raat 11 baje". One of the two ends names am, pm or "baje". */
const RANGE = new RegExp(String.raw`(?<![\d:.])(?:(${DAY_PART})\s+)?(\d{1,2})(?:[:.]([0-5]\d))?\s*(${HALF})?\s*(?:-|–|—|to|till|until|and|se|से)\s*(?:(${DAY_PART})\s+)?(\d{1,2})(?:[:.]([0-5]\d))?\s*(${HALF})?(?![\d:])`, 'giu');
/** "raat 11 baje", "7 in the evening": the part of the day only says which half a clock time is in. */
const PART_OF_A_TIME = new RegExp(String.raw`${DAY_PART}\s+(?:ke\s+|के\s+)?(?=\d)|(?<=\d\s?${HALF}?)\s*(?:in the|at)\s+(?:morning|evening|night)\b`, 'giu');
const NOT_A_NIGHT = /\b(?:not|no|isn'?t|never)\s+(?:a\s+|an\s+|any\s+)?(?:night|evening|rotat\w*)\s+(?:shifts?|jobs?|duty)\b|\b(?:night|raat)\s+(?:ki\s+|ka\s+)?(?:shift|duty|job)\s+nah[iī]n?\b|नाइट\s+शिफ़?्ट\s+नह[ीि]ं?/giu;

function hourOf(hour: number, half: string | undefined, part: string | undefined): number | null {
  if (hour > 23) return null;
  if (/^p/i.test(half ?? '')) return hour % 12 + 12;
  if (/^a/i.test(half ?? '')) return hour % 12;
  if (part === undefined || hour > 12) return hour > 12 ? hour : null;
  if (/subah|सुबह/iu.test(part)) return hour % 12;
  if (/raat|रात/iu.test(part)) return hour >= 6 && hour < 12 ? hour + 12 : hour % 12;
  return hour % 12 + 12;
}

/** Working hours as [start, end] in hours of the day; the end is beyond 24 when it is on the next day. */
function ranges(s: string): Array<[number, number] | null> {
  return [...s.matchAll(RANGE)].filter((m) => m[4] !== undefined || m[8] !== undefined || (m[1] !== undefined && m[5] !== undefined)).map((m) => {
    const [h1, h2] = [Number(m[2]), Number(m[6])];
    const end = hourOf(h2, m[8], m[5]);
    let start = hourOf(h1, m[4], m[1]);
    // "9 to 6 PM" starts in the morning, "2 to 11 PM" in the afternoon.
    if (start === null && end !== null && h1 <= 12) start = end >= 12 && h1 % 12 >= end % 12 ? h1 % 12 : h1 % 12 + 12;
    if (start === null || end === null) return null;
    const from = start + Number(m[3] ?? 0) / 60;
    const to = end + Number(m[7] ?? 0) / 60;
    return [from, to <= from ? to + 24 : to];
  });
}

/** What a sentence says itself. Stated clock times make a shift "fixed". */
const shiftSaid = (s: string): Value[] => {
  const words = s.replace(PART_OF_A_TIME, ' ').replace(NOT_A_NIGHT, ' ');
  return [...(ranges(s).length > 0 ? ['fixed'] : []), ...SHIFT_VALUES.flatMap(([name, re]) => (re.test(words) ? [name] : [])), ...[...s.matchAll(HOURS)].map((m) => Number(m[1]))];
};
/** What a trusted line says, and what follows from its clock times. */
const shiftKnown = (s: string): Value[] => [
  ...shiftSaid(s), ...SHIFT_VALUES.flatMap(([name, re]) => (re.test(s) ? [name] : [])),
  ...ranges(s).flatMap((r): Value[] => (r === null ? [] : [
    ...(r[1] > 22 ? ['night', 'evening'] : []), ...(r[0] >= 17 && r[1] > 25 ? ['us'] : []), ...(r[0] < 12 ? ['morning', 'day'] : []), Math.round(r[1] - r[0])]))];

// ---------------------------------------------------------------------------------------------
// Week
// ---------------------------------------------------------------------------------------------

const DAY = /\b(mon|tues|wednes|thurs|fri|satur|sun)days?\b|(सोम|मंगल|बुध|गुरु|शुक्र|शनि|रवि)वार/giu;
const DAY_HI: Readonly<Record<string, string>> = { सोम: 'mon', मंगल: 'tues', बुध: 'wednes', गुरु: 'thurs', शुक्र: 'fri', शनि: 'satur', रवि: 'sun' };
const WEEK = ['mon', 'tues', 'wednes', 'thurs', 'fri', 'satur', 'sun'];
/** "Mon-Fri", "Sat, Sun off": only in a job text or a note, and only with a capital. */
const longDays = (s: string): string => s.replace(/\b(Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun)\b(?!\p{L})/gu, (d) => {
  const full = WEEK.find((x) => x.startsWith(d.toLowerCase().slice(0, 3)))!;
  return `${full}day`;
});
const days = (s: string): string[] => [...s.matchAll(DAY)].map((m) => m[1]?.toLowerCase() ?? DAY_HI[m[2]!]!);
const DAY_COUNT = new RegExp(String.raw`(?<![\p{L}\p{M}\d])(${N})[\s-]+(?:days?|din|दिन)`, 'giu');
const DAY_RANGE = new RegExp(String.raw`(${DAY.source})\s*(?:-|–|to|through|till|se|से)\s*(${DAY.source})`, 'giu');
const OFF = /\b(?:offs?|free|closed|holidays?|chh?utti|band|weekends?)\b|ऑफ|फ़?्री|छुट्टी|अवकाश|बंद/iu;
const WEEK_LINE = /\bworking\b[^.?!\n]{0,20}\bdays?\b|\bdays?\b[^.?!\n]{0,20}\bworking\b/iu;

const NOT_OFF = /\b(?:not|isn'?t|aren'?t|never)\b|(?<!^)\bnah[iī]n?\b|नह[ीि]ं?/iu;

/**
 * What a sentence says about the week: how many days, each day that is worked (`mon`) and each that is off
 * (`off:satur`). With `follows`, also what follows from it: "Monday to Friday" is five days, with the other two off.
 */
function week(sentence: string, follows: boolean): Value[] {
  const s = longDays(sentence);
  const out: Value[] = [...s.matchAll(DAY_COUNT)].map((m) => COUNT[m[1]!.toLowerCase()] ?? Number(m[1]));
  const rest = s.replace(DAY_RANGE, (range) => {
    const [from, to] = [days(range)[0], days(range).at(-1)].map((d) => WEEK.indexOf(d!)) as [number, number];
    const size = (to - from + 7) % 7 + 1;
    // "Saturday-Sunday off": two days named, no week.
    if (size <= 2) return range;
    const all = WEEK.map((_, i) => WEEK[(from + i) % 7]!);
    out.push(...all.slice(0, size));
    if (follows) out.push(size, ...all.slice(size).map((d) => `off:${d}`));
    return ' ';
  });
  const off = OFF.test(rest) !== NOT_OFF.test(rest);
  out.push(...days(rest).map((d) => (off ? `off:${d}` : d)));
  const weekend = follows && off && (/\bweekends?\b/iu.test(rest) || (out.includes('off:satur') && out.includes('off:sun') && days(rest).length === 2));
  // Said of the job, "weekends off" is Saturday and Sunday off.
  if (!follows && off && /\bweekends?\b/iu.test(rest)) out.push('off:satur', 'off:sun');
  if (weekend) out.push(5, ...WEEK.slice(0, 5), 'off:satur', 'off:sun');
  return out;
}

// ---------------------------------------------------------------------------------------------
// Sentences that say nothing about the job
// ---------------------------------------------------------------------------------------------

/** Our own call, the interview, a slot. "Join" alone is no such word: people also join a company (S48). */
const TALK = /\b(?:interviews?|call|calling|bookings?|slots?|google\s+meet|on\s+meet|meet\s+(?:pe|par|link)|link|reschedul\w*)\b|\bbaat\s+kar\w*|इंटरव्यू|कॉल|स्लॉट|बुकिंग|लिंक|बात\s+कर/iu;
/** The calls of the job itself ("you make calls from home"). "Calls" are the work's; ours is one call. */
const WORK_CALLS = /\b(?:sales|cold|customer|client|learner)\s+call\b|\bcall(?:ing)?\s+(?:\w+\s+){0,2}(?:learners|leads|customers|professionals|people|students|clients)\b|\bcall\s+with\s+(?:a\s+|the\s+)?(?:learners?|leads?|customers?|students?|clients?)\b/giu;
/**
 * Taking part in it, without its name: only when that was the question or the clause beside it names it ("it is on
 * Google Meet, so you can join from home"), and not once they work with us.
 */
const TAKE_PART = /\b(?:join|joining|come|coming|aana|aane|(?:take|do|give)\s+(?:it|this)|(?:le|de)\s+(?:sakt\w+|lo|do|dena|lena))\b|जॉइन|आन[ाे]|(?:ले|दे)\s+सकत/iu;
/** Only a call or an interview is attended, or joined on a laptop or by a person on their own ("aap join kar sakte hain"). */
const TAKES_PART = /\battend\b|\bjoin\b[^,;]*\b(?:laptop|phone|mobile|browser)\b|\bjoin\s+kar\s+sakt\w+|जॉइन\s+कर\s+सकत/iu;
const LATER = /\b(?:after|baad|once|if\s+you\s+join|when\s+you\s+join|every|daily|roz|always|all|everybody|everyone)\b|बाद|रोज/iu;
/** "If you are in office now": where the candidate is at this moment. */
const RIGHT_NOW = /\b(?:if|agar)\b[^,;]*\b(?:now|at\s+the\s+moment|abhi)\b|^\s*if\s+you\s+work\b(?!.*\b(?:here|with\s+us)\b)/iu;
/** "Work from home is a fair question", "that would be about the shift": named, nothing said. */
const A_QUESTION = /\bis\s+an?\s+(?:\w+\s+)?question\b|\b(?:is|be)\s+about\s+(?:the|your)\s+\w+\s*$/iu;
/** "about this role", "is role ke liye": the job is only what the call or the message is about. */
const ABOUT = /\b(?:about|for|of|regarding|in)\s+(?:this|the|that|your|our)\s+(?:\w+\s+)?(?:role|job|position|shift|timings?|notice(?:\s+period)?|training|team)\b|\b(?:is|iss|us|aapk[aei])\s+(?:role|job|position|naukri)\s+(?:ke|ki|ka)\b|(?:इस)\s+(?:रोल|जॉब|नौकरी)\s+(?:के|की|का)/giu;
const JOB_SUBJECT = /\b(?:roles?|jobs?|position|naukri|teams?|employees?|everyone|everybody|we\s+work|work(?:ing|s)?\s+(?:from|at|in)|kaam|shifts?|timings?|working\s+hours|notice|training|week(?:ly)?\s*offs?|days?\s+a\s+week|routine)\b|रोल|जॉब|नौकरी|काम|शिफ़?्ट|नोटिस|ट्रेनिंग|छुट्टी/iu;

/**
 * "The hiring team will talk about your notice period", "your question about work from home": the subject is named,
 * nothing is said about it. It ends at a colon, and it does not cover what the words then state (S48).
 */
const PASSED_ON = /\b(?:hiring\s+team|recruiter|colleagues?|hr(?:\s+team)?)\s+(?:can|will|may)\s+(?:also\s+)?(?:talk|tell|answer|discuss|confirm|explain|share|look|check|help)\b([^,;:.?!\n]*)(?=[,;.?!\n]|$)|\bquestions?\s+(?:about|on)\s+([^,;:.?!\n]*)(?=[,;.?!\n]|$)/giu;
const OPEN = /^\s*(?:you\s+)?(?:if|whether|agar|what|which|how|when|where)\b/iu;
const NOTED = /\bis\s+(?:noted|with|for|passed|important|fair)\b/iu;
const STATES = /\bthat\b|\d|\b(?:is|are|was|you|it|has|have|hai|hain)\b|'s\b/iu;
const NAMES_ONLY = /\b(?:questions?|your|aapk[aei]|about)\b/iu;
function withoutPassedOn(s: string): string {
  return s.replace(PASSED_ON, (words: string, tail?: string, asked?: string) => {
    const rest = (tail ?? asked ?? '').replace(/\byou\s+(?=about\b)/iu, '');
    if (OPEN.test(rest) || NOTED.test(rest)) return ' ';
    if (STATES.test(rest)) return words;
    return !NAMES_ONLY.test(words) && (MODES.some((re) => re.test(rest)) || shiftSaid(rest).length > 0) ? words : ' ';
  });
}

// ---------------------------------------------------------------------------------------------
// Clauses
// ---------------------------------------------------------------------------------------------

const BREAK = /(\s*[,;:]\s*|\s+[-–—]\s+|\s+(?:and|aur|but|lekin|although|though|because|kyunki|as|so|और|लेकिन|क्योंकि)\s+)/iu;
const OWN_VERB = /\b(?:is|are|was|were|am|be|has|have|had|do|does|did|will|would|can|could|may|must|should|gets?|happens?|starts?|ends?|means?|goes|comes?|takes?|works|serve|offers?|gives?|i|it|you|we|they|he|she|aap|hum|main|hai|hain|ho|hog[aie]|honge|hot[aie]|sakt[aei]|milt[aei]|mileg[aei]|raheg[aei]|karn[aei]|kart[aei]|karenge|padeg[aei]|padt[aei]|lagt[aei]|chahiye|rah[aei])\b|\w(?:'(?:s|re|ll|ve|m)|n't)\b|है|हैं|हो|आप|हम|मैं|सकत|मिल|कर/iu;
/** "... and what the shift timings are": still what she does not know. */
const STILL_OPEN = /^\s*(?:if|whether|agar|what|which|how|when|where|who|kya|kitn\w*|kab|kahan)\b/iu;

/** The clauses of a sentence. One without a verb or a subject of its own belongs to the one before it (S48). */
function clauses(sentence: string): string[] {
  const parts = sentence.split(BREAK);
  const out: string[] = [];
  let open = '';
  for (let i = 0; i < parts.length; i += 2) {
    const words = parts[i]!;
    const joint = i === 0 ? '' : parts[i - 1]!;
    if (open !== '') open += joint + words;
    else if (out.length > 0 && !OWN_VERB.test(words)) { out[out.length - 1] += joint + words; continue; } else open = words;
    if (OWN_VERB.test(open)) { out.push(open); open = ''; }
  }
  if (open !== '') out.push(open);
  return out;
}

const HERS = /\b(?:your|aapk[aei]|apk[aei]|you|you're|you've|noted)\b|आपक[ाेी]/iu;
/** "Your notice period is something the hiring team looks at", "after your office hours": named, nothing said about it. */
const HER_OWN = /\b(?:your|aapk[aei]|apk[aei])\s+(?:current\s+|own\s+)?(?:notice|office|working|work|shift)\b|आपक[ाेी]\s+(?:नोटिस|शिफ़?्ट)/iu;
const FUTURE = /\b(?:will|would|must|should|hog[aie]|rahega|rahegi|(?:need|have)\s+to)\b|होग[ाेी]/iu;
/** Values the candidate stated about themselves. A question states nothing, and neither does a wish (S48). */
const WISH = /\b(?:want|wants|need|like|love|prefer\w*|looking\s+for|hope|expect\w*|wish|chahiye|chaht[aei]|only\s+do|can\s+only|can\s+do\s+only)\b|चाह/iu;
/** She speaks of the job, not of the candidate. */
const OF_THE_JOB = /\b(?:here|yahan?|idhar|with\s+us|you(?:'ll|\s+will)?\s+get|mil(?:t[aei]|eg[aei]))\b|यहा[ँं]|मिल/iu;
function statedBy(candidate: readonly string[]): Set<Value> {
  const own = candidate.flatMap((m) => m.split(/\n+|(?<=[.!?।])\s+/))
    .filter((s) => !WISH.test(s) && !/\?|^\s*(?:is|are|do|does|will|what|when|how|which|can|kya)\b|\bkya\b|\bkitn[aie]\b|क्या|कितन/iu.test(s));
  return new Set(own.flatMap((s) => [...lengths(s), ...shiftSaid(s), ...days(s)]));
}

// ---------------------------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------------------------

interface Topic {
  said: RegExp;
  /** A trusted line about the subject; wider than `said`. */
  line: (s: string) => boolean;
  values: (s: string) => Value[];
  known: (s: string) => Value[];
}
const SHIFT_TOPIC: Topic = { said: SHIFT, line: (s) => SHIFT.test(s) || ranges(s).length > 0, values: shiftSaid, known: shiftKnown };
const WEEK_TOPIC: Topic = { said: WEEK_OFF, line: (s) => WEEK_OFF.test(s) || WEEK_LINE.test(s) || days(longDays(s)).length > 0, values: (s) => week(s, false), known: (s) => week(s, true) };
const NOTICE_TOPIC: Topic = { said: NOTICE, line: (s) => NOTICE.test(s), values: lengths, known: lengths };
const TRAINING_TOPIC: Topic = { said: TRAINING, line: (s) => TRAINING.test(s), values: lengths, known: lengths };

/** The subject is not in any trusted line, or a value said about it is not. */
function unsourced(said: string, trusted: readonly string[], topic: Topic, onlyWithValue: boolean): boolean {
  if (!topic.said.test(said)) return false;
  const values = topic.values(said);
  if (onlyWithValue && values.length === 0) return false;
  const about = trusted.filter(topic.line);
  if (about.length === 0) return true;
  const known = new Set(about.flatMap(topic.known));
  return values.some((v) => !known.has(v));
}

export interface AllJobsContext {
  /** The all-jobs pages as staff made them live, before withoutJobLines took sentences out. */
  before: string;
  /** Everything else she may use for these subjects, and the same by sentence. */
  trusted: string;
  lines: readonly string[];
  /** The candidate's own messages of this chat. */
  candidate: readonly string[];
  sentences: (text: string) => string[];
  /** The clause only says she does not know or cannot say it. */
  unknown: (clause: string) => boolean;
  /** The candidate's last question is about the call or the interview. */
  askedAboutTalk: boolean;
  /** A name stands in a text as a whole word. */
  has: (source: string, value: string) => boolean;
}

/** Built once per turn; true when a text says something about the job that only an all-jobs page can have told her. */
export function allJobsCheck(ctx: AllJobsContext): (text: string) => boolean {
  const { trusted, lines, before, has } = ctx;
  const spoken = ctx.sentences(before);
  const officeKnown = lines.some((l) => modesSaid(l).yes.has(OFFICE) || (AN_OFFICE.test(l) && !NO_OFFICE.test(l) && !modesSaid(l).yes.has(REMOTE)));
  const modesKnown = new Set([...lines.flatMap((l) => [...modesSaid(l).yes]).filter((re) => re !== OFFICE), ...(officeKnown ? [OFFICE] : [])]);
  const speaks = {
    mode: modesKnown.size > 0 || MODES.some((re) => re.test(before)) || JOB_PLACE.test(before),
    shift: spoken.some(SHIFT_TOPIC.line) || lines.some((l) => SHIFT_TOPIC.line(l) && shiftKnown(l).length > 0),
    week: spoken.some(WEEK_TOPIC.line), notice: spoken.some(NOTICE_TOPIC.line),
    training: spoken.some((s) => TRAINING.test(s) || saysLearningTime(s)),
  };
  const stated = statedBy(ctx.candidate);
  const daysKnown = new Set(lines.flatMap(WEEK_TOPIC.known));

  /** What is left of a sentence to check, clause by clause. */
  const checkable = (sentence: string): { said: string; talk: boolean }[] => {
    const out: { said: string; talk: boolean }[] = [];
    const all = clauses(withoutPassedOn(sentence));
    const named = all.map((c) => TALK.test(c.replace(WORK_CALLS, ' ')) || (TAKES_PART.test(c) && !LATER.test(c)));
    let unknown = false;
    for (const [i, clause] of all.entries()) {
      unknown = (ctx.unknown(clause) && !/\b(?:that|which|jisme)\s+(?:says?|states?|likh\w*)\b/iu.test(clause)) || (unknown && STILL_OPEN.test(clause));
      if (unknown || clause.trim() === '' || RIGHT_NOW.test(clause) || A_QUESTION.test(clause)) continue;
      const part = TAKE_PART.test(clause) && !LATER.test(clause) && (ctx.askedAboutTalk || named[i - 1] === true || named[i + 1] === true);
      if ((named[i] || part) && !JOB_SUBJECT.test(clause.replace(ABOUT, ' '))) continue;
      out.push({ said: clause, talk: named[i]! });
    }
    return out;
  };

  const wrong = ({ said, talk }: { said: string; talk: boolean }): boolean => {
    const values = [...shiftSaid(said), ...days(said), ...lengths(said)];
    // Where people work.
    if (speaks.mode && MODES.some((re) => re.test(said))) {
      const { yes, no } = modesSaid(said);
      if (modesKnown.size === 0 || [...yes].some((re) => !modesKnown.has(re)) || (no.has(REMOTE) && modesKnown.has(REMOTE) && modesKnown.size === 1)) return true;
    }
    if (JOB_PLACE.test(said)) {
      for (const m of said.matchAll(CITY)) if (!has(trusted, m[0]) && has(before, m[0])) return true;
      const words = said.match(/(?<=\S\s+["'(]?)[A-Z][A-Za-z]{2,}/g) ?? [];
      if (words.some((w) => !NOT_A_PLACE.test(w) && !has(trusted, w) && has(before, w))) return true;
    }
    // The candidate's own notice period or hours: nothing said about them, or only what they told her.
    if (values.length === 0 ? HER_OWN.test(said) && !FUTURE.test(said) && !/\b(?:decide|choose|pick|set)\b/i.test(said)
      : HERS.test(said) && !FUTURE.test(said) && !OF_THE_JOB.test(said) && values.every((v) => stated.has(v))) return false;
    if (speaks.shift && unsourced(said, lines, SHIFT_TOPIC, talk)) return true;
    if (speaks.week && unsourced(said, lines, WEEK_TOPIC, talk)) return true;
    if (speaks.week && !WEEK_OFF.test(said) && /\b(?:off|holiday|chh?utti|working|work|kaam)\b|छुट्टी|अवकाश/iu.test(said) && week(said, false).some((v) => typeof v === 'string' && !daysKnown.has(v))) return true;
    if (speaks.notice && unsourced(said, lines, NOTICE_TOPIC, talk)) return true;
    if (!speaks.training) return false;
    if (saysLearningTime(said) && !lines.some((l) => TRAINING.test(l) || saysLearningTime(l))) return true;
    return unsourced(said, lines, TRAINING_TOPIC, true);
  };

  return (text) => ctx.sentences(text).some((s) => {
    if (/\?\s*$/.test(s)) return false;
    const left = checkable(s);
    // Each clause alone, and what is left together: "the shift is" and "from 7 PM" may stand in two clauses.
    return left.some(wrong) || (left.length > 1 && wrong({ said: left.map((c) => c.said).join(', '), talk: left.some((c) => c.talk) }));
  });
}
