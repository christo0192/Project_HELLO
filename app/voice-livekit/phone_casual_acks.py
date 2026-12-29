"""M036 S25: casual, lightly funny acknowledgements (PHONE_CASUAL_ACKS, dark).

Effective only with the M036 master ``PHONE_M036_BUNDLE`` ON, this child ON and
S09 ``PHONE_WARM_FACTUAL_REPLIES`` ON (its text refines S09's per-turn text; with
S09 off the bot already speaks the pre-M036 register, so this child is inert).

What it does when effective (owner decisions 2026-12-02):

* On a PERMITTED screening turn the per-turn instruction gains a short
  "casual this time" paragraph and two anchored swaps (the advance lead and the
  S09 rider's opening rule): the model may be relaxed, warm and a little funny,
  may react with an opinion or a light remark that uses everyday knowledge, and
  slides into the planned question in the same reply. Nothing is forbidden by
  this text and no length is capped; the model words everything.
* Permission is offered on at most every other eligible advance (never on the
  first question), and on a question back from the candidate (small talk is
  free; not counted in the alternation). Never after a sticky no-banter trigger
  (upset or hurried words, a withdrawal / opt-out / decline, a callback request,
  a bad line) and never on the turn right after a stated hardship.
* On a permitted turn the S09 acknowledgement guard stands aside for the remark
  (the caller wires that), and the ``compensation_drift`` veto reads only the
  question sentences (``phone_casual_question_sentences``), which can only ever
  reject less than today.
* Follow-up 2026-12-03: on a permitted question back the "from verified
  context only" lead of the turn is scoped to questions about the role, pay,
  benefits or the hiring process (``phone_casual_question_back_lead``).

Pure: stdlib plus the bundle and S09 readers; no I/O beyond literal environment
reads, no logging. Every request byte is unchanged when the child is not
effective: each function returns its input unchanged (the same object).
"""

from __future__ import annotations

import os
import re
from typing import Any, Callable, Optional

import phone_m036_bundle
import phone_warm_facts

FLAG = "PHONE_CASUAL_ACKS"


def phone_casual_acks_enabled() -> bool:
    """S25: master ON, this child ON and S09 warm-factual replies ON."""
    master_on = phone_m036_bundle.master_on()
    child_on = (os.getenv("PHONE_CASUAL_ACKS") or "").strip().lower() == "on"
    return master_on and child_on and phone_warm_facts.phone_warm_factual_replies_enabled()


# ── Per-turn text (permitted turns only) ────────────────────────────────────

#: The advance lead in ``agent.py`` (the toolless plan-pursuit instruction).
ADVANCE_LEAD = (
    "React briefly to one concrete detail from the candidate's answer. "
    "Then ask one clear question that reaches this authorized objective "
    "in your own words."
)
ADVANCE_LEAD_CASUAL = (
    "React to what the candidate just said the way a relaxed, friendly person "
    "would, then slide into one clear question that reaches this authorized "
    "objective in your own words."
)
#: S09's rider opening rule (``phone_warm_facts._RIDER_SWAPS``, ON form).
RIDER_OPEN = "Open by reacting to the exact thing they said, never a verdict or Noted, then"
RIDER_OPEN_CASUAL = "Open by reacting to what they just said, the way a person would, then"

#: Appended to the per-turn instruction of a permitted advance.
CASUAL_ADVANCE_TEXT = (
    " Casual this time (this refines the style rules above for this reply): "
    "talk like a relaxed, friendly person, not a questionnaire. If something in "
    "their answer invites it, add a light, warm or playful touch: a quick remark "
    "or a friendly opinion about what they said, a gentle joke, or a playful "
    "nudge on an obvious mix-up, using everyday knowledge where it fits. A quick "
    "remark is not a new topic. Small talk gets a relaxed, human answer; saying "
    "you don't have a detail is only for questions about the role, pay or the "
    "hiring process. Then slide into the question from what they said, in the "
    "same reply, keeping its key words so it is clearly the question. Keep the "
    "remark itself a statement."
)
#: The separate message after the instruction of a permitted question back.
#: Follow-up Fix 2 (2026-12-03): the paid test showed the permission losing
#: to the general "say you don't have that detail" rule of the cached prompt
#: (S09) and to the "from verified context only" lead of the turn, so this
#: text says plainly that it refines them for this reply.
CASUAL_QUESTION_BACK_TEXT = (
    " Casual this time (this refines the rules above for this reply): if what "
    "they asked is small talk or about you (whether you know of their own "
    "company, a sport, the weather, how your day is going), chat back the way "
    "a relaxed, friendly person would with a colleague: a sentence of warm, "
    "light chat about what they asked, from everyday knowledge, rather than a "
    "bare yes or no, and with nothing about not having details. Saying you "
    "don't have a detail, and answering only from verified context, is only "
    "for questions about the role, the company you are hiring for or its "
    "office, the working conditions, pay, benefits or the hiring process. Then "
    "come back to the same question in the same reply, keeping its key words. "
    "Keep the remark itself a statement."
)

