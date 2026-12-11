/**
 * Migration 0173 (M044 S02, dark): the integrity data model. Text-level pins of its posture; the
 * behaviour (append-only and set-once rules, the epoch fence, the erase, the cascades, the ask cap,
 * the privileges) is proven on real Postgres by app/supabase/tests/r1_integrity_assert.sql, run by
 * scripts/test-r1-meet.sh inside scripts/supabase-test.sh (the Supabase CI job).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const read = (rel: string): string => readFileSync(path.join(repo, rel), 'utf8').replace(/\r\n/g, '\n');
const MIGRATIONS = 'app/supabase/migrations';
const raw = read(`${MIGRATIONS}/0173_r1_integrity_data.sql`);
const code = raw.replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim().toLowerCase();
const TABLES = ['r1_integrity_bindings', 'r1_integrity_flags', 'r1_integrity_interventions', 'r1_integrity_reviews',
  'r1_integrity_health', 'r1_integrity_candidate_map'];

/** The text of one `create or replace function` up to and including its closing `$$;`. */
function functionText(name: string): string {
  const start = code.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  return code.slice(start, code.indexOf('$$;', code.indexOf('$$', start) + 2) + 3);
}

describe('0173: the file', () => {
  it('is the one 0173, right after 0172, and the last migration', () => {
    const files = readdirSync(path.join(repo, MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort();
    expect(files.filter((name) => name.startsWith('0173_'))).toEqual(['0173_r1_integrity_data.sql']);
    expect(files.filter((name) => name.startsWith('0172_'))).toEqual(['0172_r1_meet_integrity_s01.sql']);
    expect(raw.startsWith('-- 0173 (M044 S02')).toBe(true);
  });

  it('sets a lock timeout before anything else and reloads the schema cache last', () => {
    expect(code.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(code.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('is additive: no drop of a table, column or function, no rewrite of an existing row', () => {
    expect(code).not.toMatch(/drop (table|column|function)/);
    expect(code).not.toMatch(/alter table screening_v2\.(?!r1_integrity_|r1_settings )/);
    expect(code).not.toMatch(/\bdelete from screening_v2\.(?!r1_integrity_)/);
    expect(code).not.toMatch(/\bupdate screening_v2\.(?!r1_settings s set integrity_rules|r1_integrity_)/);
    // The one change to an existing table: one nullable jsonb column on r1_settings.
    expect(code).toContain('alter table screening_v2.r1_settings add column if not exists integrity_rules jsonb');
  });
});

describe('0173: privileges (RLS on, no policy; service_role only, never DELETE or TRUNCATE)', () => {
  for (const table of TABLES) {
    it(table, () => {
      expect(code).toContain(`alter table screening_v2.${table} enable row level security;`);
      expect(code).toContain(`revoke all on screening_v2.${table} from public, anon, authenticated, service_role;`);
      const grants = [...code.matchAll(new RegExp(`grant ([a-z, ]+) on screening_v2\\.${table} to ([a-z_]+);`, 'g'))];
      expect(grants.length).toBe(1);
      expect(grants[0]![2]).toBe('service_role');
      expect(grants[0]![1]).not.toMatch(/delete|truncate|references|trigger|all/);
    });
  }

  it('no policy at all; every function closed to anon, authenticated and PUBLIC', () => {
    expect(code).not.toContain('create policy');
    const functions = [...code.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]!);
    expect(functions.sort()).toEqual([
      'erase_r1_integrity_rows', 'r1_integrity_append_only', 'r1_integrity_bind', 'r1_integrity_claim_ask',
      'r1_integrity_flag_update_rule', 'r1_integrity_guard_insert', 'r1_integrity_intervention_update_rule',
      'r1_integrity_set_rules',
    ]);
    for (const name of functions) {
      expect(code).toMatch(new RegExp(`revoke all on function screening_v2\\.${name}\\([^)]*\\) from public, anon, authenticated`));
      expect(functionText(name)).toContain('security definer set search_path = pg_catalog, screening_v2');
    }
    for (const name of ['r1_integrity_bind', 'r1_integrity_claim_ask', 'r1_integrity_set_rules']) {
      expect(code).toMatch(new RegExp(`grant execute on function screening_v2\\.${name}\\([^)]*\\) to service_role;`));
    }
  });
});

describe('0173: the erase', () => {
  it('copies 0155: an AFTER UPDATE OF status trigger on the recordings, acting on the move to deleted, NOT wrapped', () => {
    const fn = functionText('erase_r1_integrity_rows');
    expect(fn).toContain("if new.status = 'deleted' and old.status is distinct from 'deleted' then");
    expect(fn).not.toContain('exception');
    for (const table of TABLES.filter((t) => t !== 'r1_integrity_bindings')) {
      expect(fn).toContain(`delete from screening_v2.${table} where session_id = new.session_id;`);
    }
    expect(code).toContain('create trigger trg_erase_r1_integrity_rows after update of status on screening_v2.interview_round_recordings');
  });

  it('every insert of a session-scoped row checks the erase under a FOR SHARE lock', () => {
    const fn = functionText('r1_integrity_guard_insert');
    expect(fn).toContain('from screening_v2.interview_round_recordings r where r.session_id = v_session for share;');
    expect(fn).toContain("v_status = 'deleted' or v_requested is not null");
    for (const table of TABLES.filter((t) => t !== 'r1_integrity_bindings')) {
      expect(code).toMatch(new RegExp(`before insert on screening_v2\\.${table} for each row execute function screening_v2\\.r1_integrity_guard_insert\\('`));
    }
  });
});

describe('0173: the real-SQL proof stays wired into CI', () => {
  it('scripts/test-r1-meet.sh runs app/supabase/tests/r1_integrity_assert.sql with ON_ERROR_STOP', () => {
    const script = read('scripts/test-r1-meet.sh');
    expect(script).toMatch(/ON_ERROR_STOP=1 \\\n {2}< "\$TESTS\/r1_integrity_assert\.sql"/);
    const sql = read('app/supabase/tests/r1_integrity_assert.sql');
    expect(sql.trimEnd().endsWith('rollback;')).toBe(true);
    for (const section of ['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'I7', 'I8', 'I9', 'I10', 'I11']) {
      expect(sql).toContain(`-- ${section}. `);
    }
  });
});
