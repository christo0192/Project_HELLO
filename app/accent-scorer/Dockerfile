# syntax=docker/dockerfile:1

# Accent scorer (project-hello-accent-scorer, M060).
#
#  - Two stages. The builder installs PyTorch CPU from the PyTorch CPU index only (--index-url, no
#    deps, hashed), then every other runtime dependency from PyPI (hashed, --require-hashes), then
#    fetches the XLS-R 300M encoder at the pinned revision 13c621bf60edceade45b15915ef17bfbe73e4979
#    (config.json + model.safetensors only, never a pickle) into a Hugging Face cache and fails the
#    build unless both files match the sha256 and size pinned in tools/fetch_encoder.py.
#  - Python 3.12: the scorer core was produced and verified on CPython 3.12 and its numpy pin (2.5.5)
#    needs Python >= 3.12. Base image pinned by digest (the same python:3.12-slim-bookworm digest
#    app/r1-watch uses; bump on purpose, never by tag).
#  - No ffmpeg binary: the PyAV wheel bundles the FFmpeg libraries. The Silero VAD model ships inside
#    the faster-whisper wheel (faster_whisper/assets), so it is baked by the install.
#  - Runtime: non-root (uid/gid 10001), HF_HUB_OFFLINE=1 (and TRANSFORMERS_OFFLINE=1), the cache is
#    read-only for the runtime user. The last build step runs the self-check AS that user with no
#    network use: decode, VAD, F0 and the encoder all load and run on synthetic signals.
#  - No secret is baked: ACCENT_SCORER_TOKEN is a Fly secret.

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS builder

ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_ROOT_USER_ACTION=ignore \
    HF_HOME=/opt/hf \
    HF_HUB_DISABLE_TELEMETRY=1

WORKDIR /build
COPY requirements-torch.txt requirements.txt ./
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --require-hashes --no-deps --index-url https://download.pytorch.org/whl/cpu -r requirements-torch.txt \
    && /opt/venv/bin/pip install --no-cache-dir --require-hashes -r requirements.txt
COPY tools/fetch_encoder.py tools/fetch_encoder.py
RUN /opt/venv/bin/python tools/fetch_encoder.py \
    && test ! -e /opt/hf/hub/models--facebook--wav2vec2-xls-r-300m/snapshots/13c621bf60edceade45b15915ef17bfbe73e4979/pytorch_model.bin

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS runtime

ENV PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOME=/home/scorer \
    HF_HOME=/opt/hf \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    HF_HUB_DISABLE_TELEMETRY=1 \
    ACCENT_SCORER_TMP=/tmp/accent

RUN groupadd --gid 10001 scorer \
    && useradd --uid 10001 --gid 10001 --create-home --home-dir /home/scorer --shell /usr/sbin/nologin scorer \
    && mkdir -p /tmp/accent \
    && chown scorer:scorer /tmp/accent \
    && chmod 0700 /tmp/accent

WORKDIR /app
COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /opt/hf/hub /opt/hf/hub
COPY accent_scorer /app/accent_scorer
COPY reference_scores.json /app/reference_scores.json
RUN chmod -R a+rX,go-w /opt/hf /app

USER 10001:10001
RUN python -m accent_scorer.selfcheck
# The build id (first 12 characters of the commit SHA, from the deploy workflow), reported by /healthz
# so the workflow can check that the machine runs the build it just deployed. Set after the
# self-check so the heavy layers stay cached across builds.
ARG ACCENT_SCORER_BUILD=dev
ENV ACCENT_SCORER_BUILD=${ACCENT_SCORER_BUILD}
LABEL org.opencontainers.image.revision=${ACCENT_SCORER_BUILD}
EXPOSE 8080
CMD ["python", "-m", "accent_scorer"]
