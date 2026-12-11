"""The identity engines: alignment geometry, the voice front ends, the ONNX adapters.

- Pure numpy parts run everywhere.
- The ONNX adapters run under ONNX Runtime on tiny SYNTHETIC graphs built here with ``onnx`` (the
  same input and output contract as the real files), so the plumbing is proven without any model.
- ``identity_face`` / ``identity_voice`` tests run the REAL AuraFace-v1 file and the REAL exported
  speaker models (CI exports them with PyTorch; see conftest). Inputs are synthetic images and
  signals: no face or voice of any person is used or stored.
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
import pytest
from conftest import model_dir

from r1_watch.engines import face_id, voice
from r1_watch.engines.face_id import (
    ARCFACE_DST,
    AlignedCropper,
    align_from_crop,
    laplacian_variance,
    similarity_transform,
    warp_affine,
)
from r1_watch.media import DecodedFrame
from r1_watch.observations import Face

# ── geometry ────────────────────────────────────────────────────────────────


def _apply(m: np.ndarray, pts: np.ndarray) -> np.ndarray:
    return pts @ m[:, :2].T + m[:, 2]


def test_similarity_transform_recovers_rotation_scale_and_shift() -> None:
    angle, scale, shift = np.deg2rad(17.0), 2.3, np.array([40.0, -12.0])
    rot = scale * np.array([[np.cos(angle), -np.sin(angle)], [np.sin(angle), np.cos(angle)]])
    src = ARCFACE_DST * 1.7 + 5
    dst = src @ rot.T + shift
    m = similarity_transform(src, dst)
    assert np.allclose(_apply(m, src), dst, atol=1e-6)


def test_alignment_puts_the_five_points_on_the_arcface_template() -> None:
    # A synthetic image with five bright dots at known (rotated, scaled) positions.
    angle = np.deg2rad(-12.0)
    rot = 3.1 * np.array([[np.cos(angle), -np.sin(angle)], [np.sin(angle), np.cos(angle)]])
    pts = ARCFACE_DST @ rot.T + np.array([60.0, 30.0])
    img = np.zeros((480, 480, 3), dtype=np.uint8)
    for x, y in pts:
        img[int(round(y)) - 2 : int(round(y)) + 3, int(round(x)) - 2 : int(round(x)) + 3] = 255
    aligned = align_from_crop(img, pts)
    assert aligned.shape == (112, 112, 3) and aligned.dtype == np.uint8
    for x, y in ARCFACE_DST:
        assert aligned[int(round(y)), int(round(x))].mean() > 100  # each dot lands on its template point


def test_warp_outside_the_source_is_black_and_identity_is_lossless() -> None:
    img = (np.arange(112 * 112 * 3) % 251).astype(np.uint8).reshape(112, 112, 3)
    ident = np.array([[1.0, 0, 0], [0, 1.0, 0]])
    assert np.array_equal(warp_affine(img, ident), img)
    shifted = warp_affine(img, np.array([[1.0, 0, 200.0], [0, 1.0, 0]]))
    assert shifted.max() == 0


def test_sharpness_prefers_detail_over_blur() -> None:
    rng = np.random.default_rng(3)
    sharp = rng.integers(0, 255, (112, 112, 3), dtype=np.uint8)
    blurred = np.full((112, 112, 3), 128, dtype=np.uint8)
    assert laplacian_variance(sharp) > 1000 > laplacian_variance(blurred) == 0.0


class _Image:
    def __init__(self, rgb: np.ndarray) -> None:
        self.rgb = rgb

    def to_rgb(self, max_side: int) -> tuple[np.ndarray, float]:
        return self.rgb, 1.0

    def crop_rgb(self, box: tuple[int, int, int, int], max_side: int) -> tuple[np.ndarray, float]:
        x0, y0, x1, y1 = box
        return self.rgb[y0:y1, x0:x1], 1.0


def test_aligned_cropper_cuts_from_the_source_frame() -> None:
    rgb = np.random.default_rng(5).integers(0, 255, (720, 1280, 3), dtype=np.uint8)
    frame = DecodedFrame(0, 1280, 720, True, _Image(rgb))
    cx, cy, h = 0.5, 0.45, 0.35
    kps = (
        cx - 0.05,
        cy - 0.05,
        cx + 0.05,
        cy - 0.05,
        cx,
        cy + 0.01,
        cx - 0.04,
        cy + 0.08,
        cx + 0.04,
        cy + 0.08,
    )
    face = Face(cx=cx, cy=cy, w=h * 0.6, h=h, conf=0.9, height_px=250, kps=kps)
    out = AlignedCropper().crop(frame, face)
    assert out is not None
    aligned, sharp = out
    assert aligned.shape == (112, 112, 3) and sharp > 0
    assert AlignedCropper().crop(frame, Face(cx=cx, cy=cy, w=0.2, h=0.3, conf=0.9, height_px=200)) is None  # no points


# ── voice front ends ────────────────────────────────────────────────────────

ECAPA_PARAMS = {
    "sample_rate": 16000,
    "n_fft": 400,
    "win_length": 400,
    "hop_length": 160,
    "n_mels": 80,
    "f_min": 0.0,
    "f_max": 8000.0,
    "amin": 1e-10,
    "ref_value": 1.0,
    "top_db": 80.0,
}
REDIM_PARAMS = {
    "sample_rate": 16000,
    "n_fft": 512,
    "win_length": 400,
    "hop_length": 160,
    "n_mels": 72,
    "f_min": 20.0,
    "f_max": 7600.0,
    "norm_signal": True,
    "do_preemph": True,
    "pad_right_samples": 0,
}


def _speech_like(seed: int = 1) -> np.ndarray:
    rng = np.random.default_rng(seed)
    t = np.arange(voice.WINDOW_SAMPLES) / 16000
    x = sum((0.4 / k) * np.sin(2 * np.pi * 140 * k * t) for k in range(1, 10))
    return (0.3 * x * (1 + 0.5 * np.sin(2 * np.pi * 3 * t)) + 0.01 * rng.standard_normal(len(t))).astype(np.float32)


def test_speechbrain_fbank_shape_normalisation_and_floor() -> None:
    feats = voice.speechbrain_fbank(_speech_like(), ECAPA_PARAMS)
    assert feats.shape == (301, 80) and feats.dtype == np.float32
    assert np.allclose(feats.mean(axis=0), 0.0, atol=1e-3)  # sentence mean normalisation
    silent = voice.speechbrain_fbank(np.zeros(voice.WINDOW_SAMPLES, dtype=np.float32), ECAPA_PARAMS)
    assert np.isfinite(silent).all()


def test_mel_matrices_are_triangles_peaking_at_one() -> None:
    sb = voice.speechbrain_fbank_matrix(400, 80, 0.0, 8000.0, 16000)
    # narrow low-frequency triangles fall between the 40 Hz bins (SpeechBrain behaves the same)
    assert sb.shape == (201, 80) and sb.min() >= 0 and sb.max() <= 1.0 and (sb.sum(axis=0) > 0).all()
    assert sb.max(axis=0)[40:].min() > 0.5
    ta = voice.torchaudio_mel_matrix(257, 20.0, 7600.0, 72, 16000)
    assert ta.shape == (257, 72) and ta.min() >= 0 and ta.max() <= 1.0 + 1e-9
    assert (ta.sum(axis=0) > 0).all()  # no empty filter at this resolution


def test_redimnet_mel_shape_and_time_mean() -> None:
    feats = voice.redimnet_mel(_speech_like(), REDIM_PARAMS)
    assert feats.shape == (72, 301) and np.allclose(feats.mean(axis=1), 0.0, atol=1e-3)


REDIM_TF_PARAMS = {
    "sample_rate": 16000, "n_fft": 512, "win_length": 400, "hop_length": 160, "conv_padding": 80, "n_mels": 72,
    "f_min": 20.0, "f_max": 7600.0, "norm_signal": True, "norm_eps": 1e-8, "do_preemph": True, "preemph_coef": 0.97, "eps": 1e-8,
}  # fmt: skip


def test_redimnet_tf_matches_an_independent_fft_reading_of_the_tf_front_end() -> None:
    """``feat_type`` tf (the pinned b3-vox2-lm checkpoint): the conv-kernel DFT equals |rfft|^2 of
    the zero-padded, symmetric-Hamming-windowed frames (bins 0..255), through ReDimNet2's mel matrix."""
    wav = _speech_like(3)
    feats = voice.redimnet_tf(wav, REDIM_TF_PARAMS)
    assert feats.shape == (72, 299) and feats.dtype == np.float32
    assert np.allclose(feats.mean(axis=1), 0.0, atol=1e-3)
    x = wav.astype(np.float64)
    x = (x - x.mean()) / (x.std() + 1e-8)
    x = np.concatenate([[x[0] - 0.97 * x[1]], x[1:] - 0.97 * x[:-1]])
    xp = np.pad(x, (80, 80))
    win = 0.54 - 0.46 * np.cos(2 * np.pi * np.arange(400) / 399)
    frames = np.stack([xp[i * 160 : i * 160 + 400] * win for i in range(299)])
    power = np.abs(np.fft.rfft(frames, n=512, axis=1)[:, :256]) ** 2
    # ReDimNet2's own matrix: mel points between 20 and 7600 Hz against linspace(0, 8000, 256) bins
    mel = lambda hz: 2595 * np.log10(1 + hz / 700.0)  # noqa: E731
    pts = np.linspace(mel(20), mel(7600), 74)
    bins = mel(np.linspace(0, 8000, 256))[1:, None]
    tri = np.maximum(0, np.minimum((bins - pts[None, :-2]) / (pts[1:-1] - pts[:-2]), (pts[None, 2:] - bins) / (pts[2:] - pts[1:-1])))
    fb = np.vstack([np.zeros((1, 72)), tri])
    ref = np.log(np.clip(power @ fb, 1e-8, 1e8).T + 1e-8)
    ref -= ref.mean(axis=1, keepdims=True)
    assert np.max(np.abs(ref - feats)) < 2e-3
    assert voice.frontend("redimnet_tf", wav, REDIM_TF_PARAMS).shape == (72, 299)


