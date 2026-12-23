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
MAX_FILE_AUDIO_S = 2400.0
MAX_TOTAL_AUDIO_S = 4800.0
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


def load_settings() -> Settings:
    host = (os.environ.get("ALLOWED_AUDIO_HOST") or "").strip()
    return Settings(
        token=os.environ.get("ACCENT_SCORER_TOKEN") or None,
        # Written exactly (lowercase); anything else is refused as not configured.
        allowed_host=host or None,
        port=_int("ACCENT_SCORER_PORT", 8080, 1, 65535),
        threads=_int("ACCENT_SCORER_THREADS", os.cpu_count() or 2, 1, 64),
        tmp_dir=os.environ.get("ACCENT_SCORER_TMP") or None,
    )
