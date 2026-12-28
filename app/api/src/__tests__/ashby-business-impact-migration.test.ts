/**
 * 0140: the business-impact read model (M031 S5), read from the migration's text.
 *
 * The numbers run for real on the complete schema in
 * app/supabase/tests/ashby_impact_assert.sql (scripts/test-ashby-impact.sh,
 * inside supabase-check), and the security posture in policy_tests.sql
 * (section "0140"). These checks pin what keeps the migration safe and in
 * step with the API:
 *
 *   1. additive only: two NEW tables, one NEW view, six NEW functions; nothing
 *      that exists is altered, dropped, updated or deleted; the only rows it
 *      writes outside the new tables are the switch's own audit rows;
 *   2. the tables are RLS-on and service-role only; the view runs as its
 *      caller; every function is SECURITY DEFINER with a pinned search_path
 *      and is executable by service_role only;
 *   3. the tables hold no personal data, and the one function that hands out
 *      a name hands out only the contract's fields;
 *   4. the visibility rule (D-M031-5) is the candidate page's: owner scope =
 *      owner_id equal, a row with no candidate hidden from it;
 *   5. the database's vocabulary is the API's (lib/impact.ts);
 *   6. the SQL suites are registered and run in CI.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMPACT_OUTCOMES, IMPACT_STEPS, IMPACT_TIMINGS, IMPACT_VERDICTS } from '../lib/impact.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const migrations = path.resolve(here, '../../../supabase/migrations');
const FILE = '0140_ashby_business_impact.sql';
const SQL = readFileSync(path.join(migrations, FILE), 'utf8').replace(/\r\n/g, '\n');
const CODE = SQL.replace(/--[^\n]*/g, '');
const FLAT = CODE.replace(/\s+/g, ' ').trim();
const read = (p: string) => readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const POLICY = read('app/supabase/tests/policy_tests.sql');
const ASSERT = read('app/supabase/tests/ashby_impact_assert.sql');
const RUNNER = read('scripts/test-ashby-impact.sh');
const SUITE = read('scripts/supabase-test.sh');
const CI = read('.github/workflows/supabase-ci.yml');
const CLASSIFICATION = read('docs/data-classification.md');

const FUNCTIONS: Record<string, string> = {
  impact_application_rows: 'date, date, uuid, boolean, timestamptz',
  impact_summary: 'date, date, uuid, boolean, timestamptz',
  impact_candidates: 'date, date, uuid, text, text, text, text, boolean, text, uuid, integer, integer, boolean, timestamptz',
  ashby_impact_mapping_settings: '',
  set_ashby_impact_exclusion: 'uuid, boolean, uuid',
  mark_ashby_application_links_erased: 'uuid',
};

function functionBody(name: string): string {
  const start = CODE.indexOf(`create or replace function screening_v2.${name}(`);
  expect(start, `${name} must be created`).toBeGreaterThan(-1);
  const end = CODE.indexOf('\n$$;', start);
  expect(end).toBeGreaterThan(start);
  return CODE.slice(start, end);
}

