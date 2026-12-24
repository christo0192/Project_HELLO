"""M014 PR-B: per-question minimum endpointing for the phone screening phase.

The bot waits for two kinds of answer. An OPEN one ("tell me about ...", "what /
how / when ...") is where a candidate pauses to think, so the SDK should wait a
little longer before it starts the reply: the SDK's reply-start silence gate is
``min_delay / 2`` of quiet, capped in practice by the deployed Silero VAD, which
ends speech after 0.25 s of silence (so the gate moves from 0.15 s to about
0.25 s; a longer gate needs a longer VAD ``min_silence_duration``, an owner
decision outside this module). A SHORT one (yes/no, name confirmation, callback,
closing) keeps the static minimum.

``PhoneEndpointingPhase`` notes that a generated reply was created, and applies
the minimum for the answer THAT reply asks for once the reply is PLAYING (the
SDK is still deciding when to START the reply, using the minimum of the answer it
follows, so the change must not land earlier). The class is read from the reply
snapshot at that moment (every reply path sets it; with preemptive generation the
reply is created before the turn is authorized, so reading at creation would lag
one question). The deferral is bound to the speech handle: a different line
(a ``say()``) that plays first does not consume it. An unknown phase keeps the
current class. It applies a value only on a class change, only while the
screening phase is active, and a failure is logged and swallowed. Identity,
pickup and consent turns are never touched (``active`` is False until the
screening phase is armed).

Known trade-off (owner-accepted, simplest rule): the class switches when the NEXT
reply starts playing. If that reply is a yes/no question and the candidate keeps
talking over it, the continuation runs at the static minimum again, not the open
one. Dropping back only after the yes/no line finished playing would need
playout-end tracking; deliberately not done here.

No hold, no carry, no yield: this module never delays or drops a reply.
Content-free logging: a class, a duration and a bounded phase identifier only.
"""

from __future__ import annotations

import math
import re
from typing import Any, Callable, Optional

ERROR_TYPE_PHASE = "phone_endpointing_phase"

OPEN = "open"
SHORT = "short"

#: Reply phases whose next answer is open-ended. Every other NAMED phase (name
#: confirm, callback, withdrawal/revocation confirm, opt-out, end, closing,
#: close_scheduled, drop_or_timeout, exception, teardown) is a short answer and
#: keeps the static minimum. A reply with NO phase (None) keeps the current
#: class (see `PhoneEndpointingPhase.reply_playing`). ``wind_down`` ("any
#: questions?") is deliberately OPEN: the candidate may ask a real question, and
#: a bare "no" costs at most the open minimum.
OPEN_PHASES = frozenset({
    "screening",
    "resume_conflict",
    "wind_down",
    "candidate_qna",
    "patience",
    "post_interrupt_ack",
    # M061 (PHONE_CANDIDATE_QNA_HOLD): after the check line ("anything else
    # you'd like to ask, or ...?") or the invitation ("what would you like to
    # know?") the candidate may ask a real question; like ``wind_down``, a
    # bare "okay" costs at most the open minimum. One literal serves both.
    "candidate_qna_hold",
})

# Open markers include the action verbs of a polite request ("Could you
# introduce yourself and summarize your current work?" is the production Q1),
# so "could/can you <action>" is not read as a yes/no question.
_OPEN_MARKERS_RE = re.compile(
    r"\b(what|how|why|which|where|when|who|tell me|walk me|describe|explain|"
    r"share|talk me|take me through|introduce|summari[sz]e|give|list|"
    r"elaborate|talk about|outline|run me through|brief|provide|detail|"
    r"discuss|go over|go through|walk through|walk us|take us through|expand|"
    r"break down|example|recall|highlight|mention|compare|speak about)\b"
)
# A yes/no clause starts the text, or a clause after a sentence/clause break
# (optionally led by and/or/so), with an auxiliary + a pronoun subject. So
# "Great. Do you have a laptop?" is a yes/no question.
_YES_NO_CLAUSE_RE = re.compile(
    r"(^|[.?!:,;]\s*(and|or|so)?\s*)"
    r"(are|is|do|does|did|have|has|can|could|would|will|were|was|should|may)"
    r"\s+(you|we|there|it|that|this|your|the|a|an|my|our|their)\b"
)


