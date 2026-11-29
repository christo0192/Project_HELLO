"""Explicit, single-scheduler wind-down state machine for phone calls."""
from __future__ import annotations
import os
import re
from enum import Enum
from typing import Any

import phone_m036_bundle


class ClosingState(str, Enum):
    SCREENING = "screening"
    WIND_DOWN_PENDING = "wind_down_pending"
    CANDIDATE_QNA = "candidate_qna"
    CLOSING_PENDING = "closing_pending"
    CLOSING_PLAYED = "closing_played"


class ClosingStateMachine:
    def __init__(self) -> None:
        self.state = ClosingState.SCREENING
        # M036 S15: evidence for the "any questions?" invite. None = never
        # observed (the legacy path moves on at authorization), True = the
        # invite played in full, False = Q&A opened without a delivered invite.
        self.invite_delivered: bool | None = None

    def plan_completed(self) -> None:
        if self.state is not ClosingState.SCREENING:
            raise RuntimeError("closing_invalid_plan_transition")
        self.state = ClosingState.WIND_DOWN_PENDING

    def wind_down_delivered(self) -> None:
        if self.state is not ClosingState.WIND_DOWN_PENDING:
            raise RuntimeError("closing_invalid_wind_down_transition")
        self.state = ClosingState.CANDIDATE_QNA

    def invite_played(self) -> None:
        """S15: the invite (or its one re-invite) played to completion."""
        self.wind_down_delivered()
        self.invite_delivered = True

    def invite_unresolved(self) -> None:
        """S15: open Q&A WITHOUT claiming the invite was heard.

        Used when the candidate already engaged (a question, a decline, a
        callback) over an undelivered invite, or when the one re-invite also
        failed. The state moves on; the delivery evidence stays False.
        """
        if self.state is not ClosingState.WIND_DOWN_PENDING:
            raise RuntimeError("closing_invalid_wind_down_transition")
        self.state = ClosingState.CANDIDATE_QNA
        self.invite_delivered = False

    def candidate_questions_handled(self) -> None:
        if self.state is not ClosingState.CANDIDATE_QNA:
            raise RuntimeError("closing_invalid_qna_transition")
        self.state = ClosingState.CLOSING_PENDING

    def cancel_for_callback(self) -> None:
        """Cancel authored-but-unplayed closing when callback intent arrives."""
        if self.state not in {ClosingState.CANDIDATE_QNA, ClosingState.CLOSING_PENDING}:
            raise RuntimeError("closing_invalid_callback_transition")
        self.state = ClosingState.SCREENING

    def reopen_qna(self) -> None:
        """Let a real candidate question preempt an authored, unplayed close."""
        if self.state is not ClosingState.CLOSING_PENDING:
            raise RuntimeError("closing_invalid_qna_reopen_transition")
        self.state = ClosingState.CANDIDATE_QNA

    def closing_delivered(self) -> None:
        if self.state is not ClosingState.CLOSING_PENDING:
            raise RuntimeError("closing_invalid_close_transition")
        self.state = ClosingState.CLOSING_PLAYED


# ── M036 S15: delivered Q&A invite and guaranteed goodbye (dark) ─────────
#
# Pure, provider-free helpers. The coordinator (agent.py) owns every side
# effect; nothing here speaks, waits or touches candidate data.


def delivered_qna_close_enabled() -> bool:
    """S15 is phone-only and dark unless both literal switches are ON."""
    master_on = phone_m036_bundle.master_on()
    child_on = (os.getenv("PHONE_DELIVERED_QNA_CLOSE") or "").strip().lower() == "on"
    return master_on and child_on


