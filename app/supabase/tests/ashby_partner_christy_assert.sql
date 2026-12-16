-- M042 Christy (0213): Christy's phone screening as an Ashby partner assessment, run for real.
--
-- Executed by scripts/test-ashby-partner.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete migration chain (never stubs), after the part A, S1, S3, S6 and S3b
-- assert files. Everything runs in ONE transaction that is rolled back. Any failed assertion
-- raises and stops psql (ON_ERROR_STOP=1).
--
-- Sections:
--   S  setup: R1 switches, a sales_r1 role and a screening role, lane agents, job mappings
--      (enabled, paused, browser-first, an AI Interview one, a lane job), our R1 notice, the home
--      connection (r1 and phone, Ashby mails) and a sandbox one, their types.
--   P  posture: the new columns, the five new functions and the three re-declared ones SECURITY
--      DEFINER with a pinned search_path and service_role only; no trigger on any partner table;
--      no foreign key on the new column.
--   C  the checks: a phone row may wait for its candidate, an R1 row may not; phone is the phone
--      channel and home origin only; a pending stop needs its time; a phone type has no role.
--   A  a start BEFORE the import: ok, not attached, no candidate, one update job, no phone row
--      written; late after 30 minutes; the import, then the reconcile attaches it (link,
--      candidate) and queues one job; a second pass queues nothing.
--   G  the guards in order: invalid, connection inactive, not home, wrong type, inactive type,
--      product off, job not set up (no link: unknown, paused, browser-first, AI Interview job; a
--      link on an AI Interview, paused, browser-first, archived or drifted job with no phone
--      cycle), a link with a phone cycle is allowed on any screening job, the data-subject hold,
--      the 2,000 safety cap per IST day; one active phone type per connection.
--   R  replay, 409, a stale replay is 409, restart after completion.
--   K  R1's caps are not used up by 25 phone rows, and the phone cap not by R1 rows.
--   F  facts: every engagement state and block, calls made, the booked call, the result (thin,
--      decision block, a data-subject hold filed after the start), terminal cycles carry no block,
--      the cycle choices (including a re-screen open at the start, then waiting, scored or
--      unanswered; one created after the start; one ended before it), an R1 result never shown,
--      both routing switches off and each lane verdict, nothing changes with time.
--   X  stop and cancel: every waiting state stopped (appointment cancelled, ledger row,
--      call_sessions untouched); a live call never cut and stopped once waiting; terminal;
--      a result is finished; cancel before import then import; dropped after 7 days; a re-screen
--      after the cancel NOT stopped (also while it is in a call), one before it stopped; a call in
--      progress answers pending without taking the phone lane's lock; a new start clears a
--      pending stop; idempotent answers; scoped; works with the product off.
--   E  expiry: 30 days with nothing -> phone_expired + one job; spared: a live call, a booked call,
--      a result, an ended cycle; completed and not scored 7 days after it ended -> phone_unscored
--      (not before; never with a result); a settled row is final (not scanned, nothing queued);
--      the second pass queues nothing.
--   V  the view carries the facts for a phone row only; requeue covers phone rows.
--
-- The clock is pinned to December 2045. Fixture ids live in 7f213000-0000-4000-8000-<kind:4><n:8>:
-- 1 connections, 2 roles, 3 types, 9 users, 10 candidates, 13 mappings, 22 applications,
-- 26 Ashby candidates. Emails are @example.invalid, numbers are fake. No real data.

begin;

create schema _pc;
create table _pc.passed (label text primary key);

create function _pc.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'ASHBY PARTNER CHRISTY FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _pc.passed (label) values (p_label) on conflict do nothing;
  raise notice 'ASHBY PARTNER CHRISTY PASS: %', p_label;
end;
$$;

create function _pc.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _pc.assert(p_label || ' (rejected with ' || p_sqlstate || ')', v_state = p_sqlstate, 'got ' || v_state);
    return;
  end;
  raise exception 'ASHBY PARTNER CHRISTY FAIL: % (statement was accepted)', p_label;
end;
$$;

create function _pc.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7f213000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

create function _pc.app(p_n integer) returns text
language sql immutable as $$ select _pc.id(22, p_n)::text $$;

create function _pc.digest(p_tag text) returns text
language sql immutable as $$ select encode(sha256(convert_to('ashby-partner-christy-test:' || p_tag, 'UTF8')), 'hex') $$;

create function _pc.c() returns timestamptz language sql immutable as $$ select '2045-12-05T06:00:00Z'::timestamptz $$;

-- One phone start with the arguments the API sends.
create function _pc.start(p_n integer, p_now timestamptz default '2045-12-05T06:00:00Z', p_tag text default '',
                          p_job text default 'christy-job', p_type integer default 1, p_conn integer default 1)
returns jsonb language sql as $$
  select screening_v2.partner_start_phone_assessment(
    _pc.id(1, p_conn), _pc.id(3, p_type), _pc.app(p_n), _pc.id(26, p_n)::text, p_job, 'Inside Sales Associate',
    _pc.digest('req:' || p_n || ':' || p_tag), p_now)
$$;

-- The newest partner row of an application.
create function _pc.aid(p_n integer) returns uuid language sql stable as $$
  select a.id from screening_v2.partner_assessments a
   where a.external_application_id = _pc.app(p_n) order by a.created_at desc, a.id desc limit 1
$$;

create function _pc.facts(p_n integer, p_now timestamptz default '2045-12-05T06:00:00Z') returns jsonb
language sql stable as $$ select screening_v2.partner_phone_facts(_pc.aid(p_n), p_now) $$;

create function _pc.cancel(p_n integer, p_now timestamptz default '2045-12-05T06:00:00Z') returns jsonb
language sql as $$ select screening_v2.partner_cancel_phone_assessment(_pc.id(1, 1), _pc.aid(p_n), p_now) $$;

create function _pc.reconcile(p_now timestamptz default '2045-12-05T06:00:00Z') returns jsonb
language sql as $$ select screening_v2.partner_reconcile_phone_assessments(p_now, 1000) $$;

-- Update jobs ever queued for an assessment (any status), and "the sender took them all".
create function _pc.jobs(p_assessment uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.job_queue j
   where j.name = 'ashby-partner-update' and j.payload ->> 'assessment_id' = p_assessment::text
$$;
create function _pc.drain() returns void language sql as $$
  update screening_v2.job_queue set status = 'completed', completed_at = '2045-12-05T06:00:00Z'
   where name = 'ashby-partner-update' and status in ('pending', 'active', 'delayed')
$$;

-- An imported home applicant: candidate (screening role, a fake number) + application link.
create function _pc.person(p_n integer, p_mapping integer default 1, p_lane text default null,
                           p_block text default null)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
  values (_pc.id(10, p_n), _pc.id(2, 2), 'Christy Test ' || p_n, 'christy-' || p_n || '@example.invalid',
          '+9199' || lpad(p_n::text, 8, '0'), true)
  on conflict (id) do nothing;
  insert into screening_v2.ashby_application_links
    (provider, external_application_id, external_candidate_id, external_job_id, candidate_id, job_mapping_id,
     call_lane, routing_block, routing_blocked_at)
  values ('ashby', _pc.app(p_n), _pc.id(26, p_n)::text, 'christy-job', _pc.id(10, p_n),
          case when p_mapping is null then null else _pc.id(13, p_mapping) end,
          p_lane, p_block, case when p_block is not null then '2045-12-01T06:00:00Z'::timestamptz end)
  returning id into v;
  return v;
end;
$$;

create function _pc.link(p_n integer) returns uuid language sql stable as $$
  select id from screening_v2.ashby_application_links where provider = 'ashby' and external_application_id = _pc.app(p_n)
$$;

-- A phone session of the candidate (never started), optionally scored.
create function _pc.session(p_n integer, p_rec text default null, p_score numeric default null,
                            p_grade text default null, p_at timestamptz default '2045-12-04T06:00:00Z')
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, status, started_at)
  values (_pc.id(10, p_n), _pc.id(2, 2), 'live', 'livekit', 'created', p_at)
  returning id into v;
  if p_rec is not null or p_score is not null then
    insert into screening_v2.assessments (session_id, candidate_id, recommendation, overall_score, source,
                                          scoring_status, evidence_grade, evidence_reason, provenance, created_at)
    values (v, _pc.id(10, p_n), p_rec, p_score, 'phone', 'complete', p_grade,
            case p_grade when 'decision' then 'complete_call' when 'insufficient' then 'partial_thin' end,
            '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"partner-christy-test","timestamp":"2045-12-01T00:00:00Z"}'::jsonb,
            p_at + interval '10 minutes');
  end if;
  return v;
end;
$$;

-- One cycle of the application's engagement.
create function _pc.eng(p_n integer, p_cycle integer, p_state text, p_reason text default null,
                        p_created timestamptz default '2045-12-04T06:00:00Z', p_session uuid default null,
                        p_ended timestamptz default null)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.phone_engagements
    (application_link_id, candidate_id, role_id, cycle_number, state, state_reason, session_id, terminal_at,
     created_at, updated_at)
  values (_pc.link(p_n), _pc.id(10, p_n), _pc.id(2, 2), p_cycle, p_state, p_reason, p_session,
          case when p_state in ('completed', 'abandoned_no_answer', 'opted_out', 'wrong_number', 'failed', 'cancelled')
               then coalesce(p_ended, p_created + interval '1 hour') end,
          p_created, p_created)
  returning id into v;
  return v;
end;
$$;

-- A live appointment (tomorrow 11:30 IST).
create function _pc.appointment(p_eng uuid) returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (p_eng, '2045-12-06T06:00:00Z', '2045-12-06T06:30:00Z', '2045-12-06', 'confirmed', 'hr_manual',
          _pc.id(9, 1), '2045-12-04T06:00:00Z', '2045-12-04T06:00:00Z')
  returning id into v;
  return v;
end;
$$;

-- A dial that reached the phone (no answer) on day p_day of December 2045.
create function _pc.dial(p_eng uuid, p_seq integer) returns void language sql as $$
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, ended_at, created_at)
  values (p_eng, p_seq, 0, 'initial', 'ended', 'no_answer', ('2045-11-' || lpad((10 + p_seq)::text, 2, '0'))::date, 1,
          'eligible', '2045-11-01T06:00:00Z'::timestamptz + make_interval(days => 9 + p_seq),
          '2045-11-01T06:01:00Z'::timestamptz + make_interval(days => 9 + p_seq),
          '2045-11-01T06:00:00Z'::timestamptz + make_interval(days => 9 + p_seq))
$$;

create function _pc.eng_state(p_eng uuid) returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-') from screening_v2.phone_engagements where id = p_eng
$$;

