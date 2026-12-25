/**
 * whatsapp/book-time.ts: the strict call-time reader of "book a call time" (M063, spec 4).
 *
 * The time of a booked call is decided by CODE, never by the model. This reader accepts one closed
 * grammar for a WHOLE message ("today 5 pm", "kal subah 11 baje", "17:30", "friday 3:30 pm"); every
 * other message reads as `none` (the caller then sends the pick list, never a guess). A time it does
 * read is only ever ASKED back ("Shall I call you on <day> at <time>?"); only the candidate's own
 * "Yes, call then" tap books it, and SQL checks the slot again then.
 *
 * Grammar (non-filler tokens): [DAY] [PART] NUM [MER | BAJE] [DAY], at most one DAY, exactly one NUM.
 * Anything else (a second number, before / after / till / by / half / past / in / min / hours, dates,
 * month names, Hinglish day names, a question mark, Devanagari words, ...) reads as `none`.
 *
 * "now" comes only from `nowIso` (the caller's clock); the same instant goes to SQL as `p_now`.
 * IST = UTC + 05:30, fixed (no daylight saving, no time-zone library).
 *
 * Pure: no I/O, no Date.now, never throws, never logs.
 */

export type BookRefusal = 'past' | 'too_soon' | 'too_far' | 'out_of_hours';
export type BookTimeRead =
  | { kind: 'at'; slot: string /* IST wall time YYYYMMDDHHMI, minute 00/15/30/45 */; rounded: boolean }
  | { kind: 'refused'; why: BookRefusal }
  | { kind: 'none' };

export const BOOK_SLOT_MINUTES = 15;
export const BOOK_LEAD_MINUTES = 15;
export const BOOK_DAYS_AHEAD = 3;
export const BOOK_FIRST_START = '09:00';
export const BOOK_LAST_START = '20:45';
/** The pick-list times of each day; equal to 0246's `whatsapp_book_grid()` (pinned by a test). */
export const BOOK_GRID: readonly string[] = Object.freeze(['09:30', '11:00', '12:30', '14:00', '15:30', '17:00', '18:30', '20:00']);

const IST_OFFSET_MS = 330 * 60_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const FIRST_START_MIN = 9 * 60;
const LAST_START_MIN = 20 * 60 + 45;
const MAX_INPUT = 200;
const MAX_TOKENS = 12;
const MAX_LIST_ROWS = 10;

const NONE: BookTimeRead = Object.freeze({ kind: 'none' }) as BookTimeRead;

const WEEKDAYS3 = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

// ── IST helpers ──────────────────────────────────────────────────────────────────────────────────

/** The IST wall fields of an instant (ms since epoch). */
function istFields(ms: number): { y: number; mo: number; d: number; h: number; mi: number; wd: number; day: number } {
  const w = new Date(ms + IST_OFFSET_MS);
  return {
    y: w.getUTCFullYear(),
    mo: w.getUTCMonth() + 1,
    d: w.getUTCDate(),
    h: w.getUTCHours(),
    mi: w.getUTCMinutes(),
    wd: w.getUTCDay(),
    // Days since the epoch of the IST calendar date (for "d0 + k" arithmetic).
    day: Math.floor((ms + IST_OFFSET_MS) / DAY_MS),
  };
}

/** The UTC instant (ms) of IST calendar day `day` (days since the epoch) at hh:mm. */
function istInstant(day: number, hh: number, mm: number): number {
  return day * DAY_MS + hh * 60 * MINUTE_MS + mm * MINUTE_MS - IST_OFFSET_MS;
}

const pad = (n: number, w: number): string => String(n).padStart(w, '0');

/** UTC instant -> IST wall `YYYYMMDDHHMI`. */
export function slotOf(at: Date): string {
  const f = istFields(at.getTime());
  return `${pad(f.y, 4)}${pad(f.mo, 2)}${pad(f.d, 2)}${pad(f.h, 2)}${pad(f.mi, 2)}`;
}

