/**
 * Test support: deterministic extraction from the phone migrations.
 *
 * The drift tests read the MIGRATION TEXT rather than a hand-copied list, so a
 * migration that adds a status, widens a CHECK or renames a parameter turns
 * the TypeScript unions red instead of turning a benign refusal into a thrown
 * error on a billable path. Every extractor here is fail-closed: a missing
 * anchor throws rather than yielding an empty set that would make an
 * assertion pass vacuously.
 *
 * ── WHY THIS IS MIGRATION-AWARE RATHER THAN 0042-ONLY ─────────────────
 * 0043 does what a forward-only migration is supposed to do: it RE-DECLARES
 * two CHECKs in full and REPLACES one function body. So for anything it
 * touches, 0042's text is no longer what the database enforces — it is
 * history.
 *
 * An extractor pinned to 0042 would therefore keep reading the OLD
 * declaration and keep passing while the TypeScript union and the live schema
 * diverged. That is strictly worse than no drift test, because it still reads
 * like one. The lesson is the one P3 recorded when its own tripwire had to
 * change: a tripwire that cannot fire once the thing it guards moves is not a
 * weaker control, it is a misleading one.
 *
 * 0044 does it a second time: it REPLACES `apply_phone_event` again, so for
 * that function 0043's text is now history too.
 *
 * So extraction searches migrations NEWEST-FIRST and the newest declaration
 * wins — exactly the resolution order Postgres itself applies. Adding a phone
 * migration means adding one line to `PHONE_MIGRATIONS`, whose contents are
 * asserted non-empty at import so a missing file fails loudly rather than
 * making every extractor return nothing.
 *
 * Not a `.test.ts` file, so vitest does not collect it as a suite.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 0130 (M017, ADR-0018, one migration in numbered sections) lifts
// admit_phone_attempt and ensure_ashby_phone_engagement IN FULL from 0114 with
// marked intake-gate hunks, and declares apply_ashby_candidate_profile,
// claim_ashby_profile_due and release_ashby_number_after_identity_mismatch,
// which no earlier migration mentions. It must sit FIRST, ahead of 0125, or
// every extractor reads the superseded 0114 admit and ensure bodies.
// 0168 (the opening interest check) re-declares apply_phone_event from 0114
// BYTE FOR BYTE plus two marked `0168` blocks (the candidate.not_interested
// branch and its session cancel), re-declares 0042's
// chk_call_sessions_terminal_reason with 'not_interested', and adds
// roles.interest_check. 0195 lifts its apply_phone_event body again.
// 0195 (the pre-consent hang-up cap) re-declares apply_phone_event from 0168
// BYTE FOR BYTE plus two marked `0195` blocks (a declare line and the cap in
// the pre-disclosure branch) and adds the constant
// phone_max_pre_consent_hangups(). It is the newest phone body, so it sits FIRST.
// 0199 (three dials per screening cycle) re-declares admit_phone_attempt from
// 0130 BYTE FOR BYTE plus two marked `0199` hunks (a declare block and the
// dial-limit block after the halt read) and adds phone_max_dials_per_cycle(),
// phone_engagement_reached_dials and phone_engagement_callback_owed. It is the
// newest admit body, so it sits FIRST.
// 0208 (cold / warm call routing) re-declares admit_phone_attempt from 0199,
// ensure_ashby_phone_engagement from 0130 and phone_due_row_dialable from 0186,
// each BYTE FOR BYTE plus marked `0208` hunks (phone-routing-migration.test.ts
// strips them back to the originals), and adds the routing functions and RPCs.
// It is the newest admit AND ensure body, so it sits FIRST.
// 0212 (one person on a new job, owner decision 2026-12-16) re-declares
// ensure_ashby_phone_engagement from 0208 BYTE FOR BYTE plus two marked `0212
// same job` hunks (the duplicate hold needs the SAME Ashby job;
// ashby-tag-new-application-migration.test.ts strips them back to 0208), and adds
// the Christy tag and hold-release functions. It is the newest ensure body, so it
// sits FIRST.
// 0215 (Christy reads 1,500 characters of the job description) re-declares
// get_phone_assessment_state from 0070 BYTE FOR BYTE apart from one marked line
// (`left(v_role.jd, 1500)`; phone-jd-1500-migration.test.ts strips it back to
// 0070). It is the newest body of that read, so it sits FIRST.
// 0246 (M063, candidates book Christy's call time on WhatsApp) re-declares
// schedule_phone_appointment from 0114 BYTE FOR BYTE plus one marked `0246 book
// source` hunk (the allowlist gains 'candidate_whatsapp'; the old line kept as
// `-- was:`), re-declares chk_phone_appointments_source with the fourth source,
// and adds the whatsapp_book_* functions and the booked-call due read
// list_phone_wa_book_due (whatsapp-book-migration.test.ts). It is the newest
// schedule body and the newest source CHECK, so it sits FIRST.
export const MIGRATION_0246_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0246_whatsapp_book_call.sql', import.meta.url),
);

export const MIGRATION_0246 = readFileSync(MIGRATION_0246_PATH, 'utf8');

// 0255 re-declares abandon_phone_attempt_infra from 0083 BYTE FOR BYTE plus one
// marked hunk (phone-put-back-slot-migration.test.ts). It is the newest body of
// that function, so it sits FIRST.
export const MIGRATION_0255_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0255_phone_put_back_slot.sql', import.meta.url),
);

export const MIGRATION_0255 = readFileSync(MIGRATION_0255_PATH, 'utf8');

// 0254 (the opt-out said before consent) re-declares apply_phone_event from
// 0252 BYTE FOR BYTE plus four marked hunks (m0254-opt-out-migration.test.ts).
// It is the newest apply_phone_event body, so it precedes 0252.
export const MIGRATION_0254_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0254_phone_opt_out_before_consent.sql', import.meta.url),
);

export const MIGRATION_0254 = readFileSync(MIGRATION_0254_PATH, 'utf8');

// 0256 (a candidate calls in) re-declares eight phone functions, apply_phone_event
// among them, each its newest body BYTE FOR BYTE plus blocks marked `M065 inbound`
// (m065-inbound-migration.test.ts), so it sits FIRST.
export const MIGRATION_0256_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0256_phone_inbound_screening.sql', import.meta.url),
);

export const MIGRATION_0256 = readFileSync(MIGRATION_0256_PATH, 'utf8');

// 0257 (the request paths of an inbound screening) re-declares schedule_phone_appointment,
// request_phone_rescreen and confirm_candidate_voice_callback among others, each its newest body BYTE FOR BYTE
// plus blocks marked `M065 inbound` (m065-requests-migration.test.ts), so it sits FIRST.
export const MIGRATION_0257_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0257_phone_inbound_requests.sql', import.meta.url),
);

export const MIGRATION_0257 = readFileSync(MIGRATION_0257_PATH, 'utf8');

// 0265 (a caller's own time before the consent line) re-declares schedule_phone_appointment from 0257 BYTE FOR
// BYTE plus blocks marked `M065 inbound own time` (m065-own-time.test.ts), so it sits before 0257.
export const MIGRATION_0265_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0265_phone_inbound_own_time.sql', import.meta.url),
);

export const MIGRATION_0265 = readFileSync(MIGRATION_0265_PATH, 'utf8');

// 0266 (the same rule where the time is confirmed on the call itself) re-declares confirm_candidate_voice_callback
// from 0257 BYTE FOR BYTE plus blocks with the same mark, so it sits FIRST.
export const MIGRATION_0266_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0266_phone_inbound_own_time_confirm.sql', import.meta.url),
);

export const MIGRATION_0266 = readFileSync(MIGRATION_0266_PATH, 'utf8');

// 0268 (a call the candidate asks for on WhatsApp) re-declares admit_phone_attempt, phone_due_row_dialable, open_phone_inbound_cycle
// and phone_inbound_answer (0256) and request_phone_rescreen (0257) among others, each its newest body with only the places marked
// `0268` changed (whatsapp-asked-call.test.ts), so it sits FIRST.
export const MIGRATION_0268_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0268_whatsapp_ask_for_call.sql', import.meta.url),
);

export const MIGRATION_0268 = readFileSync(MIGRATION_0268_PATH, 'utf8');

// 0269 (no call straight back after a hang-up) re-declares apply_phone_event, the lease sweep, finalize, the assessment state,
// schedule_phone_appointment and confirm_candidate_voice_callback among others, each its newest body BYTE FOR BYTE plus
// blocks marked `0269 drop rule` (m069-drop-rule-migration.test.ts), so it sits FIRST.
export const MIGRATION_0269_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0269_phone_no_quick_redial.sql', import.meta.url),
);

export const MIGRATION_0269 = readFileSync(MIGRATION_0269_PATH, 'utf8');

/** A body without the blocks 0269 added; a line such a block replaced comes back from its `-- was:`. */
export const withoutDropRule = (body: string): string =>
  body.replace(/^[ ]*-- ▼ 0269 drop rule\n([\s\S]*?)^[ ]*-- ▲ 0269 drop rule\n/gm, (_all, block: string) =>
    (block.match(/^[ ]*-- was: .*\n/gm) ?? []).map((line) => line.replace(/^[ ]*-- was: /, '')).join(''));

