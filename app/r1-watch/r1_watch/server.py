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
- ``GET /v1/capture/<booking_id>`` (bearer; contracts v1.5 R23): what this machine holds for the
  booking (every field in every answer), so the API can route a compose job to the holder
- ``POST /v1/postcall`` -> 202 ``{"job_id"}``; ``GET /v1/postcall/<job_id>`` (bearer; contracts 4.4)
- ``POST /v1/compose`` -> 202 ``{"job_id"}``; ``GET /v1/compose/<job_id>`` (bearer; contracts 4.5)
- ``POST /v1/scene/look`` ``{booking_id, epoch, look_id}`` and ``POST /v1/scene/keep``
  ``{booking_id, epoch, note_id}`` (bearer; vision bundle S4/S5): 200 ``{queued:true}`` or
  ``{queued:false, why}``; 404 ``not_found`` when this machine holds no live socket for that booking
  at that epoch. They enqueue and answer at once; neither waits for the model.
  Jobs are idempotent on ``job_id`` and run one at a time; an unknown job id is 404 ``not_found``
  (a machine stop forgets jobs: the API then starts a new one).
Inbound bearer: ``R1_WATCH_INBOUND_SECRET``, constant time; a mismatch is 401 with no body.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import aiohttp
from aiohttp import web

from .api_client import ApiClient
from .capture import NOT_HELD, CaptureStore
from .config import Settings
from .contracts import UUID_RE, BindInfo, BindParseError, parse_bind
from .engines import EngineSet
from .jobs import JobRegistry
from .log import StructuredLogger
from .pipeline import PipelineDeps
from .security import FailureLimiter, ReplayGuard, bearer_ok
from .session import LiveSession
from .signature import SIGNATURE_HEADER_NAMES, headers_from_multidict, verify
from .watchdog import Supervisor

MAX_BODY_BYTES = 1024 * 1024  # a compose body lists up to a few hundred presigned part URLs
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


#: M3: a machine nobody authenticated to (started by a stray request through Fly's proxy) exits
#: after this long once /live says nothing is due, instead of the full idle time
UNWOKEN_EXIT_S = 120.0
#: M3: an idle HTTP keep-alive connection is closed after this long (aiohttp's default is 3630 s),
#: so idle connections cannot pile up in front of Recall's socket
KEEPALIVE_TIMEOUT_S = 5.0


def app_runner(app: web.Application) -> web.AppRunner:
    """The runner the service uses (also used by tests, so they exercise the same settings)."""
    return web.AppRunner(app, access_log=None, handle_signals=False, keepalive_timeout=KEEPALIVE_TIMEOUT_S)


