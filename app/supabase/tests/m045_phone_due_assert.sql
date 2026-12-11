-- 0186 (M045 S5a): phone_due_gate, list_phone_due and phone_due_any, proven on real Postgres.
--
-- Executed by scripts/test-m045-phone-due.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete schema (every migration applied; never stubs). Everything runs in
-- ONE transaction that is rolled back at the end; each admission call runs in a subtransaction
-- that is rolled back too, so every row is judged from the same state. Any failed assertion
-- raises and stops psql.
--
-- What it proves:
--   A. phone_due_gate reports the halt switch EXACTLY as phone_backlog does, for every
--      control-row state (clear, each of the five halt reasons, missing), and the one active test
--      gate as the runtime reader selects it (none, active, expired, consumed).
--   B. list_phone_due, refusal by refusal, against the admission function itself
--      (admit_phone_attempt, newest definition 0130):
--        * every row the read returns is ADMITTED, except rows whose refusal the due pass
--          classifies starving (ingestion_not_ready), which the read keeps on purpose;
--        * every row it drops is REFUSED by admission with a benign row refusal, one fixture row
--          per refusal kind (application_terminal, application_not_live, mapping_not_enabled x2,
--          consent_missing, consent_not_granted, consent_expired, consent_subset_missing,
--          phone_invalid, suppressed x2, not_yet_eligible, no_answer_budget_exhausted,
--          daily_attempt_exists, candidate_call_in_flight x2, candidate_daily_attempt_exists);
--        * or is held back by one of the runtime's own gates that admission does not hold (a
--          scheduled call whose appointment has not started or does not exist, a reconnect whose
--          bound session has ended, a reconnect still inside its backoff): admission would ADMIT
--          those, which is why they are the runtime's to drop;
--        * a lane refusal (no active consent template) drops nothing;
--        * each cause, cleared, puts the row straight back (no mark, no event), the manual
--          `next_eligible_at = now()` lever included;
--        * the order is the reader's (due reconnects first, then oldest updated_at), and the M017
--          phone_parsing hold is the reader's (reconnects through the reservation only);
--        * the sibling block: a person's later engagement is held back while an earlier one the
--          legacy pass would claim is dropped (and returns when it clears); an earlier one the
--          legacy pass never claims (a paused mapping) does not hold it back;
--   C. phone_due_any agrees with list_phone_due; phone_due_stuck_sessions counts due rows bound to
--      a dead session, and stops counting one when it is bound to a live session again;
--   D. grants: service_role only;
--   E. cost: on a few thousand due rows and a day's attempts, the per-row checks read
--      phone_call_attempts and phone_engagements through indexes only (no sequential scan in their
--      plans), and a read with limit 3 calls the per-row check a bounded number of times, not once
--      per due row.
--
-- The clock is pinned: p_now = 2031-04-15 12:00 IST, a date no other suite uses (asserted).
-- Made-up candidates only ("m045pd-*@example.test", +91 61... numbers). Nothing here reads or
-- writes a real candidate.

begin;

create schema _m045pd;
create table _m045pd.passed (label text primary key);
create table _m045pd.cfg (k text primary key, v text);
create table _m045pd.rows (slug text primary key, eng uuid not null, cand uuid not null,
                           link uuid not null, map uuid not null, seq serial);

create function _m045pd.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'm045 phone due FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _m045pd.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _m045pd.now() returns timestamptz language sql stable as $$
  select '2031-04-15T12:00:00+05:30'::timestamptz
$$;

create function _m045pd.eng(p_slug text) returns uuid language sql stable as $$
  select eng from _m045pd.rows where slug = p_slug
$$;

-- One fully prepared engagement: candidate, consent, mapping, link, ingestion, engagement.
create function _m045pd.mk(
  p_slug     text,
  p_state    text    default 'eligible',
  p_intake   text    default 'resume_parsing',
  p_ready    boolean default true,
  p_consent  text    default 'granted',   -- granted | none | withdrawn | expired | subset
  p_valid    boolean default true,
  p_mapping  text    default 'enabled',
  p_cand     uuid    default null,
  p_phone    text    default null
) returns uuid language plpgsql as $$
declare
  v_now  constant timestamptz := _m045pd.now();
  v_role uuid := (select v::uuid from _m045pd.cfg where k = 'role');
  v_req  screening_v2.consent_type[] := (select v::screening_v2.consent_type[] from _m045pd.cfg where k = 'required');
  v_n    integer := (select count(*) from _m045pd.rows) + 1;
  v_cand uuid := p_cand;
  v_map uuid; v_link uuid; v_eng uuid;
  v_s text;
