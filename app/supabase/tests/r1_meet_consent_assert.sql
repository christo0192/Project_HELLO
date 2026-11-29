-- Executed by scripts/test-r1-foundation.sh inside the complete 0001..latest Supabase schema, LAST
-- (after the 0148 block). Covers migration 0149 (M035 S10): the two Meet-aware notice releases,
-- shipped INACTIVE (legacy + Meet, staged + Meet); the square of notices in force (length x Meet
-- wording) and every step along its edges through r1_select_consent_release; the owner's Meet switch
-- (r1_set_meet_notice); M037's all-or-nothing rollout (r1_set_staged_rollout) keeping the Meet
-- wording in force; readiness under either staged notice (r1_staged_readiness); the refusals.
--
-- ONE transaction, rolled back at the end: the notice in force, the hold and every fixture are gone
-- afterwards. Fixtures live in 49000000-... and book only far-future months (2049-01..06) that no
-- other suite touches.
begin;

create schema if not exists _r1_s10;
create or replace function _r1_s10.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  -- `is not true`, not `not`: a NULL condition must fail, never pass silently.
  if p_ok is not true then raise exception 'R1 0149 FAIL: % (%)', p_label, p_detail; end if;
  raise notice 'R1 0149 PASS: %', p_label;
end;
$$;
create or replace function _r1_s10.u(p_n integer) returns uuid language sql immutable as $$
  select ('49000000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid;
$$;
create or replace function _r1_s10.digest(p_tag text) returns text language sql immutable as $$
  select encode(sha256(convert_to('r1-0149-' || p_tag, 'UTF8')), 'hex');
$$;
-- The four corners, by name, from the migration's one place.
create or replace function _r1_s10.v(p_staged boolean, p_meet boolean) returns text language sql stable as $$
  select screening_v2.r1_consent_release_for(p_staged, p_meet);
$$;
create or replace function _r1_s10.hold() returns integer language sql stable as $$
  select admission_hold_minutes from screening_v2.r1_settings where singleton;
$$;
create or replace function _r1_s10.set_paused(p_paused boolean) returns void language sql as $$
  update screening_v2.r1_settings set paused = p_paused where singleton;
$$;
-- The notice every "newest notice" rule reads (0117 .. 0147): max(version) over ACTIVE rows.
create or replace function _r1_s10.in_force(p_locale text) returns text language sql stable as $$
  select t.version from screening_v2.interview_round_consent_templates t
   where t.is_active and t.locale = p_locale
     and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x
                       where x.is_active);
$$;
-- True when p_version is in force for both audiences and no other release above 2026-10-16.1 is
-- active (the one-release-above-legacy invariant of the selection), with the legacy rows active.
create or replace function _r1_s10.only(p_version text) returns boolean language sql stable as $$
  select coalesce(_r1_s10.in_force('en-IN') = p_version and _r1_s10.in_force('en-IN-x-staff') = p_version, false)
     and (select count(*) = 2 from screening_v2.interview_round_consent_templates
           where version = _r1_s10.v(false, false) and is_active)
     and not exists (select 1 from screening_v2.interview_round_consent_templates
                      where is_active and version > _r1_s10.v(false, false) and version <> p_version);
$$;
-- A fresh candidate and its Send at p_at; the link stays valid for 40 days. A Send needs admission
-- open, so a paused setting is lifted for the Send only and put back.
create or replace function _r1_s10.send(p_n integer, p_at timestamptz) returns uuid language plpgsql as $$
declare v_role uuid; v_res jsonb; v_paused boolean;
begin
  select paused into v_paused from screening_v2.r1_settings where singleton;
  perform _r1_s10.set_paused(false);
  select r.id into v_role from screening_v2.roles r where r.interview_kind = 'sales_r1' order by r.id limit 1;
  insert into screening_v2.candidates (id, role_id, name) values (_r1_s10.u(p_n), v_role, 'r1 0149 ' || p_n);
  v_res := screening_v2.r1_send_round(_r1_s10.u(p_n), v_role, _r1_s10.u(1), _r1_s10.digest('link-' || p_n),
                                      null, p_at + interval '40 days', p_at);
  if v_res->>'status' is distinct from 'ok' then raise exception 'R1 0149 setup: send %', v_res; end if;
  perform _r1_s10.set_paused(v_paused);
  return (v_res->>'id')::uuid;
end;
$$;
-- A consent to release p_version (en-IN) given a minute before p_at.
create or replace function _r1_s10.consent(p_round uuid, p_version text, p_at timestamptz) returns void language sql as $$
  insert into screening_v2.interview_round_consents (round_id, template_id, consents, granted_at)
  select p_round, t.id, t.required_consents, p_at - interval '1 minute'
    from screening_v2.interview_round_consent_templates t
   where t.version = p_version and t.locale = 'en-IN';
