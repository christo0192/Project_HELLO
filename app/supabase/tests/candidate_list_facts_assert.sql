-- 0188 and 0189 (M045 S9): the Candidates list read model, run for real.
--
-- Executed by scripts/test-candidate-list-facts.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete schema (every migration applied; never stubs). Everything runs in ONE
-- transaction that is rolled back at the end. Any failed assertion raises and stops psql
-- (ON_ERROR_STOP=1).
--
-- Sections:
--   F1 catalog posture: RLS on with no policy on the three tables; anon / authenticated / PUBLIC
--      have nothing; service_role has SELECT only; the trigger functions run as their owner with a
--      pinned search_path and no EXECUTE for anyone; the RPCs are service_role only.
--   F2 the backfill marks every existing candidate, once.
--   F3 each source table marks the right candidate on insert, on a change to a column the list
--      reads and on delete; a change to any other column (and an attempt's call-state step) marks
--      nothing; a candidate that already holds an unclaimed mark gets no second one; the review marks
--      carry no trigger at all (0171), their writer marks in the API.
--   F4 a failing mark cannot fail the source write (it warns instead).
--   F5 claim, apply, release: stamps at claim time and the stored stamp, the lease, one live claim
--      per candidate, a mark added during a refresh survives it, an older claim never overwrites a
--      newer one, an apply writes only what changed, a release backs off (newer marks go first), a
--      missing candidate is dropped.
--   F6 a burst of 1,000 marks drains in bounded batches.
--   F7 the cube deltas sum to a GROUP BY over the facts after inserts, updates and a cascade
--      delete; the rebuild answers 0 on a consistent cube, repairs a corrupted one and compacts.
--   F8 the drift check: zero on a consistent fixture; it finds a change made with the trigger off, a
--      missing facts row and an old facts_version, and continues by cursor.
--   F9 health counts; the search fold function and indexes exist.
--   F10 behavioural privilege proof as anon, authenticated and service_role.
--
-- Fixture ids live in 7e000000-0000-4000-8000-<n:12>; no real data.

begin;

create schema _clf_tests;
create table _clf_tests.passed (label text primary key);

create function _clf_tests.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  -- `is not true`, not `not`: a NULL condition must fail, never pass silently.
  if p_ok is not true then
    raise exception 'CANDIDATE FACTS FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _clf_tests.passed (label) values (p_label) on conflict do nothing;
  raise notice 'CANDIDATE FACTS PASS: %', p_label;
end;
$$;

-- A statement run AS p_role that MUST raise p_sqlstate (the role switch and any write are undone).
create function _clf_tests.raises_as(p_role text, p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute format('set local role %I', p_role);
    execute p_sql;
    execute 'reset role';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    execute 'reset role';
    perform _clf_tests.assert(p_label, v_state = p_sqlstate, 'got ' || coalesce(v_state, 'null'));
    return;
  end;
  raise exception 'CANDIDATE FACTS FAIL: % (statement was accepted as %)', p_label, p_role;
end;
$$;

create function _clf_tests.id(n integer) returns uuid language sql immutable as $$
  select ('7e000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

-- Unclaimed marks of one candidate.
create function _clf_tests.marks(p_id uuid) returns integer language sql as $$
  select count(*)::integer from screening_v2.candidate_list_dirty where candidate_id = p_id
$$;

-- A facts row for the apply RPC, with a stamp and plain values (the API computes the real ones).
create function _clf_tests.fact(p_id uuid, p_stamp text, p_status_key text default 'queued',
  p_score numeric default null, p_owner uuid default null)
returns jsonb language sql as $$
  select jsonb_build_object(
    'candidate_id', p_id, 'role_id', null, 'owner_id', p_owner, 'created_at', '2026-11-20T00:00:00Z',
    'status', 'queued', 'status_key', p_status_key, 'status_key_viewer', p_status_key,
    'decision_blocked', false, 'latest_session_id', null,
    'latest_recommendation', case when p_score is null then null else 'hold' end, 'latest_score', p_score,
    'resume_review', null, 'intake_type', null, 'ashby_job_mapping_id', null, 'dial_count', 0,
    'phone_state', null, 'phone_state_reason', null, 'last_dialed_at', null, 'review_state', null,
    'reviewed_at', null, 'reviewed_by', null, 'in_flight_shell', false, 'waiting_since', null,
    'source_stamp', coalesce(p_stamp, md5('none')))
$$;

-- Claims everything dirty and applies a plain facts row (with the claim's stamp) for each.
create function _clf_tests.drain(p_version smallint default 1) returns integer language plpgsql as $$
declare
  v jsonb;
  v_total integer := 0;
begin
  loop
    v := screening_v2.candidate_list_claim_dirty(200, 60, null);
    exit when v->>'token' is null;
    perform screening_v2.candidate_list_apply(
      (v->>'token')::uuid, (v->>'claimed_at')::timestamptz, p_version,
      coalesce((select jsonb_agg(_clf_tests.fact((c->>'candidate_id')::uuid, c->>'source_stamp'))
                  from jsonb_array_elements(v->'candidates') c where c->>'source_stamp' is not null), '[]'::jsonb),
      array(select (c->>'candidate_id')::uuid from jsonb_array_elements(v->'candidates') c where c->>'source_stamp' is null));
    v_total := v_total + jsonb_array_length(v->'candidates');
  end loop;
  return v_total;
end;
$$;

-- The cube as a GROUP BY over the facts, and the difference between the two (0 = equal).
create function _clf_tests.cube_diff() returns integer language sql as $$
  with want as (
    select owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
           resume_review, intake_type, review_state, latest_score is not null as assessed, in_flight_shell,
           decision_blocked, count(*)::bigint as n, coalesce(sum(latest_score), 0) as score_sum
      from screening_v2.candidate_list_facts group by 1,2,3,4,5,6,7,8,9,10,11,12),
  have as (
    select owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
           resume_review, intake_type, review_state, assessed, in_flight_shell, decision_blocked, n, score_sum
      from screening_v2.candidate_list_cube_totals)
  select (select count(*) from (select * from want except select * from have) a)::integer
       + (select count(*) from (select * from have except select * from want) b)::integer
$$;

-- ═══ F1 catalog posture ═══════════════════════════════════════════════
do $$
declare
  t text;
  r text;
  f text;
begin
  foreach t in array array['candidate_list_facts', 'candidate_list_dirty', 'candidate_list_cube'] loop
    perform _clf_tests.assert('F1 ' || t || ' has row level security',
      (select relrowsecurity from pg_class where oid = ('screening_v2.' || t)::regclass));
    perform _clf_tests.assert('F1 ' || t || ' has no policy',
      not exists (select 1 from pg_policies where schemaname = 'screening_v2' and tablename = t));
    foreach r in array array['anon', 'authenticated'] loop
      perform _clf_tests.assert('F1 ' || r || ' has nothing on ' || t,
        not has_table_privilege(r, 'screening_v2.' || t, 'select, insert, update, delete, truncate, references, trigger'));
    end loop;
    perform _clf_tests.assert('F1 service_role may read ' || t,
      has_table_privilege('service_role', 'screening_v2.' || t, 'select'));
    perform _clf_tests.assert('F1 service_role may not write ' || t,
      not has_table_privilege('service_role', 'screening_v2.' || t, 'insert, update, delete, truncate'));
    perform _clf_tests.assert('F1 PUBLIC has nothing on ' || t,
      not exists (select 1 from information_schema.role_table_grants
                   where table_schema = 'screening_v2' and table_name = t and grantee = 'PUBLIC'));
  end loop;

  foreach f in array array['candidate_list_dirty_trigger()', 'candidate_list_cube_apply()'] loop
    perform _clf_tests.assert('F1 ' || f || ' runs as its owner with a pinned search_path',
      (select prosecdef and proconfig @> array['search_path=pg_catalog, screening_v2']
         from pg_proc where oid = ('screening_v2.' || f)::regprocedure));
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      perform _clf_tests.assert('F1 ' || r || ' may not execute ' || f,
        not has_function_privilege(r, 'screening_v2.' || f, 'execute'));
    end loop;
  end loop;

  foreach f in array array[
    'candidate_list_mark_dirty(uuid[])', 'candidate_list_mark_all_dirty()', 'candidate_list_source_stamps(uuid[])',
    'candidate_list_claim_dirty(integer, integer, uuid)',
    'candidate_list_apply(uuid, timestamptz, smallint, jsonb, uuid[], uuid[])', 'candidate_list_release(uuid, uuid[])',
    'candidate_list_dirty_count(uuid)', 'candidate_list_drift(uuid, integer, smallint)',
    'candidate_list_cube_rebuild()', 'candidate_list_facts_health(smallint)', 'fold_search_text(text)'] loop
    perform _clf_tests.assert('F1 service_role may execute ' || f,
      has_function_privilege('service_role', 'screening_v2.' || f, 'execute'));
    foreach r in array array['anon', 'authenticated'] loop
      perform _clf_tests.assert('F1 ' || r || ' may not execute ' || f,
        not has_function_privilege(r, 'screening_v2.' || f, 'execute'));
    end loop;
    perform _clf_tests.assert('F1 ' || f || ' has a pinned search_path',
      (select proconfig is not null and exists (select 1 from unnest(proconfig) c where c like 'search_path=%')
         from pg_proc where oid = ('screening_v2.' || f)::regprocedure));
  end loop;

  -- The totals view: invoker's rights, readable by the service role only.
  perform _clf_tests.assert('F1 the cube totals view runs with the reader''s rights',
    (select coalesce(reloptions, '{}') @> array['security_invoker=true'] from pg_class
      where oid = 'screening_v2.candidate_list_cube_totals'::regclass));
  perform _clf_tests.assert('F1 service_role may read the cube totals',
    has_table_privilege('service_role', 'screening_v2.candidate_list_cube_totals', 'select'));
  foreach r in array array['anon', 'authenticated'] loop
    perform _clf_tests.assert('F1 ' || r || ' has nothing on the cube totals',
      not has_table_privilege(r, 'screening_v2.candidate_list_cube_totals', 'select, insert, update, delete'));
  end loop;
  -- A timestamp prints the same in every session, so a stamp does not depend on who asks.
  perform _clf_tests.assert('F1 the stamp function pins timezone and datestyle',
    (select proconfig @> array['TimeZone=UTC', 'DateStyle=ISO, YMD'] or proconfig @> array['timezone=UTC', 'datestyle=ISO, YMD']
       from pg_proc where oid = 'screening_v2.candidate_list_source_stamps(uuid[])'::regprocedure),
    (select proconfig::text from pg_proc where oid = 'screening_v2.candidate_list_source_stamps(uuid[])'::regprocedure));
  -- 0171: nothing stands in the way of writing or erasing a review mark; 0188 adds no trigger there.
  perform _clf_tests.assert('F1 the review marks carry no trigger',
    not exists (select 1 from pg_trigger where tgrelid = 'screening_v2.phone_review_marks'::regclass and not tgisinternal));
  perform _clf_tests.assert('F1 the facts key cascades from candidates',
    exists (select 1 from pg_constraint where conname = 'fk_candidate_list_facts_candidate'
             and conrelid = 'screening_v2.candidate_list_facts'::regclass and confdeltype = 'c'));
end;
$$;

-- ═══ F2 the backfill ══════════════════════════════════════════════════
-- Candidates written with every list trigger off stand for the rows that existed before 0188.
alter table screening_v2.candidates disable trigger trg_candidate_list_dirty_ins;
insert into screening_v2.candidates (id, name, status, created_at)
select _clf_tests.id(n), 'facts assert ' || n, 'queued', timestamptz '2026-11-20' + make_interval(mins => n)
  from generate_series(1, 40) n;
alter table screening_v2.candidates enable trigger trg_candidate_list_dirty_ins;
delete from screening_v2.candidate_list_dirty;

do $$
declare
  v integer;
begin
  v := screening_v2.candidate_list_mark_all_dirty();
  perform _clf_tests.assert('F2 the backfill marks every candidate', v = (select count(*) from screening_v2.candidates),
    v::text);
  perform _clf_tests.assert('F2 every candidate holds exactly one mark',
    not exists (select 1 from screening_v2.candidates c where _clf_tests.marks(c.id) <> 1));
  v := screening_v2.candidate_list_mark_all_dirty();
  perform _clf_tests.assert('F2 a second backfill adds nothing', v = 0, v::text);
  perform _clf_tests.assert('F2 the drain claims every candidate once',
    _clf_tests.drain() = (select count(*) from screening_v2.candidates));
  perform _clf_tests.assert('F2 nothing is left dirty', not exists (select 1 from screening_v2.candidate_list_dirty));
  perform _clf_tests.assert('F2 every candidate has a facts row',
    (select count(*) from screening_v2.candidate_list_facts) = (select count(*) from screening_v2.candidates));
end;
$$;

-- ═══ F3 the dirty triggers ═══════════════════════════════════════════
-- The fixture's own writes go around the source tables' transition guards (they are not under test).
alter table screening_v2.phone_engagements disable trigger trg_phone_engagement_transition;
alter table screening_v2.ashby_resume_ingestions disable trigger trg_ashby_ingestion_transition;
-- An R1 session needs a round; the round's own shape is not under test (rolled back with the rest).
alter table screening_v2.call_sessions drop constraint if exists fk_call_sessions_interview_round;

do $$
declare
  c1 uuid := _clf_tests.id(1);
  c2 uuid := _clf_tests.id(2);
  c3 uuid := _clf_tests.id(3);
  s1 uuid := _clf_tests.id(101);
  s2 uuid := _clf_tests.id(102);
  a1 uuid := _clf_tests.id(201);
  l1 uuid := _clf_tests.id(301);
  i1 uuid := _clf_tests.id(401);
  e1 uuid := _clf_tests.id(501);
  t1 uuid := _clf_tests.id(601);
  m1 uuid := _clf_tests.id(701);
begin
  -- candidates: a listed column marks; an unlisted one does not; insert marks.
  update screening_v2.candidates set consent_source = 'other' where id = c1;
  perform _clf_tests.assert('F3 candidates: an unlisted column marks nothing', _clf_tests.marks(c1) = 0);
  update screening_v2.candidates set status = 'screening' where id = c1;
  perform _clf_tests.assert('F3 candidates: status marks', _clf_tests.marks(c1) = 1);
  update screening_v2.candidates set decision_use_blocked_at = now() where id = c1;
  perform _clf_tests.assert('F3 candidates: an already dirty candidate gets no second mark', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  update screening_v2.candidates set name = null where id = c1;
  perform _clf_tests.assert('F3 candidates: the name marks (arriving shells)', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  update screening_v2.candidates set owner_id = null, role_id = null, resume_id = null where id = c2;
  perform _clf_tests.assert('F3 candidates: setting listed columns to their own value marks nothing', _clf_tests.marks(c2) = 0);
  insert into screening_v2.candidates (id, name) values (_clf_tests.id(41), 'facts assert 41');
  perform _clf_tests.assert('F3 candidates: an insert marks', _clf_tests.marks(_clf_tests.id(41)) = 1);
  perform _clf_tests.drain();

  -- call_sessions: only the R1 exclusion; a plain session write marks nothing.
  insert into screening_v2.call_sessions (id, candidate_id, mode, status) values (s1, c1, 'live', 'created');
  insert into screening_v2.call_sessions (id, candidate_id, mode, status) values (s2, c2, 'live', 'created');
  perform _clf_tests.assert('F3 call_sessions: a new session marks nothing', _clf_tests.marks(c1) + _clf_tests.marks(c2) = 0);
  update screening_v2.call_sessions set current_question_index = 2 where id = s1;
  perform _clf_tests.assert('F3 call_sessions: an unlisted column marks nothing', _clf_tests.marks(c1) = 0);
  update screening_v2.call_sessions set interview_round_id = gen_random_uuid() where id = s2;
  perform _clf_tests.assert('F3 call_sessions: the interview round marks', _clf_tests.marks(c2) = 1);
  perform _clf_tests.drain();

  -- assessments.
  insert into screening_v2.assessments (id, session_id, candidate_id, source, overall_score, recommendation, provenance)
  values (a1, s1, c1, 'phone', 50, 'hold',
    '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"facts-assert","timestamp":"2026-11-20T00:00:00Z"}'::jsonb);
  perform _clf_tests.assert('F3 assessments: an insert marks', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  update screening_v2.assessments set summary = 'unlisted' where id = a1;
  perform _clf_tests.assert('F3 assessments: an unlisted column marks nothing', _clf_tests.marks(c1) = 0);
  update screening_v2.assessments set overall_score = 60 where id = a1;
  perform _clf_tests.assert('F3 assessments: the score marks', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  update screening_v2.assessments set candidate_id = c3 where id = a1;
  perform _clf_tests.assert('F3 assessments: a move marks both candidates', _clf_tests.marks(c1) = 1 and _clf_tests.marks(c3) = 1);
  perform _clf_tests.drain();
  update screening_v2.assessments set candidate_id = c1 where id = a1;
  perform _clf_tests.drain();

  -- ashby_application_links and ashby_resume_ingestions.
  insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id)
  values (l1, 'facts-assert-app-1', c1);
  perform _clf_tests.assert('F3 links: an insert marks', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  update screening_v2.ashby_application_links set external_stage_id = 'stage-x' where id = l1;
  perform _clf_tests.assert('F3 links: an unlisted column marks nothing', _clf_tests.marks(c1) = 0);
  update screening_v2.ashby_application_links set updated_at = now() + interval '1 minute' where id = l1;
  perform _clf_tests.assert('F3 links: updated_at marks (the newest link decides)', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  insert into screening_v2.ashby_resume_ingestions (id, application_link_id, state) values (i1, l1, 'queued');
  perform _clf_tests.assert('F3 ingestions: an insert marks the link''s candidate', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  update screening_v2.ashby_resume_ingestions set attempts = attempts + 1 where id = i1;
  perform _clf_tests.assert('F3 ingestions: an unlisted column marks nothing', _clf_tests.marks(c1) = 0);
  update screening_v2.ashby_resume_ingestions set state = 'fetching' where id = i1;
  perform _clf_tests.assert('F3 ingestions: the state marks', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();

  -- phone_engagements and phone_call_attempts.
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, state)
  values (e1, l1, c1, 'eligible');
  perform _clf_tests.assert('F3 engagements: an insert marks', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  update screening_v2.phone_engagements set version = version + 1 where id = e1;
  perform _clf_tests.assert('F3 engagements: an unlisted column marks nothing', _clf_tests.marks(c1) = 0);
  update screening_v2.phone_engagements set state_reason = 'window_closed' where id = e1;
  perform _clf_tests.assert('F3 engagements: the reason marks', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  insert into screening_v2.phone_call_attempts (id, engagement_id, attempt_seq, epoch, kind, ist_date, prior_engagement_state)
  values (t1, e1, 1, 0, 'initial', current_date, 'eligible');
  perform _clf_tests.assert('F3 attempts: an insert marks the engagement''s candidate', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  update screening_v2.phone_call_attempts set lease_expires_at = now() + interval '1 minute' where id = t1;
  perform _clf_tests.assert('F3 attempts: a lease renewal marks nothing', _clf_tests.marks(c1) = 0);
  update screening_v2.phone_call_attempts set state = 'ringing' where id = t1;
  perform _clf_tests.assert('F3 attempts: a call-state step that cannot change a dial fact marks nothing', _clf_tests.marks(c1) = 0);
  -- 0055 stamps answered_at when the call is answered: that can change a dial fact, so it marks.
  update screening_v2.phone_call_attempts set state = 'human' where id = t1;
  perform _clf_tests.assert('F3 attempts: answered marks', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  update screening_v2.phone_call_attempts set state = 'ended' where id = t1;
  update screening_v2.phone_call_attempts set answered_at = answered_at + interval '1 second' where id = t1;
  perform _clf_tests.assert('F3 attempts: ending an answered call, or moving answered_at, marks nothing', _clf_tests.marks(c1) = 0);
  update screening_v2.phone_call_attempts set state = 'abandoned' where id = t1;
  perform _clf_tests.assert('F3 attempts: becoming abandoned marks', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  update screening_v2.phone_call_attempts set outcome_class = 'no_answer' where id = t1;
  perform _clf_tests.assert('F3 attempts: the outcome marks', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
  delete from screening_v2.phone_call_attempts where id = t1;
  perform _clf_tests.assert('F3 attempts: a delete marks', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();

  -- phone_review_marks: NO trigger (0171); the API marks the candidate at the write site.
  insert into screening_v2.phone_review_marks (session_id, candidate_id, reviewed_by) values (s1, c1, m1);
  perform _clf_tests.assert('F3 review marks: an insert marks nothing in the database', _clf_tests.marks(c1) = 0);
  delete from screening_v2.phone_review_marks where session_id = s1;
  perform _clf_tests.assert('F3 review marks: a delete marks nothing in the database', _clf_tests.marks(c1) = 0);

  -- assessments delete; a session delete cascades to its assessments, which mark.
  delete from screening_v2.assessments where id = a1;
  perform _clf_tests.assert('F3 assessments: a delete marks', _clf_tests.marks(c1) = 1);
  perform _clf_tests.drain();
end;
$$;

-- ═══ F4 a failing mark never fails the source write ═══════════════════
alter table screening_v2.candidate_list_dirty rename to candidate_list_dirty_away;
do $$
begin
  update screening_v2.candidates set status = 'screened' where id = _clf_tests.id(5);
  perform _clf_tests.assert('F4 the source write went through while the mark failed',
    (select status from screening_v2.candidates where id = _clf_tests.id(5)) = 'screened');
end;
$$;
alter table screening_v2.candidate_list_dirty_away rename to candidate_list_dirty;
do $$
declare
  r jsonb;
begin
  perform _clf_tests.assert('F4 the failed mark left nothing behind', _clf_tests.marks(_clf_tests.id(5)) = 0);
  -- The guarantee does not rest on the warning: the drift check finds the change and marks it.
  r := screening_v2.candidate_list_drift(null, 10000, 1::smallint);
  perform _clf_tests.assert('F4 the drift check finds the change the failed mark missed',
    (r->>'drifted_unmarked')::int = 1 and _clf_tests.marks(_clf_tests.id(5)) = 1, r::text);
  perform _clf_tests.drain();
end;
$$;

-- ═══ F5 claim, apply, release ═════════════════════════════════════════
do $$
declare
  c uuid := _clf_tests.id(6);
  v1 jsonb;
  v2 jsonb;
  v3 jsonb;
  r jsonb;
  stamp_before text;
  stored_at timestamptz;
begin
  perform screening_v2.candidate_list_mark_dirty(array[c]);
  v1 := screening_v2.candidate_list_claim_dirty(10, 60, null);
  perform _clf_tests.assert('F5 a claim answers a token, a time and the candidate with its stamp',
    v1->>'token' is not null and v1->>'claimed_at' is not null
    and v1->'candidates' @> jsonb_build_array(jsonb_build_object('candidate_id', c)));
  stamp_before := (select s.source_stamp from screening_v2.candidate_list_source_stamps(array[c]) s);
  perform _clf_tests.assert('F5 the stamp is the source stamp at claim time',
    (select x->>'source_stamp' from jsonb_array_elements(v1->'candidates') x where x->>'candidate_id' = c::text) = stamp_before);
  perform _clf_tests.assert('F5 the claim answers the stored stamp and version too',
    (select x->>'stored_stamp' = f.source_stamp and (x->>'stored_version')::int = f.facts_version
       from jsonb_array_elements(v1->'candidates') x, screening_v2.candidate_list_facts f
      where x->>'candidate_id' = c::text and f.candidate_id = c));
  perform _clf_tests.assert('F5 a claimed mark is not claimed twice while its lease runs',
    screening_v2.candidate_list_claim_dirty(10, 60, null)->>'token' is null);

  -- A change while the batch runs: a new mark, which the apply must leave, and which no other claim
  -- may take while this claim's lease runs (one live claim per candidate).
  update screening_v2.candidates set status = 'advanced' where id = c;
  perform _clf_tests.assert('F5 a change during a refresh adds a mark beside the claimed one', _clf_tests.marks(c) = 2);
  perform _clf_tests.assert('F5 a candidate under a live claim is not claimed again',
    screening_v2.candidate_list_claim_dirty(10, 60, null)->>'token' is null);
  r := screening_v2.candidate_list_apply((v1->>'token')::uuid, (v1->>'claimed_at')::timestamptz, 1::smallint,
         jsonb_build_array(_clf_tests.fact(c, stamp_before, 'phone_failed')), '{}', '{}');
  perform _clf_tests.assert('F5 the apply writes the row and clears only its own mark',
    (r->>'written')::int = 1 and (r->>'marks_cleared')::int = 1 and _clf_tests.marks(c) = 1, r::text);

  -- The newer claim applies; then a late apply of an OLDER claim must not overwrite it.
  v2 := screening_v2.candidate_list_claim_dirty(10, 60, null);
  r := screening_v2.candidate_list_apply((v2->>'token')::uuid, (v2->>'claimed_at')::timestamptz, 1::smallint,
         jsonb_build_array(_clf_tests.fact(c, md5('newer'), 'advanced')), '{}', '{}');
  r := screening_v2.candidate_list_apply((v1->>'token')::uuid, (v1->>'claimed_at')::timestamptz, 1::smallint,
         jsonb_build_array(_clf_tests.fact(c, md5('older'), 'queued')), '{}', '{}');
  perform _clf_tests.assert('F5 an older claim never overwrites a newer one',
    (r->>'written')::int = 0
    and (select status_key from screening_v2.candidate_list_facts where candidate_id = c) = 'advanced');

  -- Writes only on change: the same facts, stamp and version again write nothing.
  stored_at := (select refreshed_at from screening_v2.candidate_list_facts where candidate_id = c);
  perform screening_v2.candidate_list_mark_dirty(array[c]);
  v3 := screening_v2.candidate_list_claim_dirty(10, 60, null);
  r := screening_v2.candidate_list_apply((v3->>'token')::uuid, (v3->>'claimed_at')::timestamptz, 1::smallint,
         jsonb_build_array(_clf_tests.fact(c, md5('newer'), 'advanced')), '{}', '{}');
  perform _clf_tests.assert('F5 an unchanged row is not written, and its mark is cleared',
    (r->>'written')::int = 0 and (r->>'marks_cleared')::int = 1 and _clf_tests.marks(c) = 0
    and (select refreshed_at from screening_v2.candidate_list_facts where candidate_id = c) = stored_at, r::text);
  -- An unchanged candidate (stamp not moved) is cleared without a row.
  perform screening_v2.candidate_list_mark_dirty(array[c]);
  v3 := screening_v2.candidate_list_claim_dirty(10, 60, null);
  r := screening_v2.candidate_list_apply((v3->>'token')::uuid, (v3->>'claimed_at')::timestamptz, 1::smallint,
         '[]'::jsonb, '{}', array[c]);
  perform _clf_tests.assert('F5 p_unchanged clears the marks and writes nothing',
    (r->>'written')::int = 0 and (r->>'marks_cleared')::int = 1 and _clf_tests.marks(c) = 0, r::text);

  -- Release backs off: not claimable at once, newer marks go first, the delay doubles.
  perform screening_v2.candidate_list_mark_dirty(array[c]);
  v1 := screening_v2.candidate_list_claim_dirty(10, 60, null);
  perform _clf_tests.assert('F5 a release frees the claim', screening_v2.candidate_list_release((v1->>'token')::uuid) = 1);
  perform _clf_tests.assert('F5 a released mark backs off about 5 s',
    (select failures = 1 and retry_at between clock_timestamp() + interval '3 seconds' and clock_timestamp() + interval '6 seconds'
       from screening_v2.candidate_list_dirty where candidate_id = c));
  perform _clf_tests.assert('F5 a backed-off mark is not claimed',
    screening_v2.candidate_list_claim_dirty(10, 60, null)->>'token' is null);
  perform screening_v2.candidate_list_mark_dirty(array[_clf_tests.id(12)]);
  v2 := screening_v2.candidate_list_claim_dirty(10, 60, null);
  perform _clf_tests.assert('F5 a newer mark goes first while the failed one waits',
    jsonb_array_length(v2->'candidates') = 1 and v2->'candidates'->0->>'candidate_id' = _clf_tests.id(12)::text);
  perform screening_v2.candidate_list_apply((v2->>'token')::uuid, (v2->>'claimed_at')::timestamptz, 1::smallint,
    '[]'::jsonb, '{}', array[_clf_tests.id(12)]);
  update screening_v2.candidate_list_dirty set retry_at = clock_timestamp() - interval '1 second' where candidate_id = c;
  v1 := screening_v2.candidate_list_claim_dirty(10, 60, null);
  perform _clf_tests.assert('F5 after the back-off the mark is claimed again', v1->>'token' is not null);
  perform screening_v2.candidate_list_release((v1->>'token')::uuid, array[c]);
  perform _clf_tests.assert('F5 a second failure doubles the back-off',
    (select failures = 2 and retry_at between clock_timestamp() + interval '8 seconds' and clock_timestamp() + interval '11 seconds'
       from screening_v2.candidate_list_dirty where candidate_id = c));
  update screening_v2.candidate_list_dirty set retry_at = null where candidate_id = c;

  -- A lease that ran out is claimable again (crash recovery).
  v2 := screening_v2.candidate_list_claim_dirty(10, 60, null);
  update screening_v2.candidate_list_dirty set claimed_until = clock_timestamp() - interval '1 second' where claim_token = (v2->>'token')::uuid;
  v1 := screening_v2.candidate_list_claim_dirty(10, 60, null);
  perform _clf_tests.assert('F5 an expired lease is claimed again', v1->>'token' is not null);
  perform screening_v2.candidate_list_apply((v1->>'token')::uuid, (v1->>'claimed_at')::timestamptz, 1::smallint,
    jsonb_build_array(_clf_tests.fact(c, (select s.source_stamp from screening_v2.candidate_list_source_stamps(array[c]) s))), '{}', '{}');
  perform _clf_tests.assert('F5 the stale claim''s marks went with the new claim', _clf_tests.marks(c) = 0);
  r := screening_v2.candidate_list_apply((v2->>'token')::uuid, (v2->>'claimed_at')::timestamptz, 1::smallint,
         jsonb_build_array(_clf_tests.fact(c, md5('stale'), 'rejected')), '{}', '{}');
  perform _clf_tests.assert('F5 the expired claim, applying late, writes nothing (it no longer holds a mark)',
    (r->>'written')::int = 0
    and (select status_key from screening_v2.candidate_list_facts where candidate_id = c) = 'queued');

  -- A candidate that is gone: its mark is claimed with a null stamp, and the apply drops it.
  perform screening_v2.candidate_list_mark_dirty(array[_clf_tests.id(999)]);
  v1 := screening_v2.candidate_list_claim_dirty(10, 60, null);
  perform _clf_tests.assert('F5 a gone candidate is claimed with a null stamp',
    (select x->>'source_stamp' is null from jsonb_array_elements(v1->'candidates') x
      where x->>'candidate_id' = _clf_tests.id(999)::text));
  r := screening_v2.candidate_list_apply((v1->>'token')::uuid, (v1->>'claimed_at')::timestamptz, 1::smallint,
         jsonb_build_array(_clf_tests.fact(_clf_tests.id(999), md5('x'))), array[_clf_tests.id(999)], '{}');
  perform _clf_tests.assert('F5 no facts row is written for a gone candidate, and its mark is cleared',
    (r->>'written')::int = 0 and _clf_tests.marks(_clf_tests.id(999)) = 0
    and not exists (select 1 from screening_v2.candidate_list_facts where candidate_id = _clf_tests.id(999)));

  -- Scoped claim for an interviewer's read repair.
  insert into auth.users (id, email) values (_clf_tests.id(800), 'facts-owner@example.test') on conflict do nothing;
  update screening_v2.candidates set owner_id = _clf_tests.id(800) where id = _clf_tests.id(7);
  perform screening_v2.candidate_list_mark_dirty(array[_clf_tests.id(8)]);
  perform _clf_tests.assert('F5 the dirty count is per owner when asked',
    screening_v2.candidate_list_dirty_count(_clf_tests.id(800)) = 1 and screening_v2.candidate_list_dirty_count(null) = 2);
  v1 := screening_v2.candidate_list_claim_dirty(10, 60, _clf_tests.id(800));
  perform _clf_tests.assert('F5 a scoped claim takes only that owner''s candidates',
    jsonb_array_length(v1->'candidates') = 1 and v1->'candidates'->0->>'candidate_id' = _clf_tests.id(7)::text);
  perform screening_v2.candidate_list_release((v1->>'token')::uuid);
  update screening_v2.candidate_list_dirty set retry_at = null;
  perform _clf_tests.drain();

  -- Argument guards.
  begin
    perform screening_v2.candidate_list_claim_dirty(0, 60, null);
    raise exception 'CANDIDATE FACTS FAIL: F5 a zero limit was accepted';
  exception when sqlstate '22023' then
    perform _clf_tests.assert('F5 a claim limit outside 1..1000 is refused', true);
  end;
end;
$$;

-- ═══ F6 a burst of 1,000 marks ════════════════════════════════════════
do $$
declare
  v jsonb;
  batches integer := 0;
  biggest integer := 0;
begin
  insert into screening_v2.candidates (id, name)
  select _clf_tests.id(10000 + n), 'burst ' || n from generate_series(1, 1000) n;
  perform _clf_tests.assert('F6 1,000 new candidates hold 1,000 marks',
    (select count(*) from screening_v2.candidate_list_dirty) = 1000);
  loop
    v := screening_v2.candidate_list_claim_dirty(200, 60, null);
    exit when v->>'token' is null;
    batches := batches + 1;
    biggest := greatest(biggest, jsonb_array_length(v->'candidates'));
    perform screening_v2.candidate_list_apply((v->>'token')::uuid, (v->>'claimed_at')::timestamptz, 1::smallint,
      (select jsonb_agg(_clf_tests.fact((c->>'candidate_id')::uuid, c->>'source_stamp')) from jsonb_array_elements(v->'candidates') c),
      '{}');
  end loop;
  perform _clf_tests.assert('F6 the burst drains in 5 bounded batches', batches = 5 and biggest = 200,
    batches || ' batches, biggest ' || biggest);
  perform _clf_tests.assert('F6 nothing is left dirty', not exists (select 1 from screening_v2.candidate_list_dirty));
end;
$$;

-- ═══ F7 the cube ══════════════════════════════════════════════════════
do $$
declare
  v jsonb;
  k integer;
begin
  perform _clf_tests.assert('F7 the cube equals the GROUP BY after inserts', _clf_tests.cube_diff() = 0);
  -- A sequence of changes: new values, back again, scores, owners.
  for k in 1..30 loop
    perform screening_v2.candidate_list_mark_dirty(array[_clf_tests.id(10000 + k), _clf_tests.id(10000 + 2 * k)]);
    v := screening_v2.candidate_list_claim_dirty(200, 60, null);
    perform screening_v2.candidate_list_apply((v->>'token')::uuid, (v->>'claimed_at')::timestamptz, 1::smallint,
      (select jsonb_agg(_clf_tests.fact((c->>'candidate_id')::uuid, c->>'source_stamp',
                         (array['queued', 'screened', 'phone_failed'])[1 + (k % 3)],
                         case when k % 2 = 0 then k else null end,
                         case when k % 4 = 0 then _clf_tests.id(800) end))
         from jsonb_array_elements(v->'candidates') c), '{}');
  end loop;
  perform _clf_tests.assert('F7 the cube equals the GROUP BY after a sequence of changes', _clf_tests.cube_diff() = 0);
  delete from screening_v2.candidates where id in (_clf_tests.id(10002), _clf_tests.id(10003));
  perform _clf_tests.assert('F7 a candidate''s cascade delete leaves the cube equal', _clf_tests.cube_diff() = 0);
  perform _clf_tests.assert('F7 the rebuild of a consistent cube fixes nothing', screening_v2.candidate_list_cube_rebuild() = 0);
  insert into screening_v2.candidate_list_cube (status_key, status_key_viewer, assessed, in_flight_shell, decision_blocked, n)
  values ('queued', 'queued', false, false, false, 5);
  perform _clf_tests.assert('F7 a corrupted cube differs', _clf_tests.cube_diff() > 0);
  perform _clf_tests.assert('F7 the rebuild repairs it', screening_v2.candidate_list_cube_rebuild() > 0 and _clf_tests.cube_diff() = 0);
  perform _clf_tests.assert('F7 the rebuild compacts the deltas to one row per combination',
    (select count(*) from screening_v2.candidate_list_cube) = (select count(*) from screening_v2.candidate_list_cube_totals));
  perform _clf_tests.drain();
end;
$$;

-- ═══ F8 the drift check ═══════════════════════════════════════════════
do $$
declare
  r jsonb;
  cursor_id uuid := null;
  checked integer := 0;
  drifted integer := 0;
  calls integer := 0;
begin
  -- Facts written from the claim-time stamps: consistent.
  loop
    r := screening_v2.candidate_list_drift(cursor_id, 300, 1::smallint);
    calls := calls + 1;
    checked := checked + (r->>'checked')::int;
    drifted := drifted + (r->>'drifted')::int;
    cursor_id := (r->>'next_after')::uuid;
    exit when cursor_id is null;
  end loop;
  perform _clf_tests.assert('F8 the drift check walks every candidate by cursor',
    checked = (select count(*) from screening_v2.candidates) and calls > 1, checked || ' in ' || calls);
  perform _clf_tests.assert('F8 zero drift on a consistent read model', drifted = 0, drifted::text);
end;
$$;

-- A change with the candidates trigger off (a missed mark), a facts row gone, an old facts_version.
alter table screening_v2.candidates disable trigger trg_candidate_list_dirty_upd;
update screening_v2.candidates set status = 'rejected' where id = _clf_tests.id(9);
alter table screening_v2.candidates enable trigger trg_candidate_list_dirty_upd;
alter table screening_v2.candidate_list_facts disable trigger trg_candidate_list_cube_del;
delete from screening_v2.candidate_list_facts where candidate_id = _clf_tests.id(10);
alter table screening_v2.candidate_list_facts enable trigger trg_candidate_list_cube_del;
update screening_v2.candidate_list_facts set facts_version = 0 where candidate_id = _clf_tests.id(11);

do $$
declare
  r jsonb;
begin
  perform _clf_tests.assert('F8 the missed change left no mark', _clf_tests.marks(_clf_tests.id(9)) = 0);
  r := screening_v2.candidate_list_drift(null, 10000, 1::smallint);
  perform _clf_tests.assert('F8 the drift check finds exactly the three', (r->>'drifted')::int = 3
    and (r->>'drifted_unmarked')::int = 3 and (r->>'marked')::int = 3, r::text);
  perform _clf_tests.assert('F8 each of the three is marked',
    _clf_tests.marks(_clf_tests.id(9)) = 1 and _clf_tests.marks(_clf_tests.id(10)) = 1 and _clf_tests.marks(_clf_tests.id(11)) = 1);
  r := screening_v2.candidate_list_drift(null, 10000, 1::smallint);
  perform _clf_tests.assert('F8 a second check marks nothing more (already marked)',
    (r->>'marked')::int = 0 and (r->>'drifted_unmarked')::int = 0, r::text);
  perform _clf_tests.drain();
  r := screening_v2.candidate_list_drift(null, 10000, 1::smallint);
  perform _clf_tests.assert('F8 after the refresh the drift is zero again', (r->>'drifted')::int = 0, r::text);
  perform _clf_tests.assert('F8 the cube needed one fix (the hand delete bypassed it)', screening_v2.candidate_list_cube_rebuild() >= 1);
  perform _clf_tests.assert('F8 and is consistent after it', _clf_tests.cube_diff() = 0);
  r := screening_v2.candidate_list_drift(null, 10000, 2::smallint);
  perform _clf_tests.assert('F8 a new facts_version marks every row', (r->>'marked')::int = (select count(*) from screening_v2.candidates));
  perform _clf_tests.drain(2::smallint);
end;
$$;

-- ═══ F9 health and search ═════════════════════════════════════════════
do $$
declare
  h jsonb;
begin
  h := screening_v2.candidate_list_facts_health(2::smallint);
  perform _clf_tests.assert('F9 health answers counts only',
    (h->>'candidates')::int = (h->>'facts')::int and (h->>'facts_other_version')::int = 0
    and (h->>'dirty_marks')::int = 0 and (h->>'facts_without_candidate')::int = 0
    and (h->>'cube_total')::int = (h->>'facts')::int, h::text);
  perform _clf_tests.assert('F9 the health answer holds no id',
    h::text !~ '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}');
  perform _clf_tests.assert('F9 the search fold lowers and strips accents',
    screening_v2.fold_search_text('Éva MÜLLER') = 'eva muller');
  perform _clf_tests.assert('F9 the fold function is immutable',
    (select provolatile = 'i' from pg_proc where oid = 'screening_v2.fold_search_text(text)'::regprocedure));
  perform _clf_tests.assert('F9 the two trigram indexes exist on candidates',
    (select count(*) from pg_indexes where schemaname = 'screening_v2' and tablename = 'candidates'
       and indexname in ('idx_candidates_search_text_trgm', 'idx_candidates_phone_digits_trgm')) = 2);
end;
$$;

-- ═══ F10 behavioural privilege proof ══════════════════════════════════
do $$
begin
  perform _clf_tests.raises_as('anon', 'F10 anon cannot read the facts', 'select 1 from screening_v2.candidate_list_facts', '42501');
  perform _clf_tests.raises_as('authenticated', 'F10 authenticated cannot read the cube', 'select 1 from screening_v2.candidate_list_cube', '42501');
  perform _clf_tests.raises_as('anon', 'F10 anon cannot read the cube totals', 'select 1 from screening_v2.candidate_list_cube_totals', '42501');
  perform _clf_tests.raises_as('authenticated', 'F10 authenticated cannot claim',
    'select screening_v2.candidate_list_claim_dirty(1, 60, null)', '42501');
  perform _clf_tests.raises_as('service_role', 'F10 service_role cannot write the facts directly',
    format('update screening_v2.candidate_list_facts set dial_count = 9 where candidate_id = %L', _clf_tests.id(1)), '42501');
  perform _clf_tests.raises_as('service_role', 'F10 service_role cannot add marks directly',
    format('insert into screening_v2.candidate_list_dirty (candidate_id) values (%L)', _clf_tests.id(1)), '42501');
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _clf_tests.passed;
  raise notice 'CANDIDATE FACTS: % assertions passed', n;
end;
$$;

rollback;
