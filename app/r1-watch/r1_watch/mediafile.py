"""Reading stored media with PyAV for the post-call and compose jobs (imported only by those jobs).

Every reader streams: one decoded frame or one audio chunk at a time, never the whole file.

- ``iter_video``: frames of a container's first video stream as ``DecodedFrame`` with their time on
  a given clock (``base_ms`` + presentation time).
- ``iter_audio``: a container's first audio stream resampled to 16 kHz, as (time ms from the
  stream's start, float32 array of shape (n, channels)) chunks; stereo stays two channels.
- ``iter_annexb``: a capture stream (Annex-B access units with absolute times) decoded with the live
  decoder, frames carrying the access unit's absolute time.
- ``probe``: duration and sizes, for checks and the compose report.

Errors become ``MediaError`` with a closed word.
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from typing import Any

import numpy as np

from .media import DecodedFrame, PyAvH264Decoder, PyAvImage

RATE = 16_000


class MediaError(Exception):
    def __init__(self, word: str) -> None:
        super().__init__(word)
        self.word = word


@dataclass(frozen=True)
class Probe:
    duration_ms: int
    has_video: bool
    has_audio: bool
    width: int
    height: int
    channels: int


#: ISO-BMFF top-level boxes an MP4 may start with (``ftyp`` first in practice)
_MP4_BOXES = (b"ftyp", b"moov", b"mdat", b"free", b"wide", b"skip")


def container_format(path: str) -> str:
    """The FFmpeg demuxer for a downloaded file, from its first bytes (task B4, LOW): ``mov`` (MP4)
    or ``ogg``. Never FFmpeg's own guess: a file that only CLAIMS to be an MP4 (a playlist, a
    concat script) could otherwise make FFmpeg open other files or URLs."""
    try:
        with open(path, "rb") as fh:
            head = fh.read(12)
    except OSError:
        raise MediaError("media_unreadable") from None
    if head[:4] == b"OggS":
        return "ogg"
    if len(head) >= 8 and head[4:8] in _MP4_BOXES:
        return "mov"
    raise MediaError("media_unreadable")


def _open(path: str) -> Any:
    import av

    fmt = container_format(path)
    try:
        # an explicit demuxer, and only the local file protocol (no http, no concat, no playlists)
        return av.open(path, mode="r", format=fmt, options={"probesize": "10000000", "protocol_whitelist": "file"})
    except Exception:  # noqa: BLE001 - FFmpeg's text is never passed on
        raise MediaError("media_unreadable") from None


def probe(path: str) -> Probe:
    container = _open(path)
    try:
        vs = container.streams.video[0] if container.streams.video else None
        aus = container.streams.audio[0] if container.streams.audio else None
        duration = 0
        if container.duration is not None:
            duration = int(container.duration / 1000)  # microseconds -> ms
        for s in (vs, aus):
            if s is not None and s.duration is not None and s.time_base is not None:
                duration = max(duration, int(float(s.duration * s.time_base) * 1000))
        return Probe(
            duration,
            vs is not None,
            aus is not None,
            int(vs.codec_context.width) if vs is not None else 0,
            int(vs.codec_context.height) if vs is not None else 0,
            int(aus.codec_context.channels) if aus is not None else 0,
        )
    finally:
        container.close()


def iter_video(path: str, base_ms: int, *, cancel: Any = None) -> Iterator[DecodedFrame]:
    """Decoded frames on the clock ``base_ms`` + pts. Corrupt packets are skipped."""
    container = _open(path)
    try:
        if not container.streams.video:
            return
        stream = container.streams.video[0]
        stream.thread_type = "AUTO"
        tb = float(stream.time_base) if stream.time_base is not None else 1 / 90000
        start = stream.start_time or 0
        for packet in container.demux(stream):
            if cancel is not None and cancel.is_set():
                raise MediaError("cancelled")
            try:
                frames = packet.decode()
            except Exception:  # noqa: BLE001
                continue
            for frame in frames:
                if frame.pts is None:
                    continue
                t = base_ms + int(round((frame.pts - start) * tb * 1000))
                yield DecodedFrame(t, frame.width, frame.height, bool(frame.key_frame), PyAvImage(frame))
    finally:
        container.close()


def seek_frames(path: str, base_ms: int, targets: Iterable[int]) -> dict[int, DecodedFrame]:
    """The frame nearest each target time (on the ``base_ms`` clock), by seeking: for stills."""
    out: dict[int, DecodedFrame] = {}
    wanted = sorted(set(int(t) for t in targets))
    if not wanted:
        return out
    container = _open(path)
    try:
        if not container.streams.video:
            return out
        stream = container.streams.video[0]
        tb = float(stream.time_base) if stream.time_base is not None else 1 / 90000
        start = stream.start_time or 0
        for target in wanted:
            rel_s = max(0.0, (target - base_ms) / 1000)
            try:
                container.seek(int(rel_s / tb) + start, stream=stream, backward=True, any_frame=False)
            except Exception:  # noqa: BLE001
                continue
            best: DecodedFrame | None = None
            done = False
            for packet in container.demux(stream):
                try:
                    frames = packet.decode()
                except Exception:  # noqa: BLE001
                    continue
                for frame in frames:
                    if frame.pts is None:
                        continue
                    t = base_ms + int(round((frame.pts - start) * tb * 1000))
                    if best is None or abs(t - target) < abs(best.t_ms - target):
                        best = DecodedFrame(t, frame.width, frame.height, bool(frame.key_frame), PyAvImage(frame))
                    if t >= target:
                        done = True
                        break
                if done:
                    break
            if best is not None and abs(best.t_ms - target) <= 3000:
                out[target] = best
    finally:
        container.close()
    return out


def iter_audio(path: str, *, rate: int = RATE, chunk_ms: int = 200, cancel: Any = None) -> Iterator[tuple[int, np.ndarray]]:
    """(ms from the stream start, float32 (n, channels)) chunks of the first audio stream at ``rate``."""
    import av

    container = _open(path)
    try:
        if not container.streams.audio:
            return
        stream = container.streams.audio[0]
        channels = max(1, min(2, int(stream.codec_context.channels or 1)))
        layout = "stereo" if channels == 2 else "mono"
        resampler = av.AudioResampler(format="flt", layout=layout, rate=rate)
        produced = 0
        pending: list[np.ndarray] = []
        pending_n = 0
        per_chunk = rate * chunk_ms // 1000

        def drain(final: bool) -> Iterator[tuple[int, np.ndarray]]:
            nonlocal produced, pending, pending_n
            if not pending:
                return
            data = np.concatenate(pending, axis=0)
            pending, pending_n = [], 0
            i = 0
            while len(data) - i >= per_chunk or (final and i < len(data)):
                part = data[i : i + per_chunk]
                yield produced * 1000 // rate, part
                produced += len(part)
                i += len(part)
            if i < len(data):
                pending, pending_n = [data[i:]], len(data) - i

        for packet in container.demux(stream):
            if cancel is not None and cancel.is_set():
                raise MediaError("cancelled")
            try:
                frames = packet.decode()
            except Exception:  # noqa: BLE001
                continue
            for frame in frames:
                for out in resampler.resample(frame):
                    arr = out.to_ndarray().reshape(-1, channels).astype(np.float32, copy=False)
                    pending.append(arr)
                    pending_n += len(arr)
            if pending_n >= per_chunk:
                yield from drain(False)
        for out in resampler.resample(None):
            arr = out.to_ndarray().reshape(-1, channels).astype(np.float32, copy=False)
            pending.append(arr)
        yield from drain(True)
    finally:
        container.close()


def iter_annexb(units: Iterable[tuple[int, bytes]], *, cancel: Any = None) -> Iterator[DecodedFrame]:
    """Frames of a captured stream (access units in time order), each at its unit's absolute time."""
    decoder = PyAvH264Decoder()
    last_t: int | None = None
    for t, data in units:
        if cancel is not None and cancel.is_set():
            raise MediaError("cancelled")
        if last_t is not None and t - last_t > 2_000:
            decoder.resync()  # the capture restarts every run at an IDR
        last_t = t
        yield from decoder.decode(data, t)


def to_s16le(samples: np.ndarray) -> bytes:
    return (np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
