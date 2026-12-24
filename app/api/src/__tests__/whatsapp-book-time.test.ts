/**
 * M063 "book a call time": the strict call-time reader (W/book-time.ts), pinned row by row against the
 * contract's table (C:/tmp/m063-wa-schedule/spec.md 4.3). Every input it does not accept must read as
 * `none` (the caller then sends the pick list), never as a time: the dangerous ones are listed one by one.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BOOK_DAYS_AHEAD,
  BOOK_FIRST_START,
  BOOK_GRID,
  BOOK_LAST_START,
  BOOK_LEAD_MINUTES,
  BOOK_SLOT_MINUTES,
  isQuarterSlot,
  listSlots,
  readCallTime,
  slotDayLabel,
  slotInstant,
  slotOf,
  slotTimeLabel,
  type BookTimeRead,
} from '../integrations/whatsapp/book-time.js';

/** Thu 24 Dec 2026 14:10 IST. */
const NOW_A = '2026-12-24T08:40:00.000Z';
/** Fri 25 Dec 2026 00:30 IST. */
const NOW_B = '2026-12-24T19:00:00.000Z';
/** Thu 24 Dec 2026 20:40 IST. */
const NOW_C = '2026-12-24T15:10:00.000Z';

type Want = string | 'list' | `refused:${'past' | 'too_soon' | 'too_far' | 'out_of_hours'}` | `${string} (r)`;

function expected(want: Want): BookTimeRead {
  if (want === 'list') return { kind: 'none' };
  if (want.startsWith('refused:')) return { kind: 'refused', why: want.slice('refused:'.length) as 'past' };
  if (want.endsWith(' (r)')) return { kind: 'at', slot: want.slice(0, 12), rounded: true };
  return { kind: 'at', slot: want, rounded: false };
}

const TABLE_A: ReadonlyArray<readonly [number, string, Want]> = [
  [1, 'today 5 pm', '202612241700'],
  [2, '5 pm', '202612241700'],
  [3, '5pm', '202612241700'],
  [4, '5 PM.', '202612241700'],
  [5, 'call me at 5 pm', '202612241700'],
  [6, 'please call me at 5 pm', '202612241700'],
  [7, '5 pm is fine', '202612241700'],
  [8, 'tomorrow 11 am', '202612251100'],
  [9, '11 am tomorrow', '202612251100'],
  [10, 'tmrw 4 pm', '202612251600'],
  [11, 'kal subah 11 baje', '202612251100'],
  [12, 'kal 11 baje call karna', '202612251100'],
  [13, 'aaj shaam 6 baje', '202612241800'],
  [14, 'shaam 6 baje', '202612241800'],
  [15, 'parso 12 baje', '202612261200'],
  [16, 'day after tomorrow 7 pm', '202612261900'],
  [17, 'friday 3:30 pm', '202612251530'],
  [18, 'fri 3.30 pm', '202612251530'],
  [19, 'sunday 11 am', '202612271100'],
  [20, 'sun 8:45 pm', '202612272045'],
  [21, '17:30', '202612241730'],
  [22, '09:30', '202612250930'],
  [23, '11:00', '202612251100'],
  [24, '5:10 pm', '202612241715 (r)'],
  [25, '4:50 pm', '202612241700 (r)'],
  [26, '2:20 pm', '202612241430 (r)'],
  [27, 'today 2:30 pm', '202612241430'],
  [28, 'today 2:15 pm', 'refused:too_soon'],
  [29, 'today 1 pm', 'refused:past'],
  [30, '1 pm', '202612251300'],
  [31, 'thursday 6 pm', '202612241800'],
  [32, 'thursday 11 am', 'refused:past'],
  [33, '12 pm', '202612251200'],
  [34, '12 am', 'refused:out_of_hours'],
  [35, '8:45 pm', '202612242045'],
  [36, '8:50 pm', 'refused:out_of_hours'],
  [37, '10 pm', 'refused:out_of_hours'],
  [38, '8 am', 'refused:out_of_hours'],
  [39, 'tomorrow 9 am', '202612250900'],
  [40, 'tomorrow 8:45 am', 'refused:out_of_hours'],
  [41, 'sunday 9 pm', 'refused:out_of_hours'],
  [42, 'monday 11 am', 'refused:too_far'],
  [43, 'raat 8 baje', '202612242000'],
  [44, '5 baje', '202612241700'],
  [45, '11 baje', '202612251100'],
  [46, 'subah 7 baje', 'refused:out_of_hours'],
  [47, 'evening 6 pm', '202612241800'],
  [48, 'sat 4pm', '202612261600'],
  [49, 'Tomorrow at 10:00 AM', '202612251000'],
  [50, '\u096b pm', '202612241700'],
  // ── the dangerous inputs: every one is the list, never a time ──
  [51, 'raat 1 baje', 'list'],
  [52, '2 baje raat', 'list'],
  [53, 'raat 12', 'list'],
  [54, '5', 'list'],
  [55, 'call me at 5', 'list'],
  [56, '5:30', 'list'],
  [57, 'kal', 'list'],
  [58, 'tomorrow morning', 'list'],
  [59, 'evening is better', 'list'],
  [60, 'call me after 2 days', 'list'],
  [61, 'after 6 pm', 'list'],
  [62, 'in 2 hours', 'list'],
  [63, '10 min', 'list'],
  [64, '2 hours', 'list'],
  [65, 'before 5 pm', 'list'],
  [66, '5 se pehle', 'list'],
  [67, 'till 5 pm', 'list'],
  [68, 'by 5 pm', 'list'],
  [69, '5 baje tak', 'list'],
  [70, 'half past 5', 'list'],
  [71, 'quarter to 6 pm', 'list'],
  [72, '5 30', 'list'],
  [73, '5 30 pm', 'list'],
  [74, '25.12', 'list'],
  [75, '10.12', 'list'],
  [76, '25 dec 3 pm', 'list'],
  [77, 'not at 5 pm', 'list'],
  [78, '5 baje nahi, 6 baje', 'list'],
  [79, '5 or 6 pm', 'list'],
  [80, 'is 5 pm ok for the interview?', 'list'],
  [81, '\u0915\u0932 \u0938\u0941\u092c\u0939 11 \u092c\u091c\u0947', 'list'],
  [82, 'subah 6 pm', 'list'],
  [83, 'next friday 11 am', 'list'],
  [84, 'stop calling me at 5 pm', 'list'],
  [85, 'call me now', 'list'],
  [86, '5 pm 5 pm', 'list'],
  [87, '13:00 pm', 'list'],
  [88, 'somvar 11 baje', 'list'],
];

