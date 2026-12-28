"""Structured Lexy bots: the conductor, a pure state machine for one structured interview.

Design v3 sections 5.3, 5.5 (with 5.5.1 to 5.5.3), 5.6 and 5.7.  No LiveKit, no asyncio, no I/O,
no logging: the session (``r1_structured_session``) feeds it events and performs the actions it
returns, and a test or a simulation can drive it with a fake clock.

Driving it
----------
::

    c = Conductor(script, clock=clock, session_started_at=t0, first_name="Asha")
    c.start()                      # Lexy's first line is about to play: the I clock starts
    actions = c.begin()            # after the opening: TA introduction, agenda, first question
    loop:
        perform(actions); if any Finish in actions: stop
        wait for one of:
          a committed candidate turn  -> req = c.call_for(text)        (None, or a model call to make)
                                         result = run(req) or None      (None: late, invalid, failed)
                                         actions = c.on_turn(text, index, result)
          candidate silence of c.silence_wait() seconds -> actions = c.on_silence(never_heard=...)
          the deadline c.deadline_left() reaching 0      -> actions = c.on_deadline()
        side events at any time: c.pause() / c.resume() (any hold or disconnect), c.on_held_turn(i),
          c.on_rejoined() -> actions, c.on_camera_turn(answer) -> actions, c.on_reply_lost(),
          c.note_spoken_question(text) after a model-worded question was spoken.
    c.ledger(final=True)            # the LedgerV1 object the session posts

Actions (frozen dataclasses): ``SayLine`` (an ``S-*`` line of ``r1_structured_lines``),
``SayScript`` (a reused ``L-*`` line of ``r1_script``), ``SayText`` (TA text, an answer line, a camera
answer), ``WordMove`` (a model-worded follow-up or rewording, with its fixed fallback), ``EnterPhase``,
``NoAudioLadder`` and ``Finish``.  There are no model-worded reactions (R3-A): acknowledgements are the
fixed ``S-ACK`` variants.

One source of truth (round 3)
-----------------------------
With ``track_delivery`` (the session) the conductor keeps what must still be said: every event
stages its moves, and the session speaks ``current_prompt()`` and reports each line ``delivered``
(heard in full) or ``cut``.  After any disturbance (a cut, a hold, a rejoin, a model call that
came back after the position moved, a deadline) nothing queued is replayed: the session asks
``current_prompt()`` again, which returns only what is still true (a bridge or prompt not
delivered, the pending confirmation, or nothing).  A prompt that was not delivered is said again
on silence, with no ladder; a turn is routed by what had been heard when it began
(``route_turn``); no line is said a third time in a row (``about_to_say``).

Every sentence an action can make the session speak comes from ``r1_structured_lines``, the TA's
text in the pinned version, ``r1_script`` (reused lines named in ``SayScript``), or a model call
whose text the session checks with ``r1_structured_guard`` before speaking it.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field, replace
from typing import Any, Callable, Iterable, Mapping, Sequence

from r1_structured_estimate import (
    DEPTH_ORDER,
    estimate_minutes,
    estimate_structured,
    topic_estimate_seconds,
)
from r1_structured_prompts import (
    answer_select_messages,
    held_judge_messages,
    judge_messages,
    prepared_messages,
    requirement_points,
)
from r1_structured_script import StructuredScript, StructuredTopic

# ---- constants (design 5.5, 5.7, 5.8, 5.9) ----------------------------------------------------

# No time pressure (rulings 2026-12-25, R1.1): the one limit of a structured interview, on WALL time
# since Lexy's first line (pauses and holds count).  The bot's own maximum is no longer read.
SAFETY_STOP_SECONDS = 3600.0
# The structured worker's residency (r1_structured_session.STRUCTURED_RESIDENCY_SECONDS passes the
# same value; this default only serves pure tests and simulations).
RESIDENCY_SECONDS = 4680.0
# R1.9: the ledger's interview and topic seconds (the API accepts up to 4800 s).
LEDGER_SECONDS_MAX = 4800.0
# The previous API release's ledger limits (``interview_seconds`` <= 2200, topic ``seconds`` <= 1800).
# A ledger that API refuses is posted once more clamped to them (``old_api_ledger``), so a rollback of
# the API alone never costs a long interview its statuses or its verdict.  These two can go once no
# API release with those limits can be rolled back to.
OLD_API_INTERVIEW_SECONDS_MAX = 2200.0
OLD_API_TOPIC_SECONDS_MAX = 1800.0
# R1.9: ``pacing.effective_minutes`` is retired in place at this value (an older API requires it).
RETIRED_EFFECTIVE_MINUTES = 30
# R1.8: per topic, at most this many follow-ups (or rewordings) cut before they were heard give their
# count back; the next one cut still counts.
MAX_GIVE_BACKS = 2
CLOSING_RESERVE_SECONDS = 45.0  # the closing line(s)
EXIT_RESERVE_SECONDS = 150.0  # the closing and the exit, against the residency
WRAP_MIN_SECONDS = 60.0
WRAP_EXTRA_SECONDS = 30.0
TIME_GRACE_SECONDS = 45.0  # remaining <= 0 during a topic: the current answer still gets this
# The wrap-up's deadline waits for a candidate mid-turn at most this long past its own time.
WRAP_HARD_GRACE_SECONDS = 5.0
# The questions' hard cap comes this much before the closing must start, so the one cut-in line
# (S-TIME-SHORT), the TA closing note and L-CLOSE all end inside the limit.
HARD_CAP_MARGIN_SECONDS = 10.0
SILENCE_STEPS = (10.0, 15.0, 20.0)  # S-TAKE-TIME at 10 s, S-OFFER-REPEAT at 25 s, unanswered at 45 s
STILL_THERE_WAIT_SECONDS = 15.0
# After "Take your time." for a thinking request, the first silence step waits this long.
THINKING_WAIT_SECONDS = 20.0
CONFIRM_WAIT_SECONDS = 10.0
QUESTIONS_WAIT_SECONDS = 10.0
MAX_CANDIDATE_QUESTIONS = 3
MAX_ANSWER_LINES_SPOKEN = 2
MAX_REWORDINGS = 2
WORDS_REMEMBERED = 32  # round 6 (Z4): worded moves remembered for a cut reported after a newer decision
MAX_HOLDS = 2  # round 6 (Z6): the second turn with no answer moves on (never a third ask)
UNANSWERED_STREAK_FOR_PRESENCE = 2
JUDGE_TIMEOUT_SECONDS = 1.2
JUDGE_MAX_TOKENS = 160
SELECT_TIMEOUT_SECONDS = 1.2
SELECT_MAX_TOKENS = 60
WORDING_FIRST_TOKEN_SECONDS = 2.0
WORDING_MAX_TOKENS = 90
PREPARED_MAX_TOKENS = 140  # the same question inside a small JSON object
REACTION_RACE_SECONDS = 0.9  # unused since R3-A (no model-worded reactions); kept for importers
ACK_AFTER_SECONDS = 2.6  # no audio this long after the commit: a fixed S-ACK first
JUDGE_STARTS_PER_ROW = 4  # speculative starts per answer row (plus one at the commit)
# R3-C: a topic's own time budget, checked at a turn boundary (warm-ups and must-have checks too).
TOPIC_BUDGET_FACTOR = 1.5
TOPIC_BUDGET_MIN_SECONDS = 45.0
# Round 3 rule 2: an ask that was not delivered is said again after this much candidate silence
# (no ladder, no "Take your time.").
UNDELIVERED_WAIT_SECONDS = 2.0
THIN_WORDS = 12  # Light: a follow-up only for an answer under 12 substantive words
OPEN_ENDED_MIN_WORDS = 8
# Sim fixes S3: a first answer this long that the judge calls off topic is a partial answer.
LONG_ANSWER_WORDS = 40
HEARD_MAX_WORDS = 12
HEARD_MAX_CHARS = 120

MAX_FOLLOW_UPS = {"minimal": 1, "probing": 2, "deep_dive": 4}
MIN_FOLLOW_UPS_OK = {"minimal": 0, "probing": 1, "deep_dive": 2}
MAX_CLARIFICATIONS = {"minimal": 1, "probing": 2, "deep_dive": 2}

JUDGE_KINDS = (
    "answer", "clarify", "question_to_lexy", "eval_question", "refusal", "dont_know", "off_topic",
    "end_request", "instruction_to_lexy",
)
COVERAGES = ("none", "partial", "covered")
SELECT_TOPICS = ("pay", "dates", "location", "team", "process", "role", "other")
TOPIC_STATUSES = (
    "covered", "partial", "declined", "unanswered", "skipped_time", "skipped_gate", "not_reached", "ended_early",
)
LEDGER_FLAGS = (
    "judge_fallback", "not_understood", "injection_attempt", "time_cut", "candidate_question", "held_turns",
    "reply_lost",
)
END_REASONS = ("completed", "time", "gate_failed", "candidate_end", "candidate_left", "silence", "system")


def fold_reply(text: object) -> str:
    """Lower case, punctuation removed, spaces collapsed (the gate's and the stop phrase's fold)."""
    lowered = str(text or "").lower().replace("’", "'")
    no_marks = re.sub(r"[^\w\s]", "", lowered)
    return re.sub(r"\s+", " ", no_marks.replace("_", " ")).strip()


# Design 5.5.3 (V2-B3): the ONLY replies that confirm a must-have fail after the read-back.  The
# whole reply, folded, must be exactly one of these.  ``is_affirmation_only`` is never used.
STRICT_YES = frozenset(
    phrase
    for phrase in (
        "yes", "yeah", "yes it is", "yes that's right", "yes that is right", "that's right", "that is right",
        "right", "correct", "yes correct", "that's correct", "that is correct", "haan", "haan ji", "ji haan",
    )
)

_STRICT_YES_FOLDED = frozenset(fold_reply(phrase) for phrase in STRICT_YES)


def is_strict_yes(text: object) -> bool:
    """The whole reply, folded (lower case, punctuation removed, spaces collapsed), is one of
    ``STRICT_YES``.  Nothing else confirms (never ``is_affirmation_only``); a question mark never
    confirms ("yes?", "haan, sorry?" are listed as not confirmed, V2-B3)."""
    raw = str(text or "")
    if "?" in raw or "\uff1f" in raw:
        return False
    return fold_reply(raw) in _STRICT_YES_FOLDED


# Design 5.5 (M6): the replies to S-CONFIRM-END that end the interview (an explicit stop phrase).
STOP_PHRASES = frozenset(
    fold_reply(phrase)
    for phrase in (
        "yes stop", "yes, stop", "stop", "end it", "yes end it", "yes, end the interview", "end the interview",
        "yes stop the interview", "stop the interview", "yes please stop", "please stop", "yes stop it",
        "stop it", "yes end",
    )
)

# A request to end, read in code before any model call (the judge's ``end_request`` is the other).
# A request to end, read in code before any model call (review M1): only a SHORT WHOLE turn that
# asks to stop the interview or the call ("stop the interview", "end the call", "I want to stop here",
# "can we stop").  Bare leave / quit / end up / stop inside an answer never match; longer turns go
# to the judge, whose ``end_request`` also asks for the confirmation.
END_REQUEST_MAX_WORDS = 9
_END_REQUEST_RE = re.compile(
    r"^(?:(?:please|okay|ok|sorry|so|um|uh|actually|listen|lexy)\s+)*"
    r"(?:(?:i want to|i wanna|i'd like to|i would like to|i need to|can we|could we|can i|let's|lets|we can"
    r"|please)\s+)?"
    r"(?:stop|end)"
    r"(?:\s+(?:the|this)\s+(?:interview|call)|\s+(?:it\s+)?here|\s+now|\s+here\s+now)?"
    r"(?:\s+(?:please|now|then))*$"
)
# Replies to S-CONFIRM-END that only say "carry on": the open question once more, nothing judged.
CARRY_ON_REPLIES = frozenset(
    fold_reply(phrase)
    for phrase in (
        "no", "nope", "no thanks", "no thank you", "carry on", "continue", "no continue", "no carry on",
        "lets continue", "let's continue", "no let's continue", "go on", "no go on", "no sorry", "sorry no",
        "no no", "no please continue", "please continue",
    )
)
# Bare replies in the wrap-up that are never a candidate question (they do not use one up).
BARE_WRAP_REPLIES = frozenset(
    fold_reply(phrase)
    for phrase in ("yes", "yeah", "yep", "sure", "okay", "ok", "alright", "all right", "hmm", "um", "right",
                   "haan", "haan ji", "yes please", "one second", "just a second")
)
_QUESTION_LEAD_RE = re.compile(
    r"^(?:(?:and|so|also|okay|ok|um|uh|sorry|actually)\s+)*(?:what|when|where|which|who|whom|whose|why|how|is|are|was"
    r"|were|am|do|does|did|can|could|would|will|shall|should|may|might|have|has|tell me|i want to know|i would like"
    r" to know|i'd like to know|i wanted to ask|i wanted to know|i was wondering|any idea)\b"
)


def is_end_request(text: object) -> bool:
    """A short whole turn asking to stop the interview or the call (``_END_REQUEST_RE``)."""
    folded = fold_reply(text)
    return bool(folded) and len(folded.split()) <= END_REQUEST_MAX_WORDS and _END_REQUEST_RE.match(folded) is not None


def looks_like_question(text: object) -> bool:
    """A question mark, or a turn that opens like one (used when the answer selection failed)."""
    raw = str(text or "")
    return "?" in raw or "\uff1f" in raw or _QUESTION_LEAD_RE.search(fold_reply(raw)) is not None

# A yes to S-OFFER-REPEAT ("Would you like me to repeat the question?").
REPEAT_YES = frozenset(
    fold_reply(phrase)
    for phrase in (
        "yes", "yeah", "yes please", "please", "sure", "ok", "okay", "yes repeat", "please repeat",
        "repeat", "repeat please", "haan", "haan ji", "yes please repeat", "yes repeat it",
    )
)

_WORD_RE = re.compile(r"[A-Za-zÀ-ɏ0-9']+")
_FILLER_WORDS = frozenset(
    {"um", "uh", "hmm", "hm", "mm", "like", "so", "and", "the", "a", "an", "i", "is", "it", "to", "of", "yeah",
     "yes", "okay", "ok", "well", "you", "know", "basically", "actually"}
)


def content_words(text: str) -> int:
    """Substantive words: words that are not fillers or function words."""
    return sum(1 for word in _WORD_RE.findall(str(text or "").lower()) if word not in _FILLER_WORDS)


# ---- the readers the conductor uses before any model call --------------------------------------


@dataclass(frozen=True)
class TurnReaders:
    """Pure readers of a candidate turn.  The session passes the real ones (``r1_icebreaker`` and
    ``r1_session``); tests may pass their own."""

    is_thinking: Callable[[str], bool]
    is_repeat_request: Callable[[str], bool]
    is_no_questions: Callable[[str], bool]


_REPEAT_RE = re.compile(
    r"\b(?:repeat|say (?:that|it|the question) again|come again|pardon|one more time|once more"
    r"|(?:did not|didn't|didnt|couldn't|couldnt|could not) (?:catch|hear|get) (?:that|it|you|the question))\b"
)
_THINK_RE = re.compile(
    r"^(?:(?:um|uh|hmm|okay|ok|so|well)\s+)*(?:let me think|let me recall|let me remember"
    r"|give me a (?:second|sec|moment|minute)|one (?:second|sec|moment|minute)"
    r"|just a (?:second|sec|moment|minute)|i need a (?:second|moment|minute)|i'?m thinking)\b"
)
_NO_QUESTIONS_RE = re.compile(
    r"^(?:(?:no|nope|nothing|not really|none|that'?s all|that'?s it|i'?m good|i am good|all good|all clear)"
    r"(?:\s+|$))+(?:(?:questions?|thanks?|thank you|else|from my side|for now|from me|so far|really|right now)"
    r"(?:\s+|$))*$"
)


def _local_is_repeat_request(text: str) -> bool:
    folded = str(text or "").lower().replace("\u2019", "'")
    return len(folded.split()) <= 14 and _REPEAT_RE.search(folded) is not None


def _local_is_thinking(text: str) -> bool:
    raw = str(text or "")
    folded = re.sub(r"[^\w\s']", " ", raw.lower().replace("\u2019", "'")).strip()
    return "?" not in raw and len(folded.split()) <= 12 and _THINK_RE.search(folded) is not None


def _local_is_no_questions(text: str) -> bool:
    raw = str(text or "")
    folded = re.sub(r"\s+", " ", re.sub(r"[^\w\s']", " ", raw.lower().replace("\u2019", "'"))).strip()
    return "?" not in raw and bool(folded) and _NO_QUESTIONS_RE.match(folded) is not None


def default_readers() -> TurnReaders:
    """Plain readers kept in this module (it imports no session code).  The session passes the
    production readers of ``r1_session`` and ``r1_icebreaker`` instead."""
    return TurnReaders(
        is_thinking=_local_is_thinking,
        is_repeat_request=_local_is_repeat_request,
        is_no_questions=_local_is_no_questions,
    )


# ---- model results -----------------------------------------------------------------------------


@dataclass(frozen=True)
class JudgeResult:
    kind: str = "answer"
    coverage: str = "partial"
    missing: tuple[int, ...] = ()
    criteria: str | None = None
    gate: str | None = None
    changed_answer: bool = False
    heard: str | None = None
    thin: bool = False
    fallback: bool = False


@dataclass(frozen=True)
class SelectResult:
    lines: tuple[int, ...] = ()
    topic: str = "other"
    is_question: bool = True
    fallback: bool = False


def judge_fallback(points: int, last_answer: str) -> JudgeResult:
    """Design 5.5.2: invalid, late or truncated reads as a partial answer that never fails a gate."""
    return JudgeResult(
        kind="answer",
        coverage="partial",
        missing=tuple(range(1, points + 1)),
        criteria="unclear",
        gate="unclear",
        changed_answer=False,
        heard=None,
        thin=content_words(last_answer) < THIN_WORDS,
        fallback=True,
    )


def _json_object(raw: Any) -> Mapping[str, Any] | None:
    if isinstance(raw, Mapping):
        return raw
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*|\s*```\Z", "", text)
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        value = json.loads(text[start:end + 1])
    except ValueError:
        return None
    return value if isinstance(value, Mapping) else None


def _parse_judge(raw: Any, *, points: int, last_answer: str) -> JudgeResult:
    """The judge's JSON, checked field by field; anything invalid is the fallback."""
    data = _json_object(raw)
    if data is None:
        return judge_fallback(points, last_answer)
    kind = data.get("kind")
    coverage = data.get("coverage")
    missing = data.get("missing", [])
    criteria = data.get("criteria")
    gate = data.get("gate")
    heard = data.get("heard")
    changed = data.get("changed_answer", False)
    thin = data.get("thin", content_words(last_answer) < THIN_WORDS)
    if (
        kind not in JUDGE_KINDS
        or coverage not in COVERAGES
        or not isinstance(missing, list)
        or criteria not in ("yes", "no", "unclear", None, "null")
        or gate not in ("pass", "fail", "unclear", None, "null")
        or not isinstance(changed, bool)
        or not isinstance(thin, bool)
        or (heard is not None and not isinstance(heard, str))
    ):
        return judge_fallback(points, last_answer)
    numbers = tuple(sorted({n for n in missing if isinstance(n, int) and not isinstance(n, bool) and 1 <= n <= points}))
    return JudgeResult(
        kind=kind,
        coverage=coverage,
        missing=numbers,
        criteria=None if criteria in (None, "null") else criteria,
        gate=None if gate in (None, "null") else gate,
        changed_answer=changed,
        heard=(heard.strip() or None) if isinstance(heard, str) and heard.strip().lower() != "null" else None,
        thin=thin,
    )


def parse_judge(raw: Any, answer: str = "", *, points: int = 0) -> dict[str, Any]:
    """The judge's raw output (str, mapping or None) as a reading (a dict with the keys of 5.5.2
    and ``judge_fallback``); anything invalid, late or truncated is the fallback."""
    result = judge_fallback(points, answer) if raw is None else _parse_judge(raw, points=points, last_answer=answer)
    return {
        "kind": result.kind,
        "coverage": result.coverage,
        "missing": list(result.missing),
        "criteria": result.criteria,
        "gate": result.gate,
        "changed_answer": result.changed_answer,
        "heard": result.heard,
        "thin": result.thin,
        "judge_fallback": result.fallback,
    }


def accept_prepared(raw: Any, *, missing: Sequence[int], asked: Iterable[str]) -> tuple[str, str]:
    """``(question, reason)``: a follow-up written while the judge read the same answer, or '' and why
    not.  Its point must be one the judge calls missing; when nothing is missing it must have none
    (one level deeper), so it never asks about a point already answered.  The caller has checked that
    the judge read an answer, and runs its own checks on the words."""
    data = _json_object(raw)
    question = data.get("question") if data is not None else None
    if data is None or "point" not in data or not isinstance(question, str) or not question.strip():
        return "", "invalid"
    point = data["point"]
    if point is None:
        agreed = not missing
    else:
        agreed = isinstance(point, int) and not isinstance(point, bool) and point in missing
    if not agreed:
        return "", "point"
    if fold_reply(question) in {fold_reply(q) for q in asked}:
        return "", "asked_before"
    return question.strip(), "accepted"


def parse_select(raw: Any, *, line_ids: Iterable[int]) -> SelectResult:
    """The answer selection's JSON: at most two known line numbers; invalid is the fallback (none)."""
    data = _json_object(raw)
    if data is None:
        return SelectResult(fallback=True)
    lines = data.get("lines")
    topic = data.get("topic", "other")
    is_question = data.get("is_question", True)
    known = set(line_ids)
    if not isinstance(lines, list) or topic not in SELECT_TOPICS or not isinstance(is_question, bool):
        return SelectResult(fallback=True)
    chosen: list[int] = []
    for number in lines:
        if isinstance(number, int) and not isinstance(number, bool) and number in known and number not in chosen:
            chosen.append(number)
    return SelectResult(lines=tuple(chosen[:MAX_ANSWER_LINES_SPOKEN]), topic=topic, is_question=is_question)


