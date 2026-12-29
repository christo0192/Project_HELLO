-- =====================================================================
-- 0256 assertions: the inbound screening data model, driven through the production functions.
-- Run against the complete migration chain, in ONE transaction that is rolled back. Self-contained. Every
-- call carries an explicit p_now. A failed check raises 'm065: <check>: <detail>'.
--
--   I   inertness: with inbound_bot_on false the call row equals phone_callback_answer's; outbound events
--       give the same answer and the same rows through the 0256 body and through that body without its
--       marked blocks.
--   P   who is calling.
--   D   the decision rows 0..15, the call row, replays, lock failures.
--   A   the admission: prior states, saved columns, refusals.
--   S   the event table per prior state E A S R N O.
--   U   an attempt that never reached the bot.
--   C   counters. L never dialled. W sweeps. X wrong person. J crossed calls. R reclaim. V reads.
--   N   the do-not-call list. Q a stop request that arrives after the hang-up.
--   T   a late event of an ended attempt while a newer call is on the line.
-- No phone number appears here: numbers are built from parts ('+91' || '9' || nine digits).
-- =====================================================================
\set ON_ERROR_STOP on

begin;

-- 0258 gave this hook its real body; these cases are about everything but the server.
create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz)
  returns boolean language sql security definer set search_path = pg_catalog, screening_v2 as $f$ select true $f$;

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
create function _m065.person(p_key text, p_n integer, p_job integer default 1)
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
     external_resume_file_handle, submitted_at)
  values (v_link, 'm065-app-' || p_key, 'm065-job-' || p_job, 'm065-stage-ai-' || p_job,
          md5('m065:map:' || p_job)::uuid, v_cand, repeat('h', 64), _m065.at(-30));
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

-- ═══ I. Inertness ═══════════════════════════════════════════════════════════════════════════
create function _m065.m064_part(p_call text) returns jsonb language sql stable as $$
  select to_jsonb(i) - array['id','route','bot_fallback','inbound_attempt_id','inbound_session_id','barrier_started_at',
                             'barrier_passed_at','greeted_at','inbound_agent_snapshot']
    from screening_v2.phone_inbound_calls i where i.plivo_call_uuid = _m065.cu(p_call); $$;

do $$
declare
  c text; v_from text; v_now timestamptz; v_a jsonb; v_b jsonb; ra jsonb; rb jsonb; e uuid; a uuid; i integer;
begin
  update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
  e := _m065.fx('inert', 'eligible', 1);
  a := _m065.dial(e, 'initial', _m065.at(-1));
  perform _m065.must('inert no answer', _m065.post(a, 'call.no_answer', _m065.at(-1, 30)));
  foreach c in array array['open','unmatched','invalid','closed','limited','global'] loop
    v_from := case c when 'unmatched' then _m065.phone(2) when 'invalid' then null else _m065.phone(1) end;
    v_now  := case c when 'closed' then _m065.at(0, 11 * 3600) else _m065.at(0) end;
    for i in 1..2 loop
      begin
        if c = 'limited' then
          perform screening_v2.phone_callback_answer(_m065.cu('pre' || g), _m065.phone(1), null, _m065.at(0, -60 - g)) from generate_series(1, 6) g;
        elsif c = 'global' then
          perform screening_v2.phone_callback_answer(_m065.cu('pre' || g), null, null, _m065.at(0, -60 - g)) from generate_series(1, 120) g;
        end if;
        if i = 1 then
          ra := screening_v2.phone_callback_answer(_m065.cu(c), v_from, _m065.phone(999999), v_now);
          v_a := _m065.m064_part(c);
        else
          rb := _m065.ans(c, v_from, v_now, 'all', null, true);
          v_b := _m065.m064_part(c);
          perform _m065.chk('I sql stop ' || c, (_m065.row(c)).route = 'recorded' and (_m065.row(c)).bot_fallback = 'sql_stop');
          perform _m065.chk('I replay ' || c, (_m065.ans(c, v_from, v_now + interval '5 seconds'))->>'greeting' = rb->>'greeting');
        end if;
        perform _m065.undo();
      exception when sqlstate 'M0650' then null; end;
    end loop;
    perform _m065.chk('I row ' || c, v_a = v_b, v_a::text || ' / ' || v_b::text);
    perform _m065.chk('I greeting ' || c, ra->>'greeting' = rb->>'greeting' and rb->>'route' = 'recorded'
                      and rb->>'attempt_id' is null, rb::text);
  end loop;
  perform _m065.chk('I limited is limited', ra->>'greeting' = 'limited', ra::text);
  perform _m065.chk('I invalid call', (screening_v2.phone_inbound_answer('x', null, null, _m065.at(0), null, false, 'all', null, true, false))->>'status' = 'invalid');
  update screening_v2.phone_dial_rules set inbound_bot_on = true where id;
end;
$$;

-- The 0256 body with its marked blocks cut out, under a scratch name, against the live one: every outbound
-- shape and every event.
do $$
declare
  v_def text;
begin
  v_def := pg_get_functiondef('screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)'::regprocedure);
  perform _m065.chk('I hunks present', (select count(*) from regexp_matches(v_def, '-- ▼ M065 inbound', 'g')) = 7);
  v_def := regexp_replace(v_def, '[ ]*?-- ▼ M065 inbound.*?-- ▲ M065 inbound[^\n]*\n', '', 'g');
  perform _m065.chk('I hunks cut', position('M065' in v_def) = 0 and position('v_inbound' in v_def) = 0);
  execute replace(v_def, 'FUNCTION screening_v2.apply_phone_event(', 'FUNCTION _m065.apply_base(');
end;
$$;

