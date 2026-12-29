/**
 * 0244 (M058, the review priority of a TA-pending candidate): every list helper it lifts is the NEWEST declaration
 * byte for byte, apart from hunks marked `-- ▼ 0244` / `-- ▲ 0244`; a `-- was: <line>` inside a hunk is the one
 * line it replaces. Stripping the hunks (restoring each `was:` line) must give the source declaration back exactly.
 * The lifted sources, checked over every migration at build time:
 *   candidate_list_ta        <- 0198_candidate_ta_decision.sql
 *   candidate_list_where_sql <- 0227_candidate_bucket_filter.sql
 *   candidate_list_row_sql   <- 0218_candidate_lead_lane.sql
 * and no migration numbered between a source and 0244 declares them again (so a peer's re-declaration fails here).
 * Also pinned: the declared functions, one table and no extra index, no other table altered or written, the store's
 * advisory lock first and its stale rule, the allowlist roles (main and warm agents, never the cold one), nothing but
 * search_path set (no owner change, no extension, no custom setting: the migration role is not a superuser), the
 * filter's array form and nested CASE, and the grants.
 * Behaviour on real Postgres: app/supabase/tests/candidate_ta_priority_assert.sql (scripts/test-candidate-ta-priority.sh).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const read = (file: string): string => readFileSync(path.join(MIGRATIONS, file), 'utf8').replace(/\r\n/g, '\n');
const M0244_FILE = '0244_candidate_ta_priority.sql';
const M0244 = read(M0244_FILE);

/** Where each lifted function comes from (its newest declaration before 0244). */
const LIFTED: ReadonlyArray<readonly [name: string, file: string]> = [
  ['candidate_list_ta', '0198_candidate_ta_decision.sql'],
  ['candidate_list_where_sql', '0227_candidate_bucket_filter.sql'],
  ['candidate_list_row_sql', '0218_candidate_lead_lane.sql'],
];
const NEW_FUNCTIONS = [
  'candidate_ta_priority_band', 'candidate_ta_priority_bands', 'candidate_ta_priority_inputs', 'candidate_ta_priority_store',
];

