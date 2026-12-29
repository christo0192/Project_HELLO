"""Microphone and camera required in a Google Meet R1 interview (2026-12-04, dark).

Owner request: when the candidate mutes the microphone or turns the camera off, the interviewer
says so, explains that both must be on to go forward, and pauses the interview; when they stay
off for more than five minutes she ends the call with a short goodbye.  Meet rounds only (a
browser round never has this guard).  ``R1_MEET_MEDIA_REQUIRED`` on the worker, ON by default (owner
2026-12-05):

* unset, blank, ``on`` (trimmed, any case): the pause below;
* ``off`` (the kill switch): nothing changes, nothing is read, nothing is logged;
* ``observe``: each change of the candidate's microphone or camera state is logged as one closed
  line (``r1_meet_media_state``), and with the same timers as ``on`` one closed line says when ``on``
  would have paused, resumed or ended (``r1_meet_media_would_pause`` / ``_would_resume`` /
  ``_would_end``); nothing is said and nothing pauses;
* anything else: off, plus one closed alert ``r1_meet_media_switch_invalid`` per session (the
  value itself is never logged).

WHERE THE STATE COMES FROM.  The API (``app/api/src/lib/r1/meet/media.ts``) turns Recall's
participant media events into two participant attributes on the Meet bridge participant (the
identity this session links): ``r1_meet_mic`` and ``r1_meet_cam``, each ``on:<ms>`` or
``off:<ms>`` with Recall's event time in epoch milliseconds, or ``unknown:<ms>`` (the candidate's
join time) for a kind with no event of the current candidate, which resets that kind: a candidate who
rejoins Meet gets a new participant id, and its old state must not carry over.  ``MediaTracker`` keeps the newest
time per kind it has ever seen, so a stale or repeated value never wins, and a bridge that
rejoins without its attributes changes nothing.  Recall sends nothing for a camera that was off
the whole call, so an unknown camera counts as OFF once the candidate has been here
``CAM_UNKNOWN_GRACE_SECONDS`` AND some attribute has arrived (the API writes none until the call has
delivered at least one media event: with no attribute at all nothing is inferred, so a Meet that
sends no events, or a call where the API cannot tell the candidate from another guest, never pauses
anyone; the cost: a candidate whose camera is never on and whose microphone sends no event either is
never caught); an unknown microphone counts as ON.  Whether Google Meet delivers
these events at all is UNPROVEN until the first real call: run ``observe`` first.

THE TURN RULE (owner 2026-12-04).  A muted microphone counts only on the candidate's turn to speak:
from the moment her line (or the learner's) has ended and nothing of hers is playing or being
generated, never during the opening before her first question, and never at the start gate.  Its
hold runs from the later of her line ending and the microphone going off, and is cleared when she
speaks again or the microphone comes on.  The camera counts at any time.  A pause waits only for the
kinds it NAMED; a microphone pause in which the camera also goes off says the camera line once (at
most every ``ASK_INTERVAL_SECONDS``) and then waits for both.

THE PAUSE (``on``).  A not-OK state must hold ``PAUSE_HOLD_SECONDS`` before she intervenes, and an
OK state ``RESUME_HOLD_SECONDS`` before she resumes, so a quick toggle interrupts nothing.  She
lets her current line finish (at most ``CLEAN_POINT_SECONDS``, then it is cut), steps out in the
INTERVIEWER's voice (also in the mock call), says what is off, and the interview is paused: the
phase machine enters ``paused_media`` (``r1_phases``), which stops the role-play clock R and the
session clock S (so the icebreaker, the mock call's cap, the wrap-up and the forced close all
wait), the page shows the pause, the SDK generates no reply and the silence ladders do not run
(the driver is held here).  While paused, a candidate who speaks gets the short ask, at most once
per ``ASK_INTERVAL_SECONDS``; one reminder at ``REMINDER_AT_SECONDS``; at ``END_AT_SECONDS`` she
says the end line and the interview ends through the existing early-end path with its own outcome,
``media_off`` (the API ends the Meet call for good on it, migration 0159; ``complete`` after a
finished mock call, exactly as any ending then).  Restored:
"Thank you. Let us continue.", then the question she was on is asked again (in the mock call the
learner's last line, in the learner's voice), and every clock runs again.  Each pause has its own
five minutes.  At the very start, a camera or microphone already known to be off is raised before
the opening, under the same rule.  The residency cap (the usage ledger's bound) is NOT paused.

Logs: closed words only (``r1_meet_media_pause`` / ``_resume`` / ``_reminder`` / ``_end`` with
``mic``, ``cam`` or ``both``; ``r1_meet_media_state`` with ``mic_on`` and the like).  Never an id,
a name, a time or any speech.
"""
from __future__ import annotations

