#!/usr/bin/env bash
# Isolated real-Postgres behavioural test for 0163's `question_parts` table.
#
# Every vitest suite mocks Supabase, so nothing else executes this migration.
# This spins a throwaway Postgres, applies the REAL 0163 file, applies it a
# SECOND time to prove idempotency, then asserts by execution:
#   * ready / single / failed rows are accepted, a new deriver version is a new key;
#   * every malformed row (hash, version, status, parts count, error reason,
#     duplicate key) is refused by the table itself;
#   * RLS is on with zero policies, anon/authenticated/public hold no grants,
#     and service_role can still write.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly IMAGE="${QUESTION_PARTS_TEST_PG_IMAGE:-pgvector/pgvector:pg17}"
readonly CTR="question-parts-test-pg-$$"
readonly TESTS="app/supabase/tests"
readonly MIG="app/supabase/migrations"

log() { printf '[question-parts] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
cleanup() { docker rm -f "$CTR" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

command -v docker >/dev/null || { log 'ERROR: docker is required.'; exit 1; }
docker info >/dev/null 2>&1 || { log 'ERROR: docker is not running.'; exit 1; }

log "starting ephemeral ${IMAGE}..."
docker run -d --name "$CTR" -e POSTGRES_PASSWORD=postgres "$IMAGE" >/dev/null
# Over TCP: the image's first-boot init runs a temporary socket-only server, so a socket
# pg_isready can pass during init and then fail in the restart gap that follows.
for _ in $(seq 1 90); do
  if docker exec "$CTR" pg_isready -h 127.0.0.1 -U postgres -q 2>/dev/null; then break; fi
  sleep 1
done
docker exec "$CTR" pg_isready -h 127.0.0.1 -U postgres -q || { log 'ERROR: postgres never became ready.'; exit 1; }

docker cp "$TESTS/question_parts_bootstrap.sql" "$CTR:/tmp/bootstrap.sql"
docker cp "$MIG/0163_question_parts.sql" "$CTR:/tmp/0163.sql"
docker cp "$TESTS/question_parts_assert.sql" "$CTR:/tmp/assert.sql"

log 'bootstrapping the roles and schema 0163 references...'
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/bootstrap.sql >/dev/null
log 'applying the real 0163...'
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/0163.sql >/dev/null
log 'applying 0163 a second time (idempotency)...'
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/0163.sql >/dev/null

log 'asserting the rows the table accepts and refuses, and the exposure posture...'
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/assert.sql

log 'PASS'
