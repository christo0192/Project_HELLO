"""Structured logging with closed event words and bounded numbers only (design section 11).

A log line is one JSON object on stdout: ``{"ts": ..., "level": ..., "event": ..., <fields>}``.
The guarantees are structural, not a matter of care at each call site:

- ``event`` must be one of ``EVENTS``; anything else is logged as ``r1_watch_log_invalid``.
- A field key must be a closed word and must not name an identifier (``id``, ``*_id``,
  ``booking``, ``participant``, ``url``, ``name``, ``email``, ``secret``, ``token``...).
- A field value must be a bool, a finite number within +-1e12, or a closed word
  (``^[a-z][a-z0-9_]{0,31}$``). UUIDs, URLs, names and free text cannot pass that pattern.

Anything that fails is dropped and counted in ``dropped``. Frames, embeddings, names, booking ids,
participant ids and URLs therefore never reach a log line.
"""

from __future__ import annotations

import json
import math
import sys
import threading
import time
from collections.abc import Callable
from typing import Any, TextIO

from .contracts import is_closed_word

EVENTS = frozenset(
    {
        # lifecycle
        "r1_watch_started",
        "r1_watch_config_invalid",
        "r1_watch_engines_ready",
        "r1_watch_engine_failed",
        "r1_watch_wake",
        "r1_watch_idle_exit",
        "r1_watch_shutdown",
        "r1_watch_live_poll_failed",
        # sockets (design section 11)
        "r1_watch_bound",
        "r1_watch_rebound",
        "r1_watch_bind_failed",
        "r1_watch_lost",
        "r1_watch_ended",
        "r1_watch_epoch_superseded",
        "r1_watch_sig_reject",
        "r1_watch_rate_limited",
        "r1_watch_auth_reject",
        "r1_watch_capacity_full",
        "r1_watch_not_ready",
        "r1_watch_bot_mismatch",
        "r1_watch_socket_error",
        "r1_watch_message_invalid",
        "r1_watch_backpressure",
        "r1_watch_lag_high",
        "r1_watch_decode_errors",
        # identity and rules
        "r1_watch_candidate_established",
        "r1_watch_candidate_unclear",
        "r1_watch_enrol_restarted",
        "r1_watch_flag",
        "r1_watch_flag_dropped",
        "r1_watch_rule_cap",
        "r1_watch_after_check",
        "r1_watch_identity_engines",
        "r1_watch_capture_capped",
        "r1_watch_capture_swept",
        "r1_watch_identity_summary",
        # API traffic
        "r1_watch_api_error",
        "r1_watch_still_failed",
        "r1_watch_stills_skipped",
        "r1_watch_health_failed",
        # slice 1 (Lexy camera truth): presence posts (change, failure, socket summary)
        "r1_watch_presence",
        "r1_watch_erased",
        # vision bundle: scene notes (per call, per look and keep, socket summary; closed words only)
        "r1_watch_scene",
        # later tasks (kept closed now so the list is the single source)
        "r1_watch_capture_deleted",
        "r1_watch_compose_done",
        "r1_watch_compose_failed",
        "r1_watch_postcall_done",
        "r1_watch_postcall_failed",
        "r1_watch_vlm_call",
        "r1_watch_vlm_fallback",
        "r1_watch_postcall_accepted",
        "r1_watch_compose_accepted",
        "r1_watch_eval_capture_capped",
        "r1_watch_eval_swept",
        "r1_watch_jobs_swept",
        "r1_watch_log_invalid",
        # task B4 step 4: the event loop and the background tasks
        "r1_watch_task_failed",
        "r1_watch_loop_lag",
        "r1_watch_loop_blocked",
    }
)

LEVELS = ("debug", "info", "warn", "error")

_FORBIDDEN_KEY_PARTS = (
    "booking",
    "participant",
    "url",
    "name",
    "email",
    "secret",
    "token",
    "key",
    "signature",
    "header",
    "embedding",
    "path",
)


def _key_allowed(key: str) -> bool:
    if not is_closed_word(key) or key in ("ts", "level", "event", "id") or key.endswith("_id"):
        return False
    return not any(part in key for part in _FORBIDDEN_KEY_PARTS)


def _value_allowed(value: Any) -> Any:
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value if abs(value) <= 1e12 else None
    if isinstance(value, float):
        return round(value, 3) if math.isfinite(value) and abs(value) <= 1e12 else None
    if is_closed_word(value):
        return value
    return None


class StructuredLogger:
    def __init__(self, stream: TextIO | None = None, clock: Callable[[], float] = time.time) -> None:
        self._stream = stream
        self._clock = clock
        self._lock = threading.Lock()
        self.lines_written = 0
        self.sink: Callable[[dict[str, Any]], None] | None = None

    def emit(self, level: str, event: str, **fields: Any) -> dict[str, Any]:
        if level not in LEVELS:
            level = "info"
        record: dict[str, Any] = {"ts": round(self._clock(), 3), "level": level}
        dropped = 0
        if event not in EVENTS:
            record["event"] = "r1_watch_log_invalid"
            dropped += 1
        else:
            record["event"] = event
        for key, value in fields.items():
            clean = _value_allowed(value) if _key_allowed(key) else None
            if clean is None:
                dropped += 1
                continue
            record[key] = clean
        if dropped:
            record["dropped"] = dropped
        line = json.dumps(record, separators=(",", ":"), sort_keys=False)
        with self._lock:
            stream = self._stream or sys.stdout
            stream.write(line + "\n")
            stream.flush()
            self.lines_written += 1
            if self.sink is not None:
                self.sink(record)
        return record

    def info(self, event: str, **fields: Any) -> dict[str, Any]:
        return self.emit("info", event, **fields)

    def warn(self, event: str, **fields: Any) -> dict[str, Any]:
        return self.emit("warn", event, **fields)

    def error(self, event: str, **fields: Any) -> dict[str, Any]:
        return self.emit("error", event, **fields)


log = StructuredLogger()
