/** M067 Sources: the reading queue (integrations/whatsapp/source-queue.ts). Every address, file and text is invented. */
import { describe, expect, it, vi } from 'vitest';
import { SOURCE_JUDGE_LIMIT_MS, type SourceJudge, type SourceJudgement } from '../integrations/whatsapp/source-judge.js';
import { createSourceQueue, SOURCE_READ_LIMIT_MS, type SourceQueueDeps, type SourceReadJob, type SourceReader, type SourceReading } from '../integrations/whatsapp/source-queue.js';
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
    judged: async (_id, sections) => ({ ok: true, sections: sections.map(() => ({ known: false, judged: null })) }),
    readStart: async (id, attempt) => { calls.push(['start', id, attempt]); return { ok: true, kind: 'link', url: URL_, all_jobs: true }; },
    readDone: async (r) => { calls.push(['done', r.id, r.attempt, r.kind, r.fileLabel, r.sections.length, r.cut]); return { ok: true, outcome: 'new' }; },
    readFailed: async (id, attempt, code, host) => { calls.push(['failed', id, attempt, code, host]); return { ok: true }; },
    ...over.readStore,
  };
  const reader: SourceReader = over.reader ?? { readLink: async () => GOOD, readFile: async () => ({ ...GOOD, kind: 'pdf' }) };
  const queue = createSourceQueue({ sleep: async () => undefined, log: (c) => logs.push(c), ...over, store, reader });
  return { queue, calls, logs };
}
/** Three sections, the judge that is asked about them, and what is saved. */
function judging(over: { known?: Array<{ known: boolean; judged: string[] | null }>; judge?: SourceJudge['judge']; store?: Partial<SourceReadStore> } = {}) {
  const asked: string[][] = [];
  const forAll: boolean[] = [];
  const saved: unknown[][] = [];
  const part = (title: string, body: string | null) => ({ title, body, held: body === null ? [{ text: 'Pay', reason: 'money' }] : [], hidden: false, lock_reason: null });
  const judge = over.judge ?? (async (s) => s.map(() => ['place'] as SourceJudgement));
  const h = harness({
    reader: { readLink: async () => ({ ...GOOD, sections: [part('Pay', null), part('Desk', 'Nobody has a fixed desk.'), part('Books', 'We like books.')] }), readFile: async () => GOOD },
    judge: { judge: (s, o) => { asked.push(s.map((x) => x.title)); forAll.push(o.allJobs); return judge(s, o); } },
    readStore: {
      ...(over.known ? { judged: async () => ({ ok: true, sections: over.known! }) } : {}),
      readDone: async (r) => { saved.push(r.sections.map((s) => s.judged ?? null)); return { ok: true, outcome: 'new' }; },
      ...over.store,
    },
  });
  const staff = async () => { h.queue.reserve()!.start(job(1)); await h.queue.idle(); };
  const night = () => h.queue.check(async () => ({ id: 's1', attempt: 2, url: URL_, all_jobs: true }));
  return { ...h, asked, forAll, saved, staff, night };
}
/** A reader that waits until told. */
function slowReader() {
  const open: Array<(r: SourceReading) => void> = [];
  const wait = () => new Promise<SourceReading>((done) => { open.push(done); });
  return { reader: { readLink: wait, readFile: wait } as SourceReader, open };
}
const tick = () => new Promise((r) => { setImmediate(r); });

