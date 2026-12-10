/**
 * 0171: review marks, read from the migration's text. Rows, keys, the trigger and deletes run on real
 * Postgres in app/supabase/tests/policy_tests.sql (section "0171"). These pin what makes it safe to apply
 * while calls are live and what the API relies on:
 *
 *   1. two new service-role tables, RLS on, no browser grant;
 *   2. a phone mark names its session by no key (no lock on call_sessions, which live calls write);
 *      an R1 mark is keyed to its round, which the R1 queue embeds; both cascade on erasure;
 *   3. no guard trigger on a mark, so undo is a delete and nothing blocks an erasure;
 *   4. a round that re-opens loses its mark in the database: one AFTER UPDATE trigger on
 *      interview_rounds, whose definer function only deletes that round's mark;
 *   5. the recruiter_notes CHECK is dropped first, before any lock on candidates or interview_rounds;
 *      no row is written.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.resolve(here, '../../../supabase/migrations');
const FILE = '0171_review_marks.sql';
const SQL = readFileSync(path.join(migrations, FILE), 'utf8').replace(/\r\n/g, '\n');
const CODE = SQL.replace(/^\s*--.*$/gm, '');
const FLAT = CODE.replace(/\s+/g, ' ').trim();
const STATEMENTS = CODE.split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
/** The trigger function's body, between its dollar quotes. */
const FUNCTION_BODY = /create or replace function screening_v2\.clear_r1_review_mark_on_reopen\(\)[\s\S]*?as \$\$([\s\S]*?)\$\$;/.exec(CODE)?.[1] ?? '';
/** Everything but the function's own body. */
// A function replacer: in a replacement string `$$` would stand for a single `$`.
const OUTSIDE_FLAT = CODE.replace(/as \$\$[\s\S]*?\$\$;/g, () => 'as $$ $$;').replace(/\s+/g, ' ').trim();
const POLICY = readFileSync(path.resolve(here, '../../../supabase/tests/policy_tests.sql'), 'utf8');

const tableBody = (name: string): string => {
  const statement = STATEMENTS.find((s) => s.startsWith(`create table if not exists screening_v2.${name} (`));
  expect(statement, name).toBeDefined();
  return statement as string;
};

