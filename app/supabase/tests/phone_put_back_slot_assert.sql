-- =====================================================================
-- 0255 assertions: a put-back gives the booked slot back. Run against the complete migration chain, in ONE
-- transaction that is rolled back. A failed check raises 'put_back_slot: <check>: ...'. Self-contained and safe
-- to run twice. Every call passes an explicit p_now; the pinned IST day 2033-03-09 is used by no other suite.
-- Every name, address and number below is invented.
--
--   P1  posture: one signature, security definer, search_path the only SET clause, service_role only.
--   P2  book, admit, put back: the slot is live again (`scheduled`, version raised), the engagement waits; the
--       answer and the audit row keep exactly their 0083 keys.
--   P3  not listed one second before the wait ends, listed when it has, dialled, spent once, one row only.
--   P4  a slot the candidate confirmed on a call comes back as `confirmed`.
--   P5  a repeated put-back is `already_ended` and touches nothing; a second real put-back works again.
--   P6  moved meanwhile (another slot is live): the old one stays spent. Moved and cancelled: the same.
--   P7  history (superseded, cancelled, an older spent slot) neither blocks nor comes back.
--   P8  do-not-call meanwhile, on the person (this or an older number) or on the line only: stays spent.
--   P9  WhatsApp STOP, a STOP phrase or Not interested meanwhile: stays spent. An older close does not count.
--   P10 the engagement ended meanwhile: nothing restored, the slot stays spent.
--   P11 an ordinary dial (kind initial) put back: no slot changes.
--   P12 the window trigger: a slot outside today's window comes back; a trigger that raises does not fail the
--       put-back.
--   P13 still no server until the slot is over: `missed` by the existing rule, eligible the same day.
--   P14 a new booking after the put-back needs the raised version and leaves one live slot.
--   P15 a WhatsApp booking: listed by its own read after the wait and not before; no message is written.
-- =====================================================================
\set ON_ERROR_STOP on

begin;

create schema _pbs;

create function _pbs.ok(p_check text, p_cond boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_cond is not true then
    raise exception 'put_back_slot: %: %', p_check, coalesce(p_detail, '(null)');
  end if;
end;
$$;

create function _pbs.at(p_hhmmss text, p_day integer default 0)
returns timestamptz language sql stable as $$
  select ((date '2033-03-09' + p_day)::text || ' ' || p_hhmmss || '+05:30')::timestamptz
$$;

update screening_v2.phone_control
   set halted_at = null, halt_reason = null, updated_at = _pbs.at('09:00:00', -5);
update screening_v2.whatsapp_control
   set warm_on = false, cold_on = false, tests_on = false, warm_first_on_at = null, cold_first_on_at = null,
       tests_first_on_at = null, ever_on_at = null, paused_at = null, pause_reason = null, sender_ok_at = null,
       warm_held_at = null;

create table _pbs.role as
  with r as (
    insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active)
    values ('put back fixture', 'put back fixture', '[]'::jsonb,
            '[{"id":"pq1","question":"Question one?","mandatory":true}]'::jsonb, true)
    returning id)
  select id from r;

-- One job, person, application and engagement. p_digits is the line's last five digits.
create function _pbs.fx(p_tag text, p_digits text, p_state text default 'eligible')
returns uuid language plpgsql as $$
declare v_role uuid; v_map uuid; v_cand uuid; v_link uuid; v_eng uuid; s text;
begin
  select id into v_role from _pbs.role;
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     activation_at)
  values ('pbs-' || p_tag, v_role, '00000000-0000-4000-8000-0000000000aa', 'pbs-hc-' || p_tag, 'pbs-ta-' || p_tag,
          'enabled', 'manual', _pbs.at('09:00:00', -30))
  returning id into v_map;
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
  values (v_role, 'Fixture ' || p_tag, 'pbs-' || p_tag || '@example.test', '+9199993' || p_digits, true)
  returning id into v_cand;
  insert into screening_v2.consent_records (candidate_id, status, consents, version)
  values (v_cand, 'granted',
          '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[],
          '2026-08-04.1');
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at)
  values ('pbs-app-' || p_tag, 'pbs-ext-' || p_tag, 'pbs-' || p_tag, v_map, repeat('p', 64), v_cand,
          _pbs.at('09:00:00', -10))
  returning id into v_link;
  foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v_link, s, null, null, null, null);
  end loop;
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number, updated_at)
  values (v_link, v_cand, v_role, p_state, 1, _pbs.at('09:00:00', -1))
  returning id into v_eng;
  return v_eng;
