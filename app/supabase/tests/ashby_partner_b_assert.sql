-- M042 part B slice S1 (0166): HIKU invitations on /book, run for real.
--
-- Executed by scripts/test-ashby-partner.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete migration chain (never stubs), right after part A's
-- ashby_partner_assert.sql. Everything runs in ONE transaction that is rolled back. Any failed
-- assertion raises and stops psql (ON_ERROR_STOP=1).
--
-- Sections:
--   S  setup: R1 switches and budget, one sales_r1 role (ours), an enabled job mapping, our en-IN
--      notice as the only active one, a home connection, a sandbox connection and a capped one.
--   P  posture: RLS on with zero policies on the seven partner tables, nothing for anon or
--      authenticated, service_role exactly the listed privileges on the two new tables; every new
--      function SECURITY DEFINER with a pinned search_path and executable by service_role only; no
--      trigger on interview_rounds or r1_meet_bookings calls a partner function; the erasure keys
--      cascade; at most one home connection.
--   H  home start: adopts the linked candidate (no new candidates row, no round), one outbox row and
--      ONE job on ashby-partner-mail; replay writes nothing; 409; home_not_imported; each precheck
--      refusal; capacity_exhausted is not a start refusal; a non-UUID application.
--   B  partner start: new candidate, invitation fields; custom_integration_owns; non-UUID; no
--      invitation id; reuse of the candidate for the same address, a new row for another address;
--      email_suppressed under the current and the previous key; already_scheduled and r1_completed
--      across the applications of one person; the India attestation is not required.
--   Q  caps and guard 4: live cap, daily cap, the order, r1_unavailable, an expired invitation
--      frees its place and is settled by the next start of its application; bad inputs.
--   O  outbox rules: one invite per assessment, seq and purpose, sent needs sent_at.
--   M  mail claim and settle: skipped when closed, ok + counts, settle sent + one update job, closed
--      transitions, crash resume within 20 h, outcome_unknown after it.
--   R  resend: in flight, rotate (old link dies), home cannot rotate, cap of 4, closed refused.
--   I  invitation match and partner_r1_bookable: ok, wrong generation, wrong address, unknown,
--      expired, already_booked, bookable true for an expired invitation with a live booking and
--      false for a cancelled booking or a cancelled assessment.
--   C  reconcile: links the booking and round, ONE update job per assessment, no-op on a second
--      run, a booking change queues again (still one pending job).
--   V  the view: connection-scoped, ids and codes only.
--   E  expiry: closes unused invitations, keeps a booked one, queues one update job each.
--   K  person check: application_unknown, eligible, already_booked, r1_completed,
--      candidate_ineligible, dsar_hold.
--   D  erasure (R1): deleting a candidate with an assessment, outbox rows, a round and a booking
--      succeeds and removes them; deleting a round removes the partner row that points at it.
--   F  reconcile is a round-robin: with a limit of 2, three passes see all five open invitations
--      (none twice before all were seen once); scanning never moves updated_at; a booked one is
--      linked once and a pass with nothing changed queues nothing.
--
-- The clock is pinned to September 2045. Fixture ids live in 7f166000-0000-4000-8000-<kind:4><n:8>:
-- 1 connections, 2 roles, 3 types, 9 users, 10 candidates, 11 rounds, 13 mappings, 14 DSARs,
-- 20 notice, 22 applications, 26 Ashby candidates, 40 bookings, 41 booking requests, 50 invitations.
-- Emails are @example.invalid. No real data.

begin;

create schema _pb;
create table _pb.passed (label text primary key);

create function _pb.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'ASHBY PARTNER B FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _pb.passed (label) values (p_label) on conflict do nothing;
  raise notice 'ASHBY PARTNER B PASS: %', p_label;
end;
$$;

create function _pb.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _pb.assert(p_label || ' (rejected with ' || p_sqlstate || ')', v_state = p_sqlstate, 'got ' || v_state);
    return;
  end;
  raise exception 'ASHBY PARTNER B FAIL: % (statement was accepted)', p_label;
end;
$$;

create function _pb.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7f166000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

create function _pb.app(p_n integer) returns text
language sql immutable as $$ select _pb.id(22, p_n)::text $$;

create function _pb.digest(p_tag text) returns text
language sql immutable as $$ select encode(sha256(convert_to('ashby-partner-b-test:' || p_tag, 'UTF8')), 'hex') $$;

-- The HMAC the API would compute for a normalised address (any 64-hex stands in for it here).
create function _pb.hmac(p_address text) returns text
language sql immutable as $$ select _pb.digest('email:' || p_address) $$;

-- One start with the arguments the API sends (store.ts startR1Invitation). The address is
-- normalised the way the API does it (trim, lower case) for the invitation.
create function _pb.start(
  p_conn integer, p_type integer, p_app text, p_person text, p_email text, p_now timestamptz,
  p_tag text default '', p_r1 boolean default true, p_invite integer default null)
returns jsonb language sql as $$
  select screening_v2.partner_start_r1_invitation(
    _pb.id(1, p_conn), _pb.id(3, p_type), p_app, p_person, 'job-partner-b', 'Inside Sales Associate',
    _pb.digest('req:' || p_app || ':' || p_tag), 'Test Candidate', p_email, lower(btrim(p_email)),
    array[_pb.hmac(lower(btrim(p_email)))],
    case when p_invite is null then gen_random_uuid() else _pb.id(50, p_invite) end, p_r1, p_now)
$$;

create function _pb.rows_for(p_app text) returns jsonb language sql as $$
  select jsonb_build_object(
    'assessments', (select count(*) from screening_v2.partner_assessments a where a.external_application_id = p_app),
    'outbox', (select count(*) from screening_v2.partner_mail_outbox o
                 join screening_v2.partner_assessments a on a.id = o.assessment_id
                where a.external_application_id = p_app))
$$;

-- Jobs of one queue whose payload names this id.
create function _pb.jobs(p_queue text, p_key text, p_id uuid) returns integer language sql as $$
  select count(*)::integer from screening_v2.job_queue j
   where j.name = p_queue and j.payload ->> p_key = p_id::text
$$;

-- A home applicant the custom integration imported: candidate + live link on the enabled mapping.
create function _pb.home_person(p_n integer, p_mapping integer default 1) returns uuid
language plpgsql as $$
begin
  insert into screening_v2.candidates (id, role_id, name, email)
  values (_pb.id(10, p_n), _pb.id(2, 2), 'Home Test ' || p_n, 'home-' || p_n || '@example.invalid');
  insert into screening_v2.ashby_application_links
    (provider, external_application_id, external_candidate_id, candidate_id, job_mapping_id)
  values ('ashby', _pb.app(p_n), _pb.id(26, p_n)::text, _pb.id(10, p_n), _pb.id(13, p_mapping));
  return _pb.id(10, p_n);
end;
$$;

create function _pb.round(p_n integer, p_cand uuid, p_status text, p_channel text, p_expires timestamptz,
                          p_counted integer default 0)
returns uuid language plpgsql as $$
begin
  insert into screening_v2.interview_rounds
    (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status, channel, attempts_counted)
  values (_pb.id(11, p_n), p_cand, _pb.id(2, 1), _pb.digest('round-' || p_n), p_expires, _pb.id(9, 1),
          p_status, p_channel, p_counted);
  return _pb.id(11, p_n);
end;
$$;

-- A public booking row as the 0163 create writes it (live: pending/eligible).
create function _pb.booking(p_n integer, p_cand uuid, p_app text, p_round uuid, p_created timestamptz,
                            p_status text default 'pending', p_reason text default 'eligible')
returns uuid language plpgsql as $$
begin
  insert into screening_v2.r1_meet_bookings
    (id, source, ashby_application_id, candidate_id, round_id, status, reason, meet_url,
     start_at, end_at, google_calendar_event_id, calendar_state, public_request_id, created_at, updated_at)
  values (_pb.id(40, p_n), 'public_page', p_app, p_cand, p_round, p_status, p_reason,
          'https://meet.google.com/abc-defg-hij', p_created + interval '1 day',
          p_created + interval '1 day 45 minutes', replace(_pb.id(40, p_n)::text, '-', ''), 'created',
          _pb.id(41, p_n), p_created, p_created);
  return _pb.id(40, p_n);
end;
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
  insert into auth.users (id, email) values (_pb.id(9, 1), 'partner-b-owner@example.invalid')
  on conflict (id) do nothing;
  update screening_v2.roles set interview_kind = null where interview_kind = 'sales_r1';
  insert into screening_v2.roles (id, title, interview_kind) values (_pb.id(2, 1), 'Partner B sales role', 'sales_r1');
  insert into screening_v2.roles (id, title) values (_pb.id(2, 2), 'Partner B screening role');
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, status, ai_screening_stage_id, ta_screening_stage_id)
  values (_pb.id(13, 1), 'partner-b-home-job', _pb.id(2, 2), _pb.id(9, 1), 'enabled', 'pb-ai-stage', 'pb-ta-stage'),
         (_pb.id(13, 2), 'partner-b-paused-job', _pb.id(2, 2), _pb.id(9, 1), 'paused', 'pb-ai-stage-2', 'pb-ta-stage-2');
  perform set_config('screening_v2.r1_consent_release_change', 'on', true);
  update screening_v2.interview_round_consent_templates set is_active = false where is_active;
  perform set_config('screening_v2.r1_consent_release_change', 'off', true);
  insert into screening_v2.interview_round_consent_templates
    (id, version, locale, title, body_md, required_consents, is_active)
  values (_pb.id(20, 1), 'zz-partner-b-current', 'en-IN', 'Partner B notice', 'fixture',
          '["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]'::jsonb, true);

  insert into screening_v2.partner_connections (id, label, status, is_home, products, daily_start_cap,
      max_live_assessments, service_user_id)
  values (_pb.id(1, 1), 'Partner B home', 'active', true, array['r1'], 50, 50, _pb.id(9, 1)),
         (_pb.id(1, 2), 'Partner B sandbox', 'sandbox', false, array['r1'], 50, 50, _pb.id(9, 1)),
         (_pb.id(1, 3), 'Partner B capped', 'active', false, array['r1'], 3, 2, _pb.id(9, 1));
  insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name)
  values (_pb.id(3, 1), _pb.id(1, 1), 'r1', _pb.id(2, 1), 'AI Sales Mock Call Interview (20 min)'),
         (_pb.id(3, 2), _pb.id(1, 2), 'r1', _pb.id(2, 1), 'AI Sales Mock Call Interview (20 min)'),
         (_pb.id(3, 3), _pb.id(1, 3), 'r1', _pb.id(2, 1), 'AI Sales Mock Call Interview (20 min)');
  perform _pb.assert('S fixtures in place',
    (select count(*) = 3 from screening_v2.partner_connections where label like 'Partner B %')
    and (select count(*) = 1 from screening_v2.roles where interview_kind = 'sales_r1'));
