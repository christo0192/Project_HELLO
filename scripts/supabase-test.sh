#!/usr/bin/env bash
# CI/local integration test for the production-boundary migrations.
# Starts only ephemeral local containers and uses synthetic identities/data.
# Also applies the GOV-06 synthetic seed, verifies idempotent rerun, and
# runs SQL integration tests — all within the same local-stack lifetime.
#
# Phase 6 lane L4 (TST-15): adds the migration rollback / compatibility gate.
# Supabase migrations are FORWARD-ONLY by strategy — no per-migration
# down-migration files exist for 0001-0013 and none are invented here (see
# docs/runbooks/supabase-migration-strategy.md "Rollback" and
# docs/runbooks/phase6-testing-ci.md). Rollback verification therefore =
#   (a) OFFLINE static half: contract-continuity + destructive-change
#       detector (scripts/migrate-rollback.test.mjs, run first, no DB);
#   (b) DYNAMIC half: CLEAN RESET / ROLL-FORWARD rehearsal (db reset applies
#       0001..0013 from pristine) + RESTORE rehearsal (a SECOND clean reset
#       reproduces an identical table/column/type inventory plus drift check).
# This proves the migration set can always be rebuilt from clean state — the
# sanctioned substitute for reverse SQL. Distinguish this from any claim of
# reverse-SQL rollback, which remains unsupported.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_CLI_VERSION="${SUPABASE_CLI_VERSION:-2.110.0}"
readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly RESULTS_FILE="$(mktemp)"
log() { printf '[supabase-ci] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

supabase_cli() {
  npx --yes "supabase@${SUPABASE_CLI_VERSION}" --workdir app "$@"
}
# The local ports are in the range the system also uses for outgoing connections, so now and then one of them is
# taken for a moment. Only that is tried again, twice, after a pause; any other failed start, such as a migration
# that does not apply, fails at once.
start_supabase() {
  local attempt output
  output="$(mktemp)"
  for attempt in 1 2 3; do
    if supabase_cli start 2>&1 | tee "$output"; then rm -f "$output"; return 0; fi
    if [ "$attempt" -eq 3 ] || ! grep -q 'address already in use' "$output"; then break; fi
    log "A local port was taken; start ${attempt} of 3 failed. Trying again..."
    supabase_cli stop --no-backup >/dev/null 2>&1 || true
    sleep "$((attempt * 15))"
  done
  rm -f "$output"
  return 1
}
cleanup() {
  supabase_cli stop --no-backup >/dev/null 2>&1 || true
  rm -f "$RESULTS_FILE"
  if declare -f rollout_cleanup >/dev/null 2>&1; then rollout_cleanup; fi
  # The 0040 race section registers its FIFO/result file here so an
  # interrupt mid-race cannot leak either.
  if declare -f pol40c_cleanup >/dev/null 2>&1; then pol40c_cleanup; fi
  # The 0042 phone-admission races register their FIFO/result file here
  # too, so an interrupt mid-race cannot leak either.
  if declare -f pol42c_cleanup >/dev/null 2>&1; then pol42c_cleanup; fi
}
trap cleanup EXIT INT TERM

# ── TST-15 static half (offline; runs BEFORE any container is started) ──
log 'TST-15: Running offline migration rollback/compatibility verifier...'
node scripts/migrate-rollback.test.mjs

command -v docker >/dev/null || { log 'ERROR: Docker is required.'; exit 1; }
command -v curl >/dev/null || { log 'ERROR: curl is required.'; exit 1; }
docker info >/dev/null 2>&1 || { log 'ERROR: Docker is not running.'; exit 1; }

log "Starting local Supabase with CLI ${SUPABASE_CLI_VERSION}..."
start_supabase

log 'Resetting the database — this also applies config.toml-enabled seed...'
supabase_cli db reset
# Note: db reset ran migrations AND auto-applied the GOV-06 seed
# (config.toml: seed.sql_paths = ["./seed.sql"]).  The reset output
# above confirms seed auto-apply.  Any "already applied" messages for
# seed INSERTs confirm the ON CONFLICT DO NOTHING guard.

# ===================================================================
# MIG-03: Local drift/diff proof — verify schema matches migrations
# ===================================================================
# Drift check, factored so both MIG-03 (after first reset) and TST-15 (after
# the restore-rehearsal re-apply) can use it. Compare the local database
# schema against the committed migration files. On a clean database the
# pinned CLI still prints informational output ("No schema changes found"
# plus a JSON summary whose "diff" field is ""). Drift must therefore be
# detected from the actual diff PAYLOAD, not from the mere presence of
# output — otherwise a clean run is misread as drift. LOCAL-ONLY against
# an ephemeral container; never touches hosted/production.
check_no_drift() {
  local label="$1"
  log "${label}: Running local schema drift check (supabase db diff)..."
  if supabase_cli db diff --use-pg-delta --schema public,screening_v2 > /tmp/supabase-diff-output.txt 2>&1; then
    # Clean signals emitted by the pinned CLI when the schema matches migrations.
    if grep -qiE 'no schema changes found|"diff"[[:space:]]*:[[:space:]]*""' /tmp/supabase-diff-output.txt; then
      log "${label}: PASS — No schema drift. Local database matches migrations."
    else
      log "${label}: FAIL — Schema drift detected. Unexpected diff output follows:"
      cat /tmp/supabase-diff-output.txt
      log "${label}: This means the local database schema differs from the committed"
      log "${label}: migrations. Possible causes: manual DDL, uncommitted migration"
      log "${label}: changes, or shadow-database corruption. Run supabase db reset"
      log "${label}: to restore parity, then investigate the root cause."
      exit 1
    fi
  else
    # CLI does not support --use-pg-delta (e.g., older version, or the
    # pg-delta engine is not available on this platform). In CI mode
    # (GITHUB_ACTIONS=true or CI=true) this is a hard failure because the
    # drift gate cannot be verified; in local mode the skip is documented
    # and permitted.
    if [ "${GITHUB_ACTIONS:-}" = "true" ] || [ "${CI:-}" = "true" ]; then
      log "${label}: FAIL — supabase db diff --use-pg-delta unavailable in CI; drift gate cannot be verified"
      log "${label}: Reason: $(cat /tmp/supabase-diff-output.txt 2>/dev/null || echo 'non-zero exit from CLI')"
      exit 1
    fi
    log "${label}: SKIPPED — supabase db diff --use-pg-delta unavailable (local mode, documented)"
    log "${label}: Reason: $(cat /tmp/supabase-diff-output.txt 2>/dev/null || echo 'non-zero exit from CLI')"
  fi
  rm -f /tmp/supabase-diff-output.txt
}

check_no_drift 'MIG-03'

# The production job's own commands (deploy-fly.yml, migrate-production), against this database: the checked
# release files run, the push finds nothing to apply, and every function of the production check is there.
# The files are for Linux on x86-64, as the CI machines are. Another machine leaves this out; CI never does.
if [ "${CI:-}" = "true" ] || [ "$(uname -sm)" = "Linux x86_64" ]; then
  log 'Deploy rehearsal: checked command line, db push and the production function check...'
  readonly LOCAL_DB_URL='postgresql://postgres:postgres@127.0.0.1:54322/postgres'
  readonly DEPLOY_CLI="$(mktemp -d)"
  bash scripts/fetch-supabase-cli.sh 2.110.0 "$DEPLOY_CLI/2.110.0"
  bash scripts/fetch-supabase-cli.sh 2.118.0 "$DEPLOY_CLI/2.118.0"
  (cd app/supabase && "$DEPLOY_CLI/2.110.0/supabase" db push --db-url "$LOCAL_DB_URL" --include-all 2>&1) | tee "$DEPLOY_CLI/push.txt"
  grep -q 'database is up to date' "$DEPLOY_CLI/push.txt" \
    || { log 'ERROR: Deploy rehearsal: db push did not say that nothing is pending'; exit 1; }
  SUPABASE_DB_URL="$LOCAL_DB_URL" SUPABASE_CLI_BIN="$DEPLOY_CLI/2.118.0/supabase" bash scripts/verify-prod-function-drift.sh
  rm -rf "$DEPLOY_CLI"
  log 'Deploy rehearsal: PASS'
else
  log "Deploy rehearsal: LEFT OUT, the deploy's command line does not run on $(uname -sm)"
fi


log 'GOV-06: Verifying seed was auto-applied by db reset (proving config.toml wired seed)...'
# This is empty-seed-scenario proof: if db reset did NOT auto-apply the seed,
# the expected GOV-06 rows will be missing.  Check one canonical row per table.
docker exec "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -t -A -c \
  "select count(*) from screening_v2.roles where id = '60000000-0000-4000-a000-000000000001'" \
  | grep -q '^1$' || { log 'ERROR: Seed was NOT auto-applied after db reset'; exit 1; }
docker exec "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -t -A -c \
  "select count(*) from screening_v2.candidates where id = '60000000-0000-4000-a000-000000000021'" \
  | grep -q '^1$' || { log 'ERROR: Seed was NOT auto-applied after db reset'; exit 1; }
log 'GOV-06: db reset auto-seed verified — seed present immediately after reset'

log 'Running SQL policy and schema tests...'
docker inspect "$SUPABASE_DB_CONTAINER" >/dev/null 2>&1 \
  || { log "ERROR: Database container not found: $SUPABASE_DB_CONTAINER"; exit 1; }
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/policy_tests.sql 2>&1 | tee "$RESULTS_FILE"

if grep -Eq '[[:space:]]FAIL([[:space:]]|$)' "$RESULTS_FILE"; then
  log 'ERROR: SQL policy suite reported a failure.'
  exit 1
fi

# ===================================================================
# 0040: DETERMINISTIC concurrent-recovery race.
#
# `recover_ashby_ingestion_parse` admits the ashby.ingestion job in its
# own transaction, so "two operators clicked retry at the same time"
# must charge ONE attempt, write ONE audit row and admit ONE job. The
# serialiser is a row lock on the application link (0040), and a row
# lock cannot be observed from a single session — policy_tests.sql can
# only prove the sequential outcome.
#
# So this does not *hope* for overlap between three racing processes,
# which at psql-startup timescales almost never happens and would make
# the whole check pass identically with no lock at all. Instead a
# BLOCKER session takes the link's row lock and HOLDS it open while the
# three recovery sessions are launched; the harness then waits until
# pg_stat_activity shows all three parked on `wait_event_type='Lock'`.
# That wait is the proof: if the recovery did not take the lock, the
# racers would sail past and the wait would time out, failing the run.
# Only then is the blocker committed, releasing three genuinely
# contending transactions at once.
#
# Two phases, because the RPC takes two row locks in a fixed order:
#   phase `link`      — blocker holds ashby_application_links
#   phase `ingestion` — blocker holds ashby_resume_ingestions
# Each proves its lock is really taken. Their relative ORDER (link
# first, matching cancel_ashby_application, so no deadlock-prone
# inversion exists) is proven separately and statically by the
# pg_get_functiondef assertion in policy_tests.sql.
#
# No sleep-based timing assumption anywhere: the blocker holds until it
# is explicitly told to commit over a FIFO, and every wait is a bounded
# poll that FAILS the run rather than continuing.
# ===================================================================
readonly POL40C_ACTOR='00000000-0000-4000-8000-0000000000ad'
readonly POL40C_POLL_TRIES=150      # x 0.2s = 30s ceiling per wait
POL40C_FIFO=''
POL40C_OUT=''

# Every temp artefact this section makes is registered for the EXIT trap,
# so an interrupt mid-race cannot leak a FIFO or a result file.
pol40c_cleanup() {
  [ -n "$POL40C_FIFO" ] && rm -f "$POL40C_FIFO"
  [ -n "$POL40C_OUT" ] && rm -f "$POL40C_OUT"
  return 0
}

pol40c_scalar() {
  docker exec -i "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -t -A -c "$1"
}

# Bounded poll. Returns non-zero (failing the run under `set -e`) rather
# than looping forever, so a missing lock is a FAILURE and never a hang.
pol40c_wait_until() {
  local what="$1" sql="$2" want="$3" i
  for i in $(seq 1 "$POL40C_POLL_TRIES"); do
    if [ "$(pol40c_scalar "$sql")" = "$want" ]; then return 0; fi
    sleep 0.2
  done
  log "ERROR: 0040 concurrency FAILED — timed out waiting for ${what} (wanted ${want})"
  log "       pg_stat_activity snapshot follows:"
  pol40c_scalar "select application_name || ' | ' || state || ' | ' || coalesce(wait_event_type,'-')
                   from pg_stat_activity where application_name like 'pol40c-%'"
  return 1
}

# $1 = phase label, $2 = fixture link uuid, $3 = the row the blocker locks
# ('link' | 'ingestion'). Each phase uses its OWN link id: audit rows are
# append-only (0007), so reusing one would leave the previous phase's row
# behind and make "exactly one audit row" unassertable.
pol40c_race_phase() {
  local phase="$1" link="$2" target="$3" rpc="${4:-recover_ashby_ingestion_parse}" reason="${5:-parse_timeout}"
  local tag blocker_sql ok refused
  tag="pol40c-${phase}"

  case "$target" in
    link)
      blocker_sql="select id from screening_v2.ashby_application_links where id = '${link}'::uuid for update;" ;;
    ingestion)
      blocker_sql="select id from screening_v2.ashby_resume_ingestions where application_link_id = '${link}'::uuid for update;" ;;
    *)
      log "ERROR: 0040 concurrency: unknown blocker target ${target}"; return 1 ;;
  esac

  log "0040: Seeding the concurrent-recovery fixture (phase: ${phase})..."
  docker exec -i "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
    -v "link_id=${link}" -v "tag=${tag}" -v "reason=${reason}" \
    < app/supabase/tests/recovery_concurrency_setup.sql

  POL40C_FIFO="$(mktemp -u)"
  mkfifo "$POL40C_FIFO"
  POL40C_OUT="$(mktemp)"

  # ── Blocker: opens a transaction, takes the row lock, then waits for
  #    `commit` to arrive on the FIFO. It holds the lock for exactly as
  #    long as this harness wants it held.
  docker exec -i -e PGAPPNAME=pol40c-blocker "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -v ON_ERROR_STOP=1 < "$POL40C_FIFO" \
    > /dev/null 2>&1 &
  exec 9>"$POL40C_FIFO"
  printf 'begin;\n%s\n' "$blocker_sql" >&9

  # `idle in transaction` means the FOR UPDATE returned: the lock is held.
  pol40c_wait_until "the ${phase} blocker to hold its row lock" \
    "select count(*) from pg_stat_activity
      where application_name = 'pol40c-blocker' and state = 'idle in transaction'" '1'

  log "0040: Blocker holds the ${phase} row lock — launching three recovery sessions..."
  for i in 1 2 3; do
    docker exec -e "PGAPPNAME=pol40c-racer-${i}" "$SUPABASE_DB_CONTAINER" \
      psql -U postgres -d postgres -t -A -c \
      "select screening_v2.${rpc}('${link}'::uuid, '${POL40C_ACTOR}'::uuid)->>'status'" \
      >> "$POL40C_OUT" 2>&1 &
  done

  # THE PROOF. All three must be parked on a lock. Without the RPC's
  # `for update` on this table they would run straight through and this
  # wait would time out.
  pol40c_wait_until "all three recovery sessions to BLOCK on the ${phase} row lock" \
    "select count(*) from pg_stat_activity
      where application_name like 'pol40c-racer-%' and wait_event_type = 'Lock'" '3'
  log "0040: All three sessions are blocked on the ${phase} lock — releasing the blocker."

  printf 'commit;\n' >&9
  exec 9>&-
  wait

  ok="$(grep -c '^ok$' "$POL40C_OUT" || true)"
  refused="$(grep -c '^not_recoverable$' "$POL40C_OUT" || true)"
  if [ "$ok" != '1' ] || [ "$refused" != '2' ]; then
    log "ERROR: 0040 concurrency FAILED (phase ${phase}) — expected 1 ok + 2 not_recoverable, got ok=${ok} not_recoverable=${refused}"
    cat "$POL40C_OUT"
    return 1
  fi

  log "0040: phase ${phase} — one winner, two refusals. Asserting the durable consequences..."
  docker exec -i "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
    -v "link_id=${link}" -v "tag=${tag}" -v "reason=${reason}" \
    < app/supabase/tests/recovery_concurrency_assert.sql

  pol40c_cleanup
  POL40C_FIFO=''
  POL40C_OUT=''
  log "0040: PASS — phase ${phase}: three CONTENDING recoveries charged one attempt and admitted exactly one job."
}

