"""M036 S13: per-question answer slots for bounded general follow-ups (dark).

Pure and deterministic; stdlib only; never reads the environment, never logs,
never persists and never mutates a plan, a question or candidate data. The
agent's single clarification arbiter (phone.phone_clarification_decision,
rank 5) consumes the one missing slot this module selects; nothing here
decides budgets, timing or delivery.

A spec is selected by a reviewed, versioned SEMANTIC SIGNATURE of the actual
plan question text (the ten production template shapes and their known
variants), never by the q-number. Candidate-specific questions match no
signature and receive no automatic probe. Each slot reads as ``answered``,
``declined``, ``not_applicable``, ``definitely_missing`` or ``uncertain``,
with the evidence span and the index of the raw fragment it came from. The
selector abstains on any uncertainty, any decline, any question back, a bare
ambiguous yes/no to a two-binary ask, or a turn with no answered part (a
non-answer belongs to the inherited gates). Ambiguity always abstains.

The follow-up wording lives in ONE table (``FOLLOWUP_WORDING``) so it can be
aligned with the warm-wording slice: a concise thanks, then only the missing
part, never a judgement, a figure or another part. Placeholders are filled
only from the plan's own question text (``{place}``, ``{city}``).
"""
from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Any, Callable

SPEC_VERSION = "m036-s13-slots-v1"

ANSWERED = "answered"
DECLINED = "declined"
NOT_APPLICABLE = "not_applicable"
DEFINITELY_MISSING = "definitely_missing"
UNCERTAIN = "uncertain"
SLOT_STATUSES = (ANSWERED, DECLINED, NOT_APPLICABLE, DEFINITELY_MISSING, UNCERTAIN)

#: The concise, non-evaluative lead spoken before the one missing part.
FOLLOWUP_LEAD = "Thanks."
#: slot id -> the missing-only ask (warm, no judgement, no number, one part).
FOLLOWUP_WORDING: dict[str, str] = {
    "q2.actual_result": "And how did your actual results compare with that target?",
    "q3.talk_time": "About how much daily talk time did you average?",
    "q3.call_count": "And roughly how many calls did you handle per day?",
    "q4.prior_day_shift": "And have you worked day shifts before?",
    "q4.office_ok": "And would you be comfortable working day shifts from the {place} office?",
    "q5.durations": "And roughly how long did you stay at each company?",
    "q5.reasons": "And what led you to move from one to the next?",
    "q7.amount": "And roughly what expected annual CTC do you have in mind for this role?",
    "q7.stance": "And how open would you be to negotiating that expected CTC if an offer comes through?",
    "q8.notice": "And what is your notice period at the moment?",
    "q9.area": "Which part of {city} do you live in?",
    "q9.relocation": "Would you be willing to relocate to {city}?",
    "q10.products": "Which courses or products did you handle in that role?",
    "q10.tech": "And do you have any experience selling tech courses?",
}


@dataclass(frozen=True)
class SlotSpec:
    slot_id: str
    mandatory: bool
    #: True when this slot may be the ONE follow-up (a wording row exists).
    askable: bool
    #: Delivered-part ownership: the latest bot line's question clause must
    #: carry one of these before this part can be called "missed" (a
    #: paraphrase that dropped the part never earns a follow-up for it).
    asked_anchors: tuple[str, ...] = ()


@dataclass(frozen=True)
class SlotResult:
    status: str
    #: (fragment index, start, end) inside that fragment, or None.
    evidence: tuple[int, int, int] | None = None


@dataclass(frozen=True)
class QuestionSpec:
    spec_id: str
    version: str
    signature: "re.Pattern[str]"
    slots: tuple[SlotSpec, ...]
    evaluator: Callable[[str, "re.Match[str]"], dict[str, tuple[str, "re.Match[str] | None"]]]
    #: Delivery contract: the latest bot line must carry one of these anchors
    #: in its question clause before a missing part of THIS question is asked.
    delivery_anchors: tuple[str, ...] = ()


# ── shared lexical evidence ────────────────────────────────────────────

_NUM_WORDS = (
    r"one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|"
    r"fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|"
    r"fifty|sixty|seventy|eighty|ninety|hundred|half|a\s+couple(?:\s+of)?|couple(?:\s+of)?|"
    r"few|a\s+few|an?"
)
_NUM = r"\b(?:\d+(?:\.\d+)?|(?:" + _NUM_WORDS + r")(?:[\s-]+(?:" + _NUM_WORDS + r"|and))*)"
_CARDINALS = (
    r"one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|"
    r"sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred"
)
#: Any figure (digits or a spelled cardinal): used to find UNBOUND numbers.
_NUM_TOKEN_RE = re.compile(r"\d+(?:\.\d+)?|\b(?:" + _CARDINALS + r")\b", re.I)

_DECLINE_RE = re.compile(
    r"\b(?:rather\s+not|prefer\s+not|(?:don'?t|do\s+not|won'?t|will\s+not|can'?t|cannot)\s+"
    r"(?:want\s+to\s+)?(?:share|say|tell|disclose|answer|discuss|reveal)|not\s+comfortable\s+"
    r"(?:sharing|saying|answering|disclosing|discussing)|confidential|(?:it'?s|that'?s|is)\s+(?:private|secret)|"
    r"no\s+comment|skip|pass\s+(?:on\s+)?(?:this|that)|(?:don'?t|do\s+not)\s+know|not\s+sure|no\s+idea|"
    r"can'?t\s+(?:recall|remember|say)|don'?t\s+remember|(?:tell|share|discuss|talk\s+about)\s+"
    r"(?:it\s+|that\s+|this\s+)?later|later\s+stage|let'?s\s+see|will\s+see|haven'?t\s+(?:thought|decided)|"
    r"not\s+(?:decided|thought)|depends|depending|it\s+varies|varied|vary)\b",
    re.I,
)
#: Spoken fillers that may precede a leading yes / no ("Uh, no, but ...").
_LEAD_FILLER = r"^\W*(?:(?:uh+|um+|hmm+|ah+|so|well|okay|ok|actually|see)\W+)*"
_AFFIRM_RE = re.compile(
    _LEAD_FILLER + r"(?:yes|yeah|yep|yup|ya|haan|han|ji|sure|absolutely|definitely|of\s+course)\b", re.I)
_NEGATE_RE = re.compile(_LEAD_FILLER + r"(?:no|nope|nah|nahi|nahin|not\s+really)\b", re.I)
_BARE_BINARY_RE = re.compile(
    r"^\W*(?:(?:yes|yeah|yep|yup|ya|haan|han|ji|absolutely|definitely|of\s+course|no|nope|"
    r"nah|nahi|nahin|not\s+really)(?:\W+(?:sir|ma'?am|madam|mam|i\s+(?:have|do|am|can|will|did)(?:\s+not|n'?t)?|"
    r"i'?m|definitely|absolutely|yes|yeah|ya|no))*)\W*$",
    re.I,
)


def _search(pattern: "re.Pattern[str]", text: str) -> "re.Match[str] | None":
    return pattern.search(text)


