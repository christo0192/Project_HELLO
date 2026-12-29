/**
 * Résumés that wait for the virus scanner are scanned together (lib/malware-scanner.ts), and the parser takes the
 * scanner's place while it runs (lib/resume-parser-pool.ts).
 *
 * The stand-in for `clamscan` answers as version 1.4.6 did for several files (measured 28 December 2026): 0 when
 * every file was read and none matched, 1 when one matched, 2 when one could not be read and none matched.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Done = (error: Error | null, stdout?: string, stderr?: string) => void;
interface Run { files: string[]; contents: string[]; args: string[]; finish: () => void }

const fake = vi.hoisted(() => ({
  runs: [] as Run[],
  active: 0,
  mostAtOnce: 0,
  /** true: every run waits for finish(). */
  hold: false,
}));

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: (_command: string, args: string[], _options: unknown, done: Done) => {
    const files = args.filter((a) => !a.startsWith('--'));
    const contents = files.map((f) => readFileSync(f, 'utf-8'));
    fake.active += 1;
    fake.mostAtOnce = Math.max(fake.mostAtOnce, fake.active);
    const finish = () => {
      fake.active -= 1;
      if (contents.some((c) => c.includes('SLOW'))) return done(Object.assign(new Error('late'), { killed: true, signal: 'SIGTERM' }));
      if (contents.some((c) => c.includes('BAD'))) return done(Object.assign(new Error('found'), { code: 1 }));
      if (contents.some((c) => c.includes('UNREADABLE'))) return done(Object.assign(new Error('error'), { code: 2 }));
      return done(null, '', '');
    };
    fake.runs.push({ files, contents, args, finish });
    if (!fake.hold) setImmediate(finish);
  },
}));

const { ClamAvScanner, ClamScanGate, MAX_FILES_PER_SCAN } = await import('../lib/malware-scanner.js');
const { parseInScannersPlace } = await import('../lib/resume-parser-pool.js');
const { ParserOverloadError } = await import('../lib/resume-parser.js');

const fresh = async () => ({ fresh: true, reason: null }) as never;
const scannerOn = (gate: InstanceType<typeof ClamScanGate>, dbDir = '/db') => new ClamAvScanner('clamscan', 30_000, fresh, gate, dbDir);
const file = (text: string) => Buffer.from(text);
const until = (ok: () => boolean) => vi.waitFor(() => { if (!ok()) throw new Error('not yet'); });

/** The first file goes in alone and is held there; the others arrive meanwhile. */
async function whileOneRuns(gate: InstanceType<typeof ClamScanGate>, texts: string[]) {
  const scanner = scannerOn(gate);
  fake.hold = true;
  const first = scanner.scan(file('first'));
  await until(() => fake.runs.length === 1);
  const others = texts.map((t) => scanner.scan(file(t)));
  await new Promise((r) => setTimeout(r, 20));
  expect(fake.runs).toHaveLength(1);
  fake.hold = false;
  fake.runs[0]!.finish();
  expect((await first).status).toBe('clean');
  return Promise.all(others);
}

beforeEach(() => { fake.runs.length = 0; fake.active = 0; fake.mostAtOnce = 0; fake.hold = false; });

