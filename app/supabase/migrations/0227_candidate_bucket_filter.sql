-- 0227: a bucket as a filter of the Candidates list (release 2 of the buckets; owner 2026-12-19: buckets combine
-- with every other filter, sort, search, count, the group colour bar and the Next / previous walk).
--
-- THE FILTER. `bucket` is one bucket id in the list's query object; `bucket_user` is the acting login, set by the
-- API from the verified principal and NEVER read from a request (the route refuses it as an unknown key).
-- §1 candidate_list_bucket(query): null when there is no bucket; the bucket id when
--    candidate_bucket_access(bucket_user, bucket) says owner or shared; otherwise the NIL uuid, which matches
--    nobody. A bucket the user cannot open, an archived one and one that does not exist therefore all answer the
--    same EMPTY list with total 0, never a wider one, and say nothing about whether the bucket exists. A
--    malformed `bucket` or `bucket_user` is refused (22023, `candidate_list_query`) like `lead`.
-- §2 the reads. Parameter $36 is the bucket: where_sql adds `f.candidate_id = any (array(select
--    candidate_bucket_member_ids($36)))` on the facts. The members are the seam release 3 replaces, so this file
--    knows nothing of how a bucket holds its people. With no bucket the clause is `$36 is null`: the planner
--    folds it away (a custom plan with the parameter known) and the statement is the one 0218 ran. The cube has no
--    buckets: a bucket filter makes the read scan the facts (v_scan), takes the scope counts from the facts (as
--    under a date or a lane filter), and the eight group counts, the lane counts, the TA counts and the walk all
--    take it, so they add up to the list's total. The list's own scope (owner_id for an interviewer, the staff
--    or viewer view) is applied on top, as for every other filter. page, facets and review_next answer
--    `bucket_ready: true`, so an API can tell this database from an older one that would ignore `bucket`.
--    candidate_list_rubric_resolve is lifted too (design D listed five functions): it runs where_sql with a skip
--    list and binds only 27 parameters, so it must skip 'bucket' as it skips 'lead'.
--    Each function is lifted from its NEWEST declaration (0218, checked over every migration) byte for byte,
--    with every change between `-- ▼ 0227` and `-- ▲ 0227`; a `-- was: <text>` line inside a hunk is the one line
--    that hunk replaces (candidate-bucket-filter-migration.test.ts strips them and compares).
--
-- DEPENDS ON 0225 (candidate_bucket_access, candidate_bucket_member_ids), applied before it by number. A read
-- with no bucket never touches them.
-- ADDITIVE. New and replaced functions only; no table, column or index. Re-runnable. Functions keep 0218's
-- search_path and timezone settings and take no other SET clause.
-- DEPLOY ORDER: migrations before the API. An older API never sends `bucket`.
-- Rollback: deploy the previous API (the functions stay; nothing sends the filter).
set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- §1 the bucket filter
-- ═══════════════════════════════════════════════════════════════════════
create or replace function screening_v2.candidate_list_bucket(p_query jsonb)
returns uuid
language plpgsql
stable
set search_path = pg_catalog
as $$
declare
  v_bucket uuid;
  v_user uuid;
begin
  if p_query is null or not (p_query ? 'bucket') or jsonb_typeof(p_query->'bucket') = 'null' then
    return null;
  end if;
  if jsonb_typeof(p_query->'bucket') <> 'string'
     or (p_query->>'bucket') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  v_bucket := (p_query->>'bucket')::uuid;
  if p_query ? 'bucket_user' and jsonb_typeof(p_query->'bucket_user') <> 'null' then
    if jsonb_typeof(p_query->'bucket_user') <> 'string'
       or (p_query->>'bucket_user') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'candidate_list_query' using errcode = '22023';
    end if;
    v_user := (p_query->>'bucket_user')::uuid;
  end if;
  -- No acting user, no access, an archived or unknown bucket: the nil id, which no member row carries.
  if v_user is not null and screening_v2.candidate_bucket_access(v_user, v_bucket) is not null then
    return v_bucket;
  end if;
  return '00000000-0000-0000-0000-000000000000'::uuid;