end;
$$;

-- ── P. Posture ───────────────────────────────────────────────────────────────────────────────
do $$
declare
  t text;
  p text;
  fn regprocedure;
  fns text[] := array[
    'screening_v2.partner_assessment_closed_code(uuid, timestamptz)',
    'screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz)',
    'screening_v2.partner_r1_bookable(uuid, text, timestamptz)',
    'screening_v2.partner_r1_invitation_match(uuid, integer, text, timestamptz)',
    'screening_v2.partner_r1_person_check(uuid, timestamptz)',
    'screening_v2.partner_mail_claim(uuid, timestamptz)',
    'screening_v2.partner_mail_settle(uuid, text, text, text, text, timestamptz)',
    'screening_v2.partner_mail_resend(uuid, uuid, boolean, timestamptz)',
    'screening_v2.partner_expire_invitations(timestamptz, integer)',
    'screening_v2.partner_reconcile_book_assessments(timestamptz, integer)',
    'screening_v2.partner_assessment_view(uuid, uuid)'];
  privs text[] := array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger'];
  want jsonb := jsonb_build_object(
    'partner_mail_outbox', jsonb_build_array('select', 'insert', 'update'),
    'partner_mail_suppressions', jsonb_build_array('select', 'insert', 'delete'));
begin
  foreach t in array array['partner_connections', 'partner_api_keys', 'partner_assessment_types',
                           'partner_assessments', 'partner_request_log', 'partner_mail_outbox',
                           'partner_mail_suppressions'] loop
    perform _pb.assert('P ' || t || ': RLS on',
      (select c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'screening_v2' and c.relname = t));
    perform _pb.assert('P ' || t || ': zero policies',
      not exists (select 1 from pg_policies x where x.schemaname = 'screening_v2' and x.tablename = t));
    foreach p in array privs loop
      perform _pb.assert('P ' || t || ': no ' || p || ' for anon, authenticated or public',
        not has_table_privilege('anon', 'screening_v2.' || t, p)
        and not has_table_privilege('authenticated', 'screening_v2.' || t, p)
        and not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace,
                               aclexplode(c.relacl) a
                         where n.nspname = 'screening_v2' and c.relname = t and a.grantee = 0));
    end loop;
  end loop;
  foreach t in array array['partner_mail_outbox', 'partner_mail_suppressions'] loop
    foreach p in array privs loop
      perform _pb.assert('P ' || t || ': service_role ' || p || ' is exactly as listed',
        has_table_privilege('service_role', 'screening_v2.' || t, p) = ((want -> t) ? p));
    end loop;
  end loop;
  foreach p in array fns loop
    fn := p::regprocedure;
    perform _pb.assert('P ' || p || ': SECURITY DEFINER with a pinned search_path',
      (select x.prosecdef and exists (select 1 from unnest(x.proconfig) c where c like 'search_path=pg_catalog,%screening_v2')
         from pg_proc x where x.oid = fn));
    perform _pb.assert('P ' || p || ': executable by service_role only',
      has_function_privilege('service_role', fn, 'execute')
      and not has_function_privilege('anon', fn, 'execute')
      and not has_function_privilege('authenticated', fn, 'execute')
      and not exists (select 1 from pg_proc x, aclexplode(x.proacl) a where x.oid = fn and a.grantee = 0));
  end loop;
  perform _pb.assert('P no trigger on interview_rounds or r1_meet_bookings calls a partner function',
    not exists (select 1 from pg_trigger g join pg_proc f on f.oid = g.tgfoid
                 where g.tgrelid in ('screening_v2.interview_rounds'::regclass, 'screening_v2.r1_meet_bookings'::regclass)
                   and f.proname like 'partner%'));
  perform _pb.assert('P no foreign key from a partner table points at r1_meet_bookings',
    not exists (select 1 from pg_constraint c
                 where c.contype = 'f' and c.confrelid = 'screening_v2.r1_meet_bookings'::regclass
                   and (select r.relname from pg_class r where r.oid = c.conrelid) like 'partner%'));
  perform _pb.assert('P R1: partner_assessments cascades from candidates and from its round, the outbox from its assessment',
    (select c.confdeltype = 'c' from pg_constraint c
      where c.conrelid = 'screening_v2.partner_assessments'::regclass and c.contype = 'f'
        and c.confrelid = 'screening_v2.candidates'::regclass)
    and (select c.confdeltype = 'c' from pg_constraint c
          where c.conrelid = 'screening_v2.partner_assessments'::regclass and c.contype = 'f'
            and c.confrelid = 'screening_v2.interview_rounds'::regclass)
    and (select c.confdeltype = 'c' from pg_constraint c
          where c.conrelid = 'screening_v2.partner_mail_outbox'::regclass and c.contype = 'f'
            and c.confrelid = 'screening_v2.partner_assessments'::regclass));
  perform _pb.assert('P the browser start is retired by 0167 (slice S3): service_role may not execute it',
    not has_function_privilege('service_role',
      'screening_v2.partner_start_r1_assessment(uuid, uuid, text, text, text, text, text, text, text, text, timestamptz, boolean, timestamptz)',
      'execute'));
  perform _pb.assert('P the connection defaults: 7-day invitations, no Ashby key, updates not paused',
    (select invite_ttl_hours = 168 and ashby_key_source = 'none' and ashby_key_status = 'unset'
            and not updates_paused and company_display_name is null
       from screening_v2.partner_connections where id = _pb.id(1, 2)));
end;
$$;
select _pb.raises('P a second home connection is refused',
  $q$insert into screening_v2.partner_connections (label, is_home, service_user_id)
     values ('Partner B second home', true, _pb.id(9, 1))$q$, '23505');
select _pb.raises('P a stored Ashby key needs its ciphertext and fingerprint',
  $q$update screening_v2.partner_connections set ashby_key_source = 'stored' where id = _pb.id(1, 2)$q$, '23514');
select _pb.raises('P the home key is for the home connection only',
  $q$update screening_v2.partner_connections set ashby_key_source = 'home_env' where id = _pb.id(1, 2)$q$, '23514');
select _pb.raises('P the invitation lifetime is at most 14 days',
  $q$update screening_v2.partner_connections set invite_ttl_hours = 337 where id = _pb.id(1, 2)$q$, '23514');
select _pb.raises('P a company name with a URL character is refused',
  $q$update screening_v2.partner_connections set company_display_name = 'Acme/evil' where id = _pb.id(1, 2)$q$, '23514');
select _pb.raises('P a sealed key outside the v1 shape is refused',
  $q$update screening_v2.partner_connections set ashby_key_source = 'stored', ashby_key_fingerprint = '0a1b2c3d',
       ashby_key_ciphertext = 'plain-ashby-key' where id = _pb.id(1, 2)$q$, '23514');
select _pb.raises('P a sealed key longer than 1460 characters is refused',
  $q$update screening_v2.partner_connections set ashby_key_source = 'stored', ashby_key_fingerprint = '0a1b2c3d',
       ashby_key_ciphertext = 'v1.k1.' || repeat('A', 16) || '.' || repeat('B', 22) || '.' || repeat('C', 1420)
     where id = _pb.id(1, 2)$q$, '23514');
do $$
begin
  update screening_v2.partner_connections
     set ashby_key_source = 'stored', ashby_key_fingerprint = '0a1b2c3d', ashby_key_set_at = now(),
         ashby_key_ciphertext = 'v1.k1.' || repeat('A', 16) || '.' || repeat('B', 22) || '.' || repeat('C', 1400)
   where id = _pb.id(1, 2);
  perform _pb.assert('P a sealed key in the v1 shape is stored (the CHECK compiles and accepts it)',
    (select ashby_key_source = 'stored' and length(ashby_key_ciphertext) = 1446 from screening_v2.partner_connections where id = _pb.id(1, 2)));
  update screening_v2.partner_connections
     set ashby_key_source = 'none', ashby_key_fingerprint = null, ashby_key_set_at = null, ashby_key_ciphertext = null
   where id = _pb.id(1, 2);
  update screening_v2.partner_connections set ashby_key_source = 'home_env' where id = _pb.id(1, 1);
  update screening_v2.partner_connections set ashby_key_source = 'none' where id = _pb.id(1, 1);
  perform _pb.assert('P the home connection may use the home key', true);
end;
$$;

-- ── H. Home start ────────────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-09-05T06:00:00Z';
  res jsonb;
  cand uuid;
  v_row screening_v2.partner_assessments%rowtype;
  v_out screening_v2.partner_mail_outbox%rowtype;
  v_job screening_v2.job_queue%rowtype;
  before_candidates integer := (select count(*) from screening_v2.candidates);