describe('0140 shape', () => {
  it('is the only 0140 migration, only S4\'s 0141 and the M034/M035 R1 Meet migrations follow it, and only S3\'s 0139 sits between it and 0138', () => {
    const files = readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort();
    expect(files.filter((f) => f.startsWith('0140_'))).toEqual([FILE]);
    // 0141_ashby_progress_nudge.sql (M031 S4, the webhook nudge) adds one function over the 0138
    // progress table and nothing this read model depends on.
    // 0142_r1_meet_bookings.sql (M034 S02, R1 Meet bookings) touches none of these tables.
    // 0143_r1_meet_public_bookings.sql (M035 S01, public R1 Meet bookings) touches none of these tables.
    // 0144_r1_meet_public_import.sql (M035 S12) redeclares v_ashby_application_impact as this file's view plus one marked hunk that leaves r1_public_booking links out (pinned in r1-meet-public-import-migration.test.ts); the text pinned here is unchanged.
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
      // and one on job_queue; it changes no table, view or function this read model uses.
      '0181_m045_reap_and_backfill_indexes.sql',
      // 0182_staff_access_check.sql (M045 S7) adds one read-only access function over the allowlist,
      // the memberships and the auth login and session; it touches nothing this test pins.
      '0182_staff_access_check.sql',
      // 0183_candidates_rubric_filter.sql (rubric filter) adds three read-only scorecard functions; it changes
      // no table, view or function this read model uses.
      '0183_candidates_rubric_filter.sql',
      // 0184_m045_funnel_rollup_diff.sql (M045 S6) adds refresh_funnel_rollup_diff and its job-table
      // helper, which write only the funnel roll-up tables; it touches nothing this test pins.
      '0184_m045_funnel_rollup_diff.sql',
      // 0185_m045_r1_list_and_detail_reads.sql (M045 S13) adds one index on interview_rounds and two read-only
      // functions (r1_queue_search, candidate_session_word_counts); it touches nothing this test pins.
      '0185_m045_r1_list_and_detail_reads.sql',
      // 0186_m045_phone_due_read.sql (M045 S5a) adds three read-only phone due functions; it changes no table, view or function this read model uses.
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
      // 0199_phone_dial_limit.sql (three dials per cycle) adds three phone helper functions and re-lifts
      // admit_phone_attempt; it touches nothing this test pins.
      '0199_phone_dial_limit.sql',
      // 0200_phone_dial_limit_close.sql (one-time close of waiting cycles already at the 0199 limit) is one
      // do block writing phone_engagements rows and their ledger rows; it declares no function and touches
      // nothing this test pins.
      '0200_phone_dial_limit_close.sql',
      // 0201_hiku_read_access.sql (M047 reads) adds a NOLOGIN role, the hiku_read views and one read-only function
      // owned by that role; it alters no table and touches nothing this test pins.
      '0201_hiku_read_access.sql',
      // 0202_hiku_memory_and_agents.sql (M047 slice M) adds three NEW hiku_* tables (memory, own agents, a chat's
      // agent) and their guard triggers; it alters no existing table and touches nothing this test pins.
      '0202_hiku_memory_and_agents.sql',
      // 0203_hiku_change_log.sql (M047 writes, R71) adds the Ask Hiku change log table, its guard trigger and
      // one erase function; it alters no table and touches nothing this test pins.
      '0203_hiku_change_log.sql',
      // 0204_ashby_thin_scorecard_backfill.sql (request 2A, the thin-call scorecard backfill) adds one read-only,
      // service-role-only list function over the Ashby links and their newest assessments; it writes nothing and
      // touches nothing this test pins.
      '0204_ashby_thin_scorecard_backfill.sql',
      // 0205_ashby_ta_feedback.sql (the TA feedback store for bot calibration) adds four NEW service-role tables,
      // their functions and an AFTER INSERT trigger on the erasure list; it changes no column, constraint or
      // function this test pins.
      '0205_ashby_ta_feedback.sql',
      // 0206_calibration_reads.sql (the Calibration page's reads) adds read-only functions over 0205's tables,
      // the list facts and the progress tables; it touches nothing this test pins.
      '0206_calibration_reads.sql',
      // 0207_candidate_list_groups.sql (the Candidates page's groups and date filters) adds five list facts
      // columns, read-only position and filter functions, the list reads' successors and statement triggers on
      // the stage catalogue; it touches nothing this test pins.
      '0207_candidate_list_groups.sql',
      // 0208_phone_routing_lanes.sql (cold / warm routing) adds lane columns to ashby_job_mappings and
      // ashby_application_links, three phone_routing_* tables and the routing functions, and re-lifts three
      // phone functions; it touches no table, column or function this test pins.
      '0208_phone_routing_lanes.sql',
      // 0209_impact_routing_lane.sql re-declares v_ashby_application_impact (0144) and its 0190 copies with one
      // marked hunk that leaves New Lead (cold) leads out (pinned by phone-routing-migration.test.ts and
      // impact-facts-migration.test.ts); the view's columns are unchanged.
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
    const between = files.slice(files.indexOf('0138_ashby_pipeline_progress.sql') + 1, files.indexOf(FILE));
    expect(between).toEqual(['0139_ashby_progress_worker.sql']);
  });

  it('creates exactly two tables, one view and the six functions, and nothing else', () => {
    expect([...CODE.matchAll(/create table if not exists screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]))
      .toEqual(['ashby_impact_exclusions', 'ashby_erased_application_links']);
    expect([...CODE.matchAll(/create or replace view screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1])).toEqual(['v_ashby_application_impact']);
    expect([...CODE.matchAll(/create or replace function screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1]).sort())
      .toEqual(Object.keys(FUNCTIONS).sort());
    expect(CODE).not.toMatch(/create (unique )?index|create trigger|create type|create sequence|create policy/i);
  });

  it('is additive only: nothing that exists is altered, dropped, truncated, updated or deleted', () => {
    expect(CODE).not.toMatch(
      /\balter (table|view|function|type|index)\b(?! screening_v2\.(ashby_impact_exclusions|ashby_erased_application_links) enable row level security)/i,
    );
    expect(CODE).not.toMatch(/\bdrop\s+(table|view|function|index|trigger|type|column|constraint|policy|schema)\b/i);
    expect(CODE).not.toMatch(/\btruncate\b/i);
    expect(CODE).not.toMatch(/\bdelete\s+from\b/i);
    expect(CODE).not.toMatch(/\bupdate\s+(only\s+)?screening_v2\./i);
    // The only rows it inserts: the switch, the switch's own audit row, and the erasure list.
    expect([...CODE.matchAll(/insert into screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1]).sort())
      .toEqual(['ashby_erased_application_links', 'ashby_impact_exclusions', 'audit_events']);
    // An update of the switch row is its upsert's ON CONFLICT, on its own table only; the list never updates.
    expect([...CODE.matchAll(/\bon conflict \(([a-z_]+)\) do update/g)].map((m) => m[1])).toEqual(['job_mapping_id']);
    expect([...CODE.matchAll(/\bon conflict \(([a-z_]+)\) do nothing/g)].map((m) => m[1])).toEqual(['application_link_id']);
  });

  it('never writes a link, candidate, assessment or request, and never re-creates the audit action CHECK', () => {
    for (const table of ['ashby_application_links', 'candidates', 'assessments', 'ashby_job_mappings', 'phone_engagements', 'call_sessions',
      'data_subject_requests', 'ashby_application_progress', 'ashby_application_stage_intervals']) {
      expect(FLAT).not.toMatch(new RegExp(`(insert into|update|delete from) screening_v2\\.${table}\\b`));
    }
    expect(CODE).not.toMatch(/chk_audit_action/);
    expect(functionBody('set_ashby_impact_exclusion')).toContain("'config_changed'");
  });

  it('the switch table: RLS on, service-role only, follows its mapping on delete, holds no personal data', () => {
    expect(FLAT).toContain('alter table screening_v2.ashby_impact_exclusions enable row level security;');
    expect(FLAT).toContain('revoke all on screening_v2.ashby_impact_exclusions from anon, authenticated, public;');
    expect(FLAT).toContain('grant all privileges on screening_v2.ashby_impact_exclusions to service_role;');
    expect(FLAT).toContain('job_mapping_id uuid primary key references screening_v2.ashby_job_mappings(id) on delete cascade');
    const body = CODE.slice(CODE.indexOf('create table if not exists screening_v2.ashby_impact_exclusions'), CODE.indexOf('\n);', CODE.indexOf('create table if not exists screening_v2.ashby_impact_exclusions')));
    const columns = [...body.matchAll(/^\s{2}([a-z_]+)\s/gm)].map((m) => m[1]).filter((c) => c !== 'constraint');
    expect(columns).toEqual(['job_mapping_id', 'excluded', 'created_at', 'updated_at']);
  });

  it('the erasure list: RLS on, service-role only, follows its link on delete, a link id and a time only', () => {
    expect(FLAT).toContain('alter table screening_v2.ashby_erased_application_links enable row level security;');
    expect(FLAT).toContain('revoke all on screening_v2.ashby_erased_application_links from anon, authenticated, public;');
    expect(FLAT).toContain('grant all privileges on screening_v2.ashby_erased_application_links to service_role;');
    expect(FLAT).toContain(
      'application_link_id uuid primary key references screening_v2.ashby_application_links(id) on delete cascade',
    );
    const at = CODE.indexOf('create table if not exists screening_v2.ashby_erased_application_links');
    const body = CODE.slice(at, CODE.indexOf('\n);', at));
    expect([...body.matchAll(/^\s{2}([a-z_]+)\s/gm)].map((m) => m[1])).toEqual(['application_link_id', 'created_at']);
    // The view reads it, so it must exist before the view does.
    expect(at).toBeLessThan(CODE.indexOf('create or replace view screening_v2.v_ashby_application_impact'));
  });

  it('the erasure list lists every link of the person, only under a deletion request, and writes nothing else', () => {
    const body = functionBody('mark_ashby_application_links_erased').replace(/\s+/g, ' ');
    expect(body).toContain(
      "if not exists ( select 1 from screening_v2.data_subject_requests d where d.candidate_id = p_candidate_id and d.request_type = 'delete' and d.request_status in ('pending', 'in_progress', 'fulfilled') ) then return jsonb_build_object('status', 'no_erasure_request');",
    );
    // Every link of the person: no terminal-state filter, so an already-terminal link is listed too.
    expect(body).toContain(
      'insert into screening_v2.ashby_erased_application_links (application_link_id) select l.id from screening_v2.ashby_application_links l where l.candidate_id = p_candidate_id on conflict (application_link_id) do nothing;',
    );
    expect(body).not.toMatch(/terminal_state|terminal_reason/);
    expect([...body.matchAll(/insert into screening_v2\.([a-z0-9_]+)/g)].map((m) => m[1])).toEqual(['ashby_erased_application_links']);
  });

  it('the view runs as its caller and only service_role reads it', () => {
    expect(FLAT).toContain('create or replace view screening_v2.v_ashby_application_impact with (security_invoker = true) as');
    expect(FLAT).toContain('revoke all on screening_v2.v_ashby_application_impact from anon, authenticated, public;');
    expect(FLAT).toContain('grant select on screening_v2.v_ashby_application_impact to service_role;');
  });

  it.each(Object.entries(FUNCTIONS))('%s is SECURITY DEFINER, pins search_path, and only service_role may run it', (name, sig) => {
    const body = functionBody(name).replace(/\s+/g, ' ');
    expect(body).toMatch(/ security definer set search_path = pg_catalog, screening_v2 as \$\$/);
    expect(FLAT).toContain(`revoke all on function screening_v2.${name}(${sig}) from public, anon, authenticated;`);
    expect(FLAT).toContain(`grant execute on function screening_v2.${name}(${sig}) to service_role;`);
  });

  it('only the switch and the erasure list write: every other function is STABLE', () => {
    for (const name of ['impact_application_rows', 'impact_summary', 'impact_candidates', 'ashby_impact_mapping_settings']) {
      expect(functionBody(name).replace(/\s+/g, ' '), name).toMatch(/\blanguage (sql|plpgsql) stable security definer\b/);
    }
    for (const name of ['set_ashby_impact_exclusion', 'mark_ashby_application_links_erased']) {
      expect(functionBody(name).replace(/\s+/g, ' '), name).toMatch(/\blanguage plpgsql security definer\b/);
    }
  });
});

