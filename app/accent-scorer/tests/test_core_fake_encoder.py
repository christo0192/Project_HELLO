"""The real scorer.py chain with a FAKE encoder and fake engines (no torch, no weights, no PyAV).

Only the engines are replaced (_load's torch + encoder, _decode, _speech_segments, _f0_median); the
service additions (codes, unusable, caps, stop checks) and the core's own control flow run for real.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import pathlib
import sys

import numpy as np
import pytest

from accent_scorer import scorer
from accent_scorer.app import _score
from accent_scorer.service import map_core

HERE = pathlib.Path(__file__).resolve().parent.parent
SR = scorer.SR


class _T:
    def __init__(self, a):
        self.a = a

    def __getitem__(self, i):
        return _T(self.a[i])

    def numpy(self):
        return self.a


class FakeTorch:
    def inference_mode(self):
        return contextlib.nullcontext()

    def from_numpy(self, a):
        return _T(np.asarray(a))


class FakeEncoder:
    """hidden_states[16] = 50 frames per second of a deterministic function of the window."""

    def __init__(self):
        self.windows = 0

    def __call__(self, x, output_hidden_states=True):
        self.windows += 1
        a = x.a[0]
        frames = max(1, len(a) // 320)
        h = np.tile(np.linspace(-1, 1, 1024)[None, :], (frames, 1)) * float(np.abs(a).mean() + 1)

        class Out:
            hidden_states = [None] * 16 + [_T(h[None])]

        return Out


@pytest.fixture
def fake(monkeypatch):
    z = np.load(HERE / "accent_scorer" / "accent_model_v1.npz")
    params = {k: z[k] for k in z.files}
    enc = FakeEncoder()
    state = {"model": enc, "params": params, "layer": 16, "torch": FakeTorch()}
    monkeypatch.setattr(scorer, "_load", lambda model_path=None, threads=None: state)
    files: dict[str, object] = {}

    def decode(path, max_s=None):
        f = files[path]
        if isinstance(f, Exception):
            raise f
        left, right, nch = f
        if max_s and len(left) > max_s * SR:
            raise scorer.ScoreStop("too_long")
        return left, right, nch

    monkeypatch.setattr(scorer, "_decode", decode)
    monkeypatch.setattr(scorer, "_speech_segments", lambda left: [(0.0, len(left) / SR)])
    monkeypatch.setattr(scorer, "_f0_median", lambda x: 140.0)
    return files, enc


def call(seconds, nch=2, rng=0):
    r = np.random.default_rng(rng)
    left = (r.standard_normal(int(seconds * SR)) * 3000).astype(np.int16)
    right = np.zeros_like(left)
    return left, right, nch


def test_ok_scores_and_the_service_wrapper_drops_pitch(fake):
    files, enc = fake
    files["a"] = call(35)
    out = scorer.score_candidate(["a"])
    assert out["status"] == "ok" and np.isfinite(out["score"]) and out["code"] is None
    assert out["f0_median"] == 140.0                     # the core keeps it for audits ...
    wrapped = _score(scorer, ["a"], None)
    assert "f0_median" not in wrapped                    # ... the service never sees it
    assert enc.windows >= 4
    assert map_core(wrapped, "k")["status"] == "ok"


def test_mono_only_is_unusable_mono_or_empty(fake):
    files, _ = fake
    files["m1"] = call(60, nch=1)
    files["m2"] = call(60, nch=1)
    out = scorer.score_candidate(["m1", "m2"])
    assert (out["status"], out["code"], out["calls"]) == ("unusable", "mono_or_empty", 0)
    assert map_core(out, "k") == {"type": "result", "key": "k", "model_version": scorer.MODEL_VERSION,
                                  "status": "unusable", "score": None, "speech_seconds": None, "calls": 0,
                                  "code": "mono_or_empty"}


def test_every_file_unreadable_is_unusable_decode_failed(fake):
    files, _ = fake
    files["x"] = ValueError("broken")
    files["y"] = OSError("broken")
    out = scorer.score_candidate(["x", "y"])
    assert (out["status"], out["code"]) == ("unusable", "decode_failed")


def test_one_mono_call_is_skipped_and_the_rest_is_scored(fake):
    files, _ = fake
    files["m"] = call(60, nch=1)
    files["s"] = call(40)
    out = scorer.score_candidate(["m", "s"])
    assert out["status"] == "ok" and out["calls"] == 1


def test_under_20_s_of_speech_is_too_short(fake):
    files, _ = fake
    files["a"] = call(12)
    out = scorer.score_candidate(["a"])
    assert out["status"] == "too_short" and out["score"] is None
    assert map_core(out, "k")["status"] == "too_short" and map_core(out, "k")["code"] is None


def test_the_speech_cap_keeps_only_the_first_seconds(fake):
    files, _ = fake
    files["a"] = call(400)
    out = scorer.score_candidate(["a"], max_speech_s=360)
    assert out["status"] == "ok" and out["speech_seconds"] == 360.0


def test_decoded_duration_caps_give_unusable_too_long(fake):
    files, _ = fake
    files["a"] = call(50)
    files["b"] = call(50)
    assert scorer.score_candidate(["a"], max_file_s=40)["code"] == "too_long"
    out = scorer.score_candidate(["a", "b"], max_file_s=60, max_total_s=90)
    assert (out["status"], out["code"], out["score"]) == ("unusable", "too_long", None)


def test_should_stop_is_checked_between_encoder_windows(fake):
    files, enc = fake
    files["a"] = call(120)                               # 12 windows
    asked = []

    def stop_after_three_windows():
        asked.append(enc.windows)
        return "cancelled" if enc.windows >= 3 else None

    out = scorer.score_candidate(["a"], should_stop=stop_after_three_windows)
    assert (out["status"], out["code"], out["score"], out["f0_median"]) == ("failed", "cancelled", None, None)
    assert enc.windows == 3


def test_timeout_from_should_stop_is_failed_timeout(fake):
    files, _ = fake
    files["a"] = call(30)
    out = scorer.score_candidate(["a"], should_stop=lambda: "timeout")
    assert map_core(out, "k")["status"] == "failed" and map_core(out, "k")["code"] == "timeout"


def test_an_exception_is_failed_internal(fake, monkeypatch):
    files, _ = fake
    files["a"] = call(30)

    def boom(x):
        raise RuntimeError("free text that must not leave")

    monkeypatch.setattr(scorer, "_speech_segments", boom)
    out = scorer.score_candidate(["a"])
    assert (out["status"], out["code"]) == ("failed", "internal")
    assert map_core(out, "k")["code"] == "internal"


# ── the real module, imported without torch ───────────────────────────────────────────────────
def test_real_scorer_module_imports_without_torch_and_keeps_its_constants():
    assert "torch" not in sys.modules
    assert scorer.MODEL_VERSION == "xlsr16-s2-p5-v1"
    assert (scorer.SR, scorer.WINDOW_S, scorer.TAIL_MIN_S, scorer.SEG_MIN_S) == (16000, 10.0, 0.5, 0.3)
    assert (scorer.RMS_HOP, scorer.RMS_WIN) == (160, 480)
    assert (scorer.LEAK_BOT_ACTIVE_SHARE, scorer.LEAK_LEVEL_RATIO) == (0.8, 2.0)
    assert scorer.VAD == dict(threshold=0.5, min_speech_duration_ms=150, min_silence_duration_ms=150, speech_pad_ms=30)
    assert scorer.F0 == dict(time_step=0.01, pitch_floor=60.0, pitch_ceiling=400.0, min_voiced_frames=21)
    assert scorer.ENCODER == "facebook/wav2vec2-xls-r-300m"


def test_the_model_file_and_reference_scores_are_the_frozen_ones():
    npz = HERE / "accent_scorer" / "accent_model_v1.npz"
    assert hashlib.sha256(npz.read_bytes()).hexdigest() == "253b52651587199c868b155921256c2e7df51bbc25300a4ca0f15305b3e84820"
    z = np.load(npz)
    assert str(z["model_version"]) == scorer.MODEL_VERSION
    assert int(z["layer"]) == 16 and float(z["min_speech_s"]) == 20.0
    sys.path.insert(0, str(HERE / "tools"))
    import fetch_encoder

    assert str(z["encoder_revision"]) == fetch_encoder.REVISION == "13c621bf60edceade45b15915ef17bfbe73e4979"
    assert str(z["encoder"]) == fetch_encoder.REPO_ID == scorer.ENCODER
    assert fetch_encoder.FILES["model.safetensors"][0] == "683ca455157e8c9da75a67eb0c7737768f3db9f0876e3ca1fec53320babdfe6b"
    ref = json.loads((HERE / "reference_scores.json").read_text())
    assert ref["model_version"] == scorer.MODEL_VERSION
    assert len(ref["scores"]) == 193
    for row in ref["scores"]:                                     # numbers and two labels, no ids
        assert set(row) == {"score", "group", "source"}
        assert isinstance(row["score"], float)
        assert row["group"] in ("cleared", "not_cleared", "unlabelled")
    assert set(ref) == {"model_version", "note", "scores"}


def test_parity_file_is_never_in_the_service_folder():
    assert not (HERE / "parity.json").exists()
    assert not (HERE / "accent_scorer" / "parity.json").exists()
