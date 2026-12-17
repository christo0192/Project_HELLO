-- 0221 (Lexy vision bundle, "she sees"; dark): the scene notes that backed something Lexy said, and
-- the two new utterance kinds.
--
-- WHY. With vision on, the watcher describes the candidate's camera view in a closed "scene note"
-- (enumerated words only, never free text) every 20 s and on request, and Lexy may answer a camera
-- question or give a compliment from it. Only a note she actually USED is kept: the voice asks the
-- watcher to keep it, the watcher uploads that one frame under the attempt's recording prefix and the
-- API writes one row here. Nothing is scored, nothing changes a status or a verdict, and no staff
-- page, review, export or Ask Hiku read shows these rows or frames (owner ruling M11).
--
-- WHAT.
--   §1 r1_integrity_scene_notes: one row per KEPT note, unique per (session, note id); the note's
--      closed values as a small JSON object (the API validates every key and word), the stored frame's
--      key and size, and the model's name, latency and token use.
--   §2 the guards: BEFORE INSERT refuses a row for an attempt whose recording is erased or asked to be
--      (`r1_integrity_erased`, under a FOR SHARE lock on the recording row, as 0219); BEFORE UPDATE is
--      0173's r1_integrity_append_only (no update at all).
--   §3 r1_integrity_utterances (0219, live): two more kinds (`scene_answer`, `compliment`), swapped in
--      re-runnably as 0174 did (0219's unnamed inline check is `r1_integrity_utterances_kind_check`);
--      two optional columns `note_id` and `subject` with their pairing checks. The unique key
--      (session, speaker, transcript turn index) is unchanged.
--   §4 erase_r1_integrity_rows: 0219's body (the newest), unchanged, plus the delete of the scene
--      notes, first. Same signature, same security definer and search_path; the trigger is untouched.
--      The frames are under the recording prefix, which the recording erase purges.
--   §90 RLS on with no policy; anon, authenticated and PUBLIC closed; service_role gets SELECT and
--      INSERT only (append-only: never UPDATE, DELETE, TRUNCATE).
--
-- ADDITIVE ONLY. One new table, one new trigger function, two triggers on the new table, one swapped
-- CHECK and two new nullable columns (with three CHECKs) on 0219's table, and a `create or replace` of
-- the erase function whose only change is one more delete. No existing row changes; transcript_turns
-- and every phone table are untouched. Forward-only and re-runnable: `if not exists`, `create or
-- replace`, guarded constraint adds, drop-if-exists then create for triggers.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. r1_integrity_scene_notes
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_integrity_scene_notes (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null,
  round_id uuid not null,
  -- The watcher's note id (`<n>-<n>`).
  note_id text not null check (note_id ~ '^[0-9]{1,6}-[0-9]{1,6}$'),
  epoch integer not null check (epoch >= 1),
  reason text not null check (reason in ('first', 'periodic', 'change', 'look', 'second_person')),
  -- The note's closed values (the API validates every key and word); a small object, never text.
  note jsonb not null check (jsonb_typeof(note) = 'object' and pg_column_size(note) <= 2048),
  frame_key text not null check (char_length(frame_key) between 1 and 512),
  -- As the API's still bound (R1_INTEGRITY_MAX_STILL_BYTES, 300 x 1024).
  frame_bytes integer not null check (frame_bytes between 1 and 307200),
  model text not null check (char_length(model) between 1 and 64),
  latency_ms integer not null check (latency_ms between 0 and 60000),
  tokens_in integer not null check (tokens_in between 0 and 100000),
  tokens_out integer not null check (tokens_out between 0 and 10000),
  created_at timestamptz not null default now(),
  constraint fk_r1_integrity_scene_notes_attempt foreign key (session_id, round_id)
    references screening_v2.interview_round_attempts (session_id, round_id) on delete cascade,
  constraint uq_r1_integrity_scene_notes_note unique (session_id, note_id)
);

-- ---------------------------------------------------------------------------------------------
-- §2. Guards
-- ---------------------------------------------------------------------------------------------
-- BEFORE INSERT: never for an erased (or erase-requested) attempt. 0219's erased check, with no flag
-- check (a scene note has no flag).
create or replace function screening_v2.r1_integrity_scene_note_guard_insert()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_status text;
  v_requested timestamptz;
begin
  -- FOR SHARE: an erase (the tombstone UPDATE) waits for this write, or this write waits for the
  -- erase and then sees the tombstone. Either way no scene note of an erased attempt survives.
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

drop trigger if exists trg_r1_integrity_scene_notes_guard on screening_v2.r1_integrity_scene_notes;
create trigger trg_r1_integrity_scene_notes_guard
  before insert on screening_v2.r1_integrity_scene_notes
  for each row execute function screening_v2.r1_integrity_scene_note_guard_insert();

-- Append-only: no update at all (0173's function, unchanged).
drop trigger if exists trg_r1_integrity_scene_notes_append_only on screening_v2.r1_integrity_scene_notes;
create trigger trg_r1_integrity_scene_notes_append_only
  before update on screening_v2.r1_integrity_scene_notes
  for each row execute function screening_v2.r1_integrity_append_only();

-- ---------------------------------------------------------------------------------------------
-- §3. r1_integrity_utterances: two more kinds, note_id and subject
-- ---------------------------------------------------------------------------------------------
-- The kind CHECK is swapped only while it is 0219's (re-runnable, as 0174 §4).
do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'screening_v2.r1_integrity_utterances'::regclass
       and conname = 'chk_r1_integrity_utterances_kind'
  ) then
    alter table screening_v2.r1_integrity_utterances drop constraint if exists r1_integrity_utterances_kind_check;
    alter table screening_v2.r1_integrity_utterances
      add constraint chk_r1_integrity_utterances_kind check (kind in (
        'face_first', 'face_repeat', 'face_past', 'face_answer', 'face_ack', 'video_stopped',
        'second_person_ask', 'step_out', 'candidate_held', 'scene_answer', 'compliment'));
  end if;
end;
$$;

-- The scene note behind her line, and what her line was about (both optional, both nullable).
alter table screening_v2.r1_integrity_utterances add column if not exists note_id text;
alter table screening_v2.r1_integrity_utterances add column if not exists subject text;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'screening_v2.r1_integrity_utterances'::regclass
       and conname = 'chk_r1_integrity_utterances_note_id'
  ) then
    alter table screening_v2.r1_integrity_utterances
      add constraint chk_r1_integrity_utterances_note_id check (
        note_id is null
        or (note_id ~ '^[0-9]{1,6}-[0-9]{1,6}$'
            and kind in ('scene_answer', 'compliment', 'second_person_ask', 'step_out')));
  end if;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'screening_v2.r1_integrity_utterances'::regclass
       and conname = 'chk_r1_integrity_utterances_subject'
  ) then
    alter table screening_v2.r1_integrity_utterances
      add constraint chk_r1_integrity_utterances_subject check (
        subject is null
        or (subject in ('glasses', 'top', 'background', 'lighting', 'smile', 'hair', 'facial_hair',
                        'accessories', 'overall_look')
            and kind in ('scene_answer', 'compliment')));
  end if;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'screening_v2.r1_integrity_utterances'::regclass
       and conname = 'chk_r1_integrity_utterances_compliment'
  ) then
    alter table screening_v2.r1_integrity_utterances
      add constraint chk_r1_integrity_utterances_compliment check (
        kind <> 'compliment' or (note_id is not null and subject is not null));
  end if;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §4. The erase
