"""Lexy's calm integrity lines in a Google Meet R1 interview (M044, lane C; dark by default).

The watcher app (``app/r1-watch``) sees the candidate's camera and audio; the API decides, per
booking, whether Lexy should say something about what it saw (contracts.md sections 5 to 7, design
section 6).  This module is the worker side only: it reads what the API asks, decides whether and
when a line can be said without harming the interview, says it, keeps the candidate's reply out of
the interview, and reports what happened.  It never decides that anything is wrong, and nothing it
does changes a phase, a score or a verdict.

THE SWITCH.  ``R1_MEET_INTEGRITY`` on the worker is only a kill switch (contracts section 2):

* unset, blank or ``off`` (trimmed, any case): OFF, the default.  The mixin is inert: no handler
  is registered, no attribute is read, nothing is logged, nothing is said (every hook in
  ``r1_session`` is ``if self._integrity is not None``, an attribute read and nothing more);
* ``on``: obey what the API sends (the API decides ``say`` or ``log`` per booking);
* anything else: off, plus one closed alert ``r1_meet_integrity_switch_invalid`` (the value itself
  is never logged).

Meet rounds only (the same condition as the camera and microphone rule, ``r1_meet_media``).

WHAT THE API SENDS.  One participant attribute per rule on the Meet bridge participant:
``r1_meet_int_<rule_id>`` = ``ask:<flag8>:<ms>:<say|log>`` or ``clear:<flag8>:<ms>``.  The newest
``<ms>`` per key wins; a malformed value is ignored and counted; an unknown rule id is ignored
(``candidate_unclear`` has no line and is never spoken).  A newer value for a rule whose ask is still
waiting ends that ask as ``cleared_first`` (its episode is over, whichever value replaced it).

``log`` asks: one closed line ``r1_meet_integrity_would_speak`` with the rule word, the report
``observe_only``, nothing said.

``say`` asks (design 6.2 step 4).  She speaks the rule's frozen line (``LINES``) only when ALL hold:

* the phase allows it (``SPEAK_PHASES``; ``WAIT_PHASES`` hold the ask until the phase moves on):
  the icebreaker and the wrap-up allow every rule; the transition (the briefing card is on her tile)
  allows every rule but the head, eye and lip rules; the mock call allows only the four "someone
  else / no face" events (``MOCK_CALL_RULES``), in her own voice; the opening, an aside and the
  mock call's exit line make an ask wait; the closing forbids it (``phase_blocked``);
* no pause: not in the camera or microphone pause, not while the candidate is away (an ask then,
  or one waiting when such a pause begins, ends as ``paused``: the pause has priority);
* the camera is not known off (the camera rule owns that moment);
* a clean point: she is not speaking or thinking, no reply is open or being decided
  (``COMMIT_SETTLE_SECONDS`` after any committed turn), the candidate is not mid-turn, and the
  candidate has been quiet ``CLEAN_QUIET_SECONDS``.

A ``clear`` for its flag that comes first ends it as ``cleared_first``; no clean point within
``ASK_TTL_SECONDS`` of first sight ends it as ``no_clean_point`` (or the blocker that held it:
``phase_blocked``, ``paused`` for a camera known off, ``cap`` for the spacing).  Hard caps
regardless of what is asked (``cap``): at most ``MAX_SPOKEN`` spoken lines per interview, each
starting at least ``SPACING_SECONDS`` after the previous intervention ended, none in the last
``END_GUARD_SECONDS`` of the session clock (the forced close) or of the wrap-up, and the shared
routine-check line at most once per interview across its four rules.

SPEAKING.  ``_start_text`` + ``_await_playout`` (the body of ``_say_text``, the scripted-line path)
in the INTERVIEWER's voice, never interruptible, marker ``L-INT-<RULE>``.  Her own integrity lines
(the rule's line, the neutral answer, the thanks) are tagged ``integrity`` when their transcript row
is written and are never put in the history every model call reads (``_integrity_note_bot_turn``);
their transcript rows are written as for any line, and the line cache sees them as any text.

THE CLARIFICATION WINDOW (design 6.2 step 5, MUST 8).  From the line's start every committed
candidate turn is HELD: its transcript row is written, it gets no reply, it never enters the
history, the driver's queue, the speculative model calls or the shadow turn reader, and its index
is reported with the intervention.  The window ends when a reply has committed and
``WINDOW_REPLY_SILENCE_SECONDS`` of silence follow, or after ``WINDOW_NO_REPLY_SECONDS`` of silence
with no reply, or at ``WINDOW_MAX_SECONDS``; a turn in progress is never cut (it ends when that turn
commits, at most ``WINDOW_TURN_GRACE_SECONDS`` later).  A reply that is a question back
(``is_question_back``) gets the neutral answer ONCE; anything after it gets nothing, and the window
closes on the same rule.  For the routine check a reply of acknowledgements only ("Okay.", "One
second.") is not yet the reply: the name usually follows the head turn.  Then "Thank you." if they
replied, then the question she was on again (``_media_repeat``: in the mock call, the learner's last
line in the learner's voice), and the silence window restarts.  No phase change, no pause.

PACING (the fairest choice for the candidate).  In the mock call the learner's clock R does not
count the intervention (the span is added to the machine's paused total, exactly as an aside's is),
so the candidate loses none of the twenty minutes the scenario and its scoring gate are built on;
the session clock S runs on, as in an aside, and the existing 90 s pause allowance covers it.  In the
transition, the wait for "ready" does not count it either (as in the camera pause).  The icebreaker
and the wrap-up run on S: they lose the seconds spoken (bounded by the caps above).

THE REPORT.  After each ask is resolved: ``POST /api/internal/r1/integrity/v1/intervention``
(contracts section 6) with the worker's existing credential (``WORKER_CONTEXT_SECRET``, the bearer
the recording routes accept) over ``r1_recorder.HttpClient``, off the event loop, at most
``POST_ATTEMPTS`` tries; it never waits on the interview and never affects it.

LOGS.  Closed words and bounded numbers only, never the candidate's words, a name, an id or a time.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

from r1_latency import endpoint_max_delay_sec
from r1_phases import INTEGRITY_SPEAK_EXTRA, R1Phase
from r1_tts import INTERVIEWER

INTEGRITY_SWITCH = "R1_MEET_INTEGRITY"
INTEGRITY_OFF = "off"
INTEGRITY_ON = "on"

ATTRIBUTE_PREFIX = "r1_meet_int_"

# ---- Names (contracts section 1) ---------------------------------------------------------------
RULE_IDS = (
    "face_absent",
    "faces_multiple",
    "still_face_in_view",
    "head_turned_while_speaking",
    "eyes_away_while_speaking",
    "speech_without_lip_movement",
    "voice_mismatch",
    "face_mismatch",
    "identity_after_rejoin",
    "candidate_unclear",
    "participant_joined",
    "other_participant_speech",
)
# One shared line, at most once per interview across these four (contracts section 5, design A6).
ROUTINE_CHECK_RULES = frozenset(
    {"voice_mismatch", "face_mismatch", "identity_after_rejoin", "speech_without_lip_movement"}
)
# Never in the transition or the mock call (design section 5, SHOULD c: her tile shows the card).
FACE_READING_RULES = frozenset(
    {"head_turned_while_speaking", "eyes_away_while_speaking", "speech_without_lip_movement"}
)
# The only rules she may step out of the mock call for: no face, or someone else there.
MOCK_CALL_RULES = frozenset(
    {"face_absent", "faces_multiple", "participant_joined", "other_participant_speech"}
)

# ---- Lexy's lines (frozen; contracts section 5; the API keeps identical constants) --------------
ROUTINE_CHECK_LINE = (
    "Before we go on, a quick routine check. Please look at your camera, turn your head slowly to "
    "one side and back, and tell me your full name."
)
LINES: dict[str, str] = {
    "face_absent": (
        "I notice I can no longer see you on camera. Please make sure your face is in view, and "
        "let us carry on."
    ),
    "faces_multiple": (
        "I notice there is someone else in view of your camera. Please make sure you take this "
        "interview on your own, and let us carry on."
    ),
    "still_face_in_view": (
        "I can see a face in the background of your camera. If someone is there with you, please "
        "make sure you take this interview on your own, and let us carry on."
    ),
    "head_turned_while_speaking": (
        "Just a small request: please try to face your camera while you answer, so I can follow "
        "you clearly. Let us carry on."
    ),
    "eyes_away_while_speaking": (
        "Just a small request: please keep your attention on this call while you answer, so I "
        "can follow you clearly. Let us carry on."
    ),
    "participant_joined": (
        "I notice someone else has joined this call. Please make sure you take this interview on "
        "your own, and let us carry on."
    ),
    "other_participant_speech": (
        "I can hear another voice on the call. Please make sure you take this interview on your "
        "own, and let us carry on."
    ),
    "voice_mismatch": ROUTINE_CHECK_LINE,
    "face_mismatch": ROUTINE_CHECK_LINE,
    "identity_after_rejoin": ROUTINE_CHECK_LINE,
    "speech_without_lip_movement": ROUTINE_CHECK_LINE,
}
NEUTRAL_ANSWER_LINE = (
    "It is just a routine part of the interview, nothing to worry about. Let us carry on."
)
THANKS_LINE = "Thank you."
# Every frozen line by its contract key (the parity fixture, tests/fixtures, mirrors this).
FROZEN_LINES: dict[str, str] = {**LINES, "neutral_answer": NEUTRAL_ANSWER_LINE, "thanks": THANKS_LINE}
SPOKEN_RULES = frozenset(LINES)
ALL_RULES = frozenset(RULE_IDS)

# ---- Timing (design 6.2; contracts section 7's worker hard caps) -------------------------------
CLEAN_QUIET_SECONDS = 1.2
ASK_TTL_SECONDS = 45.0
MAX_SPOKEN = 4
SPACING_SECONDS = 90.0
END_GUARD_SECONDS = 60.0
WINDOW_REPLY_SILENCE_SECONDS = 1.5
WINDOW_NO_REPLY_SECONDS = 6.0
WINDOW_MAX_SECONDS = 45.0
MAX_REPLY_INDEXES = 3
# ---- Product choices not stated by the design (named so they can be changed) --------------------
# A turn still in progress at the window's 45 s is never cut; this bounds how long it may run on.
WINDOW_TURN_GRACE_SECONDS = 30.0
# After any committed candidate turn her reply is being decided (the end-intent wait is at most
# 3 s); no line starts in that span, so a reply never queues behind the integrity line.
COMMIT_SETTLE_SECONDS = 4.0
# The bound on one line's playout (the session's own scripted-line bound).
LINE_PLAYOUT_SECONDS = 90.0
# The report: tries, the pause before each retry, and the bounds of one request.
POST_ATTEMPTS = 3
POST_RETRY_DELAYS = (1.0, 3.0)
POST_CONNECT_SECONDS = 3.0
POST_TOTAL_SECONDS = 6.0
INTERVENTION_PATH = "/api/internal/r1/integrity/v1/intervention"

# ---- Outcomes (contracts section 6) -------------------------------------------------------------
SPOKEN = "spoken"
CLEARED_FIRST = "cleared_first"
NO_CLEAN_POINT = "no_clean_point"
CAP = "cap"
PHASE_BLOCKED = "phase_blocked"
PAUSED = "paused"
OBSERVE_ONLY = "observe_only"
OUTCOMES = frozenset({SPOKEN, CLEARED_FIRST, NO_CLEAN_POINT, CAP, PHASE_BLOCKED, PAUSED, OBSERVE_ONLY})

# ---- Phases --------------------------------------------------------------------------------------
# Where a line may be said now, and which rules may say it there.
SPEAK_PHASES: dict[R1Phase, frozenset[str]] = {
    R1Phase.ICEBREAKER: SPOKEN_RULES,
    R1Phase.TRANSITION: SPOKEN_RULES - FACE_READING_RULES,
    R1Phase.ROLEPLAY: MOCK_CALL_RULES,
    R1Phase.WRAPUP: SPOKEN_RULES,
    # Structured interviews (``r1_phases.INTEGRITY_SPEAK_EXTRA``): every spoken rule, as in the
    # icebreaker and the wrap-up.  A role-play session never enters these phases.
    **{phase: SPOKEN_RULES for phase in INTEGRITY_SPEAK_EXTRA},
}
# Where an ask waits (bounded by ``ASK_TTL_SECONDS``) for the phase that follows; a rule the next
# phase forbids is blocked at once.
WAIT_PHASES: dict[R1Phase, frozenset[str]] = {
    R1Phase.PRE_JOIN: SPOKEN_RULES,
    R1Phase.OPENING: SPOKEN_RULES,
    R1Phase.ASIDE: MOCK_CALL_RULES,
    R1Phase.ROLEPLAY_EXIT: SPOKEN_RULES,
}
PAUSE_PHASES = frozenset({R1Phase.PAUSED_MEDIA, R1Phase.PAUSED_DISCONNECTED})

# The blocker an ask was last held by, and the outcome it ends with at its 45 s.
_BLOCKER_OUTCOME = {"phase": PHASE_BLOCKED, "camera": PAUSED, "spacing": CAP}

_VALUE_RE = re.compile(r"^(?:ask:([0-9a-f]{8}):(\d{1,16}):(say|log)|clear:([0-9a-f]{8}):(\d{1,16}))$")
_SESSION_FROM_ROOM = re.compile(
    r"^screening-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$", re.IGNORECASE
)
_QUESTION_STARTS = frozenset({"why", "what", "how", "is", "can", "sorry"})
_WORD_RE = re.compile(r"[a-z]+(?:['’][a-z]+)?")
# A reply to the routine check that is only this is not yet the reply (the name follows).
_ROUTINE_HOLD_WORDS = frozenset(
    {
        "okay", "ok", "sure", "yes", "yeah", "yep", "alright", "right", "fine", "hmm", "mm",
        "uh", "um", "oh", "ah", "one", "second", "sec", "moment", "wait", "just", "a", "give", "me",
    }
)
_EPS = 1e-6


# ------------------------------------------------------------------------------------- pure

def integrity_mode(environ: Mapping[str, str] | None = None) -> tuple[str, bool]:
    """``R1_MEET_INTEGRITY`` as ``(mode, invalid)``: ``off`` (default) or ``on``."""
    source = os.environ if environ is None else environ
    raw = source.get(INTEGRITY_SWITCH)
    if raw is None:
        return INTEGRITY_OFF, False
    value = str(raw).strip().lower()
    if value in ("", INTEGRITY_OFF):
        return INTEGRITY_OFF, False
    if value == INTEGRITY_ON:
        return INTEGRITY_ON, False
    return INTEGRITY_OFF, True


@dataclass(frozen=True)
class Value:
    """One parsed attribute value: ``kind`` is ``ask`` or ``clear``; ``action`` is say/log (asks)."""

    kind: str
    flag8: str
    ms: int
    action: str | None = None


def parse_value(value: Any) -> Value | None:
    """``ask:<flag8>:<ms>:<say|log>`` or ``clear:<flag8>:<ms>`` (exactly), else None."""
    if not isinstance(value, str):
        return None
    match = _VALUE_RE.fullmatch(value)
    if match is None:
        return None
    if match.group(1) is not None:
        return Value("ask", match.group(1), int(match.group(2)), match.group(3))
    return Value("clear", match.group(4), int(match.group(5)))


def rule_of_key(key: Any) -> str | None:
    """The rule id of an ``r1_meet_int_<rule_id>`` key (any id; None for any other key)."""
    if not isinstance(key, str) or not key.startswith(ATTRIBUTE_PREFIX):
        return None
    return key[len(ATTRIBUTE_PREFIX):]


def is_question_back(text: str) -> bool:
    """A reply that asks back: it ends in "?" or starts with why, what, how, is, can or sorry."""
    stripped = (text or "").strip()
    if not stripped:
        return False
    if stripped.endswith(("?", "？")):
        return True
    match = _WORD_RE.search(stripped.lower())
    if match is None or match.start() != _first_letter(stripped):
        return False
    word = match.group(0)
    for suffix in ("'s", "’s"):
        if word.endswith(suffix):
            word = word[: -len(suffix)]
    return word in _QUESTION_STARTS


def _first_letter(text: str) -> int:
    for position, char in enumerate(text.lower()):
        if "a" <= char <= "z":
            return position
        if char.isalnum():
            return -1  # starts with a digit or another script: not one of the words
    return -1


def is_routine_hold(text: str) -> bool:
    """For the routine check: a reply of acknowledgements only ("Okay.", "Give me a second.")."""
    words = re.findall(r"[a-z]+", (text or "").lower())
    return bool(words) and all(word in _ROUTINE_HOLD_WORDS for word in words) and not is_question_back(text)


def line_for(rule: str) -> str:
    return LINES[rule]


def marker_for(rule: str) -> str:
    return "L-INT-" + rule.upper()


def iso_ms(seconds: float | None) -> str | None:
    """Epoch seconds as ``2026-12-14T09:30:05.123Z`` (UTC, milliseconds), or None."""
    if seconds is None:
        return None
    moment = datetime.fromtimestamp(float(seconds), tz=timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def session_id_of_room(room: Any) -> str | None:
    """The session id of a server-created room name (``screening-<uuid>``), lower case."""
    match = _SESSION_FROM_ROOM.fullmatch(str(room or ""))
    return match.group(1).lower() if match else None


@dataclass
class Ask:
    """A ``say`` ask the worker has not resolved yet (one per rule at a time)."""

    rule: str
    flag8: str
    ms: int
    seen_at: float  # worker clock at first sight: the 45 s runs from here
    asked_wall: float  # epoch seconds at first sight (``asked_at``)
    media_mark: float  # S spent in camera/microphone pauses at first sight
    blocker: str = "clean"


@dataclass
class Intervention:
    """The ask being spoken, its window and what is reported about it."""

    ask: Ask
    spoken_wall: float | None = None
    line_index: int | None = None
    # Committed (held) turns: (row index, text in memory only, worker clock at the commit).
    replies: list[tuple[int | None, str, float]] = field(default_factory=list)
    # Every candidate row a final was heard in during the window (a turn the SDK dropped included).
    heard_rows: set[int] = field(default_factory=set)
    neutral_used: bool = False

    def reply_indexes(self) -> list[int]:
        rows = {index for index, _text, _at in self.replies if isinstance(index, int)}
        return sorted(rows | self.heard_rows)[:MAX_REPLY_INDEXES]


class IntegrityTracker:
    """The attributes as the API set them, and the asks they make (pure; injected clocks).

    ``observe`` returns what changed: ``("ask", Ask)`` a new ``say`` ask now waiting, ``("log",
    Ask)`` a ``log`` ask (resolved at once), ``("cleared", Ask)`` a waiting ask whose episode ended.
    """

    def __init__(self, clock: Callable[[], float], wall: Callable[[], float] = time.time) -> None:
        self.clock = clock
        self.wall = wall
        self._last_ms: dict[str, int] = {}
        self._last_raw: dict[str, Any] = {}
        self.pending: dict[str, Ask] = {}
        self.resolved: set[str] = set()
        self.malformed = 0
        self.unknown = 0
        # The interview's own counts (the hard caps).
        self.spoken = 0
        self.routine_used = False
        self.last_end: float | None = None
        self.active: Intervention | None = None
        self.holding = False
        self.last_commit: float | None = None
        self.tagged: dict[str, str] = {}

    def observe(self, attributes: Any, media_mark: float = 0.0) -> list[tuple[str, Ask]]:
        events: list[tuple[str, Ask]] = []
        if not isinstance(attributes, Mapping):
            return events
        try:
            items = list(attributes.items())
        except Exception:  # noqa: BLE001 - a hostile mapping is no ask
            return events
        for key, raw in items:
            rule = rule_of_key(key)
            if rule is None:
                continue
            if key in self._last_raw and self._last_raw[key] == raw:
                continue  # unchanged since the last read (every change event carries every key)
            self._last_raw[key] = raw
            if rule not in ALL_RULES:
                self.unknown += 1
                continue
            value = parse_value(raw)
            if value is None:
                self.malformed += 1
                continue
            if value.ms <= self._last_ms.get(key, -1):
                continue  # stale or repeated: the newest time wins
            self._last_ms[key] = value.ms
            waiting = self.pending.get(rule)
            if waiting is not None and (value.kind == "clear" or value.flag8 != waiting.flag8):
                # Its episode ended (a clear, or a newer episode of the same rule replaced it).
                del self.pending[rule]
                self.resolved.add(waiting.flag8)
                events.append(("cleared", waiting))
            if value.kind == "clear":
                continue
            if rule not in SPOKEN_RULES:
                self.unknown += 1  # ``candidate_unclear``: no line, never asked
                continue
            if value.flag8 in self.resolved or rule in self.pending:
                continue  # the same episode again: one answer per flag
            if self.active is not None and self.active.ask.flag8 == value.flag8:
                continue
            ask = Ask(rule, value.flag8, value.ms, self.clock(), self.wall(), media_mark)
            if value.action == "log":
                self.resolved.add(ask.flag8)
                events.append(("log", ask))
                continue
            self.pending[rule] = ask
            events.append(("ask", ask))
        return events


# ----------------------------------------------------------------------------- the report


async def post_intervention(body: Mapping[str, Any]) -> tuple[int | None, str]:
    """Send one report: ``(HTTP status or None, closed word)``.  Never raises.

    The worker's existing credential and transport: the bearer the recording routes accept
    (``WORKER_CONTEXT_SECRET``, as ``r1_recorder.RecordingApi`` sends it) over
    ``r1_recorder.HttpClient``, on a thread.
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
                _endpoint(INTERVENTION_PATH),
                headers={"Authorization": "Bearer " + secret, "Content-Type": "application/json"},
                body=payload,
                connect_timeout=POST_CONNECT_SECONDS,
                total_timeout=POST_TOTAL_SECONDS,
            )
        except HttpFailure as exc:
            return None, exc.kind if exc.kind in ("network", "timeout", "bad_url") else "network"
        except Exception:  # noqa: BLE001 - a report never reaches the interview
            return None, "network"
        return reply.status, "ok" if reply.status == 200 else "status"

    try:
        return await asyncio.to_thread(send)
    except Exception:  # noqa: BLE001
        return None, "network"