import asyncio
import contextlib
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Callable

from r1_phases import LIVE_PHASES, R1Phase
from r1_tts import INTERVIEWER, LEARNER

MEDIA_SWITCH = "R1_MEET_MEDIA_REQUIRED"
MEDIA_OFF = "off"
MEDIA_OBSERVE = "observe"
MEDIA_ON = "on"

# The two participant attributes the API writes on the bridge participant (media.ts).
ATTRIBUTE_MIC = "r1_meet_mic"
ATTRIBUTE_CAM = "r1_meet_cam"
KINDS = ("mic", "cam")
_ATTRIBUTE_OF = {"mic": ATTRIBUTE_MIC, "cam": ATTRIBUTE_CAM}

# ---- Product choices not stated by the owner (named so he can change them) -----------------------
# An unknown camera counts as OFF once the candidate has been in the call this long (Recall emits
# webcam_on for a camera that is on, and nothing for one that never was), and only once some
# attribute has arrived (``MediaTracker._evidence``).
CAM_UNKNOWN_GRACE_SECONDS = 30.0
# A not-OK state must hold this long before she intervenes; an OK state this long before she resumes.
PAUSE_HOLD_SECONDS = 5.0
RESUME_HOLD_SECONDS = 2.0
# While paused, a candidate who speaks gets the short ask at most this often.
ASK_INTERVAL_SECONDS = 20.0
# One reminder this far into a pause (the owner's end comes at END_AT_SECONDS).
REMINDER_AT_SECONDS = 240.0
# Her current line may finish for at most this long before it is cut for the pause line.
CLEAN_POINT_SECONDS = 10.0
# A candidate still talking when the short ask is due gets this long to finish first.
ASK_SPEECH_WAIT_SECONDS = 3.0
# ---- The owner's rule ------------------------------------------------------------------------------
END_AT_SECONDS = 300.0
# The attempt outcome of an interview she ended for a camera or microphone left off (API 0159).
MEDIA_END_OUTCOME = "media_off"

_VALUE_RE = re.compile(r"^(on|off|unknown):(\d{1,16})$")
_STATE_WORD = {True: "on", False: "off", None: "unknown"}
# "Always the candidate's turn" for the pure tracker; the session passes its real turn instead.
ALWAYS_TURN = float("-inf")
# Clock sums are floats: a hold that is due by a hair is due.
_EPS = 1e-6

# ---- Spoken lines (interviewer voice; no "role-play" anywhere) -------------------------------------
PAUSE_LINES = {
    "mic": (
        "I notice your microphone is muted. To take this interview forward I need both your "
        "microphone and your camera on, so I will pause here until it is back on."
    ),
    "cam": (
        "I notice your camera is turned off. To take this interview forward I need both your "
        "camera and your microphone on, so I will pause here until it is back on."
    ),
    "both": (
        "I notice your camera and microphone are turned off. To take this interview forward I "
        "need both of them on, so I will pause here until they are back on."
    ),
}
# At the very start the same lines follow this lead-in (she has not greeted the candidate yet).
START_LEAD = "Before we begin, "
ASK_LINES = {
    "mic": "We are still paused. Please turn your microphone on, and we will carry on.",
    "cam": "We are still paused. Please turn your camera on, and we will carry on.",
    "both": "We are still paused. Please turn your camera and microphone on, and we will carry on.",
}
REMINDER_LINES = {
    "mic": (
        "Just a reminder, we are still paused. If your microphone is not on within the next "
        "minute, I will have to end the interview."
    ),
    "cam": (
        "Just a reminder, we are still paused. If your camera is not on within the next minute, "
        "I will have to end the interview."
    ),
    "both": (
        "Just a reminder, we are still paused. If your camera and microphone are not on within "
        "the next minute, I will have to end the interview."
    ),
}
RESUME_LINE = "Thank you. Let us continue."
# Before the opening nothing has started yet: the opening itself follows.
START_RESUME_LINE = "Thank you."
END_LINES = {
    "cam": (
        "Since your camera has not been turned on, we cannot take this interview forward, so I "
        "am ending the call here. Good luck."
    ),
    "mic": (
        "Since your microphone has not been turned on, we cannot take this interview forward, "
        "so I am ending the call here. Good luck."
    ),
}


