"""Slice 1 (Lexy camera truth), written independently of the builder: the presence tracker, its
pipeline wiring, the publisher on a real ``LiveSession`` and the end-to-end path through the real
watcher server to a fake API that answers ``/presence``.

The specification is ``C:/tmp/lexy-vision/slice1-build-brief.md`` (watcher section): two agreeing
samples per change, a 5 s heartbeat, a latest-wins slot that never uses the flag outbox, ``epoch`` +
rising ``seq`` + ``absent_ms`` as a duration, publishing only when the bind says so, and a failed
post never delaying flags or analysis.
"""

from __future__ import annotations

import asyncio
import contextlib
import io
import itertools
import json
import re
import time
import uuid
from collections.abc import AsyncIterator, Callable
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from aiohttp import web
from conftest import INBOUND_SECRET, SERVICE_SECRET, TEST_SECRET
from fake_api import BASE, FakeApi, start
from fake_recall import audio_message, signed_headers, stream, synthetic_call, video_message
from test_server_e2e import BOOKING, BOT, World, until, ws_url

import r1_watch.session as session_mod
from r1_watch.api_client import ApiResponse
from r1_watch.engines import AnalysisPool
from r1_watch.log import StructuredLogger
from r1_watch.pipeline import AfterCheckOut, CallPipeline, FlagOut, MapOut, PipelineDeps, StillOut
from r1_watch.presence import (
    LAGGING,
    NO_CANDIDATE,
    PRESENCE_AGREE,
    PRESENCE_HEARTBEAT_S,
    PRESENCE_MAX_ABSENT_MS,
    PRESENCE_MAX_FACES,
    PRESENCE_POST_TIMEOUT_S,
    PRESENCE_STALL_MS,
    SPEAKER_VIEW,
    STALLED,
    PresenceOut,
    PresenceState,
    PresenceTracker,
    absent_ms,
)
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
)

T0 = 1_766_000_000_000
CAND = 101
PRESENT_1 = PresenceState("present", 1, "on", "ok")
PRESENT_2 = PresenceState("present", 2, "on", "ok")
ABSENT = PresenceState("absent", 0, "on", "ok")


# ── the API's validator, mirrored (app/api/src/lib/r1/meet/integrity/wire.ts) ──────────────────

API_WIRE = Path(__file__).resolve().parents[2] / "api" / "src" / "lib" / "r1" / "meet" / "integrity" / "wire.ts"
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
API_FACE = ("present", "absent", "unknown")
API_VIDEO = ("on", "stalled", "unknown")
API_WHY = ("ok", "speaker_view", "lag", "stalled")
API_MAX_INT = 2_000_000_000
API_MAX_EPOCH = 1_000_000
API_MAX_FACES = 32
API_MAX_ABSENT_MS = 86_400_000
API_KEYS = {"booking_id", "epoch", "seq", "face", "faces", "video", "why", "absent_ms"}
# The face-every-time API also accepts these two; the step 1 watcher never sends them.
API_OPTIONAL_KEYS = {"episode", "machine"}


def _int(v: Any, lo: int, hi: int) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi


def api_accepts(body: dict[str, Any]) -> str | None:
    """The first field the API's ``r1IntegrityPresenceSchema`` would refuse, or None."""
    for key in body:
        if key not in API_KEYS | API_OPTIONAL_KEYS:
            return key
    checks: list[tuple[str, Callable[[Any], bool]]] = [
        ("booking_id", lambda v: isinstance(v, str) and UUID_RE.match(v) is not None),
        ("epoch", lambda v: _int(v, 1, API_MAX_EPOCH)),
        ("seq", lambda v: _int(v, 1, API_MAX_INT)),
        ("face", lambda v: v in API_FACE),
        ("faces", lambda v: _int(v, 0, API_MAX_FACES)),
        ("video", lambda v: v in API_VIDEO),
        ("why", lambda v: v in API_WHY),
        ("absent_ms", lambda v: _int(v, 0, API_MAX_ABSENT_MS)),
    ]
    for key, ok in checks:
        if key not in body or not ok(body[key]):
            return key
    return None


def test_the_mirror_matches_the_api_validator_source() -> None:
    """The limits above are the API's: read them from wire.ts so a drift on either side fails here."""
    src = API_WIRE.read_text(encoding="utf-8")
    start_at = src.index("export function r1IntegrityPresenceSchema")
    schema = src[start_at : src.index(".strict()", start_at)]
    assert "booking_id: uuid" in schema and "\n      epoch,\n" in schema
    assert f"faces: count({API_MAX_FACES})" in schema
    assert "absent_ms: count(86_400_000)" in schema
    assert "value >= 1 && value <= MAX_INT" in schema  # seq
    assert f"const MAX_INT = {API_MAX_INT:_};" in src
    assert "value >= 1 && value <= 1_000_000" in src  # epoch
    for name, words in (("face", API_FACE), ("video", API_VIDEO), ("why", API_WHY)):
        assert f"{name}: z.enum([{', '.join(repr(w) for w in words)}])" in schema
    keys = set(re.findall(r"^\s+([a-z_]+)[:,]", schema, re.MULTILINE))
    assert keys == API_KEYS | API_OPTIONAL_KEYS
    # and the watcher's own bounds are the API's
    assert PRESENCE_MAX_FACES == API_MAX_FACES and PRESENCE_MAX_ABSENT_MS == API_MAX_ABSENT_MS


# ── the tracker (pure): two agreeing observations, in every direction ───────────────────────────


def _observe(p: PresenceTracker, kind: str, t: int) -> PresenceOut | None:
    """One observation of ``kind``. No frame is ever reported to the tracker, so a bound tick with a
    known candidate always observes ``stalled``."""
    if kind == "present1":
        return p.sample(1, t)
    if kind == "present2":
        return p.sample(2, t)
    if kind == "absent":
        return p.sample(0, t)
    if kind == "lag":
        return p.stale(t)
    if kind == "stalled":
        return p.tick(t, video_bound=True, candidate_id=CAND)
    if kind == "speaker":
        return p.tick(t, video_bound=False, candidate_id=CAND)
    if kind == "no_candidate":
        return p.tick(t, video_bound=True, candidate_id=None)
    raise AssertionError(kind)