def test_hamming_matches_the_periodic_definition() -> None:
    w = voice.hamming_periodic(400)
    assert w[0] == pytest.approx(0.08) and w[200] == pytest.approx(1.0)


# ── ONNX adapters on synthetic graphs ───────────────────────────────────────


def _linear_graph(path: Path, input_name: str, in_shape: list, reduce_axes: list[int], weight: np.ndarray, out_dim: int) -> None:
    import onnx
    from onnx import TensorProto, helper, numpy_helper

    nodes = [
        helper.make_node("ReduceMean", [input_name, "axes"], ["pooled"], keepdims=0),
        helper.make_node("MatMul", ["pooled", "w"], ["out"]),
    ]
    graph = helper.make_graph(
        nodes,
        "synthetic",
        [helper.make_tensor_value_info(input_name, TensorProto.FLOAT, in_shape)],
        [helper.make_tensor_value_info("out", TensorProto.FLOAT, [1, out_dim])],
        initializer=[
            numpy_helper.from_array(np.array(reduce_axes, dtype=np.int64), "axes"),
            numpy_helper.from_array(weight.astype(np.float32), "w"),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 18)])
    model.ir_version = 9
    onnx.save(model, str(path))


def _write_voice_model(folder: Path, engine: str = "ecapa", **meta_over: object) -> None:
    rng = np.random.default_rng(11)
    if engine == "ecapa":
        shape, axes, frontend, params = [1, 301, 80], [1], "speechbrain_fbank", ECAPA_PARAMS
        weight = rng.standard_normal((80, 192))
    else:
        shape, axes, frontend, params = [1, 72, 301], [2], "redimnet_mel", REDIM_PARAMS
        weight = rng.standard_normal((72, 192))
    onnx_name, meta_name = voice.model_files(engine)
    _linear_graph(folder / onnx_name, "feats", shape, axes, weight, 192)
    meta = {"engine": engine, "frontend": frontend, "params": params, "input_shape": shape, "window_samples": 48000, "embed_dim": 192}
    meta.update(meta_over)
    (folder / meta_name).write_text(json.dumps(meta), encoding="utf-8")