pol40c_race_phase 'link'      '40000000-0000-4000-8000-0000000000c1' 'link'
pol40c_race_phase 'ingestion' '40000000-0000-4000-8000-0000000000c2' 'ingestion'
# The 0041 one-shot door takes the SAME two locks in the SAME order, so it must
# serialise identically: one release, two refusals, one attempt, one audit row,
# one live job. Proven by contention, not by hoping three processes overlap.
pol40c_race_phase 'legacy'    '40000000-0000-4000-8000-0000000000c3' 'link' \
  'recover_ashby_legacy_bad_output' 'parse_bad_output'

# ===================================================================
# 0042: DETERMINISTIC concurrent PHONE ADMISSION races.
#
# `admit_phone_attempt` must be exactly-once per engagement AND must
# hold a hard fleet-wide cap of ten live calls. Both properties are
# invisible from a single session, and both would pass identically with
# no lock at all if the harness merely HOPED three processes overlapped.
#
# So, as in the 0040 section, nothing is left to timing. A BLOCKER
# session takes a lock and HOLDS it while the racers are launched; the
# harness then waits until pg_stat_activity shows every racer parked on
# `wait_event_type='Lock'`. That wait IS the proof — if the RPC did not
# take the lock, the racers would sail past and the wait would time out,
# failing the run. Only then is the blocker committed, releasing
# genuinely contending transactions at once.
#
# Three phases, each proving a different lock:
#   `admission`  — blocker holds the phone_engagements ROW; three
#                  admissions for ONE engagement must yield one attempt,
#                  one lease, one live job, one audit row and no budget
#                  charge. The assert script then proves
#                  uq_phone_attempts_one_live is load-bearing.
#   `capacity`   — blocker holds the GLOBAL ADVISORY lock; eleven
#                  admissions for eleven DISTINCT engagements must fill
#                  exactly ten slots and refuse the eleventh. Remove the
#                  advisory lock and the racers never block, so this
#                  phase fails at the wait.
#   `lock_order` — six admissions on six distinct engagements run
#                  concurrently under a deliberately tiny
#                  `deadlock_timeout`, so a lock-order inversion would
#                  surface as 40P01 rather than as a slow test. The
#                  ORDER itself (advisory -> link -> engagement ->
#                  attempt) is pinned statically in policy_tests.sql.
#
# Every wait is a bounded poll that FAILS the run rather than hanging.
# The clock is fixed and explicit everywhere: no RPC reads the machine
# clock, so these races give the same answer in Asia and in CI.
# ===================================================================
# Each phase gets its OWN fixed instant, a day apart. The fleet cap is
# global, so a phase inheriting the previous phase's unexpired leases
# would start with slots already taken and its count would mean nothing.
# A day of separation puts every earlier 60-second lease comfortably in
# the past, and each phase's setup drains them before it begins.
readonly POL42C_TS_ADMISSION='2026-09-10T06:00:00Z'   # 11:30 IST, inside the window
readonly POL42C_TS_CAPACITY='2026-09-11T06:00:00Z'
readonly POL42C_TS_LOCKORDER='2026-09-12T06:00:00Z'
readonly POL42C_POLL_TRIES=150                # x 0.2s = 30s ceiling per wait
POL42C_FIFO=''
POL42C_OUT=''

