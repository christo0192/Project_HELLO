"""PR 4 smoke tests: the presence samples and the presence-only rule (fakes, synthetic frames).

Thin on purpose: off = unchanged, one happy path, and the 5 s flag rule untouched on the same input.
An independent tester writes the full suite from ``pr4-for-tester.md``.
"""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from fake_recall import audio_message, participant_event, synthetic_call, video_message

from r1_watch.contracts import FaceEveryTime, PresenceRule
from r1_watch.engines import AnalysisPool
from r1_watch.pipeline import CallPipeline, FlagOut, PipelineDeps
from r1_watch.presence import PresenceOut
from r1_watch.session import LiveSession
from r1_watch.testing import (
    FakeDecoder,
    FakeFaceAnalyser,
    FakeStillEncoder,
    default_bind,
    face_spec,
    fake_vad,
    fake_video_payload,
    silence_pcm,
    tone_pcm,
)

T0 = 1_765_000_000_000
FET = FaceEveryTime("log", 200, PresenceRule())


def _build(bind, presence_sample_ms: int | None):  # type: ignore[no-untyped-def]
    outs: list[tuple[int, Any]] = []
    analyser = FakeFaceAnalyser()
    counter = iter(range(1, 10**6))
    deps = PipelineDeps(
        ids=lambda: f"00000000-0000-4000-8000-{next(counter):012d}",
        vad=fake_vad(),
        face_pool=AnalysisPool([analyser]),
        decoder_factory=FakeDecoder,
        still_encoder=FakeStillEncoder(),
        analysis_timeout_s=1.0,
        presence_sample_ms=presence_sample_ms,
    )
    pipe: CallPipeline

    def sink(out: Any) -> None:
        outs.append((pipe.media_now or 0, out))

    pipe = CallPipeline(bind, deps, sink)
    return pipe, outs, analyser


def _feed(pipe: CallPipeline, messages) -> None:  # type: ignore[no-untyped-def]
    last = None
    for msg in messages:
        pipe.handle(msg, (pipe.media_now or T0) + 300)
        if pipe.media_now is not None and (last is None or pipe.media_now - last >= 200):
            pipe.tick(pipe.media_now + 300)
            last = pipe.media_now
    pipe.finish()


def _quiet_call(bot_id: str, seconds: int, absent: tuple[int, int], fps: int = 10, speaking: bool = False):  # type: ignore[no-untyped-def]
    """One candidate: a face, no face in ``absent``, a face. Quiet by default (so no face crops);
    ``speaking`` talks the whole call (0.8 s of voice, 0.2 s pause, every second), so one answer
    opens in the first second and stays open, and the crops take every 200 ms slot."""
    yield participant_event(bot_id, "join", 101, T0)
    step = 1000 // fps
    for i in range(seconds * fps):
        t = T0 + i * step
        gone = absent[0] <= i / fps < absent[1]
        faces = [] if gone else [face_spec()]
        yield video_message(bot_id, 101, t, fake_video_payload(faces=faces, key=(i % (fps * 2) == 0)))
        voiced = speaking and (i * step) % 1000 < 800
        yield audio_message(bot_id, 101, t, tone_pcm(step) if voiced else silence_pcm(step))
    yield participant_event(bot_id, "leave", 101, T0 + seconds * 1000)


def _episode_times(outs: list[tuple[int, Any]]) -> tuple[int, int]:
    """(published at, of the first episode's absent) and (published at, of its ending present)."""
    fast = [(at, o) for at, o in outs if isinstance(o, PresenceOut)]
    start = next(at for at, o in fast if o.state.face == "absent" and o.episode == "1-1" and not o.episode_ended)
    end = next(at for at, o in fast if o.episode_ended and o.episode == "1-1")
    return start, end


def _flags(outs: list[tuple[int, Any]]) -> list[tuple[int, str, str, int]]:
    return [(at, o.kind, o.episode.rule_id, o.episode.started_ms) for at, o in outs if isinstance(o, FlagOut)]


def test_off_is_step_one_exactly() -> None:
    """Setting off (with the bind block), or the bind block absent (with the setting on): the
    pipeline's outputs and its analyser calls are those of step 1."""
    step1_bind = replace(default_bind(), presence=True)
    ref, ref_outs, ref_an = _build(step1_bind, None)
    _feed(ref, synthetic_call(step1_bind.recall_bot_id, T0, seconds=60, absent=(30, 45)))
    for bind, ms in ((replace(step1_bind, face_every_time=FET), None), (step1_bind, 200)):
        pipe, outs, analyser = _build(bind, ms)
        _feed(pipe, synthetic_call(bind.recall_bot_id, T0, seconds=60, absent=(30, 45)))
        assert pipe.presence_fast_ms is None
        assert [o for _t, o in outs] == [o for _t, o in ref_outs]
        assert analyser.calls == ref_an.calls and analyser.detector_only == 0
        assert pipe.presence_samples == 0 and pipe.presence_episodes == 0
        assert not any(isinstance(o, PresenceOut) and (o.fast or o.episode) for _t, o in outs)


