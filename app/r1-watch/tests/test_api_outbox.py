"""The API client's classification and retries, and the outbox's ordering, holds and drops."""

from __future__ import annotations

import asyncio
import io
from typing import Any

import aiohttp
from aiohttp import web
from conftest import SERVICE_SECRET
from fake_api import FakeApi, start

from r1_watch.api_client import ApiClient, classify
from r1_watch.log import StructuredLogger
from r1_watch.outbox import FlagOutbox, Op

BOOKING = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
BOT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"


def test_classification() -> None:
    assert classify(200, {}).outcome == "ok"
    assert classify(409, {"error": "stale_epoch"}).outcome == "stale_epoch"
    assert classify(409, {"error": "erased"}).outcome == "erased"
    assert classify(409, {"error": "other"}).outcome == "invalid"
    assert classify(404, {"error": "not_found"}).outcome == "not_found"
    assert classify(401, None).outcome == "unauthorized"
    assert classify(429, None).outcome == "transient" and classify(502, None).outcome == "transient"
    res = classify(400, {"error": "invalid_request", "field": "x"})
    assert res.outcome == "invalid" and res.field == "x"


async def no_sleep(_s: float) -> None:
    await asyncio.sleep(0)


def test_client_retries_transient_failures_only_and_never_follows_redirects() -> None:
    async def body() -> None:
        hits: dict[str, int] = {}

        async def flaky(request: web.Request) -> web.Response:
            hits["flaky"] = hits.get("flaky", 0) + 1
            return web.Response(status=503) if hits["flaky"] < 3 else web.json_response({"ok": True})

        async def bad(request: web.Request) -> web.Response:
            hits["bad"] = hits.get("bad", 0) + 1
            return web.json_response({"error": "invalid_request", "field": "epoch"}, status=400)

        async def redirect(request: web.Request) -> web.Response:
            hits["redirect"] = hits.get("redirect", 0) + 1
            raise web.HTTPFound("https://example.invalid/elsewhere")

        app = web.Application()
        base = "/api/internal/r1/integrity/v1"
        app.router.add_post(base + "/flaky", flaky)
        app.router.add_post(base + "/bad", bad)
        app.router.add_post(base + "/redirect", redirect)
        runner, url = await start(app)
        async with aiohttp.ClientSession() as http:
            client = ApiClient(url, SERVICE_SECRET, http, sleep=no_sleep)
            assert (await client.call("POST", "/flaky", {})).outcome == "ok" and hits["flaky"] == 3
            res = await client.call("POST", "/bad", {})
            assert res.outcome == "invalid" and res.field == "epoch" and hits["bad"] == 1
            assert (await client.call("POST", "/redirect", {})).outcome == "invalid" and hits["redirect"] == 1
            dead = ApiClient("http://127.0.0.1:9", SERVICE_SECRET, http, sleep=no_sleep, timeout_s=1.0)
            assert (await dead.call("POST", "/x", {})).outcome == "transient"
            refused = await client.put_object("https://evil.example/x", {"content-type": "image/jpeg"}, b"x", frozenset({"127.0.0.1"}))
            assert refused == "refused"
            assert await client.put_object(url + "/x", {"content-type": "text/html"}, b"x", frozenset({"127.0.0.1"})) == "refused"
        await runner.cleanup()

    asyncio.run(body())


class World:
    def __init__(self) -> None:
        self.api = FakeApi(SERVICE_SECRET, BOT)
        self.api.known.add(BOOKING)
        self.api.epochs[BOOKING] = 1
        self.log = io.StringIO()
        self.stale_calls = 0


def start_op(det: str, **over: Any) -> Op:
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
    return Op("start", body, detection_id=det)


def end_op(det: str) -> Op:
    return Op(
        "end",
        {"booking_id": BOOKING, "epoch": 1, "detection_id": det, "ended_at": "2026-12-14T09:31:05.123Z", "measured": {}},
        detection_id=det,
    )


def still_op(det: str, n: int) -> Op:
    return Op("still", {"booking_id": BOOKING, "epoch": 1, "detection_id": det}, detection_id=det, n=n, jpeg=b"\xff\xd8jpeg" + bytes([n]))


