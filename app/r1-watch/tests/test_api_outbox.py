"""The API client's classification and retries, and the outbox's ordering, holds and drops."""

from __future__ import annotations

import asyncio
import io
from typing import Any

import aiohttp
import pytest
from aiohttp import web
from conftest import SERVICE_SECRET
from fake_api import FakeApi, start

from r1_watch.api_client import ApiClient, classify
from r1_watch.log import StructuredLogger
from r1_watch.outbox import FlagOutbox, Op

BOOKING = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
#: detection ids are UUIDs (contracts 3.3); the fake API refuses anything else (M10)
D1 = "d1d1d1d1-0000-4000-8000-000000000001"
D2 = "d2d2d2d2-0000-4000-8000-000000000002"
D3 = "d3d3d3d3-0000-4000-8000-000000000003"
D9 = "d9d9d9d9-0000-4000-8000-000000000009"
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
    box = asyncio.run(run_outbox(w, [start_op(D1), still_op(D1, 1), end_op(D1), still_op(D1, 2)]))
    paths = w.api.paths()
    # the flag operations keep their order; stills run on their own queue, after their start
    assert [p for p in paths if not p.startswith("/flags/still")] == ["/flags", "/flags/end"]
    assert paths[0] == "/flags" and paths.count("/flags/still-url") == 2 and paths.count("/flags/still-done") == 2
    assert sorted(w.api.stills) == [(D1, 1), (D1, 2)] and box.stills_uploaded == 2 and box.delivered == 2


def test_a_transient_failure_holds_the_head_and_retries() -> None:
    w = World()
    w.api.fail["/flags"] = 4  # two client attempts each time: the outbox must hold and retry
    import r1_watch.outbox as ob

    old = ob.RETRY_FIRST_S
    ob.RETRY_FIRST_S = 0.01
    try:
        box = asyncio.run(run_outbox(w, [start_op(D1), end_op(D1)]))
    finally:
        ob.RETRY_FIRST_S = old
    assert w.api.paths().count("/flags") == 5 and len(w.api.flags) == 1 and len(w.api.ends) == 1 and box.dropped == 0


def test_stale_epoch_stops_everything_and_asks_for_the_socket_to_close() -> None:
    w = World()
    w.api.epochs[BOOKING] = 2
    box = asyncio.run(run_outbox(w, [start_op(D1), end_op(D1), start_op(D2)]))
    assert w.stale_calls == 1 and box.stale and w.api.paths() == ["/flags"] and box.dropped == 2


def test_erased_drops_everything_for_the_booking() -> None:
    w = World()
    w.api.force["/flags"] = (409, {"error": "erased"})
    box = asyncio.run(run_outbox(w, [start_op(D1), still_op(D1, 1), end_op(D1)]))
    assert box.erased and box.dropped == 2 and "r1_watch_erased" in w.log.getvalue()


def test_a_refused_start_drops_its_end_and_stills_but_not_other_flags() -> None:
    w = World()
    bad = start_op(D1, unexpected_field=1)
    box = asyncio.run(run_outbox(w, [bad, still_op(D1, 1), end_op(D1), start_op(D2)]))
    assert list(w.api.flags) == [D2] and w.api.ends == [] and box.dropped == 3
    assert '"outcome":"invalid"' in w.log.getvalue()


def test_undelivered_work_is_dropped_after_the_drain_window() -> None:
    w = World()
    w.api.fail["/flags"] = 10_000
    import r1_watch.outbox as ob

    old = ob.RETRY_FIRST_S
    ob.RETRY_FIRST_S = 0.01
    try:
        box = asyncio.run(run_outbox(w, [start_op(D1), end_op(D1)], drain_s=0.2))
    finally:
        ob.RETRY_FIRST_S = old
    assert box.dropped == 2 and '"reason":"drain_timeout"' in w.log.getvalue()


def test_the_queue_is_bounded_and_stills_never_take_a_flag_slot() -> None:
    box = FlagOutbox(None, frozenset(), StructuredLogger(stream=io.StringIO()), on_stale=lambda: None, max_ops=3)  # type: ignore[arg-type]
    box.put(start_op(D1))
    box.put(still_op(D1, 1))
    box.put(end_op(D1))
    box.put(start_op(D2))
    assert [o.kind for o in box._ops] == ["start", "end", "start"] and box.dropped == 0  # noqa: SLF001
    box.put(end_op(D2))
    assert [o.kind for o in box._ops] == ["end", "start", "end"] and box.dropped == 1  # noqa: SLF001
    assert box.pending == 4


