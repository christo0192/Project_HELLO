-- M042 part B slice S3 (0167): the browser start retired, and partner_mail_release, run for real.
--
-- Executed by scripts/test-ashby-partner.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete migration chain (never stubs), right after part A's and slice S1's
-- assert files. Everything runs in ONE transaction that is rolled back. Any failed assertion
-- raises and stops psql (ON_ERROR_STOP=1).
--
-- Sections:
--   S  setup: R1 switches, one sales_r1 role (ours), one sandbox partner connection and its type.
--   P  posture: partner_mail_release is SECURITY DEFINER with a pinned search_path and executable
--      by service_role only; the browser start partner_start_r1_assessment is executable by no API
--      role any more (R6) and keeps its body; AS service_role the browser start is refused
--      (42501) while the /book start and the release work.
--   L  release transitions and bounds: pending, sent and failed rows are not_sending and unchanged;
--      sending -> pending with the attempt given back; never below zero; no job is written; a
--      released row cannot be settled until it is claimed again; ten claim/release cycles never
--      reach retry_exhausted; a row released and claimed again 25 hours later is sent normally,
--      not outcome_unknown; unknown and malformed inputs.
--
-- The clock is pinned to October 2045. Fixture ids live in 7f167000-0000-4000-8000-<kind:4><n:8>:
-- 1 connections, 2 roles, 3 types, 9 users, 22 applications. Emails are @example.invalid. No real data.

begin;

create schema _s3;
create table _s3.passed (label text primary key);

create function _s3.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'ASHBY PARTNER S3 FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _s3.passed (label) values (p_label) on conflict do nothing;
  raise notice 'ASHBY PARTNER S3 PASS: %', p_label;
end;
$$;

create function _s3.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7f167000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

create function _s3.digest(p_tag text) returns text
language sql immutable as $$ select encode(sha256(convert_to('ashby-partner-s3-test:' || p_tag, 'UTF8')), 'hex') $$;

-- One /book start on the sandbox connection with the arguments the API sends (store.ts startR1Invitation).
create function _s3.start(p_n integer, p_now timestamptz) returns jsonb language sql as $$
  select screening_v2.partner_start_r1_invitation(
    _s3.id(1, 1), _s3.id(3, 1), _s3.id(22, p_n)::text, 'ashby-cand-s3-' || p_n, 'job-partner-s3',
    'Inside Sales Associate', _s3.digest('req:' || p_n), 'Test Candidate',
    's3-' || p_n || '@example.invalid', 's3-' || p_n || '@example.invalid',
    array[_s3.digest('email:' || p_n)], gen_random_uuid(), true, p_now)
$$;

create function _s3.outbox(p_start jsonb) returns screening_v2.partner_mail_outbox
language sql as $$
  select * from screening_v2.partner_mail_outbox where id = (p_start ->> 'outbox_id')::uuid
$$;

create function _s3.jobs(p_assessment uuid) returns integer language sql as $$
  select count(*)::integer from screening_v2.job_queue j
   where (j.name = 'ashby-partner-mail' and j.payload ->> 'outbox_id' in
            (select o.id::text from screening_v2.partner_mail_outbox o where o.assessment_id = p_assessment))
      or (j.name = 'ashby-partner-update' and j.payload ->> 'assessment_id' = p_assessment::text)
$$;

-- ── S. Setup (inside this rolled-back transaction only) ──────────────────────────────────────
do $$
begin
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 15,
         monthly_cap_minutes = 100000, pause_line_minutes = 100000, dashboard_minutes = 0
   where singleton;
  update screening_v2.roles set interview_kind = null where interview_kind = 'sales_r1';
  insert into screening_v2.roles (id, title, interview_kind) values (_s3.id(2, 1), 'Partner S3 sales role', 'sales_r1');
  insert into screening_v2.partner_connections (id, label, status, is_home, products, daily_start_cap,
      max_live_assessments, service_user_id)
  values (_s3.id(1, 1), 'Partner S3 sandbox', 'sandbox', false, array['r1'], 50, 50, _s3.id(9, 1));
  insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name)
  values (_s3.id(3, 1), _s3.id(1, 1), 'r1', _s3.id(2, 1), 'AI Sales Mock Call Interview (20 min)');
  perform _s3.assert('S fixtures in place',
    (select count(*) = 1 from screening_v2.partner_connections where label = 'Partner S3 sandbox'));
end;
$$;

-- ── P. Posture ───────────────────────────────────────────────────────────────────────────────
do $$
declare
  release regprocedure := 'screening_v2.partner_mail_release(uuid, timestamptz)'::regprocedure;
  browser regprocedure := 'screening_v2.partner_start_r1_assessment(uuid, uuid, text, text, text, text, text, text, text, text, timestamptz, boolean, timestamptz)'::regprocedure;
  book regprocedure := 'screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz)'::regprocedure;
