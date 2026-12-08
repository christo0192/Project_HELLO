/**
 * M042 part B slice S3: static pins on migration 0167 and its SQL harness.
 *
 * Every vitest suite mocks Supabase; the SQL executes only in CI (scripts/test-ashby-partner.sh
 * runs app/supabase/tests/ashby_partner_s3_assert.sql). These pins keep the file inside the rulings
 * (C:\tmp\m042\design-b-rulings.md) between runs: R6 (the browser start loses service_role's EXECUTE,
 * its body stays), N1 (partner_mail_release: sending -> pending, the attempt given back, never below
 * zero), R7 (partner-only: no table, trigger, policy or non-partner function), the 0165/0166 posture
 * (SECURITY DEFINER, search_path pinned, service_role only), the store's RPC arguments matching the
 * function's parameters, and the harness order.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
const MIG_DIR = 'app/supabase/migrations';
const FILE = '0167_hiku_book_start.sql';
const sql = read(`${MIG_DIR}/${FILE}`);
/** SQL with `--` comments removed, so a pin never matches prose. */
const code = sql.split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');
const BROWSER_SIG = 'screening_v2.partner_start_r1_assessment(uuid, uuid, text, text, text, text, text, text, text, text, timestamptz, boolean, timestamptz)';
const RELEASE_SIG = 'screening_v2.partner_mail_release(uuid, timestamptz)';

function releaseBody(): string {
  const start = code.indexOf('create or replace function screening_v2.partner_mail_release(');
  expect(start).toBeGreaterThan(-1);
  return code.slice(start, code.indexOf('\n$$;', start));
}

describe('0167 placement', () => {
  it('is the next migration after 0166 and unique', () => {
    const files = readdirSync(path.join(REPO, MIG_DIR)).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0167_'))).toEqual([FILE]);
    expect(files.indexOf(FILE)).toBe(files.indexOf('0166_hiku_partner_invitations.sql') + 1);
  });
});

describe('0167 is partner-only (R7)', () => {
  it('creates no table, index, view, trigger or policy and drops nothing', () => {
    expect(code).not.toMatch(/create (table|index|unique index|view|materialized view|trigger|policy|type|schema)/);
    expect(code).not.toMatch(/\balter (table|policy|function|view)\b/);
    expect(code).not.toMatch(/\bdrop\b/);
    expect(code).not.toMatch(/\btrigger\b/i);
  });

  it('declares exactly one new function, partner_mail_release, and replaces nothing that exists', () => {
    const fns = [...code.matchAll(/create or replace function screening_v2\.(\w+)/g)].map((m) => m[1]);
    expect(fns).toEqual(['partner_mail_release']);
    const earlier = readdirSync(path.join(REPO, MIG_DIR)).filter((f) => f.endsWith('.sql') && f < FILE)
      .map((f) => read(`${MIG_DIR}/${f}`)).join('\n');
    expect(earlier).not.toContain('function screening_v2.partner_mail_release(');
  });

  it('writes only the outbox row it releases: no insert, no delete, no job', () => {
    expect(code).not.toMatch(/insert into/);
    expect(code).not.toMatch(/delete from/);
    const updated = [...code.matchAll(/\bupdate screening_v2\.(\w+)/g)].map((m) => m[1]);
    expect(updated).toEqual(['partner_mail_outbox']);
    expect(code).not.toContain('job_queue');
  });

  it('every grant, revoke and comment names a partner function', () => {
    for (const m of code.matchAll(/(?:grant|revoke) [a-z, ]+ on (?:function )?screening_v2\.(\w+)/g)) {
      expect(m[1]!.startsWith('partner_'), m[0]).toBe(true);
    }
    for (const m of code.matchAll(/comment on function screening_v2\.(\w+)/g)) {
      expect(m[1], m[0]).toBe('partner_mail_release');
    }
  });
});

describe('0167 rulings', () => {
  it('R6: the browser start loses service_role EXECUTE, exactly once, and its body is not touched', () => {
    expect(code).toContain(`revoke execute on function ${BROWSER_SIG}\n  from service_role;`);
    expect(code.match(/partner_start_r1_assessment/g)).toHaveLength(1);
    expect(code).not.toMatch(/grant [^;]*partner_start_r1_assessment/);
  });

  it('N1: release moves only a sending row back to pending and gives back one attempt, never below zero', () => {
    const body = releaseBody();
    expect(body).toContain("if v_o.status <> 'sending' then\n    return jsonb_build_object('status', 'not_sending', 'outbox_status', v_o.status);");
    expect(body).toContain('v_attempts := greatest(v_o.attempts - 1, 0);');
    expect(body).toContain("set status = 'pending', attempts = v_attempts, updated_at = p_now");
    expect(body).toContain('where id = p_outbox_id for update;');
    expect(body).toMatch(/if p_outbox_id is null or p_now is null or not isfinite\(p_now\) then\s+return jsonb_build_object\('status', 'invalid_request'\);/);
    // closed answers only: ids, codes and numbers
    const statuses = [...body.matchAll(/'status', '([a-z_]+)'/g)].map((m) => m[1]).sort();
    expect(statuses).toEqual(['invalid_request', 'not_found', 'not_sending', 'ok']);
    expect(body).not.toMatch(/invite_email|candidate|email/);
  });
});