$$;
create or replace function _r1_s10.admit(p_round uuid, p_at timestamptz, p_tag text) returns jsonb language sql as $$
  select screening_v2.r1_admit_attempt(p_round, _r1_s10.digest('nonce-' || p_tag), p_at);
$$;
create or replace function _r1_s10.end_session(p_session uuid) returns void language sql as $$
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'provider_error' where id = p_session;
$$;
-- Admission open: a consent to p_version admits (ok) or must be given again (consent_missing).
-- A started session is ended at once so the next paused step sees nothing live.
create or replace function _r1_s10.try(p_n integer, p_version text, p_at timestamptz) returns text language plpgsql as $$
declare v_round uuid; v_res jsonb;
begin
  perform _r1_s10.set_paused(false);
  v_round := _r1_s10.send(p_n, p_at);
  perform _r1_s10.consent(v_round, p_version, p_at);
  v_res := _r1_s10.admit(v_round, p_at, 't' || p_n);
  if v_res->>'session_id' is not null then perform _r1_s10.end_session((v_res->>'session_id')::uuid); end if;
  perform _r1_s10.set_paused(true);
  return v_res->>'status';
end;
$$;

-- Base state: nothing live, R1 on, one slot, an allocation far above anything below.
do $$
begin
  insert into auth.users (id, email) values (_r1_s10.u(1), 'r1-0149-assert@example.test') on conflict (id) do nothing;
  if not exists (select 1 from screening_v2.roles where interview_kind = 'sales_r1') then
    insert into screening_v2.roles (id, title, interview_kind) values (_r1_s10.u(2), 'R1 0149 role', 'sales_r1');
  end if;
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'provider_error'
   where interview_round_id is not null and status in ('created', 'waiting', 'in_progress');
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 1,
         monthly_cap_minutes = 100000, pause_line_minutes = 100000,
         dashboard_minutes = 0, dashboard_read_at = null, dashboard_estimate_baseline = null
   where singleton;
  -- The shipped state of the notices, as the 0148 block sets it: earlier suites leave fixture
  -- releases active ('9001', '9002' of r1_foundation_assert.sql) and the rows are immutable. Inside
  -- this rolled-back transaction only, every active release above 2026-10-16.1 is turned off through
  -- the selection's own marker, so 2026-10-16.1 is the notice in force, as on a fresh database.
  perform set_config('screening_v2.r1_consent_release_change', 'on', true);
  update screening_v2.interview_round_consent_templates
     set is_active = false
   where is_active and version > '2026-10-16.1';
  perform set_config('screening_v2.r1_consent_release_change', 'off', true);
end;
$$;

-- 1. The shipped releases: four rows, inactive, titles and keys of their bases, the signed bodies.
do $$
declare
  legacy constant text := _r1_s10.v(false, false);
  staged constant text := _r1_s10.v(true, false);
  legacy_meet constant text := _r1_s10.v(false, true);
  staged_meet constant text := _r1_s10.v(true, true);
