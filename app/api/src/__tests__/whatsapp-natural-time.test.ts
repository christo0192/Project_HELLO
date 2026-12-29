/**
 * M066 release B: the reader of everyday times (N16, N17). Two tables of invented phrases in both directions: what is a
 * time is read, and what only looks like one is not. The reader never books, holds or calls; the database decides.
 */
import { describe, expect, it } from 'vitest';
import { readCallTime, slotInstant } from '../integrations/whatsapp/book-time.js';
import { classifyInbound } from '../integrations/whatsapp/classify.js';
import { callOtherDay, readTimeWish } from '../integrations/whatsapp/natural-time.js';
import { DAYS_OFF, NOT_DAYS_OFF } from './fixtures/whatsapp-days-off.js';
import { NEW_FORTY } from './fixtures/whatsapp-times-new40.js';
import * as n90 from './fixtures/whatsapp-times-n90.js';
import * as n103 from './fixtures/whatsapp-times-n103.js';
import * as n112 from './fixtures/whatsapp-times-n112.js';
import { PROBE_PHRASES } from './fixtures/whatsapp-times-probe133.js';

const IST = 330 * 60_000;
const DAY = 86_400_000;
const dayOf = (ms: number): number => Math.floor((ms + IST) / DAY);
const clock = (slot: string): string => `${slot.slice(8, 10)}:${slot.slice(10)}`;
const when = (slot: string, iso: string): string => `d${dayOf(slotInstant(slot)!.getTime()) - dayOf(Date.parse(iso))} ${clock(slot)}`;

/** The words of the two tables. */
function meaning(text: string, iso: string): string {
  const strict = readCallTime(text, iso);
  if (strict.kind === 'at') return `exact at ${when(strict.slot, iso)}`;
  if (strict.kind === 'refused') return `exact ${strict.why}`;
  const w = readTimeWish(text, iso);
  const bare = 'bare' in w && w.bare === true ? ' BARE' : '';
  switch (w.k) {
    case 'none': return 'none';
    case 'ask': return `ask${w.hold === undefined ? '' : ` hold ${clock(w.hold)}`}`;
    case 'at': return `at ${when(w.slot, iso)}${bare}`;
    case 'refused': return `refused ${w.why}${w.hold === undefined ? '' : ` hold ${when(w.hold, iso)}`}${bare}`;
    default:
      return clock(w.to) === '21:00' && clock(w.from) !== '09:00'
        ? `after ${when(w.from, iso)}${bare}`
        : `win ${when(w.from, iso)}-${clock(w.to) === '21:00' ? '20:45' : clock(w.to)}${bare}`;
  }
}

describe('N17: the 133 probe phrases', () => {
  it('holds all of them, each once', () => {
    expect(PROBE_PHRASES).toHaveLength(133);
    expect(new Set(PROBE_PHRASES.map(([t]) => t)).size).toBe(133);
  });

  it.each(PROBE_PHRASES)('%s: %s', (text, want) => {
    expect(meaning(text, '2026-12-26T09:30:00.000Z')).toBe(want);
  });
});

describe('N17: forty phrases written down before the reader existed', () => {
  it.each(NEW_FORTY.map(([text, want, asked]) => ({ text, want, asked })))('$text: $want', ({ text, want, asked }) => {
    const iso = '2026-12-26T08:35:00.000Z';
    const got = meaning(text, iso);
    if (want.startsWith('in ')) {
      const at = Number(got.slice(-5, -3)) * 60 + Number(got.slice(-2));
      const ahead = at - (14 * 60 + 5) - Number(want.slice(3));
      expect(got).toMatch(/^after d0 \d\d:\d\d$/);
      expect(ahead >= 0 && ahead < 15, `${got} is ${ahead} minutes late`).toBe(true);
      return;
    }
    expect(got.replace(' BARE', '').replace('exact ', '')).toBe(want);
    // what counts only right after our question says so; nothing else is offered on its own
    if (got.endsWith(' BARE')) expect(asked, 'read only after our question').toBe(true);
  });
});

