"""What the engines hand to the rules (design section 4: ``Observation{t_abs, kind, values, confidence}``).

The rules never see pixels: a face sample is a handful of numbers per face. All times are
milliseconds on Recall's absolute clock; all lengths in ``*_px`` are at the SOURCE resolution.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class Face:
    #: box in normalised frame coordinates (0..1), centre and size
    cx: float
    cy: float
    w: float
    h: float
    #: detector confidence (None when only the landmarker saw the face)
    conf: float | None
    #: face height in source pixels
    height_px: float
    #: head pose in degrees from the facial transformation matrix (None without landmarks)
    yaw: float | None = None
    pitch: float | None = None
    roll: float | None = None
    #: iris offset from the eye centre as a fraction of eye width (mean of both eyes)
    eye_h: float | None = None
    eye_v: float | None = None
    #: eye width in source pixels (mean of both eyes)
    eye_px: float | None = None
    #: eye aspect ratio (mean of both eyes); a blink is below 0.18
    ear: float | None = None
    #: inner-lip opening divided by mouth width
    lip_open: float | None = None
    #: five alignment points for face recognition, normalised frame coordinates (x, y) x 5 in the
    #: ArcFace order: image-left eye centre, image-right eye centre, nose tip, image-left mouth
    #: corner, image-right mouth corner. From the landmarker; None without landmarks.
    kps: tuple[float, ...] | None = None

    @property
    def height_ratio(self) -> float:
        return self.h


@dataclass(frozen=True)
class FaceSample:
    t_ms: int
    faces: tuple[Face, ...]
    #: True for a whole-frame analysis (face counts are meaningful); False for a face crop
    full_frame: bool
    src_w: int
    src_h: int

    @property
    def primary(self) -> Face | None:
        return self.faces[0] if self.faces else None


@dataclass(frozen=True)
class Observation:
    t_abs: int
    kind: str
    values: Mapping[str, Any] = field(default_factory=dict)
    confidence: float | None = None


#: A face counts as present (for ``face_absent`` and the primary face) at this confidence; a face
#: only the landmarker saw (conf None) passed its own presence threshold of the same value.
PRESENCE_CONF = 0.5


def is_present(face: Face) -> bool:
    return face.conf is None or face.conf >= PRESENCE_CONF


def sort_faces(faces: list[Face]) -> tuple[Face, ...]:
    """Present faces first, then largest first: the primary face is the biggest confident one."""
    return tuple(sorted(faces, key=lambda f: (is_present(f), f.w * f.h), reverse=True))
