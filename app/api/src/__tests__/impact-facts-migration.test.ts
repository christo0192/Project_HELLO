/**
 * Migration 0190 (M045 S12), the Business impact read model, pinned as TEXT against the code it
 * copies. The behaviour is proven on real Postgres by app/supabase/tests/impact_application_facts_assert.sql;
 * this file makes sure the copies cannot drift silently, now or later:
 *
 *   - impact_application_compute is the LATEST declaration of v_ashby_application_impact, byte for
 *     byte, apart from its three marked hunks (M045-S12-a/b/c). If a LATER migration redeclares the
 *     view without also redeclaring impact_application_compute, this fails: re-derive the read model.
 *   - impact_application_rows_v2, impact_summary_v2 and impact_candidates_v2 are the latest
 *     declarations of the 0140 functions with exactly the stated substitutions (same later-file rule).
 *   - the migration itself creates no trigger and no index on any existing table: the triggers and the
 *     two refresh indexes exist only inside impact_facts_arm, built from impact_facts_sources(), which
 *     lists exactly the tables the view's text reads.
 *   - additive only; the three phone guard tests and the two migration list tests know the file.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../../..');
const MIGRATIONS = path.join(ROOT, 'app/supabase/migrations');
const FILE = '0190_impact_application_facts.sql';
const SQL = readFileSync(path.join(MIGRATIONS, FILE), 'utf8');
const ALL = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
const text = (f: string) => readFileSync(path.join(MIGRATIONS, f), 'utf8');

const VIEW_HEAD = 'create or replace view screening_v2.v_ashby_application_impact\n  with (security_invoker = true) as\n';
const COMPUTE_HEAD = 'create or replace function screening_v2.impact_application_compute(';
const fnHead = (name: string) => `create or replace function screening_v2.${name}(`;

/** The highest-numbered migration (any, later ones included) that contains `needle`. */
function latest(needle: string): string {
  const files = ALL.filter((f) => text(f).includes(needle));
  expect(files.length).toBeGreaterThan(0);
  return files[files.length - 1];
}

/** The view's defining query in a declaration, without the final `;`. */
function viewBody(src: string): string {
  const start = src.lastIndexOf(VIEW_HEAD) + VIEW_HEAD.length;
  const end = src.indexOf('\nfrom facts f;', start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end + '\nfrom facts f'.length);
}

/** One `create or replace function screening_v2.<name>(` declaration, through its closing `$$;`. */
function fnDecl(src: string, name: string): string {
  const start = src.lastIndexOf(fnHead(name));
  expect(start).toBeGreaterThanOrEqual(0);
  const end = src.indexOf('\n$$;', start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end + '\n$$;'.length);
}

function computeBody(src: string): string {
  const start = src.indexOf('as $compute$\n', src.lastIndexOf(COMPUTE_HEAD)) + 'as $compute$\n'.length;
  return src.slice(start, src.indexOf('\n$compute$;', start));
}

/** Lines between the `-- ▼ 0190` and `-- ▲ 0190` markers (inclusive) removed. */
function withoutHunks(src: string): { text: string; hunks: string[] } {
  const out: string[] = [];
  const hunks: string[] = [];
  let inside: string | null = null;
  for (const line of src.split('\n')) {
    const open = /-- ▼ 0190 (M045-S12-[a-z])/.exec(line);
    const close = /-- ▲ 0190 (M045-S12-[a-z])/.exec(line);
    if (open) { expect(inside).toBeNull(); inside = open[1]; hunks.push(open[1]); continue; }
    if (close) { expect(close[1]).toBe(inside); inside = null; continue; }
    if (inside === null) out.push(line);
  }
  expect(inside).toBeNull();
  return { text: out.join('\n'), hunks };
}

function sources(): Array<{ table: string; kind: string; key: string; rowLevel: boolean }> {
  const fn = fnDecl(SQL, 'impact_facts_sources');
  const rows = [...fn.matchAll(/\((\d+), '([a-z_]+)', '([a-z]+)', '([a-z_]+)',\n?\s*array\[[^\]]*\], (true|false)\)/g)];
  return rows.map((m) => ({ table: m[2], kind: m[3], key: m[4], rowLevel: m[5] === 'true' }));
}

