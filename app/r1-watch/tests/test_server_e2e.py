"""End to end: fake Recall client -> real watcher server -> fake API (strict about the wire).

Covers the routes of contracts 4, sign-in rejection, bind, a face-absent episode (start, stills,
end), the map write, health at close, delivery retries, the epoch fence on one machine and across
two, capacity, and that no log line carries an id or a URL.
"""

from __future__ import annotations

import asyncio
import contextlib
import io
import time
from collections.abc import AsyncIterator, Callable
from dataclasses import replace
from typing import Any

import aiohttp
import pytest
from conftest import INBOUND_SECRET, SERVICE_SECRET, TEST_SECRET
from fake_api import FakeApi, default_rules_json, start
from fake_recall import signed_headers, stream, synthetic_call

from r1_watch.config import load_settings
from r1_watch.contracts import RULE_DEFAULTS
from r1_watch.engines import AnalysisPool, EngineSet
from r1_watch.log import StructuredLogger
from r1_watch.pipeline import PipelineDeps
from r1_watch.server import Watcher
from r1_watch.testing import (
    FakeCropper,
    FakeDecoder,
    FakeFaceAnalyser,
    FakeFaceEmbedder,
    FakeStillEncoder,
    FakeVoiceEmbedder,
    fake_vad,
)

BOOKING = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
BOOKING_2 = "1b2c3d4e-5f60-4b7c-8d9e-0f1a2b3c4d5e"
BOT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
AUTH = {"Authorization": f"Bearer {INBOUND_SECRET}"}


def fake_engines() -> EngineSet:
    engines = EngineSet()
    engines.vad = fake_vad()
    engines.face_pool = AnalysisPool([FakeFaceAnalyser()])
    engines.pb_face_ready = engines.pb_vad_ready = True
    engines.face_embedder, engines.face_cropper = FakeFaceEmbedder(), FakeCropper()
    engines.voice_embedder, engines.voice_engine = FakeVoiceEmbedder(), "ecapa"
    engines.pb_identity_face_ready = engines.pb_identity_voice_ready = True
    return engines


def deps_factory(engines: EngineSet) -> Callable[[Any], PipelineDeps]:
    def make(bind: Any) -> PipelineDeps:
        return PipelineDeps(
            vad=engines.vad,  # type: ignore[arg-type]
            face_pool=engines.face_pool,
            decoder_factory=FakeDecoder if bind.video else None,
            still_encoder=FakeStillEncoder(),
            analysis_timeout_s=1.0,
            voice_embedder=engines.voice_embedder,
            face_embedder=engines.face_embedder if bind.video else None,
            face_cropper=engines.face_cropper if bind.video else None,
            voice_engine_word=engines.voice_engine,
        )

    return make


class World:
    def __init__(self) -> None:
        self.api = FakeApi(SERVICE_SECRET, BOT)
        self.api.known |= {BOOKING, BOOKING_2}
        self.watchers: list[tuple[Watcher, str, io.StringIO]] = []
        self.runners: list[Any] = []
        self.http: aiohttp.ClientSession | None = None

    async def add_watcher(self, capture: Any = None, **over: Any) -> tuple[Watcher, str, io.StringIO]:
        env = {
            "RECALL_WEBHOOK_SECRET": TEST_SECRET,
            "R1_INTEGRITY_SERVICE_SECRET": SERVICE_SECRET,
            "R1_WATCH_INBOUND_SECRET": INBOUND_SECRET,
            "R1_WATCH_API_URL": self.api_url,
            "R1_WATCH_ALLOWED_HOSTS": "127.0.0.1",
            "R1_WATCH_BUILD": "test-build",
        }
        settings = replace(load_settings(env), **over)
        buf = io.StringIO()
        engines = fake_engines()
        watcher = Watcher(settings, engines, deps_factory(engines), StructuredLogger(stream=buf), capture=capture)
        runner, url = await start(watcher.build_app())
        self.runners.append(runner)
        entry = (watcher, url, buf)
        self.watchers.append(entry)
        return entry


@contextlib.asynccontextmanager
async def world() -> AsyncIterator[World]:
    w = World()
    api_runner, w.api_url = await start(w.api.app())  # type: ignore[attr-defined]
    w.api.base_url = w.api_url  # type: ignore[attr-defined]
    w.http = aiohttp.ClientSession()
    try:
        yield w
        # M10: whatever the test did, the watcher never sent a request that breaks contracts v1.5
        assert w.api.contract_errors == [] and w.api.unknown_field_errors == 0, w.api.contract_errors
    finally:
        await w.http.close()
        for runner in reversed(w.runners):
            await runner.cleanup()
        await api_runner.cleanup()


