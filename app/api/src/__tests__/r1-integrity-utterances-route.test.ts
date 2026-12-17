/**
 * Lexy vision (migration 0219): the voice worker's utterance report (routes/r1-integrity-utterances.ts)
 * through the REAL store (lib/r1/meet/integrity/utterances-store.ts) over a small in-memory database
 * that keeps 0219's unique key, its erase refusal and the follow-up flag refusal. The table's own rules
 * run on real Postgres in app/supabase/tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createR1IntegrityUtterancesRouter } from '../routes/r1-integrity-utterances.js';
import { createR1IntegrityUtterancesStore } from '../lib/r1/meet/integrity/utterances-store.js';

const SECRET = 'k'.repeat(40);
const WORKER = { Authorization: `Bearer ${SECRET}` };
const NOW = Date.parse('2026-12-17T10:00:00.000Z');
const SESSION = '40000000-0000-4000-8000-000000000001';
const ROUND = '50000000-0000-4000-8000-000000000001';
const OTHER_ROUND = '50000000-0000-4000-8000-0000000000ff';
const PHONE_SESSION = '40000000-0000-4000-8000-000000000002';
const UNKNOWN_SESSION = '40000000-0000-4000-8000-0000000000aa';
const FLAG_OWN = '70000000-0000-4000-8000-000000000001';
const FLAG_OTHER = '70000000-0000-4000-8000-000000000002';
const SECRET_LINE = 'I can no longer see your face, could you come back into view please';

type Row = Record<string, unknown>;

interface FakeDb {
  sessions: Row[];
  utterances: Row[];
  flags: Row[];
  erased: Set<string>;
  failInsert: boolean;
  calls: string[];
  client: never;
}

/** The query shapes the store uses: select().eq().limit() and upsert(rows, options).select(). */
function fakeDb(): FakeDb {
  const db: FakeDb = {
    sessions: [
      { id: SESSION, interview_round_id: ROUND },
      { id: PHONE_SESSION, interview_round_id: null },
    ],
    utterances: [],
    flags: [{ id: FLAG_OWN, session_id: SESSION }, { id: FLAG_OTHER, session_id: '40000000-0000-4000-8000-0000000000bb' }],
    erased: new Set(),
    failInsert: false,
    calls: [],
    client: undefined as never,
  };
  const client = {
    from(table: string) {
      db.calls.push(table);
      const filters: Array<[string, unknown]> = [];
      let upserted: Row[] | null = null;
      let options: Record<string, unknown> = {};
      const answer = () => {
        if (upserted === null) {
          const source = table === 'call_sessions' ? db.sessions : db.utterances;
          return { data: source.filter((row) => filters.every(([key, value]) => row[key] === value)).slice(0, 1), error: null };
        }
        if (db.failInsert) return { data: null, error: { code: '08006', message: 'connection failure' } };
        // A database refusal rolls the whole statement back: check every row before writing any.
        for (const row of upserted) {
          if (db.erased.has(String(row.session_id))) return { data: null, error: { code: 'P0001', message: 'r1_integrity_erased' } };
          if (row.flag_id !== null) {
            const flag = db.flags.find((candidate) => candidate.id === row.flag_id);
            if (!flag) return { data: null, error: { code: '23503', message: 'insert or update on table "r1_integrity_utterances" violates foreign key constraint "r1_integrity_utterances_flag_id_fkey"' } };
            if (flag.session_id !== row.session_id) return { data: null, error: { code: 'P0001', message: 'r1_integrity_flag_mismatch' } };
          }
        }
        expect(options).toEqual({ onConflict: 'session_id,speaker,transcript_turn_index', ignoreDuplicates: true });
        const inserted: Row[] = [];
        for (const row of upserted) {
          const clash = db.utterances.some((existing) => existing.session_id === row.session_id
            && existing.speaker === row.speaker && existing.transcript_turn_index === row.transcript_turn_index);
          if (clash) continue; // ON CONFLICT DO NOTHING: skipped, never updated
          const stored = { ...row, id: `u${db.utterances.length + 1}` };
          db.utterances.push(stored);
          inserted.push({ id: stored.id });
        }
        return { data: inserted, error: null };
      };
      const q: Record<string, unknown> = {
        select: () => q,
        eq: (key: string, value: unknown) => { filters.push([key, value]); return q; },
        limit: () => q,
        upsert: (rows: Row[], opts: Record<string, unknown>) => { upserted = rows; options = opts; return q; },
        update: () => { throw new Error('the store must never update'); },
        then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) => Promise.resolve(answer()).then(resolve, reject),
      };
      return q;
    },
  };
  db.client = client as never;
  return db;
}