/** A body without the blocks 0256, 0257, 0265, 0266 and 0269 added: what the tests of the earlier migrations compare against. */
export const withoutInboundBlocks = (body: string): string =>
  withoutDropRule(body).replace(/[ ]*-- ▼ M065 inbound [^\n]*\n[\s\S]*?-- ▲ M065 inbound [^\n]*\n/g, '');

/** The admission body without the one condition 0268 put on guard B. */
export const withoutAskedCall = (body: string): string =>
  body.replace(/\n[ ]*-- ▼ 0268 ask guard B\n[\s\S]*?-- ▲ 0268 ask guard B\n[ ]*then\n/, ' then\n');

// 0252 (M064, the rejection rule) re-declares apply_phone_event from 0195 BYTE
// FOR BYTE plus three marked hunks (m064-rejections-migration.test.ts). It is
// the newest apply_phone_event body, so it sits FIRST.
export const MIGRATION_0252_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0252_phone_rejections.sql', import.meta.url),
);

export const MIGRATION_0252 = readFileSync(MIGRATION_0252_PATH, 'utf8');

export const MIGRATION_0215_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0215_phone_jd_1500.sql', import.meta.url),
);

export const MIGRATION_0215 = readFileSync(MIGRATION_0215_PATH, 'utf8');

export const MIGRATION_0212_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0212_ashby_tag_new_application.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0212 = readFileSync(MIGRATION_0212_PATH, 'utf8');

export const MIGRATION_0208_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0208_phone_routing_lanes.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0208 = readFileSync(MIGRATION_0208_PATH, 'utf8');

export const MIGRATION_0199_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0199_phone_dial_limit.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0199 = readFileSync(MIGRATION_0199_PATH, 'utf8');

export const MIGRATION_0195_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0195_phone_pre_consent_hangup_cap.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0195 = readFileSync(MIGRATION_0195_PATH, 'utf8');

export const MIGRATION_0168_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0168_phone_interest_check.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0168 = readFileSync(MIGRATION_0168_PATH, 'utf8');

export const MIGRATION_0130_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0130_ashby_phone_parsing_intake.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0130 = readFileSync(MIGRATION_0130_PATH, 'utf8');

// 0125 (M013 S02, PR-2, one migration in numbered sections) re-declares
// set_phone_session_duration (0076, never registered here: it is a trigger
// function, not an RPC) and declares stamp_phone_attempt_room_name and
// phone_session_leg_duration. Later S02 sections lift
// finalize_phone_partial_sessions and enforce_phone_engagement_transition from
// 0114, so it must sit ahead of 0114 (directly behind 0130), or every
// extractor reads a superseded body. If 0125 is ever renumbered, this constant
// and its PHONE_MIGRATIONS entry are the places to change.
export const MIGRATION_0125_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0125_phone_recording_integrity.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0125 = readFileSync(MIGRATION_0125_PATH, 'utf8');

// 0114 (PR-C, one migration in numbered sections) re-declares IN FULL, each
// exactly once: apply_phone_event, finalize_phone_partial_sessions and
// sweep_phone_stranded_sessions (from 0113), enforce_phone_engagement_transition
// (0045), admit_phone_attempt (0095), ensure_ashby_phone_engagement and
// request_phone_rescreen (0057), schedule_candidate_phone_appointment (0058),
// schedule_phone_appointment, expire_phone_appointments and clear_phone_halt
// (0042), set_phone_halt (0110), and re-creates chk_phone_call_attempts_outcome
// (0095) and chk_audit_action (0102). It must outrank 0113 and 0112, or every
// extractor reads a superseded body or CHECK list.
export const MIGRATION_0114_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0114_phone_outcome_integrity.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0114 = readFileSync(MIGRATION_0114_PATH, 'utf8');

