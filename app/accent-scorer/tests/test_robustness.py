"""Failures after the 200 headers, the watchdog, start-up clean-up, the real default session, a hung
download, and the keyed log hash."""

from __future__ import annotations

import asyncio
import gzip
import hashlib
import hmac
import os
import threading

from aiohttp import web
from aiohttp.test_utils import TestServer
from conftest import KEY, TOKEN, LogSink, auth, make_service, ok_score, post_lines, run, serve, signed_url

from accent_scorer import service as service_module
from accent_scorer.download import fetch_to_file
from accent_scorer.service import RESULT_KEYS, _default_session, key_hash

BODY = {"key": KEY, "urls": [signed_url()]}


def test_a_failure_after_the_headers_still_ends_with_one_result_line(tmp_path):
    log = LogSink()
    missing_root = tmp_path / "no-such-dir" / "deeper"     # mkdtemp fails after the 200 headers went out
    service = make_service(tmp_path, log=log, tmp_dir=str(missing_root))

    async def go():
        async with serve(service) as client:
            return await post_lines(client, BODY)

    status, _, lines = run(go())
    assert status == 200                                    # the headers were already sent
    assert all(x == {"type": "hb"} for x in lines[:-1])
    assert tuple(lines[-1]) == RESULT_KEYS
    assert (lines[-1]["status"], lines[-1]["code"]) == ("failed", "internal")
    assert sum(1 for x in lines if x.get("type") == "result") == 1
    assert log.events("job_error") and not service.busy


def test_an_exception_in_run_still_ends_with_one_result_line(tmp_path, monkeypatch):
    service = make_service(tmp_path)

    async def broken_run(*args, **kwargs):
        await asyncio.sleep(0.12)
        raise RuntimeError("boom https://example.supabase.co/x")

    monkeypatch.setattr(service, "_run", broken_run)

    async def go():
        async with serve(service) as client:
            return await post_lines(client, BODY)

    status, _, lines = run(go())
    assert status == 200 and lines[-1]["code"] == "internal"
    assert all(x == {"type": "hb"} for x in lines[:-1]) and len(lines) >= 2


def test_the_watchdog_exits_when_the_scoring_thread_hangs(tmp_path, monkeypatch):
    monkeypatch.setattr(service_module, "STOP_GRACE_S", 0.05)
    monkeypatch.setattr(service_module, "WATCHDOG_S", 0.2)
    release = threading.Event()
    exits: list[int] = []
    log = LogSink()

    def hung(paths, should_stop):
        release.wait(5)                  # a native call that never checks should_stop
        return ok_score(paths, should_stop)

    service = make_service(tmp_path, score_fn=hung, wall_limit_s=0.2, log=log)
    service.exit_fn = exits.append

    async def go():
        async with serve(service) as client:
            first = await post_lines(client, BODY)
            await asyncio.sleep(0.6)
            return first

    first = run(go())
    release.set()
    assert first[2][-1]["code"] == "timeout"
    assert exits == [1]
    assert log.events("watchdog_exit")


def test_the_watchdog_stays_quiet_when_the_thread_ends_in_time(tmp_path, monkeypatch):
    monkeypatch.setattr(service_module, "STOP_GRACE_S", 0.05)
    monkeypatch.setattr(service_module, "WATCHDOG_S", 0.5)
    release = threading.Event()
    exits: list[int] = []

    def slow(paths, should_stop):
        release.wait(5)
        return ok_score(paths, should_stop)

    service = make_service(tmp_path, score_fn=slow, wall_limit_s=0.2)
    service.exit_fn = exits.append

    async def go():
        async with serve(service) as client:
            await post_lines(client, BODY)
            release.set()
            await asyncio.sleep(0.9)

    run(go())
    assert exits == [] and not service.busy


def test_start_up_removes_job_folders_left_behind(tmp_path):
    old = tmp_path / "job-leftover"
    old.mkdir()
    (old / "call-0.audio").write_bytes(b"x")
    keep = tmp_path / "not-ours"
    keep.mkdir()
    log = LogSink()

    async def go():
        async with serve(make_service(tmp_path, log=log)):
            pass

    run(go())
    assert not old.exists() and keep.exists()
    assert log.events("tmp_cleaned")[0]["folders"] == 1


