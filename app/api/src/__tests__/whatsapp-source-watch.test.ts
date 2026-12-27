/**
 * M067 Sources: the daily check (integrations/whatsapp/source-watch.ts), its place in the reading queue and its
 * loop in the WhatsApp runtime. What a check may write is SQL's and is proven on real rows by
 * app/supabase/tests/whatsapp_sources_assert.sql; two connections claiming at once by
 * scripts/test-whatsapp-sources.sh. Every address and text is invented.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SOURCE_CHECKS_PER_TICK, createSourceWatch, inSourceCheckHours } from '../integrations/whatsapp/source-watch.js';
import { createSourceQueue, type SourceQueue, type SourceQueueDeps, type SourceReader, type SourceReading } from '../integrations/whatsapp/source-queue.js';
import type { SourceCheckItem, SourceReadStore, SourceRefusal, SourceStore } from '../integrations/whatsapp/source-store.js';
import { WHATSAPP_RUNTIME_BOUNDS, createWhatsappRuntime } from '../integrations/whatsapp/runtime.js';
import type { LexyStore, WhatsappStore } from '../integrations/whatsapp/store.js';

/** A time in India on 27 December 2026. */
const ist = (hms: string): Date => new Date(`2026-12-27T${hms}+05:30`);
const NIGHT = ist('02:00:00');
const url = (n: number) => `https://careers.example/plan-${n}`;
const good = (body = 'Health cover.'): SourceReading => ({ ok: true, kind: 'link', cut: false, sections: [{ title: 'Benefits', body, held: [], hidden: false, lock_reason: null }] });
const no = (status: string): SourceRefusal => ({ ok: false, status });
const link = (n: number): SourceCheckItem => ({ id: `s${n}`, attempt: 5, url: url(n), all_jobs: true });
const turn = () => new Promise((r) => { setImmediate(r); });

/** The database: the links due tonight. One claim takes a link away from every later one, as the row lock does. */
function database(due: SourceCheckItem[], over: Partial<SourceReadStore & Pick<SourceStore, 'checkClaim'>> = {}) {
  const calls: unknown[][] = [];
  const store: SourceReadStore & Pick<SourceStore, 'checkClaim'> = {
    judged: async (_id, sections) => ({ ok: true, sections: sections.map(() => ({ known: true, judged: null })) }),
    checkClaim: async (limit, now) => { calls.push(['claim', limit, now]); return { ok: true, items: due.splice(0, limit) }; },
    readStart: async (id) => { calls.push(['start', id]); return { ok: true, kind: 'link', url: url(9), all_jobs: false }; },
    readDone: async (r) => { calls.push(['done', r.id, r.attempt, r.kind, r.fileLabel, r.sections[0]!.body]); return { ok: true, outcome: 'same' }; },
    readFailed: async (id, attempt, code, host) => { calls.push(['failed', id, attempt, code, host]); return { ok: true }; },
    ...over,
  };
  return { store, calls, names: () => calls.map((c) => (c[0] === 'claim' ? 'claim' : `${String(c[0])} ${String(c[1])}`)) };
}
function server(db: ReturnType<typeof database>, o: { read?: SourceReader['readLink']; clock?: () => Date; armed?: () => boolean; queue?: Partial<SourceQueueDeps> } = {}) {
  const logs: string[] = [];
  const read = vi.fn(o.read ?? (async () => good()));
  const clock = o.clock ?? (() => NIGHT);
  const log = (c: string) => { logs.push(c); };
  const queue: SourceQueue = createSourceQueue({ store: db.store, reader: { readLink: read, readFile: read as never }, sleep: async () => undefined, clock, log, ...o.queue });
  return { queue, read, logs, tick: createSourceWatch({ store: db.store, queue, armed: o.armed ?? (() => true), clock, log }) };
}
/** A page that answers only when told. */
function slowPage() {
  const open: Array<(r: SourceReading) => void> = [];
  return { open, read: () => new Promise<SourceReading>((done) => { open.push(done); }) };
}