def media_mode(environ: Mapping[str, str] | None = None) -> tuple[str, bool]:
    """``R1_MEET_MEDIA_REQUIRED`` as ``(mode, invalid)``: off, observe or on (see the module)."""
    source = os.environ if environ is None else environ
    raw = source.get(MEDIA_SWITCH)
    if raw is None:
        return MEDIA_ON, False  # ON by default (owner 2026-12-05)
    value = str(raw).strip().lower()
    if value in ("", MEDIA_ON):
        return MEDIA_ON, False
    if value in (MEDIA_OFF, MEDIA_OBSERVE):
        return value, False
    return MEDIA_OFF, True


def parse_attribute(value: Any) -> tuple[bool | None, int] | None:
    """``on:<ms>`` / ``off:<ms>`` / ``unknown:<ms>`` as ``(True | False | None, ms)``, or None."""
    if not isinstance(value, str):
        return None
    match = _VALUE_RE.fullmatch(value.strip())
    if match is None:
        return None
    word = match.group(1)
    return (None if word == "unknown" else word == "on"), int(match.group(2))


def kinds_label(kinds: tuple[str, ...]) -> str:
    """``mic``, ``cam`` or ``both`` (the line and the log word)."""
    if "mic" in kinds and "cam" in kinds:
        return "both"
    return "cam" if "cam" in kinds else "mic"


def end_line(kinds: tuple[str, ...]) -> str:
    """The goodbye: the camera's whenever the camera is involved, else the microphone's."""
    return END_LINES["cam" if "cam" in kinds else "mic"]


def start_pause_line(label: str) -> str:
    """The pause line said before the opening."""
    # Every pause line starts with "I notice", which keeps its capital after the lead-in.
    return START_LEAD + PAUSE_LINES[label]


@dataclass
class _Raw:
    on: bool | None  # None: "unknown" (the API knows the candidate, no event of this kind yet)
    ms: int
    observed_at: float  # the worker clock when this state was first seen


