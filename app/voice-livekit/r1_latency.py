"""R1 turn taking and per-turn latency measurement (plan 5.15, "measure first").

Independent, SDK-free pieces live here so each is unit-testable without a session:

* ``r1_turn_handling``: the endpointing, interruption and preemptive-generation options R1
  hands the ``AgentSession``.  The values are endpointing 1.0 / 3.0 s measured from the
  candidate's real end of speech (M033 T1, below; R1-Q: the owner's 4/10 session showed the
  SDK's streaming 0.3 / 2.5 s committing a turn on a breath, at about 0.85 s of real silence)
  and VOICE BARGE-IN (owner decision 2026-10-28, "we also want the bot to stop talking when
  being interrupted"): interruption ``min_words`` 0 and ``min_duration`` 0.8 s, with the SDK's
  false-interruption resume after 2.0 s.  0.8 s of the candidate's voice pauses an
  interruptible line, a final transcript cuts it, and a pause that no transcript follows
  (noise, a cough) resumes it.  ``min_words`` was 3 before (the phone lane's value): with
  Sarvam's final-only transcripts that meant the learner talked over the candidate until the
  candidate's turn was committed.  ``R1_INTERRUPT_MIN_WORDS=3`` is the rollback, read at use.
  Each value is bounded and can be tuned from the environment.  The
  quicker transition pair (``r1_transition_endpointing``, 0.4 / 1.2 s) is no longer applied since
  the consent transition of 2026-11-03 (the candidate asks questions there now); it is kept for a
  rollback.  Preemptive generation stays OFF; ``r1_session`` explains why.

* The endpointing ANCHOR (M033 T1, ``R1_VAD_ENDPOINT_ANCHOR``, default on).  Given no VAD,
  livekit-agents 1.6.4 builds its default silero VAD and, because it is the default, resets
  the candidate's last-speaking time to each FINAL transcript's arrival (Sarvam sends no end
  time), so the old 0.8 s ran from the final: about 1.35-1.6 s of real silence.  With the
  anchor on, ``r1_session`` hands the session that same silero VAD explicitly, the anchor stays
  at the VAD's back-dated end of speech, and the minimum is ``R1_ENDPOINT_VAD_MIN_DELAY_SEC``
  (1.0 s of real silence, bounded 0.5-2.0).  ``R1_ENDPOINT_MIN_DELAY_SEC`` keeps its meaning
  and applies only with the anchor off, so a transcript-anchored 0.6 can never silently become
  0.6 s of real silence.  ``R1_VAD_ENDPOINT_ANCHOR=0`` is the instant rollback.
  Side effects pinned in ``tests/test_r1_sdk_contract.py``: finals now carry the VAD's
  ``speaking`` state, and a final that lands while a line is paused and the VAD hears no voice
  RESTARTS the 2.0 s false-interruption timer (the default VAD only cancels it).  A paused
  learner line whose turn commits within 2.0 s of the final (the common case, about 0.45 s)
  is cut exactly as before; only a turn the default detector holds toward ``max_delay``
  (3.0 s) can let the paused line resume briefly before the cut, seen rarely if ever.
  Known residual: a near-zero ``final_to_turn_hook`` with category ``vad`` indicates the
  endpoint wait had already expired when the final landed. A slow final or a continuation the
  VAD missed can cause this; timing alone cannot distinguish them. Exit ``summary_<stage>``
  lines include ``final_to_turn_hook``; ``summary_anchor`` counts cannot expose a stale anchor.

* ``LatencyTracker``: stamps the stages of one candidate turn and hands every segment to an
  ``emit`` callback.  ``r1_session`` turns each call into one structured ``r1`` log line
  (``r1_latency``), because the metric sink is a no-op (``observability.py``).  The tracker
  keeps no text and no identifier: stages, a turn index, a phase and a duration only.

* ``PlaybackMeter``: reckons where each agent playback's audio stopped, how long the candidate's
  voice held it and the silence left over, for the transcript row and one ``r1_playback_silence``
  log line per playback.  Numbers only.

The anchor of every ``eou_to_*`` segment is the candidate's end of speech as the SDK reports
it (``user_state_changed`` leaving ``speaking``).  That is the same anchor the phone lane's
headline uses (``voice_phone_headline_latency``), so the two lanes read the same way.  When
that event was missed the final transcript is used, and failing that the turn hook; the anchor
kind travels with the turn so a reader can tell them apart.

The tracker also keeps the headline values so the session can report one number to the API gate
(plan 6.4, ``session_facts.first_audio_p95_ms``): the nearest-rank p95 of the role-play turns,
in milliseconds, and ``None`` (unknown, which the gate fails closed on) when fewer than 8 role-play
turns were measured.  A turn whose reply was cancelled before any audio never gets a first audio,
so its wait so far is kept as a lower bound (``reply_lost``): the slowest turns are the ones that
are cancelled, and the p95 must not be able to leave them out.

``summary_all`` retains bounded, rounded stage samples and anchor counts by phase.
At exit, ``r1_session`` writes ``summary_<stage>``, ``summary_anchor`` and
``summary_lost`` lines when ``R1_LATENCY_SUMMARY`` is on.  Rebuild these summaries
from latency records with ``python r1_latency.py --summary``.
"""
from __future__ import annotations

