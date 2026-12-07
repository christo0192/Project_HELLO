/**
 * 0160: the governor section of the Meet tile health report (owner 2026-12-07). Read from the
 * migration text; the behaviour is proven on real Postgres by section G2 of
 * app/supabase/tests/r1_meet_public_rehearsal_assert.sql. These pin the contract:
 *
 *   1. one number (0159 is the Meet media rule's), short lock timeout, nothing destructive, 0158's
 *      write untouched (the API from before 0160 keeps calling it during the rollout);
 *   2. fifteen nullable gov_* columns, each bounded or closed to the API's words, and one table
 *      CHECK that the section is whole and consistent;
 *   3. record_r1_meet_tile_report_v2 is 0158's write verbatim plus the section: replaced when sent,
 *      kept when not; the arguments the API sends, in its order;
 *   4. invoker rights, pinned search_path, service_role only.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../lib/supabase.js', () => ({ supabase: { from: vi.fn(), rpc: vi.fn() }, RESUME_BUCKET: 'resumes_v2' }));

import {
  R1_MEET_TILE_DROP_REASONS,
  R1_MEET_TILE_GOVERNOR_COUNT_MAX,
  r1MeetTileGovernorSchema,
} from '../lib/r1/meet/tile-report.js';

/** 0160's write (the API called it from 0160 to 0161; 0161's v3 records through it). */
const R1_MEET_TILE_REPORT_RPC = 'record_r1_meet_tile_report_v2';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.resolve(here, '../../../supabase/migrations');
const FILE = '0160_r1_meet_tile_report_governor.sql';
const read = (file: string) => readFileSync(path.join(migrations, file), 'utf8').replace(/\r\n/g, '\n');
const SQL = read(FILE);
const CODE = SQL.replace(/^\s*--.*$/gm, '');
const CODE_0158 = read('0158_r1_meet_tile_reports.sql').replace(/^\s*--.*$/gm, '');
const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

function functionBody(code: string, name: string): string {
  const start = code.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  return code.slice(start, code.indexOf('\n$$;', start));
}

const GOV_COLUMNS = [
  'gov_drops', 'gov_climbs', 'gov_last_drop', 'gov_ceiling', 'gov_first_drop_s', 'gov_first_drop_live_s',
  'gov_l0_s', 'gov_l1_s', 'gov_l2_s', 'gov_l3_s', 'gov_l4_s', 'gov_l0_ms', 'gov_l1_ms', 'gov_l2_ms', 'gov_l3_ms',
];

