/**
 * Static guarantees for migration 0162 (the Dashboard's Screening numbers by Ashby job).
 * The behavioural cases (attribution by newest link, the NULL bucket, the per-day invariant
 * between the two rollups, idempotent refresh, the history fill) run against the real migrated
 * schema in app/supabase/tests/policy_tests.sql (section "0162"); these keep the text honest:
 *
 *   - it ADDS: one table, one view, one function, and a lifted refresh_funnel_rollup; it never
 *     alters, deletes from or rewrites funnel_stage_daily outside the lifted refresh body;
 *   - the refresh is 0098's body byte for byte except three marked hunks, so the role table's
 *     numbers cannot change;
 *   - the job table carries exactly the role table's counters;
 *   - everything is service-role only, and the rebuild is owner-only;
 *   - the history fill is one guarded data statement;
 *   - policy_tests.sql carries the 0162 block.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FUNNEL_COUNT_FIELDS } from '../lib/funnel/summary.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.resolve(here, '../../../supabase/migrations');
const policyTests = path.resolve(here, '../../../supabase/tests/policy_tests.sql');
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const read = (name: string): string => lf(readFileSync(path.join(migrations, name), 'utf8'));

const FILE = '0162_funnel_job_rollup.sql';
const SQL = read(FILE);
const CODE = SQL.replace(/--[^\n]*/g, '');
const M0098 = read('0098_funnel_hr_disposition.sql');

function declaration(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, `${name} must be declared`).toBeGreaterThanOrEqual(0);
  const end = sql.indexOf('\n$$;', start);
  expect(end, `${name} must close with $$;`).toBeGreaterThan(start);
  return sql.slice(start, end + 4);
}

/** The 0162 hunks: from the newline before a `-- ▼ 0162-x` line to the end of its `-- ▲ 0162-x` line. */
const HUNK = /\n[ \t]*-- ▼ 0162-([abc])[^\n]*\n[\s\S]*?\n[ \t]*-- ▲ 0162-\1[^\n]*/g;

