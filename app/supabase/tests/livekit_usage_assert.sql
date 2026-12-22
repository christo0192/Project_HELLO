-- 0232 LiveKit Cloud usage warning: the meter, its settings row and its posture, run for real.
--
-- Executed by scripts/test-livekit-usage.sh inside scripts/supabase-test.sh's
-- local Supabase stack, against the complete schema (every migration applied;
-- never stubs). Everything runs in ONE transaction that is rolled back at the
-- end, so no fixture, settings change or stamp outlives the run. Any failed
-- assertion raises and stops psql.
--
-- Rules R-U1 .. R-U19 of the PR-1 specification, section 7, plus cases the
-- specification states without a rule (labelled X-U..). The clock is pinned:
-- p_now = 2026-12-10 12:00 UTC unless a block says otherwise. The settings row
-- is the migrated one (19 s start-up, Ship 150,000 / 5,000, 70 / 90).
--
-- The database may already hold attempts (other suites, the seed). Every sum
-- is therefore checked as a DIFFERENCE: the meter is read before a block's
-- fixture rows exist and again after, and the difference must be exactly the
-- rule's figure. Rows of earlier blocks stay, so each block takes its own
-- baseline.
--
-- R-U19 re-applies the migration itself. The runner copies
-- app/supabase/migrations/0232_livekit_cloud_usage_warning.sql into the
-- container and passes its path as -v migration_file=<path>; without it the
-- suite FAILS (a re-apply that silently did not run proves nothing).
--
-- Every name and number here is synthetic: "LiveKit usage fixture <tag>",
-- @example.test addresses, md5 ids. No real data.

begin;

create schema _lk_tests;
create table _lk_tests.passed (label text primary key);

create function _lk_tests.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'livekit usage FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _lk_tests.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _lk_tests.id(p_tag text) returns uuid
language sql immutable as $$ select md5('lk0232:' || p_tag)::uuid $$;

-- The meter at the fixture clock (or another one).
create function _lk_tests.u(p_month date, p_now timestamptz default timestamptz '2026-12-10 12:00:00+00')
returns jsonb language sql as $$
  select screening_v2.livekit_cloud_phone_usage(p_month, p_now)
$$;

-- after[key] - before[key] must be exactly p_want (both answers must be ok).
create function _lk_tests.delta(
  p_label text, p_before jsonb, p_after jsonb, p_key text, p_want numeric
) returns void language plpgsql as $$
begin
  perform _lk_tests.ok(
    p_label,
    p_before ->> 'status' = 'ok' and p_after ->> 'status' = 'ok'
      and (p_after ->> p_key)::numeric - (p_before ->> p_key)::numeric = p_want,
    format('%s: before %s, after %s, want a difference of %s', p_key, p_before, p_after, p_want));
end;
$$;

-- ── Fixture: one owner, one role, one job mapping ────────────────────────
do $$
declare
  v_owner uuid := _lk_tests.id('owner');
  v_role  uuid := _lk_tests.id('role');
begin
  insert into auth.users (id, email) values (v_owner, 'lk0232-owner@example.test')
  on conflict (id) do nothing;
  insert into screening_v2.roles (id, title, owner_id)
  values (v_role, 'LiveKit usage fixture role', v_owner);
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     screening_mode)
  values (_lk_tests.id('map'), 'lk0232-job', v_role, v_owner, 'lk0232-stage-christy', 'lk0232-stage-ta', 'paused',
          'manual', 'phone_primary');
end $$;

-- One attempt on its own candidate, application, session and engagement (so the
-- one-live-attempt and one-per-IST-day indexes never couple two fixture rows).
-- created_at = admitted_at = p_created; every other time as given.
create function _lk_tests.attempt(
  p_tag       text,
  p_created   timestamptz,
  p_answered  timestamptz,
  p_ended     timestamptz,
  p_observed  timestamptz default null,
  p_state     text        default 'ended',
  p_lease     timestamptz default null,
  p_target    text        default null
) returns uuid language plpgsql as $$
declare
  v_role uuid := _lk_tests.id('role');
  v_cand uuid := _lk_tests.id('cand:' || p_tag);
  v_link uuid := _lk_tests.id('link:' || p_tag);
  v_sess uuid := _lk_tests.id('sess:' || p_tag);
  v_eng  uuid := _lk_tests.id('eng:' || p_tag);
  v_att  uuid := _lk_tests.id('att:' || p_tag);
