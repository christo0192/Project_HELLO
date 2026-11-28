-- Executed by scripts/test-r1-foundation.sh inside the complete 0001..latest Supabase schema, LAST
-- (after the 0147 block). Covers migration 0148 (M037 S09): the staged consent notice release
-- 2026-12-02.1, shipped INACTIVE; the one way its is_active may change (r1_select_consent_release);
-- the all-or-nothing activation and rollback with the 0147 hold (r1_set_staged_rollout); and the
-- read-only readiness inventory (r1_staged_readiness).
--
-- ONE transaction, rolled back at the end: the notice in force, the hold and every fixture are gone
-- afterwards, so nothing later in supabase-test.sh sees the staged notice or hold 85. Fixtures live
-- in 48000000-... and book only far-future months (2048-01..03) that no other suite touches (the
-- 0131 block of r1_foundation_assert.sql, which runs before this file and is not rolled back, books
-- 2046-03).
begin;

create schema if not exists _r1_s09;
create or replace function _r1_s09.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  -- `is not true`, not `not`: a NULL condition must fail, never pass silently.
  if p_ok is not true then raise exception 'R1 0148 FAIL: % (%)', p_label, p_detail; end if;
  raise notice 'R1 0148 PASS: %', p_label;
end;
$$;
create or replace function _r1_s09.u(p_n integer) returns uuid language sql immutable as $$
  select ('48000000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid;
$$;
create or replace function _r1_s09.digest(p_tag text) returns text language sql immutable as $$
  select encode(sha256(convert_to('r1-0148-' || p_tag, 'UTF8')), 'hex');
$$;
create or replace function _r1_s09.hold() returns integer language sql stable as $$
  select admission_hold_minutes from screening_v2.r1_settings where singleton;
$$;
create or replace function _r1_s09.set_paused(p_paused boolean) returns void language sql as $$
  update screening_v2.r1_settings set paused = p_paused where singleton;
$$;
-- The notice every "newest notice" rule reads (0117 .. 0147): max(version) over ACTIVE rows.
create or replace function _r1_s09.in_force(p_locale text) returns text language sql stable as $$
  select t.version from screening_v2.interview_round_consent_templates t
   where t.is_active and t.locale = p_locale
     and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x
                       where x.is_active);
$$;
-- A fresh candidate and its Send at p_at; the link stays valid for 40 days.
create or replace function _r1_s09.send(p_n integer, p_at timestamptz) returns uuid language plpgsql as $$
declare v_role uuid; v_res jsonb;
begin
  select r.id into v_role from screening_v2.roles r where r.interview_kind = 'sales_r1' order by r.id limit 1;
  insert into screening_v2.candidates (id, role_id, name) values (_r1_s09.u(p_n), v_role, 'r1 0148 ' || p_n);
  v_res := screening_v2.r1_send_round(_r1_s09.u(p_n), v_role, _r1_s09.u(1), _r1_s09.digest('link-' || p_n),
                                      null, p_at + interval '40 days', p_at);
  if v_res->>'status' is distinct from 'ok' then raise exception 'R1 0148 setup: send %', v_res; end if;
  return (v_res->>'id')::uuid;
end;
$$;
-- A consent to release p_version (en-IN) given a minute before p_at.
create or replace function _r1_s09.consent(p_round uuid, p_version text, p_at timestamptz) returns void language sql as $$
  insert into screening_v2.interview_round_consents (round_id, template_id, consents, granted_at)
  select p_round, t.id, t.required_consents, p_at - interval '1 minute'
    from screening_v2.interview_round_consent_templates t
   where t.version = p_version and t.locale = 'en-IN';
$$;
create or replace function _r1_s09.admit(p_round uuid, p_at timestamptz, p_tag text) returns jsonb language sql as $$
  select screening_v2.r1_admit_attempt(p_round, _r1_s09.digest('nonce-' || p_tag), p_at);
