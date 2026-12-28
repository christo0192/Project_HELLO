/**
 * 0125 (M013 S02, PR-2) scaffold — T03: frame, registration, §1 columns,
 * §2 room_name stamp, §3 truthful duration, and the real-Postgres wiring.
 *
 * Asserted against the migration TEXT. Behaviour (the triggers, both
 * backfills over rows written under the old 0076 rule, idempotency on a
 * second apply, the CHECKs) is proven by execution in
 * scripts/test-phone-0125.sh; text is not execution.
 *
 * The migration number lives in ONE constant (N). If S01 or anything else
 * merges a 0125 first, S02 renumbers: change N, the file name, its
 * PHONE_MIGRATIONS entry and MIGRATION in scripts/test-phone-0125.sh.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { phoneRoomName } from '../integrations/livekit-phone-dial/phone-room.js';
import {
  MIGRATION_0042,
  MIGRATION_0125,
  MIGRATION_0125_PATH,
  PHONE_MIGRATIONS,
  functionBody,
} from './support/phone-migration.js';

const N = '0125';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../../..');
const MIGRATIONS = path.join(REPO, 'app/supabase/migrations');
const TESTS = path.join(REPO, 'app/supabase/tests');

const lf = (s: string) => s.replace(/\r\n/g, '\n');
const read = (rel: string) => lf(readFileSync(path.join(REPO, rel), 'utf8'));
const stripComments = (s: string) => s.replace(/--[^\n]*/g, '');
const squash = (s: string) => stripComments(s).replace(/\s+/g, ' ').trim();