KIND_STATE = {
    "present1": PRESENT_1,
    "present2": PRESENT_2,
    "absent": ABSENT,
    "lag": LAGGING,
    "stalled": STALLED,
    "speaker": SPEAKER_VIEW,
    "no_candidate": NO_CANDIDATE,
}


def test_two_samples_is_the_agreement_count() -> None:
    assert PRESENCE_AGREE == 2


@pytest.mark.parametrize("first", list(KIND_STATE))
def test_the_first_state_needs_two_agreeing_observations(first: str) -> None:
    p = PresenceTracker()
    assert _observe(p, first, 1_000) is None
    out = _observe(p, first, 1_200)
    assert out is not None and out.state == KIND_STATE[first]
    assert p.published == KIND_STATE[first]


#: N6 (2026-12-18): the face count is not part of the agreement, so present1/present2 are one state
_COUNT_ONLY = {"present1", "present2"}


@pytest.mark.parametrize("a,b", [ab for ab in itertools.permutations(KIND_STATE, 2) if set(ab) != _COUNT_ONLY])
def test_every_change_needs_two_agreeing_observations(a: str, b: str) -> None:
    p = PresenceTracker()
    _observe(p, a, 0)
    assert _observe(p, a, 200) is not None
    # one observation of b, then a again: nothing is published
    assert _observe(p, b, 400) is None
    assert _observe(p, a, 600) is None
    assert _observe(p, a, 800) is None
    assert p.published == KIND_STATE[a]
    # two of b in a row: b is published exactly once
    assert _observe(p, b, 1_000) is None
    out = _observe(p, b, 1_200)
    assert out is not None and out.state == KIND_STATE[b]
    assert _observe(p, b, 1_400) is None and _observe(p, b, 1_600) is None
    assert p.changes == 2


@pytest.mark.parametrize("a,b", [ab for ab in itertools.combinations(KIND_STATE, 2) if set(ab) != _COUNT_ONLY])
def test_flapping_between_two_states_never_publishes_a_change(a: str, b: str) -> None:
    p = PresenceTracker()
    _observe(p, a, 0)
    _observe(p, a, 100)
    changes = p.changes
    for i in range(200):
        assert _observe(p, b if i % 2 == 0 else a, 200 + i * 100) is None
    assert p.changes == changes and p.published == KIND_STATE[a]


def test_flapping_across_three_states_never_publishes() -> None:
    p = PresenceTracker()
    p.sample(1, 0)
    p.sample(1, 500)
    cycle = ["absent", "lag", "present2"]
    outs = [_observe(p, cycle[i % 3], 1_000 + i * 100) for i in range(300)]
    # N6: no face/video change is ever published; the present count follows the latest sample,
    # quietly (once, when it first became 2)
    quiet = [o for o in outs if o is not None]
    assert len(quiet) == 1 and quiet[0].quiet and quiet[0].state == PRESENT_2
    assert p.published == PRESENT_2 and p.changes == 2


def test_face_count_is_clamped_to_the_api_bound() -> None:
    p = PresenceTracker()
    p.sample(500, 0)
    out = p.sample(500, 500)
    assert out is not None and out.state == PresenceState("present", PRESENCE_MAX_FACES, "on", "ok")
    q = PresenceTracker()
    q.sample(-3, 0)
    out = q.sample(-3, 500)
    assert out is not None and out.state == ABSENT


def test_absent_since_is_the_first_agreeing_sample_and_a_single_flicker_keeps_it() -> None:
    p = PresenceTracker()
    p.sample(1, 0)
    p.sample(1, 500)
    p.sample(0, 1_000)
    out = p.sample(0, 1_500)
    assert out is not None and out.absent_since_ms == 1_000
    # one present sample is not a change, so the absence keeps its start
    assert p.sample(1, 2_000) is None
    assert p.sample(0, 2_500) is None
    assert absent_ms(out, 10_000) == 9_000


def test_absent_ms_is_monotonic_while_absent_and_zero_when_present() -> None:
    p = PresenceTracker()
    p.sample(0, 0)
    out = p.sample(0, 500)
    assert out is not None
    durations = [absent_ms(out, t) for t in range(0, 120_000, 5_000)]
    assert durations == sorted(durations) and durations[-1] == 115_000
    p.sample(1, 600)
    back = p.sample(1, 1_100)
    assert back is not None and back.absent_since_ms is None
    assert all(absent_ms(back, t) == 0 for t in (0, 1_100, 10**12))
    # a clock that goes backwards never yields a negative duration, a huge one is bounded
    assert absent_ms(out, -5) == 0
    assert absent_ms(out, 10**15) == PRESENCE_MAX_ABSENT_MS


def test_a_new_absence_after_presence_starts_its_own_duration() -> None:
    p = PresenceTracker()
    p.sample(0, 0)
    first = p.sample(0, 500)
    p.sample(1, 1_000)
    p.sample(1, 1_500)
    p.sample(0, 9_000)
    second = p.sample(0, 9_500)
    assert first is not None and second is not None
    assert first.absent_since_ms == 0 and second.absent_since_ms == 9_000


def test_stall_uses_the_watcher_clock_and_the_configured_gap() -> None:
    assert PRESENCE_STALL_MS == 2_000
    p = PresenceTracker()
    p.frame_arrived(CAND, 10_000)
    p.sample(1, 10_000)
    p.sample(1, 10_500)
    # exactly the gap is not yet a stall, even over many ticks
    for _ in range(5):
        assert p.tick(10_000 + PRESENCE_STALL_MS, video_bound=True, candidate_id=CAND) is None
    assert p.tick(10_000 + PRESENCE_STALL_MS + 1, video_bound=True, candidate_id=CAND) is None
    out = p.tick(10_000 + PRESENCE_STALL_MS + 200, video_bound=True, candidate_id=CAND)
    assert out is not None and out.state == STALLED
    assert (out.state.face, out.state.video, out.state.why) == ("unknown", "stalled", "stalled")


