-- M042 part B slice S3b (0211): who sends the invitation mail, run for real.
--
-- Executed by scripts/test-ashby-partner.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete migration chain (never stubs), right after the part A, S1, S3 and S6
-- assert files. Everything runs in ONE transaction that is rolled back. Any failed assertion
-- raises and stops psql (ON_ERROR_STOP=1).
--
-- Sections:
--   S  setup: R1 switches, one sales_r1 role (ours), an enabled and a paused job mapping, our en-IN
--      notice as the only active one, a home connection in 'ashby' mode, a partner sandbox
--      connection and their types.
--   P  posture: both columns exist, NOT NULL, default 'hiku'; a connection or an assessment written
--      without the column reads 'hiku'; the two re-declared functions are SECURITY DEFINER with a
--      pinned search_path and executable by service_role only; no trigger on any partner table.
--   C  the checks: 'ashby' on a connection that is not home is refused, and so is unsetting is_home
--      under 'ashby'; an 'ashby' assessment that is not a home /book row is refused; unknown modes.
--   A  a home start in 'ashby' mode: the adopted candidate, an active /book assessment stored as
--      'ashby', NO outbox row and NO mail job (no job of any partner queue); works with an empty
--      HMAC array; HMACs sent anyway (a mode read just before the switch) write no mail and skip
--      the suppression list; the answer carries the mode and a null outbox id.
--   R  replay (same id, the stored mode, nothing more written) and 409 in 'ashby' mode.
--   H  the home rules still hold in 'ashby' mode: home_not_imported, a precheck refusal
--      (mapping_unavailable, dsar_hold), a non-UUID application.
--   Q  caps and expiry in 'ashby' mode: the daily cap, the live cap, an expired invitation is closed
--      by partner_expire_invitations (invite_expired, one update job) and frees its place.
--   M  'hiku' with an empty array is mail_unavailable and writes nothing (home and partner); a mode
--      switch after a start changes nothing for that assessment (a 'hiku' one keeps its pending
--      outbox row, its mail job and the claim; an 'ashby' one stays 'ashby' and cannot get a HIKU
--      mail: the outbox check refuses the resend, which writes nothing).
--   V  the view: the assessment's mode and the connection's current mode; no address.
--
-- The clock is pinned to December 2045. Fixture ids live in 7f211000-0000-4000-8000-<kind:4><n:8>:
-- 1 connections, 2 roles, 3 types, 9 users, 10 candidates, 13 mappings, 14 DSARs, 20 notice,
-- 22 applications, 26 Ashby candidates. Emails are @example.invalid. No real data.

begin;

create schema _s3b;
create table _s3b.passed (label text primary key);

create function _s3b.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'ASHBY PARTNER S3B FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _s3b.passed (label) values (p_label) on conflict do nothing;
  raise notice 'ASHBY PARTNER S3B PASS: %', p_label;
end;
$$;

create function _s3b.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _s3b.assert(p_label || ' (rejected with ' || p_sqlstate || ')', v_state = p_sqlstate, 'got ' || v_state);
    return;
  end;
  raise exception 'ASHBY PARTNER S3B FAIL: % (statement was accepted)', p_label;
end;
$$;

create function _s3b.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7f211000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

create function _s3b.app(p_n integer) returns text
language sql immutable as $$ select _s3b.id(22, p_n)::text $$;

create function _s3b.digest(p_tag text) returns text
language sql immutable as $$ select encode(sha256(convert_to('ashby-partner-s3b-test:' || p_tag, 'UTF8')), 'hex') $$;

-- One start with the arguments the API sends (store.ts startR1Invitation). p_hmacs: what the API
-- computed (none in 'ashby' mode, one or two in 'hiku' mode).
create function _s3b.start(
  p_conn integer, p_app text, p_person text, p_email text, p_now timestamptz, p_hmacs text[],
  p_tag text default '')
returns jsonb language sql as $$
  select screening_v2.partner_start_r1_invitation(
    _s3b.id(1, p_conn), _s3b.id(3, p_conn), p_app, p_person, 'job-partner-s3b', 'Inside Sales Associate',
    _s3b.digest('req:' || p_app || ':' || p_tag), 'Test Candidate', p_email, lower(btrim(p_email)),
    p_hmacs, gen_random_uuid(), true, p_now)
