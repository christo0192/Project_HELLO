"""Post-call and compose jobs: idempotent on ``job_id``, one at a time, bounded in time.

- ``submit`` with a ``job_id`` already known returns that job (a client retry never starts a second
  run, even when the retry carries freshly signed URLs).
- Jobs run one at a time per machine (they are CPU-heavy and live calls come first); at most
  ``max_queued`` wait. Each job has a deadline; past it the job ends ``failed`` with ``timeout``.
- A finished job's answer is kept for ``keep_s`` (24 h) or the newest ``max_kept`` jobs, in memory.
  A machine stop forgets every job: ``GET`` then answers 404 and the API starts a new job.
- ``busy`` holds the machine's idle exit while anything is queued or running.
"""

from __future__ import annotations

import asyncio
import threading
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from .log import StructuredLogger

STATUSES = ("queued", "running", "done", "failed")


class JobFailed(Exception):
    """A job ends ``failed`` with this closed word."""

    def __init__(self, word: str) -> None:
        super().__init__(word)
        self.word = word


@dataclass
class Job:
    job_id: str
    kind: str  # postcall | compose
    status: str = "queued"
    error: str | None = None
    result: dict[str, Any] = field(default_factory=dict)
    created: float = 0.0
    finished: float | None = None
    #: set when the job must stop early (deadline, shutdown); checked by the analysis loops
    cancel: threading.Event = field(default_factory=threading.Event)
    task: asyncio.Task[None] | None = None


Runner = Callable[[Job], Awaitable[dict[str, Any]]]


class JobRegistry:
    def __init__(
        self,
        log: StructuredLogger,
        *,
        max_queued: int = 8,
        max_kept: int = 200,
        keep_s: float = 24 * 3600,
        clock: Callable[[], float] = time.monotonic,
        supervisor: Any = None,
    ) -> None:
        self._log = log
        self._supervisor = supervisor
        self._max_queued = max_queued
        self._max_kept = max_kept
        self._keep_s = keep_s
        self._clock = clock
        self._jobs: OrderedDict[str, Job] = OrderedDict()
        self._sem = asyncio.Semaphore(1)

    def get(self, job_id: str, kind: str) -> Job | None:
        self._prune()
        job = self._jobs.get(job_id)
        return job if job is not None and job.kind == kind else None

    @property
    def busy(self) -> bool:
        return any(j.status in ("queued", "running") for j in self._jobs.values())

    def queued(self) -> int:
        return sum(1 for j in self._jobs.values() if j.status == "queued")

    def submit(self, job_id: str, kind: str, runner: Runner, deadline_s: float) -> tuple[Job | None, str]:
        """(job, "created" | "existing" | "conflict" | "full")."""
        self._prune()
        old = self._jobs.get(job_id)
        if old is not None:
            return (old, "existing") if old.kind == kind else (None, "conflict")
        if self.queued() >= self._max_queued:
            return None, "full"
        job = Job(job_id, kind, created=self._clock())
        self._jobs[job_id] = job
        if self._supervisor is None:
            from .watchdog import Supervisor

            self._supervisor = Supervisor(self._log)
        job.task = self._supervisor.spawn(self._run(job, runner, deadline_s), "job")
        return job, "created"

    async def _run(self, job: Job, runner: Runner, deadline_s: float) -> None:
        async with self._sem:
            job.status = "running"
            started = self._clock()
            try:
                job.result = await asyncio.wait_for(runner(job), timeout=deadline_s)
                job.status = "done"
            except TimeoutError:
                job.cancel.set()
                job.status, job.error = "failed", "timeout"
            except JobFailed as exc:
                job.status, job.error = "failed", exc.word
            except asyncio.CancelledError:
                job.cancel.set()
                job.status, job.error = "failed", "shutdown"
                raise
            except Exception:  # noqa: BLE001 - never the text: a closed word only
                job.status, job.error = "failed", "internal_error"
            finally:
                job.cancel.set()
                job.finished = self._clock()
                event = f"r1_watch_{job.kind}_done" if job.status == "done" else f"r1_watch_{job.kind}_failed"
                self._log.info(event, reason=job.error or "none", seconds=round(job.finished - started, 1))

    def _prune(self) -> None:
        now = self._clock()
        for job_id in list(self._jobs):
            job = self._jobs[job_id]
            if job.finished is not None and now - job.finished > self._keep_s:
                del self._jobs[job_id]
        while len(self._jobs) > self._max_kept:
            victim = next((k for k, j in self._jobs.items() if j.finished is not None), None)
            if victim is None:
                break
            del self._jobs[victim]

    async def shutdown(self) -> None:
        for job in self._jobs.values():
            job.cancel.set()
            if job.task is not None and not job.task.done():
                job.task.cancel()
