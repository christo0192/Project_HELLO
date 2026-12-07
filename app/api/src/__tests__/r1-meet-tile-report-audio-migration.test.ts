/**
 * 0161: the audio section of the Meet tile health report (owner 2026-12-07: "Audio numbers: may I
 * add measurements of broken or late audio to the health report? yes do this"). Read from the
 * migration text; the behaviour is proven on real Postgres by section G3 of
 * app/supabase/tests/r1_meet_public_rehearsal_assert.sql. These pin the contract:
 *
 *   1. one number (0160 is the governor section's), short lock timeout, nothing destructive, 0158's
 *      and 0160's writes untouched (an API from before 0161 keeps calling v2 during the rollout);
 *   2. fifteen nullable audio_* columns, each bounded exactly as the API schema is, and one table
 *      CHECK that the section is whole and consistent;
 *   3. record_r1_meet_tile_report_v3(p_booking_id, p_now, p_report jsonb): the report as one JSON
 *      object, recorded through 0160's v2 with every key the API sends, then the audio section
 *      (replaced when sent, kept when not; nothing past the cap);
 *   4. invoker rights, pinned search_path, service_role only.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../lib/supabase.js', () => ({ supabase: { from: vi.fn(), rpc: vi.fn() }, RESUME_BUCKET: 'resumes_v2' }));

import {
  R1_MEET_TILE_AUDIO_BOUNDS,
  R1_MEET_TILE_REPORT_RPC,
  r1MeetTileAudioSchema,
  r1MeetTileGovernorSchema,
  r1MeetTileReportSchema,
} from '../lib/r1/meet/tile-report.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.resolve(here, '../../../supabase/migrations');
const FILE = '0161_r1_meet_tile_report_audio.sql';
const read = (file: string) => readFileSync(path.join(migrations, file), 'utf8').replace(/\r\n/g, '\n');
const SQL = read(FILE);
const CODE = SQL.replace(/^\s*--.*$/gm, '');
const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

function functionBody(code: string, name: string): string {
  const start = code.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  return code.slice(start, code.indexOf('\n$$;', start));
}

/** The section's keys (the API schema's), and the column each is stored in. */
const AUDIO_KEYS = Object.keys(r1MeetTileAudioSchema.shape);
const AUDIO_COLUMNS = AUDIO_KEYS.map((key) => `audio_${key}`);

