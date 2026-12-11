-- 0174 (M044 A4, R1 Meet integrity watcher, the recording lane; dark): the watcher job registry and
-- what the Meet video row says about the file it stored.
--
-- WHY. For a booking whose bot recorded the candidate-only video (`video_source = 'candidate'`, 0172),
-- the recording lane decides after the call whether anyone else was on camera. One person: today's
-- copy of Recall's mixed MP4. Someone else on camera: the owner's ruling (2026-12-10) is a recording of
-- the candidate only, so the lane asks the integrity watcher to compose one (contracts 4.5) instead of
-- copying the mixed file. With the temporary after-call pass on (`R1_MEET_INTEGRITY_POSTCALL`, design
-- ADDENDUM A2) the lane also starts the watcher's post-call job (contracts 4.4). Ruling R15: the API
-- records every job it starts and accepts `origin: "post_call"` flags only from a registered, running
-- post-call job of that session.
--
-- WHAT.
--   §1 interview_round_meet_videos (0155):
--        - status gains `composing` (the watcher is building the candidate-only file; the row keeps its
--          multipart upload id, Secret-class as before). 0155's inline status CHECK is replaced by the
--          named chk_r1_meet_video_status with the same six values plus `composing`.
--        - content: what the stored file shows. mixed_single (Recall's mixed MP4, one person on camera),
--          mixed_multi (Recall's mixed MP4 where other people may be visible: the setting
--          R1_MEET_MULTI_PERSON_VIDEO=mixed, or the fallback whenever the candidate-only file cannot be
--          made: a Meet interview never ends with no stored video while Recall has its mixed MP4),
--          composite_source (the candidate only, composed from the
--          watcher's copy of the candidate's own live streams), composite_360 (the candidate only, from
--          Recall's 360p per-participant files). Null for every row before this file and for every
--          booking whose bot did not record the candidate source.
--        - classified_by: what the one-person or multi-person decision was made from: candidate_map
--          (the watcher's sticky candidate map, 0173), recall_parts (Recall's per-participant parts
--          alone: integrity was off or the watcher never connected), or unclassified (neither could
--          say; the mixed file was stored as mixed_multi). Null when content is null.
--   §2 r1_integrity_jobs: one row per watcher job the API starts (ruling R15): the job id sent to the
--      watcher, the kind (post_call | compose), the booking, the attempt, the try number (1..3), the
--      status (running -> done | failed, never back), start and finish times, the watcher machine it
--      was sent to (when one was named), a closed error word, how many status polls were spent, and
--      the results the API keeps: for a post-call job the coverage and the MEASURED file offset of
--      design 1.7 (`offset_file_ms` with its confidence); for a compose job the content it produced.
--      Why the offset lives here and not in health or on the video row: health is one row per live
--      socket epoch and is the watcher's own report (the post-call pass is not a socket and may run
--      when the watcher never connected); the video row describes the copy, and an audio-only call
--      (no stored video, the pass measures against the worker's audio) has no file of its own there.
--      The post-call job is the measurement's one origin per try; the latest done try of a session
--      is the answer. At most one RUNNING job per (session, kind).
--   §3 guards (security definer, pinned search_path, EXECUTE revoked):
--        - a job is registered `running` only, and never for an attempt whose recording is erased or
--          asked to be (`r1_integrity_erased`, under a FOR SHARE lock on the recording row, as 0173);
--        - the narrow update rule: status forward only, finish and error set once, polls only rise,
--          the machine and every result set once, the booking link may only go to null;
--        - the erase: when the attempt's recording becomes the `deleted` tombstone every job row of
--          that session is deleted. Deliberately NOT wrapped (0155, 0173): a failure fails the
--          tombstone write, so the erase is retried.
--   §4 contracts version 1.5 on 0173's tables: a post-call flag may carry no participant id (R21:
--      chk_r1_integrity_flags_participant becomes chk_r1_integrity_flags_participant_v2, the same rule
--      plus that one case), and health gains vlm_calls, vlm_fallbacks, vlm_tokens_in (R24, nullable).
--      The post-call job row keeps the worker audio's measured offset and the pass's source (R20).
--   §90 RLS on with no policy; anon, authenticated and PUBLIC closed; service_role SELECT, INSERT and
--      UPDATE only (never DELETE, never TRUNCATE).
--
-- ADDITIVE. One new table with its triggers; three nullable counters on r1_integrity_health; one
-- flag CHECK widened by one case (validated against the existing rows, which all satisfy it); two
-- nullable columns on interview_round_meet_videos
-- (catalog changes, no rewrite, no row written); its status CHECK widened by one value (validated
-- against the existing rows, which all hold one of the six old values). No existing row, function or
-- trigger changes. Forward-only and re-runnable: `if not exists`, guarded constraint swaps,
-- `create or replace`, drop-if-exists then create for triggers.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. interview_round_meet_videos: composing, content, classified_by
-- ---------------------------------------------------------------------------------------------
do $$
declare
  v_old record;
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'screening_v2.interview_round_meet_videos'::regclass
       and conname = 'chk_r1_meet_video_status'
  ) then
    -- 0155's unnamed column CHECK (Postgres names it interview_round_meet_videos_status_check): found
    -- by what it says, not by its generated name, so no older six-value check can survive the swap.
    for v_old in
      select c.conname from pg_catalog.pg_constraint c
       where c.conrelid = 'screening_v2.interview_round_meet_videos'::regclass
         and c.contype = 'c'
         and pg_catalog.pg_get_constraintdef(c.oid) like '%''fetching''%'
    loop
      execute format('alter table screening_v2.interview_round_meet_videos drop constraint %I', v_old.conname);
    end loop;
    alter table screening_v2.interview_round_meet_videos
      add constraint chk_r1_meet_video_status
      check (status in ('awaiting', 'fetching', 'composing', 'ready', 'none', 'failed', 'deleted'));
  end if;