begin
  cand := _pb.home_person(101);
  res := _pb.start(1, 1, _pb.app(101), _pb.id(26, 101)::text, ' Home-101@Example.invalid', c);
  perform _pb.assert('H a home start answers ok, home_link, with the linked candidate',
    res ->> 'status' = 'ok' and res ->> 'origin' = 'home_link' and (res ->> 'candidate_id')::uuid = cand
    and res ? 'assessment_id' and res ? 'outbox_id' and (res ->> 'invite_expires_at')::timestamptz = c + interval '168 hours',
    res::text);
  perform _pb.assert('H no candidates row is written (the linked one is adopted)',
    (select count(*) from screening_v2.candidates) = before_candidates + 1);
  select * into v_row from screening_v2.partner_assessments where id = (res ->> 'assessment_id')::uuid;
  perform _pb.assert('H the assessment: active, book, home_link, no link id, the normalised address, a deadline, no round',
    v_row.state = 'active' and v_row.channel = 'book' and v_row.origin = 'home_link' and v_row.invite_id is null
    and v_row.invite_generation = 1 and v_row.invite_email = 'home-101@example.invalid'
    and v_row.invite_expires_at = c + interval '168 hours' and v_row.interview_round_id is null
    and v_row.booking_id is null and v_row.candidate_id = cand and v_row.connection_id = _pb.id(1, 1)
    and v_row.created_at = c, row_to_json(v_row)::text);
  perform _pb.assert('H no round and no booking are made at start (capacity is taken at booking)',
    not exists (select 1 from screening_v2.interview_rounds r where r.candidate_id = cand)
    and not exists (select 1 from screening_v2.r1_meet_bookings b where b.candidate_id = cand));
  select * into v_out from screening_v2.partner_mail_outbox where assessment_id = v_row.id;
  perform _pb.assert('H one outbox row: invite, seq 1, pending, this connection',
    (select count(*) = 1 from screening_v2.partner_mail_outbox where assessment_id = v_row.id)
    and v_out.id = (res ->> 'outbox_id')::uuid and v_out.purpose = 'invite' and v_out.seq = 1
    and v_out.status = 'pending' and v_out.attempts = 0 and v_out.connection_id = _pb.id(1, 1)
    and v_out.sent_at is null and v_out.requested_by is null);
  select * into v_job from screening_v2.job_queue j where j.payload ->> 'outbox_id' = v_out.id::text;
  perform _pb.assert('H the mail job lands on ashby-partner-mail: kind mail, the outbox id, its dedup key, 6 attempts',
    _pb.jobs('ashby-partner-mail', 'outbox_id', v_out.id) = 1
    and v_job.name = 'ashby-partner-mail' and v_job.payload = jsonb_build_object('kind', 'mail', 'outbox_id', v_out.id)
    and v_job.dedup_key = 'ashby-partner:mail:' || v_out.id::text and v_job.max_attempts = 6
    and v_job.status = 'pending', row_to_json(v_job)::text);
  perform _pb.assert('H no update job and no job on any other partner queue at start',
    not exists (select 1 from screening_v2.job_queue j
                 where j.name in ('ashby-partner', 'ashby-partner-update') and j.payload ->> 'assessment_id' = v_row.id::text));

  -- replay and 409
  res := _pb.start(1, 1, _pb.app(101), _pb.id(26, 101)::text, ' Home-101@Example.invalid', c + interval '5 minutes');
  perform _pb.assert('H a replayed start within 10 minutes answers replay with the first id',
    res ->> 'status' = 'replay' and (res ->> 'assessment_id')::uuid = v_row.id, res::text);
  perform _pb.assert('H a replayed start writes no second outbox row and no second job',
    _pb.rows_for(_pb.app(101)) = '{"assessments": 1, "outbox": 1}'::jsonb
    and (select count(*) = 1 from screening_v2.job_queue j
          where j.name = 'ashby-partner-mail'
            and j.payload ->> 'outbox_id' in (select o.id::text from screening_v2.partner_mail_outbox o
                                                where o.assessment_id = v_row.id)));
  res := _pb.start(1, 1, _pb.app(101), _pb.id(26, 101)::text, 'home-101@example.invalid', c + interval '1 minute', 'other');
  perform _pb.assert('H another request for the same application and type is already_assessing',
    res ->> 'status' = 'already_assessing', res::text);

  -- home_not_imported
  res := _pb.start(1, 1, _pb.app(102), _pb.id(26, 102)::text, 'home-102@example.invalid', c);
  perform _pb.assert('H no link is home_not_imported', res ->> 'status' = 'home_not_imported', res::text);
  perform _pb.home_person(103);
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn' where external_application_id = _pb.app(103);
  res := _pb.start(1, 1, _pb.app(103), _pb.id(26, 103)::text, 'home-103@example.invalid', c);
  perform _pb.assert('H a terminal link is home_not_imported', res ->> 'status' = 'home_not_imported', res::text);
  insert into screening_v2.ashby_application_links (provider, external_application_id) values ('ashby', _pb.app(112));
  res := _pb.start(1, 1, _pb.app(112), _pb.id(26, 112)::text, 'home-112@example.invalid', c);
  perform _pb.assert('H a link bound to no candidate is home_not_imported', res ->> 'status' = 'home_not_imported', res::text);
  perform _pb.assert('H and nothing is written for them',
    _pb.rows_for(_pb.app(102)) = '{"assessments": 0, "outbox": 0}'::jsonb
    and _pb.rows_for(_pb.app(103)) = '{"assessments": 0, "outbox": 0}'::jsonb
    and _pb.rows_for(_pb.app(112)) = '{"assessments": 0, "outbox": 0}'::jsonb);
end;
$$;

-- Each precheck refusal (r1_meet_public_precheck, 0143) is the start's answer, with nothing written.
do $$
declare
  c timestamptz := '2045-09-05T06:00:00Z';
  res jsonb;
  cand uuid;
  committed numeric;
begin
  perform _pb.home_person(104, 2);
  res := _pb.start(1, 1, _pb.app(104), _pb.id(26, 104)::text, 'home-104@example.invalid', c);
  perform _pb.assert('H precheck: a paused job mapping is mapping_unavailable', res ->> 'status' = 'mapping_unavailable', res::text);

  cand := _pb.home_person(105);
  insert into screening_v2.data_subject_requests (id, candidate_id, request_type, request_status, requested_by)
  values (_pb.id(14, 105), cand, 'restrict', 'pending', _pb.id(9, 1));
  res := _pb.start(1, 1, _pb.app(105), _pb.id(26, 105)::text, 'home-105@example.invalid', c);
  perform _pb.assert('H precheck: a DSAR hold is dsar_hold', res ->> 'status' = 'dsar_hold', res::text);

  cand := _pb.home_person(106);
  update screening_v2.candidates set decision_use_blocked_at = c - interval '1 day' where id = cand;
  res := _pb.start(1, 1, _pb.app(106), _pb.id(26, 106)::text, 'home-106@example.invalid', c);
  perform _pb.assert('H precheck: a decision block is candidate_ineligible', res ->> 'status' = 'candidate_ineligible', res::text);

  cand := _pb.home_person(107);
  perform _pb.booking(107, cand, _pb.app(107), _pb.round(107, cand, 'invited', 'meet', c + interval '10 days'),
                      c - interval '1 day');
  res := _pb.start(1, 1, _pb.app(107), _pb.id(26, 107)::text, 'home-107@example.invalid', c);
  perform _pb.assert('H precheck: a live booking is already_booked', res ->> 'status' = 'already_booked', res::text);

  cand := _pb.home_person(108);
  perform _pb.round(108, cand, 'completed', 'browser', c - interval '30 days', 2);
  res := _pb.start(1, 1, _pb.app(108), _pb.id(26, 108)::text, 'home-108@example.invalid', c);
  perform _pb.assert('H precheck: a done R1 is r1_completed', res ->> 'status' = 'r1_completed', res::text);

  perform _pb.home_person(109);
  update screening_v2.r1_settings set enabled = false where singleton;
  res := _pb.start(1, 1, _pb.app(109), _pb.id(26, 109)::text, 'home-109@example.invalid', c);
  perform _pb.assert('H precheck: R1 off in r1_settings is disabled', res ->> 'status' = 'disabled', res::text);
  update screening_v2.r1_settings set enabled = true, paused = true where singleton;
  res := _pb.start(1, 1, _pb.app(109), _pb.id(26, 109)::text, 'home-109@example.invalid', c);
  perform _pb.assert('H precheck: R1 paused is paused', res ->> 'status' = 'paused', res::text);
  update screening_v2.r1_settings set paused = false where singleton;

  foreach res in array array[jsonb_build_object('n', 104), jsonb_build_object('n', 105), jsonb_build_object('n', 106),
                             jsonb_build_object('n', 107), jsonb_build_object('n', 108), jsonb_build_object('n', 109)] loop
    perform _pb.assert('H precheck refusal ' || (res ->> 'n') || ' wrote nothing',
      _pb.rows_for(_pb.app((res ->> 'n')::integer)) = '{"assessments": 0, "outbox": 0}'::jsonb);
  end loop;

  -- capacity is taken at booking, so a full month is not a start refusal
  committed := (screening_v2.r1_capacity_snapshot(c, 0) ->> 'r1_committed')::numeric;
  update screening_v2.r1_settings set monthly_cap_minutes = floor(committed)::integer + 1 where singleton;
  cand := _pb.home_person(110);
  perform _pb.assert('H the precheck itself says capacity_exhausted',
    screening_v2.r1_meet_public_precheck(cand, _pb.app(110), c) = '{"status": "refused", "code": "capacity_exhausted"}'::jsonb);
  res := _pb.start(1, 1, _pb.app(110), _pb.id(26, 110)::text, 'home-110@example.invalid', c);
  perform _pb.assert('H capacity_exhausted is not a start refusal', res ->> 'status' = 'ok', res::text);
  update screening_v2.r1_settings set monthly_cap_minutes = 100000 where singleton;

  -- a link whose application id is not UUID-shaped cannot be booked on /book
  insert into screening_v2.candidates (id, role_id, name, email)
  values (_pb.id(10, 111), _pb.id(2, 2), 'Home Test 111', 'home-111@example.invalid');
  insert into screening_v2.ashby_application_links
    (provider, external_application_id, external_candidate_id, candidate_id, job_mapping_id)
  values ('ashby', 'home-not-uuid-111', _pb.id(26, 111)::text, _pb.id(10, 111), _pb.id(13, 1));
  res := _pb.start(1, 1, 'home-not-uuid-111', _pb.id(26, 111)::text, 'home-111@example.invalid', c);
  perform _pb.assert('H a non-UUID home application is application_id_unbookable',
    res ->> 'status' = 'application_id_unbookable', res::text);
