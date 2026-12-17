/**
 * Migration 0219 (Lexy vision slice 2, dark): r1_integrity_utterances, what Lexy said and which
 * candidate turns were held during a camera or face check. Text-level pins of its posture; the
 * behaviour (the CHECKs, the idempotency key, append-only, the erase guard, the erase across every
 * r1_integrity_* table, the cascades, the privileges) is proven on real Postgres by section I12 of
 * app/supabase/tests/r1_integrity_assert.sql, run by scripts/test-r1-meet.sh inside
 * scripts/supabase-test.sh (the Supabase CI job).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const read = (rel: string): string => readFileSync(path.join(repo, rel), 'utf8').replace(/\r\n/g, '\n');
const MIGRATIONS = 'app/supabase/migrations';
const FILE = '0219_r1_integrity_utterances.sql';
const normalise = (sql: string): string => sql.replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim().toLowerCase();
const raw = read(`${MIGRATIONS}/${FILE}`);
const code = normalise(raw);
const code0173 = normalise(read(`${MIGRATIONS}/0173_r1_integrity_data.sql`));

const KINDS = ['face_first', 'face_repeat', 'face_past', 'face_answer', 'face_ack', 'video_stopped',
  'second_person_ask', 'step_out', 'candidate_held'];
const UTTERANCE_DELETE = 'delete from screening_v2.r1_integrity_utterances where session_id = new.session_id; ';

/** The text of one `create or replace function` up to and including its closing `$$;`. */
function functionText(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  return sql.slice(start, sql.indexOf('$$;', sql.indexOf('$$', start) + 2) + 3);
}

/** The `create table` statement of the new table, up to its closing `);`. */
const table = code.slice(code.indexOf('create table if not exists screening_v2.r1_integrity_utterances ('),
  code.indexOf(');', code.indexOf('create table if not exists screening_v2.r1_integrity_utterances (')) + 2);