// 0113 re-declares apply_phone_event and finalize_phone_partial_sessions (both
// from 0095), confirm_candidate_voice_callback (from 0073) and
// sweep_phone_stranded_sessions (from 0045) IN FULL: the E6 pre-answer ledger
// branch and the E4 callback-leg detach. It must outrank all of those, or every
// extractor reads a superseded body and the drift tests go blind to the change.
export const MIGRATION_0113_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0113_phone_answer_and_callback_leg.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0113 = readFileSync(MIGRATION_0113_PATH, 'utf8');

// 0112 re-declares reclaim_phone_attempt_leases IN FULL (0096's body plus the
// E3 redial hold: the RESTORE branch now also sets next_eligible_at and the
// audit row carries `redial_not_before`). It must outrank 0096, or every
// extractor — the clock check, the parameter order, the status vocabulary —
// reads the superseded body that restored an engagement with no hold and let
// it be redialled within seconds. It also narrows the engagement-claim unique
// index to live sessions (E1) and adds the voice-worker agent-name RPC (E2);
// the voice-worker RPCs are NOT phone-domain and are not in RPC_NAMES below,
// for the same reason 0083's pair is not.
export const MIGRATION_0112_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0112_phone_dial_orchestration_hardening.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0112 = readFileSync(MIGRATION_0112_PATH, 'utf8');

// 0105 re-declares commit_phone_item_turn IN FULL (0071's body plus
// `p_is_gate`, and the 0071 signature dropped first). It must outrank 0071,
// or the contract's parameter-order check reads the superseded six-argument
// signature and the new flag is invisible to the drift tests.
export const MIGRATION_0105_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0105_gate_transcript_per_item.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0105 = readFileSync(MIGRATION_0105_PATH, 'utf8');

export const MIGRATION_0107_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0107_phone_attempt_evidence.sql', import.meta.url),
);

export const MIGRATION_0107 = readFileSync(MIGRATION_0107_PATH, 'utf8');

// 0104 declares defer_phone_dial_for_questions — the dial grace that lets
// per-candidate question generation finish before the plan is snapshotted.
// A brand-new function no earlier migration mentions, so its position is not
// load-bearing; it leads because newest-first is the rule this list follows.
export const MIGRATION_0104_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0104_candidate_questions_dial_grace.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0104 = readFileSync(MIGRATION_0104_PATH, 'utf8');

// 0103 re-declares start_phone_assessment IN FULL (0044's body, with the
// candidate's own questions preferred over the role template and the inline
// validation loop lifted into phone_normalize_question_plan). It must therefore
// outrank 0044, or every extractor reads 0044's superseded body and this file's
// whole premise — that the newest declaration wins, as Postgres resolves it —
// stops holding for the one function that decides what a live call asks.
export const MIGRATION_0103_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0103_candidate_screening_questions.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0103 = readFileSync(MIGRATION_0103_PATH, 'utf8');

// 0096 re-declares reclaim_phone_attempt_leases IN FULL (0071's body plus the
// answered-leg grace), so it must come FIRST — ahead of 0095 — or every
// extractor reads 0071's superseded body and the new grace is invisible to the
// drift tests. It also declares `sweep_phone_orphan_sessions` and
// `phone_answered_reclaim_grace`, which no earlier migration mentions.
export const MIGRATION_0096_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0096_phone_live_call_protection.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0096 = readFileSync(MIGRATION_0096_PATH, 'utf8');

// 0111 re-declares phone_ist_window_open IN FULL (0085's body plus the single
// owner-test date 2026-09-30). It must outrank 0085, or functionBody() reads
// the superseded predicate and the TS mirror drift test is blind to the date.
export const MIGRATION_0111_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0111_phone_owner_test_night_2026_09_30.sql', import.meta.url),
);

export const MIGRATION_0111 = readFileSync(MIGRATION_0111_PATH, 'utf8');

// 0110 re-declares set_phone_halt IN FULL (the reason in force escalates to the
// most restrictive one requested and is never downgraded). It must outrank
// 0042, or every extractor — the reason allowlist, the status vocabulary and
// the RESULT keys (`halt_reason`, `reason_escalated`) — reads 0042's
// superseded first-reason-wins body.
export const MIGRATION_0110_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0110_phone_halt_reason_precedence.sql', import.meta.url),
);

export const MIGRATION_0110 = readFileSync(MIGRATION_0110_PATH, 'utf8');

// 0108 declares the attempt-recording quarantine RPC. It supersedes nothing,
// so its position is free — but it belongs in the corpus, because a test that
// applies PHONE_MIGRATIONS and then calls the RPC must find it.
export const MIGRATION_0108_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0108_attempt_recording_quarantine.sql', import.meta.url),
);

export const MIGRATION_0108 = readFileSync(MIGRATION_0108_PATH, 'utf8');

// 0095 re-declares apply_phone_event, admit_phone_attempt and
// finalize_phone_partial_sessions IN FULL (lifted verbatim from 0067, 0094 and
// 0072 respectively, then patched), and declares the same-day retry sweep. It
// must therefore precede those files in PHONE_MIGRATIONS so `newestContaining`
// resolves those four to this file rather than to a superseded body.
export const MIGRATION_0095_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0095_phone_call_outcome_hygiene.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0095 = readFileSync(MIGRATION_0095_PATH, 'utf8');

export const MIGRATION_0094_PATH = fileURLToPath(
  new URL(
    '../../../../supabase/migrations/0094_phone_dial_scope_fleet_cap_suppressions.sql',
    import.meta.url,
  ),
);

export const MIGRATION_0094 = readFileSync(MIGRATION_0094_PATH, 'utf8');

export const MIGRATION_0042_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0042_phone_screening.sql', import.meta.url),
);

export const MIGRATION_0042 = readFileSync(MIGRATION_0042_PATH, 'utf8');

export const MIGRATION_0043_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0043_phone_safe_dialer.sql', import.meta.url),
);