import json
import math
import os
import re
import sys
from collections import deque
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Callable

# ---------------------------------------------------------------------------- turn handling

ENDPOINT_MIN_DELAY_SEC = 0.8
# The minimum measured from the VAD's end of speech (anchor on).  Real silence: above the about
# 0.85 s at which the 4/10 session committed turns on a breath, below today's 1.35-1.6 s.
ENDPOINT_MIN_DELAY_VAD_SEC = 1.0
ENDPOINT_MAX_DELAY_SEC = 3.0
INTERRUPT_MIN_DURATION_SEC = 0.8
# Voice barge-in (owner decision 2026-10-28).  3 is the rollback: ``R1_INTERRUPT_MIN_WORDS=3``.
INTERRUPT_MIN_WORDS = 0
# How long a pause that no transcript follows (noise, a cough) waits before the paused line
# resumes.  The SDK's own default: it leaves room for Sarvam's final, which cuts the line instead.
FALSE_INTERRUPTION_TIMEOUT_SEC = 2.0
# The transition phase used to wait for one word ("ready"), so a turn there committed quickly
# (unused since 2026-11-03, see the module docstring; no line asks for that word since
# 2026-12-03).  CEILINGS on the session's own numbers (``r1_transition_endpointing``), never a way
# to wait longer.
TRANSITION_ENDPOINT_MIN_DELAY_SEC = 0.4
TRANSITION_ENDPOINT_MAX_DELAY_SEC = 1.2


def _bounded_float(raw: str | None, default: float, low: float, high: float) -> float:
    """Parse a finite float and clamp it, so an environment typo cannot disable a bound."""
    try:
        value = float(raw) if raw is not None and raw.strip() != "" else default
    except (TypeError, ValueError):
        return default
    if not math.isfinite(value):
        return default
    return min(high, max(low, value))


def endpoint_min_delay_sec() -> float:
    """Silence after the FINAL transcript before the turn may end (anchor off only).

    Applies only with ``R1_VAD_ENDPOINT_ANCHOR=0``; with the anchor on it is ignored (and the
    session warns ``r1_endpoint_setting_ignored`` if it is set).
    """
    return _bounded_float(
        os.getenv("R1_ENDPOINT_MIN_DELAY_SEC"), ENDPOINT_MIN_DELAY_SEC, 0.2, 2.0
    )


def endpoint_vad_min_delay_sec() -> float:
    """Real silence after the VAD's end of speech before the turn may end (anchor on)."""
    return _bounded_float(
        os.getenv("R1_ENDPOINT_VAD_MIN_DELAY_SEC"), ENDPOINT_MIN_DELAY_VAD_SEC, 0.5, 2.0
    )


def vad_endpoint_anchor_enabled() -> bool:
    """``R1_VAD_ENDPOINT_ANCHOR`` (default on): anchor endpointing on an explicit VAD.

    Unset or anything but "0", "off", "false" or "no" is on (``r1_session._env_switch``).
    """
    return (os.getenv("R1_VAD_ENDPOINT_ANCHOR") or "1").strip().lower() not in (
        "0", "off", "false", "no"
    )


def warm_say_lines_enabled() -> bool:
    """Warm additional spoken lines and rewarm learned names (default on)."""
    return (os.getenv("R1_WARM_SAY_LINES") or "1").strip().lower() not in (
        "0", "off", "false", "no"
    )


def endpoint_max_delay_sec() -> float:
    """The longest the agent waits for a turn to be declared (SDK default 2.5 s streaming)."""
    return _bounded_float(
        os.getenv("R1_ENDPOINT_MAX_DELAY_SEC"), ENDPOINT_MAX_DELAY_SEC, 1.0, 8.0
    )


def interrupt_min_duration_sec() -> float:
    """Speech length that counts as an interruption (SDK default 0.5 s)."""
    return _bounded_float(
        os.getenv("R1_INTERRUPT_MIN_DURATION_SEC"), INTERRUPT_MIN_DURATION_SEC, 0.3, 2.0
    )


def interrupt_min_words() -> int:
    """Words that must be heard before an interruption counts (SDK default 0, R1 default 0).

    Above zero the SDK judges the words it already HOLDS, before it adds the new final, and Sarvam
    sends finals only: the voice then never cuts a reply by itself, the committed turn does, and
    a shorter turn spoken over an interruptible reply is refused and banked (``r1_session``).
    """
    return int(
        _bounded_float(os.getenv("R1_INTERRUPT_MIN_WORDS"), float(INTERRUPT_MIN_WORDS), 0.0, 6.0)
    )


def false_interruption_timeout_sec() -> float:
    """Seconds after a pause with no transcript before the paused line resumes (SDK default 2.0)."""
    return _bounded_float(
        os.getenv("R1_FALSE_INTERRUPTION_TIMEOUT_SEC"), FALSE_INTERRUPTION_TIMEOUT_SEC, 0.5, 5.0
    )