pol42c_cleanup() {
  [ -n "$POL42C_FIFO" ] && rm -f "$POL42C_FIFO"
  [ -n "$POL42C_OUT" ] && rm -f "$POL42C_OUT"
  return 0
}

pol42c_scalar() {
  docker exec -i "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -t -A -c "$1"
}

pol42c_wait_until() {
  local what="$1" sql="$2" want="$3" i
  for i in $(seq 1 "$POL42C_POLL_TRIES"); do
    if [ "$(pol42c_scalar "$sql")" = "$want" ]; then return 0; fi
    sleep 0.2
  done
  log "ERROR: 0042 concurrency FAILED — timed out waiting for ${what} (wanted ${want})"
  log '       This is what a MISSING lock looks like: the racers never blocked.'
  pol42c_scalar "select application_name || ' | ' || state || ' | ' || coalesce(wait_event_type,'-')
                   from pg_stat_activity where application_name like 'pol42c-%'"
  return 1
}

# $1 = phase (admission|capacity), $2 = fixture tag, $3 = engagement count,
# $4 = racer count, $5 = blocker target (engagement|advisory), $6 = instant
pol42c_race_phase() {
  local phase="$1" tag="$2" count="$3" racers="$4" target="$5" ts="$6"
  local blocker_sql ok refused eng i

  log "0042: Seeding ${count} eligible engagement(s) for the ${phase} race..."
  docker exec -i "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
    -v "tag=${tag}" -v "count=${count}" -v "ts=${ts}" \
    < app/supabase/tests/phone_admission_concurrency_setup.sql

  case "$target" in
    engagement)
      eng="$(pol42c_scalar "select engagement_id from _phone_race.fixtures
                             where tag = '${tag}' and idx = 1")"
      blocker_sql="select id from screening_v2.phone_engagements where id = '${eng}'::uuid for update;"
      ;;
    advisory)
      blocker_sql="select pg_advisory_xact_lock(hashtext('phone_admission'));"
      ;;
    *)
      log "ERROR: 0042 concurrency: unknown blocker target ${target}"; return 1 ;;
  esac

  POL42C_FIFO="$(mktemp -u)"
  mkfifo "$POL42C_FIFO"
  POL42C_OUT="$(mktemp)"

  docker exec -i -e PGAPPNAME=pol42c-blocker "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -v ON_ERROR_STOP=1 < "$POL42C_FIFO" \
    > /dev/null 2>&1 &
  exec 8>"$POL42C_FIFO"
  printf 'begin;\n%s\n' "$blocker_sql" >&8

  pol42c_wait_until "the ${phase} blocker to hold its lock" \
    "select count(*) from pg_stat_activity
      where application_name = 'pol42c-blocker' and state = 'idle in transaction'" '1'

  log "0042: Blocker holds the ${phase} lock — launching ${racers} admission sessions..."
  for i in $(seq 1 "$racers"); do
    eng="$(pol42c_scalar "select engagement_id from _phone_race.fixtures
                           where tag = '${tag}' and idx = $(( count == 1 ? 1 : i ))")"
    docker exec -e "PGAPPNAME=pol42c-racer-${i}" "$SUPABASE_DB_CONTAINER" \
      psql -U postgres -d postgres -t -A -c \
      "select screening_v2.admit_phone_attempt('${eng}'::uuid, 'initial',
                'pol42c-${i}', 60, '${ts}'::timestamptz)->>'status'" \
      >> "$POL42C_OUT" 2>&1 &
  done

  # THE PROOF.
  pol42c_wait_until "all ${racers} admission sessions to BLOCK on the ${phase} lock" \
    "select count(*) from pg_stat_activity
      where application_name like 'pol42c-racer-%' and wait_event_type = 'Lock'" "${racers}"
  log "0042: All ${racers} sessions are blocked — releasing the blocker."

  printf 'commit;\n' >&8
  exec 8>&-
  wait

  ok="$(grep -c '^ok$' "$POL42C_OUT" || true)"
  case "$phase" in
    admission)
      refused="$(grep -cE '^(state_not_admissible|attempt_in_flight)$' "$POL42C_OUT" || true)"
      if [ "$ok" != '1' ] || [ "$refused" != '2' ]; then
        log "ERROR: 0042 ${phase} FAILED — expected 1 ok + 2 refusals, got ok=${ok} refused=${refused}"
        cat "$POL42C_OUT"; return 1
      fi
      ;;
    capacity)
      refused="$(grep -c '^at_capacity$' "$POL42C_OUT" || true)"
      if [ "$ok" != '10' ] || [ "$refused" != '1' ]; then
        log "ERROR: 0042 ${phase} FAILED — expected 10 ok + 1 at_capacity, got ok=${ok} at_capacity=${refused}"
        cat "$POL42C_OUT"; return 1
      fi
      ;;
  esac

  log "0042: ${phase} — statuses correct. Asserting the durable consequences..."
  docker exec -i "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
    -v "tag=${tag}" -v "mode=${phase}" -v "ts=${ts}" \
    < app/supabase/tests/phone_admission_concurrency_assert.sql

  pol42c_cleanup
  POL42C_FIFO=''
  POL42C_OUT=''
  log "0042: PASS — ${phase}."
}

pol42c_race_phase 'admission' 'pol42c-adm' 1  3  'engagement' "$POL42C_TS_ADMISSION"
pol42c_race_phase 'capacity'  'pol42c-cap' 11 11 'advisory'   "$POL42C_TS_CAPACITY"

# ── Lock-order / deadlock phase ─────────────────────────────────────
# Eight sessions running a MIXED workload — admit, apply, reclaim — over
# a shared engagement set, each under `deadlock_timeout='50ms'`.
#
# A phase built only from concurrent `admit_phone_attempt` calls would be
# theatre: the advisory lock is that function's first statement, so they
# serialise completely and could not deadlock however the row locks were
# ordered. The cycles that are actually plausible run BETWEEN the
# functions, and in particular between the sweeper (which touches other
# sessions' engagements and attempts) and an admission holding an
# engagement while waiting on the one-live index. Invert the sweeper's
# two locks and this phase turns red with a 40P01; that inversion is a
# recorded mutation control.
#
# 0199 closes an engagement at its 4th cold admission, and a reclaimed attempt
# counts as a dial. This phase admits each engagement ten times on purpose, so
# the limit is switched off here and its own definition is restored after the
# assert: shortening the workers instead would weaken the contention.
PHONE_DIAL_LIMIT_DEF="$(docker exec "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 -t -A \
  -c "select pg_get_functiondef('screening_v2.phone_max_dials_per_cycle()'::regprocedure)")"
case "$PHONE_DIAL_LIMIT_DEF" in
  *'select 3'*) ;;
  *) log 'ERROR: 0199 phone_max_dials_per_cycle() could not be saved before the lock-order phase.'; exit 1 ;;
esac
docker exec "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q \
  -c "create or replace function screening_v2.phone_max_dials_per_cycle() returns integer language sql immutable set search_path to 'pg_catalog' as 'select null::integer'"

log '0042: Seeding eight engagements for the lock-order / deadlock phase...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -v 'tag=pol42c-lock' -v 'count=8' -v "ts=${POL42C_TS_LOCKORDER}" \
  < app/supabase/tests/phone_admission_concurrency_setup.sql

POL42C_OUT="$(mktemp)"
for i in $(seq 1 8); do
  docker exec -i -e "PGAPPNAME=pol42c-lock-${i}" "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -t -A \
    -v "idx=${i}" -v 'tag=pol42c-lock' -v 'count=8' -v "ts=${POL42C_TS_LOCKORDER}" \
    < app/supabase/tests/phone_lock_order_worker.sql \
    >> "$POL42C_OUT" 2>&1 &
