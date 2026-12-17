"""Vision bundle, watcher half: smoke tests for the scene-note worker (fakes only, no network).

Thin on purpose: one test per behaviour in ``sees-watcher.md`` "Smoke tests". An independent tester
writes the deep suite from ``sees-watcher-for-tester.md``. Nothing here may skip (CI fails on a skip).
"""

from __future__ import annotations

import asyncio
import functools
import io
import json
import re
import threading
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pytest
from fake_recall import audio_message, participant_event, video_message

import r1_watch.engines as engines_mod
from r1_watch import scene
from r1_watch.api_client import ApiResponse
from r1_watch.app import scene_dispatcher
from r1_watch.config import SceneSettings, scene_settings
from r1_watch.contracts import CandidateMapRow, SceneBind, parse_bind
from r1_watch.engines import AnalysisPool
from r1_watch.log import StructuredLogger
from r1_watch.media import DecodedFrame
from r1_watch.pipeline import CallPipeline, FlagOut, PipelineDeps
from r1_watch.presence import PresenceState
from r1_watch.scene_notes import (
    CallAnswer,
    NoteOutcome,
    SceneClient,
    SceneDispatcher,
    SceneJob,
    SceneWorker,
    request_body,
)
from r1_watch.testing import (
    FakeDecoder,
    FakeFaceAnalyser,
    FakeImage,
    FakeSceneClient,
    FakeStillEncoder,
    default_bind,
    face_spec,
    fake_vad,
    fake_video_payload,
    scene_answer,
    silence_pcm,
)

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "scene_enums.json").read_text(encoding="utf-8"))
BOOKING = "11111111-2222-4333-8444-555555555555"
KEY = "kq7" * 8  # a fake key built at run time (never a real one)
NOTE_ID = re.compile(r"^[0-9]{1,6}-[0-9]{1,6}$")
LOOK_ID = re.compile(r"^[a-z0-9]{1,16}$")
PRESENT = SimpleNamespace(state=PresenceState("present", 1, "on", "ok"))
ABSENT = SimpleNamespace(state=PresenceState("absent", 0, "on", "ok"))
LAG = SimpleNamespace(state=PresenceState("unknown", 0, "on", "lag"))
STALLED = SimpleNamespace(state=PresenceState("unknown", 0, "stalled", "stalled"))
T0 = 1_765_000_000_000


def aio(fn: Any) -> Any:
    """Run an async test on a fresh event loop (the suite has no asyncio plugin)."""

    @functools.wraps(fn)
    def run(*args: Any, **kwargs: Any) -> None:
        asyncio.run(fn(*args, **kwargs))

    return run


# ── the API's S2 rules, as the seam (and the API's hand-over) states them ──


def check_note_post(body: dict[str, Any]) -> None:
    allowed = {"booking_id", "epoch", "seq", "note_id", "reason", "age_ms", "machine", "look_id", "note", "failed", "second_person"}
    assert set(body) <= allowed, set(body) - allowed
    assert body["booking_id"] == BOOKING
    assert isinstance(body["epoch"], int) and 1 <= body["epoch"] <= 1_000_000
    assert isinstance(body["seq"], int) and body["seq"] >= 1
    assert NOTE_ID.match(body["note_id"])
    assert body["reason"] in ("first", "periodic", "change", "look", "second_person")
    assert isinstance(body["age_ms"], int) and 0 <= body["age_ms"] <= 60_000
    assert re.fullmatch(r"[a-z0-9]{1,32}", body["machine"])
    assert "look_id" not in body or LOOK_ID.match(body["look_id"])
    assert ("note" in body) != ("failed" in body)
    if "failed" in body:
        assert body["failed"] in ("timeout", "refused", "bad_note", "forbidden", "no_frame", "no_face", "budget", "error")
        assert "second_person" not in body
    else:
        check_note(body["note"])
    if "second_person" in body:
        note = body["note"]
        assert NOTE_ID.match(body["second_person"])
        assert note["other_people"] == "yes" and note["confidence"] == "high" and note["faces"] in ("2", "3+")


def check_note(note: dict[str, Any]) -> None:
    enums, lists = FIXTURE["enums"], FIXTURE["lists"]
    assert set(note) == set(enums) | set(lists) and len(note) == 15
    for key, values in enums.items():
        assert isinstance(note[key], str) and note[key] in values, key
    for key, values in lists.items():
        items = note[key]
        assert isinstance(items, list) and items == sorted(set(items)) and all(i in values for i in items), key
    assert note["accessories"]


# ── fakes ───────────────────────────────────────────────────────────────


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


