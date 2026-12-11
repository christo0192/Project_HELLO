-- 0185 (M045 S13): the R1 queue index, the R1 search function and the word-count function,
-- proven on real Postgres.
--
-- Executed by scripts/test-m045-r1-reads.sh inside scripts/supabase-test.sh's local Supabase stack,
-- against the complete schema (every migration applied; never stubs). Everything runs in ONE
-- transaction that is rolled back at the end, so no fixture row outlives the run. Any failed
-- assertion raises and stops psql.
--
-- What it proves:
--   1. idx_interview_rounds_created_at_id exists as a btree on (created_at, id), and the two
--      functions exist, STABLE, with a fixed search_path, executable by service_role and not by
--      anon or authenticated.
--   2. r1_queue_search answers, for every view, both sorts, both review-mark paths (0171 marks and
--      the fallback before 0171), who-sees-what and dry runs, exactly the rounds the queue's
--      PostgREST filters hold today. The expected lists are the behaviour the API tests pin
--      (app/api/src/__tests__/r1-queue-route.test.ts: "the views", "a link that has lapsed",
--      "who sees what", "the search", "while an appeal blocks decision use", "review marks").
--   3. Its name match is a superset of today's JavaScript rule, case-folded, no accent folding,
--      wildcards literal; the pairs below are the same pairs the API test r1-queue-search-sql
--      checks against JavaScript (where the two differ, JavaScript is the narrower and the API
--      applies it after this function).
--   4. candidate_session_word_counts counts, for awkward strings, exactly what the TypeScript split
--      counts (the same strings and numbers as the API test candidate-words-sql).
--   5. On a production-shaped queue (20,000 rounds) after ANALYZE, `explain` of the queue's page
--      statements (written as PostgREST writes them: an inner lateral join to candidates, a left
--      lateral join to r1_review_marks) of All (both sorts), Reviewed and an interviewer's All
--      names the new index and scans no whole table. In progress is checked for a bounded plan and
--      the right rows only (its index choice may vary). To review on the marks path is the one view
--      whose plan the index does not change (see section 5). No planner switch is turned off.
--
-- The clock is pinned: p_now = 2026-12-11 00:00 UTC. Every row is made up; nothing here reads a
-- real candidate.

begin;

create schema _m045_s13;
create table _m045_s13.passed (label text primary key);

create function _m045_s13.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'm045 r1 reads FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _m045_s13.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _m045_s13.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select (lpad(p_kind::text, 8, '0') || '-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid
$$;

create function _m045_s13.plan(p_sql text) returns text language plpgsql as $$
declare
  r record;
  v text := '';
begin
  for r in execute 'explain (costs off) ' || p_sql loop
    v := v || r."QUERY PLAN" || E'\n';
  end loop;
  return v;
end;
$$;

-- The owner of the fixture's candidates, and another person.
create function _m045_s13.owner() returns uuid language sql immutable as $$ select _m045_s13.id(4, 1) $$;
create function _m045_s13.other() returns uuid language sql immutable as $$ select _m045_s13.id(5, 1) $$;

-- One candidate and one R1 round, sent i days after 2026-10-01.
create function _m045_s13.round(
  p_i integer, p_status text, p_write text, p_counted integer, p_expires timestamptz,
  p_marked boolean default false, p_blocked boolean default false, p_staff boolean default false,
  p_owner uuid default null, p_name text default '', p_kind integer default 1
) returns uuid language plpgsql as $$
declare
  v_cand uuid := _m045_s13.id(p_kind * 10 + 1, p_i);
  v_round uuid := _m045_s13.id(p_kind * 10 + 2, p_i);
begin
  insert into screening_v2.candidates (id, role_id, name, owner_id, status, decision_use_blocked_at)
  values (v_cand, _m045_s13.id(3, 1),
          case when p_name = '' then 'Candidate ' || p_i else p_name end,
          coalesce(p_owner, _m045_s13.owner()), 'screened',
          case when p_blocked then '2026-11-03T00:00:00Z'::timestamptz end);
  insert into screening_v2.interview_rounds
    (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status, status_write,
     attempts_counted, consent_locale, created_at)
  values (v_round, v_cand, _m045_s13.id(3, 1), encode(sha256(convert_to('m045-s13-' || v_round::text, 'UTF8')), 'hex'),
          p_expires, _m045_s13.owner(), p_status, p_write, p_counted,
          case when p_staff then 'en-IN-x-staff' else 'en-IN' end,
          '2026-10-01T00:00:00Z'::timestamptz + make_interval(days => p_i));
  if p_marked then
    insert into screening_v2.r1_review_marks (round_id, reviewed_by, reviewed_at)
    values (v_round, _m045_s13.other(), '2026-12-10T09:00:00Z');
  end if;
  return v_round;