end;
$$;

-- A slot 10:05 to 10:35 on the pinned day, booked at 09:30 through the booking function.
create function _pbs.book(p_eng uuid, p_source text default 'hr_manual')
returns uuid language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.schedule_phone_appointment(p_eng, _pbs.at('10:05:00'), _pbs.at('10:35:00'), p_source, null,
                                               null, _pbs.at('09:30:00'));
  perform _pbs.ok('book', r ->> 'status' = 'ok', r::text);
  return (r ->> 'appointment_id')::uuid;
end;
$$;

-- Admit the booked call; answers the attempt.
create function _pbs.admit(p_eng uuid, p_now timestamptz, p_kind text default 'scheduled')
returns uuid language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.admit_phone_attempt(p_eng, p_kind, 'pbs', 60, p_now);
  perform _pbs.ok('admit', r ->> 'status' = 'ok', r::text);
  return (r ->> 'attempt_id')::uuid;
end;
$$;

create function _pbs.back(p_att uuid, p_now timestamptz)
returns jsonb language sql as $$ select screening_v2.abandon_phone_attempt_infra(p_att, 300, p_now) $$;

create function _pbs.slot(p_apt uuid) returns text language sql stable as $$
  select status || '/' || version from screening_v2.phone_appointments where id = p_apt
$$;
create function _pbs.listed(p_eng uuid, p_now timestamptz) returns boolean language sql stable as $$
  select exists (select 1 from screening_v2.list_phone_due(p_now, 200, 120, p_eng, false))