create function _m065.img(p_eng uuid) returns jsonb language sql stable as $$
  -- Row ids and tokens are random: every uuid is written as U.
  select regexp_replace(jsonb_build_object(
    'eng', (select to_jsonb(e) from screening_v2.phone_engagements e where e.id = p_eng),
    'att', (select jsonb_agg(to_jsonb(a) - array['id','lease_token','participant_identity'] order by a.attempt_seq) from screening_v2.phone_call_attempts a where a.engagement_id = p_eng),
    'ev',  (select jsonb_agg(to_jsonb(v) - array['id','attempt_id','provider_event_id'] order by v.received_at, v.event_type) from screening_v2.phone_call_events v where v.engagement_id = p_eng),
    'ap',  (select jsonb_agg(to_jsonb(ap) - 'id' order by ap.starts_at) from screening_v2.phone_appointments ap where ap.engagement_id = p_eng),
    'se',  (select jsonb_agg(jsonb_build_array(s.status, s.terminal_reason, s.phone_engagement_id is null) order by s.created_at) from screening_v2.call_sessions s where s.candidate_id = (select candidate_id from screening_v2.phone_engagements where id = p_eng)),
    'au',  (select jsonb_agg(jsonb_build_array(x.action, x.metadata - 'event_id') order by x.action, x.metadata::text) from screening_v2.audit_events x where x.metadata->>'engagement_id' = p_eng::text),
    'sup', (select count(*) from screening_v2.phone_suppressions))::text,
    '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'U', 'g')::jsonb; $$;

do $$
declare
  v_shape text; v_event text; v_source text; i integer; n integer := 0;
  e uuid; a uuid; k text; r jsonb; v_r jsonb[]; v_i jsonb[];
begin
  -- An ordinary call-back row of the same caller exists throughout: the crossed-calls block must not see it.
  foreach v_shape in array array['admitted','answered','human','in_call','resumed','slot'] loop
    foreach v_event in array array['sip.participant_joined','call.answered','classify.human','classify.machine',
      'sip.originate_rejected_busy','sip.originate_timeout','sip.originate_rejected_transport','call.no_answer','call.busy',
      'call.failed','sip.participant_left','sip.connection_aborted','candidate.deferred_pre_disclosure',
      'candidate.wrong_number','candidate.opt_out','candidate.not_interested','consent.failed','consent.resumed',
      'disclosure.delivered','disclosure.refused','callback.deferred_in_call','assessment.completed','assessment.aborted',
      'hr.cancelled','emergency.stop','ashby.stage_left','prereq.lost','day.rolled','retry.same_day_due','prereq.satisfied'] loop
      foreach v_source in array array['internal','reconciliation','livekit_webhook'] loop
        v_r := '{}'; v_i := '{}';
        for i in 1..2 loop
          begin
            e := null;
            if v_shape = 'resumed' then
              e := _m065.prior('R', 700);
              a := _m065.dial(e, 'reconnect', _m065.at(0, -60));
              perform _m065.post(a, 'call.answered', _m065.at(0, -40));
            else
              e := _m065.fx('out', 'eligible', 700);
              if v_shape = 'slot' then perform _m065.slot(e, _m065.at(1)); end if;
              a := _m065.dial(e, 'initial', _m065.at(0, -30));
              if v_shape <> 'admitted' then perform _m065.post(a, 'call.answered', _m065.at(0, -10)); end if;
              if v_shape = 'human' then perform _m065.post(a, 'classify.human', _m065.at(0, -9)); end if;
              if v_shape = 'in_call' then
                perform _m065.post(a, 'disclosure.delivered', _m065.at(0, -5));
                perform _m065.bind(e, a, _m065.at(0, -5));
              end if;
            end if;
            perform screening_v2.phone_callback_answer(_m065.cu('outcb'), _m065.phone(700), null, _m065.at(0, -20));
            k := case when v_source = 'livekit_webhook' then 'm065-fixed-id' end;
            if i = 1 then
              r := _m065.apply_base(v_source, v_event, a, null, k, null, '{"notice_version":"x1"}', _m065.at(0));
            else
              r := screening_v2.apply_phone_event(v_source, v_event, a, null, k, null, '{"notice_version":"x1"}', _m065.at(0));
            end if;
            v_r := v_r || (r - 'event_id'); v_i := v_i || _m065.img(e);
            perform _m065.undo();
          exception when sqlstate 'M0650' then null; end;
        end loop;
        perform _m065.chk('I outbound ' || v_shape || ' ' || v_source || ' ' || v_event || ' answer', v_r[1] = v_r[2], v_r[1]::text || ' / ' || v_r[2]::text);
        perform _m065.chk('I outbound ' || v_shape || ' ' || v_source || ' ' || v_event || ' rows', v_i[1] = v_i[2],
          (select string_agg(q.nm || ': ' || (v_i[1]->q.nm)::text || ' / ' || (v_i[2]->q.nm)::text, '; ') from jsonb_object_keys(v_i[1]) q(nm) where v_i[1]->q.nm is distinct from v_i[2]->q.nm));
        n := n + 1;
      end loop;
    end loop;
  end loop;
  raise notice 'm065 outbound event shapes compared: %', n;
end;
$$;

-- ═══ P. Who is calling ══════════════════════════════════════════════════════════════════════
create function _m065.pick(p_n integer) returns jsonb language sql stable as $$
  select screening_v2.phone_inbound_pick_engagement(_m065.phone(p_n), _m065.at(0)); $$;

do $$
declare e1 uuid; e2 uuid; a uuid;
begin
  begin  -- the dialled one before a never-dialled one, whatever the creation order
    e1 := _m065.fx('p1', 'eligible', 10); e2 := _m065.fx('p2', 'eligible', 10, 2);
    a := _m065.dial(e1, 'initial', _m065.at(-1));
    perform _m065.must('p', _m065.post(a, 'call.no_answer', _m065.at(-1, 30)));
    update screening_v2.phone_engagements set created_at = _m065.at(-1) where id = e2;
    perform _m065.chk('P dialled first', (_m065.pick(10))->>'engagement_id' = e1::text and (_m065.pick(10))->>'kind' = 'open', (_m065.pick(10))::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- pending_prereqs never hides a closed-out record; an open one wins over both
    e1 := _m065.fx('p1', 'abandoned_no_answer', 10); e2 := _m065.fx('p2', 'pending_prereqs', 10);
    perform _m065.chk('P closed out before pending', (_m065.pick(10))->>'engagement_id' = e1::text and (_m065.pick(10))->>'kind' = 'closed_out');
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- completed for the same job wins over a later close-out there
    e1 := _m065.fx('p1', 'completed', 10); e2 := _m065.fx('p2', 'abandoned_no_answer', 10);
    update screening_v2.candidates set role_id = role_id where id is null;
    perform _m065.chk('P completed same job', (_m065.pick(10))->>'engagement_id' = e1::text and (_m065.pick(10))->>'kind' = 'terminal', (_m065.pick(10))::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- completed on another job does not
    e1 := _m065.fx('p1', 'completed', 10, 2); e2 := _m065.fx('p2', 'abandoned_no_answer', 10, 1);
    perform _m065.chk('P completed other job', (_m065.pick(10))->>'engagement_id' = e2::text and (_m065.pick(10))->>'kind' = 'closed_out');
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- only the newest cycle takes part
    e1 := _m065.fx('p1', 'abandoned_no_answer', 10); e2 := _m065.eng_row('p1', 'cancelled', 2);
    perform _m065.chk('P newest cycle', (_m065.pick(10))->>'engagement_id' = e2::text and (_m065.pick(10))->>'kind' = 'terminal');
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin
    perform _m065.person('p1', 10);
    perform _m065.chk('P no engagement', (_m065.pick(10))->>'kind' = 'none');
    perform _m065.chk('P no record', (_m065.pick(11))->>'kind' = 'no_record');
    update screening_v2.candidates set phone_e164 = null, phone_raw = _m065.phone(10) where id = md5('m065:cand:p1')::uuid;
    perform _m065.chk('P raw only is no record', (_m065.pick(10))->>'kind' = 'no_record');
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
end;
$$;

-- ═══ D. Decision rows ═══════════════════════════════════════════════════════════════════════
-- p_people known numbers with p_calls call rows each, all at p_at.
create function _m065.flood(p_people integer, p_calls integer, p_at timestamptz) returns void language sql as $$
  insert into screening_v2.phone_inbound_calls
    (plivo_call_uuid, greeting, caller_sha256, caller_valid, step, outcome, route, created_at, updated_at)
  select _m065.cu('fl' || p || '.' || c), 'open', screening_v2.sha256_hex('m065 flood ' || p), true, 'done', 'no_key', 'recorded', p_at, p_at
    from generate_series(1, p_people) p, generate_series(1, p_calls) c; $$;

-- Compares a routed call with what phone_callback_answer alone writes for the same caller.
create function _m065.alone(p_n integer, p_now timestamptz) returns screening_v2.phone_inbound_calls language plpgsql as $$
declare r screening_v2.phone_inbound_calls;
begin
  begin
    perform screening_v2.phone_callback_answer(_m065.cu('alone'), _m065.phone(p_n), _m065.phone(999999), p_now);
    r := _m065.row('alone');
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  return r;
end;
$$;

do $$
declare
  r jsonb; w screening_v2.phone_inbound_calls; v screening_v2.phone_inbound_calls; e uuid; e2 uuid; a uuid; s text; g integer; v_sha text; t text; sw text;
begin
  v_sha := screening_v2.sha256_hex(_m065.phone(20));
  -- 1 closed; 3 halt; 4 pilot; 5, 6 unknown.
  begin
    e := _m065.fx('d', 'eligible', 20);
    r := _m065.ans('c1', _m065.phone(20), _m065.at(0, 11 * 3600)); w := _m065.row('c1');
    perform _m065.chk('D1', r->>'route' = 'recorded' and r->>'greeting' = 'closed' and w.bot_fallback is null and w.caller_sha256 is null, r::text);
    update screening_v2.phone_control set halted_at = _m065.at(-1), halt_reason = 'operator_pause', halt_actor_id = md5('m065:owner')::uuid where control_key = 'default';
    r := _m065.ans('c3', _m065.phone(20), _m065.at(0), p_halt => true); w := _m065.row('c3');
    perform _m065.chk('D3', r->>'route' = 'recorded' and w.caller_sha256 is null, r::text);
    foreach t in array array['pilot', 'ALL', 'all ', ''] loop
      r := _m065.ans('c4' || t, _m065.phone(20), _m065.at(0), t, null); w := _m065.row('c4' || t);
      perform _m065.chk('D4 no list ' || t, r->>'route' = 'recorded' and w.caller_sha256 is null and w.matched_engagement_id is null, r::text);
      r := _m065.ans('c4e' || t, _m065.phone(20), _m065.at(0), t, '{}'::text[]);
      perform _m065.chk('D4 empty list ' || t, r->>'route' = 'recorded', r::text);
      r := _m065.ans('c4o' || t, _m065.phone(20), _m065.at(0), t, array[repeat('0', 64)]);
      perform _m065.chk('D4 other digest ' || t, r->>'route' = 'recorded', r::text);
    end loop;
    r := _m065.ans('c4n', _m065.phone(20), _m065.at(0), null, null);
    perform _m065.chk('D4 null audience', r->>'route' = 'recorded', r::text);
    r := _m065.ans('c5', null, _m065.at(0));
    perform _m065.chk('D5 recorded', r->>'route' = 'recorded', r::text);
    r := _m065.ans('c5c', null, _m065.at(0), p_clips => true); w := _m065.row('c5c');
    perform _m065.chk('D5 clips', r->>'route' = 'unknown_clips' and w.greeting = 'open' and w.step = 'done' and w.outcome = 'unmatched', r::text);
    r := _m065.ans('c6c', _m065.phone(21), _m065.at(0), p_clips => true); w := _m065.row('c6c');
    perform _m065.chk('D6 clips', r->>'route' = 'unknown_clips' and w.caller_sha256 is null and w.matched_candidate_id is null, r::text);
    -- The halt is not read unless asked, and a listed digest passes the pilot.
    r := _m065.ans('c4ok', _m065.phone(20), _m065.at(0), 'pilot', array[repeat('0', 64), v_sha]);
    perform _m065.chk('D4 listed', r->>'route' = 'bot', r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- 7: a caller with a record and no recent dial is limited on the seventh call in 24 h.
  begin
    e := _m065.fx('d', 'completed', 20);
    for g in 1..6 loop
      r := _m065.ans('l' || g, _m065.phone(20), _m065.at(0, g)); w := _m065.row('l' || g);
      perform _m065.chk('D7 digest kept ' || g, r->>'greeting' = 'open' and w.caller_sha256 = v_sha and w.matched_engagement_id is null, r::text);
    end loop;
    r := _m065.ans('l7', _m065.phone(20), _m065.at(0, 7)); w := _m065.row('l7');
    perform _m065.chk('D7', r->>'route' = 'recorded' and w.greeting = 'limited' and w.step = 'done' and w.outcome = 'rate_limited' and w.bot_fallback is null, r::text);
    r := _m065.ans('l8', _m065.phone(20), _m065.at(1, 8));
    perform _m065.chk('D7 next day', r->>'greeting' = 'open', r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- 7 in the pilot: a listed caller has no per-caller limit, with or without a recent dial (the second is
  -- phone_callback_answer's own half). The limit for all callers, and audience `all`, are as before.
  foreach s in array array['no dial','dialled'] loop
    begin
      e := _m065.fx('d', 'eligible', 20);
      if s = 'dialled' then a := _m065.dial(e, 'initial', _m065.at(-1)); perform _m065.post(a, 'call.no_answer', _m065.at(-1, 30)); end if;
      for g in 1..7 loop
        r := _m065.ans('pl' || g, _m065.phone(20), _m065.at(0, g * 10), 'pilot', array[v_sha]); w := _m065.row('pl' || g);
        perform _m065.chk('D7 pilot ' || s || ' ' || g, r->>'route' = 'bot' and r->>'greeting' = 'open' and w.greeting = 'open' and w.step = 'greeted' and w.outcome is null and w.caller_sha256 = v_sha, r::text);
        perform screening_v2.end_phone_inbound_attempt_unbridged((r->>'attempt_id')::uuid, 'barrier', _m065.at(0, g * 10 + 1));
      end loop;
      r := _m065.ans('plall', _m065.phone(20), _m065.at(0, 80)); w := _m065.row('plall');
      perform _m065.chk('D7 all ' || s, r->>'route' = 'recorded' and r->>'greeting' = 'limited' and w.step = 'done' and w.outcome = 'rate_limited', r::text);
      r := _m065.ans('plother', _m065.phone(20), _m065.at(0, 81), 'pilot', array[repeat('0', 64)]);
      perform _m065.chk('D7 not listed ' || s, r->>'route' = 'recorded', r::text);
      r := _m065.ans('plnight', _m065.phone(20), _m065.at(0, 11 * 3600), 'pilot', array[v_sha]);
      perform _m065.chk('D7 pilot at night ' || s, r->>'route' = 'recorded' and r->>'greeting' = 'closed', r::text);
      -- 120 calls in the last hour from twenty people we have a record of: the next one is refused in both audiences.
      perform _m065.flood(20, 6, _m065.at(0, 82));
      perform _m065.chk('D7 hour full ' || s, screening_v2.phone_inbound_hour_full(_m065.cu('next'), _m065.at(0, 90)));
      foreach t in array array['pilot','all'] loop
        r := _m065.ans('g121' || t, _m065.phone(20), _m065.at(0, 90), t, array[v_sha]); w := _m065.row('g121' || t);
        perform _m065.chk('D7 the 121st ' || t || ' ' || s, r->>'route' = 'recorded' and r->>'greeting' = 'limited' and w.outcome = 'rate_limited' and w.step = 'done', r::text);
      end loop;
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;

  -- 7, the hourly limit. Neither 120 calls of strangers, nor 120 of one known number, nor 19 known numbers with
  -- 50 each keep the bot from another caller with a record; 20 numbers with six each do. With the bot switched
  -- off every case gives phone_callback_answer's `limited`.
  foreach s in array array['no dial','dialled'] loop
    foreach t in array array['strangers','one number','19 numbers','20 numbers'] loop
      foreach sw in array array['on','off'] loop
        begin
          e := _m065.fx('d', 'eligible', 20);
          if s = 'dialled' then a := _m065.dial(e, 'initial', _m065.at(-1)); perform _m065.post(a, 'call.no_answer', _m065.at(-1, 30)); end if;
          case t when 'strangers' then
              perform screening_v2.phone_callback_answer(_m065.cu('flood' || n), case when n % 2 = 0 then _m065.phone(500000 + n) end, null, _m065.at(0, -60))
                 from generate_series(1, 120) n;
            when 'one number' then perform _m065.flood(1, 120, _m065.at(0, -60));
            when '19 numbers' then perform _m065.flood(19, 50, _m065.at(0, -60));
            else perform _m065.flood(20, 6, _m065.at(0, -60));
          end case;
          perform _m065.chk('D7 hourly rows ' || t, (select count(*) from screening_v2.phone_inbound_calls where created_at = _m065.at(0, -60)
             and (caller_sha256 is null) = (t = 'strangers')) = case t when '19 numbers' then 950 else 120 end);
          update screening_v2.phone_dial_rules set inbound_bot_on = (sw = 'on') where id;
          v := _m065.alone(20, _m065.at(0));
          perform _m065.chk('D7 today''s answer is limited', v.greeting = 'limited' and v.step = 'done');
          r := _m065.ans('st', _m065.phone(20), _m065.at(0)); w := _m065.row('st');
          if t <> '20 numbers' and sw = 'on' then
            perform _m065.chk('D7 not full: ' || t || ', ' || s, r->>'route' = 'bot' and r->>'greeting' = 'open'
              and w.greeting = 'open' and w.step = 'greeted' and w.outcome is null and w.caller_sha256 = v_sha, r::text);
            -- Nobody else gains: a stranger, a caller outside the pilot list, a seventh call, the night.
            r := _m065.ans('st2', _m065.phone(21), _m065.at(0, 1), 'all', null, true); w := _m065.row('st2');
            perform _m065.chk('D7 a stranger stays limited ' || s, r->>'route' = 'recorded' and r->>'greeting' = 'limited' and w.step = 'done' and w.outcome = 'rate_limited', r::text);
            r := _m065.ans('st3', _m065.phone(20), _m065.at(0, 2), 'pilot', array[repeat('0', 64)]); w := _m065.row('st3');
            perform _m065.chk('D7 not on the list stays limited ' || s, r->>'route' = 'recorded' and r->>'greeting' = 'limited' and w.step = 'done', r::text);
            perform screening_v2.end_phone_inbound_attempt_for_call(_m065.cu('st'), 'barrier', _m065.at(0, 3));
            r := _m065.ans('st4', _m065.phone(20), _m065.at(0, 4), 'pilot', array[v_sha]);
            perform _m065.chk('D7 a listed caller ' || s, r->>'route' = 'bot' and r->>'greeting' = 'open', r::text);
            perform screening_v2.end_phone_inbound_attempt_for_call(_m065.cu('st4'), 'barrier', _m065.at(0, 5));
            update screening_v2.phone_inbound_calls set caller_sha256 = v_sha, route = 'recorded'
             where created_at = _m065.at(0, -60) and plivo_call_uuid in (select _m065.cu(case t when 'strangers' then 'flood' || n else 'fl1.' || n end) from generate_series(1, 6) n);
            r := _m065.ans('st5', _m065.phone(20), _m065.at(0, 6)); w := _m065.row('st5');
            perform _m065.chk('D7 the per-caller limit stays ' || s, r->>'route' = 'recorded' and r->>'greeting' = 'limited' and w.step = 'done' and w.outcome = 'rate_limited', r::text);
          else
            perform _m065.chk('D7 hourly limit, ' || t || ', switch ' || sw || ', ' || s, r->>'route' = 'recorded' and r->>'greeting' = 'limited'
              and r->>'attempt_id' is null and w.greeting = 'limited' and w.step = 'done' and w.outcome = 'rate_limited', r::text);
          end if;
          if sw = 'off' then
            perform _m065.chk('D7 switch off is today''s row ' || t || ' ' || s,
              to_jsonb(w) - array['id','plivo_call_uuid','caller_line_id','route','bot_fallback'] = to_jsonb(v) - array['id','plivo_call_uuid','caller_line_id','route','bot_fallback'],
              to_jsonb(w)::text || to_jsonb(v)::text);
          end if;
          perform _m065.undo();
        exception when sqlstate 'M0650' then null; end;
      end loop;
    end loop;
  end loop;
  begin
    -- At night the limit is not lifted either.
    e := _m065.fx('d', 'eligible', 20);
    perform screening_v2.phone_callback_answer(_m065.cu('flood' || n), null, null, _m065.at(0, 11 * 3600 - 60)) from generate_series(1, 120) n;
    r := _m065.ans('stn', _m065.phone(20), _m065.at(0, 11 * 3600));
    perform _m065.chk('D7 strangers at night', r->>'route' = 'recorded' and r->>'greeting' = 'limited', r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- 0268: after three rounds they are screened like after one: the limit of three is for our own calls.
  begin
    perform _m065.person('d', 20); e := _m065.eng_row('d', 'abandoned_no_answer', 3);
    r := _m065.ans('n', _m065.phone(20), _m065.at(0));
    perform _m065.chk('D row after three rounds', r->>'route' = 'bot' and (_m065.eng((r->>'engagement_id')::uuid)).cycle_number = 4, r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- 8, 9, 10, 12, 13: M064's own match stays; the digest is added.
  foreach s in array array['none','dialing','in_call','pending_prereqs','completed','wrong_number','cancelled','failed','cycle50','rule'] loop
    begin
      if s = 'none' then perform _m065.person('d', 20);
      elsif s in ('dialing','in_call') then
        e := _m065.fx('d', 'eligible', 20);
        a := _m065.dial(e, 'initial', _m065.at(0, -60));
        if s = 'in_call' then perform _m065.post(a, 'call.answered', _m065.at(0, -40)); perform _m065.post(a, 'disclosure.delivered', _m065.at(0, -30)); end if;
      elsif s = 'cycle50' then perform _m065.person('d', 20); e := _m065.eng_row('d', 'abandoned_no_answer', 50);   -- 0268: three rounds are the limit of our own calls only
      elsif s = 'rule' then
        e := _m065.fx('d', 'abandoned_no_answer', 20);
        create or replace function screening_v2.phone_inbound_reopen_closed() returns boolean language sql immutable as 'select false';
      else e := _m065.fx('d', s, 20); end if;
      v := _m065.alone(20, _m065.at(0));
      r := _m065.ans('n', _m065.phone(20), _m065.at(0)); w := _m065.row('n');
      perform _m065.chk('D row ' || s, r->>'route' = 'recorded' and w.bot_fallback = 'not_routable' and w.greeting = 'open'
                        and w.step = 'greeted' and w.outcome is null and w.caller_sha256 = v_sha
                        and w.matched_engagement_id is not distinct from v.matched_engagement_id
                        and w.matched_candidate_id is not distinct from v.matched_candidate_id, r::text);
      perform _m065.chk('D row ' || s || ' no attempt', not exists (select 1 from screening_v2.phone_call_attempts where kind = 'inbound'));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;

  -- 11: the line is taken. The pick stays on the row; a finished screening keeps M064's match.
  begin
    perform _m065.prior('E', 22); perform _m065.ring('E', 22);
    e := _m065.fx('d', 'abandoned_no_answer', 20); e2 := _m065.fx('d2', 'completed', 23);
    r := _m065.ans('full', _m065.phone(20), _m065.at(0, 1)); w := _m065.row('full');
    perform _m065.chk('D11', r->>'route' = 'recorded' and w.bot_fallback = 'capacity' and w.matched_engagement_id = e, r::text);
    perform _m065.chk('D11 no cycle', not exists (select 1 from screening_v2.phone_engagements where application_link_id = md5('m065:link:d')::uuid and cycle_number = 2));
    r := _m065.ans('full2', _m065.phone(23), _m065.at(0, 1)); w := _m065.row('full2');
    perform _m065.chk('D11 finished', w.bot_fallback = 'capacity' and w.matched_engagement_id is null, r::text);
    -- An expired lease is still a live call here.
    r := _m065.ans('full3', _m065.phone(20), _m065.at(0, 90));
    perform _m065.chk('D11 lease', r->>'bot_fallback' = 'capacity', r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- the post-call hold
    create or replace function screening_v2.phone_inbound_postcall_hold() returns interval language sql immutable as $f$ select interval '30 seconds' $f$;
    perform _m065.prior('E', 22); a := _m065.ring('E', 22);
    perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'barrier', _m065.at(0, 5));
    e := _m065.fx('d', 'eligible', 20);
    perform _m065.chk('D11 hold', (_m065.ans('h1', _m065.phone(20), _m065.at(0, 34)))->>'bot_fallback' = 'capacity');
    perform _m065.chk('D11 after hold', (_m065.ans('h2', _m065.phone(20), _m065.at(0, 36)))->>'route' = 'bot');
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- the server hook says no: nothing is kept, not even what the hook wrote
    create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz) returns boolean
      language plpgsql as $f$ begin update screening_v2.phone_dial_rules set reject_talk_seconds = 59; return false; end $f$;
    e := _m065.fx('d', 'eligible', 20);
    r := _m065.ans('srv', _m065.phone(20), _m065.at(0)); w := _m065.row('srv');
    perform _m065.chk('D11 server', r->>'bot_fallback' = 'server' and w.bot_fallback = 'server' and w.matched_engagement_id = e and (_m065.eng(e)).state = 'eligible', r::text);
    perform _m065.chk('D11 server rolled back', (select reject_talk_seconds from screening_v2.phone_dial_rules) <> 59);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- The release hook runs exactly where an earlier request took the server and the caller now gets the
  -- recorded message; a refusal in the same request undoes the take itself.
  begin
    create table _m065.srv (op text, call text);
    create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz) returns boolean
      language sql as $f$ insert into _m065.srv values ('take', p_call_uuid); select true $f$;
    create or replace function screening_v2.phone_inbound_server_release(p_call_uuid text) returns void
      language sql as $f$ insert into _m065.srv values ('release', p_call_uuid) $f$;
    e := _m065.prior('E', 20); a := _m065.ring('E', 20);
    perform _m065.chk('D release bot', (select string_agg(op, ',') from _m065.srv) = 'take');
    perform _m065.chk('D release full line', (_m065.ans('rl', _m065.phone(20), _m065.at(0, 1)))->>'route' = 'recorded'
                      and (select string_agg(op, ',') from _m065.srv) = 'take');
    r := _m065.ans('E20', _m065.phone(20), _m065.at(0, 4));
    perform _m065.chk('D release replay', r->>'route' = 'recorded' and (select string_agg(op || (call = _m065.cu('E20')), ',' order by op) from _m065.srv) = 'releasetrue,taketrue', r::text);
    -- Never taken, or already given back: no second release.
    perform _m065.ans('E20', _m065.phone(20), _m065.at(0, 5));
    perform _m065.chk('D release once', (select count(*) from _m065.srv) = 2);
    delete from _m065.srv;
    update screening_v2.ashby_job_mappings set status = 'paused' where id = md5('m065:map:1')::uuid;
    r := _m065.ans('rr', _m065.phone(20), _m065.at(0, 200));
    perform _m065.chk('D release refusal undone', r->>'bot_fallback' = 'admit_refused' and not exists (select 1 from _m065.srv), r::text);
    update screening_v2.ashby_job_mappings set status = 'enabled' where id = md5('m065:map:1')::uuid;
    r := _m065.ans('re', _m065.phone(20), _m065.at(0, 300)); a := (r->>'attempt_id')::uuid;
    perform screening_v2.phone_inbound_mark_barrier(_m065.cu('re'), _m065.at(0, 303));
    r := _m065.ans('re', _m065.phone(20), _m065.at(0, 304));
    perform _m065.chk('D release not on a live replay', r->>'route' = 'bot' and (select string_agg(op, ',') from _m065.srv) = 'take', r::text);
    perform _m065.post(a, 'call.answered', _m065.at(0, 305)); perform _m065.post(a, 'sip.participant_left', _m065.at(0, 310));
    r := _m065.ans('re', _m065.phone(20), _m065.at(0, 311));
    perform _m065.chk('D release after the call', r->>'route' = 'recorded' and (select count(*) from _m065.srv where op = 'release') = 1, r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- Lock failures: caught, everything of the sub-block undone, the pick kept.
  foreach s in array array['lock_not_available','deadlock_detected'] loop
    begin
      execute format($f$create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz) returns boolean
        language plpgsql as $b$ begin raise exception using errcode = %L; end $b$ $f$, s);
      e := _m065.fx('d', 'abandoned_no_answer', 20);
      r := _m065.ans('lock', _m065.phone(20), _m065.at(0)); w := _m065.row('lock');
      perform _m065.chk('D lock ' || s, r->>'route' = 'recorded' and w.bot_fallback = 'lock_timeout' and w.matched_engagement_id = e and w.caller_sha256 = v_sha, r::text);
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
  begin  -- a cancel is never swallowed
    create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz) returns boolean
      language plpgsql as $f$ begin raise exception using errcode = 'query_canceled'; end $f$;
    e := _m065.fx('d', 'eligible', 20);
    begin
      perform _m065.ans('cancel', _m065.phone(20), _m065.at(0));
      perform _m065.chk('D cancel', false, 'the cancel was swallowed');
    exception when query_canceled then null; end;
    perform _m065.chk('D cancel wrote nothing', (_m065.row('cancel')).id is null);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- Replays.
  begin
    e := _m065.prior('E', 20); a := _m065.ring('E', 20);
    perform _m065.chk('D set session', (screening_v2.phone_inbound_set_session(_m065.cu('E20'), md5('m065:s')::uuid))->>'status' = 'ok');
    perform _m065.chk('D barrier', (screening_v2.phone_inbound_mark_barrier(_m065.cu('E20'), _m065.at(0, 3)))->>'status' = 'ok');
    r := _m065.ans('E20', _m065.phone(20), _m065.at(0, 4));
    perform _m065.chk('D replay after barrier', r->>'route' = 'bot' and (r->>'replay')::boolean and r->>'attempt_id' = a::text
                      and r->>'existing_session_id' = md5('m065:s')::uuid::text and r->>'engagement_id' = e::text, r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin
    e := _m065.prior('E', 20); a := _m065.ring('E', 20);
    perform screening_v2.phone_inbound_set_session(_m065.cu('E20'), md5('m065:s')::uuid);
    r := _m065.ans('E20', _m065.phone(20), _m065.at(0, 4)); w := _m065.row('E20');
    perform _m065.chk('D replay before barrier', r->>'route' = 'recorded' and r->>'room_name' = 'phone-' || md5('m065:s')::uuid::text
                      and w.route = 'recorded' and w.bot_fallback = 'replay' and w.greeted_at = _m065.at(0, 4) and (_m065.att(a)).state = 'abandoned', r::text);
    perform _m065.chk('D first request learns it lost', (screening_v2.phone_inbound_mark_barrier(_m065.cu('E20'), _m065.at(0, 5)))->>'status' = 'not_live'
                      and (screening_v2.phone_inbound_set_session(_m065.cu('E20'), md5('m065:s')::uuid))->>'status' = 'not_live');
    r := _m065.ans('E20', _m065.phone(20), _m065.at(0, 6));
    perform _m065.chk('D second replay', r->>'route' = 'recorded', r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
end;
$$;

-- ═══ A. Admission ═══════════════════════════════════════════════════════════════════════════
do $$
declare l text; e uuid; n uuid; a uuid; b screening_v2.phone_engagements; x screening_v2.phone_call_attempts; g screening_v2.phone_engagements;
  w screening_v2.phone_inbound_calls; r jsonb; s text;
begin
  foreach l in array array['E','A','S','R','N','O'] loop
    begin
      e := _m065.prior(l, 30); b := _m065.eng(e);
      a := _m065.ring(l, 30); x := _m065.att(a); g := _m065.eng(x.engagement_id); w := _m065.row(l || '30');
      perform _m065.chk('A row ' || l, x.kind = 'inbound' and x.state = 'admitted' and x.ist_day_seq = 1 and x.lease_expires_at = _m065.at(0, 60)
                        and x.participant_identity = 'phone-' || x.id::text and x.dial_started_at is null and x.requested_by is null);
      perform _m065.chk('A engagement ' || l, g.state = 'dialing' and g.state_reason is null and g.last_attempt_at = _m065.at(0), _m065.st(g.id));
      perform _m065.chk('A call row ' || l, w.route = 'bot' and w.inbound_attempt_id = a and w.matched_engagement_id = g.id and w.greeted_at = _m065.at(0) and w.step = 'greeted' and w.greeting = 'open');
      perform _m065.chk('A no dial job ' || l, not exists (select 1 from screening_v2.job_queue where dedup_key = 'phone.dial:' || a::text));
      if l in ('N','O') then
        perform _m065.chk('A new cycle ' || l, g.id <> e and g.cycle_number = 2 and g.inbound_only and g.no_answer_limit = 1 and x.inbound_prior_state = 'eligible'
                          and x.inbound_prior_state_reason = case l when 'O' then 'inbound_opted_out' else 'inbound_waiting' end);
        perform _m065.chk('A request ' || l, exists (select 1 from screening_v2.phone_rescreen_requests q where q.new_engagement_id = g.id and q.predecessor_engagement_id = e and q.source = 'automation'));
      else
        perform _m065.chk('A prior ' || l, g.id = e and not g.inbound_only and x.inbound_prior_state = b.state
          and x.inbound_prior_next_eligible_at is not distinct from b.next_eligible_at
          and x.inbound_prior_state_reason is not distinct from b.state_reason
          and x.inbound_prior_last_attempt_at is not distinct from b.last_attempt_at
          and x.prior_engagement_state = case b.state when 'awaiting_retry' then 'eligible' else b.state end);
      end if;
      perform _m065.chk('A suppression ' || l, (l = 'O') = exists (select 1 from screening_v2.phone_suppressions where phone_sha256 = screening_v2.sha256_hex(_m065.phone(30))));
      if l = 'S' then perform _m065.chk('A slot stays live', exists (select 1 from screening_v2.phone_appointments where engagement_id = e and status = 'scheduled')); end if;
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;

  -- Every refusal undoes the cycle and the attempt and keeps the pick.
  foreach s in array array['mapping','link','consent','expired','phone','line','fleet','halt'] loop
    foreach l in array array['E','N'] loop
      begin
        e := _m065.prior(l, 30);
        if s = 'mapping' then update screening_v2.ashby_job_mappings set status = 'paused' where id = md5('m065:map:1')::uuid;
        elsif s = 'link' then update screening_v2.ashby_application_links set lifecycle = 'cancelled' where id = md5('m065:link:' || lower(l) || '30')::uuid;
        elsif s = 'consent' then update screening_v2.consent_records set status = 'withdrawn' where candidate_id = md5('m065:cand:' || lower(l) || '30')::uuid;
        elsif s = 'expired' then update screening_v2.consent_records set expires_at = _m065.at(-1) where candidate_id = md5('m065:cand:' || lower(l) || '30')::uuid;
        elsif s = 'phone' then update screening_v2.candidates set phone_valid = false where id = md5('m065:cand:' || lower(l) || '30')::uuid;
        elsif s = 'line' then
          -- Somebody else on the same number is on an outbound call: a closed record, so the pick stays.
          n := _m065.fx('other', 'eligible', 31);
          perform _m065.dial(n, 'initial', _m065.at(0, -20));
          update screening_v2.candidates set phone_e164 = _m065.phone(30) where id = md5('m065:cand:other')::uuid;
        elsif s = 'fleet' then
          create or replace function screening_v2.phone_max_concurrent() returns integer language sql immutable as 'select 0';
        end if;
        if s = 'halt' then
          update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
          create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz) returns boolean
            language plpgsql as $f$ begin update screening_v2.phone_control set halted_at = p_now, halt_reason = 'operator_pause', halt_actor_id = md5('m065:owner')::uuid; return true; end $f$;
        end if;
        r := _m065.ans('rf', _m065.phone(30), _m065.at(0), p_halt => (s = 'halt')); w := _m065.row('rf');
        if s = 'line' then
          perform _m065.chk('A line ' || l, r->>'route' = 'recorded' and w.bot_fallback = 'not_routable', r::text);
        else
          perform _m065.chk('A refusal ' || s || ' ' || l, r->>'route' = 'recorded' and r->>'attempt_id' is null
                            and w.bot_fallback = case s when 'fleet' then 'capacity' else 'admit_refused' end
                            and w.matched_engagement_id = e and w.caller_sha256 is not null, r::text || ' ' || coalesce(w.bot_fallback, '-'));
        end if;
        perform _m065.chk('A undone ' || s || ' ' || l, not exists (select 1 from screening_v2.phone_call_attempts where kind = 'inbound')
                          and not exists (select 1 from screening_v2.phone_engagements where inbound_only));
        perform _m065.undo();
      exception when sqlstate 'M0650' then null; end;
    end loop;
  end loop;

  -- The outbound admission can never create one, and the two never share a person.
  begin
    e := _m065.prior('E', 30);
    perform _m065.chk('A outbound kind', (screening_v2.admit_phone_attempt(e, 'inbound', 'x', 60, _m065.at(0)))->>'status' = 'invalid_kind');
    a := _m065.ring('E', 30); n := _m065.fx('line2', 'eligible', 30, 2);
    perform _m065.chk('A guard A', (screening_v2.admit_phone_attempt(n, 'initial', 'x', 60, _m065.at(0, 5)))->>'status' = 'candidate_call_in_flight');
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
end;
$$;

-- ═══ S. The event table ═════════════════════════════════════════════════════════════════════
-- One case: prior state p_l, the inbound call answered (or not), one event, the expected end.
create function _m065.restored(p_what text, p_l text, p_att uuid, p_b screening_v2.phone_engagements, p_now timestamptz, p_outcome text)
returns void language plpgsql as $$
declare x screening_v2.phone_call_attempts := _m065.att(p_att); g screening_v2.phone_engagements := _m065.eng(x.engagement_id); v_state text; v_next timestamptz;
begin
  v_state := case p_l when 'S' then 'scheduled' when 'R' then 'reconnecting' else 'eligible' end;
  v_next  := case when p_l in ('S','R') then p_b.next_eligible_at else _m065.tomorrow(p_now) end;
  perform _m065.chk(p_what || ' attempt', x.state = 'ended' and x.outcome_class = p_outcome and x.lease_token is null and x.ended_at = p_now and x.rejection is null, x.state || '/' || coalesce(x.outcome_class, '-'));
  -- A cleared marker takes its own reason with it.
  perform _m065.chk(p_what || ' engagement', g.state = v_state and g.terminal_at is null
    and g.state_reason is not distinct from case when p_l = 'N' and not g.inbound_only then null else x.inbound_prior_state_reason end and g.next_eligible_at is not distinct from v_next, _m065.st(g.id));
  if p_l not in ('N','O') then
    perform _m065.chk(p_what || ' no charge', g.no_answer_attempts = p_b.no_answer_attempts and g.reconnects_used = p_b.reconnects_used
      and g.provider_failures = p_b.provider_failures and g.epoch = p_b.epoch and g.session_id is not distinct from p_b.session_id);
  end if;
  perform _m065.chk(p_what || ' no new suppression', _m065.listed() = case when p_l = 'O' then 1 else 0 end);
  if p_l = 'S' then perform _m065.chk(p_what || ' booking stays', exists (select 1 from screening_v2.phone_appointments where engagement_id = g.id and status = 'scheduled' and starts_at = _m065.at(1))); end if;
end;
$$;

do $$
declare
  l text; v text; e uuid; a uuid; b screening_v2.phone_engagements; g screening_v2.phone_engagements; x screening_v2.phone_call_attempts;
  r jsonb; m jsonb; ev text; t timestamptz := _m065.at(0, 20); v_only boolean; n integer := 0;
begin
  foreach l in array array['E','A','S','R','N','O'] loop
    -- Rows 11, 12a, 12b, 14, 15, 16 (for R: on a consented-live continuation, P1r).
    foreach v in array array['sip.participant_left','sip.connection_aborted','recon','candidate.deferred_pre_disclosure','busy','wrong_person',
                             'candidate.wrong_number','consent.failed'] loop
      begin
        e := _m065.prior(l, 40); b := _m065.eng(e); a := _m065.ring(l, 40, true);
        g := _m065.eng((_m065.att(a)).engagement_id);
        if l not in ('N','O') then b.epoch := g.epoch; end if;
        ev := case when v in ('busy','wrong_person') then 'candidate.deferred_pre_disclosure' when v = 'recon' then 'sip.participant_left' else v end;
        m  := case when v in ('busy','wrong_person') then jsonb_build_object('inbound_deferral', v) end;
        r  := _m065.must('S ' || v || ' ' || l, _m065.post(a, ev, t, m, case when v = 'recon' then 'reconciliation' else 'internal' end));
        perform _m065.restored('S ' || v || ' ' || l, l, a, b, t, case when v = 'consent.failed' then 'consent_failed' else 'abandoned_pre_disclosure' end);
        x := _m065.att(a); g := _m065.eng(x.engagement_id);
        perform _m065.chk('S note ' || v || ' ' || l, x.inbound_note is not distinct from case when v in ('wrong_person','candidate.wrong_number') then 'wrong_person' end);
        perform _m065.chk('S marker ' || v || ' ' || l, g.inbound_only = case when l = 'O' then true when l = 'N' then v <> 'busy' else false end, _m065.st(g.id));
        perform _m065.chk('S no dial today ' || v || ' ' || l, l in ('S','R') or not exists (select 1 from screening_v2.list_phone_due(_m065.at(0, 7200), 200, 60, g.id, false)));
        -- The same event again writes nothing.
        b := _m065.eng(g.id);
        r := _m065.post(a, ev, t + interval '1 second', m, case when v = 'recon' then 'reconciliation' else 'internal' end);
        perform _m065.chk('S duplicate ' || v || ' ' || l, (r->>'duplicate')::boolean and _m065.eng(g.id) = b, r::text);
        n := n + 1;
        perform _m065.undo();
      exception when sqlstate 'M0650' then null; end;
    end loop;

    -- Row 9; and events that name an ended inbound attempt while something else is dialling.
    begin
      e := _m065.prior(l, 40); a := _m065.ring(l, 40, true); g := _m065.eng((_m065.att(a)).engagement_id);
      r := _m065.post(a, 'classify.machine', t);
      perform _m065.chk('S machine ' || l, r->>'ignored_reason' = 'unexpected_event' and _m065.eng(g.id) = g and (_m065.att(a)).state = 'human', r::text);
      r := _m065.post(a, 'sip.originate_timeout', t);
      perform _m065.chk('S originate when answered ' || l, r->>'ignored_reason' = 'unexpected_event' and _m065.eng(g.id) = g, r::text);
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;

    -- Row 10: never answered, a provider verdict.
    foreach v in array array['call.no_answer','call.busy','call.failed','sip.originate_timeout','sip.originate_rejected_busy','sip.originate_rejected_transport','consent.failed'] loop
      begin
        e := _m065.prior(l, 40); b := _m065.eng(e); a := _m065.ring(l, 40);
        r := _m065.must('S ' || v || ' ' || l, _m065.post(a, v, t)); x := _m065.att(a); g := _m065.eng(x.engagement_id);
        perform _m065.chk('S10 ' || v || ' ' || l, x.state = 'abandoned' and x.abandon_reason = 'infra_deferred' and x.outcome_class is null
          and g.state = x.inbound_prior_state and g.no_answer_attempts = case when l = 'A' then 1 else 0 end
          and r->>'engagement_state' = g.state and r->>'attempt_state' = 'abandoned', r::text || _m065.st(g.id));
        perform _m065.undo();
      exception when sqlstate 'M0650' then null; end;
    end loop;

    -- Rows 17, 18 (21 for R), 26: an opt-out is always an opt-out.
    foreach v in array array['disclosure.refused','candidate.opt_out','in_call'] loop
      begin
        e := _m065.prior(l, 40); a := _m065.ring(l, 40, true);
        if v = 'in_call' then perform _m065.must('S to in_call', _m065.post(a, case when l = 'R' then 'consent.resumed' else 'disclosure.delivered' end, _m065.at(0, 10))); end if;
        r := _m065.must('S ' || v || ' ' || l, _m065.post(a, case when v = 'in_call' then 'candidate.opt_out' else v end, t));
        x := _m065.att(a); g := _m065.eng(x.engagement_id);
        perform _m065.chk('S opt-out ' || v || ' ' || l, g.state = 'opted_out' and g.terminal_at = t and x.outcome_class = 'opt_out' and x.inbound_note = 'opt_out_inbound', _m065.st(g.id));
        perform _m065.chk('S opt-out suppressed ' || v || ' ' || l, (select count(*) from screening_v2.phone_suppressions where candidate_id = g.candidate_id) = 1);
        perform _m065.chk('S opt-out slots ' || v || ' ' || l, not exists (select 1 from screening_v2.phone_appointments where engagement_id = g.id and status in ('scheduled','confirmed')));
        perform _m065.undo();
      exception when sqlstate 'M0650' then null; end;
    end loop;

    -- Rows 19 and 22: consent clears the marker, unless the person is on the do-not-call list.
    begin
      e := _m065.prior(l, 40); b := _m065.eng(e); a := _m065.ring(l, 40, true); g := _m065.eng((_m065.att(a)).engagement_id);
      ev := case when l = 'R' then 'consent.resumed' else 'disclosure.delivered' end;
      perform _m065.must('S consent ' || l, _m065.post(a, ev, t));
      b := _m065.eng(g.id);
      perform _m065.chk('S consent state ' || l, b.state = 'in_call' and b.epoch = g.epoch + 1 and b.inbound_only = (l = 'O') and b.reconnects_used = case when l = 'R' then 1 else 0 end, _m065.st(b.id));
      perform _m065.chk('S consent duplicate ' || l, (_m065.post(a, ev, t + interval '1 second'))->>'duplicate' = 'true' and _m065.eng(g.id) = b);

      -- Row 28: "wrong number" after consent leaves the screening open.
      begin
        perform _m065.must('S28 ' || l, _m065.post(a, 'candidate.wrong_number', _m065.at(0, 60)));
        x := _m065.att(a); b := _m065.eng(g.id);
        perform _m065.chk('S28 ' || l, x.state = 'ended' and x.outcome_class = 'wrong_number' and x.inbound_note = 'wrong_person'
          and b.state = case when l = 'S' then 'scheduled' else 'eligible' end and b.terminal_at is null and b.session_id is null
          and (l = 'S' or b.next_eligible_at >= _m065.tomorrow(_m065.at(0))), _m065.st(b.id));
        perform _m065.chk('S28 no suppression ' || l, _m065.listed() = case when l = 'O' then 1 else 0 end);
        perform _m065.undo();
      exception when sqlstate 'M0650' then null; end;

      -- Rows 23, 24, 27: the ordinary terminal results; every live slot goes.
      foreach v in array array['assessment.aborted','candidate.not_interested'] loop
        begin
          perform _m065.must('S ' || v || ' ' || l, _m065.post(a, v, _m065.at(0, 60)));
          perform _m065.chk('S ' || v || ' ' || l, (_m065.eng(g.id)).state = case v when 'assessment.aborted' then 'failed' else 'cancelled' end
            and not exists (select 1 from screening_v2.phone_appointments where engagement_id = g.id and status in ('scheduled','confirmed')));
          perform _m065.undo();
        exception when sqlstate 'M0650' then null; end;
      end loop;

      -- Row 25: a drop after consent, in hours and after hours.
      begin
        perform _m065.must('S25 ' || l, _m065.post(a, 'sip.participant_left', _m065.at(0, 60), null, 'reconciliation'));
        perform _m065.chk('S25 ' || l, (_m065.eng(g.id)).state = 'reconnecting' and ((_m065.eng(g.id)).state_reason = 'inbound_opted_out') is not distinct from case when l = 'O' then true when (_m065.eng(g.id)).state_reason is null then null else false end, _m065.st(g.id));
        v_only := exists (select 1 from screening_v2.list_phone_due(_m065.at(0, 3600), 200, 60, g.id, false));
        perform _m065.chk('S25 due ' || l, v_only = (l <> 'O'), 'due=' || v_only);
        perform _m065.undo();
      exception when sqlstate 'M0650' then null; end;
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
  raise notice 'm065 restore cases: %', n;

  -- A drop at 21:05 on a cycle opened at 20:50: the morning slot is dialled.
  begin
    e := _m065.prior('N', 40);
    r := _m065.ans('late', _m065.phone(40), _m065.at(0, 9.8333 * 3600)); a := (r->>'attempt_id')::uuid;
    perform _m065.chk('S late', r->>'route' = 'bot', r::text);
    perform _m065.post(a, 'call.answered', _m065.at(0, 9.84 * 3600));
    perform _m065.post(a, 'disclosure.delivered', _m065.at(0, 9.85 * 3600));
    g := _m065.eng((_m065.att(a)).engagement_id);
    perform _m065.must('S late drop', _m065.post(a, 'sip.participant_left', _m065.at(0, 10.0834 * 3600), null, 'reconciliation'));
    perform _m065.chk('S late state', (_m065.eng(g.id)).state = 'scheduled' and (_m065.eng(g.id)).state_reason = 'window_closed' and not (_m065.eng(g.id)).inbound_only, _m065.st(g.id));
    perform _m065.chk('S late not tonight', not exists (select 1 from screening_v2.list_phone_due(_m065.at(0, 10.2 * 3600), 200, 60, g.id, false)));
    perform _m065.chk('S late next morning', exists (select 1 from screening_v2.list_phone_due(_m065.tomorrow(_m065.at(0)) + interval '1 minute', 200, 60, g.id, false)), _m065.st(g.id));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- A late event about an ended inbound attempt never touches the outbound call that follows it.
  begin
    e := _m065.prior('E', 40); a := _m065.ring('E', 40);
    perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'barrier', _m065.at(0, 5));
    perform _m065.dial(e, 'initial', _m065.at(0, 300)); g := _m065.eng(e);
    foreach v in array array['candidate.wrong_number','consent.failed','classify.machine','sip.originate_timeout','call.no_answer','sip.participant_left','candidate.deferred_pre_disclosure'] loop
      r := _m065.post(a, v, _m065.at(0, 310));
      perform _m065.chk('S stale ' || v, r->>'ignored_reason' = 'unexpected_event' and _m065.eng(e) = g, r::text);
    end loop;
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
end;
$$;

-- ═══ U. Never reached the bot ═══════════════════════════════════════════════════════════════
do $$
declare l text; e uuid; a uuid; b screening_v2.phone_engagements; g screening_v2.phone_engagements; x screening_v2.phone_call_attempts; r jsonb; w screening_v2.phone_inbound_calls; v timestamptz;
begin
  foreach l in array array['E','A','S','R','N','O'] loop
    begin
      e := _m065.prior(l, 50);
      if l = 'E' then update screening_v2.phone_engagements set next_eligible_at = _m065.at(1), state_reason = 'call_now' where id = e; end if;
      b := _m065.eng(e); a := _m065.ring(l, 50);
      r := screening_v2.end_phone_inbound_attempt_for_call(_m065.cu(l || '50'), 'barrier', _m065.at(0, 6));
      x := _m065.att(a); g := _m065.eng(x.engagement_id); w := _m065.row(l || '50');
      perform _m065.chk('U ended ' || l, r->>'status' = 'ended' and x.state = 'abandoned' and x.abandon_reason = 'infra_deferred', r::text);
      v := case when l = 'E' then _m065.at(1) else _m065.at(0, 126) end;
      perform _m065.chk('U state ' || l, g.next_eligible_at = v and g.state = case when l in ('N','O') then 'eligible' else b.state end
        and g.state_reason is not distinct from case when l = 'N' then 'inbound_waiting' when l = 'O' then 'inbound_opted_out' else b.state_reason end
        and g.last_attempt_at is not distinct from case when l in ('N','O') then null else b.last_attempt_at end and g.inbound_only = (l in ('N','O')), _m065.st(g.id));
      perform _m065.chk('U row ' || l, w.route = 'recorded' and w.bot_fallback = 'barrier' and w.greeting = 'open' and w.step = 'greeted' and w.greeted_at = _m065.at(0, 6) and w.matched_engagement_id = g.id and w.outcome is null);
      r := screening_v2.end_phone_inbound_attempt_unbridged(a, 'deadline', _m065.at(0, 9));
      perform _m065.chk('U twice ' || l, r->>'status' = 'already_ended' and _m065.eng(g.id) = g and (_m065.row(l || '50')).bot_fallback = 'barrier', r::text);
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
  begin  -- answered: nothing changes
    e := _m065.prior('E', 50); a := _m065.ring('E', 50, true); g := _m065.eng(e);
    r := screening_v2.end_phone_inbound_attempt_unbridged(a, 'dial_failed', _m065.at(0, 9));
    perform _m065.chk('U answered', r->>'status' = 'answered' and _m065.eng(e) = g and (_m065.row('E50')).route = 'bot', r::text);
    perform _m065.chk('U not found', (screening_v2.end_phone_inbound_attempt_for_call(_m065.cu('nobody'), 'deadline', _m065.at(0)))->>'status' = 'not_found');
    perform _m065.chk('U bad reason', (screening_v2.end_phone_inbound_attempt_unbridged(a, 'whatever', _m065.at(0)))->>'status' = 'invalid');
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- an outbound attempt is not its business
    e := _m065.prior('E', 50); a := _m065.dial(e, 'initial', _m065.at(0)); g := _m065.eng(e);
    perform _m065.chk('U outbound', (screening_v2.end_phone_inbound_attempt_unbridged(a, 'barrier', _m065.at(0, 5)))->>'status' = 'not_found' and _m065.eng(e) = g);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- a missed call, a ring back, a failed bridge: nobody is dialled for two minutes
    e := _m065.fx('u', 'eligible', 50);
    a := _m065.dial(e, 'initial', _m065.at(0, -7000));
    perform _m065.post(a, 'call.no_answer', _m065.at(0, -6970));
    r := _m065.ans('u50', _m065.phone(50), _m065.at(0, 20000)); a := (r->>'attempt_id')::uuid;
    perform _m065.chk('U ring back', r->>'route' = 'bot', r::text);
    perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'barrier', _m065.at(0, 20005));
    perform screening_v2.apply_phone_event('internal', 'retry.same_day_due', null, e, 'm065-same-day', null, null, _m065.at(0, 20010));
    perform _m065.chk('U same-day edge', (_m065.eng(e)).state = 'eligible', _m065.st(e));
    perform _m065.chk('U +60 s', not exists (select 1 from screening_v2.list_phone_due(_m065.at(0, 20065), 200, 60, e, false)));
    perform _m065.chk('U +130 s', exists (select 1 from screening_v2.list_phone_due(_m065.at(0, 20135), 200, 60, e, false)), _m065.st(e));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
end;
$$;

-- ═══ C, L, W, X, J, R, V ════════════════════════════════════════════════════════════════════
do $$
declare
  e uuid; e2 uuid; a uuid; g screening_v2.phone_engagements; b screening_v2.phone_engagements; r jsonb; v text; l text; s uuid; i integer; q integer; v_gate uuid;
begin
  -- C. An answered inbound attempt adds nothing to any outbound count.
  begin
    e := _m065.prior('E', 60); a := _m065.ring('E', 60, true);
    perform _m065.must('C drop', _m065.post(a, 'sip.participant_left', _m065.at(0, 8)));
    perform _m065.chk('C reached', screening_v2.phone_engagement_reached_dials(e) = 0);
    update screening_v2.phone_engagements set next_eligible_at = _m065.at(0) where id = e;
    r := screening_v2.admit_phone_attempt(e, 'initial', 'x', 60, _m065.at(0, 60));
    perform _m065.chk('C same day dial', r->>'status' = 'ok' and (_m065.att((r->>'attempt_id')::uuid)).ist_day_seq = 1, r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- hang-ups before consent: two outbound ones around an inbound one are still two in a row
    e := _m065.prior('E', 60);
    q := screening_v2.phone_max_pre_consent_hangups();
    update screening_v2.phone_dial_rules set reject_limit = 0 where id;
    for i in 1..q loop
      a := _m065.dial(e, 'initial', _m065.at(i, -300));
      perform _m065.post(a, 'call.answered', _m065.at(i, -280));
      perform _m065.must('C hang-up', _m065.post(a, 'sip.participant_left', _m065.at(i, -200)));
      exit when i = q;
      r := _m065.ans('hc' || i, _m065.phone(60), _m065.at(i)); a := (r->>'attempt_id')::uuid;
      perform _m065.post(a, 'call.answered', _m065.at(i, 5));
      perform _m065.must('C inbound hang-up', _m065.post(a, 'sip.participant_left', _m065.at(i, 9)));
      perform _m065.chk('C not closed by the inbound one ' || i, (_m065.eng(e)).terminal_at is null, _m065.st(e));
    end loop;
    perform _m065.chk('C hang-up cap', (_m065.eng(e)).state_reason = 'pre_consent_hangup_limit', _m065.st(e));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- L. A cycle nobody asked us to dial is in no list, admitted by nobody and holds nothing back.
  begin
    e := _m065.prior('N', 60); a := _m065.ring('N', 60);
    perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'barrier', _m065.at(0, 5));
    e := (_m065.att(a)).engagement_id;
    -- The person's other screening on job 2, on the same candidate record.
    insert into screening_v2.ashby_application_links
      (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id, external_resume_file_handle, submitted_at)
    values (md5('m065:link:other')::uuid, 'm065-app-other', 'm065-job-2', 'm065-stage-ai-2', md5('m065:map:2')::uuid, md5('m065:cand:n60')::uuid, repeat('h', 64), _m065.at(-3));
    foreach v in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
      perform screening_v2.advance_ashby_ingestion(md5('m065:link:other')::uuid, v, null, null, null, null);
    end loop;
    insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, created_at, updated_at)
    values (md5('m065:eng:other')::uuid, md5('m065:link:other')::uuid, md5('m065:cand:n60')::uuid, md5('m065:role:2')::uuid, 'eligible', _m065.at(0), _m065.at(0, 60));
    e2 := md5('m065:eng:other')::uuid;
    perform _m065.chk('L not dialable', not screening_v2.phone_due_row_dialable(e, _m065.at(2)));
    perform _m065.chk('L never due', not exists (select 1 from screening_v2.list_phone_due(_m065.at(2), 200, 60, e, false)));
    perform _m065.chk('L sibling free', not screening_v2.phone_due_sibling_blocked(e2, _m065.at(2), 60, false));
    perform _m065.chk('L sibling due', exists (select 1 from screening_v2.list_phone_due(_m065.at(2), 200, 60, null, false) d where d.id = e2));
    perform _m065.chk('L warm notice', not screening_v2.whatsapp_row_ready(e, _m065.at(2), false) and screening_v2.whatsapp_row_ready(e2, _m065.at(2), false));
    r := screening_v2.admit_phone_attempt(e, 'initial', 'x', 60, _m065.at(2));
    perform _m065.chk('L admission', r = jsonb_build_object('status', 'state_not_admissible', 'state', 'eligible'), r::text);
    -- Without the marker the same rows behave as before: the older one is due and holds the other.
    update screening_v2.phone_engagements set inbound_only = false where id = e;
    perform _m065.chk('L without the marker', screening_v2.phone_due_row_dialable(e, _m065.at(2)));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- the test-gate admission refuses through the same line
    e := _m065.prior('N', 60); a := _m065.ring('N', 60);
    perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'barrier', _m065.at(0, 5));
    e := (_m065.att(a)).engagement_id;
    update screening_v2.phone_control set halted_at = _m065.at(-1), halt_reason = 'operator_pause', halt_actor_id = md5('m065:owner')::uuid where control_key = 'default';
    insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, expires_at, created_at)
    values ((_m065.eng(e)).candidate_id, e, md5('m065:owner')::uuid, 'm065-gate', _m065.at(0, 1800), _m065.at(0, 100)) returning id into v_gate;
    r := screening_v2.admit_phone_test_attempt(v_gate, e, 'initial', 'x', 60, _m065.at(0, 200));
    perform _m065.chk('L test gate', r->>'constraint' = 'state_not_admissible', r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- the person's next application to the same job is not held
    e := _m065.prior('N', 60); a := _m065.ring('N', 60);
    perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'barrier', _m065.at(0, 5));
    perform _m065.person('again', 60);
    r := screening_v2.ensure_ashby_phone_engagement(md5('m065:link:again')::uuid, _m065.at(0, 600));
    perform _m065.chk('L next application', r->>'status' = 'eligible', r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;
  begin  -- same, while a normal open cycle still holds it (today's rule)
    e := _m065.prior('E', 60);
    perform _m065.person('again', 60);
    r := screening_v2.ensure_ashby_phone_engagement(md5('m065:link:again')::uuid, _m065.at(0, 600));
    perform _m065.chk('L ordinary hold stays', r->>'status' = 'duplicate_application', r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- The marker's own rules.
  begin
    e := _m065.prior('N', 60); a := _m065.ring('N', 60, true); e := (_m065.att(a)).engagement_id;
    perform _m065.must('M wrong person', _m065.post(a, 'candidate.deferred_pre_disclosure', _m065.at(0, 20), '{"inbound_deferral":"wrong_person"}'));
    perform _m065.chk('M held', screening_v2.phone_inbound_marker_hold(e, false) = 'held_wrong_person' and screening_v2.phone_inbound_clear_marker(e, _m065.at(0, 30), false) = 'held_wrong_person' and (_m065.eng(e)).inbound_only);
    perform _m065.chk('M team may', screening_v2.phone_inbound_marker_hold(e, true) is null);
    -- A later good call by the candidate lifts the hold.
    r := _m065.ans('again', _m065.phone(60), _m065.at(0, 60)); a := (r->>'attempt_id')::uuid;
    perform _m065.chk('M second call', (r->>'engagement_id')::uuid = e, r::text);
    perform _m065.post(a, 'call.answered', _m065.at(0, 65));
    perform _m065.must('M consent', _m065.post(a, 'disclosure.delivered', _m065.at(0, 80)));
    perform _m065.chk('M lifted', not (_m065.eng(e)).inbound_only and screening_v2.phone_inbound_clear_marker(e, _m065.at(0, 90), false) = 'not_marked');
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- W. Ninety days later every sweep has left an unused cycle alone, and it still takes a call.
  begin
    e := _m065.prior('N', 60); a := _m065.ring('N', 60, true); e := (_m065.att(a)).engagement_id;
    insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, external_call_id, status, phone_engagement_id, created_at)
    values ((_m065.eng(e)).candidate_id, (_m065.eng(e)).role_id, 'live', 'livekit', 'phone-m065w', 'created', e, _m065.at(0)) returning id into s;
    update screening_v2.call_sessions set status = 'waiting', waiting_at = _m065.at(0) where id = s;
    perform screening_v2.phone_inbound_set_session(_m065.cu('N60'), s);
    perform _m065.must('W drop', _m065.post(a, 'sip.participant_left', _m065.at(0, 20)));
    perform screening_v2.sweep_phone_orphan_sessions(200, 14400, _m065.at(90));
    perform screening_v2.sweep_phone_stranded_sessions(200, _m065.at(90));
    perform screening_v2.finalize_phone_partial_sessions(200, 180, _m065.at(90));
    perform screening_v2.reclaim_phone_attempt_leases(200, _m065.at(90));
    g := _m065.eng(e);
    perform _m065.chk('W untouched', g.state = 'eligible' and g.inbound_only and g.terminal_at is null, _m065.st(e));
    r := _m065.ans('w90', _m065.phone(60), _m065.at(90));
    perform _m065.chk('W still bridges', r->>'route' = 'bot' and (r->>'engagement_id')::uuid = e, r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- X. Two inbound mismatches, and an inbound one before an outbound one, never release the number.
  begin
    e := _m065.prior('E', 60);
    update screening_v2.candidates set ashby_phone_applied_at = _m065.at(-5) where id = (_m065.eng(e)).candidate_id;
    for i in 1..2 loop
      r := _m065.ans('x' || i, _m065.phone(60), _m065.at(0, i * 100)); a := (r->>'attempt_id')::uuid;
      perform _m065.post(a, 'call.answered', _m065.at(0, i * 100 + 5));
      perform _m065.must('X', _m065.post(a, 'candidate.deferred_pre_disclosure', _m065.at(0, i * 100 + 20), '{"inbound_deferral":"wrong_person"}'));
      -- The ordinary shape the release looks for.
      update screening_v2.phone_engagements set state_reason = 'abandoned_pre_disclosure' where id = e;
      r := screening_v2.release_ashby_number_after_identity_mismatch(a, _m065.at(0, i * 100 + 21));
      perform _m065.chk('X inbound ' || i, r->>'status' = 'not_applicable', r::text);
    end loop;
    perform _m065.chk('X link untouched', (select identity_mismatch_attempt_id is null from screening_v2.ashby_application_links where id = md5('m065:link:e60')::uuid));
    a := _m065.dial(e, 'initial', _m065.at(1));
    perform _m065.post(a, 'call.answered', _m065.at(1, 10));
    perform _m065.must('X outbound', _m065.post(a, 'candidate.deferred_pre_disclosure', _m065.at(1, 20)));
    r := screening_v2.release_ashby_number_after_identity_mismatch(a, _m065.at(1, 21));
    perform _m065.chk('X outbound is the first', r->>'status' = 'first_mismatch_retry', r::text);
    perform _m065.chk('X number kept', (select phone_e164 = _m065.phone(60) from screening_v2.candidates where id = md5('m065:cand:e60')::uuid));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- J. Two calls crossing.
  foreach v in array array['none','callback row','bot row','old bot row','ended early'] loop
    begin
      e := _m065.prior('E', 60);
      if v = 'callback row' then
        perform screening_v2.phone_callback_answer(_m065.cu('j'), _m065.phone(60), null, _m065.at(0, -10));
        update screening_v2.phone_inbound_calls set caller_sha256 = screening_v2.sha256_hex(_m065.phone(60)), matched_engagement_id = e where plivo_call_uuid = _m065.cu('j');
      elsif v <> 'none' then
        insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, caller_sha256, matched_engagement_id, route, inbound_attempt_id, created_at, updated_at, ended_at)
        values (_m065.cu('j'), 'open', screening_v2.sha256_hex(_m065.phone(60)), e, 'bot', md5('m065:ja')::uuid,
                case v when 'old bot row' then _m065.at(-1) when 'ended early' then _m065.at(0, -300) else _m065.at(0, -10) end, _m065.at(0), case when v = 'ended early' then _m065.at(0, -200) end);
      end if;
      a := _m065.dial(e, 'initial', _m065.at(0));
      perform _m065.must('J busy', _m065.post(a, 'call.busy', _m065.at(0, 6)));
      perform _m065.chk('J ' || v, ((_m065.att(a)).rejection is null) = (v = 'bot row'), coalesce((_m065.att(a)).rejection, 'null'));
      if v = 'none' then
        r := _m065.ans('jb', _m065.phone(60), _m065.at(0, 30));
        perform _m065.chk('J cleared by the ring back', r->>'route' = 'bot' and (_m065.att(a)).rejection is null, r::text);
      elsif v = 'callback row' then
        r := _m065.ans('jb', _m065.phone(60), _m065.at(0, 90));
        perform _m065.chk('J too late to clear', (_m065.att(a)).rejection = 'declined', r::text);
      end if;
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
  begin  -- the clear survives a refused admission, and a lock it cannot get only skips it
    e := _m065.prior('E', 60); a := _m065.dial(e, 'initial', _m065.at(0));
    perform _m065.post(a, 'call.busy', _m065.at(0, 6));
    update screening_v2.ashby_job_mappings set status = 'paused' where id = md5('m065:map:1')::uuid;
    begin
      r := _m065.ans('jr', _m065.phone(60), _m065.at(0, 30));
      perform _m065.chk('J refused but cleared', r->>'bot_fallback' = 'admit_refused' and (_m065.att(a)).rejection is null, r::text);
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
    create function _m065.nolock() returns trigger language plpgsql as $f$ begin raise exception using errcode = 'lock_not_available'; end $f$;
    create trigger m065_nolock before update of rejection on screening_v2.phone_call_attempts for each row when (new.rejection is null and old.rejection is not null) execute function _m065.nolock();
    r := _m065.ans('jl', _m065.phone(60), _m065.at(0, 30));
    perform _m065.chk('J clear skipped', r->>'status' = 'ok' and (_m065.att(a)).rejection = 'declined', r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- R. The lease sweep.
  foreach l in array array['E','A','S','R','N','O'] loop
    begin
      e := _m065.prior(l, 60); b := _m065.eng(e); a := _m065.ring(l, 60);
      r := screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 61)); g := _m065.eng((_m065.att(a)).engagement_id);
      perform _m065.chk('R unanswered ' || l, r->>'reclaimed' = '1' and (_m065.att(a)).abandon_reason = 'infra_deferred' and g.state = (_m065.att(a)).inbound_prior_state
        and g.next_eligible_at = _m065.at(0, 181) and (_m065.row(l || '60')).bot_fallback = 'lease_reclaimed' and screening_v2.phone_engagement_reached_dials(g.id) = case when l in ('A','R') then 1 else 0 end, r::text || _m065.st(g.id));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
    begin
      e := _m065.prior(l, 60); b := _m065.eng(e); a := _m065.ring(l, 60, true);
      r := screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 7200)); g := _m065.eng((_m065.att(a)).engagement_id);
      perform _m065.chk('R answered ' || l, r->>'reclaimed' = '1' and g.state = (_m065.att(a)).prior_engagement_state and g.state_reason = 'lease_reclaimed'
        and g.next_eligible_at is not distinct from case when l in ('S','R') then b.next_eligible_at else _m065.tomorrow(_m065.at(0)) end, r::text || _m065.st(g.id));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
  begin  -- outbound reclaim is as before
    e := _m065.prior('E', 60); a := _m065.dial(e, 'initial', _m065.at(0));
    perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 200));
    perform _m065.chk('R outbound', (_m065.att(a)).state = 'abandoned' and (_m065.att(a)).abandon_reason is null and (_m065.eng(e)).next_eligible_at = _m065.at(0, 200) + screening_v2.phone_same_day_retry_delay(), _m065.st(e));
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- V. The worker context and the room check.
  foreach l in array array['E','A','R','N','O'] loop
    begin
      e := _m065.prior(l, 60);
      if l = 'N' then
        insert into screening_v2.phone_call_attempts (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, prior_engagement_state, admitted_at, ended_at)
        values (e, 1, 0, 'initial', 'ended', 'no_answer', screening_v2.phone_ist_date(_m065.at(-9)), 'eligible', _m065.at(-9), _m065.at(-9, 30));
      end if;
      a := _m065.ring(l, 60); s := md5('m065:vs')::uuid;
      perform _m065.chk('V before the session ' || l, screening_v2.phone_session_inbound_context(s) = '{}'::jsonb);
      perform screening_v2.phone_inbound_set_session(_m065.cu(l || '60'), s);
      r := screening_v2.phone_session_inbound_context(s);
      perform _m065.chk('V context ' || l, r->>'call_direction' = 'inbound' and (r->>'inbound_dialled_before')::boolean = (l in ('A','R','N')) and (r->>'inbound_no_dial')::boolean = (l = 'O'), r::text);
      perform _m065.chk('V live ' || l, (select o.found and o.kind = 'inbound' and o.state = 'admitted' from screening_v2.phone_inbound_orphan_read(array[s]) o));
      perform _m065.post(a, 'call.answered', _m065.at(0, 5));
      perform _m065.post(a, 'sip.participant_left', _m065.at(0, 20));
      perform _m065.chk('V context gone ' || l, screening_v2.phone_session_inbound_context(s) = '{}'::jsonb);
      perform _m065.chk('V ended ' || l, (select o.found and o.kind = 'inbound' and o.state = 'ended' and o.ended_at = _m065.at(0, 20) from screening_v2.phone_inbound_orphan_read(array[s]) o));
      if l = 'E' then
        -- The next outbound call uses the same session and room before its attempt is bound to it: the
        -- room must not look like a finished inbound one.
        a := _m065.dial(e, 'initial', _m065.at(1));
        perform _m065.chk('V outbound on the same session', (select o.found and o.kind = 'initial' and o.state = 'admitted' from screening_v2.phone_inbound_orphan_read(array[s]) o));
        perform _m065.chk('V outbound context', screening_v2.phone_session_inbound_context(s) = '{}'::jsonb);
      end if;
      perform _m065.chk('V unknown ' || l, (select not o.found and o.kind is null from screening_v2.phone_inbound_orphan_read(array[md5('m065:none')::uuid]) o));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
