"""M036 S04: exact-handle cancellation of a stale reply before any output.

Behind ``PHONE_STALE_REPLY_CANCEL`` and the M036 master ``PHONE_M036_BUNDLE``
(both default OFF; master OFF always wins). It also needs S01's credit guard,
S02's recovery owner and the active continuation router: without any of them
it stays inert and says why, once, content-free. Inert or OFF, nothing here
changes what the candidate hears.

The failure it fixes: the candidate pauses mid-answer, the turn commits, a
reply ("Got it. So what is your notice period?") is generated for the first
half, and the candidate goes on talking. On livekit-agents 1.6.4 the SDK only
cancels that reply when the continuation's turn COMMITS (``_user_turn_
completed_task`` interrupts the current speech before the hook), which is the
end-of-turn delay (0.8-2.0 s on an open answer) after the continuation's STT
final. Its own word floor cannot act earlier: ``on_final_transcript`` runs
``_interrupt_by_audio_activity`` BEFORE the new final is appended to
``current_transcript``. A reply whose first TTS frame lands in that gap plays
into the candidate's pause and is cut a moment later.

When ON, one cancellation candidate is held per fresh resumption:

* It opens on a VAD start that arrives after the reply was armed, while that
  reply has released no TTS frame and the line is not speaking.
* It is abandoned on an early VAD end (< 0.8 s of sustained speech), on the
  reply's first TTS frame or output, or when a newer reply is armed.
* It acts only when the resumption has carried >= 0.8 s of sustained local VAD
  AND >= 3 newly observed words in STT FINALS (acknowledgement, filler and
  yes/no tokens do not count, nor does a final that repeats the previous
  answer). Interim transcripts never count: the Sarvam stream on 1.6.4 emits
  finals only, and an unstable interim must never cancel a reply.
* Immediately before ``handle.interrupt(force=False)`` it re-checks,
  synchronously, the exact handle, generation, leg, phase, output state, the
  per-exchange cap and the flags. A protected line (gate, consent, identity,
  callback, withdrawal, name confirmation, Q&A, closing) is never cancelled;
  neither is a non-interruptible handle or a ``say()`` line.
* At most two pre-output cancellations per logical exchange, shared with S02's
  counter, and S04 never spends the LAST shared slot: that one stays reserved
  for S02's recovery of a later stalled or empty reply in the same exchange
  (``recovery_reserve``), so an S04 cancellation can never leave S02 at its cap
  with nothing to say. Refused, nothing is cancelled: the SDK's own rules apply
  and the candidate's words take the normal path.

A cancelled reply is marked ``superseded_before_output``. Its late frames are
rejected (``frame_vetoed``) until the exact handle completes or S02 takes the
output over; the veto matches the exact cancelled handle's own speech stream
(the SDK's speech-handle context), so a ``say()`` line created under the same
generation is never silenced. The continuation turn is routed to the exchange
the cancelled reply belonged to (same logical exchange; the credit guard's
nothing-played path keeps the words and the still-owed key). Until that turn
arrives the first-audio watchdog keeps ownership, restarted so it is due 4.0 s
after the resumption's own VAD end (never less than the 1.5 s quiet grace from
the cancellation): when it fires, S02 adopts the cancelled handle (never
re-cancelled, never re-counted, its drain observed).

Everything logged is a fixed identifier or a number on the logger allowlist
(``error_type``, ``error_category``, ``rejection_reason``, ``phase``,
``duration_sec``, ``option_count``). No text, names or identifiers leave.
Pure stdlib; the coordinator injects every clock, callable and handle.
"""

from __future__ import annotations

import asyncio
import inspect
import itertools
import os
import re
from typing import Any, Callable


def stale_reply_cancel_enabled() -> bool:
    """S04 is phone-only and dark unless both literal switches are ON."""
    master_on = (os.getenv("PHONE_M036_BUNDLE") or "").strip().lower() == "on"
    child_on = (os.getenv("PHONE_STALE_REPLY_CANCEL") or "").strip().lower() == "on"
    return master_on and child_on


