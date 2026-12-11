/**
 * Migration 0182 (M045 S7, dark): staff_access_check, the read-only twin of resolve_allowlist_access.
 * Text-level pins of its posture. The behaviour, state by state against resolve_allowlist_access, and
 * "no row locks", is proven by app/supabase/tests/staff_access_check_assert.sql, which runs on
 * Postgres with the migration chain applied (run with the local PGlite harness for M045 S7; it is
 * not yet wired into a CI job).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const read = (rel: string): string => readFileSync(path.join(repo, rel), 'utf8').replace(/\r\n/g, '\n');
const MIGRATIONS = 'app/supabase/migrations';
const FILE = '0182_staff_access_check.sql';
const RAW = read(`${MIGRATIONS}/${FILE}`);
const CODE = RAW.replace(/^\s*--.*$/gm, '').replace(/\n{2,}/g, '\n').trim();

function body(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  const open = sql.indexOf('$$', start);
  return sql.slice(start, sql.indexOf('$$;', open + 2) + 3);
}

const CHECK = body(CODE, 'staff_access_check');
const RESOLVER_0133 = body(read(`${MIGRATIONS}/0133_dexity_access_domain.sql`), 'resolve_allowlist_access');
const SHARED_0157 = body(read(`${MIGRATIONS}/0157_shared_scorecard_view.sql`), 'resolve_shared_viewer_access');

describe('0182: the file', () => {
  it('is the one 0182, opens with its header and reloads the schema cache last', () => {
    const files = readdirSync(path.join(repo, MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0182_'))).toEqual([FILE]);
    expect(RAW.startsWith('-- 0182 (M045 S7')).toBe(true);
    expect(CODE.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('adds one function and changes nothing else (no table, column, index, policy or other function)', () => {
    expect([...CODE.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1])).toEqual(['staff_access_check']);
    expect(CODE).not.toMatch(/\b(create|alter|drop)\s+(table|index|policy|view|trigger|type|schema|extension)\b/i);
    expect(CODE).not.toMatch(/\bdrop\s+function\b/i);
  });
});

describe('0182: posture', () => {
  it('STABLE, SECURITY DEFINER, fixed search_path', () => {
    expect(CHECK).toMatch(/\nreturns jsonb\nlanguage plpgsql\nstable\nsecurity definer\nset search_path = pg_catalog, screening_v2\nas \$\$/);
  });

  it('executable by service_role only', () => {
    expect(CODE).toContain('revoke all on function screening_v2.staff_access_check(uuid, uuid, text)\n  from public, anon, authenticated;');
    expect(CODE).toContain('grant execute on function screening_v2.staff_access_check(uuid, uuid, text)\n  to service_role;');
    expect(CODE).not.toMatch(/grant [^;]* to (anon|authenticated|public)\b/i);
  });

  it('writes nothing and takes no row or advisory lock', () => {
    const plain = CHECK.replace(/'[^']*'/g, "''");
    expect(plain).not.toMatch(/\b(insert|update|delete|merge|truncate|perform)\b/i);
    expect(plain).not.toMatch(/\bfor\s+(update|share|no key update|key share)\b/i);
    expect(plain).not.toMatch(/pg_advisory|lock\s+table/i);
  });

  it('reads only the login, its sessions, the allowlist and the membership', () => {
    const tables = [...CHECK.matchAll(/(?<!distinct )\bfrom\s+([a-z0-9_]+\.[a-z0-9_]+)/g)].map((m) => m[1]);
    expect([...new Set(tables)].sort()).toEqual([
      'auth.sessions',
      'auth.users',
      'screening_v2.email_allowlist',
      'screening_v2.recruiter_memberships',
    ]);
  });
});

describe('0182: copies, not paraphrases', () => {
  it('normalises the email exactly as resolve_allowlist_access (0133)', () => {
    for (const line of [
      "v_email := lower(regexp_replace(btrim(p_email), '^.*<([^<>]+)>$', '\\1'));",
      "if v_email ~ E'[^\\\\x20-\\\\x7E]' then",
      "if v_email !~ '^[a-z0-9._%+\\-]+@[a-z0-9.\\-]+\\.[a-z]{2,}$' then",
    ]) {
      expect(RESOLVER_0133, line).toContain(line);
      expect(CHECK, line).toContain(line);
    }
    expect(CHECK).toContain("if not screening_v2.is_access_email_domain(split_part(v_email, '@', 2)) then");
  });

  it('tests the login exactly as resolve_shared_viewer_access (0157)', () => {
    const login = /where u\.id = p_user_id\s+and u\.email_confirmed_at is not null\s+and \(u\.banned_until is null or u\.banned_until <= now\(\)\)\s+and u\.deleted_at is null\s+and coalesce\(u\.is_anonymous, false\) = false;/;
    expect(SHARED_0157).toMatch(login);
    expect(CHECK).toMatch(login);
  });

  it('tests the session exactly as resolve_shared_viewer_access (0157), without its oauth condition', () => {
    const live = /where s\.id = p_session_id\s+and s\.user_id = p_user_id\s+and \(s\.not_after is null or s\.not_after > now\(\)\)/;
    expect(SHARED_0157).toMatch(live);
    expect(CHECK).toMatch(live);
    expect(CHECK).not.toContain('mfa_amr_claims');
  });

  it('answers ok only after every check, with the entry\'s role; every other exit is slow', () => {
    const returns = [...CHECK.matchAll(/\breturn ([^;]+);/g)].map((m) => m[1].trim());
    expect(returns.filter((r) => r === 'v_slow').length).toBeGreaterThanOrEqual(9);
    expect(returns.filter((r) => r !== 'v_slow')).toHaveLength(1);
    expect(CHECK).toMatch(/return jsonb_build_object\(\n\s+'status', 'ok',\n\s+'role', v_entry\.role,\n\s+'active', v_entry\.active,\n\s+'org_id', v_app_meta -> 'org_id'\n\s+\);\nend;/);
    expect(CHECK).toContain("v_slow constant jsonb := jsonb_build_object('status', 'slow');");
  });

  it('the behavioural SQL proof exists', () => {
    const sql = read('app/supabase/tests/staff_access_check_assert.sql');
    expect(sql).toContain('screening_v2.staff_access_check(');
    expect(sql).toContain('screening_v2.resolve_allowlist_access(');
  });
});
