-- 0187 (M045 S10, dark): the server-side reads of the Candidates list. Read only by the API routes
-- GET /api/candidates/page, /facets, /review-next, /pick and GET /api/dashboard/summary, and only
-- while CANDIDATE_LIST_MODE=server. With the switch at its default nothing calls them.
--
-- WHY. The Candidates page, its filter counts, "Next not reviewed", the Dashboard numbers and the
-- booking panel's candidate picker each load EVERY candidate with its enrichment and then filter,
-- count, sort and page in the browser (design 3.0). At lakhs of candidates that cannot be fast. 0188
-- stores the list's derived facts per candidate and keeps incremental counts (the cube); these
-- functions answer one page, one set of counts, one "next" or one pick from them, in ONE database
-- round trip each (every request costs the user 0.6 to 1.6 s of fixed network time today).
--
-- MEANING. The web's own functions are the oracle (candidateFilters.ts matchesCandidateFilters and
-- orderCandidates, candidateSearch.ts matchesCandidateSearch, CandidatesPage.tsx's counts,
-- review-queue.ts nextNotReviewed / othersNotReviewed). The parity test
-- (app/supabase/tests/candidate_list_reads_assert.sql, generated and pinned by
-- candidate-list-server-parity.test.ts in the API and candidate-list-server-oracle.test.ts in the web)
-- runs these functions over the made-up 27-candidate fixture for every filter value, search, sort,
-- page size and role, and compares them with the web's functions over the legacy list's answer.
--
-- WHAT.
--   candidate_list_page(query, limit, offset, after, before): one page of list rows (the legacy row
--     fields; personal fields from candidates, the derived ones from candidate_list_facts, the job
--     state joined from ashby_job_mappings at read time), the total, and pending_refresh. Rows past
--     row 2,000 are not reached by OFFSET (design 3m): an offset at or past 2,000 answers no rows and
--     `capped: true`; `after` / `before` (a candidate id) continue by keyset from that row's sort keys.
--   candidate_list_facets(query): every count the page shows. Scope counts and the job-state counts
--     come from the cube (candidate_list_cube_totals); the Review counts, the visible total and the
--     arrivals do too when there is no search; with a search they are counted over the matched facts
--     rows, at most 50,000 of them (`search_capped`).
--   candidate_list_review_next(query, current): the next candidate after `current` in the list's
--     order whose review state is not_reviewed, wrapping once, never `current`, and how many others are
--     not reviewed.
--   candidate_list_pick(query, limit): id, name, role and status key for the booking panel's type-ahead.
--   candidate_dashboard_summary(query): the Dashboard's numbers and its five newest rows.
--
-- PRIVACY, IN SQL. The query object is built by the API from the authenticated principal, never from
-- the request: `owner_id` (interviewers: every read is scoped to their own candidates, on the facts
-- copy for the indexes and on candidates.owner_id, the authoritative column, for every row returned),
-- `staff` (interviewer or admin: the phone reason and the staff status key; a viewer gets
-- status_key_viewer and never the reason) and `with_phone` (admin only: the phone number, and phone
-- digit search; for anyone else a search can never test whether a number belongs to a candidate).
--
-- SAFETY OF THE SQL. Every value is a bound parameter ($1 .. $25, listed below). The statement text is
-- assembled only from constant fragments chosen by a closed set of names (the order, which filters a
-- count skips) and by the NUMBER of search tokens; no request text ever reaches it. Search tokens are
-- folded with screening_v2.fold_search_text (0189) and escaped for LIKE before they are bound, and the
-- expressions match 0189's trigram indexes exactly, so a token of 3 or more characters is an index
-- search. Each statement is planned with its parameter values (EXECUTE ... USING), so a filter that is
-- not set folds away and the plan uses the facts indexes of 0188.
--
-- ORDER OF FILES. This number is lower than 0188 and 0189, whose tables and fold function these read.
-- Every function here is PL/pgSQL, whose body is resolved when it runs, not when it is created, so
-- the file applies before 0188 on an empty database and after it on a live one. Nothing here may be
-- called before 0188 and 0189 are applied (the API calls them only in server mode).
--
-- ACCESS. SECURITY DEFINER, STABLE (read-only: Postgres refuses any write inside them), fixed
-- search_path and timezone UTC (timestamps answer as on PostgREST); the five reads are executable by
-- service_role only, the helpers by nobody but their owner. Additive: new functions only. Rollback:
-- CANDIDATE_LIST_MODE=legacy (nothing calls them); drop the functions to remove them.
--
-- PARAMETERS ($n in every statement built here):
--   $1 owner_id uuid (null: every owner)   $2 staff boolean              $3 statuses text[]
--   $4 recommendations text[]              $5 resume reviews text[]      $6 intake types text[]
--   $7 arriving boolean                    $8 assessed boolean           $9 role_id uuid
--   $10 job (mapping) id uuid              $11 job status text           $12 review state text
--   $13 search patterns text[]             $14 phone patterns text[]     $15 whole-query phone pattern
--   $16 with_phone boolean                 $17 row limit                 $18 row offset
--   $19..$23 the anchor's sort keys (in_flight_shell, latest_score, waiting_since, created_at, id)
--   $24 a candidate id to leave out        $25 a count bound
set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- Helpers (owner only)
-- ═══════════════════════════════════════════════════════════════════════

