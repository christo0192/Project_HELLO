/**
 * M042 part B slice S6: static pins on migration 0210 and its SQL harness.
 *
 * Every vitest suite mocks Supabase; the SQL executes only in CI (scripts/test-ashby-partner.sh runs
 * app/supabase/tests/ashby_partner_s6_assert.sql). These pins keep the file inside the rulings between
 * runs: R4 (no trigger), R7 (partner-only: no table, policy or non-partner function; the only rows
 * written are partner_assessments rows and ashby-partner-update jobs), every write scoped by the
 * connection id, the 0165-0167 posture (SECURITY DEFINER, search_path pinned, service_role only), the
 * store's RPC arguments matching the functions' parameters, and the harness order.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
const MIG_DIR = 'app/supabase/migrations';
const FILE = '0210_hiku_ashby_updates.sql';
const sql = read(`${MIG_DIR}/${FILE}`);
/** SQL with `--` comments removed, so a pin never matches prose. */
const code = sql.split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');
const SIGS: Record<string, string> = {
  partner_update_record_sent: 'uuid, uuid, text, text, boolean, timestamptz',
  partner_update_record_failed: 'uuid, uuid, timestamptz',
  partner_requeue_failed_updates: 'timestamptz, integer',
};

function body(name: string): string {
  const start = code.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  return code.slice(start, code.indexOf('\n$$;', start));
}

describe('0210 placement', () => {
  it('owns its number alone and comes after the newest migration it was rebased on (0206)', () => {
    const files = readdirSync(path.join(REPO, MIG_DIR)).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0210_'))).toEqual([FILE]);
    expect(files.indexOf(FILE)).toBeGreaterThan(files.indexOf('0206_calibration_reads.sql'));
    expect(files.indexOf('0206_calibration_reads.sql')).toBeGreaterThan(files.indexOf('0167_hiku_book_start.sql'));
  });
});

describe('0210 is partner-only (R4, R7)', () => {
  it('no trigger, table, view, policy or type; no alter, no drop; one partner index', () => {
    expect(code).not.toMatch(/\btrigger\b/i);
    expect(code).not.toMatch(/create (table|view|materialized view|policy|type|schema)/);
    expect(code).not.toMatch(/\balter (table|policy|function|view)\b/);
    expect(code).not.toMatch(/\bdrop\b/);
    const indexes = [...code.matchAll(/create (?:unique )?index if not exists (\w+)\s+on screening_v2\.(\w+)/g)].map((m) => [m[1], m[2]]);
    expect(indexes).toEqual([['idx_partner_assessments_update_failed', 'partner_assessments']]);
  });

  it('declares exactly the three new partner functions and replaces nothing that exists', () => {
    const fns = [...code.matchAll(/create or replace function screening_v2\.(\w+)/g)].map((m) => m[1]);
    expect(fns).toEqual(Object.keys(SIGS));
    const earlier = readdirSync(path.join(REPO, MIG_DIR)).filter((f) => f.endsWith('.sql') && f < FILE)
      .map((f) => read(`${MIG_DIR}/${f}`)).join('\n');
    for (const name of Object.keys(SIGS)) expect(earlier).not.toContain(`function screening_v2.${name}(`);
  }, 60_000); // reads every earlier migration (200+ files): slow under a parallel run on Windows

  it('writes only partner_assessments rows and ashby-partner-update jobs; no delete', () => {
    expect([...code.matchAll(/\bupdate screening_v2\.(\w+)/g)].map((m) => m[1])).toEqual(['partner_assessments', 'partner_assessments']);
    expect([...code.matchAll(/insert into screening_v2\.(\w+)/g)].map((m) => m[1])).toEqual(['job_queue']);
    expect(code).toContain("values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_id),\n            'ashby-partner:update:' || v_id::text, 8)\n    on conflict do nothing;");
    expect(code).not.toMatch(/delete from/);
  });

  it('every row read or written by the two record functions is scoped by the connection id', () => {
    for (const name of ['partner_update_record_sent', 'partner_update_record_failed']) {
      const b = body(name);
      expect(b, name).toContain('where id = p_assessment_id and connection_id = p_connection_id\n   for update;');
      expect(b, name).toContain('where id = v_a.id and connection_id = p_connection_id;');
    }
  });

  it('a result completes only a live assessment; the first-failure answer reads the mark before the write', () => {
    const sent = body('partner_update_record_sent');
    expect(sent).toContain("v_state := case when p_complete and v_a.state in ('starting', 'active') then 'completed' else v_a.state end;");
    expect(sent).toContain('ashby_failed_at = null,');
    const failed = body('partner_update_record_failed');
    expect(failed).toContain("return jsonb_build_object('status', 'ok', 'first', v_a.ashby_failed_at is null);");
    const requeue = body('partner_requeue_failed_updates');
    expect(requeue).toContain("and a.ashby_failed_at <= p_now - interval '1 hour'");
    expect(requeue).toContain("and (a.state in ('starting', 'active') or a.updated_at >= p_now - interval '48 hours')");
  });

  it('answers carry codes and numbers only', () => {
    for (const name of Object.keys(SIGS)) {
      expect(body(name), name).not.toMatch(/invite_email|candidate_id|email|ciphertext/);
    }
  });
});