describe('0171 shape', () => {
  it('is the only 0171 migration', () => {
    expect(readdirSync(migrations).filter((file) => file.startsWith('0171_'))).toEqual([FILE]);
  });

  it('sets a short lock timeout before any DDL', () => {
    const lock = CODE.indexOf("set local lock_timeout = '3s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(CODE.search(/\balter table\b/));
  });

  it('drops the notes CHECK first, before any statement locks candidates or interview_rounds', () => {
    const drop = CODE.indexOf('drop constraint if exists chk_recruiter_notes_session_needs_round');
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(CODE.search(/\bcreate table\b/));
    expect(drop).toBeLessThan(CODE.search(/\bcreate trigger\b/));
  });

  it('creates exactly the two mark tables', () => {
    expect([...CODE.matchAll(/create table if not exists screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]))
      .toEqual(['phone_review_marks', 'r1_review_marks']);
  });

  it('keys a phone mark by its session, with no key on call_sessions, and cascades with the candidate', () => {
    const body = tableBody('phone_review_marks');
    expect(body).toContain('session_id uuid primary key,');
    expect(body).toContain('candidate_id uuid not null references screening_v2.candidates(id) on delete cascade');
    expect(body).not.toContain('call_sessions');
    expect([...body.matchAll(/\breferences\b/g)]).toHaveLength(1);
  });

  it('keys an R1 mark by its round, cascading with it, and names its attempt by no key', () => {
    const body = tableBody('r1_review_marks');
    expect(body).toContain('round_id uuid primary key references screening_v2.interview_rounds(id) on delete cascade');
    expect(body).toContain('attempt_session_id uuid null');
    expect([...body.matchAll(/\breferences\b/g)]).toHaveLength(1);
  });

  it('records who and when on both', () => {
    for (const name of ['phone_review_marks', 'r1_review_marks']) {
      const body = tableBody(name);
      expect(body, name).toContain('reviewed_by uuid not null');
      expect(body, name).toContain('reviewed_at timestamptz not null default now()');
    }
  });

  it('turns RLS on and grants nothing to a browser role', () => {
    for (const name of ['phone_review_marks', 'r1_review_marks']) {
      expect(FLAT).toContain(`alter table screening_v2.${name} enable row level security`);
      expect(FLAT).toContain(`revoke all on screening_v2.${name} from public, anon, authenticated`);
      expect(FLAT).toContain(`grant all privileges on screening_v2.${name} to service_role`);
    }
    expect(FLAT).not.toMatch(/\bgrant [a-z, ]+ to (anon|authenticated|public)\b/i);
  });

  it('declares one function and one trigger, and no policy', () => {
    expect([...CODE.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]))
      .toEqual(['clear_r1_review_mark_on_reopen']);
    expect([...CODE.matchAll(/create trigger ([a-z0-9_]+)/g)].map((m) => m[1]))
      .toEqual(['trg_interview_rounds_reopen_clears_review_mark']);
    expect(FLAT).not.toMatch(/\bcreate policy\b/i);
  });

  it('clears a mark when a round re-opens: after an update of status or the link, on exactly the re-opens', () => {
    expect(OUTSIDE_FLAT).toContain(
      'create trigger trg_interview_rounds_reopen_clears_review_mark after update of status, link_token_digest on screening_v2.interview_rounds for each row '
      + "when ( (old.status in ('completed', 'expired', 'cancelled') and new.status in ('invited', 'in_progress')) "
      + 'or new.link_token_digest is distinct from old.link_token_digest ) '
      + 'execute function screening_v2.clear_r1_review_mark_on_reopen()',
    );
  });

  it("keeps the trigger function trivial: one schema-qualified delete of that round's mark, definer, search_path pinned, no browser role", () => {
    expect(FUNCTION_BODY.replace(/\s+/g, ' ').trim()).toBe(
      'begin delete from screening_v2.r1_review_marks where round_id = new.id; return null; end;',
    );
    expect(OUTSIDE_FLAT).toMatch(
      /clear_r1_review_mark_on_reopen\(\) returns trigger language plpgsql security definer set search_path = pg_catalog as \$\$/,
    );
    expect(FUNCTION_BODY).not.toMatch(/\bexecute\b|format\(/i);
    expect(OUTSIDE_FLAT).toContain('revoke all on function screening_v2.clear_r1_review_mark_on_reopen() from public, anon, authenticated');
  });

  it('changes two existing things only: the recruiter_notes CHECK a phone note would break, and the re-open trigger', () => {
    const drops = STATEMENTS.filter((s) => /^(alter table|drop)\b/.test(s) && /\bdrop\b/.test(s));
    expect(drops).toEqual([
      'alter table screening_v2.recruiter_notes drop constraint if exists chk_recruiter_notes_session_needs_round',
      'drop trigger if exists trg_interview_rounds_reopen_clears_review_mark on screening_v2.interview_rounds',
    ]);
    expect(FLAT).not.toContain('chk_recruiter_notes_media_ms');
    expect(OUTSIDE_FLAT).not.toMatch(/\b(update screening_v2|delete from|insert into|truncate)\b/i);
    expect(FLAT).not.toContain('allow_recruiter_notes_mutation');
  });

  it('reloads the API schema last', () => {
    expect(STATEMENTS[STATEMENTS.length - 1]).toBe("notify pgrst, 'reload schema'");
  });
});

describe('0171 runs on real Postgres in CI', () => {
  it('has its section in the policy tests', () => {
    for (const label of [
      '0171: both mark tables have RLS on and no browser-role grant',
      '0171: a phone mark names its session by no foreign key; an R1 mark is keyed to its round',
      '0171: no trigger guards a mark',
      '0171: one phone mark per session',
      '0171: one R1 mark per round',
      '0171: a session can go while a mark names it',
      '0171: a candidate erasure takes their marks',
      '0171: a session no longer needs a round in the database (a phone note names a session alone)',
      '0171: the re-open trigger runs its pinned, definer function after an update of status or the link',
      "0171: a retake (completed to invited) deletes the round''s mark",
      "0171: a reissued link deletes the round''s mark",
      '0171: an update that re-opens nothing keeps the mark',
      '0171: in progress to completed keeps the mark',
      '0171: a cancel keeps the mark',
      '0171: a re-open of a round with no mark is unaffected and touches no other mark',
    ]) {
      expect(POLICY, label).toContain(label);
    }
  });
});
