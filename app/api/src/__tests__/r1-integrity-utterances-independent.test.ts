/**
 * Independent tests (Lexy vision PR 2, brief `pr2-api-utterances.md` plus the later rulings):
 * POST /api/internal/r1/integrity-utterances/v1/utterances, its store, its mount, and the import rules.
 *
 * The fake database here applies migration 0219's own checks (speaker/kind pairing, text 1-400
 * characters counted by code point, source, episode pattern, turn and played_ms ranges, the unique key,
 * the erase refusal, the flag refusal and both foreign keys), so a 200 below also proves the route never
 * sends a row the real table would refuse. It records every call, so the store's write shape (insert
 * that ignores duplicates, never an update or delete) is asserted on the calls themselves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The mount test drives the production router (built at import with the shared client): point the
// shared client at the current fake.
const shared = vi.hoisted(() => ({ from: null as null | ((table: string) => unknown) }));
vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => {
      if (!shared.from) throw new Error('no fake database');
      return shared.from(table);
    },
  },
  RESUME_BUCKET: 'resumes_v2',
}));

import { createR1IntegrityUtterancesRouter } from '../routes/r1-integrity-utterances.js';
import { createR1IntegrityUtterancesStore } from '../lib/r1/meet/integrity/utterances-store.js';

const SECRET = 's'.repeat(48);
const BEARER = { Authorization: `Bearer ${SECRET}` };
const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const S1 = '41000000-0000-4000-8000-000000000001';
const R1 = '51000000-0000-4000-8000-000000000001';
const S2 = '41000000-0000-4000-8000-000000000002';
const R2 = '51000000-0000-4000-8000-000000000002';
const S_NO_ROUND = '41000000-0000-4000-8000-000000000003';
const S_NO_ATTEMPT = '41000000-0000-4000-8000-000000000004';
const R_NO_ATTEMPT = '51000000-0000-4000-8000-000000000004';
const S_UNKNOWN = '41000000-0000-4000-8000-0000000000ee';
const FLAG_S1 = '71000000-0000-4000-8000-000000000001';
const FLAG_S2 = '71000000-0000-4000-8000-000000000002';
const FLAG_NONE = '71000000-0000-4000-8000-0000000000ee';
const LINE = 'Zebra-unique line: I cannot see you right now, please come back into the frame';

type Row = Record<string, unknown>;
interface Call { table: string; method: string; args: unknown[] }

const EPISODE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
// 0221 (vision bundle) adds the kinds scene_answer and compliment and the optional columns note_id and
// subject, with their pairing checks (updated in the same commit as the API's new kinds).
const KINDS = ['face_first', 'face_repeat', 'face_past', 'face_answer', 'face_ack', 'video_stopped', 'second_person_ask', 'step_out', 'candidate_held', 'scene_answer', 'compliment'];
/** 0219's twelve columns: what a row without a note id or subject sends (the M2 rollout rule). */
const COLUMNS_0219 = ['session_id', 'round_id', 'episode_id', 'flag_id', 'kind', 'speaker', 'transcript_turn_index', 'text', 'source', 'spoken_at', 'played_ms', 'interrupted'];
const COLUMNS = [...COLUMNS_0219, 'note_id', 'subject'];
const NOTE_ID = /^[0-9]{1,6}-[0-9]{1,6}$/;
const NOTE_KINDS = ['scene_answer', 'compliment', 'second_person_ask', 'step_out'];
const SUBJECT_KINDS = ['scene_answer', 'compliment'];
const SUBJECTS = ['glasses', 'top', 'background', 'lighting', 'smile', 'hair', 'facial_hair', 'accessories', 'overall_look'];

/** 0219's CHECKs on one row; the name of the first one violated, or null. */
function violates(row: Row): string | null {
  for (const column of Object.keys(row)) if (!COLUMNS.includes(column)) return `unknown column ${column}`;
  if (typeof row.episode_id !== 'string' || !EPISODE.test(row.episode_id)) return 'episode_id';
  if (!KINDS.includes(String(row.kind))) return 'kind';
  if (row.speaker !== 'bot' && row.speaker !== 'candidate') return 'speaker';
  const index = row.transcript_turn_index;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 100_000) return 'transcript_turn_index';
  if ((row.speaker === 'candidate') !== (row.kind === 'candidate_held')) return 'chk_speaker_kind';
  const chars = typeof row.text === 'string' ? [...row.text].length : -1;
  const textOk = (row.speaker === 'bot' && chars >= 1 && chars <= 400) || (row.speaker === 'candidate' && row.text === null);
  if (!textOk) return 'chk_text';
  if ((row.speaker === 'bot') !== (row.source !== null && row.source !== undefined)) return 'chk_source';
  if (row.source != null && !['generated', 'fixed', 'frozen'].includes(String(row.source))) return 'source';
  if (row.played_ms != null && (typeof row.played_ms !== 'number' || row.played_ms < 0 || row.played_ms > 3_600_000)) return 'played_ms';
  if (typeof row.interrupted !== 'boolean') return 'interrupted';
  // 0221's pairing checks.
  if (row.note_id != null && (typeof row.note_id !== 'string' || !NOTE_ID.test(row.note_id) || !NOTE_KINDS.includes(String(row.kind)))) return 'chk_note_id';
  if (row.subject != null && (!SUBJECTS.includes(String(row.subject)) || !SUBJECT_KINDS.includes(String(row.kind)))) return 'chk_subject';
  if (row.kind === 'compliment' && (row.note_id == null || row.subject == null)) return 'chk_compliment';
  return null;
}

