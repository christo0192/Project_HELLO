/**
 * 0271: every function it declares again is its newest earlier body byte for byte plus blocks marked 0271, and it acts only
 * while natural chat is on. The behaviour itself is in whatsapp-indep-undo.test.ts, on the whole migration chain.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../supabase/migrations');
const FILE = '0271_whatsapp_jobs_cancel.sql';
const read = (f: string): string => readFileSync(path.join(DIR, f), 'utf8').replace(/\r\n/g, '\n');
const SQL = read(FILE);
const AGAIN = ['pick', 'when_time', 'wish', 'route', 'claim'].map((n) => `whatsapp_natural_${n}`);
const NEW = ['named', 'last_job', 'undo', 'undo_pick', 'undo_ask', 'undo_chat'].map((n) => `whatsapp_natural_${n}`);

function bodyIn(sql: string, name: string): string | null {
  const at = sql.lastIndexOf(`create or replace function screening_v2.${name}(`);
  return at < 0 ? null : sql.slice(at, sql.indexOf('\n$$;\n', at) + 5);
}
function newestBefore(name: string): string {
  for (const f of readdirSync(DIR).filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < FILE).sort().reverse()) {
    const b = bodyIn(read(f), name);
    if (b !== null) return b;
  }
  throw new Error(name);
}
const strip = (s: string): string => s.replace(/^ *-- \u25bc 0271 .*\n[\s\S]*?^ *-- \u25b2 0271 .*\n/gm, '');

describe('0271', () => {
  it.each(AGAIN)('%s: the newest earlier body plus marked blocks', (name) => {
    const b = bodyIn(SQL, name)!;
    expect(strip(b)).toBe(newestBefore(name));
    expect(b).not.toBe(newestBefore(name));
  });
  it('declares these functions and no other one', () => {
    const names = [...SQL.matchAll(/create or replace function screening_v2\.([a-z_]+)\(/g)].map((m) => m[1]);
    expect(names.sort()).toEqual([...AGAIN, ...NEW].sort());
  });
  it('closed to the browser roles, open to the service', () => {
    for (const n of [...AGAIN, ...NEW]) expect(SQL.slice(SQL.lastIndexOf('do $$')), n).toContain(`'${n}'`);
    expect(SQL).toContain("execute format('revoke all on function %s from public, anon, authenticated', f);");
    expect(SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
  it('places no call and books none; it acts only while natural chat is on', () => {
    expect(SQL).not.toMatch(/admit_phone_attempt|whatsapp_book_take\(|opted_out_at\s*=\s*null|suppress/);
    expect(bodyIn(SQL, 'whatsapp_natural_undo')).toContain('not screening_v2.whatsapp_natural_on()');
  });
});
