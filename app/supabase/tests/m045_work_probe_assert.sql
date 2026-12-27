-- 0192 (M045 S4): the work probe, proven on real Postgres.
--
-- Executed by scripts/test-m045-work-probe.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete schema (every migration applied; never stubs). Everything runs in ONE
-- transaction that is rolled back at the end, and every scenario inside it runs in its own
-- subtransaction that is rolled back too, so each starts from the same base rows. Any failed
-- assertion raises and stops psql.
--
-- What it proves:
--   1. the frame: STABLE, SECURITY DEFINER, search_path pinned, executable by service_role only; the
--      answer's shape (every key, the reserved ones null); `groups` answers only the groups asked;
--   2. PARITY, key by key, over fixtures in every relevant state: probe false => the real claim or
--      sweep, run at the same instant (in a rolled-back subtransaction), returns nothing AND changes
--      nothing; and the probe is true in the states where it acts. The claims are the real functions:
--      claim_job, reclaim_expired_jobs, claim_ashby_operation (per lane), claim_ashby_profile_due
--      (with the constants the API passes), claim_ashby_progress_due + record_ashby_progress_run,
--      r1_apply_due_pending_rejects (which runs r1_check_override_rate), reap_completed_jobs,
--      list_terminal_session_leases and list_reapable_voice_workers. Two keys stand for selections
--      made in TypeScript (the R1 orphan lapse's read, the recording sweeper's two reads): they are
--      proven at each bound of each condition here, and their text is pinned against the TypeScript
--      by app/api/src/__tests__/m045-s4-work-probe-sql.test.ts;
--   3. it writes nothing: every table it reads has the same contents after a call made with work in
--      every key;
--   4. cost: on a production-shaped fixture (job_queue 20,000 completed jobs, call_sessions and
--      phone_call_attempts 3,000 rows each), after ANALYZE, a probe call makes NO sequential scan of
--      job_queue, call_sessions or phone_call_attempts (pg_stat_get_xact_numscans), and the plans of
--      the statements it runs are printed as notices for the record.
--
-- The clock is pinned: T = 2031-03-10 06:00 UTC. Rows are made up; nothing reads a real candidate.
-- Tables another suite may have left rows in are not emptied (except the queue and operation
-- tables, as the 0181 suite does): a key whose base answer is already true says so in a notice and
-- keeps only its parity checks (false => nothing), which hold whatever else is in the table.

begin;

create schema _wp;
create table _wp.passed (label text primary key);

create function _wp.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'work_probe FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _wp.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _wp.t() returns timestamptz language sql immutable as $$ select timestamptz '2031-03-10 06:00:00+00' $$;
create function _wp.ago(p_secs numeric) returns timestamptz language sql immutable as $$ select _wp.t() - make_interval(secs => p_secs) $$;
create function _wp.id(p_kind integer, p_n integer) returns uuid language sql immutable as $$
  select ('00000000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

-- Every queue name a fixture uses: the API passes the names its driven runners serve.
create function _wp.names() returns jsonb language sql immutable as $$
  select '["wp.pending_due", "wp.pending_now", "wp.pending_future", "wp.delayed_due", "wp.delayed_future",
           "wp.failed", "wp.completed", "wp.active", "wp.no_such_queue", "wp.ro.pending", "wp.load.0",
           "wp.load.1", "wp.load.2", "wp.load.delayed", "wp.backlog"]'::jsonb
$$;

-- The probe at T, with the full checks and every fixture queue name unless the call says otherwise.
create function _wp.probe(p_params jsonb default '{}'::jsonb) returns jsonb language sql as $$
  select screening_v2.work_probe(_wp.t(), jsonb_build_object('full', true, 'queues', _wp.names()) || p_params)
$$;

-- A fingerprint of whole tables (row text, sorted), so "changed nothing" is checked row for row.
create function _wp.fp(p_tables text[]) returns text language plpgsql as $$
declare
  t text;
  v text;
  acc text := '';
begin
  foreach t in array p_tables loop
    execute format('select md5(coalesce(string_agg(x::text, %L order by x::text), %L)) from screening_v2.%I x', '|', '', t) into v;
    acc := acc || t || ':' || v || ';';
  end loop;
  return acc;
end;
$$;

-- Run one claim (p_call returns a boolean: "it acted") from the current state, in a subtransaction
-- that is rolled back: returns {acted, changed} where changed compares p_tables before and after.
create function _wp.act(p_call text, p_tables text[]) returns jsonb language plpgsql as $$
declare
  v_before text;
  v_after text;
  v_acted boolean;
  v_res jsonb;
begin
  begin
    v_before := _wp.fp(p_tables);
    execute p_call into v_acted;
    v_after := _wp.fp(p_tables);
    v_res := jsonb_build_object('acted', coalesce(v_acted, false), 'changed', v_before is distinct from v_after);
    raise exception using errcode = 'P0001', message = 'wp_rollback';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'wp_rollback' then
      raise;
    end if;
  end;
  return v_res;
end;
$$;

-- The parity rule for one key in one state. p_expect null = "not asserted" (a foreign row in the
-- table already made the key true before the scenario).
create function _wp.parity(p_label text, p_probe boolean, p_expect boolean, p_call text, p_tables text[])
returns void language plpgsql as $$
declare
  v jsonb := _wp.act(p_call, p_tables);
begin
  if p_expect is not null then
    perform _wp.ok(p_label || ': probe answers ' || p_expect::text, p_probe = p_expect, coalesce(p_probe::text, 'null'));
  end if;
  perform _wp.ok(p_label || ': probe false => the claim finds nothing and changes nothing',
    p_probe or (not (v ->> 'acted')::boolean and not (v ->> 'changed')::boolean), v::text);
  if p_expect is true then
    -- "Acts": returns work, or changes a row (r1_apply_due_pending_rejects returns 0 for a window it
    -- drops and for the override check's auto-disable, yet writes both).
    perform _wp.ok(p_label || ': probe true and the claim acts',
      (v ->> 'acted')::boolean or (v ->> 'changed')::boolean, v::text);
  end if;
end;
$$;

-- Run a scenario: its setup, then its checks, all inside a rolled-back subtransaction.
create function _wp.scenario(p_label text, p_setup text, p_checks text) returns void language plpgsql as $$
begin
  begin
    execute p_setup;
    execute p_checks;
    raise exception using errcode = 'P0001', message = 'wp_rollback';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'wp_rollback' then
      raise;
    end if;
  end;
  insert into _wp.passed (label) values ('scenario: ' || p_label) on conflict do nothing;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 1. Frame
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  f oid := 'screening_v2.work_probe(timestamptz, jsonb)'::regprocedure;
  p record;
  v jsonb;
begin
  select provolatile, prosecdef, proconfig into p from pg_proc where oid = f;
  perform _wp.ok('frame: STABLE', p.provolatile = 's', p.provolatile::text);
  perform _wp.ok('frame: SECURITY DEFINER', p.prosecdef, '');
  perform _wp.ok('frame: search_path pinned', p.proconfig @> array['search_path=pg_catalog, screening_v2'], coalesce(p.proconfig::text, 'null'));
  perform _wp.ok('frame: service_role may execute', has_function_privilege('service_role', f, 'execute'), '');
  perform _wp.ok('frame: anon may not execute', not has_function_privilege('anon', f, 'execute'), '');
  perform _wp.ok('frame: authenticated may not execute', not has_function_privilege('authenticated', f, 'execute'), '');
  perform _wp.ok('frame: no PUBLIC grant',
    not exists (select 1 from pg_proc, aclexplode(proacl) a where oid = f and a.grantee = 0), '');

  v := _wp.probe();
  perform _wp.ok('shape: exactly the v1 keys',
    (select array_agg(k order by k) from jsonb_object_keys(v) k)
      = array['ashby_ops_due', 'ashby_profile_due', 'ashby_progress_due', 'at', 'completed_jobs_to_reap',
              'expired_job_leases', 'facts_dirty', 'impact_dirty', 'phone', 'queues', 'queues_fresh', 'r1',
              'recording_sweep_due', 'v', 'worker_terminal_leases'],
    (select string_agg(k, ',' order by k) from jsonb_object_keys(v) k));
  perform _wp.ok('shape: version 1 and the instant asked', (v ->> 'v') = '1' and (v ->> 'at')::timestamptz = _wp.t(), v::text);
  -- M045 S5b: 0193 fills the phone key (an object when the phone group is asked for; proven by
  -- m045_phone_probe_assert.sql); facts_dirty and impact_dirty stay reserved.
  perform _wp.ok('shape: phone is filled by 0193; facts_dirty and impact_dirty are reserved (null)',
    jsonb_typeof(v -> 'phone') = 'object' and jsonb_typeof(v -> 'facts_dirty') = 'null' and jsonb_typeof(v -> 'impact_dirty') = 'null', v::text);
  perform _wp.ok('shape: types', jsonb_typeof(v -> 'queues') = 'array' and jsonb_typeof(v -> 'expired_job_leases') = 'boolean'
    and jsonb_typeof(v -> 'ashby_ops_due') = 'object' and jsonb_typeof(v -> 'r1') = 'object'
    and jsonb_typeof(v -> 'worker_terminal_leases') = 'array' and jsonb_typeof(v -> 'queues_fresh') = 'array'
    and jsonb_typeof(v -> 'ashby_profile_due') = 'boolean' and jsonb_typeof(v -> 'ashby_progress_due') = 'boolean'
    and jsonb_typeof(v -> 'recording_sweep_due') = 'boolean' and jsonb_typeof(v -> 'completed_jobs_to_reap') = 'boolean', v::text);
  perform _wp.ok('shape: ashby_ops_due has the three lanes',
    (select array_agg(k order by k) from jsonb_object_keys(v -> 'ashby_ops_due') k) = array['invite_delivery', 'recommendation_tag', 'scorecard_write'], v::text);
  perform _wp.ok('shape: r1 has its four keys',
    (select array_agg(k order by k) from jsonb_object_keys(v -> 'r1') k) = array['enabled', 'orphans_due', 'override_check_due', 'pending_rejects_due'], v::text);

  -- groups: only what is asked is read and answered.
  v := _wp.probe('{"groups": ["queues"]}');
  perform _wp.ok('groups: queues only', jsonb_typeof(v -> 'queues') = 'array' and jsonb_typeof(v -> 'expired_job_leases') = 'boolean'
    and jsonb_typeof(v -> 'ashby_ops_due') = 'null' and jsonb_typeof(v -> 'r1') = 'null' and jsonb_typeof(v -> 'recording_sweep_due') = 'null'
    and jsonb_typeof(v -> 'completed_jobs_to_reap') = 'null' and jsonb_typeof(v -> 'worker_terminal_leases') = 'null', v::text);
  v := _wp.probe('{"groups": ["r1", "worker"]}');
  perform _wp.ok('groups: r1 and worker only', jsonb_typeof(v -> 'queues') = 'null' and jsonb_typeof(v -> 'r1') = 'object'
    and jsonb_typeof(v -> 'worker_terminal_leases') = 'array' and jsonb_typeof(v -> 'ashby_profile_due') = 'null', v::text);
  v := _wp.probe('{"groups": []}');
  perform _wp.ok('groups: an empty list answers nothing', jsonb_typeof(v -> 'queues') = 'null' and jsonb_typeof(v -> 'r1') = 'null'
    and jsonb_typeof(v -> 'recording_sweep_due') = 'null' and jsonb_typeof(v -> 'worker_terminal_leases') = 'null', v::text);
  v := screening_v2.work_probe(_wp.t(), '"not an object"'::jsonb);
  perform _wp.ok('params: a non-object is the defaults', jsonb_typeof(v -> 'queues') = 'array', v::text);
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. Base rows shared by the scenarios (made-up people and jobs)
-- ═══════════════════════════════════════════════════════════════════════
delete from screening_v2.ashby_operations;
delete from screening_v2.ashby_application_progress;
delete from screening_v2.ashby_progress_runs;
delete from screening_v2.voice_worker_leases;
delete from screening_v2.job_queue;

insert into auth.users (id, email) values (_wp.id(1, 1), 'm045-work-probe@example.test') on conflict (id) do nothing;
insert into screening_v2.roles (id, title) values (_wp.id(2, 1), 'M045 work probe role');
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, ai_screening_stage_id, ta_screening_stage_id, owner_id, status, screening_mode)
values
  (_wp.id(3, 1), 'wp-job-1', _wp.id(2, 1), 'wp-stage-1', 'wp-stage-2', _wp.id(1, 1), 'enabled', 'phone_primary'),
  (_wp.id(3, 2), 'wp-job-2', _wp.id(2, 1), 'wp-stage-1', 'wp-stage-2', _wp.id(1, 1), 'paused', 'phone_primary'),
  (_wp.id(3, 3), 'wp-job-3', _wp.id(2, 1), 'wp-stage-1', 'wp-stage-2', _wp.id(1, 1), 'enabled', 'browser_primary');
