#!/usr/bin/env bash
# Bounded container-contract validator for the LiveKit Agents voice worker.
#
# Static checks (always run, offline, no network, no third-party tools):
#  1. requirements.txt is present and every dependency is exactly `==` pinned.
#  2. Dockerfile is multi-stage on python:3.12-slim, non-root (USER 1000:1000),
#     production ENTRYPOINT (`python worker_main.py start`, not `dev`), no
#     PYTHONPYCACHEPREFIX (it hides the image's compiled files), no
#     HEALTHCHECK and no fake readiness/health server, no blanket `COPY . .`,
#     no .env copy, pip install with --no-cache-dir.
#  3. .dockerignore excludes .env/.git/venv/caches/tests.
#  4. No .env file exists in the build context.
#  5. docker-compose.yml runs the same non-root user and has no healthcheck.
#  6. The FINAL build stage's COPY list covers the EXACT first-party import
#     closure of the Python script named by that stage's JSON ENTRYPOINT
#     (AST-parsed, transitive; the root is derived, never hardcoded), every
#     worker-source COPY resolves to /app, the EFFECTIVE final WORKDIR is
#     where the entrypoint script actually resolves, and no secret/env file is
#     copied. This prevents a re-run of PR102 (agent.py imported `phone` but
#     the image omitted phone.py → ModuleNotFoundError at startup) and its two
#     adjacent disguises: the modules shipping outside /app, and the modules
#     landing in /app while the interpreter starts somewhere else.
#
# Optional bounded Docker execution (run by the owner or a verifier, and by
# voice-image.yml) — `--docker` requires Docker and a bounded build:
#   - docker build app/voice-livekit
#   - non-root identity check (uid != 0)
#   - import/entrypoint shape check (`start --help`: never connects)
#   - the compiled Python files are really used, offline and as uid 1000
#     (scripts/check_compiled_python.py, with a control that must fail)
#   - the real start command, offline and with dummy values, gets a job process
#     ready in both lanes (with a control that must fail)
# No provider commands, model downloads, auth, or network egress are ever run.
set -euo pipefail
cd "$(dirname "$0")/.."

root=$(pwd)
ctx="$root/app/voice-livekit"
docker_flag=0
for arg in "$@"; do
  case "$arg" in
    --docker) docker_flag=1 ;;
    *) ctx="$arg" ;;
  esac
done
failures=0
fail() { echo "FAIL  $1" >&2; failures=$((failures + 1)); }
pass() { echo "PASS  $1"; }

[ -f "$ctx/requirements.txt" ] || fail "requirements.txt missing in $ctx"
[ -f "$ctx/Dockerfile" ] || fail "Dockerfile missing in $ctx"
[ -f "$ctx/.dockerignore" ] || fail ".dockerignore missing in $ctx"
[ -f "$ctx/docker-compose.yml" ] || fail "docker-compose.yml missing in $ctx"

# ── 1. requirements.txt: exact pins only ─────────────────────────────────
if [ -f "$ctx/requirements.txt" ]; then
  bad_pins=0
  while IFS= read -r line; do
    case "$line" in
      "" | \#*) continue ;;
    esac
    case "$line" in
      *==*) : ;;
      *) echo "  $line"; bad_pins=$((bad_pins + 1)) ;;
    esac
  done < "$ctx/requirements.txt"
  [ "$bad_pins" -eq 0 ] || fail "requirements.txt has $bad_pins non-== pin(s)"
  [ -s "$ctx/requirements.txt" ] || fail "requirements.txt is empty"
  pass "requirements.txt: exact == pins only"
fi

# ── 2. Dockerfile contract ────────────────────────────────────────────────
dockerfile=$(cat "$ctx/Dockerfile" 2>/dev/null || true)
if [ -n "$dockerfile" ]; then
  echo "$dockerfile" | grep -q "FROM python:3.12-slim" || fail "Dockerfile must be FROM python:3.12-slim"
  echo "$dockerfile" | grep -q "AS builder" || fail "Dockerfile must be multi-stage (builder)"
  echo "$dockerfile" | grep -q "AS runtime" || fail "Dockerfile must be multi-stage (runtime)"
  echo "$dockerfile" | grep -qE '^[[:space:]]*HEALTHCHECK' && fail "Dockerfile must not declare HEALTHCHECK"
  echo "$dockerfile" | grep -q "USER 1000:1000" || fail "Dockerfile must run as USER 1000:1000"
  echo "$dockerfile" | grep -q '"start"' || fail "Dockerfile ENTRYPOINT must be production start (not dev)"
  echo "$dockerfile" | grep -q '"dev"' && fail "Dockerfile ENTRYPOINT must not use dev mode"
  echo "$dockerfile" | grep -q 'COPY \. \.' && fail "Dockerfile must not blanket COPY the whole context"
  echo "$dockerfile" | grep -qE 'COPY .*\.env' && fail "Dockerfile must not COPY .env"
  echo "$dockerfile" | grep -q -- '--no-cache-dir' || fail "Dockerfile pip install must use --no-cache-dir"
  echo "$dockerfile" | grep -v '^[[:space:]]*#' | grep -q 'PYTHONPYCACHEPREFIX' && fail "Dockerfile must not set PYTHONPYCACHEPREFIX (Python would ignore every compiled file in the image)"
  pass "Dockerfile: multi-stage python:3.12-slim, non-root, prod entrypoint, no healthcheck"