def test_before_the_candidate_is_known_face_and_video_are_unknown() -> None:
    p = PresenceTracker()
    # frames of someone (not yet the candidate) do not matter
    p.frame_arrived(CAND, 0)
    p.tick(0, video_bound=True, candidate_id=None)
    out = p.tick(200, video_bound=True, candidate_id=None)
    assert out is not None and out.state.face == "unknown" and out.state.video == "unknown" and out.state.faces == 0


# ── the pipeline wiring ───────────────────────────────────────────────────────────────────────


def _deps() -> PipelineDeps:
    return PipelineDeps(
        vad=fake_vad(),
        face_pool=AnalysisPool([FakeFaceAnalyser()]),
        decoder_factory=FakeDecoder,
        still_encoder=FakeStillEncoder(),
        analysis_timeout_s=1.0,
    )


def _pipe(presence: bool = True, **bind_over: Any) -> tuple[CallPipeline, list[Any]]:
    outs: list[Any] = []
    bind = replace(default_bind(**bind_over), presence=presence)
    return CallPipeline(bind, _deps(), outs.append), outs


def _states(outs: list[Any]) -> list[PresenceState]:
    return [o.state for o in outs if isinstance(o, PresenceOut)]


def _feed(pipe: CallPipeline, msgs: list[dict[str, Any]], wall_of: Callable[[int], int], tick_every: int = 200) -> int:
    """Hand messages to the pipeline with the given wall clock per message index; tick on the wall
    clock every ``tick_every`` ms. Returns the last wall time used."""
    last_tick: int | None = None
    wall = 0
    for i, msg in enumerate(msgs):
        wall = wall_of(i)
        pipe.handle(msg, wall)
        if last_tick is None or wall - last_tick >= tick_every:
            pipe.tick(wall)
            last_tick = wall
    return wall


ESTABLISH_S = 10


def _frames(n: int, start_ms: int, step_ms: int, faces: list[dict[str, Any]], *, audio: bool = True) -> list[dict[str, Any]]:
    """Ten seconds of the ordinary synthetic call (the candidate is established), then ``n`` frames
    with ``faces`` from ``start_ms + 10 s``."""
    msgs: list[dict[str, Any]] = [m for m in synthetic_call(BOT, start_ms, seconds=ESTABLISH_S, absent=None) if "leave" not in m["event"]]
    begin = start_ms + ESTABLISH_S * 1000
    for i in range(n):
        t = begin + i * step_ms
        msgs.append(video_message(BOT, CAND, t, fake_video_payload(faces=faces, key=(i % 20 == 0))))
        if audio:
            msgs.append(audio_message(BOT, CAND, t, silence_pcm(100)))
    return msgs


def test_more_than_one_face_is_published_with_its_count() -> None:
    pipe, outs = _pipe()
    two = [face_spec(cx=0.3, who=1), face_spec(cx=0.72, who=2)]
    msgs = _frames(60, T0, 100, two)
    _feed(pipe, msgs, lambda i: T0 + 500 + i * 50)
    states = _states(outs)
    assert states[-1] == PresenceState("present", 2, "on", "ok"), states


def test_no_presence_output_at_all_when_the_bind_does_not_ask() -> None:
    pipe, outs = _pipe(presence=False)
    msgs = list(synthetic_call(BOT, T0, seconds=30, absent=(10, 20)))
    _feed(pipe, msgs, lambda i: T0 + 500 + i * 50)
    for k in range(40):  # long after the frames stop, still nothing
        pipe.tick(T0 + 500 + len(msgs) * 50 + k * 200)
    assert not any(isinstance(o, PresenceOut) for o in outs)
    assert pipe.presence.changes == 0 and pipe.presence.published is None


def test_before_the_candidate_is_known_the_first_publication_is_unknown_unknown() -> None:
    pipe, outs = _pipe(bot_participant_id=None)
    for k in range(5):
        pipe.tick(T0 + k * 200)
    states = _states(outs)
    assert states == [NO_CANDIDATE]
    assert (states[0].face, states[0].video) == ("unknown", "unknown")


def test_stall_is_found_by_the_watcher_clock_while_media_time_keeps_advancing() -> None:
    """Video stops, audio keeps coming (the media clock advances), the wall clock runs on: stalled."""
    pipe, outs = _pipe()
    face = [face_spec()]
    msgs = _frames(40, T0, 100, face)
    wall = _feed(pipe, msgs, lambda i: T0 + 500 + i * 50)
    assert _states(outs)[-1] == PRESENT_1
    # audio only from now on, media time advancing 100 ms per message, wall 100 ms per message
    t_media = T0 + ESTABLISH_S * 1000 + 40 * 100
    for k in range(40):
        wall += 100
        pipe.handle(audio_message(BOT, CAND, t_media + k * 100, silence_pcm(100)), wall)
        if k % 2 == 0:
            pipe.tick(wall)
    assert _states(outs)[-1] == STALLED


def test_frame_timestamps_that_jump_strangely_do_not_fake_a_stall_and_do_not_hide_one() -> None:
    """Frames whose media time jumps by minutes still count as arriving (watcher clock); once they
    stop, the stall shows after the gap even though the last media time was far in the future."""
    pipe, outs = _pipe()
    face = [face_spec()]
    msgs = _frames(0, T0, 100, face)
    established = len(msgs)
    for i in range(40):
        t = T0 + ESTABLISH_S * 1000 + i * 7 * 60_000  # seven minutes of media per frame
        msgs.append(video_message(BOT, CAND, t, fake_video_payload(faces=face, key=True)))
    wall = _feed(pipe, msgs, lambda i: T0 + 500 + i * 50)
    states = _states(outs)
    assert PRESENT_1 in states, states
    published_after = [
        o.state
        for o in outs[next(k for k, o in enumerate(outs) if isinstance(o, PresenceOut) and o.state == PRESENT_1) :]
        if isinstance(o, PresenceOut)
    ]
    assert STALLED not in published_after and states[-1] == PRESENT_1, states
    assert established > 1
    # frames stop; ticks on the watcher clock only
    for k in range(1, 20):
        pipe.tick(wall + k * 200)
    assert _states(outs)[-1] == STALLED