const SQL = lf(MIGRATION_0125);
const CLOCK = /\bnow\s*\(|clock_timestamp|current_timestamp|statement_timestamp|transaction_timestamp|localtimestamp/;

/** Section numbers present, in file order, each with its BEGIN/END pair. */
function sectionNumbers(): number[] {
  return [...SQL.matchAll(new RegExp(`^-- ==== ${N} §(\\d+) BEGIN ====$`, 'gm'))].map((m) =>
    Number(m[1]),
  );
}

function section(n: number): string {
  const begin = `-- ==== ${N} §${n} BEGIN ====`;
  const end = `-- ==== ${N} §${n} END ====`;
  const b = SQL.indexOf(begin);
  const e = SQL.indexOf(end);
  if (b === -1 || e === -1 || e < b) throw new Error(`${N} §${n} markers missing or inverted`);
  return SQL.slice(b + begin.length, e);
}

describe(`${N} registration`, () => {
  it('is the second entry of PHONE_MIGRATIONS, directly behind 0130 (M017) and ahead of 0114', () => {
    const names = PHONE_MIGRATIONS.map((m) => m.name);
    // 0168 (the opening interest check) lifts apply_phone_event; 0195 (the
    // pre-consent hang-up cap) lifts it again from 0168 and sits first.
    // 0199 (the dial limit) lifts admit_phone_attempt from 0130; 0208 (cold / warm routing) lifts
    // admit and ensure again from 0199 / 0130, so it sits first.
    // 0212 (one person on a new job) lifts ensure again from 0208 and sits first.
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
    expect(names[15]).toBe(N);
    expect(names[16]).toBe('0114');
    expect(names.filter((n) => n === N)).toHaveLength(1);
    expect(PHONE_MIGRATIONS[15].sql).toBe(MIGRATION_0125);
  });

  it('is the one CI-legal 0125 file and the newest NON-R1 migration file before 0130 (M017)', () => {
    const base = path.basename(MIGRATION_0125_PATH);
    expect(base).toMatch(new RegExp(`^${N}_[a-z0-9_]+\\.sql$`));
    const files = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    expect(files.filter((f) => f.startsWith(`${N}_`))).toEqual([base]);
    // Same relaxation #329 applied to 0113 and 0114: R1-lane migrations (`_r1_` in the name, e.g.
    // 0126's r1_settle_attempt / r1_transition_round) may follow it, and so may the M017 Ashby
    // phone-parsing intake migration (0130), which lifts nothing from 0125; nothing else may.
    // 0132-style fleet-cap migrations (`_phone_fleet_daily_cap_<n>.sql`) may follow and are set
    // aside like R1 ones: they redeclare only phone_max_daily_dials() (phone-0132-daily-cap.test.ts).
    // 0133_dexity_access_domain.sql (company domain switch) redefines only the dashboard
    // access-allowlist RPCs — no phone body — so, like the R1 lane, it is exempt by exact name.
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
    const after = files.slice(files.indexOf(base) + 1);
    // 0181_m045_reap_and_backfill_indexes.sql (M045 S2) adds two partial indexes (job_queue reap, Ashby open backfill): no phone body, so it is exempt by exact name too.
    // 0182_staff_access_check.sql (M045 S7, the sign-in check) adds one read-only access function: no phone body, so it is exempt by exact name too.
    // 0180_ashby_reconcile_recovery.sql (M045 S1) adds the Ashby reconcile's recovery state and receipt lookup: no phone body, so it is exempt by exact name too.
    // 0188_candidate_list_facts.sql (M045 S9) adds the Candidates list read model (facts, dirty marks, counts): no phone body, so it is exempt by exact name too.
    // 0189_candidate_list_search.sql (M045 S9) adds the search extensions and two trigram indexes on candidates: no phone body, so it is exempt by exact name too.
    // 0190_impact_application_facts.sql (M045 S12) adds the Business impact read model (facts, dirty marks, statement triggers, v2 impact functions): no phone body, so it is exempt by exact name too.
    // 0183_candidates_rubric_filter.sql (rubric filter) adds read-only functions that map an assessment's rubric ratings and a role's rubric metrics: no phone body, so it is exempt by exact name too.
    // 0184_m045_funnel_rollup_diff.sql (M045 S6) adds the funnel rollup's diff refresh (two new functions): no phone body, so it is exempt by exact name too.
    // 0185_m045_r1_list_and_detail_reads.sql (M045 S13) adds an R1 list index, the R1 search function and the word-count function: no phone body.
    // 0186_m045_phone_due_read.sql (M045 S5a) adds NEW read-only phone functions (due gate, dialable due read, any-due flag, stuck-session count) and redeclares nothing: exempt by exact name.
    // 0191_candidate_list_reads.sql (M045 S10) adds the read-only server-side Candidates list functions, a search table kept by a trigger on candidates and indexes on the list read model: no phone body, so it is exempt by exact name too.
    // 0192_m045_work_probe.sql (M045 S4) adds the read-only work probe function and indexes its reads use (one partial index on phone_call_attempts for the recording sweep's attempt-link read): no phone body, so it is exempt by exact name too.
    // 0194_candidate_list_rubric.sql (M045 S10b) stores the rubric in the 0188 read model and replaces the 0191 list reads to filter and count by it: no phone body, so it is exempt by exact name too.
    // 0193_m045_phone_probe.sql (M045 S5b) adds NEW phone functions (the work probe's phone keys, the sweep-lease release), refills work_probe's reserved phone key and adds five partial indexes; it redeclares no phone function these extractors read: exempt by exact name.
    // 0196_hiku_chat_tables.sql (M047 S2, Ask Hiku) adds ten NEW hiku_* tables, their functions and a guard trigger on one of them, with no key to and no lock on any existing table: no phone body, so it is exempt by exact name too.
    // 0203_hiku_change_log.sql (M047 writes) adds Hiku's own change log table: no phone table, row or function.
    // 0201_hiku_read_access.sql (M047 reads) adds a NOLOGIN role, a schema of views and one function owned by that role: no phone table, row or function.
    // 0202_hiku_memory_and_agents.sql (M047 slice M) adds three NEW hiku_* tables and their guard triggers, with no key to and no lock on any existing table: no phone body, so it is exempt by exact name too.
    // 0198_candidate_ta_decision.sql (the TA decision on the Candidates list) adds a column to the 0188 read model, a read-only rule function and dirty-mark triggers on the Ashby progress table, and replaces the 0194 list reads to filter and count by it: no phone body, so it is exempt by exact name too.
    // 0204_ashby_thin_scorecard_backfill.sql (request 2A) adds one read-only, service-role-only list function over the Ashby links and their newest assessments: no phone body, so it is exempt by exact name too.
    // 0205_ashby_ta_feedback.sql (the TA feedback store) and 0206_calibration_reads.sql (the Calibration reads) add new service-role tables and functions with no phone body: exempt by exact name too. 0207_candidate_list_groups.sql (the Candidates page's groups) has no phone body either.
    // 0208_phone_routing_lanes.sql (cold / warm routing) lifts admit_phone_attempt (0199), ensure_ashby_phone_engagement (0130) and phone_due_row_dialable (0186) plus marked hunks (phone-routing-migration.test.ts): the newest phone file. 0209_impact_routing_lane.sql (Business impact leaves New Lead leads out) has no phone body: exempt by exact name.
    // 0216_whatsapp.sql (M050, WhatsApp before the call) redeclares phone_route_admit, phone_due_row_dialable and phone_due_sibling_blocked plus marked hunks (whatsapp-migration.test.ts), none of them a body these extractors read, and 0217_whatsapp_partner_facts.sql redeclares only partner_phone_facts: exempt by exact name.
    // 0222_whatsapp_lexy.sql (M052, Lexy on WhatsApp) re-declares four 0216 whatsapp_* functions plus marked hunks (whatsapp-lexy-migration.test.ts) and no phone function: exempt by exact name.
    // 0223_hiku_read_ta_reasons.sql (Ask Hiku calibration slice 3) replaces one hiku_read view and adds three more over the TA feedback copy and the archive reasons: no phone table, row or function.
    // 0225_candidate_buckets.sql (candidate buckets) adds NEW candidate_bucket_* tables and functions: no phone table, row or function.
    // 0227_candidate_bucket_filter.sql (bucket as a Candidates filter) re-declares the list reads with marked hunks and adds one read: no phone table, row or function.
    // 0228_candidate_buckets_auto.sql (buckets that fill themselves) adds rule_params and candidate_bucket_* functions: no phone table, row or function.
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
    expect(after.every((f) => /_r1_|_ashby_phone_parsing_intake\.sql$|_phone_fleet_daily_cap_\d+\.sql$|^0133_dexity_access_domain\.sql$|^0134_ashby_recommendation_tags\.sql$|^0137_recruiter_notes_moment\.sql$|^0138_ashby_pipeline_progress\.sql$|^0139_ashby_progress_worker\.sql$|^0140_ashby_business_impact\.sql$|^0141_ashby_progress_nudge\.sql$|^0150_scorecard_communication_rubric\.sql$|^0152_ashby_ai_interview_mappings\.sql$|^0157_shared_scorecard_view\.sql$|^0162_funnel_job_rollup\.sql$|^0164_question_parts\.sql$|^0165_ashby_partner_foundation\.sql$|^0166_hiku_partner_invitations\.sql$|^0167_hiku_book_start\.sql$|^0169_phone_bot_types\.sql$|^0171_review_marks\.sql$|_phone_interest_check\.sql$|_phone_pre_consent_hangup_cap\.sql$|^0181_m045_reap_and_backfill_indexes\.sql$|^0182_staff_access_check\.sql$|^0180_ashby_reconcile_recovery\.sql$|^0188_candidate_list_facts\.sql$|^0189_candidate_list_search\.sql$|^0190_impact_application_facts\.sql$|^0183_candidates_rubric_filter\.sql$|^0184_m045_funnel_rollup_diff\.sql$|^0185_m045_r1_list_and_detail_reads\.sql$|^0186_m045_phone_due_read\.sql$|^0191_candidate_list_reads\.sql$|^0192_m045_work_probe\.sql$|^0194_candidate_list_rubric\.sql$|^0193_m045_phone_probe\.sql$|^0196_hiku_chat_tables\.sql$|^0201_hiku_read_access\.sql$|^0202_hiku_memory_and_agents\.sql$|^0203_hiku_change_log\.sql$|^0204_ashby_thin_scorecard_backfill\.sql$|^0205_ashby_ta_feedback\.sql$|^0206_calibration_reads\.sql$|^0207_candidate_list_groups\.sql$|_ashby_tag_new_application\.sql$|^0197_phone_pre_consent_hangup_close\.sql$|^0198_candidate_ta_decision\.sql$|_phone_dial_limit\.sql$|^0200_phone_dial_limit_close\.sql$|_phone_routing_lanes\.sql$|^0209_impact_routing_lane\.sql$|^0210_hiku_ashby_updates\.sql$|^0211_hiku_invite_mail_by\.sql$|^0213_hiku_ashby_christy\.sql$|^0214_hiku_ashby_call_now\.sql$|^0215_phone_jd_1500\.sql$|^0216_whatsapp\.sql$|^0217_whatsapp_partner_facts\.sql$|^0218_candidate_lead_lane\.sql$|^0220_hiku_sessions\.sql$|^0222_whatsapp_lexy\.sql$|^0223_hiku_read_ta_reasons\.sql$|^0225_candidate_buckets\.sql$|^0227_candidate_bucket_filter\.sql$|^0228_candidate_buckets_auto\.sql$|^0229_hiku_candidate_reviews\.sql$|^0230_whatsapp_tap_to_call\.sql$|^0231_whatsapp_staff_reply\.sql$|^0232_livekit_cloud_usage_warning\.sql$|^0235_whatsapp_sim_fixes\.sql$|^0236_hiku_read_ta_decisions\.sql$|^0241_hiku_pictures\.sql$|^0242_hiku_documents\.sql$|^0237_hiku_reply_ratings\.sql$|^0238_whatsapp_bot_knowledge\.sql$|^0240_interviewer_company_wide\.sql$|^0244_candidate_ta_priority\.sql$|^0245_candidate_accent_scores\.sql$|^0246_whatsapp_book_call\.sql$|^0250_phone_caller_lines\.sql$|^0251_phone_retry_slot\.sql$|^0253_phone_callback_line\.sql$|^0258_phone_inbound_server\.sql$|^0264_whatsapp_source_judge_2\.sql$|^0265_phone_inbound_own_time\.sql$|^0266_phone_inbound_own_time_confirm\.sql$|^0267_whatsapp_call_offer_held\.sql$|^0255_phone_put_back_slot\.sql$|_phone_rejections\.sql$|_phone_opt_out_before_consent\.sql$|_phone_inbound_screening\.sql$|_phone_inbound_requests\.sql$|^0259_whatsapp_sources\.sql$|^0260_whatsapp_natural_chat\.sql$|^0261_whatsapp_natural_times\.sql$/.test(f))).toBe(true);
    // 0216_whatsapp.sql (M050, WhatsApp before the call) redeclares phone_route_admit, phone_due_row_dialable and phone_due_sibling_blocked plus marked hunks (whatsapp-migration.test.ts), none of them a body these extractors read, and 0217_whatsapp_partner_facts.sql redeclares only partner_phone_facts: exempt by exact name.
    // 0222_whatsapp_lexy.sql (M052, Lexy on WhatsApp) re-declares four 0216 whatsapp_* functions plus marked hunks (whatsapp-lexy-migration.test.ts) and no phone function: exempt by exact name.
    // 0223_hiku_read_ta_reasons.sql (Ask Hiku calibration slice 3) replaces one hiku_read view and adds three more over the TA feedback copy and the archive reasons: no phone table, row or function.
    // 0229_hiku_candidate_reviews.sql (Ask Hiku own reviews, storage slice S1) adds three NEW hiku_* tables and two hiku_read views: no phone table, row or function.
    // 0230_whatsapp_tap_to_call.sql (M053, "Call me now" on WhatsApp) re-declares phone_whatsapp_gate (0216's WhatsApp gate) and four whatsapp_* functions plus marked hunks (whatsapp-tap-migration.test.ts), none of them a body these extractors read, and adds a NEW urgent read list_phone_wa_tap_due: exempt by exact name.
    // 0231_whatsapp_staff_reply.sql (M054, TA replies to WhatsApp chats from HIKU) re-declares two whatsapp_* chat claims and whatsapp_thread_messages plus marked hunks (whatsapp-staff-reply-migration.test.ts) and adds whatsapp_staff_* functions; no phone function: exempt by exact name.
    // 0232_livekit_cloud_usage_warning.sql (LiveKit Cloud usage warning, PR-1 of the self-hosted phone server) adds one nullable column and one CHECK to phone_call_attempts (no writer), the livekit_usage_settings table and a NEW read-only meter function; it re-declares no phone function: exempt by exact name.
    // 0237_hiku_reply_ratings.sql (Ask Hiku reply feedback) adds ONE new hiku_reply_ratings table, its guard function and one key to hiku_messages: no phone table, row or function.
    // 0235_whatsapp_sim_fixes.sql (WhatsApp simulation fixes) re-declares two whatsapp_* chat functions (the chat claim and the apply action) plus marked hunks (whatsapp-sim-fixes-migration.test.ts); no phone function: exempt by exact name.
    // 0238_whatsapp_bot_knowledge.sql (M057, Bot knowledge) adds four NEW whatsapp_knowledge_* tables and NEW whatsapp_knowledge_* functions; 0238 re-declares no function, phone or other (whatsapp-knowledge-migration.test.ts): exempt by exact name.
    // 0240_interviewer_company_wide.sql (M056, interviewers read company-wide) re-declares candidate_bucket_rule_eval (one line) and changes the row test of the call_sessions read policy; no phone table, row or function: exempt by exact name.
    // 0250_phone_caller_lines.sql (M064) adds two NEW tables, columns and one CHECK on phone_call_attempts and new functions; 0251_phone_retry_slot.sql (M064) re-declares list_phone_due, which no extractor here reads; 0253_phone_callback_line.sql (M064) adds new functions; 0258_phone_inbound_server.sql (M065) adds two NEW tables and new functions; 0255_phone_put_back_slot.sql re-declares abandon_phone_attempt_infra (0083) plus one marked hunk (phone-put-back-slot-migration.test.ts): exempt by exact name.
    // 0259_whatsapp_sources.sql (M067) adds the whatsapp_source tables and functions only; no phone function is touched.
    // 0264_whatsapp_source_judge_2.sql (M067, Sources check 2) re-declares four whatsapp_source functions and whatsapp_book_answer and adds two; no phone function is touched.
    // 0267_whatsapp_call_offer_held.sql ("Call me now" only while a call can go out) re-declares three whatsapp_tap functions of 0230 and adds one; no phone function is touched.
    const nonR1 = files.filter((f) => !/_r1_|_phone_fleet_daily_cap_\d+\.sql$|^0133_dexity_access_domain\.sql$|^0134_ashby_recommendation_tags\.sql$|^0137_recruiter_notes_moment\.sql$|^0138_ashby_pipeline_progress\.sql$|^0139_ashby_progress_worker\.sql$|^0140_ashby_business_impact\.sql$|^0141_ashby_progress_nudge\.sql$|^0150_scorecard_communication_rubric\.sql$|^0152_ashby_ai_interview_mappings\.sql$|^0157_shared_scorecard_view\.sql$|^0162_funnel_job_rollup\.sql$|^0164_question_parts\.sql$|^0165_ashby_partner_foundation\.sql$|^0166_hiku_partner_invitations\.sql$|^0167_hiku_book_start\.sql$|^0169_phone_bot_types\.sql$|^0171_review_marks\.sql$|^0181_m045_reap_and_backfill_indexes\.sql$|^0182_staff_access_check\.sql$|^0180_ashby_reconcile_recovery\.sql$|^0188_candidate_list_facts\.sql$|^0189_candidate_list_search\.sql$|^0190_impact_application_facts\.sql$|^0183_candidates_rubric_filter\.sql$|^0184_m045_funnel_rollup_diff\.sql$|^0185_m045_r1_list_and_detail_reads\.sql$|^0186_m045_phone_due_read\.sql$|^0191_candidate_list_reads\.sql$|^0192_m045_work_probe\.sql$|^0194_candidate_list_rubric\.sql$|^0193_m045_phone_probe\.sql$|^0196_hiku_chat_tables\.sql$|^0201_hiku_read_access\.sql$|^0202_hiku_memory_and_agents\.sql$|^0203_hiku_change_log\.sql$|^0204_ashby_thin_scorecard_backfill\.sql$|^0205_ashby_ta_feedback\.sql$|^0206_calibration_reads\.sql$|^0207_candidate_list_groups\.sql$|^0197_phone_pre_consent_hangup_close\.sql$|^0198_candidate_ta_decision\.sql$|^0200_phone_dial_limit_close\.sql$|^0209_impact_routing_lane\.sql$|^0210_hiku_ashby_updates\.sql$|^0211_hiku_invite_mail_by\.sql$|^0213_hiku_ashby_christy\.sql$|^0214_hiku_ashby_call_now\.sql$|^0215_phone_jd_1500\.sql$|^0216_whatsapp\.sql$|^0217_whatsapp_partner_facts\.sql$|^0218_candidate_lead_lane\.sql$|^0220_hiku_sessions\.sql$|^0222_whatsapp_lexy\.sql$|^0223_hiku_read_ta_reasons\.sql$|^0225_candidate_buckets\.sql$|^0227_candidate_bucket_filter\.sql$|^0228_candidate_buckets_auto\.sql$|^0229_hiku_candidate_reviews\.sql$|^0230_whatsapp_tap_to_call\.sql$|^0231_whatsapp_staff_reply\.sql$|^0232_livekit_cloud_usage_warning\.sql$|^0235_whatsapp_sim_fixes\.sql$|^0236_hiku_read_ta_decisions\.sql$|^0241_hiku_pictures\.sql$|^0242_hiku_documents\.sql$|^0237_hiku_reply_ratings\.sql$|^0238_whatsapp_bot_knowledge\.sql$|^0240_interviewer_company_wide\.sql$|^0244_candidate_ta_priority\.sql$|^0245_candidate_accent_scores\.sql$|^0246_whatsapp_book_call\.sql$|^0250_phone_caller_lines\.sql$|^0251_phone_retry_slot\.sql$|^0253_phone_callback_line\.sql$|^0258_phone_inbound_server\.sql$|^0264_whatsapp_source_judge_2\.sql$|^0265_phone_inbound_own_time\.sql$|^0266_phone_inbound_own_time_confirm\.sql$|^0267_whatsapp_call_offer_held\.sql$|^0255_phone_put_back_slot\.sql$|^0259_whatsapp_sources\.sql$|^0260_whatsapp_natural_chat\.sql$|^0261_whatsapp_natural_times\.sql$/.test(f));
    expect(nonR1[nonR1.length - 11]).toBe(base);
    expect(nonR1[nonR1.length - 10]).toMatch(/^0130_ashby_phone_parsing_intake\.sql$/);
    expect(nonR1[nonR1.length - 9]).toMatch(/^0168_phone_interest_check\.sql$/);
    expect(nonR1[nonR1.length - 8]).toMatch(/^0195_phone_pre_consent_hangup_cap\.sql$/);
    // 0199 re-lifts admit_phone_attempt from 0130 (phone-dial-limit-migration.test.ts); 0200 is exempt above.
    expect(nonR1[nonR1.length - 7]).toMatch(/^0199_phone_dial_limit\.sql$/);
    // 0208 re-lifts admit (0199), ensure (0130) and the due read (0186) plus marked hunks (phone-routing-migration.test.ts).
    expect(nonR1[nonR1.length - 6]).toMatch(/^0208_phone_routing_lanes\.sql$/);
    // 0212 re-lifts ensure (0208) plus two marked hunks (ashby-tag-new-application-migration.test.ts).
    expect(nonR1[nonR1.length - 5]).toMatch(/^0212_ashby_tag_new_application\.sql$/);
    // 0252 (M064, the rejection rule) re-lifts apply_phone_event (0195) plus three marked hunks (m064-rejections-migration.test.ts).
    expect(nonR1[nonR1.length - 4]).toMatch(/^0252_phone_rejections\.sql$/);
    // 0254 (the opt-out said before consent) re-lifts apply_phone_event (0252) plus four marked hunks (m0254-opt-out-migration.test.ts).
    expect(nonR1[nonR1.length - 3]).toMatch(/^0254_phone_opt_out_before_consent\.sql$/);
    // 0256 (a candidate calls in) re-lifts eight phone bodies plus marked blocks (m065-inbound-migration.test.ts).
    expect(nonR1[nonR1.length - 2]).toMatch(/^0256_phone_inbound_screening\.sql$/);
    // 0257 (requests on an inbound screening) re-lifts twelve bodies plus marked blocks (m065-requests-migration.test.ts).
    expect(nonR1[nonR1.length - 1]).toMatch(/^0257_phone_inbound_requests\.sql$/);
  });
});

describe(`${N} frame`, () => {
  it('has §1..§k BEGIN/END markers exactly once each, contiguous and in order (k >= 3)', () => {
    const nums = sectionNumbers();
    expect(nums.length).toBeGreaterThanOrEqual(3);
    expect(nums).toEqual(nums.map((_, i) => i + 1));
    let last = -1;
    for (const n of nums) {
      for (const kind of ['BEGIN', 'END']) {
        const marker = `-- ==== ${N} §${n} ${kind} ====`;
        expect(SQL.split(marker).length - 1, marker).toBe(1);
        const at = SQL.indexOf(marker);
        expect(at, marker).toBeGreaterThan(last);
        last = at;
      }
    }
  });

  it('sets a LOCAL lock_timeout before §1 and ends with the one PostgREST reload', () => {
    const lock = SQL.indexOf("set local lock_timeout = '10s';");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(SQL.indexOf(`-- ==== ${N} §1 BEGIN ====`));
    expect(SQL.trimEnd().endsWith("notify pgrst, 'reload schema';")).toBe(true);
    expect(SQL.split("notify pgrst, 'reload schema';").length - 1).toBe(1);
  });

  it('carries no executable SQL outside the section markers except lock_timeout and notify', () => {
    let outside = SQL;
    for (const n of sectionNumbers()) outside = outside.replace(section(n), '');
    const statements = stripComments(outside)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('-- ===='));
    expect(statements).toEqual(["set local lock_timeout = '10s';", "notify pgrst, 'reload schema';"]);
  });

  it('no function body in T03 sections reads the machine clock', () => {
    for (const n of [1, 2, 3]) expect(stripComments(section(n)).toLowerCase(), `§${n}`).not.toMatch(CLOCK);
  });
});

