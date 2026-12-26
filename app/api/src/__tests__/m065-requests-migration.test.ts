/**
 * 0257 (the call-back line and the request paths know the inbound screening): the static half, with the rules of
 * m065-inbound-migration.test.ts. The behaviour is proved in app/supabase/tests/m065_pr1b_assert.sql.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { M065_HUNKS, M065_REQUEST_HUNKS } from './support/m065-inbound-hunks.js';
import {
  blocksOf, declarations, driftTokens, FILES, markerProblem, migrationsDir, newest, read, strip, supabaseDir,
} from './support/m065-migration.js';

const FILE = '0257_phone_inbound_requests.sql';
const MIGRATION = read(path.join(migrationsDir, FILE));
const ROLLBACK = read(path.join(supabaseDir, 'rollback', 'm065_pr1b_rollback.sql'));
const REDECLARED = Object.keys(M065_REQUEST_HUNKS);
const NEW = ['phone_inbound_bot_lost', 'phone_inbound_guard_hold', 'phone_inbound_mark_bridged'];
const before = FILES.filter((f) => f.name < FILE);
const code = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const names = (sql: string): string[] =>
  [...sql.matchAll(/^create or replace function screening_v2\.(\w+)\(/gm)].map((m) => m[1]!).sort();

describe('0257: every re-declared function is its newest earlier body plus marked blocks', () => {
  it('declares exactly the twelve functions and the three new ones, once each', () => {
    expect([...REDECLARED].sort()).toEqual([
      'confirm_candidate_voice_callback', 'partner_press_call_now', 'phone_callback_digits', 'phone_callback_hangup',
      'phone_callback_press', 'phone_callback_report', 'phone_inbound_clear_marker', 'phone_inbound_marker_hold',
      'request_phone_rescreen', 'schedule_phone_appointment', 'whatsapp_plan', 'whatsapp_tap_press',
    ]);
    expect(names(MIGRATION)).toEqual([...REDECLARED, ...NEW].sort());
    expect(REDECLARED.filter((fn) => fn in M065_HUNKS)).toEqual([]);
  });

  it.each(REDECLARED)('%s without its blocks is the newest earlier declaration', (fn) => {
    const mine = declarations(MIGRATION, fn)[0]!;
    expect(blocksOf(mine).length).toBeGreaterThan(0);
    expect(strip(mine)).toBe(newest(before, fn).body);
    expect(strip(mine)).not.toMatch(/[▼▲] M065 inbound/);
  });

  it.each(REDECLARED)('the newest declaration of %s carries the blocks unedited', (fn) => {
    expect(markerProblem(FILES, fn, M065_REQUEST_HUNKS)).toBeNull();
  });

  it('fails a later re-declaration that started from the body before 0257', () => {
    const stale = [...FILES, { name: '9998_stale.sql', sql: strip(newest(FILES, 'phone_callback_digits').body) }];
    expect(markerProblem(stale, 'phone_callback_digits', M065_REQUEST_HUNKS)).toContain('9998_stale.sql');
  });

  it('is additive, never waits for the table, swallows no error, and every write names its rows', () => {
    const sql = code(MIGRATION);
    expect(sql.trimStart().startsWith("set local lock_timeout = '5s';")).toBe(true);
    expect(sql).not.toMatch(/\bdrop\s+(table|column|function)\b/i);
    expect(sql).toContain('lock table screening_v2.phone_inbound_calls in access exclusive mode nowait;');
    const altered = [...sql.matchAll(/^alter table (screening_v2\.\w+)/gm)].map((m) => m[1]!);
    expect([...new Set(altered)]).toEqual(['screening_v2.phone_inbound_calls']);
    expect(blocksOf(MIGRATION).join('')).not.toMatch(/when\s+others|query_canceled|57014/i);
    expect(sql.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
    // The production API connections refuse an UPDATE or DELETE without WHERE, also inside a function.
    for (const block of [...blocksOf(MIGRATION), ...NEW.map((fn) => declarations(MIGRATION, fn)[0]!)]) {
      for (const m of code(block).matchAll(/\b(?:update screening_v2\.|delete from )[^;]*;/g)) expect(m[0]).toMatch(/\bwhere\b/);
    }
  });

  it('leaves the reader of the wait to press 1 and the tap, and to no caller of the API', () => {
    expect(MIGRATION).toContain('revoke all on function screening_v2.phone_inbound_guard_hold(uuid) from public, anon, authenticated, service_role;');
    expect(MIGRATION).not.toMatch(/grant [^;]*phone_inbound_guard_hold/);
    const readers = [...REDECLARED, ...NEW].filter((fn) =>
      fn !== 'phone_inbound_guard_hold' && declarations(MIGRATION, fn)[0]!.includes('phone_inbound_guard_hold('));
    expect(readers.sort()).toEqual(['phone_callback_press', 'whatsapp_tap_press']);
  });

  it('keeps the hold after "wrong person" and the clear closed to every caller, service_role included', () => {
    expect(MIGRATION).toContain('revoke all on function screening_v2.phone_inbound_marker_hold(uuid, boolean) from public, anon, authenticated, service_role;');
    expect(MIGRATION).toContain('revoke all on function screening_v2.phone_inbound_clear_marker(uuid, timestamptz, boolean) from public, anon, authenticated, service_role;');
    expect(MIGRATION).not.toMatch(/grant [^;]*phone_inbound_(marker_hold|clear_marker)/);
  });

  it('leaves phone_callback_press closed to every caller, service_role included', () => {
    expect(MIGRATION).toContain('revoke all on function screening_v2.phone_callback_press(uuid, timestamptz) from public, anon, authenticated, service_role;');
    expect(MIGRATION).not.toMatch(/grant [^;]*phone_callback_press/);
  });
});

describe('0257: the rollback file', () => {
  it.each(REDECLARED)('puts back %s verbatim', (fn) => {
    const found = declarations(ROLLBACK, fn);
    expect(found).toHaveLength(1);
    expect(found[0]).toBe(newest(before, fn).body);
  });

  it('puts back nothing else, and refuses first while anything inbound is open', () => {
    expect(names(ROLLBACK)).toEqual([...REDECLARED].sort());
    const guard = ROLLBACK.slice(ROLLBACK.indexOf('do $$'), ROLLBACK.indexOf('$$;', ROLLBACK.indexOf('do $$')));
    expect(guard).toContain('phone_dial_rules where inbound_bot_on');
    expect(guard).toContain('terminal_at is null and inbound_only');
    expect(guard).toContain("kind = 'inbound'");
    expect(guard.match(/raise exception/g)).toHaveLength(3);
    expect(ROLLBACK.indexOf('do $$')).toBeLessThan(ROLLBACK.indexOf('create or replace function'));
    let outside = ROLLBACK;
    for (const fn of REDECLARED) outside = outside.replace(declarations(ROLLBACK, fn)[0]!, '');
    expect(code(outside)).not.toMatch(/\b(drop|delete|truncate|update|alter|grant)\b/i);
  });
});

describe('0257: production drift', () => {
  const tokensOf = driftTokens();
  it.each(REDECLARED)('checks the M065 marker of %s', (fn) => {
    expect(tokensOf(fn)).toContain('M065 inbound');
  });
  it.each(NEW)('checks %s by a word of its own body', (fn) => {
    const tokens = tokensOf(fn);
    expect(tokens).toHaveLength(1);
    const { body } = newest(FILES, fn);
    expect(body.slice(body.indexOf('as $$'))).toContain(tokens[0]!);
    expect(fn.includes(tokens[0]!)).toBe(false);
  });
});
