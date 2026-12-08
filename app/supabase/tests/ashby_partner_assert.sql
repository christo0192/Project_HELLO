-- M042 part A (0165): the Ashby partner API tables and partner_start_r1_assessment, run for real.
--
-- Executed by scripts/test-ashby-partner.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete migration chain (never stubs). Everything runs in ONE
-- transaction that is rolled back. Any failed assertion raises and stops psql (ON_ERROR_STOP=1).
-- The daily-cap race runs separately in the shell script with parallel sessions.
--
-- Sections:
--   S  setup: the R1 switches and budget, exactly one sales_r1 role (ours) plus a plain role,
--      two connections (A active, B sandbox), their types.
--   P  posture: RLS on with zero policies on the five tables, no anon/authenticated grant,
--      service_role may use them; the function is SECURITY DEFINER with a pinned search_path and,
--      since 0167 retired it (R6), executable by no API role (the calls below run as the owner);
--      the key trigger function is not executable by API roles.
--   K  keys: at most two active per connection, a revoked key stays revoked, id/digest/connection
--      never change, the key id and digest CHECKs.
--   A  a start: the exact candidates row, the partner_assessments row, the round made by the
--      EXISTING r1_send_round (its digest, created_by, invited), and nothing else woken up for that
--      candidate (no phone engagement, Ashby link, Ashby operation, resume ingestion or queue job).
--   R  replay within 10 minutes, 409 after it or with another digest, and the live unique index.
--   G  every refusal code in the function's order: invalid_request, connection_inactive,
--      type_unavailable (foreign, inactive, product off), custom_integration_owns,
--      daily_cap_reached (per IST day, midnight IST reset), r1_unavailable, india_not_attested;
--      and the order between neighbours.
--   X  each r1_send_round refusal (disabled, paused, capacity_exhausted, role_not_configured,
--      invalid_request) rolls back the candidate row, the assessment row and the budget.
--   C  the cancel path the API uses: r1_transition_round(cancel) on the round, then the row.
--   L  the live cap (max_live_assessments): waiting or running rounds count, finished ones do not;
--      the daily cap is checked before it and the R1 switch after it.
--   F  guard 4 settles a row whose round already expired, was cancelled or completed, and the
--      same start goes ahead as a new assessment; a still-running round keeps the 409 / replay.
--
-- The clock is pinned to July 2045 (every p_now written). Fixture ids live in
-- 7f165000-0000-4000-8000-<kind:4><n:8>: 1 connections, 2 roles, 3 types, 4 keys, 9 service user.
-- Emails are @example.invalid. No real data.

begin;

create schema _partner_t;
create table _partner_t.passed (label text primary key);

create function _partner_t.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'ASHBY PARTNER FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _partner_t.passed (label) values (p_label) on conflict do nothing;
  raise notice 'ASHBY PARTNER PASS: %', p_label;
end;
$$;

create function _partner_t.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _partner_t.assert(p_label || ' (rejected with ' || p_sqlstate || ')', v_state = p_sqlstate, 'got ' || v_state);
    return;
  end;
  raise exception 'ASHBY PARTNER FAIL: % (statement was accepted)', p_label;
end;
$$;

create function _partner_t.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7f165000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

create function _partner_t.digest(p_tag text) returns text
language sql immutable as $$ select encode(sha256(convert_to('ashby-partner-test:' || p_tag, 'UTF8')), 'hex') $$;

-- One start with the arguments the API sends (store.ts startR1).
create function _partner_t.start(
  p_conn integer, p_type integer, p_app text, p_now timestamptz,
  p_request_tag text default null, p_r1_enabled boolean default true, p_expires timestamptz default null)
returns jsonb language sql as $$
  select screening_v2.partner_start_r1_assessment(
    _partner_t.id(1, p_conn), _partner_t.id(3, p_type), p_app, 'cand-' || p_app, 'job-partner-test',
    'Inside Sales Associate', _partner_t.digest('req:' || coalesce(p_request_tag, p_app)),
    'Test Candidate', 'cand-' || p_app || '@example.invalid',
    _partner_t.digest('link:' || p_app || ':' || p_now::text || ':' || coalesce(p_request_tag, '')),
    coalesce(p_expires, p_now + interval '72 hours'), p_r1_enabled, p_now)
$$;