$$;
create function _pbs.live(p_eng uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.phone_appointments
   where engagement_id = p_eng and status in ('scheduled','confirmed')
$$;

-- P1
do $$
declare p record;
begin
  perform _pbs.ok('P1 one signature', (select count(*) from pg_proc where proname = 'abandon_phone_attempt_infra') = 1);
  select * into p from pg_proc
   where oid = 'screening_v2.abandon_phone_attempt_infra(uuid,integer,timestamptz)'::regprocedure;
  perform _pbs.ok('P1 definer', p.prosecdef);
  perform _pbs.ok('P1 search_path', p.proconfig = array['search_path=pg_catalog, screening_v2'], p.proconfig::text);
  perform _pbs.ok('P1 service_role', has_function_privilege('service_role', p.oid, 'execute'));
  perform _pbs.ok('P1 nobody else', not has_function_privilege('anon', p.oid, 'execute')
                                and not has_function_privilege('authenticated', p.oid, 'execute')
                                and not exists (select 1 from aclexplode(p.proacl) x where x.grantee = 0));
end;
$$;

-- P2, P3, P5
do $$
declare e uuid := _pbs.fx('main', '00001'); s uuid; a uuid; b uuid; r jsonb; m jsonb;
begin
  s := _pbs.book(e);
  perform _pbs.ok('P2 listed at the slot', _pbs.listed(e, _pbs.at('10:05:00')));
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  perform _pbs.ok('P2 spent', _pbs.slot(s) = 'fulfilled/2', _pbs.slot(s));
  r := _pbs.back(a, _pbs.at('10:05:03'));
  perform _pbs.ok('P2 live again', _pbs.slot(s) = 'scheduled/3', _pbs.slot(s));
  perform _pbs.ok('P2 answer', r = jsonb_build_object('status', 'abandoned', 'restored', true, 'backoff_seconds', 300,
                                                      'engagement_id', e), r::text);
  perform _pbs.ok('P2 engagement', (select state = 'scheduled' and state_reason = 'infra_deferred'
                                       and next_eligible_at = _pbs.at('10:10:03')
                                      from screening_v2.phone_engagements where id = e));
  select metadata into m from screening_v2.audit_events
   where action = 'phone_attempt_ended' and target_id = a::text;
  perform _pbs.ok('P2 audit keys', (select array_agg(k order by k) from jsonb_object_keys(m) k)
    = array['attempt_seq','attempt_state','backoff_seconds','budget_charged','dial_jobs_completed','engagement_id',
            'reason','restored','restored_state'], m::text);
  perform _pbs.ok('P2 nothing else audited',
    (select count(*) from screening_v2.audit_events where target_id = s::text and created_at is not null) = 1);

  r := _pbs.back(a, _pbs.at('10:06:00'));
  perform _pbs.ok('P5 repeated', r = '{"status":"already_ended"}'::jsonb and _pbs.slot(s) = 'scheduled/3',
                  r::text || _pbs.slot(s));

  perform _pbs.ok('P3 waits', not _pbs.listed(e, _pbs.at('10:10:02')));
  perform _pbs.ok('P3 refused while waiting',
    screening_v2.admit_phone_attempt(e, 'scheduled', 'pbs', 60, _pbs.at('10:10:02')) ->> 'status' = 'not_yet_eligible');
  perform _pbs.ok('P3 listed again', _pbs.listed(e, _pbs.at('10:10:03')));

  b := _pbs.admit(e, _pbs.at('10:10:10'));
  perform _pbs.back(b, _pbs.at('10:10:12'));
  perform _pbs.ok('P5 second put-back', _pbs.slot(s) = 'scheduled/5', _pbs.slot(s));
  r := _pbs.back(a, _pbs.at('10:10:13'));
  perform _pbs.ok('P5 the first attempt again', _pbs.slot(s) = 'scheduled/5' and r ->> 'status' = 'already_ended');

  b := _pbs.admit(e, _pbs.at('10:15:20'));
  perform _pbs.ok('P3 dialled, spent once', _pbs.slot(s) = 'fulfilled/6' and _pbs.live(e) = 0, _pbs.slot(s));
  r := _pbs.back(a, _pbs.at('10:15:21'));
  perform _pbs.ok('P5 an old put-back during a later call', _pbs.slot(s) = 'fulfilled/6', _pbs.slot(s));
  perform _pbs.ok('P3 not listed in the call', not _pbs.listed(e, _pbs.at('10:15:30')));
  perform _pbs.ok('P3 one slot row, one counted call',
    (select count(*) from screening_v2.phone_appointments where engagement_id = e) = 1
    and screening_v2.phone_engagement_reached_dials(e) = 1);
end;
$$;

-- P4
do $$
declare e uuid := _pbs.fx('voice', '00002'); s uuid; a uuid;
begin
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, confirmed_at, created_at, updated_at)
  values (e, _pbs.at('10:05:00'), _pbs.at('10:20:00'), date '2033-03-09', 'confirmed', 'candidate_voice',
          _pbs.at('09:30:00'), _pbs.at('09:30:00'), _pbs.at('09:30:00'))
  returning id into s;
  update screening_v2.phone_engagements set state = 'scheduled' where id = e;
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  perform _pbs.back(a, _pbs.at('10:05:03'));
  perform _pbs.ok('P4 confirmed again', _pbs.slot(s) = 'confirmed/3', _pbs.slot(s));
end;
$$;