#: Follow-up Fix 2: the "answer from verified context only" leads of the two
#: question-back instructions, scoped on a PERMITTED turn to questions about
#: the role, pay, benefits or the hiring process (the kept decision: those
#: are answered from the verified facts, or the bot says it does not have
#: that detail). Anchored and count-checked on the composed instruction; a
#: missing anchor is skipped. S24's constant and the answer gate's text are
#: never edited (pinned to their sources in the tests).
#: S24 ``phone_missed_answer.QUESTION_BACK_LEAD`` (the deferral / indirect
#: question back with no question mark).
QUESTION_BACK_LEAD_ANCHOR = (
    "If they asked you something, answer it briefly and honestly from verified "
    "context only (never invent specifics and never make promises); if they "
    "asked to come back to it, acknowledge that briefly."
)
QUESTION_BACK_LEAD_CASUAL = (
    "If they asked you something about the role, the company you are hiring "
    "for or its office, the working conditions, pay, benefits or the hiring "
    "process, answer it briefly and honestly from verified context only (never "
    "invent specifics and never make promises); if it was small talk or about "
    "you, chat back with a sentence of warm, light chat the way a relaxed, "
    "friendly person would; if they asked to come back to it, acknowledge that "
    "briefly."
)
#: The answer gate's counter-question lead in ``agent.py`` (a candidate
#: question that does not answer the owed question).
GATE_QUESTION_LEAD_ANCHOR = (
    "First give a brief, honest answer to what the candidate just asked — from "
    "verified context only, never inventing specifics and never making promises "
    "or commitments."
)
GATE_QUESTION_LEAD_CASUAL = (
    "First give a brief, honest answer to what the candidate just asked: a "
    "question about the role, the company you are hiring for or its office, "
    "the working conditions, pay, benefits or the hiring process from verified "
    "context only, never inventing specifics and never making promises or "
    "commitments; small talk or a question about you with a sentence of warm, "
    "light chat, the way a relaxed, friendly person would."
)


#: A separate message after an S24 missed-answer repair (a correction, a
#: garbled reply, a bare yes / no on a two-part question): S24's own
#: instruction is never edited.
CASUAL_REPAIR_TEXT = (
    " Casual this time: acknowledge what they just said the way a relaxed, "
    "friendly person would, with a light or playful touch if it fits, then ask "
    "the same question again in the same reply, keeping its key words. Keep "
    "the remark itself a statement."
)
#: M036 S26 (review S3): the rider on an S26 doubt-ask. It asks only what the
#: S26 instruction names (one part, or the question shortened), so it never
#: tells the model to ask the same question again; small talk gets warm chat.
CASUAL_DOUBT_TEXT = (
    " Casual this time (this refines the rules above for this reply): if what "
    "they said or asked is small talk or about you, chat back the way a relaxed, "
    "friendly person would with a colleague: a sentence of warm, light chat about "
    "it, from everyday knowledge, with nothing about not having details. Then, in "
    "the same reply, ask only what the instruction above names. Keep the remark "
    "itself a statement."
)