interface Fake {
  sessions: Row[];
  attempts: Array<[string, string]>;
  flags: Row[];
  erased: Set<string>;
  utterances: Row[];
  calls: Call[];
  fail: { sessions?: boolean; upsertError?: { code: string; message: string }; upsertThrows?: boolean };
  from: (table: string) => unknown;
}

function fakeDb(): Fake {
  const db: Fake = {
    sessions: [
      { id: S1, interview_round_id: R1 },
      { id: S2, interview_round_id: R2 },
      { id: S_NO_ROUND, interview_round_id: null },
      { id: S_NO_ATTEMPT, interview_round_id: R_NO_ATTEMPT },
    ],
    attempts: [[S1, R1], [S2, R2]],
    flags: [{ id: FLAG_S1, session_id: S1 }, { id: FLAG_S2, session_id: S2 }],
    erased: new Set(),
    utterances: [],
    calls: [],
    fail: {},
    from: () => undefined,
  };
  db.from = (table: string) => {
    const record = (method: string, args: unknown[]) => db.calls.push({ table, method, args });
    record('from', []);
    const filters: Array<[string, unknown]> = [];
    let upsert: { rows: Row[]; options: Record<string, unknown> } | null = null;
    let forbidden: string | null = null;
    const answer = (): { data: unknown; error: unknown } => {
      if (forbidden) return { data: null, error: { code: '42501', message: `permission denied: ${forbidden}` } };
      if (!upsert) {
        if (table === 'call_sessions' && db.fail.sessions) return { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } };
        const source = table === 'call_sessions' ? db.sessions : db.utterances;
        return { data: source.filter((row) => filters.every(([key, value]) => row[key] === value)), error: null };
      }
      if (db.fail.upsertError) return { data: null, error: db.fail.upsertError };
      // One statement: any refusal rolls back every row.
      for (const row of upsert.rows) {
        const check = violates(row);
        if (check) return { data: null, error: { code: '23514', message: `new row violates check constraint "${check}"` } };
        // BEFORE INSERT guard (0219 §2) runs before the foreign keys.
        if (db.erased.has(String(row.session_id))) return { data: null, error: { code: 'P0001', message: 'r1_integrity_erased' } };
        if (row.flag_id !== null) {
          const flag = db.flags.find((candidate) => candidate.id === row.flag_id);
          if (flag && flag.session_id !== row.session_id) return { data: null, error: { code: 'P0001', message: 'r1_integrity_flag_mismatch' } };
          if (!flag) return { data: null, error: { code: '23503', message: 'insert or update on table "r1_integrity_utterances" violates foreign key constraint "r1_integrity_utterances_flag_id_fkey"' } };
        }
        if (!db.attempts.some(([s, r]) => s === row.session_id && r === row.round_id)) {
          return { data: null, error: { code: '23503', message: 'insert or update on table "r1_integrity_utterances" violates foreign key constraint "fk_r1_integrity_utterances_attempt"' } };
        }
      }
      const ignore = upsert.options.ignoreDuplicates === true && upsert.options.onConflict === 'session_id,speaker,transcript_turn_index';
      const inserted: Row[] = [];
      const staged: Row[] = [];
      for (const row of upsert.rows) {
        const clash = [...db.utterances, ...staged].some((other) => other.session_id === row.session_id
          && other.speaker === row.speaker && other.transcript_turn_index === row.transcript_turn_index);
        if (clash && !ignore) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_r1_integrity_utterances_turn"' } };
        if (clash) continue;
        staged.push({ ...row, id: `u-${db.utterances.length + staged.length + 1}` });
      }
      db.utterances.push(...staged);
      for (const row of staged) inserted.push({ id: row.id });
      return { data: inserted, error: null };
    };
    const q: Record<string, unknown> = {};
    const chain = (method: string) => (...args: unknown[]) => { record(method, args); return q; };
    q.select = chain('select');
    q.limit = chain('limit');
    q.order = chain('order');
    q.eq = (...args: unknown[]) => { record('eq', args); filters.push([String(args[0]), args[1]]); return q; };
    q.upsert = (rows: Row[], options: Record<string, unknown>) => { record('upsert', [rows, options]); upsert = { rows, options: options ?? {} }; return q; };
    for (const method of ['insert', 'update', 'delete']) q[method] = (...args: unknown[]) => { record(method, args); forbidden = method; return q; };
    q.then = (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) => {
      if (upsert && db.fail.upsertThrows) return Promise.reject(new TypeError('fetch failed')).then(resolve, reject);
      return Promise.resolve(answer()).then(resolve, reject);
    };
    return q;
  };
  return db;
}