begin
  if v_cand is null then
    insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
    values (v_role, 'm045pd ' || p_slug, 'm045pd-' || p_slug || '@example.test',
            coalesce(p_phone, '+9161' || lpad((40000000 + v_n)::text, 8, '0')), p_valid)
    returning id into v_cand;

    if p_consent = 'granted' then
      insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
      values (v_cand, 'granted', v_req, '2031-01-01.1', v_now - interval '30 days');
    elsif p_consent = 'withdrawn' then
      insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
      values (v_cand, 'granted', v_req, '2031-01-01.1', v_now - interval '30 days'),
             (v_cand, 'withdrawn', v_req, '2031-01-01.1', v_now - interval '1 day');
    elsif p_consent = 'expired' then
      insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at, expires_at)
      values (v_cand, 'granted', v_req, '2031-01-01.1', v_now - interval '30 days', v_now - interval '1 day');
    elsif p_consent = 'subset' then
      insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
      values (v_cand, 'granted', array_remove(v_req, v_req[1]), '2031-01-01.1', v_now - interval '30 days');
    end if;
  end if;

  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode)
  values ('m045pd-' || p_slug || '-job', v_role, '00000000-0000-4000-8000-0000000000ad',
          'm045pd-' || p_slug || '-ai', 'm045pd-' || p_slug || '-ta', p_mapping, 'manual')
  returning id into v_map;

  insert into screening_v2.ashby_application_links
    (external_application_id, external_job_id, job_mapping_id, external_resume_file_handle,
     candidate_id, intake_type)
  values ('m045pd-' || p_slug || '-app', 'm045pd-' || p_slug || '-job', v_map,
          case when p_intake = 'phone_parsing' then null else repeat('h', 64) end, v_cand, p_intake)
  returning id into v_link;

  if p_ready and p_intake = 'resume_parsing' then
    foreach v_s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
      perform screening_v2.advance_ashby_ingestion(v_link, v_s, null, null, null, null);
    end loop;
  end if;

  -- updated_at orders the queue: the earlier a row is made, the older it is.
  insert into screening_v2.phone_engagements
    (application_link_id, candidate_id, role_id, state, updated_at)
  values (v_link, v_cand, v_role, p_state, v_now - interval '10 days' + v_n * interval '1 minute')
  returning id into v_eng;

  insert into _m045pd.rows (slug, eng, cand, link, map) values (p_slug, v_eng, v_cand, v_link, v_map);
  return v_eng;
end;
$$;

-- The kind the due pass would offer this engagement with (due-loop.ts, dueAttemptKind).
create function _m045pd.kind(p_eng uuid) returns text language sql stable as $$
  select case state when 'reconnecting' then 'reconnect' when 'scheduled' then 'scheduled'
                    else case when no_answer_attempts > 0 then 'no_answer_retry' else 'initial' end end
    from screening_v2.phone_engagements where id = p_eng
$$;

-- Admission's answer for one engagement, from the current state, with everything it wrote rolled
-- back (a raised exception ends the subtransaction; PL/pgSQL variables survive it).
create function _m045pd.admit(p_eng uuid) returns text language plpgsql as $$
declare
  v jsonb;
  v_status text;
begin
  begin
    v := screening_v2.admit_phone_attempt(p_eng, _m045pd.kind(p_eng), 'm045pd', 60, _m045pd.now());
    v_status := v ->> 'status';
    raise exception using errcode = 'MP001', message = 'm045pd_rollback';
  exception when sqlstate 'MP001' then
    null;
  end;
  return v_status;
end;
$$;

create function _m045pd.in_read(p_eng uuid, p_backoff integer default 120, p_exclude boolean default false,
                                p_limit integer default 200)
returns boolean language sql stable as $$
  select exists (select 1 from screening_v2.list_phone_due(_m045pd.now(), p_limit, p_backoff, p_eng, p_exclude))
$$;

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- Setup: a clear switch, no active test gate, an exclusive IST day inside the window.
-- ─────────────────────────────────────────────────────────────────────────────────────────────
do $$
declare
  v_now constant timestamptz := _m045pd.now();
  v_role uuid;
  v_req  screening_v2.consent_type[];
begin
  perform _m045pd.ok('the pinned instant is inside the IST calling window',
    screening_v2.phone_ist_window_open(v_now));
  perform _m045pd.ok('the pinned IST day is used by no other suite',
    not exists (select 1 from screening_v2.phone_call_attempts
                 where ist_date = screening_v2.phone_ist_date(v_now)));

  insert into screening_v2.phone_control (control_key) values ('default') on conflict (control_key) do nothing;
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null
   where control_key = 'default';
  update screening_v2.phone_test_gates set consumed_at = now() where consumed_at is null;

  -- The suite's own phone-screening role (interview_kind null), never a seeded one: a seeded
  -- role can be an R1 interview role, which no Ashby mapping may use (0115's
  -- reject_ashby_r1_role_mapping). Rolled back with the rest.
  insert into screening_v2.roles (title) values ('m045pd phone screening role') returning id into v_role;
  perform _m045pd.ok('the suite role is a phone-screening role',
    (select interview_kind is null from screening_v2.roles where id = v_role));
  select required_consents into v_req from screening_v2.consent_templates
   where is_active order by updated_at desc, id desc limit 1;
  perform _m045pd.ok('an active consent template with required consents exists',
    v_req is not null and cardinality(v_req) >= 1, coalesce(v_req::text, 'none'));
  insert into _m045pd.cfg values ('role', v_role::text), ('required', v_req::text);
end $$;

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- A. phone_due_gate against phone_backlog, for every control-row and test-gate state.
-- ─────────────────────────────────────────────────────────────────────────────────────────────
do $$
declare
  v_now constant timestamptz := _m045pd.now();
  v_reason text;
  v_gate jsonb;
  v_back jsonb;
  v_eng uuid;
  v_cand uuid;
  v_gid uuid;
