/**
 * 0158: the Meet tile health report table and its one write (owner 2026-12-04). Read from the
 * migration text; the behaviour is proven on real Postgres by section G of
 * app/supabase/tests/r1_meet_public_rehearsal_assert.sql. These pin the contract:
 *
 *   1. one number (0157 is the shared scorecard view's), short lock timeout, nothing destructive;
 *   2. one row per booking, cascading with the booking, closed words and bounded numbers only (no
 *      jsonb, no free text), every vocabulary equal to the API's;
 *   3. the write keeps the last values, the maxima, the FIRST fallback, and stops at 40 reports;
 *   4. invoker rights, pinned search_path, service_role only; RLS on, no policy.
 *
 * The API calls 0161's record_r1_meet_tile_report_v3 since 2026-12-07 (it records through 0160's
 * v2); 0158's function stays for an API from before 0160 (r1-meet-tile-report-governor-migration.test.ts,
 * r1-meet-tile-report-audio-migration.test.ts).
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../lib/supabase.js', () => ({ supabase: { from: vi.fn(), rpc: vi.fn() }, RESUME_BUCKET: 'resumes_v2' }));

import {
  R1_MEET_TILE_FALLBACKS,
  R1_MEET_TILE_KINDS,
  R1_MEET_TILE_LEVEL_SOURCES,
  R1_MEET_TILE_REPORTS_PER_BOOKING,
  R1_MEET_TILE_STAGES,
} from '../lib/r1/meet/tile-report.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.resolve(here, '../../../supabase/migrations');
const FILE = '0158_r1_meet_tile_reports.sql';
/** 0158's write (the API from before 0160 calls it; 0160 adds record_r1_meet_tile_report_v2). */
const R1_MEET_TILE_REPORT_RPC = 'record_r1_meet_tile_report';
const SQL = readFileSync(path.join(migrations, FILE), 'utf8').replace(/\r\n/g, '\n');
const CODE = SQL.replace(/^\s*--.*$/gm, '');
const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

function tableBody(): string {
  const start = CODE.indexOf('create table if not exists screening_v2.r1_meet_tile_reports (');
  expect(start).toBeGreaterThan(-1);
  return CODE.slice(start, CODE.indexOf('\n);', start));
}

function functionBody(): string {
  const start = CODE.indexOf(`create or replace function screening_v2.${R1_MEET_TILE_REPORT_RPC}(`);
  expect(start).toBeGreaterThan(-1);
  return CODE.slice(start, CODE.indexOf('\n$$;', start));
}

const list = (words: readonly string[]) => words.map((word) => `'${word}'`).join(', ');

describe('0158 shape', () => {
  it('is the only 0158 migration', () => {
    const files = readdirSync(migrations);
    expect(files.filter((f) => f.startsWith('0158_'))).toEqual([FILE]);
    const lock = CODE.indexOf("set local lock_timeout = '10s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(CODE.indexOf('create table'));
  });

  it('is additive: it drops, deletes and alters nothing that exists', () => {
    expect(CODE).not.toMatch(/\bdrop (table|column|schema|function|view|index|trigger|constraint)\b/i);
    expect(CODE).not.toMatch(/\b(delete from|truncate|alter column)\b/i);
    expect([...CODE.matchAll(/alter table (\S+)/g)].map((m) => m[1])).toEqual(['screening_v2.r1_meet_tile_reports']);
    expect([...CODE.matchAll(/create table if not exists (\S+)/g)].map((m) => m[1])).toEqual(['screening_v2.r1_meet_tile_reports']);
    expect([...CODE.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1])).toEqual([R1_MEET_TILE_REPORT_RPC]);
  });
});

