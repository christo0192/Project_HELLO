-- 0212: one person on a NEW job — the Christy tag and the duplicate hold — proven on real Postgres.
--
-- Executed by scripts/test-ashby-tag-new-application.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete schema (every migration applied; never stubs). ONE transaction, rolled
-- back; any failed assertion raises and stops psql.
--
-- What it proves:
--   T1 posture: every 0212 function (the re-declared ensure and verdict included) is executable by
--      service_role only, security definer with a pinned search_path.
--   T2 the tag rule, one person per case. A job none of the person's other applications is on
--      supersedes the old result at once, whatever the new application's call state (admitted, just
--      imported with no engagement, held, blocked by routing, archived); a job the person already
--      applied to (the result's, or another: the review's R5) supersedes only once admitted to calling
--      (held, not yet admitted, cancelled undialled, blocked by routing: the old verdict stays). Unchanged: one application, a new result
--      on the new application, a "not interested" there, a re-screen on the same link, AI Interview
--      and public booking links, an old result newer than the new application, an erased new link.
--   T3 the enqueue: only when superseded, one key per link (idempotent), refusals (terminal, paused,
--      drift, archived, AI Interview, public booking, no Ashby person, one application), paused only
--      when asked, a dry run writes nothing.
--   T4 the tag backfill list: one row per person (the newest open application waiting on its result),
--      scope, order, limit, already_enqueued, writes nothing.
--   T5 the duplicate hold (ensure): the SAME job still holds (parity, also through an archived and
--      re-added mapping of that job); a DIFFERENT job of the same agent is not held and becomes
--      eligible; and the two applications of one person on one phone line still never ring at once
--      (admit's Guard A: call in flight; Guard B: dialled today), both scoped to the line.
--   T6 the hold release list and 0114's release: same-job holds are never releasable; closed, not live,
--      archived (not Active in Hello Christy) holds are skipped with their reason; a releasable
--      cross-job hold is released once (no second cycle, consent and number checks still run), a
--      repeat answers not_held, and it leaves the list.
--
-- Rows are made up ("Tag clear candidate N"). Every check is scoped to this test's own rows.

begin;

create schema _tna_tests;

create function _tna_tests.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'TAG NEW APPLICATION FAIL: % (%)', p_label, p_detail;
  end if;
end;
$$;

-- Ids: kind 1 candidate, 2 link, 3 session, 4 engagement, 5 assessment, 6 second session, 7 second engagement.
create function _tna_tests.id(p_kind integer, n integer) returns uuid language sql immutable as $$
  select ('0f9b0000-0000-4000-8' || p_kind::text || '00-' || lpad(n::text, 12, '0'))::uuid
$$;

create function _tna_tests.mid(p_name text) returns uuid language sql immutable as $$
  select case p_name
    when 'enabled'   then '0f9b0000-0000-4000-8000-0000000000e1'
    when 'paused'    then '0f9b0000-0000-4000-8000-0000000000e2'
    when 'archived'  then '0f9b0000-0000-4000-8000-0000000000e3'
    when 'drift'     then '0f9b0000-0000-4000-8000-0000000000e4'
    when 'interview' then '0f9b0000-0000-4000-8000-0000000000e5'
    when 'enabled2'  then '0f9b0000-0000-4000-8000-0000000000e6'
    when 'old7'      then '0f9b0000-0000-4000-8000-0000000000e7'
    when 'new7'      then '0f9b0000-0000-4000-8000-0000000000e8'
  end::uuid
$$;

create function _tna_tests.t(p_days numeric) returns timestamptz language sql immutable as $$
  select timestamptz '2026-10-01 00:00:00+00' + make_interval(secs => (p_days * 86400)::double precision)
$$;

-- One application: a candidate row, a session and an Ashby link (person = Ashby candidate id). The
-- link carries its mapping's Ashby job id, as an import writes it.
create function _tna_tests.app(n integer, p_person text, p_mapping text, p_imported numeric,
                               p_intake text default 'resume_parsing')
returns uuid language plpgsql as $$
begin
  insert into screening_v2.candidates (id, name, email, status, role_id, owner_id)
  values (_tna_tests.id(1, n), 'Tag clear candidate ' || n, 'tag.clear.' || n || '@example.test', 'queued',
          '0f9b0000-0000-4000-8000-0000000000b1', '0f9b0000-0000-4000-8000-0000000000a1');
  insert into screening_v2.call_sessions (id, candidate_id, mode, status)
  values (_tna_tests.id(3, n), _tna_tests.id(1, n), 'live', 'created');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_candidate_id, candidate_id, job_mapping_id, external_job_id,
     external_stage_id, intake_type, created_at)
  values (_tna_tests.id(2, n), 'tna-app-' || n, p_person, _tna_tests.id(1, n), _tna_tests.mid(p_mapping),
          (select external_job_id from screening_v2.ashby_job_mappings where id = _tna_tests.mid(p_mapping)),
          'tna-christy', p_intake, _tna_tests.t(p_imported));
  return _tna_tests.id(2, n);
end;
$$;

-- The link's (first) phone engagement, on its session. Terminal states get a terminal time.
create function _tna_tests.eng(n integer, p_state text, p_reason text default null, p_dialled boolean default true,
                               p_at numeric default null)
returns void language plpgsql as $$
begin
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, state, state_reason, session_id, last_attempt_at, terminal_at, cycle_number)
  values (_tna_tests.id(4, n), _tna_tests.id(2, n), _tna_tests.id(1, n), p_state, p_reason, _tna_tests.id(3, n),
          case when p_dialled then _tna_tests.t(coalesce(p_at, 0)) end,
          case when p_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
               then _tna_tests.t(coalesce(p_at, 0)) end,
          1);
end;
$$;

create function _tna_tests.assess(n integer, p_rec text, p_at numeric, p_session_kind integer default 3)
returns void language plpgsql as $$
begin
  insert into screening_v2.assessments
    (id, session_id, candidate_id, source, overall_score, recommendation, provenance, evidence_grade, evidence_reason,
     evidence_answered, evidence_planned, created_at)
  values (_tna_tests.id(case when p_session_kind = 6 then 7 else 5 end, n), _tna_tests.id(p_session_kind, n),
          _tna_tests.id(1, n), 'phone', 40, p_rec,
          '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"tna-assert","timestamp":"2026-10-01T00:00:00Z"}'::jsonb,
          'decision', 'complete_call', 5, 5, _tna_tests.t(p_at));