begin
  -- Clear, then each halt reason.
  v_gate := screening_v2.phone_due_gate(v_now);
  v_back := screening_v2.phone_backlog(v_now);
  perform _m045pd.ok('gate: clear switch reads as phone_backlog reads it',
    v_gate -> 'admission' = v_back -> 'admission' and v_gate ->> 'status' = 'ok'
    and (v_gate #>> '{admission,halted}')::boolean is false, v_gate::text);

  foreach v_reason in array array['operator_pause','provider_incident','cost_control','legal_hold','emergency_stop'] loop
    update screening_v2.phone_control
       set halted_at = v_now - interval '1 hour', halt_reason = v_reason,
           halt_actor_id = '00000000-0000-4000-8000-0000000000ad'
     where control_key = 'default';
    v_gate := screening_v2.phone_due_gate(v_now);
    v_back := screening_v2.phone_backlog(v_now);
    perform _m045pd.ok('gate: halted (' || v_reason || ') reads as phone_backlog reads it',
      v_gate -> 'admission' = v_back -> 'admission'
      and (v_gate #>> '{admission,halted}')::boolean and v_gate #>> '{admission,halt_reason}' = v_reason,
      v_gate::text);
  end loop;
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null
   where control_key = 'default';

  -- Missing control row: halted, halt_unreadable, in both. Rolled back by the block.
  begin
    delete from screening_v2.phone_control where control_key = 'default';
    v_gate := screening_v2.phone_due_gate(v_now);
    v_back := screening_v2.phone_backlog(v_now);
    perform _m045pd.ok('gate: a missing control row reads halted, halt_unreadable, as phone_backlog reads it',
      v_gate -> 'admission' = v_back -> 'admission'
      and v_gate -> 'admission' = '{"control_present": false, "halted": true, "halt_reason": "halt_unreadable"}'::jsonb,
      v_gate::text);
    raise exception using errcode = 'MP001', message = 'm045pd_rollback';
  exception when sqlstate 'MP001' then null;
  end;
  perform _m045pd.ok('gate: the control row is back after the rolled-back delete',
    exists (select 1 from screening_v2.phone_control where control_key = 'default'));

  -- Test gates: none, active, expired, consumed.
  perform _m045pd.ok('gate: no active test gate reads null',
    screening_v2.phone_due_gate(v_now) -> 'test_gate' = 'null'::jsonb);

  v_eng := _m045pd.mk('gate');
  select cand into v_cand from _m045pd.rows where slug = 'gate';
  insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, expires_at)
  values (v_cand, v_eng, '00000000-0000-4000-8000-0000000000ad', 'm045pd-gate-1', v_now + interval '10 minutes')
  returning id into v_gid;
  v_gate := screening_v2.phone_due_gate(v_now);
  perform _m045pd.ok('gate: the active test gate is returned with its four fields',
    v_gate #>> '{test_gate,id}' = v_gid::text
    and v_gate #>> '{test_gate,candidate_id}' = v_cand::text
    and v_gate #>> '{test_gate,engagement_id}' = v_eng::text
    and (v_gate #>> '{test_gate,expires_at}')::timestamptz = v_now + interval '10 minutes', v_gate::text);
  perform _m045pd.ok('gate: the halt part is unchanged by a test gate',
    v_gate -> 'admission' = screening_v2.phone_backlog(v_now) -> 'admission');
  perform _m045pd.ok('gate: a gate that expired at or before p_now reads null',
    screening_v2.phone_due_gate(v_now + interval '10 minutes') -> 'test_gate' = 'null'::jsonb);
  update screening_v2.phone_test_gates set consumed_at = now() where id = v_gid;
  perform _m045pd.ok('gate: a consumed gate reads null',
    screening_v2.phone_due_gate(v_now) -> 'test_gate' = 'null'::jsonb);
end $$;

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- B. The fixture: one row per refusal kind, dialable rows in between.
-- ─────────────────────────────────────────────────────────────────────────────────────────────
do $$
declare
  v_now constant timestamptz := _m045pd.now();
  v_ist constant date := screening_v2.phone_ist_date(_m045pd.now());
  v_e uuid;
  v_sess uuid;
  v_c uuid;
  v_phone text;
begin
  -- Dialable.
  perform _m045pd.mk('d1');
  v_e := _m045pd.mk('d2');
  update screening_v2.phone_engagements set no_answer_attempts = 1 where id = v_e;
  v_e := _m045pd.mk('d3', 'scheduled');
  insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source)
  values (v_e, v_now - interval '5 minutes', v_now + interval '25 minutes', v_ist, 'scheduled', 'hr_manual');
  v_e := _m045pd.mk('d4', 'reconnecting');
  insert into screening_v2.call_sessions
    (candidate_id, role_id, mode, provider, external_call_id, status, current_question_index, started_at, updated_at)
  select cand, (select v::uuid from _m045pd.cfg where k = 'role'), 'live', 'livekit', 'phone-m045pd-d4', 'created', 0,
         v_now - interval '1 hour', v_now - interval '1 hour'
    from _m045pd.rows where slug = 'd4'
  returning id into v_sess;
  update screening_v2.call_sessions set status = 'in_progress' where id = v_sess;
  update screening_v2.phone_engagements set session_id = v_sess where id = v_e;
  perform _m045pd.mk('d5', 'reconnecting');
  perform _m045pd.mk('pp', p_intake => 'phone_parsing', p_ready => false);
  v_e := _m045pd.mk('lever');
  update screening_v2.phone_engagements set next_eligible_at = v_now + interval '1 hour' where id = v_e;

  -- Benign row refusals.
  v_e := _m045pd.mk('term');
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn'
   where id = (select link from _m045pd.rows where slug = 'term');
  v_e := _m045pd.mk('nlive');
  update screening_v2.ashby_application_links set lifecycle = 'completed'
   where id = (select link from _m045pd.rows where slug = 'nlive');
  perform _m045pd.mk('paused', p_mapping => 'paused');
  perform _m045pd.mk('drift', p_mapping => 'drift');
  perform _m045pd.mk('cmiss', p_consent => 'none');
  perform _m045pd.mk('cwd', p_consent => 'withdrawn');
  perform _m045pd.mk('cexp', p_consent => 'expired');
  perform _m045pd.mk('csub', p_consent => 'subset');
  perform _m045pd.mk('pinv', p_valid => false);
  perform _m045pd.mk('supp_p');
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  select cand, screening_v2.sha256_hex('+916100000001'), 'operator', 'operator'
    from _m045pd.rows where slug = 'supp_p';
  perform _m045pd.mk('supp_l');
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  select null, screening_v2.sha256_hex(c.phone_e164), 'candidate_opt_out', 'candidate'
    from _m045pd.rows r join screening_v2.candidates c on c.id = r.cand where r.slug = 'supp_l';
  v_e := _m045pd.mk('nye', 'reconnecting');
  update screening_v2.phone_engagements set next_eligible_at = v_now + interval '1 hour' where id = v_e;
  v_e := _m045pd.mk('bud');
  update screening_v2.phone_engagements set no_answer_limit = 1, no_answer_attempts = 1 where id = v_e;
  v_e := _m045pd.mk('day');
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, ended_at, created_at)
  values (v_e, 1, 0, 'initial', 'ended', 'completed', v_ist, 1, 'eligible',
          v_now - interval '3 hours', v_now - interval '170 minutes', v_now - interval '3 hours'),
         (v_e, 2, 0, 'initial', 'ended', 'completed', v_ist, 2, 'eligible',
          v_now - interval '2 hours', v_now - interval '110 minutes', v_now - interval '2 hours');

  -- Guard A: a live call with this person (sibling engagement) and on this line (another row).
  v_e := _m045pd.mk('flysib', 'dialing');
  select cand into v_c from _m045pd.rows where slug = 'flysib';
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, ist_date, ist_day_seq, prior_engagement_state,
     admitted_at, lease_expires_at, lease_token, lease_owner, created_at)
  values (v_e, 1, 0, 'initial', 'ringing', v_ist, 1, 'eligible',
          v_now - interval '1 minute', v_now + interval '10 minutes', gen_random_uuid(), 'm045pd',
          v_now - interval '1 minute');
  perform _m045pd.mk('fly', p_cand => v_c);
  select phone_e164 into v_phone from screening_v2.candidates where id = v_c;
  perform _m045pd.mk('flyline', p_phone => v_phone);

  -- Guard B: this person was cold-called today on another engagement.
  v_e := _m045pd.mk('cdaysib', 'awaiting_retry');
  select cand into v_c from _m045pd.rows where slug = 'cdaysib';
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, ended_at, created_at)
  values (v_e, 1, 0, 'initial', 'ended', 'completed', v_ist, 1, 'eligible',
          v_now - interval '3 hours', v_now - interval '170 minutes', v_now - interval '3 hours');
  perform _m045pd.mk('cday', p_cand => v_c);

  -- Starving: kept in the read.
  perform _m045pd.mk('ing', p_ready => false);
  perform _m045pd.mk('ing_supp', p_ready => false);
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  select cand, screening_v2.sha256_hex('+916100000002'), 'operator', 'operator'
    from _m045pd.rows where slug = 'ing_supp';

  -- The runtime's own gates (admission would admit these).
  v_e := _m045pd.mk('aptl', 'scheduled');
  insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source)
  values (v_e, v_now + interval '1 hour', v_now + interval '90 minutes', v_ist, 'scheduled', 'hr_manual');
  perform _m045pd.mk('aptn', 'scheduled');
  v_e := _m045pd.mk('dead', 'reconnecting');
  insert into screening_v2.call_sessions
    (candidate_id, role_id, mode, provider, external_call_id, status, current_question_index, started_at, updated_at)
  select cand, (select v::uuid from _m045pd.cfg where k = 'role'), 'live', 'livekit', 'phone-m045pd-dead', 'created', 0,
         v_now - interval '1 hour', v_now - interval '1 hour'
    from _m045pd.rows where slug = 'dead'
  returning id into v_sess;
  update screening_v2.call_sessions set status = 'cancelled', terminal_reason = 'duplicate_session' where id = v_sess;
  update screening_v2.phone_engagements set session_id = v_sess where id = v_e;
  v_e := _m045pd.mk('fresh', 'reconnecting');
  update screening_v2.phone_engagements set updated_at = v_now - interval '30 seconds' where id = v_e;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- B. Each row: in the read iff admission admits it (or refuses it for a starving reason); the