#: The one fixed re-invite, spoken only when the generated invite did not
#: play in full (interrupted by a non-question, drifted, empty or rejected).
PHONE_QNA_REINVITE_TEXT = (
    "Before we wrap up, do you have any questions for me about the role, "
    "team, company, or process?"
)
#: Lane A: Q&A opened although the candidate never heard the invite (every
#: attempt was cut before its question played). Their FIRST non-question
#: reply then gets this fixed copy once, so they are actually asked.
PHONE_QNA_ACK_INVITE_TEXT = "Thank you for sharing that. " + PHONE_QNA_REINVITE_TEXT
#: Lane A final: a presence-only turn in Q&A ("Hello? Hmm") is the candidate
#: checking the line, never "nothing more to ask": answer it and keep the
#: floor open, once (after an answered question / before any).
PHONE_QNA_PRESENCE_TEXT = "Yes, I'm here. Is there anything else you'd like to ask me?"
PHONE_QNA_PRESENCE_INVITE_TEXT = "Yes, I'm here. " + PHONE_QNA_REINVITE_TEXT
#: A repeated Q&A recovery deferral is never re-spoken byte-identically and
#: never gets a screening re-ask prefix ("Sorry, one more time - ...").
PHONE_QNA_REPEAT_DEFERRAL_TEXT = (
    "The hiring team will be able to share the details on that."
)
#: Longest a candidate turn waits for the invite's own playout callback (the
#: STT final can beat it by milliseconds). Within the 1.0 s drain bound.
INVITE_CALLBACK_WAIT_SEC = 1.0
#: Quiet grace before a drifted/empty invite gets the re-invite (the risk
#: plan's 1.5 s quiet grace). The first-audio watchdog's own fallback (a
#: newer handle) can claim it first, and any fresh candidate speech inside
#: the grace hands the invite to their turn instead (never a talk-over).
REINVITE_SETTLE_SEC = 1.5
#: A re-invite attempt cut before ANY of its words played (the candidate was
#: still talking: S04 cancels a pre-output reply when they resume, or a
#: barge-in hit the fixed say before its first frame) was never heard, so it
#: does not spend the ONE re-invite: the candidate's next turn (or the silence
#: ladder) gets it. At most this many unheard attempts; each needs a new
#: candidate turn or a silence, so it can never loop on its own.
REINVITE_UNHEARD_MAX = 2
#: Recovery phases where a screening re-ask prefix is never prepended.
QNA_NO_REASK_PREFIX_PHASES = frozenset({"wind_down", "candidate_qna", "closing"})

INVITE_DELIVERED = "delivered"
INVITE_INTERRUPTED = "interrupted"
INVITE_EMPTY = "empty"
INVITE_DRIFTED = "drifted"

_INVITE_RE = re.compile(
    r"\b(?:any|other|more|further)\s+(?:other\s+|more\s+|further\s+)?"
    r"(?:questions?|quer(?:y|ies)|doubts?)\b"
    r"|\bquestions?\s+(?:for\s+me|about|on|regarding)\b"
    r"|\banything\s+(?:else\s+)?(?:you(?:'d|\s+would)\s+like\s+to|to)\s+"
    r"(?:ask|know)\b"
    # "Would you like to ask anything ...", "Do you want to know ...", "Is
    # there something you'd like to know ...", "ask me anything".
    r"|\b(?:like|want|wish)\s+to\s+(?:ask|know)\b"
    r"|\bask\s+(?:me\s+)?(?:anything|something)\b",
    re.IGNORECASE,
)
_FAREWELL_RE = re.compile(
    r"\b(?:bye|goodbye|good\s*bye|take\s+care|have\s+a\s+(?:good|great|nice)\s+day)\b",
    re.IGNORECASE,
)


def _norm(text: Any) -> str:
    if not isinstance(text, str):
        return ""
    clean = text.replace("’", "'").replace("‘", "'")
    return " ".join(clean.strip().split())


def qna_invite_shape(text: Any) -> bool:
    """True when a delivered bot line actually asks the "any questions?" invite.

    Any fresh line that ENDS on a question counts (the candidate was asked
    something and will answer; a re-invite would only repeat it over them),
    and so does an invite phrase whose TTS text ends on "." ("Do you have any
    questions about the role."). Either way it must not sign off after the
    invite ("... any questions? Okay, bye.").
    """
    clean = _norm(text)
    if not clean:
        return False
    if clean.rstrip(" \"')").endswith("?"):
        return True
    last = None
    for last in _INVITE_RE.finditer(clean):
        pass
    if last is None:
        return False
    return _FAREWELL_RE.search(clean[last.end():]) is None