# Characters livekit-agents counts as a word each (CJK scripts and Thai), and the punctuation it
# strips before deciding whether a token is a word: ``tokenize.basic.split_words`` as 1.6.4 calls
# it for ``min_words`` (``split_character=True``).  ``tests/test_r1_sdk_contract.py`` compares the
# two, so a change in the SDK is noticed.
_CHARACTER_WORDS = re.compile("[\u4e00-\u9fff\u3040-\u30ff\u3400-\u4dbf\u0e00-\u0e7f]")
_SDK_PUNCTUATION = str.maketrans(
    "",
    "",
    "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"
    "\u00b1\u2014\u2018\u2019\u201c\u201d\u2026",
)


def count_words(text: str) -> int:
    """How many words the SDK counts in ``text`` when it applies ``min_words``."""
    words = 0
    for token in text.split():
        pieces = _CHARACTER_WORDS.split(token)
        words += len(pieces) - 1  # every character-based letter is a word of its own
        words += sum(1 for piece in pieces if piece.translate(_SDK_PUNCTUATION))
    return words


def r1_turn_handling() -> dict[str, Any]:
    """The ``TurnHandlingOptions`` R1 gives its ``AgentSession`` (a plain dict is accepted).

    ``turn_detection`` is deliberately absent: the browser lane's detector stays what the
    session selects, and only the timings around it are R1's.  The VAD is the silero model in
    both modes: handed to the session explicitly with the anchor on (``min_delay`` then counts
    from the VAD's end of speech, ``endpoint_vad_min_delay_sec``), the SDK's own default with
    it off (``min_delay`` counts from the final, ``endpoint_min_delay_sec``).  Either way it is
    what applies ``min_duration`` and pauses a line on the candidate's voice.  Interruption
    options are read from the SESSION by livekit-agents 1.6.4 (an agent-level ``interruption``
    carries only ``enabled`` and ``mode``), which is why these belong on the session and not on
    ``R1Agent``.
    """
    minimum = (
        endpoint_vad_min_delay_sec() if vad_endpoint_anchor_enabled() else endpoint_min_delay_sec()
    )
    return {
        "endpointing": {
            "min_delay": minimum,
            # The maximum may never undercut the minimum, whatever the environment says.
            "max_delay": max(endpoint_max_delay_sec(), minimum),
        },
        "interruption": {
            "min_duration": interrupt_min_duration_sec(),
            "min_words": interrupt_min_words(),
            # The SDK pauses a line on voice and resumes it when no transcript follows within the
            # timeout; it needs an audio output that can pause (the room's and the recorder tee's
            # both can, ``tests/test_r1_sdk_contract.py``).  Explicit, so an SDK default change
            # cannot switch it off unnoticed.
            "resume_false_interruption": True,
            "false_interruption_timeout": false_interruption_timeout_sec(),
        },
        "preemptive_generation": {"enabled": False},
    }


def r1_transition_endpointing() -> dict[str, float]:
    """The endpointing pair for the TRANSITION phase: the session's, capped at 0.4 / 1.2 s.

    The candidate's only job there was to say "ready", so a short turn should commit quickly.
    Unused since 2026-11-03 (module docstring), and the premise is gone since owner 2026-12-03:
    no line asks for the word any more and the candidate starts in their own words
    (``R1_NO_SAY_READY``, ``R1_NATURAL_START``), so re-applying it would cut those turns short.
    The pair never exceeds the session's own (an operator who lowered
    ``R1_ENDPOINT_MIN_DELAY_SEC`` below 0.4 s keeps the lower value), and its maximum never
    undercuts its minimum.  Handed to ``AgentSession.update_options(endpointing_opts=...)`` on
    entering the phase; ``r1_turn_handling()["endpointing"]`` is what restores the session's.
    """
    session = r1_turn_handling()["endpointing"]
    minimum = min(session["min_delay"], TRANSITION_ENDPOINT_MIN_DELAY_SEC)
    maximum = max(min(session["max_delay"], TRANSITION_ENDPOINT_MAX_DELAY_SEC), minimum)
    return {"min_delay": minimum, "max_delay": maximum}


# ----------------------------------------------------------------------- latency tracker

# emit(schema, seconds, *, category, phase, turn_index)
Emit = Callable[..., None]

# A duration outside this range is a clock artefact (a stale anchor, a stepped clock), not a
# latency, and would poison a percentile.
_MAX_SEGMENT_SEC = 600.0
_MAX_PENDING_SAYS = 16
# The headline samples kept for the session's p95.  A whole interview is a few dozen turns;
# the bound only stops a runaway session from growing the list (the newest samples win).
_MAX_HEADLINE_SAMPLES = 512
# The stages the exit summary reports.
SUMMARY_SCHEMAS = (
    "eou_to_turn_hook", "final_to_turn_hook", "llm_ttft", "eou_to_llm_first_token",
    "guard_hold", "tts_ttfb", "eou_to_first_audio", "eou_to_reply_lost",
    "say_to_first_audio",
)
# What the plan 6.4 gate reads (``session_facts.first_audio_p95_ms``): the learner's turns, i.e.
# the role-play phase, and at least as many of them as the gate's own ``MIN_QUALIFYING_TURNS``.
GATE_PHASE = "roleplay"
GATE_MIN_SAMPLES = 8


def _valid_segment(seconds: float) -> bool:
    return math.isfinite(seconds) and 0.0 <= seconds <= _MAX_SEGMENT_SEC


