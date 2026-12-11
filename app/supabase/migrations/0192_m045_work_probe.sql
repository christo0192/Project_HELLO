-- 0192 (M045 S4, the work probe; dark): work_probe, ONE read-only "is there work, and for whom?"
-- question that replaces the per-loop polls of the Ashby, R1, recording and worker-orchestration
-- runtimes.
--
-- WHY. With nothing to do, the API asks the database about 5,600 times an hour, because every
-- background loop asks "anything for me?" on its own timer (every 5 to 60 s), and several of them
-- write a row each time (a lease, a stamp, an enqueued job). The API now asks this function every
-- 10 s instead (WORK_PROBE_MS) and wakes only the loops whose key is true; a loop under the probe
-- otherwise runs only on its 10-minute safety net. Switches ASHBY_PROBE, R1_PROBE,
-- RECORDING_PROBE and WORKER_ORCH_PROBE (all off by default) decide which runtimes are driven; with
-- every switch off nothing calls this function.
--
-- WHAT. screening_v2.work_probe(p_now timestamptz default now(), p_params jsonb default '{}')
-- returns one jsonb object (booleans, timestamps, queue names and Fly app names; never an id or any
-- personal data). Every key is a copy of the WHERE of the claim or sweep it stands for, evaluated at
-- p_now, so "false" means that claim, run at the same instant, finds nothing and changes nothing:
--
--   queues                   names with a claimable job          claim_job (0028)
--   next_job_at              earliest future scheduled_at, 1 h    claim_job (0028), the same rows
--   expired_job_leases       an active job past its lease         reclaim_expired_jobs (0028)
--   ashby_ops_due            {invite_delivery, scorecard_write,   claim_ashby_operation (0152)
--                             recommendation_tag}
--   ashby_profile_due        a link the profile sweep would take claim_ashby_profile_due (0152),
--                                                                 with the constants the API passes
--   ashby_progress_due       a seed, a due row, or a closable     claim_ashby_progress_due and
--                            open backfill                        record_ashby_progress_run (0139)
--   r1                       {enabled, pending_rejects_due,       r1_settings; r1_apply_due_pending_
--                             override_check_due, orphans_due}    rejects and r1_check_override_rate
--                                                                 (0156); the orphan lapse's
--                                                                 selection (lib/r1/orphan-lapse.ts)
--   recording_sweep_due      a session or an attempt the          lib/recording/sweeper.ts (both
--                            recording sweep would enqueue        passes)
--   completed_jobs_to_reap   a completed job past retention       reap_completed_jobs (0038)
--   worker_terminal_leases   apps with a live lease on a          list_terminal_session_leases (0083)
--                            terminal session
--   worker_reapable          apps with a non-stopped lease past   list_reapable_voice_workers (0079)
--                            the reaper's grace
--   phone, facts_dirty,      RESERVED (always null here): the phone keys are added by the next
--   impact_dirty             slice (S5b) with a `create or replace` of this function; the
--                            candidate-facts keys by the list read model (S9).
--
-- p_params: the knobs the API's own config sets for the claims it stands for, so the probe and the
-- loop can never disagree: reap_older_than_seconds (RECORDING_JOB_REAP_AGE_SEC, clamped exactly as
-- reap_completed_jobs clamps it), recording_grace_seconds and recording_max_age_seconds
-- (RECORDING_FINALIZE_GRACE_SEC, RECORDING_FINALIZE_SWEEP_MAX_AGE_SEC), worker_reaper_grace_seconds
-- (WORKER_REAPER_GRACE_SEC), and `groups`: which key groups to answer (queues, ashby, r1,
-- recording, worker). A group not asked for answers null and reads nothing, so a runtime whose
-- switch is off costs the database nothing here. Absent knobs take the environment defaults; absent
-- `groups` answers every group.
--
-- HOW IT IS SAFE. STABLE: Postgres refuses any write and any SELECT ... FOR UPDATE/SHARE inside it,
-- so it changes nothing and takes no row lock (only the ACCESS SHARE relation locks every read
-- takes). It calls one other function, ashby_progress_covered_links (0139), which is STABLE too.
-- SECURITY DEFINER with a fixed search_path; executable by service_role only.
--
-- INDEX. One partial index:
--   idx_phone_call_attempts_recording_link (ended_at) where recording_ready = false and
--     recording_object_key is not null and recording_session_id is not null: the recording sweep's
--     attempt-link pass (`recording_sweep_due`) had no index, so today it reads the whole table about
--     once a minute and the probe would read it every 10 s (the assert file shows the plan with and
--     without it). The rows it holds are worker recordings not yet linked to their session, a handful
--     at most. An index only: no phone function, row or behaviour changes.
--   job_queue needs none: `queues` and `next_job_at` read the 0009 partial indexes over status in
--   ('pending', 'delayed') (only claimable jobs), `expired_job_leases` the 0028 partial index over
--   active jobs, `completed_jobs_to_reap` the 0181 partial index over completed jobs.
-- Plain CREATE INDEX (CONCURRENTLY cannot run inside the migration's transaction). It holds a SHARE
-- lock on phone_call_attempts until the migration commits: writers wait for the short build, readers
-- do not.
--
-- PROVEN by app/supabase/tests/m045_work_probe_assert.sql (scripts/test-m045-work-probe.sh): for
-- every key and every fixture state, probe false => the real claim at the same instant returns
-- nothing and changes nothing, and probe true where it would act; the plans read indexes; the call
-- writes nothing. Drift is guarded by app/api/src/__tests__/m045-s4-work-probe-sql.test.ts, which
-- fails when a later migration redeclares any function whose WHERE is copied here.
--
-- WAY BACK. Additive and idempotent (create or replace, if not exists). Unset the four switches and
-- nothing calls the function; dropping it or the indexes changes no other function or row.
set local lock_timeout = '10s';

create index if not exists idx_phone_call_attempts_recording_link
  on screening_v2.phone_call_attempts (ended_at)
  where recording_ready = false and recording_object_key is not null and recording_session_id is not null;

comment on index screening_v2.idx_phone_call_attempts_recording_link is
  '0192 (M045 S4): serves the recording sweep''s attempt-link pass (lib/recording/sweeper.ts) and '
  'the work probe''s recording_sweep_due: attempts whose worker recording is not yet linked.';

create or replace function screening_v2.work_probe(
  p_now    timestamptz default now(),
  p_params jsonb       default '{}'::jsonb
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_now       timestamptz := coalesce(p_now, now());
  v_params    jsonb := case when jsonb_typeof(p_params) = 'object' then p_params else '{}'::jsonb end;
  v_groups    jsonb := v_params -> 'groups';
  v_all       boolean;
  -- Knobs: a number in the object, else the environment default. Clamped to the ranges the API's
  -- env parser allows, and the reap age exactly as reap_completed_jobs (0038) clamps it.
  v_reap_age  integer := least(greatest(coalesce(case when jsonb_typeof(v_params -> 'reap_older_than_seconds') = 'number'
                           then least(greatest((v_params ->> 'reap_older_than_seconds')::numeric, 0), 100000000) end, 604800),
                           3600), 7776000)::integer;
  v_grace     integer := least(greatest(coalesce(case when jsonb_typeof(v_params -> 'recording_grace_seconds') = 'number'
                           then least(greatest((v_params ->> 'recording_grace_seconds')::numeric, 0), 100000000) end, 60),
                           0), 100000000)::integer;
  v_max_age   integer := least(greatest(coalesce(case when jsonb_typeof(v_params -> 'recording_max_age_seconds') = 'number'
                           then least(greatest((v_params ->> 'recording_max_age_seconds')::numeric, 0), 100000000) end, 604800),
                           0), 100000000)::integer;
  v_wgrace    integer := least(greatest(coalesce(case when jsonb_typeof(v_params -> 'worker_reaper_grace_seconds') = 'number'
                           then least(greatest((v_params ->> 'worker_reaper_grace_seconds')::numeric, 0), 100000000) end, 180),
                           0), 100000000)::integer;
  v_queues    jsonb := null;
  v_next      timestamptz := null;
  v_expired   boolean := null;
  v_ops       jsonb := null;
  v_profile   boolean := null;
  v_progress  boolean := null;
  v_r1        jsonb := null;
  v_rec_sweep boolean := null;
  v_reap      boolean := null;
  v_w_term    jsonb := null;
  v_w_reap    jsonb := null;
begin
  v_all := v_groups is null or jsonb_typeof(v_groups) <> 'array';

  -- ── queues: claim_job (0028) ─────────────────────────────────────────────────────────────
  if v_all or v_groups ? 'queues' then
    -- claim_job's WHERE, without the name: status in ('pending', 'delayed') and scheduled_at <= p_now.
    select coalesce(jsonb_agg(q.name order by q.name), '[]'::jsonb) into v_queues
      from (select distinct j.name
              from screening_v2.job_queue j
             where j.status in ('pending', 'delayed')
               and j.scheduled_at <= v_now) q;
    select min(j.scheduled_at) into v_next
      from screening_v2.job_queue j
     where j.status in ('pending', 'delayed')
       and j.scheduled_at > v_now
       and j.scheduled_at <= v_now + interval '1 hour';
    -- reclaim_expired_jobs' WHERE (status = 'active' and lease_expires_at is not null and
    -- lease_expires_at <= p_now), asked as "the earliest lease of an active job is due": the same
    -- answer, read as the first entry of the 0028 partial index (an EXISTS with a range here can be
    -- planned as a table scan that stops at the first match, which reads every row when none does).
    v_expired := coalesce((select min(j.lease_expires_at)
                             from screening_v2.job_queue j
                            where j.status = 'active'
                              and j.lease_expires_at is not null) <= v_now, false);
  end if;

  -- ── ashby ────────────────────────────────────────────────────────────────────────────────
  if v_all or v_groups ? 'ashby' then
    -- claim_ashby_operation (0152), its WHERE with o.operation_type = <the lane's type>; the API
    -- claims one lane per type (invite_delivery, scorecard_write, recommendation_tag).
    select jsonb_object_agg(t.op, exists (
             select 1
               from screening_v2.ashby_operations o
               join screening_v2.ashby_application_links l on l.id = o.application_link_id
              where o.provider = 'ashby'
                and o.state = 'pending'
                and o.scheduled_at <= v_now
                and l.terminal_state is null
                and not exists (select 1 from screening_v2.ashby_job_mappings mk
                                 where mk.id = l.job_mapping_id and mk.mapping_kind <> 'screening')
                and o.operation_type = t.op
                and (o.lease_expires_at is null or o.lease_expires_at <= v_now)
                and (
                  o.depends_on_operation_id is null
                  or exists (
                    select 1 from screening_v2.ashby_operations d
                     where d.id = o.depends_on_operation_id and d.state = 'succeeded'
                  )
                )
                and (
                  o.operation_type <> 'invite_delivery'
                  or (
                    exists (
                      select 1 from screening_v2.ashby_job_mappings m
                       where m.id = l.job_mapping_id and m.status = 'enabled'
                    )
                    and (
                      l.external_resume_file_handle is null
                      or exists (
                        select 1 from screening_v2.ashby_resume_ingestions i
                         where i.application_link_id = l.id and i.state = 'ready'
                      )
                    )
                  )
                )))
      into v_ops
      from (values ('invite_delivery'), ('scorecard_write'), ('recommendation_tag')) as t(op);

    -- claim_ashby_profile_due (0152), its WHERE with the constants the API passes
    -- (workflow-stores.ts): p_min_age_seconds 900, p_retry_seconds 21600, p_max_attempts 4.
    v_profile := exists (
      select 1
        from screening_v2.ashby_application_links l
        join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
             and m.status = 'enabled' and m.screening_mode = 'phone_primary'
             and m.mapping_kind = 'screening'
        join screening_v2.candidates c on c.id = l.candidate_id
       where l.provider = 'ashby' and l.terminal_state is null
         and l.lifecycle not in ('completed', 'cancelled')
         and l.intake_type <> 'r1_public_booking'
         and not coalesce(c.phone_valid, false) and c.ashby_phone_applied_at is null
         and l.profile_attempts < 4
         and (l.profile_checked_at is null
              or l.profile_checked_at <= v_now - make_interval(
                   secs => 21600 * power(2, greatest(l.profile_attempts - 1, 0))))
         and not exists (select 1 from screening_v2.data_subject_requests d
                          where d.candidate_id = c.id
                            and d.request_type in ('correct', 'restrict', 'delete')
                            and d.request_status in ('pending', 'in_progress', 'fulfilled'))
         and (
           (l.intake_type = 'resume_parsing' and l.external_resume_file_handle is not null
            and exists (select 1 from screening_v2.ashby_resume_ingestions i
                         where i.application_link_id = l.id and i.state = 'ready')
            and exists (select 1 from screening_v2.phone_engagements e
                         where e.application_link_id = l.id
                           and e.terminal_at is null and e.state = 'pending_prereqs'
                           and e.state_reason = 'phone_invalid'
                           and e.updated_at <= v_now - make_interval(secs => 900)))
           or
           (l.external_resume_file_handle is null
            and l.created_at <= v_now - make_interval(secs => 900)
            and not exists (select 1 from screening_v2.phone_engagements e
                             where e.application_link_id = l.id
                               and (e.terminal_at is not null or e.state <> 'pending_prereqs')))
           or
           (l.intake_type in ('resume_parsing', 'phone_parsing')
            and l.external_resume_file_handle is not null
            and exists (select 1 from screening_v2.ashby_resume_ingestions i
                         where i.application_link_id = l.id and i.state = 'failed_review'
                           and (i.failed_reason in ('scan_infected', 'parse_extract_failed',
                                                    'parse_no_output', 'parse_output_exceeded',
                                                    'no_extractable_fields')
                                or left(i.failed_reason, 6) = 'guard_')
                           and i.updated_at <= v_now - make_interval(secs => 900))
            and not exists (select 1 from screening_v2.phone_engagements e
                             where e.application_link_id = l.id
                               and (e.terminal_at is not null or e.state <> 'pending_prereqs')))
         ));

    -- claim_ashby_progress_due (0139): a covered link with no progress row (the seed, the API
    -- passes p_seed_limit SEED_PER_PASS = 500 > 0), or a covered progress row due now; and
    -- record_ashby_progress_run (0139), which the pass calls whenever a backfill is open: an open
    -- backfill that an empty pass would close (every covered row written since it began).
    v_progress := exists (
        select 1 from screening_v2.ashby_progress_covered_links() c
         where not exists (select 1 from screening_v2.ashby_application_progress p
                            where p.application_link_id = c.link_id))
      or exists (
        select 1 from screening_v2.ashby_application_progress p
          join screening_v2.ashby_progress_covered_links() c on c.link_id = p.application_link_id
         where p.next_check_at <= v_now)
      or exists (
        select 1
          from (select r.started_at from screening_v2.ashby_progress_runs r
                 where r.mode = 'backfill' and r.finished_at is null
                 order by r.started_at desc
                 limit 1) bf
         where not exists (
           select 1
             from screening_v2.ashby_application_progress p
             join screening_v2.ashby_progress_covered_links() c on c.link_id = p.application_link_id
            where p.updated_at <= bf.started_at));
  end if;

  -- ── r1 ───────────────────────────────────────────────────────────────────────────────────
  if v_all or v_groups ? 'r1' then
    v_r1 := jsonb_build_object(
      -- The runtime's own gate (runtime.ts r1Enabled): the singleton row's `enabled`.
      'enabled', coalesce((select s.enabled from screening_v2.r1_settings s where s.singleton limit 1), false),
      -- r1_apply_due_pending_rejects (0156): its selection. A window more than an hour overdue is
      -- dropped by the function (a write), so it is work too and is not filtered out here.
      'pending_rejects_due', exists (
        select 1 from screening_v2.interview_rounds r
         where r.status_write = 'pending_reject'
           and r.status_written_at is null
           and r.pending_reject_until <= v_now),
      -- r1_check_override_rate (0156), called by r1_apply_due_pending_rejects on every run with
      -- its defaults (window 20, threshold 10 %): it would switch auto-status off now.
      'override_check_due', exists (
        select 1 from screening_v2.r1_settings s
         where s.singleton and s.auto_status_enabled
           and (select count(*) > 0
                       and count(*) filter (where w.status_write = 'pending_reject_cancelled') * 100 > 10 * count(*)
                  from (select r.status_write
                          from screening_v2.interview_rounds r
                         where r.status_write in ('rejected', 'pending_reject_cancelled')
                           and coalesce(r.status_written_at, r.pending_reject_cancelled_at)
                                 > coalesce(s.override_window_reset_at, '-infinity'::timestamptz)
                         order by coalesce(r.status_written_at, r.pending_reject_cancelled_at) desc nulls last, r.id
                         limit 20) w)),
      -- The orphan lapse (lib/r1/orphan-lapse.ts): its read (an R1 browser session in a live status)
      -- and its first, cheapest test (last activity of started_at, waiting_at and updated_at older
      -- than the status's bound: created 900 s, waiting 1200 s, in_progress 3000 s; a row without
      -- started_at is never lapsed). A superset of what it lapses: the pass's further reads can
      -- still spare a row (newer turns, a staged session, a live worker job).
      'orphans_due', exists (
        select 1 from screening_v2.call_sessions s
         where s.interview_round_id is not null
           and s.mode = 'browser'
           and s.status in ('created', 'waiting', 'in_progress')
           and s.started_at is not null
           and greatest(s.started_at, s.waiting_at, s.updated_at)
                 < v_now - make_interval(secs => case s.status
                                                   when 'created' then 900
                                                   when 'waiting' then 1200
                                                   else 3000 end)));
  end if;

  -- ── recording ────────────────────────────────────────────────────────────────────────────
  if v_all or v_groups ? 'recording' then
    -- lib/recording/sweeper.ts, first pass: a terminal session whose recording is still being
    -- finalized, ended inside the (now - max age, now - grace) window.
    v_rec_sweep := exists (
        select 1 from screening_v2.call_sessions s
         where s.status in ('completed', 'failed', 'cancelled', 'expired')
           and s.recording_egress_id is not null
           and s.recording_object_key is null
           and s.recording_egress_status = 'active'
           and s.recording_finalize_exhausted_at is null
           and s.recording_deleted_at is null
           and s.recording_revoked_at is null
           and s.recording_quarantined = false
           and s.ended_at > v_now - make_interval(secs => v_max_age)
           and s.ended_at < v_now - make_interval(secs => v_grace))
      -- Its attempt-link pass: a worker-recorded attempt not yet ready whose session is already
      -- linked to that attempt's own egress id.
      or exists (
        select 1
          from screening_v2.phone_call_attempts a
          join screening_v2.call_sessions s on s.id = a.recording_session_id
         where a.recording_ready = false
           and a.recording_quarantined = false
           and a.recording_deleted_at is null
           and a.recording_object_key is not null
           and a.recording_session_id is not null
           and a.egress_id like 'EG_worker_%'
           and (a.egress_status is null or a.egress_status <> 'failed')
           and a.ended_at > v_now - make_interval(secs => v_max_age)
           and a.ended_at < v_now - make_interval(secs => v_grace)
           and a.egress_id = 'EG_worker_' || a.id::text
           and s.recording_object_key is not null
           and s.recording_provenance = 'worker_inband'
           and s.recording_deleted_at is null
           and s.recording_revoked_at is null
           and s.recording_quarantined = false
           and s.recording_egress_id = a.egress_id);
    -- reap_completed_jobs (0038): its victims' WHERE (status = 'completed' and completed_at is not
    -- null and completed_at < p_now - age), asked as "the oldest completed job is past retention":
    -- the same answer, read as the first entry of the 0181 partial index.
    v_reap := coalesce((select min(j.completed_at)
                          from screening_v2.job_queue j
                         where j.status = 'completed'
                           and j.completed_at is not null) < v_now - make_interval(secs => v_reap_age), false);
  end if;

  -- ── worker orchestration ─────────────────────────────────────────────────────────────────
  if v_all or v_groups ? 'worker' then
    -- list_terminal_session_leases (0083), per app.
    select coalesce(jsonb_agg(distinct l.app order by l.app), '[]'::jsonb) into v_w_term
      from screening_v2.voice_worker_leases l
      join screening_v2.call_sessions s on s.id = l.claimed_session_id
     where l.state in ('starting', 'ready', 'busy', 'draining')
       and s.status in ('completed', 'failed', 'cancelled', 'expired');
    -- list_reapable_voice_workers (0079), per app.
    select coalesce(jsonb_agg(distinct l.app order by l.app), '[]'::jsonb) into v_w_reap
      from screening_v2.voice_worker_leases l
     where l.state <> 'stopped'
       and coalesce(l.last_heartbeat_at, l.started_at, l.updated_at)
             <= v_now - (greatest(0, v_wgrace) * interval '1 second');
  end if;

  return jsonb_build_object(
    'v', 1,
    'at', v_now,
    'queues', v_queues,
    'next_job_at', v_next,
    'expired_job_leases', v_expired,
    'ashby_ops_due', v_ops,
    'ashby_profile_due', v_profile,
    'ashby_progress_due', v_progress,
    'r1', v_r1,
    'recording_sweep_due', v_rec_sweep,
    'completed_jobs_to_reap', v_reap,
    'worker_terminal_leases', v_w_term,
    'worker_reapable', v_w_reap,
    -- RESERVED: the phone keys (S5b) and the candidate-facts keys (S9).
    'phone', null,
    'facts_dirty', null,
    'impact_dirty', null);
end;
$$;

revoke all on function screening_v2.work_probe(timestamptz, jsonb) from public, anon, authenticated;
grant execute on function screening_v2.work_probe(timestamptz, jsonb) to service_role;

comment on function screening_v2.work_probe(timestamptz, jsonb) is
  '0192 (M045 S4): one read-only answer to "is there work, and for whom?" for the Ashby, R1, '
  'recording and worker-orchestration loops: booleans, timestamps, queue and Fly app names, each a '
  'copy of the WHERE of the claim or sweep it stands for, at p_now. STABLE, writes nothing, takes no '
  'row lock. phone, facts_dirty and impact_dirty are reserved (null). Service-role only.';

notify pgrst, 'reload schema';
