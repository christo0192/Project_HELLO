-- 0191 (M045 S10, dark): the server-side reads of the Candidates list. Read only by the API routes
-- /api/candidates/page, /facets, /review-next, /pick and GET /api/dashboard/summary, and only while
-- CANDIDATE_LIST_MODE=server and the read model is ready. With the switch at its default nothing calls
-- them; the index builds and the search table below are the only things that happen at apply time.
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
-- runs these functions over the made-up fixture for every filter value, search, sort, page size and
-- role, and compares them with the web's functions over the legacy list's answer.
--
-- WHAT.
--   §1 Sort indexes on candidate_list_facts (0188), so every order of the list, for staff and for an
--      interviewer (owner first), is read in index order and stops at the page: no request sorts the
--      whole scope. And one partial index for the "phone progress unknown" notice.
--   §2 candidate_list_search: per candidate, the folded name-and-email text and the phone digits, kept
--      by a trigger on candidates (insert, and a change of name, email or phone), with trigram indexes.
--      The values are EXACTLY 0189's index expressions, computed once on write instead of once per row
--      read: 0189's fold_search_text carries a SET clause, so it cannot be inlined and costs a settings
--      save and restore per row, which made a short or very common search term read every candidate at
--      that price. It is derived data with the same life as the row (deleted with the candidate,
--      rewritten when the name, email or number is changed or erased), readable by no API role: only the
--      functions below read it. 0189's two expression indexes are left as they are (unused by these reads).
--   §4 The reads (below), then §5 LAST, the shared tables: the search trigger and its backfill, and one
--      index for an interviewer's notifications (design 3g), the intents of their candidates newest first.
--   The reads:
--   candidate_list_page(query, limit, offset, after, before): one page of list rows (the legacy row
--     fields; personal fields from candidates, the derived ones from the facts, the job state from the
--     live mapping), the total, and pending_refresh. The page's candidate ids are found first, from the
--     narrow facts keys in index order (at most limit + 1 + offset <= 2,011 keys), and only those rows
--     are joined to candidates. No OFFSET at or past row 2,000 (design 3m): `capped`; `after` / `before`
--     (a candidate id) continue by keyset from that row's sort keys.
--   candidate_list_facets(query): every count the page shows. Scope and job-state counts come from the
--     cube; the Review counts, the visible total and the arrivals do too without a search, and with one
--     they come from ONE pass over the matched rows (at most 50,001: `search_capped`).
--   candidate_list_review_next(query, current): the next candidate after `current` in the list's order
--     whose review state is not_reviewed and whose latest screening holds no review mark right now
--     (the facts lag a mark written a moment ago), wrapping once, never `current`, and how many others.
--   candidate_list_pick(query, limit): id, name, role and status key for the booking panel's type-ahead.
--   candidate_dashboard_summary(query): the Dashboard's numbers and its five newest rows.
--   candidate_list_readiness(version): whether the read model can answer (the API's readiness guard).
--
-- PRIVACY, IN SQL. The query object is built by the API from the authenticated principal, never from
-- the request: `owner_id` (interviewers: every read is scoped to their own candidates, on the facts
-- copy for the indexes AND on candidates.owner_id, the authoritative column; the counts take off a
-- candidate whose owner changed and whose facts are not refreshed yet, so they agree with the rows),
-- `staff` (interviewer or admin: the phone reason and the staff status key; a viewer gets
-- status_key_viewer and never the reason) and `with_phone` (admin only: the phone number, and phone
-- digit search; for anyone else a search can never test whether a number belongs to a candidate).
--
-- SAFETY OF THE SQL. Every value is a bound parameter ($1 .. $25, listed below). The statement text is
-- assembled only from constant fragments chosen by a closed set of names (the order, which filters a
-- count skips) and by the NUMBER of search terms; no request text ever reaches it. Search terms arrive
-- split on whitespace and are folded HERE with fold_search_text (the same fold as the stored text) and
-- escaped for LIKE before they are bound. Each statement is planned with its parameter values
-- (EXECUTE ... USING), so a filter that is not set folds away.
--
-- ACCESS. SECURITY DEFINER, STABLE (read-only: Postgres refuses any write inside them), fixed
-- search_path and timezone UTC (timestamps answer as on PostgREST); the reads are executable by
-- service_role only, the helpers by nobody but their owner; candidate_list_search has RLS on and no
-- grant at all. Additive: new indexes, one table, one trigger, new functions. Rollback:
-- CANDIDATE_LIST_MODE=legacy (nothing calls them); the trigger only keeps the search table current.
--
-- LOCKS. The facts indexes take a SHARE lock on candidate_list_facts while they build (the refresher
-- waits; nothing user-facing writes it). candidates and notification_intents are each locked once, by
-- one statement with NOWAIT retried for about 3 s (0188's pattern), for the search trigger, its
-- backfill and the intents index; a busy table fails the migration with candidate_list_lock_busy and
-- it is simply re-run.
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
-- §1 Sort indexes on the facts (every one ends in candidate_id ASC, the legacy tie-break)
-- ═══════════════════════════════════════════════════════════════════════
-- Staff orders not served by 0188's indexes (0188's score index lacks created_at, so a run of equal
-- scores, the unscored above all, would be sorted whole).
create index if not exists idx_candidate_list_facts_score_desc_created
  on screening_v2.candidate_list_facts (latest_score desc nulls last, created_at desc, candidate_id);
create index if not exists idx_candidate_list_facts_score_asc_created
  on screening_v2.candidate_list_facts (latest_score asc nulls last, created_at desc, candidate_id);
create index if not exists idx_candidate_list_facts_waiting_asc_created
  on screening_v2.candidate_list_facts (waiting_since asc nulls last, created_at desc, candidate_id);
create index if not exists idx_candidate_list_facts_waiting_desc_created
  on screening_v2.candidate_list_facts (waiting_since desc nulls last, created_at desc, candidate_id);
-- An interviewer's orders, owner first (0188's (owner_id, created_at desc, candidate_id) serves the
-- arrivals-in-place order).
create index if not exists idx_candidate_list_facts_owner_default
  on screening_v2.candidate_list_facts (owner_id, in_flight_shell, created_at desc, candidate_id);