# ── H4: a still that keeps failing never blocks the flags ────────────────────


def _fast_retries(monkeypatch: Any) -> None:
    import r1_watch.outbox as ob

    monkeypatch.setattr(ob, "RETRY_FIRST_S", 0.01)
    monkeypatch.setattr(ob, "RETRY_MAX_S", 0.05)


def test_h4_a_still_url_that_keeps_failing_never_blocks_later_flags(monkeypatch: Any) -> None:
    """The API answers 503 for still storage for the whole call: every later start, end and map
    write still goes out; the still gets STILL_ATTEMPTS attempts, then is dropped and counted."""
    _fast_retries(monkeypatch)
    w = World()
    w.api.fail["/flags/still-url"] = 10_000
    box = asyncio.run(run_outbox(w, [start_op(D1), still_op(D1, 1), end_op(D1), start_op(D2), end_op(D2)], drain_s=30.0))
    assert sorted(w.api.flags) == [D1, D2] and len(w.api.ends) == 2
    # STILL_ATTEMPTS (3) outbox attempts of three client tries each, never more
    assert w.api.paths().count("/flags/still-url") == 3 * 3
    assert box.stills_failed == 1 and box.stills_uploaded == 0 and box.pending == 0
    assert '"r1_watch_still_failed"' in w.log.getvalue()


def test_h4_a_store_that_refuses_the_upload_drops_the_still_at_once() -> None:
    w = World()
    w.api.put_status = 403
    box = asyncio.run(run_outbox(w, [start_op(D1), still_op(D1, 1), end_op(D1), start_op(D2)]))
    assert w.api.puts == 1 and w.api.still_done == [] and box.stills_failed == 1
    assert sorted(w.api.flags) == [D1, D2] and len(w.api.ends) == 1
    assert '"step":"put"' in w.log.getvalue() and '"outcome":"refused"' in w.log.getvalue()


def test_h4_a_store_5xx_is_retried_a_bounded_number_of_times(monkeypatch: Any) -> None:
    _fast_retries(monkeypatch)
    w = World()
    w.api.put_status = 503
    box = asyncio.run(run_outbox(w, [start_op(D1), still_op(D1, 1), end_op(D1)], drain_s=30.0))
    assert w.api.puts == 3 and box.stills_failed == 1 and len(w.api.ends) == 1


def test_h4_put_object_classifies_store_answers() -> None:
    async def body() -> None:
        status = {"v": 200}

        async def put(request: web.Request) -> web.Response:
            await request.read()
            return web.Response(status=status["v"])

        app = web.Application()
        app.router.add_put("/r2/x", put)
        runner, url = await start(app)
        async with aiohttp.ClientSession() as http:
            client = ApiClient(url, SERVICE_SECRET, http, sleep=no_sleep)
            hosts = frozenset({"127.0.0.1"})
            seen = {}
            for code in (200, 400, 403, 404, 408, 429, 500, 503):
                status["v"] = code
                seen[code] = await client.put_object(url + "/r2/x", {"content-type": "image/jpeg"}, b"x", hosts)
        await runner.cleanup()
        assert seen == {
            200: "ok",
            400: "refused",
            403: "refused",
            404: "refused",
            408: "transient",
            429: "transient",
            500: "transient",
            503: "transient",
        }

    asyncio.run(body())


def test_h4_the_still_queue_is_bounded_by_bytes_and_count() -> None:
    box = FlagOutbox(
        None,  # type: ignore[arg-type]
        frozenset(),
        StructuredLogger(stream=io.StringIO()),
        on_stale=lambda: None,
        max_still_bytes=1000,
        max_stills=3,
    )

    def big(det: str, n: int, size: int) -> Op:
        return Op("still", {"booking_id": BOOKING, "epoch": 1, "detection_id": det}, detection_id=det, n=n, jpeg=b"x" * size)

    box.put(big(D1, 1, 400))
    box.put(big(D1, 2, 400))
    assert box.still_bytes == 800
    box.put(big(D1, 3, 400))  # over the byte bound: the oldest still goes
    assert box.still_bytes == 800 and box.stills_failed == 1
    box.put(big(D2, 1, 10))
    box.put(big(D2, 2, 10))  # over the count bound
    assert box.pending == 3 and box.stills_failed == 2
    box.put(big(D3, 1, 5000))  # larger than the whole bound: refused at once
    assert box.pending == 3 and box.stills_failed == 3 and box.still_bytes <= 1000
    # the flag queue is untouched
    box.put(start_op(D9))
    assert [o.kind for o in box._ops] == ["start"]  # noqa: SLF001


