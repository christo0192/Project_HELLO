-- 0244 (M058): the review priority of a TA-pending candidate (version 1, `ta-priority-v1`).
-- Owner order 2026-12-23: a separate backend job reviews the candidates whose TA decision is pending and adds a
-- priority tag (High / Medium / Low) so that TAs can order their manual review. The tag NEVER changes a status,
-- verdict, stage, scorecard or Ashby record, and nothing reads it to make a decision.
--
-- WHAT. One new table, four new functions, and three list helpers re-declared with marked hunks.
--   candidate_ta_priorities   one row per (candidate, assessment) the job has banded while the candidate was TA
--                             pending: the formula's raw score (six scorecard criteria, no audio, no transcript),
--                             the band, how it was banded (basis `relative`: the rank among the role's candidates
--                             on the same scorecard version; `pooled`: a small version pooled with the role's
--                             nearest lower versions, each centred on its own median; `fixed`: the model's fixed
--                             cut-offs, only when the role's whole pool is under 30), the percentile (null exactly
--                             for `fixed`) and the reference size. A re-score is a new assessment and so a new row;
--                             the older row is stamped superseded_at. When the candidate leaves TA pending the job
--                             stamps left_pending_at, left_pending_as and band_at_left ONCE; if the candidate
--                             later returns to pending the row keeps moving (its band is updated) but those three
--                             are never written again.
--   candidate_ta_priority_band(candidate)       the read-time helper of the list SQL: the band of the current
--                             row of the candidate's LATEST non-R1 assessment (the list's rule: created_at newest
--                             first, then the lowest id, sessions without an interview round), else null. A
--                             re-score the job has not seen yet therefore shows no tag, never the old one.
--                             Executable by no API role; it runs only inside the security-definer list reads.
--   candidate_ta_priority_bands(ids)            the legacy list's batch read (service_role only, at most 1000 ids).
--   candidate_ta_priority_inputs(job ids, limit) what the job reads: for the roles of the given Ashby jobs, each
--                             candidate's latest non-R1 assessment with its six criterion keys, scores and
--                             evidence statuses only (never a rationale, evidence or quote), the scorecard version
--                             and its number, and the stored row. Never a partial set: over the limit it answers
--                             `truncated` with no rows. Service_role only.
--   candidate_ta_priority_store(model, seen, rows, left)   the ONE way rows are written (service_role only).
--   candidate_list_ta / candidate_list_where_sql / candidate_list_row_sql: the list query's `ta_priority`
--                             (a subset of high, medium, low) narrows TA pending to those bands and implies TA
--                             pending; with none the filter, `total` and the counts are exactly what they were
--                             (the TA counts pass skips the whole TA filter, so it ignores the priority too).
--                             Every list row carries `ta_priority`: the band only while the row's TA decision is
--                             pending and there is no decision-use block, else null. No role or owner logic in
--                             SQL: the list's scope stays the API-supplied owner parameter.
--                             Each helper is lifted from its NEWEST declaration (checked over every migration at
--                             build time: candidate_list_ta from 0198_candidate_ta_decision.sql,
--                             candidate_list_where_sql from 0227_candidate_bucket_filter.sql, candidate_list_row_sql
--                             from 0218_candidate_lead_lane.sql) byte for byte, with every change between
--                             `-- ▼ 0244` and `-- ▲ 0244`; a `-- was: <text>` line inside a hunk is the one line
--                             that hunk replaces (candidate-ta-priority-migration.test.ts strips them and compares).
--
-- WHICH ROLES. The job is given Ashby job ids (an allowlist in the API's configuration). The roles are those of
-- every mapping of those jobs (paused or archived too): the mapping's role_id and warm_role_id (the Hello Christy
-- agent), both when not null. NOT cold_role_id: cold-lane (New Lead) candidates were not in the validation and
-- get no tag. Candidates under a decision-use block or a restriction or deletion request (pending, in progress or
-- fulfilled; 0198's fence) are left out of the inputs, so they get no row and are in no reference group.
--
-- THE STORE (concurrency). Two API machines may run the job at the same time. The store takes one transaction
-- advisory lock first, so stores run one after the other; then it derives each candidate's latest non-R1
-- assessment itself and IGNORES every seen / row / left entry whose assessment is not that one (counted as
-- `stale`): a machine that read before a re-score can never supersede the newer row. In one transaction:
--   1 supersede: for every (fresh) seen candidate, its rows of other assessments get superseded_at;
--   2 upsert the rows (TA-pending, applicable candidates, frozen or not): refused (counted) for a candidate under
--     a decision-use block or a restriction or deletion request; an existing row is rewritten only when a value
--     differs or it was superseded (then superseded_at is cleared: the store has just proved it latest);
--     band_changed_at moves only with the band; left_pending_at, left_pending_as and band_at_left are never touched;
--   3 freeze the left entries: left_pending_at, left_pending_as and band_at_left, once.
-- It answers {inserted, updated, unchanged, superseded, left, refused, stale}.
--
-- THE EVALUATION RECORD (for the re-check after two weeks). left_pending_as is the first decision the job SAW,
-- not necessarily the outcome: a candidate moved forward and archived inside one pass gap is stored `rejected`, and
-- after a switch-off left_pending_at is the time of the next pass. The re-check must join the frozen rows to the
-- Ashby stage history by session_id and use band_at_left, percentile, raw_score, band_basis, reference_size and
-- model_version, which are all stored here.
--
-- KEYS. candidate_id references candidates ON DELETE CASCADE, so a candidate's erasure takes their rows.
-- assessment_id, session_id, role_id and scorecard_version_id are plain uuids with NO foreign key (0229's choice):
-- a key would lock assessments and call_sessions, which live calls and the scorer write to.
-- The table holds an opinion about a person: service_role only (select, insert, update, delete), RLS on with no
-- policy, never readable by anon or authenticated; the data-subject export lists it.
--
-- LOCKS AND ROLE. No existing table's columns or rows are changed. Creating the table adds the foreign key to
-- candidates, which takes a brief lock on candidates; the wait is bounded by the 10 s lock_timeout below, and if
-- it cannot be had the migration fails as a whole and can simply be run again. No index other than the primary
-- key. Every function sets search_path only (no other SET clause, no owner change, no extension): nothing needs
-- more than the migration role, which is not a superuser. Idempotent: every statement can run twice.
-- ADDITIVE. DEPLOY ORDER: migrations before the API; an older API never sends `ta_priority` and drops the new row
-- field. Rollback: deploy the previous API (the table and functions stay, read by nothing); a later migration may
-- drop them.
set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- §1 the table
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.candidate_ta_priorities (
  candidate_id          uuid not null references screening_v2.candidates(id) on delete cascade,
  -- Plain uuids, no keys (see KEYS above).
  assessment_id         uuid not null,
  session_id            uuid null,
  role_id               uuid not null,
  scorecard_version_id  uuid not null,
  model_version         text not null,
  raw_score             numeric(7,4) not null,
  scored_keys           smallint not null,
  band                  text not null,
  band_basis            text not null,
  percentile            numeric(5,4) null,
  reference_size        integer not null,
  computed_at           timestamptz not null default now(),
  band_changed_at       timestamptz not null default now(),
  superseded_at         timestamptz null,
  left_pending_at       timestamptz null,
  left_pending_as       text null,
  band_at_left          text null,
  created_at            timestamptz not null default now(),
  constraint pk_candidate_ta_priorities primary key (candidate_id, assessment_id),
  constraint chk_ctp_model_version check (model_version ~ '^ta-priority-v[0-9]{1,3}$'),
  constraint chk_ctp_scored_keys   check (scored_keys between 0 and 6),
  constraint chk_ctp_band          check (band in ('high', 'medium', 'low')),
  constraint chk_ctp_basis         check (band_basis in ('relative', 'pooled', 'fixed')),
  constraint chk_ctp_percentile    check (percentile is null or (percentile >= 0 and percentile <= 1)),
  constraint chk_ctp_basis_pct     check ((band_basis <> 'fixed') = (percentile is not null)),
  constraint chk_ctp_reference     check (reference_size >= 0),
  constraint chk_ctp_left_as       check (left_pending_as is null or left_pending_as in ('accepted', 'rejected', 'untracked')),
  constraint chk_ctp_band_at_left  check (band_at_left is null or band_at_left in ('high', 'medium', 'low')),
  constraint chk_ctp_left_pair     check ((left_pending_at is null) = (left_pending_as is null)
                                          and (left_pending_at is null) = (band_at_left is null)),
  constraint chk_ctp_superseded    check (superseded_at is null or superseded_at >= created_at)
);
alter table screening_v2.candidate_ta_priorities enable row level security;
revoke all on table screening_v2.candidate_ta_priorities from public, anon, authenticated, service_role;
grant select, insert, update, delete on table screening_v2.candidate_ta_priorities to service_role;
comment on table screening_v2.candidate_ta_priorities is
  '0244 (M058): the review priority of a TA-pending candidate, one row per (candidate, assessment); written only by '
  'candidate_ta_priority_store, shown only to order manual review, never a decision. service_role only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §2 the reads and the store
-- ═══════════════════════════════════════════════════════════════════════
create or replace function screening_v2.candidate_ta_priority_band(p_candidate_id uuid)
returns text
language sql
stable
set search_path = pg_catalog, screening_v2
as $$
  select p.band
    from screening_v2.candidate_ta_priorities p
   where p.candidate_id = p_candidate_id
     and p.superseded_at is null
     and p.assessment_id = (
           select a.id from screening_v2.assessments a
            where a.candidate_id = p_candidate_id
              and (a.session_id is null or not exists (
                    select 1 from screening_v2.call_sessions s
                     where s.id = a.session_id and s.interview_round_id is not null))
            order by a.created_at desc, a.id asc
            limit 1)
$$;
comment on function screening_v2.candidate_ta_priority_band(uuid) is
  '0244: high | medium | low | null: the band of the current row of the candidate''s latest non-R1 assessment. '
  'Executable by no API role; read inside the list SQL only.';

create or replace function screening_v2.candidate_ta_priority_bands(p_candidate_ids uuid[])
returns table (candidate_id uuid, assessment_id uuid, band text)
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if cardinality(p_candidate_ids) > 1000 then
    raise exception 'candidate_ta_priority_bands_arguments' using errcode = '22023';
  end if;
  return query
    select p.candidate_id, p.assessment_id, p.band
      from screening_v2.candidate_ta_priorities p
     where p.candidate_id = any(coalesce(p_candidate_ids, array[]::uuid[]))
       and p.superseded_at is null
     order by p.candidate_id, p.assessment_id;
end;
$$;
comment on function screening_v2.candidate_ta_priority_bands(uuid[]) is
  '0244: the legacy list''s batch read: the current (not superseded) rows of at most 1000 candidates. The caller '
  'checks the assessment, TA pending and the decision-use block itself.';

create or replace function screening_v2.candidate_ta_priority_inputs(p_ashby_job_ids text[], p_limit integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_jobs text[];
  v_roles uuid[];
  v_count integer;
  v_rows jsonb;
begin
  if cardinality(p_ashby_job_ids) > 20 or p_limit is null or p_limit < 1 or p_limit > 20000 then
    raise exception 'candidate_ta_priority_inputs_arguments' using errcode = '22023';
  end if;
  select coalesce(array_agg(distinct lower(btrim(j.x))), array[]::text[]) into v_jobs
    from unnest(coalesce(p_ashby_job_ids, array[]::text[])) j(x)
   where j.x is not null and btrim(j.x) <> '';
  -- Every mapping of the jobs counts (paused or archived too): its main agent and its warm agent, never the
  -- cold one (see WHICH ROLES).
  select coalesce(array_agg(distinct r.role_id order by r.role_id), array[]::uuid[]) into v_roles
    from screening_v2.ashby_job_mappings m
   cross join lateral (values (m.role_id), (m.warm_role_id)) r(role_id)
   where m.provider = 'ashby'
     and lower(m.external_job_id) = any(v_jobs)
     and r.role_id is not null;
  if cardinality(v_roles) = 0 then
    return jsonb_build_object('roles', '[]'::jsonb, 'truncated', false, 'rows', '[]'::jsonb);
  end if;

  with cand as (
    select c.id, c.role_id
      from screening_v2.candidates c
     where c.role_id = any(v_roles)
       and c.decision_use_blocked_at is null
       and not exists (
         select 1 from screening_v2.data_subject_requests d
          where d.candidate_id = c.id
            and d.request_type in ('restrict', 'delete')
            and d.request_status in ('pending', 'in_progress', 'fulfilled'))
  ), latest as (
    select distinct on (a.candidate_id)
           a.candidate_id, cand.role_id, a.id, a.session_id, a.scorecard_version_id, a.source, a.schema_version,
           a.score_scale_max, a.scoring_status, a.partial, a.metric_results
      from screening_v2.assessments a
      join cand on cand.id = a.candidate_id
     where a.session_id is null or not exists (
             select 1 from screening_v2.call_sessions s
              where s.id = a.session_id and s.interview_round_id is not null)
     order by a.candidate_id, a.created_at desc, a.id asc
     limit p_limit + 1
  )
  select count(*)::integer,
         coalesce(jsonb_agg(jsonb_build_object(
           'candidate_id', l.candidate_id,
           'assessment_id', l.id,
           'session_id', l.session_id,
           'role_id', l.role_id,
           'scorecard_version_id', l.scorecard_version_id,
           'scorecard_version_no', v.version,
           'source', l.source,
           'schema_version', l.schema_version,
           'score_scale_max', l.score_scale_max,
           'scoring_status', l.scoring_status,
           'partial', l.partial,
           -- The key, the score and the evidence status of each criterion; never a rationale, evidence or quote.
           'metrics', case when jsonb_typeof(l.metric_results) = 'array' then
             (select coalesce(jsonb_agg(jsonb_build_object(
                       'key', e.x->'metric'->>'key',
                       'score', e.x->'score',
                       'evidence_status', e.x->>'evidenceStatus') order by e.i), '[]'::jsonb)
                from jsonb_array_elements(l.metric_results) with ordinality e(x, i)) end,
           'stored', (select jsonb_build_object(
                        'band', p.band, 'band_basis', p.band_basis, 'percentile', p.percentile,
                        'left', p.left_pending_at is not null, 'superseded', p.superseded_at is not null)
                        from screening_v2.candidate_ta_priorities p
                       where p.candidate_id = l.candidate_id and p.assessment_id = l.id))
           order by l.candidate_id), '[]'::jsonb)
    into v_count, v_rows
    from latest l
    left join screening_v2.role_scorecard_versions v on v.id = l.scorecard_version_id;

  if v_count > p_limit then
    return jsonb_build_object('roles', to_jsonb(v_roles), 'truncated', true, 'rows', '[]'::jsonb);
  end if;
  return jsonb_build_object('roles', to_jsonb(v_roles), 'truncated', false, 'rows', v_rows);
end;
$$;
comment on function screening_v2.candidate_ta_priority_inputs(text[], integer) is
  '0244: what the TA priority job reads: the latest non-R1 assessment of each candidate of the given Ashby jobs'' '
  'main and warm agents (criterion keys, scores and evidence statuses only) and the stored row. Never partial.';

create or replace function screening_v2.candidate_ta_priority_store(
  p_model_version text, p_seen jsonb, p_rows jsonb, p_left jsonb)
returns jsonb
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
declare
  v_seen jsonb := coalesce(p_seen, '[]'::jsonb);
  v_rows jsonb := coalesce(p_rows, '[]'::jsonb);
  v_left jsonb := coalesce(p_left, '[]'::jsonb);
  v_uuid constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_latest jsonb;
  n_stale integer := 0;
  n_fresh integer := 0;
  n_refused integer := 0;
  n_superseded integer := 0;
  n_inserted integer := 0;
  n_updated integer := 0;
  n_left integer := 0;
begin
  -- Stores run one after the other (two machines may run the job at once).
  perform pg_advisory_xact_lock(hashtextextended('screening_v2.candidate_ta_priority_store', 0));

  if p_model_version is null or p_model_version !~ '^ta-priority-v[0-9]{1,3}$'
     or jsonb_typeof(v_seen) <> 'array' or jsonb_typeof(v_rows) <> 'array' or jsonb_typeof(v_left) <> 'array'
     or jsonb_array_length(v_seen) > 5000 or jsonb_array_length(v_rows) > 5000 or jsonb_array_length(v_left) > 5000 then
    raise exception 'candidate_ta_priority_store_arguments' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(v_seen) e(x)
              where not coalesce(jsonb_typeof(e.x) = 'object'
                                 and jsonb_typeof(e.x->'candidate_id') = 'string' and (e.x->>'candidate_id') ~ v_uuid
                                 and jsonb_typeof(e.x->'assessment_id') = 'string' and (e.x->>'assessment_id') ~ v_uuid, false)) then
    raise exception 'candidate_ta_priority_store_arguments' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(v_left) e(x)
              where not coalesce(jsonb_typeof(e.x) = 'object'
                                 and jsonb_typeof(e.x->'candidate_id') = 'string' and (e.x->>'candidate_id') ~ v_uuid
                                 and jsonb_typeof(e.x->'assessment_id') = 'string' and (e.x->>'assessment_id') ~ v_uuid
                                 and (e.x->>'left_as') in ('accepted', 'rejected', 'untracked'), false)) then
    raise exception 'candidate_ta_priority_store_arguments' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(v_rows) e(x)
              where not coalesce(jsonb_typeof(e.x) = 'object'
                                 and jsonb_typeof(e.x->'candidate_id') = 'string' and (e.x->>'candidate_id') ~ v_uuid
                                 and jsonb_typeof(e.x->'assessment_id') = 'string' and (e.x->>'assessment_id') ~ v_uuid
                                 and jsonb_typeof(e.x->'role_id') = 'string' and (e.x->>'role_id') ~ v_uuid
                                 and jsonb_typeof(e.x->'scorecard_version_id') = 'string' and (e.x->>'scorecard_version_id') ~ v_uuid
                                 and (coalesce(jsonb_typeof(e.x->'session_id'), 'null') = 'null'
                                      or (jsonb_typeof(e.x->'session_id') = 'string' and (e.x->>'session_id') ~ v_uuid))
                                 and jsonb_typeof(e.x->'raw_score') = 'number' and abs((e.x->>'raw_score')::numeric) < 1000
                                 and jsonb_typeof(e.x->'scored_keys') = 'number'
                                 and (e.x->>'scored_keys')::numeric in (0, 1, 2, 3, 4, 5, 6)
                                 and (e.x->>'band') in ('high', 'medium', 'low')
                                 and (e.x->>'band_basis') in ('relative', 'pooled', 'fixed')
                                 and case when (e.x->>'band_basis') = 'fixed'
                                          then coalesce(jsonb_typeof(e.x->'percentile'), 'null') = 'null'
                                          else jsonb_typeof(e.x->'percentile') = 'number'
                                               and (e.x->>'percentile')::numeric between 0 and 1 end
                                 and jsonb_typeof(e.x->'reference_size') = 'number'
                                 and (e.x->>'reference_size')::numeric >= 0
                                 and (e.x->>'reference_size')::numeric = trunc((e.x->>'reference_size')::numeric)
                                 and (e.x->>'reference_size')::numeric <= 2147483647, false)) then
    raise exception 'candidate_ta_priority_store_arguments' using errcode = '22023';
  end if;
  -- One row per candidate in one call.
  if (select count(*) from jsonb_array_elements(v_rows) e(x))
     <> (select count(distinct (e.x->>'candidate_id')::uuid) from jsonb_array_elements(v_rows) e(x)) then
    raise exception 'candidate_ta_priority_store_arguments' using errcode = '22023';
  end if;

  -- Each named candidate's latest non-R1 assessment, worked out here (never trusted from the caller).
  select coalesce(jsonb_object_agg(u.cid::text, x.aid), '{}'::jsonb) into v_latest
    from (select distinct (e.x->>'candidate_id')::uuid as cid
            from (select x from jsonb_array_elements(v_seen) s(x)
                  union all select x from jsonb_array_elements(v_rows) r(x)
                  union all select x from jsonb_array_elements(v_left) l(x)) e) u
    cross join lateral (
      select a.id as aid from screening_v2.assessments a
       where a.candidate_id = u.cid
         and (a.session_id is null or not exists (
               select 1 from screening_v2.call_sessions s
                where s.id = a.session_id and s.interview_round_id is not null))
       order by a.created_at desc, a.id asc
       limit 1) x;

  -- Entries about any other assessment (a re-score after the caller read, a candidate gone) are ignored.
  select count(*) into n_stale
    from (select x from jsonb_array_elements(v_seen) s(x)
          union all select x from jsonb_array_elements(v_rows) r(x)
          union all select x from jsonb_array_elements(v_left) l(x)) e
   where (v_latest->>(((e.x->>'candidate_id')::uuid)::text)) is distinct from ((e.x->>'assessment_id')::uuid)::text;

  -- 1 supersede: a fresh seen (or row) candidate's rows of other assessments.
  with s as (
    select distinct (e.x->>'candidate_id')::uuid as cid, (e.x->>'assessment_id')::uuid as aid
      from (select x from jsonb_array_elements(v_seen) s(x)
            union all select x from jsonb_array_elements(v_rows) r(x)) e
     where (v_latest->>(((e.x->>'candidate_id')::uuid)::text)) = ((e.x->>'assessment_id')::uuid)::text
  )
  update screening_v2.candidate_ta_priorities t
     set superseded_at = greatest(now(), t.created_at)
    from s
   where t.candidate_id = s.cid and t.assessment_id <> s.aid and t.superseded_at is null;
  get diagnostics n_superseded = row_count;

  -- 2 upsert the rows.
  select count(*),
         count(*) filter (where c.decision_use_blocked_at is not null or exists (
           select 1 from screening_v2.data_subject_requests d
            where d.candidate_id = c.id
              and d.request_type in ('restrict', 'delete')
              and d.request_status in ('pending', 'in_progress', 'fulfilled')))
    into n_fresh, n_refused
    from jsonb_array_elements(v_rows) e(x)
    join screening_v2.candidates c on c.id = (e.x->>'candidate_id')::uuid
   where (v_latest->>(((e.x->>'candidate_id')::uuid)::text)) = ((e.x->>'assessment_id')::uuid)::text;

  with r as (
    select (e.x->>'candidate_id')::uuid as candidate_id, (e.x->>'assessment_id')::uuid as assessment_id,
           coalesce((e.x->>'session_id')::uuid, a.session_id) as session_id,
           (e.x->>'role_id')::uuid as role_id, (e.x->>'scorecard_version_id')::uuid as scorecard_version_id,
           round((e.x->>'raw_score')::numeric, 4) as raw_score, (e.x->>'scored_keys')::smallint as scored_keys,
           e.x->>'band' as band, e.x->>'band_basis' as band_basis,
           round((e.x->>'percentile')::numeric, 4) as percentile, (e.x->>'reference_size')::integer as reference_size
      from jsonb_array_elements(v_rows) e(x)
      join screening_v2.candidates c on c.id = (e.x->>'candidate_id')::uuid
      join screening_v2.assessments a on a.id = (e.x->>'assessment_id')::uuid
     where (v_latest->>(((e.x->>'candidate_id')::uuid)::text)) = ((e.x->>'assessment_id')::uuid)::text
       and c.decision_use_blocked_at is null
       and not exists (
         select 1 from screening_v2.data_subject_requests d
          where d.candidate_id = c.id
            and d.request_type in ('restrict', 'delete')
            and d.request_status in ('pending', 'in_progress', 'fulfilled'))
  ), up as (
    insert into screening_v2.candidate_ta_priorities as t
      (candidate_id, assessment_id, session_id, role_id, scorecard_version_id, model_version, raw_score,
       scored_keys, band, band_basis, percentile, reference_size)
    select r.candidate_id, r.assessment_id, r.session_id, r.role_id, r.scorecard_version_id, p_model_version,
           r.raw_score, r.scored_keys, r.band, r.band_basis, r.percentile, r.reference_size
      from r
    on conflict (candidate_id, assessment_id) do update
       set session_id = excluded.session_id,
           role_id = excluded.role_id,
           scorecard_version_id = excluded.scorecard_version_id,
           model_version = excluded.model_version,
           raw_score = excluded.raw_score,
           scored_keys = excluded.scored_keys,
           band = excluded.band,
           band_basis = excluded.band_basis,
           percentile = excluded.percentile,
           reference_size = excluded.reference_size,
           computed_at = now(),
           band_changed_at = case when t.band is distinct from excluded.band then now() else t.band_changed_at end,
           superseded_at = null
     where t.superseded_at is not null
        or (t.band, t.band_basis, t.raw_score, t.percentile, t.reference_size, t.model_version, t.scored_keys,
            t.role_id, t.scorecard_version_id, t.session_id)
           is distinct from
           (excluded.band, excluded.band_basis, excluded.raw_score, excluded.percentile, excluded.reference_size,
            excluded.model_version, excluded.scored_keys, excluded.role_id, excluded.scorecard_version_id,
            excluded.session_id)
    returning (t.xmax::text = '0') as inserted
  )
  select count(*) filter (where up.inserted), count(*) filter (where not up.inserted)
    into n_inserted, n_updated
    from up;

  -- 3 freeze: the first time the candidate is seen out of TA pending.
  with l as (
    select (e.x->>'candidate_id')::uuid as cid, (e.x->>'assessment_id')::uuid as aid, e.x->>'left_as' as left_as
      from jsonb_array_elements(v_left) e(x)
     where (v_latest->>(((e.x->>'candidate_id')::uuid)::text)) = ((e.x->>'assessment_id')::uuid)::text
  )
  update screening_v2.candidate_ta_priorities t
     set left_pending_at = now(), left_pending_as = l.left_as, band_at_left = t.band
    from l
   where t.candidate_id = l.cid and t.assessment_id = l.aid and t.left_pending_at is null;
  get diagnostics n_left = row_count;

  return jsonb_build_object(
    'inserted', n_inserted,
    'updated', n_updated,
    'unchanged', n_fresh - n_refused - n_inserted - n_updated,
    'superseded', n_superseded,
    'left', n_left,
    'refused', n_refused,
    'stale', n_stale);