#: Sustained local VAD the resumption needs (the phone interruption duration).
MIN_SUSTAINED_SEC = 0.8
#: Newly observed words the resumption needs (the phone interruption floor).
MIN_NEW_WORDS = 3
#: Pre-output cancellations per logical exchange, shared with S02.
MAX_PRE_OUTPUT_CANCELS = 2
#: Shared slots S04 never spends: kept for S02's recovery of a later reply.
RECOVERY_RESERVE = 1
#: S02's recovery budget after the latest trustworthy speech end, and its quiet
#: grace (equal to ``phone_recovery.ACTION_BUDGET_SEC`` / ``QUIET_GRACE_SEC``).
ACTION_BUDGET_SEC = 4.0
QUIET_GRACE_SEC = 1.5
#: What a cancelled reply is marked.
SUPERSEDED = "superseded_before_output"

LOG_TYPE = "phone_m036_stale_cancel"

#: Tokens that never count as newly observed words: acknowledgements,
#: fillers and bare yes/no. "Yes yes yes", "hmm hmm hmm" or "Correct. Yeah.
#: Yeah" therefore never cancel anything; neither does a short real answer.
BACKCHANNEL_TOKENS = frozenset({
    "um", "umm", "uh", "uhh", "uhm", "hmm", "hmmm", "hm", "mm", "mmm", "mhm",
    "ah", "aha", "oh", "er", "erm", "eh", "yes", "yeah", "yep", "ya", "yah",
    "yup", "no", "nope", "nah", "ok", "okay", "right", "sure", "correct",
    "fine", "alright", "haan", "han", "ha", "haa", "achha", "acha", "accha",
    "ji", "hello", "hi",
})

#: Every named reason a candidate is abandoned or a cancellation refused.
REASONS = frozenset({
    "flag_off", "retired", "no_reply", "stale_generation", "no_handle",
    "handle_changed", "frame_released", "output_started", "non_interruptible",
    "already_stopped", "gate", "protected_phase", "closing", "qna", "callback",
    "withdrawal", "end_requested", "no_continuation_target", "recovery_owns",
    "cancel_cap", "interrupt_refused", "early_end", "first_output", "superseded",
    "untracked_speech", "recovery_reserve",
})

_WORD_RE = re.compile(r"[a-z0-9']+")
_LEGS = itertools.count(1)


def new_word_count(text: Any) -> int:
    """Content words in ``text``: tokens outside ``BACKCHANNEL_TOKENS``."""
    if not isinstance(text, str):
        return 0
    return sum(1 for token in _WORD_RE.findall(text.casefold())
               if token.strip("'") and token not in BACKCHANNEL_TOKENS)


def inert_reason(*, credit_guard: bool, recovery: bool, router_active: bool) -> str | None:
    """Why an ON flag must still stay inert (prerequisites), or None."""
    if not credit_guard:
        return "requires_credit_guard"
    if not recovery:
        return "requires_recovery_owner"
    if not router_active:
        return "requires_continuation_router"
    return None


def restart_deadline_sec(candidate: Any, now: float) -> float | None:
    """The restarted first-audio deadline (seconds from ``now``) after a cancel.

    Recovery is due at most ``ACTION_BUDGET_SEC`` after the latest trustworthy
    speech end, which here is the resumption's own VAD end: the remaining
    budget from it, never less than the quiet grace (so the continuation turn
    keeps a moment to commit). None while the resumption is still speaking:
    the normal full deadline applies and S02 waits for real quiet itself.
    """
    ended = getattr(candidate, "ended_mono", None)
    if not getattr(candidate, "ended", False) or not isinstance(ended, (int, float)):
        return None
    remaining = ACTION_BUDGET_SEC - max(0.0, float(now) - float(ended))
    return max(QUIET_GRACE_SEC, min(ACTION_BUDGET_SEC, remaining))