describe('S39: every reading is judged before it is saved', () => {
  it('S39: each section with usable text is asked once and saved with its codes; what the word checks emptied never is', async () => {
    const j = judging();
    await j.staff();
    expect(j.asked).toEqual([['Desk', 'Books']]);
    expect(j.saved).toEqual([[null, ['place', 'judge_2'], ['place', 'judge_2']]]);
  });
  it('S61: the judge is told whether the source is for all jobs', async () => {
    for (const allJobs of [true, false]) {
      const j = judging({ store: { readStart: async () => ({ ok: true, kind: 'link', url: URL_, all_jobs: allJobs }) } });
      await j.staff();
      expect(j.forAll).toEqual([allJobs]);
    }
  });
  it('S39: at night only new and changed text is asked, and what nobody judged then stays not judged', async () => {
    const j = judging({ known: [{ known: false, judged: null }, { known: true, judged: null }, { known: false, judged: null }] });
    await j.night();
    expect(j.asked).toEqual([['Books']]);
    expect(j.saved).toEqual([[null, null, ['place', 'judge_2']]]);
  });
  it('S39: an unchanged page at night asks nothing', async () => {
    const j = judging({ known: [{ known: true, judged: null }, { known: true, judged: ['hours', 'judge_2'] }, { known: true, judged: ['judge_2'] }] });
    await j.night();
    expect(j.asked).toEqual([]);
    expect(j.saved).toEqual([[null, ['hours', 'judge_2'], ['judge_2']]]);
  });
  it('S67: an answer to the question of before is asked again, by staff and at night, and replaced', async () => {
    for (const how of ['staff', 'night'] as const) {
      const j = judging({ known: [{ known: true, judged: null }, { known: true, judged: ['hours'] }, { known: true, judged: [] }] });
      await j[how]();
      expect(j.asked, how).toEqual([['Desk', 'Books']]);
      expect(j.saved, how).toEqual([[null, ['place', 'judge_2'], ['place', 'judge_2']]]);
    }
  });
  it('S67: while the judge has no new answer the old one stays as it is (the database keeps it locked)', async () => {
    const j = judging({ known: [{ known: true, judged: null }, { known: true, judged: ['hours'] }, { known: true, judged: ['judge_2'] }], judge: async () => [null] });
    await j.night();
    expect(j.asked).toEqual([['Desk']]);
    expect(j.saved).toEqual([[null, ['hours'], ['judge_2']]]);
  });
  it('S39: staff who read the page again get another try for what was not judged, and keep the rest', async () => {
    const j = judging({ known: [{ known: true, judged: null }, { known: true, judged: null }, { known: true, judged: ['judge_2'] }] });
    await j.staff();
    expect(j.asked).toEqual([['Desk']]);
    expect(j.saved).toEqual([[null, ['place', 'judge_2'], ['judge_2']]]);
  });
  it('S39: a judge that fails, answers too little or cannot be reached: saved as not judged, the reading itself is good', async () => {
    for (const judge of [async () => { throw new Error('https://careers.example'); }, async () => [], async () => [null, null]] as Array<SourceJudge['judge']>) {
      const j = judging({ judge });
      await j.staff();
      expect(j.saved.map((s) => s.map((x) => x ?? null))).toEqual([[null, null, null]]);
      expect(j.logs.every((l) => /^[a-z_]+$/.test(l))).toBe(true);
    }
  });
  it('S39: the database cannot say what was judged before: everything is asked', async () => {
    const j = judging({ store: { judged: async () => no('db_error') } });
    await j.staff();
    expect(j.asked).toEqual([['Desk', 'Books']]);
    expect(j.logs).toEqual(['judged_db_error']);
  });
  it('S39: a shutdown while the judge works: nothing is saved', async () => {
    let answer: (a: SourceJudgement[]) => void = () => undefined;
    const j = judging({ judge: () => new Promise((done) => { answer = done; }) });
    j.queue.reserve()!.start(job(1));
    await vi.waitFor(() => expect(j.asked).toHaveLength(1));
    await j.queue.stop();
    answer([[], []]);
    await tick();
    expect(j.saved).toEqual([]);
    expect(j.calls.at(-1)).toEqual(['failed', 's1', 1, 'interrupted', null]);
  });
  it('S39: reading and judging together stay under the 10 minutes of the database', () => {
    expect(SOURCE_READ_LIMIT_MS + SOURCE_JUDGE_LIMIT_MS + 5_000).toBeLessThan(10 * 60_000 - 15_000);
  });
});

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