create function _partner_t.rows_for(p_app text) returns jsonb language sql as $$
  select jsonb_build_object(
    'candidates', (select count(*) from screening_v2.candidates c where c.ats_source = 'ashby_partner' and c.ats_external_id = 'cand-' || p_app),
    'assessments', (select count(*) from screening_v2.partner_assessments a where a.external_application_id = p_app))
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
  update screening_v2.roles set interview_kind = null where interview_kind = 'sales_r1';
  insert into screening_v2.roles (id, title, interview_kind) values (_partner_t.id(2, 1), 'Partner test sales role', 'sales_r1');
  insert into screening_v2.roles (id, title) values (_partner_t.id(2, 2), 'Partner test plain role');

  insert into screening_v2.partner_connections (id, label, status, products, daily_start_cap, india_location_attested,
      india_location_attested_by, india_location_attested_at, service_user_id)
  values (_partner_t.id(1, 1), 'Partner test A', 'active', array['r1'], 3, true, _partner_t.id(9, 2), now(), _partner_t.id(9, 1)),
         (_partner_t.id(1, 2), 'Partner test B', 'sandbox', array['r1'], 20, true, _partner_t.id(9, 2), now(), _partner_t.id(9, 1));
  insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name, description, active)
  values (_partner_t.id(3, 1), _partner_t.id(1, 1), 'r1', _partner_t.id(2, 1), 'AI Sales Mock Call Interview (20 min)', 'Test', true),
         (_partner_t.id(3, 2), _partner_t.id(1, 1), 'r1', _partner_t.id(2, 1), 'Retired', null, false),
         (_partner_t.id(3, 3), _partner_t.id(1, 2), 'r1', _partner_t.id(2, 1), 'AI Sales Mock Call Interview (20 min)', null, true),
         (_partner_t.id(3, 4), _partner_t.id(1, 1), 'r1', _partner_t.id(2, 2), 'Points at a plain role', null, true);
  perform _partner_t.assert('S fixtures in place', (select count(*) = 2 from screening_v2.partner_connections where label like 'Partner test %'));
end;
$$;

-- ── P. Posture ───────────────────────────────────────────────────────────────────────────────
do $$
declare
  t text;
  fn regprocedure := 'screening_v2.partner_start_r1_assessment(uuid, uuid, text, text, text, text, text, text, text, text, timestamptz, boolean, timestamptz)'::regprocedure;
