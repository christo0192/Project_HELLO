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

import functools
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


#: Added to the screening's prompt for a caller who opted out; never spoken.
NO_DIAL_POLICY_TEXT = (
    "\n\nNo call back (mandatory, this overrides the callback rule above):\n"
    "- This person is on our do-not-call list. Never offer, suggest, arrange or promise that anybody will call "
    "or ring them, now or later."
)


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


def repeat_question_text(first_name: str) -> str:
    """Once, when the reply to the closed question was neither a yes nor a no.
    Only with a name on record: without one the question is not repeated."""
    return f"Sorry, I just need to check I have the right person first. Am I speaking to {first_name}?"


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
    rf"Sorry, I just need to check I have the right person first\. Am I speaking to {_NAME}\?",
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
NAME_VARIANT = "variant"  # close to the name on record, so perhaps somebody else's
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
    "regarding about concerning because good morning afternoon evening free available fine still trying supposed good going getting done "
    "main mai home office outside alone ready tired sick married glad happy sure aware just also only currently now"
).split())
#: The word after a name that makes it somebody (or something) of the candidate's.
_AFTER_NAME = frozenset((
    "s phone number mobile line house home office father mother dad mom mum brother sister wife husband son "
    "daughter friend uncle aunt cousin colleague roommate manager boss assistant papa mummy bhai behen ka ki ke "
    "and or is"
).split())
_RELATIVE = (r"(?:father|mother|dad|mom|mum|brother|sister|wife|husband|son|daughter|uncle|aunt|cousin|friend|"
             r"roommate|flatmate|colleague|assistant|manager|secretary|boss|neighbou?r|fiancee?|partner|papa|mummy|pita|"
             r"maa|bhai|behen|bahan|pati|patni|dost|beta|beti|grandmother|grandfather|grandma|grandpa|niece|nephew|"
             r"didi|bhaiya|dadi|nani|chacha|chachi|mausi|aunty|auntie|bhabhi|bua|mami|amma|appa|mommy|daddy)s?")
_RELATIVE_WORD_RE = re.compile(_RELATIVE)
_LEAD_IN_RE = re.compile(r"(?:\bthis is|\bmy name is|\bmyself|\bi am|\bi'm|\bim|^it's|^its|^it is)\s+(?P<rest>.+)$")
_TRAILER_RE = re.compile(r"^(?P<name>[a-z']+(?: [a-z']+)?) (?:speaking|here|this side)$")
_HINDI_SELF_RE = re.compile(
    r"^(?:main |mai )?(?P<name>[a-z]+) (?:bol|baat kar) (?:raha|rahi|rahe) (?:hoon|hun|hu|hai|hain)$")
_ASKS_BACK_RE = re.compile(
    r"\b(?:who|whose|kaun|missed|called me|called from|call from|calls? from|got a call|received a call|"
    r"this number)\b")
#: Words that may ask for an exit (stop, later, bye): a person, not a pattern, reads those.
_EXIT_HINT_RE = re.compile(
    r"\b(?:stop|don't|dont|do not|never|remove|delete|block|unsubscribe|not|busy|later|driving|meeting|bye|"
    r"hang|cut|mat|band|nahi|nahin|interested|spam|harass\w*|police|complain\w*|legal|tomorrow|tonight|"
    r"quit|cease|no calls?|no more|enough|lose my|lose this|leave me|leave us|take me|off your|off the list|opt out|"
    r"get rid|bother\w*|disturb\w*|annoy\w*|irritat\w*|fed up|tired of|pareshan|tang|hatao|hata do)\b")
#: Plain orders to stop that the shared classifier does not know.
_NOT_JUST_NOW = (r"(?! (?:back|now|right now|today|tonight|tomorrow|after|before|between|until|till|when|while|if|in|on(?! this number)|"
                 r"at (?!this|my|all))\b)")
_THREAT_RE = re.compile(
    r"\bif you (?:people |guys |ever )*(?:call|ring|contact|phone) (?:(?:me|us|here|this number) )?(?:again|once more|one more time),? "
    r"(?:then )?(?:i'll|i will|i am going to|i'm going to) (?:complain|file|sue|report you|report this|go to the police|call the police|"
    r"take legal)\b", re.IGNORECASE)
_STOP_CALLS_RE = re.compile(
    r"(?<!you )(?<!they )(?<!who )\b(?:do not|don't|dont|never) (?:ever )?(?:call|phone|ring|contact|text|message) "
    rf"(?:(?:to )?(?:me|us|her|him|here|on this number|this number)|again|back)\b{_NOT_JUST_NOW}|"
    r"\b(?:do not|don't|dont) want (?:(?:any|more|these|such|your|further) )+(?:phone )?calls?\b(?! than)|"
    r"\b(?:do not|don't|dont) want (?:you|you people|you guys|anyone) (?:to (?:call|contact)|calling|contacting)\b|"
    r"\b(?:do not|don't|dont) want to be (?:called|contacted)\b|\bstop (?:ringing|phoning|contacting|texting|"
    r"messaging|bothering|disturbing|harassing)\b|\b(?:remove|take) (?:me|my name|my number|us) (?:from|off)\b|"
    r"\b(?:do not|don't|dont) (?:want|wish|like) to (?:get|receive|have) (?:(?:any|more|these|such|your|further) )*(?:phone )?calls?\b(?! than)|"
    r"\b(?:you|you people|you guys|your (?:team|people|company)) (?:to stop calling|not to (?:ever )?(?:call|phone|contact))\b"
    rf"(?: (?:me|us|here|this number|again))*{_NOT_JUST_NOW}|"
    r"\b(?:would|could|can|will) you (?:(?:please|kindly|just|people|guys) )*not (?:ever )?(?:call|contact|phone|ring) (?:me|us|here|this number)\b"
    rf"{_NOT_JUST_NOW}|"
    r"\b(?:call|calls|phone|fone) (?:mat|na) kiya (?:kar\w*|kijiye\w*)\b|"
    r"\bband (?:karo|kar do|kar dijiye|kijiye|karein) (?:[a-z]+ ){0,3}?(?:call|calls|calling|phone)\b|"
    r"\b(?:mera|hamara|ye|yeh|is|apni list se mera) number (?:(?:apni|apne|aapki|aapke|is|iss|us|list|database|system|record|records|"
    r"ki|ke|se|wahan|please|ko|ji) )*(?:hata\w*|delete|remove|nikal\w*|block) ?(?:do|dijiye|dijiyega|kar\w*|kijiye)?\b|"
    r"\bdon't you (?:(?:ever|dare|dare to) )*(?:call|phone|ring|contact) (?:me|us|here|this number)\b|"
    r"\bunsubscribe me\b|\bleave (?:me|us) alone\b|\b(?:do not|don't|dont) (?:disturb|bother) (?:me|us) "
    r"(?:again|anymore|any more|ever)\b|"
    r"^(?!.*\b(?:abhi|aaj|baad|subah|shaam|raat)\b).*\b(?:call|calls|phone|fone|contact) (?:mat|na) "
    r"(?:kar\w*|kijiye\w*|kijiyega)\b|"
    r"\b(?:call|calls|phone) (?:karna |kar na )?band (?:kar\w*|kijiye\w*)\b|"
    r"\bband (?:karo|kar do|kijiye) (?:ye |yeh |yah )?(?:call|calls|phone)\b|"
    r"\bblock (?:my|this) number\b|\bstop (?:these|your|such) calls\b|"
    r"(?:^|\bplease |\byou to )stop (?:the|all|all the) calls\b|"
    r"\b(?:mera|ye|yeh|is) number (?:hata\w*|block|delete|remove|nikal\w*)\b|"
    r"\bquit calling(?! from| about)\b|\blose (?:my|this) number\b|\b(?:delete|erase) (?:my|this) number\b|"
    r"\btake (?:my|this) number off\b|^(?:(?:please|no|yes|sorry|just) )*no more (?:phone )?calls(?: please| to me| from you)*$|"
    r"^(?:(?:please|no|yes|sorry|just) )*no calls(?: please)?$|"
    r"\bstop calling (?:me|us|here|this number|on this number)\b(?! names)|"
    rf"^ *not to (?:ever )?call (?:me|us|here|this number)\b{_NOT_JUST_NOW}|"
    r"^(?:(?:please|just|and|so|but|then|now|kindly|also) )*(?:remove|delete|erase) (?:my|this) (?:phone |mobile )?number\b|"
    r"^(?:(?:please|no|yes|sorry|just|and|but|so|then|okay|ok|look|listen|you|can|could|i said) )*(?:stop calling|don't (?:ever )?call|do not (?:ever )?call)"
    r"(?: (?:me|us|here|this number))?(?: (?:again|please|anymore|any more|ever))*$")
#: The same in Devanagari ("do not call", not "do not call now").
_STOP_CALLS_HINDI_RE = re.compile(
    "^(?!.*(?:\u0905\u092d\u0940|\u0906\u091c)).*(?:(?:\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928|\u095e\u094b\u0928) (?:\u092e\u0924|\u0928|\u0928\u093e) (?:\u0915\u0930|\u0915\u0940\u091c|\u0915\u093f\u092f\u093e \u0915)|"
    "(?:\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928|\u095e\u094b\u0928) \u0915\u0930\u0928\u093e \u092c\u0902\u0926 \u0915|\u0928\u0902\u092c\u0930 (?:\\S+ ){0,4}?\u0939\u091f\u093e)")
#: "Do not cut the call": the phone word in another sense.
_CUTS_THE_CALL_RE = re.compile("(?:\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928|\u095e\u094b\u0928) \u092e\u0924 \u0915\u093e\u091f\\S*")
#: Plain Hindi answers in Devanagari, as our readers spell them.
_DEVANAGARI = (("\u0928\u0939\u0940\u0902", "nahi"), ("\u0939\u093e\u0901", "haan"), ("\u0939\u093e\u0902", "haan"), ("\u091c\u0940", "ji"))
_WRONG_WORDS_RE = re.compile(r"\b(?:wrong|galat) (?:number|person)\b|\bgot the wrong\b", re.IGNORECASE)


#: What limits a "don't call me" to a time or to one phone.
_LIMIT = (
    r"(?:right now|now(?! (?:i|on|that|my|we)\b)|today|tonight|tomorrow|at the moment|at this (?:time|moment|hour)|"
    r"(?:after|before|between|at) (?!this|my|all|the end|today\b|now\b|tomorrow\b)\w+|before(?= *(?:[.,!?]|$))|at my (?:work|office|job)|during|until|till|while|when|yet|(?:so |this |that |too )?(?:early|late)|"
    r"in the (?:morning|afternoon|evening|night|middle)|this (?:morning|afternoon|evening|week)|for (?:now|today|some time)|"
    r"(?:this|the next|next|all) (?:week|weekend|month)|"
    r"on (?:my|the) (?:office|work|home|other|personal|old|company|landline|second)|on (?:weekends?|weekdays?|"
    r"(?:mon|tues|wednes|thurs|fri|satur|sun)days?))\b")
_DONT_CALL = (r"\b(?:(?:do not|don't|dont) (?:ever )?(?:call|ring|phone|contact)|stop calling(?! (?:me |us )?now\b)|(?:do not|don't|dont) want (?:any |a )?calls?)"
              r"(?: (?:me|us|here|this number|on this number))?")
#: "Don't call me, you know, right now": the words in between change nothing.
_BEFORE_LIMIT_RE = re.compile(
    rf"({_DONT_CALL})(?:[ ,]+(?:please|you know|i mean|yaar|na|okay|ok|sorry|like|actually|ji|sir|madam))+[ ,]+"
    rf"(?={_LIMIT})", re.IGNORECASE)
#: "Don't call me ma'am", "don't call me Priya, it's Priyanka": a name, not the phone.
#: "Don't call me now, I'm driving": this moment, not for good.
_NOT_FOR_GOOD_RE = re.compile(
    r"\b(?:do not|don't|dont) call me (?:(?:ma'?am|madam|sir|mister|miss|mrs|mr|auntie?|uncle|bro|boss|dear)\b|"
    r"(?!(?:again|please|anymore|ever|here|now|back|later)\b)[a-z]+[,.;]? (?=(?:it's|it is|my name|i'm|i am|call me) [a-z]+))|"
    r"\b(?:do not|don't|dont) call(?: me| us)?(?: please)?(?: (?:right now|now|today|tonight|at the moment|at this time))?"
    r"[,;]? (?=(?:i'm|i am|we're|we are) (?:\w+ )?(?:driving|busy|working|in (?:a|another|my|the)|at (?:work|office|the)|"
    r"travell?ing|sleeping)\b)|"
    r"\b(?:do not|don't|dont) call (?:me an? (?!second\b|third\b|hundred\b)|it\b|this (?!number|phone|line|again|any ?more|ever|please)[a-z])|"
    r"\b(?:did|have|has) (?:you|they|anyone|anybody|someone|somebody)(?: (?:guys|people|already|just|not|really))* "
    r"(?:removed?|deleted?|take|taken|block(?:ed)?|stop(?:ped)?)\b[^.!?]{0,80}\?|"
    r"\b(?:never|do not|don't|dont|not) stop (?:calling|phoning|ringing|contacting)(?: (?:me|us))?\b|"
    rf"(?:{_DONT_CALL}|\bstop calling) (?:again and again\b|and (?:tell|talk|say|explain|listen|speak)\b)|"
    rf"{_DONT_CALL} (?:again (?!now\b|right now\b)(?:please )?)?{_LIMIT}", re.IGNORECASE)
_FOR_GOOD_RE = re.compile(r"\b(?:again|ever|anymore|any more|never|stop)\b", re.IGNORECASE)


def without_a_passing_no(text: Any) -> str:
    """The reply without a "don't call me" that is about a name or this moment."""
    said = str(text or "").replace("\u2019", "'")
    whole = _NO_LIMIT_RE.sub(" ", said)
    before = _BEFORE_LIMIT_RE.sub(r"\1 ", whole)
    rest = _NOT_FOR_GOOD_RE.sub(" ", before)
    return said if rest == before == whole or _FOR_GOOD_RE.search(rest) else rest


#: Another time in the same turn as a "don't call me". The words alone then
#: decide no stop, because a false one blocks a number for good; the judge does.
_TIME_IN_TURN_RE = re.compile(
    r"[.,;] *(?:please |just )?call me\b(?! (?:again|any ?more|one more|once more))|"
    r"\b(?:i(?:'ll| will| shall) (?:call|ring|phone)(?! the police| police)|(?:other|another|different|new|dusre|doosre|second) (?:number|phone)|later|until|till|tak|baad (?:mein|me)|for now|for (?:the )?(?:(?:next|a few|a|an|one|two|three|four|five|six|half an|"
    r"some|\d+) )+(?:minutes?|mins?|hours?|days?|weeks?|months?|time)|in (?:an?|one|two|half an|\d+) (?:hours?|minutes?|mins?))\b|"
    "\u092c\u093e\u0926 \u092e\u0947\u0902|\u0905\u092d\u0940| \u0924\u0915", re.IGNORECASE)
#: The same beside a Hindi order, where the time stands in front of it.
_HINDI_ORDER_TIME_RE = re.compile(
    r"\b(?:abhi|aaj|kal|subah|shaam|raat|dopahar|din mein|hafte|office mein)\b[^.!?;,]{0,60}\b(?:call|phone|fone) (?:mat|na) |"
    "(?:\u0906\u091c|\u0915\u0932|\u0936\u093e\u092e|\u0938\u0941\u092c\u0939|\u0930\u093e\u0924)", re.IGNORECASE)


#: A time that is over, or every time there is: no limit to an order.
_NO_LIMIT_RE = re.compile(
    r"\b(?:(?:(?:not|neither|nor|or|and)(?: ever| even)? (?:now|today|tomorrow|later)[ ,]*(?:and |or |nor )?)+(?<=later)(?![\w'])|(?:now|today|tomorrow),? (?:or|and|nor) (?:not )?later\b|"
    r"not (?:now[ ,]+)?(?:and |or |nor )?(?:not )?later\b|(?:until|till|up to) (?:now|today)\b)", re.IGNORECASE)
_AN_ORDER_RE = re.compile(
    rf"{_DONT_CALL}|\b(?:stop|remove|delete|block|take me off|unsubscribe)\b|\b(?:mat|na|band) (?:kar|kij)|"
    "(?:\u092e\u0924|\u092c\u0902\u0926) \u0915", re.IGNORECASE)
_APPOINTS_RE = re.compile(
    r"\b(?:call\w*|ring|phone|try|talk|speak|free|busy|driving|meeting|class|work|working|office|back)\b|"
    "\u0915\u0949\u0932|\u092b\u094b\u0928|\u092c\u093e\u0924", re.IGNORECASE)


def time_in_the_same_turn(text: Any) -> bool:
    """"Don't call me later, now is fine", "don't call me for an hour".

    The time must belong to the order or to an appointment: "I was polite until
    now, but stop calling" names none."""
    said = _NO_LIMIT_RE.sub(" ", str(text or "").replace("\u2019", "'"))
    if _HINDI_ORDER_TIME_RE.search(said) is not None:
        return True
    if any(_TIME_IN_TURN_RE.search(part) and (
            _AN_ORDER_RE.search(part) or _APPOINTS_RE.search(part) or len(part.split()) <= 5)
           for part in re.split(r"(?=[.,!?;:])|\b(?:but|lekin)\b", said, flags=re.IGNORECASE)):
        return True
    if not any(takes_the_call_now(part) for part in _clauses(said)):
        return False
    # "Now is fine but stop calling me": the order is their last word.
    last = re.split(r"\b(?:but|lekin)\b", said, flags=re.IGNORECASE)[-1]
    if last != said:  # "after today" is for good
        last = re.sub(r"\b(?:after (?:today|now|tomorrow|this(?: call)?)|from (?:now on|now|today|tomorrow)(?: on)?)\b", " ", last, flags=re.IGNORECASE)
    return last == said or not nothing_but_the_order(last)


def _clauses(said: str) -> list[str]:
    return [part for part in re.split(r"[.,!?;:]|\b(?:but|lekin|par|because|and)\b", said, flags=re.IGNORECASE) if part.strip()]


def _order_after_now(said: str) -> bool:
    """"Okay now, and please remove my number": no yes to the screening."""
    clauses = _clauses(said)
    now = [at for at, part in enumerate(clauses) if len(clauses) > 1 and takes_the_call_now(part)]
    return bool(now) and any(
        asks_to_stop_calls(part) and not _TIME_IN_TURN_RE.search(part) for part in clauses[now[0] + 1:])


def without_wrong_number(text: Any) -> str:
    """The reply without its "wrong number", which hides a stop from the classifier."""
    said = re.sub(r"\b(call(?:ing)? )(?:this|the) wrong (?=number\b)", r"\1this ", str(text or ""), flags=re.IGNORECASE)
    return _WRONG_WORDS_RE.sub(" ", said)


# \u2500\u2500 "don't delete my number": the opposite of a stop \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
#
# A "not" that belongs to a removing verb asks us to keep them. Only an order
# to us counts: "why don't you delete it" is an order to delete, "you don't
# remove it" a complaint, and "do not call me and remove my number" has its
# "not" at the call.

_THEIR_DETAILS = (
    r"(?:me|us|it|(?:my|our|this|the|that) (?:(?:phone|mobile|contact|own) )?(?:number|name|details?|contact|data|record|calls?|interview|screening|application|profile))")
_FROM_A_LIST = r"(?: (?:off|out of|from|on|in|to|as)(?: (?:your|the|this|that|any|a))?(?: [\w']+){0,3}? (?:list|lists|database|records?|system|registry|register))?"
_REMOVING = (
    rf"(?:(?:deleted?|removed?|erased?|block(?:ed)?|cancel(?:led)?|lose|lost|drop|clear|unsubscribed?)(?: {_THEIR_DETAILS})?{_FROM_A_LIST}"
    rf"|take (?:{_THEIR_DETAILS} (?:off|out)|(?:off|out) {_THEIR_DETAILS})(?: of)?(?: (?:your|the|this|that|any)(?: [\w']+){{0,3}}? (?:list|lists|database|records?|system|registry|register))?"
    r"|stop(?:ped)? (?:(?:calling|phoning|ringing|contacting|messaging|texting)(?: (?:me|us))?|(?:(?:the|these|your|my|all) )?(?:phone )?calls)"
    rf"|(?:put|add|mark|register|place) {_THEIR_DETAILS}(?: (?:on|in|to|as|into))?(?: (?:your|the|a|any))?(?: \w+)?"
    r" (?:do[- ]not[- ](?:call|contact|disturb)|don't[- ]call|dnd|dnc|no[- ]call)(?: (?:list|registry|register))?)")
_KEEP_ME_RE = re.compile(
    r"(?P<lead>^ *|[.,!?;:\u0964\u2026-] *|\b(?:and|but|so|because|also|please|kindly|just|no|yes|yeah|yep|haan|okay|ok|sir|madam|ma'am|hello|hi|hey|"
    r"sorry|listen|look|wait|oh|actually|well|again|then|now|bye|thanks|thank you) |\b(?=(?:i|we|i'm|we're|hopefully) ))"
    r"(?:(?:do not|don't|dont|never|(?:there is |there's )?no need to|don't you|dont you|(?:you )?(?:should not|shouldn't|must not|mustn't)|"
    r"(?:i|we) (?:do not|don't|dont|never) want (?:you|your people|your team|anyone|anybody|them) to|"
    r"(?:(?:i|we) )?(?:(?:really|just|only|do) )?(?:hope|hopefully|wish|pray|make sure|ensure|see to it|request)(?: that)? (?:you|your people|your team|they|nobody|no one) "
    r"(?:(?:will not|won't|wont|would not|wouldn't|do not|don't|dont|did not|didn't|have not|haven't|never|will never)|(?<=nobody )(?:will|would)|(?<=no one )(?:will|would))|"
    r"(?:(?:i|we) (?:am |was |were |are |got )?|i'm |we're )(?:worried|afraid|scared|fear|feared)(?: that)? (?:you|your people|they|someone|somebody)"
    r"(?: (?:would|will|might|may|had|have|could))?|"
    r"(?:do not|don't|dont) tell me(?: that)? (?:you|your people|they)(?:'ve| have| had)?)"
    r"(?: (?:ever|just|please|kindly))?"
    r"|(?:i|we) (?:never|did not|didn't|didnt|have not|haven't|have never|never have) (?:say|said|ask|asked|tell|told|want|wanted|mean|meant)"
    rf"(?: (?:you|them|anyone|anybody|your people))?(?: to)?) {_REMOVING}(?: (?:please|again|sir|madam|now|at all|ok|okay))*(?![\w'])(?P<asks> *\?)?",
    re.IGNORECASE)
_HINDI_KEEP_ME_RE = re.compile(
    r"\b(?:(?:mera|mere|meri|hamara|yeh|ye|is|mujhe) )?(?:(?:phone )?(?:number|nambar|naam|name|details|call|phone|calls)(?: (?:ko|karna|list se|se))* )?"
    r"(?:(?:delete|block|band|bandh|remove|cancel|hatana|unsubscribe)(?: (?:karna|kar))? (?:mat|na) (?:karo|karna|kijiye|kijiyega|kariye|kariyega|karein|kare|kar dena|dena|do)"
    r"|(?:mat|na) (?:hatao|hatana|hataiye|hataiyega|hatayein|mitao|mitana|(?:delete|block|band|remove|cancel) (?:karo|karna|kijiye|kijiyega|kariye|karein)))\b"
    "|(?<![^\\s.,!?;:\u0964])(?:(?:\u092e\u0947\u0930\u093e|\u092e\u0947\u0930\u0947|\u092e\u0947\u0930\u0940|\u0939\u092e\u093e\u0930\u093e|\u092f\u0939|\u092f\u0947|\u092e\u0941\u091d\u0947) )?(?:(?:\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930|\u0928\u093e\u092e|\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928)(?: (?:\u0915\u094b|\u0915\u0930\u0928\u093e|\u0932\u093f\u0938\u094d\u091f \u0938\u0947|\u0938\u0947))* )?"
    "(?:(?:\u0921\u093f\u0932\u0940\u091f|\u092c\u094d\u0932\u0949\u0915|\u092c\u0902\u0926|\u092c\u0928\u094d\u0926|\u0930\u093f\u092e\u0942\u0935|\u0915\u0948\u0902\u0938\u093f\u0932)(?: (?:\u0915\u0930\u0928\u093e|\u0915\u0930))? (?:\u092e\u0924|\u0928\u093e|\u0928) (?:\u0915\u0930\u094b|\u0915\u0930\u0928\u093e|\u0915\u0940\u091c\u093f\u090f|\u0915\u0940\u091c\u093f\u092f\u0947|\u0915\u0940\u091c\u093f\u090f\u0917\u093e|\u0915\u0930\u093f\u090f|\u0915\u0930\u093f\u090f\u0917\u093e|\u0915\u0930\u0947\u0902|\u0915\u0930 \u0926\u0947\u0928\u093e)"
    "|(?:\u092e\u0924|\u0928\u093e|\u0928) (?:\u0939\u091f\u093e\u0913|\u0939\u091f\u093e\u0928\u093e|\u0939\u091f\u093e\u0907\u090f|\u0939\u091f\u093e\u0907\u092f\u0947|\u0939\u091f\u093e\u0907\u090f\u0917\u093e|\u0939\u091f\u093e\u090f\u0902|\u092e\u093f\u091f\u093e\u0913|\u092e\u093f\u091f\u093e\u0928\u093e|(?:\u0921\u093f\u0932\u0940\u091f|\u092c\u094d\u0932\u0949\u0915|\u092c\u0902\u0926|\u092c\u0928\u094d\u0926) (?:\u0915\u0930\u094b|\u0915\u0930\u0928\u093e|\u0915\u0940\u091c\u093f\u090f|\u0915\u0940\u091c\u093f\u092f\u0947|\u0915\u0930\u0947\u0902)))(?![^\\s.,!?;:\u0964])",
    re.IGNORECASE)
#: "I hope you have not deleted it", "you haven't deleted it, have you".
_HINDI_FEAR_RE = re.compile(
    r"\b(?:(?:umeed|umid|ummeed|ummid|asha) hai(?: ki)?|kahin)(?: (?!call\b|phone\b)\w+){0,5}? "
    r"(?:(?:delete|hata|block|remove|mita)(?: (?:to|hi|kar)){0,2} (?:nahi|nahin|na)|(?:nahi|nahin|na) (?:delete|hataya|hatayi|block|remove|mitaya))\b"
    r"(?: (?:kiya|kar|karoge|karenge|diya|di|doge|denge|hoga|hai|ho))*"
    "|(?:(?:\u0909\u092e\u094d\u092e\u0940\u0926|\u0909\u092e\u0940\u0926|\u0906\u0936\u093e) \u0939\u0948(?: \u0915\u093f)?|\u0915\u0939\u0940\u0902)(?: (?!\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928)[^\\s.,!?;:]+){0,5}? "
    "(?:(?:\u0921\u093f\u0932\u0940\u091f|\u0939\u091f\u093e|\u092c\u094d\u0932\u0949\u0915|\u0930\u093f\u092e\u0942\u0935|\u092e\u093f\u091f\u093e)(?: (?:\u0924\u094b|\u0939\u0940|\u0915\u0930)){0,2} (?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940|\u0928\u093e|\u0928)|(?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940) (?:\u0921\u093f\u0932\u0940\u091f|\u0939\u091f\u093e\u092f\u093e|\u092c\u094d\u0932\u0949\u0915|\u0930\u093f\u092e\u0942\u0935|\u092e\u093f\u091f\u093e\u092f\u093e))"
    "(?: (?:\u0915\u093f\u092f\u093e|\u0915\u0930|\u0915\u0930\u094b\u0917\u0947|\u0915\u0930\u0947\u0902\u0917\u0947|\u0926\u093f\u092f\u093e|\u0926\u094b\u0917\u0947|\u0926\u0947\u0902\u0917\u0947|\u0939\u094b\u0917\u093e|\u0939\u0948|\u0939\u094b))*(?![^\\s.,!?;:\u0964])", re.IGNORECASE)
_ONLY_LEADS_RE = re.compile(
    r"[\s.,!?;:\u0964\u2026\"-]*(?:(?:and|but|so|also|please|kindly|just|okay|ok|sir|madam|ma'am|ji|hello|hi|hey|thanks|thank you|\u091c\u0940|\u092a\u094d\u0932\u0940\u091c\u093c|\u092a\u094d\u0932\u0940\u091c)[\s.,!?;:\u0964\u2026\"-]+)*", re.IGNORECASE)


_ASKED_OF_US = rf"(?:{_REMOVING}|(?:to )?(?:be|get|being) (?:removed|deleted|erased|blocked|cancelled|canceled|unsubscribed|taken (?:off|out)|put on)(?: (?:from|off|on|of|out of))?(?: (?:your|the|this|that|any|a))?(?:(?: [\w'-]+){{0,3}}? (?:list|lists|database|records?|system|registry))?)"
#: "I need this job don't delete my number": no pause before the "don't".
_CAUSE_THEN_KEEP_RE = re.compile(
    r"(?P<why>(?:^ *|[.,!?;:\u0964] *|\b(?:and|but|because|since|as) )(?:please )?(?:sir |madam )?(?:i|i'm|we|we're|my|this|it's|it|the|job|still)"
    r"(?: (?!(?:why|told|said|asked|if|when|they|people|do|don't|dont|not|never|stop|call|calls|calling|hate|sick|tired)\b)[\w']+){1,12}?)(?<! you)(?<! you guys)(?<! you just)(?<! you still)(?<! you also)(?<! you even)(?<! still)"
    rf" (?:please )?(?:do not|don't|dont)(?: (?:ever|please|just))? {_REMOVING}(?![\w'])", re.IGNORECASE)
#: "who said I want to be removed", "when did I ask you to delete it".
_WHO_SAID_SO_RE = re.compile(
    r"\b(?:who (?:said|says|told|asked|has told|has asked)(?: (?:you|them))?|(?:when|where|why) (?:did|would|should|have|had) i(?: ever)? (?:say|said|ask|asked|tell|told|want|request|requested)(?: (?:you|them))?|"
    r"(?:i|we) (?:never|did not|didn't|didnt|have not|haven't|have never|never have)(?: ever)? (?:say|said|ask|asked|tell|told|want|wanted|mean|meant|request|requested)(?: (?:you|them|anyone|anybody|your people))?|"
    r"(?:i|we)(?: am| are|'m|'re) not (?:saying|asking|telling|requesting|wanting)(?: (?:you|them|your people))?(?!.{0,120}\b(?:i'm|i am) (?:telling|ordering|warning)\b))"
    rf"(?: that)?(?: (?:you|they) (?:should|must|can|could|have to|need to|ought to))?(?: (?:i|we) (?:want|wanted|asked|told|said)(?: (?:you|them))?)?(?: for)?(?: to)? {_ASKED_OF_US}(?![\w'])(?: *\?)?", re.IGNORECASE)
_HINDI_ITEMS = r"(?:aap|aapne|aap ne|aap logo ne|aap logon ne|tum|tumne|tum ne|usne|unhone|mera|meri|mere|mujhe|hamara|phone|number|nambar|naam|name|details|call|calls|calling|list se|ko|karna|yeh|ye|is|ise|isko|phir|to|sir|ji)"
_DEVANAGARI_ITEMS = "(?:\u0906\u092a|\u0906\u092a\u0928\u0947|\u0906\u092a \u0928\u0947|\u0906\u092a \u0932\u094b\u0917\u094b\u0902 \u0928\u0947|\u0924\u0941\u092e\u0928\u0947|\u0909\u0938\u0928\u0947|\u0909\u0928\u094d\u0939\u094b\u0902\u0928\u0947|\u092e\u0947\u0930\u093e|\u092e\u0947\u0930\u0940|\u092e\u0947\u0930\u0947|\u092e\u0941\u091d\u0947|\u0939\u092e\u093e\u0930\u093e|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928|\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930|\u0928\u093e\u092e|\u0915\u0949\u0932|\u0932\u093f\u0938\u094d\u091f \u0938\u0947|\u0915\u094b|\u0915\u0930\u0928\u093e|\u092f\u0939|\u092f\u0947|\u0907\u0938\u0947|\u0907\u0938\u0915\u094b|\u092b\u093f\u0930|\u0924\u094b|\u0938\u0930|\u091c\u0940)"
_HINDI_REMOVE = (
    r"(?:(?:delete|block|band|bandh|remove|cancel|unsubscribe) (?:karo|kar do|karna|karne|kar dena|kijiye|kar dijiye|karein|kariye|karwana|karwane|karvane)|hatao|hata do|hatana|hatane|hataiye|hata dena|hata dijiye|hatwana|hatwane|mitao|mita do|mitane)(?: (?:ko|ke liye|hai|tha|chahiye))*")
_DEVANAGARI_REMOVE = (
    "(?:(?:\u0921\u093f\u0932\u0940\u091f|\u092c\u094d\u0932\u0949\u0915|\u092c\u0902\u0926|\u092c\u0928\u094d\u0926|\u0930\u093f\u092e\u0942\u0935|\u0915\u0948\u0902\u0938\u093f\u0932) (?:\u0915\u0930\u094b|\u0915\u0930 \u0926\u094b|\u0915\u0930\u0928\u093e|\u0915\u0930\u0928\u0947|\u0915\u0930 \u0926\u0947\u0928\u093e|\u0915\u0940\u091c\u093f\u090f|\u0915\u0940\u091c\u093f\u092f\u0947|\u0915\u0930 \u0926\u0940\u091c\u093f\u090f|\u0915\u0930\u0947\u0902|\u0915\u0930\u093f\u090f|\u0915\u0930\u0935\u093e\u0928\u093e|\u0915\u0930\u0935\u093e\u0928\u0947)|\u0939\u091f\u093e\u0913|\u0939\u091f\u093e \u0926\u094b|\u0939\u091f\u093e\u0928\u093e|\u0939\u091f\u093e\u0928\u0947|\u0939\u091f\u093e\u0907\u090f|\u0939\u091f\u093e\u0907\u092f\u0947|\u0939\u091f\u093e \u0926\u0947\u0928\u093e|\u0939\u091f\u093e \u0926\u0940\u091c\u093f\u090f|\u0939\u091f\u0935\u093e\u0928\u0947|\u092e\u093f\u091f\u093e\u0913|\u092e\u093f\u091f\u093e \u0926\u094b|\u092e\u093f\u091f\u093e\u0928\u0947)(?: (?:\u0915\u094b|\u0915\u0947 \u0932\u093f\u090f|\u0939\u0948|\u0925\u093e|\u091a\u093e\u0939\u093f\u090f))*")
_HINDI_REMOVED = (
    r"(?:(?:delete|block|band|bandh|remove|cancel|unsubscribe) (?:kiya|kar diya|kar di|kar diye|kar rakha|ho gaya|ho gayi|karwaya|karvaya|hua)|hataya|hatayi|hata diya|hata di|hat gaya|mitaya|mita diya)(?: (?:hai|tha|gaya))*")
_DEVANAGARI_REMOVED = (
    "(?:(?:\u0921\u093f\u0932\u0940\u091f|\u092c\u094d\u0932\u0949\u0915|\u092c\u0902\u0926|\u092c\u0928\u094d\u0926|\u0930\u093f\u092e\u0942\u0935|\u0915\u0948\u0902\u0938\u093f\u0932) (?:\u0915\u093f\u092f\u093e|\u0915\u0930 \u0926\u093f\u092f\u093e|\u0915\u0930 \u0926\u0940|\u0915\u0930 \u0926\u093f\u090f|\u0915\u0930 \u0930\u0916\u093e|\u0939\u094b \u0917\u092f\u093e|\u0939\u094b \u0917\u0908|\u0915\u0930\u0935\u093e\u092f\u093e|\u0939\u0941\u0906)|\u0939\u091f\u093e\u092f\u093e|\u0939\u091f\u093e\u0908|\u0939\u091f\u093e \u0926\u093f\u092f\u093e|\u0939\u091f\u093e \u0926\u0940|\u0939\u091f \u0917\u092f\u093e|\u092e\u093f\u091f\u093e\u092f\u093e|\u092e\u093f\u091f\u093e \u0926\u093f\u092f\u093e)(?: (?:\u0939\u0948|\u0925\u093e|\u0917\u092f\u093e))*")
#: "maine kabhi nahi bola ki number delete karo", "kisne bola delete karne ko".
#: "Maine kab se bola" (for how long have I been telling you) is a complaint.
_HINDI_NEVER_SAID_RE = re.compile(
    r"\b(?:(?:maine|mene|main ne|mai ne|humne|hum ne) (?:(?:aapko|aapse|aap ko|aap se|to|toh|kisi ko|kisi se|aisa) )*(?:(?:kabhi|kab) (?!se\b)(?:(?:aapko|aapse|to|aisa) )*)?(?:(?:nahi|nahin|nai|na) )?"
    r"(?:bola|boli|kaha|kahi|kha|manga|maanga)|(?:main|mai|mein|hum) (?:(?:ye|yeh|aisa|aapko|aapse|to) )*(?:nahi|nahin|nai) (?:(?:ye|yeh|aisa) )?(?:bol|keh|kah) (?:raha|rahi|rahe)(?: (?:hoon|hun|hu|hain))?|(?:kisne|kis ne) (?:(?:aapko|aapse|aap ko|aap se) )?(?:bola|kaha|kha))(?: (?:hai|tha|ki|ke|aapko|aapse|aap ko))*"
    rf" (?:{_HINDI_ITEMS} ){{0,8}}{_HINDI_REMOVE}(?![\w'])"
    rf"|\b(?:{_HINDI_ITEMS} ){{0,8}}{_HINDI_REMOVE} (?:(?:maine|mene|humne) )?(?:(?:kabhi|kab) (?!se\b))?(?:(?:maine|mene|humne) )?(?:nahi |nahin |kisne |kis ne )?(?:bola|kaha|kha)\b"
    "|(?<![\\u0900-\\u097f])(?:(?:\u092e\u0948\u0902\u0928\u0947|\u092e\u0948\u0928\u0947|\u0939\u092e\u0928\u0947) (?:(?:\u0906\u092a\u0915\u094b|\u0906\u092a\u0938\u0947|\u0924\u094b|\u0915\u093f\u0938\u0940 \u0915\u094b|\u0910\u0938\u093e) )*(?:(?:\u0915\u092d\u0940|\u0915\u092c) (?!\u0938\u0947(?: |$))(?:(?:\u0906\u092a\u0915\u094b|\u0906\u092a\u0938\u0947|\u0924\u094b) )*)?(?:(?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940) )?(?:\u092c\u094b\u0932\u093e|\u092c\u094b\u0932\u0940|\u0915\u0939\u093e)|(?:\u092e\u0948\u0902|\u092e\u0948|\u0939\u092e) (?:(?:\u092f\u0939|\u092f\u0947|\u0910\u0938\u093e|\u0906\u092a\u0915\u094b|\u0906\u092a\u0938\u0947|\u0924\u094b) )*(?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940) (?:(?:\u092f\u0939|\u092f\u0947|\u0910\u0938\u093e) )?(?:\u092c\u094b\u0932|\u0915\u0939) (?:\u0930\u0939\u093e|\u0930\u0939\u0940|\u0930\u0939\u0947)(?: (?:\u0939\u0942\u0902|\u0939\u0942\u0901|\u0939\u0941|\u0939\u0948\u0902))?|\u0915\u093f\u0938\u0928\u0947 (?:(?:\u0906\u092a\u0915\u094b|\u0906\u092a\u0938\u0947) )?(?:\u092c\u094b\u0932\u093e|\u0915\u0939\u093e))(?: (?:\u0939\u0948|\u0925\u093e|\u0915\u093f|\u0915\u0940|\u0915\u0947|\u0906\u092a\u0915\u094b|\u0906\u092a\u0938\u0947))*"
    f" (?:{_DEVANAGARI_ITEMS} ){{0,8}}{_DEVANAGARI_REMOVE}(?![\\u0900-\\u0963])"
    f"|(?<![\\u0900-\\u097f])(?:{_DEVANAGARI_ITEMS} ){{0,8}}{_DEVANAGARI_REMOVE} (?:(?:\u092e\u0948\u0902\u0928\u0947|\u092e\u0948\u0928\u0947|\u0939\u092e\u0928\u0947) )?(?:(?:\u0915\u092d\u0940|\u0915\u092c) (?!\u0938\u0947(?: |$)))?(?:(?:\u092e\u0948\u0902\u0928\u0947|\u092e\u0948\u0928\u0947|\u0939\u092e\u0928\u0947) )?(?:\u0928\u0939\u0940\u0902 |\u0928\u0939\u0940 |\u0915\u093f\u0938\u0928\u0947 )?(?:\u092c\u094b\u0932\u093e|\u0915\u0939\u093e)(?![\\u0900-\\u0963])", re.IGNORECASE)
#: The same, checked for a real "not", "when" or "who" in it.
_DENIES_RE = re.compile(r"\b(?:nahi|nahin|nai|na|kab|kabhi|kisne|kis ne)\b|(?<![\u0900-\u097f])(?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940|\u0915\u092c|\u0915\u092d\u0940|\u0915\u093f\u0938\u0928\u0947)(?![\u0900-\u0963])", re.IGNORECASE)
#: "did you delete my number?", "why have you blocked me", "is my number deleted?".
#: Only the past: "why don't you", "can you", "will you" ask us to do it.
_ASKS_IF_REMOVED_RE = re.compile(
    r"(?:\b(?:(?:why|when|how|where) )?(?:did|have|had|has) (?:you|you people|you guys|your people|your team|your company|they|someone|somebody|anyone|anybody)(?: (?:just|already|really|actually|also))?"
    r"|\bwho(?: has| have| had)?(?: just)?)"
    rf" {_REMOVING}(?![\w'])(?: *\?)?"
    r"|\b(?:(?:why|when|how) )?(?:is|was|has|are|am|were|have) (?:i|we|my (?:(?:phone|mobile|contact) )?(?:number|name|details?|contact|profile|application|calls?|interview|screening))(?: (?:been|being|already|now|still|also|just|got))*"
    r" (?:removed|deleted|erased|blocked|cancelled|canceled|unsubscribed|dropped|stopped|taken off|put on)(?: (?:from|off|on|by|in))?(?:(?: (?:your|the|this|that|any|a|you))?(?: [\w'-]+){0,3}? (?:list|lists|database|records?|system|registry|side|end))?(?: by you)?(?![\w'])(?: *\?)?"
    rf"|\bkya (?:{_HINDI_ITEMS} ){{0,8}}{_HINDI_REMOVED}(?![\w'])(?: *\?)?"
    rf"|\b(?:{_HINDI_ITEMS} ){{0,8}}(?:kyun|kyu|kyon|kyo|kyoon|kisne|kis ne|kab|kaise) (?:{_HINDI_ITEMS} ){{0,8}}{_HINDI_REMOVED}(?![\w'])(?: *\?)?"
    rf"|(?<!\bnahi )(?<!\bnahin )(?<!\bnai )\b(?:{_HINDI_ITEMS} ){{0,8}}{_HINDI_REMOVED}(?: kya\b(?: *\?)?| *\?)"
    f"|(?<![\\u0900-\\u097f])\u0915\u094d\u092f\u093e (?:{_DEVANAGARI_ITEMS} ){{0,8}}{_DEVANAGARI_REMOVED}(?![\\u0900-\\u0963])(?: *\\?)?"
    f"|(?<![\\u0900-\\u097f])(?:{_DEVANAGARI_ITEMS} ){{0,8}}(?:\u0915\u094d\u092f\u094b\u0902|\u0915\u094d\u092f\u0942\u0902|\u0915\u094d\u092f\u0942\u0901|\u0915\u093f\u0938\u0928\u0947|\u0915\u092c|\u0915\u0948\u0938\u0947) (?:{_DEVANAGARI_ITEMS} ){{0,8}}{_DEVANAGARI_REMOVED}(?![\\u0900-\\u0963])(?: *\\?)?"
    f"|(?<!\u0928\u0939\u0940\u0902 )(?<!\u0928\u0939\u0940 )(?<![\\u0900-\\u097f])(?:{_DEVANAGARI_ITEMS} ){{0,8}}{_DEVANAGARI_REMOVED}(?: \u0915\u094d\u092f\u093e(?![\\u0900-\\u0963])(?: *\\?)?| *\\?)", re.IGNORECASE)
#: Words beside such a question that make it a reminder: then it stays as said.
_REMINDS_US_RE = re.compile(
    r"\b(?:(?:delete|remove|erase|block|cancel) (?:it|me|that|this|them|now)|take (?:it|me) off|or not|yet|finally|if not|do it|do that|do so|please do|told|asked|requested|like i|as i|ya nahi|ya nahin|ki nahi|nahi to|nahi toh|abhi tak|kar do|karo|kijiye|kar dijiye|bola tha|kaha tha)\b|"
    "(?<![\\u0900-\\u097f])(?:\u092f\u093e \u0928\u0939\u0940\u0902|\u0915\u093f \u0928\u0939\u0940\u0902|\u0928\u0939\u0940\u0902 \u0924\u094b|\u0905\u092d\u0940 \u0924\u0915|\u0915\u0930 \u0926\u094b|\u0915\u0930\u094b|\u0915\u0940\u091c\u093f\u090f|\u0915\u0930 \u0926\u0940\u091c\u093f\u090f|\u092c\u094b\u0932\u093e \u0925\u093e|\u0915\u0939\u093e \u0925\u093e)(?![\\u0900-\\u0963])", re.IGNORECASE)


#: "Take me off speaker", "you put me on hold, take me off": about this call.
#: "Take me off the call list" is about our list.
_ON_THE_PHONE = r"(?:(?:loud ?)?speaker(?: ?phone)?|hold|mute|bluetooth|video|camera|(?:head|ear|hand)(?:set|phones?|free)|conference|line|phone|call)"
#: "... and off your list" lives on the same "take me": then nothing is removed.
_AND_OFF_THE_LIST = (
    r"(?!\W+(?:(?:and|or|also|then|now|please)\W+){0,4}(?:my (?:name|number) )?(?:(?:off|from)(?: of)? (?:your|the|this|that|all|any|every) (?:\w+ ){0,3}?"
    r"(?:lists?|databases?|records?|systems?|registry|register|calls|calling|contacts?|directory)|your (?:\w+ )?(?:lists?|database))\b)")
_OFF_THE_SPEAKER_RE = re.compile(
    rf"\btake (?:me|us|it|this|(?:the|my|this) (?:call|phone)) off(?: of)?(?: (?:the|this|that|your(?= (?:loud ?)?(?:speaker|hold|mute|video|camera|bluetooth|headset))))? {_ON_THE_PHONE}\b"
    r"(?! (?:[\w']+ ){0,2}?(?:lists?|databases?|records?|systems?|registry|register|calls|calling|numbers?|book|directory|contacts?|sheet|schedule|queue|roster|logs?|campaign|rotation)\b)"
    rf"{_AND_OFF_THE_LIST}|"
    r"\bon (?:hold|mute|(?:loud ?)?speaker)\b.{0,30}?\btake (?:me|us|it) off\b(?= *(?:$|[.,!?;:]|(?:please|now|and|i|sir|madam)\b))", re.IGNORECASE)
#: "Number hatao mat": the "not" behind the verb. "Hata do na" is an order, and
#: in "number hatao mat call karo" the "mat" belongs to the call.
_ENDS_THE_CLAUSE = (
    r"(?= *(?:(?:yaar|yar|na|naa|ji|boss|man|bro|only|also|bhai|bhaiya|sir|madam|ma'am|please|plz|abhi|ok|okay|haan|theek hai|"
    r"\u092f\u093e\u0930|\u0928\u093e|\u091c\u0940|\u092d\u093e\u0908|\u0938\u0930|\u092e\u0948\u0921\u092e|\u092a\u094d\u0932\u0940\u091c\u093c?|\u0905\u092d\u0940) *){0,3}(?:[.,!?;:\u0964]|$))")
_HINDI_NOT_LAST_RE = re.compile(
    rf"\b(?:{_HINDI_ITEMS} ){{0,8}}{_HINDI_REMOVE} mat\b{_ENDS_THE_CLAUSE}|"
    f"(?<![\\u0900-\\u097f])(?:{_DEVANAGARI_ITEMS} ){{0,8}}{_DEVANAGARI_REMOVE} \u092e\u0924{_ENDS_THE_CLAUSE}", re.IGNORECASE)


#: "Number nahi hatana", "number delete karna nahi hai": every verb form with a
#: "mat" or a "nahi" on either side. "Nahi hataya", "hatao nahi to" are complaints.
_KAR_FORMS = r"(?:kar(?:na|ni|o|iye|iyega|ein|en|e)|kij(?:iye|iyega|iega)|kar (?:dena|do|dijiye|dijiyega))"
_HATA_FORMS = (r"(?:hat(?:ana|ani|ao|aiye|aiyega|aye|aaye|ayein|ayen|aaein|wana)|hata (?:dena|do|dijiye|dijiyega)|mit(?:ana|ao|aiye|aiyega|ayein)|"
               r"nika+l(?:na|ni|o|iye|iyega|ein|en))")
_REMOVE_WORD = r"(?:delete|remove|block|cancel|unsubscribe|erase|band|bandh)"
_KAR_FORMS_HINDI = "(?:\u0915\u0930\u0928\u093e|\u0915\u0930\u0928\u0940|\u0915\u0930\u094b|\u0915\u0930\u093f\u090f|\u0915\u0930\u093f\u092f\u0947|\u0915\u0930\u093f\u090f\u0917\u093e|\u0915\u0930\u0947\u0902|\u0915\u0930\u0947|\u0915\u0940\u091c\u093f\u090f|\u0915\u0940\u091c\u093f\u092f\u0947|\u0915\u0940\u091c\u093f\u090f\u0917\u093e|\u0915\u0930 \u0926\u0947\u0928\u093e|\u0915\u0930 \u0926\u094b|\u0915\u0930 \u0926\u0940\u091c\u093f\u090f)"
_HATA_FORMS_HINDI = "(?:\u0939\u091f\u093e\u0928\u093e|\u0939\u091f\u093e\u0928\u0940|\u0939\u091f\u093e\u0913|\u0939\u091f\u093e\u0907\u090f|\u0939\u091f\u093e\u0907\u092f\u0947|\u0939\u091f\u093e\u0907\u090f\u0917\u093e|\u0939\u091f\u093e\u090f\u0902|\u0939\u091f\u093e\u090f\u0901|\u0939\u091f\u093e\u092f\u0947|\u0939\u091f\u093e \u0926\u0947\u0928\u093e|\u0939\u091f\u093e \u0926\u094b|\u0939\u091f\u093e \u0926\u0940\u091c\u093f\u090f|\u092e\u093f\u091f\u093e\u0928\u093e|\u092e\u093f\u091f\u093e\u0913|\u092e\u093f\u091f\u093e\u0907\u090f|\u0928\u093f\u0915\u093e\u0932\u0928\u093e|\u0928\u093f\u0915\u093e\u0932\u094b|\u0928\u093f\u0915\u093e\u0932\u093f\u090f|\u0928\u093f\u0915\u093e\u0932\u093f\u092f\u0947|\u0928\u093f\u0915\u093e\u0932\u093f\u090f\u0917\u093e|\u0928\u093f\u0915\u093e\u0932\u0947\u0902)"
_REMOVE_WORD_HINDI = "(?:\u0921\u093f\u0932\u0940\u091f|\u0930\u093f\u092e\u0942\u0935|\u092c\u094d\u0932\u0949\u0915|\u0915\u0948\u0902\u0938\u093f\u0932|\u092c\u0902\u0926|\u092c\u0928\u094d\u0926)"
_HINDI_NOT_TO_REMOVE_RE = re.compile(
    rf"\b(?:{_HINDI_ITEMS} ){{0,8}}(?:{_REMOVE_WORD} (?:mat|nahi|nahin|na) {_KAR_FORMS}|(?:mat|nahi|nahin|na) (?:{_HATA_FORMS}|{_REMOVE_WORD} {_KAR_FORMS}))"
    r"\b(?: hai\b)?(?! (?:to|toh|chah\w*|bhool\w*)\b)|"
    rf"\b(?:{_HINDI_ITEMS} ){{0,8}}(?:{_HATA_FORMS}|{_REMOVE_WORD} {_KAR_FORMS}) (?:mat|nahi|nahin)\b(?: (?:hai|chahiye)\b)?{_ENDS_THE_CLAUSE}|"
    f"(?<![\\u0900-\\u097f])(?:{_DEVANAGARI_ITEMS} ){{0,8}}(?:{_REMOVE_WORD_HINDI} (?:\u092e\u0924|\u0928\u0939\u0940\u0902|\u0928\u0939\u0940|\u0928\u093e|\u0928) {_KAR_FORMS_HINDI}|(?:\u092e\u0924|\u0928\u0939\u0940\u0902|\u0928\u0939\u0940|\u0928\u093e|\u0928) (?:{_HATA_FORMS_HINDI}|{_REMOVE_WORD_HINDI} {_KAR_FORMS_HINDI}))"
    f"(?: \u0939\u0948)?(?![\\u0900-\\u0963])(?! (?:\u0924\u094b|\u091a\u093e\u0939|\u092d\u0942\u0932))|"
    f"(?<![\\u0900-\\u097f])(?:{_DEVANAGARI_ITEMS} ){{0,8}}(?:{_HATA_FORMS_HINDI}|{_REMOVE_WORD_HINDI} {_KAR_FORMS_HINDI}) (?:\u092e\u0924|\u0928\u0939\u0940\u0902|\u0928\u0939\u0940)(?: (?:\u0939\u0948|\u091a\u093e\u0939\u093f\u090f))?{_ENDS_THE_CLAUSE}", re.IGNORECASE)
#: "I never told you not to call me", "maine kabhi nahi bola call mat karo".
_NEVER_SAID_NOT_TO_RE = re.compile(
    r"\b(?:i|we) (?:never|did not|didn't|didnt|have not|haven't|have never|never have)(?: ever)? (?:say|said|ask|asked|tell|told|want|wanted|mean|meant)(?: (?:to )?(?:you|your people))?"
    r"(?: (?:not to|to not|do not|don't|dont)| that you (?:should not|shouldn't|must not|can't|cannot)) (?:ever )?(?:call|phone|ring|contact)(?: (?:me|us))?(?: (?:again|any ?more|back))?\b(?: *\?)?|"
    r"\b(?:maine|mene|main ne|mai ne|humne|hum ne) (?:(?:kabhi|aapko|aapse|to|toh|aisa|yeh|ye) )*(?:nahi|nahin|nai|kab) (?:(?:kabhi|aapko|aapse|to) )*(?:bola|boli|kaha|kahi)"
    r"(?: (?:hai|tha|ki|ke|aapko|aapse|mujhe|aap))* (?:(?:call|phone|fone) (?:mat|na) (?:karo|karna|kariye|kijiye|kijiyega)|(?:call|calls|phone) (?:karna )?(?:band|bandh) (?:karo|kar do|kijiye|karna))\b|"
    "(?:\u092e\u0948\u0902\u0928\u0947|\u092e\u0948\u0928\u0947|\u0939\u092e\u0928\u0947) (?:(?:\u0915\u092d\u0940|\u0906\u092a\u0915\u094b|\u0906\u092a\u0938\u0947|\u0924\u094b|\u0910\u0938\u093e) )*(?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940|\u0915\u092c) (?:(?:\u0915\u092d\u0940|\u0906\u092a\u0915\u094b|\u0906\u092a\u0938\u0947) )*(?:\u092c\u094b\u0932\u093e|\u092c\u094b\u0932\u0940|\u0915\u0939\u093e)(?: (?:\u0939\u0948|\u0925\u093e|\u0915\u093f|\u0906\u092a\u0915\u094b|\u0906\u092a\u0938\u0947|\u092e\u0941\u091d\u0947))* "
    "(?:(?:\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928) (?:\u092e\u0924|\u0928\u093e|\u0928) (?:\u0915\u0930\u094b|\u0915\u0930\u0928\u093e|\u0915\u0930\u093f\u090f|\u0915\u0940\u091c\u093f\u090f)|(?:\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928) (?:\u0915\u0930\u0928\u093e )?(?:\u092c\u0902\u0926|\u092c\u0928\u094d\u0926) (?:\u0915\u0930\u094b|\u0915\u0930 \u0926\u094b|\u0915\u0940\u091c\u093f\u090f))", re.IGNORECASE)


_BEHIND_MAT = (r"(?= *(?:[.,!?;:\u0964]|$)| (?:please|plz|ji|sir|madam|bhai|yaar|na|naa|boss|ab|abhi|aage se|dobara|phir|kabhi|mujhe|mera|warna|"
               r"aur|okay|ok|\u092a\u094d\u0932\u0940\u091c|\u092a\u094d\u0932\u0940\u091c\u093c|\u091c\u0940|\u092f\u093e\u0930|\u0928\u093e|\u0905\u092c|\u0905\u092d\u0940|\u0926\u094b\u092c\u093e\u0930\u093e|\u092b\u093f\u0930|\u092e\u0941\u091d\u0947|\u092e\u0947\u0930\u093e|\u0914\u0930)(?:[ .,!?;:\u0964]|$))")
_CALL_VERB = r"(?:karna|karo|kariye|kariyega|karein|karen|kijiye|kijiyega|kijiega)"
_CALL_VERB_HINDI = "(?:\u0915\u0930\u0928\u093e|\u0915\u0930\u094b|\u0915\u0930\u093f\u090f|\u0915\u0930\u093f\u092f\u0947|\u0915\u0930\u093f\u090f\u0917\u093e|\u0915\u0930\u0947\u0902|\u0915\u0940\u091c\u093f\u090f|\u0915\u0940\u091c\u093f\u092f\u0947|\u0915\u0940\u091c\u093f\u090f\u0917\u093e)"
_KEEPS = r"(?:rakhna|rakho|rakhiye|rakhiyega|rakhein|save karna|save karo)"
_KEEPS_HINDI = "(?:\u0930\u0916\u0928\u093e|\u0930\u0916\u094b|\u0930\u0916\u093f\u090f|\u0930\u0916\u093f\u092f\u0947|\u0930\u0916\u093f\u090f\u0917\u093e|\u0930\u0916\u0947\u0902)"
_NOT_BEHIND_THE_VERB = (
    (re.compile(rf"\b(call|phone|fone|message)( (?:bhi|hi|back|wapas))? ({_CALL_VERB}) mat\b{_BEHIND_MAT}", re.IGNORECASE), r"\1 mat \3"),
    (re.compile(f"(\u0915\u0949\u0932|\u0915\u093e\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928|\u095e\u094b\u0928)( (?:\u092d\u0940|\u0939\u0940|\u0935\u093e\u092a\u0938))? ({_CALL_VERB_HINDI}) \u092e\u0924{_BEHIND_MAT}"), "\\1 \u092e\u0924 \\3"),
    (re.compile(rf"\b(number|nambar|naam|details|data)(?: (?:apne|apni|paas|list|system|record|mein|me|pe|par)){{0,3}} (?:{_KEEPS} mat|mat {_KEEPS})\b{_BEHIND_MAT}",
                re.IGNORECASE), r"\1 delete karo"),
    (re.compile(f"(\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930)(?: (?:\u0905\u092a\u0928\u0947|\u092a\u093e\u0938|\u0932\u093f\u0938\u094d\u091f|\u0938\u093f\u0938\u094d\u091f\u092e|\u092e\u0947\u0902)){{0,3}} (?:{_KEEPS_HINDI} \u092e\u0924|\u092e\u0924 {_KEEPS_HINDI}){_BEHIND_MAT}"), "\\1 \u0939\u091f\u093e \u0926\u094b"),
    # "Don't forget to call me."
    (re.compile("(\u0915\u0930\u0928\u093e|\u0915\u0930\u0928\u0947) (?:\u0915\u094b )?(?:\u092e\u0924|\u0928\u093e|\u0928) \u092d\u0942\u0932(?:\u0928\u093e|\u093f\u090f|\u093f\u092f\u0947|\u093f\u090f\u0917\u093e|\u094b|\u0947\u0902)"), "\\1 \u092f\u093e\u0926 \u0930\u0916\u0928\u093e"),
)


#: "This old number", "this office line of mine": the one we called, whatever they call it.
_OLD_OR_WORK = r"(?:other|old|older|previous|second|former|alternate|office|work|company|home)"
_A_LINE = r"(?:(?:phone|mobile|contact) )?(?:number|phone|line|mobile|landline)"
_THIS_OLD_ONE_RE = re.compile(
    rf"\bthis (?:(?:{_OLD_OR_WORK} )+{_A_LINE}|landline(?: number)?)\b(?: of (?:mine|ours))?", re.IGNORECASE)
_IT_IS_MY_OLD_ONE_RE = re.compile(
    rf"\b(?:this(?: (?:one|number|line))? is|this's|it is|it's|its) (?:(?:my|our|the|an|a) )?(?P<which>{_OLD_OR_WORK}) (?:{_OLD_OR_WORK} )?{_A_LINE}\b(?: of (?:mine|ours))?|"
    r"\bthis(?: (?:one|number))? is (?:(?:my|our|the|a) )?landline\b", re.IGNORECASE)
_YEH_IS_MY_OLD_ONE_RE = re.compile(
    r"\b(yeh|ye)(?: (?:mera|meri|mere|to|toh))* (?:puran[ai]|doosr[ai]|dusr[ai]|office|ghar|kaam|company|old|other)(?: (?:ka|ki|ke|wal[ai]|waal[ai]))*(?: (?:phone|mobile))? (number|phone|line|landline)\b", re.IGNORECASE)
_ORDER_ABOUT_IT_RE = re.compile(
    r"\b((?:call|calling|ring|ringing|phone|phoning|contact|contacting|dial|dialling|dialing|use|using|delete|remove|erase|block)(?: (?:on|at))?) it\b", re.IGNORECASE)
_ANOTHER_LINE_RE = re.compile(rf"\b(?:my|the|that) {_OLD_OR_WORK} (?:{_OLD_OR_WORK} )?{_A_LINE}\b", re.IGNORECASE)


def _this_number_plainly(text: str) -> str:
    """"This is my old number, don't call it again" is about the number we
    called, not about another one: read as "this is my number, don't call this
    number again"."""
    said = _THIS_OLD_ONE_RE.sub("this number", text.replace("\u2019", "'"))
    said = _YEH_IS_MY_OLD_ONE_RE.sub(r"\1 mera \2", re.sub(r"\bispe\b", "is pe", said, flags=re.IGNORECASE))
    found = _IT_IS_MY_OLD_ONE_RE.search(said)
    # "Don't call my old number, it's my old office line": that one, not ours.
    if found is None or not found[0].lower().startswith("this") and _ANOTHER_LINE_RE.search(said[:found.start()]):
        return said
    behind = _ORDER_ABOUT_IT_RE.sub(r"\1 this number", said[found.end():])
    if found["which"]:  # "this is my old number, don't call my old number"
        behind = re.sub(rf"\b(?:my|the) {found['which']} {_A_LINE}\b", "this number", behind, flags=re.IGNORECASE)
    return f"{said[:found.start()]}this is my number{behind}"


#: "I request you to stop calling me", "I would like you to delete my number":
#: the opening belongs to the order behind it.
_INSISTS_RE = re.compile(
    r"(?:(?<=^)|(?<=[,.!?;:] )|(?<=\band )|(?<=\bso )|(?<=\bbut )|(?<=\bplease ))(?:(?:please|look|listen|sorry|sir|madam|ok|okay|no|yes)\W+)*"
    r"(?:i|we)(?:'m| am| are|'re|'d|'ll| will| would| have to| must)?(?: (?:really|just|kindly|again|clearly|politely|now|also|only|humbly|strongly))* "
    r"(?:request|requesting|ask|asking|beg|begging|tell|telling|urge|urging|want|like|love|wish|need|prefer|insist)(?P<us> (?:it )?(?:that )?you)?(?: (?:people|guys|all|again|now|once again|once more|one last time|for the last time|clearly|politely|very clearly))*"
    r"(?:\W+(?:to|that|please|kindly|just))*\W+"
    # Without a "you" the order itself must name them: "I want to stop calling"
    # is what somebody says who is tired of telesales.
    r"(?=(?:stop|not|never|don't|dont|do not|delete|remove|erase|take (?:me|my)|put me|block|quit)\b)"
    r"(?(us)|(?=(?:(?:stop|quit|not|never|don't|dont|do not)(?: (?:to|ever|please|again))* (?:call|ring|phone|contact|bother|disturb|harass|messag|text)\w*|delete|remove|erase|take|put|block) (?:me|us|(?:my|this|our) (?:\w+ )?(?:number|name|details|contact|data))\b))", re.IGNORECASE)
_GRATEFUL_IF_RE = re.compile(
    r"\b(?:(?:i|we)(?:'d| would)?(?: (?:really|be|very|so|much|also))* (?:appreciate it|appreciate|grateful|thankful|glad|happy|obliged|like it|love it|prefer it)|it would be (?:good|nice|great|better|best|kind))(?: very much| a lot)? if you"
    r"(?: (?:people|guys|all))?(?: (?:would|could|can|please|just|kindly|will))* (?P<do>stopped|stop|quit|didn't|did not|don't|do not|never|not|removed?|deleted?|erased?|took|take) (?=(?:calling|call|ring|ringing|phoning|phone|contacting|contact|me|us|my|this)\b)", re.IGNORECASE)
_HAVE_IT_REMOVED_RE = re.compile(
    r"\b(?:i|we)(?:'d| would)?(?: (?:really|just|also))? (?:want|like|need|prefer|wish)(?: you)?(?: to (?:have|get|see))? (?:my|this) (?:phone |mobile )?number(?: to be| be)? (?:removed|deleted|erased|taken off|taken out|blocked)\b", re.IGNORECASE)
_OFF_THE_LIST_RE = re.compile(
    r"\b(?:i|we)(?:'d| would)?(?: (?:really|just|also))? (?:want|like|need) my (?:name|number|details) (?:to be )?(?:removed )?(?:off|out of|from) (?:of )?(?:your|the|this) (?:calling |call |contact |phone )?list\b", re.IGNORECASE)
_GRATEFUL_DO = {"stopped": "stop", "stop": "stop", "quit": "stop", "removed": "remove", "remove": "remove", "deleted": "delete", "delete": "delete",
                "erased": "erase", "erase": "erase", "took": "take", "take": "take"}
_INSISTS_HINDI_RE = re.compile(
    r"\b(?:main |mai |mein |hum |meri |hamari )?(?:(?:aapse|aap se|aapko|ek|bas|phir se|haath jod ke|haath jodkar) )*(?:(?:request|vinti|binti|guzarish|nivedan)(?: (?:kar|karta|karti|karte|raha|rahi|rahe))*(?: (?:hoon|hun|hu|hain|hai))|(?:keh|kah|bol) (?:raha|rahi|rahe) (?:hoon|hun|hu|hain))(?: (?:ki|ke|aapse|aap se))*\W+"
    r"(?=[^.?!]*\b(?:mujhe|mujhko|humein|hume|humko|mera|mere|hamara|aap|aapko|number)\b)(?=[^.?!]*\b(?:mat|na|band|hata|hatao|delete|remove|nikal)\b)", re.IGNORECASE)
#: The speaker's own work: "I want to stop calling", "I need to quit cold
#: calling", "main call karna band karna chahta hoon". No order to anybody.
_CALLING_AS_WORK = (
    r"(?:(?:doing|making|taking|handling|attending) (?:(?:all|these|the|so many|cold|sales|outbound|customer|phone|daily) )*calls(?! (?:from (?:you|your)|to me)\b)|"
    r"(?:(?:cold|tele|sales|outbound|lead) ?)?(?:calling|dialling|dialing|telecalling|telesales|telemarketing|(?:phoning|ringing|contacting)(?= (?:up )?(?:strangers|people|customers|clients|leads|candidates|prospects)\b))(?! (?:me|us|(?:my|this|our|the same) (?:\w+ )?(?:number|phone|mobile))\b))")
_OWN_WORK_RE = re.compile(
    r"\b(?:i|we)(?:'m| am|'d|'ve| have| had| would| will|'ll)?(?: (?:really|just|also|now|only|actually|finally|badly))* "
    r"(?:want|wanted|need|needed|like|love|wish|prefer|plan|planning|hope|hoping|trying|try|decided|got|going|have|had|ready|looking)(?: (?:to|for))* "
    r"(?:stop|quit|leave|give up|get out of|move (?:out of|away from|on from)|get away from|end|avoid|reduce) " + _CALLING_AS_WORK + r"|"
    r"\b(?<!aap )(?<!aapko )(?:(?:cold|tele) ?)?(?:calls?|calling|phone)(?: (?:karna|karne|ka|ki|ko|wala|kaam|job))* (?:band karna|chhodna|chodna|chhod dena|chod dena|rokna|nahi karna|nahin karna) (?:chaht\w+|chah rah\w+|hai(?! aap)|tha|thi|pad\w+|soch\w*)\b(?: (?:hoon|hun|hu|hai|hain))?", re.IGNORECASE)
_TO_US_IN_IT_RE = re.compile(r"\b(?:aap|aapko|aap log|tum|tumko)\b[^.,?!]*$", re.IGNORECASE)


def without_their_own_work(text: Any) -> str:
    """"I want to stop calling and move to a manager role" as the wish for a
    change that it is. An order to us beside it stays."""
    said = str(text or "")
    return _OWN_WORK_RE.sub(lambda found: found[0] if _TO_US_IN_IT_RE.search(said[:found.start()]) else "i want a change", said)


_AGAIN_WORDS = (
    r"(?:ever|again(?! and again\b)|any ?more|any longer|in (?:the |any |my )?future|from (?:now|today|tomorrow|this day|this moment|here)(?: on ?wards?| on| itself)?|"
    r"(?:now|today) on ?wards?|going forward|moving forward|henceforth|hence forth|hereafter|here after|after (?:today|this(?: call)?|now)|another time|next time|at any time|for good|permanently|once more)")
_AGAIN_VERB = r"(?:call|calling|ring|ringing|phone|phoning|contact|contacting|dial|dialling|dialing|disturb|disturbing|bother|bothering|message|messaging|text|texting)"
_AGAIN_ENDS = r"(?=\W*(?:$|[.,!?;:]|(?:please|okay|ok|yaar|sir|madam|bye|thank|thanks|and|so|or|because|as|but|i|i'm|i've|it|it's|this)\b))"
#: "Don't call me any longer", "never ring this number again, ever": the order
#: and the endings of time behind it.
_ORDER_AND_TIME_RE = re.compile(
    r"(?P<order>\b(?:(?:do not|don't|dont|never|not|stop|quit)(?: (?:to|ever|please|you|dare|even|again))* " + _AGAIN_VERB
    + r"(?: (?:me|us|(?:on |at )?(?:my|this|our) (?:\w+ )?(?:number|phone|mobile)|here|back))*|no more (?:phone )?calls(?: (?:to me|please|from you))*))"
    r"(?P<time>(?:[ ,]+(?:please )?" + _AGAIN_WORDS + r"\b){1,4})" + _AGAIN_ENDS, re.IGNORECASE)
_TIME_AND_ORDER_RE = re.compile(
    r"(?:(?<=^)|(?<=[.,!?;:] )|(?<=\band )|(?<=\bso )|(?<=\bplease ))(?:" + _AGAIN_WORDS + r"[ ,]+){1,4}"
    r"(?=(?:(?:please|kindly|just|i request you to|you)[ ,]+){0,3}(?:do not|don't|dont|never|stop|no more)\b[^.,?!]{0,20}\b(?:" + _AGAIN_VERB + r"|calls)\b)", re.IGNORECASE)
#: "Stop your calls", "okay stop these calls yaar", "stop calls to my number":
#: a clause of its own. "My manager said stop your calls" is none.
_BARE_STOP_CALLS_RE = re.compile(
    r"(?:(?<=^)|(?<=[.,!?;:] ))(?:(?:okay|ok|just|so|enough|yaar|bhai|now|and|but|bas|please|kindly|hey|hello|no)[ ,]+){0,3}(?:" + _AGAIN_WORDS + r"[ ,]+){0,2}(?:(?:just|please|kindly)[ ,]+)?"
    r"stop (?:(?:all |all of )?(?:the|your|these|those) (?:phone )?calls(?: (?:to|on) (?:me|(?:my|this) number))?|(?:all |the |any )?(?:phone )?calls (?:to|on) (?:me|(?:my|this) number))"
    r"(?:[ ,]+(?:now|yaar|bhai|please|okay|ok|sir|madam|right now|immediately|at once)){0,3}(?= *(?:$|[.,!?;]))", re.IGNORECASE)
#: "I don't want you to call me (any more)": the same order.
_NOT_WANTED_CALLS_RE = re.compile(
    r"\b(?:i|we)(?:'d| would)? (?:really |just |also )?(?:(?:do not|don't|dont) (?:ever |really )?(?:want|need|like|wish)|(?:want|like|need) to stop) you(?: people| guys| all)? (?:to (?:ever )?" + _AGAIN_VERB + r"|" + _AGAIN_VERB
    + r") (?:me|us|(?:on )?(?:my|this) number)(?:(?:[ ,]+(?:please )?" + _AGAIN_WORDS + r"\b){1,4})?" + _AGAIN_ENDS, re.IGNORECASE)
_AGAIN_HINDI = (
    r"(?:(?:aaj|is|iske|isske|ab) ke baad(?: se)?|iske baad(?: se)?|(?:ab|aaj|aage|abhi) se|aage(?: bhi)?|phir kabhi(?: bhi)?|kabhi(?: bhi)?|phir se|phir|fir se|fir kabhi|dobara(?: se| kabhi)?|dubara|"
    r"roz roz|roj roj|har roz|har din|roz|baar baar|bar bar|future (?:mein|me)|next time(?: se)?|again)")
_HINDI_ORDER_CLAUSE_RE = re.compile(
    r"(?P<front>(?:^|(?<=[.,!?;:]))[^.,!?;:]*?)\b(?P<call>calls?|phone|contact|message|disturb)(?P<mid>(?: \w+){0,4}?) (?P<no>mat|na) (?P<do>(?:kiya |kar )?(?:karo|karna|karein|kare|kijiye|kijiyega|kariye|kariyega|dena|do)|lagana)\b(?P<rest>[^.,!?;:]*)", re.IGNORECASE)
_AGAIN_HINDI_RE = re.compile(r"\b" + _AGAIN_HINDI + r"\b", re.IGNORECASE)
_AGAIN_BESIDE_RE = re.compile(r"(?: |\b(?:mujhe|mujhko|humein|hume|humko|mere|mera|is|iss|number|pe|par|ko|please|aap|log|yaar|ji|sir|madam|bhai|bhi|ab|aur|toh|to|bas|okay|ok|kripya|bilkul|se|dobara)\b)*", re.IGNORECASE)


_DIAL_RE = re.compile(r"\b(do not|don't|dont|never|stop|quit) (?:to |ever )?(?:dial|dialling|dialing|ring up|phone up|call up)(?= (?:me|us|(?:my|this) number)\b)", re.IGNORECASE)
#: "I'd be glad if these calls stopped", "... if you stopped the calls".
_CALLS_WOULD_STOP_RE = re.compile(
    r"\b(?:(?:i|we)(?:'d| would)?(?: (?:really|be|very|so|much|also))* (?:appreciate it|appreciate|grateful|thankful|glad|happy|obliged|relieved|like it|love it|prefer it)|it would be (?:good|nice|great|better|best|kind))(?: very much| a lot)? if "
    r"(?:(?:these|the|your|all|all these|all the|those) (?:\w+ )?calls (?:(?:would|could|can|just|finally|please) )*(?:stop|stopped|end|ended)|you(?: people| guys| all)?(?: (?:would|could|can|please|just|kindly))* (?:stop|stopped|end|ended) (?:(?:these|the|your|all|those) )+(?:\w+ )?calls)\b", re.IGNORECASE)
#: "I want to stop these calls", "I want these calls to stop". "These cold
#: calls" are the ones they make themselves.
_NO_CALLS_FOR_ME_RE = re.compile(
    r"\b(?:i|we)(?:'d| would)?(?: (?:really|just))? (?:want|like|need|wish|prefer|request)(?: that)? (?:"
    r"to stop (?:(?:these|your|all these|all your|all of these) (?:phone )?calls|(?:getting|receiving) (?:(?:these|your|any|any more|all these) )?(?:phone )?calls(?: from (?:you|your (?:company|team|side)|here))?|(?:taking|having|attending) (?:any )?(?:phone )?calls from (?:you|your (?:company|team|side)|here))|"
    r"(?:these|your|all these) (?:phone )?calls to (?:stop|end))(?= *(?:$|[.,!?;]|(?:please|now|okay|ok|because|so|as)\b))", re.IGNORECASE)
#: "I'd like not to be called again."
_NOT_TO_BE_CALLED_RE = re.compile(
    r"\b(?:i|we)(?:'d| would)?(?: (?:really|just))? (?:want|like|need|wish|prefer|request) (?:to not|not to) (?:be|get) (?:called|contacted|phoned|rung)(?: (?:again|any ?more))?"
    r"(?= *(?:$|[.,!?;]|(?:please|now|okay|ok|because|so|as)\b))", re.IGNORECASE)
#: ... and said on a call we made, "these calls" may be the ones they make.
STOP_THESE_CALLS_RE = re.compile(
    r"\b(?:i|we)(?:'d| would)?(?: (?:really|just))? (?:want|like|need|wish|prefer) to stop (?:all )?(?:of )?these (?:phone )?calls(?= *(?:$|[.,!?;]|(?:please|now|okay|ok|because|so|as)\b))", re.IGNORECASE)
_HINDI_THESE_CALLS_RE = re.compile(r"\b(?:ye|yeh|apne|aapke|apni) (?:sab |saare |sare )?calls (?:karna )?band (?:karo|kar do|kar dijiye|kijiye|karein|kariye)\b", re.IGNORECASE)
#: "From today, no more calls", "from now on don't ring": an order without "me".
_TIME_THEN_BARE_RE = re.compile(
    r"(?:(?<=^)|(?<=[.!?;:] ))(?:(?:okay|ok|so|and|please)[ ,]+){0,3}(?:" + _AGAIN_WORDS + r"[ ,]+){1,4}(?:(?:please|kindly|just)[ ,]+){0,3}"
    r"(?:(?P<calls>no (?:more |further )?(?:phone )?calls)|(?:do not|don't|dont|never|stop) (?:call|calling|ring|ringing|phone|phoning|contact|contacting))(?= *(?:$|[.,!?;]|please\b))", re.IGNORECASE)


#: Beside an order these leave the calls welcome, or say what else is meant: a
#: need that is gone, a time or a condition, another list, a wish to go on now.
_LEAVES_OPEN_RE = re.compile(
    r"\b(?:do not|don't|dont|not|won't) (?:have|need) to (?:call|ring|phone|contact)|\bno need (?:to|for|of)\b|\b(?:zaroorat|zarurat|jarurat) (?:nahi|nahin)\b|"
    r"\b(?:kab|nahi|nahin|kabhi nahi) (?:bola|kaha|boli|kahi)\b|\bmatlab (?:ye |yeh )?nahi\b|"
    r"\b(?:(?:until|till)(?! now\b)|unless|before (?:january|february|march|april|may|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|noon|evening|six|seven|eight|nine|ten|\d+|next|then|that)|in the near future|(?:call|calling|ring|ringing|phone|contact)(?: (?:me|us|again))* this (?:week|month)|next (?:week|month|year)|is (?:hafte|week|mahine)|agle (?:hafte|week|mahine|saal)|for (?:now|a while|some time|a few)|"
    r"after (?:(?:my|the) (?:exam|exams|holiday|holidays|wedding|festival)|a (?:week|month|while)|some time|january|february|march|april|may|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|diwali|holi|eid|christmas))\b|"
    r"\b(?:let's|lets|let us|we can|we could|i can|i'd like to|i want to) (?:just |please )?(?:continue|carry on|go on(?! (?:your|the|a|that|dnd)\b)|go ahead|proceed|complete|start|begin|do (?:it|this)|finish(?! (?:it |this )?here| (?:the|this) call)|get (?:it|this) done)\b|\b(?:please|just) (?:continue|carry on|go ahead|proceed)\b|"
    r"\b(?:abhi|ab) (?:kar (?:lete|lo|lijiye|dete)|karte|poora kar|khatam kar)\b|\b(?:main |mai )?(?:to |toh )?ready (?:hoon|hun|hu)\b|\baage badh\w*|\b(?:jaari|jari) rakh\w*|"
    r"\b(?:off|from|out of) (?:the|that|your|my) (?!(?:whole |entire |full )?(?:calling|call|calls|contact|phone|database|dialling|dialing|marketing|mailing|do not|dnd|dnc) ?)(?:[\w'-]+ ){1,2}(?:list|batch|shift|slot|group)\b|"
    r"\b(?!(?:aapki|aapke|apni|apne|is|iss|call|calling|contact|poori|puri)\b)\w+ (?:batch|shift|group|role|list|slot) se (?:mera|mujhe|hamara)\b|"
    # "Mera naam evening shift se hata do", "main yeh nahi keh raha ki ...",
    # "papa ke number pe mat karo, mera yahi hai", "once is enough".
    r"\b(?:mera|mere|hamara) (?:naam|name|number|details) (?:\w+ )?(?!(?:aapki|aapke|apni|apne|is|iss|call|calls|calling|contact|poori|puri|turant|please|abhi|jaldi|bhi|ab|sab|sabhi|saari|sari|har|dnd|dnc|database)\b)\w+ (?:wali |wale )?(?:batch|shift|group|role|list|slot) se\b|"
    r"\b(?:nahi|nahin) (?:keh|kah|bol) (?:rah|raha|rahi|rahe)\b|\bek baar (?:hi )?(?:bahut|bohot|kaafi|kafi|enough)\b|"
    r"\b(?:mere|meri) \w+ ke (?:number|phone) (?:pe|par|ko)\b(?=.*\b(?:mera (?:yahi|yehi|ye|yeh|sahi)|isi (?:number )?(?:pe|par)|mere (?:number )?(?:pe|par) kar\w*)\b)|"
    r"\blist (?:for|on) (?:the )?(?:mon|tues|wednes|thurs|fri|satur|sun|to|week)\w*\b|"
    # Only what the order itself says: "you ring without asking" is a complaint.
    r"\b(?:do not|don't|dont|never|stop|no)\b[^.,!?;:]*\bwithout (?:a |an |any |first |even )*(?:message|messaging|text|texting|notice|asking|informing|telling)\b|"
    r"\b(?:do not|don't|dont|never|stop|no|remove|delete|take)\b[^.!?]*[.,!?;:]+ *(?:and )?(?:that's|that is|its|it's) (?:the|a|an|what|how) (?:usual |common |normal |standard |typical )?(?:reply|answer|response|line|people|customers|they)\b", re.IGNORECASE)


#: "Do you never call again if I fail?" asks; what stands beside it may order.
_QUESTION_TO_US_RE = re.compile(r"(?:(?<=^)|(?<=[.!?,;] ))(?:(?:so|and|but|okay|ok|then) )?(?:will|would|do|does|are|is|if|what if|kya|agar)\b(?! you (?:please|kindly)\b)[^.!?]*\?", re.IGNORECASE)


def without_a_question(text: Any) -> str:
    return _QUESTION_TO_US_RE.sub(" ", str(text or ""))


def leaves_the_calls_open(text: Any) -> bool:
    """Whether a turn with an order in it denies it, asks about it, limits it,
    is about something else or wants to go on now. After the check question
    silence is then no stop."""
    said = str(text or "").replace("\u2019", "'")
    return (_LEAVES_OPEN_RE.search(said) is not None or without_a_denial(said) != said or asks_if_we_will(said)
            or without_another_matter(said) != said or ask_what_they_mean(said) or time_in_the_same_turn(said))


#: The list we ring people from, by the names people give it.
_OUR_LIST_HINDI_RE = re.compile(
    r"\b(?P<what>(?:mera|mere|hamara|mujhe) (?:(?:naam|name|number|details) )?(?:ko )?)(?:aapki |aapke |apni |is |iss )?(?:candidates?|recruitment|recruiting|hiring|hr|job|jobs|company|call|calls|calling|interview)(?: (?:wali|wale|ki|ke))? list se\b", re.IGNORECASE)
_WILL_YOU_AFTER_RE = re.compile(
    r"\b(?:will|would|do|are) you(?: people| guys| all)? (?:going to |ever )?stop (?:calling|phoning|ringing|contacting)\b[^.!?]*\b(?:after|if|once|when|then)\b[^.!?]*\?", re.IGNORECASE)


def asks_whether_it_stops_then(text: Any) -> bool:
    """"Will you stop calling me after this?" asks; "will you stop calling me?"
    is the order it sounds like."""
    return _WILL_YOU_AFTER_RE.search(str(text or "")) is not None


def with_again_for_the_time(text: Any) -> str:
    """"Don't call me any longer" and "aaj ke baad mujhe call mat karna" as the
    plain "don't call me again" they are. A time that only limits today or an
    hour is none of these words, and a clause that says more stays as it is."""
    said = str(text or "").replace("\u2019", "'")

    def hindi(found: "re.Match[str]") -> str:
        beside = _AGAIN_HINDI_RE.sub(" ", f"{found['front']} {found['mid']} {found['rest']}")
        if beside.split() == f"{found['front']} {found['mid']} {found['rest']}".split() or not _AGAIN_BESIDE_RE.fullmatch(beside):
            return found[0]
        return f" mujhe dobara {found['call']} mat karna"

    rest = _BARE_STOP_CALLS_RE.sub("please stop your calls", _DIAL_RE.sub(r"\1 call", said))
    rest = _NO_CALLS_FOR_ME_RE.sub("please stop these calls", rest)
    rest = _NOT_TO_BE_CALLED_RE.sub("please stop these calls", rest)
    rest = _HINDI_THESE_CALLS_RE.sub("please stop these calls", _CALLS_WOULD_STOP_RE.sub("please stop these calls", rest))
    rest = _TIME_THEN_BARE_RE.sub(lambda found: "please no more calls to me" if found["calls"] else "please do not call me again", rest)
    rest = _HINDI_ORDER_CLAUSE_RE.sub(hindi, rest)
    rest = _NOT_WANTED_CALLS_RE.sub("please do not call me again", rest)
    rest = _TIME_AND_ORDER_RE.sub("", rest)
    rest = _ORDER_AND_TIME_RE.sub(
        lambda found: found["order"] + ("" if re.match(r"(?i)stop|quit|no more", found["order"]) else " again"), rest)
    return str(text or "") if rest == said else rest.strip()


#: "I am not asking you to ...", "main ye nahi keh raha ki ...": read as said.
_DENIES_ASKING_RE = re.compile(
    r"(?:\bnot|n't|\bnever|\bnobody|\bno one)(?: (?:really|even|actually|at all|just))* (?:ask|asking|asked|tell|telling|told|say|saying|said|request|requesting|requested|insist|insisting|beg|begging|(?:want|wanted|need|like) you)\b|"
    r"\b(?:nahi|nahin|nai|kabhi nahi|mat) (?:keh|kah|bol|kaha|bola|request|chahta|chahti)\b|\b(?:request|vinti) nahi\b", re.IGNORECASE)


def without_a_polite_opening(text: Any) -> str:
    """"I'm requesting you, don't call me again" is "don't call me again"."""
    said = str(text or "").replace("\u2019", "'")
    if _DENIES_ASKING_RE.search(said):
        return str(text or "")
    rest = _GRATEFUL_IF_RE.sub(lambda found: f"please {_GRATEFUL_DO.get(found['do'].lower(), 'do not')} ", said)
    rest = _HAVE_IT_REMOVED_RE.sub("please remove my number", rest)
    rest = _OFF_THE_LIST_RE.sub("please take my name off your list", rest)
    rest = _INSISTS_RE.sub("please ", _INSISTS_HINDI_RE.sub("please ", rest))
    if rest == said:
        return str(text or "")
    return re.sub(r"\bplease (?:not|never) (?:to )?(?=(?:ever |again )?(?:call|ring|phone|contact|disturb|bother|message)\b)", "please do not ", rest, flags=re.IGNORECASE)


def mat_in_front(text: Any) -> str:
    """"Call karna mat" as "call mat karna", and "number rakhna mat" as the
    order it is. "Call karna mat bhoolna" and "call rakhna mat" are neither."""
    said = _OUR_LIST_HINDI_RE.sub(lambda found: f"{found['what']}apni list se", str(text or ""))
    plain = _this_number_plainly(said)
    said = without_a_polite_opening(without_their_own_work(said if plain == said.replace("\u2019", "'") else plain))
    for pattern, plain in _NOT_BEHIND_THE_VERB:
        said = pattern.sub(plain, said)
    return said


def without_keep_requests(text: Any) -> str:
    """See ``_without_keep_requests``: asked for more than once in a turn."""
    return _without_keep_requests(str(text or ""))


@functools.lru_cache(maxsize=8)
def _without_keep_requests(text: str) -> str:
    """The text without every clause that asks us NOT to remove them. The same
    text when there is none; "" when nothing else was said."""
    said = " ".join(str(text or "").replace("\u2019", "'").replace("\u2018", "'").split())

    def blank(found: re.Match[str]) -> str:
        asked = found["asks"] and re.search(r"n't you\b|\bdont you\b", found[0], re.IGNORECASE)
        return found[0] if asked else found["lead"] + " "

    rest = _WHO_SAID_SO_RE.sub(" ", _HINDI_NEVER_SAID_RE.sub(
        lambda found: " " if _DENIES_RE.search(found[0]) else found[0], said))
    rest = _HINDI_NOT_TO_REMOVE_RE.sub(" ", _NEVER_SAID_NOT_TO_RE.sub(" ", rest))
    rest = _HINDI_NOT_LAST_RE.sub(" ", _OFF_THE_SPEAKER_RE.sub(" ", rest))
    rest = _CAUSE_THEN_KEEP_RE.sub(lambda found: found["why"] + " ", _KEEP_ME_RE.sub(blank, rest))
    rest = _HINDI_KEEP_ME_RE.sub(" ", _HINDI_FEAR_RE.sub(" ", rest))
    unasked = _ASKS_IF_REMOVED_RE.sub(" ", rest)
    if unasked != rest and not _REMINDS_US_RE.search(unasked):
        rest = unasked
    if rest == said:
        return str(text or "")
    return "" if _ONLY_LEADS_RE.fullmatch(rest + " ") else " ".join(rest.split())


#: "I never want to hear from you again".
_NEVER_WANT_RE = re.compile(
    r"\b(?:i|we) (?:never(?: ever)?|(?:do not|don't|dont) ever) want (?:"
    r"you(?: people| guys)? to (?:call|phone|ring|contact|message|text) (?:me|us)|to hear from you(?: people| guys)?|"
    r"(?:to (?:get|receive) )?(?:a |any |another )?(?:phone )?calls? from (?:you(?: people| guys)?|your (?:company|people|team)))\b", re.IGNORECASE)


def in_plain_words(text: Any) -> str:
    """"I never want you to call me" as "do not call me"."""
    return _NEVER_WANT_RE.sub("do not call me", str(text or "").replace("\u2019", "'"))


def asks_to_stop_calls(text: Any) -> bool:
    """"Quit calling me", "no more calls", "call mat karna"."""
    clean = _CUTS_THE_CALL_RE.sub(" ", without_a_passing_no(in_plain_words(without_keep_requests(text)))).lower()
    if _STOP_CALLS_HINDI_RE.search(clean) or _THREAT_RE.search(clean):
        return True
    return any(("?" not in part or _ASKS_US_RE.search(part)) and _STOP_CALLS_RE.search(" ".join(_tokens(part)))
               for part in re.findall(r"[^.,!?;:]+[.,!?;:]*", clean))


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


#: What a caller says about telling US ("I have told your people before"): it
#: reports nobody else's words.
_TOLD_US_RE = re.compile(
    r"\b(?:i|we)(?:'ve|'m| have| had| am)? (?:(?:already|just|clearly|repeatedly) )*"
    r"(?:told|said|asked|informed|requested|telling|saying|asking|requesting)\b"
    r"(?! (?:to )?(?:him|her|them|my|the|a|an|one|some|someone|every|each|another|our|people|customers?|clients?)\b)"
    r"(?: (?:to )?(?:you|your|this|that|it)\b)?(?: (?:people|guys|team|company|colleagues?|office|hr|recruiters?)\b)?"
    r"(?: to\b)?|\bhow many times (?:do|must|should|have) i (?:have to |need to )?(?:tell|told|say|said|ask|asked)\b(?: you\b)?|"
    r"\b(?:you|they) (?:(?:already|just|all|people|guys|had|have|had already) )*(?<!they )(?:told|said|promised|mentioned)\b(?: (?:me|us)\b)?|"
    r"\b(?:tell|ask|inform) (?:your|the) (?:people|team|company|colleagues?|office|hr|recruiters?)\b|"
    r"\b(?:you|your) (?:people|guys)\b|\bif you (?:people |guys )?(?:call|ring|phone|contact)\b", re.IGNORECASE)
#: Other people the caller may be quoting, also in the sentence before.
_OTHERS_RE = re.compile(
    r"\b(?:customers?|clients?|prospects?|leads?|parents?|students?|buyers?|learners?|callers?|someone|somebody)\b",
    re.IGNORECASE)
_OTHERS_HINDI_RE = re.compile(
    r"\b(?:unko|unhe|unhein|usko|usne|unhone|(?<!aap )(?<!tum )log|logon|grahak|bolte|bolta|bolti|kehte|kehta|kehti)\b",
    re.IGNORECASE)
#: What the speaker does or did, which orders nothing: "then I stop calling".
_MY_OWN_HABIT_RE = re.compile(
    r"\b(?:i|we)(?:'ll|'d)?(?: (?:will|would|should|could|can|usually|always|never|just|then|simply|also|generally|"
    r"normally|might|must|may|have to|had to|used to))* "
    r"(?:stop|stopped|quit|left|block|blocked|delete|deleted|remove|removed|erase|take|took|lose|do not call|don't call|call)\b",
    re.IGNORECASE)
_THEIR_WORDS_RE = re.compile(r"\b(?:his|her|their) (?:answer|reply|response|words)\b", re.IGNORECASE)
#: The caller's own plea after a reason about others: "they don't allow it, so
#: please don't call me again".
_SO_PLEASE_RE = re.compile(r"\bso please (?=stop\b|do not\b|don't\b|remove\b|take\b)", re.IGNORECASE)
_SAID_RE = re.compile(
    r"\b(?:say|says|said|saying|tell|tells|told|telling|ask|asks|asked|repl(?:y|ies|ied)|shout(?:s|ed)?|if|when)\b",
    re.IGNORECASE)
_ASKS_US_RE = re.compile(
    r"\b(?:can|could|will|would) you (?:(?:please|just|kindly|people|guys|all) )*(?:stop|remove|take|delete|block|not)\b",
    re.IGNORECASE)


#: One scene with somebody else in it ("a customer got angry", "ek lady ne").
_SCENE_RE = re.compile(
    r"\b(?:a|an|one|the|this|that|some|another|ek|koi|kuch) (?:[a-z']+ ){0,2}?(?:customer|client|prospect|lead|parent|"
    r"student|buyer|learner|caller|lady|ladies|gentleman|guy|man|woman|uncle|aunty)s?\b|"
    "\u0915\u0938\u094d\u091f\u092e\u0930|\u0917\u094d\u0930\u093e\u0939\u0915|\u0915\u094d\u0932\u093e\u0907\u0902\u091f",
    re.IGNORECASE)
#: Too general to start a scene ("some people from HR"): these count only when
#: the story goes on behind the quoted words.
_ANYBODY_RE = re.compile(
    r"\b(?:someone|somebody|some of them|one of them|(?:a|one|some|another|ek|koi|kuch) (?:[a-z']+ )?(?:person|people))\b",
    re.IGNORECASE)
_EVERYBODY_RE = re.compile(
    r"\b(?:people|everyone|everybody|nobody|manager|boss|team|company|colleagues?|vendor|husband|wife|father|mother|brother|sister|"
    r"son|daughter|friends?)\b", re.IGNORECASE)
_THIRD_RE = re.compile(
    r"\b(?:he|she|they|him|her|them|his|their|usne|unhone|usko|unko|woh|wo|voh)\b|"
    "\u0909\u0938\u0928\u0947|\u0909\u0928\u094d\u0939\u094b\u0902\u0928\u0947", re.IGNORECASE)
#: Words to us or about this call, which end a story told before them.
_TO_US_RE = re.compile(
    r"\byou (?:keep|people|guys|all|have been|called|call|are calling)\b|\byour (?:company|people|team|office|hr|calls?)\b|"
    r"\bthis (?:job|role|position|interview|screening)\b|\bthese calls\b|\banyway\b|\bi(?:'m| am) not looking\b|"
    r"\bi(?:'ve| have)? (?:already )?(?:got|found|have|joined|took)(?: an?| another)?(?: new)? (?:job|role|offer)\b|"
    r"\bnow i(?:'m| am| have)\b|\b(?:aap|tum) log\b", re.IGNORECASE)
#: Somebody who called THEM is one of our callers, not a customer in a story.
_CALLED_ME_RE = re.compile(
    r"\b(?:called|calls|calling|call|phoned|phones|rang|rings|ringing|contacted|contacting)(?: up)? me\b(?! back)|"
    r"\bmujhe (?:roz |baar baar |kal |subah )?(?:call|phone) (?:kiya|kiye|karta|karti|karte|aaya|aata|aati|aate)\b", re.IGNORECASE)
#: "I handled customers for five years" tells about their work, not a scene.
_MY_WORK_RE = re.compile(
    r"^\W*(?:(?:and|so|yes|yeah|well|actually) )*(?:i|we)(?:'ve|'m| have| had| am| was)? [a-z]+\b", re.IGNORECASE)
_CUSTOMERS_RE = re.compile(r"\b(?:customer|client|prospect|lead|parent|student|buyer|learner|grahak)s?\b", re.IGNORECASE)
#: The story goes on behind the quoted words: "I said sorry", "so I marked her".
_GOES_ON_RE = re.compile(
    r"^\W*(?:(?:and|so|then|but|after that|phir|toh|to) )*(?:(?:he|she|they|usne|unhone)\b|(?:i|we) (?:then |just |also )*"
    r"(?:said|told|was|were|felt|did|had|took|put|noted|marked|removed|deleted|apologi[sz]ed|explained|replied|"
    r"answered|asked|stayed|kept|tried|called|closed|hung|moved|convinced|listened)\b|(?:maine|main ne|humne)\b)",
    re.IGNORECASE)


#: What makes the sentence before it somebody else's words: "This I hear ten
#: times a day", "that was the first thing the parent said".
_POINTS_BACK_RE = re.compile(r"^\W*(?:(?:and|but|so|because|well|you know) )?(?:that|this|these|those|it|such|yeh|ye|yahi|aisa|i hear|"
                             r"we hear|i heard|we heard)\b", re.IGNORECASE)
_HEARD_FROM_OTHERS_RE = re.compile(
    r"\b(?:hear|hears|heard|objections?|sunta|sunti|sunte|sunna|suna)\b|"
    r"\b(?:customers?|clients?|prospects?|leads?|parents?|students?|buyers?|learners?|people|they|he|she|everyone|everybody|"
    r"most|many|some) (?:usually |always |often |just |will |would |had )?(?:say|says|said|tell|tells|told|shout|shouts|shouted|"
    r"reply|replies|replied|answer|answers|answered)\b", re.IGNORECASE)


#: A request inside the speaker's own account of their calls: what stands
#: right before or behind it, and words anywhere in the sentence.
_REQUEST_RE = re.compile(
    r"\b(?:(?:stop|quit) (?:calling|phoning|ringing|contacting|these|the|your|bothering|disturbing)|"
    r"(?:do not|don't|dont|never|not) (?:(?:ever|you|dare) )*(?:call|phone|contact|ring)|"
    r"(?:remove|delete|erase|take|block|blocks|blocked|lose) (?:me|my|this)|no more calls|not interested|"
    r"(?:call|phone) (?:mat|na) k\w*|(?:call|phone) band kar\w*)\b|"
    "(?:\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928|\u095e\u094b\u0928) (?:\u092e\u0924|\u0928|\u0928\u093e|\u0915\u0930\u0928\u093e \u092c\u0902\u0926) ", re.IGNORECASE)
_RECOUNT_BEFORE_RE = re.compile(
    r"(?:\b(?:a|an|the|of|are|was|were|be|them|comes|came|get|gets|got|hear|hears|heard|like|between|straight ?away|immediately|"
    r"directly|seedha|turant|person|one|hello and|bola|bole|boli|is|say|says|said|with|after|even|another|every|"
    r"percent|they|(?<!you )people|customers|some|many|most|others|he|she|who|parents|leads|clients|shouted|screamed)|it's)"
    r"(?:[ ,\"':]+(?:please|just|sorry|no|but|always|usually|only|that|simply|mostly|will|would))*[ ,\"':]*$",
    re.IGNORECASE)
#: "Don't call me again is normal", "stop calling me means they are busy".
_RECOUNT_BEHIND_RE = re.compile(
    r"^(?: (?:me|us|again|here|please|number|this|my|anymore|calling|on|from|list))* (?:is|was|are|means|meant|happens|comes|came|does|"
    r"doesn't|did|didn't|became|hurts|and (?:cut|hung|slam|bang))\b|"
    r"^[^.!?;,]{0,20}, (?:that (?:is|was) (?:the|what|how)|it (?!is\b)[a-z]+s)\b", re.IGNORECASE)
#: What the speaker heard, in the words before the request.
_HEARD_BEFORE_RE = re.compile(
    r"\b(?:hear|hears|heard|hearing|sunna|sunta|sunti|sunte|suna|goes|barks?|face|faces|faced|used to|note|noted|tag|tagged|shouts?|shouted|screamed|yelled|rejections?|objections?)\b", re.IGNORECASE)
_RECOUNT_RE = re.compile(
    r"(?:^|[.,;]) *(?:and |the |then )?(?:first|second|third|fourth|next|last) (?:call|one|person)\b|"
    r"\bon the (?:first|second|next) call\b|\bevery (?:second |other |third )?(?:call|one|person) (?:is|was|says)\b|"
    r"\b[a-z]+ of them\b|\bgoes like this\b|\bcold call(?:s|ing)\b|\bbang\b|\bthen (?:silence|comes)\b|"
    r"(?<!i )\b(?:picks?|picked) up\b|\b(?:and|aur|then) (?:cut|cuts|hung up|hangs up|hang up|kaat diya|kaat dete|kaat deta)\b|"
    r", *cut\b|\b(?:uthaya|uthate|uthati|uthata)\b|\byou (?:dial|get|hear|smile|pitch|learn)\b|"
    r"\bi (?:just )?(?:dial|dialled|dialed|pitch|smile|thank)\b|\b(?:and|so) i (?:did|do)\b(?! not| n't)|"
    "\u0917\u094d\u0930\u093e\u0939\u0915|\u0915\u0938\u094d\u091f\u092e\u0930|\u0915\u094d\u0932\u093e\u0907\u0902\u091f|"
    "\u0909\u0938\u0928\u0947|\u0909\u0928\u094d\u0939\u094b\u0902\u0928\u0947|\u0928\u0947 (?:\u0915\u0939\u093e|\u092c\u094b\u0932\u093e)|"
    "\u092c\u094b\u0932(?:\u093e|\u0947|\u0940|\u0924)|\u0915\u0939\u0924\u0947|\u0932\u094b\u0917", re.IGNORECASE)


def _recounted(sentence: str) -> bool:
    if _RECOUNT_RE.search(sentence):
        return True
    for found in _REQUEST_RE.finditer(sentence):
        before = sentence[max(0, found.start() - 160):found.start()]
        if _SCENE_RE.search(before) and not _CALLED_ME_RE.search(before) and not _SO_PLEASE_RE.search(sentence):
            return True
        if (_RECOUNT_BEFORE_RE.search(before) or _HEARD_BEFORE_RE.search(before)
                or _RECOUNT_BEHIND_RE.search(sentence[found.end():])):
            return True
    return False


def _explained_behind(sentence: str) -> bool:
    return _POINTS_BACK_RE.search(sentence) is not None and _HEARD_FROM_OTHERS_RE.search(sentence) is not None


def _with_story(text: Any) -> list[tuple[str, bool, bool]]:
    """(sentence, told after other people were named, part of a scene with one
    of them). A story stays open until the speaker talks to us again."""
    sentences = re.findall(
        r"[^.!?;\n\u0964]+[.!?;\n\u0964]*", str(text or "").replace("\u2019", "'"))
    out: list[tuple[str, bool, bool]] = []
    named = customers = scene = ever = False
    for at, sentence in enumerate(sentences):
        after = _TOLD_US_RE.sub(" ", sentences[at + 1]) if at + 1 < len(sentences) else ""
        told_on = (ever and _GOES_ON_RE.search(after) is not None) or _explained_behind(after)
        told_on = told_on or (_REQUEST_RE.search(sentence) is not None and _recounted(_TOLD_US_RE.sub(" ", sentence)))
        out.append((sentence, named or told_on, scene or told_on))
        third = _THIRD_RE.search(sentence) is not None
        if _TO_US_RE.search(sentence) and not third and not _SAID_RE.search(_TOLD_US_RE.sub(" ", sentence)):
            named = customers = scene = False
            continue
        if not named and _CALLED_ME_RE.search(sentence) and not _CUSTOMERS_RE.search(sentence):
            continue
        opens = _SCENE_RE.search(sentence) is not None
        if not (named or opens or third or _SAID_RE.search(sentence)) and _MY_WORK_RE.search(sentence):
            continue
        customers = customers or opens or _CUSTOMERS_RE.search(sentence) is not None
        named = named or customers or any(
            one.search(sentence) for one in (_ANYBODY_RE, _OTHERS_RE, _OTHERS_HINDI_RE))
        scene = scene or opens or (customers and third)
        ever = ever or named
    return out


def without_told_scenes(text: Any) -> str:
    """The answer without the sentences of a scene the speaker tells about
    somebody else: "One lady picked up. She was busy. Stop calling me." """
    return " ".join(sentence.strip() for sentence, _, scene in _with_story(text) if not scene)


#: Phrases that order a stop on their own, and mean something else with more
#: words behind them ("leave me alone with a target and I will do it").
_LOOSE_ORDER_RE = re.compile(
    r"\b(?:leave (?:me|us) alone|(?:do not|don't|dont) want (?:[a-z']+ ){0,4}?(?:phone )?calls?|"
    r"stop (?:ringing|phoning|contacting|texting|messaging|bothering|disturbing|harassing)|quit calling)\b(.*)$", re.IGNORECASE)
_ORDER_TAIL_RE = re.compile(
    r"(?: (?:me|us|please|again|anymore|any more|ever|now|at all|to me|like this|sir|madam|ma'am|ji|yaar|na|okay|ok|"
    r"on (?:this|my) (?:number|phone)|(?:from|about)(?: (?:you|your|this|the|a)(?: [a-z']+)?)?|(?:you )?people|guys|every ?day|"
    r"so stop [a-z']+))*")
_NOT_AN_ORDER_RE = re.compile(r"\b(?:would|will|let|lets|have|had|has|i've|used to) (?:leave|stop|quit)\b", re.IGNORECASE)
#: "Don't call me an expert"; "phir call band kar diya" (I ended the call).
_NO_STOP_AT_ALL_RE = re.compile(
    r"\bcall (?:me|us) an? (?!second\b|third\b|hundred\b)|"
    r"\bband (?:karke|karta|karti|karte|kar (?:ke|diya|diye|di|deta|deti|dete))\b", re.IGNORECASE)


def _without_loose_phrases(sentence: str) -> str:
    """The sentence without the comma parts where such a phrase goes on."""
    kept = []
    for part in re.findall(r"[^,:]+[,:]*", sentence):
        loose = _LOOSE_ORDER_RE.search(" ".join(_tokens(part.lower())))
        if _NO_STOP_AT_ALL_RE.search(part):
            continue
        if not loose or (_ORDER_TAIL_RE.fullmatch(loose[1]) and not _NOT_AN_ORDER_RE.search(part)):
            kept.append(part)
    return "".join(kept)


#: What may stand in front of an order in a clause of its own.
_LEADS_IN_RE = re.compile(
    r"[ ,]*(?:(?:please|just|kindly|so|and|but|then|now|okay|ok|no|yes|sorry|look|listen|also|actually|really|sir|madam|ma'am|"
    r"hey|hello|enough|(?:can|could|will|would) you|you|people|guys|(?:i|we)(?= (?:do not|don't|dont))|mujhe|hume|dobara|phir|ab|aap|log|bas|again)[ ,]+)*", re.IGNORECASE)


def _order_of_its_own(sentence: str) -> bool:
    """"You told me it was one question, stop calling me now": the last clause
    is the order, and nobody else is named in the sentence."""
    if any(one.search(sentence) for one in (
            _OTHERS_RE, _OTHERS_HINDI_RE, _THIRD_RE, _ANYBODY_RE, _SCENE_RE, _CUSTOMERS_RE, _EVERYBODY_RE)):
        return False
    clauses = [part for part in re.split(r"[,:]| - ", sentence) if part.strip()]
    for clause in clauses[1:] if len(clauses) > 1 else clauses:
        found = _REQUEST_RE.search(clause)
        if (found and _LEADS_IN_RE.fullmatch(clause[:found.start()]) and not _SAID_RE.search(clause[found.start():])
                and asks_to_stop_calls(_without_loose_phrases(clause))):
            return True
    return False


def orders_a_stop(text: str, *, vetoes: tuple[re.Pattern[str], ...]) -> bool:
    """An order to stop the calls in an answer of any length, read sentence by
    sentence. ``vetoes``: the screening's own signs of reported speech. An
    order inside a story about other people is theirs: a false stop blocks a
    candidate for good, a missed one can still be said again."""
    for sentence, told, scene in _with_story(text):
        order = re.sub(r"\bthis is s?he\b", " ", _TOLD_US_RE.sub(" ", sentence), flags=re.IGNORECASE)
        if _ASKS_US_RE.search(sentence):
            order = order.replace("?", ".")
        plea = _SO_PLEASE_RE.search(order)
        if plea and not _SAID_RE.search(order) and not _OTHERS_RE.search(order):
            order = order[plea.start():]
        if not told and asks_to_stop_calls(_without_loose_phrases(order)) and not (
                any(veto.search(order) for veto in vetoes) or _OTHERS_HINDI_RE.search(order)
                or _MY_OWN_HABIT_RE.search(order) or _THEIR_WORDS_RE.search(order)):
            return True
        if not scene and (_order_of_its_own(sentence) or (not told and _THREAT_RE.search(sentence))):
            return True
    return False


#: Every word an order to us may be made of. Any other word in the sentence (a
#: customer, "heard", "was", a resume) and the words alone decide nothing.
_ORDER_WORDS = frozenset(
    "please just kindly so and but then now ok okay no yes yeah sorry look listen also actually really seriously sir madam ma'am hey "
    "hello enough yaar you your can could will would people guys team company i we i'm i've am have me us my do don't dont not never "
    "ever dare stop quit call calls calling called phone phoning ring ringing contact contacting contacted message messaging text "
    "texting again anymore any more this these such those number here on from list the records database remove delete erase take off "
    "block unsubscribe lose want wish like to get receive be at all thank thanks bye goodbye interested told said asked already leave "
    "alone bother bothering disturb disturbing harassing for good every day mujhe hume humein dobara phir se kabhi bhi aage ab mat na "
    "bhai nahi karo karna kare karein kijiye kijiyega kiya kar band mera hamara hata do dijiye dijiyega apni aapki aap log is iss pe par ko "
    "ki roz bas ye yeh yah about haan haanji ji han put add register mark place dnd dnc registry".split())
#: The same words in Devanagari.
_ORDER_WORDS_HINDI = frozenset((
    "\u0915\u0943\u092a\u092f\u093e \u092a\u094d\u0932\u0940\u091c \u092a\u094d\u0932\u0940\u091c\u093c "
    "\u092e\u0941\u091d\u0947 \u092e\u0941\u091d\u0915\u094b \u0939\u092e\u0947\u0902 \u0939\u092e\u0915\u094b "
    "\u092e\u0947\u0930\u093e \u092e\u0947\u0930\u0947 \u0939\u092e\u093e\u0930\u093e \u0928\u0902\u092c\u0930 "
    "\u0928\u092e\u094d\u092c\u0930 \u0915\u094b \u092a\u0930 \u0938\u0947 \u0926\u094b\u092c\u093e\u0930\u093e "
    "\u0926\u0941\u092c\u093e\u0930\u093e \u092b\u093f\u0930 \u0935\u093e\u092a\u0938 \u0915\u092d\u0940 \u092d\u0940 "
    "\u0906\u0917\u0947 \u0905\u092c \u0914\u0930 \u092c\u0938 \u091c\u0940 \u092f\u0939 \u092f\u0947 \u0907\u0938 "
    "\u0905\u092a\u0928\u0940 \u0906\u092a\u0915\u0940 \u0932\u093f\u0938\u094d\u091f \u0915\u0949\u0932 \u0915\u093e\u0932 "
    "\u092b\u094b\u0928 \u092b\u093c\u094b\u0928 \u092e\u0924 \u0928 \u0928\u093e \u0928\u0939\u0940\u0902 "
    "\u0915\u0930\u0947\u0902 \u0915\u0930\u0947 \u0915\u0930\u094b \u0915\u0930\u0928\u093e \u0915\u0940\u091c\u093f\u090f "
    "\u0915\u0940\u091c\u093f\u092f\u0947 \u0915\u0940\u091c\u093f\u090f\u0917\u093e "
    "\u0915\u0940\u091c\u093f\u092f\u0947\u0917\u093e \u0915\u0930\u093f\u090f \u0915\u0930\u093f\u090f\u0917\u093e "
    "\u0915\u0930 \u092c\u0902\u0926 \u0939\u091f\u093e \u0939\u091f\u093e\u0913 \u0939\u091f\u093e\u0907\u090f "
    "\u0939\u091f\u093e\u090f\u0902 \u0926\u094b \u0926\u0947\u0902 \u0926\u0940\u091c\u093f\u090f "
    "\u0926\u0940\u091c\u093f\u092f\u0947 \u0926\u0940\u091c\u093f\u090f\u0917\u093e \u0921\u093f\u0932\u0940\u091f "
    "\u092c\u094d\u0932\u0949\u0915 \u0930\u093f\u092e\u0942\u0935 \u0906\u092a \u0932\u094b\u0917 \u0930\u094b\u091c\u093c "
    "\u0930\u094b\u091c \u0938\u0930 \u092e\u0948\u0921\u092e \u0927\u0928\u094d\u092f\u0935\u093e\u0926 \u0920\u0940\u0915 "
    "\u0939\u0948 \u0939\u0948\u0932\u094b \u0928\u092e\u0938\u094d\u0924\u0947 "
).split())


#: A reason or a courtesy of the caller's own that may stand beside the order,
#: word for word: single allowed words are what a story is made of too. The
#: outbound reader uses the same list; keep it in one place.
_OWN_JOB = r"(?:job|jobs|role|position|offer|interview|company|call|calls|screening|change)"
_OWN_APPLICATION = r"(?:application|candidature|candidacy|interview|screening|profile|name)"
OWN_CLAUSE = (
    r"(?:hello|bye|good bye|goodbye|good day|thanks?(?: you)?|no|yes|please|immediately|right now|leave me alone|if possible|"
    r"(?:can|could|will|would) you(?: please)?|mujhe|from (?:your|the) (?:list|system|records|database)|"
    r"(?:i am |we are )?(?:not (?:at all |very |really |so )?|no longer )(?:interested|looking)"
    r"(?: (?:in|for) (?:(?:(?:this|the|your|any|a|new) ){0,2}" + _OWN_JOB + r"|any of this|this|it|that))?(?: (?:any more|now|at all))?|"
    r"i (?:do not|no longer) (?:want|need) (?:(?:this|the|your|any|a) ){1,2}" + _OWN_JOB + r"|"
    r"i do not want to (?:continue|talk|proceed|do this(?: (?:interview|call|screening|conversation|test))?|speak)(?: to you| with you| any more)?|"
    r"(?:(?:i (?:want|wish|would like|have decided|am going|need) to|i'd like to|i will|i|let me|kindly) )?(?:withdraw|drop out|back out|pull out|opt out|cancel|quit)(?: (?:my|this|the) " + _OWN_APPLICATION + r")?"
    r"(?: (?:from|of|for) (?:(?:this|the|your|my) )?(?:whole |entire |hiring |interview |selection |recruitment )?(?:process|application|role|job|position|interview|screening|company))?(?: (?:now|please|today))?|"
    r"i am (?:withdrawing|dropping out|backing out|pulling out|opting out|cancelling|quitting)(?: (?:my|this|the) " + _OWN_APPLICATION + r")?(?: (?:from|of) (?:this|the|your) (?:process|application|role|job|position|interview))?|"
    r"i (?:have )?(?:already )?(?:took|accepted|accept) (?:a|an|another|some)(?: (?:new|better|other))? (?:job|role|offer|position)|i (?:have )?(?:already )?(?:got|been|am) (?:placed|selected|hired)(?: (?:somewhere|elsewhere))?(?: else)?|"
    r"i (?:have )?(?:already )?(?:have|got|found) (?:a|another) (?:new )?job (?:now|already)|i am (?:very |quite )?happy (?:in|with|at) my (?:(?:current|present|new) )?(?:job|company|role|work)|"
    r"i am not applying(?: (?:any more|for jobs|anywhere|now))*|"
    # The end of this talk, or a complaint about it.
    # ("Let's finish it now" is a wish to go on.)
    r"(?:let's|lets|let us) (?:(?:stop|end|leave|close|wrap)(?: (?:it|this|that|up|the call|this call|the interview|this interview))?(?: (?:here|now|there|at this|right here|right now))?|finish (?:(?:it |this )?here|(?:the|this) call(?: (?:here|now))?))|"
    r"(?:(?:just|please|kindly|i want to|i would like to|i'd like to|can we|we can) )?(?:end|stop|cut|finish|close|disconnect|leave) (?:(?:the|this) (?:call|interview|conversation|screening|talk|chat)|(?:it|this) (?:here|now))(?: (?:here|now|please|immediately|right now))?|hang up(?: now| please)?|"
    r"i do not (?:want|wish|have time|have the time) to (?:do|give|take|attend|have|finish|go on with|continue with|continue) (?:this|the|any|your|an)(?: more)? (?:interview|call|screening|conversation|talk|chat|test)s?(?: any more| now)?|"
    r"(?:this|it|you|you are|this call|this interview)(?: is| are)?(?: (?:just|only|really|all))* (?:wasting|a waste of|waste|wastes) (?:my |our |of )?time|do not waste (?:my|our) time|"
    r"(?:this|it|this call|this interview) is (?:(?:just|really|very|so|too|getting) )*(?:taking (?:(?:too|very|so) )?long|taking (?:too much|a lot of) time|too long|too much|boring|pointless|useless|nonsense|rubbish|enough)|"
    r"i (?:have no|do not have(?: any)?) time(?: for (?:this|it|that|your calls|these calls))?|i am (?:done|finished)(?: (?:with (?:this|it|you)|here|now|talking))?|i have to (?:go|leave)(?: now)?|"
    r"(?:mujhe )?(?:ye |yeh |koi )?(?:interview|baat) nahi (?:dena|deni|karna|karni)(?: hai)?|(?:mera )?(?:time|samay) (?:waste|barbaad|barbad|kharab) (?:ho raha|kar rahe|mat karo|mat kijiye)(?: (?:hai|ho|hain))?|(?:yahi|yahin|yahan) (?:khatam|band|rok) (?:karo|karte|kijiye|do|dijiye)(?: hain)?|"
    r"i (?:have )?(?:already )?(?:have|got|found|joined|taken) (?:a|an|another|some|something)"
    r"(?: (?:new|better|other))?(?: (?:job|company|offer))?|i (?:have )?(?:already )?joined somewhere|"
    r"i am (?:already )?(?:placed|employed|working (?:somewhere|elsewhere))|i (?:have )?changed my mind|"
    r"i am (?:(?:very|so|really) )?(?:fed up|sick|tired)(?: (?:of|with) (?:this|you|it|these calls|your calls))?|"
    r"i am (?:(?:very|so|really) )?(?:serious|busy|eating|driving|working|sleeping|travelling|unwell|at work|"
    r"in (?:a|the) (?:meeting|hospital)|having (?:my )?(?:lunch|dinner)|cutting the call|going to cut the call|"
    r"not (?:comfortable|happy)(?: with this)?)(?: about this| now)?|"
    r"(?:this|it) is (?:just |a |an )?(?:harassment|harassing|spam|fake|scam|fraud|waste of (?:my )?time|irritating|annoying|disturbing|"
    r"ridiculous)|(?:you|you people|you guys) are (?:harassing|disturbing|irritating|annoying|troubling|wasting)(?: (?:me|us|my time))?|"
    r"(?:that|this) (?:is|was) my (?:final|last) (?:word|answer|decision|warning)|(?:that|this) is all|"
    r"(?:this|it) is the (?:second|third|fourth|fifth|sixth|tenth|last) (?:time|call)(?: today| this week| i got today)?|"
    r"(?:this|it) is my number|(?:this|it) is not (?:her|his) number|i am not (?:her|him)|wrong (?:number|person)|"
    r"(?:clearly|already|again|once|many times|last week|last time)|(?:that|this) is what|"
    r"my (?:father|mother|wife|husband|son|daughter) is (?:not|(?:very )?(?:sick|unwell))|my shift is starting|"
    r"i (?:did not|never) (?:apply|applied)(?: for this| anywhere| to you)?|you are not listening|"
    r"i do not like (?:this|robots|talking to (?:a |this )?(?:robot|machine|bot)s?)(?: robot| call)?|the salary is (?:too |very )?low|"
    r"i will (?:complain|report|block)(?: (?:you|this|it|this number|to the police|to trai))?|i have had enough|enough|"
    r"(?:main |mujhe )?(?:interested|interest) nahi(?: (?:hoon|hai))?|(?:mujhe )?(?:job|naukri|ye job) nahi chahiye|"
    r"(?:mujhe )?(?:job|naukri) (?:mil|lag) gayi(?: hai)?|main (?:already )?(?:bata|bola) (?:chuka|chuki|diya|di) (?:hoon|hai))"
)
_OWN_CLAUSE_FIRST_RE = re.compile(
    r"^ *(?:(?:and|so|because|but|or|otherwise|please|no|yes) ){0,3}(?:" + OWN_CLAUSE + r")(?= |$)")
_OWN_CLAUSE_LAST_RE = re.compile(
    r"(?:^| )(?:(?:and|so|because|but|or|otherwise|please|no|yes) ){0,3}(?:" + OWN_CLAUSE + r") *$")
#: Short forms as the list above spells them.
_WRITTEN_OUT = tuple((re.compile(short, re.IGNORECASE), full) for short, full in (
    (r"\b(?:don't|dont)\b", "do not"), (r"\b(?:didn't|didnt)\b", "did not"), (r"\bcan't\b", "can not"),
    (r"\bisn't\b", "is not"), (r"\baren't\b", "are not"), (r"\b(i)'m\b|\bim\b", "i am"), (r"'ve\b", " have"),
    (r"'re\b", " are"), (r"'ll\b", " will"), (r"\b(it|that|this)'s\b", r"\1 is"), (r"\banymore\b", "any more"),
    (r"\b(?:yeah|yep)\b", "yes"), (r"\bnahin\b", "nahi"), (r"\bhun?\b", "hoon")))
_ON_THE_LIST_RE = re.compile(
    r"\b(?:put|add|register|mark|place) (?:me|us|my (?:phone |mobile )?number|this number) (?:[\w']+ ){0,4}?"
    r"(?:do[- ]not[- ](?:call|contact)|don't[- ]call|dnd|dnc|no[- ]call)\b", re.IGNORECASE)
_I_PUT_RE = re.compile(r"\b(?:i|we)(?:'ve| have)?(?: already)? (?:put|add|register|mark|place)\b", re.IGNORECASE)


def asks_for_the_list(text: Any) -> bool:
    """"Put me on the do not call list."""
    said = str(text or "").replace("\u2019", "'")
    return _ON_THE_LIST_RE.search(said) is not None and _I_PUT_RE.search(said) is None


#: A sentence beside the order that says more than courtesy ("I get this", "all
#: this") tells something, however small its words are.
_TELLS_RE = re.compile(r"\b(?:i|we|get|receive|all|(?<!thank )you)\b")
_I_SAID_IT_RE = re.compile(
    r" *(?:(?:and|so|because|but|please|no|yes|look|listen|sir|madam) ){0,3}(?:i|we)(?: have)?(?: already)? (?:said|told|asked|tell)(?: (?:you|it|this|that|already|again|now))* *")


def _order_words_only(part: str) -> bool:
    if not all(word in _ORDER_WORDS or word in _ORDER_WORDS_HINDI for word in re.findall(r"[^\s\-\"]+", part)):
        return False
    return (_TELLS_RE.search(part) is None or _I_SAID_IT_RE.fullmatch(part) is not None
            or _SOUNDS_LIKE_A_STOP_RE.search(part) is not None or asks_to_stop_calls(part) or asks_for_the_list(part))


def nothing_but_the_order(text: Any) -> bool:
    """Is the WHOLE turn an order to us, with at most a plain reason of the
    caller's own beside it? A story whose teller pauses behind the quoted words
    must not count, so its last sentence alone never does."""
    said = " ".join(str(text or "").replace("\u2019", "'").lower().split())
    if not (asks_to_stop_calls(said) or asks_for_the_list(said)):
        return False
    full = said
    for short, long in _WRITTEN_OUT:
        full = short.sub(long, full)
    for part in re.split(r"[.,!?;:\u0964]+", full):
        for _ in range(3):
            if _order_words_only(part):
                break
            shorter = _OWN_CLAUSE_LAST_RE.sub("", _OWN_CLAUSE_FIRST_RE.sub("", part, count=1), count=1)
            if shorter == part:
                return False
            part = shorter
        if not _order_words_only(part):
            return False
    return True


_CALL_WORDS = r"(?:call|calls|calling|called|phone|phoned|phoning|ring|rung|ringing|contact|contacted|contacting|message|messages|disturb|bother)"
_HINDI_CALL = "(?:\u0915\u0949\u0932|\u0915\u093e\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928|\u095e\u094b\u0928)"
#: Anything that sounds like a wish to hear no more from us. Wide on purpose:
#: it only ever costs the confirmation question, twice in a call at most.
_SOUNDS_LIKE_A_STOP_RE = re.compile(
    r"\b(?:on|in|to|into|onto) (?:your |the |a )?(?:\w+ )?(?:do[- ]not[- ](?:call|contact|disturb)|don't[- ]call|dnd|dnc|no[- ]call) (?:list|registry|register|service)\b|"
    r"\b(?:put|add|register|mark|place) (?:me|my number|this number) (?:\w+ ){0,3}(?:dnd|dnc|do not (?:call|contact|disturb))\b|"
    r"\b(?:no|any|further|these|such|your|stop (?:all|the)) (?:\w+ )?(?:phone )?calls (?:from (?:you|your|this)|to (?:me|this|my)|please|again|anymore|any more|"
    r"in (?:the )?future)\b|(?:^|[.,;!] *|\b(?:want|and|so|but|please) )no (?:more|further) (?:phone )?calls?\b|"
    r"\b(?:enough|end|stop|with) (?:of |with |to )?(?:these|your|all these|the|all the) (?:\w+ )?calls\b|"
    r"\b(?:not|never|n't)(?: \w+){0,4} (?:be|get|being|getting) (?:called|contacted|phoned|rung|disturbed|bothered)\b|"
    r"\b(?:my|this|mera|mere|hamara|yeh|ye) (?:\w+ )?(?:number|details|name|contact|data)\b(?: [\w']+){0,6} "
    r"(?:off|out of|removed|deleted|erased|blocked|taken (?:off|out)|hata\w*|nikal\w*|mita\w*|delete|remove|block|erase)\b|"
    r"\b(?:remove|delete|erase|block|forget|lose|take|scrap|clear|drop|strike)(?: \w+)? (?:me|my|this|mera)(?: (?!resume|cv|profile)\w+)?(?: \w+)? "
    r"(?:number|details|contact|data|off|from (?:your|the|this)|out of)\b|"
    r"\b(?:stop|quit|cease|avoid|refrain from|enough)(?: \w+){0,2} "
    r"(?:calling|phoning|ringing|contacting|messaging|bothering|disturbing|harassing|troubling)(?: (?:me|us|here|this|my|again|please|now)\b(?! names)|$|[.,!;])|"
    rf"\b(?:do not|don't|dont|never|not to|without)(?: (?:ever|you|dare|please|kindly|want|you to|to|anyone|to be))* {_CALL_WORDS} "
    r"(?:me|us|my|here|again|on this|this number|anymore|any more)\b|"
    r"\b(?:call|phone|contact|ring) (?:me|us|here|this number)(?: \w+){0,2} (?:again|anymore|any more|once more)\b.{0,40}"
    r"\b(?:complain\w*|complaint|police|legal|report|sue|court|consumer|trai)\b|"
    r"\b(?:i'll|i will|i am going to|i'm going to|going to|have to) (?:\w+ )?(?:complain|report (?:you|this|your)|sue|file a|lodge a|go to the police|"
    r"call the police|take legal)\b|(?<!would )(?<!to )\bleave (?:me|us) (?:alone|in peace)\b(?! with)|\bunsubscribe\b|\bopt(?:ing)?[- ]out\b|"
    r"\bnot interested\b.{0,40}\b(?:stop|don't|do not|never)\b.{0,20}\bcall\w*|"
    r"\b(?:call|calls|phone|fone|contact|message)(?: (?:karna|mujhe|aap|please|ab|dobara|phir|yahan|is number pe))* (?:mat|na|nahi|nahin|band)"
    r"(?: (?:hi|bhi|se))? (?:kar\w*|ki\w*|kij\w*|aan\w*|chahi\w*|ho\w*|do|diya)\b|"
    r"\b(?:mat|na|nahi) (?:call|phone|fone|contact) (?:kar\w*|kij\w*|kiya)\b|\bpareshan (?:mat|na)\b|"
    + _HINDI_CALL + "(?: \\S+){0,3} (?:\u092e\u0924|\u0928|\u0928\u093e|\u0928\u0939\u0940\u0902|\u092c\u0902\u0926)(?: |$)|"
    "(?:\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930)(?: \\S+){0,5} (?:\u0939\u091f\u093e|\u0921\u093f\u0932\u0940\u091f|\u0928\u093f\u0915\u093e\u0932|\u092c\u094d\u0932\u0949\u0915|\u092e\u093f\u091f\u093e)|"
    "\u092a\u0930\u0947\u0936\u093e\u0928 (?:\u092e\u0924|\u0928)", re.IGNORECASE)
#: The speaker's own work: "I never call again", "we don't call them again".
_MY_OWN_CALLS_RE = re.compile(
    r"\b(?:i|we)(?: (?:would|will|usually|always|also|just|then|should|can))* (?:do not|don't|dont|never|stop|quit|remove|delete|block)(?: ever)? "
    r"(?:call|calling|phone|contact|contacting|message|bother|disturb|the|that|this|their|his|her)\b|"
    r"\b(?:main|hum) (?:\w+ ){0,6}?(?:call|phone) band kar", re.IGNORECASE)


def sounds_like_a_stop(text: Any) -> bool:
    """Worth the question "stop here, or carry on?" on an inbound call."""
    here = re.sub(r"\bthe wrong number\b", "this wrong number", without_keep_requests(text), flags=re.IGNORECASE)
    said = " ".join(without_wrong_number(here).replace("\u2019", "'").split())
    return _SOUNDS_LIKE_A_STOP_RE.search(_MY_OWN_CALLS_RE.sub(
        " ", _CUTS_THE_CALL_RE.sub(" ", without_a_passing_no(said)))) is not None


def tells_of_others(text: Any) -> bool:
    """Somebody else is in the reply ("the customer told me to stop")."""
    said = str(text or "")
    return any(one.search(said) for one in (
        _OTHERS_RE, _OTHERS_HINDI_RE, _THIRD_RE, _CUSTOMERS_RE, _SCENE_RE, _ANYBODY_RE))


# ── the name on record ───────────────────────────────────────────────
#
# "K. S. Rahul", "Mohd Irfan", "Dr Priya": nobody calls themselves K, Mohd or
# Dr. The first real part is what we say; any real part is their name.

_TITLES = frozenset("mr mrs ms miss mx dr doctor prof professor er engr md mohd muhd adv capt smt".split())


def record_names(candidate_name: Any) -> tuple[str, ...]:
    """The real parts of the name on record, first the one we speak."""
    import phone  # noqa: PLC0415 — no cycle at call time

    if not isinstance(candidate_name, str):
        return ()
    parts = [phone.phone_safe_first_name(part) for part in candidate_name.split()]
    parts = [part for part in parts if part]
    real = [part for part in parts if part.lower() not in _TITLES and not re.fullmatch(r"\w(?:\.\w)*", part)
            and not (len(part) == 2 and part.isupper() and len(parts) > 1 and not all(p.isupper() for p in parts))]
    if real:
        return tuple(real)
    first = phone.phone_safe_first_name(candidate_name)
    return (first,) if first else ()


def _names(record: Any) -> tuple[str, ...]:
    """Lower-case names from `record_names`, or from one plain name."""
    given = record if isinstance(record, (tuple, list)) else (record,)
    return tuple(name for name in (" ".join(str(n or "").lower().split()) for n in given) if name)


def _any_name(names: tuple[str, ...]) -> str:
    return "(?:" + "|".join(re.escape(name) for name in names) + ")" if names else "(?!)"


def _sound(name: str) -> str:
    """One spelling for the ways a transcript writes the same name (Preeya, Pooja)."""
    out = re.sub(r"[^a-z]", "", name.lower())
    for a, b in (("ee", "i"), ("oo", "u"), ("aa", "a"), ("ph", "f"), ("w", "v"), ("y", "i")):
        out = out.replace(a, b)
    return re.sub(r"(.)\1+", r"\1", re.sub(r"(?<=[bcdgjkpt])h", "", out))


def _is_named(given: Optional[str], names: tuple[str, ...]) -> bool:
    return bool(given) and any(_sound(given or "") == _sound(name) != "" for name in names)


def _is_first_name(given: str, words: str, names: tuple[str, ...]) -> bool:
    """Is it the first name on record, or the family name with the first name
    right behind it ("Sharma Priya")?"""
    behind = re.search(rf"\b{re.escape(given)} (\w+)", words)
    return _is_named(given, names[:1]) or bool(
        behind and _is_named(given, names) and _is_named(behind.group(1), names[:1]))


def _close_to(given: str, names: tuple[str, ...]) -> bool:
    import phone  # noqa: PLC0415 — the name-variant check; no cycle at call time

    token = phone._normalize_name_token(given)
    return any(phone._names_are_variant(token, phone._normalize_name_token(name)) for name in names)


#: What people add to a name: "Priya aunty" may be Priya or somebody else's
#: aunt, "Priya residence" is a house.
_CALLED_SO = r"(?:aunty|auntie|aunt|uncle|didi|bhaiya|bhabhi|bhai|residence|house|home|office|clinic|niwas)"


def name_in_doubt(text: Any, record: Any) -> bool:
    """A relation or a place right behind the name: unclear, so we ask once more."""
    said = " ".join(str(text or "").lower().split())
    return re.search(rf"\b{_any_name(_names(record))} {_CALLED_SO}(?= (?:speaking|here|this side|se|hoon|hun|bol)\b|[.,!?]|$)", said) is not None


def _their_relative(names: tuple[str, ...]) -> str:
    """"Priya's father", "Priya Sharma's husband", "priyas mother", "Priya ki mummy"."""
    return rf"\b{_any_name(names)}(?! {_CALLED_SO}\b)(?:'?s)?(?: (?!ka|ki|ke)[a-z]+'?s)?(?: (?:ka|ki|ke))? (?:\w+ )?{_RELATIVE}\b"


def _name_like(token: str) -> bool:
    return token.isascii() and token.isalpha() and 2 <= len(token) <= 20 and token not in _STOP


def _without_titles(tokens: list[str]) -> list[str]:
    while len(tokens) > 1 and tokens[0] in _TITLES:
        tokens = tokens[1:]
    return tokens


def _name_in(joined: str) -> Optional[str]:
    """The name one statement gives as the speaker's own ("this is X", "X
    speaking", "X bol rahi hoon"), lower case, or None."""
    trailer = _TRAILER_RE.match(joined)
    if trailer:
        said = _without_titles(trailer.group("name").split())
        if said and all(_name_like(t) for t in said) and not _RELATIVE_WORD_RE.fullmatch(said[-1]):
            return said[0]
    hindi = _HINDI_SELF_RE.match(joined)
    if hindi and _name_like(hindi.group("name")):
        return hindi.group("name")
    lead = _LEAD_IN_RE.search(joined)
    if lead:
        rest = _without_titles(lead.group("rest").split())
        while rest and len(rest[0]) == 1 and rest[0] not in _STOP:
            rest.pop(0)  # an initial: "S Priya"
        if (rest and _name_like(rest[0]) and not rest[0].endswith("ing")
                and not (len(rest) > 1 and (rest[1] in _AFTER_NAME or _RELATIVE_WORD_RE.fullmatch(rest[1])))):
            return rest[0]
    return None


def _given_name(segments: list[tuple[list[str], bool]]) -> tuple[Optional[str], bool]:
    """``(name, bare)``: the name the caller gives as their own, or None.
    ``bare`` when the reply is only the name, which may also be a greeting."""
    for tokens, question in segments:
        name = None if question else _name_in(" ".join(tokens))
        if name:
            return name, False
    if segments and not any(question for _, question in segments):
        whole = [t for tokens, _ in segments for t in tokens]
        if 1 <= len(whole) <= 2 and all(_name_like(t) for t in whole) and not (
                len(whole) == 2 and (whole[1] in _AFTER_NAME or _RELATIVE_WORD_RE.fullmatch(whole[1]))):
            return whole[0], True
    return None, False


def read_caller_name(text: Any, record_first_name: Any) -> tuple[str, Optional[str]]:
    """``(kind, name)`` of the caller's reply to "Who's this?".

    ``record_first_name``: one name, or `record_names`. ``match`` only when the
    caller gives, as their own, the first name on record. The family name
    alone, a name that is merely close, a greeting ("Hello Priya"), or a name with
    somebody else in the same reply is not one. Every other kind costs one
    closed question, never a verdict."""
    segments = _segments(text)
    raw = str(text or "")
    if not segments:
        # Only a letter in another script is something said that we cannot read.
        return (NAME_UNCLEAR if any(ord(ch) > 127 and ch.isalpha() for ch in raw) else NAME_NONE), None
    name, bare = _given_name(segments)
    names = _names(record_first_name)
    words = " ".join(_tokens(raw.lower().replace("\u2019", "'")))
    if re.search(_their_relative(names), words):
        return NAME_OTHER, None
    if name_in_doubt(text, names):
        return NAME_UNCLEAR, name
    if name is not None:
        if _is_named(name, names):
            # The family name alone may be the father's.
            own = _is_first_name(name, words, names)
            return (NAME_MATCH if own and not _name_in_doubt(raw, name, bare) else NAME_UNCLEAR), name
        return (NAME_VARIANT if _close_to(name, names) else NAME_OTHER), name
    if _ASKS_BACK_RE.search(raw.lower()) and not reply_needs_judge(text):
        return NAME_NONE, None
    return NAME_UNCLEAR, None


def _name_in_doubt(raw: str, name: str, bare: bool) -> bool:
    """The right name, but perhaps not the speaker's: a greeting in front of a
    bare name, somebody else in the reply, or a "no" after the name."""
    words = _tokens(raw.lower().replace("\u2019", "'"))
    if name not in words:
        return True
    at = words.index(name)
    if bare and not set(words[:at]) <= {"um", "uh", "hmm", "oh", "so", "well", "it's", "its"}:
        return True
    clean = " ".join(words)
    return bool(
        _THIRD_PERSON_RE.search(clean) or re.search(rf"\b{_RELATIVE}\b", clean) or _name_is_somebody(clean, (name,))
        or re.search(rf"\b{_NO_WORD}\b", " ".join(words[at + 1:])))


# ── "another time", or only our missed call? ──────────────────────────
#
# The shared classifier reads every "call back" as a wish for another time. On
# a call they made it is mostly the reason they rang: "I saw a missed call, so
# I called back".

_NOT_A_TIME = (r"(?!\s+(?:later|tomorrow|tonight|in the|in a|in an|after|at|around|by|some|another|when|once|on "
               r"(?:mon|tues|wednes|thurs|fri|satur|sun)day|next|this (?:morning|afternoon|evening)))")
_RETURNS_CALL_RE = re.compile(
    r"\b(?<!can )(?<!could )(?<!may )(?<!shall )(?<!should )(?:i'm|i'd|i've|i|we're|we|main|mai)\b"
    r"(?:(?!\b(?:you|will|ll|can|can't|cannot|later|tomorrow|busy|driving|please)\b)[^.,!?;]){0,160}?"
    rf"\bcall(?:ing|ed)?\s+(?:(?:you|this number|the number|on this number|it|them)\s+)?back\b{_NOT_A_TIME}|"
    rf"\b(?:calling|called)\s+(?:(?:you|this number|the number|it)\s+)?back\b{_NOT_A_TIME}|"
    rf"\bthought\s+(?:that\s+)?(?:i'll|i will)\s+call\s+(?:(?:you|this number|the number|it)\s+)?back\b{_NOT_A_TIME}|"
    r"\bcall\s+back\s+(?:kiya|kar\s+(?:raha|rahi|rahe|liya|diya))\b|"
    r"\bsoch(?:a|i|e|te|ta|ti)\b(?:(?!\b(?:baad|kal|shaam|subah|raat|parso)\b)[^.!?;]){0,160}?\b(?:call|phone)\s+(?:back\s+|wapas\s+)?"
    r"(?:kar\s+(?:doon|doo|dun|du|loon|loo|lun|lu|leta|leti|dete|deti|deta)|karoon|karu|karun)\b|"
    r"\breturn(?:ing|ed)?\s+(?:your|a|the|this|that)\s+(?:missed\s+)?call\b|"
    r"\bi was (?:(?:really|very|a bit|just)\s+)?(?:busy|driving|occupied|travell?ing|sleeping|in (?:a|another|my) "
    r"(?:meeting|class|call))\b", re.IGNORECASE)
_MISSED_CALL_RE = re.compile(
    r"\bmissed (?:(?:a|your|the|this|that) )?call\b|\byou (?:had |have |just )?called me\b|"
    r"\b(?:were )?you (?:were )?(?:trying to call|calling) me\b|\b(?:call|phone) (?:kiya|aaya|aya|aayi) (?:tha|thi|hai)\b|"
    r"\bwapas (?:call|phone) kar (?:raha|rahi|leta|leti|liya)\b", re.IGNORECASE)
_STILL_BUSY_RE = re.compile(
    r"\b(?:busy|driving|later|meeting|tomorrow|tonight|hurry|tied up|not now|not right now|can't talk|cannot talk|"
    r"can't speak|another time|other time|better time|bad time|good time|baad|not free|not available|"
    r"(?:gaadi|gadi|bike|car|scooty) chala\w*|drive kar|class (?:mein|me))\b",
    re.IGNORECASE)
#: A plain wish for another time that the shared classifier may miss.
_LATER_RE = re.compile(
    r"(?:\bcall (?:me|us|back|me back|us back) |(?:^|[,.;!] *|\bplease )call )(?:(?:later|tomorrow|tonight|another time|"
    r"some other time)\b|"
    r"(?:in the (?:morning|afternoon|evening)|(?:after|around|at|by|on) \w+)\b)|"
    r"(?<!not a )\bbad time\b|\b(?:not a|isn't a|not the) (?:good |right |best )?time\b|"
    r"\b(?:i'm|i am) (?:(?:a bit|bit|really|very|quite|just|currently|still) )?(?:driving|busy|tied up|in a meeting|in a class)\b|"
    r"\b(?:baad (?:mein|me)|shaam ko|kal) (?:call|phone)\b|"
    r"\b(?:busy|(?:meeting|class|traffic) (?:mein|me)|(?:(?:gaadi|gadi|bike|car|scooty) chala|drive kar) (?:raha|rahi)) "
    r"(?:hoon|hun|hu)\b", re.IGNORECASE)
_NOW_IS_FINE_RE = re.compile(
    r"\bnow(?:'s| is| would be) (?:a )?(?:fine|good|okay|ok|great|perfect|alright)\b|"
    r"\b(?<!not )(?<!isn't )(?:free|available) (?:right )?now\b|\b(?:i|we) can (?:talk|speak) (?:right )?now\b|"
    r"(?<!think )\b(?:let's|let us|we can|i can|you can|can we) (?:do (?:it|this|the (?:call|interview|screening))|talk|speak|"
    r"start|begin|continue|carry on|go) (?:it )?(?:right )?now\b|"
    r"\bnot a bad time\b|\b(?:right )?now works\b|\b(?<!don't )(?<!not )(?:go ahead|carry on)\b", re.IGNORECASE)


def without_returned_call(text: Any) -> str:
    """The reply without what it says about returning our call, or the past."""
    return _RETURNS_CALL_RE.sub(" ", str(text or "").replace("\u2019", "'"))


_ABHI_FINE_RE = re.compile(
    r"\babhi (?:(?:toh|to|main|mai|hi|bhi|is|am|hum|i'm|i am) )*(?:fine|okay|ok|theek|thik|sahi|free|available|chalega|"
    r"possible)\b(?! (?:nahi|nahin|na|nai)\b)|"
    r"\b(?:baat|bat) (?:kar (?:sakte|sakta|sakti|lo|lijiye|lete|lijiyega)|karo|kariye|kijiye|karte)\b(?! (?:nahi|nahin)\b)",
    re.IGNORECASE)
_HINDI_TIME_RE = re.compile(r"\b(?:baad|kal|shaam|subah|raat|dopahar|parso|baje|din|hafte)\b|\d", re.IGNORECASE)


_HINDI_NO_LATER_CALL_RE = re.compile(
    r"\b(?:(?:baad (?:mein|me)|kal|shaam ko|phir(?: se)?|dobara|dubara|wapas) (?:\w+ ){0,2})(?:call|phone|fone) (?:mat|na) (?:kar\w*|kij\w*|kiya \w+)|"
    "(?:\u092c\u093e\u0926 \u092e\u0947\u0902|\u0915\u0932|\u092b\u093f\u0930(?: \u0938\u0947)?|\u0926\u094b\u092c\u093e\u0930\u093e|\u0926\u0941\u092c\u093e\u0930\u093e|\u0935\u093e\u092a\u0938) (?:\\S+ ){0,2}?(?:\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928) (?:\u092e\u0924|\u0928|\u0928\u093e) \\S+", re.IGNORECASE)
_HINDI_NOW_RE = re.compile(
    r"\babhi (?:(?!nahi\b|nahin\b|mat\b|na\b|call\b|phone\b|fone\b|busy\b|bol raha|bol rahi)\w+ ){0,3}?"
    r"(?:boliye|bolo|boliyega|bataiye|batao|bata do|baat|baatein|puchiye|pucho|poochiye|poocho|kar lo|kar lijiye|kar lete|shuru|free|theek|sahi)\b"
    r"(?! (?:\w+ )?(?:nahi|nahin|mat|na)\b)|\b(?:main|mai|mein|hum) (?:abhi )?(?:bilkul )?free (?:hoon|hun|hu|hain|hai)\b|"
    "\u0905\u092d\u0940 (?:(?!\u0928\u0939\u0940\u0902|\u092e\u0924|\u0928 |\u0928\u093e |\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928|\u0935\u094d\u092f\u0938\u094d\u0924|\u092c\u093f\u091c\u0940)\\S+ ){0,3}?(?:\u092c\u094b\u0932\u093f\u090f|\u092c\u094b\u0932\u093f\u092f\u0947|\u092c\u094b\u0932\u094b|\u092c\u0924\u093e\u0907\u090f|\u092c\u0924\u093e\u0907\u092f\u0947|\u092c\u0924\u093e\u0913|\u092c\u093e\u0924|\u092a\u0942\u091b\u093f\u090f|\u092a\u0942\u091b\u094b|\u0915\u0930 \u0932\u094b|\u0915\u0930 \u0932\u0940\u091c\u093f\u090f|\u0915\u0930 \u0932\u0947\u0924\u0947|\u0936\u0941\u0930\u0942|\u092b\u094d\u0930\u0940|\u092b\u093c\u094d\u0930\u0940|\u0920\u0940\u0915)"
    "(?! (?:\\S+ )?(?:\u0928\u0939\u0940\u0902|\u092e\u0924))|(?:\u092e\u0948\u0902|\u0939\u092e) (?:\u0905\u092d\u0940 )?(?:\u092b\u094d\u0930\u0940|\u092b\u093c\u094d\u0930\u0940|\u0916\u093e\u0932\u0940) (?:\u0939\u0942\u0901|\u0939\u0942\u0902|\u0939\u0948\u0902)", re.IGNORECASE)


def _abhi_is_fine(said: str) -> bool:
    """"Abhi toh main free hoon", "aap baat karo na", with no other time in it."""
    said = _HINDI_NO_LATER_CALL_RE.sub(" ", said)
    if _HINDI_NOW_RE.search(said) and not (_HINDI_TIME_RE.search(said) or _STILL_BUSY_RE.search(said)):
        return True
    return _ABHI_FINE_RE.search(said) is not None and not (
        _HINDI_TIME_RE.search(said) or _STILL_BUSY_RE.search(said))


_ONLY_NOW_RE = re.compile(
    r"(?:(?:no|nahi|nahin|yes|haan|arre|actually|just|ok|okay|right|let's|lets|do it|talk|please|only|itself|hi|"
    r"baat|karo|karte|hain|na|sure|we can|i can|can we|speak|do|this|it) )*(?:now|abhi)"
    r"(?: (?:only|itself|please|hi|baat|karo|kar|lo|lijiye|lete|karte|hain|na|is|ok|okay|fine|theek|hai|sir|madam|ma'am))*")


def takes_the_call_now(text: Any) -> bool:
    """In the call-back talk: they would rather talk now ("no, now is fine").
    "Yes, go ahead" is not enough: it accepts the time that was offered."""
    said = " ".join(str(text or "").replace("\u2019", "'").split())
    if _order_after_now(said):
        return False
    if _ONLY_NOW_RE.fullmatch(" ".join(_tokens(said.lower()))):
        return True
    parts = [" ".join(_tokens(part)) for part in re.split(r"[.,!?;:]", said.lower()) if part.strip()]
    if len(parts) > 1 and any(_ONLY_NOW_RE.fullmatch(part) and part not in ("now", "abhi", "no now", "just now", "right now")
                              for part in parts) and "?" not in said and not (
            _STILL_BUSY_RE.search(said) or _HINDI_TIME_RE.search(said) or re.search(r"\bnot\b|n't\b", said.lower())):
        return True
    without = re.sub(r"\b(?:go ahead|carry on)\b", " ", said, flags=re.IGNORECASE)
    return says_now_is_fine(without)


def says_now_is_fine(text: Any) -> bool:
    """"Now is fine, go ahead", unless another time is asked for after it:
    "I'm free now, but could you call me tomorrow?"."""
    said = str(text or "").replace("\u2019", "'")
    found = list(_NOW_IS_FINE_RE.finditer(said))
    if not found:
        return _abhi_is_fine(said)
    after = re.sub(r"\bnot (?:busy|driving)\b|\b(?:do not|don't|dont|never|no need to) (?:call|phone|ring)(?: me| us)?(?: back)?(?: later)?\b", " ",
                   said[found[-1].end():], flags=re.IGNORECASE)
    return not _STILL_BUSY_RE.search(after)


def would_rather_talk_now(text: Any) -> bool:
    """"Don't call again, let's talk now": no stop, unless they also ask to be
    removed or say that they are not interested."""
    return (says_now_is_fine(text) or takes_the_call_now(text)) and not (
        asks_for_the_list(text) or _REMOVE_OR_REFUSE_RE.search(str(text or "").replace("\u2019", "'")))


_REMOVE_OR_REFUSE_RE = re.compile(
    r"\b(?:remove|delete|block|erase|unsubscribe|hata\w*|take me off|never|ever|stop|quit|band karo|not interested|"
    r"after (?:today|tomorrow|this)|from (?:now|today|tomorrow)|"
    r"nahi chahiye|interest nahi|interested nahi)\b|\u0939\u091f\u093e|\u0928\u0939\u0940\u0902 \u091a\u093e\u0939\u093f\u090f", re.IGNORECASE)


def wants_another_time(text: Any, *, read_as_callback: bool, judged_busy: bool) -> bool:
    """Is this a wish for another time? ``read_as_callback``: our own reading
    (`inbound_reader`); ``judged_busy``: the judge's. The judge alone does not
    turn "I had a missed call from you" into one."""
    if says_now_is_fine(text) or not (read_as_callback or judged_busy):
        return False
    if read_as_callback:
        return True
    rest = without_returned_call(text)
    about_our_call = rest != str(text or "").replace("\u2019", "'") or _MISSED_CALL_RE.search(rest)
    return not about_our_call or bool(_STILL_BUSY_RE.search(rest))


#: "You keep calling the wrong person, stop it": no full order, and yet one,
#: when the whole turn is the complaint said as a fact and a bare stop. With any
#: other word in it (a yes, a name, "I thought", "not a wrong number") it is
#: none: an opt-out is for good.
_WRONG_ONE = (
    r"(?:(?:(?:this|it|that) is|its|thats|it s|that s|you have|you ve|youve|you)(?: got| reached)?(?: again)? (?:(?:a|the) )?"
    r"|(?:you|you are|you re|youre)(?: always| again)?(?: keep| kept)?(?: on)? (?:call|calling|called|dialing|dialling|dialed|dialled) (?:(?:me|us) )?(?:(?:a|the) )?)?"
    r"wrong (?:number|person)(?: again| always| every day| every time| all the time)*"
    r"|(?:(?:ye|yeh|yah|aap|aap ne) )?(?:(?:baar baar|roz|phir se) )?(?:wrong|galat|ghalat) (?:number|nambar|person|aadmi)(?: (?:par|pe|ko))?"
    r"(?: (?:baar baar|roz|phir se))?(?: hai| (?:call|phone) (?:kar rahe|kar rahi|karte|karti) (?:ho|hain))?"
    "|(?:(?:\u092f\u0939|\u092f\u0947|\u0906\u092a) )?(?:(?:\u092c\u093e\u0930 \u092c\u093e\u0930|\u0930\u094b\u091c\u093c|\u0930\u094b\u091c|\u092b\u093f\u0930 \u0938\u0947) )?(?:\u0917\u0932\u0924|\u0917\u093c\u0932\u0924|\u0930\u0949\u0928\u094d\u0917|\u0930\u0949\u0902\u0917|\u0930\u093e\u0902\u0917) (?:\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930|\u0906\u0926\u092e\u0940)(?: (?:\u092a\u0930|\u0915\u094b))?"
    "(?: (?:\u092c\u093e\u0930 \u092c\u093e\u0930|\u0930\u094b\u091c\u093c|\u0930\u094b\u091c|\u092b\u093f\u0930 \u0938\u0947))?(?: \u0939\u0948| (?:\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928) (?:\u0915\u0930 \u0930\u0939\u0947|\u0915\u0930 \u0930\u0939\u0940|\u0915\u0930\u0924\u0947|\u0915\u0930\u0924\u0940) (?:\u0939\u094b|\u0939\u0948\u0902))?")
_BARE_STOP = (
    r"(?:stop(?: it| this)?|(?:(?:ye|yeh|yah|isko|ise) )?band (?:karo|kar do|kijiye|kar dijiye|karein)"
    "|(?:(?:\u092f\u0939|\u092f\u0947|\u0907\u0938\u0947|\u0907\u0938\u0915\u094b) )?(?:\u092c\u0902\u0926|\u092c\u0928\u094d\u0926) (?:\u0915\u0930\u094b|\u0915\u0930\u093f\u090f|\u0915\u0940\u091c\u093f\u090f|\u0915\u0940\u091c\u093f\u092f\u0947|\u0915\u0930\u0947\u0902|\u0915\u0930 \u0926\u094b|\u0915\u0930 \u0926\u0947\u0902|\u0915\u0930 \u0926\u0940\u091c\u093f\u090f|\u0915\u0930 \u0926\u0940\u091c\u093f\u092f\u0947))")
_KINDLY = "(?:(?:please|kindly|just|now|and|so|sir|madam|hello|bhai|yaar|ji|\u092a\u094d\u0932\u0940\u091c\u093c|\u092a\u094d\u0932\u0940\u091c|\u0915\u0943\u092a\u092f\u093e|\u092d\u093e\u0908|\u091c\u0940) )*"
_WRONG_ONE_AND_STOP_RE = re.compile(
    f"{_KINDLY}(?:(?:{_WRONG_ONE}) {_KINDLY}{_BARE_STOP}|{_BARE_STOP} {_KINDLY}(?:{_WRONG_ONE})) {_KINDLY}")


def _complains_of_a_wrong_number(text: Any) -> bool:
    said = str(text or "").lower()
    if "?" in said or len(said) > 200:
        return False
    return _WRONG_ONE_AND_STOP_RE.fullmatch(" ".join(re.split(r"[\s,.!;:'\u2019\u0964\u2026-]+", said)).strip() + " ") is not None


#: "Don't call this a wrong number": to call is to name something here.
_NAMING_RE = re.compile(
    r"\b(?:do not|don't|dont|never|stop|wouldn't|would not|can't|cannot|won't|shouldn't)(?: (?:ever|just|please|you|dare|to))* "
    r"call(?:ing)? (?:this|that|it|these|those|him|her|them|me|us|my \w+|the \w+|this (?:number|call|phone))(?: as)? "
    r"(?:an?|the wrong)\b(?! (?:second|third|fourth|hundred\w*|few|lot|couple|single|again|time)\b)(?: [\w'-]+){0,2}", re.IGNORECASE)


# "Remove my number": a time beside it changes nothing. A time belongs to
# "don't call me", never to a removal.
_A_RECORD = r"(?:(?:phone|mobile|contact|own|personal) )?(?:number|name|details?|contact|data|records?|info|information)"
_THEIR_LIST = r"(?: (?:off|from|out of|in|on|to)(?: (?:your|the|this|that|any|all|a))?(?: [\w']+){0,3}? (?:lists?|databases?|records?|systems?|registry|register))"#: "Block the number" alone may be about their phone: "the" needs our list.
_THEIR_RECORD = rf"(?:(?:my|our|this) {_A_RECORD}|the {_A_RECORD}(?={_THEIR_LIST}\b))"
_REMOVES_RE = re.compile(
    rf"\b(?:(?:remove|delete|erase|unsubscribe|block|take off|take out) |take (?=(?:me|us|{_THEIR_RECORD}) (?:off|out|from)\b))(?:{_THEIR_RECORD}(?! (?:from|on|in|of) (?:my|the|this) (?:cv|resume|profile|form|application)\b)"
    rf"|(?:me|us)(?={_THEIR_LIST}\b| off\b| (?:please|now|later|after|for now|today|tomorrow|sir|madam|and|then|thanks?|ok|okay)\b| *$))"
    rf"|\bunsubscribe\b|\b(?:put|add|mark|register|place) (?:me|us|{_THEIR_RECORD})(?: (?:on|in|to|as|into))?(?: (?:your|the|a|any))?(?: \w+)?"
    r" (?:do[- ]not[- ](?:call|contact|disturb)|don't[- ]call|dnd|dnc|no[- ]call)\b", re.IGNORECASE)
#: Before the verb: not an order, or not one to us.
_NO_ORDER_BEFORE_RE = re.compile(
    r"(?:\b(?:not|never|cannot)|n't)(?: (?:you|we|i|ever|just|please|even|want|have|need|to|people|guys))*$|"
    r"\b(?:why|who|did|have|has|had|if|when|whether|hope|hopefully|afraid|worried|keep|always|how|i|we|"
    r"(?:will|would|do|does|are|is) (?:you|they))$|"
    r"\b(?:why|who|did|have|has|had|if|when|whether|hope|hopefully|afraid|worried|how|will you|would you|do you|are you|"
    r"i will|i'll|i can|i|we|i would)\b(?! (?:want|need|told|asked|said|am|request|would like|wish|insist|beg)\b)(?!.*\b(?:please|just|then|now|but|and)$)", re.IGNORECASE)
_HINDI_REMOVES_RE = re.compile(
    rf"\b(?:number|nambar|naam|name|details|mujhe|contact)(?: {_HINDI_ITEMS}| se| list){{0,4}} "
    r"(?:(?:delete|remove|block|unsubscribe) (?:karo|kar do|kar dena|kijiye|kijiyega|kar dijiye|karein|kariye|kar dijiyega)|hatao|hata do|hata dena|hataiye|hata dijiye|hatayein|mitao|mita do|mita dijiye|"
    r"(?:list|database) (?:se|mein|me) (?:nikal do|nikalo|nikal dijiye))\b|"
    r"\b(?:mujhe|number|nambar) (?:\w+ )?(?:do not call|dnd|dnc)(?: list)? (?:mein|me|pe|par) (?:daal|dal|add|rakh)\w*\b|"
    f"(?:\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930|\u0928\u093e\u092e|\u092e\u0941\u091d\u0947)(?: {_DEVANAGARI_ITEMS}| \u0938\u0947| \u0932\u093f\u0938\u094d\u091f){{0,4}} "
    "(?:(?:\u0921\u093f\u0932\u0940\u091f|\u0930\u093f\u092e\u0942\u0935|\u092c\u094d\u0932\u0949\u0915) (?:\u0915\u0930\u094b|\u0915\u0930 \u0926\u094b|\u0915\u0930 \u0926\u0947\u0928\u093e|\u0915\u0940\u091c\u093f\u090f|\u0915\u0940\u091c\u093f\u092f\u0947|\u0915\u0930 \u0926\u0940\u091c\u093f\u090f|\u0915\u0930\u0947\u0902|\u0915\u0930\u093f\u090f)|\u0939\u091f\u093e\u0913|\u0939\u091f\u093e \u0926\u094b|\u0939\u091f\u093e \u0926\u0947\u0928\u093e|\u0939\u091f\u093e\u0907\u090f|\u0939\u091f\u093e\u0907\u092f\u0947|\u0939\u091f\u093e \u0926\u0940\u091c\u093f\u090f|\u092e\u093f\u091f\u093e\u0913|\u092e\u093f\u091f\u093e \u0926\u094b|(?:\u0932\u093f\u0938\u094d\u091f|\u0921\u0947\u091f\u093e\u092c\u0947\u0938) \u0938\u0947 \u0928\u093f\u0915\u093e\u0932(?:\u094b| \u0926\u094b| \u0926\u0940\u091c\u093f\u090f))(?![\\u0900-\\u0963])",
    re.IGNORECASE)

#: "Mujhe is job se hata do": "take me off this job". Not "doosri job se".
_HINDI_OFF_THE_JOB_RE = re.compile(
    r"\b(?:mujhe|mujhko|mera naam|mera number|humein|hume)(?: (?:please|bhi|to|toh|bas|ab|abhi))* (?:(?:is|iss|us|uss|ye|yeh|aapki|apni|apne) )?"
    r"(?:\w+ )??(?:job|naukri|role|position|post|opening|list|process|interview|screening) (?:se|mein se|me se) (?:please )?(?:hata|nikal)(?:o|iye|iyega| do| dena| dijiye| dijiyega| dein)\b|"
    r"\b(?:is|iss|uss) (?:job|naukri|role|position|post|opening|list|process|interview|screening) se (?:(?:please|mujhe|mujhko|mera naam|ab|bas) )*(?:hata|nikal)(?:o|iye|iyega| do| dena| dijiye| dijiyega| dein)\b|"
    "(?:\u092e\u0941\u091d\u0947|\u092e\u0947\u0930\u093e \u0928\u093e\u092e)(?: (?:\u092a\u094d\u0932\u0940\u091c|\u092a\u094d\u0932\u0940\u091c\u093c|\u092d\u0940|\u0924\u094b|\u092c\u0938|\u0905\u092c))* (?:(?:\u0907\u0938|\u0909\u0938) )?(?:\u091c\u0949\u092c|\u0928\u094c\u0915\u0930\u0940|\u0930\u094b\u0932|\u092a\u094b\u091c\u0940\u0936\u0928|\u0932\u093f\u0938\u094d\u091f) \u0938\u0947 (?:\u0939\u091f\u093e|\u0928\u093f\u0915\u093e\u0932)(?:\u0913|\u094b|\u0907\u090f|\u0907\u092f\u0947|\u093f\u090f| \u0926\u094b| \u0926\u0947\u0928\u093e| \u0926\u0940\u091c\u093f\u090f)", re.IGNORECASE)
_ANOTHER_JOB_HINDI_RE = re.compile(r"\b(?:doosr[aeiy]|dusr[aeiy]|purani|purane|pichl[aei]|other|old|previous)\b", re.IGNORECASE)


def orders_a_removal(text: Any) -> bool:
    """An order to us to take them off our list, whatever else is in the turn."""
    said = " ".join(without_keep_requests(text).replace("\u2019", "'").split())
    said = re.sub(r"\b(?:i'm|i am) not (?:saying|telling you)(?: (?:it|this|that))? again\b", ". ", said, flags=re.IGNORECASE)
    for part in re.split(r"[.,!?;:\u0964]|\b(?:but|lekin|because)\b|\u0932\u0947\u0915\u093f\u0928", said, flags=re.IGNORECASE):
        part = " ".join(part.split())
        if _OTHERS_RE.search(part) or _OTHERS_HINDI_RE.search(part):
            continue
        if _HINDI_REMOVES_RE.search(part) or (
                _HINDI_OFF_THE_JOB_RE.search(part) and not _ANOTHER_JOB_HINDI_RE.search(part)):
            return True
        if any(not _NO_ORDER_BEFORE_RE.search(part[:found.start()].strip()) for found in _REMOVES_RE.finditer(part)):
            return True
    return False


_OPT_ME_OUT_RE = re.compile(r"\W*(?:(?:please|kindly|just|hello|hi|sorry|no)\W+)*opt me out(?:\W+(?:please|now))*\W*", re.IGNORECASE)
_NO_CALLS_WANTED_RE = re.compile(
    r"\b(?:do not|don't|dont|never|not)(?: (?:really|ever|even))? (?:want|need|wish for|wish to (?:get|receive|have)|want to (?:get|receive|have))"
    r"(?: (?:any|these|those|your|more|further|such|other|all))* (?:(?:phone|sales) )?calls?"
    r"(?=(?: (?:from|by) (?:you|your|this)\b(?! (?:\w+ )?to (?:stop|end)\b)| (?:any ?more|again|to (?:me|my|this))\b| *(?:[.,!;]|$)))|"
    r"\b(?:do not|don't|dont|never)(?: (?:you|ever|dare|please|kindly|want you to))* (?:reach out|get in touch|get in contact|make contact|contact|approach)"
    r"(?: (?:to|with))?(?: (?:me|us|this number|my number))?(?= (?:again|any ?more|in (?:the )?future|for (?:this|any|jobs?)|about|regarding|please)\b| *(?:[.,!;]|$))",
    re.IGNORECASE)
_WANTS_OUT_RE = re.compile(
    r"(?<!not )(?<!n't )(?<!dont )(?<!never )(?<!you )\b(?:want|wish|like|need|prefer|demand|request|asking|requesting|expect) "
    r"(?:(?:for )?(?:myself|me|my (?:name|number|details|data)) )?(?:to (?:be|get) |being |getting )?"
    r"(?:removed|deleted|erased|taken off|struck off|unsubscribed|unlisted|opted out)"
    r"(?=(?: (?:from|off|of)? ?(?:your|this|these|the|all|any)(?: \w+){0,2} (?:lists?|databases?|systems?|records?|calls?|calling|contacts?|register)\b)"
    r"| (?:please|now|immediately|completely)\b| *(?:[.,!;]|$))|"
    r"(?<!not )(?<!n't )(?<!dont )(?<!never )\bopt(?:ing)? (?:me|us|myself|my (?:name|number)|this number) out\b", re.IGNORECASE)
#: Whose contact it is: "they never reach out to me again", "I don't approach".
_NOT_AN_ORDER_BEFORE_RE = re.compile(
    r"\b(?:they|he|she|who|that|people|recruiters?|managers?|compan(?:y|ies)|i|we)(?: (?:really|usually|often|also|just|then|simply|would|will))*$", re.IGNORECASE)


# ── explicit wishes in longer words, during the questions ──
#
# "Mera naam aapki list se nikaal dijiye", "roz phone aata hai, isko band
# karwaiye", "make sure no one from your side calls me any more", "I get your
# calls every day and I want this to stop". Worth the check question, no more.

_PLEASE_HI = r"(?:do|de|den|dijiye|dijiyega|dijie|dena|kijiye|kijiyega|karo|karen|karein|karwa\w*|karva\w*|kara\w*)"
_TAKE_OUT_HI = (
    rf"(?<!\bmat )(?<!\bnahi )(?<!\bna )(?:(?:nikaa?l|hata|hatwa|hatva|nikalwa|mita|uda)(?: {_PLEASE_HI})|(?:nikaa?lo|nikaa?liye|hatao|hataiye|hatwao|hatwaiye|mitao)|"
    rf"(?:delete|remove|block)(?: kar)? {_PLEASE_HI})\b(?! mat\b)")
_OUR_LIST_HI = r"\b(?:aapk[ie]|apn[ie]|aap ke|aap ki|iss?|your) (?:\w+ )?(?:lists?|records?|systems?|database|data|sheet|register) (?:se|me se|mein se)\b"
_MY_NAME_HI = r"\b(?:mera|mere|meri|hamara|humara)\b(?: \w+){0,3}? (?:naam|name|number|contact|details)\b"
_CALLS_US = r"(?:call|phone|ring|contact|message|text|bother|disturb)"
_NOT_FOR_GOOD = (r"(?! (?:back|today|tonight|tomorrow|now|right now|before|after|until|till|during|between|while|when|unless|if|at|on (?:sun|mon|tue|wed|thu|fri|sat|week)\w*|"
                 r"in the|this (?:week|morning|evening|afternoon|month)|so (?:early|late))\b)")
_US_ALL = r"your (?:\w+ )?(?:team|people|colleagues?|staff|company|agents?|office|side|end|organi[sz]ation|firm|group|department)"
_CALLS_OF_OURS = r"(?:your (?:\w+ )?calls?\b|calls? from (?:you|your|this)\b|these (?:\w+ )?calls\b|you (?:people |guys |all )?(?:keep |are |always )*(?:call|calling|phone|phoning|ring|ringing)\b)"
_OFTEN = r"(?:every ?day|daily|all the time|again and again|constantly|keep (?:getting|receiving)|too many|so many|non-?stop|every (?:morning|evening|week|hour))"
_ONE_OF_THESE = (
    rf"{_MY_NAME_HI}[^.!?]{{0,40}}?{_OUR_LIST_HI}[^.!?]{{0,20}}?{_TAKE_OUT_HI}",
    rf"{_OUR_LIST_HI}[^.!?]{{0,20}}?{_MY_NAME_HI}[^.!?]{{0,20}}?{_TAKE_OUT_HI}",
    r"(?:मेरा|हमारा) (?:नाम|नंबर)[^.!?।]{0,40}?(?:लिस्ट|सूची|रिकॉर्ड|सिस्टम) से (?:निकाल|हटा|डिलीट)\S*(?: कर)? द\S*",
    r"\b(?:roz|roj|rozana|har roz|har din|daily|baar baar|bar bar|itn[ei]|kitn[ei]|din (?:mein|me)|har waqt)\b[^.!?]{0,40}?\b(?:phone|fone|calls?)\b(?: \w+){0,2}? (?:aat[aei]|aa rah[aei]|karte|kar rahe)\b"
    rf"(?: (?:hai|hain|ho|h|aapka|aapke|aapki))*[ ,.!;]+(?:(?:to|toh|bas|please|ab|aap|log|isko|ise|inko|inhe|yeh?|yah|sab|turant|jaldi|kripya) )*band (?:kar )?(?:{_PLEASE_HI}|hona chahiye|ho jana chahiye)\b",
    r"(?:रोज\S*|बार बार|इतन\S*)[^.!?।]{0,30}?(?:फ\S?ोन|कॉल)\S* (?:आ\S*|करत\S*)[^.!?।]{0,12}?[ ,.।]+(?:(?:इसको|इसे|ये|यह|सब|अब) )*बंद (?:कर|की)",
    rf"\b(?:make sure|ensure|see to it|i want|please)\b[^.!?]{{0,30}}?\b(?:no ?one|nobody) (?:from|at|in|of) {_US_ALL} (?:(?:should|must|ever|will|to) )*{_CALLS_US}(?:s|es)? (?:me|us|(?:on )?(?:this|my) number|here)\b{_NOT_FOR_GOOD}",
    rf"\b(?:no ?one|nobody) (?:from|at|in|of) {_US_ALL} (?:should|must|may|shall|is to|needs to|has to)(?: ever| again)* {_CALLS_US} (?:me|us|(?:on )?(?:this|my) number|here)\b{_NOT_FOR_GOOD}",
    rf"\b(?:tell|ask|inform|instruct|request) {_US_ALL} (?:that )?(?:not to|to not|to never|never to|to stop|to quit)(?: ever)? {_CALLS_US}(?:ing)? (?:me|us|(?:on )?(?:this|my) number|here)\b{_NOT_FOR_GOOD}",
    rf"\b(?:make sure|ensure)(?: that)? (?:i|we) (?:do not|don't|never) (?:get|receive) (?:any )?(?:more )?(?:of )?(?:your |these )?calls?\b(?: (?:any ?more|again))?(?: (?:from|by) (?:you|your \w+)\b)?{_NOT_FOR_GOOD}",
    rf"(?:\b{_CALLS_OF_OURS}[^.!?]{{0,40}}?\b{_OFTEN}|\b{_OFTEN}[^.!?]{{0,30}}?\b{_CALLS_OF_OURS})[^?]{{0,40}}?\b(?:(?:this|it|these|that|they|the calls|these calls) (?:has to|have to|needs to|need to|must|should) (?:stop|end|be stopped)|"
    r"(?:i|we) (?:really |just )*(?:want|need|wish|(?:would|'d) like) (?:this|it|these|them|that|the calls|these calls) (?:all )?(?:to )?(?:stop|end|stopped|ended))\b",
    rf"\b(?:do not|don't|dont|never)(?: ever)? (?:{_CALLS_US}|approach) (?:me|us) (?:about|for|regarding|with) (?!(?:[a-z']+ )?(?:other|old|older|previous|second|former|alternate|last)\b)(?:[a-z']+ ){{1,4}}?(?:again|any ?more|in (?:the )?future)\b",
    rf"\b(?:mujhe|mujhko|humein|hamein)\b(?: \w+){{0,4}}? (?:baat|matlab|kaam|lena dena|interest)(?: \w+)? (?:nahi|nahin|nhi)\b[^.!?]{{0,12}}?[ ,.]+(?:mera )?number {_TAKE_OUT_HI}",
    r"\b(?:kisi bhi|isi|is|mere (?:dono|sabhi|sab|saare|sare)) (?:number|numbers|phone) (?:pe|par|pr) (?:(?:mujhe|dobara|kabhi|phir se|ab|please) )*(?:call|phone|fone) (?:mat|na) (?:karo|karna|kare|karen|karein|kariye|kijiye|kijiyega)\b",
    r"^\W*(?:(?:please|aap|bas) )*(?:yeh|ye|is|mera yeh) number (?:ko )?(?:hata|nikal|delete kar|remove kar) (?:do|dijiye|dena)\b",
    r"\bwhen i (?:say|tell you) (?:do not|don't|stop|never) call\w*[^.!?]{0,20}?\bi mean it\b",
    r"\b(?:and|so) i (?:agree|say so too|say the same)[ ,.]+(?:(?:so|please|and|just) )*(?:stop calling|(?:do not|don't|never) call|remove my number|delete my number)\b",
)
_WISHES_US_GONE_RE = re.compile("|".join(f"(?:{one})" for one in _ONE_OF_THESE), re.IGNORECASE)


def wishes_us_gone(text: Any) -> bool:
    """An explicit wish to be left alone or taken off our list, in the longer
    words the other rules miss; not one the caller tells of somebody else."""
    said = " ".join(without_keep_requests(text).replace("\u2019", "'").split())[:600]
    found = _WISHES_US_GONE_RE.search(said)
    if found is None or _OTHERS_RE.search(said) or re.search(r"\b(?:grahak|bolt[aei]|keht[aei])\b", said, re.IGNORECASE):
        return False
    before = said[:found.start()].rstrip(" ,.!?;:\"'")
    return not (_OTHERS_SAID_RE.search(before) or _TOLD_BEFORE_RE.search(before))


def wants_no_contact(text: Any) -> bool:
    """"I don't want calls from you", "I want to be removed from your list",
    "opt me out of this", "do not reach out to me again". Only worth the check
    question during the questions; before them the judge reads the turn."""
    said = " ".join(_unless_from_their_work(without_keep_requests(text).replace("\u2019", "'")).split())
    if _WANTS_OUT_RE.search(said):
        return True
    return not time_in_the_same_turn(said) and any(
        "want" in found.group() or "need" in found.group() or "wish" in found.group()
        or not _NOT_AN_ORDER_BEFORE_RE.search(said[:found.start()].rstrip())
        for found in _NO_CALLS_WANTED_RE.finditer(said))


#: "Will you delete my number after this?" asks what will happen. The judge
#: reads it before the questions; with "please" it is an order.
_WILL_YOU_RE = re.compile(
    rf"\b(?:will you|are you going to)(?! (?:please|kindly)\b)(?: (?:also|just|then|now|people|guys))* {_REMOVING}(?![\w'])(?!.{{0,120}}\b(?:please|kindly)\b)", re.IGNORECASE)


def _without_a_name_for_it(text: str) -> str:
    return _NAMING_RE.sub(" ", text)


def _without_a_cut(text: str) -> str:
    return _CUTS_THE_CALL_RE.sub(" ", text)


def _unless_another_time(text: str) -> str:
    return "" if time_in_the_same_turn(text) or says_now_is_fine(text) else text


def _unless_from_their_work(text: str) -> str:
    told = any(one.search(text) for one in (
        _OTHERS_RE, _OTHERS_HINDI_RE, _MY_OWN_HABIT_RE, _MY_OWN_CALLS_RE, _CUSTOMERS_RE, _THEIR_WORDS_RE))
    return "" if told else text


#: THE EXCEPTIONS. What the shared reader hears as a stop is one on a call
#: they made too, before the questions, and at least the check question during
#: them; except these. Each takes its own words out of the turn; a stop in what
#: is left still counts. (name, the text without it, only during the questions)
NO_STOP_AFTER_ALL: tuple[tuple[str, Callable[[str], str], bool], ...] = (
    ("they ask us to keep them", without_keep_requests, False),
    ("to call means to name: don't call this a scam", _without_a_name_for_it, False),
    ("not that name, not now, not on this phone", without_a_passing_no, False),
    ("don't cut the call", _without_a_cut, False),
    ("another time, or now is fine", _unless_another_time, False),
    ("what customers say, how they work", _unless_from_their_work, True),
)


_NOT_INTERESTED_RE = re.compile(
    r"\bnot (?:at all |really |even )?interested\b|\bno interest\b|\binterest(?:ed)? (?:nahi|nahin)\b|"
    "\u0907\u0902\u091f\u0930\u0947\u0938\u094d\u091f(?:\u0947\u0921)? \u0928\u0939\u0940\u0902", re.IGNORECASE)
#: "Don't call me now, I'm not interested" is not about the moment.
_ABOUT_THE_MOMENT = (without_a_passing_no, _unless_another_time)


def refuses_the_job(text: Any) -> bool:
    return _NOT_INTERESTED_RE.search(str(text or "")) is not None


def without_will_you(text: Any) -> str:
    """The text without "will you delete my number"; "will you stop calling me"
    asks us to."""
    return _WILL_YOU_RE.sub(lambda found: found[0] if " stop" in found[0].lower() else " ", str(text or ""))


#: "Are you going to stop these calls?": the shared reader knows only "calling".
_ENDS_THE_CALLS_RE = re.compile(
    r"(?<!when )\bare you (?:ever |finally )?going to (?:(?:just|then|now|ever|finally|please) )*(?:stop|quit) (?:(?:the|these|those|your|all) )+(?:(?:phone|sales) )?calls"
    r"(?: (?:again|now|today|already|any ?more|at all|ever|once and for all|or not|or what))?\s*(?:[?.!,]|$)", re.IGNORECASE)


def asks_if_we_will(text: Any) -> bool:
    return _WILL_YOU_RE.search(str(text or "")) is not None or _ENDS_THE_CALLS_RE.search(str(text or "")) is not None


# \u2500\u2500 an order, but about something else \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
#
# "Take me off the other role", "don't call my office number", "are you going to
# delete my number?": before the questions no stop, during them the check
# question. What names this number, all calls or our list stays one.

_ANOTHER_ONE = r"(?:other|old|older|previous|second|former|alternate|office|work|landline|(?!today|tomorrow|tonight|it|that|let|what|here|there|who)[a-z]+'s)"
_ROLE_WORD = r"(?:roles?|jobs?|positions?|openings?|shifts?|vacancy|vacancies|batch|interview)"
#: "Are you going to stop calling this number?", with no "if" or "after" behind
#: it: a reproach, and an order.
_STOPS_THE_CALLS = (
    r"(?:stop|quit) (?:\w+ing(?: (?:me|us))?(?: (?:on|at))?(?: (?:(?:my|this|our)(?: (?:phone|mobile|own|personal))? (?:number|phone|mobile|line)))?|"
    r"(?:(?:the|these|those|your|all) )+(?:(?:phone|sales) )?calls)(?: (?:again|now|today|already|any ?more|at all|ever|once and for all|or not|or what))?\s*(?:[?.!,]|$)")
#: "Are you going to stop calling my number?" reproaches: it is the order.
_WHEN_WILL_YOU_STOP_RE = re.compile(
    rf"\b(?:are you (?:ever |finally )?going to|will you)(?: (?:also|just|then|now|ever|finally|people|guys))* "
    rf"(?=(?:stop|quit) (?:calling|phoning|ringing|contacting|(?:the|these|those|your|all)\b)){_STOPS_THE_CALLS}", re.IGNORECASE)


#: "You people keep ringing me, please stop it."
_CALLS_THEN_STOP_IT_RE = re.compile(
    r"(?<!\bif )(?<!\bwhen )(?<!\bwhenever )\b(?:you(?: people| guys| all| lot)?|your (?:people|team|company))\b(?=[^?]{0,90}\b(?:keep|kept|always|constantly|every ?day|daily|again and again|all the time|so many times|non-?stop)\b)"
    r"[^?.!]{0,40}?\b(?:call|phone|ring|contact|messag|bother|disturb|harass|pester|spam)(?:m?ing|ed|e|s)?\b[^?]{0,60}?[ ,.!;:](?:please |just |kindly |now )?stop (?:it|this|that)\b"
    r"(?! (?:when|if|after|unless|for|from)\b)", re.IGNORECASE)


def reproaches_us_for_the_calls(text: Any) -> bool:
    """"Are you going to stop calling me?", "will you stop these calls?"."""
    said = " ".join(str(text or "").replace("\u2019", "'").split())
    return any(not _OTHERS_SAID_RE.search(said[:found.start()])
               for one in (_WHEN_WILL_YOU_STOP_RE, _CALLS_THEN_STOP_IT_RE) for found in one.finditer(said))


# \u2500\u2500 what customers say, told on the phone \u2500\u2500
#
# "When a customer says don't call me, I note it." Most of these jobs are sales
# jobs. Narrow on purpose: those people SAY it, the order follows at once, and
# nothing else in the turn is one. A relative, or a word to us, is no story.

_CROWD = r"(?:(?<!\bmy )(?<!\bour )(?:parents?|people)|customers?|clients?|leads?|prospects?|students?|buyers?|learners?|grahak|log|logon|\u0917\u094d\u0930\u093e\u0939\u0915|\u0915\u0938\u094d\u091f\u092e\u0930|\u0932\u094b\u0917)"
_ONE_OF_THEM = r"(?:he|she|they|somebody|someone|anybody|anyone|(?:a|an|one|some|another|any) (?:[a-z]+ )?(?:lady|man|guy|woman|gentleman|person))"
_THEY_SAY = (
    r"(?:(?:who|that|had|have|would|will|often|usually|always|sometimes|mostly|also|just|then|even|once|ne|mujhe|humein|hamein) ){0,3}"
    r"(?:(?:say|says|said|saying|tell|tells|told|ask|asks|asked|shout|shouts|shouted|scream|screamed|yell|yelled|reply|replied)(?: (?:me|us|that|like))?|"
    r"(?:bol|keh)(?:a|e|i|te|ta|ti)|kaha|\u092c\u094b\u0932\S*|\u0915\u0939\S*)(?: (?:hai|hain|the|tha|thi|ki|\u0939\u0948|\u0939\u0948\u0902|\u0925\u0947|\u0915\u093f))*")
_AN_ORDER_BEGINS = (
    r"[ ,:\"']+(?:(?:please|just|sir|madam|ma'am|to|not to) )*(?:(?:do not|don't|dont|never|stop|quit|remove|delete|erase|block|no more|call|take (?:me|us|my (?:name|number)))\b|"
    r"(?:mujhe |mera |is |yeh? |dobara )*(?:phone|call|number|naam)\b|(?:\u092e\u0941\u091d\u0947 |\u092e\u0947\u0930\u093e )*(?:\u0915\u0949\u0932|\u092b\u094b\u0928|\u0928\u0902\u092c\u0930))")
_CUSTOMERS_TELL_US_RE = re.compile(
    rf"(?:(?<![\w\u0900-\u097f]){_CROWD}|\b(?:when|whenever|if|once|jab|agar)(?: [a-z]+)? {_ONE_OF_THEM}) {_THEY_SAY}{_AN_ORDER_BEGINS}", re.IGNORECASE)
#: "They told me never call this number again, SO WE MARKED IT."
_THEY_TOLD_AND_I_DID_RE = re.compile(
    rf"\b{_ONE_OF_THEM} {_THEY_SAY}{_AN_ORDER_BEGINS}[^.!?]{{0,80}}?[ ,]+(?:so|and|then) (?:(?:i|we) )(?:(?:just|then|also|had to) )*"
    r"(?:marked?|noted?|removed?|deleted?|moved?|stopped|apologi[sz]ed?|said|sent|put|took|closed?|left|updated?|logged|explained|ended|hung)\b", re.IGNORECASE)
_SAID_TO_US_RE = re.compile(rf"\b(?:you|yours|you're|you'd|you've|aap|aapko|aapse|tum|tumhe|to say|mine|same(?! day)|too|either|why|should|(?:that|it) means|{_RELATIVE})\b", re.IGNORECASE)


def tells_what_customers_say(text: Any) -> bool:
    """"People often say take me off your list, that is normal in sales."""
    said = " ".join(str(text or "").replace("\u2019", "'").split())[:600]
    if _SAID_TO_US_RE.search(said):
        return False
    found = _CUSTOMERS_TELL_US_RE.search(said) or _THEY_TOLD_AND_I_DID_RE.search(said)
    if found is None:
        return False
    first = _CUSTOMERS_TELL_US_RE.search(said) or re.search(rf"{_ONE_OF_THEM} {_THEY_SAY}{_AN_ORDER_BEGINS}", said, re.IGNORECASE)
    before, behind = said[:found.start()], said[first.end():]
    rest = re.split(r"[.,!?;:\u0964]+|\b(?:but|and|so|then|aur|lekin)\b", behind)[1:]
    return not any(sounds_like_a_stop(part) for part in (before, *rest) if part.strip())


_ASKS_WHETHER_RE = re.compile(
    r"\b(?:i|we) (?:had|needed) to (?:block|change|delete) (?:my|our) (?:own )?(?:number|phone)\b(?! (?:from|on|in|with) your\b)|"
    rf"(?<!when )(?<!finally )\bare you going to(?! (?:please|kindly|finally)\b)(?: (?:also|just|then|now|people|guys))* (?!{_STOPS_THE_CALLS}){_REMOVING}(?![\w'])(?!(?: me| us)? or\b)(?!.{{0,120}}\b(?:please|kindly|i said|i told|stop now|just stop|stop it)\b)(?: *\?)?|"
    rf"\bwill you(?! (?:please|kindly|finally)\b)(?: (?:also|just|then|now))* {_REMOVING} (?:if|after|once(?! and for all)|when|unless|as soon as)\b(?! (?:i|we) (?:ask|tell|beg))(?!.{{0,120}}\b(?:please|kindly)\b)[^.!?]*(?:\?)?",
    re.IGNORECASE)
_ABOUT_SOMETHING_ELSE_RE = re.compile(
    r"\b(?:(?:please|kindly) )?(?!(?:remove|delete|erase|strike|drop|take) my (?:\w+ )?(?:number|phone|contact|mobile|details) (?:off|from|out of) this\b)"
    r"(?:remove|delete|erase|strike|drop|take) (?:me|us|my (?:\w+ )?\w+) (?:off|from|out of)(?: of)? (?:(?:the|that|this|your) )?"
    rf"(?:(?!(?:all|any|every|your|list|lists|and|or|calling|calls?|contact|phone|database)\b)[\w'-]+ ){{0,3}}?{_ROLE_WORD}\b(?!'s| (?:calls?|calling|contact|phone)\b)(?: (?:list|role|application))?\b|"
    rf"\b(?:(?:please|kindly) )?(?:(?:do not|don't|dont|never|stop)(?: (?:ever|please))? (?:call|calling|ring|ringing|phone|phoning|contact|contacting))(?: (?:me|us))?(?: please)?(?: (?:on|at))? "
    rf"(?:(?:my|the) {_ANOTHER_ONE}|that|his|her|their|{_ANOTHER_ONE}) (?:\w+ )?(?:number|phone|line|mobile)\b(?!(?: again)?,? (?:or|and) (?:this|any|me|my)\b)(?: again\b)?|"
    rf"\b(?:(?:please|kindly) )?(?:remove|delete|erase|block) (?:my|the) {_ANOTHER_ONE} (?:\w+ )?(?:number|phone|contact)\b|"
    rf"(?<!when )(?<!finally )\bare you going to(?! (?:please|kindly|finally)\b)(?: (?:also|just|then|now|people|guys))* (?!{_STOPS_THE_CALLS}){_REMOVING}(?![\w'])(?!(?: me| us)? or\b)(?!.{{0,120}}\b(?:please|kindly|i said|i told|stop now|just stop|stop it)\b)(?: *\?)?|"
    rf"\bwill you(?! (?:please|kindly|finally)\b)(?: (?:also|just|then|now))* {_REMOVING} (?:if|after|once(?! and for all)|when|unless|as soon as)\b(?! (?:i|we) (?:ask|tell|beg))(?!.{{0,120}}\b(?:please|kindly)\b)[^.!?]*(?:\?)?",
    re.IGNORECASE)
#: "Don't call me after nine", "never call me on Sundays": the hours, not the calls.
_ONLY_THE_HOURS_RE = re.compile(
    r"\b(?:do not|don't|dont|never|stop) (?:ever )?(?:call|calling|ring|ringing|phone|phoning) (?:me|us)(?: please)? "
    r"(?:(?:after|before|between) (?!this\b|that\b|today\b|now\b|tomorrow\b|all\b|the end\b)\w+|on (?:weekends?|weekdays?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)|at night)\b", re.IGNORECASE)

#: "The customer said don't call my office number": told, not asked of us.
_OTHERS_SAID_RE = re.compile(
    r"\b(?!i\b|i've\b|i'm\b|you\b|we\b|have\b|already\b|just\b|ever\b|never\b)[a-z']+ (?:told|said|says|say|asked|asks|saying|bola|bole|boli|bolta|bolti|bolte)(?: (?:me|us|him|her|them|that|to|please|why|hai|ki))*[ ,:\"']*$", re.IGNORECASE)


#: Before the questions an order is passed over only when it plainly concerns
#: something else: the OTHER or OLD role, their OFFICE or OLD number. "That
#: number", "her number", "that job" may well be the one we call.
_NOT_OURS = r"(?:other|old|older|previous|second|former|alternate)"
_PLAINLY_SOMETHING_ELSE_RE = re.compile(
    rf"\b(?:(?:please|kindly) )?(?:remove|delete|erase|strike|drop|take) (?:me|us|my (?:\w+ )?\w+) (?:off|from|out of)(?: of)? (?:(?:the|that|this|your|my) )?{_NOT_OURS} (?:(?!(?:all|any|every|list|lists|and|or|calling|calls?|contact|phone|database)\b)[\w'-]+ ){{0,2}}?"
    rf"(?:{_ROLE_WORD}|application)\b(?!'s(?! (?:list|role)\b)| (?:calls?|calling|contact|phone)\b)(?:(?:'s)? (?:list|role|application))?\b|"
    rf"\b(?:(?:please|kindly) )?(?:(?:(?:do not|don't|dont|never|stop)(?: (?:ever|please))? (?:call|calling|ring|ringing|phone|phoning|contact|contacting))(?: (?:me|us))?(?: please)?(?: (?:on|at))?|remove|delete|erase|block) "
    rf"(?:my|the) (?:(?:{_NOT_OURS}|office|work|landline|company(?:'s)?|employer(?:'s)?|office's) (?:[\w']+ )?(?:number|phone|line|mobile|contact)|(?:(?:office|home|work) )?landline)\b(?: again\b)?", re.IGNORECASE)
_AND_OURS_TOO_RE = re.compile(
    r"^[^.!?]{0,40}?(?:\b(?:and|or|nor|not|plus|also|as well as|along with|together with|as also)\b|,)(?: (?:also|even|on|to|at|from|for|not|that|the|off|out of))* (?:(?:(?:your|our|this) )?(?:(?:calling|calls?|contact|phone|main|whole|entire|full|own|do not call|dnc) )*(?:lists?|databases?|systems?|records?)\b(?! (?:is|was|for|of)\b)|yours\b|mine|this(?! (?:one |number )?(?:is|was|works)\b)|any|me|my (?:number|phone|mobile|personal number|current number)(?! is\b)|all|every\w*|your list|either|both)\b", re.IGNORECASE)

#: "Don't call me on this number again, call my other number."
_NOT_THIS_BUT_THAT_RE = re.compile(
    r"\b(?:don['\u2019]?t|do not|never|stop) (?:ever )?call(?:ing)? (?:me )?(?:on )?this number (?:again|any ?more|ever)\W+(?:please |just |you can )?(?:call|try|use) (?:me on )?my\b", re.IGNORECASE)

#: "I would delete the old number and update the CRM": their work, no order.
_TELLS_A_STORY_RE = re.compile(
    r"\b(?:i|we|he|she|they|customers?|clients?|people)(?:'d|'ll)?(?: (?:would|will|could|can|should|had to|have to|has to|used to|needed to|need to|must|always|usually|normally|then|also|first|just))+ (?!.*\byou(?:r)?\b)|"
    r"\b(?:i|we|he|she|they)(?:'d|'ll) (?!.*\byou(?:r)?\b)|\b(?:i|we|they|he|she) (?:do not|don't|never|did not|didn't)? ?$", re.IGNORECASE)


#: "Purani job se hata do aur apni list se bhi."
_AND_OUR_LIST_HINDI_RE = re.compile(
    r"\b(?:aur|and|plus|tatha)(?: (?:mera|mujhe|naam|number|apni|apne|aapki|aapke|aap|ki|ke|is|iss|saari|sari|sab|calling|call))* (?:lists?|database|system) (?:se|me se|mein se)\b", re.IGNORECASE)
_HINDI_TAKES_OFF_RE = re.compile(r"\b(?:hata|hatao|hataiye|hatado|nikal|nikaal|nikalo|nikaliye|delete|remove)\b", re.IGNORECASE)


def _names_ours_behind(rest: str) -> bool:
    """"... and off your list". "But not from your list": they want to stay on it."""
    return _AND_OURS_TOO_RE.match(rest) is not None and re.match(
        r"[\s,]*(?:but |and |just )?not (?:off|from|out of) (?:your|the|this|our)\b", rest, re.IGNORECASE) is None


#: "Not my old number. This one as well", "same for this one": both.
_THIS_ONE_TOO_RE = re.compile(
    r"(?<!\bcall )(?<!\bring )(?<!\buse )(?<!\btry )(?<!\bphone )(?<!\bdial )(?<!\bcall on )(?<!\bcall me on )\bthis (?:one |number |line )?(?:too|either|neither|as well|also)\b(?! (?:is|was|works?|fine|okay|ok)\b)|"
    r"\b(?:don't|dont|do not|never|not|nor|stop)(?: (?:call|calling|ring|ringing|phone|phoning|contact|use|ever|me|us|on|at|to))* this (?:one|number|line)\b|\bsame (?:thing )?(?:goes |is |applies )?(?:for|to|with) this (?:one|number|line)?", re.IGNORECASE)
_NOT_ON_ANOTHER_RE = re.compile(rf"\bnot (?:on |to )?(?:my|the) {_OLD_OR_WORK} (?:{_OLD_OR_WORK} )?{_A_LINE}\b", re.IGNORECASE)
_DONT_RING_RE = re.compile(r"\b(?:stop|don't|dont|do not|never|no more) (?:ever )?(?:call|ring|phon|contact)", re.IGNORECASE)


#: "... and not on any number", "aur kisi number pe bhi mat karo": ours as well.
_NOT_ANY_NUMBER_RE = re.compile(
    r"\bnot (?:on |to )?(?:any|either|all)(?: (?:of )?(?:my|these|the))?(?: other)? (?:numbers?|phones?|lines?)\b(?! list)|"
    r"\b(?:do not|don't|dont|never|stop) (?:ever )?(?:call|calling|ring|ringing|phone|phoning|contact) (?:me |us )?(?:on )?(?:any|either|all)(?: (?:of )?(?:my|these))?(?: other)? (?:numbers?|phones?|lines?)\b(?! list)|"
    r"\b(?:kisi|koi|sab|sabhi|saare|sare|dono)(?: (?:bhi|aur|doosre|dusre))* (?:number|numbers|phone) (?:pe|par|pr)(?: bhi)?(?: (?:mujhe|kabhi|dobara|ab|call|phone|fone))* (?:mat|na)\b|"
    r"\b(?:is|iss|isi)(?: number)? (?:pe|par|pr) bhi (?:(?:call|phone|fone) )?mat (?:kar|kij)|\b(?:call|phone|fone) mat \w+,? (?:aur )?mujhe bhi (?:(?:call|phone|fone) )?mat (?:kar|kij)", re.IGNORECASE)


def _this_one_too(said: str) -> bool:
    if _NOT_ANY_NUMBER_RE.search(said):
        return True
    return _THIS_ONE_TOO_RE.search(said) is not None and (_PLAINLY_SOMETHING_ELSE_RE.search(said) is not None or (
        _NOT_ON_ANOTHER_RE.search(said) is not None and _DONT_RING_RE.search(said) is not None))


def names_ours_too(text: Any) -> bool:
    """An order about another number that names the one we have as well."""
    said = str(text or "").replace("\u2019", "'")
    if (_AND_OUR_LIST_HINDI_RE.search(said) and _HINDI_TAKES_OFF_RE.search(said) and _ANOTHER_JOB_HINDI_RE.search(said)
            and not re.search(r"\b(?:mat|nahi|nahin|na)\b", said, re.IGNORECASE)):
        return True
    if _this_one_too(said):
        return True
    return any(_names_ours_behind(said[found.end():]) for found in _PLAINLY_SOMETHING_ELSE_RE.finditer(said))


#: "Are you going to delete my number? Delete it now."
_THEN_DO_IT_RE = re.compile(
    r"^\W*(?:(?:then|so|please|just|kindly|yes|no|and)\b\W*)*(?:delete|remove|erase|block|do|stop) (?:it|that|them|this)\b", re.IGNORECASE)


_ASKS_IF_WE_DID_RE = re.compile(
    r"\b(?:did|have|had|has|is|was) (?:you(?: people| guys| all)?|they|my (?:\w+ )?(?:number|name|contact)) (?:\w+ ){0,2}?(?:delete|remove|erase|block|take)\w*\b[^.?!]{0,40}\?", re.IGNORECASE)
#: "Can't you delete my number?", "why won't you remove me?": they want it done.
_WHY_NOT_DONE_RE = re.compile(
    r"\b(?:why (?:won't|will you not|can't|can you not|didn't|did you not|haven't|have you not|don't|do not)(?: you)?|(?:can't|won't) you) "
    r"(?:(?:just|please|still|simply) )*(?:delete|deleted|remove|removed|erase|erased|block|blocked|stop calling) (?:me|my (?:\w+ )?(?:number|name|contact|details))\b", re.IGNORECASE)


_FROM_YOUR_SIDE_RE = re.compile(
    r"(?:^|[.!?,;] ?)\W*(?:(?:please|just|kindly|so|then|ok|okay|and|sir|madam) )*(?:block|remove|delete) my (?:\w+ )?number (?:from|on|at) your (?:side|end)\b", re.IGNORECASE)


def wants_it_done(text: Any) -> bool:
    """During the questions these get the check question."""
    said = str(text or "").replace("\u2019", "'")
    return asks_and_orders(said) or _WHY_NOT_DONE_RE.search(said) is not None or _FROM_YOUR_SIDE_RE.search(said) is not None


#: "She goes: don't call me again", "on Tuesday it was: stop calling me".
_TOLD_BEFORE_RE = re.compile(
    r"\b(?!(?:i|i've|we|you|have|already|just|ever|never|clearly)\b)[a-z']+ (?:said|says|say|saying|told|tells|tell|asked|asks|goes|shouted|shouts|screamed|yelled|replied|replies|answered|complained|was like)"
    r"(?: (?:me|us|back|that|like|angrily|loudly))*$|"
    r"\b(?!(?:maine|mene|main|humne|hum)\b)[a-z]+ (?:ne )?(?:\w+ )?(?:bol\w*|kaha|kehta|kehte|kehti|kahte|kahta)(?: (?:hai|hain|tha|the|thi|ki|mujhe))*$|"
    r"(?:\u092c\u094b\u0932\S*|\u0915\u0939\S*)(?: (?:\u0939\u0948|\u0939\u0948\u0902|\u0925\u093e|\u0925\u0947|\u0915\u093f))*$", re.IGNORECASE)


def the_order_at_the_end(text: Any) -> str:
    """The last sentence of a turn that says more before it, when nobody is
    named as the one who said it. Empty otherwise."""
    said = re.sub(r"[\s,.!?;:|]*(?:\b(?:okay|ok|please|right|sir|madam|na|bas|that's it|understood)\b[\s,.!?;:|]*)*$", "", str(text or ""), flags=re.IGNORECASE)
    parts = [part.strip() for part in re.split(r"[.,!?;:\u0964]", said) if part.strip()]
    if parts and re.fullmatch(r"(?:please )?take me off", parts[-1], re.IGNORECASE):
        return ""  # the hold, the speaker
    if len(parts) < 2 or _TOLD_BEFORE_RE.search(parts[-2]):
        return ""
    return parts[-1]


def asks_and_orders(text: Any) -> bool:
    """"Are you going to delete my number? Delete it now": they ask for it."""
    said = str(text or "").replace("\u2019", "'")
    return any(_THEN_DO_IT_RE.match(said[found.end():])
               for asked in (_ASKS_WHETHER_RE, _ASKS_IF_WE_DID_RE) for found in asked.finditer(said))


# The same in Hindi: "mere purane number par call mat karna, yahi theek hai",
# "purana number hata do", "woh wale role ke liye call mat karo".
_OTHER_HI = r"(?:pehl[ae] wal[ae]|puran[aei]|doosr[aei]|dusr[aei]|pichl[aei]|old|other|second|previous)"
_VERB_HI = r"(?:karo|karna|karen|karein|kare|kariye|kijiye|kijiyega|kijie)"
_ANOTHER_ONE_HINDI_RE = re.compile(
    r"(?<!\bis )(?<!\biss )(?<!\bisi )\b(?:"
    rf"(?:(?:mere|mera|apne|apna|us|uss|woh|wo|wal[ae]) )*(?:{_OTHER_HI}|office|ghar|dukaan|shop|company|kaam)(?: (?:ke|ka|ki|wal[aei]|waal[ae]))* (?:(?:mobile|phone|contact) )?(?:number|line|phone|mobile)|"
    r"(?:us|uss|woh|wo)(?: (?:wal[ae]|waal[ae]))? (?:number|phone|mobile)|(?:us|uss)(?= (?:pe|par|pr)\b)|(?:mere |mera )?landline(?: number)?|"
    rf"(?:us|uss|woh|wo|{_OTHER_HI})(?: company)?(?: (?:ke|ka|ki|wal[aei]|waal[aei]))* (?:role|job|position|naukri|opening|vacancy) (?:ke liye|ke bare (?:me|mein)|ke baare (?:me|mein)))"
    r"(?: (?:pe|par|pr|ko|me|mein))?(?: (?:mujhe|please|kabhi|dobara|phir|phir se|ab|aap))* "
    rf"(?:(?:call|calls|phone|fone|contact|message)(?: {_VERB_HI})? (?:mat|na)(?: {_VERB_HI})?|(?:mat|na) (?:call|phone|fone|contact|message)(?: {_VERB_HI})?|"
    rf"(?:(?:hata|nikaa?l|mita|uda) (?:do|dijiye|dena|de)|hatao|hataiye|nikaa?lo|nikaa?liye|(?:delete|remove|block)(?: kar)? (?:do|dijiye|dena|{_VERB_HI})))\b|"
    r"(?<!इस )(?:पुरान[ेा]|दूसर[ेा]|ऑफिस|घर|लैंडलाइन|उस)(?: (?:वाले|वाला|के|का))*(?: नंबर)? (?:पर|पे) (?:कॉल|फ\S?ोन) मत क\S*", re.IGNORECASE)
_AND_THIS_ONE_HINDI_RE = re.compile(
    r"^[^.?!]{0,40}?\b(?:is|iss|isi|yeh|ye|yahan|idhar|mere|mera|mujhe)\b[^.?!]{0,25}?(?:\bbhi\b(?! (?:kar|karo|karna|theek|thik|chal\w*|aa|try|ho)\b)|\bmat\b)|"
    "^[^.?!।]{0,40}?(?:इस|यह|ये|मुझे)(?= )[^.?!।]{0,25}?(?:भी(?! कर)|मत)", re.IGNORECASE)


#: They say which number to use: "mere number pe karo", "isi pe kijiye" ...
_ENDS_HERE_HI = r"(?= *(?:[,.!?;\u0964]|$|(?:aur|please|ji|sir|madam|bas|na|yaar|bhai)\b))"
_USE_THIS_ONE_RE = re.compile(
    r"(?<!\bmat )(?<!\bnahi )(?<!\bna )\b(?:(?:mere|is|iss|isi|yahi|yehi)(?: (?:hi|wal[ae]|waal[ae]|apne|naye|new|current))*(?: (?:number|phone|mobile|no|line))?|(?:mere )?(?:naye |new )?mobile(?: number)?)"
    rf"(?: hi)? (?:pe|par|pr)(?: hi)?(?: (?:please|aap|ab|hamesha))*(?: (?:call|phone|fone|contact))? (?:{_VERB_HI}|kar (?:lo|lena|lijiye|do|dijiye|sakte ho|sakte hain)){_ENDS_HERE_HI}",
    re.IGNORECASE)
#: ... or that this one is right: "yeh naya hai", "yahi theek hai", "this one is correct".
_THIS_ONE_IS_RIGHT_RE = re.compile(
    r"\b(?:yeh|ye|yahi|yehi|is|isi)(?: (?:wal[aei]|waal[aei]|mera|hi))*(?: (?:number|phone|mobile|no|job|role))?(?: (?:hi|mera|to|toh))* (?:sahi|theek|thik|thek|naya|nayi|correct|right|new|current|active)(?: (?:number|wal[aei]))? (?:hai|he)"
    rf"{_ENDS_HERE_HI}(?! *\?)|\bthis (?:one|number) is (?:the )?(?:correct|right|new|current|active|fine|okay|ok)(?: one| number)?\b(?! *\?)", re.IGNORECASE)
_CALL_HI = r"(?:call|calls|phone|fone|contact|message)"
_ORDER_NOT_TO_CALL_RE = re.compile(
    rf"\b(?:{_CALL_HI}(?: {_VERB_HI})? (?:mat|na)(?: (?:kiya )?{_VERB_HI})?|(?:mat|na) {_CALL_HI}(?: {_VERB_HI})?|(?:do not|don't|dont|never|stop) call(?:ing)?\b[^,.!?;\u0964]*)", re.IGNORECASE)
#: The order names this number, every number, or the speaker without a number.
_ORDER_NAMES_OURS_RE = re.compile(
    r"\b(?:is|iss|isi|yeh|ye|mere|mera)(?: (?:wal[ae]|waal[ae]|hi|bhi|apne|naye|new|current))*(?: (?:number|phone|mobile|no|line))?(?: (?:pe|par|pr))\b|\b(?:yahan|yaha|idhar)\b|"
    r"\b(?:sab|sabhi|saare|sare|kisi|kahin|kahi|koi|dono|kabhi|again|here|any|all|list)\b|\bthis (?:number|one|phone)\b|\bmy number\b", re.IGNORECASE)
#: Another number or place, named in the order itself: "papa ke number pe", "us par", "on my father's number".
_ORDER_NAMES_ANOTHER_RE = re.compile(
    r"\b(?!(?:is|iss|isi|yeh|ye|yahi|yehi|mere|mera|apne|apna|naye|naya|new|current|this|my|the|wal[ae]|waal[ae]|ke|ka|ki|phone|mobile|number|contact|mujhe|aap|please)\b)[^\W\d_][\w']* (?:(?:ke|ka|ki|wal[ae]|waal[ae]) )*(?:(?:phone|mobile|contact) )?(?:number|phone|line|mobile|landline) (?:pe|par|pr)\b|"
    r"\b(?:us|uss|landline|office|ghar|dukaan|shop) (?:(?:wal[ae]|waal[ae]) )?(?:pe|par|pr)\b|\b(?:pehl[ae]|puran[ae]|doosr[ae]|dusr[ae]) (?:wal[ae] |waal[ae] )?(?:pe|par|pr)\b|\b(?:wahan|wahaan|udhar)\b|"
    r"\b(?:my|the|his|her|their|that) (?:[\w-]+ )?(?:[a-z]+'s|old|older|other|office|work|home|previous|second|former|company) (?:\w+ )?(?:number|phone|line|mobile|landline)\b|\b(?:his|her|their|that) (?:number|phone|line|mobile)\b|\blandline\b", re.IGNORECASE)


def _without_the_other_number(said: str) -> str:
    """"Papa ke number pe call mat karo, mere number pe karo": whoever says
    which number to use, or that this one is right, does not end our calls with
    a "don't call" that names another one. Every other order stays an order."""
    use, right = _USE_THIS_ONE_RE.search(said), _THIS_ONE_IS_RIGHT_RE.search(said)
    if use is None and right is None:
        return said

    parts, behind = [], 0  # each order with the words before it in its clause
    for found in _ORDER_NOT_TO_CALL_RE.finditer(said):
        begin = behind + max(said[behind:found.start()].rfind(mark) for mark in ",.!?;\u0964") + 1
        parts.append((begin, found.end()))
        behind = found.end()
    if any(_ORDER_NAMES_OURS_RE.search(said[begin:end]) for begin, end in parts):
        return said
    # "Yeh number sahi hai, par call mat karo" names no other number: a stop.
    for begin, end in reversed(parts):
        if _ORDER_NAMES_ANOTHER_RE.search(said[begin:end]):
            said = f"{said[:begin]} {said[end:]}"
    return said


def without_another_number_in_hindi(text: Any) -> str:
    said = str(text or "")
    return _without_the_other_number(_ANOTHER_ONE_HINDI_RE.sub(
        lambda found: found[0] if _AND_THIS_ONE_HINDI_RE.match(said[found.end():]) else " ", said))


#: "Take me off the weekend shift", "remove my name from the time table for Monday".
_OFF_THE_SHIFT_RE = re.compile(
    r"\b(?:(?:please|kindly) )?(?:take|remove|delete|strike|drop) (?:me|us|my name) (?:off|from|out of) (?:(?:the|that|this|my) )?(?:(?!(?:your|all|any|list|lists|and|or|calling|calls?|contact|phone|database)\b)[\w'-]+ ){0,2}?"
    r"(?:shifts?|rosters?|rota|schedules?|time ?tables?)\b(?! (?:calls?|calling|contact|phone|lists?)\b)", re.IGNORECASE)
#: "Don't text me, phone me": another channel, beside a wish to be called.
_MESSAGES = r"(?:texts?|texting|messages?|messaging|whats ?app|whatsapping|sms|e-?mails?|e-?mailing|mails?|mailing)"
_NO_MESSAGES_RE = re.compile(
    rf"\b(?:(?:please|kindly) )?(?:do not|don't|dont|never|stop|no more) (?:ever )?(?:(?:contact|send|sending|contacting) (?:me |us )?(?:(?:any|more|your|on|by|via|through|over|with) )*)?{_MESSAGES}\b[^,.!?;]*?(?=[,.!?;]|$|\b(?:but|just|please|instead)\b)", re.IGNORECASE)
_CALL_ME_INSTEAD_RE = re.compile(
    r"\b(?:just|please|instead|rather|only)\s+(?:call|ring|phone)(?= *(?:[,.!?;]|$|instead\b))|\b(?:call|ring|phone) (?:me )?instead\b|"
    r"(?:^|[,.!?;:]|\b(?:but|just|please|instead|rather)\b)\s*(?:(?:but|just|please|instead|rather|then|you can|you may|better) )*(?:(?:call|ring|phone) me\b(?! (?:again|names|when i)\b)|(?:give|make) (?:me )?a (?:call|ring)\b|a (?:phone )?call is (?:better|fine|okay|ok|good)\b)", re.IGNORECASE)
_NO_CALLS_EITHER_RE = re.compile(
    r"\b(?:do not|don't|dont|never|stop|no more|nor|or|not)(?: (?:ever|to|any|even|me|and))* (?:call|calls|calling|ring|ringing|phone|phoning)\b", re.IGNORECASE)


def without_a_shift_or_a_message(text: Any) -> str:
    """The text without an order that is not about our calls: a shift they want
    to leave, or messages when they would rather be rung."""
    said = str(text or "").replace("\u2019", "'")
    rest = _OFF_THE_SHIFT_RE.sub(lambda found: found[0] if _names_ours_behind(said[found.end():]) else " ", said)
    if _CALL_ME_INSTEAD_RE.search(rest) and not _NO_CALLS_EITHER_RE.search(rest):
        rest = _NO_MESSAGES_RE.sub(" ", rest)
    return str(text or "") if rest == said else rest


def without_another_matter(text: Any) -> str:
    """The text without an order that plainly concerns something else; as it was
    when the same sentence also names this number, them, all calls or our list."""
    said = str(text or "").replace("\u2019", "'")
    if _this_one_too(said):
        return str(text or "")

    def dropped(found: re.Match[str]) -> str:
        return found[0] if _names_ours_behind(said[found.end():]) else " "
    rest = without_another_number_in_hindi(_PLAINLY_SOMETHING_ELSE_RE.sub(dropped, said))
    rest = without_a_shift_or_a_message(rest)
    rest = _ASKS_WHETHER_RE.sub(" ", rest)
    return str(text or "") if rest == said else rest


def without_what_we_ask_about(text: Any) -> str:
    """The text without an order about something else or for some hours, and
    without "I never told you to stop calling"."""
    said = " ".join(str(text or "").replace("\u2019", "'").split())
    def dropped(found: re.Match[str]) -> str:
        before = re.split(r"[.!?]", said[:found.start()])[-1]
        return found[0] if _OTHERS_SAID_RE.search(before) or _TELLS_A_STORY_RE.search(before) else " "
    rest = _ONLY_THE_HOURS_RE.sub(dropped, said)
    if says_now_is_fine(said) or re.search(r"(?<!n't )(?<!not )(?<!never )\bcall me\b", rest, re.IGNORECASE):
        rest = said  # "..., call me after that": they named their time
    for pattern in (_NEVER_SAID_NOT_TO_RE, _DENIES_TO_US_RE, _ABOUT_SOMETHING_ELSE_RE, _PLAINLY_SOMETHING_ELSE_RE):
        rest = pattern.sub(dropped if rest == said else " ", rest)
    return said if rest == said else " ".join(rest.split())


_CARRIES_ON_RE = re.compile(
    r"\b(?:carry on|continue|go ahead|go on|keep going|jaari|jari|chalu|aage)\b|(?<!n't )(?<!not )(?<!never )\bcall (?:me|this|on this)\b", re.IGNORECASE)


def confirms_the_stop(text: Any) -> bool:
    """The reply to "stop here, or carry on?": "yes, take me off that role". The
    yes answers the question, whatever the order behind it names."""
    said = " ".join(str(text or "").replace("\u2019", "'").split())
    lead = re.match(rf"\W*(?:please\W+)?(?:(?:{_YES_WORD}\b|stop(?: it| here| now)?(?=[,.!;]))\W+)+(?:please\W+)?", said, re.IGNORECASE)
    if lead is None or _CARRIES_ON_RE.search(said):
        return False
    rest = said[lead.end():]
    return any(pattern.match(rest) for pattern in (_ABOUT_SOMETHING_ELSE_RE, _PLAINLY_SOMETHING_ELSE_RE, _ONLY_THE_HOURS_RE)) and not _ASKS_WHETHER_RE.match(rest)


def gate_order_in_plain_words(text: Any) -> str:
    """An order before the questions, as the readers know it: "call karna mat",
    the "now" beside a "not interested", "I told you never to call me", and a
    reproach that only sounds like a denial."""
    plain = _TOLD_NEVER_RE.sub(r"\1 not to ", no_to_the_job_and_the_calls(mat_in_front(text)))
    return _REPROACH_RE.sub(" ", plain).replace("?", " ") if _REPROACH_RE.search(plain) else plain


#: "I never gave you any order to remove my number", "... asked for it to be removed".
_GAVE_NO_ORDER_RE = re.compile(
    r"\b(?:i|we) (?:never|did not|didn't|didnt|have not|haven't|have never)(?: ever)? (?:(?:give|gave|given|make|made|place|placed|send|sent)(?: you| anyone| anybody)?(?: (?:any|an|the|such|a))*"
    r" (?:orders?|instructions?|requests?|commands?|permission|complaints?)(?: (?:like that|to you))?(?: (?:to|for|about|that you))? (?:remov\w*|delet\w*|eras\w*|block\w*|tak\w* off|stop\w*)|"
    r"(?:ask|asked|want|wanted|request|requested)(?: you)?(?: for)? (?:my|the) (?:\w+ )?(?:number|name|details|contact) to be (?:removed|deleted|erased|blocked|taken off)|"
    r"(?:say|said|ask|asked|tell|told)(?: (?:you|anyone|anybody|that|to))* (?:remove|delete|erase) (?:my|the|this) (?:\w+ )?(?:number|name|details|contact))\b"
    r"(?: (?:my|the|this) (?:\w+ )?(?:number|name|details|contact|calls?)| (?:calling|calls)(?: me)?)?(?: (?:from|off) (?:your|the) (?:list|system|database))?", re.IGNORECASE)


def without_a_denial(text: Any) -> str:
    """The text without "I never told you to stop calling"."""
    said = str(text or "").replace("\u2019", "'")
    if _REPROACH_RE.search(said):
        return str(text or "")  # "Didn't I say don't call me?" denies nothing
    rest = _DENIES_TO_US_RE.sub(" ", _NEVER_SAID_NOT_TO_RE.sub(" ", _GAVE_NO_ORDER_RE.sub(" ", said)))
    return str(text or "") if rest == said else rest


def stops_after_the_question(text: Any, shared: Callable[..., Any]) -> bool:
    """The reply to "stop here, or carry on?": what is a stop before the
    questions is one here too, unless they say carry on or tell of others."""
    import phone  # noqa: PLC0415 — the verdict names; no cycle at call time

    said = " ".join(str(text or "").replace("\u2019", "'").split())
    return bool(_unless_from_their_work(said)) and not _CARRIES_ON_RE.search(said) and not tells_of_others(said) and inbound_reader(shared)(said) == phone.CLASSIFY_OPT_OUT


def names_ours_in_the_reply(text: Any) -> bool:
    """"Don't call my office number or this one" in reply to the check question."""
    return names_ours_too(text) and not tells_of_others(text) and not _CARRIES_ON_RE.search(str(text or ""))


def ask_what_they_mean(text: Any) -> bool:
    """During the questions: we ask rather than guess."""
    return without_what_we_ask_about(text) != " ".join(str(text or "").replace("\u2019", "'").split())


#: "I never told you to stop calling": to us and about them, never "I never
#: asked them to stop calling customers".
_DENIES_TO_US_RE = re.compile(
    r"\b(?:i|we) (?:never|did not|didn't|didnt|have not|haven't|have never|never have)(?: ever)? (?:say|said|ask|asked|tell|told|want|wanted|request|requested|order|ordered|instruct|instructed|command|commanded)"
    r"(?: (?:you|your people|that|for|to))* (?:stop(?: the| these| your)? (?:calls|calling|phoning|contacting|ringing)(?: (?:me|us)\b)?(?= *(?:[.,!?;]|$)| (?:again|now|please)\b)|"
    r"(?:remove|delete|erase|block|take off|cancel) (?:me|my (?:phone |mobile )?(?:number|name|details|contact))\b|take (?:me|my (?:name|number)) off\b)|"
    r"\b(?:maine|mene|main ne|humne) (?:(?:kabhi|aapko|aapse|to|toh|aisa) )*(?:nahi|nahin) (?:bola|boli|kaha)(?: (?:hai|tha|ki|ke|aapko|mera|meri|mujhe|number|naam|list|se|call|calls|karna))* "
    r"(?:delete|hata\w*|remove|band|block)\b", re.IGNORECASE)


_NOT_INTERESTED_NOW_RE = re.compile(r"\babhi (?:(?:main|mai|mujhe|to|toh|hum) )*interest|\u0905\u092d\u0940 (?:(?:\u092e\u0948\u0902|\u092e\u0941\u091d\u0947|\u0924\u094b) )*\u0907\u0902\u091f\u0930\u0947\u0938\u094d\u091f", re.IGNORECASE)
_HINDI_NOT_NOW_CALL_RE = re.compile(
    r"\b(?P<a>)abhi (?=(?:(?:mujhe|please|aap|phir|humein) )*(?:call|phone|fone) (?:mat|na) kar|(?:(?:mujhe|please|aap|phir|humein) )*(?:call|phone|fone) (?:mat|na) kij)|"
    r"(?P<b>\b(?:call|phone|fone) (?:mat|na) (?:kar|kij)\w*) abhi\b|"
    "\u0905\u092d\u0940 (?=(?:(?:\u092e\u0941\u091d\u0947|\u092a\u094d\u0932\u0940\u091c|\u0906\u092a|\u092b\u093f\u0930) )*(?:\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928) (?:\u092e\u0924|\u0928\u093e|\u0928) )|(?P<c>(?:\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928) (?:\u092e\u0924|\u0928\u093e|\u0928) \\S+?) \u0905\u092d\u0940(?![\\u0900-\\u0963])", re.IGNORECASE)


def no_to_the_job_and_the_calls(text: Any) -> str:
    """"Interested nahi hoon, abhi call mat karo": as in English, the "now" beside
    a plain "not interested" limits nothing. The text without it, or as it was."""
    said = str(text or "")
    if not refuses_the_job(said) or _NOT_INTERESTED_NOW_RE.search(said) or _HINDI_TIME_RE.search(said) or re.search("\u092c\u093e\u0926|\u0915\u0932|\u0936\u093e\u092e|\u0938\u0941\u092c\u0939", said):
        return said
    return _HINDI_NOT_NOW_CALL_RE.sub(lambda found: found["b"] or found["c"] or "", said)


# ── a yes to the consent line with a question behind it ────────────────
#
# "Okay, that works. Which job is this?" is answered like any question, and is no
# consent: the next reply decides. When no round is left such a reply gets one
# more, or a caller who keeps agreeing loses the call. It starts nothing, so any
# word of agreement beside a question will do.

_WORD_OF_AGREEMENT_RE = re.compile(
    r"\b(?:yes|yeah|yep|yup|sure|of course|okay|ok|fine|alright|all right|agree|agreed|works|start|begin|continue|proceed|go ahead|go on|carry on|no (?:problem|issue|issues|worries)|"
    r"don't mind|do not mind|haan|haanji|ji|theek|thik|chalega|chalo|bilkul|zaroor|shuru|aage|kar sakte|kar lo|karo|koi (?:dikkat|baat|problem) nahi)\b|"
    "\u0939\u093e\u0901|\u0939\u093e\u0902|\u091c\u0940|\u0920\u0940\u0915|\u091a\u0932\u0947\u0917\u093e|\u091a\u0932\u094b|\u092c\u093f\u0932\u094d\u0915\u0941\u0932|\u091c\u093c\u0930\u0942\u0930|\u091c\u0930\u0942\u0930|\u0936\u0941\u0930\u0942|\u0906\u0917\u0947", re.IGNORECASE)
_ASKS_SOMETHING_RE = re.compile(
    r"\?|\b(?:who|what|what's|when|where|why|which|how|kaun\w*|kya|kitn[aie]|kahan|kab|kyun|kyon)\b|\b(?:can|could|may|is|are|do|does|will|would) (?:i|you|we|it|this|that|the|there)\b|\u0915\u094c\u0928|\u0915\u094d\u092f\u093e|\u0915\u093f\u0924\u0928|\u0915\u0939\u093e|\u0915\u092c|\u0915\u094d\u092f\u094b\u0902", re.IGNORECASE)
_REFUSES_OR_LATER_RE = re.compile(
    r"\b(?:not|never|refuse\w*|without|unless|rather|object|decline|delete|stop|nahi|nahin|mat|bina|later|tomorrow|tonight|another time|some other time|call (?:me )?back|call me (?:after|in|at|on)|reschedule|busy|driving|baad|kal)\b|n't\b|"
    r"\bno\b|\u0928\u0939\u0940\u0902|\u092e\u0924|\u092c\u093f\u0928\u093e|\u092c\u093e\u0926|\u0915\u0932", re.IGNORECASE)
_NO_THAT_REFUSES_NOTHING_RE = re.compile(
    r"\bno (?:problem|problems|issue|issues|worries)\b|\b(?:don't|do not) mind\b|\bkoi (?:dikkat|baat|problem) nahi\b|\b(?:don't|do not) know\b|\u0915\u094b\u0908 (?:\u092c\u093e\u0924|\u0926\u093f\u0915\u094d\u0915\u0924) \u0928\u0939\u0940\u0902", re.IGNORECASE)


def agrees_and_asks(text: Any) -> bool:
    """A word of agreement and a question in one reply, and no refusal and no
    other time: worth one more round at the consent line. Never consent."""
    said = " ".join(str(text or "").replace("\u2019", "'").split())[:600]
    return bool(_WORD_OF_AGREEMENT_RE.search(said) and _ASKS_SOMETHING_RE.search(said)) and not (
        _REFUSES_OR_LATER_RE.search(_NO_THAT_REFUSES_NOTHING_RE.sub(" ", said)))


def heard_as_a_stop(text: Any, classify: Callable[..., Any], *, during: bool = False) -> bool:
    """Does the shared reader hear a stop once the exceptions are taken out?"""
    import phone  # noqa: PLC0415 — the verdict names; no cycle at call time

    rest = str(text or "").replace("\u2019", "'")
    if classify(rest) != phone.CLASSIFY_OPT_OUT:
        return False
    refuses = refuses_the_job(rest)
    for _, without, only_during in NO_STOP_AFTER_ALL:
        if only_during and not during or (without in _ABOUT_THE_MOMENT and refuses):
            continue
        rest = without(rest)
        if not rest.strip(" ,.!?;:") or classify(rest) != phone.CLASSIFY_OPT_OUT:
            return False
    return True


#: "I told you never to call me" is "I told you not to call me".
_TOLD_NEVER_RE = re.compile(r"\b((?:i|we)(?: have|'ve)?(?: already| just| clearly)? (?:told|asked) (?:you|your \w+|you people|you guys|them)) never to (?=(?:call|contact|phone|ring)\b)", re.IGNORECASE)

#: "Kya maine nahi bola tha call mat karo?" reproaches, it denies nothing.
_REPROACH_RE = re.compile(
    r"\bkya (?:maine|mene|main ne|humne) (?:(?:aapko|aapse|pehle|pehle hi) )*(?:nahi|nahin) (?:bola|boli|kaha|kahi)(?: (?:tha|thi|hai|ki|aapko))*\b|"
    "\u0915\u094d\u092f\u093e (?:\u092e\u0948\u0902\u0928\u0947|\u092e\u0948\u0928\u0947|\u0939\u092e\u0928\u0947) (?:(?:\u0906\u092a\u0915\u094b|\u0906\u092a\u0938\u0947|\u092a\u0939\u0932\u0947) )*(?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940) (?:\u092c\u094b\u0932\u093e|\u092c\u094b\u0932\u0940|\u0915\u0939\u093e)(?: (?:\u0925\u093e|\u0925\u0940|\u0939\u0948|\u0915\u093f|\u0906\u092a\u0915\u094b))*", re.IGNORECASE)


def inbound_reader(classify: Callable[..., Any]) -> Callable[..., Any]:
    """The shared reply classifier, as it must read somebody who rang us.

    An order to stop the calls is found inside a "wrong number" and in more
    words, and a call they return is not a wish for another time. A reply that
    was changed to be read never counts as consent."""
    import phone  # noqa: PLC0415 — the verdict names; no cycle at call time

    def read(text: Any, **kwargs: Any) -> Any:
        if asks_and_orders(text) and not tells_of_others(text):
            return phone.CLASSIFY_OPT_OUT  # "did you delete my number? Delete it now"
        plain = gate_order_in_plain_words(text)
        verdict = _read_plain(plain, **kwargs)
        rest = without_a_denial(without_another_matter(plain)) if verdict == phone.CLASSIFY_OPT_OUT else plain
        if rest != plain:  # only what else they said may end the call
            verdict = _read_plain(rest, **kwargs) if rest.strip(" ,.!?;:") else None
            return verdict if verdict in (phone.CLASSIFY_OPT_OUT, phone.CLASSIFY_WRONG_NUMBER, phone.CLASSIFY_CALLBACK_REQUESTED) else None
        return _read_plain(text, **kwargs) if verdict == phone.CLASSIFY_HUMAN and plain != str(text or "") else verdict

    def _read_plain(text: Any, **kwargs: Any) -> Any:
        if _OPT_ME_OUT_RE.fullmatch(str(text or "")) or names_ours_too(text) or _NOT_THIS_BUT_THAT_RE.search(str(text or "")) or (
                orders_a_removal(text) or _ENDS_THE_CALLS_RE.search(str(text or "")) or heard_as_a_stop(text, classify)):
            return phone.CLASSIFY_OPT_OUT
        verdict = _read_turn(text, **kwargs)
        if verdict is None and states_not_them(text, None):
            return phone.CLASSIFY_WRONG_NUMBER
        rest = without_keep_requests(text)
        if verdict not in (phone.CLASSIFY_OPT_OUT, phone.CLASSIFY_REFUSED) or rest == str(text or ""):
            return verdict
        # "Don't delete my number": only what else they said may end the call.
        verdict = _read_turn(rest, **kwargs) if rest else None
        return verdict if verdict in (phone.CLASSIFY_OPT_OUT, phone.CLASSIFY_WRONG_NUMBER) else None

    def _read_turn(text: Any, **kwargs: Any) -> Any:
        verdict = _read(text, **kwargs)
        if verdict in (phone.CLASSIFY_OPT_OUT, phone.CLASSIFY_WRONG_NUMBER):
            rest = _NAMING_RE.sub(" ", str(text or "").replace("\u2019", "'"))
            if rest != str(text or "").replace("\u2019", "'"):
                verdict = _read(rest, **kwargs) if rest.strip(" ,.!?") else None
                verdict = verdict if verdict == phone.CLASSIFY_OPT_OUT else None
        if verdict in (phone.CLASSIFY_OPT_OUT, phone.CLASSIFY_REFUSED) and time_in_the_same_turn(text):
            if verdict == phone.CLASSIFY_REFUSED and not says_now_is_fine(text):
                return verdict
            later = _LATER_RE.search(str(text)) or without_a_passing_no(text) != str(text).replace("\u2019", "'")
            return phone.CLASSIFY_CALLBACK_REQUESTED if later and not says_now_is_fine(text) else None
        return verdict

    def _read(text: Any, **kwargs: Any) -> Any:
        verdict = classify(text, **kwargs)
        if verdict == phone.CLASSIFY_OPT_OUT:
            said = _CUTS_THE_CALL_RE.sub(" ", without_a_passing_no(text))
            if said != str(text or "").replace("\u2019", "'"):
                verdict = classify(said, **kwargs) if said.strip(" ,.") else phone.CLASSIFY_CALLBACK_REQUESTED
                verdict = None if verdict == phone.CLASSIFY_HUMAN else verdict
        if verdict == phone.CLASSIFY_OPT_OUT or asks_to_stop_calls(_WILL_YOU_RE.sub(" ", str(text or ""))) or _complains_of_a_wrong_number(text):
            return phone.CLASSIFY_OPT_OUT
        if verdict == phone.CLASSIFY_WRONG_NUMBER and classify(
                without_wrong_number(text), **kwargs) == phone.CLASSIFY_OPT_OUT:
            return phone.CLASSIFY_OPT_OUT
        if verdict in (None, phone.CLASSIFY_HUMAN) and "?" not in str(text or "") and _LATER_RE.search(
                without_returned_call(text)) and not says_now_is_fine(text):
            return phone.CLASSIFY_CALLBACK_REQUESTED
        if verdict == phone.CLASSIFY_CALLBACK_REQUESTED:
            if says_now_is_fine(text):
                return None
            rest = without_returned_call(text)
            if rest != str(text or "").replace("\u2019", "'"):
                verdict = classify(rest, **kwargs) if rest.strip() else None
                if verdict in (None, phone.CLASSIFY_HUMAN):
                    return phone.CLASSIFY_CALLBACK_REQUESTED if _LATER_RE.search(rest) else None
        return verdict

    return read


_GOODBYE_RE = re.compile(
    r"(?:(?:no|okay|ok|sorry|thanks|thank you|alright|fine|sir|ma'am|madam|it's okay|good|then) )*(?:bye|goodbye)"
    r"(?: (?:bye|goodbye|now|then|thanks|thank you|sir|ma'am|madam))*")


def only_says_goodbye(text: Any) -> bool:
    """"Bye", "okay, thank you, bye": they are leaving."""
    return bool(_GOODBYE_RE.fullmatch(" ".join(_tokens(str(text or "").lower().replace("\u2019", "'")))))


_HANDS_OVER_RE = re.compile(
    r"\b(?:give|giving|pass|passing|hand|handing)\s+(?:(?:her|him|it|this|you)\s+)?(?:the\s+|over\s+|to\s+)*"
    r"(?:phone|call|her|him)\b|\bput(?:ting)?\s+(?:her|him)\s+on\b|\b(?:here|there)\s+(?:she|he)\s+is\b|"
    r"\b(?:let me|i'll|i will|i'm|just)\s+(?:go\s+)?(?:call|calling|get|getting|bring)\s+(?:her|him)\b"
    r"(?!\s+(?:later|tomorrow|back|to))|\b(?:she|he)(?:'s| is) (?:coming|right here)\b|"
    r"\b(?:phone|call)\s+(?:deta|deti|dete)\b|\bbula(?:ta|ti|te|)\b", re.IGNORECASE)


def hands_over_the_phone(text: Any) -> bool:
    """"I'll give her the phone": the person we asked for is about to speak."""
    return bool(_HANDS_OVER_RE.search(str(text or "").replace("\u2019", "'")))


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
    if _given_name(segments)[0] is not None or _ASKS_BACK_RE.search(raw):
        return words > 14
    return words > 3


# ── the reply to "Am I speaking to {first}?" ───────────────────────────
#
# A wrong "no" sends the candidate away as a wrong number; a wrong "yes" names
# the role to a stranger. Whatever is not plainly one of the two is unclear.

IDENTITY_YES = "yes"
IDENTITY_NO = "no"
IDENTITY_UNCLEAR = "unclear"

_NO_WORD = r"(?:no|nope|nah|nahi|nahin|nai)"
_POLITE = r"(?:sir|madam|maam|ma'am|sorry|ji|thanks|thank you|please|really|actually)"
_YES_WORD = r"(?:yes|yeah|yep|yup|ya|yea|yah|haan|han|haa|haanji|ji)"
#: A plain yes that must stand as its own part of the sentence ("right now" is none).
_WHOLE_YES_RE = re.compile(
    r"(?:speaking|correct|right|that's (?:me|right|correct)|that is (?:me|right|correct)|it's me|it is me|it is|"
    r"you are|this is (?:me|she|he)|i am|(?:main |mai )?(?:hi )?(?:bol|baat kar) (?:raha|rahi) (?:hoon|hun|hu)|"
    r"(?:main |mai )(?:hi )?(?:hoon|hun|hu))")
_GO_ON_RE = re.compile(rf"(?:tell me|go ahead|boliye|bolo|bataiye|batao|{_POLITE})(?: {_POLITE})*")
_YES_START_RE = re.compile(rf"{_YES_WORD}\b(?:[ ]{_YES_WORD}\b)*")
#: How a question starts, for a transcript without its question mark.
_ASKS_RE = re.compile(
    r"^(?:(?:is|are|was|were|am i|do|does|did|can|could|will|would|who|who's|whose|what|what's|when|where|why|which|"
    r"how)\b(?!')|.*\b(?:kaun|kon|kahan|kahaan|kyun|kyon|kya)\b|.+\b(?:right|correct|na)$)")
_ASKS_LATER_RE = re.compile(
    r"(?:can|could|will|would) (?:you|we|i) .*\b(?:later|tomorrow|tonight|morning|afternoon|evening|another time|"
    r"after|some other)\b")
_TAG_RE = re.compile(r"right|correct|na|no|yes|is it|isn't it|am i right")
_WRONG_NUMBER_RE = re.compile(
    rf"(?:(?:{_NO_WORD}|{_POLITE}|oh|i think|i'm afraid|i am afraid|but)[ ])*"
    r"(?:(?:this is|it's|its|it is|that's|that is|you have|you've|you've got|you have got|you got|you have dialled|"
    r"you have dialed|you dialled|you dialed|you have called|you called|you've called|you have reached|"
    r"you've reached|yeh|ye|yah|aapne|aap ne)[ ])?"
    r"(?:(?:a|the|totally|completely|bilkul)[ ])*(?:wrong|galat) (?:number|person)"
    rf"(?:[ ](?:hai|hain|here|lagaya hai|laga diya|laga diya hai|mila diya|{_POLITE}))*")
_BARE_NO_RE = re.compile(
    rf"(?:{_NO_WORD}|{_POLITE})(?:[ ](?:{_NO_WORD}|{_POLITE}))*(?:[ ](?:i'm not|i am not|it's not|it is not|"
    r"it isn't|this is not|that's not me|it's not me|this is not me|not me|you're not|you are not|main nahi hoon|"
    r"main nahi|hoon))?|(?:i'm|i am|it's|it is|this is|that's|you're|you are) not(?: me)?|not me")
#: Somebody the reply talks about, so perhaps not the person we asked for.
_THIRD_PERSON_RE = re.compile(
    r"\b(?:(?<!this is )she|her|hers|she's|(?<!this is )he|him|his|he's|wo|woh|vo|unka|unki|unke|unko|uska|uski|"
    r"uske|usko)\b")
_MY_RELATIVE_RE = re.compile(
    rf"\bmy {_RELATIVE}\b(?! (?:told|said|mentioned|informed|gave me|just told))")
#: Signs that somebody else is about to be fetched, or is.
_FETCHING_RE = re.compile(
    r"\b(?:hold|hold on|wait|moment|out|phone|give|giving|pass|hand|coming|behalf|(?:one|a|ek|1) "
    r"(?:minute|min|second|sec|moment)|speak to|talk to|ruko|rukiye|ruk|deta|deti|dete|bula\w*)\b")
_AWAY = (r"(?:here|available|home|at home|in|around|reachable|with me|there|free|in town|at this number|"
         r"on this number)")


#: The words of a question inside a statement: "yes, may I know who is speaking".
_WONDERS_RE = re.compile(r"\b(?:who|who's|whose|what|what's|why|which|kaun|kon|kya)\b")


def _name_is_somebody(clean: str, names: tuple[str, ...]) -> bool:
    """The candidate's name used for another person: "Priya's phone", "for Priya"."""
    name = _any_name(names)
    return bool(re.search(
        rf"\b{name}(?: [a-z]+)?'s\b|\b{name}(?:s| is| ka| ki| ke)\b|"
        rf"\b(?:for|to|of|about|from|with|any|no|know|by) {name}\b", clean))


def _somebody_else(part: str, names: tuple[str, ...]) -> bool:
    """One statement that says plainly: the candidate is another person."""
    name = _any_name(names)
    they = rf"(?:he|she|{name})"
    whose = rf"(?:her|his|their|{name}(?:'?s)?|(?:[a-z]+ )?[a-z]+'s)"
    return any(re.search(pattern, part) for pattern in (
        rf"^(?:(?:{_NO_WORD}|{_YES_WORD}|this is|i am|i'm|im|main|mai|it's|its) )*{_their_relative(names)}"
        r"(?: (?:speaking|here|this side|(?:bol|baat kar) (?:raha|rahi|rahe) (?:hoon|hun|hu)|hoon|hun|hu))?$",
        rf"\b(?:i am|i'm|im|this is|it's|its|it is) (?:the )?{whose} (?:\w+ )?{_RELATIVE}\b(?! (?:number|phone))",
        rf"\b{whose} {_RELATIVE} (?:speaking|here|this side)$",
        rf"^(?:(?:{_NO_WORD}|wait|sorry|actually|i mean) )*{whose} {_RELATIVE}$",
        rf"\b{they}(?:'s| is) (?:my|our) (?:\w+ )?{_RELATIVE}\b",
        rf"\b{they}(?:'s| is) (?:\w+ )?(?:not {_AWAY}|out|away)$|\b{they}(?:'s| is) (?:\w+ )?not {_AWAY}\b|"
        rf"\b{they} isn't {_AWAY}\b",
        rf"\b{they}(?:'s| is) (?:(?:at|in) (?:the |her |his )?(?:work|office|school|college|hospital)|sleeping|asleep)\b",
        rf"\bon {whose} behalf\b|\bon behalf of {name}\b|^no idea$",
        rf"\byou(?:'re| are) (?:speaking|talking) (?:to|with) {whose} {_RELATIVE}\b",
        rf"\b(?:wo|woh|vo|{name}) (?:meri|mera|mere|hamari|hamara) {_RELATIVE}\b",
        rf"\b(?:i am|i'm|this is|it's|it is|that's) not (?:her|him|{name})$|\bthis isn't (?:her|him|{name})$|"
        rf"^(?:{_NO_WORD} )*not (?:her|him|{name})$",
        rf"\b(?:uska|uski|uske|unka|unki|unke|{name} (?:ka|ki|ke)) {_RELATIVE} "
        r"(?:hoon|hun|hu|(?:bol|baat kar) (?:raha|rahi|rahe) (?:hoon|hun|hu|hai|hain))\b",
        rf"\b(?:wo|woh|vo|{name}) (?:(?:abhi|yahan|yaha|ghar pe|ghar par|idhar) )*nahi(?:n)? (?:hai|hain)\b",
        rf"\b(?:main|mai) {name} nahi(?:n)?\b",
        r"\b(?:no one|nobody|no person) (?:here )?(?:by|with|of) (?:that|this) name\b",
        rf"\bno {name}(?: here)?$|\bdon't know (?:any |this )?{name}$",
    ))


def _after_yes(part: str) -> str:
    """The part without the yes it starts with ("" for a bare yes)."""
    start = _YES_START_RE.match(part)
    return part[start.end():].strip() if start else part


def _identity_parts(text: Any) -> list[tuple[str, bool]]:
    """(words of one sentence part, is it a question), without empty greetings."""
    clean = " ".join(str(text or "").lower().replace("\u2019", "'").split())
    for hindi, latin in _DEVANAGARI:
        clean = re.sub(rf"(?<!\S){hindi}(?=[\s.,!?;:\u0964]|$)", latin, clean)
    if re.search(r"[\u0900-\u0963]", clean):
        return []  # words we cannot read: never half an answer
    parts: list[tuple[str, bool]] = []
    for raw in re.findall(r"[^.,!?;:]+[.,!?;:]*", clean):
        words = _tokens(raw)
        while len(words) > 1 and words[0] in ("hello", "hallo", "hi", "hey", "oh", "um", "uh", "hmm", "so", "well",
                                              "ok", "okay", "acha", "accha", "arre"):
            words.pop(0)
        if not words or (len(words) == 1 and words[0] in ("hello", "hallo", "hi", "hey", "oh", "um", "uh", "hmm")):
            continue
        part = " ".join(words)
        after_yes = _after_yes(part)
        asks = "?" in raw or (
            not _WHOLE_YES_RE.fullmatch(after_yes) and _ASKS_RE.match(after_yes) is not None)
        parts.append((part, asks and not _ASKS_LATER_RE.fullmatch(after_yes)))
    return parts


def _says_own_name(part: str, names: tuple[str, ...]) -> bool:
    return _is_named(_name_in(_after_yes(part)), names) or bool(
        re.fullmatch(rf"(?:{_YES_WORD} )*(?:main|mai) {_any_name(names)} (?:hi )?(?:hoon|hun|hu)", part))


def _says_first_name(part: str, names: tuple[str, ...]) -> bool:
    given = _name_in(_after_yes(part))
    return _is_first_name(given, part, names) if given and _is_named(given, names) else _says_own_name(part, names[:1])


_THEIR_OWN_FAMILY_RE = re.compile(
    rf"(?:(?:i'm|i am|and|also) )*(?:(?:{'|'.join(sorted(_TITLES))}) )?(?:[a-z]+ )?(?!she's|he's|it's|that's|who's)[a-z]+'s (?:\w+ )?{_RELATIVE}")


def _own_name_first(parts: list[tuple[str, bool]], names: tuple[str, ...]) -> bool:
    """Does the turn begin with their own first name, never taken back?"""
    named = next(((part, asks) for part, asks in parts if _after_yes(part)), None)
    return bool(
        named and not named[1] and _says_first_name(named[0], names) and not _somebody_else(named[0], names)
        and not any(re.search(rf"^{_NO_WORD}\b|\b(?:wait|sorry|actually|i mean)\b", part) for part, _ in parts))


def _without_own_family(parts: list[tuple[str, bool]], names: tuple[str, ...]) -> list[tuple[str, bool]]:
    """"I'm Priya, Rahul's wife": whose wife she is says nothing against her."""
    if not _own_name_first(parts, names):
        return parts
    return [(part, asks) for part, asks in parts if not (
        _THEIR_OWN_FAMILY_RE.fullmatch(part) and not re.search(rf"\b{_any_name(names[:1])}'?s\b", part))]


def _yes_beside(parts: list[tuple[str, bool]]) -> bool:
    return any(not asks and (_YES_START_RE.match(part) or _WHOLE_YES_RE.fullmatch(part)) for part, asks in parts)


def only_family_name(text: Any, record_first_name: Any, *, asked_again: bool = False) -> bool:
    """"Sharma speaking.", "yes, Sharma here.": it may be the father. At the
    repeated question a yes beside it counts."""
    names = _names(record_first_name)
    parts = _identity_parts(text)
    if asked_again and _yes_beside(parts):
        return False
    said = [part for part, asks in parts if not asks]
    bare = [words for words in (_without_titles(_after_yes(part).split()) for part in said)
            if words and all(_is_named(word, names) for word in words)]
    if any(_says_first_name(part, names) for part in said) or any(
            _is_named(word, names[:1]) for words in bare for word in words):
        return False
    return bool(bare) or any(_says_own_name(part, names) for part in said)


_PLACE = (r"(?:office|house|home|residence|ghar|shop|store|clinic|hospital|school|college|hostel|hotel|company|reception|"
          r"front desk|help ?desk|landline|security)")
#: "Yes sister", "haan bhai" speak TO us and are no relative on the line, so
#: brother and sister count only with "speaking" or "this is the".
_SOMEBODY_ANSWERS_RE = re.compile(
    rf"\b(?:this is|it's|its|it is|i am|i'm|im|main|mai) (?:(?:the|a|an|his|her|their) (?:\w+ )?)?{_RELATIVE}\b|"
    r"^(?:the )?(?:father|mother|dad|mom|mum|husband|wife|son|daughter|papa|mummy|pita|pati|patni)$|"
    r"\b(?:this is|it's|its|it is|you(?: have|'ve)? (?:reached|called)|yeh|ye) "
    rf"(?:(?!(?:from|at|in|me|my|about|for|near|on)\b)\w+ ){{0,3}}{_PLACE}(?: (?:number|phone|line|here|speaking|hai))?$|"
    rf"^(?:the )?{_PLACE}(?: (?:speaking|here|this side))?$")


def somebody_behind_the_yes(text: Any, record_first_name: Any) -> bool:
    """"Yes, father speaking", "yes, this is the office", "yes, but not Priya":
    a yes to the call, not to the name. Asked once more, never a verdict."""
    names = _names(record_first_name)
    said = [_after_yes(part) for part, asks in _identity_parts(text) if not asks]
    if any(_RELATIVE_SPEAKS_RE.fullmatch(part) for part in said):
        return True
    if any(_says_first_name(part, names) for part in said):
        return False
    return any(_SOMEBODY_ANSWERS_RE.search(part) or re.search(rf"\bnot {_any_name(names)}\b", part) for part in said)


def doubts_the_yes(text: Any, record_first_name: Any, *, asked_again: bool = False) -> bool:
    """The words speak against a yes, whoever read one in them."""
    return only_family_name(text, record_first_name, asked_again=asked_again) or _own_name_but(
            text, record_first_name, asked_again=asked_again) or any(
        reads(text, record_first_name) for reads in (name_in_doubt, says_somebody_else, about_them, _yes_to_the_place, somebody_behind_the_yes))


#: Questions about this call itself. Any other question ("which Priya?", "who
#: are you looking for?") may come from somebody else who picked up.
_ABOUT_THE_CALL_RE = re.compile(
    r"(?:(?:and|but|so|speaking|tell me|sorry|please) )*(?:"
    r"(?:(?:may|can|could) i (?:know|ask) )?(?:who is this|who's this|who are you|who (?:is|am i) (?:calling|speaking)|"
    r"who's (?:calling|speaking)|who am i (?:speaking|talking) (?:to|with))|"
    r"(?:(?:may|can|could) i (?:know|ask) )?(?:what is|what's|what was) (?:this|it)(?: (?:all )?(?:about|regarding|for))?|"
    r"what do you want|why (?:are you calling|did you call|are you calling me|did you call me)|why|"
    r"(?:where|which company|what company)(?: are you)?(?: calling)?(?: from)?|"
    r"is (?:this|it) (?:about|regarding|for) (?:the|a|my) (?:job|interview|application|role)|"
    r"(?:aap )?kaun(?: (?:bol|baat) (?:raha|rahe|rahi)(?: kar (?:raha|rahe|rahi))?)?(?: (?:hai|hain|ho))?|"
    r"kya (?:hai|baat hai|kaam hai))(?: please)?")


# \u2500\u2500 a "no" with more behind it \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
#
# "No, he's in the canteen": what follows speaks of the candidate as another
# person, or names a place: a stranger. "No, not now": it names nobody. "No no,
# it's me": the "no" is taken back.

_ADDRESS = r"(?:bhai|bhaiya|bhaisahab|didi|behen|sister|brother|bro|boss|uncle|aunty|auntie|yaar|dear|man|beta)"
_BEHIND_NO_LEAD_RE = re.compile(rf"(?:(?:{_NO_WORD}|{_POLITE}|{_ADDRESS}|wait|okay|ok|oh|arre|are|and|but|so|see|look|well|hello)(?: |$))+")
#: The few words the readers below need, in the other script.
_IN_LATIN = {word: latin for latin, words in (
    ("nahi", "\u0928\u0939\u0940\u0902 \u0928\u0939\u0940 \u0928\u093e"), ("woh", "\u0935\u094b \u0935\u0939 \u0935\u0947"), ("yeh", "\u092f\u0939 \u092f\u0947"), ("main", "\u092e\u0948\u0902"), ("bahar", "\u092c\u093e\u0939\u0930"), ("ghar", "\u0918\u0930"),
    ("office", "\u0911\u092b\u093f\u0938 \u0911\u092b\u093c\u093f\u0938 \u0906\u092b\u093f\u0938 \u0926\u092b\u094d\u0924\u0930"), ("kaam", "\u0915\u093e\u092e"), ("school", "\u0938\u094d\u0915\u0942\u0932"), ("college", "\u0915\u0949\u0932\u0947\u091c"), ("market", "\u092e\u093e\u0930\u094d\u0915\u0947\u091f \u092c\u093e\u091c\u093e\u0930 \u092c\u093e\u091c\u093c\u093e\u0930"),
    ("dukaan", "\u0926\u0941\u0915\u093e\u0928"), ("hospital", "\u0905\u0938\u094d\u092a\u0924\u093e\u0932 \u0939\u0949\u0938\u094d\u092a\u093f\u091f\u0932"), ("reception", "\u0930\u093f\u0938\u0947\u092a\u094d\u0936\u0928"), ("so", "\u0938\u094b"), ("naha", "\u0928\u0939\u093e"), ("kha", "\u0916\u093e"),
    ("meeting", "\u092e\u0940\u091f\u093f\u0902\u0917"), ("class", "\u0915\u094d\u0932\u093e\u0938"), ("busy", "\u092c\u093f\u091c\u0940 \u092c\u093f\u091c\u093c\u0940 \u0935\u094d\u092f\u0938\u094d\u0924"), ("chala", "\u091a\u0932\u093e \u091a\u0932\u0940 \u091a\u0932\u0947"), ("nikal", "\u0928\u093f\u0915\u0932"),
    ("gaya", "\u0917\u092f\u093e \u0917\u092f\u0940 \u0917\u0908 \u0917\u090f \u0917\u092f\u0947"), ("hai", "\u0939\u0948 \u0939\u0948\u0902"), ("raha", "\u0930\u0939\u093e \u0930\u0939\u0940 \u0930\u0939\u0947"), ("pe", "\u092a\u0930 \u092a\u0947"), ("mein", "\u092e\u0947\u0902"), ("abhi", "\u0905\u092d\u0940"),
    ("aayega", "\u0906\u090f\u0917\u093e \u0906\u090f\u0917\u0940 \u0906\u090f\u0902\u0917\u0947 \u0906\u090f\u0902\u0917\u0940 \u0906\u092f\u0947\u0902\u0917\u0947"), ("call", "\u0915\u0949\u0932"), ("phone", "\u092b\u094b\u0928 \u092b\u093c\u094b\u0928"), ("number", "\u0928\u0902\u092c\u0930 \u0928\u092e\u094d\u092c\u0930"), ("mera", "\u092e\u0947\u0930\u093e \u092e\u0947\u0930\u0940 \u092e\u0941\u091d\u0947"),
    ("baad", "\u092c\u093e\u0926"), ("ji", "\u091c\u0940"), ("haan", "\u0939\u093e\u0901 \u0939\u093e\u0902"), ("hoon", "\u0939\u0942\u0901 \u0939\u0942\u0902 \u0939\u0941\u0901"),
    ("madam", "\u092e\u0948\u0921\u092e"), ("sir", "\u0938\u0930"), ("bhaiya", "\u092d\u0948\u092f\u093e \u092d\u0907\u092f\u093e"), ("didi", "\u0926\u0940\u0926\u0940"), ("uska", "\u0909\u0938\u0915\u093e \u0909\u0928\u0915\u093e"), ("uske", "\u0909\u0938\u0915\u0947 \u0909\u0928\u0915\u0947"), ("mere", "\u092e\u0947\u0930\u0947"), ("paas", "\u092a\u093e\u0938"),
    ("chhod", "\u091b\u094b\u0921\u093c \u091b\u094b\u0921"), ("bhool", "\u092d\u0942\u0932"), ("laga", "\u0932\u0917\u093e"), ("galat", "\u0917\u0932\u0924 \u0917\u093c\u0932\u0924"), ("wrong", "\u0930\u0949\u0928\u094d\u0917 \u0930\u0949\u0902\u0917"), ("number", "\u0928\u0902\u092c\u0930 \u0928\u092e\u094d\u092c\u0930"), ("samjha", "\u0938\u092e\u091d\u093e"), ("samjhi", "\u0938\u092e\u091d\u0940"),
    ("sorry", "\u0938\u0949\u0930\u0940"), ("boliye", "\u092c\u094b\u0932\u093f\u090f \u092c\u094b\u0932\u093f\u092f\u0947"), ("bataiye", "\u092c\u0924\u093e\u0907\u090f \u092c\u0924\u093e\u0907\u092f\u0947"), ("mujhe", "\u092e\u0941\u091d\u0947"), ("mera", "\u092e\u0947\u0930\u093e"), ("naam", "\u0928\u093e\u092e"), ("ke", "\u0915\u0947"), ("kar", "\u0915\u0930"), ("yahan", "\u092f\u0939\u093e\u0901 \u092f\u0939\u093e\u0902"), ("kahin", "\u0915\u0939\u0940\u0902"), ("shaam", "\u0936\u093e\u092e"), ("tak", "\u0924\u0915"),
    ("aa", "\u0906"), ("jayega", "\u091c\u093e\u090f\u0917\u093e \u091c\u093e\u092f\u0947\u0917\u093e \u091c\u093e\u090f\u0902\u0917\u0947"), ("jayegi", "\u091c\u093e\u090f\u0917\u0940 \u091c\u093e\u092f\u0947\u0917\u0940"), ("tha", "\u0925\u093e \u0925\u0940 \u0925\u0947")) for word in words.split()}
_BEHIND_NO_PLACE = (
    r"(?:office|house|residence|shop|store|stores|clinic|hospital|school|college|hostel|hotel|company|reception|front desk|help ?desk|"
    r"landline|security|restaurant|cafe|bank|salon|gym|garage|factory|warehouse|pharmacy|bakery|library|(?:police )?station|showroom|studio|"
    r"(?:private |pvt )?(?:limited|ltd)|solutions|technologies|enterprises|traders|industries|services|agency|agencies|academy|institute|"
    r"coaching|cent(?:er|re)|customer (?:care|support|service)|helpline|dukaan|dukan|society|lodge)")
_NAMES_A_PLACE_RE = re.compile(
    r"(?:this is|it's|its|it is|yeh|ye|you(?: have|'ve)? called) "
    rf"(?:(?!(?:from|at|in|me|my|our|about|regarding|for|near|on|not|too|so|very|different|another)\b)[\w&'-]+ ){{0,3}}{_BEHIND_NO_PLACE}(?: (?:desk|counter|guard|warden|manager|owner|staff))?(?: (?:here|speaking|this side|hai|only|ji))*|"
    r"you(?: have|'ve)? reached (?!(?:me|us|him|her|late|too|at|in|on|here|out|(?:the )?(?:right|correct))\b).+|"
    rf"(?:the )?{_BEHIND_NO_PLACE} (?:speaking|here|this side)|(?:the )?(?:reception|front desk|help ?desk|security|customer (?:care|support|service))(?: desk| counter)?")
_BEHIND_NO_FETCH = r"\b(?:hold|wait|moment|minute|min|second|sec|give|giving|pass|passing|hand|bula\w*|deta|deti|coming (?:now|here)|right here)\b"
#: "He called me", "she told me": our call, and nobody who is away.
_OUR_CALL_RE = re.compile(
    r"\b(?:called|calling|rang|phoned|told|said|asked|messaged|texted|mailed|emailed|contacted|gave|sent|promised|spoke|speaking|your|yours|"
    r"my name|the one)\b|\bis me\b")
_HINDI_ELSEWHERE_RE = re.compile(
    r"\b(?:(?:ghar|office|kaam|school|college|market|bazaar|bazar|dukaan|hospital|gym|meeting|class|bank|mandir|duty|chh?utti|gaon)(?: (?:pe|par|mein|me|ke liye))?"
    r" (?:chala |chali |chale )?(?:gaya|gayi|gaye|gayin|gai)|(?:ghar|office|kaam|school|college|market|dukaan|hospital|gym|meeting|class|bank|duty|chh?utti)"
    r" (?:pe|par|mein|me) (?:hai|hain|hi)|bahar|(?:so|naha|kha|kha na kha|gaadi chala|drive kar|kaam kar|padh|padha) (?:raha|rahi|rahe)|so (?:gaya|gayi|gaye)|"
    r"busy|vyast|(?:chala|chali|chale|nikal) (?:gaya|gayi|gaye)|(?:aayega|aayegi|aayenge|aaega|aaegi|aaenge|lautega|lautegi|lautenge))\b")
_NOT_ABOUT_THEM_HINDI_RE = re.compile(r"\b(?:main|mai|mera|meri|mere|mujhe|mujhse|hum|call|phone|number|nambar|baat|network|line|awaaz|kaun|tha|thi)\b")
_THE_MOMENT_RE = re.compile(
    r"\b(?:not (?:now|right now|today|at the moment|at this (?:time|moment)|a (?:good|great|right) (?:time|moment))|(?:bad|wrong) (?:time|moment)|later|busy|driving|"
    r"in the middle of|(?:can't|cannot|can not|won't|unable to) (?:talk|speak|chat|take)|(?:loud|noisy|noise)|"
    r"(?:i'm|i am) (?:(?:still|just|currently|right now|already) )?(?:at|in|on|out|outside|travell?ing|working|sleeping|eating|cooking|walking)|"
    r"call me|call (?:back|again)|some other (?:time|day)|after some time|battery|another time|tomorrow|tonight|in the (?:morning|afternoon|evening)|"
    r"abhi (?:nahi|nahin|busy|kaam|time)|baad mein|baad me|(?:main|mai) .{0,40}(?:raha|rahi|mein|me|busy) (?:hoon|hun|hu)|(?:busy|vyast) (?:hoon|hun|hu))\b")
#: "Too loud here", "urgent": what the readers take for a name behind "it's".
_NO_NAME_HERE_RE = re.compile(
    r"\b(?:this is|it's|its|it is|that's|that is) (?:too|so|very|really|quite|pretty|rather|super|extremely|urgent|important|okay|ok|fine|late|early|"
    r"loud|noisy|raining|crowded|difficult|impossible|private|personal|confidential|enough|ridiculous|spam|fraud|nothing|something|just|only|all|\w+ (?:time|hours?))\b")


_TITLE_WORD = r"(?:madam|ma'am|maam|mam|memsaab|sir|saab|sahab|boss|didi|bhaiya|bhabhi|uncle|aunty|auntie|bhai sahab)"
#: "I told you", "I'm afraid": in front of what they say about the candidate.
_I_SAID_RE = re.compile(
    r"(?:(?:(?:like |as )?i(?: have|'ve)?(?: already| just)? (?:said|told you|mentioned)(?: that)?|i think|i guess|i believe|i'm afraid|i am afraid|i'm sorry|i am sorry|actually|unfortunately|"
    r"but|and|because|right now|currently|at the moment|still|today|now|just|(?:maine |mene )?(?:bola|bataya|kaha)(?: na| tha| toh| to| ki)*|abhi|aaj|toh|to|kahin|lekin|kyunki)(?: |$))+")
_WHEN_FIRST_RE = re.compile(r"(?:after|before|by|at|in|till|until|around|from|today|tomorrow|tonight|these days|this)(?: (?!she\b|he\b|they\b)\w+){0,3} (?=(?:she|he|they)\b)")
_IS_ELSEWHERE = (
    r"(?:(?:is|'s|are|was|has|had|will be|'ll be|isn't|hasn't|won't be)(?: (?:not|just|already|still|also|now|currently|been|gone))* "
    r"(?:out|outside|away|in|at|on|with|busy|gone|left|back|home|available|around|here|asleep|unwell|ill|sick|abroad|off|to|\w+ing)|went|left|goes|comes|forgot|(?:doesn't|does not|didn't|did not|can't|cannot|won't) \w+|"
    r"(?:will|'ll|has|had) (?!this\b|that\b|it\b|do\b)\w+)\b")
_HINDI_PLACE = r"(?:ghar|office|kaam|school|college|market|bazaar|bazar|dukaan|dukan|hospital|gym|meeting|class|bank|mandir|duty|chh?utti|gaon|shaadi|canteen|kitchen|bathroom|factory|site|lunch|dinner|break|tour|leave)"
_HINDI_GONE = r"(?:gaya|gayi|gaye|gayin|gai|gyi)"
_HINDI_AWAY_RE = re.compile(
    rf"\b(?:{_HINDI_PLACE}(?: (?:pe|par|mein|me|ke liye|se))?(?: (?:bahar|abhi|hi))? (?:(?:chala|chali|chale|nikal) )?{_HINDI_GONE}|{_HINDI_PLACE} (?:pe|par|mein|me)(?: (?:abhi|hi))?(?: (?:nahi|nahin))? (?:hai|hain)|"
    rf"(?:yahan|yaha|idhar)(?: (?:abhi|pe|par))? (?:nahi|nahin) (?:hai|hain)|(?:nahi|nahin) (?:hai|hain) (?:yahan|yaha|ghar|office|abhi)|"
    rf"(?:nahane|khane|khelne|sone|lene|dene|padhne|milne|ghumne|chhodne) {_HINDI_GONE}|bahar (?:hi )?(?:hai|hain|{_HINDI_GONE}|nikal\w*|chal[aei]\w*)|(?:so|naha|kha|khana kha|gaadi chala|drive kar|kaam kar|padh|padha|khel|travel kar) (?:raha|rahi|rahe) (?:hai|hain)|so {_HINDI_GONE}|"
    rf"(?:chala|chali|chale|nikal) {_HINDI_GONE}|(?:aa|wapas aa|laut) (?:jaa?ye?ga|jaa?ye?gi|jaa?yenge|jaega|jaegi|jaenge)|(?:aayega|aayegi|aayenge|aaega|aaegi|aaenge|aayengi|lautega|lautegi|lautenge)|"
    rf"(?:chh?od|bhool|rakh) (?:ke |kar )?{_HINDI_GONE}(?= (?:hai|hain)))\b")
#: A family word used as a name, as a child says it: "papa is not at home".
_AT_HOME_WORD = r"(?:mummy|mommy|mumma|mum|mom|papa|dad|daddy|mother|father|dadi|dada|nani|nana|amma|appa|mamma|mama|chachi|chacha|mami|maa)"
_HINDI_SUBJECT = rf"(?:woh|wo|vo|voh|vah|{_AT_HOME_WORD}(?: ji)?|{_TITLE_WORD}(?: (?:ji|log))?)"
_ABOUT_ME_HINDI_RE = re.compile(r"\b(?:main|mai|mera|meri|mujhe|mujhse|hum|ham|hamara|hoon|hun|hu|call|number|nambar|baat|network|line|awaaz|kaun|tha|thi|thay)\b")
_HINDI_THEIR_PHONE_RE = re.compile(
    r"(?:uska|uski|unka|unki|{name} ka) (?:phone|mobile|fone)\b|(?:uske|unke) paas (?:abhi )?(?:phone|mobile|fone) (?:nahi|nahin)\b|(?:phone|mobile|fone) (?:abhi )?(?:uske|unke) paas (?:nahi|nahin)\b")


def _in_latin(text: Any) -> str:
    said = " ".join(str(text or "").replace("\u2019", "'").lower().split())[:600]
    return re.sub(r"[\u0900-\u0963]+", lambda word: _IN_LATIN.get(word.group(0), word.group(0)), said)


def _statements(said: str) -> list[str]:
    """The parts of a turn in one script, "?" for a question."""
    return ["?" if "?" in raw else words for raw, words in (
        (raw, " ".join(re.findall(r"[a-z0-9&'-]+|[\u0900-\u0963]+", raw))) for raw in re.findall(r"[^.,!?;:\u0964\u2026]+[.,!?;:\u0964\u2026]*", said)) if words]


def _behind_the_no(text: Any) -> list[str]:
    """The statements behind an opening "no", without the small words around
    them; [] when the turn does not open with a "no"."""
    said = _in_latin(text)
    if not re.match(rf"\W*(?:(?:oh|hello|hi|arre|sorry|ji)\W+)*{_NO_WORD}\b", said):
        return []
    out = []
    for words in _statements(said):
        lead = _BEHIND_NO_LEAD_RE.match(words)
        words = words[lead.end():].strip() if lead else words
        if words:
            out.append(words)
    return out


_WRONG_CALL = r"(?:wrong|galat|rong|\u0917\u0932\u0924|\u0917\u093c\u0932\u0924|\u0930\u0949\u0928\u094d\u0917) (?:number|nambar|call|person|\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930|\u0915\u0949\u0932)"
_THOUGHT_WRONG_RE = re.compile(
    rf"\b(?:thought|assumed|figured|felt|guessed|(?:looked|sounded|seemed) like)\b[^.?!]{{0,40}}?{_WRONG_CALL}|(?:\blaga\b|\bsamjh\w*|\u0932\u0917\u093e|\u0938\u092e\u091d)[^.?!]{{0,40}}?{_WRONG_CALL}|"
    rf"{_WRONG_CALL} (?:(?:hai|hoga|\u0939\u0948) )?(?:\blaga\b|\bsamjh\w*|\u0932\u0917\u093e|\u0938\u092e\u091d\w*)|{_WRONG_CALL}\W+(?:(?:oh|no|sorry)\W+)*(?:no no|wait|hold on|actually|my mistake|my bad|nahi nahi|oh sorry)\b", re.IGNORECASE)
_YES_BEHIND_RE = re.compile(
    r"^(?:(?:oh|no|wait|hold on|actually|my mistake|my bad|sorry|so|but|okay|ok|nahi|ji|maaf|kijiye|\u0915\u0930\u093f\u090f|\u0938\u0949\u0930\u0940) )*"
    r"(?:(?:yes|yeah|yep|yup|haan|haanji|\u0939\u093e\u0901|\u0939\u093e\u0902)(?: (?:yes|yeah|ji|haan|\u091c\u0940|sorry|please|sir|ma'am|madam))*(?: (?:go ahead|tell me|speaking|i am|continue|carry on|bol\w*|bata\w*|\u092c\u094b\u0932\w*|\u092c\u0924\u093e\w*|it's me|that's me|this is (?:me|she|he)|i'm (?:here|listening)))?|"
    r"(?:it's me|that's me|speaking|this is (?:me|she|he)))(?: (?:please|sorry|now|ji))*$", re.IGNORECASE)


def says_i_am_them(text: Any, record_first_name: Any) -> bool:
    """"I'm {name on record}" as a statement of its own: the candidate, whatever
    else the turn says about somebody else. Not "I'm Priya's mother"."""
    return _gives_own_name(text, _names(record_first_name)) and not _own_name_but(text, _names(record_first_name))


#: Behind "I'm {name}": it may be another person of that name, or a relative.
_BUT_NOT_THEM_RE = re.compile(rf"\b(?:other|another|different|(?:her|his|their|uski|uska|unki|unka|(?:candidate|applicant)'?s) (?:\w+ )?{_RELATIVE})\b|\b(?:wrong|galat|rong)\b")


#: "I'm Priya, mummy is out", "main Priya bol rahi hoon, papa so rahe hain":
#: about their family, nothing about who they are. Not "sister speaking", and
#: not when it is about the job, a number or the candidate.
_ABOUT_THEIR_FAMILY_RE = re.compile(
    r"(?P<before>^|[.,!?;:]|\b(?:and|but|because|so|sorry|actually|hoon|hun|hu|here|speaking|right now|aur|lekin|kyunki|toh|abhi)\b) *"
    rf"(?:(?:(?:he|she|that|it|woh|wo|yeh|ye)(?:'s| is)? )?(?:my|our|mera|meri|mere|hamara|hamari|hamare) (?:(?:little|elder|younger|old|chhota|chhoti|bada|badi) )?{_RELATIVE}(?: (?:hai|hain))?(?= *(?:[.,!?;:]|$))|"
    rf"(?:(?:my|our|mera|meri|mere|hamara|hamari|hamare) (?:(?:little|elder|younger|old|chhota|chhoti|bada|badi) )?)?{_RELATIVE}(?: ji)?"
    r"(?:(?:'s| is| are| was| were| has| have| had| will| just| went| left| isn't| aren't| hasn't| doesn't| can't)\b|(?= [^.,!?;:]*\b(?:hai|hain|gaya|gayi|gaye|gai)\b))"
    r"(?! (?:speaking|here|this side|on the (?:line|phone))\b)(?![^.,!?;:]*\b(?:bol|hoon|hun|hu|candidate|applicant|appl\w+|interview\w*|job|role|name|naam|number|nambar|phone|mobile|her|hers|him|his|you|priority)\b)[^.,!?;:]*)")


def _without_their_family(behind: str, names: tuple[str, ...]) -> str:
    return _ABOUT_THEIR_FAMILY_RE.sub(
        lambda found: found[0] if re.search(rf"\b{_any_name(names)}\b", found[0]) else found["before"] + " ", behind)


def _own_name_but(text: Any, record_first_name: Any, *, asked_again: bool = False) -> bool:
    """"I'm Priya, wrong number", "I'm Priya but the other Priya": asked once
    more. "Not" or a bare relative ("I'm Priya, sister") only once."""
    names = _names(record_first_name)
    if not _gives_own_name(text, names):
        return False
    said = _in_latin(text)
    behind = said[re.search(rf"\b(?:i'm|i am|my name is|my name's|myself|mera naam|main) {_any_name(names)}\b", said).end():]  # type: ignore[union-attr]
    behind = _WRONG_NOT_MEANT_RE.sub(" ", _NOT_WRONG_RE.sub(" ", behind))
    if _BUT_NOT_THEM_RE.search(behind) or re.search(_WRONG_CALL, _WRONG_NOT_MEANT_RE.sub(" ", _NOT_WRONG_RE.sub(" ", said))):
        return True
    behind = re.sub(rf"\b(?!{_any_name(names)}'s)[a-z]+'s {_RELATIVE}\b", " ", behind)  # "Rahul's wife" says who she is
    behind = _without_their_family(behind, names)
    return not asked_again and re.search(rf"\b(?:not|nahi|nahin|{_RELATIVE})\b|n't\b", behind) is not None


def _gives_own_name(text: Any, names: tuple[str, ...]) -> bool:
    if not names:
        return False
    given = rf"(?:{re.escape(names[0])}|{_any_name(names[:1])})(?: {_any_name(names)})?"
    return any(re.search(
        rf"(?:^|\b(?:and|but|so|because|sorry|yes|yeah|no|haan|here) )(?:(?:i'm|i am|my name is|my name's|myself|mera naam) {given}(?: hai)?|main {given} (?:hoon|hun|hu|bol|baat)|main {given})"
        rf"(?: (?:here|speaking|only|itself|herself|himself|and|but|so|actually|from|raha|rahi|hoon|hun|hu)\b.*)?$", words)
        for words in _statements(_in_latin(text)))


_NOT_WRONG_RE = re.compile(
    rf"(?<![\w'])(?:(?:no|nahi|nahin|nope|na|\u0928\u0939\u0940\u0902)\W+)*(?:(?:(?:it|this|that|you)(?:'s| is|'ve| have)?(?: got)? )?(?:not|never)(?: got)?|(?:it|this|that) (?:isn't|wasn't)|(?:it|this|that) ain't|you (?:don't|do not|haven't|have not|didn't|did not) (?:have|got|get|gotten|dial|dialed|dialled|call|called|reach|reached)|isn't|there's no|there is no|no)(?: (?:a|an|the|any|some|at all a))* {_WRONG_CALL}(?! *\?)|"
    rf"(?:(?:no|nahi|nahin|nope|\u0928\u0939\u0940\u0902)\W+)*(?:(?:yeh|ye|yah|\u092f\u0939|\u092f\u0947) )?(?:koi )?{_WRONG_CALL} (?:(?:to|toh|bilkul|\u0924\u094b) )?(?:nahi|nahin|\u0928\u0939\u0940\u0902)(?: (?:hai|h|laga|lagaya|\u0939\u0948|\u0932\u0917\u093e))?(?![\w\u0900-\u097f])(?! *\?)", re.IGNORECASE)


#: "I thought it was a wrong number", "is this a wrong number?": beside their
#: own name neither says that it is one.
_WRONG_NOT_MEANT_RE = re.compile(
    rf"\b(?:i |we )?(?:(?:had|just|first|actually|really|initially) )*(?:(?:was |am |were )?thinking|thought|assumed|figured|felt|guessed|(?:don't|do not|didn't|did not) think)(?: (?!and\b|but\b)[a-z']+){{0,5}} {_WRONG_CALL}|"
    rf"\b(?:it |this |that )?(?:looked|sounded|seemed) like(?: [a-z']+){{0,3}} {_WRONG_CALL}|"
    rf"(?:\b(?:mujhe|maine|mene|mujhko|main|humein|hum) )?(?:\b(?:laga|socha|samjha|samjhi)|\u0932\u0917\u093e|\u0938\u092e\u091d\u093e)(?: (?!aur\b|lekin\b)[\w\u0900-\u0963']+){{0,4}} {_WRONG_CALL}(?: (?:hai|hoga|tha|\u0939\u0948))?|"
    rf"(?:\b(?:mujhe|maine|mene) )?{_WRONG_CALL} (?:(?:hai|hoga|\u0939\u0948) )?(?:laga|samjha|samjhi|socha|\u0932\u0917\u093e|\u0938\u092e\u091d\u093e)(?: (?:tha|thi|mujhe|maine))?|"
    rf"(?:(?<=^)|(?<=[.,!;:?]))[^.,!;:?]*{_WRONG_CALL}[^.,!;:?]*\?", re.IGNORECASE)


def without_a_denied_wrong_number(text: Any, record_first_name: Any = None) -> str:
    """"No, it's not a wrong number, I'm Priya": the denial says nothing, and
    beside their own name nor does "I thought it was one". The text as it was
    when nothing else is said, or when it is a question."""
    said = " ".join(str(text or "").replace("\u2019", "'").split())
    rest = _NOT_WRONG_RE.sub(" ", said)
    if says_i_am_them(rest, record_first_name):
        rest = _WRONG_NOT_MEANT_RE.sub(" ", rest)
    rest = " ".join(rest.split()).strip(" ,.!;:-")
    if rest == said.strip(" ,.!;:-") or not re.search(r"[^\W\d_]", rest) or re.match(r"(?:is|na|right|correct)\b[^.!]*\?", rest):
        return str(text or "")
    return rest


def takes_the_wrong_number_back(text: Any, record_first_name: Any) -> bool:
    """"I thought it was the wrong number, sorry, yes, go ahead.": the last
    thing they say is a yes, and nobody else is named."""
    names = _names(record_first_name)
    said = _in_latin(text)
    found = _THOUGHT_WRONG_RE.search(said)
    if found is None or re.search(rf"\bnot {_WRONG_CALL}|{_WRONG_CALL}\?", said):
        return False
    parts = [" ".join(re.findall(r"[a-z']+|[\u0900-\u0963]+", part)) for part in re.split(r"[.,!;:\u0964\u2026]+", said[found.end():])]
    parts = [part for part in parts if part]
    if not parts or "?" in said[found.end():] or not any(_YES_BEHIND_RE.match(part) or _says_first_name(part, names) for part in parts):
        return False
    rest = " ".join(parts)
    return not (
        re.search(rf"\b(?:no|not|n't|nahi|nahin|she|he|her|him|his|{_WRONG_CALL}|woh)\b(?! no\b| wait\b)|\u0928\u0939\u0940\u0902", re.sub(r"\b(?:no no|oh no|no wait|nahi nahi)\b", " ", rest))
        or re.search(rf"\b{_RELATIVE}\b", rest) or about_them(said, names) or _gives_an_unknown_name(parts, names))


_BUT_IT_IS_ME_RE = re.compile(
    r"\b(?:it's|it is|that's|that is|this is|yes|yeah|haan|no no|wait) me\b|\bme only\b|\bmain (?:hi|to|toh) (?:hoon|hun|hu|bol)|\bmain hi\b|\bno wait\b|\bwait\W+no\b|\b(?:just |only )?(?:kidding|joking)\b|\bmazaak\b|\barr?e nahi\b|"
    r"\bspeaking\b|\bthis is (?:she|he)\b|\u092e\u0948\u0902 \u0939\u0940", re.IGNORECASE)


def softens_the_wrong_number(text: Any, record_first_name: Any) -> bool:
    """"Wrong number \u2026 no wait, it's me": asked once more, and kept. A plain
    "wrong number", or one with another name behind it, stays what it is."""
    names, said = _names(record_first_name), _in_latin(text)
    found = re.search(_WRONG_CALL, said)
    if found is None or takes_the_wrong_number_back(text, record_first_name):
        return False
    behind = said[found.end():]
    return (_BUT_IT_IS_ME_RE.search(behind) is not None or _gives_own_name(behind, names)) and not _gives_an_unknown_name(
        [" ".join(re.findall(r"[a-z']+", part)) for part in re.split(r"[.,!?;:]+", behind)], names)


def _gives_an_unknown_name(parts: list[str], names: tuple[str, ...]) -> bool:
    return any((name := _name_in(_after_yes(part))) and not _is_named(name, names) for part in parts)


def _tells_where_they_are(clause: str, names: tuple[str, ...]) -> bool:
    """"She went out", "her phone is with me", "woh so rahi hai"."""
    name = _any_name(names)
    if re.match(rf"(?:her|his|{name}'?s) (?:phone|mobile|cell|cellphone)\b(?! (?:number|called))", clause) or re.match(
            _HINDI_THEIR_PHONE_RE.pattern.replace("{name}", name), clause):
        return True
    if _OUR_CALL_RE.search(clause) or re.search(_BEHIND_NO_FETCH, clause) or re.match(
            rf"(?:she|he)(?:'s| is) (?:{name}\b|(?:right |still )?here\b|coming$|my\b|asking\b|saying\b|telling\b|speaking\b)|(?:she|he)\b.*(?<!with )(?<!near )(?<!for )\b(?:me|us)\b|(?:she|he)(?: \w+)? (?:mentioned|sounded|explained|promised|offered|picked|never picked)\b|(?:she|he) (?:was|is|seemed) (?:very|so|really|quite)\b", clause) or re.match(
            rf"{name} is (?:(?:right |now )?here|available|around|back|on (?:the )?(?:line|phone|call))\b(?! (?:after|at|from|only|by|in)\b)", clause):
        return False
    when = _WHEN_FIRST_RE.match(clause)
    clause = clause[when.end():] if when else clause
    if re.match(r"(?:she|he)(?:'s|'ll|'d)? \w|(?:please )?(?:call|try|ring|contact|phone) (?:him|her)\b", clause):
        return True
    if re.match(r"they(?: are|'re| have|'ve| will|'ll)? (?:(?:not|all|just|both) )?(?:at|in|on|out|away|gone|went|left|busy|travell?ing|sleeping|working|driving)\b", clause):
        return True
    if re.match(r"(?:(?:please )?you (?:can|could|may|should|will have to|have to|need to)|better|please) (?:to )?(?:talk to|speak to|speak with|call|reach|try|ask|catch|contact|find) (?:her|him)\b", clause):
        return True
    if re.match(rf"(?:{name}|(?:{name} )?{_TITLE_WORD}(?: ji)?|{name} ji|{_AT_HOME_WORD}(?: ji)?) ?(?=[a-z']){_IS_ELSEWHERE}(?! (?:(?:here|me)$|my\b|fine\b|right\b|correct\b|okay\b|the name\b))", clause):
        return True
    if re.match(r"(?:(?:has|is) )?(?:just )?(?:gone|went|stepped) (?:out|to|home|for|outside|on)\b", clause):
        return True
    away = _HINDI_AWAY_RE.search(clause)
    if away is None and not (re.match(rf"(?:{_HINDI_SUBJECT}|{name}) ", clause) and _HINDI_ELSEWHERE_RE.search(clause)):
        return False
    if _ABOUT_ME_HINDI_RE.search(clause):
        return False
    return away is None or away.start() == 0 or re.match(rf"(?:{_HINDI_SUBJECT}|{name}|phone|mobile|shaam|subah|raat|kal|baad|thodi|der) ", clause) is not None


#: "I'm her colleague", "call later": says nothing yet about where they are.
_NOT_YET_RE = re.compile(
    rf"\?|not {_AWAY}|(?:this is|i am|i'm) (?:her|his|their) .*|(?:please )?(?:call|try|phone|ring)(?: back)?(?: again)?(?: (?:later|tomorrow|after|in|at|tonight).*)?|no idea")

#: Words that may bring in the person a later "she" is about, or the speaker.
_MAY_MEAN_ANOTHER_RE = re.compile(
    r"\b(?:i|i'm|i've|i'll|me|my|mine|we|our|us|you|your|someone|somebody|anyone|lady|gentleman|man|woman|girl|boy|guy|person|people|team|hr|baby|kid|kids|child|doctor|teacher|"
    r"is|was|calls?|called|main|mai|mera|meri|mere|mujhe|hum|ham|hoon|aap|aapka|aapke|kisi|koi|ek)\b")


PLAINLY, LOOSELY = "plainly", "loosely"


def about_them(text: Any, record_first_name: Any) -> bool:
    """Somebody else at the phone, who shows it only by speaking about the
    candidate: she, he, "woh" or the name, and where they are ("he's in the
    canteen", "woh bahar gayi hain"), or "no" and a place. Not when they give the
    name as their own, fetch the candidate, or tell of another person ("my son is
    sleeping")."""
    return _speaks_about_them(text, record_first_name) == PLAINLY


def loosely_about_them(text: Any, record_first_name: Any) -> bool:
    """It may be the candidate or somebody else: "boss is out", "papa is
    sleeping", "meeting mein hain", "this is the reception". Asked once more,
    never a reason to throw a recording away, and nothing beside a yes."""
    return _speaks_about_them(text, record_first_name) == LOOSELY and not _has_a_yes(text)


_THEIR_OWN_RELATIVE_RE = re.compile(rf"\b(?:my|our|mera|meri|mere|hamara|hamari|hamare) (?:(?!name\b|number\b)[\w-]+ )?{_RELATIVE}\b")


def names_a_relative(text: Any, record_first_name: Any) -> bool:
    """"She's crying, sorry, my daughter": "she" may be the child beside them,
    so no word of it throws the recording away. Not behind a "no", and not when
    the name on record is in it ("Priya is my daughter, she's out")."""
    names, said = _names(record_first_name), _in_latin(text)
    return _THEIR_OWN_RELATIVE_RE.search(said) is not None and re.match(rf"\W*(?:(?:oh|hello|hi|arre|sorry|ji)\W+)*{_NO_WORD}\b", said) is None and not (
        names and re.search(rf"\b{_any_name(names)}(?:'?s)?\b", said))


def _has_a_yes(text: Any) -> bool:
    return any(re.fullmatch(rf"(?:(?:oh|ok|okay|hello|hi|so) )*{_YES_WORD}(?: {_YES_WORD})*", words) for words in _statements(_in_latin(text))) or opens_with_yes(text)


def _yes_to_the_place(text: Any, _names_on_record: Any) -> bool:
    """"Yes, this is the reception": a yes to the place, not to the name."""
    return any(_NAMES_A_PLACE_RE.fullmatch(re.sub(rf"^(?:(?:{_NO_WORD}|{_YES_WORD}|okay|ok|hello|hi|ji) )+", "", words)) for words in _statements(_in_latin(text)))


_ABOUT_THEM_WORD = r"(?:she|he|her|him|his|woh|wo|vo|voh|vah|uska|uski|uske|unka|unki|unke)"


def _speaks_about_them(text: Any, record_first_name: Any) -> str:
    names = _names(record_first_name)
    known = {bones for bones in map(_consonants, names) if len(bones) > 1}
    said = re.sub(r"[\u0900-\u0963]+", lambda word: names[0] if word.group(0) not in _HINDI_SMALL and _consonants(word.group(0)) in known else word.group(0),
                  _in_latin(text))  # the name in either script
    if hands_over_the_phone(said):
        return ""
    if says_i_am_them(said, names) or re.search(r"\bnow (?:i'm|i am) (?:here|back)\b|\b(?:i'm|i am) (?:here|back) now\b", said):
        return ""
    clauses, found = [], ""
    refused = re.match(rf"\W*(?:(?:oh|hello|hi|arre|sorry|ji)\W+)*{_NO_WORD}\b", said) is not None
    for words in _statements(said):
        plain = re.sub(rf"^(?:(?:{_NO_WORD}|{_YES_WORD}|okay|ok|oh|hello|hi|hey|arre|sorry|look|see|well|no no)(?: |$))+", "", words)
        lead = _I_SAID_RE.match(plain)
        plain = plain[lead.end():] if lead else plain
        bare = _BEHIND_NO_LEAD_RE.match(plain)
        clauses.append((plain, plain[bare.end():].strip() if bare else plain))
    if any(_WHOLE_YES_RE.fullmatch(bare) or _says_first_name(plain, names) for plain, bare in clauses):
        return ""
    for plain, bare in clauses:
        if not plain or not bare and _BEHIND_NO_LEAD_RE.fullmatch(plain + " "):
            continue
        for clause in (plain, bare):
            if re.search(rf"\breached {_any_name(names)}$", clause):
                return ""
            place = _NAMES_A_PLACE_RE.fullmatch(clause) is not None
            if place or _tells_where_they_are(clause, names):
                if re.search(rf"\b(?:{_ABOUT_THEM_WORD}|{_any_name(names)}(?:'?s|'ll)?)\b", clause) or (
                        refused and (place or clause.startswith("they")) and not re.search(r"\b(?:i|i'm|i'll|me|my|main|mujhe)\b", said)):
                    return PLAINLY
                if re.match(rf"(?:{_TITLE_WORD}|{_AT_HOME_WORD}|they)\b", clause):
                    return LOOSELY  # a later "he" is papa
                found = LOOSELY
                break
        if found == "" and re.fullmatch(rf"not {_AWAY}(?: (?:right now|now|today|at the moment))?", plain):
            found = LOOSELY  # "not at home": who?
            continue
        if found == "" and not _NOT_YET_RE.fullmatch(plain) and (_MAY_MEAN_ANOTHER_RE.search(plain) or _RELATIVE_WORD_RE.search(plain)):
            return ""
    return found


_OWN_STATEMENT_RE = re.compile(
    rf"(?:(?:{_YES_WORD}|okay|ok|hello|hi|sorry|no) )*(?:speaking|(?:it's|it is|that's|that is|this is) me|this is (?:she|he)|(?:main |mai )(?:hi )?(?:bol|baat kar) (?:raha|rahi) (?:hoon|hun|hu)|(?:main|mai) hi (?:hoon|hun|hu))(?: (?:here|only|ji))?")


def says_it_is_them(text: Any, record_first_name: Any) -> bool:
    """Their own statement ("speaking", "this is she", "I'm Priya"), more than a
    bare yes: beside a judge that heard the candidate it settles the question."""
    return says_i_am_them(text, record_first_name) or not _own_name_but(text, record_first_name) and re.search(
        _WRONG_CALL, _in_latin(text)) is None and any(_OWN_STATEMENT_RE.fullmatch(words) for words in _statements(_in_latin(text)))


def opens_with_yes(text: Any) -> bool:
    return re.match(rf"\W*(?:(?:hello|hi|oh|ok|okay)\W+)*{_YES_WORD}\b", _in_latin(text)) is not None


def _without_talk_of_others(parts: list[tuple[str, bool]], names: tuple[str, ...]) -> list[tuple[str, bool]]:
    """"My daughter is sick, she's sleeping": "she" is the daughter."""
    out, other = [], False
    for part, asks in parts:
        if re.match(rf"(?:(?:{_NO_WORD}|{_YES_WORD}|but|and|sorry) )*(?:my|our|mera|meri|mere|hamara|hamari) (?!name\b|number\b)", part) and not re.search(
                rf"\b{_any_name(names)}\b", part):
            other = True
        elif other and re.match(r"(?:(?:and|but|so|because) )*(?:she|he|woh|wo|vo)\b", part):
            continue
        out.append((part, asks))
    return out


def only_says_not_now(text: Any, record_first_name: Any) -> bool:
    """"No bhai, not now", "no, I'm driving": no word about who they are."""
    clauses = _behind_the_no(text)
    return bool(clauses) and _THE_MOMENT_RE.search(clauses[0]) is not None and not (
        _THIRD_PERSON_RE.search(" ".join(clauses)) or gives_another_name(text, record_first_name)
        or says_somebody_else(text, record_first_name))


_SPEAKS_THEMSELF_RE = re.compile(
    r"(?:yes )?(?:speaking|that's me|that is me|it's me|it is me|this is (?:me|she|he)|i am|i'm the one|i am the one|me only|"
    r"(?:main |mai )?(?:hi )?(?:bol|baat kar) (?:raha|rahi) (?:hoon|hun|hu)|(?:main |mai )(?:hi )?(?:hoon|hun|hu))(?: (?:only|itself|ji|sir|madam))*")


def _takes_the_no_back(parts: list[tuple[str, bool]], names: tuple[str, ...]) -> bool:
    """"No no, it's me", "no, sorry, yes, speaking", and nothing else. A single
    "no, it's me" stays unclear: a stranger may say it too."""
    said, nos = [], 0
    for part, asks in parts:
        if asks:
            return False
        lead = re.match(rf"(?:(?:{_NO_WORD}|sorry|wait|arre|are|oh)(?: |$))+", part) if not said else None
        if lead:
            nos += len(re.findall(rf"\b{_NO_WORD}\b", lead.group(0)))
            part = part[lead.end():].strip()
        if part:
            said.append(part)
    if not nos or not said:
        return False
    a_yes = any(_YES_START_RE.match(part) for part in said)
    themself = any(_SPEAKS_THEMSELF_RE.fullmatch(_after_yes(part)) or _says_first_name(part, names) for part in said)
    return (nos > 1 and (a_yes or themself) or a_yes and themself) and all(
        not _after_yes(part) or _SPEAKS_THEMSELF_RE.fullmatch(_after_yes(part)) or _GO_ON_RE.fullmatch(_after_yes(part))
        or _says_first_name(part, names) and _name_in(_after_yes(part)) is not None for part in said)


def read_identity_reply(text: Any, record_first_name: Any, *, asked_again: bool = False) -> str:
    """The reply to the closed question; an unclear one may still state a wrong
    number in more words ("wrong number hai bhai")."""
    reading = _read_identity_reply(text, record_first_name, asked_again=asked_again)
    if reading == IDENTITY_UNCLEAR and states_not_them(text, record_first_name) and not (
            softens_the_wrong_number(text, record_first_name) or takes_the_wrong_number_back(text, record_first_name)
            or _own_name_but(text, record_first_name)):
        return IDENTITY_NO
    return reading


def _read_identity_reply(text: Any, record_first_name: Any, *, asked_again: bool = False) -> str:
    """The reply to the closed question, read without a model.

    A yes needs a clear yes, or the name given as the speaker's own, and
    nothing in the reply that gives another name or points to somebody else.
    A question next to a bare yes makes it unclear; next to their own name it
    is only a question ("Yes, this is Priya. You called me?"). A question is
    never a no, and "wrong number" is one only when it is stated. A bare repeat
    of the name is neither. ``asked_again``: the reply to the repeated question;
    a leading yes then counts with a question behind it ("Yes, what is this
    about?"), or an annoyed candidate is sent away."""
    if name_in_doubt(text, record_first_name):
        return IDENTITY_UNCLEAR
    first = _names(record_first_name)
    if _own_name_but(text, first, asked_again=asked_again) or softens_the_wrong_number(text, first) or takes_the_wrong_number_back(text, first):
        return IDENTITY_UNCLEAR
    if says_i_am_them(text, first) and not states_not_them(text, first):
        return IDENTITY_YES
    if loosely_about_them(text, first):
        return IDENTITY_UNCLEAR
    if about_them(text, first) and (asked_again or not opens_with_yes(text)):
        return IDENTITY_NO
    parts = _without_talk_of_others(_identity_parts(text), first)
    if not parts:
        return IDENTITY_UNCLEAR
    if _takes_the_no_back(parts, first):
        return IDENTITY_YES
    parts = _without_own_family(parts, first)
    said = [part for part, asks in parts if not asks]
    if any(_somebody_else(part, first) for part in said):
        return IDENTITY_UNCLEAR if _own_name_first(parts, first) else IDENTITY_NO
    tagged = any(asks and _TAG_RE.fullmatch(part) for part, asks in parts[1:])  # "..., right?"
    wrong_number = not tagged and any(_WRONG_NUMBER_RE.fullmatch(part) for part in said)
    clean = re.sub(r"\b(?:on|from) my (?:phone|mobile)\b|\b(?:find|found|figure|check) (?:it )?out\b", " ",
                   " ".join(part for part, _ in parts))
    opening = parts[0][0]
    start = _YES_START_RE.match(opening)
    # Beside a yes the family name will do (once asked again); alone it never does.
    says_own = _says_own_name if _yes_beside(parts) else _says_first_name
    own_at = next((i for i, (part, asks) in enumerate(parts) if not asks and says_own(part, first)), None)
    other_name = any(name and not _is_named(name, first) for name in (_name_in(_after_yes(part)) for part in said))
    saying_no = [i for i, (part, _) in enumerate(parts) if re.fullmatch(rf"{_NO_WORD}(?: (?:{_NO_WORD}|wait))*", part)]

    yes_first = asked_again and all(
        not asks or _ABOUT_THE_CALL_RE.fullmatch(_after_yes(part)) for part, asks in parts)

    if start or _WHOLE_YES_RE.fullmatch(opening) or own_at is not None:
        rest = opening[start.end():].strip() if start else ""
        if re.match(rf"{_NO_WORD}\b(?! (?:problem|issue|issues|worries)\b)", rest):
            if start.group(0) == "ji" and _BARE_NO_RE.fullmatch(rest) and len(parts) == 1:  # type: ignore[union-attr]
                return IDENTITY_NO  # "ji nahi"
            return IDENTITY_UNCLEAR
        if (
            wrong_number or _WRONG_NUMBER_RE.fullmatch(rest) or other_name
            or tagged or (own_at is None and not yes_first and any(asks for _, asks in parts))
            or any(i > (-1 if own_at is None else own_at) for i in saying_no)
            or _THIRD_PERSON_RE.search(clean) or _MY_RELATIVE_RE.search(clean) or _FETCHING_RE.search(clean)
            or (own_at is None and not yes_first and _WONDERS_RE.search(clean)) or re.search(r"\bnot (?:me|my|mine)\b", clean)
            or re.search(r"\b(?:wrong|galat)\b", re.sub(r"\bthought .*?\bwrong\b", "", clean))
            or _name_is_somebody(clean, first) or somebody_behind_the_yes(text, first)
            or only_family_name(text, first, asked_again=asked_again)
            or (own_at is not None and re.search(rf"\b{_RELATIVE}\b", parts[own_at][0]))
        ):
            return IDENTITY_UNCLEAR
        return IDENTITY_YES
    if wrong_number:
        return IDENTITY_NO
    if len(said) == len(parts) and all(_BARE_NO_RE.fullmatch(part) for part in said) and any(
            re.search(rf"\b{_NO_WORD}\b|\bnot me\b", part) for part in said):
        return IDENTITY_NO
    if re.match(rf"{_NO_WORD}\b", opening) and other_name and not _NO_NAME_HERE_RE.search(clean) and read_caller_name(
            text, record_first_name)[0] == NAME_OTHER:
        return IDENTITY_NO
    return IDENTITY_UNCLEAR


def gives_another_name(text: Any, record_first_name: Any) -> bool:
    """"This is Vikram": asking again would not help. A name close to the one
    on record may be a hearing error, so it is not one."""
    names = _names(record_first_name)
    for part, asks in _identity_parts(text):
        given = None if asks else _name_in(_after_yes(part))
        if given and names and not _is_named(given, names) and not _close_to(given, names):
            return True
    return False


# \u2500\u2500 "wrong number hai bhai": a stranger, in any ordinary sentence \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
#
# Read by whole clause: the statement, with the small words people put around
# it. A question, a doubt, a yes or another clause that changes the sense and
# it is not stated. A miss keeps a stranger's recording; a false one sends a
# candidate away as the wrong person.

_WRONG_WORD = r"(?:wr?ong|rong|worng|wrng|galat|galath|ghalat)"
_BESIDE_IT = (
    r"(?:no|nope|nah|nahi|nahin|nai|sorry|hello|hallo|hi|hey|oh|ah|uh|um|hmm|sir|madam|ma'am|maam|bhai|bhaiya|bhaisahab|yaar|ji|please|okay|ok|"
    r"thanks|thank you|bye|bye bye|goodbye|excuse me|look|listen|man|boss|dear|arre|are|namaste|namaskar|actually|really|and|so|then|now|just|"
    r"i think|i guess|i believe|i'm afraid|i am afraid|i told you|i said|as i said|mujhe lagta hai|lagta hai|phir se|again|here|this side|"
    r"rakhta hoon|rakhti hoon|rakh raha hoon|rakh rahi hoon|phone rakho|no problem|no issues?|koi baat nahi|"
    r"(?:please )?(?:check|dial|try) (?:the |your )?(?:right |correct )?number(?: again| properly| once)?|check (?:again|karo|kar lo|kijiye|kar lijiye)|"
    r"(?:please )?(?:do not|don't|dont|stop) (?:call|calling)(?: me| us| here| this number| again)*|"
    r"\u0928\u0939\u0940\u0902|\u0928\u0939\u0940|\u091c\u0940|\u0938\u0949\u0930\u0940|\u0939\u0947\u0932\u094b|\u0939\u0948\u0932\u094b|\u092d\u093e\u0908|\u092d\u0948\u092f\u093e|\u0938\u0930|\u092e\u0948\u0921\u092e|\u0938\u093e\u0939\u092c|\u092f\u093e\u0930|\u0905\u0930\u0947|\u092e\u093e\u092b\u093c \u0915\u0940\u091c\u093f\u090f|\u092e\u093e\u092b \u0915\u0940\u091c\u093f\u090f|\u0927\u0928\u094d\u092f\u0935\u093e\u0926|\u0925\u0948\u0902\u0915 \u092f\u0942|\u092c\u093e\u092f|\u0930\u0916\u0924\u093e \u0939\u0942\u0902|\u0930\u0916\u0924\u093e \u0939\u0942\u0901|\u0930\u0916\u0924\u0940 \u0939\u0942\u0902|\u0930\u0916\u0924\u0940 \u0939\u0942\u0901)")
_IS_WRONG = (
    r"(?:(?:this is|it's|its|it is|that's|that is|this|it|must be|this must be|there is|there's|"
    r"(?:i|we)(?: have|'ve)? (?:got|dialled|dialed|called|rang|rung|reached)|"
    r"(?:you|you people|you guys|u)(?:'ve| have|ve)?(?: just)?(?: got| gotten| have| reached| dialled| dialed| called| rung| rang| phoned| contacted)?|"
    r"(?:you|you're|you are|youre|u)(?: keep| always)? (?:calling|dialling|dialing|ringing|phoning|talking to|speaking to|speaking with|talking with)|"
    r"(?:someone|somebody|they)(?: has| have|'ve)? (?:gave|given) you|yeh|ye|yah|yeh to|ye to|aap|aapne|aap ne|aapka|aapse|mujhe) )?"
    r"(?:(?:a|the|totally|completely|clearly|obviously|definitely|just|bilkul|ek) )*"
    rf"{_WRONG_WORD} (?:number|nambar|num|no|person|party|call|dial|guy|man|woman|lady|aadmi|banda|insaan|jagah)"
    r"(?: (?:hai|hain|he|par|pe|ko|se|call|phone|dial|lag|laga|lagaya|lagayi|gaya|gayi|diya|diye|liya|mila|milaya|ho|hua|kiya|kar|rahe|raha|aaya|aa|baat|here|aapne|aap ne|aap))*"
    r"|(?:\u092f\u0939|\u092f\u0947|\u0906\u092a|\u0906\u092a\u0928\u0947|\u0906\u092a\u0915\u093e|\u0906\u092a\u0938\u0947|\u092e\u0948\u0902\u0928\u0947|\u092f\u0939 \u0924\u094b|\u092f\u0947 \u0924\u094b|\u092e\u0941\u091d\u0947 \u0932\u0917\u0924\u093e \u0939\u0948 )? ?(?:\u0917\u0932\u0924|\u0917\u093c\u0932\u0924|\u0930\u0949\u0928\u094d\u0917|\u0930\u0949\u0902\u0917|\u0930\u093e\u0902\u0917|\u0930\u093e\u0901\u0917|\u0930\u094b\u0902\u0917|\u0930\u094c\u0902\u0917) (?:\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930|\u0906\u0926\u092e\u0940|\u091c\u0917\u0939|\u0915\u0949\u0932|\u0935\u094d\u092f\u0915\u094d\u0924\u093f|\u0907\u0902\u0938\u093e\u0928|\u092a\u0930\u094d\u0938\u0928)"
    r"(?: (?:\u0939\u0948|\u0939\u0948\u0902|\u092a\u0930|\u092a\u0947|\u0915\u094b|\u0938\u0947|\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928|\u0932\u0917|\u0932\u0917\u093e|\u0932\u0917\u093e\u092f\u093e|\u0917\u092f\u093e|\u0917\u0908|\u0926\u093f\u092f\u093e|\u0926\u093f\u090f|\u0932\u093f\u092f\u093e|\u092e\u093f\u0932\u093e|\u092e\u093f\u0932\u093e\u092f\u093e|\u0939\u094b|\u0939\u0941\u0906|\u0915\u093f\u092f\u093e|\u0915\u0930|\u0930\u0939\u0947|\u0930\u0939\u093e|\u0906\u092f\u093e|\u0906|\u092c\u093e\u0924))*"
    r"|(?:this is|it's|it is|i am|i'm)(?: not (?:him|her|he|she|mine|the person)(?: (?:it's|this is|i am|i'm))?)? (?:someone|somebody) else(?:'s (?:number|phone|mobile))?"
    r"|(?:this|it) (?:number |phone )?(?:belongs to|is with) (?:someone|somebody) else"
    r"|(?:(?:yeh|ye|yah) )?(?:number |phone )?kisi (?:aur|dusre|doosre) (?:ka|ki|ke)(?: (?:number|phone))?(?: hai)?(?: (?:yeh|ye|yah))?|(?:main |mai )?koi aur (?:hoon|hun|bol raha hoon|bol rahi hoon|hai)"
    r"|(?:(?:\u092f\u0939|\u092f\u0947) )?(?:\u0928\u0902\u092c\u0930 |\u092b\u094b\u0928 )?\u0915\u093f\u0938\u0940 (?:\u0914\u0930|\u0926\u0942\u0938\u0930\u0947) (?:\u0915\u093e|\u0915\u0940|\u0915\u0947)(?: (?:\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930|\u092b\u094b\u0928))?(?: \u0939\u0948)?"
    r"|(?:i am|i'm) not (?:the|that) (?:person|one|guy|girl|lady|man)(?: (?:that |whom? )?(?:you're|you are|you want|you were|you) ?(?:looking for|calling|searching for|asking for|want|need|trying to reach)?)?"
    r"|(?:this|this number|it) (?:is not|isn't) (?:her|his|hers|their) ?(?:number|phone|mobile)?"
    r"|(?:she|he) (?:doesn't|does not|no longer|isn't|is not|is no longer|'s not|has|have)(?: (?:live|lives|living|stay|stays|staying|work|works|working|use|uses|using|with|us|me|on|at|in|"
    r"here|this|number|phone|house|address|any more|anymore|moved|left|away|out))+|(?:he's|she's) (?:not|no longer)(?: (?:here|at this number|on this number|living here|staying here|with us|in this house))"
    r"|(?:i|we) (?:do not|don't|dont|never) (?:know|heard of|hear of) (?:her|him|them|(?:this|that|the|any|any such|such|such a) (?:person|name|lady|girl|guy|man|woman))(?: at all)?"
    r"|(?:main |hum )?(?:usko|use|unko|unhe|inko|inhe|isko|ise|aise kisi ko|is naam ke kisi ko) (?:nahi|nahin) (?:jaanta|jaanti|janta|janti|jaante|jante)(?: hoon| hun| hain)?"
    r"|(?:\u092e\u0948\u0902 |\u0939\u092e )?(?:\u0909\u0938\u0915\u094b|\u0909\u0938\u0947|\u0909\u0928\u0915\u094b|\u0909\u0928\u094d\u0939\u0947\u0902|\u0907\u0928\u0915\u094b|\u0907\u0928\u094d\u0939\u0947\u0902|\u0907\u0938\u0915\u094b|\u0907\u0938\u0947|\u0910\u0938\u0947 \u0915\u093f\u0938\u0940 \u0915\u094b) (?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940) \u091c\u093e\u0928(?:\u0924\u093e|\u0924\u0940|\u0924\u0947)(?: \u0939\u0942\u0902| \u0939\u0942\u0901| \u0939\u0948\u0902)?"
    r"|(?:no one|nobody|there is no one|there's no one|there is nobody|there's nobody|no such person|there is no such person|there's no such person)(?: (?:by|with|of|called) (?:that|this) name)?(?: (?:here|lives here|stays here|at this number|on this number|in this house))?"
    r"|(?:yahan |yaha |yahaan )?(?:is|iss|us|aise) naam (?:ka|ki|ke) (?:yahan )?koi (?:yahan )?(?:nahi|nahin)(?: (?:hai|hain|rehta|rehti|rehte))*"
    r"|(?:\u092f\u0939\u093e\u0902 |\u092f\u0939\u093e\u0901 |\u0907\u0927\u0930 )?(?:\u0907\u0938|\u0909\u0938|\u0910\u0938\u0947) \u0928\u093e\u092e (?:\u0915\u093e|\u0915\u0940|\u0915\u0947) (?:\u092f\u0939\u093e\u0902 |\u092f\u0939\u093e\u0901 )?\u0915\u094b\u0908 (?:\u092f\u0939\u093e\u0902 |\u092f\u0939\u093e\u0901 )?(?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940)(?: (?:\u0939\u0948|\u0939\u0948\u0902|\u0930\u0939\u0924\u093e|\u0930\u0939\u0924\u0940|\u0930\u0939\u0924\u0947))*"
    r"|(?:\u092f\u0939|\u092f\u0947) (?:\u0909\u0928\u0915\u093e|\u0909\u0928\u0915\u0940|\u0909\u0938\u0915\u093e|\u0909\u0938\u0915\u0940) (?:\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930|\u092b\u094b\u0928) (?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940)(?: \u0939\u0948)?|(?:yeh|ye|yah) (?:unka|unki|uska|uski) (?:number|phone) (?:nahi|nahin)(?: hai)?")
#: X is the name on record.
_IS_NOT_X = (
    r"(?:there (?:is|are) |there's )?(?:no|nobody called|nobody named|no one called|no one named|nobody by the name of|no one by the name of) {x}(?: (?:here|lives here|living here|stays here|at this number|on this number|in this house))"
    r"|(?:there (?:is|are) |there's |nobody called |no one called |nobody named |no one named )(?:no )?{x}"
    r"|(?:i am|i'm|this is|this|it's|it is|that's)(?: definitely| surely)? (?:not|isn't) {x}(?:'?s (?:number|phone|mobile|line))?|this isn't {x}(?:'?s (?:number|phone|mobile|line))?|not {x}(?:'?s (?:number|phone|mobile))?"
    r"|(?:this|this number|it) (?:is not|isn't|does not|doesn't) (?:belong to |with )?{x}(?:'?s)?(?: (?:number|phone))?"
    r"|{x}(?: \w+)? (?:doesn't|does not|don't|do not|no longer|not|is not|isn't)(?: (?:live|lives|stay|stays|here|at|on|this|number|have|has|use|uses|in|house|any more|anymore))+"
    r"|(?:i|we) (?:do not|don't|dont) (?:know|have) (?:any |a |this |that )?(?:person called |person named |one called |one named )?{x}"
    r"|(?:(?:yeh|ye|yah) )?(?:number |phone )?{x} (?:ji )?(?:ka|ki|ke)(?: (?:number|nambar|phone|mobile))? (?:nahi|nahin)(?: (?:hai|hain|he))?(?: (?:yeh|ye|yah))?"
    r"|(?:(?:main|mai|mein|me|hum|ye|yeh) )?{x} (?:nahi|nahin)(?: (?:hoon|hun|hu|hai|hain|bol|raha|rahi))*(?: (?:main|yahan))?|(?:main|mai) (?:nahi|nahin) (?:hoon |hun )?{x}"
    r"|(?:(?:yahan|yaha|yahaan|idhar|yahan par|yahan pe|is number pe|is number par|is ghar mein) )?(?:koi )?{x}(?: ji| naam ka koi| naam ki koi)?(?: (?:yahan|yaha|idhar|yahan par|yahan pe))? (?:nahi|nahin)(?: (?:hai|hain|rehta|rehti|rehte))*(?: (?:yahan|yaha))?"
    r"|(?:main |hum )?(?:kisi )?{x} ko (?:nahi|nahin) (?:jaanta|jaanti|janta|janti|jaante|jante)(?: hoon| hun| hain)?"
    r"|(?:(?:\u092f\u0939|\u092f\u0947) )?(?:\u0928\u0902\u092c\u0930 |\u092b\u094b\u0928 )?{x} (?:\u091c\u0940 )?(?:\u0915\u093e|\u0915\u0940|\u0915\u0947)(?: (?:\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928|\u092e\u094b\u092c\u093e\u0907\u0932))? (?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940)(?: (?:\u0939\u0948|\u0939\u0948\u0902))?"
    r"|(?:(?:\u092e\u0948\u0902|\u092e\u0948|\u0939\u092e) )?{x} (?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940)(?: (?:\u0939\u0942\u0902|\u0939\u0942\u0901|\u0939\u0941|\u0939\u0948|\u092c\u094b\u0932|\u0930\u0939\u093e|\u0930\u0939\u0940))*"
    r"|(?:(?:\u092f\u0939\u093e\u0902|\u092f\u0939\u093e\u0901|\u0907\u0927\u0930|\u092f\u0939\u093e\u0902 \u092a\u0930|\u092f\u0939\u093e\u0901 \u092a\u0930) )?(?:\u0915\u094b\u0908 )?{x}(?: \u0928\u093e\u092e \u0915\u093e \u0915\u094b\u0908| \u0928\u093e\u092e \u0915\u0940 \u0915\u094b\u0908)?(?: (?:\u092f\u0939\u093e\u0902|\u092f\u0939\u093e\u0901|\u0907\u0927\u0930|\u092f\u0939\u093e\u0902 \u092a\u0930|\u092f\u0939\u093e\u0901 \u092a\u0930))? (?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940)(?: (?:\u0939\u0948|\u0939\u0948\u0902|\u0930\u0939\u0924\u093e|\u0930\u0939\u0924\u0940|\u0930\u0939\u0924\u0947))*(?: (?:\u092f\u0939\u093e\u0902|\u092f\u0939\u093e\u0901))?"
    r"|(?:\u092e\u0948\u0902 |\u0939\u092e )?(?:\u0915\u093f\u0938\u0940 )?{x} \u0915\u094b (?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940) \u091c\u093e\u0928(?:\u0924\u093e|\u0924\u0940|\u0924\u0947)(?: \u0939\u0942\u0902| \u0939\u0942\u0901| \u0939\u0948\u0902)?")
#: Any of these anywhere and nothing is stated.
_CHANGES_THE_SENSE_RE = re.compile(
    r"\b(?:yes|yeah|yep|yup|haan|haanji|sure|speaking|thought|assumed|felt|maybe|perhaps|might|if|whether|wonder\w*|hope\w*|"
    r"go ahead|go on|carry on|continue|tell me|boliye|bolo|bataiye|batao|kahiye|kya|shayad|kahin|kabhi|laga (?:ki|tha)|socha|sochi|"
    r"it's me|that's me|this is me|i am (?:her|him)|main hi|jobs?|interview\w*|appl(?:y|ied|ication)|resume|cv|interested|"
    r"my (?:\w+ )?number|mera (?:\w+ )?number|chang(?:ed?|ing)|badal\w*|friends?|said|says|told me|customers?|clients?|yesterday|earlier|last time|previously|usually|always say|kal|pehle|but i am|but i'm|but this is|but yes)\b|"
    rf"\b(?:do not|don't|dont|never|not) call(?: this| that| it)? (?:an? |the )?{_WRONG_WORD}\b|"
    rf"\b{_WRONG_WORD} (?:number|nambar|person)\b.*\b(?:but|lekin|magar)\b|"
    rf"\b{_WRONG_WORD} (?:number|nambar|person)(?: hai)? (?:nahi|nahin|nai|not)\b|"
    r"\b(?:right|correct|na|no|isn't it|is it|hai na)\?|"
    r"(?<![\u0900-\u097f])(?:\u0939\u093e\u0901|\u0939\u093e\u0902|\u091c\u0940 \u0939\u093e\u0902|\u092c\u094b\u0932\u093f\u090f|\u092c\u094b\u0932\u093f\u092f\u0947|\u092c\u094b\u0932\u094b|\u092c\u0924\u093e\u0907\u090f|\u092c\u0924\u093e\u0907\u092f\u0947|\u092c\u0924\u093e\u0913|\u0915\u0939\u093f\u090f|\u0915\u094d\u092f\u093e|\u0936\u093e\u092f\u0926|\u0915\u0939\u0940\u0902|\u0938\u094b\u091a\u093e|\u0932\u0917\u093e (?:\u0915\u093f|\u0925\u093e)|\u092e\u0941\u091d\u0947 \u0932\u0917\u093e|\u0915\u0932|\u092a\u0939\u0932\u0947|\u092e\u0948\u0902 \u0939\u0940|\u092e\u0947\u0930\u093e \u0928\u0902\u092c\u0930|\u092e\u0947\u0930\u093e \u0928\u092f\u093e|\u092c\u0926\u0932|\u0932\u0947\u0915\u093f\u0928|\u092e\u0917\u0930|(?:\u0917\u0932\u0924|\u0917\u093c\u0932\u0924|\u0930\u0949\u0928\u094d\u0917|\u0930\u0949\u0902\u0917|\u0930\u093e\u0902\u0917) (?:\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930)(?: \u0939\u0948)? (?:\u0928\u0939\u0940\u0902|\u0928\u0939\u0940))(?![\u0900-\u0963])", re.IGNORECASE)
_HINDI_CONSONANTS = dict(zip("\u0915\u0916\u0917\u0918\u091a\u091b\u091c\u091d\u091f\u0920\u0921\u0922\u0924\u0925\u0926\u0927\u0928\u0923\u092a\u092b\u092c\u092d\u092e\u0930\u0932\u0933\u0935\u0936\u0937\u0938\u0919\u091e\u0902\u0901", "kkggccjjttddttddnnppbbmrllvsssnnnn"))


_HINDI_SMALL = frozenset("\u092a\u0930 \u092a\u0947 \u092a\u0942\u0930\u093e \u0915\u093e \u0915\u0940 \u0915\u0947 \u0915\u094b \u0938\u0947 \u092e\u0947\u0902 \u092e\u0948\u0902 \u0939\u0948 \u0939\u0948\u0902 \u0928\u0939\u0940\u0902 \u0928\u0939\u0940 \u0915\u094b\u0908 \u0928\u0902\u092c\u0930 \u0928\u092e\u094d\u092c\u0930 \u0928\u093e\u092e \u092f\u0939 \u092f\u0947 \u092f\u0939\u093e\u0902 \u092f\u0939\u093e\u0901 \u0935\u0939 \u0935\u094b \u0907\u0927\u0930 \u0909\u0927\u0930 \u0905\u092d\u0940 \u0906\u091c \u0915\u0932 \u0905\u092c \u092b\u093f\u0930 \u0938\u092e\u092f \u091f\u093e\u0907\u092e \u0935\u0915\u094d\u0924 \u0915\u093e\u092e \u091c\u0949\u092c \u0928\u094c\u0915\u0930\u0940 "
    "\u092c\u093e\u0924 \u092b\u094b\u0928 \u092b\u093c\u094b\u0928 \u0915\u0949\u0932 \u092a\u0924\u093e \u092e\u0928 \u092f\u093e\u0926 \u092e\u093e\u0932\u0942\u092e \u0920\u0940\u0915 \u0938\u0939\u0940 \u092b\u094d\u0930\u0940 \u092b\u093c\u094d\u0930\u0940 \u0916\u093e\u0932\u0940 \u0924\u0948\u092f\u093e\u0930 \u092c\u093f\u091c\u0940 \u0907\u0902\u091f\u0930\u0947\u0938\u094d\u091f\u0947\u0921 \u0907\u0902\u091f\u0930\u0947\u0938\u094d\u091f \u091c\u093c\u0930\u0942\u0930\u0924 \u091c\u0930\u0942\u0930\u0924 \u091a\u093e\u0939\u093f\u090f \u0915\u0930\u0928\u093e \u0915\u0930\u0928\u0940 \u0915\u0930\u0928\u0947 \u0915\u0930\u0942\u0902\u0917\u093e \u0915\u0930\u0942\u0902\u0917\u0940 \u0915\u0930 "
    "\u0915\u0930\u0924\u093e \u0915\u0930\u0924\u0940 \u091c\u093e\u0928\u093e \u0926\u0947\u0928\u093e \u0932\u0947\u0928\u093e \u0939\u094b\u0928\u093e \u0930\u0939\u0928\u093e \u092c\u094b\u0932\u0928\u093e \u0938\u0941\u0928\u0928\u093e \u0906\u0928\u093e \u0930\u093f\u0915\u0949\u0930\u094d\u0921 \u0930\u093f\u0915\u0949\u0930\u094d\u0921\u093f\u0902\u0917 \u0918\u0930 \u0911\u092b\u093f\u0938 \u092c\u093e\u0939\u0930 \u0917\u093e\u0921\u093c\u0940 \u092e\u0940\u091f\u093f\u0902\u0917 \u0914\u0930 \u0905\u091a\u094d\u091b\u093e \u0915\u0941\u091b \u0915\u094d\u092f\u093e \u092e\u0941\u091d\u0947 \u092e\u0947\u0930\u093e \u092e\u0947\u0930\u0940 \u092e\u0947\u0930\u0947 \u0906\u092a \u0939\u092e".split())


def _consonants(name: str) -> str:
    """One skeleton for a name in either script: Priya and \u092a\u094d\u0930\u093f\u092f\u093e are "pr"."""
    if any(ch in _HINDI_CONSONANTS for ch in name):
        out = "".join(_HINDI_CONSONANTS.get(ch, "") for ch in name)
    else:
        out = name.lower()
        for a, b in (("ch", "C"), ("ck", "k"), ("sh", "s"), ("ph", "p"), ("c", "k"), ("q", "k"), ("x", "ks"), ("w", "v"), ("z", "j"), ("f", "p")):
            out = out.replace(a, b)
        out = re.sub(r"[^a-z]|[aeiouyh]", "", out.replace("C", "c"))
    return re.sub(r"(.)\1+", r"\1", out)


def states_not_them(text: Any, record_first_name: Any) -> bool:
    """Does the turn STATE a wrong number, or that they are not the candidate?"""
    said = " ".join(str(text or "").replace("\u2019", "'").lower().split())
    names = _names(record_first_name)
    if not said or len(said) > 300 or _CHANGES_THE_SENSE_RE.search(said):
        return False
    known = {bones for bones in map(_consonants, names) if len(bones) > 1}
    stated = False
    for raw in re.findall(r"[^.,!?;:\u0964\u2026]+[.,!?;:\u0964\u2026]*", said):
        clause = " ".join(re.findall(r"[a-z']+|[\u0900-\u0963\u0970-\u097f]+", raw))
        asks = "?" in raw
        if asks and re.search(rf"\b{_WRONG_WORD}\b|\u0917\u0932\u0924|\u0917\u093c\u0932\u0924|\u0930\u0949\u0928\u094d\u0917|\u0930\u0949\u0902\u0917|\u0930\u093e\u0902\u0917", clause):
            return False
        if asks or not clause:
            continue
        # The name on record as X, in either script.
        words = ["x" if word in names or re.sub(r"'?s$", "", word) in names or (
            word[0] >= "\u0900" and word not in _HINDI_SMALL and _consonants(word) in known) else word for word in clause.split()]
        words = ["x's" if mark == "x" and word.endswith("'s") else mark for mark, word in zip(words, clause.split())]
        stated = stated or _states_it(" ".join(words))
        if _SELF_RE.search(" ".join(words)):
            return False
    return stated


def _alternatives(pattern: str) -> tuple[re.Pattern[str], ...]:
    """One pattern per alternative at the top level of ``pattern``."""
    out, depth, start = [], 0, 0
    for at, ch in enumerate(pattern + "|"):
        depth += (ch == "(") - (ch == ")")
        if ch == "|" and not depth:
            out.append(re.compile("(?:" + pattern[start:at] + ") "))
            start = at + 1
    return tuple(out)


_SMALL_WORDS = _alternatives(_BESIDE_IT + "|who is x|who's x")
_STATEMENTS = _alternatives(_IS_WRONG + "|" + _IS_NOT_X.replace("{x}", "x"))


def _states_it(clause: str) -> bool:
    """Small words and at least one statement, and nothing else. Every place
    in the clause is read once, so no clause can hold up the call."""
    said = clause + " "
    reached, stated = {0}, set()
    for at in [0] + [found.end() for found in re.finditer(" ", said)]:
        if at not in reached:
            continue
        for kinds, tells in ((_SMALL_WORDS, at in stated), (_STATEMENTS, True)):
            for one in kinds:
                found = one.match(said, at)
                if found:
                    reached.add(found.end())
                    if tells:
                        stated.add(found.end())
    return len(said) in stated


#: They give the name as their own.
_SELF_RE = re.compile(
    r"\b(?:this is|i am|i'm|it's|my name is|main|mai) x\b(?! (?:nahi|nahin)\b)|^x(?: (?:here|speaking|this side|bol\b.*))?$|\u092e\u0948\u0902 x (?!\u0928\u0939\u0940\u0902|\u0928\u0939\u0940)|^x \u092c\u094b\u0932")


def is_somebody_else(text: Any, record_first_name: Any) -> bool:
    """Does the reply say that the speaker is not the person we asked for?"""
    return (read_identity_reply(text, record_first_name) == IDENTITY_NO
            or read_caller_name(text, record_first_name)[0] == NAME_OTHER
            or without_wrong_number(text) != str(text or ""))


def _knows_nobody(said: str, names: tuple[str, ...]) -> bool:
    """"Nobody called Priya lives here", "I don't know any Priya"."""
    name = _any_name(names)
    return re.search(
        rf"\b(?:nobody|no one|noone|no|koi) (?:(?:called|named|by|the|that|this|name|of|such|person|is|with|as|one) )*(?:{name}|"
        rf"such name|that name|such person)\b|\b{name} (?:doesn't|does not|don't|do not|no longer|nahi|nahin) (?:live|work|stay|use|rehta|rehti)\b|"
        rf"\b(?:don't|do not|never) (?:know|have|heard of) (?:(?:any|an?|this|that|the) )*(?:{name}|such person)\b|"
        rf"\b(?:i am|i'm|this is|it's|this) (?:not|isn't) {name}\b|\bthis isn't {name}\b|\bthere(?:'s| is|re's)? (?:no|isn't any|is not any) {name}\b",
        said) is not None


_RELATIVE_SPEAKS_RE = re.compile(
    rf"(?:(?:no|yes|haan|ji|this is|it's|i am|i'm|main) )*(?:the |a )?{_RELATIVE} (?:speaking|here|this side|(?:bol|baat kar) (?:raha|rahi) (?:hoon|hun))")


#: "Wrong number, no wait, yes, this is Priya", "wrong number, right?".
_TAKEN_BACK_RE = re.compile(
    r"\b(?:yes|yeah|yep|haan|haanji|speaking|no wait|it's me|(?:but|sorry) (?:i'm|i am|this is) (?!(?:an?|the|not|wrong|galat)\b)\w+)\b|"
    r"\b(?:right|correct|na|is it|isn't it) *\?", re.IGNORECASE)


def says_somebody_else(text: Any, record_first_name: Any) -> bool:
    """Did the speaker SAY that they are not the candidate, or that this is a
    wrong number? The one reason to throw a recording away, so a doubt keeps
    it: a bare "no", "bye", "stop calling me" or "I'll get her" say neither."""
    names = _names(record_first_name)
    raw = str(text or "")
    if name_in_doubt(raw, names) or takes_the_wrong_number_back(raw, names) or softens_the_wrong_number(raw, names) or (
            _gives_own_name(raw, names) and not states_not_them(raw, names)):
        return False
    parts = _without_talk_of_others(_without_own_family(_identity_parts(raw), names), names)
    own_first = _own_name_first(parts, names)
    relative = names_a_relative(raw, names)
    for part, asks in parts:
        if asks or part == "no idea" or relative and re.match(rf"(?:(?:{_YES_WORD}|and|but|sorry) )*(?:she|he|woh|wo|vo)\b", part):
            continue
        if _WRONG_NUMBER_RE.fullmatch(part) and not _TAKEN_BACK_RE.search(raw):
            return True
        if _RELATIVE_SPEAKS_RE.fullmatch(part) or _knows_nobody(part, names) or (
                _somebody_else(part, names) and not own_first):
            return True
        given = _name_in(_after_yes(part))
        # "This is urgent" gives no name: a name is written with a capital.
        if given and names and given.capitalize() in raw and not _is_named(given, names) and not _close_to(given, names):
            return True
    return about_them(raw, names) and not (opens_with_yes(raw) or names_a_relative(raw, names)) or states_not_them(raw, record_first_name)


_KIN_HINDI = "(?:\u092d\u093e\u0908|\u092c\u0939\u0928|\u092e\u093e\u0901|\u092e\u093e\u0902|\u092e\u092e\u094d\u092e\u0940|\u092a\u093e\u092a\u093e|\u092a\u093f\u0924\u093e|\u092a\u0924\u093f|\u092a\u0924\u094d\u0928\u0940|\u092c\u0947\u091f\u093e|\u092c\u0947\u091f\u0940|\u0926\u094b\u0938\u094d\u0924|\u091a\u093e\u091a\u093e|\u091a\u093e\u091a\u0940|\u092e\u093e\u092e\u093e|\u092e\u093e\u092e\u0940|\u0926\u0940\u0926\u0940|\u092d\u093e\u092d\u0940|\u0926\u093e\u0926\u093e|\u0926\u093e\u0926\u0940)"
_STRANGER_WORDS_RE = re.compile(
    r"\b(?:wr?ong|rong|worng|wrng|wring|galat|galath|ghalat)\b(?: [\w']+){0,2}? (?:number|no|num|nambar|phone|person|banda|aadmi|insaan|jagah)\b|"
    r"\b(?:number|person|phone)(?: [\w']+){0,3}? (?:wrong|rong|galat|ghalat)\b|\b(?:wrong|galat) (?:laga|lag|call|dial\w*)\b|"
    r"\b(?:not|isn't|wasn't|nor) (?:really |actually |even )?(?:me|him|her|hers|his|she|he|mine)\b(?! (?:any|to|a|the|who)\b)|"
    r"\b(?:she|he)(?:'s| is|isn't)?(?: [\w']+){0,2}? (?:not|isn't|doesn't|no longer|n't)(?: [\w']+){0,2}? (?:here|home|live|lives|use|uses|stay|available|with)\b|"
    r"\b(?:she|he) (?:isn't|doesn't|moved|left|passed|changed|has left|has moved)\b|"
    rf"\b(?:her|his|their|uska|uski|uske|unka|unki|unke)(?: [\w']+)? {_RELATIVE}\b|\b{_RELATIVE} (?:speaking|here|this side|bol)\b|"
    r"\b(?:uska|uski|unka|unki) number (?:\w+ )?(?:nahi|nahin)\b|\b(?:woh|wo|voh) (?:\w+ ){0,2}?(?:nahi|nahin)\b|"
    "\u0917\u0932\u0924|\u0917\u093c\u0932\u0924|\u0930\u0949\u0928\u094d\u0917|\u0930\u0949\u0902\u0917|\u0930\u093e\u0902\u0917|\u0930\u093e\u0901\u0917|\u0915\u093e \u0928\u0902\u092c\u0930 (?:\\S+ )?\u0928\u0939\u0940\u0902|\u0928\u0902\u092c\u0930 (?:\u0909\u0938\u0915\u093e|\u0909\u0928\u0915\u093e|\u0909\u0938\u0915\u0940|\u0909\u0928\u0915\u0940) (?:\\S+ )?\u0928\u0939\u0940\u0902|"
    "(?:\u092f\u0939\u093e\u0901|\u092f\u0939\u093e\u0902)(?: \\S+){0,3} (?:\u0928\u0939\u0940\u0902|\u0915\u094b\u0908 \u0928\u0939\u0940\u0902)|(?:\u0915\u094b\u0908|\u0935\u0939|\u0935\u094b) (?:\\S+ ){1,3}?\u0928\u0939\u0940\u0902|"
    "(?:\u0909\u0938\u0915\u093e|\u0909\u0938\u0915\u0940|\u0909\u0938\u0915\u0947|\u0909\u0928\u0915\u093e|\u0909\u0928\u0915\u0940|\u0909\u0928\u0915\u0947|\u0915\u093e|\u0915\u0940|\u0915\u0947) " + _KIN_HINDI + "|"
    "\u092e\u0948\u0902 (?!(?:\u0907\u0902\u091f\u0930\u0947\u0938\u094d\u091f\u0947\u0921|\u0907\u0902\u091f\u094d\u0930\u0947\u0938\u094d\u091f\u0947\u0921|\u092b\u094d\u0930\u0940|\u092b\u093c\u094d\u0930\u0940|\u0916\u093e\u0932\u0940|\u0924\u0948\u092f\u093e\u0930|\u0918\u0930|\u0911\u092b\u093f\u0938|\u092f\u0939|\u092f\u0947|\u0905\u092d\u0940|\u0906\u092a\u0938\u0947|\u0906\u092a\u0915\u094b|\u0914\u0930|\u0915\u0941\u091b|\u092c\u093e\u0924|\u0915\u0949\u0932|\u092b\u094b\u0928|\u091c\u0949\u092c|\u0928\u094c\u0915\u0930\u0940)(?: |$))\\S+ \u0928\u0939\u0940\u0902 (?:\u0939\u0942\u0901|\u0939\u0942\u0902|\u0939\u0941)", re.IGNORECASE)


def stranger_in_a_stop(text: Any, record_first_name: Any) -> bool:
    """Only for a turn that ended the call as an opt-out before the questions:
    does it say anywhere that it is the wrong number or not the candidate? Read
    widely: the recording of somebody who opted out may go."""
    said = " ".join(str(text or "").replace("\u2019", "'").lower().split())
    names = _names(record_first_name)
    if says_somebody_else(text, record_first_name) or _STRANGER_WORDS_RE.search(said) or _knows_nobody(said, names):
        return True
    if not names:
        return False
    name = _any_name(names)
    return re.search(
        rf"\b{name}(?: [\w']+){{0,3}}? (?:nahi|nahin|not|no longer|left|moved)\b|\b(?:not|isn't|nahi|nahin|no|koi)(?: [\w']+)? {name}\b|"
        rf"\b{name}(?:'s|s| ka| ki| ke)(?: [\w']+)? {_RELATIVE}\b", said) is not None


def opens_with_no(text: Any) -> bool:
    """"No, and don't call again" as the answer to the name question."""
    said = str(text or "").strip().lower()
    return re.match(rf"(?:{_NO_WORD}|nai|nahee)\b|\u0928\u0939\u0940\u0902|\u0928\u0939\u0940", said) is not None


def is_plain_yes(text: Any, record_first_name: Any, *, asked_again: bool = False) -> bool:
    """A yes and nothing else: all that counts when the judge was not sure."""
    first = _names(record_first_name)
    if read_identity_reply(text, record_first_name, asked_again=asked_again) != IDENTITY_YES:
        return False
    for part, _ in _identity_parts(text):
        rest = _after_yes(part)
        if rest and not _is_named(rest, first) and not (
                _WHOLE_YES_RE.fullmatch(rest) or _GO_ON_RE.fullmatch(rest) or _says_own_name(rest, first)):
            return False
    return True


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
