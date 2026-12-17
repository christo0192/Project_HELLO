"""Deterministic fakes behind the engine and decoder interfaces.

Used by the unit and end-to-end tests and by ``tools/replay.py --fake-engines``. A fake video
payload is ``FAKE|<w>|<h>|<key>|<json faces>``: the fake decoder turns it into a frame whose
"pixels" are the face list, and the fake analyser returns those faces. Nothing here imports
MediaPipe, ONNX Runtime, PyAV or OpenCV.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any

import numpy as np

from .contracts import BindInfo, effective_rules
from .media import DecodedFrame
from .observations import Face, FaceSample, sort_faces
from .vad import EnergyVad

FAKE_PREFIX = b"FAKE|"


def fake_video_payload(width: int = 1280, height: int = 720, faces: Sequence[Mapping[str, Any]] = (), key: bool = True) -> bytes:
    return FAKE_PREFIX + f"{width}|{height}|{1 if key else 0}|".encode() + json.dumps(list(faces)).encode()


def face_spec(
    cx: float = 0.5,
    cy: float = 0.45,
    h: float = 0.35,
    conf: float = 0.95,
    yaw: float = 0.0,
    pitch: float = 0.0,
    eye_h: float = 0.0,
    eye_v: float = 0.0,
    eye_px: float = 40.0,
    ear: float = 0.3,
    lip_open: float = 0.02,
    height_px: float = 250.0,
    who: int = 1,
    sharp: float = 120.0,
) -> dict[str, float]:
    """A fake face. ``who`` is the fake identity the fake face embedder sees; ``sharp`` the
    sharpness the fake cropper reports. Five alignment points are laid out around the box."""
    kps = [
        cx - 0.12 * h,
        cy - 0.08 * h,
        cx + 0.12 * h,
        cy - 0.08 * h,
        cx,
        cy + 0.02 * h,
        cx - 0.09 * h,
        cy + 0.12 * h,
        cx + 0.09 * h,
        cy + 0.12 * h,
    ]
    return {
        "kps": kps,
        "who": who,
        "sharp": sharp,
        "cx": cx,
        "cy": cy,
        "w": h * 0.75,
        "h": h,
        "conf": conf,
        "yaw": yaw,
        "pitch": pitch,
        "eye_h": eye_h,
        "eye_v": eye_v,
        "eye_px": eye_px,
        "ear": ear,
        "lip_open": lip_open,
        "height_px": height_px,
    }


class FakeImage:
    def __init__(self, width: int, height: int, faces: list[dict[str, Any]]) -> None:
        self.width = width
        self.height = height
        self.faces = faces

    def to_rgb(self, max_side: int) -> tuple[Any, float]:
        scale = min(1.0, max_side / max(self.width, self.height))
        return np.zeros((max(2, int(self.height * scale)), max(2, int(self.width * scale)), 3), dtype=np.uint8), scale

    def crop_rgb(self, box: tuple[int, int, int, int], max_side: int) -> tuple[Any, float]:
        return np.zeros((32, 32, 3), dtype=np.uint8), 1.0


class FakeDecoder:
    """Parses fake payloads; waits for a key payload first, like the real decoder waits for an IDR."""

    def __init__(self) -> None:
        self.errors = 0
        self.waiting_key = 0
        self._need_key = True

    def resync(self) -> None:
        self._need_key = True

    def decode(self, data: bytes, t_ms: int) -> list[DecodedFrame]:
        if not data.startswith(FAKE_PREFIX):
            self.errors += 1
            self._need_key = True
            return []
        try:
            _, w, h, key, faces = data.split(b"|", 4)
            width, height, is_key = int(w), int(h), key == b"1"
            parsed = json.loads(faces)
        except ValueError:
            self.errors += 1
            self._need_key = True
            return []
        if self._need_key:
            if not is_key:
                self.waiting_key += 1
                return []
            self._need_key = False
        return [DecodedFrame(t_ms, width, height, is_key, FakeImage(width, height, parsed))]


class FakeFaceAnalyser:
    def __init__(self) -> None:
        self.calls = 0
        self.crops = 0
        #: PR 4: detector-only presence samples (counted inside ``calls`` too)
        self.detector_only = 0

    def warm_up(self) -> None:
        return None

    def analyse(self, frame: DecodedFrame, crop_box: tuple[int, int, int, int] | None, detector_only: bool = False) -> FaceSample:
        self.calls += 1
        if detector_only:
            # like the real detector-only path: boxes and confidences, no landmark measures
            self.detector_only += 1
            faces_raw = getattr(frame.image, "faces", [])
            boxes = [
                Face(
                    cx=f["cx"],
                    cy=f["cy"],
                    w=f.get("w", f["h"] * 0.75),
                    h=f["h"],
                    conf=f.get("conf"),
                    height_px=f.get("height_px", f["h"] * frame.height),
                )
                for f in faces_raw
            ]
            return FaceSample(frame.t_ms, sort_faces(boxes), True, frame.width, frame.height)
        image = frame.image
        faces_raw = getattr(image, "faces", [])
        faces = [
            Face(
                cx=f["cx"],
                cy=f["cy"],
                w=f.get("w", f["h"] * 0.75),
                h=f["h"],
                conf=f.get("conf"),
                height_px=f.get("height_px", f["h"] * frame.height),
                yaw=f.get("yaw"),
                pitch=f.get("pitch"),
                roll=0.0,
                eye_h=f.get("eye_h"),
                eye_v=f.get("eye_v"),
                eye_px=f.get("eye_px"),
                ear=f.get("ear"),
                lip_open=f.get("lip_open"),
                kps=tuple(f["kps"]) if f.get("kps") else None,
            )
            for f in faces_raw
        ]
        if crop_box is not None:
            self.crops += 1
            faces = list(sort_faces(faces))[:1]
        return FaceSample(frame.t_ms, sort_faces(faces), crop_box is None, frame.width, frame.height)


def fake_is_key(data: bytes) -> bool:
    """The capture's key test for fake-codec payloads (``FAKE|w|h|1|...`` is a key frame)."""
    parts = data.split(b"|", 4)
    return data.startswith(FAKE_PREFIX) and len(parts) > 3 and parts[3] == b"1"