end;
$$;

-- candidate_session_word_counts as rows (it answers one jsonb array, which PostgREST cannot cut).
create function _m045_s13.words(p_candidate uuid)
returns table (session_id uuid, turns bigint, candidate_words bigint) language sql as $$
  select x.session_id, x.turns, x.candidate_words
    from jsonb_to_recordset(screening_v2.candidate_session_word_counts(p_candidate))
         as x(session_id uuid, turns bigint, candidate_words bigint)
$$;

-- The round numbers r1_queue_search answers, in its order.
create function _m045_s13.found(
  p_search text, p_view text, p_sort text, p_marks boolean,
  p_sees_all boolean default true, p_owner uuid default null, p_dry boolean default false,
  p_limit integer default 50000
) returns integer[] language sql as $$
  select coalesce(array_agg(right((e ->> 0), 12)::integer order by o), '{}')
    from jsonb_array_elements(
           (screening_v2.r1_queue_search(p_search, p_view, p_sort, p_sees_all, p_owner, p_dry, p_marks,
                                         '2026-12-11T00:00:00Z', p_limit)) -> 'rows') with ordinality as t(e, o)
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 1. The index and the functions exist, as declared
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  d text;
begin
  select indexdef into d from pg_indexes
   where schemaname = 'screening_v2' and tablename = 'interview_rounds' and indexname = 'idx_interview_rounds_created_at_id';
  perform _m045_s13.ok('interview_rounds: idx_interview_rounds_created_at_id is a btree on (created_at, id), not partial',
    d ilike 'create index idx_interview_rounds_created_at_id on screening_v2.interview_rounds using btree (created_at, id)'
    , coalesce(d, 'missing'));

  perform _m045_s13.ok('both functions are STABLE with a fixed search_path',
    (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'screening_v2' and p.proname in ('r1_queue_search', 'candidate_session_word_counts')
        and p.provolatile = 's' and not p.prosecdef
        and p.proconfig @> array['search_path=pg_catalog']) = 2);

  perform _m045_s13.ok('service_role may execute both; anon and authenticated may not',
    has_function_privilege('service_role', 'screening_v2.r1_queue_search(text, text, text, boolean, uuid, boolean, boolean, timestamptz, integer)', 'execute')
    and has_function_privilege('service_role', 'screening_v2.candidate_session_word_counts(uuid)', 'execute')
    and not has_function_privilege('anon', 'screening_v2.r1_queue_search(text, text, text, boolean, uuid, boolean, boolean, timestamptz, integer)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_queue_search(text, text, text, boolean, uuid, boolean, boolean, timestamptz, integer)', 'execute')
    and not has_function_privilege('anon', 'screening_v2.candidate_session_word_counts(uuid)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.candidate_session_word_counts(uuid)', 'execute'));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. The views, as the queue's PostgREST filters hold them today
-- ═══════════════════════════════════════════════════════════════════════
insert into auth.users (id, email) values
  (_m045_s13.owner(), 'm045-s13-owner@example.invalid'),
  (_m045_s13.other(), 'm045-s13-other@example.invalid')
  on conflict (id) do nothing;
insert into screening_v2.roles (id, title) values (_m045_s13.id(3, 1), 'm045 s13 fixture role');

do $$
declare
  alive constant timestamptz := '2099-01-01T00:00:00Z';
  lapsed constant timestamptz := '2026-10-04T00:00:00Z';
  open_writes constant text[] := array[null, 'human_review', 'hold_flag', 'flag_off', 'pending_reject',
                                       'pending_reject_dropped', 'cas_lost', 'decision_blocked', 'round_not_final'];
  i integer;
