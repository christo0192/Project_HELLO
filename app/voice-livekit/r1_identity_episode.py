"""Lexy speaks about who is on the call: a different face, a different voice, speech while the
candidate's lips are still (R1 Google Meet rounds; design v2 packet A2, rules V1-V12).

Owner 2026-12-18: she asks and never accuses; nothing here may block or change a verdict or end the
interview.  Switch ``R1_LEXY_IDENTITY_SPEAK`` = ``off`` (default) | ``on``; it needs
``R1_LEXY_SIGHT=on``.  Per kind the API's ``modes`` (relayed with ``identity`` in the presence
packet) say ``off``, ``log`` or ``say``:

* ``log``: the same decisions, made on a 0.25 s tick; one ``r1_identity_line`` log line per
  would-be line (``rejection_reason=would_say``); nothing is said, held, excluded or written.
* ``say``: the coordinator below.  It reuses the face episode's cut, release, requeue and replay
  helpers (``r1_face_episode``, ``rt=`` its own runtime) and its pause (``PAUSED_MEDIA`` published
  as ``paused_face``: R and S stop, rows are ``aside`` in the mock call).

THE COORDINATOR (V1): media pause > face missing > identity (face > lips > voice) > second-person
ask > scene.  An identity line is never due while the media pause or a face-missing episode is due,
holding or speaking; nor within 3 s after another integrity, face or scene line ended.

THE HOLDS (V7): the wrong face (``say``) holds turns from her first line until the episode ends or
60 s after that line; after it she keeps repeating, and turns are answered again.  A voice or lips
line holds her line plus one reply window of at most 8 s, with one reply held.  Every hold is
bounded by the 35 s backstop; three failures in a row switch identity speech off for the session
(a counter of its own).

THE MOCK CALL (V9): every identity line in the role-play is framed by code ("Stepping out of the
call for a second: ... Back to it."), in one utterance, as an aside (the pause); the learner's line
is said again after it (``_face_replay`` -> ``_media_repeat``).  R stops for the whole span.

Every spoken word is a frozen line from ``r1_script`` (never model text).  This module owns no
logger: it writes through the session's (``self._ident_log``).
"""
from __future__ import annotations

import asyncio
import contextlib
import os
import random
import time
from dataclasses import dataclass, field
from typing import Any, Mapping

from r1_face_episode import (
    FACE_LINE_PLAYOUT_SECONDS,
    FACE_PAUSE_PHASE,
    FIRST_WAIT_S,
    HOLD_BACKSTOP_SECONDS,
    HOLD_POLL_SECONDS,
    IDENT_MARKER,
    POST_RETRY_DELAYS,
    TEXT_LIMIT,
    _FaceRuntime,
    _iso_ms,
    _Tag,
    is_protected,
    post_utterances,
)
from r1_identity_presence import (
    FACE,
    LINE_ACK,
    LINE_EST_S,
    LINE_FIRST,
    LINE_REPEAT,
    LIPS,
    OTHER_LINE_GAP_S,
    REPLY_WINDOW_S,
    VOICE,
    IdentityEpisodes,
    IdentityLine,
)
from r1_phases import R1Phase
from r1_tts import INTERVIEWER

IDENT_SWITCH = "R1_LEXY_IDENTITY_SPEAK"
READ_SWITCH = "R1_LEXY_READ_ALOUD"
SMALL_TALK_SWITCH = "R1_LEXY_SMALL_TALK"

#: three failures in a row switch identity speech off for the session (not the face counter)
IDENT_MAX_FAILURES = 3
LOG_TICK_S = 0.25
#: a hold that waits for the media pause to become due (camera or microphone off) waits this long
#: at most: the media pause has its own hold, and an identity hold never blocks the interview
MEDIA_WAIT_S = 10.0
#: no compliment, scene opener or second-person ask within this long after an identity line
SCENE_QUIET_S = 30.0
#: the utterance kinds (design v2 section 0.7)
UTTERANCE_KIND = {
    LINE_FIRST: "identity_first",
    LINE_REPEAT: "identity_repeat",
    LINE_ACK: "identity_ack",
}
#: the lines that end another integrity, face or scene episode's speech (V3: 3 s gap after them)
_OTHER_LINE_PREFIXES = ("L-FACE-LINE-", "L-INT-", "L-MEDIA-", "L-SCENE-", "L-SIGHT-STEP-OUT")


#: literal reads (the environment contract check finds each switch by its name)
_READERS = {
    IDENT_SWITCH: lambda: os.getenv("R1_LEXY_IDENTITY_SPEAK"),
    READ_SWITCH: lambda: os.getenv("R1_LEXY_READ_ALOUD"),
    SMALL_TALK_SWITCH: lambda: os.getenv("R1_LEXY_SMALL_TALK"),
}


def switch_on(name: str, environ: Mapping[str, str] | None = None) -> tuple[bool, bool]:
    """``(on, invalid)`` for an ``off|on`` switch: exactly ``on`` (trimmed, any case) is on; empty
    and ``off`` are off; any other word is off and ``invalid``."""
    if environ is not None:
        raw = environ.get(name)
    elif name in _READERS:
        raw = _READERS[name]()
    else:
        raw = os.environ.get(name)
    value = (raw or "").strip().lower()
    if value == "on":
        return True, False
    return False, value not in ("", "off")