-- P6: another slot meanwhile, live or already cancelled.
do $$
declare e uuid; s uuid; a uuid; r jsonb; v text; n integer := 0;
begin
  foreach v in array array['scheduled','confirmed','cancelled','superseded'] loop
    n := n + 1;
    e := _pbs.fx('moved-' || v, '0001' || n);
    s := _pbs.book(e);
    a := _pbs.admit(e, _pbs.at('10:05:01'));
    insert into screening_v2.phone_appointments
      (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
    values (e, _pbs.at('15:00:00'), _pbs.at('15:30:00'), date '2033-03-09', v, 'hr_manual',
            _pbs.at('10:05:02'), _pbs.at('10:05:02'));
    r := _pbs.back(a, _pbs.at('10:05:03'));
    perform _pbs.ok('P6 ' || v, _pbs.slot(s) = 'fulfilled/2' and r ->> 'restored' = 'true'
                                and _pbs.live(e) = (v in ('scheduled','confirmed'))::integer, _pbs.slot(s) || r::text);
  end loop;
end;
$$;

-- P7
do $$
declare e uuid := _pbs.fx('history', '00020'); s uuid; a uuid; old uuid;
begin
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
  values (e, _pbs.at('11:00:00', -1), _pbs.at('11:30:00', -1), date '2033-03-08', 'superseded', 'hr_manual',
          _pbs.at('10:00:00', -1), _pbs.at('10:01:00', -1)),
         (e, _pbs.at('12:00:00', -1), _pbs.at('12:30:00', -1), date '2033-03-08', 'cancelled', 'hr_manual',
          _pbs.at('10:02:00', -1), _pbs.at('10:03:00', -1));
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
  values (e, _pbs.at('13:00:00', -1), _pbs.at('13:30:00', -1), date '2033-03-08', 'fulfilled', 'hr_manual',
          _pbs.at('10:04:00', -1), _pbs.at('13:00:00', -1))
  returning id into old;
  s := _pbs.book(e);
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  perform _pbs.back(a, _pbs.at('10:05:03'));
  perform _pbs.ok('P7', _pbs.slot(s) = 'scheduled/3' and _pbs.slot(old) = 'fulfilled/1' and _pbs.live(e) = 1,
                  _pbs.slot(s) || ' ' || _pbs.slot(old));

  -- Only the slot THIS admission spent: with that row gone, an older spent one stays spent.
  a := _pbs.admit(e, _pbs.at('10:10:10'));
  delete from screening_v2.phone_appointments where id = s;
  perform _pbs.back(a, _pbs.at('10:10:12'));
  perform _pbs.ok('P7 older', _pbs.slot(old) = 'fulfilled/1' and _pbs.live(e) = 0, _pbs.slot(old));
end;
$$;

-- P8
do $$
declare e uuid; s uuid; a uuid; c uuid; d text; o uuid; other uuid;
begin
  e := _pbs.fx('dnc-person', '00030');
  s := _pbs.book(e);
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  select candidate_id into c from screening_v2.phone_engagements where id = e;
  perform screening_v2.suppress_candidate_phone(c, 'candidate_opt_out', 'candidate', null, _pbs.at('10:05:02'));
  perform _pbs.back(a, _pbs.at('10:05:03'));
  perform _pbs.ok('P8 person', _pbs.slot(s) = 'fulfilled/2', _pbs.slot(s));

  e := _pbs.fx('dnc-line', '00031');
  s := _pbs.book(e);
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  select k.id, screening_v2.sha256_hex(k.phone_e164) into c, d
    from screening_v2.phone_engagements x join screening_v2.candidates k on k.id = x.candidate_id where x.id = e;
  o := _pbs.fx('dnc-other', '00032');
  select candidate_id into other from screening_v2.phone_engagements where id = o;
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source, created_at)
  values (other, d, 'candidate_opt_out', 'candidate', _pbs.at('10:05:02'));
  perform _pbs.back(a, _pbs.at('10:05:03'));
  perform _pbs.ok('P8 line', _pbs.slot(s) = 'fulfilled/2', _pbs.slot(s));

  -- The person, by an older number of theirs.
  e := _pbs.fx('dnc-old-number', '00033');
  s := _pbs.book(e);
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  select candidate_id into c from screening_v2.phone_engagements where id = e;
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source, created_at)
  values (c, repeat('0', 64), 'candidate_opt_out', 'candidate', _pbs.at('10:05:02'));
  perform _pbs.back(a, _pbs.at('10:05:03'));
  perform _pbs.ok('P8 older number', _pbs.slot(s) = 'fulfilled/2', _pbs.slot(s));
end;
$$;

