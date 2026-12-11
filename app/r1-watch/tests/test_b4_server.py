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