describe('0219: the file', () => {
  it('is the one 0219, right after 0218', () => {
    const files = readdirSync(path.join(repo, MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort();
    expect(files.filter((name) => name.startsWith('0219_'))).toEqual([FILE]);
    expect(files[files.indexOf(FILE) - 1]).toBe('0218_candidate_lead_lane.sql');
    expect(raw.startsWith('-- 0219 (Lexy vision, slice 2; dark)')).toBe(true);
  });

  it('sets a lock timeout first and reloads the schema cache last', () => {
    expect(code.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(code.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('is additive: one new table, no drop, no row written outside the erase, only its own and the erase function', () => {
    expect(code).not.toMatch(/drop (table|column|function|index|constraint|policy|view)/);
    expect([...code.matchAll(/create table if not exists screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]))
      .toEqual(['r1_integrity_utterances']);
    expect(code).not.toMatch(/\balter table screening_v2\.(?!r1_integrity_utterances enable row level security)/);
    expect(code).not.toMatch(/\b(insert into|update|truncate) screening_v2\./);
    // Every delete is the erase's, of an r1_integrity_* table.
    expect([...code.matchAll(/\bdelete from screening_v2\.([a-z0-9_]+)/g)].every((m) => m[1]!.startsWith('r1_integrity_'))).toBe(true);
    expect([...code.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]).sort())
      .toEqual(['erase_r1_integrity_rows', 'r1_integrity_utterance_guard_insert']);
    // Triggers only on the new table (the 0173 erase trigger already calls the replaced function).
    expect([...code.matchAll(/create trigger [a-z0-9_]+ (?:before|after) [a-z ]+ on screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]))
      .toEqual(['r1_integrity_utterances', 'r1_integrity_utterances']);
  });

  it('never touches transcript_turns or a phone table', () => {
    expect(code).not.toMatch(/transcript_turns\b/);
    expect(code).not.toMatch(/screening_v2\.phone_/);
  });
});

describe('0219: r1_integrity_utterances', () => {
  it('cascades with the attempt like every r1_integrity_* table; the flag link cascades too (append-only rows never take SET NULL)', () => {
    expect(table).toContain('constraint fk_r1_integrity_utterances_attempt foreign key (session_id, round_id) '
      + 'references screening_v2.interview_round_attempts (session_id, round_id) on delete cascade');
    expect(table).toContain('flag_id uuid references screening_v2.r1_integrity_flags (id) on delete cascade,');
    expect(table).not.toContain('on delete set null');
  });

  it('kind is the closed list, and a held candidate turn is the only candidate kind', () => {
    const list = KINDS.map((k) => `'${k}'`).join(', ');
    expect(table).toContain(`kind text not null check (kind in ( ${list}))`);
    expect(table).toContain("speaker text not null check (speaker in ('bot', 'candidate'))");
    expect(table).toContain("check ((speaker = 'candidate') = (kind = 'candidate_held'))");
  });

  it('text and source for her lines only; text 1 to 400 characters; turn index 0 to 100000', () => {
    expect(table).toContain("(speaker = 'bot' and text is not null and char_length(text) between 1 and 400) or (speaker = 'candidate' and text is null)");
    expect(table).toContain("source text check (source is null or source in ('generated', 'fixed', 'frozen'))");
    expect(table).toContain("check ((speaker = 'bot') = (source is not null))");
    expect(table).toContain('transcript_turn_index integer not null check (transcript_turn_index between 0 and 100000)');
    expect(table).toContain('played_ms integer check (played_ms is null or played_ms between 0 and 3600000)');
    expect(table).toContain('interrupted boolean not null default false');
  });

  it('episode_id is required and bounded (1 to 64 characters of a closed set)', () => {
    // `code` is lower-cased, so the SQL's [A-Za-z0-9] reads [a-za-z0-9] here.
    expect(table).toContain("episode_id text not null check (episode_id ~ '^[a-za-z0-9][a-za-z0-9._:-]{0,63}$')");
    expect(raw).toContain("check (episode_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$')");
  });

  it('is idempotent on (session, speaker, turn index) and indexed for a session in turn order', () => {
    expect(table).toContain('constraint uq_r1_integrity_utterances_turn unique (session_id, speaker, transcript_turn_index)');
    expect(code).toContain('on screening_v2.r1_integrity_utterances (session_id, transcript_turn_index);');
  });

  it('RLS on, no policy, closed to the client roles, service_role SELECT and INSERT only', () => {
    expect(code).toContain('alter table screening_v2.r1_integrity_utterances enable row level security;');
    expect(code).toContain('revoke all on screening_v2.r1_integrity_utterances from public, anon, authenticated, service_role;');
    expect([...code.matchAll(/grant ([a-z, ]+) on screening_v2\.r1_integrity_utterances to ([a-z_]+);/g)].map((m) => [m[1], m[2]]))
      .toEqual([['select, insert', 'service_role']]);
    expect(code).not.toContain('create policy');
    expect(code).not.toMatch(/\bgrant [a-z, ]+ on (table )?screening_v2\.(?!r1_integrity_utterances )/);
    expect(code).not.toMatch(/\bgrant execute\b/);
  });
});

describe('0219: the guards', () => {
  it('every insert checks the erase under a FOR SHARE lock on the recording', () => {
    const fn = functionText(code, 'r1_integrity_utterance_guard_insert');
    expect(fn).toContain('from screening_v2.interview_round_recordings r where r.session_id = new.session_id for share;');
    expect(fn).toContain("if found and (v_status = 'deleted' or v_requested is not null) then raise exception 'r1_integrity_erased' using errcode = 'p0001';");
    expect(code).toContain('before insert on screening_v2.r1_integrity_utterances for each row execute function screening_v2.r1_integrity_utterance_guard_insert();');
  });

  it('a flag of another session is refused (its erase would cascade into this row); an unknown one is left to the foreign key', () => {
    const fn = functionText(code, 'r1_integrity_utterance_guard_insert');
    expect(fn).toContain('if new.flag_id is not null then select f.session_id into v_flag_session from screening_v2.r1_integrity_flags f where f.id = new.flag_id;');
    expect(fn).toContain("if found and v_flag_session is distinct from new.session_id then raise exception 'r1_integrity_flag_mismatch' using errcode = 'p0001';");
  });

  it('append-only through 0173\'s r1_integrity_append_only', () => {
    expect(code).toContain('before update on screening_v2.r1_integrity_utterances for each row execute function screening_v2.r1_integrity_append_only();');
  });

  it('both functions are security definer with the pinned search_path and nothing more, and no EXECUTE', () => {
    for (const name of ['r1_integrity_utterance_guard_insert', 'erase_r1_integrity_rows']) {
      const fn = functionText(code, name);
      expect(fn).toContain(`create or replace function screening_v2.${name}() returns trigger language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$`);
      // The release role is not a superuser: no other SET clause.
      expect([...fn.matchAll(/\bset [a-z_.]+ =/g)].map((m) => m[0])).toEqual(['set search_path =']);
      expect(code).toContain(`revoke all on function screening_v2.${name}() from public, anon, authenticated, service_role;`);
    }
  });
});

describe('0219: the erase', () => {
  it('is 0173\'s erase_r1_integrity_rows (the newest definition) plus exactly one delete, so no earlier delete is lost', () => {
    const before = functionText(code0173, 'erase_r1_integrity_rows');
    const after = functionText(code, 'erase_r1_integrity_rows');
    expect(after.split(UTTERANCE_DELETE).length).toBe(2);
    expect(after.replace(UTTERANCE_DELETE, '')).toBe(before);
  });

  it('no migration after 0173 other than 0219 (and 0221, which keeps every delete) replaces it', () => {
    const files = readdirSync(path.join(repo, MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort();
    const replacing = files.filter((name) => read(`${MIGRATIONS}/${name}`).toLowerCase()
      .includes('create or replace function screening_v2.erase_r1_integrity_rows('));
    // 0221 (vision bundle) adds the scene-notes delete; r1-integrity-migration-0221.test.ts pins that it
    // is 0219's body plus exactly that one delete.
    expect(replacing).toEqual(['0173_r1_integrity_data.sql', FILE, '0221_r1_lexy_scene_notes.sql']);
  });

  it('the 0173 trigger is not re-created and stays the caller', () => {
    expect(code).not.toContain('trg_erase_r1_integrity_rows');
    expect(code0173).toContain('create trigger trg_erase_r1_integrity_rows after update of status on screening_v2.interview_round_recordings for each row execute function screening_v2.erase_r1_integrity_rows();');
  });
});

describe('0219: the real-SQL proof stays wired into CI', () => {
  it('scripts/test-r1-meet.sh runs r1_integrity_assert.sql, which has the I12 section for the new table', () => {
    const script = read('scripts/test-r1-meet.sh');
    expect(script).toMatch(/ON_ERROR_STOP=1 \\\n {2}< "\$TESTS\/r1_integrity_assert\.sql"/);
    const sql = read('app/supabase/tests/r1_integrity_assert.sql');
    expect(sql.trimEnd().endsWith('rollback;')).toBe(true);
    expect(sql).toContain('-- I12. 0219 r1_integrity_utterances');
    for (const label of ['I12 a candidate row carries no text', 'I12 an unknown kind', 'I12 a turn index above 100000',
      'I12 her text is at most 400 characters', 'I12 the same (session, speaker, turn index) twice',
      'I12 the tombstone leaves no row of the session in ', 'I12 an erased attempt refuses an utterance',
      'I12 a flag of another session is refused', 'I12 a flag of the same session is accepted', 'I12 no flag is accepted',
      'I12 played_ms is at most one hour (3600000)', 'I12 a retried post (ON CONFLICT DO NOTHING) succeeds and leaves one row']) {
      expect(sql).toContain(`'${label}`);
    }
  });
});
