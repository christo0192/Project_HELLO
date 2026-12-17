/**
 * Independent tests: the bridge page reads the governor tuning (`gov`, `tmax`) from the same URL
 * fragment as the Meet ticket (`#t=<ticket>`). Written from the rules, not the implementation:
 *
 *   - no tuning keys = no tuning at all (today's page), and the ticket is captured exactly as before;
 *   - the tuning never weakens the ticket: reading it neither strips, stores, logs nor returns the
 *     ticket, and a hostile fragment (repeated keys, out-of-range or encoded numbers, very long values,
 *     `gov` hidden inside the ticket value, control characters, a missing `location`) never throws and
 *     never changes what the ticket capture gets;
 *   - the reading must happen before the strip: after `captureMeetTicket` there is nothing to read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureMeetTicket, R1_MEET_PATH, readMeetTileChoice, readMeetTileTuning } from '../../lib/r1/r1-link';

const TICKET = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCd'; // 43 base64url characters, as minted
const OTHER = 'Zz'.repeat(22);

function fakeWindow(hash: string) {
  const replaceState = vi.fn();
  return { win: { location: { hash }, history: { replaceState } } as unknown as Window, replaceState };
}

/** The tuning, the tile and the ticket the page gets from one fragment, read in the page's order. */
function pageReads(hash: string) {
  const { win, replaceState } = fakeWindow(hash);
  const tuning = readMeetTileTuning(win);
  const tile = readMeetTileChoice(win);
  expect(replaceState).not.toHaveBeenCalled();
  const ticket = captureMeetTicket(win);
  expect(replaceState).toHaveBeenCalledTimes(1);
  expect(replaceState).toHaveBeenCalledWith(null, '', R1_MEET_PATH);
  return { tuning, tile, ticket };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the fragments the API writes', () => {
  it.each([
    [`#t=${TICKET}`, null, 'glow'],
    [`#t=${TICKET}&tile=classic`, null, 'classic'],
    [`#t=${TICKET}&gov=gentle`, { mode: 'gentle', maxQuality: null }, 'glow'],
    [`#t=${TICKET}&tmax=1`, { mode: 'hold', maxQuality: 1 }, 'glow'],
    [`#t=${TICKET}&tmax=4`, { mode: 'hold', maxQuality: 4 }, 'glow'],
    [`#t=${TICKET}&gov=gentle&tmax=2`, { mode: 'gentle', maxQuality: 2 }, 'glow'],
    [`#t=${TICKET}&tile=classic&gov=gentle&tmax=3`, { mode: 'gentle', maxQuality: 3 }, 'classic'],
  ] as const)('%s', (hash, tuning, tile) => {
    expect(pageReads(hash)).toEqual({ tuning, tile, ticket: TICKET });
  });

  it('the tuning carries the two settings only: never the ticket', () => {
    const { win } = fakeWindow(`#t=${TICKET}&gov=gentle&tmax=2`);
    const tuning = readMeetTileTuning(win)!;
    expect(Object.keys(tuning).sort()).toEqual(['maxQuality', 'mode']);
    expect(JSON.stringify(tuning)).not.toContain(TICKET);
    expect(JSON.stringify(tuning)).not.toContain(TICKET.slice(0, 8));
  });

  it('reading the tuning touches no storage, no history and no console', () => {
    const storage = [
      vi.spyOn(Storage.prototype, 'getItem'),
      vi.spyOn(Storage.prototype, 'setItem'),
      vi.spyOn(Storage.prototype, 'removeItem'),
    ];
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    const { win, replaceState } = fakeWindow(`#t=${TICKET}&gov=gentle&tmax=x`);
    readMeetTileTuning(win);
    for (const spy of [...storage, ...consoles]) expect(spy).not.toHaveBeenCalled();
    expect(replaceState).not.toHaveBeenCalled();
  });
});

