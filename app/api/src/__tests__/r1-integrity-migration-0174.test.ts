/**
 * Migration 0174 (M044 A4, dark): the integrity watcher job registry, the Meet video row's composing
 * status and content, and contracts 1.5 (R20, R21, R24). Text-level pins of its posture; the behaviour
 * (registered running only, one running job per attempt and kind, the narrow update rule, the erase,
 * the cascades, the privileges, the post-call link) is proven on real Postgres by
 * app/supabase/tests/r1_integrity_jobs_assert.sql, run by scripts/test-r1-meet.sh.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const read = (rel: string): string => readFileSync(path.join(repo, rel), 'utf8').replace(/\r\n/g, '\n');
const MIGRATIONS = 'app/supabase/migrations';
const raw = read(`${MIGRATIONS}/0174_r1_integrity_jobs.sql`);
const code = raw.replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim().toLowerCase();

describe('0174: the file', () => {
  it('is the one 0174, right after 0173', () => {
    const files = readdirSync(path.join(repo, MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort();
    expect(files.filter((name) => name.startsWith('0174_'))).toEqual(['0174_r1_integrity_jobs.sql']);
    expect(files[files.indexOf('0174_r1_integrity_jobs.sql') - 1]).toBe('0173_r1_integrity_data.sql');
    expect(raw.startsWith('-- 0174 (M044 A4')).toBe(true);
  });

  it('sets a lock timeout first and reloads the schema cache last', () => {
    expect(code.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(code.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('is additive: no table or column dropped, no row written, earlier functions untouched', () => {
    expect(code).not.toMatch(/drop (table|column|function)/);
    expect(code).not.toMatch(/\b(insert into|update|delete from) screening_v2\.(?!r1_integrity_jobs)/);
    expect(code).not.toMatch(/create or replace function screening_v2\.(?!r1_integrity_job_guard_insert|r1_integrity_job_update_rule|erase_r1_integrity_jobs)/);
    // The only constraint swaps: 0155's status CHECK (plus `composing`), 0174's own classified_by CHECK
    // (re-added so a re-run ends with the A6 word `unclassified`) and 0173's participant CHECK (R21).
    expect([...code.matchAll(/drop constraint (?:if exists )?([a-z0-9_%i]+)/g)].map((m) => m[1]))
      .toEqual(['%i', 'chk_r1_meet_video_classified_by', 'chk_r1_integrity_flags_participant']);
  });
});

describe('0174: the Meet video row', () => {
  it('composing joins the six statuses; content and classified_by are closed and nullable', () => {
    expect(code).toContain("check (status in ('awaiting', 'fetching', 'composing', 'ready', 'none', 'failed', 'deleted'))");
    expect(code).toContain("content is null or content in ('mixed_single', 'mixed_multi', 'composite_source', 'composite_360')");
    expect(code).toContain("classified_by is null or classified_by in ('candidate_map', 'recall_parts', 'unclassified')");
  });
});

describe('0174: r1_integrity_jobs', () => {
  it('RLS on, closed to the client roles, service_role SELECT INSERT UPDATE only', () => {
    expect(code).toContain('alter table screening_v2.r1_integrity_jobs enable row level security;');
    expect(code).toContain('revoke all on screening_v2.r1_integrity_jobs from public, anon, authenticated, service_role;');
    expect([...code.matchAll(/grant ([a-z, ]+) on screening_v2\.r1_integrity_jobs to ([a-z_]+);/g)].map((m) => [m[1], m[2]]))
      .toEqual([['select, insert, update', 'service_role']]);
    expect(code).not.toMatch(/create policy/);
  });

  it('cascades with the attempt; the booking link goes null with the booking', () => {
    expect(code).toContain('references screening_v2.interview_round_attempts (session_id, round_id) on delete cascade');
    expect(code).toContain('booking_id uuid references screening_v2.r1_meet_bookings (id) on delete set null');
  });

  it('one running job per attempt and kind; kinds and statuses closed', () => {
    expect(code).toContain("on screening_v2.r1_integrity_jobs (session_id, kind) where status = 'running'");
    expect(code).toContain("kind text not null check (kind in ('post_call', 'compose'))");
    expect(code).toContain("status text not null check (status in ('running', 'done', 'failed'))");
  });

  it('the erase deletes the session\'s jobs on the tombstone and is not wrapped', () => {
    const erase = code.slice(code.indexOf('create or replace function screening_v2.erase_r1_integrity_jobs('));
    expect(erase).toContain("if new.status = 'deleted' and old.status is distinct from 'deleted' then delete from screening_v2.r1_integrity_jobs where session_id = new.session_id;");
    expect(erase.slice(0, erase.indexOf('$$;'))).not.toContain('exception');
    expect(code).toContain('after update of status on screening_v2.interview_round_recordings for each row execute function screening_v2.erase_r1_integrity_jobs();');
  });

  it('the trigger functions are security definer with a pinned search_path and no EXECUTE', () => {
    for (const fn of ['r1_integrity_job_guard_insert', 'r1_integrity_job_update_rule', 'erase_r1_integrity_jobs']) {
      const text = code.slice(code.indexOf(`create or replace function screening_v2.${fn}(`));
      expect(text.slice(0, 200)).toContain('security definer set search_path = pg_catalog, screening_v2');
      expect(code).toContain(`revoke all on function screening_v2.${fn}() from public, anon, authenticated, service_role;`);
    }
  });
});

describe('0174: contracts version 1.5', () => {
  it('R20: the audio offset, its confidence and the source on the job row', () => {
    for (const column of ['offset_audio_ms integer', 'offset_audio_confidence text', 'source text']) expect(code).toContain(column);
  });
  it('R21: a post-call flag may have no participant; a live one still must', () => {
    expect(code).toContain("or (rule_id <> 'candidate_unclear' and (participant_id is not null or origin = 'post_call'))");
  });
  it('R24: three nullable health counters', () => {
    for (const column of ['vlm_calls integer', 'vlm_fallbacks integer', 'vlm_tokens_in bigint']) expect(code).toContain(`add column if not exists ${column}`);
  });
});
