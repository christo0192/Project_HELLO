-- =====================================================================
-- 0254 assertions: an opt-out said before consent is applied, and a do-not-call request is never lost.
-- Run against the complete migration chain, in ONE transaction that is rolled back. Self-contained:
-- every fixture is a plain insert here (no scripts/phone-canary helper). Every call carries an
-- explicit p_now; the halt is never touched. A failed check raises 'phone_optout: <check>: <detail>'.
--
-- The bug (0252 and earlier): an internal candidate.opt_out posted by the gate on an ANSWERED attempt
-- of a `dialing` engagement (the name or the consent question, before disclosure.delivered) matched
-- no branch unless the session was consented-live, so it was stored as unexpected_event and no
-- do-not-call row was written.
--
--   A   answered_unclassified: applied, the in-call #24 result, the do-not-call row, the audit rows,
--       no session bound, no rejection mark (with the 0252 rule switched on and the dial stamped).
--   B   human: the same.
--   R   the 0252 reference (the live body with the four 0254 blocks cut) under a scratch name.
--   C   the consented continuation leg (0114 C1-e) gives exactly the 0252 result.
--   D   the in-call opt-out (#24) gives exactly the 0252 result.
--   E   a replay of the same event is a duplicate and writes nothing more.
--   F   a non-internal source is not applied and writes no row.
--   G   an attempt of another engagement: the subject is the attempt's own engagement, so the
--       posted engagement id is never the one moved; an engagement-scoped post is not applied.
--   H   safety net: a terminal engagement (cancelled after the answer) gets the row, the event stays
--       not applied with its reason; a replay adds no second audit row.
--   I   safety net: an eligible engagement whose answered attempt already ended gets the row, stays
--       eligible, and is no longer due or admissible.
--   J   never answered (dialing or terminal), an epoch above the engagement's: no row.
--   K   after the opt-out no rejection and no hang-up is counted: a late departure post is ignored
--       as terminal and marks nothing.
--   L   a later dial of that person (same engagement, another engagement) is refused.
--   M   a live appointment booked while prerequisites were pending is cancelled by the opt-out.
--   N   the shape 0114 C7 leaves alone (a call booked after a window-closed drop): still not applied.
--       A recruiter's booking does not hold the row back, the candidate's own does; with only the
--       system slot C7 still applies.
--   O   a booked slot in any other state does not hold the row back (the hang-up post won the race
--       on an engagement booked while prerequisites were pending).
--   P   a stale epoch: the row is written, nothing moves, a retry adds nothing; a slot booked before
--       the answer or booked by HR does not hold it back, a call the person booked after the leg
--       ended does; an unanswered attempt and any other stale event write nothing.
--   Q   the same event id re-posted after a first delivery that was recorded as ignored (it came while
--       the line was still ringing, or the 0252 body recorded it): one row, one audit row, a third
--       post adds nothing, and nothing dials or scores that person afterwards.
--   S   the one booking that holds the row back: live, booked by the candidate, after the named
--       attempt ended. S1 it wins over a late opt-out of an earlier attempt; S2 the booking whose
--       own call dropped at window close does not; S3 one made during the call does not; S4 an
--       attempt ended by the lease reclaim counts from the reclaim.
-- No phone number appears here: numbers are built from parts ('+91' || '9' || nine digits).
-- =====================================================================
\set ON_ERROR_STOP on

begin;

create schema if not exists _po;

create function _po.chk(p_check text, p_ok boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_ok is distinct from true then
    raise exception 'phone_optout: %: %', p_check, coalesce(p_detail, 'condition not true');
  end if;
end;
$$;

-- Day N at 11:00 IST plus p_secs seconds (inside the calling window).
create function _po.at(p_day integer, p_secs numeric default 0)
returns timestamptz language sql immutable as $$
  select '2026-12-07T05:30:00Z'::timestamptz + make_interval(days => p_day) + make_interval(secs => p_secs::double precision);
$$;

-- ── Fixtures ───────────────────────────────────────────────────────────────────────────────
do $$
declare
  v_owner uuid := md5('phone_optout:owner')::uuid;
begin
  insert into auth.users (id, email) values (v_owner, 'phone-optout-owner@example.invalid');
  insert into screening_v2.roles (id, title, jd, owner_id)
  values (md5('phone_optout:role:1')::uuid, 'Opt-out fixture one', 'fixture', v_owner),
         (md5('phone_optout:role:2')::uuid, 'Opt-out fixture two', 'fixture', v_owner);
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     screening_mode)
  values (md5('phone_optout:map:1')::uuid, 'phone-optout-job-1', md5('phone_optout:role:1')::uuid, v_owner,
          'phone-optout-stage-christy', 'phone-optout-stage-ta', 'enabled', 'manual', 'phone_primary'),
         (md5('phone_optout:map:2')::uuid, 'phone-optout-job-2', md5('phone_optout:role:2')::uuid, v_owner,
          'phone-optout-stage-christy', 'phone-optout-stage-ta', 'enabled', 'manual', 'phone_primary');
end;
$$;

create function _po.phone(p_n integer)
returns text language sql immutable as $$
  select '+91' || '9' || lpad((540000 + p_n)::text, 9, '0');
$$;

create function _po.cand(p_n integer)
returns uuid language sql immutable as $$
  select md5('phone_optout:cand:' || p_n)::uuid;
$$;

create function _po.digest(p_n integer)
returns text language sql immutable as $$
  select screening_v2.sha256_hex(_po.phone(p_n));
$$;

-- One engagement for candidate n on job j (1 or 2), in p_state. The candidate (granted consent, a
-- valid built number) is created with its first engagement.
create function _po.fx(p_n integer, p_state text default 'eligible', p_job integer default 1)
returns uuid language plpgsql as $$
declare
  v_link uuid := md5('phone_optout:link:' || p_n || ':' || p_job)::uuid;
  v_eng  uuid := md5('phone_optout:eng:' || p_n || ':' || p_job)::uuid;
  v_s    text;
begin
  if not exists (select 1 from screening_v2.candidates where id = _po.cand(p_n)) then
    insert into screening_v2.candidates (id, role_id, name, email, owner_id, status, phone_e164, phone_valid)
    values (_po.cand(p_n), md5('phone_optout:role:1')::uuid, 'Opt-out fixture ' || p_n,
            'phone-optout-' || p_n || '@example.invalid', md5('phone_optout:owner')::uuid, 'screened',
            _po.phone(p_n), true);
    insert into screening_v2.consent_records (candidate_id, status, consents, version)
    values (_po.cand(p_n), 'granted',
            '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[],
            '2026-08-04.1');
  end if;
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id,
     external_resume_file_handle)
  values (v_link, 'phone-optout-app-' || p_n || '-' || p_job, 'phone-optout-job-' || p_job,
          'phone-optout-stage-christy', md5('phone_optout:map:' || p_job)::uuid, _po.cand(p_n), repeat('h', 64));
  foreach v_s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v_link, v_s, null, null, null, null);
  end loop;
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state)
  values (v_eng, v_link, _po.cand(p_n), md5('phone_optout:role:' || p_job)::uuid, p_state);
  return v_eng;
end;
$$;

create function _po.admit(p_eng uuid, p_kind text, p_now timestamptz)
returns uuid language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.admit_phone_attempt(p_eng, p_kind, 'phone-optout', 180, p_now);
  perform _po.chk('admission ' || p_kind, r->>'status' = 'ok', 'refused: ' || r::text);
  return (r->>'attempt_id')::uuid;
end;
$$;

-- Admission, then the 0250 dial stamp one second later (so the 0252 rule could read the attempt).
create function _po.dial(p_eng uuid, p_now timestamptz)
returns uuid language plpgsql as $$
declare v uuid; s text;
begin
  v := _po.admit(p_eng, 'initial', p_now);
  s := screening_v2.stamp_phone_attempt_dial(
         v, (select lease_token from screening_v2.phone_call_attempts where id = v), null, p_now + interval '1 second');
  perform _po.chk('stamp', s = 'stamped', 'got ' || coalesce(s, 'null'));
  return v;
end;
$$;

-- One event. A webhook needs a provider id; the other sources mint their own.
create function _po.post(p_att uuid, p_source text, p_event text, p_now timestamptz,
                         p_eng uuid default null, p_epoch integer default null)
