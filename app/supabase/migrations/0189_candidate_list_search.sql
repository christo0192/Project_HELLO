-- 0189 (M045 S9, dark): search support for the server-side Candidates list. Read by slice S10's list
-- endpoints, by nothing before them.
--
-- WHAT. pg_trgm and unaccent, an IMMUTABLE fold function and two GIN trigram expression indexes on
-- candidates: one over the folded name and email, one over the phone digits. No copy of a name, email
-- or number is made anywhere: the indexes are on the candidates table itself. Trigram indexes serve
-- `like '%token%'` for tokens of 3 or more characters; S10 must use EXACTLY these expressions
-- (screening_v2.fold_search_text(coalesce(name, '') || E'\n' || coalesce(email, '')) and
-- regexp_replace(coalesce(phone_e164, ''), '\D', '', 'g')) for the planner to use them, and must
-- match phone digits only for roles that may see numbers (design 3c).
--
-- WHY APART FROM 0188. Building the two indexes takes a SHARE lock on candidates for the build (writes
-- to candidates wait; at today's ~1,500 candidates that is milliseconds). Kept out of 0188 so that file
-- holds its shared-table locks as briefly as it can. This file touches one existing table only, so it
-- cannot deadlock with a live transaction (one lock, taken once). lock_timeout is 3 s: a busy table
-- makes it fail fast, and it is simply re-run.
--
-- `create extension if not exists` keeps an extension wherever it already lives, so the schema of each
-- is looked up rather than assumed, and the fold function and the opclass are named through it.
--
-- ADDITIVE ONLY. Two extensions, one function, two indexes; no row written. Forward-only.
set local lock_timeout = '3s';

create extension if not exists pg_trgm with schema extensions;
create extension if not exists unaccent with schema extensions;

do $do$
declare
  v_unaccent_schema text;
  v_trgm_schema text;
begin
  select n.nspname into v_unaccent_schema
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'unaccent';
  select n.nspname into v_trgm_schema
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_trgm';

  -- IMMUTABLE on purpose (an index expression needs it): the dictionary is named explicitly, so the
  -- answer does not depend on the caller's search_path. Two things make that promise true, and both
  -- are on the operator: (1) only the API (service role) and SECURITY DEFINER functions write
  -- candidates, so no caller can feed it a value under another configuration; (2) the unaccent
  -- dictionary must not change under it. Dropping or altering the unaccent extension or its rules
  -- would leave idx_candidates_search_text_trgm built with the old answers: drop that index first,
  -- and rebuild it (REINDEX) after any change to the dictionary.
  execute format($f$
    create or replace function screening_v2.fold_search_text(p_text text)
    returns text
    language sql
    immutable
    parallel safe
    strict
    set search_path = pg_catalog
    as $body$ select lower(%1$I.unaccent(%2$L::regdictionary, p_text)) $body$
  $f$, v_unaccent_schema, v_unaccent_schema || '.unaccent');

  execute format(
    'create index if not exists idx_candidates_search_text_trgm on screening_v2.candidates '
    'using gin (screening_v2.fold_search_text(coalesce(name, %L) || %L || coalesce(email, %L)) %I.gin_trgm_ops)',
    '', E'\n', '', v_trgm_schema);
  execute format(
    'create index if not exists idx_candidates_phone_digits_trgm on screening_v2.candidates '
    'using gin ((regexp_replace(coalesce(phone_e164, %L), %L, %L, %L)) %I.gin_trgm_ops)',
    '', '\D', '', 'g', v_trgm_schema);
end;
$do$;

revoke all on function screening_v2.fold_search_text(text) from public, anon, authenticated;
grant execute on function screening_v2.fold_search_text(text) to service_role;

notify pgrst, 'reload schema';
