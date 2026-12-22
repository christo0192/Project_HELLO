/**
 * 0232: the LiveKit Cloud usage warning migration, read from its text (PR-1 spec, rules R-M1..R-M7).
 *
 * The meter's numbers and the posture run for real on the complete schema in
 * app/supabase/tests/livekit_usage_assert.sql (scripts/test-livekit-usage.sh,
 * inside supabase-check). These checks pin what keeps the migration safe to
 * merge while the calling batch runs:
 *
 *   1. it waits at most 10 s for its lock and ends by reloading PostgREST;
 *   2. additive only: one nullable column, one CHECK, one new table, one new
 *      function; nothing that exists is dropped, truncated, updated or deleted;
 *   3. the function is SECURITY DEFINER with a pinned search_path and no other
 *      SET clause (the migration role is not a superuser);
 *   4. the calibrated meter expression and its 19 s constant are the spec's;
 *   5. service_role only, RLS on;
 *   6. the SQL suite is registered and runs in CI.
 *
 * Rule ids are in the test names. Cases the spec states without a rule are
 * labelled X-M.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const migrations = path.resolve(here, '../../../supabase/migrations');
const FILE = '0232_livekit_cloud_usage_warning.sql';
const SQL = readFileSync(path.join(migrations, FILE), 'utf8').replace(/\r\n/g, '\n');
/** The migration without comments. */
const CODE = SQL.replace(/--[^\n]*/g, '');
/** The same on one line, single-spaced, lower case: for statement-shape checks. */
const FLAT = CODE.replace(/\s+/g, ' ').trim().toLowerCase();
const read = (p: string) => readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const ASSERT = read('app/supabase/tests/livekit_usage_assert.sql');
const RUNNER = read('scripts/test-livekit-usage.sh');
const SUITE = read('scripts/supabase-test.sh');
const CI = read('.github/workflows/supabase-ci.yml');

const FN = 'screening_v2.livekit_cloud_phone_usage';