end;
$$;

create function _tna_tests.v(n integer, p_person text) returns jsonb language sql stable as $$
  select screening_v2.ashby_candidate_tag_verdict(_tna_tests.id(2, n), p_person)
$$;

-- T5/T6: one application ready for the phone (a dialable number on the given line, full consent, no
-- resume needed, submitted), its first-cycle engagement in p_state.
create function _tna_tests.phone_app(n integer, p_person text, p_line text, p_mapping text,
                                     p_state text default 'pending_prereqs', p_reason text default null)
returns uuid language plpgsql as $$
begin
  insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, phone_e164, phone_valid)
  values (_tna_tests.id(1, n), 'Tag clear candidate ' || n, 'tag.clear.' || n || '@example.test', 'queued',
          '0f9b0000-0000-4000-8000-0000000000b1', '0f9b0000-0000-4000-8000-0000000000a1',
          '+91984' || p_line, true);
  insert into screening_v2.consent_records (candidate_id, status, consents, version)
  values (_tna_tests.id(1, n), 'granted',
          '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[], '2026-08-04.1');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_candidate_id, candidate_id, job_mapping_id, external_job_id,
     external_stage_id, intake_type, submitted_at, created_at)
  values (_tna_tests.id(2, n), 'tna-app-' || n, p_person, _tna_tests.id(1, n), _tna_tests.mid(p_mapping),
          (select external_job_id from screening_v2.ashby_job_mappings where id = _tna_tests.mid(p_mapping)),
          'tna-christy', 'phone_parsing', timestamptz '2026-12-14 04:00:00+00', timestamptz '2026-12-14 04:00:00+00');
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, state, state_reason, cycle_number)
  values (_tna_tests.id(4, n), _tna_tests.id(2, n), _tna_tests.id(1, n), '0f9b0000-0000-4000-8000-0000000000b1',
          p_state, p_reason, 1);
  -- Active in the job's AI screening stage, by the progress worker's read.
  insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id)
  values (_tna_tests.id(2, n), 'Active', 'tna-christy');
  return _tna_tests.id(4, n);
end;
$$;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$$;

insert into auth.users (id, email) values ('0f9b0000-0000-4000-8000-0000000000a1', 'tag-clear-owner@example.test');
insert into screening_v2.roles (id, title) values ('0f9b0000-0000-4000-8000-0000000000b1', 'Tag clear role');

insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
   screening_mode, archived_at, mapping_kind)
values
  (_tna_tests.mid('enabled'),  'tna-job-1', '0f9b0000-0000-4000-8000-0000000000b1', '0f9b0000-0000-4000-8000-0000000000a1',
   'tna-christy', 'tna-ta', 'enabled', 'manual', 'phone_primary', null, 'screening'),
  (_tna_tests.mid('enabled2'), 'tna-job-2', '0f9b0000-0000-4000-8000-0000000000b1', '0f9b0000-0000-4000-8000-0000000000a1',
   'tna-christy', 'tna-ta', 'enabled', 'manual', 'phone_primary', null, 'screening'),
  (_tna_tests.mid('paused'),   'tna-job-3', '0f9b0000-0000-4000-8000-0000000000b1', '0f9b0000-0000-4000-8000-0000000000a1',
   'tna-christy', 'tna-ta', 'paused', 'manual', 'phone_primary', null, 'screening'),
  (_tna_tests.mid('archived'), 'tna-job-4', '0f9b0000-0000-4000-8000-0000000000b1', '0f9b0000-0000-4000-8000-0000000000a1',
   'tna-christy', 'tna-ta', 'paused', 'manual', 'phone_primary', now() - interval '3 days', 'screening'),
  (_tna_tests.mid('drift'),    'tna-job-5', '0f9b0000-0000-4000-8000-0000000000b1', '0f9b0000-0000-4000-8000-0000000000a1',
   'tna-christy', 'tna-ta', 'drift', 'manual', 'phone_primary', null, 'screening'),
  -- One Ashby job (tna-job-7) mapped twice: an archived mapping and the live one re-added after it.
  (_tna_tests.mid('old7'),     'tna-job-7', '0f9b0000-0000-4000-8000-0000000000b1', '0f9b0000-0000-4000-8000-0000000000a1',
   'tna-christy', 'tna-ta', 'paused', 'manual', 'phone_primary', now() - interval '9 days', 'screening'),
  (_tna_tests.mid('new7'),     'tna-job-7', '0f9b0000-0000-4000-8000-0000000000b1', '0f9b0000-0000-4000-8000-0000000000a1',
   'tna-christy', 'tna-ta', 'enabled', 'manual', 'phone_primary', null, 'screening');
insert into screening_v2.ashby_job_mappings (id, external_job_id, role_id, owner_id, status, delivery_mode, mapping_kind)
values (_tna_tests.mid('interview'), 'tna-job-6', null, '0f9b0000-0000-4000-8000-0000000000a1', 'enabled', 'manual', 'r1_interview');

