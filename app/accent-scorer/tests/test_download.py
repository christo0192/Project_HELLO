"""fetch_to_file against a local test server: byte cap while streaming, no redirects, status codes."""

from __future__ import annotations

import os

import aiohttp
import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer
from conftest import run

from accent_scorer.download import DownloadError, fetch_to_file


def make_app(hits: list[str]) -> web.Application:
    async def small(request):
        hits.append(request.path)
        return web.Response(body=b"a" * 1000)

    async def declared_big(request):
        hits.append(request.path)
        return web.Response(body=b"a" * 5000)

    async def chunked_big(request):
        hits.append(request.path)
        resp = web.StreamResponse()
        resp.enable_chunked_encoding()
        await resp.prepare(request)
        for _ in range(10):
            await resp.write(b"b" * 1000)
        await resp.write_eof()
        return resp

    async def redirect(request):
        hits.append(request.path)
        raise web.HTTPFound("/target")

    async def target(request):
        hits.append(request.path)
        return web.Response(body=b"never")

    async def missing(request):
        hits.append(request.path)
        return web.Response(status=404, body=b"no")

    async def empty(request):
        hits.append(request.path)
        return web.Response(body=b"")

    app = web.Application()
    for path, fn in (("/small", small), ("/declared", declared_big), ("/chunked", chunked_big), ("/redirect", redirect),
                     ("/target", target), ("/missing", missing), ("/empty", empty)):
        app.router.add_get(path, fn)
    return app


def fetch(path: str, tmp_path, max_bytes: int = 2000, stopped=lambda: False):
    hits: list[str] = []

    async def go():
        server = TestServer(make_app(hits))
        await server.start_server()
        try:
            async with aiohttp.ClientSession(trust_env=False) as session:
                dest = os.path.join(tmp_path, "f.audio")
                try:
                    n = await fetch_to_file(session, str(server.make_url(path)), dest, max_bytes, stopped)
                    return n, None
                except DownloadError as exc:
                    return None, exc.code
        finally:
            await server.close()

    n, code = run(go())
    return n, code, hits


def test_a_small_file_is_written_privately(tmp_path):
    n, code, _ = fetch("/small", tmp_path)
    assert (n, code) == (1000, None)
    dest = os.path.join(tmp_path, "f.audio")
    assert os.path.getsize(dest) == 1000
    if os.name == "posix":
        assert os.stat(dest).st_mode & 0o077 == 0


def test_a_declared_length_over_the_cap_is_too_large(tmp_path):
    assert fetch("/declared", tmp_path, max_bytes=2000)[1] == "too_large"


def test_the_cap_is_enforced_while_streaming_without_a_length(tmp_path):
    assert fetch("/chunked", tmp_path, max_bytes=2500)[1] == "too_large"


def test_a_redirect_is_never_followed(tmp_path):
    _, code, hits = fetch("/redirect", tmp_path)
    assert code == "download_failed"
    assert hits == ["/redirect"]


@pytest.mark.parametrize("path", ["/missing", "/empty"])
def test_non_200_and_empty_bodies_fail(tmp_path, path):
    assert fetch(path, tmp_path)[1] == "download_failed"


def test_a_stop_request_ends_the_download(tmp_path):
    assert fetch("/chunked", tmp_path, max_bytes=100_000, stopped=lambda: True)[1] == "stopped"


def test_an_unreachable_host_is_download_failed_with_no_text(tmp_path):
    async def go():
        async with aiohttp.ClientSession(trust_env=False) as session:
            try:
                await fetch_to_file(session, "http://127.0.0.1:9/nothing", os.path.join(tmp_path, "f"), 10, lambda: False)
            except DownloadError as exc:
                return exc.code, str(exc)

    code, text = run(go())
    assert code == "download_failed" and text == "download_failed"