describe('the daily check of live links', () => {
  it('S14: 01:00 to 06:00 in India, both edges', async () => {
    for (const [at, open] of [['00:59:59', false], ['01:00:00', true], ['03:30:00', true], ['05:59:59', true], ['06:00:00', false], ['13:00:00', false], ['23:30:00', false]] as const) {
      expect([at, inSourceCheckHours(ist(at))]).toEqual([at, open]);
      const db = database([]);
      expect(await server(db, { clock: () => ist(at) }).tick()).toBe(false);
      // Outside the hours not one database call is made.
      expect([at, db.calls.length]).toEqual([at, open ? 1 : 0]);
    }
  });

  it('S14: at most two links a tick, one after the other, each with the answer of its own attempt', async () => {
    const db = database([link(1), link(2), link(3)]);
    const s = server(db);
    expect(SOURCE_CHECKS_PER_TICK).toBe(2);
    expect(await s.tick()).toBe(true);
    expect(db.calls).toEqual([
      ['claim', 1, NIGHT.toISOString()], ['done', 's1', 5, 'link', null, 'Health cover.'],
      ['claim', 1, NIGHT.toISOString()], ['done', 's2', 5, 'link', null, 'Health cover.'],
    ]);
    expect(s.read.mock.calls).toEqual([[url(1), { allJobs: true }], [url(2), { allJobs: true }]]);
    await s.tick();
    expect(db.names().slice(4)).toEqual(['claim', 'done s3', 'claim']);
    expect(s.logs).toEqual([]);
  });

  it('S25: the server switch off: no claim; the database switch off (an empty claim): nothing is fetched', async () => {
    const off = database([link(1)]);
    expect(await server(off, { armed: () => false }).tick()).toBe(false);
    expect(off.calls).toEqual([]);
    const db = database([]);
    const s = server(db);
    await s.tick();
    expect(db.names()).toEqual(['claim']);
    expect(s.read).not.toHaveBeenCalled();
  });

  it('S14: a changed and an unchanged page are sent alike as text: the database compares, and nothing here goes live', async () => {
    for (const outcome of ['same', 'kept', 'changed']) {
      const db = database([link(1)], { readDone: async (r) => { db.calls.push(['done', r.id, r.sections[0]!.body]); return { ok: true, outcome }; } });
      const s = server(db, { read: async () => good(`text ${outcome}`) });
      await s.tick();
      expect(db.calls[1]).toEqual(['done', 's1', `text ${outcome}`]);
      expect(db.names()).toEqual(['claim', 'done s1', 'claim']);
      expect(s.logs).toEqual([]);
    }
  });

  it('S14: a page that cannot be read is recorded with its code, once, and the next link is still checked', async () => {
    const db = database([link(1), link(2)]);
    const s = server(db, { read: async (u) => (u === url(1) ? { ok: false, code: 'site_error' } : { ok: false, code: 'other_site', host: 'jobs.example' }) });
    await s.tick();
    expect(db.calls.filter((c) => c[0] !== 'claim')).toEqual([['failed', 's1', 5, 'site_error', null], ['failed', 's2', 5, 'other_site', 'jobs.example']]);
    expect(s.logs).toEqual(['check_failed_site_error', 'check_failed_other_site']);
    const thrown = database([link(1)]);
    const t = server(thrown, { read: async () => { throw new Error(url(1)); } });
    await t.tick();
    expect(thrown.calls[1]).toEqual(['failed', 's1', 5, 'read_error', null]);
    expect(t.logs.join(' ')).not.toMatch(/example|s1/);
  });

  it('S13: staff asked for a new reading meanwhile: the late check is dropped, nothing is written over theirs', async () => {
    const db = database([link(1)], { readDone: async () => no('stale_attempt') });
    const s = server(db);
    await s.tick();
    expect(db.names()).toEqual(['claim', 'claim']);
    expect(s.logs).toEqual([]);
  });

  it('a claim that fails is one log code and ends the tick; before the migration nothing is logged', async () => {
    for (const [status, logs] of [['db_error', ['check_claim_db_error']], ['not_deployed', []]] as const) {
      const db = database([], { checkClaim: async () => { db.calls.push(['claim']); return no(status); } });
      const s = server(db);
      expect(await s.tick()).toBe(false);
      expect([db.calls.length, s.logs]).toEqual([1, logs]);
      expect(s.queue.reserve()).not.toBeNull();
    }
  });
});

