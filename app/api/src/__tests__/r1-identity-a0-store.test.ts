/**
 * Lexy identity speaks, packet A0, tested independently of its builder: the stores and the scorer.
 * Specification: C:/tmp/lexy-vision/identity-speaks/design-v2.md, contract 0.7 and A0 rules P4, P5,
 * P8 (A0 test list items 8, 9 and 12's database half). Every expectation is typed in from the design.
 *
 *  1. Utterances (P4): the three identity kinds (bot only, carrying neither note nor subject); before
 *     0224 a 23514 drops only the identity rows and keeps the held candidate turns; before 0221 both
 *     fallbacks run; a 23514 without identity rows behaves as today. Run through the real route and
 *     store against a fake table that applies 0219's, 0221's and 0224's checks.
 *  2. Health (P8): before 0224 (PGRST204 or 42703) the write is retried once without identity_stats,
 *     on the insert and on the update, and the counters are still stored.
 *  3. Scoring (P5): the per-kind held cap; with no `id-` episode the result is exactly today's
 *     (property test against the pre-change algorithm, transcribed below as the oracle).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

// The shared database client must never be used by these routes; any use throws.
vi.mock('../lib/supabase.js', () => ({
  supabase: new Proxy({}, { get(_t, prop) { if (prop === 'then') return undefined; throw new Error(`shared client used: ${String(prop)}`); } }),
  RESUME_BUCKET: 'resumes_v2',
}));

import { createR1IntegrityUtterancesRouter } from '../routes/r1-integrity-utterances.js';
import { createR1IntegrityUtterancesStore } from '../lib/r1/meet/integrity/utterances-store.js';
import { createR1IntegrityStore, R1IntegrityStoreError } from '../lib/r1/meet/integrity/store.js';
import { R1_INTEGRITY_UTTERANCE_COLUMNS, r1IntegrityTurnsToScore } from '../lib/r1/meet/integrity/scoring-exclusion.js';
import { R1_INTEGRITY_BACKSTOP_TEXTS } from '../lib/r1/meet/integrity/lines.js';

const SECRET = 'u'.repeat(48);
const BEARER = { Authorization: `Bearer ${SECRET}` };
const NOW = Date.parse('2026-12-18T10:00:00.000Z');
const S1 = '43000000-0000-4000-8000-000000000001';
const R1 = '53000000-0000-4000-8000-000000000001';

type Row = Record<string, unknown>;
type Stage = 'pre0221' | '0221' | '0224';
/** 0219, 0221 and 0224's kind lists and columns, typed in. */
const KINDS_0219 = ['face_first', 'face_repeat', 'face_past', 'face_answer', 'face_ack', 'video_stopped', 'second_person_ask', 'step_out', 'candidate_held'];
const KINDS_0221 = [...KINDS_0219, 'scene_answer', 'compliment'];
const IDENTITY_KINDS = ['identity_first', 'identity_repeat', 'identity_ack'];
const KINDS_0224 = [...KINDS_0221, ...IDENTITY_KINDS];
const COLUMNS_0219 = ['session_id', 'round_id', 'episode_id', 'flag_id', 'kind', 'speaker', 'transcript_turn_index', 'text', 'source', 'spoken_at', 'played_ms', 'interrupted'];
const COLUMNS_0221 = [...COLUMNS_0219, 'note_id', 'subject'];
const NOTE_KINDS = ['scene_answer', 'compliment', 'second_person_ask', 'step_out'];
const SUBJECT_KINDS = ['scene_answer', 'compliment'];

// ── a fake r1_integrity_utterances at each stage ────────────────────────────────────────────────

interface Db {
  stage: Stage;
  utterances: Row[];
  upserts: Row[][];
  /** Rows refused by a CHECK of the test's own (a 23514 that has nothing to do with the kinds). */
  refuse: (row: Row) => boolean;
  /** The error a kind refusal answers with (PostgREST's code, message and details). */
  kindError: Row;
  /** The error `refuse` answers with: a 23514 of another CHECK. */
  refuseError: Row;
  from(table: string): unknown;
}

const KIND_ERROR: Row = { code: '23514', message: 'new row violates check constraint "chk_r1_integrity_utterances_kind"' };
const OTHER_CHECK: Row = { code: '23514', message: 'another check' };

