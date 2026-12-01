#!/usr/bin/env bash
# Isolated real-Postgres behavioural test for 0150 (new communication
# instruction + 1-4 rubric for every role, new calls only).
#
# WHY THIS EXISTS: the vitest suites mock Supabase, so nothing else executes this
# migration's data movement. 0150 must create a NEW immutable scorecard version
# per role (0088 blocks edits to the one historical assessments were scored
# against), copy every other metric byte-identically, and never touch history.
# This spins a throwaway Postgres, applies the REAL 0088 + 0089 + 0093, a
# fixture (a recruiter-edited role, a role without communication, a scored
# assessment), then the REAL 0150 TWICE, and asserts:
#   * the library row carries the new text and bumped its version once;
#   * each role with communication got one max+1 version and was repointed;
#   * every other metric is a byte-identical copy (incl. a typed 10LPA ceiling);
#   * a role without communication, every old version and every assessment is
#     untouched; a role created afterwards gets the new text;
#   * a third apply after a later recruiter save changes nothing.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly IMAGE="${SCORECARD_TEST_PG_IMAGE:-pgvector/pgvector:pg17}"
readonly CTR="scorecard-comm-test-pg-$$"
readonly TESTS="app/supabase/tests"
readonly MIG="app/supabase/migrations"

log() { printf '[scorecard-comm] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
cleanup() { docker rm -f "$CTR" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

command -v docker >/dev/null || { log 'ERROR: docker is required.'; exit 1; }
docker info >/dev/null 2>&1 || { log 'ERROR: docker is not running.'; exit 1; }

log "starting ephemeral ${IMAGE}..."
docker run -d --name "$CTR" -e POSTGRES_PASSWORD=postgres "$IMAGE" >/dev/null
for _ in $(seq 1 90); do
  if docker exec "$CTR" pg_isready -h 127.0.0.1 -U postgres -q 2>/dev/null; then break; fi
  sleep 1
done
docker exec "$CTR" pg_isready -h 127.0.0.1 -U postgres -q || { log 'ERROR: postgres never became ready.'; exit 1; }

docker cp "$TESTS/scorecard_scale_bootstrap.sql" "$CTR:/tmp/bootstrap.sql"
docker cp "$MIG/0088_role_scorecards.sql" "$CTR:/tmp/0088.sql"
docker cp "$MIG/0089_scorecard_default_metrics.sql" "$CTR:/tmp/0089.sql"
docker cp "$MIG/0093_scorecard_scale_1_4.sql" "$CTR:/tmp/0093.sql"
docker cp "$MIG/0150_scorecard_communication_rubric.sql" "$CTR:/tmp/0150.sql"
docker cp "$TESTS/scorecard_comm_rubric_fixture.sql" "$CTR:/tmp/fixture.sql"
docker cp "$TESTS/scorecard_comm_rubric_assert.sql" "$CTR:/tmp/assert.sql"
docker cp "$TESTS/scorecard_comm_rubric_reapply.sql" "$CTR:/tmp/reapply.sql"

psql_file() { docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 "$@"; }

log 'bootstrapping faithful-minimal screening_v2 schema...'
psql_file -f /tmp/bootstrap.sql >/dev/null
log 'applying the real 0088 + 0089 + 0093 (current four-level world)...'
psql_file -f /tmp/0088.sql >/dev/null
psql_file -f /tmp/0089.sql >/dev/null
psql_file -f /tmp/0093.sql >/dev/null
log 'seeding a recruiter-edited role, a role without communication and a scored assessment...'
psql_file -f /tmp/fixture.sql >/dev/null

log 'applying the real 0150 migration...'
psql_file -f /tmp/0150.sql >/dev/null
log 'applying 0150 a SECOND time (idempotency)...'
psql_file -f /tmp/0150.sql >/dev/null

log 'running communication-rubric assertions...'
docker exec "$CTR" psql -U postgres -v ON_ERROR_STOP=1 -f /tmp/assert.sql

log 'simulating a later recruiter save, then applying 0150 a THIRD time...'
psql_file -v step=save -f /tmp/reapply.sql >/dev/null
psql_file -f /tmp/0150.sql >/dev/null
docker exec "$CTR" psql -U postgres -v ON_ERROR_STOP=1 -v step=assert -f /tmp/reapply.sql

log 'PASS — 0150 communication rubric verified on real Postgres.'