end;
$$;

-- The do-not-call list on an inbound call.
do $$
declare l text; e uuid; a uuid; s uuid; g screening_v2.phone_engagements; r jsonb;
begin
  begin  -- somebody on the list with an ordinary open screening: the bot must not promise a call
    e := _m065.prior('E', 62);
    r := screening_v2.suppress_candidate_phone((_m065.eng(e)).candidate_id, 'operator', 'operator', null, _m065.at(0, -60));
    perform _m065.chk('N listed', r->>'status' = 'ok', r::text);
    a := _m065.ring('E', 62); s := md5('m065:ns')::uuid;
    perform screening_v2.phone_inbound_set_session(_m065.cu('E62'), s);
    r := screening_v2.phone_session_inbound_context(s);
    perform _m065.chk('N no dial on an ordinary screening', not (_m065.eng(e)).inbound_only and (r->>'inbound_no_dial')::boolean, r::text);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  -- An opted-out person rings in. The missing row is written, unless the team lifted it after that
  -- screening ended; a lift from before the opt-out, or of somebody else, changes nothing.
  foreach l in array array['no lift','lifted after','lifted before','other person'] loop
    begin
      e := _m065.prior('O', 63);
      if l <> 'no lift' then
        if l = 'other person' then perform _m065.fx('o63x', 'eligible', 64); end if;
        g := _m065.eng(case when l = 'other person' then md5('m065:eng:o63x:1')::uuid else e end);
        r := screening_v2.suppress_candidate_phone(g.candidate_id, 'candidate_opt_out', 'candidate', null, _m065.at(-12));
        perform _m065.chk('N added ' || l, r->>'status' = 'ok', r::text);
        r := screening_v2.release_candidate_phone_suppression(g.candidate_id, null,
               (_m065.eng(e)).terminal_at + case when l = 'lifted before' then interval '-1 hour' else interval '1 hour' end);
        perform _m065.chk('N lifted ' || l, r->>'status' = 'ok' and r->>'released' = '1', r::text);
      end if;
      a := _m065.ring('O', 63); s := md5('m065:nl')::uuid;
      g := _m065.eng((_m065.att(a)).engagement_id);
      perform _m065.chk('N row ' || l, (select count(*) from screening_v2.phone_suppressions where candidate_id = g.candidate_id)
        = case when l = 'lifted after' then 0 else 1 end);
      perform _m065.chk('N reason ' || l, g.inbound_only and (_m065.att(a)).inbound_prior_state_reason
        = case when l = 'lifted after' then 'inbound_waiting' else 'inbound_opted_out' end, _m065.st(g.id));
      perform screening_v2.phone_inbound_set_session(_m065.cu('O63'), s);
      perform _m065.chk('N context ' || l, (screening_v2.phone_session_inbound_context(s)->>'inbound_no_dial')::boolean = (l <> 'lifted after'));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
