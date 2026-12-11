"""B3 units without media: clock alignment, transfers, the job registry, the vision-AI engine,
the evaluation capture, the R14 refusals, the live fallback for vision-AI rules, and scoring."""

from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path
from typing import Any

import aiohttp
import numpy as np
import pytest
from aiohttp import web
from fake_api import FakeApi, start

from r1_watch import align
from r1_watch.api_client import ApiClient, classify
from r1_watch.contracts import effective_rules
from r1_watch.engines.vlm import (
    PROMPT,
    FakeVisionClient,
    OpenAICompatClient,
    VlmBudget,
    VlmEngine,
    VlmError,
    VlmTrack,
    parse_verdict,
    verdict_sample,
)
from r1_watch.evalcap import EvalStore, folder_messages
from r1_watch.jobs import JobFailed, JobRegistry
from r1_watch.log import StructuredLogger
from r1_watch.outbox import FlagOutbox, Op
from r1_watch.testing import FakeImage, default_bind
from r1_watch.transfer import JobBudget, TransferError, download, plan_parts, url_allowed

T0 = 1_800_000_000_000
BOOKING = "11111111-2222-4333-8444-555555555555"
#: detection ids are UUIDs (contracts 3.3); the fake API refuses anything else (M10)
D1 = "d1d1d1d1-0000-4000-8000-000000000001"
D2 = "d2d2d2d2-0000-4000-8000-000000000002"
D3 = "d3d3d3d3-0000-4000-8000-000000000003"
D9 = "d9d9d9d9-0000-4000-8000-000000000009"
P1 = "a1a1a1a1-0000-4000-8000-000000000001"
P2 = "a2a2a2a2-0000-4000-8000-000000000002"


def run(coro: Any) -> Any:
    return asyncio.run(coro)


# ── align ──────────────────────────────────────────────────────────────────


def _pattern(seconds: float, seed: int = 3, rate: int = 16_000) -> np.ndarray:
    rng = np.random.default_rng(seed)
    out = []
    while sum(len(x) for x in out) < seconds * rate:
        n = int(rng.uniform(0.2, 1.5) * rate)
        out.append(rng.standard_normal(n).astype(np.float32) * (0.2 if len(out) % 2 == 0 else 0.002))
    return np.concatenate(out)[: int(seconds * rate)]


def test_measure_finds_a_known_offset_with_good_confidence() -> None:
    x = _pattern(120)
    ref = align.envelope(align.pcm_rows(T0, x))  # the live envelope on the absolute clock
    shift = int(3.21 * 16_000)
    other = align.envelope(align.pcm_rows(0, x[shift:]), start_ms=0)  # starts 3.21 s later
    got = align.measure(ref, other, nominal_ms=T0, max_lag_ms=60_000)
    assert got.confidence == "good" and abs(got.offset_ms - 3210) <= 20 and got.r > 0.9


def test_measure_says_none_for_unrelated_audio_and_low_for_short_overlap() -> None:
    a = align.envelope(align.pcm_rows(T0, _pattern(90, seed=1)))
    b = align.envelope(align.pcm_rows(0, _pattern(90, seed=2)), start_ms=0)
    assert align.measure(a, b, nominal_ms=T0, max_lag_ms=60_000).confidence in ("none", "low")
    assert align.measure(a, None, nominal_ms=T0, max_lag_ms=1000) == align.NONE
    short = align.envelope(align.pcm_rows(0, _pattern(10)), start_ms=0)
    assert align.measure(a, short, nominal_ms=T0, max_lag_ms=60_000).confidence == "none"  # under 20 s


def test_mix_is_a_power_sum_and_masks_missing_bins() -> None:
    a = align.envelope([(0, 320, 0.01)])
    b = align.envelope([(40, 320, 0.01)])
    m = align.mix([a, b])
    assert m is not None and m.start_ms == 0 and len(m.db) >= 3
    assert abs(m.db[0] - 10 * np.log10(0.01)) < 0.01


# ── transfer ───────────────────────────────────────────────────────────────


