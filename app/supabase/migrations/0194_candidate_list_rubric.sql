-- 0194 (M045 S10b, dark): the rubric filter on the server-side Candidates list. The read model (0188)
-- stores each candidate's rubric ratings, and the list reads (0191) filter by them and count them.
-- Nothing reads any of it while CANDIDATE_LIST_MODE is not `server`; the legacy list is unchanged.
--
-- WHY. The Candidates page filters by the rating each rubric metric of the chosen job's agent got
-- (0183, rubricFilter.ts). With server mode on, any view with a job whose agent has a rubric still
-- downloaded every candidate, because the server held no ratings. Now it does.
--
-- WHAT.
--   §1 candidate_list_facts.rubric (jsonb, null): EXACTLY the legacy list row's `rubric`
--      ({role_id, ratings: {<metric key>: [<1..4 | null>, <definition fingerprint>]}}), null when the
--      latest non-R1 assessment is not a four-level role scorecard or a decision-use block hides it.
--      The API refresher writes it from assessment_rubrics (0183) for the latest assessment ids, with
--      the legacy list's own parsing (lib/candidate-rubric.ts). It is in no index: the page's
--      index-only reads do not grow.
--   §2 candidate_list_apply_v2 writes it: a NEW name, so an API built for this column can never write
--      through 0188's apply (which has no rubric) when it is deployed before this migration (its call
--      fails and nothing is stored; readiness stays false), and an older API keeps 0188's apply (it
--      writes its own older facts version, which readiness never takes as current). The source stamp
--      (0188) also covers each assessment's xmin, which every UPDATE changes, even one made with every
--      trigger disabled (a backfill), so a re-scored assessment is never taken for an unchanged one;
--      and the assessments update trigger also fires for a change of the scorecard columns
--      (schema_version, score_scale_max, scorecard_version_id, metric_results). An update of an
--      assessment column the trigger does not watch moves the stamp without a mark: the hourly drift
--      check then marks the candidate and reports it as unmarked drift (expected, harmless noise).
--   §3 the CURRENT definition of each metric is never stored: every read takes the chosen job's agent
--      (ashby_job_mappings.role_id) and that role's metrics from role_rubric_metrics (0183), once per
--      statement. A scorecard edit (a new active version) therefore moves earlier ratings out of the
--      counts and the filter on the very next read, with no rewrite and no dirty mark.
--   §4 the reads (successors of 0191's): page, facets, review-next and the Dashboard take the rubric
--      ticks; rows carry `rubric` (null at once for a candidate under a decision-use block, before the
--      refresher runs); facets answer the Rubric group, in one streaming pass of bounded memory, or skip
--      it when the query says rubric_group false.
--   §5 also: the booking type-ahead (candidate_list_pick) answers the four facts the booking panel's
--      status line reads (status, phone_state, phone_state_reason, dial_count), so it shows
--      "<status> (dialed N)" as it does on the legacy list.
--
-- MEANING (rubricFilter.ts, CandidatesPage.tsx). The filter applies only when a job is applied (the
-- page offers it: 0191 candidate_list_params) and its agent has a rubric. A tick on a metric the agent
-- does not offer is dropped: the agent's active metrics are offered, a retired one only when a
-- candidate of the scope (owner, role, job, job state) has a counted rating for it. A candidate matches
-- when its rubric is the agent's own (role_id) and, for every ticked metric, its rating is one of the
-- ticked levels AND was scored under the metric's current definition; several ticks on one metric
-- match any, several metrics must all match; a null level, an earlier definition or another role's
-- rubric never matches. The Rubric group counts over the scope only (owner, role, job, job state), not
-- the other filters, the search or the ticks: per metric, the counted ratings per level; `rated_total`
-- the candidates whose rubric is the agent's; `earlier_version` those with a rating on an offered metric
-- under an earlier definition.
--
-- PARAMETERS: 0191's $1..$25, and $26 the resolved ticks (jsonb: [{key, levels, def, retired}], the
-- definition filled in HERE from the current one, never taken from the request), $27 the agent role
-- (text), $28 the agent's metrics (jsonb, the Rubric group only).
--
-- LOCKS. FIRST, one statement-pair takes every table lock this migration needs, NOWAIT, retried for
-- about 3 s (0188's pattern), all or none: ACCESS EXCLUSIVE on candidate_list_facts (for the new column:
-- a catalog change only; only the refresher writes that table) and SHARE ROW EXCLUSIVE on assessments
-- (for CREATE OR REPLACE TRIGGER, which needs no more: never DROP TRIGGER, which would take ACCESS
-- EXCLUSIVE and queue behind every reader). So nothing waits while it holds another table's lock, and
-- no later statement needs a stronger lock than the one already held. A busy table fails the migration
-- with candidate_list_lock_busy and it is simply re-run. Everything after is function definitions,
-- which lock no table. The locks are held to the end (milliseconds).
--
-- ADDITIVE. One column, one new and some replaced functions, one replaced trigger; no row is written.
-- DEPLOY ORDER: migrations before the API, as always; §2's new name keeps the opposite order safe too.
-- Re-runnable. Rollback: CANDIDATE_LIST_MODE=legacy (nothing calls the reads); the refresher keeps the
-- column current. The API's facts version moves with this change (FACTS_DERIVATION_VERSION 2), so the
-- drift check marks every stored row and the refresher rebuilds them; the read model is not ready (the
-- web stays on the legacy list) until every row is of the new version.
set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- §0 FIRST: every table lock, all or none, never waiting (see LOCKS)
-- ═══════════════════════════════════════════════════════════════════════
do $lock$
declare
  v_try integer := 0;
begin
  loop
    begin
      -- One subtransaction: if the second lock is busy, the first is released with it.
      lock table screening_v2.candidate_list_facts in access exclusive mode nowait;
      lock table screening_v2.assessments in share row exclusive mode nowait;
      exit;
    exception when lock_not_available then
      v_try := v_try + 1;
      if v_try >= 60 then
        raise exception 'candidate_list_lock_busy' using
          hint = 'live work held candidate_list_facts or assessments for about 3 s; re-run the migration';
      end if;
      perform pg_sleep(0.05);
    end;
  end loop;
end;
$lock$;

-- 0188's trigger, also for a change of what the ratings are read from (0183 assessment_rubric).
-- CREATE OR REPLACE: SHARE ROW EXCLUSIVE, held already (DROP TRIGGER would need ACCESS EXCLUSIVE).
create or replace trigger trg_candidate_list_dirty_upd
  after update on screening_v2.assessments
  for each row
  when ((old.candidate_id, old.session_id, old.overall_score, old.recommendation, old.created_at,
         old.schema_version, old.score_scale_max, old.scorecard_version_id)
        is distinct from
        (new.candidate_id, new.session_id, new.overall_score, new.recommendation, new.created_at,
         new.schema_version, new.score_scale_max, new.scorecard_version_id)
        or old.metric_results is distinct from new.metric_results)
  execute function screening_v2.candidate_list_dirty_trigger();

