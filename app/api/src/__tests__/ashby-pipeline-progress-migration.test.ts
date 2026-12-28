/**
 * 0138: the Ashby pipeline tables (M031 S2), read from the migration's text.
 *
 * No Postgres is available to this suite, so it cannot show that a CHECK accepts
 * or refuses a row: that runs on real Postgres in
 * app/supabase/tests/policy_tests.sql (section "0138"), value by value, with the
 * FK cascade, the uniques and the catalogue refresh. These checks pin what makes
 * the migration safe:
 *
 *   1. additive only: five NEW tables and two new functions, and no statement
 *      that alters, drops, updates or deletes anything that exists, so
 *      ashby_application_links, candidates and assessments are never written;
 *      the only rows added elsewhere are the functions' own audit rows;
 *   2. every table has row level security on and is service-role only, like the
 *      sibling Ashby tables (0029);
 *   3. progress and intervals follow their link: ON DELETE CASCADE;
 *   4. the closed vocabularies are CHECKs, and the open ones (Ashby's stage
 *      type, archive reason type) are format checks only;
 *   5. no column can hold a name, email, phone, resume, offer amount, staff id
 *      or text typed about a candidate;
 *   6. the refresh never deletes and never overwrites an admin's label;
 *   7. each function writes its change and its audit row in one transaction,
 *      under an action the live chk_audit_action already admits (S2-3).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STAGE_MILESTONES } from '../integrations/ashby/stage-catalog.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.resolve(here, '../../../supabase/migrations');
const FILE = '0138_ashby_pipeline_progress.sql';
const SQL = readFileSync(path.join(migrations, FILE), 'utf8').replace(/\r\n/g, '\n');
const CODE = SQL.replace(/--[^\n]*/g, '');
const FLAT = CODE.replace(/\s+/g, ' ').trim();
const POLICY = readFileSync(path.resolve(here, '../../../supabase/tests/policy_tests.sql'), 'utf8').replace(/\r\n/g, '\n');
const CLASSIFICATION = readFileSync(path.resolve(here, '../../../../docs/data-classification.md'), 'utf8');

const TABLES = [
  'ashby_stage_catalog',
  'ashby_application_progress',
  'ashby_application_stage_intervals',
  'ashby_archive_reasons',
  'ashby_progress_runs',
] as const;

/** The body of `create table if not exists screening_v2.<name> ( ... );`. */
function tableBody(name: string): string {
  const start = CODE.indexOf(`create table if not exists screening_v2.${name} (`);
  expect(start, `${name} must be created`).toBeGreaterThan(-1);
  const end = CODE.indexOf('\n);', start);
  expect(end).toBeGreaterThan(start);
  return CODE.slice(start, end + 3);
}

/** Column name -> its declaration line, for one table. */
function columns(name: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of tableBody(name).split('\n').slice(1)) {
    const m = /^\s{2}([a-z_][a-z0-9_]*)\s+(.*?),?\s*$/.exec(line);
    if (m && m[1] !== 'constraint') out.set(m[1], m[2]);
  }
  return out;
}

const FUNCTION = 'refresh_ashby_stage_catalog';
const LABEL_FUNCTION = 'set_ashby_stage_milestone';
const SIGNATURES: Record<string, string> = {
  [FUNCTION]: 'jsonb, uuid',
  [LABEL_FUNCTION]: 'text, text, text, uuid',
};
function functionBody(name: string = FUNCTION): string {
  const start = CODE.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, `${name} must be created`).toBeGreaterThan(-1);
  const end = CODE.indexOf('\n$$;', start);
  return CODE.slice(start, end);
}