$$;
create or replace function _r1_s09.end_session(p_session uuid) returns void language sql as $$
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'provider_error' where id = p_session;
$$;

-- Base state: nothing live, R1 on, one slot, an allocation far above anything below.
do $$
begin
  insert into auth.users (id, email) values (_r1_s09.u(1), 'r1-0148-assert@example.test') on conflict (id) do nothing;
  if not exists (select 1 from screening_v2.roles where interview_kind = 'sales_r1') then
    insert into screening_v2.roles (id, title, interview_kind) values (_r1_s09.u(2), 'R1 0148 role', 'sales_r1');
  end if;
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'provider_error'
   where interview_round_id is not null and status in ('created', 'waiting', 'in_progress');
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 1,
         monthly_cap_minutes = 100000, pause_line_minutes = 100000,
         dashboard_minutes = 0, dashboard_read_at = null, dashboard_estimate_baseline = null
   where singleton;
  -- The shipped state of the notices. Earlier suites leave fixture releases active ('9001', '9002'
  -- of r1_foundation_assert.sql, which sort above every dated release) and the rows are immutable.
  -- Inside this rolled-back transaction only, every active release above 2026-10-16.1 is turned
  -- off through the selection's own marker, so 2026-10-16.1 is the notice in force, as in
  -- production. The rollback restores them for every later suite.
  perform set_config('screening_v2.r1_consent_release_change', 'on', true);
  update screening_v2.interview_round_consent_templates
     set is_active = false
   where is_active and version > '2026-10-16.1';
  perform set_config('screening_v2.r1_consent_release_change', 'off', true);
end;
$$;

-- 1. The shipped release: two rows, inactive, 0129's titles and keys, the signed bodies.
do $$
declare
  staged constant text := '2026-12-02.1';
  legacy constant text := '2026-10-16.1';
begin
  perform _r1_s09.assert('0148: the release ships exactly the candidate and staff rows, both INACTIVE', (
    select count(*) = 2
       and count(*) filter (where locale = 'en-IN' and not is_active) = 1
       and count(*) filter (where locale = 'en-IN-x-staff' and not is_active) = 1
      from screening_v2.interview_round_consent_templates where version = staged));
  perform _r1_s09.assert('0148: the bodies are the signed-off text (md5 digests)', (
    select count(*) = 2 from screening_v2.interview_round_consent_templates
     where version = staged
       and ((locale = 'en-IN' and md5(body_md) = 'e8f74c283fd65622f5ab75a78294f8cf')
         or (locale = 'en-IN-x-staff' and md5(body_md) = '45a13ddf60e50ee654467370cd66ac65'))));
  perform _r1_s09.assert('0148: each body is 0129''s with only the length changed (30 -> 35 minutes)', (
    select count(*) = 2
      from screening_v2.interview_round_consent_templates t
      join screening_v2.interview_round_consent_templates b on b.locale = t.locale and b.version = legacy
     where t.version = staged and t.title = b.title and t.required_consents = b.required_consents
       and t.body_md = replace(b.body_md, 'for about 30 minutes.', 'for about 35 minutes.')
       and t.body_md <> b.body_md and t.body_md not like '%30 minutes%'));
  -- The coordination re-check (M035): every "newest notice" rule reads active rows only, so the
  -- inactive newer release changes nothing for admission, the Ashby and public creates, the
  -- prechecks, the manage read or re-consent (their exact predicates: r1-migration-0148.test.ts).
  perform _r1_s09.assert('0148: 2026-10-16.1 is still the notice in force for both audiences',
    coalesce(_r1_s09.in_force('en-IN') = legacy and _r1_s09.in_force('en-IN-x-staff') = legacy, false),
    coalesce(_r1_s09.in_force('en-IN'), '<none>'));
end;
$$;

-- 2. Still immutable, except is_active inside r1_select_consent_release.
do $$
declare
  staged constant text := '2026-12-02.1';
  v_id uuid;
  refused boolean;
