-- 0206: the Calibration page's reads, proven on real Postgres.
--
-- Executed by scripts/test-calibration-reads.sh inside scripts/supabase-test.sh's local Supabase stack,
-- against the complete schema (every migration applied; never stubs). ONE transaction, rolled back; any
-- failed assertion raises and stops psql. The database may hold other suites' rows: the population needs
-- a 0205 sync row (only this test writes one, inside its own transaction), and every other count is
-- scoped to this test's own owners.
--
-- What it proves:
--   C1 posture: every function executable by service_role only.
--   C2 the agreement mapping: agree, disagree (bot Select, TA Reject; bot Reject, TA accepted),
--      borderline, withdrawn (archived by the candidate, never a TA reject) and pending.
--   C3 the population: no sync row, a restriction request and another facts version are left out; the
--      other version is counted in stale_rows; an owner sees only its own candidates.
--   C4 the filters (job, agreement, bot, TA), the total and the page.
--   C5 a list row: archive reason text, stage reached and furthest milestone from the intervals, TA cards
--      (bot and gone cards left out) with the newest's label and stage at submission, TA notes; no TA free
--      text anywhere in a list answer.
--   C6 facets: counts by agreement x bot x TA.
--   C7 the detail: TA cards with answers, bot cards as dates only, TA and system notes (never the bot's),
--      the stage path; null for another owner, a link outside the population.
--   C8 the candidate card's read.
--
-- Rows are made up ("Calibration candidate N"); no real name, text or id.

begin;

create schema _cal;
create table _cal.passed (label text primary key);

create function _cal.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'CALIBRATION FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _cal.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _cal.id(p_kind integer, n integer) returns uuid language sql immutable as $$
  select ('0f203000-0000-4000-8' || p_kind::text || '00-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _cal.cid(n integer) returns uuid language sql immutable as $$ select _cal.id(1, n) $$;
create function _cal.lid(n integer) returns uuid language sql immutable as $$ select _cal.id(2, n) $$;
create function _cal.sid(n integer) returns uuid language sql immutable as $$ select _cal.id(3, n) $$;

-- Candidate numbers of a rows answer, sorted.
create function _cal.ns(v jsonb) returns text language sql immutable as $$
  select coalesce(string_agg((right(e.r->>'candidate_id', 2))::int::text, ',' order by (right(e.r->>'candidate_id', 2))::int), '')
    from jsonb_array_elements(v->'rows') e(r)
$$;

create function _cal.rows(p_owner uuid, p_job uuid default null, p_agreement text default null,
                          p_bot text[] default null, p_ta text[] default null, p_limit integer default 50, p_offset integer default 0)
returns jsonb language sql as $$
  select screening_v2.calibration_rows(p_owner, 19, p_job, p_agreement, p_bot, p_ta, p_limit, p_offset)
$$;

create function _cal.agreement(n integer) returns text language sql as $$
  select b.agreement from screening_v2.calibration_base(null, 19) b where b.candidate_id = _cal.cid(n)
$$;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$$;
delete from screening_v2.ashby_ta_feedback;
delete from screening_v2.ashby_ta_notes;
delete from screening_v2.ashby_ta_feedback_sync;

insert into auth.users (id, email) values
  ('0f203000-0000-4000-8000-0000000000a1', 'calibration-owner-1@example.test'),
  ('0f203000-0000-4000-8000-0000000000a2', 'calibration-owner-2@example.test');
insert into screening_v2.roles (id, title) values ('0f203000-0000-4000-8000-0000000000b1', 'Calibration role');
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode, archived_at, label)
values
  ('0f203000-0000-4000-8000-0000000000e1', 'cal-job-1', '0f203000-0000-4000-8000-0000000000b1', '0f203000-0000-4000-8000-0000000000a1',
   'cal-christy', 'cal-christy', 'enabled', 'manual', 'phone_primary', null, 'Made up job one'),
  ('0f203000-0000-4000-8000-0000000000e2', 'cal-job-2', '0f203000-0000-4000-8000-0000000000b1', '0f203000-0000-4000-8000-0000000000a1',
   'cal-christy', 'cal-christy', 'enabled', 'manual', 'phone_primary', null, null);
insert into screening_v2.ashby_stage_catalog (stage_id, interview_plan_id, title, stage_type, order_in_plan, milestone, milestone_source) values
  ('cal-christy',  'cal-plan', 'Hello Christy', 'PreInterviewScreen', 1, 'christy',  'default'),
  ('cal-ta',       'cal-plan', 'TA Screen',     'Active',             2, 'other',    'default'),
  ('cal-r1',       'cal-plan', 'R1',            'Active',             3, 'r1',       'default'),
  ('cal-archived', 'cal-plan', 'Archived',      'Archived',           9, 'archived', 'default');
insert into screening_v2.ashby_archive_reasons (reason_id, text, reason_type) values
  ('cal-reason-org', 'Made up org reason', 'RejectedByOrg'),
  ('cal-reason-cand', 'Made up withdrawal', 'RejectedByCandidate');

-- The cases: n, bot, TA (as the list facts hold them), progress status, reason, owner, job, sync row,
-- facts version.
create table _cal.cases (n integer primary key, rec text, ta text, status text, reason text, owner integer,
                         job integer, sync boolean, version integer);
insert into _cal.cases values
  (1,  'advance', 'accepted', 'Hired',    null,              1, 1, true,  19),
  (2,  'advance', 'rejected', 'Archived', 'cal-reason-org',  1, 1, true,  19),
  (3,  'reject',  'accepted', 'Active',   null,              1, 1, true,  19),
  (4,  'reject',  'rejected', 'Archived', 'cal-reason-org',  1, 1, true,  19),
  (5,  'hold',    'rejected', 'Archived', 'cal-reason-org',  1, 2, true,  19),
  (6,  'advance', 'rejected', 'Archived', 'cal-reason-cand', 1, 1, true,  19),
  (7,  'hold',    'pending',  'Active',   null,              1, 1, true,  19),
  (8,  'advance', 'accepted', 'Hired',    null,              2, 1, true,  19),
  (9,  'advance', 'rejected', 'Archived', 'cal-reason-org',  1, 1, false, 19),
  (10, 'advance', 'rejected', 'Archived', 'cal-reason-org',  1, 1, true,  19),
  (11, 'advance', 'accepted', 'Hired',    null,              1, 1, true,  17);

insert into screening_v2.candidates (id, name, email, status, role_id, owner_id)
select _cal.cid(n), 'Calibration candidate ' || n, 'calibration.' || n || '@example.test', 'screened',
       '0f203000-0000-4000-8000-0000000000b1', ('0f203000-0000-4000-8000-0000000000a' || owner)::uuid
  from _cal.cases;
insert into screening_v2.call_sessions (id, candidate_id, mode, status)
select _cal.sid(n), _cal.cid(n), 'live', 'created' from _cal.cases;
insert into screening_v2.ashby_application_links
  (id, external_application_id, external_candidate_id, candidate_id, job_mapping_id, external_stage_id, session_id, intake_type)
select _cal.lid(n), 'cal-app-' || n, 'cal-person-' || n, _cal.cid(n), ('0f203000-0000-4000-8000-0000000000e' || job)::uuid,
       'cal-christy', _cal.sid(n), 'phone_parsing'
  from _cal.cases;
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id, archive_reason_id, archived_at, last_checked_at)
select _cal.lid(n), status, case when status = 'Archived' then 'cal-archived' when status = 'Hired' then 'cal-r1' else 'cal-ta' end,
       reason, case when status = 'Archived' then timestamptz '2026-12-10' + make_interval(hours => n) end, now()
  from _cal.cases;
