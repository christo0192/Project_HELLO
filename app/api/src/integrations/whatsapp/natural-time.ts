/**
 * whatsapp/natural-time.ts: everyday times, for M066 release B "Everyday times" (rulings N16, N17).
 *
 * The strict reader (book-time.ts) reads one exact time and is not changed. This one runs only when that one says
 * `none`, and reads what people write instead: "after 6", "not before 5:30", "between 4 and 6", "kal shaam ko", "ek
 * ghante baad", "5 30". It never books and never calls: the database offers times inside the window as buttons, or asks
 * an exact time back, and may hold a planned call until the window starts (0261 `whatsapp_natural_when_time`).
 *
 *   win      a window on one day (`to` is its end; the day ends at 21:00). `from` later than now = "not before"
 *            ("after 1 hour" is the window that starts then)
 *   at       one time, asked back
 *   refused  a time that cannot be a call time (why); `hold` when they asked for nothing before it ("after 9 pm")
 *   ask      a before or after sentence about a call that cannot be read, or a meeting from 3 to 4: ask for a time, wait
 *            at most two hours (or until `hold`, when that much is sure: never earlier than what they said, N103)
 *   none     no time in it
 *
 * `bare`: a lone number, a bare part of the day, a range with no am or pm. Those mean a call time only right after our
 * own time question (N17); the database checks that. Greetings are never a time. A message that refuses calls is read
 * only when every word of it fits the grammar ("don't call before 5:30"); anything else keeps the STOP question.
 *
 * Every clock time fits only one half of the day, because calls start from 09:00 to 20:45. It is asked back in full.
 * Pure: the caller's clock only, no I/O, never throws, never logs.
 */
import { daysOff } from './natural-days.js';
import { BOOK_DAYS_AHEAD, BOOK_LEAD_MINUTES, BOOK_SLOT_MINUTES, slotOf, type BookRefusal } from './book-time.js';

export type TimeWish =
  | { k: 'win'; from: string; to: string; hold?: string; bare?: true }
  | { k: 'at'; slot: string; bare?: true }
  | { k: 'refused'; why: BookRefusal; hold?: string; bare?: true }
  | { k: 'ask'; hold?: string }
  | { k: 'none' };

const NONE: TimeWish = Object.freeze({ k: 'none' as const });
const MINUTE = 60_000;
const DAY = 86_400_000;
const IST = 330 * MINUTE;
const OPEN = 9 * 60;
const LAST = 20 * 60 + 45;
const CLOSE = 21 * 60;
const MAX_INPUT = 200;
const MAX_WORDS = 24;
const MAX_WAIT_MINUTES = 48 * 60;
/** "Not before Monday": the database holds a call at most seven days (0261 whatsapp_natural_hold_until, N90). */
const HOLD_DAYS = 7;

/** Hindi words in Devanagari, as the Latin words read below. */
export const HINDI: Readonly<Record<string, string>> = Object.freeze({
  'शाम': 'shaam', 'सुबह': 'subah', 'दोपहर': 'dopahar', 'रात': 'raat', 'आज': 'aaj', 'कल': 'kal', 'परसों': 'parso', 'बजे': 'baje',
  'के': 'ke', 'को': 'ko', 'से': 'se', 'बाद': 'baad', 'पहले': 'pehle', 'बीच': 'beech', 'तक': 'tak', 'नहीं': 'nahi', 'मत': 'mat',
  'कॉल': 'call', 'फोन': 'phone', 'करो': 'karo', 'करना': 'karna', 'कर': 'kar', 'दो': 'do', 'लो': 'lo', 'दीजिए': 'dijiye', 'कीजिए': 'kijiye',
  'हाँ': 'haan', 'हां': 'haan', 'जी': 'ji', 'मुझे': 'mujhe', 'ठीक': 'theek', 'है': 'hai', 'घंटे': 'ghante', 'घंटा': 'ghante', 'मिनट': 'min',
  'एक': 'ek', 'आधे': 'aadhe', 'आधा': 'aadhe', 'साढ़े': 'saadhe', 'सवा': 'sawa', 'पौने': 'paune', 'डेढ़': 'dedh', 'ढाई': 'dhai', 'में': 'mein',
  'पाँच': 'paanch', 'पांच': 'paanch', 'तीन': 'teen', 'चार': 'char', 'छह': 'chhe', 'छः': 'chhe', 'छे': 'chhe', 'सात': 'saat', 'आठ': 'aath', 'नौ': 'nau',
  'दस': 'das', 'ग्यारह': 'gyarah', 'बारह': 'barah', 'साढे': 'saadhe', 'हूँगा': 'hounga', 'हूंगा': 'hounga', 'हूँगी': 'hounga', 'हूंगी': 'hounga', 'लंच': 'lunch',
  'होगा': 'hoga', 'पाएगा': 'payega', 'पायेगा': 'payega', 'वीकेंड': 'weekend', 'सकता': 'sakta', 'सकती': 'sakti', 'बात': 'baat',
  'सोमवार': 'somwar', 'मंगलवार': 'mangalwar', 'बुधवार': 'budhwar', 'गुरुवार': 'guruwar', 'गुरूवार': 'guruwar', 'शुक्रवार': 'shukrawar', 'शनिवार': 'shaniwar', 'रविवार': 'itwar',
  'मैं': 'main', 'हूँ': 'hoon', 'हूं': 'hoon', 'फ्री': 'free', 'या': 'ya', 'और': 'aur', 'ही': 'hi', 'अभी': 'abhi', 'दिन': 'din', 'कभी': 'kabhi', 'भी': 'bhi', 'अगले': 'agle', 'लिए': 'liye',
});

export const SPELLING: Readonly<Record<string, string>> = Object.freeze({
  tmrw: 'tomorrow', tmr: 'tomorrow', tmw: 'tomorrow', tomorow: 'tomorrow', tommorow: 'tomorrow', tommorrow: 'tomorrow', tomorrw: 'tomorrow',
  aftr: 'after', aftre: 'after', aft: 'after', post: 'after', bfr: 'before', befor: 'before', b4: 'before',
  evng: 'evening', eve: 'evening', evenin: 'evening', evening: 'evening', mrng: 'morning', mrning: 'morning', mornin: 'morning', aftrnoon: 'afternoon',
  subha: 'subah', subeh: 'subah', sham: 'shaam', dopehar: 'dopahar', dophar: 'dopahar', parson: 'parso',
  bje: 'baje', baj: 'baje', baaje: 'baje', bajey: 'baje', phle: 'pehle', pahle: 'pehle', pehele: 'pehle', bad: 'baad', baadme: 'baad',
  nhi: 'nahi', nai: 'nahi', nahin: 'nahi', gud: 'good', gd: 'good', gm: 'goodmorning',
  mins: 'min', minute: 'min', minutes: 'min', mints: 'min', mint: 'min', hr: 'hour', hrs: 'hour', hours: 'hour', ghanta: 'ghante', ghanto: 'ghante',
  adhe: 'aadhe', aadha: 'aadhe', adha: 'aadhe', sadhe: 'saadhe', sade: 'saadhe', saade: 'saadhe', sava: 'sawa', adhai: 'dhai', dhaai: 'dhai', adhaai: 'dhai',
  donot: 'dont', dnt: 'dont', plz: 'please', pls: 'please', plss: 'please', hu: 'hoon', hun: 'hoon', hoo: 'hoon', me: 'me', mai: 'main',
  oclock: 'oclock', beach: 'beech', bich: 'beech', beach_: 'beech', dino: 'din', anytime: 'anytime', whenever: 'anytime',
});

/** Words that change nothing about a time. */
const FILLER: ReadonlySet<string> = new Set(('sir mam maam madam ma ji please kindly okay ok yes yeah haan ya_ sure hi hello hey thanks thank you so but and aur then toh to_ '
  + 'i am im m we my me mujhe main mein hum it is its hai hoon ho the a an at on in_ for of pe par ko ke ka ki '
  + 'karo karna kar do lo lena dena dijiye kijiye kariye karen sakte sakta sakti le dein de aap tum baat only hi_ sirf just will be can could '
  + 'possible fine good works best theek chalega suits prefer better around approx about maybe actually instead bro bhai yaar boss time timing karlo kardo krna kro krdo from uske ha hn').split(' '));
/** A call or being free: a bare number or part of the day next to one of these is about the call. */
const CUES: ReadonlySet<string> = new Set('call ring phone calls free available availabel avl'.split(' '));
/** Why they cannot talk now ("in a meeting, call after 1 hour"). `now` and `abhi` count only next to one of these. */
const BUSY: ReadonlySet<string> = new Set('busy meeting office work class driving travelling traveling college kaam out bus train exam class_'.split(' '));
/** About the job, a result or the past: never a wish for a call time, whatever stands beside it. */
const OTHER_TOPIC: ReadonlySet<string> = new Set(('year years yr yrs saal month months mahine week weeks lpa lakh lakhs k ctc salary experience exp join joining notice period '
  + 'round rounds interview result shift shifts graduation degree standard th st nd rd percent marks age company job last was were had got did tha thi the_ aaya aayi '
  + 'worked missed called received started passed since selection offer document documents mail email').split(' '));

