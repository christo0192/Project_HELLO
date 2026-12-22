/**
 * Static guarantees for migration 0159 (Meet: microphone and camera required). The behaviour itself
 * is asserted on real SQL in app/supabase/tests (r1_incomplete_attempts_assert.sql: the settlement;
 * r1_meet_public_bookings_assert.sql: the reason pairing and the day count). Here: each replaced
 * function is the earlier one VERBATIM except the marked additions, so no other rule can have
 * moved, and the TS lists the runtime reads agree with the SQL.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { R1_MEET_BOOKING_REASONS } from '../lib/r1/meet/bookings-read.js';
import { R1_MEET_MEDIA_OFF_OUTCOME } from '../lib/r1/meet/media.js';
import { R1_MEET_CAP_REASONS } from '../lib/r1/meet/runtime-store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const read = (name: string): string => readFileSync(path.join(MIGRATIONS, name), 'utf8').replace(/\r\n/g, '\n');
const SQL = read('0159_r1_meet_media_off.sql');
const SQL_0126 = read('0126_r1_score_incomplete_attempts.sql');
const SQL_0143 = read('0143_r1_meet_public_bookings.sql');

/** The whole `create or replace function <name>(` ... `$$;` statement. */
function fn(text: string, name: string): string {
  const start = text.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const end = text.indexOf('$$;', text.indexOf('$$', text.indexOf('as $$', start) + 5));
  return text.slice(start, end + 3);
}
const withoutComments = (text: string): string => text.replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim();

describe('migration 0159', () => {
  it('is the next migration and the only one that names media_off', () => {
    const files = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_/.test(f)).sort();
    expect(files).toContain('0159_r1_meet_media_off.sql');
    // 0234_r1_structured_phases.sql re-declares r1_settle_attempt as 0159's body plus one marked hunk
    // (the structured phases qualify and core), so it carries 0159's media_off lines verbatim.
    const restating = ['0159_r1_meet_media_off.sql', '0234_r1_structured_phases.sql'];
    for (const file of files.filter((f) => !restating.includes(f))) {
      expect(read(file), file).not.toContain('media_off');
    }
    expect(SQL).toContain("set local lock_timeout = '10s';");
  });

  it('r1_settle_attempt is 0126 verbatim except media_off accepted and counted as candidate_left', () => {
    const before = fn(SQL_0126, 'r1_settle_attempt');
    const after = fn(SQL, 'r1_settle_attempt');
    const expected = before
      .replace(
        "'residency_timeout', 'shutdown_forced', 'configuration_failed', 'context_failed'\n  ) then",
        "'residency_timeout', 'shutdown_forced', 'configuration_failed', 'context_failed',\n    'media_off'\n  ) then",
      )
      .replace(
        "p_outcome in ('candidate_left', 'residency_timeout')",
        "p_outcome in ('candidate_left', 'residency_timeout', 'media_off')",
      );
    expect(expected).not.toBe(before);
    expect(withoutComments(after)).toBe(withoutComments(expected));
    expect(R1_MEET_MEDIA_OFF_OUTCOME).toBe('media_off');
    expect(SQL).toContain('revoke all on function screening_v2.r1_settle_attempt(uuid, text, timestamptz)\n  from public, anon, authenticated;');
    expect(SQL).toContain('grant execute on function screening_v2.r1_settle_attempt(uuid, text, timestamptz)\n  to service_role;');
  });

  it('r1_meet_public_day_count is 0143 verbatim except media_off counted, and matches R1_MEET_CAP_REASONS', () => {
    const before = fn(SQL_0143, 'r1_meet_public_day_count');
    const after = fn(SQL, 'r1_meet_public_day_count');
    const expected = before.replace("'admission_refused', 'multiple_humans')));", "'admission_refused', 'multiple_humans', 'media_off')));");
    expect(expected).not.toBe(before);
    expect(withoutComments(after)).toBe(withoutComments(expected));
    const m = /b\.reason in \(([^)]*)\)\)\);/.exec(withoutComments(after));
    expect([...m![1]!.matchAll(/'([^']*)'/g)].map((x) => x[1])).toEqual([...R1_MEET_CAP_REASONS]);
    expect(SQL).toContain('revoke all on function screening_v2.r1_meet_public_day_count(date, uuid)\n  from public, anon, authenticated, service_role;');
  });

  it('the reason CHECK is R1_MEET_BOOKING_REASONS, and media_off pairs with failed only', () => {
    const code = withoutComments(SQL);
    const reasons = /add constraint chk_r1_meet_bookings_reason check \(reason in \(([^)]*)\)\)/.exec(code);
    expect([...reasons![1]!.matchAll(/'([^']*)'/g)].map((x) => x[1])).toEqual([...R1_MEET_BOOKING_REASONS]);
    const pairing = /add constraint chk_r1_meet_bookings_status_reason check \((.*?)\) not valid;/.exec(code)![1]!;
    const families = [...pairing.matchAll(/status in \(([^)]*)\) and reason in \(([^)]*)\)/g)];
    const holding = families.filter((f) => f[2]!.includes("'media_off'")).map((f) => f[1]);
    expect(holding).toEqual(["'failed'"]);
    // Every constraint swap validates after adding it NOT VALID, as 0143 does.
    expect(code).toContain('validate constraint chk_r1_meet_bookings_reason;');
    expect(code).toContain('validate constraint chk_r1_meet_bookings_status_reason;');
  });
});
