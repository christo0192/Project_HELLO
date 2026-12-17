-- 0219 (Lexy vision, slice 2; dark): what Lexy said, and which candidate turns were held, during a
-- camera or face check, so a later pull request can leave those turns out of scoring.
--
-- WHY. During a face episode (the candidate's face leaves the camera), a stalled video, a second-person
-- ask or a mock-call step-out, Lexy speaks lines that are not interview content, and the candidate's
-- turns inside that window are held. Today only the first line of an asked flag is recorded
-- (r1_integrity_interventions.line_turn_index); repeated and generated lines are not, so the scorer
-- could read them. This table records every such line and every held candidate turn by its transcript
-- turn index. Nothing reads or writes it yet: the API route, the third scoring-exclusion input and
-- the voice posting come in later pull requests, each behind its own switch. Like every r1_integrity_*
-- table it never changes a status, a score or a verdict by itself.
--
-- WHAT.
--   §1 r1_integrity_utterances: one row per (session, speaker, transcript turn index), the voice's
--      idempotency key (a retried post is a duplicate, never a second row). episode_id groups the rows
--      of one episode or ask window (an episode may end before any flag exists, so flag_id is
--      optional). Bot rows carry the line's text (at most 400 characters) and where it came from;
--      candidate rows carry neither (their words stay in the transcript).
--   §2 the guards: BEFORE INSERT refuses a row for an attempt whose recording is erased or asked to be
--      (`r1_integrity_erased`, under a FOR SHARE lock on the recording row, as 0173 and 0174), so an
--      erase and a write are serialised and the erase always wins; it also refuses a flag_id of
--      another session (`r1_integrity_flag_mismatch`), whose erase would otherwise cascade-delete
--      this session's row; BEFORE UPDATE is 0173's r1_integrity_append_only (no update at all).
--   §3 erase_r1_integrity_rows: 0173's body (the newest; no later migration replaced it), unchanged,
--      plus the delete of this table. Same signature, same security definer and search_path.
--   §90 RLS on with no policy; anon, authenticated and PUBLIC closed; service_role gets SELECT and
--      INSERT only (append-only: never UPDATE, DELETE, TRUNCATE).
--
-- kind (closed list):
--   face_first         her first face line of an episode (present tense)
--   face_repeat        a repeat while the face is still missing (every 10 s)
--   face_past          the past-tense line, when the face was already back as the hold began
--   face_answer        her answer to the candidate inside an episode
--   face_ack           the acknowledgement when the face is back
--   video_stopped      "Your video has stopped reaching me" (the stalled-video line)
--   second_person_ask  a second-person ask
--   step_out           a mock-call step-out line
--   candidate_held     a candidate turn held in an episode or ask window (the only candidate kind)
--
-- ADDITIVE ONLY. One new table, one new trigger function, two triggers on the new table, and a
-- `create or replace` of 0173's erase function whose only change is one more delete. No existing row,
-- table, column or constraint changes; transcript_turns and every phone table are untouched.
-- Forward-only and re-runnable: `if not exists`, `create or replace`, drop-if-exists then create for
-- triggers.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. r1_integrity_utterances
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_integrity_utterances (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null,
  round_id uuid not null,
  -- The voice's id of the episode or ask window the row belongs to.
  episode_id text not null check (episode_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$'),
  -- The flag the episode reached, when it reached one. ON DELETE CASCADE as the sibling tables: a
  -- flag goes only with its session (the erase, the attempt's cascade), and SET NULL would be an
  -- UPDATE that the append-only rule refuses.
  flag_id uuid references screening_v2.r1_integrity_flags (id) on delete cascade,
  kind text not null check (kind in (
    'face_first', 'face_repeat', 'face_past', 'face_answer', 'face_ack', 'video_stopped',
    'second_person_ask', 'step_out', 'candidate_held')),
  speaker text not null check (speaker in ('bot', 'candidate')),
  transcript_turn_index integer not null check (transcript_turn_index between 0 and 100000),
  text text,
  source text check (source is null or source in ('generated', 'fixed', 'frozen')),
  spoken_at timestamptz,
  played_ms integer check (played_ms is null or played_ms between 0 and 3600000),
  interrupted boolean not null default false,
  created_at timestamptz not null default now(),
  constraint fk_r1_integrity_utterances_attempt foreign key (session_id, round_id)
    references screening_v2.interview_round_attempts (session_id, round_id) on delete cascade,
  constraint uq_r1_integrity_utterances_turn unique (session_id, speaker, transcript_turn_index),
  -- A held candidate turn is the only candidate kind, and every other kind is hers.
  constraint chk_r1_integrity_utterances_speaker_kind check ((speaker = 'candidate') = (kind = 'candidate_held')),
  -- Her line's text, 1 to 400 characters; a candidate row carries no text.
  constraint chk_r1_integrity_utterances_text check (
    (speaker = 'bot' and text is not null and char_length(text) between 1 and 400)
    or (speaker = 'candidate' and text is null)),
  -- Where her line came from; a candidate row has no source.
  constraint chk_r1_integrity_utterances_source check ((speaker = 'bot') = (source is not null))
);

-- "Every row of a session in turn order" (the scorer's exclusion input, the review page).
create index if not exists idx_r1_integrity_utterances_session_turn
  on screening_v2.r1_integrity_utterances (session_id, transcript_turn_index);
create index if not exists idx_r1_integrity_utterances_flag
  on screening_v2.r1_integrity_utterances (flag_id) where flag_id is not null;

-- ---------------------------------------------------------------------------------------------
-- §2. Guards
-- ---------------------------------------------------------------------------------------------
-- BEFORE INSERT: never for an erased (or erase-requested) attempt, and never with a flag of another
-- session (the flag link cascades, so another session's erase would delete this session's row).
-- 0173's r1_integrity_guard_insert checks only the tables it names, so this table has its own guard
-- (as 0174's jobs do) and 0173's function is left as it is.
create or replace function screening_v2.r1_integrity_utterance_guard_insert()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_status text;
  v_requested timestamptz;
  v_flag_session uuid;
begin
  -- FOR SHARE: an erase (the tombstone UPDATE) waits for this write, or this write waits for the
  -- erase and then sees the tombstone. Either way no utterance of an erased attempt survives.
  select r.status, r.delete_requested_at into v_status, v_requested
    from screening_v2.interview_round_recordings r
   where r.session_id = new.session_id
     for share;
  if found and (v_status = 'deleted' or v_requested is not null) then
    raise exception 'r1_integrity_erased' using errcode = 'P0001';
  end if;
  -- The flag must be this session's (a flag's session never changes: 0173's update rule). An unknown
  -- flag id is left to the foreign key.
  if new.flag_id is not null then
    select f.session_id into v_flag_session
      from screening_v2.r1_integrity_flags f
     where f.id = new.flag_id;
    if found and v_flag_session is distinct from new.session_id then
      raise exception 'r1_integrity_flag_mismatch' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_r1_integrity_utterances_guard on screening_v2.r1_integrity_utterances;
create trigger trg_r1_integrity_utterances_guard
  before insert on screening_v2.r1_integrity_utterances
  for each row execute function screening_v2.r1_integrity_utterance_guard_insert();

-- Append-only: no update at all (0173's function, unchanged).
drop trigger if exists trg_r1_integrity_utterances_append_only on screening_v2.r1_integrity_utterances;
create trigger trg_r1_integrity_utterances_append_only
  before update on screening_v2.r1_integrity_utterances
  for each row execute function screening_v2.r1_integrity_append_only();

-- ---------------------------------------------------------------------------------------------
-- §3. The erase
-- ---------------------------------------------------------------------------------------------
-- 0173's erase_r1_integrity_rows, its newest definition, with one more delete (first, before the
-- flags it may reference). Deliberately NOT wrapped (0155's erase_r1_meet_video_row): a failure fails
-- the tombstone write, so the erase is retried. The 0173 trigger trg_erase_r1_integrity_rows already
-- calls it and is not touched.
create or replace function screening_v2.erase_r1_integrity_rows()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.status = 'deleted' and old.status is distinct from 'deleted' then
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
alter table screening_v2.r1_integrity_utterances enable row level security;
revoke all on screening_v2.r1_integrity_utterances from public, anon, authenticated, service_role;
-- Append-only: the API inserts (idempotent on the unique key) and reads.
grant select, insert on screening_v2.r1_integrity_utterances to service_role;

revoke all on function screening_v2.r1_integrity_utterance_guard_insert() from public, anon, authenticated, service_role;
revoke all on function screening_v2.erase_r1_integrity_rows() from public, anon, authenticated, service_role;

comment on table screening_v2.r1_integrity_utterances is
  'Lexy vision slice 2: Lexy''s camera / face-check lines and the candidate turns held meanwhile, by '
  'transcript turn index, so scoring can leave them out. Append-only. Erased with the attempt''s recording.';

notify pgrst, 'reload schema';