-- ---------------------------------------------------------------------------------------------
-- 0219's erase_r1_integrity_rows, its newest definition, with one more delete (first). Deliberately
-- NOT wrapped: a failure fails the tombstone write, so the erase is retried. The 0173 trigger
-- trg_erase_r1_integrity_rows already calls it and is not touched.
create or replace function screening_v2.erase_r1_integrity_rows()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.status = 'deleted' and old.status is distinct from 'deleted' then
    delete from screening_v2.r1_integrity_scene_notes where session_id = new.session_id;
    delete from screening_v2.r1_integrity_utterances where session_id = new.session_id;
    delete from screening_v2.r1_integrity_reviews where session_id = new.session_id;
    delete from screening_v2.r1_integrity_interventions where session_id = new.session_id;
    delete from screening_v2.r1_integrity_flags where session_id = new.session_id;
    delete from screening_v2.r1_integrity_candidate_map where session_id = new.session_id;
    delete from screening_v2.r1_integrity_health where session_id = new.session_id;
  end if;
  return null;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges and comments
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_integrity_scene_notes enable row level security;
revoke all on screening_v2.r1_integrity_scene_notes from public, anon, authenticated, service_role;
-- Append-only: the API inserts (idempotent on the unique key). No API route reads it (owner ruling M11).
grant select, insert on screening_v2.r1_integrity_scene_notes to service_role;

revoke all on function screening_v2.r1_integrity_scene_note_guard_insert() from public, anon, authenticated, service_role;
revoke all on function screening_v2.erase_r1_integrity_rows() from public, anon, authenticated, service_role;

comment on table screening_v2.r1_integrity_scene_notes is
  'Lexy vision bundle: the scene notes (closed values only) that backed something Lexy said, with the '
  'key and size of the stored frame. Append-only. Never scored or shown to staff. Erased with the '
  'attempt''s recording.';

notify pgrst, 'reload schema';
