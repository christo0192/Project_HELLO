/**
 * 0156: R1 gets its own status, on the interview round, and never touches the candidate's screening
 * (TA) status (owner 2026-12-03: "Build a separate R1 status ... stored on the interview, never on the
 * TA status"). Read from the migration text; the behaviour is proven on real Postgres by
 * app/supabase/tests/r1_scorer_assert.sql (scripts/test-r1-scorer.sh). These pin the contract:
 *
 *   1. one number, short lock timeout, nothing destructive;
 *   2. the five R1 status functions never read or write candidates.status, never audit a candidate
 *      status change, and read only `decision_use_blocked_at` from the candidate;
 *   3. the two lifted R1 functions and the lifted 0125 relabel are their source text plus ONE marked hunk;
 *   4. the override monitor counts HR cancels of pending R1 rejects only, at the same threshold;
 *   5. `assessments.source` admits `r1`, the backfill touches only that tag, and the API agrees;
 *   6. audit actions stay inside the newest chk_audit_action (0114 stays its last re-creation);
 *   7. service_role only.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { R1_ASSESSMENT_SOURCE } from '../services/r1-assessment.js';
import { R1_SCORECARD_RECORD, R1_TRANSCRIPT_RECORD } from '../routes/export.js';

vi.mock('../lib/supabase.js', () => ({ supabase: { from: vi.fn(), rpc: vi.fn() }, RESUME_BUCKET: 'resumes_v2' }));

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const migrations = path.resolve(here, '../../../supabase/migrations');
const read = (name: string) => readFileSync(path.join(migrations, name), 'utf8').replace(/\r\n/g, '\n');
const FILE = '0156_r1_own_status.sql';
const SQL = read(FILE);
const CODE = SQL.replace(/^\s*--.*$/gm, '');
const M0122 = read('0122_r1_scorer.sql');
const M0125 = read('0125_phone_recording_integrity.sql');

const R1_FUNCTIONS = [
  'r1_attach_assessment',
  'r1_apply_status_effect',
  'r1_check_override_rate',
  'r1_apply_due_pending_rejects',
  'r1_cancel_pending_reject',
] as const;

function bodyOf(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  const end = sql.indexOf('\n$$;', start);
  expect(end, name).toBeGreaterThan(start);
  return sql.slice(start, end);
}

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The body with one marked hunk (its ▼/▲ marker lines and everything between) removed. */
function withoutHunk(body: string, tag: string): string {
  const open = body.indexOf(`-- ▼ 0156 ${tag}`);
  const closeMarker = body.indexOf(`-- ▲ 0156 ${tag}`);
  expect(open, tag).toBeGreaterThan(-1);
  expect(closeMarker, tag).toBeGreaterThan(open);
  const close = body.indexOf('\n', closeMarker);
  return body.slice(0, open) + body.slice(close + 1);
}

/** The first `insert into screening_v2.audit_events ... ;` at or after `from`, removed. */
function withoutAuditInsertAfter(body: string, from: string): string {
  const at = body.indexOf(from);
  expect(at, from).toBeGreaterThan(-1);
  const start = body.indexOf('insert into screening_v2.audit_events', at);
  const end = body.indexOf(');\n', start) + 3;
  expect(start).toBeGreaterThan(-1);
  return body.slice(0, start) + body.slice(end);
}