def _retryable(status: int | None, word: str) -> bool:
    if word in ("no_secret", "bad_url"):
        return False
    if status is None:
        return True
    return status == 429 or status >= 500


# ----------------------------------------------------------------------------- the mixin


class MeetIntegrityMixin:
    """The session side (mixed into ``r1_session.R1Interview``; every hook there is marked
    ``M-INTEGRITY``).  It uses the interview's own machinery: the attention wake-ups, the scripted
    line path, the media mixin's repeat, the held-turn pattern.  Nothing here runs unless the
    session is a Meet round and the switch is ``on``."""

    # ----------------------------------------------------------------- setup and the attributes

    def _integrity_init(self, meet: Any, log: Any) -> None:
        self._integrity: IntegrityTracker | None = None
        if meet is None:
            return
        mode, invalid = integrity_mode()
        if invalid:
            log.error("unknown_event", error_type="r1_meet_integrity_switch_invalid")
        if mode != INTEGRITY_ON:
            return
        self._integrity_log = log
        self._integrity_poster: Callable[[Mapping[str, Any]], Awaitable[tuple[int | None, str]]] = (
            post_intervention
        )
        self._integrity_retry_delays: tuple[float, ...] = POST_RETRY_DELAYS
        self._integrity_posts: set[asyncio.Future[Any]] = set()
        self._integrity = IntegrityTracker(self._clock)  # type: ignore[attr-defined]

    def _on_integrity_attributes_changed(self, *args: Any) -> None:
        """``participant_attributes_changed(changed_attributes, participant)``."""
        self._integrity_note_participant(args[-1] if args else None)

    def _integrity_note_participant(self, participant: Any) -> None:
        """The bridge participant connected or changed its attributes: read the asks."""
        state = self._integrity
        meet = getattr(self, "_meet", None)
        if state is None or participant is None or meet is None:
            return
        if getattr(participant, "identity", None) != meet.candidate_identity:
            return
        malformed, unknown = state.malformed, state.unknown
        events = state.observe(getattr(participant, "attributes", None), self._integrity_media_mark())
        if state.malformed > malformed:
            self._integrity_log.warn(
                "unknown_event", error_type="r1_meet_integrity_ignored",
                error_category="malformed", option_count=state.malformed,
            )
        if state.unknown > unknown:
            self._integrity_log.info(
                "unknown_event", error_type="r1_meet_integrity_ignored",
                error_category="unknown_rule", option_count=state.unknown,
            )
        for kind, ask in events:
            if kind == "log":
                self._integrity_log.info(
                    "unknown_event", error_type="r1_meet_integrity_would_speak", error_category=ask.rule
                )
                self._integrity_report(ask, OBSERVE_ONLY)
            elif kind == "cleared":
                self._integrity_resolve(ask, CLEARED_FIRST)
            else:
                self._integrity_log.info(
                    "unknown_event", error_type="r1_meet_integrity_ask", error_category=ask.rule
                )
                # A pause, a closing phase or a cap is known now: answer at once.
                status, outcome = self._integrity_status(ask, self._clock())  # type: ignore[attr-defined]
                if status == "resolve":
                    self._integrity_resolve(ask, outcome)
        if events:
            self._wake()  # type: ignore[attr-defined]

    def _integrity_note_pause(self) -> None:
        """The candidate left the call: every waiting ask ends as ``paused`` (the pause has priority)."""
        state = self._integrity
        if state is None:
            return
        for ask in list(state.pending.values()):
            self._integrity_resolve(ask, PAUSED)

    def _integrity_media_mark(self) -> float:
        with contextlib.suppress(Exception):
            return float(self.machine.media_paused_seconds)  # type: ignore[attr-defined]
        return 0.0

    # ----------------------------------------------------------------- when she may speak

    def _integrity_camera_off(self, now: float) -> bool:
        tracker = getattr(self, "_media", None)
        if tracker is None:
            return False
        with contextlib.suppress(Exception):
            return "cam" in tracker.off_kinds(now, None)
        return False

    def _integrity_turn_in_progress(self, now: float) -> bool:
        """The candidate is mid-turn: speaking, or a final heard whose turn has not committed (a
        fragment the SDK banked stops counting one endpointing maximum after their last sound)."""
        if getattr(self, "_user_state", None) == "speaking":
            return True
        if not self._candidate_turn_open():  # type: ignore[attr-defined]
            return False
        activity = getattr(self, "_candidate_activity_at", None)
        return activity is None or now - activity < endpoint_max_delay_sec() + 1.0

    def _integrity_quiet_since(self) -> float:
        activity = getattr(self, "_candidate_activity_at", None)
        return float("-inf") if activity is None else activity

    def _integrity_clean_point(self, now: float) -> bool:
        """She is not speaking or thinking, no reply is open or being decided, the candidate is not
        mid-turn and has been quiet ``CLEAN_QUIET_SECONDS``."""
        state = self._integrity
        if self._agent_state in ("speaking", "thinking") or self._open_replies:  # type: ignore[attr-defined]
            return False
        if getattr(self.session, "current_speech", None) is not None:  # type: ignore[attr-defined]
            return False
        if self._integrity_turn_in_progress(now):
            return False
        if state is not None and state.last_commit is not None and now - state.last_commit < COMMIT_SETTLE_SECONDS - _EPS:
            return False
        return now - self._integrity_quiet_since() >= CLEAN_QUIET_SECONDS - _EPS

    def _integrity_end_guard(self) -> bool:
        """The last ``END_GUARD_SECONDS`` of the session clock (the forced close) or the wrap-up."""
        machine = self.machine  # type: ignore[attr-defined]
        if machine.remaining_forced_close_seconds() < END_GUARD_SECONDS - _EPS:
            return True
        return machine.phase is R1Phase.WRAPUP and machine.remaining_wrapup_seconds() < END_GUARD_SECONDS - _EPS

    def _integrity_status(self, ask: Ask, now: float) -> tuple[str, str | None]:
        """``("speak", None)``, ``("resolve", outcome)`` or ``("wait", blocker)`` for one ask."""
        state = self._integrity
        assert state is not None
        phase = self.machine.phase  # type: ignore[attr-defined]
        # 1. A pause has priority: an ask in it, or one waiting when it began, ends as paused.
        if (
            phase in PAUSE_PHASES
            or getattr(self, "_media_holding", False)
            or (getattr(self, "_candidate_ever_present", False) and not self._candidate_present)  # type: ignore[attr-defined]
            or self._integrity_media_mark() > ask.media_mark + _EPS
        ):
            return "resolve", PAUSED
        # 2. The phase.
        if self._exiting or (phase not in SPEAK_PHASES and phase not in WAIT_PHASES):  # type: ignore[attr-defined]
            return "resolve", PHASE_BLOCKED
        allowed = SPEAK_PHASES.get(phase, WAIT_PHASES.get(phase, frozenset()))
        if ask.rule not in allowed:
            return "resolve", PHASE_BLOCKED
        # 3. The hard caps.
        if state.spoken >= MAX_SPOKEN or (ask.rule in ROUTINE_CHECK_RULES and state.routine_used):
            return "resolve", CAP
        if self._integrity_end_guard():
            return "resolve", CAP
        opens = None if state.last_end is None else state.last_end + SPACING_SECONDS
        if opens is not None and opens > ask.seen_at + ASK_TTL_SECONDS + _EPS:
            return "resolve", CAP
        # 4. What holds it now.
        if phase in WAIT_PHASES or not self._candidate_present:  # type: ignore[attr-defined]
            blocker = "phase"
        elif self._integrity_camera_off(now):
            blocker = "camera"
        elif opens is not None and now < opens - _EPS:
            blocker = "spacing"
        elif not self._integrity_clean_point(now):
            blocker = "clean"
        else:
            return "speak", None
        ask.blocker = blocker
        if now - ask.seen_at >= ASK_TTL_SECONDS - _EPS:
            return "resolve", _BLOCKER_OUTCOME.get(blocker, NO_CLEAN_POINT)
        return "wait", blocker

    def _integrity_due(self) -> bool:
        """An ask must be resolved or spoken now (used by ``_needs_attention``)."""
        state = self._integrity
        if state is None or state.holding or not state.pending:
            return False
        now = self._clock()  # type: ignore[attr-defined]
        return any(self._integrity_status(ask, now)[0] != "wait" for ask in list(state.pending.values()))

    def _integrity_wake_in(self) -> float | None:
        """Seconds until a waiting ask may change by time alone, or None."""
        state = self._integrity
        if state is None or state.holding or not state.pending:
            return None
        now = self._clock()  # type: ignore[attr-defined]
        moments: list[float] = []
        quiet = self._integrity_quiet_since()
        if quiet != float("-inf"):
            moments.append(quiet + CLEAN_QUIET_SECONDS)
            moments.append(quiet + endpoint_max_delay_sec() + 1.0)
        if state.last_commit is not None:
            moments.append(state.last_commit + COMMIT_SETTLE_SECONDS)
        if state.last_end is not None:
            moments.append(state.last_end + SPACING_SECONDS)
        for ask in state.pending.values():
            moments.append(ask.seen_at + ASK_TTL_SECONDS)
        future = [moment - now for moment in moments if moment > now + _EPS]
        return min(future) if future else None

    # ----------------------------------------------------------------- the held turns

    def _integrity_holds_turns(self) -> bool:
        """From her line's start to the window's end (no model call may read the candidate then)."""
        state = self._integrity
        return state is not None and state.holding

    def _integrity_turn_held(self, turn: Any) -> bool:
        """A committed candidate turn: held (row written, no reply) inside the window."""
        state = self._integrity
        if state is None:
            return False
        now = self._clock()  # type: ignore[attr-defined]
        state.last_commit = now
        if not state.holding:
            return False
        self._write_candidate_row(getattr(turn, "row", None))  # type: ignore[attr-defined]
        text = str(getattr(turn, "text", "") or "")
        active = state.active
        if active is not None and text.strip():
            active.replies.append((getattr(turn, "index", None), text, now))
        self._wake()  # type: ignore[attr-defined]
        return True

    def _integrity_take_final(self, text: str) -> bool:
        """A final heard inside the window: it joins the candidate's row (``_on_user_input_transcribed``
        has opened or extended it) and goes nowhere else: not to the driver, the spoken-name learner,
        the briefing's latches or any speculative model call."""
        state = self._integrity
        if state is None or not state.holding:
            return False
        row = getattr(self, "_open_row", None)
        if state.active is not None and row is not None and isinstance(getattr(row, "index", None), int):
            state.active.heard_rows.add(row.index)
        self._turn_finals.append(text)  # type: ignore[attr-defined]
        self._settle_speech.set()  # type: ignore[attr-defined]
        self._settle_final.set()  # type: ignore[attr-defined]
        self._settle_change.set()  # type: ignore[attr-defined]
        self._wake()  # type: ignore[attr-defined]
        return True

    def _integrity_note_bot_turn(self, index: int, entry: dict[str, Any], slot: Any) -> bool:
        """A delivered bot line: True for her own integrity lines (tagged; kept out of the history
        every model call reads).  The repeated question is an ordinary line and goes in."""
        state = self._integrity
        if state is None or slot is None:
            return False
        handle_id = getattr(getattr(slot, "handle", None), "id", None)
        kind = None if handle_id is None else state.tagged.pop(str(handle_id), None)
        if kind is None:
            return False
        entry["integrity"] = True
        if kind == "line" and state.active is not None and state.active.line_index is None:
            state.active.line_index = index
        return True

    # ----------------------------------------------------------------- the intervention

    async def _integrity_handle_attention(self) -> str | None:
        """From ``_handle_attention``: resolve what is due; speak the oldest ask a clean point allows."""
        state = self._integrity
        if state is None or state.holding:
            return None
        now = self._clock()  # type: ignore[attr-defined]
        chosen: Ask | None = None
        for ask in list(state.pending.values()):
            status, outcome = self._integrity_status(ask, now)
            if status == "resolve":
                self._integrity_resolve(ask, outcome or NO_CLEAN_POINT)
            elif status == "speak" and chosen is None:
                chosen = ask
        if chosen is None:
            return None
        return await self._integrity_intervene(chosen)

    async def _integrity_say(self, text: str, marker: str, kind: str | None, voice: str = INTERVIEWER) -> bool:
        """One line through the scripted-line path, not interruptible; ``kind`` tags her own lines.

        False when the line could not even be queued (the TTS refused it): the intervention then
        ends quietly instead of reaching the driver.  The playout's own failures are the session's.
        """
        state = self._integrity
        try:
            handle = self._start_text(text, interruptible=False, marker=marker, voice=voice)  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001 - an integrity line must never stop the interview
            self._integrity_log.warn(
                "unknown_event", error_type="r1_meet_integrity_say_failed", error_category=marker.lower()
            )
            return False
        handle_id = getattr(handle, "id", None)
        if kind is not None and handle_id is not None and state is not None:
            state.tagged[str(handle_id)] = kind
        await self._await_playout(handle, marker, LINE_PLAYOUT_SECONDS)  # type: ignore[attr-defined]
        return True

    async def _integrity_sleep(self, timeout: float) -> None:
        """Wait for a wake-up (a turn, a state change) or ``timeout``; queued transcripts stay queued."""
        attention: asyncio.Event = self._attention  # type: ignore[attr-defined]
        try:
            await asyncio.wait_for(attention.wait(), max(0.01, min(1.0, timeout)))
        except asyncio.TimeoutError:
            return
        attention.clear()

    def _integrity_media_pause_due(self) -> bool:
        if getattr(self, "_face", None) is not None and self._face_due():  # type: ignore[attr-defined]
            return True  # FACE hook (r1_face_episode): a face episode ends the window, as a pause does
        if getattr(self, "_media", None) is None or getattr(self, "_media_mode", None) != "on":
            return False
        return bool(self._media_pause_due())  # type: ignore[attr-defined]

    def _integrity_interrupted(self) -> str | None:
        """Why the window must end now: ``stop``, ``departed`` or ``pause`` (the pause has priority)."""
        if self._stop_outcome() is not None:  # type: ignore[attr-defined]
            return "stop"
        if self._candidate_departed or not self._candidate_present:  # type: ignore[attr-defined]
            return "departed"
        if self._integrity_media_pause_due():
            return "pause"
        return None

    async def _integrity_intervene(self, ask: Ask) -> str | None:
        """Say the line, hold the window, thank, repeat the question; report.  Returns a stop."""
        state = self._integrity
        assert state is not None
        state.pending.pop(ask.rule, None)
        state.resolved.add(ask.flag8)
        active = Intervention(ask)
        state.active = active
        machine = self.machine  # type: ignore[attr-defined]
        phase = machine.phase
        loop = asyncio.get_running_loop()
        loop_started = loop.time()
        # Design v2 (each second credited once): a face or identity hold inside the intervention
        # (her line's playout) already credited the transition's wait; it is not credited again.
        held_before = float(getattr(self, "_transition_paused_seconds", 0.0) or 0.0)
        r_before = machine.roleplay_elapsed if phase is R1Phase.ROLEPLAY else None
        ended = "stop"
        spoken = True  # from the moment her line is queued (a cancel then still reports it)
        try:
            # Whatever the candidate said before is over: its row is written now, its speculation
            # dropped, so nothing they say from here on is read by a model.
            self._flush_candidate_row()  # type: ignore[attr-defined]
            self._cancel_spec("discarded_mode")  # type: ignore[attr-defined]
            state.holding = True
            state.spoken += 1
            if ask.rule in ROUTINE_CHECK_RULES:
                state.routine_used = True
            active.spoken_wall = state.wall()
            self._integrity_log.info(
                "unknown_event", error_type="r1_meet_integrity_line", error_category=ask.rule,
                option_count=state.spoken, phase=machine.transcript_phase(),
            )
            if getattr(self, "_scene", None) is not None:  # SCENE hook: the ask waits 60 s after
                self._scene_integrity_line(ask.rule)  # type: ignore[attr-defined]
            if await self._integrity_say(line_for(ask.rule), marker_for(ask.rule), "line"):
                ended = await self._integrity_window(active)
                # A row the window heard but the SDK never committed is closed with the window.
                row = getattr(self, "_open_row", None)
                if row is not None and getattr(row, "index", None) in active.heard_rows:
                    self._flush_candidate_row()  # type: ignore[attr-defined]
            else:
                spoken = False  # nothing was said: it does not count against the caps
                state.spoken -= 1
                if ask.rule in ROUTINE_CHECK_RULES:
                    state.routine_used = False
        finally:
            state.holding = False
            state.active = None
            if spoken:
                state.last_end = self._clock()  # type: ignore[attr-defined]
            self._integrity_report(ask, SPOKEN if spoken else NO_CLEAN_POINT, active)
        if ended in ("reply", "silence", "max"):
            await self._integrity_resume(active, phase)
            state.last_end = self._clock()  # type: ignore[attr-defined]  # spacing counts from here
        held = float(getattr(self, "_transition_paused_seconds", 0.0) or 0.0) - held_before
        self._integrity_credit(phase, r_before, max(0.0, loop.time() - loop_started - max(0.0, held)))
        self._restart_silence_window()  # type: ignore[attr-defined]
        # The driver's wait re-reads every condition at once (a pause that became due in the
        # window, a departure, the next ask) instead of at its next timeout.
        self._wake()  # type: ignore[attr-defined]
        return self._stop_outcome()  # type: ignore[attr-defined]

    async def _integrity_window(self, active: Intervention) -> str:
        """The clarification window; returns how it ended: reply, silence, max, stop, departed, pause."""
        clock = self._clock  # type: ignore[attr-defined]
        opened = clock()
        base = opened  # silence is counted from here (the line's end, or the neutral answer's)
        hard_end = opened + WINDOW_MAX_SECONDS
        seen = 0
        reply_at: float | None = None
        answered = False  # a reply that counts was held (the window may end on it)
        routine = active.ask.rule in ROUTINE_CHECK_RULES
        ended = "max"
        while True:
            interrupted = self._integrity_interrupted()
            if interrupted is not None:
                ended = interrupted
                break
            while seen < len(active.replies):
                _index, text, at = active.replies[seen]
                seen += 1
                if not active.neutral_used and is_question_back(text):
                    # The one answer to a question back; whatever follows it gets none, and the
                    # window closes on the same rule as for any reply.
                    active.neutral_used = True
                    self._integrity_log.info(
                        "unknown_event", error_type="r1_meet_integrity_neutral",
                        error_category=active.ask.rule,
                    )
                    await self._integrity_say(NEUTRAL_ANSWER_LINE, "L-INT-NEUTRAL", "neutral")
                    base = clock()
                    answered, reply_at = False, None
                    continue
                if routine and not answered and not active.neutral_used and is_routine_hold(text):
                    base = max(base, at)  # "Okay." first: the name usually follows the head turn
                    continue
                answered = True
                reply_at = at
            now = clock()
            in_progress = self._integrity_turn_in_progress(now)
            quiet_from = max(base, self._integrity_quiet_since(), reply_at or float("-inf"))
            waits: list[float] = []
            if not in_progress:
                if answered and reply_at is not None:
                    if now - quiet_from >= WINDOW_REPLY_SILENCE_SECONDS - _EPS:
                        ended = "reply"
                        break
                    waits.append(quiet_from + WINDOW_REPLY_SILENCE_SECONDS - now)
                elif not answered:
                    if now - quiet_from >= WINDOW_NO_REPLY_SECONDS - _EPS:
                        ended = "silence"
                        break
                    waits.append(quiet_from + WINDOW_NO_REPLY_SECONDS - now)
                if now >= hard_end - _EPS:
                    ended = "max"
                    break
                waits.append(hard_end - now)
            else:
                if now >= hard_end + WINDOW_TURN_GRACE_SECONDS - _EPS:
                    ended = "max"
                    break
                waits.append(hard_end + WINDOW_TURN_GRACE_SECONDS - now)
            await self._integrity_sleep(min(waits))
        self._integrity_log.info(
            "unknown_event", error_type="r1_meet_integrity_window", error_category=ended,
            option_count=len(active.replies), duration_sec=round(max(0.0, clock() - opened), 1),
        )
        return ended

    async def _integrity_resume(self, active: Intervention, phase: R1Phase) -> None:
        """"Thank you." if they replied, then the question she was on, in its own voice."""
        if active.replies and self._integrity_interrupted() is None:
            await self._integrity_say(THANKS_LINE, "L-INT-THANKS", "thanks")
        if self._integrity_interrupted() is not None:
            return
        repeat = self._media_repeat(phase)  # type: ignore[attr-defined]
        if repeat is not None:
            await self._integrity_say(repeat[0], "L-INT-REPEAT", None, voice=repeat[1])

    def _integrity_credit(self, phase: R1Phase, r_before: float | None, loop_span: float) -> None:
        """The fairest pacing: the mock call's R and the transition's wait for "ready" do not count
        the intervention (S runs on, as in an aside)."""
        machine = self.machine  # type: ignore[attr-defined]
        if machine.phase is not phase:
            return
        if phase is R1Phase.TRANSITION and loop_span > 0:
            self._transition_paused_seconds += loop_span  # type: ignore[attr-defined]
        if (
            phase is R1Phase.ROLEPLAY
            and r_before is not None
            and getattr(machine, "_roleplay_paused_at", None) is None
            and getattr(machine, "_roleplay_ended", None) is None
        ):
            span = machine.roleplay_elapsed - r_before
            if span > 0:
                machine._roleplay_pause_total += span

    # ----------------------------------------------------------------- resolution and the report

    def _integrity_resolve(self, ask: Ask, outcome: str) -> None:
        state = self._integrity
        if state is None:
            return
        if state.pending.get(ask.rule) is ask:
            del state.pending[ask.rule]
        state.resolved.add(ask.flag8)
        self._integrity_report(ask, outcome)

    def _integrity_session_id(self) -> str | None:
        room = getattr(getattr(self, "ctx", None), "room", None)
        return session_id_of_room(getattr(room, "name", None))

    def _integrity_body(self, ask: Ask, outcome: str, active: Intervention | None = None) -> dict[str, Any]:
        spoken = outcome == SPOKEN and active is not None
        return {
            "session_id": self._integrity_session_id(),
            "rule_id": ask.rule,
            "flag8": ask.flag8,
            "outcome": outcome,
            "line_turn_index": active.line_index if spoken else None,
            "reply_turn_indexes": active.reply_indexes() if spoken else [],
            "asked_at": iso_ms(ask.asked_wall),
            "spoken_at": iso_ms(active.spoken_wall) if spoken else None,
            "neutral_answer_used": bool(spoken and active.neutral_used),
        }

    def _integrity_report(self, ask: Ask, outcome: str, active: Intervention | None = None) -> None:
        """Log the outcome (closed words) and post it in the background; never waits."""
        self._integrity_log.info(
            "unknown_event", error_type="r1_meet_integrity_resolved",
            error_category=f"{ask.rule}:{outcome}",
        )
        body = self._integrity_body(ask, outcome, active)
        if body["session_id"] is None:
            self._integrity_log.warn(
                "unknown_event", error_type="r1_meet_integrity_post_failed", error_category="no_session"
            )
            return
        task = asyncio.ensure_future(self._integrity_deliver(body))
        self._integrity_posts.add(task)
        task.add_done_callback(self._integrity_posts.discard)

    async def _integrity_deliver(self, body: Mapping[str, Any]) -> None:
        """At most ``POST_ATTEMPTS`` tries; 429, 5xx and transport failures are retried."""
        word, status = "network", None
        for attempt in range(POST_ATTEMPTS):
            try:
                status, word = await self._integrity_poster(body)
            except Exception:  # noqa: BLE001 - a report never reaches the interview
                status, word = None, "network"
            if status == 200:
                self._integrity_log.info(
                    "unknown_event", error_type="r1_meet_integrity_reported",
                    error_category=str(body.get("outcome")), option_count=attempt + 1,
                )
                return
            if not _retryable(status, word) or attempt + 1 >= POST_ATTEMPTS:
                break
            delays = self._integrity_retry_delays
            await asyncio.sleep(delays[min(attempt, len(delays) - 1)] if delays else 0.0)
        if status is not None and word == "status":
            word = "retry_exhausted" if _retryable(status, word) else "rejected"
        elif status is None and word not in ("no_secret", "bad_url", "timeout"):
            word = "network"
        fields: dict[str, Any] = {"error_category": word}
        if status is not None:
            fields["http_status"] = status
        self._integrity_log.warn("unknown_event", error_type="r1_meet_integrity_post_failed", **fields)

    def _integrity_close(self) -> None:
        """From ``_begin_exit``: an ask still waiting can no longer be said (the interview is closing)."""
        state = self._integrity
        if state is None:
            return
        for ask in list(state.pending.values()):
            self._integrity_resolve(ask, PHASE_BLOCKED)
