/**
 * 0258, the inbound call server: the migration text. What it does on real rows is proven by
 * app/supabase/tests/m065_server_assert.sql and scripts/test-phone-inbound-server.sh.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const text = read('../../../supabase/migrations/0258_phone_inbound_server.sql');
const code = text.replace(/--[^\n]*/g, '');
const functions = [...code.matchAll(/create or replace function screening_v2\.(\w+)\(([\s\S]*?)\$\$;/g)]
  .map((m) => ({ name: m[1] as string, head: (m[2] as string).split('$$')[0] as string, whole: m[0] }));

describe('0258', () => {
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
    expect(functions.length).toBe(16);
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