end;
$$;
comment on function screening_v2.candidate_list_bucket(jsonb) is
  '0227: the bucket filter of a list query: null, the bucket id, or the nil id when the acting user cannot open it.';

-- ═══════════════════════════════════════════════════════════════════════
-- §2 the reads (successors of 0218's)
-- ═══════════════════════════════════════════════════════════════════════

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
      v := v || '(cardinality($29::text[]) = 0 or f.ta_decision = any($29::text[]))'::text;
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
          -- ▼ 0207: + group, added, scored
          array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta', 'search',
          -- ▼ 0218: + lead (this pass binds no $35)
          -- was:                 'group', 'added', 'scored'], 0, false))
          -- ▼ 0227: + bucket (this pass binds no $36)
          -- was:                 'group', 'added', 'scored', 'lead'], 0, false))
                'group', 'added', 'scored', 'lead', 'bucket'], 0, false))
          -- ▲ 0227
          -- ▲ 0218
          -- ▲ 0207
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
  v_ta text[];
  g record;          -- ▼▲ 0207: the group and date filters
  v_grouped boolean; -- ▼▲ 0207: any of them set
  -- ▼ 0218: the lane filter ($35), null for none
  v_lead text := screening_v2.candidate_list_lead(p_query);
  -- ▲ 0218
  -- ▼ 0227: the bucket filter ($36), null for none; a bucket the acting user cannot open is the nil id
  v_bucket uuid := screening_v2.candidate_list_bucket(p_query);
  -- ▲ 0227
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
  v_ta := screening_v2.candidate_list_ta(p_query);
  -- ▼ 0207
  select * into g from screening_v2.candidate_list_groups(p_query);
  -- A sub-status that is no status key (`archived_unscreened`) is only on the facts too.
  v_grouped := cardinality(g.groups) > 0 or g.added_lo is not null or g.added_hi is not null
               or g.scored_lo is not null or g.scored_hi is not null or 'archived_unscreened' = any(p.statuses);
  -- ▲ 0207
  select null::boolean as in_flight_shell, null::numeric as latest_score, null::timestamptz as waiting_since,
         null::timestamptz as created_at, null::uuid as candidate_id
    into a;
  v_terms := cardinality(p.patterns);
  -- ▼ 0218: or a lane filter
  -- was:   v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped; -- ▼▲ 0207: or v_grouped
  -- ▼ 0227: or a bucket filter
  -- was:   v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped or v_lead is not null;
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped or v_lead is not null or v_bucket is not null;
  -- ▲ 0227
  -- ▲ 0218

  execute screening_v2.candidate_list_total_sql(v_terms, p.with_phone, v_scan)
    into v_total
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
          null::timestamptz, null::uuid, null::uuid, 50001, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218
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
            a.created_at, a.candidate_id, null::uuid, p_limit, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218
  end if;

  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  return jsonb_build_object(
    'rows', v_rows,
    'has_more', coalesce(v_more, false),
    'total', v_total,
    'total_capped', v_total_capped,
    'capped', v_capped,
    'anchor_missing', v_missing,
    -- ▼ 0218: this database reads `lead`
    -- was:     'facts_as_of', now()) || v_pending;
    -- ▼ 0227: this database reads `bucket`
    -- was:     'facts_as_of', now(), 'lead_ready', true) || v_pending;
    'facts_as_of', now(), 'lead_ready', true, 'bucket_ready', true) || v_pending;
    -- ▲ 0227
    -- ▲ 0218
end;
$$;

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
  -- ▼ 0207: + group (a panel filter: the scope counts leave it out)
  v_panel constant text[] := array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta',
                                   'group'];
  -- ▲ 0207
  v_scope jsonb;
  v_jobs jsonb;
  v_review jsonb;
  v_flags jsonb;
  v_rubric jsonb;
  v_pending jsonb;
  v_capped boolean := false;
  v_group boolean;
  v_ta text[];
  g record;          -- ▼▲ 0207: the group and date filters
  v_grouped boolean; -- ▼▲ 0207: any of them set
  -- ▼ 0218: the lane filter ($35), null for none
  v_lead text := screening_v2.candidate_list_lead(p_query);
  v_leads jsonb;     -- the lane counts
  -- ▲ 0218
  -- ▼ 0227: the bucket filter ($36), null for none; a bucket the acting user cannot open is the nil id
  v_bucket uuid := screening_v2.candidate_list_bucket(p_query);
  -- ▲ 0227
  v_ta_counts jsonb;
  v_dated boolean;   -- ▼▲ 0207: a date filter is set (the cube has no dates)
  v_groups jsonb;    -- ▼▲ 0207: the group counts
