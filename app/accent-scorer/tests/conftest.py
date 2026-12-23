"""Shared helpers. No model weights, no network: the encoder, the downloads and the scorer are fakes."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import sys
import threading

from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from accent_scorer.config import Settings  # noqa: E402
from accent_scorer.service import Service  # noqa: E402

HOST = "example.supabase.co"
TOKEN = "test-bearer-" + "0" * 32
KEY = "candidate-key-for-tests"


def signed_url(name: str = "phone-a-egress.mp3", host: str = HOST, scheme: str = "https") -> str:
    return f"{scheme}://{host}/storage/v1/object/sign/recordings_v2/{name}?token=abc"


def make_settings(tmp_path, **over) -> Settings:
    base = dict(token=TOKEN, allowed_host=HOST, heartbeat_s=0.05, wall_limit_s=10.0, tmp_dir=str(tmp_path))
    base.update(over)
    return Settings(**base)


class LogSink:
    def __init__(self):
        self.lines: list[str] = []

    def __call__(self, event: str, **fields):
        self.lines.append(json.dumps({"event": event, **fields}, default=str))

    def events(self, name: str) -> list[dict]:
        return [json.loads(line) for line in self.lines if json.loads(line)["event"] == name]


async def fake_fetch(session, url, dest, max_bytes, is_stopped):
    with open(dest, "wb") as fh:
        fh.write(b"ID3fake-audio")
    return 13


def ok_score(paths, should_stop):
    return {"status": "ok", "score": 0.51234, "speech_seconds": 142.04, "calls": len(paths), "f0_median": 123.4,
            "dropped_leak_seconds": 0.0, "model_version": "xlsr16-s2-p5-v1", "reason": None, "code": None}


def make_service(tmp_path, score_fn=ok_score, load_fn=lambda: None, fetch=fake_fetch, log=None, **over) -> Service:
    return Service(make_settings(tmp_path, **over), score_fn, load_fn, log=log or LogSink(), fetch=fetch)


@contextlib.asynccontextmanager
async def serve(service: Service, wait_loaded: bool = True):
    """A started service with a test client (aiohttp's own test server, on 127.0.0.1)."""
    client = TestClient(TestServer(service.make_app()))
    await client.start_server()
    try:
        if wait_loaded:
            for _ in range(500):
                if service.loaded.is_set():
                    break
                await asyncio.sleep(0.01)
            assert service.loaded.is_set()
        yield client
    finally:
        await client.close()


def run(coro):
    return asyncio.run(coro)


def auth(token: str = TOKEN) -> dict:
    return {"Authorization": f"Bearer {token}"}


async def post_lines(client, body, headers=None) -> tuple[int, dict, list[dict]]:
    resp = await client.post("/v1/score", data=json.dumps(body) if not isinstance(body, bytes) else body,
                             headers=headers if headers is not None else auth())
    text = await resp.text()
    lines = [json.loads(x) for x in text.splitlines() if x.strip()] if resp.status == 200 else []
    return resp.status, dict(resp.headers), lines


def blocking_score(release: threading.Event, started: threading.Event | None = None):
    def fn(paths, should_stop):
        if started is not None:
            started.set()
        while not release.wait(0.01):
            code = should_stop()
            if code:
                return {"status": "failed", "code": code, "calls": 0}
        return ok_score(paths, should_stop)

    return fn