describe('0138 shape', () => {
  it('is the only 0138 migration, and only the later M031 migrations and the M034/M035 R1 Meet migrations follow it', () => {
    const files = readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0138_'))).toEqual([FILE]);
    // 0139_ashby_progress_worker.sql (M031 S3) adds functions over these tables and nothing else;
    // 0140_ashby_business_impact.sql (M031 S5, the read model) follows it, and
    // 0141_ashby_progress_nudge.sql (M031 S4, the webhook nudge, one function over the progress table)
    // follows that. All by exact name, in that order.
    // 0142_r1_meet_bookings.sql (M034 S02, R1 Meet bookings) touches none of these tables.
    // 0143_r1_meet_public_bookings.sql (M035 S01, public R1 Meet bookings) touches none of these tables.
    // 0144_r1_meet_public_import.sql (M035 S12) widens the links' intake CHECK and lifts the profile claim and the impact view with one marked hunk each; it touches none of these tables.
    // 0146_r1_meet_calendar_fencing.sql (M035 S05 review fix) adds two lease columns to r1_meet_bookings and one RPC; it touches none of these tables.
    // 0147_r1_staged_capacity.sql (M037 S08, the staged R1 capacity) re-declares R1 capacity functions and CHECKs; it touches none of these tables.
    // 0148_r1_staged_consent.sql (M037 S09, the staged R1 consent notice, inactive) adds two R1 notice rows and four R1 functions; it touches none of these tables.
    // 0150_scorecard_communication_rubric.sql (new communication rubric, 2026-12-01) touches only the scorecard library and role scorecard versions; none of these tables.
    // 0151_r1_meet_public_duplicates.sql (M035 duplicates release) re-declares two public R1 booking functions and adds one; it touches none of these tables.
    // 0152_ashby_ai_interview_mappings.sql (AI Interview job mappings) adds a kind to ashby_job_mappings and lifts Ashby screening functions with one hunk each; it touches none of these tables.
    // 0153_r1_meet_public_duplicate_bounds.sql (M035 duplicate bounds) raises the bounds of three public R1 booking functions; it touches none of these tables.
    // 0154_r1_meet_public_person_first.sql (M035 person first) adds the public R1 person-wide gate and lifts the pooled import with one hunk; it touches none of these tables.
    // 0155_r1_meet_videos.sql (Meet interview video) adds two R1 Meet video tables and three triggers; it touches none of these tables.
    // 0156_r1_own_status.sql (R1 own status) re-declares five R1 status functions and the 0125 relabel, widens chk_assessments_source and tags R1 rows; it touches none of these tables.
    // 0157_shared_scorecard_view.sql (shared candidate scorecard view) adds the shared_view_settings row and two read-only functions; it touches none of these tables.
    // 0158_r1_meet_tile_reports.sql (Meet tile health report) adds one R1 Meet table and one function; it touches none of these tables.
    // 0159_r1_meet_media_off.sql (Meet microphone and camera required) re-states r1_settle_attempt, the booking reason checks and the day count; it touches none of these tables.
    // 0160_r1_meet_tile_report_governor.sql (Meet tile health report governor section) adds columns to r1_meet_tile_reports and one function; it touches none of these tables.
    // 0161_r1_meet_tile_report_audio.sql (Meet tile health report audio section) adds columns to r1_meet_tile_reports and one function; it touches none of these tables.
    // 0162_funnel_job_rollup.sql (the funnel rollup by Ashby job) adds funnel_stage_daily_job, v_funnel_candidate_job and one function and lifts refresh_funnel_rollup; it touches none of these tables.
    // 0163_r1_public_single_consent.sql (R1 public booking, one consent checkbox) re-declares two public R1 booking functions and adds two internal ones; it touches none of these tables.
    // 0164_question_parts.sql (the phone bot's auto question parts) adds one service-role table and no function or phone body, so it is exempt by exact name too.
    // 0165_ashby_partner_foundation.sql (Ashby partner API, M042 part A) adds five new partner_* tables, a key trigger and one start function that calls r1_send_round; it touches none of these tables.
    // 0166_hiku_partner_invitations.sql (Ashby partner API, M042 part B S1) adds columns and two mail tables to the partner_* lane and partner functions only (no trigger); it touches none of these tables.
    // 0167_hiku_book_start.sql (Ashby partner API, M042 part B S3) revokes the retired partner browser start from service_role and adds one partner mail function; it touches none of these tables.
    expect(files.slice(files.indexOf(FILE) + 1)).toEqual([
      '0139_ashby_progress_worker.sql',
      '0140_ashby_business_impact.sql',
      '0141_ashby_progress_nudge.sql',
      '0142_r1_meet_bookings.sql',
      '0143_r1_meet_public_bookings.sql',
      '0144_r1_meet_public_import.sql',
      '0146_r1_meet_calendar_fencing.sql',
      '0147_r1_staged_capacity.sql',
      '0148_r1_staged_consent.sql',
      '0150_scorecard_communication_rubric.sql',
      '0151_r1_meet_public_duplicates.sql',
      '0152_ashby_ai_interview_mappings.sql',
      '0153_r1_meet_public_duplicate_bounds.sql',
      '0154_r1_meet_public_person_first.sql',
      '0155_r1_meet_videos.sql',
      '0156_r1_own_status.sql',
      '0157_shared_scorecard_view.sql',
      '0158_r1_meet_tile_reports.sql',
      '0159_r1_meet_media_off.sql',
      '0160_r1_meet_tile_report_governor.sql',
      '0161_r1_meet_tile_report_audio.sql',
      '0162_funnel_job_rollup.sql',
      '0163_r1_public_single_consent.sql',
      '0164_question_parts.sql',
      '0165_ashby_partner_foundation.sql',
      '0166_hiku_partner_invitations.sql',
      '0167_hiku_book_start.sql',
      // 0168_phone_interest_check.sql (the phone opening interest check) adds roles.interest_check, re-declares the session terminal-reason CHECK and re-lifts apply_phone_event; it touches none of these tables.
      '0168_phone_interest_check.sql',
      // 0169_phone_bot_types.sql (phone bot types) adds roles.bot_type, two checks and its sync trigger on roles; it touches none of these tables.
      '0169_phone_bot_types.sql',
      // 0170_phone_fleet_daily_cap_1000.sql redeclares only the phone_max_daily_dials() constant; it touches none of these tables.
      '0170_phone_fleet_daily_cap_1000.sql',
      // 0171_review_marks.sql (review marks) adds phone_review_marks and r1_review_marks and drops one recruiter_notes CHECK; it touches none of these tables.
      '0171_review_marks.sql',
      // 0172_r1_meet_integrity_s01.sql (M044 S01) adds two columns to r1_meet_bookings and redefines r1_meet_set_bot;
      // it touches nothing this test pins.
      '0172_r1_meet_integrity_s01.sql',
      // 0173_r1_integrity_data.sql (M044 S02) adds the six r1_integrity_* tables, their triggers and three
      // RPCs, one nullable r1_settings column and one erase trigger on interview_round_recordings;
      // it touches nothing this test pins.
      '0173_r1_integrity_data.sql',
      // 0174_r1_integrity_jobs.sql (M044 A4) adds r1_integrity_jobs and its triggers, two columns and the
      // composing status on interview_round_meet_videos, three r1_integrity_health counters and one
      // widened r1_integrity_flags CHECK; it touches nothing this test pins.
      '0174_r1_integrity_jobs.sql',
      // 0175_r1_integrity_watch_bots.sql (M044 S03) adds r1_integrity_bots, its update-rule trigger and
      // r1_integrity_prewake_mark; it touches nothing this test pins.
      '0175_r1_integrity_watch_bots.sql',
      // 0176_r1_integrity_contracts_v16.sql (M044 A7) replaces r1_integrity_bind (same signature), adds
      // r1_integrity_rule_counts and two r1_integrity_health counters; it touches nothing this test pins.
      '0176_r1_integrity_contracts_v16.sql',
      // 0180_ashby_reconcile_recovery.sql (M045 S1) adds reconcile state columns to ashby_sync_checkpoints
      // and five reconcile functions; it touches nothing this test pins.
      '0180_ashby_reconcile_recovery.sql',
      // 0181_m045_reap_and_backfill_indexes.sql (M045 S2) adds one partial index on ashby_progress_runs
      // (mode = 'backfill' and finished_at is null) and one on job_queue; no column, row or function
      // of these tables changes.
      '0181_m045_reap_and_backfill_indexes.sql',
      // 0182_staff_access_check.sql (M045 S7) adds one read-only access function over the allowlist,
      // the memberships and the auth login and session; it touches nothing this test pins.
      '0182_staff_access_check.sql',
      // 0183_candidates_rubric_filter.sql (rubric filter) adds three read-only scorecard functions; no
      // column, row or function of these tables changes.
      '0183_candidates_rubric_filter.sql',
      // 0184_m045_funnel_rollup_diff.sql (M045 S6) adds refresh_funnel_rollup_diff and its job-table
      // helper, which write only the funnel roll-up tables; it touches nothing this test pins.
      '0184_m045_funnel_rollup_diff.sql',
      // 0185_m045_r1_list_and_detail_reads.sql (M045 S13) adds one index on interview_rounds and two read-only
      // functions (r1_queue_search, candidate_session_word_counts); it touches nothing this test pins.
      '0185_m045_r1_list_and_detail_reads.sql',
      // 0186_m045_phone_due_read.sql (M045 S5a) adds three read-only phone due functions; no table, row or function of these tables changes.
      '0186_m045_phone_due_read.sql',
      // 0188_candidate_list_facts.sql (M045 S9, the Candidates list read model) adds three candidate_list_*
      // tables, a totals view, row triggers that only mark candidates dirty and refresher RPCs; it changes no
      // column, constraint or function this test pins.
      '0188_candidate_list_facts.sql',
      // 0189_candidate_list_search.sql (M045 S9, search for the server-side list) adds two extensions, one
      // fold function and two trigram indexes on candidates; it touches nothing this test pins.
      '0189_candidate_list_search.sql',
      // 0190_impact_application_facts.sql (M045 S12, the Business impact read model) adds two impact_application_*
      // tables, statement triggers that only write dirty marks, the refresh RPCs and NEW _v2 copies of the three
      // impact functions; it changes no table, view or function this test pins.
      '0190_impact_application_facts.sql',
      // 0191_candidate_list_reads.sql (M045 S10, the server-side Candidates list) adds read-only functions over
      // the list read model, its sort indexes and a search table; it touches nothing this test pins.
      '0191_candidate_list_reads.sql',
      // 0192_m045_work_probe.sql (M045 S4) adds one read-only probe function over the claimable work
      // (ashby_application_progress, ashby_progress_runs and the links included) and one partial index
      // on phone_call_attempts; it changes no table, view, row or function this test pins.
      '0192_m045_work_probe.sql',
      // 0193_m045_phone_probe.sql (M045 S5b) adds the read-only phone part of the work probe, the sweep-lease
      // release and five partial indexes on phone tables, and refills work_probe's phone key; it changes no
      // table, view, row or function this test pins.
      '0193_m045_phone_probe.sql',
      // 0194_candidate_list_rubric.sql (M045 S10b) adds a rubric column to the list read model, replaces the
      // list reads and the assessments dirty trigger of 0188; it touches nothing this test pins.
      '0194_candidate_list_rubric.sql',
      // 0195_phone_pre_consent_hangup_cap.sql (the pre-consent hang-up cap) adds one constant function and
      // re-lifts apply_phone_event; it touches nothing this test pins.
      '0195_phone_pre_consent_hangup_cap.sql',
      // 0196_hiku_chat_tables.sql (M047 S2, Ask Hiku) adds ten NEW hiku_* tables, their functions and a guard
      // trigger on one of them, with no key to and no lock on any existing table; it touches nothing this
      // test pins.
      '0196_hiku_chat_tables.sql',
      // 0197_phone_pre_consent_hangup_close.sql (one-time close of waiting candidates already at the 0195
      // hang-up limit) is one do block writing phone_engagements rows and their ledger rows; it declares no
      // function and touches nothing this test pins.
      '0197_phone_pre_consent_hangup_close.sql',
      // 0198_candidate_ta_decision.sql (the TA decision on the Candidates list) adds one column to the list read
      // model, a read-only rule function over the progress tables, the progress table's dirty-mark triggers and
      // the list reads' successors; it changes no column, constraint or function this test pins.
      '0198_candidate_ta_decision.sql',
      // 0199_phone_dial_limit.sql (three dials per cycle) adds three phone helpers and re-lifts
      // admit_phone_attempt: no Ashby table, row or function.
      '0199_phone_dial_limit.sql',
      // 0200_phone_dial_limit_close.sql (one-time close of waiting cycles already at the 0199 limit) writes
      // only phone_engagements rows and their ledger rows: no Ashby table, row or function.
      '0200_phone_dial_limit_close.sql',
      // 0201_hiku_read_access.sql (M047 reads) adds a NOLOGIN role, the hiku_read views and one read-only function
      // owned by that role; it alters no table and touches nothing this test pins.
      '0201_hiku_read_access.sql',
      // 0202_hiku_memory_and_agents.sql (M047 slice M) adds three NEW hiku_* tables (memory, own agents, a chat's
      // agent) and their guard triggers: no Ashby table, row or function.
      '0202_hiku_memory_and_agents.sql',
      // 0203_hiku_change_log.sql (M047 writes, R71) adds the Ask Hiku change log table, its guard trigger and
      // one erase function; it alters no table and touches nothing this test pins.
      '0203_hiku_change_log.sql',
      // 0204_ashby_thin_scorecard_backfill.sql (request 2A, the thin-call scorecard backfill) adds one read-only
      // list function that reads the Ashby links and stage intervals; it writes no Ashby table, row or function.
      '0204_ashby_thin_scorecard_backfill.sql',
      // 0205_ashby_ta_feedback.sql (the TA feedback store for bot calibration) adds four NEW service-role tables,
      // their functions and an AFTER INSERT trigger on the erasure list; it changes no column, constraint or
      // function this test pins.
      '0205_ashby_ta_feedback.sql',
      // 0206_calibration_reads.sql (the Calibration page's reads) adds read-only functions over 0205's tables,
      // the list facts and the progress tables; it touches nothing this test pins.
      '0206_calibration_reads.sql',
      // 0207_candidate_list_groups.sql (the Candidates page's groups and date filters) adds statement triggers on
      // the stage catalogue that only mark list facts dirty, and read-only functions; it changes no table,
      // column or function this test pins.
      '0207_candidate_list_groups.sql',
      // 0208_phone_routing_lanes.sql (cold / warm routing) adds nullable lane columns to ashby_application_links
      // and ashby_job_mappings, phone_routing_* tables and functions; it alters no table this test pins.
      '0208_phone_routing_lanes.sql',
      // 0209_impact_routing_lane.sql re-declares the impact view and its 0190 copies (one marked hunk).
      '0209_impact_routing_lane.sql',
      // 0210_hiku_ashby_updates.sql (Ashby partner API, M042 part B S6) adds three partner functions and one
      // partner_assessments index; it touches none of these tables.
      '0210_hiku_ashby_updates.sql',
      // 0211_hiku_invite_mail_by.sql (Ashby partner API, M042 part B S3b) adds invite_mail_by to two partner tables and
      // re-declares two partner functions; it touches none of these tables.
      '0211_hiku_invite_mail_by.sql',
      // 0212_ashby_tag_new_application.sql (the Christy tag on a newer application) re-declares the tag
      // verdict and adds three read / enqueue functions; it changes no table, column or function this test pins.
      '0212_ashby_tag_new_application.sql',
      // 0213_hiku_ashby_christy.sql (Ashby partner API, Christy's phone screening) alters two partner tables and
      // declares or re-declares partner functions; it alters none of these tables.
      '0213_hiku_ashby_christy.sql',
      // 0214_hiku_ashby_call_now.sql (Ashby partner API, Call now (Christy)) adds one nullable column to
      // phone_engagements, alters two partner tables and declares or re-declares partner functions and one
      // read; it alters none of these tables.
      '0214_hiku_ashby_call_now.sql',
      // 0215_phone_jd_1500.sql (Christy reads 1,500 characters of the job description) re-declares
      // get_phone_assessment_state with one changed line; it touches none of these tables.
      '0215_phone_jd_1500.sql',
      // 0216_whatsapp.sql (M050 WhatsApp before Christy's calls) adds NEW whatsapp_* tables and functions and
      // re-declares three phone functions; 0217_whatsapp_partner_facts.sql re-declares partner_phone_facts. Neither
      // alters any of these tables.
      '0216_whatsapp.sql',
      '0217_whatsapp_partner_facts.sql',
      // 0218_candidate_lead_lane.sql (cold and warm leads on the Candidates page) re-declares the list reads and
      // adds three lane functions; it touches no table.
      '0218_candidate_lead_lane.sql',
      // 0219_r1_integrity_utterances.sql (Lexy vision slice 2) adds r1_integrity_utterances, its guard and
      // append-only triggers, and replaces 0173's erase_r1_integrity_rows with one more delete; it touches
      // none of these tables.
      '0219_r1_integrity_utterances.sql',
      // 0220_hiku_sessions.sql (Ask Hiku continuous runs) adds hiku_sessions and hiku_session_epoch with their
      // functions; it touches none of these tables.
      '0220_hiku_sessions.sql',
      // 0221_r1_lexy_scene_notes.sql (Lexy vision bundle) adds r1_integrity_scene_notes and two utterance kinds; it touches none of these tables.
      '0221_r1_lexy_scene_notes.sql',
      // 0222_whatsapp_lexy.sql (M052, Lexy on WhatsApp) adds NEW whatsapp_* tables and functions, widens
      // three whatsapp_* constraints and re-declares four 0216 whatsapp_* functions; it alters none of these tables.
      '0222_whatsapp_lexy.sql',
      // 0223_hiku_read_ta_reasons.sql (Ask Hiku calibration slice 3) replaces hiku_read.application_progress and adds
      // three hiku_read views over the TA feedback copy; it alters none of these tables.
      '0223_hiku_read_ta_reasons.sql',
      // 0224_r1_identity_speaks.sql (Lexy identity speaks, A0) swaps the utterance kind CHECK for a superset and adds
      // identity_stats to r1_integrity_health; it touches none of these tables.
      '0224_r1_identity_speaks.sql',
      // 0225_candidate_buckets.sql (candidate buckets) adds NEW candidate_bucket_* tables and functions; it alters none of these tables.
      '0225_candidate_buckets.sql',
      // 0227_candidate_bucket_filter.sql (bucket as a Candidates filter) re-declares the list reads with marked hunks and adds candidate_list_bucket; it alters none of these tables.
      '0227_candidate_bucket_filter.sql',
      // 0228_candidate_buckets_auto.sql (buckets that fill themselves) adds rule_params to candidate_buckets and
      // candidate_bucket_* / candidate_list_ids functions; it alters none of these tables.
      '0228_candidate_buckets_auto.sql',
      // 0229_hiku_candidate_reviews.sql (Ask Hiku own reviews, storage slice S1) adds three NEW hiku_* tables and two
      // hiku_read views; it alters none of these tables.
      '0229_hiku_candidate_reviews.sql',
      // 0230_whatsapp_tap_to_call.sql (M053, "Call me now" on WhatsApp) adds whatsapp_* columns and functions and
      // re-declares five WhatsApp functions; it alters none of these tables.
      '0230_whatsapp_tap_to_call.sql',
      // 0231_whatsapp_staff_reply.sql (M054, TA replies to WhatsApp chats from HIKU) adds whatsapp_* columns and functions and
      // re-declares three WhatsApp functions; it alters none of these tables.
      '0231_whatsapp_staff_reply.sql',
      // 0232_livekit_cloud_usage_warning.sql (LiveKit Cloud usage warning) adds one nullable column and one CHECK to
      // phone_call_attempts, the livekit_usage_settings table and a read-only meter function; it alters none of these tables.
      '0232_livekit_cloud_usage_warning.sql',
      // 0233_r1_structured_bots.sql (structured Lexy bots, S1) adds NEW r1_bot* / r1_structured_* / r1_round_preparations
      // tables and functions and four bot columns on interview_rounds; it only reads ashby_application_links and
      // ashby_job_mappings and alters none of these tables.
      '0233_r1_structured_bots.sql',
      // 0234_r1_structured_phases.sql (structured Lexy bots, S1) widens the transcript_turns phase CHECK and re-declares
      // r1_settle_attempt (0159 plus one hunk); it touches none of these tables.
      '0234_r1_structured_phases.sql',
      // 0235_whatsapp_sim_fixes.sql (WhatsApp simulation fixes) re-declares Christy's chat claim and the apply action;
      // it alters no table.
      '0235_whatsapp_sim_fixes.sql',
      // 0236_hiku_read_ta_decisions.sql (Ask Hiku ready-made reports) adds two NEW hiku_read views over these tables and alters none of them.
      '0236_hiku_read_ta_decisions.sql',
      // 0237_hiku_reply_ratings.sql (Ask Hiku reply feedback) adds ONE new hiku_reply_ratings table and its guard function, keyed
      // to hiku_messages; it alters none of these tables.
      '0237_hiku_reply_ratings.sql',
      // 0238_whatsapp_bot_knowledge.sql (M057, Bot knowledge) adds four NEW whatsapp_knowledge_* tables and NEW
      // whatsapp_knowledge_* functions; it only reads ashby_job_mappings and roles, re-declares no function and
      // alters none of these tables.
      '0238_whatsapp_bot_knowledge.sql',
      // 0240_interviewer_company_wide.sql (M056, interviewers read company-wide) re-declares candidate_bucket_rule_eval (one
      // line) and changes the row test of the call_sessions read policy; it alters none of these tables.
      '0240_interviewer_company_wide.sql',
      // 0241_hiku_pictures.sql (Ask Hiku pasted pictures) adds one NEW service-role table keyed to hiku_conversations and alters none of these tables.
      '0241_hiku_pictures.sql',
      // 0242_hiku_documents.sql (Ask Hiku documents) adds one NEW table, screening_v2.hiku_documents, and alters none of these.
      '0242_hiku_documents.sql',
      // 0244_candidate_ta_priority.sql (M058 review priority) adds a NEW candidate_ta_priorities table and its functions
      // and re-declares three candidate list helpers; it alters none of these tables.
      '0244_candidate_ta_priority.sql',
      // 0245_candidate_accent_scores.sql (M060 accent listening) adds a NEW candidate_accent_scores table and its five
      // functions (no index); it alters none of these tables.
      '0245_candidate_accent_scores.sql',
      // 0246_whatsapp_book_call.sql (M063, WhatsApp call booking) adds a source to phone_appointments, columns to the
      // whatsapp_* tables and whatsapp_book_* functions, and re-declares three functions; it alters none of these tables.
      '0246_whatsapp_book_call.sql',
      // 0250_phone_caller_lines.sql (M064, caller-number pool) adds phone tables, attempt columns and functions; it alters none of these tables.
      '0250_phone_caller_lines.sql',
      // 0251_phone_retry_slot.sql (M064, re-dial spread) adds slot functions and re-declares list_phone_due; it alters none of these tables.
      '0251_phone_retry_slot.sql',
      // 0252_phone_rejections.sql (M064, the rejection rule) re-declares apply_phone_event plus marked hunks; it alters none of these tables.
      '0252_phone_rejections.sql',
      // 0253_phone_callback_line.sql (M064, the call-back line) adds phone_callback_* functions and the call-back due read; it alters none of these tables.
      '0253_phone_callback_line.sql',
      // 0254_phone_opt_out_before_consent.sql (the opt-out said before consent) re-declares apply_phone_event plus marked hunks; it alters none of these tables.
      '0254_phone_opt_out_before_consent.sql',
      // 0255_phone_put_back_slot.sql (dial pace review) re-declares abandon_phone_attempt_infra plus one marked hunk; it alters none of these tables.
      '0255_phone_put_back_slot.sql',
      // 0256_phone_inbound_screening.sql (M065, a candidate calls in) adds columns to the phone tables and re-declares eight phone functions plus marked blocks; it alters none of these tables.
      '0256_phone_inbound_screening.sql',
      // 0257_phone_inbound_requests.sql (M065, requests on an inbound screening) re-declares twelve functions plus marked blocks; it alters none of these tables.
      '0257_phone_inbound_requests.sql',
      // 0258_phone_inbound_server.sql (M065, the inbound call server) adds two tables and phone_inbound_* functions; it alters none of these tables.
      '0258_phone_inbound_server.sql',
      // 0259_whatsapp_sources.sql (M067, Sources) adds the whatsapp_source tables and functions; it alters none of these tables.
      '0259_whatsapp_sources.sql',
      // 0260_whatsapp_natural_chat.sql (M066, a natural WhatsApp chat) adds whatsapp_natural_* functions and columns on the WhatsApp tables and re-declares whatsapp_record_inbound; it alters none of these tables.
      '0260_whatsapp_natural_chat.sql',
      // 0261_whatsapp_natural_times.sql (M066, everyday times) adds whatsapp_natural_* functions and columns on the WhatsApp tables and re-declares WhatsApp functions only
      '0261_whatsapp_natural_times.sql',
      // 0264_whatsapp_source_judge_2.sql (M067, Sources check 2) re-declares four whatsapp_source functions and whatsapp_book_answer and adds two; one index on partner_assessments, no other table.
      '0264_whatsapp_source_judge_2.sql',
      // 0265_phone_inbound_own_time.sql (M065, a caller's own time) re-declares schedule_phone_appointment plus marked blocks; it alters none of these tables.
      '0265_phone_inbound_own_time.sql',
      // 0266_phone_inbound_own_time_confirm.sql (the same rule where the call itself confirms) re-declares confirm_candidate_voice_callback; it alters none of these tables.
      '0266_phone_inbound_own_time_confirm.sql',
      // 0267_whatsapp_call_offer_held.sql ("Call me now" only while a call can go out) re-declares three whatsapp_tap functions of 0230 and adds one; no table.
      '0267_whatsapp_call_offer_held.sql',
    ]);
  });

  it('creates exactly the five tables and touches no other table', () => {
    const created = [...CODE.matchAll(/create table if not exists screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]);
    expect(created).toEqual([...TABLES]);
    const touched = [...CODE.matchAll(/\b(?:alter table|insert into|update|delete from|truncate|references|on table|comment on table|comment on column)\s+(?:only\s+)?(?:screening_v2\.)?([a-z0-9_]+)/g)]
      .map((m) => m[1]);
    const allowed = new Set<string>([...TABLES, 'ashby_application_links', 'c', 'catalog', 'audit_events']);
    for (const t of touched) expect(allowed.has(t), `unexpected table ${t}`).toBe(true);
    // audit_events is only ever appended to, by the two functions.
    expect([...FLAT.matchAll(/\b(alter table|update|delete from|truncate)\s+screening_v2\.audit_events\b/g)]).toEqual([]);
    expect([...FLAT.matchAll(/insert into screening_v2\.audit_events\b/g)]).toHaveLength(2);
  });

  it('is additive: no ALTER of an existing table, no DROP, no rewrite, no data change outside the function', () => {
    expect(FLAT).not.toMatch(/\bdrop (table|column|view|function|index|trigger|constraint|policy)\b/);
    expect(FLAT).not.toMatch(/\balter (column|view|function)\b/);
    // The only ALTERs enable RLS on the new tables.
    for (const m of FLAT.matchAll(/alter table screening_v2\.([a-z0-9_]+) ([a-z ]+?);/g)) {
      expect(TABLES as readonly string[]).toContain(m[1]);
      expect(m[2]).toBe('enable row level security');
    }
    let outside = FLAT;
    for (const name of [FUNCTION, LABEL_FUNCTION]) outside = outside.replace(functionBody(name).replace(/\s+/g, ' ').trim(), '');
    expect(outside).not.toMatch(/\b(insert into|update screening_v2|delete from|truncate|merge into)\b/);
  });

  it('never writes a link, a candidate or an assessment', () => {
    expect(FLAT).not.toMatch(/(insert into|update|delete from)\s+screening_v2\.(ashby_application_links|candidates|assessments)\b/);
    expect(FLAT).not.toMatch(/\bscreening_v2\.(candidates|assessments)\b/);
  });

  it('sets a short lock timeout before any DDL, and reloads the schema cache at the end', () => {
    const lock = CODE.indexOf("set local lock_timeout = '10s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(CODE.indexOf('create table'));
    expect(CODE.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
});

describe('0138 security posture', () => {
  it.each(TABLES)('%s: RLS on, no browser grant, service_role only', (table) => {
    expect(FLAT).toContain(`alter table screening_v2.${table} enable row level security;`);
    expect(FLAT).toContain(`revoke all on screening_v2.${table} from anon, authenticated, public;`);
    expect(FLAT).toContain(`grant all privileges on screening_v2.${table} to service_role;`);
    expect(FLAT).toMatch(new RegExp(`comment on table screening_v2\\.${table} is`));
  });

  it('declares no policy and grants nothing to a browser role', () => {
    expect(FLAT).not.toMatch(/\bcreate policy\b/);
    expect(FLAT).not.toMatch(/\bgrant [a-z, ]+ to (anon|authenticated|public)\b/);
  });

  it.each([FUNCTION, LABEL_FUNCTION])('%s is SECURITY DEFINER, pins search_path, and only service_role may run it', (name) => {
    const body = functionBody(name);
    expect(body).toMatch(/security definer/);
    expect(body).toMatch(/set search_path = pg_catalog, screening_v2/);
    expect(FLAT).toContain(`revoke all on function screening_v2.${name}(${SIGNATURES[name]}) from public, anon, authenticated;`);
    expect(FLAT).toContain(`grant execute on function screening_v2.${name}(${SIGNATURES[name]}) to service_role;`);
  });

  it.each([FUNCTION, LABEL_FUNCTION])('%s needs the admin, and writes its audit row after its change, in the same body (S2-3)', (name) => {
    const body = functionBody(name).replace(/\s+/g, ' ');
    // Refused before any write when no admin is named.
    const actor = body.indexOf("if p_actor_id is null then return jsonb_build_object('status', 'actor_required');");
    expect(actor).toBeGreaterThan(-1);
    const audit = body.indexOf('insert into screening_v2.audit_events');
    expect(audit).toBeGreaterThan(actor);
    expect(body.slice(audit)).toMatch(/^insert into screening_v2\.audit_events \(actor_id, actor_type, action, target_type, target_id, result, metadata\) values \(p_actor_id, 'recruiter', 'config_changed', /);
    // The change comes first; nothing is written to the catalogue after the audit row.
    const lastWrite = Math.max(body.lastIndexOf('update screening_v2.ashby_stage_catalog'), body.lastIndexOf('insert into screening_v2.ashby_stage_catalog'));
    expect(lastWrite).toBeGreaterThan(actor);
    expect(lastWrite).toBeLessThan(audit);
    // No exception handler: an audit insert Postgres refuses rolls the change back with it.
    expect(body).not.toMatch(/\bexception\b/);
  });

  it('audits under an action the newest chk_audit_action admits, so that constraint is not re-created', () => {
    const files = readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort();
    let list = '';
    for (const f of files) {
      const m = /add constraint chk_audit_action check \(\s*action = any \(array\[([\s\S]*?)\]\)/.exec(readFileSync(path.join(migrations, f), 'utf8'));
      if (m) list = m[1];
    }
    expect(list).toContain("'config_changed'");
    expect(FLAT).not.toMatch(/chk_audit_action/);
  });

  it('the label function stores what it is given, refuses a label and a source that do not pair, and answers the label it replaced', () => {
    const body = functionBody(LABEL_FUNCTION).replace(/\s+/g, ' ');
    expect(body).toContain("p_milestone not in ('christy','r1','r2','r3','r4','r5','reference','offer','hired','archived','other')");
    expect(body).toContain("if (p_milestone is null) <> (p_milestone_source is null) or (p_milestone_source is not null and p_milestone_source not in ('admin','default')) then");
    expect(body).toContain('select * into v_from from screening_v2.ashby_stage_catalog where stage_id = p_stage_id for update;');
    expect(body).toContain("'milestone_from', v_from.milestone, 'milestone_source_from', v_from.milestone_source, 'milestone_to', v_to.milestone, 'milestone_source', v_to.milestone_source");
    expect(body).not.toMatch(/\bdelete\b/);
  });
});

describe('0138 columns, keys and constraints', () => {
  it('the catalogue has the plan columns, keyed on the Ashby stage id', () => {
    const cols = columns('ashby_stage_catalog');
    expect([...cols.keys()]).toEqual([
      'stage_id', 'provider', 'interview_plan_id', 'title', 'stage_type', 'order_in_plan', 'stage_group_id',
      'milestone', 'milestone_source', 'milestone_set_at', 'source', 'first_seen_at', 'last_seen_at', 'not_in_plan_since',
      'updated_at',
    ]);
    expect(cols.get('stage_id')).toMatch(/^text primary key/);
    // S2-4: a stage Ashby removes is marked, never deleted, and never before it was seen.
    expect(cols.get('not_in_plan_since')).toBe('timestamptz');
    expect(CODE).toMatch(/constraint chk_ashby_stage_catalog_not_in_plan check \(\s*not_in_plan_since is null or not_in_plan_since >= first_seen_at\)/);
  });

  it('the milestone CHECK is exactly the allowed set the API offers', () => {
    const m = /constraint chk_ashby_stage_catalog_milestone check \(\s*milestone is null or milestone in \(([^)]*)\)\s*\)/.exec(CODE);
    expect(m).not.toBeNull();
    const values = m![1].split(',').map((v) => v.trim().replace(/'/g, ''));
    expect(values).toEqual([...STAGE_MILESTONES]);
  });

  it('who set a label is admin or default, never a staff id, and is set exactly when a label is', () => {
    expect(CODE).toMatch(/constraint chk_ashby_stage_catalog_milestone_source check \(\s*milestone_source is null or milestone_source in \('admin','default'\)\)/);
    expect(CODE).toMatch(/constraint chk_ashby_stage_catalog_milestone_pair check \(\s*\(milestone is null\) = \(milestone_source is null\)\)/);
    expect(CODE).toMatch(/constraint chk_ashby_stage_catalog_source check \(source in \('plan','history'\)\)/);
  });

  it('every Ashby id is identifier-shaped and at most 256 long (the API rule), with no regex bound Postgres refuses', () => {
    // Postgres caps a regex bound at 255, so `{1,256}` raises 2201B on the first
    // row checked. The length is a separate test; the API's ID_RE is 256 too.
    const ids: Array<[string, string]> = [
      ['chk_ashby_stage_catalog_stage_id', 'stage_id'],
      ['chk_ashby_stage_catalog_plan_id', 'interview_plan_id'],
      ['chk_ashby_stage_catalog_group_id', 'stage_group_id'],
      ['chk_ashby_application_progress_stage', 'current_stage_id'],
      ['chk_ashby_application_progress_job', 'current_job_id'],
      ['chk_ashby_application_progress_reason', 'archive_reason_id'],
      ['chk_ashby_application_stage_intervals_history', 'history_id'],
      ['chk_ashby_application_stage_intervals_stage', 'stage_id'],
      ['chk_ashby_archive_reasons_id', 'reason_id'],
    ];
    for (const [name, col] of ids) {
      const check = new RegExp(`constraint ${name} check \\(([\\s\\S]*?)\\),?\\n`).exec(CODE)?.[1] ?? '';
      expect(check, name).toContain(`${col} ~ '^[A-Za-z0-9_.:-]+$' and length(${col}) <= 256`);
    }
    expect(CODE).not.toMatch(/\{\d+,(25[6-9]|2[6-9]\d|[3-9]\d\d|\d{4,})\}/);
  });

  it("Ashby's stage type is open text with an identifier shape, not a closed list", () => {
    const check = /constraint chk_ashby_stage_catalog_stage_type check \(([^\n]*)\)/.exec(CODE)?.[1] ?? '';
    expect(check).toContain("stage_type ~ '^[A-Za-z0-9_.:-]{1,64}$'");
    expect(check).not.toMatch(/\bin \(/);
  });

  it('progress: one row per link, cascades with it, closed status, claim order index', () => {
    const cols = columns('ashby_application_progress');
    expect([...cols.keys()]).toEqual([
      'id', 'application_link_id', 'status', 'current_stage_id', 'current_stage_entered_at', 'current_job_id',
      'archive_reason_id', 'archive_reason_type', 'archived_at', 'ashby_updated_at', 'last_checked_at',
      'next_check_at', 'check_error_code', 'attempts', 'created_at', 'updated_at',
    ]);
    expect(cols.get('application_link_id')).toBe('uuid not null references screening_v2.ashby_application_links(id) on delete cascade');
    expect(CODE).toMatch(/constraint uq_ashby_application_progress_link unique \(application_link_id\)/);
    expect(CODE).toMatch(/constraint chk_ashby_application_progress_status check \(\s*status is null or status in \('Active','Hired','Archived','Lead'\)\)/);
    expect(cols.get('next_check_at')).toBe('timestamptz not null default now()');
    expect(FLAT).toMatch(/create index if not exists idx_ashby_application_progress_due on screening_v2\.ashby_application_progress \(next_check_at\)/);
  });

  it('intervals: unique on the Ashby history id, cascade with the link, moved_by_person is a nullable boolean', () => {
    const cols = columns('ashby_application_stage_intervals');
    expect([...cols.keys()]).toEqual([
      'id', 'application_link_id', 'history_id', 'stage_id', 'stage_title_seen', 'entered_at', 'left_at',
      'stage_number', 'moved_by_person', 'first_seen_at', 'last_seen_at', 'gone_at',
    ]);
    expect(cols.get('application_link_id')).toBe('uuid not null references screening_v2.ashby_application_links(id) on delete cascade');
    expect(CODE).toMatch(/constraint uq_ashby_application_stage_intervals_history unique \(history_id\)/);
    // true, false or unknown: the type itself is the closed set.
    expect(cols.get('moved_by_person')).toBe('boolean');
    expect(FLAT).toMatch(/create index if not exists idx_ashby_application_stage_intervals_link on screening_v2\.ashby_application_stage_intervals \(application_link_id, entered_at\)/);
    expect(FLAT).toMatch(/create index if not exists idx_ashby_application_stage_intervals_stage on screening_v2\.ashby_application_stage_intervals \(stage_id\)/);
  });

  it("archive reasons hold Ashby's own catalogue, keyed on its id", () => {
    const cols = columns('ashby_archive_reasons');
    expect([...cols.keys()]).toEqual(['reason_id', 'text', 'reason_type', 'is_archived', 'first_seen_at', 'last_seen_at']);
    expect(cols.get('reason_id')).toMatch(/^text primary key/);
  });

  it('runs: counts and a closed mode, no ids', () => {
    const cols = columns('ashby_progress_runs');
    expect([...cols.keys()]).toEqual(['id', 'started_at', 'finished_at', 'checked', 'changed', 'errors_by_code', 'mode']);
    expect(CODE).toMatch(/constraint chk_ashby_progress_runs_mode check \(mode in \('sweep','backfill'\)\)/);
    expect(CODE).toMatch(/constraint chk_ashby_progress_runs_errors check \(\s*jsonb_typeof\(errors_by_code\) = 'object' and octet_length\(errors_by_code::text\) <= 2048\)/);
  });

  it('no column can hold personal data, a staff id or free text about a candidate', () => {
    const forbidden = /^(name|email|phone|phone_e164|phone_raw|resume|resume_text|candidate_name|actor_id|actorid|staff_id|user_id|owner_id|offer_amount|salary|compensation|notes?|comment|custom_fields|hiring_team|feedback)$/;
    for (const table of TABLES) {
      for (const col of columns(table).keys()) expect(col, `${table}.${col}`).not.toMatch(forbidden);
    }
    // Every text column is bounded or format-checked.
    for (const table of TABLES) {
      for (const [col, decl] of columns(table)) {
        if (!/^text\b/.test(decl)) continue;
        expect(CODE, `${table}.${col} must be bounded`).toMatch(new RegExp(`check \\([^;]*?(length\\(${col}\\)|\\b${col} ~ |\\b${col} in \\(|\\b${col} = )`));
      }
    }
  });
});

describe('0138 refresh function', () => {
  it('never deletes and never overwrites an admin label; every other label is the default computed today', () => {
    const body = functionBody().replace(/\s+/g, ' ');
    expect(body).not.toMatch(/\bdelete\b/);
    expect(body).toMatch(/on conflict \(stage_id\) do nothing/);
    // S2-2: a default frozen at first sight left a renamed R2, a retyped R4 and
    // a moved Christy stage on their old labels. Only an admin's label is kept.
    expect(body).toContain("milestone = case when c.milestone_source = 'admin' then c.milestone else r.default_milestone end");
    expect(body).toContain(
      "milestone_source = case when c.milestone_source = 'admin' then c.milestone_source when r.default_milestone is not null then 'default' end",
    );
    expect(body).not.toMatch(/coalesce\(c\.milestone,/);
    // first_seen_at keeps its insert default: the update never assigns it.
    expect(body).not.toMatch(/first_seen_at\s*=/);
  });

  it('marks a stage a plan it read no longer lists, only for plans it read, and clears the mark when the stage is back (S2-4)', () => {
    const body = functionBody().replace(/\s+/g, ' ');
    expect(body).toContain('not_in_plan_since = null,');
    expect(body).toContain('update screening_v2.ashby_stage_catalog as c set not_in_plan_since = greatest(now(), c.first_seen_at)');
    expect(body).toContain('where c.not_in_plan_since is null and c.interview_plan_id in ( select x.interview_plan_id from jsonb_to_recordset(p_stages) as x(interview_plan_id text) where x.interview_plan_id is not null)');
    expect(body).toContain('and not exists ( select 1 from jsonb_to_recordset(p_stages) as y(stage_id text) where y.stage_id = c.stage_id)');
  });

  it('refuses a default outside the allowed set before writing anything', () => {
    const body = functionBody();
    expect(body).toMatch(/invalid_default_milestone/);
    expect(body.indexOf('invalid_default_milestone')).toBeLessThan(body.indexOf('insert into'));
  });

  it('answers counts only, a moved default apart from a new one', () => {
    expect(functionBody().replace(/\s+/g, ' ')).toContain(
      "jsonb_build_object('status', 'ok', 'inserted', v_inserted, 'updated', v_updated, 'defaulted', v_defaulted, 'redefaulted', v_redefaulted, 'left_plan', v_left)",
    );
  });
});

describe('0138 registration', () => {
  it('the policy suite proves both functions audit in their own transaction', () => {
    expect(POLICY).toMatch(/0138: a label whose audit row is refused is not written/);
    expect(POLICY).toMatch(/0138: a refresh whose audit row is refused writes nothing/);
    expect(POLICY).toMatch(/0138: each label writes one audit row in its own transaction/);
  });

  it('the policy suite has a 0138 section covering RLS, grants, cascade, uniques and every closed value', () => {
    expect(POLICY).toContain('-- 0138:');
    for (const table of TABLES) expect(POLICY).toContain(`'${table}'`);
    for (const value of STAGE_MILESTONES) expect(POLICY).toContain(`'${value}'`);
    for (const status of ['Active', 'Hired', 'Archived', 'Lead']) expect(POLICY).toContain(`'${status}'`);
    expect(POLICY).toMatch(/0138: .*cascade/i);
    expect(POLICY).toMatch(/0138: .*refresh never overwrites an admin label/i);
  });

  it('docs/data-classification.md classifies all five tables', () => {
    expect(CLASSIFICATION).toContain('0138_ashby_pipeline_progress.sql');
    for (const table of TABLES) expect(CLASSIFICATION).toContain(`screening_v2.${table}`);
  });
});
