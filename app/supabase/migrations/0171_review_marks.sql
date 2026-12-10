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
--   * r1_review_marks: one row per reviewed R1 round. attempt_session_id is the attempt on screen when
--     it was marked; the API reports a mark made on an older attempt as stale, and clears the mark
--     when HR grants a retake or reissues the link.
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
set local lock_timeout = '3s';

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

alter table screening_v2.recruiter_notes
  drop constraint if exists chk_recruiter_notes_session_needs_round;

comment on table screening_v2.phone_review_marks is
  'A person reviewed this phone screening (call_sessions id; no key, see 0171). One mark per session, '
  'shared by the team; undo deletes it. History is in audit_events.';
comment on table screening_v2.r1_review_marks is
  'A person reviewed this R1 round. attempt_session_id is the attempt on screen when marked. One mark '
  'per round, shared by the team; undo, a retake or a reissue deletes it. History is in audit_events.';
comment on column screening_v2.recruiter_notes.session_id is
  'The call session this note is about, checked by the API on write: an attempt of round_id, or with '
  'no round a phone screening session of the candidate (0171). NULL when the note names no session.';

notify pgrst, 'reload schema';
