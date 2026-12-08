/**
 * M042 part A: static pins on migration 0165 and its SQL harness.
 *
 * Every vitest suite mocks Supabase; the function itself executes only in CI
 * (scripts/test-ashby-partner.sh, from scripts/supabase-test.sh). These pins keep the
 * file inside the rulings between runs: additive only (no existing table, function or
 * policy touched), service_role-only posture, the guard order of the start, the call to
 * the EXISTING r1_send_round inside the rolled-back block, the exact candidate row, no
 * part B columns, and the API's RPC arguments matching the function's parameters.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
const MIG_DIR = 'app/supabase/migrations';
const FILE = '0165_ashby_partner_foundation.sql';
const sql = read(`${MIG_DIR}/${FILE}`);
/** SQL with `--` comments removed, so a pin never matches prose. */
const code = sql.split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');
const TABLES = ['partner_connections', 'partner_api_keys', 'partner_assessment_types', 'partner_assessments', 'partner_request_log'];
const FN_SIG = 'screening_v2.partner_start_r1_assessment(uuid, uuid, text, text, text, text, text, text, text, text, timestamptz, boolean, timestamptz)';

describe('0165 placement', () => {
  it('is the next free migration number and unique', () => {
    const numbers = readdirSync(path.join(REPO, MIG_DIR)).filter((f) => f.endsWith('.sql')).map((f) => f.slice(0, 4)).sort();
    expect(numbers.filter((n) => n === '0165')).toHaveLength(1);
    expect(numbers).toContain('0164');
  });
});

describe('0165 is additive', () => {
  it('creates only its five tables and alters no other table', () => {
    const created = [...code.matchAll(/create table if not exists screening_v2\.(\w+)/g)].map((m) => m[1]);
    expect(created.sort()).toEqual([...TABLES].sort());
    const altered = [...code.matchAll(/alter table (?:if exists )?screening_v2\.(\w+)/g)].map((m) => m[1]);
    for (const t of altered) expect(TABLES).toContain(t);
  });

  it('declares only its own two functions and its own trigger', () => {
    const fns = [...code.matchAll(/create or replace function screening_v2\.(\w+)/g)].map((m) => m[1]).sort();
    expect(fns).toEqual(['partner_api_keys_guard', 'partner_start_r1_assessment']);
    const triggers = [...code.matchAll(/create trigger (\w+)\s+[\s\S]*?on screening_v2\.(\w+)/g)].map((m) => [m[1], m[2]]);
    expect(triggers).toEqual([['trg_partner_api_keys_guard', 'partner_api_keys']]);
    expect(code).not.toMatch(/drop (table|function|policy|index|column)/);
    expect(code).not.toMatch(/create policy/);
  });

  it('leaves the part B pieces out (no Ashby key columns, no update log)', () => {
    expect(code).not.toMatch(/ashby_key|partner_update_log|ciphertext/);
  });
});

describe('0165 posture', () => {
  it.each(TABLES)('%s: RLS on, revoked from public/anon/authenticated, granted to service_role only', (t) => {
    expect(code).toContain(`alter table screening_v2.${t} enable row level security;`);
    expect(code).toContain(`revoke all on screening_v2.${t} from public, anon, authenticated;`);
    const grants = [...code.matchAll(new RegExp(`grant ([a-z, ]+) on screening_v2\\.${t} to (\\w+);`, 'g'))];
    expect(grants.length).toBe(1);
    expect(grants[0]![2]).toBe('service_role');
  });

  it('the request log is append and prune only: the house default grant is revoked before the narrow one', () => {
    // 0001 grants ALL on new tables to service_role by default, so listing three privileges is not enough.
    const revoke = code.indexOf('revoke all on screening_v2.partner_request_log from service_role;');
    const grant = code.indexOf('grant select, insert, delete on screening_v2.partner_request_log to service_role;');
    expect(revoke).toBeGreaterThan(-1);
    expect(grant).toBeGreaterThan(revoke);
  });

  it('grants nothing to anon or authenticated anywhere', () => {
    expect(code).not.toMatch(/grant [^;]* to [^;]*\b(anon|authenticated|public)\b/);
  });

  it('the start function is SECURITY DEFINER, pins search_path, and is executable by service_role only', () => {
    expect(code).toMatch(/partner_start_r1_assessment\([\s\S]*?\) returns jsonb\s+language plpgsql security definer set search_path = pg_catalog, screening_v2 as \$\$/);
    expect(code).toContain(`revoke all on function ${FN_SIG}\n  from public, anon, authenticated;`);
    expect(code).toContain(`grant execute on function ${FN_SIG}\n  to service_role;`);
    expect(code).toContain('revoke all on function screening_v2.partner_api_keys_guard() from public, anon, authenticated;');
  });
});