end;
$$;
comment on function screening_v2.candidate_ta_priority_store(text, jsonb, jsonb, jsonb) is
  '0244: the one way candidate_ta_priorities is written (advisory lock; entries about any assessment but the '
  'candidate''s latest are ignored as stale; supersede, upsert on change, freeze once). service_role only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §3 the list helpers (successors of 0198's, 0227's and 0218's)
-- ═══════════════════════════════════════════════════════════════════════
create or replace function screening_v2.candidate_list_ta(p_query jsonb)
returns text[]
language plpgsql
immutable
set search_path = pg_catalog, screening_v2
as $$
declare
  v text[];
  -- ▼ 0244: the review priority codes
  v_p text[];
  -- ▲ 0244
begin
  v := screening_v2.candidate_list_codes(p_query->'ta', 3);
  if exists (select 1 from unnest(v) t(x) where t.x not in ('accepted', 'rejected', 'pending'))
     or (select count(distinct t.x) from unnest(v) t(x)) <> cardinality(v) then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  -- ▼ 0244: the review priority (`ta_priority`: at most 3 distinct of high, medium, low; absent or null is none)
  -- narrows the pending part of the TA filter. It rides in the same array as `pending_high`, `pending_medium`,
  -- `pending_low`, after the TA codes; with none the array is the one above exactly.
  v_p := screening_v2.candidate_list_codes(p_query->'ta_priority', 3);
  if exists (select 1 from unnest(v_p) t(x) where t.x not in ('high', 'medium', 'low'))
     or (select count(distinct t.x) from unnest(v_p) t(x)) <> cardinality(v_p) then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  v := v || coalesce((select array_agg('pending_' || t.x order by t.i) from unnest(v_p) with ordinality t(x, i)), array[]::text[]);
  -- ▲ 0244
  return v;
