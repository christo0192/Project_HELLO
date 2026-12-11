/**
 * Migration 0190 (M045 S12), the Business impact read model, pinned as TEXT against the code it
 * copies. The behaviour is proven on real Postgres by app/supabase/tests/impact_application_facts_assert.sql;
 * this file makes sure the copies cannot drift silently:
 *
 *   - impact_application_compute is the LATEST declaration of v_ashby_application_impact, byte for
 *     byte, apart from its three marked hunks (M045-S12-a/b/c) that confine the CTEs to the given
 *     links. A later migration that changes the view fails here until 0190's successor follows it.
 *   - impact_application_rows_v2, impact_summary_v2 and impact_candidates_v2 are the latest
 *     declarations of the 0140 functions with exactly the stated substitutions.
 *   - impact_facts_sources() lists exactly the tables the view's text reads, and each carries the
 *     three statement triggers, written out (so the phone trigger pins can see them).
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

const VIEW_HEAD = 'create or replace view screening_v2.v_ashby_application_impact\n  with (security_invoker = true) as\n';

/** The highest-numbered migration before 0190 that contains `needle`, and its text. */
function latest(needle: string): { file: string; text: string } {
  const files = ALL.filter((f) => f < FILE && readFileSync(path.join(MIGRATIONS, f), 'utf8').includes(needle));
  expect(files.length).toBeGreaterThan(0);
  const file = files[files.length - 1];
  return { file, text: readFileSync(path.join(MIGRATIONS, file), 'utf8') };
}

/** The view's defining query in its latest declaration, without the final `;`. */
function viewBody(): string {
  const { text } = latest(VIEW_HEAD);
  const start = text.lastIndexOf(VIEW_HEAD) + VIEW_HEAD.length;
  const end = text.indexOf('\nfrom facts f;', start);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end + '\nfrom facts f'.length);
}

/** One `create or replace function screening_v2.<name>(` declaration, through its closing `$$;`. */
function fnDecl(text: string, name: string): string {
  const head = `create or replace function screening_v2.${name}(`;
  const start = text.lastIndexOf(head);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = text.indexOf('\n$$;', start);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end + '\n$$;'.length);
}

/** Lines between the `-- ▼ 0190` and `-- ▲ 0190` markers (inclusive) removed. */
function withoutHunks(text: string): { text: string; hunks: string[] } {
  const out: string[] = [];
  const hunks: string[] = [];
  let inside: string | null = null;
  for (const line of text.split('\n')) {
    const open = /-- ▼ 0190 (M045-S12-[a-z])/.exec(line);
    const close = /-- ▲ 0190 (M045-S12-[a-z])/.exec(line);
    if (open) { expect(inside).toBeNull(); inside = open[1]; hunks.push(open[1]); continue; }
    if (close) { expect(close[1]).toBe(inside); inside = null; continue; }
    if (inside === null) out.push(line);
  }
  expect(inside).toBeNull();
  return { text: out.join('\n'), hunks };
}