describe(`${N} §1 — leg-timing columns`, () => {
  const s1 = squash(section(1));

  it('adds the four attempt columns and the session counter idempotently, with their types', () => {
    for (const col of [
      'add column if not exists observed_ended_at timestamptz',
      'add column if not exists recording_started_at_ms bigint',
      'add column if not exists recording_duration_ms integer',
      'add column if not exists recording_tail_flushed boolean',
      'add column if not exists duration_unobserved_legs smallint',
    ]) {
      expect(s1).toContain(col);
    }
    expect(s1).not.toMatch(/create\s+or\s+replace\s+function/);
  });

  it('drops-if-exists then adds each CHECK, so a second apply is clean', () => {
    for (const name of [
      'chk_phone_call_attempts_observed_ended_at',
      'chk_phone_call_attempts_recording_started_at_ms',
      'chk_phone_call_attempts_recording_duration_ms',
      'chk_call_sessions_duration_unobserved_legs',
    ]) {
      const drop = s1.indexOf(`drop constraint if exists ${name};`);
      const add = s1.indexOf(`add constraint ${name} check`);
      expect(drop, name).toBeGreaterThan(-1);
      expect(add, name).toBeGreaterThan(drop);
    }
  });

  it('bounds the values (never 0 ms, epoch-ms range, non-negative count)', () => {
    expect(s1).toContain('recording_duration_ms between 1 and 86400000');
    expect(s1).toContain('recording_started_at_ms between 1577836800000 and 4102444800000');
    expect(s1).toContain('duration_unobserved_legs is null or duration_unobserved_legs >= 0');
  });

  it('relates no CHECK to a column a later ledger event writes (answered_at, ended_at)', () => {
    // A CHECK tying observed_ended_at to answered_at would make an unrelated
    // apply_phone_event UPDATE fail on a row whose timing was stamped first.
    const checks = [...s1.matchAll(/add constraint (\w+) check \(([^;]*)\);/g)];
    expect(checks.length).toBe(4);
    for (const [, name, body] of checks) {
      expect(body, name).not.toMatch(/\banswered_at\b|\bended_at\b(?!_)/);
    }
  });
});

