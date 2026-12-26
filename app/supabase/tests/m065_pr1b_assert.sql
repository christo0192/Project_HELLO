-- =====================================================================
-- m065_pr1b_assert.sql: requests on a screening an inbound call opened (migration 0257), on the full chain
--
-- One rolled-back transaction, run by scripts/test-m065-inbound.sh, which loads the rollback file first. The
-- helpers up to "helpers of this file" are those of m065_pr1a_assert.sql (its prior states: E waiting, A before
-- a retry, S booked, R reconnecting, N closed out and called again, O asked not to be called).
--   H the hang-up and the outcome   L the bot is lost   K the keys after a failed bridge   P press 1
--   B bookings   V a booking said on the call   R the team asks for another round   T the WhatsApp tap
--   O a stop request, then a booking   Y the limits afterwards   M every order of lost bot, hang-up and late
--   events   C the team's "call now"   Q the cold question   Z the rollback file, and the same outbound
--   requests on the older bodies
-- =====================================================================
\set ON_ERROR_STOP on

begin;

create schema if not exists _m065;

create function _m065.chk(p_check text, p_ok boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_ok is distinct from true then
    raise exception 'm065: %: %', p_check, coalesce(p_detail, 'condition not true');
  end if;
end;
$$;

-- Ends a case and undoes everything it wrote (the caller catches M0650).
create function _m065.undo() returns void language plpgsql as $$
begin raise exception using errcode = 'M0650', message = 'case done'; end;
$$;

-- Day N at 11:00 IST plus p_secs seconds (day 0 is a Monday).
create function _m065.at(p_day integer, p_secs numeric default 0)
returns timestamptz language sql immutable as $$
  select '2026-12-07T05:30:00Z'::timestamptz + make_interval(days => p_day) + make_interval(secs => p_secs::double precision);
$$;

create function _m065.tomorrow(p_now timestamptz)
returns timestamptz language sql stable as $$
  select screening_v2.phone_next_window_open(
           (screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata');
$$;

create function _m065.phone(p_n integer)
returns text language sql immutable as $$ select '+91' || '9' || lpad(p_n::text, 9, '0'); $$;

do $$
declare
  v_owner uuid := md5('m065:owner')::uuid;
  j integer;
begin
  insert into auth.users (id, email) values (v_owner, 'm065-owner@example.invalid');
  for j in 1..2 loop
    insert into screening_v2.roles (id, title, jd, owner_id)
    values (md5('m065:role:' || j)::uuid, 'M065 fixture ' || j, 'fixture', v_owner);
    insert into screening_v2.ashby_job_mappings
      (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
       screening_mode)
    values (md5('m065:map:' || j)::uuid, 'm065-job-' || j, md5('m065:role:' || j)::uuid, v_owner,
            'm065-stage-ai-' || j, 'm065-stage-ta-' || j, 'enabled', 'manual', 'phone_primary');
  end loop;
  update screening_v2.phone_dial_rules set inbound_bot_on = true, reject_limit = 2 where id;
  -- The full run comes here after files that commit their rows. The sweep counts and the hourly limit look at the
  -- whole table, so a live call or a call-back row of another file is taken out first (rolled back at the end).
  update screening_v2.phone_call_attempts
     set state = 'abandoned', ended_at = greatest(admitted_at, _m065.at(-30)),
         lease_token = null, lease_owner = null, lease_expires_at = null
   where state in ('admitted','ringing','answered_unclassified','human','machine');
  delete from screening_v2.phone_inbound_calls where true;
end;
$$;

-- One candidate with one application on job p_job; no engagement.
create function _m065.person(p_key text, p_n integer, p_job integer default 1, p_lane text default null)
returns uuid language plpgsql as $$
declare
  v_cand uuid := md5('m065:cand:' || p_key)::uuid;
  v_link uuid := md5('m065:link:' || p_key)::uuid;
  v_s    text;
begin
  insert into screening_v2.candidates (id, role_id, name, email, owner_id, status, phone_e164, phone_valid)
  values (v_cand, md5('m065:role:' || p_job)::uuid, 'M065 ' || p_key, 'm065-' || p_key || '@example.invalid',
          md5('m065:owner')::uuid, 'screened', _m065.phone(p_n), true);
  insert into screening_v2.consent_records (candidate_id, status, consents, version)
  values (v_cand, 'granted',
          '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[],
          '2026-08-04.1');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id,
     external_resume_file_handle, submitted_at, call_lane)
  values (v_link, 'm065-app-' || p_key, 'm065-job-' || p_job, 'm065-stage-ai-' || p_job,
          md5('m065:map:' || p_job)::uuid, v_cand, repeat('h', 64), _m065.at(-30), p_lane);
  foreach v_s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v_link, v_s, null, null, null, null);
  end loop;
  return v_cand;
end;
$$;

create function _m065.eng_row(p_key text, p_state text, p_cycle integer default 1, p_reason text default null,
                              p_created timestamptz default _m065.at(-20), p_terminal timestamptz default _m065.at(-9))
returns uuid language plpgsql as $$
declare
  v_id uuid := md5('m065:eng:' || p_key || ':' || p_cycle)::uuid;
begin
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, state, state_reason, cycle_number, terminal_at, created_at, updated_at)
  select v_id, md5('m065:link:' || p_key)::uuid, c.id, c.role_id, p_state, p_reason, p_cycle,
         case when p_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
              then p_terminal end, p_created, p_created
    from screening_v2.candidates c where c.id = md5('m065:cand:' || p_key)::uuid;
  return v_id;
end;
$$;

create function _m065.fx(p_key text, p_state text, p_n integer, p_job integer default 1, p_reason text default null)
returns uuid language plpgsql as $$
begin
  perform _m065.person(p_key, p_n, p_job);
  return _m065.eng_row(p_key, p_state, 1, p_reason);
end;
$$;

create function _m065.eng(p uuid) returns screening_v2.phone_engagements language sql stable as $$
  select * from screening_v2.phone_engagements where id = p; $$;
create function _m065.att(p uuid) returns screening_v2.phone_call_attempts language sql stable as $$
  select * from screening_v2.phone_call_attempts where id = p; $$;
create function _m065.cu(p_call text) returns text language sql immutable as $$
  select md5('m065:call:' || p_call)::uuid::text; $$;
-- Do-not-call rows of this file's own people (the shared CI database holds rows of earlier suites).
create function _m065.listed() returns bigint language sql stable as $$
  select count(*) from screening_v2.phone_suppressions s
   where exists (select 1 from screening_v2.candidates c
                  where c.name like 'M065 %'
                    and (c.id = s.candidate_id or screening_v2.sha256_hex(c.phone_e164) = s.phone_sha256)); $$;
-- 0258 gave this hook its real body; these cases are about everything but the server.
create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz)
  returns boolean language sql security definer set search_path = pg_catalog, screening_v2 as $f$ select true $f$;

create function _m065.row(p_call text) returns screening_v2.phone_inbound_calls language sql stable as $$
  select * from screening_v2.phone_inbound_calls where plivo_call_uuid = _m065.cu(p_call); $$;
create function _m065.st(p uuid) returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-') || ' nea=' || coalesce(next_eligible_at::text, 'null')
         || ' la=' || coalesce(last_attempt_at::text, 'null') || ' only=' || inbound_only
    from screening_v2.phone_engagements where id = p; $$;

create function _m065.ans(p_call text, p_from text, p_now timestamptz, p_audience text default 'all',
                          p_digests text[] default null, p_clips boolean default false, p_halt boolean default false)
returns jsonb language sql as $$
  select screening_v2.phone_inbound_answer(_m065.cu(p_call), p_from, _m065.phone(999999), p_now, 'm065',
                                           p_halt, p_audience, p_digests, p_clips, false);
$$;

create function _m065.post(p_att uuid, p_event text, p_now timestamptz, p_meta jsonb default null,
                           p_source text default 'internal')
returns jsonb language sql as $$
  select screening_v2.apply_phone_event(p_source, p_event, p_att, null,
    case when p_source in ('livekit_webhook','provider_callback')
         then 'm065-' || replace(p_att::text, '-', '') || '-' || replace(p_event, '.', '_') || '-' || extract(epoch from p_now)::bigint::text end,
    null, p_meta, p_now);
$$;

create function _m065.must(p_what text, r jsonb) returns jsonb language plpgsql as $$
begin
  perform _m065.chk(p_what, r->>'status' = 'applied', 'not applied: ' || r::text);
  return r;
end;
$$;

create function _m065.stamp(p_att uuid, p_now timestamptz) returns void language plpgsql as $$
declare v text;
begin
  v := screening_v2.stamp_phone_attempt_dial(p_att, (_m065.att(p_att)).lease_token, null, p_now);
  perform _m065.chk('stamp', v = 'stamped', v);
end;
$$;

create function _m065.dial(p_eng uuid, p_kind text, p_now timestamptz) returns uuid language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.admit_phone_attempt(p_eng, p_kind, 'm065-out', 180, p_now);
  perform _m065.chk('outbound admission ' || p_kind, r->>'status' = 'ok', r::text);
  perform _m065.stamp((r->>'attempt_id')::uuid, p_now + interval '1 second');
  return (r->>'attempt_id')::uuid;
end;
$$;

-- A live, planned session bound to the engagement: what the worker leaves after consent.
create function _m065.bind(p_eng uuid, p_att uuid, p_now timestamptz) returns uuid language plpgsql as $$
declare v_s uuid; e screening_v2.phone_engagements := _m065.eng(p_eng);
begin
  insert into screening_v2.call_sessions
    (candidate_id, role_id, mode, provider, external_call_id, status, started_at, phone_engagement_id)
  values (e.candidate_id, e.role_id, 'live', 'livekit', 'placeholder', 'created', p_now, p_eng)
  returning id into v_s;
  update screening_v2.call_sessions set external_call_id = 'phone-' || v_s::text where id = v_s;
  update screening_v2.call_sessions set status = 'waiting', waiting_at = p_now where id = v_s;
  update screening_v2.call_sessions set status = 'in_progress' where id = v_s;
  insert into screening_v2.phone_session_plans (session_id, engagement_id, source, question_count, questions)
  values (v_s, p_eng, 'default', 1, '[{"key":"k1","text":"Can you walk me through a recent project?","hint":null}]'::jsonb);
  update screening_v2.phone_call_attempts set session_id = v_s where id = p_att;
  update screening_v2.phone_engagements set session_id = v_s, updated_at = p_now where id = p_eng;
  return v_s;
end;
$$;

create function _m065.slot(p_eng uuid, p_at timestamptz) returns uuid language sql as $$
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (p_eng, p_at, p_at + interval '30 minutes', screening_v2.phone_ist_date(p_at), 'scheduled', 'hr_manual',
          md5('m065:owner')::uuid, _m065.at(-1), _m065.at(-1))
  returning id;
$$;