# ── per-shape evaluators (each returns slot -> (status, match)) ────────

_Q2_TARGET_RE = re.compile(r"\b(?:targets?|quotas?|goals?|kpis?|benchmarks?)\b", re.I)
_Q2_RESULT_RE = re.compile(
    r"\b(?:exceed\w*|achiev\w*|met|meet|meeting|hit|hitting|beat|beating|surpass\w*|above|below|"
    r"overachiev\w*|over-achiev\w*|more\s+than|less\s+than|missed|miss|fell\s+short|short\s+of|"
    r"percent|top|rank\w*|best|award\w*|reward\w*|promot\w*|almost|nearly|managed|able\s+to|"
    r"compar\w*|consistent\w*|struggl\w*|couldn'?t|could\s+not|didn'?t|did\s+not|failed|closed|"
    r"converted|conversions?|enrol\w*|enroll\w*|generated|brought|got|crossed|completed|delivered|"
    r"achieved|good|well|decent|okay|average|great|always|mostly|usually|sometimes)\b|\d+\s*%",
    re.I,
)


#: Result verbs that carry an actual figure ("I made 18", "I touched 12
#: lakh", "I used to do 25"): the result part was answered.
_Q2_RESULT_VERB_RE = re.compile(
    r"\b(?:did|do|does|done|doing|made|make|making|sold|sell|selling|touched|touch|reached|reach|"
    r"used\s+to\s+(?:do|get|make|close|sell)|got\s+to|gotten|scored|clocked|closing|"
    r"cleared|finished|ended\s+(?:up|at)|came\s+(?:to|in\s+at)|was\s+(?:at|around))\b",
    re.I,
)
#: Separators that keep two figure tokens in ONE figure ("twenty five",
#: "one hundred and twenty").
_ONE_FIGURE_GAP_RE = re.compile(r"^[\s-]*(?:and[\s-]+)?$", re.I)


def _figure_count(text: str) -> int:
    """How many separate figures the words carry (digits or cardinals)."""
    count, last_end = 0, None
    for match in _NUM_TOKEN_RE.finditer(text):
        if last_end is None or not _ONE_FIGURE_GAP_RE.match(text[last_end:match.start()]):
            count += 1
        last_end = match.end()
    return count


def _eval_q2(text: str, _sig: "re.Match[str]"):
    result = _search(_Q2_RESULT_RE, text) or _search(_Q2_RESULT_VERB_RE, text)
    target = _search(_Q2_TARGET_RE, text)
    if result:
        return {"actual_result": (ANSWERED, result), "target_basis": (ANSWERED if target else UNCERTAIN, target)}
    if target and _figure_count(text) > 1:
        # A second figure is most likely the result ("target 15, I made 18"):
        # never call the result missing (abstain).
        return {"actual_result": (UNCERTAIN, None), "target_basis": (ANSWERED, target)}
    if target and re.search(r"\d|" + _NUM_WORDS, text, re.I):
        return {"actual_result": (DEFINITELY_MISSING, None), "target_basis": (ANSWERED, target)}
    return {"actual_result": (UNCERTAIN, None), "target_basis": (UNCERTAIN, target)}


_Q3_TALK_RE = re.compile(
    r"(?:" + _NUM + r"(?:\s*(?:-|to|or)\s*" + _NUM + r")?\s*(?:\+\s*)?(?:hours?|hrs?|minutes?|mins?)\b|"
    r"\b(?:an?\s+)?hour\s+and\s+a\s+half\b|\btalk\s*-?\s*time\b[^.?!]{0,30}?(?:\d|\b(?:" + _NUM_WORDS + r")\b))",
    re.I,
)
_Q3_CALLS_RE = re.compile(
    r"(?:" + _NUM + r"(?:\s*(?:-|to|or)\s*" + _NUM + r")?\s*(?:\+|plus)?\s*(?:calls?|dials?|connects?|"
    r"connected\s+calls|leads|customers|conversations)\b|\b(?:calls?|dials?)\b[^.?!]{0,25}?(?:\d+|\b(?:"
    + _NUM_WORDS + r")\b))",
    re.I,
)
_Q3_TALK_WORD_RE = re.compile(r"\b(?:talk|talking|hours?|hrs?|minutes?|mins?|time)\b", re.I)
_Q3_CALL_WORD_RE = re.compile(r"\b(?:calls?|calling|dials?|dialled|dialed|connects?|leads?)\b", re.I)


def _unattached_number(text: str, *patterns: "re.Pattern[str]") -> bool:
    """True when a figure in ``text`` is bound to none of ``patterns``."""
    spans = [m.span() for pattern in patterns for m in pattern.finditer(text)]
    for match in _NUM_TOKEN_RE.finditer(text):
        if not any(start <= match.start() and match.end() <= end for start, end in spans):
            return True
    return False


def _eval_q3(text: str, _sig: "re.Match[str]"):
    talk = _search(_Q3_TALK_RE, text)
    calls = _search(_Q3_CALLS_RE, text)
    if _unattached_number(text, _Q3_TALK_RE, _Q3_CALLS_RE) and not (talk and calls):
        # A number not bound to either unit (garbled / ambiguous): abstain.
        return {"talk_time": (UNCERTAIN, talk), "call_count": (UNCERTAIN, calls)}
    talk_status = ANSWERED if talk else (
        DEFINITELY_MISSING if calls and not _Q3_TALK_WORD_RE.search(text) else UNCERTAIN)
    calls_status = ANSWERED if calls else (
        DEFINITELY_MISSING if talk and not _Q3_CALL_WORD_RE.search(text) else UNCERTAIN)
    return {"talk_time": (talk_status, talk), "call_count": (calls_status, calls)}


_Q4_SHIFT_RE = re.compile(
    r"\b(?:day|morning|general|daytime|day-time|night|evening|rotational|rotating|us|uk|late|early|"
    r"afternoon)\s*-?\s*shifts?\b|\bshifts?\s+(?:before|earlier|previously)\b|\bday\s+jobs?\b",
    re.I,
)
_Q4_OFFICE_RE = re.compile(
    r"\b(?:office|koramangala|bangalore|bengaluru|location|commut\w*|travel\w*|relocat\w*|wfo|on-?site|"
    r"onsite|work\s+from\s+office|from\s+there|that\s+place|that\s+area|come\s+to)\b",
    re.I,
)
_Q4_STANCE_RE = re.compile(
    r"\b(?:comfortable|fine|okay|ok|no\s+problem|no\s+issues?|sure|happy|willing|ready|can\s+work|"
    r"will\s+work|can\s+manage|manageable|works\s+for\s+me|alright|all\s+right|good\s+with|can\s+do|"
    r"can\s+come|will\s+come|prefer|difficult|not\s+possible|can'?t|cannot|won'?t)\b",
    re.I,
)