-- ═══════════════════════════════════════════════════════════════════════
-- §1 the column
-- ═══════════════════════════════════════════════════════════════════════
alter table screening_v2.candidate_list_facts add column if not exists rubric jsonb null;
comment on column screening_v2.candidate_list_facts.rubric is
  '0194: the legacy list row''s rubric ({role_id, ratings: {key: [level|null, def]}}) or null; '
  'written by the API refresher from assessment_rubrics (0183). In no index.';

-- ═══════════════════════════════════════════════════════════════════════
-- §2 the refresher's writes, and what tells a re-scored assessment from an unchanged one
-- ═══════════════════════════════════════════════════════════════════════

-- 0188's apply under a new name, writing `rubric` too (an object or null; anything else refuses the
-- batch). 0188's candidate_list_apply stays as it was, for an API of the older facts version.
create or replace function screening_v2.candidate_list_apply_v2(
  p_token uuid,
  p_claimed_at timestamptz,
  p_version smallint,
  p_rows jsonb,
  p_missing uuid[] default '{}',
  p_unchanged uuid[] default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_written integer := 0;
  v_removed integer := 0;
  v_cleared integer := 0;
  v_done uuid[];
begin
  if p_token is null or p_claimed_at is null or p_version is null then
    raise exception 'candidate_list_apply_arguments' using errcode = '22023';
  end if;
  if jsonb_typeof(coalesce(p_rows, '[]'::jsonb)) <> 'array' then
    raise exception 'candidate_list_apply_rows' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) x
              where jsonb_typeof(x) <> 'object'
                 or coalesce(jsonb_typeof(x->'rubric'), 'null') not in ('object', 'null')) then
    raise exception 'candidate_list_apply_rows' using errcode = '22023';
  end if;

  -- Hold this claim's marks: a claim after a lease ran out cannot take them while this applies.
  perform 1 from screening_v2.candidate_list_dirty d where d.claim_token = p_token order by d.mark_id for update of d;

  insert into screening_v2.candidate_list_facts as f (
    candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked,
    latest_session_id, latest_recommendation, latest_score, resume_review, intake_type, ashby_job_mapping_id,
    dial_count, phone_state, phone_state_reason, last_dialed_at, review_state, reviewed_at, reviewed_by,
    in_flight_shell, waiting_since, rubric, facts_version, source_stamp, source_claimed_at, refreshed_at)
  select r.candidate_id, r.role_id, r.owner_id, r.created_at, r.status, r.status_key, r.status_key_viewer,
         r.decision_blocked, r.latest_session_id, r.latest_recommendation, r.latest_score, r.resume_review,
         r.intake_type, r.ashby_job_mapping_id, r.dial_count, r.phone_state, r.phone_state_reason,
         r.last_dialed_at, r.review_state, r.reviewed_at, r.reviewed_by, r.in_flight_shell, r.waiting_since,
         nullif(r.rubric, 'null'::jsonb), p_version, r.source_stamp, p_claimed_at, now()
    from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as r(
           candidate_id uuid, role_id uuid, owner_id uuid, created_at timestamptz, status text, status_key text,
           status_key_viewer text, decision_blocked boolean, latest_session_id uuid, latest_recommendation text,
           latest_score numeric, resume_review text, intake_type text, ashby_job_mapping_id uuid, dial_count integer,
           phone_state text, phone_state_reason text, last_dialed_at timestamptz, review_state text,
           reviewed_at timestamptz, reviewed_by uuid, in_flight_shell boolean, waiting_since timestamptz,
           rubric jsonb, source_stamp text)
    join screening_v2.candidates c on c.id = r.candidate_id
   where exists (select 1 from screening_v2.candidate_list_dirty d
                  where d.claim_token = p_token and d.candidate_id = r.candidate_id)
   order by r.candidate_id
  on conflict (candidate_id) do update
     set role_id = excluded.role_id, owner_id = excluded.owner_id, created_at = excluded.created_at,
         status = excluded.status, status_key = excluded.status_key, status_key_viewer = excluded.status_key_viewer,
         decision_blocked = excluded.decision_blocked, latest_session_id = excluded.latest_session_id,
         latest_recommendation = excluded.latest_recommendation, latest_score = excluded.latest_score,
         resume_review = excluded.resume_review, intake_type = excluded.intake_type,
         ashby_job_mapping_id = excluded.ashby_job_mapping_id, dial_count = excluded.dial_count,
         phone_state = excluded.phone_state, phone_state_reason = excluded.phone_state_reason,
         last_dialed_at = excluded.last_dialed_at, review_state = excluded.review_state,
         reviewed_at = excluded.reviewed_at, reviewed_by = excluded.reviewed_by,
         in_flight_shell = excluded.in_flight_shell, waiting_since = excluded.waiting_since,
         rubric = excluded.rubric,
         facts_version = excluded.facts_version, source_stamp = excluded.source_stamp,
         source_claimed_at = excluded.source_claimed_at, refreshed_at = excluded.refreshed_at
   where f.source_claimed_at <= excluded.source_claimed_at
     and (f.role_id, f.owner_id, f.created_at, f.status, f.status_key, f.status_key_viewer, f.decision_blocked,
          f.latest_session_id, f.latest_recommendation, f.latest_score, f.resume_review, f.intake_type,
          f.ashby_job_mapping_id, f.dial_count, f.phone_state, f.phone_state_reason, f.last_dialed_at,
          f.review_state, f.reviewed_at, f.reviewed_by, f.in_flight_shell, f.waiting_since, f.rubric,
          f.facts_version, f.source_stamp)
         is distinct from
         (excluded.role_id, excluded.owner_id, excluded.created_at, excluded.status, excluded.status_key,
          excluded.status_key_viewer, excluded.decision_blocked, excluded.latest_session_id,
          excluded.latest_recommendation, excluded.latest_score, excluded.resume_review, excluded.intake_type,
          excluded.ashby_job_mapping_id, excluded.dial_count, excluded.phone_state, excluded.phone_state_reason,
          excluded.last_dialed_at, excluded.review_state, excluded.reviewed_at, excluded.reviewed_by,
          excluded.in_flight_shell, excluded.waiting_since, excluded.rubric, excluded.facts_version,
          excluded.source_stamp);
  get diagnostics v_written = row_count;

  if p_missing is not null and cardinality(p_missing) > 0 then
    delete from screening_v2.candidate_list_facts f
     where f.candidate_id = any(p_missing)
       and not exists (select 1 from screening_v2.candidates c where c.id = f.candidate_id);
    get diagnostics v_removed = row_count;
  end if;

  v_done := array(select (x->>'candidate_id')::uuid from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) x)
            || coalesce(p_missing, '{}') || coalesce(p_unchanged, '{}');
  delete from screening_v2.candidate_list_dirty d where d.claim_token = p_token and d.candidate_id = any(v_done);
  get diagnostics v_cleared = row_count;

  return jsonb_build_object('written', v_written, 'removed', v_removed, 'marks_cleared', v_cleared);
end;
$$;