class MediaTracker:
    """The candidate's microphone and camera, as the attributes report them (pure; injected clock).

    ``observe`` keeps the newest Recall time per kind; ``start`` marks when the candidate was first
    present (the camera's grace runs from there).  ``pause_due``, ``resume_due``, ``off_kinds`` and
    ``wake_in`` answer on the worker clock.

    ``unknown:<ms>`` (the API: this candidate, a rejoin's new participant id included, has no event of
    that kind yet) resets the kind to unknown from the moment it is seen, so an old "on" never carries
    over.  Evidence: the unknown-camera rule applies only once ANY attribute has arrived; the API writes
    none until the call has delivered at least one media event, so a Meet that sends no events at all
    never pauses anyone.
    """

    def __init__(self, clock: Callable[[], float]) -> None:
        self._clock = clock
        self._raw: dict[str, _Raw | None] = {"mic": None, "cam": None}
        self.started_at: float | None = None
        self._evidence = False

    def start(self) -> None:
        """The candidate is present: the unknown camera's grace starts now (first call only)."""
        if self.started_at is None:
            self.started_at = self._clock()

    def observe(self, attributes: Any) -> list[str]:
        """Read the two attributes; return the state changes (``mic_off``, ``cam_unknown``, ...)."""
        changes: list[str] = []
        if not isinstance(attributes, Mapping):
            return changes
        now = self._clock()
        for kind in KINDS:
            try:
                parsed = parse_attribute(attributes.get(_ATTRIBUTE_OF[kind]))
            except Exception:  # noqa: BLE001 - a hostile mapping is no state
                parsed = None
            if parsed is None:
                continue
            self._evidence = True
            on, ms = parsed
            current = self._raw[kind]
            if current is not None and ms <= current.ms:
                continue  # stale or repeated: the newest time wins
            if current is None or current.on is not on:
                self._raw[kind] = _Raw(on, ms, now)
                changes.append(f"{kind}_{_STATE_WORD[on]}")
            else:
                current.ms = ms
        return changes

    def state(self, kind: str) -> str:
        """``on``, ``off`` or ``unknown`` (as reported, before the unknown-camera rule)."""
        raw = self._raw[kind]
        return "unknown" if raw is None else _STATE_WORD[raw.on]

    def _unknown_since(self, kind: str) -> float | None:
        """When an unknown kind became unknown (the presence start, or the reset), or None."""
        raw = self._raw[kind]
        if raw is not None and raw.on is not None:
            return None
        if self.started_at is None:
            return None
        return self.started_at if raw is None else max(self.started_at, raw.observed_at)

    def _bad_since(self, kind: str, now: float, turn_since: float | None = ALWAYS_TURN) -> float | None:
        """When ``kind`` became not OK, or None.  Owner 2026-12-04: a muted microphone counts only on
        the candidate's turn (``turn_since``: when her line ended and the interview began waiting for
        them; None while she speaks or thinks), so its hold starts at the later of the two."""
        raw = self._raw[kind]
        if raw is not None and raw.on is not None:
            if raw.on:
                return None
            if kind == "mic":
                return None if turn_since is None else max(raw.observed_at, turn_since)
            return raw.observed_at
        if kind != "cam" or not self._evidence:
            return None  # an unknown microphone counts as on; no evidence, nothing inferred
        since = self._unknown_since(kind)
        if since is None:
            return None
        grace_end = since + CAM_UNKNOWN_GRACE_SECONDS
        return grace_end if now >= grace_end - _EPS else None

    def _good_since(self, kind: str, now: float) -> float | None:
        raw = self._raw[kind]
        if raw is not None and raw.on is not None:
            return raw.observed_at if raw.on else None
        if self._bad_since(kind, now) is not None:
            return None
        since = self._unknown_since(kind)
        return float("-inf") if since is None else since

    def off_kinds(self, now: float | None = None, turn_since: float | None = ALWAYS_TURN) -> tuple[str, ...]:
        """The kinds not OK now (no hold applied; the microphone only on the candidate's turn)."""
        now = self._clock() if now is None else now
        return tuple(kind for kind in KINDS if self._bad_since(kind, now, turn_since) is not None)

    def kind_due(self, kind: str, now: float | None = None, turn_since: float | None = ALWAYS_TURN) -> bool:
        """``kind`` has been not OK for ``PAUSE_HOLD_SECONDS``."""
        now = self._clock() if now is None else now
        since = self._bad_since(kind, now, turn_since)
        return since is not None and now - since >= PAUSE_HOLD_SECONDS - _EPS

    def pause_due(self, now: float | None = None, turn_since: float | None = ALWAYS_TURN) -> bool:
        """A kind has been not OK for ``PAUSE_HOLD_SECONDS``."""
        now = self._clock() if now is None else now
        return any(self.kind_due(kind, now, turn_since) for kind in KINDS)

    def still_off(self, kinds: tuple[str, ...], now: float | None = None) -> tuple[str, ...]:
        """Of ``kinds``, those not back on (a muted microphone counts whoever's turn it is)."""
        now = self._clock() if now is None else now
        return tuple(kind for kind in kinds if self._good_since(kind, now) is None)

    def resume_due(self, now: float | None = None, kinds: tuple[str, ...] = KINDS) -> bool:
        """Every kind of ``kinds`` (those the pause named) OK, the later for ``RESUME_HOLD_SECONDS``."""
        now = self._clock() if now is None else now
        latest = float("-inf")
        for kind in kinds:
            since = self._good_since(kind, now)
            if since is None:
                return False
            latest = max(latest, since)
        return now - latest >= RESUME_HOLD_SECONDS - _EPS

    def wake_in(
        self, now: float | None = None, turn_since: float | None = ALWAYS_TURN, kinds: tuple[str, ...] = KINDS
    ) -> float | None:
        """Seconds until ``pause_due`` or ``resume_due`` may change by time alone, or None."""
        now = self._clock() if now is None else now
        moments: list[float] = []
        for kind in KINDS:
            bad = self._bad_since(kind, now, turn_since)
            if bad is not None:
                moments.append(bad + PAUSE_HOLD_SECONDS)
            elif kind == "cam" and self._evidence:
                since = self._unknown_since(kind)
                if since is not None:
                    moments.append(since + CAM_UNKNOWN_GRACE_SECONDS + PAUSE_HOLD_SECONDS)
        goods = [self._good_since(kind, now) for kind in kinds]
        if goods and all(since is not None for since in goods):
            moments.append(max(goods) + RESUME_HOLD_SECONDS)  # type: ignore[type-var]
        future = [moment - now for moment in moments if moment > now + _EPS]
        return min(future) if future else None


