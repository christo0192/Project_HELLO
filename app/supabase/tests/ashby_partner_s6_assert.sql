-- M042 part B slice S6 (0210): the Ashby update sender's writes, run for real.
--
-- Executed by scripts/test-ashby-partner.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete migration chain (never stubs), right after the part A, S1 and S3
-- assert files. Everything runs in ONE transaction that is rolled back. Any failed assertion
-- raises and stops psql (ON_ERROR_STOP=1).
--
-- Sections:
--   S  setup: R1 switches, one sales_r1 role (ours), two sandbox partner connections, their types
--      and three /book invitations started through partner_start_r1_invitation.
--   P  posture: the three functions are SECURITY DEFINER with a pinned search_path and executable
--      by service_role only; the backstop index exists; no trigger on any partner table.
--   R  partner_update_record_sent: inputs; scoped by the connection (another connection's id finds
--      nothing and changes nothing); the view code, digest and time recorded and the failure mark
--      cleared; a result completes a live assessment (updated_at moves), a status does not; a closed
--      assessment stays closed.
--   F  partner_update_record_failed: first true, then false; scoped; true again after a success.
--   Q  partner_requeue_failed_updates: nothing before an hour; one ashby-partner-update job (the
--      shared dedup key, 8 attempts) after; none twice while one waits; a closed row older than 48
--      hours is left alone; bounded by p_limit; inputs.
--
-- The clock is pinned to November 2045. Fixture ids live in 7f168000-0000-4000-8000-<kind:4><n:8>:
-- 1 connections, 2 roles, 3 types, 9 users, 22 applications. Emails are @example.invalid. No real data.

begin;

create schema _s6;
create table _s6.passed (label text primary key);

create function _s6.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'ASHBY PARTNER S6 FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _s6.passed (label) values (p_label) on conflict do nothing;
  raise notice 'ASHBY PARTNER S6 PASS: %', p_label;
end;
$$;

create function _s6.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7f168000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

create function _s6.digest(p_tag text) returns text
language sql immutable as $$ select encode(sha256(convert_to('ashby-partner-s6-test:' || p_tag, 'UTF8')), 'hex') $$;

create function _s6.start(p_conn integer, p_n integer, p_now timestamptz) returns uuid language sql as $$
  select (screening_v2.partner_start_r1_invitation(
    _s6.id(1, p_conn), _s6.id(3, p_conn), _s6.id(22, p_n)::text, 'ashby-cand-s6-' || p_n, 'job-partner-s6',
    'Inside Sales Associate', _s6.digest('req:' || p_n), 'Test Candidate',
    's6-' || p_n || '@example.invalid', 's6-' || p_n || '@example.invalid',
    array[_s6.digest('email:' || p_n)], gen_random_uuid(), true, p_now) ->> 'assessment_id')::uuid
$$;

create function _s6.update_jobs(p_assessment uuid) returns integer language sql as $$
  select count(*)::integer from screening_v2.job_queue j
   where j.name = 'ashby-partner-update' and j.payload ->> 'assessment_id' = p_assessment::text
$$;

create table _s6.ids (name text primary key, id uuid not null);

-- ── S. Setup (inside this rolled-back transaction only) ──────────────────────────────────────
do $$
declare
  c timestamptz := '2045-11-01T06:00:00Z';