export const MIGRATION_0043 = readFileSync(MIGRATION_0043_PATH, 'utf8');

export const MIGRATION_0044_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0044_phone_assessment_resume.sql', import.meta.url),
);

export const MIGRATION_0044 = readFileSync(MIGRATION_0044_PATH, 'utf8');

export const MIGRATION_0045_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0045_phone_runtime_liveness.sql', import.meta.url),
);

export const MIGRATION_0045 = readFileSync(MIGRATION_0045_PATH, 'utf8');

export const MIGRATION_0051_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0051_phone_session_egress_stamp.sql', import.meta.url),
);

export const MIGRATION_0051 = readFileSync(MIGRATION_0051_PATH, 'utf8');

export const MIGRATION_0052_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0052_phone_turn_timing.sql', import.meta.url),
);

export const MIGRATION_0052 = readFileSync(MIGRATION_0052_PATH, 'utf8');

export const MIGRATION_0057_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0057_phone_rescreen_cycles.sql', import.meta.url),
);

export const MIGRATION_0057 = readFileSync(MIGRATION_0057_PATH, 'utf8');

export const MIGRATION_0060_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0060_phone_cagv_contract.sql', import.meta.url),
);

export const MIGRATION_0060 = readFileSync(MIGRATION_0060_PATH, 'utf8');

export const MIGRATION_0061_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0061_phone_consent_start.sql', import.meta.url),
);

export const MIGRATION_0061 = readFileSync(MIGRATION_0061_PATH, 'utf8');

export const MIGRATION_0063_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0063_phone_candidate_test_gate.sql', import.meta.url),
);

export const MIGRATION_0063 = readFileSync(MIGRATION_0063_PATH, 'utf8');

export const MIGRATION_0064_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0064_phone_temporary_247_window.sql', import.meta.url),
);

export const MIGRATION_0064 = readFileSync(MIGRATION_0064_PATH, 'utf8');

export const MIGRATION_0065_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0065_phone_speakable_parity.sql', import.meta.url),
);

export const MIGRATION_0065 = readFileSync(MIGRATION_0065_PATH, 'utf8');

export const MIGRATION_0066_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0066_phone_directive_topics.sql', import.meta.url),
);

export const MIGRATION_0066 = readFileSync(MIGRATION_0066_PATH, 'utf8');

export const MIGRATION_0067_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0067_phone_full_call_capture.sql', import.meta.url),
);

export const MIGRATION_0067 = readFileSync(MIGRATION_0067_PATH, 'utf8');

export const MIGRATION_0068_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0068_phone_voice_callback_confirmation.sql', import.meta.url),
);

export const MIGRATION_0068 = readFileSync(MIGRATION_0068_PATH, 'utf8');

export const MIGRATION_0070_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0070_phone_gate_free_resume_context.sql', import.meta.url),
);

export const MIGRATION_0070 = readFileSync(MIGRATION_0070_PATH, 'utf8');

export const MIGRATION_0071_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0071_phone_persistence_finalization.sql', import.meta.url),
);

export const MIGRATION_0071 = readFileSync(MIGRATION_0071_PATH, 'utf8');

export const MIGRATION_0072_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0072_phone_partial_assessment.sql', import.meta.url),
);

export const MIGRATION_0072 = readFileSync(MIGRATION_0072_PATH, 'utf8');

// 0073 re-declares confirm_candidate_voice_callback IN FULL (0068's body plus
// the owner-callback Ashby hand-off) and declares enqueue_ashby_cycle_scorecard.
// It was never registered, so until 0113 the extractors resolved confirm to
// 0068's SUPERSEDED body — the 0103 lesson again. Registered so the list is
// complete for the function 0113 lifts from it.
export const MIGRATION_0073_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0073_phone_owner_callback_ashby.sql', import.meta.url),
);

export const MIGRATION_0073 = readFileSync(MIGRATION_0073_PATH, 'utf8');

export const MIGRATION_0075_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0075_phone_objective_coverage.sql', import.meta.url),
);

export const MIGRATION_0075 = readFileSync(MIGRATION_0075_PATH, 'utf8');

export const MIGRATION_0077_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0077_phone_objective_coverage_cursor_fix.sql', import.meta.url),
);

export const MIGRATION_0077 = readFileSync(MIGRATION_0077_PATH, 'utf8');

export const MIGRATION_0081_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0081_owner_test_gate_scheduled.sql', import.meta.url),
);

export const MIGRATION_0081 = readFileSync(MIGRATION_0081_PATH, 'utf8');

export const MIGRATION_0082_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0082_phone_call_observability.sql', import.meta.url),
);

export const MIGRATION_0082 = readFileSync(MIGRATION_0082_PATH, 'utf8');

export const MIGRATION_0083_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0083_voice_worker_terminal_release.sql', import.meta.url),
);

export const MIGRATION_0083 = readFileSync(MIGRATION_0083_PATH, 'utf8');

export const MIGRATION_0085_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0085_phone_temporary_247_extension.sql', import.meta.url),
);

export const MIGRATION_0085 = readFileSync(MIGRATION_0085_PATH, 'utf8');

export const MIGRATION_0086_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0086_phone_boundary_disposition.sql', import.meta.url),
);

export const MIGRATION_0086 = readFileSync(MIGRATION_0086_PATH, 'utf8');

export const MIGRATION_0092_PATH = fileURLToPath(
  new URL('../../../../supabase/migrations/0092_phone_end_temporary_247_window.sql', import.meta.url),
);

export const MIGRATION_0092 = readFileSync(MIGRATION_0092_PATH, 'utf8');

/**
 * Every phone migration, NEWEST FIRST. Extraction walks this in order and the
 * first file that declares a thing wins, which is what "the latest declaration
 * is the effective one" means in a forward-only scheme.
 */