/** Top-level statements, in order (the function body is one statement: its $$ ... $$ is kept whole). */
function statements(): string[] {
  const out: string[] = [];
  let buf = '';
  let inDollar = false;
  for (let i = 0; i < CODE.length; i += 1) {
    if (CODE.startsWith('$$', i)) {
      inDollar = !inDollar;
      buf += '$$';
      i += 1;
      continue;
    }
    const ch = CODE[i]!;
    if (ch === ';' && !inDollar) {
      if (buf.trim()) out.push(buf.replace(/\s+/g, ' ').trim().toLowerCase());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.replace(/\s+/g, ' ').trim().toLowerCase());
  return out;
}

/** The function statement from `create or replace function` to the closing `$$`. */
function functionStatement(): string {
  const all = statements().filter((s) => s.startsWith(`create or replace function ${FN}(`));
  expect(all, 'exactly one create or replace function for the meter').toHaveLength(1);
  return all[0]!;
}

/** The function's header: its clauses between `returns` and the body's opening `as $$`. */
function functionHeader(): string {
  const s = functionStatement();
  return s.slice(0, s.indexOf('$$'));
}

/** The function body between its two `$$`. */
function functionBody(): string {
  const s = functionStatement();
  return s.slice(s.indexOf('$$') + 2, s.lastIndexOf('$$'));
}

describe('0232 file', () => {
  it('X-M0 is the only 0232 migration and keeps its specified name', () => {
    const files = readdirSync(migrations).filter((f) => f.startsWith('0232_'));
    expect(files).toEqual([FILE]);
  });

  it('X-M0 has no BEGIN/COMMIT of its own (the runner wraps it; the SQL suite re-applies it inside a rolled-back transaction)', () => {
    for (const s of statements()) {
      expect(s, s).not.toMatch(/^(begin|commit|rollback|start transaction|end)\b/);
    }
  });
});

describe('0232 lock and reload (R-M1, R-M2)', () => {
  it("R-M1 sets `set local lock_timeout = '10s';` before the first alter table", () => {
    const lock = CODE.indexOf("set local lock_timeout = '10s';");
    expect(lock, 'the lock timeout statement').toBeGreaterThan(-1);
    const firstAlter = CODE.toLowerCase().indexOf('alter table');
    expect(firstAlter).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(firstAlter);
    // And it is the very first statement: nothing takes a lock before it.
    expect(statements()[0]).toBe("set local lock_timeout = '10s'");
  });

  it("R-M2 ends with `notify pgrst, 'reload schema';`", () => {
    expect(CODE.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
    const all = statements();
    expect(all[all.length - 1]).toBe("notify pgrst, 'reload schema'");
  });
});

describe('0232 is additive only (R-M3)', () => {
  it('R-M3 has no drop, truncate, delete from or update statement', () => {
    for (const s of statements()) {
      expect(s, s).not.toMatch(/^drop\b/);
      expect(s, s).not.toMatch(/^truncate\b/);
      expect(s, s).not.toMatch(/^delete from\b/);
      expect(s, s).not.toMatch(/^update\b/);
    }
    // Nowhere in the code, the function body included.
    expect(FLAT).not.toMatch(/\bdrop\s/);
    expect(FLAT).not.toMatch(/\btruncate\b/);
    expect(FLAT).not.toMatch(/\bdelete\s+from\b/);
    expect(FLAT).not.toMatch(/\bupdate\s/);
  });

  it('R-M3 alters only phone_call_attempts (the column and its one constraint) and the new table', () => {
    const alters = statements().filter((s) => s.startsWith('alter table'));
    expect(alters.length).toBeGreaterThan(0);
    const targets = new Set(alters.map((s) => /^alter table (?:if exists )?(?:only )?([\w.]+)/.exec(s)?.[1]));
    expect([...targets].sort()).toEqual(['screening_v2.livekit_usage_settings', 'screening_v2.phone_call_attempts']);

    const onAttempts = alters
      .filter((s) => s.startsWith('alter table screening_v2.phone_call_attempts'))
      .map((s) => s.slice('alter table screening_v2.phone_call_attempts'.length).trim());
    expect(onAttempts).toEqual([
      'add column if not exists livekit_target text',
      'validate constraint chk_phone_call_attempts_livekit_target',
    ]);
    // The constraint is added NOT VALID inside the idempotent DO block, then validated.
    const doBlocks = statements().filter((s) => s.startsWith('do $$'));
    expect(doBlocks).toHaveLength(1);
    expect(doBlocks[0]).toContain('alter table screening_v2.phone_call_attempts add constraint chk_phone_call_attempts_livekit_target');
    expect(doBlocks[0]).toContain(
      "check (livekit_target is null or livekit_target in ('cloud', 'selfhost')) not valid",
    );
    expect(doBlocks[0]).toContain("where conname = 'chk_phone_call_attempts_livekit_target'");

    const onSettings = alters
      .filter((s) => s.startsWith('alter table screening_v2.livekit_usage_settings'))
      .map((s) => s.slice('alter table screening_v2.livekit_usage_settings'.length).trim());
    expect(onSettings).toEqual(['enable row level security']);
  });

  it('X-M3 the column is nullable with no default (no table rewrite, no writer)', () => {
    expect(FLAT).toContain('add column if not exists livekit_target text;');
    expect(FLAT).not.toMatch(/livekit_target text (not null|default)/);
  });

  it('X-M3 creates one new table, one function, and no index, trigger, view or policy', () => {
    const creates = statements().filter((s) => s.startsWith('create'));
    const tables = creates.filter((s) => s.startsWith('create table'));
    expect(tables).toHaveLength(1);
    expect(tables[0]).toMatch(/^create table if not exists screening_v2\.livekit_usage_settings \(/);
    expect(creates.filter((s) => /^create (or replace )?function/.test(s))).toHaveLength(1);
    expect(FLAT).not.toMatch(/\bcreate (unique )?index\b/);
    expect(FLAT).not.toMatch(/\bcreate (or replace )?(constraint )?trigger\b/);
    expect(FLAT).not.toMatch(/\bcreate (or replace )?(materialized )?view\b/);
    expect(FLAT).not.toMatch(/\bcreate policy\b/);
  });

  it('X-M3 leaves v_webrtc_minutes_estimate and the R1 pool gate alone', () => {
    expect(FLAT).not.toContain('v_webrtc_minutes_estimate');
    expect(FLAT).not.toContain('r1_settings');
    expect(FLAT).not.toContain('r1_capacity_snapshot');
    expect(FLAT).not.toContain('r1_budget_month');
  });

  it('X-M3 seeds the singleton idempotently (an operator change survives a re-run)', () => {
    expect(FLAT).toContain(
      'insert into screening_v2.livekit_usage_settings (singleton) values (true) on conflict (singleton) do nothing;',
    );
  });
});

describe('0232 function posture (R-M4)', () => {
  it('R-M4 is security definer with `set search_path = pg_catalog, screening_v2` and no other set clause', () => {
    const header = functionHeader();
    expect(header).toContain('security definer');
    expect(header).toContain('set search_path = pg_catalog, screening_v2');
    expect(header.match(/\bset\s+[a-z_.]+\s*(=|to)/g) ?? []).toHaveLength(1);
    expect(header).toContain('returns jsonb');
    expect(header).toContain('language plpgsql');
    expect(header).toContain('stable');
    expect(header).toContain(`${FN}( p_month_start date, p_now timestamptz default now() )`);
  });

  it('X-M4 no SET clause is added to the function anywhere else (no alter function ... set)', () => {
    expect(FLAT).not.toMatch(/alter function[^;]*\bset\b/);
    // The only other SET in the file is the transaction-local lock timeout.
    const sets = statements().filter((s) => /^set\b/.test(s));
    expect(sets).toEqual(["set local lock_timeout = '10s'"]);
  });

  it('X-M4 the body sets nothing (no set_config, no SET inside plpgsql)', () => {
    const body = functionBody();
    expect(body).not.toMatch(/\bset_config\s*\(/);
    expect(body).not.toMatch(/(^|;|\bbegin)\s*set\s/);
  });
});

describe('0232 the calibrated meter (R-M5)', () => {
  it('R-M5 phone_startup_seconds defaults to 19', () => {
    expect(FLAT).toMatch(/phone_startup_seconds smallint not null default 19\b/);
  });

  it('X-M5 the settings defaults are the Ship plan and 70 / 90', () => {
    expect(FLAT).toMatch(/plan_label text not null default 'ship'/);
    expect(FLAT).toMatch(/webrtc_allowance_minutes integer not null default 150000\b/);
    expect(FLAT).toMatch(/sip_allowance_minutes integer not null default 5000\b/);
    expect(FLAT).toMatch(/warn_percent smallint not null default 70\b/);
    expect(FLAT).toMatch(/alert_percent smallint not null default 90\b/);
  });

  it('X-M5 the meter expression is exactly the calibrated one (the 19 s belongs to it)', () => {
    const body = functionBody();
    // Each row floored at 0 and capped at 3,600 s; WebRTC minus the start-up seconds.
    expect(body).toContain(
      "'sip_seconds', coalesce(sum(least(3600, greatest(0, extract(epoch from (a.end_at - a.answered_at))))) filter (where a.answered_at is not null and a.end_at is not null), 0)",
    );
    expect(body).toContain(
      "'webrtc_seconds', coalesce(sum(least(3600, greatest(0, extract(epoch from (a.end_at - a.created_at)) - v_startup))) filter (where a.end_at is not null), 0)",
    );
    expect(body).toContain(
      "'cloud_calls', count(*) filter (where a.end_at is not null and extract(epoch from (a.end_at - a.created_at)) > v_startup)",
    );
    expect(body).toContain("'live_calls', count(*) filter (where a.is_live)");
    // Every row not stamped selfhost: null and cloud both count.
    expect(body).toContain("and x.livekit_target is distinct from 'selfhost'");
    // The UTC calendar month by attempt start.
    expect(body).toContain("v_lo := p_month_start::timestamp at time zone 'utc'");
    expect(body).toContain("v_hi := (p_month_start + interval '1 month')::timestamp at time zone 'utc'");
    expect(body).toContain('where x.created_at >= v_lo and x.created_at < v_hi');
    // The end: observed first, then ended, then p_now for a live call only.
    expect(body).toContain(
      "coalesce( x.observed_ended_at, x.ended_at, case when x.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine') and x.lease_expires_at > p_now then p_now end ) as end_at",
    );
    // The start-up constant is read from the settings row, never hard-coded in the body.
    expect(body).toContain('select s.phone_startup_seconds into v_startup from screening_v2.livekit_usage_settings s where s.singleton');
    expect(body).not.toMatch(/\b19\b/);
  });

  it('X-M5 refuses a month start that is not the 1st and reports missing settings', () => {
    const body = functionBody();
    expect(body).toContain("date_trunc('month', p_month_start)::date <> p_month_start");
    expect(body).toContain("jsonb_build_object('status', 'invalid_request')");
    expect(body).toContain("jsonb_build_object('status', 'settings_missing')");
  });
});

describe('0232 grants and RLS (R-M6)', () => {
  it('R-M6 the function: revoke all from public, anon, authenticated; grant execute to service_role', () => {
    expect(FLAT).toContain(`revoke all on function ${FN}(date, timestamptz) from public, anon, authenticated;`);
    expect(FLAT).toContain(`grant execute on function ${FN}(date, timestamptz) to service_role;`);
    // Nobody else is granted anything on it.
    const grants = statements().filter((s) => s.startsWith('grant') && s.includes(FN));
    expect(grants).toEqual([`grant execute on function ${FN}(date, timestamptz) to service_role`]);
  });

  it('R-M6 the table: RLS on, revoke all from public, anon, authenticated; grant select to service_role', () => {
    expect(FLAT).toContain('alter table screening_v2.livekit_usage_settings enable row level security;');
    expect(FLAT).toContain('revoke all on table screening_v2.livekit_usage_settings from public, anon, authenticated;');
    expect(FLAT).toContain('grant select on table screening_v2.livekit_usage_settings to service_role;');
    const grants = statements().filter((s) => s.startsWith('grant') && s.includes('livekit_usage_settings'));
    expect(grants).toEqual(['grant select on table screening_v2.livekit_usage_settings to service_role']);
    // The revoke comes before the grant, so the grant is what stands.
    expect(FLAT.indexOf('revoke all on table screening_v2.livekit_usage_settings')).toBeLessThan(
      FLAT.indexOf('grant select on table screening_v2.livekit_usage_settings'),
    );
  });

  it('X-M6 no grant to anon or authenticated anywhere', () => {
    for (const s of statements().filter((x) => x.startsWith('grant'))) {
      expect(s, s).not.toMatch(/\bto\b[^;]*\b(anon|authenticated|public)\b/);
    }
  });
});

describe('0232 registration (R-M7)', () => {
  it('R-M7 the assert file starts with -- 0232, runs in one transaction and rolls back', () => {
    expect(ASSERT.trimStart()).toMatch(/^-- 0232/);
    expect(ASSERT).toMatch(/\nbegin;\n/);
    expect(ASSERT.trimEnd().endsWith('rollback;')).toBe(true);
  });

  it('R-M7 the runner feeds the assert file to psql with ON_ERROR_STOP', () => {
    expect(existsSync(path.join(root, 'scripts/test-livekit-usage.sh'))).toBe(true);
    expect(RUNNER).toContain('< "$TESTS/livekit_usage_assert.sql"');
    expect(RUNNER).toContain('ON_ERROR_STOP=1');
    expect(RUNNER).toContain('psql -U postgres -d postgres');
    expect(RUNNER).toContain('set -euo pipefail');
  });

  it('R-M7 supabase-test.sh runs the suite and stops on failure', () => {
    expect(SUITE).toContain('bash scripts/test-livekit-usage.sh');
    const at = SUITE.indexOf('bash scripts/test-livekit-usage.sh');
    const block = SUITE.slice(at, at + 400);
    expect(block).toMatch(/PIPESTATUS\[0\]/);
    expect(block).toMatch(/exit 1/);
  });

  it('R-M7 both CI path lists name the runner', () => {
    const lines = CI.split('\n').filter((l) => l.trim() === "- 'scripts/test-livekit-usage.sh'");
    expect(lines).toHaveLength(2);
  });

  it('X-M7 the runner hands the migration to the suite so R-U19 really re-applies it', () => {
    // livekit_usage_assert.sql re-applies 0232 with `\i :migration_file` (R-U19) and fails
    // without it: the runner must copy the migration into the container and pass its path.
    expect(RUNNER).toContain('0232_livekit_cloud_usage_warning.sql');
    expect(RUNNER).toMatch(/-v migration_file=/);
  });

  it('X-M7 the assert file covers every R-U rule', () => {
    for (let n = 1; n <= 19; n += 1) {
      expect(ASSERT, `R-U${n}`).toMatch(new RegExp(`'R-U${n} `));
    }
  });
});
