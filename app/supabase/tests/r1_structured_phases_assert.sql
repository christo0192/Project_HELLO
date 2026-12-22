-- Structured Lexy bots, slice S1, second migration (NNNN_r1_structured_phases.sql, 0234 at the
-- time of writing): transcript_turns.phase gains `intro`, `qualify` and `core`, and
-- r1_settle_attempt counts a STRUCTURED attempt (its round has a pinned r1_bot_version_id) only once
-- a `qualify` or `core` turn exists (ruling R2). Every other round settles exactly as under 0159,
-- with 0159's list and without `qualify` / `core` (role-play unchanged).
--
-- ONE transaction, rolled back at the end: re-runnable, nothing outlives the run. Any failed
-- assertion raises and stops psql (ON_ERROR_STOP=1).
--
--   P0 negative control: the CHECK names the three new phases (fails at once without the migration).
--   P1 the CHECK: exactly the 8 role-play phases plus intro, qualify, core; validated; the new
--      phases insert, anything else is refused, a NULL phase (phone turns) still inserts.
--   P2 r1_settle_attempt hygiene: one overload, security definer, search_path, service_role only.
--   P3 the structured cases (pinned rounds): candidate_left / residency_timeout / media_off count
--      with a qualify or core turn, never with only opening / intro / wrapup / closing (Lexy's goodbye
--      is spoken in closing) nor with role-play phases; system outcomes never count; complete does.
--      Role-play rounds keep 0159's list: a core or qualify turn alone does not count them.
--   P4 every 0126 / 0159 case still passes: the six role-play phases count, icebreaker and opening
--      do not, complete, duplicate, conflict, invalid outcome, unknown attempt, unsettled session,
--      withdrawn consent, cancelled session, the attempts cap, and the r1.assessment job once.
--
-- Fixture ids: 5e1d0000-0000-4000-8000-<kind:4><n:8> (unused elsewhere).
begin;

create schema _r1s1p;
create function _r1s1p.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  -- `is not true`, not `not`: a NULL condition must fail, never pass silently.
  if p_ok is not true then raise exception 'R1 S1 PHASES FAIL: % (%)', p_label, p_detail; end if;
  raise notice 'R1 S1 PHASES PASS: %', p_label;
end;
$$;
create function _r1s1p.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _r1s1p.ok(p_label || ' (refused with ' || p_sqlstate || ')', v_state = p_sqlstate, 'got ' || v_state);
    return;
  end;
  raise exception 'R1 S1 PHASES FAIL: % (statement was accepted)', p_label;