export const PHONE_MIGRATIONS: readonly { readonly name: string; readonly sql: string }[] =
  Object.freeze([
    // 0269 — no call straight back: seventeen bodies, each its newest one plus blocks marked `0269 drop rule`.
    { name: '0269', sql: MIGRATION_0269 },
    // 0268 — a call the candidate asks for: admit, the due row, the inbound cycle and the re-screen (marked places).
    { name: '0268', sql: MIGRATION_0268 },
    // 0266 — a caller's own time, confirmed on the call: confirm_candidate_voice_callback (0257 + marked blocks).
    { name: '0266', sql: MIGRATION_0266 },
    // 0265 — a caller's own time: schedule_phone_appointment (0257 + marked blocks).
    { name: '0265', sql: MIGRATION_0265 },
    // 0257 — requests on an inbound screening: twelve bodies, each its newest one plus marked blocks.
    { name: '0257', sql: MIGRATION_0257 },
    // 0256 — a candidate calls in: eight bodies, each its newest one plus marked `M065 inbound` blocks
    // (apply_phone_event, admit_phone_attempt, ensure_ashby_phone_engagement, the due gates, the lease
    // sweep …) and the attempt kind CHECK, so it precedes everything else.
    { name: '0256', sql: MIGRATION_0256 },
    // 0255 — the put-back: abandon_phone_attempt_infra (0083 + one marked hunk),
    // and nothing else.
    { name: '0255', sql: MIGRATION_0255 },
    // 0254 — the opt-out said before consent: apply_phone_event (0252 + four
    // marked hunks), so it precedes 0252.
    { name: '0254', sql: MIGRATION_0254 },
    // 0252 — the rejection rule: apply_phone_event (0195 + three marked hunks),
    // so it precedes 0246 and everything else.
    { name: '0252', sql: MIGRATION_0252 },
    // 0246 — WhatsApp call booking: schedule_phone_appointment (0114 + one
    // marked source hunk) and chk_phone_appointments_source, so it precedes 0114
    // and everything else.
    { name: '0246', sql: MIGRATION_0246 },
    // 0215 — the 1,500-character job description: get_phone_assessment_state
    // (0070 + one marked line), so it precedes 0070 and everything else.
    { name: '0215', sql: MIGRATION_0215 },
    // 0212 — one person on a new job: ensure_ashby_phone_engagement (0208 + two
    // marked hunks), so it precedes 0208.
    { name: '0212', sql: MIGRATION_0212 },
    // 0208 — cold / warm routing: admit_phone_attempt (0199 + marked hunks),
    // ensure_ashby_phone_engagement (0130 + marked hunks) and the routing
    // functions, so it precedes 0199 and 0130.
    { name: '0208', sql: MIGRATION_0208 },
    // 0199 — three dials per cycle: admit_phone_attempt (0130 + two marked
    // hunks) and its three helpers, so it precedes 0195 and 0130.
    { name: '0199', sql: MIGRATION_0199 },
    // 0195 — the pre-consent hang-up cap: apply_phone_event (0168 + two marked
    // blocks) and its constant, so it precedes 0168.
    { name: '0195', sql: MIGRATION_0195 },
    // 0168 — the opening interest check: apply_phone_event (0114 + two marked
    // blocks) and the session terminal-reason CHECK, so it precedes 0130.
    { name: '0168', sql: MIGRATION_0168 },
    // 0130 — M017 (ADR-0018). admit_phone_attempt and
    // ensure_ashby_phone_engagement lifted from 0114 plus the phone_parsing
    // intake hunks, and the three Ashby profile RPCs, so it precedes 0125 and
    // 0114.
    { name: '0130', sql: MIGRATION_0130 },
    // 0125 — M013 S02 (PR-2). Leg-timing columns, the room_name stamp and the
    // truthful-duration rule; its later sections lift finalize and the
    // engagement transition trigger from 0114, so it precedes 0114.
    { name: '0125', sql: MIGRATION_0125 },
    // 0114 — PR-C. Redeclares the functions in S03-RESEARCH table 1a
    // (apply_phone_event, finalize, sweep from 0113; the 0045 transition
    // trigger; admit 0095; ensure/request_phone_rescreen 0057;
    // schedule_candidate 0058; schedule/expire/clear_phone_halt 0042;
    // set_phone_halt 0110) and both §1 CHECKs, so it precedes 0113 and 0112.
    { name: '0114', sql: MIGRATION_0114 },
    // 0113 — apply_phone_event, finalize_phone_partial_sessions,
    // confirm_candidate_voice_callback and sweep_phone_stranded_sessions IN
    // FULL (E6 + E4), so it must precede 0095, 0073 and 0045.
    { name: '0113', sql: MIGRATION_0113 },
    // 0112 — reclaim_phone_attempt_leases IN FULL (the E3 redial hold), so it
    // must precede 0096, whose body it supersedes.
    { name: '0112', sql: MIGRATION_0112 },
    // 0111 — phone_ist_window_open IN FULL (one-night owner test date), so it
    // must precede 0085.
    { name: '0111', sql: MIGRATION_0111 },
    // 0110 — set_phone_halt IN FULL (halt reason precedence), so it must
    // precede 0042.
    { name: '0110', sql: MIGRATION_0110 },
    // 0108 — attempt-recording quarantine (new function, no predecessor).
    // Registered because the registry is the thing that decides WHICH body a
    // test sees: 0103 was once left out and `newestContaining` resolved
    // `start_phone_assessment` to a SUPERSEDED body for two PRs.
    { name: '0108', sql: MIGRATION_0108 },
    // 0107 — evidence-only pre-consent session binding.
    { name: '0107', sql: MIGRATION_0107 },
    // 0105 — commit_phone_item_turn IN FULL, so it must precede 0071.
    { name: '0105', sql: MIGRATION_0105 },
    // 0104 — the dial grace (defer_phone_dial_for_questions). New function,
    // no predecessor to supersede.
    { name: '0104', sql: MIGRATION_0104 },
    // 0103 — start_phone_assessment IN FULL, so it must precede 0044. It also
    // declares phone_normalize_question_plan, which no earlier migration
    // mentions.
    { name: '0103', sql: MIGRATION_0103 },
    // 0096 re-declares reclaim_phone_attempt_leases in full (0071's body plus
    // the answered-leg grace), so it leads for the same reason every entry
    // below leads: an extractor that reads a superseded body makes the drift
    // tests blind to the change.
    { name: '0096', sql: MIGRATION_0096 },
    // 0095 re-declares THREE functions in full — apply_phone_event (edges #27b,
    // #30, #31), admit_phone_attempt (the second dial of the IST day) and
    // finalize_phone_partial_sessions (a never-started call is not a completed
    // screening) — so it must come FIRST, ahead of 0094, for exactly the reason
    // spelled out below: an extractor that reads a superseded body makes the
    // drift test blind to the new refusals and outcomes. It also declares
    // sweep_phone_same_day_retry, which no earlier migration mentions.
    { name: '0095', sql: MIGRATION_0095 },
    // 0094 re-declares admit_phone_attempt IN FULL (0083's body plus the fleet
    // daily cap), so it must come FIRST or every extractor reads 0083's
    // superseded body and the new `fleet_daily_cap_reached` refusal is
    // invisible to the drift test — which is precisely the silent gap this
    // support module exists to close. It also declares the three 0094
    // suppression RPCs, which no earlier migration mentions.
    { name: '0094', sql: MIGRATION_0094 },
    // 0092 re-declares phone_temporary_247_until (cutoff pulled back to the
    // elapsed 2026-09-09, ENDING the testing all-hours window). Newest-first so
    // helperLiteral('phone_temporary_247_until') reads the effective date.
    { name: '0092', sql: MIGRATION_0092 },
    // 0086 re-declares commit_phone_question_boundary and
    // commit_phone_question_boundary_with_coverage in full (appended
    // p_disposition + the per-key disposition column), so it must be
    // NEWEST-FIRST for the extractors to read the effective bodies rather
    // than 0071/0077's.
    { name: '0086', sql: MIGRATION_0086 },
    // 0085 re-declares phone_temporary_247_until, phone_ist_window_open and
    // phone_next_window_open in full (0064-style bodies, cutoff 2026-09-13,
    // aligning repo SQL with the out-of-band production extension). Its two
    // PREDICATE bodies are still the effective ones (0092 changed only the
    // cutoff helper), so it stays ahead of 0064.
    { name: '0085', sql: MIGRATION_0085 },
    // 0083 adds abandon_phone_attempt_infra (same-IST-day relief for a
    // worker_not_ready infra defer) and narrows the per-IST-day index. Its two
    // voice-worker RPCs are NOT phone-domain and are intentionally excluded from
    // RPC_NAMES below. Newest-first per the scheme.
    { name: '0083', sql: MIGRATION_0083 },
    // 0082 adds the call_sessions.observability jsonb column (per-call phone
    // observability, additive/columns-only). Newest-first per the scheme.
    { name: '0082', sql: MIGRATION_0082 },
    // 0081 re-declares arm_phone_test_gate in full (owner-test path for a
    // `scheduled` due engagement), so it must be NEWEST-FIRST for the extractor
    // to read the effective body rather than 0065's.
    { name: '0081', sql: MIGRATION_0081 },
    { name: '0077', sql: MIGRATION_0077 },
    { name: '0075', sql: MIGRATION_0075 },
    // 0073 — confirm_candidate_voice_callback IN FULL, so it must precede 0068.
    { name: '0073', sql: MIGRATION_0073 },
    // 0072 adds finalize_phone_partial_sessions (server-side partial-finalize)
    // and the assessments.partial column. Newest-first so its declaration wins.
    { name: '0072', sql: MIGRATION_0072 },
    // 0071 re-declares commit_phone_question_boundary (authorship-guarded turn
    // insert) and reclaim_phone_attempt_leases (crashed-session terminalize) in
    // full, and adds commit_phone_item_turn + sweep_phone_stranded_recordings,
    // so it must be NEWEST-FIRST for the extractor to read the effective bodies.
    { name: '0071', sql: MIGRATION_0071 },
    // 0070 re-declares get_phone_assessment_state in full (is_gate-filtered
    // resume turns + the gate_recorded signal), so it must be NEWEST-FIRST for
    // the extractor to read the effective body rather than 0049's.
    { name: '0070', sql: MIGRATION_0070 },
    { name: '0068', sql: MIGRATION_0068 },
    { name: '0067', sql: MIGRATION_0067 },
    { name: '0066', sql: MIGRATION_0066 },
    { name: '0065', sql: MIGRATION_0065 },
    { name: '0064', sql: MIGRATION_0064 },
    { name: '0063', sql: MIGRATION_0063 },
    { name: '0061', sql: MIGRATION_0061 },
    { name: '0060', sql: MIGRATION_0060 },
    { name: '0057', sql: MIGRATION_0057 },
    // NOTE (residual, pre-existing): 0046–0050 are not registered here, so
    // declarations they carry (e.g. 0050's re-definition of
    // attach_phone_attempt_recording) are invisible to the extractor and the
    // 0043 originals win. 0051 is registered because its RPC exists NOWHERE
    // earlier — without this line the contract test could not see it at all.
    { name: '0052', sql: MIGRATION_0052 },
    { name: '0051', sql: MIGRATION_0051 },
    { name: '0045', sql: MIGRATION_0045 },
    { name: '0044', sql: MIGRATION_0044 },
    { name: '0043', sql: MIGRATION_0043 },
    { name: '0042', sql: MIGRATION_0042 },
  ]);

