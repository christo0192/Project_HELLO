"""Pluggable engines (design section 4).

Every engine has a name, says whether it is built in this release, loads, runs one warm-up
inference, and turns a sample into observations. Rules name the observation kinds they need, never
an engine. ``vlm`` (``engines/vlm.py``) is built but configured only with the optional
``R1_WATCH_GEMINI_API_KEY`` and used only in the evaluation paths (replay, post-call); live, a
``vlm`` rule runs ``pb``. ``ext_deepfake`` (addendum A8: deepfake / virtual-camera detection is out
of scope; the slot lets a specialist service be added later without redesign) reports "not built".

The identity engines (task B2) are built in unless the deployment turns them off
(``R1_WATCH_IDENTITY=off``): ``pb_identity_face`` (AuraFace-v1, ``engines/face_id.py``) and
``pb_identity_voice`` (ECAPA or ReDimNet2, ``engines/voice.py``).

``EngineSet`` is what the server holds: ``ready`` is true only after every BUILT engine has loaded
and run its warm-up (contracts 4.2). ``AnalysisPool`` hands out face analysers to the per-call
worker threads (one MediaPipe graph per pool slot, never shared between threads) and measures how
busy the pool is for the health report.
"""

from __future__ import annotations

import queue
import threading
import time
from collections.abc import Callable
from typing import Any, Protocol

from ..media import DecodedFrame
from ..observations import FaceSample, Observation
from ..vad import VadModel


class Engine(Protocol):
    name: str
    built: bool

    def load(self) -> None: ...

    def warm_up(self) -> None: ...

    def observe(self, sample: Any) -> list[Observation]: ...


class NotBuiltEngine:
    """A slot for an engine that a later task builds. It never loads and never observes."""

    built = False

    def __init__(self, name: str) -> None:
        self.name = name

    def load(self) -> None:
        raise RuntimeError("engine_not_built")

    def warm_up(self) -> None:
        raise RuntimeError("engine_not_built")

    def observe(self, sample: Any) -> list[Observation]:
        return []


NOT_BUILT = ("ext_deepfake",)


class FaceAnalyser(Protocol):
    """One face analyser (one MediaPipe graph); used by one thread at a time."""

    def analyse(self, frame: DecodedFrame, crop_box: tuple[int, int, int, int] | None, detector_only: bool = False) -> FaceSample: ...

    def warm_up(self) -> None: ...


class AnalysisPool:
    def __init__(self, analysers: list[FaceAnalyser], clock: Callable[[], float] = time.monotonic) -> None:
        if not analysers:
            raise ValueError("empty_pool")
        self._free: queue.Queue[FaceAnalyser] = queue.Queue()
        for a in analysers:
            self._free.put(a)
        self.size = len(analysers)
        self._clock = clock
        self._lock = threading.Lock()
        self._busy = 0
        self._busy_since: float | None = None
        self._window_start = clock()
        self._window_full_s = 0.0
        self.busy_pct_max = 0

    def _mark(self, delta: int) -> None:
        now = self._clock()
        with self._lock:
            if self._busy == self.size and self._busy_since is not None:
                self._window_full_s += now - self._busy_since
                self._busy_since = None
            self._busy += delta
            if self._busy == self.size:
                self._busy_since = now
            span = now - self._window_start
            if span >= 60.0:
                full = self._window_full_s + (now - self._busy_since if self._busy_since is not None else 0.0)
                self.busy_pct_max = max(self.busy_pct_max, int(round(100 * min(1.0, full / span))))
                self._window_start = now
                self._window_full_s = 0.0
                if self._busy_since is not None:
                    self._busy_since = now

    def has_free(self) -> bool:
        """PR 4: an analyser is free right now (presence checks are shed rather than wait)."""
        return not self._free.empty()

    def close(self) -> None:
        """Close every analyser that has a ``close`` (MediaPipe graphs); the pool is unusable after."""
        while True:
            try:
                analyser = self._free.get_nowait()
            except queue.Empty:
                return
            closer = getattr(analyser, "close", None)
            if callable(closer):
                closer()

    def analyse(
        self, frame: DecodedFrame, crop_box: tuple[int, int, int, int] | None, timeout_s: float, *, detector_only: bool = False
    ) -> tuple[FaceSample | None, int]:
        """(sample, busy_ms), or (None, 0) when no analyser came free in time (a skipped sample).
        ``detector_only`` (PR 4 presence samples) skips the landmarker; it is passed on only when
        set, so analysers that predate it keep working for every other sample."""
        try:
            # a presence sample never waits for an analyser: it is shed (a free one seen a moment
            # ago may be gone), so it cannot hold up the call's own samples
            analyser = self._free.get_nowait() if detector_only else self._free.get(timeout=timeout_s)
        except queue.Empty:
            return None, 0
        self._mark(+1)
        start = self._clock()
        try:
            sample = analyser.analyse(frame, crop_box, detector_only=True) if detector_only else analyser.analyse(frame, crop_box)
            # whole milliseconds, truncated as before PR 4. The 0.001 ms only absorbs float error
            # (10 ms measured as 9.9996 on a clock with a large origin); it is not rounding
            return sample, int((self._clock() - start) * 1000 + 1e-3)
        finally:
            self._mark(-1)
            self._free.put(analyser)


class EngineSet:
    """What the server reports in ``/v1/ready`` and hands to each call."""

    def __init__(self) -> None:
        self.face_pool: AnalysisPool | None = None
        self.vad: VadModel | None = None
        self.pb_face_ready = False
        self.pb_vad_ready = False
        self.slots: dict[str, Any] = {name: NotBuiltEngine(name) for name in NOT_BUILT}
        #: the vision-AI engine (``engines/vlm.py``); None until the app builds it
        self.vlm: Any = None
        self.failed: str | None = None
        #: identity engines: built in unless the deployment turns them off
        self.identity_built = True
        self.face_embedder: Any = None
        self.face_cropper: Any = None
        self.voice_embedder: Any = None
        self.voice_engine = "none"
        self.pb_identity_face_ready = False
        self.pb_identity_voice_ready = False

    @property
    def ready(self) -> bool:
        base = self.pb_face_ready and self.pb_vad_ready and self.face_pool is not None and self.vad is not None
        if not self.identity_built:
            return base
        return base and self.pb_identity_face_ready and self.pb_identity_voice_ready

    def status(self) -> dict[str, bool]:
        # The four keys of contracts 4.2 (ruling R6). vlm (evaluation only) and ext_deepfake are not listed.
        return {
            "pb_face": self.pb_face_ready,
            "pb_vad": self.pb_vad_ready,
            "pb_identity_face": self.identity_built and self.pb_identity_face_ready,
            "pb_identity_voice": self.identity_built and self.pb_identity_voice_ready,
        }