class FakeSceneApi:
    def __init__(self) -> None:
        self.notes: list[dict[str, Any]] = []
        self.urls: list[dict[str, Any]] = []
        self.dones: list[dict[str, Any]] = []
        self.puts: list[bytes] = []
        self.note_answer = ApiResponse("ok", 200, {"relayed": True})
        self.url_answer = ApiResponse("ok", 200, {"put_url": "https://store.example/x", "headers": {"content-type": "image/jpeg"}})

    async def scene_note(self, body: Any) -> ApiResponse:
        self.notes.append(json.loads(json.dumps(body)))
        return self.note_answer

    async def scene_still_url(self, body: Any) -> ApiResponse:
        self.urls.append(dict(body))
        return self.url_answer

    async def scene_still_done(self, body: Any) -> ApiResponse:
        self.dones.append(json.loads(json.dumps(body)))
        return ApiResponse("ok", 200, {"ok": True})

    async def put_object(self, url: str, headers: Any, data: bytes, allowed_hosts: frozenset[str]) -> str:
        self.puts.append(data)
        return "ok"


class SpyImage(FakeImage):
    """A frame image that records the thread each RGB conversion ran on."""

    threads: list[str] = []

    def to_rgb(self, max_side: int) -> tuple[Any, float]:
        SpyImage.threads.append(threading.current_thread().name)
        rgb = np.random.default_rng(1).integers(0, 255, (360, 640, 3), dtype=np.uint8)
        return rgb, 0.5


def frame(t_ms: int, mono_s: float) -> DecodedFrame:
    return DecodedFrame(t_ms, 640, 360, True, SpyImage(640, 360, []), mono_s=mono_s)


def settings(**over: Any) -> SceneSettings:
    return replace(SceneSettings(on=True, api_key=KEY), **over)


class Rig:
    """One worker with a real dispatcher, a fake client, a fake API and a fake clock."""

    def __init__(self, *, client: FakeSceneClient | None = None, second_person: bool = True, capture: bool = False, **over: Any) -> None:
        self.clock = Clock()
        self.client = client or FakeSceneClient()
        self.dispatcher = SceneDispatcher(settings(**over), self.client, clock=self.clock)
        self.api = FakeSceneApi()
        self.lines: list[dict[str, Any]] = []
        self.log = StructuredLogger(stream=io.StringIO())
        self.log.sink = self.lines.append
        self.presence: Any = PRESENT
        self.capture = capture
        self.w = SceneWorker(
            booking_id=BOOKING,
            epoch=3,
            second_person=second_person,
            settings=self.dispatcher.settings,
            dispatcher=self.dispatcher,
            api=self.api,
            log=self.log,
            machine="m1",
            allowed_hosts=frozenset({"store.example"}),
            capture=lambda: self.capture,
            presence=lambda: self.presence,
            clock=self.clock,
            frame_clock=self.clock,
        )
        self.t_ms = T0
        self.w.start()
        self.w.tap.candidate_is(101)

    def faces(self, n: int, count: int = 1, spacing: int = 200) -> None:
        for _ in range(count):
            self.t_ms += spacing
            self.w.tap.on_faces(101, 101, self.t_ms, n, spacing)

    def frame(self, lag: int = 300) -> None:
        self.w.tap.on_frame(101, 101, frame(self.t_ms, self.clock.t), self.t_ms + lag, False)

    def advance(self, s: float) -> None:
        self.clock.t += s

    async def note(self, posts: int, lag: int = 300) -> None:
        """Step, give the wanted frame, and wait for ``posts`` posts in all."""
        self.w.step()
        if self.w.tap.wanted:
            self.frame(lag)
            self.w.step()
        await until(lambda: len(self.api.notes) >= posts)

    def close(self) -> None:
        self.w.close()
        self.dispatcher.close()


async def until(cond: Any, timeout: float = 5.0) -> None:
    for _ in range(int(timeout / 0.01)):
        if cond():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("condition not met in time")


def scene_lines(rig: Rig, phase: str) -> list[dict[str, Any]]:
    return [r for r in rig.lines if r["event"] == "r1_watch_scene" and r.get("phase") == phase]


# ── 0. settings, bind and the fixture ───────────────────────────────────


