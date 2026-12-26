/**
 * 0256 (a candidate calls in): the static half. The behaviour is proved against a real database in
 * app/supabase/tests/m065_pr1a_assert.sql.
 *
 *  1. The hunk test: each re-declared body, with its `M065 inbound` blocks taken out, is the newest EARLIER
 *     declaration byte for byte.
 *  2. The forward marker test: the NEWEST declaration of each of those functions still carries every block,
 *     unedited. A later migration that starts from an older body fails here.
 *  3. The rollback file puts back exactly those earlier bodies, except the one that must stay.
 *  4. The production drift list names every function of this migration.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { M065_HUNKS } from './support/m065-inbound-hunks.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const supabaseDir = path.resolve(here, '../../../supabase');
const migrationsDir = path.join(supabaseDir, 'migrations');
const FILE = '0256_phone_inbound_screening.sql';
const read = (file: string): string => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const MIGRATION = read(path.join(migrationsDir, FILE));
const ROLLBACK = read(path.join(supabaseDir, 'rollback', 'm065_pr1a_rollback.sql'));

const REDECLARED = Object.keys(M065_HUNKS);
const HOW_TO_FIX = 're-declare from the M065 body and keep its marked lines';

interface SqlFile { readonly name: string; readonly sql: string }

const FILES: readonly SqlFile[] = readdirSync(migrationsDir)
  .filter((f) => /^\d{4}_.*\.sql$/.test(f))
  .sort()
  .map((name) => ({ name, sql: read(path.join(migrationsDir, name)) }));

/** Every declaration of a function in one file, in order: from `create` to its closing `$$;`. */
function declarations(sql: string, fn: string): string[] {
  const out: string[] = [];
  const start = new RegExp(`^create or replace function screening_v2\\.${fn}\\(`, 'gm');
  for (let m = start.exec(sql); m !== null; m = start.exec(sql)) {
    const open = sql.indexOf('as $$', m.index);
    const close = sql.indexOf('$$;', open + 'as $$'.length);
    if (open < 0 || close < 0) throw new Error(`unreadable declaration of ${fn}`);
    out.push(sql.slice(m.index, close + '$$;'.length));
  }
  return out;
}

/** The effective declaration: the last one of the last file that has it. */
function newest(files: readonly SqlFile[], fn: string): { name: string; body: string } {
  for (let i = files.length - 1; i >= 0; i -= 1) {
    const found = declarations(files[i]!.sql, fn);
    if (found.length > 0) return { name: files[i]!.name, body: found.at(-1)! };
  }
  throw new Error(`no declaration of ${fn}`);
}

const BLOCK = /^[ ]*-- ▼ M065 inbound [^\n]*\n[\s\S]*?^[ ]*-- ▲ M065 inbound [^\n]*\n/gm;
const blocksOf = (body: string): string[] => body.match(BLOCK) ?? [];
const strip = (body: string): string => body.replace(BLOCK, '');

/** What is wrong with the newest declaration of `fn`, or null. */
function markerProblem(files: readonly SqlFile[], fn: string): string | null {
  const { name, body } = newest(files, fn);
  const have = blocksOf(body);
  const want = M065_HUNKS[fn]!;
  if (have.length !== want.length || want.some((text, i) => text !== have[i])) {
    return `${fn} in ${name}: ${HOW_TO_FIX}`;
  }
  return null;
}

