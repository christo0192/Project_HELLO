/**
 * M035: the real-SQL rehearsal of the public booking path
 * (app/supabase/tests/r1_meet_public_rehearsal_assert.sql, run by
 * scripts/test-r1-meet-public-rehearsal.sh inside scripts/supabase-test.sh). These text-level checks
 * keep the suite wired into CI, keep it rolled back and free of real data, and keep it calling the
 * real functions with the arguments the API sends (so a change of an RPC the page uses cannot
 * leave the rehearsal behind silently).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const lf = (s: string): string => s.replace(/\r\n/g, '\n');
const read = (rel: string): string => lf(readFileSync(path.join(repo, rel), 'utf8'));
const SCRIPT = 'scripts/test-r1-meet-public-rehearsal.sh';
const SUITE = 'app/supabase/tests/r1_meet_public_rehearsal_assert.sql';

describe('the public booking rehearsal suite', () => {
  const suite = read(SUITE);
  const statements = suite.replace(/^\s*--.*$/gm, '');

  it('the helper runs the suite with ON_ERROR_STOP=1 under its own log prefix', () => {
    const script = read(SCRIPT);
    expect(script.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(script).toContain('set -euo pipefail');
    expect(script).toContain('psql -U postgres -d postgres -q -v ON_ERROR_STOP=1');
    expect(script).toContain('< "$TESTS/r1_meet_public_rehearsal_assert.sql"');
    expect(script).toContain("log() { printf '[r1-meet-public-rehearsal] %s %s\\n'");
  });

  it('supabase-test.sh runs it once, after the 0144 import suite and before the TST-15 rehearsal, and fails the run on failure', () => {
    const run = read('scripts/supabase-test.sh');
    const call = 'env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-r1-meet-public-rehearsal.sh 2>&1 | tee -a "$RESULTS_FILE"';
    expect(run.split('bash scripts/test-r1-meet-public-rehearsal.sh')).toHaveLength(2);
    expect(run).toContain(`${call}\nif [ "\${PIPESTATUS[0]}" -ne 0 ]; then\n  log 'ERROR: M035 R1 Meet public booking rehearsal FAILED.'\n  exit 1\nfi\n`);
    expect(run.indexOf(call)).toBeGreaterThan(run.indexOf('bash scripts/test-r1-meet-public-import.sh'));
    expect(run.indexOf(call)).toBeLessThan(run.indexOf('TST-15 rollback rehearsal'));
  });

  it('supabase-ci.yml names the helper in both path filters, right after the 0144 helper', () => {
    const ci = read('.github/workflows/supabase-ci.yml');
    const pair = "      - 'scripts/test-r1-meet-public-import.sh'\n      - 'scripts/test-r1-meet-public-rehearsal.sh'\n";
    expect(ci.split(pair)).toHaveLength(3);
  });

  it('runs in one transaction that is rolled back, and asserts with `is not true`', () => {
    expect(statements.trim().startsWith('begin;')).toBe(true);
    expect(statements.trim().endsWith('rollback;')).toBe(true);
    expect(statements).not.toMatch(/^\s*commit\s*;/m);
    expect(suite).toContain('if p_ok is not true then');
  });

  it('uses no real address: every email is on example.invalid', () => {
    const emails = suite.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]+/g) ?? [];
    expect(emails.length).toBeGreaterThan(0);
    for (const email of emails) expect(email.endsWith('@example.invalid')).toBe(true);
  });

  it('calls every function of the form submit with the arguments the API sends, in the API order', () => {
    const order = [
      'r1_meet_public_throttle_hit(',
      'r1_meet_public_capacity(',
      'r1_meet_public_local_rows(_r1_rehearsal.email(p_n), null, 101)',
      'r1_meet_public_person_state(p_pool, p_now)',
      'r1_meet_public_import_person_application(',
      'r1_meet_public_person_check(',
      'r1_meet_public_precheck(',
      "r1_meet_create_round_from_public(",
    ];
    const submit = statements.slice(statements.indexOf('create function _r1_rehearsal.submit('),
      statements.indexOf('create function _r1_rehearsal.life('));
    let at = -1;
    for (const call of order) {
      const next = submit.indexOf(call, at + 1);
      expect(next, call).toBeGreaterThan(at);
      at = next;
    }
    // The create's fixed arguments: seats and day limits at their maxima (the suite runs on a shared
    // database where earlier suites leave bookings behind), book.ts's profile and grace.
    expect(submit).toContain("_r1_rehearsal.consent(), 15, 200, 200, 'r1_dex_sales', 7200, p_now)");
  });

  it('neutralises what earlier suites commit on the shared database, inside its own transaction', () => {
    expect(statements).toContain("update screening_v2.call_sessions\n     set status = 'failed', terminal_reason = 'worker_crash'\n"
      + "   where interview_round_id is not null and status in ('created', 'waiting', 'in_progress');");
    expect(statements).toContain("perform set_config('screening_v2.r1_consent_release_change', 'on', true);\n"
      + '  update screening_v2.interview_round_consent_templates set is_active = false where is_active;');
    expect(statements).toContain("update screening_v2.roles set interview_kind = null where interview_kind = 'sales_r1';");
  });

  it('runs the life of a booking through the runner, bridge, worker and scorer functions', () => {
    for (const fn of ['r1_meet_public_set_manage_digest(', 'r1_meet_public_manage_read(', 'r1_meet_public_set_calendar_state(',
      'r1_meet_public_move_booking(', 'r1_meet_set_bot(', 'r1_meet_arm_ticket(', 'r1_meet_transition_booking(',
      'r1_meet_claim_ticket(', 'r1_admit_attempt(', 'r1_meet_bind_session(', 'r1_settle_attempt(',
      'r1_attach_assessment(', 'r1_meet_record_receipt(', 'r1_meet_public_cancel_booking(']) {
      expect(statements, fn).toContain(`screening_v2.${fn}`);
    }
  });

  it('covers the AI Interview mapping, the screening mapping, the done-R1 case and a 60-record pool', () => {
    expect(statements).toContain("screening_v2.create_ashby_interview_mapping('rehearsal-ai-interview-job'");
    expect(suite).toContain("'A1 the shell has NO role, and its link is on the AI Interview mapping with intake r1_public_booking'");
    expect(suite).toContain("'B1 an imported screening candidate is booked (book path)'");
    expect(suite).toContain("'B2 an unlinked screening application is imported and booked'");
    // 0154: the person-wide gate refuses all three done-R1 cases first, and the later steps agree.
    expect(suite.split("out ->> 'stopped_at' = 'person_state' and out -> 'person_state' = '{\"status\": \"refused\", \"code\": \"r1_completed\"}'::jsonb")).toHaveLength(4);
    expect(suite).toContain("= '{\"status\": \"refused\", \"code\": \"r1_completed\"}'::jsonb);");
    expect(suite).toContain("'E1 the gate answers eligible for HR''s re-linkable retake round'");
    expect(suite).toContain("'E3 a lapsed own Meet round: the gate answers eligible'");
    expect(suite).toContain("'E5 a re-linkable round on X: the gate answers eligible'");
    expect(suite).toContain("perform _r1_rehearsal.assert('D fixture: 60 Ashby ids', cardinality(pool) = 60);");
    for (const table of ['phone_engagements', 'ashby_resume_ingestions', 'ashby_operations']) {
      expect(statements).toContain(`insert into screening_v2.${table} (application_link_id) values (%L)`);
    }
  });

  it('G: drives the 0158 tile report write as the API calls it, and checks its cascade and privileges', () => {
    expect(suite.indexOf('-- G. 0158')).toBeGreaterThan(-1);
    const g = suite.slice(suite.indexOf('do $$', suite.indexOf('-- G. 0158')));
    // The route's argument order (lib/r1/meet/tile-report.ts): booking, now, tile, fallback, quality,
    // frame, interval, raf, fx, orb, levels, meeting levels, viewport w/h, dpr, cores, stage, uptime.
    expect(g).toContain("ok := screening_v2.record_r1_meet_tile_report(b, '2031-01-01T10:00:00Z', 'glow', null, 0, 8, 77, 16, 7, 1,\n"
      + "    'meter', 'meter', 1280, 720, 100, 4, 'live', 15);");
    // Before the final count, so its assertions are counted, and inside the rolled-back transaction.
    expect(suite.indexOf('-- G. 0158')).toBeLessThan(suite.indexOf("raise notice 'R1 REHEARSAL: % assertions passed'"));
    expect(g).toContain('set local role service_role;');
    for (const label of [
      "'G later reports: last values replaced, maxima kept, the FIRST fallback kept'",
      "'G past 40 reports nothing changes and the write answers false'",
      "'G an unknown booking records nothing and answers false'",
      "'G the row cascades with its booking (every booking erase covers it)'",
      "'G the write: invoker rights, pinned, executable by service_role only'",
    ]) {
      expect(suite, label).toContain(label);
    }
  });
});
