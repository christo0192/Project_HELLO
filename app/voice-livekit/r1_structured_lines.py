"""Structured Lexy bots: every fixed line a structured interview can speak (design v3 section 5.6).

Pure data and one renderer, standard library only.  These are the ``S-*`` lines; the lines a
structured interview reuses from the role-play script (``L-OPEN-HI``, ``L-CLOSE``, the silence,
mute and rejoin lines) stay in ``r1_script`` and are spoken through ``R1Interview.say`` unchanged.
The TA's own text (introduction, section titles inside ``S-SECTION``, first asks, the closing note
and the facts and job-description answer lines) comes from the pinned bot version.

The text is pinned: ``STRUCTURED_LINES_SHA256`` is the digest of ``LINES`` (``lines_digest``), so
any change to a spoken line is a deliberate re-pin.
"""
from __future__ import annotations

import hashlib
import json
import re
from typing import Mapping

# One tuple per line id: a line with several variants rotates through them (``variant``).
LINES: dict[str, tuple[str, ...]] = {
    # Opening (after L-OPEN-HI, the small talk and the read-aloud, and the TA's introduction).
    # No time pressure (R1.11): {minutes} is the script's estimate rounded up, at most 60.
    "S-AGENDA": ("This interview usually takes about {minutes} minutes.",),
    # Main interview: the bridge into a section.
    # The title is the TA's free text, so it stands on its own after the colon.
    "S-SECTION": ("Next section: {section_title}.",),
    # Silence after a question (a heard candidate).
    "S-TAKE-TIME": ("Take your time.",),
    "S-OFFER-REPEAT": ("Would you like me to repeat the question?",),
    "S-STILL-THERE": ("Are you still with me, {first_name}?",),
    # "I don't know", a refusal.
    "S-ACCEPT-DECLINE": ("That's fine.", "No problem.", "Okay, thanks for saying so."),
    # Holds: a question about the evaluation, a question for later, off topic, an instruction.
    "S-NO-EVAL": ("I can't share how answers are judged, but I'm happy to repeat the question.",),
    "S-LATER": ("I'll leave time for your questions at the end.",),
    "S-ASK-TEAM": ("That's a good question for the hiring team. I'll make sure it's noted.",),
    "S-REDIRECT": ("Let's come back to the question.",),
    "S-KEEP-TO-INTERVIEW": ("Let's keep to the interview.",),
    # Moving on, rewording, restating.
    "S-MOVE-ON": ("No problem, let's move on.",),
    # Round 9 (R9-C): after two turns with no answer (a hold), when another question follows.
    "S-MOVE-ON-PLAIN": ("Let's move on to the next question.",),
    # A rewording the model could not give: the TA's question once more, as written.
    "S-REWORD-FALLBACK": ("Let me ask that again. {question}",),
    # A follow-up the model could not give, after an answer: a neutral probe.
    "S-PROBE-MORE": ("Could you tell me a little more about that?",),
    "S-PROBE-EXAMPLE": ("Can you give me a specific example?",),
    "S-AS-I-WAS-ASKING": ("I was asking: {question}",),
    # Sim fixes S1: a yes/no clarification the model could not give: the TA's question as written.
    "S-CLARIFY-YES-NO": ("Just so I have it right: {question}",),
    # The candidate's questions in the wrap-up.
    "S-ANYTHING-ELSE": ("Is there anything else you'd like to ask?",),
    "S-THANKS-QUESTIONS": ("Thanks for your questions.",),
    # Confirmations (never interruptible).
    "S-CONFIRM-HEARD": ("Just to check I heard you right: '{heard}'. Is that correct?",),
    "S-CONFIRM-END": (
        "Would you like to stop the interview now? Say 'yes, stop' to end, or 'no' to carry on.",
    ),
    # Ends of parts.
    "S-GATE-END": ("Thank you for being open about that. That's all the questions I have on my side.",),
    # Only near the 60-minute safety stop now (R1.5): the landing, when a wrap-up topic follows.
    "S-TIME-SHORT": ("Thank you. We're close to time, so let's move to the last part.",),
    # Round 6: the hard cap's one cut-in on a candidate still talking (then the closing); R1.11 text.
    "S-TIME-UP": ("Thank you. We've reached the end of our time today.",),
    # R3-C: a topic past its own time budget.  Unreachable since R1.3 (no topic budget); kept so the
    # guard lists stay stable.
    "S-TOPIC-TIME": ("Thank you. To make sure we cover everything, let me move us on.",),
    "S-WRAP-START": ("That's all my questions.",),
    # Acknowledgements before the next question.
    "S-ACK": ("Thank you.", "Got it, thanks.", "Thanks for that."),
}

# Lines that may never be cut by the candidate (m18, review M2): the confirmations, the end of a
# part and the agenda of the opening (the TA closing note and L-CLOSE are spoken as uninterruptible
# by the session).  Everything else, acknowledgements, S-TAKE-TIME, S-SECTION, S-MOVE-ON, redirects
# and reactions included, is interruptible; even these never START while the candidate is speaking.
UNINTERRUPTIBLE = frozenset(
    {"S-CONFIRM-HEARD", "S-CONFIRM-END", "S-GATE-END", "S-TIME-SHORT", "S-TIME-UP", "S-AGENDA"}
)

# Placeholders each line takes; a line is rendered only with exactly these values.
_PLACEHOLDER_RE = re.compile(r"\{([a-z_]+)\}")
# "Are you still with me, {first_name}?" without a usable name drops the name and its comma.
_NAME_DROP_RE = re.compile(r",\s*\{first_name\}")
_DOUBLE_MARK_RE = re.compile(r"([.?!])\.")


def placeholders(line_id: str) -> frozenset[str]:
    """The value names ``line_id`` takes (every variant takes the same ones)."""
    return frozenset(_PLACEHOLDER_RE.findall(LINES[line_id][0]))


def variant_count(line_id: str) -> int:
    return len(LINES[line_id])


def render(line_id: str, values: Mapping[str, object] | None = None, *, variant: int = 0) -> str:
    """The spoken text of ``line_id`` (variant ``variant`` modulo the number of variants).

    Unknown ids raise ``KeyError``.  A missing value raises ``KeyError`` too, except
    ``first_name``: an empty or missing name drops it ("Are you still with me?").
    """
    texts = LINES[line_id]
    template = texts[variant % len(texts)]
    values = dict(values or {})
    if "{first_name}" in template and not str(values.get("first_name") or "").strip():
        template = _NAME_DROP_RE.sub("", template).replace("{first_name}", "")
        values.pop("first_name", None)

    def fill(match: re.Match[str]) -> str:
        name = match.group(1)
        if name not in values:
            raise KeyError(f"r1_structured_line_value_missing:{line_id}:{name}")
        return str(values[name]).strip()

    # A TA title that ends with its own mark ("What next?") is not followed by a second one.
    return _DOUBLE_MARK_RE.sub(r"\1", _PLACEHOLDER_RE.sub(fill, template)).strip()


def lines_digest() -> str:
    """SHA-256 of ``LINES`` in a canonical JSON form (sorted ids, variants in order)."""
    payload = json.dumps({key: list(LINES[key]) for key in sorted(LINES)}, ensure_ascii=False,
                         separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


# The pin: a change to any spoken line changes the digest, and the pin test fails until this is
# updated on purpose.
STRUCTURED_LINES_SHA256 = "3c19bf010b57728dbbf4e170dc12a3ec62ce835d97a2713d9eb59a632f67e20a"