begin
  perform _r1_s10.assert('0149: the four corners are 2026-10-16.1, 2026-12-02.1 and two later Meet releases',
    legacy = '2026-10-16.1' and staged = '2026-12-02.1'
      and legacy_meet > staged and staged_meet > staged and legacy_meet <> staged_meet,
    concat_ws(' ', legacy, staged, legacy_meet, staged_meet));
  perform _r1_s10.assert('0149: each Meet release ships exactly the candidate and staff rows, all INACTIVE', (
    select count(*) = 4
       and count(*) filter (where not is_active) = 4
       and count(distinct version || '/' || locale) = 4
       and count(*) filter (where locale in ('en-IN', 'en-IN-x-staff')) = 4
      from screening_v2.interview_round_consent_templates where version in (legacy_meet, staged_meet)));
  perform _r1_s10.assert('0149: the bodies are the shipped text (md5 digests)', (
    select count(*) = 4 from screening_v2.interview_round_consent_templates
     where (version = legacy_meet and locale = 'en-IN' and md5(body_md) = '9a82962961515c8497a5e4d71554897a')
        or (version = legacy_meet and locale = 'en-IN-x-staff' and md5(body_md) = '87d6931a1376a24f9ccc4a5f28225fbd')
        or (version = staged_meet and locale = 'en-IN' and md5(body_md) = '5897201cbd42a64545bb0adc9bbada35')
        or (version = staged_meet and locale = 'en-IN-x-staff' and md5(body_md) = '63de97a6c05cd212118ec54989c47baa')));
  perform _r1_s10.assert('0149: each Meet release keeps the titles and keys of the release it is cut from', (
    select count(*) = 4
      from screening_v2.interview_round_consent_templates t
      join screening_v2.interview_round_consent_templates b
        on b.locale = t.locale
       and b.version = case t.version when legacy_meet then legacy else staged end
     where t.version in (legacy_meet, staged_meet)
       and t.title = b.title and t.required_consents = b.required_consents));
  perform _r1_s10.assert('0149: the two Meet bodies differ only in the length, as 0148 differs from 0129', (
    select count(*) = 2
      from screening_v2.interview_round_consent_templates t
      join screening_v2.interview_round_consent_templates b on b.locale = t.locale and b.version = legacy_meet
     where t.version = staged_meet
       and t.body_md = replace(b.body_md, 'for about 30 minutes.', 'for about 35 minutes.')
       and t.body_md like '%speaks with you by voice for about 35 minutes.%'
       and b.body_md like '%speaks with you by voice for about 30 minutes.%'));
  perform _r1_s10.assert('0149: every Meet body names Lexy, never Dex, and describes the Google Meet', (
    select count(*) = 4
      from screening_v2.interview_round_consent_templates
     where version in (legacy_meet, staged_meet)
       and body_md like '%An AI interviewer named Lexy, not a person%'
       and body_md like '%joins the Google Meet as a guest participant named "Lexy"%'
       and body_md like '%If you booked on our booking page, the meeting is open to anyone who has its link.%'
       and body_md !~ '\mDex\M'));
  perform _r1_s10.assert('0149: 2026-10-16.1 is still the notice in force for both audiences', _r1_s10.only(legacy),
    coalesce(_r1_s10.in_force('en-IN'), '<none>'));
end;
$$;

-- 2. Still immutable, except is_active inside r1_select_consent_release.
do $$
declare
  v_id uuid;
  refused boolean;
begin
  select id into v_id from screening_v2.interview_round_consent_templates
   where version = _r1_s10.v(true, true) and locale = 'en-IN';
  refused := false;
  begin
    update screening_v2.interview_round_consent_templates set is_active = true where id = v_id;
  exception when raise_exception then refused := sqlerrm like '%immutable%';
  end;
  perform _r1_s10.assert('0149: is_active of a Meet row cannot be changed by a direct UPDATE', refused);
  refused := false;
  begin
    perform set_config('screening_v2.r1_consent_release_change', 'on', true);
    update screening_v2.interview_round_consent_templates set body_md = body_md || ' x' where id = v_id;
  exception when raise_exception then refused := sqlerrm like '%immutable%';
  end;
  perform set_config('screening_v2.r1_consent_release_change', 'off', true);
  perform _r1_s10.assert('0149: even inside the selection, a Meet body cannot change', refused);
  refused := false;
  begin
    delete from screening_v2.interview_round_consent_templates where id = v_id;
  exception when raise_exception then refused := sqlerrm like '%immutable%';
  end;
  perform _r1_s10.assert('0149: a Meet row cannot be deleted', refused);
  perform _r1_s10.assert('0149: the row is unchanged and inactive', (
    select not is_active and md5(body_md) = '5897201cbd42a64545bb0adc9bbada35'
      from screening_v2.interview_round_consent_templates where id = v_id));
end;
$$;

-- 3. Privileges: the selection, the Meet switch, the rollout and the version lookup are owner only;
-- readiness is service_role.
do $$
declare
  fn text;
  api_role text;
begin
  foreach fn in array array[
    'screening_v2.r1_consent_release_for(boolean,boolean)',
    'screening_v2.r1_select_consent_release(text,text,timestamptz)',
    'screening_v2.r1_set_meet_notice(text,timestamptz)',
    'screening_v2.r1_set_staged_rollout(text,timestamptz)'
  ] loop
    foreach api_role in array array['anon', 'authenticated', 'service_role'] loop
      perform _r1_s10.assert('0149: ' || fn || ' is not callable by ' || api_role,
        not has_function_privilege(api_role, fn, 'execute'));
    end loop;
  end loop;
  perform _r1_s10.assert('0149: r1_staged_readiness is service_role only',
    has_function_privilege('service_role', 'screening_v2.r1_staged_readiness(timestamptz)', 'execute')
    and not has_function_privilege('anon', 'screening_v2.r1_staged_readiness(timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_staged_readiness(timestamptz)', 'execute'));
end;
$$;