def is_yes_no_question(text: Any) -> bool:
    """True when ``text`` reads as a closed yes/no question."""
    if not isinstance(text, str):
        return False
    normalised = " ".join(text.lower().split())
    if not normalised:
        return False
    if _OPEN_MARKERS_RE.search(normalised):
        return False
    return bool(_YES_NO_CLAUSE_RE.search(normalised))


def classify_answer_endpointing(phase: Any, objective: Any) -> str:
    """``"open"`` or ``"short"``: what kind of answer the bot is waiting for."""
    if phase not in OPEN_PHASES:
        return SHORT
    if phase == "screening" and is_yes_no_question(objective):
        return SHORT
    return OPEN


def _safe_phase(phase: Any) -> str:
    if isinstance(phase, str) and re.fullmatch(r"[a-zA-Z0-9_]{1,64}", phase):
        return phase
    return "unknown"


class PhoneEndpointingPhase:
    """Applies the per-question minimum endpointing delay. Never raises."""

    def __init__(
        self,
        *,
        active: Callable[[], bool],
        open_min_sec: Callable[[], float],
        short_min_sec: Callable[[], float],
        log: Optional[Callable[..., Any]] = None,
        apply_min: Optional[Callable[[float], Any]] = None,
    ) -> None:
        self._active = active
        self._open_min = open_min_sec
        self._short_min = short_min_sec
        self._log = log
        self._phase_apply = apply_min
        self._min_class = SHORT
        self._applied_min: Optional[float] = None
        self._pending: Optional[tuple[Any, Callable[[float], Any]]] = None
        self._floor: Any = None

    def set_floor(self, floor: Any) -> None:
        """M036 S01 (lane G): route applied minimums through ``floor``
        (a ``HeldBankFloor``), so a raised floor is never undercut; None
        restores the direct setter."""
        self._floor = floor
        if floor is not None and self._applied_min is not None:
            floor.seed_base(self._applied_min)

    def _is_active(self) -> bool:
        try:
            return bool(self._active())
        except Exception:  # noqa: BLE001
            return False

    def _emit(self, category: str, **extra: Any) -> None:
        if self._log is None:
            return
        try:
            self._log(
                "unknown_event", error_type=ERROR_TYPE_PHASE,
                error_category=category, **extra)
        except Exception:  # noqa: BLE001 — logging never breaks a call
            pass

    def set_phase_apply(self, apply_min: Optional[Callable[[float], Any]]) -> None:
        """The live minimum setter ``note_spoken_question`` uses (the first
        planned question is a ``say()`` line, so no ``speech_created`` carries
        one for it)."""
        self._phase_apply = apply_min

    def on_speech_created(
        self,
        *,
        source: Any,
        handle: Any,
        apply_min: Optional[Callable[[float], Any]],
    ) -> None:
        """Note that a generated reply was created; the minimum for its answer is
        applied when THAT reply plays (see ``reply_playing``). Generated replies
        only (``say`` lines keep the current class) and only while the screening
        phase is active. Nothing is applied here. Never raises."""
        try:
            if apply_min is None or source != "generate_reply":
                return
            if not self._is_active():
                return
            self._pending = (handle, apply_min)
        except Exception:  # noqa: BLE001
            pass

    def note_spoken_question(self, *, phase: Any, objective: Any) -> None:
        """A planned question was just SPOKEN through ``say()`` (the first one):
        apply the class of the answer it asks for now. Never raises."""
        try:
            apply_min = self._phase_apply
            if apply_min is None or not self._is_active():
                return
            self._apply_class(
                classify_answer_endpointing(phase, objective), phase, apply_min)
        except Exception:  # noqa: BLE001
            pass

    def reply_playing(
        self, *, playing_handle: Any = None, phase: Any = None, objective: Any = None,
    ) -> None:
        """A reply started PLAYING (``agent_state_changed`` -> ``speaking``):
        apply the minimum for the answer it asks for, read from the reply
        snapshot's ``phase`` / ``objective`` NOW (only when the class changes).

        ``playing_handle`` is the speech now playing. When it is known and is not
        the generated reply noted by ``on_speech_created`` (a ``say()`` line, a
        watchdog recovery line), the deferral is kept for that reply, or dropped
        when that reply has already finished without playing. A reply with no
        phase keeps the current class. Never raises."""
        try:
            pending = self._pending
            if pending is None:
                return
            handle, apply_min = pending
            if (
                handle is not None and playing_handle is not None
                and playing_handle is not handle
            ):
                if self._handle_done(handle):
                    self._pending = None
                return
            self._pending = None
            if not self._is_active():
                return
            if not isinstance(phase, str) or not phase.strip():
                return
            self._apply_class(
                classify_answer_endpointing(phase, objective), phase, apply_min)
        except Exception:  # noqa: BLE001
            pass

    @staticmethod
    def _handle_done(handle: Any) -> bool:
        try:
            done = getattr(handle, "done", None)
            return bool(done()) if callable(done) else False
        except Exception:  # noqa: BLE001
            return False

    def _apply_class(
        self, wanted: str, phase: Any, apply_min: Callable[[float], Any],
    ) -> None:
        try:
            if wanted == self._min_class:
                return
            value = float(self._open_min() if wanted == OPEN else self._short_min())
            if not math.isfinite(value):
                raise ValueError("non-finite minimum")
            previous = (
                self._applied_min if self._applied_min is not None
                else float(self._short_min())
            )
            if value != previous:
                if self._floor is not None:  # M036 S01 (lane G)
                    self._floor.apply_base(value)
                else:
                    apply_min(value)
            self._min_class = wanted
            self._applied_min = value
            self._emit(wanted, duration_sec=round(value, 3), phase=_safe_phase(phase))
        except Exception:  # noqa: BLE001 — logged, never into the SDK handler
            self._emit("apply_failed", phase=_safe_phase(phase))