--    runtime-gate rows are dropped although admission would admit them.
-- ─────────────────────────────────────────────────────────────────────────────────────────────
create table _m045pd.expect (slug text primary key, in_read boolean not null, admission text not null);
insert into _m045pd.expect values
  ('d1', true, 'ok'), ('d2', true, 'ok'), ('d3', true, 'ok'), ('d4', true, 'ok'), ('d5', true, 'ok'),
  ('pp', true, 'ok'),
  ('lever', false, 'not_yet_eligible'),
  ('term', false, 'application_terminal'), ('nlive', false, 'application_not_live'),
  ('paused', false, 'mapping_not_enabled'), ('drift', false, 'mapping_not_enabled'),
  ('cmiss', false, 'consent_missing'), ('cwd', false, 'consent_not_granted'),
  ('cexp', false, 'consent_expired'), ('csub', false, 'consent_subset_missing'),
  ('pinv', false, 'phone_invalid'), ('supp_p', false, 'suppressed'), ('supp_l', false, 'suppressed'),
  ('nye', false, 'not_yet_eligible'), ('bud', false, 'no_answer_budget_exhausted'),
  ('day', false, 'daily_attempt_exists'),
  ('fly', false, 'candidate_call_in_flight'), ('flyline', false, 'candidate_call_in_flight'),
  ('cday', false, 'candidate_daily_attempt_exists'),
  ('ing', true, 'ingestion_not_ready'), ('ing_supp', true, 'ingestion_not_ready'),
  ('aptl', false, 'ok'), ('aptn', false, 'ok'), ('dead', false, 'ok'), ('fresh', false, 'ok');

