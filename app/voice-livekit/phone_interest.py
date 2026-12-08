"""The opening interest check (owner and HR head, 2026-12-08): pure parts.

Per agent (``roles.interest_check``, worker context ``interest_check``) and
behind the bundle child ``PHONE_INTEREST_CHECK``: the identity line says why we
are calling ("calling about the <role> role"), and after consent the role line
becomes the interest line, which asks whether the candidate is interested in
the role before the questions. A clear no ends the call as Not interested; a
bare no gets one clarifier (A2); questions are answered from the context the
bot already holds, at most two rounds.

This module holds what is pure: the switch, the deterministic first reading
(A3), the line checks and the instruction texts. The coordinator wiring lives
in ``agent.py`` (``_interest_turn``) and the gate in ``phone.run_phone_gate``.
No candidate words are ever logged or put into an instruction.
"""

from __future__ import annotations

import os
import re
from typing import Any

import phone_m036_bundle

LOG_TYPE = "phone_interest"
FLAG = "PHONE_INTEREST_CHECK"
#: At most this many candidate questions are answered before the decision ask (owner decision 5).
MAX_ANSWERED_QUESTIONS = 2

INTERESTED = "interested"
NOT_INTERESTED = "not_interested"
BARE_NO = "bare_no"


def interest_check_enabled(context_flag: Any) -> bool:
    """The agent asked for it (the worker context's ``interest_check`` is True)
    AND the bundle master and this child are on. Anything else is today's call."""
    raw = os.getenv("PHONE_INTEREST_CHECK")
    child = (raw if raw is not None else "on").strip().lower() == "on"  # bundle config value, launch "on"
    return context_flag is True and child and phone_m036_bundle.master_on()


# ── the deterministic first reading (A3) ───────────────────────────────

_FILLER_RE = re.compile(
    r"\b(?:um+|uh+|hmm+|ah+|oh|okay so|so|well|actually|sir|ma'?am|madam|ji|please|thank you|thanks|"
    r"bhai|boss|dear)\b", re.I)
_QUESTION_RE = re.compile(
    r"\?|\b(?:who|what|why|which|where|when|how|whose|kaun|kya|kyun|kyu|kaise|kab|kahan|kitna|kitni|"
    r"salary|ctc|package|pay)\b", re.I)
_BUT_RE = re.compile(r"\b(?:but|lekin|par|magar|however)\b", re.I)
_HELLO_RE = re.compile(r"^\W*(?:hello|hallo|helo|hi|hey)(?:\W+(?:hello|hallo|helo|hi|hey))*\W*$", re.I)
#: Time / busy words: a reply that carries them is never decided here.
_TIME_RE = re.compile(
    r"\b(?:busy|later|abhi|baad|kal|tomorrow|tonight|evening|morning|driving|meeting|call\s+back|"
    r"callback|not\s+now|right\s+now|time|minute|minutes|free)\b", re.I)
#: Leans yes or unclear, never a no (A3).
_SOFT_NO_RE = re.compile(r"\b(?:no\s+problem|no\s+issues?|no\s+worries|why\s+not|not\s+bad|no\s+doubt)\b", re.I)
_JOB_WORDS = r"(?:job|role|offer|opportunity|position|change|naukri|kaam)"
_EXPLICIT_NOT_INTERESTED_RE = re.compile(
    r"\b(?:not\s+interested|no\s+thanks?|no\s+thank\s+you|not\s+looking|i'?m\s+not\s+looking|"
    r"happy\s+where\s+i\s+am|happy\s+with\s+my\s+(?:current\s+)?job|not\s+for\s+me|"
    r"don'?t\s+want\s+(?:this|the|a|any|that)\s+(?:new\s+)?" + _JOB_WORDS + r"|"
    r"interested\s+nahi(?:\s+hoon|\s+hu|\s+hai)?|interest\s+nahi(?:\s+hai)?|"
    r"" + _JOB_WORDS + r"\s+nahi(?:n)?\s+chahiye|koi\s+interest\s+nahi)\b", re.I)
#: R1: a reply about the recording, consent, data, the call or the number is
#: never decided here (a recording objection must reach the withdrawal path).
_CALL_WORDS_RE = re.compile(
    r"\b(?:record\w*|consent\w*|permission|data|privacy|private|call|calls|calling|number|tape|"
    r"record\s+mat|call\s+mat)\b", re.I)
