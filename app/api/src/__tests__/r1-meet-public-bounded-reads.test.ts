/**
 * 0153: readBounded (lib/r1/meet/public/bounded-reads.ts), the bounded concurrent Ashby reads of the
 * public booking match. Pinned: at most `limit` reads in flight, the results in the order of the
 * items, `check()` before every start, the first failure wins (no new start, the started ones are
 * awaited, never abandoned), and a bad limit throws before any read.
 */
import { describe, expect, it } from 'vitest';
import { readBounded } from '../lib/r1/meet/public/bounded-reads.js';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function probe() {
  let inFlight = 0, peak = 0;
  const started: number[] = [], settled: number[] = [];
  const read = async (item: number, delayTicks = (item * 7) % 5) => {
    inFlight++; peak = Math.max(peak, inFlight); started.push(item);
    try {
      for (let i = 0; i < delayTicks; i++) await tick();
      return item * 10;
    } finally { inFlight--; settled.push(item); }
  };
  return { read, peak: () => peak, inFlight: () => inFlight, started, settled };
}

describe('readBounded', () => {
  it('reads every item, at most `limit` at a time, results in item order whatever order they finish in', async () => {
    const p = probe(); const items = Array.from({ length: 60 }, (_, i) => i);
    const out = await readBounded(items, 8, (item) => p.read(item), () => {});
    expect(out).toEqual(items.map((i) => i * 10));
    expect(p.peak()).toBe(8);
    expect([...p.started].sort((a, b) => a - b)).toEqual(items);
    expect(p.inFlight()).toBe(0);
  });
  it('fewer items than the limit: one read each, all at once', async () => {
    const p = probe();
    expect(await readBounded([1, 2, 3], 8, (item) => p.read(item), () => {})).toEqual([10, 20, 30]);
    expect(p.peak()).toBe(3);
  });
  it('no items: no read, an empty answer', async () => {
    const p = probe();
    expect(await readBounded([], 8, (item: number) => p.read(item), () => { throw new Error('never'); })).toEqual([]);
    expect(p.started).toEqual([]);
  });
  it('limit 1 is the sequential loop it replaces', async () => {
    const p = probe();
    expect(await readBounded([3, 1, 2], 1, (item) => p.read(item), () => {})).toEqual([30, 10, 20]);
    expect(p.peak()).toBe(1);
    expect(p.started).toEqual([3, 1, 2]);
  });
  it.each([0, -1, 1.5, Number.NaN])('a bad limit (%s) throws before any read', async (limit) => {
    const p = probe();
    await expect(readBounded([1], limit, (item) => p.read(item), () => {})).rejects.toThrow('r1_public_bounded_reads_invalid');
    expect(p.started).toEqual([]);
  });
  it('the first failure wins: no new read starts, the started ones are awaited, then it is thrown', async () => {
    const p = probe(); const items = Array.from({ length: 40 }, (_, i) => i);
    const failure = new Error('ashby down');
    const read = async (item: number) => {
      if (item === 5) { await tick(); throw failure; }
      // A later, slower failure never replaces the first one.
      if (item === 6) { await tick(); await tick(); throw new Error('second'); }
      return p.read(item, 3);
    };
    await expect(readBounded(items, 8, read, () => {})).rejects.toBe(failure);
    // Items 0..7 started at once; nothing past the first wave of replacements, and nothing is still running.
    expect(Math.max(...p.started)).toBeLessThan(10);
    expect(p.inFlight()).toBe(0);
    expect(p.settled.length).toBe(p.started.length);
  });
  it('check() runs before every start; once it throws (the deadline passed) no read starts and that error is thrown', async () => {
    const p = probe(); let now = 0; let checks = 0;
    const deadline = new Error('deadline');
    const check = () => { checks++; if (now > 100) throw deadline; };
    const read = async (item: number) => { if (item === 3) now = 101; return p.read(item, 2); };
    await expect(readBounded(Array.from({ length: 50 }, (_, i) => i), 8, read, check)).rejects.toBe(deadline);
    // The first 8 started before the clock moved; no read started after it.
    expect(p.started.length).toBeLessThanOrEqual(8);
    expect(checks).toBeGreaterThan(p.started.length);
    expect(p.inFlight()).toBe(0);
  });
  it('a read that never settles is not abandoned: the answer waits for it (the Ashby client bounds each call)', async () => {
    let release!: () => void;
    const hanging = new Promise<number>((resolve) => { release = () => resolve(1); });
    let done = false;
    const run = readBounded([0, 1], 2, (item) => (item === 0 ? hanging : Promise.reject(new Error('fail'))), () => {})
      .catch((error: Error) => { done = true; return error.message; });
    await tick(); await tick();
    expect(done).toBe(false);
    release();
    expect(await run).toBe('fail');
  });
});