end;
$$;
create function _r1s1p.id(p_kind integer, p_n integer) returns uuid language sql immutable as $$
  select ('5e1d0000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;
create function _r1s1p.sha(p_tag text) returns text language sql immutable as $$
  select encode(sha256(convert_to('r1-s1-phases:' || p_tag, 'UTF8')), 'hex')
$$;
-- The phase CHECK of transcript_turns: its definition (exactly one CHECK names `phase`).
create function _r1s1p.phase_check() returns text language plpgsql stable as $$
declare n integer; d text;
begin
  select count(*), min(pg_get_constraintdef(k.oid)) into n, d from pg_constraint k
   where k.conrelid = 'screening_v2.transcript_turns'::regclass and k.contype = 'c'
     and pg_get_constraintdef(k.oid) ~ '\mphase\M';
  if n <> 1 then raise exception 'R1 S1 PHASES FAIL: % CHECKs on transcript_turns name phase, expected 1', n; end if;
  return d;
end;
$$;
create function _r1s1p.quoted(p_def text) returns text[] language sql immutable as $$
  select coalesce(array_agg(m[1] order by m[1]), '{}') from regexp_matches(p_def, '''([^'']*)''', 'g') as m
$$;

-- P0. Negative control.
do $$
begin
  perform _r1s1p.ok('P0 the phase CHECK admits intro, qualify and core (the phases migration is applied)',
    _r1s1p.quoted(_r1s1p.phase_check()) @> array['core', 'intro', 'qualify'], _r1s1p.phase_check());
end;
$$;

do $$
declare
  owner constant uuid := _r1s1p.id(1, 1);
begin
  insert into auth.users (id, email) values (owner, 'r1-s1-phases@example.test') on conflict (id) do nothing;
  -- Inactive on purpose: this fixture never becomes the authoritative template.
  insert into screening_v2.interview_round_consent_templates (id, version, locale, title, body_md, required_consents, is_active)
  values (_r1s1p.id(3, 1), 'r1-s1-phases-fixture', 'en-IN', 'S1 phases fixture', 'fixture', '["recording"]'::jsonb, false);
  if not exists (select 1 from screening_v2.roles where interview_kind = 'sales_r1') then
    insert into screening_v2.roles (id, title, interview_kind) values (_r1s1p.id(2, 1), 'R1 S1 phases role', 'sales_r1');
  end if;
  -- One structured bot and its version: what a structured (pinned) round points at.
  insert into screening_v2.r1_bots (id, name, owner_id, draft_script, draft_scorecard, created_at, updated_at)
  values (_r1s1p.id(30, 1), 'S1 phases bot', owner, '{}'::jsonb, '{}'::jsonb, now(), now());
  insert into screening_v2.r1_bot_versions (id, bot_id, version, script, scorecard, spoken, content_sha, scorecard_sha)
  values (_r1s1p.id(50, 1), _r1s1p.id(30, 1), 1, '{}'::jsonb, '{}'::jsonb,
          '{"max_minutes":30,"role_name":"","job_description":"","candidate_facts":""}'::jsonb,
          _r1s1p.sha('content'), _r1s1p.sha('scorecard'));
end;
$$;

-- One scenario n: candidate, in_progress round (pinned to the structured version when p_structured,
-- inserted as the pin functions leave it), a `created` browser session with its attempt, a turn per
-- phase in p_phases (in order), and a consent ('live', 'withdrawn' or 'none').
create function _r1s1p.fixture(p_n integer, p_phases text[], p_consent text default 'live',
                               p_attempts_allowed integer default 2, p_structured boolean default false)
returns uuid language plpgsql as $$
declare
  v_role uuid := (select r.id from screening_v2.roles r where r.interview_kind = 'sales_r1' order by r.id limit 1);
  v_cand uuid := _r1s1p.id(10, p_n); v_round uuid := _r1s1p.id(11, p_n); v_sess uuid := _r1s1p.id(12, p_n);
  i integer;
begin
  insert into screening_v2.candidates (id, role_id, name) values (v_cand, v_role, 'r1 s1 phases ' || p_n);
  insert into screening_v2.interview_rounds (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status, attempts_allowed, starts_used,
                                             r1_bot_id, r1_bot_version_id, r1_bot_resolved_at, r1_bot_tie_source)
  values (v_round, v_cand, v_role, _r1s1p.sha('link-' || p_n), '2099-01-01 00:00:00+00', _r1s1p.id(1, 1), 'in_progress', p_attempts_allowed, 1,
          case when p_structured then _r1s1p.id(30, 1) end, case when p_structured then _r1s1p.id(50, 1) end,
          case when p_structured then now() end, case when p_structured then 'send' end);
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status, interview_round_id, owner_id)
  values (v_sess, v_cand, v_role, 'browser', 'livekit', 'screening-' || v_sess::text, 'created', v_round, _r1s1p.id(1, 1));
  insert into screening_v2.interview_round_attempts (session_id, round_id, attempt_number, persona_id, nonce_digest)
  values (v_sess, v_round, 1, 'p1_career_switcher', _r1s1p.sha('nonce-' || p_n));
  for i in 1 .. coalesce(array_length(p_phases, 1), 0) loop
    insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, phase)
    values (v_sess, i, case when i % 2 = 0 then 'candidate' else 'bot' end, 'phases fixture turn', p_phases[i]);
  end loop;
  if p_consent in ('live', 'withdrawn') then
    insert into screening_v2.interview_round_consents (round_id, template_id, consents, proof, withdrawn_at)
    values (v_round, _r1s1p.id(3, 1), '["recording"]'::jsonb, '{"decision":"granted"}'::jsonb,
            case when p_consent = 'withdrawn' then '2031-04-01 09:00:00+00'::timestamptz else null end);
  end if;
  return v_sess;
end;
$$;
-- The worker's terminal write.
create function _r1s1p.end_session(p_session uuid, p_status text, p_reason text) returns void language plpgsql as $$
begin
  if p_status = 'completed' then update screening_v2.call_sessions set status = 'in_progress' where id = p_session; end if;
  update screening_v2.call_sessions set status = p_status, terminal_reason = p_reason where id = p_session;
end;
$$;
create function _r1s1p.jobs(p_session uuid) returns integer language sql as $$
  select count(*)::integer from screening_v2.job_queue
   where name = 'r1.assessment' and dedup_key = 'r1.assessment:' || p_session::text
$$;
create function _r1s1p.round(p_session uuid) returns screening_v2.interview_rounds language sql as $$
  select r.* from screening_v2.interview_rounds r join screening_v2.interview_round_attempts a on a.round_id = r.id
   where a.session_id = p_session