end;
$$;

-- "Stop calling me" that arrives after the hang-up, while a slot the TEAM booked is still live. The hang-up
-- puts the screening back to scheduled/window_closed; the request must still reach the do-not-call list, and
-- the dial at the slot must be refused.
do $$
declare l text; e uuid; a uuid; r jsonb; t timestamptz := _m065.at(0, 35280);  -- 20:48 IST
begin
  foreach l in array array['after consent','before consent'] loop
    begin
      e := _m065.prior('S', 65);
      if l = 'before consent' then
        update screening_v2.phone_engagements set state_reason = 'window_closed' where id = e;
      end if;
      r := _m065.ans('Q65', _m065.phone(65), t);
      perform _m065.chk('Q taken ' || l, r->>'route' = 'bot', r::text);
      a := (r->>'attempt_id')::uuid;
      perform _m065.must('Q answered ' || l, _m065.post(a, 'call.answered', t + interval '5 seconds'));
      perform _m065.must('Q human ' || l, _m065.post(a, 'classify.human', t + interval '5 seconds'));
      if l = 'after consent' then
        perform _m065.must('Q consent', _m065.post(a, 'disclosure.delivered', t + interval '20 seconds'));
        perform _m065.bind(e, a, t + interval '20 seconds');
      end if;
      perform _m065.must('Q left ' || l, _m065.post(a, 'sip.participant_left', t + interval '14 minutes'));  -- 21:02
      perform _m065.chk('Q back ' || l, (_m065.eng(e)).state = 'scheduled' and (_m065.eng(e)).state_reason = 'window_closed'
        and exists (select 1 from screening_v2.phone_appointments where engagement_id = e and status = 'scheduled' and source = 'hr_manual'), _m065.st(e));
      perform _m065.chk('Q no row yet ' || l, _m065.listed() = 0);
      perform _m065.post(a, 'candidate.opt_out', t + interval '14 minutes 1 second');
      perform _m065.chk('Q one row ' || l, (select count(*) from screening_v2.phone_suppressions where candidate_id = (_m065.eng(e)).candidate_id) = 1
        and _m065.listed() = 1);
      r := screening_v2.admit_phone_attempt(e, 'scheduled', 'm065-out', 180, _m065.at(1));
      perform _m065.chk('Q refused at the slot ' || l, r->>'status' = 'suppressed', r::text);
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
end;
$$;

