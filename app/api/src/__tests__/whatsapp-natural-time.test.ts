/**
 * M066 release B: the reader of everyday times (N16, N17). Two tables of invented phrases in both directions: what is a
 * time is read, and what only looks like one is not. The reader never books, holds or calls; the database decides.
 */
import { describe, expect, it } from 'vitest';
import { readCallTime, slotInstant } from '../integrations/whatsapp/book-time.js';
import { classifyInbound } from '../integrations/whatsapp/classify.js';
import { readTimeWish } from '../integrations/whatsapp/natural-time.js';
import { NEW_FORTY } from './fixtures/whatsapp-times-new40.js';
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
  it.each(NEW_FORTY)('%s: %s', (text, want, asked) => {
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

  it('never throws', () => {
    for (const t of [null, undefined, 5, {}, 'x'.repeat(5000), 'after '.repeat(100), '\u0000', '6 '.repeat(50)]) {
      expect(readTimeWish(t, at)).toEqual({ k: 'none' });
    }
    expect(readTimeWish('after 6', 'not a time')).toEqual({ k: 'none' });
  });
});