const TABLE_B: ReadonlyArray<readonly [string, string, Want]> = [
  ['B1', 'kal 11 baje', 'list'],
  ['B2', 'tomorrow 11 am', 'list'],
  ['B3', 'parso 5 pm', 'list'],
  ['B4', '11 am', '202612251100'],
  ['B5', 'today 11 am', '202612251100'],
  ['B6', 'friday 11 am', '202612251100'],
];

const TABLE_C: ReadonlyArray<readonly [string, string, Want]> = [
  ['C1', '8:45 pm', 'refused:too_soon'],
  ['C2', '9 pm', 'refused:out_of_hours'],
  ['C3', 'tomorrow 9 am', '202612250900'],
  ['C4', 'sunday 8:45 pm', '202612272045'],
  ['C5', 'monday 9 am', 'refused:too_far'],
];

describe('M063 strict call-time reader: the contract table (spec 4.3)', () => {
  it('has every row of NOW A (88 rows)', () => {
    expect(TABLE_A.map((r) => r[0])).toEqual(Array.from({ length: 88 }, (_, i) => i + 1));
  });
  it.each(TABLE_A)('A%i %j', (_n, input, want) => {
    expect(readCallTime(input, NOW_A)).toEqual(expected(want));
  });
  it.each(TABLE_B)('%s %j (Fri 00:30 IST: night-time "kal" is never guessed)', (_n, input, want) => {
    expect(readCallTime(input, NOW_B)).toEqual(expected(want));
  });
  it.each(TABLE_C)('%s %j (Thu 20:40 IST)', (_n, input, want) => {
    expect(readCallTime(input, NOW_C)).toEqual(expected(want));
  });
});