class FakeCropper:
    """Stands in for ``AlignedCropper``: the "crop" carries the fake face's ``who`` in its pixels."""

    def __init__(self) -> None:
        self.calls = 0

    def crop(self, frame: DecodedFrame, face: Face) -> tuple[np.ndarray, float] | None:
        self.calls += 1
        faces = getattr(frame.image, "faces", [])
        spec = min(faces, key=lambda f: abs(f["cx"] - face.cx) + abs(f["cy"] - face.cy), default=None)
        if spec is None:
            return None
        return np.full((112, 112, 3), int(spec.get("who", 1)) % 256, dtype=np.uint8), float(spec.get("sharp", 120.0))


def _seeded_unit(seed: int, dim: int, noise_seed: int | None = None, noise: float = 0.0) -> np.ndarray:
    v = np.random.default_rng(seed).standard_normal(dim)
    if noise_seed is not None and noise > 0:
        v = v + noise * np.random.default_rng(noise_seed).standard_normal(dim)
    return (v / np.linalg.norm(v)).astype(np.float32)


class FakeFaceEmbedder:
    """Maps a fake crop's ``who`` to a fixed random unit vector (512-d)."""

    name = "fake_face"

    def __init__(self) -> None:
        self.calls = 0

    def warm_up(self) -> None:
        return None

    def embed(self, aligned: np.ndarray) -> np.ndarray:
        self.calls += 1
        return _seeded_unit(1000 + int(aligned[0, 0, 0]), 512)


class FakeVoiceEmbedder:
    """Maps a window's dominant frequency (10 Hz bins) to a fixed random unit vector (192-d):
    tones of different pitch behave like different speakers."""

    name = "fake_voice"
    window_samples = 48_000

    def __init__(self) -> None:
        self.calls = 0

    def warm_up(self) -> None:
        return None

    def embed(self, wav: np.ndarray) -> np.ndarray:
        self.calls += 1
        spec = np.abs(np.fft.rfft(wav.astype(np.float64)))
        freq = int(round(np.argmax(spec[1:]) + 1) * 16_000 / len(wav) / 10.0)
        return _seeded_unit(5000 + freq, 192)