end;
$$;

alter table screening_v2.interview_round_meet_videos
  add column if not exists content text
    constraint chk_r1_meet_video_content
    check (content is null or content in ('mixed_single', 'mixed_multi', 'composite_source', 'composite_360'));

alter table screening_v2.interview_round_meet_videos
  add column if not exists classified_by text;
-- Dropped and re-added so a re-run (or a database that ran an earlier draft of this file) ends with
-- exactly these three words; every existing value is one of them.
alter table screening_v2.interview_round_meet_videos
  drop constraint if exists chk_r1_meet_video_classified_by;
alter table screening_v2.interview_round_meet_videos
  add constraint chk_r1_meet_video_classified_by
    check (classified_by is null or classified_by in ('candidate_map', 'recall_parts', 'unclassified'));

comment on column screening_v2.interview_round_meet_videos.content is
  '0174 (M044): what the stored file shows: mixed_single, mixed_multi, composite_source or composite_360. '
  'Null before 0174 and for bookings whose bot did not record the candidate source.';
comment on column screening_v2.interview_round_meet_videos.classified_by is
  '0174 (M044): what the one-person or multi-person decision was made from: candidate_map, recall_parts '
  'or unclassified.';

-- ---------------------------------------------------------------------------------------------
-- §2. r1_integrity_jobs
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_integrity_jobs (
  -- The job id sent to the watcher (contracts 4.4 and 4.5): made by the API.
  id uuid primary key,
  kind text not null check (kind in ('post_call', 'compose')),
  booking_id uuid references screening_v2.r1_meet_bookings (id) on delete set null,
  session_id uuid not null,
  round_id uuid not null,
  attempt smallint not null check (attempt between 1 and 3),
  status text not null check (status in ('running', 'done', 'failed')),
  -- The Fly machine the job was sent to (`fly-force-instance-id`), when one was named.
  machine_id text check (machine_id is null or machine_id ~ '^[0-9a-z]{1,32}$'),
  polls smallint not null default 0 check (polls between 0 and 100),
  error text check (error is null or error ~ '^[a-z0-9_]{1,64}$'),
  -- post_call: whether the stored video was given (false = the worker's audio only).
  with_video boolean not null default false,
  coverage_video_s integer check (coverage_video_s is null or coverage_video_s between 0 and 86400),
  coverage_audio_s integer check (coverage_audio_s is null or coverage_audio_s between 0 and 86400),
  eyes_small_frames integer check (eyes_small_frames is null or eyes_small_frames between 0 and 2000000000),
  -- Design 1.7: the stored file's (or, without a video, the worker audio's) measured offset against
  -- Recall's absolute clock, and how sure the watcher is.
  offset_file_ms integer check (offset_file_ms is null or offset_file_ms between -86400000 and 86400000),
  offset_file_confidence text check (offset_file_confidence is null or offset_file_confidence in ('good', 'low', 'none')),
  -- Contracts 1.5 R20: the worker audio's measured offset, and what the pass ran on.
  offset_audio_ms integer check (offset_audio_ms is null or offset_audio_ms between -86400000 and 86400000),
  offset_audio_confidence text check (offset_audio_confidence is null or offset_audio_confidence in ('good', 'low', 'none')),
  source text check (source is null or source in ('file', 'candidate_inputs', 'audio_only')),
  -- compose: what it produced.
  content text check (content is null or content in ('composite_source', 'composite_360')),
  started_at timestamptz not null,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  -- Application code sets updated_at on every write (no trigger), as 0155 does.
  updated_at timestamptz not null default now(),
  constraint fk_r1_integrity_jobs_attempt foreign key (session_id, round_id)
    references screening_v2.interview_round_attempts (session_id, round_id) on delete cascade,
  constraint chk_r1_integrity_jobs_finished check ((status = 'running') = (finished_at is null)),
  constraint chk_r1_integrity_jobs_order check (finished_at is null or finished_at >= started_at),
  constraint chk_r1_integrity_jobs_error check (status <> 'failed' or error is not null),
  constraint chk_r1_integrity_jobs_compose_fields check (kind = 'compose' or content is null),
  constraint chk_r1_integrity_jobs_post_call_fields check (
    kind = 'post_call' or (with_video = false and coverage_video_s is null and coverage_audio_s is null
                          and eyes_small_frames is null and offset_file_ms is null and offset_file_confidence is null
                          and offset_audio_ms is null and offset_audio_confidence is null and source is null))
);