def test_settings_defaults_bounds_and_key_never_shown() -> None:
    s = scene_settings({})
    assert (s.on, s.active, s.model, s.base_url, s.period_s, s.max_notes, s.max_per_min, s.timeout_s) == (
        False,
        False,
        "deepseek-flash",
        "https://api.deepseek.com/v1",
        20.0,
        240,
        60,
        4.0,
    )
    s = scene_settings(
        {
            "R1_WATCH_SCENE_NOTES": "on",
            "R1_WATCH_DEEPSEEK_API_KEY": KEY,
            "R1_WATCH_SCENE_PERIOD_S": "9",
            "R1_WATCH_SCENE_MAX_NOTES": "1001",
            "R1_WATCH_SCENE_MAX_PER_MIN": "x",
            "R1_WATCH_SCENE_TIMEOUT_S": "8.5",
            "R1_WATCH_SCENE_MODEL": "bad model",
            "R1_WATCH_SCENE_BASE_URL": "http://example.com/v1",
        }
    )
    assert s.active and (s.period_s, s.max_notes, s.max_per_min, s.timeout_s) == (20.0, 240, 60, 4.0)
    assert set(s.invalid) == {"period_s", "max_notes", "max_per_min", "timeout_s", "model", "base_url"}
    assert KEY not in repr(s) and KEY not in repr(SceneClient(s.base_url, KEY, s.model))
    s = scene_settings({"R1_WATCH_SCENE_NOTES": "on", "R1_WATCH_SCENE_PERIOD_S": "120", "R1_WATCH_SCENE_TIMEOUT_S": "1"})
    assert not s.active and (s.period_s, s.timeout_s) == (120.0, 1.0)


def test_dispatcher_made_only_with_switch_and_key(capsys: pytest.CaptureFixture[str]) -> None:
    from r1_watch.config import Settings

    base = Settings(
        recall_key=b"k" * 32, service_secret="s" * 40, inbound_secret="i" * 40, api_url="https://api", allowed_hosts=frozenset({"a"})
    )
    capsys.readouterr()
    assert scene_dispatcher(base) is None
    assert capsys.readouterr().out == ""  # switch off: not one line
    assert scene_dispatcher(replace(base, scene=SceneSettings(on=True))) is None
    out = capsys.readouterr().out.strip().splitlines()
    assert len(out) == 1 and '"phase":"off"' in out[0] and '"why":"no_key"' in out[0]
    disp = scene_dispatcher(replace(base, scene=SceneSettings(on=True, api_key=KEY)))
    assert isinstance(disp, SceneDispatcher)
    assert KEY not in capsys.readouterr().out
    disp.close()