returns jsonb language sql as $$
  select screening_v2.apply_phone_event(
    p_source, p_event, p_att, p_eng,
    case when p_source in ('livekit_webhook', 'provider_callback')
         then 'po-' || replace(coalesce(p_att, p_eng)::text, '-', '') || '-' || replace(p_event, '.', '_')
              || '-' || extract(epoch from p_now)::bigint::text end,
    p_epoch, null, p_now);
$$;

create function _po.must(p_what text, r jsonb)
returns jsonb language plpgsql as $$
begin
  perform _po.chk(p_what, r->>'status' = 'applied', 'not applied: ' || r::text);
  return r;
end;
$$;

create function _po.eng(p_eng uuid)
returns screening_v2.phone_engagements language sql stable as $$
  select * from screening_v2.phone_engagements where id = p_eng;
$$;

create function _po.att(p_att uuid)
returns screening_v2.phone_call_attempts language sql stable as $$
  select * from screening_v2.phone_call_attempts where id = p_att;
$$;

create function _po.sup(p_n integer)
returns screening_v2.phone_suppressions language sql stable as $$
  select * from screening_v2.phone_suppressions where phone_sha256 = _po.digest(p_n);
$$;

create function _po.sup_count(p_n integer)
returns integer language sql stable as $$
  select count(*)::integer from screening_v2.phone_suppressions
   where phone_sha256 = _po.digest(p_n) or candidate_id = _po.cand(p_n);
$$;

create function _po.audits(p_action text, p_target text)
returns integer language sql stable as $$
  select count(*)::integer from screening_v2.audit_events where action = p_action and target_id = p_target;
$$;

-- An in_progress session for candidate n that claims (and is bound to) the engagement, the way the
-- dialer leaves a disclosed leg; with a plan when p_plan (the plan is snapshotted after consent).
create function _po.session(p_n integer, p_eng uuid, p_att uuid, p_plan boolean, p_now timestamptz)
returns uuid language plpgsql as $$
declare v_s uuid;
begin
  insert into screening_v2.call_sessions
    (candidate_id, role_id, mode, provider, external_call_id, status, started_at, phone_engagement_id)
  values (_po.cand(p_n), md5('phone_optout:role:1')::uuid, 'live', 'livekit', 'placeholder', 'created', p_now, p_eng)
  returning id into v_s;
  update screening_v2.call_sessions set external_call_id = 'phone-' || v_s::text where id = v_s;
  update screening_v2.call_sessions set status = 'waiting', waiting_at = p_now where id = v_s;
  update screening_v2.call_sessions set status = 'in_progress' where id = v_s;
  update screening_v2.phone_call_attempts set session_id = v_s where id = p_att;
  update screening_v2.phone_engagements set session_id = v_s where id = p_eng;
  if p_plan then
    insert into screening_v2.phone_session_plans (session_id, engagement_id, source, question_count, questions)
    values (v_s, p_eng, 'default', 1,
            '[{"key":"k1","text":"Can you walk me through a recent project you worked on?","hint":null}]'::jsonb);
  end if;
  return v_s;
end;
$$;

-- Everything apply_phone_event can write for candidate n (all of its engagements).
create function _po.img(p_n integer)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'eng', (select jsonb_agg(to_jsonb(e) order by e.id) from screening_v2.phone_engagements e
             where e.candidate_id = _po.cand(p_n)),
    'att', (select jsonb_agg(to_jsonb(a) order by a.engagement_id, a.attempt_seq)
              from screening_v2.phone_call_attempts a
              join screening_v2.phone_engagements e on e.id = a.engagement_id
             where e.candidate_id = _po.cand(p_n)),
    'ev',  (select jsonb_agg(to_jsonb(v) - 'id' order by v.received_at, v.provider_event_id)
              from screening_v2.phone_call_events v
              join screening_v2.phone_engagements e on e.id = v.engagement_id
             where e.candidate_id = _po.cand(p_n)),
    'ap',  (select jsonb_agg(to_jsonb(ap) - 'id' order by ap.starts_at)
              from screening_v2.phone_appointments ap
              join screening_v2.phone_engagements e on e.id = ap.engagement_id
             where e.candidate_id = _po.cand(p_n)),
    'ses', (select jsonb_agg(to_jsonb(s) order by s.id) from screening_v2.call_sessions s
             where s.candidate_id = _po.cand(p_n)),
    'sup', (select jsonb_agg(to_jsonb(x) - 'id' order by x.phone_sha256) from screening_v2.phone_suppressions x
             where x.phone_sha256 = _po.digest(p_n) or x.candidate_id = _po.cand(p_n)),
    'au',  (select jsonb_agg(to_jsonb(u) - 'id' order by u.action, u.target_id, u.metadata::text)
              from screening_v2.audit_events u
             where u.target_id = _po.digest(p_n)
                or u.target_id in (select e.id::text from screening_v2.phone_engagements e
                                    where e.candidate_id = _po.cand(p_n))
                or u.target_id in (select a.id::text from screening_v2.phone_call_attempts a
                                     join screening_v2.phone_engagements e on e.id = a.engagement_id
                                    where e.candidate_id = _po.cand(p_n))));
$$;

-- Runs one internal event through p_fn inside a subtransaction, captures the answer and the image of
-- candidate n, and undoes everything. Variables survive the undo; the database does not change.
create function _po.trial(p_fn text, p_n integer, p_att uuid, p_event text, p_now timestamptz)
returns jsonb language plpgsql as $$
declare
  v_r   jsonb;
  v_out jsonb;
begin
  begin
    execute format('select %s(%L, %L, %L::uuid, null, null, null, null, %L::timestamptz)',
                   p_fn, 'internal', p_event, p_att, p_now)
      into v_r;
    v_out := jsonb_build_object('ret', v_r - 'event_id', 'img', _po.img(p_n));
    raise exception using errcode = 'P0001', message = 'po_undo';
  exception when raise_exception then
    if sqlerrm <> 'po_undo' then
      raise;
    end if;
  end;
  return v_out;
end;
$$;

-- With the 0252 rule switched on (limit 2, ring 7 s, talk 9 s), so a missing mark below means the
-- opt-out was not read as a rejection, not that the rule was off.
update screening_v2.phone_dial_rules set reject_limit = 2, reject_ring_seconds = 7, reject_talk_seconds = 9 where id;

-- ═════════════════════════════════════════════════════════════════════
-- A. The bug: answered_unclassified, opt-out at the name question, no consent.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e  uuid := _po.fx(1);
  a  uuid;
  t0 timestamptz := _po.at(0);
  r  jsonb;
  v  screening_v2.phone_engagements%rowtype;
  w  screening_v2.phone_call_attempts%rowtype;
  s  screening_v2.phone_suppressions%rowtype;
  ev screening_v2.phone_call_events%rowtype;