function fakeDb(stage: Stage): Db {
  const db: Db = { stage, utterances: [], upserts: [], refuse: () => false, kindError: KIND_ERROR, refuseError: OTHER_CHECK, from: () => undefined };
  db.from = (table: string) => {
    const filters: Array<[string, unknown]> = [];
    let upsert: Row[] | null = null;
    const answer = () => {
      if (!upsert) {
        if (table !== 'call_sessions') return { data: null, error: { code: '42501', message: 'unexpected read' } };
        const rows = [{ id: S1, interview_round_id: R1 }];
        return { data: rows.filter((r) => filters.every(([k, v]) => (r as Row)[k] === v)), error: null };
      }
      const columns = db.stage === 'pre0221' ? COLUMNS_0219 : COLUMNS_0221;
      const kinds = db.stage === 'pre0221' ? KINDS_0219 : db.stage === '0221' ? KINDS_0221 : KINDS_0224;
      for (const row of upsert) {
        for (const key of Object.keys(row)) {
          if (!columns.includes(key)) return { data: null, error: { code: 'PGRST204', message: `Could not find the '${key}' column of 'r1_integrity_utterances' in the schema cache` } };
        }
      }
      for (const row of upsert) {
        const kind = String(row.kind);
        if (!kinds.includes(kind)) return { data: null, error: db.kindError };
        if ((row.speaker === 'candidate') !== (kind === 'candidate_held')) return { data: null, error: { code: '23514', message: 'speaker kind' } };
        if (db.stage !== 'pre0221') {
          const noteOk = row.note_id == null || NOTE_KINDS.includes(kind);
          const subjectOk = row.subject == null || SUBJECT_KINDS.includes(kind);
          const complimentOk = kind !== 'compliment' || (row.note_id != null && row.subject != null);
          if (!noteOk || !subjectOk || !complimentOk) return { data: null, error: { code: '23514', message: 'note subject' } };
        }
        if (db.refuse(row)) return { data: null, error: db.refuseError };
      }
      const inserted: Row[] = [];
      for (const row of upsert) {
        if (db.utterances.some((o) => o.speaker === row.speaker && o.transcript_turn_index === row.transcript_turn_index)) continue;
        const stored = { ...row, id: `u${db.utterances.length + 1}` };
        db.utterances.push(stored);
        inserted.push({ id: stored.id });
      }
      return { data: inserted, error: null };
    };
    const q: Record<string, unknown> = {};
    q.select = () => q;
    q.limit = () => q;
    q.eq = (k: string, v: unknown) => { filters.push([k, v]); return q; };
    q.upsert = (rows: Row[]) => { upsert = rows; db.upserts.push(rows); return q; };
    q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(answer()).then(resolve, reject);
    return q;
  };
  return db;
}

let db: Db;
let log: { error: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> };

function app() {
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityUtterancesRouter({
    store: createR1IntegrityUtterancesStore({ from: (t: string) => db.from(t) } as never),
    env: { R1_MEET_INTEGRITY: 'on' },
    now: () => NOW,
    log: log as never,
  }));
  return server;
}
const store = () => createR1IntegrityUtterancesStore({ from: (t: string) => db.from(t) } as never);
let turn = 0;
const LINE = 'Wombat-unique identity line for the test';
const bot = (o: Row = {}): Row => ({
  episode_id: 'id-face-1-1', kind: 'identity_first', speaker: 'bot', transcript_turn_index: (turn += 2), text: LINE, source: 'generated',
  spoken_at: '2026-12-18T09:59:00.000Z', played_ms: 900, interrupted: false, ...o,
});
const held = (o: Row = {}): Row => ({ episode_id: 'id-face-1-1', kind: 'candidate_held', speaker: 'candidate', transcript_turn_index: (turn += 2) + 1, ...o });
const post = (rows: Row[]) => request(app()).post('/v1/utterances').set(BEARER).send({ session_id: S1, rows });
const logged = (category: string) => [...log.error.mock.calls, ...log.warn.mock.calls, ...log.info.mock.calls]
  .map((c) => c[0] as Row).filter((e) => e.error_category === category);

/** The store's row shape (as the route hands it over). */
const storeBot = (kind: string, index: number, extra: Row = {}) => ({
  episodeId: 'id-voice-1-1', flagId: null, kind, speaker: 'bot', transcriptTurnIndex: index, text: LINE, source: 'generated',
  spokenAt: '2026-12-18T09:59:00.000Z', playedMs: 900, interrupted: false, ...extra,
}) as never;
const storeHeld = (index: number) => ({ episodeId: 'id-voice-1-1', flagId: null, kind: 'candidate_held', speaker: 'candidate', transcriptTurnIndex: index, spokenAt: null, playedMs: null, interrupted: false }) as never;

beforeEach(() => {
  db = fakeDb('0224');
  log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  turn = 0;
  vi.stubEnv('WORKER_CONTEXT_SECRET', SECRET);
});

describe('1a. the identity kinds on the route (contract 0.7)', () => {
  it('after 0224: identity_first, identity_repeat and identity_ack are stored as her lines, beside held turns; nothing dropped', async () => {
    const rows = [held({ episode_id: 'id-voice-1-2' }), bot({ kind: 'identity_first', episode_id: 'id-voice-1-2' }),
      bot({ kind: 'identity_repeat', episode_id: 'id-lips-1-3' }), bot({ kind: 'identity_ack', episode_id: 'id-multi-1-4' })];
    const res = await post(rows);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, inserted: 4 });
    expect(db.utterances.map((r) => r.kind)).toEqual(['candidate_held', 'identity_first', 'identity_repeat', 'identity_ack']);
    expect(db.upserts).toHaveLength(1);
    expect(logged('r1_integrity_identity_rows_dropped')).toEqual([]);
  });

  it('today\'s kinds write exactly as before at every stage: one statement, 0219\'s twelve columns per row, nothing dropped', async () => {
    for (const stage of ['pre0221', '0221', '0224'] as Stage[]) {
      db = fakeDb(stage);
      turn = 0;
      const res = await post([held({ episode_id: 'face.1' }), bot({ kind: 'face_first', episode_id: 'face.1' }), bot({ kind: 'video_stopped', episode_id: 'face.1' })]);
      expect(res.body, stage).toEqual({ ok: true, inserted: 3 });
      expect(db.upserts, stage).toHaveLength(1);
      for (const row of db.upserts[0]!) expect(Object.keys(row).sort(), stage).toEqual([...COLUMNS_0219].sort());
    }
    expect(logged('r1_integrity_identity_rows_dropped')).toEqual([]);
    expect(logged('r1_integrity_scene_rows_dropped')).toEqual([]);
  });

  it('the identity kinds are bot kinds only and carry neither note_id nor subject: 400, never a database error', async () => {
    for (const kind of IDENTITY_KINDS) {
      const asCandidate = await post([{ ...held(), kind }]);
      expect(asCandidate.status, kind).toBe(400);
      expect((await post([bot({ kind, note_id: '1-2' })])).status, `${kind} note`).toBe(400);
      expect((await post([bot({ kind, subject: 'glasses' })])).status, `${kind} subject`).toBe(400);
    }
    expect(db.upserts).toEqual([]);
  });

  it('the episode ids of contract 0.7 pass the 0219 pattern', async () => {
    const ids = ['id-face-1-1', 'id-voice-12-999999', 'id-lips-1000000-65535', 'id-multi-3-4'];
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
    const res = await post(ids.map((episode_id) => bot({ episode_id })));
    expect(res.body).toEqual({ ok: true, inserted: 4 });
  });
});

