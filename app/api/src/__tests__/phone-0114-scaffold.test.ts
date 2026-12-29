/**
 * 0114 (PR-C) scaffold, §1 constraints and suite wiring — C0 of M009/S03.
 *
 * 0114 is ONE migration in numbered sections, each filled by exactly one task
 * between its own BEGIN/END markers. These tests pin the frame every other
 * task builds on:
 *
 *   - the migration is registered NEWEST-FIRST in PHONE_MIGRATIONS, so every
 *     extractor reads 0114's bodies and CHECK lists, not 0113's;
 *   - the §1..§8 markers exist once each, in order, and nothing lives
 *     outside them except the header, the lock timeout and the final notify;
 *   - §1's two CHECKs are LIFTED (byte-identical to the newest prior list)
 *     plus only the stated members, NOT VALID then VALIDATE — a retyped list
 *     that silently dropped a member is the failure this pattern invites;
 *   - the policy suite has one block per section, before the verdict, with
 *     the unhalted phone-control assertion after the last block.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MIGRATION_0114,
  MIGRATION_0114_PATH,
  PHONE_MIGRATIONS,
  RPC_NAMES,
  checkMembers,
} from './support/phone-migration.js';
import { columnChanges, functionChanges, harmless, namedChanges, tableChanges } from './support/migration-touch-cases.js';
import {
  declaredFunctions, laterTouches, migrationFiles, unregisteredRedeclarations, unreviewedTouches,
} from './support/migration-touches.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(HERE, '../../../supabase/migrations');
const POLICY_TESTS = path.resolve(HERE, '../../../supabase/tests/policy_tests.sql');

const lf = (s: string) => s.replace(/\r\n/g, '\n');
const SQL = lf(MIGRATION_0114);
const stripComments = (s: string) => s.replace(/--[^\n]*/g, '');
const literals = (s: string) => [...stripComments(s).matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]);

const FILE = '0114_phone_outcome_integrity.sql';
const REGISTERED = PHONE_MIGRATIONS.map((m) => m.name);
/**
 * Registered migrations after 0114 and what each declares: the phone bodies that 0114 does not know
 * (the call routing of 0208, the dial limit of 0199, the hang-up cap of 0195, the booking of 0246 ..).
 */
const LATER_PHONE = PHONE_MIGRATIONS.filter((m) => m.name > '0114').map((m) => ({
  file: migrationFiles().find((f) => f.startsWith(`${m.name}_`))!,
  functions: declaredFunctions(m.sql),
}));
/** `{ file: touches }` of later migrations that touch one of those bodies and are not registered. */
function touchesOfLaterPhone(madeUp: Record<string, string> = {}): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const { file, functions } of LATER_PHONE) {
    for (const [name, touches] of Object.entries(laterTouches(file, { functions }, madeUp))) {
      if (!REGISTERED.includes(name.slice(0, 4))) out[name] = [...new Set([...(out[name] ?? []), ...touches])].sort();
    }
  }
  return out;
}
/** Every phone body the extractors can read from 0114 or an older registered migration. */
const PHONE_FUNCTIONS = [
  ...new Set(PHONE_MIGRATIONS.filter((m) => m.name <= '0114').flatMap((m) => declaredFunctions(m.sql))),
];
const NAMES: Record<string, string> = {
  chk_phone_call_attempts_outcome: 'phone_call_attempts',
  chk_audit_action: 'audit_events',
  chk_assessments_evidence_grade: 'assessments',
  chk_assessments_evidence_reason: 'assessments',
  chk_assessments_evidence_shape: 'assessments',
  chk_assessments_evidence_counts: 'assessments',
  trg_phone_control_direct_write_audit: 'phone_control',
  idx_assessments_evidence_insufficient: 'assessments',
  // The lists that phone-screening-vocabulary.test.ts compares with the TypeScript.
  chk_phone_engagements_state: 'phone_engagements',
  chk_phone_engagements_terminal: 'phone_engagements',
  chk_phone_call_attempts_state: 'phone_call_attempts',
  chk_phone_call_attempts_kind: 'phone_call_attempts',
  chk_phone_call_attempts_prior_state: 'phone_call_attempts',
  chk_phone_suppressions_reason: 'phone_suppressions',
  chk_phone_suppressions_source: 'phone_suppressions',
  chk_phone_appointments_status: 'phone_appointments',
  chk_phone_appointments_source: 'phone_appointments',
  chk_phone_call_events_source: 'phone_call_events',
  chk_phone_call_events_ignored_reason: 'phone_call_events',
};
const COLUMNS = [
  'assessments.evidence_grade', 'assessments.evidence_reason', 'assessments.evidence_answered', 'assessments.evidence_planned',
];
/**
 * Later migrations that really touch one of these, each with the reason why 0114's claims still hold.
 * Any other later migration needs no entry: support/migration-touches.ts reads it and finds nothing.
 * The shape of phone_call_attempts itself is guarded in phone-0125-scaffold.test.ts.
 */