# ── contracts v1.8 R36: a detection the API did not record sends no stills ────


def test_r36_stills_false_skips_that_detections_stills_quietly_and_the_flags_behind_it_flow() -> None:
    """The API folded D1 into a flag without recording it (``stills: false``): its stills are never
    asked for (no still-url, no still-done), nothing counts as failed, one closed info line at most;
    the end and the next flag still go out and D2's stills upload as before."""
    w = World()
    w.api.stills_false_dets.add(D1)
    ops = [start_op(D1), still_op(D1, 1), still_op(D1, 2), end_op(D1), start_op(D2), still_op(D2, 1), end_op(D2)]
    box = asyncio.run(run_outbox(w, ops))
    assert w.api.unrecorded == {D1} and w.api.unrecorded_still_asks == 0
    assert [b["detection_id"] for p, b in w.api.requests if p.startswith("/flags/still")] == [D2, D2]
    assert sorted(w.api.flags) == [D1, D2] and len(w.api.ends) == 2
    assert box.stills_skipped == 2 and box.stills_failed == 0 and box.stills_uploaded == 1 and box.dropped == 0
    assert box.delivered == 4 and box.pending == 0
    log = w.log.getvalue()
    assert log.count('"r1_watch_stills_skipped"') == 1 and '"reason":"not_recorded"' in log
    assert "r1_watch_still_failed" not in log and D1 not in log


def test_r36_a_still_put_after_the_answer_is_skipped_too_and_each_detection_logs_nothing_more() -> None:
    w = World()
    w.api.stills_false_dets.update({D1, D2})

    async def body() -> FlagOutbox:
        runner, url = await start(w.api.app())
        w.api.base_url = url
        async with aiohttp.ClientSession() as http:
            box = FlagOutbox(
                ApiClient(url, SERVICE_SECRET, http, sleep=no_sleep),
                frozenset({"127.0.0.1"}),
                StructuredLogger(stream=w.log),
                on_stale=lambda: None,
                drain_s=5.0,
                sleep=no_sleep,
            )
            box.start()
            box.put(start_op(D1))
            box.put(start_op(D2))
            for _ in range(200):
                if box.delivered == 2:
                    break
                await asyncio.sleep(0.01)
            box.put(still_op(D1, 1))  # the analysis made it after the answer came back
            box.put(still_op(D2, 3))
            box.close()
            await box.wait_drained(10)
        await runner.cleanup()
        return box

    box = asyncio.run(body())
    assert box.stills_skipped == 2 and box.stills_failed == 0 and box.dropped == 0
    assert not [p for p in w.api.paths() if p.startswith("/flags/still")]
    assert w.log.getvalue().count('"r1_watch_stills_skipped"') == 1


@pytest.mark.parametrize("value", [None, True, "false", 0, "missing"])
def test_r36_only_stills_exactly_false_skips_any_other_answer_uploads_as_before(value: Any) -> None:
    w = World()
    original = w.api._answer  # noqa: SLF001

    def answer(path: str, body: dict[str, Any]) -> web.Response:
        res = original(path, body)
        if path != "/flags" or value == "missing":
            return res
        import json

        data = json.loads(res.text or "{}")
        data["stills"] = value
        return web.json_response(data)

    w.api._answer = answer  # type: ignore[method-assign]  # noqa: SLF001
    box = asyncio.run(run_outbox(w, [start_op(D1), still_op(D1, 1), end_op(D1)]))
    assert box.stills_uploaded == 1 and box.stills_skipped == 0 and w.api.still_done == [(D1, 1)]
    assert "r1_watch_stills_skipped" not in w.log.getvalue()
