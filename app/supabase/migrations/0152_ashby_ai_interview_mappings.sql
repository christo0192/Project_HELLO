-- 0152 (AI Interview job mappings). Ashby Live Jobs gets a toggle "AI Screening | AI Interview"
-- (owner, 2026-12-01). An AI Interview mapping is a job mapping with NO role (agent), NO stages,
-- no feedback form and no interview id, live (enabled) as soon as it is added. It exists only so
-- that candidates with an application on that job can book the R1 interview with Lexy on the
-- public page (which already accepts any live enabled mapping of the job). It must NEVER start
-- the screening flow: no import, resume ingestion, profile step, phone engagement, Christy call,
-- Ashby write-back or backlog import.
--
--   §1 ashby_job_mappings.mapping_kind ('screening' default, or 'r1_interview'); every existing
--      row is 'screening', so today's flow is unchanged.
--   §2 the shape of each kind (chk_ashby_job_mappings_kind_shape); role_id becomes nullable ONLY
--      behind that CHECK (a screening row still needs a role); the enabled-completeness CHECK is
--      relaxed ONLY for r1_interview (a screening row still needs both stages to be enabled).
--   §3 the kind never changes (trigger): switching means archive and add again (0109).
--   §4 defence in depth (the 0144 §3 pattern): BEFORE INSERT on phone_engagements,
--      ashby_resume_ingestions and ashby_operations refuses a row whose application link sits on
--      an r1_interview mapping. The public booking import writes none of the three (0144 §7 /
--      0151 §2: a link and a shell candidate only) and the R1 Meet flow writes none of them
--      either (its jobs are r1-meet queue jobs), so nothing legitimate is refused.
--   §5 the writer create_ashby_interview_mapping (enabled at once, audited like 0109's writers,
--      already_mapped when the job has a live mapping of either kind); set_ashby_mapping_status
--      checks stages for screening mappings only; upsert_ashby_job_mapping refuses to edit an
--      r1_interview row (wrong_kind).
--   §6 explicit `mapping_kind = 'screening'` in the screening functions that decide new work
--      (each lifted in full from its newest declaration with one marked hunk).
--   §90 privileges and comments.
--
-- NOT lifted, on purpose: the phone lane bodies (admit_phone_attempt, ensure_ashby_phone_engagement,
-- apply_ashby_candidate_profile) and the metrics views. The §4 guards make a phone engagement, a
-- resume ingestion and an Ashby operation of an r1_interview link impossible at the table level,
-- so ensure and apply raise (P0001, as they already do for a public booking import) and admit
-- has nothing to admit; the only links an r1_interview mapping can hold are public booking
-- imports, which 0144 already keeps out of every impact and funnel figure.
--
-- Forward-only and re-runnable: an added column with a constant default, guarded CHECK swaps
-- (drop if exists, add not valid, validate), `create or replace` functions, `drop trigger if
-- exists` + `create trigger`. Every existing row satisfies every new CHECK.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. The mapping kind.
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.ashby_job_mappings
  add column if not exists mapping_kind text not null default 'screening';
alter table screening_v2.ashby_job_mappings drop constraint if exists chk_ashby_job_mappings_mapping_kind;
alter table screening_v2.ashby_job_mappings add constraint chk_ashby_job_mappings_mapping_kind check (mapping_kind in ('screening', 'r1_interview')) not valid;
alter table screening_v2.ashby_job_mappings validate constraint chk_ashby_job_mappings_mapping_kind;

comment on column screening_v2.ashby_job_mappings.mapping_kind is
  '0152: screening (the default: the AI screening flow with a role, stages and Christy calls) or '
  'r1_interview (an AI Interview mapping: no role, no stages, live at once; it only lets '
  'candidates of the job book the R1 interview on the public page and never starts screening). '
  'Never changes after insert.';

-- ---------------------------------------------------------------------------------------------
-- §2. The shape of each kind; role_id nullable only for r1_interview; completeness relaxed only for it.
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.ashby_job_mappings drop constraint if exists chk_ashby_job_mappings_kind_shape;
alter table screening_v2.ashby_job_mappings add constraint chk_ashby_job_mappings_kind_shape check (
  (mapping_kind = 'screening' and role_id is not null)
  or (mapping_kind = 'r1_interview' and role_id is null
      and ai_screening_stage_id is null and ta_screening_stage_id is null
      and reference_check_stage_id is null and feedback_form_id is null and interview_id is null)
) not valid;
alter table screening_v2.ashby_job_mappings validate constraint chk_ashby_job_mappings_kind_shape;

-- AI-INTERVIEW-ROLE SANCTION: role_id stays NOT NULL for every screening row through
-- chk_ashby_job_mappings_kind_shape (added and validated just above); only an r1_interview row,
-- which this migration introduces, may have no role. The FK (on delete restrict) stays.
alter table screening_v2.ashby_job_mappings alter column role_id drop not null;

alter table screening_v2.ashby_job_mappings drop constraint if exists chk_ashby_job_mappings_enabled_completeness;
alter table screening_v2.ashby_job_mappings add constraint chk_ashby_job_mappings_enabled_completeness check (
  status <> 'enabled'
  or mapping_kind = 'r1_interview'
  or (ai_screening_stage_id is not null and ta_screening_stage_id is not null)
) not valid;
alter table screening_v2.ashby_job_mappings validate constraint chk_ashby_job_mappings_enabled_completeness;

-- ---------------------------------------------------------------------------------------------
-- §3. The kind never changes.
-- ---------------------------------------------------------------------------------------------
create or replace function screening_v2.reject_ashby_mapping_kind_change()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  raise exception 'ashby_job_mappings: the mapping kind of a job mapping never changes'
    using errcode = 'P0001';
  return new;