def phone_casual_advance_instruction(instruction: Any) -> Any:
    """The advance instruction of a PERMITTED turn: anchored swaps plus the
    casual paragraph. A missing anchor is skipped (a sibling's composed text,
    for example S23's early rider, keeps its own wording)."""
    if not isinstance(instruction, str):
        return instruction
    text = instruction
    if text.count(ADVANCE_LEAD) == 1:
        text = text.replace(ADVANCE_LEAD, ADVANCE_LEAD_CASUAL, 1)
    if text.count(RIDER_OPEN) == 1:
        text = text.replace(RIDER_OPEN, RIDER_OPEN_CASUAL, 1)
    return text + CASUAL_ADVANCE_TEXT


def phone_casual_question_back_instruction(instruction: Any) -> Any:
    """The question-back instruction of a PERMITTED turn."""
    if not isinstance(instruction, str):
        return instruction
    return instruction + CASUAL_QUESTION_BACK_TEXT


def phone_casual_question_back_lead(instruction: Any) -> Any:
    """Follow-up Fix 2: the composed instruction of a PERMITTED question back
    with its "from verified context only" lead scoped to questions about the
    role, pay, benefits or the hiring process. Anchored swaps, each applied
    only when its anchor occurs exactly once; anything else is returned
    unchanged (the same object). The caller uses it only on a turn that was
    offered the permission."""
    if not isinstance(instruction, str):
        return instruction
    text = instruction
    for anchor, casual in (
        (QUESTION_BACK_LEAD_ANCHOR, QUESTION_BACK_LEAD_CASUAL),
        (GATE_QUESTION_LEAD_ANCHOR, GATE_QUESTION_LEAD_CASUAL),
    ):
        if text.count(anchor) == 1:
            text = text.replace(anchor, casual, 1)
    return text if text != instruction else instruction


# ── compensation_drift scoped to the question (permitted turns only) ───────

#: Abbreviations whose full stop never ends a sentence ("Rs. 50000").
_ABBREVIATIONS = frozenset("rs mr mrs ms dr vs approx etc no nos inr sr jr st".split())


def _split_sentences(text: str) -> tuple[list[str], bool]:
    """Sentences of a spoken line (review S4) and whether the LAST one was
    closed. A piece ends at ".", "!" or "?" (runs included) followed by
    whitespace or the end, never inside a number ("6.5"), never after an
    abbreviation ("Rs."), never at an ellipsis (".." or "…", a pause inside
    the sentence) and, at the very end of a stream, never at a lone full
    stop ("7." may become "7.5", "LPA." may become "LPA..")."""
    pieces: list[str] = []
    start = 0
    i = 0
    n = len(text)
    closed = False
    while i < n:
        ch = text[i]
        if ch in ".!?…":
            j = i
            while j < n and text[j] in ".!?…":
                j += 1
            run = text[i:j]
            at_end = j >= n or text[j].isspace()
            words = text[start:i].split()
            word = words[-1].casefold().strip("(\"'") if words else ""
            ellipsis = ("…" in run or run.count(".") >= 2) and "?" not in run and "!" not in run
            abbreviation = run == "." and word in _ABBREVIATIONS
            # A lone full stop at the very end of a stream is unconfirmed: it may
            # become "7.5", "Rs. 500" or an ellipsis with the next chunk.
            digit_cut = run == "." and j >= n
            if at_end and not ellipsis and not abbreviation and not digit_cut:
                pieces.append(text[start:j])
                start = j
                closed = True
            i = j
            continue
        if not ch.isspace():
            closed = False
        i += 1
    if text[start:].strip():
        pieces.append(text[start:])
        closed = False
    return [p for p in pieces if p.strip()], closed


def _sentence_pieces(text: str) -> list[str]:
    """The sentence pieces of ``_split_sentences``."""
    return _split_sentences(text)[0]


#: A question still forming in the stream (no "?" yet): any asking word.
_FORMING_QUESTION_RE = re.compile(
    r"\b(?:what|what's|whats|how|when|where|which|who|whom|why|whether|tell\s+me|walk\s+me|"
    r"(?:would|could|can|do|did|does|are|were|have|has|will)\s+you)\b",
    re.IGNORECASE,
)