const PROTECTED = {
  relations: ['phone_identity_hold_releases'],
  shapes: ['phone_control'],
  functions: PHONE_FUNCTIONS,
  names: Object.entries(NAMES).map(([name, table]) => `${table}.${name}`),
  columns: COLUMNS,
};
const REVIEWED: Record<string, string> = {
  '0118_r1_browser_ready_livekit_host.sql': 'two voice-worker lease functions, not a phone body these extractors read',
  '0125_phone_recording_integrity.sql': 'registered: lifts finalize, the transition trigger and the stranded sweep from 0114',
  '0128_r1_twenty_minute_roleplay.sql': 'drops two CHECKs by definition, on interview_rounds and r1_settings only',
  '0130_ashby_phone_parsing_intake.sql': 'registered: lifts admit and ensure from 0114',
  '0132_phone_fleet_daily_cap_250.sql': 'only the constant phone_max_daily_dials(), which no extractor reads (phone-0132-daily-cap.test.ts)',
  '0135_phone_fleet_daily_cap_500.sql': 'only the constant phone_max_daily_dials(), as 0132',
  '0168_phone_interest_check.sql': 'registered: lifts apply_phone_event from 0114 plus two marked blocks (phone-interest-migration.test.ts)',
  '0170_phone_fleet_daily_cap_1000.sql': 'only the constant phone_max_daily_dials(), as 0132',
  '0190_impact_application_facts.sql': 'its functions, run by an operator and not by the migration, put dirty-mark triggers on the tables impact_facts_sources() lists; they change no column, row or function (impact-facts-migration.test.ts)',
  '0195_phone_pre_consent_hangup_cap.sql': 'registered: lifts apply_phone_event from 0168 plus two marked blocks (phone-hangup-cap-migration.test.ts)',
  '0199_phone_dial_limit.sql': 'registered: lifts admit from 0130 plus two marked hunks (phone-dial-limit-migration.test.ts)',
  '0204_ashby_thin_scorecard_backfill.sql': 'only the comment on assessments.evidence_grade',
  '0208_phone_routing_lanes.sql': 'registered: lifts admit and ensure plus marked hunks (phone-routing-migration.test.ts)',
  '0212_ashby_tag_new_application.sql': 'registered: lifts ensure from 0208 plus two marked hunks (ashby-tag-new-application-migration.test.ts)',
  '0215_phone_jd_1500.sql': 'registered: re-declares get_phone_assessment_state (phone-jd-1500-migration.test.ts)',
  '0246_whatsapp_book_call.sql': 'registered: lifts schedule_phone_appointment plus one marked hunk (whatsapp-book-migration.test.ts)',
  '0252_phone_rejections.sql': 'registered: lifts apply_phone_event from 0195 plus three marked hunks (m064-rejections-migration.test.ts)',
  '0254_phone_opt_out_before_consent.sql': 'registered: lifts apply_phone_event from 0252 plus marked hunks',
  '0255_phone_put_back_slot.sql': 'registered: lifts abandon_phone_attempt_infra plus one marked hunk (phone-put-back-slot-migration.test.ts)',
  '0256_phone_inbound_screening.sql': 'registered: lifts apply_phone_event, admit, ensure and the lease sweep plus marked blocks, and widens the attempt kind CHECK (support/m065-inbound-hunks.ts)',
  '0257_phone_inbound_requests.sql': 'registered: lifts schedule_phone_appointment, request_phone_rescreen and confirm_candidate_voice_callback plus marked blocks (m065-requests-migration.test.ts)',
  '0265_phone_inbound_own_time.sql': 'registered: lifts schedule_phone_appointment (0257) plus marked blocks; the grant is the one from before (m065-own-time.test.ts)',
  '0266_phone_inbound_own_time_confirm.sql': 'registered: lifts confirm_candidate_voice_callback (0257) plus marked blocks; the grant is the one from before (m065-own-time.test.ts)',
  '0268_whatsapp_ask_for_call.sql': 'registered: lifts admit (0256) and request_phone_rescreen (0257) plus marked hunks, and widens the cycle number CHECK (whatsapp-asked-call.test.ts)',
  '0262_closed_rights_bounded_deletes.sql': 'closes functions to the public role and gives the server its own right, function by function; no body, column or row of these objects changes (closed_rights_assert.sql)',
  '0269_phone_no_quick_redial.sql': 'registered: nineteen bodies, each its newest one plus blocks marked `0269 drop rule` (m069-drop-rule-migration.test.ts)',
};

