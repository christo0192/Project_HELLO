-- 0184 (M045 S6): refresh_funnel_rollup_diff, proven on real Postgres.
--
-- Executed by scripts/test-m045-funnel-diff.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete schema (every migration applied; never stubs). Sections 1 to 5 run in
-- ONE transaction that is rolled back at the end, so the fixture rows and every write of the two
-- refresh functions never outlive the run. Section 6 then commits one ordinary refresh of the
-- derived roll-up (no fixture, no candidate row) and proves, in a fresh transaction, that an idle
-- pass takes no transaction id. Any failed assertion raises and stops psql.
--
-- What it proves:
--   1. PARITY from empty tables: a diff and a rebuild run from the same source state leave both
--      roll-up tables with identical contents (every value column; the surrogate id and the row's
--      refreshed_at are not compared, the rebuild re-stamps them by design);
--   2. NO WRITE when nothing changed: a diff right after a rebuild, and a second diff right after
--      a diff, report changed = 0 and stamped = false, and this transaction's own row counters for
--      funnel_stage_daily, funnel_stage_daily_job and funnel_rollup_runs (inserted, updated,
--      deleted: pg_stat_get_xact_tuples_*) do not move, and no row's xmin or ctid moves. A write
--      cannot be counted in SQL by log bytes; zero rows written by every modifying statement is
--      the proof that can be (the brief's wording);
--   3. PARITY after changes: a new candidate on a new day (an insert), a candidate moved to
--      another role and given a call (updates), a candidate moved to another day so its old grain
--      key vanishes (a delete): the diff then leaves exactly what a rebuild from the same state
--      leaves, and stamps the heartbeat once;
--   4. the frozen past: a roll-up row older than the window is left alone by both;
--   5. the lock and the grants: the diff takes refresh_funnel_rollup's advisory lock key; only
--      service_role may execute it; the job helper is owner-only like rebuild_funnel_stage_daily_job.
--
-- The window is the API's: p_now = now(), 30 days. Days are placed relative to the current date.
-- Rows are made up ("m045 funnel fixture" candidates with no name, email or phone). The roll-up
-- tables are emptied inside the transaction first, so rows other suites committed cannot mask a
-- difference; the rollback restores them.

begin;

create schema _m045_funnel_tests;
create table _m045_funnel_tests.passed (label text primary key);

create function _m045_funnel_tests.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'm045 funnel diff FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _m045_funnel_tests.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _m045_funnel_tests.id(p_tag text) returns uuid
language sql immutable as $$ select md5('m045-funnel:' || p_tag)::uuid $$;

-- Every value column of both tables, in grain order: ids and row refreshed_at left out.
create function _m045_funnel_tests.snap_role() returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(r) - 'id' - 'refreshed_at'
                            order by r.cohort_day, r.role_id nulls last), '[]'::jsonb)
    from screening_v2.funnel_stage_daily r
$$;
create function _m045_funnel_tests.snap_job() returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(r) - 'id' - 'refreshed_at'
                            order by r.cohort_day, r.job_mapping_id nulls last), '[]'::jsonb)
    from screening_v2.funnel_stage_daily_job r
$$;

-- This transaction's own row counters for the three tables a refresh may write.
create function _m045_funnel_tests.writes() returns jsonb
language sql volatile as $$
  select jsonb_object_agg(t, jsonb_build_array(
           pg_stat_get_xact_tuples_inserted(t::regclass),
           pg_stat_get_xact_tuples_updated(t::regclass),
           pg_stat_get_xact_tuples_deleted(t::regclass)))
    from unnest(array['screening_v2.funnel_stage_daily',
                      'screening_v2.funnel_stage_daily_job',
                      'screening_v2.funnel_rollup_runs']) t
$$;