def _eval_q4(text: str, _sig: "re.Match[str]"):
    if _BARE_BINARY_RE.match(text):
        # An ambiguous compound yes / no: scoped to neither part.
        return {"prior_day_shift": (UNCERTAIN, None), "office_ok": (UNCERTAIN, None)}
    shift = _search(_Q4_SHIFT_RE, text)
    office = _search(_Q4_OFFICE_RE, text)
    stance = _search(_Q4_STANCE_RE, text)
    office_status = ANSWERED if office else (
        UNCERTAIN if stance or not shift else DEFINITELY_MISSING)
    if shift:
        prior_status = ANSWERED
    elif office and not _AFFIRM_RE.match(text) and not _NEGATE_RE.match(text):
        prior_status = DEFINITELY_MISSING
    else:
        prior_status = UNCERTAIN
    return {"prior_day_shift": (prior_status, shift), "office_ok": (office_status, office or stance)}


_Q5_DURATION_RE = re.compile(
    r"(?:" + _NUM + r"(?:\s*(?:-|to|or)\s*" + _NUM + r")?\s*(?:\+\s*)?(?:years?|yrs?|months?|weeks?)\b|"
    r"\b(?:since|from|in)\s+(?:19|20)\d\d\b|\b(?:19|20)\d\d\s*(?:-|to|till|until)\s*(?:(?:19|20)\d\d|now|"
    r"present|date)\b|\b(?:a|one)\s+year\b|\ban?\s+year\b)",
    re.I,
)
_Q5_REASON_RE = re.compile(
    r"\b(?:because|cause|coz|due\s+to|reasons?|so\s+that|for\s+(?:better|growth|career|salary|hike|"
    r"learning|exposure|a\s+better)|better|growth|hike|salary|package|pay|learning|exposure|relocat\w*|"
    r"left|leave|quit|resign\w*|laid\s+off|layoffs?|lay-?off|shut\s*down|shutdown|closed|personal|family|"
    r"health|marriage|married|studies|study|toxic|management|manager|culture|contract|project\s+ended|"
    r"wanted|looking\s+for|switch\w*|moved|move|opportunit\w*|role\s+change|promotion|location|"
    r"commute|pandemic|covid|terminated|fired|downsiz\w*|restructur\w*)\b",
    re.I,
)
_Q5_SINGLE_RE = re.compile(
    r"\b(?:(?:only|just)\b[^.?!]{0,20}\b(?:one|1|a\s+single)\s+(?:company|job|organi[sz]ation|employer)|"
    r"first\s+job|same\s+company|never\s+"
    r"(?:switched|changed|moved|left)|still\s+(?:there|with|at)|fresher|one\s+company\s+only)\b",
    re.I,
)


def _eval_q5(text: str, _sig: "re.Match[str]"):
    duration = _search(_Q5_DURATION_RE, text)
    if _search(_Q5_SINGLE_RE, text):
        return {"durations": (ANSWERED if duration else UNCERTAIN, duration),
                "reasons": (NOT_APPLICABLE, None)}
    reason = _search(_Q5_REASON_RE, text)
    # A figure bound to no duration unit ("2.5 there") may be a garbled
    # duration: never call the durations missing.
    unbound = not duration and bool(_NUM_TOKEN_RE.search(text))
    return {
        "durations": (ANSWERED if duration else (
            DEFINITELY_MISSING if reason and not unbound else UNCERTAIN), duration),
        "reasons": (ANSWERED if reason else (DEFINITELY_MISSING if duration else UNCERTAIN), reason),
    }


_Q7_AMOUNT_RE = re.compile(
    r"(?:" + _NUM + r"(?:\s*(?:-|to|or)\s*" + _NUM + r")?\s*(?:lakhs?|lacs?|lakh|lpa|l\b|k\b|thousands?|"
    r"crores?|cr\b|percent|%|ctc|per\s+annum|p\.?a\.?|rupees|rs\b|inr|hike|increment|jump)|"
    r"\b(?:same\s+as\s+(?:current|now|before|present|my\s+current)|(?:hike|increase|increment|jump|raise)"
    r"\s+(?:of|on|over)|double|current\s+(?:plus|\+))\b)",
    re.I,
)
_Q7_AMOUNT_DEFER_RE = re.compile(
    r"\b(?:company\s+(?:standards?|norms?|policy|policies)|as\s+per\s+(?:the\s+)?(?:company|market|"
    r"industry|norms?|standards?|your|role)|whatever\s+(?:you|the\s+company|is)|leave\s+(?:it|that)\s+"
    r"(?:to|up\s+to)|up\s+to\s+you|you\s+(?:decide|tell)|market\s+(?:standard|rate|value)|industry\s+"
    r"(?:standard|norms?)|best\s+in\s+the\s+market|standard)\b",
    re.I,
)
_Q7_STANCE_RE = re.compile(
    r"\b(?:negotiab\w*|negotiat\w*|flexib\w*|flexible|open|fixed|firm|rigid|adjust\w*|compromis\w*|"
    r"discuss\w*|room|scope|come\s+down|reduce|lower|less|minimum|at\s+least|final|strict|non-?negotiable|"
    r"fine|okay|ok|comfortable|depends|depending|based\s+on|bit|little|slightly|somewhat|definitely|"
    r"absolutely|yes|no|not\s+really)\b",
    re.I,
)


def _eval_q7(text: str, _sig: "re.Match[str]"):
    deferred = _search(_Q7_AMOUNT_DEFER_RE, text)
    amount = _search(_Q7_AMOUNT_RE, text) or deferred
    # Leaving the figure to the company ("whatever you offer") is a stance too.
    stance = _search(_Q7_STANCE_RE, text) or deferred
    if amount:
        return {"amount": (ANSWERED, amount),
                "stance": (ANSWERED if stance else DEFINITELY_MISSING, stance)}
    if stance and not _NUM_TOKEN_RE.search(text) and not _BARE_BINARY_RE.match(text):
        return {"amount": (DEFINITELY_MISSING, None), "stance": (ANSWERED, stance)}
    return {"amount": (UNCERTAIN, None), "stance": (ANSWERED if stance else UNCERTAIN, stance)}


_Q8_NOTICE_RE = re.compile(
    r"(?:" + _NUM + r"(?:\s*(?:-|to|or)\s*" + _NUM + r")?\s*(?:\+\s*)?(?:days?|weeks?|months?)\b|"
    r"\b(?:immediate\w*|right\s+away|asap|no\s+notice|notice\s+(?:period\s+)?(?:is|of|will|would|was)|"
    r"not\s+(?:currently\s+)?(?:employed|working)|unemployed|fresher|between\s+jobs|already\s+"
    r"(?:resigned|relieved|left|serving|free)|serving|relieved|last\s+working\s+day|lwd|buy\s*-?out|"
    r"tomorrow|today|next\s+(?:week|month)|this\s+(?:week|month)|(?:a|one)\s+(?:week|month)|fortnight)\b)",
    re.I,
)
_Q8_AVAIL_RE = re.compile(
    r"\b(?:join|joining|start|starting|available|availability|come\s+on\s*board|onboard|need\s+(?:some\s+)?"
    r"time|by\s+then|that\s+date|that\s+works|can\s+make\s+it|possible|manage)\b",
    re.I,
)


