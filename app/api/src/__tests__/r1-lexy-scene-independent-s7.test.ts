/**
 * The vision bundle ("she sees"), API half, tested independently of its builder (second file):
 *
 *  1. S7: the utterances route's new kinds and fields, with 0221's pairing rules (a bad row is a 400,
 *     never a database error), run against a fake table that applies 0221's checks.
 *  2. The M2 rollout rule: 12 columns when no row carries note_id or subject, 14 on every row of a
 *     batch that mixes them; before 0221 is applied, rows without them still insert.
 *  3. Scoring: new bot rows leave her turn out and change nothing else (held-turn cap, distinct count).
 *  4. Migration 0221 over its text: re-run guards, grants, the erase (0219's body plus one delete,
 *     first), the S7 pairings, no SET beyond the patterns 0219, 0173 and 0174 use.
 *  5. Wiring: the five routes exist on the router and in the OpenAPI document; no phone module reaches
 *     a changed file; the pure scene module loads alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The shared database client must never be used by these routes; any use throws.
vi.mock('../lib/supabase.js', () => ({
  supabase: new Proxy({}, { get(_t, prop) { if (prop === 'then') return undefined; throw new Error(`shared client used: ${String(prop)}`); } }),
  RESUME_BUCKET: 'resumes_v2',
}));

import { createR1IntegrityUtterancesRouter } from '../routes/r1-integrity-utterances.js';
import { createR1IntegrityUtterancesStore } from '../lib/r1/meet/integrity/utterances-store.js';
import {
  R1_INTEGRITY_UTTERANCE_COLUMNS,
  r1IntegrityDistinctUtterances,
  r1IntegrityTurnsToScore,
} from '../lib/r1/meet/integrity/scoring-exclusion.js';
import { createR1IntegrityInternalRouter } from '../routes/r1-integrity.js';

const SECRET = 'w'.repeat(48);
const BEARER = { Authorization: `Bearer ${SECRET}` };
const NOW = Date.parse('2026-12-18T10:00:00.000Z');
const S1 = '42000000-0000-4000-8000-000000000001';
const R1 = '52000000-0000-4000-8000-000000000001';
const LINE = 'Quokka-unique line: that blue shirt looks sharp on camera';

type Row = Record<string, unknown>;
const KINDS_0219 = ['face_first', 'face_repeat', 'face_past', 'face_answer', 'face_ack', 'video_stopped', 'second_person_ask', 'step_out', 'candidate_held'];
const KINDS_0221 = [...KINDS_0219, 'scene_answer', 'compliment'];
const BOT_KINDS = KINDS_0221.filter((k) => k !== 'candidate_held');
const COLUMNS_0219 = ['session_id', 'round_id', 'episode_id', 'flag_id', 'kind', 'speaker', 'transcript_turn_index', 'text', 'source', 'spoken_at', 'played_ms', 'interrupted'];
const COLUMNS_0221 = [...COLUMNS_0219, 'note_id', 'subject'];
/** S7, typed in from sees-order.md. */
const NOTE_KINDS = ['scene_answer', 'compliment', 'second_person_ask', 'step_out'];
const SUBJECT_KINDS = ['scene_answer', 'compliment'];
const SUBJECTS = ['glasses', 'top', 'background', 'lighting', 'smile', 'hair', 'facial_hair', 'accessories', 'overall_look'];
const s7Allows = (kind: string, noteId: boolean, subject: boolean) =>
  (kind !== 'candidate_held' || (!noteId && !subject))
  && (!noteId || NOTE_KINDS.includes(kind))
  && (!subject || SUBJECT_KINDS.includes(kind))
  && (kind !== 'compliment' || (noteId && subject));

// ── a fake r1_integrity_utterances, before or after 0221 ─────────────────────────────────────────

interface Db {
  applied0221: boolean;
  utterances: Row[];
  upserts: Row[][];
  from(table: string): unknown;
}

