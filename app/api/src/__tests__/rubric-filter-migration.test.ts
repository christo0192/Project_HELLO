/**
 * Migration 0183 (rubric filter): four read-only scorecard functions behind the Candidates rubric
 * filter. Text-level pins of its posture; the behaviour (exact mapping within each assessment's own
 * scorecard version, nulls for every unratable row, the bounds and the grants) is proven on real
 * Postgres by app/supabase/tests/rubric_filter_assert.sql, run by scripts/test-rubric-filter.sh inside
 * scripts/supabase-test.sh (the Supabase CI job).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const MIGRATIONS = 'app/supabase/migrations';
const FILE = '0183_candidates_rubric_filter.sql';
const read = (p: string): string => readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const flat = (sql: string): string => sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();

const SQL = read(`${MIGRATIONS}/${FILE}`);
const CODE = flat(SQL);
const ASSERT = read('app/supabase/tests/rubric_filter_assert.sql');
const RUNNER = read('scripts/test-rubric-filter.sh');
const SUITE = read('scripts/supabase-test.sh');
const CI = read('.github/workflows/supabase-ci.yml');

const FUNCTIONS = [
  'screening_v2.rubric_metric_def(text, jsonb)',
  'screening_v2.assessment_rubric(screening_v2.assessments)',
  'screening_v2.assessment_rubrics(uuid[])',
  'screening_v2.role_rubric_metrics(uuid[])',
];

describe('0183 shape', () => {
  it('is the only 0183 migration, after 0181', () => {
    const files = readdirSync(path.join(root, MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0183_'))).toEqual([FILE]);
    expect(files.indexOf(FILE)).toBeGreaterThan(files.indexOf('0181_m045_reap_and_backfill_indexes.sql'));
    expect(SQL.startsWith('-- 0183 (M045 rubric filter)')).toBe(true);
  });

  it('sets a short lock timeout first and reloads the schema cache last', () => {
    expect(CODE.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(CODE.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('only creates the four functions: no table, column, row, index, trigger or policy change', () => {
    const created = [...CODE.matchAll(/create or replace function (screening_v2\.[a-z_]+)\(/g)].map((m) => m[1]);
    expect(created).toEqual([
      'screening_v2.rubric_metric_def', 'screening_v2.assessment_rubric', 'screening_v2.assessment_rubrics', 'screening_v2.role_rubric_metrics',
    ]);
    expect(CODE).not.toMatch(/\b(alter table|create table|create index|drop |truncate|insert into|update screening_v2|delete from|create trigger|create policy)\b/);
    expect(CODE).not.toMatch(/security definer/);
  });

  it('makes the fingerprint IMMUTABLE and the rest STABLE, each with a pinned search_path, executable by service_role only', () => {
    expect(CODE.match(/\bimmutable set search_path = pg_catalog, screening_v2 as \$\$/g)).toHaveLength(1);
    expect(CODE.match(/\bstable set search_path = pg_catalog, screening_v2 as \$\$/g)).toHaveLength(3);
    for (const fn of FUNCTIONS) {
      expect(CODE).toContain(`revoke all on function ${fn} from public, anon, authenticated;`);
      expect(CODE).toContain(`grant execute on function ${fn} to service_role;`);
    }
    expect(CODE).not.toMatch(/grant execute on function [^;]+ to (anon|authenticated|public)/);
  });

  it('maps a result by configMetricId within the assessment\'s own scorecard version, never by name', () => {
    expect(CODE).toContain('on m.scorecard_version_id = p_assessment.scorecard_version_id and m.id::text = (e ->> \'configMetricId\')');
    expect(CODE).toContain('p_assessment.schema_version = 2 and p_assessment.score_scale_max = 4');
    // A level only for a scored entry (the scorer's MetricEvidenceStatus), with its definition's fingerprint.
    expect(CODE).toContain("case when (e ->> 'evidenceStatus') = 'scored' and jsonb_typeof(e -> 'score') = 'number'");
    expect(CODE).toContain('screening_v2.rubric_metric_def(m.instruction, m.rubric)');
  });

  it('fingerprints the definition (instruction and rubric) only, never the weight, name or order', () => {
    expect(CODE).toContain(
      "md5(coalesce(btrim(regexp_replace(p_instruction, '\\s+', ' ', 'g')), '') || chr(10) || coalesce(p_rubric::text, '')), 12)",
    );
    const fn = CODE.slice(CODE.indexOf('function screening_v2.rubric_metric_def'), CODE.indexOf('comment on function screening_v2.rubric_metric_def'));
    expect(fn).not.toMatch(/weight|name|display_order/);
    expect(CODE).not.toMatch(/m\.name\s*=|->> 'name'/);
  });

  it('bounds both batch functions at 500 ids, and answers the role metrics as ONE value (no row cap)', () => {
    expect(CODE.match(/if coalesce\(cardinality\(p_[a-z_]+\), 0\) > 500 then/g)).toHaveLength(2);
    expect(CODE).toContain('function screening_v2.role_rubric_metrics(p_role_ids uuid[]) returns jsonb');
  });
});

describe('0183 registration', () => {
  it('the SQL suite runs in supabase-check on the complete chain, in one rolled-back transaction', () => {
    expect(ASSERT.trimStart()).toMatch(/^-- 0183/);
    expect(ASSERT).toMatch(/\nbegin;\n/);
    expect(ASSERT.trimEnd().endsWith('rollback;')).toBe(true);
    expect(RUNNER).toContain('< "$TESTS/rubric_filter_assert.sql"');
    expect(RUNNER).toContain('ON_ERROR_STOP=1');
    expect(SUITE).toContain('bash scripts/test-rubric-filter.sh');
    expect(SUITE.indexOf('bash scripts/test-rubric-filter.sh')).toBeLessThan(SUITE.indexOf('bash scripts/test-ashby-partner.sh'));
    expect(CI.match(/- 'scripts\/test-rubric-filter\.sh'/g)).toHaveLength(2);
  });

  it('the SQL suite covers every case the filter relies on', () => {
    for (const needle of [
      'B shares the communication key with A',
      'never another version',
      'two versions of ONE role with a different Communication rubric text: the fingerprints differ',
      'a version that changed only the weight keeps the fingerprint',
      'a score on an insufficient-evidence entry is null',
      'a five-point (pre-0093) row is NULL',
      'a schema_version 1 row is NULL',
      'null for not enough evidence',
      'retired from the newest version',
      "has_function_privilege('anon', fn, 'execute')",
      'refuses 501 ids',
    ]) {
      expect(ASSERT, needle).toContain(needle);
    }
  });
});
