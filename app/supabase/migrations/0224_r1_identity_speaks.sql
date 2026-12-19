-- 0224 (Lexy identity speaks, packet A0; dark): three more utterance kinds, and the watcher's identity
-- numbers on the health row.
--
-- WHY. Lexy may say a short identity line when the watcher sees another face, hears another voice or
-- sees still lips while the candidate's voice speaks. Her lines are recorded as utterances, like her
-- face lines, so the assessment leaves them out of the scorer input. The watcher's enrolment and check
-- numbers (closed words and numbers only: no embedding, crop or single-window similarity) are kept on
-- the socket epoch's health row, for calibration. Nothing is scored, nothing changes a status or a
-- verdict.
--
-- WHAT.
--   §1 r1_integrity_utterances (0219, live): `identity_first`, `identity_repeat` and `identity_ack`
--      (bot kinds). The kind CHECK is dropped if it exists (0221's `chk_r1_integrity_utterances_kind`,
--      or 0219's unnamed inline `r1_integrity_utterances_kind_check` on a table 0221 never reached)
--      and added again as the full superset. NOT guarded by "if not exists": 0221's constraint already
--      exists under the same name, so a guard would make this swap a no-op. The superset holds every
--      kind any existing row can hold, so the ADD validates against every stored row. 0219's speaker /
--      kind pairing check and 0221's note_id, subject and compliment checks are unchanged: the new
--      kinds are bot kinds and carry neither a note nor a subject.
--   §2 r1_integrity_health (0173): one nullable jsonb column `identity_stats`, with a named CHECK (an
--      object of at most 4096 bytes as text), added only if absent.
--
-- ADDITIVE ONLY. One swapped CHECK (a strict superset), one new nullable column with one CHECK. No
-- function, trigger, grant, policy or row changes: the erase (0221's erase_r1_integrity_rows) already
-- deletes every utterance and health row of the session, and service_role already holds SELECT,
-- INSERT and UPDATE on r1_integrity_health (0173 §90) and SELECT, INSERT on r1_integrity_utterances.
-- Needs only table ownership (as 0221's swap): no superuser, no role, no SET clause on a function.
-- transcript_turns and every phone table are untouched. Forward-only and re-runnable.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. r1_integrity_utterances: three more kinds
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_integrity_utterances drop constraint if exists chk_r1_integrity_utterances_kind;
alter table screening_v2.r1_integrity_utterances drop constraint if exists r1_integrity_utterances_kind_check;
alter table screening_v2.r1_integrity_utterances
  add constraint chk_r1_integrity_utterances_kind check (kind in (
    'face_first', 'face_repeat', 'face_past', 'face_answer', 'face_ack', 'video_stopped',
    'second_person_ask', 'step_out', 'candidate_held', 'scene_answer', 'compliment',
    'identity_first', 'identity_repeat', 'identity_ack'));

-- ---------------------------------------------------------------------------------------------
-- §2. r1_integrity_health: the watcher's identity numbers
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_integrity_health add column if not exists identity_stats jsonb;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'screening_v2.r1_integrity_health'::regclass
       and conname = 'chk_r1_integrity_health_identity_stats'
  ) then
    alter table screening_v2.r1_integrity_health
      add constraint chk_r1_integrity_health_identity_stats check (
        identity_stats is null
        or (jsonb_typeof(identity_stats) = 'object' and octet_length(identity_stats::text) <= 4096));
  end if;
end;
$$;

comment on column screening_v2.r1_integrity_health.identity_stats is
  'Lexy identity speaks (A0): the watcher''s voice enrolment and identity check numbers for this socket epoch (closed words and numbers only, no embedding or similarity of a single window). Null = never sent.';

notify pgrst, 'reload schema';