let db: Fake;
let env: NodeJS.ProcessEnv;
let log: { error: ReturnType<typeof vi.fn> };

// The store takes the client's `from`; hand it the fake's.
function storeClient() { return { from: (table: string) => db.from(table) } as never; }
function appWithFake(extra: { workerAuth?: RequestHandler } = {}) {
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityUtterancesRouter({
    store: createR1IntegrityUtterancesStore(storeClient()), env, now: () => NOW, log: log as never, ...extra,
  }));
  return server;
}

const bot = (o: Row = {}): Row => ({
  episode_id: 'ep.7:a-b', kind: 'face_repeat', speaker: 'bot', transcript_turn_index: 31, text: LINE, source: 'generated',
  spoken_at: '2026-12-17T11:59:00.000Z', played_ms: 1800, interrupted: true, ...o,
});
const held = (o: Row = {}): Row => ({ episode_id: 'ep.7:a-b', kind: 'candidate_held', speaker: 'candidate', transcript_turn_index: 32, ...o });
const post = (body: unknown, headers: Record<string, string> = BEARER, server = appWithFake()) =>
  request(server).post('/v1/utterances').set(headers).send(body as object);
const dbCalls = () => db.calls.length;

beforeEach(() => {
  db = fakeDb();
  env = { R1_MEET_INTEGRITY: 'on' };
  log = { error: vi.fn() };
  vi.stubEnv('WORKER_CONTEXT_SECRET', SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  shared.from = null;
});

describe('the switch comes before authentication', () => {
  for (const value of [undefined, '', '  ', 'off', 'OFF', ' off ', 'bogus', 'true', '1', 'enabled']) {
    it(`R1_MEET_INTEGRITY=${JSON.stringify(value)}: 404 with a VALID bearer and a VALID body, auth never asked, nothing read`, async () => {
      env = value === undefined ? {} : { R1_MEET_INTEGRITY: value };
      const auth = vi.fn<RequestHandler>((_req, _res, next) => next());
      const answer = await post({ session_id: S1, rows: [bot()] }, BEARER, appWithFake({ workerAuth: auth }));
      expect(answer.status).toBe(404);
      expect(answer.body).toEqual({ error: 'not_found' });
      expect(auth).not.toHaveBeenCalled();
      expect(dbCalls()).toBe(0);
      // And with the real worker auth.
      const real = await post({ session_id: S1, rows: [bot()] });
      expect(real.status).toBe(404);
      expect(dbCalls()).toBe(0);
    });
  }

  for (const value of ['on', 'ON', ' on ', 'observe', 'staff']) {
    it(`R1_MEET_INTEGRITY=${JSON.stringify(value)}: the route answers`, async () => {
      env = { R1_MEET_INTEGRITY: value };
      expect((await post({ session_id: S1, rows: [bot()] })).status).toBe(200);
    });
  }
});

describe('authentication is the existing worker auth', () => {
  const cases: Array<[string, Record<string, string>, number]> = [
    ['no Authorization header', {}, 401],
    ['a wrong bearer of the same length', { Authorization: `Bearer ${'t'.repeat(48)}` }, 403],
    ['a wrong bearer of another length', { Authorization: 'Bearer short' }, 403],
    ['the secret under another scheme', { Authorization: `Basic ${SECRET}` }, 403],
    ['the secret in lower-case scheme', { Authorization: `bearer ${SECRET}` }, 403],
  ];
  for (const [label, headers, status] of cases) {
    it(`${label}: ${status}, nothing read, even with a valid body`, async () => {
      const answer = await post({ session_id: S1, rows: [bot()] }, headers);
      expect(answer.status).toBe(status);
      expect(dbCalls()).toBe(0);
    });
  }

  it('authentication comes before body validation (a bad body without a bearer is 401, not 400)', async () => {
    expect((await post({ nonsense: true }, {})).status).toBe(401);
  });
});

describe('the body is strict', () => {
  const t = (n: number) => 'a'.repeat(n);
  const refused: Array<[string, unknown]> = [
    ['not an object', [bot()]],
    ['no session_id', { rows: [bot()] }],
    ['a non-uuid session_id', { session_id: 'session-1', rows: [bot()] }],
    ['a uuid without dashes', { session_id: S1.replace(/-/g, ''), rows: [bot()] }],
    ['a uuid in braces', { session_id: `{${S1}}`, rows: [bot()] }],
    ['a numeric session_id', { session_id: 41, rows: [bot()] }],
    ['an unknown top-level key', { session_id: S1, rows: [bot()], round_id: R2 }],
    ['rows not an array', { session_id: S1, rows: bot() }],
    ['0 rows', { session_id: S1, rows: [] }],
    ['21 rows', { session_id: S1, rows: Array.from({ length: 21 }, (_v, i) => held({ transcript_turn_index: 200 + i })) }],
    ['a null row', { session_id: S1, rows: [null] }],
    ['an unknown row key', { session_id: S1, rows: [bot({ round_id: R2 })] }],
    ['an unknown kind', { session_id: S1, rows: [bot({ kind: 'face_lost' })] }],
    ['a candidate row of a bot kind', { session_id: S1, rows: [held({ kind: 'face_first' })] }],
    ['a bot row of the candidate kind', { session_id: S1, rows: [bot({ kind: 'candidate_held' })] }],
    ['a missing speaker', { session_id: S1, rows: [{ ...bot(), speaker: undefined }] }],
    ['an unknown speaker', { session_id: S1, rows: [bot({ speaker: 'lexy' })] }],
    ['a candidate row carrying text', { session_id: S1, rows: [held({ text: 'sorry' })] }],
    ['a candidate row carrying text: null', { session_id: S1, rows: [held({ text: null })] }],
    ['a candidate row carrying a source', { session_id: S1, rows: [held({ source: 'fixed' })] }],
    ['a bot row missing text', { session_id: S1, rows: [{ ...bot(), text: undefined }] }],
    ['a bot row with text null', { session_id: S1, rows: [bot({ text: null })] }],
    ['a bot row missing source', { session_id: S1, rows: [{ ...bot(), source: undefined }] }],
    ['a bot row with an unknown source', { session_id: S1, rows: [bot({ source: 'llm' })] }],
    ['an empty episode_id', { session_id: S1, rows: [bot({ episode_id: '' })] }],
    ['an episode_id starting with a dot', { session_id: S1, rows: [bot({ episode_id: '.ep' })] }],
    ['an episode_id with a space', { session_id: S1, rows: [bot({ episode_id: 'ep 1' })] }],
    ['an episode_id with a slash', { session_id: S1, rows: [bot({ episode_id: 'ep/1' })] }],
    ['an episode_id with a non-ASCII letter', { session_id: S1, rows: [bot({ episode_id: 'épisode' })] }],
    ['an episode_id with a trailing newline', { session_id: S1, rows: [bot({ episode_id: 'ep1\n' })] }],
    ['a 65-character episode_id', { session_id: S1, rows: [bot({ episode_id: `A${'b'.repeat(64)}` })] }],
    ['turn index -1', { session_id: S1, rows: [bot({ transcript_turn_index: -1 })] }],
    ['turn index 100001', { session_id: S1, rows: [bot({ transcript_turn_index: 100_001 })] }],
    ['turn index 2.5', { session_id: S1, rows: [bot({ transcript_turn_index: 2.5 })] }],
    ['turn index as a string', { session_id: S1, rows: [bot({ transcript_turn_index: '31' })] }],
    ['turn index null', { session_id: S1, rows: [bot({ transcript_turn_index: null })] }],
    ['played_ms 3600001', { session_id: S1, rows: [bot({ played_ms: 3_600_001 })] }],
    ['played_ms -1', { session_id: S1, rows: [bot({ played_ms: -1 })] }],
    ['played_ms 0.5', { session_id: S1, rows: [bot({ played_ms: 0.5 })] }],
    ['empty text', { session_id: S1, rows: [bot({ text: '' })] }],
    ['text of 2001 characters', { session_id: S1, rows: [bot({ text: t(2001) })] }],
    ['text of 2001 emoji', { session_id: S1, rows: [bot({ text: '\u{1F642}'.repeat(2001) })] }],
    ['a non-uuid flag_id', { session_id: S1, rows: [bot({ flag_id: 'flag-1' })] }],
    ['interrupted as a string', { session_id: S1, rows: [bot({ interrupted: 'false' })] }],
    ['a spoken_at that is not a time', { session_id: S1, rows: [bot({ spoken_at: 'yesterday' })] }],
    ['a repeated turn index, two speakers', { session_id: S1, rows: [bot({ transcript_turn_index: 9 }), held({ transcript_turn_index: 9 })] }],
    ['a repeated turn index, both bot', { session_id: S1, rows: [bot({ transcript_turn_index: 9 }), bot({ transcript_turn_index: 9, kind: 'face_ack' })] }],
    ['a repeated turn index, both candidate', { session_id: S1, rows: [held({ transcript_turn_index: 9 }), held({ transcript_turn_index: 9 })] }],
    ['a repeated turn index far apart in 20 rows', { session_id: S1, rows: [...Array.from({ length: 19 }, (_v, i) => held({ transcript_turn_index: i })), bot({ transcript_turn_index: 0 })] }],
  ];
  for (const [label, body] of refused) {
    it(`${label}: 400 invalid_request, nothing read or written`, async () => {
      const answer = await post(body);
      expect(answer.status).toBe(400);
      expect(answer.body.error).toBe('invalid_request');
      expect(typeof answer.body.field).toBe('string');
      expect(JSON.stringify(answer.body)).not.toContain('Zebra-unique');
      expect(dbCalls()).toBe(0);
    });
  }

  it('the limits themselves are accepted and pass the table\'s own checks', async () => {
    const rows = [
      bot({ transcript_turn_index: 0, played_ms: 0, episode_id: 'A', interrupted: false }),
      bot({ transcript_turn_index: 100_000, played_ms: 3_600_000, episode_id: `Z${'9._:-'.repeat(12)}abc`, kind: 'step_out', source: 'frozen' }),
      bot({ transcript_turn_index: 5, text: 'x', source: 'fixed', kind: 'video_stopped', spoken_at: null, played_ms: null }),
      held({ transcript_turn_index: 6, flag_id: FLAG_S1, spoken_at: null, played_ms: null, interrupted: true }),
      held({ transcript_turn_index: 7, flag_id: null }),
      ...Array.from({ length: 15 }, (_v, i) => held({ transcript_turn_index: 1000 + i })),
    ];
    expect(rows).toHaveLength(20);
    const answer = await post({ session_id: S1, rows });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ ok: true, inserted: 20 });
  });
});

