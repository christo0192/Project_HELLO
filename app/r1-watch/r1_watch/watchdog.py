"""The event loop is watched, and no background task dies silently (task B4, step 4).

``Supervisor`` is one per process (the ``Watcher`` owns it):

- ``spawn(coro, word)`` starts a background task, keeps a strong reference until it ends (asyncio
  holds only a weak one, so an unreferenced task can be collected mid-run), and when it ends with an
  exception logs ``r1_watch_task_failed`` with ``task=<word>`` (a closed word naming the loop) and
  ``error=<the exception's class as a closed word>``. Never the exception's text: it can hold a URL,
  an id or a header. Counted in ``failures`` (and per word in ``by_task``).
- ``exception_handler`` replaces asyncio's default handler, which prints the message and the whole
  traceback (reprs of URLs, ids, request objects) to stderr: anything unhandled that reaches the loop
  (a callback, a task nobody awaited) is logged the same way as ``task=loop_callback``.
- ``watch_loop()`` measures how late the loop wakes up every ``interval_s``: ``loop_lag_max_ms`` (the
  worst since the last ``take_lag_max()``) and ``lag_events`` (wake-ups later than ``lag_warn_ms``);
  ``r1_watch_loop_lag`` at most once a minute.
- ``start_thread()`` runs a daemon thread that sees a loop which does not wake at all (blocked by a
  synchronous call or a deadlock, as C1 was): ``r1_watch_loop_blocked`` once per stall, with how long
  it has been blocked, and ``stalls`` counted. A blocked loop cannot log for itself.

The health rows carry ``loop_lag_max_ms`` and ``task_failures`` (contracts v1.7 R30, R34, R35) unless
``R1_WATCH_HEALTH_EXTRAS=0``: an API older than R30 refuses them as unknown health fields, so that
switch is the way back while such an API is live. The counters and the log lines are there either way.
"""

from __future__ import annotations

import asyncio
import re
import threading
import time
from collections.abc import Callable, Coroutine
from typing import Any

from .contracts import is_closed_word

LAG_WARN_MS = 1_000
LAG_LOG_EVERY_S = 60.0
STALL_S = 5.0
INTERVAL_S = 0.5


def error_word(exc: BaseException | None) -> str:
    """``KeyError`` -> ``key_error``: the class only (code, never data), as a closed word."""
    if exc is None:
        return "unknown"
    snake = re.sub(r"(?<!^)(?=[A-Z])", "_", type(exc).__name__).lower()
    snake = re.sub(r"[^a-z0-9_]", "_", snake).strip("_")[:32]
    return snake if is_closed_word(snake) else "unknown"


class Supervisor:
    def __init__(self, log: Any, *, clock: Callable[[], float] = time.monotonic) -> None:
        self._log = log
        self._clock = clock
        self._lock = threading.Lock()
        self._tasks: set[asyncio.Task[Any]] = set()
        self.failures = 0
        self.by_task: dict[str, int] = {}
        self.loop_lag_max_ms = 0
        self._lag_window_ms = 0
        self.lag_events = 0
        self.stalls = 0
        self._heartbeat = clock()
        self._last_lag_log = -LAG_LOG_EVERY_S
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    # ── background tasks ────────────────────────────────────────────────

    def spawn(self, coro: Coroutine[Any, Any, Any], word: str, *, loop: asyncio.AbstractEventLoop | None = None) -> asyncio.Task[Any]:
        if not is_closed_word(word):
            raise ValueError("task word must be a closed word")
        task = (loop or asyncio.get_running_loop()).create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(lambda t: self._done(t, word))
        return task

    @property
    def running(self) -> int:
        return len(self._tasks)

    def _done(self, task: asyncio.Task[Any], word: str) -> None:
        self._tasks.discard(task)
        if task.cancelled():
            return
        exc = task.exception()  # marks it retrieved: asyncio will not report it again
        if exc is not None:
            self.failure(word, exc)

    def failure(self, word: str, exc: BaseException | None) -> None:
        with self._lock:
            self.failures += 1
            self.by_task[word] = self.by_task.get(word, 0) + 1
        self._log.error("r1_watch_task_failed", task=word, error=error_word(exc), count=self.failures)

    def exception_handler(self, loop: asyncio.AbstractEventLoop, context: dict[str, Any]) -> None:
        self.failure("loop_callback", context.get("exception"))

    def install(self, loop: asyncio.AbstractEventLoop | None = None) -> None:
        (loop or asyncio.get_running_loop()).set_exception_handler(self.exception_handler)

    # ── event-loop lag ──────────────────────────────────────────────────

    def take_lag_max(self) -> int:
        """The worst lag since the last call (one health row's window), then reset."""
        with self._lock:
            value, self._lag_window_ms = self._lag_window_ms, 0
        return value

    def note_lag(self, lag_ms: int) -> None:
        lag_ms = max(0, int(lag_ms))
        with self._lock:
            self.loop_lag_max_ms = max(self.loop_lag_max_ms, lag_ms)
            self._lag_window_ms = max(self._lag_window_ms, lag_ms)
            late = lag_ms >= LAG_WARN_MS
            if late:
                self.lag_events += 1
        if late and self._clock() - self._last_lag_log >= LAG_LOG_EVERY_S:
            self._last_lag_log = self._clock()
            self._log.warn("r1_watch_loop_lag", lag_ms=lag_ms, count=self.lag_events)

    async def watch_loop(self, interval_s: float = INTERVAL_S) -> None:
        while True:
            start = self._clock()
            self._heartbeat = start
            await asyncio.sleep(interval_s)
            now = self._clock()
            self._heartbeat = now
            self.note_lag(int((now - start - interval_s) * 1000))

    # ── a loop that does not wake at all ────────────────────────────────

    def check_stall(self, stall_s: float, stalled: bool) -> bool:
        """One check of the thread: returns whether the loop is (still) stalled."""
        behind = self._clock() - self._heartbeat
        if behind >= stall_s:
            if not stalled:
                with self._lock:
                    self.stalls += 1
                self._log.error("r1_watch_loop_blocked", blocked_s=int(behind), count=self.stalls)
            return True
        return False

    def start_thread(self, stall_s: float = STALL_S, every_s: float = 1.0) -> None:
        if self._thread is not None:
            return
        self._heartbeat = self._clock()

        def run() -> None:
            stalled = False
            while not self._stop.wait(every_s):
                stalled = self.check_stall(stall_s, stalled)

        self._thread = threading.Thread(target=run, name="r1-watch-loop-watchdog", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
