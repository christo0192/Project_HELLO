"""Task B4: server-level defects of the independent review, each proven end to end.

Every test here runs the real watcher server against the strict fake API. Tests that could hang the
event loop (C1) run inside ``guarded``: a thread with a hard timeout, so a deadlock fails the test
instead of hanging the run.
"""

from __future__ import annotations

import asyncio
import threading
import time
from typing import Any

import aiohttp
from conftest import TEST_SECRET
from fake_recall import audio_message, participant_event, signed_headers, video_message
from test_server_e2e import BOOKING, BOT, until, world, ws_url

from r1_watch.capture import CaptureStore, folder_name
from r1_watch.testing import face_spec, fake_is_key, fake_video_payload, silence_pcm, tone_pcm


def guarded(coro_factory: Any, timeout_s: float = 30.0) -> None:
    """Run ``asyncio.run(coro_factory())`` in a daemon thread; fail when it does not finish."""
    errors: list[BaseException] = []

    def target() -> None:
        try:
            asyncio.run(coro_factory())
        except BaseException as exc:  # noqa: BLE001 - re-raised in the test thread
            errors.append(exc)

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    thread.join(timeout_s)
    assert not thread.is_alive(), "the event loop did not finish: deadlock or hang"
    if errors:
        raise errors[0]


class FakeCodecStore(CaptureStore):
    def open(self, booking_id: str, is_key: Any = None) -> Any:  # noqa: ARG002
        return super().open(booking_id, is_key=fake_is_key)


def _send(ws: aiohttp.ClientWebSocketResponse, msg: dict[str, Any]) -> Any:
    import json

    return ws.send_str(json.dumps(msg, separators=(",", ":")))