describe('bot text: accepted up to 2,000 characters, stored cut to 400', () => {
  const stored = () => String(db.utterances[0]!.text);
  const cases: Array<[string, string, string]> = [
    ['1 character', 'k', 'k'],
    ['400 characters', 'b'.repeat(400), 'b'.repeat(400)],
    ['401 characters', `${'c'.repeat(400)}Z`, 'c'.repeat(400)],
    ['2,000 characters', `${'d'.repeat(400)}${'e'.repeat(1600)}`, 'd'.repeat(400)],
    ['an emoji as the 400th character (401 UTF-16 units)', `${'f'.repeat(399)}\u{1F600}`, `${'f'.repeat(399)}\u{1F600}`],
    ['an emoji as the 401st character', `${'g'.repeat(400)}\u{1F600}`, 'g'.repeat(400)],
    ['an emoji straddling the cut', `${'h'.repeat(399)}\u{1F600}tail`, `${'h'.repeat(399)}\u{1F600}`],
    ['2,000 emoji', '\u{1F642}'.repeat(2000), '\u{1F642}'.repeat(400)],
    ['Devanagari', 'नमस्ते '.repeat(100), [...'नमस्ते '.repeat(100)].slice(0, 400).join('')],
  ];
  for (const [label, text, expected] of cases) {
    it(`${label}: 200, stored as expected, never half a pair, answer never echoes it`, async () => {
      const answer = await post({ session_id: S1, rows: [bot({ text })] });
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({ ok: true, inserted: 1 });
      expect(stored()).toBe(expected);
      expect([...stored()].length).toBeLessThanOrEqual(400);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(stored())).toBe(false);
      expect(answer.body).toEqual({ ok: true, inserted: 1 });
    });
  }
});

