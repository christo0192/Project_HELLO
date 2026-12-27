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
from dataclasses import dataclass
from typing import Any, Callable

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


def identity_text_with_reason(first_name: str, role_title: Any, greeting: Any = None) -> str | None:
    """FIXED fallback identity line with the reason, or None (no role).

    ``greeting`` (M065, ``phone_inbound.Greeting``): "Good evening" in place of
    "Hi", and from 20:00 India time a short apology for the late call. None, or
    an hour with no word: today's line, byte for byte."""
    role = " ".join(str(role_title or "").split())
    if not role:
        return None
    who = f"Am I speaking to {first_name}?" if first_name else "Am I speaking to the right person?"
    word = getattr(greeting, "word", None)
    if word and getattr(greeting, "late", False):
        return (f"{word}, this is Christy from Interview Kickstart. Sorry to call a little late. "
                f"I'm calling about the {role} role. {who}")
    return f"{word or 'Hi'}, this is Christy from Interview Kickstart, calling about the {role} role. {who}"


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


# ════════════════════════════════════════════════════════════════════════
# 0169 PHONE BOT TYPES (owner, 2026-12-09): cold / warm / reactivation.
#
# Every cold constant and function above is the cold bot, byte for byte, and
# ``opener_texts(COLD)`` hands back those very objects (identity, not copies).
# Warm and reactivation reuse the same framework (greeting naming the role,
# consent unchanged, ONE pitch line in the role-line slot, the same reader and
# outcomes); only the pitch line, its fallbacks and the rule added to every
# model-worded turn differ. Bundle child ``PHONE_BOT_TYPE_OPENERS`` (launch
# "on", rollback "off") gates warm and reactivation only; ``PHONE_INTEREST_CHECK``
# stays the kill switch for every opener.
# ════════════════════════════════════════════════════════════════════════


COLD = "cold"
WARM = "warm"
REACTIVATION = "reactivation"
BOT_TYPES = (COLD, WARM, REACTIVATION)
OPENERS_FLAG = "PHONE_BOT_TYPE_OPENERS"


def bot_type_openers_enabled() -> bool:
    """The bundle child for the warm and reactivation openers (launch "on")."""
    raw = os.getenv("PHONE_BOT_TYPE_OPENERS")  # literal getenv: environment-contract scanner
    return (raw if raw is not None else "on").strip().lower() == "on"


def opener_type(context_flag: Any, bot_type: Any) -> str | None:
    """The opener this leg runs, or None (today's call, byte for byte).

    ``context_flag`` is the worker context's ``interest_check``; ``bot_type`` its
    ``bot_type`` (None when the agent has none or the API is older). An agent
    with no type and the 0168 flag on is the cold bot, so an older API keeps
    today's cold call."""
    if not interest_check_enabled(True):  # PHONE_INTEREST_CHECK + master: the kill switch for every opener
        return None
    if bot_type in (WARM, REACTIVATION):
        return bot_type if bot_type_openers_enabled() else None
    if bot_type == COLD or (bot_type is None and context_flag is True):
        return COLD
    return None


def _one_line(value: Any) -> str:
    return " ".join(str(value or "").split())


def _swap_rule(text: str, rule: str) -> str:
    """A cold instruction body with its SOURCE_NEUTRAL_RULE swapped for ``rule``."""
    if text.count(SOURCE_NEUTRAL_RULE) != 1:
        raise ValueError("cold instruction does not carry the source-neutral rule exactly once")
    return text.replace(SOURCE_NEUTRAL_RULE, rule)


def _replace_once(text: str, old: str, new: str) -> str:
    if text.count(old) != 1:
        raise ValueError("instruction anchor not found exactly once")
    return text.replace(old, new)


# ── the type rules (appended to every model-worded turn of that type) ──

#: Warm: the one claim a warm call may make is that they applied for this role.
WARM_RULE = (
    " You may say they applied for this role at Interview Kickstart, and nothing more about it: never say "
    "when, where or how they applied, never say what happened to their application or where it stands, and "
    "never say you found, came across, saw or sourced their profile or name any website, database or person "
    "as the source."
)

