/**
 * Static guarantees for migration 0184 (M045 S6: the funnel roll-up writes only what changed).
 * The behaviour (parity with the rebuild, no write when nothing changed, the frozen past, the
 * grants) runs on real Postgres in app/supabase/tests/m045_funnel_diff_assert.sql; these keep the
 * text honest without a database:
 *
 *   - it ADDS two functions and redefines nothing: refresh_funnel_rollup and
 *     rebuild_funnel_stage_daily_job stay exactly as 0162 declared them;
 *   - the rows it computes come from the SAME selects: each copied CTE (intake, cohort, hr) and
 *     the join that combines them equal 0162's, comments and spacing aside;
 *   - the lock is refresh_funnel_rollup's, the heartbeat is conditional, and unchanged rows are
 *     never offered to the insert;
 *   - grants: the diff is service-role only, the job helper owner-only;
 *   - the SQL assert file is wired into the Supabase CI run before the partner suite, and into
 *     both path filters.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const migrations = path.join(root, 'app/supabase/migrations');
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const read = (rel: string): string => lf(readFileSync(path.join(root, rel), 'utf8'));

const FILE = '0184_m045_funnel_rollup_diff.sql';
const SQL = read(`app/supabase/migrations/${FILE}`);
const CODE = SQL.replace(/--[^\n]*/g, '');
const M0162 = read('app/supabase/migrations/0162_funnel_job_rollup.sql');

/** Comments out, whitespace collapsed: the text a parser sees. */
const norm = (s: string): string => s.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();

function declaration(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, `${name} must be declared`).toBeGreaterThanOrEqual(0);
  const end = sql.indexOf('\n$$;', start);
  expect(end, `${name} must close with $$;`).toBeGreaterThan(start);
  return sql.slice(start, end + 4);
}