-- Everything a stop may write, for "nothing was written" checks.
create function _pc.phone_writes(p_eng uuid) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'eng', (select to_jsonb(e) - 'updated_at' from screening_v2.phone_engagements e where e.id = p_eng),
    'appointments', (select coalesce(jsonb_agg(ap.status order by ap.id), '[]') from screening_v2.phone_appointments ap where ap.engagement_id = p_eng),
    'events', (select count(*) from screening_v2.phone_call_events ev where ev.engagement_id = p_eng))
$$;

-- An R1 start on the home connection (Ashby mails, so no HMACs), as store.ts sends it.
create function _pc.r1_start(p_n integer, p_now timestamptz default '2045-12-05T06:00:00Z')
returns jsonb language sql as $$
  select screening_v2.partner_start_r1_invitation(
    _pc.id(1, 1), _pc.id(3, 2), _pc.app(p_n), _pc.id(26, p_n)::text, 'christy-job', 'Inside Sales Associate',
    _pc.digest('r1:' || p_n), 'Test Candidate', 'christy-' || p_n || '@example.invalid',
    'christy-' || p_n || '@example.invalid', array[]::text[], gen_random_uuid(), true, p_now)
$$;

-- ── S. Setup (inside this rolled-back transaction only) ──────────────────────────────────────
do $$
begin
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'worker_crash'
   where interview_round_id is not null and status in ('created', 'waiting', 'in_progress');
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 15,
         monthly_cap_minutes = 100000, pause_line_minutes = 100000, dashboard_minutes = 0
   where singleton;
  insert into auth.users (id, email) values (_pc.id(9, 1), 'partner-christy-owner@example.invalid')
  on conflict (id) do nothing;
  update screening_v2.roles set interview_kind = null where interview_kind = 'sales_r1';
  insert into screening_v2.roles (id, title, interview_kind) values (_pc.id(2, 1), 'Partner Christy sales role', 'sales_r1');
  insert into screening_v2.roles (id, title) values (_pc.id(2, 2), 'Partner Christy screening role');
  insert into screening_v2.roles (id, title, bot_type, is_active) values
    (_pc.id(2, 3), 'Partner Christy cold agent', 'cold', true),
    (_pc.id(2, 4), 'Partner Christy warm agent', 'warm', true);
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, status, ai_screening_stage_id, ta_screening_stage_id, screening_mode)
  values (_pc.id(13, 1), 'christy-job', _pc.id(2, 2), _pc.id(9, 1), 'enabled', 'christy-hc', 'christy-ta', 'phone_primary'),
         (_pc.id(13, 2), 'christy-job-paused', _pc.id(2, 2), _pc.id(9, 1), 'paused', 'christy-hc-2', 'christy-ta-2', 'phone_primary'),
         (_pc.id(13, 3), 'christy-job-browser', _pc.id(2, 2), _pc.id(9, 1), 'enabled', 'christy-hc-3', 'christy-ta-3', 'browser_primary'),
         (_pc.id(13, 5), 'christy-job-lane', _pc.id(2, 2), _pc.id(9, 1), 'enabled', 'christy-hc-5', 'christy-ta-5', 'phone_primary');
  insert into screening_v2.ashby_job_mappings (id, external_job_id, role_id, owner_id, status, mapping_kind)
  values (_pc.id(13, 4), 'christy-job-r1', null, _pc.id(9, 1), 'enabled', 'r1_interview');
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, status, ai_screening_stage_id, ta_screening_stage_id, screening_mode, archived_at)
  values (_pc.id(13, 6), 'christy-job-archived', _pc.id(2, 2), _pc.id(9, 1), 'paused', 'christy-hc-6', 'christy-ta-6', 'phone_primary',
          '2045-11-01T06:00:00Z'),
         (_pc.id(13, 7), 'christy-job-drift', _pc.id(2, 2), _pc.id(9, 1), 'drift', 'christy-hc-7', 'christy-ta-7', 'phone_primary', null);
  perform set_config('screening_v2.r1_consent_release_change', 'on', true);
  update screening_v2.interview_round_consent_templates set is_active = false where is_active;
  perform set_config('screening_v2.r1_consent_release_change', 'off', true);
  insert into screening_v2.interview_round_consent_templates
    (id, version, locale, title, body_md, required_consents, is_active)
  values (_pc.id(20, 1), 'zz-partner-christy-current', 'en-IN', 'Partner Christy notice', 'fixture',
          '["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]'::jsonb, true);
  -- Both routing switches off, routing never live: today's rules.
  update screening_v2.phone_routing_control
     set cold_on = false, warm_on = false, cold_on_at = null, warm_on_at = null,
         cold_first_on_at = null, warm_first_on_at = null
   where control_key = 'default';

  update screening_v2.partner_connections set is_home = false, invite_mail_by = 'hiku' where is_home;
  insert into screening_v2.partner_connections (id, label, status, is_home, products, daily_start_cap,
      max_live_assessments, service_user_id)
  values (_pc.id(1, 1), 'Partner Christy home', 'active', true, array['r1', 'phone'], 50, 50, _pc.id(9, 1)),
         (_pc.id(1, 2), 'Partner Christy sandbox', 'sandbox', false, array['r1', 'phone'], 50, 50, _pc.id(9, 1));
  update screening_v2.partner_connections set invite_mail_by = 'ashby' where id = _pc.id(1, 1);
  insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name, active)
  values (_pc.id(3, 1), _pc.id(1, 1), 'phone', null, 'AI phone screening (Christy)', true),
         (_pc.id(3, 2), _pc.id(1, 1), 'r1', _pc.id(2, 1), 'AI Sales Mock Call Interview (20 min)', true),
         (_pc.id(3, 3), _pc.id(1, 1), 'phone', null, 'AI phone screening (old)', false),
         (_pc.id(3, 4), _pc.id(1, 2), 'phone', null, 'AI phone screening (Christy)', true);
  perform _pc.assert('S fixtures in place: one home connection with r1 and phone, a phone type with no role',
    (select is_home and products = array['r1', 'phone'] from screening_v2.partner_connections where id = _pc.id(1, 1))
    and (select role_id is null from screening_v2.partner_assessment_types where id = _pc.id(3, 1))
    and (select count(*) = 1 from screening_v2.partner_connections where is_home));
end;
$$;

-- ── P. Posture ───────────────────────────────────────────────────────────────────────────────
do $$
declare
  fn regprocedure;
begin
  perform _pc.assert('P the new columns: application_link_id uuid, phone_stop_pending boolean NOT NULL default false, phone_stop_requested_at',
    exists (select 1 from information_schema.columns c where c.table_schema = 'screening_v2'
             and c.table_name = 'partner_assessments' and c.column_name = 'application_link_id' and c.data_type = 'uuid')
    and exists (select 1 from information_schema.columns c where c.table_schema = 'screening_v2'
             and c.table_name = 'partner_assessments' and c.column_name = 'phone_stop_pending'
             and c.data_type = 'boolean' and c.is_nullable = 'NO' and c.column_default = 'false')
    and exists (select 1 from information_schema.columns c where c.table_schema = 'screening_v2'
             and c.table_name = 'partner_assessments' and c.column_name = 'phone_stop_requested_at'));
  perform _pc.assert('P candidate_id (assessments) and role_id (types) may be empty',
    exists (select 1 from information_schema.columns c where c.table_schema = 'screening_v2'
             and c.table_name = 'partner_assessments' and c.column_name = 'candidate_id' and c.is_nullable = 'YES')
    and exists (select 1 from information_schema.columns c where c.table_schema = 'screening_v2'
             and c.table_name = 'partner_assessment_types' and c.column_name = 'role_id' and c.is_nullable = 'YES'));
  perform _pc.assert('P no foreign key on the new link column (R4)',
    not exists (select 1 from pg_constraint k
                 where k.conrelid = 'screening_v2.partner_assessments'::regclass and k.contype = 'f'
                   and k.conkey @> array[(select attnum from pg_attribute
                                           where attrelid = 'screening_v2.partner_assessments'::regclass
                                             and attname = 'application_link_id')]));
  perform _pc.assert('P no trigger on any partner table (R4)',
    not exists (select 1 from pg_trigger t join pg_class r on r.oid = t.tgrelid
                 join pg_namespace n on n.oid = r.relnamespace
                 where n.nspname = 'screening_v2' and r.relname in ('partner_assessments', 'partner_assessment_types',
                       'partner_connections') and not t.tgisinternal));
  foreach fn in array array[
    'screening_v2.partner_phone_facts(uuid, timestamptz)'::regprocedure,
    'screening_v2.partner_start_phone_assessment(uuid, uuid, text, text, text, text, text, timestamptz)'::regprocedure,
    'screening_v2.partner_stop_phone(uuid, uuid, timestamptz)'::regprocedure,
    'screening_v2.partner_cancel_phone_assessment(uuid, uuid, timestamptz)'::regprocedure,
    'screening_v2.partner_reconcile_phone_assessments(timestamptz, integer)'::regprocedure,
    'screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz)'::regprocedure,
    'screening_v2.partner_assessment_view(uuid, uuid)'::regprocedure,
    'screening_v2.partner_requeue_failed_updates(timestamptz, integer)'::regprocedure]
  loop
    perform _pc.assert('P ' || fn::text || ': SECURITY DEFINER with a pinned search_path',
      (select x.prosecdef and exists (select 1 from unnest(x.proconfig) cf where cf like 'search_path=pg_catalog,%screening_v2')
         from pg_proc x where x.oid = fn));
    perform _pc.assert('P ' || fn::text || ': executable by service_role only',
      has_function_privilege('service_role', fn, 'execute')
      and not has_function_privilege('anon', fn, 'execute')
      and not has_function_privilege('authenticated', fn, 'execute')
      and not exists (select 1 from pg_proc x, aclexplode(x.proacl) a where x.oid = fn and a.grantee = 0));
  end loop;
  perform _pc.assert('P one declaration of each new function (no overload)',
    (select count(*) = 5 from pg_proc x join pg_namespace n on n.oid = x.pronamespace
      where n.nspname = 'screening_v2' and x.proname in ('partner_phone_facts', 'partner_start_phone_assessment',
            'partner_stop_phone', 'partner_cancel_phone_assessment', 'partner_reconcile_phone_assessments')));
  perform _pc.assert('P the facts read is STABLE (it writes nothing)',
    (select provolatile = 's' from pg_proc where oid = 'screening_v2.partner_phone_facts(uuid, timestamptz)'::regprocedure));
end;
$$;

-- ── C. The checks ────────────────────────────────────────────────────────────────────────────
select _pc.raises('C an R1 row must have a candidate',
  format($q$insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
     external_candidate_id, external_job_id, request_digest, candidate_id, state, channel, origin, invite_email, invite_expires_at)
     values (%L, %L, 'r1', 'c-1', 'c-1', 'j', %L, null, 'active', 'book', 'home_link', 'x@example.invalid', now())$q$,
     _pc.id(1, 1), _pc.id(3, 2), _pc.digest('c1')), '23514');
