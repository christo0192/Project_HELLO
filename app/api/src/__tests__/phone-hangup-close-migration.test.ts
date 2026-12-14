/**
 * 0197 (the one-time close of waiting candidates already at or past the 0195
 * limit of pre-consent hang-ups in a row): structural pins.
 *
 * The file is one inline `do` block: no function, table, index, trigger or
 * constraint is created or changed. Every copy of the run rule is the 0195
 * CASE word for word; only rows that will close are locked; eligible rows go
 * eligible -> dialing -> abandoned_no_answer inside the block. The behaviour
 * runs on real Postgres: app/supabase/tests/phone_hangup_close_{setup,stage,
 * assert}.sql (supabase-ci job phone-hangup-close-test,
 * scripts/test-phone-hangup-close.sh).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { MIGRATION_0195 } from './support/phone-migration.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const FILE = '0197_phone_pre_consent_hangup_close.sql';
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const readRepo = (rel: string): string => lf(readFileSync(path.resolve(here, rel), 'utf8'));
/** SQL with `--` comments removed (no string literal in these files contains `--`). */
const stripComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const flat = (sql: string): string => stripComments(sql).replace(/\s+/g, ' ').trim().toLowerCase();

const RAW = readRepo(`../../../supabase/migrations/${FILE}`);
const SQL = flat(RAW);

/** Every run-rule CASE: from `case when a.state = 'abandoned'` to `end as cls`. */
const CASE_RE = /case when a\.state = 'abandoned' and a\.answered_at is null[\s\S]*?end as cls/g;
const cases = (sql: string): string[] => sql.match(CASE_RE) ?? [];

/** The locking statement: from `for r in` to `for update of e loop`. */
function lockingStatement(): string {
  const start = SQL.indexOf('for r in select');
  const end = SQL.indexOf('for update of e loop', start);
  if (start === -1 || end === -1) throw new Error('locking statement missing');
  return SQL.slice(start, end + 'for update of e loop'.length);
}