done
wait

if grep -qiE 'deadlock detected|40P01' "$POL42C_OUT"; then
  log 'ERROR: 0042 lock-order FAILED — a deadlock formed between admit, apply and reclaim.'
  log '       This is a lock-ORDER defect, not a load problem: some pair of these'
  log '       functions takes the engagement and the attempt in opposite orders.'
  cat "$POL42C_OUT"; exit 1
fi
if [ "$(grep -c 'completed 10 mixed iterations' "$POL42C_OUT" || true)" != '8' ]; then
  log 'ERROR: 0042 lock-order FAILED — not every worker finished its ten iterations.'
  cat "$POL42C_OUT"; exit 1
fi
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -v 'tag=pol42c-lock' -v 'mode=lock_order' -v "ts=${POL42C_TS_LOCKORDER}" \
  < app/supabase/tests/phone_admission_concurrency_assert.sql
# Put the 0199 limit back, and prove it, before anything else runs.
docker exec "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q -c "$PHONE_DIAL_LIMIT_DEF"
if [ "$(docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -t -A \
  -c 'select screening_v2.phone_max_dials_per_cycle()')" != '3' ]; then
  log 'ERROR: 0199 dial limit was not restored after the lock-order phase.'; exit 1
fi
pol42c_cleanup
POL42C_OUT=''
log '0042: PASS — lock_order: eight concurrent admit/apply/reclaim workers, zero deadlocks.'

# The race schema is scratch state for this section only; the TST-15
# rehearsal below re-creates the database from scratch anyway.
docker exec "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -q -c 'drop schema if exists _phone_race cascade' >/dev/null

# ===================================================================
# P8B: Canary-0 — the no-PSTN rehearsal of the phone screening lane.
#
# Ten scenarios against THIS database, driven entirely by synthetic ingress
# events. It is the only gate that executes the phone state machine end to
# end; the vitest tier reads migration TEXT and structurally cannot see a
# resolution that is dead code while reporting itself healthy (0045 records
# exactly that defect, and that a real-Postgres test is what caught it).
#
# It runs HERE, before the TST-15 restore rehearsal below, because that
# rehearsal resets the database twice. Canary-0 installs its own schema and
# removes it again, so it leaves this database as it found it.
#
# The runner exits non-zero on a failed scenario, an unparseable verdict
# line, an invalid manifest, a non-zero network-call count, or a trap
# positive control that did not fire. `set -e` is on; a failure stops CI.
# ===================================================================
log 'P8B: Running Canary-0 (no-PSTN phone screening rehearsal)...'
PHONE_CANARY_MANIFEST="$(mktemp)"
node scripts/phone-canary/canary0.mjs \
  --container "$SUPABASE_DB_CONTAINER" \
  --out "$PHONE_CANARY_MANIFEST"
log "P8B: Canary-0 manifest written ($(wc -c < "$PHONE_CANARY_MANIFEST") bytes, sanitized)."
rm -f "$PHONE_CANARY_MANIFEST"
log 'P8B: PASS — Canary-0 rehearsed every phone outcome with zero network egress.'

log 'Verifying custom-schema anon denial through PostgREST...'
ANON_KEY="$(supabase_cli status -o env 2>/dev/null \
  | sed -n 's/^ANON_KEY="\(.*\)"$/\1/p' | head -1)"
if [ -z "$ANON_KEY" ]; then
  log 'ERROR: Could not read the ephemeral local anon key.'
  exit 1
fi

HTTP_CODE="$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  --header "apikey: ${ANON_KEY}" \
  --header 'Accept-Profile: screening_v2' \
  'http://127.0.0.1:54321/rest/v1/candidates?select=id&limit=1')"
case "$HTTP_CODE" in
  401|403) log "Anon access denied as expected (HTTP ${HTTP_CODE})." ;;
  *)
    log "ERROR: Expected custom-schema anon denial, received HTTP ${HTTP_CODE}."
    exit 1
    ;;
  esac

# ===================================================================
# Ashby 0106: real local runtime acceptance + actual rollout execution.
# The caller (CI or the local voice-validation wrapper) owns the shared
# /tmp/incident-supabase-test.lock mkdir lock; this script deliberately does
# not acquire it, avoiding a nested-lock deadlock.
# ===================================================================
SERVICE_KEY="$(supabase_cli status -o env 2>/dev/null \
  | sed -n 's/^SERVICE_ROLE_KEY="\(.*\)"$/\1/p' | head -1)"
[ -n "$SERVICE_KEY" ] || { log 'ERROR: Could not read the ephemeral local service-role key.'; exit 1; }
log '0106: Installing existing API dev dependencies (npm ci; no package changes)...'
npm ci --prefix app/api >/dev/null
log '0106: Running real reconciliation/webhook acceptance harness (no workers/provider calls)...'
SUPABASE_URL='http://127.0.0.1:54321' SUPABASE_SERVICE_ROLE_KEY="$SERVICE_KEY" \
  npx --prefix app/api --no-install tsx app/api/scripts/ashby-0106-acceptance.ts

log '0106: Reapplying actual migration in rollback transaction against simulated pre-0106 enabled row...'
docker cp app/supabase/migrations/0106_ashby_activation_fence_and_snapshot_import.sql "$SUPABASE_DB_CONTAINER:/tmp/0106_ashby_activation_fence_and_snapshot_import.sql"
docker cp app/supabase/tests/ashby_activation_rollout.sql "$SUPABASE_DB_CONTAINER:/tmp/ashby_activation_rollout.sql"
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -v migration_file=/tmp/0106_ashby_activation_fence_and_snapshot_import.sql \
  -f /tmp/ashby_activation_rollout.sql
log '0106: PASS — actual migration reapplication fenced an old enabled row at rollout time; fixture rolled back.'

log '0109: Executing mapping archive rules (refuse enabled, keep history, frozen, re-add creates a new row)...'
docker cp app/supabase/tests/ashby_mapping_archive.sql "$SUPABASE_DB_CONTAINER:/tmp/ashby_mapping_archive.sql"
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -f /tmp/ashby_mapping_archive.sql
log '0109: PASS — archive kept history on the frozen row, re-add created a new live row, uniqueness held over live rows; fixture rolled back.'

log '0110: Executing phone halt reason precedence (escalate to the most restrictive reason, never downgrade, keep the original instant)...'
docker cp app/supabase/tests/phone_halt_precedence.sql "$SUPABASE_DB_CONTAINER:/tmp/phone_halt_precedence.sql"
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -f /tmp/phone_halt_precedence.sql
log '0110: PASS — every ordered reason pair resolved to the stronger reason, the halt instant held, the owner-test gate refused an escalated halt; fixture rolled back.'

# ===================================================================
# GOV-06: First explicit seed re-apply (seed already applied by db reset
# via config.toml), then full rerun to prove idempotency, then SQL tests
# ===================================================================
log 'GOV-06: Applying seed on top of auto-applied seed (idempotency proof)...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/seed.sql
# The seed was ALREADY applied by supabase db reset (due to config.toml
# seed.sql_paths).  This explicit apply with ON CONFLICT DO NOTHING
# must not change cardinality.  We label this as the explicit baseline.

log 'GOV-06: Recording manifest-scoped canonical digest...'
declare -A BEFORE
for TABLE in roles resumes candidates call_sessions transcript_turns assessments consent_records; do
  # Count only GOV-06 namespace rows, not total table count (tolerates unrelated fixtures)
  BEFORE["$TABLE"]="$(docker exec "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -t -A \
    -c "select count(*) from screening_v2.${TABLE} where id >= '60000000-0000-4000-a000-000000000001'")"
done

log 'GOV-06: Re-running seed (idempotent test)...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/seed.sql

log 'GOV-06: Verifying cardinality unchanged after rerun...'
FAILED=0
for TABLE in roles resumes candidates call_sessions transcript_turns assessments consent_records; do
  COUNT="$(docker exec "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -t -A \
    -c "select count(*) from screening_v2.${TABLE} where id >= '60000000-0000-4000-a000-000000000001'")"
  if [ "$COUNT" != "${BEFORE[$TABLE]}" ]; then
    log "FAIL: ${TABLE} cardinality changed from ${BEFORE[$TABLE]} to ${COUNT}"
    FAILED=1
  else
    log "PASS: ${TABLE} cardinality stable at ${COUNT}"
  fi
done
if [ "$FAILED" = "1" ]; then
  log 'GOV-06: SEED RERUN TEST FAILED — seed is not idempotent'
  exit 1
fi
log 'GOV-06: Seed rerun test passed — idempotent'

log 'GOV-06: Running synthetic seed SQL integration tests...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/synthetic_seed_tests.sql 2>&1 | tee -a "$RESULTS_FILE"

if grep -Eq '[[:space:]]FAIL([[:space:]]|$)' "$RESULTS_FILE"; then
  log 'ERROR: Synthetic seed SQL tests reported a failure.'
  exit 1
fi
log 'GOV-06: Synthetic seed SQL integration tests passed.'