@pytest.mark.parametrize("engine", ["ecapa", "redimnet2"])
def test_onnx_voice_adapter_runs_a_synthetic_graph(tmp_path: Path, engine: str) -> None:
    _write_voice_model(tmp_path, engine)
    emb = voice.OnnxVoiceEmbedder(str(tmp_path), engine)
    emb.warm_up()
    a = emb.embed(_speech_like(1))
    b = emb.embed(_speech_like(1))
    c = emb.embed(_speech_like(2) * 0.1 + np.roll(_speech_like(1), 4000))
    assert a.shape == (192,) and abs(float(np.linalg.norm(a)) - 1.0) < 1e-5
    assert np.array_equal(a, b) and not np.array_equal(a, c)
    with pytest.raises(ValueError):
        emb.embed(np.zeros(16000, dtype=np.float32))


def test_voice_adapter_refuses_a_sidecar_it_does_not_understand(tmp_path: Path) -> None:
    _write_voice_model(tmp_path, "ecapa", frontend="mfcc")
    with pytest.raises(RuntimeError, match="voice_sidecar_invalid"):
        voice.OnnxVoiceEmbedder(str(tmp_path), "ecapa")
    _write_voice_model(tmp_path, "ecapa", input_shape=[1, 300, 80])
    emb = voice.OnnxVoiceEmbedder(str(tmp_path), "ecapa")
    with pytest.raises(RuntimeError, match="voice_feature_shape"):
        emb.embed(_speech_like())
    with pytest.raises(FileNotFoundError, match="voice_model_missing"):
        voice.OnnxVoiceEmbedder(str(tmp_path), "redimnet2")
    with pytest.raises(ValueError, match="voice_engine_unknown"):
        voice.OnnxVoiceEmbedder(str(tmp_path), "xvector")


