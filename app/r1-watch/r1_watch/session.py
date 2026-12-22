"""One live websocket call: the receive loop hands messages to a worker thread that runs the
``CallPipeline``; results come back to the event loop and go out through the ``FlagOutbox``.

Backpressure (never block the receive loop):
- ``offer`` appends the raw text to a byte-bounded inbound queue (48 MiB). Past that, the message
  is parsed on the spot: a video packet is dropped (counted; that stream restarts at its next IDR),
  anything else (events, audio) is still queued, up to a hard cap of twice the bound.
- The worker keeps one latest frame per stream and samples it; skipped samples are counted.
- Results are marshalled back with ``call_soon_threadsafe``; the outbox delivers them in order.

Periodic work on the loop: health every 60 s (contracts 3.7) and a re-bind every 30 s until the
API knows the session id (contracts 3.1). Any 409 ``stale_epoch`` closes this socket.
"""

from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import json
import re
import threading
import time
from collections import deque
from collections.abc import Callable
from typing import Any

from .aftercheck import BindInterventionFeed, InterventionFeed
from .api_client import ApiClient
from .contracts import (  # noqa: F401
    RULESET_VERSION,
    BindInfo,
    BindParseError,
    clean_flat,
    iso_ms,
    parse_bind,
)
from .log import StructuredLogger
from .outbox import FlagOutbox, Op
from .pipeline import AfterCheckOut, CallPipeline, FlagOut, MapOut, Output, PipelineDeps, PresenceStillOut, StillOut
from .presence import PRESENCE_HEARTBEAT_S, PRESENCE_POST_TIMEOUT_S, IdentityState, PresenceOut, absent_ms, fast_absent_ms
from .scene_notes import MAX_ID_N, SceneWorker
from .watchdog import Supervisor

#: Inbound backlog per call (task B4, M4; README "Memory"). Past the soft bound video frames are
#: dropped (the decoder waits for the next key frame); past the hard bound everything is.
QUEUE_SOFT_BYTES = 12 * 1024 * 1024
QUEUE_HARD_BYTES = 20 * 1024 * 1024
VIDEO_EVENT = "video_separate_h264.data"
_EVENT_RE = re.compile(r'"event"\s*:\s*"([A-Za-z0-9_.]{1,64})"')
_PID_RE = re.compile(r'"participant"\s*:\s*\{\s*"id"\s*:\s*(\d{1,12})[,}\s]')
_TYPE_RE = re.compile(r'"type"\s*:\s*"(webcam|screenshare)"')


def peek_event(text: str) -> str | None:
    """The message's ``event`` word from its first 256 characters, without parsing the message
    (Recall sends ``event`` first). None when it is not there."""
    m = _EVENT_RE.search(text, 0, 256)
    return m.group(1) if m else None


def peek_video_stream(text: str) -> tuple[int, str] | None:
    """(participant id, webcam | screenshare) of a video message by a scan, not a parse; None when
    either cannot be read unambiguously (the caller then parses)."""
    pids = {int(m.group(1)) for m in _PID_RE.finditer(text)}
    kinds = {m.group(1) for m in _TYPE_RE.finditer(text)}
    if len(pids) != 1 or len(kinds) != 1:
        return None
    return next(iter(pids)), next(iter(kinds))


TICK_MS = 200
_PRESENCE_OUTCOMES = frozenset(
    {"ok", "no_session", "transient", "not_found", "unauthorized", "invalid", "stale_epoch", "erased", "timeout", "error"}
)
#: PR 4: presence stills waiting behind the one in flight (past it the oldest is dropped)
PRESENCE_STILL_QUEUE = 4
#: PR 4: one presence still (url, upload, done) may take this long; slower is dropped
PRESENCE_STILL_TIMEOUT_S = 40.0
#: PR 4: an answer to a presence still that stops presence stills for this socket
_PRESENCE_STILL_STOP = frozenset({"stale_epoch", "erased", "not_found", "unauthorized"})
#: PR 4: the API's bound on a presence still (``bytes`` 1..307200); a bigger one is dropped here
PRESENCE_STILL_MAX_BYTES = 307_200
#: PR 4: this machine's monotonic clock (seconds), the other half of ``fast_absent_ms``
presence_mono_s = time.monotonic
#: A1 review M1: the live hub's ``identity_stats`` are made at most this often (or the health beat,
#: if faster), never on every 200 ms tick; the final snapshot always makes them
IDENTITY_STATS_EVERY_S = 5.0
CLOSE_ERASED = 4005
FINISH_BACKLOG_S = 10.0