end;
$$;

drop trigger if exists trg_ashby_job_mappings_kind_locked on screening_v2.ashby_job_mappings;
create trigger trg_ashby_job_mappings_kind_locked
  before update of mapping_kind on screening_v2.ashby_job_mappings
  for each row
  when (old.mapping_kind is distinct from new.mapping_kind)
  execute function screening_v2.reject_ashby_mapping_kind_change();

-- ---------------------------------------------------------------------------------------------
-- §4. An AI interview mapping never gets screening work (insert guards).
-- ---------------------------------------------------------------------------------------------
-- BEFORE INSERT on the three tables that carry screening work. All three application_link_id
-- columns are NOT NULL (0029, 0042). SECURITY DEFINER so the lookup is not hidden by row level
-- security. A closed message: no id, no value.
create or replace function screening_v2.reject_r1_interview_mapping_work()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if exists (select 1
               from screening_v2.ashby_application_links l
               join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
              where l.id = new.application_link_id and m.mapping_kind = 'r1_interview') then
    raise exception 'r1_interview: an AI interview mapping never gets screening work'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_phone_engagements_r1_interview on screening_v2.phone_engagements;
create trigger trg_phone_engagements_r1_interview
  before insert on screening_v2.phone_engagements
  for each row execute function screening_v2.reject_r1_interview_mapping_work();
drop trigger if exists trg_ashby_resume_ingestions_r1_interview on screening_v2.ashby_resume_ingestions;
create trigger trg_ashby_resume_ingestions_r1_interview
  before insert on screening_v2.ashby_resume_ingestions
  for each row execute function screening_v2.reject_r1_interview_mapping_work();
drop trigger if exists trg_ashby_operations_r1_interview on screening_v2.ashby_operations;
create trigger trg_ashby_operations_r1_interview
  before insert on screening_v2.ashby_operations
  for each row execute function screening_v2.reject_r1_interview_mapping_work();

-- ---------------------------------------------------------------------------------------------
-- §5. The writer of an AI interview mapping.
-- ---------------------------------------------------------------------------------------------
-- Live immediately (owner choice): the row is inserted ENABLED with activation_at = now and
-- activation_epoch 1, as 0109's upsert does for an enabled create. No role, no stage, no form, no
-- interview id; screening_mode browser_primary (no phone arm can match it even before the §6
-- exclusions). Refused: actor_required, owner_required, invalid_external_job_id (1..256),
-- invalid_label (over 120), already_mapped (the job has a LIVE mapping of either kind; the partial
-- unique index uq_ashby_job_mappings_live_job decides a race the same way). Audited like 0109.
-- The API checks that the job is Open in Ashby before it calls this.
create or replace function screening_v2.create_ashby_interview_mapping(
  p_external_job_id text,
  p_label text,
  p_owner_id uuid,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_id uuid;
  v_now timestamptz := now();
begin
  if p_actor_id is null then return jsonb_build_object('status', 'actor_required'); end if;
  if p_owner_id is null then return jsonb_build_object('status', 'owner_required'); end if;
  if p_external_job_id is null or length(p_external_job_id) not between 1 and 256 then
    return jsonb_build_object('status', 'invalid_external_job_id');
  end if;
  if p_label is not null and length(p_label) > 120 then
    return jsonb_build_object('status', 'invalid_label');
  end if;
  if exists (select 1 from screening_v2.ashby_job_mappings m
              where m.provider = 'ashby' and m.external_job_id = p_external_job_id and m.archived_at is null) then
    return jsonb_build_object('status', 'already_mapped');
  end if;
  begin
    insert into screening_v2.ashby_job_mappings (
      provider, external_job_id, role_id, ai_screening_stage_id, ta_screening_stage_id,
      feedback_form_id, interview_id, attribution_user_id, owner_id, delivery_mode, invite_ttl_hours,
      status, label, activation_at, activation_epoch, screening_mode, mapping_kind)
    values (
      'ashby', p_external_job_id, null, null, null,
      null, null, null, p_owner_id, 'manual', 24,
      'enabled', p_label, v_now, 1, 'browser_primary', 'r1_interview')
    returning id into v_id;
  exception when unique_violation then
    return jsonb_build_object('status', 'already_mapped');
  end;
  insert into screening_v2.audit_events(actor_id, actor_type, action, target_type, target_id, result, metadata)
    values (p_actor_id, 'recruiter', 'ashby_mapping_update', 'ashby_job_mapping', v_id::text, 'success',
            jsonb_build_object('mapping_id', v_id, 'status', 'enabled', 'created', true, 'mapping_kind', 'r1_interview',
                               'forced_full_resync', false, 'activation_epoch', 1));
  return jsonb_build_object('status', 'ok', 'id', v_id, 'created', true);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §6. The screening functions exclude an AI interview mapping explicitly.
-- ---------------------------------------------------------------------------------------------
-- Each lifted IN FULL from its newest declaration (named above it), byte-identical except ONE
-- marked hunk (0152 M-AIINT). Signatures, volatility, security, search_path and grants unchanged.

-- claim_ashby_profile_due: lifted from 0144_r1_meet_public_import.sql (its newest declaration).
create or replace function screening_v2.claim_ashby_profile_due(
  p_limit           integer,
  p_min_age_seconds integer,
  p_retry_seconds   integer,
  p_max_attempts    integer,
  p_now             timestamptz
)
returns table (application_link_id uuid)
language sql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
  with due as (
    select l.id
      from screening_v2.ashby_application_links l
      join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
           and m.status = 'enabled' and m.screening_mode = 'phone_primary'
           -- ▼ 0152 M-AIINT an AI interview mapping is never profiled
           and m.mapping_kind = 'screening'
           -- ▲ 0152 M-AIINT an AI interview mapping is never profiled
      join screening_v2.candidates c on c.id = l.candidate_id
     where l.provider = 'ashby' and l.terminal_state is null
       and l.lifecycle not in ('completed', 'cancelled')
       -- ▼ 0144 M035-S12-a a public booking import is never profiled
       and l.intake_type <> 'r1_public_booking'
       -- ▲ 0144 M035-S12-a a public booking import is never profiled
       and not coalesce(c.phone_valid, false) and c.ashby_phone_applied_at is null
       and l.profile_attempts < p_max_attempts
       and (l.profile_checked_at is null
            or l.profile_checked_at <= p_now - make_interval(
                 secs => p_retry_seconds * power(2, greatest(l.profile_attempts - 1, 0))))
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
                         and e.updated_at <= p_now - make_interval(secs => p_min_age_seconds)))
         or
         (l.external_resume_file_handle is null
          and l.created_at <= p_now - make_interval(secs => p_min_age_seconds)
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
                         and i.updated_at <= p_now - make_interval(secs => p_min_age_seconds))
          and not exists (select 1 from screening_v2.phone_engagements e
                           where e.application_link_id = l.id
                             and (e.terminal_at is not null or e.state <> 'pending_prereqs')))
       )
     order by l.profile_checked_at nulls first, l.created_at
     limit least(greatest(p_limit, 1), 50)
     for update of l skip locked
  )
  update screening_v2.ashby_application_links l
     set profile_checked_at = p_now, profile_attempts = l.profile_attempts + 1
    from due
   where l.id = due.id
  returning l.id;
