-- =====================================================================
-- Independent assertions for 0257: what a person or the team can ask for after an inbound call (a key on the
-- recorded message, a WhatsApp tap, a booking, call-now, another round), the hang-up, and a lost bot.
-- Written from the promise only, before reading the migration or its author's tests. Every check name says
-- what was promised; a failure prints expected and actual. Run against the complete migration chain, in ONE
-- transaction that is rolled back.
--
-- CI / LOCAL ONLY. Inside its own rolled-back transaction this file clears the dialler halt, parks every
-- waiting engagement it did not create and replaces a dial rule to play "not diallable". Never on production.
--
-- Groups (first part of every criterion id):
--   H1  with the switch off nothing changes: scripted requests on ordinary screenings and today's recorded
--       line, every answer and every row compared with lines recorded from a database that stops at 0256
--   H2  nobody on the do-not-call list is ever dialled through any of these ways
--   H3  "wrong person": not dialled through a key, a tap or a booking, until the right person consents on a
--       later inbound call or asks there for another time, or the team decides
--   H4  one request makes at most one dial
--   H5  a refused request leaves the screening exactly as it was
--   H6  an honoured request: the screening becomes an ordinary one and is dialled when it is promised
--   H7  the hang-up, the marked bridge, the lost bot and the report
--   H8  who may call the functions, and what they refuse
--
-- "Marked" below means a screening that only an inbound call opened (inbound_only).
-- Every criterion runs in its own subtransaction and is always undone, so they are independent. Every call
-- carries an explicit time (pinned days in 2032); the clock is never read. No phone number appears here:
-- numbers are built from parts.
-- =====================================================================
\set ON_ERROR_STOP on
set client_min_messages = notice;

begin;
set local timezone = 'UTC';

create schema _m5j;

-- 0258 gave this hook its real body; these cases are about everything but the server.
create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz)
  returns boolean language sql security definer set search_path = pg_catalog, screening_v2 as $f$ select true $f$;

create table _m5j.cfg (k text primary key, v text);
create table _m5j.fx (tag text primary key, eng uuid not null, cand uuid not null, link uuid not null,
                      map uuid not null, phone text not null);
create table _m5j.seq (n integer not null);
insert into _m5j.seq values (0);
create table _m5j.chk (ord bigserial, label text not null, pass boolean not null, detail text);
create table _m5j.result (ord bigserial, crit text primary key, grp text not null, title text not null,
                          status text not null, n integer not null default 0, detail text);
create table _m5j.golden (scene text not null, ord integer not null, line text not null, primary key (scene, ord));

-- One check: recorded, never raised, so one failure does not hide the next.
create function _m5j.ok(p_label text, p_cond boolean, p_detail text default '')
returns void language sql as $$
  insert into _m5j.chk (label, pass, detail) values (p_label, p_cond is true, p_detail);
$$;
create function _m5j.eq(p_label text, p_expected text, p_actual text)
returns void language sql as $$
  insert into _m5j.chk (label, pass, detail)
  values (p_label, p_expected is not distinct from p_actual,
          format('expected [%s] actual [%s]', coalesce(p_expected, 'null'), coalesce(p_actual, 'null')));
$$;
-- Two row images: every key outside p_except must be equal; the detail names each different column.
create function _m5j.same(p_label text, p_expected jsonb, p_actual jsonb, p_except text[] default '{}')
returns void language sql as $$
  with d as (
    select k, p_expected -> k as e, p_actual -> k as a
      from (select jsonb_object_keys(p_expected) as k union select jsonb_object_keys(p_actual)) x
     where k <> all (p_except) and (p_expected -> k) is distinct from (p_actual -> k))
  insert into _m5j.chk (label, pass, detail)
  select p_label, count(*) = 0 and p_expected is not null and p_actual is not null,
         coalesce(string_agg(format('%s: expected [%s] actual [%s]', k, e, a), '; ' order by k), 'image missing')
    from d;
$$;

-- One criterion: runs p_body and ALWAYS undoes what it wrote; the checks travel out in the exception text.
create function _m5j.crit(p_crit text, p_title text, p_body text)
returns void language plpgsql as $$
declare
  v_j jsonb; v_state text; v_msg text; v_ctx text; v_fail text;
begin
  begin
    execute 'do ' || quote_literal(p_body);
    select coalesce(jsonb_agg(jsonb_build_object('l', label, 'p', pass, 'd', detail) order by ord), '[]') into v_j
      from _m5j.chk;
    raise exception using errcode = 'M5JOK', message = v_j::text;
  exception
    when sqlstate 'M5JOK' then
      v_j := sqlerrm::jsonb;
      select string_agg('    ' || (x ->> 'l') || ': ' || (x ->> 'd'), E'\n') into v_fail
        from jsonb_array_elements(v_j) x where not (x ->> 'p')::boolean;
      insert into _m5j.result (crit, grp, title, status, n, detail)
      values (p_crit, split_part(p_crit, '-', 1), p_title,
              case when jsonb_array_length(v_j) = 0 then 'error' when v_fail is null then 'pass' else 'fail' end,
              jsonb_array_length(v_j), coalesce(v_fail, case when jsonb_array_length(v_j) = 0 then 'no check ran' end));
    when others then
      get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text, v_ctx = pg_exception_context;
      insert into _m5j.result (crit, grp, title, status, detail)
      values (p_crit, split_part(p_crit, '-', 1), p_title, 'error', '    ' || v_state || ': ' || v_msg || E'\n' || left(v_ctx, 700));
  end;
end;
$$;

-- Runs p_sql (returning jsonb) and rolls everything it wrote back; answers its result.
create function _m5j.dry(p_sql text)
returns jsonb language plpgsql as $$
declare r jsonb;
begin
  begin
    execute p_sql into r;
    raise exception using errcode = 'M5JDR', message = coalesce(r, 'null'::jsonb)::text;
  exception when sqlstate 'M5JDR' then
    return sqlerrm::jsonb;
  end;
end;
$$;

-- D + p_day at hh:mi:ss IST. D is a pinned far day that carries nothing else.
create function _m5j.ist(p_day integer, p_hh integer, p_mi integer, p_ss double precision default 0)
returns timestamptz language sql stable as $$
  select ((date '2032-04-14' + p_day) + make_time(p_hh, p_mi, p_ss)) at time zone 'Asia/Kolkata';
$$;
-- Built numbers. The first form is a candidate's, the second one of our lines.
create function _m5j.num(p_n integer) returns text language sql immutable as $$
  select '+91' || '62' || lpad((41000000 + p_n)::text, 8, '0');
$$;
create function _m5j.line() returns text language sql immutable as $$
  select '+91' || '80' || lpad('65', 8, '0');
$$;
create function _m5j.id(p_what text, p_tag text) returns uuid language sql immutable as $$
  select md5('m065j:' || p_what || ':' || p_tag)::uuid;
$$;

-- One prepared engagement: candidate with a granted consent record, enabled mapping, link with a ready
-- import, engagement. p_cand: the same person on a second application. p_phone: a second record on the same
-- number. p_map_of: reuse the mapping (the job) of an earlier tag.
create function _m5j.mk(p_tag text, p_state text default 'eligible', p_next timestamptz default null,
                        p_reason text default null, p_cand uuid default null, p_phone text default null,
                        p_map_of text default null, p_terminal timestamptz default null)
returns uuid language plpgsql as $$
declare
  v_role uuid := (select v::uuid from _m5j.cfg where k = 'role');
  v_req  screening_v2.consent_type[] := (select v::screening_v2.consent_type[] from _m5j.cfg where k = 'required');
  v_n    integer;
  v_cand uuid := p_cand;
  v_phone text;
  v_job  text := 'm065j-' || coalesce(p_map_of, p_tag) || '-job';
  v_map  uuid := _m5j.id('map', coalesce(p_map_of, p_tag));
  v_link uuid := _m5j.id('link', p_tag);
  v_eng  uuid := _m5j.id('eng', p_tag);
  s      text;
begin
  update _m5j.seq set n = n + 1 returning n into v_n;
  if v_cand is null then
    v_cand := _m5j.id('cand', p_tag);
    -- The number comes from the tag, so a rolled-back twin rebuilds the same one.
    v_phone := coalesce(p_phone, _m5j.num(('x' || substr(md5(p_tag), 1, 6))::bit(24)::integer));
    insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
    values (v_cand, v_role, 'm065j ' || p_tag, 'm065j-' || p_tag || '@example.test', v_phone, true);
    insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
    values (v_cand, 'granted', v_req, '2031-01-01.1', _m5j.ist(-90, 9, 0));
  else
    select phone_e164 into v_phone from screening_v2.candidates where id = v_cand;
  end if;
  if p_map_of is null then
    insert into screening_v2.ashby_job_mappings
      (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode)
    values (v_map, v_job, v_role, '00000000-0000-4000-8000-0000000000ad', v_job || '-ai', v_job || '-ta', 'enabled', 'manual');
  end if;
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, job_mapping_id, external_resume_file_handle, candidate_id,
     intake_type, submitted_at, updated_at, call_lane)
  values (v_link, 'm065j-' || p_tag || '-app', v_job, v_map, repeat('h', 64), v_cand, 'resume_parsing',
          _m5j.ist(-20, 9, 0), _m5j.ist(-20, 9, 0), (select v from _m5j.cfg where k = 'lane of the next one'));
  foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v_link, s, null, null, null, null);
  end loop;
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, consent_record_id, state, state_reason, next_eligible_at, terminal_at, created_at, updated_at)
  values (v_eng, v_link, v_cand, v_role,
          case when p_state <> 'pending_prereqs' then (select c.id from screening_v2.consent_records c where c.candidate_id = v_cand and c.status = 'granted' order by c.created_at desc limit 1) end, p_state, p_reason, p_next,
          case when p_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
               then coalesce(p_terminal, _m5j.ist(-1, 12, 0)) end,
          _m5j.ist(-20, 9, 0) + v_n * interval '1 minute', _m5j.ist(-20, 9, 0) + v_n * interval '1 minute');
  insert into _m5j.fx values (p_tag, v_eng, v_cand, v_link, v_map, v_phone);
  return v_eng;
end;
$$;

create function _m5j.e(p_eng uuid) returns screening_v2.phone_engagements language sql volatile as $$
  select e.* from screening_v2.phone_engagements e where e.id = p_eng;
$$;
create function _m5j.a(p_att uuid) returns screening_v2.phone_call_attempts language sql volatile as $$
  select a.* from screening_v2.phone_call_attempts a where a.id = p_att;
$$;
create function _m5j.ei(p_eng uuid) returns jsonb language sql volatile as $$
  select to_jsonb(e) from screening_v2.phone_engagements e where e.id = p_eng;
$$;
create function _m5j.phone(p_tag text) returns text language sql volatile as $$
  select phone from _m5j.fx where tag = p_tag;
$$;

-- The kind the due pass offers.
create function _m5j.kind(p_eng uuid) returns text language sql volatile as $$
  select case state when 'reconnecting' then 'reconnect' when 'scheduled' then 'scheduled'
                    else case when no_answer_attempts > 0 then 'no_answer_retry' else 'initial' end end
    from screening_v2.phone_engagements where id = p_eng;
$$;
create function _m5j.admit(p_eng uuid, p_at timestamptz, p_kind text default null) returns jsonb language sql volatile as $$
  select screening_v2.admit_phone_attempt(p_eng, coalesce(p_kind, _m5j.kind(p_eng)), 'm065j', 900, p_at);
$$;
-- What admission would answer, rolled back.
create function _m5j.would(p_eng uuid, p_at timestamptz, p_kind text default null) returns text language sql volatile as $$
  select _m5j.dry(format('select _m5j.admit(%L::uuid, %L::timestamptz, %L)', p_eng, p_at, p_kind)) ->> 'status';
$$;
-- A real dial: admission at p_at, the dial stamp one second later.
create function _m5j.dial(p_eng uuid, p_at timestamptz) returns uuid language plpgsql as $$
declare r jsonb; v uuid; s text;
begin
  r := _m5j.admit(p_eng, p_at);
  if r ->> 'status' is distinct from 'ok' then
    raise exception 'm065_pr1b_indep fixture: admission of % at % refused: %', p_eng, p_at, r;
  end if;
  v := (r ->> 'attempt_id')::uuid;
  s := screening_v2.stamp_phone_attempt_dial(v, (r ->> 'lease_token')::uuid, null, p_at + interval '1 second');
  if s is distinct from 'stamped' then raise exception 'm065_pr1b_indep fixture: stamp answered %', s; end if;
  return v;
end;
$$;
-- One event. A provider source needs an id; the worker's internal posts mint their own.
create function _m5j.ev(p_att uuid, p_type text, p_at timestamptz, p_meta jsonb default null,
                        p_src text default 'internal', p_eng uuid default null)
returns jsonb language sql volatile as $$
  select screening_v2.apply_phone_event(p_src, p_type, p_att, p_eng,
    case when p_src in ('livekit_webhook', 'provider_callback', 'provider_poll')
         then 'm065j.' || replace(coalesce(p_att, p_eng)::text, '-', '') || '.' || p_type || '.'
              || (extract(epoch from p_at) * 1000)::bigint::text end,
    null, p_meta, p_at);
$$;
-- The live session a leg talks in, the way the runtime leaves it after consent: claims the engagement, has a plan.
create function _m5j.session(p_eng uuid, p_at timestamptz, p_status text default 'in_progress')
returns uuid language plpgsql as $$
declare v uuid := _m5j.id('ses', p_eng::text || p_at::text); g screening_v2.phone_engagements%rowtype;
begin
  g := _m5j.e(p_eng);
  insert into screening_v2.call_sessions
    (id, candidate_id, role_id, mode, provider, external_call_id, status, started_at, phone_engagement_id)
  values (v, g.candidate_id, g.role_id, 'live', 'livekit', 'phone-' || v::text, 'created', p_at, p_eng);
  update screening_v2.call_sessions set status = 'waiting', waiting_at = p_at where id = v;
  if p_status = 'in_progress' then
    update screening_v2.call_sessions set status = 'in_progress' where id = v;
  end if;
  return v;
end;
$$;
create function _m5j.bind(p_eng uuid, p_att uuid, p_ses uuid) returns void language sql volatile as $$
  update screening_v2.phone_call_attempts set session_id = p_ses where id = p_att;
  update screening_v2.phone_engagements set session_id = p_ses where id = p_eng;
  insert into screening_v2.phone_session_plans (session_id, engagement_id, source, question_count, questions)
  select p_ses, p_eng, 'default', 1, '[{"key":"k1","text":"Can you walk me through a recent project?","hint":null}]'::jsonb
   where not exists (select 1 from screening_v2.phone_session_plans where session_id = p_ses);
$$;
create function _m5j.score(p_ses uuid, p_at timestamptz) returns void language sql volatile as $$
  insert into screening_v2.assessments (session_id, candidate_id, recommendation, overall_score, source, scoring_status,
                                        evidence_grade, evidence_reason, provenance, created_at)
  select s.id, s.candidate_id, 'advance', 70, 'phone', 'complete', 'decision', 'complete_call',
         '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"m065j","timestamp":"2032-01-01T00:00:00Z"}'::jsonb,
         p_at
    from screening_v2.call_sessions s where s.id = p_ses;
$$;
-- A dial that is answered, consented and bound to a live session (engagement in_call). Answers the attempt.
create function _m5j.talk(p_eng uuid, p_at timestamptz) returns uuid language plpgsql as $$
declare v uuid; s uuid; r jsonb;
begin
  v := _m5j.dial(p_eng, p_at);
  perform _m5j.ev(v, 'call.answered', p_at + interval '8 seconds');
  perform _m5j.ev(v, 'classify.human', p_at + interval '12 seconds');
  r := _m5j.ev(v, 'disclosure.delivered', p_at + interval '30 seconds');
  if r ->> 'engagement_state' is distinct from 'in_call' then
    raise exception 'm065_pr1b_indep fixture: consent answered %', r;
  end if;
  s := coalesce((_m5j.e(p_eng)).session_id, _m5j.session(p_eng, p_at));
  perform _m5j.bind(p_eng, v, s);
  return v;
end;
$$;
create function _m5j.book(p_eng uuid, p_start timestamptz, p_at timestamptz, p_ver integer default null) returns jsonb language sql volatile as $$
  select screening_v2.schedule_phone_appointment(p_eng, p_start, p_start + interval '15 minutes', 'candidate_voice', null, p_ver, p_at);
$$;

-- The five SQL dial lists, and the two row rules behind them.
create function _m5j.due(p_eng uuid, p_now timestamptz) returns boolean language sql volatile as $$
  select exists (select 1 from screening_v2.list_phone_due(p_now, 200, 120, null, false) d where d.id = p_eng);
$$;
create function _m5j.lists(p_eng uuid, p_now timestamptz) returns text language sql volatile as $$
  select coalesce(nullif(concat_ws(',',
    case when exists (select 1 from screening_v2.list_phone_due(p_now, 200, 120, null, false) d where d.id = p_eng) then 'due' end,
    case when exists (select 1 from screening_v2.list_phone_call_now_due(p_now, 50, 120, false) d where d.id = p_eng) then 'call_now' end,
    case when exists (select 1 from screening_v2.list_phone_wa_tap_due(p_now, 50, 120, false) d where d.id = p_eng) then 'tap' end,
    case when exists (select 1 from screening_v2.list_phone_callback_due(p_now, 50, 120, false) d where d.id = p_eng) then 'callback' end,
    case when exists (select 1 from screening_v2.list_phone_wa_book_due(p_now, 50, 120, false) d where d.id = p_eng) then 'booked' end), ''), 'none');
$$;
create function _m5j.rules(p_limit integer, p_slot boolean) returns void language sql as $$
  update screening_v2.phone_dial_rules
     set reject_limit = p_limit, reject_ring_seconds = 18, reject_talk_seconds = 13, retry_slot_on = p_slot where id;
$$;
create function _m5j.quiet_others() returns void language sql as $$
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'test', terminal_at = _m5j.ist(-30, 9, 0)
   where terminal_at is null and id not in (select eng from _m5j.fx);
$$;

do $$
declare v_role uuid; v_req screening_v2.consent_type[];
begin
  insert into screening_v2.roles (id, title) values (_m5j.id('role', '1'), 'm065j phone screening role') returning id into v_role;
  select required_consents into v_req from screening_v2.consent_templates where is_active order by updated_at desc, id desc limit 1;
  if v_req is null or cardinality(v_req) < 1 then
    raise exception 'm065_pr1b_indep fixture: no active consent template with required consents';
  end if;
  insert into _m5j.cfg values ('role', v_role::text), ('required', v_req::text);
  insert into screening_v2.phone_control (control_key) values ('default') on conflict (control_key) do nothing;
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
  update screening_v2.phone_test_gates set consumed_at = now() where consumed_at is null;
  update screening_v2.whatsapp_control set warm_on = false, cold_on = false, tests_on = false, tap_on = false, book_on = false
   where control_key = 'default';
  update screening_v2.phone_routing_control set cold_on = false, warm_on = false where control_key = 'default';
  insert into screening_v2.phone_caller_lines (id, label, number_sha256, livekit_trunk_id, state, rented_on)
  values (_m5j.id('line', '1'), '0065', screening_v2.sha256_hex(_m5j.line()), 'ST_m065j_1', 'active', date '2032-02-25');
  perform _m5j.rules(0, false);
  -- The full run comes here after files that commit their rows. A live call or a live booking of theirs would be
  -- collected by a sweep of a scene and counted in its answer, so both are closed here, on an old day.
  update screening_v2.phone_call_attempts
     set state = 'abandoned', ended_at = greatest(admitted_at, _m5j.ist(-30, 9, 0)),
         lease_token = null, lease_owner = null, lease_expires_at = null
   where state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
     and engagement_id not in (select eng from _m5j.fx);
  update screening_v2.phone_appointments
     set status = 'cancelled', cancel_reason = 'test', updated_at = _m5j.ist(-30, 9, 0)
   where status in ('scheduled', 'confirmed') and engagement_id not in (select eng from _m5j.fx);
  perform _m5j.quiet_others();
end;
$$;

create table _m5j.trace (scene text not null, ord integer not null, line text not null, primary key (scene, ord));

create function _m5j.norm(p text) returns text language sql stable as $$
  select replace(regexp_replace(replace(p, to_jsonb(now()) #>> '{}', '<now>'),
           '[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}', '<id>', 'g'), '+00:00', 'Z');
$$;
create function _m5j.w(p_scene text, p_line text) returns void language sql volatile as $$
  insert into _m5j.trace select p_scene, coalesce(max(ord), 0) + 1, _m5j.norm(p_line) from _m5j.trace where scene = p_scene;
$$;
-- One step: what was asked, what came back, the engagement after it.
create function _m5j.st(p_scene text, p_eng uuid, p_step text, p_answer text) returns void language plpgsql as $$
declare g screening_v2.phone_engagements%rowtype;
begin
  g := _m5j.e(p_eng);
  perform _m5j.w(p_scene, format('%s -> %s | %s/%s next %s last %s no_answer %s/%s provider %s reconnects %s epoch %s ended %s',
    p_step, p_answer, g.state, coalesce(g.state_reason, '-'), coalesce(to_char(g.next_eligible_at, 'DD HH24:MI:SS'), '-'),
    coalesce(to_char(g.last_attempt_at, 'DD HH24:MI:SS'), '-'), g.no_answer_attempts, g.no_answer_limit, g.provider_failures,
    g.reconnects_used, g.epoch, coalesce(to_char(g.terminal_at, 'DD HH24:MI:SS'), '-')));
end;
$$;
create function _m5j.js(p jsonb) returns text language sql immutable as $$
  select jsonb_strip_nulls(p - 'event_id' - 'lease_token')::text;
$$;
create function _m5j.cols(p jsonb, p_keys text[]) returns text language sql immutable as $$
  select coalesce(string_agg(k || '=' || (p ->> k), ' ' order by o), '')
    from unnest(p_keys) with ordinality as x(k, o) where p ->> k is not null;
$$;
create function _m5j.rows(p_scene text, p_cands uuid[]) returns void language plpgsql as $$
declare l text;
begin
  for l in
    select 'attempt ' || _m5j.cols(to_jsonb(a), array['attempt_seq','kind','state','outcome_class','abandon_reason','rejection',
             'requested_by','epoch','ist_date','ist_day_seq','prior_engagement_state','admitted_at','dial_started_at','answered_at',
             'ended_at','lease_owner','lease_expires_at','session_id'])
      from screening_v2.phone_call_attempts a join screening_v2.phone_engagements e on e.id = a.engagement_id
     where e.candidate_id = any (p_cands) order by a.admitted_at, a.attempt_seq, a.engagement_id
  loop perform _m5j.w(p_scene, l); end loop;
  for l in
    select 'event ' || _m5j.cols(to_jsonb(v), array['source','event_type','received_at','applied','ignored_reason','epoch'])
      from screening_v2.phone_call_events v join screening_v2.phone_engagements e on e.id = v.engagement_id
     where e.candidate_id = any (p_cands) order by v.received_at, v.event_type, v.engagement_id
  loop perform _m5j.w(p_scene, l); end loop;
  for l in
    select 'appointment ' || _m5j.cols(to_jsonb(p), array['starts_at','ends_at','status','source','version','cancel_reason','updated_at'])
      from screening_v2.phone_appointments p join screening_v2.phone_engagements e on e.id = p.engagement_id
     where e.candidate_id = any (p_cands) order by p.starts_at, p.created_at, p.status
  loop perform _m5j.w(p_scene, l); end loop;
  for l in
    select 'session ' || _m5j.cols(to_jsonb(s), array['status','terminal_reason','ended_at'])
      from screening_v2.call_sessions s where s.candidate_id = any (p_cands) order by s.started_at, s.id
  loop perform _m5j.w(p_scene, l); end loop;
  for l in
    select 'do-not-call ' || _m5j.cols(to_jsonb(x), array['reason','source','created_at'])
      from screening_v2.phone_suppressions x
     where x.candidate_id = any (p_cands) or x.phone_sha256 in
           (select screening_v2.sha256_hex(c.phone_e164) from screening_v2.candidates c where c.id = any (p_cands))
     order by x.created_at, x.reason
  loop perform _m5j.w(p_scene, l); end loop;
  for l in
    select 'audit ' || u.action || ' ' || u.result || ' ' || jsonb_strip_nulls(u.metadata)::text
      from screening_v2.audit_events u
     where u.target_id in (select e.id::text from screening_v2.phone_engagements e where e.candidate_id = any (p_cands))
        or u.target_id in (select a.id::text from screening_v2.phone_call_attempts a
                             join screening_v2.phone_engagements e on e.id = a.engagement_id where e.candidate_id = any (p_cands))
     order by u.action, _m5j.norm(u.metadata::text)
  loop perform _m5j.w(p_scene, l); end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- The requests, each through the function that serves it.
-- ═════════════════════════════════════════════════════════════════════
create table _m5j.mem (k text primary key, v jsonb);
create function _m5j.put(p_k text, p_v jsonb) returns void language sql volatile as $$
  insert into _m5j.mem values (p_k, p_v) on conflict (k) do update set v = excluded.v;
$$;
create function _m5j.mem(p_k text) returns jsonb language sql volatile as $$ select v from _m5j.mem where k = p_k; $$;
create function _m5j.call(p_tag text) returns text language sql immutable as $$ select _m5j.id('call', p_tag)::text; $$;
create function _m5j.link(p_eng uuid) returns uuid language sql volatile as $$
  select application_link_id from screening_v2.phone_engagements where id = p_eng;
$$;
-- Today's recorded line (the inbound switch is off): the call comes in.
create function _m5j.line_call(p_call text, p_from text, p_at timestamptz) returns jsonb language sql volatile as $$
  select screening_v2.phone_callback_answer(_m5j.call(p_call), p_from, _m5j.line(), p_at);
$$;
create function _m5j.key(p_call text, p_key text, p_from text, p_at timestamptz) returns jsonb language sql volatile as $$
  select screening_v2.phone_callback_digits(_m5j.call(p_call), p_key, p_from, p_at);
$$;
create function _m5j.thread(p_eng uuid, p_at timestamptz, p_lane text default 'warm') returns uuid language plpgsql as $$
declare v uuid; g screening_v2.phone_engagements%rowtype;
begin
  g := _m5j.e(p_eng);
  select id into v from screening_v2.whatsapp_threads where application_link_id = g.application_link_id;
  if v is null then
    insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
                                               last_outbound_at, last_activity_at, created_at, updated_at)
    select g.application_link_id, g.candidate_id, p_lane, screening_v2.sha256_hex(c.phone_e164), p_at, p_at, p_at, p_at
      from screening_v2.candidates c where c.id = g.candidate_id
    returning id into v;
  end if;
  return v;
end;
$$;
create function _m5j.tap(p_eng uuid, p_at timestamptz) returns text language plpgsql as $$
declare v uuid;
begin
  update screening_v2.whatsapp_control set tap_on = true where control_key = 'default';
  v := _m5j.thread(p_eng, p_at - interval '1 minute');
  return screening_v2.whatsapp_tap_press(v, p_at);
end;
$$;
-- The team presses "call now" in the hiring system: one open request on the person's application.
create function _m5j.assessment(p_eng uuid, p_at timestamptz) returns uuid language plpgsql as $$
declare v uuid := _m5j.id('pas', p_eng::text || p_at::text); g screening_v2.phone_engagements%rowtype;
begin
  g := _m5j.e(p_eng);
  if not exists (select 1 from screening_v2.partner_connections where id = _m5j.id('pcon', '1')) then
    insert into screening_v2.partner_connections (id, label, status, products, service_user_id)
    values (_m5j.id('pcon', '1'), 'm065j', 'active', array['phone'], '00000000-0000-4000-8000-0000000000ad');
    insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name)
    values (_m5j.id('ptyp', '1'), _m5j.id('pcon', '1'), 'phone', (select x.v::uuid from _m5j.cfg x where k = 'role'), 'm065j phone');
  end if;
  update screening_v2.partner_assessments set state = 'completed'
   where application_link_id = g.application_link_id and state in ('starting', 'active');
  insert into screening_v2.partner_assessments
    (id, connection_id, assessment_type_id, product, external_application_id, external_candidate_id, external_job_id,
     request_digest, candidate_id, state, channel, origin, call_now, call_now_requested_at, call_now_day, application_link_id,
     created_at, updated_at)
  select v, _m5j.id('pcon', '1'), _m5j.id('ptyp', '1'), 'phone', l.external_application_id, 'm065j-ext', l.external_job_id,
         screening_v2.sha256_hex(v::text), g.candidate_id, 'active', 'phone', 'home_link', true, p_at, screening_v2.partner_call_now_day(p_at),
         l.id, p_at, p_at
    from screening_v2.ashby_application_links l where l.id = g.application_link_id;
  return v;
end;
$$;
create function _m5j.now_press(p_id uuid, p_at timestamptz) returns jsonb language sql volatile as $$
  select screening_v2.partner_press_call_now(_m5j.id('pcon', '1'), p_id, p_at);
$$;
create function _m5j.slot(p_eng uuid, p_start timestamptz, p_src text, p_at timestamptz, p_ver integer default null)
returns jsonb language sql volatile as $$
  select screening_v2.schedule_phone_appointment(p_eng, p_start, p_start + interval '15 minutes', p_src,
    case when p_src = 'hr_manual' then '00000000-0000-4000-8000-0000000000ad'::uuid end, p_ver, p_at);
$$;
create function _m5j.again(p_eng uuid, p_id text, p_at timestamptz) returns jsonb language sql volatile as $$
  select screening_v2.request_phone_rescreen((_m5j.e(p_eng)).candidate_id, 'candidate_requested', translate(p_id, ' ', '_'), 'hr_manual',
    '00000000-0000-4000-8000-0000000000ad', p_at);
$$;
create function _m5j.voice(p_att uuid, p_start timestamptz, p_at timestamptz) returns jsonb language sql volatile as $$
  select screening_v2.confirm_candidate_voice_callback(p_att, p_start, p_at);
$$;
-- The WhatsApp planner on, both lanes; and a screening on the cold lane (its lane is fixed when it is imported).
create function _m5j.wa_plan_on() returns void language plpgsql as $$
begin
  insert into screening_v2.roles (id, title, jd, required_skills, screening_template, is_active, bot_type)
  values (_m5j.id('role', 'cold'), 'm065j cold agent', 'x', '[]', '[{"id":"q1","question":"Question one?","mandatory":true}]', true, 'cold')
  on conflict (id) do nothing;
  update screening_v2.phone_routing_control
     set cold_on = true, warm_on = false, cold_on_at = _m5j.ist(-60, 9, 0), cold_first_on_at = _m5j.ist(-60, 9, 0), new_lead_ids = '{m065j-new-lead}'
   where control_key = 'default';
  update screening_v2.whatsapp_control
     set warm_on = true, cold_on = true, warm_first_on_at = _m5j.ist(-60, 9, 0), cold_first_on_at = _m5j.ist(-60, 9, 0),
         ever_on_at = _m5j.ist(-60, 9, 0), paused_at = null, pause_reason = null
   where control_key = 'default';
end;
$$;
create function _m5j.next_is_cold() returns void language sql volatile as $$
  insert into _m5j.cfg values ('lane of the next one', 'cold');
$$;
create function _m5j.cold_lane(p_tag text) returns void language sql volatile as $$
  update screening_v2.ashby_job_mappings set cold_role_id = _m5j.id('role', 'cold'), activation_at = _m5j.ist(-60, 9, 0) where id = _m5j.id('map', p_tag);
  update screening_v2.candidates set role_id = _m5j.id('role', 'cold') where id = _m5j.id('cand', p_tag);
  update screening_v2.phone_engagements set role_id = _m5j.id('role', 'cold') where application_link_id = _m5j.id('link', p_tag) and terminal_at is null;
  delete from _m5j.cfg where k = 'lane of the next one';
$$;
create function _m5j.cu(p_tag text) returns text language sql immutable as $$ select _m5j.id('call', p_tag)::text; $$;
create function _m5j.on() returns void language sql as $$
  update screening_v2.phone_dial_rules set inbound_bot_on = true where id;
$$;
create function _m5j.dig(p_phone text) returns text language sql immutable as $$ select screening_v2.sha256_hex(p_phone); $$;
create function _m5j.ring(p_tag text, p_from text, p_at timestamptz, p_audience text default 'all',
                          p_allow text[] default null, p_clips boolean default false, p_halt boolean default false)