describe('0160 shape', () => {
  it('is the only 0160 migration, after 0159, with a short lock timeout first', () => {
    const files = readdirSync(migrations).filter((f) => /^\d{4}_/.test(f)).sort();
    expect(files.filter((f) => f.startsWith('0160_'))).toEqual([FILE]);
    expect(files[files.indexOf(FILE) - 1]).toBe('0159_r1_meet_media_off.sql');
    const lock = CODE.indexOf("set local lock_timeout = '10s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(CODE.indexOf('alter table'));
  });

  it('is additive: it drops, deletes and replaces nothing that exists; 0158 write untouched', () => {
    expect(CODE).not.toMatch(/\bdrop (table|column|schema|function|view|index|trigger|constraint)\b/i);
    expect(CODE).not.toMatch(/\b(delete from|truncate|alter column|update screening_v2)\b/i);
    expect([...CODE.matchAll(/alter table (\S+)/g)].map((m) => m[1])).toEqual([
      'screening_v2.r1_meet_tile_reports',
      'screening_v2.r1_meet_tile_reports',
    ]);
    expect(CODE).not.toMatch(/create table/i);
    expect([...CODE.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1])).toEqual([R1_MEET_TILE_REPORT_RPC]);
    // 0158's function is never named for replacement here: an API from before 0160 keeps it.
    expect(CODE).not.toMatch(/function screening_v2\.record_r1_meet_tile_report\(/);
  });
});

describe('0160 the columns', () => {
  it('adds exactly the fifteen gov_* columns, nullable, each bounded or closed', () => {
    const added = [...CODE.matchAll(/add column if not exists (\w+) (smallint|integer|text) (.*),?$/gm)];
    expect(added.map((m) => m[1])).toEqual(GOV_COLUMNS);
    for (const [, name, type, rest] of added) {
      expect(rest, name).not.toMatch(/not null|default/);
      if (type === 'text') expect(rest, name).toContain(`${name} in (${R1_MEET_TILE_DROP_REASONS.map((w) => `'${w}'`).join(', ')})`);
      else expect(rest, name).toMatch(new RegExp(`${name} is null or ${name} between \\d+ and \\d+`));
    }
    expect(CODE).not.toMatch(/\bjsonb?\b/);
  });

  it('bounds each column exactly as the API schema does', () => {
    const bounds = (name: string) => {
      const match = CODE.match(new RegExp(`${name} between (\\d+) and (\\d+)`));
      return match ? [Number(match[1]), Number(match[2])] : null;
    };
    expect(bounds('gov_drops')).toEqual([0, R1_MEET_TILE_GOVERNOR_COUNT_MAX]);
    expect(bounds('gov_climbs')).toEqual([0, R1_MEET_TILE_GOVERNOR_COUNT_MAX]);
    expect(bounds('gov_ceiling')).toEqual([1, 4]);
    for (const name of ['gov_first_drop_s', 'gov_first_drop_live_s', 'gov_l0_s', 'gov_l1_s', 'gov_l2_s', 'gov_l3_s', 'gov_l4_s']) {
      expect(bounds(name), name).toEqual([0, 86_400]);
    }
    for (const name of ['gov_l0_ms', 'gov_l1_ms', 'gov_l2_ms', 'gov_l3_ms']) expect(bounds(name), name).toEqual([0, 10_000]);
    // The schema agrees at the edges.
    const ok = {
      drops: 0, climbs: 0, last_drop: null, ceiling: null, first_drop_s: null, first_drop_live_s: null,
      l0_s: 86_400, l1_s: 0, l2_s: 0, l3_s: 0, l4_s: 0, l0_ms: 10_000, l1_ms: null, l2_ms: null, l3_ms: null,
    };
    expect(r1MeetTileGovernorSchema.safeParse(ok).success).toBe(true);
    expect(r1MeetTileGovernorSchema.safeParse({ ...ok, l0_s: 86_401 }).success).toBe(false);
    expect(r1MeetTileGovernorSchema.safeParse({ ...ok, l0_ms: 10_001 }).success).toBe(false);
  });

  it('one table CHECK, added only when missing: the section is all null, or whole and consistent', () => {
    const check = squash(CODE.slice(CODE.indexOf('do $$'), CODE.indexOf('end;\n$$;', CODE.indexOf('do $$'))));
    expect(check).toContain("conname = 'chk_r1_meet_tile_reports_governor'");
    expect(check).toContain('add constraint chk_r1_meet_tile_reports_governor check (');
    for (const column of GOV_COLUMNS) expect(check, column).toContain(`${column} is null`);
    expect(check).toContain('(gov_drops = 0) = (gov_last_drop is null)');
    expect(check).toContain('(gov_drops = 0) = (gov_first_drop_s is null)');
    expect(check).toContain('(gov_drops = 0) = (gov_first_drop_live_s is null)');
  });
});

describe('0160 the write', () => {
  const v2 = () => functionBody(CODE, R1_MEET_TILE_REPORT_RPC);

  it('takes 0158 arguments in their order, then the fifteen section arguments in the API order', () => {
    const params = (body: string) =>
      [...body.slice(0, body.indexOf(')\nreturns')).matchAll(/^\s+(p_\w+) (\w+)/gm)].map((m) => `${m[1]} ${m[2]}`);
    const before = params(functionBody(CODE_0158, 'record_r1_meet_tile_report'));
    expect(before).toHaveLength(18);
    const after = params(v2());
    expect(after.slice(0, 18)).toEqual(before);
    expect(after.slice(18)).toEqual(
      GOV_COLUMNS.map((column) => `p_${column} ${column === 'gov_last_drop' ? 'text' : 'integer'}`),
    );
  });

  it('is 0158 write verbatim in its rules: the same checks, the same upsert of the 0158 columns, the same cap', () => {
    const old = squash(functionBody(CODE_0158, 'record_r1_meet_tile_report'));
    const body = squash(v2());
    for (const rule of [
      'if p_booking_id is null or p_now is null then return false; end if;',
      'if not exists (select 1 from screening_v2.r1_meet_bookings b where b.id = p_booking_id) then return false; end if;',
      'on conflict (booking_id) do update set reports = r.reports + 1,',
      'fallback = coalesce(r.fallback, excluded.fallback),',
      'where r.reports < 40; get diagnostics v_done = row_count; return v_done > 0;',
      'returns boolean language plpgsql security invoker set search_path = pg_catalog, screening_v2',
    ]) {
      expect(old, rule).toContain(rule);
      expect(body, rule).toContain(rule);
    }
    // Every 0158 assignment is still there, unchanged.
    const assignments = (text: string) => [...text.matchAll(/(\w+) = (excluded\.\w+|greatest\([^)]*\)|coalesce\([^)]*\)|r\.reports \+ 1)/g)].map((m) => m[0]);
    const oldAssignments = assignments(old.slice(old.indexOf('do update')));
    expect(oldAssignments.length).toBeGreaterThan(15);
    for (const assignment of oldAssignments) expect(body, assignment).toContain(assignment);
  });

  it('replaces the section when the report carries it, and keeps it when it does not', () => {
    const body = squash(v2());
    for (const column of GOV_COLUMNS) {
      expect(body, column).toContain(
        `${column} = case when excluded.gov_drops is null then r.${column} else excluded.${column} end`,
      );
    }
  });

  it('runs with invoker rights and a pinned search_path, executable by service_role only', () => {
    const body = v2();
    expect(body).toContain('security invoker');
    expect(body).not.toContain('security definer');
    expect(squash(CODE)).toMatch(
      new RegExp(`revoke all on function screening_v2\\.${R1_MEET_TILE_REPORT_RPC}\\([^)]*\\) from public, anon, authenticated;`),
    );
    expect(squash(CODE)).toMatch(
      new RegExp(`grant execute on function screening_v2\\.${R1_MEET_TILE_REPORT_RPC}\\([^)]*\\) to service_role;`),
    );
    expect(CODE).not.toMatch(/grant [^;]* to (anon|authenticated|public)\b/i);
    // The signature in the grants is the function's (33 arguments).
    const grant = squash(CODE).match(/grant execute on function screening_v2\.\w+\(([^)]*)\)/)![1]!;
    expect(grant.split(',')).toHaveLength(33);
    expect(SQL).toContain("notify pgrst, 'reload schema';");
  });
});
