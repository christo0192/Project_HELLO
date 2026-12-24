"""One JSON line per event on stdout. Callers pass only counts, codes, durations and hashes."""

from __future__ import annotations

import json
import sys
import time


def log(event: str, **fields) -> None:
    line = {"ts": round(time.time(), 3), "svc": "accent-scorer", "event": event, **fields}
    sys.stdout.write(json.dumps(line, separators=(",", ":"), default=str) + "\n")
    sys.stdout.flush()