-- P9
do $$
declare e uuid; s uuid; a uuid; v text; l uuid; c uuid; n integer := 0;
begin
  foreach v in array array['stop','stop_maybe','no','old_close','quiet'] loop
    n := n + 1;
    e := _pbs.fx('wa-' || v, '0004' || n);
    s := _pbs.book(e);
    a := _pbs.admit(e, _pbs.at('10:05:01'));
    select application_link_id, candidate_id into l, c from screening_v2.phone_engagements where id = e;
    insert into screening_v2.whatsapp_threads
      (application_link_id, candidate_id, lane, recipient_sha256, opted_out_at, pending_confirm, pending_confirm_at,
       answer, answer_at, answer_source, closed_reason, closed_at, last_activity_at, created_at, updated_at)
    select l, c, 'warm', screening_v2.sha256_hex(k.phone_e164),
           case when v = 'stop' then _pbs.at('10:05:02') end,
           case when v = 'stop_maybe' then 'stop' end, case when v = 'stop_maybe' then _pbs.at('10:05:02') end,
           case when v = 'no' then 'no' end, case when v = 'no' then _pbs.at('10:05:00') end,
           case when v = 'no' then 'button' end,
           case when v = 'no' then 'whatsapp_not_interested' when v = 'old_close' then 'whatsapp_no_reply' end,
           case when v = 'no' then _pbs.at('10:05:02') when v = 'old_close' then _pbs.at('10:00:00', -1) end,
           _pbs.at('10:05:02'), _pbs.at('09:00:00', -1), _pbs.at('10:05:02')
      from screening_v2.candidates k where k.id = c;
    perform _pbs.back(a, _pbs.at('10:05:03'));
    perform _pbs.ok('P9 ' || v, _pbs.slot(s) = case when v in ('old_close','quiet') then 'scheduled/3'
                                                    else 'fulfilled/2' end, _pbs.slot(s));
  end loop;
end;
$$;

-- P10
do $$
declare e uuid := _pbs.fx('ended', '00050'); s uuid; a uuid; r jsonb;
begin
  s := _pbs.book(e);
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'stage_conflict', terminal_at = _pbs.at('10:05:02') where id = e;
  r := _pbs.back(a, _pbs.at('10:05:03'));
  perform _pbs.ok('P10', r ->> 'restored' = 'false' and _pbs.slot(s) = 'fulfilled/2', r::text || _pbs.slot(s));
end;
$$;

-- P11: the spent slot even carries the very instant of the ordinary admission.
do $$
declare e uuid := _pbs.fx('initial', '00051'); s uuid; a uuid; r jsonb;
begin
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
  values (e, _pbs.at('13:00:00', -1), _pbs.at('13:30:00', -1), date '2033-03-08', 'fulfilled', 'hr_manual',
          _pbs.at('10:00:00', -1), _pbs.at('10:05:01'))
  returning id into s;
  a := _pbs.admit(e, _pbs.at('10:05:01'), 'initial');
  r := _pbs.back(a, _pbs.at('10:05:03'));
  perform _pbs.ok('P11', r ->> 'restored' = 'true' and _pbs.slot(s) = 'fulfilled/1', r::text || _pbs.slot(s));
  perform _pbs.ok('P11 state', (select state from screening_v2.phone_engagements where id = e) = 'eligible');
end;
$$;