# =====================================================================
# 0072 partial-finalize — a candidate disconnect must ALWAYS yield a
# scored partial + a finalizable recording. Seeds a stranded-disconnected
# phone session (attempt terminal, ended past the grace) plus a control
# still within grace, then proves finalize_phone_partial_sessions selects
# only the stranded one, drives it to completed/conversation_complete
# (the transition the 0038 recording trigger fires on), reports the right
# coverage/disconnect_reason, and is idempotent. Assertions RAISE on any
# violation, so ON_ERROR_STOP makes psql exit non-zero → harness fails.
# =====================================================================
log '0072: partial-finalize — seeding stranded + control fixture...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_partial_finalize_setup.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0072 partial-finalize setup failed.'
  exit 1
fi
log '0072: partial-finalize — asserting selection / transition / coverage / idempotency...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_partial_finalize_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0072 partial-finalize assertions FAILED.'
  exit 1
fi
log '0072: PASS — partial-finalize selects the stranded disconnect, drives it completed, leaves the control, idempotent.'

# =====================================================================
# 0083 daily-cap infra-defer — the per-IST-day narrowing must discriminate
# by abandon_reason, not by state='abandoned' alone. Seeds THREE same-day
# eligible engagements each with a prior `initial` attempt differing only in
# terminal shape: (A) abandoned+infra_deferred (EXCLUDED, redialable same
# day), (B) abandoned+abandon_reason NULL (reclaim residue — day stays
# charged), (C) ended (real call — day stays charged). Proves A re-admits on
# BOTH the narrowed index and admit's two daily pre-checks (insert accepted,
# admit='ok'), while B and C are refused 'daily_attempt_exists'. Assertions
# RAISE on any violation, so ON_ERROR_STOP makes psql exit non-zero → harness
# fails.
# =====================================================================
log '0083: daily-cap infra-defer — seeding A(infra)/B(reclaim)/C(ended) same-day fixture...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_daily_cap_infra_defer_setup.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0083 daily-cap infra-defer setup failed.'
  exit 1
fi
log '0083: daily-cap infra-defer — asserting index + pre-check narrowing (A re-admits, B/C stay charged)...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_daily_cap_infra_defer_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0083 daily-cap infra-defer assertions FAILED.'
  exit 1
fi
log '0083: PASS — infra_deferred prior attempt frees the same-day redial (index + pre-check), reclaim-NULL and ended both hold the day.'

# =====================================================================
# 0094 — the FLEET daily cap and the suppression write path.
#
# The cap is what lets PHONE_DIAL_SCOPE=pipeline retire the hand-maintained
# PHONE_DIAL_ALLOWLIST without giving up a bound on how many DISTINCT people a
# bug could ring: phone_max_concurrent() bounds simultaneity, not volume. The
# suppression RPCs are the write path phone_suppressions never had — it has
# been READ by admit_phone_attempt since 0042 with nothing able to write it, so
# under `pipeline` it is the only do-not-call mechanism there is.
#
# The vitest suites mock Supabase, so nothing else executes either. Seeds four
# eligible engagements on an IST date NO OTHER SUITE USES (2026-09-05; the 0083
# and concurrency fixtures both sit on 2026-09-06), because the cap is
# fleet-wide and would otherwise be perturbed by their rows. Proves the cap
# fires at the boundary, refuses WITHOUT writing an attempt or moving the
# engagement, excludes `reconnect` and infra-deferred rows, and that
# suppression add/read/release round-trips and actually reaches admission.
# Assertions RAISE, so ON_ERROR_STOP makes psql exit non-zero → harness fails.
# =====================================================================
log '0094: fleet cap + suppression — seeding four same-day eligible engagements...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_dial_scope_fleet_cap_setup.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0094 fleet-cap/suppression setup failed.'
  exit 1
fi
log '0094: fleet cap + suppression — asserting the cap boundary and the do-not-call round trip...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_dial_scope_fleet_cap_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0094 fleet-cap/suppression assertions FAILED.'
  exit 1
fi
log '0094: PASS — fleet daily cap refuses at the boundary without writing; reconnect and infra-defer excluded; suppression reaches admission and releases cleanly.'

# =====================================================================
# 0096 — a connected call is not a dead leg, and an orphan session is not
#        invisible.
#
# RCA 2026-09-10. `reclaim_phone_attempt_leases` had ZERO grace and no
# liveness check, and `'human'` — a consented, TALKING candidate — sat in the
# same IN-list as a leg that never rang. The reap does not hang up: the
# candidate keeps talking to a bot whose attempt is already `abandoned` and
# whose engagement has been rolled back, and whatever that leg scores is then
# ignored. Two live conversations were lost that way, silently.
#
# The second half is the session NOTHING could see. `ensureSession` writes the
# `call_sessions` row BEFORE admission runs, so every refused dial strands a
# `waiting` session with no attempt — invisible to the partial-finalize sweep
# (it INNER-joins attempts), to the lease reaper (it scans attempts) and to
# the terminal-lease lister (it needs a terminal session). One was then adopted
# by a later dial, claimed a worker lease, and held HALF the phone pool for
# four days.
#
# Both halves are predicates over real rows, and the vitest suites match these
# migrations as TEXT — nothing there can tell a correct predicate from one that
# compiles and selects the wrong set. Assertions RAISE, so ON_ERROR_STOP makes
# psql exit non-zero → harness fails.
# =====================================================================
log '0096: live-call protection — seeding three lease-expired legs and four waiting sessions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_live_call_protection_setup.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0096 live-call-protection setup failed.'
  exit 1
fi
log '0096: live-call protection — asserting the answered grace and the orphan sweep...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_live_call_protection_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0096 live-call-protection assertions FAILED.'
  exit 1
fi
log '0096: PASS — a connected call inside the grace is spared and one past it is not; a never-answered leg gets no grace; the orphan session is expired/idle_timeout while young, dialled and engaged rows are untouched.'

# =====================================================================
# 0115/0116/0118 R1 foundation — runs only after this script's `db reset` has
# applied the complete production migration chain. The helper deliberately
# reuses this local Supabase database; it does not build permissive stubs.
# =====================================================================
log '0115/0116/0118: R1 full-chain admission, privacy, Ashby, capacity and durable worker-host assertions...'
# SUPABASE_DB_CONTAINER is readonly in this script, so a `VAR=value cmd` prefix
# is rejected; `env` passes it to the child process instead.
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-r1-foundation.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0115/0116/0118 R1 full-chain assertions FAILED.'
  exit 1
fi
log '0115/0116/0118: PASS — R1 assertions ran against migrations 0001..0118 in supabase-check.'

# =====================================================================
# 0122 R1 scorer — status CAS, 24 h pending reject, override monitor, attach
# idempotency and the R1-aware funnel views, against the complete chain.
# =====================================================================
log '0122: R1 scorer status-effect, override-monitor and funnel-view assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-r1-scorer.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0122 R1 scorer assertions FAILED.'
  exit 1
fi
log '0122: PASS — R1 scorer assertions ran against migrations 0001..0122 in supabase-check.'

# =====================================================================
# 0127 R1 recordings: constraints, finalize/erase/purge triggers, recording_mode, privileges (set -e + pipefail).
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-r1-recordings.sh 2>&1 | tee -a "$RESULTS_FILE"

# =====================================================================
# 0140 business impact (M031 S5) — the read model's numbers and the list's
# visibility on the complete chain, in one rolled-back transaction.
# =====================================================================
log '0140: business-impact view, summary, candidate list and switch assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-ashby-impact.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0140 business-impact assertions FAILED.'
  exit 1
fi
log '0140: PASS — business-impact assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0142 R1 over Google Meet (M034 S02) — bookings, receipts, the round
# channel and HR-attested consent on the complete chain, in one
# rolled-back transaction.
# =====================================================================
log '0142: R1 Meet booking, receipt, channel, consent and privilege assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-r1-meet.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0142 R1 Meet assertions FAILED.'
  exit 1
fi
log '0142: PASS — R1 Meet assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0143 R1 public Meet bookings (M035 S01) — source and the nullable
# Ashby ids, the public columns, the reasons, the throttle table and the
# terminal / purge triggers on the complete chain, in one rolled-back
# transaction.
# =====================================================================
log '0143: R1 public Meet booking, throttle, trigger and privilege assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-r1-meet-public.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0143 R1 public Meet assertions FAILED.'
  exit 1
fi
log '0143: PASS — R1 public Meet assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0144 R1 over Google Meet public booking (M035 S12) — the on-the-spot
# Ashby import, its local lookup and the intake fences (resume
# ingestion, the profile claim, the phone lane, the impact view) on the
# complete chain, in one rolled-back transaction.
# =====================================================================
log '0144: R1 Meet public import, local lookup, intake fence, profile claim and impact assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-r1-meet-public-import.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0144 R1 Meet public import assertions FAILED.'
  exit 1
fi
log '0144: PASS — R1 Meet public import assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# M035 public booking rehearsal (after 0153) — the whole public booking
# path with the real functions only, in the API's order, for an AI
# Interview mapping, a screening mapping, a done R1 elsewhere and a
# 60-record pool, in one rolled-back transaction.
# =====================================================================
log 'M035: R1 Meet public booking rehearsal...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-r1-meet-public-rehearsal.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: M035 R1 Meet public booking rehearsal FAILED.'
  exit 1
fi
log 'M035: PASS — R1 Meet public booking rehearsal ran against the complete migration chain in supabase-check.'