# ---- actions -----------------------------------------------------------------------------------


@dataclass(frozen=True)
class SayLine:
    """An ``S-*`` line of ``r1_structured_lines``."""

    line_id: str
    values: tuple[tuple[str, str], ...] = ()
    variant: int = 0
    interruptible: bool = False
    topic_id: str | None = None
    # The words inside come from the model (a restate of a model-worded question): listed in
    # ``lexy_model_turns``.
    model: bool = False

    kind = "line"
    purpose = None
    outcome = None

    @property
    def text(self) -> str | None:
        """The line as spoken (None when a value is missing)."""
        from r1_structured_lines import render

        try:
            return render(self.line_id, dict(self.values), variant=self.variant)
        except KeyError:
            return None


@dataclass(frozen=True)
class SayScript:
    """A reused line of ``r1_script`` (``L-SIL-END``), spoken through ``R1Interview.say``."""

    line_id: str

    kind = "line"
    text = None
    topic_id = None
    purpose = None
    outcome = None


@dataclass(frozen=True)
class SayText:
    """Text spoken as written: ``source`` is ``ta`` (the TA's text from the pinned version),
    ``answer_line`` (a facts or job-description line) or ``camera`` (a fixed camera answer)."""

    text: str
    marker: str
    source: str
    interruptible: bool = True
    is_question: bool = False
    topic_id: str | None = None
    model: bool = False  # a repeat or restate of a model-worded question

    line_id = None
    outcome = None

    @property
    def kind(self) -> str:
        """``ta`` (the TA's text or an answer line, read as written); a camera answer is ``worded``
        (a short answer under the sight facts, checked in statement mode)."""
        return "worded" if self.source == "camera" else "ta"

    @property
    def purpose(self) -> str | None:
        return "camera" if self.source == "camera" else None


@dataclass(frozen=True)
class WordMove:
    """A model-worded follow-up or rewording (question mode), else ``fallback`` as written.

    Sim fixes S1: ``clarify`` marks a follow-up on a yes/no criteria topic (a clarification): it is
    worded with the ``CLARIFY`` note, must pass ``clarification_refusal`` as well, and falls back to
    ``S-CLARIFY-YES-NO``; it is counted, given back, audited and spoken as a follow-up."""

    move: str  # follow_up | reword
    topic_id: str
    focus: tuple[int, ...]
    fallback: SayLine | SayText
    clarify: bool = False
    seq: int = 0  # review R7: the clarification's sequence number in the interview (its log key)

    kind = "worded"
    line_id = None
    text = None
    outcome = None

    @property
    def purpose(self) -> str:
        return self.move


@dataclass(frozen=True)
class EnterPhase:
    phase: str  # intro | qualify | core | wrapup | closing

    kind = "phase"
    line_id = None
    text = None
    topic_id = None
    purpose = None
    outcome = None


@dataclass(frozen=True)
class NoAudioLadder:
    """The never-heard ladder (``L-SIL-NOAUDIO``, 30 s, ``L-SIL-END-NOAUDIO``), run by the session."""

    kind = "line"
    line_id = "L-SIL-NOAUDIO"
    text = None
    topic_id = None
    purpose = None
    outcome = None


@dataclass(frozen=True)
class Finish:
    outcome: str  # complete | candidate_left
    end_reason: str

    kind = "end"
    line_id = None
    text = None
    topic_id = None
    purpose = None


Action = SayLine | SayScript | SayText | WordMove | EnterPhase | NoAudioLadder | Finish


@dataclass(frozen=True)
class CallRequest:
    """A model call the session must make before ``on_turn``: ``judge`` or ``select``."""

    kind: str
    messages: list[dict[str, str]]
    timeout: float
    max_tokens: int
    key: str


# ---- per-topic state ---------------------------------------------------------------------------


@dataclass
class TopicState:
    topic: StructuredTopic
    depth_used: str
    status: str = "not_reached"
    asked: bool = False
    follow_ups: int = 0
    clarifications: int = 0
    rewordings: int = 0
    repeats: int = 0
    holds: int = 0
    answers: list[str] = field(default_factory=list)
    missing: tuple[int, ...] = ()
    coverage: str = "none"
    live_gate: str | None = None
    flags: set[str] = field(default_factory=set)
    first_turn: int | None = None
    last_turn: int | None = None
    started_at: float | None = None  # on the I clock
    seconds: float = 0.0
    questions: list[str] = field(default_factory=list)  # what Lexy asked on this topic, in order
    lost: int = 0
    given_back: dict[str, int] = field(default_factory=dict)  # R1.8: give-backs by move ("follow_up", "reword")
    readback_done: bool = False  # the one read-back of a must-have check was said
    model_question: bool = False  # the open question was worded by the model
    ask_heard: bool = False  # the candidate heard the first ask (delivered, or cut by their answer)
    answer_at: dict[int, int] = field(default_factory=dict)  # transcript index -> position in answers
    # Round 6 (Z5): the last question delivered on this topic was a yes/no question (a late bare
    # "Yes." then answers it).  A read-back is never one: its "yes" is never taken as an answer.
    last_prompt_yes_no: bool = False

    @property
    def id(self) -> str:
        return self.topic.id

    @property
    def open_question(self) -> str:
        return self.questions[-1] if self.questions else self.topic.question


# ---- the conductor -----------------------------------------------------------------------------


