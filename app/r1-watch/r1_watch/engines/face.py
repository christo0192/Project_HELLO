"""``pb_face``: MediaPipe Face Detector + Face Landmarker (design section 4).

- The detector (BlazeFace short range) gives each face a box and a CONFIDENCE, which the
  ``faces_multiple`` rule needs (``min_conf``); the landmarker does not report one.
- The landmarker (478 landmarks with iris points, ``num_faces=4``) gives the head pose from its
  facial transformation matrix, and the eye and lip measures.
- Whole frames are analysed at most 640 px on the long side. Face crops (the 5-per-second samples
  while the candidate speaks) are cut from the SOURCE frame around the last face box, so the eye and
  lip measures use the full camera resolution. Every ``*_px`` value is converted back to source px.

The geometry helpers at the top are pure and tested without MediaPipe.
"""

from __future__ import annotations

import math
import os
import sys
from collections.abc import Sequence
from typing import Any

from ..media import DecodedFrame
from ..observations import Face, FaceSample, sort_faces

ANALYSE_MAX_SIDE = 640
CROP_MAX_SIDE = 480
DETECTOR_MIN_CONF = 0.3
PRESENCE_CONF = 0.5
NUM_FACES = 4

# Landmark indices of the 478-point model (subject's right eye = image left).
RIGHT_EYE = {"outer": 33, "inner": 133, "upper": 159, "lower": 145, "ear": (33, 160, 158, 133, 153, 144)}
LEFT_EYE = {"outer": 263, "inner": 362, "upper": 386, "lower": 374, "ear": (362, 385, 387, 263, 373, 380)}
IRIS_CENTRES = (468, 473)
LIP_UPPER, LIP_LOWER, LIP_LEFT, LIP_RIGHT = 13, 14, 61, 291
FOREHEAD, CHIN = 10, 152
NOSE_TIP = 1


def _dist(a: tuple[float, float], b: tuple[float, float]) -> float:
    return math.hypot(a[0] - b[0], a[1] - b[1])


def _wrap_deg(angle: float) -> float:
    """Fold an angle into [-90, 90]: a flipped axis of the canonical face must not read as 180."""
    while angle > 90.0:
        angle -= 180.0
    while angle < -90.0:
        angle += 180.0
    return angle


def euler_from_matrix(m: Sequence[Sequence[float]]) -> tuple[float, float, float]:
    """(yaw, pitch, roll) in degrees from a 4x4 (or 3x3) pose matrix, R = Rz(roll) Ry(yaw) Rx(pitch).

    Columns are normalised first, so a uniform scale in the transform does not change the angles.
    """
    cols = []
    for j in range(3):
        col = [float(m[i][j]) for i in range(3)]
        norm = math.sqrt(sum(c * c for c in col)) or 1.0
        cols.append([c / norm for c in col])
    r = [[cols[j][i] for j in range(3)] for i in range(3)]
    sy = math.sqrt(r[0][0] ** 2 + r[1][0] ** 2)
    if sy > 1e-6:
        pitch = math.atan2(r[2][1], r[2][2])
        yaw = math.atan2(-r[2][0], sy)
        roll = math.atan2(r[1][0], r[0][0])
    else:  # gimbal lock: yaw at +-90
        pitch = math.atan2(-r[1][2], r[1][1])
        yaw = math.atan2(-r[2][0], sy)
        roll = 0.0
    return _wrap_deg(math.degrees(yaw)), _wrap_deg(math.degrees(pitch)), _wrap_deg(math.degrees(roll))