class FakeStillEncoder:
    def __init__(self) -> None:
        self.calls = 0

    def encode(self, frame: DecodedFrame) -> bytes | None:
        self.calls += 1
        return b"\xff\xd8\xff\xe0FAKEJPEG" + str(frame.t_ms).encode() + b"\xff\xd9"


def tone_pcm(ms: int, amplitude: float = 0.3, freq: float = 220.0, sample_rate: int = 16000) -> bytes:
    n = sample_rate * ms // 1000
    t = np.arange(n) / sample_rate
    return (amplitude * 32767 * np.sin(2 * np.pi * freq * t)).astype("<i2").tobytes()


def silence_pcm(ms: int, sample_rate: int = 16000) -> bytes:
    return np.zeros(sample_rate * ms // 1000, dtype="<i2").tobytes()


def default_bind(
    booking_id: str = "11111111-2222-4333-8444-555555555555",
    bot_id: str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    *,
    epoch: int = 1,
    bot_participant_id: int | None = 900,
    video: bool = True,
    rules: Mapping[str, Any] | None = None,
) -> BindInfo:
    return BindInfo(
        booking_id=booking_id,
        epoch=epoch,
        recall_bot_id=bot_id,
        bot_participant_id=bot_participant_id,
        session_id="99999999-8888-4777-8666-555555555555",
        round_id="12121212-3434-4565-8787-909090909090",
        mode="observe",
        video=video,
        capture=False,
        postcall=True,
        ruleset_version="r1-integrity-v1",
        rules=effective_rules(rules or {}),
        candidate_map=(),
    )


def fake_vad() -> EnergyVad:
    return EnergyVad()


# ── vision bundle: scene notes ──────────────────────────────────────────

#: a model answer the lab's ``validate_note`` accepts (raw: a face count as an int, unsorted lists)
SCENE_RAW: dict[str, Any] = {
    "faces": 1,
    "main_face_visible": "yes",
    "glasses": "yes",
    "facial_hair": "none",
    "top_colour": "blue",
    "top_type": "collared_shirt",
    "background_kind": "plain_wall",
    "objects": ["phone", "headphones_or_earbuds"],
    "lighting": "good",
    "other_people": "no",
    "smiling": "yes",
    "hair": "short",
    "accessories": ["watch", "earrings"],
    "overall_look": "smart_casual",
    "confidence": "high",
}


def scene_answer(**over: Any) -> str:
    """The model's text for a note (``over`` replaces or adds keys)."""
    return json.dumps({**SCENE_RAW, **over})


class FakeSceneClient:
    """Stands in for ``scene_notes.SceneClient`` (no network). Answers from ``answers`` in order (a
    text, a ``CallAnswer`` or a callable taking the jpeg), then the default valid note. Records the
    JPEGs, the thread each call ran on, and can be held on ``gate`` to keep a note in flight."""

    def __init__(self, answers: Sequence[Any] = (), model: str = "deepseek-flash") -> None:
        import threading
        from collections import deque

        self.model = model
        self.answers = deque(answers)
        self.jpegs: list[bytes] = []
        self.threads: list[str] = []
        self.calls = 0
        self.gate: threading.Event | None = None
        self._lock = threading.Lock()

    def call(self, jpeg: bytes, timeout_s: float) -> Any:
        import threading

        from .scene_notes import CallAnswer

        with self._lock:
            self.calls += 1
            self.jpegs.append(jpeg)
            self.threads.append(threading.current_thread().name)
            answer = self.answers.popleft() if self.answers else None
        if self.gate is not None:
            self.gate.wait(10.0)
        if callable(answer):
            answer = answer(jpeg)
        if answer is None:
            answer = scene_answer()
        if isinstance(answer, str):
            return CallAnswer(None, text=answer, tokens_in=740, tokens_out=67, latency_ms=7, status=200)
        return answer