returns jsonb language sql volatile as $$
  select screening_v2.phone_inbound_answer(_m5j.cu(p_tag), p_from, _m5j.line(), p_at, 'm065j-in', p_halt, p_audience, p_allow, p_clips, false);
$$;
create function _m5j.row(p_tag text) returns screening_v2.phone_inbound_calls language sql volatile as $$
  select i.* from screening_v2.phone_inbound_calls i where i.plivo_call_uuid = _m5j.cu(p_tag);
$$;
create function _m5j.appts(p_eng uuid) returns jsonb language sql volatile as $$
  select coalesce(jsonb_agg(to_jsonb(p) order by p.id), '[]') from screening_v2.phone_appointments p where p.engagement_id = p_eng;
$$;
create function _m5j.sups(p_cand uuid) returns integer language sql volatile as $$
  select count(*)::integer from screening_v2.phone_suppressions x
   where x.candidate_id = p_cand or x.phone_sha256 = (select _m5j.dig(phone_e164) from screening_v2.candidates where id = p_cand);
$$;
create function _m5j.audits(p_target uuid, p_action text, p_reason text default null) returns integer language sql volatile as $$
  select count(*)::integer from screening_v2.audit_events
   where target_id = p_target::text and action = p_action and (p_reason is null or metadata ->> 'reason' = p_reason);
$$;
create function _m5j.newest(p_link uuid) returns uuid language sql volatile as $$
  select id from screening_v2.phone_engagements where application_link_id = p_link order by cycle_number desc limit 1;
$$;

-- A screening in one of the states a caller can ring from, reached the real way where there is one.
--   E eligible, never dialled     Ef eligible, next call in three hours     Ep eligible, due and asked for (call_now)
--   Eh eligible after a call yesterday that ended before consent            A awaiting the same-day retry
--   S booked for later today      R reconnecting after a drop               W booked for the morning after a late drop
--   N closed after no answer      O opted out
create function _m5j.prior(p_kind text, p_tag text, t timestamptz) returns uuid language plpgsql as $$
declare e uuid; a uuid; r jsonb; m interval := interval '1 minute';
begin
  case p_kind
    when 'E'  then e := _m5j.mk(p_tag);
    when 'Ef' then e := _m5j.mk(p_tag, 'eligible', t + interval '3 hours', 'abandoned_pre_disclosure');
    when 'Ep' then e := _m5j.mk(p_tag, 'eligible', t - interval '1 hour', 'call_now');
    when 'Eh' then
      e := _m5j.mk(p_tag);
      a := _m5j.dial(e, t - interval '1 day');
      perform _m5j.ev(a, 'call.answered', t - interval '1 day' + interval '9 seconds');
      perform _m5j.ev(a, 'sip.participant_left', t - interval '1 day' + interval '30 seconds');
    when 'A' then
      e := _m5j.mk(p_tag);
      a := _m5j.dial(e, t - 10 * m);
      perform _m5j.ev(a, 'sip.originate_timeout', t - 9 * m);
    when 'S' then
      e := _m5j.mk(p_tag);
      r := _m5j.book(e, t + interval '3 hours', t - interval '1 hour');
    when 'R' then
      e := _m5j.mk(p_tag);
      a := _m5j.talk(e, t - 30 * m);
      perform _m5j.ev(a, 'sip.participant_left', t - 20 * m, null, 'reconciliation');
    when 'W' then
      e := _m5j.mk(p_tag);
      a := _m5j.talk(e, _m5j.ist(-1, 20, 50));
      perform _m5j.ev(a, 'sip.participant_left', _m5j.ist(-1, 21, 5), null, 'reconciliation');
    when 'N' then e := _m5j.mk(p_tag, 'abandoned_no_answer', p_terminal => _m5j.ist(-9, 12, 0));
    when 'O' then
      e := _m5j.mk(p_tag, 'opted_out', p_terminal => _m5j.ist(-9, 12, 0));
      perform screening_v2.suppress_candidate_phone(_m5j.id('cand', p_tag), 'candidate_opt_out', 'candidate', null, _m5j.ist(-9, 12, 0));
  end case;
  if (_m5j.e(e)).state is distinct from (case p_kind when 'A' then 'awaiting_retry' when 'S' then 'scheduled' when 'R' then 'reconnecting'
       when 'W' then 'scheduled' when 'N' then 'abandoned_no_answer' when 'O' then 'opted_out' else 'eligible' end) then
    raise exception 'm065_pr1b_indep fixture: prior % is %', p_kind, (_m5j.e(e)).state;
  end if;
  return e;
end;
$$;

-- The prior state, then the person rings at t and must reach the bot. Answers
-- {eng, att, epoch, before (row image before the call; null for a new cycle), appts}.
create function _m5j.start(p_kind text, p_tag text, t timestamptz) returns jsonb language plpgsql as $$
declare e uuid; r jsonb; b jsonb; ap jsonb; w text;
begin
  perform _m5j.on();
  e := _m5j.prior(p_kind, p_tag, t);
  b := _m5j.ei(e); ap := _m5j.appts(e);
  r := _m5j.ring(p_tag, _m5j.phone(p_tag), t);
  if r ->> 'route' is distinct from 'bot' then
    raise exception 'm065_pr1b_indep: prior % at % did not reach the bot: % row %', p_kind, t, r, to_jsonb(_m5j.row(p_tag));
  end if;
  w := case p_kind when 'A' then 'awaiting_retry' when 'S' then 'scheduled' when 'W' then 'scheduled' when 'R' then 'reconnecting' else 'eligible' end;
  return jsonb_build_object('kind', p_kind, 'tag', p_tag, 'eng', r ->> 'engagement_id', 'att', r ->> 'attempt_id', 'epoch', r -> 'epoch',
    'before', case when p_kind in ('N', 'O') then null else b end, 'appts', case when p_kind in ('N', 'O') then '[]'::jsonb else ap end,
    'state', w, 'closed', case when p_kind in ('N', 'O') then b end, 'answer', r,
    'next', case when p_kind in ('N', 'O') then null else b -> 'next_eligible_at' end);
end;
$$;

-- "Put back exactly as it was": the state after an inbound attempt that never reached a conversation.
create function _m5j.exact(x jsonb, p_end timestamptz, p_reason text, p_what text, p_route text default 'recorded') returns void language plpgsql as $$
declare e uuid := (x ->> 'eng')::uuid; a screening_v2.phone_call_attempts%rowtype; i screening_v2.phone_inbound_calls%rowtype;
  l text := p_what || ', from ' || (x ->> 'kind') || ': '; nx timestamptz := (x ->> 'next')::timestamptz;
begin
  a := _m5j.a((x ->> 'att')::uuid);
  if x -> 'before' <> 'null'::jsonb then
    perform _m5j.same(l || 'every column of the screening is as before the call', x -> 'before', _m5j.ei(e),
                      array['version', 'updated_at', 'next_eligible_at']);
  else
    perform _m5j.eq(l || 'the new cycle waits as eligible, inbound-only', 'eligible/true', (_m5j.e(e)).state || '/' || (_m5j.e(e)).inbound_only);
  end if;
  perform _m5j.eq(l || 'the next outbound time is unchanged (due or empty: only the two-minute guard)',
    (case when nx is null or nx <= p_end then p_end + interval '120 seconds' else nx end)::text, (_m5j.e(e)).next_eligible_at::text);
  perform _m5j.eq(l || 'the attempt ends uncharged', 'inbound/abandoned/infra_deferred/-/-',
    concat_ws('/', a.kind, a.state, a.abandon_reason, coalesce(a.outcome_class, '-'), coalesce(a.rejection, '-')));
  perform _m5j.ok(l || 'the lease is released', a.lease_token is null and a.lease_owner is null and a.ended_at = p_end, to_jsonb(a)::text);
  perform _m5j.same(l || 'bookings untouched', jsonb_build_object('a', x -> 'appts'), jsonb_build_object('a', _m5j.appts(e)));
  perform _m5j.eq(l || 'one audit row with the reason', '1', _m5j.audits(a.id, 'phone_attempt_ended', 'inbound_' || p_reason)::text);
  i := _m5j.row(x ->> 'tag');
  perform _m5j.eq(l || 'the call row says how it ended', concat_ws('/', p_route, p_reason, p_end::text, e::text),
    concat_ws('/', i.route, i.bot_fallback, i.greeted_at::text, i.matched_engagement_id::text));
  perform _m5j.eq(l || 'an inbound call is not a reached dial', (select count(*)::text from screening_v2.phone_call_attempts q
      where q.engagement_id = e and q.kind <> 'inbound' and (q.state <> 'abandoned' or q.abandon_reason is distinct from 'infra_deferred')),
    screening_v2.phone_engagement_reached_dials(e)::text);
end;
$$;

-- "Ended before consent": nothing charged, the booking and a kept reconnect stay, anything else waits for tomorrow's window.
create function _m5j.restored(x jsonb, p_end timestamptz, p_what text, p_outcome text default 'abandoned_pre_disclosure',
                              p_note text default null, p_marker boolean default null) returns void language plpgsql as $$
declare e uuid := (x ->> 'eng')::uuid; a screening_v2.phone_call_attempts%rowtype; k text := x ->> 'kind';
  l text := p_what || ', from ' || k || ': '; nx timestamptz := (x ->> 'next')::timestamptz; w text;
begin
  a := _m5j.a((x ->> 'att')::uuid);
  w := case x ->> 'state' when 'awaiting_retry' then 'eligible' else x ->> 'state' end;
  if x -> 'before' <> 'null'::jsonb then
    perform _m5j.same(l || 'every other column of the screening is as before the call', x -> 'before', _m5j.ei(e),
                      array['version', 'updated_at', 'next_eligible_at', 'state', 'last_attempt_at']);
  end if;
  perform _m5j.eq(l || 'back in its state', w, (_m5j.e(e)).state);
  perform _m5j.eq(l || 'next outbound time',
    (case when w in ('scheduled', 'reconnecting') then nx
          else greatest(nx, ((_m5j.date(p_end) + 1) + time '09:00') at time zone 'Asia/Kolkata') end)::text,
    (_m5j.e(e)).next_eligible_at::text);
  perform _m5j.eq(l || 'the attempt ends uncharged and unmarked', concat_ws('/', 'ended', p_outcome, '-', coalesce(p_note, '-')),
    concat_ws('/', a.state, a.outcome_class, coalesce(a.rejection, '-'), coalesce(a.inbound_note, '-')));
  perform _m5j.ok(l || 'the lease is released', a.lease_token is null and a.lease_owner is null and a.ended_at = p_end, to_jsonb(a)::text);
  perform _m5j.same(l || 'bookings untouched', jsonb_build_object('a', x -> 'appts'), jsonb_build_object('a', _m5j.appts(e)));
  perform _m5j.eq(l || 'do-not-call list unchanged', (case when k = 'O' then 1 else 0 end)::text, _m5j.sups((_m5j.e(e)).candidate_id)::text);
  if k in ('N', 'O') then
    perform _m5j.eq(l || 'the inbound-only mark', coalesce(p_marker, true)::text, (_m5j.e(e)).inbound_only::text);
  end if;
end;
$$;
create function _m5j.date(p timestamptz) returns date language sql stable as $$ select (p at time zone 'Asia/Kolkata')::date; $$;
create function _m5j.answered(x jsonb, p_at timestamptz) returns jsonb language sql volatile as $$
  select _m5j.ev((x ->> 'att')::uuid, 'call.answered', p_at);
$$;
-- The inbound call reaches a consented conversation. A resumed session keeps its consent.
create function _m5j.converse(x jsonb, p_at timestamptz) returns uuid language plpgsql as $$
declare a uuid := (x ->> 'att')::uuid; e uuid := (x ->> 'eng')::uuid; s uuid; r jsonb;
begin
  perform _m5j.answered(x, p_at);
  perform _m5j.ev(a, 'classify.human', p_at + interval '2 seconds');
  s := (_m5j.e(e)).session_id;
  if s is not null then
    r := _m5j.ev(a, 'consent.resumed', p_at + interval '20 seconds');
  else
    s := _m5j.session(e, p_at);
    r := _m5j.ev(a, 'disclosure.delivered', p_at + interval '20 seconds');
  end if;
  if (_m5j.e(e)).state is distinct from 'in_call' then
    raise exception 'm065_pr1b_indep: consent on an inbound call from % answered %', x ->> 'kind', r;
  end if;
  perform _m5j.bind(e, a, s);
  return s;
end;
$$;

-- Nobody on the do-not-call list is ever diallable: every engagement of the person and of the number, at every
-- time, in every list, through both admission doors, with every sweep run first.
create function _m5j.never(p_what text, p_cand uuid, p_from timestamptz) returns void language plpgsql as $$
declare u timestamptz; g record; v text; bad text := ''; n integer := 0; j jsonb;
begin
  foreach u in array array[p_from + interval '3 minutes', p_from + interval '6 hours', _m5j.ist(1, 9, 1), _m5j.ist(1, 15, 0),
                           _m5j.ist(2, 11, 0), _m5j.ist(8, 11, 0), _m5j.ist(40, 11, 0)] loop
    perform screening_v2.reclaim_phone_attempt_leases(50, u);
    perform screening_v2.sweep_phone_day_rolled(50, u);
    perform screening_v2.sweep_phone_same_day_retry(50, u);
    perform screening_v2.expire_phone_appointments(900, 50, u);
    for g in select e.id, e.state from screening_v2.phone_engagements e join screening_v2.candidates c on c.id = e.candidate_id
              where c.phone_e164 = (select phone_e164 from screening_v2.candidates where id = p_cand) or c.id = p_cand loop
      n := n + 1;
      v := _m5j.lists(g.id, u);
      if v <> 'none' or screening_v2.phone_due_row_dialable(g.id, u) then bad := bad || format('%s %s listed %s; ', to_char(u, 'DD HH24:MI'), g.state, v); end if;
      foreach v in array array['initial', 'no_answer_retry', 'scheduled', 'reconnect'] loop
        if _m5j.would(g.id, u, v) = 'ok' then bad := bad || format('%s %s admitted as %s; ', to_char(u, 'DD HH24:MI'), g.state, v); end if;
      end loop;
    end loop;
  end loop;
  perform _m5j.ok(p_what || ': never diallable afterwards (' || n || ' looks)', bad = '' and n > 0, 'expected no list and no admission, actual: ' || bad);
  perform _m5j.ok(p_what || ': still on the do-not-call list', _m5j.sups(p_cand) >= 1, 'expected a row, actual none');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- H1 scripts. Every request on ordinary screenings, with the inbound switch off. One line per step: what was
-- asked, the answer, the screening after it; then every row that was written.
-- ═════════════════════════════════════════════════════════════════════
create function _m5j.more(p_scene text, p_cands uuid[]) returns void language plpgsql as $$
declare l text;
begin
  for l in
    select 'call row ' || _m5j.cols(to_jsonb(i), array['greeting','caller_valid','step','key_pressed','outcome','callback_at','ended_at',
             'bill_seconds','route','greeted_at','bot_fallback','created_at','updated_at'])
           || ' matched ' || (i.matched_engagement_id is not null)::text || ' for ' || (i.callback_engagement_id is not null)::text
      from screening_v2.phone_inbound_calls i where i.created_at > _m5j.ist(-5, 0, 0) order by i.created_at, i.plivo_call_uuid
  loop perform _m5j.w(p_scene, l); end loop;
  for l in
    select 'thread ' || _m5j.cols(to_jsonb(h), array['lane','answer','tap_at','tap_outcome','tap_outcome_at','needs_team','updated_at'])
           || ' for ' || (h.tap_engagement_id is not null)::text
      from screening_v2.whatsapp_threads h where h.candidate_id = any (p_cands) order by h.created_at, h.application_link_id
  loop perform _m5j.w(p_scene, l); end loop;
  for l in
    select 'call-now request ' || _m5j.cols(to_jsonb(q), array['state','call_now_outcome','call_now_requested_at','updated_at'])
      from screening_v2.partner_assessments q where q.candidate_id = any (p_cands) order by q.created_at, q.external_application_id
  loop perform _m5j.w(p_scene, l); end loop;
  for l in
    select 'another-round request ' || _m5j.cols(to_jsonb(q), array['source','reason','request_id','created_at'])
      from screening_v2.phone_rescreen_requests q where q.candidate_id = any (p_cands) order by q.created_at, q.request_id
  loop perform _m5j.w(p_scene, l); end loop;
  for l in
    select 'screening ' || _m5j.cols(to_jsonb(g), array['cycle_number','state','state_reason','next_eligible_at','call_now_at','last_attempt_at',
             'no_answer_attempts','no_answer_limit','reconnects_used','version','terminal_at','updated_at'])
      from screening_v2.phone_engagements g where g.candidate_id = any (p_cands) order by g.created_at, g.id
  loop perform _m5j.w(p_scene, l); end loop;
end;
$$;

-- One screening in each state a request can meet, tag '<p>-<kind>'.
create function _m5j.stage(p_kind text, p_tag text, t timestamptz) returns uuid language plpgsql as $$
declare e uuid; a uuid; m interval := interval '1 minute';
begin
  case p_kind
    when 'waiting' then e := _m5j.mk(p_tag);
    when 'called yesterday' then e := _m5j.prior('Eh', p_tag, t);
    when 'retry later' then e := _m5j.prior('A', p_tag, t);
    when 'two calls today' then
      e := _m5j.mk(p_tag);
      a := _m5j.dial(e, _m5j.ist(0, 9, 5)); perform _m5j.ev(a, 'call.no_answer', _m5j.ist(0, 9, 6));
      update screening_v2.phone_engagements set state = 'eligible', next_eligible_at = null where id = e;
      a := _m5j.dial(e, _m5j.ist(0, 10, 0)); perform _m5j.ev(a, 'call.no_answer', _m5j.ist(0, 10, 1));
    when 'declined today' then
      e := _m5j.mk(p_tag);
      a := _m5j.dial(e, t - 20 * m); perform _m5j.ev(a, 'call.answered', t - 20 * m + interval '9 seconds');
      perform _m5j.ev(a, 'sip.participant_left', t - 19 * m);
    when 'booked' then e := _m5j.prior('S', p_tag, t);
    when 'reconnecting' then e := _m5j.prior('R', p_tag, t);
    when 'on the phone' then e := _m5j.mk(p_tag); a := _m5j.dial(e, t - m);
    when 'talking' then e := _m5j.mk(p_tag); a := _m5j.talk(e, t - 3 * m);
    when 'held' then e := _m5j.mk(p_tag, 'eligible', t + interval '3 hours', 'abandoned_pre_disclosure');
    when 'asked for' then e := _m5j.mk(p_tag, 'eligible', t + interval '1 hour', 'call_now');
    when 'not ready' then e := _m5j.mk(p_tag, 'pending_prereqs');
    when 'closed' then e := _m5j.mk(p_tag, 'abandoned_no_answer', p_terminal => _m5j.ist(-2, 12, 0));
    when 'finished' then e := _m5j.mk(p_tag, 'completed', p_terminal => _m5j.ist(-2, 12, 0));
    when 'opted out' then e := _m5j.prior('O', p_tag, t);
    when 'on the list' then
      e := _m5j.mk(p_tag);
      perform screening_v2.suppress_candidate_phone(_m5j.id('cand', p_tag), 'operator', 'operator', '00000000-0000-4000-8000-0000000000ad', t - interval '1 day');
    when 'job paused' then e := _m5j.mk(p_tag); update screening_v2.ashby_job_mappings set status = 'paused' where id = _m5j.id('map', p_tag);
    when 'application ended' then e := _m5j.mk(p_tag); update screening_v2.ashby_application_links set lifecycle = 'cancelled' where id = _m5j.id('link', p_tag);
  end case;
  return e;
end;
$$;
create function _m5j.stages() returns text[] language sql immutable as $$
  select array['waiting','called yesterday','retry later','two calls today','declined today','booked','reconnecting','on the phone','talking',
               'held','asked for','not ready','closed','finished','opted out','on the list','job paused','application ended'];
$$;

create function _m5j.scene(p text) returns void language plpgsql as $$
declare
  k text; e uuid; f uuid; a uuid; b uuid; r jsonb; c uuid[]; n text; q uuid;
  t timestamptz := _m5j.ist(0, 11, 0); m interval := interval '1 minute';
begin
  if p in ('press-1', 'tap', 'call-now', 'booking-team', 'booking-voice', 'booking-whatsapp', 'another-round') then
    foreach k in array _m5j.stages() loop
      n := 'h1-' || replace(k, ' ', '');
      e := _m5j.stage(k, n, t);
      if p = 'press-1' then
        r := _m5j.line_call(n, _m5j.phone(n), t - interval '20 seconds');
        -- the call is matched to the screening, as it is after an outbound call of the last days
        update screening_v2.phone_inbound_calls set matched_engagement_id = e, matched_candidate_id = (_m5j.e(e)).candidate_id,
               caller_sha256 = screening_v2.sha256_hex(_m5j.phone(n)) where plivo_call_uuid = _m5j.call(n);
        perform _m5j.st(p, e, k || ': 1', _m5j.js(_m5j.key(n, '1', _m5j.phone(n), t)));
        perform _m5j.st(p, e, k || ': 1 again', _m5j.js(_m5j.key(n, '1', _m5j.phone(n), t + interval '4 seconds')));
        perform _m5j.st(p, e, k || ': hangs up', screening_v2.phone_callback_hangup(_m5j.call(n), 31, t + interval '9 seconds'));
        perform _m5j.line_call(n || '-2', _m5j.phone(n), t + m);
        perform _m5j.st(p, e, k || ': 1 on a second call', _m5j.js(_m5j.key(n || '-2', '1', _m5j.phone(n), t + m + interval '9 seconds')));
      elsif p = 'tap' then
        perform _m5j.st(p, e, k || ': tap', _m5j.tap(e, t));
        perform _m5j.st(p, e, k || ': tap again', _m5j.tap(e, t + m));
      elsif p = 'call-now' then
        q := _m5j.assessment(e, t);
        perform _m5j.st(p, e, k || ': call now', _m5j.js(_m5j.now_press(q, t)));
        perform _m5j.st(p, e, k || ': the same request again', _m5j.js(_m5j.now_press(q, t + m)));
      elsif p = 'another-round' then
        perform _m5j.st(p, e, k || ': another round', _m5j.js(_m5j.again(e, n || '-r1', t)));
        perform _m5j.st(p, e, k || ': the same request again', _m5j.js(_m5j.again(e, n || '-r1', t + m)));
        perform _m5j.st(p, e, k || ': a second request', _m5j.js(_m5j.again(e, n || '-r2', t + 2 * m)));
        f := (select id from screening_v2.phone_engagements where application_link_id = _m5j.link(e) order by cycle_number desc limit 1);
        perform _m5j.st(p, f, k || ': the newest round', _m5j.lists(f, t + 3 * m));
      else
        n := case p when 'booking-team' then 'hr_manual' when 'booking-voice' then 'candidate_voice' else 'candidate_whatsapp' end;
        r := _m5j.slot(e, _m5j.ist(0, 15, 0), n, t);
        perform _m5j.st(p, e, k || ': 15:00', _m5j.js(r));
        perform _m5j.st(p, e, k || ': 16:00 without a version', _m5j.js(_m5j.slot(e, _m5j.ist(0, 16, 0), n, t + m)));
        perform _m5j.st(p, e, k || ': 16:00 with the version', _m5j.js(_m5j.slot(e, _m5j.ist(0, 16, 0), n, t + 2 * m, coalesce((r ->> 'version')::integer, 1))));
      end if;
      perform _m5j.st(p, e, k || ': lists at 11:03', _m5j.lists(e, t + 3 * m));
      perform _m5j.st(p, e, k || ': lists at 15:01', _m5j.lists(e, _m5j.ist(0, 15, 1)));
      perform _m5j.st(p, e, k || ': admission at 11:03', _m5j.would(e, t + 3 * m));
    end loop;

  elsif p = 'booking-refusals' then
    e := _m5j.mk('h1-bk', 'eligible', t + interval '2 hours');
    foreach k in array array['hr_manual', 'candidate_voice', 'candidate_whatsapp', 'system_deferral', 'nobody'] loop
      perform _m5j.st(p, e, k || ' in the past', _m5j.js(_m5j.slot(e, t - interval '1 hour', k, t)));
      perform _m5j.st(p, e, k || ' at 22:00', _m5j.js(_m5j.slot(e, _m5j.ist(0, 22, 0), k, t)));
      perform _m5j.st(p, e, k || ' too early', _m5j.js(_m5j.slot(e, t + interval '1 hour', k, t)));
    end loop;
    perform _m5j.st(p, e, 'nobody there', _m5j.js(_m5j.slot(_m5j.id('x', '1'), _m5j.ist(0, 15, 0), 'hr_manual', t)));

  elsif p = 'voice-confirmation' then
    foreach k in array array['before consent', 'after consent', 'booked before', 'on the list'] loop
      n := 'h1-v' || replace(k, ' ', '');
      e := _m5j.mk(n);
      if k = 'booked before' then perform _m5j.book(e, _m5j.ist(0, 11, 0), _m5j.ist(0, 9, 30)); end if;
      if k = 'after consent' then a := _m5j.talk(e, t);
      else a := _m5j.dial(e, t); perform _m5j.ev(a, 'call.answered', t + interval '8 seconds'); perform _m5j.ev(a, 'classify.human', t + interval '10 seconds'); end if;
      if k = 'on the list' then perform screening_v2.suppress_candidate_phone(_m5j.id('cand', n), 'candidate_opt_out', 'candidate', null, t + interval '40 seconds'); end if;
      perform _m5j.st(p, e, k || ': today', _m5j.js(_m5j.voice(a, _m5j.ist(0, 16, 0), t + 2 * m)));
      perform _m5j.st(p, e, k || ': tomorrow at 22:00', _m5j.js(_m5j.voice(a, _m5j.ist(1, 22, 0), t + 2 * m)));
      perform _m5j.st(p, e, k || ': tomorrow', _m5j.js(_m5j.voice(a, _m5j.ist(1, 16, 0), t + 2 * m)));
      perform _m5j.st(p, e, k || ': tomorrow again', _m5j.js(_m5j.voice(a, _m5j.ist(1, 17, 0), t + 3 * m)));
      perform _m5j.st(p, e, k || ': lists then', _m5j.lists(e, _m5j.ist(1, 16, 1)));
      perform _m5j.st(p, e, k || ': admission then', _m5j.would(e, _m5j.ist(1, 16, 1)));
    end loop;
    perform _m5j.st(p, e, 'unknown call', _m5j.js(_m5j.voice(_m5j.id('x', '1'), _m5j.ist(1, 16, 0), t)));

  elsif p = 'recorded-line' then
    -- the keys, the minutes, the hang-up, and people we do not know
    foreach k in array array['9 9', '9 1', '9 -', '5', '- ', '1 late', '9 late', 'closed 1', 'closed 9 9', '# 9'] loop
      n := 'h1-l' || replace(k, ' ', '');
      e := _m5j.stage('called yesterday', n, t);
      q := null; b := null;
      perform _m5j.st(p, e, k || ': rings', _m5j.js(_m5j.line_call(n, _m5j.phone(n), case when k like 'closed%' then _m5j.ist(0, 21, 30) else t end)));
      declare u timestamptz := case when k like 'closed%' then _m5j.ist(0, 21, 30) when k like '% late' then t + interval '181 seconds' else t end;
      begin
        if substr(replace(k, 'closed ', ''), 1, 1) <> '-' then
          perform _m5j.st(p, e, k || ': first key', _m5j.js(_m5j.key(n, substr(replace(k, 'closed ', ''), 1, 1), _m5j.phone(n), u + interval '12 seconds')));
        end if;
        if split_part(replace(k, 'closed ', ''), ' ', 2) in ('9', '1') then
          perform _m5j.st(p, e, k || ': second key', _m5j.js(_m5j.key(n, split_part(replace(k, 'closed ', ''), ' ', 2), _m5j.phone(n), u + interval '20 seconds')));
        end if;
        perform _m5j.st(p, e, k || ': hangs up', screening_v2.phone_callback_hangup(_m5j.call(n), 44, u + interval '44 seconds'));
        perform _m5j.st(p, e, k || ': hangs up again', screening_v2.phone_callback_hangup(_m5j.call(n), 45, u + interval '46 seconds'));
        perform _m5j.st(p, e, k || ': a key after it', _m5j.js(_m5j.key(n, '1', _m5j.phone(n), u + interval '50 seconds')));
        perform _m5j.st(p, e, k || ': lists next day', _m5j.lists(e, _m5j.ist(1, 11, 0)));
      end;
    end loop;
    perform _m5j.w(p, 'a stranger rings ' || _m5j.js(_m5j.line_call('h1-str', _m5j.num(77), t)));
    perform _m5j.w(p, 'a stranger presses 1 ' || _m5j.js(_m5j.key('h1-str', '1', _m5j.num(77), t + interval '9 seconds')));
    perform _m5j.w(p, 'a hidden number rings ' || _m5j.js(_m5j.line_call('h1-hid', null, t)));
    perform _m5j.w(p, 'a hidden number presses 9 ' || _m5j.js(_m5j.key('h1-hid', '9', null, t + interval '9 seconds')));
    perform _m5j.w(p, 'and 9 ' || _m5j.js(_m5j.key('h1-hid', '9', null, t + interval '14 seconds')));
    perform _m5j.w(p, 'an unknown call hangs up ' || screening_v2.phone_callback_hangup(_m5j.call('h1-none'), 3, t));
    perform _m5j.w(p, 'no call id ' || screening_v2.phone_callback_hangup(null, 3, t));

  elsif p = 'one-number-two-people' then
    e := _m5j.stage('called yesterday', 'h1-t1', t);
    f := _m5j.mk('h1-t2', 'eligible', null, null, null, _m5j.phone('h1-t1'));
    perform _m5j.line_call('h1-t', _m5j.phone('h1-t1'), t);
    perform _m5j.st(p, e, '1', _m5j.js(_m5j.key('h1-t', '1', _m5j.phone('h1-t1'), t + interval '9 seconds')));
    perform _m5j.st(p, f, 'the other record', _m5j.lists(f, t + m));
    perform _m5j.line_call('h1-tt', _m5j.phone('h1-t1'), t + 2 * m);
    perform _m5j.key('h1-tt', '9', _m5j.phone('h1-t1'), t + 2 * m + interval '9 seconds');
    perform _m5j.st(p, e, '9 and 9', _m5j.js(_m5j.key('h1-tt', '9', _m5j.phone('h1-t1'), t + 2 * m + interval '14 seconds')));
    perform _m5j.st(p, f, 'the other record after it', _m5j.lists(f, t + 4 * m) || ' ' || _m5j.would(f, t + 4 * m));

  elsif p = 'dialled-after-the-request' then
    foreach k in array array['press', 'tap', 'call-now'] loop
      n := 'h1-d' || k;
      e := _m5j.stage('retry later', n, t);
      if k = 'press' then perform _m5j.line_call(n, _m5j.phone(n), t); r := _m5j.key(n, '1', _m5j.phone(n), t + interval '9 seconds');
      elsif k = 'tap' then r := to_jsonb(_m5j.tap(e, t + interval '9 seconds'));
      else r := _m5j.now_press(_m5j.assessment(e, t), t + interval '9 seconds'); end if;
      perform _m5j.st(p, e, k, r::text);
      perform _m5j.st(p, e, k || ': lists', _m5j.lists(e, t + m));
      a := _m5j.dial(e, t + m);
      perform _m5j.st(p, e, k || ': no answer', _m5j.js(_m5j.ev(a, 'sip.originate_timeout', t + 2 * m)));
      perform _m5j.st(p, e, k || ': lists after it', _m5j.lists(e, t + 4 * m) || ' ' || _m5j.would(e, t + 4 * m));
    end loop;

  elsif p = 'whatsapp-plan' then
    perform _m5j.wa_plan_on();
    perform _m5j.next_is_cold(); e := _m5j.mk('h1-pc'); perform _m5j.cold_lane('h1-pc');
    f := _m5j.mk('h1-pw');
    r := screening_v2.whatsapp_plan(t, 200, 15, 25);
    perform _m5j.w(p, 'plan ' || r::text);
    perform _m5j.w(p, 'messages ' || coalesce((select string_agg(x.purpose || ' ' || x.status, ', ' order by x.purpose, x.id) from screening_v2.whatsapp_messages x where x.engagement_id in (e, f)), 'none'));
    r := screening_v2.whatsapp_plan(t + m, 200, 15, 25);
    perform _m5j.w(p, 'plan again ' || r::text);
  else
    raise exception 'unknown scene %', p;
  end if;
  select array_agg(distinct cand) into c from _m5j.fx where tag like 'h1-%';
  perform _m5j.rows(p, c);
  perform _m5j.more(p, c);