describe('answers', () => {
  it('the same post twice inserts once; both answer 200', async () => {
    const body = { session_id: S1, rows: [bot(), held()] };
    const first = await post(body);
    const second = await post(body);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.body).toEqual({ ok: true, inserted: 2 });
    expect(second.body).toEqual({ ok: true, inserted: 0 });
    expect(db.utterances).toHaveLength(2);
  });

  it('the same post sent twice at once: both 200, one set of rows', async () => {
    const body = { session_id: S1, rows: [bot(), held()] };
    const answers = await Promise.all([post(body), post(body)]);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(answers.map((a) => a.body.inserted).sort()).toEqual([0, 2]);
    expect(db.utterances).toHaveLength(2);
  });

  it('a retry that overlaps a stored row stores only the new ones, and never changes the stored one', async () => {
    await post({ session_id: S1, rows: [bot()] });
    const again = await post({ session_id: S1, rows: [bot({ text: 'changed', source: 'fixed', played_ms: 1 }), held()] });
    expect(again.body).toEqual({ ok: true, inserted: 1 });
    expect(db.utterances[0]).toMatchObject({ text: LINE, source: 'generated', played_ms: 1800 });
  });

  it('the same index for the other speaker in a LATER post is a separate row (the key includes the speaker)', async () => {
    await post({ session_id: S1, rows: [bot({ transcript_turn_index: 50 })] });
    expect((await post({ session_id: S1, rows: [held({ transcript_turn_index: 50 })] })).body).toEqual({ ok: true, inserted: 1 });
  });

  it('erased (or erase requested): 409 erased, nothing written, no error log', async () => {
    db.erased.add(S1);
    const answer = await post({ session_id: S1, rows: [bot(), held()] });
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ error: 'erased' });
    expect(db.utterances).toHaveLength(0);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('a flag of another session: 400 field flag_id (never 503 or 409), nothing written', async () => {
    const answer = await post({ session_id: S1, rows: [held({ flag_id: FLAG_S2 })] });
    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ error: 'invalid_request', field: 'flag_id' });
    expect(db.utterances).toHaveLength(0);
  });

  it('a flag that does not exist: 400 field flag_id', async () => {
    const answer = await post({ session_id: S1, rows: [bot({ flag_id: FLAG_NONE })] });
    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ error: 'invalid_request', field: 'flag_id' });
  });

  it('a bad flag on one row refuses the whole post (one statement)', async () => {
    const answer = await post({ session_id: S1, rows: [bot({ flag_id: FLAG_S1 }), held({ flag_id: FLAG_S2 })] });
    expect(answer.status).toBe(400);
    expect(db.utterances).toHaveLength(0);
  });

  it('an unknown session, a session with no round, and a round with no attempt row: 404 not_found', async () => {
    for (const session of [S_UNKNOWN, S_NO_ROUND, S_NO_ATTEMPT]) {
      const answer = await post({ session_id: session, rows: [bot()] });
      expect(answer.status).toBe(404);
      expect(answer.body).toEqual({ error: 'not_found' });
    }
    expect(db.utterances).toHaveLength(0);
  });

  const failures: Array<[string, () => void]> = [
    ['the session read errors', () => { db.fail.sessions = true; }],
    ['the insert errors', () => { db.fail.upsertError = { code: '08006', message: 'connection failure' }; }],
    ['the insert hits a timeout', () => { db.fail.upsertError = { code: '57014', message: 'canceling statement due to statement timeout' }; }],
    ['the insert throws', () => { db.fail.upsertThrows = true; }],
  ];
  for (const [label, arrange] of failures) {
    it(`${label}: 503 service_unavailable with one closed log line`, async () => {
      arrange();
      const answer = await post({ session_id: S1, rows: [bot()] });
      expect(answer.status).toBe(503);
      expect(answer.body).toEqual({ error: 'service_unavailable' });
      expect(log.error).toHaveBeenCalledTimes(1);
      const meta = log.error.mock.calls[0]![0] as Record<string, unknown>;
      expect(Object.keys(meta).sort()).toEqual(['error_category', 'error_type']);
      expect(meta.error_category).toBe('r1_integrity_utterances_route_error');
    });
  }

  it('every answer carries Cache-Control: no-store and never the line text', async () => {
    const answers = [
      await post({ session_id: S1, rows: [bot()] }),
      await post({ session_id: S1, rows: [bot({ source: 'x' })] }),
      await post({ session_id: S_UNKNOWN, rows: [bot()] }),
    ];
    db.erased.add(S1);
    answers.push(await post({ session_id: S1, rows: [bot({ transcript_turn_index: 77 })] }));
    db.erased.clear();
    db.fail.upsertError = { code: '08006', message: LINE };
    answers.push(await post({ session_id: S1, rows: [bot({ transcript_turn_index: 78 })] }));
    for (const answer of answers) {
      expect(answer.headers['cache-control']).toBe('no-store');
      expect(answer.text).not.toContain('Zebra-unique');
    }
  });

  it('no log line, on any path, contains the line text or the session id', async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => { lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'info').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { capture(String(chunk)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { capture(String(chunk)); return true; });
    // The router's DEFAULT logger (no `log` injected) on every path.
    const server = express();
    server.use('/v1', express.json(), createR1IntegrityUtterancesRouter({ store: createR1IntegrityUtterancesStore(storeClient()), env, now: () => NOW }));
    const send = (body: unknown) => request(server).post('/v1/utterances').set(BEARER).send(body as object);
    await send({ session_id: S1, rows: [bot()] });
    await send({ session_id: S1, rows: [bot({ source: 'nope' })] });
    db.erased.add(S1);
    await send({ session_id: S1, rows: [bot({ transcript_turn_index: 2 })] });
    db.erased.clear();
    await send({ session_id: S1, rows: [bot({ transcript_turn_index: 3, flag_id: FLAG_S2 })] });
    db.fail.upsertError = { code: '08006', message: `boom ${LINE} ${S1}` };
    await send({ session_id: S1, rows: [bot({ transcript_turn_index: 4 })] });
    db.fail.upsertError = undefined;
    db.fail.upsertThrows = true;
    await send({ session_id: S1, rows: [bot({ transcript_turn_index: 5 })] });
    env = { R1_MEET_INTEGRITY: 'garbage' };
    await send({ session_id: S1, rows: [bot({ transcript_turn_index: 6 })] });
    vi.restoreAllMocks();
    const all = lines.join('\n');
    expect(all).not.toContain('Zebra-unique');
    expect(all).not.toContain(S1);
  });
});