def test_bind_scene_block() -> None:
    from fake_api import FakeApi

    api = FakeApi("s" * 40, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")
    api.epochs[BOOKING] = 1
    body = api._bind_body(BOOKING)
    assert parse_bind(body, BOOKING).scene is None and not parse_bind(body, BOOKING).scene_bad
    assert parse_bind({**body, "scene": {"second_person": True, "x": 1}}, BOOKING).scene == SceneBind(True)
    for bad in ({}, {"second_person": "yes"}, [], "on"):
        b = parse_bind({**body, "scene": bad}, BOOKING)
        assert b.scene is None and b.scene_bad and b.epoch == 1  # the bind stands


def test_ported_module_matches_the_fixture() -> None:
    assert {k: list(v) for k, v in scene.ENUMS.items()} == FIXTURE["enums"]
    assert {k: list(v) for k, v in scene.LIST_FIELDS.items()} == FIXTURE["lists"]
    note, word = scene.validate_note(scene_answer())
    assert word == "ok"
    check_note(note)  # type: ignore[arg-type]


# ── 1. off ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize("case", ["no_dispatcher", "no_scene_block", "video_off"])
@aio
async def test_off_makes_nothing(case: str) -> None:
    from r1_watch.session import LiveSession

    disp = SceneDispatcher(settings(), FakeSceneClient())
    bind = replace(default_bind(), scene=SceneBind(True))
    if case == "no_scene_block":
        bind = replace(bind, scene=None)
    if case == "video_off":
        bind = replace(bind, video=False)
    api = FakeSceneApi()
    session = LiveSession(
        bind,
        deps=PipelineDeps(vad=fake_vad()),
        api=api,  # type: ignore[arg-type]
        allowed_hosts=frozenset(),
        log=StructuredLogger(stream=io.StringIO()),
        request_close=lambda code, word: None,
        scene=None if case == "no_dispatcher" else disp,
    )
    assert session.scene is None and session._pipeline.scene_tap is None
    disp.close()


# ── 2. triggers ─────────────────────────────────────────────────────────


@aio
async def test_first_note_is_early_and_posted_as_the_normalised_note() -> None:
    rig = Rig()
    rig.faces(1)
    await rig.note(1)
    body = rig.api.notes[0]
    check_note_post(body)
    assert body["reason"] == "first" and body["note_id"] == "3-1" and body["seq"] == 1 and body["machine"] == "m1"
    expected, _ = scene.validate_note(scene_answer())
    assert body["note"] == expected and body["note"]["accessories"] == ["earrings", "watch"] and body["note"]["faces"] == "1"
    assert rig.client.threads and all(t.startswith("scene") for t in rig.client.threads)
    rig.close()


@aio
async def test_periodic_only_while_present_and_two_second_gap() -> None:
    rig = Rig()
    rig.faces(1)
    await rig.note(1)
    rig.advance(19.9)
    rig.w.step()
    assert not rig.w.tap.wanted  # not yet 20 s since the last note started
    rig.presence = ABSENT
    rig.advance(5)
    rig.w.step()
    assert not rig.w.tap.wanted and rig.w._pending is None  # no periodic while absent
    rig.presence = PRESENT
    await rig.note(2)
    assert rig.api.notes[1]["reason"] == "periodic"
    # a change right after: waits for the 2 s gap
    rig.w._trigger("change")
    rig.advance(1.0)
    rig.w.step()
    assert not rig.w.tap.wanted
    rig.advance(1.0)
    await rig.note(3)
    assert rig.api.notes[2]["reason"] == "change"
    rig.close()


@aio
async def test_change_after_face_back_and_on_count() -> None:
    rig = Rig()
    rig.faces(1)
    await rig.note(1)
    rig.presence = ABSENT
    rig.advance(3)
    rig.w.step()
    rig.presence = PRESENT
    rig.w.step()  # face back: a change 1.5 s later
    rig.advance(1.4)
    rig.w.step()
    assert not rig.w.tap.wanted
    rig.advance(0.2)
    await rig.note(2)
    assert rig.api.notes[1]["reason"] == "change"
    # the 2 s mode of the face count differs from the last note's faces ("1"): once, not a loop
    rig.advance(3)
    rig.faces(0, count=12)
    await rig.note(3)
    assert rig.api.notes[2]["reason"] == "change"
    rig.advance(3)
    rig.faces(0, count=12)
    rig.w.step()
    assert not rig.w.tap.wanted  # the model still says "1": no second change note for the same count
    rig.close()


@aio
async def test_latest_wins_look_first_four_ids_echo_the_first_and_ride() -> None:
    rig = Rig()
    rig.client.gate = threading.Event()
    rig.faces(1)
    rig.w.step()
    assert rig.w.look("ride1") == (True, None)  # within 1 s of the start: rides this note
    rig.frame()
    rig.w.step()
    rig.advance(1.5)
    for i in range(6):
        assert rig.w.look(f"l{i}") == (True, None)
    rig.w._trigger("periodic")
    rig.w._trigger("change")
    assert rig.w._pending is not None and rig.w._pending.reason == "look" and rig.w._pending.look_ids == ["l0", "l1", "l2", "l3"]
    rig.client.gate.set()
    await until(lambda: len(rig.api.notes) == 1)
    assert rig.api.notes[0]["reason"] == "first" and rig.api.notes[0]["look_id"] == "ride1"
    rig.advance(1.0)
    await rig.note(2)
    assert rig.api.notes[1]["reason"] == "look" and rig.api.notes[1]["look_id"] == "l0"
    rig.close()


# ── 3. failures ─────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("answer", "word"),
    [
        (CallAnswer("timeout"), "timeout"),
        (CallAnswer("refused", status=429), "refused"),
        (CallAnswer("error", status=503), "error"),
        ("not json at all", "bad_note"),
        (scene_answer(extra="x"), "bad_note"),
        (scene_answer(top_colour="teal"), "bad_note"),
        (scene_answer(comment="a young woman"), "forbidden"),
    ],
)
@aio
async def test_failures_post_nothing_but_a_look_failed(answer: Any, word: str) -> None:
    rig = Rig(client=FakeSceneClient([answer, answer]))
    rig.faces(1)
    rig.w.step()
    rig.frame()
    rig.w.step()
    await until(lambda: rig.w._flight is None)
    assert rig.api.notes == [] and rig.w.counts[f"failed_{word}"] == 1
    if word == "refused" and answer.status == 429:
        assert rig.dispatcher.admit(reserve=False) == "backoff"
        assert rig.w.look("q1") == (False, "capped")
        await until(lambda: len(rig.api.notes) == 1)
        assert rig.api.notes[0]["failed"] == "refused"
    else:
        rig.advance(2)
        assert rig.w.look("q1") == (True, None)
        await rig.note(1)
        body = rig.api.notes[0]
        check_note_post(body)
        assert body["failed"] == word and body["look_id"] == "q1" and "note" not in body
    rig.close()