describe('1b. the store fallback before 0224 (A0 rule P4, test 8)', () => {
  it('0221 only: [candidate_held, identity_first] meets a 23514; the retry keeps the held turn and reports one identity row dropped', async () => {
    db.stage = '0221';
    const answer = await store().record(S1, [storeHeld(3), storeBot('identity_first', 4)]);
    expect(answer).toEqual({ status: 'inserted', inserted: 1, identityRowsDropped: 1 });
    expect(db.utterances.map((r) => [r.kind, r.transcript_turn_index])).toEqual([['candidate_held', 3]]);
    expect(db.upserts).toHaveLength(2);
    expect(db.upserts[1]!.map((r) => r.kind)).toEqual(['candidate_held']);
  });

  it('0221 only, through the route: 200, the held turn stored, one closed count line, the line\'s text never logged', async () => {
    db.stage = '0221';
    const res = await post([held(), bot({ kind: 'identity_first' }), bot({ kind: 'identity_ack' }), bot({ kind: 'face_first' })]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, inserted: 2 });
    expect(db.utterances.map((r) => r.kind)).toEqual(['candidate_held', 'face_first']);
    const lines = logged('r1_integrity_identity_rows_dropped');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ count: 2 });
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('Wombat');
  });

  it('0221 only: scene rows (with their columns) are kept when only the identity rows are refused', async () => {
    db.stage = '0221';
    const answer = await store().record(S1, [
      storeHeld(3), storeBot('scene_answer', 4, { noteId: '1-2', subject: 'glasses' }), storeBot('identity_repeat', 6), storeBot('compliment', 8, { noteId: '1-3', subject: 'top' }),
    ]);
    expect(answer).toEqual({ status: 'inserted', inserted: 3, identityRowsDropped: 1 });
    expect(db.utterances.map((r) => [r.kind, r.note_id ?? null])).toEqual([['candidate_held', null], ['scene_answer', '1-2'], ['compliment', '1-3']]);
  });

  it('0221 only: identity rows alone store nothing and still answer inserted 0 (200 on the route)', async () => {
    db.stage = '0221';
    expect(await store().record(S1, [storeBot('identity_first', 2), storeBot('identity_ack', 4)]))
      .toEqual({ status: 'inserted', inserted: 0, identityRowsDropped: 2 });
    const res = await post([bot({ kind: 'identity_repeat' })]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, inserted: 0 });
  });

  it('before 0221: scene and identity rows are both dropped (both fallbacks), the held turn kept', async () => {
    db.stage = 'pre0221';
    const answer = await store().record(S1, [
      storeHeld(3), storeBot('scene_answer', 4, { noteId: '1-2', subject: 'glasses' }), storeBot('identity_first', 6), storeBot('face_repeat', 8),
    ]);
    expect(answer).toEqual({ status: 'inserted', inserted: 2, sceneRowsDropped: 1, identityRowsDropped: 1 });
    expect(db.utterances.map((r) => r.kind)).toEqual(['candidate_held', 'face_repeat']);
    for (const row of db.utterances) expect(Object.keys(row).filter((k) => k !== 'id').every((k) => COLUMNS_0219.includes(k))).toBe(true);
  });

  it('before 0221: identity rows without any scene row are dropped and the held turn kept', async () => {
    db.stage = 'pre0221';
    const answer = await store().record(S1, [storeHeld(3), storeBot('identity_first', 4)]);
    expect(answer).toMatchObject({ status: 'inserted', inserted: 1, identityRowsDropped: 1 });
    expect(answer).not.toHaveProperty('sceneRowsDropped');
    expect(db.utterances.map((r) => r.kind)).toEqual(['candidate_held']);
  });

  it('before 0221: a step_out with a note id keeps its row (0219 columns) while the identity row is dropped', async () => {
    db.stage = 'pre0221';
    const answer = await store().record(S1, [storeHeld(3), storeBot('step_out', 4, { noteId: '1-2' }), storeBot('identity_repeat', 6)]);
    expect(answer).toMatchObject({ status: 'inserted', inserted: 2, identityRowsDropped: 1 });
    expect(db.utterances.map((r) => r.kind)).toEqual(['candidate_held', 'step_out']);
  });

  it('a 23514 without identity rows is today\'s behaviour: one statement, the store error', async () => {
    db.stage = '0224';
    db.refuse = (row) => row.transcript_turn_index === 4;
    await expect(store().record(S1, [storeHeld(3), storeBot('face_first', 4)])).rejects.toBeInstanceOf(R1IntegrityStoreError);
    expect(db.upserts).toHaveLength(1);
    expect(db.utterances).toEqual([]);
  });

  it('before 0221, a 23514 for a scene kind without identity rows is today\'s 0221 fallback exactly', async () => {
    db.stage = 'pre0221';
    const answer = await store().record(S1, [storeHeld(3), storeBot('scene_answer', 4)]);
    expect(answer).toEqual({ status: 'inserted', inserted: 1, sceneRowsDropped: 1 });
    expect(db.upserts).toHaveLength(2);
  });

  it('after 0224, a 23514 caused by another row is never reported as success: the store error, held turns not claimed stored', async () => {
    db.stage = '0224';
    db.refuse = (row) => row.kind === 'face_first';
    await expect(store().record(S1, [storeHeld(3), storeBot('identity_first', 4), storeBot('face_first', 6)])).rejects.toBeInstanceOf(R1IntegrityStoreError);
    expect(db.upserts.length).toBeLessThanOrEqual(2);
    expect(db.utterances).toEqual([]);
  });
});

