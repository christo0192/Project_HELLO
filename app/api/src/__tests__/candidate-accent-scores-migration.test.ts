/**
 * 0245 (M060, the accent listening result of a TA-pending candidate): the text of the migration, pinned.
 * The table (keys, cascade, checks, RLS on, no policy, service_role only), no index (0198's rule),
 * the five functions (the gates, the inputs and the read definers, the claim and the store not; search_path only, nothing
 * needing more than the migration role, which is not a superuser), the fence (decision-use block, restriction and
 * deletion requests), the consent and recording gates in ONE helper that the inputs, the claim, the store and the
 * assistant's read all call (routes/recordings.ts and lib/attempt-consent-stage.ts), the candidate-wide opt-out (legs,
 * events, engagement state, suppressions), the due rule written the same
 * way in the inputs and the claim, the store's claim-on-this-key rule and row lock, its fixed lists, the kept ok result,
 * and the grants. Behaviour on real Postgres: app/supabase/tests/candidate_accent_scores_assert.sql.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PRE_CONSENT_ATTEMPT_OUTCOMES } from '../lib/attempt-consent-stage.js';
import { SCORER_CODES } from '../lib/accent-audio/client.js';
import { STORE_CODES } from '../lib/accent-audio/rpc.js';
import { ACCENT_MODEL_VERSION } from '../lib/accent-audio/reader.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const FILE = '0245_candidate_accent_scores.sql';
const SQL = readFileSync(path.join(MIGRATIONS, FILE), 'utf8').replace(/\r\n/g, '\n');
/** The migration without its `--` comments. */
const CODE = SQL.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');

function declaration(name: string): string {
  const start = SQL.indexOf(`create or replace function screening_v2.${name}(`);
  if (start < 0) throw new Error(`no declaration of ${name}`);
  const end = SQL.indexOf('\n$$;\n', start);
  return SQL.slice(start, end + 5);
}
const head = (name: string): string => declaration(name).split('\nas $$\n')[0]!;
const body = (name: string): string => declaration(name).split('\nas $$\n')[1]!;
const flat = (s: string): string => s.split('\n').map((l) => l.replace(/--.*$/, '')).join(' ').replace(/\s+/g, ' ');

const FUNCTIONS = [
  'candidate_accent_recordings', 'candidate_accent_audio_inputs', 'candidate_accent_claim', 'candidate_accent_store',
  'candidate_accent_scores_read',
] as const;
const SIGNATURES = {
  candidate_accent_recordings: 'uuid',
  candidate_accent_audio_inputs: 'text, integer, text[]',
  candidate_accent_claim: 'uuid, text, text, integer',
  candidate_accent_store: 'uuid, text, text, text, numeric, numeric, integer, text',
  candidate_accent_scores_read: 'uuid[], text',
} as const;
const FENCE = [
  'c.decision_use_blocked_at',
  "d.request_type in ('restrict', 'delete')",
  "d.request_status in ('pending', 'in_progress', 'fulfilled')",
];