fi

# ── 3. .dockerignore exclusions ───────────────────────────────────────────
dockerignore=$(cat "$ctx/.dockerignore" 2>/dev/null || true)
if [ -n "$dockerignore" ]; then
  for pat in '^.env$' '^.env\.' '^.git$' '^tests$' '^.venv$' '__pycache__' '^Dockerfile$'; do
    echo "$dockerignore" | grep -qE "$pat" || fail ".dockerignore must exclude: $pat"
  done
  pass ".dockerignore: excludes .env/.git/venv/caches/tests/container files"
fi

# ── 4. No .env baked in the context ──────────────────────────────────────
if [ -f "$ctx/.env" ]; then
  fail ".env present in build context (would be baked)"
else
  pass "no .env in build context"
fi

# ── 5. docker-compose.yml contract ────────────────────────────────────────
compose=$(cat "$ctx/docker-compose.yml" 2>/dev/null || true)
if [ -n "$compose" ]; then
  echo "$compose" | grep -qiE "healthcheck|HEALTHCHECK" && fail "docker-compose.yml must not declare a probe"
  echo "$compose" | grep -q 'user: "1000:1000"' || fail "docker-compose.yml must run as user 1000:1000"
  pass "docker-compose.yml: non-root user, no healthcheck"
fi

# ── 6. First-party import closure ⊆ Dockerfile COPY (non-vacuous) ─────────
# The defect this catches (PR102): agent.py grew `import phone` but the image
# COPY list did not, so `python agent.py start` died with ModuleNotFoundError.
# scripts/docker_import_closure.py is the single implementation (shared with
# app/voice-livekit/tests/test_docker_packaging.py, so the unit mutation
# controls exercise exactly the code CI runs here). It:
#   - derives the closure ROOT from the FINAL STAGE's JSON ENTRYPOINT rather
#     than hardcoding `agent.py` (FROM resets ENTRYPOINT, so an earlier
#     stage's is not what the image runs), and fails closed if it is absent,
#     shell-form, malformed, non-Python, script-less, ambiguous, or names a
#     file outside the first-party source set;
#   - AST-walks the transitive first-party import closure from that root and
#     fails on any module not COPY'd IN THE FINAL STAGE (MISSING_COPY) — a
#     module copied only into the builder never reaches the image;
#   - resolves each worker-source COPY destination against the WORKDIR in
#     force and fails unless it lands in /app (BAD_COPY_DEST) — a destination
#     outside the interpreter search path reproduces the very same startup
#     ModuleNotFoundError while every other rule stays green;
#   - resolves the entrypoint script against the EFFECTIVE FINAL WORKDIR and
#     fails unless that is the COPY'd file under /app (BAD_WORKDIR). Files in
#     the right place plus a cwd in the wrong place is still a crash-loop:
#     `python: can't open file '/srv/agent.py'`;
#   - fails on any secret/env file in a COPY (FORBIDDEN_COPY).
# It is never skipped: a context whose Dockerfile cannot be rooted is a
# failure, not a pass.
if [ -n "$dockerfile" ]; then
  if ! command -v python3 >/dev/null 2>&1; then
    fail "python3 required to validate the import→COPY closure (refusing to skip)"
  else
    closure_out=$(python3 "$root/scripts/docker_import_closure.py" "$ctx") && closure_rc=0 || closure_rc=$?
    echo "$closure_out" | sed 's/^/  /'
    if [ "${closure_rc:-0}" -ne 0 ]; then
      fail "Dockerfile packaging contract (entrypoint-rooted import closure -> COPY -> /app -> start in /app) violated"
    else
      pass "Dockerfile final stage: COPY covers the exact first-party import closure of its ENTRYPOINT script, lands in /app, starts in /app, and copies no secret/env file"
    fi
  fi
fi

