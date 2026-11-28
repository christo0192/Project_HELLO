/**
 * Static guarantees for migration 0147 (M037 S08, the staged role-play's capacity). The behavioural
 * SQL assertions run in supabase-ci: app/supabase/tests/r1_staged_capacity_assert.sql (wired by
 * scripts/test-r1-foundation.sh: both holds, original-month re-pricing, counted versus uncounted
 * charges, repeat and rollback, live-session refusal, ACLs) and the races in
 * scripts/test-r1-concurrency.sh (activation against cancel/refund, two activations at once).
 * These checks keep the migration to exactly what it claims:
 *
 *   - every re-declared capacity function and the estimate view is its LATEST earlier definition
 *     VERBATIM except the listed hold-literal substitutions (applying them to the source must give
 *     the 0147 body byte for byte, LF-normalised), so 0131's concurrency limit and lock order, and
 *     0143's public booking rules, cannot drift silently;
 *   - no other function is re-declared, nothing is re-priced and the settings row is not touched
 *     by the migration itself (hold 65 stays until the paused activation);
 *   - r1_set_admission_hold is owner-only and takes its locks in the capacity writers' order.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.resolve(here, '../../../supabase/migrations');
const FILE = '0147_r1_staged_capacity.sql';
const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const read = (name: string): string => lf(readFileSync(path.join(migrations, name), 'utf8'));

const M0147 = read(FILE);
const stripComments = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const flat = (sql: string): string => stripComments(sql).replace(/\s+/g, ' ').trim();

function declaration(sql: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf('$$;', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + '$$;'.length);
}

function viewOf(sql: string, name: string): string {
  const anchor = `create or replace view screening_v2.${name}`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  return sql.slice(start, sql.indexOf(';\n', start) + 1);
}

/** The newest file below 0147 that declares `fn` (function) or `view`. */
function lastDefiner(anchor: string): string {
  const files = readdirSync(migrations).filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < FILE).sort();
  const definers = files.filter((f) => read(f).includes(anchor));
  expect(definers.length, anchor).toBeGreaterThan(0);
  return definers.at(-1)!;
}

const HOLD = 'v_settings.admission_hold_minutes';
type Sub = [old: string, replacement: string, count: number];

/** Each lifted body: its source migration and the ONLY edits 0147 makes to it. */
const LIFTED: { name: string; kind: 'function' | 'view'; source: string; subs: Sub[] }[] = [
  {
    name: 'r1_record_usage', kind: 'function', source: '0128_r1_twenty_minute_roleplay.sql',
    subs: [["(p_participant_kind <> 'preflight' and p_seconds>2190)",
      "(p_participant_kind <> 'preflight' and p_seconds>screening_v2.r1_usage_max_seconds())", 1]],
  },
  {
    name: 'v_webrtc_minutes_estimate', kind: 'view', source: '0128_r1_twenty_minute_roleplay.sql',
    subs: [['greatest(65, minutes)', 'greatest(screening_v2.r1_current_hold_minutes(), minutes)', 2]],
  },
  {
    name: 'r1_capacity_snapshot', kind: 'function', source: '0128_r1_twenty_minute_roleplay.sql',
    subs: [
      ['  c_hold constant numeric := 65;\n', '  c_hold numeric;\n', 1],
      ["  if not found then raise exception 'r1_settings row is missing'; end if;\n",
        "  if not found then raise exception 'r1_settings row is missing'; end if;\n"
        + `  c_hold := ${HOLD};\n`, 1],
    ],
  },
  {
    name: 'r1_refund_uncounted_charge', kind: 'function', source: '0128_r1_twenty_minute_roleplay.sql',
    subs: [
      ['declare v_round screening_v2.interview_rounds%rowtype;\n',
        'declare v_round screening_v2.interview_rounds%rowtype;\n'
        + '  v_hold numeric := screening_v2.r1_current_hold_minutes();\n', 1],
      ['minutes_used = greatest(0, minutes_used - 65)', 'minutes_used = greatest(0, minutes_used - v_hold)', 1],
      ['  return 65;\n', '  return v_hold;\n', 1],
    ],
  },
  {
    name: 'r1_send_round', kind: 'function', source: '0128_r1_twenty_minute_roleplay.sql',
    subs: [
      ['r1_capacity_snapshot(p_now, 65)', `r1_capacity_snapshot(p_now, ${HOLD})`, 1],
      ['p_created_by,65,v_month)', `p_created_by,${HOLD},v_month)`, 1],
      ['minutes_reserved=minutes_reserved+65,', `minutes_reserved=minutes_reserved+${HOLD},`, 1],
    ],
  },
  {
    name: 'r1_admit_attempt', kind: 'function', source: '0131_r1_concurrent_sessions.sql',
    subs: [
      ['case when v_fresh_charge then 0 else -65 end', `case when v_fresh_charge then 0 else -${HOLD} end`, 1],
      ['case when v_charge_month=v_month then 65 else 0 end', `case when v_charge_month=v_month then ${HOLD} else 0 end`, 1],
      ["       65)->>'admits'", `       ${HOLD})->>'admits'`, 1],
      ['minutes_used=minutes_used+65,', `minutes_used=minutes_used+${HOLD},`, 1],
    ],
  },
  {
    name: 'r1_transition_round', kind: 'function', source: '0128_r1_twenty_minute_roleplay.sql',
    subs: [['r1_capacity_snapshot(p_now, 65)', `r1_capacity_snapshot(p_now, ${HOLD})`, 1]],
  },
  {
    name: 'r1_meet_public_refusal', kind: 'function', source: '0143_r1_meet_public_bookings.sql',
    subs: [['r1_capacity_snapshot(p_now, 65)', `r1_capacity_snapshot(p_now, ${HOLD})`, 1]],
  },
  {
    name: 'r1_meet_public_capacity', kind: 'function', source: '0143_r1_meet_public_bookings.sql',
    subs: [['r1_capacity_snapshot(p_now, 65)', `r1_capacity_snapshot(p_now, ${HOLD})`, 1]],
  },
];