begin
  select id into v_id from screening_v2.interview_round_consent_templates where version = staged and locale = 'en-IN';
  refused := false;
  begin
    update screening_v2.interview_round_consent_templates set is_active = true where id = v_id;
  exception when raise_exception then refused := sqlerrm like '%immutable%';
  end;
  perform _r1_s09.assert('0148: is_active cannot be changed by a direct UPDATE', refused);
  refused := false;
  begin
    perform set_config('screening_v2.r1_consent_release_change', 'on', true);
    update screening_v2.interview_round_consent_templates set is_active = true, title = title || ' x' where id = v_id;
  exception when raise_exception then refused := sqlerrm like '%immutable%';
  end;
  perform set_config('screening_v2.r1_consent_release_change', 'off', true);
  perform _r1_s09.assert('0148: even inside the selection, nothing but is_active may change', refused);
  refused := false;
  begin
    delete from screening_v2.interview_round_consent_templates where id = v_id;
  exception when raise_exception then refused := sqlerrm like '%immutable%';
  end;
  perform _r1_s09.assert('0148: a template row still cannot be deleted', refused);
  perform _r1_s09.assert('0148: the row is unchanged and inactive', (
    select not is_active and md5(body_md) = 'e8f74c283fd65622f5ab75a78294f8cf'
      from screening_v2.interview_round_consent_templates where id = v_id));
end;
$$;

-- 3. Privileges: the selection and the rollout are owner only; readiness is service_role.
do $$
begin
  perform _r1_s09.assert('0148: r1_select_consent_release and r1_set_staged_rollout are callable by no API role',
    not has_function_privilege('anon', 'screening_v2.r1_select_consent_release(text,text,timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_select_consent_release(text,text,timestamptz)', 'execute')
    and not has_function_privilege('service_role', 'screening_v2.r1_select_consent_release(text,text,timestamptz)', 'execute')
    and not has_function_privilege('anon', 'screening_v2.r1_set_staged_rollout(text,timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_set_staged_rollout(text,timestamptz)', 'execute')
    and not has_function_privilege('service_role', 'screening_v2.r1_set_staged_rollout(text,timestamptz)', 'execute'));
  perform _r1_s09.assert('0148: r1_staged_readiness is service_role only',
    has_function_privilege('service_role', 'screening_v2.r1_staged_readiness(timestamptz)', 'execute')
    and not has_function_privilege('anon', 'screening_v2.r1_staged_readiness(timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_staged_readiness(timestamptz)', 'execute'));
end;
$$;

-- 4. Admission, the guards, the activation, re-consent and the rollback.
do $$
declare
  staged constant text := '2026-12-02.1';
  legacy constant text := '2026-10-16.1';
  a constant timestamptz := '2048-01-10 10:00:00+00';
  b constant timestamptz := '2048-02-10 10:00:00+00';
  c constant timestamptz := '2048-03-10 10:00:00+00';
  res jsonb;
  ready jsonb;
  v_round uuid;
  v_session uuid;