do $$
declare
  r record;
  v_in boolean;
  v_adm text;
  -- The due pass's benign row refusals (due-loop.ts PHONE_DUE_CODE_CLASS, 'benign', row-scoped).
  v_benign constant text[] := array[
    'application_terminal','application_not_live','mapping_not_enabled','consent_missing',
    'consent_not_granted','consent_expired','consent_subset_missing','phone_invalid','suppressed',
    'not_yet_eligible','no_answer_budget_exhausted','daily_attempt_exists',
    'candidate_call_in_flight','candidate_daily_attempt_exists'];
  v_runtime_gate constant text[] := array['aptl','aptn','dead','fresh'];
begin
  for r in select e.*, x.eng from _m045pd.expect e join _m045pd.rows x using (slug) order by x.seq loop
    v_in := _m045pd.in_read(r.eng);
    v_adm := _m045pd.admit(r.eng);
    perform _m045pd.ok('row ' || r.slug || ': admission answers ' || r.admission,
      v_adm = r.admission, coalesce(v_adm, 'null'));
    perform _m045pd.ok('row ' || r.slug || ': in the dialable read = ' || r.in_read,
      v_in = r.in_read, v_in::text);
    if r.slug = any (v_runtime_gate) then
      perform _m045pd.ok('row ' || r.slug || ': dropped by the runtime''s own gate although admission admits it',
        not v_in and v_adm = 'ok');
    elsif v_in then
      perform _m045pd.ok('row ' || r.slug || ': a returned row is admitted, or refused only for a starving reason',
        v_adm = 'ok' or v_adm = 'ingestion_not_ready', v_adm);
    else
      perform _m045pd.ok('row ' || r.slug || ': a dropped row is refused for a benign row reason',
        v_adm = any (v_benign), v_adm);
    end if;
  end loop;
  perform _m045pd.ok('every fixture row was judged',
    (select count(*) from _m045pd.expect) = 30);
end $$;

-- A lane refusal drops nothing: with no active consent template admission refuses every row with
-- granted consent `consent_template_inactive` (starving, lane-wide), and the read keeps them.
do $$
begin
  begin
    update screening_v2.consent_templates set is_active = false where is_active;
    perform _m045pd.ok('lane: no active template, a callable row stays in the read',
      _m045pd.in_read(_m045pd.eng('d1')));
    perform _m045pd.ok('lane: no active template, admission refuses it consent_template_inactive',
      _m045pd.admit(_m045pd.eng('d1')) = 'consent_template_inactive');
    perform _m045pd.ok('lane: a row whose later refusal (suppression) sits behind the template check stays',
      _m045pd.in_read(_m045pd.eng('supp_p')) and _m045pd.admit(_m045pd.eng('supp_p')) = 'consent_template_inactive');
    perform _m045pd.ok('lane: a row refused before the template check (consent missing) is still dropped',
      not _m045pd.in_read(_m045pd.eng('cmiss')) and _m045pd.admit(_m045pd.eng('cmiss')) = 'consent_missing');
    raise exception using errcode = 'MP001', message = 'm045pd_rollback';
  exception when sqlstate 'MP001' then null;
  end;
  perform _m045pd.ok('lane: the template is active again after the rollback',
    exists (select 1 from screening_v2.consent_templates where is_active));
end $$;

-- Each cause, cleared, puts the row straight back: no mark, no event.
do $$
declare
  v_now constant timestamptz := _m045pd.now();
begin
  delete from screening_v2.phone_suppressions where candidate_id = (select cand from _m045pd.rows where slug = 'supp_p');
  perform _m045pd.ok('clears: suppression lifted', _m045pd.in_read(_m045pd.eng('supp_p')) and _m045pd.admit(_m045pd.eng('supp_p')) = 'ok');

  update screening_v2.ashby_job_mappings set status = 'enabled' where id = (select map from _m045pd.rows where slug = 'paused');
  perform _m045pd.ok('clears: mapping enabled', _m045pd.in_read(_m045pd.eng('paused')) and _m045pd.admit(_m045pd.eng('paused')) = 'ok');

  insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
  select cand, 'granted', (select v::screening_v2.consent_type[] from _m045pd.cfg where k = 'required'),
         '2031-01-01.1', v_now - interval '1 hour'
    from _m045pd.rows where slug = 'cwd';
  perform _m045pd.ok('clears: consent granted again', _m045pd.in_read(_m045pd.eng('cwd')) and _m045pd.admit(_m045pd.eng('cwd')) = 'ok');

  update screening_v2.phone_appointments
     set starts_at = v_now - interval '1 minute', ends_at = v_now + interval '29 minutes'
   where engagement_id = _m045pd.eng('aptl');
  perform _m045pd.ok('clears: the appointment has started', _m045pd.in_read(_m045pd.eng('aptl')));

  update screening_v2.phone_call_attempts set lease_expires_at = v_now - interval '1 second'
   where engagement_id = _m045pd.eng('flysib');
  -- The live call's lease lapsed, so Guard A no longer holds; but that call was today's cold
  -- call to the same person and line, so Guard B now does, in the read and in admission alike.
  perform _m045pd.ok('clears: once the other call is no longer live, Guard B (dialled today) holds, in both',
    not _m045pd.in_read(_m045pd.eng('fly')) and _m045pd.admit(_m045pd.eng('fly')) = 'candidate_daily_attempt_exists'
    and not _m045pd.in_read(_m045pd.eng('flyline')) and _m045pd.admit(_m045pd.eng('flyline')) = 'candidate_daily_attempt_exists');

  perform _m045pd.ok('clears: a reconnect is due once its backoff has passed',
    _m045pd.in_read(_m045pd.eng('fresh'), 10) and not _m045pd.in_read(_m045pd.eng('fresh'), 120));

  -- The manual lever staff use for test calls.
  update screening_v2.phone_engagements set next_eligible_at = now() where id = _m045pd.eng('lever');
  perform _m045pd.ok('lever: next_eligible_at = now() puts the row in the read at once',
    _m045pd.in_read(_m045pd.eng('lever')) and _m045pd.admit(_m045pd.eng('lever')) = 'ok');
