/**
 * whatsapp/natural-days.ts: "don't call me for the next three days", "agle 2-3 din call mat karna", "busy for 2 days", for
 * M066 release B. The same as "after 3 days"; of "2-3 days" the later one. A sentence with any word that is not about that is
 * not read: it keeps its meaning of today, and a STOP phrase in it stays one. "stop", "never", "again" are not in the list.
 * Pure, never throws.
 */
const COUNT: Readonly<Record<string, number>> = Object.freeze({
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10, ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, saat: 7, das: 10, 'couple of': 2,
});
const N = `(\\d{1,2}|couple of|${Object.keys(COUNT).filter((k) => k !== 'couple of').join('|')})`;
/** "for the next 3 days", "agle 2-3 din", "3 din tak": a length of time from today on. */
const SPAN = new RegExp(`(?:\\b(?:for|in|during|over) )?(?:\\b(?:the|these|this) )?(?:\\b(?:(?:next|coming|following|agle|agla|agley|aane wale) ))?\\b(?:${N} (?:(?:to|or|ya|se) )?)?${N} (?:more |aur )?(?:days?|din)\\b(?: (?:tak|ke liye|ke lie|k liye|time))?`);
const LIMITED = /\b(?:for|next|coming|following|agle|agla|agley|aane wale|during|over)\b|\b(?:tak|ke liye|ke lie|k liye)$/;
/** No call: "dont call", "no calls", "call mat karna", "not free", "cant talk", "free nahi hoon". */
const NO_CALL = /\b(?:dont|not|no|cant|cannot|wont|unable to|not able to)(?: (?:be|able|to|please|a|any|the|take|attend|pick|up|get|receive|give|me|in|position|possible|for))* (?:calls?|ring|phone|talk|speak|free|available|possible|baat)\b|\b(?:calls?|phone|ring|baat|free|available|time|possible)(?: (?:me|mujhe|main|mein|mere|bhi|bilkul|ho|kar|karke|ka|ki|paas))* (?:mat|nahi|na)\b|\bmat (?:call|phone)\b/;
/** Why they cannot be called. */
const AWAY = /(?<!\bno )\b(?:busy|unavailable|phone (?:will be |is )?off|no network|travelling|traveling|travel|leave|exams?|unwell|sick|bimar|bahar|hospital|vacation|holiday|out of (?:station|town|city|country)|(?:in|at) (?:hospital|village|gaon))\b/;
/** Not away: "not busy", "I do not have a holiday", "busy nahi hoon". */
const NOT_AWAY = /\b(?:not|no|dont|wont|never)(?: (?:be|am|on|in|at|have|a|any|going|to|for|out|of))* (?:busy|unavailable|travelling|traveling|travel|leave|exams?|unwell|sick|bimar|bahar|hospital|vacation|holiday|station|town|city|country|village|gaon)\b|\b(?:busy|bimar|bahar|travelling|leave|exams?|holiday)(?: (?:pe|par))? nahi\b/;
/** Away themselves, not a word about the job ("leave is not possible for 3 days"). */
const AWAY_SELF = /\b(?:busy|unavailable|travelling|traveling|unwell|sick|bimar|bahar|hospital|on (?:leave|vacation|holiday)|out of (?:station|town|city|country)|exams?|phone (?:will be |is )?off|no network)\b(?! (?:is |are )?not possible\b)/;
const FREE = /\b(?:free|available)\b/;
/** Every other word such a sentence may have: a word outside this list means it is about something else. */
const PLAIN: ReadonlySet<string> = new Set(('a able am and any as at attend aur bahar baat be because bhai bhi bilkul bimar bro but call calling calls can cannot cant city coming country dear de dena dijiye do dont due exam exams family for free from get '
  + 'aa gaon ghar give hai haan have hello hey hi ho hoga holiday hoon hospital hounga i im in is it its ja jaunga jaungi ji ka kar karein karke karna karo karunga karungi ke ki kijiye kindly kar kr leave le liye maam madam main mam mat me mein mere mujhe my na nahi network no not now of off ok okay abhi payegi unavailable on out paas par '
  + 'paunga paungi payega pe phone pick please position possible raha rahi rahunga rahungi receive ring sakta sakti sakte sick sir so sorry speak station take talk thank thanks the there these this time to toh town travel travelling traveling unable unwell up vacation village want we will wont yaar you your busy available then that '
  + 'after baad uske usse message kaam work meeting').split(' '));
/** "Don't call me for the next three days": how many days; null: no such message. `words` as natural-time.ts has them. */
export function daysOff(words: readonly string[]): number | null {
  const line = words.join(' ');
  const m = SPAN.exec(line);
  if (m === null || !(LIMITED.test(m[0]) || (/din$/.test(m[0]) && /\b(?:nahi|mat)\b.*\b(?:kar\w*|ho)\b/.test(line))) || /^ (?:now|ago|back|already|long)\b/.test(line.slice(m.index + m[0].length))) return null;
  const rest = `${line.slice(0, m.index)} ${line.slice(m.index + m[0].length)}`.replace(/\s+/g, ' ').trim();
  if (!NO_CALL.test(rest) && !AWAY.test(rest)) return null;
  if (rest.split(' ').some((t) => !PLAIN.has(t))) return null;
  // "I am free for 3 days", "work from home for 3 days": no "not" beside it
  if (!NO_CALL.test(rest) && (FREE.test(rest) || /\b(?:call|ring)\b|\bphone\b(?! (?:will be |is )?off)/.test(rest))) return null;
  // "I am not busy for the next 3 days", "I can travel for 2 days", "not possible for 6 days" (the work): they can be called
  // "No, on leave for 2 days" is their answer; "not in town, dont call" and "on leave, can talk after that" ask for no call
  const own = rest.replace(/^no (?=(?:am|on|in|at) )/, '');
  const later = AWAY_SELF.test(own) && /\b(?:talk|speak)\b.*\bafter\b|\bafter\b.*\b(?:talk|speak)\b/.test(own);
  if (!NO_CALL.test(own) && (NOT_AWAY.test(own) || (!later && /\b(?:can|possible|want|sakt[aie]|chahiye)\b/.test(own)))) return null;
  if (/\bpossible\b/.test(own) && !AWAY_SELF.test(own) && !/\b(?:calls?|phone|ring|talk|speak|baat|free|available)\b/.test(rest)) return null;
  // "leave for 2 days", "exam for 3 days": theirs, or a question about the job
  if (/^(?:leave|travel|exams?|holiday|vacation)$/.test(rest)) return null;
  if (/\bmessage\b/.test(rest)) return null;
  const v = (t: string | undefined): number => (t === undefined ? 0 : /^\d/.test(t) ? Number(t) : COUNT[t] ?? 0);
  const n = Math.max(v(m[1]), v(m[2]));
  return n > 0 ? n : null;
}
