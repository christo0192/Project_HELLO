"""Lexy speaks when the candidate's face leaves the camera (R1 Google Meet rounds; "PR 7").

Owner 2026-12-17: "Every time a candidate ... face is not visible in the camera, Lexi has to
intervene", "even during mockcall", "2 seconds after face goes and roughly agian 10 secs while it
stays gone", "in its own words"; she asks and never accuses; no limit and no cooldown; no automatic
ending (``R1_LEXY_FACE_END_SECONDS``, default 0 = off); nothing here may block, delay or fail the
verdict.

Switch ``R1_LEXY_FACE_EVERY_TIME`` = ``off`` (default) | ``log`` | ``on`` | ``staff`` (= ``on``); it
needs ``R1_LEXY_SIGHT=on`` (step 1).  Nothing is built until a presence packet carries ``face_mode``
(PR 3 sends it only when the API's own switch is effective for the booking):

* ``log``: ``r1_face_presence.FaceLogDriver`` logs when she WOULD speak (and the gate numbers).  It
  never speaks, pauses, cuts or holds anything.
* ``on`` and the packet says ``say``: the episode below.  ``on`` with a ``log`` packet logs only.

THE EPISODE (design v3 B, corrected by the challenge's blockers 1-3 and majors 4-5, and the binding
notes in ``briefs/pr7-notes.md``):

* Only the DRIVER task (``R1Interview.run``) holds.  It holds at its attention point
  (``_media_handle_attention`` -> ``_face_hold``) or in-line inside its own ``_await_playout``.  Any
  other task (an aside, step 1's step-out, the hang-up prelude) that is awaiting a line when an
  episode starts cuts (``_face_cut``), wakes the driver, waits for the hold to end and then awaits
  the replacement of its line (B1).
* Every line queued through ``_start_text`` is kept in ``_FaceRuntime.queue``.  The cut waits while a
  PROTECTED line is queued (the exit, closing and goodbye lines, ``L-MEDIA-*``, integrity lines and
  her own face lines), then cuts everything with ``session.interrupt(force=True)``; after the hold
  the unfinished lines are queued again in their order and every old handle maps to its new one (B2).
* A turn committed during a hold is held (row written, no reply, ``candidate_held`` recorded, its
  latency record closed as ``held``), also when the hold starts while the turn waits for the end-intent
  verdict or the bare-yes settle; ``llm_node_stream`` produces nothing during a hold (B3).
* A model reply cut by the hold gets ``reply.attempt += 1`` before the cut and ``_retry_reply`` after
  it (M4).
* Face has its own engine (``r1_face_presence.FaceEpisodes``) and its own lines; it never reads the
  microphone/camera line tables.  It works with ``R1_MEET_MEDIA_REQUIRED`` off or ``observe``.  When
  the media switch is ``on`` and the camera goes off during an episode, the camera pause takes over
  with its own fresh 5:00 (M5).
"""
from __future__ import annotations

import asyncio
import contextlib
import functools
import json
import os
import random
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Mapping

from r1_face_presence import (
    BACK_HOLD_S,
    FIRST_WAIT_S,
    KIND_ACK,
    KIND_FIRST,
    KIND_PAST,
    KIND_REPEAT,
    KIND_SETTLE,
    KIND_STALLED,
    LINE_KINDS,
    LOG_TICK_S,
    ENDING_KINDS,
    FaceEpisodes,
    FaceLogDriver,
    PacketStats,
    _percentile,
)
from r1_phases import R1Phase
from r1_text import normalize
from r1_tts import INTERVIEWER

FACE_SWITCH = "R1_LEXY_FACE_EVERY_TIME"
FACE_OFF, FACE_LOG, FACE_ON, FACE_STAFF = "off", "log", "on", "staff"
#: the phase published to the page during a face hold (r1-phase.ts: a pause that resumes)
FACE_PAUSE_PHASE = "paused_face"

#: the utterance route (pull request #646, migration 0219)
UTTERANCES_PATH = "/api/internal/r1/integrity-utterances/v1/utterances"
POST_CONNECT_SECONDS = 3.0
POST_TOTAL_SECONDS = 6.0
#: waits before the 2nd, 3rd and 4th try; only a 503 and a transport failure are tried again
POST_RETRY_DELAYS = (0.5, 1.5, 4.0)
TEXT_LIMIT = 400

#: how long a pool line may take for a time-critical kind before a fixed line is used instead
POOL_WAIT_FAST_S = 0.25
POOL_WAIT_SLOW_S = 2.5
FACE_LINE_PLAYOUT_SECONDS = 30.0
#: the longest the cut waits for a protected line to end (it is then not cut at all)
PROTECTED_WAIT_SECONDS = 60.0
#: an off-driver task waits this long for the driver to start the hold before it replays its own line
HANDOVER_START_SECONDS = 15.0
#: S1: at the exit the facts rows wait at most this long for face posts still in flight before
#: the count is read (the drain gives all its writes 10 s, so the rows keep time to post; a post
#: that hangs never holds the close longer than this)
FACE_POSTS_DRAIN_SECONDS = 2.0
#: the hold re-reads presence at least this often (12 s without a packet turns it unknown)
HOLD_POLL_SECONDS = 1.0
#: B2 backstop: a hold that says no face line for this long is released (the longest gap the engine
#: plans is about 31 s: a repeat 11 s after a line, then 20 s to the unknown settle)
HOLD_BACKSTOP_SECONDS = 35.0


class FaceHoldStuck(Exception):
    """The hold went ``HOLD_BACKSTOP_SECONDS`` without a face line (its type is the reason)."""

#: failures of the face code in one session before the face mode is switched off for it (D1)
FACE_MAX_FAILURES = 3

#: her own face lines: protected (never cut), kept out of every model's context, recorded
FACE_MARKER = "L-FACE-LINE-"
#: lines said again after an episode (replays); a new episode drops them instead of replaying them
FACE_AGAIN_MARKER = "L-FACE-AGAIN"
#: her identity lines (design v2 V8, r1_identity_episode): protected like her face lines
IDENT_MARKER = "L-IDENT-"
_PROTECTED_PREFIXES = (
    "L-EXIT", "L-SIL-END", "L-CLOSE", "L-SYSTEM-STOP", "L-TIME-UP", "L-LEARNER-BYE",
    "L-LEARNER-HANGUP", "L-MEDIA-", "L-INT-", FACE_MARKER, IDENT_MARKER,
)

#: the closed log names of the shared helpers, per runtime label
_RT_EVENTS = {
    ("face", "cut"): "r1_face_cut", ("identity", "cut"): "r1_identity_cut",
    ("face", "replay"): "r1_face_replay", ("identity", "replay"): "r1_identity_replay",
    ("face", "handover"): "r1_face_handover", ("identity", "handover"): "r1_identity_handover",
}


def _rt_event(rt: Any, what: str) -> str:
    return _RT_EVENTS[(getattr(rt, "label", "face"), what)]

SETTLE_LINE = "Let's carry on."
CARRY_ON_LINE = "Please carry on from where you were."
END_LINE = (
    "We'll have to stop here, as your face has been out of the camera's view for a while. "
    "Thank you for your time today."
)
# The API and the attempt-outcome check know no face outcome: the optional end reuses ``media_off``
# (the candidate's video could not be used), so the terminal write and the verdict always go through.
FACE_END_OUTCOME = "media_off"

#: the utterance kinds of 0219 for each line kind
UTTERANCE_KIND = {
    KIND_FIRST: "face_first",
    KIND_REPEAT: "face_repeat",
    KIND_PAST: "face_past",
    KIND_ACK: "face_ack",
    KIND_SETTLE: "face_ack",
    KIND_STALLED: "video_stopped",
}