describe('0162 shape', () => {
  it('is the only 0162 migration, with a short lock timeout first and the schema-cache reload last', () => {
    const files = readdirSync(migrations).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    expect(files.filter((f) => f.startsWith('0162_'))).toEqual([FILE]);
    expect(files.indexOf(FILE)).toBeGreaterThan(files.indexOf('0161_r1_meet_tile_report_audio.sql'));
    expect(CODE.trimStart().startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('creates exactly one table, one view and two functions (one of them the lifted refresh)', () => {
    expect([...CODE.matchAll(/create table if not exists screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]))
      .toEqual(['funnel_stage_daily_job']);
    expect([...CODE.matchAll(/create or replace view screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]))
      .toEqual(['v_funnel_candidate_job']);
    expect([...CODE.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]))
      .toEqual(['rebuild_funnel_stage_daily_job', 'refresh_funnel_rollup']);
    for (const file of readdirSync(migrations).filter((f) => f.endsWith('.sql') && f < FILE)) {
      const text = read(file);
      expect(text, `${file} must not already declare the table`).not.toMatch(/screening_v2\.funnel_stage_daily_job\b/);
      expect(text, `${file} must not already declare the view`).not.toMatch(/screening_v2\.v_funnel_candidate_job\b/);
      expect(text).not.toContain('function screening_v2.rebuild_funnel_stage_daily_job(');
    }
  });

  it('never alters, drops or truncates anything, and writes funnel_stage_daily only inside the lifted refresh', () => {
    // The one ALTER TABLE turns row level security on for the NEW table.
    expect(CODE.match(/\balter\s+table\s+[^\s;]+/gi)).toEqual(['alter table screening_v2.funnel_stage_daily_job']);
    expect(CODE).not.toMatch(/\bdrop\s+/i);
    expect(CODE).not.toMatch(/\btruncate\b/i);
    const refresh = declaration(CODE, 'refresh_funnel_rollup');
    const outside = CODE.replace(refresh, '');
    expect(outside).not.toMatch(/(?:insert into|update|delete from)\s+screening_v2\.funnel_stage_daily\b/);
  });
});

describe('0162 §4 the refresh is 0098 plus three marked hunks', () => {
  const lifted = declaration(SQL, 'refresh_funnel_rollup');
  const original = declaration(M0098, 'refresh_funnel_rollup');

  it('is byte-identical to 0098 §3 once the 0162 hunks are taken out', () => {
    expect([...lifted.matchAll(HUNK)].map((m) => m[1])).toEqual(['a', 'b', 'c']);
    expect(lifted.replace(HUNK, '')).toBe(original);
  });

  it('rebuilds the job table for the SAME window inside the lock, before the heartbeat, and answers job_rows', () => {
    const hunks = [...lifted.matchAll(HUNK)].map((m) => m[0]);
    expect(hunks[0]).toContain('v_job_rows integer;');
    expect(hunks[1]).toContain('v_job_rows := screening_v2.rebuild_funnel_stage_daily_job(v_window_start);');
    expect(hunks[2]).toContain("'job_rows', v_job_rows,");
    const lock = lifted.indexOf('pg_try_advisory_xact_lock');
    const roleInsert = lifted.indexOf('insert into screening_v2.funnel_stage_daily (');
    const rebuild = lifted.indexOf('rebuild_funnel_stage_daily_job(v_window_start)');
    const heartbeat = lifted.indexOf('insert into screening_v2.funnel_rollup_runs');
    expect(lock).toBeGreaterThan(0);
    expect(roleInsert).toBeGreaterThan(lock);
    expect(rebuild).toBeGreaterThan(roleInsert);
    expect(heartbeat).toBeGreaterThan(rebuild);
    // The heartbeat still records the role table's count, and the answer keeps its three keys.
    expect(lifted).toContain('values (1, now(), v_window_start, v_rows)');
    expect(lifted).toMatch(/'status', 'ok',\n {4}'rows', v_rows,[\s\S]*'window_start', v_window_start\n {2}\);/);
  });

  it('keeps the signature and the grants', () => {
    expect(CODE).toContain('revoke all on function screening_v2.refresh_funnel_rollup(timestamptz, integer) from public;');
    expect(CODE).toContain('grant execute on function screening_v2.refresh_funnel_rollup(timestamptz, integer) to service_role;');
    expect(lifted).toContain('p_now         timestamptz default now(),\n  p_window_days integer default 30\n)\nreturns jsonb');
  });
});

describe('0162 §1 the job table mirrors the role table', () => {
  const table = CODE.slice(
    CODE.indexOf('create table if not exists screening_v2.funnel_stage_daily_job ('),
    CODE.indexOf('\n);', CODE.indexOf('create table if not exists screening_v2.funnel_stage_daily_job (')),
  );

  it('holds every counter the summary sums, plus the two percentiles, keyed by a nullable job_mapping_id', () => {
    for (const field of FUNNEL_COUNT_FIELDS) {
      expect(table, field).toMatch(new RegExp(`\\n  ${field} +(?:integer|bigint) +not null default 0,`));
    }
    expect(table).toMatch(/\n  job_mapping_id +uuid,/);
    expect(table).toMatch(/\n  median_ttfc_sec +numeric,/);
    expect(table).toMatch(/\n  p95_ttfc_sec +numeric,/);
    expect(table).not.toMatch(/\brole_id\b/);
    expect(table).not.toMatch(/\breferences\b/);
  });

  it('has the unique NULLS NOT DISTINCT grain and is service-role only with RLS on', () => {
    expect(CODE).toMatch(/create unique index if not exists uq_funnel_stage_daily_job_grain\n {2}on screening_v2\.funnel_stage_daily_job \(cohort_day, job_mapping_id\) nulls not distinct;/);
    expect(CODE).toContain('alter table screening_v2.funnel_stage_daily_job enable row level security;');
    expect(CODE).toContain('revoke all on screening_v2.funnel_stage_daily_job from anon, authenticated, public;');
    expect(CODE).toContain('grant all privileges on screening_v2.funnel_stage_daily_job to service_role;');
    expect(CODE).not.toMatch(/create policy/i);
  });
});

describe('0162 §2 the candidate-to-job rule', () => {
  it('is the newest link per candidate (updated_at desc, id desc), security_invoker, service-role only', () => {
    const start = CODE.indexOf('create or replace view screening_v2.v_funnel_candidate_job');
    const view = CODE.slice(start, CODE.indexOf(';', start) + 1);
    expect(view.replace(/\s+/g, ' ')).toBe(
      'create or replace view screening_v2.v_funnel_candidate_job with (security_invoker = true) as '
        + 'select distinct on (l.candidate_id) l.candidate_id, l.job_mapping_id '
        + 'from screening_v2.ashby_application_links l where l.candidate_id is not null '
        + 'order by l.candidate_id, l.updated_at desc, l.id desc;',
    );
    expect(CODE).toContain('revoke all on screening_v2.v_funnel_candidate_job from anon, authenticated, public;');
    expect(CODE).toContain('grant select on screening_v2.v_funnel_candidate_job to service_role;');
  });
});

describe('0162 §3 the rebuild', () => {
  const rebuild = declaration(CODE, 'rebuild_funnel_stage_daily_job');

  it('is invoker rights with a pinned search_path, and no role may run it', () => {
    expect(rebuild).toMatch(/\)\nreturns integer\nlanguage plpgsql\nsecurity invoker\nset search_path = pg_catalog, screening_v2\nas \$\$/);
    expect(CODE).toContain('revoke all on function screening_v2.rebuild_funnel_stage_daily_job(date)\n  from public, anon, authenticated, service_role;');
    expect(CODE).not.toMatch(/grant [^;]*rebuild_funnel_stage_daily_job/);
  });

  it('writes only the job table, reads the three funnel views by name, and attributes each intake kind', () => {
    expect([...rebuild.matchAll(/(?:insert into|update|delete from)\s+screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]))
      .toEqual(['funnel_stage_daily_job', 'funnel_stage_daily_job']);
    for (const view of ['v_funnel_intake', 'v_funnel_candidate', 'v_funnel_hr_state', 'v_funnel_candidate_job']) {
      expect(rebuild, view).toContain(`screening_v2.${view} `);
    }
    expect(rebuild.replace(/\s+/g, ' ')).toContain(
      "case fi.entity_kind when 'candidate' then cj.job_mapping_id when 'ashby_ingestion' then il.job_mapping_id end as job_mapping_id",
    );
    // Every source filtered by the same window, NULL = every day.
    expect(rebuild.match(/p_window_start is null or/g)?.length).toBe(4);
  });
});

