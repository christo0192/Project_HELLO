"""Evidence stills on the live path (addendum A2: they must work with the post-call pass off).

Once a second, the latest decoded frame of each watched camera is kept as a JPEG in a bounded ring
(memory only, per call). When a visual rule opens or completes an episode, up to three stills are
chosen from the ring: the frame nearest the start, the middle and the end. Each is at most 300 KB;
the encoder lowers the quality, then the size, until it fits. The ring is dropped with the call.

Task B4 (M4): the ring is bounded by BYTES as well as by time (``RING_MAX_BYTES``, 8 MiB per
camera). Past it, the stills older than ``RING_RECENT_S`` are thinned (every second one dropped),
so the last minute stays at one a second and older moments stay reachable at a coarser spacing;
only when nothing old is left is the oldest dropped. JPEGs are encoded without ``optimize`` (an
extra Huffman pass that costs CPU every second for a few percent of bytes).
"""

from __future__ import annotations

import io
from collections import deque
from dataclasses import dataclass
from typing import Protocol

from .media import DecodedFrame

MAX_STILL_BYTES = 300 * 1024
STILL_MAX_SIDE = 960
RING_SECONDS = 300
RING_MAX_BYTES = 8 * 1024 * 1024
RING_RECENT_S = 60
QUALITIES = (82, 72, 62, 50, 40)


class StillEncoder(Protocol):
    def encode(self, frame: DecodedFrame) -> bytes | None: ...


class JpegStillEncoder:
    def __init__(self, max_side: int = STILL_MAX_SIDE, max_bytes: int = MAX_STILL_BYTES) -> None:
        self._max_side = max_side
        self._max_bytes = max_bytes

    def encode(self, frame: DecodedFrame) -> bytes | None:
        from PIL import Image

        side = self._max_side
        while side >= 240:
            rgb, _scale = frame.image.to_rgb(side)
            img = Image.fromarray(rgb)
            for quality in QUALITIES:
                buf = io.BytesIO()
                img.save(buf, format="JPEG", quality=quality)
                data = buf.getvalue()
                if len(data) <= self._max_bytes:
                    return data
            side = int(side * 0.75)
        return None


@dataclass(frozen=True)
class Still:
    t_ms: int
    jpeg: bytes


class StillRing:
    """One JPEG per second for the last ``RING_SECONDS`` of one camera stream."""

    def __init__(self, seconds: int = RING_SECONDS, max_bytes: int = RING_MAX_BYTES, recent_s: int = RING_RECENT_S) -> None:
        self._ring: deque[Still] = deque(maxlen=seconds)
        self._last_t: int | None = None
        self._max_bytes = max_bytes
        self._recent_ms = recent_s * 1000
        self._bytes = 0
        self.encode_failures = 0
        self.thinned = 0

    def due(self, t_ms: int) -> bool:
        return self._last_t is None or t_ms - self._last_t >= 1000

    def add(self, t_ms: int, jpeg: bytes | None) -> None:
        self._last_t = t_ms
        if jpeg is None:
            self.encode_failures += 1
            return
        if len(self._ring) == self._ring.maxlen:
            self._bytes -= len(self._ring[0].jpeg)
        self._ring.append(Still(t_ms, jpeg))
        self._bytes += len(jpeg)
        if self._bytes > self._max_bytes:
            self._shrink(t_ms)

    def _shrink(self, now_ms: int) -> None:
        old = [s for s in self._ring if now_ms - s.t_ms > self._recent_ms]
        keep_old = old[1::2] if len(old) > 1 else []
        dropped = len(old) - len(keep_old)
        if dropped:
            self._ring = deque(keep_old + [s for s in self._ring if now_ms - s.t_ms <= self._recent_ms], maxlen=self._ring.maxlen)
            self.thinned += dropped
        total = sum(len(s.jpeg) for s in self._ring)
        while self._ring and total > self._max_bytes:
            total -= len(self._ring.popleft().jpeg)
            self.thinned += 1
        self._bytes = total

    @property
    def bytes(self) -> int:
        return self._bytes

    def nearest(self, t_ms: int, max_distance_ms: int = 3000) -> Still | None:
        best, best_d = None, max_distance_ms + 1
        for still in self._ring:
            d = abs(still.t_ms - t_ms)
            if d < best_d:
                best, best_d = still, d
        return best

    def pick(self, start_ms: int, end_ms: int | None) -> list[tuple[int, Still]]:
        """Up to three distinct stills: (n=1 start, n=2 middle, n=3 end)."""
        times = [start_ms]
        if end_ms is not None and end_ms > start_ms:
            times += [(start_ms + end_ms) // 2, end_ms]
        out: list[tuple[int, Still]] = []
        used: set[int] = set()
        for n, t in enumerate(times, start=1):
            still = self.nearest(t)
            if still is None or still.t_ms in used:
                continue
            used.add(still.t_ms)
            out.append((n, still))
        return out

    def __len__(self) -> int:
        return len(self._ring)
