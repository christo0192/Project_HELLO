/**
 * 0263: the lease of an Ashby progress row has its own column. The four functions are those of 0139 and 0141
 * plus the marked changes and nothing else: undoing the changes gives the old text back, letter for letter.
 * What they do is tested on a real database in app/supabase/tests/policy_tests.sql, section 0263.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) =>
  readFileSync(new URL(`../../../supabase/migrations/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const SQL = read('0263_progress_lease_duplicate_indexes.sql');
const WORKER = read('0139_ashby_progress_worker.sql');
const NUDGE = read('0141_ashby_progress_nudge.sql');

function declared(sql: string, name: string): string {
  const from = sql.indexOf(`create or replace function screening_v2.${name}(`);
  expect(from, name).toBeGreaterThan(-1);
  return sql.slice(from, sql.indexOf('\n$$;', from) + 4);
}

/** [the new text, the text it replaced], each found exactly once. */
const CHANGES: Array<[string, string, Array<[string, string]>]> = [
  ['claim_ashby_progress_due', WORKER, [
    ['     where p.next_check_at <= v_now\n       and (p.leased_until is null or p.leased_until <= v_now)\n', '     where p.next_check_at <= v_now\n'],
    ['       set leased_until = v_now + make_interval(secs => v_lease),\n           attempts     = least(', '       set next_check_at = v_now + make_interval(secs => v_lease),\n           attempts      = least('],
    ['returning p.id, p.application_link_id, p.leased_until, p.attempts', 'returning p.id, p.application_link_id, p.next_check_at, p.attempts'],
    ["'lease_until',              c.leased_until,", "'lease_until',              c.next_check_at,"],
  ]],
  ['record_ashby_application_progress', WORKER, [
    ['  if v_row.leased_until is distinct from p_lease_until then\n', '  if v_row.next_check_at is distinct from p_lease_until then\n'],
    ['        leased_until  = null,\n', ''],
    ['        leased_until     = null,\n', ''],
    ['      leased_until             = null,\n', ''],
  ]],
  ['start_ashby_progress_backfill', WORKER, [
    ['/ 1000.0),\n         leased_until  = null\n', '/ 1000.0)\n'],
  ]],
  ['nudge_ashby_application_progress', NUDGE, [
    [' A row that is being read loses its lease,\n  -- so the read in flight, which may predate the move, is refused and the next pass reads it again.\n', '\n'],
    ['     set next_check_at = least(p.next_check_at, excluded.next_check_at),\n         leased_until  = null\n   where p.next_check_at > excluded.next_check_at\n      or p.leased_until is not null;', '     set next_check_at = excluded.next_check_at\n   where p.next_check_at > excluded.next_check_at;'],
  ]],
];

describe('0263: the lease column of ashby_application_progress', () => {
  it.each(CHANGES)('%s is the earlier function plus the marked changes only', (name, earlier, changes) => {
    let body = declared(SQL, name);
    for (const [now, before] of changes) {
      expect(body.split(now).length - 1, now).toBe(1);
      body = body.replace(now, () => before);
    }
    expect(body).toBe(declared(earlier, name));
  });

  it('declares those four functions, one column, no trigger, no index and no grant', () => {
    expect([...SQL.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1])).toEqual(CHANGES.map(([name]) => name));
    const code = SQL.replace(/--.*$/gm, '');
    expect(code).not.toMatch(/create\s+(?:unique\s+)?index|create\s+(?:constraint\s+)?trigger|\bgrant\b|\brevoke\b|security\s+invoker/i);
    expect(code.match(/add column/g)).toHaveLength(1);
    expect(code).toContain("set local lock_timeout = '10s';");
  });

  it('drops only plain indexes whose columns a unique constraint already has', () => {
    const dropped = [...SQL.matchAll(/drop index if exists screening_v2\.(\w+);/g)].map((m) => m[1]);
    expect(dropped).toEqual([
      'idx_v2_turns_session', 'idx_v2_grants_digest', 'idx_v2_invites_digest', 'idx_v2_appeal_grants_digest', 'idx_v2_retention_category',
    ]);
  });
});