-- A person in prior state E A S R N O on number p_n, at day 0. Returns the engagement that exists before
-- the inbound call (for N and O the closed one).
create function _m065.prior(p_l text, p_n integer) returns uuid language plpgsql as $$
declare e uuid; a uuid; k text := lower(p_l) || p_n;
begin
  if p_l = 'E' then
    return _m065.fx(k, 'eligible', p_n);
  elsif p_l = 'A' then
    e := _m065.fx(k, 'eligible', p_n);
    a := _m065.dial(e, 'initial', _m065.at(0, -7200));
    perform _m065.must('A no answer', _m065.post(a, 'call.no_answer', _m065.at(0, -7170)));
    perform _m065.chk('A state', (_m065.eng(e)).state = 'awaiting_retry', _m065.st(e));
  elsif p_l = 'S' then
    e := _m065.fx(k, 'scheduled', p_n, 1, 'callback_booked');
    perform _m065.slot(e, _m065.at(1));
  elsif p_l = 'R' then
    e := _m065.fx(k, 'eligible', p_n);
    a := _m065.dial(e, 'initial', _m065.at(0, -600));
    perform _m065.must('R answered', _m065.post(a, 'call.answered', _m065.at(0, -580)));
    perform _m065.must('R disclosed', _m065.post(a, 'disclosure.delivered', _m065.at(0, -560)));
    perform _m065.bind(e, a, _m065.at(0, -560));
    perform _m065.must('R drop', _m065.post(a, 'sip.participant_left', _m065.at(0, -300), null, 'reconciliation'));
    perform _m065.chk('R state', (_m065.eng(e)).state = 'reconnecting', _m065.st(e));
  elsif p_l = 'N' then
    e := _m065.fx(k, 'abandoned_no_answer', p_n, 1, 'no_answer_budget_exhausted');
  elsif p_l = 'O' then
    e := _m065.fx(k, 'opted_out', p_n, 1, 'candidate_opt_out');
  end if;
  return e;
end;
$$;

-- The inbound call of prior state p_l at day 0; optionally answered 5 s later.
create function _m065.ring(p_l text, p_n integer, p_answer boolean default false) returns uuid language plpgsql as $$
declare r jsonb;
begin
  r := _m065.ans(p_l || p_n, _m065.phone(p_n), _m065.at(0));
  perform _m065.chk('ring ' || p_l, r->>'route' = 'bot' and r->>'attempt_id' is not null, r::text);
  if p_answer then
    perform _m065.must('answered', _m065.post((r->>'attempt_id')::uuid, 'call.answered', _m065.at(0, 5)));
    -- On an inbound call the worker posts classify.human straight after the answer, before any speech.
    perform _m065.must('human', _m065.post((r->>'attempt_id')::uuid, 'classify.human', _m065.at(0, 5)));
    perform _m065.chk('human state', (_m065.att((r->>'attempt_id')::uuid)).state = 'human');
  end if;
  return (r->>'attempt_id')::uuid;
end;
$$;

-- One call at a time: the calls of earlier cases are over before the next one rings.
create function _m065.ring1(p_l text, p_n integer, p_answer boolean default false) returns uuid language plpgsql as $$
begin
  update screening_v2.phone_call_attempts set state = 'ended', ended_at = _m065.at(0, 1), lease_token = null, lease_owner = null
   where kind = 'inbound' and state in ('admitted','ringing','answered_unclassified','human','machine');
  return _m065.ring(p_l, p_n, p_answer);
end;
$$;
-- ═══ helpers of this file ═══════════════════════════════════════════════════════════════════
-- The person of prior state p_l rings and never reaches the bot; returns the engagement of that call.
create function _m065.failed(p_l text, p_n integer, p_reason text default 'worker_no_join') returns uuid language plpgsql as $$
declare a uuid; r jsonb;
begin
  perform _m065.prior(p_l, p_n);
  a := _m065.ring1(p_l, p_n);
  r := screening_v2.end_phone_inbound_attempt_for_call(_m065.cu(p_l || p_n), p_reason, _m065.at(0, 20));
  perform _m065.chk('failed bridge', r->>'status' = 'ended', r::text);
  return (_m065.att(a)).engagement_id;
end;
$$;
create function _m065.key(p_call text, p_key text, p_n integer, p_secs numeric) returns jsonb language sql as $$
  select screening_v2.phone_callback_digits(_m065.cu(p_call), p_key, _m065.phone(p_n), _m065.at(0, p_secs)); $$;
create function _m065.hang(p_call text, p_secs numeric) returns text language sql as $$
  select screening_v2.phone_callback_hangup(_m065.cu(p_call), 30, _m065.at(0, p_secs)); $$;
create function _m065.dnc(p_eng uuid) returns void language sql as $$
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  select c.id, screening_v2.sha256_hex(c.phone_e164), 'candidate_opt_out', 'candidate'
    from screening_v2.candidates c where c.id = (_m065.eng(p_eng)).candidate_id on conflict do nothing; $$;
create function _m065.book(p_eng uuid, p_src text, p_at timestamptz) returns jsonb language sql as $$
  select screening_v2.schedule_phone_appointment(p_eng, p_at, p_at + interval '30 minutes', p_src, null, null, _m065.at(0, 60)); $$;
create function _m065.live_slots(p_eng uuid) returns bigint language sql stable as $$
  select count(*) from screening_v2.phone_appointments where engagement_id = p_eng and status in ('scheduled','confirmed'); $$;

-- Offered by any read of the dialler, at a moment.
create function _m065.offered(p_eng uuid, p_secs numeric) returns boolean language sql as $$
  select exists (select 1 from screening_v2.list_phone_callback_due(_m065.at(0, p_secs), 5, 60, false) d where d.id = p_eng)
      or exists (select 1 from screening_v2.list_phone_wa_tap_due(_m065.at(0, p_secs), 5, 60, false) d where d.id = p_eng)
      or exists (select 1 from screening_v2.list_phone_due(_m065.at(0, p_secs), 200, 60, p_eng, false) d where d.id = p_eng); $$;

-- ═══ H. The hang-up and the outcome ═════════════════════════════════════════════════════════
do $$
declare e uuid; a uuid; v text; r jsonb; i screening_v2.phone_inbound_calls; l text; before text; k integer := 100;
begin
  -- Hung up before the bridge: everything goes back, the row says so; a second hang-up changes nothing.
  foreach l in array array['E','A','S','R'] loop
    k := k + 1;
    e := _m065.prior(l, k); before := (_m065.eng(e)).state;
    a := _m065.ring1(l, k);
    v := _m065.hang(l || k, 12);
    i := _m065.row(l || k);
    perform _m065.chk('H left ' || l, v = 'ok' and i.outcome = 'caller_left' and i.route = 'bot' and i.step = 'done' and i.ended_at = _m065.at(0, 12), to_jsonb(i)::text);
    perform _m065.chk('H left restored ' || l, (_m065.eng(e)).state = before and (_m065.att(a)).state = 'abandoned', _m065.st(e));
    v := _m065.hang(l || k, 40);
    perform _m065.chk('H left twice ' || l, (_m065.row(l || k)).outcome = 'caller_left' and (_m065.row(l || k)).ended_at = _m065.at(0, 12));
  end loop;
  -- The API ended the attempt first, with the same reason: the same outcome.
  e := _m065.prior('E', 110); a := _m065.ring1('E', 110);
  perform screening_v2.end_phone_inbound_attempt_for_call(_m065.cu('E110'), 'caller_left', _m065.at(0, 10));
  perform _m065.hang('E110', 11);
  perform _m065.chk('H left, ended first', (_m065.row('E110')).outcome = 'caller_left' and (_m065.row('E110')).route = 'bot', to_jsonb(_m065.row('E110'))::text);
  -- A real call, in both orders of the two callbacks.
  e := _m065.prior('E', 111); a := _m065.ring1('E', 111, true);
  perform _m065.hang('E111', 300);
  perform _m065.chk('H bridged by hang-up', (_m065.row('E111')).outcome = 'bridged' and (_m065.att(a)).state = 'human', to_jsonb(_m065.row('E111'))::text);
  r := screening_v2.phone_inbound_mark_bridged(_m065.cu('E111'), _m065.at(0, 301));
  perform _m065.chk('H then the result', r->>'status' = 'ok' and (_m065.row('E111')).updated_at = _m065.at(0, 300), r::text);
  e := _m065.prior('E', 112); a := _m065.ring1('E', 112, true);
  r := screening_v2.phone_inbound_mark_bridged(_m065.cu('E112'), _m065.at(0, 200));
  perform _m065.chk('H result first', r->>'status' = 'ok' and (_m065.row('E112')).outcome = 'bridged' and (_m065.row('E112')).step = 'done', r::text);
  r := screening_v2.phone_inbound_mark_bridged(_m065.cu('E112'), _m065.at(0, 201));
  perform _m065.chk('H result twice', r->>'status' = 'ok' and (_m065.row('E112')).updated_at = _m065.at(0, 200));
  perform _m065.hang('E112', 205);
  perform _m065.chk('H then the hang-up', (_m065.row('E112')).outcome = 'bridged' and (_m065.row('E112')).ended_at = _m065.at(0, 205));
  -- Not answered: never `bridged`.
  e := _m065.prior('E', 113); a := _m065.ring1('E', 113);
  r := screening_v2.phone_inbound_mark_bridged(_m065.cu('E113'), _m065.at(0, 5));
  perform _m065.chk('H not answered', r->>'status' = 'not_answered' and (_m065.row('E113')).outcome is null, r::text);
  perform _m065.chk('H unknown call', (screening_v2.phone_inbound_mark_bridged(_m065.cu('nobody')))->>'status' = 'not_found');
  -- The switch does not matter once a call is under way.
  update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
  perform _m065.hang('E113', 9);
  update screening_v2.phone_dial_rules set inbound_bot_on = true where id;
  perform _m065.chk('H switch off', (_m065.row('E113')).outcome = 'caller_left' and (_m065.eng(e)).state = 'eligible', _m065.st(e));
  -- After another fallback the caller heard the message: today's outcome.
  e := _m065.failed('E', 114);
  perform _m065.hang('E114', 50);
  perform _m065.chk('H after a fallback', (_m065.row('E114')).outcome = 'no_key' and (_m065.row('E114')).route = 'recorded' and (_m065.row('E114')).bot_fallback = 'worker_no_join');
  -- The report names both.
  r := screening_v2.phone_callback_report(screening_v2.phone_ist_date(_m065.at(0)), screening_v2.phone_ist_date(_m065.at(0)));
  perform _m065.chk('H report', (select sum((d->'outcomes'->>'bridged')::int) from jsonb_array_elements(r->'days') d) = 2
    and (select sum((d->'outcomes'->>'caller_left')::int) from jsonb_array_elements(r->'days') d) = 6, r::text);
end;
$$;