insert into screening_v2.ashby_job_mappings (id, external_job_id, role_id, owner_id, status, mapping_kind)
values (_wp.id(3, 4), 'wp-job-4', null, _wp.id(1, 1), 'paused', 'r1_interview');

-- A candidate (phone not valid unless asked).
create function _wp.cand(p_n integer, p_phone_valid boolean default false) returns uuid language plpgsql as $$
begin
  insert into screening_v2.candidates (id, role_id, name, phone_valid)
  values (_wp.id(10, p_n), _wp.id(2, 1), 'WP person ' || p_n, p_phone_valid);
  return _wp.id(10, p_n);
end;
$$;

-- An Ashby link (id(11, n)) on a mapping, inserted directly with the triggers off.
create function _wp.link(p_n integer, p_mapping uuid, p_candidate uuid, p_intake text default 'resume_parsing',
                         p_handle text default null, p_created timestamptz default _wp.ago(86400))
returns uuid language plpgsql as $$
begin
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, external_resume_file_handle,
     job_mapping_id, candidate_id, intake_type, created_at, updated_at)
  values (_wp.id(11, p_n), 'wp-app-' || p_n, 'wp-job', 'wp-stage-1', p_handle, p_mapping, p_candidate, p_intake,
          p_created, p_created);
  return _wp.id(11, p_n);
end;
$$;

do $$
declare
  v jsonb := _wp.probe();
begin
  perform _wp.ok('base: queue keys answer nothing with the queue empty',
    v -> 'queues' = '[]'::jsonb and v -> 'queues_fresh' = '[]'::jsonb and (v ->> 'expired_job_leases')::boolean = false
    and (v ->> 'completed_jobs_to_reap')::boolean = false, v::text);
  perform _wp.ok('base: no operation is due', v -> 'ashby_ops_due' = '{"invite_delivery": false, "scorecard_write": false, "recommendation_tag": false}'::jsonb, v::text);
  perform _wp.ok('base: no worker key', v -> 'worker_terminal_leases' = '[]'::jsonb, v::text);
end $$;

-- The base answer of the keys over tables this suite does not empty.
create table _wp.base as select _wp.probe() as v;
do $$
declare
  v jsonb := (select b.v from _wp.base b);
  k text;
begin
  foreach k in array array['ashby_profile_due', 'ashby_progress_due', 'recording_sweep_due'] loop
    if (v ->> k)::boolean then raise notice 'work_probe: % is already true from rows another suite left; only its parity checks run', k; end if;
  end loop;
  foreach k in array array['pending_rejects_due', 'override_check_due', 'orphans_due'] loop
    if (v -> 'r1' ->> k)::boolean then raise notice 'work_probe: r1.% is already true from rows another suite left; only its parity checks run', k; end if;
  end loop;
end $$;