def _eval_q8_dated(text: str, _sig: "re.Match[str]"):
    # The stored start-by date is unknown / expired: removed at read time.
    # Its availability slot is never asked and never counted as evidence.
    # The reply to it (a scoped yes / "I can start by then") is still a part
    # the candidate answered, so the one missing part is only the notice.
    notice = _search(_Q8_NOTICE_RE, text)
    if notice:
        return {"notice": (ANSWERED, notice), "availability": (NOT_APPLICABLE, None)}
    scoped_yes = _BARE_BINARY_RE.match(text) or _search(_Q8_AVAIL_RE, text)
    if scoped_yes and not _NUM_TOKEN_RE.search(text):
        return {"notice": (DEFINITELY_MISSING, None), "availability": (ANSWERED, scoped_yes)}
    return {"notice": (UNCERTAIN, None), "availability": (NOT_APPLICABLE, None)}


def _eval_q8_open(text: str, _sig: "re.Match[str]"):
    notice = _search(_Q8_NOTICE_RE, text)
    avail = _search(_Q8_AVAIL_RE, text)
    if notice:
        # Immediate joining / a notice duration satisfies both: never ask twice.
        return {"notice": (ANSWERED, notice), "availability": (ANSWERED, notice)}
    if avail and not _NUM_TOKEN_RE.search(text) and not _BARE_BINARY_RE.match(text):
        return {"notice": (DEFINITELY_MISSING, None), "availability": (ANSWERED, avail)}
    return {"notice": (UNCERTAIN, None), "availability": (UNCERTAIN, avail)}


_BLR = r"(?:bangalore|bengaluru|blr)"
_BLR_AREAS = (
    "koramangala hsr whitefield indiranagar indira btm jayanagar marathahalli electronic hebbal yelahanka "
    "jp banashankari rajajinagar malleshwaram malleswaram bellandur sarjapur kr hennur bannerghatta "
    "basavanagudi vijayanagar kengeri yeshwanthpur yeshwantpur ulsoor domlur madiwala hbr kalyan rt "
    "banaswadi mahadevapura brookefield nagawara kammanahalli bommanahalli hoodi peenya jalahalli "
    "sahakar wilson shanti frazer cox richmond shivajinagar majestic magadi uttarahalli "
    "padmanabhanagar kanakapura bommasandra chandapura attibele varthur kadugodi budigere devanahalli "
    "thanisandra horamavu ramamurthy tin cv lingarajapuram jakkur vidyaranyapura mathikere "
    "sadashivanagar sanjaynagar nagarbhavi chandra rr basaveshwaranagar laggere dasarahalli nelamangala "
    "kalena hulimavu arekere begur gottigere akshayanagar electronics ecity hongasandra singasandra "
    "kudlu haralur kasavanahalli carmelaram"
).split()
_Q9_AREA_RE = re.compile(
    r"\b(?:" + "|".join(_BLR_AREAS) + r")\b|\b[a-z]+\s*(?:nagar|layout|halli|palya|pura|puram|pet|"
    r"road|block|sector|stage|phase|colony|town|city)\b|\b(?:near|close\s+to|beside|opposite)\s+\w+|"
    r"\b(?:part|side|area|locality|north|south|east|west|central)\b|"
    r"\b(?:in|at|around)\s+(?!(?:bangalore|bengaluru|blr|the|a|an|my|this|that|it|right|now|"
    r"currently|india)\b)[a-z]{4,}",
    re.I,
)
_OTHER_CITIES = (
    "chennai hyderabad mumbai bombay pune delhi noida gurgaon gurugram kolkata calcutta mysuru kochi "
    "cochin trivandrum thiruvananthapuram coimbatore mangalore mangaluru hubli dharwad belgaum belagavi "
    "ahmedabad jaipur lucknow patna bhubaneswar indore bhopal nagpur chandigarh kerala tamil andhra "
    "telangana vizag visakhapatnam vijayawada madurai salem tirupati davangere shimoga shivamogga "
    "tumkur tumakuru hassan udupi kolar ranchi guwahati dehradun kanpur varanasi surat vadodara goa "
    "raipur jammu srinagar amritsar ludhiana nashik aurangabad thane navi"
).split()
_Q9_LOCAL_RE = re.compile(
    r"\b(?:live|living|stay|staying|based|reside|residing|located|settled|i'?m|i\s+am|am|currently)\s+"
    r"(?:currently\s+|right\s+now\s+|now\s+)?(?:in|at|near|around|from)\s+" + _BLR + r"\b|\b" + _BLR
    + r"\s+(?:only|itself|only\s+sir|ma'?am)\b|\bin\s+" + _BLR + r"\b",
    re.I,
)
_Q9_NOT_LOCAL_NEG_RE = re.compile(
    r"\bnot\s+(?:currently\s+)?(?:living\s+|staying\s+|based\s+)?(?:in|from)\s+" + _BLR
    + r"\b|\boutside\s+(?:of\s+)?" + _BLR + r"\b",
    re.I,
)
_Q9_NOT_LOCAL_RE = re.compile(
    _Q9_NOT_LOCAL_NEG_RE.pattern + r"|\b(?:" + "|".join(_OTHER_CITIES) + r")\b",
    re.I,
)
_Q9_RELOCATE_RE = re.compile(
    r"\b(?:relocat\w*|shift\w*|mov(?:e|ing)|come\s+(?:to\s+)?(?:bangalore|bengaluru|blr|there|over)|"
    r"willing|ready|open\s+to|can\s+come|will\s+come|no\s+problem|no\s+issue|fine|okay|ok|sure|"
    r"comfortable|not\s+possible|can'?t|cannot|won'?t|difficult)\b",
    re.I,
)


#: Words a local "yes, I live in Bangalore" may carry that name no area.
_Q9_NON_AREA_WORDS = frozenset((
    "yes yeah yep yup ya haan han ji sure absolutely definitely of course i i'm im am is was are "
    "live living lived stay staying stayed based reside residing located settled currently right now "
    "presently in at from near around the a an my we our me myself bangalore bengaluru blr city only "
    "itself sir madam maam mam ma'am okay ok so well uh um umm hmm ah actually and it there here "
    "this that very much thank thanks you also too correct exactly"
).split())
_Q9_WORD_RE = re.compile(r"[a-z][a-z']*", re.I)


def _q9_unknown_words(text: str) -> bool:
    """True when a local answer carries a word that may be an area the list
    does not know (an STT misspelling, "Bangalore, Hoskote"): abstain."""
    return any(
        word.casefold() not in _Q9_NON_AREA_WORDS and len(word) >= 3
        for word in _Q9_WORD_RE.findall(text)
    )