describe('hostile fragments never break the page or the ticket', () => {
  it.each([
    // Values the API never writes: today's governor, no limit.
    [`#t=${TICKET}&gov=hold`, null],
    [`#t=${TICKET}&gov=GENTLE`, null],
    [`#t=${TICKET}&gov=gentle%00`, null],
    [`#t=${TICKET}&gov=%20gentle`, null],
    [`#t=${TICKET}&gov=`, null],
    [`#t=${TICKET}&gov`, null],
    [`#t=${TICKET}&tmax=9`, null],
    [`#t=${TICKET}&tmax=-1`, null],
    [`#t=${TICKET}&tmax=0`, null],
    [`#t=${TICKET}&tmax=5`, null],
    [`#t=${TICKET}&tmax=1e1`, null],
    [`#t=${TICKET}&tmax=1e0`, null],
    [`#t=${TICKET}&tmax=01`, null],
    [`#t=${TICKET}&tmax=1.0`, null],
    [`#t=${TICKET}&tmax=0x2`, null],
    [`#t=${TICKET}&tmax=%202`, null],
    [`#t=${TICKET}&tmax=2%20`, null],
    [`#t=${TICKET}&tmax=%C2%B2`, null], // superscript two
    [`#t=${TICKET}&tmax=%D9%A3`, null], // Arabic-Indic three
    [`#t=${TICKET}&tmax=Infinity`, null],
    [`#t=${TICKET}&tmax=`, null],
    [`#t=${TICKET}&gov=%E0%A4%A`, null], // malformed percent-encoding
    [`#t=${TICKET}&gov=gentle&tmax=-1`, { mode: 'gentle', maxQuality: null }],
    [`#t=${TICKET}&gov=hold&tmax=2`, { mode: 'hold', maxQuality: 2 }],
    // Order does not matter.
    [`#gov=gentle&tmax=2&t=${TICKET}`, { mode: 'gentle', maxQuality: 2 }],
    [`#tmax=4&t=${TICKET}`, { mode: 'hold', maxQuality: 4 }],
  ] as const)('%s', (hash, tuning) => {
    const reads = pageReads(hash);
    expect(reads.tuning).toEqual(tuning);
    expect(reads.ticket).toBe(TICKET);
  });

  it('repeated keys: one of the written values (never a mix, never junk), the ticket intact', () => {
    const gov = pageReads(`#t=${TICKET}&gov=gentle&gov=hold`);
    expect([null, { mode: 'gentle', maxQuality: null }]).toContainEqual(gov.tuning);
    expect(gov.ticket).toBe(TICKET);
    const tmax = pageReads(`#t=${TICKET}&tmax=1&tmax=4`);
    expect([{ mode: 'hold', maxQuality: 1 }, { mode: 'hold', maxQuality: 4 }]).toContainEqual(tmax.tuning);
    expect(tmax.ticket).toBe(TICKET);
  });

  it('`%31` decodes to the digit 1 (what the API writes for 1) or is refused: never anything else', () => {
    const reads = pageReads(`#t=${TICKET}&tmax=%31`);
    expect([null, { mode: 'hold', maxQuality: 1 }]).toContainEqual(reads.tuning);
    expect(reads.ticket).toBe(TICKET);
  });

  it('very long values: refused quickly, the ticket intact', () => {
    for (const hash of [
      `#t=${TICKET}&gov=${'g'.repeat(1_000_000)}`,
      `#t=${TICKET}&tmax=${'1'.repeat(1_000_000)}`,
      `#t=${TICKET}${'&gov=gentle'.repeat(50_000)}&gov=x`,
      `#t=${TICKET}&${'x'.repeat(500_000)}=${'y'.repeat(500_000)}`,
    ]) {
      const began = performance.now();
      const reads = pageReads(hash);
      expect(performance.now() - began).toBeLessThan(10_000);
      expect(reads.ticket).toBe(TICKET);
      expect(reads.tuning === null || reads.tuning.mode === 'gentle').toBe(true);
    }
  });

  it('`gov` hidden in the ticket value is not a setting, and the ticket is refused for its shape', () => {
    for (const hash of [
      `#t=${TICKET}gov=gentle`,
      `#t=${TICKET}%26gov%3Dgentle`,
      `#t=${TICKET}%26tmax%3D4`,
      `#t=${encodeURIComponent(`${TICKET}&gov=gentle&tmax=1`)}`,
    ]) {
      const reads = pageReads(hash);
      expect(reads.tuning, hash).toBeNull();
      expect(reads.ticket, hash).toBeNull();
    }
  });

  it('a ticket next to tuning keys is still the first `t`, and only a ticket-shaped one', () => {
    expect(pageReads(`#t=${TICKET}&t=${OTHER}&gov=gentle`).ticket).toBe(TICKET);
    expect(pageReads(`#gov=gentle&t=short`).ticket).toBeNull();
    expect(pageReads(`#gov=gentle`)).toEqual({ tuning: { mode: 'gentle', maxQuality: null }, tile: 'glow', ticket: null });
  });

  it('nothing to read: an empty fragment, no fragment, no location, a throwing location', () => {
    for (const hash of ['', '#', '#&', '#=', '#&&&']) expect(readMeetTileTuning(fakeWindow(hash).win), hash).toBeNull();
    expect(readMeetTileTuning({} as Window)).toBeNull();
    expect(readMeetTileTuning({ location: {} } as unknown as Window)).toBeNull();
    expect(readMeetTileTuning({ location: { hash: null } } as unknown as Window)).toBeNull();
    const throwing = {} as Window;
    Object.defineProperty(throwing, 'location', { get: () => { throw new Error('no location'); } });
    expect(readMeetTileTuning(throwing)).toBeNull();
    const throwingHash = { location: {} } as unknown as Window;
    Object.defineProperty(throwingHash.location, 'hash', { get: () => { throw new Error('no hash'); } });
    expect(readMeetTileTuning(throwingHash)).toBeNull();
  });
});

describe('the order on a real page: read before the strip, never after', () => {
  it('the real window: the tuning is there before the capture and gone after it, with the ticket', () => {
    window.history.replaceState(null, '', `${R1_MEET_PATH}#t=${TICKET}&gov=gentle&tmax=2`);
    expect(readMeetTileTuning()).toEqual({ mode: 'gentle', maxQuality: 2 });
    expect(captureMeetTicket()).toBe(TICKET);
    expect(window.location.hash).toBe('');
    expect(window.location.pathname + window.location.search).toBe(R1_MEET_PATH);
    // Read after the strip, there is nothing left: the page must read first (it does, at first render).
    expect(readMeetTileTuning()).toBeNull();
  });
});
