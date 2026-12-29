#!/usr/bin/env bash
# Read-only production function-drift check (M009 / 0114 C6).
#
# WHY. PR #145 edited migration 0057 AFTER production had applied it, adding
# an ensure_ashby_phone_engagement call to request_phone_rescreen. Supabase
# never re-runs an applied migration, so prod silently kept the old body for
# weeks while every local and CI database (which apply the edited repo text)
# looked correct. 0114 §7 redeclares the function; this script proves, against
# the LIVE database, that the body production actually runs contains the
# token it must contain. It runs after every production migration in
# .github/workflows/deploy-fly.yml and in the PR-C post-deploy runbook.
#
# 0118 (R1 PR-LK-liveness) re-declares two PHONE-SHARED RPCs, claim_voice_worker
# and reset_voice_worker, each as 0112 verbatim plus one `livekit_host = null`
# assignment. Neither pre-0118 body contains the identifier `livekit_host` (the
# column is added by 0118), so its presence in the live body proves production
# runs the 0118 definitions and not the 0112 ones.
#
# 0130 (M017, ADR-0018) re-declares admit_phone_attempt and
# ensure_ashby_phone_engagement as 0114 verbatim plus marked intake-gate
# hunks. No pre-0130 body contains the token `phone_parsing` (the intake type
# is added by 0130), so its presence proves production runs the 0130 bodies.
# 0130 also adds three RPCs that no earlier migration declares:
# apply_ashby_candidate_profile, claim_ashby_profile_due and
# release_ashby_number_after_identity_mismatch. A missing function fails the
# regprocedure cast (an unreadable answer, so the check fails closed), and
# each token is one its 0130 body must contain. 0130 §8 also re-declares
# verify_candidate_phone as 0099 plus one marked hunk that locks the
# engagements before the candidate; no earlier body contains its
# `for update of e`.
#
# 0170 re-declares phone_max_daily_dials() to return 1000 (0135: 500, 0132: 250,
# 0094: 50). No earlier body contains `select 1000`, so its presence proves production
# runs the raised fleet daily cap. A later cap migration REPLACES this line.
#
# 0134 (M027) re-declares enqueue_ashby_operation (0031 verbatim) and
# claim_ashby_operation (0059 verbatim), each with `recommendation_tag` added to
# the type allowlist. No earlier body contains that token. It also adds three
# RPCs no earlier migration declares: enqueue_ashby_recommendation_tag,
# ashby_candidate_tag_verdict and backfill_ashby_recommendation_tags; a missing
# function fails the regprocedure cast, so the check fails closed. The verdict's
# token `no_assessment` is its own answer, and the backfill's token
# `ashby_candidate_tag_verdict` is the call only its candidate-wide body makes.
#
# 0156 (R1 own status) re-declares the five R1 status RPCs and the 0125 zero-answer
# relabel. The R1 status bodies audit on the round with `new_r1_status`, a key no
# earlier body writes; r1_apply_status_effect is pinned on `status_written_at =
# v_written,` (the review fix: 0122 carried the old time over), the override
# monitor on its one-line `filter (where w.status_write` (0122 split it over two
# lines and joined the candidate), and the relabel on the R1 exclusion
# `rs.interview_round_id is not null`, which 0125's body does not contain.
#
# 0157 (shared candidate scorecard view) adds two functions no earlier migration
# declares; a missing one fails the regprocedure cast, so the check fails closed.
# The resolver is pinned on the staff flag of its final body (`has_role`), the count on
# the audit target type it counts (`shared_scorecard`).
#
# 0182 (M045 S7, the sign-in check) adds staff_access_check, which no earlier migration declares;
# a missing function fails the regprocedure cast, so the check fails closed. It is pinned on
# `v_member_active`, the membership comparison only its body makes.
#
# 0199 (three dials per screening cycle) adds phone_max_dials_per_cycle(), pinned on
# `select 3` (an off-switch migration REPLACES this line with `select null`), and
# its two readers, which no earlier migration declares (a missing one fails the
# regprocedure cast). It re-declares admit_phone_attempt as the 0130 body plus the
# dial-limit block, so admit gets a second line on `dial_limit_reached`, a token
# no earlier body contains; the 0130 line on `phone_parsing` stays.
#
# 0208 (cold / warm call routing) re-declares admit_phone_attempt (0199), ensure_ashby_phone_engagement
# (0130) and phone_due_row_dialable (0186), each verbatim plus marked hunks that call the routing
# functions: admit on `phone_route_admit`, ensure on `phone_route_sync_agent`, the due read on
# `phone_route_verdict`, tokens no earlier body contains (the 0130 and 0199 lines stay). The verdict
# and the cold-lane read are new (a missing one fails the regprocedure cast). 0209 re-declares
# impact_application_compute and impact_facts_sources with `call_lane`, which no earlier body reads.
#
# 0212 (one person on a new job) re-declares ashby_candidate_tag_verdict (0168 plus marked hunks) with
# `superseded_by_new_application`, a token no earlier body contains (the 0134 line on `no_assessment`
# stays), and ensure_ashby_phone_engagement (0208 plus two marked hunks) with `ashby_links_same_job`,
# which no earlier ensure body calls (the 0130 and 0208 lines stay). Its enqueue, its tag backfill list
# and its hold-release list are new (a missing one fails the regprocedure cast): the enqueue on its key
# suffix `:new_application`, the tag list on the verdict call, the hold list on its same-job guard.
#
# 0213 (Christy in the Ashby partner API) adds partner_stop_phone, the one partner function that
# writes phone rows; it is new (a missing one fails the regprocedure cast), pinned on `cancelled_in_ashby`.
#
# 0214 (Call now (Christy)) re-declares partner_cancel_phone_assessment (0213 plus a marked hunk: a
# Call now cancel only withdraws its request) with `partner_call_now_clear`, a token 0213's body does
# not contain; it leaves partner_stop_phone as 0213 declared it (the 0213 line above stays), and
# adds list_phone_call_now_due, the urgent read the due loop makes; it is new (a missing one fails the
# regprocedure cast), pinned on `phone_due_sibling_blocked`.
# 0215 (Christy reads 1,500 characters of the job description) re-declares get_phone_assessment_state
# (0070 plus one marked line), pinned on `left(v_role.jd, 1500)`, which no earlier body contains.
#
# 0216 (WhatsApp before the call) re-declares phone_route_admit and phone_due_row_dialable (0208) and
# phone_due_sibling_blocked (0186), each verbatim plus marked hunks: admit and the due read on
# `phone_whatsapp_gate`, the sibling rule on `whatsapp_dialable_ungated`, tokens no earlier body
# contains (the 0208 line on `phone_route_verdict` stays). The gate is new (a missing one fails the
# regprocedure cast), pinned on `wa_not_asked`, the cold rule's refusal. 0217 re-declares
# partner_phone_facts (0213 plus marked hunks) on `whatsapp_phone_facts`.
#
# 0230 (M053, Christy "Call me now" on WhatsApp) re-declares phone_whatsapp_gate, whatsapp_plan and
# whatsapp_wait_until (0216) and whatsapp_apply_action and whatsapp_record_inbound (0222), each verbatim
# plus marked hunks, pinned on 0230-only tokens: the gate on `whatsapp_tap_gate`, the dispatch on
# `whatsapp_tap_takes`, the inbound map on `whatsapp_tap_on`, the planner and the wait on
# `whatsapp_tap_auto_at`. The earlier lines for those signatures stay as they are (appended only, so
# the list order the R1 release-gate test pins is kept). Its new urgent read, press, apply and chat
# offer are new (a missing one fails the regprocedure cast), pinned on `phone_due_sibling_blocked`,
# `whatsapp_tap_honoured`, `whatsapp_tap_press` and `whatsapp_chat_settle`.
#
# 0231 (M054, TAs reply to WhatsApp chats from HIKU) re-declares two chat claims and the panel's thread
# read: the claims are pinned on `staff_quiet_until` (the quiet after a TA's reply), the read on
# `whatsapp_staff_first_name` (the sender's first name on a staff row). Its send, check, hand back and
# switch are new (a missing one fails the regprocedure cast), pinned on `rate_limited_thread`,
# `bot_replying`, `staff_handback` and `staff_reply_on`. Its fix round re-declares the two apply
# actions too (no fixed fallback while quiet), both pinned on `staff_quiet_until`. Appended at the end only.
#
# 0235 (WhatsApp simulation fixes, 2026-12-22) re-declares Christy's chat claim (the chat limit line and the
# first message's variant in the history), pinned on `wm.variant`, and the apply action (quiet after the
# limit line), pinned on `chat_limited_day = v_today`. Appended at the end only.
#
# 0238 (M057, Bot knowledge) re-declares no earlier function. Its new functions fail the regprocedure cast
# when missing; three are pinned on a token of the rule they carry: the Christy read on
# `whatsapp_knowledge_settings` (it reads the area switch first), make live on `forbidden_scope` (an
# interviewer never makes a Pay or all-jobs item live) and the settings write on `ta_access_off` (the
# audited TA-access switch). Appended at the end only.
#
# 0240 (M056, interviewers read company-wide) re-declares the automatic bucket's rule reader (0228) with one
# line changed: the list query carries no owner for any role, pinned on that line's `null::uuid`. Its other
# change is a row rule (the call_sessions read policy), which this script does not read. Appended at the end only.
#
# 0244 (M058, the review priority of a TA-pending candidate) re-declares three list helpers: the row builder
# (the `ta_priority` field) and the TA parse (the `ta_priority` query key), both pinned on `ta_priority`, and
# the WHERE builder, pinned on `candidate_ta_priority_band`, the read-time helper only its body calls. The
# store is new (a missing one fails the regprocedure cast), pinned on `left_pending_at`. Appended at the end only.
#
# 0245 (M060, the accent listening result of a TA-pending candidate) re-declares no earlier function. Its five new
# functions fail the regprocedure cast when missing; each is pinned on a token of the rule it carries: the gates on
# `recording_revoked_at` (a revoked recording is never sent), the inputs on `pending_attempts` (the due rule), the
# claim on `claim_key` (the compare-and-set names its recordings), the store on `pending_error` (a failure on newer
# recordings keeps an ok result) and the assistant's read on `candidate_accent_recordings` (a result is returned only
# while the gates still give recordings). Appended at the end only.
#
# 0246 (M063, candidates book Christy's call time on WhatsApp) re-declares three functions: the booking writer
# (0114 + the new source), pinned on `candidate_whatsapp`; the apply action (0235 + the STOP / Not interested
# cancels), pinned on `whatsapp_book_drop_line`; the inbound map (0230 + the booking map), pinned on
# `whatsapp_book_apply`. No earlier body contains any of the three. Two new functions fail the regprocedure cast
# when missing: the booked-call due read, pinned on `phone_due_sibling_blocked` (the due read's own sibling
# rule), and the take, pinned on `schedule_phone_appointment` (the one writer of a booking). Appended at the end only.
# Its dial-time round re-declares two more WhatsApp functions: the WhatsApp gate (0230 + the booking rules at dial
# time), pinned on `whatsapp_book_gate`, and the chat settle (0216 + a chat No holds the booking; a stale turn stores
# no confirmation), pinned on `book_tap_at`. Its third round re-declares the warm planner (0230 + a cycle the booking
# rules hold is never in flight, stale or noticed), pinned on `whatsapp_book_gate`. No earlier body contains its
# token. Appended at the end only.
#
# 0250 to 0253 (M064, caller-number pool, re-dial spread, rejection rule, call-back line). 0250's dial stamp is
# new (a missing one fails the regprocedure cast), pinned on `requested_by` (it records who asked for the dial).
# 0251 re-declares the due read (0186 + the retry-slot qualifier), pinned on `phone_retry_slot_holds`. 0252
# re-declares the event apply (0195 + three marked rejection hunks), pinned on `phone_max_rejections_per_cycle`.
# No earlier body contains either token. 0253's call-back digits and press are new, pinned on
# `suppress_candidate_phone` (press 9 stops calls) and `PCB01` (the press's own refusal code). Appended at the end only.
#
# 0254 (the opt-out said before consent) re-declares the event apply (0252 + four marked hunks: a dialing
# opt-out on an answered attempt is applied without a consented-live session, and a lost opt-out still writes
# the do-not-call row), pinned on `v_optout_pre_consent`. No earlier body contains it. The 0252 line stays: 0254
# still carries the rejection rule. Appended at the end only.
# Sources (0259, M067) adds new functions only (a missing one answers `missing`): the reading result (pinned on
# `stale_attempt`), Make live (`waiting_guard`), the daily check's claim (`skip locked`), the page read
# (`max_live_chars`) and the two bot reads (`in_use`, both switches). Appended at the end only.
#
# 0255 re-declares the put-back (0083 + one marked hunk: the booked slot goes back too), pinned on
# `phone_slot_not_put_back` (its warning). The 0083 body does not contain it. Appended at the end only.
# 0256 (M065, a candidate calls in) re-declares eight functions, each its newest body plus blocks marked
# `M065 inbound`, all pinned on that marker: no earlier body contains it, and a later re-declaration that starts
# from an older body loses it. Its new functions fail the regprocedure cast when missing; each is pinned on a word
# of its own body, the rule constants on their value. A migration that changes such a value, or gives one of the
# two server hooks a body, changes its line here. Appended at the end only.
# 0257 (M065, requests on an inbound screening) re-declares ten more the same way, on the same marker, and adds
# three functions, each pinned on a word of its own body. It also re-declares 0256's phone_inbound_marker_hold
# and phone_inbound_clear_marker, whose lines now carry that marker. Appended at the end only.
# 0260 (M066 release A, a natural WhatsApp chat). It re-declares the inbound record (0246 + marked hunks), pinned
# on `whatsapp_natural_route`; no earlier body contains it. The open question of a number, both claims and the settle
# are new (a missing one fails the regprocedure cast), pinned on the number they read by, on the claim each one wraps
# and on the answer that stops a second reply. It also re-declares the booking rules at dial time (0246 + one marked
# hunk), pinned on `whatsapp_natural_hold`; no earlier body contains it. Appended at the end only.
# 0261 (M066, everyday times). It re-declares functions of 0260 and both chat claims (0231, 0235) with marked hunks,
# each pinned on a word its earlier bodies do not have; the new functions a missing one of which would let a call go
# out too early, or a switch fail, are pinned too. N81: the read behind "not interested" and the booking rules at dial
# time, which ask it. N103: the answer to a bare "ok" during a long hold, the question about an exact time (which holds)
# and the gate (a call the team books during a hold is placed). Appended at the end only.
# 0265 (M065, a caller's own time) re-declares the booking writer (0257 + marked blocks). Its line stands after the
# lines of 0257 and is pinned on `M065 inbound own time`; no earlier body contains it. 0266 does the same for the
# time confirmed on the call itself (0257 + marked blocks), on the line after it.
#
# 0264 (M067, Sources check 2). The lock of a judged section (0259 + marked lines) and the new function that tells
# an answer to the question of today, both pinned on the mark `judge_2`; no earlier body contains it. And N132: the
# answer to an older time button (0246 + marked blocks) with the new function it asks. Appended at the end only.
#
# 0267 (M066, "Call me now" only while a call can go out). The read behind the offer, the follow-ups after a tap and the
# offer itself (0230 + a changed line each), each pinned on a word its earlier body does not have. Appended at the end only.
#
# 0268 (a call the candidate asks for on WhatsApp). New: the wait for our reply and the count of the team's rounds. Declared
# again (the newest body + marked places): the queue of a reply, the rules at dial time, the press, the stamp of a dial and the
# two ways the team starts a round,
# each pinned on a word its earlier body does not have. Appended at the end only.
#
# 0269 (no call straight back after a hang-up). It re-declares functions of 0086 to 0268, each with marked blocks and pinned
# on the number in its marks; no earlier body contains it. Its helpers are new, pinned on a word of their own body.
# Appended at the end only.
#
# 0270 (a message after a missed booked call and after a call that got cut off). Three new functions, each pinned on a word of its
# own body, and three declared again, pinned on the number in their marks. Appended at the end only.
# 0271 (two applications, withdrawals, "cancel the call"). Six new functions, pinned on a word of their own body, and five
# declared again (the newest body + marked blocks), each pinned on its mark. Appended at the end only.
#
# It issues ONE SELECT for the whole list (pg_get_functiondef of to_regprocedure), so a function the
# database does not have is a row that says so and does not hide the others: that is what "fails the
# regprocedure cast" means in the notes above. No PII is queried or printed.
#
# Target:
#   SUPABASE_DB_URL set  -> `supabase db query --db-url "$SUPABASE_DB_URL"` (CI)
#   otherwise            -> `supabase db query --linked` (an operator shell that
#                           has run `supabase link`; run from app/ or set
#                           SUPABASE_WORKDIR)
# Exit 0 when every check finds its token (position > 0); exit 1 on any
# position 0 or missing function (drift), on any unreadable answer, and on
# more or fewer rows than there are checks (fail closed).
set -euo pipefail

