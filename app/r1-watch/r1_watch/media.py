"""Live video: per-participant H.264 decode, resolution statistics, lag (design 1.6 "Live processing").

The decoder sits behind ``VideoDecoder`` so every caller can be tested with a fake. The real one is
PyAV (FFmpeg) and is imported only when it is built. Assumption (UNVERIFIED until the staff spike):
each ``video_separate_h264.data`` message carries one complete Annex-B access unit; Meet's WebRTC
H.264 has no B-frames, so one packet in gives at most one frame out, stamped with the message's
absolute time.

Decoding starts at the first IDR access unit; after a decode error, or after packets were dropped,
the stream waits for the next IDR again (counted, never guessed).
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Protocol

#: A frame is analysed only when it is at most this old (the 10 s stale rule).
STALE_MS = 10_000
#: Recall's clock that far ahead of ours means the lag cannot be measured from it.
CLOCK_AHEAD_LIMIT_MS = 5_000


def h264_nal_types(data: bytes, limit: int = 64) -> list[int]:
    """NAL unit types found after Annex-B start codes (first ``limit`` units)."""
    types: list[int] = []
    i, n = 0, len(data)
    while i + 3 < n and len(types) < limit:
        if data[i] == 0 and data[i + 1] == 0:
            if data[i + 2] == 1:
                start = i + 3
            elif data[i + 2] == 0 and i + 4 < n and data[i + 3] == 1:
                start = i + 4
            else:
                i += 1
                continue
            if start < n:
                types.append(data[start] & 0x1F)
            i = start
            continue
        i += 1
    return types


def h264_has_idr(data: bytes) -> bool:
    """True when the access unit carries an IDR slice (NAL type 5): decoding can start here."""
    return 5 in h264_nal_types(data)


class FrameImage(Protocol):
    """Pixels of a decoded frame, reachable only through these calls (never logged or stored)."""

    def to_rgb(self, max_side: int) -> tuple[Any, float]:
        """An RGB array no larger than ``max_side`` on its long side, and its scale vs the source."""

    def crop_rgb(self, box: tuple[int, int, int, int], max_side: int) -> tuple[Any, float]:
        """An RGB crop (x0, y0, x1, y1 in source pixels), scaled to fit ``max_side``, and its scale."""


@dataclass
class DecodedFrame:
    t_ms: int
    width: int
    height: int
    key: bool
    image: FrameImage
    #: PR 4: this machine's monotonic clock when the frame was decoded (seconds). Durations only:
    #: never compared with Recall's ``t_ms`` or with another machine's clock.
    mono_s: float = field(default_factory=time.monotonic)


class VideoDecoder(Protocol):
    errors: int
    waiting_key: int

    def decode(self, data: bytes, t_ms: int) -> list[DecodedFrame]: ...

    def resync(self) -> None:
        """Forget the stream state; decoding restarts at the next IDR."""


DecoderFactory = Callable[[], VideoDecoder]


class PyAvImage:
    def __init__(self, frame: Any) -> None:
        self._frame = frame

    def to_rgb(self, max_side: int) -> tuple[Any, float]:
        w, h = self._frame.width, self._frame.height
        scale = min(1.0, max_side / max(w, h))
        tw, th = max(2, int(round(w * scale)) // 2 * 2), max(2, int(round(h * scale)) // 2 * 2)
        rgb = self._frame.reformat(width=tw, height=th, format="rgb24").to_ndarray()
        return rgb, tw / w

    def crop_rgb(self, box: tuple[int, int, int, int], max_side: int) -> tuple[Any, float]:
        from PIL import Image

        x0, y0, x1, y1 = box
        full = self._frame.to_ndarray(format="rgb24")
        crop = full[max(0, y0) : max(0, y1), max(0, x0) : max(0, x1)]
        ch, cw = crop.shape[0], crop.shape[1]
        if cw < 2 or ch < 2:
            return crop, 1.0
        scale = min(1.0, max_side / max(cw, ch))
        if scale < 1.0:
            import numpy as np

            img = Image.fromarray(crop).resize((max(2, int(cw * scale)), max(2, int(ch * scale))), Image.BILINEAR)
            crop = np.asarray(img)
        return crop, scale


class PyAvH264Decoder:
    def __init__(self) -> None:
        import av  # native: imported only when the real decoder is built

        self._av = av
        self._ctx = av.CodecContext.create("h264", "r")
        self._need_key = True
        self.errors = 0
        self.waiting_key = 0

    def resync(self) -> None:
        self._ctx = self._av.CodecContext.create("h264", "r")
        self._need_key = True

    def decode(self, data: bytes, t_ms: int) -> list[DecodedFrame]:
        if self._need_key:
            if not h264_has_idr(data):
                self.waiting_key += 1
                return []
            self._need_key = False
        try:
            frames = self._ctx.decode(self._av.Packet(data))
        except Exception:  # FFmpeg errors: count, restart at the next IDR
            self.errors += 1
            self.resync()
            return []
        return [DecodedFrame(t_ms, f.width, f.height, bool(f.key_frame), PyAvImage(f)) for f in frames]


def pyav_decoder_factory() -> VideoDecoder:
    return PyAvH264Decoder()


# ── statistics ──────────────────────────────────────────────────────────────


class Percentiles:
    """Bounded sample store for p10/p50/p95/max (keeps a uniform stride when full)."""

    def __init__(self, cap: int = 4096) -> None:
        self._cap = cap
        self._values: list[float] = []
        self._stride = 1
        self._seen = 0
        self.max = 0.0

    def add(self, value: float) -> None:
        self.max = max(self.max, value)
        self._seen += 1
        if self._seen % self._stride:
            return
        self._values.append(value)
        if len(self._values) >= self._cap:
            self._values = self._values[::2]
            self._stride *= 2

    def pct(self, q: float) -> float:
        if not self._values:
            return 0.0
        ordered = sorted(self._values)
        idx = min(len(ordered) - 1, max(0, int(round(q * (len(ordered) - 1)))))
        return ordered[idx]

    def __len__(self) -> int:
        return len(self._values)


@dataclass
class ResolutionStats:
    """Source heights of the candidate's camera and screen share, one reading per stream per second."""

    cam: Percentiles = field(default_factory=Percentiles)
    share: Percentiles = field(default_factory=Percentiles)
    ge_720: int = 0
    total: int = 0
    _last: dict[str, int] = field(default_factory=dict)

    def add(self, stream_key: str, kind: str, height: int, t_ms: int) -> None:
        last = self._last.get(stream_key)
        if last is not None and t_ms - last < 1000:
            return
        self._last[stream_key] = t_ms
        (self.cam if kind == "webcam" else self.share).add(float(height))
        self.total += 1
        if height >= 720:
            self.ge_720 += 1

    def fields(self) -> dict[str, int]:
        return {
            "cam_src_height_p10": int(self.cam.pct(0.10)),
            "cam_src_height_p50": int(self.cam.pct(0.50)),
            "cam_src_height_max": int(self.cam.max),
            "share_src_height_p50": int(self.share.pct(0.50)),
            "share_src_height_max": int(self.share.max),
            "cam_share_ge_720_pct": int(round(100 * self.ge_720 / self.total)) if self.total else 0,
        }


def lag_ms(wall_ms: int, media_ms: int) -> int | None:
    """End-to-end lag of a frame, or None when Recall's clock is too far ahead to trust."""
    lag = wall_ms - media_ms
    if lag < -CLOCK_AHEAD_LIMIT_MS:
        return None
    return max(0, lag)


class LatestSlot:
    """One latest-frame slot per stream: a new frame replaces an unanalysed one (counted)."""

    def __init__(self) -> None:
        self.frame: DecodedFrame | None = None
        self.replaced = 0

    def put(self, frame: DecodedFrame) -> None:
        if self.frame is not None:
            self.replaced += 1
        self.frame = frame

    def take(self) -> DecodedFrame | None:
        frame, self.frame = self.frame, None
        return frame

    def peek(self) -> DecodedFrame | None:
        return self.frame