end;
$$;
create function _m5j.scenes() returns text[] language sql immutable as $$
  select array['press-1', 'tap', 'call-now', 'booking-team', 'booking-voice', 'booking-whatsapp', 'another-round', 'booking-refusals',
               'voice-confirmation', 'recorded-line', 'one-number-two-people', 'dialled-after-the-request', 'whatsapp-plan'];
$$;
-- Recorded from a database that stops at 0256 (the same scripts, the same fixtures).
insert into _m5j.golden (scene, ord, line) values
  ('press-1', 1, 'waiting: 1 -> {"say": "press1", "status": "ok", "outcome": "stamped"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 2, 'waiting: 1 again -> {"status": "stale"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 3, 'waiting: hangs up -> ok | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 4, 'waiting: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "unmatched"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 5, 'waiting: lists at 11:03 -> due,callback | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 6, 'waiting: lists at 15:01 -> due | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 7, 'waiting: admission at 11:03 -> ok | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 8, 'called yesterday: 1 -> {"say": "press1", "status": "ok", "outcome": "stamped"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 9, 'called yesterday: 1 again -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 10, 'called yesterday: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 11, 'called yesterday: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "again"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 12, 'called yesterday: lists at 11:03 -> due,callback | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 13, 'called yesterday: lists at 15:01 -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 14, 'called yesterday: admission at 11:03 -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 15, 'retry later: 1 -> {"say": "press1", "status": "ok", "outcome": "stamped"} | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 16, 'retry later: 1 again -> {"status": "stale"} | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 17, 'retry later: hangs up -> ok | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 18, 'retry later: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "again"} | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 19, 'retry later: lists at 11:03 -> due,callback | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 20, 'retry later: lists at 15:01 -> due | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 21, 'retry later: admission at 11:03 -> ok | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 22, 'two calls today: 1 -> {"say": "press1", "status": "ok", "outcome": "tomorrow"} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 23, 'two calls today: 1 again -> {"status": "stale"} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 24, 'two calls today: hangs up -> ok | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 25, 'two calls today: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "tomorrow"} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 26, 'two calls today: lists at 11:03 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 27, 'two calls today: lists at 15:01 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 28, 'two calls today: admission at 11:03 -> state_not_admissible | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 29, 'declined today: 1 -> {"say": "press1", "status": "ok", "outcome": "stamped"} | eligible/abandoned_pre_disclosure next 14 05:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 30, 'declined today: 1 again -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 05:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 31, 'declined today: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 05:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 32, 'declined today: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "again"} | eligible/abandoned_pre_disclosure next 14 05:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 33, 'declined today: lists at 11:03 -> due,callback | eligible/abandoned_pre_disclosure next 14 05:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 34, 'declined today: lists at 15:01 -> due | eligible/abandoned_pre_disclosure next 14 05:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 35, 'declined today: admission at 11:03 -> ok | eligible/abandoned_pre_disclosure next 14 05:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 36, 'booked: 1 -> {"say": "press1", "status": "ok", "outcome": "booked"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 37, 'booked: 1 again -> {"status": "stale"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 38, 'booked: hangs up -> ok | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 39, 'booked: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "unmatched"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 40, 'booked: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 41, 'booked: lists at 15:01 -> due | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 42, 'booked: admission at 11:03 -> ok | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 43, 'reconnecting: 1 -> {"say": "press1", "status": "ok", "outcome": "in_call"} | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('press-1', 44, 'reconnecting: 1 again -> {"status": "stale"} | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('press-1', 45, 'reconnecting: hangs up -> ok | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('press-1', 46, 'reconnecting: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "in_call"} | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('press-1', 47, 'reconnecting: lists at 11:03 -> due | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('press-1', 48, 'reconnecting: lists at 15:01 -> due | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('press-1', 49, 'reconnecting: admission at 11:03 -> ok | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('press-1', 50, 'on the phone: 1 -> {"say": "press1", "status": "ok", "outcome": "in_call"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 51, 'on the phone: 1 again -> {"status": "stale"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 52, 'on the phone: hangs up -> ok | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 53, 'on the phone: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "in_call"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 54, 'on the phone: lists at 11:03 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 55, 'on the phone: lists at 15:01 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 56, 'on the phone: admission at 11:03 -> state_not_admissible | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 57, 'talking: 1 -> {"say": "press1", "status": "ok", "outcome": "in_call"} | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('press-1', 58, 'talking: 1 again -> {"status": "stale"} | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('press-1', 59, 'talking: hangs up -> ok | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('press-1', 60, 'talking: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "in_call"} | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('press-1', 61, 'talking: lists at 11:03 -> none | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('press-1', 62, 'talking: lists at 15:01 -> none | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('press-1', 63, 'talking: admission at 11:03 -> state_not_admissible | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('press-1', 64, 'held: 1 -> {"say": "press1", "status": "ok", "outcome": "soon"} | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 65, 'held: 1 again -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 66, 'held: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 67, 'held: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "unmatched"} | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 68, 'held: lists at 11:03 -> none | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 69, 'held: lists at 15:01 -> due | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 70, 'held: admission at 11:03 -> not_yet_eligible | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 71, 'asked for: 1 -> {"say": "press1", "status": "ok", "outcome": "stamped"} | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 72, 'asked for: 1 again -> {"status": "stale"} | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 73, 'asked for: hangs up -> ok | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 74, 'asked for: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "unmatched"} | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 75, 'asked for: lists at 11:03 -> due,callback | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 76, 'asked for: lists at 15:01 -> due | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 77, 'asked for: admission at 11:03 -> ok | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 78, 'not ready: 1 -> {"say": "press1", "status": "ok", "outcome": "soon"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 79, 'not ready: 1 again -> {"status": "stale"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 80, 'not ready: hangs up -> ok | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 81, 'not ready: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "unmatched"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 82, 'not ready: lists at 11:03 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 83, 'not ready: lists at 15:01 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 84, 'not ready: admission at 11:03 -> state_not_admissible | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 85, 'closed: 1 -> {"say": "press1", "status": "ok", "outcome": "closed"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 86, 'closed: 1 again -> {"status": "stale"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 87, 'closed: hangs up -> ok | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 88, 'closed: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "unmatched"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 89, 'closed: lists at 11:03 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 90, 'closed: lists at 15:01 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 91, 'closed: admission at 11:03 -> engagement_terminal | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 92, 'finished: 1 -> {"say": "press1", "status": "ok", "outcome": "closed"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 93, 'finished: 1 again -> {"status": "stale"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 94, 'finished: hangs up -> ok | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 95, 'finished: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "unmatched"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 96, 'finished: lists at 11:03 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 97, 'finished: lists at 15:01 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 98, 'finished: admission at 11:03 -> engagement_terminal | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('press-1', 99, 'opted out: 1 -> {"say": "press1", "status": "ok", "outcome": "closed"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('press-1', 100, 'opted out: 1 again -> {"status": "stale"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('press-1', 101, 'opted out: hangs up -> ok | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('press-1', 102, 'opted out: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "unmatched"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('press-1', 103, 'opted out: lists at 11:03 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('press-1', 104, 'opted out: lists at 15:01 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('press-1', 105, 'opted out: admission at 11:03 -> engagement_terminal | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('press-1', 106, 'on the list: 1 -> {"say": "press1", "status": "ok", "outcome": "closed"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 107, 'on the list: 1 again -> {"status": "stale"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 108, 'on the list: hangs up -> ok | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 109, 'on the list: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "unmatched"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 110, 'on the list: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 111, 'on the list: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 112, 'on the list: admission at 11:03 -> suppressed | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 113, 'job paused: 1 -> {"say": "press1", "status": "ok", "outcome": "soon"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 114, 'job paused: 1 again -> {"status": "stale"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 115, 'job paused: hangs up -> ok | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 116, 'job paused: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "unmatched"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 117, 'job paused: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 118, 'job paused: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 119, 'job paused: admission at 11:03 -> mapping_not_enabled | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 120, 'application ended: 1 -> {"say": "press1", "status": "ok", "outcome": "closed"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 121, 'application ended: 1 again -> {"status": "stale"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 122, 'application ended: hangs up -> ok | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 123, 'application ended: 1 on a second call -> {"say": "press1", "status": "ok", "outcome": "unmatched"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 124, 'application ended: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 125, 'application ended: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 126, 'application ended: admission at 11:03 -> application_not_live | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('press-1', 127, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('press-1', 128, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T03:35:00Z dial_started_at=2032-04-14T03:35:01Z ended_at=2032-04-14T03:36:00Z lease_expires_at=2032-04-14T03:50:00Z'),
  ('press-1', 129, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T04:30:00Z dial_started_at=2032-04-14T04:30:01Z ended_at=2032-04-14T04:31:00Z lease_expires_at=2032-04-14T04:45:00Z'),
  ('press-1', 130, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:00:00Z dial_started_at=2032-04-14T05:00:01Z answered_at=2032-04-14T05:00:08Z ended_at=2032-04-14T05:10:00Z lease_expires_at=2032-04-14T05:15:00Z session_id=<id>'),
  ('press-1', 131, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:10:00Z dial_started_at=2032-04-14T05:10:01Z answered_at=2032-04-14T05:10:09Z ended_at=2032-04-14T05:11:00Z lease_expires_at=2032-04-14T05:25:00Z'),
  ('press-1', 132, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:20:00Z dial_started_at=2032-04-14T05:20:01Z ended_at=2032-04-14T05:21:00Z lease_expires_at=2032-04-14T05:35:00Z'),
  ('press-1', 133, 'attempt attempt_seq=1 kind=initial state=human epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:27:00Z dial_started_at=2032-04-14T05:27:01Z answered_at=2032-04-14T05:27:08Z lease_owner=m065j lease_expires_at=2032-04-14T05:42:00Z session_id=<id>'),
  ('press-1', 134, 'attempt attempt_seq=1 kind=initial state=admitted epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:29:00Z dial_started_at=2032-04-14T05:29:01Z lease_owner=m065j lease_expires_at=2032-04-14T05:44:00Z'),
  ('press-1', 135, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('press-1', 136, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('press-1', 137, 'event source=internal event_type=call.no_answer received_at=2032-04-14T03:36:00Z applied=true'),
  ('press-1', 138, 'event source=internal event_type=call.no_answer received_at=2032-04-14T04:31:00Z applied=true'),
  ('press-1', 139, 'event source=internal event_type=call.answered received_at=2032-04-14T05:00:08Z applied=true'),
  ('press-1', 140, 'event source=internal event_type=classify.human received_at=2032-04-14T05:00:12Z applied=true'),
  ('press-1', 141, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:00:30Z applied=true'),
  ('press-1', 142, 'event source=reconciliation event_type=sip.participant_left received_at=2032-04-14T05:10:00Z applied=true'),
  ('press-1', 143, 'event source=internal event_type=call.answered received_at=2032-04-14T05:10:09Z applied=true'),
  ('press-1', 144, 'event source=internal event_type=sip.participant_left received_at=2032-04-14T05:11:00Z applied=true'),
  ('press-1', 145, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:21:00Z applied=true'),
  ('press-1', 146, 'event source=internal event_type=call.answered received_at=2032-04-14T05:27:08Z applied=true'),
  ('press-1', 147, 'event source=internal event_type=classify.human received_at=2032-04-14T05:27:12Z applied=true'),
  ('press-1', 148, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:27:30Z applied=true'),
  ('press-1', 149, 'event source=internal event_type=engagement.call_now_retry received_at=2032-04-14T05:30:00Z applied=true'),
  ('press-1', 150, 'appointment starts_at=2032-04-14T08:30:00Z ends_at=2032-04-14T08:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T04:30:00Z'),
  ('press-1', 151, 'session status=in_progress'),
  ('press-1', 152, 'session status=in_progress'),
  ('press-1', 153, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-05T06:30:00Z'),
  ('press-1', 154, 'do-not-call reason=operator source=operator created_at=2032-04-13T05:30:00Z'),
  ('press-1', 155, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('press-1', 156, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('press-1', 157, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('press-1', 158, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('press-1', 159, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('press-1', 160, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('press-1', 161, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 1, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('press-1', 162, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('press-1', 163, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('press-1', 164, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('press-1', 165, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=stamped callback_at=2032-04-14T05:30:00Z ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for true'),
  ('press-1', 166, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=stamped callback_at=2032-04-14T05:30:00Z ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for true'),
  ('press-1', 167, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=stamped callback_at=2032-04-14T05:30:00Z ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for true'),
  ('press-1', 168, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=closed ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 169, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=closed ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 170, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=in_call ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 171, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=closed ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 172, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=in_call ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 173, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=booked ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 174, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=closed ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 175, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=soon ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 176, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=stamped callback_at=2032-04-14T05:30:00Z ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for true'),
  ('press-1', 177, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=soon ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 178, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=tomorrow ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 179, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=soon ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 180, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=closed ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 181, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=in_call ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for false'),
  ('press-1', 182, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=stamped callback_at=2032-04-14T05:30:00Z ended_at=2032-04-14T05:30:09Z bill_seconds=31 created_at=2032-04-14T05:29:40Z updated_at=2032-04-14T05:30:09Z matched true for true'),
  ('press-1', 183, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched false for false'),
  ('press-1', 184, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=in_call created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched true for false'),
  ('press-1', 185, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=in_call created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched true for false'),
  ('press-1', 186, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched false for false'),
  ('press-1', 187, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=again created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched true for false'),
  ('press-1', 188, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched false for false'),
  ('press-1', 189, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched false for false'),
  ('press-1', 190, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=in_call created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched true for false'),
  ('press-1', 191, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=tomorrow created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched true for false'),
  ('press-1', 192, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=again created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched true for false'),
  ('press-1', 193, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched false for false'),
  ('press-1', 194, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched false for false'),
  ('press-1', 195, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched false for false'),
  ('press-1', 196, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched false for false'),
  ('press-1', 197, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched false for false'),
  ('press-1', 198, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched false for false'),
  ('press-1', 199, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=again created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched true for false'),
  ('press-1', 200, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:31:00Z updated_at=2032-04-14T05:31:09Z matched false for false'),
  ('press-1', 201, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:31:00Z'),
  ('press-1', 202, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('press-1', 203, 'screening cycle_number=1 state=eligible state_reason=call_now next_eligible_at=2032-04-14T05:30:00Z last_attempt_at=2032-04-14T05:20:00Z no_answer_attempts=1 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('press-1', 204, 'screening cycle_number=1 state=awaiting_retry last_attempt_at=2032-04-14T04:30:00Z no_answer_attempts=2 no_answer_limit=3 reconnects_used=0 version=5 updated_at=2032-04-14T04:31:00Z'),
  ('press-1', 205, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T05:30:00Z last_attempt_at=2032-04-14T05:10:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:30:00Z'),
  ('press-1', 206, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T04:30:00Z'),
  ('press-1', 207, 'screening cycle_number=1 state=reconnecting last_attempt_at=2032-04-14T05:00:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=1 version=4 updated_at=2032-04-14T05:10:00Z'),
  ('press-1', 208, 'screening cycle_number=1 state=dialing last_attempt_at=2032-04-14T05:29:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:29:00Z'),
  ('press-1', 209, 'screening cycle_number=1 state=in_call last_attempt_at=2032-04-14T05:27:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:27:30Z'),
  ('press-1', 210, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T08:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:40:00Z'),
  ('press-1', 211, 'screening cycle_number=1 state=eligible state_reason=call_now next_eligible_at=2032-04-14T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-04-14T05:30:00Z'),
  ('press-1', 212, 'screening cycle_number=1 state=pending_prereqs no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:42:00Z'),
  ('press-1', 213, 'screening cycle_number=1 state=abandoned_no_answer no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:43:00Z'),
  ('press-1', 214, 'screening cycle_number=1 state=completed no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:44:00Z'),
  ('press-1', 215, 'screening cycle_number=1 state=opted_out no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-05T06:30:00Z updated_at=2032-03-25T03:45:00Z'),
  ('press-1', 216, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:46:00Z'),
  ('press-1', 217, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:47:00Z'),
  ('press-1', 218, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:48:00Z'),
  ('tap', 1, 'waiting: tap -> stamped | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 2, 'waiting: tap again -> again | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 3, 'waiting: lists at 11:03 -> due,tap | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 4, 'waiting: lists at 15:01 -> due | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 5, 'waiting: admission at 11:03 -> ok | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 6, 'called yesterday: tap -> stamped | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 7, 'called yesterday: tap again -> again | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 8, 'called yesterday: lists at 11:03 -> due,tap | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 9, 'called yesterday: lists at 15:01 -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 10, 'called yesterday: admission at 11:03 -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 11, 'retry later: tap -> stamped | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 12, 'retry later: tap again -> again | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 13, 'retry later: lists at 11:03 -> due,tap | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 14, 'retry later: lists at 15:01 -> due | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 15, 'retry later: admission at 11:03 -> ok | eligible/call_now next 14 05:30:00 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 16, 'two calls today: tap -> tomorrow | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 17, 'two calls today: tap again -> tomorrow | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 18, 'two calls today: lists at 11:03 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 19, 'two calls today: lists at 15:01 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 20, 'two calls today: admission at 11:03 -> state_not_admissible | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 21, 'declined today: tap -> soon | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 22, 'declined today: tap again -> soon | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 23, 'declined today: lists at 11:03 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 24, 'declined today: lists at 15:01 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 25, 'declined today: admission at 11:03 -> not_yet_eligible | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 26, 'booked: tap -> booked | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 27, 'booked: tap again -> booked | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 28, 'booked: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 29, 'booked: lists at 15:01 -> due | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 30, 'booked: admission at 11:03 -> ok | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 31, 'reconnecting: tap -> in_call | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('tap', 32, 'reconnecting: tap again -> in_call | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('tap', 33, 'reconnecting: lists at 11:03 -> due | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('tap', 34, 'reconnecting: lists at 15:01 -> due | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('tap', 35, 'reconnecting: admission at 11:03 -> ok | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('tap', 36, 'on the phone: tap -> in_call | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 37, 'on the phone: tap again -> in_call | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 38, 'on the phone: lists at 11:03 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 39, 'on the phone: lists at 15:01 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 40, 'on the phone: admission at 11:03 -> state_not_admissible | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 41, 'talking: tap -> in_call | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('tap', 42, 'talking: tap again -> in_call | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('tap', 43, 'talking: lists at 11:03 -> none | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('tap', 44, 'talking: lists at 15:01 -> none | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('tap', 45, 'talking: admission at 11:03 -> state_not_admissible | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('tap', 46, 'held: tap -> soon | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 47, 'held: tap again -> soon | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 48, 'held: lists at 11:03 -> none | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 49, 'held: lists at 15:01 -> due | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 50, 'held: admission at 11:03 -> not_yet_eligible | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 51, 'asked for: tap -> stamped | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 52, 'asked for: tap again -> again | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 53, 'asked for: lists at 11:03 -> due,tap | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 54, 'asked for: lists at 15:01 -> due | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 55, 'asked for: admission at 11:03 -> ok | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 56, 'not ready: tap -> soon | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 57, 'not ready: tap again -> soon | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 58, 'not ready: lists at 11:03 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 59, 'not ready: lists at 15:01 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 60, 'not ready: admission at 11:03 -> state_not_admissible | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 61, 'closed: tap -> closed | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('tap', 62, 'closed: tap again -> closed | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('tap', 63, 'closed: lists at 11:03 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('tap', 64, 'closed: lists at 15:01 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('tap', 65, 'closed: admission at 11:03 -> engagement_terminal | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('tap', 66, 'finished: tap -> closed | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('tap', 67, 'finished: tap again -> closed | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('tap', 68, 'finished: lists at 11:03 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('tap', 69, 'finished: lists at 15:01 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('tap', 70, 'finished: admission at 11:03 -> engagement_terminal | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('tap', 71, 'opted out: tap -> closed | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('tap', 72, 'opted out: tap again -> closed | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('tap', 73, 'opted out: lists at 11:03 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('tap', 74, 'opted out: lists at 15:01 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('tap', 75, 'opted out: admission at 11:03 -> engagement_terminal | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('tap', 76, 'on the list: tap -> closed | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 77, 'on the list: tap again -> closed | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 78, 'on the list: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 79, 'on the list: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 80, 'on the list: admission at 11:03 -> suppressed | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 81, 'job paused: tap -> soon | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 82, 'job paused: tap again -> soon | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 83, 'job paused: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 84, 'job paused: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 85, 'job paused: admission at 11:03 -> mapping_not_enabled | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 86, 'application ended: tap -> closed | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 87, 'application ended: tap again -> closed | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 88, 'application ended: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 89, 'application ended: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 90, 'application ended: admission at 11:03 -> application_not_live | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('tap', 91, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('tap', 92, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T03:35:00Z dial_started_at=2032-04-14T03:35:01Z ended_at=2032-04-14T03:36:00Z lease_expires_at=2032-04-14T03:50:00Z'),
  ('tap', 93, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T04:30:00Z dial_started_at=2032-04-14T04:30:01Z ended_at=2032-04-14T04:31:00Z lease_expires_at=2032-04-14T04:45:00Z'),
  ('tap', 94, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:00:00Z dial_started_at=2032-04-14T05:00:01Z answered_at=2032-04-14T05:00:08Z ended_at=2032-04-14T05:10:00Z lease_expires_at=2032-04-14T05:15:00Z session_id=<id>'),
  ('tap', 95, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:10:00Z dial_started_at=2032-04-14T05:10:01Z answered_at=2032-04-14T05:10:09Z ended_at=2032-04-14T05:11:00Z lease_expires_at=2032-04-14T05:25:00Z'),
  ('tap', 96, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:20:00Z dial_started_at=2032-04-14T05:20:01Z ended_at=2032-04-14T05:21:00Z lease_expires_at=2032-04-14T05:35:00Z'),
  ('tap', 97, 'attempt attempt_seq=1 kind=initial state=human epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:27:00Z dial_started_at=2032-04-14T05:27:01Z answered_at=2032-04-14T05:27:08Z lease_owner=m065j lease_expires_at=2032-04-14T05:42:00Z session_id=<id>'),
  ('tap', 98, 'attempt attempt_seq=1 kind=initial state=admitted epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:29:00Z dial_started_at=2032-04-14T05:29:01Z lease_owner=m065j lease_expires_at=2032-04-14T05:44:00Z'),
  ('tap', 99, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('tap', 100, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('tap', 101, 'event source=internal event_type=call.no_answer received_at=2032-04-14T03:36:00Z applied=true'),
  ('tap', 102, 'event source=internal event_type=call.no_answer received_at=2032-04-14T04:31:00Z applied=true'),
  ('tap', 103, 'event source=internal event_type=call.answered received_at=2032-04-14T05:00:08Z applied=true'),
  ('tap', 104, 'event source=internal event_type=classify.human received_at=2032-04-14T05:00:12Z applied=true'),
  ('tap', 105, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:00:30Z applied=true'),
  ('tap', 106, 'event source=reconciliation event_type=sip.participant_left received_at=2032-04-14T05:10:00Z applied=true'),
  ('tap', 107, 'event source=internal event_type=call.answered received_at=2032-04-14T05:10:09Z applied=true'),
  ('tap', 108, 'event source=internal event_type=sip.participant_left received_at=2032-04-14T05:11:00Z applied=true'),
  ('tap', 109, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:21:00Z applied=true'),
  ('tap', 110, 'event source=internal event_type=call.answered received_at=2032-04-14T05:27:08Z applied=true'),
  ('tap', 111, 'event source=internal event_type=classify.human received_at=2032-04-14T05:27:12Z applied=true'),
  ('tap', 112, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:27:30Z applied=true'),
  ('tap', 113, 'event source=internal event_type=engagement.call_now_retry received_at=2032-04-14T05:30:00Z applied=true'),
  ('tap', 114, 'appointment starts_at=2032-04-14T08:30:00Z ends_at=2032-04-14T08:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T04:30:00Z'),
  ('tap', 115, 'session status=in_progress'),
  ('tap', 116, 'session status=in_progress'),
  ('tap', 117, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-05T06:30:00Z'),
  ('tap', 118, 'do-not-call reason=operator source=operator created_at=2032-04-13T05:30:00Z'),
  ('tap', 119, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('tap', 120, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('tap', 121, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('tap', 122, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('tap', 123, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('tap', 124, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('tap', 125, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 1, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('tap', 126, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('tap', 127, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('tap', 128, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('tap', 129, 'thread lane=warm tap_outcome=closed tap_outcome_at=2032-04-14T05:31:00Z needs_team=false updated_at=2032-04-14T05:31:00Z for false'),
  ('tap', 130, 'thread lane=warm tap_at=2032-04-14T05:30:00Z tap_outcome=stamped tap_outcome_at=2032-04-14T05:30:00Z needs_team=false updated_at=2032-04-14T05:30:00Z for true'),
  ('tap', 131, 'thread lane=warm tap_at=2032-04-14T05:30:00Z tap_outcome=stamped tap_outcome_at=2032-04-14T05:30:00Z needs_team=false updated_at=2032-04-14T05:30:00Z for true'),
  ('tap', 132, 'thread lane=warm tap_outcome=closed tap_outcome_at=2032-04-14T05:31:00Z needs_team=false updated_at=2032-04-14T05:31:00Z for false'),
  ('tap', 133, 'thread lane=warm tap_outcome=soon tap_outcome_at=2032-04-14T05:31:00Z needs_team=false updated_at=2032-04-14T05:31:00Z for false'),
  ('tap', 134, 'thread lane=warm tap_outcome=soon tap_outcome_at=2032-04-14T05:31:00Z needs_team=false updated_at=2032-04-14T05:31:00Z for false'),
  ('tap', 135, 'thread lane=warm needs_team=false updated_at=2032-04-14T05:29:00Z for false'),
  ('tap', 136, 'thread lane=warm tap_outcome=closed tap_outcome_at=2032-04-14T05:31:00Z needs_team=false updated_at=2032-04-14T05:31:00Z for false'),
  ('tap', 137, 'thread lane=warm tap_outcome=soon tap_outcome_at=2032-04-14T05:31:00Z needs_team=false updated_at=2032-04-14T05:31:00Z for false'),
  ('tap', 138, 'thread lane=warm tap_outcome=closed tap_outcome_at=2032-04-14T05:31:00Z needs_team=false updated_at=2032-04-14T05:31:00Z for false'),
  ('tap', 139, 'thread lane=warm needs_team=false updated_at=2032-04-14T05:29:00Z for false'),
  ('tap', 140, 'thread lane=warm tap_outcome=booked tap_outcome_at=2032-04-14T05:31:00Z needs_team=false updated_at=2032-04-14T05:31:00Z for false'),
  ('tap', 141, 'thread lane=warm tap_outcome=closed tap_outcome_at=2032-04-14T05:31:00Z needs_team=false updated_at=2032-04-14T05:31:00Z for false'),
  ('tap', 142, 'thread lane=warm needs_team=false updated_at=2032-04-14T05:29:00Z for false'),
  ('tap', 143, 'thread lane=warm tap_at=2032-04-14T05:30:00Z tap_outcome=stamped tap_outcome_at=2032-04-14T05:30:00Z needs_team=false updated_at=2032-04-14T05:30:00Z for true'),
  ('tap', 144, 'thread lane=warm tap_at=2032-04-14T05:30:00Z tap_outcome=stamped tap_outcome_at=2032-04-14T05:30:00Z needs_team=false updated_at=2032-04-14T05:30:00Z for true'),
  ('tap', 145, 'thread lane=warm tap_outcome=soon tap_outcome_at=2032-04-14T05:31:00Z needs_team=false updated_at=2032-04-14T05:31:00Z for false'),
  ('tap', 146, 'thread lane=warm tap_outcome=tomorrow tap_outcome_at=2032-04-14T05:31:00Z needs_team=false updated_at=2032-04-14T05:31:00Z for false'),
  ('tap', 147, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:31:00Z'),
  ('tap', 148, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('tap', 149, 'screening cycle_number=1 state=eligible state_reason=call_now next_eligible_at=2032-04-14T05:30:00Z last_attempt_at=2032-04-14T05:20:00Z no_answer_attempts=1 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('tap', 150, 'screening cycle_number=1 state=awaiting_retry last_attempt_at=2032-04-14T04:30:00Z no_answer_attempts=2 no_answer_limit=3 reconnects_used=0 version=5 updated_at=2032-04-14T04:31:00Z'),
  ('tap', 151, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-15T03:30:00Z last_attempt_at=2032-04-14T05:10:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:11:00Z'),
  ('tap', 152, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T04:30:00Z'),
  ('tap', 153, 'screening cycle_number=1 state=reconnecting last_attempt_at=2032-04-14T05:00:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=1 version=4 updated_at=2032-04-14T05:10:00Z'),
  ('tap', 154, 'screening cycle_number=1 state=dialing last_attempt_at=2032-04-14T05:29:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:29:00Z'),
  ('tap', 155, 'screening cycle_number=1 state=in_call last_attempt_at=2032-04-14T05:27:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:27:30Z'),
  ('tap', 156, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T08:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:40:00Z'),
  ('tap', 157, 'screening cycle_number=1 state=eligible state_reason=call_now next_eligible_at=2032-04-14T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-04-14T05:30:00Z'),
  ('tap', 158, 'screening cycle_number=1 state=pending_prereqs no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:42:00Z'),
  ('tap', 159, 'screening cycle_number=1 state=abandoned_no_answer no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:43:00Z'),
  ('tap', 160, 'screening cycle_number=1 state=completed no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:44:00Z'),
  ('tap', 161, 'screening cycle_number=1 state=opted_out no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-05T06:30:00Z updated_at=2032-03-25T03:45:00Z'),
  ('tap', 162, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:46:00Z'),
  ('tap', 163, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:47:00Z'),
  ('tap', 164, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:48:00Z'),
  ('call-now', 1, 'waiting: call now -> {"status": "ok", "changed": true, "outcome": "stamped"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 2, 'waiting: the same request again -> {"status": "ok", "changed": false, "outcome": "stamped"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 3, 'waiting: lists at 11:03 -> due,call_now | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 4, 'waiting: lists at 15:01 -> due | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 5, 'waiting: admission at 11:03 -> ok | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 6, 'called yesterday: call now -> {"status": "ok", "changed": true, "outcome": "stamped"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 7, 'called yesterday: the same request again -> {"status": "ok", "changed": false, "outcome": "stamped"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 8, 'called yesterday: lists at 11:03 -> due,call_now | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 9, 'called yesterday: lists at 15:01 -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 10, 'called yesterday: admission at 11:03 -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 11, 'retry later: call now -> {"status": "ok", "changed": true, "outcome": "stamped"} | eligible/call_now next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 12, 'retry later: the same request again -> {"status": "ok", "changed": false, "outcome": "stamped"} | eligible/call_now next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 13, 'retry later: lists at 11:03 -> due,call_now | eligible/call_now next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 14, 'retry later: lists at 15:01 -> due | eligible/call_now next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 15, 'retry later: admission at 11:03 -> ok | eligible/call_now next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 16, 'two calls today: call now -> {"status": "ok", "changed": true, "outcome": "refused_two_today"} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 17, 'two calls today: the same request again -> {"status": "final", "outcome": "refused_two_today"} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 18, 'two calls today: lists at 11:03 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 19, 'two calls today: lists at 15:01 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 20, 'two calls today: admission at 11:03 -> state_not_admissible | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 21, 'declined today: call now -> {"status": "ok", "changed": true, "outcome": "waiting_hold"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 22, 'declined today: the same request again -> {"status": "ok", "changed": false, "outcome": "waiting_hold"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 23, 'declined today: lists at 11:03 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 24, 'declined today: lists at 15:01 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 25, 'declined today: admission at 11:03 -> not_yet_eligible | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 26, 'booked: call now -> {"status": "ok", "changed": true, "outcome": "refused_booked"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 27, 'booked: the same request again -> {"status": "final", "outcome": "refused_booked"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 28, 'booked: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 29, 'booked: lists at 15:01 -> due | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 30, 'booked: admission at 11:03 -> ok | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 31, 'reconnecting: call now -> {"status": "ok", "changed": true, "outcome": "waiting_in_call"} | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('call-now', 32, 'reconnecting: the same request again -> {"status": "ok", "changed": false, "outcome": "waiting_in_call"} | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('call-now', 33, 'reconnecting: lists at 11:03 -> due | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('call-now', 34, 'reconnecting: lists at 15:01 -> due | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('call-now', 35, 'reconnecting: admission at 11:03 -> ok | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('call-now', 36, 'on the phone: call now -> {"status": "ok", "changed": true, "outcome": "waiting_in_call"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 37, 'on the phone: the same request again -> {"status": "ok", "changed": false, "outcome": "waiting_in_call"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 38, 'on the phone: lists at 11:03 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 39, 'on the phone: lists at 15:01 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 40, 'on the phone: admission at 11:03 -> state_not_admissible | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 41, 'talking: call now -> {"status": "ok", "changed": true, "outcome": "waiting_in_call"} | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('call-now', 42, 'talking: the same request again -> {"status": "ok", "changed": false, "outcome": "waiting_in_call"} | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('call-now', 43, 'talking: lists at 11:03 -> none | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('call-now', 44, 'talking: lists at 15:01 -> none | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('call-now', 45, 'talking: admission at 11:03 -> state_not_admissible | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('call-now', 46, 'held: call now -> {"status": "ok", "changed": true, "outcome": "waiting_hold"} | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 47, 'held: the same request again -> {"status": "ok", "changed": false, "outcome": "waiting_hold"} | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 48, 'held: lists at 11:03 -> none | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 49, 'held: lists at 15:01 -> due | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 50, 'held: admission at 11:03 -> not_yet_eligible | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 51, 'asked for: call now -> {"status": "ok", "changed": true, "outcome": "stamped"} | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 52, 'asked for: the same request again -> {"status": "ok", "changed": false, "outcome": "stamped"} | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 53, 'asked for: lists at 11:03 -> due,call_now | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 54, 'asked for: lists at 15:01 -> due | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 55, 'asked for: admission at 11:03 -> ok | eligible/call_now next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 56, 'not ready: call now -> {"status": "ok", "changed": true, "outcome": "waiting_prereqs"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 57, 'not ready: the same request again -> {"status": "ok", "changed": false, "outcome": "waiting_prereqs"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 58, 'not ready: lists at 11:03 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 59, 'not ready: lists at 15:01 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 60, 'not ready: admission at 11:03 -> state_not_admissible | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 61, 'closed: call now -> {"status": "ok", "changed": true, "outcome": "refused_three_calls"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('call-now', 62, 'closed: the same request again -> {"status": "final", "outcome": "refused_three_calls"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('call-now', 63, 'closed: lists at 11:03 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('call-now', 64, 'closed: lists at 15:01 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('call-now', 65, 'closed: admission at 11:03 -> engagement_terminal | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('call-now', 66, 'finished: call now -> {"status": "ok", "changed": true, "outcome": "refused_finished"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('call-now', 67, 'finished: the same request again -> {"status": "final", "outcome": "refused_finished"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('call-now', 68, 'finished: lists at 11:03 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('call-now', 69, 'finished: lists at 15:01 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('call-now', 70, 'finished: admission at 11:03 -> engagement_terminal | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('call-now', 71, 'opted out: call now -> {"status": "ok", "changed": true, "outcome": "refused_do_not_call"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('call-now', 72, 'opted out: the same request again -> {"status": "final", "outcome": "refused_do_not_call"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('call-now', 73, 'opted out: lists at 11:03 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('call-now', 74, 'opted out: lists at 15:01 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('call-now', 75, 'opted out: admission at 11:03 -> engagement_terminal | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('call-now', 76, 'on the list: call now -> {"status": "ok", "changed": true, "outcome": "refused_do_not_call"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 77, 'on the list: the same request again -> {"status": "final", "outcome": "refused_do_not_call"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 78, 'on the list: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 79, 'on the list: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 80, 'on the list: admission at 11:03 -> suppressed | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 81, 'job paused: call now -> {"status": "ok", "changed": true, "outcome": "waiting_job_paused"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 82, 'job paused: the same request again -> {"status": "ok", "changed": false, "outcome": "waiting_job_paused"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 83, 'job paused: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 84, 'job paused: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 85, 'job paused: admission at 11:03 -> mapping_not_enabled | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 86, 'application ended: call now -> {"status": "ok", "changed": true, "outcome": "refused_closed"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 87, 'application ended: the same request again -> {"status": "final", "outcome": "refused_closed"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 88, 'application ended: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 89, 'application ended: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 90, 'application ended: admission at 11:03 -> application_not_live | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-now', 91, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('call-now', 92, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T03:35:00Z dial_started_at=2032-04-14T03:35:01Z ended_at=2032-04-14T03:36:00Z lease_expires_at=2032-04-14T03:50:00Z'),
  ('call-now', 93, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T04:30:00Z dial_started_at=2032-04-14T04:30:01Z ended_at=2032-04-14T04:31:00Z lease_expires_at=2032-04-14T04:45:00Z'),
  ('call-now', 94, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:00:00Z dial_started_at=2032-04-14T05:00:01Z answered_at=2032-04-14T05:00:08Z ended_at=2032-04-14T05:10:00Z lease_expires_at=2032-04-14T05:15:00Z session_id=<id>'),
  ('call-now', 95, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:10:00Z dial_started_at=2032-04-14T05:10:01Z answered_at=2032-04-14T05:10:09Z ended_at=2032-04-14T05:11:00Z lease_expires_at=2032-04-14T05:25:00Z'),
  ('call-now', 96, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:20:00Z dial_started_at=2032-04-14T05:20:01Z ended_at=2032-04-14T05:21:00Z lease_expires_at=2032-04-14T05:35:00Z'),
  ('call-now', 97, 'attempt attempt_seq=1 kind=initial state=human epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:27:00Z dial_started_at=2032-04-14T05:27:01Z answered_at=2032-04-14T05:27:08Z lease_owner=m065j lease_expires_at=2032-04-14T05:42:00Z session_id=<id>'),
  ('call-now', 98, 'attempt attempt_seq=1 kind=initial state=admitted epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:29:00Z dial_started_at=2032-04-14T05:29:01Z lease_owner=m065j lease_expires_at=2032-04-14T05:44:00Z'),
  ('call-now', 99, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('call-now', 100, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('call-now', 101, 'event source=internal event_type=call.no_answer received_at=2032-04-14T03:36:00Z applied=true'),
  ('call-now', 102, 'event source=internal event_type=call.no_answer received_at=2032-04-14T04:31:00Z applied=true'),
  ('call-now', 103, 'event source=internal event_type=call.answered received_at=2032-04-14T05:00:08Z applied=true'),
  ('call-now', 104, 'event source=internal event_type=classify.human received_at=2032-04-14T05:00:12Z applied=true'),
  ('call-now', 105, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:00:30Z applied=true'),
  ('call-now', 106, 'event source=reconciliation event_type=sip.participant_left received_at=2032-04-14T05:10:00Z applied=true'),
  ('call-now', 107, 'event source=internal event_type=call.answered received_at=2032-04-14T05:10:09Z applied=true'),
  ('call-now', 108, 'event source=internal event_type=sip.participant_left received_at=2032-04-14T05:11:00Z applied=true'),
  ('call-now', 109, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:21:00Z applied=true'),
  ('call-now', 110, 'event source=internal event_type=call.answered received_at=2032-04-14T05:27:08Z applied=true'),
  ('call-now', 111, 'event source=internal event_type=classify.human received_at=2032-04-14T05:27:12Z applied=true'),
  ('call-now', 112, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:27:30Z applied=true'),
  ('call-now', 113, 'event source=internal event_type=engagement.call_now_retry received_at=2032-04-14T05:30:00Z applied=true'),
  ('call-now', 114, 'appointment starts_at=2032-04-14T08:30:00Z ends_at=2032-04-14T08:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T04:30:00Z'),
  ('call-now', 115, 'session status=in_progress'),
  ('call-now', 116, 'session status=in_progress'),
  ('call-now', 117, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-05T06:30:00Z'),
  ('call-now', 118, 'do-not-call reason=operator source=operator created_at=2032-04-13T05:30:00Z'),
  ('call-now', 119, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('call-now', 120, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('call-now', 121, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('call-now', 122, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('call-now', 123, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('call-now', 124, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('call-now', 125, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 1, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('call-now', 126, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('call-now', 127, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('call-now', 128, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('call-now', 129, 'call-now request state=active call_now_outcome=refused_closed call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 130, 'call-now request state=active call_now_outcome=stamped call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 131, 'call-now request state=active call_now_outcome=refused_booked call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 132, 'call-now request state=active call_now_outcome=stamped call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 133, 'call-now request state=active call_now_outcome=refused_three_calls call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 134, 'call-now request state=active call_now_outcome=waiting_hold call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 135, 'call-now request state=active call_now_outcome=refused_finished call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 136, 'call-now request state=active call_now_outcome=waiting_hold call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 137, 'call-now request state=active call_now_outcome=waiting_job_paused call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 138, 'call-now request state=active call_now_outcome=waiting_prereqs call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 139, 'call-now request state=active call_now_outcome=refused_do_not_call call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 140, 'call-now request state=active call_now_outcome=waiting_in_call call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 141, 'call-now request state=active call_now_outcome=refused_do_not_call call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 142, 'call-now request state=active call_now_outcome=waiting_in_call call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 143, 'call-now request state=active call_now_outcome=stamped call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 144, 'call-now request state=active call_now_outcome=waiting_in_call call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 145, 'call-now request state=active call_now_outcome=refused_two_today call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 146, 'call-now request state=active call_now_outcome=stamped call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 147, 'screening cycle_number=1 state=eligible call_now_at=2032-04-14T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:31:00Z'),
  ('call-now', 148, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z call_now_at=2032-04-14T05:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('call-now', 149, 'screening cycle_number=1 state=eligible state_reason=call_now call_now_at=2032-04-14T05:30:00Z last_attempt_at=2032-04-14T05:20:00Z no_answer_attempts=1 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('call-now', 150, 'screening cycle_number=1 state=awaiting_retry last_attempt_at=2032-04-14T04:30:00Z no_answer_attempts=2 no_answer_limit=3 reconnects_used=0 version=5 updated_at=2032-04-14T04:31:00Z'),
  ('call-now', 151, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-15T03:30:00Z last_attempt_at=2032-04-14T05:10:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:11:00Z'),
  ('call-now', 152, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T04:30:00Z'),
  ('call-now', 153, 'screening cycle_number=1 state=reconnecting last_attempt_at=2032-04-14T05:00:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=1 version=4 updated_at=2032-04-14T05:10:00Z'),
  ('call-now', 154, 'screening cycle_number=1 state=dialing last_attempt_at=2032-04-14T05:29:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:29:00Z'),
  ('call-now', 155, 'screening cycle_number=1 state=in_call last_attempt_at=2032-04-14T05:27:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:27:30Z'),
  ('call-now', 156, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T08:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:40:00Z'),
  ('call-now', 157, 'screening cycle_number=1 state=eligible state_reason=call_now next_eligible_at=2032-04-14T05:30:00Z call_now_at=2032-04-14T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:41:00Z'),
  ('call-now', 158, 'screening cycle_number=1 state=pending_prereqs no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:42:00Z'),
  ('call-now', 159, 'screening cycle_number=1 state=abandoned_no_answer no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:43:00Z'),
  ('call-now', 160, 'screening cycle_number=1 state=completed no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:44:00Z'),
  ('call-now', 161, 'screening cycle_number=1 state=opted_out no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-05T06:30:00Z updated_at=2032-03-25T03:45:00Z'),
  ('call-now', 162, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:46:00Z'),
  ('call-now', 163, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:47:00Z'),
  ('call-now', 164, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:48:00Z'),
  ('booking-team', 1, 'waiting: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 2, 'waiting: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 3, 'waiting: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 4, 'waiting: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 5, 'waiting: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 6, 'waiting: admission at 11:03 -> ok | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 7, 'called yesterday: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 8, 'called yesterday: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 9, 'called yesterday: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 10, 'called yesterday: lists at 11:03 -> none | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 11, 'called yesterday: lists at 15:01 -> none | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 12, 'called yesterday: admission at 11:03 -> ok | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 13, 'retry later: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 14, 'retry later: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 15, 'retry later: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 16, 'retry later: lists at 11:03 -> none | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 17, 'retry later: lists at 15:01 -> none | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 18, 'retry later: admission at 11:03 -> ok | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 19, 'two calls today: 15:00 -> {"status": "daily_attempt_exists", "ist_date": "2032-04-14", "dials_today": 2, "max_per_day": 2} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 20, 'two calls today: 16:00 without a version -> {"status": "daily_attempt_exists", "ist_date": "2032-04-14", "dials_today": 2, "max_per_day": 2} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 21, 'two calls today: 16:00 with the version -> {"status": "daily_attempt_exists", "ist_date": "2032-04-14", "dials_today": 2, "max_per_day": 2} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 22, 'two calls today: lists at 11:03 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 23, 'two calls today: lists at 15:01 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 24, 'two calls today: admission at 11:03 -> state_not_admissible | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 25, 'declined today: 15:00 -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-15T03:30:00Z"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 26, 'declined today: 16:00 without a version -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-15T03:30:00Z"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 27, 'declined today: 16:00 with the version -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-15T03:30:00Z"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 28, 'declined today: lists at 11:03 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 29, 'declined today: lists at 15:01 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 30, 'declined today: admission at 11:03 -> not_yet_eligible | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 31, 'booked: 15:00 -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 32, 'booked: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 33, 'booked: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 34, 'booked: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 35, 'booked: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 36, 'booked: admission at 11:03 -> ok | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 37, 'reconnecting: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-team', 38, 'reconnecting: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-team', 39, 'reconnecting: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-team', 40, 'reconnecting: lists at 11:03 -> none | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-team', 41, 'reconnecting: lists at 15:01 -> none | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-team', 42, 'reconnecting: admission at 11:03 -> ok | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-team', 43, 'on the phone: 15:00 -> {"status": "attempt_in_flight"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 44, 'on the phone: 16:00 without a version -> {"status": "attempt_in_flight"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 45, 'on the phone: 16:00 with the version -> {"status": "attempt_in_flight"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 46, 'on the phone: lists at 11:03 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 47, 'on the phone: lists at 15:01 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 48, 'on the phone: admission at 11:03 -> state_not_admissible | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 49, 'talking: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-team', 50, 'talking: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-team', 51, 'talking: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-team', 52, 'talking: lists at 11:03 -> none | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-team', 53, 'talking: lists at 15:01 -> none | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-team', 54, 'talking: admission at 11:03 -> attempt_in_flight | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-team', 55, 'held: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 56, 'held: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 57, 'held: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 58, 'held: lists at 11:03 -> none | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 59, 'held: lists at 15:01 -> none | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 60, 'held: admission at 11:03 -> not_yet_eligible | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 61, 'asked for: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 62, 'asked for: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 63, 'asked for: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 64, 'asked for: lists at 11:03 -> none | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 65, 'asked for: lists at 15:01 -> none | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 66, 'asked for: admission at 11:03 -> not_yet_eligible | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 67, 'not ready: 15:00 -> {"status": "ok_prereqs_pending", "version": 1, "appointment_id": "<id>", "engagement_state": "pending_prereqs"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 68, 'not ready: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 69, 'not ready: 16:00 with the version -> {"status": "ok_prereqs_pending", "version": 1, "appointment_id": "<id>", "engagement_state": "pending_prereqs", "superseded_appointment_id": "<id>"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 70, 'not ready: lists at 11:03 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 71, 'not ready: lists at 15:01 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 72, 'not ready: admission at 11:03 -> state_not_admissible | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 73, 'closed: 15:00 -> {"state": "abandoned_no_answer", "status": "engagement_terminal"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 74, 'closed: 16:00 without a version -> {"state": "abandoned_no_answer", "status": "engagement_terminal"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 75, 'closed: 16:00 with the version -> {"state": "abandoned_no_answer", "status": "engagement_terminal"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 76, 'closed: lists at 11:03 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 77, 'closed: lists at 15:01 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 78, 'closed: admission at 11:03 -> engagement_terminal | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 79, 'finished: 15:00 -> {"state": "completed", "status": "engagement_terminal"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 80, 'finished: 16:00 without a version -> {"state": "completed", "status": "engagement_terminal"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 81, 'finished: 16:00 with the version -> {"state": "completed", "status": "engagement_terminal"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 82, 'finished: lists at 11:03 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 83, 'finished: lists at 15:01 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 84, 'finished: admission at 11:03 -> engagement_terminal | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-team', 85, 'opted out: 15:00 -> {"state": "opted_out", "status": "engagement_terminal"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-team', 86, 'opted out: 16:00 without a version -> {"state": "opted_out", "status": "engagement_terminal"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-team', 87, 'opted out: 16:00 with the version -> {"state": "opted_out", "status": "engagement_terminal"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-team', 88, 'opted out: lists at 11:03 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-team', 89, 'opted out: lists at 15:01 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-team', 90, 'opted out: admission at 11:03 -> engagement_terminal | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-team', 91, 'on the list: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 92, 'on the list: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 93, 'on the list: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 94, 'on the list: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 95, 'on the list: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 96, 'on the list: admission at 11:03 -> suppressed | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 97, 'job paused: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 98, 'job paused: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 99, 'job paused: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 100, 'job paused: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 101, 'job paused: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 102, 'job paused: admission at 11:03 -> mapping_not_enabled | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 103, 'application ended: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 104, 'application ended: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 105, 'application ended: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 106, 'application ended: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 107, 'application ended: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 108, 'application ended: admission at 11:03 -> application_not_live | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-team', 109, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('booking-team', 110, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T03:35:00Z dial_started_at=2032-04-14T03:35:01Z ended_at=2032-04-14T03:36:00Z lease_expires_at=2032-04-14T03:50:00Z'),
  ('booking-team', 111, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T04:30:00Z dial_started_at=2032-04-14T04:30:01Z ended_at=2032-04-14T04:31:00Z lease_expires_at=2032-04-14T04:45:00Z'),
  ('booking-team', 112, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:00:00Z dial_started_at=2032-04-14T05:00:01Z answered_at=2032-04-14T05:00:08Z ended_at=2032-04-14T05:10:00Z lease_expires_at=2032-04-14T05:15:00Z session_id=<id>'),
  ('booking-team', 113, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:10:00Z dial_started_at=2032-04-14T05:10:01Z answered_at=2032-04-14T05:10:09Z ended_at=2032-04-14T05:11:00Z lease_expires_at=2032-04-14T05:25:00Z'),
  ('booking-team', 114, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:20:00Z dial_started_at=2032-04-14T05:20:01Z ended_at=2032-04-14T05:21:00Z lease_expires_at=2032-04-14T05:35:00Z'),
  ('booking-team', 115, 'attempt attempt_seq=1 kind=initial state=human epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:27:00Z dial_started_at=2032-04-14T05:27:01Z answered_at=2032-04-14T05:27:08Z lease_owner=m065j lease_expires_at=2032-04-14T05:42:00Z session_id=<id>'),
  ('booking-team', 116, 'attempt attempt_seq=1 kind=initial state=admitted epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:29:00Z dial_started_at=2032-04-14T05:29:01Z lease_owner=m065j lease_expires_at=2032-04-14T05:44:00Z'),
  ('booking-team', 117, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('booking-team', 118, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('booking-team', 119, 'event source=internal event_type=call.no_answer received_at=2032-04-14T03:36:00Z applied=true'),
  ('booking-team', 120, 'event source=internal event_type=call.no_answer received_at=2032-04-14T04:31:00Z applied=true'),
  ('booking-team', 121, 'event source=internal event_type=call.answered received_at=2032-04-14T05:00:08Z applied=true'),
  ('booking-team', 122, 'event source=internal event_type=classify.human received_at=2032-04-14T05:00:12Z applied=true'),
  ('booking-team', 123, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:00:30Z applied=true'),
  ('booking-team', 124, 'event source=reconciliation event_type=sip.participant_left received_at=2032-04-14T05:10:00Z applied=true'),
  ('booking-team', 125, 'event source=internal event_type=call.answered received_at=2032-04-14T05:10:09Z applied=true'),
  ('booking-team', 126, 'event source=internal event_type=sip.participant_left received_at=2032-04-14T05:11:00Z applied=true'),
  ('booking-team', 127, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:21:00Z applied=true'),
  ('booking-team', 128, 'event source=internal event_type=call.answered received_at=2032-04-14T05:27:08Z applied=true'),
  ('booking-team', 129, 'event source=internal event_type=classify.human received_at=2032-04-14T05:27:12Z applied=true'),
  ('booking-team', 130, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:27:30Z applied=true'),
  ('booking-team', 131, 'appointment starts_at=2032-04-14T08:30:00Z ends_at=2032-04-14T08:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 132, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=hr_manual version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 133, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=hr_manual version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 134, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=hr_manual version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 135, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=hr_manual version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 136, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=hr_manual version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 137, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=hr_manual version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 138, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=hr_manual version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 139, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=hr_manual version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 140, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=hr_manual version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 141, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=hr_manual version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 142, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=hr_manual version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 143, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 144, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 145, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 146, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 147, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 148, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 149, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 150, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 151, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 152, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 153, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 154, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=hr_manual version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-team', 155, 'session status=in_progress'),
  ('booking-team', 156, 'session status=in_progress'),
  ('booking-team', 157, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-05T06:30:00Z'),
  ('booking-team', 158, 'do-not-call reason=operator source=operator created_at=2032-04-13T05:30:00Z'),
  ('booking-team', 159, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-team', 160, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-team', 161, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-team', 162, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-team', 163, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-team', 164, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-team', 165, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 1, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-team', 166, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-team', 167, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('booking-team', 168, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('booking-team', 169, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-team', 170, 'screening cycle_number=1 state=scheduled state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('booking-team', 171, 'screening cycle_number=1 state=scheduled last_attempt_at=2032-04-14T05:20:00Z no_answer_attempts=1 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('booking-team', 172, 'screening cycle_number=1 state=awaiting_retry last_attempt_at=2032-04-14T04:30:00Z no_answer_attempts=2 no_answer_limit=3 reconnects_used=0 version=5 updated_at=2032-04-14T04:31:00Z'),
  ('booking-team', 173, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-15T03:30:00Z last_attempt_at=2032-04-14T05:10:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:11:00Z'),
  ('booking-team', 174, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T04:30:00Z'),
  ('booking-team', 175, 'screening cycle_number=1 state=scheduled last_attempt_at=2032-04-14T05:00:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=1 version=5 updated_at=2032-04-14T05:30:00Z'),
  ('booking-team', 176, 'screening cycle_number=1 state=dialing last_attempt_at=2032-04-14T05:29:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:29:00Z'),
  ('booking-team', 177, 'screening cycle_number=1 state=scheduled last_attempt_at=2032-04-14T05:27:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('booking-team', 178, 'screening cycle_number=1 state=scheduled state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T08:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-team', 179, 'screening cycle_number=1 state=scheduled state_reason=call_now next_eligible_at=2032-04-14T06:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-team', 180, 'screening cycle_number=1 state=pending_prereqs no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:42:00Z'),
  ('booking-team', 181, 'screening cycle_number=1 state=abandoned_no_answer no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:43:00Z'),
  ('booking-team', 182, 'screening cycle_number=1 state=completed no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:44:00Z'),
  ('booking-team', 183, 'screening cycle_number=1 state=opted_out no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-05T06:30:00Z updated_at=2032-03-25T03:45:00Z'),
  ('booking-team', 184, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-team', 185, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-team', 186, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-voice', 1, 'waiting: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 2, 'waiting: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 3, 'waiting: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 4, 'waiting: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 5, 'waiting: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 6, 'waiting: admission at 11:03 -> ok | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 7, 'called yesterday: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 8, 'called yesterday: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 9, 'called yesterday: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 10, 'called yesterday: lists at 11:03 -> none | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 11, 'called yesterday: lists at 15:01 -> none | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 12, 'called yesterday: admission at 11:03 -> ok | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 13, 'retry later: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 14, 'retry later: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 15, 'retry later: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 16, 'retry later: lists at 11:03 -> none | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 17, 'retry later: lists at 15:01 -> none | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 18, 'retry later: admission at 11:03 -> ok | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 19, 'two calls today: 15:00 -> {"status": "daily_attempt_exists", "ist_date": "2032-04-14", "dials_today": 2, "max_per_day": 2} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 20, 'two calls today: 16:00 without a version -> {"status": "daily_attempt_exists", "ist_date": "2032-04-14", "dials_today": 2, "max_per_day": 2} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 21, 'two calls today: 16:00 with the version -> {"status": "daily_attempt_exists", "ist_date": "2032-04-14", "dials_today": 2, "max_per_day": 2} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 22, 'two calls today: lists at 11:03 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 23, 'two calls today: lists at 15:01 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 24, 'two calls today: admission at 11:03 -> state_not_admissible | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 25, 'declined today: 15:00 -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-15T03:30:00Z"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 26, 'declined today: 16:00 without a version -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-15T03:30:00Z"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 27, 'declined today: 16:00 with the version -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-15T03:30:00Z"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 28, 'declined today: lists at 11:03 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 29, 'declined today: lists at 15:01 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 30, 'declined today: admission at 11:03 -> not_yet_eligible | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 31, 'booked: 15:00 -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 32, 'booked: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 33, 'booked: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 34, 'booked: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 35, 'booked: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 36, 'booked: admission at 11:03 -> ok | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 37, 'reconnecting: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-voice', 38, 'reconnecting: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-voice', 39, 'reconnecting: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-voice', 40, 'reconnecting: lists at 11:03 -> none | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-voice', 41, 'reconnecting: lists at 15:01 -> none | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-voice', 42, 'reconnecting: admission at 11:03 -> ok | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-voice', 43, 'on the phone: 15:00 -> {"status": "attempt_in_flight"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 44, 'on the phone: 16:00 without a version -> {"status": "attempt_in_flight"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 45, 'on the phone: 16:00 with the version -> {"status": "attempt_in_flight"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 46, 'on the phone: lists at 11:03 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 47, 'on the phone: lists at 15:01 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 48, 'on the phone: admission at 11:03 -> state_not_admissible | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 49, 'talking: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-voice', 50, 'talking: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-voice', 51, 'talking: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-voice', 52, 'talking: lists at 11:03 -> none | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-voice', 53, 'talking: lists at 15:01 -> none | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-voice', 54, 'talking: admission at 11:03 -> attempt_in_flight | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-voice', 55, 'held: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 56, 'held: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 57, 'held: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 58, 'held: lists at 11:03 -> none | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 59, 'held: lists at 15:01 -> none | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 60, 'held: admission at 11:03 -> not_yet_eligible | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 61, 'asked for: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 62, 'asked for: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 63, 'asked for: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 64, 'asked for: lists at 11:03 -> none | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 65, 'asked for: lists at 15:01 -> none | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 66, 'asked for: admission at 11:03 -> not_yet_eligible | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 67, 'not ready: 15:00 -> {"status": "ok_prereqs_pending", "version": 1, "appointment_id": "<id>", "engagement_state": "pending_prereqs"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 68, 'not ready: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 69, 'not ready: 16:00 with the version -> {"status": "ok_prereqs_pending", "version": 1, "appointment_id": "<id>", "engagement_state": "pending_prereqs", "superseded_appointment_id": "<id>"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 70, 'not ready: lists at 11:03 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 71, 'not ready: lists at 15:01 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 72, 'not ready: admission at 11:03 -> state_not_admissible | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 73, 'closed: 15:00 -> {"state": "abandoned_no_answer", "status": "engagement_terminal"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 74, 'closed: 16:00 without a version -> {"state": "abandoned_no_answer", "status": "engagement_terminal"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 75, 'closed: 16:00 with the version -> {"state": "abandoned_no_answer", "status": "engagement_terminal"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 76, 'closed: lists at 11:03 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 77, 'closed: lists at 15:01 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 78, 'closed: admission at 11:03 -> engagement_terminal | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 79, 'finished: 15:00 -> {"state": "completed", "status": "engagement_terminal"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 80, 'finished: 16:00 without a version -> {"state": "completed", "status": "engagement_terminal"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 81, 'finished: 16:00 with the version -> {"state": "completed", "status": "engagement_terminal"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 82, 'finished: lists at 11:03 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 83, 'finished: lists at 15:01 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 84, 'finished: admission at 11:03 -> engagement_terminal | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-voice', 85, 'opted out: 15:00 -> {"state": "opted_out", "status": "engagement_terminal"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-voice', 86, 'opted out: 16:00 without a version -> {"state": "opted_out", "status": "engagement_terminal"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-voice', 87, 'opted out: 16:00 with the version -> {"state": "opted_out", "status": "engagement_terminal"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-voice', 88, 'opted out: lists at 11:03 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-voice', 89, 'opted out: lists at 15:01 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-voice', 90, 'opted out: admission at 11:03 -> engagement_terminal | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-voice', 91, 'on the list: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 92, 'on the list: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 93, 'on the list: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 94, 'on the list: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 95, 'on the list: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 96, 'on the list: admission at 11:03 -> suppressed | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 97, 'job paused: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 98, 'job paused: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 99, 'job paused: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 100, 'job paused: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 101, 'job paused: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 102, 'job paused: admission at 11:03 -> mapping_not_enabled | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 103, 'application ended: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 104, 'application ended: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 105, 'application ended: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 106, 'application ended: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 107, 'application ended: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 108, 'application ended: admission at 11:03 -> application_not_live | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-voice', 109, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('booking-voice', 110, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T03:35:00Z dial_started_at=2032-04-14T03:35:01Z ended_at=2032-04-14T03:36:00Z lease_expires_at=2032-04-14T03:50:00Z'),
  ('booking-voice', 111, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T04:30:00Z dial_started_at=2032-04-14T04:30:01Z ended_at=2032-04-14T04:31:00Z lease_expires_at=2032-04-14T04:45:00Z'),
  ('booking-voice', 112, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:00:00Z dial_started_at=2032-04-14T05:00:01Z answered_at=2032-04-14T05:00:08Z ended_at=2032-04-14T05:10:00Z lease_expires_at=2032-04-14T05:15:00Z session_id=<id>'),
  ('booking-voice', 113, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:10:00Z dial_started_at=2032-04-14T05:10:01Z answered_at=2032-04-14T05:10:09Z ended_at=2032-04-14T05:11:00Z lease_expires_at=2032-04-14T05:25:00Z'),
  ('booking-voice', 114, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:20:00Z dial_started_at=2032-04-14T05:20:01Z ended_at=2032-04-14T05:21:00Z lease_expires_at=2032-04-14T05:35:00Z'),
  ('booking-voice', 115, 'attempt attempt_seq=1 kind=initial state=human epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:27:00Z dial_started_at=2032-04-14T05:27:01Z answered_at=2032-04-14T05:27:08Z lease_owner=m065j lease_expires_at=2032-04-14T05:42:00Z session_id=<id>'),
  ('booking-voice', 116, 'attempt attempt_seq=1 kind=initial state=admitted epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:29:00Z dial_started_at=2032-04-14T05:29:01Z lease_owner=m065j lease_expires_at=2032-04-14T05:44:00Z'),
  ('booking-voice', 117, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('booking-voice', 118, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('booking-voice', 119, 'event source=internal event_type=call.no_answer received_at=2032-04-14T03:36:00Z applied=true'),
  ('booking-voice', 120, 'event source=internal event_type=call.no_answer received_at=2032-04-14T04:31:00Z applied=true'),
  ('booking-voice', 121, 'event source=internal event_type=call.answered received_at=2032-04-14T05:00:08Z applied=true'),
  ('booking-voice', 122, 'event source=internal event_type=classify.human received_at=2032-04-14T05:00:12Z applied=true'),
  ('booking-voice', 123, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:00:30Z applied=true'),
  ('booking-voice', 124, 'event source=reconciliation event_type=sip.participant_left received_at=2032-04-14T05:10:00Z applied=true'),
  ('booking-voice', 125, 'event source=internal event_type=call.answered received_at=2032-04-14T05:10:09Z applied=true'),
  ('booking-voice', 126, 'event source=internal event_type=sip.participant_left received_at=2032-04-14T05:11:00Z applied=true'),
  ('booking-voice', 127, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:21:00Z applied=true'),
  ('booking-voice', 128, 'event source=internal event_type=call.answered received_at=2032-04-14T05:27:08Z applied=true'),
  ('booking-voice', 129, 'event source=internal event_type=classify.human received_at=2032-04-14T05:27:12Z applied=true'),
  ('booking-voice', 130, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:27:30Z applied=true'),
  ('booking-voice', 131, 'appointment starts_at=2032-04-14T08:30:00Z ends_at=2032-04-14T08:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 132, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 133, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 134, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 135, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 136, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 137, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 138, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 139, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 140, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 141, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 142, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 143, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 144, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 145, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 146, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 147, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 148, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 149, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 150, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 151, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 152, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 153, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 154, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-voice', 155, 'session status=in_progress'),
  ('booking-voice', 156, 'session status=in_progress'),
  ('booking-voice', 157, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-05T06:30:00Z'),
  ('booking-voice', 158, 'do-not-call reason=operator source=operator created_at=2032-04-13T05:30:00Z'),
  ('booking-voice', 159, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-voice', 160, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-voice', 161, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-voice', 162, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-voice', 163, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-voice', 164, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-voice', 165, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 1, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-voice', 166, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-voice', 167, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('booking-voice', 168, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('booking-voice', 169, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-voice', 170, 'screening cycle_number=1 state=scheduled state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('booking-voice', 171, 'screening cycle_number=1 state=scheduled last_attempt_at=2032-04-14T05:20:00Z no_answer_attempts=1 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('booking-voice', 172, 'screening cycle_number=1 state=awaiting_retry last_attempt_at=2032-04-14T04:30:00Z no_answer_attempts=2 no_answer_limit=3 reconnects_used=0 version=5 updated_at=2032-04-14T04:31:00Z'),
  ('booking-voice', 173, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-15T03:30:00Z last_attempt_at=2032-04-14T05:10:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:11:00Z'),
  ('booking-voice', 174, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T04:30:00Z'),
  ('booking-voice', 175, 'screening cycle_number=1 state=scheduled last_attempt_at=2032-04-14T05:00:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=1 version=5 updated_at=2032-04-14T05:30:00Z'),
  ('booking-voice', 176, 'screening cycle_number=1 state=dialing last_attempt_at=2032-04-14T05:29:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:29:00Z'),
  ('booking-voice', 177, 'screening cycle_number=1 state=scheduled last_attempt_at=2032-04-14T05:27:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('booking-voice', 178, 'screening cycle_number=1 state=scheduled state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T08:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-voice', 179, 'screening cycle_number=1 state=scheduled state_reason=call_now next_eligible_at=2032-04-14T06:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-voice', 180, 'screening cycle_number=1 state=pending_prereqs no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:42:00Z'),
  ('booking-voice', 181, 'screening cycle_number=1 state=abandoned_no_answer no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:43:00Z'),
  ('booking-voice', 182, 'screening cycle_number=1 state=completed no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:44:00Z'),
  ('booking-voice', 183, 'screening cycle_number=1 state=opted_out no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-05T06:30:00Z updated_at=2032-03-25T03:45:00Z'),
  ('booking-voice', 184, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-voice', 185, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-voice', 186, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-whatsapp', 1, 'waiting: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 2, 'waiting: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 3, 'waiting: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 4, 'waiting: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 5, 'waiting: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 6, 'waiting: admission at 11:03 -> ok | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 7, 'called yesterday: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 8, 'called yesterday: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 9, 'called yesterday: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 10, 'called yesterday: lists at 11:03 -> none | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 11, 'called yesterday: lists at 15:01 -> none | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 12, 'called yesterday: admission at 11:03 -> ok | scheduled/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 13, 'retry later: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 14, 'retry later: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 15, 'retry later: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 16, 'retry later: lists at 11:03 -> none | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 17, 'retry later: lists at 15:01 -> none | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 18, 'retry later: admission at 11:03 -> ok | scheduled/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 19, 'two calls today: 15:00 -> {"status": "daily_attempt_exists", "ist_date": "2032-04-14", "dials_today": 2, "max_per_day": 2} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 20, 'two calls today: 16:00 without a version -> {"status": "daily_attempt_exists", "ist_date": "2032-04-14", "dials_today": 2, "max_per_day": 2} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 21, 'two calls today: 16:00 with the version -> {"status": "daily_attempt_exists", "ist_date": "2032-04-14", "dials_today": 2, "max_per_day": 2} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 22, 'two calls today: lists at 11:03 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 23, 'two calls today: lists at 15:01 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 24, 'two calls today: admission at 11:03 -> state_not_admissible | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 25, 'declined today: 15:00 -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-15T03:30:00Z"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 26, 'declined today: 16:00 without a version -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-15T03:30:00Z"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 27, 'declined today: 16:00 with the version -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-15T03:30:00Z"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 28, 'declined today: lists at 11:03 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 29, 'declined today: lists at 15:01 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 30, 'declined today: admission at 11:03 -> not_yet_eligible | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 31, 'booked: 15:00 -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 32, 'booked: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 33, 'booked: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 34, 'booked: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 35, 'booked: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 36, 'booked: admission at 11:03 -> ok | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 37, 'reconnecting: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-whatsapp', 38, 'reconnecting: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-whatsapp', 39, 'reconnecting: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-whatsapp', 40, 'reconnecting: lists at 11:03 -> none | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-whatsapp', 41, 'reconnecting: lists at 15:01 -> none | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-whatsapp', 42, 'reconnecting: admission at 11:03 -> ok | scheduled/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('booking-whatsapp', 43, 'on the phone: 15:00 -> {"status": "attempt_in_flight"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 44, 'on the phone: 16:00 without a version -> {"status": "attempt_in_flight"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 45, 'on the phone: 16:00 with the version -> {"status": "attempt_in_flight"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 46, 'on the phone: lists at 11:03 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 47, 'on the phone: lists at 15:01 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 48, 'on the phone: admission at 11:03 -> state_not_admissible | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 49, 'talking: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-whatsapp', 50, 'talking: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-whatsapp', 51, 'talking: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-whatsapp', 52, 'talking: lists at 11:03 -> none | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-whatsapp', 53, 'talking: lists at 15:01 -> none | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-whatsapp', 54, 'talking: admission at 11:03 -> attempt_in_flight | scheduled/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('booking-whatsapp', 55, 'held: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 56, 'held: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 57, 'held: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 58, 'held: lists at 11:03 -> none | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 59, 'held: lists at 15:01 -> none | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 60, 'held: admission at 11:03 -> not_yet_eligible | scheduled/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 61, 'asked for: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 62, 'asked for: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 63, 'asked for: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 64, 'asked for: lists at 11:03 -> none | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 65, 'asked for: lists at 15:01 -> none | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 66, 'asked for: admission at 11:03 -> not_yet_eligible | scheduled/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 67, 'not ready: 15:00 -> {"status": "ok_prereqs_pending", "version": 1, "appointment_id": "<id>", "engagement_state": "pending_prereqs"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 68, 'not ready: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 69, 'not ready: 16:00 with the version -> {"status": "ok_prereqs_pending", "version": 1, "appointment_id": "<id>", "engagement_state": "pending_prereqs", "superseded_appointment_id": "<id>"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 70, 'not ready: lists at 11:03 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 71, 'not ready: lists at 15:01 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 72, 'not ready: admission at 11:03 -> state_not_admissible | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 73, 'closed: 15:00 -> {"state": "abandoned_no_answer", "status": "engagement_terminal"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 74, 'closed: 16:00 without a version -> {"state": "abandoned_no_answer", "status": "engagement_terminal"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 75, 'closed: 16:00 with the version -> {"state": "abandoned_no_answer", "status": "engagement_terminal"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 76, 'closed: lists at 11:03 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 77, 'closed: lists at 15:01 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 78, 'closed: admission at 11:03 -> engagement_terminal | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 79, 'finished: 15:00 -> {"state": "completed", "status": "engagement_terminal"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 80, 'finished: 16:00 without a version -> {"state": "completed", "status": "engagement_terminal"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 81, 'finished: 16:00 with the version -> {"state": "completed", "status": "engagement_terminal"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 82, 'finished: lists at 11:03 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 83, 'finished: lists at 15:01 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 84, 'finished: admission at 11:03 -> engagement_terminal | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('booking-whatsapp', 85, 'opted out: 15:00 -> {"state": "opted_out", "status": "engagement_terminal"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-whatsapp', 86, 'opted out: 16:00 without a version -> {"state": "opted_out", "status": "engagement_terminal"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-whatsapp', 87, 'opted out: 16:00 with the version -> {"state": "opted_out", "status": "engagement_terminal"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-whatsapp', 88, 'opted out: lists at 11:03 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-whatsapp', 89, 'opted out: lists at 15:01 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-whatsapp', 90, 'opted out: admission at 11:03 -> engagement_terminal | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('booking-whatsapp', 91, 'on the list: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 92, 'on the list: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 93, 'on the list: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 94, 'on the list: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 95, 'on the list: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 96, 'on the list: admission at 11:03 -> suppressed | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 97, 'job paused: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 98, 'job paused: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 99, 'job paused: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 100, 'job paused: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 101, 'job paused: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 102, 'job paused: admission at 11:03 -> mapping_not_enabled | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 103, 'application ended: 15:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 104, 'application ended: 16:00 without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 105, 'application ended: 16:00 with the version -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled", "superseded_appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 106, 'application ended: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 107, 'application ended: lists at 15:01 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 108, 'application ended: admission at 11:03 -> application_not_live | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-whatsapp', 109, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('booking-whatsapp', 110, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T03:35:00Z dial_started_at=2032-04-14T03:35:01Z ended_at=2032-04-14T03:36:00Z lease_expires_at=2032-04-14T03:50:00Z'),
  ('booking-whatsapp', 111, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T04:30:00Z dial_started_at=2032-04-14T04:30:01Z ended_at=2032-04-14T04:31:00Z lease_expires_at=2032-04-14T04:45:00Z'),
  ('booking-whatsapp', 112, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:00:00Z dial_started_at=2032-04-14T05:00:01Z answered_at=2032-04-14T05:00:08Z ended_at=2032-04-14T05:10:00Z lease_expires_at=2032-04-14T05:15:00Z session_id=<id>'),
  ('booking-whatsapp', 113, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:10:00Z dial_started_at=2032-04-14T05:10:01Z answered_at=2032-04-14T05:10:09Z ended_at=2032-04-14T05:11:00Z lease_expires_at=2032-04-14T05:25:00Z'),
  ('booking-whatsapp', 114, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:20:00Z dial_started_at=2032-04-14T05:20:01Z ended_at=2032-04-14T05:21:00Z lease_expires_at=2032-04-14T05:35:00Z'),
  ('booking-whatsapp', 115, 'attempt attempt_seq=1 kind=initial state=human epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:27:00Z dial_started_at=2032-04-14T05:27:01Z answered_at=2032-04-14T05:27:08Z lease_owner=m065j lease_expires_at=2032-04-14T05:42:00Z session_id=<id>'),
  ('booking-whatsapp', 116, 'attempt attempt_seq=1 kind=initial state=admitted epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:29:00Z dial_started_at=2032-04-14T05:29:01Z lease_owner=m065j lease_expires_at=2032-04-14T05:44:00Z'),
  ('booking-whatsapp', 117, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('booking-whatsapp', 118, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('booking-whatsapp', 119, 'event source=internal event_type=call.no_answer received_at=2032-04-14T03:36:00Z applied=true'),
  ('booking-whatsapp', 120, 'event source=internal event_type=call.no_answer received_at=2032-04-14T04:31:00Z applied=true'),
  ('booking-whatsapp', 121, 'event source=internal event_type=call.answered received_at=2032-04-14T05:00:08Z applied=true'),
  ('booking-whatsapp', 122, 'event source=internal event_type=classify.human received_at=2032-04-14T05:00:12Z applied=true'),
  ('booking-whatsapp', 123, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:00:30Z applied=true'),
  ('booking-whatsapp', 124, 'event source=reconciliation event_type=sip.participant_left received_at=2032-04-14T05:10:00Z applied=true'),
  ('booking-whatsapp', 125, 'event source=internal event_type=call.answered received_at=2032-04-14T05:10:09Z applied=true'),
  ('booking-whatsapp', 126, 'event source=internal event_type=sip.participant_left received_at=2032-04-14T05:11:00Z applied=true'),
  ('booking-whatsapp', 127, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:21:00Z applied=true'),
  ('booking-whatsapp', 128, 'event source=internal event_type=call.answered received_at=2032-04-14T05:27:08Z applied=true'),
  ('booking-whatsapp', 129, 'event source=internal event_type=classify.human received_at=2032-04-14T05:27:12Z applied=true'),
  ('booking-whatsapp', 130, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:27:30Z applied=true'),
  ('booking-whatsapp', 131, 'appointment starts_at=2032-04-14T08:30:00Z ends_at=2032-04-14T08:45:00Z status=superseded source=candidate_voice version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 132, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_whatsapp version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 133, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_whatsapp version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 134, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_whatsapp version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 135, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_whatsapp version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 136, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_whatsapp version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 137, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_whatsapp version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 138, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_whatsapp version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 139, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_whatsapp version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 140, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_whatsapp version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 141, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_whatsapp version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 142, 'appointment starts_at=2032-04-14T09:30:00Z ends_at=2032-04-14T09:45:00Z status=superseded source=candidate_whatsapp version=2 cancel_reason=superseded updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 143, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 144, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 145, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 146, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 147, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 148, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 149, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 150, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 151, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 152, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 153, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 154, 'appointment starts_at=2032-04-14T10:30:00Z ends_at=2032-04-14T10:45:00Z status=scheduled source=candidate_whatsapp version=1 updated_at=2032-04-14T05:32:00Z'),
  ('booking-whatsapp', 155, 'session status=in_progress'),
  ('booking-whatsapp', 156, 'session status=in_progress'),
  ('booking-whatsapp', 157, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-05T06:30:00Z'),
  ('booking-whatsapp', 158, 'do-not-call reason=operator source=operator created_at=2032-04-13T05:30:00Z'),
  ('booking-whatsapp', 159, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-whatsapp', 160, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-whatsapp', 161, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-whatsapp', 162, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-whatsapp', 163, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-whatsapp', 164, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-whatsapp', 165, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 1, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-whatsapp', 166, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('booking-whatsapp', 167, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('booking-whatsapp', 168, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('booking-whatsapp', 169, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-whatsapp', 170, 'screening cycle_number=1 state=scheduled state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('booking-whatsapp', 171, 'screening cycle_number=1 state=scheduled last_attempt_at=2032-04-14T05:20:00Z no_answer_attempts=1 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('booking-whatsapp', 172, 'screening cycle_number=1 state=awaiting_retry last_attempt_at=2032-04-14T04:30:00Z no_answer_attempts=2 no_answer_limit=3 reconnects_used=0 version=5 updated_at=2032-04-14T04:31:00Z'),
  ('booking-whatsapp', 173, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-15T03:30:00Z last_attempt_at=2032-04-14T05:10:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:11:00Z'),
  ('booking-whatsapp', 174, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T04:30:00Z'),
  ('booking-whatsapp', 175, 'screening cycle_number=1 state=scheduled last_attempt_at=2032-04-14T05:00:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=1 version=5 updated_at=2032-04-14T05:30:00Z'),
  ('booking-whatsapp', 176, 'screening cycle_number=1 state=dialing last_attempt_at=2032-04-14T05:29:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:29:00Z'),
  ('booking-whatsapp', 177, 'screening cycle_number=1 state=scheduled last_attempt_at=2032-04-14T05:27:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:30:00Z'),
  ('booking-whatsapp', 178, 'screening cycle_number=1 state=scheduled state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T08:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-whatsapp', 179, 'screening cycle_number=1 state=scheduled state_reason=call_now next_eligible_at=2032-04-14T06:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-whatsapp', 180, 'screening cycle_number=1 state=pending_prereqs no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:42:00Z'),
  ('booking-whatsapp', 181, 'screening cycle_number=1 state=abandoned_no_answer no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:43:00Z'),
  ('booking-whatsapp', 182, 'screening cycle_number=1 state=completed no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:44:00Z'),
  ('booking-whatsapp', 183, 'screening cycle_number=1 state=opted_out no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-05T06:30:00Z updated_at=2032-03-25T03:45:00Z'),
  ('booking-whatsapp', 184, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-whatsapp', 185, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-whatsapp', 186, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('another-round', 1, 'waiting: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 2, 'waiting: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 3, 'waiting: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 4, 'waiting: the newest round -> due | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 5, 'waiting: lists at 11:03 -> due | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 6, 'waiting: lists at 15:01 -> due | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 7, 'waiting: admission at 11:03 -> ok | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 8, 'called yesterday: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 9, 'called yesterday: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 10, 'called yesterday: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 11, 'called yesterday: the newest round -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 12, 'called yesterday: lists at 11:03 -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 13, 'called yesterday: lists at 15:01 -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 14, 'called yesterday: admission at 11:03 -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 15, 'retry later: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | awaiting_retry/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 16, 'retry later: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | awaiting_retry/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 17, 'retry later: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | awaiting_retry/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 18, 'retry later: the newest round -> none | awaiting_retry/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 19, 'retry later: lists at 11:03 -> none | awaiting_retry/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 20, 'retry later: lists at 15:01 -> none | awaiting_retry/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 21, 'retry later: admission at 11:03 -> state_not_admissible | awaiting_retry/- next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 22, 'two calls today: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 23, 'two calls today: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 24, 'two calls today: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 25, 'two calls today: the newest round -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 26, 'two calls today: lists at 11:03 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 27, 'two calls today: lists at 15:01 -> none | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 28, 'two calls today: admission at 11:03 -> state_not_admissible | awaiting_retry/- next - last 14 04:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 29, 'declined today: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 30, 'declined today: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 31, 'declined today: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 32, 'declined today: the newest round -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 33, 'declined today: lists at 11:03 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 34, 'declined today: lists at 15:01 -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 35, 'declined today: admission at 11:03 -> not_yet_eligible | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:10:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 36, 'booked: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 37, 'booked: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 38, 'booked: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 39, 'booked: the newest round -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 40, 'booked: lists at 11:03 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 41, 'booked: lists at 15:01 -> due | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 42, 'booked: admission at 11:03 -> ok | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 43, 'reconnecting: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('another-round', 44, 'reconnecting: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('another-round', 45, 'reconnecting: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('another-round', 46, 'reconnecting: the newest round -> due | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('another-round', 47, 'reconnecting: lists at 11:03 -> due | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('another-round', 48, 'reconnecting: lists at 15:01 -> due | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('another-round', 49, 'reconnecting: admission at 11:03 -> ok | reconnecting/- next - last 14 05:00:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('another-round', 50, 'on the phone: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 51, 'on the phone: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 52, 'on the phone: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 53, 'on the phone: the newest round -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 54, 'on the phone: lists at 11:03 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 55, 'on the phone: lists at 15:01 -> none | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 56, 'on the phone: admission at 11:03 -> state_not_admissible | dialing/- next - last 14 05:29:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 57, 'talking: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('another-round', 58, 'talking: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('another-round', 59, 'talking: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('another-round', 60, 'talking: the newest round -> none | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('another-round', 61, 'talking: lists at 11:03 -> none | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('another-round', 62, 'talking: lists at 15:01 -> none | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('another-round', 63, 'talking: admission at 11:03 -> state_not_admissible | in_call/- next - last 14 05:27:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('another-round', 64, 'held: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 65, 'held: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 66, 'held: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 67, 'held: the newest round -> none | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 68, 'held: lists at 11:03 -> none | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 69, 'held: lists at 15:01 -> due | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 70, 'held: admission at 11:03 -> not_yet_eligible | eligible/abandoned_pre_disclosure next 14 08:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 71, 'asked for: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 72, 'asked for: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 73, 'asked for: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 74, 'asked for: the newest round -> none | eligible/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 75, 'asked for: lists at 11:03 -> none | eligible/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 76, 'asked for: lists at 15:01 -> due | eligible/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 77, 'asked for: admission at 11:03 -> not_yet_eligible | eligible/call_now next 14 06:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 78, 'not ready: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 79, 'not ready: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 80, 'not ready: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 81, 'not ready: the newest round -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 82, 'not ready: lists at 11:03 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 83, 'not ready: lists at 15:01 -> none | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 84, 'not ready: admission at 11:03 -> state_not_admissible | pending_prereqs/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 85, 'closed: another round -> {"status": "ok", "cycle_number": 2, "engagement_id": "<id>", "prerequisite_status": "eligible", "predecessor_engagement_id": "<id>"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 86, 'closed: the same request again -> {"status": "already_requested", "request_id": "h1-closed-r1", "cycle_number": 2, "engagement_id": "<id>"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 87, 'closed: a second request -> {"status": "active_cycle", "cycle_number": 2, "engagement_id": "<id>"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 88, 'closed: the newest round -> due | eligible/- next 14 05:30:00 last - no_answer 0/1 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 89, 'closed: lists at 11:03 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 90, 'closed: lists at 15:01 -> none | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 91, 'closed: admission at 11:03 -> engagement_terminal | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 92, 'finished: another round -> {"status": "ok", "cycle_number": 2, "engagement_id": "<id>", "prerequisite_status": "eligible", "predecessor_engagement_id": "<id>"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 93, 'finished: the same request again -> {"status": "already_requested", "request_id": "h1-finished-r1", "cycle_number": 2, "engagement_id": "<id>"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 94, 'finished: a second request -> {"status": "active_cycle", "cycle_number": 2, "engagement_id": "<id>"} | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 95, 'finished: the newest round -> due | eligible/- next 14 05:30:00 last - no_answer 0/1 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 96, 'finished: lists at 11:03 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 97, 'finished: lists at 15:01 -> none | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 98, 'finished: admission at 11:03 -> engagement_terminal | completed/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 12 06:30:00'),
  ('another-round', 99, 'opted out: another round -> {"status": "opted_out"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('another-round', 100, 'opted out: the same request again -> {"status": "opted_out"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('another-round', 101, 'opted out: a second request -> {"status": "opted_out"} | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('another-round', 102, 'opted out: the newest round -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('another-round', 103, 'opted out: lists at 11:03 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('another-round', 104, 'opted out: lists at 15:01 -> none | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('another-round', 105, 'opted out: admission at 11:03 -> engagement_terminal | opted_out/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 05 06:30:00'),
  ('another-round', 106, 'on the list: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 107, 'on the list: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 108, 'on the list: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 109, 'on the list: the newest round -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 110, 'on the list: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 111, 'on the list: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 112, 'on the list: admission at 11:03 -> suppressed | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 113, 'job paused: another round -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 114, 'job paused: the same request again -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 115, 'job paused: a second request -> {"status": "active_cycle", "cycle_number": 1, "engagement_id": "<id>"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 116, 'job paused: the newest round -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 117, 'job paused: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 118, 'job paused: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 119, 'job paused: admission at 11:03 -> mapping_not_enabled | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 120, 'application ended: another round -> {"status": "application_not_live"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 121, 'application ended: the same request again -> {"status": "application_not_live"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 122, 'application ended: a second request -> {"status": "application_not_live"} | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 123, 'application ended: the newest round -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 124, 'application ended: lists at 11:03 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 125, 'application ended: lists at 15:01 -> none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 126, 'application ended: admission at 11:03 -> application_not_live | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('another-round', 127, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('another-round', 128, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T03:35:00Z dial_started_at=2032-04-14T03:35:01Z ended_at=2032-04-14T03:36:00Z lease_expires_at=2032-04-14T03:50:00Z'),
  ('another-round', 129, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T04:30:00Z dial_started_at=2032-04-14T04:30:01Z ended_at=2032-04-14T04:31:00Z lease_expires_at=2032-04-14T04:45:00Z'),
  ('another-round', 130, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:00:00Z dial_started_at=2032-04-14T05:00:01Z answered_at=2032-04-14T05:00:08Z ended_at=2032-04-14T05:10:00Z lease_expires_at=2032-04-14T05:15:00Z session_id=<id>'),
  ('another-round', 131, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:10:00Z dial_started_at=2032-04-14T05:10:01Z answered_at=2032-04-14T05:10:09Z ended_at=2032-04-14T05:11:00Z lease_expires_at=2032-04-14T05:25:00Z'),
  ('another-round', 132, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:20:00Z dial_started_at=2032-04-14T05:20:01Z ended_at=2032-04-14T05:21:00Z lease_expires_at=2032-04-14T05:35:00Z'),
  ('another-round', 133, 'attempt attempt_seq=1 kind=initial state=human epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:27:00Z dial_started_at=2032-04-14T05:27:01Z answered_at=2032-04-14T05:27:08Z lease_owner=m065j lease_expires_at=2032-04-14T05:42:00Z session_id=<id>'),
  ('another-round', 134, 'attempt attempt_seq=1 kind=initial state=admitted epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:29:00Z dial_started_at=2032-04-14T05:29:01Z lease_owner=m065j lease_expires_at=2032-04-14T05:44:00Z'),
  ('another-round', 135, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('another-round', 136, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('another-round', 137, 'event source=internal event_type=call.no_answer received_at=2032-04-14T03:36:00Z applied=true'),
  ('another-round', 138, 'event source=internal event_type=call.no_answer received_at=2032-04-14T04:31:00Z applied=true'),
  ('another-round', 139, 'event source=internal event_type=call.answered received_at=2032-04-14T05:00:08Z applied=true'),
  ('another-round', 140, 'event source=internal event_type=classify.human received_at=2032-04-14T05:00:12Z applied=true'),
  ('another-round', 141, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:00:30Z applied=true'),
  ('another-round', 142, 'event source=reconciliation event_type=sip.participant_left received_at=2032-04-14T05:10:00Z applied=true'),
  ('another-round', 143, 'event source=internal event_type=call.answered received_at=2032-04-14T05:10:09Z applied=true'),
  ('another-round', 144, 'event source=internal event_type=sip.participant_left received_at=2032-04-14T05:11:00Z applied=true'),
  ('another-round', 145, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:21:00Z applied=true'),
  ('another-round', 146, 'event source=internal event_type=call.answered received_at=2032-04-14T05:27:08Z applied=true'),
  ('another-round', 147, 'event source=internal event_type=classify.human received_at=2032-04-14T05:27:12Z applied=true'),
  ('another-round', 148, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:27:30Z applied=true'),
  ('another-round', 149, 'appointment starts_at=2032-04-14T08:30:00Z ends_at=2032-04-14T08:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T04:30:00Z'),
  ('another-round', 150, 'session status=in_progress'),
  ('another-round', 151, 'session status=in_progress'),
  ('another-round', 152, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-05T06:30:00Z'),
  ('another-round', 153, 'do-not-call reason=operator source=operator created_at=2032-04-13T05:30:00Z'),
  ('another-round', 154, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('another-round', 155, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('another-round', 156, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('another-round', 157, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('another-round', 158, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('another-round', 159, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('another-round', 160, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 1, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('another-round', 161, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('another-round', 162, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('another-round', 163, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('another-round', 164, 'audit phone_rescreen_requested success {"reason": "candidate_requested", "source": "hr_manual", "cycle_number": 2, "application_link_id": "<id>", "predecessor_engagement_id": "<id>"}'),
  ('another-round', 165, 'audit phone_rescreen_requested success {"reason": "candidate_requested", "source": "hr_manual", "cycle_number": 2, "application_link_id": "<id>", "predecessor_engagement_id": "<id>"}'),
  ('another-round', 166, 'another-round request source=hr_manual reason=candidate_requested request_id=h1-closed-r1 created_at=2032-04-14T05:30:00Z'),
  ('another-round', 167, 'another-round request source=hr_manual reason=candidate_requested request_id=h1-finished-r1 created_at=2032-04-14T05:30:00Z'),
  ('another-round', 168, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:31:00Z'),
  ('another-round', 169, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('another-round', 170, 'screening cycle_number=1 state=awaiting_retry last_attempt_at=2032-04-14T05:20:00Z no_answer_attempts=1 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:21:00Z'),
  ('another-round', 171, 'screening cycle_number=1 state=awaiting_retry last_attempt_at=2032-04-14T04:30:00Z no_answer_attempts=2 no_answer_limit=3 reconnects_used=0 version=5 updated_at=2032-04-14T04:31:00Z'),
  ('another-round', 172, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-15T03:30:00Z last_attempt_at=2032-04-14T05:10:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:11:00Z'),
  ('another-round', 173, 'screening cycle_number=1 state=scheduled no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T04:30:00Z'),
  ('another-round', 174, 'screening cycle_number=1 state=reconnecting last_attempt_at=2032-04-14T05:00:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=1 version=4 updated_at=2032-04-14T05:10:00Z'),
  ('another-round', 175, 'screening cycle_number=1 state=dialing last_attempt_at=2032-04-14T05:29:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=2 updated_at=2032-04-14T05:29:00Z'),
  ('another-round', 176, 'screening cycle_number=1 state=in_call last_attempt_at=2032-04-14T05:27:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:27:30Z'),
  ('another-round', 177, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T08:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:40:00Z'),
  ('another-round', 178, 'screening cycle_number=1 state=eligible state_reason=call_now next_eligible_at=2032-04-14T06:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:41:00Z'),
  ('another-round', 179, 'screening cycle_number=1 state=pending_prereqs no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:42:00Z'),
  ('another-round', 180, 'screening cycle_number=1 state=abandoned_no_answer no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:43:00Z'),
  ('another-round', 181, 'screening cycle_number=1 state=completed no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-12T06:30:00Z updated_at=2032-03-25T03:44:00Z'),
  ('another-round', 182, 'screening cycle_number=1 state=opted_out no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 terminal_at=2032-04-05T06:30:00Z updated_at=2032-03-25T03:45:00Z'),
  ('another-round', 183, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:46:00Z'),
  ('another-round', 184, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:47:00Z'),
  ('another-round', 185, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:48:00Z'),
  ('another-round', 186, 'screening cycle_number=2 state=eligible next_eligible_at=2032-04-14T05:30:00Z no_answer_attempts=0 no_answer_limit=1 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('another-round', 187, 'screening cycle_number=2 state=eligible next_eligible_at=2032-04-14T05:30:00Z no_answer_attempts=0 no_answer_limit=1 reconnects_used=0 version=2 updated_at=2032-04-14T05:30:00Z'),
  ('booking-refusals', 1, 'hr_manual in the past -> {"status": "slot_in_past"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 2, 'hr_manual at 22:00 -> {"status": "window_closed"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 3, 'hr_manual too early -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-14T07:30:00Z"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 4, 'candidate_voice in the past -> {"status": "slot_in_past"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 5, 'candidate_voice at 22:00 -> {"status": "window_closed"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 6, 'candidate_voice too early -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-14T07:30:00Z"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 7, 'candidate_whatsapp in the past -> {"status": "slot_in_past"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 8, 'candidate_whatsapp at 22:00 -> {"status": "window_closed"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 9, 'candidate_whatsapp too early -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-14T07:30:00Z"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 10, 'system_deferral in the past -> {"status": "slot_in_past"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 11, 'system_deferral at 22:00 -> {"status": "window_closed"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 12, 'system_deferral too early -> {"status": "slot_not_yet_eligible", "next_eligible_at": "2032-04-14T07:30:00Z"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 13, 'nobody in the past -> {"status": "invalid_source"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 14, 'nobody at 22:00 -> {"status": "invalid_source"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 15, 'nobody too early -> {"status": "invalid_source"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 16, 'nobody there -> {"status": "not_found"} | eligible/- next 14 07:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booking-refusals', 17, 'screening cycle_number=1 state=eligible next_eligible_at=2032-04-14T07:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:31:00Z'),
  ('voice-confirmation', 1, 'before consent: today -> {"status": "slot_not_yet_eligible", "ist_date": "2032-04-14"} | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 2, 'before consent: tomorrow at 22:00 -> {"status": "window_closed"} | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 3, 'before consent: tomorrow -> {"status": "ok", "version": 1, "appointment_id": "<id>"} | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 4, 'before consent: tomorrow again -> {"status": "already_confirmed", "version": 1, "appointment_id": "<id>"} | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 5, 'before consent: lists then -> due | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 6, 'before consent: admission then -> ok | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 7, 'after consent: today -> {"status": "slot_not_yet_eligible", "ist_date": "2032-04-14"} | in_call/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('voice-confirmation', 8, 'after consent: tomorrow at 22:00 -> {"status": "window_closed"} | in_call/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('voice-confirmation', 9, 'after consent: tomorrow -> {"status": "ok", "version": 1, "appointment_id": "<id>"} | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('voice-confirmation', 10, 'after consent: tomorrow again -> {"status": "already_confirmed", "version": 1, "appointment_id": "<id>"} | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('voice-confirmation', 11, 'after consent: lists then -> due | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('voice-confirmation', 12, 'after consent: admission then -> ok | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('voice-confirmation', 13, 'booked before: today -> {"status": "slot_not_yet_eligible", "ist_date": "2032-04-14"} | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 14, 'booked before: tomorrow at 22:00 -> {"status": "window_closed"} | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 15, 'booked before: tomorrow -> {"status": "ok", "version": 1, "appointment_id": "<id>"} | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 16, 'booked before: tomorrow again -> {"status": "already_confirmed", "version": 1, "appointment_id": "<id>"} | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 17, 'booked before: lists then -> due | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 18, 'booked before: admission then -> ok | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 19, 'on the list: today -> {"status": "slot_not_yet_eligible", "ist_date": "2032-04-14"} | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 20, 'on the list: tomorrow at 22:00 -> {"status": "window_closed"} | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 21, 'on the list: tomorrow -> {"status": "ok", "version": 1, "appointment_id": "<id>"} | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 22, 'on the list: tomorrow again -> {"status": "already_confirmed", "version": 1, "appointment_id": "<id>"} | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 23, 'on the list: lists then -> none | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 24, 'on the list: admission then -> suppressed | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 25, 'unknown call -> {"status": "unknown_attempt"} | scheduled/candidate_callback_confirmed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('voice-confirmation', 26, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:32:00Z lease_owner=m065j lease_expires_at=2032-04-14T05:45:00Z session_id=<id>'),
  ('voice-confirmation', 27, 'attempt attempt_seq=1 kind=scheduled state=ended outcome_class=disconnected epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=scheduled admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:32:00Z lease_owner=m065j lease_expires_at=2032-04-14T05:45:00Z'),
  ('voice-confirmation', 28, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:32:00Z lease_owner=m065j lease_expires_at=2032-04-14T05:45:00Z'),
  ('voice-confirmation', 29, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:32:00Z lease_owner=m065j lease_expires_at=2032-04-14T05:45:00Z'),
  ('voice-confirmation', 30, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('voice-confirmation', 31, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('voice-confirmation', 32, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('voice-confirmation', 33, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('voice-confirmation', 34, 'event source=internal event_type=classify.human received_at=2032-04-14T05:30:10Z applied=true'),
  ('voice-confirmation', 35, 'event source=internal event_type=classify.human received_at=2032-04-14T05:30:10Z applied=true'),
  ('voice-confirmation', 36, 'event source=internal event_type=classify.human received_at=2032-04-14T05:30:10Z applied=true'),
  ('voice-confirmation', 37, 'event source=internal event_type=classify.human received_at=2032-04-14T05:30:12Z applied=true'),
  ('voice-confirmation', 38, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:30:30Z applied=true'),
  ('voice-confirmation', 39, 'appointment starts_at=2032-04-14T05:30:00Z ends_at=2032-04-14T05:45:00Z status=fulfilled source=candidate_voice version=2 updated_at=2032-04-14T05:30:00Z'),
  ('voice-confirmation', 40, 'appointment starts_at=2032-04-15T10:30:00Z ends_at=2032-04-15T10:45:00Z status=confirmed source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('voice-confirmation', 41, 'appointment starts_at=2032-04-15T10:30:00Z ends_at=2032-04-15T10:45:00Z status=confirmed source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('voice-confirmation', 42, 'appointment starts_at=2032-04-15T10:30:00Z ends_at=2032-04-15T10:45:00Z status=confirmed source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('voice-confirmation', 43, 'appointment starts_at=2032-04-15T10:30:00Z ends_at=2032-04-15T10:45:00Z status=confirmed source=candidate_voice version=1 updated_at=2032-04-14T05:32:00Z'),
  ('voice-confirmation', 44, 'session status=in_progress'),
  ('voice-confirmation', 45, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-14T05:30:40Z'),
  ('voice-confirmation', 46, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('voice-confirmation', 47, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('voice-confirmation', 48, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('voice-confirmation', 49, 'audit phone_attempt_admitted success {"kind": "scheduled", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": true}'),
  ('voice-confirmation', 50, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('voice-confirmation', 51, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('voice-confirmation', 52, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('voice-confirmation', 53, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('voice-confirmation', 54, 'screening cycle_number=1 state=scheduled state_reason=candidate_callback_confirmed last_attempt_at=2032-04-14T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:32:00Z'),
  ('voice-confirmation', 55, 'screening cycle_number=1 state=scheduled state_reason=candidate_callback_confirmed last_attempt_at=2032-04-14T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:32:00Z'),
  ('voice-confirmation', 56, 'screening cycle_number=1 state=scheduled state_reason=candidate_callback_confirmed last_attempt_at=2032-04-14T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=4 updated_at=2032-04-14T05:32:00Z'),
  ('voice-confirmation', 57, 'screening cycle_number=1 state=scheduled state_reason=candidate_callback_confirmed last_attempt_at=2032-04-14T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-14T05:32:00Z'),
  ('recorded-line', 1, '9 9: rings -> {"replay": false, "status": "ok", "greeting": "open"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 2, '9 9: first key -> {"say": "confirm9", "status": "ok"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 3, '9 9: second key -> {"say": "optout_done", "status": "ok", "outcome": "opted_out"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 4, '9 9: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 5, '9 9: hangs up again -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 6, '9 9: a key after it -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 7, '9 9: lists next day -> none | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 8, '9 1: rings -> {"replay": false, "status": "ok", "greeting": "open"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 9, '9 1: first key -> {"say": "confirm9", "status": "ok"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 10, '9 1: second key -> {"say": "goodbye", "status": "ok", "outcome": "opt_out_cancelled"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 11, '9 1: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 12, '9 1: hangs up again -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 13, '9 1: a key after it -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 14, '9 1: lists next day -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 15, '9 -: rings -> {"replay": false, "status": "ok", "greeting": "open"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 16, '9 -: first key -> {"say": "confirm9", "status": "ok"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 17, '9 -: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 18, '9 -: hangs up again -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 19, '9 -: a key after it -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 20, '9 -: lists next day -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 21, '5: rings -> {"replay": false, "status": "ok", "greeting": "open"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 22, '5: first key -> {"say": "goodbye", "status": "ok", "outcome": "no_key"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 23, '5: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 24, '5: hangs up again -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 25, '5: a key after it -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 26, '5: lists next day -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 27, '- : rings -> {"replay": false, "status": "ok", "greeting": "open"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 28, '- : hangs up -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 29, '- : hangs up again -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 30, '- : a key after it -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 31, '- : lists next day -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 32, '1 late: rings -> {"replay": false, "status": "ok", "greeting": "open"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 33, '1 late: first key -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 34, '1 late: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 35, '1 late: hangs up again -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 36, '1 late: a key after it -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 37, '1 late: lists next day -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 38, '9 late: rings -> {"replay": false, "status": "ok", "greeting": "open"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 39, '9 late: first key -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 40, '9 late: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 41, '9 late: hangs up again -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 42, '9 late: a key after it -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 43, '9 late: lists next day -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 44, 'closed 1: rings -> {"replay": false, "status": "ok", "greeting": "closed"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 45, 'closed 1: first key -> {"say": "goodbye", "status": "ok", "outcome": "no_key"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 46, 'closed 1: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 47, 'closed 1: hangs up again -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 48, 'closed 1: a key after it -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 49, 'closed 1: lists next day -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 50, 'closed 9 9: rings -> {"replay": false, "status": "ok", "greeting": "closed"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 51, 'closed 9 9: first key -> {"say": "confirm9", "status": "ok"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 52, 'closed 9 9: second key -> {"say": "optout_done", "status": "ok", "outcome": "opted_out"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 53, 'closed 9 9: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 54, 'closed 9 9: hangs up again -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 55, 'closed 9 9: a key after it -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 56, 'closed 9 9: lists next day -> none | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 57, '# 9: rings -> {"replay": false, "status": "ok", "greeting": "open"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 58, '# 9: first key -> {"say": "goodbye", "status": "ok", "outcome": "no_key"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 59, '# 9: second key -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 60, '# 9: hangs up -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 61, '# 9: hangs up again -> ok | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 62, '# 9: a key after it -> {"status": "stale"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 63, '# 9: lists next day -> due | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('recorded-line', 64, 'a stranger rings {"replay": false, "status": "ok", "greeting": "open"}'),
  ('recorded-line', 65, 'a stranger presses 1 {"say": "press1", "status": "ok", "outcome": "unmatched"}'),
  ('recorded-line', 66, 'a hidden number rings {"replay": false, "status": "ok", "greeting": "open"}'),
  ('recorded-line', 67, 'a hidden number presses 9 {"say": "confirm9", "status": "ok"}'),
  ('recorded-line', 68, 'and 9 {"say": "goodbye", "status": "ok", "outcome": "opt_out_failed"}'),
  ('recorded-line', 69, 'an unknown call hangs up unknown'),
  ('recorded-line', 70, 'no call id unknown'),
  ('recorded-line', 71, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('recorded-line', 72, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('recorded-line', 73, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('recorded-line', 74, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('recorded-line', 75, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('recorded-line', 76, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('recorded-line', 77, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('recorded-line', 78, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('recorded-line', 79, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('recorded-line', 80, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('recorded-line', 81, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('recorded-line', 82, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('recorded-line', 83, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('recorded-line', 84, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('recorded-line', 85, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('recorded-line', 86, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('recorded-line', 87, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('recorded-line', 88, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('recorded-line', 89, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('recorded-line', 90, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('recorded-line', 91, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('recorded-line', 92, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('recorded-line', 93, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('recorded-line', 94, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('recorded-line', 95, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('recorded-line', 96, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('recorded-line', 97, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('recorded-line', 98, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('recorded-line', 99, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('recorded-line', 100, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('recorded-line', 101, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-14T05:30:20Z'),
  ('recorded-line', 102, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-14T16:00:20Z'),
  ('recorded-line', 103, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('recorded-line', 104, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('recorded-line', 105, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('recorded-line', 106, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('recorded-line', 107, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('recorded-line', 108, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('recorded-line', 109, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('recorded-line', 110, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('recorded-line', 111, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('recorded-line', 112, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('recorded-line', 113, 'call row greeting=open caller_valid=true step=done outcome=no_key ended_at=2032-04-14T05:33:45Z bill_seconds=44 created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:33:47Z matched true for false'),
  ('recorded-line', 114, 'call row greeting=open caller_valid=true step=done key_pressed=other outcome=no_key ended_at=2032-04-14T05:30:44Z bill_seconds=44 created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:46Z matched true for false'),
  ('recorded-line', 115, 'call row greeting=open caller_valid=true step=done key_pressed=other outcome=no_key ended_at=2032-04-14T05:30:44Z bill_seconds=44 created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:46Z matched true for false'),
  ('recorded-line', 116, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=unmatched created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:09Z matched false for false'),
  ('recorded-line', 117, 'call row greeting=open caller_valid=true step=done outcome=no_key ended_at=2032-04-14T05:33:45Z bill_seconds=44 created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:33:47Z matched true for false'),
  ('recorded-line', 118, 'call row greeting=open caller_valid=true step=done key_pressed=9 outcome=opt_out_cancelled ended_at=2032-04-14T05:30:44Z bill_seconds=44 created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:46Z matched true for false'),
  ('recorded-line', 119, 'call row greeting=open caller_valid=true step=done key_pressed=9 outcome=opted_out ended_at=2032-04-14T05:30:44Z bill_seconds=44 created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:46Z matched true for false'),
  ('recorded-line', 120, 'call row greeting=open caller_valid=true step=done key_pressed=9 outcome=opt_out_cancelled ended_at=2032-04-14T05:30:44Z bill_seconds=44 created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:46Z matched true for false'),
  ('recorded-line', 121, 'call row greeting=open caller_valid=true step=done outcome=no_key ended_at=2032-04-14T05:30:44Z bill_seconds=44 created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:46Z matched true for false'),
  ('recorded-line', 122, 'call row greeting=open caller_valid=false step=done key_pressed=9 outcome=opt_out_failed created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:14Z matched false for false'),
  ('recorded-line', 123, 'call row greeting=closed caller_valid=true step=done key_pressed=other outcome=no_key ended_at=2032-04-14T16:00:44Z bill_seconds=44 created_at=2032-04-14T16:00:00Z updated_at=2032-04-14T16:00:46Z matched true for false'),
  ('recorded-line', 124, 'call row greeting=closed caller_valid=true step=done key_pressed=9 outcome=opted_out ended_at=2032-04-14T16:00:44Z bill_seconds=44 created_at=2032-04-14T16:00:00Z updated_at=2032-04-14T16:00:46Z matched true for false'),
  ('recorded-line', 125, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('recorded-line', 126, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('recorded-line', 127, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('recorded-line', 128, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('recorded-line', 129, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('recorded-line', 130, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('recorded-line', 131, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('recorded-line', 132, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('recorded-line', 133, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('recorded-line', 134, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('one-number-two-people', 1, '1 -> {"say": "press1", "status": "ok", "outcome": "stamped"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('one-number-two-people', 2, 'the other record -> due | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('one-number-two-people', 3, '9 and 9 -> {"say": "optout_done", "status": "ok", "outcome": "opted_out"} | eligible/abandoned_pre_disclosure next 14 03:30:00 last 13 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('one-number-two-people', 4, 'the other record after it -> none suppressed | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('one-number-two-people', 5, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('one-number-two-people', 6, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('one-number-two-people', 7, 'event source=internal event_type=sip.participant_left received_at=2032-04-13T05:30:30Z applied=true'),
  ('one-number-two-people', 8, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-14T05:32:14Z'),
  ('one-number-two-people', 9, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('one-number-two-people', 10, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=stamped callback_at=2032-04-14T05:30:09Z created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:09Z matched true for true'),
  ('one-number-two-people', 11, 'call row greeting=open caller_valid=true step=done key_pressed=9 outcome=opted_out created_at=2032-04-14T05:32:00Z updated_at=2032-04-14T05:32:14Z matched true for false'),
  ('one-number-two-people', 12, 'screening cycle_number=1 state=eligible state_reason=abandoned_pre_disclosure next_eligible_at=2032-04-14T03:30:00Z last_attempt_at=2032-04-13T05:30:00Z no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=3 updated_at=2032-04-13T05:30:30Z'),
  ('one-number-two-people', 13, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:32:00Z'),
  ('dialled-after-the-request', 1, 'press -> {"say": "press1", "status": "ok", "outcome": "stamped"} | eligible/call_now next 14 05:30:09 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 2, 'press: lists -> due,callback | eligible/call_now next 14 05:30:09 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 3, 'press: no answer -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next 14 05:30:09 last 14 05:31:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 4, 'press: lists after it -> none state_not_admissible | awaiting_retry/- next 14 05:30:09 last 14 05:31:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 5, 'tap -> "stamped" | eligible/call_now next 14 05:30:09 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 6, 'tap: lists -> due,tap | eligible/call_now next 14 05:30:09 last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 7, 'tap: no answer -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next 14 05:30:09 last 14 05:31:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 8, 'tap: lists after it -> none state_not_admissible | awaiting_retry/- next 14 05:30:09 last 14 05:31:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 9, 'call-now -> {"status": "ok", "changed": true, "outcome": "stamped"} | eligible/call_now next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 10, 'call-now: lists -> due,call_now | eligible/call_now next - last 14 05:20:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 11, 'call-now: no answer -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next - last 14 05:31:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 12, 'call-now: lists after it -> none state_not_admissible | awaiting_retry/- next - last 14 05:31:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('dialled-after-the-request', 13, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:20:00Z dial_started_at=2032-04-14T05:20:01Z ended_at=2032-04-14T05:21:00Z lease_expires_at=2032-04-14T05:35:00Z'),
  ('dialled-after-the-request', 14, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:20:00Z dial_started_at=2032-04-14T05:20:01Z ended_at=2032-04-14T05:21:00Z lease_expires_at=2032-04-14T05:35:00Z'),
  ('dialled-after-the-request', 15, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:20:00Z dial_started_at=2032-04-14T05:20:01Z ended_at=2032-04-14T05:21:00Z lease_expires_at=2032-04-14T05:35:00Z'),
  ('dialled-after-the-request', 16, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=no_answer requested_by=wa_tap epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T05:31:00Z dial_started_at=2032-04-14T05:31:01Z ended_at=2032-04-14T05:32:00Z lease_expires_at=2032-04-14T05:46:00Z'),
  ('dialled-after-the-request', 17, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=no_answer requested_by=callback epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T05:31:00Z dial_started_at=2032-04-14T05:31:01Z ended_at=2032-04-14T05:32:00Z lease_expires_at=2032-04-14T05:46:00Z'),
  ('dialled-after-the-request', 18, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T05:31:00Z dial_started_at=2032-04-14T05:31:01Z ended_at=2032-04-14T05:32:00Z lease_expires_at=2032-04-14T05:46:00Z'),
  ('dialled-after-the-request', 19, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:21:00Z applied=true'),
  ('dialled-after-the-request', 20, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:21:00Z applied=true'),
  ('dialled-after-the-request', 21, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:21:00Z applied=true'),
  ('dialled-after-the-request', 22, 'event source=internal event_type=engagement.call_now_retry received_at=2032-04-14T05:30:09Z applied=true'),
  ('dialled-after-the-request', 23, 'event source=internal event_type=engagement.call_now_retry received_at=2032-04-14T05:30:09Z applied=true'),
  ('dialled-after-the-request', 24, 'event source=internal event_type=engagement.call_now_retry received_at=2032-04-14T05:30:09Z applied=true'),
  ('dialled-after-the-request', 25, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:32:00Z applied=true'),
  ('dialled-after-the-request', 26, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:32:00Z applied=true'),
  ('dialled-after-the-request', 27, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:32:00Z applied=true'),
  ('dialled-after-the-request', 28, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('dialled-after-the-request', 29, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('dialled-after-the-request', 30, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('dialled-after-the-request', 31, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('dialled-after-the-request', 32, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('dialled-after-the-request', 33, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('dialled-after-the-request', 34, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=stamped callback_at=2032-04-14T05:30:09Z created_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:09Z matched true for true'),
  ('dialled-after-the-request', 35, 'thread lane=warm tap_at=2032-04-14T05:30:09Z tap_outcome=stamped tap_outcome_at=2032-04-14T05:30:09Z needs_team=false updated_at=2032-04-14T05:30:09Z for true'),
  ('dialled-after-the-request', 36, 'call-now request state=active call_now_outcome=stamped call_now_requested_at=2032-04-14T05:30:00Z updated_at=2032-04-14T05:30:09Z'),
  ('dialled-after-the-request', 37, 'screening cycle_number=1 state=awaiting_retry next_eligible_at=2032-04-14T05:30:09Z last_attempt_at=2032-04-14T05:31:00Z no_answer_attempts=2 no_answer_limit=3 reconnects_used=0 version=6 updated_at=2032-04-14T05:32:00Z'),
  ('dialled-after-the-request', 38, 'screening cycle_number=1 state=awaiting_retry next_eligible_at=2032-04-14T05:30:09Z last_attempt_at=2032-04-14T05:31:00Z no_answer_attempts=2 no_answer_limit=3 reconnects_used=0 version=6 updated_at=2032-04-14T05:32:00Z'),
  ('dialled-after-the-request', 39, 'screening cycle_number=1 state=awaiting_retry call_now_at=2032-04-14T05:30:09Z last_attempt_at=2032-04-14T05:31:00Z no_answer_attempts=2 no_answer_limit=3 reconnects_used=0 version=6 updated_at=2032-04-14T05:32:00Z'),
  ('whatsapp-plan', 1, 'plan {"paused": false, "status": "ok", "cold_queued": 1, "warm_queued": 1, "warm_skipped": 0}'),
  ('whatsapp-plan', 2, 'messages cold_question queued, warm_notice queued'),
  ('whatsapp-plan', 3, 'plan again {"paused": false, "status": "ok", "cold_queued": 0, "warm_queued": 0, "warm_skipped": 0}'),
  ('whatsapp-plan', 4, 'thread lane=warm needs_team=false updated_at=2032-04-14T05:30:00Z for false'),
  ('whatsapp-plan', 5, 'thread lane=cold needs_team=false updated_at=2032-04-14T05:30:00Z for false'),
  ('whatsapp-plan', 6, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:31:00Z'),
  ('whatsapp-plan', 7, 'screening cycle_number=1 state=eligible no_answer_attempts=0 no_answer_limit=3 reconnects_used=0 version=1 updated_at=2032-03-25T03:32:00Z');

do $$
declare s text;
begin
  foreach s in array _m5j.scenes() loop
    perform _m5j.crit('H1-' || s, 'with the inbound switch off nothing changes: ' || s, format($q$
declare x record;
begin
  perform _m5j.ok('fixture: the inbound switch is off', not (select inbound_bot_on from screening_v2.phone_dial_rules where id));
  perform _m5j.scene(%1$L);
  for x in select coalesce(g.ord, t.ord) as ord, g.line as want, t.line as got
             from (select * from _m5j.golden where scene = %1$L) g
             full join (select * from _m5j.trace where scene = %1$L) t on t.ord = g.ord
            order by 1 loop
    perform _m5j.eq('same as at 0256, line ' || x.ord || ' (' || left(coalesce(x.want, x.got), 60) || ')', x.want, x.got);
  end loop;
  perform _m5j.eq('no screening is marked', '0', (select count(*)::text from screening_v2.phone_engagements where inbound_only));
end
$q$, s));
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- Inbound calls that leave a marked screening behind, and the requests on it.
-- ═════════════════════════════════════════════════════════════════════
-- Everything of the screening that a request could change.
create function _m5j.img(p_eng uuid) returns jsonb language sql volatile as $$
  select _m5j.ei(p_eng) || jsonb_build_object(
    'its bookings', _m5j.appts(p_eng),
    'its calls', (select jsonb_agg(to_jsonb(a) order by a.attempt_seq) from screening_v2.phone_call_attempts a where a.engagement_id = p_eng),
    'its events', (select jsonb_agg(to_jsonb(v) order by v.created_at, v.id) from screening_v2.phone_call_events v where v.engagement_id = p_eng),
    'its round requests', (select jsonb_agg(to_jsonb(q) order by q.created_at, q.id) from screening_v2.phone_rescreen_requests q where q.application_link_id = _m5j.link(p_eng)),
    'rounds of the application', (select count(*) from screening_v2.phone_engagements e where e.application_link_id = _m5j.link(p_eng)));
$$;
-- The person of p_tag rings, the bot is not reached, the recorded message plays from p_at + 5 s.
create function _m5j.failed(p_call text, p_tag text, p_at timestamptz) returns jsonb language plpgsql as $$
declare r jsonb; x jsonb;
begin
  perform _m5j.on();
  r := _m5j.ring(p_call, _m5j.phone(p_tag), p_at);
  if r ->> 'route' is distinct from 'bot' then raise exception 'm065_pr1b_indep fixture: call % at % answered %', p_call, p_at, r; end if;
  x := screening_v2.end_phone_inbound_attempt_for_call(_m5j.call(p_call), 'deadline', p_at + interval '5 seconds');
  if x ->> 'status' is distinct from 'ended' then raise exception 'm065_pr1b_indep fixture: the end of % answered %', p_call, x; end if;
  return r;
end;
$$;
-- A marked screening. p_how: what happened on the call(s) that opened it, all at t and the minutes after it.
create function _m5j.marked(p_how text, p_tag text, t timestamptz) returns uuid language plpgsql as $$
declare x jsonb; e uuid; a uuid; r jsonb; h text; u timestamptz := t; i integer := 0;
begin
  perform _m5j.on();
  x := _m5j.start(case when p_how like 'optout%' then 'O' else 'N' end, p_tag, t);
  e := (x ->> 'eng')::uuid; a := (x ->> 'att')::uuid;
  if not (_m5j.e(e)).inbound_only then raise exception 'm065_pr1b_indep fixture: % is not marked', p_tag; end if;
  foreach h in array string_to_array(p_how, ', then ') loop
    i := i + 1;
    if i > 1 then
      u := u + interval '10 minutes';
      r := _m5j.ring(p_tag || i, _m5j.phone(p_tag), u);
      if r ->> 'route' is distinct from 'bot' or (r ->> 'engagement_id')::uuid <> e then
        raise exception 'm065_pr1b_indep fixture: call % of % answered %', i, p_tag, r; end if;
      a := (r ->> 'attempt_id')::uuid;
      x := x || jsonb_build_object('att', a, 'tag', p_tag || i);
    end if;
    if h in ('failed', 'optout') then
      perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'deadline', u + interval '5 seconds');
    elsif h = 'consent' then
      perform _m5j.converse(x, u + interval '4 seconds');
      perform _m5j.ev(a, 'sip.participant_left', u + interval '3 minutes', null, 'reconciliation');
    else
      perform _m5j.answered(x, u + interval '4 seconds');
      case h
        when 'wrong person' then perform _m5j.ev(a, 'candidate.deferred_pre_disclosure', u + interval '20 seconds', '{"inbound_deferral":"wrong_person"}');
        when 'wrong number' then perform _m5j.ev(a, 'candidate.wrong_number', u + interval '20 seconds');
        when 'busy' then perform _m5j.ev(a, 'candidate.deferred_pre_disclosure', u + interval '20 seconds', '{"inbound_deferral":"busy"}');
        when 'hung up' then perform _m5j.ev(a, 'sip.participant_left', u + interval '30 seconds');
        when 'heard nothing' then perform _m5j.ev(a, 'consent.failed', u + interval '40 seconds');
        when 'worker lost' then perform screening_v2.reclaim_phone_attempt_leases(50, u + interval '9 minutes');
      end case;
    end if;
    if (_m5j.a(a)).ended_at is null then raise exception 'm065_pr1b_indep fixture: call % (%) of % is still live', i, h, p_tag; end if;
  end loop;
  return e;
end;
$$;

-- One request at p_at. The image of the screening right before it is kept under 'before'.
create function _m5j.ask(p_way text, p_tag text, p_eng uuid, p_at timestamptz) returns text language plpgsql as $$
declare r jsonb; v text; q uuid; f text := _m5j.phone(p_tag); c text := p_tag || '-' || p_way || to_char(p_at, 'DDHH24MISS'); h uuid;
begin
  if p_way = 'press' then
    -- today's recorded line
    update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
    perform _m5j.line_call(c, f, p_at - interval '30 seconds');
  elsif p_way = 'press after a failed bridge' then
    perform _m5j.failed(c, p_tag, p_at - interval '30 seconds');
  elsif p_way = 'call-now' then
    q := _m5j.assessment(p_eng, p_at);
  elsif p_way = 'tap' or p_way like 'chat%' then
    h := _m5j.thread(p_eng, p_at - interval '1 minute');
  end if;
  perform _m5j.put('before', _m5j.img(p_eng));
  case p_way
    when 'press' then v := _m5j.key(c, '1', f, p_at) ->> 'outcome';
    when 'press after a failed bridge' then v := _m5j.key(c, '1', f, p_at) ->> 'outcome';
    when 'tap' then v := _m5j.tap(p_eng, p_at);
    when 'call-now' then v := _m5j.now_press(q, p_at) ->> 'outcome';
    when 'booking by the team' then r := _m5j.slot(p_eng, p_at + interval '4 hours', 'hr_manual', p_at); v := concat_ws('/', r ->> 'status', r ->> 'state');
    when 'booking by voice' then r := _m5j.slot(p_eng, p_at + interval '4 hours', 'candidate_voice', p_at); v := concat_ws('/', r ->> 'status', r ->> 'state');
    when 'booking on WhatsApp' then r := _m5j.slot(p_eng, p_at + interval '4 hours', 'candidate_whatsapp', p_at); v := concat_ws('/', r ->> 'status', r ->> 'state');
    when 'chat booking' then v := screening_v2.whatsapp_book_take(h, p_at + interval '4 hours', p_at, false, p_at);
    when 'another round' then v := _m5j.again(p_eng, c, p_at) ->> 'status';
  end case;
  perform _m5j.put('answer', coalesce(r, to_jsonb(v)));
  return v;
end;
$$;
-- "Leaves the row exactly as it was": every column (version and time too), bookings, calls, events, rounds.
create function _m5j.kept(p_what text, p_eng uuid) returns void language sql volatile as $$
  select _m5j.same(p_what || ': the screening is exactly as before the request', _m5j.mem('before'), _m5j.img(p_eng));
$$;

-- Never offered and never admitted, as _m5j.never, for people who are not on the do-not-call list.
create function _m5j.silent(p_what text, p_cand uuid, p_from timestamptz) returns void language plpgsql as $$
declare u timestamptz; g record; v text; bad text := ''; n integer := 0;
begin
  foreach u in array array[p_from + interval '3 minutes', p_from + interval '4 hours 1 minute', p_from + interval '9 hours', _m5j.ist(2, 9, 1), _m5j.ist(2, 15, 1),
                           _m5j.ist(8, 11, 0), _m5j.ist(40, 11, 0)] loop
    perform screening_v2.reclaim_phone_attempt_leases(50, u);
    perform screening_v2.sweep_phone_day_rolled(50, u);
    perform screening_v2.sweep_phone_same_day_retry(50, u);
    for g in select e.id, e.state from screening_v2.phone_engagements e where e.candidate_id = p_cand loop
      n := n + 1;
      v := _m5j.lists(g.id, u);
      if v <> 'none' or (g.state in ('eligible', 'awaiting_retry', 'scheduled', 'reconnecting') and screening_v2.phone_due_row_dialable(g.id, u)) then bad := bad || format('%s %s listed %s; ', to_char(u, 'DD HH24:MI'), g.state, v); end if;
      foreach v in array array['initial', 'no_answer_retry', 'scheduled', 'reconnect'] loop
        if _m5j.would(g.id, u, v) = 'ok' then bad := bad || format('%s %s admitted as %s; ', to_char(u, 'DD HH24:MI'), g.state, v); end if;
      end loop;
    end loop;
  end loop;
  perform _m5j.ok(p_what || ': never dialled afterwards (' || n || ' looks)', bad = '' and n > 0, 'expected no list and no admission, actual: ' || bad);
end;
$$;

-- The dialler works from p_from to p_to, one look a minute for the first quarter of an hour, then every five.
-- Every dial it is offered and admitted ends as p_end. Answers how many calls the person got, and when.
create function _m5j.play(p_eng uuid, p_from timestamptz, p_to timestamptz, p_end text) returns jsonb language plpgsql as $$
declare u timestamptz := p_from; n integer := 0; w text := ''; a uuid; l text; k text;
begin
  while u <= p_to loop
    perform screening_v2.sweep_phone_day_rolled(50, u);
    perform screening_v2.sweep_phone_same_day_retry(50, u);
    perform screening_v2.reclaim_phone_attempt_leases(50, u);
    l := _m5j.lists(p_eng, u);
    if l <> 'none' and _m5j.would(p_eng, u) = 'ok' then
      a := _m5j.dial(p_eng, u);
      n := n + 1; w := w || to_char(u, 'DD HH24:MI:SS ') || l || '; ';
      -- A lease that nobody renews any more. It runs out while the request is still fresh (ten minutes).
      if p_end like 'its server is lost%' then
        update screening_v2.phone_call_attempts set lease_expires_at = u + interval '2 minutes' where id = a;
      end if;
      if p_end = 'its server is lost' then
        null;
      elsif p_end = 'its server is lost after the answer' then
        perform _m5j.ev(a, 'call.answered', u + interval '9 seconds');
      elsif p_end = 'no answer' then
        perform _m5j.ev(a, 'sip.originate_timeout', u + interval '30 seconds');
      else
        perform _m5j.ev(a, 'call.answered', u + interval '9 seconds');
        perform _m5j.ev(a, 'sip.participant_left', u + interval '40 seconds');
      end if;
    end if;
    u := u + case when u < p_from + interval '15 minutes' then interval '1 minute' else interval '5 minutes' end;
  end loop;
  return jsonb_build_object('n', n, 'when', w);
end;
$$;
create function _m5j.ways() returns text[] language sql immutable as $$
  select array['press', 'press after a failed bridge', 'tap', 'call-now', 'booking by the team', 'booking by voice', 'booking on WhatsApp', 'chat booking', 'another round'];
$$;
-- What each way answers when the screening is held back.
create function _m5j.refusal(p_way text, p_hold text) returns text language sql immutable as $$
  select case when p_way like 'press%' or p_way = 'tap' then 'closed'
              when p_way = 'call-now' then 'refused_do_not_call'
              when p_way = 'chat booking' then case p_hold when 'list' then 'book_take_closed' else 'book_take_refused' end
              when p_way = 'another round' then 'opted_out'
              else 'engagement_terminal/' || case p_hold when 'list' then 'opted_out' else 'eligible' end end;
$$;
create function _m5j.yes(p_way text) returns text language sql immutable as $$
  select case when p_way like 'press%' or p_way in ('tap', 'call-now') then 'stamped' when p_way = 'chat booking' then 'book_take_ok' else 'ok' end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- H2. Do-not-call.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare w text; k text;
begin
  foreach w in array _m5j.ways() loop
    foreach k in array array['opted out before', 'pressed 9 and 9 on that call', 'listed by the team since'] loop
      perform _m5j.crit('H2-' || replace(w, ' ', '_') || '-' || replace(k, ' ', '_'), 'do-not-call (' || k || '), then ' || w || ' on the marked screening', format($q$
declare w text := %1$L; k text := %2$L; t timestamptz := _m5j.ist(0, 11, 0); e uuid; v text; c uuid := _m5j.id('cand', 'h2');
begin
  if k = 'opted out before' then e := _m5j.marked('optout, then hung up', 'h2', t);
  else
    e := _m5j.marked('failed, then hung up', 'h2', t);
    if k = 'pressed 9 and 9 on that call' then
      perform _m5j.failed('h2-9', 'h2', t + interval '20 minutes');
      perform _m5j.key('h2-9', '9', _m5j.phone('h2'), t + interval '20 minutes 20 seconds');
      perform _m5j.eq('9 and 9 after a failed bridge', 'opted_out', _m5j.key('h2-9', '9', _m5j.phone('h2'), t + interval '20 minutes 26 seconds') ->> 'outcome');
    else
      perform screening_v2.suppress_candidate_phone(c, 'operator', 'operator', '00000000-0000-4000-8000-0000000000ad', t + interval '1 hour');
    end if;
  end if;
  perform _m5j.ok('fixture: on the list', _m5j.sups(c) >= 1);
  v := _m5j.ask(w, 'h2', e, _m5j.ist(1, 11, 0));
  perform _m5j.eq('refused', _m5j.refusal(w, 'list'), v);
  perform _m5j.kept('refused', e);
  perform _m5j.ok('still marked', (_m5j.e(e)).inbound_only);
  perform _m5j.never(w, c, _m5j.ist(1, 11, 0));
end $q$, w, k));
    end loop;
    perform _m5j.crit('H2-' || replace(w, ' ', '_') || '-ordinary', 'do-not-call, ordinary waiting screening, ' || w || ': as today, and never dialled', format($q$
declare w text := %1$L; t timestamptz := _m5j.ist(0, 11, 0); e uuid; v text; c uuid := _m5j.id('cand', 'h2');
begin
  e := _m5j.stage('called yesterday', 'h2', t);
  perform screening_v2.suppress_candidate_phone(c, 'candidate_opt_out', 'candidate', null, t + interval '1 hour');
  v := _m5j.ask(w, 'h2', e, _m5j.ist(1, 11, 0));
  perform _m5j.eq('answered as today', case when w = 'another round' then 'active_cycle' when w in ('booking by the team', 'booking by voice', 'booking on WhatsApp') then 'ok'
    else _m5j.refusal(w, 'list') end, v);
  perform _m5j.never(w, c, _m5j.ist(1, 11, 0));
end $q$, w));
  end loop;
end;
$$;

select _m5j.crit('H2-voice_confirmation', 'a booking asked for on the call itself by a person on the list is not confirmed', $q$
declare t timestamptz := _m5j.ist(0, 11, 0); x jsonb; r jsonb; g jsonb; e uuid;
begin
  x := _m5j.start('O', 'h2', t); e := (x ->> 'eng')::uuid;
  perform _m5j.answered(x, t + interval '4 seconds'); perform _m5j.ev((x ->> 'att')::uuid, 'classify.human', t + interval '6 seconds');
  g := _m5j.img(e);
  r := _m5j.voice((x ->> 'att')::uuid, _m5j.ist(1, 16, 0), t + interval '1 minute');
  perform _m5j.ok('not confirmed', r ->> 'status' not in ('ok', 'already_confirmed'), 'expected a refusal, actual ' || r::text);
  perform _m5j.same('refused: nothing changes', g, _m5j.img(e));
  perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + interval '2 minutes');
  perform _m5j.never('after the call', _m5j.id('cand', 'h2'), t + interval '2 minutes');
end $q$);

select _m5j.crit('H2-second_record', 'the number is on the list through another record of the same number: held as well', $q$
declare t timestamptz := _m5j.ist(0, 11, 0); e uuid; w text;
begin
  e := _m5j.marked('failed, then hung up', 'h2', t);
  perform _m5j.mk('h2z', 'completed', null, null, null, _m5j.phone('h2'));
  perform screening_v2.suppress_candidate_phone(_m5j.id('cand', 'h2z'), 'candidate_opt_out', 'candidate', null, t + interval '1 hour');
  foreach w in array array['press', 'tap', 'call-now', 'booking by the team', 'booking by voice', 'booking on WhatsApp', 'another round'] loop
    perform _m5j.eq(w, _m5j.refusal(w, 'list'), _m5j.ask(w, 'h2', e, _m5j.ist(1, 11, 0)));
    perform _m5j.kept(w, e);
  end loop;
  perform _m5j.never('all of them', _m5j.id('cand', 'h2'), _m5j.ist(1, 11, 0));
end $q$);

select _m5j.crit('H2-after_the_request', 'the request was honoured, the person opts out before the dial: no dial', $q$
declare t timestamptz := _m5j.ist(1, 11, 0); e uuid; w text; i integer := 0;
begin
  foreach w in array array['press', 'tap', 'call-now', 'booking by the team', 'booking on WhatsApp', 'another round'] loop
    i := i + 1;
    e := _m5j.marked('failed, then hung up', 'h2' || i, _m5j.ist(0, 11, 0));
    perform _m5j.eq(w || ' honoured', _m5j.yes(w), split_part(_m5j.ask(w, 'h2' || i, e, t), '/', 1));
    perform screening_v2.suppress_candidate_phone(_m5j.id('cand', 'h2' || i), 'candidate_opt_out', 'candidate', null, t + interval '20 seconds');
    perform _m5j.never(w, _m5j.id('cand', 'h2' || i), t);
  end loop;
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- H3. Wrong person.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare w text; k text;
begin
  foreach k in array array['wrong person', 'wrong number', 'wrong person, then failed', 'wrong person, then hung up', 'wrong person, then heard nothing',
                           'wrong person, then worker lost', 'failed, then wrong person'] loop
    foreach w in array array['press', 'press after a failed bridge', 'tap', 'booking by voice', 'booking on WhatsApp', 'chat booking'] loop
      perform _m5j.crit('H3-held-' || replace(replace(k, ', then ', '+'), ' ', '_') || '-' || replace(w, ' ', '_'), k || '; then ' || w || ': not dialled', format($q$
declare w text := %1$L; k text := %2$L; e uuid; v text; at timestamptz := _m5j.ist(1, 11, 0);
begin
  e := _m5j.marked(k, 'h3', _m5j.ist(0, 11, 0));
  v := _m5j.ask(w, 'h3', e, at);
  perform _m5j.eq('refused', _m5j.refusal(w, 'person'), v);
  perform _m5j.kept('refused', e);
  perform _m5j.ok('still marked', (_m5j.e(e)).inbound_only, 'expected true, actual false');
  perform _m5j.silent(w, _m5j.id('cand', 'h3'), at);
end $q$, w, k));
    end loop;
    foreach w in array array['call-now', 'booking by the team', 'another round'] loop
      perform _m5j.crit('H3-team-' || replace(replace(k, ', then ', '+'), ' ', '_') || '-' || replace(w, ' ', '_'), k || '; then the team decides (' || w || '): one call', format($q$
declare w text := %1$L; k text := %2$L; e uuid; v text; at timestamptz := _m5j.ist(1, 11, 0); p jsonb;
begin
  e := _m5j.marked(k, 'h3', _m5j.ist(0, 11, 0));
  v := _m5j.ask(w, 'h3', e, at);
  perform _m5j.eq('honoured', _m5j.yes(w), v);
  perform _m5j.ok('an ordinary screening now', not (_m5j.e(e)).inbound_only, 'expected false, actual true');
  p := _m5j.play(e, at, _m5j.ist(1, 16, 0), 'hangs up');
  perform _m5j.eq('calls', '1', (p ->> 'n') || case when p ->> 'n' = '1' then '' else ' at ' || (p ->> 'when') end);
end $q$, w, k));
    end loop;
  end loop;
end;
$$;

select _m5j.crit('H3-lifted_by_consent', 'the right person consents on a later inbound call: an ordinary screening again', $q$
declare e uuid; t timestamptz := _m5j.ist(0, 11, 0); p jsonb;
begin
  e := _m5j.marked('wrong person, then consent', 'h3', t);
  perform _m5j.ok('no longer marked', not (_m5j.e(e)).inbound_only, 'expected false, actual true');
  p := _m5j.play(e, t + interval '14 minutes', _m5j.ist(1, 12, 0), 'hangs up');
  perform _m5j.ok('the dropped conversation is called back', (p ->> 'n')::integer >= 1, 'expected a call, actual ' || p::text);
end $q$);
select _m5j.crit('H3-lifted_by_asking', 'the right person asks on a later inbound call to be called another time: an ordinary screening, called the next day', $q$
declare e uuid; p jsonb;
begin
  e := _m5j.marked('wrong person, then busy', 'h3', _m5j.ist(0, 11, 0));
  perform _m5j.ok('no longer marked', not (_m5j.e(e)).inbound_only, 'expected false, actual true');
  perform _m5j.eq('not the same day', '0', _m5j.play(e, _m5j.ist(0, 11, 15), _m5j.ist(0, 20, 55), 'hangs up') ->> 'n');
  p := _m5j.play(e, _m5j.ist(1, 9, 0, 1), _m5j.ist(1, 12, 0), 'hangs up');
  perform _m5j.eq('the next day', '1', p ->> 'n');
end $q$);
select _m5j.crit('H3-lifted_by_booking_on_a_call', 'the right person books a time on a later inbound call: confirmed and called then', $q$
declare e uuid; t timestamptz := _m5j.ist(0, 11, 0); r jsonb; a uuid; p jsonb;
begin
  e := _m5j.marked('wrong person', 'h3', t);
  r := _m5j.ring('h3b', _m5j.phone('h3'), t + interval '10 minutes'); a := (r ->> 'attempt_id')::uuid;
  perform _m5j.answered(jsonb_build_object('att', a), t + interval '10 minutes 4 seconds');
  perform _m5j.ev(a, 'classify.human', t + interval '10 minutes 6 seconds');
  r := _m5j.voice(a, _m5j.ist(1, 16, 0), t + interval '11 minutes');
  perform _m5j.eq('confirmed', 'ok', r ->> 'status');
  perform _m5j.ok('no longer marked', not (_m5j.e(e)).inbound_only, 'expected false, actual true');
  p := _m5j.play(e, t + interval '12 minutes', _m5j.ist(1, 17, 0), 'hangs up');
  perform _m5j.eq('one call, in the slot', '1/' || to_char(_m5j.ist(1, 16, 0), 'DD HH24'), (p ->> 'n') || '/' || left(p ->> 'when', 5));
end $q$);
select _m5j.crit('H3-wrong_person_after_booking_try', 'wrong person, then a refused tap, then the team books, then somebody else says wrong person: the booking of the team stays', $q$
declare e uuid; t timestamptz := _m5j.ist(1, 11, 0); r jsonb; a uuid; p jsonb;
begin
  e := _m5j.marked('wrong person', 'h3', _m5j.ist(0, 11, 0));
  perform _m5j.eq('tap', 'closed', _m5j.ask('tap', 'h3', e, t));
  perform _m5j.eq('team', 'ok', _m5j.ask('booking by the team', 'h3', e, t + interval '1 minute'));
  p := _m5j.play(e, t + interval '2 minutes', _m5j.ist(1, 16, 0), 'hangs up');
  perform _m5j.eq('one call, in the slot', '1', p ->> 'n');
end $q$);
select _m5j.crit('H3-ordinary_screening', 'wrong person on a call to an ordinary waiting screening: the new refusal does not apply', $q$
declare x jsonb; e uuid; t timestamptz := _m5j.ist(0, 11, 0);
begin
  x := _m5j.start('E', 'h3', t); e := (x ->> 'eng')::uuid;
  perform _m5j.answered(x, t + interval '4 seconds');
  perform _m5j.ev((x ->> 'att')::uuid, 'candidate.deferred_pre_disclosure', t + interval '20 seconds', '{"inbound_deferral":"wrong_person"}');
  perform _m5j.eq('tap as today', 'stamped', _m5j.ask('tap', 'h3', e, _m5j.ist(1, 11, 0)));
  perform _m5j.eq('press as today', 'stamped', _m5j.ask('press', 'h3', e, _m5j.ist(1, 11, 15)));
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- H4. One request makes at most one dial.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare w text; k text; z text;
begin
  foreach w in array _m5j.ways() loop
    foreach k in array array['marked', 'ordinary'] loop
      foreach z in array array['no answer', 'hangs up', 'its server is lost', 'its server is lost after the answer'] loop
        continue when k = 'ordinary' and w = 'another round';
        perform _m5j.crit('H4-' || k || '-' || replace(w, ' ', '_') || '-' || replace(z, ' ', '_'), w || ' on a screening that is ' || k || ': one call for one request, then ' || z, format($q$
declare w text := %1$L; k text := %2$L; e uuid; at timestamptz := _m5j.ist(1, 11, 0); p jsonb; v text;
begin
  if k = 'marked' then e := _m5j.marked('failed, then hung up', 'h4', _m5j.ist(0, 11, 0));
  else e := _m5j.stage('called yesterday', 'h4', _m5j.ist(1, 10, 0)); end if;
  v := _m5j.ask(w, 'h4', e, at);
  perform _m5j.eq('honoured', _m5j.yes(w), split_part(v, '/', 1));
  if %3$L not like 'its server%%' then
    p := _m5j.play(e, at, case when w like '%%booking%%' then _m5j.ist(1, 17, 0) else _m5j.ist(1, 14, 0) end, %3$L);
    perform _m5j.eq('calls', '1', p ->> 'n');
  else
    -- Our server is lost and the lease is taken back: the old waiting time comes back, the request must not. A first
    -- call of the day that was lost is repeated five hours later, with or without a request (0112); nothing earlier.
    p := _m5j.play(e, at, _m5j.ist(1, 20, 55), %3$L);
    perform _m5j.ok('the lost call was taken back', exists (select 1 from screening_v2.phone_call_attempts x where x.engagement_id = e
      and x.kind <> 'inbound' and x.admitted_at >= at and x.state = 'abandoned' and x.ended_at is not null), p::text);
    perform _m5j.ok('called once, and at most once more', (p ->> 'n')::integer in (1, 2), p::text);
    perform _m5j.ok('the second call is not for the request', split_part(p ->> 'when', '; ', 2) !~ ',', p::text);
    perform _m5j.ok('the second call is five hours later', (select count(*) <= 1 or max(x.admitted_at) - min(x.admitted_at) >= interval '5 hours'
      from screening_v2.phone_call_attempts x where x.engagement_id = e and x.kind <> 'inbound' and x.admitted_at >= at), p::text);
  end if;
  perform _m5j.ok('when', true, p ->> 'when');
end $q$, w, k, z));
      end loop;
    end loop;
  end loop;
end;
$$;

select _m5j.crit('H4-key_delivered_twice', 'the same key 1 delivered twice', $q$
declare e uuid; t timestamptz := _m5j.ist(1, 11, 0); p jsonb; g jsonb;
begin
  e := _m5j.marked('failed', 'h4', _m5j.ist(0, 11, 0));
  perform _m5j.failed('h4k', 'h4', t);
  perform _m5j.eq('first', 'ok/stamped', concat_ws('/', _m5j.key('h4k', '1', _m5j.phone('h4'), t + interval '20 seconds') ->> 'status', (_m5j.row('h4k')).outcome));
  g := _m5j.img(e);
  perform _m5j.eq('second', 'stale', _m5j.key('h4k', '1', _m5j.phone('h4'), t + interval '22 seconds') ->> 'status');
  perform _m5j.same('second: nothing changes', g, _m5j.img(e));
  p := _m5j.play(e, t + interval '23 seconds', t + interval '3 hours', 'hangs up');
  perform _m5j.eq('calls', '1', p ->> 'n');
end $q$);
select _m5j.crit('H4-all_ways_at_once', 'key 1, a tap, call-now and a second call with key 1 within two minutes: one call', $q$
declare e uuid; t timestamptz := _m5j.ist(1, 11, 0); p jsonb; q uuid;
begin
  e := _m5j.marked('failed, then hung up', 'h4', _m5j.ist(0, 11, 0));
  perform _m5j.eq('key 1', 'stamped', _m5j.ask('press', 'h4', e, t));
  perform _m5j.eq('tap', 'stamped', _m5j.tap(e, t + interval '20 seconds'));
  perform _m5j.eq('tap again', 'again', _m5j.tap(e, t + interval '25 seconds'));
  q := _m5j.assessment(e, t + interval '30 seconds');
  perform _m5j.eq('call-now', 'stamped', _m5j.now_press(q, t + interval '30 seconds') ->> 'outcome');
  perform _m5j.eq('key 1 on a second call', 'again', _m5j.ask('press', 'h4', e, t + interval '100 seconds'));
  p := _m5j.play(e, t + interval '2 minutes', t + interval '4 hours', 'hangs up');
  perform _m5j.eq('calls', '1', p ->> 'n');
  perform _m5j.eq('call-now afterwards', 'called', _m5j.now_press(q, t + interval '4 hours') ->> 'outcome');
end $q$);
select _m5j.crit('H4-booking_then_the_rest', 'the team books, then key 1 and a tap: one call, in the slot', $q$
declare e uuid; t timestamptz := _m5j.ist(1, 11, 0); p jsonb;
begin
  e := _m5j.marked('failed, then hung up', 'h4', _m5j.ist(0, 11, 0));
  perform _m5j.eq('booking', 'ok', _m5j.ask('booking by the team', 'h4', e, t));
  perform _m5j.eq('key 1', 'booked', _m5j.ask('press', 'h4', e, t + interval '1 minute')); perform _m5j.kept('key 1', e);
  perform _m5j.eq('tap', 'booked', _m5j.ask('tap', 'h4', e, t + interval '2 minutes')); perform _m5j.kept('tap', e);
  p := _m5j.play(e, t + interval '3 minutes', _m5j.ist(1, 18, 0), 'hangs up');
  perform _m5j.eq('one call, in the slot', '1/' || to_char(_m5j.ist(1, 15, 0), 'DD HH24'), (p ->> 'n') || '/' || left(p ->> 'when', 5));
end $q$);
select _m5j.crit('H4-failed_bridge_of_every_kind', 'key 1 after a failed bridge, for every state before it: at most one call in the next hour more than without the key', $q$
declare k text; e uuid; t timestamptz := _m5j.ist(0, 11, 0); p jsonb; v text; w text;
begin
  foreach k in array array['E=stamped', 'Eh=stamped', 'Ep=stamped', 'A=stamped', 'Ef=soon', 'S=booked', 'R=in_call', 'N=stamped'] loop
    w := split_part(k, '=', 1);
    e := (_m5j.start(w, 'h4' || w, t) ->> 'eng')::uuid;
    perform screening_v2.end_phone_inbound_attempt_for_call(_m5j.call('h4' || w), 'deadline', t + interval '5 seconds');
    perform _m5j.put('before', _m5j.img(e));
    v := _m5j.key('h4' || w, '1', _m5j.phone('h4' || w), t + interval '25 seconds') ->> 'outcome';
    perform _m5j.eq(w || ': the answer', split_part(k, '=', 2), v);
    if v <> 'stamped' then perform _m5j.kept(w || ' ' || v, e); end if;
    perform _m5j.eq(w || ': nothing inside the two minutes', 'none', _m5j.lists(e, t + interval '124 seconds'));
    p := _m5j.play(e, t + interval '126 seconds', t + interval '1 hour', 'no answer');
    if v = 'stamped' then
      perform _m5j.eq(w || ': calls in the hour', '1', p ->> 'n');
      perform _m5j.eq(w || ': right after the two minutes', to_char(t + interval '126 seconds', 'DD HH24:MI:SS'), left(p ->> 'when', 11));
    end if;
  end loop;
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- H5. A refused request leaves the screening exactly as it was.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare x text; w text; i integer;
  -- obstacle | press after a failed bridge | tap | call-now | chat booking | another round
  m text[] := array[
    'the job is paused|soon|soon|waiting_job_paused|book_take_none|',
    'after nine in the evening|out_of_hours|out_of_hours|waiting_window||',
    'the consent on file was withdrawn|soon|soon|waiting_prereqs|book_take_none|',
    'the application ended|closed|closed|refused_closed|book_take_closed|application_not_live',
    'not diallable in the end|soon|soon|waiting_not_dialable||',
    'called today on another application||tomorrow|refused_called_today||',
    'on the phone for another application||in_call|waiting_in_call|book_take_in_call|',
    'a new number on file|closed|closed||book_take_closed|'];
  n text[] := array['press after a failed bridge', 'tap', 'call-now', 'chat booking', 'another round'];
begin
  foreach x in array m loop
    for i in 1..5 loop
      w := split_part(x, '|', i + 1);
      continue when w = '';
      perform _m5j.crit('H5-' || replace(split_part(x, '|', 1), ' ', '_') || '-' || replace(n[i], ' ', '_'), split_part(x, '|', 1) || ': ' || n[i] || ' is refused and changes nothing', format($q$
declare o text := %1$L; w text := %2$L; want text := %3$L; e uuid; f uuid; at timestamptz := _m5j.ist(1, 11, 0); v text; d text; a uuid;
begin
  if o = 'after nine in the evening' then at := _m5j.ist(1, 21, 0, 10); end if;
  e := _m5j.marked('failed, then hung up', 'h5', _m5j.ist(0, 11, 0));
  if w like 'press%%' and o <> 'a new number on file' then perform _m5j.failed('h5k', 'h5', at - interval '30 seconds'); end if;
  if o = 'the job is paused' then update screening_v2.ashby_job_mappings set status = 'paused' where id = _m5j.id('map', 'h5');
  elsif o = 'the consent on file was withdrawn' then
    insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
    select candidate_id, 'withdrawn', consents, version, _m5j.ist(1, 8, 0) from screening_v2.consent_records where candidate_id = _m5j.id('cand', 'h5');
  elsif o = 'the application ended' then update screening_v2.ashby_application_links set lifecycle = 'cancelled' where id = _m5j.id('link', 'h5');
  elsif o in ('called today on another application', 'on the phone for another application') then
    f := _m5j.mk('h5f', 'eligible', null, null, _m5j.id('cand', 'h5'));
    if o = 'called today on another application' then a := _m5j.dial(f, _m5j.ist(1, 9, 30)); perform _m5j.ev(a, 'call.no_answer', _m5j.ist(1, 9, 31));
    else a := _m5j.dial(f, at - interval '20 seconds'); end if;
  elsif o = 'not diallable in the end' then
    d := pg_get_functiondef('screening_v2.phone_due_row_dialable(uuid,timestamptz)'::regprocedure);
    execute format('create or replace function screening_v2.phone_due_row_dialable(%%s) returns boolean language sql stable as %%L',
      pg_get_function_arguments('screening_v2.phone_due_row_dialable(uuid,timestamptz)'::regprocedure), 'select false');
  end if;
  if o = 'a new number on file' then
    if w like 'press%%' then
      perform _m5j.failed('h5n', 'h5', at - interval '30 seconds');
      update screening_v2.candidates set phone_e164 = _m5j.num(4711) where id = _m5j.id('cand', 'h5');
      perform _m5j.put('before', _m5j.img(e));
      v := _m5j.key('h5n', '1', _m5j.phone('h5'), at) ->> 'outcome';
    else
      perform _m5j.thread(e, at - interval '1 hour');
      update screening_v2.candidates set phone_e164 = _m5j.num(4711) where id = _m5j.id('cand', 'h5');
      v := _m5j.ask(w, 'h5', e, at);
    end if;
  elsif w like 'press%%' then
    perform _m5j.put('before', _m5j.img(e));
    v := _m5j.key('h5k', '1', _m5j.phone('h5'), at) ->> 'outcome';
  else
    v := _m5j.ask(w, 'h5', e, at);
  end if;
  perform _m5j.eq('the answer', want, v);
  perform _m5j.kept('refused', e);
  perform _m5j.ok('still marked', (_m5j.e(e)).inbound_only, 'expected true, actual false');
  -- the obstacle goes away: a refused key or tap is forgotten
  if w in ('press after a failed bridge', 'tap', 'chat booking') and o not in ('a new number on file') then
    if o = 'the job is paused' then update screening_v2.ashby_job_mappings set status = 'enabled' where id = _m5j.id('map', 'h5');
    elsif o = 'the consent on file was withdrawn' then
      delete from screening_v2.consent_records where candidate_id = _m5j.id('cand', 'h5') and status = 'withdrawn';
    elsif d is not null then execute d;
    elsif f is not null then
      update screening_v2.phone_call_attempts set state = 'abandoned', abandon_reason = 'infra_deferred', ended_at = at + interval '1 minute', lease_token = null, lease_owner = null where engagement_id = f and ended_at is null;
      update screening_v2.phone_engagements set state = 'cancelled', terminal_at = at + interval '1 minute' where id = f;
    end if;
    perform _m5j.silent('later', _m5j.id('cand', 'h5'), at);
  end if;
end $q$, split_part(x, '|', 1), n[i], w));
    end loop;
  end loop;
end;
$$;

select _m5j.crit('H5-bookings', 'every refused booking on a marked screening leaves it marked and unchanged', $q$
declare e uuid; t timestamptz := _m5j.ist(1, 11, 0); g jsonb; s text; r jsonb; x record; i integer := 0;
begin
  e := _m5j.marked('failed', 'h5', t);
  g := _m5j.img(e);
  foreach s in array array['hr_manual', 'candidate_voice', 'candidate_whatsapp'] loop
    for x in select * from (values
        ('in the past', t - interval '1 hour', interval '15 minutes', 'slot_in_past'), ('at ten in the evening', _m5j.ist(1, 22, 0), interval '15 minutes', 'window_closed'),
        ('five minutes long', t + interval '2 hours', interval '5 minutes', 'slot_duration_invalid'), ('inside the two minutes', t + interval '90 seconds', interval '15 minutes', 'slot_not_yet_eligible')) q(l, b, d, w) loop
      r := screening_v2.schedule_phone_appointment(e, x.b, x.b + x.d, s, null, null, t + interval '20 seconds');
      perform _m5j.eq(s || ' ' || x.l, x.w, r ->> 'status');
      perform _m5j.same(s || ' ' || x.l || ': unchanged', g, _m5j.img(e));
    end loop;
  end loop;
end $q$);
select _m5j.crit('H5-other_round_requests', 'a faulty request for another round leaves the marked screening alone', $q$
declare e uuid; t timestamptz := _m5j.ist(1, 11, 0); g jsonb; c uuid := _m5j.id('cand', 'h5'); a uuid := '00000000-0000-4000-8000-0000000000ad';
begin
  e := _m5j.marked('failed', 'h5', _m5j.ist(0, 11, 0)); g := _m5j.img(e);
  perform _m5j.eq('a reason we do not have', 'invalid_reason', screening_v2.request_phone_rescreen(c, 'x', 'h5a', 'hr_manual', a, t) ->> 'status');
  perform _m5j.eq('no id', 'invalid_request_id', screening_v2.request_phone_rescreen(c, 'candidate_requested', '', 'hr_manual', a, t) ->> 'status');
  perform _m5j.eq('nobody asks', 'actor_required', screening_v2.request_phone_rescreen(c, 'candidate_requested', 'h5a', 'hr_manual', null, t) ->> 'status');
  perform _m5j.eq('a source we do not have', 'invalid_source', screening_v2.request_phone_rescreen(c, 'candidate_requested', 'h5a', 'candidate', a, t) ->> 'status');
  perform _m5j.same('unchanged', g, _m5j.img(e));
end $q$);
select _m5j.crit('H5-during_the_call', 'while the person is on the line nothing else is honoured', $q$
declare x jsonb; e uuid; t timestamptz := _m5j.ist(0, 11, 0); w text; k text;
begin
  foreach k in array array['N', 'E'] loop
    t := t + interval '15 minutes'; x := _m5j.start(k, 'h5' || k, t - interval '30 seconds'); e := (x ->> 'eng')::uuid;
    foreach w in array array['tap=in_call', 'call-now=waiting_in_call', 'booking by the team=attempt_in_flight', 'booking on WhatsApp=attempt_in_flight', 'chat booking=book_take_in_call'] loop
      perform _m5j.eq(k || ' ' || w, split_part(w, '=', 2), _m5j.ask(split_part(w, '=', 1), 'h5' || k, e, t));
      perform _m5j.kept(k || ' ' || w, e);
    end loop;
    perform screening_v2.end_phone_inbound_attempt_for_call(_m5j.call('h5' || k), 'deadline', t + interval '30 seconds');
  end loop;
end $q$);
select _m5j.crit('H5-no_question_is_sent', 'WhatsApp never asks a marked screening, and asks the same one once it is ordinary', $q$
declare e uuid; f uuid; t timestamptz := _m5j.ist(1, 11, 0); r jsonb; g jsonb;
begin
  perform _m5j.wa_plan_on(); perform _m5j.next_is_cold();
  e := _m5j.marked('failed', 'h5', _m5j.ist(0, 11, 0)); perform _m5j.cold_lane('h5');
  f := _m5j.marked('failed', 'h5w', _m5j.ist(0, 11, 0));
  g := _m5j.img(e);
  r := screening_v2.whatsapp_plan(t, 200, 15, 25);
  perform _m5j.eq('cold and warm', '0/0', concat_ws('/', r ->> 'cold_queued', r ->> 'warm_queued'));
  perform _m5j.eq('messages', '0', (select count(*)::text from screening_v2.whatsapp_messages where engagement_id in (e, f)));
  perform _m5j.same('the screening', g, _m5j.img(e));
  update screening_v2.phone_engagements set inbound_only = false where id in (e, f);
  r := screening_v2.whatsapp_plan(t + interval '1 minute', 200, 15, 25);
  perform _m5j.eq('fixture: ordinary, cold is asked', '1', r ->> 'cold_queued');
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- H6. An honoured request.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare w text;
begin
  foreach w in array _m5j.ways() loop
    perform _m5j.crit('H6-' || replace(w, ' ', '_'), 'closed out nine days ago, one failed bridge, then ' || w || ': an ordinary screening, called when promised', format($q$
declare w text := %1$L; e uuid; at timestamptz := _m5j.ist(1, 11, 0); v text; p jsonb; g jsonb; n jsonb; lo timestamptz; hi timestamptz; u timestamptz;
begin
  e := _m5j.marked(case when w = 'press' then 'failed, then hung up' else 'failed' end, 'h6', _m5j.ist(0, 11, 0));
  v := _m5j.ask(w, 'h6', e, at); g := _m5j.mem('before'); n := _m5j.img(e);
  perform _m5j.eq('honoured', _m5j.yes(w), v);
  perform _m5j.same('only the mark, its reason and the request itself change', g, n, case
    when w like '%%booking%%' then array['inbound_only', 'version', 'updated_at', 'state_reason', 'state', 'its bookings']
    when w = 'call-now' then array['inbound_only', 'version', 'updated_at', 'state_reason', 'call_now_at']
    when w = 'tap' then array['inbound_only', 'version', 'updated_at', 'state_reason', 'next_eligible_at']
    else array['inbound_only', 'version', 'updated_at', 'state_reason'] end);
  perform _m5j.ok('no new wait, at most the 20 seconds after the request', w like 'press after%%' or coalesce((_m5j.e(e)).next_eligible_at, at) <= at + interval '20 seconds', 'actual ' || (_m5j.e(e)).next_eligible_at);
  perform _m5j.eq('no longer marked', 'false', (_m5j.e(e)).inbound_only::text);
  perform _m5j.eq('state', case when w like '%%booking%%' then 'scheduled' else 'eligible' end, (_m5j.e(e)).state);
  perform _m5j.ok('the reason of the mark is gone', coalesce((_m5j.e(e)).state_reason, '-') not like 'inbound%%', 'actual ' || coalesce((_m5j.e(e)).state_reason, '-'));
  lo := case when w like '%%booking%%' then at + interval '4 hours' when w = 'press after a failed bridge' then at + interval '95 seconds' else at end;
  hi := lo + interval '6 minutes';
  p := _m5j.play(e, at + interval '1 second', at + interval '5 hours', 'no answer');
  perform _m5j.eq('calls', '1', p ->> 'n');
  u := (to_char(at, 'YYYY-MM-') || left(p ->> 'when', 11) || '+00')::timestamptz;
  perform _m5j.ok('when', u between lo and hi, format('expected between %%s and %%s, actual %%s', lo, hi, u));
  perform _m5j.eq('its one unanswered call closes it', 'abandoned_no_answer', (_m5j.e(e)).state);
end $q$, w));
  end loop;
end;
$$;

select _m5j.crit('H6-another_round_in_detail', 'the open round is converted: the answer, the audit row, no second request row, the next time kept', $q$
declare e uuid; o uuid; t timestamptz := _m5j.ist(1, 11, 0); r jsonb; g screening_v2.phone_engagements%rowtype; n integer; c integer;
begin
  o := _m5j.id('eng', 'h6');
  e := _m5j.marked('failed, then hung up', 'h6', t - interval '1 hour');
  g := _m5j.e(e);
  select count(*) into n from screening_v2.phone_rescreen_requests where application_link_id = g.application_link_id;
  r := _m5j.again(e, 'h6r', t);
  perform _m5j.same('the answer', jsonb_build_object('status', 'ok', 'engagement_id', e, 'cycle_number', 2, 'predecessor_engagement_id', o, 'prerequisite_status', 'eligible'), r);
  perform _m5j.eq('the next time is kept', g.next_eligible_at::text, (_m5j.e(e)).next_eligible_at::text);
  perform _m5j.eq('no new request row', n::text, (select count(*)::text from screening_v2.phone_rescreen_requests where application_link_id = g.application_link_id));
  perform _m5j.eq('no new round', '2', (select count(*)::text from screening_v2.phone_engagements where application_link_id = g.application_link_id));
  perform _m5j.eq('one audit row that says so', '1', (select count(*)::text from screening_v2.audit_events where action = 'phone_rescreen_requested' and target_id = e::text and metadata ->> 'converted_inbound_only' = 'true'));
  perform _m5j.eq('the same request again', 'active_cycle', _m5j.again(e, 'h6r', t + interval '1 minute') ->> 'status');
  perform _m5j.eq('not called before the time', 'none', _m5j.lists(e, t + interval '1 minute'));
  perform _m5j.eq('called at it', 'due', _m5j.lists(e, g.next_eligible_at + interval '1 second'));
end $q$);
select _m5j.crit('H6-voice_confirmation', 'a time asked for on the call that opened the screening: confirmed, called then, once', $q$
declare x jsonb; e uuid; t timestamptz := _m5j.ist(0, 11, 0); r jsonb; p jsonb; k text;
begin
  foreach k in array array['N', 'S'] loop
    x := _m5j.start(k, 'h6' || k, t); e := (x ->> 'eng')::uuid;
    perform _m5j.answered(x, t + interval '4 seconds'); perform _m5j.ev((x ->> 'att')::uuid, 'classify.human', t + interval '6 seconds');
    r := _m5j.voice((x ->> 'att')::uuid, _m5j.ist(1, 16, 0), t + interval '1 minute');
    perform _m5j.eq(k || ': confirmed', 'ok', r ->> 'status');
    perform _m5j.ok(k || ': not marked', not (_m5j.e(e)).inbound_only, 'expected false, actual true');
    perform _m5j.eq(k || ': one live booking', '1', (select count(*)::text from screening_v2.phone_appointments where engagement_id = e and status in ('scheduled', 'confirmed')));
    p := _m5j.play(e, t + interval '2 minutes', _m5j.ist(1, 17, 0), 'hangs up');
    perform _m5j.eq(k || ': one call, in the slot', '1/' || to_char(_m5j.ist(1, 16, 0), 'DD HH24'), (p ->> 'n') || '/' || left(p ->> 'when', 5));
  end loop;
end $q$);
select _m5j.crit('H6-key_late_in_the_wait', 'key 1 near the end of the two minutes: never earlier than 20 seconds after the key', $q$
declare e uuid; t timestamptz := _m5j.ist(1, 11, 0); s integer; i integer := 0; v text; g timestamptz;
begin
  foreach s in array array[20, 100, 118] loop
    i := i + 1;
    e := _m5j.marked('failed', 'h6' || i, _m5j.ist(0, 11, 0));
    perform _m5j.failed('h6k' || i, 'h6' || i, t); g := t + interval '5 seconds';
    v := _m5j.key('h6k' || i, '1', _m5j.phone('h6' || i), g + s * interval '1 second') ->> 'outcome';
    perform _m5j.eq(s || ' s after the greeting', 'stamped', v);
    perform _m5j.eq(s || ' s: no call before', 'none', _m5j.lists(e, greatest(g + interval '119 seconds', g + (s + 19) * interval '1 second')));
    perform _m5j.ok(s || ' s: called right after', _m5j.lists(e, greatest(g + interval '121 seconds', g + (s + 21) * interval '1 second')) like '%callback%',
      'actual ' || _m5j.lists(e, greatest(g + interval '121 seconds', g + (s + 21) * interval '1 second')) || ' next ' || coalesce((_m5j.e(e)).next_eligible_at::text, '-'));
  end loop;
end $q$);
select _m5j.crit('H6-declined_then_failed_bridge', 'a call hung up early today, then a failed bridge, then key 1: called today as on the recorded line, not tomorrow', $q$
declare e uuid; t timestamptz := _m5j.ist(0, 11, 0);
begin
  e := _m5j.stage('declined today', 'h6', t);
  perform _m5j.failed('h6d', 'h6', t);
  perform _m5j.eq('honoured', 'stamped', _m5j.key('h6d', '1', _m5j.phone('h6'), t + interval '25 seconds') ->> 'outcome');
  perform _m5j.ok('called', _m5j.lists(e, t + interval '2 minutes 6 seconds') like '%callback%', 'actual ' || _m5j.lists(e, t + interval '2 minutes 6 seconds') || ' next ' || (_m5j.e(e)).next_eligible_at);
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- H7. The hang-up, the marked bridge, the lost bot, the report.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare k text;
begin
  foreach k in array array['E', 'Ef', 'Ep', 'Eh', 'A', 'S', 'R', 'W', 'N', 'O'] loop
    perform _m5j.crit('H7-hang_up-' || k, 'the caller leaves before the bot answers (' || k || '): put back exactly, and the call row says so', format($q$
declare x jsonb; t timestamptz := _m5j.ist(0, 11, 0); i screening_v2.phone_inbound_calls%%rowtype; g jsonb;
begin
  x := _m5j.start(%1$L, 'h7', t);
  update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
  perform _m5j.eq('answer', 'ok', screening_v2.phone_callback_hangup(_m5j.call('h7'), 6, t + interval '6 seconds'));
  perform _m5j.exact(x, t + interval '6 seconds', 'caller_left', 'hang-up', 'bot');
  i := _m5j.row('h7');
  perform _m5j.eq('the call row', concat_ws('/', 'caller_left', 'done', t + interval '6 seconds', '6'), concat_ws('/', i.outcome, i.step, i.ended_at, i.bill_seconds));
  g := _m5j.img((x ->> 'eng')::uuid) || jsonb_build_object('row', to_jsonb(i) - 'updated_at');
  perform screening_v2.phone_callback_hangup(_m5j.call('h7'), 9, t + interval '9 seconds');
  perform screening_v2.end_phone_inbound_attempt_for_call(_m5j.call('h7'), 'deadline', t + interval '10 seconds');
  perform screening_v2.phone_inbound_mark_bridged(p_call_uuid => _m5j.call('h7'));
  perform _m5j.eq('no key counts any more', 'stale', _m5j.key('h7', '1', _m5j.phone('h7'), t + interval '11 seconds') ->> 'status');
  perform _m5j.same('a second hang-up, a late end and a late mark change nothing', g, _m5j.img((x ->> 'eng')::uuid) || jsonb_build_object('row', to_jsonb(_m5j.row('h7')) - 'updated_at'));
end $q$, k));
  end loop;
end;
$$;
select _m5j.crit('H7-hang_up_after_the_failed_bridge', 'the bridge failed first, then the hang-up: end time and seconds are kept, the reason stays', $q$
declare x jsonb; t timestamptz := _m5j.ist(0, 11, 0); i screening_v2.phone_inbound_calls%rowtype; g jsonb; k text;
begin
  foreach k in array array['deadline', 'dial_failed', 'room_error'] loop
    x := _m5j.start('N', 'h7' || k, t);
    perform screening_v2.end_phone_inbound_attempt_for_call(_m5j.call('h7' || k), k, t + interval '5 seconds');
    g := _m5j.img((x ->> 'eng')::uuid);
    perform _m5j.eq(k || ': answer', 'ok', screening_v2.phone_callback_hangup(_m5j.call('h7' || k), 8, t + interval '8 seconds'));
    i := _m5j.row('h7' || k);
    perform _m5j.eq(k || ': the call row', concat_ws('/', 'no_key', 'done', t + interval '8 seconds', '8', k), concat_ws('/', i.outcome, i.step, i.ended_at, i.bill_seconds, i.bot_fallback));
    perform _m5j.same(k || ': the screening', g, _m5j.img((x ->> 'eng')::uuid));
  end loop;
end $q$);
select _m5j.crit('H7-hang_up_then_the_failed_bridge', 'the hang-up and the end of the failed bridge arrive together, hang-up first: end time and seconds stay', $q$
declare x jsonb; t timestamptz := _m5j.ist(0, 11, 0); i screening_v2.phone_inbound_calls%rowtype; r jsonb;
begin
  x := _m5j.start('N', 'h7', t);
  perform screening_v2.phone_callback_hangup(_m5j.call('h7'), 5, t + interval '5 seconds');
  r := screening_v2.end_phone_inbound_attempt_for_call(_m5j.call('h7'), 'deadline', t + interval '5 seconds');
  perform _m5j.eq('the end finds it over', 'already_ended', r ->> 'status');
  i := _m5j.row('h7');
  perform _m5j.eq('the call row', concat_ws('/', 'caller_left', 'done', t + interval '5 seconds', '5'), concat_ws('/', i.outcome, i.step, i.ended_at, i.bill_seconds));
end $q$);
select _m5j.crit('H7-hang_up_after_a_conversation', 'the bot talked: the hang-up says bridged, in both orders with the mark', $q$
declare x jsonb; t timestamptz := _m5j.ist(0, 11, 0); i screening_v2.phone_inbound_calls%rowtype; k text; g jsonb;
begin
  foreach k in array array['no mark', 'mark first', 'mark late'] loop
    x := _m5j.start('E', 'h7' || k, t);
    perform _m5j.converse(x, t + interval '4 seconds');
    if k = 'mark first' then
      perform _m5j.eq('marked', 'ok', screening_v2.phone_inbound_mark_bridged(p_call_uuid => _m5j.call('h7' || k)) ->> 'status');
      i := _m5j.row('h7' || k);
      perform _m5j.eq('the mark', 'bridged/done', concat_ws('/', i.outcome, i.step));
      perform _m5j.eq('no key counts', 'stale', _m5j.key('h7' || k, '9', _m5j.phone('h7' || k), t + interval '100 seconds') ->> 'status');
      perform screening_v2.phone_inbound_mark_bridged(p_call_uuid => _m5j.call('h7' || k));
    end if;
    g := _m5j.img((x ->> 'eng')::uuid);
    perform _m5j.eq(k || ': answer', 'ok', screening_v2.phone_callback_hangup(_m5j.call('h7' || k), 400, t + interval '400 seconds'));
    if k = 'mark late' then perform screening_v2.phone_inbound_mark_bridged(p_call_uuid => _m5j.call('h7' || k)); end if;
    i := _m5j.row('h7' || k);
    perform _m5j.eq(k || ': the call row', concat_ws('/', 'bridged', 'done', t + interval '400 seconds', '400'), concat_ws('/', i.outcome, i.step, i.ended_at, i.bill_seconds));
    perform _m5j.same(k || ': the hang-up leaves the screening to the events', g, _m5j.img((x ->> 'eng')::uuid));
    perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + interval '401 seconds', null, 'reconciliation');
    t := t + interval '15 minutes';
  end loop;
end $q$);
select _m5j.crit('H7-mark_refused', 'the mark is only for a call the bot answered', $q$
declare x jsonb; t timestamptz := _m5j.ist(0, 11, 0); g jsonb; r jsonb;
begin
  x := _m5j.start('E', 'h7', t); g := to_jsonb(_m5j.row('h7'));
  r := screening_v2.phone_inbound_mark_bridged(p_call_uuid => _m5j.call('h7'));
  perform _m5j.ok('before the bot answered', r ->> 'status' is distinct from 'ok', 'expected a refusal, actual ' || coalesce(r::text, 'null'));
  perform _m5j.same('and nothing changes', g, to_jsonb(_m5j.row('h7')));
  perform _m5j.ok('a call nobody knows', screening_v2.phone_inbound_mark_bridged(p_call_uuid => _m5j.call('h7-none')) ->> 'status' is distinct from 'ok');
  perform _m5j.mk('h7r', 'completed'); perform _m5j.ring('h7r', _m5j.phone('h7r'), t); g := to_jsonb(_m5j.row('h7r'));
  r := screening_v2.phone_inbound_mark_bridged(p_call_uuid => _m5j.call('h7r'));
  perform _m5j.ok('a call that heard the recorded message', r ->> 'status' is distinct from 'ok', 'actual ' || coalesce(r::text, 'null'));
  perform _m5j.same('and nothing changes', g, to_jsonb(_m5j.row('h7r')));
end $q$);

create function _m5j.lost(p_call text, p_at timestamptz) returns text language sql volatile as $$
  select screening_v2.phone_inbound_bot_lost(p_call_uuid => _m5j.call(p_call), p_now => p_at) ->> 'status';
$$;
select _m5j.crit('H7-lost_opt_out', 'the bot is lost after four minutes: 9 and 9 counts, for 180 seconds from then', $q$
declare x jsonb; t timestamptz := _m5j.ist(0, 11, 0); m interval := interval '1 minute'; k text; o text;
begin
  foreach k in array array['E', 'N'] loop
    foreach o in array array['the leave event first', 'the leave event last'] loop
      x := _m5j.start(k, 'h7' || k || left(md5(o), 3), t);
      perform _m5j.converse(x, t + interval '4 seconds');
      perform _m5j.eq('without it no key counts', 'stale', _m5j.key(x ->> 'tag', '9', _m5j.phone(x ->> 'tag'), t + 4 * m) ->> 'status');
      if o = 'the leave event first' then perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + 4 * m, null, 'reconciliation'); end if;
      perform _m5j.eq('the answer', 'ok', _m5j.lost(x ->> 'tag', t + 4 * m));
      perform _m5j.eq('the first 9', 'confirm9', _m5j.key(x ->> 'tag', '9', _m5j.phone(x ->> 'tag'), t + 4 * m + interval '170 seconds') ->> 'say');
      perform _m5j.eq('the second 9', 'opted_out', _m5j.key(x ->> 'tag', '9', _m5j.phone(x ->> 'tag'), t + 4 * m + interval '178 seconds') ->> 'outcome');
      if o = 'the leave event last' then perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + 8 * m, null, 'reconciliation'); end if;
      perform screening_v2.phone_callback_hangup(_m5j.call(x ->> 'tag'), 480, t + 8 * m);
      perform _m5j.eq('the hang-up keeps it', 'opted_out/480', concat_ws('/', (_m5j.row(x ->> 'tag')).outcome, (_m5j.row(x ->> 'tag')).bill_seconds));
      perform _m5j.never(k || ', ' || o, _m5j.id('cand', x ->> 'tag'), t + 8 * m);
    end loop;
  end loop;
end $q$);
select _m5j.crit('H7-lost_key_1', 'the bot is lost in the conversation, then key 1 (even twice, with the loss reported twice): the same calls as without the key', $q$
declare x jsonb; t timestamptz := _m5j.ist(0, 11, 0); m interval := interval '1 minute'; k text; o text; n jsonb; p jsonb; i integer := 0; v text := '';
begin
  foreach k in array array['E', 'N'] loop
    n := null;
    foreach o in array array['no key', 'event, key', 'key, event', 'event, key, lost, key'] loop
      i := i + 1;
      x := _m5j.start(k, 'h7x' || i, t);
      perform _m5j.converse(x, t + interval '4 seconds');
      if o like 'event%' or o = 'no key' then perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + 4 * m, null, 'reconciliation'); end if;
      perform _m5j.lost(x ->> 'tag', t + 4 * m);
      if o <> 'no key' then v := _m5j.key(x ->> 'tag', '1', _m5j.phone(x ->> 'tag'), t + 4 * m + interval '15 seconds') ->> 'outcome'; end if;
      if o like '%lost, key' then perform _m5j.lost(x ->> 'tag', t + 4 * m + interval '20 seconds'); perform _m5j.key(x ->> 'tag', '1', _m5j.phone(x ->> 'tag'), t + 4 * m + interval '25 seconds'); end if;
      if o = 'key, event' then perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + 4 * m + interval '20 seconds', null, 'reconciliation'); end if;
      p := _m5j.play((x ->> 'eng')::uuid, t + 4 * m + interval '30 seconds', t + 60 * m, 'hangs up');
      if n is null then n := p; perform _m5j.ok(k || ': fixture, a dropped conversation is called back', (p ->> 'n')::integer >= 1, p::text);
      else perform _m5j.eq(k || ', ' || o || ' (' || coalesce(v, 'null') || '): the calls', n ->> 'n', p ->> 'n'); end if;
    end loop;
  end loop;
end $q$);
select _m5j.crit('H7-lost_before_consent', 'the bot is lost before consent, then key 1: at most one call that day', $q$
declare x jsonb; t timestamptz := _m5j.ist(0, 11, 0); k text; o text; p jsonb; v text; i integer := 0; e uuid; c integer;
begin
  foreach k in array array['E', 'N', 'N after wrong person', 'O'] loop
    foreach o in array array['event, key', 'key, event'] loop
      i := i + 1;
      if k = 'N after wrong person' then
        e := _m5j.marked('wrong person', 'h7y' || i, t - interval '1 hour');
        x := _m5j.ring('h7y' || i || 'b', _m5j.phone('h7y' || i), t); x := jsonb_build_object('eng', e, 'att', x ->> 'attempt_id', 'tag', 'h7y' || i || 'b');
      else x := _m5j.start(k, 'h7y' || i, t); end if;
      e := (x ->> 'eng')::uuid;
      perform _m5j.answered(x, t + interval '4 seconds');
      if o = 'event, key' then perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + interval '30 seconds'); end if;
      perform _m5j.eq(k || ', ' || o || ': the loss', 'ok', _m5j.lost(x ->> 'tag', t + interval '30 seconds'));
      v := _m5j.key(x ->> 'tag', '1', _m5j.phone('h7y' || i), t + interval '45 seconds') ->> 'outcome';
      if o = 'key, event' then perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + interval '50 seconds'); end if;
      p := _m5j.play(e, t + interval '1 minute', _m5j.ist(1, 13, 0), 'hangs up'); c := (length(p ->> 'when') - length(replace(p ->> 'when', '14 ', ''))) / 3;
      if k in ('O', 'N after wrong person') then perform _m5j.eq(k || ', ' || o || ' (' || coalesce(v, 'null') || '): never called', '0', p ->> 'n');
      else perform _m5j.ok(k || ', ' || o || ' (' || coalesce(v, 'null') || '): at most one', c <= 1, 'expected 0 or 1, actual ' || p::text); end if;
      if k = 'E' then perform _m5j.ok(k || ', ' || o || ': an ordinary screening is still called, today or tomorrow', (p ->> 'n')::integer >= 1, 'actual ' || p::text); end if;
    end loop;
  end loop;
end $q$);
select _m5j.crit('H7-lost_refused', 'a lost bot is only reported for a call the bot had', $q$
declare t timestamptz := _m5j.ist(0, 11, 0); g jsonb;
begin
  perform _m5j.eq('a call nobody knows', 'not_found', _m5j.lost('h7-none', t));
  perform _m5j.on(); perform _m5j.mk('h7r', 'completed'); perform _m5j.ring('h7r', _m5j.phone('h7r'), t);
  perform _m5j.key('h7r', '5', _m5j.phone('h7r'), t + interval '9 seconds'); g := to_jsonb(_m5j.row('h7r'));
  perform _m5j.eq('a call that heard the recorded message', 'not_found', _m5j.lost('h7r', t + interval '1 minute'));
  perform _m5j.same('and its keys stay used', g, to_jsonb(_m5j.row('h7r')));
end $q$);
select _m5j.crit('H7-keys_after_a_late_failed_bridge', 'the 180 seconds of the keys run from the greeting, not from the ring', $q$
declare x jsonb; t timestamptz := _m5j.ist(0, 11, 0);
begin
  x := _m5j.start('E', 'h7', t);
  perform screening_v2.end_phone_inbound_attempt_for_call(_m5j.call('h7'), 'dial_failed', t + interval '50 seconds');
  perform _m5j.eq('179 s after the greeting', 'confirm9', _m5j.key('h7', '9', _m5j.phone('h7'), t + interval '229 seconds') ->> 'say');
  perform _m5j.eq('180 s after it', 'stale', _m5j.key('h7', '9', _m5j.phone('h7'), t + interval '230 seconds') ->> 'status');
end $q$);
select _m5j.crit('H7-two_people_on_the_number', 'two open screenings on one number, failed bridge: key 1 acts on the one the call was put on', $q$
declare e uuid; f uuid; t timestamptz := _m5j.ist(0, 11, 0); r jsonb;
begin
  e := _m5j.mk('h7a'); f := _m5j.mk('h7b', 'eligible', null, null, _m5j.id('cand', 'h7a'));
  r := _m5j.failed('h7', 'h7a', t);
  perform _m5j.eq('honoured', 'stamped', _m5j.key('h7', '1', _m5j.phone('h7a'), t + interval '25 seconds') ->> 'outcome');
  perform _m5j.eq('the one it was put on', r ->> 'engagement_id', (_m5j.row('h7')).callback_engagement_id::text);
end $q$);
select _m5j.crit('H7-report', 'the day report counts the bridged calls and the callers who left', $q$
declare t timestamptz := _m5j.ist(0, 11, 0); x jsonb; r jsonb; i integer; o jsonb;
begin
  for i in 1..3 loop
    x := _m5j.start('E', 'h7p' || i, t + i * interval '1 minute');
    if i < 3 then perform _m5j.converse(x, t + i * interval '1 minute' + interval '4 seconds'); end if;
    perform screening_v2.phone_callback_hangup(_m5j.call('h7p' || i), 30 * i, t + i * interval '1 minute' + interval '40 seconds');
    if i < 3 then perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + i * interval '1 minute' + interval '41 seconds', null, 'reconciliation'); end if;
  end loop;
  perform _m5j.failed('h7p4', 'h7p3', t + interval '9 minutes'); perform screening_v2.phone_callback_hangup(_m5j.call('h7p4'), 20, t + interval '10 minutes');
  r := screening_v2.phone_callback_report(date '2032-04-14', date '2032-04-14');
  o := r -> 'days' -> 0;
  perform _m5j.eq('calls, bridged, left, no key, seconds', '4/2/1/1/200', concat_ws('/', o ->> 'calls', o -> 'outcomes' ->> 'bridged', o -> 'outcomes' ->> 'caller_left', o -> 'outcomes' ->> 'no_key', o ->> 'bill_seconds'));
  perform _m5j.eq('every call is counted under one outcome', o ->> 'calls', (select sum(v::integer)::text from jsonb_each_text(o -> 'outcomes') z(k, v)));
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- H8. Who may call them.
-- ═════════════════════════════════════════════════════════════════════
select _m5j.crit('H8-grants', 'only the server may call the functions; they run with a fixed search path', $q$
declare n text; r record; c integer;
begin
  foreach n in array array['phone_callback_hangup', 'phone_callback_digits', 'phone_callback_report', 'schedule_phone_appointment', 'request_phone_rescreen',
                           'partner_press_call_now', 'whatsapp_tap_press', 'whatsapp_plan', 'confirm_candidate_voice_callback', 'phone_inbound_mark_bridged', 'phone_inbound_bot_lost'] loop
    c := 0;
    for r in select p.oid::regprocedure::text f, p.prosecdef d, coalesce(array_to_string(p.proconfig, ','), '') s from pg_proc p where p.pronamespace = 'screening_v2'::regnamespace and p.proname = n loop
      c := c + 1;
      perform _m5j.eq(n || ': who', 'service_role', (select coalesce(string_agg(x, ',' order by x), 'nobody') from unnest(array['anon', 'authenticated', 'service_role']) x where has_function_privilege(x, r.f, 'execute')));
      perform _m5j.ok(n || ': definer with a fixed path', r.d and r.s like '%search_path=pg_catalog%', r.d || ' ' || r.s);
    end loop;
    perform _m5j.eq(n || ': one version only', '1', c::text);
  end loop;
end $q$);
select _m5j.crit('H8-nonsense', 'missing arguments write nothing', $q$
declare t timestamptz := _m5j.ist(0, 11, 0); g jsonb;
begin
  perform _m5j.failed('h8', (select 'h8' from _m5j.mk('h8')), t); g := to_jsonb(_m5j.row('h8'));
  perform _m5j.ok('mark, no call', coalesce(screening_v2.phone_inbound_mark_bridged(p_call_uuid => null) ->> 'status', '-') <> 'ok');
  perform _m5j.ok('lost, no call', coalesce(screening_v2.phone_inbound_bot_lost(p_call_uuid => null, p_now => t) ->> 'status', '-') <> 'ok');
  perform _m5j.ok('lost, no time', coalesce(screening_v2.phone_inbound_bot_lost(p_call_uuid => _m5j.call('h8'), p_now => null) ->> 'status', '-') <> 'ok');
  perform _m5j.ok('lost, endless time', coalesce(screening_v2.phone_inbound_bot_lost(p_call_uuid => _m5j.call('h8'), p_now => 'infinity') ->> 'status', '-') <> 'ok');
  perform _m5j.same('the call row', g, to_jsonb(_m5j.row('h8')));
end $q$);

-- Consent on a call of theirs makes an old waiting time void; what that must not change.
select _m5j.crit('H3-dropped_with_a_waiting_time', 'the person consents on a call of theirs and the line drops: called back within minutes, also when a waiting time stood before the call', $q$
declare e uuid; x jsonb; k text; t timestamptz := _m5j.ist(0, 11, 0); p jsonb;
begin
  foreach k in array array['E', 'Ef', 'N'] loop
    if k = 'N' then e := _m5j.marked('hung up, then consent', 'h3n', t); t := t + interval '10 minutes';
    else
      x := _m5j.start(k, 'h3' || k, t); e := (x ->> 'eng')::uuid;
      perform _m5j.converse(x, t + interval '4 seconds');
      perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + interval '3 minutes', null, 'reconciliation');
    end if;
    p := _m5j.play(e, t + interval '3 minutes', t + interval '14 minutes', 'no answer');
    perform _m5j.ok(k || ': called back', (p ->> 'n')::integer >= 1, 'expected a call within 11 minutes, actual ' || p::text || ' ' || (_m5j.e(e)).state || ' next ' || coalesce((_m5j.e(e)).next_eligible_at::text, '-'));
    t := t + interval '20 minutes';
  end loop;
end $q$);
select _m5j.crit('H6-key_after_the_wait', 'key 1 after the two minutes: never earlier than 20 seconds after the key', $q$
declare e uuid; t timestamptz := _m5j.ist(1, 11, 0);
begin
  e := _m5j.marked('failed', 'h6', _m5j.ist(0, 11, 0));
  perform _m5j.failed('h6k', 'h6', t);
  perform _m5j.eq('honoured', 'stamped', _m5j.key('h6k', '1', _m5j.phone('h6'), t + interval '175 seconds') ->> 'outcome');
  perform _m5j.eq('no call 19 seconds later', 'none', _m5j.lists(e, t + interval '194 seconds'));
  perform _m5j.ok('called right after', _m5j.lists(e, t + interval '196 seconds') like '%callback%', 'actual ' || _m5j.lists(e, t + interval '196 seconds'));
end $q$);
select _m5j.crit('H6-consent_leaves_the_rest', 'a waiting time stood before the call, the person consents: a drop after nine, "call me later", a person on the list, a call that ends before consent stay as they are', $q$
declare e uuid; x jsonb; k text; o text; t timestamptz; p jsonb; r jsonb; g jsonb; c uuid;
begin
  -- Ef: held until later today. N: marked, an earlier call of theirs today left tomorrow nine o'clock.
  foreach k in array array['Ef', 'N'] loop
    foreach o in array array['after nine', 'later'] loop
      t := case when o = 'after nine' then _m5j.ist(0, 20, 55) else _m5j.ist(0, 12, 0) end;
      if k = 'N' then
        e := _m5j.marked('hung up', 'h6' || o || k, t - interval '10 minutes');
        r := _m5j.ring('h6b' || o || k, _m5j.phone('h6' || o || k), t);
        x := jsonb_build_object('eng', e, 'att', r ->> 'attempt_id', 'tag', 'h6b' || o || k, 'epoch', r -> 'epoch');
      else x := _m5j.start(k, 'h6' || o || k, t); e := (x ->> 'eng')::uuid; end if;
      perform _m5j.converse(x, t + interval '4 seconds');
      if o = 'later' then
        perform _m5j.ev((x ->> 'att')::uuid, 'callback.deferred_in_call', t + interval '3 minutes');
        perform _m5j.eq(k || ', ' || o || ': waits for the next morning', 'eligible/' || _m5j.ist(1, 9, 0), (_m5j.e(e)).state || '/' || (_m5j.e(e)).next_eligible_at);
      else
        perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + interval '7 minutes', null, 'reconciliation');
        perform _m5j.eq(k || ', ' || o || ': a slot at nine in the morning', 'scheduled/window_closed/' || _m5j.ist(1, 9, 0), concat_ws('/', (_m5j.e(e)).state, (_m5j.e(e)).state_reason,
          (select string_agg(a.starts_at::text, ',') from screening_v2.phone_appointments a where a.engagement_id = e and a.status = 'scheduled')));
      end if;
      p := _m5j.play(e, t + interval '7 minutes', _m5j.ist(1, 8, 59), 'hangs up');
      perform _m5j.eq(k || ', ' || o || ': no call before the morning', '0', p ->> 'n');
      p := _m5j.play(e, _m5j.ist(1, 9, 0), _m5j.ist(1, 9, 14), 'hangs up');
      perform _m5j.ok(k || ', ' || o || ': called at nine', p ->> 'when' like to_char(_m5j.ist(1, 9, 0), 'DD HH24:MI') || '%', 'actual ' || p::text);
    end loop;
  end loop;
  -- somebody on the do-not-call list calls, consents, and the line drops
  t := _m5j.ist(1, 11, 0);
  e := _m5j.marked('optout, then hung up, then consent', 'h6o', t); c := (_m5j.e(e)).candidate_id;
  perform _m5j.ok('on the list: still marked', (_m5j.e(e)).inbound_only, 'expected true, actual false');
  perform _m5j.silent('on the list', c, t + interval '24 minutes');
  -- no consent: the waiting time from before the call stays
  t := _m5j.ist(1, 13, 0);
  x := _m5j.start('Ef', 'h6n', t); g := x -> 'next';
  perform _m5j.answered(x, t + interval '4 seconds');
  perform _m5j.ev((x ->> 'att')::uuid, 'sip.participant_left', t + interval '30 seconds');
  perform _m5j.ok('no consent: not earlier than before the call', (_m5j.e((x ->> 'eng')::uuid)).next_eligible_at >= (x ->> 'next')::timestamptz, format('before %s, after %s', x ->> 'next', (_m5j.e((x ->> 'eng')::uuid)).next_eligible_at));
end $q$);
-- ═════════════════════════════════════════════════════════════════════
-- Result: one line per group, every failure in full, one error at the end.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare r record; v_bad integer;
begin
  for r in select * from _m5j.result where status <> 'pass' order by ord loop
    raise notice E'm065_pr1b_indep % %: %\n%', upper(r.status), r.crit, r.title, r.detail;
  end loop;
  for r in select grp, count(*) c, count(*) filter (where status = 'pass') p, sum(n) n from _m5j.result group by grp order by grp loop
    raise notice 'm065_pr1b_indep %: % of % criteria passed, % checks', r.grp, r.p, r.c, r.n;
  end loop;
  select count(*) into v_bad from _m5j.result where status <> 'pass';
  if v_bad > 0 then
    raise exception 'm065_pr1b_indep: % criteria FAILED: %', v_bad, (select string_agg(crit, ', ' order by ord) from _m5j.result where status <> 'pass');
  end if;
end;
$$;

rollback;