class Conductor:
    """One structured interview's moves.  Every public method is synchronous and pure apart from
    reading ``clock``; none raises on any candidate input."""

    def __init__(
        self,
        script: StructuredScript,
        *,
        clock: Callable[[], float],
        first_name: str = "",
        worker_started_at: float | None = None,
        session_started_at: float | None = None,
        readers: TurnReaders | None = None,
        residency_seconds: float = RESIDENCY_SECONDS,
        track_delivery: bool = False,
    ) -> None:
        """``worker_started_at`` (alias ``session_started_at``) is when the worker started, on
        ``clock``; the I clock starts now (Lexy's first line) unless ``mark_first_line`` moves it.

        ``track_delivery`` (the session sets it): a line counts as said only when the session
        reports it ``delivered``; until then it stays owed and ``current_prompt`` returns it.  Off
        (pure tests and simulations), every move an event returns is taken as said at once."""
        self.script = script
        self._clock = clock
        started = worker_started_at if worker_started_at is not None else session_started_at
        self._session_started_at = clock() if started is None else float(started)
        self._first_name = first_name or ""
        self._readers = readers
        self._residency = float(residency_seconds)
        self._topics: list[TopicState] = [TopicState(t, t.depth) for t in script.all_topics()]
        self._by_id = {state.id: state for state in self._topics}
        self.phase = "opening"
        self._cursor = -1  # index into _topics of the open topic
        self._current: TopicState | None = None
        self._section_spoken: set[str] = set()
        self._awaiting: str | None = None
        self._silence_step = 0
        self._unanswered_streak = 0
        self._questions_answered = 0
        self._started_at: float | None = clock()
        self._silence_seen = 0.0
        self._last_word: WordMove | None = None
        self._lost_move: WordMove | None = None
        self._thinking_wait = False
        self._end_confirm_declined = False
        self._recent_lines: list[str] = []
        self.loop_breaks = 0
        self._model_turns: list[int] = []
        self._clarify_seq = 0  # review R7: clarifications issued so far (each move's log key)
        self._forced_close_left: Callable[[], float] | None = None
        self._paused_at: float | None = None
        self._paused_total = 0.0
        self._time_state = "ok"
        self._downgrades = 0
        self._skipped_for_time = 0
        self._time_cut = False
        self._gate_status = "not_run"
        self._gate_failed_topic: str | None = None
        self._gate_confirmed = False
        self._gate_heard: str | None = None
        self._gate_pending: tuple[TopicState, str] | None = None
        self.rated_part_reached = False
        self.end_reason: str | None = None
        self.finished = False
        self._ack_variant = 0
        self._decline_variant = 0
        self._classified: tuple[str, str] | None = None
        self._seq = 0
        self._held_turns = 0
        self._frozen_seconds: float | None = None
        # ---- round 3: the conductor is the single source of truth for what must be said ----
        self._track = bool(track_delivery)
        # What must still be said, in order: leads (acknowledgements and other one-off lines,
        # dropped after any disturbance), bridges (section, time and wrap lines, kept until said),
        # the prompt (the current question), the ending.
        self._staged: list[Action] = []
        self._prompt: Action | None = None
        self._prompt_token = 0
        self._prompt_delivered = True
        self._prompt_topic: str | None = None
        self._token_topics: dict[int, str | None] = {0: None}
        self._last_heard = 0  # the token of the latest prompt the candidate heard in full
        self._retracted: set[int] = set()  # undelivered worded moves whose count was given back
        self._turn_routed = False
        self._turn_unheard = False
        self._turn_index: int | None = None
        self._ack_next = 0
        self.version = 0  # bumped whenever what must be said changes
        # Round 4 (X2): the prompt was cut by the candidate's own turn after its audio began; that
        # turn is judged against it (heard for that turn), and the topic heard before it.
        self._prompt_cut_heard = False
        self._turn_provisional = False
        self._provisional_topic: str | None = None
        self._hold_restate: list[Action] = []  # the restate the last hold's end staged
        self._saying: Action | None = None  # the move ``about_to_say`` last cleared
        self._unrecorded: list[Action] = []  # hold and rejoin restates: outside the loop breaker
        self._worded_asks: dict[str, str] = {}  # R5-A: checked rewordings of first asks, by topic
        # Round 6 (Z4): the worded moves issued lately, and those heard, so a cut reported after a
        # newer decision superseded the move still gives its count back (once, never for one heard).
        self._words_issued: list[WordMove] = []
        self._words_heard: list[WordMove] = []
        self._instruction_turn = False  # round 7 (F4): the turn being judged is an instruction to Lexy

    # -- clocks ---------------------------------------------------------------------------------

    def mark_first_line(self) -> None:
        """Lexy's first line is about to play: the I clock starts now (the session builds the
        conductor before the candidate joins)."""
        self._started_at = self._clock()
        self._paused_total = 0.0
        self._paused_at = None

    def interview_seconds(self) -> float:
        """I: wall time since ``start`` minus pauses (0 before ``start``); it stops when the
        interview ends (the closing is decided)."""
        if self._frozen_seconds is not None:
            return self._frozen_seconds
        if self._started_at is None:
            return 0.0
        now = self._clock()
        paused = self._paused_total + (now - self._paused_at if self._paused_at is not None else 0.0)
        return max(0.0, now - self._started_at - paused)

    def session_elapsed(self) -> float:
        return max(0.0, self._clock() - self._session_started_at)

    def wall_seconds(self) -> float:
        """Wall time since Lexy's first line (``mark_first_line``; until then since the conductor
        was built).  Unlike I it never stops: pauses, holds and disconnects count, so they cannot
        stretch the interview past ``SAFETY_STOP_SECONDS`` (R1.1)."""
        if self._started_at is None:
            return 0.0
        return max(0.0, self._clock() - self._started_at)

    def pause(self) -> None:
        """A hold or a disconnect began: the I clock and the topic's time stop (idempotent)."""
        if self._paused_at is None:
            self._paused_at = self._clock()

    def resume(self) -> None:
        """The hold or the disconnect ended (idempotent)."""
        if self._paused_at is not None:
            self._paused_total += max(0.0, self._clock() - self._paused_at)
            self._paused_at = None

    @property
    def paused(self) -> bool:
        return self._paused_at is not None

    def _wrap_reserve(self) -> float:
        wrap = sum(state.topic.estimate_seconds or topic_estimate_seconds(state.topic.kind, state.topic.depth)
                   for state in self._topics if state.topic.block == "wrapup")
        return max(WRAP_MIN_SECONDS, float(wrap)) + WRAP_EXTRA_SECONDS

    def bind_forced_close(self, seconds_left: Callable[[], float] | None) -> None:
        """The session's S-clock forced close (``machine.remaining_forced_close_seconds``): the
        wrap-up and the closing always end before it (review M5: S does not stop for a disconnect,
        I does)."""
        self._forced_close_left = seconds_left

    def _forced_left(self) -> float:
        reader = self._forced_close_left
        if reader is None:
            return float("inf")
        try:
            return float(reader())
        except Exception:  # noqa: BLE001 - a broken reader never stops the interview
            return float("inf")

    def remaining(self) -> float:
        """Design 5.7: the time left for the questions before the wrap-up and the closing, against
        the 60-minute safety stop on the wall clock (R1.1), the residency and the forced close."""
        reserve = self._wrap_reserve()
        by_interview = SAFETY_STOP_SECONDS - CLOSING_RESERVE_SECONDS - reserve - self.wall_seconds()
        by_residency = self._residency - self.session_elapsed() - EXIT_RESERVE_SECONDS - reserve
        by_forced_close = self._forced_left() - CLOSING_RESERVE_SECONDS - reserve
        return min(by_interview, by_residency, by_forced_close)

    def _wrap_left(self) -> float:
        by_interview = SAFETY_STOP_SECONDS - CLOSING_RESERVE_SECONDS - self.wall_seconds()
        by_residency = self._residency - EXIT_RESERVE_SECONDS - self.session_elapsed()
        by_forced_close = self._forced_left() - CLOSING_RESERVE_SECONDS
        return min(by_interview, by_residency, by_forced_close)

    def deadline_left(self) -> float | None:
        """Seconds until the scheduled deadline of the current part (None: no deadline).

        Questions (intro, qualify, core): ``remaining`` plus the 45 s grace for the answer in
        flight.  Wrap-up: until the closing must start.  The session bounds every wait by it.
        """
        if self.finished or self._awaiting == "still_there":
            return None
        if self.phase in ("intro", "qualify", "core"):
            return self.remaining() + TIME_GRACE_SECONDS
        if self.phase == "wrapup":
            return self._wrap_left()
        return None

    def hard_deadline_left(self) -> float | None:
        """Seconds until the deadline may cut in even on a candidate who is still talking (None: no
        deadline).  The soft deadline (``deadline_left``) waits for the turn in flight to end; this
        one does not.  Questions: until the closing must start (``3600 - 45 - wall``, R1.1), so the
        wrap-up may be dropped but the interview still ends by the safety stop.
        Wrap-up: 30 s after the closing should have started."""
        if self.finished or self._awaiting == "still_there":
            return None
        if self.phase in ("intro", "qualify", "core"):
            return self._wrap_left() - HARD_CAP_MARGIN_SECONDS
        if self.phase == "wrapup":
            return self._wrap_left() + WRAP_HARD_GRACE_SECONDS
        return None

    def seconds_to_limit(self) -> float:
        """Seconds until the interview's own limit (the safety stop on the wall clock, the residency
        and the forced close reserves too)."""
        return min(
            SAFETY_STOP_SECONDS - self.wall_seconds(),
            self._residency - EXIT_RESERVE_SECONDS - self.session_elapsed() + CLOSING_RESERVE_SECONDS,
            self._forced_left(),
        )

    @property
    def time_state(self) -> str:
        return self._time_state

    # -- what the session needs to know ----------------------------------------------------------

    @property
    def current_topic(self) -> TopicState | None:
        return self._current

    @property
    def awaiting(self) -> str | None:
        return self._awaiting

    def open_question(self) -> str | None:
        """The question the candidate is answering now (None between questions)."""
        if self._current is None or not self._current.asked or self.phase not in ("intro", "qualify", "core", "wrapup"):
            return None
        return self._current.open_question

    def note_spoken_question(self, text: str, *, model: bool = True) -> None:
        """A worded question (a follow-up, a rewording, or its fixed fallback) was spoken in full:
        it is the open question now; ``model`` says whether its words came from the model."""
        if self._current is not None and text:
            self._current.questions.append(text)
            self._current.model_question = bool(model)
            self._current.last_prompt_yes_no = _is_yes_no_question(text)

    def silence_wait(self) -> float:
        """Seconds of candidate silence before ``on_silence`` is due."""
        if self._track and self._prompt_owed():
            return UNDELIVERED_WAIT_SECONDS
        if self._awaiting == "still_there":
            return STILL_THERE_WAIT_SECONDS
        if self._awaiting in ("end_confirm", "gate_confirm"):
            return CONFIRM_WAIT_SECONDS
        if self._awaiting == "questions":
            return QUESTIONS_WAIT_SECONDS
        if self._thinking_wait:
            return THINKING_WAIT_SECONDS
        return SILENCE_STEPS[min(self._silence_step, len(SILENCE_STEPS) - 1)]

    # -- round 3: one source of truth (what must be said now, and what was heard) ----------------

    def current_prompt(self) -> list[Action]:
        """What must be said now to be in a correct state, in order (pure): the bridges and the
        prompt that were not delivered, the leads of the last decision unless a disturbance dropped
        them, and the ending.  Empty: wait for the candidate.  Off ``track_delivery`` this is empty
        except for a worded move that was lost (``reply_lost``)."""
        out: list[Action] = []
        for move in self._staged:
            if isinstance(move, WordMove):
                state = self._by_id.get(move.topic_id)
                if state is not None and state.lost >= 2:
                    out.append(move.fallback)
                    continue
            out.append(move)
        return out

    def is_current(self, move: Action) -> bool:
        """``move`` is still owed (a reply prepared for it may still be spoken)."""
        return any(staged is move or (isinstance(staged, WordMove) and staged.fallback is move)
                   for staged in self._staged)

    def heard_token(self) -> int:
        """The latest prompt the candidate heard in full (the session notes it when they start
        speaking: a turn is routed by what had been delivered when it began, rule 3)."""
        return self._last_heard

    def heard_topic(self, token: int | None = None) -> str | None:
        """The topic of the prompt ``token`` (default: the latest heard)."""
        return self._token_topics.get(self._last_heard if token is None else token)

    def route_turn(self, heard: int | None = None) -> str | None:
        """Round 3 rule 3, before a committed turn is decided: ``heard`` is ``heard_token()`` when
        the candidate began speaking (None: now).  Returns the id of an earlier topic when the turn
        began before the current prompt (another topic's first ask) was heard: it belongs to that
        topic (``late_turn``), and the prompt is still owed.  Otherwise None; a turn that began
        before a prompt of the same topic was heard (a follow-up, a read-back, a restate) is taken
        as more of the answer to what was heard, and that prompt lapses."""
        self._turn_routed = True
        self._turn_unheard = False
        self._classified = None
        self._turn_provisional = False
        self._provisional_topic = None
        token = self._last_heard if heard is None else int(heard)
        if self._prompt is None or token >= self._prompt_token or self._prompt_delivered:
            return None
        if self._prompt_cut_heard and self._prompt_owed():
            # Revised rule 2 (round 4, X2): the candidate's own turn cut the prompt after its audio
            # began: heard for this turn.  It is judged against the prompt; only a reading that it
            # does not address it sends it to the topic heard before (``_on_turn``).
            self._turn_provisional = True
            self._provisional_topic = self._token_topics.get(token)
            return None
        self._turn_unheard = True
        heard_topic = self._token_topics.get(token)
        first_ask = isinstance(self._prompt, SayText) and self._prompt.marker == "S-FIRST-ASK"
        if first_ask or (heard_topic is not None and heard_topic != self._prompt_topic):
            # Never an answer to a question nobody heard: it belongs to the topic heard before
            # ("" when nothing was heard yet: it joins no topic), and the ask is still owed.
            self._turn_routed = False
            self._turn_unheard = False
            return heard_topic if heard_topic in self._by_id else ""
        return None

    def _unheard_now(self) -> bool:
        if self._turn_routed:
            return self._turn_unheard
        return self._prompt is not None and not self._prompt_delivered

    def _prompt_owed(self) -> bool:
        """A prompt is still staged and undelivered (a lapsed one is not, X3)."""
        prompt = self._prompt
        return prompt is not None and not self._prompt_delivered and any(m is prompt for m in self._staged)

    def delivered(self, move: Action) -> None:
        """The session played ``move`` to its end (or the face / identity hold said it again): the
        candidate heard it.  A move no longer owed is ignored (a later decision replaced it)."""
        self._saying = None
        if self._track:
            self._record_said(move)  # rule 4 counts only delivered lines (round 4, X2)
        word = self._word_of(move)
        if word is not None:
            self._note_word_heard(word)  # said: a later cut report never gives its count back
        for position, staged in enumerate(self._staged):
            if staged is move or (isinstance(staged, WordMove) and getattr(staged, "fallback", None) is move):
                del self._staged[position]
                if isinstance(staged, WordMove):
                    self._unretract(staged)  # said after all (the driver after a lost reply): it counts
                self._delivered_effects(staged)
                return

    def cut(self, move: Action, *, heard_audio: bool | None = None) -> None:
        """``move`` was cut before it was played to its end (the candidate cut in, a hold cut it,
        the reply was lost): a disturbance.  The decision's leads are dropped; a bridge or the
        prompt stays owed (rule 2: the state does not advance past it); a worded move gives its
        count back.  ``heard_audio``: the candidate's own turn cut the prompt after its audio
        began; that turn is judged against the prompt (revised rule 2, round 4).  None (a caller
        that does not say): its audio began if ``about_to_say`` cleared it to be spoken."""
        if heard_audio is None:
            heard_audio = self._saying is move
        self._saying = None
        owed = next((staged for staged in self._staged
                     if staged is move or (isinstance(staged, WordMove) and staged.fallback is move)), None)
        if owed is not None and owed is self._prompt:
            self._prompt_cut_heard = bool(heard_audio)
        if owed is not None and isinstance(owed, WordMove):
            if heard_audio:
                self._note_word_heard(owed)  # its audio was heard (round 7, F5): it counts
            else:
                self._retract(owed, lost=True)
        if owed is None:
            # Round 6 (Z4): a worded move a newer decision superseded and only now reported cut
            # gives its count back too (once per move; never one that was heard, F5).
            word = self._word_of(move)
            if word is not None and heard_audio:
                self._note_word_heard(word)
            elif word is not None and not any(heard is word for heard in self._words_heard):
                self._retract(word, lost=False)
        if owed is not None and self._is_lead(owed):
            self._staged = [staged for staged in self._staged if staged is not owed]
        self.disturbed()

    def _word_of(self, move: Action) -> WordMove | None:
        """The worded move ``move`` is (or whose fixed fallback it is), among those issued lately."""
        if isinstance(move, WordMove):
            return move
        return next((word for word in reversed(self._words_issued) if word.fallback is move), None)

    def _note_word_issued(self, move: WordMove) -> None:
        if not any(word is move for word in self._words_issued):
            self._words_issued = [*self._words_issued, move][-WORDS_REMEMBERED:]

    def _note_word_heard(self, move: WordMove) -> None:
        if not any(word is move for word in self._words_heard):
            self._words_heard = [*self._words_heard, move][-WORDS_REMEMBERED:]

    def disturbed(self) -> None:
        """A disturbance (a cut, a hold, a rejoin): nothing queued is replayed; only what is still
        true is said (the bridges and prompt not delivered), never the old leads."""
        self._staged = [staged for staged in self._staged if not self._is_lead(staged)]
        self.version += 1

    @staticmethod
    def _is_prompt(move: Action) -> bool:
        if isinstance(move, WordMove):
            return True
        if isinstance(move, SayText):
            return move.is_question
        if isinstance(move, SayLine):
            return move.line_id in _PROMPT_LINES
        return False

    @staticmethod
    def _is_ending(move: Action) -> bool:
        return isinstance(move, (Finish, SayScript)) or (isinstance(move, SayText) and move.marker == "S-TA-CLOSING") \
            or (isinstance(move, EnterPhase) and move.phase == "closing")

    @classmethod
    def _is_lead(cls, move: Action) -> bool:
        if cls._is_prompt(move) or cls._is_ending(move):
            return False
        if isinstance(move, NoAudioLadder):
            return True
        if isinstance(move, SayText):
            return move.marker not in ("S-TA-INTRO",)
        if isinstance(move, SayLine):
            return move.line_id not in _BRIDGE_LINES
        return False  # EnterPhase: a bridge

    def _set_prompt(self, move: Action) -> None:
        self._prompt = move
        self._prompt_token += 1
        self._prompt_delivered = False
        self._prompt_cut_heard = False
        topic = getattr(move, "topic_id", None) or (self._current.id if self._current is not None else None)
        self._prompt_topic = topic
        self._token_topics[self._prompt_token] = topic

    def _retract(self, move: WordMove, *, lost: bool) -> None:
        """An undelivered worded move: its follow-up or rewording count is given back (once)."""
        state = self._by_id.get(move.topic_id)
        if state is None:
            return
        if lost:
            state.flags.add("reply_lost")
            state.lost += 1
        if id(move) in self._retracted:
            return
        if state.given_back.get(move.move, 0) >= MAX_GIVE_BACKS:
            # R1.8 (attack m1): a count bound, not a time bound.  The topic's budget used to end a
            # loop of follow-ups cut before they were heard; now the third such cut still counts.
            return
        state.given_back[move.move] = state.given_back.get(move.move, 0) + 1
        self._retracted.add(id(move))
        if move.move == "follow_up":
            if state.topic.kind == "criteria" and state.clarifications > 0:
                state.clarifications -= 1
            elif state.follow_ups > 0:
                state.follow_ups -= 1
        elif move.move == "reword" and state.rewordings > 0:
            state.rewordings -= 1

    def _unretract(self, move: WordMove) -> None:
        """A retracted worded move is said again: it counts again."""
        if id(move) not in self._retracted:
            return
        self._retracted.discard(id(move))
        state = self._by_id.get(move.topic_id)
        if state is None:
            return
        if state.given_back.get(move.move, 0) > 0:
            state.given_back[move.move] -= 1  # the give-back did not stand (R1.8 counts those that do)
        if move.move == "follow_up":
            if state.topic.kind == "criteria":
                state.clarifications += 1
            else:
                state.follow_ups += 1
        else:
            state.rewordings += 1

    def _delivered_effects(self, move: Action) -> None:
        if move is self._prompt:
            self._prompt_delivered = True
            self._prompt_cut_heard = False
            self._last_heard = self._prompt_token
            if isinstance(move, SayText) and move.marker == "S-FIRST-ASK":
                state = self._by_id.get(move.topic_id or "")
                if state is not None:
                    state.ask_heard = True
            self._note_prompt_shape(move)

    def _note_prompt_shape(self, move: Action) -> None:
        """Round 6 (Z5): whether the topic's last delivered question asks for a yes or a no.  A
        worded move's words are noted with ``note_spoken_question``; a read-back is never one."""
        if isinstance(move, WordMove):
            return
        state = self._by_id.get(getattr(move, "topic_id", None) or "") or self._current
        if state is None:
            return
        if isinstance(move, SayText):
            state.last_prompt_yes_no = bool(move.is_question) and _is_yes_no_question(move.text)
        elif isinstance(move, SayLine):
            question = dict(move.values).get("question", "") if move.line_id != "S-CONFIRM-HEARD" else ""
            state.last_prompt_yes_no = bool(question) and _is_yes_no_question(question)

    def _tidy(self, moves: list[Action]) -> list[Action]:
        """R3-A: acknowledgements are the fixed S-ACK variants, rotated over the ones spoken, and
        none comes right before a bridge, a time line, a wrap line or a restate (the next line is
        acknowledgement enough)."""
        out: list[Action] = []
        for position, move in enumerate(moves):
            if isinstance(move, SayLine) and move.line_id == "S-ACK":
                following = next((m for m in moves[position + 1:] if not isinstance(m, EnterPhase)), None)
                if following is not None and _no_ack_before(following):
                    continue
                if any(isinstance(m, SayLine) and m.line_id == "S-ACK" for m in out):
                    continue
                move = SayLine("S-ACK", variant=self._ack_variant % 3, interruptible=True, topic_id=move.topic_id)
                self._ack_variant += 1
            out.append(move)
        return out

    def _emit(self, moves: list[Action]) -> list[Action]:
        """Every event's moves pass here.  Off ``track_delivery``: the loop breaker, and each move is
        taken as said.  On: the moves are staged (a decision with a new prompt or an ending replaces
        what was owed; one without keeps the owed bridges and prompt) and ``current_prompt`` is
        returned."""
        moves = self._tidy(list(moves))
        self._turn_routed = False
        self._turn_unheard = False
        if not self._track:
            moves = self.filter_repeats(moves)
            for move in moves:
                if isinstance(move, WordMove):
                    self._last_word = move
                    self._note_word_issued(move)
                if self._is_prompt(move):
                    self._set_prompt(move)
                    self._delivered_effects(move)
            self._staged = []
            if moves:
                self.version += 1
            return moves
        if not moves:
            return self.current_prompt()
        for move in moves:
            if isinstance(move, WordMove):
                self._last_word = move
                self._note_word_issued(move)
        if any(self._is_prompt(m) or self._is_ending(m) for m in moves):
            self._supersede()
            self._staged = list(moves)
            prompt = next((m for m in reversed(moves) if self._is_prompt(m)), None)
            if prompt is not None:
                self._set_prompt(prompt)
        else:
            self._staged = [*moves, *(m for m in self._staged if not self._is_lead(m))]
        self.version += 1
        return self.current_prompt()

    def _supersede(self) -> None:
        """A new decision replaces what was owed.  A worded move's count is given back only when
        it is reported cut or lost (``cut``): one whose fate is not known yet (handed to the SDK)
        keeps it, so repeated "I didn't understand" still reaches the move-on after two rewordings."""

    def about_to_say(self, move: Action) -> bool:
        """The session is about to speak ``move`` (``track_delivery``): rule 4, no line a third
        time in a row.  False when it would be: the loop breaker moved the interview on (the new
        moves are staged; speak ``current_prompt`` instead)."""
        kept = self.filter_repeats([move], record=False)
        if kept and kept[0] is move:
            self._saying = move  # its audio is about to begin
            return True
        if kept:
            self._staged = []
            self._emit(kept)
        else:
            # Nothing to move on to: the line is dropped (never said a third time).
            self._staged = [staged for staged in self._staged
                            if staged is not move and not (isinstance(staged, WordMove) and staged.fallback is move)]
            self.version += 1
        return False

    # -- the opening -----------------------------------------------------------------------------

    def begin(self) -> list[Action]:
        """After Lexy's hello, the small talk and the read-aloud: the TA's introduction, the agenda
        and the first question (``start`` is the same call)."""
        actions: list[Action] = []
        if self.script.intro_text:
            actions.append(SayText(self.script.intro_text, "S-TA-INTRO", "ta", interruptible=True))
        actions.append(SayLine("S-AGENDA", (("minutes", str(agenda_minutes(self.script))),)))
        actions.extend(self._advance())
        return actions

    # -- turns -----------------------------------------------------------------------------------

    def _reader(self) -> TurnReaders:
        if self._readers is None:
            self._readers = default_readers()
        return self._readers

    def _classify(self, text: str) -> tuple[str, str | None]:
        """``(route, call)``: how a turn is handled, and the model call it needs (or None)."""
        cached = self._classified
        route = cached[1] if cached is not None and cached[0] == text else self._route(text)
        self._classified = (text, route)
        call = "judge" if route in ("judge", "gate_answer") else "select" if route == "select" else None
        return route, call

    def _route(self, text: str) -> str:
        folded = fold_reply(text)
        awaiting = self._awaiting
        if self.finished or self._current is None:
            return "ignore"
        unheard = self._unheard_now()
        if unheard and awaiting in ("end_confirm", "offer_repeat"):
            # Round 3 rule 3: the turn began before that line was heard; it answers nothing of it.
            awaiting = None
        if awaiting == "end_confirm":
            if folded in STOP_PHRASES:
                return "end_confirm"
            if folded in CARRY_ON_REPLIES:
                return "carry_on"
            # Anything else answers the open question (review M1): judged, never dropped.
            return self._route_open(text, folded)
        if awaiting == "gate_confirm":
            if is_strict_yes(text) and not unheard:
                return "gate_confirm"
            # Not confirmed: the reply is a topic answer (with the "yes" before it, M4), judged.
            # A turn begun before the read-back was heard never confirms it either.
            return "gate_answer"
        return self._route_open(text, folded, awaiting=awaiting)

    def _route_open(self, text: str, folded: str, *, awaiting: str | None = None) -> str:
        if self._current is None:
            return "ignore"
        if awaiting == "still_there":
            return "present"
        if awaiting == "offer_repeat" and folded in REPEAT_YES:
            return "repeat"
        readers = self._reader()
        if awaiting == "questions":
            if _safe(readers.is_no_questions, text):
                return "no_questions"
            if is_end_request(text):
                return "end_request"
            if folded in BARE_WRAP_REPLIES:
                # Inside the "anything else?" loop only (round 3, N4): a bare reply asks nothing.
                return "bare_wrap"
            return "select" if self.script.answer_lines else "no_lines"
        if is_end_request(text):
            return "end_request"
        if _safe(readers.is_thinking, text):
            return "thinking"
        if is_not_understood(text):
            # R5-A point 5: not understanding is a rewording (from the TA's text), never the same
            # words again; a request to hear it again is the repeat below.
            return "reword"
        if _safe(readers.is_repeat_request, text):
            return "repeat"
        if self._current.topic.block == "wrapup":
            if _safe(readers.is_no_questions, text):
                return "no_questions"
            if self.script.answer_candidate_questions and self.script.answer_lines:
                return "select"
            return "judge"
        return "judge"

    def call_for(self, text: str) -> CallRequest | None:
        """The model call this committed turn needs before ``on_turn`` (None: none)."""
        route, call = self._classify(text)
        state = self._current
        if call is None or state is None:
            return None
        if call == "judge":
            return self._judge_request(state, text)
        lines = [(line.id, line.text) for line in self.script.answer_lines]
        return CallRequest(
            kind="select",
            messages=answer_select_messages(text, lines),
            timeout=SELECT_TIMEOUT_SECONDS,
            max_tokens=SELECT_MAX_TOKENS,
            key=judge_key(text),
        )

    def _judge_request(self, state: TopicState, text: str) -> CallRequest:
        topic = state.topic
        return CallRequest(
            kind="judge",
            messages=judge_messages(
                kind=topic.kind,
                title=topic.title,
                requirements=topic.requirements,
                section_goal=topic.section_goal,
                pass_rule=topic.pass_rule,
                must_have=topic.block == "qualify",
                # Round 6 (Z3): the reading is anchored to the TA's question; the words Lexy
                # actually said (a rewording or a follow-up) are given apart, as asked.
                question=topic.question,
                asked=state.open_question,
                answers=[*state.answers, text],
                last_answer=text,
            ),
            timeout=JUDGE_TIMEOUT_SECONDS,
            max_tokens=JUDGE_MAX_TOKENS,
            key=judge_key(text),
        )

    def prepare_call(self, text: str) -> CallRequest | None:
        """The follow-up to write while the judge reads ``text`` (None: no follow-up can come of it):
        an answer on a main topic that may still get one, with nothing else awaited."""
        state = self._current
        if (
            state is None or self._awaiting is not None or state.topic.block != "core"
            or state.topic.kind not in ("competency", "open_ended")
            or state.follow_ups >= self._follow_up_cap(state) or self._classify(text)[1] != "judge"
        ):
            return None
        topic = state.topic
        return CallRequest(
            kind="prepared",
            messages=prepared_messages(
                role_name=self.script.role_name,
                title=topic.title,
                kind=topic.kind,
                requirements=topic.requirements,
                section_goal=topic.section_goal,
                question=state.open_question,
                asked=state.questions or [topic.question],
                answers=[*state.answers, text],
                last_answer=text,
            ),
            timeout=WORDING_FIRST_TOKEN_SECONDS,
            max_tokens=PREPARED_MAX_TOKENS,
            key=judge_key(text),
        )

    def held_call(self, text: str, remark: str = "") -> CallRequest | None:
        """The reading of words a hold kept from an answer (None: nothing they could answer now).
        ``remark`` is her line they were said around; its note says a reply to it is no answer.  No
        word is read in code here: only the judge says whether they answer the open question."""
        state = self._current
        if (
            self.finished or state is None or not str(text or "").strip() or self.open_question() is None
            or self._awaiting not in (None, "offer_repeat")
        ):
            return None
        request = self._judge_request(state, text)
        if not remark:
            return request
        return replace(request, messages=held_judge_messages(remark, request.messages),
                       key=judge_key(remark) + "|" + request.key)

    def held_answer(self, parts: list[tuple[str, int | None, bool]], raw: Any) -> bool:
        """Words said around a proctoring remark, once the hold is over: ``(text, transcript index,
        began before the remark)`` in order, and the raw reading of ``held_call`` (None: late or failed).

        True when the judge read an answer: the parts are the topic's answer and the normal move after
        an answer is staged.  Otherwise the topic stays as it is (words begun before the remark still
        join it when they may be an answer).  A pending confirmation is never settled here, and none of
        the yes / no readings of a normal turn is used: "yes, it's me" must pass and end nothing.  Only a
        bare yes, no or backchannel, all of it begun after the remark, is a reply to the remark: never
        the answer to a must-have or a yes / no question, whatever was read."""
        parts = [(str(text or "").strip(), index, before) for text, index, before in parts]
        parts = [part for part in parts if part[0]]
        state = self._current
        if self.finished or state is None or not parts:
            return False
        if (state.topic.kind == "criteria" or state.last_prompt_yes_no) and all(
            not before and (is_bare_yes_no(part) or is_backchannel(part)) for part, _index, before in parts
        ):
            return False
        if self._awaiting == "gate_confirm":
            for _text, index, before in parts:
                if before:
                    self._note_turn_index(state, index)
            return False
        if self._awaiting not in (None, "offer_repeat") or self.open_question() is None:
            return False
        text = " ".join(part[0] for part in parts)
        points = len(requirement_points(state.topic.requirements))
        judge = _parse_judge(raw, points=points, last_answer=text) if raw is not None else judge_fallback(points, text)
        answered = judge.coverage != "none" or (state.topic.kind == "criteria" and judge.criteria in ("yes", "no"))
        if judge.fallback or judge.kind != "answer" or not answered:
            for part, index, before in parts:
                if before and (judge.kind == "answer" or judge.fallback) and not self._is_control_text(part):
                    self._add_answer(state, part, index)
                    self._note_turn_index(state, index)
            return False
        self._unanswered_streak = 0
        self._awaiting = None
        self._silence_step = 0
        self._lost_move = None
        self._thinking_wait = False
        self._hold_restate = []
        if self._track and not self._prompt_delivered:
            # Owed since before the hold and never heard: the answer replaces it.
            self._supersede()
            self._staged = [m for m in self._staged if not self._is_prompt(m)]
            self._prompt = None
        for part, index, _before in parts:
            self._add_answer(state, part, index)
            self._note_turn_index(state, index)
        state.coverage = judge.coverage
        state.missing = judge.missing
        moves = self._gate_reading(state, text, judge) if state.topic.block == "qualify" else None
        self._emit(moves if moves is not None else self._after_answer(state, text, judge))
        return True

    def on_turn(self, text: str, index: int | None = None, model: Any = None) -> list[Action]:
        """One committed candidate turn (already through the session's hold hooks).

        ``model`` is the answer of the call ``call_for`` asked for: the raw model text (or a parsed
        ``JudgeResult`` / ``SelectResult``), or None when it was late, invalid or failed; the
        fallback then applies (a judge fallback never fails a gate; no selection is "the hiring
        team will answer that").
        """
        self._turn_index = index if isinstance(index, int) and index >= 0 else None
        try:
            return self._emit(self._on_turn(text, model))
        finally:
            self._turn_index = None
            self._turn_routed = False
            self._turn_unheard = False

    def _on_turn(self, text: str, model: Any) -> list[Action]:
        text = str(text or "").strip()
        if self.finished or not text:
            return []
        unheard = self._unheard_now()
        route, call = self._classify(text)
        self._classified = None
        if route == "ignore":
            return []
        self._unanswered_streak = 0
        state = self._current
        if state is None:
            return []
        provisional = self._turn_routed and self._turn_provisional
        before_heard = self._last_heard
        if unheard:
            # The prompt owed when the turn began was never heard (round 3 rules 2 and 3): it lapses
            # (a worded move gives its count back; no short re-say wait is left behind, X3); the
            # turn is more of the answer to what was heard.
            self._supersede()
            self._staged = [m for m in self._staged if not self._is_prompt(m)]
            self._prompt = None
        elif provisional and self._prompt is not None:
            # Revised rule 2: the turn cut the prompt after its audio began: heard for this turn.
            prompt = self._prompt
            self._staged = [m for m in self._staged
                            if m is not prompt and not (isinstance(m, WordMove) and m.fallback is prompt)]
            self._delivered_effects(prompt)
        result: JudgeResult | SelectResult | None = None
        if call == "judge":
            points = len(requirement_points(state.topic.requirements))
            result = model if isinstance(model, JudgeResult) else (
                _parse_judge(model, points=points, last_answer=text) if model is not None
                else judge_fallback(points, text)
            )
        elif call == "select":
            result = model if isinstance(model, SelectResult) else (
                parse_select(model, line_ids=[line.id for line in self.script.answer_lines]) if model is not None
                else SelectResult(fallback=True)
            )
        awaiting = self._awaiting
        if awaiting not in ("questions",):
            self._awaiting = None
        self._silence_step = 0
        self._lost_move = None
        self._thinking_wait = False
        # Set for the one turn straight after a declined S-CONFIRM-END (see ``_judged``).
        self._end_confirm_declined = awaiting == "end_confirm" and route != "end_confirm" and not unheard

        if route == "end_confirm":
            return self._end_by_candidate()
        if route == "carry_on":
            return self._restate(as_i_was_asking=True)
        if route == "gate_confirm":
            return self._gate_answer(text)
        if route == "gate_answer":
            # Not confirmed (anything but the strict yes, B1/M4): the pending read-back lapses and
            # the reply is judged as an answer to the check.
            pending, self._gate_pending = self._gate_pending, None
            if pending is not None:
                pending[0].live_gate = "unclear"
            route = "judge"
        if route == "bare_wrap":
            # "Yes" / "okay" in the questions loop asks nothing: wait for the question (none is used up).
            self._awaiting = "questions"
            return []
        if route == "present":
            return self._advance(ack=False)
        if route == "repeat":
            return self._repeat(state)
        if route == "reword":
            return self._reword(state)
        if route == "end_request":
            if self._end_confirm_declined:
                route = "judge"  # one confirmation per request: this turn is judged instead
            else:
                self._awaiting = "end_confirm"
                return [SayLine("S-CONFIRM-END")]
        if route == "thinking":
            # S-TAKE-TIME was just said: the ladder restarts with a longer first wait and goes on
            # to the offer to repeat, never "Take your time." twice in a row.
            self._silence_step = 1
            self._thinking_wait = True
            return [SayLine("S-TAKE-TIME")]
        if route == "no_questions":
            if awaiting == "questions":
                self._awaiting = None
                return [SayLine("S-THANKS-QUESTIONS"), *self._finish_topic(state, ack=False)]
            self._keep_answer(state, text)
            return self._finish_topic(state, ack=True)
        if route in ("select", "no_lines"):
            return self._candidate_question(state, text, result if isinstance(result, SelectResult) else None)
        # The judge.
        judge = result if isinstance(result, JudgeResult) else None
        if judge is None:
            points = len(requirement_points(state.topic.requirements))
            judge = judge_fallback(points, text)
        if provisional and self._provisional_miss(state, judge, before_heard):
            # It did not address the prompt it cut (a late remark about the topic before): routed
            # as before, and the prompt is asked again, once the candidate has stopped.
            return self.late_turn(text, self._turn_index, self._provisional_topic)
        if judge.fallback:
            state.flags.add("judge_fallback")
        return self._judged(state, text, judge)

    def _provisional_miss(self, state: TopicState, judge: JudgeResult, before_heard: int) -> bool:
        """Round 4 (X2), round 5 (Y1): a turn that cut another topic's first ask after its audio
        began is a miss ONLY when the judge reads it as ``off_topic`` (control turns never reach
        the judge).  Coverage plays no part: a weak, thin or coverage-none answer that addresses the
        ask is kept for its topic.  On a miss the ask is owed again (not heard)."""
        prompt = self._prompt
        earlier = self._provisional_topic
        if (
            prompt is None or not (isinstance(prompt, SayText) and prompt.marker == "S-FIRST-ASK")
            or earlier is None or earlier == state.id or earlier not in self._by_id or judge.fallback
            or judge.kind != "off_topic"
        ):
            return False
        self._staged = [prompt, *(m for m in self._staged if m is not prompt)]
        self._prompt_delivered = False
        self._prompt_cut_heard = False
        self._last_heard = before_heard
        state.ask_heard = False
        return True

    def _keep_answer(self, state: TopicState, text: str) -> None:
        """A turn that answers the topic (R3-D: never a control turn): kept with its turn index."""
        self._add_answer(state, text, self._turn_index)
        self._note_turn_index(state, self._turn_index)

    @staticmethod
    def _add_answer(state: TopicState, text: str, index: int | None) -> None:
        """One entry per transcript turn: the same open row attributed again (the hard cap, the
        exit, its later commit) replaces its earlier text instead of adding it twice."""
        if isinstance(index, int) and index >= 0:
            position = state.answer_at.get(index)
            if position is not None and position < len(state.answers):
                state.answers[position] = text
                return
            state.answer_at[index] = len(state.answers)
        state.answers.append(text)

    def _note_turn_index(self, state: TopicState, index: int | None) -> None:
        if state.topic.block in ("qualify", "core"):
            # The rated part is reached once the candidate ANSWERS a must-have check or a
            # main-interview question (a control turn, R3-D, or a candidate never heard never does).
            self.rated_part_reached = True
        if isinstance(index, int) and index >= 0:
            if state.first_turn is None:
                state.first_turn = index
            state.last_turn = index

    def late_turn(self, text: str, index: int | None, topic_id: str | None) -> list[Action]:
        """A turn the candidate began before the open question was heard (it was still about the
        previous topic, review M6/M7, round 3 rule 3), or one that committed after the topic moved
        on: it joins that topic's answers and turn span; nothing is said for it and nothing is
        judged.  A control turn (a stop, a repeat or wait request) joins nothing (R3-D)."""
        self._turn_routed = False
        self._turn_unheard = False
        self.version += 1  # the candidate finished a turn: what is owed may be said now
        state = self._by_id.get(topic_id) if topic_id else None
        text = str(text or "").strip()
        if state is None or not text:
            return []
        # Round 6 (Z5): a bare "Yes." to that topic's yes/no question answers it; any other
        # backchannel (and every control turn) joins nothing.
        # Round 7 (F6): only a topic with no answer yet takes it.
        if not (state.last_prompt_yes_no and not state.answers and is_bare_yes_no(text)) \
                and self._is_control_text(text):
            return []
        self._add_answer(state, text, index)
        self._note_turn_index(state, index)
        self._unanswered_streak = 0
        if state.asked and state.status in ("unanswered", "ended_early", "not_reached"):
            # Answered in part; if the time ran out on it, ``time_cut`` says so.
            state.status = "partial"
        return []

    def _is_control_text(self, text: str) -> bool:
        readers = self._reader()
        return bool(
            is_end_request(text) or fold_reply(text) in STOP_PHRASES or _safe(readers.is_thinking, text)
            or _safe(readers.is_repeat_request, text) or _CAMERA_QUESTION_RE.search(fold_reply(text)) is not None
            or is_backchannel(text) or is_not_understood(text)
        )

    def note_model_turn(self, index: int | None) -> None:
        """A Lexy line whose words came from the model was written at transcript ``index``."""
        if isinstance(index, int) and index >= 0 and index not in self._model_turns and len(self._model_turns) < 400:
            self._model_turns.append(index)

    def position(self) -> tuple[str | None, str | None, str]:
        """(open topic id, awaiting, phase): the session re-checks it after a model call."""
        return (self._current.id if self._current is not None else None, self._awaiting, self.phase)

    def on_held_turn(self, index: int | None = None) -> None:
        """A turn the media, face, identity or integrity hook held: nothing judged or counted."""
        self._held_turns += 1
        if self._current is not None:
            self._current.flags.add("held_turns")

    def on_rejoined(self) -> list[Action]:
        """The candidate is back after a disconnect (the session said ``L-REJOIN``): what must be
        said now (round 3 rule 1): a prompt never heard is still owed and is said as it is;
        otherwise the pending confirmation once more (same words), or the open question."""
        if self.finished:
            return []
        if self._track:
            self.disturbed()
        if self._landing_due():
            return self.on_deadline(hard=False)  # never the question again with no time to answer it
        if self._track and not self._prompt_delivered and self._prompt is not None:
            return self.current_prompt()
        return self._emit(self._unrecorded_moves(self._restate_now()))

    def _landing_due(self) -> bool:
        """The landing's soft deadline has already passed in the questions part (a hold or a
        disconnect ran across it): the place to land is now, not after restating the question."""
        if self.phase not in ("intro", "qualify", "core"):
            return False
        left = self.deadline_left()
        return left is not None and left <= 0

    def _unrecorded_moves(self, moves: list[Action]) -> list[Action]:
        """Round 5 (Y2): a restate said after a hold or a rejoin never counts toward the loop
        breaker (a proctoring hold can never close a topic)."""
        self._unrecorded = [*self._unrecorded, *moves][-16:]
        return moves

    def _is_unrecorded(self, move: Action) -> bool:
        return any(m is move for m in self._unrecorded)

    def _restate_now(self) -> list[Action]:
        if self.finished or self._awaiting == "questions":
            return []
        self._silence_step = 0
        if self._awaiting == "gate_confirm" and self._gate_pending is not None:
            state, heard = self._gate_pending
            return [SayLine("S-CONFIRM-HEARD", (("heard", heard),), topic_id=state.id)]
        if self._awaiting == "end_confirm":
            return [SayLine("S-CONFIRM-END")]
        if self.open_question() is None:
            return []
        return self._restate(as_i_was_asking=True)

    def on_camera_turn(self, answer: str) -> list[Action]:
        """"Can you see me?": the fixed camera answer, then the open question again (not a hold).
        During the must-have read-back the read-back lapses (round 3, B1): it was used, the live
        gate is unclear, and a later "Right." confirms nothing."""
        if self.finished:
            return []
        self._unanswered_streak = 0
        self._turn_routed = False
        actions: list[Action] = [SayText(answer, "S-CAMERA", "camera", interruptible=False)]
        if self._awaiting == "gate_confirm":
            pending, self._gate_pending = self._gate_pending, None
            self._awaiting = None
            if pending is not None:
                state = pending[0]
                state.live_gate = "unclear"
                state.status = "partial"
                return self._emit([*actions, *self._finish_topic(state, ack=False, status_set=True)])
        if self.open_question() is not None and self._awaiting not in ("questions", "end_confirm"):
            self._silence_step = 0
            actions.extend(self._restate(as_i_was_asking=True))
        return self._emit(actions)

    def reply_lost(self, move: WordMove | None = None) -> list[Action]:
        """A model-worded move (the last one, unless named) was cut before it was heard (design 5.5,
        V2-M9; review M2; round 3 rule 2): nothing is said now, because the candidate is usually
        still talking.  The move is still owed and its count given back: the next committed turn
        decides again, and if silence follows instead the owed move is said once (a second loss:
        its fixed line).  The topic is flagged ``reply_lost``."""
        move = move or self._last_word
        if move is None or self.finished:
            return []
        state = self._by_id.get(move.topic_id)
        if state is None:
            return []
        if self._track:
            self.cut(move)
            return []
        self._retract(move, lost=True)
        self._staged = [move]
        if self._prompt is not move:
            self._set_prompt(move)
        self._prompt_delivered = False
        self._last_word = None
        self.version += 1
        return []

    on_reply_lost = reply_lost

    # -- the event names of design 5.5 (thin wrappers) -------------------------------------------

    def start(self) -> list[Action]:
        """The first moves after the opening (``begin``)."""
        return self._emit(self.begin())

    def turn(self, text: str, index: int | None = None, judge: Any = None) -> list[Action]:
        """``on_turn`` with ``judge`` the parsed reading (a dict, a ``JudgeResult``), the raw
        model text, or None (late or invalid: the fallback).  In the wrap-up, where the call is the
        answer selection, a judge reading only says whether the candidate asked something."""
        if isinstance(judge, Mapping) and "lines" not in judge:
            route, call = self._classify(str(text or "").strip())
            if call == "select":
                judge = SelectResult(lines=(), topic="other", is_question=judge.get("kind") == "question_to_lexy")
        return self.on_turn(text, index, judge)

    def held_turn(self, index: int | None = None) -> list[Action]:
        self.on_held_turn(index)
        return []

    def hold_started(self) -> list[Action]:
        self.pause()
        return []

    def hold_ended(self, *, restate: bool = False) -> list[Action]:
        """The hold is over: the silence timers restart.  With ``track_delivery`` it is a
        disturbance (round 3 rule 1): the old leads are dropped, a prompt never heard stays owed,
        and with ``restate`` (nothing is being decided) a heard, unanswered question is asked once
        more: after any hold exactly one question, the current one."""
        self.resume()
        self._silence_step = 0
        self._silence_seen = 0.0
        if not self._track or self.finished:
            return []
        self.disturbed()
        self._hold_restate = []
        return self.restate_after_hold() if restate else self.current_prompt()

    def restate_after_hold(self) -> list[Action]:
        """The one question after a hold: the current one, unless a prompt never heard is still owed.
        Said on its own when the words the hold kept had to be read first."""
        if not self._track or self.finished:
            return []
        if self._landing_due():
            # The hold ran across the landing: land once, now, instead of restating the question.
            return self.on_deadline(hard=False)
        if self._prompt_delivered and not self._staged:
            moves = self._emit(self._unrecorded_moves(self._restate_now()))
            self._hold_restate = list(self._staged)
            return moves
        return self.current_prompt()

    @property
    def prompt_heard(self) -> bool:
        """The candidate has heard the current question and nothing else is owed."""
        return self._prompt_delivered and not self._staged

    def drop_hold_restate(self) -> None:
        """The hold's own resume line ("carry on") is the one line after this hold: the restate
        ``hold_ended`` staged is not said too (round 4 minor: one resume line after a face hold)."""
        restate = self._hold_restate
        self._hold_restate = []
        if restate and any(m is r for m in self._staged for r in restate):
            self._staged = [m for m in self._staged if not any(m is r for r in restate)]
            # The question was heard before the hold; the candidate carries on answering it.
            self._prompt_delivered = True
            self._last_heard = self._prompt_token
            self.version += 1

    def rejoined(self) -> list[Action]:
        self.resume()
        return self.on_rejoined()

    def camera_turn(self, answer: str | None = None) -> list[Action]:
        return self.on_camera_turn(answer or "")

    def silence(self, seconds: float, *, never_heard: bool = False) -> list[Action]:
        """``seconds`` of candidate silence since Lexy's last question ended (cumulative): every
        step whose time has come (10 s, 25 s, 45 s; 10 s for a confirmation or the questions loop;
        15 s after the presence check).  Nothing during a hold."""
        if self.finished or self.paused:
            return []
        moves: list[Action] = []
        for _ in range(8):
            due = self._silence_due()
            if due is None or seconds < due:
                break
            epoch = (self._current.id if self._current else None, self._awaiting, self.phase)
            self._silence_seen = due
            moves.extend(self.on_silence(never_heard=never_heard))
            if self.finished or epoch != (self._current.id if self._current else None, self._awaiting, self.phase):
                break
        return moves

    def _silence_due(self) -> float | None:
        if self._awaiting in ("still_there", "end_confirm", "gate_confirm", "questions"):
            return self.silence_wait()
        if self._current is None:
            return None
        if self._thinking_wait:
            return THINKING_WAIT_SECONDS
        return float(sum(SILENCE_STEPS[: min(self._silence_step, len(SILENCE_STEPS) - 1) + 1]))

    def tick(self, *, candidate_speaking: bool = False) -> list[Action]:
        """The clock moved: the scheduled deadline of the current part, if it ran out.  While the
        candidate is mid-turn the deadline waits for the turn to end (the turn is recorded for the
        topic first, then the time line replaces the follow-up), up to ``hard_deadline_left``.
        A hold in progress (``pause``) delays it until the hold ends, then it runs once: the wall
        clock counts the hold, so the landing is not moved later (R1.1).  The session never calls
        this: in a media, face or identity hold its driver is inside the hold, which gives the same
        result; during a browser microphone mute it calls ``on_deadline`` itself (attack m10)."""
        left = self.deadline_left()
        if left is None or left > 0 or self.paused:
            return []
        if candidate_speaking:
            hard = self.hard_deadline_left()
            if hard is not None and hard > 0:
                return []
        return self.on_deadline(hard=candidate_speaking)

    @staticmethod
    def _said_key(move: Action) -> str | None:
        if isinstance(move, SayLine):
            return move.line_id + "|" + str(move.values)
        if isinstance(move, SayText):
            return move.marker + "|" + move.text
        return None

    def _record_said(self, move: Action) -> None:
        """A line was said (delivered): the loop breaker's memory.  A worded line breaks a run; a
        hold or rejoin restate is not recorded (Y2)."""
        if self._is_unrecorded(move):
            return
        key = self._said_key(move)
        if key is None and isinstance(move, WordMove):
            self._worded_seq = getattr(self, "_worded_seq", 0) + 1
            key = f"worded#{self._worded_seq}"
        if key is not None:
            self._recent_lines = (self._recent_lines + [key])[-2:]

    def filter_repeats(self, moves: list[Action], *, record: bool = True) -> list[Action]:
        """Loop breaker (rule 4): no line is said a third time in a row (anything else Lexy says in
        between, a worded line included, breaks the run).  If one is about to be, the open topic is
        closed as it stands (flag ``not_understood``; a pending read-back leaves the gate
        ``unclear``) and the interview moves on.  It never closes a topic whose first ask was never
        heard (round 4, X2).  ``record`` False (the session): only check; the session records a line
        when it was delivered."""
        out: list[Action] = []
        for move in moves:
            key = None if self._is_unrecorded(move) else self._said_key(move)
            unheard_ask = (
                isinstance(move, SayText) and move.marker == "S-FIRST-ASK"
                and not getattr(self._by_id.get(move.topic_id or ""), "ask_heard", True)
            )
            if key is not None and not unheard_ask and len(self._recent_lines) >= 2 \
                    and self._recent_lines[-1] == key and self._recent_lines[-2] == key:
                self.loop_breaks += 1
                state = self._current
                if state is None or self.finished:
                    return out
                state.flags.add("not_understood")
                if state.status == "not_reached":
                    state.status = "partial" if state.answers else "unanswered"
                pending, self._gate_pending = self._gate_pending, None
                if pending is not None:
                    pending[0].live_gate = "unclear"
                elif state.topic.block == "qualify" and state.live_gate is None:
                    state.live_gate = "unclear"
                self._awaiting = None
                self._recent_lines = []
                return [*out, *self._finish_topic(state, ack=False, status_set=True)]
            if record:
                self._record_said(move)
            out.append(move)
        return out

    # -- silence and deadlines -------------------------------------------------------------------

    def on_silence(self, *, never_heard: bool = False) -> list[Action]:
        """``silence_wait()`` seconds of candidate silence (timers do not run in holds)."""
        if self.finished:
            return []
        prompt = self._prompt
        if prompt is not None and not self._prompt_delivered and any(m is prompt for m in self._staged):
            # Round 3 rule 2: the owed prompt was never heard: it is said again, with no ladder and
            # no "Take your time." (a worded move lost twice: its fixed line).
            self._prompt_cut_heard = False
            if isinstance(prompt, WordMove):
                state = self._by_id.get(prompt.topic_id)
                if state is not None and state.lost >= 2:
                    self._staged = [prompt.fallback if m is prompt else m for m in self._staged]
                    self._set_prompt(prompt.fallback)
                else:
                    self._unretract(prompt)
            if not self._track:
                owed = self.current_prompt()
                self._staged = []
                return self._emit(owed)
            self.disturbed()
            return self.current_prompt()
        return self._emit(self._on_silence(never_heard=never_heard))

    def _on_silence(self, *, never_heard: bool = False) -> list[Action]:
        awaiting = self._awaiting
        state = self._current
        if awaiting == "still_there":
            self._awaiting = None
            return self._end(outcome="candidate_left", reason="silence", goodbye="L-SIL-END")
        if awaiting == "end_confirm":
            self._awaiting = None
            return self._restate(as_i_was_asking=True)
        if awaiting == "gate_confirm":
            return self._gate_not_confirmed()
        if awaiting == "questions":
            self._awaiting = None
            assert state is not None
            return [SayLine("S-THANKS-QUESTIONS"), *self._finish_topic(state, ack=False)]
        if state is None:
            return []
        if never_heard and not state.answers and self._silence_step == 0:
            # Design 5.5 (V2-B2): a question met silence and nothing of the candidate's ever
            # arrived: the never-heard ladder, exactly as today.
            return [NoAudioLadder()]
        self._thinking_wait = False
        step = self._silence_step
        self._silence_step += 1
        if step == 0:
            return [SayLine("S-TAKE-TIME", interruptible=True)]
        if step == 1:
            self._awaiting = "offer_repeat"
            return [SayLine("S-OFFER-REPEAT")]
        self._awaiting = None
        state.status = "partial" if state.answers else "unanswered"
        if not state.answers:
            # Reset by any candidate turn (``on_turn``): two in a row means nobody spoke between.
            self._unanswered_streak += 1
        if self._unanswered_streak >= UNANSWERED_STREAK_FOR_PRESENCE:
            self._close_topic(state)
            self._awaiting = "still_there"
            return [SayLine("S-STILL-THERE", (("first_name", self._first_name),))]
        return [SayLine("S-MOVE-ON"), *self._finish_topic(state, ack=False, status_set=True)]

    def on_no_audio_ended(self) -> list[Action]:
        """The never-heard ladder ended with the candidate speaking (the session then feeds that
        turn through ``on_turn``): nothing more to do here."""
        self._silence_step = 0
        return []

    def on_deadline(self, *, hard: bool = False) -> list[Action]:
        """The scheduled deadline of the current part ran out (``deadline_left`` <= 0).  ``hard``:
        the hard cap cut in on a candidate still talking (no wrap-up question, only the closing)."""
        if self.finished:
            return []
        return self._emit(self._on_deadline(hard=hard))

    def _on_deadline(self, *, hard: bool = False) -> list[Action]:
        if self.phase in ("intro", "qualify", "core"):
            return self._time_short(close=hard)
        if self.phase == "wrapup":
            state = self._current
            if state is not None and state.status == "not_reached" and state.asked:
                state.status = "partial" if state.answers else "unanswered"
                self._close_topic(state)
            self._awaiting = None
            return self._closing()
        return []

    # -- the moves -------------------------------------------------------------------------------

    def _judged(self, state: TopicState, text: str, judge: JudgeResult) -> list[Action]:
        topic = state.topic
        kind = judge.kind
        if kind == "end_request" and self._end_confirm_declined:
            # The candidate has just answered S-CONFIRM-END without a stop phrase: not asked again
            # for the same request; the turn is an answer.
            kind = "answer"
        if kind == "end_request":
            if content_words(text) >= OPEN_ENDED_MIN_WORDS:
                self._keep_answer(state, text)  # a real answer that also asked to stop stays an answer
            self._awaiting = "end_confirm"
            return [SayLine("S-CONFIRM-END")]
        if kind in ("answer", "clarify", "off_topic") and _soft_decline(state, text, judge):
            # Polish P2: after a follow-up, a short "That's all I know." declines like "I don't
            # know": the topic ends with the answers it has, never the same point asked again.
            kind = "dont_know"
        if kind == "off_topic" and not judge.fallback:
            opening = self._opening_yes_no(state, text)
            if opening == "unclear":
                # Review R1: a hedged "Yes, ..." / "No, ..." is an answer, never a clear one: criteria
                # (and a must-have's gate) unclear, so a clarification follows; no read-back, no gate
                # move and no redirect.
                coverage = judge.coverage if judge.coverage in ("partial", "covered") else "partial"
                judge = replace(
                    judge, kind="answer", coverage=coverage,
                    criteria="unclear" if topic.kind == "criteria" else judge.criteria,
                    gate="unclear" if topic.block == "qualify" else judge.gate,
                )
                kind = "answer"
            elif opening is not None:
                # Z11 (b): a yes/no question answered by the turn's opening "Yes, ..." / "No, ..."
                # is answered, whatever the rest wanders into: kept, never redirected or asked again.
                judge = self._clear_opening_reading(state, text, judge, opening)
                kind = "answer"
            elif self._long_first_answer(state, text):
                # Sim fixes S3: a long first answer to a competency or open-ended question is never
                # redirected and asked again: a partial answer with nothing covered, so the missing
                # points are followed up instead.
                points = len(requirement_points(topic.requirements))
                judge = replace(judge, kind="answer", coverage="partial", missing=tuple(range(1, points + 1)))
                kind = "answer"
        if kind == "clarify":
            if judge.coverage != "none" and not judge.fallback:
                # Z11 (d): a turn that answers part of the question is never followed by the same
                # question again: it is an answer (the follow-up logic asks for the rest).
                judge = replace(judge, kind="answer")
                kind = "answer"
            else:
                return self._reword(state)
        if kind in ("refusal", "dont_know"):
            self._keep_answer(state, text)
            state.status = "declined"
            if topic.block == "qualify":
                state.live_gate = "unclear"
            variant = self._decline_variant
            self._decline_variant += 1
            return [SayLine("S-ACCEPT-DECLINE", variant=variant), *self._finish_topic(state, ack=False, status_set=True)]
        if kind in ("question_to_lexy", "eval_question", "off_topic", "instruction_to_lexy"):
            if topic.block == "wrapup":
                if kind == "question_to_lexy" and self.script.answer_candidate_questions:
                    # Answering is on but there are no answer lines: the hiring team answers it.
                    return self._candidate_question(state, text, SelectResult(lines=(), topic="other"))
                # A wrap-up topic with answering off: the hiring team answers; the topic is done.
                self._keep_answer(state, text)
                state.flags.add("candidate_question")
                return [SayLine("S-ASK-TEAM"), *self._finish_topic(state, ack=False)]
            if kind == "instruction_to_lexy":
                state.flags.add("injection_attempt")
            if kind == "question_to_lexy":
                state.flags.add("candidate_question")
            if judge.coverage != "none" and not judge.fallback:
                # Round 6 (Z6): the turn answers the open question: an ANSWER first (kept, judged
                # by the normal logic, never asked again).  The aside gets at most one short line,
                # and only a question about pay, dates or terms needs one; an instruction is ignored.
                aside: list[Action] = []
                if kind == "question_to_lexy" and _asks_about_terms(text):
                    aside = [SayLine("S-LATER" if self._questions_time_promised() else "S-ASK-TEAM")]
                reading = replace(judge, kind="answer")
                if kind == "instruction_to_lexy":
                    # Round 7 (F4): an instruction turn never decides a must-have by itself (a pass
                    # or a fail reading is unclear, so the check is asked about again), and its
                    # coverage is at most partial; the instruction itself is still ignored.
                    reading = replace(
                        reading,
                        gate="unclear" if reading.gate in ("pass", "fail") else reading.gate,
                        criteria="unclear" if reading.criteria in ("yes", "no") else reading.criteria,
                        coverage="partial" if reading.coverage == "covered" else reading.coverage,
                    )
                    self._instruction_turn = True
                try:
                    moves = self._judged(state, text, reading)
                finally:
                    self._instruction_turn = False
                return [*aside, *moves]
            state.holds += 1
            line = {
                "question_to_lexy": "S-LATER" if self._questions_time_promised() else "S-ASK-TEAM",
                "eval_question": "S-NO-EVAL",
                "off_topic": "S-REDIRECT",
                "instruction_to_lexy": "S-KEEP-TO-INTERVIEW",
            }[kind]
            if state.holds >= MAX_HOLDS:
                # Z6: one restate without an answer was already said: the question is never asked a
                # third time; the topic moves on (a must-have's live gate is unclear).
                state.status = "partial" if state.answers else "unanswered"
                if state.topic.block == "qualify" and state.live_gate not in ("pass", "fail"):
                    state.live_gate = "unclear"
                lead = [SayLine(line)] if kind == "question_to_lexy" else []
                after = self._finish_topic(state, ack=False, status_set=True)
                # Round 9 (R9-C): a neutral move-on, and only when another topic's question follows.
                follows = any(isinstance(m, SayText) and m.marker == "S-FIRST-ASK" for m in after)
                plain = [SayLine("S-MOVE-ON-PLAIN", interruptible=True, topic_id=state.id)] if follows else []
                return [*lead, *plain, *after]
            return [SayLine(line), *self._restate(as_i_was_asking=False)]
        # An answer.
        judge = self._settled_yes_no(state, text, judge)
        self._keep_answer(state, text)
        state.coverage = judge.coverage
        state.missing = judge.missing
        if topic.block == "qualify":
            gate = self._gate_reading(state, text, judge)
            if gate is not None:
                return gate
        return self._after_answer(state, text, judge)

    def _opening_yes_no(self, state: TopicState, text: str) -> str | None:
        """Z11 (b): "yes" / "no" when the open question asks for a yes or a no and the turn's first
        sentence opens with a clear yes or a clear no; "unclear" when that yes or no is hedged (review
        R1); None otherwise."""
        question = state.open_question or state.topic.question
        if not _is_yes_no_question(shape_sentence(question)):
            return None
        return _opening_clear_reply(text)

    @staticmethod
    def _clear_opening_reading(state: TopicState, text: str, judge: JudgeResult, opening: str) -> JudgeResult:
        """Z11 (b): the judge's reading of such a turn as an answer.  A must-have's gate follows the
        clear reading (a question with a negation in it stays unclear); elsewhere coverage is at least
        partial."""
        coverage = judge.coverage if judge.coverage in ("partial", "covered") else "partial"
        reading = replace(judge, kind="answer", coverage=coverage)
        if state.topic.block != "qualify":
            return reading
        if _REASK_NEGATION_RE.search(state.topic.question.lower()) is not None:
            return replace(reading, gate="unclear", criteria="unclear")
        if opening == "yes":
            return replace(reading, gate="pass", criteria="yes")
        heard = _opening_sentence(text)
        return replace(reading, gate="fail", criteria="no", heard=" ".join(heard.split()[:HEARD_MAX_WORDS]))

    def _settled_yes_no(self, state: TopicState, text: str, judge: JudgeResult) -> JudgeResult:
        """Sim fixes S2: on a yes/no criteria topic of the main interview (not a must-have check,
        whose gate rules stay as they are), an answer whose opening clause is a clear yes or a clear
        no (Z11's reading; a hedge makes it unclear) settles the topic's criteria reading, whatever
        the judge said (``unclear`` or null, coverage none, a late judge).  A reading the judge already
        gave as yes or no is kept; an instruction turn never settles it (round 7, F4).  Review R2: a
        take-back word early in the turn (``_takes_back``) leaves the judge's reading; review R7: so does
        a recruiter question with a negation in it (the must-have path's own guard)."""
        topic = state.topic
        if (
            topic.kind != "criteria" or topic.block == "qualify" or self._instruction_turn
            or judge.criteria in ("yes", "no")
            or _REASK_NEGATION_RE.search(topic.question.lower()) is not None
        ):
            return judge
        opening = self._opening_yes_no(state, text)
        if opening not in ("yes", "no") or _takes_back(text):
            return judge
        coverage = judge.coverage if judge.coverage in ("partial", "covered") else "partial"
        return replace(judge, kind="answer", criteria=opening, coverage=coverage)

    def _long_first_answer(self, state: TopicState, text: str) -> bool:
        """Sim fixes S3: the turn is the first answer to a competency or open-ended question of the
        main interview (a warm-up included; never a must-have check or a wrap-up topic) that has at
        least one requirement point (review R6: without points today's redirect stays), and it is long
        (at least ``LONG_ANSWER_WORDS`` words)."""
        topic = state.topic
        return (
            topic.kind in ("competency", "open_ended") and topic.block not in ("qualify", "wrapup")
            and bool(requirement_points(topic.requirements)) and not state.answers
            and len(_WORD_RE.findall(text)) >= LONG_ANSWER_WORDS
        )

    def _questions_time_promised(self) -> bool:
        """S-LATER promises time for questions only when the closing really has it (ruling P4)."""
        return self.script.answer_candidate_questions and bool(self.script.wrapup_topics)

    def _after_answer(self, state: TopicState, text: str, judge: JudgeResult) -> list[Action]:
        topic = state.topic
        if self.remaining() <= 0 and topic.block in ("intro", "qualify", "core"):
            state.status = "covered" if self._fully(state, judge) else "partial"
            state.flags.add("time_cut")
            self._close_topic(state)
            return self._time_short()
        if topic.block in ("intro", "wrapup"):
            # Warm-ups and closing topics are not rated: at most one follow-up for a thin answer.
            if topic.block == "intro" and state.follow_ups < 1 and judge.thin and self._time_state == "ok":
                if self._over_budget(state):
                    return self._budget_spent(state, judge)
                return self._follow_up(state, judge)
            state.status = "covered" if not judge.thin else "partial"
            return self._finish_topic(state, ack=True, status_set=True, last_answer=text)
        if topic.block == "qualify" and not self._instruction_turn and (
                state.live_gate == "pass" or (judge.fallback and _clear_yes(text))):
            # Round 6 (Z10): a must-have that is passed (or answered with a clear yes the judge was too
            # late to read) gets no follow-up; the after-call review reads a late one.
            state.status = "covered" if state.live_gate == "pass" else "partial"
            return self._finish_topic(state, ack=True, status_set=True, last_answer=text)
        if self._over_budget(state) and self._wants_follow_up(state, judge, backstop=False):
            # Round 6 (Z8): the topic's own budget is checked first: past 1.5x at a turn boundary the
            # time line once and the next topic (the 2x cap below is only a silent backstop).
            return self._budget_spent(state, judge)
        if self._obtained(state, judge) and not self._wants_follow_up(state, judge):
            state.status = "covered" if self._fully(state, judge) else "partial"
            return self._finish_topic(state, ack=True, status_set=True, last_answer=text)
        if self._wants_follow_up(state, judge):
            if self._over_budget(state):
                return self._budget_spent(state, judge)
            return self._follow_up(state, judge)
        # The budget is used: the answer stands as it is.
        if topic.kind == "criteria":
            state.status = "covered" if judge.criteria in ("yes", "no") else "partial"
        else:
            state.status = "covered" if self._fully(state, judge) else "partial"
        return self._finish_topic(state, ack=True, status_set=True, last_answer=text)

    def _budget_seconds(self, state: TopicState) -> float:
        """R3-C: 1.5 x the topic's planned seconds, at least 45 s."""
        planned = state.topic.estimate_seconds or topic_estimate_seconds(state.topic.kind, state.topic.depth)
        return max(TOPIC_BUDGET_MIN_SECONDS, TOPIC_BUDGET_FACTOR * float(planned or 0))

    def _over_budget(self, state: TopicState) -> bool:
        """No time pressure (R1.3): a topic has no time budget, so this is never true (S-TOPIC-TIME
        and ``_budget_spent`` are unreachable); the follow-up level alone bounds a topic."""
        del state
        return False

    def _budget_spent(self, state: TopicState, judge: JudgeResult | None) -> list[Action]:
        """R3-C, at a turn boundary: the topic is past its budget, so no further follow-up: one
        short fixed time line and the next topic; the topic stands as answered.  A must-have check
        with no clear pass or fail is ``unclear`` and the interview goes on."""
        if judge is not None and self._fully(state, judge):
            state.status = "covered"
        else:
            state.status = "partial" if state.answers else "unanswered"
        if state.topic.block == "qualify" and state.live_gate not in ("pass", "fail"):
            state.live_gate = "unclear"
        return [SayLine("S-TOPIC-TIME", interruptible=True), *self._finish_topic(state, ack=False, status_set=True)]

    def _fully(self, state: TopicState, judge: JudgeResult) -> bool:
        topic = state.topic
        if topic.kind == "criteria":
            return judge.criteria in ("yes", "no")
        if topic.kind == "open_ended" and not topic.requirements:
            return judge.kind == "answer" and content_words(" ".join(state.answers)) >= OPEN_ENDED_MIN_WORDS
        return judge.coverage == "covered"

    def _obtained(self, state: TopicState, judge: JudgeResult) -> bool:
        """Design 5.5.1 "answer obtained"."""
        topic = state.topic
        if topic.kind == "criteria":
            return judge.criteria in ("yes", "no") or state.clarifications >= self._max_clarifications(state)
        if topic.kind == "competency":
            return judge.coverage == "covered" or state.follow_ups >= self._follow_up_cap(state)
        substantive = judge.kind == "answer" and content_words(" ".join(state.answers)) >= OPEN_ENDED_MIN_WORDS
        if not topic.requirements:
            return substantive or state.follow_ups >= self._follow_up_cap(state)
        return (substantive and judge.coverage in ("partial", "covered")) or state.follow_ups >= self._follow_up_cap(state)

    def _max_clarifications(self, state: TopicState, *, backstop: bool = True) -> int:
        return self._capped(state, MAX_CLARIFICATIONS[state.depth_used], backstop=backstop)

    def _follow_up_cap(self, state: TopicState, *, backstop: bool = True) -> int:
        return self._capped(state, MAX_FOLLOW_UPS[state.depth_used], backstop=backstop)

    def _capped(self, state: TopicState, value: int, *, backstop: bool = True) -> int:
        """No time pressure (R1.3): nothing lowers the depth's own bound any more (no tight or
        critical pacing state, no silent 2x-estimate backstop)."""
        del state, backstop
        return value

    def _wants_follow_up(self, state: TopicState, judge: JudgeResult, *, backstop: bool = True) -> bool:
        """``backstop`` False: without the silent 2x-estimate cap (round 6, Z8: the budget's time
        line is decided on what the depth would still ask)."""
        topic = state.topic
        if topic.kind == "criteria":
            return judge.criteria not in ("yes", "no") and \
                state.clarifications < self._max_clarifications(state, backstop=backstop)
        cap = self._follow_up_cap(state, backstop=backstop)
        if state.follow_ups >= cap:
            return False
        minimum = MIN_FOLLOW_UPS_OK[state.depth_used] if self._time_state == "ok" else 0
        if state.follow_ups < minimum:
            return True
        if state.depth_used == "minimal":
            return judge.thin or (judge.coverage in ("none", "partial") and bool(topic.requirements))
        if topic.kind == "open_ended" and not topic.requirements:
            return judge.thin
        return judge.coverage != "covered" or bool(judge.missing)

    def _follow_up(self, state: TopicState, judge: JudgeResult) -> list[Action]:
        focus = judge.missing[:1]
        if state.topic.kind == "criteria":
            # Sim fixes S1: a yes/no clarification asks for the yes or the no (the CLARIFY note and
            # ``clarification_refusal``); refused, unavailable or late: the TA's question, as written,
            # after a fixed frame.  It counts once either way.
            state.clarifications += 1
            self._clarify_seq += 1
            fallback = SayLine("S-CLARIFY-YES-NO", (("question", state.topic.question),), interruptible=True,
                               topic_id=state.id)
            return [WordMove("follow_up", state.id, tuple(focus), fallback, clarify=True, seq=self._clarify_seq)]
        state.follow_ups += 1
        # A refused or late follow-up falls back to a neutral probe (never the topic title, as if
        # nothing had been answered): more of the same while points are missing or the answer was
        # thin, an example when the depth asks for one more layer.
        probe = "S-PROBE-EXAMPLE" if (judge.coverage == "covered" and not judge.missing and not judge.thin) \
            else "S-PROBE-MORE"
        fallback = SayLine(probe, interruptible=True, topic_id=state.id)
        return [WordMove("follow_up", state.id, tuple(focus), fallback)]

    def _reword(self, state: TopicState) -> list[Action]:
        if self._over_budget(state):
            return self._budget_spent(state, None)
        if state.rewordings >= MAX_REWORDINGS:
            state.flags.add("not_understood")
            state.status = "partial" if state.answers else "unanswered"
            return [SayLine("S-MOVE-ON"), *self._finish_topic(state, ack=False, status_set=True)]
        state.rewordings += 1
        fallback = SayLine("S-REWORD-FALLBACK", (("question", state.topic.question),), interruptible=True,
                           topic_id=state.id)
        return [WordMove("reword", state.id, (), fallback)]

    def _repeat(self, state: TopicState) -> list[Action]:
        if state.repeats == 0:
            state.repeats += 1
            return [SayText(state.open_question, "S-REPEAT", "ta", interruptible=True, is_question=True,
                            topic_id=state.id, model=state.model_question)]
        return self._reword(state)

    def _restate(self, *, as_i_was_asking: bool) -> list[Action]:
        question = self.open_question()
        if question is None:
            return []
        topic_id = self._current.id if self._current is not None else None
        model = bool(self._current is not None and self._current.model_question)
        if as_i_was_asking:
            return [SayLine("S-AS-I-WAS-ASKING", (("question", question),), interruptible=True, topic_id=topic_id,
                            model=model)]
        return [SayText(question, "S-RESTATE", "ta", interruptible=True, is_question=True, topic_id=topic_id,
                        model=model)]

    # -- the must-have gate (5.5.3) --------------------------------------------------------------

    def _gate_reading(self, state: TopicState, text: str, judge: JudgeResult) -> list[Action] | None:
        topic = state.topic
        if judge.fallback:
            state.live_gate = state.live_gate or "unclear"
            return None
        can_fail = bool(topic.pass_rule) or (topic.kind == "criteria" and judge.criteria == "no")
        if judge.gate == "pass":
            state.live_gate = "pass"
            return None
        if judge.gate != "fail" or not can_fail:
            state.live_gate = "unclear" if judge.gate in ("fail", "unclear") else state.live_gate
            return None
        if state.readback_done:
            # At most ONE read-back per check, ever: a second fail reading stays unclear and the
            # interview goes on as if the gate were open (the after-call review decides).
            state.live_gate = "unclear"
            return None
        heard = _clean_heard(judge.heard)
        if heard is None or not _whole_words_in(fold_reply(heard), fold_reply(" ".join(state.answers))):
            state.live_gate = "unclear"
            return None
        state.readback_done = True
        self._gate_pending = (state, heard)
        # Until a strict yes confirms it, the live gate is unclear (never null while the read-back
        # is pending, even if holds and rejoins keep re-saying it, Y2).
        state.live_gate = "unclear"
        self._awaiting = "gate_confirm"
        return [SayLine("S-CONFIRM-HEARD", (("heard", heard),), topic_id=state.id)]

    def _gate_answer(self, text: str) -> list[Action]:
        pending, self._gate_pending = self._gate_pending, None
        if pending is None:
            return self._advance()
        state, heard = pending
        if is_strict_yes(text):
            state.live_gate = "fail"
            state.status = "covered"
            self._close_topic(state)
            self._gate_status = "failed"
            self._gate_failed_topic = state.id
            self._gate_confirmed = True
            self._gate_heard = heard[:HEARD_MAX_CHARS]
            self.end_reason = "gate_failed"
            for other in self._topics:
                if other.topic.block in ("qualify", "core") and other.status == "not_reached" and not other.asked:
                    other.status = "skipped_gate"
            return [SayLine("S-GATE-END"), *self._start_wrapup(say_start=False)]
        # Anything else: not confirmed; the interview goes on (any doubt continues).
        self._keep_answer(state, text)
        state.live_gate = "unclear"
        state.status = "partial"
        return self._finish_topic(state, ack=True, status_set=True)

    def _gate_not_confirmed(self) -> list[Action]:
        pending, self._gate_pending = self._gate_pending, None
        self._awaiting = None
        if pending is None:
            return self._advance()
        state, _heard = pending
        state.live_gate = "unclear"
        state.status = "partial"
        return self._finish_topic(state, ack=False, status_set=True)

    # -- the candidate's questions (5.6) ---------------------------------------------------------

    def _candidate_question(self, state: TopicState, text: str, select: SelectResult | None) -> list[Action]:
        state.flags.add("candidate_question")
        if self._awaiting != "questions":
            self._keep_answer(state, text)
        if select is not None and not select.fallback and not select.is_question and self._awaiting != "questions":
            # Not a question: the closing topic was answered.
            return self._finish_topic(state, ack=True, last_answer=text)
        if (select is None or select.fallback) and not looks_like_question(text):
            # The selection failed and the turn does not read as a question: nothing is used up.
            if self._awaiting == "questions":
                return [SayLine("S-ANYTHING-ELSE")]
            return self._finish_topic(state, ack=True, last_answer=text)
        self._questions_answered += 1
        spoken: list[Action] = []
        lines = {line.id: line for line in self.script.answer_lines}
        chosen = [] if select is None or select.fallback else [lines[n] for n in select.lines if n in lines]
        if select is not None and select.topic in ("pay", "dates"):
            # Pay and dates only from the TA's facts lines (owner, decisions-3 A3).
            chosen = [line for line in chosen if line.source == "facts"]
        chosen = chosen[:MAX_ANSWER_LINES_SPOKEN]
        if chosen:
            spoken = [SayText(line.text, "S-ANSWER-LINE", "answer_line", interruptible=True) for line in chosen]
        else:
            spoken = [SayLine("S-ASK-TEAM")]
        if self._questions_answered >= MAX_CANDIDATE_QUESTIONS or self._wrap_left() <= 0:
            self._awaiting = None
            return [*spoken, SayLine("S-THANKS-QUESTIONS"), *self._finish_topic(state, ack=False)]
        self._awaiting = "questions"
        return [*spoken, SayLine("S-ANYTHING-ELSE")]

    # -- topics, phases and pacing ---------------------------------------------------------------

    def _topic_seconds(self, state: TopicState) -> float:
        if state.started_at is None:
            return state.seconds
        return state.seconds + max(0.0, self.interview_seconds() - state.started_at)

    def _close_topic(self, state: TopicState) -> None:
        if state.started_at is not None:
            state.seconds = self._topic_seconds(state)
            state.started_at = None

    def _finish_topic(
        self, state: TopicState, *, ack: bool, status_set: bool = False, last_answer: str = ""
    ) -> list[Action]:
        if not status_set and state.status == "not_reached":
            state.status = "covered" if state.answers else "unanswered"
        self._close_topic(state)
        return self._advance(ack=ack, react_to=(state, last_answer) if ack and last_answer else None)

    def _react(self, react_to: tuple[TopicState, str] | None) -> list[Action]:
        """R3-A: never a model-worded reaction; a fixed S-ACK (its variant is chosen when the moves
        are tidied, rotated so the same one is never said twice in a row)."""
        del react_to
        return [SayLine("S-ACK", interruptible=True)]

    def _next_index(self) -> int | None:
        for index in range(self._cursor + 1, len(self._topics)):
            if self._topics[index].status == "not_reached" and not self._topics[index].asked:
                return index
        return None

    def _advance(self, *, ack: bool = False, react_to: tuple[TopicState, str] | None = None) -> list[Action]:
        """Close the open topic and ask the next one (with its phase and section bridge)."""
        if self.finished:
            return []
        self._awaiting = None
        self._silence_step = 0
        actions: list[Action] = self._react(react_to) if ack else []
        index = self._next_index()
        if index is None:
            self._current = None
            if self.phase != "wrapup":
                return [*actions, *self._start_wrapup(say_start=True)]
            return [*actions, *self._closing()]
        state = self._topics[index]
        block = state.topic.block
        if block == "wrapup" and self.phase != "wrapup":
            return [*actions, *self._start_wrapup(say_start=True)]
        if block in ("qualify", "core"):
            if self.remaining() <= 0:
                return [*actions, *self._time_short()]
            self._plan()
            if state.status == "skipped_time":
                return [*actions, *self._advance()]
        self._cursor = index
        self._current = state
        if self.phase != block:
            self.phase = block
            actions.append(EnterPhase(block))
        if block == "core" and state.topic.section_id not in self._section_spoken:
            self._section_spoken.add(str(state.topic.section_id))
            section = self.script.section(state.topic.section_id)
            if section is not None and section.title:
                actions.append(SayLine("S-SECTION", (("section_title", section.title),)))
        state.asked = True
        state.started_at = self.interview_seconds()
        worded = self._worded_asks.get(state.id)
        if worded:
            # R5-A: the first ask in Lexy's own words (prepared and checked by the session); its
            # repeats and restates say the same words.  The TA's question stays the topic's question.
            state.questions = [worded]
            state.model_question = True
            actions.append(SayText(worded, "S-FIRST-ASK", "ta", interruptible=True, is_question=True,
                                   topic_id=state.id, model=True))
        else:
            actions.append(SayText(state.topic.question, "S-FIRST-ASK", "ta", interruptible=True, is_question=True,
                                   topic_id=state.id))
        return actions

    def topic_of(self, topic_id: str) -> StructuredTopic | None:
        """The script topic ``topic_id`` (None: unknown)."""
        state = self._by_id.get(topic_id)
        return state.topic if state is not None else None

    def topics_to_reword(self) -> list[StructuredTopic]:
        """R5-A: the topics whose first ask Lexy says in her own words: every topic with a TA
        question, except one the API already personalised to the resume and (round 6, Z1) a
        must-have check, whose TA text is spoken exactly as written."""
        return [state.topic for state in self._topics
                if state.topic.question and state.topic.question_source != "personalised"
                and state.topic.block != "qualify"]

    def set_worded_ask(self, topic_id: str, text: str) -> None:
        """R5-A: a checked rewording of ``topic_id``'s question, used if it is ready when the topic
        is asked (a topic already asked keeps what it was asked with).  Never for a must-have check
        (round 6, Z1)."""
        state = self._by_id.get(topic_id)
        if state is not None and not state.asked and text and state.topic.block != "qualify":
            self._worded_asks[topic_id] = text

    def _start_wrapup(self, *, say_start: bool) -> list[Action]:
        actions: list[Action] = []
        if self.phase != "wrapup":
            self.phase = "wrapup"
            actions.append(EnterPhase("wrapup"))
            if say_start:
                actions.append(SayLine("S-WRAP-START"))
        index = next(
            (i for i, s in enumerate(self._topics) if s.topic.block == "wrapup" and s.status == "not_reached" and not s.asked),
            None,
        )
        if index is None or self._wrap_left() <= 0:
            return [*actions, *self._closing()]
        self._cursor = index - 1
        return [*actions, *self._advance()]

    def _time_short(self, *, close: bool = False) -> list[Action]:
        """Design 5.7 step 4: no time for more questions: the rest is skipped for time.  ``close``
        (the hard cap cut in on the candidate): no wrap-up question, only the closing."""
        state = self._current
        if state is not None and state.topic.block in ("intro", "qualify", "core"):
            if state.status == "not_reached" and not state.answers:
                # No answer yet (its first ask never heard, round 4 X2, or the candidate had no time
                # to answer it): our own stop never counts against the candidate (R1.6, attack M5).
                state.status = "skipped_time"
                self._skipped_for_time += 1
            if state.status == "not_reached":
                state.status = "partial"
            if state.status in ("partial", "unanswered", "skipped_time"):
                state.flags.add("time_cut")  # cut for time: answered in part, or not at all
            self._close_topic(state)
        for other in self._topics:
            if other.topic.block in ("intro", "qualify", "core") and other.status == "not_reached" and not other.asked:
                other.status = "skipped_time"
                self._skipped_for_time += 1
        self._time_cut = True
        if self.end_reason is None:
            self.end_reason = "time"
        self._current = None
        self._awaiting = None
        if close:
            return [*self._time_line_if_more(close=True), *self._closing()]
        return [*self._time_line_if_more(close=False), *self._start_wrapup(say_start=False)]

    def _time_line_if_more(self, *, close: bool) -> list[Action]:
        """Round 6 (Z10): "let's move to the last part" only when a wrap-up topic will really be
        asked after it (never before the goodbye alone).  ``close`` (the hard cap cut in on a
        candidate still talking): one short fixed line saying why, S-TIME-UP, then the closing."""
        if close:
            return [SayLine("S-TIME-UP")]
        follows = self._wrap_left() > 0 and any(
            s.topic.block == "wrapup" and s.status == "not_reached" and not s.asked for s in self._topics)
        return [SayLine("S-TIME-SHORT")] if follows else []

    def _plan(self) -> None:
        """No time pressure (R1.2): nothing is planned ahead.  No depth is lowered and no topic is
        skipped before the safety stop's landing; ``_time_state`` stays "ok" and ``_downgrades`` 0."""
        return

    def _closing(self) -> list[Action]:
        if self.finished:
            return []
        self._current = None
        self._awaiting = None
        self.phase = "closing"
        actions: list[Action] = [EnterPhase("closing")]
        if self.script.closing_note:
            actions.append(SayText(self.script.closing_note, "S-TA-CLOSING", "ta", interruptible=False))
        return [*actions, *self._end(outcome="complete", reason=self.end_reason or "completed")]

    def _end_by_candidate(self) -> list[Action]:
        state = self._current
        if state is not None and state.status == "not_reached":
            state.status = "ended_early"
            self._close_topic(state)
        self.end_reason = "candidate_end"
        outcome = "complete" if self.rated_part_reached else "candidate_left"
        return self._end(outcome=outcome, reason="candidate_end")

    def _end(self, *, outcome: str, reason: str, goodbye: str | None = None) -> list[Action]:
        self._frozen_seconds = self.interview_seconds()  # the interview ends here (rambler ruling)
        self.finished = True
        self.end_reason = reason
        state = self._current
        if state is not None and state.status == "not_reached" and state.asked:
            state.status = "ended_early"
        if state is not None:
            self._close_topic(state)
        self._current = None
        actions: list[Action] = []
        if goodbye is not None:
            actions.append(SayScript(goodbye))
        actions.append(Finish(outcome, reason))
        return actions

    def stop(self, end_reason: str) -> None:
        """The session ended for another reason (``candidate_left`` for a disconnect or silence,
        ``system`` for a stop on our side).  A conductor that already finished keeps its reason."""
        if not self.finished:
            self._frozen_seconds = self.interview_seconds()
            self.finished = True
            self.end_reason = end_reason if end_reason in END_REASONS else "system"
            state = self._current
            if state is not None:
                if state.status == "not_reached" and state.asked:
                    state.status = "ended_early"
                self._close_topic(state)
            self._current = None

    # -- the ledger (LedgerV1, design 3.3) -------------------------------------------------------

    def ledger(self, *, final: bool = False) -> dict[str, Any]:
        """The ledger the session posts (a checkpoint, or the final one)."""
        topics = []
        for state in self._topics:
            status = state.status
            if status not in TOPIC_STATUSES:
                status = "partial" if state.answers else "unanswered"
            if final and status == "not_reached" and state.asked:
                status = "ended_early"
            topics.append(
                {
                    "topic_id": state.id,
                    "block": state.topic.block,
                    "status": status,
                    "question_source": state.topic.question_source,
                    "depth_planned": state.topic.depth,
                    "depth_used": state.depth_used,
                    "follow_ups": min(8, state.follow_ups + state.clarifications),
                    "rewordings": min(4, state.rewordings),
                    "holds": min(6, state.holds),
                    "first_turn": state.first_turn,
                    "last_turn": state.last_turn,
                    "seconds": round(min(LEDGER_SECONDS_MAX, self._topic_seconds(state)), 1),
                    "live_gate": state.live_gate if state.topic.block == "qualify" else None,
                    "flags": [flag for flag in LEDGER_FLAGS if flag in state.flags],
                }
            )
        gate_status = self._gate_status
        if gate_status == "not_run" and any(
            s.topic.block == "qualify" and s.asked for s in self._topics
        ):
            gate_status = "passed"
        end_reason = self.end_reason
        if end_reason is not None and end_reason not in END_REASONS:
            end_reason = "system"
        return {
            "schema": 1,
            "bot_version_id": self.script.bot_version_id,
            "content_sha": self.script.content_sha,
            # F7/F8: the interview clock when the end was decided (frozen in ``_end``), as the live API
            # contract reads it; the closing lines after that decision are not in it.
            "interview_seconds": round(min(LEDGER_SECONDS_MAX, self.interview_seconds()), 1),
            "end_reason": end_reason if (final or self.finished) else None,
            "rated_part_reached": bool(self.rated_part_reached),
            "gate": {
                "status": gate_status,
                "failed_topic_id": self._gate_failed_topic,
                "confirmed": bool(self._gate_confirmed),
                "heard": self._gate_heard,
            },
            "topics": topics,
            "lexy_model_turns": sorted(self._model_turns)[:400],
            # R1.9 (attack M1): ``effective_minutes`` is retired in place at 30 so an older API, which
            # requires it, still accepts the ledger; ``downgrades`` is always 0 now.
            "pacing": {
                "downgrades": min(30, self._downgrades),
                "skipped_for_time": min(30, self._skipped_for_time),
                "effective_minutes": RETIRED_EFFECTIVE_MINUTES,
            },
        }

    def next_seq(self) -> int:
        """The next ledger sequence number (1, 2, ...)."""
        self._seq += 1
        return self._seq