end;
$$;

-- ── B. Partner start ─────────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-09-06T06:00:00Z';
  res jsonb;
  first jsonb;
  v_row screening_v2.partner_assessments%rowtype;
  v_cand screening_v2.candidates%rowtype;
begin
  first := _pb.start(2, 2, _pb.app(201), 'ashby-cand-201', 'Partner.Two01@Example.invalid', c, '', true, 201);
  perform _pb.assert('B a partner start answers ok, partner origin, a new candidate',
    first ->> 'status' = 'ok' and first ->> 'origin' = 'partner', first::text);
  select * into v_row from screening_v2.partner_assessments where id = (first ->> 'assessment_id')::uuid;
  select * into v_cand from screening_v2.candidates where id = v_row.candidate_id;
  perform _pb.assert('B the candidate row is part A''s: new, ashby_partner, unowned, no phone, no consent',
    v_cand.role_id = _pb.id(2, 1) and v_cand.owner_id is null and v_cand.resume_id is null
    and v_cand.name = 'Test Candidate' and v_cand.email = 'Partner.Two01@Example.invalid'
    and v_cand.phone_e164 is null and v_cand.phone_valid = false and v_cand.status = 'new'
    and v_cand.consent_at is null and v_cand.ats_source = 'ashby_partner' and v_cand.ats_external_id = 'ashby-cand-201',
    row_to_json(v_cand)::text);
  perform _pb.assert('B the invitation: its link id, generation 1, 7 days, the normalised address',
    v_row.invite_id = _pb.id(50, 201) and v_row.invite_generation = 1
    and v_row.invite_expires_at = c + interval '168 hours' and v_row.invite_email = 'partner.two01@example.invalid'
    and v_row.channel = 'book' and v_row.origin = 'partner' and v_row.state = 'active' and v_row.interview_round_id is null);
  perform _pb.assert('B one outbox row and one mail job',
    _pb.rows_for(_pb.app(201)) = '{"assessments": 1, "outbox": 1}'::jsonb
    and _pb.jobs('ashby-partner-mail', 'outbox_id', (first ->> 'outbox_id')::uuid) = 1);
  perform _pb.assert('B R5: no India attestation is needed on /book',
    (select bool_and(not india_location_attested) from screening_v2.partner_connections where label like 'Partner B %'));

  -- guard 3, the application id, the invitation id
  insert into screening_v2.ashby_application_links (provider, external_application_id) values ('ashby', _pb.app(202));
  res := _pb.start(2, 2, _pb.app(202), 'ashby-cand-202', 'p-202@example.invalid', c);
  perform _pb.assert('B an application the custom integration holds is custom_integration_owns',
    res ->> 'status' = 'custom_integration_owns' and _pb.rows_for(_pb.app(202)) = '{"assessments": 0, "outbox": 0}'::jsonb, res::text);
  res := _pb.start(2, 2, 'partner-app-203', 'ashby-cand-203', 'p-203@example.invalid', c);
  perform _pb.assert('B a non-UUID application id is application_id_unbookable',
    res ->> 'status' = 'application_id_unbookable', res::text);
  res := screening_v2.partner_start_r1_invitation(_pb.id(1, 2), _pb.id(3, 2), _pb.app(203), 'ashby-cand-203', 'job', null,
    _pb.digest('r203'), 'Name', 'p-203@example.invalid', 'p-203@example.invalid', array[_pb.hmac('p-203@example.invalid')],
    null, true, c);
  perform _pb.assert('B a partner start without an invitation id is invalid_request', res ->> 'status' = 'invalid_request', res::text);

  -- the same address reuses the candidate; another address is a new row and the old row is untouched
  update screening_v2.partner_assessments set state = 'cancelled', cancel_code = 'cancelled_in_ashby' where id = v_row.id;
  res := _pb.start(2, 2, _pb.app(201), 'ashby-cand-201', 'partner.two01@example.invalid ', c + interval '1 hour', 'again');
  perform _pb.assert('B after a cancel, the same address reuses the candidate row',
    res ->> 'status' = 'ok' and (res ->> 'candidate_id')::uuid = v_cand.id, res::text);
  update screening_v2.partner_assessments set state = 'cancelled', cancel_code = 'cancelled_in_ashby'
   where id = (res ->> 'assessment_id')::uuid;
  res := _pb.start(2, 2, _pb.app(201), 'ashby-cand-201', 'other-201@example.invalid', c + interval '2 hours', 'third');
  perform _pb.assert('B a changed address is a new candidate row',
    res ->> 'status' = 'ok' and (res ->> 'candidate_id')::uuid <> v_cand.id, res::text);
  perform _pb.assert('B and the first candidate row is not rewritten',
    (select to_jsonb(x) from screening_v2.candidates x where x.id = v_cand.id) = to_jsonb(v_cand));
end;
$$;

-- suppression under the current and the previous key
do $$
declare
  c timestamptz := '2045-09-06T06:00:00Z';
  res jsonb;
begin
  insert into screening_v2.partner_mail_suppressions (email_hmac, reason) values (_pb.hmac('supp-204@example.invalid'), 'bounced');
  res := _pb.start(2, 2, _pb.app(204), 'ashby-cand-204', 'Supp-204@example.invalid', c);
  perform _pb.assert('B a suppressed address is email_suppressed, nothing written',
    res ->> 'status' = 'email_suppressed' and _pb.rows_for(_pb.app(204)) = '{"assessments": 0, "outbox": 0}'::jsonb, res::text);
  res := screening_v2.partner_start_r1_invitation(_pb.id(1, 2), _pb.id(3, 2), _pb.app(204), 'ashby-cand-204', 'job', null,
    _pb.digest('r204'), 'Name', 'supp-204@example.invalid', 'supp-204@example.invalid',
    array[_pb.digest('new-key:supp-204'), _pb.hmac('supp-204@example.invalid')], gen_random_uuid(), true, c);
  perform _pb.assert('B a suppression under the PREVIOUS key still refuses', res ->> 'status' = 'email_suppressed', res::text);
end;
$$;
select _pb.raises('B a suppression that is not 64 hex is refused',
  $q$insert into screening_v2.partner_mail_suppressions (email_hmac, reason) values ('someone@example.invalid', 'operator')$q$, '23514');

-- one R1 per person inside the connection
do $$
declare
  c timestamptz := '2045-09-06T06:00:00Z';
  res jsonb;
  x uuid;
begin
  res := _pb.start(2, 2, _pb.app(205), 'ashby-cand-205', 'p-205@example.invalid', c, '', true, 205);
  perform _pb.assert('B person 205: first application ok', res ->> 'status' = 'ok', res::text);
  x := (res ->> 'candidate_id')::uuid;
  perform _pb.booking(205, x, _pb.app(205), _pb.round(205, x, 'invited', 'meet', c + interval '10 days'), c + interval '1 hour');
  res := _pb.start(2, 2, _pb.app(206), 'ashby-cand-205', 'p-206@example.invalid', c + interval '2 hours');
  perform _pb.assert('B another application of a person with a live booking is already_scheduled',
    res ->> 'status' = 'already_scheduled' and _pb.rows_for(_pb.app(206)) = '{"assessments": 0, "outbox": 0}'::jsonb, res::text);

  res := _pb.start(2, 2, _pb.app(207), 'ashby-cand-207', 'p-207@example.invalid', c, '', true, 207);
  perform _pb.round(207, (res ->> 'candidate_id')::uuid, 'completed', 'browser', c - interval '1 day', 1);
  res := _pb.start(2, 2, _pb.app(208), 'ashby-cand-207', 'p-208@example.invalid', c + interval '1 hour');
  perform _pb.assert('B another application of a person with a done R1 is r1_completed', res ->> 'status' = 'r1_completed', res::text);
  res := _pb.start(2, 2, _pb.app(208), 'ASHBY-CAND-207', 'p-208@example.invalid', c + interval '1 hour');
  perform _pb.assert('B the person is matched with case ignored', res ->> 'status' = 'r1_completed', res::text);
  perform _pb.assert('B the person rule is per connection: another connection''s person does not count',
    _pb.start(3, 3, _pb.app(208), 'ashby-cand-207', 'p-208@example.invalid', '2045-09-01T06:00:00Z') ->> 'status' = 'ok');
  update screening_v2.partner_assessments set state = 'cancelled', cancel_code = 'cancelled_in_ashby'
   where connection_id = _pb.id(1, 3);
end;
$$;

-- ── Q. Caps, guard 4, inputs ─────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-09-07T06:00:00Z';
  res jsonb;
  first jsonb;
