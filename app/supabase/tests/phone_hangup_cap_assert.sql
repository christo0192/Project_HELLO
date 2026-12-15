-- =====================================================================
-- 0195 pre-consent hang-up cap: behaviour on real call sequences.
--
-- Run AFTER scripts/phone-canary/fixtures.sql (it supplies the fixture,
-- teardown and webhook helpers) on a database with every migration applied:
--   scripts/test-phone-hangup-cap.sh (CI), or locally the PGlite harness.
--
-- Every call is driven through the production RPCs (admit_phone_attempt,
-- apply_phone_event, sweep_phone_day_rolled, reclaim_phone_attempt_leases,
-- abandon_phone_attempt_infra, request_phone_rescreen) at FIXED instants:
-- day N is 2026-11-02 09:05 IST plus N days, inside the 09:00-21:00 IST
-- window. One dial per engagement per IST day, as the daily index requires.
--
-- A failed check raises 'hangcap FAIL <scenario>/<check>: <detail>', so the
-- file fails under ON_ERROR_STOP. On success the last statement raises a
-- NOTICE starting 'REPORT >>' with the number of checks that passed.
--
-- Scenario s17 replaces phone_max_pre_consent_hangups() inside this session
-- AFTER hang-ups have already run through apply_phone_event (plan-cache
-- proof for the off switch), and restores `select 3` before the drift
-- probes in s18. Nothing is torn down: the job and the harness start from a
-- fresh database.
-- =====================================================================