-- ═══ L. The bot is lost in the middle of the conversation ═══════════════════════════════════
do $$
declare e uuid; a uuid; r jsonb; v text; i screening_v2.phone_inbound_calls; l text; k integer := 600; w integer;
begin
  foreach l in array array['E','A','S','R','N'] loop
    for w in 1..3 loop   -- the attempt of the dead bot: 1 still holds its lease, 2 swept first, 3 its leg left before the keys
      k := k + 1;
      perform _m065.prior(l, k); a := _m065.ring1(l, k, true); e := (_m065.att(a)).engagement_id;
      perform _m065.must('L disclosed', _m065.post(a, 'disclosure.delivered', _m065.at(0, 20)));
      if (_m065.eng(e)).session_id is null then perform _m065.bind(e, a, _m065.at(0, 20)); end if;
      -- Long after the 180 seconds of the answer.
      perform _m065.chk('L stale before ' || l, (_m065.key(l || k, '9', k, 400))->>'status' = 'stale');
      if w = 2 then
        perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 1200));
        perform _m065.chk('L swept ' || l, (_m065.att(a)).state in ('ended','abandoned'), to_jsonb(_m065.att(a))::text);
      end if;
      r := screening_v2.phone_inbound_bot_lost(_m065.cu(l || k), _m065.at(0, 1201)); i := _m065.row(l || k);
      perform _m065.chk('L lost ' || l, r = '{"status":"ok"}' and i.step = 'greeted' and i.outcome is null and i.greeted_at = _m065.at(0, 1201) and i.route = 'bot', to_jsonb(i)::text);
      r := screening_v2.phone_inbound_mark_bridged(_m065.cu(l || k), _m065.at(0, 1202));
      perform _m065.chk('L a late result keeps the keys ' || l, r->>'status' = 'ok' and (_m065.row(l || k)).step = 'greeted');
      if w = 3 then perform _m065.must('L left', _m065.post(a, 'sip.participant_left', _m065.at(0, 1203), null, 'reconciliation')); end if;
      r := _m065.key(l || k, '9', k, 1210);
      perform _m065.chk('L 9 once ' || l, r->>'say' = 'confirm9', r::text);
      perform _m065.chk('L lost again ' || l, screening_v2.phone_inbound_bot_lost(_m065.cu(l || k), _m065.at(0, 1211)) = '{"status":"ok"}' and (_m065.row(l || k)).step = 'confirm_9');
      r := _m065.key(l || k, '9', k, 1215);
      perform _m065.chk('L 9 twice ' || l, r->>'outcome' = 'opted_out' and exists (select 1 from screening_v2.phone_suppressions x
        where x.candidate_id = (_m065.eng(e)).candidate_id and x.phone_sha256 = screening_v2.sha256_hex(_m065.phone(k))), r::text);
      perform _m065.chk('L one row on the list ' || l || w, (select count(*) from screening_v2.phone_suppressions x
        where x.candidate_id = (_m065.eng(e)).candidate_id or x.phone_sha256 = screening_v2.sha256_hex(_m065.phone(k))) = 1);
      -- Whatever happens to the dead call next, nothing dials this person again.
      perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 1800));
      perform _m065.post(a, 'sip.participant_left', _m065.at(0, 1801), null, 'reconciliation');
      for h in 0..4 loop
        perform _m065.chk('L no dial after 9 ' || l || w, not exists (select 1 from screening_v2.list_phone_due(_m065.at(h, 7200), 200, 60, e, false) d where d.id = e), _m065.st(e));
        foreach v in array array['initial','no_answer_retry','reconnect','scheduled'] loop
          r := screening_v2.admit_phone_attempt(e, v, 'm065-out', 180, _m065.at(h, 7200));
          perform _m065.chk('L no admission after 9 ' || l || w || v, r->>'status' <> 'ok', r::text || _m065.st(e));
        end loop;
      end loop;
      perform _m065.hang(l || k, 1220);
      perform _m065.chk('L the outcome stays ' || l, (_m065.row(l || k)).outcome = 'opted_out');
    end loop;
  end loop;

  -- 1 while the attempt is still live: "in a call", nothing is stamped; the reconnect is the only dial.
  for w in 1..2 loop
    k := k + 1;
    perform _m065.prior('E', k); a := _m065.ring1('E', k, true); e := (_m065.att(a)).engagement_id;
    perform _m065.must('L disclosed', _m065.post(a, 'disclosure.delivered', _m065.at(0, 20)));
    perform _m065.bind(e, a, _m065.at(0, 20));
    if w = 2 then perform _m065.must('L dropped', _m065.post(a, 'sip.participant_left', _m065.at(0, 55), null, 'reconciliation')); end if;
    perform screening_v2.phone_inbound_bot_lost(_m065.cu('E' || k), _m065.at(0, 60));
    r := _m065.key('E' || k, '1', k, 70); i := _m065.row('E' || k);
    perform _m065.chk('L 1', r->>'say' = 'press1' and i.outcome = 'in_call' and i.callback_engagement_id is null and i.step = 'done', r::text || _m065.st(e));
    if w = 1 then perform _m065.must('L dropped', _m065.post(a, 'sip.participant_left', _m065.at(0, 80), null, 'reconciliation')); end if;
    perform _m065.chk('L reconnecting', (_m065.eng(e)).state = 'reconnecting', _m065.st(e));
    perform _m065.chk('L no call-back beside it', not exists (select 1 from screening_v2.list_phone_callback_due(_m065.at(0, 300), 5, 60, false) d where d.id = e));
    r := screening_v2.admit_phone_attempt(e, 'reconnect', 'm065-out', 180, _m065.at(0, 300));
    perform _m065.chk('L one reconnect', r->>'status' = 'ok', r::text);
    r := screening_v2.admit_phone_attempt(e, 'reconnect', 'm065-out', 180, _m065.at(0, 301));
    perform _m065.chk('L not two', r->>'status' <> 'ok', r::text);
  end loop;

  -- The bot is lost before the consent line on a cycle only this call opened, then 1. Whatever comes first, the
  -- person is called once: the marker goes with the press.
  -- KNOWN LIMIT, accepted: a 1 pressed BEFORE the attempt has ended is answered `in_call`. The person is still
  -- called exactly once, but at the next opening and not within minutes. Normally the caller's leg has left
  -- while the recorded message plays, and then the press is stamped at once ('left,key').
  foreach v in array array['left,key','key,left','key,sweep'] loop
    k := k + 1;
    perform _m065.prior('N', k); a := _m065.ring1('N', k, true); e := (_m065.att(a)).engagement_id;
    perform screening_v2.phone_inbound_bot_lost(_m065.cu('N' || k), _m065.at(0, 60));
    perform _m065.chk('L marked ' || v, (_m065.eng(e)).inbound_only, _m065.st(e));
    if v = 'left,key' then perform _m065.must('L left', _m065.post(a, 'sip.participant_left', _m065.at(0, 65), null, 'reconciliation')); end if;
    r := _m065.key('N' || k, '1', k, 70);
    perform _m065.chk('L the marker goes ' || v, r->>'outcome' = case when v = 'left,key' then 'stamped' else 'in_call' end and not (_m065.eng(e)).inbound_only, r::text || _m065.st(e));
    if v = 'key,left' then perform _m065.must('L left', _m065.post(a, 'sip.participant_left', _m065.at(0, 80), null, 'reconciliation')); end if;
    if v = 'key,sweep' then perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 1200)); end if;
    -- Before consent a leg that leaves waits for the next opening, as after any early hang-up on a call of ours.
    perform _m065.chk('L waits for a dial ' || v, (_m065.eng(e)).state = 'eligible' and (_m065.eng(e)).state_reason is distinct from 'inbound_waiting'
      and (_m065.eng(e)).next_eligible_at is not distinct from case v when 'left,key' then _m065.at(0, 70) when 'key,left' then _m065.at(1, -7200) else (_m065.eng(e)).next_eligible_at end, _m065.st(e));
    perform _m065.chk('L offered ' || v, _m065.offered(e, 24 * 3600), _m065.st(e));
    raise notice 'm065 L %: %', v, _m065.st(e);
    r := screening_v2.admit_phone_attempt(e, 'initial', 'm065-out', 180, _m065.at(1));
    perform _m065.chk('L one dial ' || v, r->>'status' = 'ok', r::text);
    perform _m065.chk('L not two ' || v, (screening_v2.admit_phone_attempt(e, 'initial', 'm065-out', 180, _m065.at(1, 1)))->>'status' <> 'ok' and not _m065.offered(e, 24 * 3600 + 1));
  end loop;
  -- The sweep has already ended the attempt of a worker that was silent for long, then the bot is reported lost
  -- and they press 1: the hold to the next opening stays, the marker goes, one call.
  k := k + 1;
  perform _m065.prior('N', k); a := _m065.ring1('N', k, true); e := (_m065.att(a)).engagement_id;
  perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 1190));
  perform screening_v2.phone_inbound_bot_lost(_m065.cu('N' || k), _m065.at(0, 1195));
  perform _m065.chk('L swept first', (_m065.att(a)).state = 'abandoned' and (_m065.eng(e)).inbound_only, _m065.st(e));
  r := _m065.key('N' || k, '1', k, 1210);
  perform _m065.chk('L sweep,key', r->>'outcome' = 'soon' and not (_m065.eng(e)).inbound_only
    and (_m065.eng(e)).next_eligible_at = _m065.at(1, -7200) and _m065.offered(e, 24 * 3600), r::text || _m065.st(e));
  r := screening_v2.admit_phone_attempt(e, 'initial', 'm065-out', 180, _m065.at(1));
  perform _m065.chk('L sweep,key one dial', r->>'status' = 'ok', r::text);
  perform _m065.chk('L sweep,key not two', (screening_v2.admit_phone_attempt(e, 'initial', 'm065-out', 180, _m065.at(1, 1)))->>'status' <> 'ok');
  -- Not for somebody on the list, and not after "wrong person".
  k := k + 1; perform _m065.prior('O', k); a := _m065.ring1('O', k, true); e := (_m065.att(a)).engagement_id;
  perform screening_v2.phone_inbound_bot_lost(_m065.cu('O' || k), _m065.at(0, 60)); perform _m065.key('O' || k, '1', k, 70);
  perform _m065.chk('L on the list', (_m065.eng(e)).inbound_only, _m065.st(e));
  -- No lost bot: "in a call", and the marker stays.
  k := k + 1; perform _m065.prior('N', k); a := _m065.ring1('N', k, true); e := (_m065.att(a)).engagement_id;
  perform _m065.chk('L the bot is alive', (_m065.key('N' || k, '1', k, 70))->>'outcome' = 'in_call' and (_m065.eng(e)).inbound_only);

  -- No key: a conversation took place. A 9 that was not confirmed: cancelled, as today.
  k := k + 1; perform _m065.prior('E', k); a := _m065.ring1('E', k, true);
  perform screening_v2.phone_inbound_bot_lost(_m065.cu('E' || k), _m065.at(0, 60)); perform _m065.hang('E' || k, 90);
  perform _m065.chk('L no key', (_m065.row('E' || k)).outcome = 'bridged' and (_m065.row('E' || k)).bot_fallback = 'bot_lost');
  perform _m065.chk('L stale after the hang-up', (_m065.key('E' || k, '1', k, 95))->>'status' = 'stale');
  k := k + 1; perform _m065.prior('E', k); a := _m065.ring1('E', k, true);
  perform screening_v2.phone_inbound_bot_lost(_m065.cu('E' || k), _m065.at(0, 60)); perform _m065.key('E' || k, '9', k, 65); perform _m065.hang('E' || k, 70);
  perform _m065.chk('L 9 not confirmed', (_m065.row('E' || k)).outcome = 'opt_out_cancelled');
  -- Ended normally, never answered, no such call, a recorded message: nothing changes.
  k := k + 1; perform _m065.prior('E', k); a := _m065.ring1('E', k, true);
  perform screening_v2.phone_inbound_mark_bridged(_m065.cu('E' || k), _m065.at(0, 60)); i := _m065.row('E' || k);
  perform _m065.chk('L ended normally', screening_v2.phone_inbound_bot_lost(_m065.cu('E' || k), _m065.at(0, 61)) = '{"status":"not_found"}' and _m065.row('E' || k) is not distinct from i);
  k := k + 1; perform _m065.prior('E', k); a := _m065.ring1('E', k); i := _m065.row('E' || k);
  perform _m065.chk('L not answered', screening_v2.phone_inbound_bot_lost(_m065.cu('E' || k), _m065.at(0, 3)) = '{"status":"not_found"}' and _m065.row('E' || k) is not distinct from i);
  perform screening_v2.end_phone_inbound_attempt_for_call(_m065.cu('E' || k), 'worker_no_join', _m065.at(0, 8)); i := _m065.row('E' || k);
  perform _m065.chk('L recorded', screening_v2.phone_inbound_bot_lost(_m065.cu('E' || k), _m065.at(0, 9)) = '{"status":"not_found"}' and _m065.row('E' || k) is not distinct from i);
  perform _m065.chk('L nobody', screening_v2.phone_inbound_bot_lost(_m065.cu('nobody'), _m065.at(0)) = '{"status":"not_found"}');