-- The tag cases. Person pN; the OLD application is N01, the NEW one N02 (and N03). 'enabled' and the OLD
-- application share tna-job-1 (the SAME job); 'enabled2' is tna-job-2 (a DIFFERENT job, same agent).
-- 1: one application, verdict Reject.
select _tna_tests.app(101, 'tna-p1', 'enabled', -10);
select _tna_tests.eng(101, 'completed', null, true, 1);
select _tna_tests.assess(101, 'reject', 1);
-- 2: old Reject; a newer application on a DIFFERENT job, admitted (eligible, not dialled yet).
select _tna_tests.app(201, 'tna-p2', 'enabled', -10);
select _tna_tests.eng(201, 'completed', null, true, 1);
select _tna_tests.assess(201, 'reject', 1);
select _tna_tests.app(202, 'tna-p2', 'enabled2', 5);
select _tna_tests.eng(202, 'eligible', null, false);
-- 3: as 2, and the newer one then gets a Borderline.
select _tna_tests.app(301, 'tna-p3', 'enabled', -10);
select _tna_tests.eng(301, 'completed', null, true, 1);
select _tna_tests.assess(301, 'reject', 1);
select _tna_tests.app(302, 'tna-p3', 'enabled2', 5);
select _tna_tests.eng(302, 'completed', null, true, 6);
select _tna_tests.assess(302, 'hold', 6);
-- 4: as 2, and the newer one says not interested.
select _tna_tests.app(401, 'tna-p4', 'enabled', -10);
select _tna_tests.eng(401, 'completed', null, true, 1);
select _tna_tests.assess(401, 'advance', 1);
select _tna_tests.app(402, 'tna-p4', 'enabled2', 5);
select _tna_tests.eng(402, 'cancelled', 'candidate_not_interested', true, 6);
-- 5: a different job, dialled, never reached, then archived (terminal).
select _tna_tests.app(501, 'tna-p5', 'enabled', -10);
select _tna_tests.eng(501, 'completed', null, true, 1);
select _tna_tests.assess(501, 'reject', 1);
select _tna_tests.app(502, 'tna-p5', 'enabled2', 5);
select _tna_tests.eng(502, 'awaiting_retry', null, true, 6);
update screening_v2.ashby_application_links set terminal_state = 'withdrawn' where id = _tna_tests.id(2, 502);
-- 6: the SAME job, held as a duplicate (never called): the old verdict stays.
select _tna_tests.app(601, 'tna-p6', 'enabled', -10);
select _tna_tests.eng(601, 'completed', null, true, 1);
select _tna_tests.assess(601, 'reject', 1);
select _tna_tests.app(602, 'tna-p6', 'enabled', 5);
select _tna_tests.eng(602, 'pending_prereqs', 'duplicate_application', false);
-- 20: a DIFFERENT job, held as a duplicate under the old rule: superseded at once.
select _tna_tests.app(2001, 'tna-p20', 'enabled', -10);
select _tna_tests.eng(2001, 'completed', null, true, 1);
select _tna_tests.assess(2001, 'reject', 1);
select _tna_tests.app(2002, 'tna-p20', 'enabled2', 5);
select _tna_tests.eng(2002, 'pending_prereqs', 'duplicate_application', false);
-- 7: a re-screen on the SAME link: cycle 1 Reject, cycle 2 admitted and waiting.
select _tna_tests.app(701, 'tna-p7', 'enabled', -10);
select _tna_tests.eng(701, 'completed', null, true, 1);
select _tna_tests.assess(701, 'reject', 1);
insert into screening_v2.call_sessions (id, candidate_id, mode, status)
values (_tna_tests.id(6, 701), _tna_tests.id(1, 701), 'live', 'created');
insert into screening_v2.phone_engagements
  (id, application_link_id, candidate_id, state, session_id, cycle_number, created_at)
values (_tna_tests.id(7, 701), _tna_tests.id(2, 701), _tna_tests.id(1, 701), 'eligible', _tna_tests.id(6, 701), 2,
        _tna_tests.t(5));
-- 8: newer applications that are an AI Interview link and a public booking import, both "admitted"
--    (their insert triggers refuse engagements, so this test sets them aside for the fixture only).
select _tna_tests.app(801, 'tna-p8', 'enabled', -10);
select _tna_tests.eng(801, 'completed', null, true, 1);
select _tna_tests.assess(801, 'reject', 1);
select _tna_tests.app(802, 'tna-p8', 'interview', 5);
select _tna_tests.app(803, 'tna-p8', 'enabled2', 6, 'r1_public_booking');
alter table screening_v2.phone_engagements disable trigger user;
select _tna_tests.eng(802, 'eligible', null, false);
select _tna_tests.eng(803, 'eligible', null, false);
alter table screening_v2.phone_engagements enable trigger user;
-- 9: the SAME job, imported but not yet admitted (no engagement yet), and one parked on a missing
--    phone number (pending_prereqs): the old verdict stays.
select _tna_tests.app(901, 'tna-p9', 'enabled', -10);
select _tna_tests.eng(901, 'completed', null, true, 1);
select _tna_tests.assess(901, 'reject', 1);
select _tna_tests.app(902, 'tna-p9', 'enabled', 5);
select _tna_tests.app(903, 'tna-p9', 'enabled', 6);
select _tna_tests.eng(903, 'pending_prereqs', 'phone_invalid', false);
-- 21: a DIFFERENT job, just imported (no engagement yet): superseded at import.
select _tna_tests.app(2101, 'tna-p21', 'enabled', -10);
select _tna_tests.eng(2101, 'completed', null, true, 1);
select _tna_tests.assess(2101, 'reject', 1);
select _tna_tests.app(2102, 'tna-p21', 'enabled2', 5);
-- 10: the old application was scored AFTER the new one was imported (the old result is the newest event).
select _tna_tests.app(1001, 'tna-p10', 'enabled', -10);
select _tna_tests.eng(1001, 'completed', null, true, 8);
select _tna_tests.assess(1001, 'reject', 8);
select _tna_tests.app(1002, 'tna-p10', 'enabled2', 5);
select _tna_tests.eng(1002, 'eligible', null, false);
-- 11: the old result is a clear "not interested"; a newer application admitted and waiting. Its engagement is
--     the newest one, so 0168's rule (the newest engagement decides) already answers no_assessment today.
select _tna_tests.app(1101, 'tna-p11', 'enabled', -10);
select _tna_tests.eng(1101, 'cancelled', 'candidate_not_interested', true, 1);
select _tna_tests.app(1102, 'tna-p11', 'enabled2', 5);
select _tna_tests.eng(1102, 'scheduled', null, true, 6);
-- 19: the old result is a clear "not interested" and still the newest engagement; a newer application on a
--     different job with no engagement yet.
select _tna_tests.app(1901, 'tna-p19', 'enabled', -10);
select _tna_tests.eng(1901, 'cancelled', 'candidate_not_interested', true, 1);
select _tna_tests.app(1902, 'tna-p19', 'enabled2', 5);
-- 12: the newer application was erased (on the erasure list): ignored.
select _tna_tests.app(1201, 'tna-p12', 'enabled', -10);
select _tna_tests.eng(1201, 'completed', null, true, 1);
select _tna_tests.assess(1201, 'reject', 1);
select _tna_tests.app(1202, 'tna-p12', 'enabled2', 5);
select _tna_tests.eng(1202, 'eligible', null, false);
insert into screening_v2.ashby_erased_application_links (application_link_id) values (_tna_tests.id(2, 1202));
-- 13: the newer application is on a PAUSED job (backfill scope), admitted and waiting.
select _tna_tests.app(1301, 'tna-p13', 'enabled', -20);
select _tna_tests.eng(1301, 'completed', null, true, -19);
select _tna_tests.assess(1301, 'hold', -19);
select _tna_tests.app(1302, 'tna-p13', 'paused', 2);
select _tna_tests.eng(1302, 'eligible', null, false);
-- 14: two newer waiting applications: the backfill lists the newest one only (1403 is on the SAME job,
--     admitted).
select _tna_tests.app(1401, 'tna-p14', 'enabled', -10);
select _tna_tests.eng(1401, 'completed', null, true, 1);
select _tna_tests.assess(1401, 'advance', 1);
select _tna_tests.app(1402, 'tna-p14', 'enabled2', 3);
select _tna_tests.eng(1402, 'abandoned_no_answer', 'no_answer_budget_exhausted', true, 4);
select _tna_tests.app(1403, 'tna-p14', 'enabled', 7);
select _tna_tests.eng(1403, 'eligible', null, false);
-- 15: newer applications on a DRIFT and on an ARCHIVED mapping (different jobs: the tag clears, but no
--     operation could run there, so the backfill does not list them).
select _tna_tests.app(1501, 'tna-p15', 'enabled', -10);
select _tna_tests.eng(1501, 'completed', null, true, 1);
select _tna_tests.assess(1501, 'reject', 1);
select _tna_tests.app(1502, 'tna-p15', 'drift', 5);
select _tna_tests.eng(1502, 'eligible', null, false);
select _tna_tests.app(1503, 'tna-p15', 'archived', 6);
select _tna_tests.eng(1503, 'eligible', null, false);
-- 16: a newer application with no Ashby person id (pre-0114), admitted; linked to nobody.
select _tna_tests.app(1601, null, 'enabled', 5);
select _tna_tests.eng(1601, 'eligible', null, false);
-- 17: the SAME job, cancelled before any dial (never called): not counted.
select _tna_tests.app(1701, 'tna-p17', 'enabled', -10);
select _tna_tests.eng(1701, 'completed', null, true, 1);
select _tna_tests.assess(1701, 'reject', 1);
select _tna_tests.app(1702, 'tna-p17', 'enabled', 5);
select _tna_tests.eng(1702, 'cancelled', 'application_terminal', false, 6);
-- 18: the SAME job, blocked by routing at import (0208 stage_conflict): never called, so not counted.
select _tna_tests.app(1801, 'tna-p18', 'enabled', -10);
select _tna_tests.eng(1801, 'completed', null, true, 1);
select _tna_tests.assess(1801, 'reject', 1);
select _tna_tests.app(1802, 'tna-p18', 'enabled', 6);
update screening_v2.ashby_application_links
   set routing_block = 'stage_conflict', routing_blocked_at = _tna_tests.t(6)
 where id = _tna_tests.id(2, 1802);