class _Inbound:
    def __init__(self) -> None:
        self._items: deque[tuple[str, Any]] = deque()
        self._bytes = 0
        self._cond = threading.Condition()

    def put(self, kind: str, item: Any, size: int) -> None:
        with self._cond:
            self._items.append((kind, item))
            self._bytes += size
            self._cond.notify()

    def take_all(self, timeout_s: float) -> list[tuple[str, Any]]:
        with self._cond:
            if not self._items:
                self._cond.wait(timeout_s)
            items = list(self._items)
            self._items.clear()
            self._bytes = 0
            return items

    @property
    def bytes(self) -> int:
        return self._bytes


def flag_start_body(booking_id: str, epoch: int, out: FlagOut) -> dict[str, Any]:
    ep = out.episode
    return {
        "booking_id": booking_id,
        "epoch": epoch,
        "origin": "live",
        "detection_id": ep.detection_id,
        "rule_id": ep.rule_id,
        "rule_version": RULESET_VERSION,
        "engine": out.settings.reported_engine,
        "participant_role": ep.role,
        "participant_id": ep.participant_id,
        "started_at": iso_ms(ep.started_ms),
        "ended_at": iso_ms(ep.ended_ms) if out.kind == "complete" and ep.ended_ms is not None else None,
        "measured": clean_flat(ep.measured),
        "thresholds": clean_flat(dict(out.settings.thresholds)),
        "vlm_verdict": None,
    }


def flag_end_body(booking_id: str, epoch: int, out: FlagOut) -> dict[str, Any]:
    ep = out.episode
    return {
        "booking_id": booking_id,
        "epoch": epoch,
        "detection_id": ep.detection_id,
        "ended_at": iso_ms(ep.ended_ms if ep.ended_ms is not None else ep.started_ms),
        "measured": clean_flat(ep.measured),
    }