def test_client_request_body_headers_and_reasoning_tokens() -> None:
    seen: list[Any] = []

    class Resp(io.BytesIO):
        status = 200

        def __enter__(self) -> Resp:
            return self

        def __exit__(self, *a: Any) -> None:
            return None

    usage = {"prompt_tokens": 740, "completion_tokens": 67}

    class Opener:
        def open(self, req: Any, timeout: float) -> Resp:
            seen.append((req, timeout))
            data = {"choices": [{"message": {"content": scene_answer()}}], "usage": usage}
            return Resp(json.dumps(data).encode())

    client = SceneClient("https://api.deepseek.com/v1", KEY, "deepseek-flash", opener=Opener())
    ans = client.call(b"\xff\xd8jpeg\xff\xd9", 4.0)
    assert ans.word is None and (ans.tokens_in, ans.tokens_out) == (740, 67)
    req, timeout = seen[0]
    assert timeout == 4.0 and req.full_url == "https://api.deepseek.com/v1/chat/completions" and req.get_method() == "POST"
    assert {k.lower() for k, _ in req.header_items()} == {"authorization", "content-type"}
    body = json.loads(req.data)
    assert body == json.loads(json.dumps(request_body("deepseek-flash", b"\xff\xd8jpeg\xff\xd9")))
    assert list(body) == ["model", "messages", "temperature", "max_tokens", "stream", "reasoning_effort", "thinking", "response_format"]
    assert (body["temperature"], body["max_tokens"], body["stream"], body["reasoning_effort"]) == (0.0, 200, False, "none")
    assert body["thinking"] == {"type": "disabled"} and body["response_format"] == {"type": "json_object"}
    (msg,) = body["messages"]
    assert msg["role"] == "user" and msg["content"][0] == {"type": "text", "text": scene.PROMPT}
    assert msg["content"][1]["image_url"]["detail"] == "low" and msg["content"][1]["image_url"]["url"].startswith("data:image/jpeg;base64,")
    assert BOOKING not in req.data.decode() and "user" not in body
    usage["completion_tokens_details"] = {"reasoning_tokens": 3}  # type: ignore[assignment]
    assert client.call(b"x", 4.0).word == "refused"


# ── 4. caps and the dispatcher's look priority ──────────────────────────


@aio
async def test_socket_cap_and_machine_cap() -> None:
    rig = Rig(max_notes=1)
    rig.faces(1)
    await rig.note(1)
    rig.advance(30)
    rig.w.step()
    assert not rig.w.tap.wanted and rig.w.counts["skipped_cap"] == 1
    assert rig.w.look("q1") == (False, "capped")
    await until(lambda: len(rig.api.notes) == 2)
    assert rig.api.notes[1]["failed"] == "budget" and rig.api.notes[1]["look_id"] == "q1"
    rig.close()
    rig = Rig(max_per_min=1)
    rig.faces(1)
    await rig.note(1)
    rig.advance(30)
    assert rig.w.look("q2") == (False, "capped")
    rig.advance(31)  # the minute has passed
    assert rig.w.look("q3") == (True, None)
    rig.close()


@aio
async def test_dispatcher_serves_a_look_before_queued_notes() -> None:
    client = FakeSceneClient()
    client.gate = threading.Event()
    disp = SceneDispatcher(settings(), client, workers=1)
    order: list[str] = []
    rgb = np.zeros((36, 64, 3), dtype=np.uint8)
    for reason in ("periodic", "periodic", "change", "second_person", "look"):
        disp.submit(SceneJob(reason, rgb, lambda out, r=reason: order.append(r)))
    await asyncio.sleep(0.05)
    client.gate.set()
    await until(lambda: len(order) == 5)
    assert order == ["look", "second_person", "periodic", "periodic", "change"]  # rank, then arrival
    disp.close()


# ── 5. frames ───────────────────────────────────────────────────────────


@aio
async def test_frame_age_lag_candidate_change_and_states() -> None:
    rig = Rig()
    rig.faces(1)
    rig.w.step()
    rig.w.tap.on_frame(102, 101, frame(rig.t_ms, rig.clock.t), rig.t_ms + 300, False)  # not the candidate
    assert rig.w.tap.take() is None
    rig.frame(lag=700)
    rig.w.tap.candidate_is(102)  # a new candidate: the stored frame goes
    assert rig.w.tap.take() is None
    rig.w.tap.candidate_is(101)
    rig.frame(lag=700)
    rig.advance(0.2)
    rig.w.step()
    await until(lambda: len(rig.api.notes) == 1)
    assert rig.api.notes[0]["age_ms"] == 900  # 200 ms since decode + the 700 ms lag
    for state, word in ((LAG, "no_frame"), (STALLED, "no_frame"), (ABSENT, "no_face")):
        rig.presence = state
        rig.advance(30)
        rig.w.step()
        assert not rig.w.tap.wanted
        assert rig.w.look("q" + word[3:6]) == (False, "no_face")
        await until(lambda w=word: any(n.get("failed") == w for n in rig.api.notes))
    rig.close()


@aio
async def test_no_frame_in_time() -> None:
    rig = Rig()
    rig.faces(1)
    rig.w.step()
    assert rig.w.look("q1") == (True, None)
    rig.advance(1.0)
    rig.w.step()
    await until(lambda: len(rig.api.notes) == 1)
    assert rig.api.notes[0]["failed"] == "no_frame" and rig.api.notes[0]["look_id"] == "q1"
    rig.close()


