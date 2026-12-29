# syntax=docker/dockerfile:1

# Multi-stage build for the LiveKit Agents voice worker.
#
# Truthful boundaries:
#  - Non-root runtime (uid/gid 1000), writable bounded HOME/cache, minimal copy
#    context (worker sources only; no .env, VCS, venv, caches, tests, docs).
#  - Production entrypoint is `python worker_main.py start` (not `dev`), a tiny
#    launcher that imports agent.py so that agent.py is read compiled.
#  - No HEALTHCHECK and no fake readiness server: the SDK worker does not
#    expose an HTTP readiness endpoint, and provider-connected behavior (job
#    drain on SIGTERM) is owner-verified at runtime, not claimed here.
#  - No custom VAD or local turn-detector model is bundled; turn handling uses
#    LiveKit Agents defaults to stay within the low-memory worker budget.
#  - Direct pins only (requirements.txt, plus pyrnnoise==0.4.5 installed
#    --no-deps in the builder stage below); this is not a full lock.

# Stage 1: resolve and install pinned direct dependencies in an isolated venv.
FROM python:3.12-slim AS builder

ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_ROOT_USER_ACTION=ignore

WORKDIR /build

COPY requirements.txt ./
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt

# Phone-path noise suppression (noise_suppression.py): pyrnnoise is installed
# ONLY for the librnnoise.so it bundles (manylinux1_x86_64 wheel, no build
# step), which noise_suppression.py binds via ctypes WITHOUT importing
# pyrnnoise. --no-deps on purpose: its declared deps (audiolab, matplotlib,
# click, tqdm) serve only its CLI/wav helpers, which the worker never imports,
# and would add a plotting stack to a memory-bounded image. The one runtime
# dependency the denoiser does need, numpy, is already an unconditional
# requirement of livekit-agents==1.6.4 (Requires-Dist: numpy>=1.26.0).
# Pinned exactly here rather than in requirements.txt, because a
# requirements line cannot carry --no-deps (see the note there).
RUN /opt/venv/bin/pip install --no-cache-dir --no-deps pyrnnoise==0.4.5

# COMPILED PYTHON (1 of 3): the packages. Every start used to compile all Python
# again, in three processes in turn. pip's own compiled files depend on file
# times; `unchecked-hash` ones do not, so -f replaces them. Done in this stage so
# that the venv enters the image once. A third-party file that does not compile
# must not stop a deploy: Python then reads that one from source, as before.
RUN /opt/venv/bin/python -m compileall -q -j 0 -f --invalidation-mode unchecked-hash /opt/venv/lib \
    || echo "NOTE: some third-party files did not compile; they load from source"

# Stage 2: minimal runtime image with the venv and worker sources only.
FROM python:3.12-slim AS runtime

# No PYTHONPYCACHEPREFIX here: it also moves where Python READS compiled files
# from, so all the ones in this image would be ignored. PYTHONDONTWRITEBYTECODE
# stays: the image brings its compiled files, and uid 1000 cannot (and should not)
# write next to the sources. A missing or unreadable one is read from source.
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOME=/home/agent \
    XDG_CACHE_HOME=/home/agent/.cache

WORKDIR /app

# Non-root application user (uid/gid 1000) with a writable bounded home/cache.
RUN groupadd --gid 1000 agent \
    && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/agent agent \
    && mkdir -p /home/agent/.cache \
    && chown -R 1000:1000 /home/agent

# COMPILED PYTHON (2 of 3): the standard library. python:3.12-slim ships it
# without compiled files. Before the worker sources, so this layer is reused.
RUN python -m compileall -q -j 0 -f --invalidation-mode unchecked-hash \
    -x '/(site-packages|idlelib|turtledemo|tkinter|lib2to3|ensurepip)/' /usr/local/lib/python3.12

COPY --from=builder /opt/venv /opt/venv