describe('N16: a day they rule out waits too', () => {
  const sat = '2026-12-26T08:35:00.000Z'; // Sat 26 Dec, 14:05 IST
  it.each([
    ['not today', 'win d1 09:00-20:45'],
    ['not today please', 'win d1 09:00-20:45'],
    ['aaj nahi', 'win d1 09:00-20:45'],
    ['aaj call mat karna', 'win d1 09:00-20:45'],
    ['aaj possible nahi hai', 'win d1 09:00-20:45'],
    ['today not possible, tomorrow', 'win d1 09:00-20:45'],
    ['not before monday', 'win d2 09:00-20:45'],
    ['after tomorrow', 'win d2 09:00-20:45'],
    ['monday ke baad', 'win d3 09:00-20:45'],
    ['not before thursday', 'refused too_far hold d5 09:00'],
    ['not before wednesday', 'refused too_far hold d4 09:00'],
    ['not before 2 january', 'refused too_far hold d7 09:00'],
    ['not before 3 january', 'refused too_far hold d7 09:00'],   // N90 1: at most seven days
    ['subah mat karna', 'after d0 12:00'],
    ['not in the morning', 'after d0 12:00'],
    ['dopahar mein mat karna', 'ask'],
    // not said for how long, or no day at all: the chat
    ['not tomorrow', 'none'],
    ['kal nahi', 'none'],
    ['before monday', 'none'],
    ['is it possible today?', 'none'],
    ['not possible', 'none'],
    ['not a today problem', 'none'],
    ['nothing before monday was told to me', 'none'],
  ])('%s: %s', (text, want) => expect(meaning(text, sat)).toBe(want));
});

describe('no call for the next N days', () => {
  const mon = '2026-12-28T06:30:00.000Z'; // Mon 28 Dec, 12:00 IST
  it.each(DAYS_OFF.map(([t, n]) => [t, n] as const))('%s: after %i days', (text, n) => {
    const same = readTimeWish(`after ${n} days`, mon);
    expect(same.k).toBe(n <= 3 ? 'win' : 'refused');
    expect(readTimeWish(text, mon)).toEqual(same);
  });
  it.each(NOT_DAYS_OFF.map((t) => [t]))('not that: %s', (text) => expect(readTimeWish(text, mon)).toEqual({ k: 'none' }));
});

describe('N90: read too', () => {
  const tue = '2026-12-29T05:35:00.000Z'; // Tue 29 Dec, 11:05 IST
  it.each([
    ['7 baje free hounga', 'after d0 19:00'],
    ['office se 7 baje free hounga', 'after d0 19:00'],
    ['kal 6 baje free ho jaungi', 'after d1 18:00'],
    ['half past five', 'at d0 17:30'],
    ['half past 5', 'at d0 17:30'],
    ['saadhe paanch baje', 'at d0 17:30'],
    ['paanch baje', 'at d0 17:00'],
    ['do baje ke baad', 'after d0 14:00'],
    ['after lunch', 'win d0 14:00-17:00'],
    ['any time after lunch', 'win d0 14:00-17:00'],
    ['weekend only', 'refused too_far hold d4 09:00'],
    ['only on weekend', 'refused too_far hold d4 09:00'],
    ['weekend', 'refused too_far hold d4 09:00 BARE'],
    ['weekend off hai kya', 'none'],
    ['weekend shift', 'none'],
    // the length of time they said, not our two hours
    ['meeting chal rahi hai, 1 ghante baad', 'ask hold 12:15'],
    ['1 ghante baad', 'after d0 12:15'],
    ['one more round?', 'none'],
    ['do it', 'none'],
  ])('%s: %s', (text, want) => expect(meaning(text, tue)).toBe(want));

  it('weekend: from Saturday, near enough to be offered; on a weekend the chat answers', () => {
    expect(meaning('weekend only', '2026-12-31T05:35:00.000Z')).toBe('win d2 09:00-20:45');
    expect(meaning('weekend only', '2026-12-26T05:35:00.000Z')).toBe('none');
  });
});

describe('N90: the phrases written down before they were tried', () => {
  const sat = '2026-12-26T09:30:00.000Z'; // 15:00 IST
  const read = (text: string, iso: string): string => meaning(text, iso).replace('exact at', 'at');
  it.each([...n90.N90_TIMES, ...n90.N90_MORE])('%s: %s', (text, want) => expect(read(text, sat)).toBe(want));
  it.each(n90.N90_MONDAY)('on a Monday, %s: %s', (text, want) => expect(read(text, '2026-12-28T04:30:00.000Z')).toBe(want));
  it('no time in it stays no time', () => {
    for (const t of [...n90.N90_NO_TIMES, ...n90.N90_MORE_NONE]) expect([t, read(t, sat)]).toEqual([t, 'none']);
  });
});