// ── 1c. only the KIND check's 23514 drops identity rows (review fix, kindCheckRefused) ─────────

describe('1c. only a 23514 of the kind check drops identity rows (A0 P4, review fix)', () => {
  /** A 23514 as Postgres words it for a check that has nothing to do with the kinds. */
  const OTHER: Row = {
    code: '23514',
    message: 'new row violates check constraint "chk_r1_integrity_utterances_text"',
    details: 'Failing row contains (x, y, z).',
  };

  /** One store call against a fresh fake at `stage`; the answer (or the thrown error) and what the fake saw. */
  async function attempt(stage: Stage, rows: unknown[], setup: (d: Db) => void) {
    db = fakeDb(stage);
    setup(db);
    let outcome: unknown;
    try {
      outcome = await store().record(S1, rows as never);
    } catch (error) {
      outcome = error instanceof R1IntegrityStoreError ? 'store_error' : error;
    }
    return { outcome, statements: db.upserts.length, stored: db.utterances.map((r) => r.kind) };
  }

  it('after 0224, another check\'s 23514 on a batch WITH identity rows: the store error after one statement, nothing dropped, exactly as without them', async () => {
    const refuse = (d: Db) => { d.refuse = (row) => row.kind === 'face_first'; d.refuseError = OTHER; };
    const withIdentity = await attempt('0224', [storeHeld(3), storeBot('identity_first', 4), storeBot('face_first', 6)], refuse);
    const without = await attempt('0224', [storeHeld(3), storeBot('face_first', 6)], refuse);
    expect(withIdentity).toEqual({ outcome: 'store_error', statements: 1, stored: [] });
    expect(withIdentity).toEqual(without);
  });

  it('at 0221, another check\'s 23514 met before any kind refusal: the store error after one statement, no identity rows dropped', async () => {
    const refuse = (d: Db) => { d.refuse = (row) => row.kind === 'face_first'; d.refuseError = OTHER; };
    const withIdentity = await attempt('0221', [storeBot('face_first', 2), storeHeld(3), storeBot('identity_ack', 4)], refuse);
    const without = await attempt('0221', [storeBot('face_first', 2), storeHeld(3)], refuse);
    expect(withIdentity).toEqual({ outcome: 'store_error', statements: 1, stored: [] });
    expect(withIdentity).toEqual(without);
  });

  it('another check\'s 23514 with scene rows: only the scene rows are dropped; the identity rows stay in the retry and are stored', async () => {
    db = fakeDb('0224');
    db.refuse = (row) => row.kind === 'compliment';
    db.refuseError = OTHER;
    const answer = await store().record(S1, [
      storeHeld(3), storeBot('identity_first', 4), storeBot('compliment', 6, { noteId: '1-3', subject: 'top' }), storeBot('identity_repeat', 8),
    ]);
    expect(answer).toEqual({ status: 'inserted', inserted: 3, sceneRowsDropped: 1 });
    expect(answer).not.toHaveProperty('identityRowsDropped');
    expect(db.upserts).toHaveLength(2);
    expect(db.upserts[1]!.map((r) => r.kind)).toEqual(['candidate_held', 'identity_first', 'identity_repeat']);
    for (const row of db.upserts[1]!) expect(Object.keys(row).every((k) => COLUMNS_0219.includes(k))).toBe(true);
    expect(db.utterances.map((r) => r.kind)).toEqual(['candidate_held', 'identity_first', 'identity_repeat']);
  });

  const KIND_WORDINGS: Array<[string, Row]> = [
    ['the 0221 name in the message alone', { code: '23514', message: 'new row violates check constraint "chk_r1_integrity_utterances_kind"' }],
    ['the 0221 name in the details alone', { code: '23514', message: 'new row violates check constraint', details: 'constraint chk_r1_integrity_utterances_kind refused the row' }],
    ['the 0219 inline name in the message alone', { code: '23514', message: 'new row violates check constraint "r1_integrity_utterances_kind_check"' }],
    ['the 0219 inline name in the details alone', { code: '23514', message: 'new row violates check constraint', details: 'r1_integrity_utterances_kind_check' }],
  ];
  for (const [wording, error] of KIND_WORDINGS) {
    it(`a kind refusal with ${wording} drops the identity rows and keeps the held turn`, async () => {
      db = fakeDb('0221');
      db.kindError = error;
      const answer = await store().record(S1, [storeHeld(3), storeBot('identity_first', 4), storeBot('face_ack', 6)]);
      expect(answer).toEqual({ status: 'inserted', inserted: 2, identityRowsDropped: 1 });
      expect(db.upserts).toHaveLength(2);
      expect(db.utterances.map((r) => r.kind)).toEqual(['candidate_held', 'face_ack']);
    });
  }

  it('a 23514 naming neither kind-check name (code alone, or the table\'s other real checks) never drops identity rows: the store error after one statement', async () => {
    const others = ['speaker_kind', 'text', 'source', 'note_id', 'subject', 'compliment'].map((name) => ({
      code: '23514', message: `new row violates check constraint "chk_r1_integrity_utterances_${name}"`, details: 'Failing row contains (...).',
    }));
    for (const error of [{ code: '23514' }, ...others]) {
      const result = await attempt('0221', [storeHeld(3), storeBot('identity_first', 4)], (d) => { d.kindError = error; });
      expect(result).toEqual({ outcome: 'store_error', statements: 1, stored: [] });
    }
  });
});