def phone_casual_question_sentences(
    text: Any, count_question_acts: Callable[[str], int], pay_word: Any = None,
) -> str:
    """Only the sentences that ask something: a "?" or at least one question
    act by ``count_question_acts`` (the gate's own parser). The trailing,
    unfinished sentence (a stream still forming) is also kept when it carries
    any asking word or (review S4) any pay word (``pay_word``: the gate's own
    pattern), so a pay question is caught before its "?" arrives. Sentences
    never split inside "6.5", after "Rs." or at an ellipsis. The result is a
    join of pieces of ``text``, so a word match in it is a word match in
    ``text``: a check on it rejects a subset of what the same check on
    ``text`` rejects."""
    if not isinstance(text, str):
        return ""
    keep = []
    pieces, last_closed = _split_sentences(text)
    for index, piece in enumerate(pieces):
        unfinished = index == len(pieces) - 1 and not last_closed
        if (
            "?" in piece or count_question_acts(piece) >= 1
            or (unfinished and _FORMING_QUESTION_RE.search(piece) is not None)
            or (unfinished and pay_word is not None and pay_word.search(piece) is not None)
        ):
            keep.append(piece.strip())
    return " ".join(keep)


#: "What salary are you expecting,": asks them without "your". Not the asking
#: word inside a statement ("I don't have how the salary is split, but the
#: hiring team can tell you") and not "what I can tell you".
_FORMING_ASK_OF_THEM_RE = re.compile(
    r"(?:(?:^|[,;:—–])\s*(?:(?:and|so|but|also|now|okay|ok|well|then|just)\b[,\s]*)*"
    r"(?:what(?:'s|\s+is)?|whats|which|how\s+(?:much|many|high|big|about))\b(?!\s+(?:i|we|they)\b)"
    r"|\b(?:would|could|can|do|did|are|were|have|will|may\s+i|tell\s+me|(?:like|love|want|need)\s+to\s+know)\s+"
    r"(?=.*\b(?:what|which|how\s+much)\b|you\b))[^?]*\byou\b",
    re.IGNORECASE,
)


def phone_asking_sentences(text: Any, count_question_acts: Callable[[str], int]) -> str:
    """M061: only what she ASKS them. A statement may name pay: it is her answer.

    Of an unfinished sentence (a stream still forming) only one that asks for
    something of theirs ("what's your ...", "what salary are you ..."); "I don't
    have how the salary is split," is a statement."""
    if not isinstance(text, str):
        return ""
    pieces, last_closed = _split_sentences(text)
    return " ".join(
        piece.strip() for index, piece in enumerate(pieces)
        if "?" in piece or count_question_acts(piece) >= 1 or (
            index == len(pieces) - 1 and not last_closed
            and (_FORMING_ASK_OF_THEM_RE.search(piece) or (
                _FORMING_QUESTION_RE.search(piece) and re.search(r"\byour\b", piece, re.IGNORECASE))))
    )


# ── Who gets the permission: the no-banter predicate and the ledger ─────────

#: Upset or hurried words (sticky for the rest of the call). Broad on purpose:
#: a false hit only means today's register.
_UPSET_HURRY_RE = re.compile(
    r"\b(?:annoy\w*|irritat\w*|frustrat\w*|angry|upset|fed\s+up|pissed|rude|"
    r"nonsense|stupid|ridiculous|irrelevant\s+questions?|"
    r"waste\s+(?:of\s+)?(?:my\s+)?time|wasting\s+(?:my\s+)?time|"
    r"make\s+it\s+(?:quick|fast|short)|be\s+quick|quickly\s+please|hurry|in\s+a\s+rush|rushing|"
    r"(?:i'?m|i\s+am)\s+(?:driving|busy\s+(?:right\s+)?now|in\s+a\s+meeting|at\s+work\s+right\s+now)|"
    r"don'?t\s+have\s+(?:much\s+)?time|short\s+on\s+time|no\s+time|"
    r"how\s+long\s+(?:will|is|does)\s+(?:this|it)|how\s+many\s+more\s+questions|"
    r"why\s+(?:are|do)\s+you\s+(?:asking|need)|stop\s+asking|enough\s+questions|"
    r"(?:can|could)\s+we\s+(?:finish|wrap|end)|just\s+(?:finish|end)\s+(?:it|this))\b",
    re.IGNORECASE,
)