#: Reactivation (K1): its OWN rule, not the cold one. The one history statement
#: allowed is that Interview Kickstart was in touch earlier about an
#: opportunity and that this role has opened up again.
REACTIVATION_RULE = (
    " You may say that Interview Kickstart was in touch with them earlier about an opportunity and that this "
    "role has opened up again, and nothing else about the past: never say or guess when that was, which role "
    "it was, how far they got, whether they were interviewed, or how or why it ended; never say you spoke to "
    "them or called them before; do not say you found, came across, saw or sourced their profile; never name "
    "a website, a database or a person; and do not say they applied unless they say it first."
)


# ── the pitch lines (model-worded, checked, fixed fallback) ─────────────

_PITCH_TAIL = (
    " Do NOT greet them again, do not introduce yourself again, do not thank them for taking the call. "
    "Do NOT ask about their experience or anything else, and do not mention pay, location or timings. "
    "Exactly one question, and it is the last thing you say. Speakable plain text: no markdown, no "
    "emoji, no stage directions."
)
_PITCH_HEAD = (
    "You are Christy, partway into a friendly phone call you have ALREADY opened: the candidate has "
    "been greeted and has just agreed to continue. In one or two short, natural spoken sentences: say "
)


def warm_pitch_instruction(role_title: Any) -> str | None:
    """MODEL instruction for the warm pitch (owner 2026-12-09: thank + ask if still interested)."""
    role = _one_line(role_title)
    if not role:
        return None
    return (
        _PITCH_HEAD
        + f"this call is about the \"{role}\" role at Interview Kickstart (the exact role title, word for word), "
        "thank them for applying for it, and then ask ONE question: whether they are still interested in "
        "taking this further. Do not say when, where or how they applied, and do not say anything about "
        "where their application stands (do not say it was reviewed, shortlisted or selected, and do not "
        "praise their profile)." + WARM_RULE + _PITCH_TAIL
    )


def warm_pitch_text(role_title: Any) -> str | None:
    """The warm pitch, in the owner's exact words (2026-12-17): always spoken as written, never
    model-worded (``phone_compose_pitch_line`` composes nothing for a warm call)."""
    role = _one_line(role_title)
    if not role:
        return None
    return (
        f"Thanks for your interest in the {role} role at Interview Kickstart. I'm calling to take your "
        "application forward. Is this still something you'd like to explore?"
    )


def reactivation_pitch_instruction(role_title: Any) -> str | None:
    """MODEL instruction for the reactivation pitch (owner 2026-12-09: generic history, K1)."""
    role = _one_line(role_title)
    if not role:
        return None
    return (
        _PITCH_HEAD
        + f"this call is about the \"{role}\" role at Interview Kickstart (the exact role title, word for word), "
        "that Interview Kickstart was in touch with them earlier about an opportunity and that this role has "
        "opened up again, and then ask ONE question: whether they would be interested in being considered "
        "for it." + REACTIVATION_RULE + _PITCH_TAIL
    )


def reactivation_pitch_text(role_title: Any) -> str | None:
    """The FIXED fallback reactivation pitch (K1)."""
    role = _one_line(role_title)
    if not role:
        return None
    return (
        f"Just to confirm, this is about the {role} role at Interview Kickstart. We were in touch with you "
        "earlier about an opportunity with us, and this role has opened up again, so I wanted to check: "
        "would you be interested in being considered for it?"
    )


_APPLICATION_WORD_RE = re.compile(r"\bappl(?:y|ied|ying|ication)\b", re.I)
#: Warm rule 4: every source claim of SOURCE_CLAIM_RE except the apply family.
_NON_APPLY_SOURCE_RE = re.compile(
    r"\b(?:came\s+across|come\s+across|found\s+your|sourced|sourcing|saw\s+your\s+profile|"
    r"seen\s+your\s+profile|naukri|linked\s*in|indeed|referr(?:ed|al)|referred\s+by|database|portal|"
    r"job\s+site|job\s+board)\b", re.I)
#: Warm rule 5: no time or status claim about the application.
_WARM_STATUS_RE = re.compile(
    r"\b(?:yesterday|today|recently|last\s+(?:week|month|year)|ago|monday|tuesday|wednesday|thursday|"
    r"friday|saturday|sunday|shortlist\w*|selected|reviewed|screened|cleared|passed|next\s+round|"
    r"stood\s+out|impress\w*|strong\s+match|great\s+fit|perfect\s+fit)\b", re.I)