describe('0167 posture', () => {
  it('partner_mail_release is SECURITY DEFINER, pins search_path and is executable by service_role only', () => {
    const body = releaseBody();
    expect(body).toMatch(/\) returns jsonb\s+language plpgsql security definer set search_path = pg_catalog, screening_v2 as \$\$/);
    const head = body.slice(body.indexOf('(') + 1, body.indexOf(') returns'));
    expect([...head.matchAll(/\bp_\w+\s+([a-z]+)/g)].map((m) => m[1]).join(', ')).toBe('uuid, timestamptz');
    expect(code).toContain(`revoke all on function ${RELEASE_SIG}\n  from public, anon, authenticated;`);
    expect(code).toContain(`grant execute on function ${RELEASE_SIG}\n  to service_role;`);
    expect(code).not.toMatch(/grant [^;]* to [^;]*\b(anon|authenticated|public)\b/);
  });
});

describe('the store and the worker', () => {
  const store = read('app/api/src/integrations/ashby-partner/store.ts');

  it('the store passes exactly the release function\'s parameters', () => {
    const at = store.indexOf("'partner_mail_release'");
    expect(at).toBeGreaterThan(-1);
    const call = store.slice(at, store.indexOf('}', at));
    expect([...call.matchAll(/\b(p_\w+):/g)].map((m) => m[1]).sort()).toEqual(['p_now', 'p_outbox_id']);
  });

  it('the worker releases on each deferral after a claim (the cap race and the 429) and nowhere else', () => {
    const worker = read('app/api/src/integrations/ashby-partner/mail/worker.ts');
    const handler = worker.slice(worker.indexOf('export function createHikuMailHandler'), worker.indexOf('async function deferAfterClaim'));
    const claim = handler.indexOf('// 2. Claim.');
    expect(claim).toBeGreaterThan(-1);
    const afterClaim = handler.slice(claim);
    expect(afterClaim.match(/return defer\(/g) ?? []).toHaveLength(0);
    expect(afterClaim.match(/return deferAfterClaim\(/g)).toHaveLength(2);
    expect(handler.slice(0, claim).match(/deferAfterClaim/g) ?? []).toHaveLength(0);
  });
});

describe('the SQL harness runs in CI', () => {
  it('test-ashby-partner.sh runs the S3 assertions after part A and S1, then the race on the /book start', () => {
    const script = read('scripts/test-ashby-partner.sh');
    const a = script.indexOf('< "$TESTS/ashby_partner_assert.sql"');
    const b = script.indexOf('< "$TESTS/ashby_partner_b_assert.sql"');
    const s3 = script.indexOf('< "$TESTS/ashby_partner_s3_assert.sql"');
    const race = script.indexOf('< "$TESTS/ashby_partner_race_setup.sql"');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    expect(s3).toBeGreaterThan(b);
    expect(race).toBeGreaterThan(s3);
    expect(script).toContain('select screening_v2.partner_start_r1_invitation(');
    expect(script).not.toContain('select screening_v2.partner_start_r1_assessment(');
  });

  it('the assert file covers every section and is rolled back', () => {
    const assert = read('app/supabase/tests/ashby_partner_s3_assert.sql');
    for (const label of ["'S ", "'P ", "'L ", "'Z "]) expect(assert, label).toContain(label);
    for (const must of [
      'P R6: the browser start is executable by no API role (service_role revoked, nothing public)',
      'P as service_role the browser start is refused with insufficient_privilege (42501)',
      'L release: sending -> pending, the attempt given back, updated_at = p_now',
      'L the attempt count never goes below zero',
      'L ten claim/release cycles never spend the ten attempts',
      'L a row released and claimed again 25 hours later is claimed normally, not outcome_unknown',
    ]) {
      expect(assert, must).toContain(must);
    }
    expect(assert.trimStart().startsWith('-- M042 part B slice S3')).toBe(true);
    expect(assert).toMatch(/\nbegin;\n/);
    expect(assert.trimEnd().endsWith('rollback;')).toBe(true);
    expect(assert).not.toMatch(/\bcommit;/);
  });

  it('part A\'s and S1\'s assert files now expect the browser start retired, without any re-grant', () => {
    const partA = read('app/supabase/tests/ashby_partner_assert.sql');
    const partB = read('app/supabase/tests/ashby_partner_b_assert.sql');
    expect(partA).toContain("'P start function: retired (0167), executable by no API role'");
    expect(partB).toContain('P the browser start is retired by 0167 (slice S3): service_role may not execute it');
    for (const f of [partA, partB, read('app/supabase/tests/ashby_partner_s3_assert.sql')]) {
      expect(f).not.toMatch(/grant [^;]*partner_start_r1_assessment/);
    }
  });
});