/** A later migration that redeclares `head` must also redeclare every one of `alsoHeads`. */
function laterRedeclarationFollowed(head: string, alsoHeads: string[]): void {
  const file = latest(head);
  if (file <= FILE) return;
  const t = text(file);
  const missing = alsoHeads.filter((h) => !t.includes(h));
  expect(missing, `${file} redeclares ${head.trim()} but not the Business impact read model's copies (${missing.join(', ')}): `
    + 're-derive the impact read model (impact_application_compute and the _v2 functions) in that migration').toEqual([]);
}

describe('0190 the refresh computes exactly the view, now and after any later migration', () => {
  it('a later redeclaration of the view or a 0140 function must also redeclare the copies', () => {
    laterRedeclarationFollowed(VIEW_HEAD, [COMPUTE_HEAD]);
    for (const name of ['impact_application_rows', 'impact_summary', 'impact_candidates']) {
      laterRedeclarationFollowed(fnHead(name), [fnHead(`${name}_v2`)]);
    }
  });

  it('the latest impact_application_compute is the latest view declaration plus three marked hunks', () => {
    const compute = text(latest(COMPUTE_HEAD));
    const { text: body, hunks } = withoutHunks(computeBody(compute));
    expect(hunks).toEqual(['M045-S12-a', 'M045-S12-b', 'M045-S12-c']);
    expect(body).toBe(viewBody(text(latest(VIEW_HEAD))));
  });

  it('the hunks only confine lk, att and pcons to the refreshed links', () => {
    const body = computeBody(SQL);
    const added = body.split('\n').filter((l, i, a) => {
      const before = a.slice(0, i).reverse().find((x) => /-- [▼▲] 0190/.test(x));
      return before !== undefined && /▼/.test(before) && !/-- [▼▲] 0190/.test(l);
    });
    expect(added.map((l) => l.trim())).toEqual([
      'and l.id = any(p_ids)',
      'where e.application_link_id = any(p_ids)',
      'where e.application_link_id = any(p_ids)',
    ]);
  });

  it('the view it copies is 0209 today (update this test with the view)', () => {
    // 0209 (cold / warm routing) re-declares the view AND impact_application_compute with the same
    // one-line hunk in lk (New Lead leads left out), so the compute is still the view plus its three
    // 0190 hunks (asserted above against the latest declarations).
    expect(latest(VIEW_HEAD)).toBe('0209_impact_routing_lane.sql');
    expect(latest(COMPUTE_HEAD)).toBe('0209_impact_routing_lane.sql');
  });
});

describe('0190 the v2 functions are the 0140 ones over the facts', () => {
  const subst = (s: string) => s
    .replace(fnHead('impact_application_rows'), fnHead('impact_application_rows_v2'))
    .replace(fnHead('impact_summary'), fnHead('impact_summary_v2'))
    .replace(fnHead('impact_candidates'), fnHead('impact_candidates_v2'))
    .replaceAll('screening_v2.impact_application_rows(v_from', 'screening_v2.impact_application_rows_v2(v_from')
    .replaceAll('screening_v2.v_ashby_application_impact', 'screening_v2.impact_application_facts');

  it.each([
    ['impact_application_rows', 1],
    ['impact_summary', 2],
    ['impact_candidates', 0],
  ] as const)('the latest %s_v2 is the latest %s with the stated substitutions', (name, factsRefs) => {
    const v1 = fnDecl(text(latest(fnHead(name))), name);
    const v2 = fnDecl(text(latest(fnHead(`${name}_v2`))), `${name}_v2`);
    expect(v2).toBe(subst(v1));
    expect(v2.split('screening_v2.impact_application_facts').length - 1).toBe(factsRefs);
    expect(v2).not.toContain('v_ashby_application_impact');
  });

  it('0190 redefines no existing view or function', () => {
    expect(SQL).not.toMatch(/create or replace view/);
    for (const name of ['impact_application_rows', 'impact_summary', 'impact_candidates', 'ashby_impact_mapping_settings']) {
      expect(SQL).not.toContain(fnHead(name));
    }
  });
});