end;
$$;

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
    -- ▼ 0207: on the facts, the page's group-and-status rule (see the header). The cube holds no group:
    -- there the status key alone, and a read whose status filter needs a sub-status scans the facts.
    if a = 'f' then
      v := v || ('(cardinality($3::text[]) = 0'
        || case when not ('group' = any(s))
             then ' or (cardinality($30::text[]) > 0 and (case when $2::boolean then f.candidate_group else f.candidate_group_viewer end) <> ''disconnected'')'
             else '' end
        || ' or ((case when $2::boolean then f.candidate_group else f.candidate_group_viewer end) = ''disconnected'''
        || ' and (case when $2::boolean then f.group_sub else f.group_sub_viewer end) = any($3::text[]))'
        || ' or (case when $2::boolean then f.status_key else f.status_key_viewer end) = any($3::text[]))')::text;
    else
    -- ▲ 0207
      v := v || format('(cardinality($3::text[]) = 0 or (case when $2::boolean then %1$s.status_key else %1$s.status_key_viewer end) = any($3::text[]))', a);
    end if; -- ▼▲ 0207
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
  if not ('ta' = any(s)) then
    -- The TA decision ($29). The cube has no TA dimension: there the predicate is "no TA filter", and a
    -- read with one takes the facts (v_scan), as for the rubric ticks.
    if a = 'f' then
      -- ▼ 0244: a review priority code (pending_high | pending_medium | pending_low, candidate_list_ta) narrows
      -- TA pending to those bands and implies TA pending; with none, the old predicate exactly. A nested CASE, so
      -- the band list is never read unless a priority is asked for; it is read ONCE (an array initplan): the
      -- current row of each candidate's latest assessment (candidate_ta_priority_band), no decision-use block.
      -- was:       v := v || '(cardinality($29::text[]) = 0 or f.ta_decision = any($29::text[]))'::text;
      v := v || ('(cardinality($29::text[]) = 0 or coalesce(case when f.ta_decision = ''pending'' then '
        || '(case when not ($29::text[] && array[''pending_high'', ''pending_medium'', ''pending_low'']::text[]) '
        || 'then ''pending'' = any($29::text[]) '
        || 'else f.candidate_id = any (array(select p.candidate_id from screening_v2.candidate_ta_priorities p '
        || 'join screening_v2.candidates pc on pc.id = p.candidate_id and pc.decision_use_blocked_at is null '
        || 'where p.superseded_at is null '
        || 'and (''pending_'' || screening_v2.candidate_ta_priority_band(p.candidate_id)) = any($29::text[]))) end) '
        || 'else f.ta_decision = any($29::text[]) end, false))')::text;
      -- ▲ 0244
    else
      v := v || '(cardinality($29::text[]) = 0)'::text;
    end if;
  end if;
  -- ▼ 0207: the group ($30), the Disconnected sub-status ($31), the date added ($31, $32) and the scorecard
  -- date ($33, $34). The cube has none of them: there each predicate is "no such filter", and a read with
  -- one takes the facts (v_scan), as for the TA filter. Staff read the staff group, viewers the viewer's.
  if not ('group' = any(s)) then
    if a = 'f' then
      v := v || '(cardinality($30::text[]) = 0 or (case when $2::boolean then f.candidate_group else f.candidate_group_viewer end) = any($30::text[]))'::text;
    else
      v := v || '(cardinality($30::text[]) = 0)'::text;
    end if;
  end if;
  if not ('added' = any(s)) then
    if a = 'f' then
      v := v || '(($31::timestamptz is null or f.waiting_since >= $31::timestamptz) and ($32::timestamptz is null or f.waiting_since < $32::timestamptz))'::text;
    else
      v := v || '($31::timestamptz is null and $32::timestamptz is null)'::text;
    end if;
  end if;
  if not ('scored' = any(s)) then
    if a = 'f' then
      -- A null scorecard_at never matches a scored filter (no comparison with null is true).
      v := v || '(($33::timestamptz is null or f.scorecard_at >= $33::timestamptz) and ($34::timestamptz is null or f.scorecard_at < $34::timestamptz))'::text;
    else
      v := v || '($33::timestamptz is null and $34::timestamptz is null)'::text;
    end if;
  end if;
  -- ▲ 0207
  -- ▼ 0218: the lane ($35), read from the link at query time. The cube has no lane: there it is "no lane
  -- filter", and a read with one takes the facts (v_scan), as for the groups.
  if not ('lead' = any(s)) then
    if a = 'f' then
      v := v || '($35::text is null or screening_v2.candidate_lead_lane(f.candidate_id) = $35::text)'::text;
    else
      v := v || '($35::text is null)'::text;
    end if;
  end if;
  -- ▲ 0218
  -- ▼ 0227: the bucket ($36): the people of one bucket the acting user may open (candidate_list_bucket). The
  -- member list is read ONCE (an array initplan) and keyed on the facts' primary key. The cube has no bucket:
  -- there it is "no bucket filter", and a read with one takes the facts (v_scan), as for the lane.
  if not ('bucket' = any(s)) then
    if a = 'f' then
      v := v || '($36::uuid is null or f.candidate_id = any (array(select screening_v2.candidate_bucket_member_ids($36::uuid))))'::text;
    else
      v := v || '($36::uuid is null)'::text;
    end if;
  end if;
  -- ▲ 0227
  if a = 'f' and p_terms > 0 and not ('search' = any(s)) then
    v := v || screening_v2.candidate_list_search_sql(p_terms, coalesce(p_phone, false));
  end if;
  return array_to_string(v, ' and ');