begin
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 15,
         monthly_cap_minutes = 100000, pause_line_minutes = 100000, dashboard_minutes = 0
   where singleton;
  update screening_v2.roles set interview_kind = null where interview_kind = 'sales_r1';
  insert into screening_v2.roles (id, title, interview_kind) values (_s6.id(2, 1), 'Partner S6 sales role', 'sales_r1');
  insert into screening_v2.partner_connections (id, label, status, is_home, products, daily_start_cap,
      max_live_assessments, service_user_id)
  values (_s6.id(1, 1), 'Partner S6 sandbox A', 'sandbox', false, array['r1'], 50, 50, _s6.id(9, 1)),
         (_s6.id(1, 2), 'Partner S6 sandbox B', 'sandbox', false, array['r1'], 50, 50, _s6.id(9, 1));
  insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name)
  values (_s6.id(3, 1), _s6.id(1, 1), 'r1', _s6.id(2, 1), 'AI Sales Mock Call Interview (20 min)'),
         (_s6.id(3, 2), _s6.id(1, 2), 'r1', _s6.id(2, 1), 'AI Sales Mock Call Interview (20 min)');
  insert into _s6.ids values ('a1', _s6.start(1, 1, c)), ('a2', _s6.start(1, 2, c)), ('b1', _s6.start(2, 3, c));
  perform _s6.assert('S three /book invitations started',
    (select count(*) = 3 from screening_v2.partner_assessments a join _s6.ids i on i.id = a.id
      where a.channel = 'book' and a.state = 'active'));
end;
$$;

-- ── P. Posture ───────────────────────────────────────────────────────────────────────────────
do $$
declare
  fn regprocedure;
begin
  foreach fn in array array[
    'screening_v2.partner_update_record_sent(uuid, uuid, text, text, boolean, timestamptz)'::regprocedure,
    'screening_v2.partner_update_record_failed(uuid, uuid, timestamptz)'::regprocedure,
    'screening_v2.partner_requeue_failed_updates(timestamptz, integer)'::regprocedure]
  loop
    perform _s6.assert('P ' || fn::text || ': SECURITY DEFINER with a pinned search_path',
      (select x.prosecdef and exists (select 1 from unnest(x.proconfig) cf where cf like 'search_path=pg_catalog,%screening_v2')
         from pg_proc x where x.oid = fn));
    perform _s6.assert('P ' || fn::text || ': executable by service_role only',
      has_function_privilege('service_role', fn, 'execute')
      and not has_function_privilege('anon', fn, 'execute')
      and not has_function_privilege('authenticated', fn, 'execute')
      and not exists (select 1 from pg_proc x, aclexplode(x.proacl) a where x.oid = fn and a.grantee = 0));
  end loop;
  perform _s6.assert('P the backstop index exists on partner_assessments',
    exists (select 1 from pg_indexes where schemaname = 'screening_v2' and tablename = 'partner_assessments'
             and indexname = 'idx_partner_assessments_update_failed'));
  perform _s6.assert('P R4: no trigger on any partner table',
    not exists (select 1 from pg_trigger t join pg_class r on r.oid = t.tgrelid
                 join pg_namespace n on n.oid = r.relnamespace
                 where n.nspname = 'screening_v2' and r.relname in ('partner_assessments', 'partner_mail_outbox')
                   and not t.tgisinternal));
end;
$$;

-- ── R. partner_update_record_sent ────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-11-02T06:00:00Z';
  a1 uuid := (select id from _s6.ids where name = 'a1');
  a2 uuid := (select id from _s6.ids where name = 'a2');
  b1 uuid := (select id from _s6.ids where name = 'b1');
  ca uuid := _s6.id(1, 1);
  cb uuid := _s6.id(1, 2);
  d text := _s6.digest('view:1');
  r jsonb;
  v screening_v2.partner_assessments%rowtype;
  before_updated timestamptz;