begin
  insert into screening_v2.candidates (id, role_id, name, owner_id, status)
  values (v_cand, v_role, 'LiveKit usage fixture ' || p_tag, _lk_tests.id('owner'), 'screened');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id, created_at)
  select v_link, 'lk0232-app-' || p_tag, m.external_job_id, 'lk0232-stage-christy', m.id, v_cand, p_created
    from screening_v2.ashby_job_mappings m where m.id = _lk_tests.id('map');
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
  values (v_sess, v_cand, v_role, 'live', 'livekit', 'phone-' || v_sess::text, 'created');
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, state, session_id, cycle_number)
  values (v_eng, v_link, v_cand, v_role, 'in_call', v_sess, 1);
  insert into screening_v2.phone_call_attempts
    (id, engagement_id, attempt_seq, epoch, kind, state, ist_date, prior_engagement_state, session_id,
     admitted_at, created_at, answered_at, ended_at, observed_ended_at, lease_expires_at, livekit_target)
  values (v_att, v_eng, 1, 0, 'initial', p_state, (p_created at time zone 'Asia/Kolkata')::date, 'eligible', v_sess,
          p_created, p_created, p_answered, p_ended, p_observed, p_lease, p_target);
  return v_att;
end;
$$;

-- ── R-U1: an invalid request answers invalid_request and nothing else ─────
do $$
begin
  perform _lk_tests.ok('R-U1 a month start that is not the 1st is refused',
    _lk_tests.u('2026-12-15') = '{"status":"invalid_request"}'::jsonb, _lk_tests.u('2026-12-15')::text);
  perform _lk_tests.ok('R-U1 a null month start is refused',
    screening_v2.livekit_cloud_phone_usage(null, timestamptz '2026-12-10 12:00:00+00')
      = '{"status":"invalid_request"}'::jsonb);
  perform _lk_tests.ok('X-U1 a null p_now is refused',
    screening_v2.livekit_cloud_phone_usage(date '2026-12-01', null) = '{"status":"invalid_request"}'::jsonb);
end $$;

-- ── X-U: the ok answer's shape, and zeros (never null) for an empty month ──
do $$
declare r jsonb := _lk_tests.u('1999-01-01');
begin
  perform _lk_tests.ok('X-U the ok answer has exactly the seven documented keys',
    (select array_agg(k order by k) from jsonb_object_keys(r) k)
      = array['cloud_calls', 'live_calls', 'month_start', 'sip_seconds', 'startup_seconds', 'status', 'webrtc_seconds'],
    r::text);
  perform _lk_tests.ok('X-U an empty month is ok with zeros, not nulls',
    r ->> 'status' = 'ok' and r ->> 'month_start' = '1999-01-01' and (r ->> 'startup_seconds')::int = 19
      and (r ->> 'sip_seconds')::numeric = 0 and (r ->> 'webrtc_seconds')::numeric = 0
      and (r ->> 'cloud_calls')::int = 0 and (r ->> 'live_calls')::int = 0
      and jsonb_typeof(r -> 'sip_seconds') = 'number' and jsonb_typeof(r -> 'webrtc_seconds') = 'number',
    r::text);
end $$;

-- ── R-U2, R-U3, R-U4: one answered call; then stamped selfhost; then cloud ──
do $$
declare b jsonb; g jsonb; v uuid;
begin
  b := _lk_tests.u('2026-12-01');
  v := _lk_tests.attempt('u2', '2026-12-10 10:00:00+00', '2026-12-10 10:00:20+00', '2026-12-10 10:05:20+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U2 sip_seconds = 300 (answered to end)', b, g, 'sip_seconds', 300);
  perform _lk_tests.delta('R-U2 webrtc_seconds = 301 (life 320 s minus 19)', b, g, 'webrtc_seconds', 301);
  perform _lk_tests.delta('R-U2 cloud_calls = 1', b, g, 'cloud_calls', 1);
  perform _lk_tests.delta('R-U2 live_calls = 0', b, g, 'live_calls', 0);

  update screening_v2.phone_call_attempts set livekit_target = 'selfhost' where id = v;
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U3 a selfhost attempt adds no SIP seconds', b, g, 'sip_seconds', 0);
  perform _lk_tests.delta('R-U3 a selfhost attempt adds no WebRTC seconds', b, g, 'webrtc_seconds', 0);
  perform _lk_tests.delta('R-U3 a selfhost attempt is not a cloud call', b, g, 'cloud_calls', 0);

  update screening_v2.phone_call_attempts set livekit_target = 'cloud' where id = v;
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U4 a cloud-stamped attempt counts like null: sip 300', b, g, 'sip_seconds', 300);
  perform _lk_tests.delta('R-U4 a cloud-stamped attempt counts like null: webrtc 301', b, g, 'webrtc_seconds', 301);
  perform _lk_tests.delta('R-U4 a cloud-stamped attempt counts like null: cloud_calls 1', b, g, 'cloud_calls', 1);