_EXPLICIT_INTERESTED_RE = re.compile(r"(?<!not\s)\binterested\b(?!\s+nahi)", re.I)
_YES_RE = re.compile(
    r"^(?:yes|yeah|yea|yep|yup|ya|sure|ok|okay|of\s+course|definitely|absolutely|go\s+ahead|"
    r"interested|i\s+am\s+interested|i'?m\s+interested|yes\s+interested|haan|han|haanji|haan\s+ji|ji\s+haan|"
    r"theek\s+hai|thik\s+hai|chalega|bilkul|interested\s+hoon|interested\s+hu|batao|bataiye|boliye|"
    r"yes\s+please|sure\s+go\s+ahead|yes\s+go\s+ahead|yes\s+tell\s+me|tell\s+me|go\s+on|haan\s+batao|"
    r"haan\s+boliye|yes\s+sure|yeah\s+sure|ok\s+sure|okay\s+sure|sounds\s+good|why\s+not)"
    r"(?:\s+(?:yes|yeah|sure|okay|ok|haan|ji|please|go\s+ahead|tell\s+me|batao|bataiye|boliye|bolo|i\s+am|i'?m|"
    r"interested|hoon|hu|definitely|absolutely|of\s+course|chalega|theek\s+hai))*$", re.I)
_BARE_NO_RE = re.compile(r"^(?:no|nope|nah|nahi|nahin|na|no\s+no|nahi\s+nahi|not\s+really)$", re.I)


def _core(text: str) -> str:
    clean = " ".join(str(text or "").lower().replace("’", "'").split())
    clean = _FILLER_RE.sub(" ", clean)
    clean = re.sub(r"[^\w' ]+", " ", clean)
    return " ".join(clean.split())


def explicit_after_clarifier(text: Any) -> str | None:
    """R2: after the clarifier only EXPLICIT phrases are decided here
    ("not interested", "I'm interested"); bare yes / no words are not (the
    clarifier was an either / or), so they go to the judge."""
    reading = deterministic_reading(text)
    if reading == NOT_INTERESTED:
        return NOT_INTERESTED
    if reading == INTERESTED and _EXPLICIT_INTERESTED_RE.search(str(text or "")):
        return INTERESTED
    return None


def short_negative(text: Any) -> bool:
    """R3: at most three words and no explicit disinterest phrase."""
    core = _core(str(text or ""))
    return (bool(core) and len(core.split()) <= 3 and not _EXPLICIT_NOT_INTERESTED_RE.search(core)
            and not _EXPLICIT_NOT_INTERESTED_RE.search(" ".join(str(text or "").split())))


def deterministic_reading(text: Any) -> str | None:
    """``interested``, ``not_interested``, ``bare_no`` or None (the judge reads it).

    Decides only short, whole replies; any question shape, any "but", any time
    or busy word, a greeting-only "hello?" and anything long go to the judge."""
    raw = " ".join(str(text or "").split())
    if not raw or "?" in raw or _BUT_RE.search(raw) or _HELLO_RE.match(raw) or _CALL_WORDS_RE.search(raw):
        return None
    core = _core(raw)
    if not core or len(core.split()) > 8:
        return None
    if _TIME_RE.search(core):
        return None
    if _SOFT_NO_RE.search(core):
        # "no problem", "why not": a yes-leaning reply, never a no.
        rest = _SOFT_NO_RE.sub(" ", core).split()
        return INTERESTED if not rest or _YES_RE.match(" ".join(rest)) else None
    light = " ".join(re.sub(r"[^\w' ]+", " ", raw.lower().replace("’", "'")).split())
    if _EXPLICIT_NOT_INTERESTED_RE.search(core) or _EXPLICIT_NOT_INTERESTED_RE.search(light):
        return NOT_INTERESTED
    if _QUESTION_RE.search(core):
        return None
    if _BARE_NO_RE.match(core):
        return BARE_NO
    if _YES_RE.match(core):
        return INTERESTED
    return None


# ── the lines: identity reason, interest line, its check (I1, I2, A2) ──

def identity_reason_clause(role_title: Any) -> str | None:
    """MODEL instruction clause added to the identity line (decision 1)."""
    role = " ".join(str(role_title or "").split())
    if not role:
        return None
    return (
        f" After saying who you are and the company, say you are calling about the \"{role}\" role, "
        "using that exact role title word for word. Do NOT say \"your application\" or \"your profile\", "
        "and do not mention their background or why they were contacted: you have not yet confirmed who "
        "is on the line. Still end with the one question about who you are speaking to."
    )