describe('the store', () => {
  const store = () => createR1IntegrityUtterancesStore(storeClient());
  const row = (o: Partial<Row> = {}) => ({
    episodeId: 'e1', flagId: null, speaker: 'bot' as const, kind: 'face_first' as const, transcriptTurnIndex: 3,
    text: 'hello', source: 'generated' as const, spokenAt: null, playedMs: null, interrupted: false, ...o,
  });

  it('reads the round from the session row, then inserts ignoring duplicates on the unique key; never update or delete', async () => {
    const answer = await store().record(S2, [row(), { episodeId: 'e1', flagId: null, speaker: 'candidate', kind: 'candidate_held', transcriptTurnIndex: 4, spokenAt: null, playedMs: null, interrupted: false }]);
    expect(answer).toEqual({ status: 'inserted', inserted: 2 });
    expect(db.utterances.map((u) => u.round_id)).toEqual([R2, R2]);
    const methods = db.calls.map((c) => `${c.table}.${c.method}`);
    expect(methods.filter((m) => /\.(update|delete|insert)$/.test(m))).toEqual([]);
    const session = db.calls.filter((c) => c.table === 'call_sessions');
    expect(session.find((c) => c.method === 'eq')!.args).toEqual(['id', S2]);
    const upserts = db.calls.filter((c) => c.method === 'upsert');
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.args[1]).toEqual({ onConflict: 'session_id,speaker,transcript_turn_index', ignoreDuplicates: true });
    // Every row names every 0219 column (a multi-row insert must not leave one out), and only those: rows
    // without a note id or subject never name 0221's columns (M2); the round is the session's.
    for (const sent of upserts[0]!.args[0] as Row[]) {
      expect(Object.keys(sent).sort()).toEqual([...COLUMNS_0219].sort());
      expect(sent.round_id).toBe(R2);
      expect(sent.session_id).toBe(S2);
    }
    const sentCandidate = (upserts[0]!.args[0] as Row[])[1]!;
    expect(sentCandidate).toMatchObject({ text: null, source: null });
  });

  it('the same rows twice: the second call inserts 0 and is not an error', async () => {
    await store().record(S1, [row()]);
    expect(await store().record(S1, [row({ text: 'other' })])).toEqual({ status: 'inserted', inserted: 0 });
    expect(db.utterances).toHaveLength(1);
    expect(db.utterances[0]!.text).toBe('hello');
  });

  it('closed answers: not_found, erased, flag_mismatch; a database error throws a closed store error', async () => {
    expect(await store().record(S_UNKNOWN, [row()])).toEqual({ status: 'not_found' });
    expect(await store().record(S_NO_ROUND, [row()])).toEqual({ status: 'not_found' });
    db.erased.add(S1);
    expect(await store().record(S1, [row()])).toEqual({ status: 'erased' });
    db.erased.clear();
    expect(await store().record(S1, [row({ flagId: FLAG_S2 })])).toEqual({ status: 'flag_mismatch' });
    expect(await store().record(S1, [row({ flagId: FLAG_NONE })])).toEqual({ status: 'flag_mismatch' });
    db.fail.upsertError = { code: '08006', message: `secret ${LINE}` };
    const error = await store().record(S1, [row()]).catch((e: unknown) => e) as Error & { code?: string };
    expect(error).toBeInstanceOf(Error);
    expect(String(error.message)).not.toContain('Zebra-unique');
    expect(String(error.code ?? error.message)).toMatch(/^r1_integrity_[a-z_]+$/);
  });

  it('no rows: no insert issued', async () => {
    expect(await store().record(S1, [])).toEqual({ status: 'inserted', inserted: 0 });
    expect(db.calls.some((c) => c.method === 'upsert')).toBe(false);
  });
});

