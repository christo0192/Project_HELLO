"""PR 4 smoke tests: the presence samples and the presence-only rule (fakes, synthetic frames).

Thin on purpose: off = unchanged, one happy path, and the 5 s flag rule untouched on the same input.
An independent tester writes the full suite from ``pr4-for-tester.md``.
"""

from __future__ import annotations

import asyncio
from dataclasses import replace
from typing import Any

import pytest
from fake_recall import audio_message, participant_event, synthetic_call, video_message
from test_presence_samples_independent import JPEG as STILL_JPEG
from test_presence_samples_independent import (
    OFF_BIND,
    ON_BIND,
    RecAnalyser,
    _still_session,
    _t,
    build,
    call,
    feed,
    gone,
    presences,
)

import r1_watch.session as session_mod
from r1_watch.api_client import classify
from r1_watch.contracts import FaceEveryTime, PresenceRule
from r1_watch.engines import AnalysisPool
from r1_watch.pipeline import CallPipeline, FlagOut, PipelineDeps, PresenceStillOut
from r1_watch.presence import PresenceOut, PresenceState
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


# ── fix round 2026-12-18: the rulings on the tester's findings ─────────────────
# Helpers come from the independent file (same folder) so both drive the pipeline the same way.


def _edges(run: Any, leave: int = 20_000, back: int = 30_000) -> tuple[int | None, int | None]:
    """(absent published - leave, present published - back), media ms; quiet count updates ignored."""
    ps = [(at, o) for at, o in presences(run) if o.state.face != "unknown" and not o.quiet]
    a = next((at - leave for at, o in ps if o.state.face == "absent" and at >= leave), None)
    b = next((at - back for at, o in ps if o.state.face == "present" and at >= back), None)
    return a, b


@pytest.mark.parametrize("fps", [1, 2, 3, 4, 10])
@pytest.mark.parametrize("speaking", [False, True])
def test_d2_absent_and_present_are_always_published_at_any_frame_rate(fps: int, speaking: bool) -> None:
    """Ruling D2: the fast path never stays silent where step 1 speaks. The presence rule's floor
    (every sample face-less for 1.4 s, two whole-frame samples agreeing) starts the episode when
    the coverage test cannot be met; the end floor ends it likewise."""
    step1 = _edges(feed(build(OFF_BIND, None), call(40, gone((20_000, 30_000)), fps=fps, speaking=speaking)))
    on = feed(build(ON_BIND, 200), call(40, gone((20_000, 30_000)), fps=fps, speaking=speaking))
    absent, present = _edges(on)
    assert step1[0] is not None and step1[1] is not None
    assert absent is not None and 1_400 <= absent <= 2_000, (fps, absent)
    assert present is not None and present <= 1_400, (fps, present)
    assert on.pipe.presence_episodes == 1 and on.errors == 0
    if fps == 10:
        assert (absent, present) == (1_400, 700)  # the coverage path, unchanged


class _SkippingPool(AnalysisPool):
    """Times out a fixed share of the detector-only checks (whole-frame and crop samples pass)."""

    def __init__(self, analyser: Any, keep: Any) -> None:
        super().__init__([analyser])
        self.n = 0
        self.keep = keep

    def analyse(self, frame: Any, crop_box: Any, timeout_s: float, *, detector_only: bool = False) -> Any:
        if detector_only:
            self.n += 1
            if not self.keep(self.n):
                return None, 0
        return super().analyse(frame, crop_box, timeout_s, detector_only=detector_only)


@pytest.mark.parametrize("share,keep", [(30, lambda n: n % 10 not in (1, 4, 7)), (60, lambda n: n % 5 in (1, 3))])
def test_d2_with_30_or_60_percent_of_checks_skipped_absent_still_comes_in_time(share: int, keep: Any) -> None:
    analyser = RecAnalyser()
    run = feed(build(ON_BIND, 200, analyser=analyser, pool=_SkippingPool(analyser, keep)), call(40, gone((20_000, 30_000))))
    skipped, done = run.pipe.presence_skipped, run.pipe.presence_samples
    assert abs(100 * skipped / (skipped + done) - share) <= 2
    assert _edges(run) == (1_400, 1_000)