describe('0156 shape', () => {
  it('is the only 0156 migration and sets a short lock timeout before any DDL', () => {
    expect(readdirSync(migrations).filter((f) => f.startsWith('0156_'))).toEqual([FILE]);
    const lock = CODE.indexOf("set local lock_timeout = '10s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(CODE.search(/\balter table\b/));
  });

  it('is additive: no table, column, view or function is dropped, and the only constraint swap is the source CHECK', () => {
    expect(CODE).not.toMatch(/\bdrop (table|column|schema|function|view|index|trigger)\b/i);
    expect(CODE).not.toMatch(/\b(delete from|truncate)\b/i);
    expect(CODE).not.toMatch(/alter column/i);
    expect([...CODE.matchAll(/drop constraint if exists (\w+)/g)].map((m) => m[1])).toEqual(['chk_assessments_source']);
    expect(CODE).not.toMatch(/chk_audit_action/);
    expect(CODE).not.toMatch(/create table|add column/i);
  });

  it('declares exactly the five R1 status functions and the 0125 relabel, each SECURITY DEFINER with a pinned search_path', () => {
    const created = [...CODE.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]);
    expect(created).toEqual([...R1_FUNCTIONS, 'relabel_zero_answer_phone_engagement']);
    for (const name of created as string[]) {
      const body = bodyOf(SQL, name);
      expect(body, name).toContain('security definer');
      expect(body, name).toContain('set search_path = pg_catalog, screening_v2');
    }
  });

  it('keeps every function service_role only', () => {
    const revoke = /revoke all on function([\s\S]*?)from public, anon, authenticated;/.exec(CODE)![1]!;
    const grant = /grant execute on function([\s\S]*?)to service_role;/.exec(CODE)![1]!;
    for (const name of [...R1_FUNCTIONS, 'relabel_zero_answer_phone_engagement']) {
      expect(revoke, name).toContain(`screening_v2.${name}(`);
      expect(grant, name).toContain(`screening_v2.${name}(`);
    }
    expect(CODE).not.toMatch(/grant [^;]* to (anon|authenticated|public)\b/i);
  });
});

