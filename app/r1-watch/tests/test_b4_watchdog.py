"""Task B4, step 4: the event loop is watched and no background task dies silently."""

from __future__ import annotations

import asyncio
import gc
import io
import json
import time
from typing import Any

from conftest import TEST_SECRET
from fake_recall import signed_headers
from test_b4_server import run_plain
from test_server_e2e import BOOKING, until, world, ws_url

from r1_watch.log import StructuredLogger
from r1_watch.watchdog import Supervisor, error_word

SECRET_TEXT = "https://bucket.example/booking/0a1b2c3d?X-Amz-Signature=abc"


def _lines(buf: io.StringIO) -> list[dict[str, Any]]:
    return [json.loads(line) for line in buf.getvalue().splitlines() if line.strip()]


def test_error_words_are_the_class_only() -> None:
    assert error_word(KeyError("x")) == "key_error"
    assert error_word(RuntimeError(SECRET_TEXT)) == "runtime_error"
    assert error_word(None) == "unknown"


def test_a_failed_background_task_is_logged_with_closed_words_and_counted() -> None:
    buf = io.StringIO()
    sup = Supervisor(StructuredLogger(stream=buf))

    async def boom() -> None:
        raise RuntimeError(SECRET_TEXT)

    async def fine() -> int:
        return 1

    async def main() -> None:
        t1 = sup.spawn(boom(), "rebind_loop")
        t2 = sup.spawn(fine(), "health_loop")
        await asyncio.gather(t1, t2, return_exceptions=True)
        await asyncio.sleep(0)

    asyncio.run(main())
    lines = [r for r in _lines(buf) if r["event"] == "r1_watch_task_failed"]
    assert lines == [
        {
            "ts": lines[0]["ts"],
            "level": "error",
            "event": "r1_watch_task_failed",
            "task": "rebind_loop",
            "error": "runtime_error",
            "count": 1,
        }
    ]
    assert sup.failures == 1 and sup.by_task == {"rebind_loop": 1} and sup.running == 0
    assert "bucket" not in buf.getvalue() and "Signature" not in buf.getvalue()


def test_an_unretrieved_task_exception_never_reaches_stderr_with_its_text(capsys: Any) -> None:
    """asyncio's default handler prints the message and the traceback (with the exception's text) to
    stderr; the supervisor's handler logs the class only."""
    buf = io.StringIO()
    sup = Supervisor(StructuredLogger(stream=buf))

    async def boom() -> None:
        raise ValueError(SECRET_TEXT)

    async def main() -> None:
        sup.install()
        asyncio.get_running_loop().create_task(boom())  # nobody keeps or awaits it
        await asyncio.sleep(0.05)
        gc.collect()
        await asyncio.sleep(0.05)

    asyncio.run(main())
    err = capsys.readouterr().err
    assert "bucket" not in err and "Signature" not in err
    rows = [r for r in _lines(buf) if r["event"] == "r1_watch_task_failed"]
    assert rows and rows[0]["task"] == "loop_callback" and rows[0]["error"] == "value_error"


def test_loop_lag_is_measured_and_a_blocked_loop_is_seen_from_its_thread() -> None:
    buf = io.StringIO()
    sup = Supervisor(StructuredLogger(stream=buf))

    async def main() -> None:
        task = sup.spawn(sup.watch_loop(interval_s=0.02), "loop_watchdog")
        await asyncio.sleep(0.1)
        time.sleep(1.2)  # a synchronous call blocks the loop
        await asyncio.sleep(0.1)
        task.cancel()

    sup.start_thread(stall_s=0.5, every_s=0.1)
    asyncio.run(main())
    sup.stop()
    assert sup.loop_lag_max_ms >= 1000 and sup.lag_events >= 1
    assert sup.take_lag_max() >= 1000 and sup.take_lag_max() == 0  # one row's window, then reset
    events = [r["event"] for r in _lines(buf)]
    assert "r1_watch_loop_lag" in events
    assert "r1_watch_loop_blocked" in events and sup.stalls == 1  # once per stall, seen while blocked


def test_a_rebind_loop_that_dies_is_reported_and_the_health_extras_are_on_by_default() -> None:
    """Before step 4 an exception in a call's rebind loop ended re-binding for the rest of the call
    without a word. Now it is logged and counted, and the count and the loop lag reach the health
    rows (contracts v1.7 R30/R34/R35; the strict fake API takes them). ``health_extras=False``
    (``R1_WATCH_HEALTH_EXTRAS=0``) leaves both out: the body is v1.5 exactly."""

    async def body() -> None:
        async with world() as w:
            watcher, url, log = await w.add_watcher(health_every_s=0.2, rebind_every_s=0.1)
            assert w.http is not None
            ws = await w.http.ws_connect(ws_url(url), headers=signed_headers(TEST_SECRET))
            await until(lambda: w.api.epochs.get(BOOKING) == 1 and BOOKING in watcher.sockets)
            api = watcher.sockets[BOOKING].session._api

            async def broken_bind(*_a: Any, **_k: Any) -> Any:
                raise KeyError("bot_participant_id")

            api.bind = broken_bind
            await until(lambda: '"event":"r1_watch_task_failed"' in log.getvalue())
            row = next(r for r in _lines(log) if r["event"] == "r1_watch_task_failed")
            assert row["task"] == "rebind_loop" and row["error"] == "key_error"
            assert watcher.supervisor.failures == 1
            body_on = watcher.sockets[BOOKING].session.health_body("bound")
            assert isinstance(body_on["loop_lag_max_ms"], int) and body_on["task_failures"] == 1
            # the health rows that carried them were taken by the (v1.7) fake API
            await until(lambda: any("task_failures" in h for h in w.api.health))
            assert w.api.unknown_field_errors == 0
            await ws.close()
            await until(lambda: BOOKING not in watcher.sockets)

            watcher2, url2, _log2 = await w.add_watcher(health_every_s=0.2, health_extras=False)
            ws2 = await w.http.ws_connect(ws_url(url2), headers=signed_headers(TEST_SECRET))
            await until(lambda: BOOKING in watcher2.sockets)
            body_off = watcher2.sockets[BOOKING].session.health_body("bound")
            assert "loop_lag_max_ms" not in body_off and "task_failures" not in body_off
            await ws2.close()
            await until(lambda: BOOKING not in watcher2.sockets)
            assert w.api.unknown_field_errors == 0

    run_plain(body())