describe('M063 strict call-time reader: more dangerous inputs read as the list', () => {
  const MORE = [
    'raat 12 baje', 'raat 2 baje', 'night 1 am', 'raat 1', 'evening 1 pm', 'night 3 pm', 'morning 12 pm', 'subah 12 baje',
    'kal subah', 'aaj', 'today', 'tonight 8 pm', 'this friday 11 am', 'after 2 days 11 am', 'in 10 min', '10 mins',
    '15 minutes', '1 hour', 'ghante baad', '2 din baad 11 am', 'baad mein 5 pm', '5 pm se pehle', 'between 5 and 6 pm',
    '5 to 6 pm', '5-6 pm', 'never', 'dont call at 5 pm', 'mat karo 5 pm', 'noon', '12 noon', '5 oclock', "5 o'clock",
    '24/12 5 pm', '25/12', 'dec 25 5 pm', 'monday', 'friday', '5 pm friday saturday', 'kal parso 5 pm', 'today tomorrow 5 pm',
    '05.30 pm extra words here not allowed', '5:30:00 pm', '25:00', '17:60', '5:75 pm', '0 am', '0 pm', '13 pm', '00:00 am',
    '5 pm?', 'call me at 5 pm?', '5 pm baje', '5 baje pm', 'pm 5', 'baje 5', 'shaam', 'raat', '\u0968 \u092c\u091c\u0947',
    'kal 5 pm ' + 'please '.repeat(20), 'a'.repeat(201), '', '   ', '5 a m', 'tomorrow day after', 'day after 5 pm',
  ];
  it.each(MORE)('%j -> list', (input) => {
    expect(readCallTime(input, NOW_A)).toEqual({ kind: 'none' });
  });
});

describe('M063 strict call-time reader: review M1, anything outside the grammar\'s alphabet reads as the list', () => {
  // Every input the adversarial review's probe (C:/tmp/m063-wa-schedule/review/probe-out.json, category U) read
  // as a time although it must not: other scripts carrying "tomorrow" or "no", emoji and symbols, question
  // marks of other scripts, Devanagari-related marks outside the block, other spaces and invisible characters,
  // and the two question forms with no question mark.
  const PROBE_UNSAFE = [
    '5 pm \u{1f645}', '\u274c 5 pm', '5 pm \u{1f44e}', '\u{1f6ab} 5 pm', '5 pm \u2260', '\u2716 5 pm', '5 pm \u09a8\u09af\u09bc',
    '\u0995\u09be\u09b2 5 pm', '5 pm \u0aa8\u0ab9\u0ac0\u0a82', '\u0a95\u0abe\u0ab2\u0ac7 5 pm', '5 pm \u0bb5\u0bc7\u0ba3\u0bcd\u0b9f\u0bbe\u0bae\u0bcd',
    '5 pm \u0c35\u0c26\u0c4d\u0c26\u0c41', '5 pm \u0646\u06c1\u06cc\u06ba', '\u06a9\u0644 5 pm', '5 pm \u0a28\u0a39\u0a40\u0a02', '5 pm \u0cac\u0cc7\u0ca1',
    '5 pm \u0d35\u0d47\u0d23\u0d4d\u0d1f', '5 pm \u0b28\u0b3e\u0b39\u0b3f\u0b01', '5 pm\u061f', '\u00bf5 pm', '5 pm\u203d', '5 pm \u2753', '5 pm \ua8f2',
    '5 pm \u1cd0', 'is the call at 5 pm', 'the call is at 5 pm', '5 pm \u{1f621}\u{1f621}', '5 pm -', '- 5 pm', '+5 pm', '~5 pm',
    '5 pm ~', '\u200b5\u200b pm', '5\u00a0pm', 'kal \u{1f44e} 5 pm',
  ];
  // review.md M1's own list (the same inputs, as the review writes them) and its extra question mark.
  const REVIEW_LIST = [
    '\u0a95\u0abe\u0ab2\u0ac7 5 pm', '\u06a9\u0644 5 pm', '\u0995\u09be\u09b2 5 pm', '5 pm \u0aa8\u0ab9\u0ac0\u0a82', '5 pm \u0646\u06c1\u06cc\u06ba',
    '5 pm \u0a28\u0a39\u0a40\u0a02', '5 pm \u09a8\u09af\u09bc', '5 pm \u0bb5\u0bc7\u0ba3\u0bcd\u0b9f\u0bbe\u0bae\u0bcd', '5 pm \u0c35\u0c26\u0c4d\u0c26\u0c41',
    '5 pm \u0cac\u0cc7\u0ca1', '5 pm \u0d35\u0d47\u0d23\u0d4d\u0d1f', '5 pm \u0b28\u0b3e\u0b39\u0b3f\u0b01', '\u274c 5 pm', '5 pm \u{1f44e}', '\u{1f6ab} 5 pm',
    '5 pm \u{1f645}', '\u2716 5 pm', '5 pm \u2260', 'kal \u{1f44e} 5 pm', '5 pm\u061f', '\u00bf5 pm', '5 pm\u203d', '5 pm \u2753', '5 pm\uff1f',
    '5 pm \ua8f2', '5 pm \u1cd0',
  ];
  // Questions with no question mark: an opener (or a question word anywhere) is never a booking.
  const QUESTIONS = [
    'is the call at 5 pm', 'is it 5 pm', 'are you calling at 5 pm', 'can you call at 5 pm', 'can you call me at 5 pm',
    'please can you call me at 5 pm', 'could you call me at 5 pm', 'will you call at 6', 'will you call at 6 pm',
    'would you call at 5 pm', 'shall i expect a call at 5 pm', 'do you call at 5 pm', 'does the call start at 5 pm',
    'did you say 5 pm', 'what about 5 pm', 'when 5 pm', 'kya 5 pm', 'kya 5 baje call karoge', 'kab 5 baje', 'call at 5 pm can you',
    'kal 11 baje kya', '5 pm is it', 'is 5 pm ok', 'you can call me at 5 pm can you',
  ];
  // Other characters outside the alphabet: tabs and newlines, brackets, quotes, slashes, other punctuation.
  const OTHER = ['5 pm\n', '\t5 pm', '(5 pm)', '"5 pm"', '5 pm :)', '5 pm *', '#5 pm', '5 pm & 6 pm', '5 pm;', '@5 pm', '5 pm \u2014 ok'];
  const ALL = [...new Set([...PROBE_UNSAFE, ...REVIEW_LIST, ...QUESTIONS, ...OTHER])];
  it('holds every probe input, every review input and the question forms', () => {
    expect(PROBE_UNSAFE).toHaveLength(35);
    expect(REVIEW_LIST).toHaveLength(26);
    expect(ALL).toHaveLength(35 + 1 + QUESTIONS.length - 1 + OTHER.length);
  });
  it.each(ALL)('%j -> list (Thu 14:10, Fri 00:30, Thu 20:40 IST)', (input) => {
    for (const now of [NOW_A, NOW_B, NOW_C]) expect(readCallTime(input, now)).toEqual({ kind: 'none' });
  });
  it('the punctuation the grammar keeps still reads a time', () => {
    expect(readCallTime('5 pm!', NOW_A)).toEqual(expected('202612241700'));
    expect(readCallTime('5 pm works, thanks', NOW_A)).toEqual(expected('202612241700'));
    expect(readCallTime('5 pm is ok', NOW_A)).toEqual(expected('202612241700'));
    expect(readCallTime('you can call me at 11 am tomorrow', NOW_A)).toEqual(expected('202612251100'));
    expect(readCallTime('you could call me at 5 pm', NOW_A)).toEqual(expected('202612241700'));
    expect(readCallTime('5 PM.', NOW_A)).toEqual(expected('202612241700'));
    expect(readCallTime('\uff15 pm', NOW_A)).toEqual(expected('202612241700'));
    expect(readCallTime('\u096b pm', NOW_A)).toEqual(expected('202612241700'));
  });
});

