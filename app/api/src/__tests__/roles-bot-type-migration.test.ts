/**
 * 0169 (phone bot types): structural pins on the migration.
 *
 * The behaviour (backfill, the trigger in each direction, both checks, the
 * 0089 default-scorecard trigger and the phone canary) was rehearsed by
 * EXECUTION on the full migration chain (PGlite) before this PR; these pins
 * keep the file from drifting away from what was rehearsed.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

const MIGRATION_0169_NAME = '0169_phone_bot_types.sql';
const SQL = readFileSync(
  fileURLToPath(new URL(`../../../supabase/migrations/${MIGRATION_0169_NAME}`, import.meta.url)), 'utf8');
const code = SQL.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');

describe('0169 roles.bot_type', () => {
  it('adds a nullable text column with the three values and never on an R1 agent', () => {
    expect(code).toContain('alter table screening_v2.roles add column if not exists bot_type text null;');
    expect(code).toContain("check (bot_type is null or bot_type in ('cold', 'warm', 'reactivation')) not valid;");
    expect(code).toContain('check (bot_type is null or interview_kind is null) not valid;');
    expect(code).toContain('validate constraint chk_roles_bot_type;');
    expect(code).toContain('validate constraint chk_roles_bot_type_not_r1;');
  });

  it('backfills only the 0168 opener agents to cold, never an R1 row', () => {
    expect(code).toMatch(/update screening_v2\.roles\s+set bot_type = 'cold'\s+where interest_check\s+and interview_kind is null\s+and bot_type is null;/);
    expect(code.match(/update screening_v2\.roles/g)).toHaveLength(1);
  });

  it('keeps interest_check a mirror through a BEFORE trigger on insert or an update of the two columns only', () => {
    expect(code).toContain('before insert or update of bot_type, interest_check on screening_v2.roles');
    expect(code).toContain("new.interest_check := (new.bot_type = 'cold');");
    expect(code).toContain("new.interest_check := coalesce(new.bot_type = 'cold', false);");
    expect(code).toContain("when new.interest_check and new.interview_kind is null then 'cold'");
    expect(code).toContain('security invoker set search_path = pg_catalog');
  });

  it('touches no phone function, Ashby table or candidate data', () => {
    expect(code).not.toMatch(/create or replace function screening_v2\.(?!roles_bot_type_sync)/);
    expect(code).not.toMatch(/ashby_|phone_engagements|call_sessions|candidates|delete from/);
  });
});