# ── Does a job process start? (used by the Docker part below) ─────────────
# Runs the image's own command until the SDK reports a job process as ready.
# "registered worker" is no proof of that: when a job process cannot import the
# worker, the SDK (livekit-agents 1.6.4) only warns, registers all the same and
# accepts jobs that nobody will do. In that version AgentServer.run() waits for
# the warm job process BEFORE it connects, so no network is needed to see it:
#   ipc/supervised_proc.py  "process initialized": the process has unpickled the
#       entry and prewarm functions (which imports agent), has run prewarm and
#       has answered. The separate inference process logs the same line with
#       "inference": true, so that one does not count.
#   ipc/proc_pool.py        "error initializing process", and "timed out waiting
#       for idle processes to initialize" after initialize_process_timeout + 2 s
#       (agent.py sets 60 s). Either one is a failure.
start_limit="${VOICE_START_LIMIT_SEC:-90}"
# What the container runs when it is not the image's own command, and a second
# line its log must show. Both empty for the lanes that use the image's command.
start_args=()
start_also=""
start_name="hello-voice-start-$$"
start_dir=""
remove_start_container() { docker rm -f "$start_name" >/dev/null 2>&1 || true; }
clean_up_start() {
  remove_start_container
  if [ -n "$start_dir" ]; then rm -rf "$start_dir"; fi
}

# job_process_starts LOG_FILE [docker run option...]: 0 when a job process got
# ready within $start_limit seconds. The container is always removed. Otherwise
# it says why and shows the end of the log (all values in it are dummies).
job_process_starts() {
  local log="$1" why="no job process was ready within ${start_limit} s" deadline state
  shift
  remove_start_container
  if ! docker run -d --name "$start_name" --network none \
    -e LIVEKIT_URL=ws://livekit.invalid -e LIVEKIT_API_KEY=dummy -e LIVEKIT_API_SECRET=dummy \
    -e WORKER_ORCHESTRATION=worker "$@" "$image" ${start_args[@]+"${start_args[@]}"} >"$log" 2>&1; then
    why="the container did not start"
  else
    deadline=$((SECONDS + start_limit))
    while :; do
      # The state first, then the log: the last lines of a container that has
      # just ended are then never missed.
      state=$(docker inspect -f '{{.State.Status}} (exit code {{.State.ExitCode}})' "$start_name" 2>/dev/null || echo "gone")
      docker logs "$start_name" >"$log" 2>&1 || true
      if awk '/"message": "process initialized"/ && !/"inference": true/ { found = 1 } END { exit !found }' "$log" \
        && { [ -z "$start_also" ] || grep -qF "$start_also" "$log"; }; then
        why=""
        break
      fi
      if grep -qE '"message": "(error initializing process|timed out waiting for idle processes to initialize)"' "$log"; then
        why="the SDK reports that the job process did not get ready"
        break
      fi
      # The inbound server's parent starts a fresh worker after each end, so its
      # container goes on running while the worker inside fails again and again.
      if grep -qE '^phone_inbound inbound_(leaving|reload|gave_up|wrong_agent_name|park_failed)' "$log"; then
        why="the inbound server's worker ended before it was parked"
        break
      fi
      case "$state" in
        running* | created*) ;;
        *)
          why="the worker ended by itself: $state"
          break
          ;;
      esac
      [ "$SECONDS" -lt "$deadline" ] || break
      sleep 1
    done
  fi
  remove_start_container
  [ -n "$why" ] || return 0
  echo "INFO  $why; the end of its log:"
  tail -n 40 "$log" | cut -c1-2000 | sed 's/^/  | /'
  return 1
}