@dataclass
class Lifecycle:
    """Idle exit (design 1.6): only when /live is empty and nothing has run for ``idle_exit_s``.

    M3: a machine that no authenticated request or socket ever reached exits after
    ``unwoken_exit_s`` instead (a stray request through Fly's proxy starts a stopped machine), and a
    404 from /live (the API switch is off: contracts section 3) means nothing is live."""

    idle_exit_s: float
    unreadable_exit_s: float
    clock: Callable[[], float] = time.monotonic
    unwoken_exit_s: float = UNWOKEN_EXIT_S
    last_busy: float = field(default=0.0)
    live_nonempty: bool = True  # unknown until the first successful poll counts as busy
    live_ok_at: float | None = None
    live_fail_since: float | None = None
    woken: bool = False

    def __post_init__(self) -> None:
        self.last_busy = self.clock()

    def touch(self) -> None:
        """Authenticated activity (a wake, a job, a signed socket)."""
        self.woken = True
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
            self.woken = True
            self.last_busy = now
            return None
        idle_for = now - self.last_busy
        if idle_for < (self.idle_exit_s if self.woken else min(self.idle_exit_s, self.unwoken_exit_s)):
            return None
        if self.live_fail_since is not None:
            return "live_unreadable" if now - self.live_fail_since >= self.unreadable_exit_s else None
        if self.live_ok_at is None or self.live_nonempty:
            return None
        return "idle" if self.woken or idle_for >= self.idle_exit_s else "idle_unwoken"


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
        job_deps: Callable[[], Any] | None = None,
        evals: Any = None,
        scene: Any = None,
    ) -> None:
        #: vision bundle: the machine's ``SceneDispatcher`` (None = scene notes off on this machine)
        self.scene = scene
        #: the evaluation capture store (staff-trial calls only); None = off
        self.evals = evals
        self.settings = settings
        #: builds the post-call / compose job dependencies once the engines are ready (None = off)
        self._job_deps = job_deps
        self.jobs: JobRegistry | None = None
        self.engines = engines
        self._deps_factory = deps_factory
        self.log = log
        self._wall = wall_ms
        self._clock = clock
        self.limiter = limiter or FailureLimiter(clock=clock)
        self.replays = ReplayGuard(clock=clock)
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
        #: task B4 step 4: every background task is supervised, the loop is watched
        self.supervisor = Supervisor(log)

    # ── app ─────────────────────────────────────────────────────────────

    def build_app(self) -> web.Application:
        app = web.Application(client_max_size=MAX_BODY_BYTES, middlewares=[self._errors])
        app.router.add_get("/healthz", self.healthz)
        app.router.add_post("/v1/wake", self.wake)
        app.router.add_get("/v1/ready", self.ready)
        app.router.add_get("/v1/recall/{booking_id}/", self.recall_ws)
        app.router.add_post("/v1/capture/delete", self.capture_delete)
        app.router.add_get("/v1/capture/{booking_id}", self.capture_status)
        app.router.add_post("/v1/postcall", self.postcall_post)
        app.router.add_get("/v1/postcall/{job_id}", self.postcall_get)
        app.router.add_post("/v1/compose", self.compose_post)
        app.router.add_get("/v1/compose/{job_id}", self.compose_get)
        app.router.add_post("/v1/scene/look", self.scene_look)
        app.router.add_post("/v1/scene/keep", self.scene_keep)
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
        self.jobs = JobRegistry(self.log, supervisor=self.supervisor)
        self.supervisor.install()
        self._tasks.append(self.supervisor.spawn(self._live_loop(), "live_loop"))
        self._tasks.append(self.supervisor.spawn(self.supervisor.watch_loop(), "loop_watchdog"))
        self.supervisor.start_thread()

    async def _on_cleanup(self, app: web.Application) -> None:
        if self.jobs is not None:
            await self.jobs.shutdown()
        if self.scene is not None:
            self.scene.close()
        for task in self._tasks:
            task.cancel()
        self.supervisor.stop()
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

    # ── jobs (contracts 4.4 and 4.5) ────────────────────────────────────

    async def _json_body(self, request: web.Request) -> tuple[Any, web.Response | None]:
        try:
            return await request.json(), None
        except (ValueError, UnicodeDecodeError):
            return None, web.json_response({"error": "invalid_request", "field": "body"}, status=400)

    def _job_context(self) -> Any:
        from .postcall import JobContext

        if self._job_deps is None or not self.engines.ready or self.shutting_down or self.api is None:
            return None
        deps = self._job_deps()
        if deps is None:
            return None
        return JobContext(self.http, self.api, self.settings.allowed_hosts, self.capture, deps, self.log)

    async def _submit(self, request: web.Request, kind: str) -> web.Response:
        from .compose import COMPOSE_DEADLINE_S, parse_compose, run_compose
        from .postcall import POSTCALL_DEADLINE_S, RequestError, parse_postcall, run_postcall

        if not self._authorized(request):
            return web.Response(status=401)
        body, bad = await self._json_body(request)
        if bad is not None:
            return bad
        try:
            req = parse_postcall(body) if kind == "postcall" else parse_compose(body)
        except RequestError as exc:
            return web.json_response({"error": "invalid_request", "field": exc.field if _safe_field(exc.field) else "body"}, status=400)
        assert self.jobs is not None
        existing = self.jobs.get(req.job_id, kind)
        if existing is not None:  # a client retry: the same job, never a second run
            return web.json_response({"job_id": req.job_id}, status=202)
        ctx = self._job_context()
        if ctx is None:
            return web.json_response({"error": "not_ready"}, status=503, headers={"Retry-After": "10"})
        if kind == "postcall":
            job, outcome = self.jobs.submit(req.job_id, kind, lambda job: run_postcall(job, req, ctx), POSTCALL_DEADLINE_S)
        else:
            job, outcome = self.jobs.submit(req.job_id, kind, lambda job: run_compose(job, req, ctx), COMPOSE_DEADLINE_S)
        if outcome == "conflict":
            return web.json_response({"error": "job_conflict"}, status=409)
        if outcome == "full":
            return web.json_response({"error": "busy"}, status=503, headers={"Retry-After": "60"})
        self.lifecycle.touch()
        self.log.info(f"r1_watch_{kind}_accepted", queued=self.jobs.queued())
        return web.json_response({"job_id": req.job_id}, status=202)

    async def _status(self, request: web.Request, kind: str) -> web.Response:
        from .compose import compose_status_body
        from .postcall import status_body

        if not self._authorized(request):
            return web.Response(status=401)
        job_id = request.match_info.get("job_id", "")
        job = self.jobs.get(job_id, kind) if self.jobs is not None and UUID_RE.match(job_id) else None
        if job is None:
            return web.json_response({"error": "not_found"}, status=404)
        body = status_body(job, job.result) if kind == "postcall" else compose_status_body(job, job.result)
        return web.json_response(body, headers={"Cache-Control": "no-store"})

    async def postcall_post(self, request: web.Request) -> web.Response:
        return await self._submit(request, "postcall")

    async def postcall_get(self, request: web.Request) -> web.Response:
        return await self._status(request, "postcall")

    async def compose_post(self, request: web.Request) -> web.Response:
        return await self._submit(request, "compose")

    async def compose_get(self, request: web.Request) -> web.Response:
        return await self._status(request, "compose")

    async def capture_status(self, request: web.Request) -> web.Response:
        """Contracts v1.5 R23: which machine holds a booking's capture, and how complete it is."""
        if not self._authorized(request):
            return web.Response(status=401)
        booking_id = request.match_info.get("booking_id", "")
        if not UUID_RE.match(booking_id):
            return web.json_response({"error": "not_found"}, status=404)
        held: dict[str, Any] = dict(NOT_HELD)
        if self.capture is not None:
            held = await asyncio.to_thread(self.capture.status, booking_id)
        return web.json_response({**held, "machine": self.settings.machine_id}, headers={"Cache-Control": "no-store"})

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

    # ── vision bundle: "look now" and "keep" (S4, S5) ───────────────────

    async def _scene_request(self, request: web.Request, third: str, pattern: re.Pattern[str]) -> tuple[Any, web.Response | None]:
        """A strict body ``{booking_id, epoch, <third>}`` and the live socket of that booking at that
        epoch on this machine (else 404 ``not_found``: an old socket never answers)."""
        if not self._authorized(request):
            return None, web.Response(status=401)
        try:
            body = await request.json()
        except (ValueError, UnicodeDecodeError):
            return None, web.json_response({"error": "invalid_request", "field": "body"}, status=400)
        if not isinstance(body, dict):
            return None, web.json_response({"error": "invalid_request", "field": "body"}, status=400)
        for key in body:
            if key not in ("booking_id", "epoch", third):
                return None, web.json_response({"error": "invalid_request", "field": key if _safe_field(key) else "body"}, status=400)
        booking_id = body.get("booking_id")
        if not isinstance(booking_id, str) or not UUID_RE.match(booking_id):
            return None, web.json_response({"error": "invalid_request", "field": "booking_id"}, status=400)
        epoch = body.get("epoch")
        if isinstance(epoch, bool) or not isinstance(epoch, int) or not 1 <= epoch <= 2**53:
            return None, web.json_response({"error": "invalid_request", "field": "epoch"}, status=400)
        value = body.get(third)
        if not isinstance(value, str) or not pattern.match(value):
            return None, web.json_response({"error": "invalid_request", "field": third}, status=400)
        entry = self.sockets.get(booking_id)
        if entry is None or entry.epoch != epoch or entry.ws.closed or entry.close_reason is not None:
            return None, web.json_response({"error": "not_found"}, status=404)
        return (entry.session, value), None

    async def scene_look(self, request: web.Request) -> web.Response:
        from .scene_notes import LOOK_ID_RE

        found, answer = await self._scene_request(request, "look_id", LOOK_ID_RE)
        if answer is not None:
            return answer
        session, look_id = found
        worker = session.scene
        queued, why = worker.look(look_id) if worker is not None else (False, "off")
        return web.json_response({"queued": True} if queued else {"queued": False, "why": why}, headers={"Cache-Control": "no-store"})

    async def scene_keep(self, request: web.Request) -> web.Response:
        from .scene_notes import NOTE_ID_RE

        found, answer = await self._scene_request(request, "note_id", NOTE_ID_RE)
        if answer is not None:
            return answer
        session, note_id = found
        worker = session.scene
        queued, why = worker.keep(note_id) if worker is not None else (False, "off")
        return web.json_response({"queued": True} if queued else {"queued": False, "why": why}, headers={"Cache-Control": "no-store"})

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
        if request.headers.get("Upgrade", "").lower() != "websocket":  # M3: cheap reject, no HMAC
            self.limiter.record_failure(ip)
            return web.Response(status=400)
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
        # M2: a replayed signed upgrade (or its id used for another booking) never reaches bind
        replay = self.replays.check(str(result.webhook_id), int(result.timestamp_sec or 0), booking_id)
        if replay is not None:
            self.limiter.record_failure(ip)
            self.log.warn("r1_watch_sig_reject", reason=replay)
            return web.Response(status=401)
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
            self.supervisor.spawn(entry.ws.close(code=code, message=word.encode()), "socket_close")

        deps = self._deps_factory(bind)
        if self.capture is not None and bind.video and deps.capture is None:
            # off the loop: it touches the disk and closes a superseded writer (C1)
            deps.capture = await asyncio.to_thread(self.capture.open, booking_id)
        if self.evals is not None and bind.capture and deps.eval_capture is None:
            deps.eval_capture = await asyncio.to_thread(self.evals.open, bind)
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
            on_erased=lambda: self.erase_local(booking_id),
            supervisor=self.supervisor,
            health_extras=self.settings.health_extras,
            machine_id=self.settings.machine_id,
            scene=self.scene,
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
            await session.finish(status, ended_by_word(status, entry.close_reason))
            self.log.info(
                "r1_watch_ended" if status == "ended" else "r1_watch_lost",
                reason=entry.close_reason or ("peer_closed" if status == "ended" else "socket_closed"),
                messages=session.messages,
            )
            self._draining.add(session)
            self.supervisor.spawn(self._drain(session), "drain")
            self.lifecycle.touch()
        return ws

    def erase_local(self, booking_id: str) -> None:
        """M9: delete the booking's capture and evaluation capture now (off the event loop), and
        the kept scene frames of its live socket (vision bundle)."""
        entry = self.sockets.get(booking_id)
        worker = getattr(entry.session, "scene", None) if entry is not None else None
        if worker is not None:
            worker.erase()

        def erase() -> None:
            if self.capture is not None:
                self.capture.delete(booking_id)
            if self.evals is not None:
                self.evals.erase(booking_id)

        self.supervisor.spawn(asyncio.to_thread(erase), "erase")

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
        if self.jobs is not None and self.jobs.busy:
            return True
        # A capture the recording lane has not decided on yet would be lost with the machine
        # (ephemeral disk): hold the idle exit for up to the capture hold time.
        return self.capture is not None and self.capture.undecided() > 0

    def sweep_captures(self) -> None:
        if self.capture is not None:
            removed = self.capture.sweep()
            if removed:
                self.log.info("r1_watch_capture_swept", removed=removed)
        if self.evals is not None:
            removed = self.evals.sweep()
            if removed:
                self.log.info("r1_watch_eval_swept", removed=removed)
        self._sweep_jobs()

    def _sweep_jobs(self) -> None:
        """Job folders left by a crash (a running job always removes its own)."""
        import shutil

        root = self.settings.job_dir
        if self.jobs is not None and self.jobs.busy:
            return
        try:
            names = os.listdir(root)
        except OSError:
            return
        removed = 0
        for name in names:
            path = os.path.join(root, name)
            try:
                if time.time() - os.path.getmtime(path) < 3600:  # a job that may have just started
                    continue
            except OSError:
                continue
            shutil.rmtree(path, ignore_errors=True)
            removed += 1
        if removed:
            self.log.info("r1_watch_jobs_swept", removed=removed)

    async def poll_live(self) -> None:
        assert self.api is not None
        res = await self.api.live()
        bookings = res.body.get("bookings") if res.ok and isinstance(res.body, dict) else None
        if res.ok and isinstance(bookings, list):
            self.lifecycle.poll_result(True, len(bookings) > 0)
        elif res.outcome == "not_found":  # M3: the API switch is off (contracts 3): nothing is live
            self.lifecycle.poll_result(True, False)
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


def ended_by_word(status: str, close_reason: str | None) -> str:
    """``measured.ended_by`` for the episodes still open when a socket closes (task B4, M7).

    ``call_end`` only when Recall closed the socket normally (the call ended); ``superseded`` when a
    newer socket of the booking took over (on this machine, or on the other one: ``stale_epoch``);
    ``shutdown`` when this machine stops; ``socket_lost`` for every other close."""
    if status == "ended":
        return "call_end"
    if close_reason in ("superseded", "stale_epoch"):
        return "superseded"
    if close_reason == "shutdown":
        return "shutdown"
    return "socket_lost"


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
    if path.startswith("/v1/scene"):
        return "scene"
    return "other"


def _safe_field(key: str) -> bool:
    return isinstance(key, str) and 0 < len(key) <= 40 and key.replace("_", "").isalnum() and key.isascii()


def dumps(obj: Any) -> str:
    return json.dumps(obj, separators=(",", ":"))
