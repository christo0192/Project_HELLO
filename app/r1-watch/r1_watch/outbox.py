"""Per-call ordered delivery of map writes, flags and stills to the API (design section 9).

- ``put`` never blocks and never awaits: the websocket receive loop and the analysis thread hand
  over work and move on.
- One task delivers operations in order. A transient failure (after the client's own retries)
  holds the operation at the head and retries with a growing delay (5 s doubling to 60 s): while
  the call is live, and after it ended for up to ``drain_s`` (default 15 min). Then the rest is
  dropped and counted. Flags are idempotent on ``detection_id``, so a retry never duplicates.
- ``stale_epoch`` closes the socket (another machine owns the booking) and drops the queue;
  ``erased`` drops everything for the booking; a refused or invalid start drops its later
  ``end`` and stills.
- ``no_session`` (contracts v1.4 R14: the attempt is not bound yet) holds the item at the head until
  ``session_known()`` is called (the session does it after a bind that returns a ``session_id``),
  re-trying at most every 60 s meanwhile; held items are dropped (counted) when the call ends and the
  attempt never bound. ``no_recording`` on a still drops that still only. ``unknown_job`` (a
  post-call job the API does not know) stops delivery and sets ``unknown_job``.
- The queue is bounded (``max_ops``); when full, the oldest operation is dropped.
- Stills (task B4, review H4) have their OWN queue and delivery task, so a still can never hold a map
  write, a flag start, an end or an after-check behind it. A still goes out only after its flag's
  start was accepted; it gets at most ``STILL_ATTEMPTS`` attempts (a transient failure moves it to
  the back), then it is dropped and counted (``stills_failed``). A 4xx from the store is ``refused``
  (dropped at once). The still queue is bounded by bytes (``max_still_bytes``) and count; past either
  bound the oldest still is dropped. ``stale_epoch`` and ``erased`` on a still stop everything, as on
  any other route.
- Contracts v1.8 R36: a flag answer with ``"stills": false`` (exactly false) means the API folded the
  detection into a flag WITHOUT recording it there; that detection's stills are dropped quietly, never
  asked for (no still-url, no still-done), not counted as failed, and logged at most once per outbox
  (``r1_watch_stills_skipped``, a closed word, no ids). A missing field or any other value: as before.
"""

from __future__ import annotations

import asyncio
import hashlib
import time
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from .api_client import ApiClient
from .contracts import FLAG8_RE
from .log import StructuredLogger


def is_flag8(value: object) -> bool:
    return isinstance(value, str) and FLAG8_RE.match(value) is not None


RETRY_FIRST_S = 5.0
RETRY_MAX_S = 60.0
STILL_ATTEMPTS = 3
#: bytes of JPEG held for one call (3 stills of at most 300 KB per flag; a few flags at a time)
MAX_STILL_BYTES = 4 * 1024 * 1024
MAX_STILLS = 48


@dataclass
class Op:
    kind: str  # map | start | end | still | after_check
    body: dict[str, Any] = field(default_factory=dict)
    detection_id: str | None = None
    n: int = 0
    jpeg: bytes = b""
    attempts: int = 0