def test_plan_parts_are_equal_except_the_last() -> None:
    mib = 1024 * 1024
    assert plan_parts(12 * mib + 7, 5 * mib, 4) == [(1, 0, 5 * mib), (2, 5 * mib, 5 * mib), (3, 10 * mib, 2 * mib + 7)]
    for args, word in (
        ((10, 1024, 4), "part_size_invalid"),
        ((0, 5 * mib, 4), "output_empty"),
        ((30 * mib, 5 * mib, 2), "not_enough_part_urls"),
    ):
        with pytest.raises(TransferError) as exc:
            plan_parts(*args)
        assert exc.value.word == word


def test_urls_must_be_https_on_an_allowed_host() -> None:
    hosts = frozenset({"r2.example.com", "127.0.0.1"})
    assert url_allowed("https://r2.example.com/a?X-Amz=1", hosts)
    assert not url_allowed("http://r2.example.com/a", hosts)
    assert not url_allowed("https://evil.example.com/a", hosts)
    assert not url_allowed("https://user:pw@r2.example.com/a", hosts)
    assert url_allowed("http://127.0.0.1:9/a", hosts) and not url_allowed(None, hosts)


def test_download_caps_redirects_and_budget(tmp_path: Path) -> None:
    async def body() -> None:
        async def big(_r: web.Request) -> web.Response:
            return web.Response(body=b"x" * 3000)

        async def go(_r: web.Request) -> web.Response:
            return web.Response(status=307, headers={"Location": "/big"})

        async def empty(_r: web.Request) -> web.Response:
            return web.Response(body=b"")

        app = web.Application()
        app.router.add_get("/big", big)
        app.router.add_get("/go", go)
        app.router.add_get("/empty", empty)
        runner, url = await start(app)
        hosts = frozenset({"127.0.0.1"})
        from r1_watch.transfer import TransferLimits

        limits = TransferLimits(max_file_bytes=2000, min_free_bytes=0)
        async with aiohttp.ClientSession() as http:
            try:
                for path, word, budget in (
                    ("/big", "file_too_large", JobBudget()),
                    ("/go", "redirect_refused", JobBudget()),
                    ("/empty", "download_empty", JobBudget()),
                    ("/nope", "download_refused", JobBudget()),
                ):
                    with pytest.raises(TransferError) as exc:
                        await download(http, url + path, str(tmp_path / "f"), hosts, budget, limits)
                    assert exc.value.word == word and not (tmp_path / "f").exists()
                ok = TransferLimits(max_file_bytes=10_000, min_free_bytes=0)
                assert await download(http, url + "/big", str(tmp_path / "f"), hosts, JobBudget(), ok) == 3000
                with pytest.raises(TransferError) as exc:
                    await download(http, url + "/big", str(tmp_path / "g"), hosts, JobBudget(limit=1000), ok)
                assert exc.value.word == "job_too_large"
            finally:
                await runner.cleanup()

    run(body())


# ── jobs ───────────────────────────────────────────────────────────────────


def test_jobs_are_idempotent_one_at_a_time_and_bounded() -> None:
    async def body() -> None:
        reg = JobRegistry(StructuredLogger(stream=io.StringIO()))
        order: list[str] = []
        gate = asyncio.Event()

        async def slow(job: Any) -> dict[str, Any]:
            order.append(job.job_id + ":start")
            await gate.wait()
            return {"x": 1}

        async def fails(job: Any) -> dict[str, Any]:
            raise JobFailed("media_unusable")

        async def hangs(job: Any) -> dict[str, Any]:
            await asyncio.sleep(10)
            return {}

        a, out = reg.submit("a", "postcall", slow, 5)
        assert out == "created" and reg.busy
        again, out2 = reg.submit("a", "postcall", slow, 5)
        assert out2 == "existing" and again is a
        assert reg.submit("a", "compose", slow, 5) == (None, "conflict")
        b, _ = reg.submit("b", "postcall", fails, 5)
        c, _ = reg.submit("c", "compose", hangs, 0.05)
        await asyncio.sleep(0.05)
        assert order == ["a:start"] and b is not None and b.status == "queued"  # one at a time
        gate.set()
        for _ in range(100):
            if not reg.busy:
                break
            await asyncio.sleep(0.02)
        assert (a.status, a.result) == ("done", {"x": 1})
        assert (b.status, b.error) == ("failed", "media_unusable")
        assert c is not None and (c.status, c.error) == ("failed", "timeout") and c.cancel.is_set()
        assert reg.get("a", "postcall") is a and reg.get("a", "compose") is None

    run(body())