def test_presence_does_not_change_what_the_rules_see() -> None:
    plain, plain_outs = _pipe(presence=False)
    pipe, outs = _pipe(presence=True)
    msgs = list(synthetic_call(BOT, T0, seconds=60, absent=(20, 35)))
    _feed(plain, msgs, lambda i: T0 + 500 + i * 50)
    _feed(pipe, msgs, lambda i: T0 + 500 + i * 50)
    plain.finish()
    pipe.finish()

    def rules(xs: list[Any]) -> list[Any]:
        return [(type(x).__name__, getattr(x, "kind", None)) for x in xs if not isinstance(x, PresenceOut)]

    assert rules(outs) == rules(plain_outs)
    assert any(isinstance(x, FlagOut) for x in outs)
    assert pipe.frames_analysed == plain.frames_analysed


# ── the publisher on a real LiveSession ──────────────────────────────────────────────────────


class ScriptedApi:
    """``presence`` answers from a script: an outcome word, ``hang`` (until released), ``raise``,
    ``timeout`` (raises TimeoutError) or a float (seconds to wait, then ok). Empty script = ok."""

    STATUS = {
        "ok": 200,
        "no_session": 409,
        "transient": 503,
        "not_found": 404,
        "unauthorized": 401,
        "invalid": 400,
        "stale_epoch": 409,
        "erased": 409,
    }

    def __init__(self, script: list[Any] | None = None) -> None:
        self.script = list(script or [])
        self.bodies: list[dict[str, Any]] = []
        self.release = asyncio.Event()
        self.in_flight = 0

    async def presence(self, body: dict[str, Any]) -> ApiResponse:
        self.bodies.append(dict(body))
        step = self.script.pop(0) if self.script else "ok"
        self.in_flight += 1
        try:
            if step == "hang":
                await self.release.wait()
                step = "ok"
            elif step == "raise":
                raise RuntimeError("api_broken")
            elif step == "timeout":
                raise TimeoutError
            elif isinstance(step, float):
                await asyncio.sleep(step)
                step = "ok"
            return ApiResponse(step, self.STATUS[step], {"relayed": True} if step == "ok" else None)
        finally:
            self.in_flight -= 1


class Clock:
    def __init__(self, t: int = T0) -> None:
        self.t = t

    def __call__(self) -> int:
        return self.t


def _live(api: Any, *, epoch: int = 3, presence: bool = True, clock: Clock | None = None) -> tuple[LiveSession, io.StringIO]:
    buf = io.StringIO()
    bind = replace(default_bind(booking_id=BOOKING, epoch=epoch), presence=presence)
    s = LiveSession(
        bind,
        deps=_deps(),
        api=api,
        allowed_hosts=frozenset({"127.0.0.1"}),
        log=StructuredLogger(stream=buf),
        request_close=lambda _c, _r: None,
        wall_ms=clock or Clock(),
    )
    return s, buf


async def _wait(cond: Callable[[], bool], timeout: float = 3.0) -> None:
    deadline = time.monotonic() + timeout
    while not cond():
        if time.monotonic() > deadline:
            raise AssertionError("condition not met in time")
        await asyncio.sleep(0.005)


async def _stop(s: LiveSession) -> None:
    for task in s._tasks:
        task.cancel()
    await asyncio.gather(*s._tasks, return_exceptions=True)


def _lines(buf: io.StringIO) -> list[dict[str, Any]]:
    return [json.loads(line) for line in buf.getvalue().splitlines() if line.strip()]


def test_the_heartbeat_constants_are_the_specified_ones() -> None:
    assert PRESENCE_HEARTBEAT_S == 5.0 and session_mod.PRESENCE_HEARTBEAT_S == 5.0
    assert session_mod.PRESENCE_POST_TIMEOUT_S == PRESENCE_POST_TIMEOUT_S <= PRESENCE_HEARTBEAT_S


def test_no_task_is_started_before_a_presence_output(monkeypatch: pytest.MonkeyPatch) -> None:
    async def main() -> None:
        api = ScriptedApi()
        s, _ = _live(api, presence=False)
        assert s._presence_task is None and s._presence_wake is None and s._tasks == []
        await asyncio.sleep(0.05)
        assert api.bodies == [] and s.presence_seq == 0

    asyncio.run(main())


def test_heartbeat_resends_the_latest_state_with_rising_seq_and_growing_absence(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.1)

    async def main() -> None:
        api = ScriptedApi()
        clock = Clock(T0 + 10_000)
        s, _ = _live(api, clock=clock)
        s._dispatch([PresenceOut(ABSENT, T0 + 4_000)])
        await _wait(lambda: len(api.bodies) == 1)
        # no heartbeat before the interval
        await asyncio.sleep(0.04)
        assert len(api.bodies) == 1
        for _ in range(4):
            clock.t += 5_000
            n = len(api.bodies)
            await _wait(lambda n=n: len(api.bodies) > n, timeout=1.0)
        bodies = api.bodies
        assert [b["seq"] for b in bodies] == list(range(1, len(bodies) + 1))
        assert {(b["face"], b["video"], b["why"], b["epoch"]) for b in bodies} == {("absent", "on", "ok", 3)}
        absences = [b["absent_ms"] for b in bodies]
        assert absences[0] == 6_000 and absences == sorted(absences) and absences[-1] >= 26_000
        # face back: absent_ms is zero
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await _wait(lambda: api.bodies[-1]["face"] == "present")
        assert api.bodies[-1]["absent_ms"] == 0
        await _stop(s)

    asyncio.run(main())