-- 4. The square: every edge both ways, the refused steps, the guards, idempotent repeats,
-- re-consent and readiness.
do $$
declare
  legacy constant text := _r1_s10.v(false, false);
  staged constant text := _r1_s10.v(true, false);
  legacy_meet constant text := _r1_s10.v(false, true);
  staged_meet constant text := _r1_s10.v(true, true);
  a constant timestamptz := '2049-01-10 10:00:00+00';
  b constant timestamptz := '2049-02-10 10:00:00+00';
  c constant timestamptz := '2049-03-10 10:00:00+00';
  d constant timestamptz := '2049-04-10 10:00:00+00';
  e constant timestamptz := '2049-05-10 10:00:00+00';
  res jsonb;
  ready jsonb;
  v_round uuid;
  v_session uuid;
  st text;
begin
  -- Refused requests: diagonals, the draft's old version, unknown modes, nulls. None changes anything.
  foreach res in array array[
    screening_v2.r1_select_consent_release(legacy, staged_meet, a),
    screening_v2.r1_select_consent_release(staged_meet, legacy, a),
    screening_v2.r1_select_consent_release(staged, legacy_meet, a),
    screening_v2.r1_select_consent_release(legacy_meet, staged, a),
    screening_v2.r1_select_consent_release(legacy_meet, legacy_meet, a),
    screening_v2.r1_select_consent_release('2026-12-01.1', legacy_meet, a),
    screening_v2.r1_select_consent_release(legacy, null, a),
    screening_v2.r1_set_meet_notice('maybe', a),
    screening_v2.r1_set_meet_notice(null, a),
    screening_v2.r1_set_meet_notice('on', null)
  ] loop
    perform _r1_s10.assert('0149: only an edge of the square (and on | off) may be asked for',
      coalesce(res->>'status' = 'invalid_request', false) and _r1_s10.only(legacy), res::text);
  end loop;

  -- The guards of the Meet switch: open admission, then a live session.
  perform _r1_s10.set_paused(false);
  res := screening_v2.r1_set_meet_notice('on', a);
  perform _r1_s10.assert('0149: the Meet switch refuses while admission is open',
    coalesce(res->>'status' = 'not_paused', false) and _r1_s10.only(legacy), res::text);
  v_round := _r1_s10.send(10, a);
  perform _r1_s10.consent(v_round, legacy, a);
  res := _r1_s10.admit(v_round, a, 'a10');
  perform _r1_s10.assert('0149 dark: a consent to 2026-10-16.1 admits while both Meet releases are inactive',
    coalesce(res->>'status' = 'ok', false), res::text);
  v_session := (res->>'session_id')::uuid;
  perform _r1_s10.set_paused(true);
  res := screening_v2.r1_set_meet_notice('on', a);
  perform _r1_s10.assert('0149: the Meet switch refuses while an R1 session is live',
    coalesce(res->>'status' = 'sessions_live', false) and _r1_s10.only(legacy), res::text);
  perform _r1_s10.end_session(v_session);
  res := screening_v2.r1_set_meet_notice('off', a);
  perform _r1_s10.assert('0149: switching the Meet wording off while it is off is a no-op',
    coalesce(res->>'status' = 'ok' and not (res->>'changed')::boolean, false) and _r1_s10.only(legacy), res::text);

  -- Readiness, dark: the staged notice of the plain wording, not ready.
  ready := screening_v2.r1_staged_readiness(a);
  perform _r1_s10.assert('0149 dark: readiness at hold 65 with 2026-10-16.1 in force is 0148''s answer',
    coalesce(ready->>'status' = 'ok' and not (ready->>'ready')::boolean
      and ready->>'notice_in_force' = legacy and ready->>'staged_release' = staged
      and ready->>'meet_wording' = 'off', false), ready::text);

  -- Edge legacy -> legacy + Meet: the Meet switch on, the length kept.
  res := screening_v2.r1_set_meet_notice('on', b);
  perform _r1_s10.assert('0149 L -> LM: the Meet wording is on, 30 minutes kept, the hold untouched',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean and res->>'version' = legacy_meet
      and res->>'previous_version' = legacy and res->>'meet_wording' = 'on' and res->>'length' = 'legacy', false)
      and _r1_s10.only(legacy_meet) and _r1_s10.hold() = 65, res::text);
  res := screening_v2.r1_set_meet_notice('on', b);
  perform _r1_s10.assert('0149 L -> LM: asking again is a no-op',
    coalesce(res->>'status' = 'ok' and not (res->>'changed')::boolean, false) and _r1_s10.only(legacy_meet), res::text);
  st := _r1_s10.try(11, legacy, b);
  perform _r1_s10.assert('0149 L -> LM: a consent to 2026-10-16.1 must be given again', st = 'consent_missing', st);
  st := _r1_s10.try(12, legacy_meet, b);
  perform _r1_s10.assert('0149 L -> LM: a consent to the legacy Meet notice admits', st = 'ok', st);
  -- A pending round consented to the legacy Meet notice: the staged activation must count it.
  v_round := _r1_s10.send(13, b);
  perform _r1_s10.consent(v_round, legacy_meet, b);
  ready := screening_v2.r1_staged_readiness(b);
  perform _r1_s10.assert('0149 LM: readiness targets the staged Meet notice and counts the pending legacy Meet consent',
    coalesce(not (ready->>'ready')::boolean and ready->>'notice_in_force' = legacy_meet
      and ready->>'staged_release' = staged_meet and ready->>'meet_wording' = 'on'
      and (ready->'inventory'->'consent_not_on_staged_release'->>'browser')::int >= 1, false), ready::text);
  -- The plain staged step is refused here (the Meet wording is in force), loudly and harmlessly.
  res := screening_v2.r1_select_consent_release(legacy, staged, b);
  perform _r1_s10.assert('0149 LM: the plain staged step is release_conflict (it would drop the Meet wording)',
    coalesce(res->>'status' = 'release_conflict' and res->>'version' = legacy_meet, false)
      and _r1_s10.only(legacy_meet), res::text);

  -- Edge legacy + Meet -> staged + Meet: M037's activation keeps the Meet wording.
  res := screening_v2.r1_set_staged_rollout('staged', c);
  perform _r1_s10.assert('0149 LM -> SM: the rollout sets hold 85 and the staged Meet notice',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean and res->>'meet_wording' = 'on'
      and res->'notice'->>'version' = staged_meet and res->'notice'->>'previous_version' = legacy_meet, false)
      and _r1_s10.hold() = 85 and _r1_s10.only(staged_meet), res::text);
  ready := screening_v2.r1_staged_readiness(c);
  perform _r1_s10.assert('0149 SM: readiness says ready under the staged Meet notice',
    coalesce((ready->>'ready')::boolean and ready->>'notice_in_force' = staged_meet
      and ready->>'staged_release' = staged_meet and (ready->>'hold_minutes')::int = 85, false), ready::text);
  perform _r1_s10.assert('0149: readiness names no id', ready::text !~* '49000000-');
  res := screening_v2.r1_set_staged_rollout('staged', c);
  perform _r1_s10.assert('0149 SM: the rollout again is a no-op',
    coalesce(res->>'status' = 'ok' and not (res->>'changed')::boolean, false)
      and _r1_s10.hold() = 85 and _r1_s10.only(staged_meet), res::text);
  st := _r1_s10.try(14, legacy_meet, c);
  perform _r1_s10.assert('0149 LM -> SM: a consent to the legacy Meet notice must be given again', st = 'consent_missing', st);
  st := _r1_s10.try(15, staged_meet, c);
  perform _r1_s10.assert('0149 LM -> SM: a consent to the staged Meet notice admits', st = 'ok', st);

  -- Edge staged + Meet -> staged: the Meet wording off, 35 minutes kept, still ready.
  res := screening_v2.r1_set_meet_notice('off', c);
  perform _r1_s10.assert('0149 SM -> S: the Meet wording is off, 35 minutes and hold 85 kept',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean and res->>'version' = staged
      and res->>'length' = 'staged', false)
      and _r1_s10.hold() = 85 and _r1_s10.only(staged), res::text);
  ready := screening_v2.r1_staged_readiness(c);
  perform _r1_s10.assert('0149 S: readiness says ready under 2026-12-02.1, as in production today',
    coalesce((ready->>'ready')::boolean and ready->>'staged_release' = staged
      and ready->>'meet_wording' = 'off', false), ready::text);
  st := _r1_s10.try(16, staged_meet, c);
  perform _r1_s10.assert('0149 SM -> S: a consent to the staged Meet notice must be given again', st = 'consent_missing', st);

  -- M037's emergency rollback from the live production state (2026-12-02.1, hold 85), Meet wording
  -- off: ONE call lands on 2026-10-16.1 with hold 65. Then the activation puts it back.
  perform _r1_s10.assert('0149 S: the starting point is production''s (2026-12-02.1 in force, hold 85)',
    _r1_s10.only(staged) and _r1_s10.hold() = 85);
  res := screening_v2.r1_set_staged_rollout('legacy', c);
  perform _r1_s10.assert('0149 S -> L: one r1_set_staged_rollout(''legacy'') sets hold 65 and 2026-10-16.1',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean and res->>'mode' = 'legacy'
      and res->>'meet_wording' = 'off' and res->'notice'->>'version' = legacy
      and res->'notice'->>'previous_version' = staged and res->'hold'->>'status' = 'ok', false)
      and _r1_s10.hold() = 65 and _r1_s10.only(legacy), res::text);
  ready := screening_v2.r1_staged_readiness(c);
  perform _r1_s10.assert('0149: readiness keeps 0148''s keys and types (meet_wording is on | off)',
    jsonb_typeof(ready->'ready') = 'boolean' and jsonb_typeof(ready->'hold_minutes') = 'number'
      and jsonb_typeof(ready->'usage_max_seconds') = 'number'
      and jsonb_typeof(ready->'notice_in_force') = 'string' and jsonb_typeof(ready->'inventory') = 'object'
      and jsonb_typeof(ready->'staged_release') = 'string' and jsonb_typeof(ready->'paused') = 'boolean'
      and ready->>'status' = 'ok' and ready->>'meet_wording' = 'off'
      and (ready->>'hold_minutes')::int = 65 and ready->>'notice_in_force' = legacy
      and not (ready->>'ready')::boolean
      and ready->'inventory' ?& array['live_sessions', 'meet_live', 'meet_armed_without_session',
                                      'short_slots', 'consent_not_on_staged_release',
                                      'consent_on_staged_release'], ready::text);
  res := screening_v2.r1_set_staged_rollout('staged', c);
  perform _r1_s10.assert('0149 L -> S: and one r1_set_staged_rollout(''staged'') puts it back',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean, false)
      and _r1_s10.hold() = 85 and _r1_s10.only(staged), res::text);

  -- Edge staged -> staged + Meet: production's way in (staged is live there).
  res := screening_v2.r1_set_meet_notice('on', d);
  perform _r1_s10.assert('0149 S -> SM: the Meet wording on under the staged length',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean and res->>'version' = staged_meet, false)
      and _r1_s10.hold() = 85 and _r1_s10.only(staged_meet), res::text);
  -- A pending round consented to the staged Meet notice: the rollback must count it.
  v_round := _r1_s10.send(17, d);
  perform _r1_s10.consent(v_round, staged_meet, d);

  -- Edge staged + Meet -> legacy + Meet: M037's rollback keeps the Meet wording.
  res := screening_v2.r1_set_staged_rollout('legacy', d);
  perform _r1_s10.assert('0149 SM -> LM: the rollback sets hold 65 and the legacy Meet notice',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean and res->>'meet_wording' = 'on'
      and res->'notice'->>'version' = legacy_meet, false)
      and _r1_s10.hold() = 65 and _r1_s10.only(legacy_meet), res::text);
  ready := screening_v2.r1_staged_readiness(d);
  perform _r1_s10.assert('0149 SM -> LM: readiness counts the pending consents to the staged Meet notice',
    coalesce(not (ready->>'ready')::boolean
      and (ready->'inventory'->'consent_on_staged_release'->>'browser')::int >= 1, false), ready::text);
  st := _r1_s10.try(18, staged_meet, d);
  perform _r1_s10.assert('0149 SM -> LM: a consent to the staged Meet notice must be given again', st = 'consent_missing', st);
  st := _r1_s10.try(19, legacy_meet, d);
  perform _r1_s10.assert('0149 SM -> LM: a consent to the legacy Meet notice admits again', st = 'ok', st);

  -- Edge legacy + Meet -> legacy: the Meet wording off, back where production started on CI.
  res := screening_v2.r1_set_meet_notice('off', e);
  perform _r1_s10.assert('0149 LM -> L: the Meet wording is off, 2026-10-16.1 in force, all three others inactive',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean and res->>'version' = legacy, false)
      and _r1_s10.hold() = 65 and _r1_s10.only(legacy)
      and (select count(*) = 6 from screening_v2.interview_round_consent_templates
            where version in (staged, legacy_meet, staged_meet) and not is_active), res::text);
  -- The selection alone, explicitly: L -> S -> L still work as 0148 shipped them.
  res := screening_v2.r1_select_consent_release(legacy, staged, e);
  perform _r1_s10.assert('0149: the plain staged edge still works through the selection',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean, false) and _r1_s10.only(staged), res::text);
  res := screening_v2.r1_select_consent_release(staged, legacy, e);
  perform _r1_s10.assert('0149: and its rollback',
    coalesce(res->>'status' = 'ok' and (res->>'changed')::boolean, false) and _r1_s10.only(legacy), res::text);
  st := _r1_s10.try(20, legacy, e);
  perform _r1_s10.assert('0149 LM -> L: a consent to 2026-10-16.1 admits again', st = 'ok', st);
  -- Past consent rows are history: every consent written above is still there, unchanged.
  perform _r1_s10.assert('0149: no consent row was rewritten or deleted by any step', (
    select count(*) = 11 and count(*) filter (where c.withdrawn_at is null) = 11
      from screening_v2.interview_round_consents c
      join screening_v2.interview_rounds r on r.id = c.round_id
     where r.candidate_id::text like '49000000-%'));
