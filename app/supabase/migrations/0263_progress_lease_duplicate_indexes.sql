-- 0263: the Ashby progress check holds a row without rewriting its indexes, and five indexes that exist
-- twice are dropped.
--
-- 1. THE LEASE HAS ITS OWN COLUMN. A claim held a row by moving `next_check_at` to the end of the lease,
--    and the result moved it again. That column is indexed, so each check wrote the row and every index
--    entry twice; it was the largest writer of the database log. The impact facts watch the same column,
--    so every claim also marked the application for a recount although nothing had changed.
--    `leased_until` holds the lease now. It has no index and nothing watches it: a claim is a small write
--    in place and marks nothing.
--
--    What the functions answer stays the same (0139, 0141):
--      - a claim takes rows that are due and not held, `lease_until` is the end of the lease;
--      - a result is accepted only with the lease the row still has, and ends the lease;
--      - a nudge or a backfill during a read ends the lease, so that read is refused (`lease_lost`) and
--        the application is read again. The nudge now also does so when the lease has run out but the
--        read is still under way;
--      - a lease that ran out frees the row.
--    A row that is held still counts as due: in the overview for the seconds of a pass, and for the work
--    probe, which then allows a pass that finds nothing.
--    A read in flight while this runs is refused once and made again when its old lease has run out.
--
-- 2. FIVE INDEXES that repeat the index of a unique constraint, column for column: one on every spoken
--    turn, four on small tables. The constraints and their indexes stay.
--
-- No row is written. To undo: declare the four functions again as in 0139 and 0141, then drop the column;
-- create the indexes again as in 0001, 0007, 0012 and 0015.

-- Fail fast rather than queue behind a long transaction (as in 0109). LOCAL: this migration only.
set local lock_timeout = '10s';

-- The six tables this file alters, all at once or none (as in 0256). One after the other, a wait for the spoken
-- turns would hold up the turns of live calls, and deleting a candidate locks invites before grants, the other
-- way round. So: ask for all six without waiting, and if one is busy let go of those already taken (the inner
-- block rolls back) and try again. Nothing here waits while it holds a table.
do $$
begin
  for i in 1..200 loop
    begin
      lock table screening_v2.ashby_application_progress, screening_v2.transcript_turns,
                 screening_v2.candidate_invites, screening_v2.candidate_access_grants,
                 screening_v2.appeal_grants, screening_v2.retention_policies
        in access exclusive mode nowait;
      return;
    exception when lock_not_available then
      null;
    end;
    perform pg_sleep(0.05);
  end loop;
  raise exception '0263: a table stayed busy for 10 seconds; nothing was changed, run it again';
end;
$$;

alter table screening_v2.ashby_application_progress
  add column if not exists leased_until timestamptz;

comment on column screening_v2.ashby_application_progress.leased_until is
  'End of the lease of the pass that is reading this row, null when none is. No index and no trigger on '
  'purpose: a claim is then an update in place (0263). next_check_at says when the row is due.';

-- Room on each page for the update in place.
alter table screening_v2.ashby_application_progress set (fillfactor = 85);