-- T. A late event of an ENDED attempt while a newer call is on the line. Both attempts carry the same epoch.
create function _m065.late_events() returns text[] language sql immutable as $$
  select array['disclosure.delivered','disclosure.refused','classify.human','classify.machine','sip.participant_joined',
               'candidate.wrong_number','consent.failed','sip.originate_timeout','sip.originate_rejected_busy',
               'sip.originate_rejected_transport']; $$;

-- One late post through the live body or the one without the marked blocks. The index that allows one live
-- attempt per screening refuses to bring an ended attempt back; that error is an answer here.
create function _m065.late_post(p_fn text, p_event text, p_att uuid, p_key text, p_now timestamptz) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  execute format('select %s($1, $2, $3, null, $4, null, null, $5)', p_fn)
    into r using case when p_event like 'sip.%' then 'reconciliation' else 'internal' end, p_event, p_att, p_key, p_now;
  return r;
exception when unique_violation then
  return jsonb_build_object('status', 'unique_violation');
end;
$$;

-- Every late event of p_old, and the consent route, leave the engagement and both attempts as they are.
create function _m065.late(p_tag text, p_eng uuid, p_old uuid, p_now timestamptz) returns void language plpgsql as $$
declare v text; r jsonb; b jsonb := _m065.img(p_eng) - 'ev';
begin
  perform _m065.chk('T dialling ' || p_tag, (_m065.eng(p_eng)).state = 'dialing' and (_m065.att(p_old)).state in ('ended','abandoned')
                    and (_m065.att(p_old)).epoch = (_m065.eng(p_eng)).epoch, _m065.st(p_eng));
  -- The consent route first: the ids of its two events are the ones the worker's single posts would carry.
  begin
    r := screening_v2.consent_and_start_phone_assessment(p_old, md5('m065:nosession')::uuid, (_m065.att(p_old)).epoch, p_now);
  exception when unique_violation then
    r := jsonb_build_object('status', 'unique_violation');
  end;
  perform _m065.chk('T consent route ' || p_tag, r->>'status' = 'consent_start_failed', r::text);
  foreach v in array _m065.late_events() loop
    begin  -- each event alone
      r := _m065.late_post('screening_v2.apply_phone_event', v, p_old, 'm065-late-' || p_old::text || '-' || v, p_now);
      perform _m065.chk('T ' || p_tag || ' ' || v, r->>'status' = 'ignored' and r->>'ignored_reason' = 'unexpected_event', r::text);
      perform _m065.chk('T ' || p_tag || ' ' || v || ' rows', _m065.img(p_eng) - 'ev' = b, _m065.st(p_eng));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
