/**
 * whatsapp/own-words.ts: a fact of the sources in her own words is no made-up fact. Natural chat only.
 *
 * The reply filters compare numbers letter by letter: "a five-minute walk from the metro" was refused as a made-up
 * length of the CALL, because the note says "five minutes on foot", and the no-detail line went out instead of the
 * right answer. asSourcesSay() gives the filters the reply with such facts taken out; the words that are sent do not
 * change. A fact is taken out only when a source line has the same value for the same thing:
 *
 *   a length of time    same length, and the source line names something the sentence (or the question) names
 *   a count             same number of the same thing: "17K professionals" for "17,000 professionals"
 *   "if shortlisted"    a condition the source itself states is no promise
 *   a later round       the sentence names a step of the hiring process that staff wrote down for this job
 *
 * Never in a sentence about the call or the interview itself (their length stays checked word for word), never beside
 * a word about pay, and a count never on a turn that asks about pay.
 *
 * Pure: no chat module, no model, no network, never logs, never throws.
 */

const NUMBERS: Readonly<Record<string, number>> = Object.freeze({
  half: 0.5, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20,
  thirty: 30, forty: 40, 'forty-five': 45, fifty: 50, sixty: 60, ninety: 90, a: 1, an: 1,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, das: 10, pandrah: 15, bees: 20, tees: 30, chalis: 40, pachas: 50, aadha: 0.5, aadhe: 0.5, dedh: 1.5, dhai: 2.5,
  'एक': 1, 'दो': 2, 'तीन': 3, 'चार': 4, 'पांच': 5, 'पाँच': 5, 'दस': 10, 'पंद्रह': 15, 'बीस': 20, 'तीस': 30, 'चालीस': 40, 'आधा': 0.5, 'आधे': 0.5, 'डेढ़': 1.5, 'ढाई': 2.5,
});
const NUMBER = String.raw`(?:\d+(?:\.\d+)?|${Object.keys(NUMBERS).sort((a, b) => b.length - a.length).join('|')})`;
const MINUTES = String.raw`(?:minutes?|mins?|minat|mint|मिनट)`;
const HOURS = String.raw`(?:hours?|hrs?|ghant[aeo]n?|घंट[ाेों]+)`;
const LENGTH = new RegExp(String.raw`(?<![\p{L}\p{M}\d.,:])(?:(half)\s+an?\s+hour|(${NUMBER})(?:\s*(?:-|–|to|or|se|से)\s*(${NUMBER}))?[\s-]*(?:(${MINUTES})|(${HOURS})))(?![\p{L}\p{M}])`, 'giu');

/**
 * The call, the interview, or somebody who will do something for the candidate (reply, answer, be with them): their
 * lengths are never a fact of the sources about something else, and stay checked word for word.
 */