// ── 2. health identity_stats before 0224 ────────────────────────────────────────────────────────

type Answer = { data: unknown; error: unknown };
/** A thenable query builder that records every call and answers from a queue (as store-v16). */
function client(answers: Answer[]) {
  const log2: { op: string; args: unknown[] }[][] = [];
  const builder = () => {
    const calls: { op: string; args: unknown[] }[] = [];
    log2.push(calls);
    const proxy: Record<string, unknown> = {};
    for (const op of ['select', 'insert', 'upsert', 'update', 'eq', 'or', 'limit', 'in', 'is', 'not', 'order']) {
      proxy[op] = (...args: unknown[]) => { calls.push({ op, args }); return proxy; };
    }
    proxy.then = (resolve: (value: Answer) => unknown, reject: (error: unknown) => unknown) => {
      const next = answers.shift();
      return next === undefined ? reject(new Error('no answer queued')) : resolve(next);
    };
    return proxy;
  };
  const dbClient = {
    from: (table: string) => { const b = builder(); log2.at(-1)!.push({ op: 'from', args: [table] }); return b; },
    rpc: (name: string, args: unknown) => { const b = builder(); log2.at(-1)!.push({ op: 'rpc', args: [name, args] }); return b; },
  };
  return { db: dbClient as never, log: log2 };
}