let db: FakeDb;
let env: NodeJS.ProcessEnv;
let log: { error: ReturnType<typeof vi.fn> };

function app() {
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityUtterancesRouter({
    store: createR1IntegrityUtterancesStore(db.client),
    env,
    now: () => NOW,
    log: log as never,
  }));
  return server;
}

const botRow = (overrides: Row = {}): Row => ({
  episode_id: 'ep-1',
  kind: 'face_first',
  speaker: 'bot',
  transcript_turn_index: 41,
  text: SECRET_LINE,
  source: 'generated',
  spoken_at: '2026-12-17T09:58:00.000Z',
  played_ms: 2300,
  interrupted: false,
  ...overrides,
});
const heldRow = (overrides: Row = {}): Row => ({
  episode_id: 'ep-1',
  kind: 'candidate_held',
  speaker: 'candidate',
  transcript_turn_index: 42,
  ...overrides,
});
const post = (body: unknown, headers: Record<string, string> = WORKER) =>
  request(app()).post('/v1/utterances').set(headers).send(body as object);

beforeEach(() => {
  db = fakeDb();
  env = { R1_MEET_INTEGRITY: 'on' };
  log = { error: vi.fn() };
  vi.stubEnv('WORKER_CONTEXT_SECRET', SECRET);
});
afterEach(() => vi.unstubAllEnvs());

describe('the switch and the bearer', () => {
  it('switch off: 404 before authentication, having read nothing (a VALID bearer and body; auth never runs)', async () => {
    const auth = vi.fn((_req: express.Request, _res: express.Response, next: express.NextFunction) => next());
    const server = express();
    server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityUtterancesRouter({
      store: createR1IntegrityUtterancesStore(db.client), env: {}, now: () => NOW, log: log as never, workerAuth: auth as never,
    }));
    for (const value of [undefined, 'off', 'bogus']) {
      env = value === undefined ? {} : { R1_MEET_INTEGRITY: value };
      const real = await post({ session_id: SESSION, rows: [botRow()] });
      expect(real.status).toBe(404);
      expect(real.body).toEqual({ error: 'not_found' });
      expect(real.headers['cache-control']).toBe('no-store');
    }
    const spied = await request(server).post('/v1/utterances').set(WORKER).send({ session_id: SESSION, rows: [botRow()] });
    expect(spied.status).toBe(404);
    expect(auth).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
  });

  it('the worker credential (workerAuth): a missing bearer is 401, a wrong one 403, both before any read', async () => {
    expect((await post({ session_id: SESSION, rows: [botRow()] }, {})).status).toBe(401);
    expect((await post({ session_id: SESSION, rows: [botRow()] }, { Authorization: `Bearer ${'x'.repeat(40)}` })).status).toBe(403);
    expect(db.calls).toEqual([]);
  });

  it('switch on: an unknown path under the prefix is 404', async () => {
    expect((await request(app()).post('/v1/other').set(WORKER).send({})).status).toBe(404);
  });
});