async def until(cond: Callable[[], bool], timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while not cond():
        if time.monotonic() > deadline:
            raise AssertionError("condition not met in time")
        await asyncio.sleep(0.02)


def run(coro: Any) -> Any:
    return asyncio.run(coro)


def ws_url(base: str, booking: str = BOOKING) -> str:
    return base.replace("http://", "ws://") + f"/v1/recall/{booking}/"


# ── routes ─────────────────────────────────────────────────────────────────


def test_control_routes_follow_the_contract() -> None:
    async def body() -> None:
        async with world() as w:
            _watcher, url, _log = await w.add_watcher()
            assert w.http is not None
            async with w.http.get(url + "/healthz") as r:
                assert r.status == 200 and await r.text() == "ok"
            async with w.http.get(url + "/v1/ready") as r:
                assert r.status == 401 and await r.read() == b""
            async with w.http.get(url + "/v1/ready", headers={"Authorization": "Bearer wrong" + "x" * 40}) as r:
                assert r.status == 401
            async with w.http.get(url + "/v1/ready", headers=AUTH) as r:
                assert await r.json() == {
                    "ready": True,
                    "version": "test-build",
                    "machine": "local",
                    "engines": {"pb_face": True, "pb_vad": True, "pb_identity_face": True, "pb_identity_voice": True},
                }
            async with w.http.post(url + "/v1/wake", json={}, headers=AUTH) as r:
                assert r.status == 202 and await r.json() == {"waking": True}
            for method, path in (("POST", "/v1/postcall"), ("GET", "/v1/postcall/x"), ("POST", "/v1/compose"), ("GET", "/v1/compose/x")):
                async with w.http.request(method, url + path, json={}, headers=AUTH) as r:
                    if method == "POST":  # B3: built; an empty body names the first missing field
                        assert r.status == 400 and await r.json() == {"error": "invalid_request", "field": "job_id"}
                    else:
                        assert r.status == 404 and await r.json() == {"error": "not_found"}
                async with w.http.request(method, url + path, json={}) as r:
                    assert r.status == 401
            async with w.http.post(url + "/v1/capture/delete", json={"booking_id": BOOKING}, headers=AUTH) as r:
                assert await r.json() == {"deleted": True}
            async with w.http.post(url + "/v1/capture/delete", json={"booking_id": BOOKING, "x": 1}, headers=AUTH) as r:
                assert r.status == 400 and await r.json() == {"error": "invalid_request", "field": "x"}
            async with w.http.post(url + "/v1/capture/delete", json={"booking_id": BOOKING.upper()}, headers=AUTH) as r:
                assert r.status == 400
            async with w.http.get(url + "/nope") as r:
                assert r.status == 404 and await r.json() == {"error": "not_found"}

    run(body())


# ── sign-in ────────────────────────────────────────────────────────────────


def test_websocket_sign_in_is_refused_before_anything_else() -> None:
    async def body() -> None:
        async with world() as w:
            watcher, url, log = await w.add_watcher()
            assert w.http is not None

            async def status(headers: dict[str, str], booking: str = BOOKING) -> int:
                try:
                    async with w.http.ws_connect(ws_url(url, booking), headers=headers):  # type: ignore[union-attr]
                        return 101
                except aiohttp.WSServerHandshakeError as err:
                    return err.status

            other = "whsec_" + __import__("base64").b64encode(b"q" * 32).decode()
            assert await status({}) == 401
            assert await status(signed_headers(other)) == 401
            assert await status(signed_headers(TEST_SECRET, now_s=int(time.time()) - 301)) == 401
            assert await status(signed_headers(TEST_SECRET), BOOKING.upper()) == 404
            assert w.api.paths() == []  # nothing reached the API: no bind, no epoch spent
            # ten failures from one source block it, even with a good signature
            for _ in range(10):
                await status({})
            assert await status(signed_headers(TEST_SECRET)) == 429
            assert '"reason":"missing_headers"' in log.getvalue()

    run(body())


def test_unknown_booking_is_404_and_api_trouble_is_503() -> None:
    async def body() -> None:
        async with world() as w:
            _watcher, url, _log = await w.add_watcher()
            assert w.http is not None
            w.api.known.discard(BOOKING)
            with pytest.raises(aiohttp.WSServerHandshakeError) as err:
                async with w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET)):
                    pass
            assert err.value.status == 404
            w.api.known.add(BOOKING)
            w.api.fail["/bind"] = 3
            with pytest.raises(aiohttp.WSServerHandshakeError) as err:
                async with w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET)):
                    pass
            assert err.value.status == 503

    run(body())


