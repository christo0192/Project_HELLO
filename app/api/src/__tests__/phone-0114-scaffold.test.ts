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
  checkMembers,
} from './support/phone-migration.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(HERE, '../../../supabase/migrations');
const POLICY_TESTS = path.resolve(HERE, '../../../supabase/tests/policy_tests.sql');

const lf = (s: string) => s.replace(/\r\n/g, '\n');
const SQL = lf(MIGRATION_0114);
const stripComments = (s: string) => s.replace(/--[^\n]*/g, '');
const literals = (s: string) => [...stripComments(s).matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]);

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
    expect(names[0]).toBe('0266');
    expect(names[1]).toBe('0265');
    expect(names[2]).toBe('0257');
    expect(names[3]).toBe('0256');
    expect(names[4]).toBe('0255');
    expect(names[5]).toBe('0254');
    expect(names[6]).toBe('0252');
    expect(names[7]).toBe('0246');
    expect(names[8]).toBe('0215');
    expect(names[9]).toBe('0212');
    expect(names[10]).toBe('0208');
    expect(names[11]).toBe('0199');
    expect(names[12]).toBe('0195');
    expect(names[13]).toBe('0168');
    expect(names[14]).toBe('0130');
    expect(names[15]).toBe('0125');
    expect(names[16]).toBe('0114');
    expect(names.indexOf('0114')).toBeLessThan(names.indexOf('0113'));
    expect(names.indexOf('0113')).toBeLessThan(names.indexOf('0112'));
    expect(names.filter((n) => n === '0114')).toHaveLength(1);
  });

  it('points at 0114_phone_outcome_integrity.sql; only R1 migrations, the phone recording-integrity one and the Ashby phone-parsing one follow it', () => {
    expect(path.basename(MIGRATION_0114_PATH)).toBe('0114_phone_outcome_integrity.sql');
    const files = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    expect(files.filter((f) => f.startsWith('0114_'))).toEqual(['0114_phone_outcome_integrity.sql']);
    // Same relaxation #329 applied to 0113. After 0114 only R1-lane migrations
    // (`_r1_` in the name), the M013 S02 phone recording-integrity migration
    // and the M017 Ashby phone-parsing intake migration may follow, and those
    // two are the newest NON-R1 files, in that order (a later R1 migration,
    // e.g. 0126, may sit between or after them).
    // 0132-style fleet-cap migrations (`_phone_fleet_daily_cap_<n>.sql`) may follow too, and are
    // set aside like R1 ones: they redeclare only phone_max_daily_dials(), a constant no extractor
    // reads (phone-0132-daily-cap.test.ts pins that).
    // 0133_dexity_access_domain.sql (company domain switch) redefines only the dashboard
    // access-allowlist RPCs — no phone body — so, like the R1 lane, it is exempt by exact name.
    // 0134_ashby_recommendation_tags.sql (Christy verdict tags) redefines only Ashby outbox RPCs
    // (enqueue/claim_ashby_operation plus two new ones) — no phone body — so it is exempt by exact name too.
    // 0137_recruiter_notes_moment.sql (R1 notes at a moment) only adds columns to recruiter_notes — no phone body — so it is exempt by exact name too.
    // 0138_ashby_pipeline_progress.sql (M031 Ashby stage catalogue and progress) only creates five new Ashby tables and one catalogue function — no phone body — so it is exempt by exact name too.
    // 0139_ashby_progress_worker.sql (M031 S3, the Ashby progress worker) only creates six functions over the 0138 tables — no phone body — so it is exempt by exact name too.
    // 0140_ashby_business_impact.sql (M031 S5, the business-impact read model) only adds two Ashby tables, one view and six functions — no phone body — so it is exempt by exact name too.
    // 0141_ashby_progress_nudge.sql (M031 S4, the webhook nudge) only creates one function over the progress table — no phone body — so it is exempt by exact name too.
    // 0150_scorecard_communication_rubric.sql (new communication rubric, 2026-12-01) only rewrites the communication library row and inserts scorecard versions — no phone body — so it is exempt by exact name too.
    // 0152_ashby_ai_interview_mappings.sql (AI Interview job mappings) adds a mapping kind and lifts only Ashby screening functions (profile claim, snapshot import, operation claim, tag, invite reopen, mapping writers) — no phone body — so it is exempt by exact name too.
    // 0162_funnel_job_rollup.sql (the funnel rollup by Ashby job) adds one table, one view and one function and lifts refresh_funnel_rollup — no phone body — so it is exempt by exact name too.
    // 0164_question_parts.sql (the phone bot's auto question parts) adds one service-role table and no function or phone body, so it is exempt by exact name too.
    // 0165_ashby_partner_foundation.sql (Ashby partner API, M042 part A) adds five partner_* tables and one R1 start function over r1_send_round — no phone body — so it is exempt by exact name too.
    // 0166_hiku_partner_invitations.sql (Ashby partner API, M042 part B S1) adds partner_* columns, two mail tables and partner functions only — no phone body — so it is exempt by exact name too.
    // 0167_hiku_book_start.sql (Ashby partner API, M042 part B S3) revokes the retired partner browser start and adds one partner mail function — no phone body — so it is exempt by exact name too.
    // 0169_phone_bot_types.sql (phone bot types) adds roles.bot_type, two checks and one trigger on roles — no phone body — so it is exempt by exact name too.
    // 0171_review_marks.sql (review marks) adds two service-role mark tables and drops one recruiter_notes CHECK — no phone body — so it is exempt by exact name too.
    const after = files.slice(files.indexOf('0114_phone_outcome_integrity.sql') + 1);
    expect(
      // 0181_m045_reap_and_backfill_indexes.sql (M045 S2) adds two partial indexes (job_queue reap, Ashby open backfill): no phone body, so it is exempt by exact name too.
      // 0182_staff_access_check.sql (M045 S7, the sign-in check) adds one read-only access function: no phone body, so it is exempt by exact name too.
      // 0180_ashby_reconcile_recovery.sql (M045 S1) adds the Ashby reconcile's recovery state and receipt lookup: no phone body, so it is exempt by exact name too.
      // 0183_candidates_rubric_filter.sql (rubric filter) adds read-only functions that map an assessment's rubric ratings and a role's rubric metrics: no phone body, so it is exempt by exact name too.
      // 0188_candidate_list_facts.sql (M045 S9) adds the Candidates list read model (facts, dirty marks, counts): no phone body, so it is exempt by exact name too.
      // 0189_candidate_list_search.sql (M045 S9) adds pg_trgm, unaccent, one fold function and two trigram indexes on candidates for the server-side list search: no phone body, so it is exempt by exact name too.
      // 0184_m045_funnel_rollup_diff.sql (M045 S6) adds the funnel rollup's diff refresh (two new functions): no phone body, so it is exempt by exact name too.
      // 0185_m045_r1_list_and_detail_reads.sql (M045 S13) adds an R1 list index, the R1 search function and the word-count function: no phone body.
      // 0186_m045_phone_due_read.sql (M045 S5a) adds NEW read-only phone functions (due gate, dialable due read, any-due flag, stuck-session count) and redeclares nothing: exempt by exact name.
      // 0191_candidate_list_reads.sql (M045 S10) adds the read-only server-side Candidates list functions, a search table kept by a trigger on candidates and indexes on the list read model: no phone body, so it is exempt by exact name too.
      // 0190_impact_application_facts.sql (M045 S12) adds the Business impact read model's two tables and functions; it creates no trigger and no index on an existing table (arming is an operator step): no phone body, so it is exempt by exact name too.
      // 0192_m045_work_probe.sql (M045 S4) adds the read-only work probe function and indexes its reads use (one partial index on phone_call_attempts for the recording sweep's attempt-link read): no phone body, so it is exempt by exact name too.
      // 0194_candidate_list_rubric.sql (M045 S10b) stores the rubric in the 0188 read model and replaces the 0191 list reads to filter and count by it: no phone body, so it is exempt by exact name too.
      // 0193_m045_phone_probe.sql (M045 S5b) adds NEW phone functions (the work probe's phone keys, the sweep-lease release), refills work_probe's reserved phone key and adds five partial indexes; it redeclares no phone function these extractors read: exempt by exact name.
      // 0196_hiku_chat_tables.sql (M047 S2, Ask Hiku) adds ten NEW hiku_* tables, their functions and a guard trigger on one of them, with no key to and no lock on any existing table: no phone body, so it is exempt by exact name too.
      // 0201_hiku_read_access.sql (M047 reads) adds a NOLOGIN role, a schema of views and one function owned by that role: no phone table, row or function.
      // 0202_hiku_memory_and_agents.sql (M047 slice M) adds three NEW hiku_* tables and their guard triggers, with no key to and no lock on any existing table: no phone body, so it is exempt by exact name too.
      // 0203_hiku_change_log.sql (M047 writes) adds Hiku's own change log table: no phone table, row or function.
      // 0198_candidate_ta_decision.sql (the TA decision on the Candidates list) adds a column to the 0188 read model, a read-only rule function and dirty-mark triggers on the Ashby progress table, and replaces the 0194 list reads to filter and count by it: no phone body, so it is exempt by exact name too.
      // 0204_ashby_thin_scorecard_backfill.sql (request 2A) adds one read-only, service-role-only list function over the Ashby links and their newest assessments: no phone body, so it is exempt by exact name too.
      // 0205_ashby_ta_feedback.sql (the TA feedback store) and 0206_calibration_reads.sql (the Calibration reads) add new service-role tables and functions with no phone body: exempt by exact name too. 0207_candidate_list_groups.sql (the Candidates page's groups) has no phone body either.
      // 0208_phone_routing_lanes.sql (cold / warm routing) lifts admit (0199), ensure (0130) and the due read (0186) plus marked hunks (phone-routing-migration.test.ts); 0209_impact_routing_lane.sql has no phone body: exempt by exact name.
      // 0214_hiku_ashby_call_now.sql (Call now (Christy)) adds one nullable column to phone_engagements and a NEW urgent read, and re-declares no phone function (ashby-partner-call-now-migration.test.ts): exempt by exact name.
      // 0216_whatsapp.sql (M050 WhatsApp) re-declares phone_route_admit, phone_due_row_dialable and phone_due_sibling_blocked plus marked hunks (whatsapp-migration.test.ts) and never apply_phone_event; 0217_whatsapp_partner_facts.sql re-declares partner_phone_facts only: exempt by exact name.
      // 0222_whatsapp_lexy.sql (M052, Lexy on WhatsApp) re-declares four 0216 whatsapp_* functions plus marked hunks (whatsapp-lexy-migration.test.ts) and no phone function: exempt by exact name.
      // 0223_hiku_read_ta_reasons.sql (Ask Hiku calibration slice 3) replaces one hiku_read view and adds three more over the TA feedback copy and the archive reasons: no phone table, row or function.
      // 0225_candidate_buckets.sql (candidate buckets) adds NEW candidate_bucket_* tables and functions: no phone table, row or function.
      // 0227_candidate_bucket_filter.sql (bucket as a Candidates filter) re-declares the list reads with marked hunks and adds one read: no phone table, row or function.
      // 0228_candidate_buckets_auto.sql (buckets that fill themselves) adds rule_params and candidate_bucket_* functions: no phone table, row or function.
      // 0229_hiku_candidate_reviews.sql (Ask Hiku own reviews, storage slice S1) adds three NEW hiku_* tables and two hiku_read views: no phone table, row or function.
      // 0230_whatsapp_tap_to_call.sql (M053, "Call me now" on WhatsApp) re-declares phone_whatsapp_gate (0216's WhatsApp gate) and four whatsapp_* functions plus marked hunks (whatsapp-tap-migration.test.ts), none of them a body these extractors read, and adds a NEW urgent read list_phone_wa_tap_due: exempt by exact name.
      // 0231_whatsapp_staff_reply.sql (M054, TA replies to WhatsApp chats from HIKU) re-declares two whatsapp_* chat claims and whatsapp_thread_messages plus marked hunks (whatsapp-staff-reply-migration.test.ts) and adds whatsapp_staff_* functions; no phone function: exempt by exact name.
      // 0232_livekit_cloud_usage_warning.sql (LiveKit Cloud usage warning, PR-1 of the self-hosted phone server) adds one nullable column and one CHECK to phone_call_attempts (no writer), the livekit_usage_settings table and a NEW read-only meter function; it re-declares no phone function: exempt by exact name.
      // 0237_hiku_reply_ratings.sql (Ask Hiku reply feedback) adds ONE new hiku_reply_ratings table, its guard function and one key to hiku_messages: no phone table, row or function.
      // 0235_whatsapp_sim_fixes.sql (WhatsApp simulation fixes) re-declares two whatsapp_* chat functions (the chat claim and the apply action) plus marked hunks (whatsapp-sim-fixes-migration.test.ts); no phone function: exempt by exact name.
      // 0238_whatsapp_bot_knowledge.sql (M057, Bot knowledge) adds four NEW whatsapp_knowledge_* tables and NEW whatsapp_knowledge_* functions; 0238 re-declares no function, phone or other (whatsapp-knowledge-migration.test.ts): exempt by exact name.
      // 0240_interviewer_company_wide.sql (M056, interviewers read company-wide) re-declares candidate_bucket_rule_eval (one line) and changes the row test of the call_sessions read policy; no phone table, row or function: exempt by exact name.
      // 0244_candidate_ta_priority.sql (M058 review priority) adds a NEW candidate_ta_priorities table and its read and store functions and re-declares three candidate list helpers plus marked hunks (candidate-ta-priority-migration.test.ts); no phone table, row or function: exempt by exact name.
      // 0245_candidate_accent_scores.sql (M060 accent listening) adds a NEW candidate_accent_scores table, its gates, inputs, claim, store and read functions (no index); it only READS phone legs, sessions, events and suppressions, and writes no phone table, row or function: exempt by exact name.
      // 0246_whatsapp_book_call.sql (M063, WhatsApp call booking) re-declares schedule_phone_appointment from 0114 plus one marked source hunk (phone-0114-appointments.test.ts, whatsapp-book-migration.test.ts), widens chk_phone_appointments_source, adds a partial index on phone_appointments and NEW whatsapp_book_* functions and the booked-call due read; it re-declares no body these extractors read (admit, ensure, apply_phone_event, finalize): exempt by exact name.
      // 0260_whatsapp_natural_chat.sql (M066) re-declares whatsapp_record_inbound, 0261_whatsapp_natural_times.sql WhatsApp chat functions: no extractor here reads one of them
      // 0250_phone_caller_lines.sql (M064) adds two NEW tables, columns and one CHECK on phone_call_attempts and new functions; 0251_phone_retry_slot.sql (M064) re-declares list_phone_due, which no extractor here reads; 0253_phone_callback_line.sql (M064) adds new functions; 0258_phone_inbound_server.sql (M065) adds two NEW tables and new functions; 0255_phone_put_back_slot.sql re-declares abandon_phone_attempt_infra (0083) plus one marked hunk (phone-put-back-slot-migration.test.ts): exempt by exact name.
      // 0252_phone_rejections.sql (M064, the rejection rule) re-lifts apply_phone_event (0195) plus three marked hunks (m064-rejections-migration.test.ts).
      // 0254_phone_opt_out_before_consent.sql (the opt-out said before consent) re-lifts apply_phone_event (0252) plus four marked hunks (m0254-opt-out-migration.test.ts).
      // 0256_phone_inbound_screening.sql (a candidate calls in) adds inbound columns and functions and re-lifts eight phone bodies plus marked blocks (m065-inbound-migration.test.ts).
      // 0257_phone_inbound_requests.sql (requests on an inbound screening) re-lifts twelve bodies plus marked blocks (m065-requests-migration.test.ts).
      // 0259_whatsapp_sources.sql (M067) adds the whatsapp_source tables and functions only; no phone function is touched.
      // 0264_whatsapp_source_judge_2.sql (M067, Sources check 2) re-declares four whatsapp_source functions and whatsapp_book_answer and adds two; no phone function is touched.
      // 0267_whatsapp_call_offer_held.sql ("Call me now" only while a call can go out) re-declares three whatsapp_tap functions of 0230 and adds one; no phone function is touched.
      after.every((f) => /_r1_|_phone_recording_integrity\.sql$|_ashby_phone_parsing_intake\.sql$|_phone_fleet_daily_cap_\d+\.sql$|^0133_dexity_access_domain\.sql$|^0134_ashby_recommendation_tags\.sql$|^0137_recruiter_notes_moment\.sql$|^0138_ashby_pipeline_progress\.sql$|^0139_ashby_progress_worker\.sql$|^0140_ashby_business_impact\.sql$|^0141_ashby_progress_nudge\.sql$|^0150_scorecard_communication_rubric\.sql$|^0152_ashby_ai_interview_mappings\.sql$|^0157_shared_scorecard_view\.sql$|^0162_funnel_job_rollup\.sql$|^0164_question_parts\.sql$|^0165_ashby_partner_foundation\.sql$|^0166_hiku_partner_invitations\.sql$|^0167_hiku_book_start\.sql$|^0169_phone_bot_types\.sql$|^0171_review_marks\.sql$|_phone_interest_check\.sql$|_phone_pre_consent_hangup_cap\.sql$|^0181_m045_reap_and_backfill_indexes\.sql$|^0182_staff_access_check\.sql$|^0180_ashby_reconcile_recovery\.sql$|^0183_candidates_rubric_filter\.sql$|^0188_candidate_list_facts\.sql$|^0189_candidate_list_search\.sql$|^0184_m045_funnel_rollup_diff\.sql$|^0185_m045_r1_list_and_detail_reads\.sql$|^0186_m045_phone_due_read\.sql$|^0191_candidate_list_reads\.sql$|^0190_impact_application_facts\.sql$|^0192_m045_work_probe\.sql$|^0194_candidate_list_rubric\.sql$|^0193_m045_phone_probe\.sql$|^0196_hiku_chat_tables\.sql$|^0201_hiku_read_access\.sql$|^0202_hiku_memory_and_agents\.sql$|^0203_hiku_change_log\.sql$|^0204_ashby_thin_scorecard_backfill\.sql$|^0205_ashby_ta_feedback\.sql$|^0206_calibration_reads\.sql$|^0207_candidate_list_groups\.sql$|_ashby_tag_new_application\.sql$|^0197_phone_pre_consent_hangup_close\.sql$|^0198_candidate_ta_decision\.sql$|_phone_dial_limit\.sql$|^0200_phone_dial_limit_close\.sql$|_phone_routing_lanes\.sql$|^0209_impact_routing_lane\.sql$|^0210_hiku_ashby_updates\.sql$|^0211_hiku_invite_mail_by\.sql$|^0213_hiku_ashby_christy\.sql$|^0214_hiku_ashby_call_now\.sql$|^0215_phone_jd_1500\.sql$|^0216_whatsapp\.sql$|^0217_whatsapp_partner_facts\.sql$|^0218_candidate_lead_lane\.sql$|^0220_hiku_sessions\.sql$|^0222_whatsapp_lexy\.sql$|^0223_hiku_read_ta_reasons\.sql$|^0225_candidate_buckets\.sql$|^0227_candidate_bucket_filter\.sql$|^0228_candidate_buckets_auto\.sql$|^0229_hiku_candidate_reviews\.sql$|^0230_whatsapp_tap_to_call\.sql$|^0231_whatsapp_staff_reply\.sql$|^0232_livekit_cloud_usage_warning\.sql$|^0235_whatsapp_sim_fixes\.sql$|^0236_hiku_read_ta_decisions\.sql$|^0241_hiku_pictures\.sql$|^0242_hiku_documents\.sql$|^0237_hiku_reply_ratings\.sql$|^0238_whatsapp_bot_knowledge\.sql$|^0240_interviewer_company_wide\.sql$|^0244_candidate_ta_priority\.sql$|^0245_candidate_accent_scores\.sql$|^0246_whatsapp_book_call\.sql$|^0250_phone_caller_lines\.sql$|^0251_phone_retry_slot\.sql$|^0253_phone_callback_line\.sql$|^0258_phone_inbound_server\.sql$|^0264_whatsapp_source_judge_2\.sql$|^0265_phone_inbound_own_time\.sql$|^0266_phone_inbound_own_time_confirm\.sql$|^0267_whatsapp_call_offer_held\.sql$|^0255_phone_put_back_slot\.sql$|_phone_rejections\.sql$|_phone_opt_out_before_consent\.sql$|_phone_inbound_screening\.sql$|_phone_inbound_requests\.sql$|^0259_whatsapp_sources\.sql$|^0260_whatsapp_natural_chat\.sql$|^0261_whatsapp_natural_times\.sql$/.test(f)),
    ).toBe(true);
    // 0250_phone_caller_lines.sql (M064) adds two NEW tables, columns and one CHECK on phone_call_attempts and new functions; 0251_phone_retry_slot.sql (M064) re-declares list_phone_due, which no extractor here reads; 0253_phone_callback_line.sql (M064) adds new functions; 0258_phone_inbound_server.sql (M065) adds two NEW tables and new functions; 0255_phone_put_back_slot.sql re-declares abandon_phone_attempt_infra (0083) plus one marked hunk (phone-put-back-slot-migration.test.ts): exempt by exact name.
    // 0259_whatsapp_sources.sql (M067) adds the whatsapp_source tables and functions only; no phone function is touched.
    // 0264_whatsapp_source_judge_2.sql (M067, Sources check 2) re-declares four whatsapp_source functions and whatsapp_book_answer and adds two; no phone function is touched.
    // 0267_whatsapp_call_offer_held.sql ("Call me now" only while a call can go out) re-declares three whatsapp_tap functions of 0230 and adds one; no phone function is touched.
    const nonR1 = files.filter((f) => !/_r1_|_phone_fleet_daily_cap_\d+\.sql$|^0133_dexity_access_domain\.sql$|^0134_ashby_recommendation_tags\.sql$|^0137_recruiter_notes_moment\.sql$|^0138_ashby_pipeline_progress\.sql$|^0139_ashby_progress_worker\.sql$|^0140_ashby_business_impact\.sql$|^0141_ashby_progress_nudge\.sql$|^0150_scorecard_communication_rubric\.sql$|^0152_ashby_ai_interview_mappings\.sql$|^0157_shared_scorecard_view\.sql$|^0162_funnel_job_rollup\.sql$|^0164_question_parts\.sql$|^0165_ashby_partner_foundation\.sql$|^0166_hiku_partner_invitations\.sql$|^0167_hiku_book_start\.sql$|^0169_phone_bot_types\.sql$|^0171_review_marks\.sql$|^0181_m045_reap_and_backfill_indexes\.sql$|^0182_staff_access_check\.sql$|^0180_ashby_reconcile_recovery\.sql$|^0183_candidates_rubric_filter\.sql$|^0188_candidate_list_facts\.sql$|^0189_candidate_list_search\.sql$|^0184_m045_funnel_rollup_diff\.sql$|^0185_m045_r1_list_and_detail_reads\.sql$|^0186_m045_phone_due_read\.sql$|^0191_candidate_list_reads\.sql$|^0190_impact_application_facts\.sql$|^0192_m045_work_probe\.sql$|^0194_candidate_list_rubric\.sql$|^0193_m045_phone_probe\.sql$|^0196_hiku_chat_tables\.sql$|^0201_hiku_read_access\.sql$|^0202_hiku_memory_and_agents\.sql$|^0203_hiku_change_log\.sql$|^0204_ashby_thin_scorecard_backfill\.sql$|^0205_ashby_ta_feedback\.sql$|^0206_calibration_reads\.sql$|^0207_candidate_list_groups\.sql$|^0197_phone_pre_consent_hangup_close\.sql$|^0198_candidate_ta_decision\.sql$|^0200_phone_dial_limit_close\.sql$|^0209_impact_routing_lane\.sql$|^0210_hiku_ashby_updates\.sql$|^0211_hiku_invite_mail_by\.sql$|^0213_hiku_ashby_christy\.sql$|^0214_hiku_ashby_call_now\.sql$|^0215_phone_jd_1500\.sql$|^0216_whatsapp\.sql$|^0217_whatsapp_partner_facts\.sql$|^0218_candidate_lead_lane\.sql$|^0220_hiku_sessions\.sql$|^0222_whatsapp_lexy\.sql$|^0223_hiku_read_ta_reasons\.sql$|^0225_candidate_buckets\.sql$|^0227_candidate_bucket_filter\.sql$|^0228_candidate_buckets_auto\.sql$|^0229_hiku_candidate_reviews\.sql$|^0230_whatsapp_tap_to_call\.sql$|^0231_whatsapp_staff_reply\.sql$|^0232_livekit_cloud_usage_warning\.sql$|^0235_whatsapp_sim_fixes\.sql$|^0236_hiku_read_ta_decisions\.sql$|^0241_hiku_pictures\.sql$|^0242_hiku_documents\.sql$|^0237_hiku_reply_ratings\.sql$|^0238_whatsapp_bot_knowledge\.sql$|^0240_interviewer_company_wide\.sql$|^0244_candidate_ta_priority\.sql$|^0245_candidate_accent_scores\.sql$|^0246_whatsapp_book_call\.sql$|^0250_phone_caller_lines\.sql$|^0251_phone_retry_slot\.sql$|^0253_phone_callback_line\.sql$|^0258_phone_inbound_server\.sql$|^0264_whatsapp_source_judge_2\.sql$|^0265_phone_inbound_own_time\.sql$|^0266_phone_inbound_own_time_confirm\.sql$|^0267_whatsapp_call_offer_held\.sql$|^0255_phone_put_back_slot\.sql$|^0259_whatsapp_sources\.sql$|^0260_whatsapp_natural_chat\.sql$|^0261_whatsapp_natural_times\.sql$/.test(f));
    expect(nonR1[nonR1.length - 11]).toMatch(/_phone_recording_integrity\.sql$/);
    expect(nonR1[nonR1.length - 10]).toMatch(/_ashby_phone_parsing_intake\.sql$/);
    // 0168 lifts apply_phone_event from 0114 plus two marked blocks (phone-interest-migration.test.ts).
    expect(nonR1[nonR1.length - 9]).toMatch(/_phone_interest_check\.sql$/);
    // 0195 lifts apply_phone_event from 0168 plus two marked blocks (phone-hangup-cap-migration.test.ts).
    expect(nonR1[nonR1.length - 8]).toMatch(/_phone_pre_consent_hangup_cap\.sql$/);
    // 0199 lifts admit_phone_attempt from 0130 plus two marked hunks (phone-dial-limit-migration.test.ts);
    // 0200 (its one-time close) declares no function and is exempt by exact name above.
    expect(nonR1[nonR1.length - 7]).toMatch(/_phone_dial_limit\.sql$/);
    // 0208 lifts admit, ensure and the due read plus marked hunks (phone-routing-migration.test.ts).
    expect(nonR1[nonR1.length - 6]).toMatch(/_phone_routing_lanes\.sql$/);
    // 0212 lifts ensure from 0208 plus two marked hunks (ashby-tag-new-application-migration.test.ts).
    expect(nonR1[nonR1.length - 5]).toMatch(/_ashby_tag_new_application\.sql$/);
    // 0252 (M064, the rejection rule) re-lifts apply_phone_event (0195) plus three marked hunks (m064-rejections-migration.test.ts).
    expect(nonR1[nonR1.length - 4]).toMatch(/_phone_rejections\.sql$/);
    // 0254 (the opt-out said before consent) re-lifts apply_phone_event (0252) plus four marked hunks (m0254-opt-out-migration.test.ts).
    expect(nonR1[nonR1.length - 3]).toMatch(/_phone_opt_out_before_consent\.sql$/);
    // 0256 (a candidate calls in) re-lifts eight phone bodies plus marked blocks (m065-inbound-migration.test.ts).
    expect(nonR1[nonR1.length - 2]).toMatch(/_phone_inbound_screening\.sql$/);
    // 0257 (requests on an inbound screening) re-lifts twelve bodies plus marked blocks (m065-requests-migration.test.ts).
    expect(nonR1[nonR1.length - 1]).toMatch(/_phone_inbound_requests\.sql$/);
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
