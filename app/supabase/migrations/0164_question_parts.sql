-- 0164_question_parts.sql
--
-- THE PARTS OF EACH SCREENING QUESTION, WORKED OUT ONCE, WHEN IT IS SAVED.
--
-- A question such as "Have you sold tech courses, and if so, which courses did
-- you sell and what was the average ticket size for each?" asks for three
-- things. The phone bot can only ask for the ONE thing a reply left out if it
-- knows what the things are. Until now it knew them only for a short list of
-- hand-reviewed question wordings; a recruiter who reworded a question, or
-- wrote a new one, silently lost that precision.
--
-- The API now splits every saved question into its parts in the background and
-- stores them here. The call-start path looks them up by the question's text
-- and hands them to the worker beside the question.
--
-- ── KEYED BY TEXT, NOT BY ROLE ───────────────────────────────────────
-- `text_hash` is a hash of the normalised question text (the API's
-- `normalizeSpokenQuestion`), so:
--   * an edited question has a new hash and is worked out again on its own;
--     nothing has to invalidate anything;
--   * the same wording in two roles, the per-candidate set's fixed questions
--     and the default plan all share one row;
--   * no question text is stored here at all.
--
-- `deriver_version` names the prompt and gates that produced the row. A new
-- version is a new key: old rows stay inert and are simply not read.
--
-- ── WHAT A MISSING ROW MEANS ─────────────────────────────────────────
-- Exactly today's behaviour for that question. Nothing on the save path or the
-- call path waits for a row or fails without one.
--
-- RLS ON WITH ZERO POLICIES: only `service_role` (the API) reads or writes it,
-- which is this schema's posture for tables no browser may read.

create table if not exists screening_v2.question_parts (
  text_hash       text not null,
  deriver_version text not null,
  -- ready:  2 to 4 validated parts in `parts`
  -- single: the question asks for one thing; the bot treats it as one part
  -- failed: derivation gave up; the bot treats it as one question
  status          text not null,
  parts           jsonb,
  -- Provenance only; nothing reads it.
  model           text,
  -- A fixed, content-free category, never model output.
  error_reason    text,
  created_at      timestamptz not null default now(),
  primary key (text_hash, deriver_version),
  constraint chk_question_parts_hash check (text_hash ~ '^sha256:[0-9a-f]{64}$'),
  constraint chk_question_parts_version check (deriver_version ~ '^qp[0-9]{1,3}$'),
  constraint chk_question_parts_status check (status in ('ready', 'single', 'failed')),
  constraint chk_question_parts_reason check (
    error_reason is null or error_reason ~ '^[a-z_]{1,64}$'),
  -- READY MEANS USABLE: an array of 2 to 4 parts. Anything else is not ready.
  constraint chk_question_parts_ready check (
    status <> 'ready'
    or (parts is not null
        and jsonb_typeof(parts) = 'array'
        and jsonb_array_length(parts) between 2 and 4)),
  constraint chk_question_parts_size check (
    parts is null or length(parts::text) <= 2000)
);

comment on table screening_v2.question_parts is
  'The parts (what a complete answer must give) of each screening question, '
  'keyed by a hash of its normalised text. Written by the API after a save; '
  'read by the API at call start and handed to the phone worker. A missing row '
  'means the question is treated as today.';

alter table screening_v2.question_parts enable row level security;
revoke all on screening_v2.question_parts from public, anon, authenticated;
grant select, insert, update, delete on screening_v2.question_parts to service_role;