# ── a whole call ───────────────────────────────────────────────────────────


def test_a_call_with_a_face_absence_reaches_the_api_exactly_as_contracted() -> None:
    async def body() -> None:
        async with world() as w:
            watcher, url, log = await w.add_watcher()
            w.api.fail["/flags"] = 2  # the first two attempts fail: delivered once anyway
            t0 = int(time.time() * 1000)
            msgs = list(synthetic_call(BOT, t0, seconds=60, absent=(20, 32)))
            sent = await stream(ws_url(url), signed_headers(TEST_SECRET), msgs)
            assert sent == len(msgs)
            await until(lambda: any(h["status"] == "ended" for h in w.api.health))
            await until(lambda: len(w.api.still_done) == 3 and len(w.api.ends) == 1, timeout=15)

            assert w.api.unknown_field_errors == 0
            assert [b["new_socket"] for p, b in w.api.requests if p == "/bind"] == [True]
            assert w.api.maps == [
                {
                    "booking_id": BOOKING,
                    "epoch": 1,
                    "participant_id": 101,
                    "role": "candidate",
                    "decided_by": "rule",
                    "at": w.api.maps[0]["at"],
                }
            ]

            assert len(w.api.flags) == 1 and w.api.flag_posts == 1
            flag = next(iter(w.api.flags.values()))
            assert set(flag) - {"flag_id"} == {
                "booking_id",
                "epoch",
                "origin",
                "detection_id",
                "rule_id",
                "rule_version",
                "engine",
                "participant_role",
                "participant_id",
                "started_at",
                "ended_at",
                "measured",
                "thresholds",
                "vlm_verdict",
            }
            assert (flag["origin"], flag["rule_id"], flag["rule_version"], flag["engine"]) == (
                "live",
                "face_absent",
                "r1-integrity-v1",
                "pb",
            )
            assert (flag["participant_role"], flag["participant_id"], flag["ended_at"], flag["vlm_verdict"]) == (
                "candidate",
                101,
                None,
                None,
            )
            assert flag["thresholds"] == default_rules_json()["face_absent"]["thresholds"]
            assert flag["started_at"].endswith("Z") and len(flag["started_at"]) == 24
            assert all(isinstance(v, (int, float, bool)) or (isinstance(v, str) and v.isidentifier()) for v in flag["measured"].values())

            end = w.api.ends[0]
            assert set(end) == {"booking_id", "epoch", "detection_id", "ended_at", "measured"}
            assert end["detection_id"] == flag["detection_id"] and end["measured"]["ended_by"] == "face_back"
            assert sorted(n for _d, n in w.api.still_done) == [1, 2, 3]
            assert all(d == flag["detection_id"] for d, _n in w.api.stills)

            final = [h for h in w.api.health if h["status"] == "ended"][-1]
            assert set(final) <= set(__import__("fake_api").ALLOWED_FIELDS["/health"])
            assert final["connects"] == 1 and final["frames_decoded"] > 400 and final["cam_src_height_max"] == 720
            assert final["face_enrol"] in ("done", "insufficient") and final["voice_enrol"] in ("done", "insufficient")
            assert final["prewake"] == "none"
            assert all(
                isinstance(v, int) and v >= 0
                for k, v in final.items()
                if k not in ("booking_id", "status", "face_enrol", "voice_enrol", "prewake")
            )

            text = log.getvalue()
            for secret_or_id in (BOOKING, BOT, flag["detection_id"], "127.0.0.1", "http", SERVICE_SECRET, INBOUND_SECRET):
                assert secret_or_id not in text
            assert '"event":"r1_watch_bound"' in text and '"event":"r1_watch_ended"' in text
            await until(lambda: not watcher.busy)

    run(body())


# ── epoch fence ────────────────────────────────────────────────────────────