/** Later migrations that touch a phone body declared after 0114 and are not registered, each with the reason. */
const LATER_NOT_REGISTERED: Record<string, string> = {
  '0128_r1_twenty_minute_roleplay.sql': REVIEWED['0128_r1_twenty_minute_roleplay.sql'],
  '0144_r1_meet_public_import.sql': 'the profile claim of 0130, read by r1-meet-public-import-migration.test.ts and never through the extractors',
  '0152_ashby_ai_interview_mappings.sql': 'the profile claim again, as 0144',
  '0156_r1_own_status.sql': 'the relabel of 0125, read by r1-0156-migration.test.ts and never through the extractors',
  '0190_impact_application_facts.sql': REVIEWED['0190_impact_application_facts.sql'],
  '0216_whatsapp.sql': 'lifts phone_route_admit and phone_due_row_dialable from 0208 plus marked hunks (whatsapp-migration.test.ts); the extractors still read the 0208 bodies',
  '0258_phone_inbound_server.sql': 'gives the two hooks of 0256, phone_inbound_server_take and phone_inbound_server_release, their bodies; no other phone body changes and no extractor reads these two (m065-inbound-server-migration.test.ts)',
  '0260_whatsapp_natural_chat.sql': 'lifts whatsapp_record_inbound and whatsapp_book_gate from 0246 plus marked hunks (whatsapp-natural-migration.test.ts); no body of the dialler changes',
  '0261_whatsapp_natural_times.sql': 'lifts whatsapp_book_ask and phone_whatsapp_gate from 0246 and whatsapp_book_gate from 0260 plus marked hunks (whatsapp-natural-times-migration.test.ts); no extractor reads them',
  '0262_closed_rights_bounded_deletes.sql': REVIEWED['0262_closed_rights_bounded_deletes.sql'],
  '0264_whatsapp_source_judge_2.sql': 'lifts whatsapp_book_answer from 0246 plus marked hunks (whatsapp-source-judge-2-migration.test.ts); no body of the dialler changes',
  '0270_whatsapp_call_followups.sql': 'lifts whatsapp_tap_followups from 0269 plus one marked block (whatsapp-call-followups-migration.test.ts); no body of the dialler changes',
  '0271_whatsapp_jobs_cancel.sql': 'chat only: five bodies of natural chat plus marked blocks, and new helpers; it calls bodies of the phone lane and re-declares none (whatsapp-jobs-cancel-migration.test.ts)',
};