insert into screening_v2.ashby_ta_feedback_sync (application_link_id, last_read_at, feedback_complete, notes_complete)
select _cal.lid(n), now(), true, true from _cal.cases where sync;
insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
values (_cal.cid(10), 'restrict', 'pending', '0f203000-0000-4000-8000-0000000000a1');
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, ashby_job_mapping_id, ta_decision,
   facts_version, source_stamp, source_claimed_at, latest_session_id)
select _cal.cid(n), '0f203000-0000-4000-8000-0000000000b1', ('0f203000-0000-4000-8000-0000000000a' || owner)::uuid,
       timestamptz '2026-12-01' + make_interval(mins => n), 'screened', 'screened', 'screened', false, 1,
       60, rec, 'not_reviewed', false, null, ('0f203000-0000-4000-8000-0000000000e' || job)::uuid, ta,
       version, md5('cal' || n), now(), _cal.sid(n)
  from _cal.cases;

-- Link 2's history: Christy, TA Screen, R1, then Archived.
insert into screening_v2.ashby_application_stage_intervals (application_link_id, history_id, stage_id, entered_at, left_at) values
  (_cal.lid(2), 'cal-h-1', 'cal-christy',  '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z'),
  (_cal.lid(2), 'cal-h-2', 'cal-ta',       '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z'),
  (_cal.lid(2), 'cal-h-3', 'cal-r1',       '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z'),
  (_cal.lid(2), 'cal-h-4', 'cal-archived', '2026-12-04T00:00:00Z', null);