def test_epoch_fence_across_two_machines_closes_the_stale_socket() -> None:
    async def body() -> None:
        async with world() as w:
            _w1, url1, log1 = await w.add_watcher(health_every_s=0.2)
            _w2, url2, _log2 = await w.add_watcher(health_every_s=0.2)
            assert w.http is not None
            a = await w.http.ws_connect(ws_url(url1), headers=signed_headers(TEST_SECRET))
            await until(lambda: w.api.epochs.get(BOOKING) == 1)
            b = await w.http.ws_connect(ws_url(url2), headers=signed_headers(TEST_SECRET))
            await until(lambda: w.api.epochs.get(BOOKING) == 2)
            msg = await asyncio.wait_for(a.receive(), timeout=5)
            assert msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSING)
            assert a.close_code == 4002
            assert not b.closed
            assert '"event":"r1_watch_epoch_superseded"' in log1.getvalue()
            # the stale machine never writes health for the booking again
            stale_writes = [h for h in w.api.health if h["epoch"] == 1 and h["status"] in ("ended", "lost")]
            assert stale_writes == []
            await b.close()

    run(body())


def test_a_second_socket_for_the_same_booking_on_one_machine_supersedes_the_first() -> None:
    async def body() -> None:
        async with world() as w:
            watcher, url, _log = await w.add_watcher()
            assert w.http is not None
            a = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
            b = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
            msg = await asyncio.wait_for(a.receive(), timeout=5)
            assert msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED) and a.close_code == 4001
            await until(lambda: len(watcher.sockets) == 1 and watcher.sockets[BOOKING].epoch == 2)
            await b.close()

    run(body())


def test_capacity_is_enforced() -> None:
    async def body() -> None:
        async with world() as w:
            _watcher, url, log = await w.add_watcher(max_sockets=1)
            assert w.http is not None
            a = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
            with pytest.raises(aiohttp.WSServerHandshakeError) as err:
                async with w.http.ws_connect(ws_url(url, BOOKING_2), headers=signed_headers(TEST_SECRET)):
                    pass
            assert err.value.status == 503 and "r1_watch_capacity_full" in log.getvalue()
            await a.close()

    run(body())


def test_oversized_messages_close_the_socket() -> None:
    async def body() -> None:
        async with world() as w:
            _watcher, url, _log = await w.add_watcher(max_message_bytes=1024)
            assert w.http is not None
            a = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
            await a.send_str("x" * 4096)
            msg = await asyncio.wait_for(a.receive(), timeout=5)
            assert msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED) and a.close_code == 1009
            await until(lambda: any(h["status"] == "lost" for h in w.api.health))

    run(body())


def test_idle_exit_waits_for_an_empty_live_list() -> None:
    async def body() -> None:
        async with world() as w:
            watcher, _url, log = await w.add_watcher(live_poll_s=0.05, idle_exit_s=0.2)
            w.api.live = [{"booking_id": BOOKING, "state": "due", "join_at": "2026-12-14T09:30:05.123Z"}]
            await asyncio.sleep(0.5)
            assert not watcher.exit_event.is_set()
            w.api.live = []
            await asyncio.wait_for(watcher.exit_event.wait(), timeout=5)
            assert watcher.exit_reason == "idle" and '"reason":"idle"' in log.getvalue()

    run(body())


def test_rule_defaults_in_the_fake_match_section_7() -> None:
    rules = default_rules_json()
    assert set(rules) == set(RULE_DEFAULTS)


# ── task B2: bind shape, spoken lines and after-checks, capture deletion ──


def test_bind_requests_carry_exactly_one_of_new_socket_or_epoch() -> None:
    from r1_watch.api_client import ApiClient

    async def body() -> None:
        async with world() as w:
            assert w.http is not None
            api = ApiClient(w.api_url, SERVICE_SECRET, w.http)  # type: ignore[attr-defined]
            with pytest.raises(ValueError):
                await api.bind(BOOKING)
            with pytest.raises(ValueError):
                await api.bind(BOOKING, new_socket=True, epoch=1)
            assert (await api.bind(BOOKING, new_socket=True)).ok
            assert (await api.bind(BOOKING, epoch=1)).ok
            # the fake API refuses the other shapes exactly like ruling R1 says
            raw = await api.call("POST", "/bind", {"booking_id": BOOKING})
            assert raw.outcome == "invalid" and raw.field == "new_socket"

    run(body())