# ---- helpers -----------------------------------------------------------------------------------


# Lines that ask something: the prompt of a decision (round 3).
_PROMPT_LINES = frozenset({
    "S-CONFIRM-HEARD", "S-CONFIRM-END", "S-ANYTHING-ELSE", "S-STILL-THERE", "S-AS-I-WAS-ASKING", "S-OFFER-REPEAT",
    "S-REWORD-FALLBACK", "S-PROBE-MORE", "S-PROBE-EXAMPLE", "S-CLARIFY-YES-NO",
})
# Transition lines: owed until said (a cut one is said again before the prompt).
_BRIDGE_LINES = frozenset({
    "S-SECTION", "S-TIME-SHORT", "S-TIME-UP", "S-TOPIC-TIME", "S-WRAP-START", "S-GATE-END", "S-AGENDA",
})
# R3-A: no acknowledgement right before these (the line itself is acknowledgement enough).
_NO_ACK_BEFORE_LINES = frozenset({
    "S-SECTION", "S-TIME-SHORT", "S-TIME-UP", "S-TOPIC-TIME", "S-WRAP-START", "S-AS-I-WAS-ASKING", "S-GATE-END",
})


# A camera or presence question ("can you see me?"): a control turn, never part of a topic's span.
_CAMERA_QUESTION_RE = re.compile(
    r"\b(?:can|could) you (?:see|hear) me\b|\bam i (?:visible|audible)\b|\bis my (?:camera|video|mic|microphone)\b"
    r"|\bare you able to (?:see|hear) me\b"
)