# ── R14 refusals (contracts v1.4) ───────────────────────────────────────────


def test_the_three_409_refusals_are_classified() -> None:
    for word in ("no_session", "no_recording", "unknown_job", "stale_epoch", "erased"):
        assert classify(409, {"error": word}).outcome == word
    assert classify(409, {"error": "other"}).outcome == "invalid"


async def _outbox(api: FakeApi, api_url: str, http: aiohttp.ClientSession) -> FlagOutbox:
    client = ApiClient(api_url, "s" * 40, http, backoff_s=(0.0,), sleep=lambda s: asyncio.sleep(0))
    box = FlagOutbox(client, frozenset({"127.0.0.1"}), StructuredLogger(stream=io.StringIO()), on_stale=lambda: None, drain_s=5)
    box.start()
    return box


def _flag(det: str, **over: Any) -> dict[str, Any]:
    body = {
        "booking_id": BOOKING,
        "epoch": 1,
        "origin": "live",
        "detection_id": det,
        "rule_id": "face_absent",
        "rule_version": "r1-integrity-v1",
        "engine": "pb",
        "participant_role": "candidate",
        "participant_id": 101,
        "started_at": "2026-12-14T09:30:05.123Z",
        "ended_at": None,
        "measured": {},
        "thresholds": {},
        "vlm_verdict": None,
    }
    body.update(over)
    return body