describe('0161 shape', () => {
  it('is the only 0161 migration, after 0160, with a short lock timeout first', () => {
    const files = readdirSync(migrations).filter((f) => /^\d{4}_/.test(f)).sort();
    expect(files.filter((f) => f.startsWith('0161_'))).toEqual([FILE]);
    expect(files[files.indexOf(FILE) - 1]).toBe('0160_r1_meet_tile_report_governor.sql');
    const lock = CODE.indexOf("set local lock_timeout = '10s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(CODE.indexOf('alter table'));
  });

  it('is additive: it drops, deletes and replaces nothing that exists; 0158 and 0160 writes untouched', () => {
    expect(CODE).not.toMatch(/\bdrop (table|column|schema|function|view|index|trigger|constraint)\b/i);
    expect(CODE).not.toMatch(/\b(delete from|truncate|alter column)\b/i);
    expect([...CODE.matchAll(/alter table (\S+)/g)].map((m) => m[1])).toEqual([
      'screening_v2.r1_meet_tile_reports',
      'screening_v2.r1_meet_tile_reports',
    ]);
    expect(CODE).not.toMatch(/create table/i);
    expect([...CODE.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1])).toEqual([R1_MEET_TILE_REPORT_RPC]);
    expect(R1_MEET_TILE_REPORT_RPC).toBe('record_r1_meet_tile_report_v3');
    expect(CODE).not.toMatch(/function screening_v2\.record_r1_meet_tile_report\(/);
    expect(CODE).not.toMatch(/function screening_v2\.record_r1_meet_tile_report_v2\(/);
    // The one data write is the audio section of the one booking just recorded.
    expect([...CODE.matchAll(/\bupdate screening_v2\.(\w+)/g)].map((m) => m[1])).toEqual(['r1_meet_tile_reports']);
  });
});

describe('0161 the columns', () => {
  it('adds exactly the fifteen audio_* columns, in the API order, nullable, each bounded', () => {
    const added = [...CODE.matchAll(/add column if not exists (\w+) (smallint|integer|text) (.*),?$/gm)];
    expect(added.map((m) => m[1])).toEqual(AUDIO_COLUMNS);
    for (const [, name, type, rest] of added) {
      expect(type, name).not.toBe('text');
      expect(rest, name).not.toMatch(/not null|default/);
      expect(rest, name).toMatch(new RegExp(`${name} is null or ${name} between \\d+ and \\d+`));
    }
  });

  it('bounds each column exactly as the API schema does (and smallint only where 10000 is the top)', () => {
    const bounds = (name: string) => {
      const match = CODE.match(new RegExp(`${name} between (\\d+) and (\\d+)`));
      return match ? [Number(match[1]), Number(match[2])] : null;
    };
    const b = R1_MEET_TILE_AUDIO_BOUNDS;
    const expected: Record<string, [number, number]> = {
      audio_samples: [0, b.samples],
      audio_packets_received: [0, b.packets],
      audio_packets_lost: [0, b.packets],
      audio_loss_x100: [0, b.x100],
      audio_jitter_ms: [0, b.ms],
      audio_jitter_ms_max: [0, b.ms],
      audio_conceal_x100: [0, b.x100],
      audio_conceal_events: [0, b.events],
      audio_worst_x100: [0, b.x100],
      audio_worst_at_live_s: [0, b.seconds],
      audio_jb_ms: [0, b.ms],
      audio_playout_synth_x100: [0, b.x100],
      audio_playout_synth_events: [0, b.events],
      audio_long_tasks: [0, b.events],
      audio_long_task_ms: [0, b.longTaskMs],
    };
    expect(Object.keys(expected)).toEqual(AUDIO_COLUMNS);
    for (const [name, range] of Object.entries(expected)) {
      expect(bounds(name), name).toEqual(range);
      const type = CODE.match(new RegExp(`add column if not exists ${name} (\\w+)`))![1];
      expect(type, name).toBe(range[1] <= 10_000 ? 'smallint' : 'integer');
    }
    // The schema agrees at the edges.
    const top = Object.fromEntries(AUDIO_KEYS.map((key) => [key, expected[`audio_${key}`]![1]]));
    expect(r1MeetTileAudioSchema.safeParse(top).success).toBe(true);
    for (const key of AUDIO_KEYS) {
      expect(r1MeetTileAudioSchema.safeParse({ ...top, [key]: expected[`audio_${key}`]![1] + 1 }).success, key).toBe(false);
      expect(r1MeetTileAudioSchema.safeParse({ ...top, [key]: -1 }).success, key).toBe(false);
    }
  });

  it('one table CHECK, added only when missing: the section is all null, or whole with its pairs whole', () => {
    const check = squash(CODE.slice(CODE.indexOf('do $$'), CODE.indexOf('end;\n$$;', CODE.indexOf('do $$'))));
    expect(check).toContain("conname = 'chk_r1_meet_tile_reports_audio'");
    expect(check).toContain('add constraint chk_r1_meet_tile_reports_audio check (');
    for (const column of AUDIO_COLUMNS) expect(check, column).toContain(`${column} is null`);
    for (const column of AUDIO_COLUMNS.slice(0, 8)) expect(check, column).toContain(`${column} is not null`);
    expect(check).toContain('(audio_worst_x100 is null) = (audio_worst_at_live_s is null)');
    expect(check).toContain('(audio_playout_synth_x100 is null) = (audio_playout_synth_events is null)');
    expect(check).toContain('(audio_long_tasks is null) = (audio_long_task_ms is null)');
  });
});

describe('0161 the write', () => {
  const v3 = () => squash(functionBody(CODE, R1_MEET_TILE_REPORT_RPC));

  it('takes the booking, the time and the report as one JSON object', () => {
    expect(v3()).toContain(
      'create or replace function screening_v2.record_r1_meet_tile_report_v3( p_booking_id uuid, p_now timestamptz, p_report jsonb ) returns boolean',
    );
    expect(v3()).toContain("if p_report is null or jsonb_typeof(p_report) <> 'object' then raise exception");
    expect(v3()).toContain("using errcode = '22023'");
  });

  it('records through 0160 v2 with every key the API sends, in v2 argument order', () => {
    const body = v3();
    const from = body.indexOf('screening_v2.record_r1_meet_tile_report_v2(');
    const call = body.slice(from, body.indexOf(') then', from));
    const args = call.slice(call.indexOf('(') + 1).split(', ').map((arg) => arg.trim());
    const base = Object.keys(r1MeetTileReportSchema.shape).filter((key) => !['ticket', 'seq', 'governor', 'audio'].includes(key));
    const integer = (key: string, from: string) => `(${from} ->> '${key}')::integer`;
    const text = (key: string, from: string) => `${from} ->> '${key}'`;
    const TEXT = new Set(['tile', 'fallback', 'levels', 'meeting_levels', 'stage', 'last_drop']);
    expect(args).toEqual([
      'p_booking_id',
      'p_now',
      ...base.map((key) => (TEXT.has(key) ? text(key, 'p_report') : integer(key, 'p_report'))),
      ...Object.keys(r1MeetTileGovernorSchema.shape).map((key) => (TEXT.has(key) ? text(key, 'v_gov') : integer(key, 'v_gov'))),
    ]);
    expect(args).toHaveLength(33);
    // Past the cap (or an unknown booking) the audio section is not written either.
    expect(body).toContain('then return false; end if;');
    expect(body.indexOf('return false;')).toBeLessThan(body.indexOf('update screening_v2.r1_meet_tile_reports'));
  });

  it('stores the audio section whole when the report carries it, and leaves the stored one when not', () => {
    const body = v3();
    expect(body).toContain("v_audio := p_report -> 'audio';");
    expect(body).toContain('if v_audio is not null then update screening_v2.r1_meet_tile_reports r set');
    for (const key of AUDIO_KEYS) expect(body, key).toContain(`audio_${key} = (v_audio ->> '${key}')::integer`);
    expect(body).toContain('where r.booking_id = p_booking_id; end if; return true;');
    expect(body).toContain("(v_audio is not null and jsonb_typeof(v_audio) <> 'object')");
    expect(body).toContain("(v_gov is not null and jsonb_typeof(v_gov) <> 'object')");
  });

  it('runs with invoker rights and a pinned search_path, executable by service_role only', () => {
    const body = functionBody(CODE, R1_MEET_TILE_REPORT_RPC);
    expect(body).toContain('security invoker');
    expect(body).not.toContain('security definer');
    expect(body).toContain('set search_path = pg_catalog, screening_v2');
    const all = squash(CODE);
    expect(all).toContain(
      'revoke all on function screening_v2.record_r1_meet_tile_report_v3(uuid, timestamptz, jsonb) from public, anon, authenticated;',
    );
    expect(all).toContain('grant execute on function screening_v2.record_r1_meet_tile_report_v3(uuid, timestamptz, jsonb) to service_role;');
    expect(CODE).not.toMatch(/grant [^;]* to (anon|authenticated|public)\b/i);
    expect(SQL).toContain("notify pgrst, 'reload schema';");
  });
});
