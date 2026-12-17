"""Camera, meet-like transcode, the real face analyser and the beep. Native imports are lazy.

- Camera: OpenCV with DirectShow on Windows (``--backend msmf`` or ``any`` to change). DirectShow
  device names come from FFmpeg's device list (through PyAV) and are in the same order as
  OpenCV's DirectShow indexes. Without ``--camera`` the first index whose picture has COLOUR is
  used, so an infrared camera (a grey picture) is never picked by default.
- Meet-like: each frame is centre-cropped to 16:9, scaled to 640x360 and sent through a
  low-bitrate H.264 encode (libx264, ultrafast, zero latency) and decode with PyAV, to approximate
  the picture Meet delivers to the watcher. Every camera frame goes through the same encoder, so
  the encoder sees a real moving stream.
- Analyser: ``r1_watch.engines.face.MediaPipeFaceAnalyser`` (BlazeFace + Face Landmarker), the
  production ``pb_face`` engine, on a whole frame (``crop_box=None``), as the watcher's presence
  samples are.
"""

from __future__ import annotations

import os
import threading
from fractions import Fraction
from typing import Any

from r1_watch.media import DecodedFrame

MEET_W, MEET_H = 640, 360


def backend_id(name: str) -> int:
    import cv2

    return {"dshow": cv2.CAP_DSHOW, "msmf": cv2.CAP_MSMF, "any": cv2.CAP_ANY}[name]


def default_backend() -> str:
    return "dshow" if os.name == "nt" else "any"


def dshow_names() -> list[str]:
    """DirectShow video device names in index order (Windows only; [] when unknown)."""
    if os.name != "nt":
        return []
    try:
        import av
        import av.logging
    except ImportError:
        return []
    old = av.logging.get_level()
    av.logging.set_level(av.logging.INFO)
    try:
        with av.logging.Capture() as logs:
            try:
                av.open("video=lexy-lab-list", format="dshow", options={"list_devices": "true"})
            except Exception:  # noqa: BLE001 - listing always ends in an "exit" error
                pass
    finally:
        av.logging.set_level(old)
    text = "".join(str(entry[2]) for entry in logs if len(entry) >= 3)
    names: list[str] = []
    for line in text.splitlines():
        line = line.strip()
        if line.startswith('"') and line.endswith("(video)"):
            names.append(line.split('"')[1])
    return names


def open_camera(index: int, backend: str, width: int = 1280, height: int = 720, fps: int = 30) -> Any | None:
    import cv2

    cap = cv2.VideoCapture(index, backend_id(backend))
    if not cap.isOpened():
        cap.release()
        return None
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, width)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, height)
    cap.set(cv2.CAP_PROP_FPS, fps)
    cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
    return cap


def read_rgb(cap: Any) -> Any | None:
    ok, bgr = cap.read()
    if not ok or bgr is None:
        return None
    if bgr.ndim == 2:
        import numpy as np

        bgr = np.stack([bgr] * 3, axis=-1)
    return bgr[:, :, ::-1].copy()


def colourfulness(rgb: Any) -> float:
    """Mean difference between colour channels: about 0 for an infrared (grey) camera."""
    small = rgb[::8, ::8].astype("int16")
    return float(abs(small[:, :, 0] - small[:, :, 1]).mean() + abs(small[:, :, 1] - small[:, :, 2]).mean())


def probe(index: int, backend: str, warm_frames: int = 8) -> dict[str, Any] | None:
    """Open, read a few frames, close: size and whether the picture has colour."""
    cap = open_camera(index, backend)
    if cap is None:
        return None
    try:
        rgb = None
        for _ in range(warm_frames):
            got = read_rgb(cap)
            rgb = got if got is not None else rgb
        if rgb is None:
            return {"index": index, "opened": True, "frame": False}
        colour = colourfulness(rgb)
        return {
            "index": index,
            "opened": True,
            "frame": True,
            "width": int(rgb.shape[1]),
            "height": int(rgb.shape[0]),
            "colour": colour > 0.5,
            "colour_score": round(colour, 2),
        }
    finally:
        cap.release()


def pick_camera(explicit: int | None, backend: str, max_index: int = 4) -> tuple[int | None, list[dict[str, Any]]]:
    """The camera to use and what was probed. An explicit index is used as given."""
    if explicit is not None:
        info = probe(explicit, backend)
        return (explicit if info and info.get("frame") else None), [info] if info else []
    seen: list[dict[str, Any]] = []
    for index in range(max_index):
        info = probe(index, backend)
        if info is None:
            if index > 0:
                break
            continue
        seen.append(info)
        if info.get("frame") and info.get("colour"):
            return index, seen
    return None, seen


def as_frame(rgb: Any, t_ms: int) -> DecodedFrame:
    """An RGB array as the watcher's decoded frame (``evalcap.RgbImage`` holds the pixels)."""
    from r1_watch.evalcap import RgbImage

    return DecodedFrame(t_ms, int(rgb.shape[1]), int(rgb.shape[0]), True, RgbImage(rgb))


def crop_16_9(rgb: Any) -> Any:
    h, w = int(rgb.shape[0]), int(rgb.shape[1])
    want_h = int(round(w * 9 / 16))
    if want_h < h:
        top = (h - want_h) // 2
        return rgb[top : top + want_h]
    want_w = int(round(h * 16 / 9))
    if want_w < w:
        left = (w - want_w) // 2
        return rgb[:, left : left + want_w]
    return rgb


class MeetLike:
    """640x360 low-bitrate H.264 round trip with PyAV (libx264 encode, FFmpeg decode)."""

    def __init__(self, kbps: int = 300, fps: int = 30) -> None:
        import av

        self._av = av
        enc = av.CodecContext.create("libx264", "w")
        enc.width, enc.height = MEET_W, MEET_H
        enc.pix_fmt = "yuv420p"
        enc.bit_rate = kbps * 1000
        enc.time_base = Fraction(1, 1000)
        enc.framerate = Fraction(fps, 1)
        enc.options = {"preset": "ultrafast", "tune": "zerolatency", "maxrate": f"{kbps}k", "bufsize": f"{kbps}k", "g": str(fps * 4)}
        self._enc = enc
        self._dec = av.CodecContext.create("h264", "r")
        self._last_pts = -1
        self.kbps = kbps

    def process(self, rgb: Any, t_ms: int) -> Any | None:
        import numpy as np

        av = self._av
        src = np.ascontiguousarray(crop_16_9(rgb))
        frame = av.VideoFrame.from_ndarray(src, format="rgb24").reformat(width=MEET_W, height=MEET_H, format="yuv420p")
        pts = max(t_ms, self._last_pts + 1)
        self._last_pts = pts
        frame.pts = pts
        out = None
        for packet in self._enc.encode(frame):
            for decoded in self._dec.decode(packet):
                out = decoded.to_ndarray(format="rgb24")
        return out


def load_analyser(model_dir: str) -> Any:
    from r1_watch.engines.face import MediaPipeFaceAnalyser

    analyser = MediaPipeFaceAnalyser(model_dir)
    analyser.warm_up()
    return analyser


def model_dir() -> str:
    return os.environ.get("R1_WATCH_MODEL_DIR") or r"C:\tmp\m044\models"


def beep(enabled: bool = True) -> None:
    if not enabled:
        return
    try:
        import winsound
    except ImportError:
        return
    threading.Thread(target=winsound.Beep, args=(880, 160), daemon=True).start()
