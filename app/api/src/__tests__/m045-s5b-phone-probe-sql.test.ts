/**
 * Migration 0193 (M045 S5b): the phone part of the work probe, and the drift guards between its SQL
 * and the phone reads and sweeps it copies.
 *
 * Every phone key of work_probe_phone is a copy of the WHERE of one read or sweep. A copy that drifts
 * from its source is the probe's main risk (design 1C, "predicate drift"): a narrower copy leaves
 * phone work waiting for the safety net. So:
 *   - each SQL source is pinned to the migration that declares it NEWEST today; the moment a later
 *     migration redeclares it, this test fails and says which key to re-derive (and to re-run
 *     app/supabase/tests/m045_phone_probe_assert.sql);
 *   - the copied WHEREs are compared word for word with their source (only the variable names the
 *     copy must use differ, listed per key);
 *   - 0193 re-declares work_probe: its body must stay 0192's word for word except the one phone line,
 *     so when 0192 changes, this copy is re-derived from it (and the phone line re-applied);
 *   - the TypeScript the copies mirror (the due reader, the reconcile read, the knobs the API passes)
 *     is pinned too.
 * The behaviour (probe false => the real sweep changes nothing, true where it acts) is proven on real
 * Postgres by m045_phone_probe_assert.sql.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PHONE_RECONCILE_BOUNDS } from '../integrations/livekit-phone/reconciliation.js';
import { PHONE_RUNTIME_BOUNDS } from '../lib/phone-runtime/config.js';
import { PHONE_DUE_STATES } from '../lib/phone-runtime/read.js';
import { PHONE_BOUNDS, PHONE_LIVE_ATTEMPT_STATES } from '../lib/phone-screening/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const SRC = path.resolve(here, '..');
const FILE = '0193_m045_phone_probe.sql';

const lf = (s: string): string => s.replace(/\r\n/g, '\n');
const read = (f: string): string => lf(readFileSync(path.join(MIGRATIONS, f), 'utf8'));
const readSrc = (rel: string): string => lf(readFileSync(path.join(SRC, rel), 'utf8'));
const code = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const flat = (sql: string): string => code(sql).replace(/\s+/g, ' ').trim().toLowerCase();
const allFiles = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
/** For a word-for-word comparison: no whitespace at all. */
const norm = (text: string): string => text.replace(/\s+/g, '');

const SQL = read(FILE);
const CODE = flat(SQL);

/** The body of a function as declared (last) in a file (flattened), between its `as $$` and `$$`. */
function bodyIn(file: string, name: string): string {
  const text = flat(read(file));
  const start = text.lastIndexOf(`create or replace function screening_v2.${name}(`);
  if (start < 0) throw new Error(`${file} does not declare ${name}`);
  const open = text.indexOf('$$', start);
  const close = text.indexOf('$$', open + 2);
  return text.slice(open + 2, close);
}

/** The declaration header (name to `as $$`), flattened. */
function headerIn(file: string, name: string): string {
  const text = flat(read(file));
  const start = text.lastIndexOf(`create or replace function screening_v2.${name}(`);
  return text.slice(start, text.indexOf('$$', start));
}

const PHONE = bodyIn(FILE, 'work_probe_phone');

/** The slice of `text` from `from` (included) to `to` (excluded), or a failure naming the marker. */
function slice(text: string, from: string, to: string, label: string): string {
  const a = text.indexOf(from);
  if (a < 0) throw new Error(`${label}: start marker not found: ${from}`);
  const b = text.indexOf(to, a + from.length);
  if (b < 0) throw new Error(`${label}: end marker not found: ${to}`);
  return text.slice(a, b);
}

