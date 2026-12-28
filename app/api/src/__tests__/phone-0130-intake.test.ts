/**
 * 0130 (M017, ADR-0018) — the Ashby phone-parsing intake, asserted against the
 * migration TEXT.
 *
 * admit_phone_attempt and ensure_ashby_phone_engagement are LIFTED by script
 * from 0114, their newest declarations, plus marked hunks (`-- ▼ 0130 <id>` …
 * `-- ▲ 0130 <id>`). The core assertion is a structural diff: remove every
 * marked 0130 hunk and what is left must be BYTE-IDENTICAL (LF-normalised) to
 * the 0114 body, so every 0114 gate, lock and status survives and the hunks
 * are the whole change.
 *
 * Behaviour is proven in app/supabase/tests/policy_tests.sql (the 0130
 * block); text is not execution. The production drift check for the six
 * functions 0130 declares is pinned in phone-0130-prod-drift-check.test.ts.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

import { isUnreadableResumeReason } from '../integrations/ashby/resume-ingestion.js';
import {
  MIGRATION_0114,
  MIGRATION_0130,
  MIGRATION_0130_PATH,
  PHONE_MIGRATIONS,
  functionBody,
  functionStatuses,
} from './support/phone-migration.js';

const lf = (s: string) => s.replace(/\r\n/g, '\n');
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const MIGRATIONS_DIR = `${ROOT}app/supabase/migrations/`;
const M0114 = lf(MIGRATION_0114);
const M0130 = lf(MIGRATION_0130);
const M0099 = lf(readFileSync(`${MIGRATIONS_DIR}0099_verify_phone_clears_stale_reason.sql`, 'utf8'));
const DRIFT_SCRIPT = lf(readFileSync(`${ROOT}scripts/verify-prod-function-drift.sh`, 'utf8'));

/** One function declaration (header through the closing `$$;`) from a file. */
function bodyIn(sql: string, name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} not declared`);
  if (sql.indexOf(anchor, start + 1) !== -1) throw new Error(`${name} declared twice`);
  const end = sql.indexOf('\n$$;\n', start);
  if (end === -1) throw new Error(`${name} unterminated`);
  return sql.slice(start, end + '\n$$;\n'.length);
}

/** Remove every marked 0130 hunk; returns the residue and the hunks by tag, in order. */
function stripHunks(body: string): { residue: string; tags: string[]; hunks: Record<string, string> } {
  const tags: string[] = [];
  const hunks: Record<string, string> = {};
  const re = /^[ \t]*-- ▼ 0130 ([^\n]+)\n([\s\S]*?)^[ \t]*-- ▲ 0130 ([^\n]+)\n/gm;
  const residue = body.replace(re, (_m, open: string, inner: string, close: string) => {
    if (open !== close) throw new Error(`hunk ${open} closed as ${close}`);
    tags.push(open);
    hunks[open] = (hunks[open] ?? '') + inner;
    return '';
  });
  if (/▼ 0130|▲ 0130/.test(residue)) throw new Error('unbalanced 0130 hunk marker');
  return { residue, tags, hunks };
}

function section(n: number): string {
  const begin = `-- ==== 0130 §${n} BEGIN ====`;
  const end = `-- ==== 0130 §${n} END ====`;
  const b = M0130.indexOf(begin);
  const e = M0130.indexOf(end);
  if (b === -1 || e === -1 || e < b) throw new Error(`0130 §${n} markers missing or inverted`);
  return M0130.slice(b + begin.length, e);
}

/** Code with comments and the signature's `default now()` removed. */
function code(body: string): string {
  return body.replace(/--[^\n]*/g, '').replace(/timestamptz\s+default now\(\)/g, 'timestamptz');
}
const MACHINE_CLOCK =
  /\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday)\s*\(|\bcurrent_(timestamp|date|time)\b|\blocaltimestamp\b/i;

/** The joined string literals of `comment on function screening_v2.<name> is ...;`. */
function commentText(sql: string, name: string): string {
  const anchor = `comment on function screening_v2.${name} is\n`;
  const start = sql.indexOf(anchor);
  if (start === -1) throw new Error(`${name} has no comment`);
  const end = sql.indexOf("';\n", start);
  return [...sql.slice(start + anchor.length, end + 2).matchAll(/'((?:[^']|'')*)'/g)]
    .map((m) => m[1])
    .join('');
}

/** The header of a declaration: from `create or replace function` through `as $$`. */
const header = (body: string) => body.slice(0, body.indexOf('\nas $$\n'));

/** The `'status'` literals a body (or a hunk) writes directly. */
const statusLiterals = (text: string) =>
  new Set([...text.matchAll(/'status',\s*'([a-z_]+)'/g)].map((m) => m[1]));

const ADMIT_0114 = bodyIn(M0114, 'admit_phone_attempt');
const ADMIT_0130 = bodyIn(M0130, 'admit_phone_attempt');
const ENSURE_0114 = bodyIn(M0114, 'ensure_ashby_phone_engagement');
const ENSURE_0130 = bodyIn(M0130, 'ensure_ashby_phone_engagement');

const ADMIT = stripHunks(ADMIT_0130);
const ENSURE = stripHunks(ENSURE_0130);

/** Every function 0130 declares, in file order, with its section and regprocedure arguments. */
const DECLARED = [
  { name: 'admit_phone_attempt', section: 3, sig: 'uuid, text, text, integer, timestamptz' },
  { name: 'ensure_ashby_phone_engagement', section: 4, sig: 'uuid, timestamptz' },
  {
    name: 'apply_ashby_candidate_profile',
    section: 5,
    sig: 'uuid, text, text, text, text, text, text, timestamptz',
  },
  { name: 'claim_ashby_profile_due', section: 6, sig: 'integer, integer, integer, integer, timestamptz' },
  { name: 'release_ashby_number_after_identity_mismatch', section: 7, sig: 'uuid, timestamptz' },
  { name: 'verify_candidate_phone', section: 8, sig: 'uuid, text, uuid, timestamptz' },
] as const;
const LIFTED = DECLARED.slice(0, 2);

/** The `CHECKS=( ... )` entries of the drift script: `<regprocedure>|<token>`. */
function driftChecks(): Array<{ signature: string; token: string }> {
  const block = /CHECKS=\(\n([\s\S]*?)\n\)/.exec(DRIFT_SCRIPT);
  if (!block) throw new Error('CHECKS array not found');
  return block[1]
    .split('\n')
    .map((line) => /^\s*"([^"|]+)\|([^"]+)"\s*$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ signature: m[1], token: m[2] }));
}

describe('0130 registration and frame', () => {
  it('is the one CI-legal 0130 file and the newest NON-R1 migration file', () => {
    const base = path.basename(MIGRATION_0130_PATH);
    expect(base).toMatch(/^0130_[a-z0-9_]+\.sql$/);
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    expect(files.filter((f) => f.startsWith('0130_'))).toEqual([base]);
    // 0132-style fleet-cap migrations (`_phone_fleet_daily_cap_<n>.sql`) are set aside like R1
    // ones: they redeclare only phone_max_daily_dials(), which no extractor reads
    // (phone-0132-daily-cap.test.ts pins that), so 0130 stays the newest body for everything here.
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
    // 0203_hiku_change_log.sql (M047 writes) adds Hiku's own change log table: no phone table, row or function.
    // 0201_hiku_read_access.sql (M047 reads) adds a NOLOGIN role, a schema of views and one function owned by that role: no phone table, row or function.
    // 0202_hiku_memory_and_agents.sql (M047 slice M) adds three NEW hiku_* tables and their guard triggers, with no key to and no lock on any existing table: no phone body, so it is exempt by exact name too.
    // 0198_candidate_ta_decision.sql (the TA decision on the Candidates list) adds a column to the 0188 read model, a read-only rule function and dirty-mark triggers on the Ashby progress table, and replaces the 0194 list reads to filter and count by it: no phone body, so it is exempt by exact name too.
    // 0200_phone_dial_limit_close.sql (the one-time dial-limit close) is one inline do block that closes waiting rows at apply time and declares no function: no phone body, so it is exempt by exact name too.
    // 0204_ashby_thin_scorecard_backfill.sql (request 2A) adds one read-only list function over the Ashby links and their newest assessments: no phone body, so it is exempt by exact name too.
    // 0205_ashby_ta_feedback.sql (the TA feedback store) and 0206_calibration_reads.sql (the Calibration reads) add new service-role tables and functions with no phone body: exempt by exact name too. 0207_candidate_list_groups.sql (the Candidates page's groups) has no phone body either.
    // 0208_phone_routing_lanes.sql (cold / warm routing) lifts admit_phone_attempt (0199), ensure_ashby_phone_engagement (0130) and phone_due_row_dialable (0186) plus marked hunks (phone-routing-migration.test.ts): the newest phone file. 0209_impact_routing_lane.sql (Business impact leaves New Lead leads out) has no phone body: exempt by exact name.
    // 0216_whatsapp.sql (M050, WhatsApp before the call) redeclares phone_route_admit, phone_due_row_dialable and phone_due_sibling_blocked plus marked hunks (whatsapp-migration.test.ts), none of them a body these extractors read, and 0217_whatsapp_partner_facts.sql redeclares only partner_phone_facts: exempt by exact name.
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
    // 0259_whatsapp_sources.sql (M067) adds the whatsapp_source tables and functions only; no phone function is touched.
    // 0264_whatsapp_source_judge_2.sql (M067, Sources check 2) re-declares four whatsapp_source functions and whatsapp_book_answer and adds two; no phone function is touched.
    // 0267_whatsapp_call_offer_held.sql ("Call me now" only while a call can go out) re-declares three whatsapp_tap functions of 0230 and adds one; no phone function is touched.
    const nonR1 = files.filter((f) => !/_r1_|_phone_fleet_daily_cap_\d+\.sql$|^0133_dexity_access_domain\.sql$|^0134_ashby_recommendation_tags\.sql$|^0137_recruiter_notes_moment\.sql$|^0138_ashby_pipeline_progress\.sql$|^0139_ashby_progress_worker\.sql$|^0140_ashby_business_impact\.sql$|^0141_ashby_progress_nudge\.sql$|^0150_scorecard_communication_rubric\.sql$|^0152_ashby_ai_interview_mappings\.sql$|^0157_shared_scorecard_view\.sql$|^0162_funnel_job_rollup\.sql$|^0164_question_parts\.sql$|^0165_ashby_partner_foundation\.sql$|^0166_hiku_partner_invitations\.sql$|^0167_hiku_book_start\.sql$|^0169_phone_bot_types\.sql$|^0171_review_marks\.sql$|^0181_m045_reap_and_backfill_indexes\.sql$|^0182_staff_access_check\.sql$|^0180_ashby_reconcile_recovery\.sql$|^0183_candidates_rubric_filter\.sql$|^0188_candidate_list_facts\.sql$|^0189_candidate_list_search\.sql$|^0184_m045_funnel_rollup_diff\.sql$|^0185_m045_r1_list_and_detail_reads\.sql$|^0186_m045_phone_due_read\.sql$|^0191_candidate_list_reads\.sql$|^0190_impact_application_facts\.sql$|^0192_m045_work_probe\.sql$|^0194_candidate_list_rubric\.sql$|^0193_m045_phone_probe\.sql$|^0196_hiku_chat_tables\.sql$|^0201_hiku_read_access\.sql$|^0202_hiku_memory_and_agents\.sql$|^0203_hiku_change_log\.sql$|^0204_ashby_thin_scorecard_backfill\.sql$|^0205_ashby_ta_feedback\.sql$|^0206_calibration_reads\.sql$|^0207_candidate_list_groups\.sql$|^0210_hiku_ashby_updates\.sql$|^0211_hiku_invite_mail_by\.sql$|^0213_hiku_ashby_christy\.sql$|^0214_hiku_ashby_call_now\.sql$|^0215_phone_jd_1500\.sql$|^0216_whatsapp\.sql$|^0217_whatsapp_partner_facts\.sql$|^0218_candidate_lead_lane\.sql$|^0220_hiku_sessions\.sql$|^0222_whatsapp_lexy\.sql$|^0223_hiku_read_ta_reasons\.sql$|^0225_candidate_buckets\.sql$|^0227_candidate_bucket_filter\.sql$|^0228_candidate_buckets_auto\.sql$|^0229_hiku_candidate_reviews\.sql$|^0230_whatsapp_tap_to_call\.sql$|^0231_whatsapp_staff_reply\.sql$|^0232_livekit_cloud_usage_warning\.sql$|^0235_whatsapp_sim_fixes\.sql$|^0236_hiku_read_ta_decisions\.sql$|^0241_hiku_pictures\.sql$|^0242_hiku_documents\.sql$|^0237_hiku_reply_ratings\.sql$|^0238_whatsapp_bot_knowledge\.sql$|^0240_interviewer_company_wide\.sql$|^0244_candidate_ta_priority\.sql$|^0245_candidate_accent_scores\.sql$|^0246_whatsapp_book_call\.sql$|^0250_phone_caller_lines\.sql$|^0251_phone_retry_slot\.sql$|^0253_phone_callback_line\.sql$|^0258_phone_inbound_server\.sql$|^0264_whatsapp_source_judge_2\.sql$|^0265_phone_inbound_own_time\.sql$|^0266_phone_inbound_own_time_confirm\.sql$|^0267_whatsapp_call_offer_held\.sql$|^0255_phone_put_back_slot\.sql$|^0197_phone_pre_consent_hangup_close\.sql$|^0198_candidate_ta_decision\.sql$|^0200_phone_dial_limit_close\.sql$|^0209_impact_routing_lane\.sql$|^0259_whatsapp_sources\.sql$|^0260_whatsapp_natural_chat\.sql$|^0261_whatsapp_natural_times\.sql$/.test(f));
    // 0168 (the interest check) and 0195 (the hang-up cap) re-lift apply_phone_event only; 0199 (the
    // dial limit) re-lifts admit_phone_attempt from 0130 plus marked hunks (phone-dial-limit-migration.test.ts
    // pins that the 0130 body survives byte for byte); they are the newer phone files.
    expect(nonR1[nonR1.length - 10]).toBe(base);
    expect(nonR1[nonR1.length - 9]).toMatch(/^0168_phone_interest_check\.sql$/);
    expect(nonR1[nonR1.length - 8]).toMatch(/^0195_phone_pre_consent_hangup_cap\.sql$/);
    expect(nonR1[nonR1.length - 7]).toMatch(/^0199_phone_dial_limit\.sql$/);
    // 0208 (cold / warm routing) re-lifts admit (0199) and ensure (0130) plus marked hunks.
    expect(nonR1[nonR1.length - 6]).toMatch(/^0208_phone_routing_lanes\.sql$/);
    // 0212 (one person on a new job) re-lifts ensure (0208) plus two marked hunks.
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

  it('is the FIRST (newest) entry of PHONE_MIGRATIONS, so the extractors read the 0130 bodies', () => {
    const names = PHONE_MIGRATIONS.map((m) => m.name);
    // 0208 (cold / warm routing) re-lifts admit (from 0199) and ensure (from 0130) plus marked hunks,
    // so it sits first; 0199 (the dial limit) re-lifts admit from 0130 plus marked hunks; 0195 (the
    // hang-up cap) and 0168 (the interest check) redeclare neither admit nor ensure.
    // 0212 (one person on a new job) re-lifts ensure (from 0208) plus two marked hunks, so it sits first.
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
    expect(names.filter((n) => n === '0130')).toHaveLength(1);
    expect(PHONE_MIGRATIONS[14].sql).toBe(MIGRATION_0130);
    expect(PHONE_MIGRATIONS[9].sql).not.toContain('create or replace function screening_v2.admit_phone_attempt(');
    expect(PHONE_MIGRATIONS[9].sql).toContain('create or replace function screening_v2.ensure_ashby_phone_engagement(');
    expect(PHONE_MIGRATIONS[10].sql).toContain('create or replace function screening_v2.admit_phone_attempt(');
    expect(PHONE_MIGRATIONS[10].sql).toContain('create or replace function screening_v2.ensure_ashby_phone_engagement(');
    expect(PHONE_MIGRATIONS[11].sql).toContain('create or replace function screening_v2.admit_phone_attempt(');
    expect(PHONE_MIGRATIONS[11].sql).not.toContain('create or replace function screening_v2.ensure_ashby_phone_engagement(');
    for (const i of [12, 13]) {
      expect(PHONE_MIGRATIONS[i].sql).not.toContain('create or replace function screening_v2.admit_phone_attempt(');
      expect(PHONE_MIGRATIONS[i].sql).not.toContain('create or replace function screening_v2.ensure_ashby_phone_engagement(');
    }
    // The 0130 hunks AND the 0114 C8 markers are in whatever body is read.
    const admit = functionBody('admit_phone_attempt');
    expect(admit).toContain('-- ▼ 0130 M017-a intake gate open');
    expect(admit).toContain('-- ▼ 0114 C8-a guard A');
    const ensure = functionBody('ensure_ashby_phone_engagement');
    expect(ensure).toContain('-- ▼ 0130 M017-b intake gate open');
    expect(ensure).toContain('-- ▼ 0114 C8-b duplicate hold');
  });

  it('has §1..§8 BEGIN/END markers once each, in order; outside them only the lock timeout and the notify', () => {
    let last = -1;
    let outside = M0130;
    for (let n = 1; n <= 8; n += 1) {
      const begin = `-- ==== 0130 §${n} BEGIN ====`;
      const end = `-- ==== 0130 §${n} END ====`;
      expect(M0130.split(begin).length - 1, begin).toBe(1);
      expect(M0130.split(end).length - 1, end).toBe(1);
      expect(M0130.indexOf(begin), begin).toBeGreaterThan(last);
      expect(M0130.indexOf(end), end).toBeGreaterThan(M0130.indexOf(begin));
      last = M0130.indexOf(end);
      outside = outside.replace(`${begin}${section(n)}${end}`, '');
    }
    expect(M0130).not.toMatch(/-- ==== 0130 §9 BEGIN ====/);
    expect(code(outside).replace(/\s+/g, ' ').trim()).toBe(
      "set local lock_timeout = '10s'; notify pgrst, 'reload schema';",
    );
    expect(M0130.endsWith("\nnotify pgrst, 'reload schema';\n")).toBe(true);
  });

  it('declares exactly the six drift-checked functions, each once, inside its own section', () => {
    expect([...M0130.matchAll(/create or replace function screening_v2\.(\w+)\(/g)].map((m) => m[1])).toEqual(
      DECLARED.map((d) => d.name),
    );
    for (const { name, section: n } of DECLARED) {
      expect(section(n), name).toContain(`create or replace function screening_v2.${name}(`);
    }
  });

  it('never names a function other suites pin to its 0114 or earlier declaration', () => {
    expect(M0130).not.toMatch(
      /function screening_v2\.(request_phone_rescreen|schedule_phone_appointment|expire_phone_appointments)\b/,
    );
    for (const name of ['set_phone_halt', 'clear_phone_halt', 'admit_phone_test_attempt']) {
      expect(M0130, name).not.toMatch(new RegExp(`create (or replace )?function screening_v2\\.${name}\\(`));
    }
  });
});

describe('0130 §3/§4 — structural diff against 0114', () => {
  it('admit_phone_attempt = 0114 + the M017-a hunk pair only (pure insertion)', () => {
    expect(ADMIT.tags).toEqual(['M017-a intake gate open', 'M017-a intake gate close']);
    expect(ADMIT.residue).toBe(ADMIT_0114);
  });

  it('ensure_ashby_phone_engagement = 0114 + the M017-b hunk pair and M017-c only (pure insertion)', () => {
    expect(ENSURE.tags).toEqual([
      'M017-b intake gate open',
      'M017-b intake gate close',
      'M017-c consent basis',
    ]);
    expect(ENSURE.residue).toBe(ENSURE_0114);
  });
});

describe('0130 hunks — phone_parsing skips only the resume/ingestion gate', () => {
  const OPEN = "  if v_link.intake_type is distinct from 'phone_parsing' then\n";
  const CLOSE = '  end if;\n';

  /** The 0114 text a hunk pair wraps: between the open hunk's end and the close hunk's start. */
  function wrapped(body: string, id: string): string {
    const openEnd = `-- ▲ 0130 ${id} intake gate open\n`;
    const from = body.indexOf(openEnd) + openEnd.length;
    return body.slice(from, body.indexOf(`  -- ▼ 0130 ${id} intake gate close`));
  }

  it('each gate opens with one null-safe test of intake_type and closes with a bare end if', () => {
    for (const { hunks, id } of [
      { hunks: ADMIT.hunks, id: 'M017-a' },
      { hunks: ENSURE.hunks, id: 'M017-b' },
    ]) {
      expect(hunks[`${id} intake gate open`], id).toBe(OPEN);
      expect(hunks[`${id} intake gate close`], id).toBe(CLOSE);
    }
  });

  it('admit wraps exactly the handle and ingestion checks, after the mapping check', () => {
    const gate = wrapped(ADMIT_0130, 'M017-a');
    expect(gate).toContain('if v_link.external_resume_file_handle is null then');
    expect(gate).toContain('from screening_v2.ashby_resume_ingestions');
    expect(statusLiterals(gate)).toEqual(new Set(['ingestion_not_ready']));
    expect(code(gate)).not.toMatch(/phone_control|consent|phone_e164|pg_advisory|for update/);
    expect(ADMIT_0130.indexOf('-- ▼ 0130 M017-a intake gate open')).toBeGreaterThan(
      ADMIT_0130.indexOf("'status', 'mapping_not_enabled'"),
    );
  });

  it('ensure wraps exactly the ingestion check; phone_invalid, the C8-b hold and consent still run after it', () => {
    const gate = wrapped(ENSURE_0130, 'M017-b');
    expect(gate).toContain('from screening_v2.ashby_resume_ingestions');
    expect(statusLiterals(gate)).toEqual(new Set(['ingestion_not_ready']));
    expect(code(gate)).not.toMatch(/consent|phone_e164|pg_advisory|for update/);
    const close = ENSURE_0130.indexOf('-- ▲ 0130 M017-b intake gate close');
    expect(ENSURE_0130.indexOf("'status', 'phone_invalid'")).toBeGreaterThan(close);
    expect(ENSURE_0130.indexOf('-- ▼ 0114 C8-b duplicate hold')).toBeGreaterThan(close);
    expect(ENSURE_0130.indexOf('insert into screening_v2.consent_records')).toBeGreaterThan(close);
  });

  it('M017-c adds the proof basis for phone_parsing right after the consent insert, and nothing else', () => {
    const hunk = ENSURE.hunks['M017-c consent basis'];
    expect(hunk).toBe(
      [
        "    if v_link.intake_type = 'phone_parsing' then",
        '      update screening_v2.consent_records',
        "         set proof = proof || jsonb_build_object('basis','ashby_ai_stage_application','intake_type','phone_parsing')",
        '       where id = v_consent.id',
        '      returning * into v_consent;',
        '    end if;',
        '',
      ].join('\n'),
    );
    expect(ENSURE_0130).toContain(') returning * into v_consent;\n    -- ▼ 0130 M017-c consent basis\n');
    // resume_parsing keeps the 0114 basis; source and consent_source are untouched.
    expect(ENSURE_0130).toContain(
      "jsonb_build_object('basis', 'ashby_application_submission', 'application_link_id', v_link.id)",
    );
    expect(code(hunk)).not.toMatch(/\bsource\b|consent_source|consents|status/);
  });

  it('no hunk adds a status, a handler, a lock or a clock read', () => {
    for (const [tag, hunk] of Object.entries({ ...ADMIT.hunks, ...ENSURE.hunks })) {
      expect(hunk, tag).not.toMatch(/'status'/);
      expect(hunk, tag).not.toMatch(/exception/i);
      expect(code(hunk), tag).not.toMatch(/pg_advisory|for update|raise\b/);
      expect(code(hunk), tag).not.toMatch(MACHINE_CLOCK);
    }
  });
});

describe('0130 §3 — admit keeps its vocabulary and its lock order', () => {
  it('the status vocabulary is unchanged (29 statuses, as 0114)', () => {
    expect(functionStatuses('admit_phone_attempt').size).toBe(29);
    expect(statusLiterals(ADMIT_0130)).toEqual(statusLiterals(ADMIT_0114));
  });

  it('LOCK 1 is still the first statement and no exception handler precedes the halt read', () => {
    const src = code(ADMIT_0130);
    const begin = src.indexOf('\nbegin\n');
    const first = src.slice(begin + '\nbegin\n'.length).trimStart();
    expect(first.startsWith("perform pg_advisory_xact_lock(hashtext('phone_admission'));")).toBe(true);
    const halt = src.indexOf('from screening_v2.phone_control');
    expect(halt).toBeGreaterThan(-1);
    expect(src.slice(0, halt)).not.toMatch(/\bexception\b/);
  });

  it('0130 adds the word exception nowhere in §3: every occurrence is lifted 0114 text', () => {
    const count = (s: string) => s.split(/exception/i).length - 1;
    expect(count(ADMIT_0114)).toBeGreaterThan(0);
    expect(count(ADMIT_0130)).toBe(count(ADMIT_0114));
    expect(count(section(3).replace(ADMIT_0130, ''))).toBe(0);
  });
});

describe('0130 — signatures, grants and comments', () => {
  for (const { name, sig } of LIFTED) {
    it(`${name}: the 0114 signature, revoke/grant and comment are restated`, () => {
      expect(header(bodyIn(M0130, name))).toBe(header(bodyIn(M0114, name)));
      const grants =
        `revoke all on function screening_v2.${name}(${sig})\n  from public, anon, authenticated;\n` +
        `grant execute on function screening_v2.${name}(${sig})\n  to service_role;\n`;
      expect(M0114).toContain(grants);
      expect(M0130).toContain(grants);
      // The 0114 comment, with one 0130 sentence before its closing posture.
      const restated = commentText(M0130, name).replace(
        /0130 \(M017, ADR-0018\): .*?(?=Service-role-only\.$)/,
        '',
      );
      expect(restated).toBe(commentText(M0114, name));
      expect(commentText(M0130, name)).toContain('0130 (M017, ADR-0018): ');
    });
  }

  for (const { name, section: n, sig } of DECLARED) {
    it(`${name}: SECURITY DEFINER, pinned search_path, service_role-only, commented`, () => {
      const s = section(n);
      expect(bodyIn(M0130, name)).toMatch(/\nsecurity definer\nset search_path = pg_catalog, screening_v2\nas \$\$/);
      expect(s).toContain(`revoke all on function screening_v2.${name}(${sig})\n  from public, anon, authenticated;`);
      expect(s).toContain(`grant execute on function screening_v2.${name}(${sig})\n  to service_role;`);
      expect(s).not.toMatch(
        new RegExp(`grant execute on function screening_v2\\.${name}[^;]*to (?:anon|authenticated|public)`),
      );
      expect(s).toContain(`comment on function screening_v2.${name} is`);
    });
  }
});

describe('0130 — no machine clock and no catch-all handler', () => {
  for (const { name } of DECLARED) {
    it(`${name}: no machine-clock read in the body`, () => {
      expect(code(bodyIn(M0130, name))).not.toMatch(MACHINE_CLOCK);
    });
  }

  it('the only now() in the code is the signature default admit, ensure and verify keep from 0114/0099', () => {
    expect(M0130.replace(/--[^\n]*/g, '').match(/now\(\)/g)).toHaveLength(3);
    for (const name of [...LIFTED.map((d) => d.name), 'verify_candidate_phone']) {
      expect(header(bodyIn(M0130, name)), name).toMatch(/p_now\s+timestamptz default now\(\)\n\)/);
    }
    expect(code(M0130)).not.toMatch(MACHINE_CLOCK);
  });

  it('no `when others` anywhere in the code', () => {
    expect(code(M0130)).not.toMatch(/when\s+others/i);
  });
});

describe('0130 — phone_parsing is new in 0130', () => {
  it('no earlier migration mentions phone_parsing', { timeout: 60_000 }, () => {
    const earlier = readdirSync(MIGRATIONS_DIR)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) < 130)
      .sort();
    expect(earlier.length).toBeGreaterThan(0);
    const mentioning = earlier.filter((f) => readFileSync(MIGRATIONS_DIR + f, 'utf8').includes('phone_parsing'));
    expect(mentioning).toEqual([]);
    expect(M0130).toContain('phone_parsing');
  });
});

describe('0130 — the drift check names the 0130 text', () => {
  for (const { name, sig } of DECLARED) {
    it(`${name}: one check, whose signature is the 0130 revoke/grant signature and whose token is in the body`, () => {
      // 0199 re-declares admit_phone_attempt and adds its own line on `dial_limit_reached`
      // (phone-dial-limit-migration.test.ts); the 0130 line is the one that is not that.
      // 0208 (cold / warm routing) adds one line each on admit and ensure, on the routing call its
      // hunk makes (phone-routing-migration.test.ts).
      const later: Record<string, string[]> = {
        admit_phone_attempt: ['dial_limit_reached', 'phone_route_admit', 'M065 inbound'],
        ensure_ashby_phone_engagement: ['phone_route_sync_agent', 'ashby_links_same_job', 'M065 inbound'],
        // 0256 (a candidate calls in): one line for each body it re-declares, on its block marker.
        release_ashby_number_after_identity_mismatch: ['M065 inbound'],
      };
      const checks = driftChecks().filter((c) => c.signature.startsWith(`screening_v2.${name}(`)
        && !(later[name] ?? []).includes(c.token));
      expect(checks).toHaveLength(1);
      expect(checks[0].signature).toBe(`screening_v2.${name}(${sig.replace(/\s+/g, '')})`);
      expect(bodyIn(M0130, name)).toContain(checks[0].token);
    });
  }
});

describe('0130 Addendum B — the second-mismatch release (B2) and the unreadable-resume fallback (B3)', () => {
  const RELEASE = bodyIn(M0130, 'release_ashby_number_after_identity_mismatch');
  const APPLY = bodyIn(M0130, 'apply_ashby_candidate_profile');
  const CLAIM = bodyIn(M0130, 'claim_ashby_profile_due');

  it('§1 adds identity_mismatch_attempt_id as a nullable uuid with no foreign key, commented', () => {
    const s1 = code(section(1));
    expect(s1).toMatch(/add column if not exists identity_mismatch_attempt_id uuid;/);
    expect(s1).not.toMatch(/identity_mismatch_attempt_id[^,;]*references/);
    expect(section(1)).toContain(
      'comment on column screening_v2.ashby_application_links.identity_mismatch_attempt_id is',
    );
  });

  it('§7 answers released, first_mismatch_retry, not_applicable, not_found and invalid_request only', () => {
    expect(statusLiterals(RELEASE)).toEqual(
      new Set(['invalid_request', 'not_found', 'not_applicable', 'first_mismatch_retry', 'released']),
    );
  });

  it('§7 keeps the lock order and decides the mismatch count only after every guard', () => {
    const src = code(RELEASE);
    const at = (s: string) => {
      const i = src.indexOf(s);
      expect(i, s).toBeGreaterThan(-1);
      return i;
    };
    const advisory = at("hashtext('ashby_phone_engagement')");
    const link = at('from screening_v2.ashby_application_links\n   where id = v_link_id');
    const eng = at('from screening_v2.phone_engagements\n   where id = v_eng_id\n   for update');
    const cand = at('from screening_v2.candidates\n   where id = v_eng.candidate_id\n   for update');
    const verified = at('from screening_v2.phone_number_verifications');
    const replay = at('if v_link.identity_mismatch_attempt_id = p_attempt_id then');
    const record = at('set identity_mismatch_attempt_id = p_attempt_id');
    const clear = at('set phone_e164 = null, phone_valid = false');
    const cancel = at("set state = 'cancelled', state_reason = 'identity_unconfirmed'");
    expect(advisory).toBeLessThan(link);
    expect(link).toBeLessThan(eng);
    expect(eng).toBeLessThan(cand);
    expect(cand).toBeLessThan(verified);
    expect(verified).toBeLessThan(replay);
    expect(replay).toBeLessThan(record);
    expect(record).toBeLessThan(clear);
    expect(clear).toBeLessThan(cancel);
    // A recorded mismatch counts only for this engagement, on the number now applied.
    expect(src).toContain('and m.engagement_id = v_eng.id');
    expect(src).toContain('and m.admitted_at >= v_candidate.ashby_phone_applied_at');
  });

  /** The document verdicts B3 falls back on, in SQL; mirrored by `isUnreadableResumeReason`. */
  const VERDICT_IN =
    "in ('scan_infected', 'parse_extract_failed',\n%PAD%'parse_no_output', 'parse_output_exceeded',\n%PAD%'no_extractable_fields')";

  it('§5 step 9 lets phone_parsing through a handle only when its ingestion rests in failed_review on a document verdict', () => {
    const src = code(APPLY);
    expect(src).toContain('select state, failed_reason into v_ing_state, v_ing_reason');
    expect(src).toContain(
      [
        '  v_unreadable := v_link.external_resume_file_handle is not null',
        "                  and v_ing_state is not distinct from 'failed_review'",
        '                  and coalesce(v_ing_reason ' + VERDICT_IN.replaceAll('%PAD%', ' '.repeat(48)),
        "                               or left(v_ing_reason, 6) = 'guard_', false);",
      ].join('\n'),
    );
    expect(src).toContain(
      [
        '    if (v_link.external_resume_file_handle is not null',
        "        or (v_ing_state is not null and v_ing_state <> 'queued'))",
        '       and not v_unreadable then',
      ].join('\n'),
    );
    // The identity fill keys on the same verdict, never on the bare state.
    expect(src).toContain('and (v_candidate.resume_id is null or v_unreadable) then');
    expect(src.split("'failed_review'").length - 1).toBe(1);
    // No machine-class reason is in the verdict list.
    for (const machine of ['parse_error', 'parse_bad_output', 'parse_timeout', 'parse_overload',
      'materialize_failed', 'unexpected_error', 'scan_unavailable_deadline', 'fetch_']) {
      expect(src, machine).not.toContain(`'${machine}`);
    }
  });

  it('§6 has arm C: a link with a handle whose ingestion rested in failed_review on a document verdict, stamped or not', () => {
    const src = code(CLAIM);
    expect(src).toContain(
      "(l.intake_type in ('resume_parsing', 'phone_parsing')\n          and l.external_resume_file_handle is not null",
    );
    expect(src).toContain(
      [
        "and i.state = 'failed_review'",
        '                         and (i.failed_reason ' + VERDICT_IN.replaceAll('%PAD%', ' '.repeat(50)),
        "                              or left(i.failed_reason, 6) = 'guard_')",
        '                         and i.updated_at <= p_now - make_interval(secs => p_min_age_seconds))',
      ].join('\n'),
    );
    // Arms B and C share the "no engagement past pending_prereqs" rule.
    expect(src.split("(e.terminal_at is not null or e.state <> 'pending_prereqs')").length - 1).toBe(2);
    expect(src).toContain('for update of l skip locked');
  });

  it('the SQL verdict list and the API trigger agree, code for code, and exclude every reason a requeue door re-runs', () => {
    const listed = (src: string) => {
      const m = /failed_reason\)? in \(([^)]*)\)|v_ing_reason in \(([^)]*)\)/.exec(src);
      expect(m).not.toBeNull();
      return [...(m![1] ?? m![2]).matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort();
    };
    const sqlApply = listed(code(APPLY));
    expect(listed(code(CLAIM))).toEqual(sqlApply);
    for (const reason of sqlApply) expect(isUnreadableResumeReason(reason), reason).toBe(true);
    expect(isUnreadableResumeReason('guard_magic_mismatch')).toBe(true);
    // 0040's operator recovery list, 0041's legacy door, and the codes the
    // generic requeue (re-import) re-runs: none of them falls back.
    const RECOVERABLE_0040 = /v_recoverable_reasons constant text\[\] := array\[([\s\S]*?)\];/.exec(
      lf(readFileSync(`${MIGRATIONS_DIR}0040_ashby_recovery_queue_admission.sql`, 'utf8')),
    );
    expect(RECOVERABLE_0040).not.toBeNull();
    const recoverable = [...code(RECOVERABLE_0040![1]).matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
    expect(recoverable).toContain('materialize_failed');
    for (const reason of [...recoverable, 'parse_bad_output', 'unexpected_error', 'scan_unavailable_deadline',
      'scan_deferral_exhausted', 'scan_scanner_error', 'fetch_timeout', 'fetch_url_unresolved',
      'fetch_provider_error', 'ingestion_midflight_restart', 'ingestion_midflight_recently_active']) {
      expect(sqlApply, reason).not.toContain(reason);
      expect(isUnreadableResumeReason(reason), reason).toBe(false);
    }
    expect(isUnreadableResumeReason(null)).toBe(false);
    expect(isUnreadableResumeReason(undefined)).toBe(false);
  });
});