begin
  -- "opens on To review": every status_write a scorer leaves open, one finished round each.
  for i in 1 .. 9 loop
    perform _m045_s13.round(i - 1, 'completed', open_writes[i], 1, alive);
  end loop;
  -- Settled: R1 Selected, R1 Rejected, HR overrode. On the marks path each is also marked reviewed,
  -- as the API test does, so one set of expectations holds on both paths.
  perform _m045_s13.round(20, 'completed', 'advanced', 1, alive, true);
  perform _m045_s13.round(21, 'completed', 'rejected', 1, alive, true);
  perform _m045_s13.round(22, 'completed', 'pending_reject_cancelled', 1, alive, true);
  perform _m045_s13.round(30, 'invited', null, 0, alive);
  perform _m045_s13.round(31, 'in_progress', null, 0, alive);
  perform _m045_s13.round(32, 'cancelled', null, 0, alive);
  -- "a scored round whose retake lapsed", "an unused link that lapsed".
  perform _m045_s13.round(40, 'expired', 'hold_flag', 1, alive);
  perform _m045_s13.round(41, 'expired', null, 0, alive);
  perform _m045_s13.round(42, 'expired', 'advanced', 1, alive, true);
  -- "a retake that was cancelled".
  perform _m045_s13.round(50, 'cancelled', 'hold_flag', 1, alive);
  perform _m045_s13.round(51, 'cancelled', 'pending_reject_dropped', 1, alive);
  perform _m045_s13.round(52, 'cancelled', 'advanced', 1, alive, true);
  -- "a link that has lapsed, whatever the status still says".
  perform _m045_s13.round(60, 'invited', null, 0, lapsed);
  perform _m045_s13.round(61, 'in_progress', null, 0, lapsed);
  perform _m045_s13.round(62, 'invited', 'hold_flag', 1, lapsed);
  perform _m045_s13.round(63, 'in_progress', 'hold_flag', 1, lapsed);
  perform _m045_s13.round(64, 'invited', null, 1, lapsed);
  perform _m045_s13.round(65, 'invited', 'advanced', 1, lapsed, true);
  perform _m045_s13.round(66, 'invited', 'hold_flag', 1, alive);
  -- "while an appeal blocks decision use": in All (and In progress) only.
  perform _m045_s13.round(67, 'invited', 'hold_flag', 1, lapsed, false, true);
  perform _m045_s13.round(68, 'completed', 'hold_flag', 1, alive, false, true);
  perform _m045_s13.round(69, 'completed', 'advanced', 1, alive, true, true);
  perform _m045_s13.round(73, 'invited', null, 0, alive, false, true);
  -- A staff dry run, another person's candidate, a candidate with no name.
  perform _m045_s13.round(70, 'completed', 'hold_flag', 1, alive, false, false, true);
  perform _m045_s13.round(71, 'completed', 'hold_flag', 1, alive, false, false, false, _m045_s13.other());
  perform _m045_s13.round(72, 'completed', 'hold_flag', 1, alive, false, false, false, null, null);
end;
$$;

do $$
declare
  m boolean;
  path text;
  -- 71 is another person's candidate: in every view for admin and viewer.
  to_review constant integer[] := array[0, 1, 2, 3, 4, 5, 6, 7, 8, 40, 50, 51, 62, 63, 64, 71];
  reviewed constant integer[] := array[20, 21, 22, 42, 52, 65];
  in_progress constant integer[] := array[30, 31, 66, 73];
  every constant integer[] := array[0, 1, 2, 3, 4, 5, 6, 7, 8, 20, 21, 22, 30, 31, 32, 40, 41, 42, 50, 51, 52,
                                    60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 71, 73];
  reversed integer[];