# The closed set of turn kinds the headline carries as its category: the role-play engine's modes,
# ``reply`` (the default) and ``structured`` (every turn of a structured interview: a Lexy bot with
# the TA's questions, ``r1_structured_session``; a role-play session never sets it).
STRUCTURED_TURN_KIND = "structured"
TURN_KINDS = frozenset({"llm_reply", "intent", "say_only", "reply", STRUCTURED_TURN_KIND})


@dataclass
class _Turn:
    index: int | None
    phase: str
    anchor: float
    anchor_kind: str
    kind: str
    marks: dict[str, float] = field(default_factory=dict)
    seq: int = 0  # the tracker's own running number: how a lost reply finds its turn again
    lost: bool = False  # the reply was cancelled before any audio (``reply_lost``)


# How many recent turns ``reply_lost`` can still find.  A reply is cancelled within moments of
# its turn, so the next turn or two is as far back as it ever looks.
_RECENT_TURNS = 4


class LatencyTracker:
    """Stamp one candidate turn at a time and report every segment exactly once.

    ``summary_all`` returns bounded stage samples and anchor counts by phase.
    At exit, ``r1_session`` writes ``summary_<stage>``, ``summary_anchor`` and
    ``summary_lost`` lines when ``R1_LATENCY_SUMMARY`` is on.  Records can be
    summarized again with ``python r1_latency.py --summary``.

    Segments (``schema`` values), measured in seconds:

    ``eou_to_turn_hook``
        End of speech to ``on_user_turn_completed``: the SDK's endpointing and transcript
        wait.  This is the window a preemptive generation could overlap, so it is the number
        that prices the decision to leave preemptive generation off.
    ``eou_to_llm_first_token`` / ``llm_ttft``
        From end of speech, and from the start of the model call, to the first text delta.
    ``eou_to_guard_release`` / ``guard_hold``
        To the first vetted sentence leaving the output guard, and the time the guard held it
        after the first token (it releases a sentence only once the next one has begun).
    ``ack``
        The model's voicing of an owed move (an ``intent`` turn; before R1-Q, the
        acknowledgement before the owed line): seconds from the model call to its end,
        with the outcome (``done``, ``cutoff`` or ``failed``) as the category.
    ``eou_to_tts_first_frame`` / ``tts_ttfb``
        To the first audio frame the TTS node produced, and its time from the first text.
    ``eou_to_first_audio``
        The headline: end of speech to the agent's audio starting.  Its category is the turn
        kind (``llm_reply``, ``intent``, ``say_only`` or ``reply``; ``structured`` for every turn of a
        structured interview, ``r1_structured_session``).  Every valid value
        is also kept, with its phase, for ``first_audio_p95_ms`` (see below).
    ``eou_to_reply_lost``
        A reply the SDK cancelled before the candidate heard any of it: end of speech to the
        moment it was cancelled.  The turn never reaches ``eou_to_first_audio``, and a turn
        that outlasts the candidate's patience is exactly the one that must not vanish from the
        p95, so this is kept as a LOWER BOUND of that turn's latency (the real wait is longer:
        the candidate was still waiting).  Its category is the turn kind.
    ``say_to_first_audio``
        A scripted line: from ``say`` to its audio starting, the line id as the category.
    ``final_to_turn_hook``
        The last final transcript of the turn to ``on_user_turn_completed`` (category: the
        anchor kind), reported when a final was seen and the anchor is another (with the final
        as the anchor, ``eou_to_turn_hook`` is this gap).  Owner decision 2026-10-30: this is the
        head start a speculative end-intent classification gets before the hook waits for it.

    Two more segments of the end-intent classifier are emitted by ``r1_session`` itself, on the
    same ``emit`` callback and the same schema (stage, seconds, category, phase, turn index):
    ``end_intent_call`` (one model call, start to verdict; the category is the verdict, or
    ``timeout``, ``error`` or ``parse_failed``) and ``end_intent_wait`` (how long the turn hook
    waited for it; ``reused`` for a call started at the final, ``at_hook`` otherwise).  None of
    the three is read by ``stage_a_report``; the hook's wait already shows in the headline.
    M032 S5's transition bridge (off by default) adds ``transition_bridge`` the same way: its
    compose call, start to result, with ``spoken``, ``dropped``, ``superseded``, ``timeout`` or
    ``error`` as the category; the reaction's own audio start is ``say_to_first_audio``
    (``transition_bridge``).
    """

    def __init__(self, clock: Callable[[], float], emit: Emit) -> None:
        self._clock = clock
        self._emit = emit
        self._speaking = False
        self._stop_at: float | None = None
        self._final_at: float | None = None
        self._turn: _Turn | None = None
        self._seq = 0
        self._recent: deque[_Turn] = deque(maxlen=_RECENT_TURNS)
        self._says: dict[str, tuple[float, str, str]] = {}
        # (phase, seconds) of every headline ``eou_to_first_audio`` that passed the same
        # validity test as a logged segment, plus the lower bound of every turn whose reply was
        # lost: the input of ``first_audio_p95_ms``.
        self._headline: deque[tuple[str, float]] = deque(maxlen=_MAX_HEADLINE_SAMPLES)
        self._lost: deque[str] = deque(maxlen=_MAX_HEADLINE_SAMPLES)  # the phase of each
        self._summary_samples: dict[tuple[str, str], deque[float]] = {}
        self._summary_anchors: dict[str, dict[str, int]] = {}

    # ------------------------------------------------------------------ candidate side

    def note_user_state(self, state: str) -> None:
        """Track the candidate's speaking state; the last stop before a turn is its anchor."""
        if state == "speaking":
            self._speaking = True
            self._stop_at = None  # speech resumed: the earlier stop was a pause, not the end
        elif self._speaking:
            self._speaking = False
            self._stop_at = self._clock()

    def note_final(self) -> None:
        """A final transcript arrived: the fallback anchor when no speech stop was seen."""
        self._final_at = self._clock()

    def begin_turn(self, index: int | None, phase: str, kind: str = "reply") -> None:
        """The SDK handed the turn to the agent (``on_user_turn_completed``): open its record."""
        now = self._clock()
        if self._stop_at is not None:
            anchor, how = self._stop_at, "vad"
        elif self._final_at is not None:
            anchor, how = self._final_at, "final"
        else:
            anchor, how = now, "hook"
        anchors = self._summary_anchors.setdefault(phase, {})
        anchors[how] = anchors.get(how, 0) + 1
        final_at = self._final_at
        self._stop_at = None
        self._final_at = None
        self._seq += 1
        turn = _Turn(
            index=index,
            phase=phase,
            anchor=min(anchor, now),
            anchor_kind=how,
            kind=kind,
            seq=self._seq,
        )
        turn.marks["hook"] = now
        self._turn = turn
        self._recent.append(turn)
        self._report("eou_to_turn_hook", now - turn.anchor, turn, category=how)
        if final_at is not None and how != "final":
            # With the final as the anchor, ``eou_to_turn_hook`` already is this gap.
            self._report("final_to_turn_hook", now - min(final_at, now), turn, category=how)

    def set_kind(self, kind: str) -> None:
        """Record what the turn turned out to be (the engine's mode), for the headline."""
        if self._turn is not None:
            self._turn.kind = kind

    def held(self) -> None:
        """FACE hook: the open turn was held (no reply is coming): it closes as ``held`` and never
        enters the p95 (no first audio, no lost-reply sample)."""
        turn = self._turn
        if turn is not None and "first_audio" not in turn.marks:
            turn.kind = "held"
            turn.lost = True
            self._turn = None

    def open_turn_id(self) -> int | None:
        """The running number of the open turn, for ``reply_lost`` to find it again later."""
        return None if self._turn is None else self._turn.seq

    def reply_lost(self, turn_id: int | None) -> None:
        """The reply to turn ``turn_id`` was cancelled before the candidate heard any of it.

        Without this the turn would simply never be measured: ``first_audio`` is the only thing
        that adds a headline sample, so the turns whose reply was cancelled while the candidate
        waited (the dead air of the owner's 4/10 session) would be missing from the p95 that the
        gate compares with 3 s, and a session in which the candidate sat through silence could
        pass.  The seconds from the end of speech to the cancellation are added as a sample and
        logged as ``eou_to_reply_lost``.  It is a lower bound (the wait went on after the
        cancellation, into the next reply), which is the safe side for a percentile.  A turn is
        counted once, and never together with a first audio of its own.
        """
        if turn_id is None:
            return
        turn = next((item for item in reversed(self._recent) if item.seq == turn_id), None)
        if turn is None or turn.lost or "first_audio" in turn.marks:
            return
        now = self._clock()
        turn.lost = True
        turn.marks["lost"] = now
        seconds = now - turn.anchor
        if _valid_segment(seconds):
            self._headline.append((turn.phase, seconds))
            self._lost.append(turn.phase)
            self._report("eou_to_reply_lost", seconds, turn)

    def replies_lost(self, phase: str | None = GATE_PHASE) -> int:
        """How many of the ``first_audio_samples`` of ``phase`` are lower bounds of a lost reply."""
        return sum(1 for ph in self._lost if phase is None or ph == phase)

    # --------------------------------------------------------------------- reply side

    def mark(self, stage: str, outcome: str | None = None) -> None:
        """Stamp ``stage`` for the open turn (the first stamp wins) and report its segments."""
        turn = self._turn
        if turn is None or stage in turn.marks:
            return
        if turn.lost and stage == "first_audio":
            return  # its reply was cancelled: whatever plays now is not that reply
        now = self._clock()
        turn.marks[stage] = now
        marks = turn.marks
        if stage == "llm_first_token":
            self._report("eou_to_llm_first_token", now - turn.anchor, turn)
            if "llm_start" in marks:
                self._report("llm_ttft", now - marks["llm_start"], turn)
        elif stage == "guard_release":
            self._report("eou_to_guard_release", now - turn.anchor, turn)
            if "llm_first_token" in marks:
                self._report("guard_hold", now - marks["llm_first_token"], turn)
        elif stage == "ack":
            start = marks.get("llm_start")
            if start is not None:
                self._report("ack", now - start, turn, category=outcome or "done")
        elif stage == "tts_first_frame":
            self._report("eou_to_tts_first_frame", now - turn.anchor, turn)
            if "tts_first_text" in marks:
                self._report("tts_ttfb", now - marks["tts_first_text"], turn)
        elif stage == "first_audio":
            seconds = now - turn.anchor
            self._report("eou_to_first_audio", seconds, turn)
            if _valid_segment(seconds):
                self._headline.append((turn.phase, seconds))

    def first_audio(self) -> None:
        """The agent's audio for the open turn started playing."""
        self.mark("first_audio")

    # ----------------------------------------------------------------- the session's p95

    def first_audio_samples(self, phase: str | None = GATE_PHASE) -> int:
        """How many turns the p95 of ``phase`` is built from (``None``: every phase).

        Turns that reached their first audio, and turns whose reply was cancelled before any
        audio (``reply_lost``: ``replies_lost`` says how many of them).
        """
        return sum(1 for ph, _ in self._headline if phase is None or ph == phase)

    def first_audio_p95_seconds(
        self, phase: str | None = GATE_PHASE, *, min_samples: int = GATE_MIN_SAMPLES
    ) -> float | None:
        """The nearest-rank p95 of end of speech to first audio, in seconds.

        ``None`` when fewer than ``min_samples`` turns of ``phase`` were measured (``None`` as
        ``phase`` takes every phase, for information).  An unknown stays unknown: a session
        that was barely measured must not be able to look fast.  A turn whose reply was
        cancelled before any audio counts with the seconds it had waited by then (a lower
        bound), so the slowest turns cannot drop out of the percentile by never being heard.
        """
        values = [seconds for ph, seconds in self._headline if phase is None or ph == phase]
        if len(values) < max(1, min_samples):
            return None
        return percentile(values, 95)

    def first_audio_p95_ms(
        self, phase: str | None = GATE_PHASE, *, min_samples: int = GATE_MIN_SAMPLES
    ) -> int | None:
        """``first_audio_p95_seconds`` in whole milliseconds: the unit of the API's gate.

        This is the number posted as ``session_facts.first_audio_p95_ms``.  The default is the
        gate's own reading: role-play turns only, at least 8 of them (``GATE_MIN_SAMPLES``).
        """
        seconds = self.first_audio_p95_seconds(phase, min_samples=min_samples)
        return None if seconds is None else int(round(seconds * 1000.0))

    def summary(self, phase: str | None = None) -> dict[str, Any]:
        """Return stage statistics, anchor counts and lost replies for one phase or all.

        Stage values are rounded seconds with nearest-rank percentiles; the first-audio
        headline includes lost-reply lower bounds and their count.
        """
        return _summary(self._summary_samples, self._summary_anchors, phase)

    def summary_all(self) -> dict[str, Any]:
        """Return ``summary`` for every measured phase and the combined ``all`` phase."""
        return _summaries(self._summary_samples, self._summary_anchors)

    # ------------------------------------------------------------------ scripted lines

    def say_created(self, speech_id: str, label: str, phase: str) -> None:
        """A scripted line was handed to ``say``; ``label`` is its reviewed line id."""
        self._says[speech_id] = (self._clock(), label, phase)
        while len(self._says) > _MAX_PENDING_SAYS:
            self._says.pop(next(iter(self._says)))

    def say_audio(self, speech_id: str) -> bool:
        """The scripted line's audio started.  False when ``speech_id`` is not a tracked line."""
        entry = self._says.pop(speech_id, None)
        if entry is None:
            return False
        created, label, phase = entry
        self._emit_checked(
            "say_to_first_audio", self._clock() - created, category=label, phase=phase, index=None
        )
        return True

    def say_done(self, speech_id: str) -> None:
        """Forget a line whose audio never started (it was interrupted or failed first)."""
        self._says.pop(speech_id, None)

    # ----------------------------------------------------------------------- internals

    def _report(
        self, schema: str, seconds: float, turn: _Turn, *, category: str | None = None
    ) -> None:
        self._emit_checked(
            schema,
            seconds,
            category=category or turn.kind,
            phase=turn.phase,
            index=turn.index,
        )

    def _emit_checked(
        self, schema: str, seconds: float, *, category: str, phase: str, index: int | None
    ) -> None:
        if not _valid_segment(seconds):
            return
        if schema in SUMMARY_SCHEMAS:
            self._summary_samples.setdefault(
                (schema, phase), deque(maxlen=_MAX_HEADLINE_SAMPLES)
            ).append(round(seconds, 3))
        self._emit(schema, seconds, category=category, phase=phase, turn_index=index)