create index if not exists idx_candidate_list_facts_owner_score_desc
  on screening_v2.candidate_list_facts (owner_id, latest_score desc nulls last, created_at desc, candidate_id);
create index if not exists idx_candidate_list_facts_owner_score_asc
  on screening_v2.candidate_list_facts (owner_id, latest_score asc nulls last, created_at desc, candidate_id);
create index if not exists idx_candidate_list_facts_owner_waiting_asc
  on screening_v2.candidate_list_facts (owner_id, waiting_since asc nulls last, created_at desc, candidate_id);
create index if not exists idx_candidate_list_facts_owner_waiting_desc
  on screening_v2.candidate_list_facts (owner_id, waiting_since desc nulls last, created_at desc, candidate_id);
-- The few rows whose phone progress is unknown (the page's notice).
create index if not exists idx_candidate_list_facts_dial_unknown
  on screening_v2.candidate_list_facts (owner_id) where dial_count is null;

-- ═══════════════════════════════════════════════════════════════════════
-- §2 candidate_list_search (its trigger and backfill are in §5, with the shared-table lock)
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.candidate_list_search (
  candidate_id uuid primary key references screening_v2.candidates(id) on delete cascade,
  -- screening_v2.fold_search_text(coalesce(name, '') || E'\n' || coalesce(email, '')), as 0189 indexes it
  search_text  text not null,
  -- regexp_replace(coalesce(phone_e164, ''), '\D', '', 'g'), as 0189 indexes it
  phone_digits text not null
);
alter table screening_v2.candidate_list_search enable row level security;
revoke all on screening_v2.candidate_list_search from public, anon, authenticated, service_role;
comment on table screening_v2.candidate_list_search is
  'M045 S10: the folded name-and-email text and phone digits of each candidate, exactly 0189''s index '
  'expressions, kept by trg_candidate_list_search on candidates; read only by the 0191 list functions.';

do $do$
declare
  v_trgm_schema text;
begin
  select n.nspname into v_trgm_schema
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_trgm';
  execute format('create index if not exists idx_candidate_list_search_text_trgm on screening_v2.candidate_list_search '
                 'using gin (search_text %I.gin_trgm_ops)', v_trgm_schema);
  execute format('create index if not exists idx_candidate_list_search_phone_trgm on screening_v2.candidate_list_search '
                 'using gin (phone_digits %I.gin_trgm_ops)', v_trgm_schema);
end;
$do$;

create or replace function screening_v2.candidate_list_search_sync()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  -- No exception block: the same fold runs in 0189's index on candidates for the same write, so a
  -- failure here is a failure the write already has.
  insert into screening_v2.candidate_list_search (candidate_id, search_text, phone_digits)
  values (new.id,
          screening_v2.fold_search_text(coalesce(new.name, '') || E'\n' || coalesce(new.email, '')),
          regexp_replace(coalesce(new.phone_e164, ''), '\D', '', 'g'))
  on conflict (candidate_id) do update
     set search_text = excluded.search_text, phone_digits = excluded.phone_digits;
  return null;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §4 Helpers (owner only)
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
-- Search terms (`terms`) arrive split on whitespace and are NOT folded by the API: each is folded here
-- with fold_search_text, the fold of the stored text, so a term and the text it is matched against are
-- folded alike (a Devanagari vowel sign is kept on both sides). A folded term longer than 200
-- characters, or a phone pattern that is not 4 to 64 digits, is refused (22023, the API's 400).
-- A job the page would not offer (archived, an unknown status, or, for an interviewer, a job they do
-- not own) filters nothing, as on the page, which drops such a job.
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
  v_terms jsonb;
  v_phones jsonb;
  v_n integer;
  v_job uuid;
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
  v_job := screening_v2.candidate_list_uuid(p_query->'job_id');
  job_id := (select mm.id from screening_v2.ashby_job_mappings mm
              where mm.id = v_job and mm.archived_at is null and mm.status in ('enabled', 'paused', 'drift')
                and (candidate_list_params.owner_id is null or mm.owner_id = candidate_list_params.owner_id));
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

  v_terms := coalesce(p_query->'terms', '[]'::jsonb);
  v_phones := coalesce(p_query->'phone_terms', '[]'::jsonb);
  if jsonb_typeof(v_terms) <> 'array' or jsonb_typeof(v_phones) <> 'array' then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  v_n := jsonb_array_length(v_terms);
  if v_n > 50 or jsonb_array_length(v_phones) <> v_n
     or exists (select 1 from jsonb_array_elements(v_terms) e(x)
                 where jsonb_typeof(e.x) <> 'string' or length(e.x #>> '{}') not between 1 and 200)
     or exists (select 1 from jsonb_array_elements(v_phones) e(x)
                 where jsonb_typeof(e.x) <> 'null'
                   and (jsonb_typeof(e.x) <> 'string' or (e.x #>> '{}') !~ '^[0-9]{4,64}$')) then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
  patterns := coalesce((
    select array_agg('%' || screening_v2.candidate_list_like_escape(screening_v2.fold_search_text(e.x)) || '%' order by e.i)
      from jsonb_array_elements_text(v_terms) with ordinality e(x, i)), array[]::text[]);
  if exists (select 1 from unnest(patterns) t(x) where length(t.x) > 404) then
    raise exception 'candidate_list_query' using errcode = '22023';
  end if;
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

-- The search predicate for p_terms terms over the stored text `s`: every term in the folded name and
-- email (one text, a newline between, so no term spans the two), or, with p_phone, its digits in the
-- phone digits; or the whole query's digits in the phone digits.
create or replace function screening_v2.candidate_list_search_sql(p_terms integer, p_phone boolean)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_parts text[] := array[]::text[];
  k integer;
begin
  if p_terms is null or p_terms < 1 or p_terms > 50 then
    raise exception 'candidate_list_search_arguments' using errcode = '22023';
  end if;
  for k in 1..p_terms loop
    if p_phone then
      v_parts := v_parts || format(
        '(s.search_text like ($13::text[])[%1$s] or (($14::text[])[%1$s] is not null and s.phone_digits like ($14::text[])[%1$s]))', k);
    else
      v_parts := v_parts || format('(s.search_text like ($13::text[])[%s])', k);
    end if;
  end loop;
  if p_phone then
    return format('(($15::text is not null and s.phone_digits like $15::text) or (%s))', array_to_string(v_parts, ' and '));
  end if;
  return '(' || array_to_string(v_parts, ' and ') || ')';
end;
$$;

-- The candidates an interviewer ($1) has just lost: their facts still name $1 as the owner, the
-- candidate row no longer does, and they hold a dirty mark (an owner change marks them; the refresher
-- will rewrite their facts). Driven by the dirty marks, one key lookup of each table per mark (scalar
-- subqueries, never a join that would read every candidate of the owner), so it reads nothing in the
-- steady state. The rows leave them out and the cube's counts take them off, so the two agree.
create or replace function screening_v2.candidate_list_moved_sql()
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select 'select distinct dm.candidate_id from screening_v2.candidate_list_dirty dm '
    || 'where $1::uuid is not null '
    || 'and (select mf.owner_id from screening_v2.candidate_list_facts mf where mf.candidate_id = dm.candidate_id) = $1::uuid '
    || 'and (select cm.owner_id from screening_v2.candidates cm where cm.id = dm.candidate_id) is distinct from $1::uuid'
$$;

-- The filter predicate over the facts (`f`, with the stored search text `s` when searching and the
-- live mapping `m`) or the cube (`x`, with `m`). p_skip names the filters a count leaves out: role,
-- job, job_state, status, recommendation, resume, intake, arriving, assessed, review, search. The owner
-- scope is never skipped; over the facts it is the facts copy (for the indexes) less the candidates the
-- owner has just lost (candidate_list_moved_sql); the rows a page returns are checked once more on the
-- live candidates row. A filter that is not set folds away when the statement is planned.
--
-- ONE MORE FILTER (the rubric metrics of the legacy list, not built here): a key in the API's query
-- object, an out parameter of candidate_list_params, and one block here (facts only: the cube has no
-- rubric dimension, so the counts would take the matched-rows pass a search takes).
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
    -- Not one that left the owner and whose facts are not refreshed yet: the same set the cube's counts
    -- take off (candidate_list_moved_sql), read once per statement from the dirty marks, so a page stays
    -- an index-order read that stops at the page (a per-row probe of candidates would not).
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
  if a = 'f' and p_terms > 0 and not ('search' = any(s)) then
    v := v || screening_v2.candidate_list_search_sql(p_terms, coalesce(p_phone, false));
  end if;
  return array_to_string(v, ' and ');
end;
$$;

-- The list's order (orderCandidates): no sort puts arriving shells after the named rows unless the
-- view asks for them (arrivals_in_place); a sort puts a row with nothing to sort by last in either
-- direction; ties keep the legacy list's order, created_at DESC then id ASC. p_reverse is the same
-- order backwards (a page before an anchor). Every order has an index (§1, 0188), owner first too.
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

-- The FROM of every read. `facts`: the facts (`f`), the stored search text (`s`) when p_search, and
-- the live job mapping (`m`: not archived, a known status). `cube`: the cube's totals (`x`), less, for
-- an interviewer ($1), the facts rows of candidates that left their ownership and are not refreshed
-- yet (driven by the dirty marks, so it reads nothing in the steady state), with `m`.
create or replace function screening_v2.candidate_list_from_sql(p_src text, p_search boolean default false)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
begin
  return case p_src
    when 'facts' then
      'screening_v2.candidate_list_facts f '
      || case when coalesce(p_search, false) then 'join screening_v2.candidate_list_search s on s.candidate_id = f.candidate_id ' else '' end
      || 'left join screening_v2.ashby_job_mappings m on m.id = f.ashby_job_mapping_id '
      || 'and m.archived_at is null and m.status in (''enabled'', ''paused'', ''drift'')'
    when 'cube' then
      '(select t.owner_id, t.role_id, t.ashby_job_mapping_id, t.status_key, t.status_key_viewer, t.latest_recommendation, '
      || 't.resume_review, t.intake_type, t.review_state, t.assessed, t.in_flight_shell, t.decision_blocked, t.n, t.score_sum '
      || 'from screening_v2.candidate_list_cube_totals t '
      || 'union all '
      || 'select mf.owner_id, mf.role_id, mf.ashby_job_mapping_id, mf.status_key, mf.status_key_viewer, mf.latest_recommendation, '
      || 'mf.resume_review, mf.intake_type, mf.review_state, mf.latest_score is not null, mf.in_flight_shell, mf.decision_blocked, '
      || '-1::bigint, -coalesce(mf.latest_score, 0) '
      || 'from (' || screening_v2.candidate_list_moved_sql() || ') mv '
      || 'cross join lateral (select * from screening_v2.candidate_list_facts f1 where f1.candidate_id = mv.candidate_id) mf) x '
      || 'left join screening_v2.ashby_job_mappings m on m.id = x.ashby_job_mapping_id '
      || 'and m.archived_at is null and m.status in (''enabled'', ''paused'', ''drift'')'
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

-- The statement of one page of rows (candidate_list_page and the Dashboard run exactly this; the
-- scale assertion EXPLAINs exactly this). FIRST the page's candidate ids, from the narrow facts keys
-- in the list's order, LIMIT $17 OFFSET $18 (in index order, so it stops at the page: at most 2,011
-- keys); THEN only those rows are joined to candidates and numbered. p_mode: `offset`, or `after` /
-- `before` the anchor ($19..$23). It answers the first $25 rows, and whether more followed.
create or replace function screening_v2.candidate_list_rows_sql(p_order text, p_terms integer, p_phone boolean, p_mode text)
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
    'select coalesce(jsonb_agg(t.r order by t.ord %1$s) filter (where t.ord <= $25::integer), ''[]''::jsonb), '
    || 'count(*) > $25::integer from (select %2$s as r, row_number() over (order by %3$s) as ord from '
    || '(select f.candidate_id from %4$s where %5$s%6$s order by %3$s limit $17::integer offset $18::integer) k '
    || 'join screening_v2.candidate_list_facts f on f.candidate_id = k.candidate_id '
    -- One key lookup per page row (OFFSET 0 keeps the planner from turning it into a join that reads
    -- every candidate of the owner to check the owner once more).
    || 'cross join lateral (select * from screening_v2.candidates c0 where c0.id = k.candidate_id offset 0) c '
    || 'left join screening_v2.ashby_job_mappings m on m.id = f.ashby_job_mapping_id '
    || 'and m.archived_at is null and m.status in (''enabled'', ''paused'', ''drift'') '
    || 'where ($1::uuid is null or c.owner_id = $1::uuid)) t',
    case when p_mode = 'before' then 'desc' else '' end,
    screening_v2.candidate_list_row_sql(),
    screening_v2.candidate_list_order_sql(p_order, p_mode = 'before'),
    screening_v2.candidate_list_from_sql('facts', p_terms > 0),
    screening_v2.candidate_list_where_sql('facts', null, p_terms, p_phone),
    case p_mode
      when 'after' then ' and ' || screening_v2.candidate_list_after_sql(p_order)
      when 'before' then ' and not ' || screening_v2.candidate_list_after_sql(p_order) || ' and f.candidate_id <> $23::uuid'
      else '' end);
end;
$$;

-- The statement of the list's total: from the cube without a search; over at most $25 matched facts
-- rows with one.
create or replace function screening_v2.candidate_list_total_sql(p_terms integer, p_phone boolean)
returns text
language plpgsql
immutable
set search_path = pg_catalog
as $$
begin
  if p_terms = 0 then
    return 'select coalesce(sum(x.n), 0) from ' || screening_v2.candidate_list_from_sql('cube') || ' where '
      || screening_v2.candidate_list_where_sql('cube', null, 0, false);
  end if;
  return 'select count(*) from (select 1 from ' || screening_v2.candidate_list_from_sql('facts', true) || ' where '
    || screening_v2.candidate_list_where_sql('facts', null, p_terms, p_phone) || ' limit $25::integer) q';
end;
$$;

-- The pending marks of the caller's scope ($1): `pending_refresh`, how many candidates hold a mark
-- (counted up to 1,000, read through the marks' candidate index, never a count over the whole table),
-- and `repair_claimable`, whether a mark a read repair could claim now exists (unclaimed and past its
-- back-off, or under a lease that ran out). A mark the background refresher holds does not make a
-- read repair: it is being refreshed already.
create or replace function screening_v2.candidate_list_pending_sql()
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select 'select jsonb_build_object(''pending_refresh'', (select count(*) from (select d.candidate_id '
    || 'from screening_v2.candidate_list_dirty d where ($1::uuid is null or exists (select 1 from screening_v2.candidates cp '
    || 'where cp.id = d.candidate_id and cp.owner_id = $1::uuid)) group by d.candidate_id limit 1000) pr), '
    || '''repair_claimable'', exists (select 1 from screening_v2.candidate_list_dirty d '
    || 'where ((d.claim_token is null and (d.retry_at is null or d.retry_at <= clock_timestamp())) or d.claimed_until < clock_timestamp()) '
    || 'and ($1::uuid is null or exists (select 1 from screening_v2.candidates cp where cp.id = d.candidate_id and cp.owner_id = $1::uuid))))'
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §4 (cont.) The reads (service_role)
-- ═══════════════════════════════════════════════════════════════════════

-- One page of list rows. p_offset at or past 2,000 answers no rows and `capped` (design 3m: no OFFSET
-- at or above 2,000; keyset continues). p_after / p_before: the rows after / before that candidate's
-- place (its keys read from the facts even when it no longer matches the filters); `anchor_missing`
-- when it is not a candidate this caller can see. `has_more`: another page follows (after, or offset)
-- or precedes (before). The total from the cube without a search, and over at most 50,001 matched rows
-- with one (`total_capped`).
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
  v_terms integer;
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
  select null::boolean as in_flight_shell, null::numeric as latest_score, null::timestamptz as waiting_since,
         null::timestamptz as created_at, null::uuid as candidate_id
    into a;
  v_terms := cardinality(p.patterns);

  execute screening_v2.candidate_list_total_sql(v_terms, p.with_phone)
    into v_total
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
          null::timestamptz, null::uuid, null::uuid, 50001;
  if v_terms > 0 and v_total > 50000 then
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
            a.created_at, a.candidate_id, null::uuid, p_limit;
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
-- Without a search: the cube, plus one facts read (oldest arrival, by index; the unknown-phone notice,
-- by its partial index). With a search: ONE pass over the matched rows (at most 50,001) gives the
-- review counts, visible and the arrivals (`search_capped` past 50,000).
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
  v_terms integer;
  v_cube constant text := screening_v2.candidate_list_from_sql('cube');
  v_from constant text := screening_v2.candidate_list_from_sql('facts');
  v_panel constant text[] := array['status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review'];
  v_scope jsonb;
  v_jobs jsonb;
  v_review jsonb;
  v_flags jsonb;
  v_pending jsonb;
  v_capped boolean := false;
begin
  select * into p from screening_v2.candidate_list_params(p_query);
  v_terms := cardinality(p.patterns);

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
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;

  execute format(
    'select jsonb_build_object(''all'', coalesce(sum(x.n), 0), '
    || '''active'', coalesce(sum(x.n) filter (where m.status = ''enabled''), 0), '
    || '''paused'', coalesce(sum(x.n) filter (where m.status = ''paused''), 0)) from %1$s where %2$s',
    v_cube, screening_v2.candidate_list_where_sql('cube', v_panel || array['job_state'], 0, false))
    into v_jobs
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;

  if v_terms = 0 then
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
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;
  else
    -- ONE pass over the matched rows.
    execute format(
      'with mr as materialized (select f.review_state, f.in_flight_shell, f.created_at from %1$s where %2$s limit $25::integer) '
      || 'select jsonb_build_object(''all'', count(*), '
      || '''not_reviewed'', count(*) filter (where review_state = ''not_reviewed''), '
      || '''reviewed'', count(*) filter (where review_state = ''reviewed''), '
      || '''visible'', count(*) filter (where $12::text is null or review_state = $12::text), '
      || '''arriving'', count(*) filter (where in_flight_shell and ($12::text is null or review_state = $12::text)), '
      || '''oldest_arrival'', min(created_at) filter (where in_flight_shell and ($12::text is null or review_state = $12::text)), '
      || '''matched'', count(*)) from mr',
      screening_v2.candidate_list_from_sql('facts', true),
      screening_v2.candidate_list_where_sql('facts', array['review'], v_terms, p.with_phone))
      into v_review
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
            null::timestamptz, null::uuid, null::uuid, 50001;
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
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;

  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  return v_scope || jsonb_build_object(
    'job_state', v_jobs,
    'review', jsonb_build_object('all', v_review->'all', 'not_reviewed', v_review->'not_reviewed', 'reviewed', v_review->'reviewed'),
    'visible', v_review->'visible',
    'arriving', jsonb_build_object('count', v_review->'arriving', 'oldest_created_at', v_review->'oldest_arrival'),
    'phone_progress_unknown', v_flags->'phone_progress_unknown',
    'phone_searchable', v_flags->'phone_searchable',
    'search_capped', v_capped,
    'facts_as_of', now()) || v_pending;
end;
$$;

-- "Next not reviewed" over the list as it is now (review-queue.ts nextNotReviewed / othersNotReviewed):
-- the first not_reviewed row after p_current's place in the list's order that the filters and the
-- search let through, wrapping once to the start; never p_current. p_current's place is read from its
-- facts row even when it no longer matches the filters (it was just marked); a current this caller
-- cannot see, or that has no facts row, starts the walk at the top. A candidate with nothing to review
-- (review_state null) is never a target and never counted. A candidate whose latest screening holds a
-- review mark NOW is never a target and never counted either, even before its facts are refreshed (the
-- walk checks the live mark of each row it would answer; the count takes off the marked candidates
-- among those holding a dirty mark, so the steady state reads no marks). `others_not_reviewed` is exact
-- (with a search, over at most 50,000 matched rows: `search_capped`). `current_open`: whether p_current
-- is itself one of the list's not-reviewed candidates now (never a sign that a candidate the caller
-- cannot see exists).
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
  v_terms integer;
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
  execute screening_v2.candidate_list_pending_sql() into v_pending using p.owner_id;
  -- The list filtered to Reviewed holds nobody to walk to.
  if p.review = 'reviewed' then
    return jsonb_build_object('next_id', null, 'others_not_reviewed', 0, 'current_open', false, 'search_capped', false,
      'facts_as_of', now()) || v_pending;
  end if;
  v_terms := cardinality(p.patterns);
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
            a.created_at, a.candidate_id, p_current;
  end if;
  if v_next is null then
    execute format('select f.candidate_id from %1$s where %2$s order by %3$s limit 1',
      screening_v2.candidate_list_from_sql('facts', v_terms > 0), v_where, screening_v2.candidate_list_order_sql(p.sort_order, false))
      into v_next
      using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
            p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
            p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
            null::timestamptz, null::uuid, p_current;
  end if;

  if v_next is not null then
    if v_terms = 0 then
      -- The cube counts every not-reviewed row; then take off the current one if it is among them and
      -- the ones whose mark is newer than their facts (only candidates holding a dirty mark can be).
      execute screening_v2.candidate_list_total_sql(0, false)
        into v_count
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone, p.with_phone;
      -- The current one is in the cube's count whenever its facts say not_reviewed, marked since or not.
      execute format('select exists (select 1 from %1$s where %2$s and f.candidate_id = $24::uuid), '
        || '(select count(*) from %1$s where %2$s and f.candidate_id <> $24::uuid '
        || 'and f.candidate_id in (select dd.candidate_id from screening_v2.candidate_list_dirty dd) and not %3$s)',
        screening_v2.candidate_list_from_sql('facts'), screening_v2.candidate_list_where_sql('facts', null, 0, false), v_unmarked)
        into v_current_in_cube, v_marked
        using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
              p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
              p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
              null::timestamptz, null::uuid, p_current;
      v_count := v_count - v_marked - case when v_current_in_cube then 1 else 0 end;
    else
      execute 'select count(*) from (select 1 from ' || screening_v2.candidate_list_from_sql('facts', true)
        || ' where ' || v_where || ' limit $25::integer) q'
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

  -- Whether the current one is itself one of this list's not-reviewed candidates now: the filters, the
  -- search, the caller's scope, not_reviewed, and no mark yet. False for a candidate the caller cannot
  -- see, exactly as for one that does not exist.
  execute format('select exists (select 1 from %1$s where %2$s and f.candidate_id = $24::uuid and %3$s)',
    screening_v2.candidate_list_from_sql('facts', v_terms > 0),
    screening_v2.candidate_list_where_sql('facts', null, v_terms, p.with_phone), v_unmarked)
    into v_current_open
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, v_review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, null::integer, null::integer, null::boolean, null::numeric, null::timestamptz,
          null::timestamptz, null::uuid, p_current;

  return jsonb_build_object(
    'next_id', v_next,
    'others_not_reviewed', greatest(v_count, 0),
    'current_open', v_current_open,
    'search_capped', v_capped,
    'facts_as_of', now()) || v_pending;
end;
$$;

-- The booking panel's type-ahead: candidates whose folded name or email holds every term (never the
-- phone), newest first (the legacy list's order), at most p_limit. Each term must be at least 3
-- characters long after folding at its longest (the API refuses shorter queries first).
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
    || '(case when $2::boolean then f.status_key else f.status_key_viewer end)) as r, '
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

-- The Dashboard in one answer (design 3f), scoped like the list: total, counts by status key,
-- arriving shells, the recommendation distribution, the assessed count and score sum of the
-- candidates without a decision block (their latest score and recommendation are suppressed in the
-- facts already; /candidates/summary's rule), the five newest rows (the legacy list's order, read by
-- the same page statement as the list), the candidates added per UTC day over the 14 days ending the
-- query's `today` (the Dashboard's countPerDay), and the phone-progress notice (as /facets).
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
    array['role', 'job', 'job_state', 'status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'review', 'search'];
  v_today date;
  v_extra jsonb;
begin
  select * into p from screening_v2.candidate_list_params(p_query);
  -- The last day of the "added per day" window (the API's UTC date; the database's when absent).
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
          null::uuid, 5;

  -- Candidates added per UTC day, the 14 days ending v_today, every day present (countPerDay), read in
  -- created_at order by index; and the phone-progress notice of /facets.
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

-- Whether the read model can answer (the API's readiness guard, checked at most once a minute per
-- process): every facts row is of the API's facts version, and every candidate has a facts row except
-- one that arrived in the last 5 minutes and holds a dirty mark (an import being refreshed). Booleans
-- only, no count, no id.
create or replace function screening_v2.candidate_list_readiness(p_version smallint)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'other_version', exists (select 1 from screening_v2.candidate_list_facts f where f.facts_version <> p_version),
    'missing', exists (
      select 1 from screening_v2.candidates c
       where not exists (select 1 from screening_v2.candidate_list_facts f where f.candidate_id = c.id)
         and (c.created_at < now() - interval '5 minutes'
              or not exists (select 1 from screening_v2.candidate_list_dirty d where d.candidate_id = c.id))));
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- §5 LAST: the shared tables (candidates, notification_intents). One try-all-or-none lock, then the
-- search trigger, its backfill and the intents index.
-- ═══════════════════════════════════════════════════════════════════════
do $lock$
declare
  v_try integer := 0;
begin
  loop
    begin
      lock table screening_v2.notification_intents, screening_v2.candidates in share row exclusive mode nowait;
      exit;
    exception when lock_not_available then
      v_try := v_try + 1;
      if v_try >= 60 then
        raise exception 'candidate_list_lock_busy' using
          hint = 'live writes held candidates or notification_intents for about 3 s; re-run the migration';
      end if;
      perform pg_sleep(0.05);
    end;
  end loop;
end;
$lock$;

drop trigger if exists trg_candidate_list_search_ins on screening_v2.candidates;
create trigger trg_candidate_list_search_ins
  after insert on screening_v2.candidates
  for each row execute function screening_v2.candidate_list_search_sync();
drop trigger if exists trg_candidate_list_search_upd on screening_v2.candidates;
create trigger trg_candidate_list_search_upd
  after update on screening_v2.candidates
  for each row
  when ((old.name, old.email, old.phone_e164) is distinct from (new.name, new.email, new.phone_e164))
  execute function screening_v2.candidate_list_search_sync();

insert into screening_v2.candidate_list_search (candidate_id, search_text, phone_digits)
select c.id,
       screening_v2.fold_search_text(coalesce(c.name, '') || E'\n' || coalesce(c.email, '')),
       regexp_replace(coalesce(c.phone_e164, ''), '\D', '', 'g')
  from screening_v2.candidates c
on conflict (candidate_id) do update
   set search_text = excluded.search_text, phone_digits = excluded.phone_digits;

-- An interviewer's notifications (design 3g): the intents of their candidates, newest first, either by
-- candidate (an interviewer with few candidates) or newest first until 100 of theirs are found (one with
-- many); the planner picks. Neither existed: every read of the list scanned the table.
create index if not exists idx_notification_intents_candidate_created
  on screening_v2.notification_intents (candidate_id, created_at desc, id);
create index if not exists idx_notification_intents_created
  on screening_v2.notification_intents (created_at desc, id);

-- ═══════════════════════════════════════════════════════════════════════
-- Grants
-- ═══════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.candidate_list_search_sync() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_codes(jsonb, integer) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_flag(jsonb) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_uuid(jsonb) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_like_escape(text) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_params(jsonb) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_search_sql(integer, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_where_sql(text, text[], integer, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_order_sql(text, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_after_sql(text) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_from_sql(text, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_row_sql() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_rows_sql(text, integer, boolean, text) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_total_sql(integer, boolean) from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_pending_sql() from public, anon, authenticated, service_role;
revoke all on function screening_v2.candidate_list_moved_sql() from public, anon, authenticated, service_role;

revoke all on function screening_v2.candidate_list_page(jsonb, integer, integer, uuid, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_facets(jsonb) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_review_next(jsonb, uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_pick(jsonb, integer) from public, anon, authenticated;
revoke all on function screening_v2.candidate_dashboard_summary(jsonb) from public, anon, authenticated;
revoke all on function screening_v2.candidate_list_readiness(smallint) from public, anon, authenticated;
grant execute on function screening_v2.candidate_list_page(jsonb, integer, integer, uuid, uuid) to service_role;
grant execute on function screening_v2.candidate_list_facets(jsonb) to service_role;
grant execute on function screening_v2.candidate_list_review_next(jsonb, uuid) to service_role;
grant execute on function screening_v2.candidate_list_pick(jsonb, integer) to service_role;
grant execute on function screening_v2.candidate_dashboard_summary(jsonb) to service_role;
grant execute on function screening_v2.candidate_list_readiness(smallint) to service_role;

notify pgrst, 'reload schema';