def test_no_session_holds_until_a_bind_knows_the_session_then_delivers() -> None:
    async def body() -> None:
        api = FakeApi("s" * 40, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")
        api.known.add(BOOKING)
        api.epochs[BOOKING] = 1
        api.no_session = {"/flags"}
        runner, url = await start(api.app())
        async with aiohttp.ClientSession() as http:
            try:
                box = await _outbox(api, url, http)
                box.put(Op("start", _flag(D1), detection_id=D1))
                for _ in range(100):
                    if box.no_session_held:
                        break
                    await asyncio.sleep(0.01)
                assert box.no_session_held == 1 and box.pending == 1 and D1 not in api.flags
                api.no_session = set()
                box.session_known()
                for _ in range(200):
                    if D1 in api.flags and box.pending == 0:
                        break
                    await asyncio.sleep(0.01)
                assert D1 in api.flags and box.pending == 0
                # a call that ends while still unbound drops what it holds
                api.no_session = {"/flags"}
                box.put(Op("start", _flag(D2), detection_id=D2))
                await asyncio.sleep(0.1)
                box.close()
                assert await box.wait_drained(5) and box.dropped >= 1 and D2 not in api.flags
            finally:
                await runner.cleanup()

    run(body())


def test_no_recording_drops_the_still_and_keeps_the_flag_and_unknown_job_stops() -> None:
    async def body() -> None:
        api = FakeApi("s" * 40, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")
        api.known.add(BOOKING)
        api.epochs[BOOKING] = 1
        api.no_recording = True
        runner, url = await start(api.app())
        api.base_url = url
        async with aiohttp.ClientSession() as http:
            try:
                box = await _outbox(api, url, http)
                box.put(Op("start", _flag(D1), detection_id=D1))
                box.put(
                    Op(
                        "still",
                        {"booking_id": BOOKING, "epoch": 1, "detection_id": D1},
                        detection_id=D1,
                        n=1,
                        jpeg=b"\xff\xd8x\xff\xd9",
                    )
                )
                box.put(
                    Op(
                        "end",
                        {"booking_id": BOOKING, "epoch": 1, "detection_id": D1, "ended_at": "2026-12-14T09:31:05.123Z", "measured": {}},
                        detection_id=D1,
                    )
                )
                box.close()
                assert await box.wait_drained(5)
                assert D1 in api.flags and len(api.ends) == 1 and box.stills_failed == 1 and not api.stills
                # a post-call flag of a job the API does not know
                box2 = await _outbox(api, url, http)
                box2.put(
                    Op("start", _flag(P1, origin="post_call", epoch=0, job_id="5a5a5a5a-1111-4222-8333-444444444444"), detection_id=P1)
                )
                box2.put(
                    Op("start", _flag(P2, origin="post_call", epoch=0, job_id="5a5a5a5a-1111-4222-8333-444444444444"), detection_id=P2)
                )
                box2.close()
                await box2.wait_drained(5)
                assert box2.unknown_job and P1 not in api.flags and P2 not in api.flags
                assert [p for p, b in api.requests if p == "/flags" and b["detection_id"] in (P1, P2)] == ["/flags"]  # stopped at once
            finally:
                await runner.cleanup()

    run(body())


# ── the vision-AI engine ───────────────────────────────────────────────────


GOOD = json.dumps({"faces_visible": 2, "candidate_face_visible": True, "head": "left", "eyes": "away", "second_person": True})


def test_verdicts_are_parsed_strictly() -> None:
    assert parse_verdict(GOOD)["head"] == "left"
    for bad in (
        "```json\n" + GOOD + "\n```",
        GOOD[:-1] + ',"extra":1}',
        GOOD.replace('"left"', '"sideways"'),
        GOOD.replace("2,", "true,", 1),
        GOOD.replace("true", '"yes"', 1),
        "I think there are two faces",
        "[]",
    ):
        assert parse_verdict(bad) is None, bad


class _Resp:
    def __init__(self, body: bytes, status: int = 200) -> None:
        self._body, self.status = body, status

    def read(self, n: int) -> bytes:
        return self._body

    def __enter__(self) -> _Resp:
        return self

    def __exit__(self, *a: Any) -> None:
        return None


class _Opener:
    """Stands in for urllib's opener: no network; records the request."""

    def __init__(self, answer: Any) -> None:
        self.answer = answer
        self.requests: list[Any] = []

    def open(self, request: Any, timeout: float) -> Any:
        self.requests.append((request, timeout))
        if isinstance(self.answer, Exception):
            raise self.answer
        return _Resp(self.answer)


def test_gemini_client_speaks_the_openai_compatible_style_without_leaking_the_key() -> None:
    reply = {"choices": [{"message": {"content": GOOD}}], "usage": {"prompt_tokens": 310, "completion_tokens": 40}}
    opener = _Opener(json.dumps(reply).encode())
    key = "k" * 39
    client = OpenAICompatClient("https://generativelanguage.googleapis.com/v1beta/openai/", key, "gemini-3.1-flash-lite", opener=opener)
    answer = client.complete(PROMPT, [b"\xff\xd8jpeg"], timeout_s=7.0, max_tokens=120)
    assert (answer.text, answer.tokens_in, answer.tokens_out) == (GOOD, 310, 40)
    request, timeout = opener.requests[0]
    assert request.full_url == "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions" and timeout == 7.0
    body = json.loads(request.data)
    assert body["model"] == "gemini-3.1-flash-lite" and body["temperature"] == 0 and body["response_format"] == {"type": "json_object"}
    assert body["messages"][0]["content"][1]["image_url"]["url"].startswith("data:image/jpeg;base64,")
    assert request.get_header("Authorization") == "Bearer " + key and key not in repr(client)
    import urllib.error

    for exc, word in (
        (TimeoutError(), "timeout"),
        (urllib.error.HTTPError("u", 429, "x", {}, None), "rate_limited"),
        (urllib.error.HTTPError("u", 403, "x", {}, None), "refused"),
    ):
        with pytest.raises(VlmError) as err:
            OpenAICompatClient("https://h/", key, "m", opener=_Opener(exc)).complete(PROMPT, [b"j"], timeout_s=1, max_tokens=1)
        assert err.value.word == word and key not in str(err.value)
    with pytest.raises(VlmError):
        OpenAICompatClient("https://h/", "", "m")


def test_engine_budget_counters_retry_and_not_configured() -> None:
    off = VlmEngine(None)
    assert not off.configured and off.judge([b"j"], VlmBudget()) is None and off.counters.not_configured == 1
    assert off.confirm("face_absent", [b"j"], VlmBudget()) == {"status": "not_configured"} and off.counters.fallbacks == 1
    client = FakeVisionClient(lambda j: GOOD)
    engine = VlmEngine(client, sleep=lambda s: None)
    client.fail_next = [VlmError("server_error")]
    budget = VlmBudget(max_calls=3)
    assert engine.judge([b"j"], budget)["faces_visible"] == 2  # one retry after a server error
    assert engine.judge([b"j"], budget) is not None and engine.judge([b"j"], budget) is None  # the cap
    c = engine.counters
    assert (c.calls, c.failures, c.budget_skips, c.tokens_in, c.tokens_out) == (3, 1, 1, 600, 60)
    bad = VlmEngine(FakeVisionClient(lambda j: "two faces"))
    assert bad.judge([b"j"], VlmBudget()) is None and bad.counters.parse_errors == 1
    verdict = VlmEngine(FakeVisionClient(lambda j: GOOD)).confirm("faces_multiple", [b"a", b"b", b"c"], VlmBudget())
    assert verdict == {"status": "ok", "agree": True, "frames": 3, "frames_ok": 3, "frames_agree": 3, "faces_visible_max": 2}
    assert VlmEngine(FakeVisionClient(lambda j: GOOD)).confirm("speech_without_lip_movement", [b"a"], VlmBudget()) == {
        "status": "unsupported"
    }


def test_verdicts_run_through_the_same_rule_state_machines() -> None:
    from r1_watch.media import DecodedFrame

    absent = json.dumps({"faces_visible": 0, "candidate_face_visible": False, "head": "camera", "eyes": "camera", "second_person": False})
    present = json.dumps({"faces_visible": 1, "candidate_face_visible": True, "head": "camera", "eyes": "screen", "second_person": False})
    state = {"answer": present}
    engine = VlmEngine(FakeVisionClient(lambda j: state["answer"]))
    rules = {k: v for k, v in effective_rules({}).items() if k in ("face_absent", "faces_multiple")}
    track = VlmTrack(engine, rules, 101, lambda: "det")
    events = []
    for i in range(0, 40):
        t = T0 + i * 1000
        state["answer"] = absent if 10 <= i < 25 else present
        frame = DecodedFrame(t, 64, 36, True, FakeImage(64, 36, []))
        events += track.on_frame(frame)
        events += track.tick(t)
    kinds = [(e.kind, e.episode.rule_id) for e in events]
    assert kinds == [("start", "face_absent"), ("end", "face_absent")]
    assert events[0].episode.started_ms == T0 + 10_000 and engine.counters.calls == 20  # one frame every 2 s
    s = verdict_sample(parse_verdict(GOOD), T0, 640, 360)
    assert len(s.faces) == 2 and s.faces[0].yaw == -45.0 and s.faces[0].eye_h == 0.5


def test_live_pipeline_runs_vision_ai_rules_purpose_built_and_counts_them() -> None:
    from r1_watch.pipeline import CallPipeline, PipelineDeps
    from r1_watch.testing import fake_vad

    rules = {
        "face_absent": {
            "enabled": True,
            "engine": "vlm",
            "action": "record",
            "thresholds": {"absent_s": 5, "min_frame_coverage": 0.7, "absent_ratio": 0.9},
        }
    }
    bind = default_bind(rules=rules)
    pipe = CallPipeline(bind, PipelineDeps(vad=fake_vad()), lambda o: None)
    assert pipe._rule("face_absent") is not None and pipe.vlm_live_fallbacks == 1


# ── evaluation capture ─────────────────────────────────────────────────────


def test_eval_capture_only_for_staff_trials_with_caps_and_a_30_day_sweeper(tmp_path: Path) -> None:
    import dataclasses

    from r1_watch.media import DecodedFrame

    now = [1_800_000_000.0]
    store = EvalStore(
        str(tmp_path / "eval"),
        call_bytes=4000,
        total_bytes=10_000,
        days=30,
        min_free_bytes=0,
        wall=lambda: now[0],
        encode=lambda f: b"\xff\xd8" + b"j" * 500,
    )
    bind = default_bind()
    assert store.open(bind) is None  # a real candidate's call: nothing
    staff = dataclasses.replace(bind, capture=True)
    writer = store.open(staff)
    assert writer is not None
    writer.event("participant_events.join", 101, False, False, T0)
    writer.audio("p101", T0, b"\x01\x00" * 160)
    writer.audio("bot", T0 + 10, b"\x02\x00" * 160)
    for i in range(10):
        writer.frame(101, DecodedFrame(T0 + i * 500, 64, 36, True, FakeImage(64, 36, [])))
    assert writer.capped and writer.frames < 10 and writer.bytes <= 4000  # the per-call cap stopped it
    writer.close()
    folder = Path(writer.path)
    assert bind.booking_id not in folder.name and json.loads((folder / "bind.json").read_text())["capture"] is True
    msgs = list(folder_messages(str(folder), bind.recall_bot_id))
    events = [m["event"] for m in msgs]
    assert events[0] == "participant_events.join" and events.count("audio_separate_raw.data") == 2
    assert events.count("video_separate_h264.data") == writer.frames
    times = [m["data"]["data"]["timestamp"]["absolute"] for m in msgs]
    assert times == sorted(times)
    now[0] += 29 * 86400
    assert store.sweep() == 0
    now[0] += 2 * 86400
    assert store.sweep() == 1 and not folder.exists()


def _eval_store(tmp_path: Path) -> EvalStore:
    return EvalStore(
        str(tmp_path / "eval"), call_bytes=1_000_000, total_bytes=10_000_000, min_free_bytes=0, encode=lambda f: b"\xff\xd8" + b"j" * 500
    )


def test_eval_bind_json_keeps_no_id_in_clear_and_the_replay_still_reads_it(tmp_path: Path) -> None:
    """Review LOW (B5): ``bind.json`` wrote the booking, bot, attempt and round ids in clear. Now the
    booking is its hash (the folder name's), the others placeholders; the replay reads it back."""
    import dataclasses
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
    from replay import load_messages

    from r1_watch.evalcap import PLACEHOLDER_BOT_ID
    from r1_watch.media import DecodedFrame

    session, round_id = "5e551011-aaaa-4bbb-8ccc-000000000001", "70a1d000-aaaa-4bbb-8ccc-000000000002"
    bind = dataclasses.replace(default_bind(), capture=True, session_id=session, round_id=round_id)
    store = _eval_store(tmp_path)
    writer = store.open(bind)
    assert writer is not None
    writer.event("participant_events.join", 101, False, False, T0)
    writer.frame(101, DecodedFrame(T0 + 500, 64, 36, True, FakeImage(64, 36, [])))
    writer.close()
    folder = Path(writer.path)
    text = (folder / "bind.json").read_text(encoding="utf-8")
    for value in (bind.booking_id, bind.recall_bot_id, session, round_id):
        assert value not in text
    body = json.loads(text)
    assert body["booking_key"] == EvalStore.booking_key(bind.booking_id) and body["booking_key"] in folder.name
    msgs, again, jpeg = load_messages(folder)
    msgs = list(msgs)
    assert jpeg and again.recall_bot_id == PLACEHOLDER_BOT_ID and again.capture is True
    values = lambda rules: {k: (v.enabled, v.engine, v.action, dict(v.thresholds)) for k, v in rules.items()}  # noqa: E731
    assert values(again.rules) == values(bind.rules) and again.bot_participant_id == bind.bot_participant_id
    assert all(m["data"]["bot"]["id"] == PLACEHOLDER_BOT_ID for m in msgs) and len(msgs) == 2


def test_eval_erase_during_a_frame_write_never_leaves_a_folder_behind(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Review LOW (B5): a writer past its erased check could recreate the folder an erase had just
    deleted. Now the check, the folder and the write share one lock with the erase. The erase is
    started at the worst moment (the writer between its check and its first folder) and must wait."""
    import dataclasses
    import os
    import threading

    from r1_watch import evalcap
    from r1_watch.media import DecodedFrame

    bind = dataclasses.replace(default_bind(), capture=True)
    store = _eval_store(tmp_path)
    writer = store.open(bind)
    assert writer is not None
    real = os.makedirs
    erased: list[int] = []
    finished = threading.Event()
    eraser: list[threading.Thread] = []

    def erase() -> None:
        erased.append(store.erase(bind.booking_id))
        finished.set()

    def makedirs(path: Any, *a: Any, **k: Any) -> None:
        if "frames" in str(path) and not eraser:
            eraser.append(threading.Thread(target=erase))
            eraser[0].start()
            # before the fix the erase finished here and the write below brought the folder back
            assert not finished.wait(0.5)
        real(path, *a, **k)

    monkeypatch.setattr(evalcap.os, "makedirs", makedirs)
    writer.frame(101, DecodedFrame(T0, 64, 36, True, FakeImage(64, 36, [])))
    eraser[0].join(5)
    monkeypatch.setattr(evalcap.os, "makedirs", real)
    assert erased == [1] and not os.path.exists(writer.path)
    assert writer.closed and store.open(bind) is None  # erased stays erased
    writer.frame(101, DecodedFrame(T0 + 500, 64, 36, True, FakeImage(64, 36, [])))
    writer.audio("p101", T0, b"\x01\x00" * 160)
    assert not os.path.exists(writer.path)


def test_eval_erase_closes_the_writers_open_audio_files_first(tmp_path: Path) -> None:
    """An erase while the call is still writing audio: the writer's open files are closed first (an
    open file cannot be deleted on every system), the folder goes, and nothing writes again."""
    import dataclasses
    import os

    bind = dataclasses.replace(default_bind(), capture=True)
    store = _eval_store(tmp_path)
    writer = store.open(bind)
    assert writer is not None
    writer.audio("p101", T0, b"\x01\x00" * 160)
    writer.audio("bot", T0 + 10, b"\x02\x00" * 160)
    assert store.erase(bind.booking_id) == 1
    assert writer.closed and not os.path.exists(writer.path) and os.listdir(store.root) == []
    writer.audio("p101", T0 + 20, b"\x01\x00" * 160)
    writer.event("participant_events.leave", 101, False, False, T0 + 30)
    assert os.listdir(store.root) == []


def test_eval_erase_deletes_outside_the_store_lock_so_other_calls_keep_writing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Review (B6): the delete of up to 1.5 GB ran under the store-wide I/O lock, so every other call's
    analysis thread blocked on its next write. Now the folder is renamed to a tombstone under the lock
    and deleted after it is released: ANOTHER booking's write completes while the delete is held."""
    import dataclasses
    import os
    import shutil
    import threading

    from r1_watch import evalcap
    from r1_watch.media import DecodedFrame

    store = _eval_store(tmp_path)
    erased = dataclasses.replace(default_bind(), capture=True)
    other = dataclasses.replace(default_bind(booking_id="22222222-3333-4444-8555-666666666666"), capture=True)
    gone = store.open(erased)
    keep = store.open(other)
    assert gone is not None and keep is not None
    gone.audio("p101", T0, b"\x01\x00" * 160)
    gone_path = gone.path
    real = shutil.rmtree
    deleting, release = threading.Event(), threading.Event()

    def slow_rmtree(path: Any, *a: Any, **k: Any) -> None:
        deleting.set()
        assert release.wait(10), "the test never released the delete"
        real(path, *a, **k)

    monkeypatch.setattr(evalcap.shutil, "rmtree", slow_rmtree)
    result: list[int] = []
    eraser = threading.Thread(target=lambda: result.append(store.erase(erased.booking_id)))
    eraser.start()
    try:
        assert deleting.wait(10)
        # the erased folder is already out of place (a tombstone), and nothing can bring it back
        assert not os.path.exists(gone_path) and store.open(erased) is None
        gone.audio("p101", T0 + 20, b"\x01\x00" * 160)
        assert not os.path.exists(gone_path)
        done = threading.Event()
        writer = threading.Thread(target=lambda: (keep.frame(101, DecodedFrame(T0, 64, 36, True, FakeImage(64, 36, []))), done.set()))
        writer.start()
        assert done.wait(5), "another booking's write waited for the erase's delete"
        assert keep.frames == 1
    finally:
        release.set()
        eraser.join(10)
    monkeypatch.setattr(evalcap.shutil, "rmtree", real)
    assert result == [1] and not os.path.exists(gone_path)
    assert sorted(os.listdir(store.root)) == [os.path.basename(keep.path)]  # no tombstone left


def test_eval_a_leftover_tombstone_is_swept_and_never_counted_or_replayed(tmp_path: Path) -> None:
    """A crash between the rename and the delete leaves a tombstone: the sweeper removes it at start and
    on idle ticks whatever its age, the size accounting never counts it, and the replay refuses it."""
    import os
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
    from replay import load_messages

    from r1_watch.evalcap import TOMBSTONE_PREFIX

    root = tmp_path / "eval"
    stone = root / (TOMBSTONE_PREFIX + "0123456789abcdef")
    (stone / "frames" / "p101").mkdir(parents=True)
    (stone / "frames" / "p101" / "1800000000000.jpg").write_bytes(b"\xff\xd8" + b"j" * 5000)
    (stone / "meta.json").write_text('{"created_s": 4102444800, "staff_trial": true}', encoding="utf-8")  # not old
    store = _eval_store(tmp_path)
    assert store._used == 0  # noqa: SLF001 - a tombstone is not a call's folder
    with pytest.raises(SystemExit):
        load_messages(stone)
    assert store.sweep() == 1 and not stone.exists() and os.listdir(root) == []


def test_eval_erase_falls_back_to_deleting_under_the_lock_when_the_rename_fails(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Windows refuses to rename a folder while a file in it is open (another process): the erase then
    deletes in place under the lock, as before."""
    import dataclasses
    import os

    from r1_watch import evalcap

    store = _eval_store(tmp_path)
    bind = dataclasses.replace(default_bind(), capture=True)
    writer = store.open(bind)
    assert writer is not None
    writer.audio("p101", T0, b"\x01\x00" * 160)

    def refuse(*_a: Any, **_k: Any) -> None:
        raise PermissionError("in use")

    monkeypatch.setattr(evalcap.os, "rename", refuse)
    assert store.erase(bind.booking_id) == 1
    assert not os.path.exists(writer.path) and os.listdir(store.root) == []
    assert store.open(bind) is None


# ── scoring ────────────────────────────────────────────────────────────────


def test_wilson_interval_and_percentiles() -> None:
    import score

    assert score.wilson(0, 0) == (None, None)
    lo, hi = score.wilson(19, 20)
    assert lo == pytest.approx(0.7639, abs=1e-3) and hi == pytest.approx(0.9911, abs=1e-3)
    assert score.percentile([1, 2, 3, 4], 0.5) == 2.5 and score.percentile([], 0.95) is None


def test_evaluate_rates_subgroups_and_the_comparison_table() -> None:
    import score

    labels = [
        {"call_id": "c1", "rule_id": "face_absent", "started_ms": 10_000, "ended_ms": 30_000},
        {"call_id": "c2", "rule_id": "face_absent", "started_ms": 50_000, "ended_ms": 60_000},
    ]
    meta = {
        "c1": {"call_id": "c1", "duration_s": "1200", "glasses": "yes"},
        "c2": {"call_id": "c2", "duration_s": "1200", "glasses": "no"},
        "c3": {"call_id": "c3", "duration_s": "1800", "honest": "true", "glasses": "no"},
    }
    pb = {
        "c1": [{"rule_id": "face_absent", "started_ms": 14_000, "ended_ms": 30_000}],
        "c2": [],
        "c3": [{"rule_id": "face_absent", "started_ms": 1_000, "ended_ms": 9_000}],
    }
    vlm = {
        "c1": [{"rule_id": "face_absent", "started_ms": 18_000, "ended_ms": 30_000}],
        "c2": [{"rule_id": "face_absent", "started_ms": 52_000}],
        "c3": [],
    }
    a = score.evaluate(pb, labels, meta)["rules"]["face_absent"]
    assert (a["hits"], a["misses"], a["false_flags"], a["recall"]) == (1, 1, 1, 0.5)
    assert a["honest_hours"] == pytest.approx((1200 - 20 + 1200 - 10 + 1800) / 3600, abs=1e-3)
    assert a["false_per_honest_interview"] == 1.0 and a["delay_p50_s"] == 4.0
    assert a["subgroups"]["glasses=no"]["false_flags"] == 1 and a["subgroups"]["glasses=yes"]["recall"] == 1.0
    assert a["false_rate_ratio_max"] is not None and a["false_rate_ratio_max"] > 1
    reports = {"pb": score.evaluate(pb, labels, meta), "vlm": score.evaluate(vlm, labels, meta)}
    table = score.compare_table(reports)
    assert "| face_absent | 0.5 [" in table and "vlm: recall" in table and table.count("\n") == 2