begin
  first := _pb.start(3, 3, _pb.app(301), 'ashby-cand-301', 'p-301@example.invalid', c);
  perform _pb.assert('Q open 1 of 2', first ->> 'status' = 'ok', first::text);
  perform _pb.assert('Q open 2 of 2', _pb.start(3, 3, _pb.app(302), 'ashby-cand-302', 'p-302@example.invalid', c, '', true, 302) ->> 'status' = 'ok');
  res := _pb.start(3, 3, _pb.app(303), 'ashby-cand-303', 'p-303@example.invalid', c);
  perform _pb.assert('Q an unbooked invitation counts as open: the third is live_cap_reached, nothing written',
    res ->> 'status' = 'live_cap_reached' and _pb.rows_for(_pb.app(303)) = '{"assessments": 0, "outbox": 0}'::jsonb, res::text);
  res := _pb.start(3, 3, _pb.app(303), 'ashby-cand-303', 'p-303@example.invalid', c, '', false);
  perform _pb.assert('Q order: the live cap is reported before R1 being off', res ->> 'status' = 'live_cap_reached', res::text);

  -- an expired invitation frees its place
  update screening_v2.partner_assessments set invite_expires_at = c - interval '1 minute'
   where id = (first ->> 'assessment_id')::uuid;
  res := _pb.start(3, 3, _pb.app(303), 'ashby-cand-303', 'p-303@example.invalid', c, '', true, 303);
  perform _pb.assert('Q an expired invitation no longer counts: start 3 of the day is ok', res ->> 'status' = 'ok', res::text);
  res := _pb.start(3, 3, _pb.app(304), 'ashby-cand-304', 'p-304@example.invalid', c);
  perform _pb.assert('Q the fourth start of the IST day is daily_cap_reached (before the live cap)',
    res ->> 'status' = 'daily_cap_reached', res::text);

  -- guard 4: the next start of the expired invitation's application settles it and goes on
  c := '2045-09-07T18:30:00Z';   -- next IST day
  update screening_v2.partner_connections set max_live_assessments = 10 where id = _pb.id(1, 3);
  res := _pb.start(3, 3, _pb.app(301), 'ashby-cand-301', 'p-301@example.invalid', c);
  perform _pb.assert('Q the same request after the invitation expired is a new assessment, not a replay or 409',
    res ->> 'status' = 'ok' and res ->> 'assessment_id' <> first ->> 'assessment_id', res::text);
  perform _pb.assert('Q the expired row is settled cancelled / invite_expired',
    (select state = 'cancelled' and cancel_code = 'invite_expired' and updated_at = c
       from screening_v2.partner_assessments where id = (first ->> 'assessment_id')::uuid));
  res := _pb.start(3, 3, _pb.app(305), 'ashby-cand-305', 'p-305@example.invalid', c, '', false);
  perform _pb.assert('Q R1_ENABLED off is r1_unavailable', res ->> 'status' = 'r1_unavailable', res::text);
  update screening_v2.partner_connections set status = 'suspended' where id = _pb.id(1, 3);
  res := _pb.start(3, 3, _pb.app(305), 'ashby-cand-305', 'p-305@example.invalid', c);
  perform _pb.assert('Q a suspended connection is connection_inactive', res ->> 'status' = 'connection_inactive', res::text);
  update screening_v2.partner_connections set status = 'active' where id = _pb.id(1, 3);
  res := _pb.start(3, 2, _pb.app(305), 'ashby-cand-305', 'p-305@example.invalid', c);
  perform _pb.assert('Q another connection''s type is type_unavailable', res ->> 'status' = 'type_unavailable', res::text);

  -- inputs
  res := screening_v2.partner_start_r1_invitation(_pb.id(1, 3), _pb.id(3, 3), _pb.app(305), 'c', 'job', null,
    _pb.digest('r'), 'Name', 'p-305@example.invalid', 'P-305@example.invalid', array[_pb.hmac('x')], gen_random_uuid(), true, c);
  perform _pb.assert('Q an invitation address with upper case is invalid_request', res ->> 'status' = 'invalid_request', res::text);
  res := screening_v2.partner_start_r1_invitation(_pb.id(1, 3), _pb.id(3, 3), _pb.app(305), 'c', 'job', null,
    _pb.digest('r'), 'Name', 'p-305@example.invalid', ' p-305@example.invalid', array[_pb.hmac('x')], gen_random_uuid(), true, c);
  perform _pb.assert('Q an untrimmed invitation address is invalid_request', res ->> 'status' = 'invalid_request', res::text);
  res := screening_v2.partner_start_r1_invitation(_pb.id(1, 3), _pb.id(3, 3), _pb.app(305), 'c', 'job', null,
    _pb.digest('r'), 'Name', 'p-305@example.invalid', 'p-305@example.invalid', array[]::text[], gen_random_uuid(), true, c);
  -- Since 0211 an empty array is well formed (the 'ashby' mode sends none); on a 'hiku' connection it
  -- is mail_unavailable and writes nothing (ashby_partner_s3b_assert.sql covers both modes).
  perform _pb.assert('Q no suppression key on a hiku connection is mail_unavailable (0211), nothing written',
    res ->> 'status' = 'mail_unavailable' and _pb.rows_for(_pb.app(305)) = '{"assessments": 0, "outbox": 0}'::jsonb, res::text);
  res := screening_v2.partner_start_r1_invitation(_pb.id(1, 3), _pb.id(3, 3), _pb.app(305), 'c', 'job', null,
    _pb.digest('r'), 'Name', 'p-305@example.invalid', 'p-305@example.invalid',
    array[_pb.hmac('x'), _pb.hmac('y'), _pb.hmac('z')], gen_random_uuid(), true, c);
  perform _pb.assert('Q three suppression keys are invalid_request', res ->> 'status' = 'invalid_request', res::text);
  res := screening_v2.partner_start_r1_invitation(_pb.id(1, 3), _pb.id(3, 3), _pb.app(305), 'c', 'job', null,
    _pb.digest('r'), 'Name', 'p-305@example.invalid', 'p-305@example.invalid', array['not-hex'], gen_random_uuid(), true, c);
  perform _pb.assert('Q a suppression key that is not 64 hex is invalid_request', res ->> 'status' = 'invalid_request', res::text);
  perform _pb.assert('Q nothing was written for the refused inputs', _pb.rows_for(_pb.app(305)) = '{"assessments": 0, "outbox": 0}'::jsonb);
end;
$$;
select _pb.raises('Q a book row needs its address',
  $q$update screening_v2.partner_assessments set invite_email = null where external_application_id = $q$ || quote_literal(_pb.app(302)), '23514');
select _pb.raises('Q a partner book row needs its link id',
  $q$update screening_v2.partner_assessments set invite_id = null where external_application_id = $q$ || quote_literal(_pb.app(302)), '23514');
select _pb.raises('Q a home row never has a link id',
  $q$update screening_v2.partner_assessments set invite_id = gen_random_uuid() where external_application_id = $q$ || quote_literal(_pb.app(101)), '23514');
select _pb.raises('Q a stored address is never upper case',
  $q$update screening_v2.partner_assessments set invite_email = 'P-302@example.invalid' where external_application_id = $q$ || quote_literal(_pb.app(302)), '23514');
select _pb.raises('Q a link id belongs to one invitation',
  $q$update screening_v2.partner_assessments set invite_id = $q$ || quote_literal(_pb.id(50, 302)) || $q$ where external_application_id = $q$ || quote_literal(_pb.app(303)), '23505');
select _pb.raises('Q the generation stays within 1..9',
  $q$update screening_v2.partner_assessments set invite_generation = 10 where external_application_id = $q$ || quote_literal(_pb.app(302)), '23514');

-- ── O. Outbox rules ──────────────────────────────────────────────────────────────────────────
select _pb.raises('O a second invite mail for one assessment is refused',
  $q$insert into screening_v2.partner_mail_outbox (connection_id, assessment_id, purpose, seq)
     select a.connection_id, a.id, 'invite', 1 from screening_v2.partner_assessments a
      where a.external_application_id = $q$ || quote_literal(_pb.app(302)), '23505');
select _pb.raises('O a resend is never seq 1',
  $q$insert into screening_v2.partner_mail_outbox (connection_id, assessment_id, purpose, seq)
     select a.connection_id, a.id, 'resend', 1 from screening_v2.partner_assessments a
      where a.external_application_id = $q$ || quote_literal(_pb.app(303)), '23514');
select _pb.raises('O an invite is always seq 1',
  $q$insert into screening_v2.partner_mail_outbox (connection_id, assessment_id, purpose, seq)
     select a.connection_id, a.id, 'invite', 2 from screening_v2.partner_assessments a
      where a.external_application_id = $q$ || quote_literal(_pb.app(302)), '23514');
select _pb.raises('O at most 4 mails per assessment',
  $q$insert into screening_v2.partner_mail_outbox (connection_id, assessment_id, purpose, seq)
     select a.connection_id, a.id, 'resend', 5 from screening_v2.partner_assessments a
      where a.external_application_id = $q$ || quote_literal(_pb.app(302)), '23514');
select _pb.raises('O sent needs sent_at',
  $q$update screening_v2.partner_mail_outbox o set status = 'sent'
      from screening_v2.partner_assessments a
     where a.id = o.assessment_id and a.external_application_id = $q$ || quote_literal(_pb.app(302)), '23514');

-- ── M. Mail claim and settle ─────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-09-05T07:00:00Z';
  res jsonb;
  home_a uuid := (select id from screening_v2.partner_assessments where external_application_id = _pb.app(101));
  home_o uuid := (select id from screening_v2.partner_mail_outbox o where o.assessment_id =
                    (select id from screening_v2.partner_assessments where external_application_id = _pb.app(101)));
  closed_o uuid := (select o.id from screening_v2.partner_mail_outbox o
                      join screening_v2.partner_assessments a on a.id = o.assessment_id
                     where a.invite_id = _pb.id(50, 201));
  crash_o uuid := (select o.id from screening_v2.partner_mail_outbox o
                     join screening_v2.partner_assessments a on a.id = o.assessment_id
                    where a.external_application_id = _pb.app(201) and a.state = 'active');