#: Reasons a call stops getting the permission (content-free log categories).
STICKY_UPSET = "upset_or_hurry"
STICKY_WITHDRAWAL = "withdrawal"
STICKY_CALLBACK = "callback"
STICKY_BAD_LINE = "bad_line"
STICKY_RECONNECT = "reconnect_leg"


def phone_casual_upset_or_hurry(text: Any) -> bool:
    """True when the candidate's turn sounds upset or in a hurry. Pure."""
    return isinstance(text, str) and _UPSET_HURRY_RE.search(text) is not None


class PhoneCasualLedger:
    """Per-call permission ledger (one per coordinator, never shared).

    ``observe`` reads every candidate final first; ``offer`` decides one
    instruction. ``offered`` / ``last_reason`` are content-free counters for
    the log line and the tests."""

    ADVANCE = "advance"
    QUESTION_BACK = "question_back"

    def __init__(self) -> None:
        self.sticky: Optional[str] = None
        self.turn_hardship = False
        self.repeats = 0
        self.offered = 0
        self.declined = 0
        self.last_reason: Optional[str] = None
        #: The last eligible advance was offered the permission.
        self._offered_last_advance = False
        #: Review S5: the exchange the hardship belongs to (a continuation
        #: final revises the same exchange and never clears it).
        self._exchange_id: Any = None
        self._exchange_hardship = False

    def start_reconnect_leg(self) -> None:
        """Review S6: a leg entered on restored progress or on a resumed
        consent gets no banter for the rest of that leg (the previous leg's
        sticky triggers are not known here)."""
        if self.sticky is None:
            self.sticky = STICKY_RECONNECT

    def note_exchange(self, exchange_id: Any, text: Any) -> None:
        """Review S5: call once per final after the coordinator decided its
        exchange (a new one, or a revision of the current one). A hardship
        stated in ANY final of the exchange holds for the whole exchange
        ("My father passed away." + "so I had to leave that job.")."""
        hardship = phone_warm_facts.phone_warm_followup_hardship(text)
        if exchange_id is not None and exchange_id == self._exchange_id:
            self._exchange_hardship = self._exchange_hardship or hardship
        else:
            self._exchange_id = exchange_id
            self._exchange_hardship = hardship
        self.turn_hardship = self.turn_hardship or self._exchange_hardship

    def observe(
        self, text: Any, *, withdrawal: Any = None, callback: bool = False,
        presence_kind: Any = None,
    ) -> None:
        """Read one candidate final. ``withdrawal`` is
        ``phone.classify_midcall_withdrawal`` (any non-None class), ``callback``
        ``phone.is_callback_request`` and ``presence_kind``
        ``phone.phone_repeat_presence_kind`` for the same text."""
        self.turn_hardship = phone_warm_facts.phone_warm_followup_hardship(text)
        if self.sticky is not None:
            return
        if withdrawal is not None:
            self.sticky = STICKY_WITHDRAWAL
        elif callback is True:
            self.sticky = STICKY_CALLBACK
        elif phone_casual_upset_or_hurry(text):
            self.sticky = STICKY_UPSET
        elif presence_kind in ("line", "presence"):
            self.sticky = STICKY_BAD_LINE
        elif presence_kind == "repeat":
            self.repeats += 1
            if self.repeats >= 2:
                self.sticky = STICKY_BAD_LINE

    def offer(self, kind: str, *, first_question: bool = False) -> bool:
        """May this instruction carry the casual permission?"""
        if self.sticky is not None:
            return self._no("sticky_" + self.sticky)
        if self.turn_hardship:
            return self._no("hardship_turn")
        if kind == self.QUESTION_BACK:
            return self._yes("question_back")
        if kind != self.ADVANCE:
            return self._no("not_eligible")
        if first_question:
            return self._no("first_question")
        if self._offered_last_advance:
            self._offered_last_advance = False
            return self._no("alternate_turn")
        self._offered_last_advance = True
        return self._yes("advance")

    def _yes(self, reason: str) -> bool:
        self.offered += 1
        self.last_reason = reason
        return True

    def _no(self, reason: str) -> bool:
        self.declined += 1
        self.last_reason = reason
        return False