def test_auraface_adapter_runs_a_synthetic_graph(tmp_path: Path) -> None:
    import onnx
    from onnx import TensorProto, helper, numpy_helper

    w = np.random.default_rng(2).standard_normal((3, 512)).astype(np.float32)
    nodes = [
        helper.make_node("GlobalAveragePool", ["data"], ["gap"]),
        helper.make_node("Flatten", ["gap"], ["flat"]),
        helper.make_node("MatMul", ["flat", "w"], ["emb"]),
    ]
    graph = helper.make_graph(
        nodes,
        "synthetic_face",
        [helper.make_tensor_value_info("data", TensorProto.FLOAT, ["N", 3, 112, 112])],
        [helper.make_tensor_value_info("emb", TensorProto.FLOAT, ["N", 512])],
        initializer=[numpy_helper.from_array(w, "w")],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    model.ir_version = 8
    onnx.save(model, str(tmp_path / face_id.AURAFACE_FILE))
    emb = face_id.AuraFaceEmbedder(str(tmp_path))
    emb.warm_up()
    red = np.zeros((112, 112, 3), dtype=np.uint8)
    red[..., 0] = 255
    e = emb.embed(red)
    assert e.shape == (512,) and abs(float(np.linalg.norm(e)) - 1.0) < 1e-5
    # RGB order and (x - 127.5) / 127.5: a pure red image gives channel means (1, -1, -1)
    expected = np.array([1.0, -1.0, -1.0], dtype=np.float32) @ w
    assert np.allclose(e, expected / np.linalg.norm(expected), atol=1e-5)


# ── the REAL model files (CI: always; locally when present) ─────────────────


def _synthetic_face(seed: int) -> np.ndarray:
    """A cartoon face (ellipse, eyes, nose, mouth) on the ArcFace template; not a person."""
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:112, 0:112]
    img = np.zeros((112, 112, 3), dtype=np.float32) + rng.uniform(20, 60, 3)
    skin = rng.uniform(120, 220, 3)
    head = ((xx - 56) / (38 + rng.uniform(-4, 4))) ** 2 + ((yy - 62) / (50 + rng.uniform(-4, 4))) ** 2 <= 1
    img[head] = skin
    for x, y in ARCFACE_DST[:2]:
        img[((xx - x) ** 2 + (yy - y) ** 2) <= rng.uniform(9, 20)] = (30, 30, 30)
    nx, ny = ARCFACE_DST[2]
    img[(abs(xx - nx) <= 2) & (yy >= ny - 12) & (yy <= ny)] = skin * 0.7
    (mlx, mly), (mrx, _) = ARCFACE_DST[3], ARCFACE_DST[4]
    img[(xx >= mlx) & (xx <= mrx) & (abs(yy - mly) <= rng.uniform(1, 4))] = (150, 40, 50)
    img += rng.normal(0, 3, img.shape)
    return np.clip(img, 0, 255).astype(np.uint8)


