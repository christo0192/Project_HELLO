# syntax=docker/dockerfile:1

# R1 Meet integrity watcher (project-hello-r1-watch).
#
#  - Three stages: the builder installs the fully pinned requirements into a venv and fetches the
#    runtime model files (MediaPipe x2, Silero VAD, AuraFace-v1 recognition) from their official
#    pinned URLs, verifying each sha256 and size against models.json (tools/fetch_models.py fails
#    the build on any mismatch). The voice-export stage exports the two speaker models (SpeechBrain
#    ECAPA, ReDimNet2) to ONNX from checksummed sources with PyTorch CPU and fails the build unless
#    the exported graph matches the original model (tools/export_voice_models.py, parity gate).
#    PyTorch never reaches the runtime image. No model binary lives in the repository.
#  - Build argument R1_WATCH_VOICE_EXPORTS (default "ecapa,redimnet2") lists the speaker models to
#    export; the watcher loads only the one R1_WATCH_VOICE_ENGINE names (default ecapa).
#  - Runtime: non-root (uid/gid 1000), only the service package, the venv and the models.
#  - Runtime system libraries, each needed, nothing else added (CI installs the same list):
#      libgl1        libGL.so.1, which OpenCV (imported by MediaPipe) links;
#      libglib2.0-0  libglib/libgthread, which OpenCV links;
#      libgles2      libGLESv2.so.2, which MediaPipe's libmediapipe.so links at load time;
#      libegl1       libEGL.so.1, likewise linked by libmediapipe.so.
#    The GLES/EGL pair only has to resolve at load: both MediaPipe graphs run on the CPU delegate
#    (no display, no GPU). tests/test_system_libraries.py fails naming any library that does not
#    resolve. No PortAudio: the watcher never opens an audio device, and
#    r1_watch.engines.face.import_mediapipe keeps MediaPipe's microphone helper (the sounddevice
#    package) from being imported at all.
#  - Supply chain (task B4): the base image is pinned by digest (python:3.12-slim-bookworm as of
#    2026-12-11; bump the digest on purpose, never by tag), and every pip install runs with
#    --require-hashes against hash-pinned requirements. The PyTorch stage takes torch and torchaudio
#    from the PyTorch CPU index with --index-url only; nothing else can come from that index.
#  - No secret is baked: every secret arrives as a Fly secret at run time; the process refuses to
#    start (exit 78) when one is missing.

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS builder

ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_ROOT_USER_ACTION=ignore

WORKDIR /build
COPY requirements.txt models.json ./
COPY tools/fetch_models.py tools/fetch_models.py
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --require-hashes -r requirements.txt
RUN /opt/venv/bin/python tools/fetch_models.py --dest /opt/models

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS voice-export

ARG R1_WATCH_VOICE_EXPORTS=ecapa,redimnet2
ENV PIP_DISABLE_PIP_VERSION_CHECK=1     PIP_NO_CACHE_DIR=1     PIP_ROOT_USER_ACTION=ignore

WORKDIR /export
COPY requirements-export-torch.txt requirements-export.txt models.json ./
# PyTorch CPU from the PyTorch index ONLY (--index-url, no deps), then the rest from PyPI; both hashed
RUN python -m venv /opt/export \
    && /opt/export/bin/pip install --no-cache-dir --require-hashes --no-deps --index-url https://download.pytorch.org/whl/cpu -r requirements-export-torch.txt \
    && /opt/export/bin/pip install --no-cache-dir --require-hashes -r requirements-export.txt
COPY tools/fetch_models.py tools/export_voice_models.py tools/
COPY r1_watch/__init__.py r1_watch/media.py r1_watch/observations.py r1_watch/vad.py r1_watch/
COPY r1_watch/engines/__init__.py r1_watch/engines/voice.py r1_watch/engines/
RUN /opt/export/bin/python tools/export_voice_models.py --dest /opt/voice --engines "${R1_WATCH_VOICE_EXPORTS}"

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS runtime

ARG R1_WATCH_BUILD=dev
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOME=/home/watch \
    MPLCONFIGDIR=/tmp/matplotlib \
    R1_WATCH_MODEL_DIR=/app/models \
    R1_WATCH_BUILD=${R1_WATCH_BUILD}

RUN apt-get update \
    && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libgles2 libegl1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 watch \
    && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/watch watch

WORKDIR /app
COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /opt/models /app/models
COPY --from=voice-export /opt/voice/ /app/models/
COPY r1_watch /app/r1_watch

USER 1000:1000
# Fails the build when the runtime user cannot read a model file (they are copied from stages that
# run as root; an owner-only file would only show up as every engine failing at start).
RUN python -c "import os, sys; d = '/app/models'; bad = sorted(f for f in os.listdir(d) if not os.access(os.path.join(d, f), os.R_OK)); sys.exit('model files the runtime user cannot read: ' + ', '.join(bad)) if bad or not os.listdir(d) else None"
EXPOSE 8080
CMD ["python", "-m", "r1_watch"]
