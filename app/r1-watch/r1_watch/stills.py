"""Evidence stills on the live path (addendum A2: they must work with the post-call pass off).

Once a second, the latest decoded frame of each watched camera is kept as a JPEG in a bounded ring
(memory only, per call). When a visual rule opens or completes an episode, up to three stills are
chosen from the ring: the frame nearest the start, the middle and the end. Each is at most 300 KB;
the encoder lowers the quality, then the size, until it fits. The ring is dropped with the call.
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
                img.save(buf, format="JPEG", quality=quality, optimize=True)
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

    def __init__(self, seconds: int = RING_SECONDS) -> None:
        self._ring: deque[Still] = deque(maxlen=seconds)
        self._last_t: int | None = None
        self.encode_failures = 0

    def due(self, t_ms: int) -> bool:
        return self._last_t is None or t_ms - self._last_t >= 1000

    def add(self, t_ms: int, jpeg: bytes | None) -> None:
        self._last_t = t_ms
        if jpeg is None:
            self.encode_failures += 1
            return
        self._ring.append(Still(t_ms, jpeg))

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