#: Rule 6 (both): no pay, place or time.
_PAY_PLACE_RE = re.compile(r"\b(?:salary|pay|ctc|lakh|package|location|office|shift|timing\w*)\b", re.I)
#: Reactivation rule 3: the role has opened again.
_REOPEN_RE = re.compile(r"\b(?:again|re-?open\w*|opened?\s+up)\b", re.I)
#: Reactivation (K1): the earlier-contact phrase.
_EARLIER_CONTACT_RE = re.compile(r"\b(?:in\s+touch|earlier|before|previously)\b", re.I)
#: Reactivation rule 5: no history claim beyond "in touch earlier".
_HISTORY_CLAIM_RE = re.compile(
    r"\b(?:spoke|spoken|talked|called\s+you|last\s+time|previous\s+(?:call|conversation|interview|"
    r"application)|interview\w*|rounds?|reject\w*|shortlist\w*|offer\w*|didn'?t\s+work\s+out|ended|ago|"
    r"last\s+(?:week|month|year)|months?|weeks?|years?|stood\s+out|impress\w*)\b", re.I)
_DIGIT_RE = re.compile(r"\d")
#: Rule 7: words, not counting the role title.
PITCH_MAX_WORDS = 50


def _without_role_and_company(text: Any, role_title: Any) -> str:
    """The text with the exact role title and "Interview Kickstart" removed, so
    the company name never trips ``interview\\w*`` and a role title with a digit
    or a listed word ("SDE 2", "Night Shift Advisor") never forces a fallback."""
    out = " ".join(str(text or "").split())
    role = _one_line(role_title)
    if role:
        out = re.sub(re.escape(role), " ", out, flags=re.I)
    return re.sub(r"\binterview\s+kickstart\b", " ", out, flags=re.I)


def _pitch_shape_ok(text: Any, role_title: Any) -> bool:
    """Rules 1, 2 and 7 (as the cold line): the role verbatim, no greeting, one
    closed question, last; at most PITCH_MAX_WORDS words besides the role."""
    import phone  # noqa: PLC0415 — the role / greeting / question-act checks

    raw = str(text or "")
    if not phone.phone_role_opening_faithful(raw, role_title) or phone.phone_role_opening_greets(raw):
        return False
    if phone.phone_generated_question_act_count(raw) != 1 or raw.count("?") != 1:
        return False
    if not _CLOSED_QUESTION_RE.search(raw.strip()):
        return False
    return len(_without_role_and_company(raw, role_title).split()) <= PITCH_MAX_WORDS


def warm_pitch_clean(text: Any, role_title: Any) -> bool:
    """The warm pitch passes every rule (any miss -> the fixed line)."""
    if not _pitch_shape_ok(text, role_title):
        return False
    raw = str(text or "")
    if not _APPLICATION_WORD_RE.search(raw) or _NON_APPLY_SOURCE_RE.search(raw):
        return False
    rest = _without_role_and_company(raw, role_title)
    return not (_WARM_STATUS_RE.search(rest) or _DIGIT_RE.search(rest) or _PAY_PLACE_RE.search(rest))


def reactivation_pitch_clean(text: Any, role_title: Any) -> bool:
    """The reactivation pitch passes every rule (any miss -> the fixed line)."""
    if not _pitch_shape_ok(text, role_title):
        return False
    raw = str(text or "")
    if not _REOPEN_RE.search(raw) or not _EARLIER_CONTACT_RE.search(raw) or has_source_claim(raw):
        return False
    rest = _without_role_and_company(raw, role_title)
    return not (_HISTORY_CLAIM_RE.search(rest) or _DIGIT_RE.search(rest) or _PAY_PLACE_RE.search(rest))


def has_history_claim(text: Any, role_title: Any = None) -> bool:
    """Simulator check: a history claim beyond "in touch earlier" (role and company removed)."""
    rest = _without_role_and_company(text, role_title)
    return bool(_HISTORY_CLAIM_RE.search(rest))


# ── the other model-worded turns per type ───────────────────────────────

