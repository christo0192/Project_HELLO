/**
 * 0264 (M067, rulings S66 and S67): the new question of the second look at a page. The migration text.
 *
 * Four functions of 0259 again and one new one. Every line that differs from 0259 ends in "-- S67"; the behaviour on
 * rows is proven by app/supabase/tests/whatsapp_sources_assert.sql (S66_*, S67_*). Beside it N132 (an older time button
 * after a "no" that was lifted: whatsapp_natural_times_assert.sql, T20) and N138 (one index).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DIR = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const files = readdirSync(DIR).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const read = (f: string): string => readFileSync(DIR + f, 'utf8').replace(/\r\n/g, '\n');
const FILE = '0264_whatsapp_source_judge_2.sql';
const SQL = read(FILE);
const BEFORE = read('0259_whatsapp_sources.sql');
const code = (sql: string): string => sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
const declared = [...SQL.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);
function bodyIn(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  if (start === -1) throw new Error(`${name} not declared`);
  return sql.slice(start, sql.indexOf('$$;\n', sql.indexOf('as $$', start) + 5) + 4);
}
const BOOK = ['whatsapp_book_freed_code', 'whatsapp_book_answer'];
const outside = declared.reduce((s, n) => s.replace(bodyIn(SQL, n), ''), SQL);
const AGAIN = ['whatsapp_source_judge_codes', 'whatsapp_source_judge_lock', 'whatsapp_source_version_json', 'whatsapp_source_read_done'];

describe('0264: placement', () => {
  it('owns its number, sets its lock timeout first and reloads the API schema last', () => {
    expect(files.filter((f) => f.startsWith('0264_'))).toEqual([FILE]);
    expect(code(SQL).trimStart().startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(code(SQL).trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
  it('declares four functions of 0259, one of 0246 and two new ones, and none that a file between them changes too: any order is right', () => {
    expect([...declared].sort()).toEqual([...AGAIN, 'whatsapp_source_judge_now', ...BOOK].sort());
    for (const f of files.filter((x) => x > '0260' && x !== FILE)) {
      for (const n of declared) expect(read(f), `${f} ${n}`).not.toContain(`function screening_v2.${n}(`);
    }
  });
  it('N138: one index, on the application of an answer, that is not there yet; it changes no other table and writes no row by itself', () => {
    const index = 'create index if not exists idx_partner_assessments_external_application\n  on screening_v2.partner_assessments (external_application_id);\n';
    expect(outside.split(index)).toHaveLength(2);
    for (const f of files.filter((x) => x !== FILE)) expect(read(f), f).not.toMatch(/idx_partner_assessments_external_application|on screening_v2\.partner_assessments\s*\(\s*external_application_id/);
    expect(code(outside).replace(index, '')).not.toMatch(/\b(alter|create|drop|lock)\s+(table|index|trigger|policy|view)\b|\b(insert into|update\s+screening_v2|delete from|truncate)\b/i);
  });
});

describe('0264: what differs from 0259', () => {
  it.each(AGAIN)('%s: the head is the same, and every new line is marked', (name) => {
    const old = bodyIn(BEFORE, name);
    const now = bodyIn(SQL, name);
    expect(now.slice(0, now.indexOf('as $$'))).toBe(old.slice(0, old.indexOf('as $$')));
    const lines = new Set(old.split('\n'));
    const added = now.split('\n').filter((l) => !lines.has(l));
    expect(added.length).toBeGreaterThan(0);
    for (const l of added) expect(l).toMatch(/-- S67/);
  });
  it('S67: the new lock is the only thing between an old judgement and a bot, so it comes after the hard ones and before the rest', () => {
    const b = bodyIn(SQL, 'whatsapp_source_judge_lock');
    const at = (s: string): number => { const i = b.indexOf(s); expect(i, s).toBeGreaterThan(0); return i; };
    expect(at("then 'to_the_bot'")).toBeLessThan(at("then 'contact'"));
    expect(at("then 'promise'")).toBeLessThan(at("not 'judge_2' = any (p_judged) then 'not_judged'"));
    expect(at("not 'judge_2' = any (p_judged) then 'not_judged'")).toBeLessThan(at("then 'jobs_differ'"));
  });
});

describe('0264: an older time button after a "no" that was lifted (N132)', () => {
  const old = bodyIn(read('0246_whatsapp_book_call.sql'), 'whatsapp_book_answer');
  const now = bodyIn(SQL, 'whatsapp_book_answer');
  const free = bodyIn(SQL, 'whatsapp_book_freed_code');
  it('whatsapp_book_answer is the body of 0246, byte for byte, plus two marked blocks; no file between changed it', () => {
    const stripped = now.replace(/  -- \u25bc 0264 [^\n]*\n[\s\S]*?  -- \u25b2 0264 [^\n]*\n/g, '');
    expect(stripped).toBe(old);
    expect(now.match(/\u25bc 0264/g)).toHaveLength(2);
    for (const f of files.filter((x) => x > '0247' && x !== FILE)) expect(read(f), f).not.toContain('function screening_v2.whatsapp_book_answer(');
  });
  it('the new function only reads, and the block writes nothing but the message and the mark for the team', () => {
    expect(free).toContain('\nstable\n');
    expect(code(free)).not.toMatch(/\b(insert|update|delete|perform|for update)\b/i);
    const block = code(now.slice(now.indexOf('-- \u25bc 0264 older button\n'), now.indexOf('-- \u25b2 0264 older button\n')));
    expect(block.match(/\bupdate\b[^;]*;/g)).toEqual([expect.stringMatching(/^update screening_v2\.whatsapp_threads set needs_team = true, updated_at = p_now\s+where id = p_thread_id and/)]);
    expect(block.match(/perform [\w.]+/g)).toEqual(['perform screening_v2.whatsapp_book_say']);
    expect(block).not.toMatch(/schedule_phone|tap_press|hold_until|phone_engagements|phone_appointments/);
  });
  it('N105: it says only texts that are approved already, each from a branch of its own', () => {
    expect([...new Set([...code(free).matchAll(/'((?:tap_|bk|confirm_)[a-z_]*)'/g)].map((m) => m[1]!))].sort())
      .toEqual(['bkhave_', 'bktaken_', 'confirm_no', 'confirm_stop', 'tap_calling', 'tap_soon']);
  });
  it('STOP first: an opted-out chat is as before, and an open STOP question is asked again before anything else', () => {
    const at = (x: string): number => { const i = free.indexOf(x); expect(i, x).toBeGreaterThan(0); return i; };
    expect(at('v_thr.opted_out_at is not null')).toBeLessThan(at("return 'confirm_stop'"));
    expect(at("return 'confirm_stop'")).toBeLessThan(at("return 'confirm_no'"));
    expect(at('phone_suppressions s1')).toBeLessThan(at("return 'confirm_no'"));
    expect(at("return 'confirm_no'")).toBeLessThan(at("'bkhave_'"));
  });
});

describe('0264: posture', () => {
  it('security definer, the pinned search_path, no other SET, no update or delete without a where', () => {
    for (const n of declared) {
      const b = bodyIn(SQL, n);
      const head = b.slice(0, b.indexOf('as $$'));
      expect(head, n).toContain('security definer');
      expect(head, n).toContain('set search_path = pg_catalog, screening_v2');
      expect(head.match(/\bset\b/g), n).toHaveLength(1);
      for (const [stmt] of code(b).matchAll(/\b(?:update\s+screening_v2\.\w+(?:\s+\w+)?\s+set|delete\s+from)\b[^;]*;/gi)) expect(stmt, n).toMatch(/\bwhere\b/i);
    }
  });
  it('gives every function its rights by name: the service role only', () => {
    for (const n of declared) {
      const args = new RegExp(`revoke all on function screening_v2\\.${n}\\(([^)]*)\\) from public, anon, authenticated;`).exec(SQL);
      expect(args, n).not.toBeNull();
      expect(SQL, n).toContain(`grant execute on function screening_v2.${n}(${args![1]}) to service_role;`);
    }
    expect(SQL.match(/^grant /gm)).toHaveLength(declared.length);
  });
});

describe('the prod drift checks (scripts/verify-prod-function-drift.sh)', () => {
  it('four checks, each token in the body of today and in no body before', () => {
    const script = readFileSync(fileURLToPath(new URL('../../../../scripts/verify-prod-function-drift.sh', import.meta.url)), 'utf8');
    const pins = [...script.matchAll(/"screening_v2\.(whatsapp_source_judge_\w+|whatsapp_book_freed_code|whatsapp_book_answer)\([^)]*\)\|([^"]+)"/g)].map((m) => [m[1]!, m[2]!]);
    expect(pins).toEqual([['whatsapp_source_judge_lock', 'judge_2'], ['whatsapp_source_judge_now', 'judge_2'],
      ['whatsapp_book_freed_code', 'tap_soon'], ['whatsapp_book_answer', 'whatsapp_book_freed_code']]);
    for (const [fn, token] of pins) expect(code(bodyIn(SQL, fn!)), fn).toContain(token!);
    expect(BEFORE).not.toContain('judge_2');
    expect(read('0246_whatsapp_book_call.sql')).not.toContain('whatsapp_book_freed_code');
  });
});