def test_heartbeat_rate_is_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.1)

    async def main() -> None:
        api = ScriptedApi()
        s, _ = _live(api)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await asyncio.sleep(0.55)
        # one on change, then one per 0.1 s: never a busy loop, never silent
        assert 4 <= len(api.bodies) <= 8, len(api.bodies)
        await _stop(s)

    asyncio.run(main())


def test_seq_is_never_reused_after_a_failed_post(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.02)

    async def main() -> None:
        api = ScriptedApi(["transient", "raise", "timeout", "invalid", "ok", "transient", "ok"])
        s, _ = _live(api)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await _wait(lambda: len(api.bodies) >= 8)
        seqs = [b["seq"] for b in api.bodies]
        assert seqs == list(range(1, len(seqs) + 1))
        assert s.presence_dropped >= 5 and s.presence_sent >= 2
        await _stop(s)

    asyncio.run(main())


@pytest.mark.parametrize("outcome", ["not_found", "unauthorized", "stale_epoch", "erased"])
def test_a_refusal_stops_posting_for_the_socket(monkeypatch: pytest.MonkeyPatch, outcome: str) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.02)

    async def main() -> None:
        api = ScriptedApi([outcome])
        s, _ = _live(api)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await _wait(lambda: s._presence_task is not None and s._presence_task.done())
        assert len(api.bodies) == 1 and s._presence_stopped
        s._dispatch([PresenceOut(ABSENT, T0)])
        await asyncio.sleep(0.1)
        assert len(api.bodies) == 1
        # the task is finished, not parked: nothing is left pending
        assert s._presence_task.done() and not s._presence_task.cancelled()
        assert s._presence_task.exception() is None

    asyncio.run(main())


@pytest.mark.parametrize("step", ["transient", "timeout", "raise", "invalid"])
def test_a_server_error_timeout_or_exception_does_not_stop_posting(monkeypatch: pytest.MonkeyPatch, step: str) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.02)

    async def main() -> None:
        api = ScriptedApi([step, step, step])
        s, buf = _live(api)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await _wait(lambda: len(api.bodies) >= 5)
        assert not s._presence_stopped and not s._presence_task.done()  # type: ignore[union-attr]
        s._dispatch([PresenceOut(ABSENT, T0)])
        await _wait(lambda: api.bodies[-1]["face"] == "absent")
        await _stop(s)
        word = {"raise": "error"}.get(step, step)
        assert any(line.get("outcome") == word for line in _lines(buf) if line["event"] == "r1_watch_presence")

    asyncio.run(main())


def test_a_post_that_never_answers_is_cut_at_the_timeout_and_the_next_one_goes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 10.0)
    monkeypatch.setattr(session_mod, "PRESENCE_POST_TIMEOUT_S", 0.05)

    async def main() -> None:
        api = ScriptedApi(["hang"])
        s, _ = _live(api)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await _wait(lambda: s.presence_dropped == 1, timeout=1.0)
        s._dispatch([PresenceOut(ABSENT, T0)])
        await _wait(lambda: len(api.bodies) == 2 and s.presence_sent == 1)
        assert api.in_flight == 0
        await _stop(s)

    asyncio.run(main())


def test_latest_wins_under_a_stuck_api_and_nothing_piles_up(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 10.0)

    async def main() -> None:
        api = ScriptedApi(["hang"])
        s, _ = _live(api)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await _wait(lambda: api.in_flight == 1)
        tasks_before = len(asyncio.all_tasks())
        states = [PRESENT_2, ABSENT, LAGGING, STALLED, SPEAKER_VIEW, NO_CANDIDATE]
        for i in range(20_000):
            s._dispatch([PresenceOut(states[i % len(states)], T0)])
        last = PresenceOut(PresenceState("present", 3, "on", "ok"), None)
        s._dispatch([last])
        await asyncio.sleep(0.05)
        # still one post in flight, one slot, one task: no backlog of any kind
        assert len(api.bodies) == 1 and api.in_flight == 1
        assert s._presence_latest is last and len(s._tasks) == 1
        assert len(asyncio.all_tasks()) == tasks_before
        api.release.set()
        await _wait(lambda: len(api.bodies) == 2)
        await asyncio.sleep(0.05)
        assert len(api.bodies) == 2 and api.bodies[1]["faces"] == 3 and api.bodies[1]["seq"] == 2
        await _stop(s)

    asyncio.run(main())


def test_a_new_socket_epoch_starts_its_own_seq_and_carries_its_epoch(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 10.0)

    async def main() -> None:
        old_api, new_api = ScriptedApi(), ScriptedApi()
        old, _ = _live(old_api, epoch=3)
        old._dispatch([PresenceOut(PRESENT_1, None)])
        await _wait(lambda: len(old_api.bodies) == 1)
        old._dispatch([PresenceOut(ABSENT, T0)])
        await _wait(lambda: len(old_api.bodies) == 2)
        new, _ = _live(new_api, epoch=4)
        new._dispatch([PresenceOut(PRESENT_1, None)])
        await _wait(lambda: len(new_api.bodies) == 1)
        assert [(b["epoch"], b["seq"]) for b in old_api.bodies] == [(3, 1), (3, 2)]
        assert [(b["epoch"], b["seq"]) for b in new_api.bodies] == [(4, 1)]
        await _stop(old)
        await _stop(new)

    asyncio.run(main())


def test_a_rebind_keeps_the_epoch_and_the_rising_seq(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 10.0)

    async def main() -> None:
        api = ScriptedApi()
        s, _ = _live(api, epoch=5)
        s._dispatch([PresenceOut(PRESENT_1, None)])
        await _wait(lambda: len(api.bodies) == 1)
        s.bind = replace(s.bind, session_id="99999999-8888-4777-8666-000000000000")  # what a re-bind does
        s._dispatch([PresenceOut(ABSENT, T0)])
        await _wait(lambda: len(api.bodies) == 2)
        assert [(b["epoch"], b["seq"]) for b in api.bodies] == [(5, 1), (5, 2)]
        await _stop(s)

    asyncio.run(main())