end;
$$;

-- The newer call is a normal call afterwards: consent, then a drop that is recorded on it.
create function _m065.goes_on(p_tag text, p_eng uuid, p_att uuid, p_now timestamptz) returns void language plpgsql as $$
begin
  perform _m065.must('T consent ' || p_tag, _m065.post(p_att, 'disclosure.delivered', p_now));
  perform _m065.chk('T in call ' || p_tag, (_m065.eng(p_eng)).state = 'in_call' and (_m065.att(p_att)).epoch = (_m065.eng(p_eng)).epoch, _m065.st(p_eng));
  perform _m065.must('T drop ' || p_tag, _m065.post(p_att, 'sip.participant_left', p_now + interval '60 seconds'));
  perform _m065.chk('T ended ' || p_tag, (_m065.att(p_att)).state = 'ended' and (_m065.att(p_att)).outcome_class = 'disconnected');
end;
$$;

do $$
declare l text; v text; e uuid; a uuid; b uuid; r jsonb; t timestamptz; i integer; n bigint; v_r jsonb[]; v_i jsonb[]; k integer := 0;
begin
  -- 1. Their call is over, our dial is on the line.
  foreach l in array array['unbridged','hung up'] loop
    begin
      e := _m065.prior('E', 80); a := _m065.ring('E', 80, l = 'hung up');
      if l = 'unbridged' then
        perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'caller_left', _m065.at(0, 10));
      else
        perform _m065.must('T left', _m065.post(a, 'sip.participant_left', _m065.at(0, 30)));
      end if;
      t := greatest((_m065.eng(e)).next_eligible_at, _m065.at(0, 200)) + interval '1 minute';
      b := _m065.dial(e, 'initial', t);
      perform _m065.must('T our call answered', _m065.post(b, 'call.answered', t + interval '10 seconds'));
      perform _m065.late('our dial, ' || l, e, a, t + interval '12 seconds');
      perform _m065.goes_on('our dial, ' || l, e, b, t + interval '20 seconds');
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;

  -- 2. Our dial is over, they ring us: nothing is charged and the call goes on.
  foreach l in array array['no answer','hung up'] loop
    begin
      e := _m065.fx('late', 'eligible', 81);
      a := _m065.dial(e, 'initial', _m065.at(0, -90));
      if l = 'no answer' then
        perform _m065.must('T no answer', _m065.post(a, 'call.no_answer', _m065.at(0, -60)));
      else
        perform _m065.must('T answered', _m065.post(a, 'call.answered', _m065.at(0, -80)));
        perform _m065.must('T hung up', _m065.post(a, 'sip.participant_left', _m065.at(0, -40)));
      end if;
      b := _m065.ring('E', 81, true);
      perform _m065.chk('T same screening', (_m065.att(b)).engagement_id = e);
      perform _m065.late('their call, ' || l, e, a, _m065.at(0, 8));
      perform _m065.goes_on('their call, ' || l, e, b, _m065.at(0, 20));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;

  -- 3. A second call right after the first.
  foreach l in array array['unbridged','hung up'] loop
    begin
      e := _m065.prior('E', 82); a := _m065.ring('E', 82, l = 'hung up');
      if l = 'unbridged' then
        perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'caller_left', _m065.at(0, 10));
      else
        perform _m065.must('T left', _m065.post(a, 'sip.participant_left', _m065.at(0, 10)));
      end if;
      r := _m065.ans('T82again', _m065.phone(82), _m065.at(0, 20));
      perform _m065.chk('T second call taken ' || l, r->>'route' = 'bot' and (_m065.att((r->>'attempt_id')::uuid)).engagement_id = e, r::text);
      b := (r->>'attempt_id')::uuid;
      perform _m065.late('second call before the answer, ' || l, e, a, _m065.at(0, 22));
      perform _m065.must('T second answered', _m065.post(b, 'call.answered', _m065.at(0, 25)));
      perform _m065.goes_on('second call, ' || l, e, b, _m065.at(0, 40));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;

  -- 4. A late "do not call me" is kept: one do-not-call row, and the live call is not touched.
  foreach l in array array['their earlier call','our earlier call'] loop
    begin
      if l = 'their earlier call' then
        e := _m065.prior('E', 83); a := _m065.ring('E', 83, true);
        perform _m065.must('T left', _m065.post(a, 'sip.participant_left', _m065.at(0, 10)));
      else
        e := _m065.fx('late', 'eligible', 83); a := _m065.dial(e, 'initial', _m065.at(0, -90));
        perform _m065.must('T answered', _m065.post(a, 'call.answered', _m065.at(0, -80)));
        perform _m065.must('T hung up', _m065.post(a, 'sip.participant_left', _m065.at(0, -40)));
      end if;
      r := _m065.ans('T83again', _m065.phone(83), _m065.at(0, 20));
      b := (r->>'attempt_id')::uuid;
      perform _m065.chk('T opt-out second call ' || l, b is not null, r::text);
      perform _m065.must('T opt-out answered', _m065.post(b, 'call.answered', _m065.at(0, 25)));
      n := _m065.listed();
      perform _m065.post(a, 'candidate.opt_out', _m065.at(0, 30));
      perform _m065.post(a, 'candidate.opt_out', _m065.at(0, 31));
      r := screening_v2.apply_phone_event('internal', 'candidate.opt_out', a, null, 'm065-late-stop', null, null, _m065.at(0, 32));
      perform _m065.chk('T opt-out one row ' || l, _m065.listed() = n + 1 and r->>'status' = 'ignored', r::text);
      perform _m065.chk('T opt-out live call ' || l, (_m065.eng(e)).state = 'dialing' and (_m065.att(b)).state = 'answered_unclassified', _m065.st(e));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;

  -- 5. The opposite: with no inbound attempt on the screening the answer and the rows are 0254's.
  foreach l in array array['no answer','hung up'] loop
    foreach v in array _m065.late_events() loop
      v_r := '{}'; v_i := '{}';
      for i in 1..2 loop
        begin
          e := _m065.fx('late', 'eligible', 84);
          a := _m065.dial(e, 'initial', _m065.at(-1));
          if l = 'no answer' then
            perform _m065.must('T no answer', _m065.post(a, 'call.no_answer', _m065.at(-1, 30)));
            perform _m065.must('T day', screening_v2.apply_phone_event('internal', 'day.rolled', null, e, 'm065-late-day', null, null, _m065.at(0, -60)));
          else
            perform _m065.must('T answered', _m065.post(a, 'call.answered', _m065.at(-1, 10)));
            perform _m065.must('T hung up', _m065.post(a, 'sip.participant_left', _m065.at(-1, 40)));
          end if;
          b := _m065.dial(e, case l when 'no answer' then 'no_answer_retry' else 'initial' end, _m065.at(0));
          perform _m065.must('T answered', _m065.post(b, 'call.answered', _m065.at(0, 10)));
          r := _m065.late_post(case i when 1 then '_m065.apply_base' else 'screening_v2.apply_phone_event' end, v, a, null, _m065.at(0, 12));
          v_r := v_r || (r - 'event_id'); v_i := v_i || _m065.img(e);
          perform _m065.undo();
        exception when sqlstate 'M0650' then null; end;
      end loop;
      perform _m065.chk('T outbound only, ' || l || ' ' || v, v_r[1] = v_r[2] and v_i[1] = v_i[2] and v_r[1] is not null, v_r[1]::text || ' / ' || v_r[2]::text);
      if v_r[2]->>'status' = 'applied' then k := k + 1; end if;
    end loop;
  end loop;
  -- The case is real only if today's body does take such events.
  perform _m065.chk('T outbound only is not empty', k > 0, k::text);
  raise notice 'm065 late outbound events unchanged: % of them applied as before', k;