end;
$$;

-- ═══ K. The keys after a failed bridge ══════════════════════════════════════════════════════
do $$
declare e uuid; a uuid; r jsonb;
begin
  e := _m065.prior('E', 130); a := _m065.ring1('E', 130);
  perform screening_v2.end_phone_inbound_attempt_for_call(_m065.cu('E130'), 'worker_no_join', _m065.at(0, 100));
  r := _m065.key('E130', '5', 130, 270);
  perform _m065.chk('K 170 s after the message began', r->>'status' = 'ok', r::text);
  e := _m065.prior('E', 131); a := _m065.ring1('E', 131);
  perform screening_v2.end_phone_inbound_attempt_for_call(_m065.cu('E131'), 'worker_no_join', _m065.at(0, 100));
  perform _m065.chk('K 180 s after it', (_m065.key('E131', '1', 131, 280))->>'status' = 'stale');
end;
$$;

-- ═══ P. Press 1 on a cycle an inbound call opened ═══════════════════════════════════════════
do $$
declare e uuid; r jsonb;
begin
  e := _m065.failed('N', 140);
  perform _m065.chk('P marked', (_m065.eng(e)).inbound_only and not screening_v2.phone_due_row_dialable(e, _m065.at(0, 3600)));
  r := _m065.key('N140', '1', 140, 40);
  perform _m065.chk('P honoured', r->>'outcome' = 'stamped' and not (_m065.eng(e)).inbound_only, r::text || _m065.st(e));
  -- Honoured at once; the dial waits until the message is over: the end of the two minutes, not the press.
  perform _m065.chk('P not while they listen', (_m065.eng(e)).next_eligible_at = _m065.at(0, 140) and not _m065.offered(e, 139) and _m065.offered(e, 141), _m065.st(e));
  r := screening_v2.admit_phone_attempt(e, 'initial', 'm065-out', 180, _m065.at(0, 139));
  perform _m065.chk('P no admission while they listen', r->>'status' = 'not_yet_eligible', r::text);
  r := screening_v2.admit_phone_attempt(e, 'initial', 'm065-out', 180, _m065.at(0, 141));
  perform _m065.chk('P dialled then', r->>'status' = 'ok', r::text);
  -- Pressed at the end of the two minutes: the closing words still get their time.
  e := _m065.failed('N', 147); r := _m065.key('N147', '1', 147, 135);
  perform _m065.chk('P a late press', r->>'outcome' = 'stamped' and not _m065.offered(e, 154) and _m065.offered(e, 155), r::text || _m065.st(e));
  e := _m065.failed('N', 148); r := _m065.key('N148', '1', 148, 150);
  perform _m065.chk('P after the wait: twenty seconds too', r->>'outcome' = 'stamped' and not _m065.offered(e, 169) and _m065.offered(e, 170), r::text || _m065.st(e));
  -- Without a press nothing ends or uses the wait: no read of ours clears the marker.
  e := _m065.failed('N', 149);
  perform _m065.chk('P nobody asked', not _m065.offered(e, 141) and not _m065.offered(e, 90000) and (_m065.eng(e)).inbound_only);
  -- The two minutes after a failed bridge do not hold a request back; any other wait does.
  e := _m065.failed('E', 144);
  perform _m065.chk('P ordinary screening waits', (_m065.eng(e)).next_eligible_at = _m065.at(0, 140) and not screening_v2.phone_due_row_dialable(e, _m065.at(0, 41)));
  r := _m065.key('E144', '1', 144, 40);
  perform _m065.chk('P ordinary screening', r->>'outcome' = 'stamped' and not _m065.offered(e, 139) and _m065.offered(e, 141), r::text || _m065.st(e));
  e := _m065.failed('A', 145);
  r := _m065.key('A145', '1', 145, 40);
  perform _m065.chk('P retry', r->>'outcome' = 'stamped' and not _m065.offered(e, 139) and _m065.offered(e, 141), r::text || _m065.st(e));
  perform _m065.prior('E', 146); update screening_v2.phone_engagements set next_eligible_at = _m065.at(0, 200), updated_at = _m065.at(-1) where id = (select id from screening_v2.phone_engagements where candidate_id = (select id from screening_v2.candidates where phone_e164 = _m065.phone(146)));
  perform _m065.ring1('E', 146); perform screening_v2.end_phone_inbound_attempt_for_call(_m065.cu('E146'), 'worker_no_join', _m065.at(0, 20));
  r := _m065.key('E146', '1', 146, 40);
  perform _m065.chk('P a hold of another path stays', r->>'outcome' = 'soon', r::text);
  -- Somebody else moved the time after our end of the call: their wait stays. Also an attempt of ours that came later.
  e := _m065.failed('E', 137);
  update screening_v2.phone_engagements set next_eligible_at = _m065.at(0, 141) where id = e;
  perform _m065.chk('P moved later', (_m065.key('E137', '1', 137, 40))->>'outcome' = 'soon' and (_m065.eng(e)).next_eligible_at = _m065.at(0, 141));
  e := _m065.failed('E', 138);
  insert into screening_v2.phone_call_attempts (engagement_id, attempt_seq, epoch, prior_engagement_state, kind, state, abandon_reason, ist_date, admitted_at, ended_at)
  select engagement_id, attempt_seq + 1, epoch + 1, 'eligible', 'initial', 'abandoned', 'infra_deferred', ist_date, _m065.at(0, 25), _m065.at(0, 26)
    from screening_v2.phone_call_attempts where engagement_id = e order by attempt_seq desc limit 1;
  perform _m065.chk('P a later attempt of ours', (_m065.key('E138', '1', 138, 40))->>'outcome' = 'soon');
  -- A refused press leaves the marker.
  e := _m065.failed('N', 141);
  update screening_v2.ashby_job_mappings set status = 'paused' where id = md5('m065:map:1')::uuid;
  r := _m065.key('N141', '1', 141, 40);
  update screening_v2.ashby_job_mappings set status = 'enabled' where id = md5('m065:map:1')::uuid;
  perform _m065.chk('P refused, marker stays', r->>'outcome' = 'soon' and (_m065.eng(e)).inbound_only, r::text || _m065.st(e));
  perform _m065.chk('P never dialled', not screening_v2.phone_due_row_dialable(e, _m065.at(1)));
  -- A do-not-call person, and "wrong person" on the last inbound call.
  e := _m065.failed('O', 142);
  r := _m065.key('O142', '1', 142, 40);
  perform _m065.chk('P do-not-call', r->>'outcome' = 'closed' and (_m065.eng(e)).inbound_only, r::text);
  e := _m065.failed('N', 143);
  update screening_v2.phone_call_attempts set inbound_note = 'wrong_person' where engagement_id = e and kind = 'inbound';
  r := _m065.key('N143', '1', 143, 40);
  perform _m065.chk('P wrong person', r->>'outcome' = 'closed' and (_m065.eng(e)).inbound_only, r::text);
end;
$$;

-- ═══ B. Bookings ════════════════════════════════════════════════════════════════════════════
do $$
declare e uuid; a uuid; r jsonb; d timestamptz := _m065.at(1, 3600);
begin
  e := _m065.failed('N', 150);
  r := _m065.book(e, 'candidate_whatsapp', _m065.at(1, 11 * 3600));
  perform _m065.chk('B refused slot, marker stays', r->>'status' <> 'ok' and (_m065.eng(e)).inbound_only, r::text);
  r := _m065.book(e, 'candidate_whatsapp', d);
  perform _m065.chk('B honoured', r->>'status' = 'ok' and not (_m065.eng(e)).inbound_only and (_m065.eng(e)).state = 'scheduled', r::text);
  perform _m065.chk('B dialable at its time', screening_v2.phone_due_row_dialable(e, d + interval '1 second'), _m065.st(e));
  r := screening_v2.admit_phone_attempt(e, 'scheduled', 'm065-out', 180, d + interval '2 seconds');
  perform _m065.chk('B admitted', r->>'status' = 'ok', r::text);
  e := _m065.failed('O', 151);
  r := _m065.book(e, 'hr_manual', d);
  perform _m065.chk('B do-not-call', r = '{"status":"engagement_terminal","state":"opted_out"}'::jsonb and _m065.live_slots(e) = 0 and (_m065.eng(e)).inbound_only, r::text);
  e := _m065.failed('N', 152);
  update screening_v2.phone_call_attempts set inbound_note = 'wrong_person' where engagement_id = e and kind = 'inbound';
  r := _m065.book(e, 'candidate_whatsapp', d);
  perform _m065.chk('B wrong person', r->>'status' = 'engagement_terminal' and r->>'state' = (_m065.eng(e)).state and _m065.live_slots(e) = 0, r::text);
  r := _m065.book(e, 'hr_manual', d);
  perform _m065.chk('B the team may', r->>'status' = 'ok' and not (_m065.eng(e)).inbound_only, r::text);
  -- On an ordinary screening nothing changes, on the list or not.
  e := _m065.fx('ordinary', 'eligible', 153); perform _m065.dnc(e);
  r := _m065.book(e, 'hr_manual', d);
  perform _m065.chk('B ordinary screening', r->>'status' = 'ok', r::text);
end;
$$;