begin
  perform _s6.assert('R invalid_request on bad inputs',
    screening_v2.partner_update_record_sent(null, a1, 'booked', d, false, c) ->> 'status' = 'invalid_request'
    and screening_v2.partner_update_record_sent(ca, a1, 'Booked', d, false, c) ->> 'status' = 'invalid_request'
    and screening_v2.partner_update_record_sent(ca, a1, 'booked', 'xyz', false, c) ->> 'status' = 'invalid_request'
    and screening_v2.partner_update_record_sent(ca, a1, 'booked', d, null, c) ->> 'status' = 'invalid_request'
    and screening_v2.partner_update_record_sent(ca, a1, 'booked', d, false, 'infinity') ->> 'status' = 'invalid_request');

  perform _s6.assert('R another connection''s id finds nothing and changes nothing',
    screening_v2.partner_update_record_sent(cb, a1, 'result', d, true, c) ->> 'status' = 'not_found'
    and (select state = 'active' and ashby_view_code is null from screening_v2.partner_assessments where id = a1));

  update screening_v2.partner_assessments set ashby_failed_at = c - interval '2 hours' where id = a1;
  select updated_at into before_updated from screening_v2.partner_assessments where id = a1;
  r := screening_v2.partner_update_record_sent(ca, a1, 'booked', d, false, c);
  select * into v from screening_v2.partner_assessments where id = a1;
  perform _s6.assert('R a status: code, digest and time recorded, failure cleared, state and updated_at kept',
    r = jsonb_build_object('status', 'ok', 'state', 'active')
    and v.ashby_view_code = 'booked' and v.ashby_view_digest = d and v.ashby_sent_at = c
    and v.ashby_failed_at is null and v.state = 'active' and v.updated_at = before_updated, r::text);

  r := screening_v2.partner_update_record_sent(ca, a1, 'result', _s6.digest('view:2'), true, c + interval '1 minute');
  select * into v from screening_v2.partner_assessments where id = a1;
  perform _s6.assert('R a result completes a live assessment and moves updated_at',
    r ->> 'state' = 'completed' and v.state = 'completed' and v.updated_at = c + interval '1 minute'
    and v.ashby_view_code = 'result', r::text);

  update screening_v2.partner_assessments set state = 'cancelled', cancel_code = 'invite_expired' where id = a2;
  r := screening_v2.partner_update_record_sent(ca, a2, 'not_scored', d, true, c);
  perform _s6.assert('R a closed assessment stays closed',
    r ->> 'state' = 'cancelled'
    and (select state = 'cancelled' and cancel_code = 'invite_expired' from screening_v2.partner_assessments where id = a2));

  perform _s6.assert('R the other connection''s row is untouched',
    (select ashby_view_code is null and state = 'active' from screening_v2.partner_assessments where id = b1));
  perform _s6.assert('R not_found for an unknown assessment',
    screening_v2.partner_update_record_sent(ca, _s6.id(5, 1), 'booked', d, false, c) ->> 'status' = 'not_found');
end;
$$;

-- ── F. partner_update_record_failed ──────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-11-03T06:00:00Z';
  b1 uuid := (select id from _s6.ids where name = 'b1');
  ca uuid := _s6.id(1, 1);
  cb uuid := _s6.id(1, 2);
  r jsonb;
begin
  perform _s6.assert('F invalid_request and scoping',
    screening_v2.partner_update_record_failed(null, b1, c) ->> 'status' = 'invalid_request'
    and screening_v2.partner_update_record_failed(cb, b1, 'infinity') ->> 'status' = 'invalid_request'
    and screening_v2.partner_update_record_failed(ca, b1, c) ->> 'status' = 'not_found'
    and (select ashby_failed_at is null from screening_v2.partner_assessments where id = b1));
  -- One statement sees one snapshot: call first, read the row in the next statement.
  r := screening_v2.partner_update_record_failed(cb, b1, c);
  perform _s6.assert('F the first failure answers first = true and marks the time',
    r = jsonb_build_object('status', 'ok', 'first', true)
    and (select ashby_failed_at = c from screening_v2.partner_assessments where id = b1), r::text);
  r := screening_v2.partner_update_record_failed(cb, b1, c + interval '1 hour');
  perform _s6.assert('F the next failure answers first = false and moves the time',
    r = jsonb_build_object('status', 'ok', 'first', false)
    and (select ashby_failed_at = c + interval '1 hour' from screening_v2.partner_assessments where id = b1), r::text);
  perform screening_v2.partner_update_record_sent(cb, b1, 'booked', _s6.digest('view:b'), false, c + interval '2 hours');
  perform _s6.assert('F after a success the next failure is first again',
    screening_v2.partner_update_record_failed(cb, b1, c + interval '3 hours') ->> 'first' = 'true');