-- P12
do $$
declare e uuid := _pbs.fx('window', '00052'); s uuid; a uuid;
begin
  s := _pbs.book(e);
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  -- The window narrowed after the slot was booked (0092's case): its start is now outside it.
  alter table screening_v2.phone_appointments disable trigger trg_phone_appointment_window;
  update screening_v2.phone_appointments
     set starts_at = _pbs.at('07:00:00'), ends_at = _pbs.at('07:30:00') where id = s;
  alter table screening_v2.phone_appointments enable trigger trg_phone_appointment_window;
  perform _pbs.back(a, _pbs.at('10:05:03'));
  perform _pbs.ok('P12 outside the window', _pbs.slot(s) = 'scheduled/3', _pbs.slot(s));
end;
$$;

create function _pbs.refuse() returns trigger language plpgsql as $$
begin
  raise exception 'refused' using errcode = 'P0001';
end;
$$;

do $$
declare e uuid := _pbs.fx('trigger', '00053'); s uuid; a uuid; r jsonb;
begin
  s := _pbs.book(e);
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  create trigger zz_pbs_refuse before update on screening_v2.phone_appointments
    for each row execute function _pbs.refuse();
  r := _pbs.back(a, _pbs.at('10:05:03'));
  drop trigger zz_pbs_refuse on screening_v2.phone_appointments;
  perform _pbs.ok('P12 a trigger that raises', r ->> 'status' = 'abandoned' and r ->> 'restored' = 'true'
    and _pbs.slot(s) = 'fulfilled/2'
    and (select state = 'abandoned' and abandon_reason = 'infra_deferred' from screening_v2.phone_call_attempts where id = a)
    and (select state = 'scheduled' from screening_v2.phone_engagements where id = e), r::text || _pbs.slot(s));
end;
$$;

-- P13
do $$
declare e uuid := _pbs.fx('missed', '00060'); s uuid; a uuid;
begin
  s := _pbs.book(e);
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  perform _pbs.back(a, _pbs.at('10:05:03'));
  perform screening_v2.expire_phone_appointments(900, 200, _pbs.at('10:49:59'));
  perform _pbs.ok('P13 inside the grace', _pbs.slot(s) = 'scheduled/3', _pbs.slot(s));
  perform screening_v2.expire_phone_appointments(900, 200, _pbs.at('10:50:00'));
  perform _pbs.ok('P13 missed', _pbs.slot(s) = 'missed/4', _pbs.slot(s));
  perform _pbs.ok('P13 eligible the same day', (select state = 'eligible' and state_reason = 'appointment_missed'
      and next_eligible_at = _pbs.at('10:50:00') from screening_v2.phone_engagements where id = e));
  perform _pbs.ok('P13 dialled the same day', _pbs.listed(e, _pbs.at('10:50:01')));
end;
$$;

-- P14
do $$
declare e uuid := _pbs.fx('rebook', '00061'); s uuid; a uuid; r jsonb;
begin
  s := _pbs.book(e);
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  perform _pbs.back(a, _pbs.at('10:05:03'));
  r := screening_v2.schedule_phone_appointment(e, _pbs.at('15:00:00'), _pbs.at('15:30:00'), 'hr_manual', null, 1,
                                               _pbs.at('10:06:00'));
  perform _pbs.ok('P14 a stale version', r ->> 'status' = 'version_conflict', r::text);
  r := screening_v2.schedule_phone_appointment(e, _pbs.at('15:00:00'), _pbs.at('15:30:00'), 'hr_manual', null, 3,
                                               _pbs.at('10:06:00'));
  perform _pbs.ok('P14 moved', r ->> 'status' = 'ok' and _pbs.slot(s) = 'superseded/4' and _pbs.live(e) = 1,
                  r::text || _pbs.slot(s));
  perform _pbs.ok('P14 not at the old time', not _pbs.listed(e, _pbs.at('10:15:00')));
end;
$$;

-- P15
do $$
declare e uuid := _pbs.fx('wabook', '00070'); s uuid; a uuid; n bigint;
begin
  s := _pbs.book(e, 'candidate_whatsapp');
  update screening_v2.whatsapp_control
     set warm_on = true, warm_first_on_at = _pbs.at('09:00:00', -1), ever_on_at = _pbs.at('09:00:00', -1);
  select count(*) into n from screening_v2.whatsapp_messages;
  perform _pbs.ok('P15 listed at the slot', exists (
    select 1 from screening_v2.list_phone_wa_book_due(_pbs.at('10:05:01'), 5, 120, false) x where x.id = e));
  a := _pbs.admit(e, _pbs.at('10:05:01'));
  perform _pbs.back(a, _pbs.at('10:05:03'));
  perform _pbs.ok('P15 live again', _pbs.slot(s) = 'scheduled/3', _pbs.slot(s));
  perform _pbs.ok('P15 waits', not exists (
    select 1 from screening_v2.list_phone_wa_book_due(_pbs.at('10:10:02'), 5, 120, false) x where x.id = e));
  perform _pbs.ok('P15 listed again', exists (
    select 1 from screening_v2.list_phone_wa_book_due(_pbs.at('10:10:03'), 5, 120, false) x where x.id = e));
  perform screening_v2.whatsapp_heartbeat(_pbs.at('10:06:00'));
  perform screening_v2.whatsapp_plan(_pbs.at('10:06:00'), 200, 15, 200, false, null);
  perform _pbs.ok('P15 no message for it', not exists (
    select 1 from screening_v2.whatsapp_messages m where m.engagement_id = e));
end;
$$;

rollback;