# ------------------------------------------------------------------- playback silence


@dataclass(frozen=True)
class Playback:
    """One finished agent playback: seconds and a count, never text or an identifier."""

    finished_at: float  # wall clock, when its audio stopped (a cut one: at the latest, see below)
    played_seconds: float  # the audio that played (the room's ``playback_position``)
    silence_seconds: float  # wall time inside the playback that nothing accounts for
    paused_seconds: float  # wall time the candidate's voice held it
    resumes: int  # times it was paused and picked up again
    interrupted: bool


class PlaybackMeter:
    """Reckon each agent playback from ``playback_started``, ``playback_finished`` and its pauses.

    Silence is ``finish - first frame - played - paused``: the wall time nothing accounts for.  That
    is the wait before a later speech fragment and the thinking filler's wait.  The room reports
    most lines finished 0.1-0.25 s late, so a line with no silence in it reads about that, not 0.

    The candidate's voice only pauses a line (``resume_false_interruption``: it may be a cough).  The
    cut comes when their speech is transcribed, often after they have finished, and only then does
    the room report the line finished.  So a line cut while paused stopped at the pause, not at that
    report, and everything since is ``paused_seconds``, kept out of the silence.  The room also
    counts what the pause dropped from its queue as played, about 0.25 s: start plus played is no
    end either, and the silence of a paused line reads that much low.

    So the end of a cut line is the LATEST its audio can have stopped, not when it did.  Nothing here
    sees the frames: a line waiting for its next fragment when it was paused, or when R1 cut it with
    no pause at all (the filler, then ``TURN_DEADLINE_SECONDS``), had already gone quiet, and its end
    runs late by that silence.  ``silence_seconds`` is the most that can be.  Start plus played cannot
    correct it, because a gap mid-line would then read seconds early.

    The audio output plays one playback at a time, so one meter serves the whole session.  The room
    reports ``playback_started`` again after every resume: only the first is the first frame, and
    the rest count the resumes.
    """

    def __init__(self) -> None:
        self._first_frame_at: float | None = None
        self._resumes = 0
        self._paused_at: float | None = None
        self._paused_seconds = 0.0

    def started(self, created_at: Any) -> None:
        if self._first_frame_at is not None:
            self._resumes += 1
        elif _is_finite_number(created_at):
            self._first_frame_at = float(created_at)

    def paused(self, at: float) -> None:
        """The open playback's audio stopped here.  With none open, nothing was playing."""
        if self._first_frame_at is not None and self._paused_at is None:
            self._paused_at = at

    def resumed(self, at: float) -> None:
        """The paused line came back: it plays on, so that pause says nothing about its end."""
        if self._paused_at is not None:
            self._paused_seconds += max(0.0, at - self._paused_at)
            self._paused_at = None

    def finished(self, position: Any, *, interrupted: bool, now: float) -> Playback | None:
        """Close the playback; None when no frame of it ever played (nobody heard it)."""
        first_frame_at, resumes = self._first_frame_at, self._resumes
        paused_at, paused = self._paused_at, self._paused_seconds
        self._first_frame_at, self._resumes = None, 0
        self._paused_at, self._paused_seconds = None, 0.0
        if first_frame_at is None:
            return None
        played = float(position) if _is_finite_number(position) and position > 0 else 0.0
        if paused_at is not None:
            paused += max(0.0, now - paused_at)
        silence = max(0.0, now - first_frame_at - played - paused)
        # Not cut, the line ran out while paused: its queued tail played, so the report is the end.
        stopped_at = paused_at if interrupted and paused_at is not None else now
        return Playback(stopped_at, played, silence, paused, resumes, interrupted)