def test_face_leaves_rule_fires_at_1_4_s_returns_ends_on_5_of_6_and_the_5_s_flag_is_unchanged() -> None:
    plain_bind = replace(default_bind(), presence=True)
    plain, plain_outs, _ = _build(plain_bind, None)
    _feed(plain, _quiet_call(plain_bind.recall_bot_id, 40, (20, 30)))

    bind = replace(plain_bind, face_every_time=FET)
    pipe, outs, analyser = _build(bind, 200)
    _feed(pipe, _quiet_call(bind.recall_bot_id, 40, (20, 30)))
    assert pipe.presence_fast_ms == 200
    assert analyser.detector_only > 0 and pipe.presence_samples == analyser.detector_only

    leave, back = T0 + 20_000, T0 + 30_000
    # in this mode every presence out is marked, so every post carries the machine id
    assert all(o.fast for _at, o in outs if isinstance(o, PresenceOut))
    fast = [(at, o) for at, o in outs if isinstance(o, PresenceOut)]
    starts = [(at, o) for at, o in fast if o.state.face == "absent" and o.episode == "1-1" and not o.episode_ended]
    ends = [(at, o) for at, o in fast if o.episode_ended]
    assert starts and ends
    start_at, start = starts[0]
    end_at, end = ends[0]
    # the episode starts at the first face-less sample and is published 1.4 s of samples later
    assert start.started_media_ms == leave
    assert start_at - leave == 1_400
    # back on 5 of the last 6 samples: the fifth present sample. Presence samples come every
    # 200 ms and the 2-a-second full samples feed the rule too, so five samples span 0.6-0.8 s.
    assert end.state.face == "present" and end.episode == "1-1"
    assert 600 <= end_at - back <= 800
    assert pipe.presence_episodes == 1

    # the 5 s flag rule: the same flags (ids included), same times, on the same input; its start
    # is 5 s of absence
    assert [(at, o) for at, o in outs if isinstance(o, FlagOut)] == [(at, o) for at, o in plain_outs if isinstance(o, FlagOut)]
    absent_flags = [f for f in _flags(outs) if f[2] == "face_absent" and f[1] == "start"]
    assert len(absent_flags) == 1 and absent_flags[0][3] == leave and absent_flags[0][0] - leave >= 5_000
    assert pipe.frames_analysed == plain.frames_analysed

    # the post: episode while open, the machine on every post of this mode
    s = LiveSession.__new__(LiveSession)
    s.booking_id, s.bind, s._wall, s.presence_seq, s._machine_id = bind.booking_id, bind, lambda: 0, 0, "abc123"
    body = s.presence_body(start)
    assert body["episode"] == "1-1" and body["machine"] == "abc123" and body["face"] == "absent"
    assert s.presence_body(end, True)["episode"] == "1-1"
    assert "episode" not in s.presence_body(end, False)


def test_presence_timing_does_not_depend_on_speaking() -> None:
    """While the candidate is in an answer the crops take every 200 ms slot; the presence check
    keeps its own schedule on the whole frame, so leave-to-absent and back-to-present are those of
    a quiet call, and the crops, the flags and the analysed frames are those of the off run."""
    leave, back = T0 + 20_000, T0 + 30_000
    plain_bind = replace(default_bind(), presence=True)
    bind = replace(plain_bind, face_every_time=FET)

    quiet, quiet_outs, _ = _build(bind, 200)
    _feed(quiet, _quiet_call(bind.recall_bot_id, 40, (20, 30)))
    off, off_outs, off_an = _build(plain_bind, None)
    _feed(off, _quiet_call(plain_bind.recall_bot_id, 40, (20, 30), speaking=True))
    pipe, outs, analyser = _build(bind, 200)
    _feed(pipe, _quiet_call(bind.recall_bot_id, 40, (20, 30), speaking=True))

    # the call really is in an answer: the crops run (and the presence-off run crops the same)
    assert off_an.crops > 100 and analyser.crops == off_an.crops

    q_start, q_end = _episode_times(quiet_outs)
    s_start, s_end = _episode_times(outs)
    assert q_start - leave == 1_400 and 600 <= q_end - back <= 800
    assert (s_start, s_end) == (q_start, q_end)
    assert pipe.presence_samples == quiet.presence_samples
    assert pipe.presence_episodes == 1

    # the flag rules, crops and counters: exactly the off run
    assert [(at, o) for at, o in outs if isinstance(o, FlagOut)] == [(at, o) for at, o in off_outs if isinstance(o, FlagOut)]
    assert pipe.frames_analysed == off.frames_analysed
    assert analyser.calls - analyser.detector_only == off_an.calls