describe('0256: every re-declared function is its newest earlier body plus marked blocks', () => {
  const before = FILES.filter((f) => f.name < FILE);

  it('re-declares exactly the eight functions, once each', () => {
    expect([...REDECLARED].sort()).toEqual([
      'admit_phone_attempt',
      'apply_phone_event',
      'ensure_ashby_phone_engagement',
      'phone_due_row_dialable',
      'phone_due_sibling_blocked',
      'phone_engagement_reached_dials',
      'reclaim_phone_attempt_leases',
      'release_ashby_number_after_identity_mismatch',
    ]);
    const declared = [...MIGRATION.matchAll(/^create or replace function screening_v2\.(\w+)\(/gm)].map((m) => m[1]!);
    expect(new Set(declared).size).toBe(declared.length);
    const old = declared.filter((fn) => before.some((f) => declarations(f.sql, fn).length > 0));
    expect(old.sort()).toEqual([...REDECLARED].sort());
  });

  it.each(REDECLARED)('%s without its blocks is the newest earlier declaration', (fn) => {
    const mine = declarations(MIGRATION, fn)[0]!;
    expect(blocksOf(mine).length).toBeGreaterThan(0);
    expect(strip(mine)).toBe(newest(before, fn).body);
  });

  it('no marker stands outside a complete pair', () => {
    for (const fn of REDECLARED) {
      expect(strip(declarations(MIGRATION, fn)[0]!), fn).not.toMatch(/[▼▲] M065 inbound/);
    }
  });

  it('is additive, waits at most five seconds for a lock, and swallows no error', () => {
    const code = MIGRATION.replace(/--[^\n]*/g, '');
    expect(code.trimStart().startsWith("set local lock_timeout = '5s';")).toBe(true);
    expect(code).not.toMatch(/\bdrop\s+(table|column|function)\b/i);
    expect(code).not.toMatch(/\balter\s+column\b/i);
    // PIB01 (our own refusal) and a lock that is taken are caught by name; never everything, never a cancel.
    expect(code).not.toMatch(/when\s+others/i);
    expect(code).not.toMatch(/query_canceled|57014/i);
    expect(code.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('locks its tables before it alters one, together and without ever waiting', () => {
    const code = MIGRATION.replace(/--[^\n]*/g, '');
    const lock = /lock table ([^;]*?)\s+in access exclusive mode nowait;/.exec(code);
    expect(lock).not.toBeNull();
    const locked = lock![1]!.split(',').map((t) => t.trim());
    const altered = [...code.matchAll(/^(?:alter table|create index[^\n]*? on) (screening_v2\.\w+)/gm)];
    expect(altered.length).toBeGreaterThan(10);
    expect([...new Set(altered.map((m) => m[1]!))].sort()).toEqual([...locked].sort());
    expect(lock!.index).toBeLessThan(altered[0]!.index);
  });

  it('ships switched off', () => {
    expect(MIGRATION).toMatch(/inbound_bot_on\s+boolean not null default false/);
  });
});

describe('0256: a later migration keeps the marked lines', () => {
  it.each(REDECLARED)('the newest declaration of %s carries them unedited', (fn) => {
    expect(markerProblem(FILES, fn)).toBeNull();
  });

  const fn = 'phone_engagement_reached_dials';
  const current = newest(FILES, fn).body;

  it('fails a re-declaration that started from the body before 0256', () => {
    const stale = [...FILES, { name: '9998_stale.sql', sql: strip(current) }];
    expect(markerProblem(stale, fn)).toBe(`${fn} in 9998_stale.sql: ${HOW_TO_FIX}`);
  });

  it('fails a re-declaration that edited a marked line', () => {
    const edited = current.replace("and a.kind <> 'inbound'", "and a.kind = 'inbound'");
    expect(edited).not.toBe(current);
    expect(markerProblem([...FILES, { name: '9999_edited.sql', sql: edited }], fn)).toContain(HOW_TO_FIX);
  });

  it('accepts a later re-declaration that kept them and changed something else', () => {
    const kept = current.replace('stable', 'stable\nparallel safe');
    expect(kept).not.toBe(current);
    expect(markerProblem([...FILES, { name: '9999_kept.sql', sql: kept }], fn)).toBeNull();
  });
});

describe('0256: the rollback file', () => {
  const back = REDECLARED.filter((fn) => fn !== 'phone_engagement_reached_dials');

  it.each(back)('puts back %s verbatim', (fn) => {
    const found = declarations(ROLLBACK, fn);
    expect(found).toHaveLength(1);
    expect(found[0]).toBe(newest(FILES.filter((f) => f.name < FILE), fn).body);
  });

  it('leaves the dial count alone: the older body would count past inbound calls as dials', () => {
    expect(declarations(ROLLBACK, 'phone_engagement_reached_dials')).toEqual([]);
    const all = [...ROLLBACK.matchAll(/^create or replace function screening_v2\.(\w+)\(/gm)].map((m) => m[1]!);
    expect(all.sort()).toEqual([...back].sort());
  });

  it('refuses before it changes anything while the switch is on or an inbound-only cycle or a live inbound attempt exists', () => {
    const guard = ROLLBACK.slice(ROLLBACK.indexOf('do $$'), ROLLBACK.indexOf('$$;', ROLLBACK.indexOf('do $$')));
    expect(guard).toContain('phone_dial_rules where inbound_bot_on');
    expect(guard).toContain('terminal_at is null and inbound_only');
    expect(guard).toContain("kind = 'inbound'");
    expect(guard.match(/raise exception/g)).toHaveLength(3);
    expect(ROLLBACK.indexOf('do $$')).toBeLessThan(ROLLBACK.indexOf('create or replace function'));
  });

  it('drops nothing and is not in the folder a deploy applies', () => {
    let outside = ROLLBACK;
    for (const fn of back) outside = outside.replace(declarations(ROLLBACK, fn)[0]!, '');
    expect(outside.replace(/--[^\n]*/g, '')).not.toMatch(/\b(drop|delete|truncate|update)\b/i);
    expect(FILES.some((f) => f.name.includes('rollback'))).toBe(false);
  });
});

describe('0256: production drift', () => {
  const drift = read(path.resolve(here, '../../../../scripts/verify-prod-function-drift.sh'));
  const from = drift.indexOf('CHECKS=(\n');
  const checks = drift.slice(from, drift.indexOf('\n)\n', from)).split('\n')
    .map((l) => l.trim()).filter((l) => l.startsWith('"')).map((l) => l.slice(1, -1).split('|') as [string, string]);
  const tokensOf = (fn: string): string[] =>
    checks.filter(([sig]) => sig.startsWith(`screening_v2.${fn}(`)).map(([, token]) => token);

  it.each(REDECLARED)('checks the M065 marker of %s', (fn) => {
    expect(tokensOf(fn)).toContain('M065 inbound');
  });

  it('checks every new function by a word of its own body', () => {
    const declared = [...MIGRATION.matchAll(/^create or replace function screening_v2\.(\w+)\(/gm)].map((m) => m[1]!);
    for (const fn of declared.filter((f) => !REDECLARED.includes(f))) {
      const tokens = tokensOf(fn);
      expect(tokens, fn).toHaveLength(1);
      // The newest body: a later migration that changes a rule value changes its line in the script too.
      const { body } = newest(FILES, fn);
      if (fn === 'phone_inbound_server_release') {
        expect(tokens[0]).toBe('RETURNS void'); // The hook ships without a body.
        continue;
      }
      expect(body.slice(body.indexOf('as $$')), fn).toContain(tokens[0]!);
      // pg_get_functiondef prints the name too, so a token that is only the name would prove nothing.
      expect(fn.includes(tokens[0]!), fn).toBe(false);
    }
  });
});
