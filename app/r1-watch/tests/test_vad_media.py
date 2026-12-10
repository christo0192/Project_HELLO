"""Speaking spans, audio framing, H.264 NAL scanning, statistics and the latest-frame slot."""

from __future__ import annotations

import numpy as np

from r1_watch.media import (
    LatestSlot,
    Percentiles,
    ResolutionStats,
    h264_has_idr,
    h264_nal_types,
    lag_ms,
)
from r1_watch.testing import silence_pcm, tone_pcm
from r1_watch.vad import FRAME_MS, AudioFeeder, EnergyVad, SpeechSegmenter


def run(segmenter: SpeechSegmenter, pattern: list[tuple[int, float]], t0: int = 0) -> list:
    """pattern: (duration_ms, prob) blocks fed frame by frame."""
    events = []
    t = t0
    for duration, prob in pattern:
        for _ in range(duration // FRAME_MS):
            events += segmenter.feed(t, prob)
            t += FRAME_MS
    return events


def test_short_blips_are_dropped() -> None:
    seg = SpeechSegmenter()
    events = run(seg, [(1000, 0.0), (224, 0.9), (2000, 0.0)])
    assert [e.kind for e in events] == []
    assert seg.voiced_ms_total == 0


def test_runs_under_the_merge_gap_form_one_answer() -> None:
    seg = SpeechSegmenter()
    events = run(seg, [(992, 0.9), (1216, 0.0), (992, 0.9), (2016, 0.0)])
    kinds = [e.kind for e in events]
    assert kinds == ["run", "answer_start", "run", "answer_end"]
    answer = events[-1].answer
    assert answer.start_ms == 0 and len(answer.runs) == 2 and answer.voiced_ms == 1984


def test_a_long_gap_splits_answers() -> None:
    seg = SpeechSegmenter()
    events = run(seg, [(992, 0.9), (1600, 0.0), (992, 0.9), (1600, 0.0)])
    assert [e.kind for e in events].count("answer_end") == 2


def test_hysteresis_keeps_a_run_through_a_dip() -> None:
    seg = SpeechSegmenter()
    events = run(seg, [(640, 0.9), (96, 0.4), (640, 0.9), (2000, 0.0)])
    runs = [e for e in events if e.kind == "run"]
    assert len(runs) == 1 and runs[0].run.end_ms - runs[0].run.start_ms == 1376


def test_feeder_frames_by_absolute_time_and_resets_on_a_gap() -> None:
    feeder = AudioFeeder(EnergyVad())
    events = []
    t = 10_000
    for _ in range(50):  # 1 s of tone in 20 ms chunks
        events += feeder.feed(t, tone_pcm(20))
        t += 20
    for _ in range(100):  # 2 s of silence
        events += feeder.feed(t, silence_pcm(20))
        t += 20
    assert [e.kind for e in events][:2] == ["run", "answer_start"]
    assert any(e.kind == "answer_end" for e in events)
    run_ev = next(e for e in events if e.kind == "run")
    assert abs(run_ev.run.start_ms - 10_000) <= FRAME_MS
    # a jump forward in the timestamps restarts framing (counted as a gap)
    feeder.feed(t + 5_000, tone_pcm(20))
    assert feeder.gaps == 1


def test_energy_vad_separates_tone_from_silence() -> None:
    stream = EnergyVad().new_stream()
    tone = np.frombuffer(tone_pcm(32), dtype="<i2").astype(np.float32) / 32768
    quiet = np.zeros(512, dtype=np.float32)
    assert stream.prob(tone) > 0.9 and stream.prob(quiet) < 0.1


def test_nal_scanning_finds_idr_after_either_start_code() -> None:
    sps_pps_idr = b"\x00\x00\x00\x01\x67\x42" + b"\x00\x00\x01\x68\xce" + b"\x00\x00\x01\x65\x88\x84"
    p_slice = b"\x00\x00\x00\x01\x41\x9a\x00"
    assert h264_nal_types(sps_pps_idr) == [7, 8, 5]
    assert h264_has_idr(sps_pps_idr) and not h264_has_idr(p_slice)
    assert h264_nal_types(b"") == [] and not h264_has_idr(b"\x00\x00\x01")


def test_percentiles_and_resolution_stats() -> None:
    p = Percentiles(cap=8)
    for v in range(1, 101):
        p.add(float(v))
    assert p.max == 100 and 80 <= p.pct(0.95) <= 100
    stats = ResolutionStats()
    for i in range(10):
        stats.add("101:webcam", "webcam", 540 if i < 8 else 720, i * 1000)
        stats.add("101:webcam", "webcam", 999, i * 1000 + 10)  # same second: ignored
        stats.add("101:screenshare", "screenshare", 1080, i * 1000)
    f = stats.fields()
    assert f["cam_src_height_p50"] == 540 and f["cam_src_height_max"] == 720 and f["share_src_height_max"] == 1080
    assert f["cam_share_ge_720_pct"] == 60


def test_lag_and_latest_slot() -> None:
    assert lag_ms(10_000, 9_000) == 1000 and lag_ms(10_000, 10_500) == 0 and lag_ms(10_000, 20_000) is None
    slot = LatestSlot()
    slot.put("a")  # type: ignore[arg-type]
    slot.put("b")  # type: ignore[arg-type]
    assert slot.replaced == 1 and slot.take() == "b" and slot.take() is None