describe('the daily check beside the readings of staff', () => {
  it('S12: while a reading of staff runs, waits or has a place, no link is claimed', async () => {
    const page = slowPage();
    const db = database([link(1)]);
    const s = server(db, { read: page.read });
    const place = s.queue.reserve()!;
    await s.tick();
    expect(db.calls).toEqual([]);
    place.start({ id: 'staff', attempt: 1, file: null, fileLabel: null });
    await turn();
    await s.tick();
    expect(db.names()).toEqual(['start staff']);
    page.open[0]!(good());
    await s.queue.idle();
    expect(db.names()).toEqual(['start staff', 'done staff']);
  });

  it('staff who add a page during a check are next: before the second link, and never beside the first', async () => {
    const page = slowPage();
    const db = database([link(1), link(2)]);
    const s = server(db, { read: page.read });
    const tick = s.tick();
    await turn();
    // One runs and three wait, as always.
    for (const n of [1, 2, 3]) s.queue.reserve()!.start({ id: `staff${n}`, attempt: 1, file: null, fileLabel: null });
    expect(s.queue.reserve()).toBeNull();
    await turn();
    expect(db.names()).toEqual(['claim']);
    page.open[0]!(good());
    await tick;
    await turn();
    expect(db.names()).toEqual(['claim', 'done s1', 'start staff1']);
    for (const n of [1, 2, 3]) { page.open[n]!(good()); await turn(); await turn(); }
    await s.queue.idle();
    expect(db.names().slice(3)).toEqual(['done staff1', 'start staff2', 'done staff2', 'start staff3', 'done staff3']);
    expect(page.open).toHaveLength(4);
  });

  it('staff who arrive while the claim is on its way wait for that one link', async () => {
    let give: (v: { ok: true; items: SourceCheckItem[] }) => void = () => undefined;
    const db = database([], { checkClaim: () => new Promise((done) => { give = done; }) });
    const s = server(db);
    const tick = s.tick();
    s.queue.reserve()!.start({ id: 'staff', attempt: 1, file: null, fileLabel: null });
    await turn();
    expect(db.calls).toEqual([]);
    give({ ok: true, items: [link(1)] });
    await tick;
    await s.queue.idle();
    expect(db.names()).toEqual(['done s1', 'start staff', 'done staff']);
  });

  it('a claim that never answers gives the place back', async () => {
    const db = database([], { checkClaim: () => new Promise(() => undefined) });
    const s = server(db, { queue: { claimLimitMs: 20 } });
    expect(await s.tick()).toBe(false);
    s.queue.reserve()!.start({ id: 'staff', attempt: 1, file: null, fileLabel: null });
    await s.queue.idle();
    expect(db.names()).toEqual(['start staff', 'done staff']);
  });
});

describe('two servers and a shutdown', () => {
  it('two servers at the same moment: the claim decides, every link is read once', async () => {
    const db = database([link(1), link(2), link(3)]);
    const [a, b] = [server(db), server(db)];
    await Promise.all([a.tick(), b.tick()]);
    expect([...a.read.mock.calls, ...b.read.mock.calls].map((c) => c[0]).sort()).toEqual([url(1), url(2), url(3)]);
    // No memory of the night on either side: each tick asks the database again.
    await a.tick();
    expect(db.names().at(-1)).toBe('claim');
  });

  it('S13: a shutdown in the middle marks the link as interrupted, ends the tick at once and claims no more', async () => {
    const page = slowPage();
    const db = database([link(1), link(2)]);
    const s = server(db, { read: page.read });
    const tick = s.tick();
    await turn();
    await s.queue.stop();
    await tick; // the page never answered
    expect(db.calls.slice(1)).toEqual([['failed', 's1', 5, 'interrupted', null]]);
    page.open[0]!(good());
    await turn();
    await s.tick();
    expect(db.names()).toEqual(['claim', 'failed s1']);
  });

  it('a shutdown during the claim: the link that still comes back is marked too', async () => {
    let give: (v: { ok: true; items: SourceCheckItem[] }) => void = () => undefined;
    const db = database([], { checkClaim: () => new Promise((done) => { give = done; }) });
    const s = server(db);
    const tick = s.tick();
    setTimeout(() => give({ ok: true, items: [link(1)] }), 10);
    await s.queue.stop(); // not before the mark: the process ends after this
    expect(db.calls).toEqual([['failed', 's1', 5, 'interrupted', null]]);
    expect(await tick).toBe(false);
    expect(s.read).not.toHaveBeenCalled();
  });

  it('a shutdown does not wait for a database that does not answer, in the claim or in the mark', async () => {
    const silent = () => new Promise<never>(() => undefined);
    for (const over of [{ checkClaim: silent }, { readFailed: silent }]) {
      const s = server(database([link(1)], over), { read: slowPage().read, queue: { stopLimitMs: 20 } });
      const tick = s.tick();
      await turn();
      await s.queue.stop();
      await tick;
    }
  });
});