if (PHONE_MIGRATIONS.length === 0 || PHONE_MIGRATIONS.some((m) => m.sql.length === 0)) {
  // Fail at import rather than letting every extractor return nothing and
  // every assertion pass against an empty set.
  throw new Error('phone migration sources missing or empty');
}

/**
 * All phone migration text concatenated, for `toContain`-style checks where
 * "is this declared ANYWHERE in the phone schema" is the real question — a
 * grant, a reason literal — as opposed to "which declaration is effective",
 * which is what the newest-first extractors answer.
 */
export const PHONE_MIGRATIONS_TEXT: string = PHONE_MIGRATIONS.map((m) => m.sql).join('\n');

/**
 * RPCs that take no injected clock because they read and decide nothing that
 * depends on time. Enumerated rather than inferred, so adding a
 * time-dependent RPC without `p_now` fails instead of being quietly excused.
 */
export const CLOCK_FREE_RPCS: readonly string[] = Object.freeze([
  'list_phone_engagement_recordings',
  // 0044: a pure read. Nothing it decides depends on time.
  'get_phone_assessment_state',
  // 0045: a constant. It answers how long a phone `waiting` session may
  // legitimately live, which is a property of the ladder, not of the clock.
  'phone_stale_session_seconds',
  // 0094: a pure read of present state — is this candidate's number on the
  // do-not-call list, and why. Suppression has no expiry, so there is no
  // instant for the answer to depend on. Its two SIBLINGS are deliberately
  // NOT here: they write audit rows and so take `p_now` like every other
  // writer in this lane.
  'phone_suppression_state',
]);

