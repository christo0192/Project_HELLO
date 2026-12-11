"""``pb_identity_face``: face continuity embeddings with AuraFace-v1 (design section 4, task B2).

Only AuraFace's RECOGNITION model is used (``glintr100.onnx`` of ``fal/AuraFace-v1``, Apache-2.0,
512-d ArcFace-style embedding of a 112x112 aligned RGB face). Alignment uses the five points the
MediaPipe Face Landmarker already gives (``Face.kps``), never a detector from another pack: the
standard ArcFace similarity transform onto the 112x112 template, computed here in numpy.

Pixels exist only inside one call to ``AlignedCropper.crop`` and the 112x112 crop it returns; the
pipeline keeps at most the best crop of the current 10 s slot per watched person, embeds it, and
drops it. Embeddings and galleries live in process memory only (``continuity.py``).

The geometry (``similarity_transform``, ``warp_affine``, ``laplacian_variance``) is pure numpy and is
tested without ONNX Runtime or the model.
"""

from __future__ import annotations

import os
from typing import Any, Protocol

import numpy as np

from ..media import DecodedFrame
from ..observations import Face

ARC_SIZE = 112
#: The ArcFace 112x112 template (insightface ``arcface_dst``), same order as ``Face.kps``.
ARCFACE_DST = np.array(
    [
        [38.2946, 51.6963],
        [73.5318, 51.5014],
        [56.0252, 71.7366],
        [41.5493, 92.3655],
        [70.7299, 92.2041],
    ],
    dtype=np.float64,
)
#: Source crop around the face before alignment: the face box grown by this factor, at most this
#: many pixels on the long side (the 112 px target never needs more).
CROP_GROW = 1.6
CROP_MAX_SIDE = 448
EMBED_DIM = 512
AURAFACE_FILE = "glintr100.onnx"
#: insightface's ArcFaceONNX rule for graphs without a leading Sub/Mul (verified on this file):
#: RGB input, (x - 127.5) / 127.5.
INPUT_MEAN = 127.5
INPUT_STD = 127.5


def similarity_transform(src: np.ndarray, dst: np.ndarray) -> np.ndarray:
    """2x3 least-squares similarity (rotation, uniform scale, translation) mapping src -> dst.

    Umeyama's method, the same estimate as skimage's ``SimilarityTransform.estimate`` that
    insightface's ``norm_crop`` uses.
    """
    src = np.asarray(src, dtype=np.float64)
    dst = np.asarray(dst, dtype=np.float64)
    n = src.shape[0]
    mu_s, mu_d = src.mean(axis=0), dst.mean(axis=0)
    s0, d0 = src - mu_s, dst - mu_d
    cov = d0.T @ s0 / n
    u, sig, vt = np.linalg.svd(cov)
    d = np.ones(2)
    if np.linalg.det(cov) < 0:
        d[1] = -1.0
    rot = u @ np.diag(d) @ vt
    var_s = (s0**2).sum() / n
    scale = (sig * d).sum() / var_s if var_s > 0 else 1.0
    t = mu_d - scale * rot @ mu_s
    m = np.zeros((2, 3))
    m[:, :2] = scale * rot
    m[:, 2] = t
    return m


def warp_affine(img: np.ndarray, m: np.ndarray, size: int = ARC_SIZE) -> np.ndarray:
    """Bilinear warp of an HxWx3 uint8 image by the 2x3 forward matrix ``m`` into size x size.

    Outside the source is black (like OpenCV's default border). Pure numpy; 112x112 costs ~1 ms.
    """
    a = np.vstack([m, [0.0, 0.0, 1.0]])
    inv = np.linalg.inv(a)
    ys, xs = np.mgrid[0:size, 0:size].astype(np.float64)
    sx = inv[0, 0] * xs + inv[0, 1] * ys + inv[0, 2]
    sy = inv[1, 0] * xs + inv[1, 1] * ys + inv[1, 2]
    h, w = img.shape[0], img.shape[1]
    x0 = np.floor(sx).astype(np.int64)
    y0 = np.floor(sy).astype(np.int64)
    fx = (sx - x0)[..., None]
    fy = (sy - y0)[..., None]
    src = img.astype(np.float32)

    def at(yy: np.ndarray, xx: np.ndarray) -> np.ndarray:
        inside = ((xx >= 0) & (xx < w) & (yy >= 0) & (yy < h))[..., None]
        vals = src[np.clip(yy, 0, h - 1), np.clip(xx, 0, w - 1)]
        return np.where(inside, vals, 0.0)

    top = at(y0, x0) * (1 - fx) + at(y0, x0 + 1) * fx
    bottom = at(y0 + 1, x0) * (1 - fx) + at(y0 + 1, x0 + 1) * fx
    out = top * (1 - fy) + bottom * fy
    return np.clip(out + 0.5, 0, 255).astype(np.uint8)