def _is_finite_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


# ------------------------------------------------------------ Stage A targets (plan 5.15)

# "end-of-speech -> first audio p50 <= 1.8 s, p95 <= 3.0 s; scripted lines start within 0.5 s".
STAGE_A_HEADLINE_P50_SEC = 1.8
STAGE_A_HEADLINE_P95_SEC = 3.0
STAGE_A_SCRIPTED_START_SEC = 0.5
HEADLINE_SCHEMA = "eou_to_first_audio"
# A reply cancelled before any audio: a lower bound of that turn's wait, counted with the headline.
LOST_SCHEMA = "eou_to_reply_lost"
SCRIPTED_SCHEMA = "say_to_first_audio"


def _finite(values: Iterable[Any]) -> list[float]:
    return [
        float(v)
        for v in values
        if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)
    ]


def percentile(values: Iterable[Any], q: float) -> float | None:
    """The nearest-rank percentile ``q`` (0-100) of the finite numbers in ``values``."""
    ordered = sorted(_finite(values))
    if not ordered:
        return None
    rank = max(1, math.ceil(q / 100.0 * len(ordered)))
    return ordered[min(rank, len(ordered)) - 1]


def latency_records(lines: Iterable[Any]) -> Iterator[Mapping[str, Any]]:
    """The ``r1_latency`` records in a log stream: JSON lines, or ``fly logs --json`` objects
    whose ``message`` is the JSON line.  Anything else is skipped."""
    for item in lines:
        record: Any = item
        if isinstance(item, (str, bytes)):
            try:
                record = json.loads(item)
            except ValueError:
                continue
        if isinstance(record, Mapping) and "error_type" not in record:
            message = record.get("message")
            if isinstance(message, str):
                try:
                    record = json.loads(message)
                except ValueError:
                    continue
        if (
            isinstance(record, Mapping)
            and record.get("component") == "r1"
            and record.get("error_type") == "r1_latency"
        ):
            yield record