describe('0210 posture', () => {
  it('SECURITY DEFINER, search_path pinned, executable by service_role only', () => {
    for (const [name, args] of Object.entries(SIGS)) {
      const b = body(name);
      expect(b, name).toMatch(/\) returns jsonb\s+language plpgsql security definer set search_path = pg_catalog, screening_v2 as \$\$/);
      const head = b.slice(b.indexOf('(') + 1, b.indexOf(') returns'));
      expect([...head.matchAll(/\bp_\w+\s+([a-z]+)/g)].map((m) => m[1]).join(', '), name).toBe(args);
      expect(code).toContain(`revoke all on function screening_v2.${name}(${args})\n  from public, anon, authenticated;`);
      expect(code).toContain(`grant execute on function screening_v2.${name}(${args})\n  to service_role;`);
    }
    expect(code).not.toMatch(/grant [^;]* to [^;]*\b(anon|authenticated|public)\b/);
  });
});

describe('the store', () => {
  const store = read('app/api/src/integrations/ashby-partner/store.ts');
  it.each(Object.keys(SIGS))('passes exactly the parameters of %s', (name) => {
    const at = store.indexOf(`'${name}'`);
    expect(at).toBeGreaterThan(-1);
    const call = store.slice(at, store.indexOf('}', at));
    const params = [...body(name).slice(0, body(name).indexOf(') returns')).matchAll(/\b(p_\w+)\s+[a-z]+/g)].map((m) => m[1]).sort();
    expect([...call.matchAll(/\b(p_\w+):/g)].map((m) => m[1]).sort()).toEqual(params);
  });
});

describe('the SQL harness runs in CI', () => {
  it('test-ashby-partner.sh runs the S6 assertions after S3 and before the race', () => {
    const script = read('scripts/test-ashby-partner.sh');
    const s3 = script.indexOf('< "$TESTS/ashby_partner_s3_assert.sql"');
    const s6 = script.indexOf('< "$TESTS/ashby_partner_s6_assert.sql"');
    const race = script.indexOf('< "$TESTS/ashby_partner_race_setup.sql"');
    expect(s3).toBeGreaterThan(-1);
    expect(s6).toBeGreaterThan(s3);
    expect(race).toBeGreaterThan(s6);
  });

  it('the assert file covers every section and is rolled back', () => {
    const assert = read('app/supabase/tests/ashby_partner_s6_assert.sql');
    for (const label of ["'S ", "'P ", "'R ", "'F ", "'Q ", "'Z "]) expect(assert, label).toContain(label);
    expect(assert.trimStart().startsWith('-- M042 part B slice S6')).toBe(true);
    expect(assert).toMatch(/\nbegin;\n/);
    expect(assert.trimEnd().endsWith('rollback;')).toBe(true);
    expect(assert).not.toMatch(/\bcommit;/);
  });
});