def _eval_q9(text: str, _sig: "re.Match[str]"):
    area = _search(_Q9_AREA_RE, text)
    # "not in Bangalore" must never read as a local "in Bangalore".
    local = _search(_Q9_LOCAL_RE, _Q9_NOT_LOCAL_NEG_RE.sub(" ", text)) or (area if area and not _search(_Q9_NOT_LOCAL_RE, text) else None)
    not_local = _search(_Q9_NOT_LOCAL_RE, text)
    bare = _BARE_BINARY_RE.match(text)
    mixed = bool(re.search(r"\b(?:yes|yeah|haan|ya)\b", text, re.I)) and bool(
        re.search(r"\b(?:no|not|nahi|nahin)\b", text, re.I))
    yes = _AFFIRM_RE.match(text) if bare and not mixed else None
    no = _NEGATE_RE.match(text) if (bare or not local) and not mixed else None
    if mixed and not (local or not_local):
        return {"city": (UNCERTAIN, None), "area": (UNCERTAIN, area), "relocation": (UNCERTAIN, None)}
    is_local = bool(local or yes) and not (not_local or no)
    is_away = bool(not_local or no) and not (local or yes)
    if is_local:
        return {"city": (ANSWERED, local or yes),
                "area": (ANSWERED if area else (
                    UNCERTAIN if _q9_unknown_words(text) else DEFINITELY_MISSING), area),
                "relocation": (NOT_APPLICABLE, None)}
    if is_away:
        relocate = _search(_Q9_RELOCATE_RE, text)
        return {"city": (ANSWERED, not_local or no), "area": (NOT_APPLICABLE, None),
                "relocation": (ANSWERED if relocate else DEFINITELY_MISSING, relocate)}
    return {"city": (UNCERTAIN, None), "area": (UNCERTAIN, area), "relocation": (UNCERTAIN, None)}


_Q10_TECH_RE = re.compile(
    r"\b(?:tech|technical|technology|technologies|coding|code|programming|software|data\s+science|"
    r"data\s+analy\w*|analytics|ai|artificial\s+intelligence|machine\s+learning|ml|python|java|"
    r"full\s*-?\s*stack|web\s+development|cloud|devops|cyber\s*-?\s*security|it\s+(?:courses?|"
    r"certifications?|programs?|products?)|sql|power\s+bi|tableau|engineering\s+courses?|aws|azure|"
    r"salesforce\s+(?:courses?|training)|testing|qa|blockchain|ui\s*/?\s*ux)\b",
    re.I,
)
_Q10_TECH_NEG_RE = re.compile(
    r"\b(?:no|not|never|haven'?t|have\s+not|didn'?t|did\s+not|don'?t|do\s+not|without)\b[^.?!]{0,30}"
    r"\b(?:tech|technical|technology)\b",
    re.I,
)
_Q10_PRODUCT_RE = re.compile(
    r"\b(?:courses?|programs?|programmes?|mba|upsc|psc|neet|jee|k\s*-?\s*12|school|tuitions?|coaching|"
    r"degrees?|certifications?|ielts|toefl|gre|gmat|study\s+abroad|english|kids|insurance|loans?|"
    r"credit\s+cards?|real\s+estate|propert\w*|subscriptions?|edtech|ed-tech|b2b|saas|products?|plans?|"
    r"test\s+prep|exams?|olympiads?|abacus|music|languages?|classes|bootcamps?|diploma|pg|mba|bba|bca|mca|"
    r"executive|working\s+professionals|upskilling|skilling|banking|finance|fintech|healthcare|pharma|"
    r"medical|telecom|broadband|ott|ecommerce|e-commerce|retail|cars?|automobiles?|solar|travel|"
    r"holidays?|timeshare|investments?|mutual\s+funds?|stocks?|trading|crm|software)\b",
    re.I,
)


def _eval_q10(text: str, _sig: "re.Match[str]"):
    tech = _search(_Q10_TECH_RE, text)
    tech_neg = _search(_Q10_TECH_NEG_RE, text)
    product = _search(_Q10_PRODUCT_RE, text)
    binary = _BARE_BINARY_RE.match(text)
    if tech or tech_neg:
        # One clear example may satisfy both parts.
        return {"products": (ANSWERED if (product or tech) else DEFINITELY_MISSING, product or tech),
                "tech": (ANSWERED, tech or tech_neg)}
    if binary:
        # A bare yes / no is scoped to the one binary part (tech experience).
        return {"products": (DEFINITELY_MISSING, None), "tech": (ANSWERED, binary)}
    if product:
        lead = _AFFIRM_RE.match(text) or _NEGATE_RE.match(text)
        return {"products": (ANSWERED, product),
                "tech": (UNCERTAIN if lead else DEFINITELY_MISSING, lead)}
    return {"products": (UNCERTAIN, None), "tech": (UNCERTAIN, None)}


def _eval_single(slot: str) -> Callable[[str, "re.Match[str]"], dict]:
    def _evaluate(text: str, _sig: "re.Match[str]"):
        # Single-part asks never get a general follow-up (the essential repair
        # and the answer gate own a non-answer).
        return {slot: (ANSWERED if text.strip() else UNCERTAIN, None)}
    return _evaluate


def _sig(pattern: str) -> "re.Pattern[str]":
    return re.compile(r"^" + pattern + r"$", re.I)


#: Per askable part: anchors proving the delivered line actually asked it.
ASKED_ANCHORS: dict[str, tuple[str, ...]] = {
    "q2.actual_result": ("result", "compare", "achiev", "perform"),
    "q3.talk_time": ("talk time", "talk-time"),
    "q3.call_count": ("calls", "how many"),
    "q4.prior_day_shift": ("day shift", "worked", "before"),
    "q4.office_ok": ("office", "comfortable", "work from"),
    "q5.durations": ("how long", "stay", "duration", "tenure"),
    "q5.reasons": ("why", "what led", "reason", "move", "leave", "left", "switch"),
    "q7.amount": ("expected", "ctc", "how much", "salary", "package"),
    "q7.stance": ("negotiat", "flexib", "open"),
    "q8.notice": ("notice",),
    "q9.area": ("which part", "part of the city", "area", "locality", "where in"),
    "q9.relocation": ("relocat",),
    "q10.products": ("which courses", "courses or products", "products", "what courses",
                     "which programs"),
    "q10.tech": ("tech",),
}


def _slots(shape: str, *items: tuple[str, bool, bool]) -> tuple[SlotSpec, ...]:
    return tuple(
        SlotSpec(slot_id, mandatory, askable, ASKED_ANCHORS.get(shape + "." + slot_id, ()))
        for slot_id, mandatory, askable in items
    )


