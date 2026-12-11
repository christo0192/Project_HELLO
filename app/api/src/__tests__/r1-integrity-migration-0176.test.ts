/**
 * Migration 0176 (M044 A7, contracts version 1.6, dark): R27 (a raised socket epoch ends the older
 * sockets' open live flags), R28 (the per-rule counts of earlier epochs) and R30 (two health counters).
 * Text-level pins of its posture; the behaviour is proven on real Postgres by
 * app/supabase/tests/r1_integrity_contracts_v16_assert.sql, run by scripts/test-r1-meet.sh inside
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
const FILE = '0176_r1_integrity_contracts_v16.sql';
const raw = read(`${MIGRATIONS}/${FILE}`);
const code = raw.replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim().toLowerCase();
const bindOf = (sql: string): string => {
  const start = sql.indexOf('create or replace function screening_v2.r1_integrity_bind(');
  return sql.slice(start, sql.indexOf('$$;', start));
};

describe('0176: the file', () => {
  it('is the one 0176, right after 0175', () => {
    const files = readdirSync(path.join(repo, MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort();
    expect(files.filter((name) => name.startsWith('0176_'))).toEqual([FILE]);
    expect(files[files.indexOf(FILE) - 1]).toBe('0175_r1_integrity_watch_bots.sql');
    expect(raw.startsWith('-- 0176 (M044 A7')).toBe(true);
    expect(raw).not.toContain('\r');
  });

  it('sets a lock timeout first and reloads the schema cache last', () => {
    expect(code.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(code.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('is additive and re-runnable: two nullable columns, one replaced function, one new read-only function', () => {
    expect(code).not.toMatch(/\bdrop\b/);
    expect(code).not.toMatch(/create (table|index|trigger)|add constraint|alter column|add column[^,;]*not null|default/);
    expect([...code.matchAll(/add column if not exists ([a-z_]+) integer check \(\1 between 0 and 2000000000\)/g)].map((m) => m[1]))
      .toEqual(['loop_lag_max_ms', 'task_failures']);
    expect(code.match(/alter table screening_v2\.([a-z0-9_]+)/g)).toEqual(['alter table screening_v2.r1_integrity_health']);
    expect([...code.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]))
      .toEqual(['r1_integrity_bind', 'r1_integrity_rule_counts']);
    expect(code).not.toMatch(/\b(insert into|delete from) screening_v2\.(?!r1_integrity_bindings as b )/);
    expect(code).not.toMatch(/\bupdate screening_v2\.(?!r1_integrity_flags f )/);
    expect(code).toMatch(/create or replace function screening_v2\.r1_integrity_rule_counts\(p_booking_id uuid, p_epoch integer\) returns jsonb language sql stable security definer/);
  });

  it('touches no scoring, verdict, status, booking state-machine or phone object (design 10)', () => {
    for (const word of ['assessments', 'candidates', 'interview_rounds', 'r1_apply_status_effect', 'r1_attach_assessment',
      'transcript_turns', 'recommendation', 'r1_meet_set_bot', 'r1_meet_transition_booking', 'phone_', 'call_sessions',
      'r1_meet_bookings']) {
      expect(code, word).not.toContain(word);
    }
  });

  it('keeps 0173\'s privileges on the bind and makes the counts service_role only', () => {
    for (const fn of ['r1_integrity_bind(uuid, uuid, boolean, integer, timestamptz)', 'r1_integrity_rule_counts(uuid, integer)']) {
      expect(code).toContain(`revoke all on function screening_v2.${fn} from public, anon, authenticated;`);
      expect(code).toContain(`grant execute on function screening_v2.${fn} to service_role;`);
    }
    expect(code).not.toMatch(/grant (select|insert|update|delete|truncate|all)\b/);
    expect(code).not.toMatch(/(enable|disable) row level security|create policy/);
    expect(code.match(/security definer set search_path = pg_catalog, screening_v2/g)).toHaveLength(2);
  });
});

describe('0176: r1_integrity_bind keeps 0173\'s contract', () => {
  const flat = (s: string): string => s.replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const before = flat(bindOf(read(`${MIGRATIONS}/0173_r1_integrity_data.sql`)));
  const after = flat(bindOf(raw));

  it('is 0173\'s function with exactly one statement added in the new-socket branch', () => {
    const update = after.slice(after.indexOf('update screening_v2.r1_integrity_flags f'), after.indexOf("and f.ended_at is null;") + 'and f.ended_at is null;'.length);
    expect(update.length).toBeGreaterThan(100);
    expect(after.replace(`${update} `, '')).toBe(before);
    expect(after.indexOf(update)).toBeGreaterThan(after.indexOf('returning * into v_row;'));
    expect(after.indexOf(update)).toBeLessThan(after.indexOf("select * into v_row from screening_v2.r1_integrity_bindings b"));
  });

  it('ends only open LIVE flags of older socket epochs of this booking, superseded, never before their start', () => {
    expect(after).toContain('set ended_at = greatest(p_now, f.started_at)');
    expect(after).toContain(`f.measured || '{"ended_by":"superseded"}'::jsonb`);
    for (const guard of ['f.booking_id = p_booking_id', "f.origin = 'live'", 'f.epoch is not null', 'f.epoch < v_row.epoch', 'f.ended_at is null']) {
      expect(after, guard).toContain(guard);
    }
  });

  it('answers the same documents as 0173 (the 0173 assert pins them byte for byte)', () => {
    expect(after.match(/return jsonb_build_object\([^)]*\)/g)).toEqual(before.match(/return jsonb_build_object\([^)]*\)/g));
  });
});

describe('0176: the real-SQL proof stays wired', () => {
  const suite = read('app/supabase/tests/r1_integrity_contracts_v16_assert.sql');

  it('the suite runs in scripts/test-r1-meet.sh (inside scripts/supabase-test.sh) and rolls back', () => {
    expect(read('scripts/test-r1-meet.sh')).toContain('< "$TESTS/r1_integrity_contracts_v16_assert.sql"');
    expect(read('scripts/supabase-test.sh')).toContain('bash scripts/test-r1-meet.sh');
    expect(suite.trimEnd().endsWith('rollback;')).toBe(true);
  });

  it('proves each section', () => {
    for (const label of [
      'V1 health gains loop_lag_max_ms and task_failures',
      'V2 an open live flag of the older epoch ends at the bind',
      'V2 a flag that started after the bind',
      'V2 an API-made flag (no epoch) and a post-call flag are never touched',
      'V2 idempotent',
      'V2 the old socket',
      'V3 counts the live flags of every earlier epoch per rule',
      'V4 loop_lag_max_ms is non-negative',
      'V5 the counts are closed',
    ]) {
      expect(suite, label).toContain(label);
    }
  });
});