class FlagOutbox:
    def __init__(
        self,
        api: ApiClient,
        allowed_hosts: frozenset[str],
        log: StructuredLogger,
        *,
        on_stale: Callable[[], None],
        on_ack: Callable[[str, str], None] | None = None,
        on_erased: Callable[[], None] | None = None,
        supervisor: Any = None,
        drain_s: float = 900.0,
        max_ops: int = 1000,
        max_still_bytes: int = MAX_STILL_BYTES,
        max_stills: int = MAX_STILLS,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._api = api
        self._hosts = allowed_hosts
        self._log = log
        self._on_stale = on_stale
        self._on_ack = on_ack
        self._on_erased = on_erased
        self._supervisor = supervisor
        self._drain_s = drain_s
        self._max_ops = max_ops
        self._sleep = sleep
        self._clock = clock
        self._ops: deque[Op] = deque()
        self._wake = asyncio.Event()
        self._stills: deque[Op] = deque()
        self._still_bytes = 0
        self._max_still_bytes = max_still_bytes
        self._max_stills = max_stills
        self._still_wake = asyncio.Event()
        self._still_task: asyncio.Task[None] | None = None
        #: detections whose start (or complete) the API accepted: their stills may go
        self._started: set[str] = set()
        #: R36: detections the API answered ``stills: false``: their stills never go
        self._no_stills: set[str] = set()
        #: R36: stills dropped because their detection was answered ``stills: false`` (not a failure)
        self.stills_skipped = 0
        self._closed_at: float | None = None
        self._dead: set[str] = set()
        self._stopped = False
        self.delivered = 0
        self.dropped = 0
        self.stills_uploaded = 0
        self.stills_failed = 0
        self.erased = False
        self.stale = False
        self.unknown_job = False
        self.no_session_held = 0
        self.stills_dropped = 0
        self._session_known = False
        self._task: asyncio.Task[None] | None = None

    # ── producer side ───────────────────────────────────────────────────

    def put(self, op: Op) -> None:
        if self._stopped:
            self.dropped += 1
            return
        if op.detection_id is not None and op.detection_id in self._dead:
            self.dropped += 1
            return
        if op.kind == "still" and op.detection_id in self._no_stills:
            self.stills_skipped += 1
            return
        if op.kind == "still":
            self._put_still(op)
            return
        if len(self._ops) >= self._max_ops:
            self._ops.popleft()
            self.dropped += 1
            self._log.warn("r1_watch_flag_dropped", reason="queue_full")
        self._ops.append(op)
        self._wake.set()

    def _put_still(self, op: Op) -> None:
        size = len(op.jpeg)
        if size > self._max_still_bytes:
            self._count_still_drop("too_large")
            return
        while self._stills and (len(self._stills) >= self._max_stills or self._still_bytes + size > self._max_still_bytes):
            old = self._stills.popleft()
            self._still_bytes -= len(old.jpeg)
            self._count_still_drop("queue_full")
        self._stills.append(op)
        self._still_bytes += size
        self._still_wake.set()

    def _count_still_drop(self, reason: str) -> None:
        self.stills_dropped += 1
        self.stills_failed += 1
        self.dropped += 1
        if self.stills_dropped % 20 == 1:
            self._log.warn("r1_watch_still_failed", step="queue", outcome=reason, count=self.stills_dropped)

    def start(self) -> None:
        if self._task is None:
            if self._supervisor is None:
                from .watchdog import Supervisor

                self._supervisor = Supervisor(self._log)
            self._task = self._supervisor.spawn(self._run(), "outbox")
            self._still_task = self._supervisor.spawn(self._run_stills(), "outbox_stills")

    def close(self) -> None:
        """The call ended: keep delivering for up to ``drain_s``, then stop."""
        if self._closed_at is None:
            self._closed_at = self._clock()
        self._wake.set()
        self._still_wake.set()

    @property
    def pending(self) -> int:
        return len(self._ops) + len(self._stills)

    @property
    def still_bytes(self) -> int:
        return self._still_bytes

    @property
    def busy(self) -> bool:
        return bool(self._ops or self._stills) and not self._stopped

    async def wait_drained(self, timeout_s: float) -> bool:
        tasks = [t for t in (self._task, self._still_task) if t is not None]
        if not tasks:
            return not self._ops and not self._stills
        try:
            await asyncio.wait_for(asyncio.shield(asyncio.gather(*tasks)), timeout=timeout_s)
        except TimeoutError:
            return False
        return not self._ops and not self._stills

    def session_known(self) -> None:
        """A bind returned a ``session_id``: items held for ``no_session`` go out now."""
        self._session_known = True
        self._wake.set()

    def stop(self) -> None:
        self._stopped = True
        self._wake.set()
        self._still_wake.set()

    # ── delivery ────────────────────────────────────────────────────────

    def _drop_all(self) -> None:
        self.dropped += len(self._ops) + len(self._stills)
        self._ops.clear()
        self._stills.clear()
        self._still_bytes = 0
        self._still_wake.set()

    def _terminal(self, outcome: str) -> None:
        """``stale_epoch`` or ``erased`` from any route: everything for this booking stops."""
        if self._stopped and (self.stale or self.erased):
            return
        if outcome == "stale_epoch":
            self.stale = True
            self._drop_all()
            self._stopped = True
            self._on_stale()
        else:
            self.erased = True
            self._log.info("r1_watch_erased")
            self._drop_all()
            self._stopped = True
            if self._on_erased is not None:  # M9: the capture and the evaluation capture go at once
                self._on_erased()
        self._wake.set()
        self._still_wake.set()

    async def _run(self) -> None:
        delay = RETRY_FIRST_S
        while True:
            if self._stopped:
                self._drop_all()
                return
            if not self._ops:
                if self._closed_at is not None:
                    return
                self._wake.clear()
                await self._wake.wait()
                continue
            if self._closed_at is not None and self._clock() - self._closed_at > self._drain_s:
                self._log.warn("r1_watch_flag_dropped", reason="drain_timeout", count=len(self._ops))
                self._drop_all()
                return
            op = self._ops[0]
            outcome = await self._deliver(op)
            if outcome == "no_session":
                self.no_session_held += 1
                if self._closed_at is not None:
                    self._log.warn("r1_watch_flag_dropped", reason="no_session", count=len(self._ops))
                    self._drop_all()
                    return
                self._session_known = False
                self._wake.clear()
                try:
                    await asyncio.wait_for(self._wake.wait(), timeout=RETRY_MAX_S)
                except TimeoutError:
                    pass
                continue
            if outcome == "unknown_job":
                self.unknown_job = True
                self._log.warn("r1_watch_api_error", op=op.kind, outcome=outcome)
                self._drop_all()
                self._stopped = True
                return
            if outcome == "transient":
                self._wake.clear()
                try:
                    await asyncio.wait_for(self._wake.wait(), timeout=delay)
                except TimeoutError:
                    pass
                delay = min(RETRY_MAX_S, delay * 2)
                continue
            delay = RETRY_FIRST_S
            if self._ops and self._ops[0] is op:
                self._ops.popleft()
            if outcome in ("stale_epoch", "erased"):
                self._terminal(outcome)
                return
            if outcome == "ok":
                self.delivered += 1
                if op.kind == "start" and op.detection_id is not None:
                    self._started.add(op.detection_id)
                    self._still_wake.set()
            else:
                self.dropped += 1
                if op.kind == "start" and op.detection_id is not None:
                    self._dead.add(op.detection_id)
                    for later in list(self._ops):
                        if later.detection_id == op.detection_id:
                            self._ops.remove(later)
                            self.dropped += 1
                    self._still_wake.set()
                self._log.warn("r1_watch_api_error", op=op.kind, outcome=outcome)

    # ── stills (their own queue: never ahead of, never blocking, the flag operations) ──

    def _next_still(self) -> Op | None:
        for op in list(self._stills):
            if op.detection_id in self._no_stills:
                self._stills.remove(op)
                self._still_bytes -= len(op.jpeg)
                self.stills_skipped += 1
                continue
            if op.detection_id in self._dead:
                self._stills.remove(op)
                self._still_bytes -= len(op.jpeg)
                self.dropped += 1
                continue
            if op.detection_id in self._started:
                return op
        return None

    def _main_done(self) -> bool:
        return self._task is not None and self._task.done()

    async def _run_stills(self) -> None:
        delay = RETRY_FIRST_S
        while True:
            if self._stopped:
                if self._stills:
                    self._drop_all()
                return
            op = self._next_still()
            if op is None:
                if self._stills and self._main_done():
                    # the flags are delivered (or given up): stills whose start never got through go
                    for _left in list(self._stills):
                        self._count_still_drop("no_flag")
                    self._stills.clear()
                    self._still_bytes = 0
                if not self._stills and self._closed_at is not None and self._main_done():
                    return
                self._still_wake.clear()
                try:
                    await asyncio.wait_for(self._still_wake.wait(), timeout=RETRY_MAX_S if self._closed_at is None else 1.0)
                except TimeoutError:
                    pass
                continue
            if self._closed_at is not None and self._clock() - self._closed_at > self._drain_s:
                for _left in list(self._stills):
                    self._count_still_drop("drain_timeout")
                self._stills.clear()
                self._still_bytes = 0
                return
            op.attempts += 1
            outcome = await self._deliver_still(op)
            if self._stopped:
                continue
            if outcome in ("stale_epoch", "erased"):
                self._terminal(outcome)
                return
            if op in self._stills:
                self._stills.remove(op)
                self._still_bytes -= len(op.jpeg)
            if outcome == "transient":
                if op.attempts >= STILL_ATTEMPTS:
                    self.stills_failed += 1
                    self.dropped += 1
                    self._log.warn("r1_watch_still_failed", step="attempts", outcome="transient")
                else:
                    self._stills.append(op)  # to the back: the other stills go first
                    self._still_bytes += len(op.jpeg)
                self._still_wake.clear()
                try:
                    await asyncio.wait_for(self._still_wake.wait(), timeout=delay)
                except TimeoutError:
                    pass
                delay = min(RETRY_MAX_S, delay * 2)
                continue
            delay = RETRY_FIRST_S

    async def _deliver(self, op: Op) -> str:
        if op.kind == "map":
            return (await self._api.call("POST", "/candidate-map", op.body)).outcome
        if op.kind == "start":
            res = await self._api.flag(op.body)
            if res.ok:
                lexy = res.body.get("lexy") if isinstance(res.body, dict) else None
                flag8 = res.body.get("flag8") if isinstance(res.body, dict) else None
                if self._on_ack is not None and op.detection_id is not None and is_flag8(flag8):
                    self._on_ack(op.detection_id, flag8)
                if isinstance(res.body, dict) and res.body.get("stills") is False and op.detection_id is not None:
                    # R36: the API did not record this detection on the flag: its stills never go
                    if not self._no_stills:
                        self._log.info("r1_watch_stills_skipped", reason="not_recorded")
                    self._no_stills.add(op.detection_id)
                self._log.info(
                    "r1_watch_flag",
                    rule=op.body.get("rule_id"),
                    state="complete" if op.body.get("ended_at") else "start",
                    lexy=lexy if isinstance(lexy, str) else "unknown",
                )
            return res.outcome
        if op.kind == "end":
            res = await self._api.flag_end(op.body)
            if res.ok:
                self._log.info("r1_watch_flag", state="end")
            return res.outcome
        if op.kind == "after_check":
            res = await self._api.after_check(op.body)
            if res.ok:
                self._log.info(
                    "r1_watch_after_check",
                    after_check=op.body.get("after_check"),
                    liveness=op.body.get("liveness_response") or "none",
                )
            return res.outcome
        return "invalid"

    async def _deliver_still(self, op: Op) -> str:
        digest = hashlib.sha256(op.jpeg).hexdigest()
        ask = {**op.body, "n": op.n, "bytes": len(op.jpeg), "sha256": digest}
        res = await self._api.still_url(ask)
        if not res.ok:
            if res.outcome not in ("transient", "stale_epoch", "erased"):
                self.stills_failed += 1
                self._log.warn("r1_watch_still_failed", step="url", outcome=res.outcome)
                return "ok"  # a refused still never blocks the flags behind it
            return res.outcome
        body = res.body if isinstance(res.body, dict) else {}
        upload = await self._api.put_object(body.get("put_url"), body.get("headers") or {}, op.jpeg, self._hosts)
        if upload == "refused":
            self.stills_failed += 1
            self._log.warn("r1_watch_still_failed", step="put", outcome="refused")
            return "ok"
        if upload != "ok":
            return "transient"
        done = await self._api.still_done({**op.body, "n": op.n})
        if done.ok:
            self.stills_uploaded += 1
            return "ok"
        if done.outcome in ("transient", "stale_epoch", "erased"):
            return done.outcome
        self.stills_failed += 1
        self._log.warn("r1_watch_still_failed", step="done", outcome=done.outcome)
        return "ok"
