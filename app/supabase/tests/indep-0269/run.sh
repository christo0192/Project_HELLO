#!/usr/bin/env bash
# THROWAWAY DATABASES ONLY. NEVER RUN ON PRODUCTION: the stories invent people and close calls.
# Independent stories and races for migration 0269 (no quick redial after a hang-up), in a Postgres container of its own.
#   run.sh rule  '<names>'   the rule on: stories whose name is like one of <names> (comma between them)
#   run.sh null  '<names>'   the setting empty: the trace of the same stories without and with 0269 must be the same
#   run.sh races rule|null   two connections at the same moment
set -uo pipefail
cd "$(dirname "$0")"
. ./pg.sh
MODE=$1 ONLY=$2 MIG=../../migrations CTR=indep-0269-pg-$$ OUT=$(mktemp -d)
log() { printf '[indep-0269] %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
cleanup() { docker rm -f "$CTR" >/dev/null 2>&1 || true; rm -rf "$OUT"; }
trap cleanup EXIT INT TERM
docker run -d --name "$CTR" --network host -e POSTGRES_PASSWORD=postgres -e POSTGRES_INITDB_ARGS='--no-locale -E UTF8' \
  pgvector/pgvector:pg17 -c port=55692 -c listen_addresses=127.0.0.1 -c shared_buffers=512MB -c fsync=off \
  -c synchronous_commit=off -c full_page_writes=off >/dev/null || exit 1
for _ in $(seq 1 90); do q -d postgres -c 'select 1' >/dev/null 2>&1 && break; sleep 1; done
q -d postgres -At -c 'select version()' || { log 'Postgres did not start'; exit 1; }

apply() { q -d "$1" -1 -f "$2" >"$OUT/apply.txt" 2>&1 || { log "$2 does not apply to $1"; tail -20 "$OUT/apply.txt"; exit 1; }; }
settings() { grep -i '^alter database' stand-ins.sql | sed "s/alter database postgres/alter database $1/" | q -d "$1" -f - || exit 1; }
q -d postgres -c 'create database before_0269' || exit 1
sed 's/alter database postgres/alter database before_0269/' stand-ins.sql | q -d before_0269 -f - || exit 1
for f in "$MIG"/*.sql; do
  [[ "$(basename "$f")" < 0269 ]] || break
  apply before_0269 "$f"; last=$(basename "$f")
done
log "before_0269: all migrations up to $last"
q -d postgres -c 'create database with_0269 template before_0269' || exit 1
settings with_0269
apply with_0269 "$MIG/0269_phone_no_quick_redial.sql"
log 'with_0269: the same and 0269'

case $MODE in
  rule)
    q -d with_0269 -v throwaway=yes -v only="$ONLY" -f stories.sql 2>&1 | tee "$OUT/rule.txt"
    grep -q '^TOTAL' "$OUT/rule.txt" || { log 'NO RESULT'; exit 1; }
    log "$(grep '^TOTAL' "$OUT/rule.txt")"
    ! grep -qE '^(fail|error) ' "$OUT/rule.txt" ;;
  null)
    for d in before with; do
      q -d ${d}_0269 -v throwaway=yes -v mode=null -v only="$ONLY" -f stories.sql >"$OUT/$d.txt" 2>"$OUT/$d.err" || { log "the $d run failed"; tail -20 "$OUT/$d.txt" "$OUT/$d.err"; exit 1; }
      cat "$OUT/$d.err"; log "$d: $(grep -c . "$OUT/$d.txt") lines"
    done
    cat "$OUT/with.txt"
    lines=$(grep -c . "$OUT/with.txt"); stories=$(grep . "$OUT/with.txt" | cut -d' ' -f1 | sort -u | wc -l)
    differ=$(diff "$OUT/before.txt" "$OUT/with.txt" | grep -c '^[<>]'); broke=$(grep -c ERROR "$OUT/with.txt")
    [ "$differ" = 0 ] || python3 differ.py "$OUT/before.txt" "$OUT/with.txt"
    log "TOTAL: $lines lines, $stories stories, $differ lines differ, $broke stories broke"
    [ "$lines" -gt 0 ] && [ "$differ" = 0 ] && [ "$broke" = 0 ] ;;
  races)
    bash races.sh with_0269 "$ONLY" ;;
  *) echo 'rule, null or races'; exit 2 ;;
esac
