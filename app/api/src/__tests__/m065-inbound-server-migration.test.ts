/**
 * 0258, the inbound call server: the migration text. What it does on real rows is proven by
 * app/supabase/tests/m065_server_assert.sql and scripts/test-phone-inbound-server.sh.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const text = read('../../../supabase/migrations/0258_phone_inbound_server.sql');
const code = text.replace(/--[^\n]*/g, '');
const functions = [...code.matchAll(/create or replace function screening_v2\.(\w+)\(([\s\S]*?)\$\$;/g)]
  .map((m) => ({ name: m[1] as string, head: (m[2] as string).split('$$')[0] as string, whole: m[0] }));

/**
 * Every DELETE or UPDATE without a WHERE of its own. The production API connections load `safeupdate`, which
 * refuses such a statement wherever it stands, also in a security definer function and in a CTE. No test
 * database loads it, so only the text can tell.
 */
function withoutWhere(sql: string): string[] {
  const plain = sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
  const start = /\bdelete\s+from\s+(?:only\s+)?[\w.%"]+|\bupdate\s+(?:only\s+)?[\w.%"]+(?:\s+(?:as\s+)?\w+)?\s+set\b/gi;
  return [...plain.matchAll(start)].flatMap((m) => {
    // The statement ends at its semicolon or where the bracket around it closes; a WHERE in a subquery is not its own.
    let depth = 0;
    let own = '';
    for (const c of plain.slice(m.index)) {
      if (c === '(') depth += 1;
      else if (c === ')') { depth -= 1; if (depth < 0) break; }
      else if (c === ';') break;
      else if (depth === 0) own += c;
    }
    return /\bwhere\b/i.test(own) ? [] : [m[0].replace(/\s+/g, ' ')];
  });
}

/** 0256 to 0258, their rollback files and our own SQL tests; those of other branches are read once they are here. */
function m065Sql(): string[] {
  const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const rollback = '../../../supabase/rollback/';
  return [
    ...readdirSync(here('../../../supabase/migrations/')).filter((f) => /^025[678]_/.test(f)).map((f) => `../../../supabase/migrations/${f}`),
    ...(existsSync(here(rollback)) ? readdirSync(here(rollback)).filter((f) => /m065|025[678]/.test(f)).map((f) => rollback + f) : []),
    '../../../supabase/tests/m065_server_assert.sql',
    '../../../../scripts/test-phone-inbound-server.sh',
  ];
}

describe('0258', () => {
  it('no DELETE or UPDATE is without a WHERE: production refuses those', () => {
    const files = m065Sql();
    expect(files.some((f) => f.includes('0258_'))).toBe(true);
    expect(files.flatMap((f) => withoutWhere(read(f)).map((statement) => `${f.split('/').pop()}: ${statement}`))).toEqual([]);
  });

  it('the check above finds what it must find', () => {
    expect(withoutWhere('with gone as (delete from a.t returning 1) select count(*) from gone where true;')).toEqual(['delete from a.t']);
    expect(withoutWhere('update a.t x\n set b = (select 1 from c where d);')).toEqual(['update a.t x set']);
    expect(withoutWhere('update a.t set b = 1 -- where id\n;')).toEqual(['update a.t set']);
    expect(withoutWhere('update a.t set b = 1 where id; delete from a.t s where not exists (select 1);')).toEqual([]);
    expect(withoutWhere('insert into a.t values (1) on conflict (id) do update set b = 1; select 1 for update of t;')).toEqual([]);
    // The real file with one WHERE taken out.
    const broken = text.replace(' where caller_sha256 is not null', '');
    expect(broken).not.toBe(text);
    expect(withoutWhere(broken)).toEqual(['delete from screening_v2.phone_inbound_pilot']);
  });

  it('gives up on a busy table instead of holding up the dialler', () => {
    expect(code.trim().startsWith("set local lock_timeout = '5s';")).toBe(true);
  });

  it('needs no superuser and touches no table of another feature', () => {
    expect(code).not.toMatch(/\b(alter (system|role|database|default privileges)|create extension|owner to|security_barrier|set session)\b/i);
    expect([...code.matchAll(/alter table (?:if exists )?([\w.]+)/g)].map((m) => m[1])
      .filter((t) => !/^screening_v2\.phone_inbound_(server|pilot)$/.test(t as string))).toEqual([]);
    expect(code).not.toMatch(/(update|delete from|insert into) screening_v2\.(?!phone_inbound_(server|pilot)\b)/);
  });

  it('both tables are closed to everybody but the service', () => {
    for (const table of ['phone_inbound_server', 'phone_inbound_pilot']) {
      expect(code).toContain(`alter table screening_v2.${table} enable row level security;`);
      expect(code).toMatch(new RegExp(`revoke all on (table )?screening_v2\\.${table} from public, anon, authenticated;`));
    }
    expect(code).not.toMatch(/create policy/);
  });

  it('every function is closed, has a fixed path and swallows nothing', () => {
    expect(functions.length).toBe(18);
    for (const f of functions) {
      expect(f.head, f.name).toContain('set search_path = pg_catalog, screening_v2');
      expect(f.whole, f.name).not.toMatch(/when\s+others/i);
      expect(code, f.name).toMatch(new RegExp(`revoke all on function screening_v2\\.${f.name}\\(`));
    }
  });

  it('the claim runs under the lock the dialler shares, so its waiting limit is its own', () => {
    const take = functions.find((f) => f.name === 'phone_inbound_server_take');
    expect(take?.head).toContain("set lock_timeout = '300ms'");
    expect(take?.whole).toMatch(/when lock_not_available or deadlock_detected then\s+return false;/);
    expect(take?.whole).not.toMatch(/set local|set_config/);
  });
});
