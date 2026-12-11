-- 0181 (M045 S2): two partial indexes for two background reads that scan whole tables.
--
-- WHY. Production statistics (read-only, 2026-12-11, counted since 2026-07-15):
--   * screening_v2.job_queue: about 7,100 live rows and 189,681 sequential scans that read
--     792 million rows, about 58 an hour, each one the whole table. The reader is the recording
--     runtime's reaper, reap_completed_jobs (0038 section 7, the only definition), whose victims
--     query filters `status = 'completed' and completed_at is not null and completed_at < cutoff`
--     and orders by completed_at. No job_queue index has completed_at as a column, so every pass
--     reads every row. Every other reader of job_queue in the code filters on id, dedup_key or
--     name, each of which an existing index (0009/0028/0037) holds.
--   * screening_v2.ashby_progress_runs: about 4,600 rows, 124,481 sequential scans that read
--     282 million rows, and 102 index scans. The readers are the open-backfill checks of 0139, all
--     written `mode = 'backfill' and finished_at is null`, newest started_at first:
--       claim_ashby_progress_due        two subqueries, on every progress claim (0139:215-219);
--       record_ashby_progress_run       `... order by started_at desc limit 1 for update`, on every
--                                       recorded pass (0139:565-570);
--       start_ashby_progress_backfill   the same select without the lock (0139:653-657);
--       ashby_progress_overview         its open_backfill CTE (0139:732-737).
--     The only index, (started_at desc) from 0138, does not hold mode or finished_at, so the
--     planner reads the table. Open backfills are zero or one row at any time, so one partial
--     index over exactly that predicate, ordered as the four queries order, serves all four.
--
-- WHAT. Two indexes, nothing else: no table, column, row, function or grant changes, so every
-- function returns exactly what it returned before (proven on real SQL, with and without each
-- index, by app/supabase/tests/m045_indexes_assert.sql, run by scripts/test-m045-indexes.sh).
--   idx_job_queue_completed_at              job_queue (completed_at)
--                                           where status = 'completed' and completed_at is not null
--   idx_ashby_progress_runs_open_backfill   ashby_progress_runs (started_at desc)
--                                           where mode = 'backfill' and finished_at is null
-- Each predicate is the function's own WHERE, word for word, so the planner proves the match.
-- Not here, on purpose (not approved): no index on ashby_application_links and no index drop.
--
-- LOCKS. Plain CREATE INDEX (CONCURRENTLY cannot run inside the migration's transaction). It holds
-- a SHARE lock on each table while it builds: writers to that table wait for the build, a few
-- milliseconds on tables this small. The lock timeout bounds the wait if a long transaction holds
-- the table: the migration then fails and is re-run, it never queues writers for longer.
--
-- WAY BACK. Additive and idempotent (IF NOT EXISTS; a re-run is a no-op). Dropping either index
-- changes no row and no function: the functions return to their earlier plans. The forward-only
-- chain refuses a DROP INDEX of an index it created (scripts/migrate-rollback.test.mjs), so an
-- emergency way back is an operator statement, `drop index concurrently if exists
-- screening_v2.idx_job_queue_completed_at;` (and the same for the other), followed by a
-- migration that records it.
set local lock_timeout = '10s';

create index if not exists idx_job_queue_completed_at
  on screening_v2.job_queue (completed_at)
  where status = 'completed' and completed_at is not null;

comment on index screening_v2.idx_job_queue_completed_at is
  '0181 (M045 S2): serves reap_completed_jobs (0038), whose victims query reads COMPLETED rows '
  'older than the retention cutoff, oldest first. Without it every reap pass reads the whole table.';

create index if not exists idx_ashby_progress_runs_open_backfill
  on screening_v2.ashby_progress_runs (started_at desc)
  where mode = 'backfill' and finished_at is null;

comment on index screening_v2.idx_ashby_progress_runs_open_backfill is
  '0181 (M045 S2): serves the open-backfill checks of claim_ashby_progress_due, '
  'record_ashby_progress_run, start_ashby_progress_backfill and ashby_progress_overview (0139): '
  'mode = backfill and finished_at is null, newest started_at first. Holds zero or one row.';

notify pgrst, 'reload schema';