def _summary(samples: Mapping, anchors: Mapping, phase: str | None) -> dict[str, Any]:
    """Return stages, anchors and lost counts for a phase, or all phases.

    ``stages`` maps schemas to n, p50, p90 and max; percentiles use nearest rank
    on seconds rounded to three decimals as logged.  The ``eou_to_first_audio``
    headline includes lost-reply lower bounds and their count in ``lost``.
    ``anchors`` counts vad, final and hook; top-level ``lost`` counts lost replies.
    """
    stages = {}

    def values(schema: str) -> list[float]:
        return [value for (name, ph), items in samples.items()
                if name == schema and (phase is None or ph == phase) for value in items]
    lost = values("eou_to_reply_lost")
    for schema in SUMMARY_SCHEMAS:
        items = values(schema)
        if schema == "eou_to_first_audio":
            items += lost
        if items:
            stage = {"n": len(items), "p50": percentile(items, 50),
                     "p90": percentile(items, 90), "max": max(items)}
            if schema == "eou_to_first_audio":
                stage["lost"] = len(lost)
            stages[schema] = stage
    counts = {kind: sum(counts.get(kind, 0) for ph, counts in anchors.items()
                        if phase is None or ph == phase) for kind in ("vad", "final", "hook")}
    return {"stages": stages, "anchors": counts, "lost": len(lost)}