class Reply:
    """The record of one tracked reply (one armed generation)."""

    __slots__ = (
        "generation", "exchange", "revision", "leg", "handle", "handle_id",
        "armed_mono", "first_frame_mono", "cancel_reason", "cancelled_mono",
        "untracked", "consumed", "released_to_recovery",
    )

    def __init__(self, generation: int, exchange: int, revision: int, leg: int,
                 armed_mono: float) -> None:
        self.generation = generation
        self.exchange = exchange
        self.revision = revision
        self.leg = leg
        self.handle: Any = None
        self.handle_id: int | None = None
        self.armed_mono = armed_mono
        self.first_frame_mono: float | None = None
        self.cancel_reason: str | None = None
        self.cancelled_mono: float | None = None
        self.untracked: str | None = None
        self.consumed = False
        self.released_to_recovery = False


class Candidate:
    """One held resumption (fresh VAD start after the reply was armed)."""

    __slots__ = ("generation", "start_mono", "sustained", "final_words",
                 "ended", "ended_mono")

    def __init__(self, generation: int, start_mono: float, sustained: float) -> None:
        self.generation = generation
        self.start_mono = start_mono
        self.sustained = sustained
        self.final_words = 0
        self.ended = False
        #: The resumption's latest qualifying VAD end (None while speaking).
        self.ended_mono: float | None = None

    @property
    def words(self) -> int:
        return self.final_words


def _handle_done(handle: Any) -> bool:
    done = getattr(handle, "done", None)
    if callable(done):
        try:
            return bool(done())
        except Exception:  # noqa: BLE001
            return False
    return False


def _duration(event: Any) -> float:
    try:
        return max(0.0, float(getattr(event, "speech_duration", 0.0) or 0.0))
    except (TypeError, ValueError):
        return 0.0