# ── M036 S01 (lane G): the held-bank endpointing floor ─────────────────────
#
# LiveKit 1.6.4 BANKS a final the word floor refuses (`min_interruption_words`,
# `phone.phone_min_interruption_words`): it stays in the SDK's transcript buffer
# until the next commit. When the candidate then speaks again, the SDK's
# end-of-turn task runs at the END of that speech on the bank alone (the buffer
# is non-empty) and, at the fixed-local minimum (0.3-0.8 s), commits BEFORE the
# new speech's own STT final lands (Saaras: about 0.75-1.1 s after speech end).
# The bank is committed as the turn; the new final arrives a moment later and,
# with the reply to the bank already in flight, is banked in turn. Every
# following commit is then one utterance late. Rig evidence 2026-11-29 (bundle
# d163b373): constant_backchannels committed the backchannel "Yes, okay." as the
# role answer and "Mm-hmm." as the notice answer ("30 days." lost);
# pause_then_resume re-asked the notice question 12 times on lagged "30 days."
# turns and never reached the goodbye.
#
# The floor: once a final has gone uncommitted for HELD_CHECK_SEC while either
# (a) a final since the last commit was said over a live bot speech (the only
# state in which the SDK banks one), or (b) the candidate is still speaking (a
# mid-utterance final: the tail's own final is still due; rig long_monologue,
# "I scheduled shifts." final at 26.7 s was committed alone at the first pause
# at 58.8 s, before the 59.2 s final, and the rest of the role answer was filed
# under notice), the minimum endpointing delay is raised to FLOOR_SEC (never
# above the max), so the next end-of-turn waits for that speech's own final. A
# final with no bot speech and the candidate quiet is only an end-of-turn wait
# (no later final is due): it never raises the floor (review lane G, finding
# 8). That
# final re-runs the SDK's end-of-turn on bank + final (it cancels the pending
# task); the floor is dropped at that final (candidate not speaking) or at the
# next commit, whichever is first. It never drops, edits, holds or commits words
# itself and it never delays a turn with no bank. The bank is not cleared: see
# `phone.py` "THE REFUSED-BARGE-IN BANK" for why dropping it is wrong.
#
# The commit that carries a held bank keeps the BANK's speech-start anchor, so
# it reads as speech said before the latest line even when the newest words
# came after it (rig drop_reconnect: "30 days. 30 days." re-asked twice). The
# floor therefore also notes the newest local speech onset, and ``on_turn``
# returns it for a turn that carried a held bank: the coordinator decides the
# overlap from it (agent.py ``overlap_bank_floor_newest_speech``).