create or replace function screening_v2.claim_ashby_progress_due(
  p_limit         integer,
  p_lease_seconds integer,
  p_seed_limit    integer,
  p_now           timestamptz
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_now    timestamptz := coalesce(p_now, now());
  v_limit  integer := least(greatest(coalesce(p_limit, 1), 1), 50);
  v_lease  integer := least(greatest(coalesce(p_lease_seconds, 180), 30), 3600);
  v_seed   integer := least(greatest(coalesce(p_seed_limit, 0), 0), 5000);
  v_seeded integer := 0;
  v_rows   jsonb;
begin
  if v_seed > 0 then
    -- Newest link first: each seeded row is due a millisecond before the
    -- next older one, all at or before p_now.
    insert into screening_v2.ashby_application_progress
      (application_link_id, next_check_at, created_at, updated_at)
    select s.link_id, v_now - make_interval(secs => (s.total - s.rn) / 1000.0), v_now, v_now
      from (
        select t.link_id,
               row_number() over (order by t.created_at desc, t.link_id) as rn,
               count(*) over () as total
          from (
            select c.link_id, c.created_at
              from screening_v2.ashby_progress_covered_links() c
             where not exists (
                 select 1 from screening_v2.ashby_application_progress p
                  where p.application_link_id = c.link_id)
             order by c.created_at desc, c.link_id
             limit v_seed
          ) t
      ) s
    on conflict (application_link_id) do nothing;
    get diagnostics v_seeded = row_count;
  end if;

  with due as (
    select p.id, p.next_check_at as due_at
      from screening_v2.ashby_application_progress p
      join screening_v2.ashby_progress_covered_links() c on c.link_id = p.application_link_id
     where p.next_check_at <= v_now
       and (p.leased_until is null or p.leased_until <= v_now)
     order by p.next_check_at, p.id
     limit v_limit
       for update of p skip locked
  ), claimed as (
    update screening_v2.ashby_application_progress p
       set leased_until = v_now + make_interval(secs => v_lease),
           attempts     = least(p.attempts + 1, 1000000)
      from due
     where p.id = due.id
    returning p.id, p.application_link_id, p.leased_until, p.attempts, p.status,
              p.current_stage_id, p.current_stage_entered_at, p.archived_at,
              p.ashby_updated_at, p.last_checked_at
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'progress_id',              c.id,
           'link_id',                  c.application_link_id,
           'application_id',           l.external_application_id,
           'lease_until',              c.leased_until,
           'attempts',                 c.attempts,
           'status',                   c.status,
           'current_stage_id',         c.current_stage_id,
           'current_stage_entered_at', c.current_stage_entered_at,
           'archived_at',              c.archived_at,
           'ashby_updated_at',         c.ashby_updated_at,
           'last_checked_at',          c.last_checked_at,
           'history_read_at',          (select max(i.last_seen_at)
                                          from screening_v2.ashby_application_stage_intervals i
                                         where i.application_link_id = c.application_link_id))
         order by d.due_at, c.id), '[]'::jsonb)
    into v_rows
    from claimed c
    join due d on d.id = c.id
    join screening_v2.ashby_application_links l on l.id = c.application_link_id;

  return jsonb_build_object(
    'seeded', v_seeded,
    'backfill_open', exists (select 1 from screening_v2.ashby_progress_runs r
                              where r.mode = 'backfill' and r.finished_at is null),
    'backfill_started_at', (select r.started_at from screening_v2.ashby_progress_runs r
                             where r.mode = 'backfill' and r.finished_at is null
                             order by r.started_at desc limit 1),
    'claimed', v_rows);
end;
$$;