def test_kill_switch_a_rebind_without_the_block_closes_the_episode_and_falls_back_to_step_one() -> None:
    """Seam ruling: a later bind without ``face_every_time`` (the API's switch off) stops presence
    samples live; an open episode closes with one final post (its id, ``episode_ended``); step 1
    carries on; the block's return resumes presence samples with the next episode id."""
    run = build(ON_BIND, 200)
    pipe = run.pipe
    msgs = list(call(60, gone((20_000, 30_000), (40_000, 50_000))))
    split = next(i for i, m in enumerate(msgs) if m["event"] == "video_separate_h264.data" and _t(m) >= T0 + 22_000)
    resume = next(i for i, m in enumerate(msgs) if m["event"] == "video_separate_h264.data" and _t(m) >= T0 + 35_000)
    feed(run, iter(msgs[:split]), finish=False)
    assert pipe.presence_fast_ms == 200 and pipe.presence.published == PresenceState("absent", 0, "on", "ok")
    pipe.update_bind(replace(ON_BIND, face_every_time=None))
    feed(run, iter(msgs[split:resume]), finish=False)
    pipe.update_bind(ON_BIND)
    feed(run, iter(msgs[resume:]))

    outs = [(at, o) for at, o in presences(run)]
    final = [(at, o) for at, o in outs if o.episode == "1-1" and o.episode_ended]
    assert len(final) == 1 and final[0][1].fast and final[0][1].state.face == "absent"
    assert 22_000 <= final[0][0] <= 22_300
    between = [o for at, o in outs if final[0][0] < at < 35_000]
    assert between and not any(o.fast or o.episode for o in between)  # step 1: no machine, no episode
    back = next(o for at, o in outs if 30_000 <= at < 35_000 and o.state.face == "present")
    assert back.episode is None
    later = [(at, o) for at, o in outs if at >= 40_000 and o.state.face == "absent" and o.episode]
    assert later and later[0][1].episode == "1-2" and later[0][0] == 41_400
    assert run.errors == 0


def test_no_session_keeps_the_episode_of_the_ending_present_on_the_heartbeat_retry(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.02)
    from test_presence import _Api, _session

    async def main() -> None:
        api = _Api(outcomes=["no_session", "no_session", "ok", "ok"])
        s = _session(api)
        s._machine_id = "m1"
        ended = PresenceOut(PresenceState("present", 1, "on", "ok"), None, "3-1", True, T0, None, True)
        s._dispatch([ended])
        for _ in range(200):  # four posts at 20 ms beats; generous for a loaded machine
            if len(api.bodies) >= 4:
                break
            await asyncio.sleep(0.01)
        eps = [b.get("episode") for b in api.bodies]
        assert eps[:3] == ["3-1", "3-1", "3-1"]  # held: the id stays until a post is accepted
        assert all(e is None for e in eps[3:]) and len(eps) >= 4
        s._presence_task.cancel()  # type: ignore[union-attr]

    asyncio.run(main())


async def _until(cond: Any, limit_s: float = 5.0) -> None:
    for _ in range(int(limit_s / 0.01)):
        if cond():
            return
        await asyncio.sleep(0.01)


def test_a_still_answered_no_session_is_retried_once_at_the_next_beat_then_dropped(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.2)
    from test_presence_samples_independent import FakeApi

    async def main() -> None:
        for answers, sent, failed in (
            ([classify(409, {"error": "no_session"})], 1, 0),
            ([classify(409, {"error": "no_session"})] * 2, 0, 1),
        ):
            api = FakeApi(still_answers=list(answers))
            s = _still_session(api)
            s._dispatch([PresenceStillOut("3-1", STILL_JPEG)])
            await _until(lambda a=api: len(a.url_bodies) >= 1)
            assert len(api.url_bodies) == 1 and (s.presence_stills_sent, s.presence_stills_failed) == (0, 0)
            await _until(lambda x=s: x.presence_stills_sent + x.presence_stills_failed >= 1)
            assert [b["episode"] for b in api.url_bodies] == ["3-1", "3-1"]
            assert (s.presence_stills_sent, s.presence_stills_failed) == (sent, failed)
            await asyncio.sleep(0.6)
            assert len(api.url_bodies) == 2  # never a third try
            held = [f for _l, _e, f in s._log.lines if f.get("outcome") == "no_session"]  # type: ignore[attr-defined]
            assert len(held) == (1 if sent else 2)

    asyncio.run(main())


