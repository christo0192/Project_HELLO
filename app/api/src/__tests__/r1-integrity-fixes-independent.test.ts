/**
 * The three fixes of e6682de1, tested independently of the builder:
 *  - every integrity read is raced against a 5 s timer (production timers): a read answering at 4.9 s
 *    is used, one at 5.1 s counts as read_failed; a late rejection never becomes an unhandled
 *    rejection; no timer is left behind once the run settles; the whole wait stays within the stated
 *    50.5 s (R1_INTEGRITY_WORST_CASE_MS);
 *  - the utterances route has its own 512 kB body limit, mounted ahead of the 64 kB parser of
 *    /api/internal/r1, and no other internal R1 route changed its limit or its authentication;
 *  - lone UTF-16 surrogates in text become U+FFFD before the insert, at the start, the middle, the
 *    end and at the 400-character cut.
 * The verdict must stand in every case (the owner's rule: nothing here may block, fail or delay it
 * beyond the stated bound).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const shared = vi.hoisted(() => ({ from: null as null | ((table: string) => unknown) }));
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => {
      if (!shared.from) throw new Error('no fake database');
      return shared.from(table);
    },
    rpc: async () => ({ data: null, error: { message: 'no rpc in this test' } }),
  },
  RESUME_BUCKET: 'resumes_v2',
}));

import {
  ROUND_ID,
  SESSION_ID,
  baseTables,
  createFakeDb,
  happyRpc,
  type FakeDb,
  type Row,
  type Tables,
} from './support/r1-fake-db.js';
import { cleanLogRows, interviewRows, modelAnswer } from './support/r1-scorer.js';
import {
  R1_INTEGRITY_READ_TIMEOUT_MS,
  R1_INTEGRITY_WORST_CASE_MS,
  runR1Assessment,
} from '../services/r1-assessment.js';
import { R1_METRICS } from '../lib/r1/rubric.js';
import { R1_INTEGRITY_UTTERANCES_BODY_LIMIT, r1IntegrityStoredText } from '../routes/r1-integrity-utterances.js';

const NOW = new Date('2026-10-06T10:30:00Z');
const INTERVENTIONS = 'r1_integrity_interventions';
const UTTERANCES = 'r1_integrity_utterances';

const turns = interviewRows();
const scores = Object.fromEntries(R1_METRICS.map((metric) => [metric.key, 3]));
const infer = () => vi.fn(async (_prompt: string) => modelAnswer(turns, scores));

function logRows(count?: number) {
  return cleanLogRows().map((row) => (row.event_type === 'session_facts' && count !== undefined
    ? { ...row, payload: { ...(row.payload as Record<string, unknown>), integrity_utterances: count } }
    : row));
}

function utteranceRows(n: number): Row[] {
  return Array.from({ length: n }, (_v, i) => ({
    session_id: SESSION_ID, round_id: ROUND_ID, speaker: 'bot', transcript_turn_index: 50_000 + i, kind: 'face_repeat', text: 'x',
  }));
}

function tables(options: { count?: number; utterances?: number } = {}): Tables {
  const t = baseTables();
  t.transcript_turns = turns.map((row) => ({ ...row, session_id: SESSION_ID, is_gate: false }));
  t.r1_admin_log = logRows(options.count).map((row) => ({ ...row, session_id: SESSION_ID, round_id: ROUND_ID }));
  if (options.utterances !== undefined) t[UTTERANCES] = utteranceRows(options.utterances);
  return t;
}

type Behaviour = { kind: 'ok' } | { kind: 'hang' } | { kind: 'delay'; ms: number } | { kind: 'late_reject'; ms: number };

/** Read N (1-based) of `table` behaves as `plan(N)`; the delayed ones answer with the real rows. */
function script(db: FakeDb, table: string, plan: (read: number) => Behaviour): { reads: () => number } {
  const from = db.client.from;
  let reads = 0;
  db.client.from = (name: string) => {
    const q = from(name);
    if (name !== table) return q;
    reads += 1;
    const step = plan(reads);
    const realThen = q.then;
    if (step.kind === 'hang') q.then = () => new Promise(() => undefined);
    if (step.kind === 'delay') {
      q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        new Promise((r) => { setTimeout(r, step.ms); }).then(() => realThen(resolve, reject));
    }
    if (step.kind === 'late_reject') {
      q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        new Promise((_r, j) => { setTimeout(() => j(new Error('TypeError: fetch failed late')), step.ms); }).then(resolve, reject);
    }
    return q;
  };
  return { reads: () => reads };
}