def test_every_body_the_publisher_can_make_is_accepted_by_the_api_validator() -> None:
    async def main() -> None:
        s, _ = _live(ScriptedApi(), epoch=API_MAX_EPOCH)
        s._wall = Clock(T0 + 10**12)  # type: ignore[assignment]
        states = [
            PRESENT_1,
            PresenceState("present", PRESENCE_MAX_FACES, "on", "ok"),
            ABSENT,
            LAGGING,
            STALLED,
            SPEAKER_VIEW,
            NO_CANDIDATE,
        ]
        for st in states:
            for since in (None, T0, T0 + 10**12, T0 + 10**13):
                body = s.presence_body(PresenceOut(st, since))
                assert api_accepts(body) is None, (body, api_accepts(body))
        # every state a real tracker can publish, at the API's bounds
        p = PresenceTracker()
        for kind in KIND_STATE:
            _observe(p, kind, 0)
            out = _observe(p, kind, 1)
            if out is not None:
                assert api_accepts(s.presence_body(out)) is None
        assert set(s.presence_body(PresenceOut(PRESENT_1, None))) == API_KEYS

    asyncio.run(main())


def test_the_validator_mirror_refuses_what_the_api_refuses() -> None:
    good = {
        "booking_id": BOOKING,
        "epoch": 1,
        "seq": 1,
        "face": "present",
        "faces": 1,
        "video": "on",
        "why": "ok",
        "absent_ms": 0,
    }
    assert api_accepts(good) is None
    bad = [
        ({"extra": 1}, "extra"),
        ({"seq": 0}, "seq"),
        ({"seq": True}, "seq"),
        ({"faces": 33}, "faces"),
        ({"absent_ms": 86_400_001}, "absent_ms"),
        ({"epoch": 0}, "epoch"),
        ({"face": "maybe"}, "face"),
        ({"booking_id": BOOKING.upper()}, "booking_id"),
    ]
    for over, field in bad:
        assert api_accepts({**good, **over}) == field


def test_presence_never_touches_the_flag_outbox_and_never_delays_a_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    """Real pipeline outputs (flags, map, stills, presence interleaved) dispatched into two real
    sessions, one with a presence API that never answers: the outbox receives exactly the same ops,
    synchronously, in the same order."""
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 10.0)
    pipe, outs = _pipe(presence=True)
    msgs = list(synthetic_call(BOT, T0, seconds=60, absent=(20, 35)))
    _feed(pipe, msgs, lambda i: T0 + 500 + i * 50)
    pipe.finish()
    assert any(isinstance(o, PresenceOut) for o in outs) and any(isinstance(o, FlagOut) for o in outs)

    async def run(presence: bool) -> tuple[list[tuple[str, str]], int]:
        api = ScriptedApi(["hang"] * 1000)
        s, _ = _live(api, presence=presence)
        ops: list[tuple[str, str]] = []
        real_put = s.outbox.put

        def put(op: Any) -> None:
            ops.append((op.kind, json.dumps(op.body, sort_keys=True)))
            real_put(op)

        s.outbox.put = put  # type: ignore[method-assign]
        batch = [o for o in outs if presence or not isinstance(o, PresenceOut)]
        for i in range(0, len(batch), 7):
            before = len(ops)
            chunk = batch[i : i + 7]
            s._dispatch(chunk)
            # synchronously, with no await in between: nothing waits for presence
            assert len(ops) - before == sum(1 for o in chunk if isinstance(o, FlagOut | MapOut | StillOut | AfterCheckOut))
            await asyncio.sleep(0)
        pending = s.outbox.pending
        await _stop(s)
        return ops, pending

    async def main() -> None:
        with_presence = await run(True)
        without = await run(False)
        assert with_presence == without and with_presence[0]

    asyncio.run(main())


def test_an_exception_in_the_publisher_never_reaches_dispatch(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.02)

    async def main() -> None:
        api = ScriptedApi(["raise"] * 50)
        s, _ = _live(api)
        for _ in range(20):
            s._dispatch([PresenceOut(PRESENT_1, None)])  # never raises
            await asyncio.sleep(0.005)
        await _wait(lambda: len(api.bodies) >= 10)
        assert s._presence_task is not None and not s._presence_task.done()
        await _stop(s)

    asyncio.run(main())


def test_a_presence_log_line_is_closed_and_complete(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 10.0)

    async def main() -> None:
        api = ScriptedApi(["transient"])
        s, buf = _live(api)
        s._dispatch([PresenceOut(PresenceState("present", 2, "on", "ok"), None)])
        await _wait(lambda: s.presence_dropped == 1)
        await _stop(s)
        lines = [line for line in _lines(buf) if line["event"] == "r1_watch_presence"]
        assert lines, buf.getvalue()
        for line in lines:
            assert "dropped" not in line, line  # nothing refused by the logger
            assert set(line) == {"ts", "level", "event", "phase", "face", "faces", "video", "why", "outcome"}
        assert BOOKING not in buf.getvalue()

    asyncio.run(main())


# ── end to end: fake Recall -> real watcher server -> fake API with /presence ─────────────────