CLI_VERSION="${SUPABASE_CLI_VERSION_DRIFT:-2.118.0}"
# The deploy job hands over the checked file of scripts/fetch-supabase-cli.sh; an operator shell uses npx.
if [ -n "${SUPABASE_CLI_BIN:-}" ]; then
  cli=("$SUPABASE_CLI_BIN")
else
  cli=(npx --yes "supabase@${CLI_VERSION}")
fi

# One line per check: <regprocedure>|<token the live body must contain>.
CHECKS=(
  "screening_v2.request_phone_rescreen(uuid,text,text,text,uuid,timestamptz)|ensure_ashby_phone_engagement"
  "screening_v2.claim_voice_worker(text,text,uuid,bigint,timestamptz)|livekit_host"
  "screening_v2.reset_voice_worker(text,text,timestamptz)|livekit_host"
  "screening_v2.admit_phone_attempt(uuid,text,text,integer,timestamptz)|phone_parsing"
  "screening_v2.ensure_ashby_phone_engagement(uuid,timestamptz)|phone_parsing"
  "screening_v2.apply_ashby_candidate_profile(uuid,text,text,text,text,text,text,timestamptz)|ensure_ashby_phone_engagement"
  "screening_v2.claim_ashby_profile_due(integer,integer,integer,integer,timestamptz)|profile_attempts"
  "screening_v2.release_ashby_number_after_identity_mismatch(uuid,timestamptz)|identity_unconfirmed"
  "screening_v2.verify_candidate_phone(uuid,text,uuid,timestamptz)|for update of e"
  "screening_v2.phone_max_daily_dials()|select 1000"
  "screening_v2.enqueue_ashby_operation(uuid,text,text,uuid,text,uuid)|recommendation_tag"
  "screening_v2.claim_ashby_operation(text,text,integer,timestamptz)|recommendation_tag"
  "screening_v2.enqueue_ashby_recommendation_tag(uuid,uuid,uuid,timestamptz)|enqueue_ashby_operation"
  "screening_v2.ashby_candidate_tag_verdict(uuid,text)|no_assessment"
  "screening_v2.backfill_ashby_recommendation_tags(boolean,timestamptz)|ashby_candidate_tag_verdict"
  "screening_v2.r1_attach_assessment(uuid,uuid,uuid,text,numeric,boolean,jsonb,timestamptz)|new_r1_status"
  "screening_v2.r1_apply_status_effect(uuid,uuid,text,jsonb,timestamptz)|status_written_at = v_written,"
  "screening_v2.r1_check_override_rate(timestamptz,integer,numeric)|filter (where w.status_write"
  "screening_v2.r1_apply_due_pending_rejects(timestamptz,integer)|new_r1_status"
  "screening_v2.r1_cancel_pending_reject(uuid,uuid,timestamptz)|new_r1_status"
  "screening_v2.relabel_zero_answer_phone_engagement(uuid,uuid,timestamptz)|rs.interview_round_id is not null"
  "screening_v2.resolve_shared_viewer_access(uuid,uuid)|has_role"
  "screening_v2.shared_view_distinct_candidates(uuid,timestamptz)|shared_scorecard"
  "screening_v2.staff_access_check(uuid,uuid,text)|v_member_active"
  "screening_v2.phone_max_pre_consent_hangups()|select 3"
  "screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)|pre_consent_hangup_limit"
  "screening_v2.phone_max_dials_per_cycle()|select 3"
  "screening_v2.phone_engagement_reached_dials(uuid)|a.abandon_reason is distinct from"
  "screening_v2.phone_engagement_callback_owed(uuid)|a.admitted_at >= ap.starts_at"
  "screening_v2.admit_phone_attempt(uuid,text,text,integer,timestamptz)|dial_limit_reached"
  "screening_v2.admit_phone_attempt(uuid,text,text,integer,timestamptz)|phone_route_admit"
  "screening_v2.ensure_ashby_phone_engagement(uuid,timestamptz)|phone_route_sync_agent"
  "screening_v2.phone_due_row_dialable(uuid,timestamptz)|phone_route_verdict"
  "screening_v2.phone_route_verdict(uuid,text,timestamptz)|lane_no_agent"
  "screening_v2.ashby_cold_lanes(timestamptz)|new_lead_ids"
  "screening_v2.impact_application_compute(uuid[])|call_lane"
  "screening_v2.impact_facts_sources()|call_lane"
  "screening_v2.ashby_candidate_tag_verdict(uuid,text)|superseded_by_new_application"
  "screening_v2.enqueue_ashby_new_application_tag(uuid,uuid,boolean,boolean,timestamptz)|:new_application"
  "screening_v2.ashby_new_application_tag_backfill_rows(boolean,integer)|ashby_candidate_tag_verdict"
  "screening_v2.ensure_ashby_phone_engagement(uuid,timestamptz)|ashby_links_same_job"
  "screening_v2.ashby_cross_job_hold_release_rows(integer)|phone_hold_same_job_blocker"
  "screening_v2.partner_stop_phone(uuid,uuid,timestamptz)|cancelled_in_ashby"
  "screening_v2.partner_cancel_phone_assessment(uuid,uuid,timestamptz)|partner_call_now_clear"
  "screening_v2.list_phone_call_now_due(timestamptz,integer,integer,boolean)|phone_due_sibling_blocked"
  "screening_v2.get_phone_assessment_state(uuid)|left(v_role.jd, 1500)"
  "screening_v2.phone_route_admit(uuid,text,timestamptz)|phone_whatsapp_gate"
  "screening_v2.phone_due_row_dialable(uuid,timestamptz)|phone_whatsapp_gate"
  "screening_v2.phone_due_sibling_blocked(uuid,timestamptz,integer,boolean)|whatsapp_dialable_ungated"
  "screening_v2.phone_whatsapp_gate(uuid,text,timestamptz)|wa_not_asked"
  "screening_v2.partner_phone_facts(uuid,timestamptz)|whatsapp_phone_facts"
  "screening_v2.whatsapp_apply_action(uuid,text,text,timestamptz,boolean,boolean,timestamptz)|whatsapp_lexy_apply_action"
  "screening_v2.whatsapp_record_inbound(jsonb,boolean,timestamptz)|whatsapp_route_open_thread"
  "screening_v2.whatsapp_claim(timestamptz,integer)|whatsapp_lexy_send_check"
  "screening_v2.whatsapp_settle(uuid,text,text,text,text,timestamptz)|whatsapp_lexy_settle_first"
  "screening_v2.phone_whatsapp_gate(uuid,text,timestamptz)|whatsapp_tap_gate"
  "screening_v2.whatsapp_apply_action(uuid,text,text,timestamptz,boolean,boolean,timestamptz)|whatsapp_tap_takes"
  "screening_v2.whatsapp_record_inbound(jsonb,boolean,timestamptz)|whatsapp_tap_on"
  "screening_v2.whatsapp_plan(timestamptz,integer,integer,integer,boolean,text[])|whatsapp_tap_auto_at"
  "screening_v2.whatsapp_wait_until(uuid,timestamptz)|whatsapp_tap_auto_at"
  "screening_v2.list_phone_wa_tap_due(timestamptz,integer,integer,boolean)|phone_due_sibling_blocked"
  "screening_v2.whatsapp_tap_press(uuid,timestamptz)|whatsapp_tap_honoured"
  "screening_v2.whatsapp_tap_apply(uuid,text,text,timestamptz,boolean,boolean,timestamptz)|whatsapp_tap_press"
  "screening_v2.whatsapp_chat_settle_tap(uuid,timestamptz,text,text,text,timestamptz)|whatsapp_chat_settle"
  "screening_v2.whatsapp_chat_claim(timestamptz,integer,integer)|staff_quiet_until"
  "screening_v2.whatsapp_lexy_chat_claim(timestamptz,integer,integer)|staff_quiet_until"
  "screening_v2.whatsapp_thread_messages(uuid)|whatsapp_staff_first_name"
  "screening_v2.whatsapp_staff_reply(uuid,uuid,uuid,text,text,uuid,timestamptz,timestamptz)|rate_limited_thread"
  "screening_v2.whatsapp_staff_reply_check(uuid,uuid,timestamptz)|bot_replying"
  "screening_v2.whatsapp_staff_handback(uuid,uuid,uuid,timestamptz)|staff_handback"
  "screening_v2.set_whatsapp_staff_reply_switch(boolean,integer,uuid,timestamptz)|staff_reply_on"
  "screening_v2.whatsapp_apply_action(uuid,text,text,timestamptz,boolean,boolean,timestamptz)|staff_quiet_until"
  "screening_v2.whatsapp_lexy_apply_action(uuid,text,text,timestamptz,boolean,boolean,timestamptz)|staff_quiet_until"
  "screening_v2.whatsapp_chat_claim(timestamptz,integer,integer)|wm.variant"
  "screening_v2.whatsapp_apply_action(uuid,text,text,timestamptz,boolean,boolean,timestamptz)|chat_limited_day = v_today"
  "screening_v2.whatsapp_knowledge_for_thread(uuid)|whatsapp_knowledge_settings"
  "screening_v2.whatsapp_knowledge_make_live(uuid,integer,uuid,text,timestamptz)|forbidden_scope"
  "screening_v2.whatsapp_knowledge_settings_write(boolean,boolean,text,boolean,integer,uuid,text,timestamptz)|ta_access_off"
  "screening_v2.candidate_bucket_rule_eval(uuid,jsonb,date)|null::uuid"
  "screening_v2.candidate_list_row_sql()|ta_priority"
  "screening_v2.candidate_list_ta(jsonb)|ta_priority"
  "screening_v2.candidate_list_where_sql(text,text[],integer,boolean)|candidate_ta_priority_band"
  "screening_v2.candidate_ta_priority_store(text,jsonb,jsonb,jsonb)|left_pending_at"
  "screening_v2.candidate_accent_recordings(uuid)|recording_revoked_at"
  "screening_v2.candidate_accent_audio_inputs(text,integer,text[])|pending_attempts"
  "screening_v2.candidate_accent_claim(uuid,text,text,integer)|claim_key"
  "screening_v2.candidate_accent_store(uuid,text,text,text,numeric,numeric,integer,text)|pending_error"
  "screening_v2.candidate_accent_scores_read(uuid[],text)|candidate_accent_recordings"
  "screening_v2.schedule_phone_appointment(uuid,timestamptz,timestamptz,text,uuid,integer,timestamptz)|candidate_whatsapp"
  "screening_v2.whatsapp_apply_action(uuid,text,text,timestamptz,boolean,boolean,timestamptz)|whatsapp_book_drop_line"
  "screening_v2.whatsapp_record_inbound(jsonb,boolean,timestamptz)|whatsapp_book_apply"
  "screening_v2.list_phone_wa_book_due(timestamptz,integer,integer,boolean)|phone_due_sibling_blocked"
  "screening_v2.whatsapp_book_take(uuid,timestamptz,timestamptz,boolean,timestamptz)|schedule_phone_appointment"
  "screening_v2.phone_whatsapp_gate(uuid,text,timestamptz)|whatsapp_book_gate"
  "screening_v2.whatsapp_chat_settle(uuid,timestamptz,text,text,text,timestamptz)|book_tap_at"
  "screening_v2.whatsapp_plan(timestamptz,integer,integer,integer,boolean,text[])|whatsapp_book_gate"
  "screening_v2.stamp_phone_attempt_dial(uuid,uuid,uuid,timestamptz)|requested_by"
  "screening_v2.list_phone_due(timestamptz,integer,integer,uuid,boolean)|phone_retry_slot_holds"
  "screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)|phone_max_rejections_per_cycle"
  "screening_v2.phone_callback_digits(text,text,text,timestamptz)|suppress_candidate_phone"
  "screening_v2.phone_callback_press(uuid,timestamptz)|PCB01"
  "screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)|v_optout_pre_consent"
  "screening_v2.abandon_phone_attempt_infra(uuid,integer,timestamptz)|phone_slot_not_put_back"
  "screening_v2.admit_phone_attempt(uuid,text,text,integer,timestamptz)|M065 inbound"
  "screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)|M065 inbound"
  "screening_v2.ensure_ashby_phone_engagement(uuid,timestamptz)|M065 inbound"
  "screening_v2.phone_due_row_dialable(uuid,timestamptz)|M065 inbound"
  "screening_v2.phone_due_sibling_blocked(uuid,timestamptz,integer,boolean)|M065 inbound"
  "screening_v2.phone_engagement_reached_dials(uuid)|M065 inbound"
  "screening_v2.reclaim_phone_attempt_leases(integer,timestamptz)|M065 inbound"
  "screening_v2.release_ashby_number_after_identity_mismatch(uuid,timestamptz)|M065 inbound"
  "screening_v2.phone_inbound_max_live()|select 1"
  "screening_v2.phone_inbound_postcall_hold()|0 seconds"
  "screening_v2.phone_inbound_unbridged_guard()|120 seconds"
  "screening_v2.phone_inbound_refusal_is_opt_out()|select true"
  "screening_v2.phone_inbound_reopen_closed()|select true"
  "screening_v2.phone_inbound_mismatch_releases_number()|select false"
  "screening_v2.phone_inbound_preconsent_next_at(text,timestamptz,timestamptz)|phone_next_window_open"
  "screening_v2.phone_inbound_server_take(text,timestamptz)|phone_inbound_claim_ttl"
  "screening_v2.phone_inbound_server_release(text)|RETURNS void"
  "screening_v2.phone_inbound_pick_engagement(text,timestamptz)|closed_out"
  "screening_v2.phone_inbound_capacity_full(timestamptz)|phone_inbound_max_live"
  "screening_v2.phone_inbound_hour_full(text,timestamptz)|least(c.calls, 6)"
  "screening_v2.phone_inbound_marker_hold(uuid,boolean)|M065 inbound"
  "screening_v2.phone_inbound_clear_marker(uuid,timestamptz,boolean)|M065 inbound"
  "screening_v2.end_phone_inbound_attempt_unbridged(uuid,text,timestamptz)|worker_no_join"
  "screening_v2.end_phone_inbound_attempt_for_call(text,text,timestamptz)|end_phone_inbound_attempt_unbridged"
  "screening_v2.open_phone_inbound_cycle(uuid,timestamptz)|application_not_live"
  "screening_v2.phone_inbound_admit(uuid,text,boolean,timestamptz)|consent_subset_missing"
  "screening_v2.phone_inbound_answer(text,text,text,timestamptz,text,boolean,text,text[],boolean,boolean)|phone_callback_answer"
  "screening_v2.phone_inbound_set_session(text,uuid)|inbound_attempt_id"
  "screening_v2.phone_inbound_mark_barrier(text,timestamptz)|not_live"
  "screening_v2.phone_session_inbound_context(uuid)|inbound_dialled_before"
  "screening_v2.phone_inbound_orphan_read(uuid[])|unnest"
  "screening_v2.phone_callback_hangup(text,integer,timestamptz)|M065 inbound"
  "screening_v2.phone_callback_digits(text,text,text,timestamptz)|M065 inbound"
  "screening_v2.phone_callback_report(date,date)|M065 inbound"
  "screening_v2.phone_callback_press(uuid,timestamptz)|M065 inbound"
  "screening_v2.whatsapp_tap_press(uuid,timestamptz)|M065 inbound"
  "screening_v2.partner_press_call_now(uuid,uuid,timestamptz)|M065 inbound"
  "screening_v2.schedule_phone_appointment(uuid,timestamptz,timestamptz,text,uuid,integer,timestamptz)|M065 inbound"
  "screening_v2.request_phone_rescreen(uuid,text,text,text,uuid,timestamptz)|M065 inbound"
  "screening_v2.whatsapp_plan(timestamptz,integer,integer,integer,boolean,text[])|M065 inbound"
  "screening_v2.confirm_candidate_voice_callback(uuid,timestamptz,timestamptz)|M065 inbound"
  "screening_v2.schedule_phone_appointment(uuid,timestamptz,timestamptz,text,uuid,integer,timestamptz)|M065 inbound own time"
  "screening_v2.confirm_candidate_voice_callback(uuid,timestamptz,timestamptz)|M065 inbound own time"
  "screening_v2.phone_inbound_mark_bridged(text,timestamptz)|not_answered"
  "screening_v2.phone_inbound_bot_lost(text,timestamptz)|greeted_at = p_now"
  "screening_v2.phone_inbound_guard_hold(uuid)|phone_inbound_unbridged_guard"
  "screening_v2.whatsapp_source_read_done(uuid,integer,text,text,jsonb,boolean,timestamptz)|stale_attempt"
  "screening_v2.whatsapp_source_make_live(uuid,uuid,integer,uuid,text,timestamptz)|waiting_guard"
  "screening_v2.whatsapp_source_check_claim(timestamptz,integer)|skip locked"
  "screening_v2.whatsapp_source_pages(text,uuid,boolean,boolean)|max_live_chars"
  "screening_v2.whatsapp_source_for_thread(uuid)|in_use"
  "screening_v2.whatsapp_source_for_invite(uuid)|in_use"
  "screening_v2.whatsapp_record_inbound(jsonb,boolean,timestamptz)|whatsapp_natural_route"
  "screening_v2.whatsapp_natural_open_ask(uuid,timestamptz,text,timestamptz)|recipient_sha256"
  "screening_v2.whatsapp_natural_claim(timestamptz,integer,integer)|whatsapp_chat_claim"
  "screening_v2.whatsapp_natural_lexy_claim(timestamptz,integer,integer)|whatsapp_lexy_chat_claim"
  "screening_v2.whatsapp_natural_settle(uuid,timestamptz,text,jsonb,timestamptz)|superseded"
  "screening_v2.whatsapp_book_gate(uuid,text,timestamptz)|whatsapp_natural_hold"
  "screening_v2.whatsapp_natural_pick(text,uuid,text,jsonb,text,timestamptz,boolean,boolean,timestamptz)|whatsapp_natural_time_of"
  "screening_v2.whatsapp_natural_route(uuid,jsonb,text,text,text,timestamptz,boolean,boolean,timestamptz)|whatsapp_natural_time_route"
  "screening_v2.whatsapp_natural_claim(timestamptz,integer,integer)|times_hold_until"
  "screening_v2.whatsapp_natural_lexy_claim(timestamptz,integer,integer)|whatsapp_natural_hinglish_on"
  "screening_v2.whatsapp_natural_settle(uuid,timestamptz,text,jsonb,timestamptz)|whatsapp_natural_when_time"
  "screening_v2.whatsapp_natural_hold_until(uuid,timestamptz,boolean,timestamptz)|times_hold_until"
  "screening_v2.set_whatsapp_natural_part(text,boolean,integer,uuid,timestamptz)|natural_times_on"
  "screening_v2.set_whatsapp_natural_hinglish_switch(boolean,integer,uuid,timestamptz)|natural_hinglish_on"
  "screening_v2.whatsapp_natural_settle_led(uuid,timestamptz,text,jsonb,text,timestamptz)|whatsapp_natural_settle("
  "screening_v2.whatsapp_chat_claim(timestamptz,integer,integer)|wm.led"
  "screening_v2.whatsapp_lexy_chat_claim(timestamptz,integer,integer)|wm.led"
  "screening_v2.whatsapp_said_no(uuid)|answer_at"
  "screening_v2.whatsapp_book_gate(uuid,text,timestamptz)|whatsapp_said_no"
  "screening_v2.whatsapp_natural_ack_code(uuid,boolean,timestamptz)|nat_when"
  "screening_v2.whatsapp_book_ask(uuid,timestamptz,boolean,timestamptz)|whatsapp_natural_hold_until"
  "screening_v2.phone_whatsapp_gate(uuid,text,timestamptz)|times_hold_until"
  "screening_v2.whatsapp_source_judge_lock(boolean,text,text[])|judge_2"
  "screening_v2.whatsapp_source_judge_now(text[])|judge_2"
  "screening_v2.whatsapp_lifted_no_code(uuid,boolean,timestamptz)|tap_soon"
  "screening_v2.whatsapp_book_answer(uuid,text,timestamptz,text,boolean,timestamptz)|whatsapp_lifted_no_code"
  "screening_v2.whatsapp_tap_offerable(uuid,timestamptz)|whatsapp_warm_hold"
  "screening_v2.whatsapp_tap_followups(timestamptz,integer)|whatsapp_tap_open"
  "screening_v2.whatsapp_chat_settle_tap(uuid,timestamptz,text,text,text,timestamptz)|whatsapp_tap_open"
  "screening_v2.whatsapp_ask_reply(uuid,text,timestamptz)|whatsapp_own_round"
  "screening_v2.phone_outbound_cycles(uuid)|converted_inbound_only"
  "screening_v2.whatsapp_queue_reply(uuid,text,timestamptz,uuid)|whatsapp_reply_tells"
  "screening_v2.phone_whatsapp_gate(uuid,text,timestamptz)|whatsapp_ask_reply"
  "screening_v2.whatsapp_tap_press(uuid,timestamptz)|whatsapp_day_left"
  "screening_v2.stamp_phone_attempt_dial(uuid,uuid,uuid,timestamptz)|whatsapp_own_round"
  "screening_v2.partner_press_call_now(uuid,uuid,timestamptz)|converted_inbound_only"
  "screening_v2.request_phone_rescreen(uuid,text,text,text,uuid,timestamptz)|phone_outbound_cycles"
  "screening_v2.phone_drop_quick_percent()|drop_quick_percent"
  "screening_v2.phone_drop_position(uuid,integer)|question_count"
  "screening_v2.phone_cycle_auto_dials(uuid,uuid,text)|requested_by"
  "screening_v2.phone_drop_earlier(uuid,uuid)|drop_rule"
  "screening_v2.phone_drop_session_held(uuid,uuid,timestamptz)|5 days"
  "screening_v2.phone_drop_recording_waits(uuid,timestamptz)|2 hours"
  "screening_v2.phone_session_gate_stale(uuid,timestamptz)|drop_rule"
  "screening_v2.phone_drop_wait(uuid,timestamptz)|infra_deferred"
  "screening_v2.phone_drop_nothing_left(uuid,timestamptz)|question_count"
  "screening_v2.phone_drop_over(uuid)|drop_rule"
  "screening_v2.phone_attempt_score_suppression(uuid)|0269 drop"
  "screening_v2.phone_session_callback_leg(uuid)|0269 drop"
  "screening_v2.get_phone_assessment_state(uuid)|0269 drop"
  "screening_v2.finalize_phone_partial_sessions(integer,integer,timestamptz)|0269 drop"
  "screening_v2.sweep_phone_stranded_recordings(integer,integer,timestamptz)|0269 drop"
  "screening_v2.work_probe_phone(timestamptz,jsonb)|0269 drop"
  "screening_v2.reclaim_phone_attempt_leases(integer,timestamptz)|0269 drop"
  "screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)|0269 drop"
  "screening_v2.confirm_candidate_voice_callback(uuid,timestamptz,timestamptz)|0269 drop"
  "screening_v2.schedule_phone_appointment(uuid,timestamptz,timestamptz,text,uuid,integer,timestamptz)|0269 drop"
  "screening_v2.phone_callback_press(uuid,timestamptz)|0269 drop"
  "screening_v2.stamp_phone_attempt_dial(uuid,uuid,uuid,timestamptz)|0269 drop"
  "screening_v2.whatsapp_tap_press(uuid,timestamptz)|0269 drop"
  "screening_v2.whatsapp_tap_followups(timestamptz,integer)|0269 drop"
  "screening_v2.whatsapp_book_check(uuid,timestamptz,boolean,timestamptz)|0269 drop"
  "screening_v2.whatsapp_natural_ack_code(uuid,boolean,timestamptz)|0269 drop"
  "screening_v2.commit_phone_question_boundary(uuid,text,integer,text,jsonb,text,timestamptz)|0269 drop"
  "screening_v2.commit_phone_question_boundary_with_coverage(uuid,text,integer,text,jsonb,text[],text,timestamptz)|0269 drop"
  "screening_v2.whatsapp_now_fits(uuid,timestamptz)|0269 drop"
  "screening_v2.whatsapp_call_followups_on()|call_followups_on"
  "screening_v2.whatsapp_call_followup_code(uuid,timestamptz)|call_cut_off"
  "screening_v2.whatsapp_call_followups(timestamptz,integer)|cut_off_engagement_id"
  "screening_v2.whatsapp_tap_followups(timestamptz,integer)|0270 call"
  "screening_v2.whatsapp_natural_kind(text,text,text,text,text)|0270 call"
  "screening_v2.whatsapp_natural_open_ask(uuid,timestamptz,text,timestamptz)|0270 call"
  "screening_v2.whatsapp_natural_named(text,text,timestamptz)|starts_with"
  "screening_v2.whatsapp_natural_last_job(text,timestamptz)|7 days"
  "screening_v2.whatsapp_natural_undo(uuid,jsonb,timestamptz,boolean,timestamptz)|book_unbook"
  "screening_v2.whatsapp_natural_undo_pick(text,uuid,jsonb,text,timestamptz,timestamptz)|v_booked"
  "screening_v2.whatsapp_natural_undo_ask(uuid,boolean,timestamptz,timestamptz)|whatsapp_natural_ask_no"
  "screening_v2.whatsapp_natural_undo_chat(uuid,jsonb,boolean,timestamptz)|skip locked"
  "screening_v2.whatsapp_natural_pick(text,uuid,text,jsonb,text,timestamptz,boolean,boolean,timestamptz)|0271 jobs"
  "screening_v2.whatsapp_natural_when_time(uuid,jsonb,boolean,timestamptz)|0271 jobs"
  "screening_v2.whatsapp_natural_wish(uuid,jsonb,timestamptz,boolean,boolean,boolean,timestamptz)|0271 jobs"
  "screening_v2.whatsapp_natural_route(uuid,jsonb,text,text,text,timestamptz,boolean,boolean,timestamptz)|0271 jobs"
  "screening_v2.whatsapp_natural_claim(timestamptz,integer,integer)|0271 jobs"
  "screening_v2.whatsapp_natural_role_hold(uuid,timestamptz,timestamptz)|nat_role"
  "screening_v2.whatsapp_natural_leave(text,uuid,jsonb,text,timestamptz,boolean,boolean,timestamptz)|stop_maybe"
  "screening_v2.whatsapp_natural_pick(text,uuid,text,jsonb,text,timestamptz,boolean,boolean,timestamptz)|0272 leave"
)