const bodyOf = (sql: string, item: (typeof LIFTED)[number]): string =>
  item.kind === 'view' ? viewOf(sql, item.name) : declaration(sql, item.name);
const anchorOf = (item: (typeof LIFTED)[number]): string =>
  item.kind === 'view'
    ? `create or replace view screening_v2.${item.name}`
    : `create or replace function screening_v2.${item.name}(`;

describe('migration 0147: frame', () => {
  it('is the only 0147 migration, carries the _r1_ infix, and leaves 0145 to M035', () => {
    const numbered = readdirSync(migrations).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    expect(numbered.filter((name) => name.startsWith('0147_'))).toEqual([FILE]);
    expect(FILE).toMatch(/^\d{4}_r1_/);
    expect(numbered.indexOf(FILE)).toBeGreaterThan(numbered.indexOf('0146_r1_meet_calendar_fencing.sql'));
  });

  it('opens with a LOCAL lock_timeout and ends by reloading the PostgREST schema', () => {
    expect(M0147.startsWith("set local lock_timeout = '10s';\n")).toBe(true);
    expect(M0147.endsWith("notify pgrst, 'reload schema';\n")).toBe(true);
  });

  it('declares exactly the lifted functions, two helpers, the activation and its guard, nothing else', () => {
    const declared = [...stripComments(M0147).matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]);
    expect(declared).toEqual([
      'r1_current_hold_minutes', 'r1_usage_max_seconds',
      ...LIFTED.filter((l) => l.kind === 'function').map((l) => l.name),
      'r1_set_admission_hold',
      'r1_guard_admission_hold_change',
    ]);
    expect([...stripComments(M0147).matchAll(/create or replace view screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]))
      .toEqual(['v_webrtc_minutes_estimate']);
    for (const untouched of ['r1_release_round_hold', 'r1_sweep_expired_rounds', 'r1_settle_attempt', 'r1_meet_create_round_from_public', 'r1_meet_create_round_from_ashby'])
      expect(stripComments(M0147), untouched).not.toMatch(new RegExp(`function\\s+screening_v2\\.${untouched}\\b`));
  });

  it('re-prices nothing and leaves the settings row alone: no top-level DML, no DO block, hold default 65', () => {
    const topLevel = stripComments(M0147).replace(/\$\$[\s\S]*?\$\$/g, '$$$$');
    expect(topLevel).not.toMatch(/^\s*(insert|update|delete|truncate|do)\b/im);
    expect(topLevel).not.toMatch(/alter\s+column/i);
    expect(topLevel).not.toMatch(/\bdrop\s+(table|column|view|function|index|policy|type)\b/i);
    // The one trigger drop is the guard's own drop-and-create (re-runnable).
    expect([...topLevel.matchAll(/drop trigger [^;]*;/gi)].map((m) => m[0])).toEqual([
      'drop trigger if exists trg_r1_settings_hold_guarded on screening_v2.r1_settings;',
    ]);
    const drops = [...topLevel.matchAll(/drop constraint (if exists )?([a-z0-9_]+)/g)].map((m) => `${m[1] ?? ''}${m[2]}`);
    expect(drops).toEqual([
      'if exists chk_r1_usage_event_bounds',
      'if exists chk_interview_round_held_minutes',
      'if exists chk_r1_settings_admission_hold_minutes',
    ]);
  });

  it('widens the three CHECKs to the staged values under their existing names', () => {
    const sql = flat(M0147);
    expect(sql).toContain("add constraint chk_r1_usage_event_bounds check ( (participant_kind = 'preflight' and seconds <= 15) or (participant_kind in ('candidate','agent','manual_test') and seconds <= 2490) );");
    expect(sql).toContain('add constraint chk_interview_round_held_minutes check (held_minutes in (0, 65, 85));');
    expect(sql).toContain('add constraint chk_r1_settings_admission_hold_minutes check (admission_hold_minutes in (65, 85));');
  });

  it('bounds legacy usage at 2190 and only the staged hold at 2490', () => {
    expect(flat(declaration(M0147, 'r1_usage_max_seconds'))).toContain(
      'select case when screening_v2.r1_current_hold_minutes() = 85 then 2490 else 2190 end;');
    expect(flat(declaration(M0147, 'r1_current_hold_minutes'))).toContain(
      'select coalesce((select s.admission_hold_minutes from screening_v2.r1_settings s where s.singleton), 65);');
  });
});