end $$;

-- The sibling block: kept to match the legacy pass (which claims the candidate when it examines
-- their first due engagement); removing it is the owner's decision.
do $$
declare
  v_c uuid;
begin
  -- A (older, application withdrawn) ahead of B (newer, dialable), one person: B is held back.
  perform _m045pd.mk('sibA');
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn'
   where id = (select link from _m045pd.rows where slug = 'sibA');
  select cand into v_c from _m045pd.rows where slug = 'sibA';
  perform _m045pd.mk('sibB', p_cand => v_c);
  -- C (older, dialable) ahead of D (newer, withdrawn), one person: C is read.
  perform _m045pd.mk('sibC');
  select cand into v_c from _m045pd.rows where slug = 'sibC';
  perform _m045pd.mk('sibD', p_cand => v_c);
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn'
   where id = (select link from _m045pd.rows where slug = 'sibD');
  -- E (older, paused mapping: the legacy pass predicts it and never claims) ahead of F.
  perform _m045pd.mk('sibE', p_mapping => 'paused');
  select cand into v_c from _m045pd.rows where slug = 'sibE';
  perform _m045pd.mk('sibF', p_cand => v_c);

  perform _m045pd.ok('sibling: A dropped (application terminal)',
    not _m045pd.in_read(_m045pd.eng('sibA')) and _m045pd.admit(_m045pd.eng('sibA')) = 'application_terminal');
  perform _m045pd.ok('sibling: B is held back behind A, although admission would admit it',
    not _m045pd.in_read(_m045pd.eng('sibB')) and _m045pd.admit(_m045pd.eng('sibB')) = 'ok');
  perform _m045pd.ok('sibling: C, ahead of its dropped sibling D, is read and admitted',
    _m045pd.in_read(_m045pd.eng('sibC')) and _m045pd.admit(_m045pd.eng('sibC')) = 'ok'
    and not _m045pd.in_read(_m045pd.eng('sibD')));
  perform _m045pd.ok('sibling: an earlier sibling the legacy pass never claims (paused mapping) holds nothing back',
    not _m045pd.in_read(_m045pd.eng('sibE')) and _m045pd.in_read(_m045pd.eng('sibF'))
    and _m045pd.admit(_m045pd.eng('sibF')) = 'ok');
  perform _m045pd.ok('sibling: phone_due_sibling_blocked says so directly',
    screening_v2.phone_due_sibling_blocked(_m045pd.eng('sibB'), _m045pd.now(), 120, false)
    and not screening_v2.phone_due_sibling_blocked(_m045pd.eng('sibC'), _m045pd.now(), 120, false)
    and not screening_v2.phone_due_sibling_blocked(_m045pd.eng('sibF'), _m045pd.now(), 120, false));

  -- The cause clears: B is back at once.
  update screening_v2.ashby_application_links set terminal_state = null
   where id = (select link from _m045pd.rows where slug = 'sibA');
  perform _m045pd.ok('sibling: when A becomes dialable, both are read',
    _m045pd.in_read(_m045pd.eng('sibA')) and _m045pd.in_read(_m045pd.eng('sibB')));
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn'
   where id = (select link from _m045pd.rows where slug = 'sibA');
end $$;

-- C. The stuck-session count: due rows bound to a session that can never resume.
do $$
declare
  v_n integer;
  v_want integer;
  v_sess uuid;
begin
  v_n := screening_v2.phone_due_stuck_sessions();
  select count(*) into v_want
    from screening_v2.phone_engagements e
   where e.terminal_at is null and e.state in ('eligible', 'reconnecting', 'scheduled')
     and e.session_id is not null
     and not exists (select 1 from screening_v2.call_sessions s
                      where s.id = e.session_id and s.mode = 'live'
                        and s.status in ('created', 'waiting', 'in_progress'));
  perform _m045pd.ok('stuck: the count is the due rows bound to a dead session', v_n = v_want and v_n >= 1,
    format('%s vs %s', v_n, v_want));
  -- Bind the fixture's dead-session row to a live session: one fewer.
  select session_id into v_sess from screening_v2.phone_engagements where id = _m045pd.eng('d4');
  begin
    update screening_v2.phone_engagements set session_id = v_sess where id = _m045pd.eng('dead');
    perform _m045pd.ok('stuck: a row bound to a live session again is no longer counted',
      screening_v2.phone_due_stuck_sessions() = v_n - 1);
    raise exception using errcode = 'MP001', message = 'm045pd_rollback';
  exception when sqlstate 'MP001' then null;
  end;
end $$;

-- Order and the M017 hold, as the reader has them.
do $$
declare
  v_now constant timestamptz := _m045pd.now();
  v_total integer;
  v_got uuid[];
  v_want uuid[];
  v_pprc uuid;