def _summaries(samples: Mapping, anchors: Mapping) -> dict[str, Any]:
    """Return stage statistics, anchors and lost counts by phase and combined as ``all``."""
    phases = sorted({phase for _, phase in samples} | set(anchors))
    result = {phase: _summary(samples, anchors, phase) for phase in phases}
    if phases:
        result["all"] = _summary(samples, anchors, None)
    return result


def summary_from_records(lines: Iterable[Any]) -> dict[str, Any]:
    """Rebuild per-phase and combined stage statistics, anchors and lost counts from logs.

    Stage values are rounded seconds with nearest-rank percentiles; the first-audio
    headline includes lost-reply lower bounds and their count.
    """
    samples: dict[tuple[str, str], deque[float]] = {}
    anchors: dict[str, dict[str, int]] = {}
    for record in latency_records(lines):
        schema, phase = record.get("schema"), record.get("phase")
        if schema not in SUMMARY_SCHEMAS or not isinstance(phase, str):
            continue
        values = _finite([record.get("duration_sec")])
        if values:
            samples.setdefault(
                (schema, phase), deque(maxlen=_MAX_HEADLINE_SAMPLES)
            ).append(values[0])
        kind = record.get("error_category")
        if schema == "eou_to_turn_hook" and kind in ("vad", "final", "hook"):
            counts = anchors.setdefault(phase, {})
            counts[kind] = counts.get(kind, 0) + 1
    return _summaries(samples, anchors)


def stage_a_report(lines: Iterable[Any]) -> dict[str, Any]:
    """Judge a smoke session's log lines against the Stage A targets (plan 5.15 item 6).

    ``passes`` is True or False once the session produced at least one headline turn, and None
    when it produced none (nothing was measured, which is not a pass).
    """
    headline_values: list[Any] = []
    lost_values: list[Any] = []
    scripted_values: list[Any] = []
    for record in latency_records(lines):
        schema = record.get("schema")
        if schema == HEADLINE_SCHEMA:
            headline_values.append(record.get("duration_sec"))
        elif schema == LOST_SCHEMA:
            lost_values.append(record.get("duration_sec"))
        elif schema == SCRIPTED_SCHEMA:
            scripted_values.append(record.get("duration_sec"))
    # A cancelled reply is a turn the candidate waited through, measured up to the cancellation:
    # it counts with the headline (as the session's own p95 does), never instead of it.
    lost = _finite(lost_values)
    headline = _finite(headline_values) + lost
    scripted = _finite(scripted_values)
    p50 = percentile(headline, 50)
    p95 = percentile(headline, 95)
    scripted_p95 = percentile(scripted, 95)
    report: dict[str, Any] = {
        "headline_turns": len(headline),
        "lost_replies": len(lost),
        "headline_p50_sec": p50,
        "headline_p95_sec": p95,
        "headline_p50_ok": None if p50 is None else p50 <= STAGE_A_HEADLINE_P50_SEC,
        "headline_p95_ok": None if p95 is None else p95 <= STAGE_A_HEADLINE_P95_SEC,
        "scripted_lines": len(scripted),
        "scripted_p95_sec": scripted_p95,
        "scripted_ok": None if scripted_p95 is None else scripted_p95 <= STAGE_A_SCRIPTED_START_SEC,
        "targets": {
            "headline_p50_sec": STAGE_A_HEADLINE_P50_SEC,
            "headline_p95_sec": STAGE_A_HEADLINE_P95_SEC,
            "scripted_start_sec": STAGE_A_SCRIPTED_START_SEC,
        },
    }
    checks = [report["headline_p50_ok"], report["headline_p95_ok"], report["scripted_ok"]]
    if p50 is None:
        report["passes"] = None
    else:
        # A session with no scripted line measured is judged on the headline alone.
        report["passes"] = all(check for check in checks if check is not None)
    return report


def main(argv: Sequence[str] | None = None) -> int:
    """``fly logs --json | python r1_latency.py``: print the Stage A report; exit 0 pass,
    1 miss, 2 nothing measured.  ``--summary`` prints per-phase summaries instead."""
    if argv is not None and list(argv) == ["--summary"]:
        report = summary_from_records(sys.stdin)
        sys.stdout.write(json.dumps(report, indent=2, sort_keys=True) + "\n")
        return 0 if report else 2
    report = stage_a_report(sys.stdin)
    sys.stdout.write(json.dumps(report, indent=2, sort_keys=True) + "\n")
    passes = report["passes"]
    return 2 if passes is None else (0 if passes else 1)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