-- 0199 limits every engagement row to phone_max_dials_per_cycle() (3) dials and
-- closes the row at its next cold admission. The sequences below dial one row
-- up to 6 times to prove the 0195 cap on its own, so the 0199 limit is switched
-- off for this database (the job's own container; the off switch 0199 documents).
create or replace function screening_v2.phone_max_dials_per_cycle()
returns integer
language sql
immutable
set search_path to 'pg_catalog'
as $$ select null::integer $$;

create schema if not exists _hangcap;

create table if not exists _hangcap.result (
  ord        bigserial primary key,
  scenario   text not null,
  check_name text not null
);

create or replace function _hangcap.ok(
  p_scenario text, p_check text, p_cond boolean, p_detail text default null
) returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'hangcap FAIL %/%: %', p_scenario, p_check,
      coalesce(p_detail, 'condition not true');
  end if;
  insert into _hangcap.result (scenario, check_name) values (p_scenario, p_check);
end;
$$;

-- Day N at 09:05 IST plus p_minutes.
create or replace function _hangcap.at(p_day integer, p_minutes integer default 0)
returns timestamptz language sql stable as $$
  select '2026-11-02T03:35:00Z'::timestamptz
         + make_interval(days => p_day, mins => p_minutes);
$$;

-- The instant today's pre-disclosure branch defers to: the next IST day's window.
create or replace function _hangcap.next_open(p_now timestamptz)
returns timestamptz language sql stable as $$
  select screening_v2.phone_next_window_open(
           (screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata');
$$;

-- Admission, guarded so an unrelated fixture change names the refused status.
create or replace function _hangcap.admit(p_eng uuid, p_kind text, p_now timestamptz)
returns uuid language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.admit_phone_attempt(p_eng, p_kind, 'hangcap', 180, p_now);
  if r->>'status' is distinct from 'ok' then
    raise exception 'hangcap FAIL admission: refused with status % (kind %)',
      coalesce(r->>'status', 'null'), p_kind;
  end if;
  return (r->>'attempt_id')::uuid;
end;
$$;

-- One event. A webhook needs a provider id; an internal post (the worker's
-- production source) gets the function's own deterministic id.
create or replace function _hangcap.post(
  p_att uuid, p_source text, p_event text, p_now timestamptz, p_suffix text default ''
) returns jsonb language sql as $$
  select screening_v2.apply_phone_event(
    p_source, p_event, p_att, null,
    case when p_source in ('livekit_webhook','provider_callback')
         then 'hangcap-' || replace(p_att::text, '-', '') || '-'
              || replace(p_event, '.', '_') || p_suffix end,
    null, null, p_now);
$$;

create or replace function _hangcap.must_apply(p_what text, r jsonb)
returns jsonb language plpgsql as $$
begin
  if r->>'status' is distinct from 'applied' then
    raise exception 'hangcap FAIL %: status % reason %', p_what,
      coalesce(r->>'status', 'null'), coalesce(r->>'ignored_reason', 'null');
  end if;
  return r;
end;
$$;

-- The candidate picks up and is classified human (webhook or worker path).
create or replace function _hangcap.answer(p_att uuid, p_now timestamptz, p_source text)
returns void language plpgsql as $$
begin
  if p_source = 'internal' then
    perform _hangcap.must_apply('call.answered',
      _hangcap.post(p_att, 'internal', 'call.answered', p_now + interval '5 seconds'));
    perform _hangcap.must_apply('classify.human',
      _hangcap.post(p_att, 'internal', 'classify.human', p_now + interval '8 seconds'));
  else
    perform _hangcap.must_apply('sip.participant_joined',
      _hangcap.post(p_att, 'livekit_webhook', 'sip.participant_joined', p_now + interval '5 seconds'));
    perform _hangcap.must_apply('classify.human',
      _hangcap.post(p_att, 'livekit_webhook', 'classify.human', p_now + interval '8 seconds'));
  end if;
end;
$$;

-- A whole call on day p_day: dial, pick up, hang up before the disclosure.
create or replace function _hangcap.hangup_call(
  p_eng uuid, p_day integer, p_source text default 'internal',
  p_kind text default 'initial', p_event text default 'sip.participant_left'
) returns jsonb language plpgsql as $$
declare att uuid;
begin
  att := _hangcap.admit(p_eng, p_kind, _hangcap.at(p_day));
  perform _hangcap.answer(att, _hangcap.at(p_day), p_source);
  return _hangcap.must_apply(p_event,
    _hangcap.post(att, p_source, p_event, _hangcap.at(p_day) + interval '20 seconds'));
end;
$$;

-- A whole call on day p_day that ends in "call me later" before the disclosure.
create or replace function _hangcap.defer_call(p_eng uuid, p_day integer)
returns uuid language plpgsql as $$
declare att uuid;
begin
  att := _hangcap.admit(p_eng, 'initial', _hangcap.at(p_day));
  perform _hangcap.answer(att, _hangcap.at(p_day), 'internal');
  perform _hangcap.must_apply('candidate.deferred_pre_disclosure',
    _hangcap.post(att, 'internal', 'candidate.deferred_pre_disclosure',
                  _hangcap.at(p_day) + interval '20 seconds'));
  return att;
end;
$$;

-- A ring-out on day p_day (charges the no-answer budget).
create or replace function _hangcap.miss_call(p_eng uuid, p_day integer, p_kind text default 'initial')
returns uuid language plpgsql as $$
declare att uuid;
begin
  att := _hangcap.admit(p_eng, p_kind, _hangcap.at(p_day));
  perform _hangcap.must_apply('sip.originate_timeout',
    _hangcap.post(att, 'livekit_webhook', 'sip.originate_timeout',
                  _hangcap.at(p_day) + interval '45 seconds'));
  return att;
end;
$$;

create or replace function _hangcap.state(p_eng uuid)
returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-')
    from screening_v2.phone_engagements where id = p_eng;
$$;

create or replace function _hangcap.last_attempt(p_eng uuid)
returns uuid language sql stable as $$
  select id from screening_v2.phone_call_attempts
   where engagement_id = p_eng order by attempt_seq desc limit 1;
$$;

-- Still open and back to eligible exactly as today's branch leaves it.
create or replace function _hangcap.still_eligible(p_s text, p_check text, p_eng uuid)
returns void language plpgsql as $$
declare e screening_v2.phone_engagements%rowtype;
begin
  select * into e from screening_v2.phone_engagements where id = p_eng;
  perform _hangcap.ok(p_s, p_check,
    e.state = 'eligible' and e.state_reason = 'abandoned_pre_disclosure'
      and e.terminal_at is null,
    _hangcap.state(p_eng));
end;
$$;

-- Closed by the cap.
create or replace function _hangcap.closed(p_s text, p_check text, p_eng uuid)
returns void language plpgsql as $$
declare e screening_v2.phone_engagements%rowtype;
begin
  select * into e from screening_v2.phone_engagements where id = p_eng;
  perform _hangcap.ok(p_s, p_check,
    e.state = 'abandoned_no_answer' and e.state_reason = 'pre_consent_hangup_limit'
      and e.terminal_at is not null,
    _hangcap.state(p_eng));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s01: the 1st and 2nd hang-up are today's behaviour; the 3rd closes.
--      Idempotent redelivery of the closing event; a later event is ignored.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  s constant text := 's01_third_hangup_closes';
  eng uuid; cand uuid; att uuid; r jsonb; e screening_v2.phone_engagements%rowtype;
  ne_before timestamptz; ver integer; n integer;
begin
  eng := _phone_canary.fixture('hangcap-s01', '61001');
  select candidate_id into cand from screening_v2.phone_engagements where id = eng;

  r := _hangcap.hangup_call(eng, 1, 'livekit_webhook');
  select * into e from screening_v2.phone_engagements where id = eng;
  perform _hangcap.ok(s, 'h1_eligible', e.state = 'eligible', _hangcap.state(eng));
  perform _hangcap.ok(s, 'h1_reason_unchanged', e.state_reason = 'abandoned_pre_disclosure', _hangcap.state(eng));
  perform _hangcap.ok(s, 'h1_not_terminal', e.terminal_at is null);
  perform _hangcap.ok(s, 'h1_deferred_to_next_day_window',
    e.next_eligible_at = _hangcap.next_open(_hangcap.at(1) + interval '20 seconds'),
    coalesce(e.next_eligible_at::text, 'null'));
  perform _hangcap.ok(s, 'h1_uncharged',
    e.no_answer_attempts = 0 and e.reconnects_used = 0 and e.provider_failures = 0);
  perform _hangcap.ok(s, 'h1_reply_eligible', r->>'engagement_state' = 'eligible', r->>'engagement_state');
  perform _hangcap.ok(s, 'h1_attempt_abandoned_pre_disclosure',
    (select state = 'ended' and outcome_class = 'abandoned_pre_disclosure'
       from screening_v2.phone_call_attempts where id = _hangcap.last_attempt(eng)));

  r := _hangcap.hangup_call(eng, 2, 'livekit_webhook');
  select * into e from screening_v2.phone_engagements where id = eng;
  perform _hangcap.still_eligible(s, 'h2_eligible', eng);
  perform _hangcap.ok(s, 'h2_deferred_to_next_day_window',
    e.next_eligible_at = _hangcap.next_open(_hangcap.at(2) + interval '20 seconds'));
  perform _hangcap.ok(s, 'h2_uncharged', e.no_answer_attempts = 0);
  perform _hangcap.ok(s, 'h2_reply_eligible', r->>'engagement_state' = 'eligible');

  -- The 3rd, through the worker's production source.
  ne_before := e.next_eligible_at;
  r := _hangcap.hangup_call(eng, 3, 'internal');
  att := _hangcap.last_attempt(eng);
  select * into e from screening_v2.phone_engagements where id = eng;
  perform _hangcap.ok(s, 'h3_closed_state', e.state = 'abandoned_no_answer', _hangcap.state(eng));
  perform _hangcap.ok(s, 'h3_closed_reason', e.state_reason = 'pre_consent_hangup_limit', _hangcap.state(eng));
  perform _hangcap.ok(s, 'h3_terminal_at_is_event_time',
    e.terminal_at = _hangcap.at(3) + interval '20 seconds', coalesce(e.terminal_at::text, 'null'));
  perform _hangcap.ok(s, 'h3_next_eligible_unchanged', e.next_eligible_at = ne_before);
  perform _hangcap.ok(s, 'h3_uncharged',
    e.no_answer_attempts = 0 and e.reconnects_used = 0 and e.provider_failures = 0);
  perform _hangcap.ok(s, 'h3_reply_closed', r->>'engagement_state' = 'abandoned_no_answer', r->>'engagement_state');
  perform _hangcap.ok(s, 'h3_attempt_still_abandoned_pre_disclosure',
    (select state = 'ended' and outcome_class = 'abandoned_pre_disclosure' and lease_token is null
       from screening_v2.phone_call_attempts where id = att));
  perform _hangcap.ok(s, 'h3_no_suppression',
    not exists (select 1 from screening_v2.phone_suppressions where candidate_id = cand));
  perform _hangcap.ok(s, 'h3_no_appointment',
    not exists (select 1 from screening_v2.phone_appointments where engagement_id = eng));

  -- Redelivery of the closing event: the ORIGINAL verdict, nothing written.
  ver := e.version;
  r := _hangcap.post(att, 'internal', 'sip.participant_left', _hangcap.at(3) + interval '30 seconds');
  perform _hangcap.ok(s, 'redelivery_is_duplicate',
    r->>'status' = 'applied' and (r->>'duplicate')::boolean, r::text);
  perform _hangcap.ok(s, 'redelivery_wrote_nothing',
    (select version from screening_v2.phone_engagements where id = eng) = ver);
  select count(*) into n from screening_v2.phone_call_events
   where attempt_id = att and event_type = 'sip.participant_left';
  perform _hangcap.ok(s, 'redelivery_one_ledger_row', n = 1, n::text);

  -- A distinct later event finds the row terminal.
  r := _hangcap.post(att, 'livekit_webhook', 'sip.participant_left', _hangcap.at(3) + interval '40 seconds');
  perform _hangcap.ok(s, 'later_event_ignored_terminal',
    r->>'status' = 'ignored' and r->>'ignored_reason' = 'terminal', r::text);
  perform _hangcap.ok(s, 'still_closed_after_later_event',
    _hangcap.state(eng) = 'abandoned_no_answer/pre_consent_hangup_limit');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s02: sip.connection_aborted counts like sip.participant_left.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's02_connection_aborted_counts'; eng uuid;
begin
  eng := _phone_canary.fixture('hangcap-s02', '61002');
  perform _hangcap.hangup_call(eng, 1, 'internal', 'initial', 'sip.connection_aborted');
  perform _hangcap.still_eligible(s, 'a1_eligible', eng);
  perform _hangcap.hangup_call(eng, 2, 'livekit_webhook');
  perform _hangcap.still_eligible(s, 'h2_eligible', eng);
  perform _hangcap.hangup_call(eng, 3, 'internal', 'initial', 'sip.connection_aborted');
  perform _hangcap.closed(s, 'a3_closed', eng);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s03: misses between hang-ups are skipped (H, M, H, M, H closes), and the
--      no-answer ladder keeps its own count.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's03_misses_skipped'; eng uuid; r jsonb;
begin
  eng := _phone_canary.fixture('hangcap-s03', '61003');
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.miss_call(eng, 2);
  perform _hangcap.ok(s, 'm1_awaiting_retry', _hangcap.state(eng) like 'awaiting_retry/%', _hangcap.state(eng));
  r := screening_v2.sweep_phone_day_rolled(500, _hangcap.at(3, -4));
  perform _hangcap.ok(s, 'm1_rolled', _hangcap.state(eng) like 'eligible/%', _hangcap.state(eng));
  perform _hangcap.hangup_call(eng, 3, 'internal', 'no_answer_retry');
  perform _hangcap.still_eligible(s, 'h2_eligible', eng);
  perform _hangcap.miss_call(eng, 4);
  r := screening_v2.sweep_phone_day_rolled(500, _hangcap.at(5, -4));
  perform _hangcap.ok(s, 'm2_rolled', _hangcap.state(eng) like 'eligible/%', _hangcap.state(eng));
  perform _hangcap.hangup_call(eng, 5, 'internal', 'no_answer_retry');
  perform _hangcap.closed(s, 'h3_closed_across_misses', eng);
  perform _hangcap.ok(s, 'ladder_count_is_two',
    (select no_answer_attempts from screening_v2.phone_engagements where id = eng) = 2);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s04: a deferral between hang-ups ends the run (H, H, D, H stays open).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's04_deferral_ends_run'; eng uuid;
begin
  eng := _phone_canary.fixture('hangcap-s04', '61004');
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.hangup_call(eng, 2);
  perform _hangcap.defer_call(eng, 3);
  perform _hangcap.still_eligible(s, 'd_eligible', eng);
  perform _hangcap.hangup_call(eng, 4);
  perform _hangcap.still_eligible(s, 'h_after_deferral_eligible', eng);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s05: a deferral as the 3rd event never closes (R4: the worker books a
--      callback right after it).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's05_deferral_never_closes'; eng uuid; e screening_v2.phone_engagements%rowtype;
begin
  eng := _phone_canary.fixture('hangcap-s05', '61005');
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.hangup_call(eng, 2);
  perform _hangcap.defer_call(eng, 3);
  select * into e from screening_v2.phone_engagements where id = eng;
  perform _hangcap.still_eligible(s, 'deferral_third_eligible', eng);
  perform _hangcap.ok(s, 'deferral_next_day_window',
    e.next_eligible_at = _hangcap.next_open(_hangcap.at(3) + interval '20 seconds'));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s06: a deferral, then a webhook sip.participant_left for the SAME attempt
--      (stored applied = false): the attempt ends the run and does not count.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's06_deferral_then_late_left'; eng uuid; att uuid; r jsonb;
begin
  eng := _phone_canary.fixture('hangcap-s06', '61006');
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.hangup_call(eng, 2);
  att := _hangcap.defer_call(eng, 3);
  r := _hangcap.post(att, 'livekit_webhook', 'sip.participant_left', _hangcap.at(3) + interval '25 seconds');
  perform _hangcap.ok(s, 'late_left_not_applied',
    r->>'status' = 'ignored' and (r->>'applied')::boolean is false, r::text);
  perform _hangcap.hangup_call(eng, 4);
  perform _hangcap.still_eligible(s, 'run1_eligible', eng);
  perform _hangcap.hangup_call(eng, 5);
  perform _hangcap.still_eligible(s, 'run2_eligible', eng);
  perform _hangcap.hangup_call(eng, 6);
  perform _hangcap.closed(s, 'run3_closed', eng);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s07: a lease-reclaimed ANSWERED leg (maybe a consented conversation whose
--      worker died) ends the run: H, H, reclaimed human leg, H, H stay open.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's07_reclaimed_answered_ends_run'; eng uuid; att uuid; r jsonb;
begin
  eng := _phone_canary.fixture('hangcap-s07', '61007');
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.hangup_call(eng, 2);
  att := _hangcap.admit(eng, 'initial', _hangcap.at(3));
  perform _hangcap.answer(att, _hangcap.at(3), 'livekit_webhook');
  r := screening_v2.reclaim_phone_attempt_leases(50, _hangcap.at(3, 60));
  perform _hangcap.ok(s, 'reclaimed_answered_leg',
    (select state = 'abandoned' and outcome_class is null and answered_at is not null
       from screening_v2.phone_call_attempts where id = att), r::text);
  perform _hangcap.ok(s, 'reclaim_restored_eligible', _hangcap.state(eng) like 'eligible/%', _hangcap.state(eng));
  perform _hangcap.hangup_call(eng, 4);
  perform _hangcap.still_eligible(s, 'run1_eligible', eng);
  perform _hangcap.hangup_call(eng, 5);
  perform _hangcap.still_eligible(s, 'run2_eligible', eng);
  perform _hangcap.hangup_call(eng, 6);
  perform _hangcap.closed(s, 'run3_closed', eng);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s08: a lease-reclaimed UNANSWERED leg and an infra-deferred abandon are
--      skipped: H, reclaimed ringing leg, H, infra abandon, H closes.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's08_unanswered_abandons_skipped'; eng uuid; att uuid; r jsonb;
begin
  eng := _phone_canary.fixture('hangcap-s08', '61008');
  perform _hangcap.hangup_call(eng, 1);
  att := _hangcap.admit(eng, 'initial', _hangcap.at(2));
  r := screening_v2.reclaim_phone_attempt_leases(50, _hangcap.at(2, 10));
  perform _hangcap.ok(s, 'reclaimed_unanswered_leg',
    (select state = 'abandoned' and answered_at is null and classified_at is null
       from screening_v2.phone_call_attempts where id = att), r::text);
  perform _hangcap.hangup_call(eng, 3);
  perform _hangcap.still_eligible(s, 'run2_eligible', eng);
  att := _hangcap.admit(eng, 'initial', _hangcap.at(4));
  r := screening_v2.abandon_phone_attempt_infra(att, 300, _hangcap.at(4, 1));
  perform _hangcap.ok(s, 'infra_deferred_abandon',
    (select state = 'abandoned' and abandon_reason = 'infra_deferred'
       from screening_v2.phone_call_attempts where id = att), r::text);
  att := _hangcap.admit(eng, 'initial', _hangcap.at(4, 10));
  perform _hangcap.answer(att, _hangcap.at(4, 10), 'internal');
  perform _hangcap.must_apply('h3', _hangcap.post(att, 'internal', 'sip.participant_left',
                                                  _hangcap.at(4, 10) + interval '20 seconds'));
  perform _hangcap.closed(s, 'run3_closed_across_skips', eng);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s09: a reconciliation-source sip.participant_left on an answered
--      pre-consent leg is recorded and not applied; the leg counts once,
--      through the worker's own post.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's09_reconciliation_not_applied'; eng uuid; att uuid; r jsonb;
begin
  eng := _phone_canary.fixture('hangcap-s09', '61009');
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.hangup_call(eng, 2);
  att := _hangcap.admit(eng, 'initial', _hangcap.at(3));
  perform _hangcap.answer(att, _hangcap.at(3), 'internal');
  r := _hangcap.post(att, 'reconciliation', 'sip.participant_left', _hangcap.at(3) + interval '15 seconds');
  perform _hangcap.ok(s, 'reconciliation_ignored',
    r->>'status' = 'ignored' and r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _hangcap.ok(s, 'still_dialing', _hangcap.state(eng) like 'dialing/%', _hangcap.state(eng));
  perform _hangcap.must_apply('worker left', _hangcap.post(att, 'internal', 'sip.participant_left',
                                                           _hangcap.at(3) + interval '20 seconds'));
  perform _hangcap.closed(s, 'third_closes_once', eng);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s10: an ended attempt with no outcome (a shape no writer produces) ends
--      the run: the conservative default.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's10_unknown_shape_ends_run'; eng uuid; ep integer; sq integer;
begin
  eng := _phone_canary.fixture('hangcap-s10', '61010');
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.hangup_call(eng, 2);
  select epoch into ep from screening_v2.phone_engagements where id = eng;
  select max(attempt_seq) + 1 into sq from screening_v2.phone_call_attempts where engagement_id = eng;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, ended_at, created_at)
  values (eng, sq, ep, 'initial', 'ended', null, screening_v2.phone_ist_date(_hangcap.at(3)), 1,
          'eligible', _hangcap.at(3), _hangcap.at(3, 1), _hangcap.at(3));
  perform _hangcap.hangup_call(eng, 4);
  perform _hangcap.still_eligible(s, 'run1_eligible', eng);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s11: a consented call that dropped (disconnected) ends the run; a
--      plan-less reconnect leg that drops before the disclosure reaches the
--      pre-disclosure branch and COUNTS; three fresh hang-ups then close.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's11_reconnect_leg_counts_after_drop'; eng uuid; att uuid; r jsonb;
begin
  eng := _phone_canary.fixture('hangcap-s11', '61011');
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.hangup_call(eng, 2);
  att := _hangcap.admit(eng, 'initial', _hangcap.at(3));
  perform _hangcap.answer(att, _hangcap.at(3), 'livekit_webhook');
  perform _hangcap.must_apply('disclosure', _hangcap.post(att, 'livekit_webhook', 'disclosure.delivered',
                                                          _hangcap.at(3) + interval '15 seconds'));
  perform _hangcap.must_apply('drop', _hangcap.post(att, 'livekit_webhook', 'sip.participant_left',
                                                    _hangcap.at(3) + interval '60 seconds'));
  perform _hangcap.ok(s, 'consented_leg_disconnected',
    (select outcome_class = 'disconnected' from screening_v2.phone_call_attempts where id = att)
      and _hangcap.state(eng) like 'reconnecting/%', _hangcap.state(eng));
  att := _hangcap.admit(eng, 'reconnect', _hangcap.at(3, 3));
  perform _hangcap.answer(att, _hangcap.at(3, 3), 'internal');
  perform _hangcap.must_apply('reconnect leg left', _hangcap.post(att, 'internal', 'sip.participant_left',
                                                                  _hangcap.at(3, 3) + interval '20 seconds'));
  perform _hangcap.ok(s, 'planless_reconnect_leg_is_pre_disclosure',
    (select outcome_class = 'abandoned_pre_disclosure' from screening_v2.phone_call_attempts where id = att));
  perform _hangcap.still_eligible(s, 'run1_after_drop_eligible', eng);
  perform _hangcap.hangup_call(eng, 4);
  perform _hangcap.still_eligible(s, 'run2_eligible', eng);
  perform _hangcap.hangup_call(eng, 5);
  perform _hangcap.closed(s, 'run3_closed', eng);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s12: a consented LIVE continuation drop (C1-b) after two hang-ups is the
--      in-call drop: a reconnect is charged and nothing closes.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  s constant text := 's12_consented_live_drop_not_capped';
  eng uuid; cand uuid; att uuid; sess uuid; r jsonb;
begin
  eng := _phone_canary.fixture('hangcap-s12', '61012');
  select candidate_id into cand from screening_v2.phone_engagements where id = eng;
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.hangup_call(eng, 2);
  att := _hangcap.admit(eng, 'initial', _hangcap.at(3));
  sess := _phone_canary.new_session(cand, _hangcap.at(3));
  -- The session claims its engagement (0107), as the dialer's createSession leaves it.
  update screening_v2.call_sessions set phone_engagement_id = eng where id = sess;
  perform _hangcap.answer(att, _hangcap.at(3), 'livekit_webhook');
  perform _hangcap.must_apply('disclosure', _hangcap.post(att, 'livekit_webhook', 'disclosure.delivered',
                                                          _hangcap.at(3) + interval '15 seconds'));
  r := screening_v2.start_phone_assessment(att, sess, _hangcap.at(3) + interval '20 seconds');
  perform _hangcap.ok(s, 'assessment_started', r->>'status' = 'ok', r::text);
  perform _hangcap.ok(s, 'consented_live_shape',
    (select session_id = sess from screening_v2.phone_engagements where id = eng)
      and exists (select 1 from screening_v2.phone_session_plans where engagement_id = eng)
      and (select status = 'in_progress' from screening_v2.call_sessions where id = sess));
  perform _hangcap.must_apply('drop', _hangcap.post(att, 'livekit_webhook', 'sip.participant_left',
                                                    _hangcap.at(3) + interval '60 seconds'));
  att := _hangcap.admit(eng, 'reconnect', _hangcap.at(3, 3));
  perform _hangcap.answer(att, _hangcap.at(3, 3), 'internal');
  r := _hangcap.must_apply('continuation drop', _hangcap.post(att, 'internal', 'sip.participant_left',
                                                              _hangcap.at(3, 3) + interval '20 seconds'));
  perform _hangcap.ok(s, 'continuation_drop_is_disconnected',
    (select outcome_class = 'disconnected' from screening_v2.phone_call_attempts where id = att));
  perform _hangcap.ok(s, 'reconnect_charged_not_closed',
    _hangcap.state(eng) like 'reconnecting/%'
      and (select reconnects_used from screening_v2.phone_engagements where id = eng) = 2,
    _hangcap.state(eng));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s13: two applications of one candidate are two rows with two runs.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's13_runs_are_per_engagement_row'; a uuid; b uuid; cand uuid;
begin
  a := _phone_canary.fixture('hangcap-s13', '61013');
  select candidate_id into cand from screening_v2.phone_engagements where id = a;
  b := _phone_canary.new_engagement('hangcap-s13', 'b', cand);
  perform _hangcap.hangup_call(a, 1);
  perform _hangcap.hangup_call(a, 2);
  perform _hangcap.hangup_call(b, 3);
  perform _hangcap.still_eligible(s, 'b_run1_eligible', b);
  perform _hangcap.hangup_call(a, 4);
  perform _hangcap.closed(s, 'a_closed_on_its_third', a);
  perform _hangcap.still_eligible(s, 'b_untouched', b);
  perform _hangcap.hangup_call(b, 5);
  perform _hangcap.still_eligible(s, 'b_run2_eligible', b);
  perform _hangcap.hangup_call(b, 6);
  perform _hangcap.closed(s, 'b_closed_on_its_third', b);
end;
$$;

-- A rescreen cycle, made dialable. ensure_ashby_phone_engagement decides
-- whether the child starts eligible; a child left in pending_prereqs is
-- moved by the production `prereq.satisfied` edge.
create or replace function _hangcap.rescreen(p_cand uuid, p_request text, p_now timestamptz)
returns uuid language plpgsql as $$
declare r jsonb; child uuid;
begin
  r := screening_v2.request_phone_rescreen(p_cand, 'candidate_requested', p_request,
                                           'automation', null, p_now);
  if r->>'status' is distinct from 'ok' then
    raise exception 'hangcap FAIL rescreen: status %', coalesce(r->>'status', 'null');
  end if;
  child := (r->>'engagement_id')::uuid;
  if (select state from screening_v2.phone_engagements where id = child) = 'pending_prereqs' then
    perform _hangcap.must_apply('prereq.satisfied', screening_v2.apply_phone_event(
      'internal', 'prereq.satisfied', null, child, null, null, null, p_now));
  end if;
  if (select state from screening_v2.phone_engagements where id = child) <> 'eligible' then
    raise exception 'hangcap FAIL rescreen: child is %', _hangcap.state(child);
  end if;
  return child;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s14: a rescreen of a capped row is a NEW row whose run starts clean
--      (R7), and the cap applies to it as well.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's14_rescreen_starts_clean'; eng uuid; cand uuid; child uuid;
begin
  eng := _phone_canary.fixture('hangcap-s14', '61014');
  select candidate_id into cand from screening_v2.phone_engagements where id = eng;
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.hangup_call(eng, 2);
  perform _hangcap.hangup_call(eng, 3);
  perform _hangcap.closed(s, 'cycle1_closed', eng);
  child := _hangcap.rescreen(cand, 'hangcap-s14', _hangcap.at(3, 30));
  perform _hangcap.ok(s, 'rescreen_is_new_row', child <> eng
    and (select cycle_number from screening_v2.phone_engagements where id = child) = 2);
  perform _hangcap.hangup_call(child, 4);
  perform _hangcap.still_eligible(s, 'cycle2_run1_eligible', child);
  perform _hangcap.hangup_call(child, 5);
  perform _hangcap.still_eligible(s, 'cycle2_run2_eligible', child);
  perform _hangcap.hangup_call(child, 6);
  perform _hangcap.closed(s, 'cycle2_closed_on_its_third', child);
  perform _hangcap.ok(s, 'cycle1_untouched',
    _hangcap.state(eng) = 'abandoned_no_answer/pre_consent_hangup_limit');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s15: cycle 2 (no_answer_limit 1) after a capped cycle: one miss still
--      closes it as no_answer_budget_exhausted (the ladder is unchanged).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's15_cycle2_ladder_unchanged'; eng uuid; cand uuid; child uuid;
begin
  eng := _phone_canary.fixture('hangcap-s15', '61015');
  select candidate_id into cand from screening_v2.phone_engagements where id = eng;
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.hangup_call(eng, 2);
  perform _hangcap.hangup_call(eng, 3);
  child := _hangcap.rescreen(cand, 'hangcap-s15', _hangcap.at(3, 30));
  perform _hangcap.ok(s, 'cycle2_limit_one',
    (select no_answer_limit from screening_v2.phone_engagements where id = child) = 1);
  perform _hangcap.miss_call(child, 4);
  perform _hangcap.ok(s, 'one_miss_closes_by_budget',
    _hangcap.state(child) = 'abandoned_no_answer/no_answer_budget_exhausted', _hangcap.state(child));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s16: the no-answer ladder is untouched by hang-ups: M, H, M, M closes by
--      budget, and the hang-up never counted as a miss.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's16_ladder_unchanged'; eng uuid;
begin
  eng := _phone_canary.fixture('hangcap-s16', '61016');
  perform _hangcap.miss_call(eng, 1);
  perform screening_v2.sweep_phone_day_rolled(500, _hangcap.at(2, -4));
  perform _hangcap.hangup_call(eng, 2, 'internal', 'no_answer_retry');
  perform _hangcap.still_eligible(s, 'hangup_not_a_miss', eng);
  perform _hangcap.ok(s, 'count_still_one',
    (select no_answer_attempts from screening_v2.phone_engagements where id = eng) = 1);
  perform _hangcap.miss_call(eng, 3, 'no_answer_retry');
  perform screening_v2.sweep_phone_day_rolled(500, _hangcap.at(4, -4));
  perform _hangcap.miss_call(eng, 4, 'no_answer_retry');
  perform _hangcap.ok(s, 'ladder_closes_by_budget',
    _hangcap.state(eng) = 'abandoned_no_answer/no_answer_budget_exhausted', _hangcap.state(eng));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s17: the limit is read at every event, also by a session whose
--      apply_phone_event has already run (the off switch is a migration of
--      the constant alone). Limits 1, 2, null, 0, then 3 again.
-- ═══════════════════════════════════════════════════════════════════════
create or replace function screening_v2.phone_max_pre_consent_hangups()
returns integer
language sql
immutable
set search_path to 'pg_catalog'
as $$ select 1 $$;

do $$
declare s constant text := 's17_limit_one'; eng uuid;
begin
  eng := _phone_canary.fixture('hangcap-s17a', '61017');
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.closed(s, 'first_hangup_closes', eng);
end;
$$;

create or replace function screening_v2.phone_max_pre_consent_hangups()
returns integer
language sql
immutable
set search_path to 'pg_catalog'
as $$ select 2 $$;

do $$
declare s constant text := 's17_limit_two'; eng uuid;
begin
  eng := _phone_canary.fixture('hangcap-s17b', '61018');
  perform _hangcap.hangup_call(eng, 1);
  perform _hangcap.still_eligible(s, 'first_eligible', eng);
  perform _hangcap.hangup_call(eng, 2);
  perform _hangcap.closed(s, 'second_closes', eng);
end;
$$;

create or replace function screening_v2.phone_max_pre_consent_hangups()
returns integer
language sql
immutable
set search_path to 'pg_catalog'
as $$ select null::integer $$;

do $$
declare s constant text := 's17_limit_null_is_off'; eng uuid; d integer;
begin
  eng := _phone_canary.fixture('hangcap-s17c', '61019');
  for d in 1..5 loop
    perform _hangcap.hangup_call(eng, d);
    perform _hangcap.still_eligible(s, 'hangup_' || d || '_eligible', eng);
  end loop;
end;
$$;

create or replace function screening_v2.phone_max_pre_consent_hangups()
returns integer
language sql
immutable
set search_path to 'pg_catalog'
as $$ select 0 $$;

do $$
declare s constant text := 's17_limit_zero_is_off'; eng uuid;
begin
  select e.id into eng from screening_v2.phone_engagements e
    join screening_v2.ashby_application_links l on l.id = e.application_link_id
   where l.external_application_id = 'hangcap-s17c-app';
  perform _hangcap.hangup_call(eng, 6);
  perform _hangcap.still_eligible(s, 'hangup_6_eligible', eng);
end;
$$;

-- Back to the shipped value: an engagement already past the limit closes on
-- its own NEXT hang-up, and only then.
create or replace function screening_v2.phone_max_pre_consent_hangups()
returns integer
language sql
immutable
set search_path to 'pg_catalog'
as $$ select 3 $$;

do $$
declare s constant text := 's17_past_limit_closes_on_next'; eng uuid;
begin
  select e.id into eng from screening_v2.phone_engagements e
    join screening_v2.ashby_application_links l on l.id = e.application_link_id
   where l.external_application_id = 'hangcap-s17c-app';
  perform _hangcap.still_eligible(s, 'six_past_hangups_still_open', eng);
  perform _hangcap.hangup_call(eng, 7);
  perform _hangcap.closed(s, 'seventh_closes', eng);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- s18: the deploy's drift probes, evaluated exactly as
--      scripts/verify-prod-function-drift.sh evaluates them.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 's18_drift_probes';
begin
  perform _hangcap.ok(s, 'apply_phone_event_probe',
    position('pre_consent_hangup_limit' in pg_get_functiondef(
      'screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)'::regprocedure)) > 0);
  perform _hangcap.ok(s, 'constant_probe',
    position('select 3' in pg_get_functiondef(
      'screening_v2.phone_max_pre_consent_hangups()'::regprocedure)) > 0);
end;
$$;

-- fixtures.sql lowers client_min_messages to warning; the report is a notice.
set client_min_messages = notice;

do $$
declare n integer; k integer;
begin
  select count(*), count(distinct scenario) into n, k from _hangcap.result;
  raise notice 'REPORT >> hangcap: % checks passed in % scenarios', n, k;
end;
$$;