const NEW_AUDIT_ACTIONS = [
  'phone_engagement_late_completed',
  'phone_scheduled_engagement_released',
  'phone_identity_hold_release',
  'phone_due_starved',
];

const AUDIT_RE =
  /add constraint chk_audit_action check \(\n {2}action = any \(array\[\n([\s\S]*?)\n {2}\]\)\n\) not valid;/;
const OUTCOME_RE =
  /add constraint chk_phone_call_attempts_outcome check \(\n([\s\S]*?)\)\)\n {2}not valid;/;

/** Every migration (sorted) that re-creates `re`, with its captured list text. */
function recreations(re: RegExp): { file: string; body: string }[] {
  const out: { file: string; body: string }[] = [];
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    const m = lf(readFileSync(path.join(MIGRATIONS, file), 'utf8')).match(re);
    if (m) out.push({ file, body: m[1] });
  }
  return out;
}

function section(n: number): string {
  const begin = `-- ==== 0114 §${n} BEGIN ====`;
  const end = `-- ==== 0114 §${n} END ====`;
  const b = SQL.indexOf(begin);
  const e = SQL.indexOf(end);
  if (b === -1 || e === -1 || e < b) throw new Error(`0114 §${n} markers missing or inverted`);
  return SQL.slice(b + begin.length, e);
}

