#!/usr/bin/env bash
# Isolated real-Postgres behavioural test for 0231 (M054, TAs reply to WhatsApp chats from HIKU).
#
# WHY THIS EXISTS: 0231 re-declares two chat claims every model turn runs through (whatsapp_chat_claim,
# whatsapp_lexy_chat_claim) and the panel's thread read (whatsapp_thread_messages), and adds the staff
# reply. Every vitest suite mocks Supabase, so only a real Postgres running the production RPCs proves
# that Christy's and Lexy's rules are unchanged with 0231 applied (whatsapp_assert.sql,
# whatsapp_lexy_assert.sql) and that every staff-reply rule holds on real rows
# (whatsapp_staff_reply_assert.sql), including the one case a single session cannot show: a Lexy chat
# claim in ANOTHER session holding the invite makes the send answer bot_replying at once (NOWAIT, F3).
#
# Order:
#   1. apply every migration BEFORE 0231;
#   2. hand screening_v2 to a role that is NOT a superuser (wa_migrator), then apply 0231 under that
#      role, twice (idempotency), then every later one, then hand screening_v2 to it again;
#   3. load the Canary-0 fixture helpers (scripts/phone-canary/fixtures.sql);
#   4. run whatsapp_assert.sql, whatsapp_lexy_assert.sql, whatsapp_tap_assert.sql, then
#      whatsapp_staff_reply_assert.sql (each one transaction, rolled back). A failed check raises
#      'wa FAIL', 'wl FAIL', 'wt FAIL' or 'ws FAIL', which stops psql;
#   5. the two-session NOWAIT case on committed rows.
set -euo pipefail
cd "$(dirname "$0")/.."

readonly MIGRATION="0231"
readonly IMAGE="${WHATSAPP_STAFF_REPLY_TEST_PG_IMAGE:-pgvector/pgvector:pg17}"
readonly CTR="whatsapp-staff-reply-test-pg-$$"
readonly TESTS="app/supabase/tests"
readonly MIG="app/supabase/migrations"

log() { printf '[whatsapp-staff-reply-%s] %s %s\n' "$MIGRATION" "$(date -u +%H:%M:%S)" "$*"; }
cleanup() { docker rm -f "$CTR" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

command -v docker >/dev/null || { log 'ERROR: docker is required.'; exit 1; }
docker info >/dev/null 2>&1 || { log 'ERROR: docker is not running.'; exit 1; }

shopt -s nullglob
target=("$MIG/${MIGRATION}"_*.sql)
[ "${#target[@]}" -eq 1 ] || { log "ERROR: expected exactly one ${MIGRATION}_*.sql, found ${#target[@]}."; exit 1; }
readonly TARGET="${target[0]}"

# Pull BEFORE the readiness clock starts (see test-gate-transcript.sh: a slow
# pull ate the whole 60 s budget three times on 2026-09-25).
log "pulling ${IMAGE}..."
docker pull -q "$IMAGE" >/dev/null

log "starting ephemeral ${IMAGE}..."
docker run -d --name "$CTR" -e POSTGRES_PASSWORD=postgres "$IMAGE" >/dev/null
# Over TCP: the image's first-boot init runs a temporary socket-only server, so a socket
# pg_isready can pass during init and then fail in the restart gap that follows.
for _ in $(seq 1 90); do
  if docker exec "$CTR" pg_isready -h 127.0.0.1 -U postgres -q 2>/dev/null; then break; fi
  sleep 1
done
docker exec "$CTR" pg_isready -h 127.0.0.1 -U postgres -q || { log 'ERROR: postgres never became ready.'; exit 1; }

# The roles every migration grants to, and the Supabase schemas a bare
# Postgres lacks — identical to the sibling harnesses.
log 'creating the Supabase roles the migrations grant to...'
docker exec -i "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
do $$
declare
  r text;
begin
  foreach r in array array['anon','authenticated','service_role','authenticator',
                           'supabase_auth_admin','supabase_storage_admin'] loop
    if not exists (select 1 from pg_roles where rolname = r) then
      execute format('create role %I nologin', r);
    end if;
  end loop;
end $$;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key,
  email text
);
-- The signature's first name reads the Google identity (0231 whatsapp_staff_first_name).
create table if not exists auth.identities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id),
  provider text,
  provider_id text,
  identity_data jsonb default '{}',
  last_sign_in_at timestamptz
);
insert into auth.users (id, email)
values ('00000000-0000-4000-8000-0000000000ad', 'fixture-owner@example.test')
on conflict (id) do nothing;
create schema if not exists storage;
create table if not exists storage.buckets (
  id text primary key,
  name text not null,
  public boolean not null default false
);
create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets(id),
  name text
);
alter table storage.objects enable row level security;
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end $$;
create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create or replace function auth.role() returns text language sql stable as $$ select null::text $$;
create or replace function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
SQL