def laplacian_variance(rgb: np.ndarray) -> float:
    """Sharpness: variance of the 4-neighbour Laplacian of the grey image (higher = sharper)."""
    g = rgb.astype(np.float32).mean(axis=2) if rgb.ndim == 3 else rgb.astype(np.float32)
    if g.shape[0] < 3 or g.shape[1] < 3:
        return 0.0
    lap = g[1:-1, :-2] + g[1:-1, 2:] + g[:-2, 1:-1] + g[2:, 1:-1] - 4.0 * g[1:-1, 1:-1]
    return float(lap.var())


def align_from_crop(crop: np.ndarray, kps_in_crop: np.ndarray) -> np.ndarray:
    """The 112x112 ArcFace-aligned face from a source crop and the five points in crop pixels."""
    return warp_affine(crop, similarity_transform(kps_in_crop, ARCFACE_DST))


class FaceCropper(Protocol):
    def crop(self, frame: DecodedFrame, face: Face) -> tuple[np.ndarray, float] | None:
        """(aligned 112x112x3 uint8, sharpness) or None when the face cannot be cut out."""


class AlignedCropper:
    """Cuts the face out of the SOURCE frame (best resolution the stream gives) and aligns it."""

    def crop(self, frame: DecodedFrame, face: Face) -> tuple[np.ndarray, float] | None:
        if face.kps is None or len(face.kps) != 10:
            return None
        w, h = frame.width, frame.height
        pts = np.array(face.kps, dtype=np.float64).reshape(5, 2) * np.array([w, h])
        side = max(face.w * w, face.h * h) * CROP_GROW
        cx, cy = face.cx * w, face.cy * h
        x0, y0 = max(0, int(cx - side / 2)), max(0, int(cy - side / 2))
        x1, y1 = min(w, int(cx + side / 2)), min(h, int(cy + side / 2))
        if x1 - x0 < 16 or y1 - y0 < 16:
            return None
        rgb, scale = frame.image.crop_rgb((x0, y0, x1, y1), CROP_MAX_SIDE)
        if not isinstance(rgb, np.ndarray) or rgb.ndim != 3 or rgb.shape[0] < 16 or rgb.shape[1] < 16 or scale <= 0:
            return None
        local = (pts - np.array([x0, y0])) * scale
        aligned = align_from_crop(rgb, local)
        return aligned, laplacian_variance(aligned)


class FaceEmbedder(Protocol):
    name: str

    def embed(self, aligned: np.ndarray) -> np.ndarray:
        """A unit-length embedding of one 112x112x3 uint8 RGB aligned face."""

    def warm_up(self) -> None: ...


def unit(v: np.ndarray) -> np.ndarray:
    v = np.asarray(v, dtype=np.float32).reshape(-1)
    n = float(np.linalg.norm(v))
    return v / n if n > 0 else v


class AuraFaceEmbedder:
    name = "auraface_v1"

    def __init__(self, model_dir: str, threads: int = 1) -> None:
        import onnxruntime as ort  # native: only when the real engine is built

        path = os.path.join(model_dir, AURAFACE_FILE)
        if not os.path.isfile(path):
            raise FileNotFoundError("face_id_model_missing")
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        self._session: Any = ort.InferenceSession(path, sess_options=options, providers=["CPUExecutionProvider"])
        inputs = self._session.get_inputs()
        if len(inputs) != 1 or list(inputs[0].shape[1:]) != [3, ARC_SIZE, ARC_SIZE]:
            raise RuntimeError("face_id_model_unexpected_inputs")
        self._input = inputs[0].name
        out = self._session.get_outputs()
        if len(out) != 1 or out[0].shape[-1] != EMBED_DIM:
            raise RuntimeError("face_id_model_unexpected_outputs")

    def embed(self, aligned: np.ndarray) -> np.ndarray:
        x = (aligned.astype(np.float32) - INPUT_MEAN) / INPUT_STD
        x = np.ascontiguousarray(x.transpose(2, 0, 1)[None])
        y = self._session.run(None, {self._input: x})[0]
        return unit(y[0])

    def warm_up(self) -> None:
        self.embed(np.full((ARC_SIZE, ARC_SIZE, 3), 127, dtype=np.uint8))