$$;

-- create_ashby_snapshot_preview: lifted from 0106_ashby_activation_fence_and_snapshot_import.sql (its newest declaration).
create or replace function screening_v2.create_ashby_snapshot_preview(
  p_mapping_id uuid, p_external_job_id text, p_stage_id text,
  p_config_version integer, p_activation_epoch bigint, p_actor_id uuid,
  p_snapshot jsonb, p_expected_count integer, p_expires_at timestamptz
) returns jsonb language plpgsql security definer
set search_path = pg_catalog, screening_v2 as $$
declare v_id uuid; v_item jsonb; v_seen text[] := '{}'; v_app text; v_job text; v_stage text;
begin
  if p_mapping_id is null or p_actor_id is null or p_snapshot is null
     or jsonb_typeof(p_snapshot) <> 'array' or p_expected_count is null
     or p_expected_count < 0 or p_expected_count > 500
     or jsonb_array_length(p_snapshot) <> p_expected_count
     or p_expires_at is null or p_expires_at <= now()
     or p_external_job_id is null or p_stage_id is null then
    return jsonb_build_object('status','invalid_preview');
  end if;
  if not exists (select 1 from screening_v2.ashby_job_mappings m where m.id = p_mapping_id and m.provider = 'ashby'
                 and m.status = 'enabled' and m.external_job_id = p_external_job_id
                 -- ▼ 0152 M-AIINT no backlog import for an AI interview mapping
                 and m.mapping_kind = 'screening'
                 -- ▲ 0152 M-AIINT no backlog import for an AI interview mapping
                 and m.ai_screening_stage_id = p_stage_id and m.config_version = p_config_version
                 and m.activation_epoch = p_activation_epoch) then
    return jsonb_build_object('status','mapping_changed');
  end if;
  for v_item in select value from jsonb_array_elements(p_snapshot) loop
    v_app := v_item->>'applicationId'; v_job := v_item->>'jobId'; v_stage := v_item->>'stageId';
    if v_app is null or length(v_app) < 1 or length(v_app) > 256
       or v_job is distinct from p_external_job_id or v_stage is distinct from p_stage_id
       or v_app = any(v_seen) then return jsonb_build_object('status','invalid_snapshot'); end if;
    v_seen := array_append(v_seen, v_app);
  end loop;
  insert into screening_v2.ashby_mapping_snapshot_imports
    (mapping_id, external_job_id, stage_id, config_version, activation_epoch, actor_id, snapshot, expected_count, expires_at)
  values (p_mapping_id, p_external_job_id, p_stage_id, p_config_version, p_activation_epoch, p_actor_id, p_snapshot, p_expected_count, p_expires_at)
  returning id into v_id;
  return jsonb_build_object('status','ok','run_id',v_id,'expected_count',p_expected_count,'expires_at',p_expires_at);
end; $$;

-- confirm_ashby_snapshot_import: lifted from 0106_ashby_activation_fence_and_snapshot_import.sql (its newest declaration).
create or replace function screening_v2.confirm_ashby_snapshot_import(
  p_run_id uuid, p_mapping_id uuid, p_expected_count integer, p_actor_id uuid
) returns jsonb language plpgsql security definer
set search_path = pg_catalog, screening_v2 as $$
declare r screening_v2.ashby_mapping_snapshot_imports%rowtype; m screening_v2.ashby_job_mappings%rowtype;
  v_item jsonb; v_app text; v_stage text; v_dedup text; v_status text; v_queued integer := 0; v_receipt uuid; v_job_id uuid;
  v_payload jsonb; v_now timestamptz := now();