describe('the production mount in app.ts', { timeout: 120_000 }, () => {
  const PATH = '/api/internal/r1/integrity-utterances/v1/utterances';
  async function realApp() {
    shared.from = (table: string) => db.from(table);
    const { createApp } = await import('../app.js');
    return createApp({ nodeEnv: 'test', webOrigin: 'http://localhost:5173', auditSinkOverride: async () => {} } as never);
  }
  // The real mount reads the real clock, and the route accepts spoken_at only within the last 7 days: a fixed
  // date in these rows turned every 200 here into a 400 one week after it was written.
  const liveBot = (o: Row = {}): Row => bot({ spoken_at: new Date(Date.now() - 60_000).toISOString(), ...o });

  it('switch off: 404 with a valid bearer and body, nothing read', async () => {
    vi.stubEnv('R1_MEET_INTEGRITY', 'off');
    const answer = await request(await realApp()).post(PATH).set(BEARER).send({ session_id: S1, rows: [liveBot()] });
    expect(answer.status).toBe(404);
    expect(dbCalls()).toBe(0);
  });

  it('switch on: the default router stores with the session\'s round; no recruiter login needed', async () => {
    vi.stubEnv('R1_MEET_INTEGRITY', 'on');
    const answer = await request(await realApp()).post(PATH).set(BEARER).send({ session_id: S1, rows: [liveBot(), held()] });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ ok: true, inserted: 2 });
    expect(db.utterances.map((u) => u.round_id)).toEqual([R1, R1]);
  });

  it('switch on: a missing bearer is 401 at the real mount', async () => {
    vi.stubEnv('R1_MEET_INTEGRITY', 'on');
    expect((await request(await realApp()).post(PATH).send({ session_id: S1, rows: [liveBot()] })).status).toBe(401);
  });

  it('a full post of 20 rows of 2,000 ASCII characters fits the 64 kB body limit', async () => {
    vi.stubEnv('R1_MEET_INTEGRITY', 'on');
    const rows = Array.from({ length: 20 }, (_v, i) => liveBot({ transcript_turn_index: 400 + i, text: 'w'.repeat(2000) }));
    const answer = await request(await realApp()).post(PATH).set(BEARER).send({ session_id: S1, rows });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ ok: true, inserted: 20 });
  });

  it('the old integrity prefix does not reach this route', async () => {
    vi.stubEnv('R1_MEET_INTEGRITY', 'on');
    const answer = await request(await realApp()).post('/api/internal/r1/integrity/v1/utterances').set(BEARER).send({ session_id: S1, rows: [liveBot()] });
    expect(answer.status).toBe(404);
    expect(db.utterances).toHaveLength(0);
  });
});