select _tna_tests.eng(1802, 'cancelled', 'stage_conflict', false, 6);
-- 23: a DIFFERENT job, blocked by routing at import before any engagement: counted at once.
select _tna_tests.app(2301, 'tna-p23', 'enabled', -10);
select _tna_tests.eng(2301, 'completed', null, true, 1);
select _tna_tests.assess(2301, 'reject', 1);
select _tna_tests.app(2302, 'tna-p23', 'enabled2', 6);
update screening_v2.ashby_application_links
   set routing_block = 'stage_conflict', routing_blocked_at = _tna_tests.t(6)
 where id = _tna_tests.id(2, 2302);
-- R5 (review): Reject on job 1, then Select on job 2 (the newest result, the tag), then the person RE-APPLIES
-- to job 1: that application is a same-job duplicate (held, never called). Job 1 is not new to the person,
-- so it must wait for admission: the Select stays.
select _tna_tests.app(9501, 'tna-r5', 'enabled', -20);
select _tna_tests.eng(9501, 'completed', null, true, -19);
select _tna_tests.assess(9501, 'reject', -19);
select _tna_tests.app(9502, 'tna-r5', 'enabled2', -10);
select _tna_tests.eng(9502, 'completed', null, true, 1);
select _tna_tests.assess(9502, 'advance', 1);
select _tna_tests.app(9503, 'tna-r5', 'enabled', 5);
select _tna_tests.eng(9503, 'pending_prereqs', 'duplicate_application', false);
-- R5b: the same, but the re-application to job 1 is admitted to calling (released or never held): counted.
select _tna_tests.app(9601, 'tna-r5b', 'enabled', -20);
select _tna_tests.eng(9601, 'completed', null, true, -19);
select _tna_tests.assess(9601, 'reject', -19);
select _tna_tests.app(9602, 'tna-r5b', 'enabled2', -10);
select _tna_tests.eng(9602, 'completed', null, true, 1);
select _tna_tests.assess(9602, 'advance', 1);
select _tna_tests.app(9603, 'tna-r5b', 'enabled', 5);
select _tna_tests.eng(9603, 'eligible', null, false);
-- 22: the SAME job, admitted (eligible): counted.
select _tna_tests.app(2201, 'tna-p22', 'enabled', -10);
select _tna_tests.eng(2201, 'completed', null, true, 1);
select _tna_tests.assess(2201, 'hold', 1);
select _tna_tests.app(2202, 'tna-p22', 'enabled', 4);
select _tna_tests.eng(2202, 'awaiting_retry', null, true, 6);

-- ═══ T1 posture ════════════════════════════════════════════════════════════
do $$
declare
  f text;
  r text;