_COLD_WHO_SENTENCE = (
    "If they ask "
    "who you are or how you got their number or profile: you are Christy, and the hiring team at "
    "Interview Kickstart wanted to speak with them because their background stood out for this role; "
    "you don't have the details of how their profile reached the team, and the team can tell them. "
)
_COLD_ANSWER_ASK = (
    "Then ask once more, "
    "in a few words, whether they would like to go ahead with it."
)

WARM_DECISION_FALLBACK_TEXT = "Are you still interested in taking this further?"
WARM_SILENCE_NUDGE_TEXT = "Are you still there? " + WARM_DECISION_FALLBACK_TEXT
REACTIVATION_DECISION_FALLBACK_TEXT = "Would you like to be considered for this role?"
REACTIVATION_SILENCE_NUDGE_TEXT = "Are you still there? " + REACTIVATION_DECISION_FALLBACK_TEXT

WARM_ANSWER_INSTRUCTION = _swap_rule(_replace_once(_replace_once(
    INTEREST_ANSWER_INSTRUCTION, _COLD_WHO_SENTENCE,
    "If they ask who you are or how you got their number: you are Christy, and the hiring team at "
    "Interview Kickstart is following up on their application for this role; you don't have more details "
    "of it, and the team can go through it with them. "),
    _COLD_ANSWER_ASK,
    "Then ask once more, in a few words, whether they are still interested in taking this further."),
    WARM_RULE)
REACTIVATION_ANSWER_INSTRUCTION = _swap_rule(_replace_once(_replace_once(
    INTEREST_ANSWER_INSTRUCTION, _COLD_WHO_SENTENCE,
    "If they ask who you are, how you got their number, which role it was before, what happened last "
    "time, or why you are calling again: you are Christy; Interview Kickstart was in touch with them "
    "earlier about an opportunity, this role has opened up again, and the team wanted to check whether "
    "they would like to be considered for it; you don't have the details of the earlier contact, and the "
    "team can go through it with them. "),
    _COLD_ANSWER_ASK,
    "Then ask once more, in a few words, whether they would like to be considered for this role."),
    REACTIVATION_RULE)

WARM_DECIDE_INSTRUCTION = _swap_rule(INTEREST_DECIDE_INSTRUCTION, WARM_RULE)
WARM_REASK_INSTRUCTION = _swap_rule(INTEREST_REASK_INSTRUCTION, WARM_RULE)
WARM_CLARIFY_INSTRUCTION = _swap_rule(INTEREST_CLARIFY_INSTRUCTION, WARM_RULE)
WARM_CLARIFY_REASK_INSTRUCTION = _swap_rule(INTEREST_CLARIFY_REASK_INSTRUCTION, WARM_RULE)
WARM_DECLINED_CLOSE_INSTRUCTION = _swap_rule(INTEREST_DECLINED_CLOSE_INSTRUCTION, WARM_RULE)
REACTIVATION_DECIDE_INSTRUCTION = _swap_rule(INTEREST_DECIDE_INSTRUCTION, REACTIVATION_RULE)
REACTIVATION_REASK_INSTRUCTION = _swap_rule(INTEREST_REASK_INSTRUCTION, REACTIVATION_RULE)
REACTIVATION_CLARIFY_INSTRUCTION = _swap_rule(INTEREST_CLARIFY_INSTRUCTION, REACTIVATION_RULE)
REACTIVATION_CLARIFY_REASK_INSTRUCTION = _swap_rule(INTEREST_CLARIFY_REASK_INSTRUCTION, REACTIVATION_RULE)
REACTIVATION_DECLINED_CLOSE_INSTRUCTION = _swap_rule(INTEREST_DECLINED_CLOSE_INSTRUCTION, REACTIVATION_RULE)


def warm_yes_turn_rider() -> str:
    """MODEL: the acknowledgement before question 1 after a warm yes."""
    return _swap_rule(yes_turn_rider(), WARM_RULE)


def reactivation_yes_turn_rider() -> str:
    """MODEL: the acknowledgement before question 1 after a reactivation yes."""
    return _swap_rule(yes_turn_rider(), REACTIVATION_RULE)


# ── warm: "I didn't apply" (the damage limiter, design 6.4) ─────────────