def identity_text_with_reason(first_name: str, role_title: Any) -> str | None:
    """FIXED fallback identity line with the reason, or None (no role)."""
    role = " ".join(str(role_title or "").split())
    if not role:
        return None
    who = f"Am I speaking to {first_name}?" if first_name else "Am I speaking to the right person?"
    return f"Hi, this is Christy from Interview Kickstart, calling about the {role} role. {who}"


#: Addendum 3 (owner 2026-12-08): every interest-check line is UNIVERSAL, true
#: for a candidate who applied and for one sourced who never heard of us, so no
#: line says or implies how the profile reached the team. Appended to every
#: model-worded interest turn.
SOURCE_NEUTRAL_RULE = (
    " Never say or imply how their profile reached the team: do not say they applied or mention an "
    "application, do not say you found, came across, saw or sourced their profile, and do not name any "
    "website, database or person as the source."
)


def interest_line_instruction(role_title: Any) -> str | None:
    """MODEL instruction for the interest line (addendum 2 X1, made universal by
    addendum 3; A2a: about the ROLE, not only "now")."""
    role = " ".join(str(role_title or "").split())
    if not role:
        return None
    return (
        "You are Christy, partway into a friendly phone call you have ALREADY opened: the candidate has "
        "been greeted and has just agreed to continue. In one or two short, natural spoken sentences: say "
        f"this call is about the \"{role}\" role at Interview Kickstart (the exact role title, word for word), "
        "that their background stood out to the hiring team for this role and that is why you wanted to "
        "speak with them, and then ask "
        "ONE question: whether they would be interested in taking this further." + SOURCE_NEUTRAL_RULE +
        " Do NOT greet them again, do not introduce yourself again, do not thank them for taking the call. "
        "Do NOT ask about their experience or anything else, and do not mention pay, location or timings. "
        "Exactly one question, and it is the last thing you say. Speakable plain text: no markdown, no "
        "emoji, no stage directions."
    )


def interest_line_text(role_title: Any) -> str | None:
    """The FIXED fallback interest line (addendum 2, X1: spoken when the model
    draft fails its check or is late), the role slotted in."""
    role = " ".join(str(role_title or "").split())
    if not role:
        return None
    return (
        f"Just to confirm, this is about the {role} role at Interview Kickstart. Your background stood out "
        "to our hiring team for this role, so I wanted to speak with you. Would you be interested in taking "
        "this further?"
    )


_CLOSED_QUESTION_RE = re.compile(
    r"(?:^|[.!,]\s*)(?:would|are|is|do|does|can|could|shall|will|may)\b[^?]*\?\s*$|interested[^?]*\?\s*$", re.I)


#: Addendum 3: words that claim how the profile reached us (never spoken).
SOURCE_CLAIM_RE = re.compile(
    r"\b(?:appl(?:y|ied|ying|ication|ications)|came\s+across|come\s+across|found\s+your|sourced|sourcing|"
    r"saw\s+your\s+profile|seen\s+your\s+profile|naukri|linked\s*in|indeed|referr(?:ed|al)|referred\s+by|"
    r"database|portal|job\s+site|job\s+board)\b", re.I)


def has_source_claim(text: Any) -> bool:
    """Addendum 3: the text says or implies how the profile reached us."""
    return bool(SOURCE_CLAIM_RE.search(str(text or "")))


def interest_line_clean(text: Any, role_title: Any) -> bool:
    """The model's interest line names the role verbatim, does not greet, asks
    exactly one question, that question is a closed interest ask, and it makes
    no claim about how the profile reached us (addendum 3)."""
    import phone  # noqa: PLC0415 — the role / greeting / question-act checks

    if has_source_claim(text):
        return False
    if not phone.phone_role_opening_faithful(text, role_title) or phone.phone_role_opening_greets(text):
        return False
    if phone.phone_generated_question_act_count(text) != 1 or str(text).count("?") != 1:
        return False
    return bool(_CLOSED_QUESTION_RE.search(str(text).strip()))


# ── the turn instructions (MODEL) and the one fixed outro (decision 4) ──

#: Decision 4: the one fixed line when the "no" outro cannot be generated.
INTEREST_DECLINED_FALLBACK_TEXT = "No problem at all, thanks for your time. Take care, bye."