$$;
-- Settles a failed session of scenario n and checks the answer, the count, the round and the job.
create function _r1s1p.case_(p_label text, p_n integer, p_phases text[], p_outcome text, p_counted boolean,
                             p_session_status text default 'failed', p_consent text default 'live',
                             p_structured boolean default false)
returns void language plpgsql as $$
declare sid uuid; res jsonb; r screening_v2.interview_rounds%rowtype;
begin
  sid := _r1s1p.fixture(p_n, p_phases, p_consent, 2, p_structured);
  perform _r1s1p.end_session(sid, p_session_status, case when p_session_status = 'completed' then 'conversation_complete' else 'worker_crash' end);
  res := screening_v2.r1_settle_attempt(sid, p_outcome);
  r := _r1s1p.round(sid);
  perform _r1s1p.ok(p_label,
    res->>'status' = 'ok' and (res->>'counted')::boolean = p_counted
    and (select a.outcome = p_outcome and a.counted = p_counted from screening_v2.interview_round_attempts a where a.session_id = sid)
    and r.attempts_counted = case when p_counted then 1 else 0 end
    and r.status = case when p_counted then 'completed' else 'in_progress' end
    and _r1s1p.jobs(sid) = case when p_counted and p_session_status = 'failed' and p_consent = 'live' then 1
                                when p_session_status = 'completed' then 1 else 0 end,
    res::text || ' jobs=' || _r1s1p.jobs(sid));
end;
$$;

-- =============================================================================================
-- P1. The CHECK.
-- =============================================================================================
do $$
declare sid uuid;
begin
  perform _r1s1p.ok('P1 the phase CHECK is exactly the 8 role-play phases plus intro, qualify and core',
    _r1s1p.quoted(_r1s1p.phase_check()) = array['aside', 'closing', 'core', 'icebreaker', 'intro', 'opening', 'qualify',
                                                'roleplay', 'roleplay_exit', 'transition', 'wrapup'], _r1s1p.phase_check());
  perform _r1s1p.ok('P1 the phase CHECK is named chk_transcript_turns_phase and validated',
    exists (select 1 from pg_constraint k where k.conrelid = 'screening_v2.transcript_turns'::regclass
             and k.conname = 'chk_transcript_turns_phase' and k.convalidated));
  sid := _r1s1p.fixture(1, array['opening', 'intro', 'qualify', 'core', 'wrapup', 'closing']);
  perform _r1s1p.ok('P1 turns in intro, qualify and core insert',
    (select count(*) = 3 from screening_v2.transcript_turns where session_id = sid and phase in ('intro', 'qualify', 'core')));
  perform _r1s1p.raises('P1 an unknown phase is refused',
    format($q$insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, phase) values (%L, 50, 'bot', 'x', 'warmup')$q$, sid), '23514');
  perform _r1s1p.raises('P1 a phase in capitals is refused',
    format($q$insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, phase) values (%L, 51, 'bot', 'x', 'CORE')$q$, sid), '23514');
  perform _r1s1p.raises('P1 a phase with a trailing space is refused',
    format($q$insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, phase) values (%L, 52, 'bot', 'x', 'core ')$q$, sid), '23514');
  perform _r1s1p.raises('P1 "qualification" (a near miss, not a phase) is refused',
    format($q$insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, phase) values (%L, 53, 'bot', 'x', 'qualification')$q$, sid), '23514');
  insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, phase) values (sid, 54, 'bot', 'no phase', null);
  perform _r1s1p.ok('P1 a turn without a phase (every phone turn) still inserts',
    exists (select 1 from screening_v2.transcript_turns where session_id = sid and turn_index = 54 and phase is null));
end;
$$;

-- =============================================================================================
-- P2. r1_settle_attempt hygiene.
-- =============================================================================================
do $$
declare v regprocedure := 'screening_v2.r1_settle_attempt(uuid, text, timestamptz)'::regprocedure;
begin
  perform _r1s1p.ok('P2 r1_settle_attempt has one overload, (uuid, text, timestamptz)',
    (select count(*) = 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'screening_v2' and p.proname = 'r1_settle_attempt'));
  perform _r1s1p.ok('P2 r1_settle_attempt is security definer with search_path pg_catalog, screening_v2 and no other SET',
    (select p.prosecdef and p.proconfig = array['search_path=pg_catalog, screening_v2'] from pg_proc p where p.oid = v));
  perform _r1s1p.ok('P2 r1_settle_attempt is executable by service_role only',
    has_function_privilege('service_role', v, 'execute') and not has_function_privilege('anon', v, 'execute')
    and not has_function_privilege('authenticated', v, 'execute'));