begin
  if p_run_id is null or p_actor_id is null then return jsonb_build_object('status','invalid_confirmation'); end if;
  select * into r from screening_v2.ashby_mapping_snapshot_imports where id = p_run_id for update;
  if not found then return jsonb_build_object('status','not_found'); end if;
  if r.actor_id is distinct from p_actor_id then return jsonb_build_object('status','actor_mismatch'); end if;
  if r.status = 'queued' then return jsonb_build_object('status','already_confirmed','run_id',r.id,'queued_count',r.queued_count); end if;
  if r.status <> 'preview' then return jsonb_build_object('status',r.status); end if;
  if r.expires_at <= v_now then update screening_v2.ashby_mapping_snapshot_imports set status='expired' where id=r.id; return jsonb_build_object('status','expired'); end if;
  if p_mapping_id is distinct from r.mapping_id then return jsonb_build_object('status','mapping_changed'); end if;
  if p_expected_count is distinct from r.expected_count then return jsonb_build_object('status','count_mismatch'); end if;
  select * into m from screening_v2.ashby_job_mappings where id=r.mapping_id for update;
  if not found or m.status <> 'enabled' or m.external_job_id is distinct from r.external_job_id
     -- ▼ 0152 M-AIINT no backlog import for an AI interview mapping
     or m.mapping_kind <> 'screening'
     -- ▲ 0152 M-AIINT no backlog import for an AI interview mapping
     or m.ai_screening_stage_id is distinct from r.stage_id or m.config_version <> r.config_version
     or m.activation_epoch <> r.activation_epoch then return jsonb_build_object('status','mapping_changed'); end if;
  for v_item in select value from jsonb_array_elements(r.snapshot) loop
    v_app := v_item->>'applicationId'; v_stage := v_item->>'stageId';
    -- Same bounded stageDedupId identity as webhook/reconciliation producers.
    v_dedup := left('stage:' || v_app || ':' || v_stage, 256);
    insert into screening_v2.ashby_event_receipts(provider, webhook_action_id, action, metadata)
      values ('ashby', v_dedup, 'candidateStageChange', jsonb_build_object('source','explicit_backlog','run_id',r.id,'mapping_id',r.mapping_id))
      on conflict (provider, webhook_action_id, action) do nothing;
    select id, status into v_receipt, v_status from screening_v2.ashby_event_receipts
      where provider='ashby' and webhook_action_id=v_dedup and action='candidateStageChange';
    -- A processed receipt proves only that a previous signal handed off (or
    -- conditionally skipped); it does not prove an import materialized. A
    -- confirmed snapshot reopens that handoff, including when its old queue
    -- job has completed. The worker must still recheck mapping and snapshot.
    if v_status = 'processed' then
      update screening_v2.ashby_event_receipts set status='received', processed_at=null
        where id=v_receipt and status='processed';
    end if;
    v_payload := jsonb_build_object('provider','ashby','webhookActionId',v_dedup,'action','candidateStageChange',
                                    'externalApplicationId',v_app,'source','explicit_backlog','explicitImportRunId',r.id);
    if not exists (select 1 from screening_v2.job_queue where dedup_key = 'ashby:signal:candidateStageChange:' || v_dedup and status in ('pending','active','delayed')) then
      v_job_id := null;
      begin
        insert into screening_v2.job_queue(name,payload,status,dedup_key,attempts,max_attempts,priority,scheduled_at,created_at)
        values ('ashby.signal',v_payload,'pending','ashby:signal:candidateStageChange:' || v_dedup,0,5,0,v_now,v_now)
        returning id into v_job_id;
      exception when unique_violation then v_job_id := null; end;
      if v_job_id is not null then v_queued := v_queued + 1; end if;
    end if;
  end loop;
  update screening_v2.ashby_mapping_snapshot_imports set status='queued', confirmed_at=v_now, confirmed_actor_id=p_actor_id, queued_count=v_queued where id=r.id;
  insert into screening_v2.audit_events(actor_id,actor_type,action,target_type,target_id,result,metadata)
    values(p_actor_id,'recruiter','ashby_mapping_update','ashby_mapping_snapshot_import',r.id::text,'success',
           jsonb_build_object('mapping_id',r.mapping_id,'action','snapshot_confirm','count',r.expected_count));
  return jsonb_build_object('status','ok','run_id',r.id,'queued_count',v_queued);
end; $$;

-- authorize_ashby_snapshot_entry: lifted from 0106_ashby_activation_fence_and_snapshot_import.sql (its newest declaration).
create or replace function screening_v2.authorize_ashby_snapshot_entry(
  p_run_id uuid, p_application_id text, p_job_id text, p_stage_id text
) returns jsonb language plpgsql security definer
set search_path = pg_catalog, screening_v2 as $$
declare r screening_v2.ashby_mapping_snapshot_imports%rowtype; m screening_v2.ashby_job_mappings%rowtype;
begin
  select * into r from screening_v2.ashby_mapping_snapshot_imports where id=p_run_id;
  if not found or r.status <> 'queued' then return jsonb_build_object('authorized',false); end if;
  select * into m from screening_v2.ashby_job_mappings where id=r.mapping_id;
  if not found or m.status <> 'enabled' or m.config_version <> r.config_version or m.activation_epoch <> r.activation_epoch
     -- ▼ 0152 M-AIINT no backlog import for an AI interview mapping
     or m.mapping_kind <> 'screening'
     -- ▲ 0152 M-AIINT no backlog import for an AI interview mapping
     or m.external_job_id <> p_job_id or m.ai_screening_stage_id <> p_stage_id then return jsonb_build_object('authorized',false); end if;
  return jsonb_build_object('authorized', exists (select 1 from jsonb_array_elements(r.snapshot) x
    where x->>'applicationId'=p_application_id and x->>'jobId'=p_job_id and x->>'stageId'=p_stage_id));
end; $$;