def landmark_measures(points: Sequence[tuple[float, float]], to_src: float) -> dict[str, float | None]:
    """Eye, lip and size measures from landmark points in ANALYSED pixels.

    ``to_src`` converts analysed pixels to source pixels (1 / scale). Offsets are fractions of eye
    width, so they do not depend on resolution.
    """
    if len(points) < 478:
        return {"eye_h": None, "eye_v": None, "eye_px": None, "ear": None, "lip_open": None, "height_px": None}
    eyes = []
    centres = [points[i] for i in IRIS_CENTRES]
    for eye in (RIGHT_EYE, LEFT_EYE):
        outer, inner = points[eye["outer"]], points[eye["inner"]]
        width = _dist(outer, inner)
        if width <= 1e-6:
            continue
        cx = (outer[0] + inner[0]) / 2
        cy = (points[eye["upper"]][1] + points[eye["lower"]][1]) / 2
        iris = min(centres, key=lambda c: _dist(c, (cx, cy)))  # the iris nearest this eye
        p1, p2, p3, p4, p5, p6 = (points[i] for i in eye["ear"])
        ear = (_dist(p2, p6) + _dist(p3, p5)) / (2 * _dist(p1, p4)) if _dist(p1, p4) > 1e-6 else 0.0
        eyes.append(((iris[0] - cx) / width, (iris[1] - cy) / width, width * to_src, ear))
    mouth_w = _dist(points[LIP_LEFT], points[LIP_RIGHT])
    lip_open = _dist(points[LIP_UPPER], points[LIP_LOWER]) / mouth_w if mouth_w > 1e-6 else None
    height_px = _dist(points[FOREHEAD], points[CHIN]) * to_src
    if not eyes:
        return {"eye_h": None, "eye_v": None, "eye_px": None, "ear": None, "lip_open": lip_open, "height_px": height_px}
    n = len(eyes)
    return {
        "eye_h": sum(e[0] for e in eyes) / n,
        "eye_v": sum(e[1] for e in eyes) / n,
        "eye_px": sum(e[2] for e in eyes) / n,
        "ear": sum(e[3] for e in eyes) / n,
        "lip_open": lip_open,
        "height_px": height_px,
    }


def kps5(points: Sequence[tuple[float, float]]) -> list[tuple[float, float]] | None:
    """The five ArcFace alignment points from the 478 landmarks (analysed pixels).

    Eye centres are the midpoints of the eye corners (not the irises, which move with the gaze);
    then the nose tip and the two mouth corners. Order: image-left eye (the subject's right,
    landmarks 33/133), image-right eye (263/362), nose tip (1), image-left mouth corner (61),
    image-right mouth corner (291).
    """
    if len(points) < 478:
        return None
    r_outer, r_inner = points[RIGHT_EYE["outer"]], points[RIGHT_EYE["inner"]]
    l_outer, l_inner = points[LEFT_EYE["outer"]], points[LEFT_EYE["inner"]]
    return [
        ((r_outer[0] + r_inner[0]) / 2, (r_outer[1] + r_inner[1]) / 2),
        ((l_outer[0] + l_inner[0]) / 2, (l_outer[1] + l_inner[1]) / 2),
        points[NOSE_TIP],
        points[LIP_LEFT],
        points[LIP_RIGHT],
    ]