describe('0245 accent scores: the file', () => {
  it('is the only 0245 and comes right after 0244', () => {
    const files = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    expect(files.filter((f) => f.startsWith('0245_'))).toEqual([FILE]);
    expect(files[files.indexOf(FILE) - 1]).toBe('0244_candidate_ta_priority.sql');
  });

  it('starts with the 10 s lock timeout and ends with the schema reload', () => {
    expect(SQL).toContain("set local lock_timeout = '10s';");
    expect(SQL.indexOf("set local lock_timeout = '10s';")).toBeLessThan(SQL.indexOf('create table'));
    expect(SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
});

describe('0245 accent scores: the table', () => {
  it('one new table, primary key (candidate, model version), cascade from candidates, RLS on, no policy', () => {
    expect(CODE.match(/create table if not exists/g)).toHaveLength(1);
    expect(SQL).toContain('create table if not exists screening_v2.candidate_accent_scores (');
    expect(SQL).toMatch(/candidate_id\s+uuid not null references screening_v2\.candidates\(id\) on delete cascade/);
    expect(SQL).toContain('constraint pk_candidate_accent_scores primary key (candidate_id, model_version)');
    expect(CODE.match(/enable row level security/g)).toHaveLength(1);
    expect(SQL).toContain('alter table screening_v2.candidate_accent_scores enable row level security;');
    expect(CODE).not.toMatch(/\bcreate policy\b/i);
  });

  it('the columns of the fixed contract (plus the claim, the pending tries and the times), and no pitch', () => {
    const table = SQL.slice(SQL.indexOf('create table if not exists'), SQL.indexOf('\n);\n', SQL.indexOf('create table if not exists')));
    const cols = [...table.matchAll(/^ {2}([a-z_]+)\s+(uuid|text|numeric|integer|timestamptz)\b/gm)].map((m) => m[1]);
    expect(cols).toEqual([
      'candidate_id', 'model_version', 'status', 'score', 'speech_seconds', 'calls', 'recordings_key', 'attempts',
      'last_error', 'claim_key', 'claimed_until', 'pending_key', 'pending_attempts', 'pending_error', 'pending_at',
      'scored_at', 'created_at', 'updated_at',
    ]);
    expect(table).not.toMatch(/^\s+\w*(f0|pitch)\w*\s/im);
  });

  it('the checks: status list (null only for a claim), score only with ok, key shapes, the claim, the pending tries', () => {
    const t = flat(SQL.slice(SQL.indexOf('create table if not exists'), SQL.indexOf('\n);\n', SQL.indexOf('create table if not exists'))));
    expect(t).toContain("check (status is null or status in ('ok', 'too_short', 'unusable', 'failed'))");
    expect(t).toContain("check ((status = 'ok') = (score is not null) and (score is null or abs(score) < 1000))");
    expect(t).toContain("check (recordings_key is null or recordings_key ~ '^[0-9a-f]{64}$')");
    expect(t).toContain('check ((status is null) = (scored_at is null) and (status is null) = (recordings_key is null))');
    expect(t).toContain("check ((claim_key is null) = (claimed_until is null) and (claim_key is null or claim_key ~ '^[0-9a-f]{64}$'))");
    expect(t).toContain("(pending_key is null or (status = 'ok' and pending_key ~ '^[0-9a-f]{64}$' and pending_key <> recordings_key))");
    expect(t).toContain('(pending_key is not null or (pending_attempts = 0 and pending_error is null))');
    expect(t).toContain('or (score is null and speech_seconds is null and calls is null and last_error is null and attempts = 0 and pending_key is null)');
  });

  it('the code lists of the table (twice) and the store are the scorer\'s codes, and nothing of ours', () => {
    const lists = [...SQL.matchAll(/'download_failed', 'not_allowed_url'[^)]*\)/g)].map((m) => m[0].replace(/\s+/g, ' '));
    expect(lists).toHaveLength(3);
    for (const l of lists) {
      expect([...l.matchAll(/'([a-z_]+)'/g)].map((m) => m[1])).toEqual([...STORE_CODES]);
    }
    expect([...STORE_CODES]).toEqual([...SCORER_CODES]);
    expect(CODE).not.toContain('sign_failed');
  });

  it('the model version check accepts ours', () => {
    expect(new RegExp('^[a-z0-9][a-z0-9.-]{2,63}$').test(ACCENT_MODEL_VERSION)).toBe(true);
    expect(SQL).toContain("check (model_version ~ '^[a-z0-9][a-z0-9.-]{2,63}$')");
  });

  it('grants: revoked from every API role, then select / insert / update / delete to service_role only', () => {
    expect(SQL).toContain('revoke all on table screening_v2.candidate_accent_scores from public, anon, authenticated, service_role;');
    expect(SQL).toContain('grant select, insert, update, delete on table screening_v2.candidate_accent_scores to service_role;');
    expect(CODE.match(/\bgrant [a-z, ]+ on table/g)).toHaveLength(1);
  });

  it('no index at all (0198 keeps ta_decision in no index; the facts table is small, see COST OF THE INPUTS)', () => {
    expect(CODE).not.toMatch(/\bcreate (unique )?index\b/i);
    expect(SQL).toContain('2,570 rows in 1.1 MB, 135 of them TA-pending');
    expect(SQL).toContain('roughly 100,000 rows');
    expect(SQL).toContain('the helper runs for EVERY TA-pending candidate (135 that day) before the due rule, the');
  });

  it('alters no other table and writes rows only inside the claim and the store', () => {
    const alters = [...CODE.matchAll(/^\s*alter table ([\w.]+)/gim)].map((m) => m[1]);
    expect(alters).toEqual(['screening_v2.candidate_accent_scores']);
    const outside = FUNCTIONS.reduce((s, f) => s.replace(declaration(f), ''), SQL)
      .split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');
    expect(outside).not.toMatch(/\b(insert into|update screening_v2\.|delete from|truncate|drop)\b/i);
    expect(CODE).not.toMatch(/\b(drop|truncate|delete from)\b/i);
    for (const f of ['candidate_accent_recordings', 'candidate_accent_audio_inputs', 'candidate_accent_scores_read']) {
      expect(body(f), f).not.toMatch(/\b(insert into|update screening_v2|delete from|for update)\b/i);
    }
    expect([...body('candidate_accent_claim').matchAll(/(insert into|update) ([\w.]+)/g)].map((m) => m[2]))
      .toEqual(['screening_v2.candidate_accent_scores']);
    expect(body('candidate_accent_claim')).not.toMatch(/\bupdate screening_v2\.|\bdelete from\b/);
    const storeWrites = [...body('candidate_accent_store').matchAll(/\b(insert into|update) (screening_v2\.[\w.]+)/g)].map((m) => m[2]);
    expect(storeWrites.length).toBeGreaterThan(0);
    expect(new Set(storeWrites)).toEqual(new Set(['screening_v2.candidate_accent_scores']));
    expect(body('candidate_accent_store')).not.toMatch(/\binsert into\b|\bdelete from\b/);
    expect(CODE).not.toMatch(/\block table\b|pg_advisory/i);
  });
});

describe('0245 accent scores: the functions', () => {
  it('declares exactly the five functions, once each', () => {
    const declared = [...SQL.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]);
    expect(declared).toEqual([...FUNCTIONS]);
  });

  it('nothing needs more than the migration role (not a superuser): search_path is the only SET clause', () => {
    expect(CODE).not.toMatch(/\bowner to\b/i);
    expect(CODE).not.toMatch(/\bcreate extension\b/i);
    expect(CODE).not.toMatch(/\bset role\b|\bsession_authorization\b|\bsecurity_barrier\b/i);
    for (const f of FUNCTIONS) {
      expect(head(f), f).toContain('\nset search_path = pg_catalog, screening_v2');
      expect(head(f).match(/^set /gm), f).toHaveLength(1);
    }
    const outside = FUNCTIONS.reduce((s, f) => s.replace(declaration(f), ''), SQL).replace(/--.*$/gm, '');
    const settings = [...outside.matchAll(/^\s*set ([a-z_.]+)/gim)].map((m) => m[1]!.toLowerCase());
    expect(settings).toEqual(['local']);
  });

  it('the gates, the inputs and the read are stable security definers; the claim and the store are not definers', () => {
    expect(head('candidate_accent_recordings')).toMatch(/\nstable\nsecurity definer\n/);
    expect(head('candidate_accent_audio_inputs')).toMatch(/\nstable\nsecurity definer\n/);
    expect(head('candidate_accent_scores_read')).toMatch(/\nstable\nsecurity definer\n/);
    expect(head('candidate_accent_claim')).not.toMatch(/security definer/);
    expect(head('candidate_accent_store')).not.toMatch(/security definer/);
  });

  it('the fence (block, restriction or deletion request) is in the gates, the claim and the store', () => {
    for (const f of ['candidate_accent_recordings', 'candidate_accent_claim', 'candidate_accent_store']) {
      for (const part of FENCE) expect(body(f), `${f}: ${part}`).toContain(part);
    }
  });

  it('the inputs, the claim, the store and the read all read the gates through the one helper', () => {
    expect(body('candidate_accent_audio_inputs')).toContain('screening_v2.candidate_accent_recordings(f.candidate_id)');
    expect(body('candidate_accent_scores_read')).toContain('screening_v2.candidate_accent_recordings(r.candidate_id) is not null');
    for (const f of ['candidate_accent_claim', 'candidate_accent_store']) {
      expect(body(f), f).toContain("(screening_v2.candidate_accent_recordings(p_candidate_id)->>'recordings_key') is distinct from p_recordings_key");
    }
    // The gates themselves are written once.
    for (const f of ['candidate_accent_audio_inputs', 'candidate_accent_claim', 'candidate_accent_store', 'candidate_accent_scores_read']) {
      expect(body(f), f).not.toMatch(/recording_revoked_at|phone_call_attempts|phone_suppressions|candidate\.opt_out/);
    }
  });

  it('the inputs: TA pending of the facts, all jobs, newest first, LIMIT in SQL capped at 50, a truncated flag', () => {
    const b = body('candidate_accent_audio_inputs');
    expect(b).toContain("where f.ta_decision = 'pending'");
    expect(b).not.toMatch(/ashby_job_mappings|role_id|external_job_id/);
    expect(b).toContain('order by f.created_at desc, f.candidate_id');
    expect(b).toContain('limit p_limit + 1');
    expect(b).toContain('p_limit < 1 or p_limit > 50');
    expect(b).toContain("'truncated', v_count > p_limit");
    expect(b).toContain("using errcode = '22023'");
    // Recordings keys the job skips (failed in its process, nothing stored) hold no place in the window; capped.
    expect(b).toContain("and (p_skip_keys is null or not ((l.j->>'recordings_key') = any (p_skip_keys)))");
    expect(b).toContain('coalesce(cardinality(p_skip_keys), 0) > 1000');
    expect(head('candidate_accent_audio_inputs')).toContain('p_skip_keys text[] default null');
  });

  it('the read: stored results only while the gates give recordings, at most 500 ids, the four columns', () => {
    const b = flat(body('candidate_accent_scores_read'));
    expect(head('candidate_accent_scores_read')).toContain(
      'returns table (candidate_id uuid, status text, score numeric, speech_seconds numeric)');
    expect(b).toContain('cardinality(p_candidate_ids) > 500');
    expect(b).toContain('r.model_version = p_model_version and r.candidate_id = any (p_candidate_ids) and r.status is not null');
    expect(b).toContain("raise exception 'candidate_accent_scores_read_arguments' using errcode = '22023'");
    expect(body('candidate_accent_scores_read')).toContain('IS returned');
  });

  it('the gates: TA pending, consent-bound, ready, unquarantined, undeleted, unrevoked legs, the object key read, at most six', () => {
    const b = body('candidate_accent_recordings');
    expect(b).toContain("f.candidate_id = c.id and f.ta_decision = 'pending'");
    // Consent-bound: the leg's session_id joins its session (0107 binds it at consent).
    expect(b).toContain('join screening_v2.call_sessions s on s.candidate_id = c.id');
    expect(b).toContain('join screening_v2.phone_call_attempts a on a.session_id = s.id');
    for (const gate of [
      's.recording_quarantined is not true', 's.recording_revoked_at is null', 's.recording_deleted_at is null',
      'a.recording_ready', 'a.recording_object_key is not null', 'a.recording_quarantined = false',
      'a.recording_deleted_at is null', 'a.recording_size_bytes between 1 and 26214400',
    ]) expect(b, gate).toContain(gate);
    // The pre-consent outcomes are exactly the API's list.
    const listed = /a\.outcome_class not in\s*\(([^)]*)\)/.exec(b)?.[1] ?? '';
    expect(new Set([...listed.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]))).toEqual(new Set(PRE_CONSENT_ATTEMPT_OUTCOMES));
    expect(b).toContain("'object_key', x.object_key");
    expect(b).toContain('a.recording_object_key as object_key');
    expect(b).not.toMatch(/'phone-' \|\|/);
    expect(b).toMatch(/order by coalesce\(a\.ended_at, a\.answered_at, a\.admitted_at\) desc, a\.id desc\n\s+limit 6\) x/);
    expect(b).toContain("jsonb_agg(jsonb_build_object('attempt_id', x.id, 'object_key', x.object_key) order by x.at, x.id)");
    expect(b).toContain("encode(sha256(convert_to(string_agg(x.id::text, ',' order by x.id), 'UTF8')), 'hex')");
  });

  it('the gates: an opt-out in any form (engagement, leg outcome, leg event, suppression) leaves out every recording', () => {
    const b = flat(body('candidate_accent_recordings'));
    expect(b).toContain("and not exists ( select 1 from screening_v2.phone_engagements g where g.candidate_id = c.id and (g.state = 'opted_out' or exists ( select 1 from screening_v2.phone_call_attempts o where o.engagement_id = g.id");
    expect(b).toContain("o.outcome_class = 'opt_out' or exists (select 1 from screening_v2.phone_call_events e where e.attempt_id = o.id and e.event_type = 'candidate.opt_out')");
    // The two suppression matches of the dialler (0186): by candidate id and by the line's digest.
    expect(b).toContain("not exists (select 1 from screening_v2.phone_suppressions p where p.candidate_id = c.id and p.reason = 'candidate_opt_out')");
    expect(b).toContain("p.phone_sha256 = screening_v2.sha256_hex(c.phone_e164) and p.reason = 'candidate_opt_out'");
  });

  it('the due rule is the same in the inputs and the claim', () => {
    const inputs = flat(body('candidate_accent_audio_inputs'));
    const claim = flat(body('candidate_accent_claim'));
    const rule = (r: string, k: string) => `(${r}.claimed_until is null or ${r}.claimed_until <= now()) and (${r}.status is null`
      + ` or (${r}.recordings_key is distinct from ${k} and (${r}.pending_key is distinct from ${k}`
      + ` or (${r}.pending_attempts < 3 and ${r}.pending_at <= now() - interval '30 minutes')))`
      + ` or (${r}.recordings_key = ${k} and ${r}.status = 'failed' and ${r}.attempts < 3`
      + ` and ${r}.scored_at <= now() - interval '30 minutes'))`;
    expect(inputs).toContain(rule('r', "l.j->>'recordings_key'"));
    expect(claim).toContain(rule('t', 'p_recordings_key'));
  });

  it('the claim: a claim-only row naming its recordings, a bounded ttl, five fixed answers', () => {
    const b = body('candidate_accent_claim');
    expect(flat(b)).toContain('insert into screening_v2.candidate_accent_scores as t (candidate_id, model_version, attempts, claim_key, claimed_until)');
    expect(b).toContain('values (p_candidate_id, p_model_version, 0, p_recordings_key, now() + make_interval(secs => p_ttl_seconds))');
    expect(b).toContain('p_ttl_seconds < 60 or p_ttl_seconds > 900');
    for (const a of ['claimed', 'held', 'not_due', 'refused', 'gone']) expect(b).toContain(`return '${a}';`);
    // The claim never writes a status: its update sets the claim only.
    const set = /do update\n\s+set ([\s\S]*?)\n\s+where/.exec(b)?.[1] ?? '';
    expect(set.replace(/\s+/g, ' ')).toBe('claim_key = excluded.claim_key, claimed_until = excluded.claimed_until, updated_at = now()');
  });

  it('the store: only on the live claim of this key, the row locked, fixed lists, score only with ok, a kept ok result, clears the claim', () => {
    const b = body('candidate_accent_store');
    const f = flat(b);
    expect(f).toContain('for update;');
    expect(f).toContain('if v_row.candidate_id is null or v_row.claim_key is distinct from p_recordings_key or v_row.claimed_until <= now() then return \'refused\';');
    expect(b.indexOf('for update')).toBeLessThan(b.indexOf("'changed'"));
    expect(b).toContain("p_status not in ('ok', 'too_short', 'unusable', 'failed')");
    expect(b).toContain("(p_status = 'ok') <> (p_score is not null)");
    expect(f).toContain("if v_row.status = 'ok' and p_status = 'failed' and v_row.recordings_key is distinct from p_recordings_key then");
    expect(f).toContain('pending_key = p_recordings_key, pending_error = p_code, pending_at = now()');
    expect(b.match(/claimed_until = null/g)?.length).toBe(4);
    expect(b).toContain('scored_at = now()');
    expect(b).toMatch(/attempts = case when t\.recordings_key is not distinct from p_recordings_key\s+then least\(t\.attempts \+ 1, 100000\) else 1 end/);
    for (const a of ['stored', 'refused', 'changed', 'gone']) expect(b).toContain(`return '${a}';`);
  });

  it('the drift checks: five appended at the end, each token in its 0245 body', () => {
    const drift = readFileSync(path.resolve(here, '../../../../scripts/verify-prod-function-drift.sh'), 'utf8').replace(/\r\n/g, '\n');
    const list = drift.slice(drift.indexOf('CHECKS=(\n'), drift.indexOf('\n)\n', drift.indexOf('CHECKS=(\n')));
    const lines = list.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('"'));
    // 0246 (WhatsApp call booking) appends its eight after these (whatsapp-book-migration.test.ts), then M064's five (0250 to 0253), 0254's one, 0255's one, 0256's thirty-one and 0257's thirteen.
    // then the six of Sources (M067).
    const start = lines.indexOf('"screening_v2.candidate_accent_recordings(uuid)|recording_revoked_at"');
    expect(start).toBeGreaterThan(0);
    const ours = lines.slice(start, start + 5);
    expect(lines.slice(start + 5).map((l) => /^"screening_v2\.([a-z0-9_]+)\(/.exec(l)?.[1])).toEqual([
      'schedule_phone_appointment', 'whatsapp_apply_action', 'whatsapp_record_inbound', 'list_phone_wa_book_due', 'whatsapp_book_take',
      'phone_whatsapp_gate', 'whatsapp_chat_settle', 'whatsapp_plan',
      'stamp_phone_attempt_dial', 'list_phone_due', 'apply_phone_event', 'phone_callback_digits',
      'phone_callback_press', 'apply_phone_event', 'abandon_phone_attempt_infra',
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
    expect(ours).toEqual([
      '"screening_v2.candidate_accent_recordings(uuid)|recording_revoked_at"',
      '"screening_v2.candidate_accent_audio_inputs(text,integer,text[])|pending_attempts"',
      '"screening_v2.candidate_accent_claim(uuid,text,text,integer)|claim_key"',
      '"screening_v2.candidate_accent_store(uuid,text,text,text,numeric,numeric,integer,text)|pending_error"',
      '"screening_v2.candidate_accent_scores_read(uuid[],text)|candidate_accent_recordings"',
    ]);
    for (const c of ours) {
      const [, name, args, token] = /^"screening_v2\.([a-z0-9_]+)\(([^)]*)\)\|(.+)"$/.exec(c) ?? [];
      expect(body(name!), c).toContain(token!);
      expect(args, c).toBe(SIGNATURES[name as keyof typeof SIGNATURES].replace(/ /g, ''));
    }
  });

  it('grants: each function revoked from public, anon and authenticated and granted to service_role only', () => {
    for (const f of FUNCTIONS) {
      const sig = `screening_v2.${f}(${SIGNATURES[f]})`;
      expect(SQL).toContain(`revoke all on function ${sig} from public, anon, authenticated;`);
      expect(SQL).toContain(`grant execute on function ${sig} to service_role;`);
      expect(head(f)).toContain(`function screening_v2.${f}(`);
    }
    expect(CODE.match(/\bgrant execute\b/g)).toHaveLength(5);
  });
});