describe('migration 0147: every lifted body is its latest definition with only the hold literal replaced', () => {
  it.each(LIFTED.map((l): [string, (typeof LIFTED)[number]] => [l.name, l]))('%s', (_name, item) => {
    expect(lastDefiner(anchorOf(item))).toBe(item.source);
    let expected = bodyOf(read(item.source), item);
    for (const [old, replacement, count] of item.subs) {
      expect(expected.split(old).length - 1, old).toBe(count);
      expected = expected.split(old).join(replacement);
    }
    expect(bodyOf(M0147, item)).toBe(expected);
    // No hold or bound literal is left in the executable text.
    expect(stripComments(bodyOf(M0147, item))).not.toMatch(/\b(65|2190)\b/);
  });
});

describe('migration 0147: r1_set_admission_hold', () => {
  const body = flat(declaration(M0147, 'r1_set_admission_hold'));

  it('is security definer with a pinned search_path, and no API role may execute it', () => {
    expect(body).toContain('returns jsonb language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$');
    expect(flat(M0147)).toContain(
      'revoke all on function screening_v2.r1_set_admission_hold(integer, integer, timestamptz) from public, anon, authenticated, service_role;');
    expect(M0147).not.toMatch(/grant\s+execute\s+on\s+function\s+screening_v2\.r1_set_admission_hold/i);
  });

  it('takes settings, then the hold months in order, then the rounds in order, before any write', () => {
    const settings = body.indexOf('from screening_v2.r1_settings where singleton for update;');
    const months = body.indexOf('order by b.month_start for update;');
    const rounds = body.indexOf('order by r.id for update;');
    const firstWrite = body.indexOf('update screening_v2.');
    expect(settings).toBeGreaterThan(-1);
    expect(months).toBeGreaterThan(settings);
    expect(rounds).toBeGreaterThan(months);
    expect(firstWrite).toBeGreaterThan(rounds);
  });

  it('answers a repeated target as a no-op before any other check, then refuses conflicts, open admission and live calls', () => {
    const order = [
      "if v_settings.admission_hold_minutes = p_target_hold then return jsonb_build_object('status', 'ok', 'changed', false",
      "return jsonb_build_object('status', 'hold_conflict'",
      "if not v_settings.paused then return jsonb_build_object('status', 'not_paused'",
      "return jsonb_build_object('status', 'sessions_live'",
      "return jsonb_build_object('status', 'attempts_unsettled'",
      "return jsonb_build_object('status', 'meet_live'",
      'v_delta := p_target_hold - p_expected_hold;',
    ].map((needle) => {
      const at = body.indexOf(needle);
      expect(at, needle).toBeGreaterThan(-1);
      return at;
    });
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(body).toContain("s.status in ('created', 'waiting', 'in_progress')");
    expect(body).toContain("b.status in ('bot_joining', 'human_present', 'in_call')");
  });

  it('S08 review: refuses while a just-ended attempt holding an uncounted charge is unsettled', () => {
    // Re-priced before the worker's settle counts it, a session booked at the old hold would stay
    // at the new one (-20 per session on rollback). Only a recent end blocks: an orphan whose
    // outcome was never recorded is uncounted for good and must not block activation forever.
    expect(body).toContain('where a.outcome is null and r.held_minutes = 0 and r.charged_attempt_number > r.attempts_counted '
      + "and a.attempt_number > r.attempts_counted and coalesce(s.ended_at, s.updated_at) > p_now - interval '15 minutes';");
  });

  it('S08 review: the hold changes only through the activation; a direct UPDATE is refused by a guard trigger', () => {
    const sql = flat(M0147);
    expect(sql).toContain('create trigger trg_r1_settings_hold_guarded before update of admission_hold_minutes on screening_v2.r1_settings '
      + 'for each row when (new.admission_hold_minutes is distinct from old.admission_hold_minutes '
      + 'and new.admission_hold_minutes in (65, 85)) execute function screening_v2.r1_guard_admission_hold_change();');
    expect(flat(declaration(M0147, 'r1_guard_admission_hold_change'))).toContain(
      "if coalesce(current_setting('screening_v2.r1_hold_change', true), '') <> 'on' then raise exception");
    // The marker is set for the one settings UPDATE and cleared straight after it.
    const on = body.indexOf("perform set_config('screening_v2.r1_hold_change', 'on', true);");
    const update = body.indexOf('update screening_v2.r1_settings set admission_hold_minutes = p_target_hold');
    const off = body.indexOf("perform set_config('screening_v2.r1_hold_change', 'off', true);");
    expect(on).toBeGreaterThan(-1);
    expect(update).toBeGreaterThan(on);
    expect(off).toBeGreaterThan(update);
    expect(body.split("'screening_v2.r1_hold_change', 'on', true").length - 1).toBe(1);
    expect(sql).toContain('revoke all on function screening_v2.r1_guard_admission_hold_change() from public, anon, authenticated;');
  });

  it('re-prices holds and uncounted charges in their own month, never a counted charge or the allocation', () => {
    expect(body).toContain('set minutes_reserved = greatest(0, b.minutes_reserved + v_delta * h.n)');
    expect(body).toContain('update screening_v2.interview_rounds set held_minutes = p_target_hold where held_minutes = p_expected_hold;');
    expect(body).toContain('set minutes_used = greatest(0, b.minutes_used + v_delta * u.n)');
    expect(body).toContain('r.held_minutes = 0 and r.charged_attempt_number > r.attempts_counted and r.hold_month is not null');
    expect(body).not.toMatch(/monthly_cap_minutes\s*=/);
    expect(body).not.toMatch(/attempts_counted\s*=|charged_attempt_number\s*=|\bversion\s*=/);
    expect(body).toContain("'capacity_exhausted', not v_admits");
  });
});