end $$;

-- ── R-U5: observed_ended_at wins over ended_at ────────────────────────────
do $$
declare b jsonb; g jsonb;
begin
  b := _lk_tests.u('2026-12-01');
  perform _lk_tests.attempt('u5', '2026-12-10 10:00:00+00', '2026-12-10 10:00:20+00', '2026-12-10 10:06:00+00',
                            '2026-12-10 10:05:00+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U5 the end is observed_ended_at: sip 280', b, g, 'sip_seconds', 280);
  perform _lk_tests.delta('R-U5 the end is observed_ended_at: webrtc 281', b, g, 'webrtc_seconds', 281);
end $$;

-- ── R-U6, R-U7, R-U8: unanswered lives and the start-up floor ─────────────
do $$
declare b jsonb; g jsonb;
begin
  b := _lk_tests.u('2026-12-01');
  perform _lk_tests.attempt('u6', '2026-12-10 09:00:00+00', null, '2026-12-10 09:00:40+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U6 unanswered, life 40 s: sip 0', b, g, 'sip_seconds', 0);
  perform _lk_tests.delta('R-U6 unanswered, life 40 s: webrtc 21', b, g, 'webrtc_seconds', 21);
  perform _lk_tests.delta('R-U6 unanswered, life 40 s: one cloud call', b, g, 'cloud_calls', 1);

  b := g;
  perform _lk_tests.attempt('u7', '2026-12-10 09:01:00+00', null, '2026-12-10 09:01:10+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U7 life 10 s: webrtc 0 (floored, never negative)', b, g, 'webrtc_seconds', 0);
  perform _lk_tests.delta('R-U7 life 10 s: not a cloud call', b, g, 'cloud_calls', 0);

  b := g;
  perform _lk_tests.attempt('u8a', '2026-12-10 09:02:00+00', null, '2026-12-10 09:02:19+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U8 life exactly 19 s: webrtc 0', b, g, 'webrtc_seconds', 0);
  perform _lk_tests.delta('R-U8 life exactly 19 s: not a cloud call', b, g, 'cloud_calls', 0);

  b := g;
  perform _lk_tests.attempt('u8b', '2026-12-10 09:03:00+00', null, '2026-12-10 09:03:20+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U8 life 20 s: webrtc 1', b, g, 'webrtc_seconds', 1);
  perform _lk_tests.delta('R-U8 life 20 s: one cloud call', b, g, 'cloud_calls', 1);

  -- X-U: a sub-second deferral (about 925 a month) is neither seconds nor a call.
  b := g;
  perform _lk_tests.attempt('u8c', '2026-12-10 09:04:00+00', null, '2026-12-10 09:04:00.4+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('X-U a 0.4 s deferral adds no WebRTC seconds', b, g, 'webrtc_seconds', 0);
  perform _lk_tests.delta('X-U a 0.4 s deferral is not a cloud call', b, g, 'cloud_calls', 0);
end $$;

-- ── R-U9: a live call is measured up to p_now ─────────────────────────────
do $$
declare b jsonb; g jsonb;
begin
  b := _lk_tests.u('2026-12-01');
  perform _lk_tests.attempt('u9', '2026-12-10 11:55:00+00', '2026-12-10 11:56:00+00', null, null, 'human',
                            '2026-12-10 12:01:00+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U9 a live call: webrtc 281 (300 s to p_now minus 19)', b, g, 'webrtc_seconds', 281);
  perform _lk_tests.delta('R-U9 a live call: sip 240 (answered to p_now)', b, g, 'sip_seconds', 240);
  perform _lk_tests.delta('R-U9 a live call: live_calls 1', b, g, 'live_calls', 1);
  perform _lk_tests.delta('R-U9 a live call: cloud_calls 1', b, g, 'cloud_calls', 1);
end $$;

-- ── X-U: every live state counts as live; a lease ending AT p_now does not ──
do $$
declare b jsonb; g jsonb; s text; n int := 0;
begin
  b := _lk_tests.u('2026-12-01');
  foreach s in array array['admitted', 'ringing', 'answered_unclassified', 'machine'] loop
    n := n + 1;
    perform _lk_tests.attempt('xlive-' || s, '2026-12-10 11:59:00+00', null, null, null, s,
                              '2026-12-10 12:05:00+00');
  end loop;
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('X-U admitted, ringing, answered_unclassified and machine are live', b, g, 'live_calls', 4);
  -- 60 s to p_now minus 19, four times.
  perform _lk_tests.delta('X-U each unanswered live row adds 41 WebRTC seconds', b, g, 'webrtc_seconds', 164);
  perform _lk_tests.delta('X-U unanswered live rows add no SIP seconds', b, g, 'sip_seconds', 0);

  b := g;
  perform _lk_tests.attempt('xlease-now', '2026-12-10 11:50:00+00', '2026-12-10 11:51:00+00', null, null, 'human',
                            '2026-12-10 12:00:00+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('X-U a lease ending exactly at p_now is not live', b, g, 'live_calls', 0);
  perform _lk_tests.delta('X-U a lease ending exactly at p_now adds no WebRTC seconds', b, g, 'webrtc_seconds', 0);
  perform _lk_tests.delta('X-U a lease ending exactly at p_now adds no SIP seconds', b, g, 'sip_seconds', 0);

  -- A worker that reported the end before the row went terminal: ended, not live.
  b := g;
  perform _lk_tests.attempt('xobserved-live', '2026-12-10 11:00:00+00', '2026-12-10 11:00:30+00', null,
                            '2026-12-10 11:02:00+00', 'human', '2026-12-10 12:05:00+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('X-U an observed end on a live-state row: not live', b, g, 'live_calls', 0);
  perform _lk_tests.delta('X-U an observed end on a live-state row: sip to the observed end (90)', b, g, 'sip_seconds', 90);
  perform _lk_tests.delta('X-U an observed end on a live-state row: webrtc 101', b, g, 'webrtc_seconds', 101);
end $$;

-- ── R-U10, R-U11: rows with no end that are not live add nothing ──────────
do $$
declare b jsonb; g jsonb;
begin
  b := _lk_tests.u('2026-12-01');
  -- Answered, and with a lease still in the future: abandoned is not a live state.
  perform _lk_tests.attempt('u10', '2026-12-10 08:00:00+00', '2026-12-10 08:00:20+00', null, null, 'abandoned',
                            '2026-12-10 12:30:00+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U10 abandoned with no end: sip +0', b, g, 'sip_seconds', 0);
  perform _lk_tests.delta('R-U10 abandoned with no end: webrtc +0', b, g, 'webrtc_seconds', 0);
  perform _lk_tests.delta('R-U10 abandoned with no end: not a cloud call', b, g, 'cloud_calls', 0);
  perform _lk_tests.delta('R-U10 abandoned with no end: not live', b, g, 'live_calls', 0);

  b := g;
  perform _lk_tests.attempt('u11', '2026-12-10 08:10:00+00', '2026-12-10 08:10:20+00', null, null, 'human',
                            '2026-12-10 11:00:00+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U11 human with an expired lease and no end: sip +0', b, g, 'sip_seconds', 0);
  perform _lk_tests.delta('R-U11 human with an expired lease and no end: webrtc +0', b, g, 'webrtc_seconds', 0);
  perform _lk_tests.delta('R-U11 human with an expired lease and no end: not a cloud call', b, g, 'cloud_calls', 0);
  perform _lk_tests.delta('R-U11 human with an expired lease and no end: not live', b, g, 'live_calls', 0);

  b := g;
  perform _lk_tests.attempt('x-ended-no-time', '2026-12-10 08:20:00+00', '2026-12-10 08:20:20+00', null, null, 'ended');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('X-U ended with no end time: sip +0', b, g, 'sip_seconds', 0);
  perform _lk_tests.delta('X-U ended with no end time: webrtc +0', b, g, 'webrtc_seconds', 0);
  perform _lk_tests.delta('X-U ended with no end time: not a cloud call', b, g, 'cloud_calls', 0);
end $$;

-- ── R-U12: the month is the UTC calendar month of the attempt's start ─────
do $$
declare bn jsonb; bd jsonb; gn jsonb; gd jsonb;
begin
  bn := _lk_tests.u('2026-11-01');
  bd := _lk_tests.u('2026-12-01');
  perform _lk_tests.attempt('u12a', '2026-11-30 23:59:59+00', null, '2026-12-01 00:00:59+00');
  gn := _lk_tests.u('2026-11-01');
  gd := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U12 created 2026-11-30T23:59:59Z counts for November', bn, gn, 'webrtc_seconds', 41);
  perform _lk_tests.delta('R-U12 created 2026-11-30T23:59:59Z is a November cloud call', bn, gn, 'cloud_calls', 1);
  perform _lk_tests.delta('R-U12 created 2026-11-30T23:59:59Z does not count for December', bd, gd, 'webrtc_seconds', 0);
  perform _lk_tests.delta('R-U12 created 2026-11-30T23:59:59Z is not a December call', bd, gd, 'cloud_calls', 0);

  bn := gn; bd := gd;
  perform _lk_tests.attempt('u12b', '2026-12-01 00:00:00+00', null, '2026-12-01 00:01:00+00');
  gn := _lk_tests.u('2026-11-01');
  gd := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U12 created 2026-12-01T00:00:00Z counts for December', bd, gd, 'webrtc_seconds', 41);
  perform _lk_tests.delta('R-U12 created 2026-12-01T00:00:00Z does not count for November', bn, gn, 'webrtc_seconds', 0);
end $$;

-- X-U: the same boundary does not move with the session time zone (IST).
do $$
declare bn jsonb; bd jsonb; gn jsonb; gd jsonb;
begin
  set local timezone = 'Asia/Kolkata';
  bn := _lk_tests.u('2026-11-01');
  bd := _lk_tests.u('2026-12-01');
  -- 2026-12-01 05:00 IST is 2026-11-30 23:30 UTC: November, although December in IST.
  perform _lk_tests.attempt('x12-ist', '2026-11-30 23:30:00+00', null, '2026-11-30 23:31:00+00');
  gn := _lk_tests.u('2026-11-01');
  gd := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('X-U12 under an IST session time zone the month is still UTC: November', bn, gn, 'webrtc_seconds', 41);
  perform _lk_tests.delta('X-U12 under an IST session time zone the month is still UTC: not December', bd, gd, 'webrtc_seconds', 0);
  set local timezone = 'UTC';
end $$;

-- X-U: the year boundary.
do $$
declare bd jsonb; bj jsonb; gd jsonb; gj jsonb;
begin
  bd := _lk_tests.u('2026-12-01', '2027-01-02 00:00:00+00');
  bj := _lk_tests.u('2027-01-01', '2027-01-02 00:00:00+00');
  perform _lk_tests.attempt('x12-dec', '2026-12-31 23:59:59+00', null, '2027-01-01 00:00:59+00');
  perform _lk_tests.attempt('x12-jan', '2027-01-01 00:00:00+00', null, '2027-01-01 00:01:00+00');
  gd := _lk_tests.u('2026-12-01', '2027-01-02 00:00:00+00');
  gj := _lk_tests.u('2027-01-01', '2027-01-02 00:00:00+00');
  perform _lk_tests.delta('X-U12 2026-12-31T23:59:59Z is December only', bd, gd, 'webrtc_seconds', 41);
  perform _lk_tests.delta('X-U12 2027-01-01T00:00:00Z is January only', bj, gj, 'webrtc_seconds', 41);
end $$;

-- ── R-U13: each row is capped at 3,600 s on both meters ───────────────────
do $$
declare b jsonb; g jsonb;
begin
  b := _lk_tests.u('2026-12-01');
  perform _lk_tests.attempt('u13', '2026-12-09 00:00:00+00', '2026-12-09 00:00:00+00', '2026-12-09 05:00:00+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U13 a 5-hour call: sip capped at 3600', b, g, 'sip_seconds', 3600);
  perform _lk_tests.delta('R-U13 a 5-hour call: webrtc capped at 3600', b, g, 'webrtc_seconds', 3600);

  -- X-U: the cap applies after the start-up subtraction (3,700 - 19 = 3,681 -> 3,600).
  b := g;
  perform _lk_tests.attempt('x13', '2026-12-09 06:00:00+00', null, '2026-12-09 07:01:40+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('X-U13 life 3,700 s: webrtc 3600', b, g, 'webrtc_seconds', 3600);
end $$;

-- ── R-U14: an answer stamped after the end adds 0 SIP seconds ─────────────
do $$
declare b jsonb; g jsonb;
begin
  b := _lk_tests.u('2026-12-01');
  perform _lk_tests.attempt('u14', '2026-12-10 10:00:00+00', '2026-12-10 10:10:00+00', '2026-12-10 10:05:00+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U14 answered after the end: sip +0 (never negative)', b, g, 'sip_seconds', 0);
  perform _lk_tests.delta('X-U14 answered after the end: webrtc still 281', b, g, 'webrtc_seconds', 281);
end $$;

-- ── X-U: a selfhost LIVE call is not a live LiveKit Cloud call either ─────
do $$
declare b jsonb; g jsonb;
begin
  b := _lk_tests.u('2026-12-01');
  perform _lk_tests.attempt('x-selfhost-live', '2026-12-10 11:58:00+00', '2026-12-10 11:58:10+00', null, null,
                            'human', '2026-12-10 12:10:00+00', 'selfhost');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('X-U a live selfhost call is not in live_calls', b, g, 'live_calls', 0);
  perform _lk_tests.delta('X-U a live selfhost call adds no WebRTC seconds', b, g, 'webrtc_seconds', 0);
  perform _lk_tests.delta('X-U a live selfhost call adds no SIP seconds', b, g, 'sip_seconds', 0);
end $$;

-- ── R-U16: the start-up constant is read from the settings row ────────────
do $$
declare b jsonb; g jsonb;
begin
  update screening_v2.livekit_usage_settings set phone_startup_seconds = 16 where singleton;
  b := _lk_tests.u('2026-12-01');
  perform _lk_tests.attempt('u16', '2026-12-10 10:00:00+00', '2026-12-10 10:00:20+00', '2026-12-10 10:05:20+00');
  g := _lk_tests.u('2026-12-01');
  perform _lk_tests.delta('R-U16 phone_startup_seconds 16: the R-U2 call gives webrtc 304', b, g, 'webrtc_seconds', 304);
  perform _lk_tests.delta('R-U16 phone_startup_seconds 16: SIP does not move (300)', b, g, 'sip_seconds', 300);
  perform _lk_tests.ok('R-U16 the answer reports startup_seconds 16', (g ->> 'startup_seconds')::int = 16, g::text);
  update screening_v2.livekit_usage_settings set phone_startup_seconds = 19 where singleton;
end $$;

-- ── R-U17: posture ────────────────────────────────────────────────────────
do $$
declare
  fn constant text := 'screening_v2.livekit_cloud_phone_usage(date,timestamptz)';
  tb constant text := 'screening_v2.livekit_usage_settings';
  cfg text[];
begin
  perform _lk_tests.ok('R-U17 anon may not execute the meter', not has_function_privilege('anon', fn, 'execute'));
  perform _lk_tests.ok('R-U17 authenticated may not execute the meter',
    not has_function_privilege('authenticated', fn, 'execute'));
  perform _lk_tests.ok('R-U17 public may not execute the meter', not has_function_privilege('public', fn, 'execute'));
  perform _lk_tests.ok('R-U17 service_role may execute the meter', has_function_privilege('service_role', fn, 'execute'));
  perform _lk_tests.ok('R-U17 RLS is on for livekit_usage_settings',
    (select c.relrowsecurity from pg_catalog.pg_class c where c.oid = tb::regclass));
  perform _lk_tests.ok('R-U17 authenticated may not read the settings',
    not has_table_privilege('authenticated', tb, 'select'));
  perform _lk_tests.ok('X-U17 anon may not read the settings', not has_table_privilege('anon', tb, 'select'));
  perform _lk_tests.ok('R-U17 service_role may read the settings', has_table_privilege('service_role', tb, 'select'));
  perform _lk_tests.ok('X-U17 authenticated may not write the settings',
    not has_table_privilege('authenticated', tb, 'insert') and not has_table_privilege('authenticated', tb, 'update')
      and not has_table_privilege('authenticated', tb, 'delete'));

  select p.proconfig into cfg from pg_catalog.pg_proc p where p.oid = fn::regprocedure;
  perform _lk_tests.ok('X-U17 the meter is SECURITY DEFINER',
    (select p.prosecdef from pg_catalog.pg_proc p where p.oid = fn::regprocedure));
  perform _lk_tests.ok('X-U17 the meter pins search_path and sets nothing else',
    cfg = array['search_path=pg_catalog, screening_v2'], coalesce(cfg::text, 'null'));
  perform _lk_tests.ok('X-U17 the meter is STABLE',
    (select p.provolatile from pg_catalog.pg_proc p where p.oid = fn::regprocedure) = 's');
  perform _lk_tests.ok('X-U17 livekit_target is a nullable text column with no default',
    exists (select 1 from information_schema.columns
             where table_schema = 'screening_v2' and table_name = 'phone_call_attempts'
               and column_name = 'livekit_target' and data_type = 'text' and is_nullable = 'YES'
               and column_default is null));
  perform _lk_tests.ok('X-U17 the livekit_target CHECK is validated',
    (select c.convalidated from pg_catalog.pg_constraint c
      where c.conname = 'chk_phone_call_attempts_livekit_target'
        and c.conrelid = 'screening_v2.phone_call_attempts'::regclass));
  perform _lk_tests.ok('X-U17 the migrated settings row holds the Ship defaults',
    (select s.plan_label = 'ship' and s.webrtc_allowance_minutes = 150000 and s.sip_allowance_minutes = 5000
            and s.warn_percent = 70 and s.alert_percent = 90 and s.phone_startup_seconds = 19
       from screening_v2.livekit_usage_settings s where s.singleton)
    and (select count(*) from screening_v2.livekit_usage_settings) = 1);
end $$;

-- ── R-U18: the CHECKs refuse what the specification lists (23514) ─────────
create function _lk_tests.refused(p_label text, p_sql text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when check_violation then
    perform _lk_tests.ok(p_label, true);
    return;
  end;
  perform _lk_tests.ok(p_label, false, 'accepted: ' || p_sql);
end;
$$;

create function _lk_tests.accepted(p_label text, p_sql text) returns void language plpgsql as $$
begin
  execute p_sql;
  perform _lk_tests.ok(p_label, true);
exception when others then
  perform _lk_tests.ok(p_label, false, sqlstate || ' ' || sqlerrm);
end;
$$;

do $$
declare v uuid := _lk_tests.id('att:u2');
begin
  perform _lk_tests.refused('R-U18 update warn 90 / alert 70 is refused (23514)',
    'update screening_v2.livekit_usage_settings set warn_percent = 90, alert_percent = 70 where singleton');
  perform _lk_tests.refused('R-U18 insert warn 90 / alert 70 is refused (23514)',
    'insert into screening_v2.livekit_usage_settings (singleton, warn_percent, alert_percent) values (false, 90, 70)');
  perform _lk_tests.refused('R-U18 phone_startup_seconds 121 is refused (23514)',
    'update screening_v2.livekit_usage_settings set phone_startup_seconds = 121 where singleton');
  perform _lk_tests.refused('R-U18 plan_label pro is refused (23514)',
    'update screening_v2.livekit_usage_settings set plan_label = ''pro'' where singleton');
  perform _lk_tests.refused('R-U18 a second row with singleton = false is refused (23514)',
    'insert into screening_v2.livekit_usage_settings (singleton) values (false)');
  perform _lk_tests.refused('R-U18 livekit_target other is refused (23514)',
    format('update screening_v2.phone_call_attempts set livekit_target = %L where id = %L', 'other', v));

  -- X-U18: the other bounds the table states.
  perform _lk_tests.refused('X-U18 warn equal to alert is refused',
    'update screening_v2.livekit_usage_settings set warn_percent = 80, alert_percent = 80 where singleton');
  perform _lk_tests.refused('X-U18 warn 0 is refused',
    'update screening_v2.livekit_usage_settings set warn_percent = 0 where singleton');
  perform _lk_tests.refused('X-U18 alert 100 is refused',
    'update screening_v2.livekit_usage_settings set alert_percent = 100 where singleton');
  perform _lk_tests.refused('X-U18 phone_startup_seconds -1 is refused',
    'update screening_v2.livekit_usage_settings set phone_startup_seconds = -1 where singleton');
  perform _lk_tests.refused('X-U18 a WebRTC allowance of 0 is refused',
    'update screening_v2.livekit_usage_settings set webrtc_allowance_minutes = 0 where singleton');
  perform _lk_tests.refused('X-U18 a SIP allowance of 0 is refused',
    'update screening_v2.livekit_usage_settings set sip_allowance_minutes = 0 where singleton');
  perform _lk_tests.refused('X-U18 an updated_by with a space is refused',
    'update screening_v2.livekit_usage_settings set updated_by = ''bad actor'' where singleton');
  perform _lk_tests.refused('X-U18 livekit_target in capitals is refused',
    format('update screening_v2.phone_call_attempts set livekit_target = %L where id = %L', 'SELFHOST', v));

  perform _lk_tests.accepted('X-U18 the edge values are accepted (warn 1, alert 99, start-up 0 and 120)',
    'update screening_v2.livekit_usage_settings set warn_percent = 1, alert_percent = 99, phone_startup_seconds = 120 where singleton');
  perform _lk_tests.accepted('X-U18 start-up 0 is accepted',
    'update screening_v2.livekit_usage_settings set phone_startup_seconds = 0 where singleton');
  perform _lk_tests.accepted('X-U18 the operator downgrade of section 10 is accepted',
    'update screening_v2.livekit_usage_settings set plan_label = ''build'', webrtc_allowance_minutes = 5000, '
    'sip_allowance_minutes = 1000, updated_at = now(), updated_by = ''operator'' where singleton');
  perform _lk_tests.accepted('X-U18 livekit_target null is accepted',
    format('update screening_v2.phone_call_attempts set livekit_target = null where id = %L', v));
  perform _lk_tests.accepted('X-U18 livekit_target selfhost is accepted',
    format('update screening_v2.phone_call_attempts set livekit_target = %L where id = %L', 'selfhost', v));
  perform _lk_tests.accepted('X-U18 livekit_target cloud is accepted',
    format('update screening_v2.phone_call_attempts set livekit_target = %L where id = %L', 'cloud', v));
  update screening_v2.livekit_usage_settings
     set warn_percent = 70, alert_percent = 90, phone_startup_seconds = 19
   where singleton;
end $$;

-- ── R-U19: re-applying 0232 on the complete schema ────────────────────────
-- The row carries an operator's values (the section 10 downgrade above): a re-run
-- must keep them, not reset them to the migration's defaults.
create table _lk_tests.before_reapply as
  select to_jsonb(s) as row_json, (select count(*) from screening_v2.livekit_usage_settings) as n,
         _lk_tests.u('2026-12-01') as usage
    from screening_v2.livekit_usage_settings s where s.singleton;

\if :{?migration_file}
\i :migration_file
\else
\echo 'livekit usage FAIL: R-U19 needs -v migration_file=<0232 migration path inside the container>'
\i /nonexistent/R-U19-migration_file-not-set.sql
\endif

do $$
declare b record;
begin
  select * into b from _lk_tests.before_reapply;
  perform _lk_tests.ok('R-U19 re-applying 0232 leaves exactly one settings row',
    (select count(*) from screening_v2.livekit_usage_settings) = 1 and b.n = 1);
  perform _lk_tests.ok('R-U19 re-applying 0232 leaves the settings values unchanged (an operator''s included)',
    (select to_jsonb(s) from screening_v2.livekit_usage_settings s where s.singleton) = b.row_json
      and b.row_json ->> 'plan_label' = 'build',
    (select to_jsonb(s) from screening_v2.livekit_usage_settings s where s.singleton)::text || ' vs ' || b.row_json::text);
  perform _lk_tests.ok('X-U19 re-applying 0232 keeps the existing stamps and the meter''s answer',
    _lk_tests.u('2026-12-01') = b.usage
      and (select livekit_target from screening_v2.phone_call_attempts where id = _lk_tests.id('att:u2')) = 'cloud');
  perform _lk_tests.ok('X-U19 re-applying 0232 adds no second livekit_target CHECK',
    (select count(*) from pg_catalog.pg_constraint c
      where c.conrelid = 'screening_v2.phone_call_attempts'::regclass
        and pg_catalog.pg_get_constraintdef(c.oid) like '%livekit_target%') = 1);
  perform _lk_tests.ok('X-U19 the posture survives a re-apply',
    not has_function_privilege('authenticated', 'screening_v2.livekit_cloud_phone_usage(date,timestamptz)', 'execute')
      and not has_table_privilege('authenticated', 'screening_v2.livekit_usage_settings', 'select'));
end $$;

-- ── R-U15: no settings row -> settings_missing (last: it deletes the row) ──
do $$
begin
  delete from screening_v2.livekit_usage_settings;
  perform _lk_tests.ok('R-U15 a missing settings row answers settings_missing and nothing else',
    _lk_tests.u('2026-12-01') = '{"status":"settings_missing"}'::jsonb, _lk_tests.u('2026-12-01')::text);
  perform _lk_tests.ok('X-U15 an invalid request still answers invalid_request without settings',
    _lk_tests.u('2026-12-02') = '{"status":"invalid_request"}'::jsonb);
end $$;

do $$
declare n int;
begin
  select count(*) into n from _lk_tests.passed;
  raise notice 'livekit usage: % assertions passed', n;
end $$;

rollback;