/** IST wall `YYYYMMDDHHMI` -> UTC instant; null unless a real date and time (any minute). */
export function slotInstant(slot: string): Date | null {
  try {
    if (typeof slot !== 'string' || !/^\d{12}$/.test(slot)) return null;
    const y = Number(slot.slice(0, 4));
    const mo = Number(slot.slice(4, 6));
    const d = Number(slot.slice(6, 8));
    const h = Number(slot.slice(8, 10));
    const mi = Number(slot.slice(10, 12));
    if (y < 1970 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
    const ms = Date.UTC(y, mo - 1, d, h, mi) - IST_OFFSET_MS;
    if (!Number.isFinite(ms)) return null;
    const at = new Date(ms);
    // Round trip: 20260231... (no such day) rolls over and fails here.
    return slotOf(at) === slot ? at : null;
  } catch {
    return null;
  }
}

/** 'Fri 25 Dec' (weekday 3 letters, day without zero, month 3 letters); '' for a bad slot. */
export function slotDayLabel(slot: string): string {
  const at = slotInstant(slot);
  if (at === null) return '';
  const f = istFields(at.getTime());
  return `${WEEKDAYS3[f.wd]} ${f.d} ${MONTHS3[f.mo - 1]}`;
}

/** '11 AM', '3:30 PM', '12 PM', '12:15 AM'; '' for a bad slot. */
export function slotTimeLabel(slot: string): string {
  const at = slotInstant(slot);
  if (at === null) return '';
  const f = istFields(at.getTime());
  const h12 = f.h % 12 === 0 ? 12 : f.h % 12;
  const suffix = f.h < 12 ? 'AM' : 'PM';
  return f.mi === 0 ? `${h12} ${suffix}` : `${h12}:${pad(f.mi, 2)} ${suffix}`;
}

/** True for a real slot on a quarter hour (minute 00, 15, 30 or 45). */
export function isQuarterSlot(slot: unknown): slot is string {
  if (typeof slot !== 'string' || slotInstant(slot) === null) return false;
  return Number(slot.slice(10, 12)) % BOOK_SLOT_MINUTES === 0;
}

/**
 * The list rows of a `bklist*_<d0>_<hex8>` code: bit i = k * 8 + g is day d0 + k at BOOK_GRID[g].
 * Slots in time order; null for 0 bits, more than 10 bits, or a bad d0 / hex.
 */
export function listSlots(d0: string, hex8: string): string[] | null {
  try {
    if (typeof d0 !== 'string' || !/^\d{8}$/.test(d0) || typeof hex8 !== 'string' || !/^[0-9a-f]{8}$/.test(hex8)) return null;
    const base = slotInstant(`${d0}0000`);
    if (base === null) return null;
    const day0 = istFields(base.getTime()).day;
    const mask = Number.parseInt(hex8, 16);
    if (!Number.isInteger(mask) || mask <= 0) return null;
    const out: string[] = [];
    for (let i = 0; i < 32; i += 1) {
      if (Math.floor(mask / 2 ** i) % 2 !== 1) continue;
      const k = Math.floor(i / 8);
      const g = i % 8;
      const [hh, mm] = BOOK_GRID[g]!.split(':').map(Number) as [number, number];
      out.push(slotOf(new Date(istInstant(day0 + k, hh, mm))));
    }
    return out.length === 0 || out.length > MAX_LIST_ROWS ? null : out;
  } catch {
    return null;
  }
}

// ── the reader ───────────────────────────────────────────────────────────────────────────────────

const FILLER = new Set([
  'call', 'me', 'please', 'pls', 'plz', 'kindly', 'you', 'can', 'could', 'ring', 'phone', 'at', 'on', 'around',
  'mujhe', 'karo', 'karna', 'kar', 'dena', 'lena', 'ko', 'pe', 'par', 'is', 'fine', 'good', 'ok', 'okay', 'works',
  'theek', 'hai', 'chalega', 'then', 'thanks', 'thank', 'ji', 'haan', 'yes', 'sure', 'hi', 'hello', 'the',
]);

const SPELLING: Readonly<Record<string, string>> = Object.freeze({
  tmrw: 'tomorrow', tmr: 'tomorrow', tomorow: 'tomorrow', tommorow: 'tomorrow', tomorrw: 'tomorrow',
  parson: 'parso',
  subha: 'subah', subeh: 'subah',
  sham: 'shaam',
  dopehar: 'dopahar', dophar: 'dopahar',
  bje: 'baje', baj: 'baje', baaje: 'baje',
});

/** The day words: an offset from d0, or a weekday (0 = Sunday). `rel` = a relative future word (R7). */
type DayWord = { kind: 'offset'; k: number; rel: boolean } | { kind: 'weekday'; wd: number };
const DAY_AFTER_TOMORROW = '\u0000dat';
const DAYS: ReadonlyMap<string, DayWord> = new Map<string, DayWord>([
  ['today', { kind: 'offset', k: 0, rel: false }],
  ['aaj', { kind: 'offset', k: 0, rel: false }],
  ['tomorrow', { kind: 'offset', k: 1, rel: true }],
  ['kal', { kind: 'offset', k: 1, rel: true }],
  ['parso', { kind: 'offset', k: 2, rel: true }],
  [DAY_AFTER_TOMORROW, { kind: 'offset', k: 2, rel: true }],
  ['sunday', { kind: 'weekday', wd: 0 }], ['sun', { kind: 'weekday', wd: 0 }],
  ['monday', { kind: 'weekday', wd: 1 }], ['mon', { kind: 'weekday', wd: 1 }],
  ['tuesday', { kind: 'weekday', wd: 2 }], ['tue', { kind: 'weekday', wd: 2 }], ['tues', { kind: 'weekday', wd: 2 }],
  ['wednesday', { kind: 'weekday', wd: 3 }], ['wed', { kind: 'weekday', wd: 3 }],
  ['thursday', { kind: 'weekday', wd: 4 }], ['thu', { kind: 'weekday', wd: 4 }], ['thur', { kind: 'weekday', wd: 4 }],
  ['thurs', { kind: 'weekday', wd: 4 }],
  ['friday', { kind: 'weekday', wd: 5 }], ['fri', { kind: 'weekday', wd: 5 }],
  ['saturday', { kind: 'weekday', wd: 6 }], ['sat', { kind: 'weekday', wd: 6 }],
]);

type Part = 'morning' | 'afternoon' | 'evening' | 'night';
const PARTS: ReadonlyMap<string, Part> = new Map<string, Part>([
  ['morning', 'morning'], ['subah', 'morning'],
  ['afternoon', 'afternoon'], ['dopahar', 'afternoon'],
  ['evening', 'evening'], ['shaam', 'evening'],
  ['night', 'night'], ['raat', 'night'],
]);

const NUM = /^(\d{1,2})(?:([:.])(\d{2}))?$/;

type Token =
  | { c: 'day'; v: DayWord }
  | { c: 'part'; v: Part }
  | { c: 'mer'; v: 'am' | 'pm' }
  | { c: 'baje' }
  | { c: 'num'; h: number; m: number; sep: ':' | '.' | null; hourDigits: number };

/** Normalised tokens, or null when the message is out of the grammar's alphabet. */
function tokensOf(text: string): string[] | null {
  if (text.length === 0 || text.length > MAX_INPUT || text.includes('?')) return null;
  // Review M1: a space other than the ASCII space (NBSP, thin, ideographic, tab, newline) or an invisible
  // format character (zero-width space, joiners, direction marks) is out of the grammar. Checked before NFKC,
  // which would turn some of them into a plain space.
  if (/[^\S ]|\p{Cf}/u.test(text)) return null;
  let s = text.normalize('NFKC').toLowerCase();
  if (s.includes('?')) return null;
  // Devanagari digits to ASCII; any other Devanagari character is out of the grammar.
  s = s.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966));
  if (/[ऀ-ॿ]/.test(s)) return null;
  s = s.replace(/(?<![a-z])([ap])\.m\.?(?![a-z])/g, '$1m');
  s = s.replace(/(?<![a-z])([ap]m)\.(?!\d)/g, '$1');
  s = s.replace(/['`‘’‛ʼ´]/g, '');
  // Review M1: the grammar's whole alphabet. Any other character (another script, an emoji, a symbol such as
  // ❌ 👎 ≠ ~ + -, a question mark of another script) could carry a day word or a "no" the grammar cannot
  // read, so the whole message is out of the grammar and the caller sends the pick list.
  if (/[^a-z0-9:., !]/.test(s)) return null;
  s = s.replace(/[^a-z0-9:.]/g, ' ');
  s = s.replace(/(?<!\d)[:.]|[:.](?!\d)/g, ' ');
  s = s.replace(/(\d)([a-z])/g, '$1 $2').replace(/([a-z])(\d)/g, '$1 $2');
  const raw = s.split(' ').filter((t) => t !== '');
  if (raw.length === 0 || raw.length > MAX_TOKENS) return null;
  const spelled = raw.map((t) => SPELLING[t] ?? t);
  // The one 3-token phrase.
  const out: string[] = [];
  for (let i = 0; i < spelled.length; i += 1) {
    if (spelled[i] === 'day' && spelled[i + 1] === 'after' && spelled[i + 2] === 'tomorrow') {
      out.push(DAY_AFTER_TOMORROW);
      i += 2;
    } else {
      out.push(spelled[i]!);
    }
  }
  return out;
}

/**
 * Review M1: words that make a message a question even with no question mark ("is the call at 5 pm",
 * "can you call at 5 pm", "will you call at 6", "kab call karoge"). Checked before the fillers. The two words
 * that are also fillers stay fillers only in a statement: `is` when followed by fine / good / ok / okay
 * ("5 pm is fine"), `can` / `could` when "you" comes just before ("you can call me at 11 am tomorrow").
 */
const QUESTION = new Set([
  'are', 'will', 'would', 'shall', 'should', 'may', 'do', 'does', 'did',
  'what', 'when', 'where', 'which', 'why', 'how', 'kya', 'kab', 'kaun', 'kahan', 'kaise', 'kyun', 'kyon',
]);
const IS_STATEMENT = new Set(['fine', 'good', 'ok', 'okay']);

function classify(tokens: readonly string[]): Token[] | null {
  const out: Token[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (QUESTION.has(t)) return null;
    if (t === 'is' && !IS_STATEMENT.has(tokens[i + 1] ?? '')) return null;
    if ((t === 'can' || t === 'could') && tokens[i - 1] !== 'you') return null;
    if (FILLER.has(t)) continue;
    const day = DAYS.get(t);
    if (day !== undefined) { out.push({ c: 'day', v: day }); continue; }
    const part = PARTS.get(t);
    if (part !== undefined) { out.push({ c: 'part', v: part }); continue; }
    if (t === 'am' || t === 'pm') { out.push({ c: 'mer', v: t }); continue; }
    if (t === 'baje') { out.push({ c: 'baje' }); continue; }
    const n = NUM.exec(t);
    if (n !== null) {
      out.push({
        c: 'num',
        h: Number(n[1]),
        m: n[3] === undefined ? 0 : Number(n[3]),
        sep: (n[2] as ':' | '.' | undefined) ?? null,
        hourDigits: n[1]!.length,
      });
      continue;
    }
    return null; // any other word: out of the grammar
  }
  return out;
}

/** [DAY] [PART] NUM [MER | BAJE] [DAY], at most one DAY. */
function shapeOf(seq: readonly Token[]): { day: DayWord | null; part: Part | null; num: Extract<Token, { c: 'num' }>; mer: 'am' | 'pm' | null; baje: boolean } | null {
  let i = 0;
  let day: DayWord | null = null;
  let part: Part | null = null;
  let mer: 'am' | 'pm' | null = null;
  let baje = false;
  const at = (): Token | undefined => seq[i];
  if (at()?.c === 'day') { day = (at() as Extract<Token, { c: 'day' }>).v; i += 1; }
  if (at()?.c === 'part') { part = (at() as Extract<Token, { c: 'part' }>).v; i += 1; }
  const num = at();
  if (num?.c !== 'num') return null;
  i += 1;
  const next = at();
  if (next?.c === 'mer') { mer = next.v; i += 1; } else if (next?.c === 'baje') { baje = true; i += 1; }
  const last = at();
  if (last?.c === 'day') {
    if (day !== null) return null;
    day = last.v;
    i += 1;
  }
  return i === seq.length ? { day, part, num, mer, baje } : null;
}

/** The 24-hour hour a part word gives an hour 1-12; null when the pair is not a calling time. */
function partHour(part: Part, h: number): number | null {
  switch (part) {
    case 'morning':
      return h >= 1 && h <= 11 ? h : null;
    case 'afternoon':
      return h === 12 ? 12 : h >= 1 && h <= 5 ? h + 12 : null;
    case 'evening':
      return h >= 4 && h <= 11 ? h + 12 : null;
    case 'night':
      // Never afternoon or noon: "raat 1", "raat 12" read as nothing.
      return h >= 7 && h <= 11 ? h + 12 : null;
  }
}

/** The 24-hour clock of the shape; null when ambiguous or impossible. */
function clockOf(s: NonNullable<ReturnType<typeof shapeOf>>): { hh: number; mm: number } | null {
  const { h, m, sep, hourDigits } = s.num;
  if (m > 59) return null;
  if (s.mer !== null) {
    if (h < 1 || h > 12) return null;
    const hh = s.mer === 'am' ? (h === 12 ? 0 : h) : (h === 12 ? 12 : h + 12);
    if (s.part !== null) {
      const need = s.part === 'morning' ? 'am' : 'pm';
      if (s.mer !== need) return null;
      // Stricter than agreement alone: the part's own hours must give the same clock ("evening 1 pm" -> none).
      if (partHour(s.part, h) !== hh) return null;
    }
    return { hh, mm: m };
  }
  if (s.part !== null) {
    const hh = partHour(s.part, h);
    return hh === null ? null : { hh, mm: m };
  }
  if (s.baje) {
    if (h < 1 || h > 12) return null;
    const hh = h >= 9 && h <= 11 ? h : h === 12 ? 12 : h + 12;
    return { hh, mm: m };
  }
  // A number alone: only a 24-hour HH:MM with a two-digit hour and a colon.
  if (sep !== ':' || hourDigits !== 2 || h > 23) return null;
  return { hh: h, mm: m };
}

/** Round the minute UP to the next quarter by adding minutes to the instant. */
function roundUp(ms: number): { ms: number; rounded: boolean } {
  const mi = istFields(ms).mi;
  const add = (BOOK_SLOT_MINUTES - (mi % BOOK_SLOT_MINUTES)) % BOOK_SLOT_MINUTES;
  return { ms: ms + add * MINUTE_MS, rounded: add > 0 };
}

/**
 * The call time a WHOLE message names, read by the closed grammar (spec 4.2). `at`: a slot to ASK back;
 * `refused`: a time that cannot be booked (the caller sends the list with the reason); `none`: anything else.
 */
export function readCallTime(text: unknown, nowIso: string): BookTimeRead {
  try {
    if (typeof text !== 'string' || typeof nowIso !== 'string') return NONE;
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) return NONE;
    const tokens = tokensOf(text);
    if (tokens === null) return NONE;
    const seq = classify(tokens);
    if (seq === null) return NONE;
    const shape = shapeOf(seq);
    if (shape === null) return NONE;
    const clock = clockOf(shape);
    if (clock === null) return NONE;

    const now = istFields(nowMs);
    let slot: { ms: number; rounded: boolean };
    if (shape.day !== null) {
      // R7: between midnight and 05:00 IST "kal" / "tomorrow" may mean the coming morning: never guess.
      if (shape.day.kind === 'offset' && shape.day.rel && now.h < 5) return NONE;
      const k = shape.day.kind === 'offset' ? shape.day.k : (shape.day.wd - now.wd + 7) % 7;
      slot = roundUp(istInstant(now.day + k, clock.hh, clock.mm));
    } else {
      slot = roundUp(istInstant(now.day, clock.hh, clock.mm));
      if (slot.ms <= nowMs) slot = roundUp(istInstant(now.day + 1, clock.hh, clock.mm));
    }

    // The SQL check uses the same order.
    if (slot.ms <= nowMs) return { kind: 'refused', why: 'past' };
    if (slot.ms < nowMs + BOOK_LEAD_MINUTES * MINUTE_MS) return { kind: 'refused', why: 'too_soon' };
    const f = istFields(slot.ms);
    if (f.day > now.day + BOOK_DAYS_AHEAD) return { kind: 'refused', why: 'too_far' };
    const minutes = f.h * 60 + f.mi;
    if (minutes < FIRST_START_MIN || minutes > LAST_START_MIN) return { kind: 'refused', why: 'out_of_hours' };
    return { kind: 'at', slot: slotOf(new Date(slot.ms)), rounded: slot.rounded };
  } catch {
    return NONE;
  }
}