def _call(bot: str, seconds: int, fps: int = 10, guest: bool = False):  # type: ignore[no-untyped-def]
    yield participant_event(bot, "join", 101, T0)
    step = 1000 // fps
    for i in range(seconds * fps):
        t = T0 + i * step
        yield video_message(bot, 101, t, fake_video_payload(faces=[face_spec()], key=(i % 20 == 0)))
        yield audio_message(bot, 101, t, silence_pcm(step))
        if guest:
            yield video_message(bot, 102, t, fake_video_payload(width=320, height=180, faces=[face_spec()], key=(i % 20 == 0)))


class SpyDecoder(FakeDecoder):
    def decode(self, data: bytes, t_ms: int) -> list[DecodedFrame]:
        return [replace(f, image=SpyImage(f.width, f.height, f.image.faces)) for f in super().decode(data, t_ms)]


def _pipe(bind: Any, analyser: FakeFaceAnalyser, outs: list[Any]) -> CallPipeline:
    counter = iter(range(1, 10**6))
    deps = PipelineDeps(
        ids=lambda: f"00000000-0000-4000-8000-{next(counter):012d}",
        vad=fake_vad(),
        face_pool=AnalysisPool([analyser]),
        decoder_factory=SpyDecoder,
        still_encoder=FakeStillEncoder(),
        analysis_timeout_s=1.0,
    )
    return CallPipeline(bind, deps, outs.append)


@aio
async def test_pipeline_tap_thread_isolation_and_candidate_only(monkeypatch: pytest.MonkeyPatch) -> None:
    """The real tap in the pipeline: to_rgb only on the pipeline thread, only the candidate's frame,
    and the pipeline's outputs and analyser calls equal the run without the worker."""
    bind = replace(default_bind(), candidate_map=(CandidateMapRow(101, "candidate", "rule", T0),), scene=SceneBind(False))
    pool_threads: list[str] = []
    real = engines_mod.AnalysisPool.analyse

    def spy(self: Any, *a: Any, **k: Any) -> Any:
        pool_threads.append(threading.current_thread().name)
        return real(self, *a, **k)

    monkeypatch.setattr(engines_mod.AnalysisPool, "analyse", spy)
    runs = []
    for with_worker in (False, True):
        rig = Rig() if with_worker else None
        outs: list[Any] = []
        analyser = FakeFaceAnalyser()
        pipe = _pipe(bind, analyser, outs)
        if rig is not None:
            pipe.scene_tap = rig.w.tap
            rig.w.tap.candidate_is(None)
        SpyImage.threads = []
        msgs = list(_call(bind.recall_bot_id, 6, guest=True))
        done = threading.Event()

        def work(pipe: CallPipeline = pipe, msgs: list[Any] = msgs, done: threading.Event = done) -> None:
            for m in msgs:
                t = (pipe.media_now or T0) + 300
                pipe.handle(m, t)
            done.set()

        th = threading.Thread(target=work, name="r1-watch-call")
        if rig is not None:
            rig.w.step()
        th.start()
        if rig is not None:
            # the worker on the loop while the pipeline runs: the first note is wanted, then taken
            while not done.is_set():
                rig.w.step()
                await asyncio.sleep(0.005)
            rig.w.step()
            await until(lambda r=rig: len(r.api.notes) >= 1)
            assert rig.api.notes[0]["reason"] == "first"
            assert SpyImage.threads and set(SpyImage.threads) == {"r1-watch-call"}
            assert rig.client.jpegs and all(t.startswith("scene") for t in rig.client.threads)
            rig.close()
        th.join(10)
        pipe.finish()
        flags = [(o.kind, o.episode.rule_id, o.episode.started_ms) for o in outs if isinstance(o, FlagOut)]
        runs.append((len(outs), flags, analyser.calls, pipe.frames_analysed, pipe.busy_ms))
    assert runs[0] == runs[1]
    assert pool_threads and not any(t.startswith("scene") for t in pool_threads)


# ── 6. second-person appearances ────────────────────────────────────────


@aio
async def test_appearance_open_close_one_note_each_and_the_signal() -> None:
    two = scene_answer(faces=2, other_people="yes")
    rig = Rig(client=FakeSceneClient([scene_answer(), two, scene_answer(faces=2, other_people="yes", confidence="low")]))
    rig.faces(1)
    await rig.note(1)
    rig.advance(3)
    rig.faces(2, count=10)  # 2 s of two faces at 5 a second
    await rig.note(2)
    body = rig.api.notes[1]
    check_note_post(body)
    assert body["reason"] == "second_person" and body["second_person"] == "3-1"
    rig.faces(2, count=10)
    rig.advance(3)
    rig.w.step()
    assert not rig.w.tap.wanted  # still the same appearance: one note only
    rig.faces(1, count=16)  # 3.2 s below two faces: closed
    rig.advance(3)
    rig.faces(2, count=10)
    await rig.note(3)
    body = rig.api.notes[2]
    assert body["reason"] == "second_person" and "second_person" not in body  # confidence low: no ask
    assert rig.w.counts["appearances"] == 2 and rig.w.counts["asks_signalled"] == 1
    rig.close()