begin
  foreach f in array array[
    'screening_v2.ashby_links_same_job(uuid, uuid)',
    'screening_v2.ashby_link_awaits_result(uuid)',
    'screening_v2.ashby_link_admitted_to_calling(uuid)',
    'screening_v2.ashby_result_link(uuid[], uuid)',
    'screening_v2.ashby_has_newer_application(uuid[], uuid, uuid, text, timestamptz, uuid)',
    'screening_v2.phone_hold_same_job_blocker(uuid)',
    'screening_v2.ensure_ashby_phone_engagement(uuid, timestamptz)',
    'screening_v2.ashby_candidate_tag_verdict(uuid, text)',
    'screening_v2.enqueue_ashby_new_application_tag(uuid, uuid, boolean, boolean, timestamptz)',
    'screening_v2.ashby_new_application_tag_backfill_rows(boolean, integer)',
    'screening_v2.ashby_cross_job_hold_release_rows(integer)'] loop
    foreach r in array array['anon', 'authenticated'] loop
      perform _tna_tests.ok('T1 ' || r || ' may not execute ' || f, not has_function_privilege(r, f, 'execute'));
    end loop;
    perform _tna_tests.ok('T1 service_role may execute ' || f, has_function_privilege('service_role', f, 'execute'));
    perform _tna_tests.ok('T1 PUBLIC holds no execute grant on ' || f,
      (select p.proacl is not null
              and not exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE')
         from pg_proc p where p.oid = f::regprocedure));
    perform _tna_tests.ok('T1 security definer with a pinned search_path: ' || f,
      (select p.prosecdef and p.proconfig @> array['search_path=pg_catalog, screening_v2']
         from pg_proc p where p.oid = f::regprocedure));
  end loop;
end;
$$;

-- ═══ T2 the tag rule ═══════════════════════════════════════════════════════
do $$
declare
  v jsonb;
  k text[];
begin
  v := _tna_tests.v(101, 'tna-p1');
  perform _tna_tests.ok('T2 one application: unchanged (ok, its verdict)',
    v->>'status' = 'ok' and v->>'recommendation' = 'reject', v::text);

  v := _tna_tests.v(201, 'tna-p2');
  perform _tna_tests.ok('T2 a different job, admitted: superseded, asked from the OLD link',
    v->>'status' = 'superseded_by_new_application' and v->>'superseded_status' = 'ok', v::text);
  perform _tna_tests.ok('T2 superseded carries today''s ok answer for the switch off',
    v->>'recommendation' = 'reject' and (v->>'assessment_id')::uuid = _tna_tests.id(5, 201)
      and (v->>'assessment_created_at')::timestamptz = _tna_tests.t(1)
      and v->>'evidence_grade' = 'decision'
      and (v->>'link_count')::int = 2 and (v->>'session_count')::int = 2, v::text);
  select array_agg(x order by x) into k from jsonb_object_keys(v) x;
  perform _tna_tests.ok('T2 superseded ok answer: today''s keys plus superseded_status only',
    k = array['assessment_created_at', 'assessment_id', 'evidence_grade', 'link_count', 'recommendation',
              'session_count', 'status', 'superseded_status'], array_to_string(k, ','));
  v := _tna_tests.v(202, 'tna-p2');
  perform _tna_tests.ok('T2 the same answer asked from the NEW link',
    v->>'status' = 'superseded_by_new_application' and v->>'recommendation' = 'reject', v::text);
  v := screening_v2.ashby_candidate_tag_verdict(_tna_tests.id(2, 201));
  perform _tna_tests.ok('T2 without the Ashby person id the other application is not found: unchanged',
    v->>'status' = 'ok', v::text);

  v := _tna_tests.v(301, 'tna-p3');
  perform _tna_tests.ok('T2 the newer application got a verdict: the new one wins',
    v->>'status' = 'ok' and v->>'recommendation' = 'hold', v::text);
  v := _tna_tests.v(401, 'tna-p4');
  perform _tna_tests.ok('T2 the newer application said not interested: not_interested',
    v->>'status' = 'not_interested', v::text);
  v := _tna_tests.v(501, 'tna-p5');
  perform _tna_tests.ok('T2 a different job, archived unscreened: still superseded (old tag not restored)',
    v->>'status' = 'superseded_by_new_application', v::text);

  v := _tna_tests.v(601, 'tna-p6');
  perform _tna_tests.ok('T2 the SAME job, duplicate-held: the old verdict stays',
    v->>'status' = 'ok' and v->>'recommendation' = 'reject', v::text);
  v := _tna_tests.v(602, 'tna-p6');
  perform _tna_tests.ok('T2 ... also asked from the held link', v->>'status' = 'ok', v::text);
  v := _tna_tests.v(2001, 'tna-p20');
  perform _tna_tests.ok('T2 a DIFFERENT job, held under the old rule: superseded at once',
    v->>'status' = 'superseded_by_new_application', v::text);

  v := _tna_tests.v(701, 'tna-p7');
  perform _tna_tests.ok('T2 a re-screen on the same link: unchanged',
    v->>'status' = 'ok' and v->>'recommendation' = 'reject', v::text);
  v := _tna_tests.v(801, 'tna-p8');
  perform _tna_tests.ok('T2 an AI Interview link and a public booking link are ignored',
    v->>'status' = 'ok' and v->>'recommendation' = 'reject', v::text);
  v := _tna_tests.v(901, 'tna-p9');
  perform _tna_tests.ok('T2 the SAME job not yet admitted (no engagement, or pending_prereqs): unchanged',
    v->>'status' = 'ok', v::text);
  v := _tna_tests.v(2101, 'tna-p21');
  perform _tna_tests.ok('T2 a DIFFERENT job, just imported (no engagement): superseded at import',
    v->>'status' = 'superseded_by_new_application' and v->>'recommendation' = 'reject', v::text);
  v := _tna_tests.v(1002, 'tna-p10');
  perform _tna_tests.ok('T2 an old result newer than the new application: unchanged',
    v->>'status' = 'ok' and v->>'recommendation' = 'reject', v::text);

  v := _tna_tests.v(1101, 'tna-p11');
  perform _tna_tests.ok('T2 an old "not interested" + newer admitted application: no_assessment already (0168 rule)',
    v->>'status' = 'no_assessment', v::text);
  v := _tna_tests.v(1901, 'tna-p19');
  perform _tna_tests.ok('T2 an old "not interested" (newest engagement) + a newer application on another job: superseded, status not_interested',
    v->>'status' = 'superseded_by_new_application' and v->>'superseded_status' = 'not_interested'
      and v->>'recommendation' is null, v::text);
  select array_agg(x order by x) into k from jsonb_object_keys(v) x;
  perform _tna_tests.ok('T2 superseded not_interested answer: today''s keys plus superseded_status only',
    k = array['link_count', 'session_count', 'status', 'superseded_status'], array_to_string(k, ','));

  v := _tna_tests.v(1201, 'tna-p12');
  perform _tna_tests.ok('T2 an erased newer application is ignored', v->>'status' = 'ok', v::text);
  v := _tna_tests.v(1501, 'tna-p15');
  perform _tna_tests.ok('T2 different jobs on drift / archived mappings: superseded', v->>'status' = 'superseded_by_new_application', v::text);
  v := _tna_tests.v(1701, 'tna-p17');
  perform _tna_tests.ok('T2 the SAME job, cancelled before any dial: not counted', v->>'status' = 'ok', v::text);
  v := _tna_tests.v(1801, 'tna-p18');
  perform _tna_tests.ok('T2 the SAME job, blocked by routing (stage_conflict, never called): not counted',
    v->>'status' = 'ok' and v->>'recommendation' = 'reject', v::text);
  v := _tna_tests.v(2301, 'tna-p23');
  perform _tna_tests.ok('T2 a DIFFERENT job, blocked by routing: superseded at once',
    v->>'status' = 'superseded_by_new_application' and v->>'recommendation' = 'reject', v::text);
  v := _tna_tests.v(9502, 'tna-r5');
  perform _tna_tests.ok('T2 R5 a held re-application to a job already applied to keeps the newer Select (other job)',
    v->>'status' = 'ok' and v->>'recommendation' = 'advance', v::text);
  v := _tna_tests.v(9503, 'tna-r5');
  perform _tna_tests.ok('T2 R5 ... also asked from the held re-application', v->>'status' = 'ok', v::text);
  perform _tna_tests.ok('T2 R5 the enqueue at import does not fire for it',
    (screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 9503), null, false, true))->>'status' = 'not_superseded');
  v := _tna_tests.v(9602, 'tna-r5b');
  perform _tna_tests.ok('T2 R5b the re-application admitted to calling: superseded',
    v->>'status' = 'superseded_by_new_application' and v->>'recommendation' = 'advance', v::text);
  v := _tna_tests.v(2201, 'tna-p22');
  perform _tna_tests.ok('T2 the SAME job, admitted: superseded', v->>'status' = 'superseded_by_new_application', v::text);

  perform _tna_tests.ok('T2 same job: by Ashby job id, or by mapping; never across jobs',
    screening_v2.ashby_links_same_job(_tna_tests.id(2, 601), _tna_tests.id(2, 602))
      and not screening_v2.ashby_links_same_job(_tna_tests.id(2, 201), _tna_tests.id(2, 202))
      and not screening_v2.ashby_links_same_job(_tna_tests.id(2, 201), gen_random_uuid()));
  perform _tna_tests.ok('T2 the result''s application: by the assessment''s session, or the newest engagement',
    screening_v2.ashby_result_link(array[_tna_tests.id(2, 201), _tna_tests.id(2, 202)], _tna_tests.id(5, 201)) = _tna_tests.id(2, 201)
      and screening_v2.ashby_result_link(array[_tna_tests.id(2, 1901), _tna_tests.id(2, 1902)], null) = _tna_tests.id(2, 1901));
  perform _tna_tests.ok('T2 no result time: never newer',
    not screening_v2.ashby_has_newer_application(array[_tna_tests.id(2, 201)], _tna_tests.id(2, 201), null, 'tna-p2', null, null));