# =====================================================================
# M045 S1: Ashby reconcile recovery (migration *_ashby_reconcile_recovery):
# receipt states against the receipt RPC's own re-drive decision, the
# blocked back-off, the token-resync loop guard and the stall episode.
# One rolled-back transaction.
# =====================================================================
log 'M045 S1: Ashby reconcile recovery assertions...'
docker cp app/supabase/tests/ashby_reconcile_recovery_assert.sql "$SUPABASE_DB_CONTAINER:/tmp/ashby_reconcile_recovery_assert.sql"
docker exec "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -f /tmp/ashby_reconcile_recovery_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: M045 S1 Ashby reconcile recovery assertions FAILED.'
  exit 1
fi
log 'M045 S1: PASS — Ashby reconcile recovery assertions ran against the complete migration chain in supabase-check.'
# 0181 (M045 S2): the reap's and the open-backfill checks' partial
# indexes — the plans read them and the real functions return the same
# results with and without them, in one rolled-back transaction.
# =====================================================================
log '0181: job_queue reap and Ashby open-backfill index assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-m045-indexes.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0181 index assertions FAILED.'
  exit 1
fi
log '0181: PASS — index assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0182 (M045 S7): staff_access_check, the read-only twin of the per-request
# access check — state by state against resolve_allowlist_access on the real
# auth schema and grants (one rolled-back transaction), then two real sessions:
# it answers while another transaction holds FOR UPDATE on the allowlist row,
# where resolve_allowlist_access waits and times out. Its committed fixture is
# deleted again before the partner suite runs.
# =====================================================================
log '0182: staff_access_check state matrix, grants and two-session lock proof...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-staff-access-check.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0182 staff_access_check assertions FAILED.'
  exit 1
fi
log '0182: PASS — staff_access_check assertions ran against the complete migration chain in supabase-check.'
# 0192 (M045 S4): work_probe, the one read-only "is there work?" question —
# key by key against the real claims and sweeps in every fixture state (probe
# false => the claim finds nothing and changes nothing), read-only, and no
# sequential scan of the big tables, in one rolled-back transaction.
# =====================================================================
log '0192: work probe parity, read-only and plan assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-m045-work-probe.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0192 work probe assertions FAILED.'
  exit 1
fi
log '0192: PASS — work probe assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0183 (M045 rubric filter): the read-only scorecard functions behind the
# Candidates rubric filter — exact mapping within each assessment's own
# scorecard version, null for every unratable row, service_role-only grants.
# One rolled-back transaction.
# =====================================================================
log '0183: rubric filter function assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-rubric-filter.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0183 rubric filter assertions FAILED.'
  exit 1
fi
log '0183: PASS — rubric filter assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0188 Candidates list read model (M045 S9) — posture, backfill, dirty
# triggers, claim / apply / release, burst, cube, drift and search on the
# complete chain (one rolled-back transaction), then the two-session claim
# check, whose fixture it removes itself.
# =====================================================================
log '0188: Candidates list read model assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-candidate-list-facts.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0188 Candidates list read model assertions FAILED.'
  exit 1
fi
log '0188: PASS — Candidates list read model assertions ran against the complete migration chain in supabase-check.'
# 0191 (M045 S10): the server-side Candidates list reads — every case of
# the Candidates page's own oracle (rows, counts, the review walk), every
# row field, keyset, bounds, privacy, the pick, the Dashboard summary and
# the plans on 30,000 rows, in one rolled-back transaction.
# =====================================================================
log '0191: server-side Candidates list read assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-candidate-list-reads.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0191 server-side Candidates list read assertions FAILED.'
  exit 1
fi
log '0191: PASS — server-side Candidates list read assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0184 (M045 S6): refresh_funnel_rollup_diff — value-for-value parity
# with refresh_funnel_rollup, and no row written (heartbeat included)
# when nothing changed, in one rolled-back transaction.
# =====================================================================
log '0184: funnel roll-up diff assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-m045-funnel-diff.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0184 funnel roll-up diff assertions FAILED.'
  exit 1
fi
log '0184: PASS — funnel roll-up diff assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0185 (M045 S13): the R1 queue's page index, the R1 search function
# (every view, both review-mark paths, the name match) and the word-count
# function (the TypeScript split rule) — in one rolled-back transaction.
# =====================================================================
log '0185: R1 queue index, R1 search and word-count assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-m045-r1-reads.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0185 R1 reads assertions FAILED.'
  exit 1
fi
log '0185: PASS — R1 reads assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0186 (M045 S5a): the phone due gate against phone_backlog, and the
# dialable due read against admit_phone_attempt refusal by refusal, in
# one rolled-back transaction.
# =====================================================================
log '0186: phone due gate and dialable due read assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-m045-phone-due.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0186 phone due assertions FAILED.'
  exit 1
fi
log '0186: PASS — phone due assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0190 Business impact read model (M045 S12) — posture, coverage from the
# view's own dependencies, v2 = v1 parity over every page parameter, marks,
# repair, refresh and back-off in one rolled-back transaction, then three
# two-session properties (held mark, writer never waits, busy refresh).
# =====================================================================
log '0190: Business impact read model assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-impact-application-facts.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0190 Business impact read model assertions FAILED.'
  exit 1
fi
log '0190: PASS — Business impact read model assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0194 (M045 S10b): the rubric filter on the server-side Candidates list —
# the stored rubric column and its writes, the re-scored assessment that
# is never taken for an unchanged one, the ticks' bounds, the Rubric
# group, and a scorecard edit read at once with no refresher pass, in one
# rolled-back transaction. (The page oracle's rubric cases run in the 0191
# suite above, which this migration's functions answer.)
# =====================================================================
log '0194: server-side Candidates list rubric assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-candidate-list-rubric.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0194 server-side Candidates list rubric assertions FAILED.'
  exit 1
fi
log '0194: PASS — server-side Candidates list rubric assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0193 (M045 S5b): the phone part of the work probe — key by key against
# the real phone sweeps, the lease reclaim and the appointment expiry in
# every fixture state (probe false => the function finds nothing and
# changes nothing), the sweep-lease release, read-only, and no sequential
# scan of the phone tables, in one rolled-back transaction.
# =====================================================================
log '0193: phone work probe parity, release and plan assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-m045-phone-probe.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0193 phone work probe assertions FAILED.'
  exit 1
fi
log '0193: PASS — phone work probe assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0196 (M047 S2): the Ask Hiku tables — posture, every CHECK, every
# uniqueness invariant, the message sequence, the queue and slot claim,
# single-use confirmation and expiry, per-IST-day budgets, in one
# rolled-back transaction; then real parallel sessions racing the slot
# claim (global and per-user limits) and the one-open-window index, with
# committed fixtures the script deletes again.
# =====================================================================
log '0196: Ask Hiku tables assertions and parallel slot / window races...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-hiku-tables.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0196 Ask Hiku tables assertions FAILED.'
  exit 1
fi
log '0196: PASS — Ask Hiku tables assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0198: the TA decision on the Candidates list — the rule (archived at
# any stage is TA rejected, hired or past the job's Hello Christy stage is
# TA accepted, any other tracked application TA pending, an uncovered one
# untracked), the query's `ta`, apply_v3 and the column's checks, the
# progress table's dirty marks and source stamp, and the TA filter and
# TA group of the server-side reads, in one rolled-back transaction.
# =====================================================================
log '0198: TA decision assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-candidate-ta-decision.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0198 TA decision assertions FAILED.'
  exit 1
fi

log '0207: candidate status group assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-candidate-list-groups.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0207 candidate status group assertions FAILED.'
  exit 1
fi
log '0198: PASS — TA decision assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0201 (M047 reads): Ask Hiku's read-only database access — the
# hiku_reader role, the hiku_read views and their privileges, the query
# function's posture and its own statement check, read-only below it,
# decision-use block suppression and the row / size caps, in one
# rolled-back transaction; then the 5 s timeout stopping a running
# query, in SQL and through PostgREST (committed fixtures, deleted again).
# =====================================================================
log '0201: Ask Hiku read access assertions and the timeout proof...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" HIKU_READ_SERVICE_KEY="$SERVICE_KEY" HIKU_READ_ANON_KEY="$ANON_KEY" \
  bash scripts/test-hiku-read.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0201 Ask Hiku read access assertions FAILED.'
  exit 1
fi
log '0201: PASS — Ask Hiku read access assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0202 (M047 slice M): Ask Hiku's hiring memory and "My Hiku agents" —
# posture, every CHECK, one name per owner, the limits, the frozen
# owner and the chat-agent guard in one rolled-back transaction; then
# the 200 / 50 limits under real parallel sessions (committed fixtures,
# deleted again).
# =====================================================================
log '0202: Ask Hiku memory and agents assertions and the parallel limits...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-hiku-mine.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0202 Ask Hiku memory and agents assertions FAILED.'
  exit 1
fi
log '0202: PASS — Ask Hiku memory and agents assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0203 (M047 R71): the Ask Hiku change log — posture, checks, append
# only (complete once, settle once, never delete) and the candidate
# erasure, in one rolled-back transaction.
# =====================================================================
log '0203: Ask Hiku change log assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-hiku-change-log.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0203 Ask Hiku change log assertions FAILED.'
  exit 1