-- The physical identity of every row of the three tables: a write of any row moves its ctid and
-- xmin, and a row LOCK (an `on conflict do update` whose where clause is false still locks the
-- row) sets its xmax.
create function _m045_funnel_tests.tuples() returns jsonb
language sql stable as $$
  select jsonb_build_array(
    (select coalesce(jsonb_agg(ctid::text || '/' || xmin::text || '/' || xmax::text order by ctid), '[]') from screening_v2.funnel_stage_daily),
    (select coalesce(jsonb_agg(ctid::text || '/' || xmin::text || '/' || xmax::text order by ctid), '[]') from screening_v2.funnel_stage_daily_job),
    (select coalesce(jsonb_agg(ctid::text || '/' || xmin::text || '/' || xmax::text order by ctid), '[]') from screening_v2.funnel_rollup_runs))
$$;

create function _m045_funnel_tests.diff() returns jsonb
language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.refresh_funnel_rollup_diff(now(), 30);
  if r ->> 'status' <> 'ok' then raise exception 'refresh_funnel_rollup_diff answered %', r; end if;
  return r;
end;
$$;

create function _m045_funnel_tests.rebuild() returns jsonb
language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.refresh_funnel_rollup(now(), 30);
  if r ->> 'status' <> 'ok' then raise exception 'refresh_funnel_rollup answered %', r; end if;
  return r;
end;
$$;

-- An Ashby application of p_cand on p_map's job (no job when p_map is null).
create function _m045_funnel_tests.link(p_tag text, p_map uuid, p_cand uuid) returns uuid
language plpgsql as $$
begin
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id)
  values (_m045_funnel_tests.id('link:' || p_tag), 'm045-funnel-app-' || p_tag,
          (select m.external_job_id from screening_v2.ashby_job_mappings m where m.id = p_map),
          'm045-funnel-stage-ai', p_map, p_cand);
  return _m045_funnel_tests.id('link:' || p_tag);
end;
$$;

-- One phone cycle on its own application (on p_map's job): a session, an engagement, one attempt
-- at p_called, answered after p_ttfc seconds (never when p_ttfc is null) and, with consent, the
-- session plan a minute later.
create function _m045_funnel_tests.phone(
  p_tag text, p_cand uuid, p_role uuid, p_map uuid, p_called timestamptz, p_ttfc integer, p_consent boolean
) returns void language plpgsql as $$
declare
  v_sess uuid := _m045_funnel_tests.id('sess:' || p_tag);
  v_eng  uuid := _m045_funnel_tests.id('eng:' || p_tag);
  v_link uuid := _m045_funnel_tests.link(p_tag, p_map, p_cand);
begin
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status, duration_sec)
  values (v_sess, p_cand, p_role, 'live', 'livekit', 'm045-funnel-' || v_sess::text, 'created',
          case when p_ttfc is not null then 120 + p_ttfc end);
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, state, session_id, cycle_number)
  values (v_eng, v_link, p_cand, p_role, 'in_call', v_sess, 1);
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, prior_engagement_state,
     session_id, admitted_at, answered_at, ended_at)
  values (v_eng, 1, 0, 'initial', 'ended', case when p_ttfc is not null then 'completed' else 'no_answer' end,
          (p_called at time zone 'Asia/Kolkata')::date, 'eligible', v_sess, p_called,
          p_called + make_interval(secs => p_ttfc), p_called + interval '10 minutes');
  if p_consent then
    insert into screening_v2.phone_session_plans (session_id, engagement_id, role_id, source, questions, question_count, created_at)
    select v_sess, v_eng, p_role, 'default', q, jsonb_array_length(q), p_called + interval '1 minute'
      from (select screening_v2.phone_default_question_plan() as q) s;
  end if;
end;
$$;

create function _m045_funnel_tests.cand(p_tag text, p_role uuid, p_day integer) returns uuid
language plpgsql as $$
begin
  insert into screening_v2.candidates (id, role_id, status, parsed, created_at, updated_at)
  values (_m045_funnel_tests.id('cand:' || p_tag), p_role, 'screened', '{"title":"Sales"}'::jsonb,
          date_trunc('day', now()) - make_interval(days => p_day) + interval '6 hours',
          date_trunc('day', now()) - make_interval(days => p_day) + interval '6 hours');
  return _m045_funnel_tests.id('cand:' || p_tag);
end;
$$;