end;
$$;

-- ═══ T3 the enqueue ═══════════════════════════════════════════════════════
do $$
declare
  r jsonb;
  c_key constant text := 'ashby:recommendation_tag:';
  v_ops bigint;
  v_audit bigint;
begin
  perform _tna_tests.ok('T3 invalid request', (screening_v2.enqueue_ashby_new_application_tag(null, null))->>'status' = 'invalid_request');
  perform _tna_tests.ok('T3 unknown link', (screening_v2.enqueue_ashby_new_application_tag(gen_random_uuid(), null))->>'status' = 'not_found');

  select count(*) into v_ops from screening_v2.ashby_operations;
  select count(*) into v_audit from screening_v2.audit_events;
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 202), null, false, true);
  perform _tna_tests.ok('T3 dry run: would_enqueue', r->>'status' = 'would_enqueue', r::text);
  perform _tna_tests.ok('T3 dry run wrote nothing',
    (select count(*) from screening_v2.ashby_operations) = v_ops
      and (select count(*) from screening_v2.audit_events) = v_audit);

  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 202), null);
  perform _tna_tests.ok('T3 superseded: inserted', r->>'status' = 'inserted', r::text);
  perform _tna_tests.ok('T3 one recommendation_tag operation with the new_application key, on the new link',
    (select count(*) from screening_v2.ashby_operations o
      where o.application_link_id = _tna_tests.id(2, 202) and o.operation_type = 'recommendation_tag'
        and o.operation_key = c_key || _tna_tests.id(2, 202)::text || ':new_application'
        and o.state = 'pending' and o.marker is null) = 1);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 202), null);
  perform _tna_tests.ok('T3 a repeat is idempotent (duplicate)', r->>'status' = 'duplicate', r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 202), null, false, true);
  perform _tna_tests.ok('T3 a dry run after it says duplicate', r->>'status' = 'duplicate', r::text);

  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 2102), null);
  perform _tna_tests.ok('T3 a different job at import (no engagement yet): inserted', r->>'status' = 'inserted', r::text);

  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 101), null);
  perform _tna_tests.ok('T3 one application: not_superseded, nothing enqueued',
    r->>'status' = 'not_superseded'
      and not exists (select 1 from screening_v2.ashby_operations o where o.application_link_id = _tna_tests.id(2, 101)), r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 602), null);
  perform _tna_tests.ok('T3 same job, duplicate-held: not_superseded', r->>'status' = 'not_superseded', r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 902), null);
  perform _tna_tests.ok('T3 same job at import: not_superseded (the admission trigger comes later)', r->>'status' = 'not_superseded', r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 302), null);
  perform _tna_tests.ok('T3 newest already has a result: not_superseded', r->>'status' = 'not_superseded', r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 502), null);
  perform _tna_tests.ok('T3 terminal link: blocked_terminal', r->>'status' = 'blocked_terminal', r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 802), null);
  perform _tna_tests.ok('T3 AI Interview link: not_screening', r->>'status' = 'not_screening', r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 803), null);
  perform _tna_tests.ok('T3 public booking link: not_screening', r->>'status' = 'not_screening', r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 1502), null, true);
  perform _tna_tests.ok('T3 drift mapping: mapping_inactive, also when paused ones are asked for', r->>'status' = 'mapping_inactive', r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 1503), null, true);
  perform _tna_tests.ok('T3 archived mapping: mapping_inactive, also when paused ones are asked for', r->>'status' = 'mapping_inactive', r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 1601), null);
  perform _tna_tests.ok('T3 no Ashby person id: person_unknown', r->>'status' = 'person_unknown', r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 1302), null);
  perform _tna_tests.ok('T3 paused mapping: mapping_inactive by default', r->>'status' = 'mapping_inactive', r::text);
  r := screening_v2.enqueue_ashby_new_application_tag(_tna_tests.id(2, 1302), null, true, true);
  perform _tna_tests.ok('T3 paused mapping asked for: would_enqueue on a dry run', r->>'status' = 'would_enqueue', r::text);
