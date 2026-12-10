"""HTTP and websocket server (contracts section 4, design 1.6).

Library: aiohttp (Apache-2.0). One well-maintained dependency gives the HTTP routes with bodies,
the websocket upgrade with access to the request headers BEFORE the upgrade is accepted (the
Recall signature is checked first), a per-message size cap, ping/pong heartbeats, and the HTTP
client used for the API. ``websockets`` alone cannot serve POST routes.

Routes:
- ``GET /healthz`` -> 200 ``ok`` (no auth, no detail)
- ``POST /v1/wake`` -> 202 ``{"waking":true}``; ``GET /v1/ready`` (bearer)
- ``GET /v1/recall/<booking_id>/`` websocket: rate limit -> Recall signature (empty payload, +-5 min)
  -> lowercase UUID -> engines ready -> capacity (12) -> bind (new socket, epoch fence) -> upgrade
- ``POST /v1/capture/delete`` (bearer): deletes the booking's temporary capture (idempotent)
- ``/v1/postcall*`` and ``/v1/compose*`` (bearer): 501 ``{"error":"not_built"}``
Inbound bearer: ``R1_WATCH_INBOUND_SECRET``, constant time; a mismatch is 401 with no body.
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import aiohttp
from aiohttp import web

from .api_client import ApiClient
from .capture import CaptureStore
from .config import Settings
from .contracts import UUID_RE, BindInfo, BindParseError, parse_bind
from .engines import EngineSet
from .log import StructuredLogger
from .pipeline import PipelineDeps
from .security import FailureLimiter, bearer_ok
from .session import LiveSession
from .signature import SIGNATURE_HEADER_NAMES, headers_from_multidict, verify

MAX_BODY_BYTES = 64 * 1024
HEARTBEAT_S = 30.0
WAKE_FRESH_S = 15 * 60
SHUTDOWN_DRAIN_S = 120.0
CLOSE_SUPERSEDED = 4001
CLOSE_SHUTDOWN = 1012  # "service restart": Recall reconnects, through Fly, to the other machine


@dataclass
class _Socket:
    ws: web.WebSocketResponse
    session: LiveSession
    epoch: int
    close_reason: str | None = None


@dataclass
class Lifecycle:
    """Idle exit (design 1.6): only when /live is empty and nothing has run for ``idle_exit_s``."""

    idle_exit_s: float
    unreadable_exit_s: float
    clock: Callable[[], float] = time.monotonic
    last_busy: float = field(default=0.0)
    live_nonempty: bool = True  # unknown until the first successful poll counts as busy
    live_ok_at: float | None = None
    live_fail_since: float | None = None

    def __post_init__(self) -> None:
        self.last_busy = self.clock()

    def touch(self) -> None:
        self.last_busy = self.clock()

    def poll_result(self, ok: bool, nonempty: bool) -> None:
        now = self.clock()
        if ok:
            self.live_ok_at = now
            self.live_fail_since = None
            self.live_nonempty = nonempty
            if nonempty:
                self.last_busy = now
        elif self.live_fail_since is None:
            self.live_fail_since = now

    def should_exit(self, busy: bool) -> str | None:
        now = self.clock()
        if busy:
            self.last_busy = now
            return None
        if now - self.last_busy < self.idle_exit_s:
            return None
        if self.live_fail_since is not None:
            return "live_unreadable" if now - self.live_fail_since >= self.unreadable_exit_s else None
        if self.live_ok_at is None or self.live_nonempty:
            return None
        return "idle"


class Watcher:
    def __init__(
        self,
        settings: Settings,
        engines: EngineSet,
        deps_factory: Callable[[BindInfo], PipelineDeps],
        log: StructuredLogger,
        *,
        wall_ms: Callable[[], int] = lambda: int(time.time() * 1000),
        clock: Callable[[], float] = time.monotonic,
        limiter: FailureLimiter | None = None,
        lifecycle: Lifecycle | None = None,
        capture: CaptureStore | None = None,
    ) -> None:
        self.settings = settings
        self.engines = engines
        self._deps_factory = deps_factory
        self.log = log
        self._wall = wall_ms
        self._clock = clock
        self.limiter = limiter or FailureLimiter(clock=clock)
        self.lifecycle = lifecycle or Lifecycle(settings.idle_exit_s, settings.live_unreadable_exit_s, clock=clock)
        self.capture = capture
        self.sockets: dict[str, _Socket] = {}
        self._reserved = 0
        self._draining: set[LiveSession] = set()
        self._wake_at: float | None = None
        self._wake_failed = False
        self.http: aiohttp.ClientSession | None = None
        self.api: ApiClient | None = None
        self.shutting_down = False
        self.exit_reason: str | None = None
        self.exit_event = asyncio.Event()
        self._poll_now = asyncio.Event()
        self._tasks: list[asyncio.Task[Any]] = []

    # ── app ─────────────────────────────────────────────────────────────

    def build_app(self) -> web.Application:
        app = web.Application(client_max_size=MAX_BODY_BYTES, middlewares=[self._errors])
        app.router.add_get("/healthz", self.healthz)
        app.router.add_post("/v1/wake", self.wake)
        app.router.add_get("/v1/ready", self.ready)
        app.router.add_get("/v1/recall/{booking_id}/", self.recall_ws)
        app.router.add_post("/v1/capture/delete", self.capture_delete)
        app.router.add_post("/v1/postcall", self.not_built)
        app.router.add_get("/v1/postcall/{job_id}", self.not_built)
        app.router.add_post("/v1/compose", self.not_built)
        app.router.add_get("/v1/compose/{job_id}", self.not_built)
        app.on_startup.append(self._on_startup)
        app.on_cleanup.append(self._on_cleanup)
        return app

    @web.middleware
    async def _errors(self, request: web.Request, handler: Callable[[web.Request], Any]) -> web.StreamResponse:
        try:
            return await handler(request)
        except web.HTTPNotFound:
            return web.json_response({"error": "not_found"}, status=404)
        except web.HTTPMethodNotAllowed:
            return web.json_response({"error": "not_found"}, status=404)
        except web.HTTPRequestEntityTooLarge:
            return web.json_response({"error": "invalid_request", "field": "body"}, status=413)

    async def _on_startup(self, app: web.Application) -> None:
        self.http = aiohttp.ClientSession(auto_decompress=True)
        self.api = ApiClient(self.settings.api_url, self.settings.service_secret, self.http)
        self._tasks.append(asyncio.get_running_loop().create_task(self._live_loop()))

    async def _on_cleanup(self, app: web.Application) -> None:
        for task in self._tasks:
            task.cancel()
        if self.http is not None:
            await self.http.close()

    def _authorized(self, request: web.Request) -> bool:
        ok = bearer_ok(request.headers.get("Authorization"), self.settings.inbound_secret)
        if not ok:
            self.log.warn("r1_watch_auth_reject", route=_route_word(request.path))
        return ok

    # ── simple routes ───────────────────────────────────────────────────

    async def healthz(self, request: web.Request) -> web.Response:
        return web.Response(text="ok", content_type="text/plain")

    async def wake(self, request: web.Request) -> web.Response:
        if not self._authorized(request):
            return web.Response(status=401)
        self._wake_at = self._clock()
        self._wake_failed = False
        self.lifecycle.touch()
        self._poll_now.set()
        self.log.info("r1_watch_wake", ready=self.engines.ready)
        return web.json_response({"waking": True}, status=202)

    async def ready(self, request: web.Request) -> web.Response:
        if not self._authorized(request):
            return web.Response(status=401)
        return web.json_response(
            {
                "ready": self.engines.ready and not self.shutting_down,
                "version": self.settings.build,
                "machine": self.settings.machine_id,
                "engines": self.engines.status(),
            }
        )

    async def not_built(self, request: web.Request) -> web.Response:
        if not self._authorized(request):
            return web.Response(status=401)
        return web.json_response({"error": "not_built"}, status=501)

    async def capture_delete(self, request: web.Request) -> web.Response:
        if not self._authorized(request):
            return web.Response(status=401)
        try:
            body = await request.json()
        except (ValueError, UnicodeDecodeError):
            return web.json_response({"error": "invalid_request", "field": "body"}, status=400)
        if not isinstance(body, dict):
            return web.json_response({"error": "invalid_request", "field": "body"}, status=400)
        for key in body:
            if key != "booking_id":
                return web.json_response({"error": "invalid_request", "field": key if _safe_field(key) else "body"}, status=400)
        if not isinstance(body.get("booking_id"), str) or not UUID_RE.match(body["booking_id"]):
            return web.json_response({"error": "invalid_request", "field": "booking_id"}, status=400)
        had = False
        if self.capture is not None:
            had = await asyncio.to_thread(self.capture.delete, body["booking_id"])
        self.log.info("r1_watch_capture_deleted", had_capture=had)
        return web.json_response({"deleted": True})

    # ── websocket ───────────────────────────────────────────────────────

    def _client_ip(self, request: web.Request) -> str:
        ip = request.headers.get("Fly-Client-IP") or request.remote or "unknown"
        return ip[:64]

    def prewake_word(self) -> str:
        if self._wake_at is None or self._clock() - self._wake_at > WAKE_FRESH_S:
            return "none"
        return "failed" if self._wake_failed else "ok"

    async def recall_ws(self, request: web.Request) -> web.StreamResponse:
        ip = self._client_ip(request)
        if self.limiter.blocked(ip):
            self.log.warn("r1_watch_rate_limited")
            return web.Response(status=429)
        result = verify(
            b"",
            headers_from_multidict(lambda n: request.headers.getall(n, []), SIGNATURE_HEADER_NAMES),
            self.settings.recall_key,
            now_ms=self._wall,
            allow_empty_body=True,
        )
        if not result.ok:
            self.limiter.record_failure(ip)
            self.log.warn("r1_watch_sig_reject", reason=result.reason or "unknown")
            return web.Response(status=401)
        booking_id = request.match_info.get("booking_id", "")
        if not UUID_RE.match(booking_id):
            self.limiter.record_failure(ip)
            self.log.warn("r1_watch_sig_reject", reason="bad_booking_path")
            return web.json_response({"error": "not_found"}, status=404)
        if self.shutting_down:
            return web.Response(status=503, headers={"Retry-After": "3"})
        if not self.engines.ready:
            self.log.warn("r1_watch_not_ready")
            return web.Response(status=503, headers={"Retry-After": "3"})
        if len(self.sockets) + self._reserved >= self.settings.max_sockets and booking_id not in self.sockets:
            self.log.warn("r1_watch_capacity_full", sockets=len(self.sockets))
            return web.Response(status=503, headers={"Retry-After": "3"})
        self._reserved += 1
        try:
            return await self._accept(request, booking_id)
        finally:
            self._reserved -= 1

    async def _accept(self, request: web.Request, booking_id: str) -> web.StreamResponse:
        assert self.api is not None
        self.lifecycle.touch()
        res = await self.api.bind(booking_id, new_socket=True)
        if not res.ok:
            self.log.warn("r1_watch_bind_failed", outcome=res.outcome, phase="connect")
            if res.outcome == "not_found":
                return web.json_response({"error": "not_found"}, status=404)
            return web.Response(status=503, headers={"Retry-After": "3"})
        try:
            bind = parse_bind(res.body, booking_id)
        except BindParseError as exc:
            self.log.warn("r1_watch_bind_failed", outcome=exc.word, phase="connect")
            return web.Response(status=503, headers={"Retry-After": "3"})

        ws = web.WebSocketResponse(max_msg_size=self.settings.max_message_bytes, heartbeat=HEARTBEAT_S, autoping=True, compress=False)
        await ws.prepare(request)

        old = self.sockets.get(booking_id)
        if old is not None:  # one socket per booking: the newer epoch wins on this machine too
            old.close_reason = "superseded"
            self.log.info("r1_watch_epoch_superseded", local=True)
            await old.ws.close(code=CLOSE_SUPERSEDED, message=b"superseded")

        entry_holder: dict[str, _Socket] = {}

        def request_close(code: int, word: str) -> None:
            entry = entry_holder.get("entry")
            if entry is None or entry.ws.closed:
                return
            entry.close_reason = word
            asyncio.get_running_loop().create_task(entry.ws.close(code=code, message=word.encode()))

        deps = self._deps_factory(bind)
        if self.capture is not None and bind.video and deps.capture is None:
            deps.capture = self.capture.open(booking_id)
        session = LiveSession(
            bind,
            deps=deps,
            api=self.api,
            allowed_hosts=self.settings.allowed_hosts,
            log=self.log,
            request_close=request_close,
            prewake=self.prewake_word(),
            wall_ms=self._wall,
            health_every_s=self.settings.health_every_s,
            rebind_every_s=self.settings.rebind_every_s,
        )
        entry = _Socket(ws, session, bind.epoch)
        entry_holder["entry"] = entry
        self.sockets[booking_id] = entry
        session.start()
        self.log.info("r1_watch_bound", epoch=bind.epoch, mode=bind.mode, video=bind.video, sockets=len(self.sockets))
        status = "lost"
        try:
            async for msg in ws:
                if msg.type == aiohttp.WSMsgType.TEXT:
                    session.offer(msg.data)
                elif msg.type == aiohttp.WSMsgType.ERROR:
                    self.log.warn("r1_watch_socket_error")
                    break
            if ws.close_code in (1000, 1001) and entry.close_reason is None and not self.shutting_down:
                status = "ended"
        finally:
            if self.sockets.get(booking_id) is entry:
                del self.sockets[booking_id]
            if not ws.closed:
                await ws.close()
            if entry.close_reason == "superseded":
                status = "lost"
            await session.finish(status)
            self.log.info(
                "r1_watch_ended" if status == "ended" else "r1_watch_lost",
                reason=entry.close_reason or ("peer_closed" if status == "ended" else "socket_closed"),
                messages=session.messages,
            )
            self._draining.add(session)
            asyncio.get_running_loop().create_task(self._drain(session))
            self.lifecycle.touch()
        return ws

    async def _drain(self, session: LiveSession) -> None:
        try:
            await session.outbox.wait_drained(session.outbox._drain_s + 5)
        finally:
            self._draining.discard(session)
            self.lifecycle.touch()

    # ── lifecycle ───────────────────────────────────────────────────────

    @property
    def busy(self) -> bool:
        if bool(self.sockets) or self._reserved > 0 or any(s.outbox.busy for s in self._draining):
            return True
        # A capture the recording lane has not decided on yet would be lost with the machine
        # (ephemeral disk): hold the idle exit for up to the capture hold time.
        return self.capture is not None and self.capture.undecided() > 0

    def sweep_captures(self) -> None:
        if self.capture is None:
            return
        removed = self.capture.sweep()
        if removed:
            self.log.info("r1_watch_capture_swept", removed=removed)

    async def poll_live(self) -> None:
        assert self.api is not None
        res = await self.api.live()
        bookings = res.body.get("bookings") if res.ok and isinstance(res.body, dict) else None
        if res.ok and isinstance(bookings, list):
            self.lifecycle.poll_result(True, len(bookings) > 0)
        else:
            self.lifecycle.poll_result(False, True)
            self.log.warn("r1_watch_live_poll_failed", outcome=res.outcome)

    async def _live_loop(self) -> None:
        while not self.exit_event.is_set():
            try:
                await asyncio.to_thread(self.sweep_captures)  # at start and on every idle tick
            except Exception:  # noqa: BLE001 - a sweep failure must not stop the poller
                pass
            try:
                await self.poll_live()
            except Exception:  # never let the poller die: the idle exit depends on it
                self.lifecycle.poll_result(False, True)
            if self._wake_at is not None and not self.engines.ready and self._clock() - self._wake_at > 120:
                self._wake_failed = True
            reason = self.lifecycle.should_exit(self.busy)
            if reason is not None:
                self.exit_reason = reason
                self.log.info("r1_watch_idle_exit", reason=reason)
                self.exit_event.set()
                return
            self._poll_now.clear()
            try:
                await asyncio.wait_for(self._poll_now.wait(), timeout=self.settings.live_poll_s)
            except TimeoutError:
                pass

    async def shutdown(self) -> None:
        """SIGTERM: refuse new sockets, hand live calls to the other machine, flush what we hold."""
        if self.shutting_down:
            return
        self.shutting_down = True
        self.log.info("r1_watch_shutdown", sockets=len(self.sockets))
        for entry in list(self.sockets.values()):
            entry.close_reason = "shutdown"
            await entry.ws.close(code=CLOSE_SHUTDOWN, message=b"shutdown")
        deadline = self._clock() + SHUTDOWN_DRAIN_S
        while (self.sockets or any(s.outbox.busy for s in self._draining)) and self._clock() < deadline:
            await asyncio.sleep(0.5)
        self.exit_reason = self.exit_reason or "shutdown"
        self.exit_event.set()


def _route_word(path: str) -> str:
    if path.startswith("/v1/wake"):
        return "wake"
    if path.startswith("/v1/ready"):
        return "ready"
    if path.startswith("/v1/capture"):
        return "capture"
    if path.startswith("/v1/postcall"):
        return "postcall"
    if path.startswith("/v1/compose"):
        return "compose"
    return "other"


def _safe_field(key: str) -> bool:
    return isinstance(key, str) and 0 < len(key) <= 40 and key.replace("_", "").isalnum() and key.isascii()


def dumps(obj: Any) -> str:
    return json.dumps(obj, separators=(",", ":"))
