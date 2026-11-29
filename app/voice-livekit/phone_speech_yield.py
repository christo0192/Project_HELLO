"""M036 lane B: sustained-speech yield and held short input (PHONE_SUSTAINED_SPEECH_YIELD).

Behind ``PHONE_SUSTAINED_SPEECH_YIELD`` and the M036 master ``PHONE_M036_BUNDLE``
(both default OFF; master OFF always wins). It also needs S01's credit guard and
S02's recovery owner: without either it stays inert and says why, once,
content-free. Inert or OFF, nothing here changes what the candidate hears.

The failure it fixes (rig 2026-11-29, real call 00ace925, interrupt_every_line):
on livekit-agents 1.6.4 a barge-in needs ``min_interruption_words`` (3) in the
CURRENT transcript (``AgentActivity._interrupt_by_audio_activity``), and the
Sarvam stream emits FINAL transcripts only, after the speaker pauses. A
candidate who keeps talking over a long bot line therefore never stops it: the
VAD's 0.8 s duration gate is met at once, the word gate never is.

When ON:

* **Sustained speech yield.** While the bot plays an interruptible GENERATED
  screening reply, local VAD voiced time of one candidate speech segment is
  accumulated (windows with speech probability at or above the activation
  threshold). When it reaches ``PHONE_SPEECH_YIELD_SEC`` (default 1.2 s) the
  bot stops that exact handle (``interrupt(force=False)``) without waiting for
  an STT final. A backchannel ("hmm", "okay", "yes"), a cough or a short burst
  is far under the threshold and never stops the line. Fixed copy (``say()``
  lines: Legal, consent, recovery fallbacks), non-interruptible handles and
  every protected phase (gate, consent, identity, callback, withdrawal, Q&A,
  closing, name / conflict confirmation) are never yielded.
* **Recovery of a false yield.** The yielded line's owed question is handed to
  S02's single recovery owner (one ``yield`` episode on the same controller):
  it waits for real quiet; a candidate turn that commits supersedes it (the
  ordinary interrupted-turn path owns the words, S01 routes them to the right
  record). If no turn arrives (noise, empty transcript) the episode speaks the
  one fallback the live authorized snapshot allows. A turn made only of
  backchannel tokens after a yield is never heard-question proof: the credit
  guard treats the cut as unknown and re-asks within the inherited caps.
  At most ``MAX_YIELDS_PER_EXCHANGE`` yields per logical exchange; after
  ``PHONE_SPEECH_YIELD_MAX_FALSE`` false yields (default 2) the yield turns
  itself off for the rest of the call (a noisy line falls back to today).
* **Held short input.** A short final (< 3 words) spoken over an interruptible
  line is HELD by the SDK (``on_end_of_turn`` returns False) and nothing
  re-runs end-of-turn when the line ends, so "Yes, certainly." waited for the
  next utterance (d7b4b9f8: 15 s, then "Are you still there?"). When the line
  finishes uninterrupted with such a final held and no turn since, and the
  candidate stays quiet for ``HELD_RELEASE_SEC``, the held turn is committed
  through the SDK's public ``commit_user_turn``. Only a final the SDK really
  holds is tracked (an interruptible line that is still playing). Words that
  answer nothing on their own ("okay", a bare "yes" to an open question)
  stay held as today; the coordinator's ``held_answers`` predicate decides,
  so a bare "Yes." / "No." over a yes/no question is released.

Everything logged is a fixed identifier or a number on the logger allowlist
(``error_type``, ``error_category``, ``rejection_reason``, ``duration_sec``,
``option_count``). No text, names or identifiers leave. Pure stdlib; the
coordinator injects every clock, callable and handle.
"""

from __future__ import annotations

import asyncio
import inspect
import os
from typing import Any, Callable

import phone_m036_bundle
import phone_stale_cancel


def sustained_speech_yield_enabled() -> bool:
    """Phone-only and dark unless both literal switches are ON."""
    master_on = phone_m036_bundle.master_on()
    child_on = (os.getenv("PHONE_SUSTAINED_SPEECH_YIELD") or "").strip().lower() == "on"
    return master_on and child_on