function declaration(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function screening_v2.${name}(`);
  if (start < 0) throw new Error(`no declaration of ${name}`);
  const end = sql.indexOf('\n$$;\n', start);
  return sql.slice(start, end + 5);
}

/** Drop every 0244 hunk, putting its `was:` line (if any) back in its place. */
function strip(body: string): string {
  const out: string[] = [];
  let inHunk = false;
  for (const line of body.split('\n')) {
    const t = line.trim();
    if (t.startsWith('-- ▼ 0244')) {
      if (inHunk) throw new Error('nested 0244 hunk');
      inHunk = true;
    } else if (t.startsWith('-- ▲ 0244')) {
      if (!inHunk) throw new Error('unopened 0244 hunk');
      inHunk = false;
    } else if (!inHunk) {
      out.push(line);
    } else {
      const at = line.indexOf('-- was: ');
      if (at >= 0) out.push(line.slice(at + '-- was: '.length));
    }
  }
  if (inHunk) throw new Error('unclosed 0244 hunk');
  return out.join('\n');
}

/** The migration without its `--` comments (prose may say "drop" or "update"). */
const code = (sql: string): string => sql.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');
/** Everything outside the store's body (the store is the only place rows are written), comments left out. */
const outsideStore = (): string => code(M0244.replace(declaration(M0244, 'candidate_ta_priority_store'), ''));

describe('0244 TA priority: the lifted list helpers', () => {
  it.each(LIFTED)('%s is %s byte for byte once the 0244 hunks are stripped', (name, file) => {
    const lifted = declaration(M0244, name);
    expect(lifted).toContain('-- ▼ 0244');
    expect(strip(lifted)).toBe(declaration(read(file), name));
  });

  it.each(LIFTED)('%s: %s is its newest declaration before 0244 (no other migration re-declares it)', (name, file) => {
    const declaring = readdirSync(MIGRATIONS)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f !== M0244_FILE)
      .filter((f) => read(f).includes(`create or replace function screening_v2.${name}(`))
      .sort();
    expect(declaring.at(-1)).toBe(file);
    // And nothing numbered after 0244 declares it again (a later peer must lift from 0244).
    expect(declaring.filter((f) => f > M0244_FILE)).toEqual([]);
  });

  it('declares exactly the three lifted functions and the four new ones, each once', () => {
    const declared = [...M0244.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1]);
    expect([...declared].sort()).toEqual([...LIFTED.map(([n]) => n), ...NEW_FUNCTIONS].sort());
    expect(new Set(declared).size).toBe(declared.length);
    expect(M0244).not.toMatch(/create (or replace )?function screening_v2\.candidate_ta_priorities\(/);
  });

  it('the TA parse appends pending_<band> codes after the TA codes, refusing anything else', () => {
    const ta = declaration(M0244, 'candidate_list_ta');
    expect(ta).toContain("v_p := screening_v2.candidate_list_codes(p_query->'ta_priority', 3);");
    expect(ta).toContain("where t.x not in ('high', 'medium', 'low'))");
    expect(ta).toContain("array_agg('pending_' || t.x order by t.i)");
  });

  it('the facts filter: a nested CASE (no band read unless a priority is asked for) and the band list read once as an array', () => {
    const where = declaration(M0244, 'candidate_list_where_sql');
    expect(where).toContain("coalesce(case when f.ta_decision = ''pending'' then ");
    expect(where).toContain("(case when not ($29::text[] && array[''pending_high'', ''pending_medium'', ''pending_low'']::text[]) ");
    expect(where).toContain('else f.candidate_id = any (array(select p.candidate_id from screening_v2.candidate_ta_priorities p ');
    expect(where).toContain('pc.decision_use_blocked_at is null');
    expect(where).toContain("(''pending_'' || screening_v2.candidate_ta_priority_band(p.candidate_id)) = any($29::text[])");
    // Never a per-row band call on the facts, never a sublink under IN.
    expect(where).not.toContain('candidate_ta_priority_band(f.');
    expect(where).not.toMatch(/\bin \(select [^)]*candidate_ta_priorities/);
    // The cube branch is untouched.
    expect(where).toContain("v := v || '(cardinality($29::text[]) = 0)'::text;");
  });

  it('the row: ta_priority right after lead_lane, null unless TA pending and not decision-blocked', () => {
    const row = declaration(M0244, 'candidate_list_row_sql');
    expect(row).toContain("|| '''lead_lane'', screening_v2.candidate_lead_lane(c.id), '");
    expect(row).toContain("|| '''ta_priority'', case when c.decision_use_blocked_at is null and f.ta_decision = ''pending'' '");
    expect(row).toContain("|| 'then screening_v2.candidate_ta_priority_band(c.id) end)'");
  });
});

describe('0244 TA priority: the table, the reads and the store', () => {
  it('one new table with one primary key and no other index; RLS on; no policy', () => {
    expect(M0244.match(/create table if not exists/g)).toHaveLength(1);
    expect(M0244).toContain('create table if not exists screening_v2.candidate_ta_priorities (');
    expect(M0244).not.toMatch(/\bcreate (unique )?index\b/i);
    expect(M0244.match(/enable row level security/g)).toHaveLength(1);
    expect(M0244).not.toMatch(/\bcreate policy\b/i);
    expect(M0244).toContain('constraint pk_candidate_ta_priorities primary key (candidate_id, assessment_id)');
    expect(M0244).toContain('references screening_v2.candidates(id) on delete cascade');
  });

  it('the basis / percentile rule and the left trio', () => {
    expect(M0244).toContain("check (band_basis in ('relative', 'pooled', 'fixed'))");
    expect(M0244).toContain("check ((band_basis <> 'fixed') = (percentile is not null))");
    expect(M0244).toContain('band_at_left          text null');
    expect(M0244).toMatch(/\(left_pending_at is null\) = \(left_pending_as is null\)\s+and \(left_pending_at is null\) = \(band_at_left is null\)/);
  });

  it('alters no other table and writes rows only inside the store', () => {
    const alters = [...M0244.matchAll(/^\s*alter table ([\w.]+)/gim)].map((m) => m[1]);
    expect(alters).toEqual(['screening_v2.candidate_ta_priorities']);
    expect(M0244).toMatch(/alter table screening_v2\.candidate_ta_priorities enable row level security;/);
    const outside = outsideStore();
    expect(outside).not.toMatch(/\b(insert into|update screening_v2\.|delete from|truncate|drop)\b/i);
    expect(code(M0244)).not.toMatch(/\b(drop|truncate|delete from)\b/i);
    expect(M0244).not.toMatch(/\block table\b/i);
    expect(M0244).not.toMatch(/candidate_list_apply_v\d/);
    expect(M0244).toContain("set local lock_timeout = '10s';");
    expect(M0244.indexOf("set local lock_timeout = '10s';")).toBeLessThan(M0244.indexOf('create table'));
  });

  it('nothing needs more than the migration role (not a superuser)', () => {
    expect(M0244).not.toMatch(/\bowner to\b/i);
    expect(M0244).not.toMatch(/\bcreate extension\b/i);
    expect(M0244).not.toMatch(/\bset role\b|\bsecurity_barrier\b|\bsession_authorization\b/i);
    // Settings outside the store (the store's UPDATE ... SET lines are column writes, not settings) and its own clause.
    const sets = [...outsideStore().matchAll(/^\s*set ([a-z_.]+)\s*(?:=|to)/gim)].map((m) => m[1]!.toLowerCase());
    expect(sets.length).toBeGreaterThan(0);
    const storeHead = declaration(M0244, 'candidate_ta_priority_store').split('\nbegin\n')[0]!;
    expect([...storeHead.matchAll(/^\s*set ([a-z_.]+)\s*(?:=|to)/gim)].map((m) => m[1])).toEqual(['search_path']);
    for (const s of sets) expect(['local', 'search_path'], s).toContain(s);
    for (const name of NEW_FUNCTIONS) {
      expect(declaration(M0244, name), name).toContain('set search_path = pg_catalog, screening_v2\n');
    }
  });

  it('the store: the advisory lock is its first statement; latest worked out inside; stale counted; superseded cleared', () => {
    const store = declaration(M0244, 'candidate_ta_priority_store');
    const body = store.slice(store.indexOf('\nbegin\n') + '\nbegin\n'.length);
    const firstStatement = body.split('\n').map((l) => l.trim()).find((l) => l !== '' && !l.startsWith('--'));
    expect(firstStatement).toBe("perform pg_advisory_xact_lock(hashtextextended('screening_v2.candidate_ta_priority_store', 0));");
    expect(store).not.toMatch(/security definer/);
    expect(store).toContain("'stale', n_stale");
    expect(store).toContain('superseded_at = null');
    expect(store).toContain('where t.superseded_at is not null');
    expect(store).toContain('band_at_left = t.band');
    expect(store).toContain('t.left_pending_at is null');
    // The upsert never writes the left trio.
    const up = store.slice(store.indexOf('on conflict'), store.indexOf('returning'));
    expect(up).not.toMatch(/left_pending_at\s*=|left_pending_as\s*=|band_at_left\s*=/);
    for (const k of ['inserted', 'updated', 'unchanged', 'superseded', 'left', 'refused', 'stale']) {
      expect(store).toContain(`'${k}', `);
    }
  });

  it('the inputs: main and warm agents only (never the cold one), definer, never a rationale', () => {
    const inputs = declaration(M0244, 'candidate_ta_priority_inputs');
    expect(inputs).toContain('cross join lateral (values (m.role_id), (m.warm_role_id)) r(role_id)');
    expect(inputs).not.toContain('cold_role_id');
    expect(inputs).toMatch(/\nsecurity definer\n/);
    expect(inputs).toContain("'scorecard_version_no', v.version");
    expect(inputs).not.toMatch(/'rationale'|evidenceRefs/);
    expect(inputs).toContain("d.request_type in ('restrict', 'delete')");
    expect(inputs).toContain('c.decision_use_blocked_at is null');
    expect(M0244).toMatch(/NOT cold_role_id/);
  });

  it('the band helper is the list\'s latest-assessment rule and not a definer', () => {
    const band = declaration(M0244, 'candidate_ta_priority_band');
    expect(band).toContain('order by a.created_at desc, a.id asc');
    expect(band).toContain('s.interview_round_id is not null');
    expect(band).toContain('p.superseded_at is null');
    expect(band).not.toMatch(/security definer/);
  });

  it('the drift checks: each 0244 token is in its 0244 body and in no earlier body', () => {
    const drift = readFileSync(path.resolve(here, '../../../../scripts/verify-prod-function-drift.sh'), 'utf8')
      .replace(/\r\n/g, '\n');
    const checks: ReadonlyArray<readonly [sig: string, name: string, token: string, earlier: string | null]> = [
      ['screening_v2.candidate_list_row_sql()', 'candidate_list_row_sql', 'ta_priority', '0218_candidate_lead_lane.sql'],
      ['screening_v2.candidate_list_ta(jsonb)', 'candidate_list_ta', 'ta_priority', '0198_candidate_ta_decision.sql'],
      ['screening_v2.candidate_list_where_sql(text,text[],integer,boolean)', 'candidate_list_where_sql',
        'candidate_ta_priority_band', '0227_candidate_bucket_filter.sql'],
      ['screening_v2.candidate_ta_priority_store(text,jsonb,jsonb,jsonb)', 'candidate_ta_priority_store', 'left_pending_at', null],
    ];
    for (const [sig, name, token, earlier] of checks) {
      expect(drift).toContain(`  "${sig}|${token}"\n`);
      expect(declaration(M0244, name)).toContain(token);
      if (earlier) expect(declaration(read(earlier), name)).not.toContain(token);
    }
    // Appended at the end of the list; only 0245's five new-function checks follow (candidate-accent-scores-migration.test.ts),
    // then 0246's eight (WhatsApp call booking, whatsapp-book-migration.test.ts), then M064's five (0250 to 0253), 0254's one, 0255's one, 0256's thirty-one and 0257's thirteen.
    // then the six of Sources (M067).
    const list = drift.slice(drift.indexOf('CHECKS=(\n'), drift.indexOf('\n)\n', drift.indexOf('CHECKS=(\n')));
    const lines = list.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('"'));
    const at = lines.indexOf(`"${checks.at(-1)![0]}|${checks.at(-1)![2]}"`);
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 1).map((l) => /^"screening_v2\.([a-z0-9_]+)\(/.exec(l)?.[1]))
      .toEqual(['candidate_accent_recordings', 'candidate_accent_audio_inputs', 'candidate_accent_claim', 'candidate_accent_store',
        'candidate_accent_scores_read', 'schedule_phone_appointment', 'whatsapp_apply_action', 'whatsapp_record_inbound',
        'list_phone_wa_book_due', 'whatsapp_book_take', 'phone_whatsapp_gate', 'whatsapp_chat_settle', 'whatsapp_plan',
        'stamp_phone_attempt_dial', 'list_phone_due', 'apply_phone_event', 'phone_callback_digits', 'phone_callback_press',
        'apply_phone_event', 'abandon_phone_attempt_infra',
        'admit_phone_attempt', 'apply_phone_event', 'ensure_ashby_phone_engagement', 'phone_due_row_dialable',
        'phone_due_sibling_blocked', 'phone_engagement_reached_dials', 'reclaim_phone_attempt_leases', 'release_ashby_number_after_identity_mismatch',
        'phone_inbound_max_live', 'phone_inbound_postcall_hold', 'phone_inbound_unbridged_guard', 'phone_inbound_refusal_is_opt_out',
        'phone_inbound_reopen_closed', 'phone_inbound_mismatch_releases_number', 'phone_inbound_preconsent_next_at', 'phone_inbound_server_take',
        'phone_inbound_server_release', 'phone_inbound_pick_engagement', 'phone_inbound_capacity_full', 'phone_inbound_hour_full', 'phone_inbound_marker_hold',
        'phone_inbound_clear_marker', 'end_phone_inbound_attempt_unbridged', 'end_phone_inbound_attempt_for_call', 'open_phone_inbound_cycle',
        'phone_inbound_admit', 'phone_inbound_answer', 'phone_inbound_set_session', 'phone_inbound_mark_barrier',
        'phone_session_inbound_context', 'phone_inbound_orphan_read',
        'phone_callback_hangup', 'phone_callback_digits', 'phone_callback_report', 'phone_callback_press',
        'whatsapp_tap_press', 'partner_press_call_now', 'schedule_phone_appointment', 'request_phone_rescreen',
        'whatsapp_plan', 'confirm_candidate_voice_callback',
        // 0265 and 0266 (M065, a caller's own time): their lines stand after the re-declared bodies of 0257 (m065-own-time.test.ts)
        'schedule_phone_appointment', 'confirm_candidate_voice_callback',
        'phone_inbound_mark_bridged', 'phone_inbound_bot_lost', 'phone_inbound_guard_hold',
        'whatsapp_source_read_done', 'whatsapp_source_make_live', 'whatsapp_source_check_claim',
        'whatsapp_source_pages', 'whatsapp_source_for_thread', 'whatsapp_source_for_invite',
        // 0260 (M066, a natural WhatsApp chat): whatsapp-natural-migration.test.ts
        'whatsapp_record_inbound', 'whatsapp_natural_open_ask', 'whatsapp_natural_claim', 'whatsapp_natural_lexy_claim', 'whatsapp_natural_settle',
        'whatsapp_book_gate',
        // 0261 (M066, everyday times): whatsapp-natural-times-migration.test.ts
        'whatsapp_natural_pick', 'whatsapp_natural_route', 'whatsapp_natural_claim', 'whatsapp_natural_lexy_claim',
        'whatsapp_natural_settle', 'whatsapp_natural_hold_until', 'set_whatsapp_natural_part', 'set_whatsapp_natural_hinglish_switch',
        'whatsapp_natural_settle_led', 'whatsapp_chat_claim', 'whatsapp_lexy_chat_claim',
        'whatsapp_said_no', 'whatsapp_book_gate', 'whatsapp_natural_ack_code', 'whatsapp_book_ask', 'phone_whatsapp_gate',
        // 0264 (M067, Sources check 2): whatsapp-source-judge-2-migration.test.ts
        'whatsapp_source_judge_lock', 'whatsapp_source_judge_now', 'whatsapp_lifted_no_code', 'whatsapp_book_answer',
        // 0267 ("Call me now" only while a call can go out): whatsapp-offer-held-migration.test.ts
        'whatsapp_tap_offerable', 'whatsapp_tap_followups', 'whatsapp_chat_settle_tap',
        // 0268 (a call the candidate asks for on WhatsApp): whatsapp-asked-call.test.ts
        'whatsapp_ask_reply', 'phone_outbound_cycles', 'whatsapp_queue_reply', 'phone_whatsapp_gate', 'whatsapp_tap_press',
        'stamp_phone_attempt_dial', 'partner_press_call_now', 'request_phone_rescreen',
        // 0269 (no call straight back after a hang-up): m069-drop-rule-migration.test.ts
        'phone_drop_quick_percent', 'phone_drop_position', 'phone_cycle_auto_dials', 'phone_drop_earlier', 'phone_drop_session_held',
        'phone_drop_recording_waits', 'phone_session_gate_stale', 'phone_drop_wait', 'phone_drop_nothing_left', 'phone_drop_over',
        'phone_attempt_score_suppression', 'phone_session_callback_leg', 'get_phone_assessment_state', 'finalize_phone_partial_sessions', 'sweep_phone_stranded_recordings',
        'work_probe_phone', 'reclaim_phone_attempt_leases', 'apply_phone_event', 'confirm_candidate_voice_callback', 'schedule_phone_appointment',
        'phone_callback_press', 'stamp_phone_attempt_dial', 'whatsapp_tap_press', 'whatsapp_tap_followups', 'whatsapp_book_check', 'whatsapp_natural_ack_code',
        'commit_phone_question_boundary', 'commit_phone_question_boundary_with_coverage', 'whatsapp_now_fits',
        // 0270 (a message after a missed booked call or a cut-off): whatsapp-call-followups-migration.test.ts
        'whatsapp_call_followups_on', 'whatsapp_call_followup_code', 'whatsapp_call_followups', 'whatsapp_tap_followups', 'whatsapp_natural_kind', 'whatsapp_natural_open_ask',
        'whatsapp_natural_named', 'whatsapp_natural_last_job', 'whatsapp_natural_undo', 'whatsapp_natural_undo_pick', 'whatsapp_natural_undo_ask', 'whatsapp_natural_undo_chat',
        'whatsapp_natural_pick', 'whatsapp_natural_when_time', 'whatsapp_natural_wish', 'whatsapp_natural_route', 'whatsapp_natural_claim', 'whatsapp_natural_role_hold', 'whatsapp_natural_leave', 'whatsapp_natural_pick',
      ]);
  });

  it('grants: the helper and the builders to no API role; the job and the legacy read to service_role only', () => {
    for (const fn of ['candidate_ta_priority_band(uuid)', 'candidate_list_ta(jsonb)',
      'candidate_list_where_sql(text, text[], integer, boolean)', 'candidate_list_row_sql()']) {
      expect(M0244).toContain(`revoke all on function screening_v2.${fn} from public, anon, authenticated, service_role;`);
      expect(M0244).not.toContain(`grant execute on function screening_v2.${fn}`);
    }
    for (const fn of ['candidate_ta_priority_bands(uuid[])', 'candidate_ta_priority_inputs(text[], integer)',
      'candidate_ta_priority_store(text, jsonb, jsonb, jsonb)']) {
      expect(M0244).toContain(`revoke all on function screening_v2.${fn} from public, anon, authenticated;`);
      expect(M0244).toContain(`grant execute on function screening_v2.${fn} to service_role;`);
    }
    expect(M0244).toContain('revoke all on table screening_v2.candidate_ta_priorities from public, anon, authenticated, service_role;');
    expect(M0244).toContain('grant select, insert, update, delete on table screening_v2.candidate_ta_priorities to service_role;');
    expect(M0244.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
});