def invite_delivery_outcome(*, interrupted: bool, text: Any, fresh: bool) -> str:
    """Classify one playout callback of an invite attempt.

    ``fresh`` is False when no new bot line was captured since the previous
    callback (an empty or rejected generation leaves the old text in place).
    """
    if interrupted:
        return INVITE_INTERRUPTED
    if not fresh or not _norm(text):
        return INVITE_EMPTY
    if not qna_invite_shape(text):
        return INVITE_DRIFTED
    return INVITE_DELIVERED


_SEP = r"[\s,.!?;:-]+"
_END = r"(?![a-z'])"
_STOP_UNIT = (
    r"(?:(?:can|could|shall|may)\s+we\s+(?:please\s+)?(?:just\s+)?"
    r"(?:(?:wind|wrap)\s+(?:it\s+|this\s+|things\s+)?up"
    r"|(?:end|close|stop|finish)(?:\s+(?:it|here|now|the\s+call|this\s+call|this))?)"
    r"(?:\s+(?:now|here|then))?"
    r"|let'?s\s+(?:(?:wind|wrap)\s+(?:it\s+|this\s+|things\s+)?up|stop|end|close|finish)"
    r"(?:\s+(?:it|here|now))?"
    r"|let\s+us\s+(?:wind|wrap)\s+(?:it\s+|this\s+)?up"
    r"|(?:we|you)\s+can\s+(?:(?:wind|wrap)\s+(?:it\s+|this\s+)?up|stop|end|close)"
    r"(?:\s+(?:here|now|the\s+call|this\s+call))?"
    r"|(?:i\s+)?(?:want|would\s+like|need)\s+to\s+(?:end|stop|wind\s+up|wrap\s+up)"
    r"(?:\s+(?:the\s+call|this\s+call|now|here))?"
    # A bare "stop" / "enough" is a barge-in word (cutting a long answer),
    # never a request to end the call: stop needs a call-level object.
    r"|stop\s+(?:here|the\s+call|this\s+call))"
)
_SOFT_UNIT = (
    r"(?:not\s+an?\s+issue|no\s+issues?|no\s+problems?|no\s+worries|not\s+at\s+all)"
)
_HARD_UNIT = (
    r"(?:no\s+(?:more\s+|other\s+|further\s+)?(?:questions?|quer(?:y|ies)|doubts?)"
    r"(?:\s+as\s+such)?(?:\s+(?:for\s+now|as\s+of\s+now|right\s+now))?"
    r"|i\s+(?:don't|do\s+not|dont)\s+have\s+any(?:\s+(?:more|other|further))?\s+"
    r"(?:questions?|quer(?:y|ies)|doubts?)(?:\s+as\s+such)?"
    r"|i\s+have\s+no(?:\s+(?:more|other|further))?\s+(?:questions?|quer(?:y|ies)|doubts?)"
    r"|nothing(?:\s+(?:else|more))?(?:\s+from\s+(?:my|our)\s+(?:side|end))?"
    r"|that(?:'s|\s+is)\s+(?:all|it)(?:\s+from\s+(?:me|my\s+side|my\s+end))?"
    r"|(?:i'?m|i\s+am|we'?re|we\s+are)\s+(?:all\s+)?(?:good|done|fine|clear|set)"
    r"|(?:it'?s|it\s+is|everything\s+is|everything'?s)\s+(?:all\s+)?(?:clear|good|fine)"
    r"|all\s+(?:good|clear|set)|not\s+really|not\s+as\s+such"
    r"|that\s+covers\s+(?:it|everything)|nope|nah|no)"
)
_THANKS_UNIT = (
    r"(?:thank\s*you(?:\s+(?:so|very)\s+much|\s+a\s+lot)?|thanks(?:\s+(?:a\s+lot|so\s+much))?"
    r"|thank\s+u|bye(?:\s+bye)?|good\s*bye|take\s+care"
    r"|have\s+a\s+(?:good|great|nice)\s+day)"
)
_COURTESY_UNIT = (
    r"(?:okay|ok|alright|all\s+right|sure|yes|yeah|ya|yep|right|fine|great|perfect|"
    r"cool|got\s+it|understood|so|then|well|actually|i\s+think|please|again|"
    r"ma'?am|maam|madam|sir|ji)"
)
_CLOSE_TOKEN_RE = re.compile(
    r"(?P<stop>" + _STOP_UNIT + _END + r")"
    r"|(?P<soft>" + _SOFT_UNIT + _END + r")"
    r"|(?P<hard>" + _HARD_UNIT + _END + r")"
    r"|(?P<thanks>" + _THANKS_UNIT + _END + r")"
    r"|(?P<court>" + _COURTESY_UNIT + _END + r")"
    r"|(?P<sep>" + _SEP + r")",
    re.IGNORECASE,
)
_CLOSE_MAX_TOKENS = 16

