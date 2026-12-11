"""Small SYNTHETIC media made with PyAV inside the tests (nothing binary is committed).

- ``make_mp4``: an H.264 + AAC MP4 (like Recall's mixed file) from a picture function and audio.
- ``make_ogg``: a stereo Opus OGG (like the worker's recording: left = candidate side, right = Lexy).
- ``annexb_units``: WebRTC-like H.264 access units (Annex-B, no B-frames, SPS/PPS before every IDR)
  for a capture folder.
- ``BlobFaceAnalyser``: a fake ``pb_face`` that sees "faces" in REAL decoded pixels: every white
  rectangle is a frontal face, every yellow one a face turned 50 degrees. Survives H.264 coding.

Pictures are drawn rectangles on a grey background; audio is tones and silence. No person's face or
voice is used anywhere.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from fractions import Fraction

import numpy as np

from r1_watch.media import DecodedFrame
from r1_watch.observations import Face, FaceSample, sort_faces

WHITE = (250, 250, 250)
YELLOW = (250, 250, 20)
GREY = (90, 90, 90)


def picture(
    w: int, h: int, boxes: Sequence[tuple[float, float, float, tuple[int, int, int]]] = (), bg: tuple[int, int, int] = GREY
) -> np.ndarray:
    """``boxes``: (cx, cy, height ratio, colour); width is 0.75 of the height (in pixels)."""
    img = np.empty((h, w, 3), dtype=np.uint8)
    img[:] = bg
    for cx, cy, hr, colour in boxes:
        bh = int(hr * h)
        bw = int(bh * 0.75)
        x0, y0 = int(cx * w - bw / 2), int(cy * h - bh / 2)
        img[max(0, y0) : y0 + bh, max(0, x0) : x0 + bw] = colour
    return img


def tone(seconds: float, freq: float = 220.0, amp: float = 0.3, rate: int = 48_000) -> np.ndarray:
    t = np.arange(int(seconds * rate)) / rate
    return (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def silence(seconds: float, rate: int = 48_000) -> np.ndarray:
    return np.zeros(int(seconds * rate), dtype=np.float32)


def bursts(pattern: Sequence[tuple[float, bool]], freq: float = 220.0, rate: int = 48_000, amp: float = 0.3) -> np.ndarray:
    """Concatenate (seconds, loud) pieces: loud = a tone, else silence."""
    return np.concatenate([tone(s, freq, amp, rate) if loud else silence(s, rate) for s, loud in pattern])


def _encode_audio(container, stream, samples: np.ndarray, rate: int) -> None:  # type: ignore[no-untyped-def]
    import av

    data = samples if samples.ndim == 2 else samples[None, :]
    layout = "stereo" if data.shape[0] == 2 else "mono"
    fifo = av.AudioFifo()
    frame = av.AudioFrame.from_ndarray(np.ascontiguousarray(data.astype(np.float32)), format="fltp", layout=layout)
    frame.sample_rate = rate
    fifo.write(frame)
    size = stream.codec_context.frame_size or 1024
    pts = 0
    while fifo.samples:
        f = fifo.read(min(size, fifo.samples))
        f.pts = pts
        f.time_base = Fraction(1, rate)
        pts += f.samples
        for packet in stream.encode(f):
            container.mux(packet)
    for packet in stream.encode(None):
        container.mux(packet)


def make_mp4(
    path: str,
    seconds: float,
    draw: Callable[[float], np.ndarray],
    *,
    fps: int = 10,
    size: tuple[int, int] = (320, 180),
    audio: np.ndarray | None = None,
    rate: int = 48_000,
) -> None:
    import av

    w, h = size
    container = av.open(path, mode="w", format="mp4")
    vs = container.add_stream("libx264", rate=fps)
    vs.width, vs.height, vs.pix_fmt = w, h, "yuv420p"
    vs.codec_context.options = {"preset": "ultrafast", "crf": "30"}
    aus = None
    if audio is not None:
        aus = container.add_stream("aac", rate=rate)
        aus.layout = "mono"
    for i in range(int(seconds * fps)):
        frame = av.VideoFrame.from_ndarray(draw(i / fps), format="rgb24")
        frame.pts = i
        frame.time_base = Fraction(1, fps)
        for packet in vs.encode(frame):
            container.mux(packet)
    for packet in vs.encode(None):
        container.mux(packet)
    if aus is not None and audio is not None:
        _encode_audio(container, aus, audio, rate)
    container.close()


def make_ogg(path: str, left: np.ndarray, right: np.ndarray | None = None, rate: int = 48_000) -> None:
    import av

    n = max(len(left), len(right) if right is not None else 0)
    lf = np.pad(left, (0, n - len(left)))
    rf = np.pad(right, (0, n - len(right))) if right is not None else np.zeros(n, dtype=np.float32)
    container = av.open(path, mode="w", format="ogg")
    stream = container.add_stream("libopus", rate=rate)
    stream.layout = "stereo"
    _encode_audio(container, stream, np.stack([lf, rf]), rate)
    container.close()


def annexb_units(
    seconds: float, draw: Callable[[float], np.ndarray], *, fps: int = 10, size: tuple[int, int] = (320, 240), t0_ms: int = 0
) -> list[tuple[int, bytes]]:
    """(abs_ms, Annex-B access unit) pairs as Recall's live H.264 would carry them."""
    import av

    w, h = size
    ctx = av.CodecContext.create("libx264", "w")
    ctx.width, ctx.height, ctx.pix_fmt = w, h, "yuv420p"
    ctx.time_base = Fraction(1, fps)
    ctx.framerate = Fraction(fps, 1)
    ctx.gop_size = fps * 2
    ctx.options = {"preset": "ultrafast", "tune": "zerolatency", "bframes": "0", "repeat-headers": "1", "crf": "30"}
    out: list[tuple[int, bytes]] = []
    for i in range(int(seconds * fps)):
        frame = av.VideoFrame.from_ndarray(draw(i / fps), format="rgb24")
        frame.pts = i
        for packet in ctx.encode(frame):
            out.append((t0_ms + int(packet.pts * 1000 / fps), bytes(packet)))
    for packet in ctx.encode(None):
        out.append((t0_ms + int(packet.pts * 1000 / fps), bytes(packet)))
    return out