#: The reviewed production template shapes (all 115 sampled plans) and the
#: known variants. Anything else is unsupported: baseline behaviour.
QUESTION_SPECS: tuple[QuestionSpec, ...] = (
    QuestionSpec("q1.intro", SPEC_VERSION, _sig(
        r"to start, could you tell me a little about yourself and walk me through your most recent role\?"),
        _slots("q1", ("recent_role", True, False)), _eval_single("recent_role"),
        ("yourself", "recent role", "about you", "introduc")),
    QuestionSpec("q2.results", SPEC_VERSION, _sig(
        r"in your previous roles, how did your actual results compare to the targets you were expected "
        r"to reach\?"),
        _slots("q2", ("actual_result", True, True), ("target_basis", False, False)), _eval_q2,
        ("target", "result")),
    QuestionSpec("q3.talk_calls", SPEC_VERSION, _sig(
        r"in your most recent role, how much talk time did you average and how many calls did you handle "
        r"per day\?"),
        _slots("q3", ("talk_time", True, True), ("call_count", True, True)), _eval_q3,
        ("talk time", "talk-time", "calls")),
    QuestionSpec("q4.shifts_office", SPEC_VERSION, _sig(
        r"have you worked day shifts before, and would you be comfortable working them from the "
        r"(?P<place>[a-z][a-z .'-]{1,60}?) office\?"),
        _slots("q4", ("prior_day_shift", True, True), ("office_ok", True, True)), _eval_q4,
        ("shift", "office")),
    QuestionSpec("q5.tenure", SPEC_VERSION, _sig(
        r"looking back at your company history, how long did you stay in each, and what led you to move "
        r"from one to the next\?"),
        _slots("q5", ("durations", True, True), ("reasons", True, True)), _eval_q5,
        ("how long", "stay", "move", "company history", "companies", "switch")),
    QuestionSpec("q6.current_ctc", SPEC_VERSION, _sig(
        r"what is your current (?:yearly|annual) ctc, (?:not including|including|excluding) any variable "
        r"pay\?"),
        _slots("q6", ("current_fixed", True, False)), _eval_single("current_fixed"),
        ("ctc", "salary", "compensation")),
    QuestionSpec("q7.expected_ctc", SPEC_VERSION, _sig(
        r"what is your expected annual ctc for this role, and how open are you to negotiating that number "
        r"if an offer comes through\?"),
        _slots("q7", ("amount", True, True), ("stance", True, True)), _eval_q7,
        ("expected", "ctc", "negotiat")),
    QuestionSpec("q8.notice_dated", SPEC_VERSION, _sig(
        r"what is your notice period, and if things move ahead, would you be able to start by "
        r"(?P<date>[a-z0-9][a-z0-9 ,.'-]{1,40}?)\?"),
        _slots("q8", ("notice", True, True), ("availability", False, False)), _eval_q8_dated,
        ("notice", "join", "start")),
    QuestionSpec("q8.notice_open", SPEC_VERSION, _sig(
        r"what is your notice period, and (?:if things move ahead, would you be able to join immediately "
        r"or need some time|how soon could you join if things move ahead)\?"),
        _slots("q8", ("notice", True, True), ("availability", False, False)), _eval_q8_open,
        ("notice", "join", "start")),
    QuestionSpec("q9.location", SPEC_VERSION, _sig(
        r"are you currently living in (?P<city>[a-z][a-z .'-]{1,40}?), and if so, which part of the city, "
        r"or if not, are you willing to relocate\?"),
        _slots("q9", ("city", True, False), ("area", True, True), ("relocation", True, True)), _eval_q9,
        ("living", "live", "relocat", "city", "based")),
    QuestionSpec("q10.products_tech", SPEC_VERSION, _sig(
        r"in your previous role, which courses or products did you handle, and do you have experience "
        r"selling tech courses\?"),
        _slots("q10", ("products", True, True), ("tech", True, True)), _eval_q10,
        ("courses", "products", "tech")),
)


#: Bound on the characters one fragment contributes to evaluation. Real
#: answers are far shorter; an STT repetition or hallucination loop must
#: never block the turn hook (the evaluators run on the event loop).
_MAX_FRAGMENT_CHARS = 2000
#: A run of more than eight spoken-number tokens ("a a a a ...", "one two
#: three ...") is a loop, not a figure: it is collapsed to its last tokens so
#: the number patterns stay linear. Linear itself: a run is consumed once.
_NUM_RUN_RE = re.compile(r"(?:\b(?:" + _NUM_WORDS + r"|and)\b[\s-]+){9,}", re.I)
_NUM_RUN_KEEP = 4


def _collapse_number_run(match: "re.Match[str]") -> str:
    return " ".join(match.group(0).split()[-_NUM_RUN_KEEP:]) + " "


def _normalise(text: Any) -> str:
    if not isinstance(text, str):
        return ""
    clean = " ".join(text[: _MAX_FRAGMENT_CHARS * 2].replace("’", "'").replace("‘", "'").split())
    return _NUM_RUN_RE.sub(_collapse_number_run, clean)[:_MAX_FRAGMENT_CHARS]


def resolve_question_spec(question_text: Any) -> tuple[QuestionSpec, "re.Match[str]"] | None:
    """The spec whose semantic signature matches the plan question, or None.

    Read-only: the question text is matched, never rewritten.
    """
    clean = _normalise(question_text)
    if not clean:
        return None
    for spec in QUESTION_SPECS:
        match = spec.signature.match(clean)
        if match is not None:
            return spec, match
    return None


def _locate(fragments: list[str], match: "re.Match[str] | None", offsets: list[int]) -> tuple[int, int, int] | None:
    if match is None:
        return None
    start, end = match.span()
    for index in range(len(offsets) - 1, -1, -1):
        if start >= offsets[index]:
            base = offsets[index]
            return (index, start - base, min(end - base, len(fragments[index])))
    return (0, start, end)


def evaluate_slots(resolved: tuple[QuestionSpec, "re.Match[str]"], fragments: Any) -> dict[str, SlotResult]:
    """Per-slot status over ALL raw fragments of the exchange (in order).

    Every fragment, correction included, is read; nothing is normalised into
    a value. Evidence keeps (fragment index, start, end) provenance.
    """
    spec, signature = resolved
    parts = [_normalise(f) for f in (fragments or []) if _normalise(f)]
    offsets: list[int] = []
    position = 0
    for part in parts:
        offsets.append(position)
        position += len(part) + 1
    text = " ".join(parts)
    raw = spec.evaluator(text, signature) if text else {}
    results: dict[str, SlotResult] = {}
    for slot in spec.slots:
        status, match = raw.get(slot.slot_id, (UNCERTAIN, None))
        results[slot.slot_id] = SlotResult(status, _locate(parts, match, offsets))
    return results


def select_missing_slot(
    resolved: tuple[QuestionSpec, "re.Match[str]"] | None, fragments: Any,
    delivered_line: Any = None,
) -> str | None:
    """The ONE missing part worth a follow-up, or None (abstain).

    Abstains when the spec is unsupported, any part is uncertain, the turn
    declines or defers anything, asks something back, or answered nothing.
    Mandatory missing parts come first; at most one is ever returned.
    """
    if resolved is None:
        return None
    spec, _ = resolved
    parts = [_normalise(f) for f in (fragments or []) if _normalise(f)]
    text = " ".join(parts)
    if not text or "?" in text or _DECLINE_RE.search(text):
        return None
    results = evaluate_slots(resolved, parts)
    statuses = [results[slot.slot_id].status for slot in spec.slots if slot.mandatory]
    if UNCERTAIN in statuses or DECLINED in statuses:
        return None
    if not any(result.status == ANSWERED for result in results.values()):
        return None  # nothing answered: the inherited gates own a non-answer
    missing = [
        slot for slot in spec.slots
        if results[slot.slot_id].status == DEFINITELY_MISSING and slot.askable
    ]
    if delivered_line is not None:
        # Only a part the delivered line actually asked can have been missed.
        asked = _question_clause(delivered_line)
        missing = [
            slot for slot in missing
            if any(anchor in asked for anchor in slot.asked_anchors)
        ]
    missing.sort(key=lambda slot: not slot.mandatory)
    if len([slot for slot in missing if slot.mandatory]) > 1:
        return None  # more than one mandatory part missing: not a half answer
    return spec.spec_id.split(".")[0] + "." + missing[0].slot_id if missing else None