begin
  res := screening_v2.partner_mail_claim(closed_o, c);
  perform _pb.assert('M a mail of a cancelled assessment is skipped',
    res ->> 'status' = 'skipped' and (select status = 'skipped' from screening_v2.partner_mail_outbox where id = closed_o), res::text);

  res := screening_v2.partner_mail_claim(home_o, c);
  perform _pb.assert('M claim: ok, sending, attempt 1, ids and counts only',
    res ->> 'status' = 'ok' and (res ->> 'assessment_id')::uuid = home_a and res ->> 'purpose' = 'invite'
    and (res ->> 'attempts')::integer = 1 and (res ->> 'address_sent_24h')::integer = 0
    and res ->> 'origin' = 'home_link' and res::text not like '%@%'
    and (select status = 'sending' and attempts = 1 from screening_v2.partner_mail_outbox where id = home_o), res::text);
  res := screening_v2.partner_mail_settle(home_o, 'sent', null, null, 'msg-1', c);
  perform _pb.assert('M settle sent without a provider is invalid_request', res ->> 'status' = 'invalid_request', res::text);
  res := screening_v2.partner_mail_settle(home_o, 'failed', null, 'fake', null, c);
  perform _pb.assert('M settle failed without a code is invalid_request', res ->> 'status' = 'invalid_request', res::text);
  res := screening_v2.partner_mail_settle(home_o, 'pending', null, null, null, c);
  perform _pb.assert('M settle back to pending is invalid_request', res ->> 'status' = 'invalid_request', res::text);
  res := screening_v2.partner_mail_settle(home_o, 'sent', null, 'fake', 'fake-msg-0001', c + interval '1 minute');
  perform _pb.assert('M settle sent: ok, sent_at, provider and message id stored',
    res ->> 'status' = 'ok'
    and (select status = 'sent' and sent_at = c + interval '1 minute' and provider = 'fake'
                and provider_message_id = 'fake-msg-0001' and failure_code is null
           from screening_v2.partner_mail_outbox where id = home_o), res::text);
  perform _pb.assert('M settle queues ONE update job on ashby-partner-update with the design dedup key',
    _pb.jobs('ashby-partner-update', 'assessment_id', home_a) = 1
    and exists (select 1 from screening_v2.job_queue j
                 where j.name = 'ashby-partner-update' and j.dedup_key = 'ashby-partner:update:' || home_a::text
                   and j.payload = jsonb_build_object('kind', 'update', 'assessment_id', home_a) and j.max_attempts = 8));
  res := screening_v2.partner_mail_settle(home_o, 'failed', 'provider_rejected', 'fake', null, c);
  perform _pb.assert('M a settled mail cannot be settled again', res ->> 'status' = 'not_sending', res::text);
  res := screening_v2.partner_mail_claim(home_o, c);
  perform _pb.assert('M a settled mail cannot be claimed again', res ->> 'status' = 'already_settled', res::text);

  -- crash resume within 20 h; outcome_unknown after it
  c := '2045-09-06T09:00:00Z';
  res := screening_v2.partner_mail_claim(crash_o, c);
  perform _pb.assert('M claim of an open partner mail', res ->> 'status' = 'ok' and res ->> 'origin' = 'partner', res::text);
  res := screening_v2.partner_mail_claim(crash_o, c + interval '1 hour');
  perform _pb.assert('M a crashed send younger than 20 h is claimed again (attempt 2)',
    res ->> 'status' = 'ok' and (res ->> 'attempts')::integer = 2, res::text);
  res := screening_v2.partner_mail_claim(crash_o, c + interval '22 hours');
  perform _pb.assert('M a send older than 20 h is never re-sent: failed outcome_unknown',
    res ->> 'status' = 'outcome_unknown'
    and (select status = 'failed' and failure_code = 'outcome_unknown' from screening_v2.partner_mail_outbox where id = crash_o), res::text);
  res := screening_v2.partner_mail_claim(gen_random_uuid(), c);
  perform _pb.assert('M an unknown outbox id is not_found', res ->> 'status' = 'not_found', res::text);
end;
$$;

-- ── R. Resend ────────────────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-09-05T08:00:00Z';
  res jsonb;
  home_a uuid := (select id from screening_v2.partner_assessments where external_application_id = _pb.app(101));
  part_a uuid := (select id from screening_v2.partner_assessments where invite_id = _pb.id(50, 302));
  o uuid;
  n integer;
begin
  res := screening_v2.partner_mail_resend(home_a, _pb.id(9, 1), false, c);
  perform _pb.assert('R a resend: ok, seq 2, purpose resend, requested_by, one mail job',
    res ->> 'status' = 'ok'
    and (select seq = 2 and purpose = 'resend' and requested_by = _pb.id(9, 1) and status = 'pending'
           from screening_v2.partner_mail_outbox where id = (res ->> 'outbox_id')::uuid)
    and _pb.jobs('ashby-partner-mail', 'outbox_id', (res ->> 'outbox_id')::uuid) = 1, res::text);
  o := (res ->> 'outbox_id')::uuid;
  res := screening_v2.partner_mail_resend(home_a, _pb.id(9, 1), false, c);
  perform _pb.assert('R a resend while a mail is pending is mail_in_flight', res ->> 'status' = 'mail_in_flight', res::text);
  res := screening_v2.partner_mail_claim(o, c);
  perform _pb.assert('R the per-address count sees the first mail', (res ->> 'address_sent_24h')::integer = 1, res::text);
  perform screening_v2.partner_mail_settle(o, 'failed', 'provider_rejected', 'fake', null, c);
  res := screening_v2.partner_mail_resend(home_a, _pb.id(9, 1), true, c);
  perform _pb.assert('R a home invitation has no link to rotate', res ->> 'status' = 'rotate_unavailable', res::text);
  for n in 3..4 loop
    res := screening_v2.partner_mail_resend(home_a, _pb.id(9, 1), false, c);
    perform _pb.assert('R resend ' || n, res ->> 'status' = 'ok', res::text);
    perform screening_v2.partner_mail_claim((res ->> 'outbox_id')::uuid, c);
    perform screening_v2.partner_mail_settle((res ->> 'outbox_id')::uuid, 'failed', 'provider_rejected', 'fake', null, c);
  end loop;
  res := screening_v2.partner_mail_resend(home_a, _pb.id(9, 1), false, c);
  perform _pb.assert('R a fifth mail is mail_limit_reached', res ->> 'status' = 'mail_limit_reached', res::text);

  -- rotate: the old link stops working
  c := '2045-09-07T07:00:00Z';
  perform _pb.assert('R before the rotation the link of generation 1 matches',
    screening_v2.partner_r1_invitation_match(_pb.id(50, 302), 1, 'p-302@example.invalid', c) ->> 'status' = 'ok');
  o := (select id from screening_v2.partner_mail_outbox where assessment_id = part_a and seq = 1);
  perform screening_v2.partner_mail_claim(o, c);
  perform screening_v2.partner_mail_settle(o, 'sent', null, 'fake', 'fake-msg-0302', c);
  res := screening_v2.partner_mail_resend(part_a, _pb.id(9, 1), true, c);
  perform _pb.assert('R rotate: ok, generation 2', res ->> 'status' = 'ok' and (res ->> 'invite_generation')::integer = 2
    and (select invite_generation = 2 from screening_v2.partner_assessments where id = part_a), res::text);
  perform _pb.assert('R after the rotation the old link is not_found and the new one matches',
    screening_v2.partner_r1_invitation_match(_pb.id(50, 302), 1, 'p-302@example.invalid', c) ->> 'status' = 'not_found'
    and screening_v2.partner_r1_invitation_match(_pb.id(50, 302), 2, 'p-302@example.invalid', c) ->> 'status' = 'ok');

  res := screening_v2.partner_mail_resend((select id from screening_v2.partner_assessments where invite_id = _pb.id(50, 201)),
                                          _pb.id(9, 1), false, c);
  perform _pb.assert('R a closed assessment cannot be resent', res ->> 'status' = 'assessment_closed', res::text);
  res := screening_v2.partner_mail_resend(gen_random_uuid(), _pb.id(9, 1), false, c);
  perform _pb.assert('R an unknown assessment is not_found', res ->> 'status' = 'not_found', res::text);
  res := screening_v2.partner_mail_resend(part_a, null, false, c);
  perform _pb.assert('R a resend without the operator is invalid_request', res ->> 'status' = 'invalid_request', res::text);
end;
$$;

-- ── I. Invitation match and partner_r1_bookable ──────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-09-06T06:00:00Z';
  res jsonb;
  a uuid;
  x uuid;
  home_cand uuid := _pb.id(10, 101);
