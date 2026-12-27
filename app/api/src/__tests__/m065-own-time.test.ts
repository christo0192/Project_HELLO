/**
 * 0265 (a caller's own time is booked although our wait between two calls still runs): the static half, with the
 * rules of m065-inbound-migration.test.ts. The behaviour is proved in app/supabase/tests/m065_own_time_assert.sql.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { M065_REQUEST_HUNKS } from './support/m065-inbound-hunks.js';
import { blocksOf, declarations, driftTokens, FILES, markerProblem, migrationsDir, read, supabaseDir } from './support/m065-migration.js';

const FILE = '0265_phone_inbound_own_time.sql';
const FN = 'schedule_phone_appointment';
const MIGRATION = read(path.join(migrationsDir, FILE));
const BODY = declarations(MIGRATION, FN)[0]!;
const BEFORE = declarations(read(path.join(migrationsDir, '0257_phone_inbound_requests.sql')), FN)[0]!;
const OWN = /^[ ]*-- ▼ M065 inbound own time[^\n]*\n[\s\S]*?^[ ]*-- ▲ M065 inbound own time[^\n]*\n/gm;
const code = (sql: string): string => sql.replace(/--[^\n]*/g, '');

describe('0265: a caller’s own time', () => {
  it('is the 0257 body byte for byte plus four marked blocks, and declares nothing else', () => {
    expect(MIGRATION.match(/create or replace function/g)).toHaveLength(1);
    expect(BODY.match(OWN)).toHaveLength(4);
    expect(BODY.replace(OWN, '')).toBe(BEFORE);
    expect(markerProblem(FILES, FN, M065_REQUEST_HUNKS)).toBeNull();
  });

  it('skips the wait only for a booking said on an answered inbound call, and writes it after every refusal', () => {
    const blocks = BODY.match(OWN)!;
    expect(blocks[1]).toContain("p_source = 'candidate_voice'");
    expect(blocks[1]).toContain("a.kind = 'inbound' and a.answered_at is not null and a.inbound_note is distinct from 'wrong_person'");
    expect(blocks[1]).toContain('screening_v2.phone_suppressions');
    expect(BODY.indexOf(blocks[3]!)).toBeGreaterThan(BODY.indexOf('insert into screening_v2.phone_appointments'));
    const after = BODY.slice(BODY.indexOf(blocks[3]!));
    expect(after.match(/\breturn\b/g)).toHaveLength(1);
    expect(after).toContain("then 'ok' else 'ok_prereqs_pending' end");
  });

  it('touches no table, waits five seconds at most, and every write names its rows', () => {
    const sql = code(MIGRATION);
    expect(sql.trimStart().startsWith("set local lock_timeout = '5s';")).toBe(true);
    expect(sql).not.toMatch(/\b(drop|alter|truncate)\b/i);
    // The production API connections refuse an UPDATE without WHERE, also inside a function.
    const writes = blocksOf(MIGRATION).flatMap((b) => code(b).match(/\bupdate screening_v2\.[^;]*;/g) ?? []);
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect(w).toMatch(/\bwhere id = v_eng\.id\b/);
    expect(sql).toMatch(/revoke all on function screening_v2\.schedule_phone_appointment\([^)]*\)\s+from public, anon, authenticated;/);
    expect(sql).toMatch(/grant execute on function screening_v2\.schedule_phone_appointment\([^)]*\)\s+to service_role;/);
    expect(sql.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('is checked on production and its assertions run in CI', () => {
    expect(driftTokens()(FN)).toContain('M065 inbound own time');
    expect(read(path.resolve(supabaseDir, '../../scripts/test-m065-inbound.sh'))).toContain('m065_own_time_assert.sql');
    expect(read(path.join(supabaseDir, 'tests', 'm065_own_time_assert.sql')).trimEnd()).toMatch(/rollback;$/);
  });
});