begin
  select count(*) into v_total from screening_v2.list_phone_due(v_now, 200, 120, null, false);
  perform _m045pd.ok('order: the whole due set fits one read (so the filtered order below is complete)',
    v_total < 200, v_total::text);

  select array_agg(l.id order by l.ord) into v_got
    from (select id, row_number() over () as ord
            from screening_v2.list_phone_due(v_now, 200, 120, null, false)) l
   where l.id in (select eng from _m045pd.rows);
  select array_agg(e.id order by (e.state = 'reconnecting') desc, e.updated_at, e.id) into v_want
    from screening_v2.phone_engagements e
   where e.id in (select eng from _m045pd.rows) and _m045pd.in_read(e.id);
  perform _m045pd.ok('order: due reconnects first, then the rest oldest first (the reader''s order)',
    v_got = v_want, format('got %s want %s', v_got, v_want));

  -- The hold: an ordinary phone_parsing row is held; a reconnect is not, through the reservation.
  v_pprc := _m045pd.mk('pprc', 'reconnecting', p_intake => 'phone_parsing', p_ready => false);
  perform _m045pd.ok('hold: an eligible phone_parsing row is held when asked',
    _m045pd.in_read(_m045pd.eng('pp')) and not _m045pd.in_read(_m045pd.eng('pp'), 120, true));
  perform _m045pd.ok('hold: a phone_parsing reconnect is never held (reservation of limit - 1)',
    _m045pd.in_read(v_pprc, 120, true, 2) and _m045pd.in_read(v_pprc, 120, true, 200));
  perform _m045pd.ok('hold: with limit 1 there is no reservation, as in the reader',
    not _m045pd.in_read(v_pprc, 120, true, 1) and _m045pd.in_read(v_pprc, 120, false, 1));

  -- The row bound: never more than p_limit, never more than 200.
  perform _m045pd.ok('bound: p_limit is honoured',
    (select count(*) from screening_v2.list_phone_due(v_now, 2, 120, null, false)) <= 2);

  -- C. phone_due_any: the same predicate.
  perform _m045pd.ok('any: agrees with the read',
    screening_v2.phone_due_any(v_now, 120, false)
      = exists (select 1 from screening_v2.list_phone_due(v_now, 2, 120, null, false)));
  perform _m045pd.ok('any: true while a fixture row can dial', screening_v2.phone_due_any(v_now, 120, false));
end $$;

-- D. Grants: service_role only (where the roles exist; the real Supabase stack has all three).
do $$
declare
  v_fn text;
  v_role text;
begin
  foreach v_fn in array array[
    'screening_v2.phone_due_gate(timestamptz)',
    'screening_v2.list_phone_due(timestamptz,integer,integer,uuid,boolean)',
    'screening_v2.phone_due_any(timestamptz,integer,boolean)',
    'screening_v2.phone_due_row_dialable(uuid,timestamptz)',
    'screening_v2.phone_due_sibling_blocked(uuid,timestamptz,integer,boolean)',
    'screening_v2.phone_due_stuck_sessions()'] loop
    foreach v_role in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = v_role) then
        perform _m045pd.ok('grant: ' || v_role || ' cannot execute ' || v_fn,
          not has_function_privilege(v_role, v_fn, 'execute'));
      end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      perform _m045pd.ok('grant: service_role can execute ' || v_fn,
        has_function_privilege('service_role', v_fn, 'execute'));
    end if;
    perform _m045pd.ok('shape: ' || v_fn || ' is STABLE and SECURITY DEFINER',
      (select p.provolatile = 's' and p.prosecdef from pg_proc p where p.oid = v_fn::regprocedure));
  end loop;
end $$;

-- E. Cost, on a few thousand due rows and a day's attempts (all rolled back at the end of the
--    block). The plans are of the functions' own SQL with the arguments written in, so the
--    planner sees the real values.
create function _m045pd.plan(p_sql text) returns text language plpgsql as $$
declare
  r record;
  v text := '';
begin
  for r in execute 'explain (costs off) ' || p_sql loop
    v := v || r."QUERY PLAN" || E'\n';
  end loop;
  return v;
end;
$$;

create function _m045pd.body(p_fn regprocedure, p_args jsonb) returns text language plpgsql as $$
declare
  v text := (select prosrc from pg_proc where oid = p_fn);
  k text;
begin
  for k in select jsonb_object_keys(p_args) loop
    v := regexp_replace(v, '\m' || k || '\M', p_args ->> k, 'g');
  end loop;
  return v;
end;
$$;

do $$
declare
  v_now constant timestamptz := _m045pd.now();
  v_ist constant date := screening_v2.phone_ist_date(_m045pd.now());
  v_role uuid := (select v::uuid from _m045pd.cfg where k = 'role');
  v_req screening_v2.consent_type[] := (select v::screening_v2.consent_type[] from _m045pd.cfg where k = 'required');
  v_map uuid;
  v_probe uuid;
  v_plan text;
  v_due integer;
  v_before bigint;
  v_after bigint;
  v_got integer;
  v_bulk integer;
  v_args jsonb;