begin
  select * into p from screening_v2.candidate_list_params(p_query);
  select * into r from screening_v2.candidate_list_rubric_resolve(p_query, p.owner_id, p.role_id, p.job_id, p.job_state);
  v_ta := screening_v2.candidate_list_ta(p_query);
  -- ▼ 0207
  select * into g from screening_v2.candidate_list_groups(p_query);
  -- A sub-status that is no status key (`archived_unscreened`) is only on the facts too.
  v_grouped := cardinality(g.groups) > 0 or g.added_lo is not null or g.added_hi is not null
               or g.scored_lo is not null or g.scored_hi is not null or 'archived_unscreened' = any(p.statuses);
  -- ▲ 0207
  -- rubric_group: absent or null is true (an older client gets the group); anything but a boolean is refused.
  if p_query ? 'rubric_group' and jsonb_typeof(p_query->'rubric_group') not in ('boolean', 'null') then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  v_group := coalesce((p_query->>'rubric_group')::boolean, true);
  v_terms := cardinality(p.patterns);
  -- ▼ 0218: or a lane filter
  -- was:   v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped; -- ▼▲ 0207: or v_grouped
  -- ▼ 0227: or a bucket filter
  -- was:   v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped or v_lead is not null;
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped or v_lead is not null or v_bucket is not null;
  -- ▲ 0227
  -- ▲ 0218
  -- ▼ 0218: the lane is scope too (beside the job): under it the scope counts come from the facts
  -- was:   v_dated := g.added_lo is not null or g.added_hi is not null or g.scored_lo is not null or g.scored_hi is not null; -- ▼▲ 0207
  v_dated := g.added_lo is not null or g.added_hi is not null or g.scored_lo is not null or g.scored_hi is not null
  -- ▼ 0227: the bucket is scope too: the scope counts come from the facts
  -- was:              or v_lead is not null;
             or v_lead is not null or v_bucket is not null;
  -- ▲ 0227
  -- ▲ 0218

  -- ▼ 0207: with a date filter the scope counts come from the facts (the dates are scope: they sit beside
  -- the job filter), one row each, the cube's columns named alike; without one, from the cube as before.
  execute format(
    'with sc as (%1$s) '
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
    case when v_dated then
      format('select f.status_key, f.status_key_viewer, f.latest_recommendation, f.resume_review, f.intake_type, '
        || '(f.latest_score is not null) as assessed, 1::bigint as n, '
        || '(case when $2::boolean then f.status_key else f.status_key_viewer end) as k from %1$s where %2$s',
        v_from, screening_v2.candidate_list_where_sql('facts', v_panel, 0, false))
    else
      format('select x.*, (case when $2::boolean then x.status_key else x.status_key_viewer end) as k from %1$s where %2$s',
        v_cube, screening_v2.candidate_list_where_sql('cube', v_panel, 0, false))
    end)
    -- ▲ 0207
    into v_scope
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218

  -- ▼ 0207: from the facts with a date filter, as the scope counts above
  execute format(
    'select jsonb_build_object(''all'', coalesce(sum(%3$s), 0), '
    || '''active'', coalesce(sum(%3$s) filter (where m.status = ''enabled''), 0), '
    || '''paused'', coalesce(sum(%3$s) filter (where m.status = ''paused''), 0)) from %1$s where %2$s',
    case when v_dated then v_from else v_cube end,
    screening_v2.candidate_list_where_sql(case when v_dated then 'facts' else 'cube' end, v_panel || array['job_state'], 0, false),
    case when v_dated then '1' else 'x.n' end)
    -- ▲ 0207
    into v_jobs
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218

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
            null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218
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
            null::timestamptz, null::uuid, null::uuid, 50001, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218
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
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218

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
            null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, r.metrics, v_ta,
            -- ▼ 0218: $35
            -- was:             g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
            -- ▼ 0227: $36
            -- was:             g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
            g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
            -- ▲ 0227
            -- ▲ 0218
  end if;

  -- The TA group: ONE pass over the scope's facts rows that the recommendation filter keeps (the other
  -- panel filters, the search and the TA filter itself left out, as the page counts it), per
  -- recommendation the three decisions and `untracked` (a recommendation with no tracked Ashby
  -- application). In this function's one snapshot, so per recommendation the four add up to the
  -- recommendation's count above (the cube is kept in the facts' own transactions).
  execute format(
    'with g as (select f.latest_recommendation as rec, coalesce(f.ta_decision, ''untracked'') as ta, count(*) as n '
    || 'from %1$s where %2$s and f.latest_recommendation is not null group by 1, 2) '
    || 'select jsonb_object_agg(rc.rec, jsonb_build_object('
    || '''accepted'', coalesce((select g.n from g where g.rec = rc.rec and g.ta = ''accepted''), 0), '
    || '''rejected'', coalesce((select g.n from g where g.rec = rc.rec and g.ta = ''rejected''), 0), '
    || '''pending'', coalesce((select g.n from g where g.rec = rc.rec and g.ta = ''pending''), 0), '
    || '''untracked'', coalesce((select g.n from g where g.rec = rc.rec and g.ta = ''untracked''), 0))) '
    || 'from unnest(array[''advance'', ''hold'', ''reject'']) rc(rec)',
    v_from, screening_v2.candidate_list_where_sql('facts',
      array['status', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta', 'group'], 0, false)) -- ▼▲ 0207: + group
    into v_ta_counts
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218

  -- ▼ 0207: the groups. ONE pass over the current view's facts rows with every filter but the group and
  -- the status (the search, the ticks, the TA filter and the dates included), so the
  -- eight counts add up to the list's total without those three. Every group is answered, zeros
  -- included; `group_sub` counts the Disconnected sub-statuses (over the same rows); `group_pending` the rows the refresher has
  -- not yet given a group (0 once every row is of this version, which readiness waits for), so
  -- `group_total` = the eight + group_pending, always.
  execute format(
    'with gr as materialized (select (case when $2::boolean then f.candidate_group else f.candidate_group_viewer end) as grp, '
    || '(case when $2::boolean then f.group_sub else f.group_sub_viewer end) as sub from %1$s where %2$s) '
    || 'select jsonb_build_object('
    || '''group'', (select jsonb_object_agg(o.k, coalesce((select count(*) from gr where gr.grp = o.k), 0)) '
    || 'from unnest(array[''in_process'', ''select'', ''borderline'', ''reject'', ''no_response'', ''disconnected'', ''advanced'', ''hired'']) o(k)), '
    || '''group_sub'', (select coalesce(jsonb_object_agg(t.sub, t.n), ''{}''::jsonb) from '
    || '(select gr.sub, count(*) as n from gr where gr.grp = ''disconnected'' and gr.sub is not null group by gr.sub) t), '
    || '''group_total'', (select count(*) from gr), '
    || '''group_pending'', (select count(*) from gr where gr.grp is null))',
    screening_v2.candidate_list_from_sql('facts', v_terms > 0),
    screening_v2.candidate_list_where_sql('facts', array['status', 'group'], v_terms, p.with_phone))
    into v_groups
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi;
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead;
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket;
          -- ▲ 0227
          -- ▲ 0218
  -- ▲ 0207

  -- ▼ 0218: the lanes. ONE pass over the current view's facts rows with every filter but the lane (the
  -- groups, the status and the search included): `all` is the list's total without the lane filter; warm
  -- and cold leave out the rows with no lane.
  execute format(
    'with ln as materialized (select screening_v2.candidate_lead_lane(f.candidate_id) as lane from %1$s where %2$s) '
    || 'select jsonb_build_object(''all'', count(*), ''warm'', count(*) filter (where lane = ''warm''), '
    || '''cold'', count(*) filter (where lane = ''cold'')) from ln',
    screening_v2.candidate_list_from_sql('facts', v_terms > 0),
    screening_v2.candidate_list_where_sql('facts', array['lead'], v_terms, p.with_phone))
    into v_leads
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone,
          null::integer, null::integer, null::boolean, null::numeric, null::timestamptz, null::timestamptz,
          null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead;
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket;
          -- ▲ 0227
  -- ▲ 0218
  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  return v_scope || v_groups || jsonb_build_object( -- ▼▲ 0207: || v_groups
    'job_state', v_jobs,
    'review', jsonb_build_object('all', v_review->'all', 'not_reviewed', v_review->'not_reviewed', 'reviewed', v_review->'reviewed'),
    'visible', v_review->'visible',
    'arriving', jsonb_build_object('count', v_review->'arriving', 'oldest_created_at', v_review->'oldest_arrival'),
    'phone_progress_unknown', v_flags->'phone_progress_unknown',
    'phone_searchable', v_flags->'phone_searchable',
    'rubric', v_rubric,
    'ta_decision', v_ta_counts,
    'search_capped', v_capped,
    -- ▼ 0218: the lane counts; this database reads `lead`
    -- was:     'facts_as_of', now()) || v_pending;
    -- ▼ 0227: this database reads `bucket`
    -- was:     'facts_as_of', now(), 'lead', v_leads, 'lead_ready', true) || v_pending;
    'facts_as_of', now(), 'lead', v_leads, 'lead_ready', true, 'bucket_ready', true) || v_pending;
    -- ▲ 0227
    -- ▲ 0218
end;
$$;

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
  v_ta text[];
  g record;          -- ▼▲ 0207: the group and date filters
  v_grouped boolean; -- ▼▲ 0207: any of them set
  -- ▼ 0218: the lane filter ($35), null for none
  v_lead text := screening_v2.candidate_list_lead(p_query);
  -- ▲ 0218
  -- ▼ 0227: the bucket filter ($36), null for none; a bucket the acting user cannot open is the nil id
  v_bucket uuid := screening_v2.candidate_list_bucket(p_query);
  -- ▲ 0227
begin
  if p_current is null then
    raise exception 'candidate_list_current' using errcode = '22023';
  end if;
  select * into p from screening_v2.candidate_list_params(p_query);
  select * into r from screening_v2.candidate_list_rubric_resolve(p_query, p.owner_id, p.role_id, p.job_id, p.job_state);
  v_ta := screening_v2.candidate_list_ta(p_query);
  -- ▼ 0207
  select * into g from screening_v2.candidate_list_groups(p_query);
  -- A sub-status that is no status key (`archived_unscreened`) is only on the facts too.
  v_grouped := cardinality(g.groups) > 0 or g.added_lo is not null or g.added_hi is not null
               or g.scored_lo is not null or g.scored_hi is not null or 'archived_unscreened' = any(p.statuses);
  -- ▲ 0207
  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  -- The list filtered to Reviewed holds nobody to walk to.
  if p.review = 'reviewed' then
    return jsonb_build_object('next_id', null, 'others_not_reviewed', 0, 'current_open', false, 'search_capped', false,
      -- ▼ 0218: this database reads `lead`
      -- was:       'facts_as_of', now()) || v_pending;
      -- ▼ 0227: this database reads `bucket`
      -- was:       'facts_as_of', now(), 'lead_ready', true) || v_pending;
      'facts_as_of', now(), 'lead_ready', true, 'bucket_ready', true) || v_pending;
      -- ▲ 0227
      -- ▲ 0218
  end if;
  v_terms := cardinality(p.patterns);
  -- ▼ 0218: or a lane filter
  -- was:   v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped; -- ▼▲ 0207: or v_grouped
  -- ▼ 0227: or a bucket filter
  -- was:   v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped or v_lead is not null;
  v_scan := v_terms > 0 or jsonb_array_length(r.ticks) > 0 or cardinality(v_ta) > 0 or v_grouped or v_lead is not null or v_bucket is not null;
  -- ▲ 0227
  -- ▲ 0218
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
            a.created_at, a.candidate_id, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218
  end if;
  if v_next is null then
    execute format('select f.candidate_id from %1$s where %2$s order by %3$s limit 1',
      screening_v2.candidate_list_from_sql('facts', v_terms > 0), v_where, screening_v2.candidate_list_order_sql(p.sort_order, false))
      into v_next
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
            null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218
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
              null::uuid, null::uuid, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218
      execute format('select exists (select 1 from %1$s where %2$s and f.candidate_id = $24::uuid), '
        || '(select count(*) from %1$s where %2$s and f.candidate_id <> $24::uuid '
        || 'and f.candidate_id in (select dd.candidate_id from screening_v2.candidate_list_dirty dd) and not %3$s)',
        screening_v2.candidate_list_from_sql('facts'), screening_v2.candidate_list_where_sql('facts', null, 0, false), v_unmarked)
        into v_current_in_cube, v_marked
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
              p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
              null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218
      v_count := v_count - v_marked - case when v_current_in_cube then 1 else 0 end;
    else
      execute 'select count(*) from (select 1 from ' || screening_v2.candidate_list_from_sql('facts', v_terms > 0)
        || ' where ' || v_where || ' limit $25::integer) q'
        into v_count
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
              p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
              null::timestamptz, null::uuid, p_current, 50001, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218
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
          null::timestamptz, null::uuid, p_current, null::integer, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          -- ▼ 0218: $35
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi; -- ▼▲ 0207: $30..$34
          -- ▼ 0227: $36
          -- was:           g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead; -- ▼▲ 0207: $30..$34
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, v_bucket; -- ▼▲ 0207: $30..$34
          -- ▲ 0227
          -- ▲ 0218

  return jsonb_build_object(
    'next_id', v_next,
    'others_not_reviewed', greatest(v_count, 0),
    'current_open', v_current_open,
    'search_capped', v_capped,
    -- ▼ 0218: this database reads `lead`
    -- was:     'facts_as_of', now()) || v_pending;
    -- ▼ 0227: this database reads `bucket`
    -- was:     'facts_as_of', now(), 'lead_ready', true) || v_pending;
    'facts_as_of', now(), 'lead_ready', true, 'bucket_ready', true) || v_pending;
    -- ▲ 0227
    -- ▲ 0218
end;
$$;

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
    array['role', 'job', 'job_state', 'status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'rubric', 'ta', 'search',
          -- ▼ 0218: + lead (the Dashboard has no filter)
          -- was:           'group', 'added', 'scored']; -- ▼▲ 0207: + group, added, scored
          -- ▼ 0227: + bucket (the Dashboard has no filter)
          -- was:           'group', 'added', 'scored', 'lead'];
          'group', 'added', 'scored', 'lead', 'bucket'];
          -- ▲ 0227
          -- ▲ 0218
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
          null::uuid, 5, '[]'::jsonb, null::text, null::jsonb, array[]::text[],
          -- ▼ 0218: $35, none
          -- was:           array[]::text[], null::timestamptz, null::timestamptz, null::timestamptz, null::timestamptz; -- ▼▲ 0207: $30..$34, none
          -- ▼ 0227: $36, none
          -- was:           array[]::text[], null::timestamptz, null::timestamptz, null::timestamptz, null::timestamptz, null::text;
          array[]::text[], null::timestamptz, null::timestamptz, null::timestamptz, null::timestamptz, null::text, null::uuid;
          -- ▲ 0227
          -- ▲ 0218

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
-- Grants (as 0218's)
-- ═══════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.candidate_list_bucket(jsonb) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_where_sql(text, text[], integer, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_rubric_resolve(jsonb, uuid, uuid, uuid, text) from public, anon, authenticated, service_role;

revoke all on function screening_v2.candidate_list_page(jsonb, integer, integer, uuid, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_facets(jsonb) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_review_next(jsonb, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_dashboard_summary(jsonb) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_page(jsonb, integer, integer, uuid, uuid) to service_role;
grant execute on function screening_v2.candidate_list_facets(jsonb) to service_role;
grant execute on function screening_v2.candidate_list_review_next(jsonb, uuid) to service_role;
grant execute on function screening_v2.candidate_dashboard_summary(jsonb) to service_role;

notify pgrst, 'reload schema';