@pytest.mark.identity_face
def test_real_auraface_is_deterministic_unit_and_stable_under_small_shifts() -> None:
    emb = face_id.AuraFaceEmbedder(str(model_dir()))
    emb.warm_up()
    a = _synthetic_face(1)
    e1, e2 = emb.embed(a), emb.embed(a)
    shifted = emb.embed(np.roll(a, 1, axis=1))
    other = emb.embed(_synthetic_face(7))
    assert e1.shape == (512,) and abs(float(np.linalg.norm(e1)) - 1.0) < 1e-4
    assert np.allclose(e1, e2, atol=1e-5)
    # a 1-pixel shift of the same image is far closer than a different synthetic face
    assert float(e1 @ shifted) > float(e1 @ other)
    assert float(e1 @ shifted) > 0.9
    t0 = time.perf_counter()
    for _ in range(3):
        emb.embed(a)
    assert (time.perf_counter() - t0) / 3 < 5.0  # CPU budget sanity: one check every 10 s


@pytest.mark.identity_voice
@pytest.mark.parametrize("engine", ["ecapa", "redimnet2"])
def test_real_exported_speaker_models_load_and_separate_synthetic_voices(engine: str) -> None:
    meta = json.loads((model_dir() / voice.model_files(engine)[1]).read_text(encoding="utf-8"))
    assert meta["parity"]["cos_min"] >= 0.999 and meta["parity"]["export_cos_min"] >= 0.999
    emb = voice.OnnxVoiceEmbedder(str(model_dir()), engine)
    emb.warm_up()
    a1 = emb.embed(_speech_like(1))
    a2 = emb.embed(_speech_like(1) * 0.7 + 0.002 * np.random.default_rng(9).standard_normal(voice.WINDOW_SAMPLES).astype(np.float32))
    t = np.arange(voice.WINDOW_SAMPLES) / 16000
    b = emb.embed((0.3 * np.sign(np.sin(2 * np.pi * 95 * t)) * np.sin(2 * np.pi * 2300 * t)).astype(np.float32))
    assert a1.shape == (int(meta["embed_dim"]),) and abs(float(np.linalg.norm(a1)) - 1.0) < 1e-4
    assert float(a1 @ a2) > float(a1 @ b)
    t0 = time.perf_counter()
    for _ in range(3):
        emb.embed(_speech_like(3))
    assert (time.perf_counter() - t0) / 3 < 2.0  # one window every 1.5 s of speech per call
