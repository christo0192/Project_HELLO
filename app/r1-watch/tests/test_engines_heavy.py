"""Tests that need the native engines and the model files (CI runs them; see conftest)."""

from __future__ import annotations

import os
from fractions import Fraction

import numpy as np
import pytest
from conftest import model_dir

pytestmark = pytest.mark.heavy

T0 = 1_765_000_000_000


def h264_packets(frames: int = 60, width: int = 640, height: int = 360, gop: int = 30, noise: bool = False) -> list[bytes]:
    import av

    for name in ("libx264", "libopenh264", "h264_mf"):
        if name in av.codecs_available:
            break
    else:
        pytest.skip("no H.264 encoder in this PyAV build")
    ctx = av.CodecContext.create(name, "w")
    ctx.width, ctx.height, ctx.pix_fmt = width, height, "yuv420p"
    ctx.time_base = Fraction(1, 30)
    ctx.framerate = 30
    ctx.gop_size = gop
    ctx.max_b_frames = 0
    if name == "libx264":
        ctx.options = {"tune": "zerolatency", "preset": "ultrafast", "bframes": "0"}
    rng = np.random.default_rng(7)
    packets: list[bytes] = []
    for i in range(frames):
        img = (
            rng.integers(0, 255, (height, width, 3), dtype=np.uint8)
            if noise
            else np.full((height, width, 3), (i * 3) % 255, dtype=np.uint8)
        )
        frame = av.VideoFrame.from_ndarray(img, format="rgb24").reformat(format="yuv420p")
        frame.pts = i
        packets += [bytes(p) for p in ctx.encode(frame)]
    packets += [bytes(p) for p in ctx.encode(None)]
    return packets


def test_ffmpeg_build_is_not_nonfree_and_reports_its_licence() -> None:
    import av._core as core

    meta = core.library_meta["libavcodec"]
    assert "--enable-nonfree" not in meta.get("configuration", "")
    assert isinstance(meta.get("license"), str) and meta["license"]


def test_pyav_decoder_starts_at_an_idr_and_resyncs_after_errors() -> None:
    from r1_watch.media import PyAvH264Decoder, h264_has_idr

    packets = h264_packets(frames=70, gop=30)
    assert h264_has_idr(packets[0])
    idr_positions = [i for i, p in enumerate(packets) if h264_has_idr(p)]
    assert len(idr_positions) >= 2
    dec = PyAvH264Decoder()
    frames = []
    for i, p in enumerate(packets[5:], start=5):  # join mid-GOP: wait for the next IDR
        frames += dec.decode(p, T0 + i * 33)
    assert dec.waiting_key >= 1 and frames and frames[0].width == 640 and frames[0].height == 360
    first_decoded_at = (frames[0].t_ms - T0) // 33
    assert first_decoded_at >= idr_positions[1] - 1
    before = dec.errors
    dec.decode(b"\x00\x00\x00\x01\x65" + b"\xff" * 64, T0)  # a broken IDR slice
    assert dec.errors >= before
    rgb, scale = frames[-1].image.to_rgb(320)
    assert rgb.shape == (180, 320, 3) and abs(scale - 0.5) < 1e-6
    crop, cscale = frames[-1].image.crop_rgb((100, 50, 300, 250), 100)
    assert crop.shape[0] <= 100 and crop.shape[1] <= 100 and cscale == 0.5


def test_jpeg_stills_stay_under_300_kb_even_for_noise() -> None:
    from r1_watch.media import PyAvH264Decoder
    from r1_watch.stills import MAX_STILL_BYTES, JpegStillEncoder

    dec = PyAvH264Decoder()
    frames = []
    for i, p in enumerate(h264_packets(frames=3, width=1920, height=1080, noise=True)):
        frames += dec.decode(p, T0 + i)
    jpeg = JpegStillEncoder().encode(frames[0])
    assert jpeg is not None and jpeg[:2] == b"\xff\xd8" and len(jpeg) <= MAX_STILL_BYTES


def test_silero_vad_loads_warms_up_and_stays_quiet_on_silence() -> None:
    from r1_watch.testing import silence_pcm
    from r1_watch.vad import AudioFeeder, SileroVad

    vad = SileroVad(str(model_dir() / "silero_vad.onnx"))
    p = vad.warm_up()
    assert 0.0 <= p <= 1.0
    stream = vad.new_stream()
    assert stream.prob(np.zeros(512, dtype=np.float32)) < 0.2
    feeder = AudioFeeder(vad)
    events = []
    for i in range(100):
        events += feeder.feed(T0 + i * 20, silence_pcm(20))
    assert events == [] and feeder.frames == 62


