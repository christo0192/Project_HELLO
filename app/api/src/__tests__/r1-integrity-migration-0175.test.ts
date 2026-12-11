/**
 * Migration 0175 (M044 S03, dark): what each Recall bot streams to the integrity watcher, and its
 * pre-wake. Text-level pins of its posture; the behaviour (the CHECKs, the one writer, ok is final, the
 * update rule, the cascade, the privileges) is proven on real Postgres by
 * app/supabase/tests/r1_integrity_watch_assert.sql, run by scripts/test-r1-meet.sh inside
 * scripts/supabase-test.sh (the Supabase CI job).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const read = (rel: string): string => readFileSync(path.join(repo, rel), 'utf8').replace(/\r\n/g, '\n');
const MIGRATIONS = 'app/supabase/migrations';
const FILE = '0175_r1_integrity_watch_bots.sql';
const raw = read(`${MIGRATIONS}/${FILE}`);
const code = raw.replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim().toLowerCase();

describe('0175: the file', () => {
  it('is the one 0175, after 0173', () => {
    const files = readdirSync(path.join(repo, MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort();
    expect(files.filter((name) => name.startsWith('0175_'))).toEqual([FILE]);
    expect(files.indexOf(FILE)).toBeGreaterThan(files.indexOf('0173_r1_integrity_data.sql'));
    expect(raw.startsWith('-- 0175 (M044 S03')).toBe(true);
    expect(raw).not.toContain('\r');
  });

  it('sets a lock timeout first and reloads the schema cache last', () => {
    expect(code.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(code.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('is additive: one new table, one RPC, one trigger function; nothing existing is altered, dropped or written', () => {
    expect(code).not.toMatch(/drop (table|column|function|index|constraint)/);
    expect([...code.matchAll(/create table if not exists screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1])).toEqual(['r1_integrity_bots']);
    expect([...code.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]))
      .toEqual(['r1_integrity_prewake_mark', 'r1_integrity_bot_update_rule']);
    expect(code).not.toMatch(/alter table screening_v2\.(?!r1_integrity_bots )/);
    expect(code).not.toMatch(/\b(insert into|delete from) screening_v2\./);
    expect(code).not.toMatch(/\bupdate screening_v2\.(?!r1_integrity_bots )/);
    expect(code).not.toMatch(/on screening_v2\.(?!r1_integrity_bots\b)[a-z0-9_]+ for each row/);
  });

  it('touches no scoring, verdict, status, booking state-machine or phone object (design 10)', () => {
    for (const word of ['assessments', 'candidates', 'interview_rounds ', 'r1_apply_status_effect', 'r1_attach_assessment',
      'transcript_turns', 'recommendation', 'r1_meet_set_bot', 'r1_meet_transition_booking', 'phone_', 'call_sessions']) {
      expect(code, word).not.toContain(word);
    }
  });

  it('keeps the posture: RLS on, everything revoked first, service_role reads and inserts four columns, the mark is service_role only', () => {
    expect(code).toContain('alter table screening_v2.r1_integrity_bots enable row level security;');
    expect(code).toContain('revoke all on screening_v2.r1_integrity_bots from public, anon, authenticated, service_role;');
    expect(code).toContain('grant select on screening_v2.r1_integrity_bots to service_role;');
    expect(code).toContain('grant insert (recall_bot_id, booking_id, watch_stream, watch_video) on screening_v2.r1_integrity_bots to service_role;');
    expect(code).not.toMatch(/grant (update|delete|truncate|all)/);
    expect(code).toContain('grant execute on function screening_v2.r1_integrity_prewake_mark(uuid, text, text, integer, integer, timestamptz) to service_role;');
    expect(code.match(/security definer set search_path = pg_catalog, screening_v2/g)).toHaveLength(2);
  });
});

describe('0175: the real-SQL proof stays wired', () => {
  const suite = read('app/supabase/tests/r1_integrity_watch_assert.sql');

  it('the suite runs in scripts/test-r1-meet.sh (inside scripts/supabase-test.sh) and rolls back', () => {
    expect(read('scripts/test-r1-meet.sh')).toContain('< "$TESTS/r1_integrity_watch_assert.sql"');
    expect(read('scripts/supabase-test.sh')).toContain('bash scripts/test-r1-meet.sh');
    expect(suite.trimEnd().endsWith('rollback;')).toBe(true);
  });

  it('proves each section', () => {
    for (const label of [
      'W1 service_role inserts exactly the four columns',
      'W2 live video needs a stream',
      'W3 ok is final: a later failure is kept out',
      'W3 a bot that does not stream has no pre-wake',
      'W4 a direct pre-wake update (even as the owner)',
      'W5 a booking going removes its bots',
      'W6 the API never inserts a pre-wake',
    ]) {
      expect(suite, label).toContain(label);
    }
  });
});
