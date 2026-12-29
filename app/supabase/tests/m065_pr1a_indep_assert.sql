-- =====================================================================
-- Independent assertions for 0256: a candidate can call our number back and be screened by the phone bot.
-- Written from the promise only (the design's state table and admission rules), before reading the
-- migration or its author's tests. Every check name says what was promised; a failure prints expected
-- and actual. Run against the complete migration chain, in ONE transaction that is rolled back.
--
-- CI / LOCAL ONLY. Inside its own rolled-back transaction this file clears the dialler halt, parks every
-- waiting engagement it did not create and replaces the server hook to play "busy". Never on production.
--
-- Groups (first part of every criterion id):
--   G1  outbound is unchanged with every switch off: scripted outbound calls are played and every answer
--       and every row is compared with lines recorded from a database that stops at 0254
--   G2  do-not-call: nobody on the list ever becomes diallable because of an inbound call
--   G3  an inbound call never uses up an outbound call; the screening is put back column by column
--   G4  every row of the state table for an inbound attempt
--   G5  who may be screened and who hears the recorded message instead
--   G6  races, as far as one session can show them
--   G7  defaults: inbound is off after the migration and every new function refuses
--
-- Every criterion runs in its own subtransaction and is always undone, so they are independent. Every call
-- carries an explicit time (pinned days in 2032); the clock is never read. No phone number appears here:
-- numbers are built from parts.
-- =====================================================================
\set ON_ERROR_STOP on
set client_min_messages = notice;

begin;

-- 0258 gave this hook its real body; these cases are about everything but the server.
create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz)
  returns boolean language sql security definer set search_path = pg_catalog, screening_v2 as $f$ select true $f$;
set local timezone = 'UTC';

create schema _m5i;
create table _m5i.cfg (k text primary key, v text);
create table _m5i.fx (tag text primary key, eng uuid not null, cand uuid not null, link uuid not null,
                      map uuid not null, phone text not null);
create table _m5i.seq (n integer not null);
insert into _m5i.seq values (0);
create table _m5i.chk (ord bigserial, label text not null, pass boolean not null, detail text);
create table _m5i.result (ord bigserial, crit text primary key, grp text not null, title text not null,
                          status text not null, n integer not null default 0, detail text);
create table _m5i.golden (scene text not null, ord integer not null, line text not null, primary key (scene, ord));

-- One check: recorded, never raised, so one failure does not hide the next.
create function _m5i.ok(p_label text, p_cond boolean, p_detail text default '')
returns void language sql as $$
  insert into _m5i.chk (label, pass, detail) values (p_label, p_cond is true, p_detail);
$$;
create function _m5i.eq(p_label text, p_expected text, p_actual text)
returns void language sql as $$
  insert into _m5i.chk (label, pass, detail)
  values (p_label, p_expected is not distinct from p_actual,
          format('expected [%s] actual [%s]', coalesce(p_expected, 'null'), coalesce(p_actual, 'null')));
$$;
-- Two row images: every key outside p_except must be equal; the detail names each different column.
create function _m5i.same(p_label text, p_expected jsonb, p_actual jsonb, p_except text[] default '{}')
returns void language sql as $$
  with d as (
    select k, p_expected -> k as e, p_actual -> k as a
      from (select jsonb_object_keys(p_expected) as k union select jsonb_object_keys(p_actual)) x
     where k <> all (p_except) and (p_expected -> k) is distinct from (p_actual -> k))
  insert into _m5i.chk (label, pass, detail)
  select p_label, count(*) = 0 and p_expected is not null and p_actual is not null,
         coalesce(string_agg(format('%s: expected [%s] actual [%s]', k, e, a), '; ' order by k), 'image missing')
    from d;
$$;

-- One criterion: runs p_body and ALWAYS undoes what it wrote; the checks travel out in the exception text.
create function _m5i.crit(p_crit text, p_title text, p_body text)
returns void language plpgsql as $$
declare
  v_j jsonb; v_state text; v_msg text; v_ctx text; v_fail text;
begin
  begin
    execute 'do ' || quote_literal(p_body);
    select coalesce(jsonb_agg(jsonb_build_object('l', label, 'p', pass, 'd', detail) order by ord), '[]') into v_j
      from _m5i.chk;
    raise exception using errcode = 'M5IOK', message = v_j::text;
  exception
    when sqlstate 'M5IOK' then
      v_j := sqlerrm::jsonb;
      select string_agg('    ' || (x ->> 'l') || ': ' || (x ->> 'd'), E'\n') into v_fail
        from jsonb_array_elements(v_j) x where not (x ->> 'p')::boolean;
      insert into _m5i.result (crit, grp, title, status, n, detail)
      values (p_crit, split_part(p_crit, '-', 1), p_title,
              case when jsonb_array_length(v_j) = 0 then 'error' when v_fail is null then 'pass' else 'fail' end,
              jsonb_array_length(v_j), coalesce(v_fail, case when jsonb_array_length(v_j) = 0 then 'no check ran' end));
    when others then
      get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text, v_ctx = pg_exception_context;
      insert into _m5i.result (crit, grp, title, status, detail)
      values (p_crit, split_part(p_crit, '-', 1), p_title, 'error', '    ' || v_state || ': ' || v_msg || E'\n' || left(v_ctx, 700));
  end;
end;
$$;

-- Runs p_sql (returning jsonb) and rolls everything it wrote back; answers its result.
create function _m5i.dry(p_sql text)
returns jsonb language plpgsql as $$
declare r jsonb;
begin
  begin
    execute p_sql into r;
    raise exception using errcode = 'M5IDR', message = coalesce(r, 'null'::jsonb)::text;
  exception when sqlstate 'M5IDR' then
    return sqlerrm::jsonb;
  end;
end;
$$;

-- D + p_day at hh:mi:ss IST. D is a pinned far day that carries nothing else.
create function _m5i.ist(p_day integer, p_hh integer, p_mi integer, p_ss double precision default 0)
returns timestamptz language sql stable as $$
  select ((date '2032-04-14' + p_day) + make_time(p_hh, p_mi, p_ss)) at time zone 'Asia/Kolkata';
$$;
-- Built numbers. The first form is a candidate's, the second one of our lines.
create function _m5i.num(p_n integer) returns text language sql immutable as $$
  select '+91' || '62' || lpad((41000000 + p_n)::text, 8, '0');
$$;
create function _m5i.line() returns text language sql immutable as $$
  select '+91' || '80' || lpad('65', 8, '0');
$$;
create function _m5i.id(p_what text, p_tag text) returns uuid language sql immutable as $$
  select md5('m065i:' || p_what || ':' || p_tag)::uuid;
$$;

-- One prepared engagement: candidate with a granted consent record, enabled mapping, link with a ready
-- import, engagement. p_cand: the same person on a second application. p_phone: a second record on the same
-- number. p_map_of: reuse the mapping (the job) of an earlier tag.
create function _m5i.mk(p_tag text, p_state text default 'eligible', p_next timestamptz default null,
                        p_reason text default null, p_cand uuid default null, p_phone text default null,
                        p_map_of text default null, p_terminal timestamptz default null)
returns uuid language plpgsql as $$
declare
  v_role uuid := (select v::uuid from _m5i.cfg where k = 'role');
  v_req  screening_v2.consent_type[] := (select v::screening_v2.consent_type[] from _m5i.cfg where k = 'required');
  v_n    integer;
  v_cand uuid := p_cand;
  v_phone text;
  v_job  text := 'm065i-' || coalesce(p_map_of, p_tag) || '-job';
  v_map  uuid := _m5i.id('map', coalesce(p_map_of, p_tag));
  v_link uuid := _m5i.id('link', p_tag);
  v_eng  uuid := _m5i.id('eng', p_tag);
  s      text;
begin
  update _m5i.seq set n = n + 1 returning n into v_n;
  if v_cand is null then
    v_cand := _m5i.id('cand', p_tag);
    -- The number comes from the tag, so a rolled-back twin rebuilds the same one.
    v_phone := coalesce(p_phone, _m5i.num(('x' || substr(md5(p_tag), 1, 6))::bit(24)::integer));
    insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
    values (v_cand, v_role, 'm065i ' || p_tag, 'm065i-' || p_tag || '@example.test', v_phone, true);
    insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
    values (v_cand, 'granted', v_req, '2031-01-01.1', _m5i.ist(-90, 9, 0));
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
     intake_type, submitted_at, updated_at)
  values (v_link, 'm065i-' || p_tag || '-app', v_job, v_map, repeat('h', 64), v_cand, 'resume_parsing',
          _m5i.ist(-20, 9, 0), _m5i.ist(-20, 9, 0));
  foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v_link, s, null, null, null, null);
  end loop;
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, consent_record_id, state, state_reason, next_eligible_at, terminal_at, created_at, updated_at)
  values (v_eng, v_link, v_cand, v_role,
          case when p_state <> 'pending_prereqs' then (select c.id from screening_v2.consent_records c where c.candidate_id = v_cand and c.status = 'granted' order by c.created_at desc limit 1) end, p_state, p_reason, p_next,
          case when p_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
               then coalesce(p_terminal, _m5i.ist(-1, 12, 0)) end,
          _m5i.ist(-20, 9, 0) + v_n * interval '1 minute', _m5i.ist(-20, 9, 0) + v_n * interval '1 minute');
  insert into _m5i.fx values (p_tag, v_eng, v_cand, v_link, v_map, v_phone);
  return v_eng;
end;
$$;

create function _m5i.e(p_eng uuid) returns screening_v2.phone_engagements language sql volatile as $$
  select e.* from screening_v2.phone_engagements e where e.id = p_eng;
$$;
create function _m5i.a(p_att uuid) returns screening_v2.phone_call_attempts language sql volatile as $$
  select a.* from screening_v2.phone_call_attempts a where a.id = p_att;
$$;
create function _m5i.ei(p_eng uuid) returns jsonb language sql volatile as $$
  select to_jsonb(e) from screening_v2.phone_engagements e where e.id = p_eng;
$$;
create function _m5i.phone(p_tag text) returns text language sql volatile as $$
  select phone from _m5i.fx where tag = p_tag;
$$;

-- The kind the due pass offers.
create function _m5i.kind(p_eng uuid) returns text language sql volatile as $$
  select case state when 'reconnecting' then 'reconnect' when 'scheduled' then 'scheduled'
                    else case when no_answer_attempts > 0 then 'no_answer_retry' else 'initial' end end
    from screening_v2.phone_engagements where id = p_eng;
$$;
create function _m5i.admit(p_eng uuid, p_at timestamptz, p_kind text default null) returns jsonb language sql volatile as $$
  select screening_v2.admit_phone_attempt(p_eng, coalesce(p_kind, _m5i.kind(p_eng)), 'm065i', 900, p_at);
$$;
-- What admission would answer, rolled back.
create function _m5i.would(p_eng uuid, p_at timestamptz, p_kind text default null) returns text language sql volatile as $$
  select _m5i.dry(format('select _m5i.admit(%L::uuid, %L::timestamptz, %L)', p_eng, p_at, p_kind)) ->> 'status';
$$;
-- A real dial: admission at p_at, the dial stamp one second later.
create function _m5i.dial(p_eng uuid, p_at timestamptz) returns uuid language plpgsql as $$
declare r jsonb; v uuid; s text;
begin
  r := _m5i.admit(p_eng, p_at);
  if r ->> 'status' is distinct from 'ok' then
    raise exception 'm065_indep fixture: admission of % at % refused: %', p_eng, p_at, r;
  end if;
  v := (r ->> 'attempt_id')::uuid;
  s := screening_v2.stamp_phone_attempt_dial(v, (r ->> 'lease_token')::uuid, null, p_at + interval '1 second');
  if s is distinct from 'stamped' then raise exception 'm065_indep fixture: stamp answered %', s; end if;
  return v;
end;
$$;
-- One event. A provider source needs an id; the worker's internal posts mint their own.
create function _m5i.ev(p_att uuid, p_type text, p_at timestamptz, p_meta jsonb default null,
                        p_src text default 'internal', p_eng uuid default null)
returns jsonb language sql volatile as $$
  select screening_v2.apply_phone_event(p_src, p_type, p_att, p_eng,
    case when p_src in ('livekit_webhook', 'provider_callback', 'provider_poll')
         then 'm065i.' || replace(coalesce(p_att, p_eng)::text, '-', '') || '.' || p_type || '.'
              || (extract(epoch from p_at) * 1000)::bigint::text end,
    null, p_meta, p_at);
$$;
-- The live session a leg talks in, the way the runtime leaves it after consent: claims the engagement, has a plan.
create function _m5i.session(p_eng uuid, p_at timestamptz, p_status text default 'in_progress')
returns uuid language plpgsql as $$
declare v uuid := _m5i.id('ses', p_eng::text || p_at::text); g screening_v2.phone_engagements%rowtype;
begin
  g := _m5i.e(p_eng);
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
create function _m5i.bind(p_eng uuid, p_att uuid, p_ses uuid) returns void language sql volatile as $$
  update screening_v2.phone_call_attempts set session_id = p_ses where id = p_att;
  update screening_v2.phone_engagements set session_id = p_ses where id = p_eng;
  insert into screening_v2.phone_session_plans (session_id, engagement_id, source, question_count, questions)
  select p_ses, p_eng, 'default', 1, '[{"key":"k1","text":"Can you walk me through a recent project?","hint":null}]'::jsonb
   where not exists (select 1 from screening_v2.phone_session_plans where session_id = p_ses);
$$;
create function _m5i.score(p_ses uuid, p_at timestamptz) returns void language sql volatile as $$
  insert into screening_v2.assessments (session_id, candidate_id, recommendation, overall_score, source, scoring_status,
                                        evidence_grade, evidence_reason, provenance, created_at)
  select s.id, s.candidate_id, 'advance', 70, 'phone', 'complete', 'decision', 'complete_call',
         '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"m065i","timestamp":"2032-01-01T00:00:00Z"}'::jsonb,
         p_at
    from screening_v2.call_sessions s where s.id = p_ses;
$$;
-- A dial that is answered, consented and bound to a live session (engagement in_call). Answers the attempt.
create function _m5i.talk(p_eng uuid, p_at timestamptz) returns uuid language plpgsql as $$
declare v uuid; s uuid; r jsonb;
begin
  v := _m5i.dial(p_eng, p_at);
  perform _m5i.ev(v, 'call.answered', p_at + interval '8 seconds');
  perform _m5i.ev(v, 'classify.human', p_at + interval '12 seconds');
  r := _m5i.ev(v, 'disclosure.delivered', p_at + interval '30 seconds');
  if r ->> 'engagement_state' is distinct from 'in_call' then
    raise exception 'm065_indep fixture: consent answered %', r;
  end if;
  s := coalesce((_m5i.e(p_eng)).session_id, _m5i.session(p_eng, p_at));
  perform _m5i.bind(p_eng, v, s);
  return v;
end;
$$;
create function _m5i.book(p_eng uuid, p_start timestamptz, p_at timestamptz, p_ver integer default null) returns jsonb language sql volatile as $$
  select screening_v2.schedule_phone_appointment(p_eng, p_start, p_start + interval '15 minutes', 'candidate_voice', null, p_ver, p_at);
$$;

-- The five SQL dial lists, and the two row rules behind them.
create function _m5i.due(p_eng uuid, p_now timestamptz) returns boolean language sql volatile as $$
  select exists (select 1 from screening_v2.list_phone_due(p_now, 200, 120, null, false) d where d.id = p_eng);
$$;
create function _m5i.lists(p_eng uuid, p_now timestamptz) returns text language sql volatile as $$
  select coalesce(nullif(concat_ws(',',
    case when exists (select 1 from screening_v2.list_phone_due(p_now, 200, 120, null, false) d where d.id = p_eng) then 'due' end,
    case when exists (select 1 from screening_v2.list_phone_call_now_due(p_now, 50, 120, false) d where d.id = p_eng) then 'call_now' end,
    case when exists (select 1 from screening_v2.list_phone_wa_tap_due(p_now, 50, 120, false) d where d.id = p_eng) then 'tap' end,
    case when exists (select 1 from screening_v2.list_phone_callback_due(p_now, 50, 120, false) d where d.id = p_eng) then 'callback' end,
    case when exists (select 1 from screening_v2.list_phone_wa_book_due(p_now, 50, 120, false) d where d.id = p_eng) then 'booked' end), ''), 'none');
$$;
create function _m5i.rules(p_limit integer, p_slot boolean) returns void language sql as $$
  update screening_v2.phone_dial_rules
     set reject_limit = p_limit, reject_ring_seconds = 18, reject_talk_seconds = 13, retry_slot_on = p_slot where id;
$$;
create function _m5i.quiet_others() returns void language sql as $$
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'test', terminal_at = _m5i.ist(-30, 9, 0)
   where terminal_at is null and id not in (select eng from _m5i.fx);
$$;

do $$
declare v_role uuid; v_req screening_v2.consent_type[];
begin
  insert into screening_v2.roles (id, title) values (_m5i.id('role', '1'), 'm065i phone screening role') returning id into v_role;
  select required_consents into v_req from screening_v2.consent_templates where is_active order by updated_at desc, id desc limit 1;
  if v_req is null or cardinality(v_req) < 1 then
    raise exception 'm065_indep fixture: no active consent template with required consents';
  end if;
  insert into _m5i.cfg values ('role', v_role::text), ('required', v_req::text);
  insert into screening_v2.phone_control (control_key) values ('default') on conflict (control_key) do nothing;
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
  update screening_v2.phone_test_gates set consumed_at = now() where consumed_at is null;
  update screening_v2.whatsapp_control set warm_on = false, cold_on = false, tests_on = false, tap_on = false, book_on = false
   where control_key = 'default';
  update screening_v2.phone_routing_control set cold_on = false, warm_on = false where control_key = 'default';
  insert into screening_v2.phone_caller_lines (id, label, number_sha256, livekit_trunk_id, state, rented_on)
  values (_m5i.id('line', '1'), '0065', screening_v2.sha256_hex(_m5i.line()), 'ST_m065i_1', 'active', date '2032-02-25');
  perform _m5i.rules(0, false);
  -- The full run comes here after files that commit their rows. A live call or a live booking of theirs would be
  -- collected by a sweep of a scene and counted in its answer, so both are closed here, on an old day.
  update screening_v2.phone_call_attempts
     set state = 'abandoned', ended_at = greatest(admitted_at, _m5i.ist(-30, 9, 0)),
         lease_token = null, lease_owner = null, lease_expires_at = null
   where state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
     and engagement_id not in (select eng from _m5i.fx);
  update screening_v2.phone_appointments
     set status = 'cancelled', cancel_reason = 'test', updated_at = _m5i.ist(-30, 9, 0)
   where status in ('scheduled', 'confirmed') and engagement_id not in (select eng from _m5i.fx);
  perform _m5i.quiet_others();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- G1 scripts. Each scene plays outbound calls with the functions that exist at 0254 and writes one line per
-- step: the function's answer, then the engagement. At the end every attempt, event, appointment, session,
-- do-not-call and audit row is written out. Ids become <id>, the transaction's own clock becomes <now>, and
-- only the columns of 0254 are shown.
-- ═════════════════════════════════════════════════════════════════════
create table _m5i.trace (scene text not null, ord integer not null, line text not null, primary key (scene, ord));