class MeetMediaMixin:
    """The session side (mixed into ``r1_session.R1Interview``; every hook there is marked
    ``M-MEDIA``).  It uses the interview's own machinery: the attention wake-ups, ``_say_text``, the
    phase machine's pause, the page's ``phase`` attribute, the forced-close schedule and the
    early-end path.  Nothing here runs unless the session is a Meet round and the switch is on or
    observe."""

    # ----------------------------------------------------------------- setup and the attributes

    def _media_init(self, meet: Any, log: Any) -> None:
        self._media: MediaTracker | None = None
        self._media_mode = MEDIA_OFF
        self._media_holding = False
        self._media_shadow: dict[str, Any] | None = None  # observe: what `on` would be doing
        self._media_quiet_since: float | None = None  # when her last line ended (the candidate's turn)
        self._media_log = log
        if meet is None:
            return
        mode, invalid = media_mode()
        if invalid:
            log.error("unknown_event", error_type="r1_meet_media_switch_invalid")
        if mode == MEDIA_OFF:
            return
        self._media_mode = mode
        self._media = MediaTracker(self._clock)  # type: ignore[attr-defined]

    def _media_note_participant(self, participant: Any) -> None:
        """A bridge participant connected or changed its attributes: read its media state."""
        tracker = getattr(self, "_media", None)
        if tracker is None or participant is None:
            return
        meet = getattr(self, "_meet", None)
        if meet is None or getattr(participant, "identity", None) != meet.candidate_identity:
            return
        tracker.start()
        for change in tracker.observe(getattr(participant, "attributes", None)):
            self._media_log.info(
                "unknown_event", error_type="r1_meet_media_state", error_category=change
            )
        self._wake()  # type: ignore[attr-defined]

    def _on_media_attributes_changed(self, *args: Any) -> None:
        """``participant_attributes_changed(changed_attributes, participant)``."""
        participant = args[-1] if args else None
        self._media_note_participant(participant)

    # ----------------------------------------------------------------- the attention hooks

    def _media_active(self) -> bool:
        return getattr(self, "_media", None) is not None and self._media_mode == MEDIA_ON

    def _media_in_live_phase(self) -> bool:
        if self._exiting or not self._candidate_present:  # type: ignore[attr-defined]
            return False
        # The one live-phase set (``r1_phases.LIVE_PHASES``): the structured phases never occur in a
        # role-play session, so for it this is exactly the old seven.
        return self.machine.phase in LIVE_PHASES  # type: ignore[attr-defined]

    def _media_note_agent_state(self) -> None:
        """From ``_on_agent_state_changed``: her line (or the learner's) is over, or a new one begun.

        The candidate's turn starts when she stops speaking and thinking (owner 2026-12-04: a muted
        microphone counts only then)."""
        if getattr(self, "_media", None) is None:
            return
        if self._agent_state in ("speaking", "thinking"):  # type: ignore[attr-defined]
            self._media_quiet_since = None
        elif getattr(self, "_media_quiet_since", None) is None:
            self._media_quiet_since = self._clock()  # type: ignore[attr-defined]
            self._wake()  # type: ignore[attr-defined]

    def _media_turn_since(self) -> float | None:
        """When the candidate's turn began (her line ended), or None while it is not their turn: she is
        speaking or thinking, a reply is open, the opening has not asked its first question yet."""
        if self.machine.phase in (R1Phase.OPENING, R1Phase.PRE_JOIN):  # type: ignore[attr-defined]
            return None
        if self._agent_state in ("speaking", "thinking") or self._open_replies:  # type: ignore[attr-defined]
            return None
        return getattr(self, "_media_quiet_since", None)

    def _media_pause_due(self) -> bool:
        """The pause must start now (used by ``_needs_attention``).  In ``observe`` it never is: the
        same timers only log what ``on`` would have done (``_media_observe_step``)."""
        if getattr(self, "_face", None) is not None and self._face_due():  # type: ignore[attr-defined]
            return True  # FACE hook (r1_face_episode): its own branch, before the media modes
        tracker = getattr(self, "_media", None)
        if tracker is None or getattr(self, "_media_holding", False):
            return False
        if self._media_mode == MEDIA_OBSERVE:
            self._media_observe_step()
            return False
        if self._media_mode != MEDIA_ON or not self._media_in_live_phase():
            return False
        return tracker.pause_due(self._clock(), self._media_turn_since())  # type: ignore[attr-defined]

    def _media_observe_step(self) -> None:
        """``observe``: one closed line when ``on`` would pause, resume or end (no speech, no pause)."""
        tracker = self._media
        if tracker is None or not self._media_in_live_phase():
            return
        now = self._clock()  # type: ignore[attr-defined]
        shadow = getattr(self, "_media_shadow", None)
        if shadow is None:
            turn = self._media_turn_since()
            if tracker.pause_due(now, turn):
                kinds = tracker.off_kinds(now, turn) or ("cam",)
                self._media_shadow = {"since": now, "label": kinds_label(kinds), "kinds": kinds, "ended": False}
                self._media_log.info(
                    "unknown_event", error_type="r1_meet_media_would_pause",
                    error_category=kinds_label(kinds),
                )
            return
        if tracker.resume_due(now, shadow["kinds"]):
            self._media_log.info(
                "unknown_event", error_type="r1_meet_media_would_resume", error_category=shadow["label"]
            )
            self._media_shadow = None
            return
        if not shadow["ended"] and now - shadow["since"] >= END_AT_SECONDS - _EPS:
            shadow["ended"] = True
            current = tracker.still_off(shadow["kinds"], now) or shadow["kinds"]
            self._media_log.info(
                "unknown_event", error_type="r1_meet_media_would_end",
                error_category=kinds_label(current),
            )

    def _media_wake_in(self) -> float | None:
        """Seconds until the pause (or, in ``observe``, a would-be line) may become due, or None."""
        face_wake = None
        if getattr(self, "_face", None) is not None:  # FACE hook (r1_face_episode)
            face_wake = self._face_wake_in()  # type: ignore[attr-defined]
        tracker = getattr(self, "_media", None)
        if tracker is None or getattr(self, "_media_holding", False):
            return face_wake
        now = self._clock()  # type: ignore[attr-defined]
        shadow = getattr(self, "_media_shadow", None)
        wake = tracker.wake_in(now, self._media_turn_since(), shadow["kinds"] if shadow else KINDS)
        if self._media_mode == MEDIA_OBSERVE and shadow is not None and not shadow["ended"]:
            left = max(0.01, shadow["since"] + END_AT_SECONDS - now)
            wake = left if wake is None else min(wake, left)
        if face_wake is not None:
            wake = face_wake if wake is None else min(wake, face_wake)
        return wake

    def _media_turn_held(self, turn: Any) -> bool:
        """While paused, a committed candidate turn gets no SDK reply (its row is still written)."""
        if not getattr(self, "_media_holding", False):
            return False
        self._write_candidate_row(getattr(turn, "row", None))  # type: ignore[attr-defined]
        return True

    # ----------------------------------------------------------------- the pause

    async def _media_clean_point(self) -> None:
        """Let her current line finish (bounded), then cut whatever is still playing."""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + CLEAN_POINT_SECONDS
        while self._agent_state in ("speaking", "thinking") or self._open_replies:  # type: ignore[attr-defined]
            if loop.time() >= deadline:
                with contextlib.suppress(Exception):
                    interrupt = getattr(self.session, "interrupt", None)  # type: ignore[attr-defined]
                    if callable(interrupt):
                        result = interrupt(force=True)
                        if asyncio.iscoroutine(result) or isinstance(result, asyncio.Future):
                            await asyncio.wait_for(result, 2.0)
                return
            await asyncio.sleep(0.05)

    async def _media_say(self, text: str, marker: str, voice: str = INTERVIEWER) -> None:
        await self._say_text(  # type: ignore[attr-defined]
            text, interruptible=False, marker=marker, voice=voice
        )

    def _media_enter_pause(self, published: str | None = None) -> R1Phase:
        resume = self.machine.phase  # type: ignore[attr-defined]
        self._flush_candidate_row()  # type: ignore[attr-defined]
        self.machine.begin_media_pause()  # type: ignore[attr-defined]
        self._sync_rpleft_heartbeat()  # type: ignore[attr-defined]
        # FACE hook: a face episode publishes ``paused_face`` (the page reads it as a pause and freezes
        # the mock-call clock: app/web/src/lib/r1/r1-phase.ts, "Interview paused", a neutral line).
        self._publish_phase(published or self.machine.phase.value)  # type: ignore[attr-defined]
        # S stops in the pause, so the S=32:00 forced close must not fire in it either: it is
        # scheduled again from the remaining S when the pause ends.
        handle = getattr(self, "_forced_close_handle", None)
        self._media_forced_close_held = handle is not None
        if handle is not None:
            handle.cancel()
            self._forced_close_handle = None
        return resume

    def _media_leave_pause(self) -> R1Phase:
        self._flush_candidate_row()  # type: ignore[attr-defined]
        resumed = self.machine.end_media_pause()  # type: ignore[attr-defined]
        self._track_signals(resumed)  # type: ignore[attr-defined]
        self._publish_phase(resumed.value)  # type: ignore[attr-defined]
        # S stopped in the pause: the S=32:00 forced close is scheduled again from the S left.
        if getattr(self, "_media_forced_close_held", False):
            self._media_forced_close_held = False
            self._schedule_forced_close()  # type: ignore[attr-defined]
        return resumed

    def _media_repeat(self, phase: R1Phase) -> tuple[str, str] | None:
        """What she asks again after the pause: ``(text, voice)``, or None."""
        if phase in (R1Phase.ROLEPLAY, R1Phase.ASIDE):
            last = self._learner_last()  # type: ignore[attr-defined]
            return (last, LEARNER) if last else None
        for item in reversed(self._history):  # type: ignore[attr-defined]
            if item.get("role") != "bot" or item.get("voice") != INTERVIEWER:
                continue
            text = str(item.get("text") or "")
            if text in _MEDIA_LINES:
                continue
            if "?" not in text:
                return None
            # The last question of her last line.
            sentences = re.split(r"(?<=[.?!])\s+", text.strip())
            questions = [sentence for sentence in sentences if sentence.endswith("?")]
            return (questions[-1], INTERVIEWER) if questions else None
        return None

    async def _media_hold(self, *, at_start: bool = False) -> str | None:
        """Pause until both are on (None, the interview goes on) or end it (the stop outcome)."""
        tracker = self._media
        assert tracker is not None
        self._media_holding = True
        try:
            if not at_start:
                await self._media_clean_point()
            stop = self._stop_outcome()  # type: ignore[attr-defined]
            if stop is not None:
                return stop
            # After the clean point her line is over, so a muted microphone counts too (her turn is the
            # candidate's now): camera and microphone together are named "both".
            kinds = tracker.off_kinds(self._clock(), None if at_start else self._media_turn_since())  # type: ignore[attr-defined]
            if not kinds:
                return None  # back on while her line finished: nothing to pause for
            named = kinds  # the kinds this pause waits for
            label = kinds_label(kinds)
            in_transition = self.machine.phase is R1Phase.TRANSITION  # type: ignore[attr-defined]
            loop = asyncio.get_running_loop()
            loop_started = loop.time()
            resume_phase = self._media_enter_pause()
            self._media_log.info(
                "unknown_event", error_type="r1_meet_media_pause", error_category=label
            )
            await self._media_say(
                start_pause_line(label) if at_start else PAUSE_LINES[label], "L-MEDIA-PAUSE"
            )
            started = self._clock()  # type: ignore[attr-defined]
            last_ask = started
            reminded = False
            outcome: str | None = None
            resumed = False
            while True:
                stop = self._stop_outcome()  # type: ignore[attr-defined]
                if stop is not None:
                    outcome = stop
                    break
                if self._candidate_departed:  # type: ignore[attr-defined]
                    break  # the attention loop handles the departure from the resumed phase
                now = self._clock()  # type: ignore[attr-defined]
                if tracker.resume_due(now, named):
                    resumed = True
                    break
                elapsed = now - started
                current = tracker.still_off(named, now) or named
                if "cam" not in named and tracker.kind_due("cam", now) and now - last_ask >= ASK_INTERVAL_SECONDS:
                    # A microphone pause in which the camera goes off too: she says so once, and the
                    # pause then waits for both (its 5:00 still runs from its start).
                    named = (*named, "cam")
                    last_ask = now
                    self._media_log.info(
                        "unknown_event", error_type="r1_meet_media_widen", error_category="cam"
                    )
                    await self._media_say(PAUSE_LINES["cam"], "L-MEDIA-PAUSE")
                    continue
                if elapsed >= END_AT_SECONDS - _EPS:
                    self._media_log.info(
                        "unknown_event",
                        error_type="r1_meet_media_end",
                        error_category=kinds_label(current),
                    )
                    # The existing early-end path: the goodbye is the last line (no closing line).
                    self._goodbye_spoken = True
                    await self._media_say(end_line(current), "L-MEDIA-END")
                    return self._stop_outcome() or self._media_end_outcome()  # type: ignore[attr-defined]
                if not reminded and elapsed >= REMINDER_AT_SECONDS - _EPS:
                    reminded = True
                    last_ask = now
                    self._media_log.info(
                        "unknown_event",
                        error_type="r1_meet_media_reminder",
                        error_category=kinds_label(current),
                    )
                    await self._media_say(REMINDER_LINES[kinds_label(current)], "L-MEDIA-REMIND")
                    continue
                waits = [END_AT_SECONDS - elapsed]
                if not reminded:
                    waits.append(REMINDER_AT_SECONDS - elapsed)
                wake = tracker.wake_in(now, ALWAYS_TURN, named)
                if wake is not None:
                    waits.append(wake)
                if "cam" not in named and "cam" in tracker.off_kinds(now):
                    waits.append(max(0.01, last_ask + ASK_INTERVAL_SECONDS - now))
                kind, _text = await self._wait_for_turn_or_attention(max(0.01, min(waits)))  # type: ignore[attr-defined]
                if kind == "turn":
                    now = self._clock()  # type: ignore[attr-defined]
                    if now - last_ask >= ASK_INTERVAL_SECONDS and not tracker.resume_due(now, named):
                        await self._media_wait_speech_end()
                        if self._stop_outcome() is None and not tracker.resume_due(self._clock(), named):  # type: ignore[attr-defined]
                            last_ask = self._clock()  # type: ignore[attr-defined]
                            current = tracker.still_off(named, last_ask) or named
                            await self._media_say(ASK_LINES[kinds_label(current)], "L-MEDIA-ASK")
            # Leaving the pause: resumed, a departure (handled next), or a stop (the caller ends).
            if outcome is not None:
                return outcome
            if in_transition:
                self._transition_paused_seconds += loop.time() - loop_started  # type: ignore[attr-defined]
            self._media_leave_pause()
            # Whatever was said in the pause answered nothing.
            self._drop_stale_turns()  # type: ignore[attr-defined]
            self._restart_silence_window()  # type: ignore[attr-defined]
            if not resumed:
                return None
            self._media_log.info(
                "unknown_event", error_type="r1_meet_media_resume", error_category=label
            )
            engine = getattr(self, "_engine", None)
            if engine is not None and resume_phase in (R1Phase.ROLEPLAY, R1Phase.ASIDE):
                # As after a rejoin: a question of hers that was open does not take what follows
                # as its answer.
                engine.end_question_lapsed()
                engine.wrap_question_lapsed(self.machine.roleplay_elapsed)  # type: ignore[attr-defined]
            if not at_start and await self._media_before_resume():
                self._restart_silence_window()  # type: ignore[attr-defined]
                return self._stop_outcome()  # type: ignore[attr-defined]
            await self._media_say(START_RESUME_LINE if at_start else RESUME_LINE, "L-MEDIA-RESUME")
            face_next = (
                getattr(self, "_face", None) is not None
                and self._face_absent_now()  # type: ignore[attr-defined]
            )
            if not at_start and not face_next:
                repeat = self._media_repeat(resume_phase)
                if repeat is not None and self._stop_outcome() is None:  # type: ignore[attr-defined]
                    await self._media_say(repeat[0], "L-MEDIA-REPEAT", voice=repeat[1])
            elif face_next:
                # FACE hook (D3): the face is still out of view, so the face line comes next and
                # asks the question again after it; one voice, not two lines a second apart.
                self._media_log.info(
                    "unknown_event", error_type="r1_meet_media_resume", error_category="face_next"
                )
            self._restart_silence_window()  # type: ignore[attr-defined]
            return None
        finally:
            self._media_holding = False

    async def _media_before_resume(self) -> bool:
        """STRUCTURED hook (r1_structured_held): True when what the candidate said in the pause leaves
        nothing to resume with (no resume line, no question again).  The role-play: never."""
        return False

    def _media_end_outcome(self) -> str:
        """``media_off`` (the attempt outcome the API reads to end the Meet call for good, 0159), or
        ``complete`` when the mock call had already been played to its end (as for any ending then)."""
        return "complete" if self.machine.roleplay_finished else MEDIA_END_OUTCOME  # type: ignore[attr-defined]

    async def _media_wait_speech_end(self) -> None:
        """Let a candidate who is still talking finish (bounded) before the short ask."""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + ASK_SPEECH_WAIT_SECONDS
        while self._user_state == "speaking" and loop.time() < deadline:  # type: ignore[attr-defined]
            await asyncio.sleep(0.05)

    async def _media_handle_attention(self) -> str | None:
        """From ``_handle_attention``: start the pause when it is due."""
        if getattr(self, "_face", None) is not None and self._face_due():  # type: ignore[attr-defined]
            return await self._face_hold()  # type: ignore[attr-defined]  # FACE hook (r1_face_episode)
        if not self._media_pause_due():
            return None
        return await self._media_hold()

    async def _media_start_gate(self) -> str | None:
        """Before the opening: a camera or microphone known to be off is raised first."""
        if not self._media_active() or not self._candidate_present:  # type: ignore[attr-defined]
            return None
        # The camera only: before the opening it is not the candidate's turn to speak.
        if not self._media.off_kinds(self._clock(), None):  # type: ignore[union-attr,attr-defined]
            return None
        return await self._media_hold(at_start=True)


# Her own media lines are never "the question she was on".
_MEDIA_LINES = frozenset(
    [*PAUSE_LINES.values(), *ASK_LINES.values(), *REMINDER_LINES.values(), RESUME_LINE,
     START_RESUME_LINE, *END_LINES.values()]
    + [start_pause_line(label) for label in PAUSE_LINES]
)