describe('N103: never earlier than what they said', () => {
  const sat = '2026-12-26T08:30:00.000Z'; // 14:00 IST
  it.each(n103.N103_BUSY_RANGE)('a meeting is no window, %s: %s', (text, want) => expect(meaning(text, sat)).toBe(want));
  it.each(n103.N103_LENGTHS)('a length of time, %s: %s', (text, want) => expect(meaning(text, sat)).toBe(want));
  it.each(n103.N103_STILL_A_CALL)('still about the call, %s: %s', (text, want) => expect(meaning(text, sat)).toBe(want));
  it.each(n103.N103_NOT_A_CALL)('not about the call: %s', (text) => expect(meaning(text, sat)).toBe('none'));
});

describe('N112: a wish beside "busy", and a clock with "hours"', () => {
  const sat = '2026-12-26T08:30:00.000Z'; // 14:00 IST
  it.each(n112.N112_WISH_BESIDE_BUSY)('the time they want, %s: %s', (text, want) => expect(meaning(text, sat)).toBe(want));
  it.each(n112.N112_STILL_BUSY)('why they cannot talk, %s: %s', (text, want) => expect(meaning(text, sat)).toBe(want));
  it.each(n112.N112_CLOCK_HOURS)('a colon is a clock, %s: %s', (text, want) => expect(meaning(text, sat)).toBe(want));
  it.each(n112.N128_LENGTH_AFTER)('N128: after a length of time, %s: %s', (text, want) => expect(meaning(text, sat)).toBe(want));
  it.each(n112.N131_LATER_OF_TWO)('N131: typed at 10:00, the later meaning, %s: %s', (text, want) => expect(meaning(text, '2026-12-26T04:30:00.000Z')).toBe(want));
  it.each(n112.N131_CLOCK_IS_OVER)('N131: typed at 15:30, %s: %s', (text, want) => expect(meaning(text, '2026-12-26T10:00:00.000Z')).toBe(want));
  it.each(n112.N131_EVENING)('N131: typed at %s, %s: %s', (at, text, want) => {
    const min = Number(at.slice(0, 2)) * 60 + Number(at.slice(3));
    expect(meaning(text, new Date(Date.parse('2026-12-25T18:30:00.000Z') + min * 60_000).toISOString())).toBe(want);
  });
  it('N131: at every quarter of the day, never earlier than either meaning', () => {
    for (let min = 9 * 60; min < 17 * 60; min += 15) for (const [h, m] of [[1, 0], [1, 30], [2, 15], [3, 0], [3, 45]] as const) {
      const w = readTimeWish(`after ${h}:${String(m).padStart(2, '0')} hrs`, new Date(Date.parse('2026-12-25T18:30:00.000Z') + min * 60_000).toISOString());
      const from = Math.max((h + 12) * 60 + m, min + h * 60 + m);
      const got = w.k === 'win' ? Number(w.from.slice(8, 10)) * 60 + Number(w.from.slice(10)) : -1;
      expect([min, h, m, from <= 20 * 60 ? got : -1]).toEqual([min, h, m, from <= 20 * 60 ? from : -1]);
    }
  });
  it('N128: a busy word, then a range: the buttons of the range, ordinary calls only after its end', () => {
    for (const [text, want] of n112.N112_WISH_BESIDE_BUSY) {
      const w = readTimeWish(text, sat);
      expect(w.k === 'win' && w.hold === w.to, `${text} ${want}`).toBe(true);
    }
    expect(readTimeWish('in a meeting, 3 to 4', sat)).toEqual({ k: 'win', from: '202612261500', to: '202612261600', hold: '202612261600' });
    // without a busy word it is only their window, held until it begins
    expect(readTimeWish('5 to 6 is good', sat)).not.toHaveProperty('hold');
    expect(readTimeWish('call me between 5 and 6', sat)).toEqual({ k: 'win', from: '202612261700', to: '202612261800' });
  });
});