describe('0190 is dark: nothing on an existing table until arm', () => {
  const arm = fnDecl(SQL, 'impact_facts_arm');
  const disarm = fnDecl(SQL, 'impact_facts_disarm');

  it('impact_facts_sources lists exactly the tables the view reads; the hot ones per row', () => {
    const read = new Set([...viewBody(text(latest(VIEW_HEAD))).matchAll(/screening_v2\.([a-z_]+)/g)].map((m) => m[1]));
    read.delete('consent_type'); // a cast, not a table
    expect(sources().map((s) => s.table).sort()).toEqual([...read].sort());
    const rowLevel = new Set(sources().filter((s) => s.rowLevel).map((s) => s.table));
    for (const hot of ['phone_call_attempts', 'phone_engagements', 'call_sessions', 'candidates', 'assessments', 'ashby_application_progress']) {
      expect(rowLevel.has(hot), hot).toBe(true);
    }
    for (const config of ['ashby_stage_catalog', 'ashby_archive_reasons', 'ashby_job_mappings', 'ashby_impact_exclusions']) {
      expect(rowLevel.has(config), config).toBe(false);
    }
  });

  it('no trigger and no index on an existing table outside impact_facts_arm', () => {
    const outside = SQL.replace(arm, '').replace(disarm, '');
    expect(outside).not.toMatch(/create trigger/);
    const indexes = [...outside.matchAll(/create index if not exists \w+\s+on screening_v2\.([a-z_]+)/g)].map((m) => m[1]);
    expect([...new Set(indexes)].sort()).toEqual(['impact_application_dirty', 'impact_application_facts']);
    // The two refresh indexes are created by arm and dropped by disarm only.
    expect(arm).toContain('create index if not exists idx_phone_engagements_session_id');
    expect(arm).toContain('create index if not exists idx_assessments_session_id');
    expect(disarm).toContain('drop index if exists screening_v2.idx_phone_engagements_session_id');
    expect(disarm).toContain('drop index if exists screening_v2.idx_assessments_session_id');
    // Nor anything that would write or lock a source table at migration time.
    expect(outside).not.toMatch(/^\s*lock table/m);
    expect(SQL).not.toMatch(/^select screening_v2\.impact_facts_mark/m);
  });

  it('arm takes every watched table at once, NOWAIT, before creating anything; disarm likewise', () => {
    const lock = fnDecl(SQL, 'impact_facts_lock_sources');
    expect(lock).toContain('from screening_v2.impact_facts_sources() s');
    expect(lock).toContain("format('lock table %s in %s mode nowait'");
    expect(lock).toContain("errcode = '55P03'");
    expect(arm.indexOf("impact_facts_lock_sources('share row exclusive')")).toBeGreaterThan(0);
    expect(arm.indexOf("impact_facts_lock_sources('share row exclusive')")).toBeLessThan(arm.indexOf('create index'));
    expect(arm.indexOf("impact_facts_lock_sources('share row exclusive')")).toBeLessThan(arm.indexOf('create trigger'));
    expect(disarm.indexOf("impact_facts_lock_sources('access exclusive')")).toBeLessThan(disarm.indexOf('drop trigger'));
    // arm skips a trigger that exists (never drops and recreates on a live table).
    expect(arm).not.toMatch(/drop trigger/);
    expect([...arm.matchAll(/if not exists \(select 1 from pg_trigger/g)].length).toBe(3);
  });

  it('each key kind is one the refresh resolves', () => {
    const resolve = fnDecl(SQL, 'impact_facts_resolve');
    for (const { kind } of sources()) expect(resolve).toContain(`p_kind = '${kind}'`);
  });

  it('the mark functions give up a lock after 100 ms', () => {
    for (const name of ['impact_facts_mark_ids', 'impact_facts_mark_keys']) {
      expect(fnDecl(SQL, name)).toContain("set lock_timeout = '100ms'");
    }
  });
});

describe('0190 hardening and registration', () => {
  it('starts with a lock timeout and ends with a schema reload', () => {
    const body = SQL.split('\n').filter((l) => !l.startsWith('--') && l.trim() !== '');
    expect(body[0]).toBe("set local lock_timeout = '3s';");
    expect(body[body.length - 1]).toBe("notify pgrst, 'reload schema';");
  });

  it('is additive: no drop of a table, view, function or schema, no write to an existing table', () => {
    expect(SQL).not.toMatch(/drop (table|view|function|schema)/i);
    expect(SQL).not.toMatch(/alter table [^;]* (drop|alter column|rename)/i);
    // (Comments say "never TRUNCATE the mark table"; no statement does.)
    expect(SQL).not.toMatch(/\btruncate\s+(table\s+)?(only\s+)?screening_v2\./i);
    for (const m of SQL.matchAll(/(?:update|delete from|insert into) screening_v2\.([a-z_]+)/g)) {
      expect(['impact_application_facts', 'impact_application_dirty']).toContain(m[1]);
    }
  });

  it('is idempotent by construction', () => {
    expect([...SQL.matchAll(/create table if not exists/g)].length).toBe(2);
    expect(SQL).not.toMatch(/create (table|index) (?!if not exists)/);
  });

  it('every function pins its search_path; only the operator and v2 functions are granted', () => {
    const granted = [...SQL.matchAll(/grant execute on function screening_v2\.([a-z_0-9]+)\(/g)].map((m) => m[1]).sort();
    expect(granted).toEqual([
      'impact_candidates_v2', 'impact_facts_apply', 'impact_facts_arm', 'impact_facts_armed', 'impact_facts_claim',
      'impact_facts_compare', 'impact_facts_disarm', 'impact_facts_health', 'impact_facts_mark_all',
      'impact_facts_mark_drift', 'impact_application_rows_v2', 'impact_summary_v2',
    ].sort());
    const fnBlocks = SQL.split('create or replace function ').slice(1);
    expect(fnBlocks.length).toBe(21);
    for (const block of fnBlocks) {
      const header = block.slice(0, block.indexOf('\nas $'));
      expect(header.length).toBeGreaterThan(0);
      expect(header).toContain('set search_path = pg_catalog, screening_v2');
    }
  });

  it('is registered in the two migration list tests and the three phone guard tests', () => {
    for (const t of ['ashby-business-impact-migration.test.ts', 'ashby-pipeline-progress-migration.test.ts']) {
      expect(readFileSync(path.join(HERE, t), 'utf8')).toContain(`'${FILE}',`);
    }
    for (const t of ['phone-0114-scaffold.test.ts', 'phone-0125-scaffold.test.ts', 'phone-0130-intake.test.ts']) {
      expect(readFileSync(path.join(HERE, t), 'utf8')).toContain('^0190_impact_application_facts\\.sql$');
    }
  });

  it('the SQL assert runs in CI (supabase-test.sh before the partner suite, both workflow path filters)', () => {
    const suite = readFileSync(path.join(ROOT, 'scripts/supabase-test.sh'), 'utf8');
    const mine = suite.indexOf('bash scripts/test-impact-application-facts.sh');
    expect(mine).toBeGreaterThan(suite.indexOf('bash scripts/test-candidate-list-facts.sh'));
    expect(mine).toBeLessThan(suite.indexOf('bash scripts/test-ashby-partner.sh'));
    const runner = readFileSync(path.join(ROOT, 'scripts/test-impact-application-facts.sh'), 'utf8');
    expect(runner).toContain('impact_application_facts_assert.sql');
    const wf = readFileSync(path.join(ROOT, '.github/workflows/supabase-ci.yml'), 'utf8');
    expect(wf.split("- 'scripts/test-impact-application-facts.sh'").length - 1).toBe(2);
  });
});
