-- 0185 (M045 S13): the R1 interviews list and the candidate page, fewer and cheaper reads.
--
-- WHY. Measured in the owner's browser on production (2026-12-11): opening one candidate makes 15
-- API requests and `GET /api/interview-rounds` takes 1.6 to 2.6 s. Three reads behind them do more
-- work than their answer needs:
--   * the R1 queue (`app/api/src/lib/r1/queue.ts`) pages `interview_rounds` ordered by
--     `created_at, id` (both directions, id always ascending) and no index holds that order, so every
--     page sorts the whole filtered table;
--   * the R1 search (`POST /api/interview-rounds/search`) reads EVERY round of its view, one
--     PostgREST page of 1,000 at a time with every column and embed, to match a name in TypeScript;
--   * the candidate page (`GET /api/candidates/:id`) transfers the text of every transcript turn of
--     every session of the candidate, 500 rows a round trip, only to count the candidate's words.
--
-- WHAT. Additive only: one index and two read-only functions. No table, column, row, trigger,
-- policy or existing function changes.
--   idx_interview_rounds_created_at_id   interview_rounds (created_at, id): the queue's page order.
--     Oldest-first walks it forwards; newest-first (`created_at desc, id asc`) walks it backwards
--     with an incremental sort of id inside one created_at, so a page stops after its rows. No
--     partial index: the default view (To review) is not a status set (finished = completed, or a
--     counted attempt behind a cancelled or lapsed link, which depends on the clock), so no fixed
--     predicate could be proven by the planner. Proven with `explain` on 20,000 rounds: All (both
--     sorts), Reviewed and an interviewer's All read it (In progress may as well take another
--     index: its rows are few and newest). To review (marks path) does
--     not: PostgREST's "no mark" filter (a left join tested IS NULL) is not estimated as an
--     anti-join, so that view keeps a hash join and a top-25 sort, index or not.
--   r1_queue_search(...)                the search's candidates, in one statement: the rounds of
--     the view this person may page to (the same SQL as the PostgREST filters of
--     `roundsRead`, both the review-mark views of 0171 and the fallback views before 0171) whose
--     candidate name contains the search under a case fold. It returns a SUPERSET of today's
--     matches with each name; the API then applies today's exact rule (JavaScript
--     `name.toLowerCase().includes(search.toLowerCase())`) to that list, pages it and reads the
--     page's rows by id through the same filters. So what matches cannot change, for characters
--     whose case mapping exists in Unicode 15.1 (see FOLD for the newer case pairs).
--   candidate_session_word_counts(id)    per session of the candidate: its non-gate transcript turn
--     count and the candidate's word count, computed here with the TypeScript split rule (see
--     WORDS), so the page no longer transfers the turns. One jsonb array, not a set (PostgREST's
--     max-rows cannot cut it).
--
-- FOLD. Today's rule is JavaScript's `toLowerCase`: the Unicode default full lowercase mapping, the
-- same on every machine, no accent folding. Postgres `lower()` under the builtin `pg_c_utf8`
-- collation (PG17, the same on every platform, independent of the database's default locale) is
-- the Unicode SIMPLE lowercase mapping. The two differ in exactly two places (SpecialCasing.txt,
-- language-independent entries): U+0130 lowers to "i" + U+0307 in JavaScript and to "i" here, and a
-- word-final capital sigma lowers to U+03C2 in JavaScript and U+03C3 here. The fold below lowers
-- with `pg_c_utf8`, then maps U+03C2 to U+03C3 and deletes U+0307. That map acts character by
-- character, so it keeps every "contains"; and it sends both lowercasings to the same string. So
-- every name JavaScript matches is matched here too (a superset), FOR CHARACTERS WHOSE CASE MAPPING
-- EXISTS IN UNICODE 15.1, the version of Postgres 17's case tables. Node's ICU can be newer: a case
-- pair added after 15.1 (Unicode 16.0, for example U+A7CB and U+1C89) lowers in JavaScript and not
-- here, so a search that needs such a pair to match is matched by the scan only (the default,
-- R1_QUEUE_SEARCH_MODE=scan). The exact JavaScript test in the API removes the rest (a name with a
-- U+0307 or a final sigma that JavaScript would not match).
-- No extension is used (pg_trgm and unaccent are not installed here).
--
-- WORDS. The TypeScript rule is `(text ?? '').trim().split(/\s+/).filter(Boolean).length`: the
-- number of maximal runs of characters that are not JavaScript whitespace. JavaScript `\s` is
-- exactly: U+0009 to U+000D, U+0020, U+00A0, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F,
-- U+205F, U+3000, U+FEFF (pinned over every code point by the API test candidate-words-sql). The
-- regular expression below names those characters, so neither the locale nor Postgres's own idea of
-- a space (U+0085 is one there, not in JavaScript) can change the count. A turn whose speaker is not
-- 'candidate' adds no words but does count as a transcript turn; `is_gate is not true` as the
-- TypeScript read (`.not('is_gate', 'is', true)`).
--
-- ACCESS. Both functions are SECURITY INVOKER, STABLE, with a fixed search_path, executable by
-- service_role only. r1_queue_search takes who may be seen as arguments and applies them in SQL,
-- the same rule as `seesEveryCandidate` (admin and viewer: every candidate; anyone else only
-- candidates they own): with p_sees_all false a NULL owner matches nothing.
--
-- LOCKS. Plain CREATE INDEX on interview_rounds (rounds are few: hundreds today) holds a SHARE lock
-- from its build to the commit: writers wait, readers do not. The lock timeout below bounds the wait.
--
-- WAY BACK. Additive and idempotent (IF NOT EXISTS, CREATE OR REPLACE). The API uses the functions
-- only behind R1_QUEUE_SEARCH_MODE=sql and CANDIDATE_WORD_COUNT_MODE=sql (both default to today's
-- reads), and falls back to today's read when a call fails. Dropping the index changes no row.
set local lock_timeout = '10s';

create index if not exists idx_interview_rounds_created_at_id
  on screening_v2.interview_rounds (created_at, id);

comment on index screening_v2.idx_interview_rounds_created_at_id is
  '0185 (M045 S13): the R1 queue''s page order (lib/r1/queue.ts): created_at then id, oldest first '
  'forwards, newest first backwards with an incremental sort of id.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- The R1 search's candidates (superset of today's matches, with each name).
-- Returns {"rows": [[round_id, name], ...] in page order, "more": boolean}. One value, not a set,
-- so PostgREST's max-rows (1,000) cannot cut it short without saying so; "more" is true when more
-- than p_limit rounds match, and the API then fails the search rather than miss a name.
-- ─────────────────────────────────────────────────────────────────────────────────────────────
create or replace function screening_v2.r1_queue_search(
  p_search text,
  p_view text,
  p_sort text,
  p_sees_all boolean,
  p_owner_id uuid,
  p_include_dry_runs boolean,
  p_marks boolean,
  p_now timestamptz,
  p_limit integer
)
returns jsonb
language plpgsql
stable
set search_path = pg_catalog
as $$
declare
  v_needle text;
  v_rows jsonb;
  v_found integer;
begin
  if p_view is null or p_view not in ('to-review', 'in-progress', 'reviewed', 'all') then
    raise exception 'r1_queue_search: unknown view' using errcode = '22023';
  end if;
  if p_sort is null or p_sort not in ('oldest', 'newest') then
    raise exception 'r1_queue_search: unknown sort' using errcode = '22023';
  end if;
  if p_search is null or p_search = '' or p_now is null or p_limit is null or p_limit < 1
     or p_sees_all is null or p_include_dry_runs is null or p_marks is null then
    raise exception 'r1_queue_search: missing argument' using errcode = '22023';
  end if;

  -- The fold of FOLD above: simple lowercase (pg_c_utf8), final sigma to sigma, no U+0307.
  v_needle := translate(lower(p_search collate pg_c_utf8), U&'\03C2\0307', U&'\03C3');

  with view_rounds as (
    select r.id, c.name,
           row_number() over (order by case when p_sort = 'oldest' then r.created_at end asc,
                                       case when p_sort = 'newest' then r.created_at end desc,
                                       r.id asc) as n
      from screening_v2.interview_rounds r
      join screening_v2.candidates c on c.id = r.candidate_id
     where (p_sees_all or c.owner_id = p_owner_id)
       and (p_include_dry_runs or r.consent_locale <> 'en-IN-x-staff')
       -- In progress: an open status and a link that has not lapsed.
       and (p_view <> 'in-progress'
            or (r.status in ('invited', 'in_progress') and r.expires_at > p_now))
       -- To review and Reviewed are decision queues: never a round an appeal blocks.
       and (p_view not in ('to-review', 'reviewed') or c.decision_use_blocked_at is null)
       and (
         p_view not in ('to-review', 'reviewed')
         -- 0171, the review-mark views: finished, and no mark (To review) or a mark (Reviewed).
         or (p_marks and p_view = 'to-review'
             and (r.status = 'completed'
                  or (r.attempts_counted > 0
                      and (r.status = 'cancelled' or r.status = 'expired'
                           or (r.status in ('invited', 'in_progress') and r.expires_at <= p_now))))
             and not exists (select 1 from screening_v2.r1_review_marks m where m.round_id = r.id))
         or (p_marks and p_view = 'reviewed'
             and (r.status = 'completed'
                  or (r.attempts_counted > 0
                      and (r.status = 'cancelled' or r.status = 'expired'
                           or (r.status in ('invited', 'in_progress') and r.expires_at <= p_now))))
             and exists (select 1 from screening_v2.r1_review_marks m where m.round_id = r.id))
         -- Before 0171 (the fallback): by the settled R1 status.
         or (not p_marks and p_view = 'to-review'
             and ((r.status = 'completed'
                   and (r.status_write is null
                        or not (r.status_write in ('advanced', 'rejected', 'pending_reject_cancelled'))))
                  or (r.attempts_counted > 0
                      and (r.status_write is null
                           or not (r.status_write in ('advanced', 'rejected', 'pending_reject_cancelled')))
                      and (r.status = 'cancelled' or r.status = 'expired'
                           or (r.status in ('invited', 'in_progress') and r.expires_at <= p_now)))))
         or (not p_marks and p_view = 'reviewed'
             and (r.status = 'completed'
                  or (r.attempts_counted > 0
                      and (r.status = 'cancelled' or r.status = 'expired'
                           or (r.status in ('invited', 'in_progress') and r.expires_at <= p_now))))
             and r.status_write in ('advanced', 'rejected', 'pending_reject_cancelled'))
       )
       and c.name is not null
       and strpos(translate(lower(c.name collate pg_c_utf8), U&'\03C2\0307', U&'\03C3'), v_needle) > 0
     order by n
     limit p_limit + 1
  )
  select coalesce(jsonb_agg(jsonb_build_array(v.id, v.name) order by v.n)
                    filter (where v.n <= p_limit), '[]'::jsonb),
         count(*)
    into v_rows, v_found
    from view_rounds v;

  return jsonb_build_object('rows', v_rows, 'more', v_found > p_limit);
end;
$$;

comment on function screening_v2.r1_queue_search(text, text, text, boolean, uuid, boolean, boolean, timestamptz, integer) is
  '0185 (M045 S13): the rounds of an R1 queue view this person may see whose candidate name contains '
  'the search under a case fold, in page order, with each name: a superset of the JavaScript match '
  '(for Unicode 15.1 case pairs) '
  'the API applies after. {"rows": [[id, name]...], "more": more than p_limit matched}.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- Per session of the candidate: non-gate transcript turns and the candidate's words.
-- A session with no non-gate turn has no entry (the page reports no count for it, as today).
-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- Returns one jsonb array ([{session_id, turns, candidate_words}, ...]), not a set: PostgREST cuts a
-- set at max-rows (1,000) without saying so, and one value cannot be cut.
create or replace function screening_v2.candidate_session_word_counts(p_candidate_id uuid)
returns jsonb
language sql
stable
set search_path = pg_catalog
as $$
  select coalesce(jsonb_agg(jsonb_build_object('session_id', w.session_id, 'turns', w.turns,
                                               'candidate_words', w.candidate_words)
                            order by w.session_id), '[]'::jsonb)
  from (
  select t.session_id,
         count(*)::bigint as turns,
         coalesce(sum(regexp_count(t.text,
                    '[^\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+'))
                  filter (where t.speaker = 'candidate'), 0)::bigint as candidate_words
    from screening_v2.call_sessions s
    join screening_v2.transcript_turns t on t.session_id = s.id
   where s.candidate_id = p_candidate_id
     and t.is_gate is not true
   group by t.session_id
  ) w
$$;

comment on function screening_v2.candidate_session_word_counts(uuid) is
  '0185 (M045 S13): per session of the candidate, its non-gate transcript turns and the words the '
  'candidate said, counted as the API''s TypeScript does (runs of non-JavaScript-whitespace).';

revoke all on function screening_v2.r1_queue_search(text, text, text, boolean, uuid, boolean, boolean, timestamptz, integer)
  from public, anon, authenticated;
revoke all on function screening_v2.candidate_session_word_counts(uuid) from public, anon, authenticated;
grant execute on function screening_v2.r1_queue_search(text, text, text, boolean, uuid, boolean, boolean, timestamptz, integer)
  to service_role;
grant execute on function screening_v2.candidate_session_word_counts(uuid) to service_role;

notify pgrst, 'reload schema';
