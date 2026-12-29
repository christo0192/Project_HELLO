#!/usr/bin/env bash
# Migration 0270: a WhatsApp message after a missed booked call and after a call that got cut off.
#
# whatsapp_call_followups_assert.sql, one rolled-back transaction, behind the fixtures of m065_pr1b_assert.sql (everything
# before its section H) and the helpers of m069_drop_rule_assert.sql (everything before its first block).
# Another Postgres: M069_PSQL="psql -h ... -d x". --print writes the SQL instead of running it.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly SUPABASE_DB_CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_screening-bot-local}"
read -r -a PSQL <<< "${M069_PSQL:-docker exec -i $SUPABASE_DB_CONTAINER psql -U postgres -d postgres}"

script() {
  sed -n '1,/^-- ═══ H\. /p' app/supabase/tests/m065_pr1b_assert.sql | sed 's/m065/m069/g; s/M065/M069/g'
  sed '/^do \$\$/,$d' app/supabase/tests/m069_drop_rule_assert.sql
  cat app/supabase/tests/whatsapp_call_followups_assert.sql
}

if [ "${1:-}" = --print ]; then script; exit 0; fi
script | "${PSQL[@]}" -X -q -v ON_ERROR_STOP=1
printf '[whatsapp-call-followups] PASS: one message after a missed booked or cut-off call, and none where none belongs\n'