create or replace function screening_v2.record_ashby_application_progress(
  p_progress_id uuid,
  p_lease_until timestamptz,
  p_now         timestamptz,
  p_result      jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_now      timestamptz := coalesce(p_now, now());
  v_row      screening_v2.ashby_application_progress%rowtype;
  v_outcome  text := p_result->>'outcome';
  v_app      jsonb := p_result->'application';
  v_history  jsonb := p_result->'history';
  v_reason   jsonb := p_result->'reason';
  v_stages   jsonb := coalesce(p_result->'stages', '[]'::jsonb);
  v_next     timestamptz;
  v_changed  boolean := false;
  v_n        integer := 0;
  v_moved    integer := 0;
  v_gone     integer := 0;
  v_stage_n  integer := 0;
  r          record;
begin
  if p_progress_id is null or p_lease_until is null or p_result is null or jsonb_typeof(p_result) <> 'object' then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if v_outcome is null or v_outcome not in ('ok', 'error', 'gone', 'deferred') then
    return jsonb_build_object('status', 'invalid_outcome');
  end if;
  if v_outcome in ('error', 'gone')
     and (p_result->>'error_code' is null or p_result->>'error_code' !~ '^[a-z0-9_.:-]{1,64}$') then
    return jsonb_build_object('status', 'invalid_error_code');
  end if;
  if v_outcome = 'ok' and (v_app is null or jsonb_typeof(v_app) <> 'object') then
    return jsonb_build_object('status', 'invalid_application');
  end if;
  if v_outcome = 'ok' and v_app->>'status' is not null
     and v_app->>'status' not in ('Active', 'Hired', 'Archived', 'Lead') then
    return jsonb_build_object('status', 'invalid_application');
  end if;
  if v_history is not null and jsonb_typeof(v_history) = 'null' then
    v_history := null;
  end if;
  if v_history is not null and (jsonb_typeof(v_history) <> 'array' or jsonb_array_length(v_history) > 2000) then
    return jsonb_build_object('status', 'invalid_history');
  end if;
  if jsonb_typeof(v_stages) <> 'array' or jsonb_array_length(v_stages) > 200 then
    return jsonb_build_object('status', 'invalid_stages');
  end if;
  if exists (
    select 1 from jsonb_to_recordset(v_stages) as x(default_milestone text)
     where x.default_milestone is not null
       and x.default_milestone not in ('christy','r1','r2','r3','r4','r5','reference','offer','hired','archived','other')
  ) then
    return jsonb_build_object('status', 'invalid_stages');
  end if;
  if v_outcome <> 'gone' then
    v_next := (p_result->>'next_check_at')::timestamptz;
    if v_next is null then
      return jsonb_build_object('status', 'invalid_next_check');
    end if;
  else
    v_next := 'infinity'::timestamptz;
  end if;

  -- The lease, under the row lock: a stale read writes nothing.
  select * into v_row from screening_v2.ashby_application_progress where id = p_progress_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_row.leased_until is distinct from p_lease_until then
    return jsonb_build_object('status', 'lease_lost');
  end if;

  if v_outcome = 'deferred' then
    update screening_v2.ashby_application_progress set
        next_check_at = v_next,
        leased_until  = null,
        attempts      = greatest(attempts - 1, 0)
     where id = p_progress_id;
    return jsonb_build_object('status', 'ok', 'changed', false);
  end if;

  if v_outcome in ('error', 'gone') then
    update screening_v2.ashby_application_progress set
        check_error_code = p_result->>'error_code',
        next_check_at    = v_next,
        leased_until     = null,
        attempts         = case when v_outcome = 'gone' then 0 else attempts end,
        updated_at       = greatest(v_now, created_at)
     where id = p_progress_id;
    return jsonb_build_object('status', 'ok', 'changed', false);
  end if;

  -- ── The archive reason (Ashby's catalogue entry, never per-candidate text) ──
  if v_reason is not null and jsonb_typeof(v_reason) = 'object' and v_reason->>'reason_id' is not null then
    insert into screening_v2.ashby_archive_reasons as a
      (reason_id, text, reason_type, is_archived, first_seen_at, last_seen_at)
    values
      (v_reason->>'reason_id', v_reason->>'text', v_reason->>'reason_type',
       (v_reason->>'is_archived')::boolean, v_now, v_now)
    on conflict (reason_id) do update set
        text         = coalesce(excluded.text, a.text),
        reason_type  = coalesce(excluded.reason_type, a.reason_type),
        is_archived  = coalesce(excluded.is_archived, a.is_archived),
        last_seen_at = greatest(v_now, a.first_seen_at);
  end if;

  -- ── Stages the catalogue knows only from history ─────────────────────────
  for r in
    select * from jsonb_to_recordset(v_stages) as x(
      stage_id text, interview_plan_id text, title text, stage_type text,
      order_in_plan integer, stage_group_id text, default_milestone text)
  loop
    insert into screening_v2.ashby_stage_catalog as c
      (stage_id, interview_plan_id, title, stage_type, order_in_plan, stage_group_id,
       milestone, milestone_source, milestone_set_at, source, first_seen_at, last_seen_at, updated_at)
    values
      (r.stage_id, r.interview_plan_id, r.title, r.stage_type, r.order_in_plan, r.stage_group_id,
       r.default_milestone,
       case when r.default_milestone is not null then 'default' end,
       case when r.default_milestone is not null then v_now end,
       'history', v_now, v_now, v_now)
    on conflict (stage_id) do update set
        interview_plan_id = coalesce(c.interview_plan_id, excluded.interview_plan_id),
        title             = coalesce(c.title, excluded.title),
        stage_type        = coalesce(c.stage_type, excluded.stage_type),
        order_in_plan     = coalesce(c.order_in_plan, excluded.order_in_plan),
        stage_group_id    = coalesce(c.stage_group_id, excluded.stage_group_id),
        milestone         = case when c.milestone is null and c.milestone_source is distinct from 'admin'
                                 then excluded.milestone else c.milestone end,
        milestone_source  = case when c.milestone is null and c.milestone_source is distinct from 'admin'
                                 then excluded.milestone_source else c.milestone_source end,
        milestone_set_at  = case when c.milestone is null and c.milestone_source is distinct from 'admin'
                                 then excluded.milestone_set_at else c.milestone_set_at end,
        last_seen_at      = greatest(v_now, c.first_seen_at),
        updated_at        = v_now
      where c.source = 'history';
    get diagnostics v_n = row_count;
    v_stage_n := v_stage_n + v_n;
  end loop;

  -- ── The history: upsert on Ashby's id, mark the rows it no longer returns ──
  if v_history is not null then
    -- What the impact page would count differently: a new row, a row back
    -- from gone, or a row whose stage, times, position or mover changed.
    select count(*) into v_n
      from jsonb_to_recordset(v_history) as x(
             history_id text, stage_id text, entered_at timestamptz, left_at timestamptz,
             stage_number integer, moved_by_person boolean)
      left join screening_v2.ashby_application_stage_intervals i
             on i.history_id = x.history_id and i.application_link_id = v_row.application_link_id
     where i.id is null
        or i.gone_at is not null
        or (i.stage_id, i.entered_at, i.left_at, i.stage_number, i.moved_by_person)
           is distinct from (x.stage_id, x.entered_at, x.left_at, x.stage_number, x.moved_by_person);
    v_moved := v_n;

    insert into screening_v2.ashby_application_stage_intervals as i
      (application_link_id, history_id, stage_id, stage_title_seen, entered_at, left_at,
       stage_number, moved_by_person, first_seen_at, last_seen_at)
    select v_row.application_link_id, x.history_id, x.stage_id, x.title, x.entered_at, x.left_at,
           x.stage_number, x.moved_by_person, v_now, v_now
      from jsonb_to_recordset(v_history) as x(
             history_id text, stage_id text, title text, entered_at timestamptz, left_at timestamptz,
             stage_number integer, moved_by_person boolean)
    on conflict (history_id) do update set
        stage_id         = excluded.stage_id,
        stage_title_seen = coalesce(excluded.stage_title_seen, i.stage_title_seen),
        entered_at       = excluded.entered_at,
        left_at          = excluded.left_at,
        stage_number     = excluded.stage_number,
        moved_by_person  = excluded.moved_by_person,
        last_seen_at     = greatest(v_now, i.first_seen_at),
        gone_at          = null
      where i.application_link_id = excluded.application_link_id;

    -- Edited in Ashby: a stored row this read did not return. Never deleted.
    update screening_v2.ashby_application_stage_intervals i
       set gone_at = greatest(v_now, i.first_seen_at)
     where i.application_link_id = v_row.application_link_id
       and i.gone_at is null
       and not exists (
         select 1 from jsonb_to_recordset(v_history) as x(history_id text)
          where x.history_id = i.history_id);
    get diagnostics v_gone = row_count;
  end if;

  v_changed := v_moved > 0 or v_gone > 0
    or (v_row.status, v_row.current_stage_id, v_row.current_job_id, v_row.archive_reason_id,
        v_row.archive_reason_type, v_row.archived_at, v_row.current_stage_entered_at)
       is distinct from
       (v_app->>'status', v_app->>'current_stage_id', v_app->>'current_job_id', v_app->>'archive_reason_id',
        v_app->>'archive_reason_type', (v_app->>'archived_at')::timestamptz,
        (v_app->>'current_stage_entered_at')::timestamptz);

  update screening_v2.ashby_application_progress set
      status                   = v_app->>'status',
      current_stage_id         = v_app->>'current_stage_id',
      current_stage_entered_at = (v_app->>'current_stage_entered_at')::timestamptz,
      current_job_id           = v_app->>'current_job_id',
      archive_reason_id        = v_app->>'archive_reason_id',
      archive_reason_type      = v_app->>'archive_reason_type',
      archived_at              = (v_app->>'archived_at')::timestamptz,
      ashby_updated_at         = (v_app->>'ashby_updated_at')::timestamptz,
      last_checked_at          = v_now,
      next_check_at            = v_next,
      leased_until             = null,
      check_error_code         = null,
      attempts                 = 0,
      updated_at               = greatest(v_now, created_at)
   where id = p_progress_id;

  return jsonb_build_object('status', 'ok', 'changed', v_changed,
                            'intervals_changed', v_moved, 'intervals_gone', v_gone,
                            'stages_written', v_stage_n);
end;
$$;

create or replace function screening_v2.start_ashby_progress_backfill(p_actor_id uuid, p_now timestamptz)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_now    timestamptz := coalesce(p_now, now());
  v_open   screening_v2.ashby_progress_runs%rowtype;
  v_seeded integer := 0;
  v_marked integer := 0;
  v_links  integer := 0;
  v_run    uuid;
begin
  if p_actor_id is null then
    return jsonb_build_object('status', 'actor_required');
  end if;

  -- One backfill at a time: a transaction-scoped advisory lock serialises two
  -- admins' clicks, so the second sees the first's open run.
  perform pg_advisory_xact_lock(hashtext('screening_v2.ashby_progress_backfill'));
  select * into v_open
    from screening_v2.ashby_progress_runs
   where mode = 'backfill' and finished_at is null
   order by started_at desc
   limit 1;
  if found then
    return jsonb_build_object('status', 'already_running', 'run_id', v_open.id, 'started_at', v_open.started_at);
  end if;

  insert into screening_v2.ashby_application_progress
    (application_link_id, next_check_at, created_at, updated_at)
  select c.link_id, v_now, v_now, v_now
    from screening_v2.ashby_progress_covered_links() c
   where not exists (
       select 1 from screening_v2.ashby_application_progress p
        where p.application_link_id = c.link_id)
  on conflict (application_link_id) do nothing;
  get diagnostics v_seeded = row_count;

  with covered as (
    select p.id, row_number() over (order by c.created_at desc, c.link_id) as rn, count(*) over () as total
      from screening_v2.ashby_application_progress p
      join screening_v2.ashby_progress_covered_links() c on c.link_id = p.application_link_id
  )
  update screening_v2.ashby_application_progress p
     set next_check_at = v_now - make_interval(secs => (c.total - c.rn) / 1000.0),
         leased_until  = null
    from covered c
   where p.id = c.id;
  get diagnostics v_marked = row_count;
  v_links := v_marked;

  insert into screening_v2.ashby_progress_runs (started_at, finished_at, checked, changed, errors_by_code, mode)
  values (v_now, case when v_links = 0 then v_now end, 0, 0, '{}'::jsonb, 'backfill')
  returning id into v_run;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    (p_actor_id, 'recruiter', 'resource_update', 'ashby_progress', 'backfill', 'success',
     jsonb_build_object('resource', 'ashby_progress_backfill', 'run_id', v_run,
                        'links', v_links, 'seeded', v_seeded, 'marked', v_marked));

  return jsonb_build_object('status', 'started', 'run_id', v_run, 'started_at', v_now,
                            'links', v_links, 'seeded', v_seeded, 'marked', v_marked);
end;
$$;

create or replace function screening_v2.nudge_ashby_application_progress(
  p_external_application_id text,
  p_now                     timestamptz
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_now  timestamptz := coalesce(p_now, now());
  v_link uuid;
  v_had  boolean;
  v_n    integer := 0;
begin
  if p_external_application_id is null or length(p_external_application_id) not between 1 and 256 then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  -- The link, on its unique key. None: HELLO never imported this application.
  select l.id into v_link
    from screening_v2.ashby_application_links l
   where l.provider = 'ashby' and l.external_application_id = p_external_application_id;
  if not found then
    return jsonb_build_object('status', 'not_imported');
  end if;

  -- S3's coverage rule, only for a link that exists.
  if not exists (select 1 from screening_v2.ashby_progress_covered_links() c where c.link_id = v_link) then
    return jsonb_build_object('status', 'not_covered');
  end if;

  -- Whether the row existed, for the answer only: a claim seeding the same
  -- link at this instant changes the word, never the write.
  v_had := exists (select 1 from screening_v2.ashby_application_progress p where p.application_link_id = v_link);

  -- The one write: due now, never later than it already was. A row that is being read loses its lease,
  -- so the read in flight, which may predate the move, is refused and the next pass reads it again.
  insert into screening_v2.ashby_application_progress as p
    (application_link_id, next_check_at, created_at, updated_at)
  values (v_link, v_now, v_now, v_now)
  on conflict (application_link_id) do update
     set next_check_at = least(p.next_check_at, excluded.next_check_at),
         leased_until  = null
   where p.next_check_at > excluded.next_check_at
      or p.leased_until is not null;
  get diagnostics v_n = row_count;

  return jsonb_build_object('status',
    case when v_n = 0 then 'already_due' when v_had then 'marked' else 'created' end);
end;
$$;

comment on function screening_v2.claim_ashby_progress_due(integer, integer, integer, timestamptz) is
  '0263 (0139 with a lease column): seeds a progress row (due now) for up to p_seed_limit imported Ashby links '
  'that have none, newest first, then claims up to 50 due rows that nobody holds FOR UPDATE SKIP LOCKED in '
  'next_check_at order, setting leased_until to the lease end and counting the claim in attempts. Only the links '
  'ashby_progress_covered_links() admits (never one a data-subject erasure ended, before or after it was '
  'terminal, or one whose candidate has a restriction or erasure request). Answers the seeded count, when the '
  'open backfill began, and per row the ids, the lease and the stored state. Service-role only.';

comment on function screening_v2.nudge_ashby_application_progress(text, timestamptz) is
  '0263 (0141 with a lease column): a stage-change webhook for an imported Ashby application marks its progress '
  'row due now (created if missing, as the claim seeds one), so the progress worker reads it on its next pass. '
  'next_check_at only ever moves earlier; a lease on the row ends, and nothing else on it changes. Only links '
  'ashby_progress_covered_links() admits; an application HELLO never imported writes nothing. Answers a status '
  'code only: marked, created, already_due, not_imported, not_covered or invalid_request. Service-role only.';

-- DOUBLE-INDEX SANCTION: each repeats the index of a UNIQUE constraint on the same columns in the same order.
-- scripts/migrate-rollback.test.mjs works that out from the earlier migrations and refuses the drop without it.
drop index if exists screening_v2.idx_v2_turns_session;
drop index if exists screening_v2.idx_v2_grants_digest;
drop index if exists screening_v2.idx_v2_invites_digest;
drop index if exists screening_v2.idx_v2_appeal_grants_digest;
drop index if exists screening_v2.idx_v2_retention_category;

notify pgrst, 'reload schema';