-- ── Fixture ──────────────────────────────────────────────────────────────────────────────────
do $$
declare
  v_owner uuid := _m045_funnel_tests.id('user');
  v_ra    uuid := _m045_funnel_tests.id('role:a');
  v_rb    uuid := _m045_funnel_tests.id('role:b');
  v_ma    uuid := _m045_funnel_tests.id('map:a');
  v_mb    uuid := _m045_funnel_tests.id('map:b');
  v_c     uuid;
begin
  insert into auth.users (id, email) values (v_owner, 'm045-funnel-assert@example.test')
  on conflict (id) do nothing;
  insert into screening_v2.roles (id, title) values (v_ra, 'M045 funnel role A'), (v_rb, 'M045 funnel role B');
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, ai_screening_stage_id, ta_screening_stage_id, owner_id, status, screening_mode)
  values (v_ma, 'm045-funnel-job-a', v_ra, 'm045-funnel-stage-ai', 'm045-funnel-stage-ta', v_owner, 'enabled', 'phone_primary'),
         (v_mb, 'm045-funnel-job-b', v_rb, 'm045-funnel-stage-ai', 'm045-funnel-stage-ta', v_owner, 'enabled', 'phone_primary');

  -- Role A, yesterday: one answered and consented (job A), one not answered (no job).
  v_c := _m045_funnel_tests.cand('c1', v_ra, 1);
  perform _m045_funnel_tests.phone('c1', v_c, v_ra, v_ma, now() - interval '1 day', 20, true);
  v_c := _m045_funnel_tests.cand('c2', v_ra, 1);
  perform _m045_funnel_tests.phone('c2', v_c, v_ra, null, now() - interval '1 day', null, false);
  -- Role B, two days ago: answered after 45 s without consent (job B); another answered after 90 s.
  v_c := _m045_funnel_tests.cand('c3', v_rb, 2);
  perform _m045_funnel_tests.phone('c3', v_c, v_rb, v_mb, now() - interval '2 days', 45, false);
  v_c := _m045_funnel_tests.cand('c4', v_rb, 2);
  perform _m045_funnel_tests.phone('c4', v_c, v_rb, v_mb, now() - interval '2 days', 90, true);
  -- A candidate never called and with no application: the no-job bucket, role A, today.
  perform _m045_funnel_tests.cand('c6', v_ra, 0);
  -- A recruiter-upload parse failure with no role, three days ago.
  insert into screening_v2.resume_intake_failures (role_id, failed_reason, occurred_at)
  values (null, 'm045_fixture_parse_failed', date_trunc('day', now()) - interval '3 days' + interval '5 hours');
end;
$$;

-- Empty both tables and the heartbeat (inside the transaction), then one frozen row per table,
-- 40 days back: outside the 30-day window, so neither refresh may touch it.
delete from screening_v2.funnel_stage_daily;
delete from screening_v2.funnel_stage_daily_job;
delete from screening_v2.funnel_rollup_runs;
insert into screening_v2.funnel_stage_daily (cohort_day, role_id, dialed, candidates_total)
values ((now() - interval '40 days')::date, _m045_funnel_tests.id('role:a'), 7, 9);
insert into screening_v2.funnel_stage_daily_job (cohort_day, job_mapping_id, dialed, candidates_total)
values ((now() - interval '40 days')::date, _m045_funnel_tests.id('map:a'), 7, 9);

create temp table _m045_funnel_frozen on commit drop as
  select 'role' as k, ctid::text as c, to_jsonb(r) - 'id' as v from screening_v2.funnel_stage_daily r
  union all
  select 'job', ctid::text, to_jsonb(j) - 'id' from screening_v2.funnel_stage_daily_job j;

-- ── 1. Parity from empty tables, and the first diff stamps the heartbeat ─────────────────────
do $$
declare
  r jsonb; d_role jsonb; d_job jsonb; b_role jsonb; b_job jsonb;
