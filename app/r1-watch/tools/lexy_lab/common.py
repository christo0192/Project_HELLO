"""Run folders, disk checks, API keys and small statistics shared by every mode.

Keys come only from the environment (``DEEPSEEK_API_KEY`` / ``R1_WATCH_DEEPSEEK_API_KEY`` and
``GEMINI_API_KEY`` / ``R1_WATCH_GEMINI_API_KEY``; for ``talk`` also ``SARVAM_API_KEY`` and
``INWORLD_API_KEY``). A key is never printed, logged or written: the
lab reports only which variable NAMES are set, and ``redact`` scrubs a key out of any text that
might echo it (a provider's error message, for example).
"""

from __future__ import annotations

import json
import os
import shutil
from collections.abc import Iterable, Mapping, Sequence
from datetime import datetime
from pathlib import Path
from typing import Any

DEFAULT_RUNS = Path(r"C:\tmp\lexy-vision\lab-runs")
MIN_FREE_MB_FOR_FRAMES = 150

#: provider -> environment variable names, in the order they are read
#: (one name per line: the repository's secret scan reads "NAME", "R1_NAME" on one line as a value)
KEY_NAMES: dict[str, tuple[str, ...]] = {
    "deepseek": (
        "DEEPSEEK_API_KEY",
        "R1_WATCH_DEEPSEEK_API_KEY",
    ),
    "gemini": (
        "GEMINI_API_KEY",
        "R1_WATCH_GEMINI_API_KEY",
    ),
    "sarvam": ("SARVAM_API_KEY",),
    "inworld": ("INWORLD_API_KEY",),
}


def key_for(provider: str, env: Mapping[str, str] | None = None) -> str | None:
    """The API key for a provider family, or None. Never print what this returns."""
    env = os.environ if env is None else env
    for name in KEY_NAMES.get(provider, ()):
        value = (env.get(name) or "").strip()
        if value:
            return value
    return None


def key_names_set(env: Mapping[str, str] | None = None) -> list[str]:
    env = os.environ if env is None else env
    return [name for names in KEY_NAMES.values() for name in names if (env.get(name) or "").strip()]


def redact(text: str, secrets: Iterable[str | None]) -> str:
    for secret in secrets:
        if secret and len(secret) >= 4:
            text = text.replace(secret, "[key]")
    return text


def all_keys(env: Mapping[str, str] | None = None) -> list[str]:
    env = os.environ if env is None else env
    return [(env.get(name) or "").strip() for names in KEY_NAMES.values() for name in names if (env.get(name) or "").strip()]


def run_dir(root: Path, mode: str, now: datetime | None = None) -> Path:
    stamp = (now or datetime.now()).strftime("%Y%m%d-%H%M%S")
    path = Path(root) / f"{stamp}-{mode}"
    path.mkdir(parents=True, exist_ok=True)
    return path


def free_mb(path: Path) -> float:
    """Free space on the drive that holds ``path`` (the nearest existing parent)."""
    p = Path(path).resolve()
    while not p.exists() and p != p.parent:
        p = p.parent
    return shutil.disk_usage(p).free / (1024 * 1024)


def frames_allowed(path: Path, min_mb: float = MIN_FREE_MB_FOR_FRAMES) -> tuple[bool, float]:
    free = free_mb(path)
    return free >= min_mb, free


def pct(values: Sequence[float], q: float) -> float | None:
    """Nearest-rank percentile (q in 0..1), or None for no values."""
    if not values:
        return None
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round(q * (len(ordered) - 1)))))
    return ordered[idx]


def median(values: Sequence[float]) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    mid = len(ordered) // 2
    return ordered[mid] if len(ordered) % 2 else (ordered[mid - 1] + ordered[mid]) / 2


def fmt_s(ms: float | None) -> str:
    return "n/a" if ms is None else f"{ms / 1000:.2f} s"


class JsonlWriter:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._fh = open(path, "a", encoding="utf-8")  # noqa: SIM115 - closed by close()

    def write(self, record: Mapping[str, Any]) -> None:
        self._fh.write(json.dumps(record, ensure_ascii=False) + "\n")
        self._fh.flush()

    def close(self) -> None:
        self._fh.close()