fi
log '0203: PASS — Ask Hiku change log assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0204: the thin-call scorecard backfill's read-only list (request 2A) —
# service_role only, the rule and each of its exclusions, the scope, the
# order (paused first, then oldest) and the limit, in one rolled-back
# transaction.
# =====================================================================
log '0204: thin-call scorecard backfill assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-ashby-thin-scorecard-backfill.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0204 thin-call scorecard backfill assertions FAILED.'
  exit 1
fi
log '0204: PASS — thin-call scorecard backfill assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0205: the TA feedback store for bot calibration — posture, coverage
# (a succeeded Christy scorecard and 0198's fences), the canary cap as a
# total, the lease, gone marking after a complete read only, change
# detection, notes per HIKU candidate, private notes, erasure and purge,
# in one rolled-back transaction.
# =====================================================================
log '0205: TA feedback store assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-ashby-ta-feedback.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0205 TA feedback store assertions FAILED.'
  exit 1
fi
log '0205: PASS — TA feedback store assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0206: the Calibration page reads — the agreement mapping (withdrawn is
# never a TA reject), the population and its fences, the owner's scope,
# the filters, list rows without TA free text, facets, the detail and the
# candidate card, in one rolled-back transaction.
# =====================================================================
log '0206: Calibration reads assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-calibration-reads.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0206 Calibration reads assertions FAILED.'
  exit 1
fi
log '0206: PASS — Calibration reads assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0212: one person on a new job — posture; the tag rule (another job
# supersedes the old result at once, the same job once admitted or blocked by
# routing); the enqueue and the tag backfill list; the duplicate hold only on
# the same Ashby job, with admit's line guards unchanged; the hold-release list
# and 0114's release. One rolled-back transaction.
# =====================================================================
log '0212: Christy tag on a newer application assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-ashby-tag-new-application.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0212 Christy tag on a newer application assertions FAILED.'
  exit 1
fi
log '0212: PASS — Christy tag on a newer application assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0215: Christy reads up to 1,500 characters of the job description
# (PHONE_JD_MAX_CHARS). A 2,000+ character JD comes back as exactly its first
# 1,500 characters, a 556-character one unchanged. One rolled-back transaction.
# =====================================================================
log '0215: phone job description cut (1,500 characters) assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_jd_1500_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0215 phone job description cut assertions FAILED.'
  exit 1
fi
log '0215: PASS — get_phone_assessment_state keeps 1,500 characters of the job description.'

# =====================================================================
# 0220: Ask Hiku stored CLI sessions (calibration slice 2): posture, checks,
# the chat-delete cascade, a candidate's erasure and the 30-day idle sweep.
# One rolled-back transaction.
# =====================================================================
log '0220: Ask Hiku stored sessions assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/hiku_sessions_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0220 Ask Hiku stored sessions assertions FAILED.'
  exit 1
fi
log '0220: PASS — sessions are service-role only, follow the chat, and go with a candidate erasure or 30 idle days.'

# =====================================================================
# 0241: Ask Hiku pasted pictures: posture, checks, the chat-delete cascade and
# the erase-all function a candidate erasure calls. One rolled-back transaction.
# =====================================================================
log '0241: Ask Hiku pasted pictures assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/hiku_pictures_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0241 Ask Hiku pasted pictures assertions FAILED.'
  exit 1
fi
log '0241: PASS — pictures are service-role only, follow the chat, are size-checked, and all go with a candidate erasure.'

# =====================================================================
# 0228: candidate buckets that fill themselves - posture, the rule, people worked out at read time, rolling
# presets, the owner's scope now (paused, stale), hand edits refused, the id reader equal to the page,
# masking, notifications without evaluation, limits, kind fixed and erasure, in one rolled-back transaction.
# =====================================================================
log '0228: candidate buckets that fill themselves assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-candidate-buckets-auto.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0228 candidate buckets that fill themselves assertions FAILED.'
  exit 1
fi
log '0228: PASS - buckets that fill themselves ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0225: candidate buckets - posture, the one 404 for everybody without access, sharing by the
# confirmed login email, the chat, notifications, limits, move, scope, audit and erasure in one
# rolled-back transaction, then two real sessions (an unshare that races a post, two simultaneous
# posts). Its fixture is committed for the race and always deleted again.
# =====================================================================
log '0225: candidate buckets assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-candidate-buckets.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0225 candidate buckets assertions FAILED.'
  exit 1
fi
log '0225: PASS - candidate buckets assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0227: a bucket as a Candidates filter - posture, the access rule, the same answers with no bucket, the bucket
# alone and with every other filter, the counts and the walk, one empty answer for a bucket the user cannot
# open, and the scope on top, in one rolled-back transaction.
# =====================================================================
log '0227: candidate bucket filter assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-candidate-bucket-filter.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0227 candidate bucket filter assertions FAILED.'
  exit 1