describe('import rules: scoring isolation and no cycle', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = path.resolve(here, '..');
  const importsOf = (file: string): string[] => [...readFileSync(file, 'utf8')
    .matchAll(/(?:import|export)\s[^'";]*?from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)]
    .map((m) => m[1] ?? m[2] ?? '');
  function closure(entry: string): Set<string> {
    const seen = new Set<string>();
    const stack = [entry];
    while (stack.length) {
      const file = stack.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const spec of importsOf(file)) {
        if (!spec.startsWith('.')) continue;
        const resolved = path.resolve(path.dirname(file), spec).replace(/\.js$/, '.ts');
        if (existsSync(resolved)) stack.push(resolved);
      }
    }
    return new Set([...seen].map((f) => path.relative(src, f).replace(/\\/g, '/')));
  }

  it('the assessment imports from integrity/ only scoring-exclusion.js (directly), and transitively nothing else of integrity but its frozen lines', () => {
    const direct = importsOf(path.join(src, 'services/r1-assessment.ts')).filter((s) => s.includes('/integrity/'));
    expect(direct).toEqual(['../lib/r1/meet/integrity/scoring-exclusion.js']);
    const reach = [...closure(path.join(src, 'services/r1-assessment.ts'))].filter((f) => f.includes('/integrity/')).sort();
    expect(reach).toEqual(['lib/r1/meet/integrity/lines.ts', 'lib/r1/meet/integrity/scoring-exclusion.ts']);
  });

  it('the assessment never reaches the new route or the store (no cycle)', () => {
    const reach = closure(path.join(src, 'services/r1-assessment.ts'));
    expect(reach.has('routes/r1-integrity-utterances.ts')).toBe(false);
    expect(reach.has('lib/r1/meet/integrity/utterances-store.ts')).toBe(false);
  });

  it('the route and the store import nothing of the assessment, scorer, verdict or handler directly', () => {
    for (const file of ['routes/r1-integrity-utterances.ts', 'lib/r1/meet/integrity/utterances-store.ts']) {
      for (const spec of importsOf(path.join(src, file))) {
        expect(spec, `${file} imports ${spec}`).not.toMatch(/services\/|r1-assessment|assessment-handler|verdict|scorer|staged-score|rubric/);
      }
    }
  });

  it('the store is a leaf: only the supabase type and the closed error codes', () => {
    expect(importsOf(path.join(src, 'lib/r1/meet/integrity/utterances-store.ts')).sort()).toEqual(['../../../supabase.js', './store.js']);
  });

  it('scoring-exclusion stays pure (only the frozen lines)', () => {
    expect(importsOf(path.join(src, 'lib/r1/meet/integrity/scoring-exclusion.ts'))).toEqual(['./lines.js']);
  });
});