describe('0114 registration', () => {
  it('sits behind 0130 (M017) and 0125 (M013 S02) in PHONE_MIGRATIONS, ahead of 0113 and 0112', () => {
    // 0125 lifts finalize and the engagement transition trigger FROM 0114,
    // and 0130 lifts admit and ensure FROM 0114, so both sit ahead of it;
    // 0114 stays directly behind them.
    const names = PHONE_MIGRATIONS.map((m) => m.name);
    // 0168 (the opening interest check) lifts apply_phone_event FROM 0114, and
    // 0195 (the pre-consent hang-up cap) lifts it again from 0168, so 0195 sits first.
    // 0199 (the dial limit) lifts admit_phone_attempt from 0130; 0208 (cold / warm routing) lifts
    // admit and ensure again from 0199 / 0130, so it sits first.
    // 0212 (one person on a new job) lifts ensure again from 0208, so it sits first.
    // 0215 (the 1,500-character job description) re-declares get_phone_assessment_state, so it sits first.
    // 0246 (WhatsApp call booking) re-declares schedule_phone_appointment and the appointment source CHECK, so it sits first.
    // 0252 (M064, the rejection rule) re-declares apply_phone_event, so it sits first.
    // 0254 (the opt-out said before consent) re-declares apply_phone_event, so it sits third.
    // 0255 (the put-back of a booked call) re-declares abandon_phone_attempt_infra, so it sits second.
    // 0256 (a candidate calls in) re-declares eight phone bodies plus marked blocks, so it sits first.
    // 0257 (requests on an inbound screening) re-declares three of these bodies plus marked blocks, so it sits first.
    // 0265 and 0266 (a caller's own time) re-declare schedule_phone_appointment and confirm_candidate_voice_callback from
    // 0257 plus marked blocks, so they sit first.
    // 0268 (a call the candidate asks for on WhatsApp) re-declares admit, the due row and the re-screen with marked places, so it sits first.
    // 0269 (no call straight back after a hang-up) re-declares several of these bodies plus marked blocks, so it sits first.
    expect(names[0]).toBe('0269');
    expect(names[1]).toBe('0268');
    expect(names[2]).toBe('0266');
    expect(names[3]).toBe('0265');
    expect(names[4]).toBe('0257');
    expect(names[5]).toBe('0256');
    expect(names[6]).toBe('0255');
    expect(names[7]).toBe('0254');
    expect(names[8]).toBe('0252');
    expect(names[9]).toBe('0246');
    expect(names[10]).toBe('0215');
    expect(names[11]).toBe('0212');
    expect(names[12]).toBe('0208');
    expect(names[13]).toBe('0199');
    expect(names[14]).toBe('0195');
    expect(names[15]).toBe('0168');
    expect(names[16]).toBe('0130');
    expect(names[17]).toBe('0125');
    expect(names[18]).toBe('0114');
    expect(names.indexOf('0114')).toBeLessThan(names.indexOf('0113'));
    expect(names.indexOf('0113')).toBeLessThan(names.indexOf('0112'));
    expect(names.filter((n) => n === '0114')).toHaveLength(1);
  });

  it('points at 0114_phone_outcome_integrity.sql; every later migration that touches what it declares is reviewed', () => {
    expect(path.basename(MIGRATION_0114_PATH)).toBe(FILE);
    expect(readdirSync(MIGRATIONS).filter((f) => f.startsWith('0114_'))).toEqual([FILE]);
    expect(PHONE_FUNCTIONS.length).toBeGreaterThanOrEqual(80);
    expect(PHONE_FUNCTIONS).toEqual(expect.arrayContaining([...RPC_NAMES]));
    expect(unreviewedTouches(FILE, PROTECTED, REVIEWED)).toEqual({});
  });

  it('a later migration that re-declares a phone body is registered in PHONE_MIGRATIONS, so the extractors read it', () => {
    const registered = PHONE_MIGRATIONS.map((m) => m.name);
    const notRead = [
      '0118_r1_browser_ready_livekit_host.sql',
      '0132_phone_fleet_daily_cap_250.sql',
      '0135_phone_fleet_daily_cap_500.sql',
      '0170_phone_fleet_daily_cap_1000.sql',
    ];
    expect(unregisteredRedeclarations(FILE, PHONE_FUNCTIONS, registered)).toEqual(notRead);
    const sql = 'create or replace function screening_v2.apply_phone_event(p jsonb) returns jsonb language sql as $$ select p $$;';
    expect(unregisteredRedeclarations(FILE, PHONE_FUNCTIONS, registered, { '9999_made_up.sql': sql })).toEqual([...notRead, '9999_made_up.sql']);
  });

  it('the phone bodies declared after 0114 are guarded too: a later migration that touches one is registered or named here', () => {
    expect(LATER_PHONE.map(({ file }) => file.slice(0, 4))).toEqual(REGISTERED.slice(0, REGISTERED.indexOf('0114')));
    expect(LATER_PHONE.flatMap(({ functions }) => functions)).toEqual(expect.arrayContaining([
      'phone_route_verdict', 'phone_route_admit', 'phone_due_row_dialable', 'phone_max_dials_per_cycle', 'phone_max_pre_consent_hangups',
    ]));
    expect(Object.keys(touchesOfLaterPhone()).sort()).toEqual(Object.keys(LATER_NOT_REGISTERED));
  });

  it.each([...new Set(LATER_PHONE.flatMap(({ functions }) => functions))])('a new migration that changes the later phone body %s is reported', (fn) => {
    for (const [form, sql] of functionChanges(fn)) {
      expect(Object.keys(touchesOfLaterPhone({ '9999_made_up.sql': sql })), form).toContain('9999_made_up.sql');
    }
  });

  it('a new migration that only calls the later phone bodies needs no entry', () => {
    const sql = harmless({ tables: ['phone_engagements'], functions: LATER_PHONE.flatMap(({ functions }) => functions) });
    expect(Object.keys(touchesOfLaterPhone({ '9999_made_up.sql': sql }))).not.toContain('9999_made_up.sql');
  });

  it.each([
    ...['phone_identity_hold_releases', 'phone_control'].flatMap((t) => tableChanges(t).map(([form, sql]) => [t, form, sql])),
    ...declaredFunctions(SQL).flatMap((f) => functionChanges(f).map(([form, sql]) => [f, form, sql])),
    ...Object.entries(NAMES).flatMap(([n, t]) => namedChanges(n, t).map(([form, sql]) => [n, form, sql])),
    ...COLUMNS.flatMap((c) => columnChanges(c).map(([form, sql]) => [c, form, sql])),
  ])('a new migration that changes %s is reported: %s', (_object, _form, sql) => {
    expect(unreviewedTouches(FILE, PROTECTED, REVIEWED, { '9999_made_up.sql': sql })).toHaveProperty(['9999_made_up.sql']);
  });

  it('a new migration that only reads and calls them needs no entry', () => {
    const sql = harmless({ tables: ['phone_identity_hold_releases', 'phone_control', 'assessments', 'phone_call_attempts'], functions: PHONE_FUNCTIONS });
    expect(unreviewedTouches(FILE, PROTECTED, REVIEWED, { '9999_made_up.sql': sql })).not.toHaveProperty(['9999_made_up.sql']);
  });
});