describe('0130 §8 — verify_candidate_phone locks the engagements before the candidate (M017-d)', () => {
  const VERIFY_0099 = bodyIn(M0099, 'verify_candidate_phone');
  const VERIFY_0130 = bodyIn(M0130, 'verify_candidate_phone');
  const VERIFY = stripHunks(VERIFY_0130);
  const APPLY_BODY = bodyIn(M0130, 'apply_ashby_candidate_profile');

  it('= 0099 + the M017-d hunk only (pure insertion)', () => {
    expect(VERIFY.tags).toEqual(['M017-d engagements before the candidate']);
    expect(VERIFY.residue).toBe(VERIFY_0099);
    expect(statusLiterals(VERIFY.hunks['M017-d engagements before the candidate']!)).toEqual(new Set());
  });

  it('the hunk locks exactly the rows the 0099 clear rewrites, in id order, before the candidate', () => {
    const src = code(VERIFY_0130);
    const at = (s: string) => {
      const i = src.indexOf(s);
      expect(i, s).toBeGreaterThan(-1);
      return i;
    };
    const lock = at(
      [
        '  perform 1',
        '    from screening_v2.phone_engagements e',
        '   where e.candidate_id = p_candidate_id',
        '     and e.terminal_at is null',
        "     and e.state_reason = 'phone_invalid'",
        '   order by e.id',
        '     for update of e;',
      ].join('\n'),
    );
    const cand = at('select * into v_candidate from screening_v2.candidates\n   where id = p_candidate_id for update;');
    const clear = at('update screening_v2.phone_engagements\n     set state_reason = null');
    expect(at("return jsonb_build_object('status', 'invalid_phone');")).toBeLessThan(lock);
    expect(lock).toBeLessThan(cand);
    expect(cand).toBeLessThan(clear);
  });

  it('§5 apply keeps engagement-then-candidate, the order §8 now matches', () => {
    const src = code(APPLY_BODY);
    const eng = src.indexOf('from screening_v2.phone_engagements\n   where application_link_id = v_link.id');
    const cand = src.indexOf('from screening_v2.candidates\n   where id = v_link.candidate_id\n   for update;');
    expect(eng).toBeGreaterThan(-1);
    expect(cand).toBeGreaterThan(eng);
  });
});

describe('0130 §5-§7 — answers carry codes, never contact data', () => {
  it('no returned key in the new RPCs names a contact datum', () => {
    const keys: string[] = [];
    for (const n of [5, 6, 7]) {
      for (const m of code(section(n)).matchAll(/jsonb_build_object\(([^()]*)\)/g)) {
        const args = m[1].split(',').map((a) => a.trim());
        keys.push(...args.filter((_a, i) => i % 2 === 0));
      }
    }
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(key).toMatch(/^'[a-z_]+'$/);
      expect(key).not.toMatch(/phone|email|contact|name/);
    }
  });
});