class IdentityHoldStuck(Exception):
    """An identity hold went ``HOLD_BACKSTOP_SECONDS`` without a line (its type is the reason)."""


@dataclass
class _IdentRuntime(_FaceRuntime):
    """The face runtime's queue, cut and hold fields, plus the identity engine and its state."""

    label: str = "identity"
    ident: IdentityEpisodes | None = None
    #: a packet asked for ``say`` for some kind (the hold machinery runs only then)
    say_seen: bool = False
    #: off for the session (the switch at start, or three failures in a row)
    dead: bool = False
    quiet_until: float = 0.0
    last_line_end: float | None = None
    hold_kind: str | None = None
    hold_episode_id: str | None = None
    #: the episode a held turn is recorded under when no line has set ``hold_episode_id`` yet
    last_episode_id: str | None = None
    reply_left: int = 0
    reply_kinds: tuple[str, ...] = ()
    #: the line became due while the candidate spoke and waited its 1.0 s already (V3)
    late: bool = False
    #: lines this runtime said again after a hold: never cut a second time (they play to the end)
    replays: set[int] = field(default_factory=set)
    timer: Any = None
    turns: dict[str, int] = field(default_factory=dict)
    frame_turns: int = 0
    modes_seen: tuple[str, ...] | None = None
    would_say: int = 0