describe('M063 strict call-time reader: robustness', () => {
  it('never throws on junk and reads it as none', () => {
    const junk: unknown[] = [null, undefined, 5, 17.5, true, {}, [], ['5 pm'], { text: '5 pm' }, Symbol('x'), () => '5 pm',
      'x'.repeat(10_240), '5 pm '.repeat(2_048), '\u0000\u0001', '\ud800', '\uffff'];
    for (const j of junk) expect(readCallTime(j, NOW_A)).toEqual({ kind: 'none' });
  });
  it('an invalid now reads as none', () => {
    for (const now of ['', 'yesterday', 'not a date', 'NaN'] as const) expect(readCallTime('5 pm', now)).toEqual({ kind: 'none' });
    expect(readCallTime('5 pm', 5 as unknown as string)).toEqual({ kind: 'none' });
  });
  it('spelling forms and a.m. / p.m.', () => {
    expect(readCallTime('tomorow 11 a.m.', NOW_A)).toEqual(expected('202612251100'));
    expect(readCallTime('tommorow 11 a.m', NOW_A)).toEqual(expected('202612251100'));
    expect(readCallTime('kal subeh 11 bje', NOW_A)).toEqual(expected('202612251100'));
    expect(readCallTime('sham 6 baaje', NOW_A)).toEqual(expected('202612241800'));
    expect(readCallTime('dophar 3 baj', NOW_A)).toEqual(expected('202612241500'));
    expect(readCallTime('parson 5 p.m.', NOW_A)).toEqual(expected('202612261700'));
    expect(readCallTime("it's fine, 5 pm works", NOW_A)).toEqual({ kind: 'none' }); // "it" is not a filler
    expect(readCallTime('5 pm works, thanks', NOW_A)).toEqual(expected('202612241700'));
  });
  it('a result is always a quarter slot inside the window, 15+ minutes ahead, within 3 days', () => {
    const inputs = ['5 pm', '9 am', '8:45 pm', '9:01 am', '20:44', '10:59 am', 'sun 9 am', 'tomorrow 8:46 am'];
    for (const input of inputs) {
      const r = readCallTime(input, NOW_A);
      if (r.kind !== 'at') continue;
      expect(isQuarterSlot(r.slot)).toBe(true);
      const at = slotInstant(r.slot)!.getTime();
      expect(at).toBeGreaterThanOrEqual(Date.parse(NOW_A) + BOOK_LEAD_MINUTES * 60_000);
      const hhmm = r.slot.slice(8, 10) + ':' + r.slot.slice(10, 12);
      expect(hhmm >= BOOK_FIRST_START && hhmm <= BOOK_LAST_START).toBe(true);
      expect(Number(r.slot.slice(6, 8)) - 24).toBeLessThanOrEqual(BOOK_DAYS_AHEAD);
    }
    expect(readCallTime('tomorrow 8:46 am', NOW_A)).toEqual(expected('202612250900 (r)'));
    expect(BOOK_SLOT_MINUTES).toBe(15);
  });
});