describe('0193: frame', () => {
  it('is the only migration with its number', () => {
    expect(allFiles().filter((f) => f.startsWith('0193_'))).toEqual([FILE]);
  });

  it('says to merge outside the calling window (migrations apply at merge); lock_timeout 10 s first, 2 s before the indexes; one PostgREST reload, last', () => {
    expect(SQL).toContain('MERGE OUTSIDE THE CALLING WINDOW, 09:00 TO 21:00 IST.');
    expect(SQL).toContain('fail fast under a 2 s lock timeout rather than stalling a live call for longer.');
    expect(CODE.startsWith("set local lock_timeout = '10s';")).toBe(true);
    const twoS = CODE.indexOf("set local lock_timeout = '2s';");
    expect(twoS).toBeGreaterThan(0);
    expect(CODE.indexOf('create index')).toBeGreaterThan(twoS);
    expect(CODE.endsWith("notify pgrst, 'reload schema';")).toBe(true);
    expect(CODE.split("notify pgrst, 'reload schema';").length - 1).toBe(1);
  });

  it('declares work_probe_phone, its dialable wrapper, release_phone_sweep and work_probe, five partial indexes, and nothing else', () => {
    const declared = [...CODE.matchAll(/create (?:or replace )?function screening_v2\.([a-z0-9_]+)\s*\(/g)].map((m) => m[1]);
    expect(declared).toEqual(['work_probe_phone', 'work_probe_phone_dialable', 'release_phone_sweep', 'work_probe']);
    for (const f of allFiles().filter((x) => x < FILE)) {
      expect(read(f), `${f} already declares work_probe_phone or release_phone_sweep`)
        .not.toMatch(/function screening_v2\.(work_probe_phone|release_phone_sweep)\b/);
    }
    expect([...CODE.matchAll(/create index if not exists ([a-z0-9_]+) on screening_v2\.([a-z0-9_]+)/g)].map((m) => `${m[2]}.${m[1]}`)).toEqual([
      'phone_engagements.idx_phone_engagements_session',
      'phone_engagements.idx_phone_engagements_bound_due',
      'phone_engagements.idx_phone_engagements_aborted_scored',
      'phone_engagements.idx_phone_engagements_completed_terminal',
      'call_sessions.idx_call_sessions_grace_timeout',
    ]);
    expect([...CODE.matchAll(/create (unique )?index[^;]*;/g)].every((m) => / where /.test(m[0]) && !m[1])).toBe(true);
    // No table, trigger, view or policy; no DDL change to anything else. release_phone_sweep's one
    // delete (a lease row of the caller's) is the only write in the file.
    const statements = CODE.replace(/'[^']*'/g, "''");
    expect(statements).not.toMatch(/\b(alter|drop|truncate|insert)\b/);
    expect(statements).not.toMatch(/\bupdate\b/);
    expect(CODE).not.toMatch(/create (table|trigger|view|policy|materialized)|\bdo \$/);
    expect([...statements.matchAll(/\bdelete from ([a-z0-9_.]+)/g)].map((m) => m[1])).toEqual(['screening_v2.phone_sweep_leases']);
  });

  it('work_probe_phone: STABLE, SECURITY DEFINER, search_path pinned, custom plans, service_role only, no row lock', () => {
    const header = headerIn(FILE, 'work_probe_phone');
    expect(header).toContain(' stable ');
    expect(header).toContain(' security definer ');
    expect(header).toContain('set search_path = pg_catalog, screening_v2');
    expect(header).toContain('set plan_cache_mode = force_custom_plan');
    expect(header).toContain('p_now timestamptz default now()');
    expect(CODE).toContain('revoke all on function screening_v2.work_probe_phone(timestamptz, jsonb) from public, anon, authenticated;');
    expect(CODE).toContain('grant execute on function screening_v2.work_probe_phone(timestamptz, jsonb) to service_role;');
    expect(PHONE).not.toMatch(/for (update|share|no key update|key share)/);
    expect(PHONE).not.toMatch(/\b(insert|update|delete)\b/);
  });

  it('work_probe_phone_dialable: phone_due_any under the default plan cache mode, STABLE, service_role only; asked only after the legacy read found a row', () => {
    const header = headerIn(FILE, 'work_probe_phone_dialable');
    expect(header).toContain(' stable ');
    expect(header).toContain(' security definer ');
    expect(header).toContain('set search_path = pg_catalog, screening_v2');
    expect(header).toContain('set plan_cache_mode = auto');
    expect(bodyIn(FILE, 'work_probe_phone_dialable').trim())
      .toBe('select screening_v2.phone_due_any(p_now, p_reconnect_backoff_seconds, p_exclude_phone_parsing);');
    expect(CODE).toContain('revoke all on function screening_v2.work_probe_phone_dialable(timestamptz, integer, boolean) from public, anon, authenticated;');
    expect(CODE).toContain('grant execute on function screening_v2.work_probe_phone_dialable(timestamptz, integer, boolean) to service_role;');
    expect(PHONE).toContain('if v_due and v_dialable and not v_gate then v_due := screening_v2.work_probe_phone_dialable(v_now, v_backoff, v_hold); end if;');
    // list_phone_due's due CTE is the legacy filters (so "none above" means "none there").
    const list = bodyIn('0186_m045_phone_due_read.sql', 'list_phone_due');
    expect(list).toContain("where e.terminal_at is null and e.state in ('eligible', 'reconnecting', 'scheduled')");
    expect(list).toContain("case when e.state = 'reconnecting' then e.updated_at <= p.reconnect_ceiling else e.next_eligible_at is null or e.next_eligible_at <= p_now end");
    expect(bodyIn('0186_m045_phone_due_read.sql', 'phone_due_row_dialable'))
      .toContain("(e.state <> 'scheduled' or exists ( select 1 from screening_v2.phone_appointments a where a.engagement_id = e.id and a.status in ('scheduled', 'confirmed') and a.starts_at <= p_now))");
  });

  it('release_phone_sweep: only the caller\'s own lease, service_role only', () => {
    const body = bodyIn(FILE, 'release_phone_sweep');
    expect(body).toContain('delete from screening_v2.phone_sweep_leases where sweep = p_sweep and owner = p_owner;');
    expect(headerIn(FILE, 'release_phone_sweep')).toContain(' security definer ');
    expect(CODE).toContain('revoke all on function screening_v2.release_phone_sweep(text, text) from public, anon, authenticated;');
    expect(CODE).toContain('grant execute on function screening_v2.release_phone_sweep(text, text) to service_role;');
  });
});

describe('0193: work_probe is 0192\'s, word for word, with the phone key filled', () => {
  it('the body: 0192\'s with exactly one line changed (re-derive this copy whenever 0192 changes)', () => {
    const phoneLine = "'phone', case when v_all or v_groups ? 'phone' then screening_v2.work_probe_phone(v_now, v_params) end,";
    const ours = bodyIn(FILE, 'work_probe');
    const theirs = bodyIn('0192_m045_work_probe.sql', 'work_probe');
    expect(theirs, '0192 no longer reserves the phone key').toContain("'phone', null,");
    expect(ours, '0193 must fill the phone key').toContain(phoneLine);
    expect(ours.replace(phoneLine, "'phone', null,"),
      '0192 changed: re-derive 0193\'s work_probe from 0192\'s newest body and re-apply the one phone line').toBe(theirs);
  });

  it('the declaration: the same header, grants and plan mode as 0192', () => {
    expect(headerIn(FILE, 'work_probe')).toBe(headerIn('0192_m045_work_probe.sql', 'work_probe'));
    expect(CODE).toContain('revoke all on function screening_v2.work_probe(timestamptz, jsonb) from public, anon, authenticated;');
    expect(CODE).toContain('grant execute on function screening_v2.work_probe(timestamptz, jsonb) to service_role;');
    // No migration after 0193 redeclares work_probe without re-deriving the phone line.
    const later = allFiles().filter((f) => f > FILE && /function screening_v2\.work_probe\s*\(/.test(read(f)));
    for (const f of later) expect(bodyIn(f, 'work_probe'), `${f} drops the phone key`).toContain('work_probe_phone(');
  });
});

// ── The coupling guard: each copied source is pinned to its newest declaration ─────────────

const SOURCES: Array<{ fn: string; file: string; drives: string }> = [
  { fn: 'phone_due_gate', file: '0186_m045_phone_due_read.sql', drives: 'control_present, halted, halt_reason, test_gate' },
  { fn: 'phone_due_any', file: '0186_m045_phone_due_read.sql', drives: 'due_exists (dialable mode)' },
  { fn: 'list_phone_due', file: '0251_phone_retry_slot.sql', drives: 'due_exists (the legacy copy mirrors its due CTE, unchanged by 0251; dialable mode reaches 0251 through phone_due_any)' },
  // 0256 (a candidate calls in) re-declares it from 0112 plus two marked blocks in the loop; the scan copied here is unchanged.
  // 0269 adds blocks behind the scan; the scan copied here is unchanged.
  { fn: 'reclaim_phone_attempt_leases', file: '0269_phone_no_quick_redial.sql', drives: 'expired_attempt_leases' },
  { fn: 'phone_answered_reclaim_grace', file: '0096_phone_live_call_protection.sql', drives: 'expired_attempt_leases (the grace)' },
  { fn: 'expire_phone_appointments', file: '0114_phone_outcome_integrity.sql', drives: 'appointments_overdue' },
  { fn: 'sweep_phone_day_rolled', file: '0045_phone_runtime_liveness.sql', drives: 'sweeps.dayroll' },
  { fn: 'sweep_phone_same_day_retry', file: '0095_phone_call_outcome_hygiene.sql', drives: 'sweeps.sameday' },
  { fn: 'phone_same_day_retry_delay', file: '0095_phone_call_outcome_hygiene.sql', drives: 'sweeps.sameday (the delay)' },
  { fn: 'sweep_phone_orphan_sessions', file: '0096_phone_live_call_protection.sql', drives: 'sweeps.orphansess' },
  { fn: 'sweep_phone_stranded_sessions', file: '0125_phone_recording_integrity.sql', drives: 'sweeps.stranded' },
  { fn: 'relabel_zero_answer_phone_engagement', file: '0156_r1_own_status.sql', drives: 'sweeps.stranded (the heal)' },
  // 0269 adds one line to the scan, and the same line to the probe.
  { fn: 'sweep_phone_stranded_recordings', file: '0269_phone_no_quick_redial.sql', drives: 'sweeps.recstrand' },
  // 0269 adds one line to the scan, and the same line to the in_progress arm of the probe.
  { fn: 'finalize_phone_partial_sessions', file: '0269_phone_no_quick_redial.sql', drives: 'sweeps.partialfin' },
  // 0269 adds one arm; the probe calls the function, it holds no copy.
  { fn: 'phone_attempt_score_suppression', file: '0269_phone_no_quick_redial.sql', drives: 'sweeps.partialfin (expired arm)' },
  { fn: 'claim_phone_sweep', file: '0045_phone_runtime_liveness.sql', drives: 'release_phone_sweep (the lease it hands back)' },
];

describe('0193: coupled to the phone reads and sweeps it copies', () => {
  for (const { fn, file, drives } of SOURCES) {
    it(`${fn}: still declared newest by ${file}`, () => {
      const declares = (f: string): boolean => new RegExp(`create\\s+or\\s+replace\\s+function\\s+screening_v2\\.${fn}\\s*\\(`, 'i').test(read(f));
      expect(declares(file), `${file} no longer declares ${fn}`).toBe(true);
      const later = allFiles().filter((f) => f > file && f !== FILE && declares(f));
      expect(later, `${fn} was redeclared: re-derive what work_probe_phone answers for ${drives} (0193) from the newest `
        + 'declaration, update this pin and re-run app/supabase/tests/m045_phone_probe_assert.sql').toEqual([]);
    });
  }
});

// ── The copied WHEREs, word for word ─────────────────────────────────────────────────────────

describe('0193: the copies', () => {
  const copy = (label: string, srcFile: string, fn: string, from: string, to: string, pFrom: string, pTo: string,
    subs: Array<[RegExp | string, string]>): void => {
    let src = slice(bodyIn(srcFile, fn), from, to, `${label} source`);
    for (const [a, b] of subs) src = src.split(a as string).join(b);
    const ours = slice(PHONE, pFrom, pTo, `${label} copy`);
    expect(norm(ours), `${label}: the copy drifted from ${fn} (${srcFile})`).toBe(norm(src));
  };

  it('reclaim_phone_attempt_leases: its scan (plus the implied lease_expires_at <= p_now bound)', () => {
    copy('reclaim', '0256_phone_inbound_screening.sql', 'reclaim_phone_attempt_leases',
      "from screening_v2.phone_call_attempts where state in", ' order by lease_expires_at asc',
      "from screening_v2.phone_call_attempts where state in", ');',
      [['and lease_expires_at is not null and', 'and lease_expires_at is not null and lease_expires_at <= v_now and'], ['p_now', 'v_now']]);
  });

  it('expire_phone_appointments: its scan and its wedge release (grace 900, as stores.ts passes it)', () => {
    copy('expire scan', '0114_phone_outcome_integrity.sql', 'expire_phone_appointments',
      'from screening_v2.phone_appointments where status in', ' order by ends_at asc',
      'from screening_v2.phone_appointments where status in', ') or exists',
      [['v_grace', 'v_exp_grace'], ['p_now', 'v_now']]);
    copy('expire wedge', '0114_phone_outcome_integrity.sql', 'expire_phone_appointments',
      "from screening_v2.phone_engagements e where e.state = 'scheduled'", ' order by e.updated_at asc',
      "from screening_v2.phone_engagements e where e.state = 'scheduled'", '); if v_full then',
      [['v_grace', 'v_exp_grace'], ['p_now', 'v_now']]);
    expect(readSrc('lib/phone-screening/stores.ts')).toContain('p_grace_seconds: input.graceSeconds ?? 900,');
    expect(PHONE).toContain('v_exp_grace constant integer := 900;');
  });

  it('day roll and same-day retry', () => {
    copy('dayroll', '0045_phone_runtime_liveness.sql', 'sweep_phone_day_rolled',
      "from screening_v2.phone_engagements e where e.state = 'awaiting_retry'", ' order by e.last_attempt_at',
      "from screening_v2.phone_engagements e where e.state = 'awaiting_retry' and e.terminal_at is null and screening_v2.phone_ist_date(v_now) >", '); v_sameday',
      [['p_now', 'v_now']]);
    copy('sameday', '0095_phone_call_outcome_hygiene.sql', 'sweep_phone_same_day_retry',
      "from screening_v2.phone_engagements e where e.state = 'awaiting_retry'", ' order by e.last_attempt_at asc',
      "from screening_v2.phone_engagements e where e.state = 'awaiting_retry' and e.terminal_at is null and e.last_attempt_at is not null", '); v_orphan',
      [['p_now', 'v_now']]);
  });

  it('orphan sessions (the API passes no grace: the function\'s 14400 s)', () => {
    copy('orphansess', '0096_phone_live_call_protection.sql', 'sweep_phone_orphan_sessions',
      'from screening_v2.call_sessions s where s.mode', ' order by s.started_at asc',
      'from screening_v2.call_sessions s where s.mode', '); v_stranded',
      [['v_grace', 'v_orphan_grace'], ['p_now', 'v_now']]);
    expect(flat(read('0096_phone_live_call_protection.sql'))).toContain('v_grace integer := greatest(900, least(coalesce(p_grace_seconds, 14400), 345600));');
    expect(readSrc('lib/phone-screening/stores.ts')).toContain('p_grace_seconds: input.graceSeconds ?? null,');
    expect(PHONE).toContain('v_orphan_grace constant integer := 14400;');
  });

  it('stranded: the stranded scan, the late completion scan and the heal scan (grace 900)', () => {
    copy('stranded scan', '0125_phone_recording_integrity.sql', 'sweep_phone_stranded_sessions',
      'from screening_v2.phone_engagements e join screening_v2.call_sessions s on s.id = e.session_id', ' order by e.updated_at asc',
      'from screening_v2.phone_engagements e join screening_v2.call_sessions s on s.id = e.session_id', ') or exists',
      [['v_grace', 'v_strand_grace'], ['p_now', 'v_now']]);
    copy('late completion', '0125_phone_recording_integrity.sql', 'sweep_phone_stranded_sessions',
      "from screening_v2.phone_engagements e where e.state = 'failed'", ' order by e.updated_at asc',
      "from screening_v2.phone_engagements e where e.state = 'failed'", '); if not v_stranded',
      [['p_now', 'v_now']]);
    copy('heal', '0125_phone_recording_integrity.sql', 'sweep_phone_stranded_sessions',
      "from screening_v2.phone_engagements e where e.state = 'completed'", ' order by e.terminal_at asc',
      "from screening_v2.phone_engagements e where e.state = 'completed'", '); end if; end if;',
      [['p_now', 'v_now']]);
    expect(bodyIn('0125_phone_recording_integrity.sql', 'sweep_phone_stranded_sessions'))
      .toContain("where c.key in ('phone_zero_answer_relabel_heal');");
    expect(PHONE).toContain("where c.key in ('phone_zero_answer_relabel_heal');");
    expect(flat(read('0125_phone_recording_integrity.sql'))).toContain('v_grace integer := greatest(60, least(coalesce(p_grace_seconds, 900), 86400));');
    // The API passes no grace to this sweep (stores.ts): the function's 900 s.
    const stores = readSrc('lib/phone-screening/stores.ts');
    const call = stores.slice(stores.indexOf("client.rpc('sweep_phone_stranded_sessions'"), stores.indexOf("client.rpc('sweep_phone_stranded_recordings'"));
    expect(call).not.toContain('p_grace_seconds');
    // The relabel's eligibility is the heal scan's (0156): completed, terminal, a session, latest phone/insufficient/0.
    const relabel = bodyIn('0156_r1_own_status.sql', 'relabel_zero_answer_phone_engagement');
    expect(relabel).toContain("or v_asm_source is distinct from 'phone' or v_asm_grade is distinct from 'insufficient' or v_asm_answered is distinct from 0 then");
  });

  it('stranded recordings (grace 7200) and partial finalize (the API\'s grace), both arms', () => {
    copy('recstrand', '0071_phone_persistence_finalization.sql', 'sweep_phone_stranded_recordings',
      'from screening_v2.call_sessions s where s.status', ' order by s.updated_at asc',
      'from screening_v2.call_sessions s where s.status', '); else',
      [['v_grace', 'v_rec_grace'], ['p_now', 'v_now']]);
    expect(readSrc('lib/phone-screening/stores.ts')).toContain('p_grace_seconds: input.graceSeconds ?? null,');
    const src = bodyIn('0125_phone_recording_integrity.sql', 'finalize_phone_partial_sessions');
    const where = slice(src, 'from screening_v2.call_sessions s join lateral', ' order by s.started_at asc', 'partial source')
      .split('v_grace').join('v_pf_grace').split('v_reconnect_hold').join("interval '30 minutes'").split('p_now').join('v_now');
    const arms = PHONE.slice(PHONE.indexOf('v_partial := exists ('), PHONE.indexOf('v_live := exists ('));
    const statusTest = "and ( s.status = 'in_progress' or (s.status = 'expired' and s.terminal_reason = 'grace_timeout' and screening_v2.phone_attempt_score_suppression(a.id) is null and not exists ( select 1 from screening_v2.phone_engagements we where we.id = a.engagement_id and we.state in ('opted_out','wrong_number')) and not exists ( select 1 from screening_v2.phone_call_events ev where ev.attempt_id = a.id and ev.event_type = 'candidate.opt_out') ) )";
    expect(norm(where)).toContain(norm(statusTest));
    // Each arm is the whole WHERE with its own half of the status test (compared without whitespace).
    const expiredTest = statusTest.replace("and ( s.status = 'in_progress' or ", 'and ').replace(/ \)$/, '');
    const inProgress = norm(where).replace(norm(statusTest), norm("and s.status = 'in_progress'"));
    const expired = norm(where).replace(norm(statusTest), norm(expiredTest));
    expect(inProgress).not.toBe(norm(where));
    expect(norm(arms)).toContain(inProgress);
    expect(norm(arms)).toContain(expired);
    expect(flat(read('0125_phone_recording_integrity.sql'))).toContain("v_reconnect_hold constant interval := interval '30 minutes';");
  });

  it('0269: the newest probe and the newest recording sweep still scan the same rows', () => {
    const f = '0269_phone_no_quick_redial.sql';
    const from = 'from screening_v2.call_sessions s where s.status';
    const sweep = slice(bodyIn(f, 'sweep_phone_stranded_recordings'), from, ' order by s.updated_at asc', 'sweep')
      .split('v_grace').join('v_rec_grace').split('p_now').join('v_now');
    expect(sweep).toContain('and not screening_v2.phone_drop_recording_waits(s.id, v_now)');
    expect(norm(slice(bodyIn(f, 'work_probe_phone'), from, '); else', 'probe'))).toBe(norm(sweep));
  });
});

// ── The TypeScript the copies mirror ───────────────────────────────────────────────────────

describe('0193: the TypeScript reads and knobs it mirrors', () => {
  it('the legacy due read (read.ts): due states, terminal_at, the clock filter, the reconnect ceiling, the M017 hold', () => {
    const reader = readSrc('lib/phone-runtime/read.ts');
    expect([...PHONE_DUE_STATES]).toEqual(['eligible', 'reconnecting', 'scheduled']);
    expect(PHONE).toContain("e.state in ('eligible', 'reconnecting', 'scheduled')");
    expect(reader).toContain(".is('terminal_at', null)");
    expect(reader).toContain("'state.eq.reconnecting,next_eligible_at.is.null,'");
    expect(reader).toContain('+ `next_eligible_at.lte.${isoInstant(nowIso)}`');
    expect(reader).toContain('Date.parse(isoInstant(nowIso)) - Math.floor(backoffSeconds) * 1_000,');
    expect(reader).toContain(".neq('ashby_application_links.intake_type', 'phone_parsing')");
    expect(PHONE).toContain("case when e.state = 'reconnecting' then e.updated_at <= v_now - make_interval(secs => v_backoff) else e.next_eligible_at is null or e.next_eligible_at <= v_now end");
    expect(PHONE).toContain("and (not v_hold or e.state = 'reconnecting' or l.intake_type <> 'phone_parsing')");
    // The pass's appointment gate (due-loop.ts): a scheduled row is offered once its live slot started.
    const pass = readSrc('lib/phone-runtime/due-loop.ts');
    expect(pass).toContain("if (!Number.isFinite(at) || options.now.getTime() < at) {");
    expect(readSrc('lib/phone-screening/read-stores.ts')).toContain(".in('status', [...PHONE_LIVE_APPOINTMENT_STATUSES])");
    expect(PHONE).toContain("and a.status in ('scheduled', 'confirmed') and a.starts_at <= v_now");
    // Under a test gate the pass reads the legacy read, narrowed to the gate's engagement.
    expect(pass).toContain('onlyEngagementId: testGate?.engagementId,');
    expect(pass).toContain('&& testGate === null;');
  });

  it('the reconcile read (livekit-phone/stores.ts) and its window', () => {
    const stores = readSrc('integrations/livekit-phone/stores.ts');
    for (const f of [".in('state', [...PHONE_LIVE_ATTEMPT_STATES])", ".lte('admitted_at', admittedBefore.toISOString())",
      ".gte('admitted_at', admittedAfter.toISOString())", ".gt('lease_expires_at', leaseHeldAt.toISOString())", 'phone_engagements!inner(state)']) {
      expect(stores, f).toContain(f);
    }
    expect([...PHONE_LIVE_ATTEMPT_STATES]).toEqual(['admitted', 'ringing', 'answered_unclassified', 'human', 'machine']);
    expect(PHONE_RECONCILE_BOUNDS.ringTimeoutMultiplier).toBe(2);
    expect(PHONE_RECONCILE_BOUNDS.minAgeSeconds).toEqual({ min: 60, max: 900 });
    expect(PHONE_RECONCILE_BOUNDS.lookbackSeconds).toEqual({ def: 21600, min: 900, max: 86400 });
    expect(PHONE_BOUNDS.ringTimeoutSeconds!.def * 2).toBe(90);
    expect(CODE).toContain("then (v_params ->> 'phone_reconcile_min_age_seconds')::numeric end, 90), 900))::integer;");
    expect(CODE).toContain("then (v_params ->> 'phone_reconcile_lookback_seconds')::numeric end, 21600), 86400))::integer;");
  });

  it('the five long-grace sweep keys are read only on the `full` probe (null otherwise); partialfin, due, reclaim, expire and live on every probe', () => {
    const full = PHONE.slice(PHONE.indexOf('if v_full then'), PHONE.indexOf('v_partial := exists ('));
    for (const v of ['v_dayroll := exists', 'v_sameday := exists', 'v_orphan := exists', 'v_stranded := exists', 'v_recstrand := exists']) {
      expect(full, v).toContain(v);
    }
    expect(full).toContain('else v_dayroll := null; v_sameday := null; v_orphan := null; v_stranded := null; v_recstrand := null; end if;');
    const before = PHONE.slice(0, PHONE.indexOf('if v_full then'));
    for (const v of ['v_due := exists', 'v_reclaim := exists', 'v_expire := exists']) expect(before, v).toContain(v);
    expect(PHONE.slice(PHONE.indexOf('end if; v_partial := exists'))).toContain('v_live := exists');
  });

  it('the knobs\' defaults are the API\'s defaults', () => {
    expect(PHONE_BOUNDS.reconnectBackoffSeconds!.def).toBe(120);
    expect(PHONE_RUNTIME_BOUNDS.partialFinalizeGraceSec).toEqual({ def: 180, min: 30, max: 7200 });
    expect(CODE).toContain("then floor((v_params ->> 'phone_reconnect_backoff_seconds')::numeric) end, 120), 86400))::integer;");
    expect(CODE).toContain("v_pf_grace integer := greatest(30, least(coalesce(case when jsonb_typeof(v_params -> 'phone_partial_finalize_grace_seconds') = 'number'");
    // What the runtime sends (runtime.ts).
    const runtime = readSrc('lib/phone-runtime/runtime.ts');
    for (const k of ['phone_due_dialable', 'phone_exclude_phone_parsing', 'phone_reconnect_backoff_seconds',
      'phone_partial_finalize_grace_seconds', 'phone_reconcile_min_age_seconds', 'phone_reconcile_lookback_seconds']) {
      expect(runtime, k).toContain(`${k}:`);
      expect(CODE, k).toContain(`'${k}'`);
    }
  });
});