if [ -n "${SUPABASE_DB_URL:-}" ]; then
  target=(--db-url "$SUPABASE_DB_URL")
  target_label="db-url"
else
  target=(--linked)
  target_label="linked"
fi
workdir=()
if [ -n "${SUPABASE_WORKDIR:-}" ]; then
  workdir=(--workdir "$SUPABASE_WORKDIR")
fi

# One query for the whole list: one row per check, `<check number>:<position>`, where the position is
# `missing` for a function the database does not have. Each starts at 1, in the order of CHECKS.
values=""
number=0
for check in "${CHECKS[@]}"; do
  number=$((number + 1))
  fn="${check%%|*}"
  token="${check#*|}"
  values+="${values:+,}(${number},'${fn//\'/\'\'}','${token//\'/\'\'}')"
done
sql="select c.n || ':' || coalesce(position(c.token in pg_get_functiondef(to_regprocedure(c.fn)))::text, 'missing') as drift_row from (values ${values}) as c(n, fn, token) order by c.n"

failures=0
if ! out=$("${cli[@]}" db query "${target[@]}" "${workdir[@]}" \
             --output-format json "$sql" 2>/dev/null); then
  echo "::error::drift check could not query the ${#CHECKS[@]} functions (${target_label}); none was checked" >&2
  failures=$((failures + 1))