-- 0188's source stamp, now with each assessment's xmin: the ratings live in metric_results, which the
-- stamp does not hash (5 to 8 KB a row, read for every candidate by the hourly drift check), and every
-- UPDATE of the row gives it a new xmin, even with every trigger disabled, so a re-scored assessment
-- changes the stamp and is recomputed, never skipped as unchanged. (A dump and restore gives every row
-- a new xmin: one rebuild of the read model, nothing worse.)
create or replace function screening_v2.candidate_list_source_stamps(p_ids uuid[])
returns table (candidate_id uuid, source_stamp text)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
set datestyle = 'ISO, YMD'
as $$
  select c.id,
         md5(concat_ws('#',
           row(c.status, c.role_id, c.owner_id, c.created_at, c.decision_use_blocked_at, c.resume_id,
               c.name ~ '[^[:space:]]')::text,
           (select string_agg(row(a.id, a.session_id, a.overall_score, a.recommendation, a.created_at,
                                  s.interview_round_id is not null, a.xmin)::text, ';' order by a.id)
              from screening_v2.assessments a
              left join screening_v2.call_sessions s on s.id = a.session_id
             where a.candidate_id = c.id),
           (select string_agg(row(l.id, l.provider, l.updated_at, l.job_mapping_id, l.intake_type, i.state)::text,
                              ';' order by l.id)
              from screening_v2.ashby_application_links l
              left join screening_v2.ashby_resume_ingestions i on i.application_link_id = l.id
             where l.candidate_id = c.id),
           (select string_agg(row(e.id, e.cycle_number, e.created_at, e.state, e.state_reason,
                                  (select string_agg(row(t.id, t.state = 'abandoned', t.abandon_reason,
                                                         t.outcome_class, t.answered_at is not null,
                                                         t.admitted_at)::text, '/' order by t.id)
                                     from screening_v2.phone_call_attempts t
                                    where t.engagement_id = e.id))::text, ';' order by e.id)
              from screening_v2.phone_engagements e
             where e.candidate_id = c.id),
           (select string_agg(row(m.session_id, m.reviewed_at, m.reviewed_by)::text, ';' order by m.session_id)
              from screening_v2.phone_review_marks m
             where m.candidate_id = c.id)))
    from screening_v2.candidates c
   where c.id = any(p_ids);
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §3 the agent's rubric and the ticks (helpers, owner only)
-- ═══════════════════════════════════════════════════════════════════════

-- The applied job's agent (its mapping's role) and that agent's metrics, as GET /api/candidates/ashby-jobs
-- answers them (lib/candidate-rubric.ts loadRoleRubricMetrics: role_rubric_metrics in its order, a key or
-- definition of the wrong shape dropped, a repeated key kept once): [{key, def, retired}]. role_id is null
-- when no job is applied, the job has no role, or the role has no rubric (the page then offers no group).
create or replace function screening_v2.candidate_list_rubric_scope(p_job uuid, out role_id uuid, out metrics jsonb)
language plpgsql
stable
set search_path = pg_catalog, screening_v2
as $$
declare
  v_role uuid;
begin
  role_id := null;
  metrics := '[]'::jsonb;
  if p_job is null then
    return;
  end if;
  select mm.role_id into v_role from screening_v2.ashby_job_mappings mm where mm.id = p_job;
  if v_role is null then
    return;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('key', t.x->>'key', 'def', t.x->>'def',
                                               'retired', coalesce((t.x->'retired') = 'true'::jsonb, false))
                            order by t.ord), '[]'::jsonb)
    into metrics
    from (select distinct on (e.x->>'key') e.x, e.ord
            from jsonb_array_elements(coalesce(screening_v2.role_rubric_metrics(array[v_role])->(v_role::text), '[]'::jsonb))
                 with ordinality e(x, ord)
           where jsonb_typeof(e.x) = 'object'
             and jsonb_typeof(e.x->'key') = 'string' and (e.x->>'key') ~ '^[a-z][a-z0-9_]{1,62}$'
             and jsonb_typeof(e.x->'name') = 'string' and jsonb_typeof(e.x->'weight_bps') = 'number'
             and jsonb_typeof(e.x->'def') = 'string' and (e.x->>'def') ~ '^[0-9a-f]{12}$'
           order by e.x->>'key', e.ord) t;
  if jsonb_array_length(metrics) > 0 then
    role_id := v_role;
  end if;
end;
$$;

