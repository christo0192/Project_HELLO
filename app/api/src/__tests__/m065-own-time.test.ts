/**
 * 0265 and 0266 (a caller's own time is booked although our wait between two calls still runs): the static half, with
 * the rules of m065-inbound-migration.test.ts. The behaviour is proved in app/supabase/tests/m065_own_time_assert.sql,
 * and from the bot's two requests to the booked call in m065-own-time-e2e.test.ts.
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
const CONFIRM = 'confirm_candidate_voice_callback';
const MIGRATION_CONFIRM = read(path.join(migrationsDir, '0266_phone_inbound_own_time_confirm.sql'));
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
    expect(driftTokens()(CONFIRM)).toContain('M065 inbound own time');
    expect(read(path.resolve(supabaseDir, '../../scripts/test-m065-inbound.sh'))).toContain('m065_own_time_assert.sql');
    expect(read(path.join(supabaseDir, 'tests', 'm065_own_time_assert.sql')).trimEnd()).toMatch(/rollback;$/);
  });
});

describe('0266: the same where the time is confirmed on the call itself', () => {
  const body = declarations(MIGRATION_CONFIRM, CONFIRM)[0]!;

  it('is the 0257 body byte for byte plus two marked blocks, and declares nothing else', () => {
    expect(MIGRATION_CONFIRM.match(/create or replace function/g)).toHaveLength(1);
    expect(body.match(OWN)).toHaveLength(2);
    expect(body.replace(OWN, '')).toBe(declarations(read(path.join(migrationsDir, '0257_phone_inbound_requests.sql')), CONFIRM)[0]!);
    expect(markerProblem(FILES, CONFIRM, M065_REQUEST_HUNKS)).toBeNull();
  });

  it('acts on an inbound call only, never after "wrong person", and writes the wait after every refusal', () => {
    const [skip, wait] = body.match(OWN)!;
    expect(code(skip!)).toMatch(/if v_attempt\.kind = 'inbound' and v_attempt\.inbound_note is distinct from 'wrong_person' then\s+v_eng\.next_eligible_at := null;\s+end if;/);
    expect(code(wait!)).toMatch(/if v_attempt\.kind = 'inbound' then\s+update/);
    expect(body.indexOf(wait!)).toBeGreaterThan(body.indexOf('insert into screening_v2.phone_appointments'));
    // After it only the answer `ok`; the handler of a duplicate undoes everything the body wrote.
    const after = body.slice(body.indexOf(wait!), body.indexOf('\nexception when unique_violation then\n'));
    expect(after.match(/\breturn\b[^;]*/g)).toEqual([expect.stringContaining("'status', 'ok'")]);
  });

  it('touches no table, waits five seconds at most, and every write names its rows', () => {
    const sql = code(MIGRATION_CONFIRM);
    expect(sql.trimStart().startsWith("set local lock_timeout = '5s';")).toBe(true);
    expect(sql).not.toMatch(/\b(drop|alter|truncate|delete)\b/i);
    const writes = body.match(OWN)!.flatMap((b) => code(b).match(/\bupdate screening_v2\.[^;]*;/g) ?? []);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/\bwhere id = v_eng\.id and next_eligible_at > p_starts_at;/);
    expect(sql).toMatch(/revoke all on function screening_v2\.confirm_candidate_voice_callback\([^)]*\) from public, anon, authenticated;/);
    expect(sql).toMatch(/grant execute on function screening_v2\.confirm_candidate_voice_callback\([^)]*\) to service_role;/);
    expect(sql.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('is walked end to end in CI, where a skip fails', () => {
    const ci = read(path.resolve(supabaseDir, '../../.github/workflows/supabase-ci.yml'));
    const job = ci.slice(ci.indexOf('\n  phone-own-time-test:\n'));
    expect(job).toContain('PHONE_E2E_PGLITE: ${{ runner.temp }}/pglite');
    expect(job).toContain('src/__tests__/m065-own-time-e2e.test.ts');
    expect(job).toContain('numPendingTests');
  });
});
