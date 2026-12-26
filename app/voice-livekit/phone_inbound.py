"""M065: the inbound call's opening. Pure parts only.

A candidate rings us back. The bot answers first ("Hello? Who's this?"), finds
out who is on the line, says who it is and why we called, and only then asks
for consent; from there the call is the normal screening. This module holds
what is pure: the approved words, the reader of the caller's first reply, the
India-time part of day and the three settings. The order lives in
``phone.run_phone_gate`` (its ``inbound`` seam) and the call wiring in
``agent.py``.

Every line below is approved wording: change none of it here. No caller words,
name or number is ever logged. A bad setting is always "off": it never stops a
worker and never changes an outbound call.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional

import phone_interest
from observability import StructuredLogger

_log = StructuredLogger("phone_inbound")
_COMPANY = os.getenv("COMPANY_NAME", "Interview Kickstart")

LOG_TYPE = "phone_inbound"
DIRECTION_INBOUND = "inbound"

# ── settings: anything but a clear "on" is off ─────────────────────────

_ON = frozenset({"on", "true", "1", "yes"})
_OFF = frozenset({"", "off", "false", "0", "no"})


def _switch(raw: Optional[str], code: str) -> bool:
    value = (raw or "").strip().lower()
    if value in _ON:
        return True
    if value not in _OFF:
        # A fixed code only: the value itself could be anything.
        _log.warn("unknown_event", error_type="phone_inbound_setting",
                  error_category="invalid_treated_as_off", schema=code)
    return False


def inbound_mode_enabled() -> bool:
    """This worker takes inbound calls (set on the inbound server only)."""
    return _switch(os.getenv("PHONE_INBOUND_MODE"), "inbound_mode")


def inbound_time_greeting_enabled() -> bool:
    """The matched-name line opens with "Good evening" and so on."""
    return _switch(os.getenv("PHONE_INBOUND_TIME_GREETING"), "inbound_time_greeting")


def outbound_time_greeting_enabled() -> bool:
    """The outbound opener says "Good evening" in place of "Hi"."""
    return _switch(os.getenv("PHONE_OUTBOUND_TIME_GREETING"), "outbound_time_greeting")


def is_inbound_context(context: Any) -> bool:
    """The API says this session's live attempt is an inbound call."""
    return getattr(context, "call_direction", None) == DIRECTION_INBOUND


# ── the part of day (India has one offset and no daylight saving) ──────

_IST = timezone(timedelta(hours=5, minutes=30))
_WORDS = {"morning": "Good morning", "afternoon": "Good afternoon", "evening": "Good evening"}
_LATE_FROM_HOUR = 20
LATE_APOLOGY_TEXT = "Sorry to call a little late."


def _ist(now: datetime) -> datetime:
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("part_of_day needs an aware datetime")
    return now.astimezone(_IST)


def part_of_day(now: datetime) -> str:
    """``morning`` | ``afternoon`` | ``evening`` | ``late`` in India time."""
    hour = _ist(now).hour
    if 5 <= hour < 12:
        return "morning"
    if 12 <= hour < 17:
        return "afternoon"
    return "evening" if 17 <= hour < 21 else "late"


def greeting_word(now: datetime) -> Optional[str]:
    """"Good morning" and so on, or None late at night (no word)."""
    return _WORDS.get(part_of_day(now))


def late_apology_due(now: datetime) -> bool:
    """Outbound only: from 20:00 the opener says sorry for the late call."""
    return part_of_day(now) == "evening" and _ist(now).hour >= _LATE_FROM_HOUR


@dataclass(frozen=True)
class Greeting:
    """The outbound opener's time greeting, picked once per call. ``word`` is
    None when the hour has no word: the opener then says "Hi", as today."""

    word: Optional[str]
    late: bool = False


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def outbound_greeting(now: datetime) -> Greeting:
    return Greeting(greeting_word(now), late_apology_due(now))


# ── what the gate is told about one inbound call ───────────────────────