const always = (b: Behaviour) => () => b;

let unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => { unhandled.push(reason); };

beforeEach(() => {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  // production timers (no `sleep` seam), with the clock moving with them
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Start a FINAL-attempt run on production timers; resolves with when it settled (fake ms). */
function start(t: Tables, arrange: (db: FakeDb) => void) {
  const db = createFakeDb(t, happyRpc());
  arrange(db);
  const began = Date.now();
  let settledAt: number | null = null;
  let error: unknown = null;
  const done = runR1Assessment(SESSION_ID, { client: db.client, infer: infer(), now: () => new Date(), finalAttempt: true })
    .then(() => { settledAt = Date.now() - began; }, (e: unknown) => { error = e; settledAt = Date.now() - began; });
  return { db, done, settled: () => settledAt, error: () => error };
}

function expectVerdict(db: FakeDb): Row {
  expect(db.tables.assessments).toHaveLength(1);
  const row = db.tables.assessments![0]!;
  expect(row.recommendation).toBe('advance');
  expect(db.rpcCalls.map((c) => c.fn)).toEqual(['r1_attach_assessment', 'r1_apply_status_effect']);
  return row;
}

describe('5a. every integrity read is bounded by a 5 s timer (production timers)', () => {
  it('the stated constants', () => {
    expect(R1_INTEGRITY_READ_TIMEOUT_MS).toBe(5000);
    expect(R1_INTEGRITY_WORST_CASE_MS).toBe(50_500);
  });

  for (const table of [INTERVENTIONS, UTTERANCES]) {
    it(`${table}: a read answering at 4.9 s is used (no exclusion, settled at 4.9 s, no timer left)`, async () => {
      const run = start(tables({ count: 2, utterances: 2 }), (db) => { script(db, table, always({ kind: 'delay', ms: 4900 })); });
      await vi.advanceTimersByTimeAsync(4899);
      expect(run.settled()).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await run.done;
      expect(run.error()).toBeNull();
      expect(run.settled()).toBe(4900);
      const row = expectVerdict(run.db);
      expect(row.raw.r1).not.toHaveProperty('integrity_exclusion');
      expect(vi.getTimerCount()).toBe(0);
      expect(unhandled).toEqual([]);
    });

    it(`${table}: every read answering at 5.1 s counts as read_failed; the verdict stands; four reads in 23.5 s`, async () => {
      let scripted: { reads: () => number } | undefined;
      const run = start(tables({ count: 2, utterances: 2 }), (db) => { scripted = script(db, table, always({ kind: 'delay', ms: 5100 })); });
      await vi.advanceTimersByTimeAsync(23_499);
      expect(run.settled()).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await run.done;
      expect(run.settled()).toBe(23_500);
      expect(scripted!.reads()).toBe(4);
      const row = expectVerdict(run.db);
      expect(row.raw.r1.integrity_exclusion).toEqual({ complete: false, reasons: ['read_failed'] });
      // the abandoned answers arriving later change nothing and raise nothing
      await vi.advanceTimersByTimeAsync(10_000);
      expect(run.db.tables.assessments).toHaveLength(1);
      expect(unhandled).toEqual([]);
    });

    it(`${table}: a read that rejects AFTER its timer fired never becomes an unhandled rejection`, async () => {
      const run = start(tables({ count: 2, utterances: 2 }), (db) => { script(db, table, always({ kind: 'late_reject', ms: 6000 })); });
      await vi.advanceTimersByTimeAsync(23_500);
      await run.done;
      expect(run.error()).toBeNull();
      expect(expectVerdict(run.db).raw.r1.integrity_exclusion).toEqual({ complete: false, reasons: ['read_failed'] });
      await vi.advanceTimersByTimeAsync(10_000);
      await new Promise((r) => { setImmediate(r); });
      expect(unhandled).toEqual([]);
    });
  }

  it('a read that hangs for ever: read_failed at 23.5 s and NO timer remains once the run settles', async () => {
    const run = start(tables({ count: 2, utterances: 2 }), (db) => { script(db, INTERVENTIONS, always({ kind: 'hang' })); });
    await vi.advanceTimersByTimeAsync(23_500);
    await run.done;
    expect(run.settled()).toBe(23_500);
    expect(expectVerdict(run.db).raw.r1.integrity_exclusion).toEqual({ complete: false, reasons: ['read_failed'] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the normal case adds nothing: both reads answer at once, no wait, no timer left', async () => {
    const run = start(tables({ count: 2, utterances: 2 }), () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    await run.done;
    expect(run.settled()).toBe(0);
    expect(expectVerdict(run.db).raw.r1).not.toHaveProperty('integrity_exclusion');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the worst case the code allows stays within 50.5 s: interventions hang every try, the poll re-reads answer just in time then hang', async () => {
    // retries: 4 x 5 s + 0.5 + 1 + 2 s = 23.5 s; poll: three rounds of 2 s + 4.666 s (19.998 s), then
    // one more round of 2 s + a 5 s timeout = 26.998 s. Total 50.498 s.
    let poll = 0;
    const run = start(tables({ count: 5, utterances: 3 }), (db) => {
      script(db, INTERVENTIONS, always({ kind: 'hang' }));
      script(db, UTTERANCES, (read) => {
        if (read === 1) return { kind: 'ok' };
        poll += 1;
        return poll <= 3 ? { kind: 'delay', ms: 4666 } : { kind: 'hang' };
      });
    });
    await vi.advanceTimersByTimeAsync(50_497);
    expect(run.settled()).toBeNull();
    await vi.advanceTimersByTimeAsync(3);
    await run.done;
    expect(run.settled()).toBeLessThanOrEqual(R1_INTEGRITY_WORST_CASE_MS);
    expect(run.settled()).toBeGreaterThan(50_000);
    expect(expectVerdict(run.db).raw.r1.integrity_exclusion).toEqual({ complete: false, reasons: ['read_failed', 'rows_missing'] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('every hang pattern of both tables settles within 50.5 s with the verdict standing', async () => {
    const patterns: Array<[string, (n: number) => Behaviour, (n: number) => Behaviour]> = [
      ['both hang', always({ kind: 'hang' }), always({ kind: 'hang' })],
      ['utterances hang, count unmet', always({ kind: 'ok' }), always({ kind: 'hang' })],
      ['utterances slow 4.99 s', always({ kind: 'ok' }), always({ kind: 'delay', ms: 4990 })],
      ['interventions slow, utterances hang after the first', always({ kind: 'delay', ms: 4990 }), (n) => (n === 1 ? { kind: 'ok' } : { kind: 'hang' })],
      ['both late-reject', always({ kind: 'late_reject', ms: 7000 }), always({ kind: 'late_reject', ms: 7000 })],
    ];
    for (const [name, i, u] of patterns) {
      const run = start(tables({ count: 9, utterances: 3 }), (db) => { script(db, INTERVENTIONS, i); script(db, UTTERANCES, u); });
      await vi.advanceTimersByTimeAsync(R1_INTEGRITY_WORST_CASE_MS);
      await run.done;
      expect(run.settled(), name).not.toBeNull();
      expect(run.settled()!, name).toBeLessThanOrEqual(R1_INTEGRITY_WORST_CASE_MS);
      expectVerdict(run.db);
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(unhandled).toEqual([]);
  });
});

// ── 5b. the body limit and the mount order ──────────────────────────────────────────────────────

const WORKER = 'w'.repeat(48);
const WATCHER = 'v'.repeat(48);
const SESSION = '42000000-0000-4000-8000-000000000001';
const ROUND = '52000000-0000-4000-8000-000000000001';
const UTTER_PATH = '/api/internal/r1/integrity-utterances/v1/utterances';

describe('5b/5c. through the real app', { timeout: 120_000 }, () => {
  let stored: Record<string, unknown>[] = [];

  function fakeDb(table: string): unknown {
    const q: Record<string, unknown> = {};
    let answer: unknown = { data: [], error: null };
    for (const method of ['select', 'eq', 'limit', 'in', 'order', 'is', 'maybeSingle']) q[method] = () => q;
    if (table === 'call_sessions') answer = { data: [{ id: SESSION, interview_round_id: ROUND }], error: null };
    if (table === UTTERANCES) {
      q.upsert = (rows: Record<string, unknown>[]) => {
        stored.push(...rows);
        answer = { data: rows.map((_r, i) => ({ id: i + 1 })), error: null };
        return q;
      };
    }
    q.then = (resolve: (value: unknown) => unknown) => Promise.resolve(answer).then(resolve);
    return q;
  }

  async function realApp() {
    const { createApp } = await import('../app.js');
    return createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173', auditSinkOverride: async () => {} } as never);
  }

  function asciiJson(value: unknown): string {
    return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  }

  function row(i: number, text: string) {
    return {
      speaker: 'bot', kind: 'face_repeat', source: 'generated', episode_id: `ep-${i}`, transcript_turn_index: 700 + i, text,
      flag_id: null, spoken_at: null, played_ms: 3_600_000, interrupted: false,
    };
  }

  beforeEach(() => {
    vi.useRealTimers();
    stored = [];
    shared.from = fakeDb;
    vi.stubEnv('WORKER_CONTEXT_SECRET', WORKER);
    vi.stubEnv('R1_MEET_INTEGRITY', 'on');
    vi.stubEnv('R1_INTEGRITY_SERVICE_SECRET', WATCHER);
    vi.stubEnv('R1_LEXY_CAMERA_TRUTH', 'on');
    vi.stubEnv('R1_LEXY_FACE_EVERY_TIME', 'on');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('a valid body of about 483 kB (20 rows of 2,000 escaped astral characters) is 200 on the utterances route', async () => {
    expect(R1_INTEGRITY_UTTERANCES_BODY_LIMIT).toBe('512kb');
    const body = asciiJson({ session_id: SESSION, rows: Array.from({ length: 20 }, (_v, i) => row(i, '\u{1F600}'.repeat(2000))) });
    const size = Buffer.byteLength(body);
    expect(size).toBeGreaterThan(480_000);
    expect(size).toBeLessThan(490_000);
    const res = await request(await realApp()).post(UTTER_PATH).set({ Authorization: `Bearer ${WORKER}` })
      .set('Content-Type', 'application/json').send(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, inserted: 20 });
  });

  it('a 100 kB body to every neighbouring internal R1 route is still 413 (their 64 kB parser), and 60 kB still passes the parser', async () => {
    const app = await realApp();
    const big = (extra: Record<string, unknown>) => JSON.stringify({ ...extra, pad: 'p'.repeat(100 * 1024) });
    const fits = (extra: Record<string, unknown>) => JSON.stringify({ ...extra, pad: 'p'.repeat(60 * 1024) });
    const routes: Array<[string, Record<string, string>, Record<string, unknown>]> = [
      ['/api/internal/r1/admin-log', { Authorization: `Bearer ${WORKER}` }, { room: 'not-a-room' }],
      ['/api/internal/r1/context', { Authorization: `Bearer ${WORKER}` }, { room: 'not-a-room' }],
      ['/api/internal/r1/recording/prepare', { Authorization: `Bearer ${WORKER}` }, {}],
      ['/api/internal/r1/integrity/v1/presence', { Authorization: `Bearer ${WATCHER}` }, {}],
      ['/api/internal/r1/integrity/v1/presence/still-url', { Authorization: `Bearer ${WATCHER}` }, {}],
      ['/api/internal/r1/integrity/v1/bind', { Authorization: `Bearer ${WATCHER}` }, {}],
    ];
    for (const [p, headers, extra] of routes) {
      const tooBig = await request(app).post(p).set(headers).set('Content-Type', 'application/json').send(big(extra));
      expect(tooBig.status, p).toBe(413);
      const ok = await request(app).post(p).set(headers).set('Content-Type', 'application/json').send(fits(extra));
      expect(ok.status, p).not.toBe(413);
    }
  });

  it('authentication of the neighbouring routes is unchanged (no bearer: refused; the utterances route still wants the worker bearer)', async () => {
    const app = await realApp();
    const small = { room: 'not-a-room' };
    expect((await request(app).post('/api/internal/r1/admin-log').send(small)).status).toBe(401);
    expect((await request(app).post('/api/internal/r1/admin-log').set({ Authorization: `Bearer ${'x'.repeat(48)}` }).send(small)).status).toBe(403);
    expect((await request(app).post('/api/internal/r1/recording/prepare').send({})).status).toBe(401);
    const presence = await request(app).post('/api/internal/r1/integrity/v1/presence').send({});
    expect(presence.status).toBe(401);
    expect(presence.text).toBe('');
    const still = await request(app).post('/api/internal/r1/integrity/v1/presence/still-url').send({});
    expect(still.status).toBe(401);
    // the utterances route: no bearer and the watcher's bearer are both refused, even for a large body
    const large = JSON.stringify({ session_id: SESSION, rows: [row(1, 'x')], pad: 'p'.repeat(100 * 1024) });
    expect((await request(app).post(UTTER_PATH).set('Content-Type', 'application/json').send(large)).status).toBe(401);
    expect((await request(app).post(UTTER_PATH).set({ Authorization: `Bearer ${WATCHER}` }).send({ session_id: SESSION, rows: [row(1, 'x')] })).status).toBe(403);
    expect(stored).toEqual([]);
  });

  it('the larger parser covers the utterances prefix only: a 100 kB body elsewhere under /api/internal/r1 is 413, a sibling path name is not matched', async () => {
    const app = await realApp();
    const body = JSON.stringify({ pad: 'p'.repeat(100 * 1024) });
    for (const p of ['/api/internal/r1/integrity-utterances', '/api/internal/r1/integrity-utterances/v2/utterances', '/api/internal/r1/integrity-utterances-v1/utterances']) {
      const res = await request(app).post(p).set({ Authorization: `Bearer ${WORKER}` }).set('Content-Type', 'application/json').send(body);
      expect(res.status, p).toBe(413);
    }
  });

  // ── 5c. lone surrogates ─────────────────────────────────────────────────────────────────────

  it('the helper: lone surrogates at the start, middle and end become U+FFFD; real pairs stay', () => {
    expect(r1IntegrityStoredText('\uD800abc')).toBe('�abc');
    expect(r1IntegrityStoredText('\uDC00abc')).toBe('�abc');
    expect(r1IntegrityStoredText('ab\uD800c')).toBe('ab�c');
    expect(r1IntegrityStoredText('ab\uDFFFc')).toBe('ab�c');
    expect(r1IntegrityStoredText('abc\uD83D')).toBe('abc�');
    expect(r1IntegrityStoredText('abc\uDE00')).toBe('abc�');
    expect(r1IntegrityStoredText('\uD800')).toBe('�');
    expect(r1IntegrityStoredText('\uD800𐀀')).toBe('�\u{10000}');
    expect(r1IntegrityStoredText('𐀀\uDC00')).toBe('\u{10000}�');
    expect(r1IntegrityStoredText('a\u{1F600}b')).toBe('a\u{1F600}b');
  });

  it('the helper at the 400-character cut', () => {
    const a399 = 'a'.repeat(399);
    // a lone surrogate as the 400th character is kept as U+FFFD
    expect(r1IntegrityStoredText(`${a399}\uD800tail`)).toBe(`${a399}�`);
    expect(r1IntegrityStoredText(`${a399}\uDC00tail`)).toBe(`${a399}�`);
    // a real pair straddling the cut stays whole (one code point), never split
    expect(r1IntegrityStoredText(`${a399}\u{1F600}tail`)).toBe(`${a399}\u{1F600}`);
    // a lone surrogate as the 401st character is cut away
    expect(r1IntegrityStoredText(`${'a'.repeat(400)}\uD83D`)).toBe('a'.repeat(400));
    // a reversed pair across the cut: two replacement characters, the second one cut
    expect(r1IntegrityStoredText(`${a399}\uDE00\uD83D`)).toBe(`${a399}�`);
    for (const text of [`${a399}\uD800tail`, `${a399}\u{1F600}tail`, `${'\uD800'.repeat(1000)}`]) {
      const out = r1IntegrityStoredText(text);
      expect([...out].length).toBeLessThanOrEqual(400);
      expect(() => encodeURIComponent(out)).not.toThrow();
    }
  });

  it('through the mount: every position is stored well-formed and answered 200', async () => {
    const a399 = 'a'.repeat(399);
    const texts = ['\uD800start', 'mid\uDC00dle', 'end\uD83D', `${a399}\uD800tail`, `${a399}\u{1F600}tail`, `${'a'.repeat(400)}\uDC00`];
    const expected = ['�start', 'mid�dle', 'end�', `${a399}�`, `${a399}\u{1F600}`, 'a'.repeat(400)];
    const res = await request(await realApp()).post(UTTER_PATH).set({ Authorization: `Bearer ${WORKER}` })
      .send({ session_id: SESSION, rows: texts.map((text, i) => row(i, text)) });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, inserted: texts.length });
    expect(stored.map((r) => r.text)).toEqual(expected);
    for (const r of stored) expect(() => encodeURIComponent(String(r.text))).not.toThrow();
  });
});