class PresenceFakeApi(FakeApi):
    """The strict fake API plus ``/presence``, answered like the real route: watcher bearer, the
    strict body, 409 for another epoch, 409 no_session while the booking has no session, else 200."""

    def __init__(self, *a: Any, presence_on: bool = True, delay_s: float = 0.0, **k: Any) -> None:
        super().__init__(*a, **k)
        self.presence_on = presence_on
        self.delay_s = delay_s
        self.presence: list[tuple[float, dict[str, Any], int]] = []
        self.presence_in_flight = 0
        self.presence_arrived = 0
        self.flags_during_presence = 0
        self.presence_refusals: list[str] = []

    def app(self) -> web.Application:
        app = super().app()
        app.router.add_post(BASE + "/presence", self._presence_route)
        return app

    def _bind_core(self, booking: str) -> dict[str, Any]:
        body = super()._bind_core(booking)
        if self.presence_on:
            body["presence"] = True
        return body

    async def _handle(self, request: web.Request) -> web.Response:
        if request.path.endswith(("/flags", "/flags/end")) and self.presence_in_flight > 0:
            self.flags_during_presence += 1
        return await super()._handle(request)

    async def _presence_route(self, request: web.Request) -> web.Response:
        if not self._auth(request):
            return web.Response(status=401)
        body = await request.json()
        bad = api_accepts(body) if isinstance(body, dict) else "body"
        if bad is not None:
            self.presence_refusals.append(bad)
            return web.json_response({"error": "invalid_request", "field": bad}, status=400)
        if not self.presence_on or body["booking_id"] not in self.known:
            return web.json_response({"error": "not_found"}, status=404)
        if body["epoch"] != self.epochs.get(body["booking_id"]):
            return web.json_response({"error": "stale_epoch"}, status=409)
        if self.session_id is None:
            return web.json_response({"error": "no_session"}, status=409)
        self.presence_in_flight += 1
        self.presence_arrived += 1
        try:
            if self.delay_s:
                await asyncio.sleep(self.delay_s)
            self.presence.append((time.monotonic(), body, 200))
        finally:
            self.presence_in_flight -= 1
        return web.json_response({"relayed": True})


@contextlib.asynccontextmanager
async def presence_world(api: PresenceFakeApi) -> AsyncIterator[World]:
    w = World()
    w.api = api
    w.api.known |= {BOOKING}
    api_runner, w.api_url = await start(w.api.app())  # type: ignore[attr-defined]
    w.api.base_url = w.api_url  # type: ignore[attr-defined]
    try:
        yield w
        assert w.api.contract_errors == [] and w.api.unknown_field_errors == 0, w.api.contract_errors
        assert api.presence_refusals == []
    finally:
        for runner in reversed(w.runners):
            await runner.cleanup()
        await api_runner.cleanup()


def _presence_tasks() -> list[asyncio.Task[Any]]:
    return [t for t in asyncio.all_tasks() if getattr(t.get_coro(), "__qualname__", "").endswith("_presence_loop")]


async def _call_through(
    api: PresenceFakeApi, t0: int, seconds: int = 40, absent: tuple[int, int] = (15, 27), pace: bool = False
) -> tuple[PresenceFakeApi, str, list[int]]:
    seen_tasks: list[int] = []
    async with presence_world(api) as w:
        watcher, url, log = await w.add_watcher()
        msgs = list(synthetic_call(BOT, t0, seconds=seconds, absent=absent))

        async def watch_tasks() -> None:
            while True:
                seen_tasks.append(len(_presence_tasks()))
                await asyncio.sleep(0.01)

        spy = asyncio.get_running_loop().create_task(watch_tasks())
        await stream(ws_url(url), signed_headers(TEST_SECRET), msgs, pace=pace)
        await until(lambda: any(h["status"] == "ended" for h in w.api.health), timeout=20)
        await until(lambda: len(w.api.ends) == 1, timeout=20)
        await until(lambda: not watcher.busy, timeout=20)
        spy.cancel()
        # a clean end: no presence task is left behind
        assert [t for t in _presence_tasks() if not t.done()] == []
        text = log.getvalue()
    return api, text, seen_tasks


def _flag_shape(api: FakeApi, t0: int) -> list[tuple[str, int, str]]:
    def ms(iso: str) -> int:
        from r1_watch.contracts import parse_iso_ms

        value = parse_iso_ms(iso)
        assert value is not None
        return value - t0

    return sorted((f["rule_id"], ms(f["started_at"]), f["participant_role"]) for f in api.flags.values())


def test_end_to_end_a_slow_presence_route_never_delays_or_drops_a_flag() -> None:
    async def body() -> None:
        t0 = int(time.time() * 1000)
        # Paced like a real call: sent at full speed, a fast machine ends the call before the first
        # camera state exists, and no presence post is ever due.
        base, base_log, _ = await _call_through(
            PresenceFakeApi(SERVICE_SECRET, BOT, presence_on=False), t0, seconds=30, absent=(12, 22), pace=True
        )
        t1 = int(time.time() * 1000)
        slow, slow_log, _ = await _call_through(
            PresenceFakeApi(SERVICE_SECRET, BOT, presence_on=True, delay_s=2.5), t1, seconds=30, absent=(12, 22), pace=True
        )

        assert base.presence == [] and not any(p == "/presence" for p, _b in base.requests)
        # Counted on arrival: a post the watcher drops at its own timeout or at the end of the call
        # never reaches the fake's "answered" list on a fast machine.
        assert slow.presence_arrived >= 1, (
            f"the presence path must have run (arrived={slow.presence_arrived}, answered={len(slow.presence)})"
        )
        assert _flag_shape(slow, t1) == _flag_shape(base, t0) and _flag_shape(base, t0)
        assert len(slow.ends) == len(base.ends) == 1
        assert sorted(n for _d, n in slow.still_done) == sorted(n for _d, n in base.still_done)
        assert slow.flag_posts == base.flag_posts
        # flags were delivered while a presence post was held by the API
        assert slow.flags_during_presence >= 1
        # every presence body: this socket's epoch, a rising seq
        seqs = [b["seq"] for _t, b, _s in slow.presence]
        assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)
        assert {b["epoch"] for _t, b, _s in slow.presence} == {1}
        for text in (base_log, slow_log):
            for secret_or_id in (BOOKING, BOT, "127.0.0.1", SERVICE_SECRET, INBOUND_SECRET):
                assert secret_or_id not in text
            assert '"event":"r1_watch_log_invalid"' not in text
        assert '"event":"r1_watch_presence"' in slow_log and '"event":"r1_watch_presence"' not in base_log

    asyncio.run(body())