class IdentityEpisodeMixin:
    """The identity coordinator for ``R1Interview`` (every hook is a no-op while ``_ident`` is None)."""

    _ident: _IdentRuntime | None = None
    _ident_failures: int = 0

    # ------------------------------------------------------------------------------- setup

    def _ident_init(self, meet: Any, log: Any) -> None:
        """After ``_face_init`` and ``_sight_init``: built only for a Meet round with the sight on."""
        self._ident = None
        self._ident_log = log
        self._ident_failures = 0
        if meet is None:
            return
        on, invalid = switch_on(IDENT_SWITCH)
        if invalid:
            log.error("unknown_event", error_type="r1_identity_switch_invalid", schema=IDENT_SWITCH)
        if not on or getattr(self, "_sight", None) is None:
            return
        rt = _IdentRuntime(mode="say", ident=IdentityEpisodes(rng=random.Random()))
        self._ident = rt
        # The utterance poster is the face module's (set there only when the face switch is on).
        if not hasattr(self, "_face_poster"):
            self._face_poster = post_utterances
            self._face_retry_delays = POST_RETRY_DELAYS
            self._face_wall = time.time

    def _ident_fail(self, where: str, exc: BaseException) -> None:
        """A failure anywhere in the identity code: one log line (the type only), every open
        episode ends, and after three in a row identity speech is off for the session."""
        try:
            self._ident_failures = int(getattr(self, "_ident_failures", 0) or 0) + 1
            self._ident_log.warn(
                "unknown_event", error_type="r1_identity_failed", error_category=type(exc).__name__[:64],
                schema=where, option_count=self._ident_failures,
            )
            rt = self._ident
            if rt is not None and rt.ident is not None:
                rt.ident.end_all(self._clock(), "error")  # type: ignore[attr-defined]
                rt.due.clear()
            if self._ident_failures >= IDENT_MAX_FAILURES:
                self._ident_off()
        except Exception:  # noqa: BLE001 - the failure path itself never raises
            pass

    def _ident_say_failed(self) -> None:
        """Her line could not be started: one more on identity's own failure count (the episode
        goes on and tries again); at the limit identity speech is off for the session."""
        with contextlib.suppress(Exception):
            self._ident_failures = int(getattr(self, "_ident_failures", 0) or 0) + 1
            if self._ident_failures >= IDENT_MAX_FAILURES:
                self._ident_off()

    def _ident_off(self) -> None:
        rt = self._ident
        if rt is None or rt.dead:
            return
        rt.dead = True
        for task in (rt.tick_task, rt.timer):
            with contextlib.suppress(Exception):
                if task is not None:
                    task.cancel()
        rt.tick_task = rt.timer = None
        rt.due.clear()
        rt.hold_done.set()
        self._ident_log.warn("unknown_event", error_type="r1_identity_off", option_count=self._ident_failures)

    def _ident_live(self) -> _IdentRuntime | None:
        """The runtime while ``say`` holds may happen (a packet asked for ``say``), else None."""
        rt = self._ident
        return rt if rt is not None and not rt.dead and rt.say_seen and rt.ident is not None else None

    # ------------------------------------------------------------------------------ packets

    def _ident_packet(self, receiver: Any) -> None:
        """From ``_sight_packet`` after a packet was accepted (never raises)."""
        rt = self._ident
        if rt is None or rt.dead or rt.ident is None:
            return
        try:
            extras = getattr(receiver, "extras", None)
            identity = getattr(extras, "identity", None)
            now = self._clock()  # type: ignore[attr-defined]
            events = rt.ident.observe(identity, getattr(extras, "epoch", None), now)
            if identity is not None:
                modes = tuple(str(identity.modes.get(kind, "off")) for kind in (FACE, VOICE, LIPS))
                if "say" in modes:
                    rt.say_seen = True
                if "log" in modes and rt.tick_task is None:
                    with contextlib.suppress(RuntimeError):
                        rt.tick_task = asyncio.ensure_future(self._ident_tick_loop())
                if modes != rt.modes_seen:
                    rt.modes_seen = modes
                    self._ident_log.info(
                        "unknown_event", error_type="r1_identity_mode",
                        error_category="-".join(modes),
                    )
            self._ident_log_events(events)
            if rt.holding and any(event != "opened" for event, _ep in events):
                # An ended episode releases its hold at once.
                self._wake()  # type: ignore[attr-defined]
            self._ident_refresh_due()
        except Exception as exc:  # noqa: BLE001 - presence never breaks the interview
            self._ident_fail("packet", exc)

    def _ident_log_events(self, events: list[tuple[str, Any]]) -> None:
        rt = self._ident
        if rt is not None and rt.ident is not None:
            events = [*events, *rt.ident.take_ended()]
        for event, ep in events:
            self._ident_log.info(
                "unknown_event", error_type="r1_identity_episode", error_category=event,
                schema=ep.episode_id, method=ep.mode,
            )

    def _ident_cue(self, rt: _IdentRuntime, due: bool) -> bool:
        """Set or clear the due event; a line that already waited its 1.0 s for the candidate to
        pause is cut for at once (``_face_cut`` counts from ``due_loop``)."""
        if due and not rt.due.is_set():
            rt.due_loop = asyncio.get_running_loop().time() - (FIRST_WAIT_S if rt.late else 0.0)
            rt.due.set()
            return True
        if not due:
            rt.due.clear()
        return False

    def _ident_user_quiet(self) -> None:
        """From ``_on_user_state_changed``: the candidate paused; a first line waiting for it is due
        now (V3).  Never raises."""
        rt = self._ident_live()
        if rt is None or rt.holding:
            return
        try:
            self._ident_refresh_due()
        except Exception as exc:  # noqa: BLE001
            self._ident_fail("quiet", exc)

    def _ident_refresh_due(self) -> None:
        """Set or clear the due event (the driver's cue) and schedule the next timed look."""
        rt = self._ident_live()
        if rt is None:
            return
        now = self._clock()  # type: ignore[attr-defined]
        due = self._ident_line_due(now)
        self._ident_log_events([])
        if due and not rt.holding:
            if self._ident_cue(rt, True):
                self._wake()  # type: ignore[attr-defined]
        elif not due:
            rt.due.clear()
        self._ident_schedule(now)

    def _ident_schedule(self, now: float) -> None:
        rt = self._ident_live()
        if rt is None or rt.ident is None:
            return
        if rt.timer is not None:
            rt.timer.cancel()
            rt.timer = None
        wake = rt.ident.wake_in(now, mode="say", busy=self._ident_candidate_busy())
        if rt.ident.media_since is not None:
            wake = 1.0  # V1: look again for the media coming back (its attributes wake nobody)
        if wake is None:
            return
        if wake <= 1e-3:
            # Due by time but not started (a higher item, a thank-you waiting for quiet, not a live
            # phase): look again at the hold pace, not 20 times a second.
            wake = HOLD_POLL_SECONDS
        with contextlib.suppress(RuntimeError):
            rt.timer = asyncio.get_running_loop().call_later(max(0.05, wake), self._ident_timer_fire)

    def _ident_timer_fire(self) -> None:
        rt = self._ident_live()
        if rt is None:
            return
        rt.timer = None
        try:
            self._ident_refresh_due()
            self._wake()  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001
            self._ident_fail("timer", exc)

    async def _ident_tick_loop(self) -> None:
        """``log`` modes: the would-be lines, every 0.25 s (cancelled at close)."""
        while True:
            await asyncio.sleep(LOG_TICK_S)
            rt = self._ident
            if rt is None or rt.dead or rt.ident is None or getattr(self, "_exiting", False):
                return
            try:
                self._ident_log_step(rt)
            except Exception as exc:  # noqa: BLE001
                self._ident_fail("log_tick", exc)

    def _ident_log_step(self, rt: _IdentRuntime) -> None:
        assert rt.ident is not None
        now = self._clock()  # type: ignore[attr-defined]
        self._ident_media_sync(now)
        busy = bool(
            self._agent_state in ("speaking", "thinking")  # type: ignore[attr-defined]
            or self._user_state == "speaking"  # type: ignore[attr-defined]
        )
        line = rt.ident.due(now, mode="log", busy=busy, quiet_until=rt.quiet_until)
        if line is None:
            return
        rt.ident.line_started(line, now)
        rt.ident.line_ended(line, now + LINE_EST_S)
        rt.would_say += 1
        self._ident_log.info(
            "unknown_event", error_type="r1_identity_line", error_category=line.label,
            schema=line.line, phase=self.machine.transcript_phase(),  # type: ignore[attr-defined]
            rejection_reason="would_say",
        )

    # --------------------------------------------------------------------------- conditions

    def _ident_higher_busy(self) -> bool:
        """V1: the media pause or a face-missing episode is due, holding or speaking."""
        if getattr(self, "_media_holding", False):
            return True
        face = getattr(self, "_face", None)
        if face is None or face.mode != "say":
            return False
        engine = face.engine
        return bool(
            face.holding or face.due.is_set() or face.tagged
            or (engine is not None and engine.open_episode() is not None)
        )

    def _ident_media(self, now: float) -> tuple[bool, bool]:
        """V1: ``(off, due)``: the candidate's camera or microphone is off (or a media pause is held),
        and whether the media pause itself is due now.  Only with ``R1_MEET_MEDIA_REQUIRED=on``."""
        if getattr(self, "_media_holding", False):
            return True, False
        tracker = getattr(self, "_media", None)
        if tracker is None or not self._media_active():  # type: ignore[attr-defined]
            return False, False
        try:
            turn = self._media_turn_since()  # type: ignore[attr-defined]
            due = bool(tracker.pause_due(now, turn))
            return due or bool(tracker.off_kinds(now, turn)), due
        except Exception:  # noqa: BLE001 - a media read never breaks identity speech
            return False, False

    def _ident_face_missing(self) -> bool:
        """A face-missing episode (``say``) is open, due or holding: it outranks identity speech,
        and the identity episodes wait for it as for a media pause (a line after it needs a packet
        received after it; the 60 s cap is not charged for it)."""
        face = getattr(self, "_face", None)
        if face is None or face.mode != "say":
            return False
        engine = face.engine
        return bool(
            face.holding or face.due.is_set()
            or (engine is not None and engine.open_episode() is not None)
        )

    def _ident_media_sync(self, now: float) -> bool:
        """Suspend the identity episodes while the media is off, resume them after (fresh evidence
        needed, the 60 s cap not charged).  Returns whether the media pause is due now."""
        rt = self._ident
        if rt is None or rt.ident is None:
            return False
        off, due = self._ident_media(now)
        if off or self._ident_face_missing():
            rt.ident.media_suspend(now)
        else:
            rt.ident.media_resume(now)
        return due

    def _ident_candidate_busy(self) -> bool:
        """V3: the candidate is mid-sentence (her first line waits up to 1.0 s past due for a
        pause; her own speech is cut by ``_face_cut`` as for the face lines)."""
        return getattr(self, "_user_state", None) == "speaking"

    def _ident_may_hold(self) -> bool:
        rt = self._ident_live()
        return (
            rt is not None
            and not rt.holding
            and not self._ident_higher_busy()
            and not getattr(self, "_read_open", False)  # never over the read-aloud (O7)
            and self._media_in_live_phase()  # type: ignore[attr-defined]
            and self._stop_outcome() is None  # type: ignore[attr-defined]
        )

    def _ident_line_due(self, now: float | None = None, *, hold: bool = True) -> bool:
        """A ``say`` line is due by the engine (a thank-you waits for a quiet moment), or, with
        ``hold``, the wrong-face hold is in force again without a line (V7: after a media pause or
        a face-missing episode, once a packet received after it still reports the mismatch, turns
        are held at once; the next line keeps its own cadence)."""
        rt = self._ident_live()
        if rt is None or rt.ident is None:
            return False
        now = self._clock() if now is None else now  # type: ignore[attr-defined]
        self._ident_media_sync(now)
        busy = self._ident_candidate_busy()
        line = rt.ident.due(now, mode="say", busy=busy, quiet_until=rt.quiet_until)
        if line is None:
            rt.late = False
            return hold and not rt.holding and rt.ident.face_hold_active(now)
        if line.line == LINE_ACK and self._face_busy():  # type: ignore[attr-defined]
            return False
        rt.late = busy
        return True

    def _ident_due(self) -> bool:
        """From ``_needs_attention``: an identity hold must start now (never raises)."""
        try:
            if not self._ident_may_hold():
                return False
            due = self._ident_line_due()
            rt = self._ident
            if rt is not None:
                self._ident_cue(rt, due)
            return due
        except Exception as exc:  # noqa: BLE001
            self._ident_fail("due", exc)
            return False

    def _ident_truth_key(self) -> str | None:
        """V11: ``mismatch`` (face mode ``say``) or ``someone`` (``log``) while the face state is
        ``mismatch``; None otherwise (and always with the switch off)."""
        try:
            rt = self._ident
            if rt is None or rt.dead or rt.ident is None:
                return None
            if rt.ident.effective(FACE, self._clock()) != "bad":  # type: ignore[attr-defined]
                return None
            mode = rt.ident.modes.get(FACE)
            return "mismatch" if mode == "say" else "someone" if mode == "log" else None
        except Exception as exc:  # noqa: BLE001
            self._ident_fail("truth", exc)
            return None

    def _ident_blocks_scene(self) -> bool:
        """V1/V11/O5: no compliment, opener or second-person ask during an identity episode and
        for 30 s after her last identity line."""
        try:
            rt = self._ident
            if rt is None or rt.dead or rt.ident is None:
                return False
            if self._ident_truth_key() is not None or rt.holding:
                return True
            now = self._clock()  # type: ignore[attr-defined]
            if any(
                rt.ident.active_bad(kind, now) and rt.ident.modes.get(kind) == "say"
                for kind in (FACE, VOICE, LIPS)
            ):
                return True
            return rt.last_line_end is not None and now - rt.last_line_end < SCENE_QUIET_S
        except Exception as exc:  # noqa: BLE001 - blocked when in doubt
            self._ident_fail("scene_block", exc)
            return True

    # ------------------------------------------------------------------------ queued lines

    def _ident_note_queued(self, handle: Any, text: str, voice: str, marker: str, interruptible: bool) -> None:
        """From ``_start_text``: every queued line is known (re-queued after a hold), and the end of
        another episode's line starts the 3 s quiet (V3)."""
        rt = self._ident
        if rt is None or rt.dead or handle is None:
            return
        try:
            from r1_face_episode import _Queued

            entry = _Queued(handle, text, voice, marker, interruptible)
            rt.queue.append(entry)
            other = bool(marker) and str(marker).startswith(_OTHER_LINE_PREFIXES)

            def finished(_handle: Any = None) -> None:
                entry.finished = True
                with contextlib.suppress(ValueError):
                    rt.queue.remove(entry)
                if other:
                    with contextlib.suppress(Exception):
                        rt.quiet_until = self._clock() + OTHER_LINE_GAP_S  # type: ignore[attr-defined]

            add = getattr(handle, "add_done_callback", None)
            if callable(add):
                add(finished)
        except Exception as exc:  # noqa: BLE001
            self._ident_fail("queued", exc)

    # ---------------------------------------------------------------------------- the hold

    async def _ident_hold(self) -> str | None:
        """Hold the interview for identity lines (the driver only).  Returns a stop outcome; never
        raises: a failure releases the hold and the interview goes on."""
        try:
            before = int(getattr(self, "_ident_failures", 0) or 0)
            outcome = await self._ident_hold_inner()
            if self._ident_failures == before:
                self._ident_failures = 0  # "three in a row": a hold with no failure in it
            return outcome
        except Exception as exc:  # noqa: BLE001 - the identity code never ends the interview
            self._ident_fail("hold", exc)
            await self._ident_recover()
            return self._stop_outcome()  # type: ignore[attr-defined]

    async def _ident_recover(self) -> None:
        rt = self._ident
        machine = self.machine  # type: ignore[attr-defined]
        with contextlib.suppress(Exception):
            if machine.phase is R1Phase.PAUSED_MEDIA and not getattr(self, "_media_holding", False):
                self._media_leave_pause()  # type: ignore[attr-defined]
        if rt is None:
            return
        rt.hold_kind = rt.hold_episode_id = None
        rt.reply_left = 0
        with contextlib.suppress(Exception):
            if rt.holding:
                self._face_release(rt=rt)  # type: ignore[attr-defined]
        try:
            resume = rt.resume_phase or machine.phase
            await self._face_replay(resume, nothing_else=True, rt=rt)  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            with contextlib.suppress(Exception):
                self._face_drop_replay(rt)  # type: ignore[attr-defined]
        with contextlib.suppress(Exception):
            self._restart_silence_window()  # type: ignore[attr-defined]

    def _ident_hold_episode(self, engine: IdentityEpisodes) -> str | None:
        """The episode a hold starting now is for: the due line's, else the wrong-face episode
        whose hold is back in force, else any open ``say`` episode."""
        rt = self._ident
        now = self._clock()  # type: ignore[attr-defined]
        quiet = 0.0 if rt is None else rt.quiet_until
        line = engine.due(now, mode="say", busy=False, quiet_until=quiet)
        if line is not None:
            return line.episode_id
        for kind in (FACE, LIPS, VOICE):
            ep = engine.open_episode(kind)
            if ep is not None and ep.mode == "say":
                return ep.episode_id
        return None if rt is None else rt.last_episode_id

    async def _ident_hold_inner(self) -> str | None:
        rt = self._ident_live()
        if rt is None or rt.ident is None:
            return None
        engine = rt.ident
        machine = self.machine  # type: ignore[attr-defined]
        loop = asyncio.get_running_loop()
        rt.holding = True
        rt.requeued = 0
        rt.due.clear()
        rt.hold_done.clear()
        rt.hold_started.set()
        rt.hold_kind = rt.hold_episode_id = None
        rt.reply_left = 0
        rt.reply_kinds = ()
        # V7: a turn committed from here on (the cut, her first line) is held and recorded under the
        # episode this hold is for.
        rt.hold_kind = "start"
        rt.hold_episode_id = rt.last_episode_id = self._ident_hold_episode(engine)
        entered = released = False
        outcome: str | None = None
        departed = False
        resume_phase = machine.phase
        rt.resume_phase = resume_phase
        try:
            await self._face_cut(rt.due_loop, rt=rt)  # type: ignore[attr-defined]
            if self._stop_outcome() is not None:  # type: ignore[attr-defined]
                return self._stop_outcome()  # type: ignore[attr-defined]
            now = self._clock()  # type: ignore[attr-defined]
            self._ident_media_sync(now)  # the media went off during the cut: the media pause first
            first = engine.due(now, mode="say", busy=False, quiet_until=rt.quiet_until)
            live = self._media_in_live_phase()  # type: ignore[attr-defined]
            held_again = first is None and engine.face_hold_active(now)  # V7: no line due yet
            # Her last question is asked again only after a hold the candidate heard (an identity
            # line started, or the wrong-face hold back in force); whatever was cut is replayed
            # either way (the cut scripted lines, a cut model reply).
            heard = held_again
            if (first is None and not held_again) or self._ident_higher_busy() or not live:
                released = True
                self._face_release(rt=rt)  # type: ignore[attr-defined]
                await self._face_replay(resume_phase, nothing_else=True, rt=rt)  # type: ignore[attr-defined]
                return self._stop_outcome()  # type: ignore[attr-defined]
            in_transition = machine.phase is R1Phase.TRANSITION
            loop_started = loop.time()
            resume_phase = self._media_enter_pause(published=FACE_PAUSE_PHASE)  # type: ignore[attr-defined]
            rt.resume_phase = resume_phase
            entered = True
            self._ident_log.info(
                "unknown_event", error_type="r1_identity_hold", error_category="start",
                schema=getattr(engine.open_episode(FACE), "episode_id", None) if first is None
                else first.episode_id,
                phase=resume_phase.value,
            )
            progress = self._clock()  # type: ignore[attr-defined]
            window_until: float | None = None
            reply_episode: str | None = None
            takeover = False
            media_wait_since: float | None = None
            while True:
                stop = self._stop_outcome()  # type: ignore[attr-defined]
                if stop is not None:
                    outcome = stop
                    break
                if self._candidate_departed or not self._candidate_present:  # type: ignore[attr-defined]
                    departed = True
                    engine.end_all(self._clock(), "departed")  # type: ignore[attr-defined]
                    break
                now = self._clock()  # type: ignore[attr-defined]
                if self._ident_media_sync(now):
                    takeover = True  # V1: the media pause outranks identity speech, at once
                    break
                # Waits for the media pause (not for a face hold), and only so long: the media
                # pause has its own hold.
                media_off = self._ident_media(now)[0]
                if not media_off:
                    media_wait_since = None
                elif media_wait_since is None:
                    media_wait_since = now
                elif now - media_wait_since >= MEDIA_WAIT_S:
                    media_off = False
                line = engine.due(now, mode="say", busy=False, quiet_until=rt.quiet_until)
                if line is not None:
                    asks = line.line != LINE_ACK and any(kind in (VOICE, LIPS) for kind in line.kinds)
                    if line.line == LINE_ACK and rt.hold_kind == "reply":
                        window_until, rt.reply_left, rt.hold_kind = None, 0, None
                    rt.last_episode_id = line.episode_id
                    if rt.hold_kind in (None, "start"):
                        rt.hold_kind, rt.hold_episode_id = "line", line.episode_id
                    if asks:  # V7: her line plus one reply window; the one reply may come in the line
                        window_until = None
                        rt.reply_left = 1
                        rt.reply_kinds = line.kinds
                        reply_episode = line.episode_id
                        if rt.hold_kind != "face":
                            rt.hold_kind, rt.hold_episode_id = "reply", reply_episode
                    started = await self._ident_speak(line, resume_phase)
                    heard = heard or started
                    if rt.dead:
                        break  # identity switched itself off (failed starts): the hold ends now
                    progress = self._clock()  # type: ignore[attr-defined]
                    if asks and started:
                        window_until = progress + REPLY_WINDOW_S
                    elif asks:
                        rt.reply_left = 0  # no line was heard: no reply window
                    continue
                now = self._clock()  # type: ignore[attr-defined]
                face_hold = engine.face_hold_active(now)
                window = (
                    window_until is not None and now < window_until and rt.reply_left > 0
                    # an episode that ended (thanks, rollback, a new epoch) has no reply window
                    and any(engine.open_episode(kind) is not None for kind in rt.reply_kinds)
                )
                if face_hold:
                    ep = engine.open_episode(FACE)
                    rt.hold_kind = "face"
                    rt.hold_episode_id = None if ep is None else ep.episode_id
                elif window:
                    rt.hold_kind = "reply"
                    rt.hold_episode_id = reply_episode
                else:
                    rt.hold_kind = None  # past the 60 s, ended, or the reply came: answered again
                    rt.hold_episode_id = None
                if not face_hold and not window and not media_off:
                    break
                if now - progress >= HOLD_BACKSTOP_SECONDS:
                    raise IdentityHoldStuck()
                wake = engine.wake_in(now, mode="say")
                wait = HOLD_POLL_SECONDS if wake is None else min(HOLD_POLL_SECONDS, wake)
                if window and window_until is not None:
                    wait = min(wait, max(0.01, window_until - now))
                await self._wait_for_turn_or_attention(max(0.01, wait))  # type: ignore[attr-defined]
            rt.hold_kind = rt.hold_episode_id = None
            rt.reply_left = 0
            if in_transition:
                self._transition_paused_seconds += loop.time() - loop_started  # type: ignore[attr-defined]
            self._media_leave_pause()  # type: ignore[attr-defined]
            entered = False
            self._drop_stale_turns()  # type: ignore[attr-defined]
            self._restart_silence_window()  # type: ignore[attr-defined]
            self._ident_log.info(
                "unknown_event", error_type="r1_identity_hold", error_category="end",
                rejection_reason=(
                    "stop" if outcome else "departed" if departed else "media" if takeover else "none"
                ),
            )
            if outcome is not None or departed:
                self._face_drop_replay(rt)  # type: ignore[attr-defined]
                return outcome
            if takeover:
                # V1: the media pause says its lines and asks the question again; nothing of the
                # identity hold is replayed after it, and the episodes stay suspended until the
                # media is back and a fresh packet still reports the mismatch.
                released = True
                self._face_release(replay_scripted=False, rt=rt)  # type: ignore[attr-defined]
                self._face_drop_replay(rt)  # type: ignore[attr-defined]
                stop = await self._media_hold()  # type: ignore[attr-defined]
                if stop is not None:
                    return stop
                return self._stop_outcome()  # type: ignore[attr-defined]
            engine_rp = getattr(self, "_engine", None)
            if engine_rp is not None and resume_phase in (R1Phase.ROLEPLAY, R1Phase.ASIDE):
                with contextlib.suppress(Exception):  # as after a rejoin: her open question lapses
                    engine_rp.end_question_lapsed()
                    engine_rp.wrap_question_lapsed(machine.roleplay_elapsed)
            released = True
            self._face_release(rt=rt)  # type: ignore[attr-defined]
            await self._face_replay(resume_phase, nothing_else=not heard, rt=rt)  # type: ignore[attr-defined]
            self._restart_silence_window()  # type: ignore[attr-defined]
            return self._stop_outcome()  # type: ignore[attr-defined]
        finally:
            rt.hold_kind = rt.hold_episode_id = None
            rt.reply_left = 0
            if entered:
                with contextlib.suppress(Exception):
                    self._media_leave_pause()  # type: ignore[attr-defined]
            if not released:
                with contextlib.suppress(Exception):
                    self._face_release(rt=rt)  # type: ignore[attr-defined]
            with contextlib.suppress(Exception):
                self._ident_schedule(self._clock())  # type: ignore[attr-defined]

    # ------------------------------------------------------------------------------ her lines

    def _ident_text(self, line: IdentityLine, roleplay: bool) -> str:
        """V8/V9: the frozen line for ``line`` (round-robin per kind and line, never the same twice
        in a row), framed by code in the mock call."""
        from r1_script import (
            IDENTITY_ACK_LINES, IDENTITY_FRAME_CLOSE, IDENTITY_FRAME_OPEN, IDENTITY_LINES,
        )

        rt = self._ident
        assert rt is not None
        if line.line == LINE_ACK:
            variants: tuple[str, ...] = IDENTITY_ACK_LINES
            key = "ack"
        else:
            variants = IDENTITY_LINES[line.label][line.line]
            key = f"{line.label}:{line.line}"
        start = rt.turns.get(key, 0) % len(variants)
        pick = variants[start]
        if len(variants) > 1 and pick == rt.last_text:
            start = (start + 1) % len(variants)
            pick = variants[start]
        rt.turns[key] = (start + 1) % len(variants)
        rt.last_text = pick
        if not roleplay:
            return pick
        turn = rt.frame_turns
        rt.frame_turns += 1
        opener = IDENTITY_FRAME_OPEN[turn % len(IDENTITY_FRAME_OPEN)]
        closer = IDENTITY_FRAME_CLOSE[turn % len(IDENTITY_FRAME_CLOSE)]
        return f"{opener} {pick} {closer}"

    async def _ident_speak(self, line: IdentityLine, resume_phase: R1Phase) -> bool:
        """Say ``line``; False when it could not be started (nothing counted as said)."""
        rt = self._ident
        assert rt is not None and rt.ident is not None
        roleplay = resume_phase in (R1Phase.ROLEPLAY, R1Phase.ASIDE)
        spoken = self._ident_text(line, roleplay)
        marker = IDENT_MARKER + line.line.upper()
        try:
            handle = self._start_text(  # type: ignore[attr-defined]
                spoken, interruptible=False, marker=marker, voice=INTERVIEWER
            )
        except Exception:  # noqa: BLE001 - the episode goes on without this line
            self._ident_log.warn("unknown_event", error_type="r1_identity_say_failed", error_category=line.line)
            # Never counted as said (a first line that failed is not her first line heard); it is
            # tried again on the repeat pace, not at once.
            rt.ident.line_failed(line, self._clock())  # type: ignore[attr-defined]
            self._ident_say_failed()
            return False
        now = self._clock()  # type: ignore[attr-defined]
        rt.ident.line_started(line, now)
        self._ident_log.info(
            "unknown_event", error_type="r1_identity_line", error_category=line.label,
            schema=line.line, phase=resume_phase.value, rejection_reason="said",
        )
        handle_id = getattr(handle, "id", None)
        if handle_id is not None:
            rt.tagged[str(handle_id)] = _Tag(
                UTTERANCE_KIND[line.line], spoken, "fixed", line.episode_id,
                self._face_wall(),  # type: ignore[attr-defined]
            )
        try:
            await self._await_playout(handle, marker, FACE_LINE_PLAYOUT_SECONDS)  # type: ignore[attr-defined]
        finally:
            ended = self._clock()  # type: ignore[attr-defined]
            rt.ident.line_ended(line, ended)
            rt.last_line_end = ended
        return True

    # --------------------------------------------------------------------- held turns (V7)

    def _ident_turn_held(self, turn: Any) -> bool:
        """A committed candidate turn during an identity hold: row written, no reply; recorded as
        ``candidate_held`` while the wrong-face hold (60 s) or the one-reply window is open."""
        rt = self._ident
        if rt is None or not rt.holding:
            return False
        try:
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
            index = getattr(turn, "index", None)
            # V7: every turn an identity hold keeps from an answer is recorded as held (the cut,
            # her line, the reply window and any extra reply), so none is scored as an answer.
            episode_id = rt.hold_episode_id or rt.last_episode_id
            recorded = episode_id is not None
            if rt.hold_kind == "reply":
                rt.reply_left = max(0, rt.reply_left - 1)
            if recorded and isinstance(index, int):
                rt.held_turns += 1
                self._face_record({  # type: ignore[attr-defined]
                    "episode_id": episode_id,
                    "flag_id": None,
                    "transcript_turn_index": index,
                    "spoken_at": _iso_ms(self._face_wall()),  # type: ignore[attr-defined]
                    "speaker": "candidate",
                    "kind": "candidate_held",
                }, rt=rt)
            self._ident_log.info(
                "unknown_event", error_type="r1_identity_turn_held", turn_index=index,
                error_category="recorded" if recorded else "line",
            )
            self._wake()  # type: ignore[attr-defined]
            return True
        except Exception as exc:  # noqa: BLE001
            self._ident_fail("held_turn", exc)
            return False

    def _ident_llm_held(self, reply: Any) -> bool:
        """``llm_node_stream`` during an identity hold: nothing; the reply is asked again after it."""
        rt = self._ident
        if rt is None or not rt.holding:
            return False
        if reply is not None and rt.cut_reply is None:
            reply.attempt += 1
            rt.cut_reply = reply
        self._ident_log.info("unknown_event", error_type="r1_identity_llm_held")
        return True

    # --------------------------------------------------------------------- the transcript

    def _ident_is_line(self, slot: Any) -> bool:
        """From ``_remember_bot_turn``: her identity lines never reach a model's context."""
        rt = self._ident
        handle_id = None if slot is None else getattr(getattr(slot, "handle", None), "id", None)
        return rt is not None and handle_id is not None and str(handle_id) in rt.tagged

    def _ident_after_bot_turn(self, index: int | None, slot: Any, interrupted: bool) -> None:
        """After the row of one of her identity lines: its utterance row (``identity_*``)."""
        rt = self._ident
        handle_id = None if slot is None else getattr(getattr(slot, "handle", None), "id", None)
        if rt is None or handle_id is None:
            return
        try:
            tag = rt.tagged.pop(str(handle_id), None)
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
                "source": "fixed",
            }
            if getattr(slot, "finished_at", None) is not None:
                played = round(float(getattr(slot, "played_seconds", 0.0) or 0.0) * 1000)
                row["played_ms"] = max(0, min(3_600_000, played))
            self._face_record(row, rt=rt)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001
            self._ident_fail("bot_turn", exc)

    # -------------------------------------------------------------------------- the close

    def _ident_close(self) -> None:
        """From ``_begin_exit``: stop the tick and the timer, end the episodes, log the summary."""
        rt = self._ident
        if rt is None:
            return
        try:
            for task in (rt.tick_task, rt.timer):
                if task is not None:
                    task.cancel()
            rt.tick_task = rt.timer = None
            rt.due.clear()
            rt.hold_done.set()
            engine = rt.ident
            if engine is None:
                return
            engine.end_all(self._clock(), "closed")  # type: ignore[attr-defined]
            counts = [
                ("opened_face", engine.opened[FACE]), ("opened_voice", engine.opened[VOICE]),
                ("opened_lips", engine.opened[LIPS]),
                ("fixed_before_line", sum(engine.fixed_before_line.values())),
                ("said_first", engine.said[LINE_FIRST]), ("said_repeat", engine.said[LINE_REPEAT]),
                ("said_ack", engine.said[LINE_ACK]), ("would_say", rt.would_say),
                ("held_turns", rt.held_turns), ("utterances", rt.utterances),
                ("ended_unknown", engine.ended["unknown"]),
                ("ended_rollback", engine.ended["rollback"]),
                ("ended_epoch", engine.ended["epoch"]),
            ]
            for name, value in counts:
                self._ident_log.info(
                    "unknown_event", error_type="r1_identity_summary", schema=name,
                    option_count=int(value or 0),
                )
        except Exception:  # noqa: BLE001 - the summary never stops the close
            pass


__all__ = [
    "IDENT_MAX_FAILURES", "IDENT_SWITCH", "IdentityEpisodeMixin", "IdentityHoldStuck",
    "READ_SWITCH", "SMALL_TALK_SWITCH", "UTTERANCE_KIND", "is_protected", "switch_on",
]
