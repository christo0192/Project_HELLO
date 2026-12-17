"""Slice 1 (Lexy camera truth): the presence tracker, its pipeline wiring and the publisher."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from typing import Any

import pytest
from fake_recall import synthetic_call
from test_contracts_config_log import BOOKING, bind_body

import r1_watch.session as session_mod
from r1_watch.api_client import ApiResponse
from r1_watch.contracts import parse_bind
from r1_watch.engines import AnalysisPool
from r1_watch.pipeline import CallPipeline, FlagOut, PipelineDeps
from r1_watch.presence import (
    LAGGING,
    NO_CANDIDATE,
    PRESENCE_STALL_MS,
    SPEAKER_VIEW,
    STALLED,
    PresenceOut,
    PresenceState,
    PresenceTracker,
    absent_ms,
)
from r1_watch.session import LiveSession
from r1_watch.testing import FakeDecoder, FakeFaceAnalyser, FakeStillEncoder, default_bind, fake_vad

T0 = 1_765_000_000_000
PRESENT_1 = PresenceState("present", 1, "on", "ok")
ABSENT = PresenceState("absent", 0, "on", "ok")


# ── the bind field ──────────────────────────────────────────────────────


def test_bind_presence_is_on_only_for_a_literal_true() -> None:
    assert parse_bind(bind_body(), BOOKING).presence is False
    assert parse_bind(bind_body(presence=True), BOOKING).presence is True
    for value in ("true", 1, None, "yes", {}):
        assert parse_bind(bind_body(presence=value), BOOKING).presence is False


# ── the tracker (pure) ──────────────────────────────────────────────────


def test_a_change_is_published_only_after_two_agreeing_samples() -> None:
    p = PresenceTracker()
    assert p.sample(1, 0) is None
    out = p.sample(1, 500)
    assert out is not None and out.state == PRESENT_1 and out.absent_since_ms is None
    # one missed face between present samples is not a change
    assert p.sample(0, 1000) is None
    assert p.sample(1, 1500) is None
    assert p.sample(0, 2000) is None
    out = p.sample(0, 2500)
    assert out is not None and out.state == ABSENT
    # the absence began at the first agreeing sample, and absent_ms is a duration from it
    assert out.absent_since_ms == 2000 and absent_ms(out, 9000) == 7000
    # the same state again publishes nothing
    assert p.sample(0, 3000) is None and p.sample(0, 3500) is None
    assert p.changes == 2


def test_absent_ms_is_zero_unless_absent_and_bounded() -> None:
    assert absent_ms(PresenceOut(PRESENT_1, None), 10) == 0
    assert absent_ms(PresenceOut(ABSENT, 100), 50) == 0  # never negative
    assert absent_ms(PresenceOut(ABSENT, 0), 10**12) == 86_400_000


def test_two_faces_are_counted() -> None:
    p = PresenceTracker()
    p.sample(2, 0)
    out = p.sample(2, 500)
    assert out is not None and out.state == PresenceState("present", 2, "on", "ok")


def test_frames_missing_for_two_seconds_while_the_socket_lives_is_stalled() -> None:
    p = PresenceTracker()
    p.frame_arrived(101, 0)
    p.sample(1, 0)
    p.sample(1, 500)
    assert p.tick(PRESENCE_STALL_MS, video_bound=True, candidate_id=101) is None  # not yet past 2 s
    assert p.tick(PRESENCE_STALL_MS + 200, video_bound=True, candidate_id=101) is None  # first agreeing
    out = p.tick(PRESENCE_STALL_MS + 400, video_bound=True, candidate_id=101)
    assert out is not None and out.state == STALLED and out.state.face == "unknown"
    # frames come back: the samples publish again
    p.frame_arrived(101, 5000)
    assert p.tick(5000, video_bound=True, candidate_id=101) is None
    p.sample(1, 5000)
    assert p.sample(1, 5500) is not None


def test_frames_of_someone_else_do_not_keep_the_candidate_video_on() -> None:
    p = PresenceTracker()
    p.frame_arrived(202, 0)
    p.tick(100, video_bound=True, candidate_id=101)
    out = p.tick(300, video_bound=True, candidate_id=101)
    assert out is not None and out.state == STALLED


def test_speaker_view_no_candidate_and_lag_are_unknown() -> None:
    p = PresenceTracker()
    p.tick(0, video_bound=False, candidate_id=101)
    out = p.tick(200, video_bound=False, candidate_id=101)
    assert out is not None and out.state == SPEAKER_VIEW and out.state.face == "unknown"
    q = PresenceTracker()
    q.tick(0, video_bound=True, candidate_id=None)
    out = q.tick(200, video_bound=True, candidate_id=None)
    assert out is not None and out.state == NO_CANDIDATE
    r = PresenceTracker()
    r.stale(0)
    out = r.stale(100)
    assert out is not None and out.state == LAGGING and out.state.why == "lag"


# ── the pipeline wiring ─────────────────────────────────────────────────


def _build(bind):  # type: ignore[no-untyped-def]
    outs: list = []
    deps = PipelineDeps(
        vad=fake_vad(),
        face_pool=AnalysisPool([FakeFaceAnalyser()]),
        decoder_factory=FakeDecoder,
        still_encoder=FakeStillEncoder(),
        analysis_timeout_s=1.0,
    )
    return CallPipeline(bind, deps, outs.append), outs


def _run(pipe: CallPipeline, bind, seconds: int = 60, absent=(30, 45)) -> None:  # type: ignore[no-untyped-def]
    last = None
    for msg in synthetic_call(bind.recall_bot_id, T0, seconds=seconds, absent=absent):
        pipe.handle(msg, (pipe.media_now or T0) + 500)
        if pipe.media_now is not None and (last is None or pipe.media_now - last >= 200):
            pipe.tick(pipe.media_now + 500)
            last = pipe.media_now
    pipe.finish()


def test_without_the_bind_field_the_pipeline_makes_no_presence_output() -> None:
    bind = default_bind()
    pipe, outs = _build(bind)
    _run(pipe, bind)
    assert not any(isinstance(o, PresenceOut) for o in outs)


def test_presence_follows_the_candidate_face_and_flags_stay_the_same() -> None:
    plain_bind = default_bind()
    plain, plain_outs = _build(plain_bind)
    _run(plain, plain_bind)
    bind = replace(default_bind(), presence=True)
    pipe, outs = _build(bind)
    _run(pipe, bind)
    states = [o.state for o in outs if isinstance(o, PresenceOut)]
    # unknown before the candidate is established, then present, absent (30 s..45 s), present
    assert states[0] == NO_CANDIDATE
    faces = [s.face for s in states if s.face != "unknown"]
    assert faces == ["present", "absent", "present"]
    absent_out = next(o for o in outs if isinstance(o, PresenceOut) and o.state.face == "absent")
    assert absent_out.absent_since_ms is not None

    # the rules saw exactly what they saw without presence
    def kinds(xs: list) -> list:
        return [(f.kind, f.episode.rule_id, f.episode.started_ms) for f in xs if isinstance(f, FlagOut)]

    assert kinds(outs) == kinds(plain_outs)
    assert pipe.frames_analysed == plain.frames_analysed


def test_speaker_view_bind_publishes_speaker_view() -> None:
    bind = replace(default_bind(video=False), presence=True)
    pipe, outs = _build(bind)
    _run(pipe, bind, seconds=5, absent=None)
    states = [o.state for o in outs if isinstance(o, PresenceOut)]
    assert states == [SPEAKER_VIEW]


# ── the publisher (latest wins, never the outbox) ───────────────────────


class _NoOutbox:
    def put(self, *_a: Any, **_k: Any) -> None:
        raise AssertionError("presence went through the flag outbox")


class _Log:
    def __init__(self) -> None:
        self.lines: list[tuple[str, dict]] = []

    def info(self, event: str, **fields: Any) -> None:
        self.lines.append((event, fields))

    warn = error = info


class _Supervisor:
    def spawn(self, coro, word, *, loop=None):  # type: ignore[no-untyped-def]
        return (loop or asyncio.get_running_loop()).create_task(coro)


class _Api:
    def __init__(self, outcomes: list[str] | None = None, delay: float = 0.0) -> None:
        self.bodies: list[dict] = []
        self.outcomes = outcomes or []
        self.delay = delay

    async def presence(self, body: dict) -> ApiResponse:
        self.bodies.append(body)
        if self.delay:
            await asyncio.sleep(self.delay)
        outcome = self.outcomes.pop(0) if self.outcomes else "ok"
        return ApiResponse(outcome, 200 if outcome == "ok" else 404)


def _session(api: _Api) -> LiveSession:
    s = LiveSession.__new__(LiveSession)
    s.booking_id = BOOKING
    s.bind = replace(default_bind(booking_id=BOOKING, epoch=3), presence=True)
    s._api = api  # type: ignore[assignment]
    s._log = _Log()  # type: ignore[assignment]
    s._loop = asyncio.get_running_loop()
    s._supervisor = _Supervisor()  # type: ignore[assignment]
    s._tasks = []
    s._wall = lambda: 10_000
    s.outbox = _NoOutbox()  # type: ignore[assignment]
    s.stale = False
    s._closing = False
    s._presence_latest = None
    s._presence_wake = None
    s._presence_task = None
    s._presence_stopped = False
    s.presence_seq = 0
    s.presence_sent = 0
    s.presence_dropped = 0
    return s


async def _settle() -> None:
    for _ in range(5):
        await asyncio.sleep(0)


def test_publisher_sends_on_change_and_heartbeats_with_rising_seq(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.05)

    async def main() -> None:
        api = _Api()
        s = _session(api)
        s._dispatch([PresenceOut(ABSENT, 4_000)])
        await _settle()
        assert len(api.bodies) == 1
        body = api.bodies[0]
        assert body == {
            "booking_id": BOOKING,
            "epoch": 3,
            "seq": 1,
            "face": "absent",
            "faces": 0,
            "video": "on",
            "why": "ok",
            "absent_ms": 6_000,
        }
        await asyncio.sleep(0.13)  # two heartbeats
        assert len(api.bodies) >= 3 and all(b["face"] == "absent" for b in api.bodies)
        assert [b["seq"] for b in api.bodies] == list(range(1, len(api.bodies) + 1))
        s._presence_task.cancel()  # type: ignore[union-attr]

    asyncio.run(main())


def test_publisher_latest_wins_and_a_slow_post_never_blocks_dispatch(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 10.0)

    async def main() -> None:
        api = _Api(delay=0.05)
        s = _session(api)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await _settle()
        # while the first post is in flight, two changes come: only the newest is sent next
        s._dispatch([PresenceOut(ABSENT, 9_000)])
        s._dispatch([PresenceOut(STALLED, None)])
        await asyncio.sleep(0.15)
        assert [b["why"] for b in api.bodies] == ["ok", "stalled"]
        s._presence_task.cancel()  # type: ignore[union-attr]

    asyncio.run(main())


def test_publisher_drops_a_timed_out_post(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 10.0)
    monkeypatch.setattr(session_mod, "PRESENCE_POST_TIMEOUT_S", 0.01)

    async def main() -> None:
        api = _Api(delay=1.0)
        s = _session(api)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await asyncio.sleep(0.05)
        assert s.presence_dropped == 1 and s.presence_sent == 0
        assert any(f.get("outcome") == "timeout" for _e, f in s._log.lines)  # type: ignore[attr-defined]
        s._presence_task.cancel()  # type: ignore[union-attr]

    asyncio.run(main())


@pytest.mark.parametrize("outcome", ["not_found", "stale_epoch"])
def test_publisher_stops_on_a_refusal(monkeypatch: pytest.MonkeyPatch, outcome: str) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.02)

    async def main() -> None:
        api = _Api(outcomes=[outcome])
        s = _session(api)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await asyncio.sleep(0.1)
        assert len(api.bodies) == 1 and s._presence_stopped
        # later changes are ignored for this socket
        s._dispatch([PresenceOut(ABSENT, 0)])
        await asyncio.sleep(0.05)
        assert len(api.bodies) == 1

    asyncio.run(main())


def test_publisher_holds_on_no_session_keeps_beating_and_logs_it_once(monkeypatch: pytest.MonkeyPatch) -> None:
    # Bound before the voice session exists: the API answers 409 no_session ("not yet").
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.02)

    async def main() -> None:
        api = _Api(outcomes=["no_session"] * 4)
        s = _session(api)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await asyncio.sleep(0.15)
        assert not s._presence_stopped
        assert len(api.bodies) >= 5 and all(b["face"] == "present" for b in api.bodies)  # the slot stays
        held = [f for _e, f in s._log.lines if f.get("outcome") == "no_session"]  # type: ignore[attr-defined]
        assert len(held) == 1
        s._presence_task.cancel()  # type: ignore[union-attr]

    asyncio.run(main())


def test_publisher_is_silent_when_a_rebind_turns_presence_off(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.02)

    async def main() -> None:
        api = _Api()
        s = _session(api)
        s.bind = replace(s.bind, presence=False)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await asyncio.sleep(0.08)
        assert api.bodies == []
        s._presence_task.cancel()  # type: ignore[union-attr]

    asyncio.run(main())