describe('files that wait for the scanner', () => {
  it('a file that finds the scanner free is scanned alone, as before', async () => {
    expect(await scannerOn(new ClamScanGate(3)).scan(file('one'))).toMatchObject({ safe: true, status: 'clean' });
    expect(fake.runs.map((r) => r.contents)).toEqual([['one']]);
    expect(fake.runs[0]!.args.slice(0, 3)).toEqual(['--database=/db', '--no-summary', '--infected']);
  });

  it('those that arrive during a scan share the next one', async () => {
    const results = await whileOneRuns(new ClamScanGate(3), ['a', 'b', 'c']);
    expect(results.map((r) => r.status)).toEqual(['clean', 'clean', 'clean']);
    expect(fake.runs.map((r) => r.contents)).toEqual([['first'], ['a', 'b', 'c']]);
    expect(fake.mostAtOnce).toBe(1);
  });

  it('a match is the answer for its own file only', async () => {
    const results = await whileOneRuns(new ClamScanGate(3), ['a', 'BAD', 'c']);
    expect(results.map((r) => [r.safe, r.status])).toEqual([[true, 'clean'], [false, 'infected'], [true, 'clean']]);
    expect(fake.runs.map((r) => r.contents)).toEqual([['first'], ['a', 'BAD', 'c'], ['a'], ['BAD'], ['c']]);
    expect(fake.mostAtOnce).toBe(1);
  });

  it.each([['UNREADABLE', 'scanner_error'], ['SLOW', 'scanner_timeout']])('%s: the others are scanned by themselves', async (text, status) => {
    const results = await whileOneRuns(new ClamScanGate(3), ['a', text, 'c']);
    expect(results.map((r) => [r.safe, r.status])).toEqual([[true, 'clean'], [false, status], [true, 'clean']]);
    expect(fake.runs.slice(2).map((r) => r.contents)).toEqual([['a'], [text], ['c']]);
  });

  it('a match and an unreadable file in one run: neither passes', async () => {
    const results = await whileOneRuns(new ClamScanGate(3), ['UNREADABLE', 'BAD']);
    expect(results.map((r) => r.status)).toEqual(['scanner_error', 'infected']);
  });

  it('a full run is closed, and the next file opens another', async () => {
    const texts = Array.from({ length: MAX_FILES_PER_SCAN + 1 }, (_, i) => `f${i}`);
    const results = await whileOneRuns(new ClamScanGate(3), texts);
    expect(results.every((r) => r.safe)).toBe(true);
    expect(fake.runs.map((r) => r.contents.length)).toEqual([1, MAX_FILES_PER_SCAN, 1]);
  });

  it('when the line is full, every file of that run is told so, and none passes', async () => {
    const gate = new ClamScanGate(0);
    const place = gate.tryAcquire();
    const scanner = scannerOn(gate);
    const results = await Promise.all([scanner.scan(file('a')), scanner.scan(file('b'))]);
    expect(results.map((r) => [r.safe, r.status])).toEqual([[false, 'scanner_busy'], [false, 'scanner_busy']]);
    expect(fake.runs).toHaveLength(0);
    place!();
    expect((await scanner.scan(file('c'))).status).toBe('clean');
  });

  it('files for another signature folder do not share a run', async () => {
    const gate = new ClamScanGate(3);
    const place = gate.tryAcquire();
    const both = [scannerOn(gate).scan(file('a')), scannerOn(gate, '/other').scan(file('b'))];
    await new Promise((r) => setTimeout(r, 10));
    place!();
    expect((await Promise.all(both)).every((r) => r.safe)).toBe(true);
    expect(fake.runs.map((r) => [r.args[0], r.contents])).toEqual([['--database=/db', ['a']], ['--database=/other', ['b']]]);
  });

  it('nothing of the files stays on the disk', async () => {
    await whileOneRuns(new ClamScanGate(3), ['a', 'BAD', 'c']);
    const folders = new Set(fake.runs.flatMap((r) => r.files).map((f) => dirname(f)));
    expect(folders.size).toBe(2);
    for (const folder of folders) expect(existsSync(folder)).toBe(false);
  });
});

describe('the parser in the scanner\'s place', () => {
  const parsed = { text: 't' } as never;

  it('waits for a scan, and a scan waits for it', async () => {
    const gate = new ClamScanGate(3);
    const seen: string[] = [];
    let end = () => {};
    const parse = parseInScannersPlace(gate, 1_000, () => new Promise((resolve) => { seen.push('parse'); end = () => resolve(parsed); }));
    const place = gate.tryAcquire();
    const parsing = parse(file('x'), 'application/pdf');
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([]);
    place!();
    await until(() => seen.length === 1);
    const scanning = scannerOn(gate).scan(file('a'));
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.runs).toHaveLength(0);
    end();
    expect(await parsing).toBe(parsed);
    expect((await scanning).status).toBe('clean');
  });

  it('gives the place back after a failure, and says "overloaded" when its turn does not come', async () => {
    const gate = new ClamScanGate(3);
    await expect(parseInScannersPlace(gate, 1_000, async () => { throw new Error('broken'); })(file('x'), 'application/pdf')).rejects.toThrow('broken');
    const place = gate.tryAcquire();
    expect(place).not.toBeNull();
    await expect(parseInScannersPlace(gate, 5, async () => parsed)(file('x'), 'application/pdf')).rejects.toBeInstanceOf(ParserOverloadError);
  });
});