function fakeDb(): Db {
  const db: Db = { applied0221: true, utterances: [], upserts: [], from: () => undefined };
  db.from = (table: string) => {
    const filters: Array<[string, unknown]> = [];
    let upsert: Row[] | null = null;
    const answer = () => {
      if (!upsert) {
        if (table !== 'call_sessions') return { data: null, error: { code: '42501', message: 'unexpected read' } };
        const rows = [{ id: S1, interview_round_id: R1 }];
        return { data: rows.filter((r) => filters.every(([k, v]) => (r as Row)[k] === v)), error: null };
      }
      const columns = db.applied0221 ? COLUMNS_0221 : COLUMNS_0219;
      const kinds = db.applied0221 ? KINDS_0221 : KINDS_0219;
      for (const row of upsert) {
        for (const key of Object.keys(row)) {
          // PostgREST refuses a column it does not know, for the whole statement.
          if (!columns.includes(key)) return { data: null, error: { code: 'PGRST204', message: `Could not find the '${key}' column of 'r1_integrity_utterances' in the schema cache` } };
        }
        if (!kinds.includes(String(row.kind))) return { data: null, error: { code: '23514', message: 'new row violates check constraint' } };
        if (db.applied0221) {
          const kind = String(row.kind);
          const noteOk = row.note_id == null || (/^[0-9]{1,6}-[0-9]{1,6}$/.test(String(row.note_id)) && NOTE_KINDS.includes(kind));
          const subjectOk = row.subject == null || (SUBJECTS.includes(String(row.subject)) && SUBJECT_KINDS.includes(kind));
          const complimentOk = kind !== 'compliment' || (row.note_id != null && row.subject != null);
          if (!noteOk || !subjectOk || !complimentOk) return { data: null, error: { code: '23514', message: 'new row violates check constraint' } };
        }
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
let env: NodeJS.ProcessEnv;
let log: { error: ReturnType<typeof vi.fn> };

function app() {
  const server = express();
  server.use('/v1', express.json({ limit: '64kb' }), createR1IntegrityUtterancesRouter({
    store: createR1IntegrityUtterancesStore({ from: (t: string) => db.from(t) } as never), env, now: () => NOW, log: log as never,
  }));
  return server;
}
let turn = 0;
const bot = (o: Row = {}): Row => ({
  episode_id: 'scene.1', kind: 'face_repeat', speaker: 'bot', transcript_turn_index: (turn += 2), text: LINE, source: 'generated',
  spoken_at: '2026-12-18T09:59:00.000Z', played_ms: 900, interrupted: false, ...o,
});
const held = (o: Row = {}): Row => ({ episode_id: 'scene.1', kind: 'candidate_held', speaker: 'candidate', transcript_turn_index: (turn += 2) + 1, ...o });
const post = (rows: Row[]) => request(app()).post('/v1/utterances').set(BEARER).send({ session_id: S1, rows });

beforeEach(() => {
  db = fakeDb();
  env = { R1_MEET_INTEGRITY: 'on' };
  log = { error: vi.fn() };
  turn = 0;
  vi.stubEnv('WORKER_CONTEXT_SECRET', SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

// ── 1. S7 ────────────────────────────────────────────────────────────────────────────────────────

describe('1. S7: the new kinds and fields, with 0221\'s pairing', () => {
  for (const kind of KINDS_0221) {
    for (const noteId of [false, true]) {
      for (const subject of [false, true]) {
        const allowed = s7Allows(kind, noteId, subject);
        it(`${kind} ${noteId ? 'with' : 'without'} note_id, ${subject ? 'with' : 'without'} subject: ${allowed ? '200' : '400'}`, async () => {
          const extra: Row = { ...(noteId ? { note_id: '3-17' } : {}), ...(subject ? { subject: 'glasses' } : {}) };
          const row = kind === 'candidate_held' ? held(extra) : bot({ kind, ...extra });
          const res = await post([row]);
          if (allowed) {
            expect(res.status).toBe(200);
            expect(res.body).toEqual({ ok: true, inserted: 1 });
            expect(db.utterances[0]!.note_id ?? null).toBe(noteId ? '3-17' : null);
            expect(db.utterances[0]!.subject ?? null).toBe(subject ? 'glasses' : null);
          } else {
            // refused before the database: never a 503
            expect(res.status).toBe(400);
            expect(res.body.error).toBe('invalid_request');
            expect(db.upserts).toEqual([]);
          }
        });
      }
    }
  }

  it('every subject is accepted on scene_answer and compliment; anything else is 400', async () => {
    for (const subject of SUBJECTS) {
      for (const kind of SUBJECT_KINDS) expect((await post([bot({ kind, note_id: '1-1', subject })])).status, `${kind} ${subject}`).toBe(200);
    }
    for (const subject of ['Glasses', 'shirt', 'skin', 'age', '', ' top', null, 3, ['top']]) {
      const res = await post([bot({ kind: 'scene_answer', subject })]);
      expect(res.status, JSON.stringify(subject)).toBe(400);
    }
  });

  it('note_id must be <n>-<n> (1 to 6 digits each): traversal, text, numbers and nulls are 400', async () => {
    for (const noteId of ['1-1', '999999-999999', '0-0']) expect((await post([bot({ kind: 'step_out', note_id: noteId })])).status, noteId).toBe(200);
    for (const noteId of ['../1-1', '1-1/..', '1234567-1', '1-', '-1', '1_1', 'a-b', '1-1\n', '', 11, null, ['1-1']]) {
      expect((await post([bot({ kind: 'step_out', note_id: noteId })])).status, JSON.stringify(noteId)).toBe(400);
    }
    expect(db.upserts).toHaveLength(3);
  });

  it('one bad row refuses the whole post (nothing is stored), as before', async () => {
    const res = await post([bot(), held(), bot({ kind: 'compliment', note_id: '1-1' })]);
    expect(res.status).toBe(400);
    expect(db.upserts).toEqual([]);
  });

  it('her compliment text is stored as she said it (transcripts keep her sentences), only in the row\'s text', async () => {
    expect((await post([bot({ kind: 'compliment', note_id: '2-5', subject: 'top' })])).status).toBe(200);
    expect(db.utterances[0]!.text).toBe(LINE);
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('Quokka');
  });

  it('the scene kinds are accepted whatever R1_LEXY_VISION says (the route reads only R1_MEET_INTEGRITY)', async () => {
    for (const vision of [undefined, 'off', 'garbage', 'on']) {
      env = { R1_MEET_INTEGRITY: 'on', ...(vision === undefined ? {} : { R1_LEXY_VISION: vision }) };
      expect((await post([bot({ kind: 'scene_answer', note_id: '1-2', subject: 'hair' })])).status, String(vision)).toBe(200);
    }
  });
});

// ── 2. M2: the columns ───────────────────────────────────────────────────────────────────────────

describe('2. the M2 rollout rule', () => {
  it('rows without note_id or subject send exactly 0219\'s 12 columns, whatever the vision switches say', async () => {
    for (const values of [{}, { R1_LEXY_VISION: 'on', R1_LEXY_SECOND_PERSON: 'on', R1_LEXY_COMPLIMENTS: 'on' }, { R1_LEXY_VISION: 'garbage' }]) {
      env = { R1_MEET_INTEGRITY: 'on', ...values };
      db.upserts = [];
      const rows = [...BOT_KINDS.filter((k) => k !== 'compliment').map((kind) => bot({ kind })), held()];
      expect((await post(rows)).status).toBe(200);
      for (const row of db.upserts[0]!) expect(Object.keys(row).sort()).toEqual([...COLUMNS_0219].sort());
    }
  });

  it('a batch with ONE scene row sends both new keys on EVERY row (null where absent): one column set', async () => {
    const rows = [bot({ kind: 'face_first' }), held(), bot({ kind: 'step_out', note_id: '4-2' }), bot({ kind: 'face_ack' })];
    expect((await post(rows)).status).toBe(200);
    const sent = db.upserts[0]!;
    for (const row of sent) expect(Object.keys(row).sort()).toEqual([...COLUMNS_0221].sort());
    expect(sent.map((r) => [r.kind, r.note_id, r.subject])).toEqual([
      ['face_first', null, null], ['candidate_held', null, null], ['step_out', '4-2', null], ['face_ack', null, null],
    ]);
    // a subject alone (scene_answer without a note id) also switches the batch to 14
    db.upserts = [];
    expect((await post([bot({ kind: 'scene_answer', subject: 'smile' }), held()])).status).toBe(200);
    for (const row of db.upserts[0]!) expect(Object.keys(row)).toHaveLength(14);
  });

  it('before 0221 is applied: every 0219 row still inserts (12 columns)', async () => {
    db.applied0221 = false;
    const rows = [...BOT_KINDS.filter((k) => KINDS_0219.includes(k)).map((kind) => bot({ kind })), held()];
    const res = await post(rows);
    expect(res.status).toBe(200);
    expect(res.body.inserted).toBe(rows.length);
  });

  // Updated by the builder for the D1 fix (the pre-0221 fallback): this test first pinned a 503 for the
  // whole post. Now the rows of 0219's kinds are retried once with 0219's twelve columns, the scene
  // kinds are dropped, and one closed alert carries the dropped count only; never a 5xx, never text.
  it('before 0221: a scene row (alone or in a mixed batch) falls back once to 0219\'s rows, 200, one closed alert, and holds no text', async () => {
    db.applied0221 = false;
    for (const [rows, inserted, dropped] of [
      [[bot({ kind: 'scene_answer', note_id: '1-1', subject: 'top' })], 0, 1],
      [[bot({ kind: 'step_out', note_id: '1-3' })], 1, 0],
      [[held(), bot({ kind: 'second_person_ask', note_id: '1-4' })], 2, 0],
    ] as Array<[Row[], number, number]>) {
      log.error.mockClear();
      const res = await post(rows);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, inserted });
      expect(log.error.mock.calls.map((c) => c[0])).toEqual([{ error_category: 'r1_integrity_scene_rows_dropped', count: dropped }]);
    }
    expect(db.utterances.map((r) => r.kind)).toEqual(['step_out', 'candidate_held', 'second_person_ask']);
    for (const stored of db.utterances) expect(Object.keys(stored).filter((k) => k !== 'id').sort()).toEqual([...COLUMNS_0219].sort());
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(LINE);
  });
});

// ── 3. scoring ───────────────────────────────────────────────────────────────────────────────────

describe('3. scoring reads only speaker and turn index; scene rows leave her turn out and nothing else', () => {
  const transcript = [
    { turn_index: 0, speaker: 'bot', text: 'Shall we start the mock call?', phase: 'roleplay' },
    { turn_index: 1, speaker: 'candidate', text: 'Sure.', phase: 'roleplay' },
    { turn_index: 2, speaker: 'bot', text: 'I can see a plain wall behind you.', phase: 'roleplay' },
    { turn_index: 3, speaker: 'candidate', text: 'Yes, my office.', phase: 'roleplay' },
    { turn_index: 4, speaker: 'bot', text: 'Nice glasses, by the way.', phase: 'roleplay' },
    { turn_index: 5, speaker: 'candidate', text: 'Thanks! The fee is how much?', phase: 'roleplay' },
    { turn_index: 6, speaker: 'bot', text: 'Is there someone with you?', phase: 'roleplay' },
    { turn_index: 7, speaker: 'candidate', text: 'No, just me.', phase: 'roleplay' },
  ];
  const sceneRows = [
    { speaker: 'bot', transcript_turn_index: 2, kind: 'scene_answer', note_id: '1-2', subject: null },
    { speaker: 'bot', transcript_turn_index: 4, kind: 'compliment', note_id: '1-3', subject: 'glasses' },
    { speaker: 'bot', transcript_turn_index: 6, kind: 'second_person_ask', note_id: '1-4', subject: null },
  ];

  // A0 P5 (0224): the read also takes `episode_id`, to cap identity-held rows apart from face-held ones.
  it('the scorer still reads only speaker, transcript_turn_index and episode_id (never the text)', () => {
    expect(R1_INTEGRITY_UTTERANCE_COLUMNS).toBe('speaker,transcript_turn_index,episode_id');
  });

  it('her scene, compliment and second-person turns are left out; every candidate turn stays; the held audit is untouched', () => {
    const { rows, audit } = r1IntegrityTurnsToScore(transcript, [], sceneRows);
    expect(rows.map((r) => r.turn_index)).toEqual([0, 1, 3, 5, 7]);
    expect(audit).toEqual({ heldApplied: true, heldTurns: 0, candidateTurns: 4, unknownIndex: 0, speakerMismatch: 0, heldAppliedFace: true, heldAppliedIdentity: true, heldTurnsIdentity: 0 });
  });

  it('scene rows never count towards the held-turn cap; held rows past half still make the exclusion implausible', () => {
    const heldTwo = [{ speaker: 'candidate', transcript_turn_index: 1 }, { speaker: 'candidate', transcript_turn_index: 3 }];
    const ok = r1IntegrityTurnsToScore(transcript, [], [...sceneRows, ...heldTwo]);
    expect(ok.audit.heldApplied).toBe(true);
    expect(ok.rows.map((r) => r.turn_index)).toEqual([0, 5, 7]);
    const heldThree = [...heldTwo, { speaker: 'candidate', transcript_turn_index: 5 }];
    const over = r1IntegrityTurnsToScore(transcript, [], [...sceneRows, ...heldThree]);
    expect(over.audit).toMatchObject({ heldApplied: false, heldTurns: 3, candidateTurns: 4 });
    // scene rows are still applied when the held exclusion is not
    expect(over.rows.map((r) => r.turn_index)).toEqual([0, 1, 3, 5, 7]);
  });

  it('the distinct count is per (speaker, turn): a scene row and a face row on one turn count once', () => {
    expect(r1IntegrityDistinctUtterances([...sceneRows, { speaker: 'bot', transcript_turn_index: 2, kind: 'face_answer' }])).toBe(3);
  });

  it('a scene row naming a turn that is not hers is ignored and counted, never an error', () => {
    const { rows, audit } = r1IntegrityTurnsToScore(transcript, [], [{ speaker: 'bot', transcript_turn_index: 5 }, { speaker: 'bot', transcript_turn_index: 99 }]);
    expect(rows).toHaveLength(8);
    expect(audit).toMatchObject({ unknownIndex: 1, speakerMismatch: 1 });
  });
});

// ── 4. migration 0221 over its text ──────────────────────────────────────────────────────────────

describe('4. migration 0221', () => {
  const dir = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
  const read = (name: string) => readFileSync(path.join(dir, name), 'utf8');
  const sql = read('0221_r1_lexy_scene_notes.sql');
  const code = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  const body = (text: string, fn: string) => {
    const start = text.indexOf(`create or replace function screening_v2.${fn}()`);
    expect(start, fn).toBeGreaterThanOrEqual(0);
    const open = text.indexOf('$$', start);
    const close = text.indexOf('$$', open + 2);
    return { header: text.slice(start, open), body: text.slice(open + 2, close) };
  };

  it('Unix line endings, no BOM, one file with this number', () => {
    expect(sql.includes('\r')).toBe(false);
    expect(sql.charCodeAt(0)).not.toBe(0xfeff);
    expect(readdirSync(dir).filter((n) => n.startsWith('0221_'))).toEqual(['0221_r1_lexy_scene_notes.sql']);
  });

  it('the erase is 0219\'s newest body with exactly one more delete, first, and the same header', () => {
    const newest = readdirSync(dir).filter((n) => n < '0221' && n.endsWith('.sql') && read(n).includes('function screening_v2.erase_r1_integrity_rows()')).sort().at(-1)!;
    expect(newest).toBe('0219_r1_integrity_utterances.sql');
    const before = body(read(newest), 'erase_r1_integrity_rows');
    const after = body(sql, 'erase_r1_integrity_rows');
    expect(after.header).toBe(before.header);
    const added = '    delete from screening_v2.r1_integrity_scene_notes where session_id = new.session_id;\n';
    const at = before.body.indexOf('    delete from');
    expect(after.body).toBe(before.body.slice(0, at) + added + before.body.slice(at));
  });

  it('only the SET patterns of 0173, 0174 and 0219: search_path on the definer functions and a local lock_timeout', () => {
    const sets = [...code.matchAll(/^\s*set\s+([a-z_ ]+?)\s*(=|to)\s*(.+)$/gim)].map((m) => `${m[1]!.trim()} = ${m[3]!.trim()}`);
    expect(sets).toEqual([
      "local lock_timeout = '10s';",
      'search_path = pg_catalog, screening_v2',
      'search_path = pg_catalog, screening_v2',
    ]);
    for (const old of ['0173_r1_integrity_data.sql', '0174_r1_integrity_jobs.sql', '0219_r1_integrity_utterances.sql']) {
      expect(read(old)).toContain("set local lock_timeout = '10s';");
      expect(read(old)).toContain('set search_path = pg_catalog, screening_v2');
    }
    expect(code).not.toMatch(/session_replication_role|set\s+role|owner\s+to|alter\s+default\s+privileges|create\s+extension|security\s+invoker|\bsuperuser\b|bypassrls|disable\s+trigger/i);
    // every definer function pins its search_path
    expect((code.match(/security definer/g) ?? []).length).toBe((code.match(/set search_path = pg_catalog, screening_v2/g) ?? []).length);
  });

  it('re-runnable: if not exists, create or replace, drop-if-exists before each trigger, every constraint add guarded', () => {
    expect(code).toMatch(/create table if not exists screening_v2\.r1_integrity_scene_notes/);
    expect(code).not.toMatch(/create table screening_v2/);
    expect(code).not.toMatch(/create function/);
    for (const trigger of [...code.matchAll(/create trigger (\w+)/g)].map((m) => m[1]!)) {
      expect(code.indexOf(`drop trigger if exists ${trigger} `), trigger).toBeGreaterThanOrEqual(0);
      expect(code.indexOf(`drop trigger if exists ${trigger} `)).toBeLessThan(code.indexOf(`create trigger ${trigger}`));
    }
    const adds = [...code.matchAll(/add constraint (\w+)/g)].map((m) => m[1]!);
    expect(adds.sort()).toEqual(['chk_r1_integrity_utterances_compliment', 'chk_r1_integrity_utterances_kind', 'chk_r1_integrity_utterances_note_id', 'chk_r1_integrity_utterances_subject']);
    for (const name of adds) expect(code, name).toContain(`and conname = '${name}'`);
    for (const column of ['note_id', 'subject']) expect(code).toContain(`add column if not exists ${column} text;`);
    expect(code).not.toMatch(/add column (?!if not exists)/);
    expect(code).not.toMatch(/add column if not exists \w+ text not null/);
    expect(code).not.toMatch(/\bdrop table\b|\bdrop column\b|\btruncate\b|\bupdate screening_v2\.|\bdelete from screening_v2\.(?!r1_integrity_)/);
  });

  it('the utterance checks accept exactly the S7 pairings (kinds, note kinds, subject kinds, subjects, compliment)', () => {
    const kinds = /chk_r1_integrity_utterances_kind check \(kind in \(([^)]*)\)\)/.exec(code.replace(/\s+/g, ' '))![1]!;
    expect(kinds.split(',').map((k) => k.trim().replace(/'/g, ''))).toEqual(KINDS_0221);
    const flat = code.replace(/\s+/g, ' ');
    expect(flat).toContain(`note_id is null or (note_id ~ '^[0-9]{1,6}-[0-9]{1,6}$' and kind in (${NOTE_KINDS.map((k) => `'${k}'`).join(', ')})))`);
    expect(flat).toContain(`subject is null or (subject in (${SUBJECTS.map((k) => `'${k}'`).join(', ')}) and kind in (${SUBJECT_KINDS.map((k) => `'${k}'`).join(', ')})))`);
    expect(flat).toContain("kind <> 'compliment' or (note_id is not null and subject is not null))");
    // the kind swap runs only while 0219's own auto-named check is the one in place
    expect(flat).toContain('drop constraint if exists r1_integrity_utterances_kind_check');
  });

  it('the scene table: the S6 bounds, the attempt key with cascade, one note per session, append-only, the erased guard', () => {
    const flat = code.replace(/\s+/g, ' ');
    for (const piece of [
      "note_id text not null check (note_id ~ '^[0-9]{1,6}-[0-9]{1,6}$')",
      "reason text not null check (reason in ('first', 'periodic', 'change', 'look', 'second_person'))",
      "note jsonb not null check (jsonb_typeof(note) = 'object' and pg_column_size(note) <= 2048)",
      'frame_bytes integer not null check (frame_bytes between 1 and 307200)',
      'model text not null check (char_length(model) between 1 and 64)',
      'latency_ms integer not null check (latency_ms between 0 and 60000)',
      'tokens_in integer not null check (tokens_in between 0 and 100000)',
      'tokens_out integer not null check (tokens_out between 0 and 10000)',
      'foreign key (session_id, round_id) references screening_v2.interview_round_attempts (session_id, round_id) on delete cascade',
      'constraint uq_r1_integrity_scene_notes_note unique (session_id, note_id)',
      'before update on screening_v2.r1_integrity_scene_notes for each row execute function screening_v2.r1_integrity_append_only()',
      'before insert on screening_v2.r1_integrity_scene_notes for each row execute function screening_v2.r1_integrity_scene_note_guard_insert()',
      "raise exception 'r1_integrity_erased' using errcode = 'P0001'",
      'for share',
    ]) expect(flat, piece).toContain(piece);
    // no free-text column: every text column is bounded or patterned
    expect(flat).not.toMatch(/\b(name|email|description|text_value|caption|url)\b\s+text/);
  });

  it('privileges: RLS on, nothing for public/anon/authenticated, service_role may only select and insert, functions revoked', () => {
    const flat = code.replace(/\s+/g, ' ');
    expect(flat).toContain('alter table screening_v2.r1_integrity_scene_notes enable row level security;');
    expect(flat).toContain('revoke all on screening_v2.r1_integrity_scene_notes from public, anon, authenticated, service_role;');
    const grants = [...flat.matchAll(/grant ([a-z, ]+) on ([\w.]+(?:\(\))?) to ([\w, ]+);/g)].map((m) => `${m[1]} on ${m[2]} to ${m[3]}`);
    expect(grants).toEqual(['select, insert on screening_v2.r1_integrity_scene_notes to service_role']);
    expect(flat).toContain('revoke all on function screening_v2.r1_integrity_scene_note_guard_insert() from public, anon, authenticated, service_role;');
    expect(flat).toContain('revoke all on function screening_v2.erase_r1_integrity_rows() from public, anon, authenticated, service_role;');
    expect(flat).not.toMatch(/create policy/);
    expect(code.trim().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('0221 touches no phone table, transcript_turns, or an older table beyond r1_integrity_utterances', () => {
    const altered = [...code.matchAll(/alter table (?:if exists )?([\w.]+)/g)].map((m) => m[1]!);
    expect([...new Set(altered)].sort()).toEqual(['screening_v2.r1_integrity_scene_notes', 'screening_v2.r1_integrity_utterances']);
    expect(code).not.toMatch(/phone|transcript_turns|call_sessions/);
  });
});

// ── 5. wiring ────────────────────────────────────────────────────────────────────────────────────

describe('5. wiring', () => {
  const SRC = fileURLToPath(new URL('../', import.meta.url));
  const SCENE = ['/scene/note', '/scene/look', '/scene/keep', '/scene/still-url', '/scene/still-done'];

  it('the internal router has exactly the five scene routes, POST only, after /presence and before /live', () => {
    const router = createR1IntegrityInternalRouter({ env: {}, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never }) as unknown as {
      stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
    };
    const routes = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route!.methods).join(',')} ${l.route!.path}`);
    expect(routes.filter((r) => r.includes('/scene/'))).toEqual(SCENE.map((p) => `post ${p}`));
    const at = (p: string) => routes.findIndex((r) => r.endsWith(` ${p}`));
    expect(at('/presence/still-done')).toBeLessThan(at('/scene/note'));
    expect(at('/scene/still-done')).toBeLessThan(at('/live'));
  });

  it('the OpenAPI document lists the five, each with one POST, under the integrity prefix', () => {
    const yaml = readFileSync(fileURLToPath(new URL('../../openapi/openapi.yaml', import.meta.url)), 'utf8');
    for (const p of SCENE) {
      const at = yaml.indexOf(`  /api/internal/r1/integrity/v1${p}:\n`);
      expect(at, p).toBeGreaterThan(0);
      expect(yaml.slice(at).split('\n')[1]).toBe('    post:');
    }
    expect((yaml.match(/^  \/api\/internal\/r1\/integrity\/v1\/scene\//gm) ?? []).length).toBe(5);
  });

  it('the pure scene module loads alone and imports nothing but zod', () => {
    const text = readFileSync(path.join(SRC, 'lib/r1/meet/integrity/scene.ts'), 'utf8');
    const specs = [...text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(specs.filter((s) => s !== 'zod')).toEqual([]);
    expect(text).not.toMatch(/process\.env|console\.|fetch\(/);
  });

  it('no phone module imports, directly or through any chain, a file these commits changed', () => {
    const CHANGED = [
      'lib/r1/meet/integrity/scene-store.ts', 'lib/r1/meet/integrity/scene.ts', 'lib/r1/meet/integrity/switch.ts',
      'lib/r1/meet/integrity/utterances-store.ts', 'lib/r1/meet/integrity/watch-client.ts', 'lib/r1/meet/media-ports.ts',
      'routes/r1-integrity-utterances.ts', 'routes/r1-integrity.ts',
    ].map((p) => path.join(SRC, p));
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === '__tests__' ? [] : files(full);
      return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [full] : [];
    });
    const resolve = (from: string, spec: string): string | null => {
      if (!spec.startsWith('.')) return null;
      const base = path.resolve(path.dirname(from), spec);
      for (const c of [base.replace(/\.js$/, '.ts'), `${base}.ts`, path.join(base, 'index.ts')]) if (existsSync(c) && statSync(c).isFile()) return c;
      return null;
    };
    const imports = (file: string) => {
      const source = readFileSync(file, 'utf8');
      return [
        ...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g), ...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
        ...source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
      ].map((m) => resolve(file, m[1]!)).filter((f): f is string => f !== null);
    };
    const lib = path.join(SRC, 'lib');
    const routes = path.join(SRC, 'routes');
    const integrations = path.join(SRC, 'integrations');
    const roots = [
      ...readdirSync(lib, { withFileTypes: true }).filter((e) => e.isDirectory() && /phone/.test(e.name)).flatMap((e) => files(path.join(lib, e.name))),
      ...readdirSync(lib).filter((n) => /phone[a-z0-9-]*\.ts$/.test(n)).map((n) => path.join(lib, n)),
      ...(existsSync(integrations) ? readdirSync(integrations, { withFileTypes: true }).filter((e) => e.isDirectory() && /phone/.test(e.name)).flatMap((e) => files(path.join(integrations, e.name))) : []),
      ...readdirSync(routes).filter((n) => /phone.*\.ts$/.test(n) && !n.endsWith('.test.ts')).map((n) => path.join(routes, n)),
    ];
    expect(roots.length).toBeGreaterThan(20);
    for (const f of CHANGED) expect(existsSync(f), f).toBe(true);
    const seen = new Map<string, string>(roots.map((r) => [r, path.relative(SRC, r)]));
    const queue = [...roots];
    while (queue.length > 0) {
      const file = queue.shift()!;
      for (const next of imports(file)) {
        if (seen.has(next)) continue;
        seen.set(next, `${seen.get(file)} -> ${path.relative(SRC, next)}`);
        queue.push(next);
      }
    }
    expect(CHANGED.filter((f) => seen.has(f)).map((f) => seen.get(f))).toEqual([]);
  });

  it('app.ts is unchanged by the bundle: no new mount', () => {
    const app = readFileSync(path.join(SRC, 'app.ts'), 'utf8');
    expect(app).not.toMatch(/scene/i);
  });
});