describe('migration 0147: behavioural assertions are wired into CI', () => {
  const repo = (rel: string): string => lf(readFileSync(path.resolve(here, '../../../..', rel), 'utf8'));

  it('the full-chain runner executes the rolled-back assertion file, after the 0126 block', () => {
    const runner = repo('scripts/test-r1-foundation.sh');
    const at = runner.indexOf('"$TESTS/r1_staged_capacity_assert.sql"');
    expect(at).toBeGreaterThan(runner.indexOf('"$TESTS/r1_incomplete_attempts_assert.sql"'));
    const assertions = repo('app/supabase/tests/r1_staged_capacity_assert.sql');
    expect(assertions.startsWith('-- ')).toBe(true);
    expect(assertions).toMatch(/^begin;$/m);
    expect(assertions.trimEnd().split('\n').at(-1)).toBe('rollback;');
    for (const label of [
      '0147: activation refuses while admission is not paused',
      '0147: activation refuses while an R1 session is live, and changes nothing',
      '0147 activate: only the UNCOUNTED charge is re-priced (+20 once, not +40), in 2045-04',
      '0147 activate: asking again is a no-op, never a second +20',
      '0147 staged: a Send is refused when 85 does not fit, though 65 would',
      '0147 rollback: the uncounted charge in 2045-04 is back to its 65 price exactly',
      '0147 activate: exhaustion after re-pricing is reported, the allocation is not raised',
      '0147: activation refuses while a just-ended attempt is unsettled, and changes nothing',
      '0147: a direct UPDATE of the hold is refused by the guard, and the hold stays 65',
    ]) expect(assertions, label).toContain(label);
  });

  it('the isolated parallel-session harness races the hold change against cancels and itself', () => {
    const script = repo('scripts/test-r1-concurrency.sh');
    expect(script).toContain('"$TESTS/r1_staged_capacity_race_setup.sql"');
    expect(script).toContain("s08_race activate-vs-cancels 'cancel:ok cancel:ok hold:ok:true '");
    expect(script).toContain("s08_race two-rollbacks 'hold:ok:false hold:ok:true '");
    expect(script).toContain("s08_race two-activations 'hold:ok:false hold:ok:true '");
    expect(script).toContain("applying 0147 a second time (re-runnable)");
  });
});