def face_switch(environ: Mapping[str, str] | None = None) -> tuple[str, bool]:
    """``(mode, invalid)``: ``R1_LEXY_FACE_EVERY_TIME`` is off (default), log, on or ``staff`` (the
    API's word, the same as ``on`` here: the API alone picks the bookings and says so in the
    packet's ``face_mode``); anything else is off (``invalid`` True unless it is empty)."""
    raw = os.getenv("R1_LEXY_FACE_EVERY_TIME") if environ is None else environ.get(FACE_SWITCH)
    value = (raw or "").strip().lower()
    if value in ("", FACE_OFF):
        return FACE_OFF, False
    if value in (FACE_LOG, FACE_ON):
        return value, False
    if value == FACE_STAFF:
        return FACE_ON, False
    return FACE_OFF, True


FACE_END_SWITCH = "R1_LEXY_FACE_END_SECONDS"


def face_end_seconds(environ: Mapping[str, str] | None = None) -> float:
    """``R1_LEXY_FACE_END_SECONDS`` is NOT AVAILABLE YET and always reads as 0 (never end the
    interview).  M4 (review of #649): the ending would be recorded as ``media_off``, which staff
    pages read as "the camera or microphone stayed off", and no ``face_off`` outcome is accepted
    end to end (API route, ``r1_settle_attempt``, web labels).  The owner's rule is no automatic
    stop.  Any value set is reported by ``face_end_requested`` (one alert line at the start)."""
    del environ
    return 0.0


def face_end_requested(environ: Mapping[str, str] | None = None) -> bool:
    """True when ``R1_LEXY_FACE_END_SECONDS`` is set to anything but empty or 0 (it is ignored)."""
    raw = (
        os.getenv("R1_LEXY_FACE_END_SECONDS") if environ is None else environ.get(FACE_END_SWITCH)
    )
    return (raw or "").strip() not in ("", "0")


def is_protected(marker: str | None) -> bool:
    return bool(marker) and str(marker).startswith(_PROTECTED_PREFIXES)


async def post_utterances(body: Mapping[str, Any]) -> tuple[int | None, str]:
    """Send one utterance post: ``(HTTP status or None, closed word)``.  Never raises.

    The worker's existing credential and transport, as ``r1_meet_integrity.post_intervention``.
    """
    from r1_context import _endpoint
    from r1_recorder import HttpClient, HttpFailure

    secret = os.getenv("WORKER_CONTEXT_SECRET")
    if not secret:
        return None, "no_secret"
    payload = json.dumps(dict(body), separators=(",", ":")).encode("utf-8")

    def send() -> tuple[int | None, str]:
        try:
            reply = HttpClient().request(
                "POST",
                _endpoint(UTTERANCES_PATH),
                headers={"Authorization": "Bearer " + secret, "Content-Type": "application/json"},
                body=payload,
                connect_timeout=POST_CONNECT_SECONDS,
                total_timeout=POST_TOTAL_SECONDS,
            )
        except HttpFailure as exc:
            return None, exc.kind if exc.kind in ("network", "timeout", "bad_url") else "network"
        except Exception:  # noqa: BLE001 - a record never reaches the interview
            return None, "network"
        if reply.status != 200:
            return reply.status, "status"
        return 200, stored_word(reply.body, len(body.get("rows") or ()))

    try:
        return await asyncio.to_thread(send)
    except Exception:  # noqa: BLE001
        return None, "network"


#: 0221's two kinds: the API's pre-0221 fallback drops exactly these and stores every other row.
SCENE_ONLY_KINDS = frozenset({"scene_answer", "compliment"})


def stored_word(raw: Any, posted: int) -> str:
    """The closed word of a 200: ``partial`` when the answer's ``inserted`` is a number smaller than
    the rows posted (the API's pre-0221 fallback stored only the older kinds), else ``ok`` (equal,
    missing or not a number: every row, as before)."""
    try:
        data = json.loads(raw.decode("utf-8")) if raw else None
        inserted = data.get("inserted") if isinstance(data, dict) else None
    except Exception:  # noqa: BLE001 - an unreadable answer counts as before
        return "ok"
    if isinstance(inserted, bool) or not isinstance(inserted, int) or inserted >= posted:
        return "ok"
    return "partial"


def stored_rows(rows: Any, word: str) -> list[Any]:
    """The rows of a 200 post that were stored: all of them, or (``partial``) the older kinds."""
    rows = list(rows or ())
    if word != "partial":
        return rows
    return [row for row in rows if isinstance(row, Mapping)
            and row.get("kind") not in SCENE_ONLY_KINDS]


def retry_post(status: int | None, word: str) -> bool:
    """Only a 503 and a transport failure are tried again (never 400, 404, 409, 413, ...)."""
    if status is None:
        return word in ("network", "timeout")
    return status == 503


def _iso_ms(seconds: float) -> str:
    from r1_meet_integrity import iso_ms

    return str(iso_ms(seconds))


_Hook = Callable[..., Any]


def _contained(where: str, default: Any = None) -> Callable[[_Hook], _Hook]:
    """A face hook that never raises (D1, D2): a failure is counted by ``_face_fail`` and
    ``default`` is returned (called first when it is a type, so each call gets its own dict)."""

    def wrap(fn: Callable[..., Any]) -> Callable[..., Any]:
        @functools.wraps(fn)
        def hook(self: Any, *args: Any, **kwargs: Any) -> Any:
            try:
                return fn(self, *args, **kwargs)
            except Exception as exc:  # noqa: BLE001 - the face code never ends the interview
                self._face_fail(where, exc)
                return default() if isinstance(default, type) else default

        return hook

    return wrap


@dataclass
class _Queued:
    """One line queued through ``_start_text`` while the episode switch is on (B2)."""

    handle: Any
    text: str
    voice: str
    marker: str
    interruptible: bool
    finished: bool = False


@dataclass
class _Tag:
    """One of her face lines, until its transcript row arrives."""

    kind: str
    text: str
    source: str
    episode_id: str
    wall: float


@dataclass
class _FaceRuntime:
    mode: str
    stats: PacketStats = field(default_factory=PacketStats)
    engine: FaceEpisodes | None = None
    log_driver: FaceLogDriver | None = None
    tick_task: asyncio.Future[Any] | None = None
    holding: bool = False
    due: asyncio.Event = field(default_factory=asyncio.Event)
    due_loop: float | None = None
    hold_started: asyncio.Event = field(default_factory=asyncio.Event)
    hold_done: asyncio.Event = field(default_factory=asyncio.Event)
    cut_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    cut_done: bool = False
    queue: list[_Queued] = field(default_factory=list)
    pending: list[_Queued] = field(default_factory=list)
    remap: dict[int, list[Any]] = field(default_factory=dict)
    cut_reply: Any = None
    cut_candidate: bool = False
    tagged: dict[str, _Tag] = field(default_factory=dict)
    said: dict[int, set[str]] = field(default_factory=dict)
    fixed_turns: dict[str, int] = field(default_factory=dict)
    utterances: int = 0
    posts: set[asyncio.Future[Any]] = field(default_factory=set)
    lines: dict[str, int] = field(default_factory=dict)
    first_delays: list[float] = field(default_factory=list)
    held_turns: int = 0
    requeued: int = 0
    packet_mode_seen: str | None = None
    #: the normalised text of the last face line said (D5: never the same line twice in a row)
    last_text: str | None = None
    #: the phase the open hold resumes (a failed hold replays what it cut into it)
    resume_phase: Any = None
    #: whose runtime this is: ``face`` (this module) or ``identity`` (r1_identity_episode reuses the
    #: cut, release, requeue and replay helpers with its own runtime, design v2 packet A2)
    label: str = "face"


