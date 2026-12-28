/**
 * Sources (M067, slice 1): the migration text.
 *
 * It adds five tables and the whatsapp_source_* functions and re-declares NO earlier function. The behaviour on
 * rows is proven by app/supabase/tests/whatsapp_sources_assert.sql (scripts/test-whatsapp-sources.sh). Here:
 * placement, posture, the seed, the grants, and the wiring of the harness.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const repoFile = (f: string): string => readFileSync(path.join(REPO, f), 'utf8');
const files = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
// Found by its name, so that a new number changes nothing here.
const FILE = files.find((f) => f.endsWith('_whatsapp_sources.sql'))!;
const SQL = readFileSync(path.join(MIGRATIONS, FILE), 'utf8');
/** The SQL without its comment lines, for statement-shape checks. */
const CODE = SQL.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
const TABLES = ['whatsapp_source_settings', 'whatsapp_sources', 'whatsapp_source_versions', 'whatsapp_source_sections',
  'whatsapp_source_events'];

const declared = [...SQL.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);
function bodyOf(name: string): string {
  const start = SQL.indexOf(`create or replace function screening_v2.${name}(`);
  if (start === -1) throw new Error(`${name} not declared`);
  const open = SQL.indexOf('as $$', start) + 5;
  return SQL.slice(start, SQL.indexOf('$$;\n', open) + 4);
}
const headOf = (name: string): string => bodyOf(name).split('as $$')[0]!;