fi
log '0227: PASS - candidate bucket filter assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0244: the review priority of a TA-pending candidate - posture, the table's checks, the inputs (main and warm
# agents only, latest non-R1 assessment, never a partial set), the store (advisory lock, stale entries, supersede,
# left once, refused), the two-machine interleaving, and the list (the field, the priority filter's truth table,
# ta=pending unchanged, the old queries unchanged), in one rolled-back transaction.
# =====================================================================
log '0244: candidate TA priority assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-candidate-ta-priority.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0244 candidate TA priority assertions FAILED.'
  exit 1
fi
log '0244: PASS - candidate TA priority assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0245: the accent listening result of a TA-pending candidate - posture, the table's checks, the gates (TA
# pending only, the fence, opt-out on any leg, consent-bound ready legs only, at most six, the key), the inputs
# (truncated), the claim (compare-and-set, the due rules, three tries), the store (claim holder only, changed,
# a kept ok result, fixed lists, refused, gone) and erasure, in one rolled-back transaction.
# =====================================================================
log '0245: candidate accent scores assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-candidate-accent-scores.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0245 candidate accent scores assertions FAILED.'
  exit 1
fi
log '0245: PASS - candidate accent scores assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0262: nobody but the server executes a function of screening_v2 (four row-rule helpers excepted), a new
# function starts closed, and the three functions that empty a table run over the login of the API.
# =====================================================================
log '0262: closed rights and bounded deletes assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-closed-rights.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0262 closed rights and bounded deletes assertions FAILED.'
  exit 1
fi
log '0262: PASS - closed rights and bounded deletes assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0232: LiveKit Cloud usage meter - the SIP and WebRTC sums, the start-up seconds, the selfhost exclusion,
# live and abandoned attempts, the UTC month edge, the settings and livekit_target CHECKs, the posture and a
# re-apply, in one rolled-back transaction.
# =====================================================================
log '0232: LiveKit Cloud usage meter assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-livekit-usage.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0232 LiveKit Cloud usage meter assertions FAILED.'
  exit 1
fi
log '0232: PASS - LiveKit Cloud usage meter assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0240: interviewers read company-wide - the call_sessions read rule as each real database role (admin, viewer,
# interviewer, inactive, no role, an unknown role, anon, service_role) against the rule it replaced, what stays
# closed, and the automatic bucket's rule per role, in one rolled-back transaction.
# =====================================================================
log '0240: interviewers read company-wide assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-interviewer-company-wide.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0240 interviewers read company-wide assertions FAILED.'
  exit 1
fi
log '0240: PASS - interviewers read company-wide ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0250 (M064): the caller-number pool schema - phone_caller_lines, the dial stamp columns and CHECKs on
# phone_call_attempts, the phone_dial_rules knobs, phone_inbound_calls, the new functions and their posture.
# Self-contained, one rolled-back transaction.
# =====================================================================
log '0250: M064 caller-number pool schema assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/m064_0250_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0250 M064 caller-number pool schema assertions FAILED.'
  exit 1
fi
log '0250: PASS — the caller-number pool schema assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0251 (M064): the re-dial spread - the 10:00-19:59 IST slot per engagement and IST day, what it holds and
# never holds, list_phone_due with the switch off (the 0186 read exactly) and on, phone_retry_slot_held_ids.
# Self-contained, one rolled-back transaction.
# =====================================================================
log '0251: M064 re-dial spread (retry slot) assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/m064_slot_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0251 M064 re-dial spread (retry slot) assertions FAILED.'
  exit 1
fi
log '0251: PASS — the re-dial spread assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0252 (M064): the rejection rule - a decline within the ring threshold or a hang-up within the talk threshold
# marks the attempt; the first defers to tomorrow's opening, the second closes as rejected_twice; off = 0195.
# Self-contained, one rolled-back transaction.
# =====================================================================
log '0252: M064 rejection rule assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/m064_reject_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0252 M064 rejection rule assertions FAILED.'
  exit 1
fi
log '0252: PASS — the rejection rule assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0253 (M064): the call-back line - answer, digits (press 1 brings the call forward, press 9 then 9 stops
# calls), hang-up, retention and the call-back due read. Self-contained, one rolled-back transaction.
# =====================================================================
log '0253: M064 call-back line assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/m064_callback_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0253 M064 call-back line assertions FAILED.'
  exit 1
fi
log '0253: PASS — the call-back line assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# M064 independent assertions (written from the design alone, without the code): 0250 to 0253 criterion by
# criterion; failures are collected and raised once at the end. Self-contained, one rolled-back transaction.
# =====================================================================
log 'M064: M064 independent assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/m064_indep_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: M064 M064 independent assertions FAILED.'
  exit 1
fi
log 'M064: PASS — the independent 0250-0253 assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0254: the opt-out said before consent - an internal candidate.opt_out on an answered attempt of a dialing
# engagement is applied (opted_out, do-not-call row) with or without a consented-live session, and an answered
# opt-out no branch applies still writes the do-not-call row. Self-contained, one rolled-back transaction.
# ==============================================================

# =====================================================================
log '0254: opt-out before consent assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_optout_pre_consent_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0254 opt-out before consent assertions FAILED.'
  exit 1
fi
log '0254: PASS — the opt-out before consent assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0254 independent assertions (written from the described behaviour alone): the opt-out before and after
# consent, ignored events, every refusal, the later wishes, repeats, every other event against the 0252 body.
# Self-contained, one rolled-back transaction.
# =====================================================================
log '0254: independent opt-out assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_optout_indep_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0254 independent opt-out assertions FAILED.'
  exit 1
fi
log '0254: PASS — the independent opt-out assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0255: a put-back (no free call server) gives the booked slot back too - book, admit, put back, listed again
# after the wait, dialled, spent once; and when it must stay spent. Self-contained, one rolled-back transaction.
# =====================================================================
log '0255: put-back of a booked call assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/phone_put_back_slot_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0255 put-back of a booked call assertions FAILED.'
  exit 1
fi
log '0255: PASS — the put-back assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0256 (M065): a candidate calls in - with inbound off every outbound event gives the same answer and the same
# rows as without the new lines; who is calling, the decision, the admission, every way an inbound call can end,
# the counters and the sweeps. 0257: every request on such a screening, and a lost bot. Each with its rollback file.
# 0265, 0266: a time the caller asks for before the consent line, while our own wait still runs.
# Self-contained, one rolled-back transaction each.
# =====================================================================
log '0256, 0257, 0265 and 0266: inbound screening assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-m065-inbound.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0256 / 0257 / 0265 / 0266 inbound screening assertions FAILED.'
  exit 1
fi
log '0256, 0257, 0265 and 0266: PASS — the inbound screening assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0269: no call straight back after a hang-up in the interview - what follows on it, that no answer is lost, the
# calls they place, book or ask for, the end after three calls, do-not-call; and with the switch off the same
# answers and rows as without the new lines. On the fixtures of 0257, one rolled-back transaction.
# =====================================================================
log '0269: no call straight back, assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-m069-drop-rule.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0269 no call straight back assertions FAILED.'
  exit 1
fi
log '0269: PASS — the assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0270: "Sorry I missed you" after a missed booked call and "Looks like our call got cut off" after a hang-up in the
# interview: who gets which, once, who gets nothing, and what a press on the button does. On the fixtures of 0269,
# one rolled-back transaction.
# =====================================================================
log '0270: a message after a missed or cut-off call, assertions...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-whatsapp-call-followups.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0270 message after a missed or cut-off call assertions FAILED.'
  exit 1
fi
log '0270: PASS — the assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0256 (M065), independent assertions, written from the promise and not from the migration: scripted outbound
# calls compared line by line with a recording from 0254, do-not-call, the state table, who is screened, races
# and defaults. Self-contained, one rolled-back transaction.
# =====================================================================
log '0256: independent inbound screening assertions...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/m065_pr1a_indep_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0256 independent inbound screening assertions FAILED.'
  exit 1
fi
log '0256: PASS — the independent inbound screening assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0257 (M065), independent assertions, written from the promise and not from the migration: what a key, a tap,
# a booking, call-now or another round does on ordinary screenings (compared line by line with a recording from
# 0256) and on a screening that only an inbound call opened, the hang-up and the lost bot. Self-contained, one
# rolled-back transaction.
# =====================================================================
log '0257: independent assertions for requests after an inbound call...'
docker exec -i "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  < app/supabase/tests/m065_pr1b_indep_assert.sql 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0257 independent assertions FAILED.'
  exit 1
fi
log '0257: PASS — the independent assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0258 (M065): the inbound call server - who may claim the machine, how every stuck state heals by itself, the
# sweep, the pilot list; then the same with real separate sessions. Leaves its table empty.
# =====================================================================
log '0258: M065 inbound call server assertions and races...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-phone-inbound-server.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0258 inbound call server assertions FAILED.'
  exit 1
fi
log '0258: PASS - the inbound call server assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0257 (M065): two callbacks of one inbound call at the same moment, with two real sessions. Its rows are
# committed, so it runs after every suite that reads whole phone tables; the TST-15 reset below removes them.
# =====================================================================
log '0257: races on an inbound call...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-m065-inbound-race.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0257 races on an inbound call FAILED.'
  exit 1
fi
log '0257: PASS — the races on an inbound call ran against the complete migration chain in supabase-check.'

# =====================================================================
# 0269: two things that reach one interview at the same moment, with two real sessions. Its rows are committed too.
# =====================================================================
log '0269: races on a hang-up...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-m069-drop-rule.sh race 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0269 races on a hang-up FAILED.'
  exit 1
fi
log '0269: PASS — the races ran against the complete migration chain in supabase-check.'

# =====================================================================
# M042 part A (0165): the Ashby partner API start function and tables,
# part B S1 (0166): the /book invitations, mail outbox and reconcile,
# then the daily-cap race between two concurrent starts. Last of the
# migration suites: its race fixtures are committed, and the TST-15 reset
# below removes them.
# =====================================================================
log '0165: Ashby partner API assertions and daily-cap race...'
env SUPABASE_DB_CONTAINER="$SUPABASE_DB_CONTAINER" bash scripts/test-ashby-partner.sh 2>&1 | tee -a "$RESULTS_FILE"
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  log 'ERROR: 0165 Ashby partner API assertions FAILED.'
  exit 1
fi
log '0165: PASS — Ashby partner API assertions ran against the complete migration chain in supabase-check.'

# =====================================================================
# TST-15 rollback rehearsal — clean reset / roll-forward / restore
# (Phase 6 lane L4). No reverse SQL exists or is invented; this proves the
# sanctioned recovery path: the committed migration set can always be
# rebuilt from a pristine database with an identical schema and zero drift.
# =====================================================================

# Snapshot the post-reset schema inventory (tables + columns in the
# screening_v2 schema). Deterministic ordering via ORDER BY 1.
snapshot_schema() {
  docker exec "$SUPABASE_DB_CONTAINER" \
    psql -U postgres -d postgres -t -A -c \
    "select n.nspname||'.'||c.relname||':'||a.attname||':'||a.atttypid::regtype::text
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute a on a.attrelid = c.oid
      where n.nspname = 'screening_v2'
        and c.relkind in ('r','p','v','m')
        and a.attnum > 0
        and not a.attisdropped
      order by 1"
}

log 'TST-15: Snapshotting schema inventory after the first clean reset (roll-forward baseline)...'
BEFORE_INVENTORY="$(snapshot_schema)"
log "TST-15: Baseline inventory lines: $(printf '%s\n' "$BEFORE_INVENTORY" | sed '/^$/d' | wc -l)"

log 'TST-15: RESTORE REHEARSAL — running a SECOND clean reset (db reset re-applies 0001..0013 + auto-seed from config.toml)...'
supabase_cli db reset

log 'TST-15: Verifying seed auto-applied by the second reset (restore parity)...'
docker exec "$SUPABASE_DB_CONTAINER" \
  psql -U postgres -d postgres -t -A -c \
  "select count(*) from screening_v2.roles where id = '60000000-0000-4000-a000-000000000001'" \
  | grep -q '^1$' || { log 'ERROR: Seed was NOT auto-applied after second reset'; exit 1; }
log 'TST-15: Seed present after second reset (roll-forward reproducible)'

log 'TST-15: Re-checking schema drift after the re-apply (must be clean)...'
check_no_drift 'TST-15'

log 'TST-15: Comparing schema inventory before/after the restore rehearsal...'
AFTER_INVENTORY="$(snapshot_schema)"
if [ "$BEFORE_INVENTORY" != "$AFTER_INVENTORY" ]; then
  log 'ERROR: TST-15 restore rehearsal FAILED — schema inventory differs between two clean resets.'
  diff <(printf '%s\n' "$BEFORE_INVENTORY") <(printf '%s\n' "$AFTER_INVENTORY") | head -40
  exit 1
fi
log "TST-15: PASS — restore rehearsal reproduced identical table/column/type inventory ($(printf '%s\n' "$AFTER_INVENTORY" | sed '/^$/d' | wc -l) inventory lines, zero drift)."
log 'TST-15: Rollback gate PASSED — forward-only migrations are contract-continuous, free of destructive DDL, and deterministically re-applicable from clean state.'

log 'All local Supabase migration, policy, synthetic seed, and TST-15 rollback rehearsal checks passed.'