describe('the loop in the WhatsApp runtime', () => {
  afterEach(() => { vi.useRealTimers(); });
  const ENV = { WHATSAPP_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'token-invented-one', WHATSAPP_PHONE_NUMBER_ID: '100000000001' };
  const runtime = (extra: Record<string, string>, db: ReturnType<typeof database>, clock: () => Date = () => NIGHT) => {
    const s = server(db);
    const rt = createWhatsappRuntime({
      env: { ...ENV, ...extra } as NodeJS.ProcessEnv,
      store: new Proxy({}, { get: () => async () => ({ status: 'ok', items: [] }) }) as unknown as WhatsappStore,
      lexyStore: new Proxy({}, { get: () => async () => ({ status: 'not_deployed', items: [] }) }) as unknown as LexyStore,
      lexyPreflight: null,
      lexyBooking: () => ({ publicOn: false, bookUrl: null, requireR1Stage: false }),
      client: { sendTemplate: vi.fn(), sendReply: vi.fn() } as never,
      clock,
      sources: { store: db.store, queue: s.queue },
    })!;
    return { rt, read: s.read, loops: rt.scheduler.health().loops.map((l) => l.name) };
  };

  it('S25: no loop, so no timer and no call, while WHATSAPP_SOURCES_ENABLED or Bot knowledge is off', async () => {
    const today = ['whatsapp-sender', 'whatsapp-reconcile', 'whatsapp-chat'];
    for (const extra of [{}, { WHATSAPP_SOURCES_ENABLED: 'false' }, { WHATSAPP_SOURCES_ENABLED: '1' }, { WHATSAPP_SOURCES_ENABLED: 'true', WHATSAPP_KNOWLEDGE_ENABLED: 'off' }] as Array<Record<string, string>>) {
      const db = database([link(1)]);
      const r = runtime(extra, db);
      expect(r.loops).toEqual(today);
      await r.rt.tickAll();
      await r.rt.stop();
      expect(db.calls).toEqual([]);
    }
    const db = database([link(1)]);
    const on = runtime({ WHATSAPP_SOURCES_ENABLED: 'true' }, db);
    expect(on.loops).toEqual([...today, 'whatsapp-source-check']);
    await on.rt.tickAll();
    await on.rt.stop();
    expect(db.names()).toEqual(['claim', 'done s1', 'claim']);
  });

  it('enough ticks for every source in one night, a tick each quarter hour whatever SCHEDULER_INTERVAL_MODE says', async () => {
    // 5 hours, 4 ticks an hour, 2 links: 40 places for at most 30 open sources (0259 whatsapp_source_max_open).
    expect((5 * 60 * 60_000) / WHATSAPP_RUNTIME_BOUNDS.sourceCheckPollMs * SOURCE_CHECKS_PER_TICK).toBeGreaterThanOrEqual(30);
    vi.useFakeTimers({ now: ist('00:50:00') });
    const db = database([]);
    const { rt } = runtime({ WHATSAPP_SOURCES_ENABLED: 'true' }, db, () => new Date());
    rt.scheduler.start();
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000); // to 06:50
    const at = db.calls.map((c) => Date.parse(c[2] as string));
    expect(at).toHaveLength(20);
    expect(at[0]).toBeGreaterThanOrEqual(ist('01:00:00').getTime());
    expect(at[0]).toBeLessThan(ist('01:01:00').getTime());
    expect(at.at(-1)).toBeLessThan(ist('05:46:00').getTime());
    await rt.stop();
  });
});