describe(`${N} §2 — room_name stamp`, () => {
  const s2 = section(2);
  const sq = squash(s2);
  const stamp = functionBody('stamp_phone_attempt_room_name');

  it('fires on INSERT and on UPDATE OF session_id, on phone_call_attempts', () => {
    expect(sq).toContain(
      'drop trigger if exists trg_phone_attempt_room_name on screening_v2.phone_call_attempts;',
    );
    expect(sq).toContain(
      'create trigger trg_phone_attempt_room_name before insert or update of session_id ' +
        'on screening_v2.phone_call_attempts for each row execute function ' +
        'screening_v2.stamp_phone_attempt_room_name();',
    );
  });

  it('fills room_name only when it is NULL and the leg is bound', () => {
    expect(squash(stamp)).toContain(
      "if new.session_id is not null and new.room_name is null then " +
        "new.room_name := 'phone-' || new.session_id::text;",
    );
    expect(squash(stamp)).toContain('set search_path = pg_catalog, screening_v2');
    expect(sq).toContain(
      'revoke all on function screening_v2.stamp_phone_attempt_room_name() from public, anon, authenticated;',
    );
  });

  it("matches the API's room name and the 0042 room_name CHECK", () => {
    const uuid = '00000000-0000-4000-8000-000000000115';
    // The SQL expression and phoneRoomName must name the same room.
    expect(phoneRoomName(uuid)).toBe(`phone-${uuid}`);
    const check = /constraint chk_phone_call_attempts_room_name check \(\s*room_name is null or room_name ~ '([^']+)'\)/.exec(
      lf(MIGRATION_0042),
    );
    expect(check).not.toBeNull();
    expect(new RegExp(check![1]).test(phoneRoomName(uuid))).toBe(true);
  });

  it('a reconnect dial joins phoneRoomName(session) — the room the stamp names', () => {
    // dial.ts provisions the room from the dial's session id; for a reconnect
    // that is the engagement's existing session (runtime ensureSession returns
    // `existingSessionId`, pinned in phone-runtime-session-port.test.ts).
    const dial = read('app/api/src/integrations/livekit-phone-dial/dial.ts');
    expect(dial).toMatch(/provisionPhoneRoom\(\s*\{ sessionId: request\.sessionId,/);
    const room = read('app/api/src/integrations/livekit-phone-dial/phone-room.ts');
    expect(room).toContain('const roomName = phoneRoomName(input.sessionId);');
  });

  it('backfills only bound legs with no room name', () => {
    expect(sq).toContain(
      "update screening_v2.phone_call_attempts set room_name = 'phone-' || session_id::text " +
        'where session_id is not null and room_name is null;',
    );
  });

  it('leaves EXACTLY two triggers on phone_call_attempts across all migrations (0055 + this)', () => {
    // The backfill updates room_name only, so it fires neither trigger. A
    // later attempt-immutability trigger would break that premise silently,
    // so the set is pinned here and by execution in test-phone-0125.sh.
    const triggers = new Set<string>();
    for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) {
      const sql = squash(readFileSync(path.join(MIGRATIONS, f), 'utf8'));
      for (const m of sql.matchAll(/create trigger (\w+) [^;]*? on screening_v2\.phone_call_attempts\b/g)) {
        triggers.add(m[1]);
      }
    }
    // 0188 (M045 S9) adds the three Candidates list read model marks. They only mark a candidate
    // dirty for the list, never change the attempt row or fail the write, and their UPDATE clause
    // does not watch room_name, so the backfill premise above still holds.
    // 0190 (M045 S12) creates NO trigger here: this is the default (unarmed) set. Its three marks
    // exist only after an operator runs impact_facts_arm() (see the next test).
    expect([...triggers].sort()).toEqual([
      'trg_candidate_list_dirty_del', 'trg_candidate_list_dirty_ins', 'trg_candidate_list_dirty_upd',
      'trg_phone_attempt_answered_at', 'trg_phone_attempt_room_name',
    ]);
  });

  it('ARMED (impact_facts_arm, an operator action): exactly three more, none watching room_name', () => {
    // The armed set is pinned by execution in impact_application_facts_assert.sql (G3): the unarmed
    // set above plus trg_impact_facts_dirty_{del,ins,upd}, per ROW, whose UPDATE WHEN does not name
    // room_name. Here: the only place 0190 can create a trigger is impact_facts_arm, it builds them
    // from impact_facts_sources(), and the attempts row there watches neither room_name nor session_id.
    const sql = readFileSync(path.join(MIGRATIONS, '0190_impact_application_facts.sql'), 'utf8');
    const armStart = sql.indexOf('create or replace function screening_v2.impact_facts_arm()');
    const arm = sql.slice(armStart, sql.indexOf('\n$$;', armStart));
    expect(arm).toContain('from screening_v2.impact_facts_sources()');
    for (const name of ['trg_impact_facts_dirty_ins', 'trg_impact_facts_dirty_upd', 'trg_impact_facts_dirty_del']) {
      expect(arm).toContain(`create trigger ${name} after`);
    }
    expect(sql.replace(arm, '')).not.toMatch(/create trigger/);
    const attempts = /\(\d+, 'phone_call_attempts', 'engagement', 'engagement_id',\s*array\[([^\]]*)\], (true|false)\)/.exec(sql);
    expect(attempts).not.toBeNull();
    expect(attempts![1]).not.toMatch(/room_name|session_id/);
    expect(attempts![2]).toBe('true');
  });
});