def box_iou(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    """IoU of two (x0, y0, x1, y1) boxes."""
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def merge_faces(
    detections: Sequence[tuple[tuple[float, float, float, float], float]],
    landmark_faces: Sequence[tuple[tuple[float, float, float, float], dict[str, Any]]],
) -> list[tuple[tuple[float, float, float, float], float | None, dict[str, Any] | None]]:
    """Pair detector boxes (box, conf) with landmark faces (box, measures) by IoU >= 0.3.

    Every detection survives (with its landmarks when matched); a landmark face the detector missed
    survives with conf None.
    """
    used: set[int] = set()
    out: list[tuple[tuple[float, float, float, float], float | None, dict[str, Any] | None]] = []
    for box, conf in detections:
        best, best_iou = None, 0.3
        for j, (lbox, _m) in enumerate(landmark_faces):
            if j in used:
                continue
            iou = box_iou(box, lbox)
            if iou >= best_iou:
                best, best_iou = j, iou
        if best is not None:
            used.add(best)
            out.append((box, conf, landmark_faces[best][1]))
        else:
            out.append((box, conf, None))
    for j, (lbox, measures) in enumerate(landmark_faces):
        if j not in used:
            out.append((lbox, None, measures))
    return out


def import_mediapipe() -> Any:
    """Import MediaPipe without ever touching an audio device.

    ``import mediapipe`` imports its audio tasks package, whose ``audio_record`` module imports the
    ``sounddevice`` package, which initialises PortAudio at import time. On a headless machine (the
    Fly container, the CI runner) that raises ``PortAudioError``, which MediaPipe does not catch, so
    the face engine would never load. The watcher never records audio from a device, so an inert
    stand-in is registered first: a ``None`` entry in ``sys.modules`` makes ``import sounddevice``
    raise ``ImportError``, which MediaPipe's ``audio_record`` catches (its microphone helper is then
    unavailable, which nothing here uses). A ``sounddevice`` imported before this call is left alone.
    """
    if "sounddevice" not in sys.modules:
        sys.modules["sounddevice"] = None  # type: ignore[assignment]
    import mediapipe as mp  # native: only when the real engine is built

    return mp


def load_mediapipe_tasks() -> tuple[Any, Any, Any]:
    """(mp, BaseOptions, vision), or RuntimeError("face_system_library_missing").

    On Linux MediaPipe loads ``libmediapipe.so`` with ctypes, which links ``libGLESv2.so.2`` and
    ``libEGL.so.1`` (Dockerfile runtime stage: libgles2, libegl1) even though the graphs run on the
    CPU. A missing system library raises OSError; it becomes a closed word, so the engine-load log
    says what is wrong instead of a bare ``oserror`` (the library name is in the test, not the log).
    """
    try:
        mp = import_mediapipe()
        from mediapipe.tasks.python import BaseOptions, vision

        # the shared library is loaded lazily on first use in some releases: load it now
        from mediapipe.tasks.python.core import mediapipe_c_bindings

        mediapipe_c_bindings.load_raw_library()
    except OSError as exc:
        raise RuntimeError("face_system_library_missing") from exc
    return mp, BaseOptions, vision


def cpu_base_options(base_options_cls: Any, model_path: str) -> Any:
    """Model options pinned to the CPU delegate: the watcher has no display and no GPU."""
    return base_options_cls(model_asset_path=model_path, delegate=base_options_cls.Delegate.CPU)


class MediaPipeFaceAnalyser:
    """One detector + one landmarker. Not thread-safe: the pool gives it to one thread at a time."""

    def __init__(self, model_dir: str) -> None:
        mp, BaseOptions, vision = load_mediapipe_tasks()

        detector_path = os.path.join(model_dir, "blaze_face_short_range.tflite")
        landmarker_path = os.path.join(model_dir, "face_landmarker.task")
        for path in (detector_path, landmarker_path):
            if not os.path.isfile(path):
                raise FileNotFoundError("face_model_missing")
        self._mp = mp
        self._detector = vision.FaceDetector.create_from_options(
            vision.FaceDetectorOptions(
                base_options=cpu_base_options(BaseOptions, detector_path),
                running_mode=vision.RunningMode.IMAGE,
                min_detection_confidence=DETECTOR_MIN_CONF,
            )
        )
        self._landmarker = vision.FaceLandmarker.create_from_options(
            vision.FaceLandmarkerOptions(
                base_options=cpu_base_options(BaseOptions, landmarker_path),
                running_mode=vision.RunningMode.IMAGE,
                num_faces=NUM_FACES,
                min_face_detection_confidence=PRESENCE_CONF,
                min_face_presence_confidence=PRESENCE_CONF,
                output_facial_transformation_matrixes=True,
            )
        )

    def close(self) -> None:
        """Release both MediaPipe graphs (their threads would otherwise outlive the process)."""
        for task in (self._landmarker, self._detector):
            try:
                task.close()
            except Exception:  # noqa: BLE001 - closing twice or at shutdown is harmless
                pass

    def _image(self, rgb: Any) -> Any:
        import numpy as np

        return self._mp.Image(image_format=self._mp.ImageFormat.SRGB, data=np.ascontiguousarray(rgb))

    def warm_up(self) -> None:
        import numpy as np

        img = self._image(np.full((360, 640, 3), 127, dtype=np.uint8))
        self._detector.detect(img)
        self._landmarker.detect(img)

    def analyse(self, frame: DecodedFrame, crop_box: tuple[int, int, int, int] | None, detector_only: bool = False) -> FaceSample:
        """``detector_only`` (PR 4 presence samples): the detector on the whole frame, no landmarker;
        faces carry a box and a confidence only, and the sample is whole-frame."""
        if detector_only:
            return self._detect_only(frame)
        if crop_box is not None:
            rgb, scale = frame.image.crop_rgb(crop_box, CROP_MAX_SIDE)
            off_x, off_y = crop_box[0], crop_box[1]
        else:
            rgb, scale = frame.image.to_rgb(ANALYSE_MAX_SIDE)
            off_x = off_y = 0
        ah, aw = int(rgb.shape[0]), int(rgb.shape[1])
        if aw < 16 or ah < 16 or scale <= 0:
            return FaceSample(frame.t_ms, (), crop_box is None, frame.width, frame.height)
        image = self._image(rgb)
        to_src = 1.0 / scale
        detections: list[tuple[tuple[float, float, float, float], float]] = []
        if crop_box is None:
            for det in self._detector.detect(image).detections:
                bb = det.bounding_box
                score = float(det.categories[0].score) if det.categories else 0.0
                detections.append(((bb.origin_x, bb.origin_y, bb.origin_x + bb.width, bb.origin_y + bb.height), score))
        result = self._landmarker.detect(image)
        landmark_faces: list[tuple[tuple[float, float, float, float], dict[str, Any]]] = []
        matrices = list(getattr(result, "facial_transformation_matrixes", None) or [])
        for i, lms in enumerate(result.face_landmarks):
            pts = [(p.x * aw, p.y * ah) for p in lms]
            xs, ys = [p[0] for p in pts], [p[1] for p in pts]
            measures: dict[str, Any] = dict(landmark_measures(pts, to_src))
            five = kps5(pts)
            if five is not None:
                kps: list[float] = []
                for x, y in five:
                    kps += [(off_x + x * to_src) / frame.width, (off_y + y * to_src) / frame.height]
                measures["kps"] = tuple(kps)
            if i < len(matrices):
                yaw, pitch, roll = euler_from_matrix(matrices[i])
                measures.update(yaw=yaw, pitch=pitch, roll=roll)
            landmark_faces.append(((min(xs), min(ys), max(xs), max(ys)), measures))
        faces: list[Face] = []
        for box, conf, measures in merge_faces(detections, landmark_faces):
            x0, y0, x1, y1 = box
            sx0, sy0 = off_x + x0 * to_src, off_y + y0 * to_src
            sx1, sy1 = off_x + x1 * to_src, off_y + y1 * to_src
            m = measures or {}
            faces.append(
                Face(
                    cx=((sx0 + sx1) / 2) / frame.width,
                    cy=((sy0 + sy1) / 2) / frame.height,
                    w=max(0.0, sx1 - sx0) / frame.width,
                    h=max(0.0, sy1 - sy0) / frame.height,
                    conf=conf,
                    height_px=float(m.get("height_px") or (sy1 - sy0)),
                    yaw=m.get("yaw"),
                    pitch=m.get("pitch"),
                    roll=m.get("roll"),
                    eye_h=m.get("eye_h"),
                    eye_v=m.get("eye_v"),
                    eye_px=m.get("eye_px"),
                    ear=m.get("ear"),
                    lip_open=m.get("lip_open"),
                    kps=m.get("kps"),
                )
            )
        if crop_box is not None:
            faces = [f for f in faces if f.yaw is not None][:1]
        return FaceSample(frame.t_ms, sort_faces(faces), crop_box is None, frame.width, frame.height)

    def _detect_only(self, frame: DecodedFrame) -> FaceSample:
        rgb, scale = frame.image.to_rgb(ANALYSE_MAX_SIDE)
        ah, aw = int(rgb.shape[0]), int(rgb.shape[1])
        if aw < 16 or ah < 16 or scale <= 0:
            return FaceSample(frame.t_ms, (), True, frame.width, frame.height)
        to_src = 1.0 / scale
        faces: list[Face] = []
        for det in self._detector.detect(self._image(rgb)).detections:
            bb = det.bounding_box
            score = float(det.categories[0].score) if det.categories else 0.0
            sx0, sy0 = bb.origin_x * to_src, bb.origin_y * to_src
            sx1, sy1 = (bb.origin_x + bb.width) * to_src, (bb.origin_y + bb.height) * to_src
            faces.append(
                Face(
                    cx=((sx0 + sx1) / 2) / frame.width,
                    cy=((sy0 + sy1) / 2) / frame.height,
                    w=max(0.0, sx1 - sx0) / frame.width,
                    h=max(0.0, sy1 - sy0) / frame.height,
                    conf=score,
                    height_px=float(sy1 - sy0),
                )
            )
        return FaceSample(frame.t_ms, sort_faces(faces), True, frame.width, frame.height)