#: Voiced seconds of one candidate segment that stop an interruptible line.
DEFAULT_YIELD_SEC = 1.2
YIELD_SEC_BOUNDS = (0.8, 3.0)
#: False yields (no words, or only backchannel words) before the call's yield
#: turns itself off.
DEFAULT_MAX_FALSE = 2
MAX_FALSE_BOUNDS = (0, 10)
#: Yields per logical exchange (a second barge-in over a re-asked line is fine,
#: a third is a pile-up and is left to the SDK's own rules).
MAX_YIELDS_PER_EXCHANGE = 2
#: A VAD window counts as voiced at or above this speech probability (the
#: Silero activation threshold production uses).
VOICED_PROBABILITY = 0.5
#: Quiet after an uninterrupted line before a held short final is committed.
HELD_RELEASE_SEC = 1.5
#: ``commit_user_turn`` transcript wait. The held final is already in the
#: SDK's transcript, so this only bounds an unexpected late final (0.5 s was
#: pure dead time before the held answer was processed).
HELD_TRANSCRIPT_TIMEOUT_SEC = 0.1
#: A final with content words this soon after a "no words" false yield, with
#: no new candidate speech since, was only late: the false-yield count is
#: taken back. Short on purpose: an answer to the re-ask itself cannot be
#: final this early (the re-ask must play, the candidate speak and pause).
LATE_FINAL_SEC = 2.0

LOG_TYPE = "phone_m036_speech_yield"

#: Every named reason a yield or a release is refused (``rejection_reason``).
REASONS = frozenset({
    "flag_off", "retired", "disabled", "bot_silent", "no_handle", "untracked_speech",
    "non_interruptible", "already_stopped", "exchange_cap", "interrupt_refused",
    "gate", "protected_phase", "closing", "qna", "callback", "withdrawal",
    "end_requested", "candidate_speaking", "turn_arrived", "bot_speaking",
    "no_commit", "commit_failed", "backchannel", "recovery_owns", "nothing_held",
})
#: Phases where a held short final is never committed (the call is ending, the
#: candidate withdrew, or the gate owns its own turns).
HELD_REFUSED = frozenset({"gate", "closing", "withdrawal", "end_requested"})


def _bounded_float(value: Any, default: float, bounds: tuple[float, float]) -> float:
    raw = (value or "").strip() if isinstance(value, str) else ""
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    if value != value or not bounds[0] <= value <= bounds[1]:
        return default
    return value


def yield_after_sec() -> float:
    """``PHONE_SPEECH_YIELD_SEC``: voiced seconds that stop the line (0.8-3.0)."""
    return _bounded_float(os.getenv("PHONE_SPEECH_YIELD_SEC"), DEFAULT_YIELD_SEC, YIELD_SEC_BOUNDS)


def max_false_yields() -> int:
    """``PHONE_SPEECH_YIELD_MAX_FALSE``: false yields before the call's yield
    turns off (0-10; 0 = never disable)."""
    raw = (os.getenv("PHONE_SPEECH_YIELD_MAX_FALSE") or "").strip()
    if not raw:
        return DEFAULT_MAX_FALSE
    try:
        value = int(raw)
    except ValueError:
        return DEFAULT_MAX_FALSE
    if not MAX_FALSE_BOUNDS[0] <= value <= MAX_FALSE_BOUNDS[1]:
        return DEFAULT_MAX_FALSE
    return value


def inert_reason(*, credit_guard: bool, recovery: bool) -> str | None:
    """Why an ON flag must still stay inert (prerequisites), or None."""
    if not credit_guard:
        return "requires_credit_guard"
    if not recovery:
        return "requires_recovery_owner"
    return None


def backchannel_only(text: Any) -> bool:
    """True when ``text`` has words and every one is a backchannel token."""
    if not isinstance(text, str) or not text.strip():
        return False
    return phone_stale_cancel.new_word_count(text) == 0 and any(ch.isalnum() for ch in text)


def _float(event: Any, name: str) -> float:
    try:
        value = float(getattr(event, name, 0.0) or 0.0)
    except (TypeError, ValueError):
        return 0.0
    return value if value == value and value >= 0.0 else 0.0