$$;

create function _s3b.rows_for(p_app text) returns jsonb language sql as $$
  select jsonb_build_object(
    'assessments', (select count(*) from screening_v2.partner_assessments a where a.external_application_id = p_app),
    'outbox', (select count(*) from screening_v2.partner_mail_outbox o
                 join screening_v2.partner_assessments a on a.id = o.assessment_id
                where a.external_application_id = p_app),
    'mail_jobs', (select count(*) from screening_v2.job_queue j
                   join screening_v2.partner_mail_outbox o on j.payload ->> 'outbox_id' = o.id::text
                   join screening_v2.partner_assessments a on a.id = o.assessment_id
                  where j.name = 'ashby-partner-mail' and a.external_application_id = p_app))
$$;

-- Every job of any partner queue that names this assessment (directly or through its outbox rows).
create function _s3b.partner_jobs(p_assessment uuid) returns integer language sql as $$
  select count(*)::integer from screening_v2.job_queue j
   where j.name like 'ashby-partner%'
     and (j.payload ->> 'assessment_id' = p_assessment::text
          or j.payload ->> 'outbox_id' in (select o.id::text from screening_v2.partner_mail_outbox o
                                             where o.assessment_id = p_assessment))
$$;

-- A home applicant the custom integration imported: candidate + live link on a job mapping.
create function _s3b.home_person(p_n integer, p_mapping integer default 1) returns uuid
language plpgsql as $$
begin
  insert into screening_v2.candidates (id, role_id, name, email)
  values (_s3b.id(10, p_n), _s3b.id(2, 2), 'Home Test ' || p_n, 'home-' || p_n || '@example.invalid');
  insert into screening_v2.ashby_application_links
    (provider, external_application_id, external_candidate_id, candidate_id, job_mapping_id)
  values ('ashby', _s3b.app(p_n), _s3b.id(26, p_n)::text, _s3b.id(10, p_n), _s3b.id(13, p_mapping));
  return _s3b.id(10, p_n);
end;
$$;

create function _s3b.hmac(p_tag text) returns text
language sql immutable as $$ select _s3b.digest('email:' || p_tag) $$;

-- ── S. Setup (inside this rolled-back transaction only) ──────────────────────────────────────
do $$
begin
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'worker_crash'
   where interview_round_id is not null and status in ('created', 'waiting', 'in_progress');
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 15,
         monthly_cap_minutes = 100000, pause_line_minutes = 100000, dashboard_minutes = 0
   where singleton;
  insert into auth.users (id, email) values (_s3b.id(9, 1), 'partner-s3b-owner@example.invalid')
  on conflict (id) do nothing;
  update screening_v2.roles set interview_kind = null where interview_kind = 'sales_r1';
  insert into screening_v2.roles (id, title, interview_kind) values (_s3b.id(2, 1), 'Partner S3b sales role', 'sales_r1');
  insert into screening_v2.roles (id, title) values (_s3b.id(2, 2), 'Partner S3b screening role');
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, status, ai_screening_stage_id, ta_screening_stage_id)
  values (_s3b.id(13, 1), 'partner-s3b-home-job', _s3b.id(2, 2), _s3b.id(9, 1), 'enabled', 's3b-ai-stage', 's3b-ta-stage'),
         (_s3b.id(13, 2), 'partner-s3b-paused-job', _s3b.id(2, 2), _s3b.id(9, 1), 'paused', 's3b-ai-stage-2', 's3b-ta-stage-2');
  perform set_config('screening_v2.r1_consent_release_change', 'on', true);
  update screening_v2.interview_round_consent_templates set is_active = false where is_active;
  perform set_config('screening_v2.r1_consent_release_change', 'off', true);
  insert into screening_v2.interview_round_consent_templates
    (id, version, locale, title, body_md, required_consents, is_active)
  values (_s3b.id(20, 1), 'zz-partner-s3b-current', 'en-IN', 'Partner S3b notice', 'fixture',
          '["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]'::jsonb, true);

  -- One home connection at most (0166): any earlier one steps aside inside this transaction.
  update screening_v2.partner_connections set is_home = false, invite_mail_by = 'hiku' where is_home;
  insert into screening_v2.partner_connections (id, label, status, is_home, products, daily_start_cap,
      max_live_assessments, service_user_id)
  values (_s3b.id(1, 1), 'Partner S3b home', 'active', true, array['r1'], 50, 50, _s3b.id(9, 1)),
         (_s3b.id(1, 2), 'Partner S3b sandbox', 'sandbox', false, array['r1'], 50, 50, _s3b.id(9, 1));
  update screening_v2.partner_connections set invite_mail_by = 'ashby' where id = _s3b.id(1, 1);
  insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name)
  values (_s3b.id(3, 1), _s3b.id(1, 1), 'r1', _s3b.id(2, 1), 'AI Sales Mock Call Interview (20 min)'),
         (_s3b.id(3, 2), _s3b.id(1, 2), 'r1', _s3b.id(2, 1), 'AI Sales Mock Call Interview (20 min)');
  perform _s3b.assert('S fixtures in place: the home connection sends by Ashby, the sandbox one by HIKU',
    (select invite_mail_by = 'ashby' from screening_v2.partner_connections where id = _s3b.id(1, 1))
    and (select invite_mail_by = 'hiku' from screening_v2.partner_connections where id = _s3b.id(1, 2))
    and (select count(*) = 1 from screening_v2.roles where interview_kind = 'sales_r1'));