describe('N17: never', () => {
  const at = '2026-12-26T09:30:00.000Z';
  it('a greeting, a question about hours, the past or a number is no time', () => {
    for (const t of ['good morning', 'good evening mam', 'good night', 'ok good night', 'is it 9 to 6?', 'night shift?', 'i was free at 5', '3 years', '9876543210', '']) {
      expect(readTimeWish(t, at), t).toEqual({ k: 'none' });
    }
  });

  it('a window is never empty, never in the past, never outside calling hours', () => {
    for (const iso of ['2026-12-26T03:00:00.000Z', at, '2026-12-26T14:45:00.000Z', '2026-12-26T15:25:00.000Z', '2026-12-26T20:00:00.000Z']) {
      for (const [t] of [...PROBE_PHRASES, ...NEW_FORTY]) {
        const w = readTimeWish(t, iso);
        if (w.k === 'at') expect(slotInstant(w.slot)!.getTime(), `${t} ${iso}`).toBeGreaterThan(Date.parse(iso));
        if (w.k !== 'win') continue;
        expect(w.from < w.to, `${t} ${iso}`).toBe(true);
        expect(w.from.slice(0, 8), t).toBe(w.to.slice(0, 8));
        expect(clock(w.from) >= '09:00' && clock(w.to) <= '21:00', `${t} ${clock(w.from)} ${clock(w.to)}`).toBe(true);
        expect(slotInstant(w.to)!.getTime(), `${t} ${iso}`).toBeGreaterThan(Date.parse(iso));
      }
    }
  });

  it('a message that refuses calls is read only when all of it is a time; a STOP never', () => {
    for (const t of ['dont call me', "please don't call me again", 'dont call me at 5', "don't call me tomorrow or ever", 'stop', 'dont call me i am free after 6']) {
      expect(readTimeWish(t, at), t).toEqual({ k: 'none' });
    }
    expect(classifyInbound("don't call before 5:30")).toBe('stop_maybe');
    expect(readTimeWish("don't call before 5:30", at)).toMatchObject({ k: 'win', from: '202612261730' });
  });

  it('no call today and one on another day is that wish and no STOP; every other refusal stays one', () => {
    const now = '2026-11-03T08:30:00Z';
    expect(callOtherDay('call mat karna aaj, kal subah karna', now)).toEqual({ k: 'win', from: '202611040900', to: '202611041200' });
    expect(callOtherDay('कॉल मत करना आज, कल सुबह करना', now)).toEqual({ k: 'win', from: '202611040900', to: '202611041200' });
    expect(callOtherDay('phone mat karo aaj, kal shaam ko karna', now)).toEqual({ k: 'win', from: '202611041700', to: '202611042000' });
    expect(callOtherDay('call mat karna aaj, kal 11 baje karna', now)).toEqual({ k: 'at', slot: '202611041100' });
    expect(callOtherDay('please do not call today, call tomorrow morning', now)).toEqual({ k: 'win', from: '202611040900', to: '202611041200' });
    for (const t of ['call mat karna', 'call mat karna aaj', 'call mat karna aaj, na kal', 'call mat karna aaj, kal bhi nahi', 'call mat karna aaj ya kal', 'call mat karna aaj kal',
      'call mat karna aaj aur kabhi nahi', 'call mat karna aaj se', 'call mat karna aaj ke baad', 'call mat karna aaj, band karo ye sab', 'call mat karna aaj, kal bhi mat karna',
      'call mat karna aaj, interested nahi hoon', "don't call me tomorrow or ever", 'stop calling me today', 'call mat karna aaj, kal karoge kya?',
      "don't call me today and tomorrow ok", 'call mat karna aaj aur kal, theek hai', 'mujhe call mat karna aaj kal ok', 'call mat karna aaj & kal', 'कॉल मत करना आज और कल करना',
      "don't call today, tomorrow morning is fine", 'call mat karna aaj, kal main khud call karunga']) expect(callOtherDay(t, now), t).toBeNull();
  });

  it('never throws', () => {
    for (const t of [null, undefined, 5, {}, 'x'.repeat(5000), 'after '.repeat(100), '\u0000', '6 '.repeat(50)]) {
      expect(readTimeWish(t, at)).toEqual({ k: 'none' });
    }
    expect(readTimeWish('after 6', 'not a time')).toEqual({ k: 'none' });
  });
});