_DENIES_APPLYING_RE = re.compile(
    r"\b(?:didn'?t|did\s+not|never|haven'?t|have\s+not|hadn'?t|had\s+not|not)\s+(?:even\s+|ever\s+|really\s+)?"
    r"(?:appl(?:y|ied)\b|sen[dt]\s+(?:an?\s+|any\s+|my\s+)?(?:application|cv|resume)\b|"
    r"submit(?:ted)?\s+(?:an?\s+|any\s+)?application\b|put\s+in\s+(?:an?\s+|any\s+)?application\b)"
    r"|\bno\s+application\b"
    r"|\bappl(?:y|ied)\s+(?:hi\s+|to\s+|bhi\s+)?nahi(?:n)?\b"
    # review round 1 (B1): the soft denials.
    r"|\b(?:don'?t|do\s+not)\s+think\s+i\s+(?:ever\s+|even\s+)?(?:appl(?:y|ied)|sent|submitted)\b"
    r"|\b(?:don'?t|do\s+not|can'?t|cannot)\s+(?:remember|recall)\s+(?:ever\s+)?(?:applying|any\s+application)\b"
    r"|\bappl(?:y|ied)\W+no\b[\s,.]*i\s+(?:didn'?t|did\s+not|haven'?t|have\s+not|never)\b"
    r"|\bappl(?:y|ied)\b[^.!?]{0,12}[?.!]\s*(?:no\W+)?i\s+never\s+did\b", re.I)
#: K2: "I haven't applied anywhere ELSE" / "to any OTHER company" is not a denial.
_DENIAL_EXCLUDE_AFTER_RE = re.compile(r"\b(?:else|other|others)\b", re.I)


def denies_applying(text: Any) -> bool:
    """The candidate says they did not apply (English and Hinglish). Deterministic.

    A denial followed in the same reply by "else" / "other" ("I haven't applied
    anywhere else") is not one."""
    raw = " ".join(str(text or "").lower().replace("’", "'").split())
    match = _DENIES_APPLYING_RE.search(raw)
    if not match:
        return False
    return not _DENIAL_EXCLUDE_AFTER_RE.search(raw[match.end():])


def mentions_applying(text: Any) -> bool:
    """Review round 1 (B2): the reply names an application at all (the safety net
    for a judge ``wrong_person`` reading on a warm call)."""
    return bool(_APPLICATION_WORD_RE.search(str(text or "")))


def warm_denial_instruction(role_title: Any) -> str | None:
    """MODEL: the correction turn after "I didn't apply" (the cold pitch's content after an apology)."""
    role = _one_line(role_title)
    if not role:
        return None
    return (
        "The candidate says they did not apply. Apologise briefly for the mix-up and do not argue or repeat "
        f"that they applied. Say this call is about the \"{role}\" role at Interview Kickstart and that their "
        "background stood out to the hiring team for this role, then ask ONE question: whether they would be "
        "interested in taking this further." + SOURCE_NEUTRAL_RULE
    )


def warm_denial_text(role_title: Any) -> str | None:
    """FIXED fallback of the correction turn."""
    role = _one_line(role_title)
    if not role:
        return None
    return (
        f"Sorry about the mix-up. This is about the {role} role at Interview Kickstart, and your background "
        "stood out to our hiring team for this role. Would you be interested in taking this further?"
    )


#: The outro rider when the denial comes with an explicit no.
WARM_DENIAL_CLOSE_RIDER = " Apologise briefly for the mix-up first."


# ── one record per type ─────────────────────────────────────────────────

@dataclass(frozen=True)
class OpenerTexts:
    opener: str
    pitch_instruction: Callable[[Any], str | None]
    pitch_text: Callable[[Any], str | None]
    pitch_clean: Callable[[Any, Any], bool]
    rule: str
    answer_instruction: str
    decide_instruction: str
    reask_instruction: str
    clarify_instruction: str
    clarify_reask_instruction: str
    declined_close_instruction: str
    decision_fallback: str
    silence_nudge: str
    yes_rider: Callable[[], str]