describe('0197: frame', () => {
  it('is the only migration with its number, and the newest phone close', () => {
    expect(readdirSync(MIGRATIONS).filter((f) => f.startsWith('0197_'))).toEqual([FILE]);
  });

  it('opens with a LOCAL lock_timeout of 10 s', () => {
    expect(SQL.startsWith("set local lock_timeout = '10s';")).toBe(true);
  });

  it('is exactly one inline do block after the lock_timeout', () => {
    expect(SQL.match(/\bdo \$hangclose\$/g)?.length).toBe(1);
    expect(SQL.endsWith('end $hangclose$;')).toBe(true);
  });

  it('declares no function and changes no schema object or grant', () => {
    expect(SQL).not.toMatch(/\bcreate\b/);
    expect(SQL).not.toMatch(/\balter\b/);
    expect(SQL).not.toMatch(/\bdrop\b/);
    expect(SQL).not.toMatch(/\bgrant\b/);
    expect(SQL).not.toMatch(/\brevoke\b/);
    expect(SQL).not.toMatch(/\btruncate\b/);
    expect(SQL).not.toMatch(/\bdelete\b/);
  });

  it('quotes no declaration or constraint pattern, comments included (raw-text readers)', () => {
    expect(RAW).not.toMatch(/function\s+screening_v2\./i);
    expect(RAW).not.toMatch(/add constraint/i);
    expect(RAW).not.toMatch(/admit_phone_attempt\s*\(/);
  });
});

describe('0197: the rule', () => {
  it('every copy of the run rule is the 0195 CASE word for word (three copies)', () => {
    const ref = cases(flat(lf(MIGRATION_0195)));
    expect(ref.length).toBe(1);
    const mine = cases(SQL);
    expect(mine.length).toBe(3);
    for (const c of mine) expect(c).toBe(ref[0]);
  });

  it('every copy counts the hang-ups after the newest attempt that ends the run', () => {
    const tail = "select count(*)::integer from prior where cls = 'count' and attempt_seq > "
      + "coalesce((select max(p.attempt_seq) from prior p where p.cls = 'end'), 0)";
    expect(SQL.split(tail).length - 1).toBe(2);
    expect(SQL).toContain("select count(*)::integer into v_run from prior where cls = 'count' and attempt_seq > "
      + "coalesce((select max(p.attempt_seq) from prior p where p.cls = 'end'), 0);");
  });

  it('reads the limit from the 0195 constant and does nothing on null or a non-positive value', () => {
    expect(SQL).toContain('v_limit integer := screening_v2.phone_max_pre_consent_hangups();');
    expect(SQL).toMatch(/if v_limit is null or v_limit <= 0 then raise notice [^;]*; return; end if;/);
    expect(SQL).not.toMatch(/>=\s*3\b/);
  });

  it('locks ONLY rows that will close: every exclusion and the run test are in the locking WHERE', () => {
    const lock = lockingStatement();
    expect(lock).toContain("where e.state in ('eligible','awaiting_retry')");
    expect(lock).toContain('and e.terminal_at is null');
    expect(lock).toContain('and e.session_id is null');
    expect(lock).toContain("and not exists (select 1 from screening_v2.phone_appointments ap "
      + "where ap.engagement_id = e.id and ap.status in ('scheduled','confirmed'))");
    expect(cases(lock).length).toBe(1);
    expect(lock).toContain('>= v_limit order by e.id for update of e loop');
    expect(SQL).not.toContain('skip locked');
    expect(SQL).not.toContain('nowait');
    expect(SQL).not.toContain('continue when');
  });

  it('rechecks the run under the lock before writing', () => {
    const loop = SQL.slice(SQL.indexOf('for update of e loop'));
    expect(loop.indexOf('into v_run')).toBeGreaterThan(-1);
    expect(loop.indexOf('into v_run')).toBeLessThan(loop.indexOf('update screening_v2.phone_engagements'));
    expect(loop).toContain('if v_run < v_limit then v_left := v_left + 1; else');
  });
});

describe('0197: the writes', () => {
  it('writes only phone_engagements (three updates) and the event ledger (one insert)', () => {
    expect(SQL.match(/\bfor update\b/g)?.length).toBe(1);
    expect([...SQL.matchAll(/(?<!for )\bupdate (\S+)/g)].map((m) => m[1])).toEqual([
      'screening_v2.phone_engagements',
      'screening_v2.phone_engagements',
      'screening_v2.phone_engagements',
    ]);
    expect([...SQL.matchAll(/\binsert into (\S+)/g)].map((m) => m[1])).toEqual([
      'screening_v2.phone_call_events',
    ]);
  });

  it('moves eligible rows along the one legal path, each step guarded by the state it leaves', () => {
    expect(SQL).toContain("if r.state = 'eligible' then update screening_v2.phone_engagements "
      + "set state = 'dialing', version = version + 1, updated_at = v_now where id = r.id and state = 'eligible';");
    expect(SQL).toContain("update screening_v2.phone_engagements set state = 'abandoned_no_answer', "
      + "state_reason = 'pre_consent_hangup_limit', terminal_at = v_now, updated_at = v_now "
      + "where id = r.id and state = 'dialing';");
    expect(SQL).toContain("else update screening_v2.phone_engagements set state = 'abandoned_no_answer', "
      + "state_reason = 'pre_consent_hangup_limit', terminal_at = v_now, version = version + 1, "
      + "updated_at = v_now where id = r.id and state = 'awaiting_retry';");
  });

  it('touches no other column: no epoch, session, budget, consent or next_eligible_at', () => {
    for (const col of ['epoch', 'session_id =', 'no_answer_attempts', 'reconnects_used', 'provider_failures',
      'next_eligible_at', 'consent_record_id', 'last_attempt_at', 'cycle_number', 'no_answer_limit']) {
      const sets = [...SQL.matchAll(/\bset ([^;]*?) where/g)].map((m) => m[1]);
      for (const s of sets) expect(s).not.toContain(col);
    }
  });

  it('raises unless each update hits exactly one row', () => {
    expect(SQL.split('get diagnostics v_n = row_count; if v_n <> 1 then raise exception').length - 1).toBe(2);
  });

  it('writes one attempt-less applied internal ledger row per closed engagement', () => {
    expect(SQL).toContain("('internal', 'hangupclose:' || r.id::text, r.id, null, null, "
      + "'engagement.hangup_limit_closed', v_now, true, null, "
      + "jsonb_build_object('prior_state', r.state, 'run', v_run, 'limit', v_limit, "
      + "'reason', 'pre_consent_hangup_limit'), v_now);");
    expect('engagement.hangup_limit_closed').toMatch(/^[a-z][a-z0-9_.]{1,63}$/);
    expect('hangupclose:00000000-0000-4000-8000-000000000000').toMatch(/^[A-Za-z0-9_.:-]{1,200}$/);
    expect(SQL).not.toContain('on conflict');
  });

  it('reports what it closed and what it left open', () => {
    expect(SQL).toMatch(/raise notice 'hangup close 0197: closed %, left open after recheck %, bound to a session %, '\s*'live appointment %, not waiting %, limit %'/);
  });
});

describe('0197: the real-Postgres test is wired', () => {
  const script = readRepo('../../../../scripts/test-phone-hangup-close.sh');
  const ci = readRepo('../../../../.github/workflows/supabase-ci.yml');

  it('the script targets 0197 and runs setup, four staged rounds, a lock round and the asserts', () => {
    expect(script).toContain('readonly MIGRATION="0197"');
    expect(script).toContain('run_sql phone_hangup_close_setup.sql');
    expect(script).toContain('for round in null 0 4; do');
    expect(script.split('run_sql phone_hangup_close_stage.sql').length - 1).toBe(2);
    expect(script).toContain("grep -q 'lock timeout'");
    expect(script).toContain('run_sql phone_hangup_close_assert.sql');
  });

  it('CI runs it in its own job and watches its path', () => {
    expect(ci).toContain('phone-hangup-close-test:');
    expect(ci).toContain('run: bash scripts/test-phone-hangup-close.sh');
    expect(ci.split("- 'scripts/test-phone-hangup-close.sh'").length - 1).toBe(2);
  });
});