# ── Optional bounded Docker execution (locally, and in voice-image.yml) ───
if [ "$docker_flag" = "1" ]; then
  if ! command -v docker >/dev/null 2>&1; then
    fail "--docker requested but docker is unavailable"
  else
    image="hello-voice-test"
    echo "INFO  docker build -t $image $ctx"
    docker build -t "$image" "$ctx" >/dev/null
    uid=$(docker run --rm --entrypoint id "$image" -u 2>/dev/null || docker run --rm --entrypoint id "$image")
    echo "INFO  container uid: $uid"
    case "$uid" in
      0 | "0"*) fail "container runs as root (uid=$uid)" ;;
      *) pass "container runs as non-root (uid=$uid)" ;;
    esac
    # Prove the runtime import path resolves inside the image with NO network:
    # phone (the PR102 regression) and agent must both import from /app, and
    # phone.__file__ must be under /app (the intended path, not a stray copy).
    if docker run --rm --network none --entrypoint python "$image" -c "from livekit.agents import WorkerOptions; import phone, agent; assert phone.__file__.startswith('/app/'), phone.__file__; assert agent.__file__.startswith('/app/'), agent.__file__; print('ok', phone.__file__, agent.__file__)"; then
      pass "in-container import OK (network none): phone + agent import from /app"
    else
      fail "in-container import check failed (phone/agent did not import from /app)"
    fi
    # The real ENTRYPOINT through the launcher and the SDK's command line, as far
    # as it goes without connecting to anything.
    if docker run --rm --network none "$image" --help >/dev/null; then
      pass "ENTRYPOINT reaches the worker's 'start' command (--help, network none)"
    else
      fail "ENTRYPOINT did not reach the worker's 'start' command"
    fi
    if docker run --rm -i --network none --entrypoint python "$image" - < "$root/scripts/check_compiled_python.py"; then
      pass "compiled Python files are used (network none, image user)"
    else
      fail "the image compiles Python from source at start (see the list above)"
    fi
    # Control: with the old setting every file is compiled from source, so the
    # same check MUST fail. If it passes, it proves nothing.
    if docker run --rm -i --network none -e PYTHONPYCACHEPREFIX=/tmp/none --entrypoint python "$image" - < "$root/scripts/check_compiled_python.py" >/dev/null; then
      fail "control: the compiled-Python check passed with the compiled files hidden"
    else
      pass "control: the compiled-Python check fails when the compiled files are hidden"
    fi

    start_dir=$(mktemp -d)
    trap clean_up_start EXIT
    trap 'exit 130' INT TERM
    # The smallest settings that keep one job process warm: a worker name with
    # orchestration on (set above). Without a Fly identity the prewarm function
    # runs but has nothing to post.
    browser=(-e BROWSER_AGENT_NAME=image-check)
    # Christy's answer judge refuses to start without a provider key. "off" is
    # its documented switch; the start is the same apart from that check.
    phone=(-e PHONE_AGENT_NAME=image-check -e PHONE_COVERAGE_JUDGE=off)
    if job_process_starts "$start_dir/browser.log" "${browser[@]}"; then
      pass "browser lane: the ENTRYPOINT gets a job process ready (network none)"
    else
      fail "browser lane: no job process got ready (see the log above)"
    fi
    if job_process_starts "$start_dir/phone.log" "${phone[@]}"; then
      pass "phone lane: the ENTRYPOINT gets a job process ready (network none)"
    else
      fail "phone lane: no job process got ready (see the log above)"
    fi
    # The inbound call server has a start command of its own, in its Fly file.
    # "parked" is its own word for: loaded, one job process ready, nothing open.
    # Without a network its questions to the API go unanswered, so it stays there.
    if tr -d '\r' <"$ctx/fly.phone-inbound.toml" | grep -qxF '  entrypoint = ["python", "phone_inbound_worker.py", "start"]'; then
      start_args=(phone_inbound_worker.py start)
      start_also="phone_inbound inbound_parked"
      if job_process_starts "$start_dir/inbound.log" --entrypoint python \
        -e PHONE_AGENT_NAME=phone-inbound -e PHONE_INBOUND_MODE=true -e PHONE_COVERAGE_JUDGE=off; then
        pass "inbound server: its start command gets a job process ready and parks (network none)"
      else
        fail "inbound server: it did not get to its parking place (see the log above)"
      fi
      start_args=()
      start_also=""
    else
      fail "fly.phone-inbound.toml has another start command than the one checked here"
    fi
    # Control: the same start, but agent cannot be imported in a job process
    # (multiprocessing runs the start file there as __mp_main__); the main
    # process is untouched. The check MUST fail, and for this reason: Python's
    # own words for it have to be in the log.
    {
      cat "$ctx/worker_main.py"
      printf '\nif __name__ == "__mp_main__":\n    import sys\n\n    sys.modules["agent"] = None\n'
    } >"$start_dir/worker_main.py"
    chmod 755 "$start_dir"
    chmod 644 "$start_dir/worker_main.py"
    if job_process_starts "$start_dir/control.log" "${browser[@]}" \
      -v "$start_dir/worker_main.py:/app/worker_main.py:ro" >"$start_dir/control.out"; then
      fail "control: the start check passed although agent cannot be imported in a job process"
    elif grep -q "import of agent halted" "$start_dir/control.log"; then
      pass "control: the start check fails when agent cannot be imported in a job process"
    else
      cat "$start_dir/control.out"
      fail "control: the start check failed, but not because of the import (see the log above)"
    fi
  fi
fi

if [ "$failures" -ne 0 ]; then
  echo "validate-container: FAILED ($failures)"
  exit 1
fi
echo "validate-container: PASS"
