"""The independent tester's defect tests for the watcher half of "she sees" (D1-D5), moved into
the suite with their fixes. Each failed on 1d1d3f3f. Changes from the tester's file are marked
``CHANGED (fix):`` where they are; the last tests are new, for the parts of the D3 fix the tester's
test does not reach (the session's re-bind and the failing-run back-off).
"""

from __future__ import annotations

import asyncio
import threading
import time
from dataclasses import replace
from typing import Any

import pytest

# CHANGED (fix): the tester's absolute sys.path lines are gone; the suite already imports from tests/
import test_scene_notes_independent as t
from test_scene_notes_independent import (
    KEY,
    Client,
    answer,
    complete_note,
    finish,
    first_note,
    kept_note,
    make,
    model_server,  # noqa: F401 - the fixture
    run,
    settings,
    until,
)

from r1_watch import scene_notes as sn
from r1_watch.config import scene_settings

# ── D1: a non-finite number in two scene settings crashes start-up, even with the switch off ──


@pytest.mark.parametrize("name", ["R1_WATCH_SCENE_PERIOD_S", "R1_WATCH_SCENE_MAX_NOTES"])
@pytest.mark.parametrize("value", ["nan", "inf", "-inf", "1e400"])
def test_d1_a_non_finite_scene_number_is_a_warning_never_a_crash(name: str, value: str) -> None:
    env = {"R1_WATCH_SCENE": "off", name: value}
    got = scene_settings(env)  # raises ValueError / OverflowError today
    assert got is not None


# ── D2: a model that trickles its answer holds the call (and its thread) far past the bound ──


def test_d2_a_trickling_model_is_cut_at_the_timeout(model_server) -> None:  # type: ignore[no-untyped-def]  # noqa: F811
    def drip(req) -> None:  # type: ignore[no-untyped-def]
        req.send_response(200)
        req.send_header("Content-Type", "application/json")
        req.send_header("Content-Length", "4000")
        req.end_headers()
        for _ in range(16):  # one byte every 0.4 s: every single read is well inside the timeout
            req.wfile.write(b" ")
            req.wfile.flush()
            time.sleep(0.4)

    server = model_server(drip)
    client = sn.SceneClient(server.base, KEY, "deepseek-flash")
    began = time.monotonic()
    got = client.call(b"\xff\xd8jpeg", 1.0)
    took = time.monotonic() - began
    assert got.word in ("timeout", "error")
    assert took < 2.0, f"one model call took {took:.1f} s with a 1.0 s timeout"


def test_d2_trickling_calls_keep_the_four_scene_threads_busy_after_the_dispatcher_gave_up() -> None:
    async def main() -> None:
        stuck = threading.Event()

        class Trickle:
            model = "deepseek-flash"
            calls = 0

            def call(self, jpeg: bytes, timeout_s: float) -> sn.CallAnswer:
                Trickle.calls += 1
                if Trickle.calls > 4:
                    # CHANGED (fix): the 5th call is a good model call, so "ok" proves it really
                    # ran on a fresh thread (the tester's version answered every call "timeout")
                    return t.ok_call(answer())
                stuck.wait(10)  # what SceneClient did against a trickling server (see above)
                return sn.CallAnswer("timeout")

        disp = sn.SceneDispatcher(settings(timeout_s=0.3), Trickle(), clock=t.Clock())
        got: list[str] = []
        for _ in range(4):
            disp.submit(sn.SceneJob("periodic", t.scene_rgb(), lambda o: got.append(o.word)))
        await until(lambda: len(got) == 4, timeout=5)
        # every note "timed out" at 1.3 s, yet the next one cannot even start: all 4 threads are held
        later: list[str] = []
        disp.submit(sn.SceneJob("look", t.scene_rgb(), lambda o: later.append(o.word)))
        try:
            await until(lambda: len(later) == 1, timeout=3)
            assert later == ["ok"], later  # a good model call should run; it times out unstarted
        finally:
            stuck.set()
            disp.close()

    run(main)


# ── D3: vision switched off mid-call never stops a worker whose notes fail ──


def test_d3_vision_off_stops_model_calls_even_when_every_note_fails() -> None:
    async def main() -> None:
        h = make(client=Client(*(["not json"] * 50)))
        h.api.note_answers = [(404, {"error": "not_found"})] * 50  # the API's answer once vision is off
        t.start(h)
        await first_note(h)  # bad_note: nothing is posted, so the 404 is never seen
        # CHANGED (fix): the session's next re-bind no longer carries ``scene``; LiveSession calls
        # this (tested below through the real re-bind loop), and a note is completed only when one
        # was started
        h.w.vision_off()
        for _ in range(10):  # 200 s more of the call with vision off on the API
            h.clock.advance(20)
            h.w.step()
            if h.w._flight is not None:
                await complete_note(h)
        assert h.client.calls <= 2, f"{h.client.calls} model calls after vision was switched off; no post ever learnt it"
        await finish(h)

    run(main)


# ── D4: the keep store drops a note whose upload is queued; keep said "queued" ──


def test_d4_a_queued_keep_is_uploaded_even_when_newer_notes_fill_the_store() -> None:
    async def main() -> None:
        h = make()
        h.api.url_answers = ["hang"]  # the first upload takes a while
        t.start(h)
        ids = [await kept_note(h, advance=2.5) for _ in range(20)]
        assert h.w.keep(ids[0]) == (True, None)  # in flight (hangs)
        await until(lambda: len(h.api.urls) == 1)
        assert h.w.keep(ids[1]) == (True, None)  # queued behind it
        await kept_note(h, advance=2.5)  # a 21st note evicts the one in flight (harmless: it is held)
        await kept_note(h, advance=2.5)  # a 22nd note evicts the QUEUED one
        assert ids[1] in h.w._store, "the queued keep was evicted; it will be skipped silently"
        await finish(h)

    run(main)