const DAYS: Readonly<Record<string, number>> = Object.freeze({ today: 0, aaj: 0, tomorrow: 1, kal: 1, parso: 2 });
const WEEKDAYS: Readonly<Record<string, number>> = Object.freeze({
  sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3, thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5, saturday: 6, sat: 6, itwar: 0, somwar: 1, mangalwar: 2, budhwar: 3, guruwar: 4, shukrawar: 5, shaniwar: 6,
});
const MONTHS: Readonly<Record<string, number>> = Object.freeze({
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
});
type Part = 'morning' | 'afternoon' | 'evening' | 'night';
const PARTS: Readonly<Record<string, Part>> = Object.freeze({
  morning: 'morning', subah: 'morning', afternoon: 'afternoon', dopahar: 'afternoon', evening: 'evening', shaam: 'evening', night: 'night', raat: 'night',
});
const PART_WINDOW: Readonly<Record<Part, readonly [number, number]>> = Object.freeze({
  morning: [OPEN, 12 * 60], afternoon: [12 * 60, 16 * 60], evening: [17 * 60, 20 * 60], night: [19 * 60, CLOSE],
});
const NUMBER_WORDS: Readonly<Record<string, number>> = Object.freeze({ ek: 1, one: 1, an: 1, a: 1, two: 2, three: 3, teen: 3, four: 4, char: 4, five: 5, paanch: 5, ten: 10, das: 10 });

interface Clock { h: number; m: number; mer: 'am' | 'pm' | null; sure: boolean }
type Tok =
  | { c: 'num'; v: Clock }
  | { c: 'day'; k: number } | { c: 'wd'; wd: number } | { c: 'date'; d: number; mo: number }
  | { c: 'part'; v: Part } | { c: 'any' } | { c: 'cue'; free: boolean } | { c: 'now' } | { c: 'busy' }
  | { c: 'wait'; min: number } | { c: 'days'; n: number }
  | { c: 'after' } | { c: 'before'; till: boolean } | { c: 'to' } | { c: 'between' } | { c: 'no'; w: string } | { c: 'ko' } | { c: 'lunch' };

/** "after 3:30 hours tomorrow" is a clock time of that day, not three and a half hours from now (N128). */
function namesOtherDay(s: string): boolean {
  const words = s.replace(/\d{1,2}[:.]\d{2}/g, ' ').replace(/[^a-z0-9\u0900-\u097F]+/g, ' ').replace(/(\d)([a-z])/g, '$1 $2').split(' ')
    .filter((t) => t !== '').map((t) => HINDI[t] ?? t).map((t) => (Object.hasOwn(SPELLING, t) ? SPELLING[t]! : t));
  return tokensOf(words).some((t) => typeof t === 'object' && ((t.c === 'day' && t.k > 0) || t.c === 'wd' || t.c === 'date' || t.c === 'days'));
}