describe('POST /utterances', () => {
  it('stores a bot line and a held turn with the SESSION\'s round, never the body\'s', async () => {
    const answer = await post({ session_id: SESSION, rows: [botRow(), heldRow({ flag_id: FLAG_OWN })] });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ ok: true, inserted: 2 });
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(db.utterances).toHaveLength(2);
    expect(db.utterances[0]).toMatchObject({
      session_id: SESSION, round_id: ROUND, episode_id: 'ep-1', flag_id: null, kind: 'face_first', speaker: 'bot',
      transcript_turn_index: 41, text: SECRET_LINE, source: 'generated', spoken_at: '2026-12-17T09:58:00.000Z',
      played_ms: 2300, interrupted: false,
    });
    expect(db.utterances[1]).toMatchObject({
      session_id: SESSION, round_id: ROUND, flag_id: FLAG_OWN, kind: 'candidate_held', speaker: 'candidate',
      transcript_turn_index: 42, text: null, source: null, spoken_at: null, played_ms: null, interrupted: false,
    });
    // A round in the body is not a field at all.
    expect((await post({ session_id: SESSION, round_id: OTHER_ROUND, rows: [botRow({ transcript_turn_index: 50 })] })).body)
      .toEqual({ error: 'invalid_request', field: 'round_id' });
    expect(db.utterances.every((row) => row.round_id === ROUND)).toBe(true);
  });

  it('a duplicate is idempotent: 200, nothing new, the first row kept unchanged', async () => {
    await post({ session_id: SESSION, rows: [botRow()] });
    const again = await post({ session_id: SESSION, rows: [botRow({ text: 'A different line.', source: 'fixed' }), heldRow()] });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ok: true, inserted: 1 });
    expect(db.utterances).toHaveLength(2);
    expect(db.utterances[0]).toMatchObject({ text: SECRET_LINE, source: 'generated' });
    expect((await post({ session_id: SESSION, rows: [botRow(), heldRow()] })).body).toEqual({ ok: true, inserted: 0 });
  });

  it('an unknown session, or one with no R1 round, is 404', async () => {
    expect((await post({ session_id: UNKNOWN_SESSION, rows: [botRow()] })).status).toBe(404);
    expect((await post({ session_id: PHONE_SESSION, rows: [botRow()] })).body).toEqual({ error: 'not_found' });
    expect(db.utterances).toHaveLength(0);
  });

  it('an erased (or erase-requested) recording: 409 erased, nothing written', async () => {
    db.erased.add(SESSION);
    const answer = await post({ session_id: SESSION, rows: [botRow(), heldRow()] });
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ error: 'erased' });
    expect(db.utterances).toHaveLength(0);
  });

  it('a flag of another session (r1_integrity_flag_mismatch) or no such flag: 400 field flag_id, nothing written', async () => {
    const mismatch = await post({ session_id: SESSION, rows: [botRow({ flag_id: FLAG_OWN }), heldRow({ flag_id: FLAG_OTHER })] });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body).toEqual({ error: 'invalid_request', field: 'flag_id' });
    const missing = await post({ session_id: SESSION, rows: [botRow({ flag_id: '70000000-0000-4000-8000-0000000000ee' })] });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: 'invalid_request', field: 'flag_id' });
    expect(db.utterances).toHaveLength(0);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('a database failure is 503 with one closed log line', async () => {
    db.failInsert = true;
    const answer = await post({ session_id: SESSION, rows: [botRow()] });
    expect(answer.status).toBe(503);
    expect(answer.body).toEqual({ error: 'service_unavailable' });
    expect(log.error).toHaveBeenCalledWith({ error_category: 'r1_integrity_utterances_route_error', error_type: 'r1_integrity_db_error' });
  });

  it('a bot line longer than 400 characters is cut to 400 and stored (code points, never half a pair)', async () => {
    const long = `${'a'.repeat(399)}\u{1F600}${'b'.repeat(600)}`;
    const answer = await post({ session_id: SESSION, rows: [botRow({ text: long })] });
    expect(answer.body).toEqual({ ok: true, inserted: 1 });
    const stored = String(db.utterances[0]!.text);
    expect([...stored]).toHaveLength(400);
    expect(stored).toBe(`${'a'.repeat(399)}\u{1F600}`);
    // Exactly 400 is stored as sent; past the 2,000-character bound the body is refused.
    expect((await post({ session_id: SESSION, rows: [botRow({ transcript_turn_index: 60, text: 'c'.repeat(400) })] })).body).toEqual({ ok: true, inserted: 1 });
    expect(db.utterances[1]!.text).toBe('c'.repeat(400));
    expect((await post({ session_id: SESSION, rows: [botRow({ transcript_turn_index: 61, text: 'd'.repeat(2001) })] })).body)
      .toEqual({ error: 'invalid_request', field: 'rows' });
    // 401 and 2,000 characters (the hard cap itself) are accepted and stored at exactly 400.
    for (const [index, length] of [[62, 401], [63, 2000]] as const) {
      expect((await post({ session_id: SESSION, rows: [botRow({ transcript_turn_index: index, text: 'e'.repeat(length) })] })).body)
        .toEqual({ ok: true, inserted: 1 });
      expect(db.utterances.at(-1)!.text).toBe('e'.repeat(400));
    }
  });

  it('a lone surrogate in text is stored as U+FFFD (never a database refusal, so never a 503)', async () => {
    const answer = await post({ session_id: SESSION, rows: [botRow({ text: 'I can\uD800t see you' })] });
    expect(answer.status).toBe(200);
    expect(db.utterances[0]!.text).toBe('I can\uFFFDt see you');
  });

  it('the same transcript turn index twice in one post (any speakers) is refused', async () => {
    for (const rows of [
      [botRow({ transcript_turn_index: 7 }), heldRow({ transcript_turn_index: 7 })],
      [botRow({ transcript_turn_index: 7 }), botRow({ transcript_turn_index: 7, kind: 'face_repeat' })],
    ]) {
      const answer = await post({ session_id: SESSION, rows });
      expect(answer.status).toBe(400);
      expect(answer.body).toEqual({ error: 'invalid_request', field: 'rows' });
    }
    expect(db.calls).toEqual([]);
  });

  it.each([
    ['no body', {}, 'session_id'],
    ['an upper-case session id', { session_id: '4000000A-0000-4000-8000-000000000001', rows: [botRow()] }, 'session_id'],
    ['no rows', { session_id: SESSION, rows: [] }, 'rows'],
    ['21 rows', { session_id: SESSION, rows: Array.from({ length: 21 }, (_v, i) => heldRow({ transcript_turn_index: i })) }, 'rows'],
    ['an unknown top-level field', { session_id: SESSION, rows: [botRow()], extra: 1 }, 'extra'],
    ['an unknown row field', { session_id: SESSION, rows: [botRow({ note: 'x' })] }, 'note'],
    ['a bot row with no text', { session_id: SESSION, rows: [botRow({ text: undefined })] }, 'rows'],
    ['a bot row with empty text', { session_id: SESSION, rows: [botRow({ text: '' })] }, 'rows'],
    ['a bot row with a NUL', { session_id: SESSION, rows: [botRow({ text: 'a\u0000b' })] }, 'rows'],
    ['a bot row with no source', { session_id: SESSION, rows: [botRow({ source: undefined })] }, 'rows'],
    ['a bot row with a bad source', { session_id: SESSION, rows: [botRow({ source: 'model' })] }, 'rows'],
    ['a candidate row with text', { session_id: SESSION, rows: [heldRow({ text: 'sorry' })] }, 'text'],
    ['a candidate row with a source', { session_id: SESSION, rows: [heldRow({ source: 'fixed' })] }, 'source'],
    ['a bot row of the candidate kind', { session_id: SESSION, rows: [botRow({ kind: 'candidate_held' })] }, 'rows'],
    ['a candidate row of a bot kind', { session_id: SESSION, rows: [heldRow({ kind: 'face_ack' })] }, 'rows'],
    ['an unknown kind', { session_id: SESSION, rows: [botRow({ kind: 'face_gone' })] }, 'rows'],
    ['an unknown speaker', { session_id: SESSION, rows: [botRow({ speaker: 'learner' })] }, 'rows'],
    ['a bad episode id', { session_id: SESSION, rows: [botRow({ episode_id: '-ep' })] }, 'rows'],
    ['a 65-character episode id', { session_id: SESSION, rows: [botRow({ episode_id: `e${'x'.repeat(64)}` })] }, 'rows'],
    ['a negative turn index', { session_id: SESSION, rows: [botRow({ transcript_turn_index: -1 })] }, 'rows'],
    ['a turn index over 100,000', { session_id: SESSION, rows: [botRow({ transcript_turn_index: 100_001 })] }, 'rows'],
    ['a fractional turn index', { session_id: SESSION, rows: [botRow({ transcript_turn_index: 1.5 })] }, 'rows'],
    ['played_ms over an hour', { session_id: SESSION, rows: [botRow({ played_ms: 3_600_001 })] }, 'rows'],
    ['a negative played_ms', { session_id: SESSION, rows: [botRow({ played_ms: -1 })] }, 'rows'],
    ['a spoken_at in the far future', { session_id: SESSION, rows: [botRow({ spoken_at: '2026-12-17T11:00:00.000Z' })] }, 'rows'],
    ['a spoken_at with an offset', { session_id: SESSION, rows: [botRow({ spoken_at: '2026-12-17T09:58:00+05:30' })] }, 'rows'],
    ['a bad flag id', { session_id: SESSION, rows: [botRow({ flag_id: 'f1' })] }, 'rows'],
    ['a non-boolean interrupted', { session_id: SESSION, rows: [botRow({ interrupted: 'yes' })] }, 'rows'],
  ])('refuses %s with 400 and reads nothing', async (_label, body, field) => {
    const answer = await post(body);
    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ error: 'invalid_request', field });
    expect(db.calls).toEqual([]);
  });

  it('the limits themselves are accepted (index 0 and 100,000, played_ms 0 and 3,600,000, 20 rows, nulls)', async () => {
    const rows = [
      botRow({ transcript_turn_index: 0, played_ms: 0, spoken_at: null }),
      botRow({ transcript_turn_index: 100_000, played_ms: 3_600_000, episode_id: `e${'x'.repeat(63)}` }),
      ...Array.from({ length: 18 }, (_v, i) => heldRow({ transcript_turn_index: 1000 + i, played_ms: null, interrupted: true })),
    ];
    expect((await post({ session_id: SESSION, rows })).body).toEqual({ ok: true, inserted: 20 });
  });

  it('never logs the text of a line or the session id', async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => { lines.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')); };
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(capture),
      vi.spyOn(console, 'info').mockImplementation(capture),
      vi.spyOn(console, 'warn').mockImplementation(capture),
      vi.spyOn(console, 'error').mockImplementation(capture),
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { capture(String(chunk)); return true; }),
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { capture(String(chunk)); return true; }),
    ];
    try {
      await post({ session_id: SESSION, rows: [botRow()] });
      db.failInsert = true;
      await post({ session_id: SESSION, rows: [botRow({ transcript_turn_index: 70 })] });
      db.failInsert = false;
      db.erased.add(SESSION);
      await post({ session_id: SESSION, rows: [botRow({ transcript_turn_index: 71 })] });
      await post({ session_id: SESSION, rows: [botRow({ transcript_turn_index: 72, source: 'nope' })] });
      // The default (real, closed) logger too, not only the injected one.
      db.erased.clear();
      db.failInsert = true;
      const server = express();
      server.use('/v1', express.json(), createR1IntegrityUtterancesRouter({ store: createR1IntegrityUtterancesStore(db.client), env, now: () => NOW }));
      expect((await request(server).post('/v1/utterances').set(WORKER).send({ session_id: SESSION, rows: [botRow({ transcript_turn_index: 73 })] })).status).toBe(503);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    for (const call of log.error.mock.calls) lines.push(JSON.stringify(call));
    expect(lines.join('\n')).not.toContain('longer see your face');
    // Nor the session id (the logger's allowlist drops it; this pins that nothing passes it on).
    expect(lines.join('\n')).not.toContain(SESSION);
    expect(lines.length).toBeGreaterThan(0);
  });
});