#: A8: the answer turn. The candidate's question is in the conversation, never here.
INTEREST_ANSWER_INSTRUCTION = (
    "The candidate asked something before deciding whether they are interested in this role. Answer "
    "what they asked in one or two short sentences, using ONLY the role description, the recruiter "
    "guidance and the verified role facts you were given. If the answer is not there, say honestly "
    "that you don't have that detail and that the hiring team can go through it with them. Never "
    "invent or guess pay, salary, location, timings, shifts, benefits, a start date, numbers, or how "
    "their profile was found; never name a website, a database or a person as the source. If they ask "
    "who you are or how you got their number or profile: you are Christy, and the hiring team at "
    "Interview Kickstart wanted to speak with them because their background stood out for this role; "
    "you don't have the details of how their profile reached the team, and the team can tell them. "
    "Then ask once more, "
    "in a few words, whether they would like to go ahead with it. Do not ask anything else."
    + SOURCE_NEUTRAL_RULE +
    " These rules on what you may say come before any tone or style guidance."
)
INTEREST_DECIDE_INSTRUCTION = (
    "The candidate asked another question before deciding. Do not answer it: say briefly and kindly "
    "that the hiring team can go through that in detail with them, then ask only whether they would "
    "like to go ahead with this role now. Do not ask anything else."
    + SOURCE_NEUTRAL_RULE
)
INTEREST_REASK_INSTRUCTION = (
    "You did not catch a clear answer. In a few casual words, ask again whether they would be "
    "interested in going ahead with this role. Nothing else."
    + SOURCE_NEUTRAL_RULE
)
#: A2c: the one clarifier after a bare "no", asked once per call.
INTEREST_CLARIFY_INSTRUCTION = (
    "The candidate just said no. Ask ONE short, friendly either-or question that cannot be answered with "
    "a plain yes or no, for example: is it just a bad time right now, or is the role itself not for you? "
    "Do not try to persuade them and do not ask anything else."
    + SOURCE_NEUTRAL_RULE
)
#: R2: the one re-ask of the clarifier's two options after an unclear answer to it.
INTEREST_CLARIFY_REASK_INSTRUCTION = (
    "You did not catch which they meant. In a few words, ask again: is it a bad time right now, or is the "
    "role not for them? Nothing else."
    + SOURCE_NEUTRAL_RULE
)
#: R6: the fixed fallback for every interest turn but the outro: the last
#: sentence of the fixed interest line, never the whole pitch again.
INTEREST_DECISION_FALLBACK_TEXT = "Would you be interested in taking this further?"
#: R4: the silence nudge while the interest question is open (fixed).
INTEREST_SILENCE_NUDGE_TEXT = "Are you still there? " + INTEREST_DECISION_FALLBACK_TEXT
INTEREST_DECLINED_CLOSE_INSTRUCTION = (
    "The candidate is not interested in this role. Thank them, say no problem at all, wish them well "
    "and say goodbye. Do not try to change their mind, do not ask anything, and do not say you will "
    "call again. One or two short sentences."
    + SOURCE_NEUTRAL_RULE
)
#: Decision 5: the callback leg's short check instead of the full interest line
#: (a call the candidate asked for). Fixed text: it is short, and a fixed line
#: adds no compose wait. Source-neutral (addendum 3). Read by the same reader.
def interest_return_text(role_title: Any) -> str | None:
    role = " ".join(str(role_title or "").split())
    if not role:
        return None
    return f"Thanks for taking my call again. Is now a good time for a few minutes on the {role} role?"


#: A13: the one per-call line naming what this call's opener ran with.
CALL_SUMMARY_LOG_TYPE = "phone_call_opener"


def call_summary(*, interest_on: bool, interest_return: bool, consent_availability: bool) -> dict[str, str]:
    """A13: content-free fields of the per-call opener line: whether the
    agent's interest check was on (and as the full pitch or the callback-leg
    return check) and whether the consent line was the availability line."""
    return {
        "error_type": CALL_SUMMARY_LOG_TYPE,
        "error_category": "interest_on" if interest_on else "interest_off",
        "schema": ("return_check" if interest_return else "pitch") if interest_on else "none",
        "phase": "consent_availability" if consent_availability else "consent_today",
    }


def yes_turn_rider() -> str:
    """MODEL: the acknowledgement before question 1 after a yes."""
    return ("They are happy to go ahead. React in two or three warm words, then ask the question below "
            "in your own natural words." + SOURCE_NEUTRAL_RULE + " ")