describe('0162 §5 the history fill', () => {
  it('is one guarded data statement over the new table only', () => {
    expect(CODE).toContain(
      'select screening_v2.rebuild_funnel_stage_daily_job(null)\n where not exists (select 1 from screening_v2.funnel_stage_daily_job);',
    );
    expect(CODE.match(/rebuild_funnel_stage_daily_job\(null\)/g)?.length).toBe(1);
  });
});

describe('0162 policy tests', () => {
  const suite = lf(readFileSync(policyTests, 'utf8'));
  const begin = suite.indexOf('-- ==== 0162 BEGIN');
  const end = suite.indexOf('-- ==== 0162 END ====');
  const block = suite.slice(begin, end);

  it('carries a 0162 block before the verdict', () => {
    expect(begin).toBeGreaterThan(suite.indexOf('-- ==== 0157 END ===='));
    expect(end).toBeGreaterThan(begin);
    expect(end).toBeLessThan(suite.indexOf('_policy_tests.results order by id'));
  });

  it('exercises grants, the newest-link rule, the NULL bucket, the invariant, idempotence and the history fill', () => {
    for (const needle of [
      'has_table_privilege(\'anon\', \'screening_v2.funnel_stage_daily_job\'',
      'has_function_privilege(\'service_role\', \'screening_v2.rebuild_funnel_stage_daily_job(date)\'',
      'the newest link decides the job',
      'a newest link with NO mapping gives NULL',
      'INVARIANT for every day of the window',
      'candidates in the job table total the candidates of v_funnel_candidate',
      'a second refresh is idempotent on both tables',
      "the every-day rebuild (the migration''s history fill) writes every day",
      'the history fill is guarded',
      'deleting a mapping keeps its recorded job rows',
      '0162 fixtures leave nothing behind',
    ]) {
      expect(block, needle).toContain(needle);
    }
  });
});