class LiveSession:
    # PR 4: class defaults, so the presence publisher also works on a session built field by field
    _machine_id: str | None = None
    _allowed_hosts: frozenset[str] = frozenset()
    _presence_stills: deque[PresenceStillOut] | None = None
    _presence_still_wake: asyncio.Event | None = None
    _presence_still_task: asyncio.Task[Any] | None = None
    _presence_stills_stopped = False
    presence_stills_sent = 0
    presence_stills_failed = 0
    #: PR 4: episodes whose still was answered ``no_session`` once (retried once, then dropped)
    _presence_still_retried: frozenset[str] = frozenset()
    _presence_still_held_logged = False
    _presence_still_cap_logged = False
    # A1: class defaults too (identity state and numbers; None = nothing new is sent)
    _identity_latest: IdentityState | None = None
    _identity_stats: dict[str, object] | None = None
    _stats_at = float("-inf")
    #: review R3: True once a post carrying the final identity object came back ``ok``
    _identity_final_sent = False
    #: the body ``presence_body`` built last carries the final identity object (read by the loop)
    _identity_final_in_body = False

    def __init__(
        self,
        bind: BindInfo,
        *,
        deps: PipelineDeps,
        api: ApiClient,
        allowed_hosts: frozenset[str],
        log: StructuredLogger,
        request_close: Callable[[int, str], None],
        prewake: str = "none",
        wall_ms: Callable[[], int] = lambda: int(time.time() * 1000),
        health_every_s: float = 60.0,
        rebind_every_s: float = 30.0,
        interventions: InterventionFeed | None = None,
        on_erased: Callable[[], None] | None = None,
        supervisor: Supervisor | None = None,
        health_extras: bool = True,
        machine_id: str | None = None,
        scene: Any = None,
    ) -> None:
        self.booking_id = bind.booking_id
        #: PR 4: this machine's id (FLY_MACHINE_ID, already checked against ^[0-9a-z]{1,32}$), sent
        #: in every presence post of presence-sample mode so a later "look now" reaches this machine
        self._machine_id = machine_id
        self._allowed_hosts = allowed_hosts
        self._supervisor = supervisor or Supervisor(log)
        self._health_extras = health_extras
        self.bind = bind
        self._api = api
        self._log = log
        self._request_close = request_close
        self._wall = wall_ms
        self._prewake = prewake
        self._health_every = health_every_s
        self._rebind_every = rebind_every_s
        self._feed = interventions or BindInterventionFeed()
        self._on_erased = on_erased
        self._loop = asyncio.get_running_loop()
        self._inbound = _Inbound()
        self._pipeline = CallPipeline(bind, deps, self._collect)
        self._pending: list[Output] = []
        self._health_lock = threading.Lock()
        self._health: dict[str, int] = {}
        self._enrol: tuple[str, str] = ("off", "off")
        self._identity_summary: dict[str, object] | None = None
        #: A1 (W-N1): the live hub's numbers for health (None: no live hub on this socket)
        self._identity_stats: dict[str, object] | None = None
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._work, name="r1-watch-call", daemon=True)
        self.outbox = FlagOutbox(
            api, allowed_hosts, log, on_stale=self._stale, on_ack=self._ack, on_erased=self._erased, supervisor=self._supervisor
        )
        self._tasks: list[asyncio.Task[Any]] = []
        self.status = "bound"
        self.stale = False
        self.backpressure_drops = 0
        self._ended_by = "call_end"
        #: messages past the soft bound the scan could not classify (parsed instead; expected 0)
        self.slow_classify = 0
        self.messages = 0
        self._closing = False
        # Slice 1 (Lexy camera truth): a latest-wins slot and its own task, made on the first
        # presence change (the pipeline makes none unless the bind says presence: true). It never
        # goes through the outbox: flags and analysis never wait for it.
        self._presence_latest: PresenceOut | None = None
        #: A1 (W-I1): the latest live identity state (sent only as ``presence_body`` allows)
        self._identity_latest: IdentityState | None = None
        self._presence_wake: asyncio.Event | None = None
        self._presence_task: asyncio.Task[Any] | None = None
        self._presence_stopped = False
        self.presence_seq = 0
        self.presence_sent = 0
        self.presence_dropped = 0
        # Vision bundle: the scene-note worker, made only when the machine's dispatcher exists (switch
        # on and a key set) AND this socket's FIRST bind carries a ``scene`` block AND video is on.
        # Otherwise nothing of it exists and the socket is exactly as before.
        self._scene_dispatcher = scene
        self.scene: SceneWorker | None = None
        if scene is not None and bind.scene is not None and bind.video and 1 <= bind.epoch <= MAX_ID_N:
            self.scene = SceneWorker(
                booking_id=bind.booking_id,
                epoch=bind.epoch,
                second_person=bind.scene.second_person,
                settings=scene.settings,
                dispatcher=scene,
                api=api,
                log=log,
                machine=machine_id or "local",
                allowed_hosts=allowed_hosts,
                capture=lambda: self.bind.capture,
                presence=lambda: self._presence_latest if self.bind.presence else None,
            )
            self._pipeline.scene_tap = self.scene.tap

    # ── lifecycle ───────────────────────────────────────────────────────

    def start(self) -> None:
        self.outbox.start()
        self._thread.start()
        self._tasks.append(self._supervisor.spawn(self._health_loop(), "health_loop", loop=self._loop))
        # Re-bind every 30 s for the whole socket: until the session id is known (contracts 3.1),
        # and afterwards to learn which lines Lexy has spoken (B2 proposal, ``interventions``).
        self._tasks.append(self._supervisor.spawn(self._rebind_loop(), "rebind_loop", loop=self._loop))
        self.add_interventions(self._feed.extract(self.bind))
        if self.bind.face_every_time_bad:
            self._log.warn("r1_watch_presence", phase="bind_bad_face_every_time")
        if self.bind.identity_bad:
            self._log.warn("r1_watch_presence", phase="bind_bad_identity")
        if self._pipeline.identity_mode != "off":
            self._log.info("r1_watch_presence", phase="identity_on", mode=self._pipeline.identity_mode)
        fast = self._pipeline.presence_fast_ms
        if fast is not None and self.bind.face_every_time is not None:
            self._log.info("r1_watch_presence", phase="samples_on", sample_ms=fast, mode=self.bind.face_every_time.mode)
        if self._scene_dispatcher is not None and self.bind.scene_bad:
            self._log.warn("r1_watch_scene", phase="bind_bad_scene")
        if self.scene is not None:
            self.scene.start(lambda coro, name: self._supervisor.spawn(coro, name, loop=self._loop))
            self._log.info("r1_watch_scene", phase="on", second_person=self.scene.second_person)

    async def finish(self, status: str, ended_by: str = "call_end") -> None:
        """The socket closed: drain the backlog, end open episodes with ``measured.ended_by`` =
        ``ended_by`` (``call_end`` only when the call ended; M7), send the last health."""
        if self._closing:
            return
        self._closing = True
        self.status = status
        self._ended_by = ended_by
        for task in self._tasks:
            task.cancel()
        self._stop.set()
        with self._inbound._cond:
            self._inbound._cond.notify()
        await asyncio.to_thread(self._thread.join, FINISH_BACKLOG_S + 5)
        self._flush_pending()
        # what the identity rule saw on this socket, once (closed numbers and booleans only); made
        # on the worker thread after the pipeline finished
        with self._health_lock:
            summary = self._identity_summary
        self._log.info("r1_watch_identity_summary", **(summary or {"summary": "missing"}))
        if self._pipeline.vlm_live_fallbacks:
            # rules set to a vision-AI engine ran purpose-built live (the vision AI is evaluation-only)
            self._log.info("r1_watch_vlm_fallback", rules=self._pipeline.vlm_live_fallbacks, live=True)
        ev = self._pipeline.deps.eval_capture
        if ev is not None and ev.capped:
            self._log.warn("r1_watch_eval_capture_capped", frames=ev.frames)
        cap = self._pipeline.capture
        if cap is not None and cap.capped:
            self._log.warn("r1_watch_capture_capped", packets=cap.packets)
        fast_summary = self._presence_fast_summary()
        if self._presence_task is not None or fast_summary:
            if self._presence_task is not None:
                self._presence_task.cancel()
            self._log.info("r1_watch_presence", phase="summary", sent=self.presence_sent, dropped=self.presence_dropped, **fast_summary)
        if self._presence_still_task is not None:
            self._presence_still_task.cancel()
        if self.scene is not None:
            self.scene.close()
            self._log.info("r1_watch_scene", phase="summary", **self.scene.summary())
        self.outbox.close()
        if not self.stale and not self.outbox.erased:
            await self._send_health(status)

    def _ack(self, detection_id: str, flag8: str) -> None:
        self._inbound.put("ack", (detection_id, flag8), 0)

    def add_interventions(self, items: tuple[object, ...]) -> None:
        """Spoken lines learned from the intervention feed (any source, any thread)."""
        if items:
            self._inbound.put("interventions", tuple(items), 0)

    def _erased(self) -> None:
        """M9: the API erased this booking's integrity data: stop watching and delete what this
        machine holds for it (the capture and the evaluation capture), at once."""
        if self._on_erased is not None:
            self._on_erased()
        self._request_close(CLOSE_ERASED, "erased")

    def _stale(self) -> None:
        if self.stale:
            return
        self.stale = True
        self._log.warn("r1_watch_epoch_superseded", epoch=self.bind.epoch)
        self._request_close(4002, "stale_epoch")

    # ── receive loop side (must stay cheap) ─────────────────────────────

    def offer(self, text: str) -> None:
        self.messages += 1
        size = len(text)
        if self._inbound.bytes + size <= QUEUE_SOFT_BYTES:
            self._inbound.put("raw", text, size)
            return
        # M4: past the soft bound, classify by a bounded scan, never a full parse on the event loop
        event = peek_event(text)
        if event == VIDEO_EVENT:
            stream = peek_video_stream(text)
            if stream is not None:
                self._video_dropped(stream[0], stream[1])
                return
        elif event is not None:
            if self._inbound.bytes + size <= QUEUE_HARD_BYTES:
                self._inbound.put("raw", text, size)
            else:
                self.backpressure_drops += 1
            return
        self.slow_classify += 1
        try:
            msg = json.loads(text)
        except ValueError:
            return
        if isinstance(msg, dict) and msg.get("event") == VIDEO_EVENT:
            inner = ((msg.get("data") or {}).get("data") or {}) if isinstance(msg.get("data"), dict) else {}
            participant = inner.get("participant") if isinstance(inner, dict) else None
            pid = participant.get("id") if isinstance(participant, dict) else None
            kind = inner.get("type") if isinstance(inner, dict) else None
            self._video_dropped(pid, kind)
            return
        if self._inbound.bytes + size <= QUEUE_HARD_BYTES:
            self._inbound.put("parsed", msg, size)
        else:
            self.backpressure_drops += 1

    def _video_dropped(self, pid: Any, kind: Any) -> None:
        self.backpressure_drops += 1
        if self.backpressure_drops % 100 == 1:
            self._log.warn("r1_watch_backpressure", drops=self.backpressure_drops)
        if isinstance(pid, int) and not isinstance(pid, bool) and kind in ("webcam", "screenshare"):
            self._inbound.put("drop", (pid, kind), 0)

    # ── worker thread ───────────────────────────────────────────────────

    def _collect(self, out: Output) -> None:
        self._pending.append(out)

    def _work(self) -> None:
        last_tick = 0
        deadline: float | None = None
        aborted = False
        while not aborted:
            items = self._inbound.take_all(0.1)
            for kind, item in items:
                if kind == "rebind":
                    self._pipeline.update_bind(item)
                    continue
                if kind == "ack":
                    self._pipeline.flag_acknowledged(item[0], item[1])
                    continue
                if kind == "interventions":
                    self._pipeline.interventions_spoken(item)
                    continue
                if kind == "drop":
                    self._pipeline.drop_video_backlog(item[0], item[1], 1)
                    continue
                try:
                    msg = json.loads(item) if kind == "raw" else item
                except ValueError:
                    self._pipeline.invalid_messages += 1
                    continue
                try:
                    verdict = self._pipeline.handle(msg, self._wall())
                except Exception:  # one bad message must never kill the call's analysis
                    self._pipeline.invalid_messages += 1
                    verdict = None
                if verdict == "bot_mismatch":
                    self._log.warn("r1_watch_bot_mismatch")
                    self._loop.call_soon_threadsafe(self._request_close, 4003, "bot_mismatch")
                    self._stop.set()
                    aborted = True
                    break
            now = self._wall()
            if now - last_tick >= TICK_MS:
                last_tick = now
                try:
                    self._pipeline.tick(now)
                except Exception:
                    self._pipeline.invalid_messages += 1
                self._snapshot()
            self._flush_from_thread()
            if self._stop.is_set():
                if deadline is None:
                    deadline = time.monotonic() + FINISH_BACKLOG_S
                if not items or time.monotonic() > deadline:
                    break
        try:
            self._pipeline.finish(self._ended_by)
        except Exception:
            self._pipeline.invalid_messages += 1
        self._snapshot(final=True)
        try:
            summary = self._pipeline.identity_summary()
        except Exception:
            summary = None
        with self._health_lock:
            self._identity_summary = summary
        self._flush_from_thread()

    def _snapshot(self, final: bool = False) -> None:
        fields = self._pipeline.health_fields()
        enrol = self._pipeline.enrol_words()
        with self._health_lock:
            self._health = fields
            self._enrol = enrol
        # A1 review M1: the live hub's numbers are made on the health cadence only (not every tick)
        # and can never stop the worker: a failure stores None and is counted
        if getattr(self._pipeline, "live_hub", None) is None:
            if self._identity_stats is not None:
                with self._health_lock:
                    self._identity_stats = None
            return
        now = time.monotonic()
        every = min(IDENTITY_STATS_EVERY_S, float(getattr(self, "_health_every", IDENTITY_STATS_EVERY_S)))
        if not final and now - self._stats_at < every:
            return
        self._stats_at = now
        try:
            stats = self._pipeline.identity_stats()
        except Exception:  # noqa: BLE001 - numbers for health must never reach the call's analysis
            self._pipeline.identity_errors += 1
            stats = None
        with self._health_lock:
            self._identity_stats = stats

    def _flush_from_thread(self) -> None:
        if not self._pending:
            return
        batch, self._pending = self._pending, []
        try:
            self._loop.call_soon_threadsafe(self._dispatch, batch)
        except RuntimeError:  # loop closed during shutdown
            pass

    def _flush_pending(self) -> None:
        if self._pending:
            batch, self._pending = self._pending, []
            self._dispatch(batch)

    # ── loop side: outputs -> outbox ────────────────────────────────────

    def _dispatch(self, batch: list[Output]) -> None:
        epoch = self.bind.epoch
        base = {"booking_id": self.booking_id, "epoch": epoch}
        for out in batch:
            if isinstance(out, MapOut):
                w = out.write
                self.outbox.put(
                    Op(
                        "map",
                        {**base, "participant_id": w.participant_id, "role": w.role, "decided_by": w.decided_by, "at": iso_ms(w.at_ms)},
                    )
                )
                if w.role == "candidate":
                    self._log.info("r1_watch_candidate_established", decided_by=w.decided_by)
            elif isinstance(out, FlagOut):
                if out.kind in ("start", "complete"):
                    self.outbox.put(Op("start", flag_start_body(self.booking_id, epoch, out), detection_id=out.episode.detection_id))
                else:
                    self.outbox.put(Op("end", flag_end_body(self.booking_id, epoch, out), detection_id=out.episode.detection_id))
            elif isinstance(out, AfterCheckOut):
                r = out.result
                self.outbox.put(
                    Op(
                        "after_check",
                        {**base, "flag8": r.flag8, "after_check": r.after_check, "liveness_response": r.liveness_response},
                    )
                )
            elif isinstance(out, StillOut):
                self.outbox.put(
                    Op("still", {**base, "detection_id": out.detection_id}, detection_id=out.detection_id, n=out.n, jpeg=out.jpeg)
                )
            elif isinstance(out, PresenceOut):
                self._presence_put(out)
            elif isinstance(out, PresenceStillOut):
                self._presence_still_put(out)

    # ── slice 1: presence publisher (latest wins, never the outbox) ─────

    def _presence_put(self, out: PresenceOut) -> None:
        if self._presence_stopped or self._closing:
            return
        if out.identity is not None:
            self._identity_latest = out.identity
        if out.identity_only:
            # A1: only the identity changed; the presence out already held (and its first-post
            # fields) stays, and the identity rides on its next post
            if self._presence_wake is not None and not out.quiet:
                self._presence_wake.set()
            return
        self._presence_latest = out
        if self._presence_wake is None:
            self._presence_wake = asyncio.Event()
            self._presence_task = self._supervisor.spawn(self._presence_loop(), "presence_loop", loop=self._loop)
            self._tasks.append(self._presence_task)
        if not out.quiet:
            self._presence_wake.set()

    def presence_body(self, out: PresenceOut, first: bool = True) -> dict[str, Any]:
        """Step 1's body. PR 4 (only for outs of presence-sample mode, ``out.fast``): ``absent_ms``
        from the watcher's own clocks, ``episode`` while it is open and on the first post of the
        ``present`` that ended it, and ``machine`` on every post."""
        self.presence_seq += 1
        body: dict[str, Any] = {
            "booking_id": self.booking_id,
            "epoch": self.bind.epoch,
            "seq": self.presence_seq,
            "face": out.state.face,
            "faces": out.state.faces,
            "video": out.state.video,
            "why": out.state.why,
            "absent_ms": absent_ms(out, self._wall()),
        }
        if out.fast:
            fast_ms = fast_absent_ms(out, presence_mono_s())
            if fast_ms is not None:
                body["absent_ms"] = fast_ms
            if out.episode is not None and (first or not out.episode_ended):
                body["episode"] = out.episode
            if self._machine_id:
                body["machine"] = self._machine_id
        identity = self._identity_latest
        if identity is not None and self.bind.identity is not None and getattr(self._pipeline, "identity_mode", "off") == "on":
            # SECTION 0.1: only with the CURRENT bind's identity block and the watcher switch on
            body["identity"] = identity.body()
        elif identity is not None and identity.final and self.bind.identity is not None and not self._identity_final_sent:
            # review R3: after a rollback, the last identity object (all unknown) rides on every
            # post until one of them is accepted (``_presence_loop`` marks it sent), then never
            body["identity"] = identity.body()
            self._identity_final_in_body = True
        return body

    async def _presence_loop(self) -> None:
        """Send on change, and the latest state again every 5 s. One try, 3 s at most; a failure
        is dropped. A stale epoch or a 404 (switch off, booking out of scope) stops it for this
        socket. ``no_session`` (bound before the voice session exists) is "not yet": the latest
        state stays and goes again at the next beat, logged once until it is accepted."""
        wake = self._presence_wake
        assert wake is not None
        sent: PresenceOut | None = None
        held = False
        #: PR 4: the out's first-post fields (the ending ``present``'s episode id) stay on its
        #: heartbeat re-posts while the API answers ``no_session`` ("not yet")
        first_pending = False
        while not self._presence_stopped:
            if not wake.is_set():
                try:
                    await asyncio.wait_for(wake.wait(), timeout=PRESENCE_HEARTBEAT_S)
                except TimeoutError:
                    pass
            wake.clear()
            out = self._presence_latest
            if out is None or not self.bind.presence or self.stale:
                continue
            changed = out is not sent
            sent = out
            first = changed or first_pending
            self._identity_final_in_body = False
            try:
                res = await asyncio.wait_for(self._api.presence(self.presence_body(out, first)), timeout=PRESENCE_POST_TIMEOUT_S)
                outcome = res.outcome
            except TimeoutError:
                outcome = "timeout"
            except Exception:  # noqa: BLE001 - a presence post must never reach the call's analysis
                outcome = "error"
            if outcome == "ok":
                self.presence_sent += 1
                if self._identity_final_in_body:
                    # review R3: only an accepted post delivers the final identity object; after a
                    # timeout, an error or ``no_session`` it rides on the next post the loop makes
                    self._identity_final_sent = True
            else:
                self.presence_dropped += 1
            if (changed or outcome != "ok") and not (held and outcome == "no_session"):
                self._log.info(
                    "r1_watch_presence",
                    phase="change" if changed else "heartbeat",
                    face=out.state.face,
                    faces=out.state.faces,
                    video=out.state.video,
                    why=out.state.why,
                    outcome=outcome if outcome in _PRESENCE_OUTCOMES else "other",
                )
            held = outcome == "no_session" or (held and outcome != "ok")
            first_pending = first and outcome == "no_session"
            if outcome in ("stale_epoch", "not_found", "unauthorized", "erased"):
                self._presence_stopped = True

    # ── PR 4: one presence still per episode (its own task, never the outbox) ──

    def _presence_still_put(self, out: PresenceStillOut) -> None:
        if self._presence_stills_stopped or self._closing or self.stale or not self.bind.capture:
            return
        if self._presence_stills is None or self._presence_still_wake is None:
            self._presence_stills = deque()
            self._presence_still_wake = asyncio.Event()
            self._presence_still_task = self._supervisor.spawn(self._presence_still_loop(), "presence_stills", loop=self._loop)
            self._tasks.append(self._presence_still_task)
        if len(self._presence_stills) >= PRESENCE_STILL_QUEUE:
            self._presence_stills.popleft()
            self.presence_stills_failed += 1
        self._presence_stills.append(out)
        self._presence_still_wake.set()

    async def _presence_still_loop(self) -> None:
        """One still in flight at a time; a failed one is dropped (never retried)."""
        queue, wake = self._presence_stills, self._presence_still_wake
        assert queue is not None and wake is not None
        while not self._presence_stills_stopped:
            if not queue:
                wake.clear()
                await wake.wait()
                continue
            out = queue.popleft()
            try:
                outcome = await asyncio.wait_for(self._presence_still_upload(out), timeout=PRESENCE_STILL_TIMEOUT_S)
            except TimeoutError:
                outcome = "timeout"
            except Exception:  # noqa: BLE001 - a still must never reach the call's analysis
                outcome = "error"
            if outcome == "no_session" and out.episode not in self._presence_still_retried:
                # "not yet" (bound before the voice session exists): once more at the next beat
                self._presence_still_retried = self._presence_still_retried | {out.episode}
                self._presence_still_later(out)
                if not self._presence_still_held_logged:
                    self._presence_still_held_logged = True
                    self._log.info("r1_watch_presence", phase="still", outcome="no_session")
                continue
            if outcome == "ok":
                self.presence_stills_sent += 1
            else:
                self.presence_stills_failed += 1
                if outcome != "cap_reached" or not self._presence_still_cap_logged:
                    self._log.warn("r1_watch_presence", phase="still", outcome=outcome)
                self._presence_still_cap_logged = self._presence_still_cap_logged or outcome == "cap_reached"
            if outcome in _PRESENCE_STILL_STOP:
                self._presence_stills_stopped = True
                queue.clear()

    def _presence_still_later(self, out: PresenceStillOut) -> None:
        """Put a still back at the front of the queue after one heartbeat (``no_session``)."""

        def again() -> None:
            queue, wake = self._presence_stills, self._presence_still_wake
            if self._presence_stills_stopped or self._closing or queue is None or wake is None:
                return
            queue.appendleft(out)
            wake.set()

        asyncio.get_running_loop().call_later(PRESENCE_HEARTBEAT_S, again)

    async def _presence_still_upload(self, out: PresenceStillOut) -> str:
        """PR 3's routes: ``/presence/still-url`` (presign), the upload, ``/presence/still-done``.
        A still over the API's size bound is dropped here, before any request."""
        if not 1 <= len(out.jpeg) <= PRESENCE_STILL_MAX_BYTES:
            return "too_big"
        base = {"booking_id": self.booking_id, "epoch": self.bind.epoch, "episode": out.episode}
        res = await self._api.presence_still_url({**base, "bytes": len(out.jpeg), "sha256": hashlib.sha256(out.jpeg).hexdigest()})
        if not res.ok:
            return res.outcome
        answer = res.body if isinstance(res.body, dict) else {}
        upload = await self._api.put_object(answer.get("put_url"), answer.get("headers") or {}, out.jpeg, self._allowed_hosts)
        if upload != "ok":
            return "put_" + upload
        return (await self._api.presence_still_done(base)).outcome

    def _presence_fast_summary(self) -> dict[str, int]:
        """PR 4's counters for the socket's presence summary line; empty when samples were off."""
        pipe = getattr(self, "_pipeline", None)
        if pipe is None or pipe.deps.presence_sample_ms is None or not (self.bind.face_every_time is not None or pipe.presence_fast_seen):
            return {}
        return {
            "presence_samples": int(pipe.presence_samples),
            "presence_skipped": int(pipe.presence_skipped),
            "presence_busy_ms": int(pipe.presence_busy_ms),
            "episodes": int(pipe.presence_episodes),
            "stills": int(pipe.presence_stills),
            "stills_sent": int(self.presence_stills_sent),
            "stills_failed": int(self.presence_stills_failed),
        }

    # ── health and re-bind ──────────────────────────────────────────────

    def health_body(self, status: str) -> dict[str, Any]:
        with self._health_lock:
            fields = dict(self._health)
            face_enrol, voice_enrol = self._enrol
        body: dict[str, Any] = {
            "booking_id": self.booking_id,
            "epoch": self.bind.epoch,
            "status": status,
            # M5 (ruling R3): the API keeps one row per (booking, epoch) and sums them; a row is one
            # socket connection (sending the epoch would count 1 + 2 + 3 for three sockets)
            "connects": 1,
            "pool_busy_pct_max": int(self._pool_busy()),
            "face_enrol": face_enrol,
            "voice_enrol": voice_enrol,
            "prewake": self._prewake,
            # contracts v1.5 R24: the vision AI is never called live; rules set to it ran pb
            "vlm_calls": 0,
            "vlm_fallbacks": int(self._pipeline.vlm_live_fallbacks),
            "vlm_tokens_in": 0,
        }
        body.update(fields)
        with self._health_lock:
            stats = self._identity_stats
        if stats is not None:
            # A1 (W-N1): only with a live hub, which needs the bind's identity block (a new API)
            body["identity_stats"] = stats
        if self._health_extras:
            # proposal B4-W1 (not in contracts v1.5): the worst event-loop lag in this row's window
            # (process-wide: every call on the machine shares the loop) and the background tasks that
            # died with an exception since the process started
            body["loop_lag_max_ms"] = int(self._supervisor.take_lag_max())
            body["task_failures"] = int(self._supervisor.failures)
        return body

    def _pool_busy(self) -> int:
        pool = getattr(self._pipeline.deps, "face_pool", None)
        return getattr(pool, "busy_pct_max", 0) if pool is not None else 0

    async def _send_health(self, status: str) -> None:
        res = await self._api.health(self.health_body(status))
        if res.outcome == "stale_epoch":
            self._stale()
        elif not res.ok:
            self._log.warn("r1_watch_health_failed", outcome=res.outcome)

    async def _health_loop(self) -> None:
        while True:
            await asyncio.sleep(self._health_every)
            await self._send_health("bound")

    async def _rebind_loop(self) -> None:
        while True:
            await asyncio.sleep(self._rebind_every)
            res = await self._api.bind(self.booking_id, epoch=self.bind.epoch)
            if res.outcome == "stale_epoch":
                self._stale()
                return
            if not res.ok:
                self._log.warn("r1_watch_bind_failed", outcome=res.outcome, phase="rebind")
                if res.outcome == "not_found":
                    self._request_close(4004, "not_found")
                    return
                continue
            try:
                bind = parse_bind(res.body, self.booking_id)
            except BindParseError as exc:
                self._log.warn("r1_watch_bind_failed", outcome=exc.word, phase="rebind")
                continue
            if bind.epoch != self.bind.epoch:
                self._stale()
                return
            # Keep the rules of the first bind for the whole socket (one ruleset per call).
            # ``presence`` follows each bind (step 1), and so does PR 4's presence block: a re-bind
            # without it (the API's switch turned off) stops presence samples live, a changed one
            # changes them, and its return resumes them (the pipeline closes open episodes).
            if bind.face_every_time != self.bind.face_every_time and self._pipeline.deps.presence_sample_ms is not None:
                self._log.info(
                    "r1_watch_presence",
                    phase="samples_changed" if bind.face_every_time is not None else "samples_off",
                    mode=bind.face_every_time.mode if bind.face_every_time is not None else "off",
                )
            bind = dataclasses.replace(bind, rules=self.bind.rules)
            if bind.scene is None and self.scene is not None and not self.scene.stopped:
                # vision bundle: a re-bind without ``scene`` (vision switched off) stops the worker
                # for this socket: the queued note is not called and kept frames go
                self.scene.vision_off()
            if bind.scene != self.bind.scene or bind.scene_bad != self.bind.scene_bad:
                # the FIRST bind decides whether the worker starts; a later bind can only stop it
                bind = dataclasses.replace(bind, scene=self.bind.scene, scene_bad=self.bind.scene_bad)
            had_session = self.bind.session_id is not None
            self.bind = bind
            if bind.session_id is not None:
                self.outbox.session_known()
            self._inbound.put("rebind", bind, 0)
            self.add_interventions(self._feed.extract(bind))
            if not had_session:
                self._log.info("r1_watch_rebound", has_session=bind.session_id is not None)