end;
$$;

-- A completed screening on an inbound call; and the same completion after the lease was taken.
do $$
declare l text; e uuid; a uuid; s uuid; g uuid; r jsonb;
begin
  foreach l in array array['bound','reclaimed'] loop
    begin
      e := _m065.prior('S', 61); a := _m065.ring('S', 61, true); g := e;
      perform _m065.must('Z consent', _m065.post(a, 'disclosure.delivered', _m065.at(0, 20)));
      s := _m065.bind(e, a, _m065.at(0, 20));
      if l = 'reclaimed' then
        perform screening_v2.reclaim_phone_attempt_leases(50, _m065.at(0, 7200));
        perform _m065.chk('Z restored', (_m065.eng(e)).state = 'scheduled', _m065.st(e));
      end if;
      update screening_v2.call_sessions set status = 'completed', ended_at = _m065.at(0, 7300) where id = s;
      insert into screening_v2.assessments (session_id, candidate_id, overall_score, recommendation, summary, raw, provenance, source)
      values (s, (_m065.eng(e)).candidate_id, 61, 'advance', 'm065 synthetic', '{}'::jsonb,
              '{"schema_version":1,"provider":"anthropic","requestedModel":"claude-sonnet-4-20250514","workload":"scoring","prompt_template_version":"2026-07-28.1","timestamp":"2026-07-28T12:00:00Z"}'::jsonb, 'phone');
      r := screening_v2.apply_phone_event('internal', 'assessment.completed', case when l = 'bound' then a end, case when l <> 'bound' then e end, null, null, null, _m065.at(0, 7400));
      perform _m065.must('Z completed ' || l, r);
      perform _m065.chk('Z ' || l, (_m065.eng(e)).state = 'completed' and not exists (select 1 from screening_v2.phone_appointments where engagement_id = e and status in ('scheduled','confirmed')), _m065.st(e));
      perform _m065.undo();
    exception when sqlstate 'M0650' then null; end;
  end loop;