describe('0165 partner_start_r1_assessment', () => {
  const body = code.slice(code.indexOf('create or replace function screening_v2.partner_start_r1_assessment'));
  const at = (needle: string) => {
    const i = body.indexOf(needle);
    expect(i, needle).toBeGreaterThan(-1);
    return i;
  };

  it('checks in the ruling\'s order, under the connection row lock', () => {
    const order = [
      "'invalid_request'",
      'from screening_v2.partner_connections where id = p_connection_id for update',
      "'connection_inactive'",
      "'type_unavailable'",
      'from screening_v2.ashby_application_links',
      "'custom_integration_owns'",
      "if v_live_round in ('completed', 'expired', 'cancelled') then",
      "'replay'",
      "'already_assessing'",
      "at time zone 'Asia/Kolkata'",
      "'daily_cap_reached'",
      "r.status in ('invited', 'in_progress')",
      "'live_cap_reached'",
      "'r1_unavailable'",
      "'india_not_attested'",
      'insert into screening_v2.candidates',
      'insert into screening_v2.partner_assessments',
      'screening_v2.r1_send_round(',
      "using errcode = 'HPR01'",
      "set interview_round_id = v_round, state = 'active'",
    ].map(at);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('settles a row whose round finished (only partner_assessments) and caps live assessments per connection', () => {
    expect(code).toContain('max_live_assessments       integer not null default 5,');
    expect(code).toContain('constraint chk_partner_connections_live_cap check (max_live_assessments between 1 and 200)');
    const settle = body.slice(at("if v_live_round in ('completed', 'expired', 'cancelled') then"), at("'replay'"));
    expect(settle.replace(/\s+/g, ' ')).toContain(
      "update screening_v2.partner_assessments set state = case when v_live_round = 'completed' then 'completed' else 'cancelled' end, cancel_code = case v_live_round when 'completed' then null when 'expired' then 'round_expired' else 'round_cancelled' end, updated_at = p_now where id = v_live.id;",
    );
    expect(settle).not.toMatch(/update screening_v2\.(?!partner_assessments)/);
    const cap = body.slice(at("'daily_cap_reached'"), at("'live_cap_reached'"));
    expect(cap.replace(/\s+/g, ' ')).toContain(
      "where a.connection_id = p_connection_id and a.state in ('starting', 'active') and (a.interview_round_id is null or r.status in ('invited', 'in_progress'));",
    );
    expect(cap).toContain('if v_live_count >= v_conn.max_live_assessments then');
  });

  it('calls the existing r1_send_round once, inside the block whose handler returns its code', () => {
    expect(body.match(/screening_v2\.r1_send_round\(/g)).toHaveLength(1);
    const block = body.slice(at('  begin\n    insert into screening_v2.candidates'), at('  end;\n\n  return jsonb_build_object(\n    \'status\', \'ok\''));
    expect(block).toContain('screening_v2.r1_send_round(');
    expect(block).toMatch(/exception\s+when sqlstate 'HPR01' then\s+return jsonb_build_object\('status', v_code\);/);
  });

  it('writes the candidate row the M12 review checked: new, ashby_partner, unowned, no phone, no consent', () => {
    const insert = body.slice(at('insert into screening_v2.candidates'), at('returning id into v_candidate'));
    expect(insert.replace(/\s+/g, ' ')).toContain(
      "role_id, owner_id, resume_id, name, email, phone_raw, phone_e164, phone_valid, status, consent_source, consent_at, ats_source, ats_external_id, created_at, updated_at) values ( v_type.role_id, null, null, btrim(p_candidate_name), btrim(p_candidate_email), null, null, false, 'new', null, null, 'ashby_partner', p_external_candidate_id, p_now, p_now)",
    );
  });

  it('the API passes exactly the function\'s parameters', () => {
    const params = [...body.slice(0, body.indexOf(') returns jsonb')).matchAll(/\b(p_\w+)\s+(?:uuid|text|timestamptz|boolean)/g)].map((m) => m[1]).sort();
    const store = read('app/api/src/integrations/ashby-partner/store.ts');
    const rpc = store.slice(store.indexOf("rpc('partner_start_r1_assessment'"), store.indexOf('});', store.indexOf("rpc('partner_start_r1_assessment'")));
    const keys = [...rpc.matchAll(/\b(p_\w+):/g)].map((m) => m[1]).sort();
    expect(keys).toEqual(params);
  });
});

describe('the SQL harness runs in CI', () => {
  it('supabase-test.sh runs scripts/test-ashby-partner.sh and the CI path filter lists it', () => {
    expect(read('scripts/supabase-test.sh')).toContain('bash scripts/test-ashby-partner.sh');
    const ci = read('.github/workflows/supabase-ci.yml');
    expect(ci.match(/- 'scripts\/test-ashby-partner\.sh'/g)).toHaveLength(2);
    const script = read('scripts/test-ashby-partner.sh');
    expect(script).toContain('ashby_partner_assert.sql');
    expect(script).toContain('ashby_partner_race_setup.sql');
  });

  it('the assert file covers every section and is rolled back', () => {
    const assert = read('app/supabase/tests/ashby_partner_assert.sql');
    for (const label of ["'P ", "'K ", "'A ", "'R ", "'G0 ", "'G1 ", "'G3 ", "'G5 ", "'G6 ", "'X ", "'C ", "'L ", "'F "]) {
      expect(assert, label).toContain(label);
    }
    expect(assert.trimEnd().endsWith('rollback;')).toBe(true);
  });
});