begin
  perform _s3.assert('P partner_mail_release: SECURITY DEFINER with a pinned search_path',
    (select x.prosecdef and exists (select 1 from unnest(x.proconfig) c where c like 'search_path=pg_catalog,%screening_v2')
       from pg_proc x where x.oid = release));
  perform _s3.assert('P partner_mail_release: executable by service_role only',
    has_function_privilege('service_role', release, 'execute')
    and not has_function_privilege('anon', release, 'execute')
    and not has_function_privilege('authenticated', release, 'execute')
    and not exists (select 1 from pg_proc x, aclexplode(x.proacl) a where x.oid = release and a.grantee = 0));
  perform _s3.assert('P R6: the browser start is executable by no API role (service_role revoked, nothing public)',
    not has_function_privilege('service_role', browser, 'execute')
    and not has_function_privilege('anon', browser, 'execute')
    and not has_function_privilege('authenticated', browser, 'execute')
    and not exists (select 1 from pg_proc x, aclexplode(x.proacl) a where x.oid = browser and a.grantee = 0));
  perform _s3.assert('P R6: the browser start keeps its body (forward-only history), still SECURITY DEFINER',
    (select x.prosecdef and x.prosrc like '%r1_send_round(%' from pg_proc x where x.oid = browser));
  perform _s3.assert('P the /book start stays executable by service_role',
    has_function_privilege('service_role', book, 'execute'));
end;
$$;

do $$
declare
  c timestamptz := '2045-10-01T06:00:00Z';
  v_conn uuid := _s3.id(1, 1);
  v_type uuid := _s3.id(3, 1);
  v_app text := _s3.id(22, 901)::text;
  v_digest text := _s3.digest('req:901');
  v_link text := _s3.digest('link:901');
  v_hmac text := _s3.digest('email:901');
  v_state text := 'accepted';
  res jsonb;
  rel jsonb;
begin
  set local role service_role;
  begin
    perform screening_v2.partner_start_r1_assessment(v_conn, v_type, v_app, 'ashby-cand-s3-901', 'job-partner-s3',
      'Inside Sales Associate', v_digest, 'Test Candidate', 's3-901@example.invalid', v_link,
      c + interval '72 hours', true, c);
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
  end;
  res := screening_v2.partner_start_r1_invitation(v_conn, v_type, v_app, 'ashby-cand-s3-901', 'job-partner-s3',
    'Inside Sales Associate', v_digest, 'Test Candidate', 's3-901@example.invalid', 's3-901@example.invalid',
    array[v_hmac], gen_random_uuid(), true, c);
  rel := screening_v2.partner_mail_release((res ->> 'outbox_id')::uuid, c);
  reset role;
  perform _s3.assert('P as service_role the browser start is refused with insufficient_privilege (42501)',
    v_state = '42501', v_state);
  perform _s3.assert('P as service_role the /book start works', res ->> 'status' = 'ok', res::text);
  perform _s3.assert('P as service_role the release answers (a pending row is not_sending)',
    rel ->> 'status' = 'not_sending' and rel ->> 'outbox_status' = 'pending', rel::text);
end;
$$;

-- ── L. Release transitions and bounds ────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-10-02T06:00:00Z';
  s jsonb;
  res jsonb;
  o screening_v2.partner_mail_outbox;
  v_a uuid;
  v_jobs integer;
  i integer;