begin
  foreach m in array array[true, false] loop
    path := case when m then 'marks path' else 'fallback path' end;
    perform _m045_s13.ok(path || ': To review, oldest first, is every finished round nobody settled',
      _m045_s13.found('candidate', 'to-review', 'oldest', m) = to_review,
      _m045_s13.found('candidate', 'to-review', 'oldest', m)::text);
    perform _m045_s13.ok(path || ': Reviewed is every finished round somebody settled',
      _m045_s13.found('candidate', 'reviewed', 'oldest', m) = reviewed,
      _m045_s13.found('candidate', 'reviewed', 'oldest', m)::text);
    perform _m045_s13.ok(path || ': In progress is an open status with a live link, an appeal or not',
      _m045_s13.found('candidate', 'in-progress', 'oldest', m) = in_progress,
      _m045_s13.found('candidate', 'in-progress', 'oldest', m)::text);
    perform _m045_s13.ok(path || ': All is every round, no dry run, no nameless candidate',
      _m045_s13.found('candidate', 'all', 'oldest', m) = every,
      _m045_s13.found('candidate', 'all', 'oldest', m)::text);
    select array_agg(x order by o desc) into reversed from unnest(every) with ordinality as t(x, o);
    perform _m045_s13.ok(path || ': newest first is the same rounds, latest sent first',
      _m045_s13.found('candidate', 'all', 'newest', m) = reversed,
      _m045_s13.found('candidate', 'all', 'newest', m)::text);
    perform _m045_s13.ok(path || ': a dry run is there only when asked for',
      _m045_s13.found('candidate', 'all', 'oldest', m, true, null, true)
        = array[0, 1, 2, 3, 4, 5, 6, 7, 8, 20, 21, 22, 30, 31, 32, 40, 41, 42, 50, 51, 52,
                60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 73]);
    perform _m045_s13.ok(path || ': an interviewer finds only candidates they own',
      _m045_s13.found('candidate', 'all', 'oldest', m, false, _m045_s13.owner()) = array_remove(every, 71)
      and _m045_s13.found('candidate 71', 'all', 'oldest', m, false, _m045_s13.owner()) = '{}'
      and _m045_s13.found('candidate 71', 'all', 'oldest', m, false, _m045_s13.other()) = array[71]);
    perform _m045_s13.ok(path || ': not seeing every candidate with no owner given finds nothing',
      _m045_s13.found('candidate', 'all', 'oldest', m, false, null) = '{}');
  end loop;

  -- The two paths part where a mark and the R1 status disagree (review marks, 0171).
  perform _m045_s13.round(90, 'completed', 'advanced', 1, '2099-01-01T00:00:00Z', false);
  perform _m045_s13.round(91, 'completed', null, 1, '2099-01-01T00:00:00Z', true);
  perform _m045_s13.ok('marks path: an unmarked settled round is To review, a marked unsettled one Reviewed',
    _m045_s13.found('candidate 9', 'to-review', 'oldest', true) = array[90]
    and _m045_s13.found('candidate 9', 'reviewed', 'oldest', true) = array[91]);
  perform _m045_s13.ok('fallback path: the R1 status decides, the mark is not read',
    _m045_s13.found('candidate 9', 'to-review', 'oldest', false) = array[91]
    and _m045_s13.found('candidate 9', 'reviewed', 'oldest', false) = array[90]);
  delete from screening_v2.r1_review_marks where round_id in (_m045_s13.id(12, 90), _m045_s13.id(12, 91));
  delete from screening_v2.interview_rounds where id in (_m045_s13.id(12, 90), _m045_s13.id(12, 91));

  -- The lapse is read against p_now, the instant of expiry counting as lapsed (the candidate routes).
  perform _m045_s13.ok('a link lapses at the instant of expiry',
    (select jsonb_array_length(screening_v2.r1_queue_search('candidate 30', 'in-progress', 'oldest', true, null, false, true,
            '2098-12-31T23:59:59.999Z', 50) -> 'rows')) = 1
    and (select jsonb_array_length(screening_v2.r1_queue_search('candidate 30', 'in-progress', 'oldest', true, null, false, true,
            '2099-01-01T00:00:00Z', 50) -> 'rows')) = 0);

  -- More than p_limit: says so, and answers no more than p_limit.
  perform _m045_s13.ok('more than the limit is said, never cut silently',
    (screening_v2.r1_queue_search('candidate', 'all', 'oldest', true, null, false, true, '2026-12-11T00:00:00Z', 5) ->> 'more')::boolean
    and jsonb_array_length(screening_v2.r1_queue_search('candidate', 'all', 'oldest', true, null, false, true, '2026-12-11T00:00:00Z', 5) -> 'rows') = 5
    and not (screening_v2.r1_queue_search('candidate', 'all', 'oldest', true, null, false, true, '2026-12-11T00:00:00Z', 33) ->> 'more')::boolean);

  -- Each row carries the candidate's name as stored.
  perform _m045_s13.ok('each row is [round id, name]',
    screening_v2.r1_queue_search('candidate 66', 'all', 'oldest', true, null, false, true, '2026-12-11T00:00:00Z', 5) -> 'rows'
      = jsonb_build_array(jsonb_build_array(_m045_s13.id(12, 66), 'Candidate 66')));
end;
$$;

-- An unknown view or sort, or a missing argument, is refused rather than read as some other view.
do $$
begin
  begin
    perform screening_v2.r1_queue_search('a', 'everything', 'oldest', true, null, false, true, now(), 5);
    perform _m045_s13.ok('an unknown view is refused', false);
  exception when sqlstate '22023' then
    perform _m045_s13.ok('an unknown view is refused', true);
  end;
  begin
    perform screening_v2.r1_queue_search('a', 'all', 'score', true, null, false, true, now(), 5);
    perform _m045_s13.ok('an unknown sort is refused', false);
  exception when sqlstate '22023' then
    perform _m045_s13.ok('an unknown sort is refused', true);
  end;
  begin
    perform screening_v2.r1_queue_search('', 'all', 'oldest', true, null, false, true, now(), 5);
    perform _m045_s13.ok('an empty search is refused', false);
  exception when sqlstate '22023' then
    perform _m045_s13.ok('an empty search is refused', true);
  end;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. The name match: a case fold, literal wildcards, no accent folding