_BINARY_SLOTS = frozenset({"prior_day_shift", "office_ok", "relocation", "tech"})


def delivery_contract_met(
    resolved: tuple[QuestionSpec, "re.Match[str]"] | None, delivered_line: Any,
) -> bool:
    """True when the latest bot line plausibly asked THIS question.

    Only the question clause(s) of the line are read (a trailing
    ``?``-sentence or the final sentence), never an acknowledgement. Unknown
    or empty lines fail closed: no follow-up without delivery evidence.
    """
    if resolved is None:
        return False
    spec, _ = resolved
    asked = _question_clause(delivered_line)
    if not asked or not spec.delivery_anchors:
        return False
    return any(anchor in asked for anchor in spec.delivery_anchors)


def _question_clause(delivered_line: Any) -> str:
    """The casefolded question sentence(s) of a bot line (never its ack)."""
    clean = _normalise(delivered_line).casefold()
    sentences = [part.strip() for part in re.split(r"(?<=[.!?])\s+", clean) if part.strip()]
    return " ".join(part for part in sentences if part.endswith("?")) or (
        sentences[-1] if sentences else "")


def response_answers_slot(
    resolved: tuple[QuestionSpec, "re.Match[str]"] | None, slot_key: Any,
    held_fragments: Any, response: Any,
) -> bool:
    """Did the reply to a follow-up supply the one asked part?

    A decline / deferral never counts. A leading yes / no answers a binary
    part; otherwise the part must read ``answered`` over all the words.
    Observability only: the reply is accepted (committed) either way.
    """
    if resolved is None or not isinstance(slot_key, str):
        return False
    reply = _normalise(response)
    if not reply or _DECLINE_RE.search(reply):
        return False
    slot_id = slot_key.split(".", 1)[-1]
    if slot_id in _BINARY_SLOTS and (_AFFIRM_RE.match(reply) or _NEGATE_RE.match(reply)):
        return True
    merged = list(held_fragments or []) + [reply]
    result = evaluate_slots(resolved, merged).get(slot_id)
    return result is not None and result.status == ANSWERED


def response_declines(response: Any) -> bool:
    """True when a reply declines or defers (never asked again)."""
    reply = _normalise(response)
    return bool(reply) and bool(_DECLINE_RE.search(reply))


# ── plain answers to the CURRENT question (lane J, read by the agent) ──
#
# The answer gate's topic check and the cut-line credit rules know nothing
# about these ten template shapes, so a plain, on-topic answer ("I stay in
# Koramangala.", "I handled data science courses ...") could be filed as
# unanswered or asked again. ``plain_answer`` reads the turn with THIS
# module's own per-shape evaluators and says whether it plainly answers the
# question that was asked: every mandatory part (``full``) or some parts with
# the rest definitely missing (``partial``: the one follow-up's case, never a
# re-ask of the whole question). It abstains on anything else: a question
# back, a decline or deferral, a bare yes / no, an uncertain part, a shape
# whose evaluator cannot tell an answer from a non-answer (the single-part
# asks and q2's broad result vocabulary), a location turn whose only
# evidence is a generic "in <word>", and (review M1 / N2) words that are not
# the candidate's own answer to THIS question: someone else's fact, an
# earlier office or home for a question about now, a place of work for the
# location question, a pay figure about the role or an offer, a figure with no
# pay marker for q6, and a sentence that opens as a question with no mark.
# Pure; never reads the environment.

PLAIN_FULL = "full"
PLAIN_PARTIAL = "partial"
#: Shapes whose evaluator credits almost any words: never a plain answer.
_PLAIN_EXCLUDED = frozenset({"q1.intro", "q2.results"})
#: q6 (current CTC) has a single-part evaluator that reads anything as
#: answered, so its plain answer is narrower: a figure that is not a duration,
#: a clock time, a count of calls / hours, or an expectation or hike.
_Q6_NOT_CURRENT_RE = re.compile(
    r"\b(?:expect\w*|looking\s+for|hike|increment|raise|percent|asking|target\w*|calls?|hours?|"
    r"minutes?|o'?clock)\b|%|\d\s*(?:a\.?m|p\.?m)\b",
    re.I,
)
#: q9 evidence strong enough on its own: a known area or a place suffix of
#: the area list above, or "near <place>" (the generic "in <word>" is not).
_Q9_STRONG_AREA_RE = re.compile(
    r"\b(?:" + "|".join(_BLR_AREAS) + r")\b|\b[a-z]+\s*(?:nagar|layout|halli|palya|pura|puram|pet|"
    r"road|block|sector|stage|phase|colony|town)\b|\b(?:near|close\s+to|beside|opposite)\s+\w+",
    re.I,
)
#: The residence verbs of ``_Q9_LOCAL_RE``: they make a generic place a
#: location answer ("I am living in Bangkok", "I stay in south Bangalore").
_Q9_RESIDENCE_RE = re.compile(
    r"\b(?:live|living|lived|stay|staying|stayed|based|reside|residing|located|settled)\b", re.I)