begin
  -- While the release is inactive, a consent to the notice in force still admits.
  v_round := _r1_s09.send(10, a);
  perform _r1_s09.consent(v_round, legacy, a);
  res := _r1_s09.admit(v_round, a, 'a10');
  perform _r1_s09.assert('0148 dark: a consent to 2026-10-16.1 admits while the staged release is inactive',
    coalesce(res->>'status' = 'ok', false), res::text);
  v_session := (res->>'session_id')::uuid;

  -- The guards: bad pairs, open admission, a live session; none changes anything.
  foreach res in array array[
    screening_v2.r1_select_consent_release(legacy, legacy, a),
    screening_v2.r1_select_consent_release('2026-10-06.1', staged, a),
    screening_v2.r1_select_consent_release(legacy, '9999-01-01.1', a),
    screening_v2.r1_select_consent_release(null, staged, a),
    screening_v2.r1_set_staged_rollout('sideways', a)
  ] loop
    perform _r1_s09.assert('0148: only 2026-10-16.1 <-> 2026-12-02.1 (and staged | legacy) may be asked for',
      coalesce(res->>'status' = 'invalid_request', false), res::text);
  end loop;
  res := screening_v2.r1_select_consent_release(legacy, staged, a);
  perform _r1_s09.assert('0148: the selection refuses while admission is open',
    coalesce(res->>'status' = 'not_paused', false) and _r1_s09.in_force('en-IN') = legacy, res::text);
  perform _r1_s09.set_paused(true);
  res := screening_v2.r1_select_consent_release(legacy, staged, a);
  perform _r1_s09.assert('0148: the selection refuses while an R1 session is live',
    coalesce(res->>'status' = 'sessions_live', false) and _r1_s09.in_force('en-IN') = legacy, res::text);
  res := screening_v2.r1_set_staged_rollout('staged', a);
  perform _r1_s09.assert('0148: the rollout refuses while an R1 session is live, and changes nothing',
    coalesce(res->>'status' = 'hold_refused' and res->'hold'->>'status' = 'sessions_live', false)
      and _r1_s09.hold() = 65 and _r1_s09.in_force('en-IN') = legacy, res::text);
  perform _r1_s09.end_session(v_session);

  -- Readiness, dark: not ready; the round consented to the old notice is in the inventory.
  ready := screening_v2.r1_staged_readiness(b);
  perform _r1_s09.assert('0148 dark: readiness says not ready at hold 65 with 2026-10-16.1 in force',
    coalesce(ready->>'status' = 'ok' and not (ready->>'ready')::boolean
      and (ready->>'hold_minutes')::int = 65 and (ready->>'usage_max_seconds')::numeric = 2190
      and ready->>'notice_in_force' = legacy and ready->>'staged_release' = staged
      and (ready->'inventory'->>'live_sessions')::int = 0
      and (ready->'inventory'->'consent_not_on_staged_release'->>'browser')::int >= 1, false), ready::text);
  perform _r1_s09.assert('0148: readiness names no id', ready::text !~* '48000000-');

  -- The activation: hold and notice together.
  res := screening_v2.r1_set_staged_rollout('staged', b);
  perform _r1_s09.assert('0148 activate: the hold is 85 and 2026-12-02.1 is in force for both audiences',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean
      and res->'hold'->>'status' = 'ok' and res->'notice'->>'status' = 'ok', false)
      and _r1_s09.hold() = 85
      and _r1_s09.in_force('en-IN') = staged and _r1_s09.in_force('en-IN-x-staff') = staged
      and (select count(*) = 2 from screening_v2.interview_round_consent_templates
            where version = legacy and is_active), res::text);
  ready := screening_v2.r1_staged_readiness(b);
  perform _r1_s09.assert('0148 activate: readiness says ready (hold 85, bound 2490 s, staged notice)',
    coalesce((ready->>'ready')::boolean and (ready->>'hold_minutes')::int = 85
      and (ready->>'usage_max_seconds')::numeric = 2490 and ready->>'notice_in_force' = staged, false), ready::text);
  res := screening_v2.r1_set_staged_rollout('staged', b);
  perform _r1_s09.assert('0148 activate: asking again is a no-op, never a second change',
    coalesce(res->>'status' = 'ok' and not (res->>'changed')::boolean, false)
      and _r1_s09.hold() = 85 and _r1_s09.in_force('en-IN') = staged, res::text);
  res := screening_v2.r1_select_consent_release(legacy, staged, b);
  perform _r1_s09.assert('0148 activate: the selection alone is idempotent too',
    coalesce(res->>'status' = 'ok' and not (res->>'changed')::boolean, false), res::text);

  -- A consent to the old notice no longer admits (re-consent); a consent to the new one does.
  perform _r1_s09.set_paused(false);
  v_round := _r1_s09.send(11, b);
  perform _r1_s09.consent(v_round, legacy, b);
  res := _r1_s09.admit(v_round, b, 'b11');
  perform _r1_s09.assert('0148 activate: a consent to 2026-10-16.1 must be given again (consent_missing)',
    coalesce(res->>'status' = 'consent_missing', false), res::text);
  v_round := _r1_s09.send(12, b);
  perform _r1_s09.consent(v_round, staged, b);
  res := _r1_s09.admit(v_round, b, 'b12');
  perform _r1_s09.assert('0148 activate: a consent to 2026-12-02.1 admits',
    coalesce(res->>'status' = 'ok', false), res::text);
  perform _r1_s09.end_session((res->>'session_id')::uuid);
  -- A pending round whose consent is to the staged notice: the rollback must see it (S09 review).
  v_round := _r1_s09.send(14, b);
  perform _r1_s09.consent(v_round, staged, b);

  -- The rollback: both back, the staged rows stay (immutable), inactive.
  perform _r1_s09.set_paused(true);
  res := screening_v2.r1_set_staged_rollout('legacy', c);
  perform _r1_s09.assert('0148 rollback: the hold is 65 and 2026-10-16.1 is in force again',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean, false)
      and _r1_s09.hold() = 65 and _r1_s09.in_force('en-IN') = legacy and _r1_s09.in_force('en-IN-x-staff') = legacy
      and (select count(*) = 2 from screening_v2.interview_round_consent_templates
            where version = staged and not is_active), res::text);
  ready := screening_v2.r1_staged_readiness(c);
  perform _r1_s09.assert('0148 rollback: readiness counts the pending consents to 2026-12-02.1',
    coalesce(not (ready->>'ready')::boolean
      and (ready->'inventory'->'consent_on_staged_release'->>'browser')::int >= 1, false), ready::text);
  perform _r1_s09.set_paused(false);
  v_round := _r1_s09.send(13, c);
  perform _r1_s09.consent(v_round, legacy, c);
  res := _r1_s09.admit(v_round, c, 'c13');
  perform _r1_s09.assert('0148 rollback: a consent to 2026-10-16.1 admits again',
    coalesce(res->>'status' = 'ok', false), res::text);
  perform _r1_s09.end_session((res->>'session_id')::uuid);