-- ═══════════════════════════════════════════════════════════════════════
-- Pairs (name, search, superset match here). JavaScript's answer for each pair is pinned in the API
-- test r1-queue-search-sql; it is the same as here except the three rows marked "JS: no".
do $$
declare
  pair record;
begin
  perform _m045_s13.round(1, 'completed', 'hold_flag', 1, '2099-01-01T00:00:00Z', p_name => 'Ava Example', p_kind => 2);
  perform _m045_s13.round(2, 'completed', 'hold_flag', 1, '2099-01-01T00:00:00Z', p_name => 'Bela 100% Example', p_kind => 2);
  perform _m045_s13.round(3, 'completed', 'hold_flag', 1, '2099-01-01T00:00:00Z', p_name => 'ÉMILE Ünal', p_kind => 2);
  perform _m045_s13.round(4, 'completed', 'hold_flag', 1, '2099-01-01T00:00:00Z', p_name => U&'\0130pek Y\0131lmaz', p_kind => 2);
  perform _m045_s13.round(5, 'completed', 'hold_flag', 1, '2099-01-01T00:00:00Z', p_name => U&'\039F\0394\039F\03A3 Test', p_kind => 2);
  perform _m045_s13.round(6, 'completed', 'hold_flag', 1, '2099-01-01T00:00:00Z', p_name => 'Zoë Ng', p_kind => 2);
  perform _m045_s13.round(7, 'completed', 'hold_flag', 1, '2099-01-01T00:00:00Z', p_name => 'ANANYA SHARMA', p_kind => 2);
  perform _m045_s13.round(8, 'completed', 'hold_flag', 1, '2099-01-01T00:00:00Z', p_name => 'अनन्या शर्मा', p_kind => 2);
  -- The Unicode-version boundary of the fold (FOLD in 0185): Georgian Mtavruli, a case pair since
  -- Unicode 11, inside Postgres 17's 15.1 tables, folds. A pair added in Unicode 16.0 (U+A7CB, its
  -- lowercase U+0264) is NOT asserted either way: it depends on the server's case tables (the local
  -- PGlite harness already folds it, Postgres 17 does not), which is why such pairs are documented as
  -- matched by the scan only. U+0130 and final sigma, which the fold's own map handles, are above.
  perform _m045_s13.round(9, 'completed', 'hold_flag', 1, '2099-01-01T00:00:00Z', p_name => U&'\1C90\1C91\1C92 Test', p_kind => 2);

  for pair in
    select * from (values
      ('ava', array[1]),
      ('EXAMPLE', array[1, 2]),
      ('100%', array[2]),
      ('_ela', '{}'::integer[]),
      ('a%e', '{}'::integer[]),
      ('b*a', '{}'::integer[]),
      ('émile', array[3]),
      ('ÜNAL', array[3]),
      ('emile', '{}'::integer[]),            -- no accent folding
      ('ipek', array[4]),                    -- JS: no ("i" + U+0307 in JavaScript's lowercase)
      (U&'i\0307pek', array[4]),
      (U&'\0130PEK', array[4]),
      (U&'y\0131lmaz', array[4]),
      (U&'\03BF\03B4\03BF\03C3', array[5]),   -- JS: no (word-final sigma is U+03C2 in JavaScript)
      (U&'\03BF\03B4\03BF\03C2', array[5]),
      (U&'\03C3 test', array[5]),           -- JS: no
      ('zoe', '{}'::integer[]),
      ('zoë', array[6]),
      ('ananya sharma', array[7]),
      ('nya sh', array[7]),
      ('शर्मा', array[8]),
      (U&'\10D0\10D1\10D2', array[9]),        -- a 15.1 case pair folds (JavaScript: yes too)
      (U&'\1C90\1C91', array[9])
    ) as t(search, expected)
  loop
    perform _m045_s13.ok('the name match for ' || pair.search,
      (select coalesce(array_agg(n order by n), '{}') from unnest(
         (select coalesce(array_agg(right((e ->> 0), 12)::integer), '{}')
            from jsonb_array_elements(screening_v2.r1_queue_search(pair.search, 'all', 'oldest', true, null, false, true,
                   '2026-12-11T00:00:00Z', 50000) -> 'rows') as t(e)
           where (e ->> 0)::uuid::text like '00000022-%')) as n) = pair.expected,
      pair.search);
  end loop;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 4. Words, counted as the TypeScript split counts them
-- ═══════════════════════════════════════════════════════════════════════
-- The strings and numbers are the API test candidate-words-sql's AWKWARD list; there JavaScript's
-- `trim().split(/\s+/).filter(Boolean).length` gives the same numbers.
do $$
declare
  v_cand uuid := _m045_s13.id(61, 1);
  s1 uuid := _m045_s13.id(62, 1);
  s2 uuid := _m045_s13.id(62, 2);
  s3 uuid := _m045_s13.id(62, 3);
  s4 uuid := _m045_s13.id(62, 4);
  other_s uuid := _m045_s13.id(62, 5);
  pair record;
  i integer := 0;
begin
  insert into screening_v2.candidates (id, role_id, name, owner_id, status)
  values (v_cand, _m045_s13.id(3, 1), 'Word fixture', _m045_s13.owner(), 'screened'),
         (_m045_s13.id(61, 2), _m045_s13.id(3, 1), 'Word fixture other', _m045_s13.owner(), 'screened');
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
  values (s1, v_cand, _m045_s13.id(3, 1), 'live', 'livekit', 'm045-s13-' || s1::text, 'created'),
         (s2, v_cand, _m045_s13.id(3, 1), 'live', 'livekit', 'm045-s13-' || s2::text, 'created'),
         (s3, v_cand, _m045_s13.id(3, 1), 'live', 'livekit', 'm045-s13-' || s3::text, 'created'),
         (s4, v_cand, _m045_s13.id(3, 1), 'live', 'livekit', 'm045-s13-' || s4::text, 'created'),
         (other_s, _m045_s13.id(61, 2), _m045_s13.id(3, 1), 'live', 'livekit', 'm045-s13-' || other_s::text, 'created');

  -- Each awkward string as its own candidate turn of session 1, and alone in a probe session, so
  -- each count is checked one by one and summed.
  for pair in
    select * from (values
      ('Yes of course', 3),
      ('  two   spaces  ', 2),
      (E'line one\nline two\r\nthree\tfour', 6),
      ('', 0),
      (E' \t\n\r ', 0),
      (U&'a\000Bb\000Cc', 3),
      (U&'a\00A0b', 2),
      (U&'a\0085b', 1),
      (U&'a\200Bb', 1),
      (U&'a\180Eb', 1),
      (U&'a\1680b\2000c\200Ad\2028e\2029f\202Fg\205Fh\3000i\FEFFj', 10),
      ('नमस्ते दुनिया', 2),
      ('你好世界', 1),
      ('emoji 😀 test', 3),
      ('done.', 1)
    ) as t(txt, expected)
  loop
    insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, is_gate)
    values (s1, i, 'candidate', pair.txt, false);
    i := i + 1;
  end loop;
  -- The bot's words are no candidate's; a gate turn is not the interview.
  insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, is_gate)
  values (s1, 100, 'bot', 'Hello, thanks for taking the call today', false),
         (s1, 101, 'candidate', 'yes this is me', true),
         (s2, 0, 'bot', 'Hello? Are you there?', false),
         (s3, 0, 'candidate', 'yes', true),
         (other_s, 0, 'candidate', 'not this candidate', false);

  perform _m045_s13.ok('session 1: the candidate''s words, each awkward string as JavaScript counts it',
    (select candidate_words from _m045_s13.words(v_cand) where session_id = s1)
      = 3 + 2 + 6 + 0 + 0 + 3 + 2 + 1 + 1 + 1 + 10 + 2 + 1 + 3 + 1,
    (select candidate_words::text from _m045_s13.words(v_cand) where session_id = s1));
  perform _m045_s13.ok('session 1: every non-gate turn is a transcript turn, the bot''s included',
    (select turns from _m045_s13.words(v_cand) where session_id = s1) = 16);
  perform _m045_s13.ok('session 2: a transcript where the candidate said nothing is zero words, not no row',
    (select (turns, candidate_words) = (1::bigint, 0::bigint) from _m045_s13.words(v_cand) where session_id = s2));
  perform _m045_s13.ok('sessions 3 and 4: only gate turns, or none, is no row (no count on the page)',
    not exists (select 1 from _m045_s13.words(v_cand) where session_id in (s3, s4)));
  perform _m045_s13.ok('another candidate''s session is never counted',
    (select count(*) from _m045_s13.words(v_cand)) = 2);
  perform _m045_s13.ok('the counts come back as one jsonb array (PostgREST cannot cut one value)',
    jsonb_typeof(screening_v2.candidate_session_word_counts(v_cand)) = 'array'
    and screening_v2.candidate_session_word_counts(_m045_s13.id(61, 9)) = '[]'::jsonb);
