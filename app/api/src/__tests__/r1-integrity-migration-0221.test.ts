/**
 * Migration 0221 (Lexy vision bundle, dark): r1_integrity_scene_notes, the two new utterance kinds and
 * their columns. Text-level pins of its posture (re-run guards, grants, the erase delete, no extra SET
 * clause); the behaviour is proven on real Postgres by section I13 of
 * app/supabase/tests/r1_integrity_assert.sql (the Supabase CI job). Local PGlite is a superuser and
 * proves nothing about the release role: only `supabase-check` does.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const read = (rel: string): string => readFileSync(path.join(repo, rel), 'utf8').replace(/\r\n/g, '\n');
const MIGRATIONS = 'app/supabase/migrations';
const FILE = '0221_r1_lexy_scene_notes.sql';
const normalise = (sql: string): string => sql.replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim().toLowerCase();
const raw = read(`${MIGRATIONS}/${FILE}`);
const code = normalise(raw);
const code0219 = normalise(read(`${MIGRATIONS}/0219_r1_integrity_utterances.sql`));
const SCENE_DELETE = 'delete from screening_v2.r1_integrity_scene_notes where session_id = new.session_id; ';

function functionText(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  return sql.slice(start, sql.indexOf('$$;', sql.indexOf('$$', start) + 2) + 3);
}

const table = code.slice(code.indexOf('create table if not exists screening_v2.r1_integrity_scene_notes ('),
  code.indexOf(');', code.indexOf('create table if not exists screening_v2.r1_integrity_scene_notes (')) + 2);

describe('0221: the file', () => {
  it('is the one 0221 (never renumbered; 0220 belongs to another team)', () => {
    const files = readdirSync(path.join(repo, MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort();
    expect(files.filter((name) => name.startsWith('0221_'))).toEqual([FILE]);
    expect(FILE).toMatch(/_r1_/); // the phone scaffold tests accept any `_r1_` file
  });

  it('sets a lock timeout first and reloads the schema cache last', () => {
    expect(code.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(code.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('is additive: one new table, no drop of a table, column, function or policy, no row written outside the erase', () => {
    expect(code).not.toMatch(/drop (table|column|function|index|policy|view)/);
    expect([...code.matchAll(/create table if not exists screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1])).toEqual(['r1_integrity_scene_notes']);
    expect(code).not.toMatch(/\b(insert into|update|truncate) screening_v2\./);
    expect([...code.matchAll(/\bdelete from screening_v2\.([a-z0-9_]+)/g)].every((m) => m[1]!.startsWith('r1_integrity_'))).toBe(true);
    // The only constraint dropped is 0219's inline kind check, inside its guard.
    expect([...code.matchAll(/drop constraint if exists ([a-z0-9_]+)/g)].map((m) => m[1])).toEqual(['r1_integrity_utterances_kind_check']);
    expect([...code.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]).sort())
      .toEqual(['erase_r1_integrity_rows', 'r1_integrity_scene_note_guard_insert']);
    expect([...code.matchAll(/create trigger [a-z0-9_]+ (?:before|after) [a-z ]+ on screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]))
      .toEqual(['r1_integrity_scene_notes', 'r1_integrity_scene_notes']);
  });

  it('never touches transcript_turns or a phone table', () => {
    expect(code).not.toMatch(/transcript_turns\b/);
    expect(code).not.toMatch(/screening_v2\.phone_/);
  });
});

describe('0221: r1_integrity_scene_notes', () => {
  it('has the bounded columns of the brief, cascades with the attempt and is unique per (session, note id)', () => {
    expect(table).toContain("note_id text not null check (note_id ~ '^[0-9]{1,6}-[0-9]{1,6}$')");
    expect(table).toContain('epoch integer not null check (epoch >= 1)');
    expect(table).toContain("reason text not null check (reason in ('first', 'periodic', 'change', 'look', 'second_person'))");
    expect(table).toContain("note jsonb not null check (jsonb_typeof(note) = 'object' and pg_column_size(note) <= 2048)");
    expect(table).toContain('frame_key text not null check (char_length(frame_key) between 1 and 512)');
    expect(table).toContain('frame_bytes integer not null check (frame_bytes between 1 and 307200)');
    expect(table).toContain('model text not null check (char_length(model) between 1 and 64)');
    expect(table).toContain('latency_ms integer not null check (latency_ms between 0 and 60000)');
    expect(table).toContain('tokens_in integer not null check (tokens_in between 0 and 100000)');
    expect(table).toContain('tokens_out integer not null check (tokens_out between 0 and 10000)');
    expect(table).toContain('constraint fk_r1_integrity_scene_notes_attempt foreign key (session_id, round_id) '
      + 'references screening_v2.interview_round_attempts (session_id, round_id) on delete cascade');
    expect(table).toContain('constraint uq_r1_integrity_scene_notes_note unique (session_id, note_id)');
  });

  it('RLS on, no policy, closed to the client roles, service_role SELECT and INSERT only', () => {
    expect(code).toContain('alter table screening_v2.r1_integrity_scene_notes enable row level security;');
    expect(code).toContain('revoke all on screening_v2.r1_integrity_scene_notes from public, anon, authenticated, service_role;');
    expect([...code.matchAll(/grant ([a-z, ]+) on screening_v2\.([a-z0-9_]+) to ([a-z_]+);/g)].map((m) => [m[1], m[2], m[3]]))
      .toEqual([['select, insert', 'r1_integrity_scene_notes', 'service_role']]);
    expect(code).not.toContain('create policy');
    expect(code).not.toMatch(/\bgrant execute\b/);
  });
});

describe('0221: the guards', () => {
  it('every insert checks the erase under a FOR SHARE lock, with no flag check', () => {
    const fn = functionText(code, 'r1_integrity_scene_note_guard_insert');
    expect(fn).toContain('from screening_v2.interview_round_recordings r where r.session_id = new.session_id for share;');
    expect(fn).toContain("if found and (v_status = 'deleted' or v_requested is not null) then raise exception 'r1_integrity_erased' using errcode = 'p0001';");
    expect(fn).not.toContain('flag');
    expect(code).toContain('before insert on screening_v2.r1_integrity_scene_notes for each row execute function screening_v2.r1_integrity_scene_note_guard_insert();');
  });

  it('append-only through 0173\'s r1_integrity_append_only', () => {
    expect(code).toContain('before update on screening_v2.r1_integrity_scene_notes for each row execute function screening_v2.r1_integrity_append_only();');
  });

  it('both functions are security definer with the pinned search_path and NO other SET clause, and no EXECUTE', () => {
    for (const name of ['r1_integrity_scene_note_guard_insert', 'erase_r1_integrity_rows']) {
      const fn = functionText(code, name);
      expect(fn).toContain(`create or replace function screening_v2.${name}() returns trigger language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$`);
      expect([...fn.matchAll(/\bset [a-z_.]+ =/g)].map((m) => m[0])).toEqual(['set search_path =']);
      expect(code).toContain(`revoke all on function screening_v2.${name}() from public, anon, authenticated, service_role;`);
    }
    // The only SET outside a function is the migration's own lock timeout.
    expect([...code.matchAll(/\bset (local )?[a-z_.]+ (=|to)/g)].map((m) => m[0])).toEqual(['set local lock_timeout =', 'set search_path =', 'set search_path =']);
  });
});

describe('0221: r1_integrity_utterances (re-runnable)', () => {
  it('swaps the kind check only while it is 0219\'s, adding the two scene kinds', () => {
    expect(code).toContain("if not exists ( select 1 from pg_catalog.pg_constraint where conrelid = 'screening_v2.r1_integrity_utterances'::regclass and conname = 'chk_r1_integrity_utterances_kind' ) then alter table screening_v2.r1_integrity_utterances drop constraint if exists r1_integrity_utterances_kind_check;");
    expect(code).toContain("add constraint chk_r1_integrity_utterances_kind check (kind in ( 'face_first', 'face_repeat', 'face_past', 'face_answer', 'face_ack', 'video_stopped', 'second_person_ask', 'step_out', 'candidate_held', 'scene_answer', 'compliment'));");
  });

  it('adds note_id and subject only if missing, each pairing check under its own guard', () => {
    expect(code).toContain('alter table screening_v2.r1_integrity_utterances add column if not exists note_id text;');
    expect(code).toContain('alter table screening_v2.r1_integrity_utterances add column if not exists subject text;');
    for (const name of ['chk_r1_integrity_utterances_note_id', 'chk_r1_integrity_utterances_subject', 'chk_r1_integrity_utterances_compliment']) {
      expect(code).toContain(`and conname = '${name}' ) then alter table screening_v2.r1_integrity_utterances add constraint ${name} check`);
    }
    expect(code).toContain("kind in ('scene_answer', 'compliment', 'second_person_ask', 'step_out')");
    expect(code).toContain("kind <> 'compliment' or (note_id is not null and subject is not null)");
    // The unique key is unchanged.
    expect(code).not.toContain('uq_r1_integrity_utterances_turn');
  });
});

describe('0221: the erase', () => {
  it('is 0219\'s erase_r1_integrity_rows plus exactly the scene-notes delete, first', () => {
    const before = functionText(code0219, 'erase_r1_integrity_rows');
    const after = functionText(code, 'erase_r1_integrity_rows');
    expect(after.split(SCENE_DELETE).length).toBe(2);
    expect(after.replace(SCENE_DELETE, '')).toBe(before);
    expect(after.indexOf(SCENE_DELETE)).toBeLessThan(after.indexOf('delete from screening_v2.r1_integrity_utterances'));
    expect(code).not.toContain('trg_erase_r1_integrity_rows');
  });

  it('the real-SQL proof has an I13 section for the new table', () => {
    const sql = read('app/supabase/tests/r1_integrity_assert.sql');
    expect(sql.trimEnd().endsWith('rollback;')).toBe(true);
    expect(sql).toContain('-- I13. 0221 r1_integrity_scene_notes');
    for (const label of ['I13 r1_integrity_scene_notes exists with RLS on and no policy', 'I13 a scene note is never updated',
      'I13 an erased attempt refuses a scene note', 'I13 a compliment without a subject is refused',
      'I13 0219\'\'s inline kind check is gone and chk_r1_integrity_utterances_kind is in place',
      'I13 the erase removes the scene notes', 'I13 the tombstone leaves no row of the session in ']) {
      expect(sql).toContain(`'${label}`);
    }
  });
});