-- ═══ V. A booking confirmed on the call ═════════════════════════════════════════════════════
do $$
declare e uuid; a uuid; r jsonb; s uuid; d timestamptz := _m065.at(1, 3600);
begin
  perform _m065.prior('N', 160); a := _m065.ring1('N', 160, true); e := (_m065.att(a)).engagement_id;
  r := screening_v2.confirm_candidate_voice_callback(a, _m065.at(1, 11 * 3600), _m065.at(0, 40));
  perform _m065.chk('V refused, marker stays', r->>'status' = 'window_closed' and (_m065.eng(e)).inbound_only and (_m065.att(a)).state = 'human', r::text);
  r := screening_v2.confirm_candidate_voice_callback(a, d, _m065.at(0, 41));
  perform _m065.chk('V honoured', r->>'status' = 'ok' and not (_m065.eng(e)).inbound_only and (_m065.eng(e)).state = 'scheduled', r::text || _m065.st(e));
  perform _m065.chk('V dialable', screening_v2.phone_due_row_dialable(e, d + interval '1 second'), _m065.st(e));
  r := screening_v2.admit_phone_attempt(e, 'scheduled', 'm065-out', 180, d + interval '2 seconds');
  perform _m065.chk('V admitted', r->>'status' = 'ok', r::text);
  -- On the list: on a marked cycle, and on an ordinary screening with a slot of its own.
  perform _m065.prior('O', 161); a := _m065.ring1('O', 161, true); e := (_m065.att(a)).engagement_id;
  r := screening_v2.confirm_candidate_voice_callback(a, d, _m065.at(0, 41));
  perform _m065.chk('V do-not-call, marked', r = '{"status":"engagement_terminal","state":"opted_out"}'::jsonb and _m065.live_slots(e) = 0 and (_m065.att(a)).state = 'human', r::text);
  e := _m065.prior('S', 162); a := _m065.ring1('S', 162, true); perform _m065.dnc(e);
  r := screening_v2.confirm_candidate_voice_callback(a, _m065.at(2), _m065.at(0, 41));
  perform _m065.chk('V do-not-call, ordinary', r->>'state' = 'opted_out' and _m065.live_slots(e) = 1 and (_m065.att(a)).state = 'human'
    and not exists (select 1 from screening_v2.phone_appointments p where p.engagement_id = e and p.status = 'superseded'), r::text);
  -- The same person on a call of ours: as today.
  e := _m065.fx('outv', 'eligible', 163); a := _m065.dial(e, 'initial', _m065.at(0)); perform _m065.dnc(e);
  perform _m065.must('V out answered', _m065.post(a, 'call.answered', _m065.at(0, 9)));
  r := screening_v2.confirm_candidate_voice_callback(a, d, _m065.at(0, 41));
  perform _m065.chk('V outbound as today', r->>'status' = 'ok', r::text);
end;
$$;

-- ═══ R. The team asks for another round ═════════════════════════════════════════════════════
do $$
declare e uuid; r jsonb; c uuid; n bigint;
begin
  e := _m065.failed('N', 170); c := (_m065.eng(e)).candidate_id;
  select count(*) into n from screening_v2.phone_rescreen_requests where candidate_id = c;
  r := screening_v2.request_phone_rescreen(c, 'incomplete_screening', 'm065r1', 'hr_manual', md5('m065:owner')::uuid, _m065.at(0, 90));
  perform _m065.chk('R converted', r->>'status' = 'ok' and (r->>'engagement_id')::uuid = e and not (_m065.eng(e)).inbound_only, r::text);
  perform _m065.chk('R no new request row', (select count(*) from screening_v2.phone_rescreen_requests where candidate_id = c) = n);
  perform _m065.chk('R audit', exists (select 1 from screening_v2.audit_events x where x.target_id = e::text and x.metadata @> '{"converted_inbound_only": true}'));
  r := screening_v2.request_phone_rescreen(c, 'incomplete_screening', 'm065r2', 'hr_manual', md5('m065:owner')::uuid, _m065.at(0, 95));
  perform _m065.chk('R again', r->>'status' = 'active_cycle', r::text);
  e := _m065.failed('O', 171);
  r := screening_v2.request_phone_rescreen((_m065.eng(e)).candidate_id, 'incomplete_screening', 'm065r3', 'hr_manual', md5('m065:owner')::uuid, _m065.at(0, 90));
  perform _m065.chk('R do-not-call', r->>'status' = 'opted_out' and (_m065.eng(e)).inbound_only, r::text);
end;
$$;

-- ═══ T. The WhatsApp tap ════════════════════════════════════════════════════════════════════
create function _m065.thread(p_eng uuid, p_lane text default 'warm') returns uuid language sql as $$
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
                                             last_outbound_at, last_activity_at, created_at, updated_at)
  select e.application_link_id, e.candidate_id, p_lane, screening_v2.sha256_hex(c.phone_e164), _m065.at(-1), _m065.at(-1), _m065.at(-1), _m065.at(-1)
    from screening_v2.phone_engagements e join screening_v2.candidates c on c.id = e.candidate_id where e.id = p_eng
  returning id; $$;
do $$
declare e uuid; t uuid; v text;
begin
  e := _m065.failed('N', 200); t := _m065.thread(e);
  v := screening_v2.whatsapp_tap_press(t, _m065.at(0, 40));
  perform _m065.chk('T honoured', v = 'stamped' and not (_m065.eng(e)).inbound_only
    and (_m065.eng(e)).next_eligible_at = _m065.at(0, 140) and not screening_v2.phone_due_row_dialable(e, _m065.at(0, 139)), v || _m065.st(e));
  perform _m065.chk('T dialable then', screening_v2.phone_due_row_dialable(e, _m065.at(0, 141)), _m065.st(e));
  e := _m065.failed('E', 201); t := _m065.thread(e);
  v := screening_v2.whatsapp_tap_press(t, _m065.at(0, 40));
  perform _m065.chk('T ordinary screening', v = 'stamped' and (_m065.eng(e)).next_eligible_at = _m065.at(0, 140), v || _m065.st(e));
  e := _m065.failed('N', 202); t := _m065.thread(e);
  update screening_v2.ashby_job_mappings set status = 'paused' where id = md5('m065:map:1')::uuid;
  v := screening_v2.whatsapp_tap_press(t, _m065.at(0, 40));
  update screening_v2.ashby_job_mappings set status = 'enabled' where id = md5('m065:map:1')::uuid;
  perform _m065.chk('T refused, marker stays', v = 'soon' and (_m065.eng(e)).inbound_only, v);
  e := _m065.failed('O', 203); t := _m065.thread(e);
  v := screening_v2.whatsapp_tap_press(t, _m065.at(0, 40));
  perform _m065.chk('T do-not-call', v = 'closed' and (_m065.eng(e)).inbound_only, v);
  e := _m065.failed('N', 204); t := _m065.thread(e);
  update screening_v2.phone_call_attempts set inbound_note = 'wrong_person' where engagement_id = e and kind = 'inbound';
  v := screening_v2.whatsapp_tap_press(t, _m065.at(0, 40));
  perform _m065.chk('T wrong person', v = 'closed' and (_m065.eng(e)).inbound_only, v);
end;
$$;

-- ═══ O. A stop request on an inbound call, then a booking ═══════════════════════════════════
-- Every way the request can come, on an ordinary open screening and on a marked one.
do $$
declare e uuid; a uuid; r jsonb; l text; w text; src text; k integer := 209; t uuid; n integer := 0; want text;
  d timestamptz := _m065.at(1, 3600);
begin
  foreach l in array array['E','A','S','R','N'] loop
    foreach w in array array['said','keys after a lost bot','keys after a failed bridge'] loop
      k := k + 1;
      if w = 'keys after a failed bridge' then
        e := _m065.failed(l, k);
      else
        perform _m065.prior(l, k); a := _m065.ring1(l, k, true); e := (_m065.att(a)).engagement_id;
        perform _m065.must('O disclosed', _m065.post(a, 'disclosure.delivered', _m065.at(0, 20)));
        if (_m065.eng(e)).session_id is null then perform _m065.bind(e, a, _m065.at(0, 20)); end if;
      end if;
      if w = 'said' then
        perform _m065.must('O said', _m065.post(a, 'candidate.opt_out', _m065.at(0, 40)));
      else
        if w = 'keys after a lost bot' then perform screening_v2.phone_inbound_bot_lost(_m065.cu(l || k), _m065.at(0, 40)); end if;
        perform _m065.key(l || k, '9', k, 45); r := _m065.key(l || k, '9', k, 50);
        perform _m065.chk('O keys', r->>'outcome' = 'opted_out', r::text);
      end if;
      perform _m065.chk('O listed ' || l || ' ' || w, exists (select 1 from screening_v2.phone_suppressions x
        where x.phone_sha256 = screening_v2.sha256_hex(_m065.phone(k))));
      t := _m065.thread(e);
      perform _m065.chk('O WhatsApp booking ' || l || ' ' || w, screening_v2.whatsapp_book_check(t, d, false, _m065.at(0, 60)) = 'closed');
      -- The booking function itself: refused after a spoken request (the screening closed with it). The keys
      -- write the do-not-call row and leave the screening open, as on today's call-back line, so a booking by
      -- the team is stored as today; it is never dialled.
      foreach src in array array['candidate_whatsapp','candidate_voice','hr_manual','system_deferral'] loop
        r := screening_v2.schedule_phone_appointment(e, d, d + interval '30 minutes', src, null,
          (select version from screening_v2.phone_appointments where engagement_id = e and status in ('scheduled','confirmed')), _m065.at(0, 60));
        want := case when w = 'said' or (_m065.eng(e)).inbound_only then 'engagement_terminal' else 'ok' end;
        perform _m065.chk('O booked ' || l || ' ' || w || ' ' || src, r->>'status' = want, r::text || _m065.st(e));
        n := n + (r->>'status' = 'ok')::integer;
        perform _m065.chk('O never dialled ' || l || w || src,
          (screening_v2.admit_phone_attempt(e, 'scheduled', 'm065-out', 180, d + interval '2 seconds'))->>'status' <> 'ok'
          and not screening_v2.phone_due_row_dialable(e, d + interval '2 seconds'), r::text || _m065.st(e));
      end loop;
      perform _m065.chk('O closed by words ' || l || ' ' || w, w <> 'said' or (_m065.eng(e)).state = 'opted_out', _m065.st(e));
    end loop;
  end loop;
  -- No inbound call at all: a listed number on an open screening answers the team the same today.
  e := _m065.fx('o240', 'eligible', 240);
  perform screening_v2.suppress_candidate_phone((_m065.eng(e)).candidate_id, 'candidate_opt_out', 'candidate', null, _m065.at(0, 50));
  r := screening_v2.schedule_phone_appointment(e, d, d + interval '30 minutes', 'hr_manual', null, null, _m065.at(0, 60));
  perform _m065.chk('O the same without an inbound call', r->>'status' = 'ok', r::text);
  raise notice 'm065 O: % bookings stored', n;
end;
$$;

-- ═══ Y. The limits after a request made a marked cycle normal ═══════════════════════════════
do $$
declare p uuid; e uuid; a uuid; r jsonb; i integer; day integer; n integer := 0;
begin
  p := _m065.fx('n250', 'eligible', 250);
  for i in 1..3 loop
    -- What the retry timer does before each new dial.
    update screening_v2.phone_engagements set state = 'eligible', next_eligible_at = null, updated_at = _m065.at(-12 + i) where id = p and state = 'awaiting_retry';
    r := screening_v2.admit_phone_attempt(p, case when i = 1 then 'initial' else 'no_answer_retry' end, 'm065-out', 180, _m065.at(-12 + i));
    if r->>'status' <> 'ok' then raise notice 'm065 Y %: % %', i, r, _m065.st(p); end if; exit when r->>'status' <> 'ok';
    perform _m065.stamp((r->>'attempt_id')::uuid, _m065.at(-12 + i, 1));
    perform _m065.must('Y no answer', _m065.post((r->>'attempt_id')::uuid, 'call.no_answer', _m065.at(-12 + i, 30)));
  end loop;
  perform _m065.chk('Y closed out', (_m065.eng(p)).terminal_at is not null, _m065.st(p));
  i := screening_v2.phone_engagement_reached_dials(p);
  a := _m065.ring1('n', 250); e := (_m065.att(a)).engagement_id;
  perform screening_v2.end_phone_inbound_attempt_for_call(_m065.cu('n250'), 'worker_no_join', _m065.at(0, 20));
  r := _m065.key('n250', '1', 250, 40);
  perform _m065.chk('Y converted', r->>'outcome' = 'stamped' and e <> p, r::text || _m065.st(e));
  perform _m065.chk('Y the old dials stay with the old cycle', screening_v2.phone_engagement_reached_dials(p) = i and i >= 2
    and screening_v2.phone_engagement_reached_dials(e) = 0 and (_m065.eng(e)).no_answer_limit = 1, i::text);
  -- One unanswered dial ends it, whatever is tried on later days.
  for day in 0..4 loop
    r := screening_v2.admit_phone_attempt(e, 'initial', 'm065-out', 180, _m065.at(day, 200));
    if r->>'status' = 'ok' then
      n := n + 1; perform _m065.stamp((r->>'attempt_id')::uuid, _m065.at(day, 201));
      perform _m065.must('Y no answer 2', _m065.post((r->>'attempt_id')::uuid, 'call.no_answer', _m065.at(day, 230)));
    end if;
    update screening_v2.phone_engagements set state = 'eligible', next_eligible_at = null, updated_at = _m065.at(day, 3000) where id = e and state = 'awaiting_retry';
    r := screening_v2.admit_phone_attempt(e, 'no_answer_retry', 'm065-out', 180, _m065.at(day, 4000));
    if r->>'status' = 'ok' then n := n + 1; end if;
  end loop;
  perform _m065.chk('Y one unanswered dial, then closed', n = 1 and (_m065.eng(e)).state = 'abandoned_no_answer', n || _m065.st(e));