end;
$$;

-- 5. The other refusals of the Meet switch (meet_live, release_unavailable, settings_missing) and
-- states that are not a clean corner. Each case runs in a sub-transaction that is undone at once
-- (raise P0099), so the shipped corner, 2026-10-16.1 in force with nothing above it, is back after
-- each. 0149's verification block runs only inside the migration (re-running the file here would
-- abort this suite under ON_ERROR_STOP on the first refusal), so the bad states it refuses are
-- covered through the functions, which must answer release_conflict, never ok.
do $$
declare
  legacy constant text := _r1_s10.v(false, false);
  staged constant text := _r1_s10.v(true, false);
  legacy_meet constant text := _r1_s10.v(false, true);
  staged_meet constant text := _r1_s10.v(true, true);
  g constant timestamptz := '2049-06-01 10:00:00+00';
  res jsonb;
  res2 jsonb;
  res3 jsonb;
  v_round uuid;
begin
  perform _r1_s10.set_paused(true);
  perform _r1_s10.assert('0149 refusals: the start is the shipped corner', _r1_s10.only(legacy) and _r1_s10.hold() = 65);

  -- meet_live: a Meet booking in a call.
  v_round := _r1_s10.send(30, g);
  begin
    insert into screening_v2.r1_meet_bookings
    select * from jsonb_populate_record(null::screening_v2.r1_meet_bookings, jsonb_build_object(
      'id', _r1_s10.u(31),
      'ashby_interview_event_id', _r1_s10.u(32),
      'ashby_schedule_id', _r1_s10.u(33)::text,
      'ashby_application_id', _r1_s10.u(34)::text,
      'ashby_interview_stage_id', _r1_s10.u(35)::text,
      'ashby_interview_id', _r1_s10.u(36)::text,
      'ashby_scheduled_by_user_id', _r1_s10.u(37)::text,
      'ashby_updated_at', '2049-05-30T09:00:00+00:00',
      'candidate_id', _r1_s10.u(30),
      'round_id', v_round,
      'objective_profile', 'r1_dex_sales',
      'status', 'in_call',
      'reason', 'eligible',
      'version', 0,
      'key_attempt', 0,
      'meet_url', 'https://meet.google.com/abc-defg-hij',
      'start_at', '2049-06-01T09:45:00+00:00',
      'end_at', '2049-06-01T10:30:00+00:00',
      'recall_bot_id', _r1_s10.u(38),
      'ticket_arms', 0,
      'session_id', null,
      'source', 'ashby',
      'move_count', 0,
      'created_at', '2049-05-30T09:00:00+00:00',
      'updated_at', '2049-05-30T09:00:00+00:00'));
    res := screening_v2.r1_set_meet_notice('on', g);
    raise exception 'undo' using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
  perform _r1_s10.assert('0149: the Meet switch refuses while a Meet bot is in a call',
    coalesce(res->>'status' = 'meet_live' and (res->>'live_bookings')::int = 1, false)
      and _r1_s10.only(legacy), coalesce(res::text, '<none>'));

  -- release_unavailable: the target's keys differ from the release it replaces. The rows are
  -- immutable, so the trigger is lifted inside the undone sub-transaction only.
  begin
    alter table screening_v2.interview_round_consent_templates
      disable trigger trg_interview_round_consent_templates_immutable;
    update screening_v2.interview_round_consent_templates
       set required_consents = '["ai_interview"]'::jsonb
     where version = legacy_meet and locale = 'en-IN';
    res := screening_v2.r1_set_meet_notice('on', g);
    raise exception 'undo' using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
  perform _r1_s10.assert('0149: the Meet switch refuses a target without both audiences on the same keys',
    coalesce(res->>'status' = 'release_unavailable', false) and _r1_s10.only(legacy)
      and (select count(*) = 2 from screening_v2.interview_round_consent_templates
            where version = legacy_meet
              and required_consents = '["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]'::jsonb),
    coalesce(res::text, '<none>'));

  -- settings_missing: no r1_settings row.
  begin
    delete from screening_v2.r1_settings where singleton;
    res := screening_v2.r1_set_meet_notice('on', g);
    res2 := screening_v2.r1_select_consent_release(legacy, legacy_meet, g);
    raise exception 'undo' using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
  perform _r1_s10.assert('0149: the Meet switch and the selection answer settings_missing without the settings row',
    coalesce(res->>'status' = 'settings_missing' and res2->>'status' = 'settings_missing', false)
      and _r1_s10.only(legacy), coalesce(res::text || ' ' || res2::text, '<none>'));

  -- Not a clean corner (1): a second release above 2026-10-16.1 active (2026-12-02.1 and
  -- 2026-12-03.1 together, reachable only by hand). Nothing may answer ok, not even "already there".
  begin
    perform set_config('screening_v2.r1_consent_release_change', 'on', true);
    update screening_v2.interview_round_consent_templates set is_active = true
     where version in (staged, legacy_meet);
    perform set_config('screening_v2.r1_consent_release_change', 'off', true);
    res := screening_v2.r1_set_meet_notice('on', g);
    res2 := screening_v2.r1_set_meet_notice('off', g);
    res3 := screening_v2.r1_set_staged_rollout('staged', g);
    perform _r1_s10.assert('0149 mixed: two releases above legacy are refused by the switch both ways and by the rollout',
      coalesce(res->>'status' = 'release_conflict' and res->>'clean' = 'false'
        and res2->>'status' = 'release_conflict'
        and res3->>'status' = 'notice_refused' and res3->'notice'->>'status' = 'release_conflict', false)
        and _r1_s10.hold() = 65
        and (select count(*) = 6 from screening_v2.interview_round_consent_templates
              where version in (legacy, staged, legacy_meet) and is_active),
      res::text || ' ' || res2::text || ' ' || res3::text);
    res := screening_v2.r1_select_consent_release(legacy, legacy_meet, g);
    perform _r1_s10.assert('0149 mixed: the exact step to the release already on top is refused too',
      coalesce(res->>'status' = 'release_conflict', false), res::text);
    raise exception 'undo' using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;

  -- Not a clean corner (2): one audience of a Meet release active without the other.
  begin
    perform set_config('screening_v2.r1_consent_release_change', 'on', true);
    update screening_v2.interview_round_consent_templates set is_active = true
     where version = staged_meet and locale = 'en-IN';
    perform set_config('screening_v2.r1_consent_release_change', 'off', true);
    res := screening_v2.r1_set_meet_notice('on', g);
    res2 := screening_v2.r1_set_meet_notice('off', g);
    res3 := screening_v2.r1_set_staged_rollout('legacy', g);
    perform _r1_s10.assert('0149 mixed: one audience active without the other is refused, never ok',
      coalesce(res->>'status' = 'release_conflict' and res->>'version' = staged_meet
        and res2->>'status' = 'release_conflict'
        and res3->>'status' = 'notice_refused' and res3->'notice'->>'status' = 'release_conflict', false)
        and _r1_s10.hold() = 65,
      res::text || ' ' || res2::text || ' ' || res3::text);
    raise exception 'undo' using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
  perform _r1_s10.assert('0149 refusals: every case was undone, the shipped corner is back',
    _r1_s10.only(legacy) and _r1_s10.hold() = 65);