-- Link 2's cards: one TA card (in TA Screen), our bot's card, a gone TA card.
insert into screening_v2.ashby_ta_feedback
  (ashby_feedback_id, application_link_id, candidate_id, author_kind, form_kind, author_name, form_title, submitted_at,
   overall_value, overall_label, answers, content_hash, gone_at) values
  ('cal-fb-ta', _cal.lid(2), _cal.cid(2), 'ta', 'other', 'Made Up Reviewer', 'Made up TA form', '2026-12-02T12:00:00Z',
   '1', 'Strong No', '[{"title": "Why", "type": "RichText", "text": "Made up answer text"}]', md5('a'), null),
  ('cal-fb-bot', _cal.lid(2), _cal.cid(2), 'bot_christy', 'christy', null, 'Made up bot form', '2026-12-01T12:00:00Z',
   '4', 'Strong Yes', '[{"title": "Summary", "type": "RichText", "text": "Made up bot text"}]', md5('b'), null),
  ('cal-fb-gone', _cal.lid(2), _cal.cid(2), 'ta', 'other', 'Made Up Reviewer', 'Made up TA form', '2026-12-03T12:00:00Z',
   '4', 'Strong Yes', '[]', md5('c'), now());
insert into screening_v2.ashby_ta_notes
  (ashby_note_id, candidate_id, external_candidate_id, author_kind, author_name, noted_at, is_private, content_text, content_hash, gone_at) values
  ('cal-n-ta', _cal.cid(2), 'cal-person-2', 'ta', 'Made Up Reviewer', '2026-12-04T10:00:00Z', true, 'Made up note text', md5('n1'), null),
  ('cal-n-sys', _cal.cid(2), 'cal-person-2', 'system', null, '2026-12-01T10:00:00Z', false, 'Made up system text', md5('n2'), null),
  ('cal-n-bot', _cal.cid(2), 'cal-person-2', 'bot', 'Made Up Bot', '2026-12-01T11:00:00Z', false, 'Made up bot note', md5('n3'), null),
  ('cal-n-gone', _cal.cid(2), 'cal-person-2', 'ta', 'Made Up Reviewer', '2026-12-05T10:00:00Z', false, 'Made up gone note', md5('n4'), now());

-- ═══ C1 posture ════════════════════════════════════════════════════════════
select _cal.ok('C1 ' || r || ' cannot run ' || f, not has_function_privilege(r, f, 'execute'))
  from unnest(array[
    'screening_v2.calibration_base(uuid, integer)',
    'screening_v2.calibration_base_scoped(uuid, integer, uuid)',
    'screening_v2.calibration_detail_scoped(uuid, uuid, integer, uuid)',
    'screening_v2.calibration_stale_rows(uuid, integer)',
    'screening_v2.calibration_stage_reached(uuid)',
    'screening_v2.calibration_rows(uuid, integer, uuid, text, text[], text[], integer, integer)',
    'screening_v2.calibration_facets(uuid, integer, uuid)',
    'screening_v2.calibration_detail(uuid, uuid, integer)',
    'screening_v2.calibration_candidate(uuid, uuid, integer)']) f,
       unnest(array['anon', 'authenticated']) r;
select _cal.ok('C1 service_role runs ' || f, has_function_privilege('service_role', f, 'execute'))
  from unnest(array[
    'screening_v2.calibration_rows(uuid, integer, uuid, text, text[], text[], integer, integer)',
    'screening_v2.calibration_facets(uuid, integer, uuid)',
    'screening_v2.calibration_detail(uuid, uuid, integer)',
    'screening_v2.calibration_candidate(uuid, uuid, integer)']) f;

-- ═══ C2 the agreement mapping ══════════════════════════════════════════════
select _cal.ok('C2 advance + accepted = agree', _cal.agreement(1) = 'agree');
select _cal.ok('C2 advance + rejected = disagree (bot Select, TA Reject)', _cal.agreement(2) = 'disagree');
select _cal.ok('C2 reject + accepted = disagree', _cal.agreement(3) = 'disagree');
select _cal.ok('C2 reject + rejected = agree', _cal.agreement(4) = 'agree');
select _cal.ok('C2 hold + rejected = borderline', _cal.agreement(5) = 'borderline');
select _cal.ok('C2 archived by the candidate = withdrawn, never a TA reject', _cal.agreement(6) = 'withdrawn');
select _cal.ok('C2 TA pending = pending', _cal.agreement(7) = 'pending');