begin
  foreach t in array array['partner_connections', 'partner_api_keys', 'partner_assessment_types', 'partner_assessments', 'partner_request_log'] loop
    perform _partner_t.assert('P ' || t || ': RLS on',
      (select c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'screening_v2' and c.relname = t));
    perform _partner_t.assert('P ' || t || ': zero policies',
      not exists (select 1 from pg_policies p where p.schemaname = 'screening_v2' and p.tablename = t));
    perform _partner_t.assert('P ' || t || ': no anon or authenticated privilege',
      not has_table_privilege('anon', 'screening_v2.' || t, 'select, insert, update, delete')
      and not has_table_privilege('authenticated', 'screening_v2.' || t, 'select, insert, update, delete'));
    perform _partner_t.assert('P ' || t || ': service_role may read and insert',
      has_table_privilege('service_role', 'screening_v2.' || t, 'select')
      and has_table_privilege('service_role', 'screening_v2.' || t, 'insert'));
  end loop;
  perform _partner_t.assert('P partner_request_log: no update for service_role (append and prune only)',
    not has_table_privilege('service_role', 'screening_v2.partner_request_log', 'update'));
  perform _partner_t.assert('P start function: SECURITY DEFINER with a pinned search_path',
    (select p.prosecdef and exists (select 1 from unnest(p.proconfig) x where x like 'search_path=%') from pg_proc p where p.oid = fn));
  -- Retired by 0167 (part B slice S3, ruling R6): no API role may execute it any more. Every call
  -- below runs as this script's user, the function owner, so its coverage of the tables stays.
  perform _partner_t.assert('P start function: retired (0167), executable by no API role',
    not has_function_privilege('service_role', fn, 'execute')
    and not has_function_privilege('anon', fn, 'execute')
    and not has_function_privilege('authenticated', fn, 'execute')
    and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = fn and a.grantee = 0));
  perform _partner_t.assert('P key trigger function: not executable by anon or authenticated',
    not has_function_privilege('anon', 'screening_v2.partner_api_keys_guard()', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.partner_api_keys_guard()', 'execute'));
end;
$$;

-- ── K. Keys ──────────────────────────────────────────────────────────────────────────────────
do $$
begin
  insert into screening_v2.partner_api_keys (id, connection_id, key_id, secret_sha256)
  values (_partner_t.id(4, 1), _partner_t.id(1, 1), 'aaaaaaaaaaa2', _partner_t.digest('k1')),
         (_partner_t.id(4, 2), _partner_t.id(1, 1), 'aaaaaaaaaaa3', _partner_t.digest('k2'));
  perform _partner_t.assert('K two active keys on one connection are allowed', true);
end;
$$;
select _partner_t.raises('K a third active key is refused',
  $q$insert into screening_v2.partner_api_keys (connection_id, key_id, secret_sha256)
     values (_partner_t.id(1, 1), 'aaaaaaaaaaa4', _partner_t.digest('k3'))$q$, '23514');
select _partner_t.raises('K a key id outside lowercase base32 is refused',
  $q$insert into screening_v2.partner_api_keys (connection_id, key_id, secret_sha256)
     values (_partner_t.id(1, 2), 'AAAAAAAAAAA4', _partner_t.digest('k3'))$q$, '23514');
select _partner_t.raises('K a digest that is not 64 hex is refused',
  $q$insert into screening_v2.partner_api_keys (connection_id, key_id, secret_sha256)
     values (_partner_t.id(1, 2), 'aaaaaaaaaaa5', 'plaintext-secret')$q$, '23514');
select _partner_t.raises('K a duplicate key id is refused',
  $q$insert into screening_v2.partner_api_keys (connection_id, key_id, secret_sha256)
     values (_partner_t.id(1, 2), 'aaaaaaaaaaa2', _partner_t.digest('k9'))$q$, '23505');
select _partner_t.raises('K a key digest never changes',
  $q$update screening_v2.partner_api_keys set secret_sha256 = _partner_t.digest('other') where id = _partner_t.id(4, 1)$q$, '23514');
select _partner_t.raises('K a key never moves to another connection',
  $q$update screening_v2.partner_api_keys set connection_id = _partner_t.id(1, 2) where id = _partner_t.id(4, 1)$q$, '23514');
select _partner_t.raises('K revoked needs revoked_at',
  $q$update screening_v2.partner_api_keys set status = 'revoked' where id = _partner_t.id(4, 1)$q$, '23514');
do $$
begin
  update screening_v2.partner_api_keys set status = 'revoked', revoked_at = now() where id = _partner_t.id(4, 1);
  insert into screening_v2.partner_api_keys (connection_id, key_id, secret_sha256)
  values (_partner_t.id(1, 1), 'aaaaaaaaaaa6', _partner_t.digest('k6'));
  perform _partner_t.assert('K after a revoke, a new key fits (rotation)',
    (select count(*) = 2 from screening_v2.partner_api_keys where connection_id = _partner_t.id(1, 1) and status = 'active'));
end;
$$;
select _partner_t.raises('K a revoked key stays revoked',
  $q$update screening_v2.partner_api_keys set status = 'active', revoked_at = null where id = _partner_t.id(4, 1)$q$, '23514');

-- ── A. A start ───────────────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-07-15T06:00:00Z';
  res jsonb;
  v_cand screening_v2.candidates%rowtype;
  v_row screening_v2.partner_assessments%rowtype;
  v_round screening_v2.interview_rounds%rowtype;
begin
  res := _partner_t.start(1, 1, 'app-a1', c);
  perform _partner_t.assert('A a start answers ok with the three ids', res ->> 'status' = 'ok'
    and res ? 'assessment_id' and res ? 'candidate_id' and res ? 'interview_round_id', res::text);
  select * into v_row from screening_v2.partner_assessments where id = (res ->> 'assessment_id')::uuid;
  select * into v_cand from screening_v2.candidates where id = v_row.candidate_id;
  select * into v_round from screening_v2.interview_rounds where id = v_row.interview_round_id;
  perform _partner_t.assert('A the candidates row is exactly what the start writes',
    v_cand.role_id = _partner_t.id(2, 1) and v_cand.owner_id is null and v_cand.resume_id is null
    and v_cand.name = 'Test Candidate' and v_cand.email = 'cand-app-a1@example.invalid'
    and v_cand.phone_raw is null and v_cand.phone_e164 is null and v_cand.phone_valid = false
    and v_cand.status = 'new' and v_cand.consent_source is null and v_cand.consent_at is null
    and v_cand.ats_source = 'ashby_partner' and v_cand.ats_external_id = 'cand-app-a1'
    and v_cand.decision_use_blocked_at is null, row_to_json(v_cand)::text);
  perform _partner_t.assert('A the partner row is active, scoped and linked',
    v_row.connection_id = _partner_t.id(1, 1) and v_row.assessment_type_id = _partner_t.id(3, 1)
    and v_row.state = 'active' and v_row.product = 'r1' and v_row.external_job_id = 'job-partner-test'
    and v_row.job_name = 'Inside Sales Associate' and v_row.request_digest = _partner_t.digest('req:app-a1')
    and v_row.created_at = c);
  perform _partner_t.assert('A the round is the one r1_send_round made: invited, our digest, the service user',
    v_round.status = 'invited' and v_round.kind = 'sales_r1' and v_round.candidate_id = v_cand.id
    and v_round.link_token_digest = _partner_t.digest('link:app-a1:' || c::text || ':')
    and v_round.created_by = _partner_t.id(9, 1) and v_round.candidate_status_at_send = 'new'
    and v_round.expires_at = c + interval '72 hours' and v_round.held_minutes > 0);
  perform _partner_t.assert('A nothing else is started for that candidate',
    not exists (select 1 from screening_v2.phone_engagements e where e.candidate_id = v_cand.id)
    and not exists (select 1 from screening_v2.ashby_application_links l where l.candidate_id = v_cand.id or l.external_application_id = 'app-a1')
    and not exists (select 1 from screening_v2.call_sessions s where s.candidate_id = v_cand.id)
    and not exists (select 1 from screening_v2.job_queue j where j.payload::text like '%' || v_cand.id::text || '%')
    and not exists (select 1 from screening_v2.candidate_invites i where i.candidate_id = v_cand.id));
end;
$$;

-- ── R. Replay and 409 ───────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-07-15T06:00:00Z';
  first jsonb;
  res jsonb;
begin
  first := (select to_jsonb(a) from screening_v2.partner_assessments a where a.external_application_id = 'app-a1');
  res := _partner_t.start(1, 1, 'app-a1', c + interval '9 minutes');
  perform _partner_t.assert('R the same request within 10 minutes replays the first id',
    res ->> 'status' = 'replay' and res ->> 'assessment_id' = first ->> 'id', res::text);
  perform _partner_t.assert('R a replay writes nothing', _partner_t.rows_for('app-a1') = '{"candidates": 1, "assessments": 1}'::jsonb);
  res := _partner_t.start(1, 1, 'app-a1', c + interval '11 minutes');
  perform _partner_t.assert('R the same request after 10 minutes is already_assessing', res ->> 'status' = 'already_assessing', res::text);
  res := _partner_t.start(1, 1, 'app-a1', c + interval '1 minute', 'another-request');
  perform _partner_t.assert('R another request for the same application and type is already_assessing', res ->> 'status' = 'already_assessing', res::text);
  perform _partner_t.assert('R still one candidate and one assessment', _partner_t.rows_for('app-a1') = '{"candidates": 1, "assessments": 1}'::jsonb);
end;
$$;
select _partner_t.raises('R the live unique index refuses a second live row',
  $q$insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
       external_candidate_id, external_job_id, request_digest, candidate_id, interview_round_id, state)
     select connection_id, assessment_type_id, product, external_application_id, external_candidate_id, external_job_id,
            request_digest, candidate_id, interview_round_id, 'active'
       from screening_v2.partner_assessments where external_application_id = 'app-a1'$q$, '23505');
select _partner_t.raises('R an active R1 row needs its round',
  $q$update screening_v2.partner_assessments set interview_round_id = null where external_application_id = 'app-a1'$q$, '23514');

-- ── G. Refusals, in the function's order ───────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-07-15T06:00:00Z';
  res jsonb;
begin
  res := screening_v2.partner_start_r1_assessment(_partner_t.id(1, 1), _partner_t.id(3, 1), 'app-g0', 'cand-app-g0', 'job',
    null, 'not-a-digest', 'Name', 'x@example.invalid', _partner_t.digest('l'), c + interval '1 day', true, c);
  perform _partner_t.assert('G0 a malformed request digest is invalid_request', res ->> 'status' = 'invalid_request', res::text);
  res := screening_v2.partner_start_r1_assessment(_partner_t.id(1, 1), _partner_t.id(3, 1), 'app-g0', 'cand-app-g0', 'job',
    null, _partner_t.digest('r'), 'Name', 'no-at-sign', _partner_t.digest('l'), c + interval '1 day', true, c);
  perform _partner_t.assert('G0 an email without @ is invalid_request', res ->> 'status' = 'invalid_request', res::text);

  -- 1: type
  res := _partner_t.start(1, 3, 'app-g1', c);
  perform _partner_t.assert('G1 another connection''s type is type_unavailable', res ->> 'status' = 'type_unavailable', res::text);
  res := _partner_t.start(1, 2, 'app-g1', c);
  perform _partner_t.assert('G1 an inactive type is type_unavailable', res ->> 'status' = 'type_unavailable', res::text);
  res := screening_v2.partner_start_r1_assessment(_partner_t.id(1, 1), _partner_t.id(3, 99), 'app-g1', 'cand-app-g1', 'job',
    null, _partner_t.digest('r'), 'Name', 'x@example.invalid', _partner_t.digest('l'), c + interval '1 day', true, c);
  perform _partner_t.assert('G1 an unknown type is type_unavailable', res ->> 'status' = 'type_unavailable', res::text);
  update screening_v2.partner_connections set products = '{}' where id = _partner_t.id(1, 1);
  res := _partner_t.start(1, 1, 'app-g1', c);
  perform _partner_t.assert('G1 r1 off for the connection is type_unavailable', res ->> 'status' = 'type_unavailable', res::text);
  update screening_v2.partner_connections set products = array['r1'] where id = _partner_t.id(1, 1);

  -- connection status
  update screening_v2.partner_connections set status = 'suspended' where id = _partner_t.id(1, 1);
  res := _partner_t.start(1, 1, 'app-g1', c);
  perform _partner_t.assert('G a suspended connection is connection_inactive', res ->> 'status' = 'connection_inactive', res::text);
  update screening_v2.partner_connections set status = 'active' where id = _partner_t.id(1, 1);

  -- 3: the custom integration owns the application
  insert into screening_v2.ashby_application_links (provider, external_application_id) values ('ashby', 'app-g3');
  res := _partner_t.start(1, 1, 'app-g3', c);
  perform _partner_t.assert('G3 an application with an ashby_application_links row is custom_integration_owns',
    res ->> 'status' = 'custom_integration_owns', res::text);
  perform _partner_t.assert('G3 and nothing is written', _partner_t.rows_for('app-g3') = '{"candidates": 0, "assessments": 0}'::jsonb);

  -- 5: daily cap 3 (app-a1 is one start today). Two more fit, the fourth does not.
  perform _partner_t.assert('G5 start 2 of 3', _partner_t.start(1, 1, 'app-g5a', c) ->> 'status' = 'ok');
  perform _partner_t.assert('G5 start 3 of 3', _partner_t.start(1, 1, 'app-g5b', c) ->> 'status' = 'ok');
  res := _partner_t.start(1, 1, 'app-g5c', c);
  perform _partner_t.assert('G5 the fourth start of the IST day is daily_cap_reached', res ->> 'status' = 'daily_cap_reached', res::text);
  perform _partner_t.assert('G5 and nothing is written', _partner_t.rows_for('app-g5c') = '{"candidates": 0, "assessments": 0}'::jsonb);
  -- 2045-07-15 23:59 IST is still the same day; 2045-07-16 00:00 IST is the next.
  res := _partner_t.start(1, 1, 'app-g5c', '2045-07-15T18:29:00Z');
  perform _partner_t.assert('G5 23:59 IST is still the same day', res ->> 'status' = 'daily_cap_reached', res::text);

  -- order: 3 before 4 before 5 before 6
  res := _partner_t.start(1, 1, 'app-g3', c);
  perform _partner_t.assert('G order: custom_integration_owns is reported before a full day', res ->> 'status' = 'custom_integration_owns', res::text);
  res := _partner_t.start(1, 1, 'app-g5a', c + interval '1 minute');
  perform _partner_t.assert('G order: a replay is answered on a full day', res ->> 'status' = 'replay', res::text);
  res := _partner_t.start(1, 1, 'app-g5d', c, null, false);
  perform _partner_t.assert('G order: a full day is reported before R1 being off', res ->> 'status' = 'daily_cap_reached', res::text);

  -- next IST day: room again; 6: R1 switch and the India attestation
  c := '2045-07-15T18:30:00Z';
  res := _partner_t.start(1, 1, 'app-g6', c, null, false);
  perform _partner_t.assert('G6 R1_ENABLED off (p_r1_enabled false) is r1_unavailable', res ->> 'status' = 'r1_unavailable', res::text);
  update screening_v2.partner_connections set india_location_attested = false where id = _partner_t.id(1, 1);
  res := _partner_t.start(1, 1, 'app-g6', c);
  perform _partner_t.assert('G6 no India attestation is india_not_attested', res ->> 'status' = 'india_not_attested', res::text);
  perform _partner_t.assert('G6 and nothing is written', _partner_t.rows_for('app-g6') = '{"candidates": 0, "assessments": 0}'::jsonb);
  update screening_v2.partner_connections set india_location_attested = true where id = _partner_t.id(1, 1);
  res := _partner_t.start(1, 1, 'app-g6', c);
  perform _partner_t.assert('G5 midnight IST resets the day', res ->> 'status' = 'ok', res::text);
end;
$$;

-- ── X. r1_send_round refusals roll everything back ──────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-07-20T06:00:00Z';
  res jsonb;
  budget_before jsonb;
  committed numeric;
begin
  update screening_v2.partner_connections set daily_start_cap = 500 where id = _partner_t.id(1, 2);
  budget_before := coalesce((select to_jsonb(b) from screening_v2.r1_budget_month b where b.month_start = '2045-07-01'), 'null'::jsonb);

  update screening_v2.r1_settings set enabled = false where singleton;
  res := _partner_t.start(2, 3, 'app-x-disabled', c);
  perform _partner_t.assert('X disabled is returned', res ->> 'status' = 'disabled', res::text);
  perform _partner_t.assert('X disabled leaves no candidate and no assessment',
    _partner_t.rows_for('app-x-disabled') = '{"candidates": 0, "assessments": 0}'::jsonb);
  update screening_v2.r1_settings set enabled = true, paused = true where singleton;
  res := _partner_t.start(2, 3, 'app-x-paused', c);
  perform _partner_t.assert('X paused is returned and rolled back', res ->> 'status' = 'paused'
    and _partner_t.rows_for('app-x-paused') = '{"candidates": 0, "assessments": 0}'::jsonb, res::text);
  update screening_v2.r1_settings set paused = false where singleton;

  res := _partner_t.start(1, 4, 'app-x-role', c);
  perform _partner_t.assert('X a type on a non-sales_r1 role is role_not_configured, rolled back',
    res ->> 'status' = 'role_not_configured' and _partner_t.rows_for('app-x-role') = '{"candidates": 0, "assessments": 0}'::jsonb, res::text);

  res := _partner_t.start(2, 3, 'app-x-expired', c, null, true, c - interval '1 minute');
  perform _partner_t.assert('X an expiry in the past is r1_send_round''s invalid_request, rolled back',
    res ->> 'status' = 'invalid_request' and _partner_t.rows_for('app-x-expired') = '{"candidates": 0, "assessments": 0}'::jsonb, res::text);

  committed := (screening_v2.r1_capacity_snapshot(c, 0) ->> 'r1_committed')::numeric;
  update screening_v2.r1_settings set monthly_cap_minutes = floor(committed)::integer + 1 where singleton;
  res := _partner_t.start(2, 3, 'app-x-capacity', c);
  perform _partner_t.assert('X capacity_exhausted is returned and rolled back', res ->> 'status' = 'capacity_exhausted'
    and _partner_t.rows_for('app-x-capacity') = '{"candidates": 0, "assessments": 0}'::jsonb, res::text);
  -- The July row exists already (the starts above reserved in it).
  perform _partner_t.assert('X no refusal moved the July budget',
    budget_before <> 'null'::jsonb
    and (select to_jsonb(b) - 'updated_at' from screening_v2.r1_budget_month b where b.month_start = '2045-07-01')
      = budget_before - 'updated_at', budget_before::text);
  update screening_v2.r1_settings set monthly_cap_minutes = 100000 where singleton;
  perform _partner_t.assert('X no refused start left a partner candidate behind',
    not exists (select 1 from screening_v2.candidates c2 where c2.ats_source = 'ashby_partner' and c2.ats_external_id like 'cand-app-x-%'));
end;
$$;

-- ── C. The cancel path the API uses ─────────────────────────────────────────────────────────
do $$
declare
  v_row screening_v2.partner_assessments%rowtype;
  res jsonb;
begin
  select * into v_row from screening_v2.partner_assessments where external_application_id = 'app-g5b';
  res := screening_v2.r1_transition_round(v_row.interview_round_id, 'cancel',
    (select version from screening_v2.interview_rounds where id = v_row.interview_round_id), null, null);
  perform _partner_t.assert('C r1_transition_round cancels the partner round', res ->> 'status' = 'ok', res::text);
  update screening_v2.partner_assessments set state = 'cancelled', cancel_code = 'cancelled_in_ashby', updated_at = now()
   where id = v_row.id and connection_id = v_row.connection_id and state in ('starting', 'active');
  perform _partner_t.assert('C the row is cancelled and the round with it',
    (select state = 'cancelled' from screening_v2.partner_assessments where id = v_row.id)
    and (select status = 'cancelled' from screening_v2.interview_rounds where id = v_row.interview_round_id));
  res := screening_v2.r1_transition_round(v_row.interview_round_id, 'cancel',
    (select version from screening_v2.interview_rounds where id = v_row.interview_round_id), null, null);
  perform _partner_t.assert('C a second cancel reads round_terminal (the API answers success again)', res ->> 'status' = 'round_terminal', res::text);
  res := _partner_t.start(1, 1, 'app-g5b', '2045-07-16T06:00:00Z');
  perform _partner_t.assert('C after a cancel the same application may start again', res ->> 'status' = 'ok', res::text);
end;
$$;

-- ── L. The live cap ──────────────────────────────────────────────────────────────────────────
do $$
declare
  c timestamptz := '2045-07-21T06:00:00Z';
  res jsonb;
  v_round uuid;
begin
  perform _partner_t.assert('L the default live cap is 5',
    (select max_live_assessments = 5 from screening_v2.partner_connections where id = _partner_t.id(1, 2)));
  update screening_v2.partner_connections set max_live_assessments = 2, daily_start_cap = 500 where id = _partner_t.id(1, 2);
  perform _partner_t.assert('L live 1 of 2', _partner_t.start(2, 3, 'app-l1', c) ->> 'status' = 'ok');
  perform _partner_t.assert('L live 2 of 2', _partner_t.start(2, 3, 'app-l2', c) ->> 'status' = 'ok');
  res := _partner_t.start(2, 3, 'app-l3', c);
  perform _partner_t.assert('L a third waiting interview is live_cap_reached, with nothing written',
    res ->> 'status' = 'live_cap_reached' and _partner_t.rows_for('app-l3') = '{"candidates": 0, "assessments": 0}'::jsonb, res::text);
  res := _partner_t.start(2, 3, 'app-l3', c, null, false);
  perform _partner_t.assert('L order: the live cap is reported before R1 being off', res ->> 'status' = 'live_cap_reached', res::text);
  update screening_v2.partner_connections set daily_start_cap = 2 where id = _partner_t.id(1, 2);
  res := _partner_t.start(2, 3, 'app-l3', c);
  perform _partner_t.assert('L order: the daily cap is reported before the live cap', res ->> 'status' = 'daily_cap_reached', res::text);
  update screening_v2.partner_connections set daily_start_cap = 500 where id = _partner_t.id(1, 2);
  -- An in-progress round still counts; an expired one does not.
  select interview_round_id into v_round from screening_v2.partner_assessments where external_application_id = 'app-l2';
  update screening_v2.interview_rounds set status = 'in_progress' where id = v_round;
  perform _partner_t.assert('L an in-progress round still counts', _partner_t.start(2, 3, 'app-l3', c) ->> 'status' = 'live_cap_reached');
  select interview_round_id into v_round from screening_v2.partner_assessments where external_application_id = 'app-l1';
  res := screening_v2.r1_transition_round(v_round, 'expire', (select version from screening_v2.interview_rounds where id = v_round), null, null, c);
  perform _partner_t.assert('L the first round expires', res ->> 'status' = 'ok', res::text);
  res := _partner_t.start(2, 3, 'app-l3', c);
  perform _partner_t.assert('L an expired round frees its place', res ->> 'status' = 'ok', res::text);
  perform _partner_t.assert('L and the row of another application is left as it was',
    (select state = 'active' from screening_v2.partner_assessments where external_application_id = 'app-l1'));
end;
$$;
select _partner_t.raises('L max_live_assessments outside 1..200 is refused',
  $q$update screening_v2.partner_connections set max_live_assessments = 0 where id = _partner_t.id(1, 2)$q$, '23514');
select _partner_t.raises('L max_live_assessments above 200 is refused',
  $q$update screening_v2.partner_connections set max_live_assessments = 201 where id = _partner_t.id(1, 2)$q$, '23514');

-- ── F. A finished round no longer blocks its application ───────────────────────────────────────
do $$
declare
  c timestamptz := '2045-07-22T06:00:00Z';
  res jsonb;
  first jsonb;
  v_round uuid;
  t text;
begin
  update screening_v2.partner_connections set max_live_assessments = 200 where id = _partner_t.id(1, 2);
  foreach t in array array['expired', 'cancelled', 'completed'] loop
    first := _partner_t.start(2, 3, 'app-f-' || t, c);
    perform _partner_t.assert('F a start for the ' || t || ' case', first ->> 'status' = 'ok', first::text);
    v_round := (first ->> 'interview_round_id')::uuid;
    if t = 'expired' then
      res := screening_v2.r1_transition_round(v_round, 'expire', (select version from screening_v2.interview_rounds where id = v_round), null, null, c);
    elsif t = 'cancelled' then
      res := screening_v2.r1_transition_round(v_round, 'cancel', (select version from screening_v2.interview_rounds where id = v_round), null, null, c);
    else
      update screening_v2.interview_rounds set status = 'completed' where id = v_round;
      res := '{"status": "ok"}'::jsonb;
    end if;
    perform _partner_t.assert('F the round is ' || t, res ->> 'status' = 'ok'
      and (select status = t from screening_v2.interview_rounds where id = v_round), res::text);
    -- The SAME request, a minute later: no replay, no 409, a new assessment.
    res := _partner_t.start(2, 3, 'app-f-' || t, c + interval '1 minute');
    perform _partner_t.assert('F after a ' || t || ' round the same start is a new assessment',
      res ->> 'status' = 'ok' and res ->> 'assessment_id' <> first ->> 'assessment_id', res::text);
    perform _partner_t.assert('F the old row is settled for a ' || t || ' round',
      (select a.state = case when t = 'completed' then 'completed' else 'cancelled' end
              and a.cancel_code is not distinct from case t when 'expired' then 'round_expired'
                                                            when 'cancelled' then 'round_cancelled' end
              and a.updated_at = c + interval '1 minute'
         from screening_v2.partner_assessments a where a.id = (first ->> 'assessment_id')::uuid));
    perform _partner_t.assert('F one live row and two candidates for that application',
      (select count(*) = 1 from screening_v2.partner_assessments a
        where a.external_application_id = 'app-f-' || t and a.state in ('starting', 'active'))
      and _partner_t.rows_for('app-f-' || t) ->> 'assessments' = '2');
  end loop;

  first := _partner_t.start(2, 3, 'app-f-running', c);
  update screening_v2.interview_rounds set status = 'in_progress' where id = (first ->> 'interview_round_id')::uuid;
  res := _partner_t.start(2, 3, 'app-f-running', c + interval '1 minute');
  perform _partner_t.assert('F a running round still replays the same request', res ->> 'status' = 'replay'
    and res ->> 'assessment_id' = first ->> 'assessment_id', res::text);
  res := _partner_t.start(2, 3, 'app-f-running', c + interval '1 minute', 'another-request');
  perform _partner_t.assert('F a running round still answers already_assessing', res ->> 'status' = 'already_assessing', res::text);
  perform _partner_t.assert('F and its row stays active',
    (select state = 'active' from screening_v2.partner_assessments where id = (first ->> 'assessment_id')::uuid));
end;
$$;

select _partner_t.raises('C a cancel code outside the closed vocabulary is refused',
  $q$update screening_v2.partner_assessments set cancel_code = 'Free text!' where external_application_id = 'app-a1'$q$, '23514');

do $$
declare
  n integer;
begin
  select count(*) into n from _partner_t.passed;
  raise notice 'ASHBY PARTNER: % assertions passed', n;
end;
$$;

rollback;