class Segment:
    """One local VAD speech segment of the candidate."""

    __slots__ = ("start_mono", "last_duration", "voiced", "yielded", "refused")

    def __init__(self, start_mono: float, duration: float) -> None:
        self.start_mono = start_mono
        self.last_duration = duration
        self.voiced = duration
        self.yielded = False
        self.refused: set[str] = set()


class Yield:
    """The record of one yield (one stopped line)."""

    __slots__ = ("handle", "handle_id", "at_mono", "voiced", "exchange", "finals",
                 "content_words", "resolved", "false", "resolved_mono")

    def __init__(self, handle: Any, at_mono: float, voiced: float, exchange: Any) -> None:
        self.handle = handle
        self.handle_id = id(handle)
        self.at_mono = at_mono
        self.voiced = voiced
        self.exchange = exchange
        self.finals = 0
        self.content_words = 0
        self.resolved: str | None = None
        self.false = False
        self.resolved_mono: float | None = None


class SpeechYield:
    """Single owner of sustained-speech yields and held-input release on one leg."""

    def __init__(
        self, *, clock: Callable[[], float], log: Callable[..., None],
        current_speech: Callable[[], Any], bot_speaking: Callable[[], bool],
        blocked: Callable[[], str | None], flags_on: Callable[[], bool],
        exchange: Callable[[], Any], candidate_speaking: Callable[[], bool],
        on_yield: Callable[[Any, Yield], Any] | None = None,
        commit_held: Callable[[], Any] | None = None,
        held_answers: Callable[[str], bool] | None = None,
        threshold: float | None = None, max_false: int | None = None,
    ) -> None:
        self._clock = clock
        self._log = log
        self._current_speech = current_speech
        self._bot_speaking = bot_speaking
        self._blocked = blocked
        self._flags_on = flags_on
        self._exchange = exchange
        self._candidate_speaking = candidate_speaking
        self._on_yield = on_yield
        self._commit_held = commit_held
        #: May held words be committed as the candidate's turn? None: only
        #: text that is not backchannel-only (the conservative default).
        self._held_answers = held_answers
        self.threshold = float(threshold) if threshold is not None else yield_after_sec()
        self.max_false = int(max_false) if max_false is not None else max_false_yields()
        self.retired = False
        self.disabled = False
        self.segment: Segment | None = None
        #: Monotonic time of the latest candidate VAD start.
        self.last_start_mono: float | None = None
        #: id(handle) of every GENERATED speech (generate_reply), newest kept.
        self._generated: set[int] = set()
        self.yields: list[Yield] = []
        self.by_handle: dict[int, Yield] = {}
        self.per_exchange: dict[Any, int] = {}
        self.false_yields = 0
        self.counters: dict[str, int] = {}
        #: A non-empty final that arrived while the bot was speaking and no
        #: candidate turn has been committed since (the SDK may be holding it).
        self.held_mono: float | None = None
        #: The held finals' words (kept in memory only, never logged).
        self.held_text = ""
        self._tasks: set[asyncio.Future] = set()

    # ── bookkeeping ────────────────────────────────────────────────────────
    def count(self, name: str) -> None:
        self.counters[name] = self.counters.get(name, 0) + 1

    def _emit(self, category: str, *, level: str = "info", reason: str | None = None,
              duration: float | None = None, count: int | None = None) -> None:
        fields: dict[str, Any] = {"error_type": LOG_TYPE, "error_category": category}
        if reason is not None:
            fields["rejection_reason"] = reason if reason in REASONS else "unlisted"
        if duration is not None:
            fields["duration_sec"] = round(max(0.0, float(duration)), 3)
        if count is not None:
            fields["option_count"] = int(count)
        try:
            self._log(level, **fields)
        except Exception:  # noqa: BLE001 - logging never breaks the call
            pass

    # ── speech lifecycle ───────────────────────────────────────────────────
    def on_speech_created(self, event: Any) -> None:
        """Track which handles are generated replies (only those can yield)."""
        if self.retired:
            return
        handle = getattr(event, "speech_handle", None)
        if handle is None:
            return
        if getattr(event, "source", None) == "generate_reply":
            if len(self._generated) > 64:
                self._generated.clear()
            self._generated.add(id(handle))

    def mark_yieldable(self, handle: Any) -> None:
        """A fixed screening QUESTION spoken through ``say()`` (the pre-loop
        Q1) may yield like a generated reply. Never call this for Legal,
        consent, withdrawal, recovery or closing copy."""
        if self.retired or handle is None:
            return
        self._generated.add(id(handle))
        self.count("marked_yieldable")

    # ── candidate evidence ─────────────────────────────────────────────────
    def on_vad(self, event_type: Any, event: Any, now: float) -> None:
        if self.retired:
            return
        if event_type == "start_of_speech":
            self.segment = Segment(now, _float(event, "speech_duration"))
            self.last_start_mono = now
            return
        if event_type == "end_of_speech":
            self.segment = None
            return
        if event_type != "inference_done" or getattr(event, "speaking", None) is not True:
            return
        duration = _float(event, "speech_duration")
        segment = self.segment
        if segment is None:
            # A speaking inference without an observed start (hook attached
            # mid-segment): the reported duration is the evidence so far.
            segment = self.segment = Segment(now, duration)
        delta = duration - segment.last_duration
        if delta < 0:
            delta = duration
        segment.last_duration = duration
        probability = _float(event, "probability")
        if probability > 0.0:
            voiced = probability >= VOICED_PROBABILITY
        else:
            # No probability on this VAD build: a window with no accumulated
            # raw silence is voiced (the SDK's own speech-ongoing test).
            voiced = _float(event, "raw_accumulated_silence") <= 0.0
        if voiced:
            segment.voiced += delta
        if segment.voiced >= self.threshold and not segment.yielded:
            self._try_yield(segment, now)

    def on_transcript(self, text: Any, *, is_final: bool, now: float) -> None:
        if self.retired or not isinstance(text, str) or not text.strip():
            return
        if not is_final:
            return
        latest = self.yields[-1] if self.yields else None
        if latest is not None and latest.resolved is None:
            latest.finals += 1
            latest.content_words += phone_stale_cancel.new_word_count(text)
        elif (
            latest is not None and latest.resolved == "no_words" and latest.false
            and latest.resolved_mono is not None
            and now - latest.resolved_mono <= LATE_FINAL_SEC
            and (self.last_start_mono is None or self.last_start_mono <= latest.resolved_mono)
            and phone_stale_cancel.new_word_count(text) > 0
        ):
            # The candidate's words were only late (a slow final after the
            # re-ask started): not a false yield. Two slow finals must not
            # switch the yield off for the call.
            self._undo_false(latest)
        try:
            speaking = bool(self._bot_speaking())
        except Exception:  # noqa: BLE001
            speaking = False
        if speaking:
            if not self._sdk_holds():
                # The SDK holds a short final only over an interruptible line
                # that is still playing; otherwise it commits (or drops) the
                # turn itself, so nothing is held here.
                return
            if self.held_mono is None:
                self.held_text = ""
            self.held_mono = now
            self.held_text = (self.held_text + " " + text.strip()).strip()[:400]
        elif self.segment is not None or self._candidate_speaking():
            # A final while the candidate is still talking after the line:
            # the SDK's own end of turn owns it.
            self.held_mono = None

    def _sdk_holds(self) -> bool:
        """Mirror of livekit-agents 1.6.4 ``AgentActivity.on_end_of_turn``'s
        hold: the current speech allows interruptions and is not interrupted."""
        try:
            handle = self._current_speech()
        except Exception:  # noqa: BLE001
            return False
        if handle is None or getattr(handle, "allow_interruptions", None) is not True:
            return False
        return not bool(getattr(handle, "interrupted", False))

    def on_turn(self) -> None:
        """A candidate turn hook started: anything held has been committed."""
        if self.retired:
            return
        self.held_mono = None
        self.held_text = ""

    # ── the yield decision ─────────────────────────────────────────────────
    def _recheck(self) -> tuple[str | None, Any]:
        if not self._flags_on():
            return "flag_off", None
        if self.retired:
            return "retired", None
        if self.disabled:
            return "disabled", None
        try:
            speaking = bool(self._bot_speaking())
        except Exception:  # noqa: BLE001
            speaking = False
        if not speaking:
            return "bot_silent", None
        handle = self._current_speech()
        if handle is None:
            return "no_handle", None
        if id(handle) not in self._generated:
            return "untracked_speech", handle
        if getattr(handle, "allow_interruptions", None) is not True or not callable(
            getattr(handle, "interrupt", None),
        ):
            return "non_interruptible", handle
        done = getattr(handle, "done", None)
        try:
            is_done = bool(done()) if callable(done) else False
        except Exception:  # noqa: BLE001
            is_done = False
        if getattr(handle, "interrupted", False) or is_done:
            return "already_stopped", handle
        blocked = self._blocked()
        if blocked is not None:
            return blocked, handle
        exchange = self._exchange()
        if self.per_exchange.get(exchange, 0) >= MAX_YIELDS_PER_EXCHANGE:
            return "exchange_cap", handle
        return None, handle

    def _try_yield(self, segment: Segment, now: float) -> bool:
        reason, handle = self._recheck()
        if reason is not None:
            if reason not in segment.refused:
                segment.refused.add(reason)
                self.count(f"refused_{reason}")
                if reason not in {"bot_silent", "flag_off"}:
                    self._emit("yield_refused", reason=reason, duration=segment.voiced)
            return False
        try:
            handle.interrupt(force=False)
        except Exception:  # noqa: BLE001 - refused (non-interruptible) or SDK fault
            segment.refused.add("interrupt_refused")
            self.count("refused_interrupt_refused")
            self._emit("yield_refused", level="warn", reason="interrupt_refused")
            return False
        segment.yielded = True
        exchange = self._exchange()
        self.per_exchange[exchange] = self.per_exchange.get(exchange, 0) + 1
        record = Yield(handle, now, segment.voiced, exchange)
        self.yields.append(record)
        self.by_handle[id(handle)] = record
        self.count("yielded")
        self._emit("yielded", duration=segment.voiced, count=len(self.yields))
        callback = self._on_yield
        if callable(callback):
            try:
                value = callback(handle, record)
            except Exception:  # noqa: BLE001
                self.count("recovery_schedule_failed")
                return True
            if inspect.isawaitable(value):
                self._track(asyncio.ensure_future(value))
        return True

    # ── resolution of a yield ──────────────────────────────────────────────
    def take_backchannel_turn(self, handle: Any, text: Any) -> bool:
        """The turn after a yield of ``handle`` is only backchannel words.

        Consumed once per yield. Counts as a false yield."""
        if self.retired or handle is None:
            return False
        record = self.by_handle.get(id(handle))
        if record is None or record.handle is not handle or record.resolved is not None:
            return False
        if not backchannel_only(text):
            record.resolved = "answer"
            return False
        record.resolved = "backchannel"
        self._false_yield(record, "backchannel")
        return True

    def resolved_by_recovery(self, handle: Any) -> None:
        """S02's yield episode spoke the owed question: nothing committed."""
        record = self.by_handle.get(id(handle)) if handle is not None else None
        if record is None or record.resolved is not None:
            return
        if record.content_words > 0:
            # The candidate did say words: not a false yield, whatever the
            # recovery had to do next.
            record.resolved = "answer"
            return
        record.resolved = "no_words"
        record.resolved_mono = self._clock()
        self._false_yield(record, "no_words")

    def _false_yield(self, record: Yield, kind: str) -> None:
        record.false = True
        self.false_yields += 1
        self.count(f"false_{kind}")
        self._emit(f"false_yield_{kind}", count=self.false_yields)
        if self.max_false and self.false_yields >= self.max_false and not self.disabled:
            self.disabled = True
            self.count("disabled_for_call")
            self._emit("yield_disabled_for_call", level="warn", count=self.false_yields)

    def _undo_false(self, record: Yield) -> None:
        record.false = False
        record.resolved = "late_answer"
        self.false_yields = max(0, self.false_yields - 1)
        self.count("false_taken_back")
        self._emit("false_yield_taken_back", count=self.false_yields)
        if self.disabled and (not self.max_false or self.false_yields < self.max_false):
            self.disabled = False
            self.count("re_enabled")

    # ── held short input ───────────────────────────────────────────────────
    def on_line_done(self, *, interrupted: bool, now: float) -> None:
        """A bot line finished playing. If it played in full and a short final
        is still held, release it after ``HELD_RELEASE_SEC`` of quiet."""
        if self.retired or interrupted or self.held_mono is None:
            return
        if not self._flags_on():
            return
        held = self.held_mono
        self._track(asyncio.ensure_future(self._release_held(held)))

    async def _release_held(self, held: float) -> None:
        await asyncio.sleep(HELD_RELEASE_SEC)
        if self.retired or self.held_mono != held:
            return  # a turn committed (or a newer final is held) meanwhile
        reason = None
        if not self._flags_on():
            reason = "flag_off"
        elif self._candidate_speaking() or self.segment is not None:
            reason = "candidate_speaking"
        elif not self._answers(self.held_text):
            # "Okay", "mm-hmm", or a bare "yes" to an open question is an
            # acknowledgement, not an answer: it stays with the SDK and joins
            # the candidate's next words, exactly as today.
            reason = "backchannel"
        elif self._bot_speaking():
            reason = "bot_speaking"
        else:
            blocked = self._blocked()
            if blocked in HELD_REFUSED:
                reason = blocked
        if reason is not None:
            self.count(f"held_refused_{reason}")
            self._emit("held_input_refused", reason=reason)
            return
        commit = self._commit_held
        if not callable(commit):
            self.count("held_refused_no_commit")
            return
        self.held_mono = None
        try:
            value = commit()
        except Exception:  # noqa: BLE001
            self.count("held_commit_failed")
            self._emit("held_input_refused", level="warn", reason="commit_failed")
            return
        if value is False:
            # The SDK holds nothing (it already committed or dropped the
            # words): an empty commit would only latch its turn flag.
            self.count("held_refused_nothing_held")
            self._emit("held_input_refused", reason="nothing_held")
            return
        if isinstance(value, asyncio.Future) or inspect.isawaitable(value):
            future = asyncio.ensure_future(value)
            future.add_done_callback(_retrieve)
        self.count("held_released")
        self._emit("held_input_released", duration=self._clock() - held)

    def _answers(self, text: str) -> bool:
        decide = self._held_answers
        if callable(decide):
            try:
                return bool(decide(text))
            except Exception:  # noqa: BLE001 - unknown: keep today's hold
                return False
        return not backchannel_only(text)

    # ── teardown ───────────────────────────────────────────────────────────
    def _track(self, task: asyncio.Future) -> None:
        self._tasks.add(task)
        task.add_done_callback(self._task_done)

    def _task_done(self, task: asyncio.Future) -> None:
        self._tasks.discard(task)
        if not task.cancelled() and task.exception() is not None:
            self.count("task_failed")

    def retire(self) -> list[asyncio.Future]:
        """Leg end: nothing outlives the leg. Returns the cancelled tasks."""
        tasks = list(self._tasks)
        self.retired = True
        self.segment = None
        self.held_mono = None
        for task in tasks:
            task.cancel()
        return tasks