async def _call_in_two_parts(w: World, url: str, msgs: list[dict[str, Any]], split: int, between: Callable[[], Any]) -> None:
    import json as _json

    assert w.http is not None
    async with w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET), max_msg_size=8 * 1024 * 1024) as ws:
        for msg in msgs[:split]:
            await ws.send_str(_json.dumps(msg, separators=(",", ":")))
        await between()
        for msg in msgs[split:]:
            await ws.send_str(_json.dumps(msg, separators=(",", ":")))
        await ws.close()


def test_a_spoken_line_learned_through_rebind_gets_its_after_check() -> None:
    from r1_watch.contracts import iso_ms

    async def body() -> None:
        async with world() as w:
            _watcher, url, log = await w.add_watcher(rebind_every_s=0.1)
            w.api.flag8_for_rule["face_absent"] = "abcdef01"
            t0 = int(time.time() * 1000)
            msgs = list(synthetic_call(BOT, t0, seconds=110, absent=(20, 32)))
            split = len(msgs) // 4

            async def lexy_spoke() -> None:
                await until(lambda: bool(w.api.flags), timeout=15)
                w.api.interventions[BOOKING] = [{"flag8": "abcdef01", "rule_id": "face_absent", "spoken_at": iso_ms(t0 + 26_000)}]
                await until(lambda: sum(1 for p in w.api.paths() if p == "/bind") >= 3, timeout=10)

            await _call_in_two_parts(w, url, msgs, split, lexy_spoke)
            await until(lambda: bool(w.api.after_checks), timeout=20)
            assert w.api.after_checks == [
                {"booking_id": BOOKING, "epoch": 1, "flag8": "abcdef01", "after_check": "resolved", "liveness_response": None}
            ]
            binds = [b for p, b in w.api.requests if p == "/bind"]
            assert binds[0] == {"booking_id": BOOKING, "new_socket": True}
            assert all(b == {"booking_id": BOOKING, "epoch": 1} for b in binds[1:])
            await until(lambda: '"event":"r1_watch_after_check"' in log.getvalue())
            assert "abcdef01" not in log.getvalue()

    run(body())


def test_an_api_without_the_proposed_field_simply_gets_no_after_checks() -> None:
    async def body() -> None:
        async with world() as w:
            _watcher, url, _log = await w.add_watcher(rebind_every_s=0.1)
            w.api.bind_without_interventions = True
            t0 = int(time.time() * 1000)
            msgs = list(synthetic_call(BOT, t0, seconds=60, absent=(20, 32)))
            await stream(ws_url(url), signed_headers(TEST_SECRET), msgs)
            await until(lambda: any(h["status"] == "ended" for h in w.api.health))
            assert w.api.after_checks == [] and w.api.unknown_field_errors == 0

    run(body())


def test_the_capture_route_deletes_the_bookings_capture(tmp_path: Any) -> None:
    from r1_watch.capture import CaptureStore, folder_name
    from r1_watch.testing import fake_is_key

    class FakeCodecStore(CaptureStore):
        def open(self, booking_id: str, is_key: Any = None) -> Any:  # noqa: ARG002
            return super().open(booking_id, is_key=fake_is_key)

    async def body() -> None:
        async with world() as w:
            store = FakeCodecStore(str(tmp_path / "cap"), min_free_bytes=0)
            watcher, url, log = await w.add_watcher(capture=store)
            t0 = int(time.time() * 1000)
            await stream(ws_url(url), signed_headers(TEST_SECRET), list(synthetic_call(BOT, t0, seconds=20, absent=None)))
            await until(lambda: any(h["status"] == "ended" for h in w.api.health))
            folder = tmp_path / "cap" / folder_name(BOOKING)
            assert (folder / "p101-webcam.h264").stat().st_size > 0
            assert watcher.busy  # an undecided capture holds the idle exit (ephemeral disk)
            assert w.http is not None
            async with w.http.post(url + "/v1/capture/delete", json={"booking_id": BOOKING}, headers=AUTH) as r:
                assert r.status == 200 and await r.json() == {"deleted": True}
            assert not folder.exists() and not watcher.busy
            async with w.http.post(url + "/v1/capture/delete", json={"booking_id": BOOKING}, headers=AUTH) as r:
                assert await r.json() == {"deleted": True}  # idempotent
            assert '"had_capture":true' in log.getvalue() and '"had_capture":false' in log.getvalue()

    run(body())
