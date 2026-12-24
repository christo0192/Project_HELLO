"""The HTTP service: GET /healthz and POST /v1/score (contract in README.md, "HTTP contract").

One job at a time. The process listens at once and loads the model in a background thread; a job that
arrives while the model loads is accepted and heartbeats until the model is ready. The response to an
accepted job is NDJSON: `{"type":"hb"}` at once and then every HEARTBEAT_S seconds, then exactly one
result line. Work stops when the client goes away (checked between downloads and between 10 s encoder
windows) or at the wall limit.

Never logged or returned: a URL, the token, the key in clear (a keyed hash is logged), a pitch value,
an exception message.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import hashlib
import hmac
import json
import math
import os
import secrets
import shutil
import tempfile
import threading
import time
from collections.abc import Callable

import aiohttp
from aiohttp import web

from .config import MAX_KEY_CHARS, MAX_URLS, MODEL_VERSION, RETRY_AFTER_S, Settings
from .download import DownloadError, fetch_to_file
from .log import log as default_log
from .urls import url_allowed

STATUSES = ("ok", "too_short", "unusable", "failed")
CODES = ("download_failed", "not_allowed_url", "too_large", "too_long", "decode_failed", "mono_or_empty", "timeout", "internal")
RESULT_KEYS = ("type", "key", "model_version", "status", "score", "speech_seconds", "calls", "code")
LOAD_ATTEMPTS = 3
LOAD_RETRY_S = 5.0
# After the wall limit the encoder thread is given this long to notice the stop before the result is sent.
STOP_GRACE_S = 5.0
# A scoring thread still alive this long after its job's deadline is taken as hung in a native call: the
# process exits so Fly restarts it (otherwise the one slot stays taken and every later job gets 429).
WATCHDOG_S = 60.0
TMP_PREFIX = "job-"

ScoreFn = Callable[[list, Callable[[], "str | None"]], dict]


def key_hash(key: str, secret: str | None) -> str:
    """12 hex of HMAC-SHA256(key) keyed with the service token: log lines cannot be matched to an id list."""
    return hmac.new((secret or "").encode("utf-8"), key.encode("utf-8"), hashlib.sha256).hexdigest()[:12]


def result_line(key: str, status: str, code: str | None = None, score: float | None = None,
                speech_seconds: float | None = None, calls: int | None = None) -> dict:
    return {"type": "result", "key": key, "model_version": MODEL_VERSION, "status": status, "score": score,
            "speech_seconds": speech_seconds, "calls": calls, "code": code}


def map_core(out: dict, key: str) -> dict:
    """The scorer core's dict -> the contract's result line. f0_median, reason and the rest are dropped."""
    status = out.get("status")
    code = out.get("code")
    calls = out.get("calls")
    calls = int(calls) if isinstance(calls, int) and not isinstance(calls, bool) and calls >= 0 else None
    if status == "ok":
        score = out.get("score")
        speech = out.get("speech_seconds")
        if not isinstance(score, (int, float)) or isinstance(score, bool) or not math.isfinite(score):
            return result_line(key, "failed", "internal", calls=calls)
        return result_line(key, "ok", None, score=float(score), speech_seconds=_seconds(speech), calls=calls)
    if status == "too_short":
        return result_line(key, "too_short", None, speech_seconds=_seconds(out.get("speech_seconds")), calls=calls)
    if status == "unusable" and code in ("mono_or_empty", "decode_failed", "too_long"):
        return result_line(key, "unusable", code, calls=calls)
    if status == "failed" and code in CODES and code != "not_allowed_url":
        return result_line(key, "failed", code, calls=calls)
    return result_line(key, "failed", "internal", calls=calls)


def _seconds(value) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0:
        return round(float(value), 1)
    return None


def _json(status: int, body: dict, rid: str, extra: dict | None = None) -> web.Response:
    headers = {"Cache-Control": "no-store", "X-Request-Id": rid}
    if extra:
        headers.update(extra)
    return web.json_response(body, status=status, headers=headers)


def parse_body(raw: bytes) -> tuple[str, list[str]] | None:
    try:
        body = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    if not isinstance(body, dict) or set(body) != {"key", "urls"}:
        return None
    key, urls = body["key"], body["urls"]
    if not isinstance(key, str) or not (1 <= len(key) <= MAX_KEY_CHARS) or not key.isprintable():
        return None
    if not isinstance(urls, list) or not (1 <= len(urls) <= MAX_URLS) or not all(isinstance(u, str) and u for u in urls):
        return None
    return key, urls


class _Job:
    def __init__(self, deadline: float, clock: Callable[[], float]):
        self.deadline = deadline
        self.clock = clock
        self.gone = threading.Event()        # the client went away
        self.future: asyncio.Future | None = None   # the encoder thread's future, once started
        self.shutdown = threading.Event()    # the process is stopping

    def stop_code(self) -> str | None:
        if self.gone.is_set():
            return "cancelled"
        if self.shutdown.is_set():
            return "shutdown"
        if self.clock() > self.deadline:
            return "timeout"
        return None


class _Writer:
    def __init__(self, resp: web.StreamResponse, job: _Job):
        self.resp = resp
        self.job = job
        self.lock = asyncio.Lock()

    async def line(self, obj: dict) -> bool:
        data = (json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8")
        async with self.lock:
            if self.job.gone.is_set():
                return False
            try:
                await self.resp.write(data)
                return True
            except (ConnectionError, RuntimeError, aiohttp.ClientError):
                self.job.gone.set()
                return False


class Service:
    def __init__(self, settings: Settings, score_fn: ScoreFn, load_fn: Callable[[], None],
                 log: Callable[..., None] = default_log, clock: Callable[[], float] = time.monotonic,
                 session_factory: Callable[[], aiohttp.ClientSession] | None = None, fetch=fetch_to_file,
                 exit_fn: Callable[[int], None] = os._exit):
        self.settings = settings
        self.score_fn = score_fn
        self.load_fn = load_fn
        self.log = log
        self.clock = clock
        self.session_factory = session_factory or _default_session
        self.fetch = fetch
        self.exit_fn = exit_fn
        self.loaded = threading.Event()
        self.load_failed = threading.Event()
        self.busy = False
        self.current: _Job | None = None
        self.session: aiohttp.ClientSession | None = None
        self.executor = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="score")

    # ── lifecycle ────────────────────────────────────────────────────────
    def make_app(self) -> web.Application:
        app = web.Application(client_max_size=64 * 1024)
        app.router.add_get("/healthz", self.healthz)
        app.router.add_post("/v1/score", self.score)
        app.on_startup.append(self._on_startup)
        app.on_shutdown.append(self._on_shutdown)
        app.on_cleanup.append(self._on_cleanup)
        return app

    async def _on_startup(self, _app):
        self._clean_tmp_root()
        self.session = self.session_factory()
        threading.Thread(target=self._load_model, name="model-load", daemon=True).start()

    def _clean_tmp_root(self):
        """Remove job folders a previous process left behind (a crash or a watchdog exit)."""
        root = self.settings.tmp_dir or tempfile.gettempdir()
        removed = 0
        try:
            names = os.listdir(root)
        except OSError:
            return
        for name in names:
            path = os.path.join(root, name)
            if name.startswith(TMP_PREFIX) and os.path.isdir(path) and not os.path.islink(path):
                shutil.rmtree(path, ignore_errors=True)
                removed += 1
        if removed:
            self.log("tmp_cleaned", folders=removed)

    async def _on_shutdown(self, _app):
        job = self.current
        if job is not None:
            job.shutdown.set()

    async def _on_cleanup(self, _app):
        if self.session is not None:
            await self.session.close()
        self.executor.shutdown(wait=False, cancel_futures=True)

    def _load_model(self):
        for attempt in range(1, LOAD_ATTEMPTS + 1):
            t0 = time.monotonic()
            try:
                self.load_fn()
            except Exception as exc:  # the type only: a message could carry a path
                self.log("model_load_failed", attempt=attempt, error=type(exc).__name__)
                if attempt < LOAD_ATTEMPTS:
                    time.sleep(LOAD_RETRY_S)
                continue
            self.loaded.set()
            self.log("model_loaded", seconds=round(time.monotonic() - t0, 1), model_version=MODEL_VERSION)
            return
        self.load_failed.set()

    # ── routes ───────────────────────────────────────────────────────────
    async def healthz(self, _request: web.Request) -> web.Response:
        body = {"ok": self.loaded.is_set(), "model_version": MODEL_VERSION, "build": self.settings.build}
        return web.json_response(body, status=200 if self.loaded.is_set() else 503, headers={"Cache-Control": "no-store"})

    @staticmethod
    def _presented(header: str | None) -> bytes | None:
        """The bearer value as bytes, or None for a missing, malformed or unencodable header."""
        if not header or not header.startswith("Bearer "):
            return None
        value = header[len("Bearer "):]
        if not value:
            return None
        try:
            return value.encode("utf-8")
        except UnicodeError:
            return None

    def _authorized(self, presented: bytes | None) -> bool:
        if presented is None:
            return False
        try:
            expected = (self.settings.token or "").encode("utf-8")
        except UnicodeError:
            return False
        return hmac.compare_digest(presented, expected)

    async def score(self, request: web.Request) -> web.StreamResponse:
        rid = secrets.token_hex(6)
        presented = self._presented(request.headers.get("Authorization"))
        if presented is None:
            # Before the configuration check: a caller with no token learns nothing about it.
            self.log("refused", rid=rid, reason="unauthorized")
            return _json(401, {"error": "unauthorized"}, rid)
        if not self.settings.configured:
            self.log("refused", rid=rid, reason="not_configured")
            return _json(503, {"error": "not_configured"}, rid)
        if not self._authorized(presented):
            self.log("refused", rid=rid, reason="unauthorized")
            return _json(401, {"error": "unauthorized"}, rid)
        try:
            raw = await request.read()
        except web.HTTPRequestEntityTooLarge:
            raw = b""
        except (TimeoutError, ConnectionError, aiohttp.ClientError):
            return _json(400, {"error": "bad_body"}, rid)
        parsed = parse_body(raw)
        if parsed is None:
            self.log("refused", rid=rid, reason="bad_body")
            return _json(400, {"error": "bad_body"}, rid)
        if self.busy:
            self.log("refused", rid=rid, reason="busy")
            return _json(429, {"error": "busy"}, rid, {"Retry-After": str(RETRY_AFTER_S)})
        self.busy = True     # no await between the check and this line: one job at a time
        return await self._accepted(request, rid, *parsed)

    # ── one accepted job ─────────────────────────────────────────────────
    async def _accepted(self, request: web.Request, rid: str, key: str, urls: list[str]) -> web.StreamResponse:
        t0 = self.clock()
        job = _Job(t0 + self.settings.wall_limit_s, self.clock)
        self.current = job
        resp = web.StreamResponse(status=200, headers={
            "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "X-Request-Id": rid})
        stats = {"wait_s": 0.0, "download_s": 0.0, "score_s": 0.0, "bytes": 0}
        result = result_line(key, "failed", "internal")
        tmp = None
        hb = None
        writer = None
        hb_done = asyncio.Event()
        try:
            await resp.prepare(request)
            writer = _Writer(resp, job)
            hb = asyncio.create_task(self._heartbeat(request, writer, job, hb_done))
            tmp = tempfile.mkdtemp(prefix=TMP_PREFIX, dir=self.settings.tmp_dir)
            result = await self._run(job, key, urls, tmp, stats)
            hb_done.set()
            await hb                       # the last heartbeat is fully written before the result line
            await writer.line(result)
            try:
                await resp.write_eof()
            except (ConnectionError, RuntimeError, aiohttp.ClientError):
                job.gone.set()
            return resp
        except asyncio.CancelledError:
            job.gone.set()                 # aiohttp cancels the handler when the client goes away
            raise
        except Exception as exc:
            # never the message: it could carry a URL
            self.log("job_error", rid=rid, error=type(exc).__name__)
            result = result_line(key, "failed", "internal")
            # The 200 headers may already be out: stop the heartbeat, then still end with one result line.
            hb_done.set()
            if hb is not None:
                if not hb.done():
                    hb.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await hb
            if writer is not None:
                await writer.line(result)
                with contextlib.suppress(ConnectionError, RuntimeError, aiohttp.ClientError):
                    await resp.write_eof()
            return resp
        finally:
            hb_done.set()
            if hb is not None and not hb.done():
                hb.cancel()
            if tmp is not None:
                shutil.rmtree(tmp, ignore_errors=True)
            speech = result.get("speech_seconds")
            self.log(
                "job", rid=rid, key_hash=key_hash(key, self.settings.token), status=_log_status(result, job), code=result.get("code"),
                speech_s=speech, calls=result.get("calls"), urls=len(urls), bytes=stats["bytes"],
                wait_s=round(stats["wait_s"], 1), download_s=round(stats["download_s"], 1),
                score_s=round(stats["score_s"], 1), total_s=round(self.clock() - t0, 1),
                speech_capped=bool(isinstance(speech, float) and speech >= self.settings.max_speech_s - 0.05),
                client_gone=job.gone.is_set(),
            )
            fut = job.future
            if fut is not None and not fut.done():
                # The encoder thread has not reached a stop check yet: it keeps the slot until it ends,
                # and a watchdog ends the process if it is still running WATCHDOG_S after the deadline.
                fut.add_done_callback(lambda _f: self._release())
                delay = max(job.deadline + WATCHDOG_S - self.clock(), 0.0)
                asyncio.get_running_loop().call_later(delay, self._watchdog, fut, rid)
            else:
                self._release()

    def _watchdog(self, fut, rid: str):
        if not fut.done():
            self.log("watchdog_exit", rid=rid, reason="scoring_thread_hung")
            self.exit_fn(1)

    async def _heartbeat(self, request: web.Request, writer: _Writer, job: _Job, done: asyncio.Event):
        while not done.is_set():
            transport = request.transport
            if transport is None or transport.is_closing():
                job.gone.set()
                return
            if not await writer.line({"type": "hb"}):
                return
            try:
                await asyncio.wait_for(done.wait(), timeout=self.settings.heartbeat_s)
            except TimeoutError:
                pass

    def _stopped_result(self, key: str, job: _Job) -> dict:
        code = job.stop_code()
        return result_line(key, "failed", "timeout" if code == "timeout" else "internal")

    async def _run(self, job: _Job, key: str, urls: list[str], tmp: str, stats: dict) -> dict:
        """Returns the result line."""
        host = self.settings.allowed_host
        if not all(url_allowed(u, host) for u in urls):
            return result_line(key, "failed", "not_allowed_url")

        t = self.clock()
        while not self.loaded.is_set():
            if self.load_failed.is_set():
                return result_line(key, "failed", "internal")
            if job.stop_code():
                return self._stopped_result(key, job)
            await asyncio.sleep(0.2)
        stats["wait_s"] = self.clock() - t

        t = self.clock()
        paths = []
        assert self.session is not None
        for i, url in enumerate(urls):
            if job.stop_code():
                return self._stopped_result(key, job)
            dest = os.path.join(tmp, f"call-{i}.audio")
            remaining = job.deadline - self.clock()
            try:
                stats["bytes"] += await asyncio.wait_for(
                    self.fetch(self.session, url, dest, self.settings.max_file_bytes, lambda: job.stop_code() is not None),
                    timeout=max(remaining, 0.01))
            except TimeoutError:
                return result_line(key, "failed", "timeout")
            except DownloadError as exc:
                if exc.code == "stopped":
                    return self._stopped_result(key, job)
                return result_line(key, "failed", exc.code if exc.code in CODES else "download_failed")
            paths.append(dest)
        stats["download_s"] = self.clock() - t

        t = self.clock()
        loop = asyncio.get_running_loop()
        fut = loop.run_in_executor(self.executor, self.score_fn, paths, job.stop_code)
        job.future = fut
        remaining = job.deadline - self.clock() + STOP_GRACE_S
        done, _ = await asyncio.wait({fut}, timeout=max(remaining, 0.01))
        stats["score_s"] = self.clock() - t
        if not done:
            # The thread has not reached a stop check yet: answer now (it keeps the slot until it ends).
            return result_line(key, "failed", "timeout")
        try:
            out = fut.result()
        except Exception:
            return result_line(key, "failed", "internal")
        if not isinstance(out, dict):
            return result_line(key, "failed", "internal")
        if out.get("code") in ("cancelled", "shutdown"):
            return self._stopped_result(key, job)
        return map_core(out, key)

    def _release(self):
        self.current = None
        self.busy = False


def _log_status(result: dict, job: _Job) -> str:
    if job.gone.is_set():
        return "cancelled"        # log only: the client was not there for the result line
    return str(result.get("status"))


def _default_session() -> aiohttp.ClientSession:
    return aiohttp.ClientSession(
        trust_env=False,
        auto_decompress=False,
        headers={"Accept-Encoding": "identity", "User-Agent": "accent-scorer"},
        connector=aiohttp.TCPConnector(limit=2),
    )
