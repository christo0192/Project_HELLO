-- 0170 — raise the fleet daily cold-dial ceiling, phone_max_daily_dials(), from 500 to 1000.
--
-- WHY. Owner decision 2026-12-09. About 660 candidates were moved into the screening stage of
-- one job that day. By mid-afternoon 268 dials were used; the same-day retries of the unreached
-- candidates plus the first dials of the rest would pass 500 (0135) before the window closed, and
-- everyone after that would wait for the next IST day. 1000 covers a day of that volume.
--
-- WHAT CHANGES. Only the constant, exactly as 0132 and 0135 did. Nothing else is redeclared:
--   * admit_phone_attempt reads the value through
--     `v_max_daily constant integer := screening_v2.phone_max_daily_dials()`, so its counting
--     rule stays exactly 0094's. It counts initial / no_answer_retry / scheduled per IST day and
--     excludes reconnects and infra-deferred abandonments. Scheduled dials are counted but never
--     refused. The fleet cap is still reported before `at_capacity`.
--   * phone_max_concurrent() stays 10. The daily cap bounds the day's volume and the concurrency
--     cap bounds simultaneity. At ten live calls, 1000 dials fits inside one dialling window.
--
-- STILL A MIGRATION, ON PURPOSE (0094): a blast-radius bound that any operator can raise in a
-- hurry is not a bound. Declared exactly as 0094, 0132 and 0135 declared it: `language sql
-- immutable`, pinned search_path, not SECURITY DEFINER, executable only by service_role (CREATE
-- OR REPLACE keeps the ACL; it is restated anyway). The policy_tests.sql `not_definer` exemption
-- already names this function.
--
-- No table, row or other function is touched, so this may run while calls are live. The deploy's
-- drift check (scripts/verify-prod-function-drift.sh) proves the live body reads `select 1000`.
-- A dial refused today stops being refused within one due-pass tick (15 s); 0132 showed the
-- function's plan-cache invalidation takes effect without a restart. Forward-only. Raising or
-- lowering the cap again is another migration of this shape
-- (`NNNN_phone_fleet_daily_cap_<value>.sql`). See phone-0170-daily-cap.test.ts.
set local lock_timeout = '10s';

create or replace function screening_v2.phone_max_daily_dials()
returns integer
language sql
immutable
set search_path to 'pg_catalog'
as $$ select 1000 $$;

comment on function screening_v2.phone_max_daily_dials() is
  'Fleet-wide cold-dial ceiling per IST day (1000 since 0170; 500 in 0135; 250 in 0132; 50 in '
  '0094). Enforced ONLY inside admit_phone_attempt, under the phone_admission advisory lock. '
  'Excludes reconnect (already-charged budget) and infra-deferred abandonments. '
  'scheduled dials are COUNTED but never refused.';

revoke all on function screening_v2.phone_max_daily_dials()
  from public, anon, authenticated;
grant execute on function screening_v2.phone_max_daily_dials() to service_role;