-- authorize_ashby_snapshot_application: lifted from 0106_ashby_activation_fence_and_snapshot_import.sql (its newest declaration).
create or replace function screening_v2.authorize_ashby_snapshot_application(
  p_application_id text, p_job_id text, p_stage_id text
) returns jsonb language plpgsql security definer
set search_path = pg_catalog, screening_v2 as $$
begin
  return jsonb_build_object('authorized', exists (
    select 1 from screening_v2.ashby_mapping_snapshot_imports r
    join screening_v2.ashby_job_mappings m on m.id = r.mapping_id
    cross join lateral jsonb_array_elements(r.snapshot) x
    where r.status = 'queued' and m.status = 'enabled'
      -- ▼ 0152 M-AIINT no backlog import for an AI interview mapping
      and m.mapping_kind = 'screening'
      -- ▲ 0152 M-AIINT no backlog import for an AI interview mapping
      and m.config_version = r.config_version and m.activation_epoch = r.activation_epoch
      and m.external_job_id = p_job_id and m.ai_screening_stage_id = p_stage_id
      and x->>'applicationId' = p_application_id
      and x->>'jobId' = p_job_id and x->>'stageId' = p_stage_id));
end; $$;

-- claim_ashby_operation: lifted from 0134_ashby_recommendation_tags.sql (its newest declaration).
create or replace function screening_v2.claim_ashby_operation(
  p_operation_type text,
  p_owner          text,
  p_lease_seconds  integer,
  p_now            timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_op    screening_v2.ashby_operations%rowtype;
  v_lease integer := least(greatest(coalesce(p_lease_seconds, 30), 1), 900);
  v_token uuid := gen_random_uuid();
begin
  if p_operation_type is not null
     and p_operation_type not in ('invite_delivery','scorecard_write','stage_move','recommendation_tag') then
    return jsonb_build_object('status', 'invalid_operation_type');
  end if;

  select o.* into v_op
    from screening_v2.ashby_operations o
    join screening_v2.ashby_application_links l on l.id = o.application_link_id
   where o.provider = 'ashby'
     and o.state = 'pending'
     and o.scheduled_at <= p_now
     and l.terminal_state is null
     -- ▼ 0152 M-AIINT no write-back for a link of an AI interview mapping
     and not exists (select 1 from screening_v2.ashby_job_mappings mk
                      where mk.id = l.job_mapping_id and mk.mapping_kind <> 'screening')
     -- ▲ 0152 M-AIINT no write-back for a link of an AI interview mapping
     and (p_operation_type is null or o.operation_type = p_operation_type)
     and (o.lease_expires_at is null or o.lease_expires_at <= p_now)
     and (
       o.depends_on_operation_id is null
       or exists (
         select 1 from screening_v2.ashby_operations d
          where d.id = o.depends_on_operation_id and d.state = 'succeeded'
       )
     )
     -- ── 0035 prerequisite gate for invite delivery ────────────────────
     and (
       o.operation_type <> 'invite_delivery'
       or (
         -- (b) an ENABLED mapping is what authorizes contacting a candidate.
         exists (
           select 1 from screening_v2.ashby_job_mappings m
            where m.id = l.job_mapping_id and m.status = 'enabled'
         )
         -- (c) a resume-backed link waits for its OWN ingestion to be ready.
         and (
           l.external_resume_file_handle is null
           or exists (
             select 1 from screening_v2.ashby_resume_ingestions i
              where i.application_link_id = l.id and i.state = 'ready'
           )
         )
       )
     )
   order by o.scheduled_at, o.id
   for update of o skip locked
   limit 1;

  if not found then
    return jsonb_build_object('status', 'empty');
  end if;

  update screening_v2.ashby_operations
     set state = 'running',
         attempts = attempts + 1,
         lease_token = v_token,
         lease_owner = left(coalesce(p_owner, 'worker'), 128),
         lease_expires_at = p_now + make_interval(secs => v_lease),
         updated_at = p_now
   where id = v_op.id;

  return jsonb_build_object(
    'status', 'claimed',
    'id', v_op.id,
    'operation_type', v_op.operation_type,
    'operation_key', v_op.operation_key,
    'application_link_id', v_op.application_link_id,
    'lease_token', v_token,
    'attempts', v_op.attempts + 1,
    'max_attempts', v_op.max_attempts,
    'marker', v_op.marker,
    'source_session_id', v_op.source_session_id,
    'created_at', v_op.created_at,
    -- The tag lane's 7-day wait counts from here: creation, or this operation's
    -- newest manual Retry (retry_ashby_operation audits every one), so a Retry
    -- after the limit gets a fresh week. GREATEST skips a NULL.
    'age_anchor', greatest(v_op.created_at, (
      select max(e.created_at)
        from screening_v2.audit_events e
       where e.action = 'ashby_operation_retry'
         and e.target_type = 'ashby_operation'
         and e.target_id = v_op.id::text))
  );
end;
$$;

-- enqueue_ashby_recommendation_tag: lifted from 0134_ashby_recommendation_tags.sql (its newest declaration).
create or replace function screening_v2.enqueue_ashby_recommendation_tag(
  p_application_link_id uuid,
  p_session_id          uuid,
  p_actor_id            uuid,
  p_now                 timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link           screening_v2.ashby_application_links%rowtype;
  v_mapping_status text;
  v_assessment_id  uuid;
  v_result         jsonb;
begin
  if p_application_link_id is null or p_session_id is null
     or p_actor_id is null or p_now is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  select * into v_link from screening_v2.ashby_application_links
   where id = p_application_link_id and provider = 'ashby' for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_link.terminal_state is not null then
    return jsonb_build_object('status', 'blocked_terminal');
  end if;

  -- A paused or drifted mapping creates no outbound operation.
  select m.status into v_mapping_status
    from screening_v2.ashby_job_mappings m
   where m.id = v_link.job_mapping_id
     -- ▼ 0152 M-AIINT an AI interview mapping counts as inactive
     and m.mapping_kind = 'screening'
     -- ▲ 0152 M-AIINT an AI interview mapping counts as inactive
  ;
  if v_mapping_status is distinct from 'enabled' then
    return jsonb_build_object('status', 'mapping_inactive');
  end if;

  if v_link.session_id is distinct from p_session_id
     and not exists (
       select 1 from screening_v2.phone_engagements e
        where e.application_link_id = p_application_link_id
          and e.session_id = p_session_id
     ) then
    return jsonb_build_object('status', 'session_mismatch');
  end if;

  select a.id into v_assessment_id
    from screening_v2.assessments a
   where a.session_id = p_session_id
   order by a.created_at desc, a.id desc
   limit 1;
  if v_assessment_id is null then
    return jsonb_build_object('status', 'assessment_missing');
  end if;

  v_result := screening_v2.enqueue_ashby_operation(
    p_application_link_id, 'recommendation_tag',
    'ashby:recommendation_tag:' || p_application_link_id::text || ':' || v_assessment_id::text,
    null, null, p_actor_id);
  if v_result->>'status' = 'inserted' then
    update screening_v2.ashby_operations
       set source_session_id = p_session_id, updated_at = p_now
     where id = (v_result->>'id')::uuid;
  end if;
  return v_result;
end;
$$;

-- reopen_ashby_invite_delivery: lifted from 0035_ashby_invite_prerequisites.sql (its newest declaration).
create or replace function screening_v2.reopen_ashby_invite_delivery(
  p_operation_id uuid,
  p_actor_id     uuid,
  p_now          timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_op        screening_v2.ashby_operations%rowtype;
  v_link      screening_v2.ashby_application_links%rowtype;
  v_mapping   text;
  v_ingestion text;
  -- The ONLY codes a prerequisite deferral can leave behind. A delivery that
  -- failed for a real delivery reason is not in this set and is not reopenable.
  v_deferral_codes constant text[] := array['ingestion_not_ready','mapping_inactive'];
begin
  select * into v_op
    from screening_v2.ashby_operations
   where id = p_operation_id and provider = 'ashby'
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_op.operation_type <> 'invite_delivery' then
    return jsonb_build_object('status', 'unsupported_operation_type',
                              'operation_type', v_op.operation_type);
  end if;

  if v_op.state <> 'failed' then
    return jsonb_build_object('status', 'not_retryable', 'state', v_op.state);
  end if;

  select * into v_link
    from screening_v2.ashby_application_links
   where id = v_op.application_link_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_link.terminal_state is not null then
    return jsonb_build_object('status', 'blocked_terminal',
                              'terminal_state', v_link.terminal_state);
  end if;

  select m.status into v_mapping
    from screening_v2.ashby_job_mappings m
   where m.id = v_link.job_mapping_id
     -- ▼ 0152 M-AIINT an AI interview mapping counts as missing
     and m.mapping_kind = 'screening'
     -- ▲ 0152 M-AIINT an AI interview mapping counts as missing
  ;
  if v_mapping is distinct from 'enabled' then
    return jsonb_build_object('status', 'blocked_mapping',
                              'mapping_status', coalesce(v_mapping, 'missing'));
  end if;

  if v_link.external_resume_file_handle is not null then
    select i.state into v_ingestion
      from screening_v2.ashby_resume_ingestions i
     where i.application_link_id = v_link.id;
    if v_ingestion is distinct from 'ready' then
      return jsonb_build_object('status', 'ingestion_not_ready',
                                'ingestion_state', coalesce(v_ingestion, 'missing'));
    end if;
  end if;

  if v_op.error_code is null or not (v_op.error_code = any(v_deferral_codes)) then
    return jsonb_build_object('status', 'not_a_deferral',
                              'error_code', coalesce(v_op.error_code, 'null'));
  end if;

  update screening_v2.ashby_operations
     set state = 'pending',
         -- Correction of a MIS-ACCOUNTING: those attempts were deferrals
         -- booked against the failure budget by the ordering defect. Strictly
         -- safer than raising max_attempts, which would permanently enlarge
         -- the budget for genuine failures too.
         attempts = 0,
         scheduled_at = p_now,
         error_code = null,
         error_detail = null,
         lease_token = null,
         lease_owner = null,
         lease_expires_at = null,
         updated_at = p_now
   where id = p_operation_id;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    (coalesce(p_actor_id, '00000000-0000-4000-8000-000000000001'),
     -- 'recruiter' is the actor_type the 0007 CHECK allows for a human
     -- operator ('admin' is not a member of that set); the ADMIN identity is
     -- carried by actor_id, which is what makes the reopen attributable.
     'recruiter',
     'ashby_operation_retry', 'ashby_operation', p_operation_id::text, 'success',
     jsonb_build_object('operation_id', p_operation_id,
                        'application_link_id', v_op.application_link_id,
                        'operation_type', v_op.operation_type,
                        'reason', 'prerequisite_ordering',
                        'reopened_error_code', v_op.error_code,
                        'attempts_before', v_op.attempts,
                        'max_attempts', v_op.max_attempts));

  return jsonb_build_object('status', 'ok',
                            'attempts_before', v_op.attempts,
                            'max_attempts', v_op.max_attempts);
end;
$$;

-- set_ashby_mapping_status: lifted from 0109_ashby_mapping_archive.sql (its newest declaration).
create or replace function screening_v2.set_ashby_mapping_status(p_mapping_id uuid,p_status text,p_reason text,p_actor_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,screening_v2 as $$
declare v screening_v2.ashby_job_mappings%rowtype; v_open boolean := false; v_now timestamptz := now();
begin
  if p_actor_id is null then return jsonb_build_object('status','actor_required'); end if;
  if p_status not in ('paused','enabled') then return jsonb_build_object('status','invalid_status'); end if;
  select * into v from screening_v2.ashby_job_mappings where id=p_mapping_id for update;
  if not found then return jsonb_build_object('status','not_found'); end if;
  if v.archived_at is not null then return jsonb_build_object('status','archived'); end if;
  -- ▼ 0152 M-AIINT the stage check is for screening mappings only
  -- An AI interview mapping has no stages by design (its shape CHECK): only a screening one needs them.
  -- ▲ 0152 M-AIINT the stage check is for screening mappings only
  if p_status='enabled' and v.mapping_kind = 'screening' and (v.ai_screening_stage_id is null or v.ta_screening_stage_id is null) then return jsonb_build_object('status','incomplete_cannot_enable'); end if;
  if p_status='enabled' and v.status='drift' then return jsonb_build_object('status','drifted_cannot_enable'); end if;
  v_open := p_status='enabled' and v.status is distinct from 'enabled';
  update screening_v2.ashby_job_mappings set status=p_status,
    status_reason=case when p_status='enabled' then null else left(coalesce(p_reason,'paused'),200) end,
    config_version=config_version+1, activation_at=case when v_open then v_now else activation_at end,
    activation_epoch=case when v_open then activation_epoch+1 else activation_epoch end, updated_at=v_now
    where id=p_mapping_id;
  insert into screening_v2.audit_events(actor_id,actor_type,action,target_type,target_id,result,metadata)
    values(p_actor_id,'recruiter','ashby_mapping_update','ashby_job_mapping',p_mapping_id::text,'success',
           jsonb_build_object('mapping_id',p_mapping_id,'status',p_status,'action','set_status','forced_full_resync',false,'activation_epoch',case when v_open then v.activation_epoch+1 else v.activation_epoch end));
  return jsonb_build_object('status','ok','mapping_status',p_status,'forced_full_resync',false,'activation_epoch',case when v_open then v.activation_epoch+1 else v.activation_epoch end);
end; $$;

-- upsert_ashby_job_mapping: lifted from 0109_ashby_mapping_archive.sql (its newest declaration).
create or replace function screening_v2.upsert_ashby_job_mapping(
  p_mapping_id uuid,p_external_job_id text,p_role_id uuid,p_ai_screening_stage_id text,p_ta_screening_stage_id text,
  p_feedback_form_id text,p_interview_id text,p_attribution_user_id text,p_owner_id uuid,p_delivery_mode text,
  p_invite_ttl_hours integer,p_status text,p_label text,p_actor_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,screening_v2 as $$
declare v screening_v2.ashby_job_mappings%rowtype; v_id uuid; v_created boolean:=false; v_open boolean:=false; v_ai text:=p_ai_screening_stage_id; v_ta text:=p_ta_screening_stage_id; v_status text:=lower(coalesce(p_status,'paused')); v_now timestamptz:=now();
begin
  if p_actor_id is null then return jsonb_build_object('status','actor_required'); end if;
  if p_owner_id is null then return jsonb_build_object('status','owner_required'); end if;
  if p_role_id is null then return jsonb_build_object('status','role_required'); end if;
  if p_external_job_id is null or length(p_external_job_id) not between 1 and 256 then return jsonb_build_object('status','invalid_external_job_id'); end if;
  if coalesce(p_delivery_mode,'manual') not in ('email','manual','both') then return jsonb_build_object('status','invalid_delivery_mode'); end if;
  if coalesce(p_invite_ttl_hours,24)<>24 then return jsonb_build_object('status','invalid_invite_ttl'); end if;
  if v_status not in ('paused','enabled') then return jsonb_build_object('status','invalid_status'); end if;
  if p_label is not null and length(p_label)>120 then return jsonb_build_object('status','invalid_label'); end if;
  if p_mapping_id is not null then select * into v from screening_v2.ashby_job_mappings where id=p_mapping_id for update; if not found then return jsonb_build_object('status','not_found'); end if; if v.archived_at is not null then return jsonb_build_object('status','archived'); end if; /* ▼ 0152 M-AIINT the screening writer never edits an AI interview mapping */ if v.mapping_kind <> 'screening' then return jsonb_build_object('status','wrong_kind'); end if; /* ▲ 0152 M-AIINT */ v_ai:=coalesce(v_ai,v.ai_screening_stage_id); v_ta:=coalesce(v_ta,v.ta_screening_stage_id); end if;
  if v_status='enabled' and (v_ai is null or v_ta is null) then return jsonb_build_object('status','incomplete_cannot_enable'); end if;
  if v_status='enabled' and p_mapping_id is not null and v.status='drift' then return jsonb_build_object('status','drifted_cannot_enable'); end if;
  v_open:=v_status='enabled' and (p_mapping_id is null or v.status is distinct from 'enabled' or v.ai_screening_stage_id is distinct from v_ai or v.external_job_id is distinct from p_external_job_id);
  if p_mapping_id is null then
    insert into screening_v2.ashby_job_mappings(provider,external_job_id,role_id,ai_screening_stage_id,ta_screening_stage_id,feedback_form_id,interview_id,attribution_user_id,owner_id,delivery_mode,invite_ttl_hours,status,label,activation_at,activation_epoch)
    values('ashby',p_external_job_id,p_role_id,v_ai,v_ta,p_feedback_form_id,p_interview_id,p_attribution_user_id,p_owner_id,coalesce(p_delivery_mode,'manual'),24,v_status,p_label,case when v_open then v_now else null end,case when v_open then 1 else 0 end) returning id into v_id; v_created:=true;
  else
    update screening_v2.ashby_job_mappings set external_job_id=p_external_job_id,role_id=p_role_id,ai_screening_stage_id=v_ai,ta_screening_stage_id=v_ta,feedback_form_id=p_feedback_form_id,interview_id=p_interview_id,attribution_user_id=p_attribution_user_id,owner_id=p_owner_id,delivery_mode=coalesce(p_delivery_mode,'manual'),invite_ttl_hours=24,status=v_status,status_reason=case when v_status='enabled' then null else v.status_reason end,label=p_label,config_version=v.config_version+1,activation_at=case when v_open then v_now else activation_at end,activation_epoch=case when v_open then activation_epoch+1 else activation_epoch end,updated_at=v_now where id=p_mapping_id returning id into v_id;
  end if;
  insert into screening_v2.audit_events(actor_id,actor_type,action,target_type,target_id,result,metadata)
    values(p_actor_id,'recruiter','ashby_mapping_update','ashby_job_mapping',v_id::text,'success',jsonb_build_object('mapping_id',v_id,'status',v_status,'created',v_created,'forced_full_resync',false,'activation_epoch',case when v_open then case when v_created then 1 else v.activation_epoch+1 end else case when v_created then 0 else v.activation_epoch end end));
  return jsonb_build_object('status','ok','id',v_id,'created',v_created,'forced_full_resync',false,'activation_epoch',case when v_open then case when v_created then 1 else v.activation_epoch+1 end else case when v_created then 0 else v.activation_epoch end end);
end; $$;

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges and comments.
-- ---------------------------------------------------------------------------------------------
-- Trigger functions: no client role may execute them (a trigger fires without an EXECUTE check).
revoke all on function screening_v2.reject_ashby_mapping_kind_change() from public, anon, authenticated;
revoke all on function screening_v2.reject_r1_interview_mapping_work() from public, anon, authenticated;
-- The new writer: service-role only, as 0109's writers.
revoke all on function screening_v2.create_ashby_interview_mapping(text, text, uuid, uuid) from public, anon, authenticated;
grant execute on function screening_v2.create_ashby_interview_mapping(text, text, uuid, uuid) to service_role;
-- CREATE OR REPLACE keeps an ACL; the lifted functions' grants are restated so the contract is local.
revoke all on function screening_v2.claim_ashby_profile_due(integer, integer, integer, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.claim_ashby_profile_due(integer, integer, integer, integer, timestamptz) to service_role;
revoke all on function screening_v2.create_ashby_snapshot_preview(uuid,text,text,integer,bigint,uuid,jsonb,integer,timestamptz) from public,anon,authenticated;
revoke all on function screening_v2.confirm_ashby_snapshot_import(uuid,uuid,integer,uuid) from public,anon,authenticated;
revoke all on function screening_v2.authorize_ashby_snapshot_entry(uuid,text,text,text) from public,anon,authenticated;
revoke all on function screening_v2.authorize_ashby_snapshot_application(text,text,text) from public,anon,authenticated;
grant execute on function screening_v2.create_ashby_snapshot_preview(uuid,text,text,integer,bigint,uuid,jsonb,integer,timestamptz) to service_role;
grant execute on function screening_v2.confirm_ashby_snapshot_import(uuid,uuid,integer,uuid) to service_role;
grant execute on function screening_v2.authorize_ashby_snapshot_entry(uuid,text,text,text) to service_role;
grant execute on function screening_v2.authorize_ashby_snapshot_application(text,text,text) to service_role;
revoke all on function screening_v2.claim_ashby_operation(text, text, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.claim_ashby_operation(text, text, integer, timestamptz) to service_role;
revoke all on function screening_v2.enqueue_ashby_recommendation_tag(uuid, uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.enqueue_ashby_recommendation_tag(uuid, uuid, uuid, timestamptz) to service_role;
revoke all on function screening_v2.reopen_ashby_invite_delivery(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.reopen_ashby_invite_delivery(uuid, uuid, timestamptz) to service_role;
revoke all on function screening_v2.set_ashby_mapping_status(uuid,text,text,uuid) from public,anon,authenticated;
grant execute on function screening_v2.set_ashby_mapping_status(uuid,text,text,uuid) to service_role;
revoke all on function screening_v2.upsert_ashby_job_mapping(uuid,text,uuid,text,text,text,text,text,uuid,text,integer,text,text,uuid) from public,anon,authenticated;
grant execute on function screening_v2.upsert_ashby_job_mapping(uuid,text,uuid,text,text,text,text,text,uuid,text,integer,text,text,uuid) to service_role;

comment on function screening_v2.reject_ashby_mapping_kind_change() is
  '0152: trigger function of trg_ashby_job_mappings_kind_locked. Refuses (P0001) an update that '
  'changes ashby_job_mappings.mapping_kind: switching between AI Screening and AI Interview is '
  'archive and add again.';
comment on function screening_v2.reject_r1_interview_mapping_work() is
  '0152: BEFORE INSERT trigger function on phone_engagements, ashby_resume_ingestions and '
  'ashby_operations. Refuses (P0001, a closed message) a row whose application link sits on an '
  'r1_interview (AI Interview) job mapping: such a mapping never gets screening work.';
comment on function screening_v2.create_ashby_interview_mapping(text, text, uuid, uuid) is
  '0152: Mission Control''s AI Interview writer. Inserts a job mapping of kind r1_interview with '
  'no role, stages, form or interview id, ENABLED at once (live immediately), audited as '
  'ashby_mapping_update. Answers {status:ok, id, created} or {status:<refusal>} with actor_required, '
  'owner_required, invalid_external_job_id, invalid_label or already_mapped (the job has a live '
  'mapping of either kind). The API checks that the job is Open in Ashby first. Service-role only.';

notify pgrst, 'reload schema';