def test_cap_reached_drops_the_still_carries_on_and_is_logged_once() -> None:
    from test_presence_samples_independent import FakeApi, _settle

    async def main() -> None:
        cap = classify(409, {"error": "cap_reached"})
        api = FakeApi(still_answers=[cap, cap, cap])
        s = _still_session(api)
        s._dispatch([PresenceStillOut(f"3-{i}", STILL_JPEG) for i in range(1, 5)])
        await _settle(60)
        assert len(api.url_bodies) == 4 and (s.presence_stills_sent, s.presence_stills_failed) == (1, 3)
        lines = [f for _l, _e, f in s._log.lines if f.get("outcome") == "cap_reached"]  # type: ignore[attr-defined]
        assert len(lines) == 1 and not s._presence_stills_stopped

    asyncio.run(main())


@pytest.mark.parametrize("bind,ms", [(OFF_BIND, None), (ON_BIND, 200)])
def test_n6_a_face_count_flickering_1_2_never_leaves_a_stale_count(bind: Any, ms: int | None) -> None:
    """N6: with presence samples on, agreement is on face/video only and the latest count is
    published (quietly, so the heartbeat carries it). With them off the tracker is exactly as it
    was before PR 4: a count needs two agreeing samples, so one sample never publishes a count."""

    def faces_at(rel: int) -> list[dict[str, Any]]:
        if rel < 10_000:
            return [face_spec()]
        n = 1 + (rel // 100) % 2 if rel < 20_000 else 2
        return [face_spec(cx=0.3 + 0.4 * k, h=0.3) for k in range(n)] if n > 1 else [face_spec()]

    run = feed(build(bind, ms), call(30, faces_at))
    states = [(at, o.state) for at, o in presences(run) if o.state.face != "unknown"]
    assert all(st.face == "present" for _at, st in states)
    # samples on: during the flicker both counts are published; samples off: none is (no two
    # samples agree). Afterwards the count is 2 within a second either way
    counts = {st.faces for at, st in states if 10_000 <= at < 20_000}
    assert counts == ({1, 2} if ms is not None else set())
    assert run.pipe.presence.published == PresenceState("present", 2, "on", "ok")
    assert any(st.faces == 2 for at, st in states if 20_000 <= at <= 21_000) or states[-1][1].faces == 2


def test_with_samples_off_one_sample_never_publishes_a_new_face_count() -> None:
    """The review's B1: with presence samples off the tracker must behave as it did before PR 4.
    One two-face sample between one-face samples publishes nothing; two agreeing samples do."""
    from r1_watch.presence import PresenceClock, PresenceTracker

    off = PresenceTracker()
    assert off.fast_clock is None
    off.sample(1, 0)
    assert off.sample(1, 500) is not None
    assert off.sample(2, 1_000) is None and off.sample(1, 1_500) is None
    assert off.published == PresenceState("present", 1, "on", "ok") and off.changes == 1
    assert off.sample(2, 2_000) is None
    out = off.sample(2, 2_500)
    assert out is not None and not out.quiet and off.published.faces == 2 and off.changes == 2

    on = PresenceTracker()
    on.fast_clock = PresenceClock()
    on.sample(1, 0)
    on.sample(1, 200)
    out = on.sample(2, 400)
    assert out is not None and out.quiet and on.published.faces == 2


@pytest.mark.parametrize("bind,ms", [(OFF_BIND, None), (ON_BIND, 200)])
def test_n6_a_0_1_flicker_around_the_absent_rule_never_says_absent(bind: Any, ms: int | None) -> None:
    """A face found on every other frame for 10 s: step 1 needs two agreeing samples and the
    presence rule needs every sample face-less, so neither ever says absent."""

    def faces_at(rel: int) -> list[dict[str, Any]]:
        if 10_000 <= rel < 20_000 and (rel // 100) % 2:
            return []
        return [face_spec()]

    run = feed(build(bind, ms), call(30, faces_at))
    assert not any(o.state.face == "absent" for _at, o in presences(run))
    assert run.pipe.presence_episodes == 0