begin
  res := _pb.start(2, 2, _pb.app(209), 'ashby-cand-209', 'Match-209@example.invalid', c, '', true, 209);
  a := (res ->> 'assessment_id')::uuid;
  x := (res ->> 'candidate_id')::uuid;
  res := screening_v2.partner_r1_invitation_match(_pb.id(50, 209), 1, 'match-209@example.invalid', c + interval '1 hour');
  perform _pb.assert('I the invited address with the right generation matches: the candidate and the application',
    res = jsonb_build_object('status', 'ok', 'candidate_id', x, 'application_id', _pb.app(209)), res::text);
  perform _pb.assert('I a wrong generation is not_found',
    screening_v2.partner_r1_invitation_match(_pb.id(50, 209), 2, 'match-209@example.invalid', c) = '{"status": "not_found"}'::jsonb);
  perform _pb.assert('I another address is not_found',
    screening_v2.partner_r1_invitation_match(_pb.id(50, 209), 1, 'match-210@example.invalid', c) = '{"status": "not_found"}'::jsonb);
  perform _pb.assert('I the address before normalisation is not_found (the API normalises)',
    screening_v2.partner_r1_invitation_match(_pb.id(50, 209), 1, 'Match-209@example.invalid', c) = '{"status": "not_found"}'::jsonb);
  perform _pb.assert('I an unknown invitation is not_found',
    screening_v2.partner_r1_invitation_match(gen_random_uuid(), 1, 'match-209@example.invalid', c) = '{"status": "not_found"}'::jsonb);
  perform _pb.assert('I a generation outside 1..9 is invalid_request',
    screening_v2.partner_r1_invitation_match(_pb.id(50, 209), 0, 'match-209@example.invalid', c) = '{"status": "invalid_request"}'::jsonb);
  perform _pb.assert('I after the deadline the invitation is not_found',
    screening_v2.partner_r1_invitation_match(_pb.id(50, 209), 1, 'match-209@example.invalid', c + interval '169 hours')
      = '{"status": "not_found"}'::jsonb);
  perform _pb.assert('I bookable: open invitation true, case of the application ignored, other application false',
    screening_v2.partner_r1_bookable(x, _pb.app(209), c)
    and screening_v2.partner_r1_bookable(x, upper(_pb.app(209)), c)
    and not screening_v2.partner_r1_bookable(x, _pb.app(208), c)
    and not screening_v2.partner_r1_bookable(x, _pb.app(209), c + interval '169 hours'));
  perform _pb.assert('I bookable is false for a home candidate (home_link origin)',
    not screening_v2.partner_r1_bookable(home_cand, _pb.app(101), '2045-09-05T07:00:00Z'));
  perform _pb.assert('I bookable is false with any null argument',
    not screening_v2.partner_r1_bookable(null, _pb.app(209), c) and not screening_v2.partner_r1_bookable(x, null, c)
    and not screening_v2.partner_r1_bookable(x, _pb.app(209), null));

  -- the candidate books
  perform _pb.booking(209, x, _pb.app(209), _pb.round(209, x, 'invited', 'meet', c + interval '30 days'), c + interval '2 hours');
  perform _pb.assert('I with a live booking the match answers already_booked',
    screening_v2.partner_r1_invitation_match(_pb.id(50, 209), 1, 'match-209@example.invalid', c + interval '3 hours')
      = '{"status": "already_booked"}'::jsonb);
  perform _pb.assert('I bookable is TRUE for an expired invitation that has a live booking',
    screening_v2.partner_r1_bookable(x, _pb.app(209), c + interval '200 hours'));
  perform _pb.assert('I and the match after the deadline is already_booked, not not_found',
    screening_v2.partner_r1_invitation_match(_pb.id(50, 209), 1, 'match-209@example.invalid', c + interval '200 hours')
      = '{"status": "already_booked"}'::jsonb);
end;
$$;

-- ── C. Reconcile (R4) ────────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-09-06T09:00:00Z';
  res jsonb;
  a uuid := (select id from screening_v2.partner_assessments where invite_id = _pb.id(50, 209));
  a205 uuid := (select id from screening_v2.partner_assessments where invite_id = _pb.id(50, 205));
  digest1 text;
begin
  perform _pb.assert('C before the pass nothing is linked and no update job exists for the booked invitation',
    (select booking_id is null and interview_round_id is null and reconcile_digest is null
       from screening_v2.partner_assessments where id = a)
    and _pb.jobs('ashby-partner-update', 'assessment_id', a) = 0);
  res := screening_v2.partner_reconcile_book_assessments(c, 200);
  perform _pb.assert('C the pass answers counts only', res ->> 'status' = 'ok' and res ?& array['scanned', 'linked', 'queued']
    and (res ->> 'queued')::integer >= 2 and (res ->> 'linked')::integer >= 2, res::text);
  perform _pb.assert('C the booking and its round are linked',
    (select booking_id = _pb.id(40, 209) and interview_round_id = _pb.id(11, 209) and reconcile_digest ~ '^[a-f0-9]{64}$'
       from screening_v2.partner_assessments where id = a)
    and (select booking_id = _pb.id(40, 205) and interview_round_id = _pb.id(11, 205)
           from screening_v2.partner_assessments where id = a205));
  perform _pb.assert('C exactly one update job per booked assessment, on ashby-partner-update',
    _pb.jobs('ashby-partner-update', 'assessment_id', a) = 1 and _pb.jobs('ashby-partner-update', 'assessment_id', a205) = 1
    and exists (select 1 from screening_v2.job_queue j where j.dedup_key = 'ashby-partner:update:' || a::text and j.status = 'pending'));
  perform _pb.assert('C an unbooked invitation is not touched and gets no job',
    (select booking_id is null and reconcile_digest is null from screening_v2.partner_assessments where invite_id = _pb.id(50, 303))
    and _pb.jobs('ashby-partner-update', 'assessment_id', (select id from screening_v2.partner_assessments where invite_id = _pb.id(50, 303))) = 0);
  digest1 := (select reconcile_digest from screening_v2.partner_assessments where id = a);

  res := screening_v2.partner_reconcile_book_assessments(c + interval '1 minute', 200);
  perform _pb.assert('C a second pass with nothing changed is a no-op',
    (res ->> 'queued')::integer = 0 and (res ->> 'linked')::integer = 0
    and _pb.jobs('ashby-partner-update', 'assessment_id', a) = 1, res::text);

  -- the candidate cancels the booking on the manage page
  update screening_v2.r1_meet_bookings set status = 'cancelled', reason = 'candidate_cancelled', updated_at = c
   where id = _pb.id(40, 209);
  res := screening_v2.partner_reconcile_book_assessments(c + interval '2 minutes', 200);
  perform _pb.assert('C a changed booking is seen again, and the pending job is not doubled',
    (res ->> 'queued')::integer = 1 and (res ->> 'linked')::integer = 0
    and (select reconcile_digest <> digest1 from screening_v2.partner_assessments where id = a)
    and _pb.jobs('ashby-partner-update', 'assessment_id', a) = 1, res::text);
  perform _pb.assert('C invalid limits are invalid_request',
    screening_v2.partner_reconcile_book_assessments(c, 0) = '{"status": "invalid_request"}'::jsonb
    and screening_v2.partner_reconcile_book_assessments(null, 10) = '{"status": "invalid_request"}'::jsonb);
end;
$$;

-- bookable after the booking was cancelled; a cancelled assessment
do $$
declare
  c timestamptz := '2045-09-06T06:00:00Z';
  x uuid := (select candidate_id from screening_v2.partner_assessments where invite_id = _pb.id(50, 209));
begin
  perform _pb.assert('I bookable is FALSE for an expired invitation whose booking was cancelled',
    not screening_v2.partner_r1_bookable(x, _pb.app(209), c + interval '200 hours'));
  perform _pb.assert('I before the deadline a cancelled booking leaves the invitation bookable again (match ok)',
    screening_v2.partner_r1_bookable(x, _pb.app(209), c + interval '4 hours')
    and screening_v2.partner_r1_invitation_match(_pb.id(50, 209), 1, 'match-209@example.invalid', c + interval '4 hours') ->> 'status' = 'ok');
  perform _pb.assert('I a cancelled assessment is never bookable and never matches',
    not screening_v2.partner_r1_bookable((select candidate_id from screening_v2.partner_assessments where invite_id = _pb.id(50, 201)),
                                         _pb.app(201), c)
    and screening_v2.partner_r1_invitation_match(_pb.id(50, 201), 1, 'partner.two01@example.invalid', c) = '{"status": "not_found"}'::jsonb);
end;
$$;

-- ── V. The view ──────────────────────────────────────────────────────────────────────────────
do $$
declare
  a uuid := (select id from screening_v2.partner_assessments where invite_id = _pb.id(50, 205));
  res jsonb;
begin
  res := screening_v2.partner_assessment_view(_pb.id(1, 2), a);
  perform _pb.assert('V the view: assessment, connection, mail, booking, round in one read',
    res ->> 'status' = 'ok' and res -> 'assessment' ->> 'channel' = 'book' and res -> 'assessment' ->> 'origin' = 'partner'
    and res -> 'booking' ->> 'status' = 'pending' and (res -> 'booking' ->> 'id')::uuid = _pb.id(40, 205)
    and res -> 'round' ->> 'status' = 'invited' and res -> 'connection' ->> 'ashby_key_source' = 'none'
    and res -> 'mail' ->> 'status' = 'pending' and res ? 'verdict' and res ? 'decision_use_blocked_at', res::text);
  perform _pb.assert('V the view carries no address, name or link',
    res::text not like '%@%' and res::text not like '%Test Candidate%' and res::text not like '%meet.google%', res::text);
  perform _pb.assert('V the view is scoped to the connection',
    screening_v2.partner_assessment_view(_pb.id(1, 3), a) = '{"status": "not_found"}'::jsonb
    and screening_v2.partner_assessment_view(_pb.id(1, 2), null) = '{"status": "invalid_request"}'::jsonb);
end;
$$;

-- ── E. Expiry ────────────────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-09-16T00:00:00Z';   -- after every 7-day deadline above
  res jsonb;
  a205 uuid := (select id from screening_v2.partner_assessments where invite_id = _pb.id(50, 205));
  a209 uuid := (select id from screening_v2.partner_assessments where invite_id = _pb.id(50, 209));
  home_a uuid := (select id from screening_v2.partner_assessments where external_application_id = _pb.app(101));
  open_before integer;
begin
  open_before := (select count(*) from screening_v2.partner_assessments
                   where channel = 'book' and state = 'active' and connection_id in (_pb.id(1, 1), _pb.id(1, 2), _pb.id(1, 3)));
  res := screening_v2.partner_expire_invitations(c, 100);
  perform _pb.assert('E the pass closes every unused invitation and keeps the booked one',
    res ->> 'status' = 'ok' and (res ->> 'closed')::integer = open_before - 1
    and (select state = 'active' from screening_v2.partner_assessments where id = a205), res::text);
  perform _pb.assert('E an expired invitation whose booking was cancelled is closed invite_expired',
    (select state = 'cancelled' and cancel_code = 'invite_expired' and updated_at = c
       from screening_v2.partner_assessments where id = a209));
  perform _pb.assert('E the home invitation expires too (it frees the caps, R8)',
    (select state = 'cancelled' and cancel_code = 'invite_expired' from screening_v2.partner_assessments where id = home_a));
  perform _pb.assert('E one update job per closed invitation (pending jobs are not doubled)',
    _pb.jobs('ashby-partner-update', 'assessment_id', a209) = 1 and _pb.jobs('ashby-partner-update', 'assessment_id', home_a) = 1);
  res := screening_v2.partner_expire_invitations(c + interval '1 minute', 100);
  perform _pb.assert('E a second pass closes nothing', (res ->> 'closed')::integer = 0, res::text);
  perform _pb.assert('E a bad limit is invalid_request',
    screening_v2.partner_expire_invitations(c, 0) = '{"status": "invalid_request"}'::jsonb);