@aio
async def test_no_appearance_when_the_bind_says_false() -> None:
    rig = Rig(second_person=False, client=FakeSceneClient([scene_answer(), scene_answer(faces=2, other_people="yes")]))
    rig.faces(1)
    await rig.note(1)
    rig.advance(3)
    rig.faces(2, count=12)
    await rig.note(2)  # the count changed: a change note, never a second_person one
    assert rig.api.notes[1]["reason"] == "change" and "second_person" not in rig.api.notes[1]
    assert rig.w.counts["appearances"] == 0
    rig.close()


# ── 7. keep ─────────────────────────────────────────────────────────────


@aio
async def test_keep_uploads_once_then_gone_and_store_bound() -> None:
    rig = Rig()
    rig.faces(1)
    await rig.note(1)
    assert rig.w.keep("3-1") == (True, None)
    assert rig.w.keep("3-1") == (True, None)  # once
    await until(lambda: len(rig.api.dones) == 1 and not rig.w._uploading)
    url, done = rig.api.urls[0], rig.api.dones[0]
    jpeg = rig.client.jpegs[0]
    assert rig.api.puts == [jpeg] and jpeg[:2] == b"\xff\xd8" and len(jpeg) <= 150_000
    import hashlib

    assert url == {"booking_id": BOOKING, "epoch": 3, "note_id": "3-1", "bytes": len(jpeg), "sha256": hashlib.sha256(jpeg).hexdigest()}
    assert set(done) == {"booking_id", "epoch", "note_id", "reason", "note", "model", "latency_ms", "tokens_in", "tokens_out"}
    assert done["note"] == rig.api.notes[0]["note"] and done["model"] == "deepseek-flash" and done["tokens_in"] == 740
    assert rig.w.keep("3-1") == (False, "gone")  # uploaded: nothing kept here any more
    rig.advance(2)
    rig.w._trigger("change")
    await rig.note(2)
    rig.advance(301)
    assert rig.w.keep("3-2") == (False, "gone")
    assert rig.w.keep("3-99") == (False, "gone")
    for i in range(25):
        rig.w._keep_store(f"3-{100 + i}", _kept(rig.clock.t))
    assert len(rig.w._store) == 20 and "3-100" not in rig.w._store and "3-124" in rig.w._store
    rig.w.erase()
    assert rig.w._store == {}
    rig.close()


def _kept(at: float) -> Any:
    from r1_watch.scene_notes import _Kept

    return _Kept(b"\xff\xd8x\xff\xd9", {}, "first", "deepseek-flash", 1, 1, 1, at)


@pytest.mark.parametrize(
    ("status", "word", "stops"),
    [
        (404, "not_found", True),
        (401, "unauthorized", True),
        (409, "stale_epoch", True),
        (409, "erased", True),
        (400, "invalid", False),
        (503, "transient", False),
    ],
)
@aio
async def test_the_stop_rule(status: int, word: str, stops: bool) -> None:
    rig = Rig()
    rig.api.note_answer = ApiResponse(word, status)
    rig.faces(1)
    await rig.note(1)
    await until(lambda: rig.w.stopped or rig.w.counts["post_dropped"] == 1)
    assert rig.w.stopped is stops
    assert rig.w.look("q1") == ((False, "off") if stops else (True, None))
    assert rig.w.keep("3-1") == ((False, "off") if stops else (True, None))
    rig.close()


@aio
async def test_no_session_holds_the_latest_note_for_the_next_beat(monkeypatch: pytest.MonkeyPatch) -> None:
    import r1_watch.scene_notes as sn

    monkeypatch.setattr(sn, "HOLD_BEAT_S", 0.05)
    rig = Rig()
    rig.api.note_answer = ApiResponse("no_session", 409)
    rig.faces(1)
    await rig.note(1)
    await until(lambda: len(rig.api.notes) >= 2)
    rig.api.note_answer = ApiResponse("ok", 200)
    rig.advance(2)  # 2 s held: the age grows by the wait
    await until(lambda: rig.w.counts["posted"] == 1)
    assert rig.api.notes[-1]["note_id"] == "3-1" and rig.api.notes[-1]["age_ms"] >= 2000 and not rig.w.stopped
    rig.close()


# ── 8/9. logs ───────────────────────────────────────────────────────────


