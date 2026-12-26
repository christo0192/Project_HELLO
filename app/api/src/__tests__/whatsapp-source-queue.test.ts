/** M067 Sources: the reading queue (integrations/whatsapp/source-queue.ts). Every address, file and text is invented. */
import { describe, expect, it, vi } from 'vitest';
import { createSourceQueue, type SourceQueueDeps, type SourceReadJob, type SourceReader, type SourceReading } from '../integrations/whatsapp/source-queue.js';
import type { SourceReadStore, SourceRefusal } from '../integrations/whatsapp/source-store.js';

const URL_ = 'https://careers.example/private-plan';
const FILE = { buffer: Buffer.from('%PDF-1.7 secret handbook'), originalname: 'handbook-of-asha.pdf' };
const GOOD: SourceReading = { ok: true, kind: 'link', cut: false, sections: [{ title: 'Benefits', body: 'Health cover.', held: [], hidden: false, lock_reason: null }] };
const job = (n: number, over: Partial<SourceReadJob> = {}): SourceReadJob => ({ id: `s${n}`, attempt: 1, file: null, fileLabel: null, ...over });
const no = (status: string): SourceRefusal => ({ ok: false, status });

function harness(over: Partial<SourceQueueDeps> & { readStore?: Partial<SourceReadStore> } = {}) {
  const calls: unknown[][] = [];
  const logs: string[] = [];
  const store: SourceReadStore = {
    readStart: async (id, attempt) => { calls.push(['start', id, attempt]); return { ok: true, kind: 'link', url: URL_, all_jobs: true }; },
    readDone: async (r) => { calls.push(['done', r.id, r.attempt, r.kind, r.fileLabel, r.sections.length, r.cut]); return { ok: true, outcome: 'new' }; },
    readFailed: async (id, attempt, code, host) => { calls.push(['failed', id, attempt, code, host]); return { ok: true }; },
    ...over.readStore,
  };
  const reader: SourceReader = over.reader ?? { readLink: async () => GOOD, readFile: async () => ({ ...GOOD, kind: 'pdf' }) };
  const queue = createSourceQueue({ sleep: async () => undefined, log: (c) => logs.push(c), ...over, store, reader });
  return { queue, calls, logs };
}
/** A reader that waits until told. */
function slowReader() {
  const open: Array<(r: SourceReading) => void> = [];
  const wait = () => new Promise<SourceReading>((done) => { open.push(done); });
  return { reader: { readLink: wait, readFile: wait } as SourceReader, open };
}
const tick = () => new Promise((r) => { setImmediate(r); });