@dataclass(frozen=True)
class InboundOpening:
    """``dialled_before``: some earlier attempt of ours is on record.
    ``no_dial``: this person opted out, so nothing may promise a call.
    ``time_greeting``: use ``clock`` (the wall clock) once, at the answer."""

    dialled_before: bool = False
    no_dial: bool = False
    role_title: Optional[str] = None
    time_greeting: bool = False
    clock: Callable[[], datetime] = utc_now

    @property
    def role(self) -> Optional[str]:
        return " ".join(str(self.role_title or "").split()) or None

    def pick_greeting(self) -> Optional[str]:
        if not self.time_greeting:
            return None
        try:
            return greeting_word(self.clock())
        except Exception:  # noqa: BLE001 — a broken clock is the plain "Hi"
            _log.warn("unknown_event", error_type=LOG_TYPE, error_category="greeting_clock_failed")
            return None


# ── the approved lines ─────────────────────────────────────────────────

_WHO_WE_ARE = f"This is Christy from the hiring team at {_COMPANY}."

PICKUP_TEXT = "Hello? Who's this?"
PICKUP_SILENCE_TEXT = f"Hello? {_WHO_WE_ARE} Who's this?"
RESUME_TEXT = (
    "Thanks for calling back, it's Christy again. Sorry, we got cut off earlier. "
    "Let's pick up where we left off."
)
WRONG_PERSON_TEXT = (
    "Sorry about the mix-up, we had the wrong details for this number. I'll have it corrected. "
    "Thanks for calling, and goodbye."
)
BUSY_TEXT = (
    "No problem at all, I completely understand. Our team will reach out to arrange another time, or "
    "you can call this number back between 9 in the morning and 9 at night. Thanks so much for calling. "
    "Take care, bye."
)
#: For somebody who opted out: nobody will ring them, so nothing promises it.
BUSY_NO_DIAL_TEXT = (
    "No problem at all, I completely understand. You can call this number back between 9 in the morning "
    "and 9 at night. Thanks so much for calling. Take care, bye."
)
#: Every inbound goodbye that has no more specific line of its own.
DEFERRAL_GOODBYE_TEXT = (
    "Sorry, I'll let you go for now. You can call this number back between 9 in the morning and 9 at "
    "night. Bye!"
)
AI_IDENTITY_TEXT = f"Yes, I'm an AI voice assistant with the hiring team at {_COMPANY}."


def matched_text(first_name: str, opening: InboundOpening, *, greeting: Optional[str] = None) -> str:
    """The caller gave the candidate's name. The role may be said now."""
    hello = (f"{greeting}, {first_name}. Thanks for calling back." if greeting
             else f"Hi {first_name}, thanks for calling back.")
    parts = [hello, _WHO_WE_ARE]
    if opening.role:
        about = "We tried reaching you about" if opening.dialled_before else "This line is about"
        parts.append(f"{about} the {opening.role} role.")
    return " ".join(parts)


def closed_question_text(first_name: str, opening: InboundOpening) -> str:
    """No name, another name, or an unclear one: who we are, then the one
    closed question. The role is not named: nobody has been identified."""
    parts = ["Thanks for calling back.", _WHO_WE_ARE]
    if opening.dialled_before:
        parts.append("We tried reaching this number earlier.")
    parts.append(f"Am I speaking to {first_name}?" if first_name else "Am I speaking to the right person?")
    return " ".join(parts)


def confirmed_text(first_name: str, opening: InboundOpening) -> Optional[str]:
    """After a yes to the closed question. None when there is no approved
    wording (no usable name, or no role): the consent line then follows."""
    if not first_name or not opening.role:
        return None
    about = "We called about" if opening.dialled_before else "This line is about"
    return f"Thanks, {first_name}. {about} the {opening.role} role."


def reason_text(opener: Optional[str], role_title: Any) -> Optional[str]:
    """After consent: why we called, by bot type, ending on the interest question."""
    role = " ".join(str(role_title or "").split())
    if not role:
        return None
    if opener == phone_interest.WARM:
        return (f"Thanks for calling back, and for your interest in the {role} role at {_COMPANY}. I'd like "
                "to take your application forward on this call. Is this still something you'd like to explore?")
    if opener == phone_interest.REACTIVATION:
        return (f"Thanks for calling back. We reached out about the {role} role at {_COMPANY}. We were in "
                "touch with you earlier about an opportunity with us, and this role has opened up again, so I "
                "wanted to check: would you be interested in being considered for it?")
    return (f"Thanks for calling back. We reached out about the {role} role at {_COMPANY}. Your background "
            "stood out to our hiring team for this role, so I wanted to speak with you. Would you be "
            "interested in taking this further?")


