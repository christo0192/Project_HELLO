# syntax=docker/dockerfile:1

# R1 Meet integrity watcher (project-hello-r1-watch).
#
#  - Two stages: the builder installs the fully pinned requirements into a venv and fetches the
#    three model files from their official pinned URLs, verifying each sha256 and size against
#    models.json (tools/fetch_models.py fails the build on any mismatch). No model binary lives
#    in the repository.
#  - Runtime: non-root (uid/gid 1000), only the service package, the venv and the models.
#  - libgl1 + libglib2.0-0: OpenCV, which MediaPipe imports. Nothing else is added. No PortAudio:
#    the watcher never opens an audio device, and r1_watch.engines.face.import_mediapipe keeps
#    MediaPipe's microphone helper (the sounddevice package) from being imported at all.
#  - No secret is baked: every secret arrives as a Fly secret at run time; the process refuses to
#    start (exit 78) when one is missing.

FROM python:3.12-slim-bookworm AS builder

ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_ROOT_USER_ACTION=ignore

WORKDIR /build
COPY requirements.txt models.json ./
COPY tools/fetch_models.py tools/fetch_models.py
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt
RUN /opt/venv/bin/python tools/fetch_models.py --dest /opt/models

FROM python:3.12-slim-bookworm AS runtime

ARG R1_WATCH_BUILD=dev
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOME=/home/watch \
    MPLCONFIGDIR=/tmp/matplotlib \
    R1_WATCH_MODEL_DIR=/app/models \
    R1_WATCH_BUILD=${R1_WATCH_BUILD}

RUN apt-get update \
    && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 watch \
    && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/watch watch

WORKDIR /app
COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /opt/models /app/models
COPY r1_watch /app/r1_watch

USER 1000:1000
EXPOSE 8080
CMD ["python", "-m", "r1_watch"]