end;
$$;

-- Catalog: who may call what, the time limits, no handler that could swallow a cancel.
do $$
declare p record;
begin
  for p in select x.oid, x.proname, x.prosecdef, x.proconfig, x.prosrc,
                  has_function_privilege('service_role', x.oid, 'execute') as svc,
                  has_function_privilege('anon', x.oid, 'execute') or has_function_privilege('authenticated', x.oid, 'execute') as pub
             from pg_proc x join pg_namespace n on n.oid = x.pronamespace
            where n.nspname = 'screening_v2'
              and x.proname in ('phone_inbound_answer','phone_inbound_pick_engagement','phone_inbound_capacity_full','phone_inbound_hour_full','phone_inbound_marker_hold','phone_inbound_clear_marker',
                'end_phone_inbound_attempt_unbridged','end_phone_inbound_attempt_for_call','open_phone_inbound_cycle','phone_inbound_admit','phone_inbound_set_session',
                'phone_inbound_mark_barrier','phone_session_inbound_context','phone_inbound_orphan_read','phone_inbound_server_take','phone_inbound_server_release') loop
    perform _m065.chk('G public ' || p.proname, not p.pub);
    perform _m065.chk('G service ' || p.proname, p.svc = (p.proname not in ('phone_inbound_pick_engagement','phone_inbound_capacity_full','phone_inbound_marker_hold','phone_inbound_clear_marker','open_phone_inbound_cycle','phone_inbound_admit')));
    perform _m065.chk('G definer ' || p.proname, p.prosecdef and p.proconfig::text like '%search_path%');
    perform _m065.chk('G handlers ' || p.proname, p.prosrc !~* 'when\s+(others|query_canceled)');
  end loop;
  perform _m065.chk('G limits', (select proconfig @> array['statement_timeout=1500ms','lock_timeout=800ms'] from pg_proc where proname = 'phone_inbound_answer'));
  perform _m065.chk('G off by default', (select column_default = 'false' from information_schema.columns where table_schema = 'screening_v2' and table_name = 'phone_dial_rules' and column_name = 'inbound_bot_on'));
end;
$$;

-- ═══ B. The rollback file ═══════════════════════════════════════════════════════════════════
-- app/supabase/rollback/m065_pr1a_rollback.sql, run on this database: it refuses while a marked cycle is open or
-- an inbound attempt is live, and otherwise puts back seven bodies and touches nothing else.
-- scripts/test-m065-inbound.sh loads its text into the temporary table first.
do $$
declare
  v_names constant text[] := array['admit_phone_attempt','apply_phone_event','ensure_ashby_phone_engagement',
    'phone_due_row_dialable','phone_due_sibling_blocked','reclaim_phone_attempt_leases',
    'release_ashby_number_after_identity_mismatch'];
  v_sql    text;
  v_before jsonb;
  v_after  jsonb;
  v_want   text;
  v_name   text;
  e        uuid;
  a        uuid;
begin
  if to_regclass('pg_temp._m065_rollback') is null then
    raise exception 'm065: B: run this file through scripts/test-m065-inbound.sh, which loads the rollback file';
  end if;
  select t.body into strict v_sql from pg_temp._m065_rollback t;
  select jsonb_object_agg(x.proname, jsonb_build_object('src', x.prosrc, 'acl', x.proacl::text, 'def', x.prosecdef, 'cfg', x.proconfig))
    into v_before
    from pg_proc x join pg_namespace n on n.oid = x.pronamespace where n.nspname = 'screening_v2';

  begin
    begin
      execute v_sql;
      raise exception 'm065: B guard: the switch still on did not stop the rollback';
    exception when raise_exception then
      perform _m065.chk('B guard switch', sqlerrm = 'm065 rollback refused: inbound_bot_on is still true', sqlerrm);
    end;
    update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
    e := _m065.fx('back1', 'eligible', 7001);
    update screening_v2.phone_engagements set inbound_only = true where id = e;
    begin
      execute v_sql;
      raise exception 'm065: B guard: an open inbound-only cycle did not stop the rollback';
    exception when raise_exception then
      perform _m065.chk('B guard cycle', sqlerrm = 'm065 rollback refused: an inbound-only cycle is open', sqlerrm);
    end;
    -- A closed one does not matter.
    update screening_v2.phone_engagements set state = 'cancelled', terminal_at = _m065.at(0) where id = e;
    execute v_sql;
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  begin
    perform _m065.prior('E', 7002);
    a := _m065.ring('E', 7002);
    update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
    begin
      execute v_sql;
      raise exception 'm065: B guard: a live inbound attempt did not stop the rollback';
    exception when raise_exception then
      perform _m065.chk('B guard attempt', sqlerrm = 'm065 rollback refused: an inbound attempt is live', sqlerrm);
    end;
    perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'worker_no_join', _m065.at(0, 20));
    execute v_sql;
    -- The dial count keeps leaving the past inbound call out.
    perform _m065.chk('B count', screening_v2.phone_engagement_reached_dials((_m065.att(a)).engagement_id) = 0);
    perform _m065.undo();
  exception when sqlstate 'M0650' then null; end;

  update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
  execute v_sql;
  select jsonb_object_agg(x.proname, jsonb_build_object('src', x.prosrc, 'acl', x.proacl::text, 'def', x.prosecdef, 'cfg', x.proconfig))
    into v_after
    from pg_proc x join pg_namespace n on n.oid = x.pronamespace where n.nspname = 'screening_v2';
  for v_name in select jsonb_object_keys(v_after) loop
    v_want := v_before->v_name->>'src';
    if v_name = any (v_names) then
      perform _m065.chk('B had blocks ' || v_name, v_want like '%M065 inbound%');
      -- Nor of 0269 (no call straight back after a hang-up), which adds marked blocks to two of them.
      v_want := regexp_replace(v_want, '^[ ]*-- ▼ 0269 drop rule\n(?:(?!▲)[\s\S])*?-- ▲ 0269 drop rule\n', '', 'gn');
      v_want := regexp_replace(v_want, '[ ]*?-- ▼ M065 inbound.*?-- ▲ M065 inbound[^\n]*\n', '', 'g');
      -- The older bodies know nothing of 0268 either (its places in two of them; see the head of the rollback file).
      v_want := regexp_replace(v_want, '\n[ ]*?-- ▼ 0268 [^\n]*?\n.*?-- ▲ 0268 [^\n]*?\n[ ]*?(?=[^ ])', ' ', 'g');
    end if;
    perform _m065.chk('B body ' || v_name, v_after->v_name->>'src' = v_want);
    perform _m065.chk('B posture ' || v_name, (v_after->v_name) - 'src' = (v_before->v_name) - 'src');
  end loop;
  perform _m065.chk('B same functions', (select count(*) from jsonb_object_keys(v_before)) = (select count(*) from jsonb_object_keys(v_after)));
  -- Outbound still works on the bodies that came back.
  e := _m065.fx('back2', 'eligible', 7003);
  a := _m065.dial(e, 'initial', _m065.at(0, -30));
  perform _m065.must('B answered', _m065.post(a, 'call.answered', _m065.at(0, -10)));
  perform _m065.must('B left', _m065.post(a, 'sip.participant_left', _m065.at(0)));
  perform _m065.chk('B outbound', (_m065.eng(e)).state = 'eligible' and (_m065.eng(e)).state_reason = 'abandoned_pre_disclosure'
                    and (_m065.att(a)).state = 'ended', _m065.st(e));
  raise notice 'm065 pr1a assertions: PASS';
end;
$$;

rollback;