/** Small words and signs only; null when the message has a sign that may change its meaning. */
function wordsOf(text: string, nowMin: number): string[] | null {
  if (text.trim() === '' || text.length > MAX_INPUT) return null;
  let s = text.normalize('NFKC').toLowerCase()
    .replace(/[\u{1F64F}\u{1F44D}\u{1F642}\u{1F60A}\u{1F600}\u{1F604}][\u{1F3FB}-\u{1F3FF}]?\uFE0F?/gu, ' ')
    .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966))
    .replace(/['`‘’‛ʼ´]/g, '')
    .replace(/[–—]/g, '-');
  s = s.replace(/\s+/g, ' ');
  if (/[^a-z0-9ऀ-ॿ:;.,!?\- ]/u.test(s)) return null;
  // "17:00 hours", "5:30 hrs": with a colon it is a time of day (N112); "in 1:30 hours" is still a length of time,
  // and so is "after 1:30 hours", "1:30 hours ke baad" up to 3:59 when no other day is named (N128): the later meaning
  const length = namesOtherDay(s) ? /(?!)/ : /\bafter 0?[0-3]:\d{2}\s*(?:hours?|hrs?)\b|(?<![\d:.])0?[0-3]:\d{2}\s*(?:hours?|hrs?) (?:ke |k )?(?:baad|bad|later)\b/;
  // N131: "after 3:00 hrs" is 3 PM or in three hours, always the later of the two: 3 PM when they write before noon
  // ("0:30 hours" and "1:30 hrs later" are only a length)
  const span = length.exec(s)?.[0];
  // in the evening three hours end after the calling hours: 3 PM of the next day is the later one
  const [, h, m] = /([1-3]):(\d{2})/.exec(span ?? '') ?? [];
  const evening = h !== undefined && !span!.endsWith('later') && nowMin >= 12 * 60 && nowMin + Number(h) * 60 + Number(m) > LAST
    && !/\b(?:today|tonight|aaj)\b|आज/.test(s);
  if (evening) s = s.replace(span!, `tomorrow ${span!}`);
  if (span === undefined || evening || (nowMin < 12 * 60 && /[1-3]:/.test(span) && !span.endsWith('later'))) s = s.replace(/(?<!\b(?:in|within) )(?<![\d:.])(\d{1,2}:\d{2})\s*(?:hours?|hrs?)(?![a-z])/g, '$1');
  // "1.5 hours", "1.30 ghante"
  s = s.replace(/(?<![\d:.])(\d{1,2})[.:](\d{1,2})\s*(?:hours?|hrs?|ghant[aeo]|घंटा|घंटे)(?![a-zऀ-ॿ])/g, (_m, h: string, f: string) => {
    const part = f.length === 2 && !/^(?:25|50|75)$/.test(f) ? Number(f) : Math.round(Number(`0.${f}`) * 60);
    return `${Number(h) * 60 + part} min`;
  });
  s = s.replace(/(?<![a-z])([ap])\.\s?m\b\.?/g, '$1m').replace(/(\d)\s*[:.;]\s*(\d{2})(?!\d)/g, '$1:$2');
  s = s.replace(/(\d|\d ?[ap]m)\s*-\s*(?=\d)/g, '$1 to ').replace(/[-;,!?.।]/g, ' ').replace(/(?<!\d):|:(?!\d)/g, ' ');
  s = s.replace(/(\d)([a-z])/g, '$1 $2').replace(/([a-z])(\d)/g, (m, a: string, b: string, i: number) => (a === 'b' && b === '4' && !/[a-z]/.test(s[i - 1] ?? ' ') ? m : `${a} ${b}`));
  const raw = s.split(' ').filter((t) => t !== '');
  if (raw.length === 0 || raw.length > MAX_WORDS) return null;
  const said = raw.map((t) => HINDI[t] ?? t).map((t) => (Object.hasOwn(SPELLING, t) ? SPELLING[t]! : t));
  // "half past five", "saadhe paanch baje", "do baje": an hour in words, only where a clock time stands
  const hours = said.map((t, i) => (t === 'thirty' && Object.hasOwn(HOUR_WORDS, said[i - 1] ?? '') ? '30' : Object.hasOwn(HOUR_WORDS, t)
    && (/^(baje|thirty|am|pm|oclock|ghante|hour)$/.test(said[i + 1] ?? '') || /^(saadhe|sawa|paune)$/.test(said[i - 1] ?? '')
        || (/^(past|to)$/.test(said[i - 1] ?? '') && /^(half|quarter)$/.test(said[i - 2] ?? ''))) ? String(HOUR_WORDS[t]!) : t));
  // "7 baje free hounga", "office se 7 baje free hounga": free from then on
  return freeFrom(oneLength(hours.join(' ')).replace(ADDRESS, 'flat').replace(/\b(?:not|no) (?:earlier|sooner) than\b/g, 'not before').replace(/\bfree by (?=\d)/g, 'free after ').split(' '));
}

/** "Flat no 7": the number of a house is no time. */
const ADDRESS = /\b(?:flat|house|plot|room|block|sector|gate|shop|door|floor|street|gali|lane|building|tower)(?: (?:no|number))? \d{1,4}\b(?! (?:baje|am|pm|min|hour|ghante|to|\d))/g;
const COUNT = '(\\d{1,2}|an?|one|two|three|four|five|six|ek|do|teen|char|chaar|paanch|chhe)';
/** A length of time in several words as one: "one and a half hours", "2 hours 30 min", "saadhe teen ghante" (N103). */
function oneLength(line: string): string {
  const n = (t: string): number => (/^\d/.test(t) ? Number(t) : HOUR_WORDS[t] ?? 1);
  const min = (all: string, value: number): string => (value > 999 ? all : `${value} min`);
  return line
    .replace(/\b(fifteen|twenty|thirty|forty five|forty) min\b/g, (_m, a: string) => `${{ fifteen: 15, twenty: 20, thirty: 30, forty: 40, 'forty five': 45 }[a]!} min`)
    .replace(new RegExp(`\\b${COUNT} (?:and |aur )(?:an? )?half (?:hour|ghante)\\b`, 'g'), (m, a: string) => min(m, n(a) * 60 + 30))
    .replace(/\b(\d{1,2}|one|two|three|four) half (?:hour|ghante)\b/g, (m, a: string) => min(m, n(a) * 60 + 30))
    .replace(new RegExp(`\\b${COUNT} (?:hour|ghante) (?:and |aur )?(?:an? |ek )?(?:half|aadhe)\\b(?! (?:hour|ghante))`, 'g'), (m, a: string) => min(m, n(a) * 60 + 30))
    .replace(new RegExp(`\\b${COUNT} (?:hour|ghante) (?:and |aur )?(\\d{1,2}) min\\b`, 'g'), (m, a: string, b: string) => min(m, n(a) * 60 + Number(b)))
    .replace(new RegExp(`\\b(saadhe|sawa|paune) ${COUNT} (?:hour|ghante)\\b`, 'g'), (m, k: string, a: string) => min(m, n(a) * 60 + (k === 'saadhe' ? 30 : k === 'sawa' ? 15 : -15)))
    .replace(/\bsawa (?:hour|ghante)\b/g, '75 min');
}

/** "I will be free": from then on, not at that minute. */
const WILL_BE_FREE = /^(?:hounga|hoonga|honga|houngi|hoongi|hungi|hunga|hoga|hogi|jaunga|jaungi|jaaunga|jaaungi|hojaunga|hojaungi|rahunga|rahungi|hota|hoti)$/;
/** With one clock time and no other word of time the message says "after" it; the words of being free then say no more. */
function freeFrom(words: string[]): string[] {
  const at = words.findIndex((t) => /^(?:free|available|khali)$/.test(t));
  if (at < 0) return words;
  let end = at + 1;
  if (words[end] === 'ho') end += 1;
  if (!WILL_BE_FREE.test(words[end] ?? '')) return words;
  const rest = [...words.slice(0, at), 'free', ...words.slice(end + 1)].filter((t, i, all) => !(t === 'se' && BUSY.has(all[i - 1] ?? '')));
  // "7 baje tak free hounga" is by then; "7 baje tak free rahunga" is until then
  const stays = /^rahung/.test(words[end]!);
  const line = rest.map((t) => (t === 'tak' && !stays ? 'baad' : t));
  if (line.some((t) => /^(?:after|baad|before|pehle|tak|till|until|by|between|beech|to|se|not|nahi|mat|dont)$/.test(t))) return line;
  const free = line.indexOf('free');
  return free > 0 && line.slice(0, free).some((t) => /^\d/.test(t)) ? [...line.slice(0, free), 'baad', ...line.slice(free)] : line;
}

const HOUR_WORDS: Readonly<Record<string, number>> = Object.freeze({
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, che: 6, saat: 7, aath: 8, nau: 9, das: 10, gyarah: 11, barah: 12,
});

const CLOCK = /^(\d{1,2})(?::(\d{2}))?$/;

/** The words of a message as tokens; a string is a word the grammar does not know. */
function tokensOf(words: readonly string[]): (Tok | string)[] {
  const out: (Tok | string)[] = [];
  const w = (i: number): string => words[i] ?? '';
  const busy = words.some((x) => BUSY.has(x));
  /** a clock number at i: how many words it takes */
  const clockAt = (i: number): { v: Clock; n: number } | null => {
    let shift = 0;
    let lead: 'half' | 'quarter' | 'less' | null = null;
    if (w(i) === 'saadhe' || (w(i) === 'half' && w(i + 1) === 'past')) { lead = 'half'; shift = w(i) === 'half' ? 2 : 1; }
    else if (w(i) === 'sawa' || (w(i) === 'quarter' && w(i + 1) === 'past')) { lead = 'quarter'; shift = w(i) === 'quarter' ? 2 : 1; }
    else if (w(i) === 'paune' || (w(i) === 'quarter' && w(i + 1) === 'to')) { lead = 'less'; shift = w(i) === 'quarter' ? 2 : 1; }
    else if ((w(i) === 'dedh' || w(i) === 'dhai') && w(i + 1) === 'baje') return { v: { h: w(i) === 'dedh' ? 1 : 2, m: 30, mer: null, sure: true }, n: 2 };
    let n = i + shift;
    const m = CLOCK.exec(w(n));
    let h: number;
    let mm: number;
    let sure = lead !== null;
    if (m !== null) {
      h = Number(m[1]);
      mm = m[2] === undefined ? 0 : Number(m[2]);
      if (m[2] !== undefined) sure = true;
      n += 1;
      if (m[2] === undefined && lead === null && /^(00|15|30|45)$/.test(w(n))) { mm = Number(w(n)); n += 1; }
    } else if (lead === null && /^\d{3,4}$/.test(w(n)) && /(00|15|30|45)$/.test(w(n)) && !/^20[0-3]\d$/.test(w(n))) {
      h = Number(w(n).slice(0, -2));
      mm = Number(w(n).slice(-2));
      n += 1;
    } else return null;
    if (lead !== null && mm !== 0) return null;
    if (lead === 'half') mm = 30;
    if (lead === 'quarter') mm = 15;
    if (lead === 'less') { mm = 45; h = h === 1 ? 12 : h - 1; }
    let mer: 'am' | 'pm' | null = null;
    for (;;) {
      if (w(n) === 'am' || w(n) === 'pm') { mer = w(n) as 'am' | 'pm'; sure = true; n += 1; } else if (w(n) === 'baje' || w(n) === 'oclock') { sure = true; n += 1; } else if (w(n) === 'o' && w(n + 1) === 'clock') { sure = true; n += 2; } else if (w(n) === 'ish') n += 1;
      else break;
    }
    if (h > 23 || mm > 59 || (mer !== null && (h < 1 || h > 12))) return null;
    return { v: { h, m: mm, mer, sure }, n: n - i };
  };
  for (let i = 0; i < words.length;) {
    const t = w(i);
    // a wait: "1 hour", "half an hour", "aadhe ghante", "dedh ghante", "2 din"
    const unit = (x: string): number | null => (x === 'min' ? 1 : x === 'hour' || x === 'ghante' ? 60 : null);
    let amount: number | null = null;
    let used = 0;
    if ((t === 'half' || t === 'aadhe') && unit(w(i + 1)) === 60) { amount = 30; used = 2; }
    else if (t === 'half' && w(i + 1) === 'an' && unit(w(i + 2)) === 60) { amount = 30; used = 3; }
    else if ((t === 'dedh' || t === 'dhai') && unit(w(i + 1)) === 60) { amount = t === 'dedh' ? 90 : 150; used = 2; }
    else {
      const n = /^\d{1,3}$/.test(t) ? Number(t) : Object.hasOwn(NUMBER_WORDS, t) ? NUMBER_WORDS[t]! : null;
      const u = unit(w(i + 1));
      if (n !== null && u !== null) { amount = n * u; used = 2; }
      else if (n !== null && (w(i + 1) === 'days' || w(i + 1) === 'day' || w(i + 1) === 'din')) { out.push({ c: 'days', n }); i += 2; continue; }
    }
    if (amount !== null) { out.push({ c: 'wait', min: amount }); i += used; continue; }
    // a date
    const d1 = /^\d{1,2}$/.test(t) ? Number(t) : null;
    const suffix = ['st', 'nd', 'rd', 'th'].includes(w(i + 1)) ? 1 : 0;
    if (d1 !== null && Object.hasOwn(MONTHS, w(i + 1 + suffix))) { out.push({ c: 'date', d: d1, mo: MONTHS[w(i + 1 + suffix)]! }); i += 2 + suffix; continue; }
    if (Object.hasOwn(MONTHS, t) && t !== 'may' && /^\d{1,2}$/.test(w(i + 1)) && !/^(am|pm|baje|to)$/.test(w(i + 2))) {
      out.push({ c: 'date', d: Number(w(i + 1)), mo: MONTHS[t]! });
      i += 2 + (['st', 'nd', 'rd', 'th'].includes(w(i + 2)) ? 1 : 0);
      continue;
    }
    if (t === 'day' && w(i + 1) === 'after' && w(i + 2) === 'tomorrow') { out.push({ c: 'day', k: 2 }); i += 3; continue; }
    const clock = clockAt(i);
    if (clock !== null) {
      if (['th', 'st', 'nd', 'rd'].includes(w(i + clock.n))) { out.push('th'); i += clock.n + 1; continue; }
      out.push({ c: 'num', v: clock.v });
      i += clock.n;
      continue;
    }
    if (Object.hasOwn(DAYS, t)) out.push({ c: 'day', k: DAYS[t]! });
    else if (Object.hasOwn(WEEKDAYS, t)) out.push({ c: 'wd', wd: WEEKDAYS[t]! });
    else if (t === 'tonight') out.push({ c: 'day', k: 0 }, { c: 'part', v: 'night' });
    else if (Object.hasOwn(PARTS, t)) out.push({ c: 'part', v: PARTS[t]! });
    else if (t === 'anytime' || (t === 'any' && w(i + 1) === 'time') || (t === 'kabhi' && w(i + 1) === 'bhi')) { out.push({ c: 'any' }); i += t === 'anytime' ? 0 : 1; }
    else if (t === 'after' || t === 'baad' || t === 'onwards' || t === 'onward' || t === 'later') out.push({ c: 'after' });
    else if (t === 'before' || t === 'by' || t === 'pehle' || t === 'till' || t === 'until' || t === 'tak') out.push({ c: 'before', till: t === 'till' || t === 'until' || t === 'tak' });
    else if (t === 'between' || t === 'beech') out.push({ c: 'between' });
    else if (t === 'to' || t === 'or' || t === 'ya' || (t === 'se' && CLOCK.test(w(i + 1)))) out.push({ c: 'to' });
    else if (t === 'se') { /* "5 se pehle" */ }
    else if (t === 'in' || t === 'within') out.push(unit(w(i + 2)) !== null || w(i + 1) === 'half' || w(i + 2) === 'days' ? { c: 'after' } : { c: 'ko' });
    else if (t === 'ko') out.push({ c: 'ko' });
    else if (t === 'not' || t === 'dont' || t === 'nahi' || t === 'mat' || t === 'no' || t === 'na' || (t === 'do' && w(i + 1) === 'not')) { out.push({ c: 'no', w: t === 'do' ? 'not' : t }); if (t === 'do') i += 1; }
    else if (t === 'lunch') out.push({ c: 'lunch' });
    else if (CUES.has(t)) out.push({ c: 'cue', free: !/^(call|calls|ring|phone)$/.test(t) });
    else if (BUSY.has(t)) out.push({ c: 'busy' });
    else if ((t === 'now' || t === 'abhi' || t === 'right') && busy) out.push({ c: 'now' });
    else if (t === 'and' || t === 'aur') out.push('and');
    else if (!FILLER.has(t) && !FILLER.has(`${t}_`)) out.push(t);
    i += 1;
  }
  return out;
}

/** The minutes of the day a clock time means; each hour without am or pm fits one half of the calling day. */
function minutesOf(v: Clock, part: Part | null, end: boolean): number | null {
  const { h, m, mer } = v;
  if (mer !== null) {
    const x = (mer === 'am' ? h % 12 : (h % 12) + 12) * 60 + m;
    if (part === null) return x;
    return part === 'morning' ? (mer === 'am' ? x : null) : mer === 'pm' ? x : null;
  }
  if (h > 12 || h === 0) return h * 60 + m;
  if (part !== null) {
    if (part === 'morning') return h <= 11 ? h * 60 + m : null;
    if (part === 'afternoon') return h === 12 || h <= 5 ? ((h % 12) + 12) * 60 + m : null;
    return part === 'evening' ? (h >= 4 && h <= 11 ? (h + 12) * 60 + m : null) : h >= 7 && h <= 11 ? (h + 12) * 60 + m : null;
  }
  if (h === 12) return 12 * 60 + m;
  if (h >= 9) return h === 9 && m === 0 && end ? CLOSE : h * 60 + m;
  return (h + 12) * 60 + m;
}

interface Now { ms: number; day: number; min: number; wd: number; y: number }
function nowOf(ms: number): Now {
  const w = new Date(ms + IST);
  return { ms, day: Math.floor((ms + IST) / DAY), min: w.getUTCHours() * 60 + w.getUTCMinutes(), wd: w.getUTCDay(), y: w.getUTCFullYear() };
}
const instant = (day: number, min: number): number => day * DAY + min * MINUTE - IST;
const slotAt = (ms: number): string => slotOf(new Date(ms));
const upTo = (ms: number, step: number): number => Math.ceil(ms / (step * MINUTE)) * step * MINUTE;

/** The strict reader's order of refusals, for one instant. */
function oneTime(ms: number, now: Now): { slot: string } | { why: BookRefusal } {
  const at = upTo(ms, BOOK_SLOT_MINUTES);
  if (at <= now.ms) return { why: 'past' };
  if (at < now.ms + BOOK_LEAD_MINUTES * MINUTE) return { why: 'too_soon' };
  const f = nowOf(at);
  if (f.day > now.day + BOOK_DAYS_AHEAD) return { why: 'too_far' };
  return f.min < OPEN || f.min > LAST ? { why: 'out_of_hours' } : { slot: slotAt(at) };
}

interface Shape { later?: true; day: number | null; rel: boolean; from: number | null; to: number | null; at: number | null; not: 'before' | null; bare: boolean; openHour: boolean }

/** The whole message in the grammar, or null. */
function shapeOf(all: readonly (Tok | string)[], now: Now, asks: boolean): Shape | { wait: number } | { ask: true } | null {
  let toks = all.filter((t) => t !== 'and' || all.some((x) => typeof x === 'object' && x.c === 'between'));
  if (toks.some((t) => typeof t === 'string' && t !== 'and')) return null;
  let seq = toks.map((t): Tok => (typeof t === 'string' ? { c: 'to' } : t));
  const cue = seq.some((t) => t.c === 'cue' || t.c === 'ko');
  // "don't call me, I am free after 6": two things at once, never read as "not after 6"
  if (seq.some((t) => t.c === 'no') && seq.some((t) => t.c === 'cue' && t.free) && seq.some((t) => t.c === 'cue' && !t.free)) return null;
  const has = (c: Tok['c']): boolean => seq.some((t) => t.c === c);
  // "not today, tomorrow evening", "aaj nahi kal shaam ko"
  const days = (): number => seq.filter((t) => t.c === 'day' || t.c === 'wd' || t.c === 'date').length;
  const ruledOut = days() === 2;
  if (ruledOut) {
    const i = seq.findIndex((t, j) => (t.c === 'no' && isToday(seq[j + 1])) || (isToday(t) && seq[j + 1]?.c === 'no'));
    if (i < 0) return null;
    seq.splice(i, 2);
  }
  // "subah nahi, shaam ko", "not in the morning, evening is fine": the part they rule out goes, the other one stays
  if (seq.filter((t) => t.c === 'part').length === 2 && seq.filter((t) => t.c === 'no').length === 1) {
    const plain = seq.filter((t) => t.c !== 'ko');
    const i = plain.findIndex((t, j) => t.c === 'part' && refusesPart(plain[j - 1], plain[j + 1]));
    if (i < 0) return null;
    const no = refusesPart(undefined, plain[i + 1]) ? i + 1 : i - 1;
    seq = plain.filter((_, j) => j !== i && j !== no);
  }
  // "not free before 6", "6 baje tak free nahi hoon": the not stands beside the free
  const notFree = seq.some((t, i) => t.c === 'no' && [seq[i - 1], seq[i + 1]].some((x) => x?.c === 'cue' && x.free));
  // "busy till 5" is not before 5. "Busy after 5" and "busy, after 5" look the same: asked, never guessed
  const busyTill = has('busy') && seq.some((t) => t.c === 'before' && t.till);
  if (has('busy') && !busyTill && !has('now') && !cue && !asks) return null;
  seq = seq.filter((t) => t.c !== 'cue' && t.c !== 'ko' && t.c !== 'busy' && t.c !== 'now');
  if (busyTill) {
    const i = seq.findIndex((t) => t.c === 'before');
    if (seq.filter((t) => t.c === 'after' || t.c === 'before' || t.c === 'no').length !== 1) return null;
    seq = seq.map((t, j): Tok => (j === i ? { c: 'after' } : t));
  }
  if ((seq.length === 0) || days() > 1) return null;
  // "not today", "aaj nahi": from tomorrow on. "Not before Monday": from that day on. "After tomorrow": the day after it
  const words = seq.map((t) => t.c).join(' ');
  if (seq.length === 2 && ((words === 'no day' && isToday(seq[1]) && (seq[0] as { w: string }).w !== 'no') || (words === 'day no' && isToday(seq[0])))) {
    return { later: true, day: 1, rel: false, from: OPEN, to: CLOSE, at: null, not: null, bare: false, openHour: false };
  }
  // the day
  let day: number | null = null;
  let rel = false;
  const weekday = seq.some((t) => t.c === 'wd');
  seq = seq.filter((t) => {
    if (t.c === 'day') { day = t.k; rel = t.k > 0; return false; }
    if (t.c === 'wd') { day = (t.wd - now.wd + 7) % 7; return false; }
    if (t.c === 'date') {
      const made = [now.y, now.y + 1].map((y) => Math.floor(Date.UTC(y, t.mo - 1, t.d) / DAY)).find((x) => x >= now.day);
      day = made === undefined || new Date(made * DAY).getUTCDate() !== t.d ? -1 : made - now.day;
      return false;
    }
    return true;
  });
  if (day === -1) return null;
  // "not before Saturday" on a Saturday is the next one
  if (day === 0 && weekday && /^(?:no before|before no)$/.test(seq.map((t) => t.c).join(' '))) day = 7;
  if (day !== null && day > 0) {
    const order = seq.filter((t) => t.c !== 'any').map((t) => t.c).join(' ');
    if (order === 'no before' || order === 'before no') return { later: true, day, rel, from: OPEN, to: CLOSE, at: null, not: null, bare: false, openHour: false };
    if (order === 'after') return { later: true, day: day + 1, rel, from: OPEN, to: CLOSE, at: null, not: null, bare: false, openHour: false };
  }
  // "subah mat karna", "not in the morning", "kal subah nahi": from 12:00 on (N90). Another part of the day: which time then
  // is not said
  if (seq.length === 2 && has('no') && has('part')) {
    const i = seq.findIndex((t) => t.c === 'part');
    if (!refusesPart(seq[i - 1], seq[i + 1])) return null;
    if ((seq[i] as { v: Part }).v !== 'morning') return day === null ? { ask: true } : null;
    return { day, rel, from: 12 * 60, to: CLOSE, at: null, not: null, bare: false, openHour: false };
  }
  if (seq.length === 0) return { day, rel, from: OPEN, to: CLOSE, at: null, not: null, bare: !cue && !ruledOut, openHour: false };
  const out: Shape = { day, rel, from: null, to: null, at: null, not: null, bare: false, openHour: false };
  // "after 1 hour", "10 min baad", "in 2 days"
  if (has('wait') || has('days')) {
    if (day !== null || seq.length !== 2 || !seq.some((t) => t.c === 'after')) return null;
    const x = seq.find((t) => t.c === 'wait' || t.c === 'days')!;
    if (x.c === 'days') return { ...out, day: x.n, from: OPEN, to: CLOSE };
    return x.c === 'wait' && x.min > 0 && x.min <= MAX_WAIT_MINUTES ? { wait: x.min } : null;
  }
  if (has('lunch')) return seq.filter((t) => t.c !== 'any').length === 2 && has('after') ? { ...out, from: 14 * 60, to: 17 * 60 } : null;
  if (has('any')) {
    seq = seq.filter((t) => t.c !== 'any');
    if (seq.length === 0) return { ...out, from: OPEN, to: CLOSE, bare: day === null && !cue };
  }
  // one part of the day
  let part: Part | null = null;
  const parts = seq.filter((t) => t.c === 'part');
  if (parts.length > 1) return null;
  if (parts.length === 1) part = (parts[0] as { v: Part }).v;
  const nums = seq.filter((t) => t.c === 'num').map((t) => (t as { v: Clock }).v);
  const no = seq.filter((t) => t.c === 'no').length;
  // relations, each with the number (or part) it belongs to; "please call after 5 not before" keeps the first
  const rels = seq.map((t, i) => ({ t, i })).filter((x) => x.t.c === 'after' || x.t.c === 'before');
  if (nums.length === 0) {
    if (part === null) return null;
    const [a, b] = PART_WINDOW[part];
    if (rels.length === 0 && no === 0 && seq.length === 1) return { ...out, from: a, to: b, bare: day === null && !cue };
    if (rels.length !== 1 || seq.length !== 2 + no || no > 1) return null;
    if (no === 1 && !notFree && !besideNo(seq, rels[0]!.i)) return null;
    const after = (rels[0]!.t.c === 'after') !== (no === 1);
    if (after) return { ...out, from: no === 1 ? a : Math.min(b, CLOSE), to: CLOSE };
    return { ...out, from: OPEN, to: a };
  }
  if (nums.length === 2) {
    const [x, y] = nums as [Clock, Clock];
    if (rels.length === 2) {
      // "don't call before 5:30 or after 8", "after 5 before 7"
      const kinds = rels.map((r) => r.t.c).join(' ');
      const rest = seq.length - 4 - no - (part === null ? 0 : 1) - seq.filter((t) => t.c === 'to').length;
      if (rest !== 0 || no > 1) return null;
      if (no === 1 && !(seq[0]!.c === 'no' && rels[0]!.i === 1)) return null;
      if (!(kinds === 'before after' && no === 1) && !(kinds === 'after before' && no === 0)) return null;
    } else if (rels.length !== 0 || no !== 0 || !(has('to') || has('between')) || seq.length > 3 + (has('between') && has('to') ? 1 : 0) + (part === null ? 0 : 1)) return null;
    const first = x.mer === null && y.mer !== null ? { ...x, mer: y.mer } : x;
    let a = minutesOf(first, part, false);
    let b = minutesOf(y, part, true);
    if (x.mer === null && y.mer !== null && (a === null || b === null || a >= b)) a = minutesOf(x, part, false);   // "11 to 1 pm"
    if (y.mer === 'am' && y.h === 12) b = 12 * 60;                                                                    // "10 to 12 am"
    if (a === null || b === null || a >= b) return null;
    if (a < OPEN || b > CLOSE) return null;
    const loose = x.mer === null && y.mer === null && part === null && day === null && !has('between') && rels.length === 0 && !(x.sure || y.sure);
    if ((loose || b - a >= 6 * 60) && !cue) out.bare = true;
    return { ...out, from: a, to: b };
  }
  if (nums.length !== 1) return null;
  const n = nums[0]!;
  const extra = part === null ? 0 : 1;
  if (rels.length === 0) {
    if (no > 0 || seq.length !== 1 + extra) return null;
    const v = minutesOf(n, part, false);
    if (v === null || (n.mer === null && n.h > 12 && n.m === 0 && !n.sure)) return null;
    return { ...out, at: v, bare: !n.sure && part === null && day === null && !cue };
  }
  if (no > 1) return null;
  let r = rels[0]!.t.c;
  if (rels.length === 2) {
    // "after 5 not before"
    const last = seq.slice(-2).map((t) => t.c).join(' ');
    if (r !== 'after' || last !== 'no before' || seq.length !== 4 + extra) return null;
  } else {
    if (rels.length !== 1 || seq.length !== 2 + no + extra) return null;
    if (no === 1 && !notFree && !besideNo(seq, rels[0]!.i)) return null;
    if (no === 1) r = r === 'after' ? 'before' : 'after';
  }
  const v = minutesOf(n, part, r === 'before');
  if (v === null || (n.mer === null && n.h > 12 && n.m === 0 && !n.sure)) return null;
  out.openHour = r === 'after' && n.mer === null && part === null && n.h >= 9 && n.h <= 12;
  if (out.openHour && no === 1) out.not = 'before';
  return r === 'after' ? { ...out, from: v, to: CLOSE } : { ...out, from: OPEN, to: v };
}
/** The "not" belongs to the relation: right before an English one ("not after 6"), right after a Hindi one ("6 ke baad nahi"). */
function besideNo(seq: readonly Tok[], rel: number): boolean {
  const next = seq[rel + 1]?.c;
  return next === 'num' || next === 'part' ? seq[rel - 1]?.c === 'no' : seq[rel + 1]?.c === 'no';
}
const WEEKEND = new RegExp('^(?:(?:please|sir|mam|maam|ok|okay|free|available|khali|call|me|mujhe|i|am|im|main|only|sirf|on|the|in|hi|pe|par|ko|karo|karna|kar|do|hoon|hai|will|be) )*'
  + 'weekends?(?: (?:please|sir|mam|maam|only|sirf|hi|pe|par|ko|mein|call|me|karo|karna|kar|do|free|available|khali|hoon|hai|rahunga|rahungi))*$');
/** The "no" belongs to the part of the day beside it: "not in the morning", "subah nahi", "morning not possible"; never "nahi, subah". */
function refusesPart(before: Tok | undefined, after: Tok | undefined): boolean {
  return (before?.c === 'no' && /^(?:not|dont|mat)$/.test(before.w)) || (after?.c === 'no' && /^(?:nahi|mat|not)$/.test(after.w));
}
function isToday(t: Tok | undefined): boolean {
  return t !== undefined && t.c === 'day' && t.k === 0;
}

const LEAD_IN = '(?:(?:sorry|no|nahi|sir|mam|maam|madam|ji|please|ok|okay|hi|hello|hey|but|haan|yes) )*';
/** They rule out today: "not today", "I can't talk today", "today is not possible", "aaj nahi ho payega". */
const NOT_TODAY = new RegExp(`^${LEAD_IN}(?:`
  + '(?:(?:i|we) )?(?:(?:am|im|will be) )?not (?:(?:possible|free|available|able to talk|able to take calls?) )?(?:for )?today'
  + '|(?:i )?(?:cant|cannot|can not|wont be able to) (?:talk|speak|do it|take (?:a |the |your )?calls?|attend(?: (?:a|the) call)?|pick (?:up )?(?:the )?calls?) today'
  + '|(?:do not|dont) (?:call|ring|phone)(?: me)? today'
  + '|today (?:(?:i|is|its|am|im|it) )*(?:not|cant|cannot|can not|wont)(?: (?:be|able|to|possible|free|available|talk|speak|do|it|work|me))*'
  + '|(?:main |mein )?aaj (?:(?:main|mein|to|toh|possible|free|available|baat|time|ke|liye|ho) )*(?:nahi|mat)(?: (?:hoga|hogi|ho|payega|paega|paayega|payegi|paunga|paungi|sakta|sakti|sakte|kar|karo|karna|karein|kijiye|possible|free|available|hoon|hai|baat|time|call|phone|please|ji|sir))*'
  + '|aaj (?:call|phone) (?:mat|nahi) (?:kar|karo|karna|karein|kijiye)'
  + '|today is (?:a )?(?:baad|difficult|busy) day(?: for me)?|aaj (?:ka din )?(?:rehne|rahne|chhod|chhor|chod) (?:do|dijiye)'
  + ')(?= |$)');
/** "I am busy today", "aaj busy hoon": from tomorrow on, unless they name a time ("busy today, call after 6" is today). */
const BUSY_TODAY = new RegExp(`^${LEAD_IN}(?:(?:(?:i|we) )?(?:(?:am|im|are) )?(?:(?:very|really|so|quite|too|bit|a|little) )*(?:busy|travelling|traveling) (?:for )?(?:the whole day )?today`
  + '|today (?:(?:i|we|am|im|is) )*(?:(?:very|really|so|quite|too|all day) )*(?:busy|travelling|traveling)|(?:main |mein )?aaj (?:(?:main|mein|bahut|thoda|kaafi|to|toh|poora|din) )*(?:busy|travel kar raha|travel kar rahi)(?: (?:hoon|hai|rahunga|rahungi))?)(?= |$)');
/** They rule out the morning. */
const NOT_MORNING = new RegExp(`^${LEAD_IN}(?:(?:do not|dont) (?:call|ring|phone) (?:me )?in the morning|(?:(?:i|we) )?(?:(?:am|im) )?not (?:(?:possible|free|available) )?in (?:the )?mornings?|no (?:calls?|phone calls?) in (?:the )?mornings?|(?:i )?(?:(?:am|im) )?busy in (?:the )?mornings?|mornings? (?:are|is) (?:not (?:good|ok|okay|possible|free|suitable)|busy|difficult|bad)(?: for me)?|(?:main )?(?:subah|morning mein) (?:main )?busy(?: (?:hoon|rehta|rehti|rahta|rahti|hota|hoti))*`
  + '|(?:subah|morning) (?:(?:mein|me|ko|ke|time|call|phone|main|free|possible|is) )*(?:nahi|mat|not possible|not)(?: (?:kar|karo|karna|kijiye|hai|hoon|hoga|possible|free))*)(?= |$)');
/** What stands behind it is why ("i have an exam", "ghar pe kaam hai"), not another refusal, a question or a word about the job. */
const REASON_START = /^(?:i|im|we|main|mein|mujhe|mera|meri|because|bcoz|coz|cause|as|kyunki|kyuki|busy|meeting|ghar|have|having|got|out|at|in|travelling|traveling|driving)$/;
const ILL_OR_AWAY = /\b(?:theek nahi|not (?:feeling )?(?:well|good)|unwell|not (?:in town|at home|free|available)|ghar pe nahi|ghar par nahi|free nahi|time nahi)\b/g;
const NO_REASON = /\b(?:not|no|nahi|mat|dont|cant|cannot|wont|never|again|kabhi|interested|interest|chahiye|want|looking|calling|kya|what|which|where|when|how|why|who|kab|kitn\w*|kaun|kahan)\b/;
function isReason(rest: readonly string[], text: string): boolean {
  if (rest.length > 14 || !(REASON_START.test(rest[0]!) || /[,.;!\u0964]\s*\S/.test(text))) return false;
  return !NO_REASON.test(rest.join(' ').replace(ILL_OR_AWAY, ' ')) && !rest.some((t) => t !== 'interview' && OTHER_TOPIC.has(t));
}
/** It stands behind something they ruled out, so it is their wish without our question too. */
function withoutBare(wish: TimeWish): TimeWish {
  const sure = { ...wish };
  if ('bare' in sure) delete sure.bare;
  return sure;
}
const SAYS_TIME: ReadonlySet<string> = new Set(['num', 'day', 'wd', 'date', 'part', 'any', 'wait', 'days', 'after', 'before', 'lunch']);

/**
 * "Not today, I am travelling", "aaj nahi, kal shaam ko", "not in the morning, evening is fine": the part they rule out is
 * read off, and what follows it is why, or their time. Null: no such sentence, the grammar below has it.
 */
function ruledOutFirst(words: readonly string[], text: string, now: Now, nowIso: string): TimeWish | null {
  const line = words.join(' ');
  const busy = BUSY_TODAY.exec(line);
  if (busy !== null) {
    const rest = line.slice(busy[0].length).split(' ').filter((t) => t !== '');
    const said = tokensOf(rest).filter((t) => typeof t === 'object' && SAYS_TIME.has(t.c)) as Tok[];
    // "busy today, call tomorrow"; with an hour it may be one of today, and the grammar below reads it
    if (said.length > 0) {
      const own = said.every((t) => (t.c === 'day' && t.k > 0) || t.c === 'wd' || t.c === 'date') ? readTimeWish(rest.join(' '), nowIso) : NONE;
      return own.k === 'none' ? null : withoutBare(own);
    }
    return rest.every((t) => FILLER.has(t)) || isReason(rest, text) ? { k: 'win', from: slotAt(instant(now.day + 1, OPEN)), to: slotAt(instant(now.day + 1, CLOSE)) } : NONE;
  }
  const today = NOT_TODAY.exec(line);
  const head = today ?? NOT_MORNING.exec(line);
  if (head === null) return null;
  const rest = line.slice(head[0].length).split(' ').filter((t) => t !== '');
  const alone = (): TimeWish => (today !== null
    ? { k: 'win', from: slotAt(instant(now.day + 1, OPEN)), to: slotAt(instant(now.day + 1, CLOSE)) } : readTimeWish('not in the morning', nowIso));
  if (rest.every((t) => FILLER.has(t))) return today !== null || line !== 'not in the morning' ? alone() : null;
  const times = tokensOf(rest).filter((t) => typeof t === 'object' && SAYS_TIME.has(t.c)) as Tok[];
  if (times.length === 0) return isReason(rest, text) ? alone() : NONE;
  if (today === null && times.every((t) => t.c === 'day' || t.c === 'wd' || t.c === 'date')) return null;   // "not in the morning tomorrow"
  if (NO_REASON.test(rest.join(' ')) || rest.some((t) => t !== 'interview' && OTHER_TOPIC.has(t))) return null;
  const own = readTimeWish(rest.join(' '), nowIso);
  if (today === null) return own.k === 'none' ? null : withoutBare(own);
  // their time, when it is on another day; "not today, after 6" does not say which day
  const first = slotAt(instant(now.day + 1, OPEN));
  if (own.k === 'refused' || (own.k === 'win' && own.from >= first) || (own.k === 'at' && own.slot >= first && times.some((t) => t.c !== 'num' && t.c !== 'part'))) {
    return withoutBare(own);
  }
  return { k: 'ask', hold: first };
}

const CALL_WORD = /\b(?:calls?|ring|phone|talk|speak|baat)\b/;
/** What they can do at work, an hour somebody asks for, what they did, how old they are: no wish about a call (N103). */
const CAN_WORK = /\b(?:can|cant|cannot|could|able to|available (?:to|for)|ready (?:to|for)|willing to) (?:(?:i|we|not|do|the|a|any) )*(?:work|job|duty|kaam)\b|\b(?:kaam|work|job|duty) (?:bhi )?(?:kar(?:ne)? )?(?:sakta|sakti|sakte|sakunga|sakungi|paunga|paungi)\b|\bkitne baje\b/;
const I_DID = /\b(?:i|we)\s+(?:reached|came|went|left|got|returned|slept|woke|finished|completed)\b[^.,;!?\n]*\b(?:after|before|by|at|around)\s+\d/i;
const MY_AGE = /\b(?:am|im|be|turn|turning|turned) (?:1[6-9]|[2-6]\d)\b(?! (?:min|hour|ghante|am|pm|baje|to|days?|din|\d))/;
function notAboutACall(line: string, text: string): boolean {
  if (CALL_WORD.test(line)) return false;
  return CAN_WORK.test(line) || (!/\b(?:free|available|busy|meeting)\b/.test(line) && (MY_AGE.test(line) || (I_DID.test(text) && !/\bwill\b/.test(line))));
}

/** "Busy now, 5 to 6 is good", "in office, 6 to 7 pm": a comma before the hours, or such a word after them: the time they want (N112). */
const BUSY_THEN_WISH = new RegExp(`\\b(?:${[...BUSY].join('|')})\\b[^\\d,]*,(?!\\s*from\\b)[^\\d]*\\d`, 'i');
const WISH_WORD = /\d.*\b(?:good|ok|okay|works|fine|please|theek)\b/;
/**
 * "In a meeting from 3 to 4", "busy 4 to 6", "I work from 9 to 6": why they cannot talk, never the window for the call
 * (N103). Not before its end when that is today; on another day, or over already, only the question. Null: no such sentence.
 */
function busyRange(toks: readonly (Tok | string)[], words: readonly string[], now: Now): TimeWish | null {
  const is = (c: Tok['c']): boolean => toks.some((t) => typeof t === 'object' && t.c === c);
  const line = words.join(' ');
  const cue = is('cue') && !/^(?!.*\b(?:calls?|ring|phone)\b).*\d.* (?:then|phir|fir) .*\bfree\b/.test(line);   // "busy from 3 to 4, then free"
  if (!is('busy') || cue || is('no') || is('after') || is('before') || words.some((t) => /^(?:karo|karna|kariye|kijiye|karlo|kardo)$/.test(t))) return null;
  if (/\b(?:timings?|time|hour)\b/.test(line) && !/\b(?:i|im|my|main|mera|meri|mere|mujhe)\b/.test(line)) return null;   // the office's hours
  const at = toks.flatMap((t, i) => (typeof t === 'object' && t.c === 'num' ? [i] : []));
  if (at.length !== 2 || at[1]! - at[0]! < 2 || toks.filter((t) => typeof t === 'string' && t !== 'and').length > 4) return null;
  if (!toks.slice(at[0]! + 1, at[1]!).every((t) => t === 'and' || (typeof t === 'object' && t.c === 'to'))) return null;
  if (toks.some((t) => typeof t === 'object' && (t.c === 'wd' || t.c === 'date' || (t.c === 'day' && t.k > 0)))) return { k: 'ask' };
  const part = toks.find((t) => typeof t === 'object' && t.c === 'part') as { v: Part } | undefined;
  const end = minutesOf((toks[at[1]!] as { v: Clock }).v, part?.v ?? null, true);
  return end === null || end <= now.min ? { k: 'ask' } : { k: 'ask', hold: slotAt(upTo(instant(now.day, Math.min(end, CLOSE)), BOOK_SLOT_MINUTES)) };
}

/** In a sentence about a call that cannot be read: the time today they surely want to wait for, in minutes of the day (N103). */
function surelyLater(toks: readonly (Tok | string)[], now: Now): number {
  const is = (c: Tok['c']): boolean => toks.some((t) => typeof t === 'object' && t.c === c);
  if (is('no') || is('day') || is('wd') || is('date') || is('days') || (is('busy') && toks.some((t) => typeof t === 'object' && t.c === 'cue' && t.free))) return 0;
  let sure = 0;
  toks.forEach((t, i) => {
    if (typeof t !== 'object' || !(t.c === 'after' || (t.c === 'before' && t.till && is('busy')))) return;
    const near = [toks[i + 1], toks[i - 1]].find((x) => typeof x === 'object' && x.c === 'num') as { v: Clock } | undefined;
    const v = near === undefined ? null : minutesOf(near.v, null, t.c === 'before');
    if (v !== null && v > now.min && v <= CLOSE) sure = Math.max(sure, v);
  });
  return sure;
}

/** Does it read like a before or after sentence about a call, with a number or a length of time in it? */
function unreadWish(all: readonly (Tok | string)[], question: boolean): boolean {
  if (question || all.length > 16) return false;
  if (all.some((t) => typeof t === 'string' && OTHER_TOPIC.has(t))) return false;
  const is = (c: Tok['c']): boolean => all.some((t) => typeof t === 'object' && t.c === c);
  // it refuses calls and the time is not clear: that stays the STOP question
  if (is('no') && all.some((t) => typeof t === 'object' && t.c === 'cue' && !t.free)) return false;
  if (!(is('after') || is('before')) || !(is('num') || is('wait') || (is('busy') && !is('now')))) return false;
  const unknown = all.filter((t) => typeof t === 'string').length;
  return is('cue') || unknown <= 2;
}

/** A question that asks for a call ("can you call after 6?"), and not one about the job ("is it 9 to 6?"). */
const ASKS_FOR_CALL = /^(?:(?:hi|hello|hey|sir|mam|maam|madam|ok|okay|please|yes|so) )*(?:can|could|will|would) (?:you|u|we) (?:please )?(?:call|talk|ring|phone)\b/;
const GREETING = /^((?:hi|hello|hey|very|sir|mam|maam|madam|ok|okay|thanks|thank|you|bye|yes) )*(?:good|shubh|happy) (?:morning|afternoon|evening|night|day|noon)\b(?: (?:sir|mam|maam|madam|ji|to|you|all|team|dear))*\s*/;

/**
 * What a message says about WHEN to call. `text` is the whole message, `nowIso` the caller's clock. Reads nothing in a
 * message the strict reader reads (the caller asks that one first).
 */
export function readTimeWish(text: unknown, nowIso: string): TimeWish {
  try {
    if (typeof text !== 'string') return NONE;
    const ms = Date.parse(nowIso);
    if (!Number.isFinite(ms)) return NONE;
    const now = nowOf(ms);
    let words = wordsOf(text, now.min);
    if (words === null) return NONE;
    // "Not now, after 6", "abhi nahi, shaam ko": the first half only says why
    const later = /^(?:(?:sorry|sir|mam|maam) )*(?:not (?:right )?now|abhi nahi|cant (?:talk |speak |call )?(?:right )?now|cannot (?:talk |speak )?(?:right )?now) (?=\S)/.exec(words.join(' '));
    if (later !== null) words = words.join(' ').slice(later[0].length).split(' ');
    if (/^(?:(?:please|ok|okay|sir|mam|maam|busy|now|abhi|me|call|phone) )*(?:later|baad mein|thodi der (?:mein|baad|baad mein)|kuch der (?:mein|baad)|after (?:some|a|a little) ?time|in (?:some|a little) time)(?: (?:call|me|phone|karo|karna|kar|do|dena|please|sir|mam|maam|baat|karte|karenge|hain|hai))*$/.test(words.join(' '))) return { k: 'ask' };
    if (/\b(?:i|main|mein) (?:will|ll|shall|can|would) (?:call|ring|phone)\b|\bill call\b|\bnot only\b/.test(words.join(' '))) return NONE;
    if (/\b(?:hour|ghante|min) (?:(?:of|ki|ka|long) )?(?:training|course|session|round|test|travel)\b/.test(words.join(' '))) return NONE;   // how long something is
    if (words.some((x) => x === 'stop' || x === 'never' || x === 'unsubscribe' || x === 'goodmorning')) return NONE;
    if (notAboutACall(words.join(' '), text)) return NONE;
    const question = /[?？]/.test(text);
    // "dont call me for the next 3 days", "not free for 2-3 days": the same as "after 3 days"
    const off = question ? null : daysOff(words);
    if (off !== null) return readTimeWish(`after ${off} days`, nowIso);
    const out = question ? null : ruledOutFirst(words, text, now, nowIso);
    if (out !== null) return out;
    if (question && !ASKS_FOR_CALL.test(words.join(' '))) return NONE;
    if (/^(is|was|are|do|does|did|kya|what|when|which|how|kab|kitne)$/.test(words[0]!) || words.includes('kya')) return NONE;
    // a greeting is never a time; what follows it may be
    const line = `${words.join(' ')} `;
    const hello = GREETING.exec(line);
    if (hello !== null) {
      words = line.slice(hello[0].length).split(' ').filter((t) => t !== '');
      if (words.length === 0) return NONE;
    }
    // "No, after 6", "nahi 6 ke baad": the no answers us, the rest is the wish. "No calls after 6" is one sentence
    if (/^(no|nahi|na|nope)$/.test(words[0]!) && !/^(calls?|phone|ring)$/.test(words[1] ?? '') && words.length > 1) words = words.slice(1);
    // "Don't call. After 6 ..." is two sentences: what refuses calls is never joined to what follows it
    if (/\b(dont|not|mat)\b/.test(words.join(' ')) && /[a-z\u0900-\u097F]\s*[.,;!?।]+\s*\S/iu.test(text.replace(/\b([ap])\.\s?m\b\.?/gi, '$1m'))
        && later === null && !/^\s*(not today|(today|aaj) (is )?(not|nahi))\b/i.test(text)) return unreadWish(tokensOf(words), question) ? { k: 'ask' } : NONE;
    // "weekend only": from Saturday, when today is Monday to Friday. The word alone counts only after our own question
    const line2 = words.join(' ');
    if (WEEKEND.test(line2)) {
      if (now.wd === 0 || now.wd === 6) return NONE;
      const k = 6 - now.wd;
      const alone = /\b(only|sirf|hi|call|free|available|khali)\b/.test(line2) ? {} : { bare: true as const };
      return k > BOOK_DAYS_AHEAD ? { k: 'refused', why: 'too_far', hold: slotAt(instant(now.day + k, OPEN)), ...alone }
        : { k: 'win', from: slotAt(instant(now.day + k, OPEN)), to: slotAt(instant(now.day + k, CLOSE)), ...alone };
    }
    const toks = tokensOf(words.filter((x) => !(question && (x === 'will' || x === 'would' || x === 'u'))));
    if (toks.some((t) => typeof t === 'string' && OTHER_TOPIC.has(t))) return NONE;
    const busy = busyRange(toks, words, now);
    // "busy now, 5 to 6 is good": the hours alone are the wish; hours that cannot be read stay why they cannot talk
    if (busy !== null && !(BUSY_THEN_WISH.test(text) || WISH_WORD.test(words.join(' ')))) return busy;
    const shape = shapeOf(busy === null ? toks : toks.filter((t) => typeof t === 'string' || (t.c !== 'busy' && t.c !== 'now')), now, words.some((x) => /^(karo|karna|kar|karlo|kardo|krna|kro|krdo|kariye|kijiye|dijiye|talk|baat)$/.test(x)));
    if (shape === null) {
      if (busy !== null) return busy;
      if (!unreadWish(toks, question)) return NONE;
      // with a word we do not know: the time or the length of time they said, not our two hours. Of several the longest
      const waits = toks.filter((t) => typeof t === 'object' && t.c === 'wait') as Array<{ min: number }>;
      const min = toks.some((t) => typeof t === 'object' && t.c === 'after') ? Math.max(0, ...waits.map((x) => x.min)) : 0;
      const sure = surelyLater(toks, now);
      const until = Math.max(min > 0 && min <= MAX_WAIT_MINUTES ? ms + min * MINUTE : 0, sure > 0 ? instant(now.day, sure) : 0);
      return until > 0 ? { k: 'ask', hold: slotAt(upTo(until, BOOK_SLOT_MINUTES)) } : { k: 'ask' };
    }

    if ('ask' in shape) return words.includes('possible') ? NONE : { k: 'ask' };   // "evening is not possible" answers us
    if ('wait' in shape) {
      // "after 1 hour": not before that, and the first time offered is exactly that
      const start = Math.max(shape.wait, BOOK_LEAD_MINUTES) * MINUTE + now.ms;
      const one = oneTime(start, now);
      if ('slot' in one) return { k: 'win', from: one.slot, to: slotAt(instant(nowOf(upTo(start, BOOK_SLOT_MINUTES)).day, CLOSE)) };
      return one.why === 'too_far' ? { k: 'refused', why: one.why } : { k: 'refused', why: one.why, hold: slotAt(upTo(start, BOOK_SLOT_MINUTES)) };
    }
    const bare = shape.bare && busy === null ? { bare: true as const } : {};
    // between midnight and 5 AM "kal" may be the coming morning: never guess. Not before that hour today is sure
    const guess = shape.rel && shape.day === 1 && now.min < 5 * 60;
    if (shape.at !== null) {
      if (guess) return NONE;
      const k = shape.day ?? 0;
      let one = oneTime(instant(now.day + k, shape.at), now);
      if ('why' in one && one.why === 'past' && shape.day === null) one = oneTime(instant(now.day + 1, shape.at), now);
      return 'slot' in one ? { k: 'at', slot: one.slot, ...bare } : { k: 'refused', why: one.why, ...bare };
    }
    const from = shape.from!;
    const to = shape.to!;
    if (guess) return from > OPEN ? { k: 'ask', hold: slotAt(instant(now.day, Math.min(from, CLOSE))) } : { k: 'ask' };
    const late = { k: 'refused' as const, why: 'out_of_hours' as const, ...bare };
    if (from >= CLOSE || (from > LAST && to === CLOSE)) return { ...late, hold: slotAt(instant(now.day + (shape.day ?? 0), CLOSE)) };
    if (to <= OPEN) return late;
    // "after 10" at 2 PM is 10 PM, not "any time from now"; "after 12" could be either
    if (shape.day === null && shape.openHour && to === CLOSE && from < now.min) {
      return from >= 12 * 60 || shape.not === 'before' ? { k: 'ask' } : { ...late, hold: slotAt(instant(now.day, CLOSE)) };
    }
    let k = shape.day ?? 0;
    if (instant(now.day + k, Math.min(to, LAST + 1)) <= now.ms + BOOK_LEAD_MINUTES * MINUTE) {
      if (shape.day !== null) return { k: 'refused', why: 'past', ...bare };
      k = 1;
    }
    if (k > BOOK_DAYS_AHEAD) {
      return { k: 'refused', why: 'too_far', ...(shape.later === true ? { hold: slotAt(instant(now.day + Math.min(k, HOLD_DAYS), OPEN)) } : {}), ...bare };
    }
    // whole quarter hours, as every call time is: the start later, the end earlier
    const step = BOOK_SLOT_MINUTES;
    const a = Math.ceil(Math.max(from, OPEN) / step) * step;
    const b = Math.floor(to / step) * step;
    if (a >= b) return NONE;
    const to_ = slotAt(instant(now.day + k, b));
    // beside a busy word the range may be the meeting (N128): its times are offered, an ordinary call waits for its end
    return { k: 'win', from: slotAt(instant(now.day + k, a)), to: to_, ...(busy === null ? {} : { hold: to_ }), ...bare };
  } catch {
    return NONE;
  }
}

const NO_CALL_TODAY = new RegExp(`^${LEAD_IN}(?:mujhe )?(?:call|phone) (?:mat|nahi) (?:kar|karo|karna|karein|kijiye) aaj(?= |$)`);
const TWO_DAYS = /(?<![\p{L}\p{M}\p{N}])(?:and|aur|or|ya|nor|both|dono|और|या|दोनों)(?![\p{L}\p{M}\p{N}])|[&+/]/u;
/**
 * "Call mat karna aaj, kal subah karna", "don't call today, call tomorrow morning": no call today and one on another day. It has
 * a STOP phrase in it and is none. Null when they ask for no such call, or refuse more than today.
 */
export function callOtherDay(text: string, nowIso: string): Extract<TimeWish, { k: 'win' | 'at' }> | null {
  const ms = Date.parse(nowIso);
  const line = !Number.isFinite(ms) || /[?？]/.test(text) ? undefined : wordsOf(text, nowOf(ms).min)?.join(' ');
  const head = line === undefined ? null : NO_CALL_TODAY.exec(line) ?? NOT_TODAY.exec(line);
  // "today and tomorrow", "aaj aur kal": both days are refused
  if (head === null || TWO_DAYS.test(text.normalize('NFC').toLowerCase())) return null;
  const rest = line!.slice(head[0].length);
  // a call is asked for in so many words ("kal karna", "call tomorrow"), and not one they make themselves
  if (!/\b(?:call|phone|karo|karna|karein|kijiye|kar (?:do|lo|lena|dena|dijiye|lijiye))\b/.test(rest) || NO_REASON.test(rest)
    || /\b(?:na|stop|band|kabhi|main|khud|i|we|will|my|mera|meri|karunga|karungi|karenge)\b/.test(rest)) return null;
  const wish = readTimeWish(rest.trim(), nowIso);
  if (wish.k !== 'win' && wish.k !== 'at') return null;
  return (wish.k === 'win' ? wish.from : wish.slot) >= slotAt(instant(nowOf(ms).day + 1, OPEN)) ? wish : null;
}

/** A refusal of calls that ends: "don't call me for the next 3 days". Null: none, or more days ahead than a call can be offered. */
export function noCallUntil(text: string, nowIso: string): Extract<TimeWish, { k: 'win' }> | null {
  const ms = Date.parse(nowIso);
  const words = !Number.isFinite(ms) || /[?？]/.test(text) ? null : wordsOf(text, nowOf(ms).min);
  if (words === null || words.some((x) => x === 'stop' || x === 'never') || daysOff(words) === null) return null;
  const wish = readTimeWish(text, nowIso);
  return wish.k === 'win' ? wish : null;
}