describe(`${N} §3 — truthful duration`, () => {
  const s3 = squash(section(3));
  const helper = squash(functionBody('phone_session_leg_duration'));
  const trigger = squash(functionBody('set_phone_session_duration'));
  const SQL_0076 = read('app/supabase/migrations/0076_phone_conversation_integrity.sql');

  it('re-declares set_phone_session_duration with the 0076 guards byte-for-byte', () => {
    // functionBody resolves newest-first; 0076 is not registered, so this
    // must be the 0125 body.
    expect(MIGRATION_0125).toContain('create or replace function screening_v2.set_phone_session_duration()');
    const guards = /( {2}if new\.status <> 'completed'\n[\s\S]*?then\n {4}return new;\n {2}end if;)/.exec(SQL_0076);
    expect(guards).not.toBeNull();
    expect(SQL).toContain(guards![1]);
    expect(trigger).toContain(
      'from screening_v2.phone_session_leg_duration(new.id, new.ended_at) d;',
    );
    expect(trigger).toContain('if v_duration > 0 then new.duration_sec := v_duration; end if;');
    expect(trigger).toContain('new.duration_unobserved_legs := v_unobserved;');
  });

  it('does NOT re-create the 0076 trigger, so it still fires only on first completion', () => {
    expect(SQL).not.toMatch(/create trigger trg_set_phone_session_duration/);
    expect(squash(SQL_0076)).toContain(
      "before update of status, ended_at on screening_v2.call_sessions for each row " +
        "when (new.status = 'completed' and old.status is distinct from new.status)",
    );
  });

  it('takes the earlier of the observed and ledger ends, and keeps 0076\'s session-end bound and 86400 cap', () => {
    expect(helper).toContain('least(a.observed_ended_at, a.ended_at, p_session_ended_at) as leg_end');
    expect(helper).toContain('and a.answered_at <= p_session_ended_at');
    expect(helper).toContain('least( 86400,');
    expect(helper).toContain('greatest(0, extract(epoch from (l.leg_end - l.answered_at)))');
    expect(helper).toContain('filter (where not l.unobserved)');
    // Unknown is NULL, never 0.
    expect(helper).toContain('case when t.observed_sec > 0 then t.observed_sec end');
  });

  it('excludes exactly the reclaim signature with no observed end, at or before the session end', () => {
    // The session-end clause is what lets the first-completion trigger (the
    // leg is still live then) and the backfill (it sees the later reclaim)
    // give one answer for the same leg shape (review round 2, S02). The API's
    // isUnobservedReclaim takes the session end for the same reason.
    expect(helper).toContain(
      "( a.observed_ended_at is null and a.state = 'abandoned' and a.outcome_class is null " +
        'and a.abandon_reason is null and a.ended_at is not null ' +
        'and a.ended_at <= p_session_ended_at) as unobserved',
    );
  });

  it('snapshots every duration_sec the backfill overwrites in an audit row, before the UPDATE', () => {
    const insertAt = s3.indexOf('insert into screening_v2.audit_events');
    const updateAt = s3.indexOf('update screening_v2.call_sessions s set');
    expect(insertAt).toBeGreaterThan(-1);
    expect(insertAt).toBeLessThan(updateAt);
    const insert = s3.slice(insertAt, s3.indexOf(';', insertAt) + 1);
    const update = s3.slice(updateAt, s3.indexOf(';', updateAt) + 1);
    // An EXISTING audit action (chk_audit_action is not re-created), the
    // system sentinel, and the prior value read before it is overwritten.
    expect(insert).toContain(
      "select '00000000-0000-0000-0000-000000000000'::uuid, 'system', 'session_updated', " +
        "'call_session', c.id::text, 'success',",
    );
    expect(insert).toContain("'from', c.duration_sec,");
    expect(insert).toContain("'to', d.duration_sec,");
    expect(insert).toContain("'migration', '0125'");
    expect(insert).not.toMatch(CLOCK);
    // The SAME row predicate as the UPDATE, so exactly the corrected rows are
    // snapshotted and a second apply writes no duplicate.
    const predicate = (sql: string) => sql.slice(sql.indexOf("where c.status = 'completed'"), sql.indexOf('d.unobserved_legs > 0'));
    expect(predicate(insert).length).toBeGreaterThan(0);
    expect(predicate(insert)).toBe(predicate(update));
    expect(insert).toContain('cross join lateral screening_v2.phone_session_leg_duration(c.id, c.ended_at) d');
    expect(s3.split('insert into screening_v2.audit_events').length - 1).toBe(1);
  });

  it('the signature matches what reclaim_phone_attempt_leases actually writes', () => {
    // If a later migration changes how the reclaim ends a leg (sets an
    // outcome, an abandon_reason, a marker), this rule stops recognising it.
    const reclaim = squash(functionBody('reclaim_phone_attempt_leases'));
    expect(reclaim).toContain(
      "update screening_v2.phone_call_attempts set state = 'abandoned', outcome_class = null, " +
        'lease_token = null, lease_owner = null, ended_at = p_now where id = v_att.id;',
    );
    expect(reclaim).not.toContain('abandon_reason');
  });

  it('the helper is a definer, pinned, service-role-only, clock-free phone function', () => {
    expect(helper).toContain('language sql stable security definer set search_path = pg_catalog, screening_v2');
    expect(helper).not.toMatch(CLOCK);
    expect(s3).toContain(
      'revoke all on function screening_v2.phone_session_leg_duration(uuid, timestamptz) from public, anon, authenticated;',
    );
    expect(s3).toContain(
      'grant execute on function screening_v2.phone_session_leg_duration(uuid, timestamptz) to service_role;',
    );
    expect(s3).toContain(
      'revoke all on function screening_v2.set_phone_session_duration() from public, anon, authenticated;',
    );
  });

  it('backfills only completed phone sessions the rule never computed that have an unobserved leg', () => {
    // A plain UPDATE ... FROM (no CTE): TST-15's analyzer classifies it.
    const at = s3.indexOf('update screening_v2.call_sessions s set');
    expect(at).toBeGreaterThan(-1);
    const backfill = s3.slice(at, s3.indexOf(';', at) + 1);
    expect(backfill).toContain(
      'cross join lateral screening_v2.phone_session_leg_duration(c.id, c.ended_at) d',
    );
    for (const guard of [
      "where c.status = 'completed'",
      'and c.ended_at is not null',
      "and c.external_call_id ~ '^phone-[0-9a-fA-F-]{36}$'",
      // Idempotency: a backfilled row carries a count >= 1.
      'and c.duration_unobserved_legs is null',
      'and d.unobserved_legs > 0',
      'where s.id = t.id;',
    ]) {
      expect(backfill, guard).toContain(guard);
    }
    expect(backfill).toContain(
      'set duration_sec = t.duration_sec, duration_unobserved_legs = t.unobserved_legs',
    );
    // A data-only correction: it never touches status or terminal_reason.
    const setClause = backfill.slice(backfill.indexOf(' set '), backfill.indexOf(' from ('));
    expect(setClause).toBe(
      ' set duration_sec = t.duration_sec, duration_unobserved_legs = t.unobserved_legs',
    );
    expect(s3.split('update screening_v2.call_sessions').length - 1).toBe(1);
  });
});

