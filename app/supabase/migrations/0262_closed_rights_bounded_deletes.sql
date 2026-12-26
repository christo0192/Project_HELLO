-- 0262: three functions whose deletes the API may run, functions that start closed, and staff read tables
-- through the API only.
--
-- 1. The API's database connections load `safeupdate`, which refuses a DELETE or an UPDATE without a
--    WHERE, also inside a function. Three functions emptied a table that way, so a call through the API
--    failed: the hourly rebuild of the candidate list counts, the switch that turns the impact facts off,
--    and the purge of the TA feedback copy. They say `where true` now. Nothing else in them changes.
-- 2. Postgres lets PUBLIC execute every new function. The schema's default rule (0001, 0004) only adds
--    the server's right and cannot take that one away, so each migration had to revoke it by hand, and
--    some did not. The right is revoked where it is left, and PUBLIC no longer gets it: only the general
--    rule of the role that creates the functions can do that, so this holds for PUBLIC in every schema.
--    Rules that a schema has for named roles stay (Supabase keeps its own for schema `public`).
--    A function that signed-in staff must call needs an explicit grant to `authenticated`, as before. A
--    function outside `screening_v2` that the server must call needs one to `service_role`.
--
-- 3. Signed-in staff could read 19 tables straight from the database with their own login, past the rules
--    the API applies (it leaves out phone numbers for a viewer, for example). The web app reads three of
--    them, for the live call panel: call_sessions, transcript_turns and assessments. The right to read the
--    others is taken away. The row rules of those tables stay, for a right that may be given back.
--
-- Forward only. No table is read or written. To undo the rule for new functions and the third part (a
-- function that is closed here needs its own grant to be opened again):
--   alter default privileges grant execute on functions to public;
--   grant select on screening_v2.<table> to authenticated;

create or replace function screening_v2.candidate_list_cube_rebuild()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_wrong integer;
begin
  lock table screening_v2.candidate_list_cube in share row exclusive mode;

  with want as (
    select owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
           resume_review, intake_type, review_state, latest_score is not null as assessed, in_flight_shell,
           decision_blocked, count(*)::bigint as n, coalesce(sum(latest_score), 0) as score_sum
      from screening_v2.candidate_list_facts
     group by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12),
  have as (
    select owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
           resume_review, intake_type, review_state, assessed, in_flight_shell, decision_blocked, n, score_sum
      from screening_v2.candidate_list_cube_totals)
  select (select count(*) from (select * from want except select * from have) a)::integer
       + (select count(*) from (select * from have except select * from want) b)::integer
    into v_wrong;

  delete from screening_v2.candidate_list_cube where true;
  insert into screening_v2.candidate_list_cube (
    owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
    resume_review, intake_type, review_state, assessed, in_flight_shell, decision_blocked, n, score_sum)
  select owner_id, role_id, ashby_job_mapping_id, status_key, status_key_viewer, latest_recommendation,
         resume_review, intake_type, review_state, latest_score is not null, in_flight_shell, decision_blocked,
         count(*), coalesce(sum(latest_score), 0)
    from screening_v2.candidate_list_facts
   group by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12;

  return v_wrong;
end;
$$;

create or replace function screening_v2.ashby_ta_feedback_purge()
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_f integer;
  v_n integer;
  v_s integer;
begin
  delete from screening_v2.ashby_ta_feedback where true;
  get diagnostics v_f = row_count;
  delete from screening_v2.ashby_ta_notes where true;
  get diagnostics v_n = row_count;
  delete from screening_v2.ashby_ta_feedback_sync where true;
  get diagnostics v_s = row_count;
  return jsonb_build_object('feedback', v_f, 'notes', v_n, 'sync_rows', v_s);
end;
$$;

create or replace function screening_v2.impact_facts_disarm()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
set lock_timeout = '3s'
as $$
declare
  s record;
  v_dropped integer := 0;
  v_facts integer;
  v_marks integer;
  t text;
begin
  perform screening_v2.impact_facts_lock_sources('access exclusive');
  for s in select * from screening_v2.impact_facts_sources() order by ord loop
    foreach t in array array['trg_impact_facts_dirty_ins', 'trg_impact_facts_dirty_upd', 'trg_impact_facts_dirty_del'] loop
      if exists (select 1 from pg_trigger g where g.tgrelid = ('screening_v2.' || s.table_name)::regclass and g.tgname = t) then
        execute format('drop trigger %I on screening_v2.%I', t, s.table_name);
        v_dropped := v_dropped + 1;
      end if;
    end loop;
  end loop;
  drop index if exists screening_v2.idx_phone_engagements_session_id;
  drop index if exists screening_v2.idx_assessments_session_id;
  delete from screening_v2.impact_application_facts where true;
  get diagnostics v_facts = row_count;
  delete from screening_v2.impact_application_dirty where true;
  get diagnostics v_marks = row_count;
  return jsonb_build_object('status', 'disarmed', 'triggers_dropped', v_dropped,
                            'facts_deleted', v_facts, 'marks_deleted', v_marks);
end;
$$;

-- The server keeps its right through its own grant. A trigger function needs no right to fire.
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig
      from pg_proc p
     where p.pronamespace = 'screening_v2'::regnamespace
       and (p.proacl is null
            or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'))
  loop
    execute format('grant execute on function %s to service_role', f.sig);
    execute format('revoke execute on function %s from public', f.sig);
  end loop;
end;
$$;

alter default privileges revoke execute on functions from public;

revoke select on
  screening_v2.ats_sync_log, screening_v2.audit_events, screening_v2.call_queue, screening_v2.candidates,
  screening_v2.consent_records, screening_v2.consent_templates, screening_v2.data_subject_requests,
  screening_v2.erasure_exceptions, screening_v2.governance_audit, screening_v2.legal_holds,
  screening_v2.recording_integrity_events, screening_v2.recruiter_memberships, screening_v2.resumes,
  screening_v2.retention_policies, screening_v2.roles, screening_v2.sms_follow_ups
from authenticated;

notify pgrst, 'reload schema';
