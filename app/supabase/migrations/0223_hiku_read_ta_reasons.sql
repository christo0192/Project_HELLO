-- 0223 (M047 calibration slice 3, dark): Ask Hiku reads the TA's reasons HIKU already stores.
-- Owner, 2026-12-18, to Hiku: "we have a calibration section in the sidepanel that has already pulled data from
-- ashby that you can use". The product holds the archive reason text (0138) and a copy of the TA's feedback and
-- notes (0205) for the Calibration page (0206); the hiku_read views (0201) did not expose them.
--
-- WHAT. 0201's patterns: views in schema hiku_read with EXPLICIT column lists, a comment on each, run with their
-- owner's rights (the migration user, which owns the screening_v2 tables), read by hiku_reader only. No table,
-- function, role or grant outside hiku_read is changed.
--   * application_progress: one more column at the END, archive_reason (Ashby's catalogue text of the archive
--     reason, ashby_archive_reasons.text through archive_reason_id, while the application is Archived, as 0198's
--     candidate_ta_decisions reads it). Null under a decision-use block, like the other archive fields. The 11
--     columns of 0201 keep their place (CREATE OR REPLACE VIEW only adds at the end).
--   * ta_feedback: one row per Ashby feedback submission 0205 holds that Ashby still returns (gone_at null),
--     keyed to applications.id. answers is text people wrote.
--   * ta_notes: one row per Ashby note 0205 holds (gone_at null) of a HIKU candidate. content_text is text
--     people wrote.
--   * ta_feedback_reads: per covered application, when the TA feedback worker last read it, whether that read
--     had every feedback form and every note (feedback_complete, notes_complete), and its last error code.
--
-- PRIVACY: nothing the Calibration page (0206, lib/calibration.ts) hides, and Hiku's own Ashby rule kept.
--   * Decision-use block (an open appeal). The page's population (calibration_base) is the Candidates list facts
--     with a recommendation and a TA decision; for a blocked candidate the list's recommendation is null
--     (candidate-list-enrichment.ts buildCandidateListRow) and so is its TA decision (0198's check
--     ta_decision is null or latest_recommendation is not null), so the page shows none of their TA cards or
--     notes. Here: their rows are left out of ta_feedback and ta_notes (as ashby_operations leaves rows out in
--     0201); ta_feedback_reads keeps the row with decision_use_blocked true and every other field null, so Hiku
--     can say the copy is withheld rather than missing.
--   * Restriction or erasure requests, the erasure list, an erasure-ended link: the page's population passes
--     0198's fences (candidate_ta_decisions); the same fences, inlined, leave those rows out of all three views
--     and read application_progress.archive_reason as null (its 11 columns of 0201 keep 0201's rules).
--   * Which person: a card shows only while its application link still belongs to the card's candidate; a note
--     only while a live link of the candidate carries the note's Ashby person (0206's
--     n.external_candidate_id = l.external_candidate_id), never after a re-link or an Ashby merge.
--     A deleted candidate's rows are gone already (0205 cascades and its erasure-list trigger).
--   * Our own bot cards (author_kind bot_christy / bot_r1): the page shows them as a kind and a date only. Here
--     their author, form, rating and answers read null. Bot notes (author_kind bot) are left out, as on the page.
--   * Private notes: Hiku never reads out a private note's text, only that it exists (security review S2,
--     reads/ashby-reader.ts candidate_notes). The stored copy keeps that rule: the row is there with is_private
--     true and content_text null. Lifting it is the owner's call (one CASE below).
--
-- LOCKS. CREATE OR REPLACE VIEW takes an ACCESS EXCLUSIVE lock on the view itself only (never on a table);
-- lock_timeout first, as 0201 asks of later migrations. Idempotent: every statement can run twice.
set local lock_timeout = '5s';

