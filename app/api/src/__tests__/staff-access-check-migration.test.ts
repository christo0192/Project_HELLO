/**
 * Migration 0182 (M045 S7, dark): staff_access_check, the read-only twin of resolve_allowlist_access.
 * Text-level pins of its posture. The behaviour is proven on the real Supabase stack in CI by
 * scripts/test-staff-access-check.sh (from scripts/supabase-test.sh): the state matrix against
 * resolve_allowlist_access and the real grants (app/supabase/tests/staff_access_check_assert.sql), and
 * two real sessions showing it answers while another transaction holds FOR UPDATE on the row. These
 * pins keep that wiring in place.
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

  it('the behavioural SQL proof exists, rolls itself back and never creates what auth already has', () => {
    const sql = read('app/supabase/tests/staff_access_check_assert.sql');
    expect(sql).toContain('screening_v2.staff_access_check(');
    expect(sql).toContain('screening_v2.resolve_allowlist_access(');
    const code = sql.replace(/^\s*--.*$/gm, '').trim();
    expect(code.startsWith('begin;')).toBe(true);
    expect(code.endsWith('rollback;')).toBe(true);
    expect(code).not.toMatch(/\bcommit\b/i);
    // The only auth DDL is the guarded column the PGlite stand-in lacks.
    expect(code.match(/alter table auth\./g)).toHaveLength(1);
    expect(code).toContain("column_name = 'is_anonymous'");
    expect(code).not.toMatch(/create (table|schema|function) auth\./i);
    expect(code).toContain("has_function_privilege('service_role', 'screening_v2.staff_access_check(uuid, uuid, text)', 'execute')");
    expect(code).toContain("has_table_privilege(v_proc.proowner, 'auth.sessions', 'select')");
  });
});

describe('0182: CI runs the proof on the real Supabase stack', () => {
  const runner = read('scripts/test-staff-access-check.sh');
  const suite = read('scripts/supabase-test.sh');
  const ci = read('.github/workflows/supabase-ci.yml');

  it('supabase-test.sh runs the runner, before the partner suite (which stays last)', () => {
    const mine = suite.indexOf('bash scripts/test-staff-access-check.sh');
    const partner = suite.indexOf('bash scripts/test-ashby-partner.sh');
    expect(mine).toBeGreaterThan(0);
    expect(partner).toBeGreaterThan(mine);
    // No other suite runs after the partner suite.
    expect(suite.slice(partner)).not.toMatch(/bash scripts\/test-(?!ashby-partner\.sh)[a-z0-9-]+\.sh/);
  });

  it('the production drift check pins it on a token only its body contains', () => {
    const drift = read('scripts/verify-prod-function-drift.sh');
    expect(drift).toContain('"screening_v2.staff_access_check(uuid,uuid,text)|v_member_active"');
    expect(CHECK).toContain('v_member_active');
    for (const f of readdirSync(path.join(repo, MIGRATIONS)).filter((n) => n.endsWith('.sql') && n !== FILE)) {
      expect(read(`${MIGRATIONS}/${f}`), f).not.toContain('v_member_active');
    }
  });

  it('both CI path filters list the runner', () => {
    expect(ci.match(/- 'scripts\/test-staff-access-check\.sh'/g)).toHaveLength(2);
  });

  it('the runner runs the assert file and the two-session lock proof, and cleans up', () => {
    expect(runner).toContain('< "$TESTS/staff_access_check_assert.sql"');
    expect(runner).toContain("for update;\nselect pg_sleep(60);");
    expect(runner).toContain("set lock_timeout = '1s';");
    expect(runner).toContain("screening_v2.staff_access_check('${LOCK_USER}', '${LOCK_SESSION}', '${LOCK_EMAIL}')");
    expect(runner).toContain("perform screening_v2.resolve_allowlist_access('${LOCK_USER}', '${LOCK_EMAIL}');");
    expect(runner).toContain('exception when lock_not_available then');
    expect(runner).toContain('trap cleanup EXIT INT TERM');
    expect(runner).toContain("fail 'the two-session fixture was not removed'");
  });
});