end;
$$;

-- ═══ T4 the tag backfill list ══════════════════════════════════════════════
do $$
declare
  v_rows text;
  v_paused text;
  v_ops bigint;
begin
  select count(*) into v_ops from screening_v2.ashby_operations;

  select string_agg((right(r.application_link_id::text, 12))::int::text || ':' || r.mapping_status || ':'
                    || r.superseded_status || ':' || coalesce(r.recommendation, '-') || ':' || r.already_enqueued::text,
                    ',' order by r.ord)
    into v_rows
    from (select b.*, row_number() over () ord
            from screening_v2.ashby_new_application_tag_backfill_rows(false, 1000) b
           where b.application_link_id::text like '0f9b0000-0000-4000-8200-%') r;
  -- Enabled only, oldest application first, then the link id: day 4 2202 (p22, same job, admitted); day 5
  -- 202 (p2, enqueued by T3), 1902 (p19, not interested), 2002 (p20, held on another job), 2102 (p21, just
  -- imported, enqueued by T3), 9603 (R5b, admitted re-application); day 6 2302 (p23, another job,
  -- routing-blocked); day 7 1403 (p14's newest; 1402 is not listed). Not listed: p5 (terminal), p6 / p9 /
  -- p17 / p18 / R5 (a job already applied to, not admitted), p15 (drift / archived), p11 (no_assessment),
  -- p13 (paused).
  perform _tna_tests.ok('T4 enabled scope: one row per person, the newest waiting application, oldest first',
    v_rows = '2202:enabled:ok:hold:false,202:enabled:ok:reject:true,1902:enabled:not_interested:-:false,'
          || '2002:enabled:ok:reject:false,2102:enabled:ok:reject:true,9603:enabled:ok:advance:false,'
          || '2302:enabled:ok:reject:false,1403:enabled:ok:advance:false',
    coalesce(v_rows, 'null'));

  select string_agg((right(r.application_link_id::text, 12))::int::text || ':' || r.mapping_status, ',' order by r.ord)
    into v_paused
    from (select b.*, row_number() over () ord
            from screening_v2.ashby_new_application_tag_backfill_rows(true, 1000) b
           where b.application_link_id::text like '0f9b0000-0000-4000-8200-%') r;
  perform _tna_tests.ok('T4 all scope: the paused job''s application too, listed first',
    v_paused like '1302:paused,2202:enabled,%', coalesce(v_paused, 'null'));
  perform _tna_tests.ok('T4 limit 1 answers at most one row',
    (select count(*) from screening_v2.ashby_new_application_tag_backfill_rows(true, 1)) <= 1);
  perform _tna_tests.ok('T4 limit 0 and null answer nothing',
    (select count(*) from screening_v2.ashby_new_application_tag_backfill_rows(true, 0)) = 0
      and (select count(*) from screening_v2.ashby_new_application_tag_backfill_rows(true, null)) = 0);
  perform _tna_tests.ok('T4 the list wrote nothing', (select count(*) from screening_v2.ashby_operations) = v_ops);
end;
$$;

-- ═══ T5 the duplicate hold: same job only; one line never rings twice ══════
-- Person tna-h (one phone line, 4000001): A has a live screen on tna-job-1. Then applications of the same
-- person on another candidate row: S (the SAME job, tna-job-1), R (tna-job-7 through the re-added
-- mapping, while A2 holds a live screen on tna-job-7's ARCHIVED mapping), D (a DIFFERENT job, tna-job-2,
-- same agent).
do $$
declare
  c_now constant timestamptz := '2026-12-14 06:00:00+00';   -- Monday 11:30 IST
  a uuid; a2 uuid; s uuid; rr uuid; d uuid; r jsonb; v_att uuid;
begin
  a  := _tna_tests.phone_app(5001, 'tna-h', '4000001', 'enabled', 'eligible');
  a2 := _tna_tests.phone_app(5002, 'tna-h7', '4000002', 'old7', 'eligible');
  s  := _tna_tests.phone_app(5003, 'tna-h', '4000001', 'enabled');
  rr := _tna_tests.phone_app(5004, 'tna-h7', '4000002', 'new7');
  d  := _tna_tests.phone_app(5005, 'tna-h', '4000001', 'enabled2');

  r := screening_v2.ensure_ashby_phone_engagement(_tna_tests.id(2, 5003), c_now);
  perform _tna_tests.ok('T5 the SAME job is still held (parity)', r->>'status' = 'duplicate_application'
    and (select state || '/' || state_reason from screening_v2.phone_engagements where id = s) = 'pending_prereqs/duplicate_application', r::text);
  r := screening_v2.ensure_ashby_phone_engagement(_tna_tests.id(2, 5004), c_now);
  perform _tna_tests.ok('T5 the same Ashby job through an archived and re-added mapping is still held',
    r->>'status' = 'duplicate_application', r::text);
  r := screening_v2.ensure_ashby_phone_engagement(_tna_tests.id(2, 5005), c_now);
  perform _tna_tests.ok('T5 a DIFFERENT job of the same agent is not held: eligible',
    r->>'status' = 'eligible'
      and (select state from screening_v2.phone_engagements where id = d) = 'eligible', r::text);
  perform _tna_tests.ok('T5 still one cycle on the cross-job application',
    (select count(*) from screening_v2.phone_engagements where application_link_id = _tna_tests.id(2, 5005)) = 1);

  -- Both of the person's applications are now in the queue on one line. Guard A: while A is on a call, D
  -- is refused, scoped to the line.
  r := screening_v2.admit_phone_attempt(a, 'initial', null, 60, c_now);
  perform _tna_tests.ok('T5 A is dialled', r->>'status' = 'ok', r::text);
  v_att := (r->>'attempt_id')::uuid;
  r := screening_v2.admit_phone_attempt(d, 'initial', null, 60, c_now + interval '10 seconds');
  perform _tna_tests.ok('T5 Guard A: the other job is not dialled while the line is on a call',
    r->>'status' = 'candidate_call_in_flight' and r->>'scope' = 'line', r::text);
  -- Guard B: A's call is over, but the line was dialled today.
  update screening_v2.phone_call_attempts set lease_expires_at = c_now + interval '1 second' where id = v_att;
  r := screening_v2.admit_phone_attempt(d, 'initial', null, 60, c_now + interval '20 minutes');
  perform _tna_tests.ok('T5 Guard B: the other job is not dialled again on the same line the same IST day',
    r->>'status' = 'candidate_daily_attempt_exists' and r->>'scope' = 'line', r::text);
end;
$$;

-- ═══ T6 the hold release list and 0114's release ═══════════════════════════
-- Old-rule holds (made before 0212) of applications on a DIFFERENT job than the live screen of the same
-- line: releasable (X), archived in Ashby (Y), on a paused job (Z), terminal (W). Plus the T5 same-job
-- holds (5003, 5004) and the T2 fixtures 602 and 9503 (R5; same job) and 2002 (another job, never read by
-- the progress worker), never releasable. One transaction, so every hold has the same creation time and the order
-- after the releasable rows is the engagement id.
do $$
declare
  c_now constant timestamptz := '2026-12-14 06:30:00+00';
  x uuid; y uuid; z uuid; w uuid; r jsonb; v_list text;
  c_actor constant uuid := '0f9b0000-0000-4000-8000-0000000000a1';
begin
  perform _tna_tests.phone_app(6001, 'tna-x', '4000011', 'enabled', 'eligible');
  x := _tna_tests.phone_app(6002, 'tna-x', '4000011', 'enabled2', 'pending_prereqs', 'duplicate_application');
  perform _tna_tests.phone_app(6011, 'tna-y', '4000012', 'enabled', 'eligible');
  y := _tna_tests.phone_app(6012, 'tna-y', '4000012', 'enabled2', 'pending_prereqs', 'duplicate_application');
  update screening_v2.ashby_application_progress set status = 'Archived' where application_link_id = _tna_tests.id(2, 6012);
  perform _tna_tests.phone_app(6021, 'tna-z', '4000013', 'enabled', 'eligible');
  z := _tna_tests.phone_app(6022, 'tna-z', '4000013', 'paused', 'pending_prereqs', 'duplicate_application');
  perform _tna_tests.phone_app(6031, 'tna-w', '4000014', 'enabled', 'eligible');
  w := _tna_tests.phone_app(6032, 'tna-w', '4000014', 'enabled2', 'pending_prereqs', 'duplicate_application');
  update screening_v2.ashby_application_links set terminal_state = 'withdrawn' where id = _tna_tests.id(2, 6032);

  select string_agg((right(h.application_link_id::text, 12))::int::text || ':' || coalesce(h.skip_reason, 'release'),
                    ',' order by h.ord)
    into v_list
    from (select l.*, row_number() over () ord from screening_v2.ashby_cross_job_hold_release_rows(1000) l
           where l.application_link_id::text like '0f9b0000-0000-4000-8200-%') h;
  perform _tna_tests.ok('T6 the list: releasable first, then each skip with its reason (same-job holds never releasable)',
    v_list = '6002:release,602:same_job_duplicate,2002:not_active_in_hello_christy,5003:same_job_duplicate,'
          || '5004:same_job_duplicate,6012:not_active_in_hello_christy,6022:job_not_live,6032:application_closed,'
          || '9503:same_job_duplicate',
    coalesce(v_list, 'null'));
  perform _tna_tests.ok('T6 the same-job guard', screening_v2.phone_hold_same_job_blocker(_tna_tests.id(4, 5003))
    and not screening_v2.phone_hold_same_job_blocker(x) and screening_v2.phone_hold_same_job_blocker(gen_random_uuid()));

  r := screening_v2.release_phone_identity_hold(x, c_actor, c_now);
  perform _tna_tests.ok('T6 0114''s release lifts the cross-job hold and re-runs the checks: eligible',
    r->>'status' = 'ok' and r->>'prerequisite_status' = 'eligible'
      and (select state from screening_v2.phone_engagements where id = x) = 'eligible', r::text);
  perform _tna_tests.ok('T6 no second cycle, one release row, one audit row',
    (select count(*) from screening_v2.phone_engagements where application_link_id = _tna_tests.id(2, 6002)) = 1
      and (select count(*) from screening_v2.phone_identity_hold_releases where engagement_id = x) = 1
      and (select count(*) from screening_v2.audit_events where action = 'phone_identity_hold_release' and target_id = x::text) = 1);
  r := screening_v2.release_phone_identity_hold(x, c_actor, c_now);
  perform _tna_tests.ok('T6 a repeat is not_held (idempotent)', r->>'status' = 'not_held', r::text);
  perform _tna_tests.ok('T6 the released hold leaves the list; the skipped ones stay held',
    not exists (select 1 from screening_v2.ashby_cross_job_hold_release_rows(1000) l where l.engagement_id = x)
      and (select count(*) from screening_v2.phone_engagements
            where id in (y, z, w, _tna_tests.id(4, 5003), _tna_tests.id(4, 5004))
              and state = 'pending_prereqs' and state_reason = 'duplicate_application') = 5);
  perform _tna_tests.ok('T6 the list limit', (select count(*) from screening_v2.ashby_cross_job_hold_release_rows(1)) <= 1
    and (select count(*) from screening_v2.ashby_cross_job_hold_release_rows(null)) = 0);
end;
$$;

do $$ begin raise notice 'TAG NEW APPLICATION: all assertions passed'; end; $$;

rollback;