const THE_TALK = /\b(?:calls?|calling|ring|rings|phone|interviews?|screening|meet|slots?|book\w*|tap|taps|messages?|wait|waiting|conversations?|chat|meetings?|sessions?|discussions?|repl(?:y|ies|ied)|respon\w*|answer\w*|results?|hear|contact\w*|inform\w*|updates?|notif\w*|with\s+you|to\s+you|back|soon|joining|jawab)\b|\b(?:i|we|he|she|they|team|manager|recruiter|hr|office|colleague|some(?:one|body))\b[^.?!]{0,30}(?:\bwill\b|\bshall\b)|\b(?:i|we|he|she|they)'ll\b|\b(?:aapko|aapse)\b|कॉल|फ़?ोन|इंटरव्यू|जवाब|बातचीत|नतीज|आपको|आपसे/iu;
const OUR_NAME = /\binterview[\s-]*kick[\s-]*start(?:'s)?\b/giu;
/** Speaks of pay: nothing beside it is taken out. */
const PAY = /[₹$€£]|\b(?:rs|inr|usd|pay|pays|paying|salar(?:y|ies)|ctc|lpa|lakhs?|crores?|rupees?|rupa?ye|stipend|package|compensation|wages?|income|earn\w*|make|makes|incentives?|bonus\w*|commissions?|payouts?|fixed|variable|in[\s-]?hand|take[\s-]?home|kama\w*|mil(?:ega|egi|enge|ta|ti|te)|get|gets)\b|वेतन|सैलरी|पैकेज|लाख|रुपय|रुपए|कमा|मिले/iu;

/** "start at 17,000", "17,000 a month": reads as a wage, whatever noun follows. */
const A_WAGE = /\bstart(?:s|ing)?\b|\b(?:per|a|each|every)\s+month\b|\bmonthly\b|\bmah[ie]n[ae]\b|महीन/iu;

const plain = (t: string): string => t.normalize('NFC').replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966)).replace(OUR_NAME, 'IK');
const linesOf = (t: string): string[] => plain(t).split(/\n+|(?<=[.!?।])\s+/).map((x) => x.trim()).filter((x) => x !== '');
const SMALL = new Set(['about', 'after', 'before', 'there', 'their', 'your', 'with', 'from', 'that', 'this', 'have', 'will', 'they', 'then', 'than', 'only', 'more', 'over', 'minut', 'minute', 'hour', 'hours', 'mein', 'hota', 'hoti', 'hote', 'hain', 'lagte', 'lagta', 'takes', 'take', 'long', 'time', 'role', 'what', 'when', 'which', 'every', 'each', 'people', 'here', 'year', 'years', 'month', 'months', 'monthly', 'yearly', 'mahine', 'saal']);
/** The words that name something; a length itself ("45 minutes", "half an hour") names nothing. */
const stems = (t: string): Set<string> => new Set(plain(t).replace(LENGTH, ' ').toLowerCase().split(/[^\p{L}\p{M}]+/u).filter((w) => [...w].length >= 4 && !SMALL.has(w)).map((w) => [...w].slice(0, 5).join('')));
const share = (a: Set<string>, b: Set<string>): boolean => [...a].some((w) => b.has(w));

const valueOf = (word: string): number => NUMBERS[word.toLowerCase()] ?? Number(word);
/** "half an hour" and "30 minutes" are "30"; "5 to 10 minutes" is "5-10". */
function lengthOf(m: RegExpMatchArray): string {
  if (m[1] !== undefined) return '30';
  const unit = m[5] !== undefined ? 60 : 1;
  return [m[2], m[3]].filter((x): x is string => x !== undefined).map((x) => String(Math.round(valueOf(x) * unit))).join('-');
}

const COUNT = /(?<![\p{L}\p{M}\d.,])(\d{1,3}(?:,\d{2,3})+|\d+(?:\.\d+)?)\s*(k|thousand|hazaa?r|हज़?ार)?\+?(?:\s+(?:se\s+(?:bhi\s+)?(?:zyada|jyada|adhik)|or\s+more|plus|से\s+(?:ज़्यादा|ज्यादा|अधिक)))?\s+((?:[\p{L}\p{M}-]+\s+){0,3}?[\p{L}\p{M}-]{4,})/giu;
interface Counted { n: number; things: Set<string>; text: string; at: number }
/** Numbers of 1,000 and more with the words after them; smaller ones are no trouble to any filter. */
function countsOf(line: string): Counted[] {
  return [...line.matchAll(COUNT)].map((m) => ({
    n: Number(m[1]!.replace(/,/g, '')) * (m[2] === undefined ? 1 : 1000), things: stems(line.slice(m.index, m.index + m[0].length + 40).split(/[,;:.!?।]\s/)[0]!), text: m[0].slice(0, m[0].length - m[3]!.length), at: m.index,
  })).filter((c) => c.n >= 1000);
}