end;
$$;

-- Each awkward string alone, through the same expression the function uses.
do $$
declare
  pair record;
  v_cand uuid := _m045_s13.id(61, 3);
  i integer := 0;
  v_sess uuid;
  got bigint;
begin
  insert into screening_v2.candidates (id, role_id, name, owner_id, status)
  values (v_cand, _m045_s13.id(3, 1), 'Word fixture one by one', _m045_s13.owner(), 'screened');
  for pair in
    select * from (values
      ('Yes of course', 3), ('  two   spaces  ', 2), (E'line one\nline two\r\nthree\tfour', 6), ('', 0),
      (E' \t\n\r ', 0), (U&'a\000Bb\000Cc', 3), (U&'a\00A0b', 2), (U&'a\0085b', 1), (U&'a\200Bb', 1),
      (U&'a\180Eb', 1), (U&'a\1680b\2000c\200Ad\2028e\2029f\202Fg\205Fh\3000i\FEFFj', 10),
      ('नमस्ते दुनिया', 2), ('你好世界', 1), ('emoji 😀 test', 3), ('done.', 1)
    ) as t(txt, expected)
  loop
    i := i + 1;
    v_sess := _m045_s13.id(63, i);
    insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
    values (v_sess, v_cand, _m045_s13.id(3, 1), 'live', 'livekit', 'm045-s13-' || v_sess::text, 'created');
    insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, is_gate)
    values (v_sess, 0, 'candidate', pair.txt, false);
    select candidate_words into got from _m045_s13.words(v_cand) where session_id = v_sess;
    perform _m045_s13.ok('words in string ' || i, got = pair.expected, coalesce(got::text, 'null') || ' <> ' || pair.expected);
  end loop;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 5. The queue's page statements read the index on a production-shaped queue
