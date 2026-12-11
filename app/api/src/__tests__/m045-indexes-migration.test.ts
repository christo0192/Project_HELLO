/**
 * Migration 0181 (M045 S2): two partial indexes for two background reads that scanned whole
 * tables (job_queue by reap_completed_jobs, ashby_progress_runs by the 0139 open-backfill checks).
 *
 * Text-level pins of its posture and of the match between each index predicate and the WHERE of
 * the functions it serves. The behaviour (the plans read the indexes, the real functions make no
 * sequential scan with them and return the same results with and without them) is proven on real
 * Postgres by app/supabase/tests/m045_indexes_assert.sql, run by scripts/test-m045-indexes.sh
 * inside scripts/supabase-test.sh (the Supabase CI job).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const MIGRATIONS = 'app/supabase/migrations';
const FILE = '0181_m045_reap_and_backfill_indexes.sql';
const read = (p: string): string => readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const flat = (sql: string): string => sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();

const SQL = read(`${MIGRATIONS}/${FILE}`);
const CODE = flat(SQL);
const M0038 = flat(read(`${MIGRATIONS}/0038_recording_finalize_convergence.sql`));
const M0139 = flat(read(`${MIGRATIONS}/0139_ashby_progress_worker.sql`));
const ASSERT = read('app/supabase/tests/m045_indexes_assert.sql');
const RUNNER = read('scripts/test-m045-indexes.sh');
const SUITE = read('scripts/supabase-test.sh');
const CI = read('.github/workflows/supabase-ci.yml');

describe('0181 shape', () => {
  it('is the only 0181 migration', () => {
    const files = readdirSync(path.join(root, MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0181_'))).toEqual([FILE]);
    expect(SQL.startsWith('-- 0181 (M045 S2)')).toBe(true);
  });

  it('sets a short lock timeout first and reloads the schema cache last', () => {
    expect(CODE.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(CODE.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('creates exactly the two indexes, idempotently, and nothing else', () => {
    const created = [...CODE.matchAll(/create (unique )?index (if not exists )?([a-z0-9_]+)/g)];
    // job_queue LAST: its SHARE lock is then held only for its own build and the commit.
    expect(created.map((m) => m[3])).toEqual(['idx_ashby_progress_runs_open_backfill', 'idx_job_queue_completed_at']);
    expect(created.every((m) => m[1] === undefined && m[2] === 'if not exists ')).toBe(true);
    expect(CODE).not.toMatch(/\bconcurrently\b/);
    expect(CODE).not.toMatch(/\b(drop|alter|truncate|insert|update|delete|grant|revoke)\b/);
    expect(CODE).not.toMatch(/\bcreate (or replace )?(table|view|function|trigger|policy|type|sequence)\b/);
    expect(CODE).not.toMatch(/ashby_application_links/);
  });

  it('indexes job_queue on completed_at, partial on the reap\'s own WHERE', () => {
    expect(CODE).toContain(
      'create index if not exists idx_job_queue_completed_at on screening_v2.job_queue (completed_at) '
      + "where status = 'completed' and completed_at is not null;",
    );
    // The reaper (its only definition) filters and orders exactly so.
    expect(M0038).toContain(
      "from screening_v2.job_queue where status = 'completed' and completed_at is not null "
      + 'and completed_at < p_now - make_interval(secs => v_age) order by completed_at asc limit v_limit for update skip locked',
    );
    const later = readdirSync(path.join(root, MIGRATIONS)).filter((f) => f.endsWith('.sql') && f > '0038_recording_finalize_convergence.sql');
    for (const f of later) {
      expect(read(`${MIGRATIONS}/${f}`), `${f} redefines reap_completed_jobs`).not.toMatch(/function screening_v2\.reap_completed_jobs\b/);
    }
  });

  it('indexes ashby_progress_runs on started_at desc, partial on the open-backfill WHERE all four 0139 readers write', () => {
    expect(CODE).toContain(
      'create index if not exists idx_ashby_progress_runs_open_backfill on screening_v2.ashby_progress_runs (started_at desc) '
      + "where mode = 'backfill' and finished_at is null;",
    );
    // claim_ashby_progress_due (twice), record_ashby_progress_run, start_ashby_progress_backfill and
    // ashby_progress_overview: the predicate, newest first.
    expect(M0139.match(/where (r\.)?mode = 'backfill' and (r\.)?finished_at is null/g)).toHaveLength(5);
    expect(M0139.match(/where (r\.)?mode = 'backfill' and (r\.)?finished_at is null order by (r\.)?started_at desc limit 1/g)).toHaveLength(4);
  });
});

describe('0181 registration', () => {
  it('the SQL suite runs in supabase-check on the complete chain, in one rolled-back transaction', () => {
    expect(ASSERT.trimStart()).toMatch(/^-- 0181/);
    expect(ASSERT).toMatch(/\nbegin;\n/);
    expect(ASSERT.trimEnd().endsWith('rollback;')).toBe(true);
    expect(RUNNER).toContain('< "$TESTS/m045_indexes_assert.sql"');
    expect(RUNNER).toContain('ON_ERROR_STOP=1');
    expect(SUITE).toContain('bash scripts/test-m045-indexes.sh');
    expect(CI.match(/- 'scripts\/test-m045-indexes\.sh'/g)).toHaveLength(2);
  });

  it('the SQL suite proves the plans and the unchanged results, without turning a planner switch off', () => {
    expect(ASSERT).toContain("using idx_job_queue_completed_at on job_queue");
    expect(ASSERT).toContain("using idx_ashby_progress_runs_open_backfill on ashby_progress_runs");
    expect(ASSERT).toContain('pg_stat_get_xact_numscans');
    expect(ASSERT).toContain("execute format('drop index screening_v2.%I', p_index);");
    expect(ASSERT).not.toMatch(/enable_(seqscan|indexscan|bitmapscan|indexonlyscan)/);
  });
});

describe('the recording reap cadence (M045 S2)', () => {
  it('defaults to 15 minutes and stays overridable by RECORDING_JOB_REAP_MS', () => {
    const env = read('app/api/src/lib/env.ts');
    expect(env).toContain("recordingJobReapMs: positiveInt('RECORDING_JOB_REAP_MS', 900_000, 60_000, 86_400_000),");
    expect(read('app/api/.env.example')).toContain('RECORDING_JOB_REAP_MS=900000');
  });
});