/** "if you are shortlisted", "once shortlisted", "agar aap shortlist hue": a condition, not a promise. Beside a step of the process only. */
const CONDITION = /\b(?:if|once|only\s+if|agar)\s+(?:(?:you|they|aap|the|your|application|profile|is|are|get|gets|ho)(?:'re)?\s+){0,3}(shortlist|select)(?:ed)?(?:\s+(?:hue|hote|hon|ho\s+jaate|ho\s+jate|ho))?(?![\p{L}\p{M}])/giu;
/** "I will tell you once you are shortlisted": a promise that somebody tells or sends, whatever the condition. */
const SOMEBODY_TELLS = /\b(?:tell|tells|know|inform\w*|updates?|shares?|send|sends|notif\w*|messages?|e-?mails?|contact\w*|calls?|ring|rings|hear|reach(?:es)?|gets?\s+in\s+touch|(?:speaks?|talks?|meets?)(?:\s+to|\s+with)?\s+you|bata\w*|bhej\w*)\b|बता|भेज|कॉल/iu;
const THIS_CALL = /\b(?:this|the|our|phone|screening|after|is)\s+(?:phone\s+|screening\s+)?call\b(?!\s+you)/giu;
const LATER_ROUND = /\b(?:next|second|final|another|last|2nd|3rd)\s+(?:round|interview|stage)\b/giu;
const PROCESS = /\b(?:process|rounds?|stages?|next\s+step)\b/iu;
/** Words that name no step of their own: "your next interview" says nothing that staff wrote. */
const NO_STEP = /\b(?:interviews?|rounds?|stages?|steps?|hiring|process|team|candidates?|final|second|another)\b/giu;
/** "You will be in the next round", "aap final round mein hain": about them, not about the process. */
const TO_THEM = /\b(?:yours|your|for\s+you|confirmed|pakk[ai])\b|\byou(?:'re|'ll|\s+are|\s+have|\s+will)\s+(?:\w+\s+){0,2}?(?:in|through|move|reach|clear|go|be|get|have|pass|cleared|selected|shortlisted)\b|\b(?:call|contact|reach|email|message|ring|inform|update)(?:s|ing)?\s+you\b|\b(?:aap|aapka)\b[^.?!\n]{0,40}\b(?:pahunch\w*|clear|pakka|select\w*|shortlist\w*)\b|\b(?:tomorrow|kal|today|aaj|monday|tuesday|wednesday|thursday|friday|week|days?)\b/iu;

/** One text of staff. `head` is the question or the title it belongs to; `ofJob` is false for a page about all jobs. */
export interface OwnText { head?: string | null; text: string; ofJob: boolean }
export function ownTexts(
  job: string, notes: readonly { heading: string; question: string | null; text: string }[], answers: readonly { question: string; answer: string }[],
  pages: readonly { title: string; text: string; oneJob: boolean }[],
): OwnText[] {
  return [
    { text: job, ofJob: true },
    ...notes.map((n) => ({ head: `${n.heading.replace(/_/g, ' ')}: ${n.question ?? ''}`, text: n.text, ofJob: true })),
    ...answers.map((a) => ({ head: a.question, text: a.answer, ofJob: true })),
    ...pages.map((x) => ({ head: x.title, text: x.text, ofJob: x.oneJob })),
  ];
}
interface Line { text: string; before: string; ofJob: boolean }
function sourceLines(texts: readonly OwnText[]): Line[] {
  return texts.filter((t) => typeof t?.text === 'string').flatMap((t) => {
    const all = linesOf(t.text);
    const head = plain(t.head ?? '');
    return all.map((text, i) => ({ text, before: `${head}\n${all[i - 1] ?? ''}`, ofJob: t.ofJob }));
  });
}
/** The steps of the hiring process of THIS job, by the words that name them. */
const stepsOf = (lines: readonly Line[], not: RegExp = NO_STEP): Set<string> => stems(lines.filter((l) => l.ofJob && PROCESS.test(l.text)).map((l) => l.text).join(' ').replace(NO_STEP, ' ').replace(not, ' '));

export interface OwnSources {
  /** Everything staff wrote for this turn: job, notes, approved answers, pages. */
  texts: readonly OwnText[];
  /** The candidate's messages without an answer. */
  asked: readonly string[];
  /** One of these messages asks about pay. */
  pay: boolean;
}

/** Her own call or interview; the clauses of a sentence are looked at one by one. */
const TALK = String.raw`(?:(?:calls?|interviews?|screening)|(?:our|this|my|your)\s+(?:\w+\s+){0,2}?(?:chat|conversation|discussion|talk))`;
const OUR_TALK = new RegExp(String.raw`\b${TALK}\b|कॉल|इंटरव्यू`, 'iu');
/** The talk itself is what is so long: one shared word ("lunch") makes no source for it. */
const TALK_IS = /\b(?:the|our|this|my|your)\s+(?:\w+\s+){0,2}?(?:calls?|interviews?|screening)\s+(?:is|takes?|lasts?|will|runs?|goes)\b|\b(?:our|this|my)\s+(?:chat|conversation|discussion|talk)\b/iu;
const SOURCE_TALK = /\b(?:calls?|interviews?|screening|chat|conversations?|talk|phone|christy|lexy)\b|कॉल|इंटरव्यू|बातचीत/iu;
/** Words beside a length that name nothing: "It lasts around 20 minutes." can be about anything. */
const NAMELESS = /\b(?:lasts?|around|roughly|usually|normally|approx\w*|just|maximum|minimum|most|least|needs?|lagbhag|karib|kareeb|only|short|long)\b/giu;
const CLAUSE = /\s*[;,]\s+|\s+(?:and|but|so|while|aur|lekin|magar|और|लेकिन)\s+/iu;
const IN_ROUND = /\byou(?:'re|'ll\s+be|\s+are|\s+will\s+be|'ll|\s+will|\s+have)\s+(?:now\s+|already\s+|surely\s+)?(?:in|through|move|moved|reach|reached|cleared|made\s+it)\b|\b(?:is|are)\s+yours\b|\bwent\s+well\b|\bformality\b/iu;
const HINDI_IN_ROUND = /(?:\baap\b|आप)[^.?!।\n]{0,40}(?:\bround\b|राउंड|राउन्ड)[^.?!।\n]{0,20}(?:\b(?:pahunch\w*|pahuch\w*|mein\s+hain|me\s+hain|mein\s+ho|clear)\b|पहुँच|पहुंच|में\s+हैं)/iu;
const ONLY_IF = /\b(?:if|once|when|people\s+who|those\s+who|agar|jab)\b|अगर/iu;
const DAY = /(?<![\p{L}\p{M}])(?:tomorrow|tonight|today|kal|aaj|parso|next\s+(?:week|month)|this\s+week|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:within|in)\s+(?:\w+\s+){1,3}?(?:days?|weeks?|hours?)|कल|आज|परसों|सोमवार|मंगलवार|बुधवार|गुरुवार|शुक्रवार|शनिवार|रविवार)(?![\p{L}\p{M}])/giu;
/** The phone call and the booked interview do get a day; the steps after them never do. */
const HAS_A_TIME = /\b(?:from\s+\w+day\s+to|i|i'll|main|(?:your|the|our|this|a)\s+call|phone|screening|online|google|meet|video|slots?|book\w*|tap|pick|choose|reschedul\w*|move|shift|week\s*off|work\w*|office|open|closed)\b|फ़?ोन|शिफ्ट|ऑफिस|मैं/iu;
const HIRING = /\b(?:hiring|selection|recruit\w*|rounds?|interviews?|shortlist\w*|screening)\b/iu;
const NO_DAY_STEP = /\b(?:phone|screening|calls?|online|google|meet|video|booking|slots?|times?|review\w*|recordings?|talks?|discuss\w*|conversations?|learners?|customers?)\b/giu;
/**
 * The other side: a length she gives the call or the interview although every source line with that length speaks of
 * something else (a lunch break of 45 minutes is no 45-minute call), a later round given to the candidate as certain,
 * and a day for a step of the hiring process that no source has.
 */
export function givesWhatNobodyWrote(text: string, texts: readonly OwnText[]): 'length' | 'round' | null {
  if (typeof text !== 'string') return null;
  const lines = sourceLines(texts);
  const steps = stepsOf(lines.filter((l) => HIRING.test(l.text)), NO_DAY_STEP);
  for (const s of linesOf(text)) {
    const round = /\b(?:round|(?:next|second|final|another|last)\s+(?:interview|stage))\b/iu.test(s);
    const step = share(stems(s.replace(NO_STEP, ' ')), steps);
    if (!ONLY_IF.test(s) && ((IN_ROUND.test(s) && (round || step)) || HINDI_IN_ROUND.test(s))) return 'round';
    if ((round || step) && !HAS_A_TIME.test(s)) {
      for (const d of s.match(DAY) ?? []) if (!lines.some((l) => l.text.toLowerCase().includes(d.toLowerCase()))) return 'round';
    }
    for (const c of s.split(CLAUSE)) {
      if (!OUR_TALK.test(c)) continue;
      const own = TALK_IS.test(c) ? new Set<string>() : stems(c.replace(new RegExp(OUR_TALK.source, 'giu'), ' '));
      for (const m of c.matchAll(LENGTH)) {
        const same = lines.filter((l) => [...l.text.matchAll(LENGTH)].some((x) => lengthOf(x) === lengthOf(m)));
        const other = (l: Line): boolean => {
          const names = stems(l.text.replace(NAMELESS, ' '));
          return names.size > 0 && !SOURCE_TALK.test(`${l.before}\n${l.text}`) && !share(names, own);
        };
        if (same.length > 0 && same.every(other)) return 'length';
      }
    }
  }
  return null;
}

/** The reply as the filters should read it. Not a word of it is ever sent. */
export function asSourcesSay(text: string, src: OwnSources): string {
  if (typeof text !== 'string' || text === '') return text;
  const all = sourceLines(src.texts);
  const lines = all.map((l) => l.text);
  const subject = stems(src.asked.filter((a) => !THE_TALK.test(plain(a))).join(' '));
  const steps = stepsOf(all);
  const states = new Set(all.filter((l) => l.ofJob).flatMap((l) => [...l.text.matchAll(CONDITION)].map((m) => m[1]!.toLowerCase())));
  return text.split(/(?<=[.!?।])(?=\s)/).map((raw) => {
    let s = plain(raw);
    if (!THE_TALK.test(s)) {
      const own = new Set([...stems(s), ...subject]);
      s = s.replace(LENGTH, (...m) => {
        const words = m[0] as string;
        const value = lengthOf(m as unknown as RegExpMatchArray);
        return lines.some((l) => !THE_TALK.test(l) && share(stems(l), own) && [...l.matchAll(LENGTH)].some((x) => lengthOf(x) === value)) ? 'some time' : words;
      });
    }
    if (!src.pay && !PAY.test(s) && !A_WAGE.test(s)) {
      for (const c of countsOf(s).reverse()) {
        if (lines.some((l) => !PAY.test(l) && countsOf(l).some((x) => x.n === c.n && share(x.things, c.things)))) s = `${s.slice(0, c.at)}many ${s.slice(c.at + c.text.length)}`;
      }
    }
    if (share(stems(s.replace(NO_STEP, ' ')), steps)) {
      if (!SOMEBODY_TELLS.test(s.replace(THIS_CALL, ' '))) s = s.replace(CONDITION, (words: string, verb: string) => (states.has(verb.toLowerCase()) ? 'then' : words));
      if (!TO_THEM.test(s)) s = s.replace(LATER_ROUND, 'step');
    }
    return s === plain(raw) ? raw : s;
  }).join('');
}