end;
$$;

-- ── P. Posture ───────────────────────────────────────────────────────────────────────────────
do $$
declare
  t text;
  fn regprocedure;
begin
  foreach t in array array['partner_connections', 'partner_assessments'] loop
    perform _s3b.assert('P ' || t || '.invite_mail_by: text, NOT NULL, default hiku',
      exists (select 1 from information_schema.columns c
               where c.table_schema = 'screening_v2' and c.table_name = t and c.column_name = 'invite_mail_by'
                 and c.data_type = 'text' and c.is_nullable = 'NO' and c.column_default like '''hiku''%'));
  end loop;
  perform _s3b.assert('P the sandbox connection, inserted without the column, reads hiku',
    (select invite_mail_by = 'hiku' from screening_v2.partner_connections where id = _s3b.id(1, 2)));
  foreach fn in array array[
    'screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz)'::regprocedure,
    'screening_v2.partner_assessment_view(uuid, uuid)'::regprocedure]
  loop
    perform _s3b.assert('P ' || fn::text || ': SECURITY DEFINER with a pinned search_path',
      (select x.prosecdef and exists (select 1 from unnest(x.proconfig) cf where cf like 'search_path=pg_catalog,%screening_v2')
         from pg_proc x where x.oid = fn));
    perform _s3b.assert('P ' || fn::text || ': executable by service_role only',
      has_function_privilege('service_role', fn, 'execute')
      and not has_function_privilege('anon', fn, 'execute')
      and not has_function_privilege('authenticated', fn, 'execute')
      and not exists (select 1 from pg_proc x, aclexplode(x.proacl) a where x.oid = fn and a.grantee = 0));
  end loop;
  perform _s3b.assert('P one declaration of each (no overload was added)',
    (select count(*) = 1 from pg_proc x join pg_namespace n on n.oid = x.pronamespace
      where n.nspname = 'screening_v2' and x.proname = 'partner_start_r1_invitation')
    and (select count(*) = 1 from pg_proc x join pg_namespace n on n.oid = x.pronamespace
      where n.nspname = 'screening_v2' and x.proname = 'partner_assessment_view'));
  perform _s3b.assert('P R4: no trigger on any partner table',
    not exists (select 1 from pg_trigger tg join pg_class r on r.oid = tg.tgrelid
                 join pg_namespace n on n.oid = r.relnamespace
                 where n.nspname = 'screening_v2'
                   and r.relname in ('partner_connections', 'partner_assessments', 'partner_mail_outbox')
                   and not tg.tgisinternal));
end;
$$;

-- ── C. The checks ────────────────────────────────────────────────────────────────────────────
select _s3b.raises('C ashby on a connection that is not home is refused',
  $q$update screening_v2.partner_connections set invite_mail_by = 'ashby' where id = _s3b.id(1, 2)$q$, '23514');
select _s3b.raises('C a new connection that is not home cannot start in ashby mode',
  $q$insert into screening_v2.partner_connections (label, invite_mail_by, service_user_id)
     values ('Partner S3b bad', 'ashby', _s3b.id(9, 1))$q$, '23514');
select _s3b.raises('C the home connection cannot stop being home while it is in ashby mode',
  $q$update screening_v2.partner_connections set is_home = false where id = _s3b.id(1, 1)$q$, '23514');
select _s3b.raises('C an unknown mode is refused on a connection',
  $q$update screening_v2.partner_connections set invite_mail_by = 'gmail' where id = _s3b.id(1, 1)$q$, '23514');
select _s3b.raises('C the mode is never null',
  $q$update screening_v2.partner_connections set invite_mail_by = null where id = _s3b.id(1, 1)$q$, '23502');

-- ── A. A home start in 'ashby' mode ──────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-12-05T06:00:00Z';
  res jsonb;
  cand uuid;
  v_row screening_v2.partner_assessments%rowtype;
  before_candidates integer := (select count(*) from screening_v2.candidates);
begin
  cand := _s3b.home_person(101);
  res := _s3b.start(1, _s3b.app(101), _s3b.id(26, 101)::text, ' Home-101@Example.invalid', c, array[]::text[]);
  perform _s3b.assert('A an ashby home start with an EMPTY array answers ok, home_link, ashby, no outbox id',
    res ->> 'status' = 'ok' and res ->> 'origin' = 'home_link' and res ->> 'invite_mail_by' = 'ashby'
    and (res ->> 'candidate_id')::uuid = cand and res ? 'outbox_id' and res -> 'outbox_id' = 'null'::jsonb
    and (res ->> 'invite_expires_at')::timestamptz = c + interval '168 hours', res::text);
  select * into v_row from screening_v2.partner_assessments where id = (res ->> 'assessment_id')::uuid;
  perform _s3b.assert('A the assessment: active, book, home_link, adopted candidate, the address, a deadline, ashby',
    v_row.state = 'active' and v_row.channel = 'book' and v_row.origin = 'home_link' and v_row.invite_id is null
    and v_row.invite_email = 'home-101@example.invalid' and v_row.invite_expires_at = c + interval '168 hours'
    and v_row.candidate_id = cand and v_row.invite_mail_by = 'ashby' and v_row.interview_round_id is null,
    row_to_json(v_row)::text);
  perform _s3b.assert('A no candidates row is written (the linked one is adopted)',
    (select count(*) from screening_v2.candidates) = before_candidates + 1);
  perform _s3b.assert('A no outbox row and no mail job',
    _s3b.rows_for(_s3b.app(101)) = '{"assessments": 1, "outbox": 0, "mail_jobs": 0}'::jsonb);
  perform _s3b.assert('A no job on any partner queue names the assessment',
    _s3b.partner_jobs(v_row.id) = 0);
  perform _s3b.assert('A no round and no booking at start',
    not exists (select 1 from screening_v2.interview_rounds r where r.candidate_id = cand)
    and not exists (select 1 from screening_v2.r1_meet_bookings b where b.candidate_id = cand));

  -- HMACs given anyway (the API read 'hiku' just before the switch): still no mail, and the
  -- suppression list (our sender's) is not consulted.
  cand := _s3b.home_person(102);
  insert into screening_v2.partner_mail_suppressions (email_hmac, reason) values (_s3b.hmac('102'), 'bounced');
  res := _s3b.start(1, _s3b.app(102), _s3b.id(26, 102)::text, 'home-102@example.invalid', c, array[_s3b.hmac('102')]);
  perform _s3b.assert('A ashby with HMACs given: ok, no mail, the suppression list is not read',
    res ->> 'status' = 'ok' and res ->> 'invite_mail_by' = 'ashby' and res -> 'outbox_id' = 'null'::jsonb
    and _s3b.rows_for(_s3b.app(102)) = '{"assessments": 1, "outbox": 0, "mail_jobs": 0}'::jsonb, res::text);
  perform _s3b.assert('A no answer carries an address',
    res::text not like '%@%');

  -- malformed HMACs are still invalid_request in either mode
  perform _s3b.home_person(103);
  res := _s3b.start(1, _s3b.app(103), _s3b.id(26, 103)::text, 'home-103@example.invalid', c, array['not-hex']);
  perform _s3b.assert('A a malformed HMAC is invalid_request in ashby mode too', res ->> 'status' = 'invalid_request', res::text);
  res := _s3b.start(1, _s3b.app(103), _s3b.id(26, 103)::text, 'home-103@example.invalid', c,
    array[_s3b.hmac('a'), _s3b.hmac('b'), _s3b.hmac('c')]);
  perform _s3b.assert('A three HMACs are invalid_request', res ->> 'status' = 'invalid_request', res::text);
  res := _s3b.start(1, _s3b.app(103), _s3b.id(26, 103)::text, 'home-103@example.invalid', c, null);
  perform _s3b.assert('A a null array is invalid_request', res ->> 'status' = 'invalid_request', res::text);
  perform _s3b.assert('A and nothing is written for them',
    _s3b.rows_for(_s3b.app(103)) = '{"assessments": 0, "outbox": 0, "mail_jobs": 0}'::jsonb);
end;
$$;

select _s3b.raises('C an ashby assessment must be a home row',
  $q$update screening_v2.partner_assessments set origin = 'partner', invite_id = gen_random_uuid()
      where external_application_id = _s3b.app(101)$q$, '23514');
select _s3b.raises('C an unknown mode is refused on an assessment',
  $q$update screening_v2.partner_assessments set invite_mail_by = 'gmail' where external_application_id = _s3b.app(101)$q$, '23514');

-- ── R. Replay and 409 in 'ashby' mode ────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-12-05T06:00:00Z';
  res jsonb;
  first_id uuid := (select id from screening_v2.partner_assessments where external_application_id = _s3b.app(101));
begin
  res := _s3b.start(1, _s3b.app(101), _s3b.id(26, 101)::text, ' Home-101@Example.invalid', c + interval '5 minutes', array[]::text[]);
  perform _s3b.assert('R a replay within 10 minutes answers the first id and the stored mode',
    res = jsonb_build_object('status', 'replay', 'assessment_id', first_id, 'invite_mail_by', 'ashby'), res::text);
  perform _s3b.assert('R a replay writes nothing more',
    _s3b.rows_for(_s3b.app(101)) = '{"assessments": 1, "outbox": 0, "mail_jobs": 0}'::jsonb and _s3b.partner_jobs(first_id) = 0);
  res := _s3b.start(1, _s3b.app(101), _s3b.id(26, 101)::text, 'home-101@example.invalid', c + interval '1 minute', array[]::text[], 'other');
  perform _s3b.assert('R another request for the same application and type is already_assessing (409)',
    res ->> 'status' = 'already_assessing', res::text);
  res := _s3b.start(1, _s3b.app(101), _s3b.id(26, 101)::text, ' Home-101@Example.invalid', c + interval '11 minutes', array[]::text[]);
  perform _s3b.assert('R the same request after 10 minutes is already_assessing, not a replay',
    res ->> 'status' = 'already_assessing', res::text);
end;
$$;

-- ── H. The home rules in 'ashby' mode ────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-12-05T06:00:00Z';
  res jsonb;
  cand uuid;
begin
  res := _s3b.start(1, _s3b.app(110), _s3b.id(26, 110)::text, 'home-110@example.invalid', c, array[]::text[]);
  perform _s3b.assert('H no link is home_not_imported', res ->> 'status' = 'home_not_imported', res::text);
  perform _s3b.home_person(111, 2);
  res := _s3b.start(1, _s3b.app(111), _s3b.id(26, 111)::text, 'home-111@example.invalid', c, array[]::text[]);
  perform _s3b.assert('H precheck: a paused job mapping is mapping_unavailable', res ->> 'status' = 'mapping_unavailable', res::text);
  cand := _s3b.home_person(112);
  insert into screening_v2.data_subject_requests (id, candidate_id, request_type, request_status, requested_by)
  values (_s3b.id(14, 112), cand, 'restrict', 'pending', _s3b.id(9, 1));
  res := _s3b.start(1, _s3b.app(112), _s3b.id(26, 112)::text, 'home-112@example.invalid', c, array[]::text[]);
  perform _s3b.assert('H precheck: a DSAR hold is dsar_hold', res ->> 'status' = 'dsar_hold', res::text);
  insert into screening_v2.candidates (id, role_id, name, email)
  values (_s3b.id(10, 113), _s3b.id(2, 2), 'Home Test 113', 'home-113@example.invalid');
  insert into screening_v2.ashby_application_links
    (provider, external_application_id, external_candidate_id, candidate_id, job_mapping_id)
  values ('ashby', 's3b-not-uuid-113', _s3b.id(26, 113)::text, _s3b.id(10, 113), _s3b.id(13, 1));
  res := _s3b.start(1, 's3b-not-uuid-113', _s3b.id(26, 113)::text, 'home-113@example.invalid', c, array[]::text[]);
  perform _s3b.assert('H a non-UUID home application is application_id_unbookable',
    res ->> 'status' = 'application_id_unbookable', res::text);
  perform _s3b.assert('H and nothing is written for them',
    _s3b.rows_for(_s3b.app(110)) = '{"assessments": 0, "outbox": 0, "mail_jobs": 0}'::jsonb
    and _s3b.rows_for(_s3b.app(111)) = '{"assessments": 0, "outbox": 0, "mail_jobs": 0}'::jsonb
    and _s3b.rows_for(_s3b.app(112)) = '{"assessments": 0, "outbox": 0, "mail_jobs": 0}'::jsonb
    and _s3b.rows_for('s3b-not-uuid-113') = '{"assessments": 0, "outbox": 0, "mail_jobs": 0}'::jsonb);
end;
$$;

-- ── Q. Caps and expiry in 'ashby' mode ───────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-12-06T06:00:00Z';
  res jsonb;
  old_id uuid;
begin
  -- live cap: two open invitations (101 and 102 from section A, started the day before) fill a cap of 2
  update screening_v2.partner_connections set max_live_assessments = 2 where id = _s3b.id(1, 1);
  perform _s3b.home_person(120);
  res := _s3b.start(1, _s3b.app(120), _s3b.id(26, 120)::text, 'home-120@example.invalid', c, array[]::text[]);
  perform _s3b.assert('Q the live cap holds in ashby mode', res ->> 'status' = 'live_cap_reached', res::text);
  update screening_v2.partner_connections set max_live_assessments = 50 where id = _s3b.id(1, 1);

  -- daily cap: one start today with a cap of 1
  update screening_v2.partner_connections set daily_start_cap = 1 where id = _s3b.id(1, 1);
  res := _s3b.start(1, _s3b.app(120), _s3b.id(26, 120)::text, 'home-120@example.invalid', c, array[]::text[]);
  perform _s3b.assert('Q the first start of the day is ok', res ->> 'status' = 'ok' and res ->> 'invite_mail_by' = 'ashby', res::text);
  perform _s3b.home_person(121);
  res := _s3b.start(1, _s3b.app(121), _s3b.id(26, 121)::text, 'home-121@example.invalid', c + interval '1 minute', array[]::text[]);
  perform _s3b.assert('Q the daily cap holds in ashby mode', res ->> 'status' = 'daily_cap_reached', res::text);
  update screening_v2.partner_connections set daily_start_cap = 50 where id = _s3b.id(1, 1);
  perform _s3b.assert('Q and nothing is written for the refused start',
    _s3b.rows_for(_s3b.app(121)) = '{"assessments": 0, "outbox": 0, "mail_jobs": 0}'::jsonb);

  -- expiry: invitation 120 runs out unused; the expiry pass closes it and queues one update job
  old_id := (select id from screening_v2.partner_assessments where external_application_id = _s3b.app(120));
  res := screening_v2.partner_expire_invitations(c + interval '169 hours', 1000);
  perform _s3b.assert('Q an unused ashby invitation past its deadline is closed invite_expired, one update job',
    res ->> 'status' = 'ok'
    and (select state = 'cancelled' and cancel_code = 'invite_expired' and invite_mail_by = 'ashby'
           from screening_v2.partner_assessments where id = old_id)
    and (select count(*) = 1 from screening_v2.job_queue j
          where j.name = 'ashby-partner-update' and j.payload ->> 'assessment_id' = old_id::text), res::text);
  res := _s3b.start(1, _s3b.app(120), _s3b.id(26, 120)::text, 'home-120@example.invalid', c + interval '170 hours', array[]::text[]);
  perform _s3b.assert('Q the expired invitation frees its application: a new start is ok, still no mail',
    res ->> 'status' = 'ok' and (res ->> 'assessment_id')::uuid <> old_id
    and _s3b.rows_for(_s3b.app(120)) = '{"assessments": 2, "outbox": 0, "mail_jobs": 0}'::jsonb, res::text);
end;
$$;

-- ── M. 'hiku' needs its HMACs; a mode switch changes nothing for a started assessment ─────────
do $$
declare
  c timestamptz := '2045-12-08T06:00:00Z';
  res jsonb;
  hiku_id uuid;
  ashby_id uuid;
  v_out uuid;
begin
  -- an open 'ashby' invitation made while the home connection is still in 'ashby' mode
  perform _s3b.home_person(131);
  res := _s3b.start(1, _s3b.app(131), _s3b.id(26, 131)::text, 'home-131@example.invalid', c, array[]::text[]);
  ashby_id := (res ->> 'assessment_id')::uuid;
  perform _s3b.assert('M an open ashby invitation to switch under', res ->> 'status' = 'ok' and res ->> 'invite_mail_by' = 'ashby', res::text);

  -- the partner connection is 'hiku': an empty array is mail_unavailable, nothing written
  res := _s3b.start(2, _s3b.app(201), 'cand-201', 'p-201@example.invalid', c, array[]::text[]);
  perform _s3b.assert('M hiku with an empty array is mail_unavailable (partner)', res ->> 'status' = 'mail_unavailable', res::text);
  perform _s3b.assert('M and writes nothing (no assessment, candidate, outbox row or job)',
    _s3b.rows_for(_s3b.app(201)) = '{"assessments": 0, "outbox": 0, "mail_jobs": 0}'::jsonb
    and not exists (select 1 from screening_v2.candidates where ats_external_id = 'cand-201'));
  -- with its HMAC it starts as before: one outbox row and one mail job
  res := _s3b.start(2, _s3b.app(201), 'cand-201', 'p-201@example.invalid', c, array[_s3b.hmac('201')]);
  perform _s3b.assert('M hiku with its HMAC: ok, hiku, an outbox id, one outbox row and one mail job',
    res ->> 'status' = 'ok' and res ->> 'invite_mail_by' = 'hiku' and (res ->> 'outbox_id') is not null
    and _s3b.rows_for(_s3b.app(201)) = '{"assessments": 1, "outbox": 1, "mail_jobs": 1}'::jsonb, res::text);

  -- the home connection back to 'hiku': an empty array is now refused there too
  update screening_v2.partner_connections set invite_mail_by = 'hiku' where id = _s3b.id(1, 1);
  perform _s3b.home_person(130);
  res := _s3b.start(1, _s3b.app(130), _s3b.id(26, 130)::text, 'home-130@example.invalid', c, array[]::text[]);
  perform _s3b.assert('M hiku with an empty array is mail_unavailable (home), nothing written',
    res ->> 'status' = 'mail_unavailable'
    and _s3b.rows_for(_s3b.app(130)) = '{"assessments": 0, "outbox": 0, "mail_jobs": 0}'::jsonb, res::text);
  res := _s3b.start(1, _s3b.app(130), _s3b.id(26, 130)::text, 'home-130@example.invalid', c, array[_s3b.hmac('130')]);
  hiku_id := (res ->> 'assessment_id')::uuid;
  v_out := (res ->> 'outbox_id')::uuid;
  perform _s3b.assert('M a hiku home start: one outbox row and one mail job, stored hiku',
    res ->> 'status' = 'ok' and res ->> 'invite_mail_by' = 'hiku'
    and (select invite_mail_by = 'hiku' from screening_v2.partner_assessments where id = hiku_id)
    and _s3b.rows_for(_s3b.app(130)) = '{"assessments": 1, "outbox": 1, "mail_jobs": 1}'::jsonb, res::text);

  -- switch to 'ashby' AFTER that start: the hiku assessment keeps its mode, its mail and its job
  update screening_v2.partner_connections set invite_mail_by = 'ashby' where id = _s3b.id(1, 1);
  perform _s3b.assert('M after the switch the hiku assessment is still hiku with its pending mail and job',
    (select invite_mail_by = 'hiku' from screening_v2.partner_assessments where id = hiku_id)
    and (select status = 'pending' from screening_v2.partner_mail_outbox where id = v_out)
    and _s3b.rows_for(_s3b.app(130)) = '{"assessments": 1, "outbox": 1, "mail_jobs": 1}'::jsonb);
  res := screening_v2.partner_mail_claim(v_out, c + interval '1 minute');
  perform _s3b.assert('M its mail is still claimed and sent by the worker',
    res ->> 'status' = 'ok' and (res ->> 'assessment_id')::uuid = hiku_id, res::text);
  res := screening_v2.partner_assessment_view(_s3b.id(1, 1), hiku_id);
  perform _s3b.assert('M the view shows the assessment''s mode (hiku) and the connection''s (ashby)',
    res -> 'assessment' ->> 'invite_mail_by' = 'hiku' and res -> 'connection' ->> 'invite_mail_by' = 'ashby', res::text);

  -- an assessment started in 'ashby' mode stays 'ashby' when the connection goes back to 'hiku'
  update screening_v2.partner_connections set invite_mail_by = 'hiku' where id = _s3b.id(1, 1);
  res := screening_v2.partner_assessment_view(_s3b.id(1, 1), ashby_id);
  perform _s3b.assert('M after switching back the ashby assessment is still ashby; the connection reads hiku',
    (select invite_mail_by = 'ashby' from screening_v2.partner_assessments where id = ashby_id)
    and res -> 'assessment' ->> 'invite_mail_by' = 'ashby' and res -> 'connection' ->> 'invite_mail_by' = 'hiku', res::text);
  -- and it can never get a HIKU mail: its first outbox row would be a resend, which the outbox check refuses
  perform _s3b.raises('M a resend of an ashby invitation is refused by the outbox check',
    format('select screening_v2.partner_mail_resend(%L::uuid, %L::uuid, false, %L::timestamptz)',
           ashby_id, _s3b.id(9, 1), c), '23514');
  perform _s3b.assert('M and nothing was written for it',
    _s3b.rows_for(_s3b.app(131)) = '{"assessments": 1, "outbox": 0, "mail_jobs": 0}'::jsonb
    and _s3b.partner_jobs(ashby_id) = 0);
  update screening_v2.partner_connections set invite_mail_by = 'ashby' where id = _s3b.id(1, 1);
end;
$$;

-- ── V. The view ──────────────────────────────────────────────────────────────────────────────
do $$
declare
  res jsonb;
  a uuid := (select id from screening_v2.partner_assessments where external_application_id = _s3b.app(101));
begin
  res := screening_v2.partner_assessment_view(_s3b.id(1, 1), a);
  perform _s3b.assert('V the view of an ashby assessment: both modes ashby, no mail, no address',
    res ->> 'status' = 'ok' and res -> 'assessment' ->> 'invite_mail_by' = 'ashby'
    and res -> 'connection' ->> 'invite_mail_by' = 'ashby' and res -> 'mail' = 'null'::jsonb
    and res::text not like '%@%', res::text);
  perform _s3b.assert('V the view is still scoped to the connection',
    screening_v2.partner_assessment_view(_s3b.id(1, 2), a) = '{"status": "not_found"}'::jsonb);
end;
$$;

do $$
declare
  n integer;
begin
  perform _s3b.assert('Z every section ran',
    (select count(distinct left(label, 2)) = 8 from _s3b.passed
      where left(label, 2) in ('S ', 'P ', 'C ', 'A ', 'R ', 'H ', 'Q ', 'M ')));
  select count(*) into n from _s3b.passed;
  raise notice 'ASHBY PARTNER S3B: % assertions passed', n;
end;
$$;

rollback;