class BlobFaceAnalyser:
    """Finds white (frontal) and yellow (turned) rectangles in a decoded frame's real pixels."""

    def __init__(self) -> None:
        self.calls = 0
        self.crops = 0
        self.closed = False

    def warm_up(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True

    def analyse(self, frame: DecodedFrame, crop_box: tuple[int, int, int, int] | None) -> FaceSample:
        self.calls += 1
        rgb, scale = frame.image.to_rgb(320)
        arr = np.asarray(rgb, dtype=np.int16)
        h, w = arr.shape[:2]
        bright = (arr[..., 0] > 180) & (arr[..., 1] > 180)
        cols = bright.sum(axis=0) > max(2, h * 0.04)
        faces: list[Face] = []
        x = 0
        while x < w:
            if not cols[x]:
                x += 1
                continue
            x0 = x
            while x < w and cols[x]:
                x += 1
            x1 = x
            rows = np.nonzero(bright[:, x0:x1].sum(axis=1) > (x1 - x0) * 0.5)[0]
            if len(rows) < 3 or x1 - x0 < 3:
                continue
            y0, y1 = int(rows[0]), int(rows[-1]) + 1
            blue = float(arr[y0:y1, x0:x1, 2].mean())
            turned = blue < 120
            fh = (y1 - y0) / h
            faces.append(
                Face(
                    cx=(x0 + x1) / 2 / w,
                    cy=(y0 + y1) / 2 / h,
                    w=(x1 - x0) / w,
                    h=fh,
                    conf=0.95,
                    height_px=fh * frame.height,
                    yaw=50.0 if turned else 0.0,
                    pitch=0.0,
                    roll=0.0,
                    eye_h=0.0,
                    eye_v=0.0,
                    eye_px=40.0,
                    ear=0.3,
                    lip_open=0.02,
                )
            )
        if crop_box is not None:
            self.crops += 1
            faces = list(sort_faces(faces))[:1]
        return FaceSample(frame.t_ms, sort_faces(faces), crop_box is None, frame.width, frame.height)