def busy_text(opening: InboundOpening) -> str:
    return BUSY_NO_DIAL_TEXT if opening.no_dial else BUSY_TEXT


# ── fixed copy: exact lines, and patterns anchored at both ends ────────

FIXED_TEXTS: tuple[str, ...] = (
    PICKUP_TEXT, PICKUP_SILENCE_TEXT, RESUME_TEXT, WRONG_PERSON_TEXT, BUSY_TEXT, BUSY_NO_DIAL_TEXT,
    DEFERRAL_GOODBYE_TEXT, AI_IDENTITY_TEXT,
)
_NAME = r"[^?!,\n]{1,40}"
_ROLE = r"[^?!\n]{1,200}"
_DAY = r"Good (?:morning|afternoon|evening)"
_WHO = re.escape(_WHO_WE_ARE)
_CO = re.escape(_COMPANY)


def _reason_pattern(opener: str) -> str:
    line = reason_text(opener, "ROLESLOT")
    return re.escape(line).replace("ROLESLOT", _ROLE)  # type: ignore[arg-type]


_COPY_RES: tuple["re.Pattern[str]", ...] = tuple(re.compile(rf"^(?:{p})$") for p in (
    rf"(?:Hi {_NAME}, thanks|{_DAY}, {_NAME}\. Thanks) for calling back\. {_WHO}"
    rf"(?: (?:We tried reaching you|This line is) about the {_ROLE} role\.)?",
    rf"Thanks for calling back\. {_WHO}(?: We tried reaching this number earlier\.)? Am I speaking to {_NAME}\?",
    rf"Thanks, {_NAME}\. (?:We called|This line is) about the {_ROLE} role\.",
    *(_reason_pattern(t) for t in phone_interest.BOT_TYPES),
    # The outbound opener with the time greeting.
    rf"{_DAY}, this is Christy from {_CO}, calling about the {_ROLE} role\. Am I speaking to {_NAME}\?",
    rf"{_DAY}, this is Christy from {_CO}\. {re.escape(LATE_APOLOGY_TEXT)} I'm calling about the {_ROLE} role\. "
    rf"Am I speaking to {_NAME}\?",
))


def is_inbound_copy(text: Any) -> bool:
    """A fixed line of this module (never a screening turn)."""
    if not isinstance(text, str):
        return False
    clean = text.strip()
    return clean in FIXED_TEXTS or any(p.match(clean) for p in _COPY_RES)


# ── who is calling: the one reply after "Who's this?" ──────────────────

NAME_MATCH = "match"
NAME_OTHER = "other"
NAME_NONE = "none"
NAME_UNCLEAR = "unclear"

_FILLERS = frozenset("hello hallo hi hey yes yeah yep haan han ji sir madam maam ok okay um uh hmm oh so well".split())
_STOP = frozenset((
    "who what hello missed call calls number calling speaking yes no sorry this that here there "
    "a an and are at back band bol but busy called can cannot driving from for got had have he hear her him his "
    "how i if in interested is it just kaun kya later looking mat me message missing mujhe my nahi nahin name not "
    "of on one or phone please returning she someone somebody somewhere speak stop sure talk talking thank thanks "
    "the their them they to today want was we what's when where which why will wondering wrong you your very really "
    "regarding about concerning because good morning afternoon evening free available fine still trying supposed good going getting done"
).split())
#: The word after a name that makes it somebody (or something) of the candidate's.
_AFTER_NAME = frozenset((
    "s phone number mobile line house home office father mother dad mom mum brother sister wife husband son "
    "daughter friend uncle aunt cousin colleague roommate manager boss assistant papa mummy bhai behen ka ki ke "
    "and or is"
).split())
_LEAD_IN_RE = re.compile(r"(?:\bthis is|\bmy name is|\bmyself|\bi am|\bi'm|\bim|^it's|^its|^it is)\s+(?P<rest>.+)$")
_TRAILER_RE = re.compile(r"^(?P<name>[a-z']+(?: [a-z']+)?) (?:speaking|here|this side)$")
_ASKS_BACK_RE = re.compile(
    r"\b(?:who|whose|kaun|missed|called me|called from|call from|calls? from|got a call|received a call|"
    r"this number)\b")