/** One CTE's body: from `<name> as (` to the parenthesis that closes it. */
function cte(body: string, name: string): string {
  const open = body.search(new RegExp(`\\b${name} as \\(`));
  expect(open, `CTE ${name}`).toBeGreaterThanOrEqual(0);
  let i = body.indexOf('(', open);
  let depth = 0;
  for (; i < body.length; i += 1) {
    if (body[i] === '(') depth += 1;
    if (body[i] === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return norm(body.slice(open, i + 1));
}

/** The join that combines the three CTEs: from `from intake i` to the end of the hr join's condition. */
function combine(body: string): string {
  const start = body.indexOf('from intake i');
  expect(start).toBeGreaterThan(0);
  const hrJoin = body.indexOf('left join hr', start);
  const end = body.indexOf('coalesce(i.', body.indexOf('is not distinct from', hrJoin));
  const close = body.indexOf(')', end);
  return norm(body.slice(start, close + 1));
}

describe('0184 shape', () => {
  it('is the only 0184 migration, lock timeout first, schema reload last', () => {
    const files = readdirSync(migrations).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    expect(files.filter((f) => f.startsWith('0184_'))).toEqual([FILE]);
    expect(CODE.trimStart().startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('adds exactly two functions and redefines nothing else', () => {
    expect([...CODE.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]))
      .toEqual(['diff_funnel_stage_daily_job', 'refresh_funnel_rollup_diff']);
    expect(CODE).not.toMatch(/create (or replace )?(table|view|index|trigger)/i);
    expect(CODE).not.toMatch(/\b(alter|drop|truncate)\b/i);
  });

  it('writes only the two roll-up tables and the heartbeat', () => {
    const written = [...CODE.matchAll(/\b(?:insert into|update|delete from)\s+screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]);
    expect(new Set(written)).toEqual(new Set(['funnel_stage_daily', 'funnel_stage_daily_job', 'funnel_rollup_runs']));
  });
});

describe('0162 is still the newest rebuild', () => {
  it('no later migration redeclares refresh_funnel_rollup or rebuild_funnel_stage_daily_job', () => {
    // 0184 copies their selects. A later migration that changes either one must
    // change 0184's copy in the same pull request, and this test is where that
    // is noticed: point the comparison below at the new declaration.
    const later = readdirSync(migrations)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f > '0162_funnel_job_rollup.sql')
      .sort();
    for (const f of later) {
      const code = lf(readFileSync(path.join(migrations, f), 'utf8')).replace(/--[^\n]*/g, '');
      for (const fn of ['refresh_funnel_rollup', 'rebuild_funnel_stage_daily_job']) {
        expect(
          new RegExp(`create\\s+(or\\s+replace\\s+)?function\\s+screening_v2\\.${fn}\\s*\\(`, 'i').test(code),
          `${f} redeclares ${fn}: refresh_funnel_rollup_diff (0184) copies its select from 0162, so it must be updated to the new declaration and this pin moved to ${f}`,
        ).toBe(false);
      }
    }
  });
});

describe('0184 computes the rows with 0162\'s selects', () => {
  const roleRebuild = declaration(M0162, 'refresh_funnel_rollup');
  const jobRebuild = declaration(M0162, 'rebuild_funnel_stage_daily_job');
  const roleDiff = declaration(SQL, 'refresh_funnel_rollup_diff');
  const jobDiff = declaration(SQL, 'diff_funnel_stage_daily_job');

  for (const name of ['intake', 'cohort', 'hr']) {
    it(`role table: the ${name} CTE is the rebuild's`, () => {
      expect(cte(roleDiff, name)).toBe(cte(roleRebuild, name));
    });
    it(`job table: the ${name} CTE is the rebuild's`, () => {
      expect(cte(jobDiff, name)).toBe(cte(jobRebuild, name));
    });
  }

  it('the three CTEs are combined by the same joins', () => {
    expect(combine(roleDiff)).toBe(combine(roleRebuild));
    expect(combine(jobDiff)).toBe(combine(jobRebuild));
  });

  it('casts every value to its column type, as the rebuild\'s insert does by assignment', () => {
    const desired = cte(roleDiff, 'desired');
    for (const col of ['entered_parse', 'dialed', 'attempts_total', 'connects_total', 'hr_unknown', 'candidates_total']) {
      expect(desired).toMatch(new RegExp(`::integer as ${col}\\b`));
    }
    expect(desired).toMatch(/::bigint as total_call_seconds\b/);
    expect(desired).toMatch(/\(ch\.median_ttfc_sec\)::numeric as median_ttfc_sec\b/);
    expect(desired).toMatch(/\(ch\.p95_ttfc_sec\)::numeric as p95_ttfc_sec\b/);
  });
});

describe('0184 writes nothing when nothing changed', () => {
  const roleDiff = norm(declaration(SQL, 'refresh_funnel_rollup_diff'));
  const jobDiff = norm(declaration(SQL, 'diff_funnel_stage_daily_job'));

  it('takes refresh_funnel_rollup\'s advisory lock, and answers busy without work when it loses it', () => {
    const lock = "if not pg_try_advisory_xact_lock(hashtext('screening_v2.funnel_rollup_refresh')) then return jsonb_build_object('status', 'busy'); end if;";
    expect(roleDiff).toContain(lock);
    expect(norm(declaration(M0162, 'refresh_funnel_rollup'))).toContain(lock);
    // The lock is the first statement: nothing is read or written before it.
    expect(roleDiff.indexOf(lock)).toBeLessThan(roleDiff.indexOf('with intake as'));
  });

  it('offers the insert only the rows that differ, and deletes only vanished grain keys', () => {
    for (const fn of [roleDiff, jobDiff]) {
      expect(fn).toContain('from changed on conflict');
      expect(fn).toMatch(/changed as \( select d\.\* from desired d where not exists \(/);
      expect(fn).toMatch(/is distinct from \(excluded\./);
      expect(fn).toMatch(/delete from screening_v2\.funnel_stage_daily(_job)? t where .* and not exists \( select 1 from desired d/);
    }
  });

  it('stamps the heartbeat only when a row changed (or none exists), with now()', () => {
    expect(roleDiff).toContain(
      'v_stamp := (v_role_changed + v_job_changed) > 0 or not exists (select 1 from screening_v2.funnel_rollup_runs where id = 1); if v_stamp then insert into screening_v2.funnel_rollup_runs',
    );
    expect(roleDiff).toContain("values (1, now(), v_window_start, v_rows)");
  });

  it('is service-role only; the job helper is owner-only', () => {
    expect(CODE).toMatch(/revoke all on function screening_v2\.refresh_funnel_rollup_diff\(timestamptz, integer\)\s+from public, anon, authenticated;/);
    expect(CODE).toMatch(/grant execute on function screening_v2\.refresh_funnel_rollup_diff\(timestamptz, integer\) to service_role;/);
    expect(CODE).toMatch(/revoke all on function screening_v2\.diff_funnel_stage_daily_job\(date\)\s+from public, anon, authenticated, service_role;/);
    expect(CODE).not.toMatch(/grant execute on function screening_v2\.diff_funnel_stage_daily_job/);
    expect(roleDiff).toContain('security definer set search_path = pg_catalog, screening_v2');
    expect(jobDiff).toContain('security invoker set search_path = pg_catalog, screening_v2');
  });
});

describe('0184 SQL proof is wired into CI', () => {
  const runner = read('scripts/test-m045-funnel-diff.sh');
  const suite = read('scripts/supabase-test.sh');
  const ci = read('.github/workflows/supabase-ci.yml');

  it('the runner applies the assert file to the full stack', () => {
    expect(runner).toContain('app/supabase/tests');
    expect(runner).toContain('m045_funnel_diff_assert.sql');
    expect(runner).toContain('ON_ERROR_STOP=1');
  });

  it('runs before the partner suite, which stays last', () => {
    const mine = suite.indexOf('bash scripts/test-m045-funnel-diff.sh');
    const partner = suite.indexOf('bash scripts/test-ashby-partner.sh');
    expect(mine).toBeGreaterThan(0);
    expect(partner).toBeGreaterThan(mine);
  });

  it('is in both path filters', () => {
    expect(ci.split("- 'scripts/test-m045-funnel-diff.sh'").length - 1).toBe(2);
  });
});