-- Format (tests parse it, as 0201's): one select item per line, each ending in `as <column>`; the FROM line follows.

create or replace view hiku_read.application_progress as
select
  p.application_link_id as application_id,
  (c.decision_use_blocked_at is not null) as decision_use_blocked,
  case when c.decision_use_blocked_at is null then p.status end as status,
  case when c.decision_use_blocked_at is null then p.current_stage_id end as current_stage_id,
  case when c.decision_use_blocked_at is null then p.current_stage_entered_at end as current_stage_entered_at,
  p.current_job_id as current_job_id,
  case when c.decision_use_blocked_at is null then p.archive_reason_type end as archive_reason_type,
  case when c.decision_use_blocked_at is null then p.archived_at end as archived_at,
  p.ashby_updated_at as ashby_updated_at,
  p.last_checked_at as last_checked_at,
  p.check_error_code as check_error_code,
  case when c.decision_use_blocked_at is null and p.status = 'Archived' and l.terminal_reason is distinct from 'subject_erasure' and not exists (select 1 from screening_v2.data_subject_requests d where d.candidate_id = l.candidate_id and d.request_type in ('restrict', 'delete') and d.request_status in ('pending', 'in_progress', 'fulfilled')) and not exists (select 1 from screening_v2.ashby_erased_application_links ea where ea.application_link_id = p.application_link_id) then ar.text end as archive_reason
from screening_v2.ashby_application_progress p
left join screening_v2.ashby_application_links l on l.id = p.application_link_id
left join screening_v2.candidates c on c.id = l.candidate_id
left join screening_v2.ashby_archive_reasons ar on ar.reason_id = p.archive_reason_id;
comment on view hiku_read.application_progress is 'The application''s CURRENT Ashby status and stage as the progress worker last read it (application_id = applications.id). archive_reason is the written reason Ashby shows for an Archived application (its catalogue text), null under a restriction or erasure request as on the Calibration page. Under a decision-use block status, stage and archive fields are null, as the Candidates list hides the TA decision.';

create or replace view hiku_read.ta_feedback as
select
  f.id as id,
  f.application_link_id as application_id,
  f.candidate_id as candidate_id,
  f.author_kind as author_kind,
  f.form_kind as form_kind,
  case when f.author_kind = 'ta' then f.author_name end as author_name,
  case when f.author_kind = 'ta' then f.form_title end as form_title,
  f.submitted_at as submitted_at,
  (f.submitted_at at time zone 'Asia/Kolkata')::date as submitted_on_ist,
  case when f.author_kind = 'ta' then f.overall_value end as overall_value,
  case when f.author_kind = 'ta' then f.overall_label end as overall_label,
  case when f.author_kind = 'ta' then f.answers end as answers,
  f.truncated as truncated
from screening_v2.ashby_ta_feedback f
join screening_v2.ashby_application_links l on l.id = f.application_link_id
join screening_v2.candidates c on c.id = f.candidate_id
where f.gone_at is null
  and l.candidate_id = f.candidate_id
  and c.decision_use_blocked_at is null
  and l.terminal_reason is distinct from 'subject_erasure'
  and not exists (
    select 1 from screening_v2.data_subject_requests d
     where d.candidate_id = f.candidate_id
       and d.request_type in ('restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled'))
  and not exists (select 1 from screening_v2.ashby_erased_application_links ea where ea.application_link_id = f.application_link_id);
comment on view hiku_read.ta_feedback is 'The feedback forms the talent team submitted in Ashby on an application (application_id = applications.id), as HIKU last copied them for the Calibration page: author_kind ta is a person (author, form, overall rating, answers); bot_christy and bot_r1 are HIKU''s own scorecards (date and kind only). answers is text people wrote. Left out: a candidate under a decision-use block or a restriction request. Check ta_feedback_reads for how complete the copy is.';

create or replace view hiku_read.ta_notes as
select
  n.id as id,
  n.candidate_id as candidate_id,
  n.external_candidate_id as ashby_candidate_id,
  n.author_kind as author_kind,
  n.author_name as author_name,
  n.noted_at as noted_at,
  (n.noted_at at time zone 'Asia/Kolkata')::date as noted_on_ist,
  n.is_private as is_private,
  case when not n.is_private then n.content_text end as content_text,
  n.truncated as truncated
from screening_v2.ashby_ta_notes n
join screening_v2.candidates c on c.id = n.candidate_id
where n.gone_at is null
  and n.author_kind <> 'bot'
  and c.decision_use_blocked_at is null
  and not exists (
    select 1 from screening_v2.data_subject_requests d
     where d.candidate_id = n.candidate_id
       and d.request_type in ('restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled'))
  -- 0206's match (n.external_candidate_id = l.external_candidate_id): only notes of the Ashby person a live
  -- application link of this candidate still points at (not after a re-link or an Ashby merge).
  and exists (
    select 1 from screening_v2.ashby_application_links l
     where l.candidate_id = n.candidate_id
       and l.external_candidate_id = n.external_candidate_id
       and l.terminal_reason is distinct from 'subject_erasure'
       and not exists (select 1 from screening_v2.ashby_erased_application_links ea where ea.application_link_id = l.id));
comment on view hiku_read.ta_notes is 'Notes staff wrote on the candidate in Ashby (candidate_id = candidates.id; ashby_candidate_id = applications.ashby_candidate_id), as HIKU last copied them for the Calibration page: author_kind ta (a person) or system. content_text is text people wrote; a private note shows only that it exists (is_private, no text). Only notes of the Ashby person a live application of this candidate points at. Left out: a candidate under a decision-use block or a restriction request.';

create or replace view hiku_read.ta_feedback_reads as
select
  s.application_link_id as application_id,
  (c.decision_use_blocked_at is not null) as decision_use_blocked,
  case when c.decision_use_blocked_at is null then s.last_read_at end as last_read_at,
  case when c.decision_use_blocked_at is null then s.feedback_complete end as feedback_complete,
  case when c.decision_use_blocked_at is null then s.notes_complete end as notes_complete,
  case when c.decision_use_blocked_at is null then s.check_error_code end as check_error_code
from screening_v2.ashby_ta_feedback_sync s
join screening_v2.ashby_application_links l on l.id = s.application_link_id
left join screening_v2.candidates c on c.id = l.candidate_id
where l.terminal_reason is distinct from 'subject_erasure'
  and not exists (
    select 1 from screening_v2.data_subject_requests d
     where d.candidate_id = l.candidate_id
       and d.request_type in ('restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled'))
  and not exists (select 1 from screening_v2.ashby_erased_application_links ea where ea.application_link_id = s.application_link_id);
comment on view hiku_read.ta_feedback_reads is 'How complete and fresh HIKU''s copy of the TA feedback and notes is, per application (application_id = applications.id): when it was last read from Ashby, whether that read had every feedback form (feedback_complete) and every note (notes_complete), and its last error code. Only applications whose Christy scorecard reached Ashby are copied. Under a decision-use block every field but the flag is null (the copy is withheld).';

-- Only hiku_reader reads the views (0201's statements, re-run for the new views).
revoke all on all tables in schema hiku_read from public, anon, authenticated, service_role;
grant select on all tables in schema hiku_read to hiku_reader;

notify pgrst, 'reload schema';