begin
  r := _m045_funnel_tests.diff();
  perform _m045_funnel_tests.ok('1 a diff into empty windows changes rows', (r ->> 'changed')::int > 0, r::text);
  perform _m045_funnel_tests.ok('1 the first diff stamps the heartbeat', (r ->> 'stamped')::boolean
    and exists (select 1 from screening_v2.funnel_rollup_runs where id = 1), r::text);
  perform _m045_funnel_tests.ok('1 the answer names checked_at and ran_at',
    (r ->> 'checked_at') is not null and (r ->> 'ran_at') is not null, r::text);
  perform _m045_funnel_tests.ok('1 the fixture reaches the role table',
    (r ->> 'rows')::int >= 3 and (r ->> 'job_rows')::int >= 3, r::text);
  d_role := _m045_funnel_tests.snap_role();
  d_job := _m045_funnel_tests.snap_job();

  r := _m045_funnel_tests.rebuild();
  b_role := _m045_funnel_tests.snap_role();
  b_job := _m045_funnel_tests.snap_job();
  perform _m045_funnel_tests.ok('1 role table: diff = rebuild from empty', d_role = b_role,
    format('diff %s / rebuild %s', d_role, b_role));
  perform _m045_funnel_tests.ok('1 job table: diff = rebuild from empty', d_job = b_job,
    format('diff %s / rebuild %s', d_job, b_job));
  perform _m045_funnel_tests.ok('1 the fixture exercises call counters and percentiles',
    exists (select 1 from screening_v2.funnel_stage_daily
             where attempts_total > 0 and connects_total > 0 and total_call_seconds > 0
               and median_ttfc_sec is not null and consent_passed > 0)
    and exists (select 1 from screening_v2.funnel_stage_daily where role_id is null and parse_failed > 0)
    and exists (select 1 from screening_v2.funnel_stage_daily_job where job_mapping_id is null),
    b_role::text);
end;
$$;

-- ── 2. No write when nothing changed: after a rebuild, then after a diff ──────────────────────
do $$
declare
  r jsonb; w0 jsonb; t0 jsonb; ran0 timestamptz; role0 jsonb; job0 jsonb;
begin
  for i in 1..2 loop
    w0 := _m045_funnel_tests.writes();
    t0 := _m045_funnel_tests.tuples();
    select ran_at into ran0 from screening_v2.funnel_rollup_runs where id = 1;
    role0 := _m045_funnel_tests.snap_role();
    job0 := _m045_funnel_tests.snap_job();

    r := _m045_funnel_tests.diff();
    perform _m045_funnel_tests.ok(format('2.%s an unchanged state reports changed = 0', i),
      (r ->> 'changed')::int = 0 and (r ->> 'role_changed')::int = 0 and (r ->> 'job_changed')::int = 0, r::text);
    perform _m045_funnel_tests.ok(format('2.%s an unchanged state does not stamp', i),
      not (r ->> 'stamped')::boolean, r::text);
    perform _m045_funnel_tests.ok(format('2.%s no row inserted, updated or deleted in any of the three tables', i),
      _m045_funnel_tests.writes() = w0, format('before %s after %s', w0, _m045_funnel_tests.writes()));
    perform _m045_funnel_tests.ok(format('2.%s no row moved or locked (ctid, xmin and xmax unchanged)', i),
      _m045_funnel_tests.tuples() = t0, format('before %s after %s', t0, _m045_funnel_tests.tuples()));
    perform _m045_funnel_tests.ok(format('2.%s the heartbeat is the one already there', i),
      (select ran_at from screening_v2.funnel_rollup_runs where id = 1) = ran0
      and (r ->> 'ran_at')::timestamptz = ran0, r::text);
    perform _m045_funnel_tests.ok(format('2.%s the tables read the same', i),
      _m045_funnel_tests.snap_role() = role0 and _m045_funnel_tests.snap_job() = job0);
  end loop;
end;
$$;

-- ── 3. Parity after an insert, updates and a delete ───────────────────────────────────────────
do $$
declare
  v_ra uuid := _m045_funnel_tests.id('role:a');
  v_rb uuid := _m045_funnel_tests.id('role:b');
  v_c uuid;
  r jsonb; w0 jsonb; w1 jsonb; d_role jsonb; d_job jsonb; b_role jsonb; b_job jsonb;
