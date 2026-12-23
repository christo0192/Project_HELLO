"""The real engines on synthetic audio (no weights): PyAV decode (mp3 only, local files only), the
decoded-duration cap, mono files, the Silero VAD bundled with faster-whisper, Praat F0. Skipped when an
engine is not installed, unless ACCENT_SCORER_REQUIRE_HEAVY=1 (CI), which turns a missing engine into a
failure.
"""

from __future__ import annotations

import importlib.util
import os
import pathlib

import numpy as np
import pytest

from accent_scorer import scorer

REQUIRE = os.environ.get("ACCENT_SCORER_REQUIRE_HEAVY") == "1"
SR = 16000


def need(module: str):
    if importlib.util.find_spec(module) is None:
        if REQUIRE:
            pytest.fail(f"{module} is required (ACCENT_SCORER_REQUIRE_HEAVY=1) but not installed")
        pytest.skip(f"{module} not installed")


def tones(seconds: float):
    t = np.arange(int(seconds * SR)) / SR
    left = (0.3 * np.sin(2 * np.pi * 220 * t) * 32767).astype(np.int16)
    right = (0.1 * np.sin(2 * np.pi * 330 * t) * 32767).astype(np.int16)
    return left, right


def mp3(path: str, seconds: float, channels: int = 2) -> None:
    import av

    left, right = tones(seconds)
    layout = "stereo" if channels == 2 else "mono"
    data = np.stack([left, right]) if channels == 2 else left.reshape(1, -1)
    with av.open(path, "w", format="mp3") as out:
        stream = out.add_stream("libmp3lame", rate=SR, layout=layout)
        frame = av.AudioFrame.from_ndarray(data, format="s16p", layout=layout)
        frame.sample_rate = SR
        for packet in stream.encode(frame):
            out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)


def wav(path: str, seconds: float) -> None:
    import av

    left, right = tones(seconds)
    with av.open(path, "w", format="wav") as out:
        stream = out.add_stream("pcm_s16le", rate=SR, layout="stereo")
        frame = av.AudioFrame.from_ndarray(np.stack([left, right], axis=1).reshape(1, -1), format="s16", layout="stereo")
        frame.sample_rate = SR
        for packet in stream.encode(frame):
            out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)


def research_decode(path: str):
    """The research core's _decode, verbatim (before the service's format and protocol checks)."""
    import av
    c = av.open(str(path))
    try:
        s = c.streams.audio[0]
        nch = s.codec_context.channels if hasattr(s.codec_context, "channels") else s.channels
        rs = av.AudioResampler(format="s16p", layout="stereo", rate=SR)
        chunks = []
        for frame in c.decode(s):
            for f in rs.resample(frame):
                chunks.append(f.to_ndarray())
        try:
            for f in rs.resample(None):
                chunks.append(f.to_ndarray())
        except Exception:
            pass
    finally:
        c.close()
    a = np.concatenate(chunks, axis=1)
    return a[0].astype(np.int16), a[1].astype(np.int16), int(nch)


pytestmark = pytest.mark.heavy
PLAYLIST = ("#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nhttp://127.0.0.1:9/seg.mp3\n#EXTINF:10,\n"
            "file:///etc/hostname\n#EXT-X-ENDLIST\n")


def test_an_accepted_mp3_decodes_to_exactly_the_research_samples(tmp_path):
    need("av")
    p = str(tmp_path / "call-0.audio")          # the service's temp name: the format is probed, not taken from it
    mp3(p, 3.0)
    left, right, nch = scorer._decode(p)
    ref_left, ref_right, ref_nch = research_decode(p)
    assert nch == ref_nch == 2
    assert np.array_equal(left, ref_left) and np.array_equal(right, ref_right)
    assert abs(len(left) - 48000) < 3200 and np.abs(left).max() > 1000


def test_a_mono_mp3_reports_one_channel(tmp_path):
    need("av")
    p = str(tmp_path / "m.audio")
    mp3(p, 2.0, channels=1)
    assert scorer._decode(p)[2] == 1


@pytest.mark.parametrize("name", ["call-0.audio", "list.m3u8", "renamed.mp3"])
def test_a_playlist_is_refused(tmp_path, name):
    need("av")
    p = tmp_path / name
    p.write_text(PLAYLIST)
    with pytest.raises(Exception):  # noqa: B017 - any refusal: the scorer counts every one as a decode failure
        scorer._decode(str(p))


def test_a_concat_list_and_a_wav_are_refused(tmp_path):
    need("av")
    other = tmp_path / "other.audio"
    mp3(str(other), 1.0)
    concat = tmp_path / "concat.audio"
    concat.write_text(f"ffconcat version 1.0\nfile '{other.as_posix()}'\n")
    w = str(tmp_path / "w.audio")
    wav(w, 1.0)
    for path in (str(concat), w):
        with pytest.raises(Exception):  # noqa: B017
            scorer._decode(path)


def test_refused_files_give_decode_failed_through_the_scorer(tmp_path, monkeypatch):
    need("av")
    monkeypatch.setattr(scorer, "_load", lambda model_path=None, threads=None: {"params": {"min_speech_s": 20.0}})
    playlist = tmp_path / "list.audio"
    playlist.write_text(PLAYLIST)
    w = str(tmp_path / "w.audio")
    wav(w, 1.0)
    out = scorer.score_candidate([str(playlist), w])
    assert (out["status"], out["code"]) == ("unusable", "decode_failed")


def test_the_decoded_duration_cap_stops_decoding(tmp_path):
    need("av")
    p = str(tmp_path / "long.audio")
    mp3(p, 6.0)
    with pytest.raises(scorer.ScoreStop) as stop:
        scorer._decode(p, max_s=2.0)
    assert stop.value.code == "too_long"
    assert len(scorer._decode(p, max_s=10.0)[0]) > 0


def test_a_mono_only_candidate_is_unusable_through_the_real_decoder(tmp_path, monkeypatch):
    need("av")
    monkeypatch.setattr(scorer, "_load", lambda model_path=None, threads=None: {"params": {"min_speech_s": 20.0}})
    m = str(tmp_path / "m.audio")
    mp3(m, 2.0, channels=1)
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