QNA_CLOSE_STOP = "stop"
QNA_CLOSE_DECLINE = "decline"


def qna_deterministic_close(text: Any) -> str | None:
    """A Q&A reply that deterministically ends the Q&A, or None.

    ``stop``: an explicit request to finish ("Can we wind up? Thank you.",
    "Let's wrap up", "Stop here"), even when STT adds a question mark.
    ``decline``: no more questions ("No problem, that's all", "Sure, not an
    issue, thank you", "Nothing else from my side"), and never with a "?"
    ("No, that's all?", "That's it?" may be asking whether the call is over).
    A decline is a floor under the judge, not over it: the coordinator lets
    a valid judge QUESTION verdict win.

    The WHOLE reply must be made of stop / decline / thanks / courtesy units,
    so any extra clause ("No, the salary part", "Can we wind up the process
    faster?") returns None. A bare "Sure" or "Okay" is never a decline, and a
    soft "no problem" / "not an issue" needs a thank-you or a real decline.
    """
    clean = _norm(text).lower()
    if not clean or len(clean.split()) > _CLOSE_MAX_TOKENS:
        return None
    position = 0
    seen: set[str] = set()
    while position < len(clean):
        match = _CLOSE_TOKEN_RE.match(clean, position)
        if match is None or match.end() == position:
            return None
        seen.add(str(match.lastgroup))
        position = match.end()
    if "stop" in seen:
        return QNA_CLOSE_STOP
    if "?" in clean:
        return None
    if "hard" in seen or ("soft" in seen and "thanks" in seen):
        return QNA_CLOSE_DECLINE
    return None


_ELLIPTICAL_TOPIC_RE = re.compile(
    r"\b(?:salary|salaries|pay|payout|package|ctc|compensation|stipend|incentives?|"
    r"bonus|variable|location|office|address|city|timings?|shifts?|hours|leaves?|"
    r"holidays?|week\s*offs?|weekly\s+offs?|weekends?|team|manager|process|"
    r"next\s+steps?|next\s+rounds?|rounds?|interviews?|joining|start\s+date|"
    r"notice\s+period|benefits|insurance|training|probation|bond|transport|cab|"
    r"wfh|work\s+from\s+home|remote|hybrid|role|responsibilities|targets?|quota|"
    r"growth|promotion|appraisal|travel|relocation|laptop|dress\s+code|feedback|"
    r"result|results|selection|offer)\b",
    re.IGNORECASE,
)
_ELLIPTICAL_LEAD_RE = re.compile(
    r"^(?:(?:and|so|also|then|okay|ok|alright|right|no|nope|um+|uh+|actually|well|"
    r"what\s+about|how\s+about|about|regarding|and\s+what\s+about|ma'?am|sir)"
    r"[\s,.!?-]+)+",
    re.IGNORECASE,
)
#: A remark about the candidate's own past ("my team was great") is not an
#: elliptical question to the interviewer.
_ELLIPTICAL_REMARK_WORDS = frozenset({
    "i", "i'm", "im", "my", "me", "mine", "we", "our", "us", "was", "were",
    "had", "did", "liked", "enjoyed", "loved", "like", "love", "good", "great",
    "nice", "awesome", "fine", "thanks", "thank", "bye", "not",
    # Review fix: a predicate makes it a statement, not a topic question
    # ("No, the process is clear", "Salary is okay", "the role sounds good").
    "is", "are", "am", "be", "been", "it's", "that's", "thats", "sounds",
    "seems", "looks", "clear", "okay", "ok", "sorted", "done", "understood",
    "noted", "perfect", "covered", "nothing", "never",
})
_ELLIPTICAL_MAX_TOKENS = 7