def test_end_to_end_without_the_bind_field_no_presence_task_ever_runs() -> None:
    async def body() -> None:
        api, text, seen = await _call_through(
            PresenceFakeApi(SERVICE_SECRET, BOT, presence_on=False), int(time.time() * 1000), seconds=30, absent=(14, 20)
        )
        assert api.presence == [] and seen and max(seen) == 0
        assert '"event":"r1_watch_presence"' not in text

    asyncio.run(body())


def test_end_to_end_presence_reaches_the_api_with_the_face_states_of_the_call() -> None:
    async def body() -> None:
        t0 = int(time.time() * 1000)
        msgs = list(synthetic_call(BOT, t0, seconds=22, absent=(13, 17)))
        api = PresenceFakeApi(SERVICE_SECRET, BOT, presence_on=True)
        async with presence_world(api) as w:
            watcher, url, _log = await w.add_watcher()
            await stream(ws_url(url), signed_headers(TEST_SECRET), msgs, pace=True)
            await until(lambda: not watcher.busy, timeout=20)
        faces = [b["face"] for _t, b, _s in api.presence]
        # unknown first, then the candidate's face, its absence, and its return
        assert faces[0] == "unknown"
        seen = [f for i, f in enumerate(faces) if f != "unknown" and (i == 0 or faces[i - 1] != f)]
        assert seen[:3] == ["present", "absent", "present"], faces
        absent = [b["absent_ms"] for _t, b, _s in api.presence if b["face"] == "absent"]
        assert absent == sorted(absent)
        assert all(b["absent_ms"] == 0 for _t, b, _s in api.presence if b["face"] != "absent")

    asyncio.run(body())


# ── defects found by these tests (fixed after 8fffc853) ─────────────────────────────────────────


def test_an_exception_in_the_presence_tracker_never_changes_what_the_rules_see() -> None:
    """D2. The session's worker catches an exception per message and per tick; a broken presence path
    must still leave the rules, flags and analysis exactly as without presence."""
    plain, plain_outs = _pipe(presence=False)
    pipe, outs = _pipe(presence=True)

    def boom(*_a: Any, **_k: Any) -> None:
        raise RuntimeError("presence_broken")

    pipe.presence.tick = boom  # type: ignore[method-assign]
    pipe.presence.sample = boom  # type: ignore[method-assign]
    pipe.presence.stale = boom  # type: ignore[method-assign]
    pipe.presence.frame_arrived = boom  # type: ignore[method-assign]
    msgs = list(synthetic_call(BOT, T0, seconds=60, absent=(20, 35)))

    def run_like_the_worker(p: CallPipeline) -> None:
        last: int | None = None
        for i, msg in enumerate(msgs):
            wall = T0 + 500 + i * 50
            with contextlib.suppress(Exception):
                p.handle(msg, wall)
            if last is None or wall - last >= 200:
                with contextlib.suppress(Exception):
                    p.tick(wall)
                last = wall
        p.finish()

    run_like_the_worker(plain)
    run_like_the_worker(pipe)

    def flags(xs: list[Any]) -> list[Any]:
        return [(f.kind, f.episode.rule_id, f.episode.started_ms) for f in xs if isinstance(f, FlagOut)]

    assert flags(plain_outs), "the synthetic absence must raise a flag"
    assert flags(outs) == flags(plain_outs)
    assert pipe.frames_analysed == plain.frames_analysed


def test_presence_resumes_once_the_session_is_known(monkeypatch: pytest.MonkeyPatch) -> None:
    """D1. The API answers 409 no_session while the booking has no session (the fix; it was 404).
    The watcher binds before the session exists (contracts 3.1: session_id may be null early) and
    must hold, not stop."""
    monkeypatch.setattr(session_mod, "PRESENCE_HEARTBEAT_S", 0.05)

    class SessionAwareApi(ScriptedApi):
        def __init__(self, s_ref: list[Any]) -> None:
            super().__init__()
            self.s_ref = s_ref

        async def presence(self, body: dict[str, Any]):  # type: ignore[override]
            self.script = ["no_session"] if self.s_ref[0].bind.session_id is None else []
            return await super().presence(body)

    async def main() -> None:
        ref: list[Any] = [None]
        api = SessionAwareApi(ref)
        s, _ = _live(api)
        s.bind = replace(s.bind, session_id=None)
        ref[0] = s
        s._dispatch([PresenceOut(NO_CANDIDATE, None)])  # 400 ms after the bind, before the session
        await _wait(lambda: len(api.bodies) == 1)
        await asyncio.sleep(0.1)
        s.bind = replace(s.bind, session_id=str(uuid.UUID(int=7)))  # the 30 s re-bind learns it
        s._dispatch([PresenceOut(PRESENT_1, None)])
        s._dispatch([PresenceOut(ABSENT, T0)])
        await _wait(lambda: any(b["face"] == "absent" for b in api.bodies), timeout=1.0)
        await _stop(s)

    asyncio.run(main())


def test_end_to_end_presence_reaches_the_api_when_the_session_starts_after_the_bind() -> None:
    """D1 end to end: real watcher server, the fake API answers /presence like the real route."""

    async def body() -> None:
        t0 = int(time.time() * 1000)
        msgs = list(synthetic_call(BOT, t0, seconds=22, absent=(13, 17)))
        api = PresenceFakeApi(SERVICE_SECRET, BOT, presence_on=True)
        api.session_id = None  # the attempt is not bound yet
        async with presence_world(api) as w:
            watcher, url, _log = await w.add_watcher(rebind_every_s=0.3)

            async def session_starts() -> None:
                await asyncio.sleep(2.0)
                api.session_id = str(uuid.UUID(int=1))

            asyncio.get_running_loop().create_task(session_starts())
            await stream(ws_url(url), signed_headers(TEST_SECRET), msgs, pace=True)
            await until(lambda: not watcher.busy, timeout=20)
        faces = [b["face"] for _t, b, _s in api.presence]
        assert "present" in faces and "absent" in faces, faces

    asyncio.run(body())