end;
$$;

-- ── K. Person check ──────────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-09-06T12:00:00Z';
  a_cand uuid := (select candidate_id from screening_v2.partner_assessments where invite_id = _pb.id(50, 201));
  b_cand uuid := (select a.candidate_id from screening_v2.partner_assessments a
                    where a.external_application_id = _pb.app(201) and a.candidate_id <> a_cand limit 1);
begin
  perform _pb.assert('K fixture: one Ashby person, two partner candidate rows', a_cand is not null and b_cand is not null);
  perform _pb.assert('K a null candidate is invalid_request',
    screening_v2.partner_r1_person_check(null, c) = '{"status": "invalid_request", "field": "candidate_id"}'::jsonb);
  perform _pb.assert('K a candidate without a partner assessment is application_unknown',
    screening_v2.partner_r1_person_check(_pb.id(10, 101), c) = '{"status": "refused", "code": "application_unknown"}'::jsonb);
  perform _pb.assert('K nothing on the person is eligible',
    screening_v2.partner_r1_person_check(a_cand, c) = '{"status": "eligible"}'::jsonb);
  perform _pb.round(2011, b_cand, 'invited', 'meet', c + interval '5 days');
  perform _pb.assert('K a live round on another row of the person is already_booked',
    screening_v2.partner_r1_person_check(a_cand, c) = '{"status": "refused", "code": "already_booked"}'::jsonb);
  perform _pb.assert('K the candidate''s own round is left to r1_meet_public_refusal (eligible here)',
    screening_v2.partner_r1_person_check(b_cand, c) = '{"status": "eligible"}'::jsonb);
  update screening_v2.interview_rounds set status = 'completed' where id = _pb.id(11, 2011);
  perform _pb.assert('K a done R1 on another row of the person is r1_completed',
    screening_v2.partner_r1_person_check(a_cand, c) = '{"status": "refused", "code": "r1_completed"}'::jsonb);
  update screening_v2.candidates set decision_use_blocked_at = c where id = b_cand;
  perform _pb.assert('K a decision block anywhere on the person is candidate_ineligible',
    screening_v2.partner_r1_person_check(a_cand, c) = '{"status": "refused", "code": "candidate_ineligible"}'::jsonb);
  insert into screening_v2.data_subject_requests (id, candidate_id, request_type, request_status, requested_by)
  values (_pb.id(14, 201), b_cand, 'delete', 'pending', _pb.id(9, 1));
  perform _pb.assert('K a DSAR hold anywhere on the person is dsar_hold (checked first)',
    screening_v2.partner_r1_person_check(a_cand, c) = '{"status": "refused", "code": "dsar_hold"}'::jsonb);
end;
$$;

-- ── D. Erasure (R1) ──────────────────────────────────────────────────────────────────────────
do $$
declare
  x uuid := (select candidate_id from screening_v2.partner_assessments where invite_id = _pb.id(50, 209));
  a uuid := (select id from screening_v2.partner_assessments where invite_id = _pb.id(50, 209));
  a205 uuid := (select id from screening_v2.partner_assessments where invite_id = _pb.id(50, 205));
begin
  perform _pb.assert('D fixture: the candidate has an assessment, outbox rows, a round and a booking',
    exists (select 1 from screening_v2.partner_mail_outbox where assessment_id = a)
    and exists (select 1 from screening_v2.interview_rounds where candidate_id = x)
    and exists (select 1 from screening_v2.r1_meet_bookings where candidate_id = x)
    and (select interview_round_id is not null from screening_v2.partner_assessments where id = a));
  delete from screening_v2.candidates where id = x;
  perform _pb.assert('D deleting the candidate succeeds and removes its assessment, outbox rows, round and booking',
    not exists (select 1 from screening_v2.candidates where id = x)
    and not exists (select 1 from screening_v2.partner_assessments where id = a)
    and not exists (select 1 from screening_v2.partner_mail_outbox where assessment_id = a)
    and not exists (select 1 from screening_v2.interview_rounds where candidate_id = x)
    and not exists (select 1 from screening_v2.r1_meet_bookings where candidate_id = x));
  delete from screening_v2.interview_rounds where id = _pb.id(11, 205);
  perform _pb.assert('D deleting a round removes the partner row that points at it (the erasure''s assessments delete)',
    not exists (select 1 from screening_v2.partner_assessments where id = a205)
    and not exists (select 1 from screening_v2.partner_mail_outbox where assessment_id = a205));
end;
$$;

-- ── F. Reconcile is a round-robin (no starvation) ────────────────────────────────────────────
-- January 2046: every earlier /book row is closed and last changed months before, so only the
-- five invitations made here are open or changed within 48 hours.
do $$
declare
  t timestamptz := '2046-01-10T06:00:00Z';
  res jsonb;
  n integer;
  ids uuid[];
  x uuid;
begin
  for n in 401..405 loop
    res := _pb.start(2, 2, _pb.app(n), 'ashby-cand-' || n, 'rr-' || n || '@example.invalid', t, '', true, n);
    perform _pb.assert('F open invitation ' || n, res ->> 'status' = 'ok', res::text);
  end loop;
  ids := array(select id from screening_v2.partner_assessments where invite_id between _pb.id(50, 401) and _pb.id(50, 405));
  perform _pb.assert('F fixture: five open invitations, never reconciled, and the only rows the pass can see',
    cardinality(ids) = 5
    and (select count(*) = 5 from screening_v2.partner_assessments a
          where a.channel = 'book'
            and (a.state in ('starting', 'active') or a.updated_at >= t + interval '1 minute' - interval '48 hours'))
    and (select bool_and(reconciled_at is null and updated_at = t) from screening_v2.partner_assessments where id = any (ids)));

  res := screening_v2.partner_reconcile_book_assessments(t + interval '1 minute', 2);
  perform _pb.assert('F run 1 with a limit of 2 scans 2 and queues nothing (no booking)',
    res = '{"status": "ok", "scanned": 2, "linked": 0, "queued": 0}'::jsonb, res::text);
  res := screening_v2.partner_reconcile_book_assessments(t + interval '2 minutes', 2);
  perform _pb.assert('F run 2 scans 2 OTHER invitations (none twice before all were seen once)',
    (res ->> 'scanned')::integer = 2
    and (select count(*) = 4 from screening_v2.partner_assessments where id = any (ids) and reconciled_at is not null)
    and (select count(*) = 2 from screening_v2.partner_assessments where id = any (ids) and reconciled_at = t + interval '1 minute')
    and (select count(*) = 2 from screening_v2.partner_assessments where id = any (ids) and reconciled_at = t + interval '2 minutes'),
    res::text);
  res := screening_v2.partner_reconcile_book_assessments(t + interval '3 minutes', 2);
  perform _pb.assert('F run 3 reaches the fifth invitation, then the least recently reconciled one',
    (res ->> 'scanned')::integer = 2
    and (select bool_and(reconciled_at is not null) from screening_v2.partner_assessments where id = any (ids))
    and (select count(*) = 1 from screening_v2.partner_assessments where id = any (ids) and reconciled_at = t + interval '1 minute')
    and (select count(*) = 2 from screening_v2.partner_assessments where id = any (ids) and reconciled_at = t + interval '3 minutes'),
    res::text);
  perform _pb.assert('F scanning alone never moves updated_at and queues no job',
    (select bool_and(updated_at = t) from screening_v2.partner_assessments where id = any (ids))
    and (select count(*) = 0 from screening_v2.job_queue j
          where j.name = 'ashby-partner-update' and (j.payload ->> 'assessment_id')::uuid = any (ids)));

  -- one of them is booked: the next pass links it and moves only its updated_at
  x := (select candidate_id from screening_v2.partner_assessments where invite_id = _pb.id(50, 401));
  perform _pb.booking(401, x, _pb.app(401), _pb.round(401, x, 'invited', 'meet', t + interval '10 days'), t + interval '4 minutes');
  res := screening_v2.partner_reconcile_book_assessments(t + interval '5 minutes', 5);
  perform _pb.assert('F a pass over all five links the booked one and queues one job',
    res = '{"status": "ok", "scanned": 5, "linked": 1, "queued": 1}'::jsonb
    and (select booking_id = _pb.id(40, 401) and updated_at = t + interval '5 minutes'
           from screening_v2.partner_assessments where invite_id = _pb.id(50, 401))
    and (select count(*) = 4 from screening_v2.partner_assessments where id = any (ids) and updated_at = t), res::text);
  res := screening_v2.partner_reconcile_book_assessments(t + interval '6 minutes', 5);
  perform _pb.assert('F a second pass with nothing changed queues nothing and leaves updated_at alone',
    res = '{"status": "ok", "scanned": 5, "linked": 0, "queued": 0}'::jsonb
    and (select updated_at = t + interval '5 minutes' from screening_v2.partner_assessments where invite_id = _pb.id(50, 401))
    and (select count(*) = 4 from screening_v2.partner_assessments where id = any (ids) and updated_at = t)
    and (select bool_and(reconciled_at = t + interval '6 minutes') from screening_v2.partner_assessments where id = any (ids))
    and _pb.jobs('ashby-partner-update', 'assessment_id',
                 (select id from screening_v2.partner_assessments where invite_id = _pb.id(50, 401))) = 1, res::text);
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _pb.passed;
  raise notice 'ASHBY PARTNER B: % assertions passed', n;
end;
$$;

rollback;
