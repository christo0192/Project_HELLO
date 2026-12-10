-- 0171 — "Reviewed / Not reviewed" marks, and notes on a phone screening.
--
-- WHY. Talent acquisition reviews every screening by hand, and the bot adds new ones each day, so the
-- team cannot tell which ones somebody has already looked at (owner, 2026-12-10). A mark says "a person
-- reviewed this", who and when. It is shared by the team: one mark per item, not one per person. Undo
-- removes it. Every mark and undo is written to audit_events by the API (recordAudit), which is the
-- history; these tables only hold what is true now.
--
-- WHAT.
--   * phone_review_marks: one row per reviewed phone screening, keyed by its call_sessions id. A
--     re-screen is a new session, so it starts unmarked.
--   * r1_review_marks: one row per reviewed R1 round. attempt_session_id is the round's newest counted
--     attempt when it was marked; the API reports a mark made on an older attempt as stale.
--   * A round that re-opens loses its mark, in the database, in the same transaction as the re-open:
--     the AFTER UPDATE trigger trg_interview_rounds_reopen_clears_review_mark. The re-opens are the
--     two r1_transition_round makes (0147, the newest body): grant-retake sets status from completed to
--     invited (0147:465), and reissue writes a new link_token_digest, the only writer of that column
--     (0147:452; 0142's trg_interview_rounds_meet_link_locked refuses it on a Meet round). The WHEN
--     clause also takes any status change from a finished state (completed, expired, cancelled) back
--     to an open one (invited, in_progress), so a future re-open cannot keep a stale mark. The function
--     only deletes that round's mark: SECURITY DEFINER with search_path pinned, so neither the writer's
--     privileges nor row level security (no policy on r1_review_marks) can make it fail or skip.
--   * recruiter_notes: chk_recruiter_notes_session_needs_round is dropped, so a note can name a PHONE
--     session with no round (a phone note). chk_recruiter_notes_media_ms stays: a time still needs a
--     session. Which session a note may name is checked by its only writer, routes/notes.ts: an R1
--     note's session must be an attempt of its round, a phone note's session must be a phone session
--     of the candidate and never an R1 attempt.
--
-- KEYS. phone_review_marks has no key on call_sessions, for 0137's reason: live calls write that table,
-- and a key would queue them behind this file's lock. The candidate key cascades, so an erasure takes
-- every mark; dsar.ts deletes the sessions first, and a mark whose session is gone is never read (marks
-- are read by session id). r1_review_marks has a key on interview_rounds, because the R1 queue filters on
-- it through PostgREST's embedding, and it cascades with the round. Neither table has an append-only
-- guard, so nothing here can block a delete of what a mark names. lock_timeout is short because the
-- round key locks interview_rounds briefly.
--
-- ADDITIVE ONLY. No existing row is written and nothing is backfilled: everything screened before this
-- reads as not reviewed. Dropping a CHECK writes no row. Forward-only. See review-marks-migration.test.ts.
--
-- LOCK ORDER. The recruiter_notes CHECK is dropped first, before any statement locks candidates or
-- interview_rounds, so this file never waits for the notes lock while holding the others.
set local lock_timeout = '3s';

alter table screening_v2.recruiter_notes
  drop constraint if exists chk_recruiter_notes_session_needs_round;

create table if not exists screening_v2.phone_review_marks (
  session_id   uuid primary key,
  candidate_id uuid not null references screening_v2.candidates(id) on delete cascade,
  reviewed_by  uuid not null,
  reviewed_at  timestamptz not null default now()
);

create index if not exists idx_phone_review_marks_candidate
  on screening_v2.phone_review_marks (candidate_id);

create table if not exists screening_v2.r1_review_marks (
  round_id           uuid primary key references screening_v2.interview_rounds(id) on delete cascade,
  attempt_session_id uuid null,
  reviewed_by        uuid not null,
  reviewed_at        timestamptz not null default now()
);

alter table screening_v2.phone_review_marks enable row level security;
revoke all on screening_v2.phone_review_marks from public, anon, authenticated;
grant all privileges on screening_v2.phone_review_marks to service_role;

alter table screening_v2.r1_review_marks enable row level security;
revoke all on screening_v2.r1_review_marks from public, anon, authenticated;
grant all privileges on screening_v2.r1_review_marks to service_role;

-- A round that re-opens loses its review mark (see WHAT above).
create or replace function screening_v2.clear_r1_review_mark_on_reopen()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  delete from screening_v2.r1_review_marks where round_id = new.id;
  return null;
end;
$$;

drop trigger if exists trg_interview_rounds_reopen_clears_review_mark on screening_v2.interview_rounds;
create trigger trg_interview_rounds_reopen_clears_review_mark
  after update of status, link_token_digest on screening_v2.interview_rounds
  for each row
  when (
    (old.status in ('completed', 'expired', 'cancelled') and new.status in ('invited', 'in_progress'))
    or new.link_token_digest is distinct from old.link_token_digest
  )
  execute function screening_v2.clear_r1_review_mark_on_reopen();

revoke all on function screening_v2.clear_r1_review_mark_on_reopen()
  from public, anon, authenticated;

comment on table screening_v2.phone_review_marks is
  'A person reviewed this phone screening (call_sessions id; no key, see 0171). One mark per session, '
  'shared by the team; undo deletes it. History is in audit_events.';
comment on table screening_v2.r1_review_marks is
  'A person reviewed this R1 round. attempt_session_id is the attempt on screen when marked. One mark '
  'per round, shared by the team; undo deletes it, and so does a re-open of the round '
  '(trg_interview_rounds_reopen_clears_review_mark). History is in audit_events.';
comment on function screening_v2.clear_r1_review_mark_on_reopen() is
  'Deletes the review mark of a round that re-opened (grant-retake, reissue, or any finished-to-open '
  'status change). The trigger''s WHEN clause decides; this only deletes.';
comment on column screening_v2.recruiter_notes.session_id is
  'The call session this note is about, checked by the API on write: an attempt of round_id, or with '
  'no round a phone screening session of the candidate (0171). NULL when the note names no session.';

notify pgrst, 'reload schema';