describe('0140 personal data', () => {
  it('no code reads an email, a phone, a resume, an Ashby actor or a candidate free-text column', () => {
    // The COMMENT ON texts say what is NOT there ("no email, phone ..."), so they are left out.
    const statements = CODE.replace(/\bcomment on [\s\S]*?';\n/g, '');
    expect(statements).not.toMatch(/\bemail\b|phone_e164|phone_raw|\bparsed\b|resume|actorId|moved_by_person|external_candidate_id|custom_?fields|offer_amount|salary/i);
    // The one actor the migration names is the switch's audit row: the admin's own id, in audit_events.
    expect([...CODE.matchAll(/(?<!p_)\bactor_id\b/g)].length).toBe(1);
    expect(FLAT).toContain(
      'insert into screening_v2.audit_events (actor_id, actor_type, action, target_type, target_id, result, metadata) values (p_actor_id, ',
    );
  });

  it('the summary and its rows carry no candidate name, only counts, ids, codes, times and stage titles', () => {
    expect(functionBody('impact_summary')).not.toMatch(/\.name\b|candidates\b/);
    expect(functionBody('impact_application_rows')).not.toMatch(/\.name\b|screening_v2\.candidates/);
    const view = CODE.slice(CODE.indexOf('create or replace view'), CODE.indexOf('comment on view'));
    expect(view).not.toMatch(/\.name\b/);
    // The view reads ONE candidate column, the appeal block, as a flag.
    expect([...view.matchAll(/screening_v2\.candidates\b/g)]).toHaveLength(1);
    expect([...new Set([...view.matchAll(/\bcand\.([a-z_]+)/g)].map((m) => m[1]))].sort()).toEqual(['decision_use_blocked_at', 'id']);
  });

  it('a list row is built from the contract\'s eleven fields only: name and role from the candidate record', () => {
    const body = functionBody('impact_candidates');
    const row = body.slice(body.indexOf("'candidateId'"), body.indexOf("'lastMoveAt'") + 40);
    const keys = [...row.matchAll(/'([a-zA-Z]+)',/g)].map((m) => m[1]);
    expect(keys).toEqual([
      'candidateId', 'name', 'roleTitle', 'verdict', 'score', 'provisional',
      'currentStageTitle', 'currentMilestone', 'status', 'enteredChristyAt', 'lastMoveAt',
    ]);
    expect(body).toContain('c.name as cand_name');
    expect(body).toContain('ro.title as role_title');
  });

  it('archive reasons reach the summary from Ashby\'s catalogue only (ashby_archive_reasons.text), never typed text', () => {
    expect(FLAT).toContain('left join screening_v2.ashby_archive_reasons ar on ar.reason_id = base.archive_reason_id');
    expect(FLAT).toContain('ar.text as archive_reason_text');
    expect(functionBody('impact_summary').replace(/\s+/g, ' ')).toContain('limit 5');
  });

  it('erased and restricted subjects are left out: the erasure list, a link the erasure terminated, a request', () => {
    const view = CODE.slice(CODE.indexOf('create or replace view'), CODE.indexOf('comment on view')).replace(/\s+/g, ' ');
    expect(view).toContain(
      "where l.provider = 'ashby' and not exists ( select 1 from screening_v2.ashby_erased_application_links e where e.application_link_id = l.id) and l.terminal_reason is distinct from 'subject_erasure'",
    );
    expect(view).toContain("and d.request_type in ('restrict', 'delete') and d.request_status in ('pending', 'in_progress', 'fulfilled')");
  });
});

describe('0140 visibility (D-M031-5)', () => {
  it('owner scope is the candidate page\'s rule: owner_id equal, and a row with no candidate is hidden', () => {
    const body = functionBody('impact_candidates').replace(/\s+/g, ' ');
    expect(body).toContain("not (p_scope = 'owner' and (c.id is null or c.owner_id is distinct from p_owner_id)) as visible");
    expect(body).toContain("if p_scope is null or p_scope not in ('all', 'owner') or (p_scope = 'owner' and p_owner_id is null) then return jsonb_build_object('status', 'invalid_scope');");
  });

  it('what a viewer cannot open is counted and never paged: only visible rows are numbered', () => {
    const body = functionBody('impact_candidates').replace(/\s+/g, ' ');
    expect(body).toContain('count(*) filter (where s.visible)::integer as total, count(*) filter (where not s.visible)::integer as hidden');
    expect(body).toContain('from s where s.visible');
    expect(body).toContain('order by s.last_move_at desc nulls last, s.came_in_at desc, s.application_link_id');
  });

  it('an appeal-blocked verdict is suppressed everywhere: out of the verdict table and its lists, and blank on a row', () => {
    const body = functionBody('impact_candidates').replace(/\s+/g, ' ');
    // Out of the verdict cells and their lists alike, so no list can be subtracted from its cell.
    expect(functionBody('impact_summary').replace(/\s+/g, ' ')).toContain(
      'left join f on f.n_connected and f.verdict = r.verdict and not f.decision_blocked',
    );
    expect(body).toContain('f.ashby_read and f.n_connected and f.verdict = p_verdict and not f.decision_blocked and case p_outcome');
    expect(body).toContain("'verdict', case when p.decision_blocked then null else p.verdict end");
    expect(body).toContain("'score', case when not p.decision_blocked and p.has_assessment then p.score end");
    expect(body).toContain("'provisional', not p.decision_blocked and p.provisional");
    // Hidden means only "cannot open": the block never moves a row there.
    const visible = /, (not \(p_scope = 'owner'.*?\)\)) as visible/.exec(body);
    expect(visible?.[1]).toBe("not (p_scope = 'owner' and (c.id is null or c.owner_id is distinct from p_owner_id))");
  });

  it('the list reads the same nested rows as the summary', () => {
    expect(functionBody('impact_summary')).toContain('screening_v2.impact_application_rows(v_from, v_to, p_job, p_progress_enabled, v_now)');
    expect(functionBody('impact_candidates')).toContain('screening_v2.impact_application_rows(v_from, v_to, p_job, p_progress_enabled, v_now)');
  });
});