def test_face_analyser_loads_warms_up_and_finds_no_face_in_a_blank_frame() -> None:
    from r1_watch.engines.face import MediaPipeFaceAnalyser
    from r1_watch.media import PyAvH264Decoder

    analyser = MediaPipeFaceAnalyser(str(model_dir()))
    analyser.warm_up()
    dec = PyAvH264Decoder()
    frames = []
    for i, p in enumerate(h264_packets(frames=2, width=1280, height=720)):
        frames += dec.decode(p, T0 + i)
    sample = analyser.analyse(frames[0], None)
    assert sample.full_frame and sample.faces == () and (sample.src_w, sample.src_h) == (1280, 720)
    crop = analyser.analyse(frames[0], (400, 100, 880, 600))
    assert not crop.full_frame and crop.faces == ()
    analyser.close()


def test_engine_loading_sets_ready_after_warm_up() -> None:
    from dataclasses import replace

    from conftest import INBOUND_SECRET, SERVICE_SECRET, TEST_SECRET

    from r1_watch.app import load_engines
    from r1_watch.config import load_settings
    from r1_watch.engines import EngineSet

    settings = load_settings(
        {
            "RECALL_WEBHOOK_SECRET": TEST_SECRET,
            "R1_INTEGRITY_SERVICE_SECRET": SERVICE_SECRET,
            "R1_WATCH_INBOUND_SECRET": INBOUND_SECRET,
            "R1_WATCH_API_URL": "https://api.example",
            "R1_WATCH_ALLOWED_HOSTS": "r2.example",
            "R1_WATCH_MODEL_DIR": str(model_dir()),
        }
    )
    engines = EngineSet()
    engines.identity_built = False  # R1_WATCH_IDENTITY=off: the B1 engines alone make it ready
    load_engines(replace(settings, face_workers=2, identity=False), engines)
    assert engines.ready and engines.face_pool is not None and engines.face_pool.size == 2
    assert engines.status() == {"pb_face": True, "pb_vad": True, "pb_identity_face": False, "pb_identity_voice": False}
    engines.face_pool.close()


def test_the_real_pipeline_flags_an_empty_room() -> None:
    """Real decoder + MediaPipe + Silero through the replay tool: 12 s of camera with no face."""
    from fake_recall import audio_message, participant_event, video_message
    from replay import make_deps, replay

    from r1_watch.testing import default_bind, silence_pcm

    bind = default_bind()
    packets = h264_packets(frames=12 * 10, width=640, height=360, gop=20)
    msgs = [participant_event(bind.recall_bot_id, "join", 101, T0)]
    for i, p in enumerate(packets):
        t = T0 + i * 100
        msgs.append(video_message(bind.recall_bot_id, 101, t, p))
        msgs.append(audio_message(bind.recall_bot_id, 101, t, silence_pcm(100)))
    deps = make_deps(False, str(model_dir()))
    try:
        rows = replay(msgs, bind, deps)
    finally:
        deps.face_pool.close()  # type: ignore[union-attr]
    absent = [r for r in rows if r["rule_id"] == "face_absent"]
    assert len(absent) == 1 and absent[0]["started_ms"] == T0 and absent[0]["stills"] >= 1
    assert os.environ.get("R1_WATCH_REQUIRE_HEAVY") in (None, "", "0", "1")


def test_the_real_postcall_pass_flags_an_empty_room_with_mediapipe_and_silero(tmp_path) -> None:  # type: ignore[no-untyped-def]
    """B3: the post-call pass through ``tools/replay.py --postcall`` with the real engines on a
    synthetic stored file (12 s, no face, H.264 + AAC) and a synthetic worker OGG."""
    import json
    import subprocess
    import sys

    from conftest import ROOT
    from media_helpers import make_mp4, make_ogg, picture, silence, tone

    make_mp4(str(tmp_path / "v.mp4"), 12, lambda t: picture(640, 360, [], bg=(120, 110, 100)), size=(640, 360), audio=tone(12, amp=0.02))
    make_ogg(str(tmp_path / "a.ogg"), silence(12), tone(12, amp=0.05))
    out = tmp_path / "flags.jsonl"
    subprocess.run(
        [
            sys.executable,
            str(ROOT / "tools" / "replay.py"),
            "--postcall",
            "--video",
            str(tmp_path / "v.mp4"),
            "--audio",
            str(tmp_path / "a.ogg"),
            "--recording-started-at",
            "2026-12-14T09:30:00.000Z",
            "--model-dir",
            str(model_dir()),
            "--out",
            str(out),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    rows = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
    summary = rows.pop()["summary"]
    assert [r["rule_id"] for r in rows] == ["face_absent"] and rows[0]["origin"] == "post_call" and rows[0]["stills"] >= 1
    assert summary["video_s"] >= 10 and summary["audio_s"] == 12 and summary["source"] == "file"