def test_the_wall_limit_ends_a_hung_download(tmp_path):
    async def hanging_fetch(*args):
        await asyncio.sleep(30)

    service = make_service(tmp_path, fetch=hanging_fetch, wall_limit_s=0.3)

    async def go():
        async with serve(service) as client:
            return await post_lines(client, BODY)

    status, _, lines = run(go())
    assert (lines[-1]["status"], lines[-1]["code"]) == ("failed", "timeout")
    assert not service.busy


def test_the_real_default_session_never_decompresses_and_asks_for_identity(tmp_path, monkeypatch):
    seen = {}
    raw = gzip.compress(b"ID3" + b"\x00" * 4000)
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")    # must be ignored (trust_env=False)
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")

    async def handler(request):
        seen["accept_encoding"] = request.headers.get("Accept-Encoding")
        return web.Response(body=raw, headers={"Content-Encoding": "gzip"})

    async def go():
        app = web.Application()
        app.router.add_get("/f", handler)
        server = TestServer(app)
        await server.start_server()
        session = _default_session()
        try:
            assert session.trust_env is False and session.auto_decompress is False
            dest = os.path.join(tmp_path, "f.audio")
            n = await fetch_to_file(session, str(server.make_url("/f")), dest, 1_000_000, lambda: False)
            with open(dest, "rb") as fh:
                return n, fh.read()
        finally:
            await session.close()
            await server.close()

    n, body = run(go())
    assert seen["accept_encoding"] == "identity"
    assert n == len(raw) and body == raw          # the compressed bytes, counted against the cap as sent


def test_a_gzip_bomb_counts_its_compressed_size_against_the_cap(tmp_path):
    raw = gzip.compress(b"\x00" * 5_000_000)     # tiny on the wire, 5 MB if it were decompressed

    async def handler(request):
        return web.Response(body=raw, headers={"Content-Encoding": "gzip"})

    async def go():
        app = web.Application()
        app.router.add_get("/f", handler)
        server = TestServer(app)
        await server.start_server()
        session = _default_session()
        try:
            dest = os.path.join(tmp_path, "f.audio")
            await fetch_to_file(session, str(server.make_url("/f")), dest, 100_000, lambda: False)
            return os.path.getsize(dest)
        finally:
            await session.close()
            await server.close()

    assert run(go()) == len(raw) < 100_000


def test_the_log_hash_is_keyed_with_the_token():
    want = hmac.new(TOKEN.encode(), KEY.encode(), hashlib.sha256).hexdigest()[:12]
    assert key_hash(KEY, TOKEN) == want
    assert key_hash(KEY, TOKEN) != hashlib.sha256(KEY.encode()).hexdigest()[:12]
    assert key_hash(KEY, TOKEN) != key_hash(KEY, TOKEN + "x")


def test_healthz_reports_the_build(tmp_path):
    async def go():
        async with serve(make_service(tmp_path, build="abc123def456")) as client:
            resp = await client.get("/healthz")
            return await resp.json()

    assert run(go())["build"] == "abc123def456"


def test_the_healthcheck_tool_checks_the_build():
    from accent_scorer.config import MODEL_VERSION
    from accent_scorer.healthcheck import check

    good = {"ok": True, "model_version": MODEL_VERSION, "build": "abc"}
    assert check(good, None) and check(good, "abc")
    assert not check(good, "other")
    assert not check({**good, "ok": False}, "abc")
    assert not check({**good, "model_version": "x"}, None)


def test_auth_header_is_needed_for_scoring_only(tmp_path):
    async def go():
        async with serve(make_service(tmp_path)) as client:
            a = await client.post("/v1/score", json=BODY)
            b = await client.post("/v1/score", json=BODY, headers=auth())
            return a.status, b.status

    assert run(go()) == (401, 200)