create function _m5i.norm(p text) returns text language sql stable as $$
  select replace(regexp_replace(replace(p, to_jsonb(now()) #>> '{}', '<now>'),
           '[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}', '<id>', 'g'), '+00:00', 'Z');
$$;
create function _m5i.w(p_scene text, p_line text) returns void language sql volatile as $$
  insert into _m5i.trace select p_scene, coalesce(max(ord), 0) + 1, _m5i.norm(p_line) from _m5i.trace where scene = p_scene;
$$;
-- One step: what was asked, what came back, the engagement after it.
create function _m5i.st(p_scene text, p_eng uuid, p_step text, p_answer text) returns void language plpgsql as $$
declare g screening_v2.phone_engagements%rowtype;
begin
  g := _m5i.e(p_eng);
  perform _m5i.w(p_scene, format('%s -> %s | %s/%s next %s last %s no_answer %s/%s provider %s reconnects %s epoch %s ended %s',
    p_step, p_answer, g.state, coalesce(g.state_reason, '-'), coalesce(to_char(g.next_eligible_at, 'DD HH24:MI:SS'), '-'),
    coalesce(to_char(g.last_attempt_at, 'DD HH24:MI:SS'), '-'), g.no_answer_attempts, g.no_answer_limit, g.provider_failures,
    g.reconnects_used, g.epoch, coalesce(to_char(g.terminal_at, 'DD HH24:MI:SS'), '-')));
end;
$$;
create function _m5i.js(p jsonb) returns text language sql immutable as $$
  select jsonb_strip_nulls(p - 'event_id' - 'lease_token')::text;
$$;
create function _m5i.cols(p jsonb, p_keys text[]) returns text language sql immutable as $$
  select coalesce(string_agg(k || '=' || (p ->> k), ' ' order by o), '')
    from unnest(p_keys) with ordinality as x(k, o) where p ->> k is not null;
$$;
create function _m5i.rows(p_scene text, p_cands uuid[]) returns void language plpgsql as $$
declare l text;
begin
  for l in
    select 'attempt ' || _m5i.cols(to_jsonb(a), array['attempt_seq','kind','state','outcome_class','abandon_reason','rejection',
             'requested_by','epoch','ist_date','ist_day_seq','prior_engagement_state','admitted_at','dial_started_at','answered_at',
             'ended_at','lease_owner','lease_expires_at','session_id'])
      from screening_v2.phone_call_attempts a join screening_v2.phone_engagements e on e.id = a.engagement_id
     where e.candidate_id = any (p_cands) order by a.admitted_at, a.attempt_seq, a.engagement_id
  loop perform _m5i.w(p_scene, l); end loop;
  for l in
    select 'event ' || _m5i.cols(to_jsonb(v), array['source','event_type','received_at','applied','ignored_reason','epoch'])
      from screening_v2.phone_call_events v join screening_v2.phone_engagements e on e.id = v.engagement_id
     where e.candidate_id = any (p_cands) order by v.received_at, v.event_type, v.engagement_id
  loop perform _m5i.w(p_scene, l); end loop;
  for l in
    select 'appointment ' || _m5i.cols(to_jsonb(p), array['starts_at','ends_at','status','source','version','cancel_reason','updated_at'])
      from screening_v2.phone_appointments p join screening_v2.phone_engagements e on e.id = p.engagement_id
     where e.candidate_id = any (p_cands) order by p.starts_at, p.created_at, p.status
  loop perform _m5i.w(p_scene, l); end loop;
  for l in
    select 'session ' || _m5i.cols(to_jsonb(s), array['status','terminal_reason','ended_at'])
      from screening_v2.call_sessions s where s.candidate_id = any (p_cands) order by s.started_at, s.id
  loop perform _m5i.w(p_scene, l); end loop;
  for l in
    select 'do-not-call ' || _m5i.cols(to_jsonb(x), array['reason','source','created_at'])
      from screening_v2.phone_suppressions x
     where x.candidate_id = any (p_cands) or x.phone_sha256 in
           (select screening_v2.sha256_hex(c.phone_e164) from screening_v2.candidates c where c.id = any (p_cands))
     order by x.created_at, x.reason
  loop perform _m5i.w(p_scene, l); end loop;
  for l in
    select 'audit ' || u.action || ' ' || u.result || ' ' || jsonb_strip_nulls(u.metadata)::text
      from screening_v2.audit_events u
     where u.target_id in (select e.id::text from screening_v2.phone_engagements e where e.candidate_id = any (p_cands))
        or u.target_id in (select a.id::text from screening_v2.phone_call_attempts a
                             join screening_v2.phone_engagements e on e.id = a.engagement_id where e.candidate_id = any (p_cands))
     order by u.action, _m5i.norm(u.metadata::text)
  loop perform _m5i.w(p_scene, l); end loop;
end;
$$;

create function _m5i.scene(p text) returns void language plpgsql as $$
declare
  e uuid; f uuid; a uuid; b uuid; s uuid; r jsonb; c uuid[];
  t timestamptz := _m5i.ist(0, 11, 0);
  u timestamptz;
  v text;
  -- one event, one line
  m interval := interval '1 minute';
begin
  if p = 'consent' then
    e := _m5i.mk('g1-consent');
    perform _m5i.st(p, e, 'due list at 11:00', _m5i.lists(e, t));
    a := _m5i.dial(e, t);
    perform _m5i.st(p, e, 'dial', 'ok');
    perform _m5i.st(p, e, 'due list while dialing', _m5i.lists(e, t + interval '5 seconds'));
    perform _m5i.st(p, e, 'originate_accepted', _m5i.js(_m5i.ev(a, 'sip.participant_joined', t + interval '6 seconds')));
    perform _m5i.st(p, e, 'answered', _m5i.js(_m5i.ev(a, 'call.answered', t + interval '8 seconds')));
    perform _m5i.st(p, e, 'human', _m5i.js(_m5i.ev(a, 'classify.human', t + interval '12 seconds')));
    s := _m5i.session(e, t, 'waiting');
    r := screening_v2.consent_and_start_phone_assessment(a, s, 0, t + interval '30 seconds');
    perform _m5i.st(p, e, 'consent and start', _m5i.js(r));
    perform _m5i.st(p, e, 'consent again', _m5i.js(_m5i.ev(a, 'disclosure.delivered', t + interval '40 seconds')));
    perform _m5i.score(s, t + 9 * m);
    perform _m5i.st(p, e, 'completed', _m5i.js(_m5i.ev(a, 'assessment.completed', t + 10 * m)));
    perform _m5i.st(p, e, 'late hang-up', _m5i.js(_m5i.ev(a, 'sip.participant_left', t + 11 * m, null, 'reconciliation')));
    perform _m5i.st(p, e, 'admission afterwards', _m5i.would(e, _m5i.ist(1, 11, 0), 'initial'));

  elsif p = 'no-answer-and-three-calls' then
    e := _m5i.mk('g1-noans');
    a := _m5i.dial(e, t);
    perform _m5i.st(p, e, 'no answer', _m5i.js(_m5i.ev(a, 'sip.originate_timeout', t + interval '40 seconds')));
    perform _m5i.st(p, e, 'same-day sweep too early', _m5i.js(screening_v2.sweep_phone_same_day_retry(25, t + interval '4 hours')));
    perform _m5i.st(p, e, 'admission while waiting', _m5i.would(e, t + interval '4 hours'));
    perform _m5i.st(p, e, 'same-day sweep', _m5i.js(screening_v2.sweep_phone_same_day_retry(25, t + interval '5 hours')));
    perform _m5i.st(p, e, 'due list', _m5i.lists(e, t + interval '5 hours'));
    a := _m5i.dial(e, t + interval '5 hours');
    perform _m5i.st(p, e, 'second no answer', _m5i.js(_m5i.ev(a, 'call.no_answer', t + interval '5 hours 40 seconds')));
    perform _m5i.st(p, e, 'day roll', _m5i.js(screening_v2.sweep_phone_day_rolled(25, _m5i.ist(1, 9, 1))));
    perform _m5i.st(p, e, 'due list next day', _m5i.lists(e, _m5i.ist(1, 9, 2)));
    a := _m5i.dial(e, _m5i.ist(1, 9, 5));
    perform _m5i.st(p, e, 'third no answer', _m5i.js(_m5i.ev(a, 'call.no_answer', _m5i.ist(1, 9, 6))));
    perform _m5i.st(p, e, 'reached dials', screening_v2.phone_engagement_reached_dials(e)::text);
    perform _m5i.st(p, e, 'admission afterwards', _m5i.would(e, _m5i.ist(2, 11, 0), 'initial'));

  elsif p = 'three-answered-calls' then
    e := _m5i.mk('g1-three');
    for i in 0..3 loop
      u := _m5i.ist(i, 11, 0);
      v := _m5i.would(e, u);
      perform _m5i.st(p, e, 'day ' || i || ' lists ' || _m5i.lists(e, u), v);
      exit when v is distinct from 'ok';
      a := _m5i.dial(e, u);
      perform _m5i.ev(a, 'call.answered', u + interval '9 seconds');
      perform _m5i.st(p, e, 'day ' || i || ' hang-up before consent', _m5i.js(_m5i.ev(a, 'sip.participant_left', u + interval '25 seconds')));
      perform _m5i.st(p, e, 'day ' || i || ' reached dials', screening_v2.phone_engagement_reached_dials(e)::text);
    end loop;

  elsif p = 'busy-and-voicemail' then
    e := _m5i.mk('g1-busy');
    a := _m5i.dial(e, t);
    perform _m5i.st(p, e, 'busy', _m5i.js(_m5i.ev(a, 'sip.originate_rejected_busy', t + interval '4 seconds')));
    perform _m5i.st(p, e, 'busy again', _m5i.js(_m5i.ev(a, 'sip.originate_rejected_busy', t + interval '4 seconds')));
    perform screening_v2.sweep_phone_same_day_retry(25, t + interval '5 hours');
    a := _m5i.dial(e, t + interval '5 hours');
    perform _m5i.ev(a, 'call.answered', t + interval '5 hours 6 seconds');
    perform _m5i.st(p, e, 'voicemail', _m5i.js(_m5i.ev(a, 'classify.machine', t + interval '5 hours 10 seconds')));
    f := _m5i.mk('g1-prov');
    a := _m5i.dial(f, t);
    perform _m5i.st(p, f, 'provider error', _m5i.js(_m5i.ev(a, 'sip.originate_rejected_transport', t + interval '4 seconds')));
    u := greatest((_m5i.e(f)).next_eligible_at, t + m);
    perform _m5i.st(p, f, 'admission after it', _m5i.would(f, u));
    f := _m5i.mk('g1-infra');
    a := _m5i.dial(f, t);
    perform _m5i.st(p, f, 'our side failed', _m5i.js(screening_v2.abandon_phone_attempt_infra(a, 300, t + interval '5 seconds')));
    perform _m5i.st(p, f, 'reached dials', screening_v2.phone_engagement_reached_dials(f)::text);

  elsif p = 'call-back-asked' then
    e := _m5i.mk('g1-back');
    a := _m5i.dial(e, t);
    perform _m5i.ev(a, 'call.answered', t + interval '8 seconds');
    perform _m5i.st(p, e, 'asked before consent', _m5i.js(_m5i.ev(a, 'candidate.deferred_pre_disclosure', t + interval '20 seconds')));
    perform _m5i.st(p, e, 'due the same day', _m5i.lists(e, t + interval '6 hours'));
    perform _m5i.st(p, e, 'identity mismatch release', _m5i.js(screening_v2.release_ashby_number_after_identity_mismatch(a, t + interval '21 seconds')));
    u := _m5i.ist(1, 11, 0);
    perform _m5i.st(p, e, 'due the next day', _m5i.lists(e, u));
    a := _m5i.talk(e, u);
    perform _m5i.st(p, e, 'asked after consent', _m5i.js(_m5i.ev(a, 'callback.deferred_in_call', u + 3 * m)));
    u := _m5i.ist(2, 11, 0);
    perform _m5i.st(p, e, 'due the day after', _m5i.lists(e, u));

  elsif p = 'reconnect' then
    e := _m5i.mk('g1-recon');
    a := _m5i.talk(e, t);
    s := (_m5i.e(e)).session_id;
    perform _m5i.st(p, e, 'drop', _m5i.js(_m5i.ev(a, 'sip.participant_left', t + 3 * m, null, 'reconciliation')));
    perform _m5i.st(p, e, 'due at once', _m5i.lists(e, t + 3 * m + interval '10 seconds'));
    perform _m5i.st(p, e, 'due after the back-off', _m5i.lists(e, t + 6 * m));
    a := _m5i.dial(e, t + 6 * m);
    perform _m5i.ev(a, 'call.answered', t + 6 * m + interval '8 seconds');
    perform _m5i.bind(e, a, s);
    perform _m5i.st(p, e, 'resumed', _m5i.js(_m5i.ev(a, 'consent.resumed', t + 6 * m + interval '12 seconds')));
    perform _m5i.st(p, e, 'second drop', _m5i.js(_m5i.ev(a, 'sip.participant_left', t + 8 * m, null, 'reconciliation')));
    a := _m5i.dial(e, t + 12 * m);
    perform _m5i.ev(a, 'call.answered', t + 12 * m + interval '8 seconds');
    perform _m5i.st(p, e, 'drop before resume', _m5i.js(_m5i.ev(a, 'sip.participant_left', t + 13 * m)));
    a := _m5i.dial(e, t + 17 * m);
    perform _m5i.st(p, e, 'reconnect not answered', _m5i.js(_m5i.ev(a, 'sip.originate_timeout', t + 18 * m)));
    f := _m5i.mk('g1-late');
    a := _m5i.talk(f, _m5i.ist(0, 20, 50));
    perform _m5i.st(p, f, 'drop at 21:05', _m5i.js(_m5i.ev(a, 'sip.participant_left', _m5i.ist(0, 21, 5), null, 'reconciliation')));
    perform _m5i.st(p, f, 'due at 21:06', _m5i.lists(f, _m5i.ist(0, 21, 6)));
    perform _m5i.st(p, f, 'due next morning', _m5i.lists(f, _m5i.ist(1, 9, 3)));
    a := _m5i.dial(f, _m5i.ist(1, 9, 3));
    perform _m5i.st(p, f, 'morning dial', 'ok');
    perform _m5i.st(p, f, 'aborted', _m5i.js(_m5i.ev(a, 'assessment.aborted', _m5i.ist(1, 9, 5))));
    e := _m5i.mk('g1-abort');
    a := _m5i.talk(e, t);
    perform _m5i.st(p, e, 'aborted in the call', _m5i.js(_m5i.ev(a, 'assessment.aborted', t + 5 * m)));

  elsif p = 'booked-call' then
    e := _m5i.mk('g1-book');
    perform _m5i.st(p, e, 'book 14:00', _m5i.js(_m5i.book(e, _m5i.ist(0, 14, 0), t)));
    perform _m5i.st(p, e, 'book again without a version', _m5i.js(_m5i.book(e, _m5i.ist(0, 15, 0), t + m)));
    perform _m5i.st(p, e, 'due at 13:59', _m5i.lists(e, _m5i.ist(0, 13, 59)));
    perform _m5i.st(p, e, 'due at 14:01', _m5i.lists(e, _m5i.ist(0, 14, 1)));
    a := _m5i.dial(e, _m5i.ist(0, 14, 1));
    perform _m5i.st(p, e, 'dialled', 'ok');
    perform _m5i.st(p, e, 'no answer', _m5i.js(_m5i.ev(a, 'sip.originate_timeout', _m5i.ist(0, 14, 2))));
    f := _m5i.mk('g1-book2');
    perform _m5i.book(f, _m5i.ist(0, 14, 0), t);
    perform _m5i.st(p, f, 'slot missed', _m5i.js(screening_v2.expire_phone_appointments(900, 50, _m5i.ist(0, 21, 1))));
    f := _m5i.mk('g1-book3');
    perform _m5i.book(f, _m5i.ist(0, 14, 0), t);
    perform _m5i.st(p, f, 'cancelled by the recruiter', _m5i.js(_m5i.ev(null, 'hr.cancelled', t + m, null, 'internal', f)));

  elsif p = 'retry-spread' then
    perform _m5i.rules(0, true);
    e := _m5i.mk('g1-slot');
    a := _m5i.dial(e, t);
    perform _m5i.ev(a, 'sip.originate_timeout', t + interval '40 seconds');
    perform screening_v2.sweep_phone_day_rolled(25, _m5i.ist(1, 9, 1));
    u := screening_v2.phone_retry_slot_at(e, _m5i.ist(1, 9, 1));
    perform _m5i.st(p, e, 'slot of the next day', to_char(u, 'DD HH24:MI'));
    perform _m5i.st(p, e, 'due before the slot', _m5i.lists(e, u - m));
    perform _m5i.st(p, e, 'due in the slot', _m5i.lists(e, u));
    perform _m5i.st(p, e, 'held ids', ((screening_v2.phone_retry_slot_held_ids(u - m, array[e]) -> 'held') = jsonb_build_array(e))::text);
    perform _m5i.rules(0, false);

  elsif p = 'rejections' then
    perform _m5i.rules(2, false);
    e := _m5i.mk('g1-rej');
    a := _m5i.dial(e, t);
    perform _m5i.st(p, e, 'declined', _m5i.js(_m5i.ev(a, 'sip.originate_rejected_busy', t + interval '8 seconds')));
    perform _m5i.st(p, e, 'the same day', _m5i.would(e, t + interval '5 hours'));
    u := _m5i.ist(1, 11, 0);
    perform _m5i.st(p, e, 'day roll', _m5i.js(screening_v2.sweep_phone_day_rolled(25, _m5i.ist(1, 0, 5))));
    a := _m5i.dial(e, u);
    perform _m5i.ev(a, 'call.answered', u + interval '7 seconds');
    perform _m5i.st(p, e, 'early hang-up', _m5i.js(_m5i.ev(a, 'sip.participant_left', u + interval '10 seconds')));
    perform _m5i.rules(0, false);

  elsif p = 'late-events' then
    -- every event that names yesterday's ended dial while today's dial is on; each on a screening of its own
    foreach v in array array['disclosure.delivered', 'disclosure.refused', 'classify.human', 'classify.machine', 'sip.participant_joined',
        'sip.originate_accepted', 'sip.originate_rejected_busy', 'sip.originate_timeout', 'sip.originate_rejected_transport',
        'candidate.wrong_number', 'consent.failed', 'candidate.opt_out', 'sip.participant_left', 'candidate.deferred_pre_disclosure'] loop
      e := _m5i.mk('g1-le' || v);
      a := _m5i.dial(e, _m5i.ist(-1, 11, 0));
      perform _m5i.ev(a, 'call.answered', _m5i.ist(-1, 11, 0, 9));
      perform _m5i.ev(a, 'candidate.deferred_pre_disclosure', _m5i.ist(-1, 11, 0, 30));
      perform _m5i.dial(e, t);
      begin
        r := _m5i.ev(a, v, t + interval '4 seconds');
      exception when unique_violation then
        r := jsonb_build_object('refused by the database', sqlstate);
      end;
      perform _m5i.st(p, e, 'late ' || v, _m5i.js(r));
      update screening_v2.phone_call_attempts set state = 'abandoned', ended_at = t + m, lease_token = null, lease_owner = null
       where engagement_id = e and ended_at is null;
    end loop;

  elsif p = 'opt-outs' then
    e := _m5i.mk('g1-opt1');
    a := _m5i.dial(e, t);
    perform _m5i.ev(a, 'call.answered', t + interval '8 seconds');
    perform _m5i.st(p, e, 'opt-out before consent', _m5i.js(_m5i.ev(a, 'candidate.opt_out', t + interval '15 seconds')));
    perform _m5i.st(p, e, 'again', _m5i.js(_m5i.ev(a, 'candidate.opt_out', t + interval '16 seconds')));
    f := _m5i.mk('g1-opt2');
    a := _m5i.talk(f, t);
    perform _m5i.st(p, f, 'opt-out after consent', _m5i.js(_m5i.ev(a, 'candidate.opt_out', t + 4 * m)));
    e := _m5i.mk('g1-opt3');
    a := _m5i.dial(e, t);
    perform _m5i.ev(a, 'call.answered', t + interval '8 seconds');
    perform _m5i.st(p, e, 'recording refused', _m5i.js(_m5i.ev(a, 'disclosure.refused', t + interval '25 seconds')));
    f := _m5i.mk('g1-opt4');
    a := _m5i.dial(f, t);
    perform _m5i.ev(a, 'call.answered', t + interval '8 seconds');
    perform _m5i.st(p, f, 'wrong number', _m5i.js(_m5i.ev(a, 'candidate.wrong_number', t + interval '25 seconds')));
    e := _m5i.mk('g1-opt5');
    a := _m5i.talk(e, t);
    perform _m5i.st(p, e, 'not interested', _m5i.js(_m5i.ev(a, 'candidate.not_interested', t + 2 * m)));
    f := _m5i.mk('g1-opt6');
    a := _m5i.dial(f, t);
    perform _m5i.ev(a, 'call.answered', t + interval '8 seconds');
    perform _m5i.st(p, f, 'consent turn failed', _m5i.js(_m5i.ev(a, 'consent.failed', t + interval '25 seconds')));
    f := _m5i.mk('g1-opt7');
    a := _m5i.talk(f, t);
    perform _m5i.st(p, f, 'wrong number after consent', _m5i.js(_m5i.ev(a, 'candidate.wrong_number', t + 2 * m)));

  elsif p = 'lost-worker' then
    e := _m5i.mk('g1-lease1');
    a := _m5i.dial(e, t);
    perform _m5i.st(p, e, 'lease still held', _m5i.js(screening_v2.reclaim_phone_attempt_leases(50, t + 14 * m)));
    perform _m5i.st(p, e, 'lease lost unanswered', _m5i.js(screening_v2.reclaim_phone_attempt_leases(50, t + 15 * m)));
    perform _m5i.st(p, e, 'reached dials', screening_v2.phone_engagement_reached_dials(e)::text);
    e := _m5i.mk('g1-lease2');
    a := _m5i.dial(e, t);
    perform _m5i.ev(a, 'call.answered', t + interval '8 seconds');
    perform _m5i.st(p, e, 'lease lost after answer', _m5i.js(screening_v2.reclaim_phone_attempt_leases(50, t + 18 * m)));
    e := _m5i.mk('g1-lease3');
    perform _m5i.book(e, _m5i.ist(0, 14, 0), t);
    a := _m5i.dial(e, _m5i.ist(0, 14, 1));
    perform _m5i.st(p, e, 'booked, lease lost', _m5i.js(screening_v2.reclaim_phone_attempt_leases(50, _m5i.ist(0, 14, 17))));

  elsif p = 'two-screenings-one-person' then
    e := _m5i.mk('g1-two1');
    f := _m5i.mk('g1-two2', 'eligible', null, null, _m5i.id('cand', 'g1-two1'));
    perform _m5i.st(p, e, 'due, first', _m5i.lists(e, t));
    perform _m5i.st(p, f, 'due, second', _m5i.lists(f, t));
    a := _m5i.dial(e, t);
    perform _m5i.st(p, f, 'second while the first is on the line', _m5i.would(f, t + interval '5 seconds') || ' ' || _m5i.lists(f, t + interval '5 seconds'));
    perform _m5i.ev(a, 'sip.originate_timeout', t + interval '40 seconds');
    perform _m5i.st(p, f, 'second after the first', _m5i.would(f, t + 2 * m) || ' ' || _m5i.lists(f, t + 2 * m));
    perform _m5i.st(p, f, 'second the next day', _m5i.would(f, _m5i.ist(1, 11, 0)) || ' ' || _m5i.lists(f, _m5i.ist(1, 11, 0)));

  elsif p = 'call-back-line' then
    e := _m5i.mk('g1-line');
    a := _m5i.dial(e, t);
    perform _m5i.ev(a, 'sip.originate_timeout', t + interval '40 seconds');
    v := _m5i.id('call', 'g1-line')::text;
    u := t + 5 * m;
    perform _m5i.st(p, e, 'rings back', _m5i.js(screening_v2.phone_callback_answer(v, _m5i.phone('g1-line'), _m5i.line(), u)));
    perform _m5i.st(p, e, 'delivered twice', _m5i.js(screening_v2.phone_callback_answer(v, _m5i.phone('g1-line'), _m5i.line(), u + interval '3 seconds')));
    perform _m5i.st(p, e, 'presses 1', _m5i.js(screening_v2.phone_callback_digits(v, '1', _m5i.phone('g1-line'), u + interval '20 seconds')));
    perform _m5i.st(p, e, 'hangs up', screening_v2.phone_callback_hangup(v, 25, u + interval '25 seconds'));
    perform _m5i.st(p, e, 'lists', _m5i.lists(e, u + m));
    perform _m5i.st(p, e, 'dialled', _m5i.would(e, u + m));
    v := _m5i.id('call', 'g1-line2')::text;
    perform _m5i.st(p, e, 'rings again', _m5i.js(screening_v2.phone_callback_answer(v, _m5i.phone('g1-line'), _m5i.line(), u + interval '3 minutes')));
    perform _m5i.st(p, e, 'presses 9', _m5i.js(screening_v2.phone_callback_digits(v, '9', _m5i.phone('g1-line'), u + interval '3 minutes 9 seconds')));
    perform _m5i.st(p, e, 'presses 9 again', _m5i.js(screening_v2.phone_callback_digits(v, '9', _m5i.phone('g1-line'), u + interval '3 minutes 15 seconds')));
    perform _m5i.st(p, e, 'lists after it', _m5i.lists(e, _m5i.ist(1, 11, 0)));
    for r in select to_jsonb(i) from screening_v2.phone_inbound_calls i where i.plivo_call_uuid in (_m5i.id('call', 'g1-line')::text, v) order by i.created_at loop
      perform _m5i.w(p, 'call row ' || _m5i.cols(r, array['greeting','caller_valid','step','key_pressed','outcome','callback_at','ended_at','bill_seconds','created_at','updated_at']));
    end loop;

  elsif p = 're-screen-and-prerequisites' then
    e := _m5i.mk('g1-again', 'abandoned_no_answer');
    r := screening_v2.request_phone_rescreen(_m5i.id('cand', 'g1-again'), 'incomplete_screening', 'm065i-again', 'hr_manual', '00000000-0000-4000-8000-0000000000ad', t);
    perform _m5i.st(p, e, 'recruiter asks for another round', _m5i.js(r));
    f := (r ->> 'engagement_id')::uuid;
    perform _m5i.st(p, f, 'the new round', _m5i.lists(f, t + m));
    a := _m5i.dial(f, t + m);
    perform _m5i.st(p, f, 'no answer closes it', _m5i.js(_m5i.ev(a, 'sip.originate_timeout', t + 2 * m)));
    e := _m5i.mk('g1-dup1');
    f := _m5i.mk('g1-dup2', 'pending_prereqs', null, null, null, _m5i.phone('g1-dup1'), 'g1-dup1');
    perform _m5i.st(p, f, 'second record of the same person, same job', _m5i.js(screening_v2.ensure_ashby_phone_engagement(_m5i.id('link', 'g1-dup2'), t)));
    f := _m5i.mk('g1-dup3', 'pending_prereqs');
    perform _m5i.st(p, f, 'a new application', _m5i.js(screening_v2.ensure_ashby_phone_engagement(_m5i.id('link', 'g1-dup3'), t)));
  else
    raise exception 'unknown scene %', p;
  end if;
  select array_agg(cand order by tag) into c from _m5i.fx where tag like 'g1-%';
  perform _m5i.rows(p, (select array_agg(distinct x) from unnest(c) x));
end;
$$;
create function _m5i.scenes() returns text[] language sql immutable as $$
  select array['consent','no-answer-and-three-calls','three-answered-calls','busy-and-voicemail','call-back-asked','reconnect',
               'booked-call','retry-spread','rejections','late-events','opt-outs','lost-worker','two-screenings-one-person','call-back-line',
               're-screen-and-prerequisites'];
$$;

-- Recorded from a database that stops at 0254 (the same scripts, the same fixtures).
insert into _m5i.golden (scene, ord, line) values
  ('consent', 1, 'due list at 11:00 -> due | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('consent', 2, 'dial -> ok | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('consent', 3, 'due list while dialing -> none | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('consent', 4, 'originate_accepted -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "answered_unclassified", "engagement_state": "dialing"} | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('consent', 5, 'answered -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "answered_unclassified", "engagement_state": "dialing"} | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('consent', 6, 'human -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "human", "engagement_state": "dialing"} | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('consent', 7, 'consent and start -> {"turns": [], "cursor": 0, "status": "ok", "next_key": "default_intro", "questions": [{"key": "default_intro", "text": "To get us started, could you tell me a bit about yourself and what you''re working on these days?", "mandatory": false}, {"key": "default_experience_years", "text": "How many years of relevant experience do you have overall?", "mandatory": true}, {"key": "default_relevant_experience", "hint": "Adapt to what their resume mentions and what the role needs.", "text": "Which part of your experience do you feel is most relevant to this role?", "mandatory": false}, {"key": "default_reason_for_leaving", "text": "What''s your reason for leaving your current or most recent organization?", "mandatory": true}, {"key": "default_expected_ctc_notice", "text": "What are your expectations on CTC, and what''s your notice period?", "mandatory": true}], "role_title": "m065i phone screening role", "session_id": "<id>", "plan_source": "default", "gate_recorded": false, "plan_complete": false, "already_scored": false, "candidate_name": "m065i g1-consent", "completed_keys": [], "question_count": 5, "session_status": "in_progress", "assessment_exists": false, "candidate_evidence": {"summary": ""}, "role_required_skills": [], "interviewer_instructions": ""} | in_call/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('consent', 8, 'consent again -> {"status": "ignored", "applied": false, "duplicate": false, "ignored_reason": "unexpected_event"} | in_call/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('consent', 9, 'completed -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "completed"} | completed/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended 14 05:40:00'),
  ('consent', 10, 'late hang-up -> {"status": "ignored", "applied": false, "duplicate": false, "ignored_reason": "terminal"} | completed/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended 14 05:40:00'),
  ('consent', 11, 'admission afterwards -> engagement_terminal | completed/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended 14 05:40:00'),
  ('consent', 12, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=completed epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:06Z ended_at=2032-04-14T05:40:00Z lease_expires_at=2032-04-14T05:45:00Z session_id=<id>'),
  ('consent', 13, 'event source=internal event_type=sip.participant_joined received_at=2032-04-14T05:30:06Z applied=true'),
  ('consent', 14, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('consent', 15, 'event source=internal event_type=classify.human received_at=2032-04-14T05:30:12Z applied=true'),
  ('consent', 16, 'event source=internal event_type=classify.human received_at=2032-04-14T05:30:30Z applied=true epoch=0'),
  ('consent', 17, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:30:30Z applied=true epoch=0'),
  ('consent', 18, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:30:40Z applied=false ignored_reason=unexpected_event'),
  ('consent', 19, 'event source=internal event_type=assessment.completed received_at=2032-04-14T05:40:00Z applied=true'),
  ('consent', 20, 'event source=reconciliation event_type=sip.participant_left received_at=2032-04-14T05:41:00Z applied=false ignored_reason=terminal'),
  ('consent', 21, 'session status=in_progress'),
  ('consent', 22, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('consent', 23, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('consent', 24, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('no-answer-and-three-calls', 1, 'no answer -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('no-answer-and-three-calls', 2, 'same-day sweep too early -> {"limit": 25, "status": "ok", "skipped": 0, "examined": 0, "released": 0} | awaiting_retry/- next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('no-answer-and-three-calls', 3, 'admission while waiting -> state_not_admissible | awaiting_retry/- next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('no-answer-and-three-calls', 4, 'same-day sweep -> {"limit": 25, "status": "ok", "skipped": 0, "examined": 1, "released": 1} | eligible/same_day_retry_due next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('no-answer-and-three-calls', 5, 'due list -> due | eligible/same_day_retry_due next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('no-answer-and-three-calls', 6, 'second no answer -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next - last 14 10:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('no-answer-and-three-calls', 7, 'day roll -> {"limit": 25, "rolled": 1, "status": "ok", "skipped": 0, "examined": 1} | eligible/- next - last 14 10:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('no-answer-and-three-calls', 8, 'due list next day -> due | eligible/- next - last 14 10:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('no-answer-and-three-calls', 9, 'third no answer -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "abandoned_no_answer"} | abandoned_no_answer/no_answer_budget_exhausted next - last 15 03:35:00 no_answer 3/3 provider 0 reconnects 0 epoch 0 ended 15 03:36:00'),
  ('no-answer-and-three-calls', 10, 'reached dials -> 3 | abandoned_no_answer/no_answer_budget_exhausted next - last 15 03:35:00 no_answer 3/3 provider 0 reconnects 0 epoch 0 ended 15 03:36:00'),
  ('no-answer-and-three-calls', 11, 'admission afterwards -> engagement_terminal | abandoned_no_answer/no_answer_budget_exhausted next - last 15 03:35:00 no_answer 3/3 provider 0 reconnects 0 epoch 0 ended 15 03:36:00'),
  ('no-answer-and-three-calls', 12, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:30:40Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('no-answer-and-three-calls', 13, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T10:30:00Z dial_started_at=2032-04-14T10:30:01Z ended_at=2032-04-14T10:30:40Z lease_expires_at=2032-04-14T10:45:00Z'),
  ('no-answer-and-three-calls', 14, 'attempt attempt_seq=3 kind=no_answer_retry state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-15 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-15T03:35:00Z dial_started_at=2032-04-15T03:35:01Z ended_at=2032-04-15T03:36:00Z lease_expires_at=2032-04-15T03:50:00Z'),
  ('no-answer-and-three-calls', 15, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:30:40Z applied=true'),
  ('no-answer-and-three-calls', 16, 'event source=internal event_type=retry.same_day_due received_at=2032-04-14T10:30:00Z applied=true'),
  ('no-answer-and-three-calls', 17, 'event source=internal event_type=call.no_answer received_at=2032-04-14T10:30:40Z applied=true'),
  ('no-answer-and-three-calls', 18, 'event source=internal event_type=day.rolled received_at=2032-04-15T03:31:00Z applied=true'),
  ('no-answer-and-three-calls', 19, 'event source=internal event_type=call.no_answer received_at=2032-04-15T03:36:00Z applied=true'),
  ('no-answer-and-three-calls', 20, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('no-answer-and-three-calls', 21, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('no-answer-and-three-calls', 22, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-15", "attempt_seq": 3, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('three-answered-calls', 1, 'day 0 lists due -> ok | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('three-answered-calls', 2, 'day 0 hang-up before consent -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "eligible"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('three-answered-calls', 3, 'day 0 reached dials -> 1 | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('three-answered-calls', 4, 'day 1 lists due -> ok | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('three-answered-calls', 5, 'day 1 hang-up before consent -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "eligible"} | eligible/abandoned_pre_disclosure next 16 03:30:00 last 15 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('three-answered-calls', 6, 'day 1 reached dials -> 2 | eligible/abandoned_pre_disclosure next 16 03:30:00 last 15 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('three-answered-calls', 7, 'day 2 lists due -> ok | eligible/abandoned_pre_disclosure next 16 03:30:00 last 15 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('three-answered-calls', 8, 'day 2 hang-up before consent -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "abandoned_no_answer"} | abandoned_no_answer/pre_consent_hangup_limit next 16 03:30:00 last 16 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 16 05:30:25'),
  ('three-answered-calls', 9, 'day 2 reached dials -> 3 | abandoned_no_answer/pre_consent_hangup_limit next 16 03:30:00 last 16 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 16 05:30:25'),
  ('three-answered-calls', 10, 'day 3 lists none -> engagement_terminal | abandoned_no_answer/pre_consent_hangup_limit next 16 03:30:00 last 16 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 16 05:30:25'),
  ('three-answered-calls', 11, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:09Z ended_at=2032-04-14T05:30:25Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('three-answered-calls', 12, 'attempt attempt_seq=2 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-15 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-15T05:30:00Z dial_started_at=2032-04-15T05:30:01Z answered_at=2032-04-15T05:30:09Z ended_at=2032-04-15T05:30:25Z lease_expires_at=2032-04-15T05:45:00Z'),
  ('three-answered-calls', 13, 'attempt attempt_seq=3 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-16 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-16T05:30:00Z dial_started_at=2032-04-16T05:30:01Z answered_at=2032-04-16T05:30:09Z ended_at=2032-04-16T05:30:25Z lease_expires_at=2032-04-16T05:45:00Z'),
  ('three-answered-calls', 14, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:09Z applied=true'),
  ('three-answered-calls', 15, 'event source=internal event_type=sip.participant_left received_at=2032-04-14T05:30:25Z applied=true'),
  ('three-answered-calls', 16, 'event source=internal event_type=call.answered received_at=2032-04-15T05:30:09Z applied=true'),
  ('three-answered-calls', 17, 'event source=internal event_type=sip.participant_left received_at=2032-04-15T05:30:25Z applied=true'),
  ('three-answered-calls', 18, 'event source=internal event_type=call.answered received_at=2032-04-16T05:30:09Z applied=true'),
  ('three-answered-calls', 19, 'event source=internal event_type=sip.participant_left received_at=2032-04-16T05:30:25Z applied=true'),
  ('three-answered-calls', 20, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('three-answered-calls', 21, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-15", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('three-answered-calls', 22, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-16", "attempt_seq": 3, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('busy-and-voicemail', 1, 'busy -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('busy-and-voicemail', 2, 'busy again -> {"status": "applied", "applied": true, "duplicate": true} | awaiting_retry/- next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('busy-and-voicemail', 3, 'voicemail -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next - last 14 10:30:00 no_answer 2/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('busy-and-voicemail', 4, 'provider error -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "eligible"} | eligible/- next 15 03:30:00 last 14 05:30:00 no_answer 0/3 provider 1 reconnects 0 epoch 0 ended -'),
  ('busy-and-voicemail', 5, 'admission after it -> ok | eligible/- next 15 03:30:00 last 14 05:30:00 no_answer 0/3 provider 1 reconnects 0 epoch 0 ended -'),
  ('busy-and-voicemail', 6, 'our side failed -> {"status": "abandoned", "restored": true, "engagement_id": "<id>", "backoff_seconds": 300} | eligible/infra_deferred next 14 05:35:05 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('busy-and-voicemail', 7, 'reached dials -> 0 | eligible/infra_deferred next 14 05:35:05 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('busy-and-voicemail', 8, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=busy epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:30:04Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('busy-and-voicemail', 9, 'attempt attempt_seq=1 kind=initial state=abandoned abandon_reason=infra_deferred epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:30:05Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('busy-and-voicemail', 10, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=provider_error epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:30:04Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('busy-and-voicemail', 11, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=voicemail epoch=0 ist_date=2032-04-14 ist_day_seq=2 prior_engagement_state=eligible admitted_at=2032-04-14T10:30:00Z dial_started_at=2032-04-14T10:30:01Z answered_at=2032-04-14T10:30:06Z ended_at=2032-04-14T10:30:10Z lease_expires_at=2032-04-14T10:45:00Z'),
  ('busy-and-voicemail', 12, 'event source=internal event_type=sip.originate_rejected_busy received_at=2032-04-14T05:30:04Z applied=true'),
  ('busy-and-voicemail', 13, 'event source=internal event_type=sip.originate_rejected_transport received_at=2032-04-14T05:30:04Z applied=true'),
  ('busy-and-voicemail', 14, 'event source=internal event_type=retry.same_day_due received_at=2032-04-14T10:30:00Z applied=true'),
  ('busy-and-voicemail', 15, 'event source=internal event_type=call.answered received_at=2032-04-14T10:30:06Z applied=true'),
  ('busy-and-voicemail', 16, 'event source=internal event_type=classify.machine received_at=2032-04-14T10:30:10Z applied=true'),
  ('busy-and-voicemail', 17, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('busy-and-voicemail', 18, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('busy-and-voicemail', 19, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('busy-and-voicemail', 20, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('busy-and-voicemail', 21, 'audit phone_attempt_ended success {"reason": "infra_deferred", "restored": true, "attempt_seq": 1, "attempt_state": "abandoned", "engagement_id": "<id>", "budget_charged": false, "restored_state": "eligible", "backoff_seconds": 300, "dial_jobs_completed": 1}'),
  ('call-back-asked', 1, 'asked before consent -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "eligible"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-asked', 2, 'due the same day -> none | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-asked', 3, 'identity mismatch release -> {"status": "not_applicable"} | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-asked', 4, 'due the next day -> due | eligible/abandoned_pre_disclosure next 15 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-asked', 5, 'asked after consent -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "eligible"} | eligible/callback_deferred_in_call next 16 03:30:00 last 15 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('call-back-asked', 6, 'due the day after -> due | eligible/callback_deferred_in_call next 16 03:30:00 last 15 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('call-back-asked', 7, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:30:20Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('call-back-asked', 8, 'attempt attempt_seq=2 kind=initial state=ended outcome_class=callback_deferred epoch=1 ist_date=2032-04-15 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-15T05:30:00Z dial_started_at=2032-04-15T05:30:01Z answered_at=2032-04-15T05:30:08Z ended_at=2032-04-15T05:33:00Z lease_expires_at=2032-04-15T05:45:00Z session_id=<id>'),
  ('call-back-asked', 9, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('call-back-asked', 10, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-14T05:30:20Z applied=true'),
  ('call-back-asked', 11, 'event source=internal event_type=call.answered received_at=2032-04-15T05:30:08Z applied=true'),
  ('call-back-asked', 12, 'event source=internal event_type=classify.human received_at=2032-04-15T05:30:12Z applied=true'),
  ('call-back-asked', 13, 'event source=internal event_type=disclosure.delivered received_at=2032-04-15T05:30:30Z applied=true'),
  ('call-back-asked', 14, 'event source=internal event_type=callback.deferred_in_call received_at=2032-04-15T05:33:00Z applied=true'),
  ('call-back-asked', 15, 'session status=in_progress'),
  ('call-back-asked', 16, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('call-back-asked', 17, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-15", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('call-back-asked', 18, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('reconnect', 1, 'drop -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "reconnecting"} | reconnecting/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('reconnect', 2, 'due at once -> none | reconnecting/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('reconnect', 3, 'due after the back-off -> due | reconnecting/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 1 epoch 1 ended -'),
  ('reconnect', 4, 'resumed -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "answered_unclassified", "engagement_state": "in_call"} | in_call/- next - last 14 05:36:00 no_answer 0/3 provider 0 reconnects 1 epoch 2 ended -'),
  ('reconnect', 5, 'second drop -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "reconnecting"} | reconnecting/- next - last 14 05:36:00 no_answer 0/3 provider 0 reconnects 2 epoch 2 ended -'),
  ('reconnect', 6, 'drop before resume -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "reconnecting"} | reconnecting/- next - last 14 05:42:00 no_answer 0/3 provider 0 reconnects 3 epoch 2 ended -'),
  ('reconnect', 7, 'reconnect not answered -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next - last 14 05:47:00 no_answer 1/3 provider 0 reconnects 3 epoch 2 ended -'),
  ('reconnect', 8, 'drop at 21:05 -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "scheduled"} | scheduled/window_closed next 15 03:30:00 last 14 15:20:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('reconnect', 9, 'due at 21:06 -> none | scheduled/window_closed next 15 03:30:00 last 14 15:20:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('reconnect', 10, 'due next morning -> due | scheduled/window_closed next 15 03:30:00 last 14 15:20:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('reconnect', 11, 'morning dial -> ok | dialing/- next 15 03:30:00 last 15 03:33:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('reconnect', 12, 'aborted -> {"status": "ignored", "applied": false, "duplicate": false, "ignored_reason": "unexpected_event"} | dialing/- next 15 03:30:00 last 15 03:33:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('reconnect', 13, 'aborted in the call -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "failed"} | failed/assessment_aborted next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended 14 05:35:00'),
  ('reconnect', 14, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:33:00Z lease_expires_at=2032-04-14T05:45:00Z session_id=<id>'),
  ('reconnect', 15, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:35:00Z lease_expires_at=2032-04-14T05:45:00Z session_id=<id>'),
  ('reconnect', 16, 'attempt attempt_seq=2 kind=reconnect state=ended outcome_class=disconnected epoch=2 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=reconnecting admitted_at=2032-04-14T05:36:00Z dial_started_at=2032-04-14T05:36:01Z answered_at=2032-04-14T05:36:08Z ended_at=2032-04-14T05:38:00Z lease_expires_at=2032-04-14T05:51:00Z session_id=<id>'),
  ('reconnect', 17, 'attempt attempt_seq=3 kind=reconnect state=ended outcome_class=disconnected epoch=2 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=reconnecting admitted_at=2032-04-14T05:42:00Z dial_started_at=2032-04-14T05:42:01Z answered_at=2032-04-14T05:42:08Z ended_at=2032-04-14T05:43:00Z lease_expires_at=2032-04-14T05:57:00Z session_id=<id>'),
  ('reconnect', 18, 'attempt attempt_seq=4 kind=reconnect state=ended outcome_class=no_answer epoch=2 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=reconnecting admitted_at=2032-04-14T05:47:00Z dial_started_at=2032-04-14T05:47:01Z ended_at=2032-04-14T05:48:00Z lease_expires_at=2032-04-14T06:02:00Z'),
  ('reconnect', 19, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=disconnected epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T15:20:00Z dial_started_at=2032-04-14T15:20:01Z answered_at=2032-04-14T15:20:08Z ended_at=2032-04-14T15:35:00Z lease_expires_at=2032-04-14T15:35:00Z session_id=<id>'),
  ('reconnect', 20, 'attempt attempt_seq=2 kind=scheduled state=admitted epoch=1 ist_date=2032-04-15 ist_day_seq=1 prior_engagement_state=scheduled admitted_at=2032-04-15T03:33:00Z dial_started_at=2032-04-15T03:33:01Z lease_owner=m065i lease_expires_at=2032-04-15T03:48:00Z'),
  ('reconnect', 21, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('reconnect', 22, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('reconnect', 23, 'event source=internal event_type=classify.human received_at=2032-04-14T05:30:12Z applied=true'),
  ('reconnect', 24, 'event source=internal event_type=classify.human received_at=2032-04-14T05:30:12Z applied=true'),
  ('reconnect', 25, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:30:30Z applied=true'),
  ('reconnect', 26, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:30:30Z applied=true'),
  ('reconnect', 27, 'event source=reconciliation event_type=sip.participant_left received_at=2032-04-14T05:33:00Z applied=true'),
  ('reconnect', 28, 'event source=internal event_type=assessment.aborted received_at=2032-04-14T05:35:00Z applied=true'),
  ('reconnect', 29, 'event source=internal event_type=call.answered received_at=2032-04-14T05:36:08Z applied=true'),
  ('reconnect', 30, 'event source=internal event_type=consent.resumed received_at=2032-04-14T05:36:12Z applied=true'),
  ('reconnect', 31, 'event source=reconciliation event_type=sip.participant_left received_at=2032-04-14T05:38:00Z applied=true'),
  ('reconnect', 32, 'event source=internal event_type=call.answered received_at=2032-04-14T05:42:08Z applied=true'),
  ('reconnect', 33, 'event source=internal event_type=sip.participant_left received_at=2032-04-14T05:43:00Z applied=true'),
  ('reconnect', 34, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:48:00Z applied=true'),
  ('reconnect', 35, 'event source=internal event_type=call.answered received_at=2032-04-14T15:20:08Z applied=true'),
  ('reconnect', 36, 'event source=internal event_type=classify.human received_at=2032-04-14T15:20:12Z applied=true'),
  ('reconnect', 37, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T15:20:30Z applied=true'),
  ('reconnect', 38, 'event source=reconciliation event_type=sip.participant_left received_at=2032-04-14T15:35:00Z applied=true'),
  ('reconnect', 39, 'event source=internal event_type=assessment.aborted received_at=2032-04-15T03:35:00Z applied=false ignored_reason=unexpected_event'),
  ('reconnect', 40, 'appointment starts_at=2032-04-15T03:30:00Z ends_at=2032-04-15T04:00:00Z status=fulfilled source=system_deferral version=2 updated_at=2032-04-15T03:33:00Z'),
  ('reconnect', 41, 'session status=in_progress'),
  ('reconnect', 42, 'session status=in_progress'),
  ('reconnect', 43, 'session status=in_progress'),
  ('reconnect', 44, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('reconnect', 45, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('reconnect', 46, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 1, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('reconnect', 47, 'audit phone_attempt_admitted success {"kind": "reconnect", "epoch": 1, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('reconnect', 48, 'audit phone_attempt_admitted success {"kind": "reconnect", "epoch": 2, "ist_date": "2032-04-14", "attempt_seq": 3, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('reconnect', 49, 'audit phone_attempt_admitted success {"kind": "reconnect", "epoch": 2, "ist_date": "2032-04-14", "attempt_seq": 4, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('reconnect', 50, 'audit phone_attempt_admitted success {"kind": "scheduled", "epoch": 1, "ist_date": "2032-04-15", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": true}'),
  ('reconnect', 51, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('reconnect', 52, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('reconnect', 53, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('booked-call', 1, 'book 14:00 -> {"status": "ok", "version": 1, "appointment_id": "<id>", "engagement_state": "scheduled"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booked-call', 2, 'book again without a version -> {"status": "appointment_exists", "version": 1, "appointment_id": "<id>"} | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booked-call', 3, 'due at 13:59 -> none | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booked-call', 4, 'due at 14:01 -> due | scheduled/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booked-call', 5, 'dialled -> ok | dialing/- next - last 14 08:31:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booked-call', 6, 'no answer -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next - last 14 08:31:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booked-call', 7, 'slot missed -> {"held": 0, "limit": 50, "status": "ok", "expired": 1, "released": 0, "grace_seconds": 900} | eligible/appointment_missed next 14 15:31:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('booked-call', 8, 'cancelled by the recruiter -> {"status": "applied", "applied": true, "duplicate": false, "engagement_state": "cancelled"} | cancelled/hr_cancelled next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 14 05:31:00'),
  ('booked-call', 9, 'attempt attempt_seq=1 kind=scheduled state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=scheduled admitted_at=2032-04-14T08:31:00Z dial_started_at=2032-04-14T08:31:01Z ended_at=2032-04-14T08:32:00Z lease_expires_at=2032-04-14T08:46:00Z'),
  ('booked-call', 10, 'event source=internal event_type=hr.cancelled received_at=2032-04-14T05:31:00Z applied=true'),
  ('booked-call', 11, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T08:32:00Z applied=true'),
  ('booked-call', 12, 'appointment starts_at=2032-04-14T08:30:00Z ends_at=2032-04-14T08:45:00Z status=fulfilled source=candidate_voice version=2 updated_at=2032-04-14T08:31:00Z'),
  ('booked-call', 13, 'appointment starts_at=2032-04-14T08:30:00Z ends_at=2032-04-14T08:45:00Z status=missed source=candidate_voice version=2 cancel_reason=system_deferral_expired updated_at=2032-04-14T15:31:00Z'),
  ('booked-call', 14, 'appointment starts_at=2032-04-14T08:30:00Z ends_at=2032-04-14T08:45:00Z status=scheduled source=candidate_voice version=1 updated_at=2032-04-14T05:30:00Z'),
  ('booked-call', 15, 'audit phone_attempt_admitted success {"kind": "scheduled", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": true}'),
  ('retry-spread', 1, 'slot of the next day -> 15 11:07 | eligible/- next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('retry-spread', 2, 'due before the slot -> none | eligible/- next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('retry-spread', 3, 'due in the slot -> due | eligible/- next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('retry-spread', 4, 'held ids -> true | eligible/- next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('retry-spread', 5, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:30:40Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('retry-spread', 6, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:30:40Z applied=true'),
  ('retry-spread', 7, 'event source=internal event_type=day.rolled received_at=2032-04-15T03:31:00Z applied=true'),
  ('retry-spread', 8, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('rejections', 1, 'declined -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next 15 03:30:00 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('rejections', 2, 'the same day -> state_not_admissible | awaiting_retry/- next 15 03:30:00 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('rejections', 3, 'day roll -> {"limit": 25, "rolled": 1, "status": "ok", "skipped": 0, "examined": 1} | eligible/- next 15 03:30:00 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('rejections', 4, 'early hang-up -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "abandoned_no_answer"} | abandoned_no_answer/rejected_twice next 15 03:30:00 last 15 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended 15 05:30:10'),
  ('rejections', 5, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=busy rejection=declined epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:30:08Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('rejections', 6, 'attempt attempt_seq=2 kind=no_answer_retry state=ended outcome_class=abandoned_pre_disclosure rejection=early_hangup epoch=0 ist_date=2032-04-15 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-15T05:30:00Z dial_started_at=2032-04-15T05:30:01Z answered_at=2032-04-15T05:30:07Z ended_at=2032-04-15T05:30:10Z lease_expires_at=2032-04-15T05:45:00Z'),
  ('rejections', 7, 'event source=internal event_type=sip.originate_rejected_busy received_at=2032-04-14T05:30:08Z applied=true'),
  ('rejections', 8, 'event source=internal event_type=day.rolled received_at=2032-04-14T18:35:00Z applied=true'),
  ('rejections', 9, 'event source=internal event_type=call.answered received_at=2032-04-15T05:30:07Z applied=true'),
  ('rejections', 10, 'event source=internal event_type=sip.participant_left received_at=2032-04-15T05:30:10Z applied=true'),
  ('rejections', 11, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('rejections', 12, 'audit phone_attempt_admitted success {"kind": "no_answer_retry", "epoch": 0, "ist_date": "2032-04-15", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 1, 'late disclosure.delivered -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "in_call"} | in_call/- next 14 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended -'),
  ('late-events', 2, 'late disclosure.refused -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "opted_out"} | opted_out/disclosure_refused next 14 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 14 05:30:04'),
  ('late-events', 3, 'late classify.human -> {"refused by the database": "23505"} | dialing/- next 14 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('late-events', 4, 'late classify.machine -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next 14 03:30:00 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('late-events', 5, 'late sip.participant_joined -> {"refused by the database": "23505"} | dialing/- next 14 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('late-events', 6, 'late sip.originate_accepted -> {"status": "ignored", "applied": false, "duplicate": false, "ignored_reason": "unexpected_event"} | dialing/- next 14 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('late-events', 7, 'late sip.originate_rejected_busy -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next 14 03:30:00 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('late-events', 8, 'late sip.originate_timeout -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/- next 14 03:30:00 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('late-events', 9, 'late sip.originate_rejected_transport -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "eligible"} | eligible/- next 15 03:30:00 last 14 05:30:00 no_answer 0/3 provider 1 reconnects 0 epoch 0 ended -'),
  ('late-events', 10, 'late candidate.wrong_number -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "wrong_number"} | wrong_number/wrong_number next 14 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 14 05:30:04'),
  ('late-events', 11, 'late consent.failed -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/consent_gate_failed next 14 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('late-events', 12, 'late candidate.opt_out -> {"status": "ignored", "applied": false, "duplicate": false, "ignored_reason": "unexpected_event"} | dialing/- next 14 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('late-events', 13, 'late sip.participant_left -> {"status": "ignored", "applied": false, "duplicate": false, "ignored_reason": "unexpected_event"} | dialing/- next 14 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('late-events', 14, 'late candidate.deferred_pre_disclosure -> {"status": "applied", "applied": true, "duplicate": true} | dialing/- next 14 03:30:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('late-events', 15, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-14T05:30:04Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 16, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=opt_out epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-14T05:30:04Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 17, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 18, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=voicemail epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-14T05:30:04Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 19, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 20, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=wrong_number epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-14T05:30:04Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 21, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 22, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 23, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=1 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 24, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=provider_error epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-14T05:30:04Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 25, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 26, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=busy epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-14T05:30:04Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 27, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 28, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=abandoned_pre_disclosure epoch=0 ist_date=2032-04-13 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-13T05:30:00Z dial_started_at=2032-04-13T05:30:01Z answered_at=2032-04-13T05:30:09Z ended_at=2032-04-13T05:30:30Z lease_expires_at=2032-04-13T05:45:00Z'),
  ('late-events', 29, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 30, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 31, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 32, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 33, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 34, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 35, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 36, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 37, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 38, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 39, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 40, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 41, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 42, 'attempt attempt_seq=2 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:31:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('late-events', 43, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 44, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 45, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 46, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 47, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 48, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 49, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 50, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 51, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 52, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 53, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 54, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 55, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 56, 'event source=internal event_type=call.answered received_at=2032-04-13T05:30:09Z applied=true'),
  ('late-events', 57, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 58, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 59, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 60, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 61, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 62, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 63, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 64, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 65, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 66, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 67, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 68, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 69, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 70, 'event source=internal event_type=candidate.deferred_pre_disclosure received_at=2032-04-13T05:30:30Z applied=true'),
  ('late-events', 71, 'event source=internal event_type=candidate.opt_out received_at=2032-04-14T05:30:04Z applied=false ignored_reason=unexpected_event'),
  ('late-events', 72, 'event source=internal event_type=candidate.wrong_number received_at=2032-04-14T05:30:04Z applied=true'),
  ('late-events', 73, 'event source=internal event_type=classify.machine received_at=2032-04-14T05:30:04Z applied=true'),
  ('late-events', 74, 'event source=internal event_type=consent.failed received_at=2032-04-14T05:30:04Z applied=true'),
  ('late-events', 75, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:30:04Z applied=true'),
  ('late-events', 76, 'event source=internal event_type=disclosure.refused received_at=2032-04-14T05:30:04Z applied=true'),
  ('late-events', 77, 'event source=internal event_type=sip.originate_accepted received_at=2032-04-14T05:30:04Z applied=false ignored_reason=unexpected_event'),
  ('late-events', 78, 'event source=internal event_type=sip.originate_rejected_busy received_at=2032-04-14T05:30:04Z applied=true'),
  ('late-events', 79, 'event source=internal event_type=sip.originate_rejected_transport received_at=2032-04-14T05:30:04Z applied=true'),
  ('late-events', 80, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:30:04Z applied=true'),
  ('late-events', 81, 'event source=internal event_type=sip.participant_left received_at=2032-04-14T05:30:04Z applied=false ignored_reason=unexpected_event'),
  ('late-events', 82, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-14T05:30:04Z'),
  ('late-events', 83, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-14T05:30:04Z'),
  ('late-events', 84, 'do-not-call reason=wrong_number source=candidate created_at=2032-04-14T05:30:04Z'),
  ('late-events', 85, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 86, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 87, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 88, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 89, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 90, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 91, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 92, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 93, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 94, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 95, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 96, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 97, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 98, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-13", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 99, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 100, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 101, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 102, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 103, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 104, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 105, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 106, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 107, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 108, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 109, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 110, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 111, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 112, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 2, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('late-events', 113, 'audit phone_opt_out_recorded success {"reason": "disclosure_refused", "outcome": "opted_out", "event_type": "disclosure.refused", "suppression_written": true}'),
  ('late-events', 114, 'audit phone_opt_out_recorded success {"reason": "wrong_number", "outcome": "wrong_number", "event_type": "candidate.wrong_number", "suppression_written": true}'),
  ('opt-outs', 1, 'opt-out before consent -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "opted_out"} | opted_out/candidate_opt_out next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 14 05:30:15'),
  ('opt-outs', 2, 'again -> {"status": "applied", "applied": true, "duplicate": true} | opted_out/candidate_opt_out next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 14 05:30:15'),
  ('opt-outs', 3, 'opt-out after consent -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "opted_out"} | opted_out/candidate_opt_out next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended 14 05:34:00'),
  ('opt-outs', 4, 'recording refused -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "opted_out"} | opted_out/disclosure_refused next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 14 05:30:25'),
  ('opt-outs', 5, 'wrong number -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "wrong_number"} | wrong_number/wrong_number next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 14 05:30:25'),
  ('opt-outs', 6, 'not interested -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "cancelled"} | cancelled/candidate_not_interested next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended 14 05:32:00'),
  ('opt-outs', 7, 'consent turn failed -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "awaiting_retry"} | awaiting_retry/consent_gate_failed next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('opt-outs', 8, 'wrong number after consent -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "wrong_number"} | wrong_number/wrong_number next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 1 ended 14 05:32:00'),
  ('opt-outs', 9, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=wrong_number epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:30:25Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('opt-outs', 10, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=opt_out epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:30:15Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('opt-outs', 11, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=consent_failed epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:30:25Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('opt-outs', 12, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=opt_out epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:34:00Z lease_expires_at=2032-04-14T05:45:00Z session_id=<id>'),
  ('opt-outs', 13, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=wrong_number epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:32:00Z lease_expires_at=2032-04-14T05:45:00Z session_id=<id>'),
  ('opt-outs', 14, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=opt_out epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:30:25Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('opt-outs', 15, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=declined epoch=1 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:32:00Z lease_expires_at=2032-04-14T05:45:00Z session_id=<id>'),
  ('opt-outs', 16, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('opt-outs', 17, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('opt-outs', 18, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('opt-outs', 19, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('opt-outs', 20, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('opt-outs', 21, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('opt-outs', 22, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('opt-outs', 23, 'event source=internal event_type=classify.human received_at=2032-04-14T05:30:12Z applied=true'),
  ('opt-outs', 24, 'event source=internal event_type=classify.human received_at=2032-04-14T05:30:12Z applied=true'),
  ('opt-outs', 25, 'event source=internal event_type=classify.human received_at=2032-04-14T05:30:12Z applied=true'),
  ('opt-outs', 26, 'event source=internal event_type=candidate.opt_out received_at=2032-04-14T05:30:15Z applied=true'),
  ('opt-outs', 27, 'event source=internal event_type=candidate.wrong_number received_at=2032-04-14T05:30:25Z applied=true'),
  ('opt-outs', 28, 'event source=internal event_type=consent.failed received_at=2032-04-14T05:30:25Z applied=true'),
  ('opt-outs', 29, 'event source=internal event_type=disclosure.refused received_at=2032-04-14T05:30:25Z applied=true'),
  ('opt-outs', 30, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:30:30Z applied=true'),
  ('opt-outs', 31, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:30:30Z applied=true'),
  ('opt-outs', 32, 'event source=internal event_type=disclosure.delivered received_at=2032-04-14T05:30:30Z applied=true'),
  ('opt-outs', 33, 'event source=internal event_type=candidate.not_interested received_at=2032-04-14T05:32:00Z applied=true'),
  ('opt-outs', 34, 'event source=internal event_type=candidate.wrong_number received_at=2032-04-14T05:32:00Z applied=true'),
  ('opt-outs', 35, 'event source=internal event_type=candidate.opt_out received_at=2032-04-14T05:34:00Z applied=true'),
  ('opt-outs', 36, 'session status=cancelled terminal_reason=not_interested ended_at=2032-04-14T05:32:00Z'),
  ('opt-outs', 37, 'session status=cancelled terminal_reason=wrong_number ended_at=2032-04-14T05:32:00Z'),
  ('opt-outs', 38, 'session status=cancelled terminal_reason=candidate_opt_out ended_at=2032-04-14T05:34:00Z'),
  ('opt-outs', 39, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-14T05:30:15Z'),
  ('opt-outs', 40, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-14T05:30:25Z'),
  ('opt-outs', 41, 'do-not-call reason=wrong_number source=candidate created_at=2032-04-14T05:30:25Z'),
  ('opt-outs', 42, 'do-not-call reason=wrong_number source=candidate created_at=2032-04-14T05:32:00Z'),
  ('opt-outs', 43, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-14T05:34:00Z'),
  ('opt-outs', 44, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('opt-outs', 45, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('opt-outs', 46, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('opt-outs', 47, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('opt-outs', 48, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('opt-outs', 49, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('opt-outs', 50, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('opt-outs', 51, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('opt-outs', 52, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('opt-outs', 53, 'audit phone_attempt_classified success {"event_type": "classify.human", "engagement_id": "<id>", "classification": "human"}'),
  ('opt-outs', 54, 'audit phone_opt_out_recorded success {"reason": "candidate_opt_out", "outcome": "opted_out", "event_type": "candidate.opt_out", "suppression_written": true}'),
  ('opt-outs', 55, 'audit phone_opt_out_recorded success {"reason": "candidate_opt_out", "outcome": "opted_out", "event_type": "candidate.opt_out", "suppression_written": true}'),
  ('opt-outs', 56, 'audit phone_opt_out_recorded success {"reason": "disclosure_refused", "outcome": "opted_out", "event_type": "disclosure.refused", "suppression_written": true}'),
  ('opt-outs', 57, 'audit phone_opt_out_recorded success {"reason": "wrong_number", "outcome": "wrong_number", "event_type": "candidate.wrong_number", "suppression_written": true}'),
  ('opt-outs', 58, 'audit phone_opt_out_recorded success {"reason": "wrong_number", "outcome": "wrong_number", "event_type": "candidate.wrong_number", "suppression_written": true}'),
  ('lost-worker', 1, 'lease still held -> {"limit": 50, "status": "ok", "reclaimed": 0} | dialing/- next - last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('lost-worker', 2, 'lease lost unanswered -> {"limit": 50, "status": "ok", "reclaimed": 1} | eligible/lease_reclaimed next 14 10:45:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('lost-worker', 3, 'reached dials -> 1 | eligible/lease_reclaimed next 14 10:45:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('lost-worker', 4, 'lease lost after answer -> {"limit": 50, "status": "ok", "reclaimed": 1} | eligible/lease_reclaimed next 14 10:48:00 last 14 05:30:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('lost-worker', 5, 'booked, lease lost -> {"limit": 50, "status": "ok", "reclaimed": 1} | scheduled/lease_reclaimed next 14 09:02:00 last 14 08:31:00 no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('lost-worker', 6, 'attempt attempt_seq=1 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z answered_at=2032-04-14T05:30:08Z ended_at=2032-04-14T05:48:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('lost-worker', 7, 'attempt attempt_seq=1 kind=initial state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:45:00Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('lost-worker', 8, 'attempt attempt_seq=1 kind=scheduled state=abandoned epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=scheduled admitted_at=2032-04-14T08:31:00Z dial_started_at=2032-04-14T08:31:01Z ended_at=2032-04-14T08:47:00Z lease_expires_at=2032-04-14T08:46:00Z'),
  ('lost-worker', 9, 'event source=internal event_type=call.answered received_at=2032-04-14T05:30:08Z applied=true'),
  ('lost-worker', 10, 'appointment starts_at=2032-04-14T08:30:00Z ends_at=2032-04-14T08:45:00Z status=fulfilled source=candidate_voice version=2 updated_at=2032-04-14T08:31:00Z'),
  ('lost-worker', 11, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('lost-worker', 12, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('lost-worker', 13, 'audit phone_attempt_admitted success {"kind": "scheduled", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": true}'),
  ('lost-worker', 14, 'audit phone_attempt_ended success {"reason": "lease_reclaimed", "answered": false, "restored": true, "attempt_seq": 1, "attempt_state": "abandoned", "engagement_id": "<id>", "budget_charged": false, "restored_state": "eligible", "redial_not_before": "2032-04-14T10:45:00Z", "dial_jobs_completed": 1, "session_finalize_terminalized": false}'),
  ('lost-worker', 15, 'audit phone_attempt_ended success {"reason": "lease_reclaimed", "answered": false, "restored": true, "attempt_seq": 1, "attempt_state": "abandoned", "engagement_id": "<id>", "budget_charged": false, "restored_state": "scheduled", "redial_not_before": "2032-04-14T09:02:00Z", "dial_jobs_completed": 1, "session_finalize_terminalized": false}'),
  ('lost-worker', 16, 'audit phone_attempt_ended success {"reason": "lease_reclaimed", "answered": true, "restored": true, "attempt_seq": 1, "attempt_state": "abandoned", "engagement_id": "<id>", "budget_charged": false, "restored_state": "eligible", "redial_not_before": "2032-04-14T10:48:00Z", "dial_jobs_completed": 1, "session_finalize_terminalized": false}'),
  ('two-screenings-one-person', 1, 'due, first -> due | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('two-screenings-one-person', 2, 'due, second -> due | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('two-screenings-one-person', 3, 'second while the first is on the line -> candidate_call_in_flight none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('two-screenings-one-person', 4, 'second after the first -> candidate_daily_attempt_exists none | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('two-screenings-one-person', 5, 'second the next day -> ok due | eligible/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('two-screenings-one-person', 6, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:30:40Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('two-screenings-one-person', 7, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:30:40Z applied=true'),
  ('two-screenings-one-person', 8, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('call-back-line', 1, 'rings back -> {"replay": false, "status": "ok", "greeting": "open"} | awaiting_retry/- next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-line', 2, 'delivered twice -> {"replay": true, "status": "ok", "greeting": "open"} | awaiting_retry/- next - last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-line', 3, 'presses 1 -> {"say": "press1", "status": "ok", "outcome": "stamped"} | eligible/call_now next 14 05:35:20 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-line', 4, 'hangs up -> ok | eligible/call_now next 14 05:35:20 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-line', 5, 'lists -> due,callback | eligible/call_now next 14 05:35:20 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-line', 6, 'dialled -> ok | eligible/call_now next 14 05:35:20 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-line', 7, 'rings again -> {"replay": false, "status": "ok", "greeting": "open"} | eligible/call_now next 14 05:35:20 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-line', 8, 'presses 9 -> {"say": "confirm9", "status": "ok"} | eligible/call_now next 14 05:35:20 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-line', 9, 'presses 9 again -> {"say": "optout_done", "status": "ok", "outcome": "opted_out"} | eligible/call_now next 14 05:35:20 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-line', 10, 'lists after it -> none | eligible/call_now next 14 05:35:20 last 14 05:30:00 no_answer 1/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('call-back-line', 11, 'call row greeting=open caller_valid=true step=done key_pressed=1 outcome=stamped callback_at=2032-04-14T05:35:20Z ended_at=2032-04-14T05:35:25Z bill_seconds=25 created_at=2032-04-14T05:35:00Z updated_at=2032-04-14T05:35:25Z'),
  ('call-back-line', 12, 'call row greeting=open caller_valid=true step=done key_pressed=9 outcome=opted_out created_at=2032-04-14T05:38:00Z updated_at=2032-04-14T05:38:15Z'),
  ('call-back-line', 13, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:30:00Z dial_started_at=2032-04-14T05:30:01Z ended_at=2032-04-14T05:30:40Z lease_expires_at=2032-04-14T05:45:00Z'),
  ('call-back-line', 14, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:30:40Z applied=true'),
  ('call-back-line', 15, 'event source=internal event_type=engagement.call_now_retry received_at=2032-04-14T05:35:20Z applied=true'),
  ('call-back-line', 16, 'do-not-call reason=candidate_opt_out source=candidate created_at=2032-04-14T05:38:15Z'),
  ('call-back-line', 17, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('re-screen-and-prerequisites', 1, 'recruiter asks for another round -> {"status": "ok", "cycle_number": 2, "engagement_id": "<id>", "prerequisite_status": "eligible", "predecessor_engagement_id": "<id>"} | abandoned_no_answer/- next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended 13 06:30:00'),
  ('re-screen-and-prerequisites', 2, 'the new round -> due | eligible/- next 14 05:30:00 last - no_answer 0/1 provider 0 reconnects 0 epoch 0 ended -'),
  ('re-screen-and-prerequisites', 3, 'no answer closes it -> {"status": "applied", "applied": true, "duplicate": false, "attempt_state": "ended", "engagement_state": "abandoned_no_answer"} | abandoned_no_answer/no_answer_budget_exhausted next 14 05:30:00 last 14 05:31:00 no_answer 1/1 provider 0 reconnects 0 epoch 0 ended 14 05:32:00'),
  ('re-screen-and-prerequisites', 4, 'second record of the same person, same job -> {"status": "duplicate_application", "engagement_id": "<id>"} | pending_prereqs/duplicate_application next - last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('re-screen-and-prerequisites', 5, 'a new application -> {"status": "eligible", "engagement_id": "<id>", "next_eligible_at": "2032-04-14T05:30:00Z"} | eligible/- next 14 05:30:00 last - no_answer 0/3 provider 0 reconnects 0 epoch 0 ended -'),
  ('re-screen-and-prerequisites', 6, 'attempt attempt_seq=1 kind=initial state=ended outcome_class=no_answer epoch=0 ist_date=2032-04-14 ist_day_seq=1 prior_engagement_state=eligible admitted_at=2032-04-14T05:31:00Z dial_started_at=2032-04-14T05:31:01Z ended_at=2032-04-14T05:32:00Z lease_expires_at=2032-04-14T05:46:00Z'),
  ('re-screen-and-prerequisites', 7, 'event source=internal event_type=sip.originate_timeout received_at=2032-04-14T05:32:00Z applied=true'),
  ('re-screen-and-prerequisites', 8, 'audit phone_attempt_admitted success {"kind": "initial", "epoch": 0, "ist_date": "2032-04-14", "attempt_seq": 1, "live_before": 0, "engagement_id": "<id>", "max_concurrent": 10, "fulfilled_appointment": false}'),
  ('re-screen-and-prerequisites', 9, 'audit phone_rescreen_requested success {"reason": "incomplete_screening", "source": "hr_manual", "cycle_number": 2, "application_link_id": "<id>", "predecessor_engagement_id": "<id>"}');

-- ═════════════════════════════════════════════════════════════════════
-- G1. Outbound is unchanged with every switch off.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s text;
begin
  foreach s in array _m5i.scenes() loop
    perform _m5i.crit('G1-' || s, 'outbound is unchanged with every switch off: ' || s, format($q$
declare x record;
begin
  perform _m5i.ok('fixture: the inbound switch is off', not (select inbound_bot_on from screening_v2.phone_dial_rules where id));
  perform _m5i.scene(%1$L);
  for x in select coalesce(g.ord, t.ord) as ord, g.line as want, t.line as got
             from (select * from _m5i.golden where scene = %1$L) g
             full join (select * from _m5i.trace where scene = %1$L) t on t.ord = g.ord
            order by 1 loop
    perform _m5i.eq('same as at 0254, line ' || x.ord || ' (' || left(coalesce(x.want, x.got), 48) || ')', x.want, x.got);
  end loop;
  perform _m5i.eq('no outbound attempt carries an inbound column', '0',
    (select count(*)::text from screening_v2.phone_call_attempts a join _m5i.fx f on f.eng = a.engagement_id
      where a.kind = 'inbound' or a.inbound_prior_state is not null or a.inbound_prior_next_eligible_at is not null
         or a.inbound_prior_state_reason is not null or a.inbound_prior_last_attempt_at is not null or a.inbound_note is not null));
  perform _m5i.eq('no screening is marked inbound-only', '0',
    (select count(*)::text from screening_v2.phone_engagements where inbound_only));
  perform _m5i.eq('no call row carries an inbound-bot column', '0',
    (select count(*)::text from screening_v2.phone_inbound_calls i
      where i.route is not null or i.inbound_attempt_id is not null or i.inbound_session_id is not null
         or i.barrier_passed_at is not null or i.greeted_at is not null or i.bot_fallback is not null));
end
$q$, s));
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- Inbound helpers.
-- ═════════════════════════════════════════════════════════════════════
create function _m5i.cu(p_tag text) returns text language sql immutable as $$ select _m5i.id('call', p_tag)::text; $$;
create function _m5i.on() returns void language sql as $$
  update screening_v2.phone_dial_rules set inbound_bot_on = true where id;
$$;
create function _m5i.dig(p_phone text) returns text language sql immutable as $$ select screening_v2.sha256_hex(p_phone); $$;
create function _m5i.ring(p_tag text, p_from text, p_at timestamptz, p_audience text default 'all',
                          p_allow text[] default null, p_clips boolean default false, p_halt boolean default false)
returns jsonb language sql volatile as $$
  select screening_v2.phone_inbound_answer(_m5i.cu(p_tag), p_from, _m5i.line(), p_at, 'm065i-in', p_halt, p_audience, p_allow, p_clips, false);
$$;
create function _m5i.row(p_tag text) returns screening_v2.phone_inbound_calls language sql volatile as $$
  select i.* from screening_v2.phone_inbound_calls i where i.plivo_call_uuid = _m5i.cu(p_tag);
$$;
create function _m5i.appts(p_eng uuid) returns jsonb language sql volatile as $$
  select coalesce(jsonb_agg(to_jsonb(p) order by p.id), '[]') from screening_v2.phone_appointments p where p.engagement_id = p_eng;
$$;
create function _m5i.sups(p_cand uuid) returns integer language sql volatile as $$
  select count(*)::integer from screening_v2.phone_suppressions x
   where x.candidate_id = p_cand or x.phone_sha256 = (select _m5i.dig(phone_e164) from screening_v2.candidates where id = p_cand);
$$;
create function _m5i.audits(p_target uuid, p_action text, p_reason text default null) returns integer language sql volatile as $$
  select count(*)::integer from screening_v2.audit_events
   where target_id = p_target::text and action = p_action and (p_reason is null or metadata ->> 'reason' = p_reason);
$$;
create function _m5i.newest(p_link uuid) returns uuid language sql volatile as $$
  select id from screening_v2.phone_engagements where application_link_id = p_link order by cycle_number desc limit 1;
$$;

-- A screening in one of the states a caller can ring from, reached the real way where there is one.
--   E eligible, never dialled     Ef eligible, next call in three hours     Ep eligible, due and asked for (call_now)
--   Eh eligible after a call yesterday that ended before consent            A awaiting the same-day retry
--   S booked for later today      R reconnecting after a drop               W booked for the morning after a late drop
--   N closed after no answer      O opted out
create function _m5i.prior(p_kind text, p_tag text, t timestamptz) returns uuid language plpgsql as $$
declare e uuid; a uuid; r jsonb; m interval := interval '1 minute';
begin
  case p_kind
    when 'E'  then e := _m5i.mk(p_tag);
    when 'Ef' then e := _m5i.mk(p_tag, 'eligible', t + interval '3 hours', 'abandoned_pre_disclosure');
    when 'Ep' then e := _m5i.mk(p_tag, 'eligible', t - interval '1 hour', 'call_now');
    when 'Eh' then
      e := _m5i.mk(p_tag);
      a := _m5i.dial(e, t - interval '1 day');
      perform _m5i.ev(a, 'call.answered', t - interval '1 day' + interval '9 seconds');
      perform _m5i.ev(a, 'sip.participant_left', t - interval '1 day' + interval '30 seconds');
    when 'A' then
      e := _m5i.mk(p_tag);
      a := _m5i.dial(e, t - 10 * m);
      perform _m5i.ev(a, 'sip.originate_timeout', t - 9 * m);
    when 'S' then
      e := _m5i.mk(p_tag);
      r := _m5i.book(e, t + interval '3 hours', t - interval '1 hour');
    when 'R' then
      e := _m5i.mk(p_tag);
      a := _m5i.talk(e, t - 30 * m);
      perform _m5i.ev(a, 'sip.participant_left', t - 20 * m, null, 'reconciliation');
    when 'W' then
      e := _m5i.mk(p_tag);
      a := _m5i.talk(e, _m5i.ist(-1, 20, 50));
      perform _m5i.ev(a, 'sip.participant_left', _m5i.ist(-1, 21, 5), null, 'reconciliation');
    when 'N' then e := _m5i.mk(p_tag, 'abandoned_no_answer', p_terminal => _m5i.ist(-9, 12, 0));
    when 'O' then
      e := _m5i.mk(p_tag, 'opted_out', p_terminal => _m5i.ist(-9, 12, 0));
      perform screening_v2.suppress_candidate_phone(_m5i.id('cand', p_tag), 'candidate_opt_out', 'candidate', null, _m5i.ist(-9, 12, 0));
  end case;
  if (_m5i.e(e)).state is distinct from (case p_kind when 'A' then 'awaiting_retry' when 'S' then 'scheduled' when 'R' then 'reconnecting'
       when 'W' then 'scheduled' when 'N' then 'abandoned_no_answer' when 'O' then 'opted_out' else 'eligible' end) then
    raise exception 'm065_indep fixture: prior % is %', p_kind, (_m5i.e(e)).state;
  end if;
  return e;
end;
$$;

-- The prior state, then the person rings at t and must reach the bot. Answers
-- {eng, att, epoch, before (row image before the call; null for a new cycle), appts}.
create function _m5i.start(p_kind text, p_tag text, t timestamptz) returns jsonb language plpgsql as $$
declare e uuid; r jsonb; b jsonb; ap jsonb; w text;
begin
  perform _m5i.on();
  e := _m5i.prior(p_kind, p_tag, t);
  b := _m5i.ei(e); ap := _m5i.appts(e);
  r := _m5i.ring(p_tag, _m5i.phone(p_tag), t);
  if r ->> 'route' is distinct from 'bot' then
    raise exception 'm065_indep: prior % at % did not reach the bot: % row %', p_kind, t, r, to_jsonb(_m5i.row(p_tag));
  end if;
  w := case p_kind when 'A' then 'awaiting_retry' when 'S' then 'scheduled' when 'W' then 'scheduled' when 'R' then 'reconnecting' else 'eligible' end;
  return jsonb_build_object('kind', p_kind, 'tag', p_tag, 'eng', r ->> 'engagement_id', 'att', r ->> 'attempt_id', 'epoch', r -> 'epoch',
    'before', case when p_kind in ('N', 'O') then null else b end, 'appts', case when p_kind in ('N', 'O') then '[]'::jsonb else ap end,
    'state', w, 'closed', case when p_kind in ('N', 'O') then b end, 'answer', r,
    'next', case when p_kind in ('N', 'O') then null else b -> 'next_eligible_at' end);
end;
$$;

-- "Put back exactly as it was": the state after an inbound attempt that never reached a conversation.
create function _m5i.exact(x jsonb, p_end timestamptz, p_reason text, p_what text) returns void language plpgsql as $$
declare e uuid := (x ->> 'eng')::uuid; a screening_v2.phone_call_attempts%rowtype; i screening_v2.phone_inbound_calls%rowtype;
  l text := p_what || ', from ' || (x ->> 'kind') || ': '; nx timestamptz := (x ->> 'next')::timestamptz;
begin
  a := _m5i.a((x ->> 'att')::uuid);
  if x -> 'before' <> 'null'::jsonb then
    perform _m5i.same(l || 'every column of the screening is as before the call', x -> 'before', _m5i.ei(e),
                      array['version', 'updated_at', 'next_eligible_at']);
  else
    perform _m5i.eq(l || 'the new cycle waits as eligible, inbound-only', 'eligible/true', (_m5i.e(e)).state || '/' || (_m5i.e(e)).inbound_only);
  end if;
  perform _m5i.eq(l || 'the next outbound time is unchanged (due or empty: only the two-minute guard)',
    (case when nx is null or nx <= p_end then p_end + interval '120 seconds' else nx end)::text, (_m5i.e(e)).next_eligible_at::text);
  perform _m5i.eq(l || 'the attempt ends uncharged', 'inbound/abandoned/infra_deferred/-/-',
    concat_ws('/', a.kind, a.state, a.abandon_reason, coalesce(a.outcome_class, '-'), coalesce(a.rejection, '-')));
  perform _m5i.ok(l || 'the lease is released', a.lease_token is null and a.lease_owner is null and a.ended_at = p_end, to_jsonb(a)::text);
  perform _m5i.same(l || 'bookings untouched', jsonb_build_object('a', x -> 'appts'), jsonb_build_object('a', _m5i.appts(e)));
  perform _m5i.eq(l || 'one audit row with the reason', '1', _m5i.audits(a.id, 'phone_attempt_ended', 'inbound_' || p_reason)::text);
  i := _m5i.row(x ->> 'tag');
  perform _m5i.eq(l || 'the call row falls back to the recorded message', concat_ws('/', 'recorded', p_reason, p_end::text, e::text),
    concat_ws('/', i.route, i.bot_fallback, i.greeted_at::text, i.matched_engagement_id::text));
  perform _m5i.eq(l || 'an inbound call is not a reached dial', (select count(*)::text from screening_v2.phone_call_attempts q
      where q.engagement_id = e and q.kind <> 'inbound' and (q.state <> 'abandoned' or q.abandon_reason is distinct from 'infra_deferred')),
    screening_v2.phone_engagement_reached_dials(e)::text);
end;
$$;

-- "Ended before consent": nothing charged, the booking and a kept reconnect stay, anything else waits for tomorrow's window.
create function _m5i.restored(x jsonb, p_end timestamptz, p_what text, p_outcome text default 'abandoned_pre_disclosure',
                              p_note text default null, p_marker boolean default null) returns void language plpgsql as $$
declare e uuid := (x ->> 'eng')::uuid; a screening_v2.phone_call_attempts%rowtype; k text := x ->> 'kind';
  l text := p_what || ', from ' || k || ': '; nx timestamptz := (x ->> 'next')::timestamptz; w text;
begin
  a := _m5i.a((x ->> 'att')::uuid);
  w := case x ->> 'state' when 'awaiting_retry' then 'eligible' else x ->> 'state' end;
  if x -> 'before' <> 'null'::jsonb then
    perform _m5i.same(l || 'every other column of the screening is as before the call', x -> 'before', _m5i.ei(e),
                      array['version', 'updated_at', 'next_eligible_at', 'state', 'last_attempt_at']);
  end if;
  perform _m5i.eq(l || 'back in its state', w, (_m5i.e(e)).state);
  perform _m5i.eq(l || 'next outbound time',
    (case when w in ('scheduled', 'reconnecting') then nx
          else greatest(nx, ((_m5i.date(p_end) + 1) + time '09:00') at time zone 'Asia/Kolkata') end)::text,
    (_m5i.e(e)).next_eligible_at::text);
  perform _m5i.eq(l || 'the attempt ends uncharged and unmarked', concat_ws('/', 'ended', p_outcome, '-', coalesce(p_note, '-')),
    concat_ws('/', a.state, a.outcome_class, coalesce(a.rejection, '-'), coalesce(a.inbound_note, '-')));
  perform _m5i.ok(l || 'the lease is released', a.lease_token is null and a.lease_owner is null and a.ended_at = p_end, to_jsonb(a)::text);
  perform _m5i.same(l || 'bookings untouched', jsonb_build_object('a', x -> 'appts'), jsonb_build_object('a', _m5i.appts(e)));
  perform _m5i.eq(l || 'do-not-call list unchanged', (case when k = 'O' then 1 else 0 end)::text, _m5i.sups((_m5i.e(e)).candidate_id)::text);
  if k in ('N', 'O') then
    perform _m5i.eq(l || 'the inbound-only mark', coalesce(p_marker, true)::text, (_m5i.e(e)).inbound_only::text);
  end if;
end;
$$;
create function _m5i.date(p timestamptz) returns date language sql stable as $$ select (p at time zone 'Asia/Kolkata')::date; $$;
create function _m5i.answered(x jsonb, p_at timestamptz) returns jsonb language sql volatile as $$
  select _m5i.ev((x ->> 'att')::uuid, 'call.answered', p_at);
$$;
-- The inbound call reaches a consented conversation. A resumed session keeps its consent.
create function _m5i.converse(x jsonb, p_at timestamptz) returns uuid language plpgsql as $$
declare a uuid := (x ->> 'att')::uuid; e uuid := (x ->> 'eng')::uuid; s uuid; r jsonb;
begin
  perform _m5i.answered(x, p_at);
  perform _m5i.ev(a, 'classify.human', p_at + interval '2 seconds');
  s := (_m5i.e(e)).session_id;
  if s is not null then
    r := _m5i.ev(a, 'consent.resumed', p_at + interval '20 seconds');
  else
    s := _m5i.session(e, p_at);
    r := _m5i.ev(a, 'disclosure.delivered', p_at + interval '20 seconds');
  end if;
  if (_m5i.e(e)).state is distinct from 'in_call' then
    raise exception 'm065_indep: consent on an inbound call from % answered %', x ->> 'kind', r;
  end if;
  perform _m5i.bind(e, a, s);
  return s;
end;
$$;

-- Nobody on the do-not-call list is ever diallable: every engagement of the person and of the number, at every
-- time, in every list, through both admission doors, with every sweep run first.
create function _m5i.never(p_what text, p_cand uuid, p_from timestamptz) returns void language plpgsql as $$
declare u timestamptz; g record; v text; bad text := ''; n integer := 0; j jsonb;
begin
  foreach u in array array[p_from + interval '3 minutes', p_from + interval '6 hours', _m5i.ist(1, 9, 1), _m5i.ist(1, 15, 0),
                           _m5i.ist(2, 11, 0), _m5i.ist(8, 11, 0), _m5i.ist(40, 11, 0)] loop
    perform screening_v2.reclaim_phone_attempt_leases(50, u);
    perform screening_v2.sweep_phone_day_rolled(50, u);
    perform screening_v2.sweep_phone_same_day_retry(50, u);
    perform screening_v2.expire_phone_appointments(900, 50, u);
    for g in select e.id, e.state from screening_v2.phone_engagements e join screening_v2.candidates c on c.id = e.candidate_id
              where c.phone_e164 = (select phone_e164 from screening_v2.candidates where id = p_cand) or c.id = p_cand loop
      n := n + 1;
      v := _m5i.lists(g.id, u);
      if v <> 'none' or screening_v2.phone_due_row_dialable(g.id, u) then bad := bad || format('%s %s listed %s; ', to_char(u, 'DD HH24:MI'), g.state, v); end if;
      foreach v in array array['initial', 'no_answer_retry', 'scheduled', 'reconnect'] loop
        if _m5i.would(g.id, u, v) = 'ok' then bad := bad || format('%s %s admitted as %s; ', to_char(u, 'DD HH24:MI'), g.state, v); end if;
      end loop;
    end loop;
  end loop;
  perform _m5i.ok(p_what || ': never diallable afterwards (' || n || ' looks)', bad = '' and n > 0, 'expected no list and no admission, actual: ' || bad);
  perform _m5i.ok(p_what || ': still on the do-not-call list', _m5i.sups(p_cand) >= 1, 'expected a row, actual none');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- G2. Do-not-call.
-- ═════════════════════════════════════════════════════════════════════
-- Three people on the list: an opted-out screening (O), a waiting screening whose number an operator listed
-- (E), and a booked one (S). Every way the inbound call can end, then every list, both admissions, 40 days.
do $$
declare k text; w text;
begin
  foreach k in array array['O', 'E', 'S', 'R'] loop
    foreach w in array array['unbridged', 'lease', 'hang-up', 'busy', 'wrong person', 'consent failed', 'refused', 'stop calling',
                             'completed', 'aborted', 'drop', 'late drop', 'call later', 'not interested', 'opt-out in call', 'lease after answer',
                             'press 1', 'booking'] loop
      perform _m5i.crit('G2-' || k || '-' || replace(w, ' ', '_'), 'do-not-call person rings (' || k || '), call ends: ' || w, format($q$
declare
  k text := %1$L; w text := %2$L; t timestamptz := _m5i.ist(0, 11, 0); x jsonb; a uuid; e uuid; c uuid; s uuid; n integer; m interval := interval '1 minute';
begin
  if w = 'late drop' then
    if k = 'S' then perform _m5i.ok('a booking after 21:00 cannot exist', true); return; end if;
    t := _m5i.ist(0, 20, 50);
  end if;
  perform _m5i.on();
  c := _m5i.id('cand', 'g2');
  if k = 'O' then
    x := _m5i.start(k, 'g2', t);
  else
    perform _m5i.prior(k, 'g2', t);
    -- listed while the screening stays open (the number was listed elsewhere, or listed by hand)
    insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source, created_at)
    values (c, _m5i.dig(_m5i.phone('g2')), 'operator', 'operator', t - m);
    x := _m5i.ring('g2', _m5i.phone('g2'), t);
    perform _m5i.eq('a listed person may ring us and be screened', 'bot', x ->> 'route');
    x := jsonb_build_object('kind', k, 'tag', 'g2', 'eng', x ->> 'engagement_id', 'att', x ->> 'attempt_id');
  end if;
  a := (x ->> 'att')::uuid; e := (x ->> 'eng')::uuid; n := _m5i.sups(c);
  perform _m5i.ok('during the call: in no list', _m5i.lists(e, t + interval '10 seconds') = 'none', _m5i.lists(e, t + interval '10 seconds'));
  case w
    when 'unbridged' then perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'caller_left', t + interval '9 seconds');
    when 'lease' then perform screening_v2.reclaim_phone_attempt_leases(50, t + 2 * m);
    when 'hang-up' then perform _m5i.answered(x, t + interval '5 seconds'); perform _m5i.ev(a, 'sip.participant_left', t + interval '20 seconds');
    when 'busy' then perform _m5i.answered(x, t + interval '5 seconds');
      perform _m5i.ev(a, 'candidate.deferred_pre_disclosure', t + interval '20 seconds', '{"inbound_deferral":"busy"}');
    when 'wrong person' then perform _m5i.answered(x, t + interval '5 seconds');
      perform _m5i.ev(a, 'candidate.deferred_pre_disclosure', t + interval '20 seconds', '{"inbound_deferral":"wrong_person"}');
    when 'consent failed' then perform _m5i.answered(x, t + interval '5 seconds'); perform _m5i.ev(a, 'consent.failed', t + interval '20 seconds');
    when 'refused' then perform _m5i.answered(x, t + interval '5 seconds'); perform _m5i.ev(a, 'disclosure.refused', t + interval '20 seconds');
    when 'stop calling' then perform _m5i.answered(x, t + interval '5 seconds'); perform _m5i.ev(a, 'candidate.opt_out', t + interval '20 seconds');
    when 'completed' then s := _m5i.converse(x, t + interval '5 seconds'); perform _m5i.score(s, t + 8 * m); perform _m5i.ev(a, 'assessment.completed', t + 9 * m);
    when 'aborted' then s := _m5i.converse(x, t + interval '5 seconds'); perform _m5i.ev(a, 'assessment.aborted', t + 9 * m);
    when 'drop', 'late drop' then s := _m5i.converse(x, t + interval '5 seconds');
      perform _m5i.ev(a, 'sip.participant_left', case when w = 'drop' then t + 5 * m else _m5i.ist(0, 21, 5) end, null, 'reconciliation');
      if k = 'O' then perform _m5i.ok('consent does not lift the never-dial mark of an opted-out person', (_m5i.e(e)).inbound_only, 'inbound_only is false'); end if;
    when 'call later' then s := _m5i.converse(x, t + interval '5 seconds'); perform _m5i.ev(a, 'callback.deferred_in_call', t + 3 * m);
    when 'not interested' then s := _m5i.converse(x, t + interval '5 seconds'); perform _m5i.ev(a, 'candidate.not_interested', t + 3 * m);
    when 'opt-out in call' then s := _m5i.converse(x, t + interval '5 seconds'); perform _m5i.ev(a, 'candidate.opt_out', t + 3 * m);
    when 'lease after answer' then perform _m5i.answered(x, t + interval '5 seconds'); perform screening_v2.reclaim_phone_attempt_leases(50, t + 5 * m);
    when 'press 1' then perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'deadline', t + interval '9 seconds');
      perform screening_v2.phone_callback_digits(_m5i.cu('g2'), '1', _m5i.phone('g2'), t + interval '30 seconds');
      perform screening_v2.phone_callback_hangup(_m5i.cu('g2'), 40, t + interval '40 seconds');
    when 'booking' then perform _m5i.answered(x, t + interval '5 seconds'); perform _m5i.ev(a, 'candidate.deferred_pre_disclosure', t + interval '20 seconds');
      perform _m5i.dry(format('select _m5i.book(%%L, %%L, %%L)', e, _m5i.ist(1, 12, 0), t + m));
      perform _m5i.book(e, _m5i.ist(1, 12, 0), t + m, (select version from screening_v2.phone_appointments where engagement_id = e and status in ('scheduled','confirmed')));
  end case;
  perform _m5i.ok('no inbound path takes a row off the list', _m5i.sups(c) >= n, format('expected at least %%s actual %%s', n, _m5i.sups(c)));
  perform _m5i.never('after the call', c, t + 15 * m);
end
$q$, k, w));
    end loop;
  end loop;
end;
$$;

select _m5i.crit('G2-missing_row', 'an opted-out screening without a do-not-call row gets one before it is screened', $q$
declare e uuid; r jsonb; t timestamptz := _m5i.ist(0, 11, 0); c uuid := _m5i.id('cand', 'g2m'); s screening_v2.phone_suppressions%rowtype;
begin
  perform _m5i.on();
  e := _m5i.mk('g2m', 'opted_out');
  perform _m5i.eq('fixture: no row yet', '0', _m5i.sups(c)::text);
  r := _m5i.ring('g2m', _m5i.phone('g2m'), t);
  perform _m5i.eq('the caller is screened', 'bot', r ->> 'route');
  select * into s from screening_v2.phone_suppressions where candidate_id = c;
  perform _m5i.eq('a row for the person and the number', 'candidate_opt_out/candidate/' || _m5i.dig(_m5i.phone('g2m')),
    concat_ws('/', s.reason, s.source, s.phone_sha256));
  perform screening_v2.end_phone_inbound_attempt_unbridged((r ->> 'attempt_id')::uuid, 'deadline', t + interval '8 seconds');
  perform _m5i.never('after it', c, t + interval '2 minutes');
end $q$);

select _m5i.crit('G2-second_record', 'an opted-out record and an open record on one number: the number stays undiallable', $q$
declare e uuid; f uuid; r jsonb; t timestamptz := _m5i.ist(0, 11, 0);
begin
  perform _m5i.on();
  e := _m5i.prior('O', 'g2p', t);
  f := _m5i.mk('g2q', 'eligible', null, null, null, _m5i.phone('g2p'));
  perform _m5i.eq('fixture: the open record is not diallable before the call', 'none', _m5i.lists(f, t));
  r := _m5i.ring('g2q', _m5i.phone('g2p'), t);
  perform _m5i.eq('the open screening is picked', f::text, r ->> 'engagement_id');
  perform _m5i.answered(jsonb_build_object('att', r ->> 'attempt_id'), t + interval '4 seconds');
  perform _m5i.ev((r ->> 'attempt_id')::uuid, 'candidate.deferred_pre_disclosure', t + interval '20 seconds', '{"inbound_deferral":"busy"}');
  perform _m5i.never('after the call', _m5i.id('cand', 'g2p'), t + interval '2 minutes');
end $q$);

select _m5i.crit('G2-opt_out_reaches_all', 'an opt-out heard on an inbound call stops every other screening of the person and the number', $q$
declare x jsonb; f uuid; h uuid; t timestamptz := _m5i.ist(0, 11, 0);
begin
  x := _m5i.start('E', 'g2r', t);
  f := _m5i.mk('g2s', 'eligible', null, null, _m5i.id('cand', 'g2r'));
  h := _m5i.mk('g2t', 'eligible', null, null, null, _m5i.phone('g2r'));
  perform _m5i.answered(x, t + interval '4 seconds');
  perform _m5i.ev((x ->> 'att')::uuid, 'candidate.opt_out', t + interval '20 seconds');
  perform _m5i.eq('the screening is closed as opted out', 'opted_out', (_m5i.e((x ->> 'eng')::uuid)).state);
  perform _m5i.never('the caller', _m5i.id('cand', 'g2r'), t + interval '2 minutes');
  perform _m5i.never('the other record', _m5i.id('cand', 'g2t'), t + interval '2 minutes');
end $q$);

select _m5i.crit('G2-marker_rule', 'the never-dial mark is not lifted for a listed person, not even by the recruiter', $q$
declare x jsonb; e uuid; t timestamptz := _m5i.ist(0, 11, 0);
begin
  x := _m5i.start('O', 'g2u', t); e := (x ->> 'eng')::uuid;
  perform screening_v2.end_phone_inbound_attempt_unbridged((x ->> 'att')::uuid, 'deadline', t + interval '8 seconds');
  perform _m5i.eq('hold, candidate asks', 'suppressed', screening_v2.phone_inbound_marker_hold(e, false));
  perform _m5i.eq('hold, recruiter asks', 'suppressed', screening_v2.phone_inbound_marker_hold(e, true));
  perform _m5i.eq('clear, candidate asks', 'suppressed', screening_v2.phone_inbound_clear_marker(e, t + interval '1 minute', false));
  perform _m5i.eq('clear, recruiter asks', 'suppressed', screening_v2.phone_inbound_clear_marker(e, t + interval '1 minute', true));
  perform _m5i.ok('the mark is still there', (_m5i.e(e)).inbound_only);
  -- Listed by number only, through another record.
  x := _m5i.start('N', 'g2v', t + interval '10 minutes'); e := (x ->> 'eng')::uuid;
  perform screening_v2.end_phone_inbound_attempt_unbridged((x ->> 'att')::uuid, 'deadline', t + interval '11 minutes');
  insert into screening_v2.phone_suppressions (phone_sha256, reason, source, created_at) values (_m5i.dig(_m5i.phone('g2v')), 'dnd_registry', 'registry', t);
  perform _m5i.eq('listed by number only', 'suppressed', screening_v2.phone_inbound_clear_marker(e, t + interval '12 minutes', true));
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- G3. Nothing is used up, nothing is moved.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare k text; w text;
begin
  foreach k in array array['E', 'Ef', 'Ep', 'Eh', 'A', 'S', 'R', 'W', 'N', 'O'] loop
    foreach w in array array['caller_left', 'deadline', 'barrier', 'room_error', 'session_error', 'dial_failed', 'replay',
                             'worker_no_join', 'worker_refused', 'header_mismatch'] loop
      continue when k not in ('E', 'A', 'S') and w not in ('caller_left', 'deadline', 'header_mismatch');
      perform _m5i.crit('G3-exact-' || k || '-' || w, 'never bridged (' || w || ') puts the screening back exactly, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); r jsonb;
begin
  x := _m5i.start(%1$L, 'g3', t);
  r := screening_v2.end_phone_inbound_attempt_unbridged((x ->> 'att')::uuid, %2$L, t + interval '7 seconds');
  perform _m5i.eq('answer', 'ended', r ->> 'status');
  perform _m5i.exact(x, t + interval '7 seconds', %2$L, 'unbridged');
end $q$, k, w));
    end loop;
    perform _m5i.crit('G3-admission-' || k, 'what the admission saves and writes, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); a screening_v2.phone_call_attempts%%rowtype; g screening_v2.phone_engagements%%rowtype;
begin
  x := _m5i.start(%1$L, 'g3', t);
  a := _m5i.a((x ->> 'att')::uuid); g := _m5i.e((x ->> 'eng')::uuid);
  perform _m5i.eq('an inbound attempt, admitted, day sequence 1, one-minute lease', concat_ws('|', 'inbound', 'admitted', '1', (t + interval '60 seconds')::text),
    concat_ws('|', a.kind, a.state, a.ist_day_seq, a.lease_expires_at::text));
  perform _m5i.eq('the lease names its owner and is held', 'm065i-in/true', a.lease_owner || '/' || (a.lease_token is not null));
  perform _m5i.eq('the state before the call is saved', x ->> 'state', a.inbound_prior_state);
  perform _m5i.eq('the engagement state for the reclaim', case x ->> 'state' when 'awaiting_retry' then 'eligible' else x ->> 'state' end, a.prior_engagement_state);
  if x ->> 'kind' in ('N', 'O') then
    perform _m5i.ok('a new cycle has no outbound time of its own to save', a.inbound_prior_next_eligible_at is null or a.inbound_prior_next_eligible_at <= t, a.inbound_prior_next_eligible_at::text);
  else
    perform _m5i.eq('the next outbound time is saved', ((x ->> 'next')::timestamptz)::text, a.inbound_prior_next_eligible_at::text);
  end if;
  if x -> 'before' <> 'null'::jsonb then
    perform _m5i.eq('the reason is saved', x -> 'before' ->> 'state_reason', a.inbound_prior_state_reason);
    perform _m5i.eq('the last dial time is saved', ((x -> 'before' ->> 'last_attempt_at')::timestamptz)::text, a.inbound_prior_last_attempt_at::text);
  end if;
  perform _m5i.eq('the screening is on the phone', concat_ws('|', 'dialing', '-', t::text), concat_ws('|', g.state, coalesce(g.state_reason, '-'), g.last_attempt_at::text));
  perform _m5i.same('bookings untouched by the admission', jsonb_build_object('a', x -> 'appts'), jsonb_build_object('a', _m5i.appts(g.id)));
  perform _m5i.eq('the answer names the attempt''s epoch and people', concat_ws('/', a.epoch, g.candidate_id, g.role_id, coalesce(g.session_id::text, '-')),
    concat_ws('/', x -> 'answer' ->> 'epoch', x -> 'answer' ->> 'candidate_id', x -> 'answer' ->> 'role_id', coalesce(x -> 'answer' ->> 'existing_session_id', '-')));
end $q$, k));
  end loop;
end;
$$;

-- The same outbound story twice, once with inbound calls in between: every outbound counter and time must agree.
select _m5i.crit('G3-twin-same_day', 'unbridged inbound calls between the dials change nothing in the outbound story', $q$
declare e uuid; f uuid; a uuid; b uuid; r jsonb; t timestamptz := _m5i.ist(0, 10, 0); u timestamptz; n integer := 0; i integer;
  skip text[] := array['id', 'application_link_id', 'candidate_id', 'created_at', 'updated_at', 'version'];
  d record; v text;
begin
  perform _m5i.on();
  e := _m5i.mk('g3-plain'); f := _m5i.mk('g3-called');
  foreach u in array array[t, t + interval '5 hours', _m5i.ist(1, 10, 0)] loop
    n := n + 1;
    -- two calls before each outbound dial, all never bridged
    for i in 1..2 loop
      if (_m5i.e(f)).terminal_at is null then
        r := _m5i.ring('g3tw' || n || i, _m5i.phone('g3-called'), u - make_interval(mins => 40 - 10 * i));
        perform _m5i.eq('dial ' || n || ', call ' || i || ' reaches the bot', 'bot', r ->> 'route');
        perform screening_v2.end_phone_inbound_attempt_unbridged((r ->> 'attempt_id')::uuid, 'caller_left', u - make_interval(mins => 39 - 10 * i));
      end if;
    end loop;
    perform screening_v2.sweep_phone_day_rolled(50, u);
    perform screening_v2.sweep_phone_same_day_retry(50, u);
    perform _m5i.eq('dial ' || n || ': the same admission answer', _m5i.would(e, u), _m5i.would(f, u));
    perform _m5i.eq('dial ' || n || ': the same list', _m5i.lists(e, u), _m5i.lists(f, u));
    a := _m5i.dial(e, u); b := _m5i.dial(f, u);
    perform _m5i.ev(a, 'sip.originate_timeout', u + interval '40 seconds'); perform _m5i.ev(b, 'sip.originate_timeout', u + interval '40 seconds');
    perform _m5i.same('after dial ' || n || ': the same screening row', _m5i.ei(e) - skip - 'next_eligible_at' - 'consent_record_id', _m5i.ei(f) - skip - 'next_eligible_at' - 'consent_record_id');
    perform _m5i.ok('after dial ' || n || ': the next time is not later than the untouched twin''s',
      coalesce((_m5i.e(f)).next_eligible_at, u) <= greatest(coalesce((_m5i.e(e)).next_eligible_at, u), u + interval '40 seconds'),
      format('expected %s actual %s', (_m5i.e(e)).next_eligible_at, (_m5i.e(f)).next_eligible_at));
  end loop;
  perform _m5i.eq('both closed after the third dial', 'abandoned_no_answer', (_m5i.e(f)).state);
  perform _m5i.eq('reached dials', screening_v2.phone_engagement_reached_dials(e)::text, screening_v2.phone_engagement_reached_dials(f)::text);
end $q$);

select _m5i.crit('G3-twin-three_calls', 'answered inbound calls that end before consent do not use up the three outbound calls', $q$
declare e uuid; a uuid; r jsonb; x jsonb; i integer; u timestamptz; w text[] := array['sip.participant_left', 'candidate.deferred_pre_disclosure', 'consent.failed'];
begin
  perform _m5i.on();
  e := _m5i.mk('g3-lim');
  for i in 0..2 loop
    u := _m5i.ist(i, 10, 0);
    perform _m5i.eq('day ' || i || ': the outbound call is still allowed', 'ok/due', _m5i.would(e, u) || '/' || _m5i.lists(e, u));
    exit when _m5i.would(e, u) <> 'ok';
    a := _m5i.dial(e, u);
    if i < 2 then
      perform _m5i.ev(a, 'call.answered', u + interval '9 seconds');
      perform _m5i.ev(a, 'candidate.deferred_pre_disclosure', u + interval '40 seconds');
      r := _m5i.ring('g3l' || i, _m5i.phone('g3-lim'), u + interval '2 hours');
      perform _m5i.eq('day ' || i || ': the caller reaches the bot', 'bot', r ->> 'route');
      perform _m5i.answered(jsonb_build_object('att', r ->> 'attempt_id'), u + interval '2 hours 4 seconds');
      perform _m5i.ev((r ->> 'attempt_id')::uuid, w[i + 1], u + interval '2 hours 25 seconds');
      perform _m5i.eq('day ' || i || ': reached dials count only our own calls', (i + 1)::text, screening_v2.phone_engagement_reached_dials(e)::text);
      perform _m5i.eq('day ' || i || ': next outbound time as without the call', _m5i.ist(i + 1, 9, 0)::text, (_m5i.e(e)).next_eligible_at::text);
      perform _m5i.eq('day ' || i || ': still open', 'eligible', (_m5i.e(e)).state);
    end if;
  end loop;
end $q$);

select _m5i.crit('G3-hang-up_cap', 'inbound hang-ups before consent do not count toward the hang-up or rejection limits', $q$
declare e uuid; r jsonb; i integer; u timestamptz;
begin
  perform _m5i.on(); perform _m5i.rules(2, false);
  e := _m5i.mk('g3-cap');
  for i in 1..5 loop
    u := _m5i.ist(0, 10 + i, 0);
    r := _m5i.ring('g3c' || i, _m5i.phone('g3-cap'), u);
    perform _m5i.eq('call ' || i || ' reaches the bot', 'bot', r ->> 'route');
    perform _m5i.answered(jsonb_build_object('att', r ->> 'attempt_id'), u + interval '3 seconds');
    perform _m5i.ev((r ->> 'attempt_id')::uuid, 'sip.participant_left', u + interval '6 seconds');
  end loop;
  perform _m5i.eq('still waiting for its outbound call', 'eligible', (_m5i.e(e)).state);
  perform _m5i.eq('no rejection anywhere', '0', (select count(*)::text from screening_v2.phone_call_attempts where engagement_id = e and rejection is not null));
  perform _m5i.eq('the outbound call the next morning', 'ok/due', _m5i.would(e, _m5i.ist(1, 9, 1)) || '/' || _m5i.lists(e, _m5i.ist(1, 9, 1)));
end $q$);

select _m5i.crit('G3-same_day_retry', 'the pending same-day retry survives an unbridged call at its own time', $q$
declare x jsonb; e uuid; t timestamptz := _m5i.ist(0, 11, 0); u timestamptz := _m5i.ist(0, 10, 50) + interval '5 hours';
begin
  x := _m5i.start('A', 'g3s', t); e := (x ->> 'eng')::uuid;
  perform screening_v2.end_phone_inbound_attempt_unbridged((x ->> 'att')::uuid, 'caller_left', t + interval '5 seconds');
  perform screening_v2.sweep_phone_same_day_retry(50, u - interval '1 minute');
  perform _m5i.eq('not released early', 'awaiting_retry', (_m5i.e(e)).state);
  perform screening_v2.sweep_phone_same_day_retry(50, u);
  perform _m5i.eq('released five hours after the real dial', 'eligible', (_m5i.e(e)).state);
  perform _m5i.eq('and dialled', 'ok/due', _m5i.would(e, u) || '/' || _m5i.lists(e, u));
end $q$);

select _m5i.crit('G3-person_day', 'an inbound call does not use the person''s one-dial day of another screening', $q$
declare x jsonb; f uuid; t timestamptz := _m5i.ist(0, 11, 0);
begin
  f := _m5i.mk('g3-oth', 'eligible');
  x := _m5i.start('E', 'g3p', t);
  update screening_v2.candidates set phone_e164 = _m5i.phone('g3p') where id = _m5i.id('cand', 'g3-oth');
  perform _m5i.eq('while the caller is on the line the number is not dialled', 'candidate_call_in_flight/none', _m5i.would(f, t + interval '5 seconds') || '/' || _m5i.lists(f, t + interval '5 seconds'));
  perform _m5i.answered(x, t + interval '4 seconds');
  perform _m5i.ev((x ->> 'att')::uuid, 'sip.participant_left', t + interval '20 seconds');
  perform _m5i.eq('afterwards the other screening may be dialled', 'ok/due', _m5i.would(f, t + interval '10 minutes') || '/' || _m5i.lists(f, t + interval '10 minutes'));
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- G4. The state table, row by row. Rows 1 to 5 share one function (the hang-up callback that calls it is not
-- in this migration): G3-exact covers their reasons; here the by-call-id door, the replay, and the rest.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare k text; w text; ty text; meta text; oc text; note text; ph text;
begin
  foreach k in array array['E', 'Ef', 'A', 'S', 'R', 'W', 'N', 'O'] loop
    perform _m5i.crit('G4-01_03-' || k, 'rows 1 to 3: ended by its call id before the answer, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); r jsonb; g jsonb;
begin
  x := _m5i.start(%1$L, 'g4', t);
  r := screening_v2.end_phone_inbound_attempt_for_call(_m5i.cu('g4'), 'caller_left', t + interval '6 seconds');
  perform _m5i.eq('answer', 'ended', r ->> 'status');
  perform _m5i.exact(x, t + interval '6 seconds', 'caller_left', 'rows 1-3');
  g := _m5i.ei((x ->> 'eng')::uuid) || jsonb_build_object('att', to_jsonb(_m5i.a((x ->> 'att')::uuid)), 'row', to_jsonb(_m5i.row('g4')));
  r := screening_v2.end_phone_inbound_attempt_for_call(_m5i.cu('g4'), 'deadline', t + interval '9 seconds');
  perform _m5i.eq('called twice', 'already_ended', r ->> 'status');
  perform _m5i.same('called twice: nothing changes', g, _m5i.ei((x ->> 'eng')::uuid) || jsonb_build_object('att', to_jsonb(_m5i.a((x ->> 'att')::uuid)), 'row', to_jsonb(_m5i.row('g4'))));
end $q$, k));
    perform _m5i.crit('G4-04-' || k, 'row 4: the same call delivered again before the bridge, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); r jsonb;
begin
  x := _m5i.start(%1$L, 'g4', t);
  r := _m5i.ring('g4', _m5i.phone('g4'), t + interval '5 seconds');
  perform _m5i.eq('the recorded message', 'recorded/open', concat_ws('/', r ->> 'route', r ->> 'greeting'));
  perform _m5i.exact(x, t + interval '5 seconds', 'replay', 'row 4');
end $q$, k));
    perform _m5i.crit('G4-06-' || k, 'row 6: the lease expires before the answer, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0);
begin
  x := _m5i.start(%1$L, 'g4', t);
  perform screening_v2.reclaim_phone_attempt_leases(50, t + interval '59 seconds');
  perform _m5i.eq('the lease is kept for a minute', 'admitted', (_m5i.a((x ->> 'att')::uuid)).state);
  perform screening_v2.reclaim_phone_attempt_leases(50, t + interval '61 seconds');
  perform _m5i.exact(x, t + interval '61 seconds', 'lease_reclaimed', 'row 6');
end $q$, k));
    perform _m5i.crit('G4-07_09-' || k, 'rows 7 to 9: answered, human, machine, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); r jsonb; g jsonb; a uuid; n text;
begin
  x := _m5i.start(%1$L, 'g4', t); a := (x ->> 'att')::uuid; g := _m5i.ei((x ->> 'eng')::uuid);
  r := _m5i.answered(x, t + interval '4 seconds');
  perform _m5i.eq('row 7 answered', 'applied/answered_unclassified/' || (t + interval '4 seconds')::text, concat_ws('/', r ->> 'status', (_m5i.a(a)).state, (_m5i.a(a)).answered_at::text));
  perform _m5i.same('row 7: the screening does not move', g, _m5i.ei((x ->> 'eng')::uuid), array['version', 'updated_at']);
  r := _m5i.ev(a, 'classify.machine', t + interval '5 seconds');
  perform _m5i.eq('row 9 machine is ignored', 'unexpected_event/answered_unclassified/dialing', concat_ws('/', r ->> 'ignored_reason', (_m5i.a(a)).state, (_m5i.e((x ->> 'eng')::uuid)).state));
  r := _m5i.ev(a, 'classify.human', t + interval '6 seconds');
  perform _m5i.eq('row 8 human', 'applied/human/dialing', concat_ws('/', r ->> 'status', (_m5i.a(a)).state, (_m5i.e((x ->> 'eng')::uuid)).state));
  r := _m5i.ev(a, 'classify.machine', t + interval '7 seconds');
  perform _m5i.eq('row 9 machine after human is ignored too', 'unexpected_event/human', concat_ws('/', r ->> 'ignored_reason', (_m5i.a(a)).state));
  r := screening_v2.end_phone_inbound_attempt_unbridged(a, 'deadline', t + interval '8 seconds');
  perform _m5i.eq('an answered call is not ended by the unbridged end', 'answered/human', concat_ws('/', r ->> 'status', (_m5i.a(a)).state));
  perform _m5i.eq('nothing charged', '0/0', (_m5i.e((x ->> 'eng')::uuid)).no_answer_attempts - coalesce((x -> 'before' ->> 'no_answer_attempts')::integer, 0) || '/' || (_m5i.e((x ->> 'eng')::uuid)).provider_failures);
end $q$, k));
    foreach w in array array['call.no_answer', 'call.busy', 'call.failed', 'sip.originate_rejected_busy', 'sip.originate_timeout', 'sip.originate_rejected_transport'] loop
      continue when k not in ('E', 'A', 'S', 'R', 'N') ;
      perform _m5i.crit('G4-10-' || k || '-' || w, 'row 10: ' || w || ' before the answer charges nothing, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0);
begin
  x := _m5i.start(%1$L, 'g4', t);
  perform _m5i.ev((x ->> 'att')::uuid, %2$L, t + interval '6 seconds', null, case when %2$L like 'call.%%' then 'provider_callback' else 'livekit_webhook' end);
  perform _m5i.exact(x, t + interval '6 seconds', 'provider_event', 'row 10');
end $q$, k, w));
    end loop;
    -- Rows 11, 12a, 12b, 13, 14, 15, 16, 20: ends before consent, on a first leg and on a resumed one.
    foreach w in array array['11 left|sip.participant_left||abandoned_pre_disclosure|', '11 aborted|sip.connection_aborted||abandoned_pre_disclosure|',
        '11 left, seen by the sweep|sip.participant_left@reconciliation||abandoned_pre_disclosure|',
        '12a deferred|candidate.deferred_pre_disclosure||abandoned_pre_disclosure|', '12b busy|candidate.deferred_pre_disclosure|busy|abandoned_pre_disclosure|',
        '14 wrong person|candidate.deferred_pre_disclosure|wrong_person|abandoned_pre_disclosure|wrong_person',
        '15 wrong number|candidate.wrong_number||abandoned_pre_disclosure|wrong_person', '16 consent failed|consent.failed||consent_failed|'] loop
      ty := split_part(w, '|', 2); meta := split_part(w, '|', 3); oc := split_part(w, '|', 4); note := nullif(split_part(w, '|', 5), '');
      perform _m5i.crit('G4-' || replace(split_part(w, '|', 1), ' ', '_') || '-' || k, 'row ' || split_part(w, '|', 1) || ' before consent, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); r jsonb; a uuid; g jsonb;
begin
  x := _m5i.start(%1$L, 'g4', t); a := (x ->> 'att')::uuid;
  perform _m5i.answered(x, t + interval '4 seconds');
  perform _m5i.ev(a, 'classify.human', t + interval '8 seconds');
  r := _m5i.ev(a, split_part(%2$L, '@', 1), t + interval '25 seconds', case when %3$L <> '' then jsonb_build_object('inbound_deferral', %3$L) end,
               coalesce(nullif(split_part(%2$L, '@', 2), ''), 'internal'));
  perform _m5i.eq('applied', 'applied/-', concat_ws('/', r ->> 'status', coalesce(r ->> 'ignored_reason', '-')));
  perform _m5i.restored(x, t + interval '25 seconds', 'ended before consent', %4$L, %5$L, %1$L = 'O' or %3$L <> 'busy');
  g := _m5i.ei((x ->> 'eng')::uuid);
  perform _m5i.ev(a, 'sip.participant_left', t + interval '27 seconds', null, 'reconciliation');
  perform _m5i.same('a late hang-up after it changes nothing', g, _m5i.ei((x ->> 'eng')::uuid));
end $q$, k, ty, meta, oc, note));
    end loop;
    -- Rows 17 and 18: an explicit no, a stop-calling.
    foreach w in array array['disclosure.refused|disclosure_refused|17', 'candidate.opt_out|candidate_opt_out|18'] loop
      perform _m5i.crit('G4-' || split_part(w, '|', 3) || '-' || k, 'row ' || split_part(w, '|', 3) || ': ' || split_part(w, '|', 1) || ' closes and lists, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); r jsonb; a screening_v2.phone_call_attempts%%rowtype; g screening_v2.phone_engagements%%rowtype;
begin
  x := _m5i.start(%1$L, 'g4', t);
  perform _m5i.answered(x, t + interval '4 seconds');
  r := _m5i.ev((x ->> 'att')::uuid, %2$L, t + interval '25 seconds');
  a := _m5i.a((x ->> 'att')::uuid); g := _m5i.e((x ->> 'eng')::uuid);
  perform _m5i.eq('the screening is closed as opted out', concat_ws('/', 'applied', 'opted_out', %3$L, (t + interval '25 seconds')::text), concat_ws('/', r ->> 'status', g.state, g.state_reason, g.terminal_at::text));
  perform _m5i.eq('the attempt says so', 'ended/opt_out/opt_out_inbound/-', concat_ws('/', a.state, a.outcome_class, a.inbound_note, coalesce(a.rejection, '-')));
  perform _m5i.eq('on the do-not-call list', '1', _m5i.sups(g.candidate_id)::text);
  perform _m5i.eq('no live booking is left', '0', (select count(*)::text from screening_v2.phone_appointments where engagement_id = g.id and status in ('scheduled', 'confirmed')));
  if x -> 'appts' <> '[]'::jsonb and x ->> 'state' = 'scheduled' then
    perform _m5i.eq('the booking is cancelled with the reason', 'cancelled/engagement_cancelled', (select concat_ws('/', status, cancel_reason) from screening_v2.phone_appointments where engagement_id = g.id order by created_at desc, starts_at desc limit 1));
  end if;
end $q$, k, split_part(w, '|', 1), split_part(w, '|', 2)));
    end loop;
  end loop;
end;
$$;

-- Rows 19 to 21: the resumed leg (consent already given).
do $$
declare k text;
begin
  foreach k in array array['R', 'W'] loop
    perform _m5i.crit('G4-19-' || k, 'row 19: a resumed screening continues, its reconnect count is not reset, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); r jsonb; a uuid; e uuid; n integer; p integer;
begin
  x := _m5i.start(%1$L, 'g4', t); a := (x ->> 'att')::uuid; e := (x ->> 'eng')::uuid; n := (_m5i.e(e)).reconnects_used; p := (_m5i.e(e)).epoch;
  perform _m5i.answered(x, t + interval '4 seconds');
  r := _m5i.ev(a, 'consent.resumed', t + interval '20 seconds');
  perform _m5i.eq('in the call, epoch moved, reconnects kept', concat_ws('/', 'applied', 'in_call', p + 1, n), concat_ws('/', r ->> 'status', (_m5i.e(e)).state, (_m5i.e(e)).epoch, (_m5i.e(e)).reconnects_used));
  perform _m5i.eq('the attempt has the new epoch', (p + 1)::text, (_m5i.a(a)).epoch::text);
end $q$, k));
    perform _m5i.crit('G4-21-' || k, 'row 21: stop-calling or call-later on a resumed leg before it is confirmed, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); r jsonb; a uuid; e uuid;
begin
  x := _m5i.start(%1$L, 'g4', t); a := (x ->> 'att')::uuid; e := (x ->> 'eng')::uuid;
  perform _m5i.answered(x, t + interval '4 seconds');
  r := _m5i.ev(a, 'callback.deferred_in_call', t + interval '20 seconds');
  perform _m5i.eq('call later: tomorrow''s window, session detached', concat_ws('/', 'applied', 'eligible', _m5i.ist(1, 9, 0)::text, '-'),
    concat_ws('/', r ->> 'status', (_m5i.e(e)).state, (_m5i.e(e)).next_eligible_at::text, coalesce((_m5i.e(e)).session_id::text, '-')));
  perform _m5i.eq('call later: the outcome', 'ended/callback_deferred', (_m5i.a(a)).state || '/' || (_m5i.a(a)).outcome_class);
end $q$, k));
  end loop;
end;
$$;

-- Rows 22 to 30: inside the conversation.
do $$
declare k text;
begin
  foreach k in array array['E', 'A', 'S', 'R', 'N', 'O'] loop
    perform _m5i.crit('G4-22-' || k, 'row 22: consent starts the conversation, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); r jsonb; g screening_v2.phone_engagements%%rowtype; b jsonb; s uuid; a uuid; p integer;
begin
  x := _m5i.start(%1$L, 'g4', t); a := (x ->> 'att')::uuid; p := (_m5i.e((x ->> 'eng')::uuid)).epoch;
  s := _m5i.converse(x, t + interval '4 seconds');
  g := _m5i.e((x ->> 'eng')::uuid);
  perform _m5i.eq('in the call, epoch moved', 'in_call/' || (p + 1), g.state || '/' || g.epoch);
  if %1$L <> 'R' then perform _m5i.eq('reconnect budget starts fresh', '0', g.reconnects_used::text); end if;
  perform _m5i.eq('consent lifts the never-dial mark, except for an opted-out person', (%1$L = 'O')::text, g.inbound_only::text);
  b := _m5i.ei(g.id);
  if %1$L <> 'R' then
    perform _m5i.ev(a, 'disclosure.delivered', t + interval '40 seconds');
    perform _m5i.same('a second delivery of consent writes nothing', b, _m5i.ei(g.id));
  end if;
end $q$, k));
    perform _m5i.crit('G4-23_24-' || k, 'rows 23 and 24: completed and aborted close the screening and its bookings, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); s uuid; e uuid; w text;
begin
  foreach w in array array['assessment.completed', 'assessment.aborted'] loop
    x := _m5i.start(%1$L, 'g4' || left(w, 14), t); e := (x ->> 'eng')::uuid;
    s := _m5i.converse(x, t + interval '4 seconds');
    if w = 'assessment.completed' then perform _m5i.score(s, t + interval '8 minutes'); end if;
    perform _m5i.ev((x ->> 'att')::uuid, w, t + interval '9 minutes');
    perform _m5i.eq(w, case w when 'assessment.completed' then 'completed' else 'failed' end, (_m5i.e(e)).state);
    perform _m5i.eq(w || ': no live booking is left', '0', (select count(*)::text from screening_v2.phone_appointments where engagement_id = e and status in ('scheduled', 'confirmed')));
    perform _m5i.ok(w || ': the attempt is over', (_m5i.a((x ->> 'att')::uuid)).ended_at is not null and (_m5i.a((x ->> 'att')::uuid)).lease_token is null);
    t := t + interval '20 minutes';
  end loop;
end $q$, k));
    perform _m5i.crit('G4-25-' || k, 'row 25: a drop in the conversation is reconnected as today (an opted-out person never), from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); e uuid; n integer;
begin
  x := _m5i.start(%1$L, 'g4', t); e := (x ->> 'eng')::uuid;
  perform _m5i.converse(x, t + interval '4 seconds'); n := (_m5i.e(e)).reconnects_used;
  perform _m5i.ev((x ->> 'att')::uuid, 'sip.participant_left', t + interval '5 minutes', null, 'reconciliation');
  perform _m5i.eq('reconnecting, one reconnect charged', 'reconnecting/' || (n + 1), (_m5i.e(e)).state || '/' || (_m5i.e(e)).reconnects_used);
  perform _m5i.eq('the reconnect dial', case when %1$L = 'O' then 'none' else 'due' end, _m5i.lists(e, t + interval '8 minutes'));
end $q$, k));
    perform _m5i.crit('G4-25late-' || k, 'row 25 after hours: the slot of the next morning, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 20, 50); e uuid;
begin
  perform _m5i.ok('fixture', true);
  if %1$L = 'S' then return; end if;   -- a booking after 21:00 cannot exist
  x := _m5i.start(%1$L, 'g4', t); e := (x ->> 'eng')::uuid;
  perform _m5i.converse(x, t + interval '4 seconds');
  perform _m5i.ev((x ->> 'att')::uuid, 'sip.participant_left', _m5i.ist(0, 21, 5), null, 'reconciliation');
  perform _m5i.eq('booked by the system for the next opening', case when %1$L = 'O' then 'scheduled/inbound_opted_out/' else 'scheduled/window_closed/' end || _m5i.ist(1, 9, 0)::text,
    concat_ws('/', (_m5i.e(e)).state, (_m5i.e(e)).state_reason, (select starts_at::text from screening_v2.phone_appointments where engagement_id = e and source = 'system_deferral' and status in ('scheduled', 'confirmed'))));
  perform _m5i.eq('dialled the next morning', case when %1$L = 'O' then 'none/no' else 'due/ok' end,
    _m5i.lists(e, _m5i.ist(1, 9, 1)) || '/' || case when _m5i.would(e, _m5i.ist(1, 9, 1)) = 'ok' then 'ok' else 'no' end);
end $q$, k));
    perform _m5i.crit('G4-26_30-' || k, 'rows 26, 27, 29, 30: opt-out, not interested, call later, cancelled, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); e uuid; a uuid; w text; r jsonb;
begin
  foreach w in array array['candidate.opt_out', 'candidate.not_interested', 'callback.deferred_in_call', 'hr.cancelled', 'emergency.stop', 'ashby.stage_left', 'prereq.lost'] loop
    x := _m5i.start(%1$L, 'g4' || w, t); e := (x ->> 'eng')::uuid; a := (x ->> 'att')::uuid;
    perform _m5i.converse(x, t + interval '4 seconds');
    r := _m5i.ev(a, w, t + interval '3 minutes');
    if w = 'callback.deferred_in_call' then
      perform _m5i.eq(w, 'eligible/' || _m5i.ist(1, 9, 0)::text || '/-', concat_ws('/', (_m5i.e(e)).state, (_m5i.e(e)).next_eligible_at::text, coalesce((_m5i.e(e)).session_id::text, '-')));
      perform _m5i.eq(w || ': dialled the next day unless opted out', case when %1$L = 'O' then 'none' else 'due' end, _m5i.lists(e, _m5i.ist(1, 9, 1)));
    else
      perform _m5i.eq(w, case w when 'candidate.opt_out' then 'opted_out' else 'cancelled' end, (_m5i.e(e)).state);
      perform _m5i.eq(w || ': no live booking is left', '0', (select count(*)::text from screening_v2.phone_appointments where engagement_id = e and status in ('scheduled', 'confirmed')));
    end if;
    if w = 'candidate.opt_out' then
      perform _m5i.eq(w || ': note and list', 'opt_out_inbound/1', (_m5i.a(a)).inbound_note || '/' || _m5i.sups((_m5i.e(e)).candidate_id));
    else
      perform _m5i.eq(w || ': nobody is listed', (case when %1$L = 'O' then 1 else 0 end)::text, _m5i.sups((_m5i.e(e)).candidate_id)::text);
    end if;
    if (_m5i.a(a)).ended_at is null then update screening_v2.phone_call_attempts set state = 'abandoned', ended_at = t, lease_token = null, lease_owner = null, lease_expires_at = t where id = a; end if;
    t := t + interval '10 minutes';
  end loop;
end $q$, k));
    perform _m5i.crit('G4-28-' || k, 'row 28: wrong number after consent never closes or lists, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); e uuid; a uuid; n integer;
begin
  x := _m5i.start(%1$L, 'g4', t); e := (x ->> 'eng')::uuid; a := (x ->> 'att')::uuid;
  perform _m5i.converse(x, t + interval '4 seconds'); n := _m5i.sups((_m5i.e(e)).candidate_id);
  perform _m5i.ev(a, 'candidate.wrong_number', t + interval '3 minutes');
  -- a booked slot is kept, as for every other end of an inbound call
  perform _m5i.eq('open again, tomorrow or at the booked slot, session detached', case when %1$L = 'S' then 'scheduled/-' else 'eligible/' || _m5i.ist(1, 9, 0)::text || '/-' end,
    concat_ws('/', (_m5i.e(e)).state, (_m5i.e(e)).next_eligible_at::text, coalesce((_m5i.e(e)).session_id::text, '-')));
  perform _m5i.eq('the attempt', 'ended/wrong_number/wrong_person', concat_ws('/', (_m5i.a(a)).state, (_m5i.a(a)).outcome_class, (_m5i.a(a)).inbound_note));
  perform _m5i.eq('nobody is listed', n::text, _m5i.sups((_m5i.e(e)).candidate_id)::text);
end $q$, k));
    perform _m5i.crit('G4-30pre-' || k, 'row 30 before the answer and before consent: cancelled with its bookings, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); e uuid; i integer;
begin
  for i in 0..1 loop
    x := _m5i.start(%1$L, 'g4x' || i, t); e := (x ->> 'eng')::uuid;
    if i = 1 then perform _m5i.answered(x, t + interval '4 seconds'); end if;
    perform _m5i.ev((x ->> 'att')::uuid, 'hr.cancelled', t + interval '9 seconds');
    perform _m5i.eq(case i when 0 then 'before the answer' else 'before consent' end, 'cancelled/0', (_m5i.e(e)).state || '/' ||
      (select count(*) from screening_v2.phone_appointments where engagement_id = e and status in ('scheduled', 'confirmed')));
    perform screening_v2.end_phone_inbound_attempt_unbridged((x ->> 'att')::uuid, 'caller_left', t + interval '12 seconds');
    perform _m5i.eq('the end of the call does not reopen it', 'cancelled', (_m5i.e(e)).state);
    perform screening_v2.reclaim_phone_attempt_leases(50, t + interval '9 minutes');
    perform _m5i.eq('nor does the lease sweep', 'cancelled', (_m5i.e(e)).state);
    t := t + interval '10 minutes';
  end loop;
end $q$, k));
    perform _m5i.crit('G4-31-' || k, 'row 31: the worker dies after the answer, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); e uuid; a uuid; nx timestamptz; w text; u timestamptz := t + interval '5 minutes';
begin
  x := _m5i.start(%1$L, 'g4', t); e := (x ->> 'eng')::uuid; a := (x ->> 'att')::uuid; nx := (x ->> 'next')::timestamptz;
  w := case x ->> 'state' when 'awaiting_retry' then 'eligible' else x ->> 'state' end;
  perform _m5i.answered(x, t + interval '4 seconds');
  perform screening_v2.reclaim_phone_attempt_leases(50, u);
  perform _m5i.eq('the engagement goes back to its state', w || '/lease_reclaimed', (_m5i.e(e)).state || '/' || (_m5i.e(e)).state_reason);
  perform _m5i.eq('the next outbound time follows the pre-consent rule', (case when w in ('scheduled', 'reconnecting') then nx else greatest(nx, _m5i.ist(1, 9, 0)) end)::text, (_m5i.e(e)).next_eligible_at::text);
  perform _m5i.eq('nothing charged', coalesce(x -> 'before' ->> 'no_answer_attempts', '0') || '/' || coalesce(x -> 'before' ->> 'reconnects_used', '0'), (_m5i.e(e)).no_answer_attempts || '/' || (_m5i.e(e)).reconnects_used);
  perform _m5i.eq('the attempt is over', 'abandoned', (_m5i.a(a)).state);
end $q$, k));
    perform _m5i.crit('G4-32-' || k, 'row 32: day roll, same-day retry and prerequisites do nothing during the call, from ' || k, format($q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); e uuid; w text; b jsonb; i integer;
begin
  x := _m5i.start(%1$L, 'g4', t); e := (x ->> 'eng')::uuid;
  for i in 0..1 loop
    b := _m5i.ei(e);
    foreach w in array array['day.rolled', 'retry.same_day_due', 'prereq.satisfied'] loop
      perform _m5i.ev(null, w, t + make_interval(mins => i, secs => 6), null, 'internal', e);
      perform _m5i.same(w || case i when 0 then ' while ringing' else ' while talking' end, b, _m5i.ei(e));
    end loop;
    if i = 0 then perform _m5i.converse(x, t + interval '10 seconds'); end if;
  end loop;
end $q$, k));
  end loop;
end;
$$;

select _m5i.crit('G4-25third', 'row 25: the third drop budget is the outbound one', $q$
declare x jsonb; t timestamptz := _m5i.ist(0, 11, 0); e uuid; i integer; r jsonb; s uuid; a uuid;
begin
  x := _m5i.start('E', 'g4', t); e := (x ->> 'eng')::uuid; a := (x ->> 'att')::uuid;
  perform _m5i.converse(x, t + interval '4 seconds'); s := (_m5i.e(e)).session_id;
  for i in 1..4 loop
    perform _m5i.ev(a, 'sip.participant_left', t + make_interval(mins => 10 * i - 5), null, 'reconciliation');
    perform _m5i.eq('drop ' || i, case when i <= 3 then 'reconnecting/' || i else 'failed/3' end, (_m5i.e(e)).state || '/' || (_m5i.e(e)).reconnects_used);
    exit when (_m5i.e(e)).terminal_at is not null;
    r := _m5i.ring('g4d' || i, _m5i.phone('g4'), t + make_interval(mins => 10 * i));
    perform _m5i.eq('rings back ' || i, 'bot/' || s::text, concat_ws('/', r ->> 'route', r ->> 'existing_session_id'));
    a := (r ->> 'attempt_id')::uuid;
    perform _m5i.ev(a, 'call.answered', t + make_interval(mins => 10 * i, secs => 5));
    perform _m5i.ev(a, 'consent.resumed', t + make_interval(mins => 10 * i, secs => 20));
  end loop;
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- G5. Who is screened and who hears the message.
-- ═════════════════════════════════════════════════════════════════════
create table _m5i.hook (ord bigserial, what text, call text);
create sequence _m5i.asked;   -- a refusal undoes the rows of the hook, never the count
-- A caller who must hear the message: route, greeting, no attempt, no new cycle, no screening touched.
create function _m5i.heard(p_what text, p_tag text, p_from text, p_at timestamptz, p_fallback text default null,
                           p_greeting text default 'open', p_audience text default 'all', p_allow text[] default null,
                           p_route text default 'recorded', p_clips boolean default false, p_halt boolean default false) returns void language plpgsql as $$
declare r jsonb; n0 text; n1 text; g0 jsonb; g1 jsonb; i screening_v2.phone_inbound_calls%rowtype;
begin
  select count(*)::text into n0 from screening_v2.phone_call_attempts;
  select jsonb_object_agg(e.id::text, to_jsonb(e)) into g0 from screening_v2.phone_engagements e join _m5i.fx f on f.cand = e.candidate_id;
  r := _m5i.ring(p_tag, p_from, p_at, p_audience, p_allow, p_clips, p_halt);
  select count(*)::text into n1 from screening_v2.phone_call_attempts;
  select jsonb_object_agg(e.id::text, to_jsonb(e)) into g1 from screening_v2.phone_engagements e join _m5i.fx f on f.cand = e.candidate_id;
  i := _m5i.row(p_tag);
  perform _m5i.eq(p_what || ': hears the message', p_route || '/' || p_greeting, concat_ws('/', r ->> 'route', r ->> 'greeting'));
  perform _m5i.eq(p_what || ': no attempt is named', '-', coalesce(r ->> 'attempt_id', '-'));
  perform _m5i.eq(p_what || ': no attempt is written', n0, n1);
  perform _m5i.same(p_what || ': no screening is opened or touched', coalesce(g0, '{}'), coalesce(g1, '{}'));
  perform _m5i.eq(p_what || ': the call is on record', concat_ws('/', p_greeting, p_route), concat_ws('/', i.greeting, i.route));
  if p_fallback is not null then perform _m5i.eq(p_what || ': why', p_fallback, i.bot_fallback); end if;
end;
$$;

select _m5i.crit('G5-switch', 'switch off: today''s answer and today''s row', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); a uuid; r1 jsonb; b1 jsonb; r2 jsonb; b2 jsonb; k text; u timestamptz;
  new text[] := array['route', 'inbound_attempt_id', 'inbound_session_id', 'barrier_passed_at', 'greeted_at', 'bot_fallback', 'barrier_started_at', 'inbound_agent_snapshot', 'id'];
  from_ text;
begin
  a := _m5i.dial(_m5i.mk('g5a'), t - interval '1 hour'); perform _m5i.ev(a, 'sip.originate_timeout', t - interval '59 minutes');
  foreach k in array array['known', 'unknown', 'hidden', 'late'] loop
    u := case k when 'late' then _m5i.ist(0, 21, 30) else t end;
    from_ := case k when 'unknown' then _m5i.num(99999999 - 41000000) when 'hidden' then null else _m5i.phone('g5a') end;
    r1 := _m5i.dry(format('select jsonb_build_object(''r'', screening_v2.phone_callback_answer(%L, %L, %L, %L), ''i'', 1)', _m5i.cu('g5' || k), from_, _m5i.line(), u));
    r2 := _m5i.ring('g5' || k, from_, u, 'all', null, true);
    perform _m5i.eq(k || ' caller: the recorded message, today''s greeting', 'recorded/' || (r1 -> 'r' ->> 'greeting'), concat_ws('/', r2 ->> 'route', r2 ->> 'greeting'));
    b2 := to_jsonb(_m5i.row('g5' || k)) - new;
    delete from screening_v2.phone_inbound_calls where plivo_call_uuid = _m5i.cu('g5' || k);
    perform screening_v2.phone_callback_answer(_m5i.cu('g5' || k), from_, _m5i.line(), u);
    perform _m5i.same(k || ' caller: today''s row', to_jsonb(_m5i.row('g5' || k)) - new, b2);
    perform _m5i.ok(k || ' caller: no attempt', r2 ->> 'attempt_id' is null);
  end loop;
  perform _m5i.eq('no inbound attempt exists', '0', (select count(*)::text from screening_v2.phone_call_attempts where kind = 'inbound'));
end $q$);

select _m5i.crit('G5-hours', 'calling hours: 09:00 to 21:00 India time', $q$
begin
  perform _m5i.on(); perform _m5i.mk('g5h');
  perform _m5i.heard('08:59', 'g5h1', _m5i.phone('g5h'), _m5i.ist(0, 8, 59, 59), null, 'closed');
  perform _m5i.heard('21:00', 'g5h2', _m5i.phone('g5h'), _m5i.ist(0, 21, 0), null, 'closed');
  perform _m5i.eq('09:00 is open', 'bot', _m5i.dry(format('select _m5i.ring(''g5h3'', %L, %L)', _m5i.phone('g5h'), _m5i.ist(0, 9, 0))) ->> 'route');
  perform _m5i.eq('20:59 is open', 'bot', _m5i.dry(format('select _m5i.ring(''g5h4'', %L, %L)', _m5i.phone('g5h'), _m5i.ist(0, 20, 59, 59))) ->> 'route');
end $q$);

select _m5i.crit('G5-halt', 'the outbound halt stops inbound only when asked to', $q$
declare t timestamptz := _m5i.ist(0, 11, 0);
begin
  perform _m5i.on(); perform _m5i.mk('g5i');
  update screening_v2.phone_control set halted_at = t - interval '1 hour', halt_reason = 'operator_pause', halt_actor_id = '00000000-0000-4000-8000-0000000000ad' where control_key = 'default';
  perform _m5i.heard('halted and honoured', 'g5i1', _m5i.phone('g5i'), t, p_halt => true);
  perform _m5i.eq('halted, not honoured', 'bot', _m5i.ring('g5i2', _m5i.phone('g5i'), t) ->> 'route');
end $q$);

select _m5i.crit('G5-unknown', 'unknown, hidden and foreign numbers', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); k text; n integer := 0; c uuid := _m5i.id('cand', 'bare'); i screening_v2.phone_inbound_calls%rowtype;
begin
  perform _m5i.on();
  foreach k in array array[null, '', 'anonymous', '+1' || '2025550' || '100', '+91' || '12345' || '67890', '62' || '12345678', _m5i.num(123), _m5i.num(123) || '9'] loop
    n := n + 1;
    perform _m5i.heard('number ' || n || ', clips off', 'g5u' || n, k, t);
    perform _m5i.heard('number ' || n || ', clips on', 'g5v' || n, k, t, p_route => 'unknown_clips', p_clips => true);
    i := _m5i.row('g5v' || n);
    perform _m5i.ok('number ' || n || ': nothing about the caller is kept', i.caller_sha256 is null and i.matched_candidate_id is null and i.matched_engagement_id is null, to_jsonb(i)::text);
  end loop;
  insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
  values (c, _m5i.id('role', '1'), 'm065i bare', 'm065i-bare@example.test', _m5i.num(77), true);
  perform _m5i.heard('a record without any screening', 'g5w', _m5i.num(77), t, p_clips => true);
end $q$);

select _m5i.crit('G5-closed_screening', 'finished, blocked and unfinished screenings hear the message', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); k text; e uuid; f uuid; i screening_v2.phone_inbound_calls%rowtype;
begin
  perform _m5i.on();
  foreach k in array array['completed', 'wrong_number', 'cancelled', 'failed', 'pending_prereqs'] loop
    perform _m5i.mk('g5c' || k, k);
    perform _m5i.heard(k, 'g5c' || k, _m5i.phone('g5c' || k), t);
    i := _m5i.row('g5c' || k);
    perform _m5i.eq(k || ': the digest is kept, the pick is not written', _m5i.dig(_m5i.phone('g5c' || k)) || '/-/open/greeted/-',
      concat_ws('/', i.caller_sha256, coalesce(i.matched_engagement_id::text, '-'), i.greeting, i.step, coalesce(i.outcome, '-')));
  end loop;
  foreach k in array array['abandoned_no_answer', 'opted_out'] loop
    e := _m5i.mk('g5d' || k, k);
    update screening_v2.phone_engagements set id = id where id = e;
    insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, cycle_number, state, terminal_at, created_at, updated_at)
    -- since 0268 the limit of three is for our own calls: whoever rings in is stopped by the technical end (50) only
    select _m5i.id('c3', k), application_link_id, candidate_id, role_id, 50, k, _m5i.ist(-2, 12, 0), _m5i.ist(-5, 9, 0), _m5i.ist(-2, 12, 0) from screening_v2.phone_engagements where id = e;
    perform _m5i.heard(k || ' in the last cycle', 'g5e' || k, _m5i.phone('g5d' || k), t);
  end loop;
end $q$);

select _m5i.crit('G5-new_cycle', 'a closed-out caller is screened in a new inbound-only cycle that is never dialled', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; g screening_v2.phone_engagements%rowtype; o jsonb; k text; rq screening_v2.phone_rescreen_requests%rowtype; u timestamptz; v text;
begin
  foreach k in array array['N', 'O'] loop
    x := _m5i.start(k, 'g5n' || k, t); g := _m5i.e((x ->> 'eng')::uuid);
    perform _m5i.eq(k || ': the next cycle, inbound-only, one unanswered call', '2/true/1', concat_ws('/', g.cycle_number, g.inbound_only::text, g.no_answer_limit));
    perform _m5i.same(k || ': the closed cycle is untouched', x -> 'closed', _m5i.ei((x -> 'closed' ->> 'id')::uuid));
    select * into rq from screening_v2.phone_rescreen_requests where new_engagement_id = g.id;
    perform _m5i.eq(k || ': the request on record', 'automation/candidate_requested/' || (x -> 'closed' ->> 'id'), concat_ws('/', rq.source, rq.reason, rq.predecessor_engagement_id));
    perform _m5i.eq(k || ': the audit names the channel', '1', (select count(*)::text from screening_v2.audit_events where action = 'phone_rescreen_requested' and target_id = g.id::text and metadata ->> 'channel' = 'inbound'));
    perform screening_v2.end_phone_inbound_attempt_unbridged((x ->> 'att')::uuid, 'deadline', t + interval '8 seconds');
    foreach u in array array[t + interval '5 minutes', _m5i.ist(1, 11, 0), _m5i.ist(30, 11, 0)] loop
      perform _m5i.eq(k || ': in no list at ' || to_char(u, 'DD'), 'none/false', _m5i.lists(g.id, u) || '/' || screening_v2.phone_due_row_dialable(g.id, u));
      if k = 'N' then
        perform _m5i.eq('admission refuses it at ' || to_char(u, 'DD'), '{"state": "eligible", "status": "state_not_admissible"}', _m5i.dry(format('select _m5i.admit(%L, %L, ''initial'')', g.id, u))::text);
      end if;
    end loop;
    t := t + interval '10 minutes';
  end loop;
  -- The request-driven lists: each would show an ordinary screening in this shape.
  g := _m5i.e(_m5i.newest(_m5i.id('link', 'g5nN')));
  u := _m5i.ist(1, 11, 0);
  update screening_v2.phone_engagements set state_reason = 'call_now', next_eligible_at = u, updated_at = u where id = g.id;
  perform _m5i.eq('asked for now, still never dialled', 'none', _m5i.lists(g.id, u + interval '1 minute'));
  update screening_v2.phone_engagements set inbound_only = false where id = g.id;
  perform _m5i.ok('control: without the mark the same row is listed', _m5i.lists(g.id, u + interval '1 minute') <> 'none', 'expected a list, actual none');
end $q$);

select _m5i.crit('G5-test_gate', 'the test-call door refuses an inbound-only cycle too', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; e uuid; r jsonb;
begin
  x := _m5i.start('N', 'g5tg', t); e := (x ->> 'eng')::uuid;
  perform screening_v2.end_phone_inbound_attempt_unbridged((x ->> 'att')::uuid, 'deadline', t + interval '8 seconds');
  update screening_v2.phone_control set halted_at = t - interval '1 hour', halt_reason = 'operator_pause', halt_actor_id = '00000000-0000-4000-8000-0000000000ad' where control_key = 'default';
  insert into screening_v2.phone_test_gates (id, candidate_id, engagement_id, actor_id, request_id, created_at, expires_at)
  values (_m5i.id('gate', '1'), _m5i.id('cand', 'g5tg'), e, '00000000-0000-4000-8000-0000000000ad', 'm065i-gate', t, t + interval '1 hour');
  r := screening_v2.admit_phone_test_attempt(_m5i.id('gate', '1'), e, 'initial', 'm065i', 60, t + interval '10 minutes');
  perform _m5i.eq('refused', 'halted/state_not_admissible', concat_ws('/', r ->> 'status', r ->> 'constraint'));
end $q$);

select _m5i.crit('G5-two_people', 'one number on two records', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); e uuid; f uuid; a uuid; ph text; r jsonb;
begin
  perform _m5i.on();
  -- 1. both open: the one we dialled most recently, though the other is newer
  e := _m5i.mk('g5p1'); ph := _m5i.phone('g5p1'); f := _m5i.mk('g5p2', p_phone => ph);
  a := _m5i.dial(e, _m5i.ist(-1, 11, 0)); perform _m5i.ev(a, 'call.answered', _m5i.ist(-1, 11, 0, 8)); perform _m5i.ev(a, 'sip.participant_left', _m5i.ist(-1, 11, 0, 30));
  r := _m5i.dry(format('select _m5i.ring(''g5p1'', %L, %L)', ph, t));
  perform _m5i.eq('the one dialled most recently', 'bot/' || e, concat_ws('/', r ->> 'route', r ->> 'engagement_id'));
  -- 2. neither dialled: the newest
  e := _m5i.mk('g5p3'); ph := _m5i.phone('g5p3'); f := _m5i.mk('g5p4', p_phone => ph);
  r := _m5i.dry(format('select _m5i.ring(''g5p3'', %L, %L)', ph, t));
  perform _m5i.eq('never dialled: the newest screening', f::text, r ->> 'engagement_id');
  -- 3. open wins over closed out, closed out over held
  e := _m5i.mk('g5p5', 'abandoned_no_answer'); ph := _m5i.phone('g5p5'); f := _m5i.mk('g5p6', p_phone => ph);
  r := _m5i.dry(format('select _m5i.ring(''g5p5'', %L, %L)', ph, t));
  perform _m5i.eq('an open screening wins over a closed one', f::text, r ->> 'engagement_id');
  e := _m5i.mk('g5p7', 'abandoned_no_answer'); ph := _m5i.phone('g5p7'); perform _m5i.mk('g5p8', 'pending_prereqs', p_phone => ph);
  r := _m5i.dry(format('select _m5i.ring(''g5p7'', %L, %L)', ph, t));
  perform _m5i.eq('a held duplicate does not hide a closed-out screening', 'bot/' || _m5i.id('cand', 'g5p7'), concat_ws('/', r ->> 'route', r ->> 'candidate_id'));
  -- 4. screened for the same job on the other record: not screened again
  e := _m5i.mk('g5p9', 'completed', p_terminal => _m5i.ist(-6, 12, 0)); ph := _m5i.phone('g5p9');
  perform _m5i.mk('g5q1', 'abandoned_no_answer', p_phone => ph, p_map_of => 'g5p9', p_terminal => _m5i.ist(-2, 12, 0));
  perform _m5i.heard('already screened for that job on the other record', 'g5q1', ph, t);
  e := _m5i.mk('g5q2', 'completed', p_terminal => _m5i.ist(-1, 12, 0)); ph := _m5i.phone('g5q2');
  perform _m5i.mk('g5q3', 'abandoned_no_answer', p_phone => ph, p_terminal => _m5i.ist(-2, 12, 0));
  r := _m5i.dry(format('select _m5i.ring(''g5q2'', %L, %L)', ph, t));
  perform _m5i.eq('screened for another job: the closed-out job can be screened', 'bot/' || _m5i.id('cand', 'g5q3'), concat_ws('/', r ->> 'route', r ->> 'candidate_id'));
  -- 5. an inbound attempt does not make a screening "dialled most recently"
  e := _m5i.mk('g5q4'); ph := _m5i.phone('g5q4'); f := _m5i.mk('g5q5', p_phone => ph);
  a := _m5i.dial(e, _m5i.ist(-1, 11, 0)); perform _m5i.ev(a, 'call.answered', _m5i.ist(-1, 11, 0, 8)); perform _m5i.ev(a, 'sip.participant_left', _m5i.ist(-1, 11, 0, 30));
  update screening_v2.candidates set phone_e164 = _m5i.num(5) where id = _m5i.id('cand', 'g5q4');
  r := _m5i.ring('g5q6', ph, t); perform screening_v2.end_phone_inbound_attempt_unbridged((r ->> 'attempt_id')::uuid, 'deadline', t + interval '5 seconds');
  perform _m5i.eq('fixture: the other record took the first call', f::text, r ->> 'engagement_id');
  update screening_v2.candidates set phone_e164 = ph where id = _m5i.id('cand', 'g5q4');
  perform _m5i.eq('our own dial decides, not the last inbound call', e::text, _m5i.dry(format('select _m5i.ring(''g5q7'', %L, %L)', ph, t + interval '1 minute')) ->> 'engagement_id');
end $q$);

select _m5i.crit('G5-pilot', 'pilot: only listed numbers reach the bot, an empty list means nobody', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); ph text; d text; k text; n integer := 0;
begin
  perform _m5i.on(); perform _m5i.mk('g5l'); ph := _m5i.phone('g5l'); d := _m5i.dig(ph);
  perform _m5i.heard('no list', 'g5l1', ph, t, p_audience => 'pilot', p_allow => null);
  perform _m5i.heard('empty list', 'g5l2', ph, t, p_audience => 'pilot', p_allow => '{}');
  perform _m5i.heard('another number on the list', 'g5l3', ph, t, p_audience => 'pilot', p_allow => array[_m5i.dig(_m5i.num(9))]);
  perform _m5i.heard('a null inside the list', 'g5l4', ph, t, p_audience => 'pilot', p_allow => array[null::text]);
  foreach k in array array['ALL', 'All', '', 'all ', 'everyone', null] loop
    n := n + 1;
    perform _m5i.heard('audience word ' || n || ' is not exactly all, so pilot', 'g5m' || n, ph, t, p_audience => k, p_allow => null);
  end loop;
  perform _m5i.eq('listed', 'bot', _m5i.dry(format('select _m5i.ring(''g5l5'', %L, %L, ''pilot'', array[%L])', ph, t, d)) ->> 'route');
  perform _m5i.eq('audience all needs no list', 'bot', _m5i.dry(format('select _m5i.ring(''g5l6'', %L, %L)', ph, t)) ->> 'route');
end $q$);

select _m5i.crit('G5-limits', 'daily limit per number and the pilot exception', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); ph text; d text; i integer; r jsonb; w screening_v2.phone_inbound_calls%rowtype; al text;
begin
  perform _m5i.on(); perform _m5i.mk('g5k'); ph := _m5i.phone('g5k'); d := _m5i.dig(ph);
  for i in 1..6 loop
    r := _m5i.ring('g5k' || i, ph, t + make_interval(mins => i));
    perform _m5i.eq('call ' || i || ' of the day', 'bot', r ->> 'route');
    perform screening_v2.end_phone_inbound_attempt_unbridged((r ->> 'attempt_id')::uuid, 'deadline', t + make_interval(mins => i, secs => 5));
  end loop;
  perform _m5i.heard('the seventh call in 24 hours', 'g5k7', ph, t + interval '10 minutes', null, 'limited');
  w := _m5i.row('g5k7');
  perform _m5i.eq('its row is closed as rate limited', 'done/rate_limited', concat_ws('/', w.step, w.outcome));
  perform _m5i.eq('24 hours later the caller is screened again', 'bot', _m5i.dry(format('select _m5i.ring(''g5k8'', %L, %L)', ph, t + interval '24 hours 11 minutes')) ->> 'route');
  perform _m5i.eq('pilot: a listed number is not held to the daily limit', 'bot', _m5i.dry(format('select _m5i.ring(''g5k9'', %L, %L, ''pilot'', array[%L])', ph, t + interval '12 minutes', d)) ->> 'route');
  perform _m5i.heard('audience all: being on the list does not lift the limit', 'g5ka', ph, t + interval '13 minutes', null, 'limited', 'all', array[d]);
end $q$);

-- The hourly limit. Each caller of the flood rings p_each times in the quarter of an hour before p_at; a known
-- caller leaves a digest on the row, a stranger leaves none.
create function _m5i.flood(p_from integer, p_callers integer, p_each integer, p_known boolean, p_at timestamptz) returns void language sql as $$
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, caller_sha256, route, greeting, caller_valid, step, created_at, updated_at)
  select md5('m065i-flood' || c || '/' || q || p_known || p_at)::uuid::text, case when p_known then _m5i.dig(_m5i.num(5000 + c)) end, 'recorded', 'open', p_known, 'done',
         p_at - interval '15 minutes' + q * interval '1 second', p_at - interval '15 minutes' + q * interval '1 second'
    from generate_series(p_from, p_from + p_callers - 1) c, generate_series(1, p_each) q;
$$;
select _m5i.crit('G5-hour-' || v.id, 'hourly limit: ' || v.title, format($q$
declare t timestamptz := _m5i.ist(0, 11, 0); a uuid; k text; r jsonb;
begin
  perform _m5i.on(); perform _m5i.mk('g5h1');
  -- and somebody we rang yesterday, whom the call-back line of 0254 matches by itself
  a := _m5i.dial(_m5i.mk('g5h2'), _m5i.ist(-1, 11, 0)); perform _m5i.ev(a, 'call.answered', _m5i.ist(-1, 11, 0, 8)); perform _m5i.ev(a, 'sip.participant_left', _m5i.ist(-1, 11, 0, 30));
  %1$s
  foreach k in array array['g5h1', 'g5h2'] loop
    if %2$L = 'bot' then
      r := _m5i.dry(format('select _m5i.ring(%%L, %%L, %%L)', 'c' || k, _m5i.phone(k), t));
      perform _m5i.eq(k || ': a known caller', 'bot/open', concat_ws('/', r ->> 'route', r ->> 'greeting'));
    else
      perform _m5i.heard(k || ': a known caller', 'c' || k, _m5i.phone(k), t, null, 'limited');
    end if;
  end loop;
end $q$, v.setup, v.want))
from (values
  (1, 'strangers', '120 calls of strangers do not stop the bot for a known caller', 'bot', 'perform _m5i.flood(1, 1, 120, false, t);'),
  (2, 'one_number', '120 calls of one known number do not stop it for another', 'bot', 'perform _m5i.flood(1, 1, 120, true, t);'),
  (3, 'both', '300 calls of strangers and of one known number together do not', 'bot', 'perform _m5i.flood(1, 1, 200, false, t); perform _m5i.flood(1, 1, 100, true, t);'),
  (4, 'twenty_by_six', '20 known callers with six calls each stop it', 'limited', 'perform _m5i.flood(1, 20, 6, true, t);'),
  (5, 'one_short', '119 do not: the call being answered never counts', 'bot', 'perform _m5i.flood(1, 19, 6, true, t); perform _m5i.flood(20, 1, 5, true, t);'),
  (6, 'six_at_most', 'a caller counts six times at most: 18 with six and one with 50 do not', 'bot', 'perform _m5i.flood(1, 18, 6, true, t); perform _m5i.flood(19, 1, 50, true, t);'),
  (7, 'six_count', '19 with six and one with 50 do', 'limited', 'perform _m5i.flood(1, 19, 6, true, t); perform _m5i.flood(20, 1, 50, true, t);'),
  (8, 'an_hour_ago', '20 known callers with six calls each, more than an hour ago, do not', 'bot', 'perform _m5i.flood(1, 20, 6, true, t - interval ''1 hour'');')
) v(ord, id, title, want, setup) order by v.ord;

select _m5i.crit('G5-hour-as_today', 'hourly limit: strangers and callers outside the pilot list hear what they hear today, and so does everyone with the switch off', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); k text; f text; r_off jsonb; r_on jsonb; a uuid; ph text;
begin
  a := _m5i.dial(_m5i.mk('g5h3'), _m5i.ist(-1, 11, 0)); perform _m5i.ev(a, 'call.answered', _m5i.ist(-1, 11, 0, 8)); perform _m5i.ev(a, 'sip.participant_left', _m5i.ist(-1, 11, 0, 30));
  perform _m5i.flood(1, 1, 119, false, t);
  foreach f in array array['119 strangers in the hour', '120 strangers in the hour'] loop
    if f like '120%' then perform _m5i.flood(2, 1, 1, false, t); end if;
    perform _m5i.eq(f || ', switch off: the limit of 0254', case when f like '120%' then 'limited' else 'open' end,
      _m5i.dry(format('select screening_v2.phone_callback_answer(%L, %L, %L, %L)', _m5i.cu('g5h3o'), _m5i.phone('g5h3'), _m5i.line(), t)) ->> 'greeting');
    foreach k in array array['stranger', 'outside the pilot list'] loop
      ph := case k when 'stranger' then _m5i.num(4999) else _m5i.phone('g5h3') end;
      update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
      r_off := _m5i.dry(format('select _m5i.ring(''g5h3x'', %L, %L, ''pilot'', array[%L])', ph, t, repeat('0', 64)));
      perform _m5i.eq(f || ', ' || k || ', switch off: as 0254', 'recorded/' || case when f like '120%' then 'limited' else 'open' end, concat_ws('/', r_off ->> 'route', r_off ->> 'greeting'));
      perform _m5i.on();
      r_on := _m5i.dry(format('select _m5i.ring(''g5h3x'', %L, %L, ''pilot'', array[%L])', ph, t, repeat('0', 64)));
      perform _m5i.eq(f || ', ' || k || ', switch on: the same', concat_ws('/', r_off ->> 'route', r_off ->> 'greeting'), concat_ws('/', r_on ->> 'route', r_on ->> 'greeting'));
    end loop;
    update screening_v2.phone_dial_rules set inbound_bot_on = false where id;
  end loop;
end $q$);

select _m5i.crit('G5-limits_dialled', 'the pilot exception also covers the older limit of a recently dialled caller', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); ph text; i integer; r jsonb; a uuid;
begin
  perform _m5i.on(); a := _m5i.dial(_m5i.mk('g5x'), _m5i.ist(-1, 11, 0)); perform _m5i.ev(a, 'call.answered', _m5i.ist(-1, 11, 0, 8)); perform _m5i.ev(a, 'sip.participant_left', _m5i.ist(-1, 11, 0, 30));
  ph := _m5i.phone('g5x');
  for i in 1..8 loop
    r := _m5i.ring('g5x' || i, ph, t + make_interval(mins => i), 'pilot', array[_m5i.dig(ph)]);
    perform _m5i.eq('pilot call ' || i, 'bot/open', concat_ws('/', r ->> 'route', r ->> 'greeting'));
    perform screening_v2.end_phone_inbound_attempt_unbridged((r ->> 'attempt_id')::uuid, 'deadline', t + make_interval(mins => i, secs => 5));
  end loop;
end $q$);

select _m5i.crit('G5-busy', 'one conversation at a time; a busy server', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; r jsonb; n bigint; i screening_v2.phone_inbound_calls%rowtype;
begin
  x := _m5i.start('E', 'g5b1', t); perform _m5i.mk('g5b2');
  perform _m5i.heard('a second caller while one is on the line', 'g5b2', _m5i.phone('g5b2'), t + interval '10 seconds', 'capacity');
  i := _m5i.row('g5b2');
  perform _m5i.eq('the row carries the screening the caller was matched to', _m5i.id('eng', 'g5b2') || '/open/greeted/-', concat_ws('/', i.matched_engagement_id, i.greeting, i.step, coalesce(i.outcome, '-')));
  perform screening_v2.end_phone_inbound_attempt_unbridged((x ->> 'att')::uuid, 'deadline', t + interval '20 seconds');
  perform _m5i.eq('free again at once', 'bot', _m5i.dry(format('select _m5i.ring(''g5b3'', %L, %L)', _m5i.phone('g5b2'), t + interval '21 seconds')) ->> 'route');
  create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz) returns boolean
    language plpgsql security definer set search_path = pg_catalog, screening_v2 as $h$ begin insert into _m5i.hook (what, call) values ('take', p_call_uuid); perform nextval('_m5i.asked'); return false; end $h$;
  create or replace function screening_v2.phone_inbound_server_release(p_call_uuid text) returns void
    language plpgsql security definer set search_path = pg_catalog, screening_v2 as $h$ begin insert into _m5i.hook (what, call) values ('release', p_call_uuid); end $h$;
  perform _m5i.heard('the server is taken', 'g5b4', _m5i.phone('g5b2'), t + interval '22 seconds', 'server');
  n := nextval('_m5i.asked');
  perform _m5i.eq('the server was asked once', '2', n::text);
  perform _m5i.ok('nothing is held after the refusal', not exists (select 1 from _m5i.hook), (select string_agg(what, ',') from _m5i.hook));
  perform _m5i.mk('g5b5', 'completed');
  perform _m5i.heard('a finished screening', 'g5b5', _m5i.phone('g5b5'), t + interval '23 seconds');
  perform _m5i.heard('an unknown number', 'g5b6', _m5i.num(321), t + interval '24 seconds');
  perform _m5i.eq('an unknown caller and a finished screening never ask for it', (n + 1)::text, nextval('_m5i.asked')::text);
end $q$);

select _m5i.crit('G5-server_release', 'a server that was taken is given back when the caller is refused after all', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); r jsonb;
begin
  perform _m5i.on();
  create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz) returns boolean
    language plpgsql security definer set search_path = pg_catalog, screening_v2 as $h$ begin insert into _m5i.hook (what, call) values ('take', p_call_uuid); return true; end $h$;
  create or replace function screening_v2.phone_inbound_server_release(p_call_uuid text) returns void
    language plpgsql security definer set search_path = pg_catalog, screening_v2 as $h$ begin insert into _m5i.hook (what, call) values ('release', p_call_uuid); end $h$;
  perform _m5i.mk('g5r1');
  update screening_v2.ashby_job_mappings set status = 'paused' where id = _m5i.id('map', 'g5r1');
  perform _m5i.heard('the job is paused', 'g5r1', _m5i.phone('g5r1'), t, 'admit_refused');
  perform _m5i.ok('every server taken by a refused call is released', (select count(*) filter (where what = 'take') <= count(*) filter (where what = 'release') from _m5i.hook), (select string_agg(what, ',' order by ord) from _m5i.hook));
  delete from _m5i.hook;
  perform _m5i.mk('g5r2'); r := _m5i.ring('g5r2', _m5i.phone('g5r2'), t);
  perform _m5i.eq('a screened caller keeps it', 'bot/take', concat_ws('/', r ->> 'route', (select string_agg(what, ',' order by ord) from _m5i.hook)));
end $q$);

select _m5i.crit('G5-admission_refusals', 'the admission''s own refusals fall back to the message and leave nothing behind', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); k text; e uuid; i integer; a uuid;
begin
  perform _m5i.on();
  foreach k in array array['paused job', 'application closed', 'application cancelled', 'no consent record', 'consent expired', 'import not ready', 'number not valid'] loop
    e := _m5i.mk('g5z' || k);
    case k
      when 'paused job' then update screening_v2.ashby_job_mappings set status = 'paused' where id = _m5i.id('map', 'g5z' || k);
      when 'application closed' then update screening_v2.ashby_application_links set terminal_state = 'withdrawn' where id = _m5i.id('link', 'g5z' || k);
      when 'application cancelled' then update screening_v2.ashby_application_links set lifecycle = 'cancelled' where id = _m5i.id('link', 'g5z' || k);
      when 'no consent record' then insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at) values (_m5i.id('cand', 'g5z' || k), 'withdrawn', '{}', '2031-01-01.1', t - interval '1 day');
      when 'consent expired' then update screening_v2.consent_records set expires_at = t - interval '1 day' where candidate_id = _m5i.id('cand', 'g5z' || k);
      when 'import not ready' then delete from screening_v2.ashby_resume_ingestions where application_link_id = _m5i.id('link', 'g5z' || k);
      when 'number not valid' then update screening_v2.candidates set phone_valid = false where id = _m5i.id('cand', 'g5z' || k);
    end case;
    perform _m5i.heard(k, 'g5z' || k, _m5i.phone('g5z' || k), t, 'admit_refused');
    perform _m5i.eq(k || ': the row keeps the screening for a key press', e::text, (_m5i.row('g5z' || k)).matched_engagement_id::text);
  end loop;
  -- a closed-out caller whose new cycle cannot start: no cycle is left
  e := _m5i.mk('g5zz', 'abandoned_no_answer'); update screening_v2.ashby_job_mappings set status = 'paused' where id = _m5i.id('map', 'g5zz');
  perform _m5i.heard('closed out and the job is paused', 'g5zz', _m5i.phone('g5zz'), t);
end $q$);

select _m5i.crit('G5-fleet_full', 'ten live calls: the caller hears the message', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); i integer;
begin
  perform _m5i.on();
  for i in 1..10 loop perform _m5i.dial(_m5i.mk('g5f' || i), t - interval '1 minute'); end loop;
  perform _m5i.mk('g5ff');
  perform _m5i.heard('fleet full', 'g5ff', _m5i.phone('g5ff'), t, 'capacity');
end $q$);

select _m5i.crit('G5-daily_counters', 'budgets of outbound do not refuse a caller', $q$
declare t timestamptz := _m5i.ist(0, 16, 30); e uuid; a uuid; r jsonb;
begin
  perform _m5i.on(); e := _m5i.mk('g5y');
  a := _m5i.dial(e, _m5i.ist(0, 11, 0)); perform _m5i.ev(a, 'sip.originate_timeout', _m5i.ist(0, 11, 1));
  perform screening_v2.sweep_phone_same_day_retry(50, _m5i.ist(0, 16, 0));
  a := _m5i.dial(e, _m5i.ist(0, 16, 1)); perform _m5i.ev(a, 'sip.originate_timeout', _m5i.ist(0, 16, 2));
  perform _m5i.ok('fixture: no third outbound call today', _m5i.would(e, t, 'no_answer_retry') <> 'ok');
  r := _m5i.ring('g5y', _m5i.phone('g5y'), t);
  perform _m5i.eq('two missed calls today: the caller is screened', 'bot', r ->> 'route');
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- G6. Races.
-- ═════════════════════════════════════════════════════════════════════
select _m5i.crit('G6-outbound_first', 'our dial is on the way while the person calls in', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); e uuid; f uuid; a uuid; b jsonb; k integer;
begin
  perform _m5i.on(); e := _m5i.mk('g6a'); a := _m5i.dial(e, t); b := to_jsonb(_m5i.a(a));
  perform _m5i.heard('ringing them', 'g6a1', _m5i.phone('g6a'), t + interval '5 seconds', 'not_routable');
  perform _m5i.same('our attempt is untouched', b, to_jsonb(_m5i.a(a)));
  f := _m5i.mk('g6b', p_phone => _m5i.phone('g6a'));
  perform _m5i.heard('ringing them for another record of the number', 'g6a2', _m5i.phone('g6a'), t + interval '6 seconds');
  perform _m5i.ev(a, 'call.answered', t + interval '8 seconds'); perform _m5i.ev(a, 'classify.human', t + interval '9 seconds'); perform _m5i.ev(a, 'disclosure.delivered', t + interval '20 seconds');
  perform _m5i.heard('talking to them', 'g6a3', _m5i.phone('g6a'), t + interval '30 seconds', 'not_routable');
  perform _m5i.eq('the conversation goes on', 'in_call', (_m5i.e(e)).state);
end $q$);

select _m5i.crit('G6-inbound_first', 'the person is on the line with us while the dialler wants them', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; e uuid; f uuid; h uuid; u timestamptz; b jsonb; k text;
begin
  f := _m5i.mk('g6d'); h := _m5i.mk('g6e');
  x := _m5i.start('E', 'g6c', t); e := (x ->> 'eng')::uuid;
  update screening_v2.phone_engagements set candidate_id = _m5i.id('cand', 'g6c') where id = f;
  update screening_v2.candidates set phone_e164 = _m5i.phone('g6c') where id = _m5i.id('cand', 'g6e');
  b := to_jsonb(_m5i.a((x ->> 'att')::uuid));
  foreach k in array array['ringing', 'talking'] loop
    u := case k when 'ringing' then t + interval '5 seconds' else t + interval '30 seconds' end;
    if k = 'talking' then perform _m5i.answered(x, t + interval '10 seconds'); end if;
    perform _m5i.eq(k || ': the same screening is not dialled', 'none/state_not_admissible', _m5i.lists(e, u) || '/' || _m5i.would(e, u, 'initial'));
    perform _m5i.eq(k || ': the person''s other screening is not dialled', 'none/candidate_call_in_flight', _m5i.lists(f, u) || '/' || _m5i.would(f, u));
    perform _m5i.eq(k || ': another record of the number is not dialled', 'none/candidate_call_in_flight', _m5i.lists(h, u) || '/' || _m5i.would(h, u));
  end loop;
end $q$);

select _m5i.crit('G6-grantor', 'the outbound door never admits an inbound attempt', $q$
declare e uuid := _m5i.mk('g6f'); r jsonb; t timestamptz := _m5i.ist(0, 11, 0);
begin
  r := _m5i.admit(e, t, 'inbound');
  perform _m5i.eq('refused', 'invalid_kind', r ->> 'status');
  perform _m5i.eq('nothing written', '0', (select count(*)::text from screening_v2.phone_call_attempts where engagement_id = e));
end $q$);

select _m5i.crit('G6-replay', 'the same call delivered twice', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; r jsonb; n text; s uuid; g jsonb;
begin
  x := _m5i.start('E', 'g6g', t);
  s := _m5i.session((x ->> 'eng')::uuid, t + interval '1 second', 'waiting');
  perform screening_v2.phone_inbound_set_session(_m5i.cu('g6g'), s);
  perform _m5i.eq('the session is on the row', s::text, (_m5i.row('g6g')).inbound_session_id::text);
  perform screening_v2.phone_inbound_mark_barrier(_m5i.cu('g6g'), t + interval '3 seconds');
  perform _m5i.eq('the barrier time is on the row', (t + interval '3 seconds')::text, (_m5i.row('g6g')).barrier_passed_at::text);
  g := _m5i.ei((x ->> 'eng')::uuid) || jsonb_build_object('att', to_jsonb(_m5i.a((x ->> 'att')::uuid)));
  r := _m5i.ring('g6g', _m5i.phone('g6g'), t + interval '5 seconds');
  perform _m5i.eq('after the bridge is ready: the same bridge', concat_ws('/', 'bot', x ->> 'att', x ->> 'eng', s), concat_ws('/', r ->> 'route', r ->> 'attempt_id', r ->> 'engagement_id', r ->> 'existing_session_id'));
  perform _m5i.same('and nothing changes', g, _m5i.ei((x ->> 'eng')::uuid) || jsonb_build_object('att', to_jsonb(_m5i.a((x ->> 'att')::uuid))));
  perform _m5i.eq('one inbound attempt', '1', (select count(*)::text from screening_v2.phone_call_attempts where engagement_id = (x ->> 'eng')::uuid));
  perform _m5i.mk('g6h', 'completed');
  r := _m5i.ring('g6h', _m5i.phone('g6h'), t + interval '1 minute'); g := to_jsonb(_m5i.row('g6h'));
  r := _m5i.ring('g6h', _m5i.phone('g6h'), t + interval '2 minutes');
  perform _m5i.eq('a refused call delivered again: the same answer', 'recorded/open', concat_ws('/', r ->> 'route', r ->> 'greeting'));
  perform _m5i.same('and the same row', g, to_jsonb(_m5i.row('g6h')));
end $q$);

-- An event that names an attempt which is over, while a newer call of the same person is on the line.
create function _m5i.late_events() returns text[] language sql as $$
  select array['disclosure.delivered', 'disclosure.refused', 'classify.human', 'classify.machine', 'sip.participant_joined',
               'sip.originate_accepted', 'sip.originate_rejected_busy', 'sip.originate_timeout', 'sip.originate_rejected_transport',
               'candidate.wrong_number', 'consent.failed', 'sip.participant_left', 'call.no_answer', 'call.answered', 'candidate.deferred_pre_disclosure'] $$;
create function _m5i.late(p_label text, p_eng uuid, p_old uuid, p_live uuid, p_at timestamptz) returns void language plpgsql as $f$
declare w text; r jsonb; g jsonb; src text; m integer := 0;
begin
  g := _m5i.ei(p_eng) || jsonb_build_object('live attempt', to_jsonb(_m5i.a(p_live)), 'old attempt', to_jsonb(_m5i.a(p_old)));
  foreach w in array _m5i.late_events() loop
    m := m + 1; src := case when w like 'call.%' then 'provider_callback' else 'internal' end;
    r := _m5i.ev(p_old, w, p_at + m * interval '1 millisecond', null, src);
    if w not in ('sip.participant_left', 'call.no_answer', 'call.answered', 'candidate.deferred_pre_disclosure') then
      perform _m5i.eq(p_label || ', late ' || w || ': the answer', 'ignored/unexpected_event', concat_ws('/', r ->> 'status', r ->> 'ignored_reason'));
    end if;
    perform _m5i.same(p_label || ', late ' || w || ': nothing changes', g, _m5i.ei(p_eng) || jsonb_build_object('live attempt', to_jsonb(_m5i.a(p_live)), 'old attempt', to_jsonb(_m5i.a(p_old))));
  end loop;
  -- The one late word that counts, if there was somebody on that line to say it.
  r := _m5i.ev(p_old, 'candidate.opt_out', p_at + interval '1 second');
  if (_m5i.a(p_old)).answered_at is not null then
    perform _m5i.eq(p_label || ', late stop request, it had been answered: one row on the do-not-call list', '1', _m5i.sups((_m5i.e(p_eng)).candidate_id)::text);
    r := _m5i.ev(p_old, 'candidate.opt_out', p_at + interval '2 seconds');
    perform _m5i.eq(p_label || ', stop request again: still one', '1', _m5i.sups((_m5i.e(p_eng)).candidate_id)::text);
    perform _m5i.eq(p_label || ', after the stop request: never dialled again', 'none', _m5i.lists(p_eng, p_at + interval '1 day'));
  else
    perform _m5i.eq(p_label || ', late stop request, nobody had ever answered: ignored, no row', 'ignored/0', (r ->> 'status') || '/' || _m5i.sups((_m5i.e(p_eng)).candidate_id));
    perform _m5i.same(p_label || ', late stop request, nobody had ever answered: nothing changes', g, _m5i.ei(p_eng) || jsonb_build_object('live attempt', to_jsonb(_m5i.a(p_live)), 'old attempt', to_jsonb(_m5i.a(p_old))));
  end if;
end $f$;

select _m5i.crit('G6-late_hangup', 'a late hang-up, end or event of an inbound call after our next dial has started', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; e uuid; a uuid; b uuid; r jsonb; k text;
begin
  foreach k in array array['never bridged', 'ended before consent'] loop
    x := _m5i.start('E', 'g6i' || k, t); e := (x ->> 'eng')::uuid; a := (x ->> 'att')::uuid;
    if k = 'never bridged' then
      perform screening_v2.end_phone_inbound_attempt_unbridged(a, 'deadline', t + interval '6 seconds');
      b := _m5i.dial(e, t + interval '3 minutes');
    else
      perform _m5i.answered(x, t + interval '4 seconds'); perform _m5i.ev(a, 'sip.participant_left', t + interval '20 seconds');
      b := _m5i.dial(e, _m5i.ist(1, 11, 0));
    end if;
    r := screening_v2.end_phone_inbound_attempt_for_call(_m5i.cu('g6i' || k), 'caller_left', (_m5i.a(b)).admitted_at + interval '5 seconds');
    perform _m5i.ok(k || ': the end says it was over', r ->> 'status' in ('already_ended', 'answered', 'not_found'), r::text);
    perform _m5i.late(k, e, a, b, (_m5i.a(b)).admitted_at + interval '6 seconds');
    t := t + interval '5 minutes';
  end loop;
end $q$);

select _m5i.crit('G6-wrong_attempt', 'an event of our older dial while the person is on their own call', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); r jsonb; e uuid; a uuid; o uuid; k text; w text;
begin
  perform _m5i.on();
  foreach k in array array['ended yesterday', 'not answered a minute ago', 'our side failed a minute ago'] loop
    foreach w in array array['ringing', 'answered'] loop
      e := _m5i.mk('g6j' || k || w);
      if k = 'ended yesterday' then
        o := _m5i.dial(e, _m5i.ist(-1, 11, 0));
        perform _m5i.ev(o, 'call.answered', _m5i.ist(-1, 11, 0, 9)); perform _m5i.ev(o, 'candidate.deferred_pre_disclosure', _m5i.ist(-1, 11, 0, 30));
      else
        o := _m5i.dial(e, t - interval '2 minutes');
        if k like 'not%' then perform _m5i.ev(o, 'call.no_answer', t - interval '1 minute', null, 'provider_callback');
        else perform screening_v2.abandon_phone_attempt_infra(o, 60, t - interval '1 minute'); end if;
      end if;
      r := _m5i.ring('g6j' || k || w, _m5i.phone('g6j' || k || w), t); a := (r ->> 'attempt_id')::uuid;
      perform _m5i.eq(k || ', ' || w || ': fixture, the person is on the line', 'bot', r ->> 'route');
      if w = 'answered' then perform _m5i.answered(jsonb_build_object('att', a), t + interval '3 seconds'); end if;
      perform _m5i.late(k || ', ' || w, e, o, a, t + interval '5 seconds');
      update screening_v2.phone_call_attempts set state = 'abandoned', ended_at = t + interval '30 seconds', lease_token = null, lease_owner = null where id = a and ended_at is null;
      t := t + interval '5 minutes';
    end loop;
  end loop;
end $q$);

select _m5i.crit('G6-rejection_race', 'calling in while our dial rings is not a rejection', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); e uuid; f uuid; h uuid; a uuid; b uuid; r jsonb; u timestamptz;
begin
  perform _m5i.on(); perform _m5i.rules(2, false);
  -- 1. they ring us, the bot path ends, our dial goes out within a minute and is cut off early
  e := _m5i.mk('g6k');
  r := _m5i.ring('g6k', _m5i.phone('g6k'), t);
  perform screening_v2.end_phone_inbound_attempt_unbridged((r ->> 'attempt_id')::uuid, 'deadline', t + interval '5 seconds');
  update screening_v2.phone_engagements set next_eligible_at = null where id = e;
  -- the row keeps route recorded after a fallback: put it back to the bridged shape and leave the call open
  update screening_v2.phone_inbound_calls set route = 'bot' where plivo_call_uuid = _m5i.cu('g6k');
  a := _m5i.dial(e, t + interval '40 seconds');
  perform _m5i.ev(a, 'sip.originate_rejected_busy', t + interval '46 seconds');
  perform _m5i.eq('no mark while their call to the bot is open or a minute old', '-', coalesce((_m5i.a(a)).rejection, '-'));
  -- 2. control: a caller of the recorded message only (today''s behaviour) is marked as today
  f := _m5i.mk('g6l');
  perform screening_v2.phone_callback_answer(_m5i.cu('g6l'), _m5i.phone('g6l'), _m5i.line(), t);
  b := _m5i.dial(f, t + interval '40 seconds'); perform _m5i.ev(b, 'sip.originate_rejected_busy', t + interval '46 seconds');
  perform _m5i.eq('a caller of the recorded message: marked as today', 'declined', (_m5i.a(b)).rejection);
  -- 3. we rang, they declined and ring back within a minute: the mark is taken off
  h := _m5i.mk('g6m'); a := _m5i.dial(h, t); perform _m5i.ev(a, 'sip.originate_rejected_busy', t + interval '6 seconds');
  perform _m5i.eq('fixture: marked', 'declined', (_m5i.a(a)).rejection);
  r := _m5i.ring('g6m', _m5i.phone('g6m'), t + interval '50 seconds');
  perform _m5i.eq('ringing back within a minute takes the mark off', 'bot/-', concat_ws('/', r ->> 'route', coalesce((_m5i.a(a)).rejection, '-')));
  h := _m5i.mk('g6n'); a := _m5i.dial(h, t); perform _m5i.ev(a, 'sip.originate_rejected_busy', t + interval '6 seconds');
  r := _m5i.ring('g6n', _m5i.phone('g6n'), t + interval '67 seconds');
  perform _m5i.eq('after a minute the mark stays', 'declined', (_m5i.a(a)).rejection);
end $q$);

select _m5i.crit('G6-late_stop', 'a stop request that arrives after the inbound call has ended is never lost', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; e uuid; a uuid; k text; w text; c uuid; b0 timestamptz := t; r jsonb;
begin
  foreach k in array array['E', 'A', 'S', 'R', 'N'] loop
    foreach w in array array['nothing booked', 'the recruiter booked', 'the person booked by voice', 'the person booked on WhatsApp'] loop
      x := _m5i.start(k, 'g6s' || k || w, b0); e := (x ->> 'eng')::uuid; a := (x ->> 'att')::uuid; c := (_m5i.e(e)).candidate_id;
      perform _m5i.answered(x, b0 + interval '4 seconds');
      perform _m5i.ev(a, 'sip.participant_left', b0 + interval '20 seconds');
      if w <> 'nothing booked' then
        -- the row the booking leaves: only its source and its time matter to the rule
        update screening_v2.phone_appointments set status = 'superseded', cancel_reason = 'superseded' where engagement_id = e and status in ('scheduled', 'confirmed');
        update screening_v2.phone_engagements set inbound_only = false, state = 'scheduled' where id = e;
        insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
        values (e, _m5i.ist(1, 12, 0), _m5i.ist(1, 12, 15), _m5i.date(_m5i.ist(1, 12, 0)), 'scheduled',
                case w when 'the recruiter booked' then 'hr_manual' when 'the person booked by voice' then 'candidate_voice' else 'candidate_whatsapp' end,
                b0 + interval '30 seconds', b0 + interval '30 seconds');
      end if;
      r := _m5i.ev(a, 'candidate.opt_out', b0 + interval '40 seconds');
      perform _m5i.eq(k || ', ' || w || ': rows on the do-not-call list', case when w like 'the person%' then '0' else '1' end, _m5i.sups(c)::text);
      if w not like 'the person%' then
        perform _m5i.ev(a, 'candidate.opt_out', b0 + interval '45 seconds');
        perform _m5i.eq(k || ', ' || w || ': still one row after a retry', '1', _m5i.sups(c)::text);
        perform _m5i.eq(k || ', ' || w || ': in no list the next day', 'none', _m5i.lists(e, _m5i.ist(1, 12, 1)));
      end if;
      b0 := b0 + interval '2 minutes';
    end loop;
  end loop;
end $q$);

select _m5i.crit('G6-late_stop_old_booking', 'a slot the person booked before the call does not hold a later stop request back', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; e uuid; a uuid;
begin
  x := _m5i.start('S', 'g6t', t); e := (x ->> 'eng')::uuid; a := (x ->> 'att')::uuid;
  perform _m5i.answered(x, t + interval '4 seconds'); perform _m5i.ev(a, 'sip.participant_left', t + interval '20 seconds');
  perform _m5i.ev(a, 'candidate.opt_out', t + interval '40 seconds');
  perform _m5i.eq('on the list', '1', _m5i.sups((_m5i.e(e)).candidate_id)::text);
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- G7. Defaults and doors.
-- ═════════════════════════════════════════════════════════════════════
select _m5i.crit('G7-defaults', 'a fresh database has inbound off and nothing marked', $q$
declare r record;
begin
  perform _m5i.eq('the switch', 'false', (select inbound_bot_on::text from screening_v2.phone_dial_rules where id));
  perform _m5i.eq('the switch''s own default', 'false', (select column_default from information_schema.columns where table_schema = 'screening_v2' and table_name = 'phone_dial_rules' and column_name = 'inbound_bot_on'));
  perform _m5i.eq('inbound-only defaults to false and is never empty', 'false/NO', (select column_default || '/' || is_nullable from information_schema.columns where table_schema = 'screening_v2' and table_name = 'phone_engagements' and column_name = 'inbound_only'));
  perform _m5i.eq('no attempt, no marked screening, no routed call', '0/0/0', concat_ws('/', (select count(*) from screening_v2.phone_call_attempts where kind = 'inbound'),
    (select count(*) from screening_v2.phone_engagements where inbound_only), (select count(*) from screening_v2.phone_inbound_calls where route is not null)));
  for r in select * from (values ('one conversation', '1', screening_v2.phone_inbound_max_live()::text),
      ('no hold after a call', '00:00:00', screening_v2.phone_inbound_postcall_hold()::text), ('two-minute guard', '00:02:00', screening_v2.phone_inbound_unbridged_guard()::text),
      ('a refusal is an opt-out', 'true', screening_v2.phone_inbound_refusal_is_opt_out()::text), ('closed-out callers are screened', 'true', screening_v2.phone_inbound_reopen_closed()::text),
      ('a mismatch never releases the number', 'false', screening_v2.phone_inbound_mismatch_releases_number()::text),
      ('the server hook says yes until the server part is in', 'true', screening_v2.phone_inbound_server_take(_m5i.cu('g7'), _m5i.ist(0, 11, 0))::text)) v(l, w, g) loop
    perform _m5i.eq(r.l, r.w, r.g);
  end loop;
end $q$);

select _m5i.crit('G7-switched_off', 'switched off, every caller of every kind hears the message and every new function refuses', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); k text; r jsonb;
begin
  foreach k in array array['E', 'A', 'S', 'R', 'N', 'O'] loop
    perform _m5i.prior(k, 'g7' || k, t);
    perform _m5i.heard('switch off, prior ' || k, 'g7' || k, _m5i.phone('g7' || k), t);
    perform _m5i.heard('switch off, pilot list, prior ' || k, 'g7p' || k, _m5i.phone('g7' || k), t, p_audience => 'pilot', p_allow => array[_m5i.dig(_m5i.phone('g7' || k))]);
    r := screening_v2.end_phone_inbound_attempt_for_call(_m5i.cu('g7' || k), 'deadline', t + interval '5 seconds');
    perform _m5i.eq('no attempt to end, prior ' || k, 'not_found', r ->> 'status');
    perform _m5i.ok('no session can be put on it, prior ' || k, screening_v2.phone_inbound_set_session(_m5i.cu('g7' || k), _m5i.id('x', '1')) ->> 'status' is distinct from 'ok'
      and (_m5i.row('g7' || k)).inbound_session_id is null, to_jsonb(_m5i.row('g7' || k))::text);
    perform _m5i.ok('no barrier can be put on it, prior ' || k, screening_v2.phone_inbound_mark_barrier(_m5i.cu('g7' || k), t) ->> 'status' is distinct from 'ok'
      and (_m5i.row('g7' || k)).barrier_passed_at is null, to_jsonb(_m5i.row('g7' || k))::text);
  end loop;
  perform _m5i.eq('an unknown attempt', 'not_found', screening_v2.end_phone_inbound_attempt_unbridged(_m5i.id('x', '2'), 'deadline', t) ->> 'status');
  perform _m5i.eq('an unknown call', 'not_found', screening_v2.end_phone_inbound_attempt_for_call(_m5i.cu('nobody'), 'deadline', t) ->> 'status');
  perform _m5i.eq('an ordinary screening has no mark to lift', 'not_marked', screening_v2.phone_inbound_clear_marker(_m5i.id('eng', 'g7E'), t, true));
  perform _m5i.eq('and no hold', '-', coalesce(screening_v2.phone_inbound_marker_hold(_m5i.id('eng', 'g7E'), false), '-'));
end $q$);

select _m5i.crit('G7-outbound_attempt', 'the inbound end never touches an outbound attempt', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); e uuid := _m5i.mk('g7o'); a uuid; g jsonb; r jsonb;
begin
  a := _m5i.dial(e, t); g := _m5i.ei(e) || jsonb_build_object('a', to_jsonb(_m5i.a(a)));
  r := screening_v2.end_phone_inbound_attempt_unbridged(a, 'deadline', t + interval '5 seconds');
  perform _m5i.ok('it does not say ended', r ->> 'status' is distinct from 'ended', r::text);
  perform _m5i.same('nothing changes', g, _m5i.ei(e) || jsonb_build_object('a', to_jsonb(_m5i.a(a))));
end $q$);

select _m5i.crit('G7-doors', 'only the service role reaches the new functions, with a pinned search path and time limits', $q$
declare r record; n integer := 0; c text;
begin
  for r in select p.oid, p.proname, p.proconfig, p.prosecdef, p.proacl from pg_proc p where p.pronamespace = 'screening_v2'::regnamespace
            and (p.proname like 'phone\_inbound\_%' or p.proname like '%\_phone\_inbound\_%' or p.proname = 'phone_session_inbound_context') and p.proname <> 'phone_inbound_retention' loop
    n := n + 1;
    perform _m5i.ok(r.proname || ': closed to the public roles', r.proacl is not null and not has_function_privilege('anon', r.oid, 'execute')
      and not has_function_privilege('authenticated', r.oid, 'execute')
      and not exists (select 1 from aclexplode(r.proacl) a where a.grantee = 0), coalesce(r.proacl::text, 'default grants'));
    perform _m5i.ok(r.proname || ': search path pinned', array_to_string(r.proconfig, ' ') like '%search_path=%', array_to_string(r.proconfig, ' '));
  end loop;
  perform _m5i.ok('the new functions exist', n >= 18, n::text);
  select array_to_string(proconfig, ' ') into c from pg_proc where pronamespace = 'screening_v2'::regnamespace and proname = 'phone_inbound_answer';
  perform _m5i.ok('the answer is limited to 1.5 seconds and 800 ms for a lock', c like '%statement_timeout=1500ms%' and c like '%lock_timeout=800ms%', c);
  foreach c in array array['phone_inbound_answer', 'end_phone_inbound_attempt_unbridged', 'end_phone_inbound_attempt_for_call', 'phone_inbound_set_session', 'phone_inbound_mark_barrier',
                           'phone_session_inbound_context', 'phone_inbound_orphan_read', 'phone_inbound_server_take', 'phone_inbound_server_release'] loop
    perform _m5i.ok(c || ': open to the service role', (select bool_and(has_function_privilege('service_role', p.oid, 'execute')) from pg_proc p where p.pronamespace = 'screening_v2'::regnamespace and p.proname = c));
  end loop;
end $q$);

-- What the worker and the room sweep read, and the rules of the wrong person and of the mark.
select _m5i.crit('G4-wrong_person_rules', 'someone else on the phone: the number is never released, and only the recruiter may start dialling again', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; e uuid; a uuid; r jsonb; i integer; b jsonb;
begin
  x := _m5i.start('N', 'g4w', t); e := (x ->> 'eng')::uuid; a := (x ->> 'att')::uuid;
  update screening_v2.candidates set ashby_phone_applied_at = _m5i.ist(-20, 9, 0) where id = (_m5i.e(e)).candidate_id;
  for i in 1..3 loop
    if i > 1 then r := _m5i.ring('g4w' || i, _m5i.phone('g4w'), t); a := (r ->> 'attempt_id')::uuid;
      perform _m5i.eq('call ' || i || ' takes the same cycle again', 'bot/' || e, concat_ws('/', r ->> 'route', r ->> 'engagement_id')); end if;
    perform _m5i.answered(jsonb_build_object('att', a), t + interval '4 seconds');
    perform _m5i.ev(a, 'candidate.deferred_pre_disclosure', t + interval '20 seconds', '{"inbound_deferral":"wrong_person"}');
    r := screening_v2.release_ashby_number_after_identity_mismatch(a, t + interval '21 seconds');
    perform _m5i.eq('wrong person ' || i || ': no release', 'not_applicable', r ->> 'status');
    t := t + interval '2 minutes';
  end loop;
  perform _m5i.ok('it never counts as a first mismatch', (select identity_mismatch_attempt_id from screening_v2.ashby_application_links where id = _m5i.id('link', 'g4w')) is null);
  perform _m5i.ok('the number is still there', (select phone_e164 is not null and phone_valid from screening_v2.candidates where id = (_m5i.e(e)).candidate_id));
  perform _m5i.eq('the candidate side cannot lift the mark', 'held_wrong_person/true', screening_v2.phone_inbound_clear_marker(e, t, false) || '/' || (_m5i.e(e)).inbound_only);
  perform _m5i.eq('the recruiter can', 'cleared/false', screening_v2.phone_inbound_clear_marker(e, t, true) || '/' || (_m5i.e(e)).inbound_only);
end $q$);

select _m5i.crit('G4-mark_lifted', 'busy on a new cycle turns it into an ordinary screening, dialled tomorrow at the earliest', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; e uuid;
begin
  x := _m5i.start('N', 'g4b', t); e := (x ->> 'eng')::uuid;
  perform _m5i.answered(x, t + interval '4 seconds');
  perform _m5i.ev((x ->> 'att')::uuid, 'candidate.deferred_pre_disclosure', t + interval '20 seconds', '{"inbound_deferral":"busy"}');
  perform _m5i.eq('not today', 'none', _m5i.lists(e, _m5i.ist(0, 20, 0)));
  perform _m5i.eq('tomorrow', 'due/ok', _m5i.lists(e, _m5i.ist(1, 9, 1)) || '/' || _m5i.would(e, _m5i.ist(1, 9, 1)));
end $q$);

select _m5i.crit('G4-lift_by_staff', 'a do-not-call lifted by staff does not come back because the person rings in', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); e uuid; c uuid := _m5i.id('cand', 'g4f'); r jsonb;
begin
  perform _m5i.on(); perform _m5i.prior('O', 'g4f', t);
  r := screening_v2.release_candidate_phone_suppression(c, '00000000-0000-4000-8000-0000000000ad', _m5i.ist(-3, 12, 0));
  perform _m5i.eq('fixture: lifted', '0', _m5i.sups(c)::text);
  r := _m5i.ring('g4f', _m5i.phone('g4f'), t);
  perform _m5i.eq('screened', 'bot', r ->> 'route');
  perform _m5i.eq('still lifted', '0', _m5i.sups(c)::text);
end $q$);

select _m5i.crit('G4-context', 'the worker is told not to promise a call to anyone on the list', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; r jsonb; s uuid; k text; c uuid;
begin
  foreach k in array array['E', 'S', 'O', 'E-listed', 'S-listed', 'R-listed'] loop
    if k like '%-listed' then
      perform _m5i.on(); perform _m5i.prior(left(k, 1), 'g4t' || k, t); c := _m5i.id('cand', 'g4t' || k);
      insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source, created_at) values (c, _m5i.dig(_m5i.phone('g4t' || k)), 'operator', 'operator', t - interval '1 minute');
      r := _m5i.ring('g4t' || k, _m5i.phone('g4t' || k), t);
      x := jsonb_build_object('eng', r ->> 'engagement_id', 'att', r ->> 'attempt_id');
    else
      x := _m5i.start(k, 'g4t' || k, t);
    end if;
    s := coalesce((_m5i.e((x ->> 'eng')::uuid)).session_id, _m5i.session((x ->> 'eng')::uuid, t, 'waiting'));
    perform screening_v2.phone_inbound_set_session(_m5i.cu('g4t' || k), s);
    r := screening_v2.phone_session_inbound_context(s);
    perform _m5i.eq(k || ': inbound_no_dial', (k not in ('E', 'S'))::text, coalesce(r ->> 'inbound_no_dial', r -> 'context' ->> 'inbound_no_dial', 'null'));
    perform screening_v2.end_phone_inbound_attempt_unbridged((x ->> 'att')::uuid, 'deadline', t + interval '5 seconds');
    t := t + interval '2 minutes';
  end loop;
end $q$);

select _m5i.crit('G4-no_expiry', 'an unused inbound-only cycle survives ninety days of sweeps and takes another call', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; e uuid; d integer; u timestamptz; r jsonb; s uuid;
begin
  x := _m5i.start('N', 'g4y', t); e := (x ->> 'eng')::uuid; s := _m5i.session(e, t, 'waiting');
  perform screening_v2.phone_inbound_set_session(_m5i.cu('g4y'), s);
  perform _m5i.answered(x, t + interval '4 seconds'); perform _m5i.ev((x ->> 'att')::uuid, 'sip.participant_left', t + interval '20 seconds');
  foreach d in array array[0, 1, 2, 30, 90] loop
    u := _m5i.ist(d, 20, 0);
    perform screening_v2.reclaim_phone_attempt_leases(50, u); perform screening_v2.sweep_phone_day_rolled(50, u); perform screening_v2.sweep_phone_same_day_retry(50, u);
    perform screening_v2.expire_phone_appointments(900, 50, u); perform screening_v2.sweep_phone_orphan_sessions(50, 14400, u);
    perform screening_v2.sweep_phone_stranded_sessions(50, u); perform screening_v2.finalize_phone_partial_sessions(50, 180, u);
  end loop;
  perform _m5i.eq('still open and marked', 'eligible/true', (_m5i.e(e)).state || '/' || (_m5i.e(e)).inbound_only);
  r := _m5i.ring('g4y2', _m5i.phone('g4y'), _m5i.ist(91, 11, 0));
  perform _m5i.eq('the next call takes it', 'bot/' || e, concat_ws('/', r ->> 'route', r ->> 'engagement_id'));
end $q$);

select _m5i.crit('G4-holds_nobody', 'an unused inbound-only cycle holds no other screening of the person', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; e uuid; f uuid; r jsonb;
begin
  f := _m5i.mk('g4q', 'eligible');
  x := _m5i.start('N', 'g4p', t); e := (x ->> 'eng')::uuid;
  perform screening_v2.end_phone_inbound_attempt_unbridged((x ->> 'att')::uuid, 'deadline', t + interval '5 seconds');
  update screening_v2.phone_engagements set candidate_id = _m5i.id('cand', 'g4p'), updated_at = _m5i.ist(1, 8, 0) where id = f;
  perform _m5i.eq('the person''s other screening is dialled', 'due/false', _m5i.lists(f, _m5i.ist(1, 9, 1)) || '/' || screening_v2.phone_due_sibling_blocked(f, _m5i.ist(1, 9, 1), 120, false));
  perform _m5i.mk('g4r', 'pending_prereqs', p_phone => _m5i.phone('g4p'), p_map_of => 'g4p');
  r := screening_v2.ensure_ashby_phone_engagement(_m5i.id('link', 'g4r'), t + interval '1 hour');
  perform _m5i.eq('a new application to the same job is not held as a duplicate', 'eligible', (_m5i.e(_m5i.id('eng', 'g4r'))).state);
end $q$);

select _m5i.crit('G4-orphan_read', 'the room sweep can tell an ended inbound call from a live one', $q$
declare t timestamptz := _m5i.ist(0, 11, 0); x jsonb; s uuid; r record;
begin
  x := _m5i.start('E', 'g4o', t); s := _m5i.session((x ->> 'eng')::uuid, t, 'waiting');
  perform screening_v2.phone_inbound_set_session(_m5i.cu('g4o'), s);
  select * into r from screening_v2.phone_inbound_orphan_read(array[s]);
  perform _m5i.eq('live', concat_ws('/', s, 'true', 'inbound', 'admitted', '-'), concat_ws('/', r.session_id, r.found::text, r.kind, r.state, coalesce(r.ended_at::text, '-')));
  perform screening_v2.end_phone_inbound_attempt_unbridged((x ->> 'att')::uuid, 'deadline', t + interval '5 seconds');
  select * into r from screening_v2.phone_inbound_orphan_read(array[s]);
  perform _m5i.eq('ended', concat_ws('/', s, 'true', 'inbound', 'abandoned', t + interval '5 seconds'), concat_ws('/', r.session_id, r.found::text, r.kind, r.state, coalesce(r.ended_at::text, '-')));
end $q$);

-- ═════════════════════════════════════════════════════════════════════
-- Result: one line per group, every failure in full, one error at the end.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare r record; v_bad integer;
begin
  for r in select * from _m5i.result where status <> 'pass' order by ord loop
    raise notice E'm065_pr1a_indep % %: %\n%', upper(r.status), r.crit, r.title, r.detail;
  end loop;
  for r in select grp, count(*) c, count(*) filter (where status = 'pass') p, sum(n) n from _m5i.result group by grp order by grp loop
    raise notice 'm065_pr1a_indep %: % of % criteria passed, % checks', r.grp, r.p, r.c, r.n;
  end loop;
  select count(*) into v_bad from _m5i.result where status <> 'pass';
  if v_bad > 0 then
    raise exception 'm065_pr1a_indep: % criteria FAILED: %', v_bad, (select string_agg(crit, ', ' order by ord) from _m5i.result where status <> 'pass');
  end if;
end;
$$;

rollback;