# Worker sources only — the build context excludes everything else
# (see .dockerignore). No .env is ever copied into the image.
#
# This list is the EXACT first-party import closure of the entrypoint
# (transitively via `import phone`, `import persistence`, etc.), and nothing
# more. It is enforced statically, not by convention:
# scripts/docker_import_closure.py — run by scripts/validate-container.sh in
# CI — derives the closure ROOT from this final stage's JSON ENTRYPOINT below
# (never hardcoded; FROM resets ENTRYPOINT, so an earlier stage's does not
# count), AST-walks the transitive closure from it, and fails the build
# contract if any transitively-imported local module is not COPY'd here in the
# final stage, if a secret/env file is, if the destination does not resolve to
# /app, or if the EFFECTIVE final WORKDIR is not where the entrypoint script
# resolves. The last two are the same outage in different disguises: modules
# outside the interpreter search path, and modules in /app with the
# interpreter started somewhere else
# (`python: can't open file '/srv/agent.py'`). phone.py was added in P4a
# (`import phone` in agent.py) and MUST ship, or the worker dies at startup
# with `ModuleNotFoundError: No module named 'phone'`.
# phone_canary.py was added the same way (`import phone_canary` in agent.py,
# for the Canary-1 branch) and ships for the same reason: an armed worker that
# cannot import it crash-loops at startup instead of refusing a dispatch.
# recording.py + recording_api.py were added the same way (`import recording`,
# `import recording_api` in agent.py, for the PR A in-worker recording glue) and
# MUST ship for the same reason — a worker that cannot import them crash-loops at
# startup even though recording is gated OFF unless RECORDING_PROVIDER=worker.
# worker_ready_api.py was added the same way (`import worker_ready_api` in
# agent.py, for the PR B on-demand orchestration readiness ping) and MUST ship
# for the same reason — a worker that cannot import it crash-loops at startup
# even though the ping is gated OFF unless WORKER_ORCHESTRATION=worker.
# noise_suppression.py was added the same way (`import noise_suppression` in
# agent.py, for phone-path RNNoise) and MUST ship for the same reason — a worker
# that cannot import it crash-loops at startup even though suppression is
# switchable OFF with PHONE_NOISE_SUPPRESSION=off.
# endpointing_phase.py (M014 PR-B: per-question minimum endpointing) was added the
# same way (`import endpointing_phase` in agent.py) and MUST ship for the same
# reason — a worker that cannot import it crash-loops at startup even though the
# per-question minimum is switchable OFF with PHONE_OPEN_ANSWER_MIN_DELAY_SEC=0.3.
# Deliberately excluded (not on the runtime import path): voice_quality_harness.py,
# model_governance/, tests/ — see .dockerignore.
# Limitation: the static closure resolves absolute, relative, and literal-string
# dynamic imports (importlib.import_module("x")/__import__("x")); a first-party
# module pulled in only via a computed/non-literal import name cannot be seen
# statically and must be added here by hand.
COPY agent.py closing.py noise_suppression.py endpointing_phase.py gate_judge.py observability.py persistence.py phone.py phone_canary.py phone_m036_bundle.py phone_question_slots.py phone_recovery.py phone_repair_ledger.py phone_speech_admission.py phone_speech_yield.py phone_answer_assembly.py phone_early_answers.py phone_missed_answer.py phone_doubt_ask.py phone_candidate_qna_hold.py phone_turn_reader.py phone_part_gates.py phone_auto_parts.py phone_part_rules.py phone_inbound.py phone_interest.py phone_stale_cancel.py phone_stt.py phone_tts.py phone_stt_shadow.py phone_warm_facts.py phone_casual_acks.py prompting.py provenance.py provider_resilience.py recording.py recording_api.py worker_ready_api.py r1_context.py r1_lines.py r1_llm.py r1_persistence.py r1_phases.py r1_structured_script.py r1_structured_conductor.py r1_structured_estimate.py r1_structured_lines.py r1_structured_prompts.py r1_structured_guard.py r1_structured_held.py r1_structured_left.py r1_structured_session.py r1_routing.py r1_session.py r1_commitment.py r1_content.py r1_stages.py r1_staged_content.py r1_end_intent.py r1_turn_reader.py r1_guard.py r1_icebreaker.py r1_negotiation.py r1_personas.py r1_temperament.py r1_prompts.py r1_replies.py r1_roleplay.py r1_scheduler.py r1_script.py r1_text.py r1_tracker.py r1_world.py r1_latency.py r1_linecache.py r1_face_lines.py r1_face_presence.py r1_face_episode.py r1_identity_episode.py r1_identity_presence.py r1_tts.py r1_sarvam.py r1_inworld.py r1_recorder.py r1_video_encoder.py r1_speculate.py r1_meet.py r1_meet_media.py r1_meet_integrity.py r1_lexy_sight.py r1_lexy_scene.py r1_lexy_compliment.py phone_inbound_worker.py ./

# The launcher (root of the import closure above). On its own line: the COPY of
# agent.py must stay one line, and other branches change that line.
COPY worker_main.py ./

# COMPILED PYTHON (3 of 3): our own files, as root, after the last COPY. A file
# that does not compile stops the build here instead of the worker at its start.
# `unchecked-hash`: a .py edited inside a running machine is NOT picked up.
RUN python -m compileall -q -f --invalidation-mode unchecked-hash /app

USER 1000:1000

# Production worker command. `dev`/`console` are development modes and are not
# exposed as the container default.
ENTRYPOINT ["python", "worker_main.py", "start"]