-- At most one running job per attempt and kind; a new try starts only after the last one ended.
create unique index if not exists uq_r1_integrity_jobs_running
  on screening_v2.r1_integrity_jobs (session_id, kind) where status = 'running';
create unique index if not exists uq_r1_integrity_jobs_attempt
  on screening_v2.r1_integrity_jobs (session_id, kind, attempt);
create index if not exists idx_r1_integrity_jobs_running
  on screening_v2.r1_integrity_jobs (updated_at) where status = 'running';
create index if not exists idx_r1_integrity_jobs_booking
  on screening_v2.r1_integrity_jobs (booking_id) where booking_id is not null;

-- ---------------------------------------------------------------------------------------------
-- §3. Guards
-- ---------------------------------------------------------------------------------------------
-- BEFORE INSERT: a job is registered running and unfinished, and never for an erased attempt.
create or replace function screening_v2.r1_integrity_job_guard_insert()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_status text;
  v_requested timestamptz;
begin
  if new.status <> 'running' or new.finished_at is not null or new.polls <> 0 or new.error is not null
     or new.coverage_video_s is not null or new.coverage_audio_s is not null or new.eyes_small_frames is not null
     or new.offset_file_ms is not null or new.offset_file_confidence is not null or new.content is not null
     or new.offset_audio_ms is not null or new.offset_audio_confidence is not null or new.source is not null then
    raise exception 'r1_integrity_job_invalid' using errcode = 'P0001';
  end if;
  -- FOR SHARE: an erase (the tombstone UPDATE) waits for this write, or this write waits for the
  -- erase and then sees the tombstone. Either way no job of an erased attempt survives.
  select r.status, r.delete_requested_at into v_status, v_requested
    from screening_v2.interview_round_recordings r
   where r.session_id = new.session_id
     for share;
  if found and (v_status = 'deleted' or v_requested is not null) then
    raise exception 'r1_integrity_erased' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_r1_integrity_jobs_guard on screening_v2.r1_integrity_jobs;
create trigger trg_r1_integrity_jobs_guard
  before insert on screening_v2.r1_integrity_jobs
  for each row execute function screening_v2.r1_integrity_job_guard_insert();