describe('the reading queue', () => {
  it('S13: start, then exactly one result, with the same attempt number', async () => {
    const h = harness();
    h.queue.reserve()!.start(job(1, { attempt: 4 }));
    await h.queue.idle();
    expect(h.calls).toEqual([['start', 's1', 4], ['done', 's1', 4, 'link', null, 1, false]]);
  });

  it('a file is read from memory with its shown name; the kind may change', async () => {
    const h = harness();
    h.queue.reserve()!.start(job(1, { file: FILE, fileLabel: 'Handbook.pdf' }));
    await h.queue.idle();
    expect(h.calls[1]).toEqual(['done', 's1', 1, 'pdf', 'Handbook.pdf', 1, false]);
  });

  it('S7: the reader is told whether the source is for all jobs, as the database says', async () => {
    const seen: unknown[] = [];
    const h = harness({
      reader: { readLink: async (url, o) => { seen.push([url, o]); return GOOD; }, readFile: async () => GOOD },
      readStore: { readStart: async () => ({ ok: true, kind: 'link', url: URL_, all_jobs: false }) },
    });
    h.queue.reserve()!.start(job(1));
    await h.queue.idle();
    expect(seen).toEqual([[URL_, { allJobs: false }]]);
  });

  it('one reading at a time and three waiting; the fourth place is refused, and order is kept', async () => {
    const s = slowReader();
    const h = harness({ reader: s.reader });
    for (let n = 1; n <= 4; n += 1) h.queue.reserve()!.start(job(n));
    expect(h.queue.reserve()).toBeNull();
    await tick();
    expect(h.calls).toEqual([['start', 's1', 1]]);
    for (let n = 0; n < 4; n += 1) { s.open[n]!(GOOD); await tick(); await tick(); }
    await h.queue.idle();
    expect(h.calls.filter((c) => c[0] === 'start').map((c) => c[1])).toEqual(['s1', 's2', 's3', 's4']);
    expect(h.queue.reserve()).not.toBeNull();
  });

  it('a reserved place counts before it is used, and is given back once however often release is called', () => {
    const h = harness();
    const places = [1, 2, 3, 4].map(() => h.queue.reserve()!);
    expect(h.queue.reserve()).toBeNull();
    places[0]!.release();
    places[0]!.release();
    expect(h.queue.reserve()).not.toBeNull();
    expect(h.queue.reserve()).toBeNull();
  });

  it('S15: a failure keeps its code; the host only with other_site', async () => {
    for (const [code, host, kept] of [['other_site', 'jobs.example', 'jobs.example'], ['login_needed', 'jobs.example', null], ['infected', undefined, null]] as const) {
      const h = harness({ reader: { readLink: async () => ({ ok: false, code, host }), readFile: async () => GOOD } });
      h.queue.reserve()!.start(job(1));
      await h.queue.idle();
      expect(h.calls[1]).toEqual(['failed', 's1', 1, code, kept]);
    }
  });

  it('a reader that throws, or names an odd code, ends as read_error, and the next one is read', async () => {
    let n = 0;
    const h = harness({ reader: { readLink: async () => { n += 1; if (n === 1) throw new Error(URL_); if (n === 2) return { ok: false, code: URL_ }; return GOOD; }, readFile: async () => GOOD } });
    for (const i of [1, 2, 3]) h.queue.reserve()!.start(job(i));
    await h.queue.idle();
    expect(h.calls.filter((c) => c[0] !== 'start').map((c) => [c[1], c[0], c[3]])).toEqual([['s1', 'failed', 'read_error'], ['s2', 'failed', 'read_error'], ['s3', 'done', 'link']]);
  });

  it('never an endless Reading: a reading that hangs ends as too_slow and the next one starts', async () => {
    const s = slowReader();
    const h = harness({ reader: s.reader, readLimitMs: 20 });
    h.queue.reserve()!.start(job(1));
    await h.queue.idle();
    expect(h.calls).toEqual([['start', 's1', 1], ['failed', 's1', 1, 'too_slow', null]]);
    s.open[0]!(GOOD);
    await tick();
    expect(h.calls).toHaveLength(2);
  });

  it('S13: an old attempt or a deleted source is dropped: nothing is read and nothing is written', async () => {
    for (const status of ['stale_attempt', 'not_found']) {
      const read = vi.fn(async () => GOOD);
      const h = harness({ reader: { readLink: read, readFile: read }, readStore: { readStart: async () => no(status) } });
      h.queue.reserve()!.start(job(1));
      await h.queue.idle();
      expect(read).not.toHaveBeenCalled();
      expect(h.calls).toEqual([]);
    }
  });

  it('a result the database refuses becomes read_error; a late one is dropped', async () => {
    const bad = harness({ readStore: { readDone: async () => no('invalid_request') } });
    bad.queue.reserve()!.start(job(1));
    await bad.queue.idle();
    expect(bad.calls.at(-1)).toEqual(['failed', 's1', 1, 'read_error', null]);
    const late = harness({ readStore: { readDone: async () => no('stale_attempt') } });
    late.queue.reserve()!.start(job(1));
    await late.queue.idle();
    expect(late.calls).toEqual([['start', 's1', 1]]);
  });

  it('a database that is away for a moment gets the result again', async () => {
    let n = 0;
    const h = harness({ readStore: { readDone: async () => { n += 1; return n < 3 ? no('db_error') : { ok: true, outcome: 'new' }; } } });
    h.queue.reserve()!.start(job(1));
    await h.queue.idle();
    expect(n).toBe(3);
    expect(h.calls).toEqual([['start', 's1', 1]]);
  });

  it('S13: a shutdown marks what runs and what waits as interrupted, takes no more, and a late result changes nothing', async () => {
    const s = slowReader();
    const h = harness({ reader: s.reader });
    h.queue.reserve()!.start(job(1));
    h.queue.reserve()!.start(job(2, { file: FILE, fileLabel: 'Handbook.pdf', attempt: 3 }));
    const held = h.queue.reserve()!;
    await tick();
    await h.queue.stop();
    expect(h.calls).toEqual([['start', 's1', 1], ['failed', 's1', 1, 'interrupted', null], ['failed', 's2', 3, 'interrupted', null]]);
    expect(h.queue.reserve()).toBeNull();
    held.start(job(4));
    s.open[0]!(GOOD);
    await tick();
    expect(h.calls.slice(3)).toEqual([['failed', 's4', 1, 'interrupted', null]]);
  });

  it('a shutdown does not wait for a database that does not answer', async () => {
    const s = slowReader();
    const h = harness({ reader: s.reader, stopLimitMs: 20, readStore: { readFailed: () => new Promise(() => undefined) } });
    h.queue.reserve()!.start(job(1));
    await tick();
    await h.queue.stop();
  });

  it('logs hold codes only: no address, file name, text or id', async () => {
    const h = harness({ reader: { readLink: async () => { throw new Error(URL_); }, readFile: async () => ({ ok: false, code: 'other_site', host: 'jobs.example' }) } });
    h.queue.reserve()!.start(job(1));
    h.queue.reserve()!.start(job(2, { file: FILE, fileLabel: 'Handbook.pdf' }));
    await h.queue.idle();
    await h.queue.stop();
    expect(h.logs.length).toBeGreaterThan(0);
    for (const l of h.logs) expect(l).toMatch(/^[a-z_]{1,60}$/);
    expect(h.logs.join(' ')).not.toMatch(/example|asha|handbook|s1|s2/i);
  });
});