describe(`${N} real-Postgres harness wiring`, () => {
  const script = read('scripts/test-phone-0125.sh');

  it('targets this migration number and runs the three fixture files in order', () => {
    expect(script).toContain(`readonly MIGRATION="${N}"`);
    const files = ['phone_0125_setup.sql', 'phone_0125_backfill_assert.sql', 'phone_0125_assert.sql'];
    let last = -1;
    for (const f of files) {
      expect(existsSync(path.join(TESTS, f)), f).toBe(true);
      const at = script.indexOf(`run_sql ${f}`);
      expect(at, f).toBeGreaterThan(last);
      last = at;
    }
    // History is seeded BEFORE the migration, and it is applied twice.
    expect(script.indexOf('run_sql phone_0125_setup.sql')).toBeLessThan(script.indexOf('apply "$TARGET"'));
    expect(script.split('apply "$TARGET"').length - 1).toBe(2);
  });

  it('is a job in supabase-ci.yml and in both path filters', () => {
    const ci = read('.github/workflows/supabase-ci.yml');
    expect(ci).toContain('run: bash scripts/test-phone-0125.sh');
    expect(ci.split("- 'scripts/test-phone-0125.sh'").length - 1).toBe(2);
  });

  it('fixtures are synthetic: example.test emails only, no full session uuid of a real case', () => {
    for (const f of ['phone_0125_setup.sql', 'phone_0125_backfill_assert.sql', 'phone_0125_assert.sql']) {
      const sql = lf(readFileSync(path.join(TESTS, f), 'utf8'));
      for (const m of sql.matchAll(/[\w.+-]+@[\w.-]+/g)) expect(m[0], f).toMatch(/@example\.test$/);
      expect(sql, f).not.toMatch(/9f60523d-|32757295-/);
    }
  });
});