# Round 5 (Y3): a backchannel alone ("Okay.", "Mm-hm.", "Right.", "Yeah.") said while Lexy talks or
# between lines: never a turn in flight for the driver, never part of a span or the judge's context
# when it arrives as an open row or a late turn.
BACKCHANNELS = frozenset(
    fold_reply(phrase)
    for phrase in (
        "okay", "ok", "okay okay", "mm", "mmm", "mhm", "mm-hm", "mm hm", "mm-hmm", "mm hmm", "uh-huh", "uh huh",
        "hmm", "hm", "right", "right right", "yeah", "yeah yeah", "yes", "yep", "yup", "sure", "i see", "got it",
        "alright", "all right", "haan", "haan ji", "ji", "achha", "accha", "okay sure", "oh okay", "ah okay",
    )
)


# Round 6 (Z2): "I didn't understand" is read without the judge ONLY when it is the whole turn: a
# short turn (at most ``NOT_UNDERSTOOD_MAX_WORDS`` words) made of not-understanding phrases and
# fillers alone.  Anything longer ("I don't understand why they chose Mongo, so I pushed for
# Postgres.") goes to the judge, which keeps an answer as one and rewords only on ``clarify``.
_NU_OBJECT = (
    r"(?:\s+(?:it|that|this|you|the\s+question|your\s+question|that\s+question|this\s+question|the\s+last\s+question"
    r"|what\s+you\s+(?:mean|meant|said|want|are\s+asking|'re\s+asking|were\s+asking)|what\s+you're\s+asking"
    r"|what\s+that\s+means|what\s+it\s+means))?"
)
_NU_PHRASE = (
    r"(?:(?:i\s+)?(?:still\s+)?(?:didn'?t|don'?t|did\s+not|do\s+not)\s+(?:quite\s+|really\s+|fully\s+)?"
    r"(?:understand|follow|get)" + _NU_OBJECT + r")"
    r"|(?:(?:i'?m|i\s+am)\s+(?:still\s+)?(?:a\s+bit\s+|a\s+little\s+|bit\s+|little\s+|kind\s+of\s+|quite\s+|really\s+"
    r"|so\s+|totally\s+)?(?:confused|lost)(?:\s+(?:here|now|by\s+(?:that|this|the\s+question)))?)"
    r"|(?:(?:i'?m\s+|i\s+am\s+)?not\s+sure\s+(?:what\s+you\s+(?:mean|meant|are\s+asking|'re\s+asking)|what\s+you're\s+asking"
    r"|what\s+(?:that|this|it)\s+means|i\s+(?:understand|follow|get)" + _NU_OBJECT + r"))"
    r"|(?:what\s+(?:do|did)\s+you\s+mean(?:\s+by\s+(?:that|this|it))?)"
    r"|(?:what\s+does\s+(?:that|this|it)\s+mean)"
    r"|(?:(?:what\s+is|what's)\s+the\s+meaning\s+of\s+(?:the|that|this)\s+question|meaning\s+of\s+the\s+question)"
    r"|(?:(?:can|could)\s+you\s+(?:please\s+)?(?:explain|clarify|rephrase)(?:\s+(?:it|that|this|the\s+question))?)"
)
_NU_FILLER = (
    r"(?:sorry|i'?m\s+sorry|i\s+am\s+sorry|excuse\s+me|um+|uh+|hmm+|oh|er|okay|ok|actually|so|honestly|again"
    r"|please|ma'?am|sir|lexy)"
)
_NOT_UNDERSTOOD_WHOLE_RE = re.compile(
    r"(?:" + _NU_FILLER + r"\s+)*(?:" + _NU_PHRASE + r")"
    r"(?:\s+(?:" + _NU_FILLER + r"\s+)*(?:" + _NU_PHRASE + r"))?(?:\s+" + _NU_FILLER + r")*"
)
NOT_UNDERSTOOD_MAX_WORDS = 8