function sources(): Array<{ table: string; kind: string; key: string }> {
  const fn = fnDecl(SQL, 'impact_facts_sources');
  return [...fn.matchAll(/\('([a-z_]+)', '([a-z]+)', '([a-z_]+)',/g)].map((m) => ({ table: m[1], kind: m[2], key: m[3] }));
}

describe('0190 the refresh computes exactly the view', () => {
  it('impact_application_compute is the latest view declaration plus three marked hunks', () => {
    const start = SQL.indexOf('as $compute$\n') + 'as $compute$\n'.length;
    const end = SQL.indexOf('\n$compute$;', start);
    expect(start).toBeGreaterThan('as $compute$\n'.length);
    const { text, hunks } = withoutHunks(SQL.slice(start, end));
    expect(hunks).toEqual(['M045-S12-a', 'M045-S12-b', 'M045-S12-c']);
    expect(text).toBe(viewBody());
  });

  it('the hunks only confine lk, att and pcons to the refreshed links', () => {
    const start = SQL.indexOf('as $compute$\n');
    const body = SQL.slice(start, SQL.indexOf('\n$compute$;', start));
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

  it('the view it copies is 0144 today (update this test with the view)', () => {
    expect(latest(VIEW_HEAD).file).toBe('0144_r1_meet_public_import.sql');
  });
});

describe('0190 the v2 functions are the 0140 ones over the facts', () => {
  const subst = (s: string) => s
    .replace('create or replace function screening_v2.impact_application_rows(', 'create or replace function screening_v2.impact_application_rows_v2(')
    .replace('create or replace function screening_v2.impact_summary(', 'create or replace function screening_v2.impact_summary_v2(')
    .replace('create or replace function screening_v2.impact_candidates(', 'create or replace function screening_v2.impact_candidates_v2(')
    .replaceAll('screening_v2.impact_application_rows(v_from', 'screening_v2.impact_application_rows_v2(v_from')
    .replaceAll('screening_v2.v_ashby_application_impact', 'screening_v2.impact_application_facts');

  it.each([
    ['impact_application_rows', 1],
    ['impact_summary', 2],
    ['impact_candidates', 0],
  ] as const)('%s_v2 is its latest declaration with the stated substitutions', (name, factsRefs) => {
    const { file, text } = latest(`create or replace function screening_v2.${name}(`);
    expect(file).toBe('0140_ashby_business_impact.sql');
    const v1 = fnDecl(text, name);
    const v2 = fnDecl(SQL, `${name}_v2`);
    expect(v2).toBe(subst(v1));
    expect(v2.split('screening_v2.impact_application_facts').length - 1).toBe(factsRefs);
    expect(v2).not.toContain('v_ashby_application_impact');
  });

  it('0190 redefines no existing view or function', () => {
    expect(SQL).not.toMatch(/create or replace view/);
    for (const name of ['impact_application_rows', 'impact_summary', 'impact_candidates', 'ashby_impact_mapping_settings']) {
      expect(SQL).not.toContain(`create or replace function screening_v2.${name}(`);
    }
  });
});

describe('0190 trigger coverage, from the text', () => {
  it('impact_facts_sources lists exactly the tables the view reads', () => {
    const read = new Set([...viewBody().matchAll(/screening_v2\.([a-z_]+)/g)].map((m) => m[1]));
    read.delete('consent_type'); // a cast, not a table
    expect(sources().map((s) => s.table).sort()).toEqual([...read].sort());
  });

  it('every listed table carries the three statement triggers, written out', () => {
    for (const { table } of sources()) {
      for (const [suffix, event, ref] of [
        ['ins', 'insert', 'referencing new table as impact_new'],
        ['upd', 'update', 'referencing old table as impact_old new table as impact_new'],
        ['del', 'delete', 'referencing old table as impact_old'],
      ]) {
        expect(SQL).toContain(
          `drop trigger if exists trg_impact_facts_dirty_${suffix} on screening_v2.${table};\n`
          + `create trigger trg_impact_facts_dirty_${suffix} after ${event} on screening_v2.${table}\n`
          + `  ${ref}\n`
          + `  for each statement execute function screening_v2.impact_facts_dirty_${table}();`,
        );
      }
    }
    expect([...SQL.matchAll(/create trigger /g)].length).toBe(sources().length * 3);
    expect(SQL).not.toMatch(/for each row/);
  });

  it('no trigger on the review marks (0171: no trigger guards a mark), which the view does not read', () => {
    expect(SQL).not.toMatch(/create trigger [^;]* on screening_v2\.phone_review_marks/);
    expect(viewBody()).not.toContain('phone_review_marks');
  });

  it('each key kind is one the refresh resolves', () => {
    const resolve = fnDecl(SQL, 'impact_facts_resolve');
    for (const { kind } of sources()) expect(resolve).toContain(`m.kind = '${kind}'`);
  });
});

describe('0190 hardening and registration', () => {
  it('starts with a lock timeout, takes the shared tables with one NOWAIT block, ends with a schema reload', () => {
    const body = SQL.split('\n').filter((l) => !l.startsWith('--') && l.trim() !== '');
    expect(body[0]).toBe("set local lock_timeout = '3s';");
    expect(body[body.length - 1]).toBe("notify pgrst, 'reload schema';");
    expect(SQL).toMatch(/in share row exclusive mode nowait;/);
    // Every source table is in the lock list.
    const lock = SQL.slice(SQL.indexOf('lock table screening_v2.'), SQL.indexOf('in share row exclusive mode nowait;'));
    for (const { table } of sources()) expect(lock).toContain(`screening_v2.${table}`);
    // The lock comes before the first trigger and the first index on a shared table.
    expect(SQL.indexOf('in share row exclusive mode nowait;')).toBeLessThan(SQL.indexOf('create trigger '));
    expect(SQL.indexOf('in share row exclusive mode nowait;')).toBeLessThan(SQL.indexOf('idx_phone_engagements_session_id'));
  });

  it('is additive: no drop of a table, view, function or column, no write to an existing table', () => {
    expect(SQL).not.toMatch(/drop (table|view|function|index|schema)/i);
    expect(SQL).not.toMatch(/alter table [^;]* (drop|alter column|rename)/i);
    expect(SQL).not.toMatch(/truncate/i);
    for (const m of SQL.matchAll(/(?:update|delete from|insert into) screening_v2\.([a-z_]+)/g)) {
      expect(['impact_application_facts', 'impact_application_dirty']).toContain(m[1]);
    }
  });

  it('is idempotent by construction', () => {
    expect([...SQL.matchAll(/create table if not exists/g)].length).toBe(2);
    expect([...SQL.matchAll(/create index if not exists/g)].length).toBe(5);
    expect(SQL).not.toMatch(/create (table|index) (?!if not exists)/);
  });

  it('every function pins its search_path; only the operator and v2 functions are granted', () => {
    const granted = [...SQL.matchAll(/grant execute on function screening_v2\.([a-z_0-9]+)\(/g)].map((m) => m[1]).sort();
    expect(granted).toEqual([
      'impact_candidates_v2', 'impact_facts_compare', 'impact_facts_health', 'impact_facts_mark_all',
      'impact_facts_mark_drift', 'impact_facts_refresh', 'impact_application_rows_v2', 'impact_summary_v2',
    ].sort());
    // Each declaration's header (everything before its `as $...$` body) pins the search_path.
    const fnBlocks = SQL.split('create or replace function ').slice(1);
    expect(fnBlocks.length).toBe(15);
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