def _retrieve(future: asyncio.Future) -> None:
    if not future.cancelled():
        future.exception()


# ── session-hook dispatch (the worker's VAD / STT / speech hooks) ──────────
def _installed(agent: Any) -> SpeechYield | None:
    try:
        owner = getattr(agent, "_m036_speech_yield", None)
    except Exception:  # noqa: BLE001
        return None
    return owner if isinstance(owner, SpeechYield) else None


def dispatch_vad(agent: Any, event_type: Any, event: Any, now: float) -> None:
    owner = _installed(agent)
    if owner is None:
        return
    try:
        owner.on_vad(event_type, event, now)
    except Exception:  # noqa: BLE001 - never breaks the VAD hook
        owner.count("hook_error")


def dispatch_transcript(agent: Any, event: Any, now: float) -> None:
    owner = _installed(agent)
    if owner is None:
        return
    try:
        owner.on_transcript(
            getattr(event, "transcript", ""), is_final=bool(getattr(event, "is_final", False)),
            now=now,
        )
    except Exception:  # noqa: BLE001 - never breaks the STT hook
        owner.count("hook_error")


def dispatch_speech_created(agent: Any, event: Any) -> None:
    owner = _installed(agent)
    if owner is None:
        return
    try:
        owner.on_speech_created(event)
    except Exception:  # noqa: BLE001 - never breaks the speech lifecycle
        owner.count("hook_error")