select _pc.raises('C a phone row must be the phone channel',
  format($q$insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
     external_candidate_id, external_job_id, request_digest, state, channel, origin)
     values (%L, %L, 'phone', 'c-2', 'c-2', 'j', %L, 'active', 'browser', 'home_link')$q$,
     _pc.id(1, 1), _pc.id(3, 1), _pc.digest('c2')), '23514');
select _pc.raises('C the phone channel is the phone product only',
  format($q$insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
     external_candidate_id, external_job_id, request_digest, candidate_id, state, channel, origin, interview_round_id)
     values (%L, %L, 'r1', 'c-3', 'c-3', 'j', %L, null, 'starting', 'phone', 'home_link', null)$q$,
     _pc.id(1, 1), _pc.id(3, 2), _pc.digest('c3')), '23514');
select _pc.raises('C a phone row is home origin only',
  format($q$insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
     external_candidate_id, external_job_id, request_digest, state, channel, origin)
     values (%L, %L, 'phone', 'c-4', 'c-4', 'j', %L, 'active', 'phone', 'partner')$q$,
     _pc.id(1, 2), _pc.id(3, 4), _pc.digest('c4')), '23514');
select _pc.raises('C a pending stop needs the time it was asked for',
  format($q$insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
     external_candidate_id, external_job_id, request_digest, state, channel, origin, phone_stop_pending)
     values (%L, %L, 'phone', 'c-5', 'c-5', 'j', %L, 'cancelled', 'phone', 'home_link', true)$q$,
     _pc.id(1, 1), _pc.id(3, 1), _pc.digest('c5')), '23514');
select _pc.raises('C an R1 type must have a role',
  format($q$insert into screening_v2.partner_assessment_types (connection_id, product, role_id, name)
     values (%L, 'r1', null, 'No role R1')$q$, _pc.id(1, 1)), '23514');
select _pc.raises('C a phone row''s cancel code is closed (cancelled_in_ashby, phone_expired, phone_unscored)',
  format($q$insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
     external_candidate_id, external_job_id, request_digest, state, channel, origin, cancel_code)
     values (%L, %L, 'phone', 'c-7', 'c-7', 'j', %L, 'cancelled', 'phone', 'home_link', 'not_a_phone_code')$q$,
     _pc.id(1, 1), _pc.id(3, 1), _pc.digest('c7')), '23514');
do $$
declare
  code text;
begin
  foreach code in array array['cancelled_in_ashby', 'phone_expired', 'phone_unscored'] loop
    insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
        external_candidate_id, external_job_id, request_digest, state, channel, origin, cancel_code)
    values (_pc.id(1, 1), _pc.id(3, 1), 'phone', 'c-8-' || code, 'c-8', 'j', _pc.digest('c8' || code), 'cancelled', 'phone',
            'home_link', code);
  end loop;
  perform _pc.assert('C the three phone cancel codes are accepted',
    (select count(*) = 3 from screening_v2.partner_assessments where external_application_id like 'c-8-%'));
  delete from screening_v2.partner_assessments where external_application_id like 'c-8-%';
end;
$$;
select _pc.raises('C a second ACTIVE phone type on a connection is refused (uq_partner_assessment_types_active_phone)',
  format($q$insert into screening_v2.partner_assessment_types (connection_id, product, role_id, name, active)
     values (%L, 'phone', null, 'Second phone type', true)$q$, _pc.id(1, 1)), '23505');
-- 0213 reserved call_now with `not call_now`; 0214 lets a PHONE type set it (the Call now type). The
-- one-active index still allows only one active type per (connection, call_now).
do $$
begin
  insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name, active, call_now)
  values (_pc.id(3, 6), _pc.id(1, 1), 'phone', null, 'Call now (Christy)', true, true);
  perform _pc.assert('C since 0214 one active Call now type may stand beside the active phone type', true);
end;
$$;
select _pc.raises('C a second active Call now type on a connection is refused (still no way round the one active type)',
  format($q$insert into screening_v2.partner_assessment_types (connection_id, product, role_id, name, active, call_now)
     values (%L, 'phone', null, 'Second phone type', true, true)$q$, _pc.id(1, 1)), '23505');
select _pc.raises('C call_now is for a phone type only',
  format($q$insert into screening_v2.partner_assessment_types (connection_id, product, role_id, name, active, call_now)
     values (%L, 'r1', %L, 'R1 call now', false, true)$q$, _pc.id(1, 1), _pc.id(2, 1)), '23514');
do $$ begin delete from screening_v2.partner_assessment_types where id = _pc.id(3, 6); end; $$;
select _pc.raises('C an inactive phone type cannot be switched on beside the active one',
  format($q$update screening_v2.partner_assessment_types set active = true where id = %L$q$, _pc.id(3, 3)), '23505');
do $$
begin
  insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name, active)
  values (_pc.id(3, 5), _pc.id(1, 1), 'phone', null, 'Another old phone type', false);
  perform _pc.assert('C an inactive phone type beside the active one is allowed', true);
  delete from screening_v2.partner_assessment_types where id = _pc.id(3, 5);
end;
$$;
select _pc.raises('C the channel stays closed (no other value)',
  format($q$insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
     external_candidate_id, external_job_id, request_digest, state, channel, origin)
     values (%L, %L, 'phone', 'c-6', 'c-6', 'j', %L, 'active', 'sms', 'home_link')$q$,
     _pc.id(1, 1), _pc.id(3, 1), _pc.digest('c6')), '23514');

-- ── A. Start before the import, then the import ─────────────────────────────────────────────
do $$
declare
  c timestamptz := _pc.c();
  res jsonb;
  f jsonb;
  r jsonb;
  v_row screening_v2.partner_assessments%rowtype;
  before_eng integer := (select count(*) from screening_v2.phone_engagements);
  before_cand integer := (select count(*) from screening_v2.candidates);
  before_links integer := (select count(*) from screening_v2.ashby_application_links);
begin
  res := _pc.start(1);
  perform _pc.assert('A a start before the import answers ok, not attached',
    res ->> 'status' = 'ok' and res -> 'attached' = 'false'::jsonb and res ? 'assessment_id', res::text);
  select * into v_row from screening_v2.partner_assessments where id = (res ->> 'assessment_id')::uuid;
  perform _pc.assert('A the row: active, phone, home_link, no candidate, no link, no stop',
    v_row.state = 'active' and v_row.product = 'phone' and v_row.channel = 'phone' and v_row.origin = 'home_link'
    and v_row.candidate_id is null and v_row.application_link_id is null and not v_row.phone_stop_pending
    and v_row.invite_email is null and v_row.interview_round_id is null and v_row.reconcile_digest is not null,
    row_to_json(v_row)::text);
  perform _pc.assert('A one update job queued', _pc.jobs(v_row.id) = 1);
  perform _pc.assert('A no candidate, link or engagement is written by a start',
    (select count(*) from screening_v2.phone_engagements) = before_eng
    and (select count(*) from screening_v2.candidates) = before_cand
    and (select count(*) from screening_v2.ashby_application_links) = before_links);
  f := _pc.facts(1);
  perform _pc.assert('A facts before the import: not linked, not late, nothing else',
    f = jsonb_build_object('linked', false, 'late', false, 'candidate_id', null, 'block', null, 'engagement', null,
                           'calls_made', 0, 'calls_max', 3, 'call_at', null, 'result', null, 'decision_blocked', false), f::text);
  perform _pc.assert('A late after 30 minutes without the import',
    (_pc.facts(1, c + interval '31 minutes') ->> 'late')::boolean
    and not (_pc.facts(1, c + interval '29 minutes') ->> 'late')::boolean);

  perform _pc.drain();
  r := _pc.reconcile(c + interval '1 minute');
  perform _pc.assert('A a reconcile with nothing new queues nothing for it', _pc.jobs(v_row.id) = 1, r::text);

  -- the webhook imports the application, then the engagement appears
  perform _pc.person(1);
  r := _pc.reconcile(c + interval '2 minutes');
  select * into v_row from screening_v2.partner_assessments where id = v_row.id;
  perform _pc.assert('A the reconcile attaches the link and the candidate',
    v_row.application_link_id = _pc.link(1) and v_row.candidate_id = _pc.id(10, 1) and (r ->> 'linked')::int >= 1, r::text);
  perform _pc.assert('A and queues one update job (the facts changed)', _pc.jobs(v_row.id) = 2);
  f := _pc.facts(1, c + interval '2 minutes');
  perform _pc.assert('A facts after the import: linked, the candidate, no engagement yet',
    (f ->> 'linked')::boolean and f ->> 'candidate_id' = _pc.id(10, 1)::text and f -> 'engagement' = 'null'::jsonb
    and f -> 'block' = 'null'::jsonb, f::text);
  perform _pc.drain();
  r := _pc.reconcile(c + interval '3 minutes');
  perform _pc.assert('A a second pass queues nothing', _pc.jobs(v_row.id) = 2 and (r ->> 'queued')::int = 0, r::text);
  perform _pc.eng(1, 1, 'eligible', 'evaluating', c + interval '3 minutes');
  r := _pc.reconcile(c + interval '4 minutes');
  perform _pc.assert('A the engagement appearing queues one job', _pc.jobs(v_row.id) = 3, r::text);
  -- a candidate already set is never overwritten with null
  update screening_v2.ashby_application_links set candidate_id = null where id = _pc.link(1);
  perform _pc.drain();
  r := _pc.reconcile(c + interval '5 minutes');
  perform _pc.assert('A a link that lost its candidate never empties the stored one',
    (select candidate_id = _pc.id(10, 1) from screening_v2.partner_assessments where id = v_row.id), r::text);
  update screening_v2.ashby_application_links set candidate_id = _pc.id(10, 1) where id = _pc.link(1);
  perform _pc.assert('A the reconcile stamps every scanned row',
    (select reconciled_at = c + interval '5 minutes' from screening_v2.partner_assessments where id = v_row.id));
  -- a start AFTER the import is attached at once
  perform _pc.person(2);
  res := _pc.start(2);
  perform _pc.assert('A a start after the import is attached, with the link and the candidate',
    res ->> 'status' = 'ok' and res -> 'attached' = 'true'::jsonb
    and (select application_link_id = _pc.link(2) and candidate_id = _pc.id(10, 2)
           from screening_v2.partner_assessments where id = (res ->> 'assessment_id')::uuid), res::text);
end;
$$;

-- ── G. The guards ────────────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := _pc.c();
  res jsonb;
  before integer;