end;
$$;

-- ═══ M. The lost bot, the hang-up and late events, in every order ═══════════════════════════
do $$
declare e uuid; a uuid; l text; o text; s text; k integer := 260; ends bigint; att screening_v2.phone_call_attempts; before text; after text;
begin
  foreach l in array array['E','S','N'] loop
    foreach o in array array['lost,hang,left,sweep','hang,lost,sweep,left','lost,left,hang,sweep','lost,hang,sweep,complete','lost,sweep,hang,left','bridged,lost,hang,sweep','lost,bridged,hang,sweep'] loop
      k := k + 1;
      perform _m065.prior(l, k); a := _m065.ring1(l, k, true); e := (_m065.att(a)).engagement_id;
      perform _m065.must('M disclosed', _m065.post(a, 'disclosure.delivered', _m065.at(0, 20)));
      if (_m065.eng(e)).session_id is null then perform _m065.bind(e, a, _m065.at(0, 20)); end if;
      foreach s in array string_to_array(o, ',') loop
        case s
          when 'lost' then perform screening_v2.phone_inbound_bot_lost(_m065.cu(l || k), _m065.at(0, 600));
          when 'hang' then perform _m065.hang(l || k, 600);
          when 'bridged' then perform screening_v2.phone_inbound_mark_bridged(_m065.cu(l || k), _m065.at(0, 600));
          when 'left' then perform _m065.post(a, 'sip.participant_left', _m065.at(0, 900), null, 'reconciliation');
          when 'complete' then perform _m065.post(a, 'assessment.completed', _m065.at(0, 900));
          when 'sweep' then perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 1800));
        end case;
      end loop;
      att := _m065.att(a);
      perform _m065.chk('M over ' || l || ' ' || o, att.state in ('ended','abandoned') and att.ended_at is not null and att.lease_token is null, to_jsonb(att)::text);
      perform _m065.chk('M one outcome ' || o, (_m065.row(l || k)).outcome = 'bridged' and (_m065.row(l || k)).ended_at = _m065.at(0, 600), to_jsonb(_m065.row(l || k))::text);
      -- Everything once more: nothing moves.
      before := to_jsonb(att)::text || to_jsonb(_m065.eng(e))::text || (to_jsonb(_m065.row(l || k)) - 'updated_at')::text;
      select count(*) into ends from screening_v2.audit_events x where x.target_id = a::text;
      perform screening_v2.phone_inbound_bot_lost(_m065.cu(l || k), _m065.at(0, 1900)); perform _m065.hang(l || k, 1900);
      perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 1900));
      perform _m065.post(a, 'sip.participant_left', _m065.at(0, 1901), null, 'reconciliation');
      perform _m065.post(a, 'candidate.deferred_pre_disclosure', _m065.at(0, 1902));
      after := to_jsonb(_m065.att(a))::text || to_jsonb(_m065.eng(e))::text || (to_jsonb(_m065.row(l || k)) - 'updated_at')::text;
      perform _m065.chk('M closed once ' || l || ' ' || o, before = after and ends = (select count(*) from screening_v2.audit_events x where x.target_id = a::text), before || ' -> ' || after);
    end loop;
  end loop;
end;
$$;

-- ═══ C. The team's "call now" ═══════════════════════════════════════════════════════════════
do $$
declare e uuid; r jsonb; n integer; id uuid; c uuid := md5('m065:conn')::uuid; ty uuid := md5('m065:type')::uuid;
begin
  update screening_v2.partner_connections set is_home = false where is_home;
  insert into screening_v2.partner_connections (id, label, status, is_home, products, daily_start_cap, max_live_assessments, service_user_id)
  values (c, 'M065 home', 'active', true, array['r1', 'phone'], 50, 50, md5('m065:owner')::uuid);
  update screening_v2.partner_assessment_types set active = false where product = 'phone' and active;
  insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name, active, call_now)
  values (ty, c, 'phone', null, 'M065 call now', true, true);
  for n in 300..302 loop
    if n < 302 then e := _m065.failed('N', n); else e := _m065.failed('E', n); end if;
    if n = 301 then
      insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
      select k.id, screening_v2.sha256_hex(k.phone_e164), 'candidate_opt_out', 'candidate' from screening_v2.candidates k where k.id = (_m065.eng(e)).candidate_id;
    end if;
    r := screening_v2.partner_start_phone_assessment(c, ty,
      (select l.external_application_id from screening_v2.ashby_application_links l where l.id = (_m065.eng(e)).application_link_id),
      'm065-ext-' || n, 'm065-job-1', 'M065 job', encode(sha256(convert_to('m065:' || n, 'UTF8')), 'hex'), _m065.at(0, 30));
    perform _m065.chk('C started', r->>'status' = 'ok', r::text);
    id := (select a.id from screening_v2.partner_assessments a where a.connection_id = c and a.external_candidate_id = 'm065-ext-' || n);
    -- Within the two minutes: kept waiting, nothing changed. The minute job asks again.
    r := screening_v2.partner_press_call_now(c, id, _m065.at(0, 40));
    perform _m065.chk('C first ask ' || n, r->>'outcome' = case when n = 301 then 'refused_do_not_call' else 'waiting_hold' end
      and (_m065.eng(e)).inbound_only = (n < 302) and (_m065.eng(e)).call_now_at is null, r::text || _m065.st(e));
    r := screening_v2.partner_press_call_now(c, id, _m065.at(0, 150));
    if n = 301 then
      perform _m065.chk('C do-not-call', r->>'outcome' = 'refused_do_not_call' and (_m065.eng(e)).inbound_only, r::text);
    else
      perform _m065.chk('C honoured ' || n, r->>'outcome' = 'stamped' and not (_m065.eng(e)).inbound_only
        and exists (select 1 from screening_v2.list_phone_call_now_due(_m065.at(0, 151), 5, 60, false) d where d.id = e), r::text || _m065.st(e));
    end if;
  end loop;
end;
$$;

-- ═══ Q. The cold question ═══════════════════════════════════════════════════════════════════
do $$
declare plain uuid; marked uuid; i integer; cold uuid;
begin
 begin
  insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active, bot_type)
  values ('M065 cold agent', 'fixture', '[]'::jsonb,
          jsonb_build_array(jsonb_build_object('id', 'q1', 'question', 'Question one?', 'mandatory', true)), true, 'cold')
  returning id into cold;
  update screening_v2.ashby_job_mappings set cold_role_id = cold, delivery_mode = 'manual', activation_at = _m065.at(-60) where id = md5('m065:map:1')::uuid;
  update screening_v2.phone_routing_control set cold_on = true, cold_on_at = _m065.at(-30), cold_first_on_at = _m065.at(-30), new_lead_ids = '{m065-lead}' where control_key = 'default';
  update screening_v2.whatsapp_control set cold_on = true, warm_on = false, cold_first_on_at = _m065.at(-30), ever_on_at = _m065.at(-30), paused_at = null, pause_reason = null where control_key = 'default';
  perform _m065.person('q1', 310, 1, 'cold'); plain := _m065.eng_row('q1', 'eligible');
  perform _m065.person('q2', 311, 1, 'cold'); marked := _m065.eng_row('q2', 'eligible');
  update screening_v2.phone_engagements set role_id = cold where id in (plain, marked);
  update screening_v2.candidates set role_id = cold where id in ((_m065.eng(plain)).candidate_id, (_m065.eng(marked)).candidate_id);
  update screening_v2.phone_engagements set inbound_only = true where id = marked;
  perform screening_v2.whatsapp_heartbeat(_m065.at(0));
  perform screening_v2.whatsapp_plan(_m065.at(0), 200, 15, 25);
  perform _m065.chk('Q asked', exists (select 1 from screening_v2.whatsapp_messages m where m.engagement_id = plain), _m065.st(plain));
  perform _m065.chk('Q not asked', not exists (select 1 from screening_v2.whatsapp_messages m where m.engagement_id = marked)
    and not exists (select 1 from screening_v2.whatsapp_threads t where t.application_link_id = (_m065.eng(marked)).application_link_id));
  perform _m065.undo();
 exception when sqlstate 'M0650' then null; end;
end;
$$;

-- ═══ W. "Wrong person", and the calls that come after it ════════════════════════════════════
-- Another call from the same number, some seconds later; optionally answered.
create function _m065.again(p_call text, p_n integer, p_secs numeric, p_answer boolean) returns uuid language plpgsql as $$
declare r jsonb;
begin
  r := _m065.ans(p_call, _m065.phone(p_n), _m065.at(0, p_secs));
  perform _m065.chk('W rings again', r->>'route' = 'bot' and r->>'attempt_id' is not null, r::text);
  if p_answer then
    perform _m065.must('W answered', _m065.post((r->>'attempt_id')::uuid, 'call.answered', _m065.at(0, p_secs + 5)));
    perform _m065.must('W human', _m065.post((r->>'attempt_id')::uuid, 'classify.human', _m065.at(0, p_secs + 5)));
  end if;
  return (r->>'attempt_id')::uuid;
end;
$$;
-- A cycle an inbound call opened, on which somebody said the candidate is not there.
create function _m065.wrong(p_n integer) returns uuid language plpgsql as $$
declare a uuid;
begin
  -- The line takes 120 calls an hour, and every call of this file rings in the same one: the finished ones move back.
  update screening_v2.phone_inbound_calls set created_at = created_at - interval '2 hours' where created_at > _m065.at(0, -3600);
  perform _m065.prior('N', p_n); a := _m065.ring1('N', p_n, true);
  perform _m065.must('W wrong person', _m065.post(a, 'candidate.deferred_pre_disclosure', _m065.at(0, 20), '{"inbound_deferral":"wrong_person"}'));
  return (_m065.att(a)).engagement_id;
