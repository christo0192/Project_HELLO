#!/usr/bin/env bash
# Release 1a of M065 on its own: every migration through 0256 and none after it.
#
# 0256 ships before the migrations that use it, and must stay correct if they never ship. This run builds that
# database and drives the outbound path on it: the event apply (0256's own comparison, the opt-out rules of 0254,
# the rejection rule of 0252 and the re-dial slot of 0251), the due lists and both admissions.
#
# It is a check for the time between the releases. When a later migration has to change one of the assertion
# files below, delete this script and its job in .github/workflows/supabase-ci.yml: the later chain is then the
# one that runs in production.
#
# LOCAL OR CI CHECKOUT ONLY: it deletes the later migration files from the working tree first.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_CLI_VERSION="${SUPABASE_CLI_VERSION:-2.110.0}"
readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
readonly LAST='0256'
readonly TESTS='app/supabase/tests'
log() { printf '[m065-pr1a-alone] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }

[ "${CI:-}" = 'true' ] || { log 'ERROR: set CI=true to confirm that later migration files may be deleted here.'; exit 1; }

for file in app/supabase/migrations/[0-9][0-9][0-9][0-9]_*.sql; do
  name="$(basename "$file")"
  if [[ "${name%%_*}" > "$LAST" ]]; then
    log "Leaving out $name"
    rm -- "$file"
  fi
done
[ -f app/supabase/migrations/0256_phone_inbound_screening.sql ] || { log 'ERROR: 0256 is missing.'; exit 1; }

supabase_cli() { npx --yes "supabase@${SUPABASE_CLI_VERSION}" --workdir app "$@"; }
trap 'supabase_cli stop --no-backup >/dev/null 2>&1 || true' EXIT
log "Starting local Supabase with every migration through ${LAST}..."
supabase_cli start

bash scripts/test-m065-migration-lock.sh
bash scripts/test-m065-inbound.sh
for file in m045_phone_due_assert m064_0250_assert m064_slot_assert m064_reject_assert \
            phone_optout_pre_consent_assert phone_optout_indep_assert m065_pr1a_indep_assert; do
  log "Running ${file}..."
  docker exec -i "$SUPABASE_DB_CONTAINER" psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 < "$TESTS/$file.sql"
done

log "PASS: the outbound path on the chain through ${LAST}"
