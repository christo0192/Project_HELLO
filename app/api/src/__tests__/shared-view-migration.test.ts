/**
 * Static guarantees for migration 0157 (shared candidate scorecard view, M039).
 * The behavioural cases run against the real migrated schema in
 * app/supabase/tests/policy_tests.sql (section "0157"); these keep the text honest:
 *
 *   - every object is service-role only (no browser grant, RLS on the switch);
 *   - the resolver writes nothing (STABLE, no write statement), proves the
 *     SESSION is a Google sign-in (M1) and the login a Google Workspace one with
 *     0133's exact predicate, gates on the one domain helper, blocks a disabled
 *     allowlist entry (D3) and carries no D7 piece;
 *   - the accepted domains are the same in the DB helper, the API and the web;
 *   - the production drift check covers both new functions.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_ACCESS_DOMAINS } from '../lib/auth.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const migrations = path.resolve(here, '../../../supabase/migrations');
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const read = (name: string): string => lf(readFileSync(path.join(migrations, name), 'utf8'));

const FILE = '0157_shared_scorecard_view.sql';
const SQL = read(FILE);
const CODE = SQL.replace(/--[^\n]*/g, '');

function declaration(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, `${name} must be declared`).toBeGreaterThanOrEqual(0);
  const end = sql.indexOf('\n$$;\n', start);
  expect(end, `${name} must close with $$;`).toBeGreaterThan(start);
  return sql.slice(start, end + 5);
}

const RESOLVER = declaration(CODE, 'resolve_shared_viewer_access');
const COUNT = declaration(CODE, 'shared_view_distinct_candidates');