-- ═══════════════════════════════════════════════════════════════════════
-- 20,000 rounds sent over about 400 days: 70 % completed (half of those marked reviewed), 10 %
-- cancelled, 10 % expired, 10 % invited or running; 2 % of candidates appeal-blocked, 1 % dry runs.
do $$
begin
  insert into screening_v2.candidates (id, role_id, name, owner_id, status, decision_use_blocked_at)
  select _m045_s13.id(71, g), _m045_s13.id(3, 1), 'Bulk candidate ' || g,
         case when g % 5 = 0 then _m045_s13.other() else _m045_s13.owner() end, 'screened',
         case when g % 50 = 0 then '2026-11-03T00:00:00Z'::timestamptz end
    from generate_series(1, 20000) g;
  insert into screening_v2.interview_rounds
    (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status, status_write,
     attempts_counted, consent_locale, created_at)
  select _m045_s13.id(72, g), _m045_s13.id(71, g), _m045_s13.id(3, 1),
         encode(sha256(convert_to('m045-s13-bulk-' || g, 'UTF8')), 'hex'),
         '2025-11-01T00:00:00Z'::timestamptz + make_interval(mins => g * 30) + interval '72 hours',
         _m045_s13.owner(),
         case when g % 10 < 7 then 'completed' when g % 10 = 7 then 'cancelled' when g % 10 = 8 then 'expired'
              when g % 20 = 9 then 'invited' else 'in_progress' end,
         case when g % 10 < 7 and g % 3 = 0 then 'advanced' when g % 10 < 7 then 'hold_flag' end,
         case when g % 10 < 7 or g % 4 = 0 then 1 else 0 end,
         case when g % 100 = 0 then 'en-IN-x-staff' else 'en-IN' end,
         '2025-11-01T00:00:00Z'::timestamptz + make_interval(mins => g * 30)
    from generate_series(1, 20000) g;
  insert into screening_v2.r1_review_marks (round_id, reviewed_by, reviewed_at)
  select _m045_s13.id(72, g), _m045_s13.other(), '2026-12-10T09:00:00Z'
    from generate_series(1, 20000) g where g % 10 < 7 and g % 2 = 0;
end;
$$;

analyze screening_v2.candidates;
analyze screening_v2.interview_rounds;
analyze screening_v2.r1_review_marks;