-- The expectation to assert for a boolean key: null when the base answer was already true.
create function _wp.expect(p_path text[], p_value boolean) returns boolean language sql as $$
  select case when ((select b.v from _wp.base b) #>> p_path)::boolean then null else p_value end
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. queues, queues_fresh, expired_job_leases (claim_job, reclaim_expired_jobs)
-- ═══════════════════════════════════════════════════════════════════════
-- One job per queue name in each state; per name, membership in `queues` <=> claim_job claims.
insert into screening_v2.job_queue (name, status, scheduled_at, created_at)
values ('wp.pending_due', 'pending', _wp.ago(5), _wp.ago(5)),
       ('wp.pending_now', 'pending', _wp.t(), _wp.ago(5)),
       ('wp.pending_future', 'pending', _wp.ago(-5), _wp.ago(5)),
       ('wp.delayed_due', 'delayed', _wp.ago(1), _wp.ago(60)),
       ('wp.delayed_future', 'delayed', _wp.ago(-7200), _wp.ago(60)),
       ('wp.failed', 'failed', _wp.ago(60), _wp.ago(60)),
       ('wp.completed', 'completed', _wp.ago(60), _wp.ago(60));
insert into screening_v2.job_queue (name, status, scheduled_at, started_at, lease_token, lease_expires_at, lease_deadline_at, attempts)
values ('wp.active', 'active', _wp.ago(60), _wp.ago(60), gen_random_uuid(), _wp.ago(-30), _wp.ago(-3000), 1);

do $$
declare
  v jsonb := _wp.probe();
  n text;
  expect boolean;
begin
  foreach n in array array['wp.pending_due', 'wp.pending_now', 'wp.pending_future', 'wp.delayed_due', 'wp.delayed_future',
                           'wp.failed', 'wp.completed', 'wp.active', 'wp.no_such_queue'] loop
    expect := n in ('wp.pending_due', 'wp.pending_now', 'wp.delayed_due');
    perform _wp.parity('queues ' || n, (v -> 'queues') ? n, expect,
      format('select exists (select 1 from screening_v2.claim_job(%L, %L::timestamptz, 30, %L))', n, _wp.t(), 'wp'),
      array['job_queue']);
  end loop;
  perform _wp.ok('queues: sorted names', v -> 'queues' = '["wp.delayed_due", "wp.pending_due", "wp.pending_now"]'::jsonb, v::text);
  -- queues_fresh: with no `since`, none; since T - 3 s, the jobs that became claimable after it.
  perform _wp.ok('queues_fresh: nothing without since', v -> 'queues_fresh' = '[]'::jsonb, v::text);
  v := _wp.probe(jsonb_build_object('since', _wp.ago(3)));
  perform _wp.ok('queues_fresh: claimable after since (enqueued now, or a delayed job that came due)',
    v -> 'queues_fresh' = '["wp.delayed_due", "wp.pending_now"]'::jsonb and v -> 'queues' = '["wp.delayed_due", "wp.pending_due", "wp.pending_now"]'::jsonb, v::text);
  v := _wp.probe(jsonb_build_object('since', _wp.t()));
  perform _wp.ok('queues_fresh: nothing scheduled after the instant itself', v -> 'queues_fresh' = '[]'::jsonb, v::text);
  v := _wp.probe(jsonb_build_object('since', 'not a time'));
  perform _wp.ok('queues_fresh: an unreadable since is none', v -> 'queues_fresh' = '[]'::jsonb, v::text);
  v := screening_v2.work_probe(_wp.t(), '{"groups": ["queues"]}');
  perform _wp.ok('queues: no names asked, none checked', v -> 'queues' = '[]'::jsonb, v::text);
  v := screening_v2.work_probe(_wp.t(), '{"queues": ["wp.pending_due", "wp.failed", 7]}');
  perform _wp.ok('queues: only the names asked (non-strings ignored)', v -> 'queues' = '["wp.pending_due"]'::jsonb, v::text);
  -- reclaim: the one active job's lease is live.
  perform _wp.parity('expired_job_leases: a live lease', (v ->> 'expired_job_leases')::boolean, false,
    format('select exists (select 1 from screening_v2.reclaim_expired_jobs(%L::timestamptz, 100))', _wp.t()), array['job_queue', 'job_dlq']);
end $$;

select _wp.scenario('expired lease', $s$
  update screening_v2.job_queue set lease_expires_at = _wp.ago(1) where name = 'wp.active';
$s$, $c$
  select _wp.parity('expired_job_leases: an expired lease', (_wp.probe() ->> 'expired_job_leases')::boolean, true,
    format('select exists (select 1 from screening_v2.reclaim_expired_jobs(%L::timestamptz, 100))', _wp.t()), array['job_queue', 'job_dlq']);
$c$);
select _wp.scenario('lease exactly at the instant', $s$
  update screening_v2.job_queue set lease_expires_at = _wp.t() where name = 'wp.active';
$s$, $c$
  select _wp.parity('expired_job_leases: a lease ending at the instant', (_wp.probe() ->> 'expired_job_leases')::boolean, true,
    format('select exists (select 1 from screening_v2.reclaim_expired_jobs(%L::timestamptz, 100))', _wp.t()), array['job_queue', 'job_dlq']);
$c$);
select _wp.scenario('active job without a lease', $s$
  update screening_v2.job_queue set lease_expires_at = null where name = 'wp.active';
$s$, $c$
  select _wp.parity('expired_job_leases: an active job with no lease time', (_wp.probe() ->> 'expired_job_leases')::boolean, false,
    format('select exists (select 1 from screening_v2.reclaim_expired_jobs(%L::timestamptz, 100))', _wp.t()), array['job_queue', 'job_dlq']);
$c$);
select _wp.scenario('new job in a queue already reported', $s$
  insert into screening_v2.job_queue (name, status, scheduled_at, created_at) values ('wp.pending_due', 'pending', _wp.ago(1), _wp.ago(1));
$s$, $c$
  select _wp.ok('queues_fresh: a second job in a reported queue is fresh', _wp.probe(jsonb_build_object('since', _wp.ago(3))) -> 'queues_fresh' ? 'wp.pending_due');
$c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 4. completed_jobs_to_reap (reap_completed_jobs) with the age knob
-- ═══════════════════════════════════════════════════════════════════════
create function _wp.reap_check(p_label text, p_age integer, p_expect boolean) returns void language plpgsql as $$
declare
  v jsonb := _wp.probe(case when p_age is null then '{}'::jsonb else jsonb_build_object('reap_older_than_seconds', p_age) end);
begin
  perform _wp.parity(p_label, (v ->> 'completed_jobs_to_reap')::boolean, p_expect,
    format('select (screening_v2.reap_completed_jobs(%s, 500, %L::timestamptz) ->> %L)::integer > 0',
           coalesce(p_age::text, 'null'), _wp.t(), 'deleted'),
    array['job_queue']);
end;
$$;

select _wp.scenario('reap', $s$
  insert into screening_v2.job_queue (name, status, scheduled_at, started_at, completed_at, created_at)
  values ('wp.done', 'completed', _wp.ago(6 * 86400 + 60), _wp.ago(6 * 86400 + 30), _wp.ago(6 * 86400), _wp.ago(6 * 86400 + 60));
$s$, $c$
  select _wp.reap_check('reap: a job completed 6 days ago, default 7-day retention', null, false);
  select _wp.reap_check('reap: the same job, 3-day retention', 259200, true);
  select _wp.reap_check('reap: the same job, retention 10 days', 864000, false);
  select _wp.reap_check('reap: a retention under the floor is clamped to 1 hour like the reaper', 60, true);
  select _wp.reap_check('reap: a retention over the ceiling is clamped to 90 days like the reaper', 999999999, false);
$c$);
select _wp.scenario('reap past retention', $s$
  insert into screening_v2.job_queue (name, status, scheduled_at, started_at, completed_at, created_at)
  values ('wp.old', 'completed', _wp.ago(8 * 86400 + 60), _wp.ago(8 * 86400 + 30), _wp.ago(8 * 86400), _wp.ago(8 * 86400 + 60)),
         ('wp.old_failed', 'failed', _wp.ago(9 * 86400), null, null, _wp.ago(9 * 86400));
$s$, $c$
  select _wp.reap_check('reap: a job completed 8 days ago, default retention', null, true);
$c$);
select _wp.scenario('reap ignores failed jobs', $s$
  insert into screening_v2.job_queue (name, status, scheduled_at, created_at)
  values ('wp.old_failed', 'failed', _wp.ago(9 * 86400), _wp.ago(9 * 86400));
$s$, $c$
  select _wp.reap_check('reap: only an old FAILED job', null, false);
$c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 5. ashby_ops_due (claim_ashby_operation, one lane per type)
-- ═══════════════════════════════════════════════════════════════════════
select _wp.cand(1, true);
select _wp.link(1, _wp.id(3, 1), _wp.id(10, 1), 'resume_parsing', null);          -- enabled, no resume
select _wp.cand(2, true);
select _wp.link(2, _wp.id(3, 2), _wp.id(10, 2), 'resume_parsing', null);          -- paused mapping
select _wp.cand(3, true);
select _wp.link(3, _wp.id(3, 1), _wp.id(10, 3), 'resume_parsing', 'wp-handle-3'); -- resume, not ready
select _wp.cand(4, true);
select _wp.link(4, _wp.id(3, 4), _wp.id(10, 4), 'resume_parsing', null);          -- an AI interview mapping

-- One operation (id(12, n)) inserted with the operation triggers off (the guards that refuse a
-- terminal link or an AI-interview link at insert time are what this suite needs to get past).
create function _wp.op(p_n integer, p_link uuid, p_type text, p_state text default 'pending',
                       p_scheduled timestamptz default _wp.ago(10), p_lease timestamptz default null,
                       p_depends uuid default null) returns uuid language plpgsql as $$
begin
  alter table screening_v2.ashby_operations disable trigger user;
  insert into screening_v2.ashby_operations
    (id, application_link_id, operation_type, operation_key, state, scheduled_at, lease_expires_at, depends_on_operation_id)
  values (_wp.id(12, p_n), p_link, p_type, 'wp-op-' || p_n, p_state, p_scheduled, p_lease, p_depends);
  alter table screening_v2.ashby_operations enable trigger user;
  return _wp.id(12, p_n);
end;
$$;

-- Parity for all three lanes in the current state; p_due = the lanes that must answer true.
create function _wp.ops_check(p_label text, p_due text[]) returns void language plpgsql as $$
declare
  v jsonb := _wp.probe();
  lane text;
begin
  foreach lane in array array['invite_delivery', 'scorecard_write', 'recommendation_tag'] loop
    perform _wp.parity(p_label || ' [' || lane || ']', (v -> 'ashby_ops_due' ->> lane)::boolean, lane = any (p_due),
      format('select (screening_v2.claim_ashby_operation(%L, %L, 30, %L::timestamptz) ->> %L) = %L', lane, 'wp', _wp.t(), 'status', 'claimed'),
      array['ashby_operations']);
  end loop;
end;
$$;

select _wp.scenario('ops: invite, enabled mapping, no resume', $s$ select _wp.op(1, _wp.id(11, 1), 'invite_delivery'); $s$,
  $c$ select _wp.ops_check('ops invite ready', array['invite_delivery']); $c$);
select _wp.scenario('ops: invite, paused mapping', $s$ select _wp.op(1, _wp.id(11, 2), 'invite_delivery'); $s$,
  $c$ select _wp.ops_check('ops invite on a paused mapping', array[]::text[]); $c$);
select _wp.scenario('ops: invite, resume not ready', $s$
  select _wp.op(1, _wp.id(11, 3), 'invite_delivery');
  insert into screening_v2.ashby_resume_ingestions (application_link_id, state) values (_wp.id(11, 3), 'scanning');
$s$, $c$ select _wp.ops_check('ops invite waiting for its resume', array[]::text[]); $c$);
select _wp.scenario('ops: invite, resume ready', $s$
  select _wp.op(1, _wp.id(11, 3), 'invite_delivery');
  insert into screening_v2.ashby_resume_ingestions (application_link_id, state) values (_wp.id(11, 3), 'ready');
$s$, $c$ select _wp.ops_check('ops invite with its resume ready', array['invite_delivery']); $c$);
select _wp.scenario('ops: scorecard in the future', $s$ select _wp.op(1, _wp.id(11, 2), 'scorecard_write', 'pending', _wp.ago(-60)); $s$,
  $c$ select _wp.ops_check('ops scorecard scheduled later', array[]::text[]); $c$);
select _wp.scenario('ops: scorecard on a paused mapping (no mapping gate for this lane)', $s$ select _wp.op(1, _wp.id(11, 2), 'scorecard_write'); $s$,
  $c$ select _wp.ops_check('ops scorecard due', array['scorecard_write']); $c$);
select _wp.scenario('ops: scorecard with a live lease', $s$ select _wp.op(1, _wp.id(11, 1), 'scorecard_write', 'pending', _wp.ago(10), _wp.ago(-20)); $s$,
  $c$ select _wp.ops_check('ops scorecard leased', array[]::text[]); $c$);
select _wp.scenario('ops: scorecard with an expired lease', $s$ select _wp.op(1, _wp.id(11, 1), 'scorecard_write', 'pending', _wp.ago(10), _wp.ago(1)); $s$,
  $c$ select _wp.ops_check('ops scorecard lease expired', array['scorecard_write']); $c$);
select _wp.scenario('ops: scorecard running', $s$ select _wp.op(1, _wp.id(11, 1), 'scorecard_write', 'running'); $s$,
  $c$ select _wp.ops_check('ops scorecard running', array[]::text[]); $c$);
select _wp.scenario('ops: tag depending on a pending scorecard', $s$
  select _wp.op(1, _wp.id(11, 1), 'scorecard_write', 'pending', _wp.ago(-600));
  select _wp.op(2, _wp.id(11, 1), 'recommendation_tag', 'pending', _wp.ago(10), null, _wp.id(12, 1));
$s$, $c$ select _wp.ops_check('ops tag blocked by its dependency', array[]::text[]); $c$);
select _wp.scenario('ops: tag depending on a succeeded scorecard', $s$
  select _wp.op(1, _wp.id(11, 1), 'scorecard_write', 'succeeded');
  select _wp.op(2, _wp.id(11, 1), 'recommendation_tag', 'pending', _wp.ago(10), null, _wp.id(12, 1));
$s$, $c$ select _wp.ops_check('ops tag after its dependency', array['recommendation_tag']); $c$);
select _wp.scenario('ops: tag on a terminal link', $s$
  select _wp.op(1, _wp.id(11, 1), 'recommendation_tag');
  alter table screening_v2.ashby_application_links disable trigger user;
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn' where id = _wp.id(11, 1);
  alter table screening_v2.ashby_application_links enable trigger user;
$s$, $c$ select _wp.ops_check('ops tag on a withdrawn application', array[]::text[]); $c$);
select _wp.scenario('ops: AI interview link', $s$ select _wp.op(1, _wp.id(11, 4), 'scorecard_write'); $s$,
  $c$ select _wp.ops_check('ops on an AI interview mapping', array[]::text[]); $c$);
select _wp.scenario('ops: stage_move is no lane', $s$ select _wp.op(1, _wp.id(11, 1), 'stage_move'); $s$,
  $c$ select _wp.ops_check('ops stage_move only', array[]::text[]); $c$);
select _wp.scenario('ops: every lane at once', $s$
  select _wp.op(1, _wp.id(11, 1), 'invite_delivery');
  select _wp.op(2, _wp.id(11, 2), 'scorecard_write');
  select _wp.op(3, _wp.id(11, 1), 'recommendation_tag');
$s$, $c$ select _wp.ops_check('ops three lanes due', array['invite_delivery', 'scorecard_write', 'recommendation_tag']); $c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 6. ashby_profile_due (claim_ashby_profile_due with the API's constants 900 / 21600 / 4)
-- ═══════════════════════════════════════════════════════════════════════
create function _wp.profile_check(p_label text, p_expect boolean) returns void language plpgsql as $$
begin
  perform _wp.parity(p_label, (_wp.probe() ->> 'ashby_profile_due')::boolean, _wp.expect(array['ashby_profile_due'], p_expect),
    format('select exists (select 1 from screening_v2.claim_ashby_profile_due(25, 900, 21600, 4, %L::timestamptz))', _wp.t()),
    array['ashby_application_links']);
end;
$$;

-- The profile scenarios use link 20 on a fresh candidate 20; engagements with the r1 guards off.
create function _wp.eng(p_link uuid, p_cand uuid, p_state text, p_reason text, p_updated timestamptz) returns void language plpgsql as $$
begin
  alter table screening_v2.phone_engagements disable trigger user;
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, state_reason, terminal_at, created_at, updated_at)
  values (p_link, p_cand, _wp.id(2, 1), p_state, p_reason,
          case when p_state in ('completed', 'abandoned_no_answer', 'opted_out', 'wrong_number', 'failed', 'cancelled') then p_updated end,
          p_updated, p_updated);
  alter table screening_v2.phone_engagements enable trigger user;
end;
$$;

select _wp.scenario('profile arm A due', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'resume_parsing', 'wp-handle-20');
  insert into screening_v2.ashby_resume_ingestions (application_link_id, state) values (_wp.id(11, 20), 'ready');
  select _wp.eng(_wp.id(11, 20), _wp.id(10, 20), 'pending_prereqs', 'phone_invalid', _wp.ago(901));
$s$, $c$ select _wp.profile_check('profile: arm A, the engagement waited 901 s on phone_invalid', true); $c$);
select _wp.scenario('profile arm A too young', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'resume_parsing', 'wp-handle-20');
  insert into screening_v2.ashby_resume_ingestions (application_link_id, state) values (_wp.id(11, 20), 'ready');
  select _wp.eng(_wp.id(11, 20), _wp.id(10, 20), 'pending_prereqs', 'phone_invalid', _wp.ago(899));
$s$, $c$ select _wp.profile_check('profile: arm A, only 899 s', false); $c$);
select _wp.scenario('profile arm A resume not ready', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'resume_parsing', 'wp-handle-20');
  insert into screening_v2.ashby_resume_ingestions (application_link_id, state) values (_wp.id(11, 20), 'extracting');
  select _wp.eng(_wp.id(11, 20), _wp.id(10, 20), 'pending_prereqs', 'phone_invalid', _wp.ago(3600));
$s$, $c$ select _wp.profile_check('profile: arm A, resume still extracting', false); $c$);
select _wp.scenario('profile arm B due', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'phone_parsing', null, _wp.ago(901));
$s$, $c$ select _wp.profile_check('profile: arm B, no resume, link 901 s old', true); $c$);
select _wp.scenario('profile arm B too young', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'phone_parsing', null, _wp.ago(899));
$s$, $c$ select _wp.profile_check('profile: arm B, link 899 s old', false); $c$);
select _wp.scenario('profile arm B engagement moved on', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'phone_parsing', null, _wp.ago(3600));
  select _wp.eng(_wp.id(11, 20), _wp.id(10, 20), 'eligible', null, _wp.ago(3600));