describe('2. health identity_stats before 0224 (A0 rule P8, test 12)', () => {
  const BOOKING = '7c000000-0000-4000-8000-000000000001';
  const STATS = { enrol_windows: 9, enrol_mode: 'fast', voice_check_sim_p50: 0.66 };
  const input = (fields: Record<string, unknown>) => ({
    bookingId: BOOKING, epoch: 2, sessionId: '7c000000-0000-4000-8000-000000000003', fields: fields as never, nowIso: '2026-12-18T10:45:00.000Z',
  });
  const opsOf = (log2: { op: string; args: unknown[] }[][], op: string) => log2.flatMap((calls) => calls.filter((c) => c.op === op)).map((c) => c.args[0] as Record<string, unknown>);
  const UNKNOWN = (code: string) => ({ data: null, error: { code, message: code === 'PGRST204' ? "Could not find the 'identity_stats' column of 'r1_integrity_health' in the schema cache" : 'column "identity_stats" does not exist' } });

  it('after 0224: a first report stores identity_stats with the counters in one statement', async () => {
    const { db: c, log: l } = client([{ data: [{ id: 'h1' }], error: null }]);
    expect(await createR1IntegrityStore(c).upsertHealth(input({ connects: 1, identity_stats: STATS }))).toBe('ok');
    expect(l).toHaveLength(1);
    expect(opsOf(l, 'upsert')[0]).toMatchObject({ connects: 1, identity_stats: STATS });
  });

  for (const code of ['PGRST204', '42703']) {
    it(`before 0224 (${code}), first report: the insert is retried once without it; the counters are stored`, async () => {
      const { db: c, log: l } = client([UNKNOWN(code), { data: [{ id: 'h1' }], error: null }]);
      expect(await createR1IntegrityStore(c).upsertHealth(input({ connects: 1, frames_decoded: 7, identity_stats: STATS }))).toBe('ok');
      const upserts = opsOf(l, 'upsert');
      expect(upserts).toHaveLength(2);
      expect(upserts[0]).toHaveProperty('identity_stats');
      expect(upserts[1]).not.toHaveProperty('identity_stats');
      expect(upserts[1]).toMatchObject({ connects: 1, frames_decoded: 7, status: 'bound' });
    });

    it(`before 0224 (${code}), a later report: the update names the counters and never identity_stats`, async () => {
      const { db: c, log: l } = client([UNKNOWN(code), { data: [], error: null }, { data: [{ reports: 2, loop_lag_max_ms: 5 }], error: null }, { data: null, error: null }]);
      expect(await createR1IntegrityStore(c).upsertHealth(input({ connects: 2, identity_stats: STATS }))).toBe('ok');
      const updates = opsOf(l, 'update');
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({ connects: 2, reports: 3 });
      expect(updates[0]).not.toHaveProperty('identity_stats');
    });

    it(`before 0224 (${code}) seen only on the update: the update is retried once without it`, async () => {
      const { db: c, log: l } = client([{ data: [], error: null }, { data: [{ reports: 1, loop_lag_max_ms: null }], error: null }, UNKNOWN(code), { data: null, error: null }]);
      expect(await createR1IntegrityStore(c).upsertHealth(input({ connects: 3, loop_lag_max_ms: 9, identity_stats: STATS }))).toBe('ok');
      const updates = opsOf(l, 'update');
      expect(updates).toHaveLength(2);
      expect(updates[0]).toMatchObject({ identity_stats: STATS });
      expect(updates[1]).not.toHaveProperty('identity_stats');
      expect(updates[1]).toMatchObject({ connects: 3, loop_lag_max_ms: 9, reports: 2 });
    });
  }

  it('retried ONCE: a second unknown-column answer is the store error, never a loop', async () => {
    const { db: c, log: l } = client([UNKNOWN('PGRST204'), UNKNOWN('PGRST204'), { data: [{ id: 'x' }], error: null }]);
    await expect(createR1IntegrityStore(c).upsertHealth(input({ connects: 1, identity_stats: STATS }))).rejects.toBeInstanceOf(R1IntegrityStoreError);
    expect(opsOf(l, 'upsert')).toHaveLength(2);
  });

  it('without identity_stats an unknown-column answer is today\'s store error (no retry)', async () => {
    const { db: c, log: l } = client([UNKNOWN('42703'), { data: [{ id: 'x' }], error: null }]);
    await expect(createR1IntegrityStore(c).upsertHealth(input({ connects: 1 }))).rejects.toBeInstanceOf(R1IntegrityStoreError);
    expect(opsOf(l, 'upsert')).toHaveLength(1);
  });

  it('another error with identity_stats (the 0224 check, a permission) is not retried', async () => {
    for (const code of ['23514', '42501']) {
      const { db: c, log: l } = client([{ data: null, error: { code, message: 'x' } }, { data: [{ id: 'x' }], error: null }]);
      await expect(createR1IntegrityStore(c).upsertHealth(input({ connects: 1, identity_stats: STATS }))).rejects.toBeInstanceOf(R1IntegrityStoreError);
      expect(opsOf(l, 'upsert'), code).toHaveLength(1);
    }
  });
});

// ── 3. scoring: the per-kind held cap ───────────────────────────────────────────────────────────

interface Turn { turn_index: number; speaker: string; text: string; phase: string }
const BACKSTOP = new Set(R1_INTEGRITY_BACKSTOP_TEXTS);

/**
 * The oracle: the scorer BEFORE this change (production main's r1IntegrityTurnsToScore), transcribed
 * line by line. With no `id-` episode the new scorer must answer exactly this.
 */
function todaysScorer(rows: readonly Turn[], interventions: readonly Row[], utterances: readonly Row[]) {
  const ti = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
  const bot = new Set<number>();
  const candidate = new Set<number>();
  for (const row of interventions) {
    const line = ti(row.line_turn_index);
    if (line !== null) bot.add(line);
    if (Array.isArray(row.reply_turn_indexes)) for (const r of row.reply_turn_indexes) { const i = ti(r); if (i !== null) candidate.add(i); }
  }
  const speakersAt = new Map<number, Set<unknown>>();
  for (const row of rows) {
    const i = ti(row.turn_index);
    if (i === null) continue;
    const s = speakersAt.get(i) ?? new Set<unknown>();
    s.add(row.speaker);
    speakersAt.set(i, s);
  }
  const heldSet = new Set<number>();
  let unknownIndex = 0;
  let speakerMismatch = 0;
  for (const row of utterances) {
    const i = ti(row.transcript_turn_index);
    if (i === null || (row.speaker !== 'bot' && row.speaker !== 'candidate')) continue;
    const s = speakersAt.get(i);
    if (s === undefined) unknownIndex += 1;
    else if (!s.has(row.speaker)) speakerMismatch += 1;
    else if (row.speaker === 'bot') bot.add(i);
    else heldSet.add(i);
  }
  let candidateTurns = 0;
  let heldTurns = 0;
  let scoredTurns = 0;
  let scoredLeft = 0;
  for (const row of rows) {
    if (row.speaker !== 'candidate') continue;
    const i = ti(row.turn_index);
    const isHeld = i !== null && heldSet.has(i);
    if (row.phase === 'roleplay') { candidateTurns += 1; if (isHeld) heldTurns += 1; }
    if (['roleplay', 'icebreaker', 'wrapup'].includes(row.phase)) {
      scoredTurns += 1;
      if (!isHeld && !(i !== null && candidate.has(i))) scoredLeft += 1;
    }
  }
  const heldApplied = heldTurns * 2 <= candidateTurns && !(scoredTurns > 0 && scoredLeft === 0 && heldSet.size > 0);
  if (heldApplied) for (const i of heldSet) candidate.add(i);
  const kept = rows.filter((row) => {
    const i = ti(row.turn_index);
    if (row.speaker === 'bot') return !((i !== null && bot.has(i)) || BACKSTOP.has(row.text.trim()));
    if (row.speaker === 'candidate') return !(i !== null && candidate.has(i));
    return true;
  });
  return { rows: kept, audit: { heldApplied, heldTurns, candidateTurns, unknownIndex, speakerMismatch } };
}