class FaceEpisodeMixin:
    """The face episode for ``R1Interview`` (every hook is a no-op while ``self._face`` is None)."""

    # Class defaults: an interview built without ``__init__`` (some tests) reads the switch as off.
    _face: _FaceRuntime | None = None
    _face_ended: str | None = None
    _face_switch: str = FACE_OFF
    _face_driver: asyncio.Task[Any] | None = None
    _face_failures: int = 0
    #: (speaker, transcript index) of every integrity utterance row the route stored (answered
    #: 200) in this session, from any poster: ``session_facts``' count is how many there are
    _integrity_stored: frozenset[tuple[str, int]] = frozenset()

    # ------------------------------------------------------------------------------- setup

    def _face_init(self, meet: Any, log: Any) -> None:
        self._face: _FaceRuntime | None = None
        self._face_log = log
        if face_end_requested():  # M4: the timed ending is not available yet (read as 0)
            log.warn("unknown_event", error_type="r1_lexy_face_end_seconds_ignored")
        self._face_failures = 0
        self._integrity_stored = frozenset()
        self._face_switch = FACE_OFF
        self._face_driver: asyncio.Task[Any] | None = None
        self._face_ended: str | None = None  # R1_LEXY_FACE_END_SECONDS: read by ``_stop_outcome``
        if meet is None:
            return
        mode, invalid = face_switch()
        if invalid:
            log.error("unknown_event", error_type="r1_face_switch_invalid")
        if mode == FACE_OFF or getattr(self, "_sight", None) is None:
            return  # R1_LEXY_SIGHT off (no receiver): the switch does nothing
        self._face_switch = mode
        self._face_queue: list[_Queued] = []
        self._face_poster: Callable[[Mapping[str, Any]], Awaitable[tuple[int | None, str]]] = post_utterances
        self._face_retry_delays: tuple[float, ...] = POST_RETRY_DELAYS
        self._face_wall: Callable[[], float] = time.time
        self._face_rng = random.Random()
        self._face_end_s = face_end_seconds()

    def _face_fail(
        self, where: str, exc: BaseException, *, error_type: str = "r1_face_failed"
    ) -> None:
        """A failure anywhere in the face code (D1, D2): one log line (the error's type only), the
        open episode ends (no new one until the face state changes), and after
        ``FACE_MAX_FAILURES`` the face mode is off for the session.  Never raises."""
        try:
            self._face_failures = getattr(self, "_face_failures", 0) + 1
            self._face_log.warn(
                "unknown_event", error_type=error_type, error_category=type(exc).__name__,
                schema=where, option_count=self._face_failures,
            )
            face = self._face
            if face is not None and face.engine is not None:
                face.engine.end(self._clock(), "error", quiet=True)  # type: ignore[attr-defined]
                face.due.clear()
            if self._face_failures >= FACE_MAX_FAILURES:
                self._face_off()
        except Exception:  # noqa: BLE001 - the failure path itself never raises
            pass

    def _face_closed_by_camera(self) -> None:
        self._face_log.info(
            "unknown_event", error_type="r1_face_episode", error_category="closed_camera"
        )

    def _face_off(self) -> None:
        """The face mode is off for the rest of the session (after ``FACE_MAX_FAILURES``).  Lines
        already said are still recorded; a hold under way is released by its own wrapper."""
        face = self._face
        self._face_switch = FACE_OFF
        if face is None or face.mode == FACE_OFF:
            return
        face.mode = FACE_OFF
        face.engine = None
        face.log_driver = None
        task, face.tick_task = face.tick_task, None
        if task is not None:
            task.cancel()
        face.due.clear()
        face.hold_done.set()
        self._face_log.warn(
            "unknown_event", error_type="r1_face_off", option_count=self._face_failures
        )

    def _face_bind_driver(self) -> None:
        """From ``run()``: the one task allowed to hold (B1); the identity holds use it too."""
        if self._face_switch != FACE_OFF or getattr(self, "_ident", None) is not None:
            self._face_driver = asyncio.current_task()

    def _face_say(self) -> bool:
        face = self._face
        return face is not None and face.mode == "say"

    # ------------------------------------------------------------------------------ packets

    def _face_packet(self, receiver: Any) -> None:
        """From step 1's ``_sight_packet`` after a packet was accepted (never raises)."""
        if self._face_switch == FACE_OFF:
            return
        try:
            self._face_packet_inner(receiver)
        except Exception as exc:  # noqa: BLE001 - presence never breaks the interview
            self._face_fail("packet", exc, error_type="r1_face_packet_failed")

    def _face_packet_inner(self, receiver: Any) -> None:
        extras = getattr(receiver, "extras", None)
        wanted = getattr(extras, "face_mode", None)
        face = self._face
        if face is None:
            if wanted not in ("log", "say"):
                return  # the API's switch is not effective for this booking: nothing is built
            face = self._face_build(wanted)
        elif wanted in ("log", "say") and wanted != face.packet_mode_seen:
            self._face_log.info("unknown_event", error_type="r1_face_mode", error_category="changed_ignored")
            face.packet_mode_seen = wanted
        now = self._clock()  # type: ignore[attr-defined]
        if extras is not None:
            lost = face.stats.note(extras.epoch, extras.seq, now, extras.machine)
            if lost:
                self._face_log.info(
                    "unknown_event", error_type="r1_face_packet_gap", option_count=min(lost, 1_000_000)
                )
            if extras.dropped:
                self._face_log.info(
                    "unknown_event", error_type="r1_face_packet_field_dropped", option_count=extras.dropped
                )
        state = receiver.current()
        key = getattr(state, "key", "unknown")
        wire = getattr(extras, "episode", None)
        absent_ms = getattr(extras, "absent_ms", None)
        if face.log_driver is not None:
            face.log_driver.on_packet(key, now, wire, absent_ms)
            return
        self._face_observe(key, now, wire=wire, absent_ms=absent_ms)

    def _face_build(self, wanted: str) -> _FaceRuntime:
        say = self._face_switch == FACE_ON and wanted == "say"
        face = _FaceRuntime(mode="say" if say else "log", packet_mode_seen=wanted)
        face.queue = self._face_queue  # the lines queued before the first packet are known too
        self._face = face
        if say:
            face.engine = FaceEpisodes(rng=self._face_rng)
        else:
            driver = FaceLogDriver(
                clock=self._clock,  # type: ignore[attr-defined]
                state=self._face_state_key,
                agent_speaking=lambda: self._agent_state in ("speaking", "thinking"),  # type: ignore[attr-defined]
                user_speaking=lambda: self._user_state == "speaking",  # type: ignore[attr-defined]
                log=lambda error_type, **meta: self._face_log.info(
                    "unknown_event", error_type=error_type, **meta
                ),
                rng=self._face_rng,
            )
            face.log_driver = driver
            if wanted == "say":
                driver.note_say_as_log()
            with contextlib.suppress(RuntimeError):
                face.tick_task = asyncio.ensure_future(self._face_tick_loop())
        self._face_log.info("unknown_event", error_type="r1_face_mode", error_category=face.mode)
        return face

    async def _face_tick_loop(self) -> None:
        """``log``: the 0.25 s tick (cancelled at close)."""
        while True:
            await asyncio.sleep(LOG_TICK_S)
            face = self._face
            if face is None or face.log_driver is None or getattr(self, "_exiting", False):
                return
            with contextlib.suppress(Exception):
                face.log_driver.tick(self._clock())  # type: ignore[attr-defined]

    def _face_state_key(self) -> str | None:
        """The presence state now (``unknown`` once packets stop for 12 s), None before the first."""
        state = self._sight_state()  # type: ignore[attr-defined]
        return None if state is None else state.key

    def _face_observe(
        self, key: str | None, now: float, *, wire: str | None = None, absent_ms: int | None = None
    ) -> None:
        face = self._face
        if face is None or face.engine is None or key is None:
            return
        before = face.engine.key
        camera_pause = bool(getattr(self, "_media_holding", False))
        if camera_pause and not face.holding and face.engine.open_episode() is not None:
            face.engine.end(now, "camera")  # D3: the camera pause has the interview; closed
            self._face_closed_by_camera()
        # In the camera pause no episode starts: one that is still due after it starts then (D3).
        opened = face.engine.observe(
            key, now, wire=wire, absent_ms=absent_ms, may_open=not camera_pause
        )
        changed = opened is not None or face.engine.key != before
        if opened is not None:
            ep = face.engine.episode
            self._face_log.info(
                "unknown_event", error_type="r1_face_episode", error_category=opened,
                schema=None if ep is None else ep.episode_id,
            )
        if face.engine.hold_due() and not face.holding:
            if not face.due.is_set():
                face.due_loop = asyncio.get_running_loop().time()
                face.due.set()
                changed = True
        elif not face.engine.hold_due():
            face.due.clear()
        if changed:
            self._wake()  # type: ignore[attr-defined]  # only on a change (this runs in the attention check)

    def _face_refresh(self) -> None:
        face = self._face
        if face is not None and face.engine is not None:
            self._face_observe(self._face_state_key(), self._clock())  # type: ignore[attr-defined]

    # --------------------------------------------------------------------------- conditions

    def _face_busy(self) -> bool:
        """She is speaking or thinking, a reply is open, or the candidate is talking."""
        return bool(
            self._agent_state in ("speaking", "thinking")  # type: ignore[attr-defined]
            or self._open_replies  # type: ignore[attr-defined]
            or self._user_state == "speaking"  # type: ignore[attr-defined]
        )

    def _face_may_hold(self) -> bool:
        face = self._face
        return (
            face is not None
            and face.engine is not None
            and not face.holding
            and not getattr(self, "_media_holding", False)
            and self._media_in_live_phase()  # type: ignore[attr-defined]
            and self._stop_outcome() is None  # type: ignore[attr-defined]
        )

    @_contained("due", False)
    def _face_due(self) -> bool:
        """From ``_media_pause_due`` (the driver's attention check): the episode must be held now."""
        if not self._face_say() or not self._face_may_hold():
            return False
        self._face_refresh()
        engine = self._face.engine  # type: ignore[union-attr]
        if not engine.hold_due():
            return False
        if engine.key == "present" and self._face_busy():
            return False  # the past-tense line never cuts anything: it waits for a quiet moment
        return True

    @_contained("wake", None)
    def _face_wake_in(self) -> float | None:
        """From ``_media_wake_in``: when the driver must look again."""
        if not self._face_say() or self._face.holding:  # type: ignore[union-attr]
            return None
        engine = self._face.engine  # type: ignore[union-attr]
        if engine.hold_due():
            return 0.1  # due, but waiting for a quiet moment (the past-tense line) or a live phase
        if engine.open_episode() is not None:
            return HOLD_POLL_SECONDS
        return None

    # ------------------------------------------------------------------------ queued lines

    @_contained("queued", None)
    def _face_note_queued(self, handle: Any, text: str, voice: str, marker: str, interruptible: bool) -> None:
        """From ``_start_text`` (switch on): remember the line until its playout ends (B2)."""
        queue = getattr(self, "_face_queue", None)
        if queue is None or handle is None or (self._face is not None and self._face.mode != "say"):
            return
        entry = _Queued(handle, text, voice, marker, interruptible)
        queue.append(entry)

        def finished(_handle: Any = None) -> None:
            entry.finished = True
            with contextlib.suppress(ValueError):
                queue.remove(entry)

        add = getattr(handle, "add_done_callback", None)
        if callable(add):
            with contextlib.suppress(Exception):
                add(finished)

    def _face_protected_queued(self, rt: Any = None) -> bool:
        face = self._face if rt is None else rt
        replays = getattr(face, "replays", ())  # IDENTITY: a line it said again is not cut again
        return face is not None and any(
            not entry.finished and (is_protected(entry.marker) or id(entry.handle) in replays)
            for entry in face.queue
        )

    # --------------------------------------------------------------------------- the cut

    async def _face_cut(self, due_at: float | None, rt: Any = None) -> None:
        """Wait (at most 1.0 s from when the episode became due) for a pause in the speech, then for
        any protected line, then cut what is still playing or queued and remember it (B2, M4).
        ``rt``: the identity runtime (r1_identity_episode) instead of the face one."""
        face = self._face if rt is None else rt
        assert face is not None
        cut_event = _rt_event(face, "cut")
        async with face.cut_lock:
            if face.cut_done:
                return
            loop = asyncio.get_running_loop()
            start = loop.time() if due_at is None else due_at
            while self._face_busy() and loop.time() < start + FIRST_WAIT_S:
                await asyncio.sleep(0.05)
            if face is self._face:
                self._face_refresh()
            if face.engine is not None and face.engine.key == "present" and self._face_busy():
                # Back before she could speak: nothing is cut; the past-tense line waits for a pause.
                face.cut_done = True
                self._face_log.info("unknown_event", error_type=cut_event, error_category="back")
                return
            limit = loop.time() + PROTECTED_WAIT_SECONDS
            while self._face_protected_queued(face) and loop.time() < limit:
                await asyncio.sleep(0.05)
            face.cut_done = True
            if self._face_protected_queued(face):
                self._face_log.warn("unknown_event", error_type=cut_event, error_category="protected_timeout")
                return  # a protected line is never cut: the episode speaks after it
            entries = [entry for entry in face.queue if not entry.finished]
            replays = [entry for entry in entries if entry.marker != FACE_AGAIN_MARKER]
            for entry in replays:
                face.remap[id(entry.handle)] = [entry.handle, None]
            face.pending.extend(replays)
            speeches = getattr(self, "_speeches", {})
            for speech_id in list(getattr(self, "_open_replies", ())):
                slot = speeches.get(speech_id)
                if slot is None:
                    continue
                slot.cut_by_face = True
                reply = getattr(slot, "reply", None)
                if reply is not None and face.cut_reply is None:
                    reply.attempt += 1  # M4: the cut speech is an earlier attempt; the retry records
                    face.cut_reply = reply
            face.cut_candidate = self._user_state == "speaking"  # type: ignore[attr-defined]
            if entries or self._face_busy():
                interrupt = getattr(self.session, "interrupt", None)  # type: ignore[attr-defined]
                if callable(interrupt):
                    with contextlib.suppress(Exception):
                        result = interrupt(force=True)
                        if asyncio.iscoroutine(result) or isinstance(result, asyncio.Future):
                            await asyncio.wait_for(result, 2.0)
            for entry in entries:
                with contextlib.suppress(ValueError):
                    face.queue.remove(entry)
            what = "scripted" if replays else "reply" if face.cut_reply is not None else (
                "candidate" if face.cut_candidate else "none"
            )
            self._face_log.info(
                "unknown_event", error_type=cut_event, error_category=what, option_count=len(replays)
            )

    # ------------------------------------------------------------------------- the playout

    async def _face_await_playout(self, handle: Any, marker: str, timeout: float) -> bool:
        """``_await_playout`` while the episode switch is on (B1).  True when it waited; False after
        a failure (counted; ``_await_playout`` then waits the plain way)."""
        try:
            await self._face_await_playout_inner(handle, marker, timeout)
            return True
        except Exception as exc:  # noqa: BLE001 - the face code never ends the interview
            self._face_fail("playout", exc)
            return False

    async def _face_await_playout_inner(self, handle: Any, marker: str, timeout: float) -> None:
        """The playout, or a face episode while it plays (B1).  IDENTITY: an identity episode due
        while it plays is handled the same way (``r1_identity_episode``); with no identity runtime
        this is the face path alone, as before."""
        face = self._face
        ident = self._ident_guard(lambda: self._ident_live(), None, "playout_live")  # type: ignore[attr-defined]
        assert face is not None or ident is not None
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        ignore_due = is_protected(marker)  # a protected line is never cut: it plays to its end
        # IDENTITY: a line an identity hold said again is never cut by identity a second time
        ignore_ident = False
        while True:
            wait_for_playout = getattr(handle, "wait_for_playout", None)
            if not callable(wait_for_playout):
                return
            play = asyncio.ensure_future(_await_value(wait_for_playout()))
            watch_due = face is not None and not ignore_due and self._face_may_hold()
            due = asyncio.ensure_future(face.due.wait()) if watch_due else None  # type: ignore[union-attr]
            watch_ident = (
                ident is not None and not ignore_due and not ignore_ident
                and self._ident_guard(lambda: self._ident_may_hold(), False, "playout_may")  # type: ignore[attr-defined]
            )
            idue = asyncio.ensure_future(ident.due.wait()) if watch_ident else None  # type: ignore[union-attr]
            waiting = {play} | ({due} if due is not None else set()) | ({idue} if idue is not None else set())
            try:
                done, _ = await asyncio.wait(
                    waiting, timeout=max(0.01, deadline - loop.time()), return_when=asyncio.FIRST_COMPLETED
                )
            except asyncio.CancelledError:
                play.cancel()
                if due is not None:
                    due.cancel()
                if idue is not None:
                    idue.cancel()
                raise
            if due is not None and due not in done:
                due.cancel()
            if idue is not None and idue not in done:
                idue.cancel()
            if play in done:
                exc = play.exception()
                if exc is not None:
                    self._face_log.warn(
                        "unknown_event", error_type="r1_playout_failed", error_category=type(exc).__name__
                    )
                    return
                replacement = await self._face_replacement(handle)
                if replacement is None:
                    return
                handle, deadline = replacement, loop.time() + timeout
                ignore_due = is_protected(marker)
                ignore_ident = ident is not None and id(handle) in getattr(ident, "replays", ())
                continue
            if not done:
                play.cancel()
                self._face_log.warn("unknown_event", error_type="r1_playout_timeout", error_category=marker)
                interrupt = getattr(handle, "interrupt", None)
                if callable(interrupt):
                    with contextlib.suppress(Exception):
                        interrupt(force=True)
                return
            play.cancel()
            if due is None or due not in done:
                # IDENTITY: an identity episode became due while this line plays (r1_identity_episode).
                ignore_due = True  # once per line, as for the face
                try:
                    await self._ident_playout_due(ident)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001 - counted as identity's, never the face's
                    self._ident_fail("playout", exc)  # type: ignore[attr-defined]
                continue
            # A face episode became due while this line plays.
            assert face is not None
            if not self._face_may_hold() or face.engine is None or not face.engine.hold_due():
                ignore_due = True  # not now (another pause, not a live phase): this line plays on
                continue
            if face.engine.key == "present":
                ignore_due = True  # back already: the past-tense line waits for a quiet moment
                continue
            ignore_due = True  # once per line: what follows is the hold, then its replacement
            if asyncio.current_task() is self._face_driver:
                await self._face_hold()
            else:
                await self._face_cut(face.due_loop)
                self._wake()  # type: ignore[attr-defined]

    def _ident_guard(self, call: Callable[[], Any], default: Any, where: str) -> Any:
        """IDENTITY: run an identity check from the face path; a failure is counted on identity's
        own counter (``_ident_fail``), never on the face's, and reads as ``default``."""
        if getattr(self, "_ident", None) is None:
            return default
        try:
            return call()
        except Exception as exc:  # noqa: BLE001
            self._ident_fail(where, exc)  # type: ignore[attr-defined]
            return default

    async def _ident_playout_due(self, ident: Any) -> None:
        """IDENTITY: a due identity line while one of her lines plays: the hold (the driver), else
        the cut.  A hold back in force without a line never cuts her line (only a due line does)."""
        if not self._ident_may_hold() or not self._ident_line_due(hold=False):  # type: ignore[attr-defined]
            return
        if asyncio.current_task() is self._face_driver:
            await self._ident_hold()  # type: ignore[attr-defined]
        else:
            await self._face_cut(ident.due_loop, rt=ident)
            self._wake()  # type: ignore[attr-defined]

    async def _face_replacement(self, handle: Any) -> Any:
        """The line that replaces ``handle`` after a hold (None: it was not cut, or not replayed)."""
        face = self._face
        ident = getattr(self, "_ident", None)
        if ident is not None and id(handle) in ident.remap:
            face = ident  # IDENTITY: an identity hold cut this line
        if face is None:
            return None
        record = face.remap.get(id(handle))
        if record is None:
            return None
        if record[1] is None:
            loop = asyncio.get_running_loop()
            limit = loop.time() + HANDOVER_START_SECONDS
            while record[1] is None and not face.hold_done.is_set():
                if not face.hold_started.is_set() and loop.time() >= limit:
                    # The driver never came: this task replays what was cut itself.
                    self._face_log.warn("unknown_event", error_type=_rt_event(face, "handover"), error_category="no_driver")
                    self._face_requeue(face)
                    face.cut_done = False
                    break
                if getattr(self, "_exiting", False) or self._stop_outcome() is not None:  # type: ignore[attr-defined]
                    break
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(asyncio.shield(face.hold_done.wait()), 0.5)
        face.remap.pop(id(handle), None)
        return record[1]

    # ---------------------------------------------------------------------------- the hold

    async def _face_hold(self) -> str | None:
        """Hold the interview for one face episode (the driver only).  Returns a stop outcome.
        Never raises (D1): a failure ends the episode cleanly and the interview goes on."""
        try:
            return await self._face_hold_inner()
        except Exception as exc:  # noqa: BLE001 - the face code never ends the interview
            self._face_fail("hold", exc)
            await self._face_recover()
            return self._stop_outcome()  # type: ignore[attr-defined]

    async def _face_recover(self) -> None:
        """After a failed hold: the pause is left, the hold released, and only what it cut is said
        again (a cut reply, or the cut scripted lines); no face line and no re-asked question."""
        face = self._face
        machine = self.machine  # type: ignore[attr-defined]
        with contextlib.suppress(Exception):
            if machine.phase is R1Phase.PAUSED_MEDIA and not getattr(self, "_media_holding", False):
                self._media_leave_pause()  # type: ignore[attr-defined]
        if face is None:
            return
        with contextlib.suppress(Exception):
            if face.holding:
                self._face_release()
        try:
            await self._face_replay(face.resume_phase or machine.phase, nothing_else=True)
        except Exception:  # noqa: BLE001 - the cut reply is dropped instead
            with contextlib.suppress(Exception):
                self._face_drop_replay()
        with contextlib.suppress(Exception):
            self._restart_silence_window()  # type: ignore[attr-defined]

    async def _face_hold_inner(self) -> str | None:
        face = self._face
        assert face is not None and face.engine is not None
        engine = face.engine
        machine = self.machine  # type: ignore[attr-defined]
        loop = asyncio.get_running_loop()
        face.holding = True
        face.requeued = 0
        face.due.clear()
        face.hold_done.clear()
        face.hold_started.set()
        entered = False
        released = False
        outcome: str | None = None
        departed = takeover = False
        resume_phase = machine.phase
        face.resume_phase = resume_phase
        try:
            await self._face_cut(face.due_loop)
            if self._stop_outcome() is not None:  # type: ignore[attr-defined]
                return self._stop_outcome()  # type: ignore[attr-defined]
            self._face_refresh()
            if engine.key == "present" and self._face_busy() and not face.pending:
                released = True  # back already, and a line plays: the past-tense line comes at a pause
                self._face_release()
                return None
            if engine.open_episode() is None or not self._media_in_live_phase():  # type: ignore[attr-defined]
                released = True
                self._face_release()
                await self._face_replay(resume_phase)
                return self._stop_outcome()  # type: ignore[attr-defined]
            in_transition = machine.phase is R1Phase.TRANSITION
            loop_started = loop.time()
            resume_phase = self._media_enter_pause(  # type: ignore[attr-defined]
                published=FACE_PAUSE_PHASE
            )
            face.resume_phase = resume_phase
            entered = True
            ep = engine.open_episode()
            self._face_log.info(
                "unknown_event", error_type="r1_face_hold", error_category="start",
                schema=None if ep is None else ep.episode_id, phase=resume_phase.value,
            )
            progress = self._clock()  # type: ignore[attr-defined]
            while True:
                stop = self._stop_outcome()  # type: ignore[attr-defined]
                if stop is not None:
                    outcome = stop
                    break
                if self._candidate_departed or not self._candidate_present:  # type: ignore[attr-defined]
                    departed = True
                    engine.end(self._clock(), "departed")  # type: ignore[attr-defined]
                    break
                self._face_refresh()
                now = self._clock()  # type: ignore[attr-defined]
                ep = engine.open_episode()
                if ep is None:
                    break
                if self._face_camera_takeover(now):
                    takeover = True
                    engine.end(now, "camera")
                    break
                if self._face_end_s > 0 and now - ep.opened_at >= self._face_end_s:
                    outcome = await self._face_end_interview()
                    break
                kind = engine.step(now, busy=self._user_state == "speaking")  # type: ignore[attr-defined]
                if kind is not None:
                    await self._face_speak(kind)
                    progress = self._clock()  # type: ignore[attr-defined]
                    if kind in ENDING_KINDS:
                        break
                    continue
                if now - progress >= HOLD_BACKSTOP_SECONDS:
                    # B2: no state may hold the interview without a line; _face_hold releases it.
                    raise FaceHoldStuck()
                wake = engine.wake_in(now, busy=self._user_state == "speaking")  # type: ignore[attr-defined]
                wait = HOLD_POLL_SECONDS if wake is None else min(HOLD_POLL_SECONDS, wake)
                await self._wait_for_turn_or_attention(max(0.01, wait))  # type: ignore[attr-defined]
            if in_transition:
                self._transition_paused_seconds += loop.time() - loop_started  # type: ignore[attr-defined]
            self._media_leave_pause()  # type: ignore[attr-defined]
            entered = False
            self._drop_stale_turns()  # type: ignore[attr-defined]
            self._restart_silence_window()  # type: ignore[attr-defined]
            ep = engine.episode
            self._face_log.info(
                "unknown_event", error_type="r1_face_hold", error_category="end",
                rejection_reason=(outcome and "stop") or ("departed" if departed else None)
                or ("camera" if takeover else None) or (ep.ended_by if ep is not None else None) or "none",
            )
            if outcome is not None or departed:
                self._face_drop_replay()
                return outcome
            engine_rp = getattr(self, "_engine", None)
            if engine_rp is not None and resume_phase in (R1Phase.ROLEPLAY, R1Phase.ASIDE):
                # As after a rejoin: a question of hers that was open does not take what follows.
                with contextlib.suppress(Exception):
                    engine_rp.end_question_lapsed()
                    engine_rp.wrap_question_lapsed(machine.roleplay_elapsed)
            if takeover:
                # D3: the episode is closed; the camera pause says its lines and asks the question
                # again, and nothing of the face episode is said or replayed after it.
                released = True
                self._face_release(replay_scripted=False)
                self._face_drop_replay()
                self._face_closed_by_camera()
                stop = await self._media_hold()  # type: ignore[attr-defined]
                if stop is not None:
                    return stop
                return self._stop_outcome()  # type: ignore[attr-defined]
            released = True
            self._face_release()
            await self._face_replay(resume_phase)
            self._restart_silence_window()  # type: ignore[attr-defined]
            return self._stop_outcome()  # type: ignore[attr-defined]
        finally:
            if entered:
                with contextlib.suppress(Exception):
                    self._media_leave_pause()  # type: ignore[attr-defined]
            if not released:
                with contextlib.suppress(Exception):
                    self._face_release()

    def _face_release(self, *, replay_scripted: bool = True, rt: Any = None) -> None:
        """The hold is over: queue the cut scripted lines again in order (B2) and let waiters go."""
        face = self._face if rt is None else rt
        if face is None:
            return
        if replay_scripted:
            self._face_requeue(face)
        face.holding = False
        face.cut_done = False
        face.hold_started.clear()
        face.hold_done.set()
        self._wake()  # type: ignore[attr-defined]

    def _face_requeue(self, rt: Any = None) -> None:
        face = self._face if rt is None else rt
        if face is None:
            return
        pending, face.pending = face.pending, []
        if not pending:
            return
        if self._stop_outcome() is not None or self._candidate_departed or not self._candidate_present:  # type: ignore[attr-defined]
            for entry in pending:
                record = face.remap.get(id(entry.handle))
                if record is not None:
                    record[1] = None
            return
        for entry in pending:
            try:
                new = self._start_text(  # type: ignore[attr-defined]
                    entry.text, interruptible=entry.interruptible, marker=entry.marker, voice=entry.voice
                )
            except Exception:  # noqa: BLE001 - the line is lost, the interview goes on
                new = None
            record = face.remap.get(id(entry.handle))
            if record is not None:
                record[1] = new
            replays = getattr(face, "replays", None)  # IDENTITY: its replays are cut at most once
            if replays is not None and new is not None:
                key = id(new)
                replays.add(key)
                add = getattr(new, "add_done_callback", None)
                if callable(add):
                    with contextlib.suppress(Exception):
                        add(lambda _h=None, key=key: replays.discard(key))
        face.requeued += len(pending)
        self._face_log.info("unknown_event", error_type=_rt_event(face, "replay"), error_category="scripted",
                            option_count=len(pending))

    def _face_drop_replay(self, rt: Any = None) -> None:
        """No replay into an empty room or after a stop: the cut lines are dropped."""
        face = self._face if rt is None else rt
        if face is None:
            return
        face.pending = []
        reply, face.cut_reply = face.cut_reply, None
        face.cut_candidate = False
        if reply is not None:
            with contextlib.suppress(Exception):
                self._retry_abandoned(reply)  # type: ignore[attr-defined]

    async def _face_replay(
        self, resume_phase: R1Phase, *, nothing_else: bool = False, rt: Any = None
    ) -> None:
        """After the hold: the cut model reply again (M4), or "carry on" for a cut candidate, or her
        last question / the learner's last line when nothing was in flight (B3)."""
        face = self._face if rt is None else rt
        if face is None:
            return
        replay_event = _rt_event(face, "replay")
        replayed_scripted = face.requeued > 0
        reply, face.cut_reply = face.cut_reply, None
        candidate, face.cut_candidate = face.cut_candidate, False
        if self._stop_outcome() is not None or self._candidate_departed or not self._candidate_present:  # type: ignore[attr-defined]
            if reply is not None:
                self._retry_abandoned(reply)  # type: ignore[attr-defined]
            return
        if reply is not None:
            self._face_log.info("unknown_event", error_type=replay_event, error_category="reply")
            await self._retry_reply(self.machine.phase, reply)  # type: ignore[attr-defined]
            return
        if replayed_scripted or nothing_else:
            return
        if candidate:
            self._face_log.info("unknown_event", error_type=replay_event, error_category="carry_on")
            await self._say_text(  # type: ignore[attr-defined]
                CARRY_ON_LINE, interruptible=False, marker=FACE_AGAIN_MARKER, voice=INTERVIEWER
            )
            return
        repeat = self._media_repeat(resume_phase)  # type: ignore[attr-defined]
        if repeat is not None:
            self._face_log.info("unknown_event", error_type=replay_event, error_category="repeat")
            await self._say_text(  # type: ignore[attr-defined]
                repeat[0], interruptible=False, marker=FACE_AGAIN_MARKER, voice=repeat[1]
            )

    def _face_camera_takeover(self, now: float) -> bool:
        """M5: with ``R1_MEET_MEDIA_REQUIRED=on`` a camera that went off takes over the episode."""
        tracker = getattr(self, "_media", None)
        if tracker is None or not self._media_active():  # type: ignore[attr-defined]
            return False
        with contextlib.suppress(Exception):
            return bool(tracker.kind_due("cam", now))
        return False

    async def _face_end_interview(self) -> str:
        """``R1_LEXY_FACE_END_SECONDS`` (default 0 = never): the goodbye, then ``media_off``."""
        self._face_log.info("unknown_event", error_type="r1_face_end")
        self._goodbye_spoken = True  # type: ignore[attr-defined]
        with contextlib.suppress(Exception):
            await self._say_text(  # type: ignore[attr-defined]
                END_LINE, interruptible=False, marker=FACE_MARKER + "END", voice=INTERVIEWER
            )
        stop = self._stop_outcome()  # type: ignore[attr-defined]
        if stop is not None:
            return stop
        ended = "complete" if self.machine.roleplay_finished else FACE_END_OUTCOME  # type: ignore[attr-defined]
        self._face_ended = ended  # every later ``_stop_outcome`` reads it (in-line holds too)
        return ended

    # ------------------------------------------------------------------------------ her lines

    async def _face_speak(self, kind: str) -> None:
        face = self._face
        assert face is not None and face.engine is not None
        engine = face.engine
        ep = engine.open_episode()
        if ep is None:
            return
        text, source = await self._face_line_text(kind, ep)
        face.last_text = normalize(text)
        now = self._clock()  # type: ignore[attr-defined]
        first = not ep.first_said and kind in (KIND_FIRST, KIND_PAST)
        engine.line_started(kind, now)
        if first and ep.first_delay is not None:
            face.first_delays.append(ep.first_delay)
        face.lines[kind] = face.lines.get(kind, 0) + 1
        marker = FACE_MARKER + kind.upper()
        self._face_log.info(
            "unknown_event", error_type="r1_face_line", error_category=kind, schema=ep.episode_id,
            duration_sec=round(max(0.0, now - ep.opened_at), 3), rejection_reason=source,
        )
        try:
            handle = self._start_text(text, interruptible=False, marker=marker, voice=INTERVIEWER)  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001 - the episode goes on without this line
            self._face_log.warn("unknown_event", error_type="r1_face_say_failed", error_category=kind)
            engine.line_ended(kind, self._clock())  # type: ignore[attr-defined]
            return
        handle_id = getattr(handle, "id", None)
        if handle_id is not None:
            face.tagged[str(handle_id)] = _Tag(
                UTTERANCE_KIND[kind], text, source, ep.episode_id, self._face_wall()
            )
        await self._await_playout(handle, marker, FACE_LINE_PLAYOUT_SECONDS)  # type: ignore[attr-defined]
        engine.line_ended(kind, self._clock())  # type: ignore[attr-defined]
        if source == "generated":
            self._face_pool_after(kind, text)

    async def _face_line_text(self, kind: str, ep: Any) -> tuple[str, str]:
        """A pool line (in her own words) when one is ready in time, else a fixed line; never a line
        already said in this episode while an unsaid one is left."""
        from r1_face_lines import FIXED_LINES, KINDS as POOL_KINDS, face_pool_of

        face = self._face
        assert face is not None
        said = face.said.setdefault(ep.number, set())
        pool = face_pool_of(self)
        last = face.last_text
        if pool is not None and kind in POOL_KINDS:
            wait = POOL_WAIT_FAST_S if kind in (KIND_FIRST, KIND_PAST, KIND_ACK) else POOL_WAIT_SLOW_S
            task = asyncio.ensure_future(pool.next(kind, ep.episode_id))
            late = functools.partial(self._face_pool_late, pool, ep.episode_id)
            line = None
            try:
                line = await asyncio.wait_for(asyncio.shield(task), wait)
            except asyncio.CancelledError:
                task.add_done_callback(late)
                raise
            except asyncio.TimeoutError:
                task.add_done_callback(late)  # its late line is given back, never said
            except Exception:  # noqa: BLE001 - a fixed line is said instead
                line = None
            if line is not None:
                norm = normalize(line.text)
                if norm not in said and norm != last:
                    said.add(norm)
                    return line.text, str(line.source)
                with contextlib.suppress(Exception):
                    pool.give_back(line, ep.episode_id)  # not said: unused again
        fixed = (SETTLE_LINE,) if kind == KIND_SETTLE else tuple(FIXED_LINES.get(kind, ()))
        if not fixed:
            fixed = (SETTLE_LINE,)
        # D5: in turn, from where this kind last stopped (across episodes): an unsaid line of this
        # episode first, and never the line said last.
        start = face.fixed_turns.get(kind, 0) % len(fixed)
        order = [fixed[(start + step) % len(fixed)] for step in range(len(fixed))]
        pick = next((t for t in order if normalize(t) not in said and normalize(t) != last), None)
        if pick is None:
            pick = next((t for t in order if normalize(t) != last), order[0])
        face.fixed_turns[kind] = (fixed.index(pick) + 1) % len(fixed)
        said.add(normalize(pick))
        return pick, "fixed"

    def _face_pool_late(self, pool: Any, episode_id: str, task: Any) -> None:
        """A pool line that came after its wait: given back unused, never said."""
        if task.cancelled() or task.exception() is not None:
            return
        line = task.result()
        if line is None:
            return
        with contextlib.suppress(Exception):
            pool.give_back(line, episode_id)
        with contextlib.suppress(Exception):
            self._face_log.info(
                "unknown_event", error_type="r1_face_pool_late", error_category=line.kind
            )

    def _face_pool_after(self, kind: str, text: str) -> None:
        from r1_face_lines import face_pool_of

        pool = face_pool_of(self)
        if pool is None:
            return
        with contextlib.suppress(Exception):
            pool.note_used(kind)
        with contextlib.suppress(Exception):
            pool.evict(text)

    # --------------------------------------------------------------------- held turns (B3)

    @_contained("held_turn", False)
    def _face_turn_held(self, turn: Any) -> bool:
        """A committed candidate turn during a hold: row written, no reply, recorded as held."""
        face = self._face
        if face is None or face.mode != "say" or not face.holding:
            return False
        self._write_candidate_row(getattr(turn, "row", None))  # type: ignore[attr-defined]
        latency = getattr(self, "_latency", None)
        held = getattr(latency, "held", None)
        if callable(held):
            held()
        spec = getattr(self, "_spec_committed", None)
        if spec is not None:
            self._spec_committed = None
            with contextlib.suppress(Exception):
                self._discard_spec(spec, "discarded_mode")  # type: ignore[attr-defined]
        face.held_turns += 1
        index = getattr(turn, "index", None)
        ep = face.engine.episode if face.engine is not None else None
        if isinstance(index, int) and ep is not None:
            self._face_record({
                "episode_id": ep.episode_id,
                "flag_id": None,
                "transcript_turn_index": index,
                "spoken_at": _iso_ms(self._face_wall()),
                "speaker": "candidate",
                "kind": "candidate_held",
            })
        self._face_log.info("unknown_event", error_type="r1_face_turn_held", turn_index=index)
        self._wake()  # type: ignore[attr-defined]
        return True

    @_contained("held_reply", False)
    def _face_llm_held(self, reply: Any) -> bool:
        """``llm_node_stream`` during a hold: produce nothing; the reply is asked again after it."""
        face = self._face
        if face is None or face.mode != "say" or not face.holding:
            return False
        if reply is not None and face.cut_reply is None:
            reply.attempt += 1  # M4: whatever this generation started is an earlier attempt
            face.cut_reply = reply
        self._face_log.info("unknown_event", error_type="r1_face_llm_held")
        return True

    # --------------------------------------------------------------------- the transcript

    @_contained("is_line", False)
    def _face_is_line(self, slot: Any) -> bool:
        """From ``_remember_bot_turn``: her face lines never reach a model's context."""
        face = self._face
        handle_id = None if slot is None else getattr(getattr(slot, "handle", None), "id", None)
        return face is not None and handle_id is not None and str(handle_id) in face.tagged

    @_contained("bot_turn", None)
    def _face_after_bot_turn(self, index: int | None, slot: Any, interrupted: bool) -> None:
        """After the row of one of her face lines is written: post its utterance row (it has
        finished or been cut, so ``played_ms`` and ``interrupted`` are final)."""
        face = self._face
        handle_id = None if slot is None else getattr(getattr(slot, "handle", None), "id", None)
        if face is None or handle_id is None:
            return
        tag = face.tagged.pop(str(handle_id), None)
        if tag is None or not isinstance(index, int):
            return
        row: dict[str, Any] = {
            "episode_id": tag.episode_id,
            "flag_id": None,
            "transcript_turn_index": index,
            "spoken_at": _iso_ms(tag.wall),
            "interrupted": bool(interrupted),
            "speaker": "bot",
            "kind": tag.kind,
            "text": tag.text[:TEXT_LIMIT],
            "source": tag.source if tag.source in ("generated", "fixed") else "fixed",
        }
        if getattr(slot, "finished_at", None) is not None:
            played = round(float(getattr(slot, "played_seconds", 0.0) or 0.0) * 1000)
            row["played_ms"] = max(0, min(3_600_000, played))
        self._face_record(row)

    def _face_record(self, row: dict[str, Any], rt: Any = None) -> None:
        """Post one utterance row in the background (counted for ``integrity_utterances``).
        ``rt``: the identity runtime (its own count and posts), else the face one."""
        face = self._face if rt is None else rt
        if face is None:
            return
        from r1_meet_integrity import session_id_of_room

        room = getattr(getattr(self, "ctx", None), "room", None)
        session_id = session_id_of_room(getattr(room, "name", None))
        if session_id is None:
            self._face_log.warn("unknown_event", error_type="r1_face_utterance_post_failed", error_category="no_session")
            return
        if not self._claim_utterance_key(row):  # SCENE: one row per (speaker, turn), any poster
            return
        face.utterances += 1
        body = {"session_id": session_id, "rows": [row]}
        try:
            task = asyncio.ensure_future(self._face_deliver(body))
        except RuntimeError:
            return
        face.posts.add(task)
        task.add_done_callback(face.posts.discard)

    async def _face_posts_settled(self, timeout: float = FACE_POSTS_DRAIN_SECONDS) -> None:
        """S1: wait (at most ``timeout``) for utterance posts still in flight, so the count read
        after it includes a row stored in the last second.  Never raises."""
        try:
            face = self._face
            ident = getattr(self, "_ident", None)  # IDENTITY: its rows count too
            posts = [*(face.posts if face is not None else ()), *(ident.posts if ident is not None else ())]
            pending = [task for task in posts if not task.done()]
            if pending:
                await asyncio.wait(pending, timeout=timeout)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - the count must never block the exit
            self._face_fail("posts", exc)

    async def _face_deliver(self, body: Mapping[str, Any]) -> None:
        word, status = "network", None
        attempts = 1 + len(self._face_retry_delays)
        for attempt in range(attempts):
            try:
                status, word = await self._face_poster(body)
            except Exception:  # noqa: BLE001 - a record never reaches the interview
                status, word = None, "network"
            if status == 200:  # never retried; a "partial" 200 counts only what it stored
                self._note_integrity_stored(stored_rows(body.get("rows"), word))
                self._face_log.info(
                    "unknown_event", error_type="r1_face_utterance_posted", option_count=attempt + 1
                )
                return
            if not retry_post(status, word) or attempt + 1 >= attempts:
                break
            await asyncio.sleep(self._face_retry_delays[attempt])
        fields: dict[str, Any] = {"error_category": word if status is None else "status"}
        if status is not None:
            fields["http_status"] = status
        self._face_log.warn("unknown_event", error_type="r1_face_utterance_post_failed", **fields)

    def _claim_utterance_key(self, row: Mapping[str, Any]) -> bool:
        """M4: the session-wide ``_utterance_keys`` (speaker, transcript index), shared by the face
        and scene posters: False when the key was posted already (it never is again)."""
        keys = self.__dict__.setdefault("_utterance_keys", set())
        key = (str(row.get("speaker")), row.get("transcript_turn_index"))
        if key in keys:
            return False
        keys.add(key)
        return True

    def _note_integrity_stored(self, rows: Any) -> None:
        """Rows the utterances route answered 200 for (any poster, any face mode).  Counted once per
        speaker and transcript index: a retry or a duplicate is the same row."""
        stored = set(getattr(self, "_integrity_stored", frozenset()))
        for row in rows:
            with contextlib.suppress(Exception):
                stored.add((str(row["speaker"]), int(row["transcript_turn_index"])))
        self._integrity_stored = frozenset(stored)

    @_contained("facts", dict)
    def _face_facts(self) -> dict[str, Any]:
        """``session_facts.integrity_utterances``: the API's definition (PR #648), the number of
        distinct rows the route STORED for the session (distinct speaker + transcript index answered
        200), never attempts, retries or refused rows; a post still in flight is not counted, so
        the count never asks the scorer to wait for a row that may not come.  Written whenever a
        row was stored (any poster, whatever the face mode), and as 0 in a session that could post
        rows (a Meet round with ``R1_LEXY_SIGHT`` on); left out otherwise (the row is as before)."""
        rows = len(getattr(self, "_integrity_stored", frozenset()))
        if rows > 0 or getattr(self, "_sight", None) is not None:
            return {"integrity_utterances": rows}
        return {}

    @_contained("absent_now", False)
    def _face_absent_now(self) -> bool:
        """From the camera pause's resume (D3): a face episode will start at once (the face is
        still out of view), so the camera resume leaves the question to the face episode."""
        face = self._face
        return bool(
            self._face_say() and face is not None and face.engine is not None
            and self._face_state_key() == "absent"
        )

    # -------------------------------------------------------------------------- the close

    @_contained("close", None)
    def _face_close(self) -> None:
        """From ``_begin_exit``: stop the tick, close the episode, log the summary (posts in flight
        are left to finish on their own; nothing waits for them)."""
        face = self._face
        if face is None:
            return
        task, face.tick_task = face.tick_task, None
        if task is not None:
            task.cancel()
        face.due.clear()
        face.hold_done.set()
        try:
            if face.log_driver is not None:
                face.log_driver.summary(face.stats)
                return
            engine = face.engine
            if engine is not None:
                engine.end(self._clock(), "closed")  # type: ignore[attr-defined]
            counts: list[tuple[str, float | None]] = [
                ("packets", face.stats.packets), ("gaps", face.stats.gaps),
                ("missing", face.stats.missing), ("loss_bp", round(face.stats.loss_pct * 100)),
                ("episodes", engine.episodes if engine else 0),
                ("continued", engine.continued if engine else 0),
                ("held_turns", face.held_turns), ("utterances", face.utterances),
                ("machine_known", 1 if face.stats.machine_known else 0),
            ]
            counts += [(f"said_{kind}", face.lines.get(kind, 0)) for kind in LINE_KINDS]
            for name, value in counts:
                self._face_log.info("unknown_event", error_type="r1_face_summary", schema=name,
                                    option_count=int(value or 0))
            for name, value in (("first_delay_p50", _percentile(face.first_delays, 50)),
                                ("first_delay_p95", _percentile(face.first_delays, 95))):
                if value is not None:
                    self._face_log.info("unknown_event", error_type="r1_face_summary", schema=name,
                                        duration_sec=round(value, 3))
        except Exception:  # noqa: BLE001 - the summary never stops the close
            pass


async def _await_value(value: Any) -> Any:
    if asyncio.iscoroutine(value) or isinstance(value, asyncio.Future) or hasattr(value, "__await__"):
        return await value
    return value


# Unused names kept importable for the tester's reference (timings live in r1_face_presence).
__all__ = [
    "BACK_HOLD_S", "CARRY_ON_LINE", "END_LINE", "FACE_END_OUTCOME", "FACE_SWITCH", "FaceEpisodeMixin",
    "FACE_MAX_FAILURES", "FACE_PAUSE_PHASE", "SETTLE_LINE", "UTTERANCE_KIND", "face_end_requested",
    "face_end_seconds",
    "face_switch",
    "is_protected", "post_utterances",
    "retry_post",
]