begin
  a := _po.dial(e, t0);
  perform _po.must('A call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '6 seconds'));
  perform _po.chk('A precondition: dialing, answered_unclassified',
    (_po.eng(e)).state = 'dialing' and (_po.att(a)).state = 'answered_unclassified');

  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '9 seconds');
  perform _po.chk('A applied (0252: unexpected_event)', r->>'status' = 'applied' and (r->>'applied')::boolean,
                  r::text);
  perform _po.chk('A answer states', r->>'engagement_state' = 'opted_out' and r->>'attempt_state' = 'ended', r::text);
  v := _po.eng(e);
  perform _po.chk('A engagement opted_out / candidate_opt_out, terminal',
    v.state = 'opted_out' and v.state_reason = 'candidate_opt_out' and v.terminal_at = t0 + interval '9 seconds',
    v.state || '/' || coalesce(v.state_reason, '-'));
  perform _po.chk('A nothing charged', v.no_answer_attempts = 0 and v.provider_failures = 0 and v.reconnects_used = 0);
  w := _po.att(a);
  perform _po.chk('A attempt ended / opt_out, lease released',
    w.state = 'ended' and w.outcome_class = 'opt_out' and w.ended_at = t0 + interval '9 seconds'
    and w.lease_token is null and w.lease_owner is null, to_jsonb(w)::text);
  perform _po.chk('A no session bound', w.session_id is null and v.session_id is null);
  perform _po.chk('A no rejection mark (rule on, dial stamped)', w.rejection is null and w.dial_started_at is not null);
  s := _po.sup(1);
  perform _po.chk('A do-not-call row written',
    s.id is not null and s.candidate_id = _po.cand(1) and s.reason = 'candidate_opt_out' and s.source = 'candidate'
    and s.created_at = t0 + interval '9 seconds', coalesce(to_jsonb(s)::text, 'no row'));
  perform _po.chk('A audit: suppression added, opt-out recorded',
    _po.audits('phone_suppression_added', _po.digest(1)) = 1
    and _po.audits('phone_opt_out_recorded', e::text) = 1);
  perform _po.chk('A opt-out audit says the suppression was written',
    (select (metadata->>'suppression_written')::boolean and metadata->>'reason' = 'candidate_opt_out'
            and metadata->>'event_type' = 'candidate.opt_out'
       from screening_v2.audit_events where action = 'phone_opt_out_recorded' and target_id = e::text));
  select * into ev from screening_v2.phone_call_events where attempt_id = a and event_type = 'candidate.opt_out';
  perform _po.chk('A ledger row applied', ev.applied and ev.ignored_reason is null, to_jsonb(ev)::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- B. Classified human, opt-out at the consent question.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e  uuid := _po.fx(2);
  a  uuid;
  t0 timestamptz := _po.at(0, 60);
  r  jsonb;
  v  screening_v2.phone_engagements%rowtype;
  w  screening_v2.phone_call_attempts%rowtype;
begin
  a := _po.dial(e, t0);
  perform _po.must('B call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '5 seconds'));
  perform _po.must('B classify.human', _po.post(a, 'internal', 'classify.human', t0 + interval '7 seconds'));
  perform _po.chk('B precondition: dialing, human', (_po.eng(e)).state = 'dialing' and (_po.att(a)).state = 'human');
  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '20 seconds');
  perform _po.chk('B applied', r->>'status' = 'applied', r::text);
  v := _po.eng(e);
  w := _po.att(a);
  perform _po.chk('B engagement and attempt',
    v.state = 'opted_out' and v.state_reason = 'candidate_opt_out' and v.terminal_at is not null
    and w.state = 'ended' and w.outcome_class = 'opt_out' and w.rejection is null and w.session_id is null,
    v.state || ' ' || w.state || '/' || coalesce(w.outcome_class, '-'));
  perform _po.chk('B do-not-call row', (_po.sup(2)).reason = 'candidate_opt_out' and (_po.sup(2)).source = 'candidate');
  perform _po.chk('B classification audit kept', _po.audits('phone_attempt_classified', a::text) = 1);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- R. The 0252 reference: the live definition with every 0254 block cut out (from the start of the
--    line holding the open marker to the end of the line holding the close marker), installed under
--    a scratch name in this rolled-back transaction.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  v_def   text := pg_get_functiondef(
                    'screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)'::regprocedure);
  v_open  text := '-- ▼ 0254 opt-out';
  v_close text := '-- ▲ 0254 opt-out';
  v_i     integer;
  v_j     integer;
  v_b     integer;
  v_k     integer;
  v_n     integer := 0;
begin
  loop
    v_i := strpos(v_def, v_open);
    exit when v_i = 0;
    v_b := v_i;
    while v_b > 1 and substr(v_def, v_b - 1, 1) <> E'\n' loop v_b := v_b - 1; end loop;
    v_j := strpos(substr(v_def, v_i), v_close);
    perform _po.chk('R close marker', v_j > 0);
    v_k := v_i + v_j - 1 + length(v_close);
    while v_k <= length(v_def) and substr(v_def, v_k, 1) <> E'\n' loop v_k := v_k + 1; end loop;
    v_def := substr(v_def, 1, v_b - 1) || substr(v_def, v_k + 1);
    v_n := v_n + 1;
  end loop;
  perform _po.chk('R four blocks cut', v_n = 4, v_n::text);
  perform _po.chk('R nothing of 0254 left',
    strpos(v_def, '0254') = 0 and strpos(v_def, 'v_optout_pre_consent') = 0);
  perform _po.chk('R the 0252 rule is still there', strpos(v_def, '0252 rejections') > 0);
  v_def := replace(v_def, 'FUNCTION screening_v2.apply_phone_event(', 'FUNCTION _po.ref_apply_phone_event(');
  perform _po.chk('R renamed', strpos(v_def, 'FUNCTION _po.ref_apply_phone_event(') > 0);
  execute v_def;
end;
$$;

-- The reference reproduces the bug on a fresh dialing leg (and the live function does not).
do $$
declare
  e  uuid := _po.fx(3);
  a  uuid;
  t0 timestamptz := _po.at(0, 120);
  x  jsonb;
  y  jsonb;
begin
  a := _po.dial(e, t0);
  perform _po.must('R call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '4 seconds'));
  x := _po.trial('screening_v2.apply_phone_event', 3, a, 'candidate.opt_out', t0 + interval '8 seconds');
  y := _po.trial('_po.ref_apply_phone_event', 3, a, 'candidate.opt_out', t0 + interval '8 seconds');
  perform _po.chk('R 0252 reference: unexpected_event, no row',
    y->'ret'->>'ignored_reason' = 'unexpected_event' and y->'img'->'sup' = 'null'::jsonb, y::text);
  perform _po.chk('R live: applied', x->'ret'->>'status' = 'applied', x::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- C. The consented continuation leg (0114 C1-e): exactly the 0252 result, the leg bound to the
--    session and the session cancelled.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e   uuid := _po.fx(4);
  a1  uuid;
  a2  uuid;
  ses uuid;
  t0  timestamptz := _po.at(0, 180);
  x   jsonb;
  y   jsonb;
begin
  a1 := _po.dial(e, t0);
  perform _po.must('C call.answered', _po.post(a1, 'internal', 'call.answered', t0 + interval '5 seconds'));
  perform _po.must('C classify.human', _po.post(a1, 'internal', 'classify.human', t0 + interval '7 seconds'));
  perform _po.must('C disclosure.delivered', _po.post(a1, 'internal', 'disclosure.delivered', t0 + interval '30 seconds'));
  ses := _po.session(4, e, a1, true, t0 + interval '30 seconds');
  perform _po.must('C drop', _po.post(a1, 'livekit_webhook', 'sip.participant_left', t0 + interval '3 minutes'));
  perform _po.chk('C precondition: reconnecting', (_po.eng(e)).state = 'reconnecting', (_po.eng(e)).state);
  a2 := _po.admit(e, 'reconnect', t0 + interval '4 minutes');
  perform _po.must('C reconnect answered', _po.post(a2, 'internal', 'call.answered', t0 + interval '4 minutes 20 seconds'));
  perform _po.chk('C precondition: dialing, consented-live session',
    (_po.eng(e)).state = 'dialing' and (_po.eng(e)).session_id = ses);
  x := _po.trial('screening_v2.apply_phone_event', 4, a2, 'candidate.opt_out', t0 + interval '5 minutes');
  y := _po.trial('_po.ref_apply_phone_event', 4, a2, 'candidate.opt_out', t0 + interval '5 minutes');
  perform _po.chk('C applied as before', x->'ret'->>'status' = 'applied', x::text);
  perform _po.chk('C live equals the 0252 reference', x = y, 'live: ' || x::text || ' | 0252: ' || y::text);
  perform _po.chk('C leg bound, session cancelled',
    exists (select 1 from jsonb_array_elements(x->'img'->'att') q
             where q->>'id' = a2::text and q->>'session_id' = ses::text and q->>'outcome_class' = 'opt_out')
    and exists (select 1 from jsonb_array_elements(x->'img'->'ses') q
                 where q->>'id' = ses::text and q->>'status' = 'cancelled'
                   and q->>'terminal_reason' = 'candidate_opt_out'), x::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- D. The in-call opt-out (#24): exactly the 0252 result.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e   uuid := _po.fx(5);
  a   uuid;
  ses uuid;
  t0  timestamptz := _po.at(0, 240);
  x   jsonb;
  y   jsonb;
begin
  a := _po.dial(e, t0);
  perform _po.must('D call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '5 seconds'));
  perform _po.must('D classify.human', _po.post(a, 'internal', 'classify.human', t0 + interval '7 seconds'));
  perform _po.must('D disclosure.delivered', _po.post(a, 'internal', 'disclosure.delivered', t0 + interval '30 seconds'));
  ses := _po.session(5, e, a, true, t0 + interval '30 seconds');
  perform _po.chk('D precondition: in_call', (_po.eng(e)).state = 'in_call');
  x := _po.trial('screening_v2.apply_phone_event', 5, a, 'candidate.opt_out', t0 + interval '2 minutes');
  y := _po.trial('_po.ref_apply_phone_event', 5, a, 'candidate.opt_out', t0 + interval '2 minutes');
  perform _po.chk('D applied as before', x->'ret'->>'status' = 'applied'
                  and x->'ret'->>'engagement_state' = 'opted_out', x::text);
  perform _po.chk('D live equals the 0252 reference', x = y, 'live: ' || x::text || ' | 0252: ' || y::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- E. A replay of A's event: a duplicate with the original answer; nothing more is written.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e   uuid := md5('phone_optout:eng:1:1')::uuid;
  a   uuid := (select id from screening_v2.phone_call_attempts where engagement_id = md5('phone_optout:eng:1:1')::uuid);
  b   jsonb := _po.img(1);
  r   jsonb;
begin
  r := _po.post(a, 'internal', 'candidate.opt_out', _po.at(0, 30));
  perform _po.chk('E duplicate, original verdict',
    r->>'status' = 'applied' and (r->>'duplicate')::boolean and r->>'ignored_reason' is null, r::text);
  perform _po.chk('E nothing written', _po.img(1) = b, _po.img(1)::text);
  perform _po.chk('E one row, one suppression audit', _po.sup_count(1) = 1
                  and _po.audits('phone_suppression_added', _po.digest(1)) = 1);
  perform _po.chk('E engagement unchanged', (_po.eng(e)).state = 'opted_out');
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- F. A non-internal source (a webhook carrying the same event type) is not applied and writes no row.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e  uuid := _po.fx(6);
  a  uuid;
  t0 timestamptz := _po.at(0, 300);
  r  jsonb;
begin
  a := _po.dial(e, t0);
  perform _po.must('F call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '5 seconds'));
  r := _po.post(a, 'livekit_webhook', 'candidate.opt_out', t0 + interval '9 seconds');
  perform _po.chk('F webhook not applied', r->>'ignored_reason' = 'unexpected_event', r::text);
  r := _po.post(a, 'reconciliation', 'candidate.opt_out', t0 + interval '10 seconds');
  perform _po.chk('F reconciliation not applied', r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _po.chk('F still dialing / answered, no row',
    (_po.eng(e)).state = 'dialing' and (_po.att(a)).state = 'answered_unclassified' and _po.sup_count(6) = 0);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- G. An attempt of another engagement. The subject is always the attempt's own engagement (0042
--    resolves it from the attempt), so a post naming engagement Y and an attempt of X never moves Y
--    or suppresses Y's person; an engagement-scoped post (no attempt) is not applied and writes no row.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  ex uuid := _po.fx(7);
  ey uuid := _po.fx(8);
  ax uuid;
  ay uuid;
  t0 timestamptz := _po.at(0, 360);
  r  jsonb;
begin
  ax := _po.dial(ex, t0);
  ay := _po.dial(ey, t0 + interval '1 second');
  perform _po.must('G answer x', _po.post(ax, 'internal', 'call.answered', t0 + interval '5 seconds'));
  perform _po.must('G answer y', _po.post(ay, 'internal', 'call.answered', t0 + interval '6 seconds'));
  -- x's answered attempt, posted with y's engagement id: x's person opted out, y untouched.
  r := _po.post(ax, 'internal', 'candidate.opt_out', t0 + interval '9 seconds', ey);
  perform _po.chk('G applied to x', r->>'status' = 'applied' and (_po.eng(ex)).state = 'opted_out'
                  and _po.sup_count(7) = 1, r::text);
  perform _po.chk('G y untouched', (_po.eng(ey)).state = 'dialing' and (_po.att(ay)).state = 'answered_unclassified'
                  and _po.sup_count(8) = 0);
  perform _po.chk('G the ledger row names x, not y',
    (select engagement_id = ex from screening_v2.phone_call_events
      where attempt_id = ax and event_type = 'candidate.opt_out'));
  -- Engagement-scoped: no attempt, no edge, no row.
  r := _po.post(null, 'internal', 'candidate.opt_out', t0 + interval '10 seconds', ey);
  perform _po.chk('G engagement-scoped not applied', r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _po.chk('G y still untouched', (_po.eng(ey)).state = 'dialing' and _po.sup_count(8) = 0);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- H. Safety net on a terminal engagement: answered, then cancelled by HR, then the opt-out arrives.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e  uuid := _po.fx(9);
  a  uuid;
  t0 timestamptz := _po.at(0, 420);
  r  jsonb;
  r2 jsonb;
  v0 screening_v2.phone_engagements%rowtype;
  ev screening_v2.phone_call_events%rowtype;
begin
  a := _po.dial(e, t0);
  perform _po.must('H call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '5 seconds'));
  perform _po.must('H hr.cancelled', _po.post(a, 'internal', 'hr.cancelled', t0 + interval '8 seconds'));
  v0 := _po.eng(e);
  perform _po.chk('H precondition: cancelled, attempt ended answered',
    v0.state = 'cancelled' and (_po.att(a)).state = 'ended' and (_po.att(a)).answered_at is not null);
  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '9 seconds');
  perform _po.chk('H answer unchanged: ignored terminal',
    r->>'status' = 'ignored' and not (r->>'applied')::boolean and r->>'ignored_reason' = 'terminal'
    and not (r->>'duplicate')::boolean, r::text);
  select * into ev from screening_v2.phone_call_events where attempt_id = a and event_type = 'candidate.opt_out';
  perform _po.chk('H ledger row not applied, reason kept', not ev.applied and ev.ignored_reason = 'terminal');
  perform _po.chk('H do-not-call row written',
    (_po.sup(9)).reason = 'candidate_opt_out' and (_po.sup(9)).source = 'candidate'
    and (_po.sup(9)).candidate_id = _po.cand(9));
  perform _po.chk('H one suppression audit naming the ignored reason',
    (select count(*) = 1 and bool_and(metadata->>'ignored_reason' = 'terminal'
                                      and metadata->>'engagement_id' = e::text
                                      and metadata->>'reason' = 'candidate_opt_out')
       from screening_v2.audit_events where action = 'phone_suppression_added' and target_id = _po.digest(9)));
  perform _po.chk('H engagement and attempt untouched',
    to_jsonb(_po.eng(e)) = to_jsonb(v0) and (_po.att(a)).outcome_class = 'cancelled');
  perform _po.chk('H no opt-out recorded on the engagement', _po.audits('phone_opt_out_recorded', e::text) = 0);
  r2 := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '15 seconds');
  perform _po.chk('H replay: duplicate of the ignored verdict',
    r2->>'status' = 'ignored' and (r2->>'duplicate')::boolean and r2->>'ignored_reason' = 'terminal', r2::text);
  perform _po.chk('H replay: still one row, one audit',
    _po.sup_count(9) = 1 and _po.audits('phone_suppression_added', _po.digest(9)) = 1);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- I. Safety net on unexpected_event: the departure post won the race (the attempt ended
--    abandoned_pre_disclosure, the engagement went back to eligible), then the opt-out arrives.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e  uuid := _po.fx(10);
  a  uuid;
  t0 timestamptz := _po.at(0, 480);
  r  jsonb;
  v0 screening_v2.phone_engagements%rowtype;
begin
  a := _po.dial(e, t0);
  perform _po.must('I call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '5 seconds'));
  perform _po.must('I departure', _po.post(a, 'internal', 'sip.participant_left', t0 + interval '30 seconds'));
  v0 := _po.eng(e);
  perform _po.chk('I precondition: eligible', v0.state = 'eligible', v0.state);
  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '31 seconds');
  perform _po.chk('I answer unchanged: unexpected_event', r->>'status' = 'ignored'
                  and r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _po.chk('I do-not-call row written', (_po.sup(10)).reason = 'candidate_opt_out');
  perform _po.chk('I engagement not moved', to_jsonb(_po.eng(e)) = to_jsonb(v0));
  perform _po.chk('I no longer due tomorrow',
    not exists (select 1 from screening_v2.list_phone_due(_po.at(1, 60), 200, 60, e, false)));
  r := screening_v2.admit_phone_attempt(e, 'initial', 'phone-optout', 180, _po.at(1, 60));
  perform _po.chk('I admission refused suppressed', r->>'status' = 'suppressed', r::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- J. No row: never answered (dialing, and terminal), an epoch above the engagement's.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e1 uuid := _po.fx(11);
  e2 uuid := _po.fx(12);
  e3 uuid := _po.fx(13);
  a1 uuid;
  a2 uuid;
  a3 uuid;
  a4 uuid;
  ses uuid;
  t0 timestamptz := _po.at(0, 540);
  r  jsonb;
  ep integer;
begin
  -- Never answered, engagement dialing.
  a1 := _po.dial(e1, t0);
  r := _po.post(a1, 'internal', 'candidate.opt_out', t0 + interval '9 seconds');
  perform _po.chk('J ringing: unexpected_event', r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _po.chk('J ringing: no row, still dialing', _po.sup_count(11) = 0 and (_po.eng(e1)).state = 'dialing');
  -- Never answered, engagement terminal (HR cancelled while it rang).
  a2 := _po.dial(e2, t0 + interval '1 second');
  perform _po.must('J hr.cancelled', _po.post(a2, 'internal', 'hr.cancelled', t0 + interval '4 seconds'));
  r := _po.post(a2, 'internal', 'candidate.opt_out', t0 + interval '9 seconds');
  perform _po.chk('J terminal unanswered: ignored terminal', r->>'ignored_reason' = 'terminal', r::text);
  perform _po.chk('J terminal unanswered: no row', _po.sup_count(12) = 0);
  -- Epoch fence: a disclosed leg drops (reconnecting, epoch bumped); a reconnect leg is admitted and
  -- rings; a post for the first leg with an epoch above the engagement's writes nothing.
  a3 := _po.dial(e3, t0 + interval '2 seconds');
  perform _po.must('J answered', _po.post(a3, 'internal', 'call.answered', t0 + interval '6 seconds'));
  perform _po.must('J disclosed', _po.post(a3, 'internal', 'disclosure.delivered', t0 + interval '30 seconds'));
  ses := _po.session(13, e3, a3, false, t0 + interval '30 seconds');
  perform _po.must('J drop', _po.post(a3, 'livekit_webhook', 'sip.participant_left', t0 + interval '2 minutes'));
  ep := (_po.eng(e3)).epoch;
  r := _po.post(a3, 'internal', 'candidate.opt_out', t0 + interval '2 minutes 2 seconds', null, ep + 1);
  perform _po.chk('J higher epoch: unexpected_event', r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _po.chk('J epoch fence: no row, still reconnecting',
    _po.sup_count(13) = 0 and (_po.eng(e3)).state = 'reconnecting');
  a4 := _po.admit(e3, 'reconnect', t0 + interval '3 minutes');
  r := _po.post(a4, 'internal', 'candidate.opt_out', t0 + interval '3 minutes 5 seconds');
  perform _po.chk('J reconnect leg ringing: unexpected_event, no row',
    r->>'ignored_reason' = 'unexpected_event' and _po.sup_count(13) = 0, r::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- K. No rejection and no hang-up counted for the opt-out call: the worker's late departure post on
--    A's attempt is ignored as terminal and marks nothing; the attempt never reads as a hang-up.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e  uuid := md5('phone_optout:eng:1:1')::uuid;
  a  uuid := (select id from screening_v2.phone_call_attempts where engagement_id = md5('phone_optout:eng:1:1')::uuid);
  r  jsonb;
  w  screening_v2.phone_call_attempts%rowtype;
begin
  r := _po.post(a, 'internal', 'sip.participant_left', _po.at(0, 11));
  perform _po.chk('K late departure ignored as terminal', r->>'ignored_reason' = 'terminal', r::text);
  w := _po.att(a);
  perform _po.chk('K attempt: opt_out, no rejection, no hang-up outcome',
    w.outcome_class = 'opt_out' and w.rejection is null, to_jsonb(w)::text);
  perform _po.chk('K engagement reason is the opt-out, not a cap',
    (_po.eng(e)).state_reason = 'candidate_opt_out');
  perform _po.chk('K no applied hang-up event on the attempt',
    not exists (select 1 from screening_v2.phone_call_events
                 where attempt_id = a and applied and event_type in ('sip.participant_left', 'sip.connection_aborted')));
  perform _po.chk('K no rejection anywhere in this file''s attempts',
    not exists (select 1 from screening_v2.phone_call_attempts x
                  join screening_v2.phone_engagements y on y.id = x.engagement_id
                 where y.candidate_id in (select _po.cand(n) from generate_series(1, 20) n)
                   and x.rejection is not null));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- L. A later dial of that person is refused: the same engagement (terminal) and the person's other
--    engagement on another job (suppressed).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e1 uuid := md5('phone_optout:eng:1:1')::uuid;
  e2 uuid := _po.fx(1, 'eligible', 2);
  r  jsonb;
begin
  r := screening_v2.admit_phone_attempt(e1, 'initial', 'phone-optout', 180, _po.at(1, 60));
  perform _po.chk('L same engagement refused terminal', r->>'status' = 'engagement_terminal', r::text);
  r := screening_v2.admit_phone_attempt(e2, 'initial', 'phone-optout', 180, _po.at(1, 60));
  perform _po.chk('L other engagement refused suppressed', r->>'status' = 'suppressed', r::text);
  perform _po.chk('L other engagement not due',
    not exists (select 1 from screening_v2.list_phone_due(_po.at(1, 60), 200, 60, e2, false)));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- M. A live appointment survives into `dialing` when it was booked while prerequisites were pending;
--    the opt-out before consent cancels it.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e  uuid := _po.fx(14, 'pending_prereqs');
  a  uuid;
  t0 timestamptz := _po.at(0, 600);
  r  jsonb;
  ap screening_v2.phone_appointments%rowtype;
begin
  r := screening_v2.schedule_phone_appointment(e, _po.at(2), _po.at(2) + interval '30 minutes', 'hr_manual',
                                               md5('phone_optout:owner')::uuid, null, t0);
  perform _po.chk('M booked while prerequisites pending', r->>'status' = 'ok_prereqs_pending', r::text);
  perform _po.must('M prereq.satisfied', _po.post(null, 'internal', 'prereq.satisfied', t0 + interval '1 second', e));
  perform _po.chk('M precondition: eligible with a live slot', (_po.eng(e)).state = 'eligible'
    and exists (select 1 from screening_v2.phone_appointments where engagement_id = e and status = 'scheduled'));
  a := _po.dial(e, t0 + interval '2 seconds');
  perform _po.must('M call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '8 seconds'));
  perform _po.chk('M precondition: dialing with a live slot', (_po.eng(e)).state = 'dialing'
    and exists (select 1 from screening_v2.phone_appointments where engagement_id = e and status = 'scheduled'));
  perform _po.must('M opt-out', _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '12 seconds'));
  select * into ap from screening_v2.phone_appointments where engagement_id = e;
  perform _po.chk('M slot cancelled',
    ap.status = 'cancelled' and ap.cancel_reason = 'engagement_cancelled' and ap.updated_at = t0 + interval '12 seconds',
    to_jsonb(ap)::text);
  perform _po.chk('M no live appointment left for the person',
    not exists (select 1 from screening_v2.phone_appointments p
                  join screening_v2.phone_engagements g on g.id = p.engagement_id
                 where g.candidate_id = _po.cand(14) and p.status in ('scheduled', 'confirmed')));
  perform _po.chk('M opted out with the row', (_po.eng(e)).state = 'opted_out' and _po.sup_count(14) = 1);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- N. The shape 0114 C7 leaves alone: a disclosed leg drops outside the window (scheduled /
--    window_closed), a call is booked (it replaces the system slot), then the opt-out arrives. Not
--    applied, as in 0252. Booked by HR: the row is written. Booked by the candidate: no row. With
--    only the system slot, C7 applies.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e     uuid := _po.fx(15);
  f     uuid := _po.fx(16);
  g     uuid := _po.fx(26);
  a     uuid;
  b     uuid;
  c     uuid;
  t0    timestamptz := _po.at(0, 660);
  night timestamptz := '2026-12-07T16:00:00Z';   -- 21:30 IST, the window is closed
  r     jsonb;
begin
  a := _po.dial(e, t0);
  perform _po.must('N call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '5 seconds'));
  perform _po.must('N disclosed', _po.post(a, 'internal', 'disclosure.delivered', t0 + interval '30 seconds'));
  perform _po.session(15, e, a, true, t0 + interval '30 seconds');
  perform _po.must('N night drop', _po.post(a, 'livekit_webhook', 'sip.participant_left', night));
  perform _po.chk('N precondition: scheduled / window_closed',
    (_po.eng(e)).state = 'scheduled' and (_po.eng(e)).state_reason = 'window_closed');
  update screening_v2.phone_appointments
     set status = 'superseded', cancel_reason = 'superseded', version = version + 1
   where engagement_id = e and status = 'scheduled';
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, _po.at(1), _po.at(1) + interval '30 minutes', screening_v2.phone_ist_date(_po.at(1)), 'scheduled',
          'hr_manual', md5('phone_optout:owner')::uuid, night, night);
  r := _po.post(a, 'internal', 'candidate.opt_out', night + interval '5 seconds');
  perform _po.chk('N not applied', r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _po.chk('N HR booked: the row is written, still scheduled, the booked slot kept',
    _po.sup_count(15) = 1 and (_po.eng(e)).state = 'scheduled'
    and exists (select 1 from screening_v2.phone_appointments
                 where engagement_id = e and source = 'hr_manual' and status = 'scheduled'), r::text);

  -- The candidate booked it, after the drop: they changed their mind, no row.
  c := _po.dial(g, t0 + interval '2 seconds');
  perform _po.must('N3 call.answered', _po.post(c, 'internal', 'call.answered', t0 + interval '7 seconds'));
  perform _po.must('N3 disclosed', _po.post(c, 'internal', 'disclosure.delivered', t0 + interval '32 seconds'));
  perform _po.session(26, g, c, true, t0 + interval '32 seconds');
  perform _po.must('N3 night drop', _po.post(c, 'livekit_webhook', 'sip.participant_left', night));
  update screening_v2.phone_appointments
     set status = 'superseded', cancel_reason = 'superseded', version = version + 1
   where engagement_id = g and status = 'scheduled';
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
  values (g, _po.at(1), _po.at(1) + interval '30 minutes', screening_v2.phone_ist_date(_po.at(1)), 'scheduled',
          'candidate_whatsapp', night + interval '3 minutes', night + interval '3 minutes');
  r := _po.post(c, 'internal', 'candidate.opt_out', night + interval '4 minutes');
  perform _po.chk('N3 the candidate booked after the drop: not applied, no row',
    r->>'ignored_reason' = 'unexpected_event' and _po.sup_count(26) = 0
    and (_po.eng(g)).state = 'scheduled', r::text);

  -- The same drop with only the system slot: the C7 branch applies, as in 0252.
  b := _po.dial(f, t0 + interval '1 second');
  perform _po.must('N2 call.answered', _po.post(b, 'internal', 'call.answered', t0 + interval '6 seconds'));
  perform _po.must('N2 disclosed', _po.post(b, 'internal', 'disclosure.delivered', t0 + interval '31 seconds'));
  perform _po.session(16, f, b, true, t0 + interval '31 seconds');
  perform _po.must('N2 night drop', _po.post(b, 'livekit_webhook', 'sip.participant_left', night));
  r := _po.post(b, 'internal', 'candidate.opt_out', night + interval '5 seconds');
  perform _po.chk('N2 C7 applied', r->>'status' = 'applied' and (_po.eng(f)).state = 'opted_out'
                  and _po.sup_count(16) = 1, r::text);
  perform _po.chk('N2 the system slot cancelled by the C7 tail',
    not exists (select 1 from screening_v2.phone_appointments
                 where engagement_id = f and status in ('scheduled', 'confirmed')));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- O. M's shape, but the hang-up post lands before the opt-out: the engagement is eligible with an HR
--    slot still live. Not applied, the row is written, and a later dial is refused as suppressed.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e  uuid := _po.fx(17, 'pending_prereqs');
  a  uuid;
  t0 timestamptz := _po.at(0, 720);
  r  jsonb;
begin
  r := screening_v2.schedule_phone_appointment(e, _po.at(2), _po.at(2) + interval '30 minutes', 'hr_manual',
                                               md5('phone_optout:owner')::uuid, null, t0);
  perform _po.chk('O booked', r->>'status' = 'ok_prereqs_pending', r::text);
  perform _po.must('O prereq.satisfied', _po.post(null, 'internal', 'prereq.satisfied', t0 + interval '1 second', e));
  a := _po.dial(e, t0 + interval '2 seconds');
  perform _po.must('O call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '8 seconds'));
  perform _po.must('O departure', _po.post(a, 'internal', 'sip.participant_left', t0 + interval '40 seconds'));
  perform _po.chk('O precondition: eligible with a live hr slot', (_po.eng(e)).state = 'eligible'
    and exists (select 1 from screening_v2.phone_appointments
                 where engagement_id = e and source = 'hr_manual' and status = 'scheduled'));
  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '41 seconds');
  perform _po.chk('O not applied', r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _po.chk('O do-not-call row written', (_po.sup(17)).reason = 'candidate_opt_out');
  r := screening_v2.admit_phone_attempt(e, 'initial', 'phone-optout', 180, _po.at(1, 60));
  perform _po.chk('O no later dial', r->>'status' = 'suppressed', r::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- P. A stale epoch. The engagement's epoch moved on while a person on the older leg said "stop calling
--    me". The fence protects the call state; the do-not-call row is about the person.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e   uuid[];
  a   uuid[];
  t0  timestamptz := _po.at(0, 780);
  t   timestamptz;
  r   jsonb;
  eng jsonb;
  att jsonb;
  b   uuid;
  ep  integer;
  i   integer;
  aud integer;
begin
  -- Four people whose disclosed leg dropped (reconnecting, epoch above the leg's first one).
  -- The second one's HR slot was booked before the answer; the third books a call after it.
  for i in 1..4 loop
    t := t0 + make_interval(secs => i);
    e[i] := _po.fx(17 + i, case when i = 2 then 'pending_prereqs' else 'eligible' end);
    if i = 2 then
      r := screening_v2.schedule_phone_appointment(e[i], _po.at(2), _po.at(2) + interval '30 minutes', 'hr_manual',
                                                   md5('phone_optout:owner')::uuid, null, t - interval '2 seconds');
      perform _po.chk('P booked before', r->>'status' = 'ok_prereqs_pending', r::text);
      perform _po.must('P prereq', _po.post(null, 'internal', 'prereq.satisfied', t - interval '1 second', e[i]));
    end if;
    a[i] := _po.dial(e[i], t);
    perform _po.must('P answered', _po.post(a[i], 'internal', 'call.answered', t + interval '5 seconds'));
    perform _po.must('P disclosed', _po.post(a[i], 'internal', 'disclosure.delivered', t + interval '30 seconds'));
    perform _po.session(17 + i, e[i], a[i], false, t + interval '30 seconds');
    perform _po.must('P drop', _po.post(a[i], 'livekit_webhook', 'sip.participant_left', t + interval '2 minutes'));
  end loop;

  -- P1: the row is written, neither the engagement nor the attempt moves, a retry adds nothing.
  ep := (_po.eng(e[1])).epoch;
  eng := to_jsonb(_po.eng(e[1]));
  att := (select to_jsonb(x) from screening_v2.phone_call_attempts x where x.id = a[1]);
  r := _po.post(a[1], 'internal', 'candidate.opt_out', t0 + interval '3 minutes', null, ep - 1);
  perform _po.chk('P1 still answered stale_epoch, not applied',
    r->>'ignored_reason' = 'stale_epoch' and r->>'status' = 'ignored' and not (r->>'applied')::boolean, r::text);
  perform _po.chk('P1 the do-not-call row', _po.sup_count(18) = 1
    and (_po.sup(18)).reason = 'candidate_opt_out' and (_po.sup(18)).source = 'candidate');
  perform _po.chk('P1 the engagement did not move', to_jsonb(_po.eng(e[1])) = eng, to_jsonb(_po.eng(e[1]))::text);
  perform _po.chk('P1 the attempt did not move',
    (select to_jsonb(x) from screening_v2.phone_call_attempts x where x.id = a[1]) = att);
  aud := (select count(*) from screening_v2.audit_events where action = 'phone_suppression_added'
            and metadata->>'engagement_id' = e[1]::text);
  perform _po.chk('P1 one audit row', aud = 1, aud::text);
  r := _po.post(a[1], 'internal', 'candidate.opt_out', t0 + interval '3 minutes', null, ep - 1);
  perform _po.chk('P1 the retry is a duplicate with the same answer',
    (r->>'duplicate')::boolean and r->>'ignored_reason' = 'stale_epoch', r::text);
  perform _po.chk('P1 the retry adds nothing', _po.sup_count(18) = 1
    and (select count(*) from screening_v2.audit_events where action = 'phone_suppression_added'
           and metadata->>'engagement_id' = e[1]::text) = 1);
  r := screening_v2.admit_phone_attempt(e[1], 'reconnect', 'phone-optout', 180, t0 + interval '4 minutes');
  perform _po.chk('P1 no later dial', r->>'status' = 'suppressed', r::text);

  -- P2: a live slot HR booked BEFORE the answer does not hold the row back.
  perform _po.chk('P2 precondition: the earlier slot is live', exists (select 1 from screening_v2.phone_appointments
    where engagement_id = e[2] and source = 'hr_manual' and status in ('scheduled', 'confirmed')));
  r := _po.post(a[2], 'internal', 'candidate.opt_out', t0 + interval '3 minutes', null, (_po.eng(e[2])).epoch - 1);
  perform _po.chk('P2 stale, the row is written', r->>'ignored_reason' = 'stale_epoch' and _po.sup_count(19) = 1, r::text);

  -- P3: the person booked a call after the leg ended and it is live: they changed their mind, no row.
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
  values (e[3], _po.at(1), _po.at(1) + interval '30 minutes', screening_v2.phone_ist_date(_po.at(1)), 'scheduled',
          'candidate_whatsapp', t0 + interval '150 seconds', t0 + interval '150 seconds');
  r := _po.post(a[3], 'internal', 'candidate.opt_out', t0 + interval '3 minutes', null, (_po.eng(e[3])).epoch - 1);
  perform _po.chk('P3 stale, a later booked call: no row', r->>'ignored_reason' = 'stale_epoch' and _po.sup_count(20) = 0, r::text);

  -- P3b: HR booked after the answer. That is not the person changing their mind: the row is written.
  b := _po.fx(22);
  t := t0 + interval '5 seconds';
  b := _po.dial(b, t);
  perform _po.must('P3b answered', _po.post(b, 'internal', 'call.answered', t + interval '5 seconds'));
  perform _po.must('P3b disclosed', _po.post(b, 'internal', 'disclosure.delivered', t + interval '30 seconds'));
  perform _po.must('P3b drop', _po.post(b, 'livekit_webhook', 'sip.participant_left', t + interval '2 minutes'));
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  select engagement_id, _po.at(1), _po.at(1) + interval '30 minutes', screening_v2.phone_ist_date(_po.at(1)), 'scheduled',
         'hr_manual', md5('phone_optout:owner')::uuid, t0 + interval '150 seconds', t0 + interval '150 seconds'
    from screening_v2.phone_call_attempts where id = b;
  r := _po.post(b, 'internal', 'candidate.opt_out', t0 + interval '3 minutes', null,
                (select g.epoch - 1 from screening_v2.phone_engagements g
                   join screening_v2.phone_call_attempts x on x.engagement_id = g.id where x.id = b));
  perform _po.chk('P3b stale, HR booked later: the row is written',
    r->>'ignored_reason' = 'stale_epoch' and _po.sup_count(22) = 1, r::text);

  -- P4: any other stale event writes nothing, and a stale opt-out on a leg nobody answered neither.
  ep := (_po.eng(e[4])).epoch;
  r := _po.post(a[4], 'internal', 'disclosure.refused', t0 + interval '3 minutes', null, ep - 1);
  perform _po.chk('P4 other stale event: no row', r->>'ignored_reason' = 'stale_epoch' and _po.sup_count(21) = 0, r::text);
  b := _po.admit(e[4], 'reconnect', t0 + interval '4 minutes');
  r := _po.post(b, 'internal', 'candidate.opt_out', t0 + interval '4 minutes 5 seconds', null, ep - 1);
  perform _po.chk('P4 stale opt-out on an unanswered leg: no row',
    r->>'ignored_reason' = 'stale_epoch' and _po.sup_count(21) = 0, r::text);
  -- The same person's answered leg, a non-internal source: no row.
  r := _po.post(a[4], 'livekit_webhook', 'candidate.opt_out', t0 + interval '4 minutes 6 seconds', null, ep - 1);
  perform _po.chk('P4 non-internal stale opt-out: no row',
    r->>'ignored_reason' = 'stale_epoch' and _po.sup_count(21) = 0, r::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- Q. The worker's event id is the same for a re-post. A first delivery recorded as ignored must not
--    swallow the request: the re-post is answered as a duplicate, but the do-not-call row is written.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e   uuid := _po.fx(23);
  f   uuid := _po.fx(24);
  g   uuid := _po.fx(25);
  a   uuid;
  ses uuid;
  t0  timestamptz := _po.at(0, 840);
  r   jsonb;
  v0  jsonb;
begin
  -- Q1: the opt-out lands while the line still rings, then the answer, then the worker's re-posts.
  a := _po.dial(e, t0);
  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '6 seconds');
  perform _po.chk('Q1 ringing: ignored, no row', r->>'ignored_reason' = 'unexpected_event'
    and not (r->>'duplicate')::boolean and _po.sup_count(23) = 0, r::text);
  perform _po.must('Q1 call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '7 seconds'));
  v0 := to_jsonb(_po.eng(e));
  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '8 seconds');
  perform _po.chk('Q1 re-post: duplicate with the first answer', r->>'status' = 'ignored'
    and (r->>'duplicate')::boolean and r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _po.chk('Q1 the do-not-call row', _po.sup_count(23) = 1
    and (_po.sup(23)).reason = 'candidate_opt_out' and (_po.sup(23)).source = 'candidate');
  perform _po.chk('Q1 one audit row, named duplicate_not_applied',
    (select count(*) = 1 and bool_and(metadata->>'ignored_reason' = 'duplicate_not_applied')
       from screening_v2.audit_events where action = 'phone_suppression_added' and target_id = _po.digest(23)));
  perform _po.chk('Q1 the engagement did not move', to_jsonb(_po.eng(e)) = v0, to_jsonb(_po.eng(e))::text);
  perform _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '9 seconds');
  perform _po.chk('Q1 a third post adds nothing', _po.sup_count(23) = 1
    and _po.audits('phone_suppression_added', _po.digest(23)) = 1);
  -- The lease reclaim reopens the engagement; the row alone keeps it from being due or dialled.
  perform screening_v2.reclaim_phone_attempt_leases(200, t0 + interval '2 hours');
  perform _po.chk('Q1 precondition: reclaimed, open again', (_po.eng(e)).terminal_at is null
    and (_po.eng(e)).state <> 'dialing', (_po.eng(e)).state);
  perform _po.chk('Q1 not due', not exists (select 1 from screening_v2.list_phone_due(_po.at(1, 60), 200, 60, e, false)));
  r := screening_v2.admit_phone_attempt(e, 'initial', 'phone-optout', 180, _po.at(1, 60));
  perform _po.chk('Q1 admission suppressed', r->>'status' = 'suppressed', r::text);

  -- Q2: the 0252 body recorded the opt-out as ignored; 0254 is applied; the worker re-posts it.
  a := _po.dial(f, t0 + interval '1 second');
  perform _po.must('Q2 call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '7 seconds'));
  r := _po.ref_apply_phone_event('internal', 'candidate.opt_out', a, null, null, null, null, t0 + interval '8 seconds');
  perform _po.chk('Q2 0252 ledger row: ignored, no row', r->>'ignored_reason' = 'unexpected_event'
    and _po.sup_count(24) = 0, r::text);
  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '10 seconds');
  perform _po.chk('Q2 re-post on 0254: duplicate, the row is written',
    (r->>'duplicate')::boolean and r->>'status' = 'ignored' and _po.sup_count(24) = 1, r::text);
  perform _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '12 seconds');
  perform _po.chk('Q2 a third post adds nothing', _po.sup_count(24) = 1
    and _po.audits('phone_suppression_added', _po.digest(24)) = 1);
  perform screening_v2.reclaim_phone_attempt_leases(200, t0 + interval '2 hours');
  r := screening_v2.admit_phone_attempt(f, 'initial', 'phone-optout', 180, _po.at(1, 60));
  perform _po.chk('Q2 admission suppressed', r->>'status' = 'suppressed', r::text);

  -- Q3: the same with a session in progress. The row is written and the session is never scored:
  -- the finalizer reads the recorded opt-out on the leg, applied or not (0114 C7).
  a := _po.dial(g, t0 + interval '2 seconds');
  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '6 seconds');
  perform _po.chk('Q3 ringing: ignored', r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _po.must('Q3 call.answered', _po.post(a, 'internal', 'call.answered', t0 + interval '7 seconds'));
  perform _po.must('Q3 disclosed', _po.post(a, 'internal', 'disclosure.delivered', t0 + interval '30 seconds'));
  ses := _po.session(25, g, a, true, t0 + interval '30 seconds');
  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '60 seconds');
  perform _po.chk('Q3 in-call re-post: duplicate, the row is written',
    (r->>'duplicate')::boolean and _po.sup_count(25) = 1, r::text);
  perform _po.must('Q3 drop', _po.post(a, 'livekit_webhook', 'sip.participant_left', t0 + interval '70 seconds'));
  r := screening_v2.admit_phone_attempt(g, 'reconnect', 'phone-optout', 180, t0 + interval '3 minutes');
  perform _po.chk('Q3 no reconnect dial', r->>'status' = 'suppressed', r::text);
  r := screening_v2.finalize_phone_partial_sessions(200, 180, t0 + interval '3 hours');
  perform _po.chk('Q3 the session is cancelled as an opt-out and not handed to scoring',
    (select status = 'cancelled' and terminal_reason = 'candidate_opt_out'
       from screening_v2.call_sessions where id = ses)
    and not exists (select 1 from jsonb_array_elements(coalesce(r->'sessions', '[]'::jsonb)) x
                     where x->>'session_id' = ses::text), r::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S. The one booking that holds the row back: a live slot the CANDIDATE booked after the named
--    attempt had ended. When in doubt, do-not-call wins.
-- ═════════════════════════════════════════════════════════════════════
-- S1. Attempt 1 is answered and hung up before consent, attempt 2 rings out, the person books a call,
--     then the late opt-out of attempt 1 arrives (unexpected_event): the booking is the later word.
do $$
declare
  e  uuid := _po.fx(27);
  a1 uuid;
  a2 uuid;
  t0 timestamptz := _po.at(0, 840);
  r  jsonb;
begin
  a1 := _po.dial(e, t0);
  perform _po.must('S1 answered', _po.post(a1, 'internal', 'call.answered', t0 + interval '5 seconds'));
  perform _po.must('S1 hang-up', _po.post(a1, 'internal', 'sip.participant_left', t0 + interval '20 seconds'));
  perform _po.chk('S1 ended_at is the hang-up', (_po.att(a1)).ended_at = t0 + interval '20 seconds');
  a2 := _po.admit(e, 'initial', _po.at(1));
  perform _po.must('S1 second call rings out', _po.post(a2, 'internal', 'call.no_answer', _po.at(1, 40)));
  r := screening_v2.schedule_phone_appointment(e, _po.at(3), _po.at(3) + interval '30 minutes', 'candidate_whatsapp',
                                               null, null, _po.at(1, 300));
  perform _po.chk('S1 the person booked', r->>'status' = 'ok', r::text);
  r := _po.post(a1, 'internal', 'candidate.opt_out', _po.at(1, 360));
  perform _po.chk('S1 not applied', r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _po.chk('S1 the later booking wins: no row, the slot stays', _po.sup_count(27) = 0
    and (_po.eng(e)).state = 'scheduled'
    and exists (select 1 from screening_v2.phone_appointments
                 where engagement_id = e and source = 'candidate_whatsapp' and status = 'scheduled'));
end;
$$;

-- S2. The call the person had booked is dialled and drops at window close; the opt-out arrives a
--     minute later. That booking is older than the call, so the row is written.
do $$
declare
  e     uuid := _po.fx(28, 'pending_prereqs');
  a     uuid;
  t0    timestamptz := _po.at(0, 900);
  night timestamptz := '2026-12-07T16:00:00Z';
  r     jsonb;
begin
  r := screening_v2.schedule_phone_appointment(e, _po.at(2), _po.at(2) + interval '30 minutes', 'candidate_whatsapp',
                                               null, null, t0);
  perform _po.chk('S2 booked', r->>'status' = 'ok_prereqs_pending', r::text);
  perform _po.must('S2 prereq', _po.post(null, 'internal', 'prereq.satisfied', t0 + interval '1 second', e));
  a := _po.dial(e, t0 + interval '2 seconds');
  perform _po.must('S2 answered', _po.post(a, 'internal', 'call.answered', t0 + interval '8 seconds'));
  perform _po.must('S2 disclosed', _po.post(a, 'internal', 'disclosure.delivered', t0 + interval '30 seconds'));
  perform _po.session(28, e, a, true, t0 + interval '30 seconds');
  perform _po.must('S2 night drop', _po.post(a, 'livekit_webhook', 'sip.participant_left', night));
  perform _po.chk('S2 precondition: window_closed, ended at the drop, the old booking live',
    (_po.eng(e)).state = 'scheduled' and (_po.eng(e)).state_reason = 'window_closed'
    and (_po.att(a)).ended_at = night
    and exists (select 1 from screening_v2.phone_appointments
                 where engagement_id = e and source = 'candidate_whatsapp' and status in ('scheduled', 'confirmed')));
  r := _po.post(a, 'internal', 'candidate.opt_out', night + interval '1 minute');
  perform _po.chk('S2 not applied', r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _po.chk('S2 the row is written', _po.sup_count(28) = 1);
end;
$$;

-- S3. A slot the person booked during the call, before it ended: the opt-out is the later word.
do $$
declare
  e  uuid := _po.fx(29);
  a  uuid;
  t0 timestamptz := _po.at(0, 960);
  r  jsonb;
begin
  a := _po.dial(e, t0);
  perform _po.must('S3 answered', _po.post(a, 'internal', 'call.answered', t0 + interval '5 seconds'));
  perform _po.must('S3 disclosed', _po.post(a, 'internal', 'disclosure.delivered', t0 + interval '30 seconds'));
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
  values (e, _po.at(1), _po.at(1) + interval '30 minutes', screening_v2.phone_ist_date(_po.at(1)), 'scheduled',
          'candidate_voice', t0 + interval '1 minute', t0 + interval '1 minute');
  perform _po.must('S3 drop', _po.post(a, 'livekit_webhook', 'sip.participant_left', t0 + interval '2 minutes'));
  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '3 minutes', null, (_po.eng(e)).epoch - 1);
  perform _po.chk('S3 stale, booked in the same call: the row is written',
    r->>'ignored_reason' = 'stale_epoch' and _po.sup_count(29) = 1, r::text);
end;
$$;

-- S4. The worker died: the lease reclaim ends the attempt, and a booking after that is the later word.
do $$
declare
  e  uuid := _po.fx(30);
  a  uuid;
  t0 timestamptz := _po.at(0, 1020);
  r  jsonb;
begin
  a := _po.dial(e, t0);
  perform _po.must('S4 answered', _po.post(a, 'internal', 'call.answered', t0 + interval '5 seconds'));
  perform screening_v2.reclaim_phone_attempt_leases(200, t0 + interval '2 hours');
  perform _po.chk('S4 the reclaim sets ended_at', (_po.att(a)).state = 'abandoned'
    and (_po.att(a)).ended_at = t0 + interval '2 hours', (_po.att(a)).ended_at::text);
  r := screening_v2.schedule_phone_appointment(e, _po.at(2), _po.at(2) + interval '30 minutes', 'candidate_whatsapp',
                                               null, null, t0 + interval '3 hours');
  perform _po.chk('S4 the person booked', r->>'status' = 'ok', r::text);
  r := _po.post(a, 'internal', 'candidate.opt_out', t0 + interval '3 hours 1 minute');
  perform _po.chk('S4 the later booking wins: no row',
    r->>'ignored_reason' = 'unexpected_event' and _po.sup_count(30) = 0, r::text);
end;
$$;

rollback;