describe('0114 frame', () => {
  it('has each §1..§8 BEGIN/END marker exactly once, in order', () => {
    let last = -1;
    for (let n = 1; n <= 8; n += 1) {
      for (const kind of ['BEGIN', 'END']) {
        const marker = `-- ==== 0114 §${n} ${kind} ====`;
        expect(SQL.split(marker).length - 1, marker).toBe(1);
        const at = SQL.indexOf(marker);
        expect(at, marker).toBeGreaterThan(last);
        last = at;
      }
    }
  });

  it('sets a LOCAL lock_timeout before §1 and ends with the PostgREST reload', () => {
    const lock = SQL.indexOf("set local lock_timeout = '10s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(SQL.indexOf('-- ==== 0114 §1 BEGIN ===='));
    expect(SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
    expect(SQL.split("notify pgrst, 'reload schema';").length - 1).toBe(1);
  });

  it('carries no executable SQL outside the section markers except lock_timeout and notify', () => {
    let outside = SQL;
    for (let n = 1; n <= 8; n += 1) outside = outside.replace(section(n), '');
    const statements = stripComments(outside)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('-- ===='));
    expect(statements).toEqual([
      "set local lock_timeout = '10s';",
      "notify pgrst, 'reload schema';",
    ]);
  });

  it('§1 reads no machine clock (and §1 declares no function)', () => {
    const s1 = stripComments(section(1)).toLowerCase();
    expect(s1).not.toMatch(/\bnow\s*\(|clock_timestamp|current_timestamp|statement_timestamp|transaction_timestamp|localtimestamp/);
    expect(s1).not.toMatch(/create\s+or\s+replace\s+function/);
  });
});

describe('0114 §1a — chk_phone_call_attempts_outcome', () => {
  const all = recreations(OUTCOME_RE);

  it('0114 is the last re-creation, and its predecessor is 0095', () => {
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(all[all.length - 1].file).toBe('0114_phone_outcome_integrity.sql');
    expect(all[all.length - 2].file).toBe('0095_phone_call_outcome_hygiene.sql');
  });

  it('is the 0095 list LIFTED byte-for-byte plus only callback_deferred', () => {
    const prev = all[all.length - 2].body;
    const mine = all[all.length - 1].body;
    expect(mine.startsWith(prev.trimEnd())).toBe(true);
    const added = literals(mine.slice(prev.trimEnd().length));
    expect(added).toEqual(['callback_deferred']);
    expect(new Set(literals(mine))).toEqual(new Set([...literals(prev), 'callback_deferred']));
  });

  it('is what the newest-first extractor now reads (14 members, a superset of 0095)', () => {
    const members = checkMembers('chk_phone_call_attempts_outcome');
    expect(members).toContain('callback_deferred');
    expect(members).toContain('consent_failed');
    expect(members).toContain('abandoned_pre_disclosure');
    expect(members).toContain('declined');
    expect(members).toHaveLength(14);
  });

  it('is added NOT VALID, then VALIDATED, with its comment re-set', () => {
    const s1 = section(1);
    const add = s1.indexOf('add constraint chk_phone_call_attempts_outcome');
    const validate = s1.indexOf('validate constraint chk_phone_call_attempts_outcome');
    expect(add).toBeGreaterThan(s1.indexOf('drop constraint if exists chk_phone_call_attempts_outcome'));
    expect(validate).toBeGreaterThan(add);
    expect(s1.indexOf('comment on constraint chk_phone_call_attempts_outcome')).toBeGreaterThan(validate);
  });
});

describe('0114 §1b — chk_audit_action', () => {
  const all = recreations(AUDIT_RE);

  it('0114 is the LAST re-creation (what audit-vocabulary.test.ts reads), after 0102', () => {
    expect(all[all.length - 1].file).toBe('0114_phone_outcome_integrity.sql');
    expect(all[all.length - 2].file).toBe('0102_audit_resource_generate.sql');
  });

  it('is the 0102 list LIFTED byte-for-byte plus only the four 0114 actions', () => {
    const prev = all[all.length - 2].body;
    const mine = all[all.length - 1].body;
    expect(mine.startsWith(prev.trimEnd())).toBe(true);
    expect(literals(mine.slice(prev.trimEnd().length))).toEqual(NEW_AUDIT_ACTIONS);
  });

  it('is a strict SUPERSET of the previous list — no member dropped', () => {
    const prev = new Set(literals(all[all.length - 2].body));
    const mine = new Set(literals(all[all.length - 1].body));
    expect([...prev].filter((a) => !mine.has(a))).toEqual([]);
    expect([...mine].filter((a) => !prev.has(a)).sort()).toEqual([...NEW_AUDIT_ACTIONS].sort());
    expect(mine.size).toBe(prev.size + NEW_AUDIT_ACTIONS.length);
  });

  it('the audit-vocabulary parser reads the same set from 0114', () => {
    // The exact regex audit-vocabulary.test.ts uses, so 0114 cannot be
    // shaped in a way that test silently skips.
    const m = SQL.match(
      /add constraint chk_audit_action check \(\s*action = any \(array\[([\s\S]*?)\]\s*\)/,
    );
    expect(m).not.toBeNull();
    const parsed = new Set(
      [...m![1].replace(/--[^\n]*/g, '').matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1]),
    );
    expect(parsed).toEqual(new Set(literals(all[all.length - 1].body)));
  });

  it('is added NOT VALID, then VALIDATED, with its generation comment re-set to 0114', () => {
    const s1 = section(1);
    const add = s1.indexOf('add constraint chk_audit_action');
    const validate = s1.indexOf('validate constraint chk_audit_action');
    expect(add).toBeGreaterThan(s1.indexOf('drop constraint if exists chk_audit_action'));
    expect(validate).toBeGreaterThan(add);
    expect(s1).toContain("'Closed audit vocabulary through 0114.");
  });
});

describe('policy_tests.sql 0114 blocks', () => {
  const POL = lf(readFileSync(POLICY_TESTS, 'utf8'));
  const verdict = POL.indexOf('-- Verdict (includes all Phase 1 and Phase 2 WS-A tests above)');

  it('has each 0114-§1..§8 BEGIN/END marker exactly once, in order, before the verdict', () => {
    expect(verdict).toBeGreaterThan(-1);
    let last = POL.lastIndexOf("'0113-E4-repair");
    expect(last).toBeGreaterThan(-1);
    for (let n = 1; n <= 8; n += 1) {
      for (const kind of ['BEGIN', 'END']) {
        const marker = `-- ==== 0114-§${n} ${kind} ====`;
        expect(POL.split(marker).length - 1, marker).toBe(1);
        const at = POL.indexOf(marker);
        expect(at, marker).toBeGreaterThan(last);
        last = at;
      }
    }
    expect(verdict).toBeGreaterThan(last);
  });

  it('re-asserts the unhalted phone control AFTER the last 0114 block, as the last phone assertion', () => {
    const end8 = POL.indexOf('-- ==== 0114-§8 END ====');
    const unhalted = POL.indexOf(
      "'0114: the phone control singleton is present and NOT halted after every 0114 block'",
    );
    expect(unhalted).toBeGreaterThan(end8);
    expect(unhalted).toBeLessThan(verdict);
    expect(POL.slice(unhalted, verdict)).not.toMatch(/0114-§|perform screening_v2\.|select screening_v2\./);
  });
});