/**
 * The newest migration text that contains `anchor`, with the migration name so
 * a failure says WHICH file the value came from.
 */
function newestContaining(anchor: string, what: string): { name: string; sql: string } {
  for (const migration of PHONE_MIGRATIONS) {
    if (migration.sql.includes(anchor)) return migration;
  }
  throw new Error(`no phone migration declares ${what}`);
}

/** 0013 owns the consent vocabulary the phone lane only MIRRORS. */
export const MIGRATION_0013 = readFileSync(
  fileURLToPath(
    new URL('../../../../supabase/migrations/0013_consent_classification.sql', import.meta.url),
  ),
  'utf8',
);

/** Members of the `screening_v2.consent_type` enum, read from 0013. */
export function consentTypeEnumMembers(): string[] {
  const anchor = 'create type screening_v2.consent_type as enum (';
  const start = MIGRATION_0013.indexOf(anchor);
  if (start === -1) throw new Error('0013 consent_type enum missing');
  const end = MIGRATION_0013.indexOf(');', start);
  if (end === -1) throw new Error('0013 consent_type enum unterminated');
  const members = [...MIGRATION_0013.slice(start + anchor.length, end)
    .matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  if (members.length === 0) throw new Error('0013 consent_type enum empty');
  return members;
}

/** Members of the `consent_records.status` CHECK, read from 0013. */
export function consentStatusMembers(): string[] {
  const anchor = "add column if not exists status text not null default 'granted'";
  const start = MIGRATION_0013.indexOf(anchor);
  if (start === -1) throw new Error('0013 consent status column missing');
  const open = MIGRATION_0013.indexOf('check (status in (', start);
  if (open === -1) throw new Error('0013 consent status CHECK missing');
  const close = MIGRATION_0013.indexOf(')', open + 18);
  const members = [...MIGRATION_0013.slice(open, close).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  if (members.length === 0) throw new Error('0013 consent status CHECK empty');
  return members;
}

/** The service-role RPCs, in the order the migrations declare them. */
export const RPC_NAMES = [
  'admit_phone_attempt',
  'heartbeat_phone_attempt',
  'reclaim_phone_attempt_leases',
  'apply_phone_event',
  'schedule_phone_appointment',
  'confirm_candidate_voice_callback',
  'cancel_phone_appointment',
  'set_phone_halt',
  'clear_phone_halt',
  'expire_phone_appointments',
  'phone_backlog',
  // 0043.
  'attach_phone_attempt_recording',
  'finalize_phone_attempt_recording',
  'list_phone_engagement_recordings',
  'clear_phone_attempt_recordings',
  // 0051 — the session-level egress stamp.
  'stamp_phone_session_egress',
  // 0107 — evidence-only pre-consent session binding.
  'bind_phone_attempt_recording_session',
  // 0044.
  'start_phone_assessment',
  'get_phone_assessment_state',
  'commit_phone_question_boundary',
  'commit_phone_question_boundary_with_coverage',
  // 0045 — the two obligations 0042 assigned to P5, plus the sweep claim.
  'heartbeat_phone_attempt_by_epoch',
  'sweep_phone_day_rolled',
  'sweep_phone_stranded_sessions',
  'claim_phone_sweep',
  // 0104's defer_phone_dial_for_questions is deliberately NOT listed, for the
  // same reason 0083's voice-worker pair is not: it is called from the ASHBY
  // ingestion path (`workflow-stores.ts`), not through `phone-screening/
  // stores.ts`, and this list is in bijection with that store layer — a name
  // here with no wrapper there fails the sanitized-error test. Its sibling
  // `ensure_ashby_phone_engagement`, which CREATES the engagement this one
  // defers, is absent for exactly the same reason. 0104 is still registered in
  // PHONE_MIGRATIONS above, so the corpus stays complete, and the SQL-side
  // posture sweep in policy_tests.sql names it explicitly.
  // 0057 — explicit cycle door. PII-bearing number verification is
  // intentionally outside the phone-domain RPC contract.
  'request_phone_rescreen',
  'arm_phone_test_gate',
  'admit_phone_test_attempt',
  'record_phone_probe',
  'consent_and_start_phone_assessment',
  // 0071 — per-item transcript persistence (X4) and the crashed-session
  // recording-finalization backstop sweep (X5).
  'commit_phone_item_turn',
  'sweep_phone_stranded_recordings',
  // 0072 — server-side partial-finalize on a non-terminal-ending call.
  'finalize_phone_partial_sessions',
  // 0083 — same-IST-day abandonment for a pre-originate infra defer. The
  // migration's other two RPCs (release_voice_worker_by_session,
  // list_terminal_session_leases) are the voice-worker orchestration domain,
  // NOT phone screening, so they are deliberately not listed here.
  'abandon_phone_attempt_infra',
  // 0094 — the do-not-call write path that `phone_suppressions` never had.
  // `phone_max_daily_dials()` is deliberately NOT listed: it is a constant
  // helper like `phone_max_concurrent()`, not a service-role RPC, and it
  // returns an integer rather than a status envelope.
  'suppress_candidate_phone',
  'release_candidate_phone_suppression',
  'phone_suppression_state',
  // 0095 — the same-day no-answer retry driver, mirror of
  // `sweep_phone_day_rolled`. `phone_same_day_retry_delay()` is deliberately
  // NOT listed, for the same reason `phone_max_daily_dials()` is not: it is a
  // constant helper, not a service-role RPC, and it returns an interval
  // rather than a status envelope.
  'sweep_phone_same_day_retry',
  // 0096 — the reaper for a live `waiting` session that never got an attempt.
  // `phone_answered_reclaim_grace()` is deliberately NOT listed, for the same
  // reason `phone_max_daily_dials()` and `phone_same_day_retry_delay()` are
  // not: it is a constant helper, not a service-role RPC, and it returns an
  // interval rather than a status envelope.
  'sweep_phone_orphan_sessions',
] as const;

/**
 * The body of one `create or replace function`, from its header to its own
 * terminator.
 *
 * Two hazards, both of which bit an earlier draft and both of which are why
 * this is not a bare `indexOf`:
 *
 *   * PREFIX COLLISION. `phone_ist_window_open` is a strict prefix of
 *     `phone_ist_window_open_at`, which 0042 declares FIRST, so anchoring on
 *     the name alone locked onto the wrong function and returned a blob
 *     spanning three helpers. The anchor therefore includes the open paren.
 *   * TERMINATOR. The one-line helpers close with an inline `$$;` on the same
 *     line as the body (`as $$ select time '09:00:00' $$;`) and have no
 *     `\n$$;` at all, so a newline-only terminator ran on into the NEXT
 *     function. Both forms are accepted, and the nearer one wins.
 *
 * A self-test in `phone-screening-rpc-contract.test.ts` asserts both hazards
 * stay closed, because an over-broad body makes every `toContain` assertion
 * built on it validate a different object than it names.
 */
export function functionBody(name: string): string {
  const anchor = `create or replace function screening_v2.${name}(`;
  const { name: from, sql } = newestContaining(anchor, `function ${name}`);
  const start = sql.indexOf(anchor);
  const multiLine = sql.indexOf('\n$$;', start);
  const inline = sql.indexOf('$$;', start + anchor.length);
  const candidates = [multiLine, inline].filter((i) => i !== -1);
  if (candidates.length === 0) throw new Error(`${from} function unterminated: ${name}`);
  const end = Math.min(...candidates);
  const body = sql.slice(start, end);
  // Fail closed on any remaining over-capture: a body must contain exactly one
  // function header, its own.
  const headers = [...body.matchAll(/create or replace function screening_v2\.\w+\(/g)];
  if (headers.length !== 1) {
    throw new Error(`${from} function body over-captured: ${name} (${headers.length} headers)`);
  }
  return body;
}

/** Parameter names of an RPC, in declaration order, read from its signature. */
export function functionParameters(name: string): string[] {
  const body = functionBody(name);
  const open = body.indexOf('(');
  const close = body.indexOf(')\nreturns');
  if (open === -1 || close === -1) throw new Error(`phone signature unreadable: ${name}`);
  const params = body.slice(open + 1, close);
  return [...params.matchAll(/(?:^|,)\s*(p_[a-z0-9_]+)\s/g)].map((m) => m[1]);
}

/**
 * Every `status` literal one RPC can return.
 *
 * Two forms are recognised, and only two, because only two exist: a direct
 * `'status', 'literal'`, and a `case ... then 'a' else 'b' end`. The case form
 * is read from its `then`/`else` results ONLY — its CONDITION also contains
 * quoted literals (`v_eng.state = 'scheduled'`), and counting those would add
 * a status the RPC cannot actually return.
 */
export function functionStatuses(name: string): Set<string> {
  const body = functionBody(name);
  const out = new Set<string>();
  const marker = /'status'\s*,\s*/g;
  let m: RegExpExecArray | null;
  while ((m = marker.exec(body)) !== null) {
    const p = m.index + m[0].length;
    if (body[p] === "'") {
      const q = body.indexOf("'", p + 1);
      if (q === -1) throw new Error(`phone unterminated status literal in ${name}`);
      out.add(body.slice(p + 1, q));
    } else if (body.startsWith('case', p)) {
      const e = body.indexOf(' end', p);
      if (e === -1) throw new Error(`phone unterminated status case in ${name}`);
      for (const lit of body.slice(p, e).matchAll(/(?:then|else)\s*'([a-z_]+)'/g)) out.add(lit[1]);
    } else {
      throw new Error(`phone unrecognised status form in ${name}`);
    }
  }
  // The coverage wrapper deliberately delegates the base boundary's refusal
  // vocabulary and adds only its own duplicate/invalid_coverage outcomes.
  if (name === 'commit_phone_question_boundary_with_coverage') {
    for (const status of functionStatuses('commit_phone_question_boundary')) out.add(status);
  }
  if (out.size === 0) throw new Error(`phone no statuses extracted for ${name}`);
  return out;
}

/**
 * The members of a closed `check (... in ('a','b',...))` constraint, read by
 * constraint name. Throws when the anchor or the list delimiters are missing.
 */
export function checkMembers(constraintName: string): string[] {
  // `add constraint <name>` is how a RE-DECLARATION reads; `constraint <name>`
  // is how an inline table-definition one does. The re-declaration form is
  // tried first within each migration, so 0043's widened list wins over the
  // inline 0042 one even though both live in files this walks.
  const addAnchor = `add constraint ${constraintName}`;
  const inlineAnchor = `constraint ${constraintName}`;
  let from = '';
  let sql = '';
  let start = -1;
  for (const migration of PHONE_MIGRATIONS) {
    const added = migration.sql.indexOf(addAnchor);
    const inline = migration.sql.indexOf(inlineAnchor);
    const hit = added !== -1 ? added : inline;
    if (hit !== -1) {
      from = migration.name;
      sql = migration.sql;
      start = hit;
      break;
    }
  }
  if (start === -1) throw new Error(`no phone migration declares constraint: ${constraintName}`);
  const open = sql.indexOf(' in (', start);
  if (open === -1) throw new Error(`${from} constraint has no IN list: ${constraintName}`);
  // The list may span lines and carry `--` comments between members (0043
  // does), so scan to the MATCHING close paren rather than the first one, and
  // strip comments before reading literals — a comment mentioning a value in
  // quotes would otherwise be read as a member.
  let depth = 1;
  let i = open + 5;
  for (; i < sql.length && depth > 0; i += 1) {
    if (sql[i] === '(') depth += 1;
    else if (sql[i] === ')') depth -= 1;
  }
  if (depth !== 0) throw new Error(`${from} constraint list unterminated: ${constraintName}`);
  const list = sql.slice(open + 5, i - 1).replace(/--[^\n]*/g, '');
  const members = [...list.matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1]);
  if (members.length === 0) throw new Error(`${from} constraint list empty: ${constraintName}`);
  return members;
}

/**
 * The single literal a one-line SQL helper returns, e.g. `select time
 * '09:00:00'`. The trailing `$$` is now outside the extracted body (it sits on
 * the terminator), so the pattern reads to the end of the value.
 */
export function helperLiteral(name: string): string {
  const body = functionBody(name);
  // `time '09:00:00'`, `date '2026-09-09'` and a bare integer all read the same way.
  const m = /as \$\$\s*select\s+(?:(?:time|date)\s+)?'?([^'\s]+)'?\s*(?:\$\$)?\s*$/.exec(body.trim());
  if (!m) throw new Error(`phone helper literal unreadable: ${name}`);
  return m[1];
}