#: Words that may ask for an exit (stop, later, bye): a person, not a pattern, reads those.
_EXIT_HINT_RE = re.compile(
    r"\b(?:stop|don't|dont|do not|never|remove|delete|block|unsubscribe|not|busy|later|driving|meeting|bye|"
    r"hang|cut|mat|band|nahi|nahin|interested|spam|harass\w*|police|complain\w*|legal|tomorrow|tonight)\b")


def _tokens(text: str) -> list[str]:
    return re.findall(r"[a-z']+", text)


def _segments(text: Any) -> list[tuple[list[str], bool]]:
    """(tokens without leading fillers, asked as a question) per sentence part."""
    clean = " ".join(str(text or "").lower().replace("’", "'").split())
    out: list[tuple[list[str], bool]] = []
    for part in re.findall(r"[^.,!?;:]+[.,!?;:]*", clean):
        tokens = _tokens(part)
        while tokens and tokens[0] in _FILLERS:
            tokens.pop(0)
        while tokens and tokens[-1] in _FILLERS:
            tokens.pop()
        if tokens:
            out.append((tokens, "?" in part))
    return out


def _name_like(token: str) -> bool:
    return token.isascii() and token.isalpha() and 2 <= len(token) <= 20 and token not in _STOP


def _given_name(segments: list[tuple[list[str], bool]]) -> Optional[str]:
    """The name the caller gives as their own, lower case, or None."""
    for tokens, question in segments:
        if question:
            continue
        joined = " ".join(tokens)
        trailer = _TRAILER_RE.match(joined)
        if trailer and all(_name_like(t) for t in trailer.group("name").split()):
            return trailer.group("name").split()[0]
        lead = _LEAD_IN_RE.search(joined)
        if lead:
            rest = lead.group("rest").split()
            while rest and len(rest[0]) == 1 and rest[0] not in _STOP:
                rest.pop(0)  # an initial: "S Priya"
            if rest and _name_like(rest[0]) and not (len(rest) > 1 and rest[1] in _AFTER_NAME):
                return rest[0]
    if segments and not any(question for _, question in segments):
        whole = [t for tokens, _ in segments for t in tokens]
        if 1 <= len(whole) <= 2 and all(_name_like(t) for t in whole) and not (
                len(whole) == 2 and whole[1] in _AFTER_NAME):
            return whole[0]
    return None


def read_caller_name(text: Any, record_first_name: Any) -> tuple[str, Optional[str]]:
    """``(kind, name)`` of the caller's reply to "Who's this?".

    ``match`` only when the caller gives a name as their own and it is a
    variant of the one on record. A misread costs one closed question, never a
    wrong verdict: ``other``, ``none`` and ``unclear`` are all asked it."""
    import phone  # noqa: PLC0415 — the name-variant check; no cycle at call time

    segments = _segments(text)
    raw = str(text or "")
    if not segments:
        # Only a letter in another script is something said that we cannot read.
        return (NAME_UNCLEAR if any(ord(ch) > 127 and ch.isalpha() for ch in raw) else NAME_NONE), None
    name = _given_name(segments)
    record = phone._normalize_name_token(record_first_name)
    if name is not None:
        if record and phone._names_are_variant(phone._normalize_name_token(name), record):
            return NAME_MATCH, name
        return NAME_OTHER, name
    if _ASKS_BACK_RE.search(raw.lower()) and not reply_needs_judge(text):
        return NAME_NONE, None
    return NAME_UNCLEAR, None


def reply_needs_judge(text: Any) -> bool:
    """Whether the first reply may ask for something other than a name.

    A plain name or "I got a missed call" is answered at once; anything that
    hints at an exit ("stop", "later"), is long, or cannot be read is worth the
    gate judge's round trip before we speak."""
    raw = " ".join(str(text or "").lower().replace("’", "'").split())
    if not raw:
        return False
    if _EXIT_HINT_RE.search(raw) or any(ord(ch) > 127 and ch.isalpha() for ch in raw):
        return True
    segments = _segments(raw)
    words = sum(len(tokens) for tokens, _ in segments)
    if not segments:
        return False
    if _given_name(segments) is not None or _ASKS_BACK_RE.search(raw):
        return words > 14
    return words > 3


