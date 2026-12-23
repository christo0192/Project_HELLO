/**
 * 0235 WhatsApp simulation fixes (2026-12-22): the migration text.
 *
 * The two functions 0235 re-declares are each their NEWEST earlier body (0231) byte for byte plus hunks marked
 * `-- ▼ 0235 sim <tag>` / `-- ▲ 0235 sim <tag>`. A hunk that changes lines keeps every old line as
 * `-- was: <line>`: stripping a hunk puts those lines back, so the residue must equal the 0231 body exactly.
 * The behaviour on rows is proven by app/supabase/tests/whatsapp_sim_fixes_assert.sql
 * (scripts/test-whatsapp-sim-fixes.sh), with the four earlier WhatsApp assert files run on the same chain.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const FILE = '0235_whatsapp_sim_fixes.sql';
const read = (f: string): string => readFileSync(path.join(MIGRATIONS, f), 'utf8');
const files = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const SQL = read(FILE);

function bodyIn(sql: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + 5);
}

/** Strip the 0235 hunks; a hunk's `-- was: ` lines become the lines it replaced. */
function stripHunks(body: string): { residue: string; tags: string[]; changed: string[] } {
  const tags: string[] = [];
  const changed: string[] = [];
  const re = /^[ \t]*-- ▼ 0235 sim ([^\n]+)\n([\s\S]*?)^[ \t]*-- ▲ 0235 sim ([^\n]+)\n/gm;
  const residue = body.replace(re, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    tags.push(open);
    const was = inner.split('\n').filter((l) => /^ *-- was: /.test(l)).map((l) => l.replace(/^ *-- was: /, ''));
    if (was.length > 0) changed.push(open);
    return was.length > 0 ? `${was.join('\n')}\n` : '';
  });
  if (/▼ 0235|▲ 0235/.test(residue)) throw new Error('unbalanced 0235 hunk marker');
  return { residue, tags, changed };
}

const declared = (sql: string): string[] => [...sql.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]!);

function newestBefore(name: string): { file: string; body: string } {
  for (const f of files().filter((x) => x < FILE).reverse()) {
    const text = read(f);
    if (text.includes(`create or replace function screening_v2.${name}(`)) return { file: f, body: bodyIn(text, name) };
  }
  throw new Error(`${name} has no earlier declaration`);
}

describe('0235 placement', () => {
  it('owns its number and comes after 0231 (staff replies) and 0230 (Call me now)', () => {
    const all = files();
    expect(all.filter((f) => f.startsWith('0235_'))).toEqual([FILE]);
    expect(all.indexOf(FILE)).toBeGreaterThan(all.indexOf('0231_whatsapp_staff_reply.sql'));
    expect(all.indexOf(FILE)).toBeGreaterThan(all.indexOf('0230_whatsapp_tap_to_call.sql'));
  });
});