describe('0140 agrees with the API', () => {
  it('the pipeline steps, in order', () => {
    const body = functionBody('impact_summary');
    const steps = body.slice(body.indexOf('steps (idx, step, label) as ('), body.indexOf('sc as ('));
    expect([...steps.matchAll(/\(\d, '([a-z_0-9]+)'/g)].map((m) => m[1])).toEqual([...IMPACT_STEPS]);
    const list = functionBody('impact_candidates');
    expect([...list.matchAll(/when '([a-z_0-9]+)' then \d/g)].map((m) => m[1])).toEqual([...IMPACT_STEPS]);
  });

  it('the verdicts, the outcome columns and the timings', () => {
    const body = functionBody('impact_summary');
    const verdicts = body.slice(body.indexOf('vrows (ord, verdict, label) as ('), body.indexOf('vc as ('));
    expect([...verdicts.matchAll(/\(\d, '([a-z]+)'/g)].map((m) => m[1])).toEqual([...IMPACT_VERDICTS]);
    const columns = body.slice(body.indexOf("'columns', jsonb_build_array("), body.indexOf("'rows', jsonb_agg("));
    expect([...columns.matchAll(/'key', '([a-z_0-9]+)'/g)].map((m) => m[1])).toEqual([...IMPACT_OUTCOMES]);
    const timings = body.slice(body.indexOf('tkeys (ord, key, label) as ('), body.indexOf('tm as ('));
    expect([...timings.matchAll(/\(\d, '([a-z_0-9]+)'/g)].map((m) => m[1])).toEqual([...IMPACT_TIMINGS]);
  });

  it('each cohort week, job row and verdict row is gated on its own reads, not the window\'s', () => {
    const body = functionBody('impact_summary').replace(/\s+/g, ' ');
    // One gate per group: Ashby has been read for one of ITS applications (and the window's gate holds).
    expect([...body.matchAll(/coalesce\(bool_or\(f\.ashby_read and f\.ashby_known\), false\) as rd/g)]).toHaveLength(3);
    for (const k of ['c_fwd', 'c_r1', 'c_r2', 'c_offer', 'c_hired']) {
      expect(body).toContain(`case when wk.rd then round(wk.${k}::numeric / wk.came, 3) end`);
      expect(body).toContain(`case when bj.rd then round(bj.${k}::numeric / bj.came, 3) end`);
    }
    // A verdict row with applications, none read, is null; an empty row follows the window.
    expect(body).toContain("'cells', case when vc.rd or (vc.total = 0 and cov.rd) then jsonb_build_object(");
    // The window's gate is the pipeline's alone now.
    expect(body).not.toMatch(/case when cov\.rd then round\(/);
    expect(body).not.toContain("'cells', case when cov.rd");
  });

  it('medians and p90s are withheld under n 5, and meta says 5', () => {
    const body = functionBody('impact_summary').replace(/\s+/g, ' ');
    expect(body).toContain("'medianDays', case when tm.n >= 5 then round(tm.med::numeric, 2) end");
    expect(body).toContain("'p90Days', case when tm.n >= 5 then round(tm.p90::numeric, 2) end");
    expect(body).toContain("'minTimingN', 5");
  });

  it('Archived-type and Lead-type stages never count as reached', () => {
    expect(FLAT).toContain("(coalesce(c.stage_type, '') in ('Archived', 'Lead') or c.milestone is not distinct from 'archived') as never_reached");
    for (const step of ['r1', 'r2', 'offer', 'hired']) {
      expect(FLAT).toMatch(new RegExp(`\\(not iv\\.never_reached and coalesce\\(iv\\.milestone_rank, 0\\) >= \\d\\) as ${step}\\b`));
    }
  });
});

describe('0140 registration', () => {
  it('the SQL suite runs in supabase-check on the complete chain, in one rolled-back transaction', () => {
    expect(ASSERT.trimStart()).toMatch(/^-- 0140/);
    expect(ASSERT).toMatch(/\nbegin;\n/);
    expect(ASSERT.trimEnd().endsWith('rollback;')).toBe(true);
    expect(RUNNER).toContain('< "$TESTS/ashby_impact_assert.sql"');
    expect(RUNNER).toContain('ON_ERROR_STOP=1');
    expect(SUITE).toContain('bash scripts/test-ashby-impact.sh');
    expect(CI).toContain("- 'scripts/test-ashby-impact.sh'");
  });

  it('the SQL suite covers each case the slice names', () => {
    for (const label of [
      'nests under the step before it',
      'has no share over 100%',
      'a re-application keeps its OWN verdict',
      'a re-screen of the same application takes the newest verdict',
      'a job transfer counts under the job it came from',
      'a skipped stage still reaches R1 and R2',
      'a backward move still counts as moved forward',
      'an Archived stage late in the plan never counts as reaching Offer or R2',
      'archived from the Christy stage',
      'a provisional verdict counts under its verdict',
      'thin evidence is held',
      'browser_primary',
      'IST week edge',
      'under n 5 the median and p90 are null',
      'progress off',
      'coverage 0',
      'a job left out leaves every figure',
      'an interviewer lists only their own candidates',
      'no row of another owner, and no row without a candidate, ever reaches an interviewer',
      'erased and restricted subjects are not in the view',
      'an erased subject whose link was already terminal is in no row',
      'every link of the erased person is listed, the already-terminal one included',
      'listing needs a deletion request for that person',
      'a week none of whose applications Ashby has read shows null Ashby-side shares, never 0',
      'an unread week chosen alone is the same row as inside the 12-week view',
      'an unread job is the same row in the all-jobs view as chosen alone',
      'a row none of whose applications is read shows null cells, never 0',
    ]) {
      expect(ASSERT, label).toContain(label);
    }
  });

  it('the policy suite has a 0140 section for the posture', () => {
    for (const label of [
      '0140: ashby_impact_exclusions exists with RLS enabled, no policy and no browser privilege',
      '0140: ashby_erased_application_links exists with RLS enabled, no policy and no browser privilege',
      '0140: the erasure list holds a link id and a time only, and follows its link on delete (cascade)',
      '0140: v_ashby_application_impact runs as its caller and only service_role may read it',
      '0140: the six impact functions are SECURITY DEFINER, pin search_path, and only service_role may run them',
      '0140: a switch whose audit row is refused is not written',
      '0140: deleting a mapping takes its switch (cascade)',
      '0140: the erasure list lists nothing without a deletion request',
    ]) {
      expect(POLICY, label).toContain(label);
    }
  });

  it('docs/data-classification.md classifies the tables and the view', () => {
    expect(CLASSIFICATION).toContain('0140_ashby_business_impact.sql');
    expect(CLASSIFICATION).toContain('screening_v2.ashby_impact_exclusions');
    expect(CLASSIFICATION).toContain('screening_v2.ashby_erased_application_links');
    expect(CLASSIFICATION).toContain('screening_v2.v_ashby_application_impact');
  });
});