class StaleReplyCanceller:
    """Single S04 owner of pre-output stale-reply cancellation on one leg."""

    def __init__(
        self, *, clock: Callable[[], float], log: Callable[..., None], recovery: Any,
        current_generation: Callable[[], int], current_handle: Callable[[], Any],
        output_started: Callable[[], bool], blocked: Callable[[], str | None],
        previous_answer: Callable[[], str], flags_on: Callable[[], bool],
        on_cancelled: Callable[[int, float | None], Any] | None = None,
        stream_speech: Callable[[], Any] | None = None,
    ) -> None:
        self._clock = clock
        self._log = log
        self._recovery = recovery
        self._current_generation = current_generation
        self._current_handle = current_handle
        self._output_started = output_started
        self._blocked = blocked
        self._previous_answer = previous_answer
        self._flags_on = flags_on
        self._on_cancelled = on_cancelled
        self._stream_speech = stream_speech
        self._tasks: set[asyncio.Future] = set()
        self.leg = next(_LEGS)
        self.retired = False
        self.reply: Reply | None = None
        self.candidate: Candidate | None = None
        #: id(handle) -> the cancelled reply's record (exact-handle identity).
        self.superseded: dict[int, Reply] = {}
        self.cancellations: list[Reply] = []
        self.counters: dict[str, int] = {}

    # ── bookkeeping ────────────────────────────────────────────────────────
    def count(self, name: str) -> None:
        self.counters[name] = self.counters.get(name, 0) + 1

    def _emit(self, category: str, *, level: str = "info", reason: str | None = None,
              duration: float | None = None, count: int | None = None,
              phase: str | None = None) -> None:
        fields: dict[str, Any] = {"error_type": LOG_TYPE, "error_category": category}
        if reason is not None:
            fields["rejection_reason"] = reason if reason in REASONS else "unlisted"
        if phase is not None:
            fields["phase"] = phase
        if duration is not None:
            fields["duration_sec"] = round(max(0.0, float(duration)), 3)
        if count is not None:
            fields["option_count"] = int(count)
        try:
            self._log(level, **fields)
        except Exception:  # noqa: BLE001 - logging never breaks the call
            pass

    def _stale_event(self) -> bool:
        if self.retired:
            self.count("stale_event_rejected")
            return True
        return False

    def _abandon(self, reason: str) -> None:
        candidate = self.candidate
        if candidate is None:
            return
        self.candidate = None
        self.count(f"abandoned_{reason}")
        self._emit("candidate_abandoned", reason=reason,
                   duration=self._clock() - candidate.start_mono, count=candidate.words)

    # ── reply lifecycle ────────────────────────────────────────────────────
    def on_armed(self, generation: int, *, rearm: bool, exchange: int, revision: int) -> None:
        """The coordinator armed (or re-armed) the watchdog for ``generation``."""
        if self._stale_event():
            return
        reply = self.reply
        if rearm and reply is not None and reply.generation == generation:
            return  # same reply in flight: its record and candidate stand
        if self.candidate is not None:
            self._abandon("superseded")
        self.reply = Reply(generation, exchange, revision, self.leg, self._clock())

    def on_speech_created(self, event: Any) -> None:
        """Bind the first GENERATED speech of the armed generation, exactly."""
        if self._stale_event():
            return
        reply = self.reply
        if reply is None or reply.handle is not None or reply.untracked is not None:
            return
        handle = getattr(event, "speech_handle", None)
        if handle is None:
            return
        if reply.generation != self._current_generation():
            self.count("stale_event_rejected")
            return
        if getattr(event, "source", None) != "generate_reply":
            # A say() line (fallback, fixed line) is never cancelled here.
            reply.untracked = "untracked_speech"
            self._abandon("untracked_speech")
            return
        reply.handle = handle
        reply.handle_id = id(handle)

    def on_first_frame(self, generation: Any) -> bool:
        """A TTS first frame for ``generation``. True: reject it (superseded)."""
        if self.retired:
            return False
        if self.frame_vetoed(generation):
            self.count("late_frame_rejected")
            self._emit("late_frame_rejected", level="warn")
            return True
        reply = self.reply
        if reply is not None and reply.generation == generation and reply.first_frame_mono is None:
            reply.first_frame_mono = self._clock()
            self._abandon("first_output")
        return False

    def frame_vetoed(self, generation: Any) -> bool:
        """Pure check: is ``generation``'s exact cancelled handle still owed silence?

        ``stream_speech`` (injected by the coordinator) names the handle whose
        SDK speech task is producing the frames. When known, only the exact
        cancelled handle's frames are vetoed, never another line (a nudge, a
        closing retry, a fallback) spoken under the same generation. Without
        it the generation decides (conservative).
        """
        if self.retired or generation is None:
            return False
        speech = None
        if callable(self._stream_speech):
            try:
                speech = self._stream_speech()
            except Exception:  # noqa: BLE001
                speech = None
        for record in self.superseded.values():
            if (
                record.generation == generation
                and not record.released_to_recovery
                and not _handle_done(record.handle)
                and (speech is None or speech is record.handle)
            ):
                return True
        return False

    # ── candidate evidence ─────────────────────────────────────────────────
    def on_vad(self, event_type: Any, event: Any, now: float) -> None:
        if self._stale_event():
            return
        if event_type == "start_of_speech":
            self._on_start(event, now)
        elif event_type == "inference_done":
            candidate = self.candidate
            if candidate is not None and getattr(event, "speaking", None) is True:
                candidate.sustained = max(candidate.sustained, _duration(event))
                self._try_cancel()
        elif event_type == "end_of_speech":
            candidate = self.candidate
            if candidate is None:
                return
            candidate.sustained = max(candidate.sustained, _duration(event))
            if candidate.sustained < MIN_SUSTAINED_SEC:
                self._abandon("early_end")
                return
            candidate.ended = True
            candidate.ended_mono = now
            self._try_cancel()

    def _on_start(self, event: Any, now: float) -> None:
        reply = self.reply
        if (
            reply is None or reply.cancel_reason is not None
            or reply.untracked is not None or reply.first_frame_mono is not None
            or now < reply.armed_mono or self._output_started()
        ):
            return
        candidate = self.candidate
        if (
            candidate is not None and candidate.generation == reply.generation
            and candidate.sustained >= MIN_SUSTAINED_SEC
        ):
            # A further segment of the same qualifying resumption.
            candidate.ended = False
            candidate.ended_mono = None
            return
        self.candidate = Candidate(reply.generation, now, _duration(event))
        self.count("candidate_held")

    def on_transcript(self, text: Any, *, is_final: bool) -> None:
        if self._stale_event():
            return
        candidate = self.candidate
        if candidate is None:
            return
        if not is_final:
            # Interims are not stable evidence (and the 1.6.4 Sarvam stream
            # emits none): only finals may ever cancel a reply.
            self.count("interim_ignored")
            return
        words = new_word_count(text)
        fragment = " ".join(str(text or "").split()).casefold()
        previous = " ".join(str(self._previous_answer() or "").split()).casefold()
        if words and fragment and fragment in previous:
            # A repeat of the previous answer is not new evidence.
            self.count("recycled_words_ignored")
            words = 0
        candidate.final_words += words
        self._try_cancel()

    # ── the decision ───────────────────────────────────────────────────────
    def _recheck(self, reply: Reply | None) -> str | None:
        """Synchronous re-check immediately before ``interrupt(force=False)``."""
        if not self._flags_on():
            return "flag_off"
        if self.retired:
            return "retired"
        if reply is None:
            return "no_reply"
        if reply.leg != self.leg or reply.generation != self._current_generation():
            return "stale_generation"
        handle = reply.handle
        if handle is None:
            return "no_handle"
        if self._current_handle() is not handle or id(handle) != reply.handle_id:
            return "handle_changed"
        if reply.first_frame_mono is not None:
            return "frame_released"
        if self._output_started():
            return "output_started"
        if getattr(handle, "allow_interruptions", None) is not True or not callable(
            getattr(handle, "interrupt", None),
        ):
            return "non_interruptible"
        if getattr(handle, "interrupted", False) or _handle_done(handle):
            return "already_stopped"
        blocked = self._blocked()
        if blocked is not None:
            return blocked
        if getattr(self._recovery, "active", None) is not None:
            return "recovery_owns"
        cancels = getattr(self._recovery, "cancels", None)
        spent = cancels.get(reply.exchange, 0) if isinstance(cancels, dict) else 0
        if spent >= MAX_PRE_OUTPUT_CANCELS:
            return "cancel_cap"
        if spent + 1 > MAX_PRE_OUTPUT_CANCELS - RECOVERY_RESERVE:
            # The last shared slot belongs to S02: spending it here would leave
            # a later stalled or empty reply of this exchange with no recovery.
            return "recovery_reserve"
        return None

    def _try_cancel(self) -> bool:
        candidate = self.candidate
        if candidate is None:
            return False
        if candidate.sustained < MIN_SUSTAINED_SEC or candidate.words < MIN_NEW_WORDS:
            return False  # still accumulating evidence
        reply = self.reply
        reason = self._recheck(reply)
        if reason is not None:
            if reason == "cancel_cap":
                self.count("cap_reached")
                self._emit("cancel_cap_reached", level="warn", count=MAX_PRE_OUTPUT_CANCELS)
            elif reason == "recovery_reserve":
                self.count("reserve_kept")
                self._emit("recovery_reserve_kept", count=RECOVERY_RESERVE)
            self._abandon(reason)
            return False
        assert reply is not None
        handle = reply.handle
        try:
            handle.interrupt(force=False)
        except Exception:  # noqa: BLE001 - refused (non-interruptible) or SDK fault
            self._abandon("interrupt_refused")
            return False
        now = self._clock()
        cancels = self._recovery.cancels
        cancels[reply.exchange] = cancels.get(reply.exchange, 0) + 1
        reply.cancel_reason = SUPERSEDED
        reply.cancelled_mono = now
        self.superseded[id(handle)] = reply
        self.cancellations.append(reply)
        self.candidate = None
        self.count("cancelled")
        self._emit("superseded_before_output", duration=now - candidate.start_mono,
                   count=cancels[reply.exchange])
        self._restart_deadline(reply.generation, restart_deadline_sec(candidate, now))
        return True

    def _restart_deadline(self, generation: int, deadline_sec: float | None) -> None:
        """The cancelled reply will never produce first audio: the coordinator
        restarts the SAME generation's first-audio deadline so the watchdog
        (and S02 behind it) is due ``deadline_sec`` from now (None: the full
        normal deadline), never measured from the stale reply's arm, while the
        continuation turn commits."""
        callback = self._on_cancelled
        if not callable(callback):
            return
        try:
            value = callback(generation, deadline_sec)
        except Exception:  # noqa: BLE001
            self.count("rearm_failed")
            return
        if inspect.isawaitable(value):
            task = asyncio.ensure_future(value)
            self._tasks.add(task)
            task.add_done_callback(self._task_done)

    def _task_done(self, task: asyncio.Future) -> None:
        self._tasks.discard(task)
        if not task.cancelled() and task.exception() is not None:
            self.count("rearm_failed")

    # ── ownership hand-offs ────────────────────────────────────────────────
    def take_superseded(self, handle: Any) -> Reply | None:
        """The continuation turn: was the prior reply cancelled by S04?

        Exact handle identity; consumed once, so a later turn never re-routes.
        """
        if self.retired or handle is None:
            return None
        record = self.superseded.get(id(handle))
        if record is None or record.handle is not handle or record.consumed:
            return None
        if record.leg != self.leg:
            self.count("stale_event_rejected")
            return None
        record.consumed = True
        self.count("continuation_routed")
        self._emit("continuation_routed")
        return record

    def adopt_into(self, episode: Any, handle: Any) -> None:
        """S02 fired for a generation whose handle S04 already cancelled.

        The exact handle is marked cancelled on the episode (so it is neither
        re-interrupted nor re-counted) and its completion is observed.
        """
        if episode is None or self.retired or handle is None:
            return
        record = self.superseded.get(id(handle))
        if record is None or record.handle is not handle:
            return
        episode.cancelled.add(id(handle))
        episode.handle_id = id(handle)
        if not _handle_done(handle) and getattr(episode, "drain_task", None) is None:
            wait = getattr(handle, "wait_for_playout", None)
            try:
                value = wait() if callable(wait) else None
            except Exception:  # noqa: BLE001
                value = None
            if inspect.isawaitable(value):
                episode.drain_task = asyncio.ensure_future(value)
        self.count("ownership_transferred")
        self._emit("ownership_transferred_to_recovery")

    def release_for_fallback(self, generation: Any) -> None:
        """S02 is about to speak its fallback under ``generation``: its frames
        are not the cancelled reply's, so they must not be vetoed."""
        for record in self.superseded.values():
            if record.generation == generation:
                record.released_to_recovery = True

    def retire(self) -> list[asyncio.Future]:
        """Teardown / leg end: nothing outlives the leg. Returns the cancelled
        deadline-restart tasks for the caller to await."""
        tasks = list(self._tasks)
        if not self.retired:
            self._abandon("superseded")
            self.retired = True
            self.reply = None
            self.superseded.clear()
        for task in tasks:
            task.cancel()
        return tasks