end;
$$;
do $$
declare e uuid; b uuid; r jsonb; k integer := 800; before text; later text; how text; c text; s numeric; want text; d timestamptz := _m065.at(2, 3600);
begin
  foreach later in array array['failed','silent','lost','swept'] loop
    foreach how in array array['key','tap','book','spoken'] loop
      k := k + 1; c := 'P' || k; s := 90;
      e := _m065.wrong(k);
      b := _m065.again(c, k, 60, later <> 'failed');
      perform _m065.chk('W same cycle ' || later, (_m065.att(b)).engagement_id = e);
      case later
        when 'failed' then perform screening_v2.end_phone_inbound_attempt_for_call(_m065.cu(c), 'worker_no_join', _m065.at(0, 80));
        when 'silent' then
          perform _m065.must('W silent', _m065.post(b, 'sip.participant_left', _m065.at(0, 80), null, 'reconciliation'));
          perform screening_v2.phone_inbound_bot_lost(_m065.cu(c), _m065.at(0, 82));
        when 'lost' then perform screening_v2.phone_inbound_bot_lost(_m065.cu(c), _m065.at(0, 80));
        when 'swept' then
          perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 1290));
          perform screening_v2.phone_inbound_bot_lost(_m065.cu(c), _m065.at(0, 1295)); s := 1300;
      end case;
      before := to_jsonb(_m065.eng(e))::text || to_jsonb(_m065.att(b))::text;
      case how
        when 'key' then r := _m065.key(c, '1', k, s); want := r->>'outcome';
        when 'tap' then want := screening_v2.whatsapp_tap_press(_m065.thread(e), _m065.at(0, s));
        when 'book' then r := _m065.book(e, 'candidate_whatsapp', d); want := r->>'status';
        when 'spoken' then r := screening_v2.confirm_candidate_voice_callback(b, d, _m065.at(0, s)); want := r->>'status';
      end case;
      -- While the leg of the lost bot is up the usual answers stand; nothing is written either way.
      perform _m065.chk('W ' || later || ' ' || how || ' refused', want = case
          when how in ('key','tap') then case later when 'lost' then 'in_call' else 'closed' end
          when how = 'book' then case later when 'lost' then 'attempt_in_flight' else 'engagement_terminal' end
          else case later when 'lost' then 'engagement_terminal' else 'attempt_in_flight' end end, coalesce(want, 'null') || ' ' || r::text);
      perform _m065.chk('W ' || later || ' ' || how || ' unchanged', before = to_jsonb(_m065.eng(e))::text || to_jsonb(_m065.att(b))::text
        and (_m065.eng(e)).inbound_only and _m065.live_slots(e) = 0, before || ' -> ' || _m065.st(e));
      perform _m065.chk('W ' || later || ' the team may', screening_v2.phone_inbound_marker_hold(e, false) = 'held_wrong_person'
        and screening_v2.phone_inbound_marker_hold(e, true) is null);
      if later = 'lost' then perform _m065.post(b, 'sip.participant_left', _m065.at(0, 100), null, 'reconciliation'); end if;
      perform _m065.chk('W ' || later || ' ' || how || ' nobody dials', (_m065.eng(e)).inbound_only and not _m065.offered(e, 24 * 3600), _m065.st(e));
    end loop;
  end loop;

  -- The right person on a later call lifts it, also with a failed one in between.
  foreach how in array array['consent','another time','spoken'] loop
    k := k + 1; e := _m065.wrong(k);
    perform _m065.again('P' || k || 'a', k, 60, false);
    perform screening_v2.end_phone_inbound_attempt_for_call(_m065.cu('P' || k || 'a'), 'worker_no_join', _m065.at(0, 80));
    b := _m065.again('P' || k, k, 120, true);
    perform _m065.chk('W held until then ' || how, (_m065.eng(e)).inbound_only);
    case how
      when 'consent' then perform _m065.must('W consent', _m065.post(b, 'disclosure.delivered', _m065.at(0, 140)));
      when 'another time' then
        perform _m065.must('W another time', _m065.post(b, 'candidate.deferred_pre_disclosure', _m065.at(0, 140), '{"inbound_deferral":"busy"}'));
        perform _m065.chk('W the end is written', (_m065.att(b)).ended_at = _m065.at(0, 140));
      when 'spoken' then
        r := screening_v2.confirm_candidate_voice_callback(b, d, _m065.at(0, 140));
        perform _m065.chk('W spoken booking', r->>'status' = 'ok' and _m065.live_slots(e) = 1, r::text);
    end case;
    perform _m065.chk('W lifted by ' || how, not (_m065.eng(e)).inbound_only, _m065.st(e));
  end loop;
  -- "Another time" from somebody on the do-not-call list lifts nothing.
  k := k + 1; e := _m065.wrong(k); b := _m065.again('P' || k, k, 60, true); perform _m065.dnc(e);
  perform _m065.must('W listed', _m065.post(b, 'candidate.deferred_pre_disclosure', _m065.at(0, 80), '{"inbound_deferral":"busy"}'));
  perform _m065.chk('W do-not-call stays', (_m065.eng(e)).inbound_only, _m065.st(e));

  -- A re-screen that is not the team's: held after "wrong person", honoured without it.
  k := k + 1; e := _m065.wrong(k); before := to_jsonb(_m065.eng(e))::text;
  r := screening_v2.request_phone_rescreen((_m065.eng(e)).candidate_id, 'incomplete_screening', 'm065p1', 'automation', null, _m065.at(0, 90));
  perform _m065.chk('W automatic re-screen', r->>'status' = 'active_cycle' and before = to_jsonb(_m065.eng(e))::text, r::text);
  r := screening_v2.request_phone_rescreen((_m065.eng(e)).candidate_id, 'incomplete_screening', 'm065p2', 'hr_manual', md5('m065:owner')::uuid, _m065.at(0, 91));
  perform _m065.chk('W the team''s re-screen', r->>'status' = 'ok' and not (_m065.eng(e)).inbound_only, r::text);
  k := k + 1; e := _m065.failed('N', k);
  r := screening_v2.request_phone_rescreen((_m065.eng(e)).candidate_id, 'incomplete_screening', 'm065p3', 'automation', null, _m065.at(0, 90));
  perform _m065.chk('W automatic, nothing said', r->>'status' = 'ok' and not (_m065.eng(e)).inbound_only, r::text);
  update screening_v2.phone_inbound_calls set created_at = created_at - interval '2 hours' where created_at > _m065.at(0, -3600);
end;
$$;

-- ═══ N. Consent ends the wait an earlier call left ═══════════════════════════════════════════
do $$
declare e uuid; a uuid; r jsonb; k integer := 900; l text; ev text; w timestamptz; tomorrow timestamptz := _m065.at(1, -7200);
begin
  update screening_v2.phone_inbound_calls set created_at = created_at - interval '2 hours' where created_at > _m065.at(0, -3600);
  -- A call that ended before consent leaves "tomorrow at nine". They ring again, consent, and the line drops: the
  -- reconnect is due now. E an ordinary cycle, N one an inbound call opened, R a conversation that is taken up again.
  foreach l in array array['E','N','R'] loop
    k := k + 1; ev := case when l = 'R' then 'consent.resumed' else 'disclosure.delivered' end;
    e := _m065.prior(l, k);
    if l = 'R' then
      update screening_v2.phone_engagements set next_eligible_at = tomorrow where id = e;
    else
      a := _m065.ring1(l, k, true); e := (_m065.att(a)).engagement_id;
      perform _m065.must('N before consent ' || l, _m065.post(a, 'candidate.deferred_pre_disclosure', _m065.at(0, 20)));
    end if;
    perform _m065.chk('N the wait ' || l, (_m065.eng(e)).next_eligible_at = tomorrow, _m065.st(e));
    a := _m065.again('N' || k || 'b', k, 60, true);
    perform _m065.chk('N answered is not consent ' || l, (_m065.att(a)).engagement_id = e and (_m065.eng(e)).next_eligible_at = tomorrow, _m065.st(e));
    perform _m065.must('N consent ' || l, _m065.post(a, ev, _m065.at(0, 80)));
    perform _m065.chk('N the wait is over ' || l, (_m065.eng(e)).state = 'in_call' and (_m065.eng(e)).next_eligible_at is null and not (_m065.eng(e)).inbound_only, _m065.st(e));
    if (_m065.eng(e)).session_id is null then perform _m065.bind(e, a, _m065.at(0, 80)); end if;
    perform _m065.must('N drop ' || l, _m065.post(a, 'sip.participant_left', _m065.at(0, 200), null, 'reconciliation'));
    perform _m065.chk('N reconnect offered ' || l, (_m065.eng(e)).state = 'reconnecting' and _m065.offered(e, 260), _m065.st(e));
    r := screening_v2.admit_phone_attempt(e, 'reconnect', 'm065-out', 180, _m065.at(0, 261));
    perform _m065.chk('N reconnect admitted ' || l, r->>'status' = 'ok', r::text);
    perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 3000));
  end loop;

  -- The other ends of such a call keep their own times.
  foreach l in array array['late drop','call me later','no consent'] loop
    k := k + 1; e := _m065.prior('E', k);
    update screening_v2.phone_engagements set next_eligible_at = tomorrow where id = e;
    a := _m065.ring1('E', k, true);
    if l = 'no consent' then
      perform _m065.must('N left early', _m065.post(a, 'sip.participant_left', _m065.at(0, 30), null, 'reconciliation'));
      w := tomorrow;
    else
      perform _m065.must('N consent', _m065.post(a, 'disclosure.delivered', _m065.at(0, 20))); perform _m065.bind(e, a, _m065.at(0, 20));
      if l = 'late drop' then
        perform _m065.must('N late drop', _m065.post(a, 'sip.participant_left', _m065.at(0, 11 * 3600), null, 'reconciliation'));
        w := screening_v2.phone_next_window_open(_m065.at(0, 11 * 3600));
      else
        perform _m065.must('N call me later', _m065.post(a, 'callback.deferred_in_call', _m065.at(0, 60)));
        w := (_m065.eng(e)).next_eligible_at;
      end if;
    end if;
    perform _m065.chk('N ' || l, (_m065.eng(e)).next_eligible_at = w and w > _m065.at(0, 3600) and not _m065.offered(e, 3600), _m065.st(e));
  end loop;

  -- On the do-not-call list, on a cycle the call opened and on an ordinary one: the time stays and nobody dials.
  foreach l in array array['O','E'] loop
    k := k + 1; e := _m065.prior(l, k);
    if l = 'E' then perform _m065.dnc(e); end if;
    a := _m065.ring1(l, k, true); e := (_m065.att(a)).engagement_id;
    update screening_v2.phone_engagements set next_eligible_at = tomorrow where id = e;
    perform _m065.must('N listed consent ' || l, _m065.post(a, 'disclosure.delivered', _m065.at(0, 20))); perform _m065.bind(e, a, _m065.at(0, 20));
    perform _m065.chk('N listed keeps the wait ' || l, (_m065.eng(e)).next_eligible_at = tomorrow, _m065.st(e));
    perform _m065.must('N listed drop ' || l, _m065.post(a, 'sip.participant_left', _m065.at(0, 200), null, 'reconciliation'));
    perform _m065.chk('N listed, nobody dials ' || l, (l = 'E' or (_m065.eng(e)).state_reason = 'inbound_opted_out')
      and not _m065.offered(e, 260) and not _m065.offered(e, 24 * 3600), _m065.st(e));
  end loop;

  -- A call of ours: the time stays as it is, whoever asks.
  k := k + 1; e := _m065.prior('E', k); a := _m065.dial(e, 'initial', _m065.at(0));
  perform _m065.must('N out answered', _m065.post(a, 'call.answered', _m065.at(0, 9)));
  update screening_v2.phone_engagements set next_eligible_at = tomorrow where id = e;
  perform _m065.must('N out consent', _m065.post(a, 'disclosure.delivered', _m065.at(0, 20)));
  perform _m065.chk('N outbound as today', screening_v2.phone_inbound_clear_marker(e, _m065.at(0, 21), false) = 'not_marked'
    and (_m065.eng(e)).state = 'in_call' and (_m065.eng(e)).next_eligible_at = tomorrow, _m065.st(e));