end;
$$;

-- 6. Never over a release that is not a corner, all or nothing. LAST: the fixture release below is
-- active and immutable, so nothing after it in this file may expect a corner in force.
do $$
declare
  legacy constant text := _r1_s10.v(false, false);
  f constant timestamptz := '2049-06-10 10:00:00+00';
  res jsonb;
begin
  insert into screening_v2.interview_round_consent_templates (version, locale, title, body_md, required_consents, is_active)
  select '2026-12-09.9', t.locale, t.title, t.body_md || ' (0149 fixture)', t.required_consents, true
    from screening_v2.interview_round_consent_templates t where t.version = legacy;
  perform _r1_s10.set_paused(true);
  res := screening_v2.r1_set_meet_notice('on', f);
  perform _r1_s10.assert('0149: the Meet switch never replaces a release that is not a corner',
    coalesce(res->>'status' = 'release_conflict' and res->>'version' = '2026-12-09.9', false), res::text);
  res := screening_v2.r1_set_meet_notice('off', f);
  perform _r1_s10.assert('0149: nor does switching it off',
    coalesce(res->>'status' = 'release_conflict', false), res::text);
  res := screening_v2.r1_set_staged_rollout('staged', f);
  perform _r1_s10.assert('0149: a refused notice still undoes the hold it followed (all or nothing)',
    coalesce(res->>'status' = 'notice_refused' and res->'notice'->>'status' = 'release_conflict', false)
      and _r1_s10.hold() = 65
      and (select count(*) = 6 from screening_v2.interview_round_consent_templates
            where version in (_r1_s10.v(true, false), _r1_s10.v(false, true), _r1_s10.v(true, true))
              and not is_active), res::text);
end;
$$;

rollback;