begin
  begin
    insert into screening_v2.ashby_job_mappings
      (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode)
    values ('m045pd-bulk-job', v_role, '00000000-0000-4000-8000-0000000000ad', 'm045pd-bulk-ai', 'm045pd-bulk-ta',
            'enabled', 'manual')
    returning id into v_map;
    insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
    select v_role, 'm045pd bulk ' || g, 'm045pd-bulk-' || g || '@example.test',
           '+9162' || lpad(g::text, 8, '0'), true
      from generate_series(1, 3000) g;
    insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
    select id, 'granted', v_req, '2031-01-01.1', v_now - interval '30 days'
      from screening_v2.candidates where email like 'm045pd-bulk-%@example.test';
    -- phone_parsing applications: no resume, so no ingestion row is needed to be dialable.
    insert into screening_v2.ashby_application_links
      (external_application_id, external_job_id, job_mapping_id, external_resume_file_handle,
       candidate_id, intake_type)
    select 'm045pd-bulk-app-' || c.id, 'm045pd-bulk-job', v_map, null, c.id, 'phone_parsing'
      from screening_v2.candidates c where c.email like 'm045pd-bulk-%@example.test';
    -- 3,000 due rows, older than every other due row in the database (fixtures and other
    -- suites alike), so a short ordinary read takes them first.
    insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, updated_at)
    select l.id, l.candidate_id, v_role, 'eligible',
           '2020-01-01T00:00:00Z'::timestamptz + (row_number() over (order by l.id))::integer * interval '1 second'
      from screening_v2.ashby_application_links l where l.external_application_id like 'm045pd-bulk-app-%';
    -- A day's attempts: one ended call today on each of 600 of them (still dialable: one dial
    -- of two, and on their own engagement).
    insert into screening_v2.phone_call_attempts
      (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
       prior_engagement_state, admitted_at, ended_at, created_at)
    select e.id, 1, 0, 'initial', 'ended', 'completed', v_ist, 1, 'eligible',
           v_now - interval '2 hours', v_now - interval '110 minutes', v_now - interval '2 hours'
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
     where l.external_application_id like 'm045pd-bulk-app-%'
     order by e.updated_at
     limit 600;
    analyze screening_v2.candidates;
    analyze screening_v2.phone_engagements;
    analyze screening_v2.phone_call_attempts;
    analyze screening_v2.ashby_application_links;
    analyze screening_v2.consent_records;
    analyze screening_v2.phone_suppressions;

    select count(*) into v_due from screening_v2.phone_engagements
     where terminal_at is null and state in ('eligible', 'reconnecting', 'scheduled');
    perform _m045pd.ok('cost: the seeded due set is in the thousands', v_due >= 3000, v_due::text);
    select e.id into v_probe from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
     where l.external_application_id like 'm045pd-bulk-app-%' order by e.updated_at limit 1;

    -- The per-row check: no sequential scan of attempts or engagements anywhere in its plan.
    v_args := jsonb_build_object('p_engagement_id', quote_literal(v_probe) || '::uuid',
                                 'p_now', quote_literal(v_now) || '::timestamptz');
    v_plan := _m045pd.plan(_m045pd.body('screening_v2.phone_due_row_dialable(uuid,timestamptz)', v_args));
    raise notice 'm045 phone due: phone_due_row_dialable plan:%', E'\n' || v_plan;
    perform _m045pd.ok('cost: the per-row check reads attempts only through an index',
      position('Seq Scan on phone_call_attempts' in v_plan) = 0, v_plan);
    perform _m045pd.ok('cost: the per-row check reads engagements only through an index',
      position('Seq Scan on phone_engagements' in v_plan) = 0, v_plan);
    perform _m045pd.ok('cost: the per-row check reads candidates only through an index',
      position('Seq Scan on candidates' in v_plan) = 0, v_plan);

    -- The sibling block: the same.
    v_args := v_args || jsonb_build_object('p_reconnect_backoff_seconds', '120', 'p_exclude_phone_parsing', 'false');
    v_plan := _m045pd.plan(_m045pd.body('screening_v2.phone_due_sibling_blocked(uuid,timestamptz,integer,boolean)', v_args));
    raise notice 'm045 phone due: phone_due_sibling_blocked plan:%', E'\n' || v_plan;
    perform _m045pd.ok('cost: the sibling block reads engagements only through an index',
      position('Seq Scan on phone_engagements' in v_plan) = 0, v_plan);

    -- The read itself: no attempts scan at all, and the per-row functions sit under a Limit.
    v_args := jsonb_build_object('p_now', quote_literal(v_now) || '::timestamptz', 'p_limit', '3',
                                 'p_reconnect_backoff_seconds', '120', 'p_only_engagement_id', 'null::uuid',
                                 'p_exclude_phone_parsing', 'false');
    v_plan := _m045pd.plan(_m045pd.body('screening_v2.list_phone_due(timestamptz,integer,integer,uuid,boolean)', v_args));
    raise notice 'm045 phone due: list_phone_due plan:%', E'\n' || v_plan;
    perform _m045pd.ok('cost: the read never scans attempts itself',
      position('phone_call_attempts' in v_plan) = 0, v_plan);
    perform _m045pd.ok('cost: the read filters with the per-row functions under a Limit',
      position('phone_due_row_dialable' in v_plan) > 0 and position('Limit' in v_plan) > 0, v_plan);

    -- The count that matters: a read of 3 calls the per-row check a bounded number of times
    -- (the rows returned plus the blocked rows passed over), not once per due row.
    set local track_functions = 'all';
    select coalesce(sum(calls), 0) into v_before from pg_stat_xact_user_functions
     where schemaname = 'screening_v2' and funcname = 'phone_due_row_dialable';
    select count(*) into v_got from screening_v2.list_phone_due(v_now, 3, 120, null, false);
    select count(*) into v_bulk from screening_v2.list_phone_due(v_now, 3, 120, null, false) d
      join screening_v2.phone_engagements e on e.id = d.id
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
     where l.external_application_id like 'm045pd-bulk-app-%';
    select coalesce(sum(calls), 0) into v_after from pg_stat_xact_user_functions
     where schemaname = 'screening_v2' and funcname = 'phone_due_row_dialable';
    raise notice 'm045 phone due: % due rows; two reads of 3 called phone_due_row_dialable % times',
      v_due, v_after - v_before;
    perform _m045pd.ok('cost: a read of 3 returns 3 rows, the oldest (seeded) ones in the ordinary lane',
      v_got = 3 and v_bulk >= 1, format('%s rows, %s seeded', v_got, v_bulk));
    perform _m045pd.ok('cost: the per-row check ran a bounded number of times, far below the due rows',
      v_after - v_before > 0 and v_after - v_before <= 120, format('%s calls for %s due rows', v_after - v_before, v_due));

    raise exception using errcode = 'MP001', message = 'm045pd_rollback';
  exception when sqlstate 'MP001' then null;
  end;
end $$;

do $$
declare n integer;
begin
  select count(*) into n from _m045pd.passed;
  raise notice 'm045 phone due: % assertions passed', n;
end $$;

rollback;