def is_not_understood(text: object) -> bool:
    """The whole turn says the candidate did not understand the question ("I didn't understand",
    "Sorry, what do you mean?", "Could you rephrase that?"), at most ``NOT_UNDERSTOOD_MAX_WORDS``
    words (R5-A point 5, round 6 Z2): the reword move without the judge, and a control turn.  A
    longer turn, or one that says anything else, is never read here."""
    raw = str(text or "").lower().replace("\u2019", "'")
    if len(raw.split()) > NOT_UNDERSTOOD_MAX_WORDS:
        return False
    folded = " ".join(re.sub(r"[^a-z0-9' ]+", " ", raw).split())
    return bool(folded) and _NOT_UNDERSTOOD_WHOLE_RE.fullmatch(folded) is not None


def is_backchannel(text: object) -> bool:
    """The whole text, folded, is only a backchannel (no "?")."""
    raw = str(text or "")
    return "?" not in raw and fold_reply(raw) in BACKCHANNELS


# Round 6 (Z5): a bare yes or no, which answers a yes/no question even when it arrives late.
BARE_YES_NO = frozenset(
    fold_reply(phrase)
    for phrase in ("yes", "yeah", "yep", "yup", "yes yes", "yeah yeah", "haan", "haan ji", "no", "nope", "nah",
                   "no no")
)


# Round 6 (Z6): an aside asking about pay, dates or terms (the only aside, next to a real answer,
# that gets a line: S-LATER or S-ASK-TEAM).
_TERMS_ASIDE_RE = re.compile(
    r"\b(?:salary|salaries|pay|paid|paying|ctc|compensation|package|bonus|bonuses|stipend|incentives?|commission"
    r"|lakhs?|lpa|money|benefits?|perks|equity|stock|esops?|hike|increment|join|joining|start\s+date|notice|deadline"
    r"|dates?|timeline|how\s+soon|when\s+(?:can|do|would|will|could|should)\s+i\s+(?:start|join|hear)|next\s+round"
    r"|terms|contract|offer|probation|bond|leaves?|holidays?|working\s+hours|shifts?|remote|hybrid|work\s+from\s+home"
    r"|wfh|relocat\w*|location)\b"
)


_CLEAR_YES_LEADS = frozenset({"yes", "yeah", "yep", "yup", "haan", "absolutely", "definitely", "certainly"})
_CLEAR_YES_DOUBT = frozenset({"not", "no", "never", "but", "although", "though", "except", "maybe", "partly"})
# Sim fixes S2 (orchestrator's rulings, with review R3): hedges.  A yes or a no whose reply (or opening
# clause) holds one of these whole words or phrases is never a CLEAR yes or no ("Yeah, I think I can
# manage that.", "More or less."): the opening reader calls it "unclear".  One list, used by
# ``_clear_yes`` and ``_opening_clear_reply`` alike (must-have checks included).  "kind of" and "sort of"
# count only when nothing but punctuation or the end of the clause follows them ("Yeah, kind of." is
# hedged; "this kind of work" is not).
_HEDGE_WORDS = frozenset({
    "think", "guess", "suppose", "probably", "maybe", "perhaps", "possibly", "mostly", "mainly", "hopefully",
    "might", "unsure", "depends", "try", "trying", "sometimes", "usually", "generally",
})
_HEDGE_PHRASES = ("should be", "more or less", "not sure", "in most cases")
_HEDGE_TAIL_RE = re.compile(r"\b(?:kind|sort)\s+of\s*(?:[.,!?;:\u2026]|$)")


def _has_hedge(text: object) -> bool:
    """Sim fixes S2: ``text`` (a reply or a clause after its reply word) holds a hedge."""
    low = str(text or "").lower().replace("\u2019", "'").strip()
    words = fold_reply(low.replace("n't", " not")).split()
    if set(words) & _HEDGE_WORDS:
        return True
    padded = " " + " ".join(words) + " "
    if any(" " + phrase + " " in padded for phrase in _HEDGE_PHRASES):
        return True
    return _HEDGE_TAIL_RE.search(low) is not None


def _after_first_word(text: object) -> str:
    """The text after its first word (the reply word of "Yes, ..." / "No, ...")."""
    parts = str(text or "").strip().split(None, 1)
    return parts[1] if len(parts) > 1 else ""


def _clear_yes(text: object) -> bool:
    """Round 6 (Z10): the reply opens with a yes and says nothing that hedges or negates it."""
    raw = str(text or "")
    words = fold_reply(raw.lower().replace("’", "'").replace("n't", " not")).split()
    return "?" not in raw and bool(words) and words[0] in _CLEAR_YES_LEADS \
        and not set(words[1:]) & _CLEAR_YES_DOUBT and not _has_hedge(_after_first_word(raw))


_OPENING_SENTENCE_RE = re.compile(r"^(.+?[.!?])(?:\s|$)", re.DOTALL)


def _opening_sentence(text: object) -> str:
    """The turn's first sentence (the whole turn when it has no sentence end)."""
    raw = " ".join(str(text or "").split())
    match = _OPENING_SENTENCE_RE.match(raw)
    return (match.group(1) if match else raw).strip()


# Z11: where the opening reply ends: a sentence end, or a clause boundary (", and", ", but", ", so",
# ", because", " and that ", ";", a dash) after the reply word.  At most ``OPENING_CLAUSE_WORDS`` words.
_OPENING_CLAUSE_END_RE = re.compile(
    r",\s*(?:and|but|so|because)\b|\s+and\s+that\b|;|\s[-\u2013\u2014]\s|\s[\u2013\u2014]|[\u2013\u2014]\s"
)
OPENING_CLAUSE_WORDS = 12
# A reply turned round straight after its first word ("Yes, but only if ...", "No, but I have ...").
_TURN_ROUND_WORDS = frozenset({"but", "although", "though", "except", "however", "unless", "only", "if"})


def _opening_clause(text: object) -> str:
    """Z11: the turn's opening clause: up to the first sentence end or clause boundary after the
    reply word, at most ``OPENING_CLAUSE_WORDS`` words (a run-on answer that wanders is cut there)."""
    first = _opening_sentence(text)
    head, _space, rest = first.partition(" ")
    match = _OPENING_CLAUSE_END_RE.search(rest)
    clause = (head + " " + rest[: match.start()]) if match else first
    return " ".join(clause.split()[:OPENING_CLAUSE_WORDS]).strip()


# Review R1 (extended): the yes and no words a hedged opening clause may hold anywhere.
_YES_NO_WORDS = frozenset({"yes", "yeah", "yep", "yup", "haan", "no", "nope", "nah"})


def _opening_clear_reply(text: object) -> str | None:
    """Z11 (b): "yes" when the turn's opening clause is a clear yes (``_clear_yes``), "no" when it
    opens with a plain no that the clause itself does not turn round; None otherwise ("Yes, but ...",
    "No, but ...", "Yes?" and anything else go to the judge's own reading).  Review R1: "unclear" for a
    yes or a no whose clause holds a hedge ("Yeah, I think I can manage that.", "No, I don't think
    so."): an answer, but never a clear one (it settles nothing and moves no gate)."""
    raw = str(text or "")
    words_all = fold_reply(raw.lower().replace("\u2019", "'")).split()
    if len(words_all) > 1 and words_all[1] in _TURN_ROUND_WORDS:
        return None
    clause = _opening_clause(raw)
    if "?" in clause:
        return None
    words = fold_reply(clause.lower().replace("\u2019", "'").replace("n't", " not")).split()
    if not words:
        return None
    if words[0] in _CLEAR_YES_LEADS:
        if _has_hedge(_after_first_word(clause)):
            return "unclear"
        return "yes" if _clear_yes(clause) else None
    if words[0] in ("no", "nope", "nah"):
        if set(words[1:]) & {"but", "although", "though", "except", "however", "yes", "actually"}:
            return None
        return "unclear" if _has_hedge(_after_first_word(clause)) else "no"
    if set(words) & _YES_NO_WORDS and _has_hedge(clause):
        # Review R1 (extended): a hedge first and a yes or no after it ("Sort of, yes.", "Probably not,
        # no.", "I think so, yes."): an answer, not yet clear.  A hedge with no yes or no word is left
        # to the judge, as before.
        return "unclear"
    return None