describe('0156: the R1 status never touches the candidate status', () => {
  for (const name of R1_FUNCTIONS) {
    it(`${name} neither reads nor writes candidates.status`, () => {
      const body = bodyOf(SQL, name).replace(/^\s*--.*$/gm, '');
      expect(body).not.toMatch(/update screening_v2\.candidates/);
      expect(body).not.toMatch(/candidate_status_at_send/);
      expect(body).not.toMatch(/candidate_status_changed/);
      expect(body).not.toMatch(/\b(c|v_cand|cand)\.status\b/);
      expect(body).not.toMatch(/'cas_lost'|'status_changed_by_human'/);
      // The one candidate column any of them reads: the appeal block (unchanged rule).
      for (const m of body.matchAll(/select ([^;]*?) into \w+\s+from screening_v2\.candidates/g)) {
        expect(m[1]!.trim()).toBe('c.decision_use_blocked_at');
      }
      expect(body).not.toMatch(/from screening_v2\.candidates[^;]*for update/);
    });
  }

  it('writes no candidate row anywhere except the unchanged TA relabel', () => {
    const writes = [...CODE.matchAll(/update screening_v2\.candidates/g)];
    expect(writes).toHaveLength(1);
    expect(bodyOf(SQL, 'relabel_zero_answer_phone_engagement')).toContain('update screening_v2.candidates c');
  });

  it('sets the R1 status on the round: advanced at once, a 24 h pending reject, rejected at the close', () => {
    const apply = bodyOf(SQL, 'r1_apply_status_effect');
    expect(apply).toContain("v_write := 'advanced';");
    expect(apply).toContain("v_pending := p_now + interval '24 hours';");
    expect(apply).toContain("v_write := 'hold_flag';");
    expect(apply).toContain("v_write := 'flag_off';");
    expect(apply).toContain("v_write := 'decision_blocked';");
    expect(apply).toContain("v_write := 'round_not_final';");
    // Nothing retroactive: an effect already recorded for the assessment is answered, never re-applied.
    expect(apply).toMatch(/if v_round\.status_write_assessment_id is not distinct from p_assessment_id then\s+return jsonb_build_object\('status', 'already_applied'/);
    expect(apply.indexOf("'already_applied'")).toBeLessThan(apply.indexOf('auto_status_enabled'));
    const due = bodyOf(SQL, 'r1_apply_due_pending_rejects');
    expect(due).toMatch(/set status_write = 'rejected', status_written_at = p_now, updated_at = p_now/);
    for (const drop of ['auto_status_off', 'window_stale', 'round_not_final', 'decision_blocked']) {
      expect(due).toContain(`v_drop := '${drop}';`);
    }
    expect(due).toContain('perform screening_v2.r1_check_override_rate(p_now);');
  });

  it('audits every R1 status change on the round, as resource_update, inside the newest audit vocabulary', () => {
    for (const name of ['r1_apply_status_effect', 'r1_apply_due_pending_rejects']) {
      const inserts = [...bodyOf(SQL, name).matchAll(/insert into screening_v2\.audit_events[\s\S]*?\);\n/g)].map((m) => m[0]);
      expect(inserts.length, name).toBeGreaterThan(0);
      for (const insert of inserts) {
        expect(insert, name).toContain("'resource_update'");
        expect(insert, name).toContain("'interview_round'");
        expect(insert, name).toContain("'resource', 'r1_status'");
      }
    }
    const latest = read('0114_phone_outcome_integrity.sql');
    const list = /add constraint chk_audit_action check \(\s*action = any \(array\[([\s\S]*?)\]\)/.exec(latest)![1]!;
    const used = new Set([...CODE.matchAll(/'(resource_update|assessment_recorded|config_changed|screening_failed|candidate_status_changed)'/g)].map((m) => m[1]));
    for (const action of used) expect(list, action as string).toContain(`'${action}'`);
  });
});

describe('0156: lifted functions are their source text plus one marked hunk', () => {
  it('r1_attach_assessment is 0122 with only the superseded-reject audit moved to the round', () => {
    const now = withoutHunk(bodyOf(SQL, 'r1_attach_assessment'), 'R1-OWN-a');
    const before = withoutAuditInsertAfter(bodyOf(M0122, 'r1_attach_assessment'), "if v_round.status_write = 'pending_reject'");
    expect(squash(now)).toBe(squash(before));
  });

  it('r1_cancel_pending_reject is 0122 with only the cancel audit moved to the round', () => {
    const now = withoutHunk(bodyOf(SQL, 'r1_cancel_pending_reject'), 'R1-OWN-b');
    const before = withoutAuditInsertAfter(bodyOf(M0122, 'r1_cancel_pending_reject'), "set status_write = 'pending_reject_cancelled'");
    expect(squash(now)).toBe(squash(before));
    expect(bodyOf(SQL, 'r1_cancel_pending_reject')).toContain("(p_actor, 'recruiter', 'resource_update', 'interview_round', p_round_id::text,");
  });

  it('relabel_zero_answer_phone_engagement is 0125 plus only the R1 exclusion of the latest TA assessment', () => {
    const now = withoutHunk(bodyOf(SQL, 'relabel_zero_answer_phone_engagement'), 'R1-OWN-c');
    expect(squash(now)).toBe(squash(bodyOf(M0125, 'relabel_zero_answer_phone_engagement')));
    expect(bodyOf(SQL, 'relabel_zero_answer_phone_engagement')).toMatch(
      /not exists \(select 1 from screening_v2\.call_sessions rs\s+where rs\.id = l\.session_id and rs\.interview_round_id is not null\)/,
    );
  });
});

describe('0156: the override monitor counts R1-level overrides only', () => {
  const monitor = bodyOf(SQL, 'r1_check_override_rate');
  it('never reads the candidate, and counts HR cancels of pending R1 rejects', () => {
    expect(monitor).not.toMatch(/screening_v2\.candidates/);
    expect(monitor).toContain("count(*) filter (where w.status_write = 'pending_reject_cancelled')");
    expect(monitor).toContain("where r.status_write in ('rejected', 'pending_reject_cancelled')");
  });
  it('keeps the window, the threshold, the re-enable reset and the audited auto-disable', () => {
    expect(monitor).toContain('p_window integer default 20');
    expect(monitor).toContain('p_threshold_pct numeric default 10');
    expect(monitor).toContain('v_over * 100 > p_threshold_pct * v_n');
    expect(monitor).toContain('set auto_status_enabled = false, updated_by = null');
    expect(monitor).toMatch(/> coalesce\(v_settings\.override_window_reset_at, '-infinity'::timestamptz\)/);
    expect(monitor).toContain("'reason', 'override_rate_exceeded'");
  });
});

describe('0156: R1 results carry their own source tag', () => {
  it('admits r1 next to browser and phone, NOT VALID then VALIDATE', () => {
    expect(CODE).toMatch(/add constraint chk_assessments_source check \(\s*source in \('browser', 'phone', 'r1'\)\s*\) not valid;/);
    expect(CODE).toContain('validate constraint chk_assessments_source;');
  });

  it('backfills only the source tag of R1 rows, with the updated_at trigger held off for that UPDATE alone', () => {
    const block = /do \$\$\nbegin\n([\s\S]*?)\nend;\n\$\$;/.exec(CODE)![1]!;
    expect(block).toMatch(/^\s*execute 'alter table screening_v2\.assessments disable trigger trg_v2_assess_updated';/);
    expect(block.trim().endsWith("execute 'alter table screening_v2.assessments enable trigger trg_v2_assess_updated';")).toBe(true);
    const update = /update screening_v2\.assessments a\s+set ([\s\S]*?)\s+where ([\s\S]*?);/.exec(block)!;
    expect(update[1]).toBe("source = 'r1'");
    expect(squash(update[2]!)).toBe(squash(`a.source = 'browser'
     and a.raw ? 'r1'
     and exists (select 1 from screening_v2.call_sessions s
                  where s.id = a.session_id and s.interview_round_id is not null)`));
    expect([...CODE.matchAll(/update screening_v2\.assessments/g)]).toHaveLength(1);
  });

  it('agrees with the API: the scorer writes the tag and the export labels R1 rows', () => {
    expect(R1_ASSESSMENT_SOURCE).toBe('r1');
    expect(R1_SCORECARD_RECORD).toBe('r1_interview_scorecard');
    expect(R1_TRANSCRIPT_RECORD).toBe('r1_interview_transcript');
    const exportSrc = readFileSync(path.resolve(here, '../routes/export.ts'), 'utf8');
    expect(exportSrc).toContain("const R1_SOURCE = 'r1';");
  });

  it('every SQL reader of assessments.source compares it with phone only, so r1 reads as browser did', () => {
    const files = readdirSync(migrations).filter((f) => f.endsWith('.sql'));
    for (const file of files) {
      // 0156's own backfill filters on `browser` to WRITE the new tag; it reads nothing for a decision.
      const code = read(file).replace(/--[^\n]*/g, '').replace(/\ndo \$\$\nbegin\n\s*execute 'alter table screening_v2\.assessments disable trigger[\s\S]*?\nend;\n\$\$;/, '');
      expect(code, file).not.toMatch(/source\s*(=|<>|!=|is distinct from|is not distinct from)\s*'browser'/);
    }
  });
});

describe('0156 SQL test wiring', () => {
  it('the scorer suite proves the R1 own status and runs in CI', () => {
    const suite = readFileSync(path.join(root, 'app/supabase/tests/r1_scorer_assert.sql'), 'utf8');
    for (const label of [
      'R1 status never touches the candidate status',
      'a TA status change during an open pending reject does not drop it',
      'the monitor ignores TA status changes',
      'turning auto-status on changes no older round',
      'the backfill tagged only the source of the R1 row',
    ]) {
      expect(suite, label).toContain(label);
    }
    expect(readFileSync(path.join(root, 'scripts/supabase-test.sh'), 'utf8')).toContain('bash scripts/test-r1-scorer.sh');
  });

  it('proves the retake fixes and the relabel R1 case on real Postgres', () => {
    const suite = readFileSync(path.join(root, 'app/supabase/tests/r1_scorer_assert.sql'), 'utf8');
    for (const label of [
      'retake (a): Select, retake, Reject: the sweep after 24 h gives rejected',
      'retake (b): HR can cancel the pending reject a retake produced',
      'retake (c): after an executed reject, a retake that scores Select ends advanced',
    ]) {
      expect(suite, label).toContain(label);
    }
    const relabel = readFileSync(path.join(root, 'app/supabase/tests/phone_0125_relabel.sql'), 'utf8');
    expect(relabel).toContain("a newer R1 assessment must not block the TA relabel");
    expect(relabel).toMatch(/values \('r1', 36\), \('browser', 37\)/);
  });
});

describe('0156: nothing of an earlier decision carries over to a retake', () => {
  it('sets status_written_at to this decision’s own time and clears the old cancel stamps', () => {
    const apply = bodyOf(SQL, 'r1_apply_status_effect');
    expect(apply).toContain('status_written_at = v_written,');
    expect(apply).not.toMatch(/coalesce\(v_written, status_written_at\)/);
    expect(apply).toContain('pending_reject_cancelled_at = null,');
    expect(apply).toContain('pending_reject_cancelled_by = null,');
  });

  it('reads the appeal block FOR SHARE after the settings and the round (lock order)', () => {
    for (const name of ['r1_apply_status_effect', 'r1_apply_due_pending_rejects']) {
      const body = bodyOf(SQL, name).replace(/^\s*--.*$/gm, '');
      const read = body.indexOf('from screening_v2.candidates c where c.id = v_round.candidate_id');
      expect(read, name).toBeGreaterThan(-1);
      expect(body.slice(read, read + 120), name).toMatch(/^from screening_v2\.candidates c where c\.id = v_round\.candidate_id\s+for share;/);
      expect(body.indexOf('from screening_v2.r1_settings where singleton for update'), name).toBeLessThan(read);
      expect(body.indexOf('from screening_v2.interview_rounds where id ='), name).toBeLessThan(read);
    }
  });
});

describe('0156 production drift checks', () => {
  const script = readFileSync(path.join(root, 'scripts/verify-prod-function-drift.sh'), 'utf8').replace(/\r\n/g, '\n');
  const checks = [.../CHECKS=\(\n([\s\S]*?)\n\)/.exec(script)![1]!.matchAll(/^\s*"([^"|]+)\|([^"]+)"\s*$/gm)]
    .map((m) => ({ signature: m[1]!, token: m[2]! }));
  const EXPECTED: Record<string, string> = {
    r1_attach_assessment: '(uuid,uuid,uuid,text,numeric,boolean,jsonb,timestamptz)',
    r1_apply_status_effect: '(uuid,uuid,text,jsonb,timestamptz)',
    r1_check_override_rate: '(timestamptz,integer,numeric)',
    r1_apply_due_pending_rejects: '(timestamptz,integer)',
    r1_cancel_pending_reject: '(uuid,uuid,timestamptz)',
    relabel_zero_answer_phone_engagement: '(uuid,uuid,timestamptz)',
  };
  for (const [name, args] of Object.entries(EXPECTED)) {
    it(`${name}: its token is in the 0156 body and in no earlier body`, () => {
      const check = checks.find((c) => c.signature === `screening_v2.${name}${args}`);
      expect(check, name).toBeDefined();
      expect(check!.token).not.toContain("'");
      expect(bodyOf(SQL, name)).toContain(check!.token);
      const earlier = readdirSync(migrations).filter((f) => f.endsWith('.sql') && f < FILE);
      for (const file of earlier) {
        const sql = read(file);
        let from = 0;
        for (;;) {
          const start = sql.indexOf(`create or replace function screening_v2.${name}(`, from);
          if (start === -1) break;
          const end = sql.indexOf('\n$$;', start);
          expect(sql.slice(start, end), `${file} ${name}`).not.toContain(check!.token);
          from = end;
        }
      }
    });
  }
});