def qna_elliptical_question(text: Any) -> bool:
    """A short noun-phrase follow-up that asks about a role topic.

    "the salary part", "office location", "and the shift timings?" are
    questions in the Q&A phase even without a question word. Remarks with a
    first-person, past-tense or predicate word ("the process is clear"),
    declines and long replies are not. The coordinator only lets this turn a
    non-question (OTHER) into a question, never a judged or grammar decline.
    """
    clean = _norm(text)
    if not clean or qna_deterministic_close(clean) is not None:
        return False
    body = _ELLIPTICAL_LEAD_RE.sub("", clean + " ").strip(" ,.!?-")
    words = [w.strip(",.!?;:").lower() for w in body.split()]
    words = [w for w in words if w]
    if not words or len(words) > _ELLIPTICAL_MAX_TOKENS:
        return False
    if any(w in _ELLIPTICAL_REMARK_WORDS for w in words):
        return False
    return _ELLIPTICAL_TOPIC_RE.search(body) is not None


_QUESTION_KEY_FILLERS = frozenset({
    "but", "and", "so", "okay", "ok", "sorry", "actually", "also", "then",
    "well", "ma'am", "maam", "sir", "um", "uh", "hmm", "again", "please",
    "just", "ji",
})


def qna_question_key(text: Any) -> str:
    """The same question asked again, as a key: the WHOLE normalized question.

    Leading/trailing fillers ("But ...", "... again, please") are dropped; a
    shared topic word alone ("office timings" vs "office location") is never
    the same question.
    """
    words = re.sub(r"[^a-z0-9' ]+", " ", _norm(text).lower()).split()
    while words and words[0] in _QUESTION_KEY_FILLERS:
        words.pop(0)
    while words and words[-1] in _QUESTION_KEY_FILLERS:
        words.pop()
    return " ".join(words)


_REPEAT_REQUEST_RE = re.compile(
    r"\b(?:repeat|say\s+(?:that|it|this)\s+again|come\s+again|pardon|"
    r"(?:didn'?t|did\s+not|couldn'?t|could\s+not)\s+(?:hear|catch|get|understand)"
    r"|one\s+more\s+time)\b",
    re.IGNORECASE,
)


def qna_repeat_request(text: Any) -> bool:
    """"Sorry, can you repeat that?" asks to hear the answer again."""
    clean = _norm(text)
    if not clean:
        return False
    if clean.strip(" ?.!,").lower() in {"sorry", "pardon", "what", "huh", "sorry what"}:
        return True
    return _REPEAT_REQUEST_RE.search(clean) is not None


_DEFERRAL_RE = re.compile(
    r"\b(?:hiring|recruit\w*|hr|talent)\s+team\b[^.?!]*?\b(?:share|answer|help|"
    r"confirm|tell|clarify|update|cover|go\s+over|get\s+back|let\s+you\s+know)\b"
    r"|\b(?:don'?t|do\s+not)\s+have\s+(?:that|the|this|those|exact|specific|"
    r"precise)\b"
    r"|\bnot\s+sure\s+(?:about|of)\b",
    re.IGNORECASE,
)


def qna_reply_is_deferral(text: Any) -> bool:
    """A played Q&A reply that deferred instead of answering."""
    clean = _norm(text)
    return bool(clean) and _DEFERRAL_RE.search(clean) is not None


def qna_fallback_without_reask_prefix(
    fallback: Any, previous: Any, phase: Any,
) -> str:
    """The recovery line for a Q&A/closing phase: never a screening prefix.

    A repeated Q&A deferral is replaced by a different deferral wording
    instead of being re-spoken byte-identically; ``previous`` is the line
    last SPOKEN, so a third identical fallback alternates back rather than
    repeating the replacement. Other phases speak their fixed line unchanged.
    """
    text = " ".join(fallback.split()) if isinstance(fallback, str) else ""
    last = " ".join(previous.split()) if isinstance(previous, str) else ""
    if phase == "candidate_qna" and text and text == last:
        return PHONE_QNA_REPEAT_DEFERRAL_TEXT
    return text
