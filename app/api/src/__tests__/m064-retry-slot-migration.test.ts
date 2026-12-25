/**
 * Migration 0251 (M064, WP-C): the re-dial slot. Structural pins, asserted against the migration
 * TEXT (behaviour runs on real Postgres: app/supabase/tests/m064_slot_assert.sql).
 *
 * 0251 re-declares ONE live function, list_phone_due, from its newest (and only) declaration, 0186,
 * byte for byte plus one marked hunk (design-v4 §3.2): the hold is the FIRST qualifier of the `rest`
 * CTE. Stripping the exact hunk text must give 0186's declaration back exactly (AC-C8): with the
 * switch off the hold answers false at its first operand, so the read is 0186's.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const TESTS = path.resolve(here, '../../../supabase/tests');
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const readMigration = (file: string): string => lf(readFileSync(path.join(MIGRATIONS, file), 'utf8'));
const stripComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const flat = (sql: string): string => stripComments(sql).replace(/\s+/g, ' ').trim();

const FILE = '0251_phone_retry_slot.sql';
const M0251 = readMigration(FILE);
const M0186 = readMigration('0186_m045_phone_due_read.sql');
const ASSERT = lf(readFileSync(path.join(TESTS, 'm064_slot_assert.sql'), 'utf8'));

/** One declaration of `<schema>.<name>(`, header to the closing `$$;`. */
function bodyIn(sql: string, name: string, schema = 'screening_v2'): string {
  const anchor = `create or replace function ${schema}.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + '\n$$;\n'.length);
}

/** The text between a declaration's opening `$$` and its closing `$$;`. */
function innerBody(decl: string): string {
  const open = decl.indexOf('$$');
  return decl.slice(open + 2, decl.lastIndexOf('$$;'));
}

/** The revoke / grant statements naming one function, whitespace folded. */
function privilegeLines(sql: string, name: string): string[] {
  return [...stripComments(sql).matchAll(/^(revoke|grant) [^;]*;/gm)]
    .map((m) => m[0].replace(/\s+/g, ' '))
    .filter((s) => s.includes(`screening_v2.${name}(`));
}

/** The comment on one function: the concatenated string literals. */
function commentOn(sql: string, signature: string): string {
  const anchor = `comment on function screening_v2.${signature} is\n`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`no comment on ${signature}`);
  const end = sql.indexOf(';\n', start);
  return [...sql.slice(start + anchor.length, end).matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]).join('');
}

/** The exact hunk text of design-v4 §3.2 (the leading `where ` stays on the marker line). */
const HUNK = '-- ▼ 0251 retry slot\n           not screening_v2.phone_retry_slot_holds(d.id, p_now) and\n'
  + '           -- ▲ 0251 retry slot\n           ';

const MACHINE_CLOCK =
  /\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday)\s*\(|\bcurrent_(timestamp|date|time)\b|\blocaltimestamp\b/i;
/** The orchestrator's rule, over raw text: not even `p_now(`-like spellings or a comment. */
const BANNED_TEXT = /now\(|current_timestamp|clock_timestamp\(|statement_timestamp\(|when\s+others/i;

describe('0251: frame', () => {
  it('is the only migration numbered 0251', () => {
    expect(readdirSync(MIGRATIONS).filter((f) => f.startsWith('0251_'))).toEqual([FILE]);
  });

  it('first statement is the lock timeout; the file ends by reloading the PostgREST schema', () => {
    const statements = stripComments(M0251).split('\n').map((l) => l.trim()).filter((l) => l !== '');
    expect(statements[0]).toBe("set local lock_timeout = '10s';");
    expect(statements[statements.length - 1]).toBe("notify pgrst, 'reload schema';");
  });

  it('declares exactly the three new functions and list_phone_due, and nothing else', () => {
    const declared = [...stripComments(M0251).matchAll(/create or replace function screening_v2\.(\w+)\(/g)]
      .map((m) => m[1]);
    expect(declared).toEqual(['phone_retry_slot_at', 'phone_retry_slot_holds', 'phone_retry_slot_held_ids',
      'list_phone_due']);
    const code = stripComments(M0251);
    expect(code).not.toMatch(/create (table|index|trigger|or replace trigger|view|or replace view)/i);
    expect(code).not.toMatch(/\b(alter|drop|delete|insert|update|truncate)\b/i);
  });

  it('no SET clause other than search_path (the migration role is not a superuser)', () => {
    const sets = [...stripComments(M0251).matchAll(/^\s*set\s+([a-z_]+)/gim)].map((m) => m[1]!.toLowerCase());
    expect(sets.filter((s) => s !== 'search_path' && s !== 'local')).toEqual([]);
    // Inline `set search_path` on the one-line headers too: every SET in a header is search_path.
    for (const m of stripComments(M0251).matchAll(/\bset\s+(\w+)\s*=/gi)) {
      expect(m[1]!.toLowerCase()).toBe('search_path');
    }
    expect((stripComments(M0251).match(/set search_path = pg_catalog, screening_v2/g) ?? []).length).toBe(4);
    expect(stripComments(M0251)).not.toMatch(/security invoker|owner to|create extension/i);
  });

  it('no clock read and no `when others` anywhere in the file, comments included (p_now is the only clock)', () => {
    expect(M0251).not.toMatch(BANNED_TEXT);
    expect(M0251).not.toMatch(MACHINE_CLOCK);
  });
});

describe('0251: list_phone_due is the 0186 body plus one marked hunk (AC-C8)', () => {
  const decl = bodyIn(M0251, 'list_phone_due');
  const original = bodyIn(M0186, 'list_phone_due');

  it('0186 is its only earlier declaration: no other migration declares list_phone_due', () => {
    const declares = readdirSync(MIGRATIONS)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort()
      .filter((f) => /create\s+or\s+replace\s+function\s+screening_v2\.list_phone_due\s*\(/i.test(readMigration(f)));
    expect(declares).toEqual(['0186_m045_phone_due_read.sql', FILE]);
  });

  it('carries the hunk exactly once', () => {
    expect(decl.split(HUNK).length - 1).toBe(1);
    expect(decl.split('0251 retry slot').length - 1).toBe(2);
    expect(decl.split('phone_retry_slot_holds').length - 1).toBe(1);
  });

  it('stripping the exact hunk text gives the 0186 declaration back byte for byte', () => {
    expect(decl.replace(HUNK, '')).toBe(original);
  });

  it('CONTROL: the strip is not vacuous (the declarations differ before it)', () => {
    expect(decl).not.toBe(original);
    expect(original).not.toContain('phone_retry_slot');
  });

  it('the hold is the first qualifier of the ordinary batch (rest), and only there', () => {
    const rest = decl.slice(decl.indexOf('  rest as ('), decl.indexOf('  select o.id'));
    expect(rest).toContain(`     where ${HUNK}(coalesce(p_exclude_phone_parsing, false) is false`);
    const reconnects = decl.slice(decl.indexOf('  reconnects as ('), decl.indexOf('  rest as ('));
    expect(reconnects).not.toContain('phone_retry_slot');
    const due = decl.slice(decl.indexOf('  due as not materialized ('), decl.indexOf('  reconnects as ('));
    expect(due).not.toContain('phone_retry_slot');
    expect(rest.indexOf('phone_retry_slot_holds')).toBeLessThan(rest.indexOf('phone_due_row_dialable'));
    expect(rest.indexOf('phone_retry_slot_holds')).toBeLessThan(rest.indexOf('phone_due_sibling_blocked'));
  });

  it('re-issues the 0186 revoke and grant, and keeps the 0186 comment plus one sentence naming 0251', () => {
    expect(privilegeLines(M0251, 'list_phone_due')).toEqual(privilegeLines(M0186, 'list_phone_due'));
    const sig = 'list_phone_due(timestamptz, integer, integer, uuid, boolean)';
    const before = commentOn(M0186, sig);
    const after = commentOn(M0251, sig);
    expect(after.startsWith(`${before} 0251 (M064): `)).toBe(true);
    expect(after.slice(before.length).split('. ').filter((s) => s.trim() !== '').length).toBe(1);
  });
});

describe('0251: the slot, the hold and the held-ids read are the design text (§3.1)', () => {
  it('phone_retry_slot_at: 10:00 IST of p_now\'s IST day plus a digest of (engagement, IST date) mod 600 minutes', () => {
    expect(flat(bodyIn(M0251, 'phone_retry_slot_at'))).toBe(flat(`
create or replace function screening_v2.phone_retry_slot_at(p_engagement_id uuid, p_now timestamptz)
returns timestamptz language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select ((screening_v2.phone_ist_date(p_now) + time '10:00') at time zone 'Asia/Kolkata')
         + make_interval(mins => (('x' || substr(screening_v2.sha256_hex(
               p_engagement_id::text || ':' || screening_v2.phone_ist_date(p_now)::text), 1, 7))::bit(28)::integer % 600));
$$;`));
  });

  it('phone_retry_slot_holds: cost 10, the switch first, then the slot, then the row tests', () => {
    expect(flat(bodyIn(M0251, 'phone_retry_slot_holds'))).toBe(flat(`
create or replace function screening_v2.phone_retry_slot_holds(p_engagement_id uuid, p_now timestamptz)
returns boolean language sql stable security definer cost 10
set search_path = pg_catalog, screening_v2 as $$
  select screening_v2.phone_retry_slot_on()
     and p_now < screening_v2.phone_retry_slot_at(p_engagement_id, p_now)
     and exists (select 1 from screening_v2.phone_engagements e
                  where e.id = p_engagement_id
                    and e.state = 'eligible'
                    and e.terminal_at is null
                    and not (e.state_reason is not distinct from 'call_now'
                             and screening_v2.phone_ist_date(e.updated_at) = screening_v2.phone_ist_date(p_now)))
     and not screening_v2.phone_engagement_callback_owed(p_engagement_id)
     and not exists (select 1 from screening_v2.phone_appointments ap
                      where ap.engagement_id = p_engagement_id and ap.status in ('scheduled','confirmed'))
     and coalesce((select max(a.ist_date) from screening_v2.phone_call_attempts a
                    where a.engagement_id = p_engagement_id
                      and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')),
                  screening_v2.phone_ist_date(p_now)) < screening_v2.phone_ist_date(p_now);
$$;`));
  });

  it('phone_retry_slot_held_ids: plpgsql, stable; bad input raises 22023; answers {"on", "held"}', () => {
    const decl = bodyIn(M0251, 'phone_retry_slot_held_ids');
    expect(flat(decl.slice(0, decl.indexOf('$$')))).toBe(flat(`
create or replace function screening_v2.phone_retry_slot_held_ids(p_now timestamptz, p_ids uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as`));
    expect(flat(innerBody(decl))).toBe(flat(`
begin
  if p_now is null or not isfinite(p_now) or cardinality(coalesce(p_ids, '{}'::uuid[])) > 200 then
    raise exception using errcode = '22023', message = 'phone_retry_slot_held_ids: bad input';
  end if;
  return jsonb_build_object(
    'on', screening_v2.phone_retry_slot_on(),
    'held', coalesce((select jsonb_agg(x) from unnest(coalesce(p_ids, '{}'::uuid[])) x
                       where screening_v2.phone_retry_slot_holds(x, p_now)), '[]'::jsonb));
end;
`));
  });

  it('the three new functions are revoked from public, anon, authenticated and granted to service_role only', () => {
    for (const [name, args] of [['phone_retry_slot_at', 'uuid, timestamptz'], ['phone_retry_slot_holds', 'uuid, timestamptz'],
      ['phone_retry_slot_held_ids', 'timestamptz, uuid[]']] as const) {
      expect(privilegeLines(M0251, name)).toEqual([
        `revoke all on function screening_v2.${name}(${args}) from public, anon, authenticated;`,
        `grant execute on function screening_v2.${name}(${args}) to service_role;`,
      ]);
    }
  });

  it('no new function body carries a machine clock or `when others` (the policy suite\'s phone_% rule)', () => {
    for (const name of ['phone_retry_slot_at', 'phone_retry_slot_holds', 'phone_retry_slot_held_ids', 'list_phone_due']) {
      const inner = innerBody(bodyIn(M0251, name));
      expect(inner, name).not.toMatch(MACHINE_CLOCK);
      expect(inner, name).not.toMatch(/when\s+others/i);
    }
  });
});

describe('m064_slot_assert.sql: self-contained, and its 0186 copy is exact', () => {
  it('one begin … rollback transaction, ON_ERROR_STOP', () => {
    const lines = stripComments(ASSERT).split('\n').map((l) => l.trim()).filter((l) => l !== '');
    expect(lines[0]).toBe('\\set ON_ERROR_STOP on');
    expect(lines[1]).toBe('begin;');
    expect(lines[lines.length - 1]).toBe('rollback;');
    expect(stripComments(ASSERT).replace(/\bon commit drop\b/gi, '')).not.toMatch(/\bcommit\b/i);
  });

  it('the scratch list_phone_due_0186 is 0186\'s declaration byte for byte under the scratch name', () => {
    const scratch = bodyIn(ASSERT, 'list_phone_due_0186', '_m064s');
    expect(scratch.replace('create or replace function _m064s.list_phone_due_0186(',
      'create or replace function screening_v2.list_phone_due(')).toBe(bodyIn(M0186, 'list_phone_due'));
  });

  it('uses no phone-canary fixture helper, no machine clock, and no phone number', () => {
    const code = stripComments(ASSERT);
    expect(code).not.toMatch(/phone_canary|fixtures\.sql|_pc\.|\\i /);
    expect(code).not.toMatch(MACHINE_CLOCK);
    expect(ASSERT).not.toMatch(/\+91\d/);
    expect(ASSERT).not.toMatch(/phone_e164/);
  });

  it('every call of the slot functions and of list_phone_due passes an explicit p_now', () => {
    const code = stripComments(ASSERT);
    const calls = [...code.matchAll(/screening_v2\.(list_phone_due|phone_due_any|phone_retry_slot_(?:at|holds|held_ids)|list_phone_call_now_due|list_phone_wa_book_due)\(([^,)]*)/g)];
    expect(calls.length).toBeGreaterThan(20);
    for (const m of calls) expect(m[2]!.trim(), m[0]).not.toBe('');
  });
});
