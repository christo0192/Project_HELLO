/**
 * 0240 (M056, interviewers read company-wide): the two owner limits that live in the database.
 *   - candidate_bucket_rule_eval is 0228's declaration, line for line, with ONE line changed: the list query's
 *     'owner_id' is null for every role (review M10);
 *   - the call_sessions read policy loses the interviewer's owner test and nothing else: the admin / viewer half is
 *     0007's text, and the statement cannot change the policy's name, command or roles;
 *   - nothing else is in the file, the policy is its last statement, and the wait for its lock is short.
 * What the rules give each role is proven in SQL as the real database roles (interviewer_company_wide_assert.sql).
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '../../../..');
const MIGRATIONS = path.join(REPO, 'app/supabase/migrations');
const text = (file: string): string => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
// Found by its name, so a renumber at merge changes no line here.
const named = files.filter((f) => /^\d{4}_interviewer_company_wide\.sql$/.test(f));
const FILE = named[0] ?? '';
const SQL = text(path.join(MIGRATIONS, FILE));
const M0228 = text(path.join(MIGRATIONS, '0228_candidate_buckets_auto.sql'));
const M0007 = text(path.join(MIGRATIONS, '0007_invites_audit_rbac.sql'));

const EVAL = 'create or replace function screening_v2.candidate_bucket_rule_eval(';
function declaration(sql: string): string {
  const start = sql.indexOf(EVAL);
  if (start < 0) throw new Error('no declaration of candidate_bucket_rule_eval');
  return sql.slice(start, sql.indexOf('\n$$;\n', start) + 5);
}
/** The file without comment lines, blank lines and the function's declaration. */
const rest = SQL.replace(declaration(SQL), '').split('\n').filter((l) => l.trim() !== '' && !l.startsWith('--')).join('\n');

describe('0240: the automatic bucket\'s rule reader', () => {
  it('is 0228\'s declaration with only the owner line changed', () => {
    const before = declaration(M0228).split('\n');
    const after = declaration(SQL).split('\n');
    expect(after).toHaveLength(before.length);
    const changed = before.flatMap((line, i) => (line === after[i] ? [] : [[line, after[i]]]));
    expect(changed).toEqual([[
      "    'owner_id', case when v_role = 'interviewer' then p_owner end,",
      "    'owner_id', null::uuid,",
    ]]);
  });

  it('is lifted from the newest declaration, and no later migration declares it again', () => {
    expect(named).toHaveLength(1);
    const declaring = files.filter((f) => text(path.join(MIGRATIONS, f)).includes(EVAL));
    expect(declaring).toEqual(['0228_candidate_buckets_auto.sql', FILE]);
  });
});

describe('0240: the call_sessions read policy', () => {
  it('drops the interviewer\'s owner test and keeps 0007\'s admin / viewer half', () => {
    const half = '(select screening_v2._is_admin_or_viewer())';
    const old = M0007.slice(M0007.indexOf('create policy "scoped recruiter read call_sessions"'));
    expect(old.slice(0, old.indexOf(';'))).toContain(
      `  using (\n    ${half}\n    or ((select screening_v2._is_interviewer()) and owner_id = (select auth.uid()))\n  )`);
    expect(rest).toContain(
      'alter policy "scoped recruiter read call_sessions"\n  on screening_v2.call_sessions\n  using (\n'
      + `    ${half}\n    or (select screening_v2._is_interviewer())\n  );`);
  });

  it('no later migration touches that policy', () => {
    for (const f of files.slice(files.indexOf(FILE) + 1)) {
      expect(text(path.join(MIGRATIONS, f)), f).not.toMatch(/policy[^;]*scoped recruiter read call_sessions/i);
    }
  });
});

describe('0240: shape', () => {
  it('holds a short lock timeout first, the function, and the policy last: nothing else', () => {
    const statements = rest.split(';').map((s) => s.trim()).filter(Boolean);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toBe("set local lock_timeout = '3s'");
    expect(statements[1]).toMatch(/^alter policy /);
    expect(SQL.indexOf('alter policy "')).toBeGreaterThan(SQL.indexOf(declaration(SQL)));
    expect(SQL.trimEnd().endsWith(');')).toBe(true);
  });

  it('is wired: the assert file runs in supabase-check and the prod drift check pins the new line', () => {
    expect(text(path.join(REPO, 'scripts/supabase-test.sh'))).toContain('bash scripts/test-interviewer-company-wide.sh');
    expect(text(path.join(REPO, 'scripts/test-interviewer-company-wide.sh'))).toContain('interviewer_company_wide_assert.sql');
    const token = /"screening_v2\.candidate_bucket_rule_eval\(uuid,jsonb,date\)\|([^"]+)"/
      .exec(text(path.join(REPO, 'scripts/verify-prod-function-drift.sh')))?.[1];
    expect(token).toBe('null::uuid');
    expect(declaration(SQL)).toContain(token);
    expect(declaration(M0228)).not.toContain(token);
  });
});