begin
  before := (select count(*) from screening_v2.partner_assessments);
  res := screening_v2.partner_start_phone_assessment(_pc.id(1, 1), _pc.id(3, 1), '', 'x', 'christy-job', null, _pc.digest('g'), c);
  perform _pc.assert('G an empty application id is invalid_request', res ->> 'status' = 'invalid_request', res::text);
  res := screening_v2.partner_start_phone_assessment(_pc.id(1, 1), _pc.id(3, 1), _pc.app(10), 'x', 'christy-job', null, 'not-hex', c);
  perform _pc.assert('G a bad digest is invalid_request', res ->> 'status' = 'invalid_request', res::text);
  res := screening_v2.partner_start_phone_assessment(_pc.id(1, 1), _pc.id(3, 1), _pc.app(10), 'x', 'christy-job', null, _pc.digest('g'), 'infinity');
  perform _pc.assert('G an infinite clock is invalid_request', res ->> 'status' = 'invalid_request', res::text);

  update screening_v2.partner_connections set status = 'suspended' where id = _pc.id(1, 1);
  perform _pc.assert('G a suspended connection is connection_inactive', _pc.start(10) ->> 'status' = 'connection_inactive');
  update screening_v2.partner_connections set status = 'active' where id = _pc.id(1, 1);
  perform _pc.assert('G a connection that is not home is type_unavailable',
    _pc.start(10, p_type => 4, p_conn => 2) ->> 'status' = 'type_unavailable');
  perform _pc.assert('G the R1 type is type_unavailable', _pc.start(10, p_type => 2) ->> 'status' = 'type_unavailable');
  perform _pc.assert('G an inactive phone type is type_unavailable', _pc.start(10, p_type => 3) ->> 'status' = 'type_unavailable');
  perform _pc.assert('G a type of another connection is type_unavailable', _pc.start(10, p_type => 4) ->> 'status' = 'type_unavailable');
  update screening_v2.partner_connections set products = array['r1'] where id = _pc.id(1, 1);
  perform _pc.assert('G phone switched off on the connection is type_unavailable', _pc.start(10) ->> 'status' = 'type_unavailable');
  update screening_v2.partner_connections set products = array['r1', 'phone'] where id = _pc.id(1, 1);

  perform _pc.assert('G no link, unknown job: phone_job_not_set_up', _pc.start(10, p_job => 'christy-job-unknown') ->> 'status' = 'phone_job_not_set_up');
  perform _pc.assert('G no link, paused job: phone_job_not_set_up', _pc.start(10, p_job => 'christy-job-paused') ->> 'status' = 'phone_job_not_set_up');
  perform _pc.assert('G no link, browser-first job: phone_job_not_set_up', _pc.start(10, p_job => 'christy-job-browser') ->> 'status' = 'phone_job_not_set_up');
  perform _pc.assert('G no link, AI Interview job: phone_job_not_set_up', _pc.start(10, p_job => 'christy-job-r1') ->> 'status' = 'phone_job_not_set_up');
  perform _pc.person(11, 4);
  perform _pc.assert('G a link on an AI Interview job: phone_job_not_set_up', _pc.start(11) ->> 'status' = 'phone_job_not_set_up');
  perform _pc.person(12, null);
  perform _pc.assert('G a link with no job mapping: phone_job_not_set_up', _pc.start(12) ->> 'status' = 'phone_job_not_set_up');
  perform _pc.assert('G and none of these wrote a row', (select count(*) from screening_v2.partner_assessments) = before);

  -- a link: the job must be phone-first, enabled and unarchived, or Christy already has a cycle
  perform _pc.person(13, 2);
  perform _pc.assert('G a link on a paused job, no phone cycle: phone_job_not_set_up',
    _pc.start(13, p_job => 'christy-job-paused') ->> 'status' = 'phone_job_not_set_up');
  perform _pc.person(17, 3);
  perform _pc.assert('G a link on a browser-first job, no phone cycle: phone_job_not_set_up',
    _pc.start(17, p_job => 'christy-job-browser') ->> 'status' = 'phone_job_not_set_up');
  perform _pc.person(18, 6);
  perform _pc.assert('G a link on an archived job, no phone cycle: phone_job_not_set_up',
    _pc.start(18, p_job => 'christy-job-archived') ->> 'status' = 'phone_job_not_set_up');
  perform _pc.person(19, 7);
  perform _pc.assert('G a link on a drifted job, no phone cycle: phone_job_not_set_up',
    _pc.start(19, p_job => 'christy-job-drift') ->> 'status' = 'phone_job_not_set_up');
  perform _pc.assert('G and none of those wrote a row', (select count(*) from screening_v2.partner_assessments) = before);
  perform _pc.eng(13, 1, 'completed', 'completed');
  perform _pc.eng(17, 1, 'eligible');
  perform _pc.eng(18, 1, 'abandoned_no_answer', 'dial_limit_reached');
  perform _pc.eng(19, 1, 'awaiting_retry');
  perform _pc.assert('G with a phone cycle on the link: a paused job is allowed (its result can still be shown)',
    _pc.start(13, p_job => 'christy-job-paused') ->> 'status' = 'ok');
  perform _pc.assert('G with a phone cycle: a browser-first job is allowed',
    _pc.start(17, p_job => 'christy-job-browser') ->> 'status' = 'ok');
  perform _pc.assert('G with a phone cycle: an archived job is allowed',
    _pc.start(18, p_job => 'christy-job-archived') ->> 'status' = 'ok');
  perform _pc.assert('G with a phone cycle: a drifted job is allowed',
    _pc.start(19, p_job => 'christy-job-drift') ->> 'status' = 'ok');
  perform _pc.person(11011, 1);
  perform _pc.assert('G a link on a phone-first, enabled job with no cycle yet is ok',
    _pc.start(11011) ->> 'status' = 'ok');

  perform _pc.person(14);
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values (_pc.id(10, 14), 'restrict', 'pending', _pc.id(9, 1));
  perform _pc.assert('G a data-subject request on the candidate: dsar_hold', _pc.start(14) ->> 'status' = 'dsar_hold');
  update screening_v2.data_subject_requests set request_status = 'rejected', rejection_reason = 'fixture' where candidate_id = _pc.id(10, 14);
  perform _pc.assert('G a rejected request holds nothing', _pc.start(14) ->> 'status' = 'ok');

  -- the safety cap: 2,000 phone starts per connection per IST day (yesterday's do not count)
  insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
      external_candidate_id, external_job_id, request_digest, state, channel, origin, created_at, updated_at)
  select _pc.id(1, 1), _pc.id(3, 1), 'phone', 'cap-' || g, 'cap-' || g, 'christy-job', _pc.digest('cap' || g),
         'cancelled', 'phone', 'home_link',
         case when g <= 50 then c - interval '1 day' else date_trunc('day', c at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata' end,
         c
    from generate_series(1, 50 + 2000 - (select count(*) from screening_v2.partner_assessments a
                                          where a.connection_id = _pc.id(1, 1) and a.product = 'phone'
                                            and a.created_at >= date_trunc('day', c at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata') - 1) g;
  perform _pc.person(15);
  res := _pc.start(15);
  perform _pc.assert('G the 2,000th phone start of the IST day is ok', res ->> 'status' = 'ok', res::text);
  perform _pc.person(16);
  perform _pc.assert('G the next is daily_cap_reached', _pc.start(16) ->> 'status' = 'daily_cap_reached');
  perform _pc.assert('G the next IST day starts afresh',
    _pc.start(16, c + interval '1 day') ->> 'status' = 'ok');
  delete from screening_v2.job_queue where payload ->> 'assessment_id' in (
    select id::text from screening_v2.partner_assessments where external_application_id like 'cap-%');
  delete from screening_v2.partner_assessments where external_application_id like 'cap-%';
  delete from screening_v2.partner_assessments where external_application_id = _pc.app(16);
end;
$$;

-- ── R. Replay, 409, restart after completion ─────────────────────────────────────────────────
do $$
declare
  c timestamptz := _pc.c();
  res jsonb;
  first_id uuid;
begin
  perform _pc.person(20);
  res := _pc.start(20);
  first_id := (res ->> 'assessment_id')::uuid;
  res := _pc.start(20, c + interval '5 minutes');
  perform _pc.assert('R the same request within 10 minutes replays the first id',
    res = jsonb_build_object('status', 'replay', 'assessment_id', first_id, 'attached', true), res::text);
  perform _pc.assert('R a replay writes nothing more',
    (select count(*) from screening_v2.partner_assessments where external_application_id = _pc.app(20)) = 1
    and _pc.jobs(first_id) = 1);
  perform _pc.assert('R another request for the same application and type is already_assessing (409)',
    _pc.start(20, c + interval '1 minute', 'other') ->> 'status' = 'already_assessing');
  perform _pc.assert('R the same request after 10 minutes is already_assessing',
    _pc.start(20, c + interval '11 minutes') ->> 'status' = 'already_assessing');
  -- the update sender reported an ended screening and completed the row: a new start is a fresh one
  perform screening_v2.partner_update_record_sent(_pc.id(1, 1), first_id, 'phone_not_reached', _pc.digest('body'), true, c + interval '1 hour');
  res := _pc.start(20, c + interval '2 hours', 'again');
  perform _pc.assert('R a restart after completion is a new assessment',
    res ->> 'status' = 'ok' and (res ->> 'assessment_id')::uuid <> first_id, res::text);
end;
$$;

-- ── K. R1's caps and the phone cap do not share rows ────────────────────────────────────────
do $$
declare
  c timestamptz := _pc.c();
  res jsonb;
  n integer;
begin
  -- 25 live phone rows on the home connection today
  for n in 300 .. 324 loop
    perform _pc.person(n);
    perform _pc.assert('K phone start ' || n, _pc.start(n) ->> 'status' = 'ok');
  end loop;
  update screening_v2.partner_connections set daily_start_cap = 3, max_live_assessments = 2 where id = _pc.id(1, 1);
  for n in 400 .. 403 loop
    perform _pc.person(n);
  end loop;
  res := _pc.r1_start(400);
  perform _pc.assert('K R1 start 1 is ok beside 25 live phone rows (daily cap 3, live cap 2)', res ->> 'status' = 'ok', res::text);
  res := _pc.r1_start(401);
  perform _pc.assert('K R1 start 2 is ok', res ->> 'status' = 'ok', res::text);
  res := _pc.r1_start(402);
  perform _pc.assert('K R1 start 3 is live_cap_reached (two live R1, phone rows not counted)',
    res ->> 'status' = 'live_cap_reached', res::text);
  update screening_v2.partner_connections set max_live_assessments = 50 where id = _pc.id(1, 1);
  res := _pc.r1_start(402);
  perform _pc.assert('K R1 start 3 is ok once the live cap allows it', res ->> 'status' = 'ok', res::text);
  res := _pc.r1_start(403);
  perform _pc.assert('K R1 start 4 is daily_cap_reached (three R1 today, phone rows not counted)',
    res ->> 'status' = 'daily_cap_reached', res::text);
  perform _pc.person(325);
  res := _pc.start(325);
  perform _pc.assert('K and a phone start still works (the R1 rows and R1 caps do not stop it)', res ->> 'status' = 'ok', res::text);
  update screening_v2.partner_connections set daily_start_cap = 50, max_live_assessments = 50 where id = _pc.id(1, 1);
end;
$$;

-- ── F. Facts ─────────────────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := _pc.c();
  f jsonb;
  e uuid;
  e2 uuid;
  s uuid;
  st text;
  n integer := 500;
  expect_block text;
begin
  -- every waiting / live state with no block: engagement shown, block null
  foreach st in array array['pending_prereqs', 'eligible', 'scheduled', 'dialing', 'in_call', 'reconnecting', 'awaiting_retry'] loop
    n := n + 1;
    perform _pc.person(n);
    perform _pc.start(n);
    e := _pc.eng(n, 1, st, case when st = 'pending_prereqs' then 'evaluating' end);
    f := _pc.facts(n);
    perform _pc.assert('F ' || st || ': the engagement, no block, no result',
      f -> 'engagement' = jsonb_build_object('id', e, 'cycle', 1, 'state', st,
                                             'reason', case when st = 'pending_prereqs' then 'evaluating' end)
      and f -> 'block' = 'null'::jsonb and f -> 'result' = 'null'::jsonb and (f ->> 'linked')::boolean
      and not (f ->> 'late')::boolean, f::text);
  end loop;
  -- calls made: two dials that reached the phone
  n := 510; perform _pc.person(n); perform _pc.start(n);
  e := _pc.eng(n, 1, 'awaiting_retry');
  perform _pc.dial(e, 1); perform _pc.dial(e, 2);
  f := _pc.facts(n);
  perform _pc.assert('F calls made 2 of 3', (f ->> 'calls_made')::int = 2 and (f ->> 'calls_max')::int = 3, f::text);
  -- a booked call
  n := 511; perform _pc.person(n); perform _pc.start(n);
  e := _pc.eng(n, 1, 'scheduled');
  perform _pc.appointment(e);
  f := _pc.facts(n);
  perform _pc.assert('F a booked call: call_at', (f ->> 'call_at')::timestamptz = '2045-12-06T06:00:00Z', f::text);

  -- terminal states: shown, never a block (even on a blocked link)
  foreach st in array array['completed', 'abandoned_no_answer', 'opted_out', 'wrong_number', 'failed', 'cancelled'] loop
    n := n + 1;
    perform _pc.person(n, 2, null, 'stage_conflict');
    e := _pc.eng(n, 1, st, st || '_reason');
    perform _pc.start(n, p_job => 'christy-job-paused');
    f := _pc.facts(n);
    perform _pc.assert('F ' || st || ': terminal, shown with its reason, no block',
      f -> 'engagement' ->> 'state' = st and f -> 'engagement' ->> 'reason' = st || '_reason'
      and f -> 'block' = 'null'::jsonb, f::text);
  end loop;

  -- each block, in order
  n := 530; perform _pc.person(n); perform _pc.start(n);
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn', routing_block = 'stage_conflict',
         routing_blocked_at = c where id = _pc.link(n);
  perform _pc.assert('F link_closed (first, before stage_conflict)', _pc.facts(n) ->> 'block' = 'link_closed', _pc.facts(n)::text);
  n := 531; perform _pc.person(n, 1); perform _pc.start(n);
  update screening_v2.ashby_application_links set lifecycle = 'cancelled' where id = _pc.link(n);
  perform _pc.assert('F link_closed for a cancelled application', _pc.facts(n) ->> 'block' = 'link_closed');
  n := 532; perform _pc.person(n, 2, null, 'stage_conflict');
  perform _pc.eng(n, 1, 'eligible'); perform _pc.start(n, p_job => 'christy-job-paused');
  perform _pc.assert('F stage_conflict (before job_paused)', _pc.facts(n) ->> 'block' = 'stage_conflict', _pc.facts(n)::text);
  n := 533; perform _pc.person(n, 2);
  perform _pc.eng(n, 1, 'pending_prereqs', 'phone_invalid'); perform _pc.start(n, p_job => 'christy-job-paused');
  perform _pc.assert('F job_paused (before no_phone)', _pc.facts(n) ->> 'block' = 'job_paused', _pc.facts(n)::text);
  n := 534; perform _pc.person(n); perform _pc.start(n);
  perform _pc.assert('F no engagement yet: block from the link only (none)', _pc.facts(n) -> 'block' = 'null'::jsonb);
  update screening_v2.ashby_job_mappings set status = 'paused' where id = _pc.id(13, 1);
  perform _pc.assert('F job_paused with no engagement yet', _pc.facts(n) ->> 'block' = 'job_paused');
  update screening_v2.ashby_job_mappings set status = 'enabled' where id = _pc.id(13, 1);
  n := 535; perform _pc.person(n); perform _pc.start(n);
  perform _pc.eng(n, 1, 'pending_prereqs', 'phone_invalid');
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  values (_pc.id(10, n), _pc.digest('line-535'), 'candidate_opt_out', 'candidate');
  perform _pc.assert('F no_phone (before do_not_call)', _pc.facts(n) ->> 'block' = 'no_phone');
  n := 536; perform _pc.person(n); perform _pc.start(n);
  perform _pc.eng(n, 1, 'pending_prereqs', 'duplicate_application');
  perform _pc.assert('F duplicate', _pc.facts(n) ->> 'block' = 'duplicate');
  n := 537; perform _pc.person(n); perform _pc.start(n);
  perform _pc.eng(n, 1, 'eligible');
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  values (_pc.id(10, n), _pc.digest('line-537'), 'candidate_opt_out', 'candidate');
  perform _pc.assert('F do_not_call (the person)', _pc.facts(n) ->> 'block' = 'do_not_call');
  n := 538; perform _pc.person(n); perform _pc.start(n);
  perform _pc.eng(n, 1, 'eligible');
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  values (null, screening_v2.sha256_hex('+9199' || lpad(n::text, 8, '0')), 'operator', 'operator');
  perform _pc.assert('F do_not_call (the line)', _pc.facts(n) ->> 'block' = 'do_not_call');
  perform _pc.assert('F do_not_call with no engagement yet (from the link''s candidate)',
    (select screening_v2.partner_phone_facts(_pc.aid(537), c) ->> 'block') = 'do_not_call');

  -- lanes. Both switches off, routing never live: a Hello Christy link is legacy, no block.
  n := 540; perform _pc.person(n, 5); perform _pc.start(n, p_job => 'christy-job-lane');
  e := _pc.eng(n, 1, 'eligible');
  perform _pc.assert('F both switches off: a Hello Christy row is called by today''s rules (no block)',
    _pc.facts(n) -> 'block' = 'null'::jsonb);
  n := 541; perform _pc.person(n, 5, 'cold'); perform _pc.start(n, p_job => 'christy-job-lane');
  e := _pc.eng(n, 1, 'eligible');
  perform _pc.assert('F a New Lead row with cold calling off: lane_off', _pc.facts(n) ->> 'block' = 'lane_off', _pc.facts(n)::text);
  n := 542; perform _pc.person(n, 5, 'cold'); perform _pc.start(n, p_job => 'christy-job-lane');
  e2 := _pc.eng(n, 1, 'reconnecting');
  perform _pc.assert('F a reconnect is exempt (no block)', _pc.facts(n) -> 'block' = 'null'::jsonb);
  update screening_v2.phone_routing_control set cold_on = true, cold_on_at = c, cold_first_on_at = c
   where control_key = 'default';
  perform _pc.assert('F cold on, the job has no cold agent: lane_no_agent', _pc.facts(541) ->> 'block' = 'lane_no_agent', _pc.facts(541)::text);
  update screening_v2.ashby_job_mappings set cold_role_id = _pc.id(2, 4) where id = _pc.id(13, 5);
  perform _pc.assert('F cold on, the cold agent is a warm bot: lane_agent_type', _pc.facts(541) ->> 'block' = 'lane_agent_type', _pc.facts(541)::text);
  update screening_v2.ashby_job_mappings set cold_role_id = _pc.id(2, 3) where id = _pc.id(13, 5);
  perform _pc.assert('F cold on with a cold agent: no block', _pc.facts(541) -> 'block' = 'null'::jsonb, _pc.facts(541)::text);
  update screening_v2.phone_routing_control set warm_first_on_at = c where control_key = 'default';
  perform _pc.assert('F warm governed but off: a Hello Christy row is lane_off', _pc.facts(540) ->> 'block' = 'lane_off', _pc.facts(540)::text);
  update screening_v2.phone_routing_control
     set cold_on = false, cold_on_at = null, cold_first_on_at = null, warm_first_on_at = null
   where control_key = 'default';
  update screening_v2.ashby_job_mappings set cold_role_id = null where id = _pc.id(13, 5);
  perform _pc.assert('F switches back off: no block again', _pc.facts(540) -> 'block' = 'null'::jsonb);

  -- results: verdict, score, thin, decision block
  n := 550; perform _pc.person(n); perform _pc.start(n);
  s := _pc.session(n, 'advance', 72, 'decision');
  e := _pc.eng(n, 1, 'completed', 'completed', c - interval '2 days', s);
  f := _pc.facts(n);
  perform _pc.assert('F a result: the newest assessment of the cycle''s session',
    f -> 'result' = jsonb_build_object('assessment_id', (select id from screening_v2.assessments where session_id = s),
                                       'recommendation', 'advance', 'overall_score', 72, 'thin', false)
    and not (f ->> 'decision_blocked')::boolean, f::text);
  n := 551; perform _pc.person(n); perform _pc.start(n);
  s := _pc.session(n, 'hold', 41, 'insufficient');
  perform _pc.eng(n, 1, 'completed', 'completed', c - interval '2 days', s);
  update screening_v2.candidates set decision_use_blocked_at = c where id = _pc.id(10, n);
  f := _pc.facts(n);
  perform _pc.assert('F a thin call keeps its lean; a decision block is shown',
    f -> 'result' ->> 'recommendation' = 'hold' and (f -> 'result' ->> 'thin')::boolean
    and (f ->> 'decision_blocked')::boolean, f::text);
  -- a data-subject hold filed AFTER the start withholds (the start's dsar_hold predicate)
  n := 554; perform _pc.person(n); perform _pc.start(n);
  s := _pc.session(n, 'advance', 72, 'decision');
  perform _pc.eng(n, 1, 'completed', 'completed', c - interval '2 days', s);
  perform _pc.assert('F no hold: decision_blocked false', not (_pc.facts(n) ->> 'decision_blocked')::boolean);
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values (_pc.id(10, n), 'delete', 'in_progress', _pc.id(9, 1));
  f := _pc.facts(n);
  perform _pc.assert('F a data-subject hold filed after the start: decision_blocked, the same ten keys',
    (f ->> 'decision_blocked')::boolean and (select count(*) = 10 from jsonb_object_keys(f)), f::text);
  update screening_v2.data_subject_requests set request_type = 'export' where candidate_id = _pc.id(10, n);
  perform _pc.assert('F an export request holds nothing (as the start)', not (_pc.facts(n) ->> 'decision_blocked')::boolean);
  update screening_v2.data_subject_requests set request_type = 'correct', request_status = 'fulfilled', fulfilled_at = c where candidate_id = _pc.id(10, n);
  perform _pc.assert('F a fulfilled correction holds (as the start)', (_pc.facts(n) ->> 'decision_blocked')::boolean);
  update screening_v2.data_subject_requests set request_status = 'rejected', rejection_reason = 'fixture', fulfilled_at = null where candidate_id = _pc.id(10, n);
  perform _pc.assert('F a rejected request holds nothing (as the start)', not (_pc.facts(n) ->> 'decision_blocked')::boolean);
  n := 552; perform _pc.person(n); perform _pc.start(n);
  s := _pc.session(n);
  perform _pc.eng(n, 1, 'completed', 'completed', c - interval '2 days', s);
  perform _pc.assert('F completed, not scored yet: no result', _pc.facts(n) -> 'result' = 'null'::jsonb);

  -- an R1 result is never shown: the candidate has a scored browser/R1 session the link points at
  n := 553; perform _pc.person(n); perform _pc.start(n);
  s := _pc.session(n, 'advance', 88, 'decision');
  update screening_v2.call_sessions set mode = 'browser' where id = s;
  update screening_v2.assessments set source = 'browser' where session_id = s;
  update screening_v2.ashby_application_links set session_id = s,
         assessment_id = (select id from screening_v2.assessments where session_id = s) where id = _pc.link(n);
  perform _pc.eng(n, 1, 'eligible');
  perform _pc.assert('F a result that is not the engagement''s own session is never shown',
    _pc.facts(n) -> 'result' = 'null'::jsonb, _pc.facts(n)::text);

  -- cycle choice
  -- 1. the latest cycle has a result
  n := 560; perform _pc.person(n); perform _pc.start(n);
  perform _pc.eng(n, 1, 'completed', 'completed', c - interval '5 days', _pc.session(n, 'reject', 20, 'decision', c - interval '5 days'));
  e := _pc.eng(n, 2, 'completed', 'completed', c - interval '2 days', _pc.session(n, 'advance', 70, 'decision', c - interval '2 days'));
  f := _pc.facts(n);
  perform _pc.assert('F cycle choice 1: the latest cycle with a result',
    f -> 'engagement' ->> 'id' = e::text and f -> 'result' ->> 'recommendation' = 'advance', f::text);
  -- 2. the latest cycle ended "not interested": it wins over an older result
  n := 561; perform _pc.person(n); perform _pc.start(n);
  perform _pc.eng(n, 1, 'completed', 'completed', c - interval '5 days', _pc.session(n, 'advance', 70, 'decision', c - interval '5 days'));
  e := _pc.eng(n, 2, 'cancelled', 'candidate_not_interested', c - interval '2 days');
  f := _pc.facts(n);
  perform _pc.assert('F cycle choice 2: a newer not interested wins',
    f -> 'engagement' ->> 'id' = e::text and f -> 'result' = 'null'::jsonb, f::text);
  -- 3. a re-screen open when the assessment started is the one reported, whatever older results
  --    exist: still waiting, then scored, then unanswered
  n := 562; perform _pc.person(n);
  e := _pc.eng(n, 1, 'completed', 'completed', c - interval '5 days', _pc.session(n, 'hold', 55, 'decision', c - interval '5 days'));
  e2 := _pc.eng(n, 2, 'eligible', null, c - interval '1 day');
  perform _pc.start(n);
  f := _pc.facts(n);
  perform _pc.assert('F cycle choice 3a: a re-screen open at the start and still waiting is reported (no older result)',
    f -> 'engagement' ->> 'id' = e2::text and f -> 'result' = 'null'::jsonb and f -> 'block' = 'null'::jsonb, f::text);
  n := 564; perform _pc.person(n);
  perform _pc.eng(n, 1, 'completed', 'completed', c - interval '5 days', _pc.session(n, 'hold', 55, 'decision', c - interval '5 days'));
  e2 := _pc.eng(n, 2, 'completed', 'completed', c - interval '1 day', _pc.session(n, 'advance', 70, 'decision', c + interval '1 hour'),
                c + interval '1 hour');
  perform _pc.start(n);
  f := _pc.facts(n);
  perform _pc.assert('F cycle choice 3b: a re-screen open at the start, then scored: its own result',
    f -> 'engagement' ->> 'id' = e2::text and f -> 'result' ->> 'recommendation' = 'advance', f::text);
  n := 565; perform _pc.person(n);
  perform _pc.eng(n, 1, 'completed', 'completed', c - interval '5 days', _pc.session(n, 'hold', 55, 'decision', c - interval '5 days'));
  e2 := _pc.eng(n, 2, 'abandoned_no_answer', 'dial_limit_reached', c - interval '1 day', null, c + interval '2 hours');
  perform _pc.start(n);
  f := _pc.facts(n);
  perform _pc.assert('F cycle choice 3c: a re-screen open at the start, then unanswered: it is reported, no older result',
    f -> 'engagement' ->> 'id' = e2::text and f -> 'result' = 'null'::jsonb, f::text);
  -- 3d. a re-screen created AFTER the start never hides the result (in progress, or ended unscored)
  n := 566; perform _pc.person(n); perform _pc.start(n);
  e := _pc.eng(n, 1, 'completed', 'completed', c - interval '5 days', _pc.session(n, 'hold', 55, 'decision', c - interval '5 days'));
  e2 := _pc.eng(n, 2, 'eligible', null, c + interval '1 hour');
  f := _pc.facts(n);
  perform _pc.assert('F cycle choice 3d: a re-screen created after the start shows the older result, no block',
    f -> 'engagement' ->> 'id' = e::text and f -> 'result' ->> 'recommendation' = 'hold' and f -> 'block' = 'null'::jsonb, f::text);
  n := 568; perform _pc.person(n); perform _pc.start(n);
  e := _pc.eng(n, 1, 'completed', 'completed', c - interval '5 days', _pc.session(n, 'hold', 55, 'decision', c - interval '5 days'));
  e2 := _pc.eng(n, 2, 'completed', 'completed', c + interval '1 hour', _pc.session(n), c + interval '2 hours');
  f := _pc.facts(n);
  perform _pc.assert('F cycle choice 3e: a re-screen created after the start and ended unscored shows the older result',
    f -> 'engagement' ->> 'id' = e::text and f -> 'result' ->> 'recommendation' = 'hold', f::text);
  -- 3f. a re-screen that ENDED before the start never hides the result
  n := 567; perform _pc.person(n);
  e := _pc.eng(n, 1, 'completed', 'completed', c - interval '5 days', _pc.session(n, 'hold', 55, 'decision', c - interval '5 days'));
  e2 := _pc.eng(n, 2, 'failed', 'screening_abandoned', c - interval '3 days', null, c - interval '2 days');
  perform _pc.start(n);
  f := _pc.facts(n);
  perform _pc.assert('F cycle choice 3f: a re-screen ended before the start shows the older result',
    f -> 'engagement' ->> 'id' = e::text and f -> 'result' ->> 'recommendation' = 'hold', f::text);
  -- 3g. the boundary: a re-screen that ended exactly at the start had ended
  n := 569; perform _pc.person(n);
  e := _pc.eng(n, 1, 'completed', 'completed', c - interval '5 days', _pc.session(n, 'hold', 55, 'decision', c - interval '5 days'));
  e2 := _pc.eng(n, 2, 'failed', 'screening_abandoned', c - interval '3 days', null, c);
  perform _pc.start(n);
  perform _pc.assert('F cycle choice 3g: a re-screen ended exactly at the start counts as ended',
    _pc.facts(n) -> 'engagement' ->> 'id' = e::text);
  -- 4. no result anywhere: the latest cycle
  n := 563; perform _pc.person(n); perform _pc.start(n);
  perform _pc.eng(n, 1, 'abandoned_no_answer', 'dial_limit_reached', c - interval '5 days');
  e := _pc.eng(n, 2, 'awaiting_retry', null, c - interval '1 day');
  f := _pc.facts(n);
  perform _pc.assert('F cycle choice 4: no result anywhere, the latest cycle',
    f -> 'engagement' ->> 'id' = e::text and f -> 'engagement' ->> 'cycle' = '2', f::text);

  -- nothing changes merely because time passes (linked rows)
  perform _pc.assert('F the facts of a linked row are the same five days later',
    (select bool_and(screening_v2.partner_phone_facts(a.id, c) = screening_v2.partner_phone_facts(a.id, c + interval '5 days'))
       from screening_v2.partner_assessments a where a.channel = 'phone' and a.application_link_id is not null));
  perform _pc.assert('F no facts for a non-phone or missing assessment',
    screening_v2.partner_phone_facts(gen_random_uuid(), c) is null
    and screening_v2.partner_phone_facts((select id from screening_v2.partner_assessments where product = 'r1' limit 1), c) is null);
  perform _pc.assert('F the facts carry no number, name or address',
    (select bool_and(screening_v2.partner_phone_facts(a.id, c)::text !~ '(@|\+91|Christy Test)')
       from screening_v2.partner_assessments a where a.channel = 'phone'));
end;
$$;

-- ── X. Stop and cancel ───────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := _pc.c();
  res jsonb;
  r jsonb;
  e uuid;
  e2 uuid;
  ap uuid;
  sess uuid;
  st text;
  n integer := 600;
  before jsonb;
  v_row screening_v2.partner_assessments%rowtype;
begin
  -- every waiting state is stopped at once
  foreach st in array array['pending_prereqs', 'eligible', 'scheduled', 'awaiting_retry'] loop
    n := n + 1;
    perform _pc.person(n); perform _pc.start(n);
    e := _pc.eng(n, 1, st, 'evaluating');
    ap := case when st in ('scheduled', 'awaiting_retry') then _pc.appointment(e) end;
    insert into screening_v2.call_sessions (candidate_id, role_id, mode, provider, status, started_at, phone_engagement_id)
    values (_pc.id(10, n), _pc.id(2, 2), 'live', 'livekit', 'created', c - interval '1 hour', e)
    returning id into sess;
    before := (select to_jsonb(s) from screening_v2.call_sessions s where s.id = sess);
    res := _pc.cancel(n);
    perform _pc.assert('X ' || st || ': cancel answers cancelled / stopped',
      res = '{"status": "cancelled", "stop": "stopped"}'::jsonb, res::text);
    perform _pc.assert('X ' || st || ': the engagement is cancelled / cancelled_in_ashby, terminal, version + 1',
      (select state = 'cancelled' and state_reason = 'cancelled_in_ashby' and terminal_at = c and version = 2
         from screening_v2.phone_engagements where id = e));
    perform _pc.assert('X ' || st || ': one ledger row',
      (select count(*) = 1 from screening_v2.phone_call_events ev
        where ev.engagement_id = e and ev.source = 'internal' and ev.provider_event_id = 'partner_stop:' || e::text
          and ev.event_type = 'engagement.partner_stopped' and ev.applied
          and ev.metadata = jsonb_build_object('prior_state', st, 'reason', 'cancelled_in_ashby', 'site', 'partner_stop')));
    if ap is not null then
      perform _pc.assert('X ' || st || ': the live appointment is cancelled (cancelled_in_ashby)',
        (select status = 'cancelled' and cancel_reason = 'cancelled_in_ashby' and version = 2
           from screening_v2.phone_appointments where id = ap));
    end if;
    perform _pc.assert('X ' || st || ': call_sessions are never touched',
      (select to_jsonb(s) from screening_v2.call_sessions s where s.id = sess) = before);
    select * into v_row from screening_v2.partner_assessments where id = _pc.aid(n);
    perform _pc.assert('X ' || st || ': the row is cancelled_in_ashby, the stop done',
      v_row.state = 'cancelled' and v_row.cancel_code = 'cancelled_in_ashby' and not v_row.phone_stop_pending
      and v_row.phone_stop_requested_at = c, row_to_json(v_row)::text);
  end loop;

  -- a live call is never cut; it is stopped once it is waiting again
  foreach st in array array['dialing', 'in_call', 'reconnecting'] loop
    n := n + 1;
    perform _pc.person(n); perform _pc.start(n);
    e := _pc.eng(n, 1, st);
    before := _pc.phone_writes(e);
    res := _pc.cancel(n);
    perform _pc.assert('X ' || st || ': cancel answers cancelled / pending', res = '{"status": "cancelled", "stop": "pending"}'::jsonb, res::text);
    perform _pc.assert('X ' || st || ': the call is not touched', _pc.phone_writes(e) = before);
    perform _pc.assert('X ' || st || ': the stop stays pending', (select phone_stop_pending from screening_v2.partner_assessments where id = _pc.aid(n)));
  end loop;
  -- 605 dialing -> awaiting_retry (no answer), 606 in_call -> scheduled (callback), 607 still reconnecting
  update screening_v2.phone_engagements set state = 'awaiting_retry', version = version + 1 where application_link_id = _pc.link(605);
  update screening_v2.phone_engagements set state = 'scheduled', version = version + 1 where application_link_id = _pc.link(606);
  ap := _pc.appointment((select id from screening_v2.phone_engagements where application_link_id = _pc.link(606)));
  perform _pc.drain();
  r := _pc.reconcile(c + interval '10 minutes');
  perform _pc.assert('X a settled row is final: working its stop queues no update job',
    not exists (select 1 from screening_v2.job_queue j
                 where j.payload ->> 'assessment_id' in (_pc.aid(605)::text, _pc.aid(606)::text) and j.status = 'pending'), r::text);
  perform _pc.assert('X live calls that are waiting again are stopped by the reconcile',
    _pc.eng_state((select id from screening_v2.phone_engagements where application_link_id = _pc.link(605))) = 'cancelled/cancelled_in_ashby'
    and _pc.eng_state((select id from screening_v2.phone_engagements where application_link_id = _pc.link(606))) = 'cancelled/cancelled_in_ashby'
    and (select status = 'cancelled' from screening_v2.phone_appointments where id = ap)
    and not (select phone_stop_pending from screening_v2.partner_assessments where id = _pc.aid(605))
    and (r ->> 'stopped')::int >= 2, r::text);
  perform _pc.assert('X a call still in progress stays pending through the reconcile',
    (select phone_stop_pending from screening_v2.partner_assessments where id = _pc.aid(607))
    and _pc.eng_state((select id from screening_v2.phone_engagements where application_link_id = _pc.link(607))) = 'reconnecting/-');

  -- terminal: nothing to stop; a result: finished, nothing touched
  n := 620; perform _pc.person(n); perform _pc.start(n);
  e := _pc.eng(n, 1, 'abandoned_no_answer', 'dial_limit_reached');
  before := _pc.phone_writes(e);
  res := _pc.cancel(n);
  perform _pc.assert('X an ended cycle: cancelled / nothing_to_stop, nothing written',
    res = '{"status": "cancelled", "stop": "nothing_to_stop"}'::jsonb and _pc.phone_writes(e) = before
    and not (select phone_stop_pending from screening_v2.partner_assessments where id = _pc.aid(n)), res::text);
  n := 621; perform _pc.person(n); perform _pc.start(n);
  e := _pc.eng(n, 1, 'completed', 'completed', c - interval '2 days', _pc.session(n, 'advance', 70, 'decision'));
  before := _pc.phone_writes(e);
  res := _pc.cancel(n);
  perform _pc.assert('X a result already in: finished, nothing touched',
    res = '{"status": "finished"}'::jsonb and _pc.phone_writes(e) = before
    and (select state = 'active' and not phone_stop_pending from screening_v2.partner_assessments where id = _pc.aid(n)), res::text);

  -- idempotent answers, scope
  perform _pc.assert('X a second cancel answers cancelled', _pc.cancel(601) = '{"status": "cancelled"}'::jsonb);
  perform _pc.assert('X a completed row answers finished',
    screening_v2.partner_cancel_phone_assessment(_pc.id(1, 1),
      (select id from screening_v2.partner_assessments where external_application_id = _pc.app(20) and state = 'completed'), c)
    = '{"status": "finished"}'::jsonb);
  perform _pc.assert('X an R1 row is not_found here',
    screening_v2.partner_cancel_phone_assessment(_pc.id(1, 1), _pc.aid(400), c) = '{"status": "not_found"}'::jsonb);
  perform _pc.assert('X another connection is not_found',
    screening_v2.partner_cancel_phone_assessment(_pc.id(1, 2), _pc.aid(607), c) = '{"status": "not_found"}'::jsonb);
  perform _pc.assert('X a missing id is invalid_request',
    screening_v2.partner_cancel_phone_assessment(_pc.id(1, 1), null, c) = '{"status": "invalid_request"}'::jsonb);
  perform _pc.assert('X the stop is scoped too',
    screening_v2.partner_stop_phone(_pc.id(1, 2), _pc.aid(607), c) = '{"status": "not_found"}'::jsonb);

  -- the product switched off after the start: the cancel still works
  n := 622; perform _pc.person(n); perform _pc.start(n);
  e := _pc.eng(n, 1, 'eligible');
  update screening_v2.partner_connections set products = array['r1'], status = 'suspended' where id = _pc.id(1, 1);
  res := _pc.cancel(n);
  perform _pc.assert('X phone switched off and the connection suspended: the cancel still stops',
    res = '{"status": "cancelled", "stop": "stopped"}'::jsonb, res::text);
  update screening_v2.partner_connections set products = array['r1', 'phone'], status = 'active' where id = _pc.id(1, 1);

  -- cancel before the import, then the import
  n := 630; perform _pc.start(n, c);
  res := _pc.cancel(n, c + interval '1 minute');
  perform _pc.assert('X cancel before the import: cancelled / pending', res = '{"status": "cancelled", "stop": "pending"}'::jsonb, res::text);
  perform _pc.person(n);
  e := _pc.eng(n, 1, 'eligible', 'evaluating', c + interval '10 minutes');
  r := _pc.reconcile(c + interval '15 minutes');
  perform _pc.assert('X the import comes: the reconcile attaches and stops cycle 1',
    _pc.eng_state(e) = 'cancelled/cancelled_in_ashby'
    and (select application_link_id = _pc.link(n) and not phone_stop_pending
           from screening_v2.partner_assessments where id = _pc.aid(n)), r::text);
  -- cancel before an import that never comes: dropped after 7 days, nothing written
  n := 631; perform _pc.start(n, c);
  res := _pc.cancel(n, c);
  r := _pc.reconcile(c + interval '6 days');
  perform _pc.assert('X no import for 6 days: still pending',
    (select phone_stop_pending from screening_v2.partner_assessments where id = _pc.aid(n)));
  r := _pc.reconcile(c + interval '7 days 1 minute');
  perform _pc.assert('X dropped after 7 days',
    not (select phone_stop_pending from screening_v2.partner_assessments where id = _pc.aid(n)), r::text);

  -- a re-screen created after the cancel is NOT stopped
  n := 640; perform _pc.person(n); perform _pc.start(n);
  e := _pc.eng(n, 1, 'in_call');
  res := _pc.cancel(n, c);
  update screening_v2.phone_engagements set state = 'completed', state_reason = 'completed',
         terminal_at = c + interval '1 hour', version = version + 1 where id = e;
  e2 := _pc.eng(n, 2, 'eligible', null, c + interval '2 hours');
  r := _pc.reconcile(c + interval '3 hours');
  perform _pc.assert('X a re-screen asked for after the cancel is NOT stopped, the stop dropped',
    _pc.eng_state(e2) = 'eligible/-' and _pc.eng_state(e) = 'completed/completed'
    and not (select phone_stop_pending from screening_v2.partner_assessments where id = _pc.aid(n)), r::text);
  -- a re-screen created before the cancel IS stopped
  n := 641; perform _pc.person(n); perform _pc.start(n);
  perform _pc.eng(n, 1, 'failed', 'screening_abandoned', c - interval '3 days');
  e2 := _pc.eng(n, 2, 'eligible', null, c - interval '1 day');
  res := _pc.cancel(n, c);
  perform _pc.assert('X a re-screen made before the cancel is stopped',
    res = '{"status": "cancelled", "stop": "stopped"}'::jsonb and _pc.eng_state(e2) = 'cancelled/cancelled_in_ashby', res::text);

  -- a new start clears a pending stop
  n := 650; perform _pc.person(n); perform _pc.start(n, c);
  e := _pc.eng(n, 1, 'dialing');
  res := _pc.cancel(n, c + interval '1 minute');
  res := _pc.start(n, c + interval '5 minutes', 'again');
  perform _pc.assert('X a new start after the cancel is ok', res ->> 'status' = 'ok', res::text);
  perform _pc.assert('X and clears the older pending stop',
    not exists (select 1 from screening_v2.partner_assessments where external_application_id = _pc.app(n) and phone_stop_pending));
  update screening_v2.phone_engagements set state = 'awaiting_retry', version = version + 1 where id = e;
  r := _pc.reconcile(c + interval '10 minutes');
  perform _pc.assert('X so the call that ends is not stopped', _pc.eng_state(e) = 'awaiting_retry/-', r::text);

  -- a re-screen created after the cancel and already IN A CALL: still not stopped, the stop dropped
  -- (the read without locks gives the locked path's answer, never `pending`)
  n := 642; perform _pc.person(n); perform _pc.start(n);
  e := _pc.eng(n, 1, 'in_call');
  res := _pc.cancel(n, c);
  update screening_v2.phone_engagements set state = 'completed', state_reason = 'completed',
         terminal_at = c + interval '1 hour', version = version + 1 where id = e;
  e2 := _pc.eng(n, 2, 'dialing', null, c + interval '2 hours');
  res := screening_v2.partner_stop_phone(_pc.id(1, 1), _pc.aid(n), c + interval '3 hours');
  perform _pc.assert('X a re-screen after the cancel, in a call: nothing_to_stop, the stop dropped, the call untouched',
    res = jsonb_build_object('status', 'nothing_to_stop', 'engagement_id', e2) and _pc.eng_state(e2) = 'dialing/-'
    and not (select phone_stop_pending from screening_v2.partner_assessments where id = _pc.aid(n)), res::text);

  -- a call in progress answers pending WITHOUT the phone lane's advisory lock; a waiting cycle takes it
  n := 643; perform _pc.person(n); perform _pc.start(n);
  e := _pc.eng(n, 1, 'in_call');
  res := _pc.cancel(n, c);
  perform _pc.assert('X a call in progress: pending, and the phone lane''s advisory lock was not taken',
    res = '{"status": "cancelled", "stop": "pending"}'::jsonb
    and not exists (select 1 from pg_locks l
                     where l.locktype = 'advisory' and l.pid = pg_backend_pid()
                       and l.classid = hashtext('ashby_phone_engagement')::oid
                       and l.objid = hashtext(_pc.link(643)::text)::oid), res::text);
  perform _pc.assert('X (control) a stopped waiting cycle did take that lock',
    exists (select 1 from pg_locks l
             where l.locktype = 'advisory' and l.pid = pg_backend_pid()
               and l.classid = hashtext('ashby_phone_engagement')::oid
               and l.objid = hashtext(_pc.link(601)::text)::oid));
end;
$$;

-- ── E. Expiry ────────────────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := _pc.c();
  late timestamptz := _pc.c() + interval '31 days';
  r jsonb;
  ap uuid;
  v_row screening_v2.partner_assessments%rowtype;
begin
  perform _pc.start(700, c);                                  -- never imported
  perform _pc.person(701); perform _pc.start(701, c);
  perform _pc.eng(701, 1, 'eligible');                         -- waiting, never reached
  perform _pc.person(702); perform _pc.start(702, c);
  perform _pc.eng(702, 1, 'dialing');                          -- a call in progress
  perform _pc.person(703); perform _pc.start(703, c);
  ap := _pc.appointment(_pc.eng(703, 1, 'scheduled'));         -- a booked call
  perform _pc.person(704); perform _pc.start(704, c);
  perform _pc.eng(704, 1, 'completed', 'completed', c - interval '2 days', _pc.session(704, 'advance', 70, 'decision'));
  perform _pc.person(705); perform _pc.start(705, c);
  perform _pc.eng(705, 1, 'abandoned_no_answer', 'dial_limit_reached');   -- an ended cycle
  -- completed and never scored, ended at c: phone_unscored once 7 days have passed, not before
  perform _pc.person(706); perform _pc.start(706, c);
  perform _pc.eng(706, 1, 'completed', 'completed', c - interval '1 hour', _pc.session(706));
  -- completed WITH a result, ended at c: never expires this way
  perform _pc.person(707); perform _pc.start(707, c);
  perform _pc.eng(707, 1, 'completed', 'completed', c - interval '1 hour', _pc.session(707, 'hold', 55, 'decision'));
  -- a re-screen open at the start, then completed unscored: it is the chosen cycle, so it expires too
  perform _pc.person(708);
  perform _pc.eng(708, 1, 'completed', 'completed', c - interval '5 days', _pc.session(708, 'advance', 70, 'decision', c - interval '5 days'));
  perform _pc.eng(708, 2, 'completed', 'completed', c - interval '1 day', _pc.session(708), c + interval '30 seconds');
  perform _pc.start(708, c);
  perform _pc.drain();
  r := _pc.reconcile(c + interval '6 days 23 hours');
  perform _pc.assert('E completed and unscored for under 7 days: still active',
    (select bool_and(state = 'active') from screening_v2.partner_assessments where id in (_pc.aid(706), _pc.aid(707), _pc.aid(708))), r::text);
  r := _pc.reconcile(c + interval '7 days 1 minute');
  select * into v_row from screening_v2.partner_assessments where id = _pc.aid(706);
  perform _pc.assert('E completed and unscored 7 days after it ended: cancelled / phone_unscored, one job',
    v_row.state = 'cancelled' and v_row.cancel_code = 'phone_unscored' and v_row.updated_at = c + interval '7 days 1 minute'
    and (select count(*) = 1 from screening_v2.job_queue j where j.payload ->> 'assessment_id' = v_row.id::text
           and j.status = 'pending'), r::text);
  perform _pc.assert('E a re-screen open at the start and unscored 7 days: phone_unscored',
    (select cancel_code = 'phone_unscored' from screening_v2.partner_assessments where id = _pc.aid(708)));
  perform _pc.assert('E completed with a result: never expires this way',
    (select state = 'active' from screening_v2.partner_assessments where id = _pc.aid(707)));
  perform _pc.assert('E 7 days is not 30: no other row of this section expired',
    (select bool_and(state = 'active') from screening_v2.partner_assessments
      where id in (_pc.aid(700), _pc.aid(701), _pc.aid(702), _pc.aid(703), _pc.aid(704), _pc.aid(705))));
  perform _pc.drain();
  r := _pc.reconcile(late);
  select * into v_row from screening_v2.partner_assessments where id = _pc.aid(700);
  perform _pc.assert('E 30 days and never imported: cancelled / phone_expired, one job',
    v_row.state = 'cancelled' and v_row.cancel_code = 'phone_expired' and v_row.updated_at = late
    and (select count(*) = 1 from screening_v2.job_queue j where j.payload ->> 'assessment_id' = v_row.id::text
           and j.status = 'pending'), r::text);
  perform _pc.assert('E 30 days waiting and never reached: phone_expired',
    (select cancel_code = 'phone_expired' from screening_v2.partner_assessments where id = _pc.aid(701)));
  perform _pc.assert('E spared: a call in progress, a booked call, a result, an ended cycle',
    (select bool_and(state = 'active') from screening_v2.partner_assessments
      where id in (_pc.aid(702), _pc.aid(703), _pc.aid(704), _pc.aid(705), _pc.aid(707))));
  perform _pc.assert('E the expiry wrote no phone row',
    _pc.eng_state((select id from screening_v2.phone_engagements where application_link_id = _pc.link(701))) = 'eligible/-');
  perform _pc.drain();
  r := _pc.reconcile(late);
  perform _pc.assert('E a second pass queues nothing and expires nothing',
    (r ->> 'queued')::int = 0 and (r ->> 'expired')::int = 0, r::text);
  r := _pc.reconcile(late + interval '1 minute');
  perform _pc.assert('E nor does a third a minute later',
    (r ->> 'queued')::int = 0 and (r ->> 'expired')::int = 0, r::text);
  -- a settled row is final: the import and a new cycle for an expired row queue nothing and the
  -- reconcile no longer reads it
  perform _pc.person(700);
  perform _pc.eng(700, 1, 'eligible', null, late);
  perform _pc.drain();
  r := _pc.reconcile(late + interval '2 minutes');
  select * into v_row from screening_v2.partner_assessments where id = _pc.aid(700);
  perform _pc.assert('E a settled row is not scanned again and nothing is queued for it',
    v_row.reconciled_at < late + interval '2 minutes' and v_row.application_link_id is null
    and not exists (select 1 from screening_v2.job_queue j where j.payload ->> 'assessment_id' = v_row.id::text
                     and j.status = 'pending'), r::text);
  perform _pc.assert('E nor a row the update sender completed',
    (select reconciled_at is distinct from late + interval '2 minutes' from screening_v2.partner_assessments
      where external_application_id = _pc.app(20) and state = 'completed'));
  perform _pc.assert('E bad inputs are invalid_request',
    screening_v2.partner_reconcile_phone_assessments(late, 0) = '{"status": "invalid_request"}'::jsonb
    and screening_v2.partner_reconcile_phone_assessments(null, 10) = '{"status": "invalid_request"}'::jsonb);
end;
$$;

-- ── V. The view and the requeue ──────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := _pc.c();
  res jsonb;
  a uuid := _pc.aid(550);
  r jsonb;
begin
  res := screening_v2.partner_assessment_view(_pc.id(1, 1), a);
  perform _pc.assert('V a phone row''s view carries its facts',
    res ->> 'status' = 'ok' and res -> 'assessment' ->> 'product' = 'phone' and res -> 'assessment' ->> 'channel' = 'phone'
    and res -> 'phone' = screening_v2.partner_phone_facts(a, now())
    and res -> 'booking' = 'null'::jsonb and res -> 'round' = 'null'::jsonb and res -> 'verdict' = 'null'::jsonb, res::text);
  res := screening_v2.partner_assessment_view(_pc.id(1, 1), _pc.aid(400));
  perform _pc.assert('V an R1 row''s view has phone null', res ->> 'status' = 'ok' and res -> 'phone' = 'null'::jsonb, res::text);
  perform _pc.assert('V the view is scoped to the connection',
    screening_v2.partner_assessment_view(_pc.id(1, 2), a) = '{"status": "not_found"}'::jsonb);
  perform _pc.assert('V no view carries an address or a number',
    screening_v2.partner_assessment_view(_pc.id(1, 1), a)::text !~ '(@|\+91)');

  perform _pc.drain();
  update screening_v2.partner_assessments set ashby_failed_at = c - interval '2 hours', updated_at = c where id = a;
  r := screening_v2.partner_requeue_failed_updates(c, 1000);
  perform _pc.assert('V the failed-send backstop requeues a phone row',
    (select count(*) = 1 from screening_v2.job_queue j where j.payload ->> 'assessment_id' = a::text and j.status = 'pending'), r::text);
end;
$$;

do $$
declare
  n integer;
begin
  perform _pc.assert('Z every section ran',
    (select count(distinct left(label, 2)) = 11 from _pc.passed
      where left(label, 2) in ('S ', 'P ', 'C ', 'A ', 'G ', 'R ', 'K ', 'F ', 'X ', 'E ', 'V ')));
  select count(*) into n from _pc.passed;
  raise notice 'ASHBY PARTNER CHRISTY: % assertions passed', n;
end;
$$;

rollback;