do $$
declare
  -- The queue's page read as PostgREST writes it (`select=...,candidates!inner(name,decision_use_blocked_at),
  -- r1_review_marks(...)`, the filters of roundsRead, `order=created_at.<dir>,id.asc`, a range of 25).
  head constant text :=
    'select r.id, r.candidate_id, r.status, r.expires_at, r.created_at, '
    || 'row_to_json(c1.*)::jsonb as candidates, row_to_json(m1.*)::jsonb as r1_review_marks '
    || 'from screening_v2.interview_rounds r '
    || 'inner join lateral (select c.name, c.decision_use_blocked_at from screening_v2.candidates c '
    || '  where c.id = r.candidate_id %s) c1 on true '
    || 'left join lateral (select m.reviewed_at, m.reviewed_by, m.attempt_session_id from screening_v2.r1_review_marks m '
    || '  where m.round_id = r.id) m1 on true '
    || 'where r.consent_locale <> ''en-IN-x-staff'' %s '
    || 'order by r.created_at %s, r.id asc limit 25 offset 0';
  finished constant text :=
    ' and (r.status = ''completed'' or (r.attempts_counted > 0 and (r.status = ''cancelled'' or r.status = ''expired'' '
    || 'or (r.status = any (''{invited,in_progress}'') and r.expires_at <= ''2026-12-11T00:00:00Z''))))';
  p text;
  stmt text;
  got uuid[];
  want uuid[];
begin
  -- All, oldest first: the index walked forwards, no sort at all.
  p := _m045_s13.plan(format(head, '', '', 'asc'));
  perform _m045_s13.ok('All, oldest first: the page reads idx_interview_rounds_created_at_id, no sort, no table scan',
    p like '%Index Scan using idx_interview_rounds_created_at_id%' and p not like '%Seq Scan on interview_rounds%'
    and p not like '%Sort%', p);

  -- Newest first: the index walked backwards, id sorted only within one instant (incremental sort).
  p := _m045_s13.plan(format(head, '', '', 'desc'));
  perform _m045_s13.ok('All, newest first: the page reads idx_interview_rounds_created_at_id backwards',
    p like '%Index Scan Backward using idx_interview_rounds_created_at_id%' and p like '%Incremental Sort%'
    and p not like '%Seq Scan on interview_rounds%', p);

  p := _m045_s13.plan(format(head, 'and c.decision_use_blocked_at is null', finished || ' and m1 is not null', 'desc'));
  perform _m045_s13.ok('Reviewed, newest first: the page reads idx_interview_rounds_created_at_id backwards',
    p like '%Index Scan Backward using idx_interview_rounds_created_at_id%' and p not like '%Seq Scan on interview_rounds%', p);

  p := _m045_s13.plan(format(head, 'and c.owner_id = ''' || _m045_s13.owner() || '''', '', 'desc'));
  perform _m045_s13.ok('an interviewer''s All, newest first: the page reads idx_interview_rounds_created_at_id backwards',
    p like '%Index Scan Backward using idx_interview_rounds_created_at_id%' and p not like '%Seq Scan on interview_rounds%', p);

  -- In progress, newest first: WHICH index is not asserted. Its few matching rounds (about 70 here)
  -- all sit at the newest end, so a planner may as rightly take this index backwards, the partial
  -- uq_interview_rounds_candidate_kind_live (its predicate covers the open statuses), or a scan with a
  -- top-25 sort; CI's Postgres and this harness may choose differently. Asserted instead: the plan is
  -- a bounded page (a Limit), and the statement answers exactly the newest 25 in-progress rounds.
  stmt := format(head, '',
         ' and r.status = any (''{invited,in_progress}'') and r.expires_at > ''2026-12-11T00:00:00Z''', 'desc');
  p := _m045_s13.plan(stmt);
  execute 'select array_agg(q.id order by q.created_at desc, q.id) from (' || stmt || ') q' into got;
  select array_agg(x.id order by x.created_at desc, x.id) into want from (
    select r.id, r.created_at
      from screening_v2.interview_rounds r
      join screening_v2.candidates c on c.id = r.candidate_id
     where r.consent_locale <> 'en-IN-x-staff'
       and r.status in ('invited', 'in_progress') and r.expires_at > '2026-12-11T00:00:00Z'
     order by r.created_at desc, r.id
     limit 25) x;
  perform _m045_s13.ok('In progress, newest first: a bounded page plan, answering exactly the newest 25 in-progress rounds',
    p like '%Limit%' and cardinality(got) = 25 and got = want, p);

  -- NOT asserted, on purpose: To review (marks path). PostgREST writes "no mark" as a left lateral
  -- join filtered `IS NULL` on the joined row, which the planner cannot estimate as an anti-join; on
  -- this 20,000-round fixture it chooses a hash join of interview_rounds and r1_review_marks and a
  -- top-25 heap sort (bounded memory) over the matches, index or not. The index does not change that
  -- plan; a different read shape for this view (slices S9/S10) would.
end;
$$;

do $$
begin
  raise notice 'm045 r1 reads: % assertions passed', (select count(*) from _m045_s13.passed);
end;
$$;

rollback;
