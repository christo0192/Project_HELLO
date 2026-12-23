"""Settings, read once from the environment at start.

Secrets (ACCENT_SCORER_TOKEN) are Fly secrets, never fly.toml values. A missing or short token, or a
missing / malformed ALLOWED_AUDIO_HOST, does not stop the process (so /healthz still answers and the
model still loads), but every POST /v1/score answers 503 `not_configured` until it is fixed.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass

MODEL_VERSION = "xlsr16-s2-p5-v1"

MIN_TOKEN_CHARS = 32
MAX_URLS = 6
MAX_KEY_CHARS = 200
MAX_URL_CHARS = 4096
MAX_BODY_BYTES = 64 * 1024
# Same cap as the API's RECORDING_MAX_BYTES (25 MiB): enforced while the bytes stream in.
MAX_FILE_BYTES = 26_214_400
# Decoded-duration caps (a decompression guard and the memory bound): one recording, and all of them.
# Memory at the cap (redo this sum before raising either cap; tests/test_memory_budget.py pins it):
#  - scorer._frames_rms (numeric path, not to be changed) builds, over the whole joined audio of ONE
#    channel at a time, an int64 index matrix of RMS_WIN / RMS_HOP = 3 entries per sample (24 bytes per
#    sample) plus at most two float32 copies of the same size alive together (24 bytes): about 48 bytes
#    per 16 kHz sample = 768 kB per second of audio, so about 1.84 GB at 2,400 s;
#  - the decoded calls (int16, both channels, the per-call list and the joined copy) and the VAD's
#    float32 copy of the left channel: about 0.19 MB per second, so about 0.46 GB at 2,400 s;
#  - the encoder, torch and the rest of the process: about 1.5 GB (the core's measured peak with the
#    encoder loaded is 2.38 GB on a 9-minute-speech candidate).
# About 3.8 GB in all at 2,400 s, well inside the 8 GB machine (fly.toml). At the old 4,800 s cap the
# RMS step alone needed about 3.7 GB and a 4 GB machine was killed.
MAX_FILE_AUDIO_S = 1800.0
MAX_TOTAL_AUDIO_S = 2400.0
SAMPLE_RATE = 16000
RMS_STEP_BYTES_PER_SAMPLE = 48
DECODED_BYTES_PER_SECOND = 192_000
PROCESS_BASE_GB = 1.5


def peak_memory_estimate_gb(total_audio_s: float) -> float:
    """The documented estimate above, in GB (10^9 bytes), for a candidate with this much decoded audio."""
    rms = RMS_STEP_BYTES_PER_SAMPLE * SAMPLE_RATE * total_audio_s
    arrays = DECODED_BYTES_PER_SECOND * total_audio_s
    return (rms + arrays) / 1e9 + PROCESS_BASE_GB
# The researcher's recommended production cap: the first 6 minutes of the candidate's kept speech.
# The cap is not part of the validated model (it changed 1 of the 30 rated scores, by 0.14 SD).
MAX_SPEECH_S = 360.0
# Hard wall-clock limit per request, from acceptance to the result line.
WALL_LIMIT_S = 240.0
HEARTBEAT_S = 5.0
RETRY_AFTER_S = 30
SIGNED_PATH_PREFIX = "/storage/v1/object/sign/recordings_v2/"

_HOST_RE = re.compile(r"^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")


def valid_host(host: str | None) -> bool:
    """A bare DNS host name (lowercase, at least one dot): no scheme, port, path or userinfo."""
    return bool(host) and _HOST_RE.match(host) is not None


@dataclass(frozen=True)
class Settings:
    token: str | None
    allowed_host: str | None
    port: int = 8080
    threads: int = 2
    heartbeat_s: float = HEARTBEAT_S
    wall_limit_s: float = WALL_LIMIT_S
    max_file_bytes: int = MAX_FILE_BYTES
    max_speech_s: float = MAX_SPEECH_S
    max_file_audio_s: float = MAX_FILE_AUDIO_S
    max_total_audio_s: float = MAX_TOTAL_AUDIO_S
    tmp_dir: str | None = None
    build: str = "dev"

    @property
    def token_ok(self) -> bool:
        return isinstance(self.token, str) and len(self.token) >= MIN_TOKEN_CHARS

    @property
    def host_ok(self) -> bool:
        return valid_host(self.allowed_host)

    @property
    def configured(self) -> bool:
        return self.token_ok and self.host_ok


def _int(name: str, default: int, lo: int, hi: int) -> int:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return min(max(value, lo), hi)


def _build(raw: str | None) -> str:
    """The image's build id (the deploy workflow passes the first 12 characters of the commit SHA)."""
    return raw if raw and re.fullmatch(r"[0-9A-Za-z._-]{1,40}", raw) else "dev"


def load_settings() -> Settings:
    host = (os.environ.get("ALLOWED_AUDIO_HOST") or "").strip()
    return Settings(
        token=os.environ.get("ACCENT_SCORER_TOKEN") or None,
        # Written exactly (lowercase); anything else is refused as not configured.
        allowed_host=host or None,
        port=_int("ACCENT_SCORER_PORT", 8080, 1, 65535),
        threads=_int("ACCENT_SCORER_THREADS", os.cpu_count() or 2, 1, 64),
        tmp_dir=os.environ.get("ACCENT_SCORER_TMP") or None,
        build=_build(os.environ.get("ACCENT_SCORER_BUILD")),
    )