end;
$$;

-- =============================================================================================
-- P3. Structured cases (pinned rounds), and role-play rounds keeping 0159's list (ruling R2).
-- =============================================================================================
do $$
declare sid uuid;
begin
  sid := _r1s1p.fixture(19, array['opening'], 'live', 2, true);
  perform _r1s1p.ok('P3 setup: a structured fixture round is pinned',
    (select r.r1_bot_version_id is not null from screening_v2.interview_rounds r
       join screening_v2.interview_round_attempts a on a.round_id = r.id where a.session_id = sid));
  perform _r1s1p.case_('P3 structured: candidate_left with only opening, intro, wrapup and closing turns is not counted', 20,
    array['opening', 'intro', 'wrapup', 'closing'], 'candidate_left', false, 'failed', 'live', true);
  perform _r1s1p.case_('P3 structured: candidate_left with one qualify turn counts', 21,
    array['opening', 'intro', 'qualify'], 'candidate_left', true, 'failed', 'live', true);
  perform _r1s1p.case_('P3 structured: candidate_left with a core turn counts, closes the round and is scored once', 22,
    array['opening', 'intro', 'core'], 'candidate_left', true, 'failed', 'live', true);
  perform _r1s1p.case_('P3 structured: residency_timeout with only opening, intro, wrapup and closing is not counted', 23,
    array['opening', 'intro', 'wrapup', 'closing'], 'residency_timeout', false, 'failed', 'live', true);
  perform _r1s1p.case_('P3 structured: media_off with only intro and closing is not counted', 24,
    array['intro', 'closing'], 'media_off', false, 'failed', 'live', true);
  perform _r1s1p.case_('P3 structured: residency_timeout with a core turn counts', 25,
    array['core'], 'residency_timeout', true, 'failed', 'live', true);
  perform _r1s1p.case_('P3 structured: media_off with a qualify turn counts', 26,
    array['qualify'], 'media_off', true, 'failed', 'live', true);
  perform _r1s1p.case_('P3 structured: role-play phases do not count a structured round', 27,
    array['transition', 'roleplay', 'aside', 'roleplay_exit'], 'candidate_left', false, 'failed', 'live', true);
  perform _r1s1p.case_('P3 structured: provider_error never counts, even after core', 28,
    array['qualify', 'core'], 'provider_error', false, 'failed', 'live', true);
  perform _r1s1p.case_('P3 structured: no_show never counts, even after core', 29,
    array['core'], 'no_show', false, 'failed', 'live', true);
  perform _r1s1p.case_('P3 structured: complete on a completed session counts (one job, from the trigger)', 30,
    array['opening', 'intro'], 'complete', true, 'completed', 'live', true);
  perform _r1s1p.case_('P3 structured: a withdrawn consent with a core turn counts but is never scored', 31,
    array['core'], 'candidate_left', true, 'failed', 'withdrawn', true);
  perform _r1s1p.case_('P3 structured: a full interview that reached core and wrapup counts', 32,
    array['opening', 'intro', 'qualify', 'core', 'wrapup', 'closing'], 'candidate_left', true, 'failed', 'live', true);
  -- Role-play rounds are never affected by the structured branch: 0159's list, nothing added.
  perform _r1s1p.case_('P3 role-play: a core turn alone does not count a role-play round (0159 list unchanged)', 33,
    array['opening', 'core'], 'candidate_left', false);
  perform _r1s1p.case_('P3 role-play: a qualify turn alone does not count a role-play round', 34,
    array['qualify'], 'candidate_left', false);
  perform _r1s1p.case_('P3 role-play: wrapup and closing turns count exactly as before', 35,
    array['opening', 'icebreaker', 'wrapup', 'closing'], 'candidate_left', true);
  perform _r1s1p.case_('P3 role-play: residency_timeout with only closing counts exactly as before', 36,
    array['closing'], 'residency_timeout', true);
end;
$$;