end;
$$;

-- 5. All or nothing, and never over a release it was not cut from. LAST: the fixture release below
-- is active and immutable, so nothing after it in this file may expect 2026-10-16.1 in force.
do $$
declare
  staged constant text := '2026-12-02.1';
  legacy constant text := '2026-10-16.1';
  d constant timestamptz := '2048-03-20 10:00:00+00';
  res jsonb;
begin
  -- A later release in force (as M035's Meet notice would be): the staged notice must not hide it.
  insert into screening_v2.interview_round_consent_templates (version, locale, title, body_md, required_consents, is_active)
  select '2026-12-01.9', t.locale, t.title, t.body_md || ' (0148 fixture)', t.required_consents, true
    from screening_v2.interview_round_consent_templates t where t.version = legacy;
  perform _r1_s09.set_paused(true);
  res := screening_v2.r1_select_consent_release(legacy, staged, d);
  perform _r1_s09.assert('0148: the staged notice never replaces a release it was not cut from',
    coalesce(res->>'status' = 'release_conflict' and res->>'version' = '2026-12-01.9', false), res::text);
  res := screening_v2.r1_set_staged_rollout('staged', d);
  perform _r1_s09.assert('0148: a refused notice undoes the hold it followed (all or nothing)',
    coalesce(res->>'status' = 'notice_refused' and res->'notice'->>'status' = 'release_conflict', false)
      and _r1_s09.hold() = 65
      and (select count(*) = 2 from screening_v2.interview_round_consent_templates
            where version = staged and not is_active), res::text);
end;
$$;

rollback;