end;
$$;

-- ── Q. partner_requeue_failed_updates ────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-11-03T09:00:00Z';   -- b1 failed at 2045-11-03T09:00Z (F)
  a1 uuid := (select id from _s6.ids where name = 'a1');
  a2 uuid := (select id from _s6.ids where name = 'a2');
  b1 uuid := (select id from _s6.ids where name = 'b1');
  r jsonb;
  j screening_v2.job_queue%rowtype;
begin
  perform _s6.assert('Q invalid_request on bad inputs',
    screening_v2.partner_requeue_failed_updates(null, 10) ->> 'status' = 'invalid_request'
    and screening_v2.partner_requeue_failed_updates(c, 0) ->> 'status' = 'invalid_request'
    and screening_v2.partner_requeue_failed_updates(c, 1001) ->> 'status' = 'invalid_request');
  delete from screening_v2.job_queue where name = 'ashby-partner-update'
     and payload ->> 'assessment_id' in (select id::text from _s6.ids);

  r := screening_v2.partner_requeue_failed_updates(c + interval '59 minutes', 100);
  perform _s6.assert('Q nothing before an hour', _s6.update_jobs(b1) = 0, r::text);

  r := screening_v2.partner_requeue_failed_updates(c + interval '1 hour', 100);
  select * into j from screening_v2.job_queue where name = 'ashby-partner-update' and payload ->> 'assessment_id' = b1::text;
  perform _s6.assert('Q after an hour: one update job with the shared dedup key and 8 attempts',
    _s6.update_jobs(b1) = 1 and j.dedup_key = 'ashby-partner:update:' || b1::text and j.max_attempts = 8
    and j.payload = jsonb_build_object('kind', 'update', 'assessment_id', b1) and (r ->> 'queued')::int >= 1, r::text);

  r := screening_v2.partner_requeue_failed_updates(c + interval '2 hours', 100);
  perform _s6.assert('Q never a second job while one waits', _s6.update_jobs(b1) = 1, r::text);

  -- a2 is cancelled; failed long ago and last changed more than 48 hours before: left alone.
  update screening_v2.partner_assessments
     set ashby_failed_at = c - interval '10 days', updated_at = c - interval '10 days' where id = a2;
  -- a1 is completed but changed recently: still retried.
  update screening_v2.partner_assessments
     set ashby_failed_at = c - interval '3 hours', updated_at = c - interval '3 hours' where id = a1;
  r := screening_v2.partner_requeue_failed_updates(c + interval '2 hours', 100);
  perform _s6.assert('Q a closed row older than 48 hours is left alone; a recently completed one is retried',
    _s6.update_jobs(a2) = 0 and _s6.update_jobs(a1) = 1, r::text);

  delete from screening_v2.job_queue where name = 'ashby-partner-update'
     and payload ->> 'assessment_id' in (select id::text from _s6.ids);
  r := screening_v2.partner_requeue_failed_updates(c + interval '2 hours', 1);
  perform _s6.assert('Q bounded by p_limit (oldest failure first)',
    (r ->> 'scanned')::int = 1 and _s6.update_jobs(a1) = 1 and _s6.update_jobs(b1) = 0, r::text);
end;
$$;

do $$
begin
  perform _s6.assert('Z every section ran',
    (select count(*) >= 16 from _s6.passed)
    and exists (select 1 from _s6.passed where label like 'S %')
    and exists (select 1 from _s6.passed where label like 'P %')
    and exists (select 1 from _s6.passed where label like 'R %')
    and exists (select 1 from _s6.passed where label like 'F %')
    and exists (select 1 from _s6.passed where label like 'Q %'));
end;
$$;

rollback;