/** A transcript: bot and candidate turns alternating; `roleplay` candidate turns as asked, plus extras. */
function transcript(roleplay: number, extra: Array<[string, number]> = []): Turn[] {
  const rows: Turn[] = [];
  let i = 0;
  const add = (phase: string, n: number) => {
    for (let k = 0; k < n; k += 1) {
      rows.push({ turn_index: i, speaker: 'bot', text: `bot ${i}`, phase });
      i += 1;
      rows.push({ turn_index: i, speaker: 'candidate', text: `candidate ${i}`, phase });
      i += 1;
    }
  };
  for (const [phase, n] of extra) add(phase, n);
  add('roleplay', roleplay);
  return rows;
}
const candidateIndexes = (rows: Turn[], phase = 'roleplay') => rows.filter((r) => r.speaker === 'candidate' && r.phase === phase).map((r) => r.turn_index);
const heldRow = (index: number, episode?: unknown): Row => ({ speaker: 'candidate', transcript_turn_index: index, ...(episode === undefined ? {} : { episode_id: episode }) });

describe('3. scoring: the per-kind held cap (A0 rule P5, test 9)', () => {
  it('the scorer reads episode_id beside speaker and turn index, never the text', () => {
    expect(R1_INTEGRITY_UTTERANCE_COLUMNS.split(',').sort()).toEqual(['episode_id', 'speaker', 'transcript_turn_index']);
  });

  it('6 identity-held of 10 role-play turns: the identity group is ignored, the 2 face-held turns are still left out', () => {
    const rows = transcript(10, [['icebreaker', 2]]);
    const rp = candidateIndexes(rows);
    const utterances = [
      ...rp.slice(0, 6).map((i, k) => heldRow(i, `id-voice-1-${k + 1}`)),
      heldRow(rp[6]!, 'face.1'), heldRow(rp[7]!, '1-4'),
    ];
    const out = r1IntegrityTurnsToScore(rows, [], utterances);
    const keptCandidates = out.rows.filter((r) => r.speaker === 'candidate').map((r) => r.turn_index);
    for (const i of rp.slice(0, 6)) expect(keptCandidates).toContain(i);
    expect(keptCandidates).not.toContain(rp[6]);
    expect(keptCandidates).not.toContain(rp[7]);
    expect(out.audit).toMatchObject({ heldAppliedFace: true, heldAppliedIdentity: false, heldTurnsIdentity: 6, heldApplied: false, candidateTurns: 10 });
    expect(out.audit.heldTurns).toBe(8);
  });

  it('a face group past its cap is ignored alone: the identity group under its cap still applies', () => {
    const rows = transcript(10);
    const rp = candidateIndexes(rows);
    const utterances = [...rp.slice(0, 6).map((i) => heldRow(i, 'scene.1')), heldRow(rp[6]!, 'id-lips-1-1'), heldRow(rp[7]!, 'id-lips-1-1')];
    const out = r1IntegrityTurnsToScore(rows, [], utterances);
    const keptCandidates = out.rows.filter((r) => r.speaker === 'candidate').map((r) => r.turn_index);
    for (const i of rp.slice(0, 6)) expect(keptCandidates).toContain(i);
    expect(keptCandidates).not.toContain(rp[6]);
    expect(keptCandidates).not.toContain(rp[7]);
    expect(out.audit).toMatchObject({ heldAppliedFace: false, heldAppliedIdentity: true, heldTurnsIdentity: 2, heldApplied: false });
  });

  it('exactly half in each group passes each cap on its own', () => {
    const rows = transcript(10, [['wrapup', 1]]);
    const rp = candidateIndexes(rows);
    const utterances = [...rp.slice(0, 5).map((i) => heldRow(i, 'id-face-1-1')), ...rp.slice(5, 9).map((i) => heldRow(i, 'face'))];
    const out = r1IntegrityTurnsToScore(rows, [], utterances);
    expect(out.audit).toMatchObject({ heldAppliedFace: true, heldAppliedIdentity: true, heldApplied: true, heldTurns: 9, heldTurnsIdentity: 5 });
    expect(out.rows.filter((r) => r.speaker === 'candidate').map((r) => r.turn_index)).toEqual([...candidateIndexes(rows, 'wrapup'), rp[9]]);
  });

  it('never every scored turn: two groups that each pass but together leave no scored candidate turn are both not applied', () => {
    const rows = transcript(10);
    const rp = candidateIndexes(rows);
    const utterances = [...rp.slice(0, 5).map((i) => heldRow(i, 'id-voice-1-1')), ...rp.slice(5).map((i) => heldRow(i))];
    const out = r1IntegrityTurnsToScore(rows, [], utterances);
    expect(out.rows.filter((r) => r.speaker === 'candidate')).toHaveLength(10);
    expect(out.audit).toMatchObject({ heldAppliedFace: false, heldAppliedIdentity: false, heldApplied: false });
    // one scored turn outside the role-play is enough for both to apply
    const withIcebreaker = transcript(10, [['icebreaker', 1]]);
    const rp2 = candidateIndexes(withIcebreaker);
    const out2 = r1IntegrityTurnsToScore(withIcebreaker, [], [...rp2.slice(0, 5).map((i) => heldRow(i, 'id-voice-1-1')), ...rp2.slice(5).map((i) => heldRow(i))]);
    expect(out2.rows.filter((r) => r.speaker === 'candidate').map((r) => r.turn_index)).toEqual(candidateIndexes(withIcebreaker, 'icebreaker'));
    expect(out2.audit.heldApplied).toBe(true);
  });

  it('the never-all rule counts intervention replies: held turns plus replies covering every scored turn are not applied', () => {
    const rows = transcript(4);
    const rp = candidateIndexes(rows);
    const interventions = [{ line_turn_index: rp[0]! - 1, reply_turn_indexes: [rp[0], rp[1]] }];
    const out = r1IntegrityTurnsToScore(rows, interventions, [heldRow(rp[2]!, 'id-face-1-1'), heldRow(rp[3]!)]);
    expect(out.audit.heldApplied).toBe(false);
    const kept = out.rows.filter((r) => r.speaker === 'candidate').map((r) => r.turn_index);
    expect(kept).toEqual([rp[2], rp[3]]);
  });

  it('property: with no `id-` episode the rows and the audit are exactly today\'s (2,000 random sessions)', () => {
    let seed = 0x5eed1234;
    const rand = () => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed / 0x7fffffff; };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
    const NON_ID = [undefined, null, 'face.1', '1-2', 'scene.1', 'ID-face-1-1', 'Id-voice-1-1', 'xid-face', 'i-d', 'id_face', 'id', 'idface-1', 7, ''];
    const PHASES = ['roleplay', 'roleplay', 'roleplay', 'icebreaker', 'wrapup', 'intro', 'consent'];
    for (let n = 0; n < 2000; n += 1) {
      const count = 1 + Math.floor(rand() * 24);
      const rows: Turn[] = [];
      for (let i = 0; i < count; i += 1) {
        rows.push({ turn_index: i, speaker: rand() < 0.5 ? 'bot' : 'candidate', text: rand() < 0.05 ? pick(R1_INTEGRITY_BACKSTOP_TEXTS) : `t${i}`, phase: pick(PHASES) });
      }
      const utterances: Row[] = [];
      const u = Math.floor(rand() * (count + 3));
      for (let k = 0; k < u; k += 1) {
        const episode = pick(NON_ID);
        utterances.push({
          speaker: rand() < 0.75 ? 'candidate' : pick(['bot', 'candidate', 'other']),
          transcript_turn_index: rand() < 0.9 ? Math.floor(rand() * (count + 2)) : pick([-1, 1.5, '3', null]),
          ...(episode === undefined ? {} : { episode_id: episode }),
        });
      }
      const interventions: Row[] = rand() < 0.3 ? [{ line_turn_index: Math.floor(rand() * count), reply_turn_indexes: [Math.floor(rand() * count)] }] : [];
      const expected = todaysScorer(rows, interventions, utterances);
      const actual = r1IntegrityTurnsToScore(rows, interventions, utterances);
      expect(actual.rows, `session ${n}`).toEqual(expected.rows);
      const { heldAppliedFace, heldAppliedIdentity, heldTurnsIdentity, ...today } = actual.audit;
      expect(today, `session ${n}`).toEqual(expected.audit);
      expect(heldTurnsIdentity).toBe(0);
      expect(heldAppliedFace).toBe(expected.audit.heldApplied);
      // P5: heldApplied = both. (The design does not say what an EMPTY identity group reports; the code
      // reports false for it when the union check fails, though its own comment says "an empty group
      // counts as applied". Only the design's own rule is pinned here.)
      expect(actual.audit.heldApplied).toBe(heldAppliedFace && heldAppliedIdentity);
    }
  });

  it('property: identity rows never take face exclusions away while the face group is under its cap and some scored turn is left', () => {
    let seed = 0xfacade;
    const rand = () => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let n = 0; n < 1000; n += 1) {
      const rows = transcript(2 + Math.floor(rand() * 14), [['icebreaker', 1 + Math.floor(rand() * 2)]]);
      const rp = candidateIndexes(rows);
      const shuffled = [...rp].sort(() => rand() - 0.5);
      const faceN = Math.floor(rand() * (Math.floor(rp.length / 2) + 1));
      const idN = Math.floor(rand() * (rp.length - faceN + 1));
      const face = shuffled.slice(0, faceN);
      const identity = shuffled.slice(faceN, faceN + idN);
      const out = r1IntegrityTurnsToScore(rows, [], [...face.map((i) => heldRow(i, 'face.1')), ...identity.map((i) => heldRow(i, 'id-voice-1-1'))]);
      const kept = new Set(out.rows.filter((r) => r.speaker === 'candidate').map((r) => r.turn_index));
      for (const i of face) expect(kept.has(i), `session ${n}`).toBe(false);
      expect(out.audit.heldAppliedFace).toBe(true);
      expect(out.audit.heldAppliedIdentity).toBe(identity.length * 2 <= rp.length);
      for (const i of identity) expect(kept.has(i)).toBe(identity.length * 2 > rp.length);
      expect(kept.size).toBeGreaterThan(0); // never every scored turn
    }
  });
});