describe('0157 — the migration is the next one and only adds', () => {
  it('is the only 0157 migration', () => {
    expect(readdirSync(migrations).filter((f) => f.startsWith('0157_'))).toEqual([FILE]);
  });

  it('drops, alters or redefines nothing that already exists', () => {
    expect(CODE).not.toMatch(/\bdrop\s+(table|column|function|policy|trigger|constraint|index|schema)\b/i);
    expect(CODE).not.toMatch(/\balter\s+table\s+screening_v2\.(?!shared_view_settings\b)/i);
    const declared = [...CODE.matchAll(/create or replace function screening_v2\.([a-z_]+)\(/g)].map((m) => m[1]);
    expect(declared).toEqual(['resolve_shared_viewer_access', 'shared_view_distinct_candidates']);
    for (const file of readdirSync(migrations).filter((f) => f.endsWith('.sql') && f < FILE)) {
      for (const name of declared) {
        expect(read(file), `${file} must not already declare ${name}`).not.toContain(`function screening_v2.${name}(`);
      }
      expect(read(file)).not.toMatch(/screening_v2\.shared_view_settings\b/);
    }
  });

  it('ends with the schema-cache reload every RPC-adding migration carries', () => {
    expect(SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
});

describe('0157 — service-role only', () => {
  it('the switch table: RLS on, revoked from browser roles, granted to service_role, no policy', () => {
    expect(CODE).toContain('alter table screening_v2.shared_view_settings enable row level security;');
    expect(CODE).toContain('revoke all on screening_v2.shared_view_settings from anon, authenticated, public;');
    expect(CODE).toContain('grant all privileges on screening_v2.shared_view_settings to service_role;');
    expect(CODE).not.toMatch(/create policy/i);
  });

  it('both functions: SECURITY DEFINER, STABLE, fixed search_path, revoked from browser roles, executable by service_role only', () => {
    for (const [fn, sig] of [[RESOLVER, 'resolve_shared_viewer_access(uuid, uuid)'], [COUNT, 'shared_view_distinct_candidates(uuid, timestamptz)']] as const) {
      expect(fn).toMatch(/\nstable\nsecurity definer\nset search_path = pg_catalog, screening_v2\nas \$\$/);
      expect(CODE).toContain(`revoke all on function screening_v2.${sig}\n  from public, anon, authenticated;`);
      expect(CODE).toContain(`grant execute on function screening_v2.${sig}\n  to service_role;`);
    }
    expect(CODE).not.toMatch(/grant [^;]* to (anon|authenticated|public)\b/);
  });

  it('the switch defaults ON with a daily cap of 200, bounded 1..10000', () => {
    expect(CODE).toContain('enabled boolean not null default true,');
    expect(CODE).toContain('daily_candidate_cap integer not null default 200,');
    expect(CODE).toContain('check (daily_candidate_cap between 1 and 10000)');
    expect(CODE).toContain('constraint chk_shared_view_settings_singleton check (singleton)');
  });
});

describe('0157 — resolve_shared_viewer_access', () => {
  it('writes nothing: no write statement, and STABLE (Postgres refuses a write from it)', () => {
    expect(RESOLVER).not.toMatch(/\b(insert|update|delete|merge|truncate)\b/i);
    expect(RESOLVER).not.toMatch(/\bperform\b/i);
    expect(COUNT).not.toMatch(/\b(insert|update|delete|merge|truncate)\b/i);
  });

  it('never touches recruiter_memberships (no D7 guard, no membership ever created)', () => {
    expect(CODE).not.toContain('recruiter_memberships');
  });

  it('answers disabled when the switch is off or missing, before anything else', () => {
    const settings = RESOLVER.indexOf('from screening_v2.shared_view_settings s');
    expect(settings).toBeGreaterThan(0);
    expect(RESOLVER).toContain("if not found or v_enabled is distinct from true then\n    return jsonb_build_object('status', 'disabled');");
    expect(RESOLVER.indexOf('from auth.users u')).toBeGreaterThan(settings);
  });

  it('requires a confirmed, unbanned, undeleted, non-anonymous login', () => {
    expect(RESOLVER).toMatch(/where u\.id = p_user_id\s+and u\.email_confirmed_at is not null\s+and \(u\.banned_until is null or u\.banned_until <= now\(\)\)\s+and u\.deleted_at is null\s+and coalesce\(u\.is_anonymous, false\) = false;/);
  });

  it('normalises the email exactly as resolve_allowlist_access and gates on the one domain helper', () => {
    expect(RESOLVER).toContain("v_email := lower(regexp_replace(btrim(v_login_email), '^.*<([^<>]+)>$', '\\1'));");
    expect(RESOLVER).toContain("if v_email ~ E'[^\\\\x20-\\\\x7E]' then");
    expect(RESOLVER).toContain("if v_email !~ '^[a-z0-9._%+\\-]+@[a-z0-9.\\-]+\\.[a-z]{2,}$' then");
    expect(RESOLVER).toContain("if not screening_v2.is_access_email_domain(split_part(v_email, '@', 2)) then");
    expect(RESOLVER).not.toMatch(/'(interviewkickstart|dexity)\.com'/);
  });

  it('M1: the SESSION must be this login\'s, live, and an oauth sign-in', () => {
    expect(RESOLVER).toMatch(
      /from auth\.sessions s\s+join auth\.mfa_amr_claims c on c\.session_id = s\.id\s+where s\.id = p_session_id\s+and s\.user_id = p_user_id\s+and \(s\.not_after is null or s\.not_after > now\(\)\)\s+and c\.authentication_method::text = 'oauth'/,
    );
  });

  it('the Google proof is 0133\'s predicate, condition for condition', () => {
    const m0133 = read('0133_dexity_access_domain.sql');
    const conditions = (body: string): string[] => {
      const start = body.indexOf('from auth.identities i');
      const end = body.indexOf(')', body.indexOf("custom_claims'->>'hd'", start));
      return body.slice(start, end).split('\n').map((line) => line.trim()).filter(Boolean);
    };
    const theirs = conditions(m0133);
    expect(theirs.length).toBeGreaterThan(5);
    expect(conditions(RESOLVER)).toEqual(theirs);
  });

  it('D3: a disabled allowlist entry for the login or the address blocks', () => {
    expect(RESOLVER).toMatch(/from screening_v2\.email_allowlist a\s+where not a\.active\s+and \(a\.linked_user_id = p_user_id or a\.email_normalized = v_email\)/);
  });

  it('every check before ok returns denied, and ok (with has_role) is the last answer', () => {
    const answers = [...RESOLVER.matchAll(/return jsonb_build_object\(\s*'status', '([a-z]+)'/g)].map((m) => m[1]);
    expect(answers[0]).toBe('denied');
    expect(answers[answers.length - 1]).toBe('ok');
    expect(answers.filter((a) => a === 'ok')).toHaveLength(1);
    expect(new Set(answers)).toEqual(new Set(['denied', 'disabled', 'ok']));
  });

  it('F3: ok carries has_role, true only for an ACTIVE allowlist entry linked to the login', () => {
    expect(RESOLVER).toMatch(
      /return jsonb_build_object\(\s*'status', 'ok',\s*'has_role', exists \(\s*select 1\s+from screening_v2\.email_allowlist a\s+where a\.linked_user_id = p_user_id\s+and a\.active\s*\)\s*\);\s*end;/,
    );
  });

  it('F4: any Google identity of the login without an accepted hd denies, after the proof', () => {
    const proof = RESOLVER.indexOf('from auth.identities i');
    const other = RESOLVER.indexOf('from auth.identities i', proof + 1);
    expect(other).toBeGreaterThan(proof);
    expect(RESOLVER.slice(other)).toMatch(
      /^from auth\.identities i\s+where i\.user_id = p_user_id\s+and i\.provider = 'google'\s+and not screening_v2\.is_access_email_domain\(\s+lower\(btrim\(i\.identity_data->'custom_claims'->>'hd'\)\)\)\s+\) then\s+return jsonb_build_object\('status', 'denied'\);/,
    );
  });
});

describe('0157 — shared_view_distinct_candidates', () => {
  it('counts distinct shared-view targets of one viewer since a time (NULL since = all time)', () => {
    expect(COUNT).toMatch(/select count\(distinct e\.target_id\)::integer\s+from screening_v2\.audit_events e\s+where e\.actor_id = p_user_id\s+and e\.created_at >= coalesce\(p_since, '-infinity'::timestamptz\)\s+and e\.action = 'resource_read'\s+and e\.target_type = 'shared_scorecard';/);
  });

  it('counts what the API writes: the route audits resource.read with resource shared_scorecard', () => {
    const route = lf(readFileSync(path.resolve(here, '../routes/shared-view.ts'), 'utf8'));
    expect(route).toContain("event: 'resource.read'");
    expect(route).toContain("metadata: { resource: 'shared_scorecard', candidate_id: storedId, via }");
  });
});

describe('0157 — one domain list, three places', () => {
  it('the API constant and the web UX list are the two company domains', () => {
    expect([...ALLOWED_ACCESS_DOMAINS]).toEqual(['interviewkickstart.com', 'dexity.com']);
    const web = lf(readFileSync(path.join(root, 'app/web/src/lib/auth.tsx'), 'utf8'));
    const m = web.match(/export const ALLOWED_EMAIL_DOMAINS[^=]*=\s*Object\.freeze\(\[([^\]]*)\]\)/);
    expect(m).not.toBeNull();
    expect([...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1])).toEqual(['interviewkickstart.com', 'dexity.com']);
  });
});

describe('0157 — production drift check', () => {
  it('pins both functions on a token their 0157 body contains', () => {
    const script = lf(readFileSync(path.join(root, 'scripts/verify-prod-function-drift.sh'), 'utf8'));
    const checks = [.../CHECKS=\(\n([\s\S]*?)\n\)/.exec(script)![1]!.matchAll(/^\s*"([^"|]+)\|([^"]+)"\s*$/gm)]
      .map((m) => ({ signature: m[1]!, token: m[2]! }));
    const resolver = checks.find((c) => c.signature === 'screening_v2.resolve_shared_viewer_access(uuid,uuid)');
    const count = checks.find((c) => c.signature === 'screening_v2.shared_view_distinct_candidates(uuid,timestamptz)');
    expect(resolver?.token).toBe('has_role');
    expect(count?.token).toBe('shared_scorecard');
    expect(RESOLVER).toContain(resolver!.token);
    expect(COUNT).toContain(count!.token);
  });
});