describe('Sources migration: placement', () => {
  it('is the only file with its number and comes after Bot knowledge', () => {
    expect(files.filter((f) => f.startsWith(FILE.slice(0, 5)))).toEqual([FILE]);
    expect(files.indexOf(FILE)).toBeGreaterThan(files.indexOf('0238_whatsapp_bot_knowledge.sql'));
  });
  it('sets its lock timeout first and reloads the API schema last', () => {
    expect(CODE.trimStart().startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(CODE.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
});

describe('S18: nothing earlier is touched', () => {
  it('declares whatsapp_source_ functions only, each once, none of them known to an earlier migration', () => {
    expect(declared).toHaveLength(50);
    expect(new Set(declared).size).toBe(declared.length);
    expect(declared.every((f) => f.startsWith('whatsapp_source_'))).toBe(true);
    const before = files.filter((f) => f < FILE).map((f) => readFileSync(path.join(MIGRATIONS, f), 'utf8')).join('\n');
    expect(before).not.toContain('whatsapp_source_');
    expect(before).not.toContain('screening_v2.whatsapp_sources');
  }, 60_000);
  it('drops and truncates nothing, alters only its own tables, writes one row: the switch, off', () => {
    expect(CODE).not.toMatch(/\bdrop\s+(table|function|index|view|trigger|type|policy|column|constraint)\b/i);
    expect(CODE).not.toMatch(/\btruncate\b/i);
    expect([...CODE.matchAll(/alter table\s+([a-z0-9_.%I]+)/gi)].map((m) => m[1])).toEqual(['screening_v2.%I']);
    expect([...CODE.matchAll(/create table if not exists screening_v2\.(\w+)/g)].map((m) => m[1])).toEqual(TABLES);
    const outside = CODE.replace(/as \$\$[\s\S]*?\$\$;/g, '').replace(/do \$\$[\s\S]*?\$\$;/g, '');
    expect([...outside.matchAll(/\b(insert into|update|delete from)\s+screening_v2\.(\w+)/gi)].map((m) => m[2]))
      .toEqual(['whatsapp_source_settings']);
    expect(outside).toContain('values (1, false, 1, null, now())\non conflict (id) do nothing;');
  });
});

describe('S20 and S25: who may do what', () => {
  it('every function is security definer with the WhatsApp search_path and no other SET clause', () => {
    for (const f of declared) {
      expect(headOf(f), f).toContain('security definer');
      expect(headOf(f), f).toContain('set search_path = pg_catalog, screening_v2');
      expect(headOf(f).match(/\bset\b/g), f).toHaveLength(1);
    }
    expect(CODE).not.toMatch(/\bset\s+(local\s+)?[a-z_]+\.[a-z_]+\s*(=|to)/i);
  });
  it('row level security on every table, nothing for browsers, read only for the service role', () => {
    for (const t of TABLES) expect(CODE).toContain(`'${t}'`);
    expect(CODE).toContain("'alter table screening_v2.%I enable row level security'");
    expect(CODE).toContain("'revoke all on screening_v2.%I from public, anon, authenticated, service_role'");
    expect(CODE).toContain("'grant select on screening_v2.%I to service_role'");
    expect(CODE).not.toMatch(/grant (all|insert|update|delete)/i);
    expect(CODE).toContain("'revoke all on function %s from public, anon, authenticated'");
    expect(CODE).toContain("'grant execute on function %s to service_role'");
  });
  it('both bot reads look at both switches before anything else, and cannot write', () => {
    for (const f of ['whatsapp_source_for_thread', 'whatsapp_source_for_invite']) {
      expect(bodyOf(f), f).toMatch(/\nbegin\n {2}if not \(screening_v2\.whatsapp_source_switches\(\) ->> 'in_use'\)::boolean then/);
      expect(headOf(f), f).toMatch(/\bstable\b/);
    }
    expect(headOf('whatsapp_source_try')).toMatch(/\bstable\b/);
  });
  it('S17: one function alone makes a version live', () => {
    const writers = declared.filter((f) => /set state = 'live'|'live',/.test(bodyOf(f).split('as $$')[1]!.replace(/'status', [^\n]*/g, '')
      .replace(/in \('live', 'page_changed'\)/g, '').replace(/'live', screening_v2[^\n]*/g, '')));
    expect(writers).toEqual(['whatsapp_source_make_live']);
  });
});

describe('S27: the wiring', () => {
  it('the harness and the CI job run the three assert files on this migration', () => {
    const sh = repoFile('scripts/test-whatsapp-sources.sh');
    expect(sh).toContain(`readonly MIGRATION="${FILE.slice(0, 4)}"`);
    for (const f of ['whatsapp_assert.sql', 'whatsapp_knowledge_assert.sql', 'whatsapp_sources_assert.sql']) {
      expect(sh).toContain(`run_sql ${f}`);
    }
    expect(sh.match(/^apply_as_migrator "\$TARGET"$/gm)).toHaveLength(2);
    expect(sh).not.toContain('\r');
    const ci = repoFile('.github/workflows/supabase-ci.yml');
    expect(ci).toContain('run: bash scripts/test-whatsapp-sources.sh');
    expect(ci.match(/- 'scripts\/test-whatsapp-sources\.sh'/g)).toHaveLength(2);
    expect(ci.match(/- 'app\/supabase\/tests\/whatsapp_sources_assert\.sql'/g)).toHaveLength(2);
  });
  it('every pinned drift token is in the function it names', () => {
    const pins = [...repoFile('scripts/verify-prod-function-drift.sh')
      .matchAll(/"screening_v2\.(whatsapp_source_\w+)\([^)]*\)\|([^"]+)"/g)]
      .filter((m) => !/^whatsapp_source_judge_/.test(m[1]!)); // those are 0264's: whatsapp-source-judge-2-migration.test.ts
    expect(pins).toHaveLength(6);
    for (const [, fn, token] of pins) expect(bodyOf(fn!), fn).toContain(token!);
  });
  it('the assert file names the rulings it holds', () => {
    const sql = repoFile('app/supabase/tests/whatsapp_sources_assert.sql');
    for (const s of ['S1_', 'S4_', 'S10', 'S13_', 'S14_', 'S16_', 'S17_', 'S18_', 'S19_', 'S20_', 'S21_', 'S22', 'S25_', 'S33_', 'S36_', 'S39_', 'S46_']) {
      expect(sql, s).toContain(`'${s}`);
    }
    expect(sql.trimEnd().endsWith('rollback;')).toBe(true);
  });
});