# ── D5: an erase does not stop an upload already in flight ──


def test_d5_erase_stops_the_upload_in_flight() -> None:
    async def main() -> None:
        h = make()
        gate = asyncio.Event()
        real = h.api.scene_still_url

        async def slow_url(body):  # type: ignore[no-untyped-def]
            await gate.wait()
            return await real(body)

        h.api.scene_still_url = slow_url  # type: ignore[method-assign]
        t.start(h)
        note_id = await kept_note(h)
        h.w.keep(note_id)
        await asyncio.sleep(0)  # the upload loop picks it up
        await until(lambda: h.w._uploading)
        h.w.erase()
        gate.set()
        await until(lambda: not h.w._uploading)
        assert h.api.puts == [] and h.api.dones == [], "bytes went to storage after the erase"
        await finish(h)

    run(main)


# ── new: the parts of the D2 / D3 fixes the tester's tests do not reach ──


def test_d2_a_model_that_never_answers_is_cut_at_the_timeout(model_server) -> None:  # type: ignore[no-untyped-def]  # noqa: F811
    def silent(req) -> None:  # type: ignore[no-untyped-def]
        time.sleep(4.0)  # never a byte back within the call's time

    server = model_server(silent)
    client = sn.SceneClient(server.base, KEY, "deepseek-flash")
    began = time.monotonic()
    got = client.call(b"\xff\xd8jpeg", 1.0)
    took = time.monotonic() - began
    assert got.word == "timeout"
    assert took < 2.0, f"one model call took {took:.1f} s with a 1.0 s timeout"


def test_d2_an_answer_past_256_kb_is_an_error_not_a_hang(model_server) -> None:  # type: ignore[no-untyped-def]  # noqa: F811
    def huge(req) -> None:  # type: ignore[no-untyped-def]
        req.send_response(200)
        req.send_header("Content-Type", "application/json")
        req.send_header("Content-Length", str(400 * 1024))
        req.end_headers()
        req.wfile.write(b" " * (400 * 1024))

    server = model_server(huge)
    got = sn.SceneClient(server.base, KEY, "deepseek-flash").call(b"\xff\xd8jpeg", 2.0)
    assert got.word == "error"


def test_d3_a_failing_run_tries_at_most_once_a_minute() -> None:
    async def main() -> None:
        h = make(client=Client(*(["not json"] * 50)))
        t.start(h)
        await first_note(h)
        for _ in range(2):  # two more failures 20 s apart: three in a row
            h.clock.advance(20)
            h.w.step()
            await complete_note(h)
        assert h.client.calls == 3
        for _ in range(5):  # 50 s more: no try yet (60 s from the last start)
            h.clock.advance(10)
            h.w.step()
            assert h.w._flight is None
        h.clock.advance(10)
        h.w.step()
        assert h.w._flight is not None  # 60 s on: one more try
        await complete_note(h)
        assert h.client.calls == 4
        assert h.w.look("q1") == (True, None)  # a look is still served in a failing run
        h.clock.advance(2)
        h.w.step()
        assert h.w._flight is not None
        await finish(h)

    run(main)


def test_d3_a_rebind_without_scene_stops_the_worker_and_a_later_one_never_starts_it() -> None:
    import io

    from fake_api import FakeApi

    from r1_watch.api_client import ApiResponse
    from r1_watch.contracts import SceneBind
    from r1_watch.log import StructuredLogger
    from r1_watch.pipeline import PipelineDeps
    from r1_watch.session import LiveSession
    from r1_watch.testing import default_bind, fake_vad

    async def main() -> None:
        bind = replace(default_bind(), scene=SceneBind(True))
        fake = FakeApi("s" * 40, bind.recall_bot_id)
        fake.known.add(bind.booking_id)
        fake.epochs[bind.booking_id] = bind.epoch
        bodies: list[dict[str, Any]] = [
            fake._bind_body(bind.booking_id),
            {**fake._bind_body(bind.booking_id), "scene": {"second_person": True}},
        ]

        class Api(t.Api):
            async def bind(self, booking_id: str, **kw: Any) -> ApiResponse:
                return ApiResponse("ok", 200, bodies.pop(0) if bodies else fake._bind_body(booking_id))

        disp = sn.SceneDispatcher(settings(), Client())
        session = LiveSession(
            bind,
            deps=PipelineDeps(vad=fake_vad()),
            api=Api(),  # type: ignore[arg-type]
            allowed_hosts=frozenset(),
            log=StructuredLogger(stream=io.StringIO()),
            request_close=lambda code, word: None,
            rebind_every_s=0.01,
            scene=disp,
        )
        worker = session.scene
        assert worker is not None and not worker.stopped
        worker._store["1-1"] = t.sn._Kept(b"\xff\xd8x\xff\xd9", {}, "first", "deepseek-flash", 1, 1, 1, 0.0)
        task = asyncio.get_running_loop().create_task(session._rebind_loop())
        try:
            await until(lambda: worker.stopped)
            assert worker._store == {} and worker.look("q1") == (False, "off")
            await until(lambda: not bodies)  # the next re-bind carries scene again
            await asyncio.sleep(0.05)
            assert session.scene is worker and worker.stopped  # never started again
        finally:
            task.cancel()
            disp.close()

    run(main)