end;
$$;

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
    || '''rubric'', case when c.decision_use_blocked_at is null then f.rubric end, '
    || '''ta_decision'', f.ta_decision, '
    -- ▼ 0207
    || '''group'', case when $2::boolean then f.candidate_group else f.candidate_group_viewer end, '
    || '''group_sub'', case when $2::boolean then f.group_sub else f.group_sub_viewer end, '
    -- ▼ 0218: the row's lane
    -- was:     || '''scorecard_at'', f.scorecard_at)'
    || '''scorecard_at'', f.scorecard_at, '
    -- ▼ 0244: the review priority, only while TA pending and not decision-blocked (null otherwise)
    -- was:     || '''lead_lane'', screening_v2.candidate_lead_lane(c.id))'
    || '''lead_lane'', screening_v2.candidate_lead_lane(c.id), '
    || '''ta_priority'', case when c.decision_use_blocked_at is null and f.ta_decision = ''pending'' '
    || 'then screening_v2.candidate_ta_priority_band(c.id) end)'
    -- ▲ 0244
    -- ▲ 0218
    -- ▲ 0207
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §4 grants
-- ═══════════════════════════════════════════════════════════════════════
-- The read-time helper and the three list builders: executable by no API role (they run inside the reads).
revoke all on function screening_v2.candidate_ta_priority_band(uuid) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_ta(jsonb) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_where_sql(text, text[], integer, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_row_sql() from public, anon, authenticated, service_role;
-- The job's reads and its store, and the legacy list's read: service_role only.
revoke all on function screening_v2.candidate_ta_priority_bands(uuid[]) from public, anon, authenticated;
revoke all on function screening_v2.candidate_ta_priority_inputs(text[], integer) from public, anon, authenticated;
revoke all on function screening_v2.candidate_ta_priority_store(text, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function screening_v2.candidate_ta_priority_bands(uuid[]) to service_role;
grant execute on function screening_v2.candidate_ta_priority_inputs(text[], integer) to service_role;
grant execute on function screening_v2.candidate_ta_priority_store(text, jsonb, jsonb, jsonb) to service_role;

notify pgrst, 'reload schema';