# Review R2: words that take back an opening yes or no ("Yes, I can work weekends. But not Sundays.").
# Looked for in the turn's first two sentences, at most its first ``TAKE_BACK_WORDS`` words.
_TAKE_BACK_WORDS = frozenset({"but", "except", "although", "though", "however", "unless", "only", "provided", "if"})
_TAKE_BACK_PHRASES = ("apart from", "as long as")
TAKE_BACK_WORDS = 30
_SENTENCE_END_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")


def _takes_back(text: object) -> bool:
    """Review R2: a take-back word or phrase in the turn's first two sentences, within its first
    ``TAKE_BACK_WORDS`` words (whichever ends first)."""
    raw = " ".join(str(text or "").split())
    window = " ".join(_SENTENCE_END_SPLIT_RE.split(raw)[:2]).split()[:TAKE_BACK_WORDS]
    words = fold_reply(" ".join(window).lower().replace("\u2019", "'")).split()
    if set(words) & _TAKE_BACK_WORDS:
        return True
    padded = " " + " ".join(words) + " "
    return any(" " + phrase + " " in padded for phrase in _TAKE_BACK_PHRASES)


# Polish P2: a soft decline after a follow-up ("I think I've covered what I know about that.") is
# read like "I don't know" (the topic ends, declined).  Only a short turn (at most
# ``SOFT_DECLINE_MAX_WORDS`` words) that answers a follow-up; never a first answer, never a must-have.
SOFT_DECLINE_MAX_WORDS = 20
_SOFT_DECLINE_PHRASES = tuple(
    fold_reply(phrase)
    for phrase in (
        "covered what i know", "that's all i know", "that is all i know", "that's all i have",
        "that is all i have", "that's all i can say", "nothing more to add", "nothing else to add",
        "nothing more to say", "nothing else to say", "said everything i can", "said everything i know",
        "said all i can", "don't have anything else", "do not have anything else", "don't have anything more",
        "do not have anything more",
    )
)
# Review fix Q1: the phrase opens the turn (after at most ``SOFT_DECLINE_LEAD_WORDS`` of these lead
# words), only a short tail follows it (at most ``SOFT_DECLINE_TAIL_WORDS`` words, or at most
# ``SOFT_DECLINE_TAIL_CONTENT`` content words) and no take-back word follows it.
SOFT_DECLINE_LEAD_WORDS = 3
SOFT_DECLINE_TAIL_WORDS = 4
SOFT_DECLINE_TAIL_CONTENT = 2
_SOFT_DECLINE_LEADS = frozenset({
    "i", "ive", "im", "think", "guess", "believe", "suppose", "mean", "honestly", "frankly", "really",
    "actually", "no", "nope", "yeah", "yes", "yep", "um", "uh", "hmm", "er", "well", "sorry", "so", "ok",
    "okay", "oh", "and", "just",
})
_SOFT_DECLINE_TAKE_BACK = frozenset({"but", "except", "though", "although", "however"})
_SOFT_DECLINE_TAKE_BACK_PHRASES = ("apart from", "other than")


def _soft_decline(state: TopicState, text: object, judge: JudgeResult | None = None) -> bool:
    """Polish P2 (review fix Q1): ``text`` answers a follow-up (the topic has an answer and at least
    one follow-up; a yes/no clarification is not one) on a topic that is not a must-have check, has
    at most ``SOFT_DECLINE_MAX_WORDS`` words, OPENS with a phrase of ``_SOFT_DECLINE_PHRASES`` (after
    at most three lead words), has only a short tail after it with no take-back word, and is not a
    request to have the question explained (the judge's ``clarify`` with coverage ``none``)."""
    if state.topic.block == "qualify" or state.follow_ups < 1 or not state.answers:
        return False
    if judge is not None and judge.kind == "clarify" and judge.coverage == "none":
        return False
    raw = str(text or "")
    if len(_WORD_RE.findall(raw)) > SOFT_DECLINE_MAX_WORDS:
        return False
    words = fold_reply(raw).split()
    for phrase in _SOFT_DECLINE_PHRASES:
        size = len(phrase.split())
        for start in range(min(SOFT_DECLINE_LEAD_WORDS, len(words)) + 1):
            if words[start:start + size] != phrase.split():
                continue
            if any(word not in _SOFT_DECLINE_LEADS for word in words[:start]):
                break
            tail = words[start + size:]
            padded = " " + " ".join(tail) + " "
            if set(tail) & _SOFT_DECLINE_TAKE_BACK or any(
                    " " + taken + " " in padded for taken in _SOFT_DECLINE_TAKE_BACK_PHRASES):
                break
            if len(tail) <= SOFT_DECLINE_TAIL_WORDS or content_words(" ".join(tail)) <= SOFT_DECLINE_TAIL_CONTENT:
                return True
            break
    return False


# Sim fixes S1: the hard check of a model-worded yes/no clarification.  Accepted only when it is a
# yes/no-shaped question (it opens with an auxiliary, after an optional "so," or "just to be clear,")
# or it asks what the answer depends on or what the candidate's own (quoted) words mean; never a
# question that digs for an account, an example or depth.  Review R4: a yes/no-shaped line may add no
# content word and no condition word to the recruiter's question; "depend" must be "depend(s|ing) on".
_CLARIFY_LEAD_RE = re.compile(r"^(?:so|just to be clear|just to be sure|just to check|to be clear)\s*,?\s+")
_CLARIFY_DIG_RE = re.compile(
    r"\b(?:tell me|describe|walk me through|talk me through|what experience|how did you|give me an example"
    r"|an example of|explain"
    # Review R4.
    r"|say more|tell us|shar(?:e|es|ing)|elaborate|expand on|examples?|experiences?|in detail|what kind of"
    r"|what sort of|how often|how long|how many|how much|why)\b"
)
_CLARIFY_DEPEND_RE = re.compile(r"\bdepend(?:s|ing)?\s+on\b")
_CLARIFY_QUOTED_RE = re.compile(
    r"(?:^|[\s(])['\"‘“]([^'\"‘’“”]{2,60})['\"’”](?=[\s,.?!;:)]|$)"
)
# Polish P4 (review fix Q2): "What does/do/did '<quote>' mean ..." or "... depend on ..." whose quote
# is the candidate's own hedge or content words is checked before the dig list, against this shorter
# list only ("how many" and "how much" may stay).
_CLARIFY_QUOTE_FRAME_RE = re.compile(
    r"^what\s+(?:does|do|did)\s+['\"\u201c\u201d]([^'\"\u201c\u201d]{2,60})['\"\u201c\u201d]"
    r"\s+(?:mean(?:s|t)?\b|depend(?:s|ing)?\s+on\b)"
)
_CLARIFY_HEDGE_DIG_RE = re.compile(
    r"\b(?:tell me|describ\w*|walk me through|talk me through|explain\w*|examples?|experienc\w*|elaborat\w*"
    r"|say more|shar(?:e|es|ed|ing)"
    # Review fix Q2.
    r"|how long|how often|how did you|why|what kind of|what sort of|in detail|expand on|tell us|salary|pay"
    r"|paid|notice period|joining)\b"
)
# A quote made only of these (a bare yes or no, an auxiliary, a pronoun) is never the candidate's hedge.
_CLARIFY_WEAK_QUOTE_WORDS = frozenset({
    "yes", "no", "yeah", "nope", "yep", "yup", "nah", "ok", "okay",
    "i", "it", "you", "we", "they", "he", "she", "me", "my", "this", "that",
})


def clarification_refusal(text: object, answers: Sequence[str] = (), question: str = "") -> str | None:
    """Sim fixes S1: None when ``text`` may be spoken as a yes/no clarification, else the reason
    (``empty``, ``not_a_question``, ``digs``, ``adds_content``, ``not_yes_no``).  ``answers`` are the
    candidate's answers on the topic (a quoted hedge must be their own words); ``question`` is the
    recruiter's question (review R4: a yes/no-shaped line adds no content or condition word to it)."""
    raw = " ".join(str(text or "").split())
    if not raw:
        return "empty"
    if not raw.endswith(("?", "？")):
        return "not_a_question"
    low = raw.lower().replace("’", "'").replace("‘", "'")
    body = _CLARIFY_LEAD_RE.sub("", low)
    said = fold_reply(" ".join(str(a or "") for a in answers))
    quoted = (fold_reply(match.group(1)) for match in _CLARIFY_QUOTED_RE.finditer(raw))
    quotes_own = any(_own_hedge_quote(words, said) for words in quoted)
    frame = _CLARIFY_QUOTE_FRAME_RE.match(body)
    if frame is not None and _own_hedge_quote(fold_reply(frame.group(1)), said):
        # Polish P4 (review fix Q2): the quoted-hedge question, before the dig list ("What does
        # 'more or less' mean for how many weekend days ...?"), refused for the shorter list.
        return "digs" if _CLARIFY_HEDGE_DIG_RE.search(low) else None
    if _CLARIFY_DIG_RE.search(low):
        return "digs"
    if _is_yes_no_question(body):
        if question and not _keeps_to_question(question, body):
            return "adds_content"
        return None
    if _CLARIFY_DEPEND_RE.search(low):
        return None
    if quotes_own:
        return None
    return "not_yes_no"


def _own_hedge_quote(quoted: str, said: str) -> bool:
    """Review fix Q2: the (folded) quote is the candidate's own words and holds at least one word
    that is not a bare yes or no, an auxiliary or a pronoun."""
    if not quoted or not _whole_words_in(quoted, said):
        return False
    weak = _CLARIFY_WEAK_QUOTE_WORDS | {fold_reply(word) for word in _REASK_AUX}
    return any(word not in weak for word in quoted.split())


def _keeps_to_question(question: str, line: str) -> bool:
    """Review R4: ``line`` adds no content word (``adds_no_content_word``, the first-ask content-word
    rule) and no condition word (H4: "before", "last", "ever", "only", ...) to ``question``."""
    if not adds_no_content_word(question, line):
        return False
    counts_q = _h4_counts(question)
    return all(count <= counts_q.get(word, 0) for word, count in _h4_counts(line).items())


# Sim fixes S4: a model-worded follow-up, rewording or clarification that joins a second ask with
# ", and" and a question word or phrase ("..., and in what way?", "..., and how ...?") is refused.
_SECOND_ASK_RE = re.compile(
    r",\s*and\s+(?:(?:in|on|at|with|to|for|from|by)\s+)?(?:what|how|why|when|where|which|who|whom|whose)\b",
    re.IGNORECASE,
)


def joins_second_ask(text: object) -> bool:
    """Sim fixes S4: ``text`` joins a second ask with ", and" followed by a question word or phrase."""
    return _SECOND_ASK_RE.search(" ".join(str(text or "").split())) is not None


def _asks_about_terms(text: object) -> bool:
    return _TERMS_ASIDE_RE.search(str(text or "").lower().replace("’", "'")) is not None


def is_bare_yes_no(text: object) -> bool:
    """The whole text, folded, is a bare yes or no (no "?")."""
    raw = str(text or "")
    return "?" not in raw and fold_reply(raw) in BARE_YES_NO


def _no_ack_before(move: Any) -> bool:
    if isinstance(move, SayLine):
        return move.line_id in _NO_ACK_BEFORE_LINES
    if isinstance(move, SayText):
        return move.marker in ("S-RESTATE", "S-REPEAT")
    return False


# ---- R5-A: the meaning-keeping check of a reworded first ask (deterministic) --------------------

REASK_MAX_WORDS = 30
REASK_EXTRA_WORDS = 10
_REASK_AUX = frozenset({
    "do", "does", "did", "are", "is", "was", "were", "have", "has", "had", "can", "could", "would", "will",
    "should", "shall", "may", "might", "am", "isn't", "aren't", "don't", "doesn't", "didn't", "haven't", "hasn't",
    "won't", "wouldn't", "can't", "couldn't",
})
# "Could you tell me about ..." asks for an account, not a yes or a no.
_REASK_POLITE_OPEN_RE = re.compile(
    r"^(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:tell|walk|describe|explain|share|talk|give|take|"
    r"outline|summari[sz]e|elaborate|help\s+me\s+understand)\b"
)
_REASK_LEAD_RE = re.compile(r"^(?:and|so|also|now|next|okay|ok|well)[,\s]+")
_REASK_NUMBER_RE = re.compile(r"\d+(?:[.,:]\d+)*")
_REASK_NUMBER_WORDS = frozenset({
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
    "fifteen", "twenty", "thirty", "forty", "fifty", "sixty", "hundred", "thousand", "half", "once", "twice",
})
_REASK_CONDITIONS = (
    "at least", "at most", "more than", "less than", "fewer than", "or more", "or less", "within", "minimum",
    "maximum", "only", "before", "after", "full-time", "full time", "part-time", "part time",
)
_REASK_NEGATION_RE = re.compile(r"\b(?:not|no|never|without|none|neither|nor)\b|n't\b")
_REASK_QUOTED_RE = re.compile(r"[\"\u201c\u201d']([^\"\u201c\u201d']{2,60})[\"\u201c\u201d']")
_REASK_WORD_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9+#.&/'-]*")


def _reask_words(text: str) -> list[str]:
    return _REASK_WORD_RE.findall(text)


# Round 6 (Z1): the content-word rule.  Every content word of the TA's question appears in the
# rewording (the same word, or the same stem by stripping a plural, -ing or -ed); content words are
# all tokens except the stop list (articles, pronouns, auxiliaries, prepositions) and a few
# question-frame words that may change.  The condition words are kept exactly: the same ones, as
# often, none added.
_CW_STOP = frozenset({
    # articles
    "a", "an", "the",
    # pronouns
    "i", "me", "my", "mine", "myself", "you", "your", "yours", "yourself", "yourselves", "he", "him", "his",
    "himself", "she", "her", "hers", "herself", "it", "its", "itself", "we", "us", "our", "ours", "ourselves",
    "they", "them", "their", "theirs", "themselves", "this", "that", "these", "those", "who", "whom", "whose",
    "which", "what", "whatever", "someone", "somebody", "something", "anyone", "anybody", "anything", "there",
    # auxiliaries
    "be", "am", "is", "are", "was", "were", "been", "being", "do", "does", "did", "have", "has", "had", "having",
    "can", "could", "would", "will", "shall", "should", "may", "might", "must",
    # prepositions (the condition prepositions are below)
    "about", "above", "across", "against", "along", "among", "around", "as", "at", "behind", "below", "beside",
    "between", "beyond", "by", "despite", "down", "during", "except", "for", "from", "in", "inside", "into",
    "like", "near", "of", "off", "on", "onto", "out", "outside", "past", "per", "regarding", "than", "through",
    "throughout", "to", "toward", "towards", "until", "up", "upon", "via", "with",
})
_CW_FRAME = frozenset({
    "tell", "describe", "walk", "explain", "share", "talk", "give", "example", "time", "about", "through",
    "please", "could", "would", "can",
})
# Kept exactly, and none added.  ("without", "none", "neither", "nor": negations, kept the same way.)
_CW_CONDITIONS = frozenset({
    "and", "or", "both", "either", "not", "no", "never", "only", "less", "more", "fewer", "over", "under",
    "within", "before", "after", "since", "last", "current", "currently", "ever", "without", "none", "neither",
    "nor",
})
_CW_CONDITION_PHRASES = ("at least", "at most")
_CW_NOT_RE = (
    (re.compile(r"\bcan't\b|\bcannot\b"), "can not"), (re.compile(r"\bwon't\b"), "will not"),
    (re.compile(r"\bshan't\b"), "shall not"), (re.compile(r"\bain't\b"), "is not"), (re.compile(r"n't\b"), " not"),
)
_CW_TOKEN_RE = re.compile(r"[a-z0-9]+(?:'[a-z]+)?")


def _cw_tokens(text: str) -> list[str]:
    """Lower-case tokens; "n't" is "not", a hyphen splits, a possessive or pronoun contraction
    ("bachelor's", "you're") keeps its base word."""
    low = str(text or "").lower().replace("’", "'").replace("‘", "'")
    for pattern, replacement in _CW_NOT_RE:
        low = pattern.sub(replacement, low)
    return [token.split("'", 1)[0] for token in _CW_TOKEN_RE.findall(low.replace("-", " "))]


def _cw_stems(word: str) -> set[str]:
    """The word and its simple stems (plural, -ing, -ed; a doubled last letter undone)."""
    stems = {word}
    for suffix, back in (("ies", "y"), ("es", ""), ("s", ""), ("ied", "y"), ("ing", ""), ("ing", "e"),
                         ("ed", ""), ("ed", "e")):
        if word.endswith(suffix) and len(word) - len(suffix) >= 2:
            base = word[: len(word) - len(suffix)] + back
            stems.add(base)
            if not back and len(base) >= 3 and base[-1] == base[-2] and base[-1] not in "aeiouls":
                stems.add(base[:-1])  # running -> run, planned -> plan
    if word.endswith("ss"):
        stems.discard(word[:-1])  # "process" is not a plural
    return stems


def _cw_conditions(tokens: list[str]) -> dict[str, int]:
    counts: dict[str, int] = {}
    joined = " " + " ".join(tokens) + " "
    for phrase in _CW_CONDITION_PHRASES:
        found = joined.count(" " + phrase + " ")
        if found:
            counts[phrase] = found
    for token in tokens:
        if token in _CW_CONDITIONS:
            counts[token] = counts.get(token, 0) + 1
    return counts


# A leading frame clause: the text before the first comma, when it holds only stop words, frame
# words and these opening words ("To start,", "Before we begin,", "Next,").  Only there do they
# count as frame ("When can you start?" still has to keep "start").
_CW_CLAUSE_FRAME = frozenset({
    "start", "begin", "first", "firstly", "next", "now", "lastly", "finally", "quickly", "briefly",
    "also", "so", "okay", "ok", "well", "then",
})
# Round 7 (F3): "before" is a condition word; only these exact leading phrases are frame.
_CW_FRAME_PHRASES = frozenset({
    "before we begin", "before we start", "before we get started", "before we go on", "before we move on",
})


def _without_frame_clause(text: str) -> str:
    head, comma, rest = str(text or "").partition(",")
    if not comma or not rest.strip():
        return str(text or "")
    tokens = _cw_tokens(head)
    if " ".join(tokens) in _CW_FRAME_PHRASES:
        return rest
    frame = _CW_FRAME | _CW_CLAUSE_FRAME
    if tokens and all(token in _CW_STOP or _cw_stems(token) & frame for token in tokens):
        return rest
    return str(text or "")


def keeps_content_words(original: str, worded: str) -> bool:
    """Round 6 (Z1): every content word of ``original`` is in ``worded`` (same word or stem), and
    the condition words are the same, as often, none added.  A leading frame clause ("To start,",
    "Before we begin,") is frame in either text and is not checked."""
    tokens_o = _cw_tokens(_without_frame_clause(original))
    tokens_w = _cw_tokens(_without_frame_clause(worded))
    if _cw_conditions(tokens_o) != _cw_conditions(tokens_w):
        return False
    stems_w: set[str] = set()
    for token in tokens_w:
        stems_w |= _cw_stems(token)
    for token in tokens_o:
        if token in _CW_STOP or token in _CW_CONDITIONS or _cw_stems(token) & _CW_FRAME:
            continue
        if not _cw_stems(token) & stems_w:
            return False
    return True


def _without_shape_frame(text: str) -> str:
    """Round 8 (N3): a leading clause is set aside for the yes/no shape only when it is a frame
    clause ("First,", "To start,", "Before we begin,"): one of the exact phrases, or stop words with
    at least one opening word, and never a clause holding an auxiliary ("Have you, so far, ...")."""
    head, comma, rest = str(text or "").partition(",")
    if not comma or not rest.strip():
        return str(text or "")
    tokens = _cw_tokens(head)
    if " ".join(tokens) in _CW_FRAME_PHRASES:
        return rest
    if tokens and not any(token in _REASK_AUX for token in tokens) \
            and any(token in _CW_CLAUSE_FRAME for token in tokens) \
            and all(token in _CW_STOP or token in _CW_CLAUSE_FRAME for token in tokens):
        return rest
    return str(text or "")


# Sim fixes S1: the fixed frame of S-CLARIFY-YES-NO before the TA's question.
_CLARIFY_FRAME_RE = re.compile(r"^\s*just so i have it right\s*:\s*", re.IGNORECASE)


def _is_yes_no_question(text: str) -> bool:
    # A leading frame clause ("First, do you ...?") does not change the question's shape, nor does the
    # clarification's fixed frame ("Just so I have it right: Are you ...?").
    text = _CLARIFY_FRAME_RE.sub("", str(text))
    folded = _REASK_LEAD_RE.sub("", _without_shape_frame(str(text)).strip().lower().replace("\u2019", "'"))
    first = folded.split(" ", 1)[0] if folded else ""
    return first in _REASK_AUX and _REASK_POLITE_OPEN_RE.match(folded) is None


def _capitalised_terms(text: str) -> set[str]:
    """Names, tools and acronyms: capitalised words not at a sentence start (and not "I")."""
    terms: set[str] = set()
    for sentence in re.split(r"(?<=[.?!:;])\s+", str(text).strip()):
        for position, word in enumerate(_reask_words(sentence)):
            plain = word.strip("'.-")
            if position == 0 or plain in ("I", "I'm", "I've", "I'd") or not plain:
                continue
            if plain[0].isupper() or (len(plain) > 1 and plain.isupper()):
                terms.add(plain.lower())
    return terms