-- The narrow update rule of a job. Anything else raises `r1_integrity_job_immutable` (P0001).
create or replace function screening_v2.r1_integrity_job_update_rule()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.id is distinct from old.id
     or new.kind is distinct from old.kind
     or (new.booking_id is distinct from old.booking_id and new.booking_id is not null)
     or new.session_id is distinct from old.session_id
     or new.round_id is distinct from old.round_id
     or new.attempt is distinct from old.attempt
     or new.with_video is distinct from old.with_video
     or new.started_at is distinct from old.started_at
     or new.created_at is distinct from old.created_at
     -- Status: running -> done | failed, once.
     or (new.status is distinct from old.status and not (old.status = 'running' and new.status in ('done', 'failed')))
     or (old.finished_at is not null and new.finished_at is distinct from old.finished_at)
     or (old.error is not null and new.error is distinct from old.error)
     or new.polls < old.polls
     or (old.machine_id is not null and new.machine_id is distinct from old.machine_id)
     -- Results: set once each, and only on a running job's finish (or after it, never changed).
     or (old.coverage_video_s is not null and new.coverage_video_s is distinct from old.coverage_video_s)
     or (old.coverage_audio_s is not null and new.coverage_audio_s is distinct from old.coverage_audio_s)
     or (old.eyes_small_frames is not null and new.eyes_small_frames is distinct from old.eyes_small_frames)
     or (old.offset_file_ms is not null and new.offset_file_ms is distinct from old.offset_file_ms)
     or (old.offset_file_confidence is not null and new.offset_file_confidence is distinct from old.offset_file_confidence)
     or (old.offset_audio_ms is not null and new.offset_audio_ms is distinct from old.offset_audio_ms)
     or (old.offset_audio_confidence is not null and new.offset_audio_confidence is distinct from old.offset_audio_confidence)
     or (old.source is not null and new.source is distinct from old.source)
     or (old.content is not null and new.content is distinct from old.content) then
    raise exception 'r1_integrity_job_immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_r1_integrity_jobs_update_rule on screening_v2.r1_integrity_jobs;
create trigger trg_r1_integrity_jobs_update_rule
  before update on screening_v2.r1_integrity_jobs
  for each row execute function screening_v2.r1_integrity_job_update_rule();

-- The attempt's recording became the `deleted` tombstone: its jobs go too. Deliberately NOT wrapped.
create or replace function screening_v2.erase_r1_integrity_jobs()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.status = 'deleted' and old.status is distinct from 'deleted' then
    delete from screening_v2.r1_integrity_jobs where session_id = new.session_id;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_erase_r1_integrity_jobs on screening_v2.interview_round_recordings;
create trigger trg_erase_r1_integrity_jobs
  after update of status on screening_v2.interview_round_recordings
  for each row execute function screening_v2.erase_r1_integrity_jobs();

-- ---------------------------------------------------------------------------------------------
-- §4. Contracts version 1.5 on 0173's tables
-- ---------------------------------------------------------------------------------------------
-- R21: a post-call flag may have no participant id (the pass works on the stored file, where a face
-- is not tied to a Meet participant). candidate_unclear keeps its own rule; a live flag of any other
-- rule still needs its participant. The CHECK is swapped only while it is 0173's (re-runnable).
do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'screening_v2.r1_integrity_flags'::regclass
       and conname = 'chk_r1_integrity_flags_participant_v2'
  ) then
    alter table screening_v2.r1_integrity_flags drop constraint if exists chk_r1_integrity_flags_participant;
    alter table screening_v2.r1_integrity_flags
      add constraint chk_r1_integrity_flags_participant_v2 check (
        (rule_id = 'candidate_unclear' and participant_id is null and participant_role = 'provisional')
        or (rule_id <> 'candidate_unclear' and (participant_id is not null or origin = 'post_call')));
  end if;
end;
$$;

-- R24: three more health counters (the watcher's vision-AI use), optional like every other one.
alter table screening_v2.r1_integrity_health
  add column if not exists vlm_calls integer check (vlm_calls between 0 and 2000000000),
  add column if not exists vlm_fallbacks integer check (vlm_fallbacks between 0 and 2000000000),
  add column if not exists vlm_tokens_in bigint check (vlm_tokens_in between 0 and 4102444800000);

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges and comments
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_integrity_jobs enable row level security;
revoke all on screening_v2.r1_integrity_jobs from public, anon, authenticated, service_role;
grant select, insert, update on screening_v2.r1_integrity_jobs to service_role;

revoke all on function screening_v2.r1_integrity_job_guard_insert() from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_integrity_job_update_rule() from public, anon, authenticated, service_role;
revoke all on function screening_v2.erase_r1_integrity_jobs() from public, anon, authenticated, service_role;

comment on table screening_v2.r1_integrity_jobs is
  'M044 A4: the integrity watcher jobs the API started (post_call, compose), ruling R15. Post-call flags '
  'are accepted only from a running post_call job of the attempt. Erased with the attempt''s recording.';

notify pgrst, 'reload schema';