describe('the two re-declared functions: the newest body byte for byte plus marked hunks', () => {
  const cases: [string, string, string[], string[]][] = [
    ['whatsapp_chat_claim', '0231_whatsapp_staff_reply.sql', ['limit declare', 'limit', 'variant', 'limit item'], ['limit']],
    ['whatsapp_apply_action', '0231_whatsapp_staff_reply.sql', ['limit quiet'], []],
  ];
  for (const [name, from, tags, changed] of cases) {
    it(`${name} (newest in ${from})`, () => {
      const prior = newestBefore(name);
      expect(prior.file).toBe(from);
      const s = stripHunks(bodyIn(SQL, name));
      expect(s.tags).toEqual(tags);
      expect(s.changed).toEqual(changed);
      expect(s.residue).toBe(prior.body);
    });
  }

  it('re-declares no other earlier function, and no phone function at all', () => {
    const before = files().filter((f) => f < FILE).map(read);
    const redeclared = declared(SQL).filter((n) => before.some((t) => t.includes(`function screening_v2.${n}(`)));
    expect(redeclared.sort()).toEqual(['whatsapp_apply_action', 'whatsapp_chat_claim']);
    expect(declared(SQL).sort()).toEqual(['whatsapp_apply_action', 'whatsapp_chat_claim']);
    expect(SQL).not.toMatch(/function screening_v2\.(phone_|admit_|apply_phone_event|ensure_ashby|partner_)/);
    expect(SQL).not.toMatch(/\b(?:create|alter|drop)\s+(?:table|index|type)\b/i);
  });

  it('the claim: 20 a day and 60 a cycle, the limit item once (no turn, no fallback), then silence', () => {
    const b = bodyIn(SQL, 'whatsapp_chat_claim');
    const limit = b.slice(b.indexOf('-- ▼ 0235 sim limit\n'), b.indexOf('-- ▲ 0235 sim limit\n'));
    const live = limit.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
    expect(live).toContain('v_limit := t.chat_turns_day >= 20 or t.chat_turns_cycle >= 60 or v_used >= v_cap;');
    expect(live).not.toContain('whatsapp_queue_reply'); // never the fixed fallback
    expect(live).toContain('if v_limit and t.chat_limited_day is not distinct from v_today then');
    // The turn count and the shared daily usage move only for a model turn.
    const [limited, normal] = live.split('    else\n');
    expect(limited).not.toContain('whatsapp_chat_usage');
    expect(limited).toContain('chat_limited_day = v_today');
    expect(normal).toContain('update screening_v2.whatsapp_chat_usage set turns = turns + 1');
    expect(b).toContain("'limit', coalesce(v_limit, false),");
    expect(b).toContain("'variant', wm.variant,");
    // The 0231 quiet hunk still comes first: a quiet thread is never given the limit line.
    expect(b.indexOf('-- ▲ 0231 staff quiet')).toBeLessThan(b.indexOf('-- ▼ 0235 sim limit\n'));
  });

  it('the apply action: quiet only for a typed message to the chat after today\'s limit line, just before the fallback', () => {
    const b = bodyIn(SQL, 'whatsapp_apply_action');
    const quiet = b.slice(b.indexOf('-- ▼ 0235 sim limit quiet'), b.indexOf('-- ▲ 0235 sim limit quiet'));
    expect(quiet).toContain("if v_action = 'other' and coalesce(p_chat_enabled, false) and v_thr.chat_limited_day = v_today then");
    expect(quiet).toContain("return 'quiet';");
    expect(quiet).not.toContain('whatsapp_queue_reply');
    expect(b.indexOf('-- ▼ 0235 sim limit quiet')).toBeGreaterThan(b.indexOf('-- ▲ 0231 staff quiet'));
    expect(b.indexOf('-- ▲ 0235 sim limit quiet')).toBeLessThan(b.lastIndexOf("then 'fallback_buttons' else 'fallback' end, p_now);"));
    for (const acted of ["if v_action = 'stop' then", "if v_action = 'stop_maybe' then", "if v_action = 'yes' then", "if v_action = 'tomorrow' then"]) {
      expect(b.indexOf('-- ▼ 0235 sim limit quiet'), acted).toBeGreaterThan(b.indexOf(acted));
    }
  });

  it('security definer with the 0231 search_path and no other SET; service_role only', () => {
    for (const name of ['whatsapp_chat_claim', 'whatsapp_apply_action']) {
      const head = bodyIn(SQL, name).split('as $$')[0]!;
      expect(head, name).toContain('security definer');
      expect(head, name).toContain('set search_path = pg_catalog, screening_v2');
      expect(head.match(/\bset\b/g), name).toHaveLength(1);
    }
    expect(SQL).toContain("execute format('revoke all on function %s from public, anon, authenticated', f);");
    expect(SQL).toContain("execute format('grant execute on function %s to service_role', f);");
  });
});

describe('the prod drift checks (scripts/verify-prod-function-drift.sh)', () => {
  const DRIFT = readFileSync(fileURLToPath(new URL('../../../../scripts/verify-prod-function-drift.sh', import.meta.url)), 'utf8');
  const checks = (/CHECKS=\(\n([\s\S]*?)\n\)/.exec(DRIFT)?.[1] ?? '').split('\n').map((l) => l.trim());
  it('appends two 0235 checks at the end, each token in the 0235 body and in no earlier body', () => {
    // The two 0235 lines; later migrations append after them (0238, Bot knowledge: three more; 0244, the review priority: four more).
    const start = checks.indexOf('"screening_v2.whatsapp_chat_claim(timestamptz,integer,integer)|wm.variant"');
    expect(start).toBeGreaterThan(0);
    const ours = checks.slice(start, start + 2);
    expect(ours.map((c) => /^"screening_v2\.([a-z0-9_]+)\(/.exec(c)?.[1])).toEqual(['whatsapp_chat_claim', 'whatsapp_apply_action']);
    for (const c of ours) {
      const [, name, token] = /^"screening_v2\.([a-z0-9_]+)\([^)]*\)\|(.+)"$/.exec(c) ?? [];
      expect(bodyIn(SQL, name!), c).toContain(token!);
      expect(token, c).not.toContain("'");
      expect(newestBefore(name!).body, c).not.toContain(token!);
    }
  });
});

describe('the docker harness (scripts/test-whatsapp-sim-fixes.sh)', () => {
  const HARNESS = readFileSync(fileURLToPath(new URL('../../../../scripts/test-whatsapp-sim-fixes.sh', import.meta.url)), 'utf8');
  it('applies 0235 twice as the non-superuser role, hands the schema back after later migrations, runs all five assert files', () => {
    expect(HARNESS).toContain('readonly MIGRATION="0235"');
    expect(HARNESS).toContain("hand_to_migrator 'after every later migration'");
    for (const f of ['whatsapp_assert.sql', 'whatsapp_lexy_assert.sql', 'whatsapp_tap_assert.sql', 'whatsapp_staff_reply_assert.sql', 'whatsapp_sim_fixes_assert.sql']) {
      expect(HARNESS).toContain(`run_sql ${f}`);
    }
    const captured = [...HARNESS.matchAll(/\$\(docker exec "\$CTR" psql ([^"]*?)-(?:t?A?c|tA)\b/g)];
    for (const m of captured) expect(m[0], m[0]).toMatch(/ -q /);
  });
});
