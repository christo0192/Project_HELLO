"""The real engines on synthetic audio (no weights): PyAV decode, the decoded-duration cap, mono files,
the Silero VAD bundled with faster-whisper, Praat F0. Skipped when an engine is not installed, unless
ACCENT_SCORER_REQUIRE_HEAVY=1 (CI), which turns a missing engine into a failure.
"""

from __future__ import annotations

import importlib.util
import os
import pathlib

import numpy as np
import pytest

from accent_scorer import scorer

REQUIRE = os.environ.get("ACCENT_SCORER_REQUIRE_HEAVY") == "1"


def need(module: str):
    if importlib.util.find_spec(module) is None:
        if REQUIRE:
            pytest.fail(f"{module} is required (ACCENT_SCORER_REQUIRE_HEAVY=1) but not installed")
        pytest.skip(f"{module} not installed")


def wav(path: str, seconds: float, channels: int) -> None:
    import av

    sr = 16000
    t = np.arange(int(seconds * sr)) / sr
    tone = (0.3 * np.sin(2 * np.pi * 220 * t) * 32767).astype(np.int16)
    layout = "stereo" if channels == 2 else "mono"
    data = np.stack([tone, np.zeros_like(tone)], axis=1).reshape(1, -1) if channels == 2 else tone.reshape(1, -1)
    with av.open(path, "w") as out:
        stream = out.add_stream("pcm_s16le", rate=sr, layout=layout)
        frame = av.AudioFrame.from_ndarray(data, format="s16", layout=layout)
        frame.sample_rate = sr
        for packet in stream.encode(frame):
            out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)


pytestmark = pytest.mark.heavy


def test_pyav_decodes_stereo_and_reports_mono(tmp_path):
    need("av")
    s, m = str(tmp_path / "s.wav"), str(tmp_path / "m.wav")
    wav(s, 3.0, 2)
    wav(m, 3.0, 1)
    left, right, nch = scorer._decode(s)
    assert nch == 2 and abs(len(left) - 48000) < 1600 and np.abs(left).max() > 1000 and np.abs(right).max() == 0
    assert scorer._decode(m)[2] == 1


def test_the_decoded_duration_cap_stops_decoding(tmp_path):
    need("av")
    p = str(tmp_path / "long.wav")
    wav(p, 6.0, 2)
    with pytest.raises(scorer.ScoreStop) as stop:
        scorer._decode(p, max_s=2.0)
    assert stop.value.code == "too_long"
    assert len(scorer._decode(p, max_s=10.0)[0]) > 0


def test_a_mono_only_candidate_is_unusable_through_the_real_decoder(tmp_path, monkeypatch):
    need("av")
    monkeypatch.setattr(scorer, "_load", lambda model_path=None, threads=None: {"params": {"min_speech_s": 20.0}})
    m = str(tmp_path / "m.wav")
    wav(m, 2.0, 1)
    bad = tmp_path / "bad.audio"
    bad.write_bytes(b"not audio at all")
    out = scorer.score_candidate([m, str(bad)])
    assert (out["status"], out["code"]) == ("unusable", "mono_or_empty")
    out = scorer.score_candidate([str(bad)])
    assert (out["status"], out["code"]) == ("unusable", "decode_failed")


def test_the_bundled_silero_vad_runs_offline():
    need("faster_whisper")
    import faster_whisper

    assets = pathlib.Path(faster_whisper.__file__).parent / "assets"
    assert any(p.name.startswith("silero") and p.suffix == ".onnx" for p in assets.iterdir())
    assert scorer._speech_segments(np.zeros(32000, np.int16)) == []


def test_praat_finds_f0_on_a_tone():
    need("parselmouth")
    tone = (0.3 * np.sin(2 * np.pi * 150 * np.arange(32000) / 16000)).astype(np.float32)
    assert scorer._f0_median(tone) is not None
    assert scorer._f0_median(np.zeros(32000, np.float32)) is None