_YES_RE = re.compile(r"^(?:yes|yeah|yep|yup|ya|yea|haan|han|ji|speaking|correct|right|that's me|it's me|this is (?:she|he|me)|i am)\b")
_NOT_ME_RE = re.compile(
    r"\b(?:no|not|isn't|nope|nahi|nahin|wrong|father|mother|dad|mom|brother|sister|wife|husband|son|daughter|"
    r"friend|colleague|her|his|she's|he's)\b")


def confirms_identity(text: Any) -> bool:
    """A reply to the closed question that says yes, whatever else it says
    ("yes, but I'm driving"). Any word of doubt is no confirmation."""
    clean = " ".join(str(text or "").lower().replace("’", "'").replace(",", " ").split()).strip(" .!")
    while clean.split(" ", 1)[0] in ("hello", "hi", "oh", "um", "uh") and " " in clean:
        clean = clean.split(" ", 1)[1]
    return bool(_YES_RE.match(clean)) and not _NOT_ME_RE.search(clean)


_RELATIVE = (r"(?:father|mother|dad|mom|mum|brother|sister|wife|husband|son|daughter|uncle|aunt|cousin|friend|"
             r"roommate|colleague)")
#: Somebody else on the line, said plainly: "I am her mother", "she is not here", "wrong number".
_SOMEBODY_ELSE_RE = re.compile(
    rf"\b(?:i am|i'm|this is|it's|its) (?:her|his|their|the|[a-z]+'s) {_RELATIVE}\b|"
    r"\b(?:he|she)(?:'s| is|) (?:not|isn't|out)\b|\bwrong number\b")


def denies_identity(text: Any, record_first_name: Any) -> bool:
    """A bare "no" to the closed question, a no that gives another name, or
    somebody who says plainly that they are not the candidate."""
    clean = " ".join(_tokens(str(text or "").lower().replace("\u2019", "'")))
    if _SOMEBODY_ELSE_RE.search(clean):
        return True
    if re.fullmatch(r"(?:no|nope|nahi|nahin)(?: (?:no|nope|nahi|nahin|sir|madam|sorry|ji))*", clean):
        return True
    return clean.startswith(("no ", "nope ", "nahi ")) and (
        read_caller_name(text, record_first_name)[0] == NAME_OTHER)


def opening_for(context: Any, role_title: Any, *, clock: Callable[[], datetime] = utc_now) -> "InboundOpening | None":
    """This call's opening from the worker context, or None on an outbound call."""
    if not is_inbound_context(context):
        return None
    return InboundOpening(
        dialled_before=getattr(context, "inbound_dialled_before", False) is True,
        no_dial=getattr(context, "inbound_no_dial", False) is True,
        role_title=role_title if isinstance(role_title, str) else None,
        time_greeting=inbound_time_greeting_enabled(), clock=clock,
    )


# ── is this the call our dispatch was made for? ────────────────────────

ATTEMPT_ATTRIBUTE = "hiku_attempt"
#: Attributes can arrive a moment after the join; this is all we wait for them.
HEADER_WAIT_SEC = 2.0
HEADER_MATCH = "match"
HEADER_MISMATCH = "mismatch"
HEADER_ABSENT = "absent"


def attempt_header_verdict(participant: Any, attempt_id: str) -> str:
    """Compare the one call attribute we set with this dispatch's attempt id.

    Reads that key and no other: the rest of the attributes can carry a phone
    number."""
    try:
        attributes = getattr(participant, "attributes", None)
        value = attributes.get(ATTEMPT_ATTRIBUTE) if attributes is not None else None
    except Exception:  # noqa: BLE001 — unreadable is absent
        value = None
    if not isinstance(value, str) or not value.strip():
        return HEADER_ABSENT
    return (HEADER_MATCH if value.strip().lower().replace("-", "") == attempt_id.lower().replace("-", "")
            else HEADER_MISMATCH)