-- ═══ C3 the population ═════════════════════════════════════════════════════
select _cal.ok('C3 every owner: 1-8', _cal.ns(_cal.rows(null)) = '1,2,3,4,5,6,7,8', _cal.ns(_cal.rows(null)));
select _cal.ok('C3 owner 1 sees its own', _cal.ns(_cal.rows('0f203000-0000-4000-8000-0000000000a1')) = '1,2,3,4,5,6,7');
select _cal.ok('C3 owner 2 sees its own', _cal.ns(_cal.rows('0f203000-0000-4000-8000-0000000000a2')) = '8');
select _cal.ok('C3 no sync row, a restriction and another version are left out',
  _cal.agreement(9) is null and _cal.agreement(10) is null and _cal.agreement(11) is null);
select _cal.ok('C3 the other version counts as stale',
  (_cal.rows('0f203000-0000-4000-8000-0000000000a1')->>'stale_rows')::int = 1
  and (_cal.rows('0f203000-0000-4000-8000-0000000000a2')->>'stale_rows')::int = 0);

-- ═══ C4 filters and paging ═════════════════════════════════════════════════
select _cal.ok('C4 disagree', _cal.ns(_cal.rows(null, null, 'disagree')) = '2,3');
select _cal.ok('C4 bot Select, TA Reject', _cal.ns(_cal.rows(null, null, null, array['advance'], array['rejected'])) = '2,6');
select _cal.ok('C4 bot Reject', _cal.ns(_cal.rows(null, null, null, array['reject'])) = '3,4');
select _cal.ok('C4 TA pending', _cal.ns(_cal.rows(null, null, null, null, array['pending'])) = '7');
select _cal.ok('C4 withdrawn', _cal.ns(_cal.rows(null, null, 'withdrawn')) = '6');
select _cal.ok('C4 job 2', _cal.ns(_cal.rows(null, '0f203000-0000-4000-8000-0000000000e2')) = '5');
select _cal.ok('C4 a page of 3, the total of all',
  jsonb_array_length(_cal.rows(null, null, null, null, null, 3, 0)->'rows') = 3
  and (_cal.rows(null, null, null, null, null, 3, 0)->>'total')::int = 8
  and jsonb_array_length(_cal.rows(null, null, null, null, null, 3, 6)->'rows') = 2);
select _cal.ok('C4 newest activity first',
  (_cal.rows(null, null, null, null, null, 1, 0)->'rows'->0->>'candidate_id') = _cal.cid(6)::text,
  (_cal.rows(null, null, null, null, null, 1, 0)->'rows'->0->>'candidate_id'));

-- ═══ C5 a list row ═════════════════════════════════════════════════════════
create table _cal.r2 as select e.r from jsonb_array_elements(_cal.rows(null, null, 'disagree')->'rows') e(r) where e.r->>'candidate_id' = _cal.cid(2)::text;
select _cal.ok('C5 reason, status, job', (select r->>'archive_reason_text' = 'Made up org reason' and r->>'archive_reason_type' = 'rejected_by_org'
  and r->>'ashby_status' = 'Archived' and r->>'job_name' = 'Made up job one' and r->>'bot' = 'advance' and r->>'ta' = 'rejected'
  and r->>'candidate_name' = 'Calibration candidate 2' from _cal.r2));
select _cal.ok('C5 stage reached and furthest milestone', (select r->'stage_reached'->'stage'->>'title' = 'R1'
  and r->'stage_reached'->>'furthest_milestone' = 'r1' from _cal.r2), (select r::text from _cal.r2));
select _cal.ok('C5 TA cards: the bot and the gone one left out', (select (r->>'ta_cards')::int = 1
  and r->'newest_card'->>'overall_label' = 'Strong No' and r->'newest_card'->>'stage_title' = 'TA Screen' from _cal.r2));
select _cal.ok('C5 TA notes: system, bot and gone left out', (select (r->>'ta_notes')::int = 1 from _cal.r2));
select _cal.ok('C5 read state', (select (r->'read'->>'feedback_complete')::boolean from _cal.r2));
select _cal.ok('C5 no TA free text in any list answer',
  position('Made up answer' in _cal.rows(null)::text) = 0 and position('Made up note' in _cal.rows(null)::text) = 0
  and position('Made up system' in _cal.rows(null)::text) = 0 and position('Made up bot' in _cal.rows(null)::text) = 0);
select _cal.ok('C5 a row with no card', (select (r->>'ta_cards')::int = 0 and r->'newest_card' = 'null'::jsonb
  from jsonb_array_elements(_cal.rows(null)->'rows') e(r) where r->>'candidate_id' = _cal.cid(1)::text));