begin
  -- An insert: a new candidate on a new day (role B, job B), answered after 30 s.
  v_c := _m045_funnel_tests.cand('c5', v_rb, 4);
  perform _m045_funnel_tests.phone('c5', v_c, v_rb, _m045_funnel_tests.id('map:b'), now() - interval '4 days', 30, true);
  -- Updates: c2 moves from role A to role B and gets an answered call on a new application.
  update screening_v2.candidates set role_id = v_rb where id = _m045_funnel_tests.id('cand:c2');
  perform _m045_funnel_tests.phone('c2b', _m045_funnel_tests.id('cand:c2'), v_rb, null, now() - interval '20 hours', 60, true);
  -- A delete: c3 and c4 move to six days ago, so (two days ago, role B) and (two days ago, job B)
  -- vanish.
  update screening_v2.candidates
     set created_at = date_trunc('day', now()) - interval '6 days' + interval '6 hours'
   where id in (_m045_funnel_tests.id('cand:c3'), _m045_funnel_tests.id('cand:c4'));

  w0 := _m045_funnel_tests.writes();
  r := _m045_funnel_tests.diff();
  w1 := _m045_funnel_tests.writes();
  perform _m045_funnel_tests.ok('3 the diff reports role and job changes',
    (r ->> 'role_changed')::int > 0 and (r ->> 'job_changed')::int > 0, r::text);
  perform _m045_funnel_tests.ok('3 the diff inserted, updated and deleted role rows',
    (w1 #>> '{screening_v2.funnel_stage_daily,0}')::int > (w0 #>> '{screening_v2.funnel_stage_daily,0}')::int
    and (w1 #>> '{screening_v2.funnel_stage_daily,1}')::int > (w0 #>> '{screening_v2.funnel_stage_daily,1}')::int
    and (w1 #>> '{screening_v2.funnel_stage_daily,2}')::int > (w0 #>> '{screening_v2.funnel_stage_daily,2}')::int,
    format('before %s after %s', w0, w1));
  perform _m045_funnel_tests.ok('3 the diff stamped the heartbeat exactly once',
    (r ->> 'stamped')::boolean
    and (w1 #>> '{screening_v2.funnel_rollup_runs,1}')::int = (w0 #>> '{screening_v2.funnel_rollup_runs,1}')::int + 1,
    format('before %s after %s', w0, w1));
  perform _m045_funnel_tests.ok('3 the diff wrote no more role rows than it reported',
    ((w1 #>> '{screening_v2.funnel_stage_daily,0}')::int - (w0 #>> '{screening_v2.funnel_stage_daily,0}')::int)
    + ((w1 #>> '{screening_v2.funnel_stage_daily,1}')::int - (w0 #>> '{screening_v2.funnel_stage_daily,1}')::int)
    + ((w1 #>> '{screening_v2.funnel_stage_daily,2}')::int - (w0 #>> '{screening_v2.funnel_stage_daily,2}')::int)
    = (r ->> 'role_changed')::int,
    format('before %s after %s answer %s', w0, w1, r));
  d_role := _m045_funnel_tests.snap_role();
  d_job := _m045_funnel_tests.snap_job();

  r := _m045_funnel_tests.rebuild();
  b_role := _m045_funnel_tests.snap_role();
  b_job := _m045_funnel_tests.snap_job();
  perform _m045_funnel_tests.ok('3 role table: diff = rebuild after the changes', d_role = b_role,
    format('diff %s / rebuild %s', d_role, b_role));
  perform _m045_funnel_tests.ok('3 job table: diff = rebuild after the changes', d_job = b_job,
    format('diff %s / rebuild %s', d_job, b_job));

  -- And from the rebuilt state the diff has nothing left to do.
  w0 := _m045_funnel_tests.writes();
  r := _m045_funnel_tests.diff();
  perform _m045_funnel_tests.ok('3 after the rebuild a diff changes and writes nothing',
    (r ->> 'changed')::int = 0 and not (r ->> 'stamped')::boolean and _m045_funnel_tests.writes() = w0, r::text);
end;
$$;

-- ── 4. The frozen past ────────────────────────────────────────────────────────────────────────
do $$
begin
  perform _m045_funnel_tests.ok('4 the roll-up rows older than the window are untouched by both',
    (select count(*) from _m045_funnel_frozen f
      where (f.k = 'role' and exists (select 1 from screening_v2.funnel_stage_daily r
                                       where r.ctid::text = f.c and to_jsonb(r) - 'id' = f.v))
         or (f.k = 'job' and exists (select 1 from screening_v2.funnel_stage_daily_job j
                                      where j.ctid::text = f.c and to_jsonb(j) - 'id' = f.v))) = 2);
end;
$$;

-- ── 5. The lock and the grants ────────────────────────────────────────────────────────────────
do $$
declare
  v_diff text := pg_get_functiondef('screening_v2.refresh_funnel_rollup_diff(timestamptz, integer)'::regprocedure);
  v_rebuild text := pg_get_functiondef('screening_v2.refresh_funnel_rollup(timestamptz, integer)'::regprocedure);
  v_key constant text := 'pg_try_advisory_xact_lock(hashtext(''screening_v2.funnel_rollup_refresh''))';
begin
  perform _m045_funnel_tests.ok('5 the diff takes the rebuild''s advisory lock',
    position(v_key in v_diff) > 0 and position(v_key in v_rebuild) > 0);
  perform _m045_funnel_tests.ok('5 the diff is security definer with a fixed search_path',
    (select prosecdef and proconfig @> array['search_path=pg_catalog, screening_v2']
       from pg_proc where oid = 'screening_v2.refresh_funnel_rollup_diff(timestamptz, integer)'::regprocedure));
  perform _m045_funnel_tests.ok('5 only service_role may execute the diff',
    has_function_privilege('service_role', 'screening_v2.refresh_funnel_rollup_diff(timestamptz, integer)', 'execute')
    and not has_function_privilege('anon', 'screening_v2.refresh_funnel_rollup_diff(timestamptz, integer)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.refresh_funnel_rollup_diff(timestamptz, integer)', 'execute'));
  perform _m045_funnel_tests.ok('5 the job helper is owner-only',
    not has_function_privilege('service_role', 'screening_v2.diff_funnel_stage_daily_job(date)', 'execute')
    and not has_function_privilege('anon', 'screening_v2.diff_funnel_stage_daily_job(date)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.diff_funnel_stage_daily_job(date)', 'execute'));
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _m045_funnel_tests.passed;
  raise notice 'm045 funnel diff: % assertions passed', n;
  if n < 25 then raise exception 'm045 funnel diff FAIL: only % assertions ran', n; end if;
end;
$$;

rollback;

-- ── 6. An idle pass takes no transaction id, in a fresh transaction ─────────────────────────────
-- Everything above ran inside one transaction that already held an id, so it could count rows but
-- not prove the strongest form: a pass that writes nothing never takes a transaction id, so the
-- database has no commit to log. Statement 1 (its own committed transaction) brings the roll-up to
-- the live views as they stand; it writes only the derived roll-up tables and the heartbeat, what
-- the API's own refresh does, and no candidate row. Statement 2 is the proof: a second pass in a
-- new transaction, after which the transaction still has no id.
-- Explicit BEGIN/COMMIT: a client that sends the whole file as one query (the local PGlite
-- harness) would otherwise run this statement in the same transaction as the proof below.
begin;
select (screening_v2.refresh_funnel_rollup_diff(now(), 30)) ->> 'status' as m045_funnel_sync_status;
commit;

begin;
do $$
declare r jsonb;
begin
  if pg_current_xact_id_if_assigned() is not null then
    raise exception 'm045 funnel diff FAIL: 6 the fresh transaction already had an id';
  end if;
  r := screening_v2.refresh_funnel_rollup_diff(now(), 30);
  if r ->> 'status' <> 'ok' or (r ->> 'changed')::int <> 0 or (r ->> 'stamped')::boolean then
    raise exception 'm045 funnel diff FAIL: 6 the second pass was not idle (%)', r;
  end if;
  if pg_current_xact_id_if_assigned() is not null then
    raise exception 'm045 funnel diff FAIL: 6 an idle pass took a transaction id (it wrote or locked a row)';
  end if;
  raise notice 'm045 funnel diff: 6 an idle pass took no transaction id';
end;
$$;
rollback;