# One file, one transaction (-1), as `supabase db push` applies it, so a
# `set local` and a mid-file failure behave as they will in production.
apply() {
  local f="$1"
  docker cp "$f" "$CTR:/tmp/$(basename "$f")" >/dev/null
  if ! docker exec "$CTR" psql -U postgres -q -1 -v ON_ERROR_STOP=1 \
        -f "/tmp/$(basename "$f")" >/tmp/whatsapp-staff-reply-migrate.log 2>&1; then
    log "ERROR: $(basename "$f") failed:"
    tail -30 /tmp/whatsapp-staff-reply-migrate.log
    exit 1
  fi
}

run_sql() {
  docker cp "$TESTS/$1" "$CTR:/tmp/$1" >/dev/null
  docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f "/tmp/$1"
}

log "applying every migration before ${MIGRATION}..."
for f in "$MIG"/*.sql; do
  n="$(basename "$f")"
  [[ "${n:0:4}" < "$MIGRATION" ]] || continue
  apply "$f"
done

# The migration role is no superuser: screening_v2 and everything in it is handed to wa_migrator, and
# 0231 runs under `set local role wa_migrator`, twice. The grant on auth.identities below only makes this
# throwaway role equal to production's migration role (`postgres`), which can read auth.identities: the
# security definer first-name helper (0231, like 0225's actor helper) runs as its owner and reads it.
# One owner for everything, as in production (every migration runs as the one migration role). Called
# before the target migration and again after every later one: a later migration applied as postgres
# would otherwise own its new functions, while a re-declared security definer function keeps
# wa_migrator as its owner and so could not execute them (CI: permission denied for whatsapp_tap_on).
hand_to_migrator() {
  log "handing screening_v2 to a non-superuser migration role ($1)..."
  docker exec -i "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'wa_migrator') then
      create role wa_migrator nologin nosuperuser nocreatedb nocreaterole;
    end if;
  end $$;
  grant usage on schema extensions, auth, storage to wa_migrator;
  grant select on auth.users, auth.identities to wa_migrator;
  alter schema screening_v2 owner to wa_migrator;
  do $$
  declare r record;
  begin
    for r in select c.oid::regclass as obj, c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = 'screening_v2' and c.relkind in ('r', 'p', 'v', 'm') loop
      execute format('alter %s %s owner to wa_migrator',
                     case r.relkind when 'v' then 'view' when 'm' then 'materialized view' else 'table' end, r.obj);
    end loop;
    for r in select c.oid::regclass as obj from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = 'screening_v2' and c.relkind = 'S' and pg_get_userbyid(c.relowner) <> 'wa_migrator' loop
      execute format('alter sequence %s owner to wa_migrator', r.obj);
    end loop;
    for r in select p.oid::regprocedure as f, p.prokind from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'screening_v2' loop
      execute format('alter %s %s owner to wa_migrator',
                     case r.prokind when 'p' then 'procedure' when 'a' then 'aggregate' else 'function' end, r.f);
    end loop;
  end $$;
SQL
}
hand_to_migrator 'before 0231'
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select rolsuper from pg_roles where rolname = 'wa_migrator'")" = "f" ] \
  || { log 'ERROR: wa_migrator must not be a superuser.'; exit 1; }

apply_as_migrator() {
  local f="$1"
  docker cp "$f" "$CTR:/tmp/$(basename "$f")" >/dev/null
  if ! docker exec "$CTR" psql -U postgres -q -1 -v ON_ERROR_STOP=1 -c 'set local role wa_migrator' \
        -f "/tmp/$(basename "$f")" >/tmp/whatsapp-staff-reply-migrate.log 2>&1; then
    log "ERROR: $(basename "$f") failed as the non-superuser migration role:"
    tail -30 /tmp/whatsapp-staff-reply-migrate.log
    exit 1
  fi
}

log "applying $(basename "$TARGET") as the non-superuser migration role..."
apply_as_migrator "$TARGET"

log "applying $(basename "$TARGET") a second time, as the same role (idempotency)..."
apply_as_migrator "$TARGET"
[ "$(docker exec "$CTR" psql -U postgres -q -tAc "select pg_get_userbyid(proowner) from pg_proc where proname = 'whatsapp_staff_reply'")" = "wa_migrator" ] \
  || { log 'ERROR: 0231 did not run as wa_migrator.'; exit 1; }

log "applying every migration after ${MIGRATION}..."
for f in "$MIG"/*.sql; do
  n="$(basename "$f")"
  [[ "${n:0:4}" > "$MIGRATION" ]] || continue
  apply "$f"
done
hand_to_migrator 'after every later migration'

log 'loading the Canary-0 fixture helpers...'
docker cp scripts/phone-canary/fixtures.sql "$CTR:/tmp/fixtures.sql" >/dev/null
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -f /tmp/fixtures.sql

log 'running the Christy WhatsApp scenarios with 0231 applied...'
run_sql whatsapp_assert.sql

log 'running the Lexy WhatsApp scenarios with 0231 applied...'
run_sql whatsapp_lexy_assert.sql

log 'running the Call me now (tap) scenarios with 0231 applied...'
run_sql whatsapp_tap_assert.sql

log 'running the staff reply scenarios...'
run_sql whatsapp_staff_reply_assert.sql

# Two sessions (F3): committed rows, a Lexy thread whose invite another session holds FOR UPDATE (as
# whatsapp_lexy_chat_claim does while it takes a turn). The send must answer bot_replying at once.
log 'two sessions: a Lexy claim holds the invite; the staff reply answers bot_replying without waiting...'
docker exec -i "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
insert into auth.users (id, email) values ('00000000-0000-4000-8099-000000000001', 'ws-nowait@example.test')
  on conflict (id) do nothing;
do $$
declare r uuid; m uuid; c uuid; l uuid; i uuid; t uuid;
begin
  insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active)
  values ('WS nowait role', 'Invented.', '[]'::jsonb,
          jsonb_build_array(jsonb_build_object('id', 'nq1', 'question', 'Question one?', 'mandatory', true)), true)
  returning id into r;
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     activation_at, label)
  values ('ws-nowait-job', r, '00000000-0000-4000-8099-000000000001', 'ws-nw-hc', 'ws-nw-ta', 'enabled', 'manual',
          '2026-10-01T00:00:00Z', 'WS nowait role')
  returning id into m;
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid, owner_id)
  values (r, 'Nowait Test', 'nowait@example.test', '+919765499999', true, '00000000-0000-4000-8099-000000000001')
  returning id into c;
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at)
  values ('00000000-0000-4000-8099-000000000011', '00000000-0000-4000-8099-000000000031', 'ws-nowait-job', m,
          repeat('n', 64), c, '2026-10-30T00:00:00Z')
  returning id into l;
  insert into screening_v2.whatsapp_lexy_invites (ashby_application_id, application_link_id, candidate_id, source,
    requested_at, job_title, job_mapping_id, created_at, updated_at)
  values ('00000000-0000-4000-8099-000000000011', l, c, 'manual', now(), 'WS nowait role', m, now(), now())
  returning id into i;
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
    last_inbound_at, last_activity_at, created_at, updated_at)
  values (i, c, 'lexy', screening_v2.sha256_hex('+919765499999'), now() - interval '5 minutes', now(), now(), now())
  returning id into t;
  update screening_v2.whatsapp_lexy_invites set thread_id = t where id = i;
  update screening_v2.whatsapp_control set staff_reply_on = true where control_key = 'default';
end $$;
SQL
docker exec "$CTR" psql -U postgres -q -v ON_ERROR_STOP=1 -c "begin; select 1 from screening_v2.whatsapp_lexy_invites
  where ashby_application_id = '00000000-0000-4000-8099-000000000011' for update; select pg_sleep(15); commit;" >/dev/null &
holder=$!
# Wait until the holder really sleeps with the lock taken (a fixed sleep raced a slow docker exec).
# psql sends the whole -c as one query, so its text shows pg_sleep(15) before `for update` has run; the
# PgSleep wait event is only reached after the lock is taken (the statements run in order).
held=0
for _ in $(seq 1 20); do
  if [ "$(docker exec "$CTR" psql -U postgres -q -tAc "select count(*) from pg_stat_activity
         where wait_event = 'PgSleep' and query like '%pg_sleep(15)%' and pid <> pg_backend_pid()")" = "1" ]; then
    held=1
    break
  fi
  sleep 0.5
done
[ "$held" = "1" ] || { log "ERROR: the lock holder never reached its sleep (10 s); the NOWAIT step cannot run."; exit 1; }
started=$(date +%s)
# Every psql whose output is captured runs with -q: since PostgreSQL 15 psql prints the result of every
# statement of a multi-statement -c, and without -q the command tag of the SET ("SET") lands in $got too.
got="$(docker exec "$CTR" psql -U postgres -q -tA -v ON_ERROR_STOP=1 -c "set statement_timeout = '4s';
  select screening_v2.whatsapp_staff_reply(t.id, '00000000-0000-4000-8099-000000000001', null, 'Hello from the team',
         null, gen_random_uuid(), now(), now()) ->> 'status'
    from screening_v2.whatsapp_threads t join screening_v2.whatsapp_lexy_invites i on i.thread_id = t.id
   where i.ashby_application_id = '00000000-0000-4000-8099-000000000011'")"
took=$(( $(date +%s) - started ))
wait "$holder"
[ "$got" = "bot_replying" ] || { log "ERROR: expected bot_replying while the invite is held, got '${got}'."; exit 1; }
[ "$took" -le 3 ] || { log "ERROR: the send waited ${took}s for the invite lock (NOWAIT expected)."; exit 1; }
again="$(docker exec "$CTR" psql -U postgres -q -tA -v ON_ERROR_STOP=1 -c "
  select screening_v2.whatsapp_staff_reply(t.id, '00000000-0000-4000-8099-000000000001', null, 'Hello from the team',
         null, gen_random_uuid(), now(), now()) ->> 'status'
    from screening_v2.whatsapp_threads t join screening_v2.whatsapp_lexy_invites i on i.thread_id = t.id
   where i.ashby_application_id = '00000000-0000-4000-8099-000000000011'")"
[ "$again" = "ok" ] || { log "ERROR: once the invite is free the send should go, got '${again}'."; exit 1; }

log 'PASS'