end;
$$;

-- ═══ G. A request after the two minutes: twenty seconds before we ring ═══════════════════════
do $$
declare e uuid; r jsonb; v text; k integer := 930; l text; how text;
begin
  foreach l in array array['E','N'] loop
    foreach how in array array['key','tap'] loop
      k := k + 1; e := _m065.failed(l, k);     -- ended at 20 s: the wait runs to 140 s, the keys to 200 s
      if how = 'key' then r := _m065.key(l || k, '1', k, 150); v := r->>'outcome';
      else v := screening_v2.whatsapp_tap_press(_m065.thread(e), _m065.at(0, 150)); end if;
      perform _m065.chk('G ' || how || ' ' || l, v = 'stamped' and (_m065.eng(e)).next_eligible_at = _m065.at(0, 170)
        and not screening_v2.phone_due_row_dialable(e, _m065.at(0, 169)) and screening_v2.phone_due_row_dialable(e, _m065.at(0, 170)), v || ' ' || _m065.st(e));
    end loop;
  end loop;
end;
$$;

-- ═══ Z. The rollback file, and the older bodies beside the new ones ═════════════════════════
-- What people we ring get from the re-declared functions, as text without generated ids and hashes.
create function _m065.scenes() returns text language plpgsql as $$
declare e uuid; a uuid; t uuid; r jsonb; o text := ''; st text; src text; k integer := 400; d timestamptz; s record; i integer;
begin
  foreach st in array array['pending_prereqs','eligible','eligible+hold','eligible+far','awaiting_retry','scheduled','dialing','completed','abandoned_no_answer','opted_out','wrong_number','cancelled'] loop
    for i in 1..9 loop
      k := k + 1;
      e := _m065.fx('z' || k, split_part(st, '+', 1), k);
      if st like '%+%' then update screening_v2.phone_engagements set next_eligible_at = case when st like '%far' then _m065.at(3) else _m065.at(0, 900) end where id = e; end if;
      if st in ('awaiting_retry','abandoned_no_answer') then
        insert into screening_v2.phone_call_attempts (engagement_id, attempt_seq, epoch, prior_engagement_state, kind, state, outcome_class, ist_date, ist_day_seq, admitted_at, dial_started_at, ended_at)
        values (e, 1, 0, 'eligible', 'initial', 'ended', 'no_answer', screening_v2.phone_ist_date(_m065.at(0, -7200)), 1, _m065.at(0, -7200), _m065.at(0, -7190), _m065.at(0, -7150));
        update screening_v2.phone_engagements set last_attempt_at = _m065.at(0, -7200), no_answer_attempts = 1, next_eligible_at = _m065.at(0, 7200) where id = e and state = 'awaiting_retry';
      end if;
      if st = 'scheduled' then
        insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, status, source) values (e, _m065.at(1), _m065.at(1, 1800), 'scheduled', 'hr_manual');
      end if;
      d := _m065.at(1, 3600);
      case i
        when 1,2,3,4 then
          src := (array['candidate_voice','hr_manual','system_deferral','candidate_whatsapp'])[i];
          r := screening_v2.schedule_phone_appointment(e, d, d + interval '30 minutes', src, null, null, _m065.at(0, 60));
        when 5 then
          r := screening_v2.schedule_phone_appointment(e, _m065.at(1, 11 * 3600), _m065.at(1, 11 * 3600 + 1800), 'hr_manual', null, 1, _m065.at(0, 60));
        when 6 then
          t := _m065.thread(e); r := to_jsonb(screening_v2.whatsapp_tap_press(t, _m065.at(0, 60)));
        when 7 then
          r := screening_v2.request_phone_rescreen((_m065.eng(e)).candidate_id, 'incomplete_screening', 'm065z' || k, 'hr_manual', md5('m065:owner')::uuid, _m065.at(0, 60));
        when 8, 9 then
          insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, caller_sha256, caller_valid, matched_candidate_id, matched_engagement_id, created_at, updated_at)
          values (_m065.cu('z' || k), 'open', screening_v2.sha256_hex(_m065.phone(k)), true, (_m065.eng(e)).candidate_id, e, _m065.at(0), _m065.at(0));
          if i = 9 then perform screening_v2.phone_callback_digits(_m065.cu('z' || k), '9', _m065.phone(k), _m065.at(0, 8)); end if;
          r := screening_v2.phone_callback_digits(_m065.cu('z' || k), case i when 8 then '1' else '9' end, _m065.phone(k), _m065.at(0, 12));
          r := r || jsonb_build_object('hang', screening_v2.phone_callback_hangup(_m065.cu('z' || k), 30, _m065.at(0, 20)), 'row',
            (select jsonb_build_object('step', x.step, 'outcome', x.outcome, 'cb', x.callback_at, 'end', x.ended_at, 'sec', x.bill_seconds) from screening_v2.phone_inbound_calls x where x.plivo_call_uuid = _m065.cu('z' || k)));
      end case;
      o := o || st || ' ' || i || ' ' || r::text || ' ' || _m065.st(e) || ' v' || _m065.live_slots(e) || E'\n';
    end loop;
  end loop;
  -- A booking said on a call of ours, on every slot.
  for i in 1..5 loop
    k := k + 1; e := _m065.fx('z' || k, 'eligible', k); a := _m065.dial(e, 'initial', _m065.at(0));
    if i <> 5 then perform _m065.post(a, 'call.answered', _m065.at(0, 9)); end if;
    if i = 4 then perform _m065.dnc(e); end if;
    r := screening_v2.confirm_candidate_voice_callback(a, case i when 1 then _m065.at(1, 11 * 3600) when 2 then _m065.at(0, 60) else _m065.at(1, 3600) end, _m065.at(0, 41));
    r := r || jsonb_build_object('again', screening_v2.confirm_candidate_voice_callback(a, _m065.at(1, 3600), _m065.at(0, 45)));
    o := o || 'voice ' || i || ' ' || r::text || ' ' || _m065.st(e) || ' ' || (_m065.att(a)).state || E'\n';
  end loop;
  o := o || 'report ' || (screening_v2.phone_callback_report(screening_v2.phone_ist_date(_m065.at(0)), screening_v2.phone_ist_date(_m065.at(0)))
        #- '{days,0,outcomes,bridged}' #- '{days,0,outcomes,caller_left}')::text;
  return regexp_replace(o, '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '#', 'g');
end;
$$;

-- scripts/test-m065-inbound.sh loads app/supabase/rollback/m065_pr1b_rollback.sql into the temporary table first.
do $$
declare
  v_names constant text[] := array['phone_callback_hangup','phone_callback_digits','phone_callback_report','phone_callback_press',
    'whatsapp_tap_press','partner_press_call_now','schedule_phone_appointment','request_phone_rescreen','whatsapp_plan',
    'confirm_candidate_voice_callback','phone_inbound_marker_hold','phone_inbound_clear_marker'];
  v_sql text; v_new text; v_old text; v_before jsonb; v_after jsonb; v_want text; v_name text; e uuid; i integer; a text[]; b text[];
begin
  if to_regclass('pg_temp._m065_rollback') is null then
    raise exception 'm065: Z: run this file through scripts/test-m065-inbound.sh, which loads the rollback file';
  end if;
  select t.body into strict v_sql from pg_temp._m065_rollback t;
  -- What the cases above left open.
  update screening_v2.phone_call_attempts set state = 'abandoned', ended_at = greatest(admitted_at, _m065.at(0)), lease_token = null, lease_owner = null, lease_expires_at = null
   where state in ('admitted','ringing','answered_unclassified','human','machine');
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _m065.at(0) where terminal_at is null;
  begin
    begin execute v_sql; raise exception 'm065: Z guard: the switch still on did not stop the rollback';
    exception when raise_exception then perform _m065.chk('Z guard switch', sqlerrm = 'm065 rollback refused: inbound_bot_on is still true', sqlerrm); end;
    update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
    e := _m065.fx('zb', 'eligible', 390); update screening_v2.phone_engagements set inbound_only = true where id = e;
    begin execute v_sql; raise exception 'm065: Z guard: an open inbound-only cycle did not stop the rollback';
    exception when raise_exception then perform _m065.chk('Z guard cycle', sqlerrm = 'm065 rollback refused: an inbound-only cycle is open', sqlerrm); end;
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin
    perform _m065.prior('E', 391); perform _m065.ring1('E', 391);
    update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
    begin execute v_sql; raise exception 'm065: Z guard: a live inbound attempt did not stop the rollback';
    exception when raise_exception then perform _m065.chk('Z guard attempt', sqlerrm = 'm065 rollback refused: an inbound attempt is live', sqlerrm); end;
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
  begin v_new := _m065.scenes(); perform _m065.undo(); exception when sqlstate 'M0650' then null; end;
  select jsonb_object_agg(x.proname, jsonb_build_object('src', x.prosrc, 'acl', x.proacl::text, 'def', x.prosecdef, 'cfg', x.proconfig))
    into v_before from pg_proc x join pg_namespace n on n.oid = x.pronamespace where n.nspname = 'screening_v2';
  execute v_sql;
  select jsonb_object_agg(x.proname, jsonb_build_object('src', x.prosrc, 'acl', x.proacl::text, 'def', x.prosecdef, 'cfg', x.proconfig))
    into v_after from pg_proc x join pg_namespace n on n.oid = x.pronamespace where n.nspname = 'screening_v2';
  for v_name in select jsonb_object_keys(v_after) loop
    if v_name = any (v_names) then
      perform _m065.chk('Z body ' || v_name, v_after->v_name->>'src' not like '%M065 inbound%' and v_before->v_name->>'src' like '%M065 inbound%');
    else
      perform _m065.chk('Z body ' || v_name, v_after->v_name = v_before->v_name);
    end if;
    perform _m065.chk('Z posture ' || v_name, (v_after->v_name) - 'src' = (v_before->v_name) - 'src');
  end loop;
  begin v_old := _m065.scenes(); perform _m065.undo(); exception when sqlstate 'M0650' then null; end;
  a := string_to_array(v_new, E'\n'); b := string_to_array(v_old, E'\n');
  for i in 1..greatest(cardinality(a), cardinality(b)) loop
    perform _m065.chk('Z outbound as before', a[i] is not distinct from b[i], coalesce(a[i], '-') || E'\n   was: ' || coalesce(b[i], '-'));
  end loop;
  raise notice 'm065 pr1b: % outbound lines the same with the older bodies; % kinds of answer', cardinality(a),
    (select count(distinct regexp_replace(x, '^.*"(status|outcome)": "([a-z_]+)".*$', '\2')) from unnest(a) x);
  raise notice 'm065 pr1b assertions: PASS';
end;
$$;

rollback;