$s$, $c$ select _wp.profile_check('profile: arm B, engagement already eligible', false); $c$);
select _wp.scenario('profile arm C infected', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'resume_parsing', 'wp-handle-20');
  insert into screening_v2.ashby_resume_ingestions (application_link_id, state, failed_reason, updated_at)
  values (_wp.id(11, 20), 'failed_review', 'scan_infected', _wp.ago(901));
$s$, $c$ select _wp.profile_check('profile: arm C, document verdict scan_infected', true); $c$);
select _wp.scenario('profile arm C guard', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'phone_parsing', 'wp-handle-20');
  insert into screening_v2.ashby_resume_ingestions (application_link_id, state, failed_reason, updated_at)
  values (_wp.id(11, 20), 'failed_review', 'guard_size', _wp.ago(901));
$s$, $c$ select _wp.profile_check('profile: arm C, a guard_ verdict', true); $c$);
select _wp.scenario('profile arm C other failure', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'resume_parsing', 'wp-handle-20');
  insert into screening_v2.ashby_resume_ingestions (application_link_id, state, failed_reason, updated_at)
  values (_wp.id(11, 20), 'failed_review', 'scanner_timeout', _wp.ago(3600));
$s$, $c$ select _wp.profile_check('profile: arm C, a failure that is not a document verdict', false); $c$);
select _wp.scenario('profile valid phone', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20, true), 'phone_parsing', null, _wp.ago(3600));
$s$, $c$ select _wp.profile_check('profile: the phone is already valid', false); $c$);
select _wp.scenario('profile attempts spent', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'phone_parsing', null, _wp.ago(86400 * 30));
  update screening_v2.ashby_application_links set profile_attempts = 4, profile_checked_at = _wp.ago(86400 * 20) where id = _wp.id(11, 20);
$s$, $c$ select _wp.profile_check('profile: four attempts spent', false); $c$);
select _wp.scenario('profile backoff 1', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'phone_parsing', null, _wp.ago(86400));
  update screening_v2.ashby_application_links set profile_attempts = 1, profile_checked_at = _wp.ago(21599) where id = _wp.id(11, 20);
$s$, $c$ select _wp.profile_check('profile: one attempt, checked 21,599 s ago', false); $c$);
select _wp.scenario('profile backoff 1 over', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'phone_parsing', null, _wp.ago(86400));
  update screening_v2.ashby_application_links set profile_attempts = 1, profile_checked_at = _wp.ago(21600) where id = _wp.id(11, 20);
$s$, $c$ select _wp.profile_check('profile: one attempt, checked 21,600 s ago', true); $c$);
select _wp.scenario('profile backoff 2', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'phone_parsing', null, _wp.ago(86400 * 3));
  update screening_v2.ashby_application_links set profile_attempts = 2, profile_checked_at = _wp.ago(43199) where id = _wp.id(11, 20);