else
  # Read every row. One that does not say `<number>:<position>` is counted and stays unread.
  positions=()
  rows=0
  rest="$out"
  row_re='"drift_row"[[:space:]]*:[[:space:]]*("([1-9][0-9]{0,5}):([0-9]{1,9}|missing)")?'
  while [[ "$rest" =~ $row_re ]]; do
    rows=$((rows + 1))
    n="${BASH_REMATCH[2]}"
    pos="${BASH_REMATCH[3]}"
    rest="${rest#*\"drift_row\"}"
    [ -n "$n" ] || continue
    if [ -n "${positions[n]:-}" ] || [ "$n" -gt "${#CHECKS[@]}" ]; then
      echo "::error::drift check got an unexpected row for check ${n} (${target_label})" >&2
      failures=$((failures + 1))
    fi
    positions[n]="$pos"
  done
  if [ "$rows" -ne "${#CHECKS[@]}" ]; then
    echo "::error::drift check expected ${#CHECKS[@]} rows and got ${rows} (${target_label})" >&2
    failures=$((failures + 1))
  fi

  number=0
  for check in "${CHECKS[@]}"; do
    number=$((number + 1))
    fn="${check%%|*}"
    token="${check#*|}"
    pos="${positions[number]:-}"
    if [ -z "$pos" ]; then
      echo "::error::drift check got no readable position for ${fn} (${target_label})" >&2
      failures=$((failures + 1))
    elif [ "$pos" = "missing" ]; then
      echo "::error::PROD FUNCTION DRIFT: ${fn} does not exist, so it does not contain ${token}" >&2
      failures=$((failures + 1))
    elif [ "$pos" -eq 0 ]; then
      echo "::error::PROD FUNCTION DRIFT: ${fn} does not contain ${token} (position 0)" >&2
      failures=$((failures + 1))
    else
      echo "ok ${fn} contains ${token} (position ${pos})"
    fi
  done
fi

if [ "$failures" -gt 0 ]; then
  echo "verify-prod-function-drift: ${failures} check(s) failed" >&2
  exit 1
fi
echo "verify-prod-function-drift: all ${#CHECKS[@]} check(s) passed"
