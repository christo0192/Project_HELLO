/**
 * Migration 0255: a put-back gives the booked slot back. Structural pins against the migration TEXT;
 * behaviour runs on real Postgres (app/supabase/tests/phone_put_back_slot_assert.sql).
 *
 * 0255 re-declares ONE live function, abandon_phone_attempt_infra, from its only earlier declaration,
 * 0083, byte for byte plus one marked hunk. Stripping the hunk must give the 0083 declaration back.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoFile = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../${rel}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FILE = '0255_phone_put_back_slot.sql';
const SQL = repoFile(`app/supabase/migrations/${FILE}`);
const M0083 = repoFile('app/supabase/migrations/0083_voice_worker_terminal_release.sql');
const stripComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');

function declaration(sql: string): string {
  const start = sql.indexOf('create or replace function screening_v2.abandon_phone_attempt_infra(');
  expect(start).toBeGreaterThan(-1);
  return sql.slice(start, sql.indexOf('\n$$;\n', start) + '\n$$;\n'.length);
}

const HUNK = /  -- ▼ 0255 put back slot\n[\s\S]*?  -- ▲ 0255 put back slot\n/g;
const decl = declaration(SQL);
const hunk = decl.match(HUNK)?.[0] ?? '';

describe('0255: frame', () => {
  it('is the only migration numbered 0255, and 0083 is the only earlier declaration', () => {
    const files = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    expect(files.filter((f) => f.startsWith('0255_'))).toEqual([FILE]);
    const declares = files.filter((f) => f <= FILE
      && /create\s+or\s+replace\s+function\s+screening_v2\.abandon_phone_attempt_infra\s*\(/i
        .test(repoFile(`app/supabase/migrations/${f}`)));
    expect(declares).toEqual(['0083_voice_worker_terminal_release.sql', FILE]);
  });

  it('lock timeout first, schema reload last, one function and nothing else', () => {
    const lines = stripComments(SQL).split('\n').map((l) => l.trim()).filter((l) => l !== '');
    expect(lines[0]).toBe("set local lock_timeout = '10s';");
    expect(lines.at(-1)).toBe("notify pgrst, 'reload schema';");
    expect([...SQL.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]))
      .toEqual(['abandon_phone_attempt_infra']);
    const outside = stripComments(SQL.replace(decl, ''));
    expect(outside).not.toMatch(/\b(create|alter|drop|insert|update|delete|truncate)\b/i);
  });

  it('grants: service_role only, for the one signature', () => {
    const rights = [...stripComments(SQL).matchAll(/^(revoke|grant) [^;]*;/gm)].map((m) => m[0].replace(/\s+/g, ' '));
    const sig = 'screening_v2.abandon_phone_attempt_infra(uuid, integer, timestamptz)';
    expect(rights).toEqual([
      `revoke all on function ${sig} from public, anon, authenticated;`,
      `grant execute on function ${sig} to service_role;`,
    ]);
  });
});

describe('0255: the body is 0083 plus one marked hunk', () => {
  it('stripping the hunk gives the 0083 declaration back byte for byte', () => {
    expect(decl.match(HUNK)).toHaveLength(1);
    expect(decl.replace(HUNK, '')).toBe(declaration(M0083));
    expect(decl).not.toBe(declaration(M0083));
  });

  it('runs after the engagement is restored and before the audit row, only for a booked call that was restored', () => {
    const at = decl.indexOf(hunk);
    expect(decl.lastIndexOf('get diagnostics v_restored = row_count;', at)).toBeGreaterThan(0);
    expect(decl.indexOf('insert into screening_v2.audit_events', at)).toBeGreaterThan(at);
    expect(stripComments(hunk).replace(/\s+/g, ' ')).toContain(
      "if v_restored > 0 and v_att.kind = 'scheduled' and v_att.prior_engagement_state = 'scheduled' then");
  });

  it('writes one table, reads no clock of its own, and never fails the put-back', () => {
    const code = stripComments(hunk);
    expect([...code.matchAll(/\b(?:update|insert into|delete from)\s+(?:screening_v2\.)?(\w+)/g)].map((m) => m[1]))
      .toEqual(['phone_appointments']);
    expect(code).not.toMatch(/starts_at|ends_at|ist_date/); // or the window trigger would judge it again (0092)
    expect(hunk).not.toMatch(/\bnow\(|clock_timestamp|current_timestamp|when\s+others/i);
    expect(code).toContain('when unique_violation or check_violation or raise_exception then');
  });

  it('the drift check is the last of the list so far and its token is new in this body', () => {
    const drift = repoFile('scripts/verify-prod-function-drift.sh');
    expect(drift).toContain('  "screening_v2.phone_callback_press(uuid,timestamptz)|PCB01"\n'
      + '  "screening_v2.abandon_phone_attempt_infra(uuid,integer,timestamptz)|phone_slot_not_put_back"\n)\n');
    expect(hunk).toContain('phone_slot_not_put_back');
    expect(declaration(M0083)).not.toContain('phone_slot_not_put_back');
  });

  it('CI runs the real-SQL assertions', () => {
    expect(repoFile('scripts/supabase-test.sh')).toContain('< app/supabase/tests/phone_put_back_slot_assert.sql');
  });
});