describe('M063 slot helpers', () => {
  it('labels (pinned)', () => {
    expect(slotDayLabel('202612251100')).toBe('Fri 25 Dec');
    expect(slotTimeLabel('202612251100')).toBe('11 AM');
    expect(slotTimeLabel('202612241530')).toBe('3:30 PM');
    expect(slotTimeLabel('202612261200')).toBe('12 PM');
    expect(slotTimeLabel('202612250015')).toBe('12:15 AM');
    expect(slotDayLabel('202701010930')).toBe('Fri 1 Jan');
    expect(slotDayLabel('bad')).toBe('');
    expect(slotTimeLabel('202602301100')).toBe('');
  });
  it('slotInstant and slotOf round trip; bad dates and times are null', () => {
    expect(slotInstant('202612241410')!.toISOString()).toBe(NOW_A);
    expect(slotOf(new Date(NOW_A))).toBe('202612241410');
    for (const bad of ['202602301100', '202613011100', '202612322359', '202612242400', '202612241460', '20261224141', '2026122414100', 'abcdefghijkl']) {
      expect(slotInstant(bad)).toBeNull();
    }
    expect(isQuarterSlot('202612241415')).toBe(true);
    expect(isQuarterSlot('202612241410')).toBe(false);
    expect(isQuarterSlot(202612241415)).toBe(false);
  });
  it('listSlots: bits in time order; null for 0 bits, more than 10 bits or bad input', () => {
    expect(listSlots('20261224', '00000003')).toEqual(['202612240930', '202612241100']);
    expect(listSlots('20261224', '00000000')).toBeNull();
    expect(listSlots('20261224', '000007ff')).toBeNull(); // 11 bits
    expect(listSlots('20261224', '000003ff')).toHaveLength(10);
    // bit 8 = d1 09:30, bit 31 = d3 20:00 (the end of the year rolls over too)
    expect(listSlots('20261224', '80000100')).toEqual(['202612250930', '202612272000']);
    expect(listSlots('20261231', '00000100')).toEqual(['202701010930']);
    for (const [d0, hex] of [['2026122', '00000003'], ['20261324', '00000003'], ['20261224', '0000003'], ['20261224', '0000000G'], ['20261224', '00000003 ']]) {
      expect(listSlots(d0!, hex!)).toBeNull();
    }
  });
  it('BOOK_GRID equals the grid literal of 0246 whatsapp_book_grid()', () => {
    const dir = resolve(__dirname, '../../../supabase/migrations');
    const file = readdirSync(dir).find((f) => /^\d{4}_whatsapp_book_call\.sql$/.test(f));
    expect(file, 'the M063 migration (*_whatsapp_book_call.sql)').toBeDefined();
    const sql = readFileSync(resolve(dir, file!), 'utf8');
    const m = /function\s+screening_v2\.whatsapp_book_grid\s*\(\s*\)[\s\S]*?select\s+array\s*\[([^\]]*)\]/i.exec(sql);
    expect(m, 'whatsapp_book_grid() select array[...]').not.toBeNull();
    const times = [...m![1]!.matchAll(/time\s+'(\d{2}:\d{2})'/g)].map((x) => x[1]);
    expect(times).toEqual([...BOOK_GRID]);
    expect(BOOK_GRID).toEqual(['09:30', '11:00', '12:30', '14:00', '15:30', '17:00', '18:30', '20:00']);
  });
});