# ── session-hook dispatch (the worker's VAD / STT / speech hooks) ──────────
def _installed(agent: Any) -> StaleReplyCanceller | None:
    try:
        canceller = getattr(agent, "_m036_stale_cancel", None)
    except Exception:  # noqa: BLE001
        return None
    return canceller if isinstance(canceller, StaleReplyCanceller) else None


def dispatch_vad(agent: Any, event_type: Any, event: Any, now: float) -> None:
    """Forward one VAD event to the installed canceller (no-op when absent)."""
    canceller = _installed(agent)
    if canceller is None:
        return
    try:
        canceller.on_vad(event_type, event, now)
    except Exception:  # noqa: BLE001 - never breaks the VAD hook
        canceller.count("hook_error")


def dispatch_transcript(agent: Any, event: Any) -> None:
    """Forward one non-empty STT transcript event (finals and any interims)."""
    canceller = _installed(agent)
    if canceller is None:
        return
    try:
        canceller.on_transcript(
            getattr(event, "transcript", ""), is_final=bool(getattr(event, "is_final", False)),
        )
    except Exception:  # noqa: BLE001 - never breaks the STT hook
        canceller.count("hook_error")


def dispatch_speech_created(agent: Any, event: Any) -> None:
    """Forward one ``speech_created`` event."""
    canceller = _installed(agent)
    if canceller is None:
        return
    try:
        canceller.on_speech_created(event)
    except Exception:  # noqa: BLE001 - never breaks the speech lifecycle
        canceller.count("hook_error")