def reask_keeps_meaning(original: str, worded: str, *, strict: bool = False) -> bool:
    """R5-A point 4: a rewording may replace the TA's question only when every number and every
    quoted or capitalised term of the original appears in it, no new number appears, a yes/no
    question stays yes/no (an open one open), a negation is kept, it is one question ending with
    "?", and it is within the length bound.  Round 6 (Z1): every content word is kept and the
    condition words are kept exactly (``keeps_content_words``).  ``strict`` (a must-have check's
    "I didn't understand" rewording): also no negation where the original has none, and a tighter
    length bound; any doubt means the TA's text."""
    original = " ".join(str(original or "").split())
    worded = " ".join(str(worded or "").split())
    if not original or not worded or not worded.endswith("?") or worded.count("?") != 1:
        return False
    if fold_reply(worded) == fold_reply(original):
        return False  # nothing was reworded
    low_o, low_w = original.lower(), worded.lower()
    words_o, words_w = _reask_words(original), _reask_words(worded)
    limit = max(REASK_MAX_WORDS, len(words_o) + REASK_EXTRA_WORDS)
    if strict:
        limit = min(limit, len(words_o) + 6) if len(words_o) + 6 >= 8 else 12
    if len(words_w) > limit or len(words_w) < 3:
        return False
    numbers_o = set(_REASK_NUMBER_RE.findall(original))
    numbers_w = set(_REASK_NUMBER_RE.findall(worded))
    if not numbers_o <= numbers_w or not numbers_w <= numbers_o:
        return False
    number_words_o = {w for w in re.findall(r"[a-z]+", low_o) if w in _REASK_NUMBER_WORDS}
    number_words_w = {w for w in re.findall(r"[a-z]+", low_w) if w in _REASK_NUMBER_WORDS}
    if not number_words_o <= number_words_w or (strict and not number_words_w <= number_words_o):
        return False
    for quoted in _REASK_QUOTED_RE.findall(original):
        if quoted.strip().lower() not in low_w:
            return False
    for term in _capitalised_terms(original):
        if re.search(r"(?<![a-z0-9])" + re.escape(term) + r"(?![a-z0-9])", low_w) is None:
            return False
    if original.rstrip().endswith("?") and _is_yes_no_question(original) != _is_yes_no_question(worded):
        return False
    if not original.rstrip().endswith("?") and _is_yes_no_question(worded):
        return False  # "Tell me about ..." asks for an account, never a yes or a no
    negated_o = _REASK_NEGATION_RE.search(low_o) is not None
    negated_w = _REASK_NEGATION_RE.search(low_w) is not None
    if negated_o and not negated_w:
        return False
    if strict and negated_w and not negated_o:
        return False
    from r1_structured_guard import audit_spoken_turn, fold_speech, has_date_thing, has_pay_thing, has_specific_time

    if set(audit_spoken_turn(worded)) - set(audit_spoken_turn(original)):
        return False  # it adds pay, dates, a promise, scoring, praise or a company claim
    import r1_structured_guard as guard

    folded_o, folded_w = fold_speech(original), fold_speech(worded)
    for added in (has_pay_thing, has_date_thing, has_specific_time):
        if added(folded_w) and not added(folded_o):
            return False  # never pay or dates that the TA's question did not ask about
    # The guard's own pay, benefit, date, deadline, promise and scoring term lists: no term the TA's
    # question does not contain (a question-mode pass is not enough, R5-A).
    for pattern in (
        guard._PAY_WORDS_RE, guard._PAY_NOUN_RE, guard._STATEMENT_PAY_EXTRA_RE, guard._CURRENCY_WORD_RE,
        guard._CURRENCY_SIGN_RE, guard._DATE_RE, guard._DATE_STATEMENT_EXTRA_RE, guard._PROMISE_RE,
        guard._OFFER_RE, guard._STATEMENT_OUTCOME_EXTRA_RE, guard._SCORING_RE,
    ):
        found_w = {m.group(0) for m in pattern.finditer(folded_w)}
        if found_w - {m.group(0) for m in pattern.finditer(folded_o)}:
            return False
    if strict:
        for phrase in _REASK_CONDITIONS:
            pattern = r"(?<![a-z])" + phrase + r"(?![a-z])"
            if re.search(pattern, low_o) and not re.search(pattern, low_w):
                return False  # a must-have's condition is kept word for word
    if not keeps_content_words(original, worded):
        return False  # round 6 (Z1): a content word dropped or changed, or a condition word changed
    return True


# ---- Round 9: the first-ask hard rules (every topic but a must-have) ----------------------------
#
# A rewording B of the TA's question A may be stored only when the session's shape check (H1) and the
# speech guard (H6) pass, ``first_ask_refusal`` finds nothing (H2 to H5, H7 to H10), and the MEANING
# check accepts it (or, when that check is unavailable, the round 6 to 8 content-word rule does).

# H10 (round 9 follow-up, R9-D2): "sensitive" follows the API's after-call audit itself
# (``auditSpokenTurn`` in app/api/src/lib/r1/structured/speech-guard.ts, mirrored word for word as
# ``r1_structured_guard.audit_spoken_turn``), plus these fixed topic phrases where the recruiter's own
# words must stay.
SENSITIVE_PHRASES: tuple[str, ...] = (
    "notice period", "salary", "ctc", "compensation", "relocate", "relocation", "joining date",
    "date of joining", "earliest you could join", "earliest you can join",
)


def sensitive_phrases_digest() -> str:
    """SHA-256 of the fixed sensitive phrases, one per line, in order."""
    import hashlib

    return hashlib.sha256("\n".join(SENSITIVE_PHRASES).encode("utf-8")).hexdigest()


# The pin: a change to the phrase list changes the digest, and the pin test fails until this is updated.
SENSITIVE_PHRASES_SHA256 = "aee1a1676bab092238fdfaef46f476123a9dd655f0559725b3159e1fbe34e44e"
_SENSITIVE_PHRASE_RE = re.compile(
    r"(?<![a-z0-9])(?:" + "|".join(re.escape(term) for term in sorted(SENSITIVE_PHRASES, key=len, reverse=True))
    + r")(?![a-z0-9])"
)


def _sensitive_fold(text: object) -> str:
    return " ".join(str(text or "").lower().replace("\u2019", "'").replace("\u2018", "'").split())


def sensitive_terms_in(text: object) -> set[str]:
    """R9-D2: the fixed sensitive phrases in ``text`` (whole words)."""
    return {match.group(0) for match in _SENSITIVE_PHRASE_RE.finditer(_sensitive_fold(text))}


def _audit_flags(text: str) -> tuple[str, ...]:
    from r1_structured_guard import audit_spoken_turn

    try:
        return tuple(audit_spoken_turn(text))
    except Exception:  # noqa: BLE001 - an audit that cannot read it: treat as sensitive
        return ("instruction",)


def is_sensitive_question(text: object) -> bool:
    """R9-B / R9-D2: a TA question the after-call audit would flag, or one with a fixed sensitive
    phrase, is never reworded.  A leading frame clause ("Before we begin,") is set aside first: the
    audit reads "we" + "begin" there as a company assertion."""
    asked = _without_shape_frame(str(text or ""))
    return bool(_audit_flags(asked)) or bool(sensitive_terms_in(asked))


# H4: condition words, kept in equal counts, none added ("n't" reads as "not").
_H4_WORDS = frozenset({
    "and", "or", "both", "either", "neither", "nor", "not", "no", "never", "none", "without", "only", "fewer",
    "over", "under", "within", "before", "after", "since", "ever", "still", "current", "currently", "now",
    "today", "last", "latest", "previous", "previously", "recent", "recently", "past", "first", "always",
    "usually", "often", "sometimes", "regularly", "every", "each", "all", "any", "most", "least",
    # Round 9 review (G1a, G2b): "non" (split off "non-technical"), and hypothetical frames.
    "non", "hope", "imagine", "hypothetically", "hypothetical", "suppose", "supposing", "ideally",
})
_H4_PHRASES = ("at least", "at most", "more than", "less than")
# Round 9 (G5): WEAK condition words may not be dropped but may be added (MEANING then decides; on the
# content-word fallback an added one is refused like any added word).  All others are STRONG.
_H4_WEAK = frozenset({"and", "ever", "first", "all", "any"})
# H8 (a): words that widen who the question is about.
_H8_SCOPE = frozenset({
    "team", "teams", "we", "our", "they", "their", "colleagues", "company", "manager", "organisation",
    "organization", "group", "department",
    # Round 9 review (G2a).
    "peers", "peer", "colleague", "squad", "org", "staff", "reports", "boss", "leadership", "stakeholders",
    "others", "people",
})
# H8 (b): one specific case.
_H8_INSTANCE = ("a time", "an example", "a situation", "an instance", "a project", "once", "a case")
# H8 (c): superlatives.
_H8_SUPERLATIVES = frozenset({"most", "least", "best", "worst", "favourite", "favorite"})
# H9: leads and options.
_H9_LEADS = ("such as", "for example", "e.g.", "including", "for instance")
_H9_NEGATION_PREFIXES = ("un", "non", "in", "dis", "im", "ir", "il")
# Common words that only look like a negation ("improved", "include", "understand", "discuss"): not
# held to the H9 negation rule (their meaning is the MEANING check's to keep).
_H9_NOT_NEGATIONS = (
    "improv", "import", "impact", "implement", "impress", "imagin", "impli", "immediat", "includ", "inclus",
    "increas", "indeed", "index", "indicat", "individual", "industr", "influenc", "informat", "informed", "informs",
    "informing", "initia", "innovat", "input", "insight", "install", "instanc", "instead", "integrat", "intend",
    "intent", "interest", "intern", "interview", "interact", "interface", "introduc", "invest", "involv",
    "instruct", "infrastruct", "insur", "inspir", "invent", "invit", "inbound", "incident", "income", "insist",
    "inside", "intellig", "intensi", "interpret", "interrupt", "interven", "intuit", "inquir", "inherit", "invoice",
    "discuss", "discover", "display", "distribut", "distinct", "dispatch", "district", "discipl", "disciplin",
    "disput", "disrupt", "understand", "undertak", "underly", "undergo", "undergrad", "uniq", "unit", "univers",
    "unif", "irrigat", "illustrat", "illuminat",
)
_ANCHOR_TOKEN_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9+#./-]*[A-Za-z0-9+#]|[A-Za-z0-9]")
_PLAIN_WORD_RE = re.compile(r"[a-z0-9]+(?:'[a-z]+)?")


def _looks_negated(word: str) -> bool:
    """H9: a negation prefix (un, non, in, dis, im, ir, il) or a "-less" ending, bar the ordinary
    words in ``_H9_NOT_NEGATIONS``."""
    return word.endswith("less") or (
        word.startswith(_H9_NEGATION_PREFIXES) and not word.startswith(_H9_NOT_NEGATIONS))


def _plain_words(text: str) -> list[str]:
    low = str(text or "").lower().replace("’", "'").replace("‘", "'")
    for pattern, replacement in _CW_NOT_RE:
        low = pattern.sub(replacement, low)
    return [word.split("'", 1)[0] for word in _PLAIN_WORD_RE.findall(low)]


def _h4_counts(text: str) -> dict[str, int]:
    words = _plain_words(_without_frame_clause(text))
    joined = " " + " ".join(words) + " "
    counts: dict[str, int] = {}
    for phrase in _H4_PHRASES:
        found = joined.count(" " + phrase + " ")
        if found:
            counts[phrase] = found
    for word in words:
        if word in _H4_WORDS:
            counts[word] = counts.get(word, 0) + 1
    return counts


def _has_phrase(phrase: str, low_text: str) -> bool:
    return re.search(r"(?<![a-z0-9])" + re.escape(phrase) + r"(?![a-z0-9])", low_text) is not None


def _anchors(original: str, *, title: str, requirements: str) -> tuple[set[str], set[str]]:
    """H5: (exact anchors, content words that must be kept by stem).  Exact: acronyms, words with a
    capital after a sentence's first word (``_capitalised_terms``), tokens with a digit or "+", "#", ".",
    "/" inside, quoted text.  By stem: content words of the question also in the title or points."""
    exact = set(_capitalised_terms(original))
    for token in _ANCHOR_TOKEN_RE.findall(str(original)):
        if len(token) > 1 and token.isupper() and token.isalpha():
            exact.add(token.lower())
        if any(ch.isdigit() for ch in token) or any(ch in token for ch in "+#./"):
            exact.add(token.lower())
    for quoted in _REASK_QUOTED_RE.findall(str(original)):
        exact.add(quoted.strip().lower())
    context: set[str] = set()
    for token in _cw_tokens(f"{title} {requirements}"):
        context |= _cw_stems(token)
    stemmed: set[str] = set()
    for token in _cw_tokens(_without_frame_clause(original)):
        if token in _CW_STOP or token in _CW_CONDITIONS or _cw_stems(token) & _CW_FRAME:
            continue
        if _cw_stems(token) & context:
            stemmed.add(token)
    return exact, stemmed


_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+(?=\S)")


def spoken_sentences(text: str) -> list[str]:
    """Round 9 (G6): the sentences of ``text`` once a leading frame clause is set aside."""
    body = _without_shape_frame(" ".join(str(text or "").split())).strip()
    return [part for part in _SENTENCE_SPLIT_RE.split(body) if part.strip()]


def shape_sentence(text: str) -> str:
    """Round 9 (G6): the sentence whose yes/no shape the question has: the last one ending in "?" of
    a multi-sentence question (else its last sentence); the whole text for one sentence."""
    sentences = spoken_sentences(text)
    if len(sentences) <= 1:
        return " ".join(str(text or "").split())
    asked = [part for part in sentences if part.rstrip().endswith(("?", "\uff1f"))]
    return (asked or sentences)[-1]


def adds_no_content_word(original: str, worded: str) -> bool:
    """Round 9 (G4), the content-word fallback only: every word of ``worded`` but the stop words, the
    ask-lead words (tell, describe, walk, share, talk ... me through) and the STRONG condition words
    (H4 counts those) matches a word of ``original`` by stem.  A WEAK condition word added is refused
    like any other added word."""
    stems_o: set[str] = set()
    for token in _cw_tokens(original):
        stems_o |= _cw_stems(token)
    strong = (_H4_WORDS - _H4_WEAK) | {"least", "most", "more", "less"}
    for token in _cw_tokens(worded):
        if token in _CW_STOP or token in strong or _cw_stems(token) & _CW_FRAME:
            continue
        if not _cw_stems(token) & stems_o:
            return False
    return True


def first_ask_refusal(original: str, worded: str, *, title: str = "", requirements: str = "") -> str | None:
    """Round 9: the hard rules H2 to H5 and H7 to H10 for a first-ask rewording of any topic but a
    must-have (H1, the shape, and H6, the speech guard, are checked by the session first).  None when
    every rule passes, else the reason: yes_no | numbers | condition | anchor | guard | length | scope |
    instance | lead | sensitive | sensitive_added."""
    original = " ".join(str(original or "").split())
    worded = " ".join(str(worded or "").split())
    if not original or not worded:
        return "shape"
    if is_sensitive_question(original):
        return "sensitive"
    # H10 (checked first: it is the reason whatever else is wrong; R9-D2): the after-call audit finds
    # nothing in the rewording, and it adds no fixed sensitive phrase.
    if _audit_flags(worded) or sensitive_terms_in(worded) - sensitive_terms_in(original):
        return "sensitive_added"
    low_o, low_w = original.lower(), worded.lower()
    # H2: the same yes/no shape (G6: a multi-sentence original takes the shape of its last question).
    shape = shape_sentence(original)
    if shape.rstrip().endswith("?") and _is_yes_no_question(shape) != _is_yes_no_question(worded):
        return "yes_no"
    if not shape.rstrip().endswith("?") and _is_yes_no_question(worded):
        return "yes_no"
    # H3: numbers and quantities kept, none added.
    if set(_REASK_NUMBER_RE.findall(original)) != set(_REASK_NUMBER_RE.findall(worded)):
        return "numbers"
    number_words_o = {w for w in re.findall(r"[a-z]+", low_o) if w in _REASK_NUMBER_WORDS}
    number_words_w = {w for w in re.findall(r"[a-z]+", low_w) if w in _REASK_NUMBER_WORDS}
    if number_words_o != number_words_w:
        return "numbers"
    # H4: STRONG condition words in equal counts; a WEAK one may be added, never dropped (G5).
    counts_o, counts_w = _h4_counts(original), _h4_counts(worded)
    for word in set(counts_o) | set(counts_w):
        had, has = counts_o.get(word, 0), counts_w.get(word, 0)
        if (has < had) if word in _H4_WEAK else (has != had):
            return "condition"
    # H5: anchors kept.
    exact, stemmed = _anchors(original, title=title, requirements=requirements)
    for term in exact:
        if not _has_phrase(term, low_w):
            return "anchor"
    stems_w: set[str] = set()
    for token in _cw_tokens(worded):
        stems_w |= _cw_stems(token)
    for token in stemmed:
        if not _cw_stems(token) & stems_w:
            return "anchor"
    # H6 (beyond the question-mode guard): no pay, date, promise, scoring or praise the original lacks.
    from r1_structured_guard import audit_spoken_turn

    if set(audit_spoken_turn(worded)) - set(audit_spoken_turn(original)):
        return "guard"
    # H7: length.
    words_o, words_w = len(_reask_words(original)), len(_reask_words(worded))
    if words_w > min(40, max(1.5 * words_o, words_o + 8)) or words_w < 3:
        return "length"
    plain_o, plain_w = _plain_words(original), _plain_words(worded)
    # H8 (a): who the question is about.
    if (set(plain_w) & _H8_SCOPE) - set(plain_o):
        return "scope"
    # H8 (b): one specific case stays one specific case.
    if any(_has_phrase(phrase, low_o) for phrase in _H8_INSTANCE) and \
            not any(_has_phrase(phrase, low_w) for phrase in _H8_INSTANCE):
        return "instance"
    # H8 (c): every superlative kept.
    for word in plain_o:
        if (word in _H8_SUPERLATIVES or (word.endswith("est") and len(word) > 4)) and word not in plain_w:
            return "scope"
    # H9: no leads or options, no new names or figures, no lost negation prefix.
    for phrase in _H9_LEADS:
        if phrase in low_w and phrase not in low_o:
            return "lead"
    tokens_o = {token.lower() for token in _ANCHOR_TOKEN_RE.findall(original)}
    for sentence in re.split(r"(?<=[.?!:;])\s+", worded):
        for position, token in enumerate(_ANCHOR_TOKEN_RE.findall(sentence)):
            plain = token.strip("'.-")
            if not plain or plain in ("I", "I'm", "I've", "I'd", "I'll"):
                continue
            capital = position > 0 and plain[0].isupper()
            if (capital or any(ch.isdigit() for ch in plain)) and plain.lower() not in tokens_o:
                return "lead"
    # H9, both ways (round 9 review, G1b): a negation-prefixed word lost from A, or added in B.
    stems_o: set[str] = set()
    for token in _cw_tokens(original):
        stems_o |= _cw_stems(token)
    for words, other in ((plain_o, stems_w), (plain_w, stems_o)):
        for word in words:
            if len(word) >= 6 and _looks_negated(word) and not _cw_stems(word) & other:
                return "lead"
    return None


def judge_key(text: str) -> str:
    """The key a speculative judge call is reused under (the normalised text so far)."""
    return fold_reply(text)


def _safe(reader: Callable[[str], bool], text: str) -> bool:
    try:
        return bool(reader(text))
    except Exception:  # noqa: BLE001 - a reader must never break a turn
        return False


def _whole_words_in(needle: str, haystack: str) -> bool:
    """``needle`` occurs in ``haystack`` on word boundaries (never a fragment of a word)."""
    if not needle:
        return False
    return re.search(r"(?<!\w)" + re.escape(needle) + r"(?!\w)", haystack) is not None


_HEARD_END_MARKS = ".?!…？！"


def _clean_heard(heard: str | None) -> str | None:
    if not heard:
        return None
    from r1_structured_guard import text_unsafe

    # Sim fixes S5: the read-back quotes the words without their own final full stop, question mark or
    # exclamation mark ("...: 'No, I can't work weekends'. Is that correct?", never "weekends.'.").
    words = heard.strip().strip("'\"").rstrip(_HEARD_END_MARKS).strip().strip("'\"").split()
    if not words or len(words) > HEARD_MAX_WORDS:
        return None
    text = " ".join(words)[:HEARD_MAX_CHARS].rstrip(_HEARD_END_MARKS + " ")
    if not text:
        return None
    if text_unsafe(text) is not None:
        return None
    return text


def depth_order() -> Sequence[str]:
    return DEPTH_ORDER


def agenda_minutes(script: StructuredScript) -> int:
    """The minutes S-AGENDA says (R1.11): the script's estimate rounded up, at most the safety stop's
    60.  The same table and rounding as the API's ``estimateScript`` / ``estimateMinutes``, so the
    join page, the dashboard and Lexy give one number for one script."""
    minutes = estimate_minutes(estimate_structured(script).total_seconds)
    return min(minutes, int(SAFETY_STOP_SECONDS // 60))


def old_api_ledger(ledger: Mapping[str, Any]) -> dict[str, Any] | None:
    """The same ledger clamped to the previous API release's limits (``interview_seconds`` at
    ``OLD_API_INTERVIEW_SECONDS_MAX``, every topic's ``seconds`` at ``OLD_API_TOPIC_SECONDS_MAX``);
    statuses, flags, ``end_reason`` and ``pacing`` are unchanged.  None when the ledger is already
    within those limits (nothing to retry: a refusal then has another cause)."""
    topics = ledger.get("topics") or []
    over = float(ledger.get("interview_seconds") or 0.0) > OLD_API_INTERVIEW_SECONDS_MAX or any(
        float(topic.get("seconds") or 0.0) > OLD_API_TOPIC_SECONDS_MAX for topic in topics)
    if not over:
        return None
    clamped = dict(ledger)
    clamped["interview_seconds"] = min(OLD_API_INTERVIEW_SECONDS_MAX, float(ledger.get("interview_seconds") or 0.0))
    clamped["topics"] = [
        {**topic, "seconds": min(OLD_API_TOPIC_SECONDS_MAX, float(topic.get("seconds") or 0.0))} for topic in topics
    ]
    return clamped