$s$, $c$ select _wp.profile_check('profile: two attempts, checked 43,199 s ago (the doubled wait)', false); $c$);
select _wp.scenario('profile restricted', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'phone_parsing', null, _wp.ago(3600));
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values (_wp.id(10, 20), 'restrict', 'pending', _wp.id(1, 1));
$s$, $c$ select _wp.profile_check('profile: a pending restriction', false); $c$);
select _wp.scenario('profile paused mapping', $s$
  select _wp.link(20, _wp.id(3, 2), _wp.cand(20), 'phone_parsing', null, _wp.ago(3600));
$s$, $c$ select _wp.profile_check('profile: paused mapping', false); $c$);
select _wp.scenario('profile browser mapping', $s$
  select _wp.link(20, _wp.id(3, 3), _wp.cand(20), 'phone_parsing', null, _wp.ago(3600));
$s$, $c$ select _wp.profile_check('profile: a browser_primary mapping', false); $c$);
select _wp.scenario('profile public booking', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'r1_public_booking', null, _wp.ago(3600));
$s$, $c$ select _wp.profile_check('profile: an r1_public_booking import', false); $c$);
select _wp.scenario('profile terminal', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'phone_parsing', null, _wp.ago(3600));
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn' where id = _wp.id(11, 20);
$s$, $c$ select _wp.profile_check('profile: a withdrawn application', false); $c$);
select _wp.scenario('profile completed lifecycle', $s$
  select _wp.link(20, _wp.id(3, 1), _wp.cand(20), 'phone_parsing', null, _wp.ago(3600));
  update screening_v2.ashby_application_links set lifecycle = 'completed' where id = _wp.id(11, 20);
$s$, $c$ select _wp.profile_check('profile: a completed lifecycle', false); $c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 7. ashby_progress_due (claim_ashby_progress_due, then record_ashby_progress_run as the pass does)
-- ═══════════════════════════════════════════════════════════════════════
-- The links of sections 5 (ids 11/1..4) are covered links with no progress row: a seed is due.
-- They are given progress rows first so the base is "nothing to do", then each scenario changes one thing.
insert into screening_v2.ashby_application_progress (application_link_id, next_check_at, created_at, updated_at)
select l.id, _wp.ago(-3600), _wp.ago(600), _wp.ago(600)
  from screening_v2.ashby_progress_covered_links() c
  join screening_v2.ashby_application_links l on l.id = c.link_id
 where not exists (select 1 from screening_v2.ashby_application_progress p where p.application_link_id = l.id);

create function _wp.progress_check(p_label text, p_expect boolean) returns void language plpgsql as $$
begin
  perform _wp.parity(p_label, (_wp.probe() ->> 'ashby_progress_due')::boolean, _wp.expect(array['ashby_progress_due'], p_expect),
    format($q$with c as (select screening_v2.claim_ashby_progress_due(10, 180, 500, %1$L::timestamptz) v)
              select (c.v ->> 'seeded')::integer > 0 or jsonb_array_length(c.v -> 'claimed') > 0
                     or ((c.v ->> 'backfill_open')::boolean
                         and (screening_v2.record_ashby_progress_run(%1$L::timestamptz, %1$L::timestamptz, 0, 0, '{}'::jsonb, %1$L::timestamptz)
                                ->> 'backfill_finished')::boolean)
                from c$q$, _wp.t()),
    array['ashby_application_progress', 'ashby_progress_runs']);
end;
$$;

select _wp.scenario('progress nothing due', $s$ select 1; $s$,
  $c$ select _wp.progress_check('progress: every covered link has a row due later', false); $c$);
select _wp.scenario('progress seed', $s$ select _wp.link(30, _wp.id(3, 1), _wp.cand(30)); $s$,
  $c$ select _wp.progress_check('progress: a covered link with no row (the seed)', true); $c$);
select _wp.scenario('progress seed of an erased link', $s$
  select _wp.link(30, _wp.id(3, 1), _wp.cand(30));
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values (_wp.id(10, 30), 'delete', 'in_progress', _wp.id(1, 1));
$s$, $c$ select _wp.progress_check('progress: a link whose candidate asked for erasure is not covered', false); $c$);
select _wp.scenario('progress seed of a terminal link with no candidate', $s$
  select _wp.link(30, _wp.id(3, 1), null);
  update screening_v2.ashby_application_links set terminal_state = 'deleted' where id = _wp.id(11, 30);
$s$, $c$ select _wp.progress_check('progress: an ended link with no candidate left is not covered', false); $c$);
select _wp.scenario('progress due row', $s$
  update screening_v2.ashby_application_progress set next_check_at = _wp.ago(1) where application_link_id = _wp.id(11, 1);
$s$, $c$ select _wp.progress_check('progress: a row due a second ago', true); $c$);
select _wp.scenario('progress due row at the instant', $s$
  update screening_v2.ashby_application_progress set next_check_at = _wp.t() where application_link_id = _wp.id(11, 1);
$s$, $c$ select _wp.progress_check('progress: a row due at the instant', true); $c$);
-- 0263: a row that a pass holds counts as due for the probe and is not claimed. Too often is allowed, never too rarely.
select _wp.scenario('progress due row, held', $s$
  update screening_v2.ashby_application_progress set next_check_at = _wp.ago(60), leased_until = _wp.t() + interval '1 second' where application_link_id = _wp.id(11, 1);
$s$, $c$
  select _wp.ok('progress: a held row counts as due', (_wp.probe() ->> 'ashby_progress_due')::boolean);
  select _wp.ok('progress: and a pass claims nothing', screening_v2.claim_ashby_progress_due(10, 180, 500, _wp.t()) -> 'claimed' = '[]'::jsonb);
$c$);
select _wp.scenario('progress due row, the lease has run out', $s$
  update screening_v2.ashby_application_progress set next_check_at = _wp.ago(60), leased_until = _wp.t() where application_link_id = _wp.id(11, 1);
$s$, $c$ select _wp.progress_check('progress: a due row whose lease has run out', true); $c$);
select _wp.scenario('progress due row not covered', $s$
  update screening_v2.ashby_application_progress set next_check_at = _wp.ago(60) where application_link_id = _wp.id(11, 1);
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values (_wp.id(10, 1), 'restrict', 'pending', _wp.id(1, 1));
$s$, $c$ select _wp.progress_check('progress: a due row whose candidate is restricted', false); $c$);
select _wp.scenario('progress closable backfill', $s$
  insert into screening_v2.ashby_progress_runs (started_at, mode) values (_wp.ago(1200), 'backfill');
$s$, $c$ select _wp.progress_check('progress: an open backfill every covered row was written since', true); $c$);
select _wp.scenario('progress backfill still open', $s$
  insert into screening_v2.ashby_progress_runs (started_at, mode) values (_wp.ago(300), 'backfill');
$s$, $c$ select _wp.progress_check('progress: an open backfill with rows not yet re-read and none due', false); $c$);
select _wp.scenario('progress finished backfill', $s$
  insert into screening_v2.ashby_progress_runs (started_at, finished_at, mode) values (_wp.ago(1200), _wp.ago(60), 'backfill');
$s$, $c$ select _wp.progress_check('progress: a finished backfill', false); $c$);
-- Without `full` (every probe but one a minute): links of the last hour are checked, older ones not;
-- the open-backfill close is checked with `full` only.
select _wp.scenario('progress seed, recent link, no full', $s$ select _wp.link(30, _wp.id(3, 1), _wp.cand(30), 'resume_parsing', null, _wp.ago(3599)); $s$,
  $c$ select _wp.ok('progress: a link of the last hour with no row is due without full', (_wp.probe('{"full": false}') ->> 'ashby_progress_due')::boolean); $c$);
select _wp.scenario('progress seed, old link, no full', $s$ select _wp.link(30, _wp.id(3, 1), _wp.cand(30), 'resume_parsing', null, _wp.ago(3601)); $s$,
  $c$
    select _wp.ok('progress: an older unseeded link waits for the full check (not looked at: null)',
      (_wp.probe('{"full": false}') ->> 'ashby_progress_due')::boolean is not true
      or _wp.expect(array['ashby_progress_due'], false) is null);
    select _wp.ok('progress: and the full check finds it', (_wp.probe() ->> 'ashby_progress_due')::boolean);
  $c$);
select _wp.scenario('progress closable backfill, no full', $s$
  insert into screening_v2.ashby_progress_runs (started_at, mode) values (_wp.ago(1200), 'backfill');
$s$, $c$
  select _wp.ok('progress: a closable backfill waits for the full check',
    (_wp.probe('{"full": false}') ->> 'ashby_progress_due')::boolean is not true or _wp.expect(array['ashby_progress_due'], false) is null);
$c$);
select _wp.scenario('progress nothing, no full', $s$ select 1; $s$, $c$
  select _wp.ok('progress and profile: without full and nothing found, null (not looked at everywhere)',
    (_wp.probe('{"full": false}') -> 'ashby_progress_due') = 'null'::jsonb and (_wp.probe('{"full": false}') -> 'ashby_profile_due') = 'null'::jsonb
    or _wp.expect(array['ashby_progress_due'], false) is null);
$c$);
select _wp.scenario('progress due row, no full', $s$
  update screening_v2.ashby_application_progress set next_check_at = _wp.ago(1) where application_link_id = _wp.id(11, 1);
$s$, $c$ select _wp.ok('progress: a due row is found on every probe', (_wp.probe('{"full": false}') ->> 'ashby_progress_due')::boolean); $c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 8. r1 (r1_settings, r1_apply_due_pending_rejects with its override check, the orphan lapse)
-- ═══════════════════════════════════════════════════════════════════════
update screening_v2.r1_settings set enabled = true, auto_status_enabled = true, override_window_reset_at = null where singleton;

create function _wp.round(p_k integer, p_status text, p_write text, p_until timestamptz default null,
                          p_written timestamptz default null, p_cancelled timestamptz default null) returns uuid language plpgsql as $$
begin
  alter table screening_v2.interview_rounds disable trigger user;
  insert into screening_v2.interview_rounds
    (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status, recommendation,
     status_write, pending_reject_until, status_written_at, pending_reject_cancelled_at)
  values (_wp.id(20, p_k), _wp.id(10, 1), _wp.id(2, 1),
          encode(sha256(convert_to('wp-round-' || p_k::text, 'UTF8')), 'hex'), timestamptz '2099-01-01 00:00:00+00',
          _wp.id(1, 1), p_status, case when p_write in ('pending_reject', 'rejected', 'pending_reject_cancelled') then 'reject' end,
          p_write, p_until, p_written, p_cancelled);
  alter table screening_v2.interview_rounds enable trigger user;
  return _wp.id(20, p_k);
end;
$$;

create function _wp.r1_check(p_label text, p_expect boolean) returns void language plpgsql as $$
declare
  v jsonb := _wp.probe();
  probe boolean := (v -> 'r1' ->> 'pending_rejects_due')::boolean or (v -> 'r1' ->> 'override_check_due')::boolean;
begin
  perform _wp.ok(p_label || ': r1 enabled is read', (v -> 'r1' ->> 'enabled')::boolean, v::text);
  perform _wp.parity(p_label, probe,
    case when ((select b.v from _wp.base b) #>> '{r1,pending_rejects_due}')::boolean
           or ((select b.v from _wp.base b) #>> '{r1,override_check_due}')::boolean then null else p_expect end,
    format('select screening_v2.r1_apply_due_pending_rejects(%L::timestamptz, 50) > 0 or %L', _wp.t(), false),
    array['interview_rounds', 'r1_settings']);
end;
$$;

select _wp.scenario('r1 nothing', $s$ select 1; $s$, $c$ select _wp.r1_check('r1: no round', false); $c$);
select _wp.scenario('r1 pending due', $s$ select _wp.round(1, 'completed', 'pending_reject', _wp.ago(60)); $s$,
  $c$ select _wp.r1_check('r1: a window that closed a minute ago', true); $c$);
select _wp.scenario('r1 pending at the instant', $s$ select _wp.round(1, 'completed', 'pending_reject', _wp.t()); $s$,
  $c$ select _wp.r1_check('r1: a window closing at the instant', true); $c$);
select _wp.scenario('r1 pending later', $s$ select _wp.round(1, 'completed', 'pending_reject', _wp.ago(-60)); $s$,
  $c$ select _wp.r1_check('r1: a window still open', false); $c$);
select _wp.scenario('r1 pending stale', $s$ select _wp.round(1, 'completed', 'pending_reject', _wp.ago(7200)); $s$,
  $c$
    -- Two hours overdue: the function DROPS it (a write, an audit row) and returns 0. Work all the same.
    select _wp.ok('r1: a stale window is work (probe true)', (_wp.probe() -> 'r1' ->> 'pending_rejects_due')::boolean);
    select _wp.ok('r1: and the function does change it',
      (_wp.act(format('select screening_v2.r1_apply_due_pending_rejects(%L::timestamptz, 50) >= 0', _wp.t()), array['interview_rounds']) ->> 'changed')::boolean);
  $c$);
select _wp.scenario('r1 written', $s$ select _wp.round(1, 'completed', 'rejected', null, _wp.ago(60)); $s$,
  $c$ select _wp.r1_check('r1: one executed reject (no override)', false); $c$);
select _wp.scenario('r1 override rate exceeded', $s$
  select _wp.round(1, 'completed', 'rejected', null, _wp.ago(600));
  select _wp.round(2, 'completed', 'rejected', null, _wp.ago(500));
  select _wp.round(3, 'completed', 'pending_reject_cancelled', null, null, _wp.ago(400));
$s$, $c$
  select _wp.ok('r1: the override check is due', (_wp.probe() -> 'r1' ->> 'override_check_due')::boolean);
  select _wp.r1_check('r1: one override in three resolved (33 %)', true);
  -- The probe's copy against the function itself.
  select _wp.ok('r1: r1_check_override_rate would disable',
    (_wp.act(format('select (screening_v2.r1_check_override_rate(%L::timestamptz) ->> %L)::boolean', _wp.t(), 'disabled'), array['r1_settings']) ->> 'acted')::boolean);
$c$);
select _wp.scenario('r1 override with auto-status off', $s$
  update screening_v2.r1_settings set auto_status_enabled = false where singleton;
  select _wp.round(3, 'completed', 'pending_reject_cancelled', null, null, _wp.ago(400));
$s$, $c$ select _wp.r1_check('r1: overrides with auto-status already off', false); $c$);
select _wp.scenario('r1 override before the reset', $s$
  update screening_v2.r1_settings set override_window_reset_at = _wp.ago(300) where singleton;
  select _wp.round(3, 'completed', 'pending_reject_cancelled', null, null, _wp.ago(400));
$s$, $c$ select _wp.r1_check('r1: the override predates the owner''s reset', false); $c$);
select _wp.scenario('r1 override under the threshold', $s$
  select _wp.round(k, 'completed', 'rejected', null, _wp.ago(1000 + k)) from generate_series(1, 10) k;
  select _wp.round(11, 'completed', 'pending_reject_cancelled', null, null, _wp.ago(400));
$s$, $c$ select _wp.r1_check('r1: one override in eleven (9 %)', false); $c$);
select _wp.scenario('r1 disabled', $s$ update screening_v2.r1_settings set enabled = false where singleton; $s$,
  $c$ select _wp.ok('r1: enabled false is read', not (_wp.probe() -> 'r1' ->> 'enabled')::boolean); $c$);

-- The orphan lapse's selection, at each bound (its TypeScript is pinned by the API test).
create function _wp.session(p_k integer, p_status text, p_mode text, p_round boolean, p_started timestamptz,
                            p_waiting timestamptz, p_updated timestamptz) returns uuid language plpgsql as $$
begin
  alter table screening_v2.call_sessions disable trigger user;
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, status, started_at, waiting_at, updated_at, interview_round_id,
                                          terminal_reason, ended_at)
  values (_wp.id(21, p_k), _wp.id(10, 1), _wp.id(2, 1), p_mode, p_status, p_started, p_waiting, p_updated,
          case when p_round then _wp.round(100 + p_k, 'in_progress', null) end,
          case when p_status = 'completed' then 'conversation_complete' end,
          case when p_status = 'completed' then p_updated end);
  alter table screening_v2.call_sessions enable trigger user;
  return _wp.id(21, p_k);
end;
$$;

create function _wp.orphan_check(p_label text, p_expect boolean) returns void language plpgsql as $$
declare
  got boolean := (_wp.probe() -> 'r1' ->> 'orphans_due')::boolean;
  want boolean := _wp.expect(array['r1', 'orphans_due'], p_expect);
begin
  perform _wp.ok(p_label, want is null or got = want, coalesce(got::text, 'null'));
end;
$$;

select _wp.scenario('orphan created stale', $s$ select _wp.session(1, 'created', 'browser', true, _wp.ago(901), null, _wp.ago(901)); $s$,
  $c$ select _wp.orphan_check('orphans: created, idle 901 s', true); $c$);
select _wp.scenario('orphan created fresh', $s$ select _wp.session(1, 'created', 'browser', true, _wp.ago(899), null, _wp.ago(899)); $s$,
  $c$ select _wp.orphan_check('orphans: created, idle 899 s', false); $c$);
select _wp.scenario('orphan created touched', $s$ select _wp.session(1, 'created', 'browser', true, _wp.ago(5000), null, _wp.ago(899)); $s$,
  $c$ select _wp.orphan_check('orphans: created long ago but touched 899 s ago', false); $c$);
select _wp.scenario('orphan waiting stale', $s$ select _wp.session(1, 'waiting', 'browser', true, _wp.ago(5000), _wp.ago(1201), _wp.ago(1201)); $s$,
  $c$ select _wp.orphan_check('orphans: waiting, idle 1201 s', true); $c$);
select _wp.scenario('orphan waiting fresh', $s$ select _wp.session(1, 'waiting', 'browser', true, _wp.ago(5000), _wp.ago(1199), _wp.ago(3000)); $s$,
  $c$ select _wp.orphan_check('orphans: waiting since 1199 s (waiting_at counts)', false); $c$);
select _wp.scenario('orphan in progress stale', $s$ select _wp.session(1, 'in_progress', 'browser', true, _wp.ago(9000), null, _wp.ago(3001)); $s$,
  $c$ select _wp.orphan_check('orphans: in progress, idle 3001 s', true); $c$);
select _wp.scenario('orphan in progress fresh', $s$ select _wp.session(1, 'in_progress', 'browser', true, _wp.ago(9000), null, _wp.ago(2999)); $s$,
  $c$ select _wp.orphan_check('orphans: in progress, idle 2999 s', false); $c$);
-- (call_sessions.started_at is NOT NULL with a default, so the lapse's "no start" refusal cannot
-- arise; the probe keeps the same guard anyway.)
select _wp.scenario('orphan phone session', $s$ select _wp.session(1, 'in_progress', 'live', true, _wp.ago(9000), null, _wp.ago(9000)); $s$,
  $c$ select _wp.orphan_check('orphans: a phone (live) session is not R1', false); $c$);
select _wp.scenario('orphan no round', $s$ select _wp.session(1, 'in_progress', 'browser', false, _wp.ago(9000), null, _wp.ago(9000)); $s$,
  $c$ select _wp.orphan_check('orphans: a browser session with no round is not R1', false); $c$);
select _wp.scenario('orphan terminal', $s$ select _wp.session(1, 'completed', 'browser', true, _wp.ago(9000), null, _wp.ago(9000)); $s$,
  $c$ select _wp.orphan_check('orphans: an ended session', false); $c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 9. recording_sweep_due (lib/recording/sweeper.ts: both passes), with the window knobs
-- ═══════════════════════════════════════════════════════════════════════
create function _wp.rec_session(p_k integer, p_ended timestamptz, p_set text default '') returns uuid language plpgsql as $$
begin
  alter table screening_v2.call_sessions disable trigger user;
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, status, terminal_reason, started_at, ended_at,
                                          recording_egress_id, recording_egress_status, recording_quarantined)
  values (_wp.id(22, p_k), _wp.id(10, 1), _wp.id(2, 1), 'browser', 'completed', 'conversation_complete',
          p_ended - interval '10 minutes', p_ended, 'EG_wpsession' || p_k, 'active', false);
  if p_set <> '' then
    execute format('update screening_v2.call_sessions set %s where id = %L', p_set, _wp.id(22, p_k));
  end if;
  alter table screening_v2.call_sessions enable trigger user;
  return _wp.id(22, p_k);
end;
$$;

create function _wp.rec_check(p_label text, p_expect boolean, p_params jsonb default '{}'::jsonb) returns void language plpgsql as $$
declare
  got boolean := (_wp.probe(p_params) ->> 'recording_sweep_due')::boolean;
  want boolean := _wp.expect(array['recording_sweep_due'], p_expect);
begin
  perform _wp.ok(p_label, want is null or got = want, coalesce(got::text, 'null'));
end;
$$;

select _wp.scenario('rec due', $s$ select _wp.rec_session(1, _wp.ago(120)); $s$,
  $c$ select _wp.rec_check('recording: ended 120 s ago, egress active, no object', true); $c$);
select _wp.scenario('rec in grace', $s$ select _wp.rec_session(1, _wp.ago(59)); $s$,
  $c$ select _wp.rec_check('recording: ended 59 s ago (inside the 60 s grace)', false); $c$);
select _wp.scenario('rec grace knob', $s$ select _wp.rec_session(1, _wp.ago(120)); $s$,
  $c$ select _wp.rec_check('recording: a 300 s grace from the knob', false, '{"recording_grace_seconds": 300}'); $c$);
select _wp.scenario('rec too old', $s$ select _wp.rec_session(1, _wp.ago(604801)); $s$,
  $c$ select _wp.rec_check('recording: older than the 7-day window', false); $c$);
select _wp.scenario('rec max age knob', $s$ select _wp.rec_session(1, _wp.ago(604801)); $s$,
  $c$ select _wp.rec_check('recording: a 30-day window from the knob', true, '{"recording_max_age_seconds": 2592000}'); $c$);
select _wp.scenario('rec has object', $s$ select _wp.rec_session(1, _wp.ago(120), 'recording_object_key = ''wp/rec/1.ogg'''); $s$,
  $c$ select _wp.rec_check('recording: already has its object', false); $c$);
select _wp.scenario('rec egress complete', $s$ select _wp.rec_session(1, _wp.ago(120), 'recording_egress_status = ''complete'''); $s$,
  $c$ select _wp.rec_check('recording: egress complete', false); $c$);
select _wp.scenario('rec exhausted', $s$ select _wp.rec_session(1, _wp.ago(120), 'recording_finalize_exhausted_at = now()'); $s$,
  $c$ select _wp.rec_check('recording: finalize exhausted', false); $c$);
select _wp.scenario('rec deleted', $s$ select _wp.rec_session(1, _wp.ago(120), 'recording_deleted_at = now()'); $s$,
  $c$ select _wp.rec_check('recording: deleted', false); $c$);
select _wp.scenario('rec revoked', $s$ select _wp.rec_session(1, _wp.ago(120), 'recording_revoked_at = now()'); $s$,
  $c$ select _wp.rec_check('recording: revoked', false); $c$);
select _wp.scenario('rec quarantined', $s$ select _wp.rec_session(1, _wp.ago(120), 'recording_quarantined = true'); $s$,
  $c$ select _wp.rec_check('recording: quarantined', false); $c$);
select _wp.scenario('rec no egress', $s$ select _wp.rec_session(1, _wp.ago(120), 'recording_egress_id = null, recording_egress_status = null'); $s$,
  $c$ select _wp.rec_check('recording: no egress', false); $c$);
select _wp.scenario('rec live session', $s$ select _wp.rec_session(1, _wp.ago(120), 'status = ''in_progress'', terminal_reason = null'); $s$,
  $c$ select _wp.rec_check('recording: a live session', false); $c$);

-- The attempt-link pass: an attempt of a worker recording, its session already linked to it.
create function _wp.attempt(p_k integer, p_ended timestamptz, p_set text default '', p_session_set text default '') returns void language plpgsql as $$
declare
  v_att uuid := _wp.id(23, p_k);
  v_sess uuid := _wp.id(24, p_k);
  v_eng uuid := _wp.id(25, p_k);
begin
  perform _wp.link(40 + p_k, _wp.id(3, 1), _wp.cand(40 + p_k));
  alter table screening_v2.phone_engagements disable trigger user;
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state)
  values (v_eng, _wp.id(11, 40 + p_k), _wp.id(10, 40 + p_k), _wp.id(2, 1), 'eligible');
  alter table screening_v2.phone_engagements enable trigger user;
  alter table screening_v2.call_sessions disable trigger user;
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, status, terminal_reason, started_at, ended_at,
                                          recording_object_key, recording_provenance, recording_egress_id, recording_quarantined)
  values (v_sess, _wp.id(10, 40 + p_k), _wp.id(2, 1), 'live', 'completed', 'conversation_complete', p_ended - interval '5 minutes',
          p_ended, 'wp/worker/' || p_k || '.ogg', 'worker_inband', 'EG_worker_' || v_att::text, false);
  if p_session_set <> '' then
    execute format('update screening_v2.call_sessions set %s where id = %L', p_session_set, v_sess);
  end if;
  alter table screening_v2.call_sessions enable trigger user;
  alter table screening_v2.phone_call_attempts disable trigger user;
  insert into screening_v2.phone_call_attempts (id, engagement_id, attempt_seq, epoch, kind, state, ist_date, prior_engagement_state,
                                                session_id, egress_id, ended_at, recording_object_key, recording_role,
                                                recording_ready, recording_quarantined, recording_session_id)
  values (v_att, v_eng, 1, 0, 'initial', 'ended', date '2031-03-10', 'eligible', v_sess, 'EG_worker_' || v_att::text, p_ended,
          'phone-' || v_att::text || '-egress.ogg', 'authoritative', false, false, v_sess);
  if p_set <> '' then
    execute format('update screening_v2.phone_call_attempts set %s where id = %L', p_set, v_att);
  end if;
  alter table screening_v2.phone_call_attempts enable trigger user;
end;
$$;

select _wp.scenario('rec attempt link due', $s$ select _wp.attempt(1, _wp.ago(120)); $s$,
  $c$ select _wp.rec_check('recording attempt link: a linked worker recording not yet ready', true); $c$);
select _wp.scenario('rec attempt link in grace', $s$ select _wp.attempt(1, _wp.ago(30)); $s$,
  $c$ select _wp.rec_check('recording attempt link: inside the grace', false); $c$);
select _wp.scenario('rec attempt link failed egress', $s$ select _wp.attempt(1, _wp.ago(120), 'egress_status = ''failed'''); $s$,
  $c$ select _wp.rec_check('recording attempt link: egress latched failed', false); $c$);
select _wp.scenario('rec attempt link quarantined', $s$ select _wp.attempt(1, _wp.ago(120), 'recording_quarantined = true'); $s$,
  $c$ select _wp.rec_check('recording attempt link: attempt quarantined', false); $c$);
select _wp.scenario('rec attempt link not own egress', $s$ select _wp.attempt(1, _wp.ago(120), 'egress_id = ''EG_worker_someoneelse'''); $s$,
  $c$ select _wp.rec_check('recording attempt link: an egress id that is not the attempt''s own', false); $c$);
select _wp.scenario('rec attempt link session other egress', $s$ select _wp.attempt(1, _wp.ago(120), '', 'recording_egress_id = ''EG_worker_other'''); $s$,
  $c$ select _wp.rec_check('recording attempt link: the session names another egress', false); $c$);
select _wp.scenario('rec attempt link session not worker', $s$ select _wp.attempt(1, _wp.ago(120), '', 'recording_provenance = ''livekit_egress'''); $s$,
  $c$ select _wp.rec_check('recording attempt link: the session is not a worker recording', false); $c$);
select _wp.scenario('rec attempt link session deleted', $s$ select _wp.attempt(1, _wp.ago(120), '', 'recording_deleted_at = now()'); $s$,
  $c$ select _wp.rec_check('recording attempt link: the session recording was deleted', false); $c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 10. worker_terminal_leases, worker_reapable (list_terminal_session_leases, list_reapable_voice_workers)
-- ═══════════════════════════════════════════════════════════════════════
create function _wp.lease(p_k integer, p_app text, p_state text, p_session_status text, p_heartbeat timestamptz, p_started timestamptz)
returns void language plpgsql as $$
declare
  v_sess uuid := case when p_state in ('starting', 'ready', 'busy', 'draining') then _wp.id(26, p_k) end;
begin
  if v_sess is not null then
    alter table screening_v2.call_sessions disable trigger user;
    insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, status, terminal_reason, started_at, ended_at)
    values (v_sess, _wp.id(10, 1), _wp.id(2, 1), 'live', p_session_status,
            case when p_session_status = 'completed' then 'conversation_complete' end, _wp.ago(900),
            case when p_session_status = 'completed' then _wp.ago(60) end);
    alter table screening_v2.call_sessions enable trigger user;
  end if;
  insert into screening_v2.voice_worker_leases (app, machine_id, pipeline, state, claimed_session_id, last_heartbeat_at, started_at, updated_at)
  values (p_app, 'wp-machine-' || p_k, 'phone', p_state, v_sess, p_heartbeat, p_started, _wp.ago(86400));
end;
$$;

-- (The reaper is not under the probe: worker_reapable was removed, its third argument kept unused.)
create function _wp.worker_check(p_label text, p_terminal text[], p_unused text[] default null) returns void language plpgsql as $$
declare
  v jsonb := _wp.probe();
  app text;
begin
  foreach app in array array['wp-app-a', 'wp-app-b'] loop
    perform _wp.parity(p_label || ' [terminal ' || app || ']', (v -> 'worker_terminal_leases') ? app, app = any (p_terminal),
      format('select exists (select 1 from screening_v2.list_terminal_session_leases(%L, 50))', app), array['voice_worker_leases']);
  end loop;
end;
$$;

select _wp.scenario('workers none', $s$ select 1; $s$, $c$ select _wp.worker_check('workers: no lease', array[]::text[], array[]::text[]); $c$);
select _wp.scenario('workers stopped', $s$ select _wp.lease(1, 'wp-app-a', 'stopped', null, _wp.ago(9000), _wp.ago(9000)); $s$,
  $c$ select _wp.worker_check('workers: a stopped machine', array[]::text[], array[]::text[]); $c$);
select _wp.scenario('workers busy terminal', $s$ select _wp.lease(1, 'wp-app-a', 'busy', 'completed', _wp.ago(5), _wp.ago(900)); $s$,
  $c$ select _wp.worker_check('workers: busy on an ended call, fresh heartbeat', array['wp-app-a'], array[]::text[]); $c$);
select _wp.scenario('workers busy live', $s$ select _wp.lease(1, 'wp-app-b', 'busy', 'in_progress', _wp.ago(5), _wp.ago(900)); $s$,
  $c$ select _wp.worker_check('workers: busy on a live call', array[]::text[], array[]::text[]); $c$);
select _wp.scenario('workers stale heartbeat', $s$ select _wp.lease(1, 'wp-app-b', 'ready', 'in_progress', _wp.ago(181), _wp.ago(900)); $s$,
  $c$ select _wp.worker_check('workers: heartbeat 181 s old (grace 180)', array[]::text[], array['wp-app-b']); $c$);
select _wp.scenario('workers heartbeat at grace', $s$ select _wp.lease(1, 'wp-app-b', 'ready', 'in_progress', _wp.ago(180), _wp.ago(900)); $s$,
  $c$ select _wp.worker_check('workers: heartbeat exactly at the grace', array[]::text[], array['wp-app-b']); $c$);
select _wp.scenario('workers heartbeat fresh', $s$ select _wp.lease(1, 'wp-app-b', 'ready', 'in_progress', _wp.ago(179), _wp.ago(900)); $s$,
  $c$ select _wp.worker_check('workers: heartbeat 179 s old', array[]::text[], array[]::text[]); $c$);
select _wp.scenario('workers no heartbeat', $s$ select _wp.lease(1, 'wp-app-a', 'starting', 'in_progress', null, _wp.ago(400)); $s$,
  $c$ select _wp.worker_check('workers: starting with no heartbeat, started 400 s ago', array[]::text[], array['wp-app-a']); $c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 11. It writes nothing: a call with work in every key leaves every table it reads as it was
-- ═══════════════════════════════════════════════════════════════════════
select _wp.scenario('read only', $s$
  select _wp.op(1, _wp.id(11, 1), 'invite_delivery');
  select _wp.link(50, _wp.id(3, 1), _wp.cand(50), 'phone_parsing', null, _wp.ago(3600));
  select _wp.round(1, 'completed', 'pending_reject', _wp.ago(60));
  select _wp.session(1, 'created', 'browser', true, _wp.ago(901), null, _wp.ago(901));
  select _wp.rec_session(1, _wp.ago(120));
  select _wp.attempt(1, _wp.ago(120));
  select _wp.lease(1, 'wp-app-a', 'busy', 'completed', _wp.ago(500), _wp.ago(900));
  insert into screening_v2.job_queue (name, status, scheduled_at, started_at, lease_expires_at, completed_at)
  values ('wp.ro.pending', 'pending', _wp.ago(1), null, null, null),
         ('wp.ro.active', 'active', _wp.ago(60), _wp.ago(60), _wp.ago(1), null),
         ('wp.ro.done', 'completed', _wp.ago(9 * 86400), _wp.ago(9 * 86400), null, _wp.ago(9 * 86400));
  insert into screening_v2.ashby_progress_runs (started_at, mode) values (_wp.ago(1200), 'backfill');
$s$, $c$
  do $d$
  declare
    tables constant text[] := array['job_queue', 'job_dlq', 'ashby_operations', 'ashby_application_links', 'ashby_job_mappings',
      'candidates', 'ashby_resume_ingestions', 'phone_engagements', 'data_subject_requests', 'ashby_application_progress',
      'ashby_progress_runs', 'r1_settings', 'interview_rounds', 'call_sessions', 'phone_call_attempts', 'voice_worker_leases',
      'audit_events'];
    before text := _wp.fp(tables);
    v jsonb := _wp.probe();
  begin
    perform _wp.ok('read only: every key has work in this state',
      jsonb_array_length(v -> 'queues') > 0 and (v ->> 'expired_job_leases')::boolean and (v -> 'ashby_ops_due' ->> 'invite_delivery')::boolean
      and (v ->> 'ashby_profile_due')::boolean and (v ->> 'ashby_progress_due')::boolean
      and (v -> 'r1' ->> 'pending_rejects_due')::boolean and (v -> 'r1' ->> 'orphans_due')::boolean
      and (v ->> 'recording_sweep_due')::boolean and (v ->> 'completed_jobs_to_reap')::boolean
      and jsonb_array_length(v -> 'worker_terminal_leases') > 0, v::text);
    perform _wp.ok('read only: no table it reads changed', _wp.fp(tables) = before, '');
  end $d$;
$c$);

-- ═══════════════════════════════════════════════════════════════════════
-- 12. Cost: bounded by design, at today's size and at 30,000 links with a 20,000-job backlog
-- ═══════════════════════════════════════════════════════════════════════
-- job_queue: 20,000 completed jobs (inside retention), a 20,000-job claimable backlog in one queue
-- (an import), 30 pending later, 10 delayed, 5 active.
insert into screening_v2.job_queue (name, status, attempts, scheduled_at, started_at, completed_at, created_at)
select (array['ashby.signal', 'ashby.import', 'ashby.ingestion', 'ashby.profile', 'recording.finalize', 'r1.sweep'])[1 + i % 6],
       'completed', 1, _wp.ago(i * 20 + 60), _wp.ago(i * 20 + 30), _wp.ago(i * 20), _wp.ago(i * 20 + 60)
  from generate_series(1, 20000) i;
insert into screening_v2.job_queue (name, status, scheduled_at, created_at)
select 'wp.backlog', 'pending', _wp.ago(20000 - i), _wp.ago(20000 - i) from generate_series(1, 20000) i;
insert into screening_v2.job_queue (name, status, scheduled_at, created_at)
select 'wp.load.' || (i % 3), 'pending', _wp.ago(-i * 60), _wp.ago(10) from generate_series(1, 30) i;
insert into screening_v2.job_queue (name, status, scheduled_at, created_at, defer_reason, deferred_at)
select 'wp.load.delayed', 'delayed', _wp.ago(-i * 600), _wp.ago(10), 'scanner_busy', _wp.ago(10) from generate_series(1, 10) i;
insert into screening_v2.job_queue (name, status, scheduled_at, started_at, lease_token, lease_expires_at, lease_deadline_at, attempts)
select 'wp.load.active', 'active', _wp.ago(60), _wp.ago(60), gen_random_uuid(), _wp.ago(-30), _wp.ago(-3000), 1 from generate_series(1, 5);
-- call_sessions: 3,000 ended sessions over the last month, finalized (object stored).
alter table screening_v2.call_sessions disable trigger user;
insert into screening_v2.call_sessions (candidate_id, role_id, mode, status, terminal_reason, started_at, ended_at, updated_at,
                                        recording_object_key, recording_egress_id, recording_egress_status, recording_quarantined)
select _wp.id(10, 1), _wp.id(2, 1), case when i % 3 = 0 then 'browser' else 'live' end, 'completed', 'conversation_complete',
       _wp.ago(i * 900 + 600), _wp.ago(i * 900), _wp.ago(i * 900), 'wp/load/' || i || '.ogg', 'EG_wpload' || i, 'complete', false
  from generate_series(1, 3000) i;
alter table screening_v2.call_sessions enable trigger user;
-- phone_call_attempts: 3,000 ended attempts over the last month; the 2,000 phone ones carry a
-- finished, linked worker recording (ready), as answered calls do in production. They are stored in time
-- order, also as in production: left to the join, the order changed from run to run, and with it the plans
-- measured below.
select _wp.link(60, _wp.id(3, 1), _wp.cand(60));
alter table screening_v2.phone_engagements disable trigger user;
insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state)
values (_wp.id(25, 60), _wp.id(11, 60), _wp.id(10, 60), _wp.id(2, 1), 'eligible');
alter table screening_v2.phone_engagements enable trigger user;
alter table screening_v2.phone_call_attempts disable trigger user;
insert into screening_v2.phone_call_attempts (id, engagement_id, attempt_seq, epoch, kind, state, ist_date, prior_engagement_state, ended_at,
                                              recording_ready, recording_quarantined, recording_session_id, egress_id,
                                              recording_object_key, recording_manifest_key, recording_role, recording_sha256,
                                              recording_size_bytes, recording_content_type)
select a.id, _wp.id(25, 60), a.i, 0, 'initial', 'ended', date '2022-01-01' + a.i, 'eligible', _wp.ago(a.i * 900),
       s.id is not null, false, s.id, case when s.id is not null then 'EG_worker_' || a.id::text end,
       case when s.id is not null then 'phone-' || a.id::text || '-egress.ogg' end,
       case when s.id is not null then 'phone-' || a.id::text || '-egress.ogg.json' end,
       -- One engagement holds them all, and it may hold one authoritative recording only.
       case when s.id is not null then 'supplementary' end,
       case when s.id is not null then md5(a.id::text) || md5(a.i::text) end,
       case when s.id is not null then 1000 end,
       case when s.id is not null then 'audio/ogg' end
  from (select i, gen_random_uuid() as id from generate_series(1, 3000) i) a
  left join screening_v2.call_sessions s on s.recording_egress_id = 'EG_wpload' || a.i and s.mode = 'live'
 order by a.i;
alter table screening_v2.phone_call_attempts enable trigger user;
-- Ashby links: 1,300 (today) imported over the last months, every one with a progress row due later.
insert into screening_v2.ashby_application_links (external_application_id, external_job_id, created_at, updated_at)
select 'wp-load-app-' || i, 'wp-job', _wp.ago(7200 + i * 600), _wp.ago(7200 + i * 600) from generate_series(1, 1300) i;
insert into screening_v2.ashby_application_progress (application_link_id, next_check_at, created_at, updated_at)
select l.id, _wp.ago(-21600 - (row_number() over (order by l.id))), _wp.ago(600), _wp.ago(600)
  from screening_v2.ashby_application_links l
 where not exists (select 1 from screening_v2.ashby_application_progress p where p.application_link_id = l.id);
analyze screening_v2.job_queue;
analyze screening_v2.call_sessions;
analyze screening_v2.phone_call_attempts;
analyze screening_v2.ashby_application_links;
analyze screening_v2.ashby_application_progress;

create function _wp.plan(p_sql text) returns text language plpgsql as $$
declare
  r record;
  v text := '';
begin
  for r in execute 'explain (costs off) ' || p_sql loop
    v := v || r."QUERY PLAN" || E'\n';
  end loop;
  return v;
end;
$$;

-- The analysed plan of one statement, as text (executed: these statements only read).
create function _wp.analyze(p_sql text) returns text language plpgsql as $$
declare
  r record;
  v text := '';
begin
  for r in execute 'explain (analyze, costs off, timing off, summary off) ' || p_sql loop
    v := v || r."QUERY PLAN" || E'\n';
  end loop;
  return v;
end;
$$;

-- One measurement at the current size: sequential scans per big table for a probe without and with
-- `full`, the mean of 20 probes of each, and the analysed plans of the progress statements.
create function _wp.measure(p_label text) returns void language plpgsql as $$
declare
  tabs constant text[] := array['job_queue', 'call_sessions', 'phone_call_attempts', 'ashby_application_links',
                                'ashby_application_progress', 'data_subject_requests'];
  t text;
  before bigint[];
  after bigint[];
  i integer;
  v jsonb;
  t0 timestamptz;
  ms_normal numeric;
  ms_full numeric;
  q text;
  p text;
begin
  -- A normal probe: no sequential scan of any big table.
  before := array(select pg_stat_get_xact_numscans(('screening_v2.' || x)::regclass) from unnest(tabs) x);
  v := _wp.probe('{"full": false}');
  after := array(select pg_stat_get_xact_numscans(('screening_v2.' || x)::regclass) from unnest(tabs) x);
  for i in 1..5 loop
    perform _wp.ok(p_label || ': a probe makes no sequential scan of ' || tabs[i], after[i] = before[i], (after[i] - before[i])::text);
  end loop;
  perform _wp.ok(p_label || ': the backlog queue answers due, the load answers no other work',
    v -> 'queues' = '["wp.backlog", "wp.delayed_due", "wp.pending_due", "wp.pending_now"]'::jsonb
    and not (v ->> 'expired_job_leases')::boolean and not (v ->> 'completed_jobs_to_reap')::boolean
    and ((v ->> 'ashby_progress_due')::boolean is not true or _wp.expect(array['ashby_progress_due'], false) is null)
    and v -> 'ashby_profile_due' = 'null'::jsonb, v::text);
  -- The full probe (once a minute): it reads the links once, as today's claim does on every pass.
  before := array(select pg_stat_get_xact_numscans(('screening_v2.' || x)::regclass) from unnest(tabs) x);
  v := _wp.probe('{"full": true}');
  after := array(select pg_stat_get_xact_numscans(('screening_v2.' || x)::regclass) from unnest(tabs) x);
  for i in 1..3 loop
    perform _wp.ok(p_label || ': a full probe makes no sequential scan of ' || tabs[i], after[i] = before[i], (after[i] - before[i])::text);
  end loop;
  raise notice 'work_probe COST % full probe sequential scans: links %, progress %, data_subject_requests %', p_label,
    after[4] - before[4], after[5] - before[5], after[6] - before[6];

  t0 := clock_timestamp();
  for i in 1..20 loop v := _wp.probe('{"full": false}'); end loop;
  ms_normal := round((extract(epoch from clock_timestamp() - t0) * 1000 / 20)::numeric, 2);
  t0 := clock_timestamp();
  for i in 1..20 loop v := _wp.probe('{"full": true}'); end loop;
  ms_full := round((extract(epoch from clock_timestamp() - t0) * 1000 / 20)::numeric, 2);
  raise notice 'work_probe COST % mean of 20: % ms a probe, % ms a full probe', p_label, ms_normal, ms_full;
  -- Per group, to show which keys grow with the tables (10 calls each).
  foreach q in array array['queues', 'ashby', 'r1', 'recording', 'worker'] loop
    t0 := clock_timestamp();
    for i in 1..10 loop v := _wp.probe(jsonb_build_object('full', false, 'groups', jsonb_build_array(q))); end loop;
    raise notice 'work_probe COST % group % mean: % ms', p_label, q,
      round((extract(epoch from clock_timestamp() - t0) * 1000 / 10)::numeric, 2);
  end loop;

  -- Rows read by the statements that could grow: each must stop at its first row, and no sort or
  -- hash spills to disk.
  foreach q in array array[
    format($x$select (select min(j.scheduled_at) from screening_v2.job_queue j where j.name = 'wp.backlog' and j.status in ('pending', 'delayed')) <= %1$L::timestamptz$x$, _wp.t()),
    format($x$select (select max(j.scheduled_at) from screening_v2.job_queue j where j.name = 'wp.backlog' and j.status in ('pending', 'delayed') and j.scheduled_at <= %1$L::timestamptz) > %2$L::timestamptz$x$, _wp.t(), _wp.ago(10)),
    format($x$select exists (select 1 from screening_v2.ashby_application_progress p join screening_v2.ashby_application_links l on l.id = p.application_link_id
              where p.next_check_at <= %1$L::timestamptz and l.provider = 'ashby' and l.terminal_reason is distinct from 'subject_erasure'
              and (l.terminal_state is null or l.candidate_id is not null)
              and not exists (select 1 from screening_v2.data_subject_requests d where d.candidate_id = l.candidate_id
                and d.request_type in ('restrict', 'delete') and d.request_status in ('pending', 'in_progress', 'fulfilled')))$x$, _wp.t()),
    format($x$select exists (select 1 from screening_v2.ashby_application_links l where l.created_at >= %1$L::timestamptz - interval '1 hour'
              and l.provider = 'ashby' and l.terminal_reason is distinct from 'subject_erasure'
              and (l.terminal_state is null or l.candidate_id is not null)
              and not exists (select 1 from screening_v2.data_subject_requests d where d.candidate_id = l.candidate_id
                and d.request_type in ('restrict', 'delete') and d.request_status in ('pending', 'in_progress', 'fulfilled'))
              and not exists (select 1 from screening_v2.ashby_application_progress p where p.application_link_id = l.id))$x$, _wp.t()),
    format($x$select exists (select 1 from screening_v2.ashby_application_links l where l.provider = 'ashby'
              and l.terminal_reason is distinct from 'subject_erasure' and (l.terminal_state is null or l.candidate_id is not null)
              and not exists (select 1 from screening_v2.data_subject_requests d where d.candidate_id = l.candidate_id
                and d.request_type in ('restrict', 'delete') and d.request_status in ('pending', 'in_progress', 'fulfilled'))
              and not exists (select 1 from screening_v2.ashby_application_progress p where p.application_link_id = l.id))$x$)
  ] loop
    p := _wp.analyze(q);
    raise notice 'work_probe COST % plan: %', p_label, replace(p, E'\n', ' / ');
    perform _wp.ok(p_label || ': no spill to disk: ' || left(q, 70), p !~* 'disk|external|batches: [2-9]', p);
  end loop;
end;
$$;

select _wp.measure('1,300 links');
-- 30,000 links, every one with a progress row due later.
insert into screening_v2.ashby_application_links (external_application_id, external_job_id, created_at, updated_at)
select 'wp-load-app-' || i, 'wp-job', _wp.ago(7200 + i * 60), _wp.ago(7200 + i * 60) from generate_series(1301, 30000) i;
insert into screening_v2.ashby_application_progress (application_link_id, next_check_at, created_at, updated_at)
select l.id, _wp.ago(-21600 - (row_number() over (order by l.id))), _wp.ago(600), _wp.ago(600)
  from screening_v2.ashby_application_links l
 where not exists (select 1 from screening_v2.ashby_application_progress p where p.application_link_id = l.id);
analyze screening_v2.ashby_application_links;
analyze screening_v2.ashby_application_progress;
select _wp.measure('30,000 links');

do $$
declare
  v jsonb;
  q text;
  p text;
begin
  -- The statements the function runs on the other big tables, planned with the same predicates.
  foreach q in array array[
    format('select min(j.lease_expires_at) from screening_v2.job_queue j where j.status = %L and j.lease_expires_at is not null', 'active'),
    format('select min(j.completed_at) from screening_v2.job_queue j where j.status = %L and j.completed_at is not null', 'completed'),
    format($q$select 1 from screening_v2.call_sessions s where s.status in ('completed', 'failed', 'cancelled', 'expired') and s.recording_egress_id is not null
              and s.recording_object_key is null and s.recording_egress_status = 'active' and s.recording_finalize_exhausted_at is null
              and s.recording_deleted_at is null and s.recording_revoked_at is null and s.recording_quarantined = false
              and s.ended_at > %L::timestamptz and s.ended_at < %L::timestamptz limit 1$q$, _wp.ago(604800), _wp.ago(60)),
    format($q$select 1 from screening_v2.phone_call_attempts a join screening_v2.call_sessions s on s.id = a.recording_session_id
              where a.recording_ready = false and a.recording_quarantined = false and a.recording_deleted_at is null
              and a.recording_object_key is not null and a.recording_session_id is not null and a.egress_id like 'EG_worker_%%'
              and a.ended_at > %L::timestamptz and a.ended_at < %L::timestamptz limit 1$q$, _wp.ago(604800), _wp.ago(60)),
    format($q$select 1 from screening_v2.call_sessions s where s.interview_round_id is not null and s.mode = 'browser'
              and s.status in ('created', 'waiting', 'in_progress') and s.started_at is not null limit 1$q$)
  ] loop
    -- 3,000 attempts are so few that reading them all is not much dearer than the index. What must hold is
    -- that the index can answer this read.
    if q like '%phone_call_attempts%' then perform set_config('enable_seqscan', 'off', true); end if;
    p := _wp.plan(q);
    perform set_config('enable_seqscan', 'on', true);
    raise notice 'work_probe EXPLAIN %', replace(p, E'\n', ' / ');
    perform _wp.ok('cost: plan reads an index, no Seq Scan: ' || left(q, 60), p not ilike '%seq scan%'
      and (q not like '%phone_call_attempts%' or p like '%idx_phone_call_attempts_recording_link%'), p);
  end loop;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
do $$
begin
  raise notice 'work_probe: % assertions passed', (select count(*) from _wp.passed);
end $$;

-- Why 0192's one index: without it the attempt-link read visits every attempt that has a recording
-- session (here 2,000, all of them finished) on every probe; with it, only the unfinished ones.
create function _wp.rows_removed(p_sql text) returns bigint language plpgsql as $$
declare
  r record;
  n bigint := 0;
begin
  for r in execute 'explain (analyze, costs off, timing off, summary off) ' || p_sql loop
    if r."QUERY PLAN" ~ 'Rows Removed by Filter: [0-9]+' then
      n := n + substring(r."QUERY PLAN" from 'Rows Removed by Filter: ([0-9]+)')::bigint;
    end if;
  end loop;
  return n;
end;
$$;

do $$
declare
  d text;
  q constant text := format($q$select 1 from screening_v2.phone_call_attempts a join screening_v2.call_sessions s on s.id = a.recording_session_id
              where a.recording_ready = false and a.recording_quarantined = false and a.recording_deleted_at is null
              and a.recording_object_key is not null and a.recording_session_id is not null and a.egress_id like 'EG_worker_%%'
              and a.ended_at > %L::timestamptz and a.ended_at < %L::timestamptz limit 1$q$, _wp.ago(2592000), _wp.ago(60));
  with_index bigint;
  without bigint;
  p text;
begin
  select indexdef into d from pg_indexes
   where schemaname = 'screening_v2' and tablename = 'phone_call_attempts' and indexname = 'idx_phone_call_attempts_recording_link';
  perform _wp.ok('index: idx_phone_call_attempts_recording_link is a btree on ended_at, partial on the attempt-link predicate',
    d ilike 'create index idx_phone_call_attempts_recording_link on screening_v2.phone_call_attempts using btree (ended_at) where %'
    and d ilike '%recording_ready = false%' and d ilike '%recording_object_key is not null%'
    and d ilike '%recording_session_id is not null%' and d not ilike '%unique%', coalesce(d, 'missing'));
  perform _wp.ok('index: 0192 adds no job_queue index',
    not exists (select 1 from pg_indexes where schemaname = 'screening_v2' and tablename = 'job_queue'
                 and indexname = 'idx_job_queue_claimable'), '');
  -- As above: ask for the index, then count what it reads for nothing.
  perform set_config('enable_seqscan', 'off', true);
  with_index := _wp.rows_removed(q);
  perform set_config('enable_seqscan', 'on', true);
  begin
    drop index screening_v2.idx_phone_call_attempts_recording_link;
    p := _wp.plan(q);
    without := _wp.rows_removed(q);
    raise exception using errcode = 'P0001', message = 'wp_rollback';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'wp_rollback' then raise; end if;
  end;
  raise notice 'work_probe EXPLAIN attempt-link rows read and discarded: % with the 0192 index, % without (plan without: %)',
    with_index, without, replace(p, E'\n', ' / ');
  perform _wp.ok('index: with it the attempt-link read discards no finished recording', with_index = 0, with_index::text);
  perform _wp.ok('index: without it every finished recording is read and discarded', without >= 2000, without::text);
  raise notice 'work_probe: % assertions passed in all', (select count(*) from _wp.passed);
end $$;

rollback;