begin
  s := _s3.start(1, c);
  perform _s3.assert('L a /book start writes one pending outbox row', s ->> 'status' = 'ok'
    and (_s3.outbox(s)).status = 'pending' and (_s3.outbox(s)).attempts = 0, s::text);
  v_a := (s ->> 'assessment_id')::uuid;
  v_jobs := _s3.jobs(v_a);

  res := screening_v2.partner_mail_release((s ->> 'outbox_id')::uuid, c);
  o := _s3.outbox(s);
  perform _s3.assert('L a pending row is not_sending and unchanged',
    res = jsonb_build_object('status', 'not_sending', 'outbox_status', 'pending')
    and o.status = 'pending' and o.attempts = 0 and o.updated_at = c, res::text);

  res := screening_v2.partner_mail_claim((s ->> 'outbox_id')::uuid, c + interval '1 minute');
  perform _s3.assert('L claim: sending, attempt 1', res ->> 'status' = 'ok' and (res ->> 'attempts')::integer = 1, res::text);
  res := screening_v2.partner_mail_release((s ->> 'outbox_id')::uuid, c + interval '2 minutes');
  o := _s3.outbox(s);
  perform _s3.assert('L release: sending -> pending, the attempt given back, updated_at = p_now',
    res = jsonb_build_object('status', 'ok', 'outbox_status', 'pending', 'attempts', 0)
    and o.status = 'pending' and o.attempts = 0 and o.updated_at = c + interval '2 minutes'
    and o.sent_at is null and o.failure_code is null, res::text);
  perform _s3.assert('L release writes no job (the worker defers its own)', _s3.jobs(v_a) = v_jobs);
  perform _s3.assert('L the release answer carries no address', res::text not like '%@%');

  res := screening_v2.partner_mail_settle((s ->> 'outbox_id')::uuid, 'sent', null, 'fake', 'fake-msg-s3-1', c + interval '3 minutes');
  perform _s3.assert('L a released row cannot be settled until it is claimed again',
    res ->> 'status' = 'not_sending' and (_s3.outbox(s)).status = 'pending', res::text);

  for i in 1..10 loop
    res := screening_v2.partner_mail_claim((s ->> 'outbox_id')::uuid, c + make_interval(mins => 10 + i));
    exit when res ->> 'status' <> 'ok';
    perform screening_v2.partner_mail_release((s ->> 'outbox_id')::uuid, c + make_interval(mins => 10 + i));
  end loop;
  perform _s3.assert('L ten claim/release cycles never spend the ten attempts',
    res ->> 'status' = 'ok' and (_s3.outbox(s)).status = 'pending' and (_s3.outbox(s)).attempts = 0, res::text);

  res := screening_v2.partner_mail_claim((s ->> 'outbox_id')::uuid, c + interval '25 hours');
  perform _s3.assert('L a row released and claimed again 25 hours later is claimed normally, not outcome_unknown',
    res ->> 'status' = 'ok' and (res ->> 'attempts')::integer = 1, res::text);
  res := screening_v2.partner_mail_settle((s ->> 'outbox_id')::uuid, 'sent', null, 'fake', 'fake-msg-s3-2', c + interval '25 hours 1 minute');
  perform _s3.assert('L ... and settled sent', res ->> 'status' = 'ok' and (_s3.outbox(s)).status = 'sent', res::text);

  res := screening_v2.partner_mail_release((s ->> 'outbox_id')::uuid, c + interval '26 hours');
  o := _s3.outbox(s);
  perform _s3.assert('L a sent row is not_sending and keeps sent_at, its provider and message id',
    res = jsonb_build_object('status', 'not_sending', 'outbox_status', 'sent')
    and o.status = 'sent' and o.sent_at = c + interval '25 hours 1 minute' and o.provider_message_id = 'fake-msg-s3-2'
    and o.attempts = 1, res::text);

  -- never below zero: a sending row that somehow holds attempts = 0
  s := _s3.start(2, c);
  update screening_v2.partner_mail_outbox set status = 'sending', attempts = 0, updated_at = c
   where id = (s ->> 'outbox_id')::uuid;
  res := screening_v2.partner_mail_release((s ->> 'outbox_id')::uuid, c + interval '1 minute');
  perform _s3.assert('L the attempt count never goes below zero',
    res ->> 'status' = 'ok' and (res ->> 'attempts')::integer = 0 and (_s3.outbox(s)).attempts = 0, res::text);

  -- a failed row
  res := screening_v2.partner_mail_claim((s ->> 'outbox_id')::uuid, c + interval '2 minutes');
  perform screening_v2.partner_mail_settle((s ->> 'outbox_id')::uuid, 'failed', 'provider_rejected', 'fake', null, c + interval '3 minutes');
  res := screening_v2.partner_mail_release((s ->> 'outbox_id')::uuid, c + interval '4 minutes');
  perform _s3.assert('L a failed row is not_sending and stays failed',
    res = jsonb_build_object('status', 'not_sending', 'outbox_status', 'failed')
    and (_s3.outbox(s)).status = 'failed' and (_s3.outbox(s)).failure_code = 'provider_rejected', res::text);

  -- the worker's own sequence: claim, then release right away
  s := _s3.start(3, c);
  perform screening_v2.partner_mail_claim((s ->> 'outbox_id')::uuid, c);
  res := screening_v2.partner_mail_release((s ->> 'outbox_id')::uuid, c + interval '30 seconds');
  perform _s3.assert('L the attempts column stays inside its 0..10 check after a release',
    res ->> 'status' = 'ok' and (_s3.outbox(s)).attempts between 0 and 10, res::text);

  res := screening_v2.partner_mail_release(gen_random_uuid(), c);
  perform _s3.assert('L an unknown outbox id is not_found', res = jsonb_build_object('status', 'not_found'), res::text);
  res := screening_v2.partner_mail_release(null, c);
  perform _s3.assert('L a null outbox id is invalid_request', res = jsonb_build_object('status', 'invalid_request'), res::text);
  res := screening_v2.partner_mail_release((s ->> 'outbox_id')::uuid, null);
  perform _s3.assert('L a null clock is invalid_request', res = jsonb_build_object('status', 'invalid_request'), res::text);
  res := screening_v2.partner_mail_release((s ->> 'outbox_id')::uuid, 'infinity'::timestamptz);
  perform _s3.assert('L an infinite clock is invalid_request', res = jsonb_build_object('status', 'invalid_request'), res::text);
end;
$$;

do $$
begin
  perform _s3.assert('Z every section ran',
    (select count(*) from _s3.passed where label like 'P %') >= 8
    and (select count(*) from _s3.passed where label like 'L %') >= 15);
end;
$$;

rollback;