-- =============================================================================================
-- P4. Every 0126 / 0159 case still passes (role-play unchanged).
-- =============================================================================================
do $$
declare ph text; n integer := 40; sid uuid; res jsonb;
begin
  foreach ph in array array['transition', 'roleplay', 'aside', 'roleplay_exit', 'wrapup', 'closing'] loop
    perform _r1s1p.case_('P4 role-play: candidate_left after ' || ph || ' counts', n, array['opening', 'icebreaker', ph], 'candidate_left', true);
    n := n + 1;
  end loop;
  perform _r1s1p.case_('P4 role-play: candidate_left in icebreaker does not count', 50, array['opening', 'icebreaker'], 'candidate_left', false);
  perform _r1s1p.case_('P4 role-play: candidate_left in opening only does not count', 51, array['opening'], 'candidate_left', false);
  perform _r1s1p.case_('P4 no turn at all does not count', 52, array[]::text[], 'candidate_left', false);
  perform _r1s1p.case_('P4 role-play: residency_timeout after roleplay counts', 53, array['roleplay'], 'residency_timeout', true);
  perform _r1s1p.case_('P4 0159: media_off after roleplay counts', 54, array['roleplay'], 'media_off', true);
  perform _r1s1p.case_('P4 0159: media_off in icebreaker does not count', 55, array['icebreaker'], 'media_off', false);
  perform _r1s1p.case_('P4 role-play: a system failure after roleplay does not count', 56, array['roleplay'], 'provider_error', false);
  perform _r1s1p.case_('P4 role-play: no consent record, counted but never scored', 57, array['roleplay'], 'candidate_left', true, 'failed', 'none');
  -- complete: counted on a completed session, the 0116 trigger's one job, no second.
  perform _r1s1p.case_('P4 complete on a completed session counts (one job, from the trigger)', 58, array['opening'], 'complete', true, 'completed');

  -- complete on a session that did not complete.
  sid := _r1s1p.fixture(60, array['roleplay']);
  perform _r1s1p.end_session(sid, 'failed', 'worker_crash');
  res := screening_v2.r1_settle_attempt(sid, 'complete');
  perform _r1s1p.ok('P4 complete on a failed session: session_not_settled', res->>'status' = 'session_not_settled', res::text);
  -- duplicate and conflict.
  res := screening_v2.r1_settle_attempt(sid, 'candidate_left');
  perform _r1s1p.ok('P4 ...then candidate_left settles it (roleplay) and queues one job',
    res->>'status' = 'ok' and (res->>'counted')::boolean and _r1s1p.jobs(sid) = 1, res::text);
  res := screening_v2.r1_settle_attempt(sid, 'candidate_left');
  perform _r1s1p.ok('P4 a replay is a duplicate and queues nothing more',
    res->>'status' = 'duplicate' and (res->>'counted')::boolean and _r1s1p.jobs(sid) = 1, res::text);
  res := screening_v2.r1_settle_attempt(sid, 'no_show');
  perform _r1s1p.ok('P4 a different outcome conflicts', res->>'status' = 'outcome_conflict', res::text);

  -- invalid outcome, unknown attempt, live session.
  sid := _r1s1p.fixture(61, array['roleplay']);
  res := screening_v2.r1_settle_attempt(sid, 'core');
  perform _r1s1p.ok('P4 an unknown outcome is invalid_outcome', res->>'status' = 'invalid_outcome', res::text);
  res := screening_v2.r1_settle_attempt(sid, null);
  perform _r1s1p.ok('P4 a null outcome is invalid_outcome', res->>'status' = 'invalid_outcome', res::text);
  res := screening_v2.r1_settle_attempt(sid, 'candidate_left');
  perform _r1s1p.ok('P4 a live (created) session is session_not_settled', res->>'status' = 'session_not_settled', res::text);
  res := screening_v2.r1_settle_attempt(_r1s1p.id(12, 999), 'candidate_left');
  perform _r1s1p.ok('P4 an unknown session is attempt_not_found', res->>'status' = 'attempt_not_found', res::text);

  -- a cancelled session is settled but never queued.
  sid := _r1s1p.fixture(62, array['roleplay']);
  perform _r1s1p.end_session(sid, 'cancelled', 'recruiter_cancelled');
  res := screening_v2.r1_settle_attempt(sid, 'candidate_left');
  perform _r1s1p.ok('P4 a cancelled session (roleplay reached) is settled but never queued',
    res->>'status' = 'ok' and _r1s1p.jobs(sid) = 0, res::text);

  -- the attempts cap: a round already at attempts_allowed never counts again.
  sid := _r1s1p.fixture(63, array['roleplay'], 'live', 1);
  update screening_v2.interview_rounds set attempts_counted = 1 where id = _r1s1p.id(11, 63);
  perform _r1s1p.end_session(sid, 'failed', 'worker_crash');
  res := screening_v2.r1_settle_attempt(sid, 'candidate_left');
  perform _r1s1p.ok('P4 at attempts_allowed a roleplay attempt is settled uncounted and queues nothing',
    res->>'status' = 'ok' and not (res->>'counted')::boolean and _r1s1p.jobs(sid) = 0
    and (select attempts_counted = 1 from screening_v2.interview_rounds where id = _r1s1p.id(11, 63)), res::text);
end;
$$;

rollback;