HELD_CHECK_SEC = 0.6
HELD_FLOOR_SEC = 1.5
ERROR_TYPE_BANK_FLOOR = "phone_m036_bank_floor"


class HeldBankFloor:
    """Raises the minimum endpointing delay while a refused final is banked.

    ``apply_min`` is the live minimum setter. ``base_min`` gives the minimum the
    session would use without the floor (the per-question class wraps
    ``apply_base`` so its value is kept and re-applied when the floor drops).
    ``max_delay`` bounds the floor. ``active`` is the screening-phase predicate.
    ``speaking`` is the local VAD latch. ``bot_speaking`` is True while the bot
    has a live speech (the SDK's bank condition). ``call_later(delay, fn)``
    schedules the held check (the loop's own ``call_later``). Never raises.
    """

    def __init__(
        self,
        *,
        apply_min: Callable[[float], Any],
        base_min: Callable[[], float],
        max_delay: Callable[[], float],
        active: Callable[[], bool],
        speaking: Callable[[], bool],
        call_later: Callable[[float, Callable[[], Any]], Any],
        bot_speaking: Callable[[], bool],
        log: Optional[Callable[..., Any]] = None,
        floor_sec: float = HELD_FLOOR_SEC,
        check_sec: float = HELD_CHECK_SEC,
    ) -> None:
        self._apply = apply_min
        self._base_min = base_min
        self._max_delay = max_delay
        self._active = active
        self._speaking = speaking
        self._bot_speaking = bot_speaking
        self._call_later = call_later
        self._log = log
        self._floor_sec = float(floor_sec)
        self._check_sec = float(check_sec)
        self._base: Optional[float] = None
        self._raised: Optional[float] = None
        self._final_seq = 0
        self._turn_seq = 0
        self._timer: Any = None
        # A final said over a live bot speech since the last commit (a bank
        # candidate), the floor raised since the last commit, and the newest
        # local speech onset (wall ms).
        self._bank_since_turn = False
        self._held_since_turn = False
        self._newest_onset_ms: Optional[int] = None
        self.counts: dict[str, int] = {}

    # -- helpers ----------------------------------------------------------
    def _count(self, name: str) -> None:
        self.counts[name] = self.counts.get(name, 0) + 1

    def _emit(self, category: str, **extra: Any) -> None:
        self._count(category)
        if self._log is None:
            return
        try:
            self._log(
                "unknown_event", error_type=ERROR_TYPE_BANK_FLOOR,
                error_category=category, **extra)
        except Exception:  # noqa: BLE001 - logging never breaks a call
            pass

    def _flag(self, fn: Callable[[], Any]) -> bool:
        try:
            return bool(fn())
        except Exception:  # noqa: BLE001
            return False

    def _base_value(self) -> float:
        if self._base is not None:
            return self._base
        try:
            return float(self._base_min())
        except Exception:  # noqa: BLE001
            return 0.0

    @property
    def raised(self) -> bool:
        return self._raised is not None

    # -- the per-question class goes through here ---------------------------
    def seed_base(self, value: float) -> None:
        """The minimum already in force when the floor is installed."""
        self._base = float(value)

    def apply_base(self, value: float) -> None:
        """The per-question minimum: kept, and applied unless the floor is up."""
        self._base = float(value)
        if self._raised is not None and self._raised >= self._base:
            return  # the floor stays; this value returns when it drops
        if self._raised is not None:
            self._raised = None  # a larger class minimum supersedes the floor
        self._apply(self._base)

    # -- events -----------------------------------------------------------
    def note_speech_start(self, onset_ms: Any) -> None:
        """The local VAD reported the candidate started speaking (wall ms)."""
        try:
            if isinstance(onset_ms, bool):
                return
            value = int(onset_ms)
            if value > 0:
                self._newest_onset_ms = value
        except Exception:  # noqa: BLE001
            pass

    def on_final(self) -> None:
        """A non-empty STT final arrived (before the SDK appends it)."""
        try:
            self._final_seq += 1
            if self._flag(self._bot_speaking):
                self._bank_since_turn = True  # the SDK may bank this one
            if self._raised is not None and not self._flag(self._speaking):
                # The banked speech's own final: the SDK re-runs end-of-turn
                # on bank + final right after this hook, at the normal minimum.
                self._drop("dropped_on_final")
            seq, turns = self._final_seq, self._turn_seq
            if self._timer is not None:
                try:
                    self._timer.cancel()
                except Exception:  # noqa: BLE001
                    pass
            self._timer = self._call_later(
                self._check_sec, lambda: self._check(seq, turns))
        except Exception:  # noqa: BLE001
            pass

    def on_turn(self) -> Optional[int]:
        """The SDK committed a candidate turn (the bank, if any, went with it).

        Returns the newest local speech onset (wall ms) when this turn carried
        a bank the floor held, else None. That commit keeps the bank's older
        speech-start anchor; the onset says when the newest words began.
        """
        held_onset: Optional[int] = None
        try:
            self._turn_seq += 1
            if self._held_since_turn and self._bank_since_turn:
                # Only a held BANK: a floor raised for a mid-utterance final
                # alone keeps the SDK's anchor (that speech may truly have
                # begun before the line).
                held_onset = self._newest_onset_ms
            self._held_since_turn = False
            self._bank_since_turn = False
            if self._timer is not None:
                try:
                    self._timer.cancel()
                except Exception:  # noqa: BLE001
                    pass
                self._timer = None
            if self._raised is not None:
                self._drop("dropped_on_turn")
        except Exception:  # noqa: BLE001
            pass
        return held_onset

    def close(self) -> None:
        """Leg end: no timer survives and a raised floor is dropped."""
        if self._timer is not None:
            try:
                self._timer.cancel()
            except Exception:  # noqa: BLE001
                pass
            self._timer = None
        if self._raised is not None:
            self._drop("dropped_on_close")

    # -- internals ----------------------------------------------------------
    def _check(self, seq: int, turns: int) -> None:
        try:
            self._timer = None
            if turns != self._turn_seq or self._raised is not None:
                return  # committed meanwhile (nothing banked) or already up
            if not (self._bank_since_turn or self._flag(self._speaking)):
                # No final over a live bot speech (no bank) and the candidate
                # is quiet: the turn is only waiting on end-of-turn, and no
                # later final is due. Nothing to wait for.
                return
            if not self._flag(self._active):
                return
            try:
                ceiling = float(self._max_delay())
            except Exception:  # noqa: BLE001
                ceiling = self._floor_sec
            value = min(self._floor_sec, ceiling)
            if not math.isfinite(value) or value <= self._base_value():
                return
            self._apply(value)
            self._raised = value
            self._held_since_turn = True
            self._emit("raised", duration_sec=round(value, 3))
        except Exception:  # noqa: BLE001
            self._emit("apply_failed")

    def _drop(self, category: str) -> None:
        self._raised = None
        try:
            self._apply(self._base_value())
            self._emit(category)
        except Exception:  # noqa: BLE001
            self._emit("apply_failed")