-- A JSON array of closed-vocabulary codes as text[]: at most p_max, each a lower-case code.
create or replace function screening_v2.candidate_list_codes(p_value jsonb, p_max integer)
returns text[]
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v text[];
begin
  if p_value is null or jsonb_typeof(p_value) = 'null' then
    return array[]::text[];
  end if;
  if jsonb_typeof(p_value) <> 'array' or jsonb_array_length(p_value) > p_max then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_value) e(x)
              where jsonb_typeof(e.x) <> 'string' or (e.x #>> '{}') !~ '^[a-z0-9_]{1,64}$') then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  select coalesce(array_agg(e.x order by e.i), array[]::text[]) into v
    from jsonb_array_elements_text(p_value) with ordinality e(x, i);
  return v;
end;
$$;

-- A JSON boolean (absent or null is false; anything else is refused).
create or replace function screening_v2.candidate_list_flag(p_value jsonb)
returns boolean
language plpgsql
immutable
set search_path = pg_catalog
as $$
begin
  if p_value is null or jsonb_typeof(p_value) = 'null' then
    return false;
  end if;
  if jsonb_typeof(p_value) <> 'boolean' then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  return (p_value #>> '{}')::boolean;
end;
$$;

-- A JSON uuid string or null.
create or replace function screening_v2.candidate_list_uuid(p_value jsonb)
returns uuid
language plpgsql
immutable
set search_path = pg_catalog
as $$
begin
  if p_value is null or jsonb_typeof(p_value) = 'null' then
    return null;
  end if;
  if jsonb_typeof(p_value) <> 'string'
     or (p_value #>> '{}') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  return (p_value #>> '{}')::uuid;
end;
$$;

-- LIKE's own characters, escaped (the default escape character is the backslash).
create or replace function screening_v2.candidate_list_like_escape(p_text text)
returns text
language sql
immutable
strict
set search_path = pg_catalog
as $$ select replace(replace(replace(p_text, '\', '\\'), '%', '\%'), '_', '\_') $$;

-- The query object the API builds, validated and turned into the typed parameters of every read.
-- Search terms (`terms`, the page's tokens) arrive already split (the web's rule: whitespace, after its
-- own fold); each is folded again here with the same function as the index (fold_search_text) and
-- escaped, so a term and the indexed text are folded alike. Phone patterns are digits only and are dropped unless with_phone.
create or replace function screening_v2.candidate_list_params(
  p_query jsonb,
  out owner_id uuid,
  out staff boolean,
  out with_phone boolean,
  out statuses text[],
  out recommendations text[],
  out resume text[],
  out intake text[],
  out arriving boolean,
  out assessed boolean,
  out role_id uuid,
  out job_id uuid,
  out job_state text,
  out review text,
  out patterns text[],
  out phone_patterns text[],
  out whole_phone text,
  out sort_order text)
language plpgsql
stable
set search_path = pg_catalog, screening_v2
as $$
declare
  v_tokens jsonb;
  v_phones jsonb;
  v_n integer;
begin
  if p_query is null or jsonb_typeof(p_query) <> 'object' then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  owner_id := screening_v2.candidate_list_uuid(p_query->'owner_id');
  staff := screening_v2.candidate_list_flag(p_query->'staff');
  with_phone := screening_v2.candidate_list_flag(p_query->'with_phone');
  if with_phone and not staff then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  statuses := screening_v2.candidate_list_codes(p_query->'statuses', 32);
  recommendations := screening_v2.candidate_list_codes(p_query->'recommendations', 8);
  resume := screening_v2.candidate_list_codes(p_query->'resume', 8);
  intake := screening_v2.candidate_list_codes(p_query->'intake', 8);
  arriving := screening_v2.candidate_list_flag(p_query->'arriving');
  assessed := screening_v2.candidate_list_flag(p_query->'assessed');
  role_id := screening_v2.candidate_list_uuid(p_query->'role_id');
  job_id := screening_v2.candidate_list_uuid(p_query->'job_id');
  job_state := nullif(p_query->>'job_state', '');
  if job_state is not null and job_state not in ('enabled', 'paused') then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  review := nullif(p_query->>'review', '');
  if review is not null and review not in ('reviewed', 'not_reviewed') then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  sort_order := coalesce(nullif(p_query->>'order', ''), 'default');
  if sort_order not in ('default', 'arrivals_in_place', 'score_desc', 'score_asc', 'waiting_desc', 'waiting_asc') then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;

  v_tokens := coalesce(p_query->'terms', '[]'::jsonb);
  v_phones := coalesce(p_query->'phone_terms', '[]'::jsonb);
  if jsonb_typeof(v_tokens) <> 'array' or jsonb_typeof(v_phones) <> 'array' then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  v_n := jsonb_array_length(v_tokens);
  if v_n > 50 or jsonb_array_length(v_phones) <> v_n
     or exists (select 1 from jsonb_array_elements(v_tokens) e(x)
                 where jsonb_typeof(e.x) <> 'string' or length(e.x #>> '{}') not between 1 and 200)
     or exists (select 1 from jsonb_array_elements(v_phones) e(x)
                 where jsonb_typeof(e.x) <> 'null'
                   and (jsonb_typeof(e.x) <> 'string' or (e.x #>> '{}') !~ '^[0-9]{4,64}$')) then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  patterns := coalesce((
    select array_agg('%' || screening_v2.candidate_list_like_escape(screening_v2.fold_search_text(e.x)) || '%' order by e.i)
      from jsonb_array_elements_text(v_tokens) with ordinality e(x, i)), array[]::text[]);
  phone_patterns := coalesce((
    select array_agg(case when with_phone and jsonb_typeof(e.x) = 'string' then '%' || (e.x #>> '{}') || '%' end order by e.i)
      from jsonb_array_elements(v_phones) with ordinality e(x, i)), array[]::text[]);
  whole_phone := nullif(p_query->>'whole_phone', '');
  if whole_phone is not null and whole_phone !~ '^[0-9]{4,64}$' then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  whole_phone := case when with_phone and v_n > 0 and whole_phone is not null then '%' || whole_phone || '%' end;
end;
$$;

-- The search predicate for p_tokens tokens over candidates `c`: every token in the folded name and
-- email (one text, a newline between, so no token spans the two), or, with p_phone, its digits in
-- the phone digits; or the whole query's digits in the phone digits. The two expressions are exactly
-- 0189's index expressions.
create or replace function screening_v2.candidate_list_search_sql(p_tokens integer, p_phone boolean)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_hay constant text := 'screening_v2.fold_search_text(coalesce(c.name, '''') || E''\n'' || coalesce(c.email, ''''))';
  v_ph constant text := 'regexp_replace(coalesce(c.phone_e164, ''''), ''\D'', '''', ''g'')';
  v_parts text[] := array[]::text[];
  k integer;
begin
  if p_tokens is null or p_tokens < 1 or p_tokens > 50 then
    raise exception 'candidate_list_search_arguments' using errcode = '22023';
  end if;
  for k in 1..p_tokens loop
    if p_phone then
      v_parts := v_parts || format(
        '(%1$s like ($13::text[])[%2$s] or (($14::text[])[%2$s] is not null and %3$s like ($14::text[])[%2$s]))',
        v_hay, k, v_ph);
    else
      v_parts := v_parts || format('(%1$s like ($13::text[])[%2$s])', v_hay, k);
    end if;
  end loop;
  if p_phone then
    return format('(($15::text is not null and %1$s like $15::text) or (%2$s))', v_ph, array_to_string(v_parts, ' and '));
  end if;
  return '(' || array_to_string(v_parts, ' and ') || ')';
end;
$$;

-- The filter predicate over the facts (`f`, with candidates `c` and the live mapping `m`) or the cube
-- (`x`, with `m`). p_skip names the filters a count leaves out: role, job, job_state, status,
-- recommendation, resume, intake, arriving, assessed, review, search. The owner scope is never
-- skipped. A filter that is not set folds away when the statement is planned with its values.
--
-- ONE MORE FILTER (the rubric metrics being added to the legacy list): a new key in the API's query
-- object, an out parameter of candidate_list_params, and one block here (facts only: the cube has no
-- rubric dimension, so the facets treat it like a search, see candidate_list_facets).
create or replace function screening_v2.candidate_list_where_sql(p_src text, p_skip text[], p_tokens integer, p_phone boolean)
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
  if a is null or p_tokens is null or p_tokens < 0 or p_tokens > 50 or (a = 'x' and p_tokens > 0) then
    raise exception 'candidate_list_where_arguments' using errcode = '22023';
  end if;
  v := v || format('($1::uuid is null or %s.owner_id = $1::uuid)', a);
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
  if a = 'f' and p_tokens > 0 and not ('search' = any(s)) then
    v := v || screening_v2.candidate_list_search_sql(p_tokens, coalesce(p_phone, false));
  end if;
  return array_to_string(v, ' and ');
end;
$$;

-- The list's order (orderCandidates): no sort puts arriving shells after the named rows unless the
-- view asks for them (arrivals_in_place); a sort puts a row with nothing to sort by last in either
-- direction; ties keep the legacy list's order, created_at DESC then id ASC. p_reverse is the same
-- order backwards (a page before an anchor).
create or replace function screening_v2.candidate_list_order_sql(p_order text, p_reverse boolean)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v text;
begin
  v := case p_order || case when p_reverse then ':rev' else '' end
    when 'default' then 'f.in_flight_shell, f.created_at desc, f.candidate_id'
    when 'default:rev' then 'f.in_flight_shell desc, f.created_at, f.candidate_id desc'
    when 'arrivals_in_place' then 'f.created_at desc, f.candidate_id'
    when 'arrivals_in_place:rev' then 'f.created_at, f.candidate_id desc'
    when 'score_desc' then 'f.latest_score desc nulls last, f.created_at desc, f.candidate_id'
    when 'score_desc:rev' then 'f.latest_score nulls first, f.created_at, f.candidate_id desc'
    when 'score_asc' then 'f.latest_score nulls last, f.created_at desc, f.candidate_id'
    when 'score_asc:rev' then 'f.latest_score desc nulls first, f.created_at, f.candidate_id desc'
    when 'waiting_desc' then 'f.waiting_since nulls last, f.created_at desc, f.candidate_id'
    when 'waiting_desc:rev' then 'f.waiting_since desc nulls first, f.created_at, f.candidate_id desc'
    when 'waiting_asc' then 'f.waiting_since desc nulls last, f.created_at desc, f.candidate_id'
    when 'waiting_asc:rev' then 'f.waiting_since nulls first, f.created_at, f.candidate_id desc'
  end;
  if v is null then
    raise exception 'candidate_list_order' using errcode = '22023';
  end if;
  return v;
end;
$$;

-- Rows strictly AFTER the anchor ($19..$23) in p_order: the keyset continuation and the
-- "next not reviewed" walk.
create or replace function screening_v2.candidate_list_after_sql(p_order text)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_tail constant text :=
    '(f.created_at < $22::timestamptz or (f.created_at = $22::timestamptz and f.candidate_id > $23::uuid))';
begin
  return case p_order
    when 'default' then
      '(f.in_flight_shell > $19::boolean or (f.in_flight_shell = $19::boolean and ' || v_tail || '))'
    when 'arrivals_in_place' then v_tail
    when 'score_desc' then
      '(($20::numeric is not null and (f.latest_score < $20::numeric or f.latest_score is null))'
      || ' or (f.latest_score is not distinct from $20::numeric and ' || v_tail || '))'
    when 'score_asc' then
      '(($20::numeric is not null and (f.latest_score > $20::numeric or f.latest_score is null))'
      || ' or (f.latest_score is not distinct from $20::numeric and ' || v_tail || '))'
    when 'waiting_desc' then
      '(($21::timestamptz is not null and (f.waiting_since > $21::timestamptz or f.waiting_since is null))'
      || ' or (f.waiting_since is not distinct from $21::timestamptz and ' || v_tail || '))'
    when 'waiting_asc' then
      '(($21::timestamptz is not null and (f.waiting_since < $21::timestamptz or f.waiting_since is null))'
      || ' or (f.waiting_since is not distinct from $21::timestamptz and ' || v_tail || '))'
  end;
end;
$$;

-- The FROM of every read: the facts (`f`) with the candidate (`c`) and its live job mapping (`m`: not
-- archived, a known status), or the cube's totals (`x`) with `m`.
create or replace function screening_v2.candidate_list_from_sql(p_src text)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
begin
  return case p_src
    when 'facts' then
      'screening_v2.candidate_list_facts f join screening_v2.candidates c on c.id = f.candidate_id '
      || 'left join screening_v2.ashby_job_mappings m on m.id = f.ashby_job_mapping_id '
      || 'and m.archived_at is null and m.status in (''enabled'', ''paused'', ''drift'')'
    when 'cube' then
      'screening_v2.candidate_list_cube_totals x left join screening_v2.ashby_job_mappings m '
      || 'on m.id = x.ashby_job_mapping_id and m.archived_at is null and m.status in (''enabled'', ''paused'', ''drift'')'
  end;
end;
$$;

-- One list row, the legacy list's fields: personal fields from candidates, the derived ones from the
-- facts (so a row's status agrees with the filters and counts that selected it), the job state from
-- the live mapping. The phone number for admins only ($16), the phone reason for staff only ($2).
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
    || '''reviewed_at'', f.reviewed_at, ''reviewed_by'', f.reviewed_by)'
$$;

-- The statement of one page of rows (candidate_list_page runs exactly this; the scale assertion
-- EXPLAINs exactly this). p_mode: `offset` (from $18), `after` or `before` the anchor ($19..$23). It
-- reads $17 rows (the page plus one, to know whether more follow) and answers the first $25 in the
-- list's order, and whether there were more. The row number counts from the start of the order, so
-- the page's own rows are those numbered past the offset.
create or replace function screening_v2.candidate_list_rows_sql(p_order text, p_tokens integer, p_phone boolean, p_mode text)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
begin
  if p_mode is null or p_mode not in ('offset', 'after', 'before') then
    raise exception 'candidate_list_rows_mode' using errcode = '22023';
  end if;
  return format(
    'select coalesce(jsonb_agg(t.r order by t.ord %1$s) filter (where t.ord - $18::integer <= $25::integer), ''[]''::jsonb), '
    || 'count(*) > $25::integer from (select %2$s as r, row_number() over (order by %3$s) as ord from %4$s '
    || 'where %5$s and ($1::uuid is null or c.owner_id = $1::uuid)%6$s order by %3$s '
    || 'limit $17::integer offset $18::integer) t',
    case when p_mode = 'before' then 'desc' else '' end,
    screening_v2.candidate_list_row_sql(),
    screening_v2.candidate_list_order_sql(p_order, p_mode = 'before'),
    screening_v2.candidate_list_from_sql('facts'),
    screening_v2.candidate_list_where_sql('facts', null, p_tokens, p_phone),
    case p_mode
      when 'after' then ' and ' || screening_v2.candidate_list_after_sql(p_order)
      when 'before' then ' and not ' || screening_v2.candidate_list_after_sql(p_order) || ' and f.candidate_id <> $23::uuid'
      else '' end);
end;
$$;

-- The statement of the list's total: from the cube without a search; over at most $25 matched facts
-- rows with one.
create or replace function screening_v2.candidate_list_total_sql(p_tokens integer, p_phone boolean)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
begin
  if p_tokens = 0 then
    return 'select coalesce(sum(x.n), 0) from ' || screening_v2.candidate_list_from_sql('cube') || ' where '
      || screening_v2.candidate_list_where_sql('cube', null, 0, false);
  end if;
  return 'select count(*) from (select 1 from ' || screening_v2.candidate_list_from_sql('facts') || ' where '
    || screening_v2.candidate_list_where_sql('facts', null, p_tokens, p_phone)
    || ' and ($1::uuid is null or c.owner_id = $1::uuid) limit $25::integer) s';
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- The reads (service_role)
-- ═══════════════════════════════════════════════════════════════════════

-- One page of list rows. p_offset at or past 2,000 answers no rows and `capped` (design 3m: no OFFSET
-- above 2,000; keyset continues). p_after / p_before: the rows after / before that candidate's place
-- (its keys read from the facts even when it no longer matches the filters); `anchor_missing` when it
-- is not a candidate this caller can see. `has_more`: another page follows (after, or offset) or
-- precedes (before). The total is counted from the cube without a search, and over at most 50,001
-- matched rows with one (`total_capped`).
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
  a record;
  v_tokens integer;
  v_anchor uuid := coalesce(p_after, p_before);
  v_rows jsonb := '[]'::jsonb;
  v_more boolean := false;
  v_total bigint;
  v_total_capped boolean := false;
  v_capped boolean := false;
  v_missing boolean := false;
begin
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'candidate_list_limit' using errcode = '22023';
  end if;
  if p_offset is null or p_offset < 0 or p_offset > 100000000 then
    raise exception 'candidate_list_offset' using errcode = '22023';
  end if;
  if (p_after is not null and p_before is not null) or (v_anchor is not null and p_offset <> 0) then
    raise exception 'candidate_list_anchor' using errcode = '22023';
  end if;
  select * into p from screening_v2.candidate_list_params(p_query);
  -- No anchor yet: every key null (the statement below binds them either way).
  select null::boolean as in_flight_shell, null::numeric as latest_score, null::timestamptz as waiting_since,
         null::timestamptz as created_at, null::uuid as candidate_id
    into a;
  v_tokens := cardinality(p.patterns);

  execute screening_v2.candidate_list_total_sql(v_tokens, p.with_phone)
    into v_total
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
          null::timestamptz, null::uuid, null::uuid, 50001;
  if v_tokens > 0 and v_total > 50000 then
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
    execute screening_v2.candidate_list_rows_sql(p.sort_order, v_tokens, p.with_phone,
        case when p_after is not null then 'after' when p_before is not null then 'before' else 'offset' end)
      into v_rows, v_more
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, p_limit + 1, p_offset, a.in_flight_shell, a.latest_score, a.waiting_since,
            a.created_at, a.candidate_id, null::uuid, p_limit;
  end if;

  return jsonb_build_object(
    'rows', v_rows,
    'has_more', coalesce(v_more, false),
    'total', v_total,
    'total_capped', v_total_capped,
    'capped', v_capped,
    'anchor_missing', v_missing,
    'facts_as_of', now(),
    'pending_refresh', screening_v2.candidate_list_dirty_count(p.owner_id));
end;
$$;

-- Every count the Candidates page shows, by its own rules (CandidatesPage.tsx):
--   total, status, recommendation, resume_review, intake_type, assessed_total, assessed: over the
--     SCOPE only (owner, role, job, job state): the Filters panel and the pipeline bar count the loaded
--     set, not the current filter (the page says so under the bar);
--   job_state: over owner, role and job (every job state);
--   review: over the scope and every other filter and the search (not the review choice itself);
--   visible, arriving (count and oldest created_at): over everything (the rows the table shows);
--   phone_progress_unknown: a row in the scope whose dial count is unknown and whose stored status is
--     not settled (anyPhoneProgressUnknown); phone_searchable: with_phone and a row in the scope with a
--     number.
-- No search: one statement over the cube, plus two facts reads (oldest arrival, unknown phone). With a
-- search the review counts, visible and arriving are counted over the matched facts rows, at most
-- 50,001 (`search_capped`: then they are counts over the first 50,000 matched rows).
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
  v_tokens integer;
  v_cube constant text := screening_v2.candidate_list_from_sql('cube');
  v_from constant text := screening_v2.candidate_list_from_sql('facts');
  v_panel constant text[] := array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review'];
  v_scope jsonb;
  v_jobs jsonb;
  v_review jsonb;
  v_flags jsonb;
  v_capped boolean := false;
begin
  select * into p from screening_v2.candidate_list_params(p_query);
  v_tokens := cardinality(p.patterns);

  execute format(
    'with s as (select x.*, (case when $2::boolean then x.status_key else x.status_key_viewer end) as k from %1$s where %2$s) '
    || 'select jsonb_build_object('
    || '''total'', (select coalesce(sum(n), 0) from s), '
    || '''assessed_total'', (select coalesce(sum(n), 0) from s where latest_recommendation is not null), '
    || '''assessed'', (select coalesce(sum(n), 0) from s where assessed), '
    || '''status'', (select coalesce(jsonb_object_agg(k, n), ''{}''::jsonb) from (select k, sum(n) as n from s group by k) t), '
    || '''recommendation'', (select coalesce(jsonb_object_agg(latest_recommendation, n), ''{}''::jsonb) from '
    || '(select latest_recommendation, sum(n) as n from s where latest_recommendation is not null group by 1) t), '
    || '''resume_review'', (select coalesce(jsonb_object_agg(resume_review, n), ''{}''::jsonb) from '
    || '(select resume_review, sum(n) as n from s where resume_review is not null group by 1) t), '
    || '''intake_type'', (select coalesce(jsonb_object_agg(intake_type, n), ''{}''::jsonb) from '
    || '(select intake_type, sum(n) as n from s where intake_type is not null group by 1) t))',
    v_cube, screening_v2.candidate_list_where_sql('cube', v_panel, 0, false))
    into v_scope
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;

  execute format(
    'select jsonb_build_object(''all'', coalesce(sum(x.n), 0), '
    || '''active'', coalesce(sum(x.n) filter (where m.status = ''enabled''), 0), '
    || '''paused'', coalesce(sum(x.n) filter (where m.status = ''paused''), 0)) from %1$s where %2$s',
    v_cube, screening_v2.candidate_list_where_sql('cube', v_panel || array['job_state'], 0, false))
    into v_jobs
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;

  if v_tokens = 0 then
    execute format(
      'select jsonb_build_object(''all'', coalesce(sum(x.n), 0), '
      || '''not_reviewed'', coalesce(sum(x.n) filter (where x.review_state = ''not_reviewed''), 0), '
      || '''reviewed'', coalesce(sum(x.n) filter (where x.review_state = ''reviewed''), 0), '
      || '''visible'', coalesce(sum(x.n) filter (where $12::text is null or x.review_state = $12::text), 0), '
      || '''arriving'', coalesce(sum(x.n) filter (where x.in_flight_shell and ($12::text is null or x.review_state = $12::text)), 0), '
      || '''matched'', 0) from %1$s where %2$s',
      v_cube, screening_v2.candidate_list_where_sql('cube', array['review'], 0, false))
      into v_review
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;
  else
    execute format(
      'with s as (select f.review_state, f.in_flight_shell from %1$s where %2$s limit $25::integer) '
      || 'select jsonb_build_object(''all'', count(*), '
      || '''not_reviewed'', count(*) filter (where review_state = ''not_reviewed''), '
      || '''reviewed'', count(*) filter (where review_state = ''reviewed''), '
      || '''visible'', count(*) filter (where $12::text is null or review_state = $12::text), '
      || '''arriving'', count(*) filter (where in_flight_shell and ($12::text is null or review_state = $12::text)), '
      || '''matched'', count(*)) from s',
      v_from,
      screening_v2.candidate_list_where_sql('facts', array['review'], v_tokens, p.with_phone)
        || ' and ($1::uuid is null or c.owner_id = $1::uuid)')
      into v_review
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
            null::timestamptz, null::uuid, null::uuid, 50001;
    v_capped := (v_review->>'matched')::bigint > 50000;
  end if;

  -- The oldest arrival among the visible rows, and the two facts-only flags of the scope.
  execute format(
    'select jsonb_build_object('
    || '''oldest_arrival'', (select min(f.created_at) from %1$s where %2$s and f.in_flight_shell), '
    || '''phone_progress_unknown'', exists (select 1 from %1$s where %3$s and f.dial_count is null '
    || 'and coalesce(nullif(btrim(f.status), ''''), ''new'') not in (''screened'', ''advanced'', ''rejected'', ''consent_declined'')), '
    || '''phone_searchable'', $16::boolean and exists (select 1 from %1$s where %3$s and c.phone_e164 is not null and c.phone_e164 <> ''''))',
    v_from,
    screening_v2.candidate_list_where_sql('facts', null, v_tokens, p.with_phone) || ' and ($1::uuid is null or c.owner_id = $1::uuid)',
    screening_v2.candidate_list_where_sql('facts', v_panel, 0, false) || ' and ($1::uuid is null or c.owner_id = $1::uuid)')
    into v_flags
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;

  return v_scope || jsonb_build_object(
    'job_state', v_jobs,
    'review', jsonb_build_object('all', v_review->'all', 'not_reviewed', v_review->'not_reviewed', 'reviewed', v_review->'reviewed'),
    'visible', v_review->'visible',
    'arriving', jsonb_build_object('count', v_review->'arriving', 'oldest_created_at', v_flags->'oldest_arrival'),
    'phone_progress_unknown', v_flags->'phone_progress_unknown',
    'phone_searchable', v_flags->'phone_searchable',
    'search_capped', v_capped,
    'facts_as_of', now(),
    'pending_refresh', screening_v2.candidate_list_dirty_count(p.owner_id));
end;
$$;

-- "Next not reviewed" over the list as it is now (review-queue.ts nextNotReviewed / othersNotReviewed):
-- the first not_reviewed row after p_current's place in the list's order that the filters and the
-- search let through, wrapping once to the start; never p_current. p_current's place is read from its
-- facts row even when it no longer matches the filters (it was just marked); a current this caller
-- cannot see, or that has no facts row, starts the walk at the top. A candidate with nothing to review
-- (review_state null) is never a target and never counted. `others_not_reviewed` is exact (with a
-- search, over at most 50,000 matched rows: `search_capped`).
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
  a record;
  v_tokens integer;
  v_where text;
  v_review text;
  v_next uuid;
  v_count bigint := 0;
  v_capped boolean := false;
  v_current_open boolean := false;
  v_from constant text := screening_v2.candidate_list_from_sql('facts');
begin
  if p_current is null then
    raise exception 'candidate_list_current' using errcode = '22023';
  end if;
  select * into p from screening_v2.candidate_list_params(p_query);
  -- The list filtered to Reviewed holds nobody to walk to.
  if p.review = 'reviewed' then
    return jsonb_build_object('next_id', null, 'others_not_reviewed', 0, 'search_capped', false,
      'facts_as_of', now(), 'pending_refresh', screening_v2.candidate_list_dirty_count(p.owner_id));
  end if;
  v_review := 'not_reviewed';
  v_tokens := cardinality(p.patterns);
  v_where := screening_v2.candidate_list_where_sql('facts', null, v_tokens, p.with_phone)
    || ' and ($1::uuid is null or c.owner_id = $1::uuid) and f.candidate_id <> $24::uuid';

  select f.in_flight_shell, f.latest_score, f.waiting_since, f.created_at, f.candidate_id into a
    from screening_v2.candidate_list_facts f
    join screening_v2.candidates c on c.id = f.candidate_id
   where f.candidate_id = p_current
     and (p.owner_id is null or (f.owner_id = p.owner_id and c.owner_id = p.owner_id));

  if found then
    execute format('select f.candidate_id from %1$s where %2$s and %3$s order by %4$s limit 1',
      v_from, v_where, screening_v2.candidate_list_after_sql(p.sort_order),
      screening_v2.candidate_list_order_sql(p.sort_order, false))
      into v_next
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, a.in_flight_shell, a.latest_score, a.waiting_since,
            a.created_at, a.candidate_id, p_current;
  end if;
  if v_next is null then
    execute format('select f.candidate_id from %1$s where %2$s order by %3$s limit 1',
      v_from, v_where, screening_v2.candidate_list_order_sql(p.sort_order, false))
      into v_next
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
            null::timestamptz, null::uuid, p_current;
  end if;

  if v_next is not null then
    if v_tokens = 0 then
      -- The cube counts every not-reviewed row; the current one is taken off if it is among them.
      execute screening_v2.candidate_list_total_sql(0, false)
        into v_count
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;
      execute format('select exists (select 1 from %1$s where %2$s and f.candidate_id = $24::uuid)',
        v_from,
        screening_v2.candidate_list_where_sql('facts', null, 0, false) || ' and ($1::uuid is null or c.owner_id = $1::uuid)')
        into v_current_open
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
              p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
              null::timestamptz, null::uuid, p_current;
      if v_current_open then
        v_count := v_count - 1;
      end if;
    else
      execute 'select count(*) from (select 1 from ' || v_from || ' where ' || v_where || ' limit $25::integer) s'
        into v_count
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
              p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
              null::timestamptz, null::uuid, p_current, 50001;
      if v_count > 50000 then
        v_count := 50000;
        v_capped := true;
      end if;
    end if;
  end if;

  return jsonb_build_object(
    'next_id', v_next,
    'others_not_reviewed', v_count,
    'search_capped', v_capped,
    'facts_as_of', now(),
    'pending_refresh', screening_v2.candidate_list_dirty_count(p.owner_id));
end;
$$;

-- The booking panel's type-ahead: candidates whose folded name or email holds every token (never the
-- phone), newest first (the legacy list's order), at most p_limit. Read from candidates (so a
-- candidate whose facts row is still being built is found); the status key comes from its facts row
-- when it has one.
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
  if cardinality(p.patterns) = 0 then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  execute format(
    'select coalesce(jsonb_agg(t.r order by t.ord), ''[]''::jsonb) from ('
    || 'select jsonb_build_object(''id'', c.id, ''name'', c.name, ''role_id'', c.role_id, ''status_key'', '
    || '(case when $2::boolean then f.status_key else f.status_key_viewer end)) as r, '
    || 'row_number() over (order by c.created_at desc, c.id) as ord '
    || 'from screening_v2.candidates c left join screening_v2.candidate_list_facts f on f.candidate_id = c.id '
    || 'where ($1::uuid is null or c.owner_id = $1::uuid) and %1$s '
    || 'order by c.created_at desc, c.id limit $17::integer) t',
    screening_v2.candidate_list_search_sql(cardinality(p.patterns), false))
    into v_rows
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, p_limit;
  return jsonb_build_object('candidates', v_rows);
end;
$$;

-- The Dashboard in one answer (design 3f), scoped like the list: total, counts by status key,
-- arriving shells, the recommendation distribution, the assessed count and score sum of the
-- candidates without a decision block (their latest score and recommendation are suppressed in the
-- facts already; /candidates/summary's rule), and the five newest rows (the legacy list's order).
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
  v_from constant text := screening_v2.candidate_list_from_sql('facts');
  v_row constant text := screening_v2.candidate_list_row_sql();
  v_scope_only constant text[] :=
    array['role', 'job', 'job_state', 'status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'search'];
begin
  select * into p from screening_v2.candidate_list_params(p_query);
  execute format(
    'with s as (select x.*, (case when $2::boolean then x.status_key else x.status_key_viewer end) as k from '
    || '%2$s where %1$s) '
    || 'select jsonb_build_object('
    || '''total'', (select coalesce(sum(n), 0) from s), '
    || '''arriving'', (select coalesce(sum(n), 0) from s where in_flight_shell), '
    || '''status'', (select coalesce(jsonb_object_agg(k, n), ''{}''::jsonb) from (select k, sum(n) as n from s group by k) t), '
    || '''recommendation_distribution'', jsonb_build_object('
    || '''advance'', (select coalesce(sum(n), 0) from s where not decision_blocked and latest_recommendation = ''advance''), '
    || '''hold'', (select coalesce(sum(n), 0) from s where not decision_blocked and latest_recommendation = ''hold''), '
    || '''reject'', (select coalesce(sum(n), 0) from s where not decision_blocked and latest_recommendation = ''reject'')), '
    || '''assessed_count'', (select coalesce(sum(n), 0) from s where not decision_blocked and assessed), '
    || '''score_sum'', (select coalesce(sum(score_sum), 0) from s where not decision_blocked and assessed))',
    screening_v2.candidate_list_where_sql('cube', v_scope_only, 0, false), screening_v2.candidate_list_from_sql('cube'))
    into v_counts
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;

  execute format(
    'select coalesce(jsonb_agg(t.r order by t.ord), ''[]''::jsonb) from (select %1$s as r, '
    || 'row_number() over (order by f.created_at desc, f.candidate_id) as ord from %2$s '
    || 'where %3$s and ($1::uuid is null or c.owner_id = $1::uuid) order by f.created_at desc, f.candidate_id limit 5) t',
    v_row, v_from, screening_v2.candidate_list_where_sql('facts', v_scope_only, 0, false))
    into v_recent
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;

  return v_counts || jsonb_build_object(
    'recent', v_recent,
    'facts_as_of', now(),
    'pending_refresh', screening_v2.candidate_list_dirty_count(p.owner_id));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- Grants
-- ═══════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.candidate_list_codes(jsonb, integer) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_flag(jsonb) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_uuid(jsonb) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_like_escape(text) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_params(jsonb) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_search_sql(integer, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_where_sql(text, text[], integer, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_order_sql(text, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_after_sql(text) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_from_sql(text) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_row_sql() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_rows_sql(text, integer, boolean, text) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_total_sql(integer, boolean) from public, anon, authenticated, service_role;

revoke all on function screening_v2.candidate_list_page(jsonb, integer, integer, uuid, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_facets(jsonb) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_review_next(jsonb, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_pick(jsonb, integer) from public, anon, authenticated;
revoke all on function screening_v2.candidate_dashboard_summary(jsonb) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_page(jsonb, integer, integer, uuid, uuid) to service_role;
grant execute on function screening_v2.candidate_list_facets(jsonb) to service_role;
grant execute on function screening_v2.candidate_list_review_next(jsonb, uuid) to service_role;
grant execute on function screening_v2.candidate_list_pick(jsonb, integer) to service_role;
grant execute on function screening_v2.candidate_dashboard_summary(jsonb) to service_role;

notify pgrst, 'reload schema';