@pytest.mark.parametrize("capture", [True, False])
@aio
async def test_log_values_only_for_staff_bookings(capture: bool) -> None:
    rig = Rig(capture=capture)
    rig.faces(1)
    await rig.note(1)
    await until(lambda: bool(scene_lines(rig, "note")))
    (line,) = scene_lines(rig, "note")
    assert "dropped" not in line
    assert {"reason", "outcome", "epoch", "note_n", "frame_t_s", "latency_ms"} <= set(line)
    values = {"f1", "yes", "none", "blue", "collared_shirt", "plain_wall", "good", "no", "short", "smart_casual", "high"}
    shown = {k: v for k, v in line.items() if k not in ("ts", "level", "event", "phase", "reason", "outcome")}
    if capture:
        assert line["faces"] == "f1" and line["top_colour"] == "blue" and line["acc_watch"] is True and line["confidence"] == "high"
    else:
        assert not set(map(str, shown.values())) & values and not any(k.startswith("acc_") for k in line)
        assert not {"faces", "glasses", "top_colour", "confidence", "hair", "smiling"} & set(line)
    text = json.dumps(rig.lines)
    assert BOOKING not in text and KEY not in text and "3-1" not in text and "phone" not in text
    rig.close()
    rig.w.closed = True
    summary = rig.w.summary()
    assert summary["notes"] == 1 and summary["ok"] == 1 and summary["usage_in"] == 740


# ── routes ──────────────────────────────────────────────────────────────


@aio
async def test_look_and_keep_routes() -> None:
    from aiohttp.test_utils import TestClient, TestServer

    from r1_watch.config import Settings
    from r1_watch.engines import EngineSet
    from r1_watch.server import Watcher, _Socket

    st = Settings(
        recall_key=b"k" * 32, service_secret="s" * 40, inbound_secret="i" * 40, api_url="https://api", allowed_hosts=frozenset({"a"})
    )
    watcher = Watcher(st, EngineSet(), lambda b: PipelineDeps(vad=fake_vad()), StructuredLogger(stream=io.StringIO()))
    rig = Rig()
    ws = SimpleNamespace(closed=False)
    watcher.sockets[BOOKING] = _Socket(ws, SimpleNamespace(scene=rig.w), 3)  # type: ignore[arg-type]
    app = watcher.build_app()
    app.on_startup.clear()
    app.on_cleanup.clear()
    auth = {"Authorization": "Bearer " + "i" * 40}
    async with TestClient(TestServer(app)) as client:
        r = await client.post("/v1/scene/look", json={"booking_id": BOOKING, "epoch": 3, "look_id": "abc"})
        assert r.status == 401
        r = await client.post("/v1/scene/look", json={"booking_id": BOOKING, "epoch": 2, "look_id": "abc"}, headers=auth)
        assert r.status == 404 and await r.json() == {"error": "not_found"}
        r = await client.post("/v1/scene/look", json={"booking_id": BOOKING, "epoch": 3, "look_id": "ABC"}, headers=auth)
        assert r.status == 400 and (await r.json())["field"] == "look_id"
        r = await client.post("/v1/scene/look", json={"booking_id": BOOKING, "epoch": 3, "look_id": "abc", "x": 1}, headers=auth)
        assert r.status == 400 and (await r.json())["field"] == "x"
        rig.presence = ABSENT
        r = await client.post("/v1/scene/look", json={"booking_id": BOOKING, "epoch": 3, "look_id": "abc"}, headers=auth)
        assert r.status == 200 and await r.json() == {"queued": False, "why": "no_face"}
        rig.presence = PRESENT
        rig.faces(1)
        r = await client.post("/v1/scene/look", json={"booking_id": BOOKING, "epoch": 3, "look_id": "abd"}, headers=auth)
        assert r.status == 200 and await r.json() == {"queued": True}
        r = await client.post("/v1/scene/keep", json={"booking_id": BOOKING, "epoch": 3, "note_id": "3-7"}, headers=auth)
        assert r.status == 200 and await r.json() == {"queued": False, "why": "gone"}
        r = await client.post("/v1/scene/keep", json={"booking_id": BOOKING, "epoch": 3, "note_id": "x-7"}, headers=auth)
        assert r.status == 400 and (await r.json())["field"] == "note_id"
        watcher.sockets[BOOKING] = _Socket(ws, SimpleNamespace(scene=None), 3)  # type: ignore[arg-type]
        r = await client.post("/v1/scene/keep", json={"booking_id": BOOKING, "epoch": 3, "note_id": "3-7"}, headers=auth)
        assert r.status == 200 and await r.json() == {"queued": False, "why": "off"}
    rig.close()


@aio
async def test_dispatcher_timeout_is_bounded() -> None:
    client = FakeSceneClient()
    client.gate = threading.Event()
    disp = SceneDispatcher(settings(timeout_s=1.0), client)
    got: list[NoteOutcome] = []
    disp.submit(SceneJob("periodic", np.zeros((36, 64, 3), dtype=np.uint8), got.append))
    await until(lambda: bool(got), timeout=5)
    assert got[0].word == "timeout"
    client.gate.set()
    disp.close()