COLD_TEXTS = OpenerTexts(
    opener=COLD,
    pitch_instruction=interest_line_instruction,
    pitch_text=interest_line_text,
    pitch_clean=interest_line_clean,
    rule=SOURCE_NEUTRAL_RULE,
    answer_instruction=INTEREST_ANSWER_INSTRUCTION,
    decide_instruction=INTEREST_DECIDE_INSTRUCTION,
    reask_instruction=INTEREST_REASK_INSTRUCTION,
    clarify_instruction=INTEREST_CLARIFY_INSTRUCTION,
    clarify_reask_instruction=INTEREST_CLARIFY_REASK_INSTRUCTION,
    declined_close_instruction=INTEREST_DECLINED_CLOSE_INSTRUCTION,
    decision_fallback=INTEREST_DECISION_FALLBACK_TEXT,
    silence_nudge=INTEREST_SILENCE_NUDGE_TEXT,
    yes_rider=yes_turn_rider,
)
WARM_TEXTS = OpenerTexts(
    opener=WARM,
    pitch_instruction=warm_pitch_instruction,
    pitch_text=warm_pitch_text,
    pitch_clean=warm_pitch_clean,
    rule=WARM_RULE,
    answer_instruction=WARM_ANSWER_INSTRUCTION,
    decide_instruction=WARM_DECIDE_INSTRUCTION,
    reask_instruction=WARM_REASK_INSTRUCTION,
    clarify_instruction=WARM_CLARIFY_INSTRUCTION,
    clarify_reask_instruction=WARM_CLARIFY_REASK_INSTRUCTION,
    declined_close_instruction=WARM_DECLINED_CLOSE_INSTRUCTION,
    decision_fallback=WARM_DECISION_FALLBACK_TEXT,
    silence_nudge=WARM_SILENCE_NUDGE_TEXT,
    yes_rider=warm_yes_turn_rider,
)
REACTIVATION_TEXTS = OpenerTexts(
    opener=REACTIVATION,
    pitch_instruction=reactivation_pitch_instruction,
    pitch_text=reactivation_pitch_text,
    pitch_clean=reactivation_pitch_clean,
    rule=REACTIVATION_RULE,
    answer_instruction=REACTIVATION_ANSWER_INSTRUCTION,
    decide_instruction=REACTIVATION_DECIDE_INSTRUCTION,
    reask_instruction=REACTIVATION_REASK_INSTRUCTION,
    clarify_instruction=REACTIVATION_CLARIFY_INSTRUCTION,
    clarify_reask_instruction=REACTIVATION_CLARIFY_REASK_INSTRUCTION,
    declined_close_instruction=REACTIVATION_DECLINED_CLOSE_INSTRUCTION,
    decision_fallback=REACTIVATION_DECISION_FALLBACK_TEXT,
    silence_nudge=REACTIVATION_SILENCE_NUDGE_TEXT,
    yes_rider=reactivation_yes_turn_rider,
)


def opener_texts(opener: Any) -> OpenerTexts:
    """The texts for this opener; anything but warm / reactivation is the cold bot."""
    if opener == WARM:
        return WARM_TEXTS
    if opener == REACTIVATION:
        return REACTIVATION_TEXTS
    return COLD_TEXTS


def opener_schema(opener: Any, interest_return: bool) -> dict[str, str]:
    """A13: the ``schema`` override for warm / reactivation (``pitch_warm``,
    ``return_check_warm`` and the reactivation pair); empty for cold and no
    opener, so their line stays ``call_summary`` exactly (K3.5). The log
    sanitizer admits no new key, so the type rides on ``schema``."""
    if opener not in (WARM, REACTIVATION):
        return {}
    return {"schema": f"{'return_check' if interest_return else 'pitch'}_{opener}"}


def opener_call_summary(*, opener: Any, interest_return: bool, consent_availability: bool) -> dict[str, str]:
    """A13 with the type: ``call_summary`` plus ``opener_schema``."""
    return call_summary(interest_on=opener is not None, interest_return=interest_return,
                        consent_availability=consent_availability) | opener_schema(opener, interest_return)


def gate_opener_kwargs(opener: Any) -> dict[str, str]:
    """The extra ``run_phone_gate`` argument for this opener: warm / reactivation
    only, so a cold or untyped call passes exactly today's arguments."""
    return {"opener_type": opener} if opener in (WARM, REACTIVATION) else {}