async def _feed_candidate(ws: aiohttp.ClientWebSocketResponse, t0: int, seconds: int, pid: int = 101, who: int = 1) -> None:
    for i in range(seconds * 5):
        t = t0 + i * 200
        payload = fake_video_payload(640, 360, faces=[face_spec(who=who)], key=(i % 10 == 0))
        await _send(ws, video_message(BOT, pid, t, payload))
        await _send(ws, audio_message(BOT, pid, t, tone_pcm(200) if (i // 10) % 2 else silence_pcm(200)))


def test_c1_a_reconnect_to_the_same_machine_with_an_open_capture_does_not_deadlock(tmp_path: Any) -> None:
    """C1: the second socket for a booking supersedes the first while its capture is open."""

    async def body() -> None:
        async with world() as w:
            store = FakeCodecStore(str(tmp_path / "cap"), min_free_bytes=0)
            watcher, url, _log = await w.add_watcher(capture=store)
            assert w.http is not None
            t0 = int(time.time() * 1000)
            # the candidate was established on an earlier socket (the capture starts at establishment)
            w.api.maps.append(
                {
                    "booking_id": BOOKING,
                    "epoch": 0,
                    "participant_id": 101,
                    "role": "candidate",
                    "decided_by": "rule",
                    "at": "2026-12-14T09:30:05.123Z",
                }
            )
            a = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
            await _send(a, participant_event(BOT, "join", 101, t0))
            await _feed_candidate(a, t0, 3)
            folder = tmp_path / "cap" / folder_name(BOOKING)
            await until(lambda: BOOKING in watcher.sockets and watcher.sockets[BOOKING].session.messages >= 31)
            await until(lambda: (folder / "p101-webcam.idx").exists())
            # Recall reconnects the same booking to the same machine while the old socket is open
            b = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
            msg = await asyncio.wait_for(a.receive(), timeout=5)
            assert msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED) and a.close_code == 4001
            await _feed_candidate(b, t0 + 4000, 3)
            await until(lambda: len(watcher.sockets) == 1 and watcher.sockets[BOOKING].epoch == 2)
            # the loop is alive: health answers, and the new capture keeps writing
            async with w.http.get(url + "/healthz") as r:
                assert r.status == 200
            size_before = (folder / "p101-webcam.h264").stat().st_size
            await _feed_candidate(b, t0 + 8000, 2)
            await b.close()
            await until(lambda: any(h["status"] == "ended" for h in w.api.health))
            assert (folder / "p101-webcam.h264").stat().st_size > size_before
            # both sockets' spans were written once each
            spans = (folder / "sessions.jsonl").read_text(encoding="utf-8").strip().splitlines()
            assert len(spans) == 2

    guarded(body)


def test_c1_reopening_a_booking_whose_capture_is_still_open_returns(tmp_path: Any) -> None:
    """C1 at the store: ``open`` used to close the old writer under the store lock, and the old
    writer's ``close`` takes the same lock: a deadlock as soon as the old socket saw any media."""
    store = FakeCodecStore(str(tmp_path / "cap"), min_free_bytes=0)
    old = store.open(BOOKING)
    assert old is not None
    old.mark(1_000)
    old.write(101, "webcam", 1_000, fake_video_payload(key=True))
    result: list[Any] = []
    thread = threading.Thread(target=lambda: result.append(store.open(BOOKING)), daemon=True)
    thread.start()
    thread.join(5.0)
    assert not thread.is_alive(), "CaptureStore.open deadlocked on the old writer"
    new = result[0]
    assert new is not None and new is not old and old.closed and not new.closed
    # the old writer, still used by the old call's thread, refuses writes instead of raising
    old.write(101, "webcam", 1_200, fake_video_payload(key=True))
    old.energy("p101", 1_200, tone_pcm(20))
    new.write(101, "webcam", 2_000, fake_video_payload(key=True))
    new.close()
    assert (tmp_path / "cap" / folder_name(BOOKING) / "sessions.jsonl").read_text(encoding="utf-8").count("\n") == 1


# ── M2: a replayed signed upgrade never reaches bind ──────────────────────────


def test_m2_replay_guard_unit() -> None:
    from r1_watch.security import ReplayGuard

    now = [0.0]
    guard = ReplayGuard(ttl_s=600, max_entries=4, clock=lambda: now[0])
    assert guard.check("msg_a", 100, "b1") is None
    assert guard.check("msg_a", 100, "b1") == "replayed"  # the exact signed pair
    assert guard.check("msg_a", 100, "b2") == "replayed"
    assert guard.check("msg_a", 101, "b2") == "id_other_booking"  # the id is bound to its booking
    assert guard.check("msg_a", 101, "b1") is None  # a sender's retry: new timestamp, same booking
    now[0] = 601.0  # past the window (the signature check refuses such a timestamp anyway)
    assert guard.check("msg_a", 100, "b2") is None
    for i in range(50):  # bounded whatever arrives
        guard.check(f"msg_{i}", i, "b1")
    assert len(guard) <= 4


def test_m2_a_replayed_upgrade_is_refused_before_bind() -> None:
    async def body() -> None:
        async with world() as w:
            watcher, url, log = await w.add_watcher()
            assert w.http is not None
            headers = signed_headers(TEST_SECRET)
            first = await w.http.ws_connect(ws_url(url), headers=headers)
            await until(lambda: w.api.epochs.get(BOOKING) == 1)
            for booking in (BOOKING, "1b2c3d4e-5f60-4b7c-8d9e-0f1a2b3c4d5e"):
                try:
                    async with w.http.ws_connect(ws_url(url, booking), headers=headers):
                        raise AssertionError("a replayed upgrade was accepted")
                except aiohttp.WSServerHandshakeError as err:
                    assert err.status == 401
            # the replay did not spend an epoch nor supersede the real socket
            assert [p for p in w.api.paths() if p == "/bind"] == ["/bind"]
            assert not first.closed and watcher.sockets[BOOKING].epoch == 1
            assert '"reason":"replayed"' in log.getvalue()
            await first.close()

    run_plain(body())


def run_plain(coro: Any) -> None:
    asyncio.run(coro)


# ── M3: strays cannot keep machines up or fill their slots ───────────────────


def test_m3_lifecycle_unit() -> None:
    from r1_watch.server import Lifecycle

    now = [0.0]
    life = Lifecycle(600.0, 3600.0, clock=lambda: now[0])
    life.poll_result(True, False)
    now[0] = 119.0
    assert life.should_exit(False) is None
    now[0] = 121.0  # nobody authenticated ever reached this machine: a stray start
    assert life.should_exit(False) == "idle_unwoken"

    now[0] = 0.0
    life = Lifecycle(600.0, 3600.0, clock=lambda: now[0])
    life.touch()  # a wake from the API
    life.poll_result(True, False)
    now[0] = 121.0
    assert life.should_exit(False) is None
    now[0] = 601.0
    assert life.should_exit(False) == "idle"


def test_m3_a_switched_off_api_lets_the_machine_exit_at_the_normal_idle_time() -> None:
    async def body() -> None:
        async with world() as w:
            w.api.switch_off = True  # /live answers 404 not_found (contracts section 3)
            watcher, _url, log = await w.add_watcher(live_poll_s=0.05, idle_exit_s=0.3, live_unreadable_exit_s=3600.0)
            await asyncio.wait_for(watcher.exit_event.wait(), timeout=5)
            assert watcher.exit_reason == "idle"
            assert "r1_watch_live_poll_failed" not in log.getvalue()

    run_plain(body())


def test_m3_idle_keep_alive_connections_are_closed_quickly(monkeypatch: Any) -> None:
    import r1_watch.server as server_mod

    assert server_mod.KEEPALIVE_TIMEOUT_S <= 10
    monkeypatch.setattr(server_mod, "KEEPALIVE_TIMEOUT_S", 0.3)

    async def body() -> None:
        async with world() as w:
            watcher, _url, _log = await w.add_watcher()
            runner = server_mod.app_runner(watcher.build_app())
            await runner.setup()
            site = aiohttp.web.TCPSite(runner, "127.0.0.1", 0)
            await site.start()
            port = site._server.sockets[0].getsockname()[1]  # type: ignore[union-attr]
            try:
                reader, writer = await asyncio.open_connection("127.0.0.1", port)
                writer.write(b"GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n")
                await writer.drain()
                head = await asyncio.wait_for(reader.readuntil(b"ok"), timeout=5)
                assert b"200" in head
                # the server closes the idle connection itself: EOF well before aiohttp's 3630 s
                assert await asyncio.wait_for(reader.read(), timeout=3) == b""
                writer.close()
                # a plain GET on the websocket route is refused before any signature work
                reader, writer = await asyncio.open_connection("127.0.0.1", port)
                writer.write(f"GET /v1/recall/{BOOKING}/ HTTP/1.1\r\nHost: x\r\n\r\n".encode())
                await writer.drain()
                line = await asyncio.wait_for(reader.readline(), timeout=5)
                assert line.startswith(b"HTTP/1.1 400")
                writer.close()
                assert w.api.paths() == []
            finally:
                await runner.cleanup()

    run_plain(body())


def test_m3_fly_proxy_counts_requests_and_the_app_keeps_its_own_cap() -> None:
    import pathlib
    import tomllib

    from r1_watch.config import Settings

    fly = tomllib.loads((pathlib.Path(__file__).resolve().parent.parent / "fly.toml").read_text(encoding="utf-8"))
    concurrency = fly["http_service"]["concurrency"]
    assert concurrency["type"] == "requests"
    assert concurrency["soft_limit"] == 12 and concurrency["hard_limit"] >= 48
    assert Settings.__dataclass_fields__["max_sockets"].default == 12


# ── M5: one connection per health row ────────────────────────────────────────


def test_m5_a_takeover_row_counts_one_connection() -> None:
    async def body() -> None:
        async with world() as w:
            _w1, url1, _l1 = await w.add_watcher(health_every_s=0.2)
            _w2, url2, _l2 = await w.add_watcher(health_every_s=0.2)
            assert w.http is not None
            a = await w.http.ws_connect(ws_url(url1), headers=signed_headers(TEST_SECRET))
            await until(lambda: w.api.epochs.get(BOOKING) == 1)
            b = await w.http.ws_connect(ws_url(url2), headers=signed_headers(TEST_SECRET))
            await until(lambda: any(h["epoch"] == 2 for h in w.api.health))
            await b.close()
            await until(lambda: any(h["epoch"] == 2 and h["status"] in ("ended", "lost") for h in w.api.health))
            # R3: the API sums rows across epochs, so each row says 1 (1 + 1 = 2 sockets, not 1 + 2)
            assert {h["connects"] for h in w.api.health if "connects" in h} == {1}
            await a.close()

    run_plain(body())


# ── M7: a socket that closes for another reason than the call's end ───────────


def test_m7_ended_by_word_unit() -> None:
    from r1_watch.server import ended_by_word

    assert ended_by_word("ended", None) == "call_end"
    assert ended_by_word("lost", None) == "socket_lost"
    assert ended_by_word("lost", "superseded") == "superseded"
    assert ended_by_word("lost", "stale_epoch") == "superseded"
    assert ended_by_word("lost", "shutdown") == "shutdown"
    assert ended_by_word("lost", "bot_mismatch") == "socket_lost"


async def _open_absence(w: Any, url: str) -> aiohttp.ClientWebSocketResponse:
    """A socket whose call has a face absence still open (the candidate never comes back)."""
    from fake_recall import synthetic_call

    assert w.http is not None
    ws = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
    t0 = int(time.time() * 1000)
    for msg in list(synthetic_call(BOT, t0, seconds=40, absent=(20, 60)))[:-1]:  # no leave
        await _send(ws, msg)
    await until(lambda: any(f["rule_id"] == "face_absent" for f in w.api.flags.values()), timeout=15)
    return ws


def _ended_by(w: Any) -> list[str]:
    return [e["measured"]["ended_by"] for e in w.api.ends]


def test_m7_open_episodes_end_with_the_reason_the_socket_closed() -> None:
    async def normal() -> None:
        async with world() as w:
            _watcher, url, _log = await w.add_watcher()
            ws = await _open_absence(w, url)
            await ws.close()  # 1000: Recall ends the stream when the call ends
            await until(lambda: len(w.api.ends) == 1, timeout=15)
            assert _ended_by(w) == ["call_end"]

    async def lost() -> None:
        async with world() as w:
            _watcher, url, _log = await w.add_watcher()
            ws = await _open_absence(w, url)
            await ws.close(code=4000)  # anything but a normal close: the socket was lost
            await until(lambda: len(w.api.ends) == 1, timeout=15)
            assert _ended_by(w) == ["socket_lost"]

    async def superseded() -> None:
        async with world() as w:
            watcher, url, _log = await w.add_watcher()
            first = await _open_absence(w, url)
            assert w.http is not None
            # a still on its way would be refused as stale too, and a refusal drops what waits behind it
            outbox = watcher.sockets[BOOKING].session.outbox
            await until(lambda: not outbox.busy)
            second = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
            # the old socket's end is sent with its own epoch, which the fence then refuses (409
            # stale_epoch): the API must end older epochs' open flags itself (B4 report proposal)
            tried = lambda: [b for p, b in w.api.requests if p == "/flags/end"]  # noqa: E731
            await until(lambda: len(tried()) == 1, timeout=15)
            assert tried()[0]["measured"]["ended_by"] == "superseded" and tried()[0]["epoch"] == 1
            assert w.api.ends == []
            await second.close()
            await first.close()

    async def shutdown() -> None:
        async with world() as w:
            watcher, url, _log = await w.add_watcher()
            await _open_absence(w, url)
            await watcher.shutdown()
            await until(lambda: len(w.api.ends) == 1, timeout=15)
            assert _ended_by(w) == ["shutdown"]

    for case in (normal, lost, superseded, shutdown):
        run_plain(case())


def test_m7_the_per_rule_cap_counts_earlier_sockets_when_the_api_says_so() -> None:
    from dataclasses import replace as dc_replace

    from fake_recall import synthetic_call as call
    from identity_helpers import build

    from r1_watch.contracts import parse_rule_counts
    from r1_watch.pipeline import MAX_EPISODES_PER_RULE

    assert parse_rule_counts({"face_absent": 50, "nope": 3, "faces_multiple": -1, "head_turned_while_speaking": True}) == (
        ("face_absent", 50),
    )
    assert parse_rule_counts(None) == () and parse_rule_counts([1]) == ()
    for counts, expect in (((), 1), ((("face_absent", MAX_EPISODES_PER_RULE),), 0)):
        _pipe, _outs, bind = build()
        pipe2, outs2, _ = build(dc_replace(bind, rule_counts=counts))
        msgs = list(call(bind.recall_bot_id, 1_765_000_000_000, seconds=60, absent=(20, 32), candidate=101))
        for m in msgs:
            pipe2.handle(m, (pipe2.media_now or 1_765_000_000_000) + 300)
            if pipe2.media_now is not None:
                pipe2.tick(pipe2.media_now + 300)
        pipe2.finish()
        starts = [o for o in outs2 if getattr(o, "kind", None) in ("start", "complete") and o.episode.rule_id == "face_absent"]
        assert len(starts) == expect, (counts, len(starts))


def test_r33_rule_counts_are_read_when_the_pipeline_is_built_and_a_rebind_never_changes_them() -> None:
    """Contracts v1.7 R33: ``rule_counts`` comes only in a new socket's bind answer (epoch above 1);
    absent means none. A same-epoch re-bind never carries it, and even if one did the pipeline keeps
    the counts it was built with (``update_bind`` does not read them)."""
    from dataclasses import replace as dc_replace

    from fake_recall import synthetic_call as call
    from identity_helpers import build

    from r1_watch.pipeline import MAX_EPISODES_PER_RULE

    _pipe, _outs, bind = build()
    assert bind.rule_counts == ()  # absent: every rule starts at 0
    pipe, outs, _ = build(bind)
    pipe.update_bind(dc_replace(bind, rule_counts=(("face_absent", MAX_EPISODES_PER_RULE),)))
    for m in call(bind.recall_bot_id, 1_765_000_000_000, seconds=60, absent=(20, 32), candidate=101):
        pipe.handle(m, (pipe.media_now or 1_765_000_000_000) + 300)
        if pipe.media_now is not None:
            pipe.tick(pipe.media_now + 300)
    pipe.finish()
    starts = [o for o in outs if getattr(o, "kind", None) in ("start", "complete") and o.episode.rule_id == "face_absent"]
    assert len(starts) == 1


def test_r33_the_bind_answer_has_rule_counts_only_on_a_reconnect() -> None:
    """The strict fake API follows R33 (so every server test binds as the API does)."""
    from conftest import SERVICE_SECRET

    from r1_watch.api_client import ApiClient

    async def body() -> None:
        async with world() as w:
            w.api.bind_rule_counts = True
            assert w.http is not None
            api = ApiClient(w.api_url, SERVICE_SECRET, w.http)  # type: ignore[attr-defined]
            first, rebind, second = (
                await api.bind(BOOKING, new_socket=True),
                await api.bind(BOOKING, epoch=1),
                await api.bind(BOOKING, new_socket=True),
            )
            assert first.ok and rebind.ok and second.ok
            assert "rule_counts" not in first.body and "rule_counts" not in rebind.body
            assert second.body["epoch"] == 2 and second.body["rule_counts"] == {}

    run_plain(body())


# ── M9: captures are tied to what the API decides, and erased means gone ─────


def test_m9_a_capture_holds_the_machine_only_while_the_api_may_still_decide(tmp_path: Any) -> None:
    now = [1_000_000.0]
    store = FakeCodecStore(str(tmp_path / "cap"), min_free_bytes=0, wall=lambda: now[0])
    cap = store.open(BOOKING)
    assert cap is not None
    cap.write(101, "webcam", 1, fake_video_payload(640, 360, faces=[face_spec()], key=True))
    assert store.undecided() == 1  # being written
    cap.close()
    now[0] += 29 * 60
    assert store.undecided() == 1  # within the ask window after the call
    now[0] += 2 * 60
    assert store.undecided() == 0  # the API never asked: the machine may idle-exit (capture lost)

    other = "1b2c3d4e-5f60-4b7c-8d9e-0f1a2b3c4d5e"
    now[0] = 2_000_000.0
    cap = store.open(other)
    assert cap is not None
    cap.write(101, "webcam", 1, fake_video_payload(640, 360, faces=[face_spec()], key=True))
    cap.close()
    now[0] += 10 * 60
    assert store.status(other)["held"] is True  # the API asks: it is deciding
    now[0] += 60 * 60
    assert store.undecided() == 1  # held up to the hold time while the API decides
    now[0] = 2_000_000.0 + store.hold_s + 1
    assert store.undecided() == 0


def test_m9_an_erased_answer_stops_and_deletes_the_capture_and_the_evaluation_capture(tmp_path: Any) -> None:
    from r1_watch.evalcap import EvalStore

    async def body() -> None:
        async with world() as w:
            store = FakeCodecStore(str(tmp_path / "cap"), min_free_bytes=0)
            watcher, url, log = await w.add_watcher(capture=store)
            watcher.evals = EvalStore(str(tmp_path / "eval"), call_bytes=64 << 20, total_bytes=128 << 20, min_free_bytes=0)
            w.api.staff_trial.add(BOOKING)
            assert w.http is not None
            t0 = int(time.time() * 1000)
            ws = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
            await _send(ws, participant_event(BOT, "join", 101, t0))
            await _feed_candidate(ws, t0, 2)
            cap_dir = tmp_path / "cap" / folder_name(BOOKING)
            await until(lambda: cap_dir.is_dir() and any((tmp_path / "eval").iterdir()))
            w.api.force["/candidate-map"] = (409, {"error": "erased"})  # the next write learns it
            await _feed_candidate(ws, t0 + 2000, 12)
            msg = await asyncio.wait_for(ws.receive(), timeout=15)
            assert msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED) and ws.close_code == 4005
            await until(lambda: not cap_dir.exists() and not any((tmp_path / "eval").iterdir()))
            assert store.undecided() == 0 and '"event":"r1_watch_erased"' in log.getvalue()

    guarded(body)


# ── M10: the strict fake answers what the contract allows, including nulls early ──


def test_m10_bind_with_the_bot_id_and_session_unknown_at_first() -> None:
    """3.1: ``bot_participant_id``, ``session_id`` and ``round_id`` may be null early in the call.
    Nobody is established (and the bot's own tile raises nothing) until the bot id is known."""

    async def body() -> None:
        async with world() as w:
            w.api.bot_participant_id = None
            w.api.session_id = None
            w.api.round_id = None
            _watcher, url, _log = await w.add_watcher(rebind_every_s=0.2)
            assert w.http is not None
            ws = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
            t0 = int(time.time() * 1000) - 16_000  # media of the last 15 s, never in the future
            await _send(ws, participant_event(BOT, "join", 900, t0))
            await _send(ws, participant_event(BOT, "join", 101, t0))
            for i in range(15 * 5):  # the bot's faceless tile and the candidate
                t = t0 + i * 200
                await _send(ws, video_message(BOT, 900, t, fake_video_payload(640, 360, faces=[], key=(i % 10 == 0))))
                await _send(ws, video_message(BOT, 101, t, fake_video_payload(640, 360, faces=[face_spec()], key=(i % 10 == 0))))
            await asyncio.sleep(1.0)
            assert w.api.maps == [] and w.api.flags == {}  # nobody established while the bot is unknown
            w.api.bot_participant_id = 900
            w.api.session_id = "00000000-0000-4000-8000-000000000001"
            await until(lambda: '"has_session":true' in _log.getvalue())
            deadline = time.monotonic() + 20
            while not any(m["participant_id"] == 101 and m["role"] == "candidate" for m in w.api.maps):
                assert time.monotonic() < deadline, (w.api.maps, w.api.contract_errors)
                t = int(time.time() * 1000)  # real-time media from here on
                await _send(ws, video_message(BOT, 101, t, fake_video_payload(640, 360, faces=[face_spec()], key=True)))
                await _send(ws, audio_message(BOT, 101, t, silence_pcm(200)))
                await asyncio.sleep(0.2)
            assert all(m["participant_id"] != 900 for m in w.api.maps)
            assert all(f["participant_id"] != 900 for f in w.api.flags.values())
            await ws.close()

    run_plain(body())


# ── 2026-12-14: one identity summary line per socket ─────────────────────────


def test_s9_the_identity_summary_is_logged_once_when_the_socket_closes() -> None:
    """MUST 8: one closed ``r1_watch_identity_summary`` line at socket finish, nothing dropped."""
    import json

    async def body() -> None:
        async with world() as w:
            w.api.bot_participant_id = None  # Recall never listed the bot (the real call)
            _watcher, url, log = await w.add_watcher()
            assert w.http is not None
            ws = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
            t0 = int(time.time() * 1000)
            await _send(ws, participant_event(BOT, "join", 101, t0))
            for i in range(10):
                t = t0 + i * 200
                await _send(ws, video_message(BOT, 101, t, fake_video_payload(640, 360, faces=[face_spec()], key=(i == 0))))
                await _send(ws, audio_message(BOT, 2147483647, t, tone_pcm(200, freq=400)))  # never joins
            await ws.close()
            await until(lambda: any(h["status"] == "ended" for h in w.api.health))
            lines = [json.loads(line) for line in log.getvalue().splitlines()]
            summaries = [line for line in lines if line["event"] == "r1_watch_identity_summary"]
            assert len(summaries) == 1 and "dropped" not in summaries[0]
            s = summaries[0]
            assert (s["people_seen"], s["webcam_streams"], s["unlisted_audio"]) == (1, 1, 1)
            assert s["bot_known"] is False and s["interviewer_ref"] is False and s["probe_samples"] >= 1

    run_plain(body())