-- ═══ C6 facets ═════════════════════════════════════════════════════════════
select _cal.ok('C6 facets', (select (f->>'total')::int = 8
  and f->'by' @> '[{"agreement": "disagree", "bot": "advance", "ta": "rejected", "count": 1},
                   {"agreement": "withdrawn", "bot": "advance", "ta": "rejected", "count": 1},
                   {"agreement": "agree", "bot": "advance", "ta": "accepted", "count": 2}]'::jsonb
  and jsonb_array_length(f->'by') = 7
  from (select screening_v2.calibration_facets(null, 19, null) as f) x),
  (select screening_v2.calibration_facets(null, 19, null)::text));
select _cal.ok('C6 facets under a job', (select (f->>'total')::int = 1
  from (select screening_v2.calibration_facets(null, 19, '0f203000-0000-4000-8000-0000000000e2') as f) x));

-- ═══ C7 the detail ═════════════════════════════════════════════════════════
create table _cal.d2 as select screening_v2.calibration_detail(_cal.lid(2), null, 19) as d;
select _cal.ok('C7 the TA card with its answers and stage', (select jsonb_array_length(d->'cards') = 1
  and d->'cards'->0->>'stage_title' = 'TA Screen' and d->'cards'->0->'answers'->0->>'text' = 'Made up answer text'
  and d->'cards'->0->>'author_name' = 'Made Up Reviewer' from _cal.d2));
select _cal.ok('C7 bot cards as dates only', (select jsonb_array_length(d->'bot_cards') = 1
  and d->'bot_cards'->0 ? 'submitted_at' and not (d->'bot_cards'->0 ? 'answers') from _cal.d2));
select _cal.ok('C7 notes: TA and system, newest first, never the bot''s', (select jsonb_array_length(d->'notes') = 2
  and d->'notes'->0->>'text' = 'Made up note text' and (d->'notes'->0->>'is_private')::boolean
  and d->'notes'->1->>'author_kind' = 'system' and position('Made up bot note' in d::text) = 0 from _cal.d2));
select _cal.ok('C7 the stage path', (select jsonb_array_length(d->'stages') = 4 from _cal.d2));
select _cal.ok('C7 another owner gets nothing', screening_v2.calibration_detail(_cal.lid(2), '0f203000-0000-4000-8000-0000000000a2', 19) is null);
select _cal.ok('C7 outside the population gets nothing',
  screening_v2.calibration_detail(_cal.lid(9), null, 19) is null and screening_v2.calibration_detail(_cal.lid(10), null, 19) is null
  and screening_v2.calibration_detail(_cal.lid(11), null, 19) is null);

-- ═══ C8 the candidate card ═════════════════════════════════════════════════
select _cal.ok('C8 the candidate''s covered application',
  jsonb_array_length(screening_v2.calibration_candidate(_cal.cid(2), null, 19)->'items') = 1
  and screening_v2.calibration_candidate(_cal.cid(2), null, 19)->'items'->0->>'link_id' = _cal.lid(2)::text);
select _cal.ok('C8 another owner''s candidate: nothing',
  jsonb_array_length(screening_v2.calibration_candidate(_cal.cid(2), '0f203000-0000-4000-8000-0000000000a2', 19)->'items') = 0);
select _cal.ok('C8 a candidate outside the population: nothing',
  jsonb_array_length(screening_v2.calibration_candidate(_cal.cid(9), null, 19)->'items') = 0);
select _cal.ok('C8 the narrow read answers exactly the page''s detail (S6)',
  screening_v2.calibration_candidate(_cal.cid(2), null, 19)->'items'->0 = screening_v2.calibration_detail(_cal.lid(2), null, 19));
select _cal.ok('C8 the narrow base is the population''s row for that candidate (S6)',
  (select count(*) from screening_v2.calibration_base_scoped(null, 19, _cal.cid(2))) = 1
  and (select b.link_id = _cal.lid(2) and b.agreement = 'disagree' from screening_v2.calibration_base_scoped(null, 19, _cal.cid(2)) b)
  and (select count(*) from screening_v2.calibration_base_scoped(null, 19, null)) = (select count(*) from screening_v2.calibration_base(null, 19)));
select _cal.ok('C8 stale counts only that candidate''s row: another candidate''s other version does not block it (S6)',
  (screening_v2.calibration_candidate(_cal.cid(2), null, 19)->>'stale_rows')::int = 0
  and (_cal.rows(null)->>'stale_rows')::int >= 1);
select _cal.ok('C8 the candidate whose facts are of another version is stale',
  (screening_v2.calibration_candidate(_cal.cid(11), null, 19)->>'stale_rows')::int = 1);

do $$
begin
  raise notice 'CALIBRATION: % assertions passed', (select count(*) from _cal.passed);
end;
$$;

rollback;
