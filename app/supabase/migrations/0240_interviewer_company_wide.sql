-- =====================================================================
-- 0240 - Interviewers read company-wide: the two owner limits that live in the database (M056).
--
-- WHY. An interviewer now sees and does on the six staff pages what an admin does (owner, 2026-12-22). The API
-- applies that itself. Two owner limits are in the database and would still hold an interviewer to their own rows:
--   1. candidate_bucket_rule_eval (0228): an interviewer's automatic bucket listed only their own candidates, and
--      a job mapped by someone else made it `stale`. Re-declared as 0228's body with ONE line changed, the
--      query's 'owner_id', now null for every role (it always was for an admin and a viewer).
--      interviewer-company-wide-migration.test.ts proves that this line is the only difference. Who may OPEN a
--      bucket is not decided here and does not change: its owner and the people it is shared with.
--   2. "scoped recruiter read call_sessions" (0007): the live call panel on the candidate page reads this table
--      with the user's own token, and phone sessions have no owner, so an interviewer's panel stayed silent.
--      Same policy (name, table, SELECT, authenticated); only the interviewer half loses its owner test. The
--      admin / viewer half is 0007's text. The role list stays an allow list: no membership, an inactive one or
--      any other role reads nothing. transcript_turns and assessments already let every active recruiter read.
--
-- NOT CHANGED: the roles and candidates policies (no page reads those tables with the user's token) and every
-- function that takes the owner scope as an argument (the API sends null).
--
-- ADDITIVE and re-runnable: no table, column, index, trigger, grant or row changes; no row changes owner. The
-- signature is 0228's, so its grants (service_role only) stay.
--
-- LOCKS. ALTER POLICY takes ACCESS EXCLUSIVE on call_sessions, which live calls write, so it is the LAST
-- statement (held only until the commit that follows it) and waits at most 3 s, because every read and write that
-- arrives behind it waits too. On a timeout (55P03) the whole file rolls back, the migrate job fails and the API
-- deploy is skipped; re-running Deploy (Fly) is safe. Release it when no call is live.
--
-- DEPLOY ORDER: either. An older API on this database: an interviewer's automatic bucket counts everybody who
-- matches, and that API still masks the people who are not theirs (0225 `o.can`). The new API on an older
-- database: both features stay as they were until this runs.
-- =====================================================================
set local lock_timeout = '3s';

-- 0228's declaration; only the 'owner_id' line differs (was: case when v_role = 'interviewer' then p_owner end).
create or replace function screening_v2.candidate_bucket_rule_eval(p_owner uuid, p_rule jsonb, p_today date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_role text;
  v_rule jsonb;
  v_today date := coalesce(p_today, (now() at time zone 'Asia/Kolkata')::date);
  a record;
  s record;
  q jsonb;
  p record;
  r record;
begin
  v_role := screening_v2.candidate_bucket_owner_role(p_owner);
  if v_role is null then
    return jsonb_build_object('paused', true);
  end if;
  begin
    v_rule := screening_v2.candidate_bucket_rule_clean(p_rule);
  exception when others then
    return jsonb_build_object('stale', 'filter');
  end;
  if v_rule is distinct from p_rule then
    return jsonb_build_object('stale', 'filter');
  end if;
  select * into a from screening_v2.candidate_bucket_rule_days(v_rule->'added', v_today);
  select * into s from screening_v2.candidate_bucket_rule_days(v_rule->'scored', v_today);
  q := jsonb_build_object(
    'owner_id', null::uuid,
    'staff', v_role in ('admin', 'interviewer'),
    'with_phone', false,
    'statuses', coalesce(v_rule->'statuses', '[]'::jsonb),
    'recommendations', coalesce(v_rule->'recommendations', '[]'::jsonb),
    'resume', coalesce(v_rule->'resume', '[]'::jsonb),
    'intake', coalesce(v_rule->'intake', '[]'::jsonb),
    'arriving', coalesce(v_rule->'arriving', 'false'::jsonb),
    'assessed', coalesce(v_rule->'assessed', 'false'::jsonb),
    'role_id', v_rule->'role_id',
    'job_id', v_rule->'job_id',
    'job_state', v_rule->'job_state',
    'review', v_rule->'review',
    'rubric', coalesce(v_rule->'rubric', '[]'::jsonb),
    'ta', coalesce(v_rule->'ta', '[]'::jsonb),
    'groups', coalesce(v_rule->'groups', '[]'::jsonb),
    'added_from', to_char(a.lo, 'YYYY-MM-DD'),
    'added_to', to_char(a.hi, 'YYYY-MM-DD'),
    'scored_from', to_char(s.lo, 'YYYY-MM-DD'),
    'scored_to', to_char(s.hi, 'YYYY-MM-DD'),
    'lead', v_rule->'lead',
    'terms', '[]'::jsonb,
    'phone_terms', '[]'::jsonb,
    'whole_phone', null,
    -- candidateListOrder with no sort: arrivals keep their place under `arriving` or a resume-review filter.
    'order', case when v_rule ? 'arriving' or v_rule ? 'resume' then 'arrivals_in_place' else 'default' end);
  begin
    select * into p from screening_v2.candidate_list_params(q);
    if v_rule ? 'job_id' and p.job_id is null then
      return jsonb_build_object('stale', 'job');
    end if;
    if v_rule ? 'rubric' then
      select * into r from screening_v2.candidate_list_rubric_resolve(q, p.owner_id, p.role_id, p.job_id, p.job_state);
      if (select coalesce(array_agg(t->>'key' order by t->>'key'), array[]::text[]) from jsonb_array_elements(r.ticks) t)
         is distinct from
         (select coalesce(array_agg(t->>'key' order by t->>'key'), array[]::text[]) from jsonb_array_elements(v_rule->'rubric') t) then
        return jsonb_build_object('stale', 'metric');
      end if;
    end if;
  exception when sqlstate '22023' then
    return jsonb_build_object('stale', 'filter');
  end;
  return jsonb_build_object('query', q);
end;
$$;

-- Last on purpose (see LOCKS).
alter policy "scoped recruiter read call_sessions"
  on screening_v2.call_sessions
  using (
    (select screening_v2._is_admin_or_viewer())
    or (select screening_v2._is_interviewer())
  );