#: q6 needs a pay marker or a pay-shaped figure (lane J review M1 / N2): a
#: bare figure ("seven plus years", "two companies", "the year 2019", "I'm
#: 25", "2 kids") is not a current CTC.
_Q6_PAY_RE = re.compile(
    r"\b(?:lpa|lakhs?|lacs?|lac|thousand|ctc|salary|package|fixed|in[\s-]?hand|take[\s-]?home|"
    r"per\s+(?:month|annum|year)|p\.?\s?a|annual(?:ly)?|monthly|rupees?|rs|inr|crores?|cr)\b|₹|"
    r"(?:\d|\b(?:" + _CARDINALS + r"))\s*(?:l|k)\b|\b\d{5,}\b|\b\d{1,3}(?:,\d{2,3})+\b|\b\d{1,2}\.\d{1,2}\b",
    re.I,
)
#: q6 / q7: the figure is about something other than the candidate's pay.
_PAY_OTHER_SUBJECT_RE = re.compile(
    r"\b(?:posting|job\s+post|advert\w*|jd|description|budget|range|this\s+(?:role|job|position))\b",
    re.I,
)
#: q7: a figure said as the CURRENT pay, with no expectation word.
_Q7_CURRENT_RE = re.compile(r"\b(?:current(?:ly)?|present(?:ly)?|now|drawing|getting)\b", re.I)
_Q7_EXPECT_RE = re.compile(r"\b(?:expect\w*|looking\s+for|want\w*|hoping|asking|target\w*|need)\b", re.I)
#: Someone else's fact (review M1 / N1 / N2): a relative, friend or
#: colleague, or a third-person subject at the start of a sentence.
_OTHER_PERSON_RE = re.compile(
    r"\b(?:my|our|his|her|their)\s+(?:(?:elder|younger|best|close)\s+)?(?:brothers?|sisters?|siblings?|"
    r"friends?|father|mother|dad|mom|mum|parents?|wife|husband|spouse|cousins?|uncle|aunt|manager|boss|"
    r"team(?:\s?mates?)?|colleagues?|family|relatives?|son|daughter|kids?|child(?:ren)?|room\s?mates?|"
    r"flat\s?mates?|neighbou?rs?)\b|(?:^|[.!?,;]\s*)(?:(?:and|so|but|then)\s+)?(?:he|she|they)\b|"
    r"\b(?:he'?s|she'?s|they'?re)\b",
    re.I,
)
_FIRST_PERSON_RE = re.compile(r"\b(?:i|i'?m|i'?ve|i'?d|i'?ll|me|myself|my|mine)\b", re.I)
#: q6 / q8 / q9 ask about NOW: an earlier office, company or home is not it.
_PAST_SUBJECT_RE = re.compile(
    r"\b(?:previous|former|earlier|last|old|ex)[\s-]+(?:office|company|companies|job|employer|"
    r"organi[sz]ation|firm|role|place|house|home|address|ctc|salary|package|notice)\b|\bused\s+to\b",
    re.I,
)
_PRESENT_SHAPES = frozenset({"q6.current_ctc", "q8.notice_dated", "q8.notice_open", "q9.location"})
#: q9: a place of work, not of residence (unless a residence verb says so).
_Q9_WORKPLACE_RE = re.compile(r"\b(?:work\w*|office|company|job|employer|client)\b", re.I)
#: A sentence that opens as a question with no question mark ("Is the
#: office near ...", "Can I join in ...", "How long should I ...").
_QUESTION_OPENER_RE = re.compile(
    r"^\W*(?:(?:so|and|but|okay|ok|sorry|actually|also|well|hello|hi|yes|yeah|ya|haan|sir|ma'?am|madam|"
    r"just|one|small|doubt|question)\W+)*(?:is|are|does|do|what|where|which|who|whom|why|how|could|should|"
    r"shall|(?:can|will|would|may|did|am)\s+(?:i|you|we|they|it|he|she|there|that|this))\b",
    re.I,
)
#: A trailing question tag ("..., right", "..., is it").
_QUESTION_TAG_RE = re.compile(r"\b(?:right|correct|is\s+it|isn'?t\s+it|no\s+na|na)\W*$", re.I)


def _plain_off_subject(spec_id: str, text: str, sentences: list[str]) -> bool:
    """The words are not the candidate's own answer to THIS question: a
    question back with no mark, someone else's fact, the past for a question
    about now, or (pay) a figure about the role or an offer."""
    if any(_QUESTION_OPENER_RE.search(s) or _QUESTION_TAG_RE.search(s) for s in sentences):
        return True
    if _OTHER_PERSON_RE.search(text) and not _FIRST_PERSON_RE.search(_OTHER_PERSON_RE.sub(" ", text)):
        return True
    if spec_id in _PRESENT_SHAPES and _PAST_SUBJECT_RE.search(text):
        return True
    if spec_id in {"q6.current_ctc", "q7.expected_ctc"} and _PAY_OTHER_SUBJECT_RE.search(text):
        return True
    if spec_id == "q7.expected_ctc" and _Q7_CURRENT_RE.search(text) and not _Q7_EXPECT_RE.search(text):
        return True
    return spec_id == "q9.location" and bool(_Q9_WORKPLACE_RE.search(text)) and not _Q9_RESIDENCE_RE.search(text)


def _q9_strong_evidence(text: str) -> bool:
    return bool(
        _search(_Q9_LOCAL_RE, _Q9_NOT_LOCAL_NEG_RE.sub(" ", text))
        or _search(_Q9_NOT_LOCAL_RE, text)
        or _search(_Q9_STRONG_AREA_RE, text)
        or _search(_Q9_RESIDENCE_RE, text)
    )


def plain_answer(question_text: Any, fragments: Any, *, question_tail: bool = False) -> str | None:
    """``full`` / ``partial`` when the words plainly answer the question
    ``question_text`` (a reviewed template shape); None otherwise.

    ``question_tail``: a turn that answers and THEN asks something in a
    separate sentence ("I stay in <area>. What are the timings?") is read
    on its statement sentences only; a question inside the same sentence,
    or a turn that is only a question, still abstains."""
    resolved = resolve_question_spec(question_text)
    if resolved is None:
        return None
    spec, _ = resolved
    if spec.spec_id in _PLAIN_EXCLUDED:
        return None
    if isinstance(fragments, str):
        fragments = [fragments]
    parts = [_normalise(f) for f in (fragments or []) if _normalise(f)]
    sentences = [s.strip() for part in parts for s in re.findall(r"[^.!?]+[.!?]*", part) if s.strip()]
    if question_tail:
        if not any(s.endswith("?") for s in sentences):
            return None  # no question sentence: not this reader's case
        sentences = [s for s in sentences if not s.endswith("?")]
        parts = sentences
    text = " ".join(parts)
    if not text or "?" in text or _DECLINE_RE.search(text) or _BARE_BINARY_RE.match(text):
        return None
    if _plain_off_subject(spec.spec_id, text, sentences):
        return None
    if spec.spec_id == "q6.current_ctc":
        figure = _NUM_TOKEN_RE.search(text)
        if (figure is None or not _search(_Q6_PAY_RE, text) or _search(_Q5_DURATION_RE, text)
                or _search(_Q6_NOT_CURRENT_RE, text)):
            return None
        return PLAIN_FULL
    if spec.spec_id == "q9.location" and not _q9_strong_evidence(text):
        return None
    results = evaluate_slots(resolved, parts)
    mandatory = [results[slot.slot_id].status for slot in spec.slots if slot.mandatory]
    if UNCERTAIN in mandatory or DECLINED in mandatory or ANSWERED not in mandatory:
        return None
    if all(status in (ANSWERED, NOT_APPLICABLE) for status in mandatory):
        return PLAIN_FULL
    return PLAIN_PARTIAL


def followup_ask(
    resolved: tuple[QuestionSpec, "re.Match[str]"], slot_key: str,
) -> tuple[str, str] | None:
    """(full line, ask without the lead) for ``slot_key``; None if unknown."""
    template = FOLLOWUP_WORDING.get(slot_key)
    if template is None:
        return None
    _, signature = resolved
    values = {
        name: " ".join(str(value).split())
        for name, value in signature.groupdict().items() if value
    }
    try:
        ask = template.format(**values)
    except (KeyError, IndexError):
        return None
    return FOLLOWUP_LEAD + " " + ask, ask