describe('0158 the table', () => {
  it('is one row per booking, cascading with the booking (every erase of a booking covers it)', () => {
    expect(squash(tableBody())).toContain(
      'booking_id uuid primary key references screening_v2.r1_meet_bookings (id) on delete cascade',
    );
  });

  it('holds closed words and bounded numbers only: no jsonb, no free text', () => {
    const body = tableBody();
    expect(body).not.toMatch(/\bjsonb?\b/);
    // Every text column is closed by an IN list.
    const textColumns = [...body.matchAll(/^\s+(\w+) text\b(.*)$/gm)];
    expect(textColumns.map((m) => m[1])).toEqual(['tile', 'fallback', 'levels', 'meeting_levels', 'stage_last']);
    for (const [, name, rest] of textColumns) expect(rest, name).toMatch(/check \(/);
    // Every integer column is bounded.
    for (const [, name, rest] of body.matchAll(/^\s+(\w+) (?:integer|smallint)\b(.*)$/gm)) {
      expect(rest, name).toMatch(/between \d+ and \d+/);
    }
  });

  it('names exactly the columns of the design', () => {
    const columns = [...tableBody().matchAll(/^\s{2}(\w+) (?:uuid|integer|smallint|text|timestamptz)\b/gm)].map((m) => m[1]);
    expect(columns).toEqual([
      'booking_id', 'reports', 'first_at', 'last_at', 'tile', 'fallback', 'quality_last', 'quality_max',
      'frame_ms_last', 'frame_ms_max', 'interval_ms_last', 'interval_ms_max', 'raf_ms_last', 'fx_ms_last',
      'orb_ms_last', 'levels', 'meeting_levels', 'viewport_w', 'viewport_h', 'dpr_x100', 'cores',
      'stage_last', 'uptime_s_last',
    ]);
  });

  it('closes each vocabulary to exactly the API\'s words', () => {
    const body = squash(tableBody());
    expect(body).toContain(`tile in (${list(R1_MEET_TILE_KINDS)})`);
    expect(body).toContain(`fallback in ( ${list(R1_MEET_TILE_FALLBACKS)})`);
    expect(body).toContain(`levels in (${list(R1_MEET_TILE_LEVEL_SOURCES)})`);
    expect(body).toContain(`meeting_levels in (${list(R1_MEET_TILE_LEVEL_SOURCES)})`);
    expect(body).toContain(`stage_last in (${list(R1_MEET_TILE_STAGES)})`);
    expect(body).toContain('quality_last between 0 and 4');
    expect(body).toContain('cores between 0 and 256');
    expect(body).toContain(`reports between 1 and ${R1_MEET_TILE_REPORTS_PER_BOOKING}`);
  });
});

describe('0158 the write', () => {
  it('upserts by booking: last values replaced, maxima kept, the first fallback kept, at most 40 reports', () => {
    const body = squash(functionBody());
    expect(body).toContain('on conflict (booking_id) do update');
    expect(body).toContain('reports = r.reports + 1');
    expect(body).toContain('fallback = coalesce(r.fallback, excluded.fallback)');
    for (const column of ['quality', 'frame_ms', 'interval_ms']) {
      expect(body, column).toContain(`${column}_max = greatest(r.${column}_max, excluded.${column}_max)`);
      expect(body, column).toContain(`${column}_last = excluded.${column}_last`);
    }
    expect(body).toContain(`where r.reports < ${R1_MEET_TILE_REPORTS_PER_BOOKING};`);
    expect(body).toContain('returns boolean');
  });

  it('runs with invoker rights and a pinned search_path, executable by service_role only', () => {
    const body = functionBody();
    expect(body).toContain('security invoker');
    expect(body).not.toContain('security definer');
    expect(body).toContain('set search_path = pg_catalog, screening_v2');
    expect(squash(CODE)).toContain(`revoke all on function screening_v2.${R1_MEET_TILE_REPORT_RPC}(`);
    expect(squash(CODE)).toMatch(/grant execute on function screening_v2\.record_r1_meet_tile_report\([^)]*\) to service_role;/);
    expect(CODE).not.toMatch(/grant [^;]* to (anon|authenticated|public)\b/i);
  });

  it('keeps the table behind RLS with no policy, service_role only', () => {
    expect(CODE).toContain('alter table screening_v2.r1_meet_tile_reports enable row level security;');
    expect(CODE).not.toMatch(/create policy/i);
    expect(CODE).toContain('revoke all on screening_v2.r1_meet_tile_reports from public, anon, authenticated, service_role;');
    expect(CODE).toContain('grant select, insert, update, delete on screening_v2.r1_meet_tile_reports to service_role;');
    expect(SQL).toContain('comment on table screening_v2.r1_meet_tile_reports is');
  });
});