async def run_outbox(w: World, ops: list[Op], *, close: bool = True, drain_s: float = 5.0, before: Any = None) -> FlagOutbox:
    runner, url = await start(w.api.app())
    w.api.base_url = url
    async with aiohttp.ClientSession() as http:
        client = ApiClient(url, SERVICE_SECRET, http, sleep=no_sleep)

        def on_stale() -> None:
            w.stale_calls += 1

        box = FlagOutbox(
            client, frozenset({"127.0.0.1"}), StructuredLogger(stream=w.log), on_stale=on_stale, drain_s=drain_s, sleep=no_sleep
        )
        box.start()
        if before is not None:
            before(box)
        for op in ops:
            box.put(op)
        if close:
            box.close()
        await box.wait_drained(10)
    await runner.cleanup()
    return box


def test_ops_are_delivered_in_order_with_stills_uploaded_and_verified() -> None:
    w = World()
    box = asyncio.run(run_outbox(w, [start_op("d1"), still_op("d1", 1), end_op("d1"), still_op("d1", 2)]))
    assert w.api.paths() == ["/flags", "/flags/still-url", "/flags/still-done", "/flags/end", "/flags/still-url", "/flags/still-done"]
    assert sorted(w.api.stills) == [("d1", 1), ("d1", 2)] and box.stills_uploaded == 2 and box.delivered == 4


def test_a_transient_failure_holds_the_head_and_retries() -> None:
    w = World()
    w.api.fail["/flags"] = 4  # two client attempts each time: the outbox must hold and retry
    import r1_watch.outbox as ob

    old = ob.RETRY_FIRST_S
    ob.RETRY_FIRST_S = 0.01
    try:
        box = asyncio.run(run_outbox(w, [start_op("d1"), end_op("d1")]))
    finally:
        ob.RETRY_FIRST_S = old
    assert w.api.paths().count("/flags") == 5 and len(w.api.flags) == 1 and len(w.api.ends) == 1 and box.dropped == 0


def test_stale_epoch_stops_everything_and_asks_for_the_socket_to_close() -> None:
    w = World()
    w.api.epochs[BOOKING] = 2
    box = asyncio.run(run_outbox(w, [start_op("d1"), end_op("d1"), start_op("d2")]))
    assert w.stale_calls == 1 and box.stale and w.api.paths() == ["/flags"] and box.dropped == 2


def test_erased_drops_everything_for_the_booking() -> None:
    w = World()
    w.api.force["/flags"] = (409, {"error": "erased"})
    box = asyncio.run(run_outbox(w, [start_op("d1"), still_op("d1", 1), end_op("d1")]))
    assert box.erased and box.dropped == 2 and "r1_watch_erased" in w.log.getvalue()


def test_a_refused_start_drops_its_end_and_stills_but_not_other_flags() -> None:
    w = World()
    bad = start_op("d1", unexpected_field=1)
    box = asyncio.run(run_outbox(w, [bad, still_op("d1", 1), end_op("d1"), start_op("d2")]))
    assert list(w.api.flags) == ["d2"] and w.api.ends == [] and box.dropped == 3
    assert '"outcome":"invalid"' in w.log.getvalue()


def test_undelivered_work_is_dropped_after_the_drain_window() -> None:
    w = World()
    w.api.fail["/flags"] = 10_000
    import r1_watch.outbox as ob

    old = ob.RETRY_FIRST_S
    ob.RETRY_FIRST_S = 0.01
    try:
        box = asyncio.run(run_outbox(w, [start_op("d1"), end_op("d1")], drain_s=0.2))
    finally:
        ob.RETRY_FIRST_S = old
    assert box.dropped == 2 and '"reason":"drain_timeout"' in w.log.getvalue()


def test_the_queue_is_bounded_and_stills_go_first() -> None:
    box = FlagOutbox(None, frozenset(), StructuredLogger(stream=io.StringIO()), on_stale=lambda: None, max_ops=3)  # type: ignore[arg-type]
    box.put(start_op("d1"))
    box.put(still_op("d1", 1))
    box.put(end_op("d1"))
    box.put(start_op("d2"))
    assert [o.kind for o in box._ops] == ["start", "end", "start"] and box.dropped == 1  # noqa: SLF001