-- The request's ticks, checked: null or an array of at most 64 {key, levels} (a metric key, and 1 to 4
-- distinct levels 1..4); anything else is refused (22023, the API's 400; the API sends only this shape).
-- Answered for the metrics the agent offers by name, with each one's current definition and whether it
-- is retired: [{key, levels, def, retired}]. A key the agent does not have is dropped (the page's
-- pruneRubricSelection); whether a retired metric is offered depends on the scope's ratings and is
-- decided by candidate_list_rubric_resolve.
create or replace function screening_v2.candidate_list_rubric_ticks(p_value jsonb, p_metrics jsonb)
returns jsonb
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v jsonb;
begin
  if p_value is null or jsonb_typeof(p_value) = 'null' then
    return '[]'::jsonb;
  end if;
  if jsonb_typeof(p_value) <> 'array' or jsonb_array_length(p_value) > 64
     or exists (
       select 1 from jsonb_array_elements(p_value) e(x)
        where jsonb_typeof(e.x) <> 'object'
           or jsonb_typeof(e.x->'key') is distinct from 'string'
           or (e.x->>'key') !~ '^[a-z][a-z0-9_]{1,62}$'
           or jsonb_typeof(e.x->'levels') is distinct from 'array'
           or jsonb_array_length(e.x->'levels') not between 1 and 4
           or exists (select 1 from jsonb_array_elements(e.x->'levels') l(y)
                       where l.y not in ('1'::jsonb, '2'::jsonb, '3'::jsonb, '4'::jsonb))
           or (select count(distinct l.y) from jsonb_array_elements(e.x->'levels') l(y)) <> jsonb_array_length(e.x->'levels'))
     or (select count(distinct e.x->>'key') from jsonb_array_elements(p_value) e(x)) <> jsonb_array_length(p_value) then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('key', e.x->>'key', 'levels', e.x->'levels', 'def', m.y->>'def',
                                               'retired', m.y->'retired') order by e.i), '[]'::jsonb)
    into v
    from jsonb_array_elements(p_value) with ordinality e(x, i)
    join jsonb_array_elements(coalesce(p_metrics, '[]'::jsonb)) m(y) on m.y->>'key' = e.x->>'key';
  return v;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §4 the statement builders (successors of 0191's; owner only)
-- ═══════════════════════════════════════════════════════════════════════

-- 0191's filter predicate, with the rubric ticks ($26, $27) unless p_skip names `rubric`. Over the cube
-- (which has no rubric dimension) a tick can never be answered: the predicate is then "no ticks", and
-- every read takes the facts for a count the ticks narrow (candidate_list_total_sql's p_scan).
create or replace function screening_v2.candidate_list_where_sql(p_src text, p_skip text[], p_terms integer, p_phone boolean)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  a text;
  v text[] := array[]::text[];
  s text[] := coalesce(p_skip, array[]::text[]);
begin
  a := case p_src when 'facts' then 'f' when 'cube' then 'x' end;
  if a is null or p_terms is null or p_terms < 0 or p_terms > 50 or (a = 'x' and p_terms > 0) then
    raise exception 'candidate_list_where_arguments' using errcode = '22023';
  end if;
  v := v || format('($1::uuid is null or %s.owner_id = $1::uuid)', a);
  if a = 'f' then
    v := v || ('($1::uuid is null or not (f.candidate_id = any (array(' || screening_v2.candidate_list_moved_sql() || '))))')::text;
  end if;
  if not ('role' = any(s)) then
    v := v || format('($9::uuid is null or %s.role_id = $9::uuid)', a);
  end if;
  if not ('job' = any(s)) then
    v := v || '($10::uuid is null or m.id = $10::uuid)'::text;
  end if;
  if not ('job_state' = any(s)) then
    v := v || '($11::text is null or m.status = $11::text)'::text;
  end if;
  if not ('status' = any(s)) then
    v := v || format('(cardinality($3::text[]) = 0 or (case when $2::boolean then %1$s.status_key else %1$s.status_key_viewer end) = any($3::text[]))', a);
  end if;
  if not ('recommendation' = any(s)) then
    v := v || format('(cardinality($4::text[]) = 0 or %s.latest_recommendation = any($4::text[]))', a);
  end if;
  if not ('resume' = any(s)) then
    v := v || format('(cardinality($5::text[]) = 0 or %s.resume_review = any($5::text[]))', a);
  end if;
  if not ('intake' = any(s)) then
    v := v || format('(cardinality($6::text[]) = 0 or %s.intake_type = any($6::text[]))', a);
  end if;
  if not ('arriving' = any(s)) then
    v := v || format('(not $7::boolean or %s.in_flight_shell)', a);
  end if;
  if not ('assessed' = any(s)) then
    v := v || (case a when 'f' then '(not $8::boolean or f.latest_score is not null)' else '(not $8::boolean or x.assessed)' end)::text;
  end if;
  if not ('review' = any(s)) then
    v := v || format('($12::text is null or %s.review_state = $12::text)', a);
  end if;
  if not ('rubric' = any(s)) then
    if a = 'f' then
      -- rubricFilter.ts matchesRubricFilter: the agent's own rubric, and for every tick a rating at one of
      -- its levels scored under the metric's current definition. A missing key or a null level gives
      -- [null], which no levels array contains.
      v := v || ('(jsonb_array_length($26::jsonb) = 0 or (f.rubric->>''role_id'' = $27::text '
        || 'and not exists (select 1 from jsonb_array_elements($26::jsonb) rt(t) '
        || 'where not coalesce((f.rubric->''ratings''->(rt.t->>''key'')->>1) = (rt.t->>''def'') '
        || 'and (rt.t->''levels'') @> jsonb_build_array(f.rubric->''ratings''->(rt.t->>''key'')->0), false))))')::text;
    else
      v := v || '(jsonb_array_length($26::jsonb) = 0)'::text;
    end if;
  end if;
  if a = 'f' and p_terms > 0 and not ('search' = any(s)) then
    v := v || screening_v2.candidate_list_search_sql(p_terms, coalesce(p_phone, false));
  end if;
  return array_to_string(v, ' and ');
end;
$$;

-- 0191's row, with the facts' `rubric` (the legacy row's field, last as in the legacy row), null for a
-- candidate under a decision-use block now (the candidate row is joined already).
create or replace function screening_v2.candidate_list_row_sql()
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select 'jsonb_build_object(''id'', c.id, ''name'', c.name, ''email'', c.email, '
    || '''phone_e164'', case when $16::boolean then c.phone_e164 end, ''phone_valid'', c.phone_valid, '
    || '''skills'', c.skills, ''experience_years'', c.experience_years, ''status'', f.status, '
    || '''role_id'', f.role_id, ''created_at'', f.created_at, '
    || '''latest_recommendation'', f.latest_recommendation, ''latest_score'', f.latest_score, '
    || '''resume_review'', f.resume_review, ''intake_type'', f.intake_type, '
    || '''ashby_job_status'', m.status, ''ashby_job_id'', m.id, ''dial_count'', f.dial_count, '
    || '''phone_state'', f.phone_state, '
    || '''phone_state_reason'', case when $2::boolean then f.phone_state_reason end, '
    || '''last_dialed_at'', f.last_dialed_at, ''review_state'', f.review_state, '
    || '''reviewed_at'', f.reviewed_at, ''reviewed_by'', f.reviewed_by, '
    -- A decision-use block hides the ratings at once, before the refresher rewrites the facts.
    || '''rubric'', case when c.decision_use_blocked_at is null then f.rubric end)'
$$;

-- The list's total: from the cube unless p_scan (a search or rubric ticks), then over at most $25
-- matched facts rows. Replaces 0191's two-argument form.
create or replace function screening_v2.candidate_list_total_sql(p_terms integer, p_phone boolean, p_scan boolean)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
begin
  if not coalesce(p_scan, false) and p_terms = 0 then
    return 'select coalesce(sum(x.n), 0) from ' || screening_v2.candidate_list_from_sql('cube') || ' where '
      || screening_v2.candidate_list_where_sql('cube', null, 0, false);
  end if;
  return 'select count(*) from (select 1 from ' || screening_v2.candidate_list_from_sql('facts', p_terms > 0) || ' where '
    || screening_v2.candidate_list_where_sql('facts', null, p_terms, p_phone) || ' limit $25::integer) q';
end;
$$;
drop function if exists screening_v2.candidate_list_total_sql(integer, boolean);

-- The agent's rubric and the ticks as they apply to this query: candidate_list_rubric_scope, then the
-- ticks on metrics the agent offers. An active metric is offered; a retired one only when a candidate of
-- the scope (owner, role, job, job state) has a counted rating for it (offeredRubricMetrics), so a tick
-- on a retired metric nobody in the scope holds is dropped, as the page drops it. The ticks are checked
-- even when no job applies (a malformed request is refused either way).
create or replace function screening_v2.candidate_list_rubric_resolve(
  p_query jsonb,
  p_owner uuid,
  p_role uuid,
  p_job uuid,
  p_job_state text,
  out rubric_role uuid,
  out metrics jsonb,
  out ticks jsonb)
language plpgsql
stable
set search_path = pg_catalog, screening_v2
as $$
declare
  v_scope record;
  v_all jsonb;
  t jsonb;
  v_found boolean;
  v_kept jsonb := '[]'::jsonb;
begin
  select * into v_scope from screening_v2.candidate_list_rubric_scope(p_job);
  rubric_role := v_scope.role_id;
  metrics := v_scope.metrics;
  v_all := screening_v2.candidate_list_rubric_ticks(p_query->'rubric', metrics);
  ticks := '[]'::jsonb;
  if rubric_role is null then
    return;
  end if;
  for t in select e.x from jsonb_array_elements(v_all) e(x) loop
    if (t->'retired') = 'true'::jsonb then
      execute format('select exists (select 1 from %1$s where %2$s and f.rubric->>''role_id'' = $27::text '
        || 'and (f.rubric->''ratings''->($26::jsonb->>''key'')->>1) = ($26::jsonb->>''def'') '
        || 'and (f.rubric->''ratings''->($26::jsonb->>''key'')->0) in (''1''::jsonb, ''2''::jsonb, ''3''::jsonb, ''4''::jsonb))',
        screening_v2.candidate_list_from_sql('facts'),
        screening_v2.candidate_list_where_sql('facts',
          array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'search'], 0, false))
        into v_found
        using p_owner, false, array[]::text[], array[]::text[], array[]::text[], array[]::text[], false, false,
              p_role, p_job, p_job_state, null::text, array[]::text[], array[]::text[], null::text, false,
              null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
              null::uuid, null::uuid, null::integer, t, rubric_role::text;
      if not v_found then
        continue;
      end if;
    end if;
    v_kept := v_kept || jsonb_build_array(t);
  end loop;
  ticks := v_kept;
end;
$$;

-- The Rubric group's statement (candidate_list_facets runs exactly this; the scale assertion EXPLAINs
-- it): ONE streaming pass over the scope's facts rows (owner, role, job, job state; nothing else) whose
-- rubric is the agent's ($27), with the agent's metrics ($28: [{key, def, retired}], a handful). Nothing
-- per rating or per candidate is kept: each row is paired with each metric and folded into ONE grouping
-- set aggregate, of O(metrics x levels + kinds) groups:
--   (metric, level)  the rating under the metric's CURRENT definition, per level (null otherwise);
--   (earlier)        the sorted keys on which the row has a rating (a level 1..4) under an EARLIER
--                    definition: a few distinct key sets, however many candidates.
-- Every row meets every metric once, so a count of the second kind is (metrics x candidates): divided by
-- the number of metrics. rated_total is all rows; earlier_version the rows whose earlier keys meet an
-- offered metric (an active one, or a retired one with a counted rating).
create or replace function screening_v2.candidate_list_rubric_group_sql()
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select format(
      'with mt as (select e.ord, e.m->>''key'' as k, e.m->>''def'' as d, (e.m->''retired'') = ''true''::jsonb as ret '
    || 'from jsonb_array_elements($28::jsonb) with ordinality e(m, ord)), '
    || 'agg as (select x.ord, x.lvl, r.early, count(*) as n, grouping(x.ord, r.early) as g '
    || 'from (select f.rubric->''ratings'' as rt, '
    || '(select coalesce(array_agg(m2.k order by m2.k), array[]::text[]) from mt m2 '
    || 'where (f.rubric->''ratings''->m2.k->0) in (''1''::jsonb, ''2''::jsonb, ''3''::jsonb, ''4''::jsonb) '
    || 'and (f.rubric->''ratings''->m2.k->>1) is distinct from m2.d) as early '
    || 'from %1$s where %2$s and f.rubric->>''role_id'' = $27::text) r '
    -- The metrics are read per row (LATERAL, the row's rating inside), so the facts rows stream through
    -- once as the outer side: nothing of them is materialized or sorted.
    || 'cross join lateral (select e.ord, case when (r.rt->(e.m->>''key'')->>1) = (e.m->>''def'') '
    || 'and (r.rt->(e.m->>''key'')->0) in (''1''::jsonb, ''2''::jsonb, ''3''::jsonb, ''4''::jsonb) '
    || 'then (r.rt->(e.m->>''key'')->>0)::integer end as lvl '
    || 'from jsonb_array_elements($28::jsonb) with ordinality e(m, ord)) x '
    || 'group by grouping sets ((x.ord, x.lvl), (r.early))), '
    || 'cnt as (select mt.ord, mt.k, mt.ret, '
    || 'coalesce(sum(a.n) filter (where a.lvl = 1), 0)::bigint as c1, coalesce(sum(a.n) filter (where a.lvl = 2), 0)::bigint as c2, '
    || 'coalesce(sum(a.n) filter (where a.lvl = 3), 0)::bigint as c3, coalesce(sum(a.n) filter (where a.lvl = 4), 0)::bigint as c4 '
    || 'from mt left join agg a on a.ord = mt.ord and a.g = 1 group by mt.ord, mt.k, mt.ret), '
    || 'offered as (select coalesce(array_agg(cnt.k), array[]::text[]) as keys from cnt '
    || 'where not cnt.ret or cnt.c1 + cnt.c2 + cnt.c3 + cnt.c4 > 0), '
    || 'm as (select count(*) as n from mt) '
    || 'select jsonb_build_object(''role_id'', $27::text, '
    || '''rated_total'', (select (coalesce(sum(a.n), 0) / (select n from m))::bigint from agg a where a.g = 2), '
    || '''earlier_version'', (select (coalesce(sum(a.n), 0) / (select n from m))::bigint from agg a, offered o '
    || 'where a.g = 2 and a.early && o.keys), '
    || '''metrics'', (select coalesce(jsonb_agg(jsonb_build_object(''key'', cnt.k, ''counts'', '
    || 'jsonb_build_array(cnt.c1, cnt.c2, cnt.c3, cnt.c4)) order by cnt.ord), ''[]''::jsonb) from cnt))',
      screening_v2.candidate_list_from_sql('facts'),
      screening_v2.candidate_list_where_sql('facts',
        array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'search'], 0, false))
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §5 the reads (successors of 0191's; service_role)
-- ═══════════════════════════════════════════════════════════════════════

-- 0191's page, with the rubric ticks: the total takes the facts (at most 50,001 rows, `total_capped`)
-- whenever ticks apply, as with a search.
create or replace function screening_v2.candidate_list_page(
  p_query jsonb,
  p_limit integer,
  p_offset integer default 0,
  p_after uuid default null,
  p_before uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
as $$
declare
  p record;
  r record;
  a record;
  v_terms integer;
  v_scan boolean;
  v_anchor uuid := coalesce(p_after, p_before);
  v_rows jsonb := '[]'::jsonb;
  v_more boolean := false;
  v_total bigint;
  v_total_capped boolean := false;
  v_capped boolean := false;
  v_missing boolean := false;
  v_pending jsonb;
begin
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'candidate_list_limit' using errcode = '22023';
  end if;
  if p_offset is null or p_offset < 0 then
    raise exception 'candidate_list_offset' using errcode = '22023';
  end if;
  if (p_after is not null and p_before is not null) or (v_anchor is not null and p_offset <> 0) then
    raise exception 'candidate_list_anchor' using errcode = '22023';
  end if;
  select * into p from screening_v2.candidate_list_params(p_query);
  select * into r from screening_v2.candidate_list_rubric_resolve(p_query, p.owner_id, p.role_id, p.job_id, p.job_state);
  select null::boolean as in_flight_shell, null::numeric as latest_score, null::timestamptz as waiting_since,
         null::timestamptz as created_at, null::uuid as candidate_id
    into a;
  v_terms := cardinality(p.patterns);
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0;

  execute screening_v2.candidate_list_total_sql(v_terms, p.with_phone, v_scan)
    into v_total
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
          null::timestamptz, null::uuid, null::uuid, 50001, r.ticks, r.rubric_role::text;
  if v_scan and v_total > 50000 then
    v_total := 50000;
    v_total_capped := true;
  end if;

  if v_anchor is not null then
    select f.in_flight_shell, f.latest_score, f.waiting_since, f.created_at, f.candidate_id into a
      from screening_v2.candidate_list_facts f
      join screening_v2.candidates c on c.id = f.candidate_id
     where f.candidate_id = v_anchor
       and (p.owner_id is null or (f.owner_id = p.owner_id and c.owner_id = p.owner_id));
    v_missing := not found;
  elsif p_offset >= 2000 then
    v_capped := true;
  end if;

  if not v_missing and not v_capped then
    execute screening_v2.candidate_list_rows_sql(p.sort_order, v_terms, p.with_phone,
        case when p_after is not null then 'after' when p_before is not null then 'before' else 'offset' end)
      into v_rows, v_more
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, p_limit + 1, p_offset, a.in_flight_shell, a.latest_score, a.waiting_since,
            a.created_at, a.candidate_id, null::uuid, p_limit, r.ticks, r.rubric_role::text;
  end if;

  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  return jsonb_build_object(
    'rows', v_rows,
    'has_more', coalesce(v_more, false),
    'total', v_total,
    'total_capped', v_total_capped,
    'capped', v_capped,
    'anchor_missing', v_missing,
    'facts_as_of', now()) || v_pending;
end;
$$;

-- 0191's facets, with the rubric ticks and the Rubric group:
--   the scope counts, the job-state counts and the two flags do not take the ticks (the page counts the
--     loaded set, not the filter); the Review counts, visible and the arrivals do, from ONE pass over the
--     matched facts rows whenever ticks or a search apply;
--   `rubric`: null unless a job is applied and its agent has a rubric; else, over the scope (owner, role,
--     job, job state) and nothing else, {role_id, rated_total, earlier_version, metrics: [{key, counts:
--     [poor, average, good, excellent]}]}: every metric of the agent in the jobs answer's order, the counts
--     of ratings under its current definition (CandidatesPage.tsx rubricGroup: rubricLevelCounts,
--     rubricScoredCount, earlierDefinitionCount over offeredRubricMetrics; a retired metric with no
--     counted rating is listed with zero counts and the page does not offer it).
create or replace function screening_v2.candidate_list_facets(p_query jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
as $$
declare
  p record;
  r record;
  v_terms integer;
  v_scan boolean;
  v_cube constant text := screening_v2.candidate_list_from_sql('cube');
  v_from constant text := screening_v2.candidate_list_from_sql('facts');
  v_panel constant text[] := array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric'];
  v_scope jsonb;
  v_jobs jsonb;
  v_review jsonb;
  v_flags jsonb;
  v_rubric jsonb;
  v_pending jsonb;
  v_capped boolean := false;
  v_group boolean;
begin
  select * into p from screening_v2.candidate_list_params(p_query);
  select * into r from screening_v2.candidate_list_rubric_resolve(p_query, p.owner_id, p.role_id, p.job_id, p.job_state);
  -- rubric_group: absent or null is true (an older client gets the group); anything but a boolean is refused.
  if p_query ? 'rubric_group' and jsonb_typeof(p_query->'rubric_group') not in ('boolean', 'null') then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  v_group := coalesce((p_query->>'rubric_group')::boolean, true);
  v_terms := cardinality(p.patterns);
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0;

  execute format(
    'with sc as (select x.*, (case when $2::boolean then x.status_key else x.status_key_viewer end) as k from %1$s where %2$s) '
    || 'select jsonb_build_object('
    || '''total'', (select coalesce(sum(n), 0) from sc), '
    || '''assessed_total'', (select coalesce(sum(n), 0) from sc where latest_recommendation is not null), '
    || '''assessed'', (select coalesce(sum(n), 0) from sc where assessed), '
    || '''status'', (select coalesce(jsonb_object_agg(k, n), ''{}''::jsonb) from (select k, sum(n) as n from sc group by k having sum(n) <> 0) t), '
    || '''recommendation'', (select coalesce(jsonb_object_agg(latest_recommendation, n), ''{}''::jsonb) from '
    || '(select latest_recommendation, sum(n) as n from sc where latest_recommendation is not null group by 1 having sum(n) <> 0) t), '
    || '''resume_review'', (select coalesce(jsonb_object_agg(resume_review, n), ''{}''::jsonb) from '
    || '(select resume_review, sum(n) as n from sc where resume_review is not null group by 1 having sum(n) <> 0) t), '
    || '''intake_type'', (select coalesce(jsonb_object_agg(intake_type, n), ''{}''::jsonb) from '
    || '(select intake_type, sum(n) as n from sc where intake_type is not null group by 1 having sum(n) <> 0) t))',
    v_cube, screening_v2.candidate_list_where_sql('cube', v_panel, 0, false))
    into v_scope
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text;

  execute format(
    'select jsonb_build_object(''all'', coalesce(sum(x.n), 0), '
    || '''active'', coalesce(sum(x.n) filter (where m.status = ''enabled''), 0), '
    || '''paused'', coalesce(sum(x.n) filter (where m.status = ''paused''), 0)) from %1$s where %2$s',
    v_cube, screening_v2.candidate_list_where_sql('cube', v_panel || array['job_state'], 0, false))
    into v_jobs
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text;

  if not v_scan then
    execute format(
      'select jsonb_build_object(''all'', coalesce(sum(x.n), 0), '
      || '''not_reviewed'', coalesce(sum(x.n) filter (where x.review_state = ''not_reviewed''), 0), '
      || '''reviewed'', coalesce(sum(x.n) filter (where x.review_state = ''reviewed''), 0), '
      || '''visible'', coalesce(sum(x.n) filter (where $12::text is null or x.review_state = $12::text), 0), '
      || '''arriving'', coalesce(sum(x.n) filter (where x.in_flight_shell and ($12::text is null or x.review_state = $12::text)), 0), '
      || '''oldest_arrival'', (select min(f.created_at) from %3$s where %4$s and f.in_flight_shell), '
      || '''matched'', 0) from %1$s where %2$s',
      v_cube, screening_v2.candidate_list_where_sql('cube', array['review'], 0, false),
      v_from, screening_v2.candidate_list_where_sql('facts', null, 0, false))
      into v_review
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
            null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
            null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text;
  else
    -- ONE pass over the matched rows (the search and the ticks).
    execute format(
      'with mr as materialized (select f.review_state, f.in_flight_shell, f.created_at from %1$s where %2$s limit $25::integer) '
      || 'select jsonb_build_object(''all'', count(*), '
      || '''not_reviewed'', count(*) filter (where review_state = ''not_reviewed''), '
      || '''reviewed'', count(*) filter (where review_state = ''reviewed''), '
      || '''visible'', count(*) filter (where $12::text is null or review_state = $12::text), '
      || '''arriving'', count(*) filter (where in_flight_shell and ($12::text is null or review_state = $12::text)), '
      || '''oldest_arrival'', min(created_at) filter (where in_flight_shell and ($12::text is null or review_state = $12::text)), '
      || '''matched'', count(*)) from mr',
      screening_v2.candidate_list_from_sql('facts', v_terms > 0),
      screening_v2.candidate_list_where_sql('facts', array['review'], v_terms, p.with_phone))
      into v_review
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
            null::timestamptz, null::uuid, null::uuid, 50001, r.ticks, r.rubric_role::text;
    v_capped := (v_review->>'matched')::bigint > 50000;
  end if;

  -- The two facts-only flags of the scope.
  execute format(
    'select jsonb_build_object('
    || '''phone_progress_unknown'', exists (select 1 from %1$s where %2$s and f.dial_count is null '
    || 'and coalesce(nullif(btrim(f.status), ''''), ''new'') not in (''screened'', ''advanced'', ''rejected'', ''consent_declined'')), '
    || '''phone_searchable'', $16::boolean and exists (select 1 from %1$s join screening_v2.candidate_list_search s on s.candidate_id = f.candidate_id '
    || 'where %2$s and s.phone_digits <> ''''))',
    v_from, screening_v2.candidate_list_where_sql('facts', v_panel, 0, false))
    into v_flags
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text;

  -- The Rubric group: ONE pass over the scope's rows whose rubric is the agent's (by the job's index),
  -- unless the query says rubric_group false (the page asks for it only when the scope changes or the
  -- Filters panel opens): then only {role_id, skipped: true}, and nothing of the pass runs.
  if r.rubric_role is not null and not v_group then
    v_rubric := jsonb_build_object('role_id', r.rubric_role, 'skipped', true);
  elsif r.rubric_role is not null then
    execute screening_v2.candidate_list_rubric_group_sql()
      into v_rubric
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
            null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
            null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, r.metrics;
  end if;

  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  return v_scope || jsonb_build_object(
    'job_state', v_jobs,
    'review', jsonb_build_object('all', v_review->'all', 'not_reviewed', v_review->'not_reviewed', 'reviewed', v_review->'reviewed'),
    'visible', v_review->'visible',
    'arriving', jsonb_build_object('count', v_review->'arriving', 'oldest_created_at', v_review->'oldest_arrival'),
    'phone_progress_unknown', v_flags->'phone_progress_unknown',
    'phone_searchable', v_flags->'phone_searchable',
    'rubric', v_rubric,
    'search_capped', v_capped,
    'facts_as_of', now()) || v_pending;
end;
$$;

-- 0191's "Next not reviewed", with the rubric ticks: the walk and the count take them; the count takes
-- the facts (not the cube) whenever ticks apply, as with a search.
create or replace function screening_v2.candidate_list_review_next(p_query jsonb, p_current uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
as $$
declare
  p record;
  r record;
  a record;
  v_terms integer;
  v_scan boolean;
  v_where text;
  v_review constant text := 'not_reviewed';
  v_unmarked constant text :=
    'not exists (select 1 from screening_v2.phone_review_marks pm where pm.session_id = f.latest_session_id)';
  v_next uuid;
  v_count bigint := 0;
  v_marked bigint := 0;
  v_capped boolean := false;
  v_current_in_cube boolean := false;
  v_current_open boolean := false;
  v_pending jsonb;
begin
  if p_current is null then
    raise exception 'candidate_list_current' using errcode = '22023';
  end if;
  select * into p from screening_v2.candidate_list_params(p_query);
  select * into r from screening_v2.candidate_list_rubric_resolve(p_query, p.owner_id, p.role_id, p.job_id, p.job_state);
  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  -- The list filtered to Reviewed holds nobody to walk to.
  if p.review = 'reviewed' then
    return jsonb_build_object('next_id', null, 'others_not_reviewed', 0, 'current_open', false, 'search_capped', false,
      'facts_as_of', now()) || v_pending;
  end if;
  v_terms := cardinality(p.patterns);
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0;
  v_where := screening_v2.candidate_list_where_sql('facts', null, v_terms, p.with_phone)
    || ' and f.candidate_id <> $24::uuid and ' || v_unmarked;

  select f.in_flight_shell, f.latest_score, f.waiting_since, f.created_at, f.candidate_id into a
    from screening_v2.candidate_list_facts f
    join screening_v2.candidates c on c.id = f.candidate_id
   where f.candidate_id = p_current
     and (p.owner_id is null or (f.owner_id = p.owner_id and c.owner_id = p.owner_id));

  if found then
    execute format('select f.candidate_id from %1$s where %2$s and %3$s order by %4$s limit 1',
      screening_v2.candidate_list_from_sql('facts', v_terms > 0), v_where, screening_v2.candidate_list_after_sql(p.sort_order),
      screening_v2.candidate_list_order_sql(p.sort_order, false))
      into v_next
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, a.in_flight_shell, a.latest_score, a.waiting_since,
            a.created_at, a.candidate_id, p_current, null::integer, r.ticks, r.rubric_role::text;
  end if;
  if v_next is null then
    execute format('select f.candidate_id from %1$s where %2$s order by %3$s limit 1',
      screening_v2.candidate_list_from_sql('facts', v_terms > 0), v_where, screening_v2.candidate_list_order_sql(p.sort_order, false))
      into v_next
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
            null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text;
  end if;

  if v_next is not null then
    if not v_scan then
      -- The cube counts every not-reviewed row; then take off the current one if it is among them and
      -- the ones whose mark is newer than their facts (only candidates holding a dirty mark can be).
      execute screening_v2.candidate_list_total_sql(0, false, false)
        into v_count
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
              null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
              null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text;
      execute format('select exists (select 1 from %1$s where %2$s and f.candidate_id = $24::uuid), '
        || '(select count(*) from %1$s where %2$s and f.candidate_id <> $24::uuid '
        || 'and f.candidate_id in (select dd.candidate_id from screening_v2.candidate_list_dirty dd) and not %3$s)',
        screening_v2.candidate_list_from_sql('facts'), screening_v2.candidate_list_where_sql('facts', null, 0, false), v_unmarked)
        into v_current_in_cube, v_marked
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
              p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
              null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text;
      v_count := v_count - v_marked - case when v_current_in_cube then 1 else 0 end;
    else
      execute 'select count(*) from (select 1 from ' || screening_v2.candidate_list_from_sql('facts', v_terms > 0)
        || ' where ' || v_where || ' limit $25::integer) q'
        into v_count
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
              p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
              null::timestamptz, null::uuid, p_current, 50001, r.ticks, r.rubric_role::text;
      if v_count > 50000 then
        v_count := 50000;
        v_capped := true;
      end if;
    end if;
  end if;

  execute format('select exists (select 1 from %1$s where %2$s and f.candidate_id = $24::uuid and %3$s)',
    screening_v2.candidate_list_from_sql('facts', v_terms > 0),
    screening_v2.candidate_list_where_sql('facts', null, v_terms, p.with_phone), v_unmarked)
    into v_current_open
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
          null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text;

  return jsonb_build_object(
    'next_id', v_next,
    'others_not_reviewed', greatest(v_count, 0),
    'current_open', v_current_open,
    'search_capped', v_capped,
    'facts_as_of', now()) || v_pending;
end;
$$;

-- 0191's booking type-ahead, with what the booking panel's status line needs (PhoneBookingPanel.tsx:
-- candidateDisplayStatus(candidate).label, which reads status, phone_state, phone_state_reason and
-- dial_count for "<status> (dialed N)"): those four facts beside id, name, role and status key. The
-- phone reason under the list's rule (staff only; the pick is admin-only in the API anyway).
create or replace function screening_v2.candidate_list_pick(p_query jsonb, p_limit integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
as $$
declare
  p record;
  v_rows jsonb;
begin
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'candidate_list_limit' using errcode = '22023';
  end if;
  select * into p from screening_v2.candidate_list_params(p_query);
  if cardinality(p.patterns) = 0
     or (select max(length(t.x)) from unnest(p.patterns) t(x)) < 5 then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  execute format(
    'select coalesce(jsonb_agg(t.r order by t.ord), ''[]''::jsonb) from ('
    || 'select jsonb_build_object(''id'', c.id, ''name'', c.name, ''role_id'', c.role_id, ''status_key'', '
    || '(case when $2::boolean then f.status_key else f.status_key_viewer end), '
    || '''status'', f.status, ''phone_state'', f.phone_state, '
    || '''phone_state_reason'', case when $2::boolean then f.phone_state_reason end, ''dial_count'', f.dial_count) as r, '
    || 'row_number() over (order by f.created_at desc, f.candidate_id) as ord '
    || 'from (select f.candidate_id from screening_v2.candidate_list_facts f '
    || 'join screening_v2.candidate_list_search s on s.candidate_id = f.candidate_id '
    || 'where ($1::uuid is null or f.owner_id = $1::uuid) and %1$s order by f.created_at desc, f.candidate_id limit $17::integer) k '
    || 'join screening_v2.candidate_list_facts f on f.candidate_id = k.candidate_id '
    || 'join screening_v2.candidates c on c.id = k.candidate_id '
    || 'where ($1::uuid is null or c.owner_id = $1::uuid)) t',
    screening_v2.candidate_list_search_sql(cardinality(p.patterns), false))
    into v_rows
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, p_limit;
  return jsonb_build_object('candidates', v_rows);
end;
$$;

-- 0191's Dashboard, unchanged in meaning (it takes no filter); its recent rows carry `rubric`.
create or replace function screening_v2.candidate_dashboard_summary(p_query jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
set timezone = 'UTC'
as $$
declare
  p record;
  v_counts jsonb;
  v_recent jsonb;
  v_more boolean;
  v_pending jsonb;
  v_scope_only constant text[] :=
    array['role', 'job', 'job_state', 'status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'search'];
  v_today date;
  v_extra jsonb;
begin
  select * into p from screening_v2.candidate_list_params(p_query);
  if p_query->>'today' is not null and (p_query->>'today') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  v_today := coalesce((p_query->>'today')::date, (now() at time zone 'UTC')::date);
  execute format(
    'with sc as (select x.*, (case when $2::boolean then x.status_key else x.status_key_viewer end) as k from '
    || '%2$s where %1$s) '
    || 'select jsonb_build_object('
    || '''total'', (select coalesce(sum(n), 0) from sc), '
    || '''arriving'', (select coalesce(sum(n), 0) from sc where in_flight_shell), '
    || '''status'', (select coalesce(jsonb_object_agg(k, n), ''{}''::jsonb) from (select k, sum(n) as n from sc group by k having sum(n) <> 0) t), '
    || '''recommendation_distribution'', jsonb_build_object('
    || '''advance'', (select coalesce(sum(n), 0) from sc where not decision_blocked and latest_recommendation = ''advance''), '
    || '''hold'', (select coalesce(sum(n), 0) from sc where not decision_blocked and latest_recommendation = ''hold''), '
    || '''reject'', (select coalesce(sum(n), 0) from sc where not decision_blocked and latest_recommendation = ''reject'')), '
    || '''assessed_count'', (select coalesce(sum(n), 0) from sc where not decision_blocked and assessed), '
    || '''score_sum'', (select coalesce(sum(score_sum), 0) from sc where not decision_blocked and assessed))',
    screening_v2.candidate_list_where_sql('cube', v_scope_only, 0, false), screening_v2.candidate_list_from_sql('cube'))
    into v_counts
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;

  -- The query object of a Dashboard has no filter, so the list's own page statement is the scope.
  execute screening_v2.candidate_list_rows_sql('arrivals_in_place', 0, false, 'offset')
    into v_recent, v_more
    using p.owner_id, p.staff, array[]::text[], array[]::text[], array[]::text[], array[]::text[], false, false,
          null::uuid, null::uuid, null::text, null::text, array[]::text[], array[]::text[], null::text,
          p.with_phone, 6, 0, null::boolean, null::numeric, null::timestamptz, null::timestamptz, null::uuid,
          null::uuid, 5, '[]'::jsonb, null::text;

  execute format(
    'select jsonb_build_object('
    || '''added_per_day'', (select jsonb_agg(jsonb_build_object(''day'', to_char(d.day, ''YYYY-MM-DD''), ''count'', coalesce(a.n, 0)) order by d.day) '
    || 'from generate_series($17::date - 13, $17::date, interval ''1 day'') d(day) '
    || 'left join (select (f.created_at at time zone ''UTC'')::date as day, count(*) as n from %1$s where %2$s '
    || 'and f.created_at >= ($17::date - 13)::timestamp at time zone ''UTC'' and f.created_at < ($17::date + 1)::timestamp at time zone ''UTC'' '
    || 'group by 1) a on a.day = d.day::date), '
    || '''phone_progress_unknown'', exists (select 1 from %1$s where %2$s and f.dial_count is null '
    || 'and coalesce(nullif(btrim(f.status), ''''), ''new'') not in (''screened'', ''advanced'', ''rejected'', ''consent_declined'')))',
    screening_v2.candidate_list_from_sql('facts'), screening_v2.candidate_list_where_sql('facts', v_scope_only, 0, false))
    into v_extra
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone, v_today;

  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  return v_counts || v_extra || jsonb_build_object('recent', v_recent, 'facts_as_of', now()) || v_pending;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- Grants
-- ═══════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.candidate_list_rubric_scope(uuid) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_rubric_ticks(jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_rubric_resolve(jsonb, uuid, uuid, uuid, text) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_total_sql(integer, boolean, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_where_sql(text, text[], integer, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_row_sql() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_rubric_group_sql() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_source_stamps(uuid[]) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_apply_v2(uuid, timestamptz, smallint, jsonb, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_source_stamps(uuid[]) to service_role;
grant execute on function screening_v2.candidate_list_apply_v2(uuid, timestamptz, smallint, jsonb, uuid[], uuid[]) to service_role;

revoke all on function screening_v2.candidate_list_page(jsonb, integer, integer, uuid, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_facets(jsonb) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_review_next(jsonb, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_dashboard_summary(jsonb) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_pick(jsonb, integer) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_pick(jsonb, integer) to service_role;
grant execute on function screening_v2.candidate_list_page(jsonb, integer, integer, uuid, uuid) to service_role;
grant execute on function screening_v2.candidate_list_facets(jsonb) to service_role;
grant execute on function screening_v2.candidate_list_review_next(jsonb, uuid) to service_role;
grant execute on function screening_v2.candidate_dashboard_summary(jsonb) to service_role;

notify pgrst, 'reload schema';
