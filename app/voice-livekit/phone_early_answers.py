"""M036 S23: early-answer mapping (PHONE_EARLY_ANSWER_MAPPING, dark).

Candidates on a phone call often give the answer to a LATER factual question
while answering an earlier one ("I'm comfortable with day shifts, I'm staying
in Koramangala"). This module listens to every screening answer and keeps, per
call leg, the strict high-confidence values the candidate stated for upcoming
factual questions: notice period, expected CTC and location. When the plan
cursor reaches a question whose answer is already on record, the coordinator
skips it (filed as 0086's own forward-skip row, ``volunteered_with_evidence``)
and the model acknowledges the value in passing before asking the next
unanswered question. A partly answered question is asked for its missing part
only.

Rules this module never breaks:

- Pure and deterministic: stdlib plus the pure S13 slot module and the S09
  number reader. No asyncio, no clock, no I/O, no environment read outside
  the literal flag reader, and nothing here ever logs content.
- Facts only, never sentences. The instruction riders below are guidance to
  the model (a topic label and the candidate's own words); the model words
  the acknowledgement and the question. Recovery fallbacks keep speaking the
  plan's verbatim question.
- When unsure, ask. Anything short of a strict map (a negation, a past or
  other employer, an offer, a hypothetical, a hedge, a range, a third party,
  a question, two values, a contradiction, an implausible number, a later
  refusal or change without a correction cue) leaves the question to be
  asked normally.
- Questions are recognised by the reviewed S13 template signature (and S09's
  rewritten open availability question), never by position. Current CTC and
  years of experience are deliberately unsupported in v1: no real early
  current-CTC answer exists in the 115 sampled calls while money words for
  other things are everywhere, and no plan asks years of experience.

The skipped key's row points at the source boundary's turn range, while the
words came from an earlier exchange: harmless, because turn ranges are never
read (the scorer reads every answer from the transcript itself). No carried
provenance marker (the S22 ``cv1`` encoder) is written for a skip: that marker
credits LOWER-index owners and would wrongly credit the source question.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import functools
import os
import re
from typing import Any

import phone_m036_bundle
import phone_question_slots
import phone_warm_facts

FLAG = "PHONE_EARLY_ANSWER_MAPPING"


def early_answer_mapping_enabled() -> bool:
    """Effective only with the M036 master on and this child exactly ``on``."""
    child_on = (os.getenv("PHONE_EARLY_ANSWER_MAPPING") or "").strip().lower() == "on"
    return phone_m036_bundle.master_on() and child_on


NOTICE = "notice"
EXPECTED_CTC = "expected_ctc"
LOCATION = "location"
KINDS = (NOTICE, EXPECTED_CTC, LOCATION)

#: The topic each kind is about (a fact label for the model, never spoken copy).
LABEL = {
    NOTICE: "their notice period",
    EXPECTED_CTC: "their expected CTC",
    LOCATION: "where they live",
}

FULL = "full"
PARTIAL = "partial"
NONE = "none"
UNSUPPORTED = "unsupported"

#: Bound on a quoted span (the candidate's own words).
SPAN_MAX = 48

# ── instruction riders (guidance to the model, never spoken) ─────────────

SAYBACK_LEAD = (
    "Acknowledge the candidate's answer in a few words, and in that same acknowledgement say "
    "back what they already told you earlier in this call ({facts}), using their own words "
    "{values}, so they can correct you if it is wrong. Add nothing they did not say. That "
    "question is answered: do not ask it. "
)
#: Closing reminder after the style rider (the say-back must not be dropped).
SAYBACK_REMINDER = " Your reply must say back {values} before the question."
PARTIAL_LEAD = (
    "Acknowledge the candidate's answer in a few words. The candidate has also already told "
    "you {facts}. Say that detail back in a few words with their value exactly "
    "as they said it, and add nothing they did not say. Then ask only the remaining part of "
    "the authorized question below ({part}); do not ask again for what they already told "
    "you. The full authorized question, for reference only: "
)
KNOWN_NOTE = (
    " The candidate already told you {facts}. Do not ask for that again; ask only the "
    "remaining part ({part})."
)
CORRECTION_LEAD = (
    "The candidate has just corrected {label}: now \"{span}\". Acknowledge the correction "
    "in a few words of your own before you continue. "
)
REARM_LEAD = (
    "Earlier in this call the candidate already told you {facts}; that question will not be "
    "asked. In your acknowledgement, say that detail back in their own words {values}, and "
    "add nothing they did not say. "
)

# ── objective recognition ─────────────────────────────────────────────────

_SPEC_KIND = {
    "q7.expected_ctc": EXPECTED_CTC,
    "q8.notice_open": NOTICE,
    "q9.location": LOCATION,
}
#: S09's open availability question (the dated q8 with an unknown/expired date).
_REWRITTEN_NOTICE = phone_warm_facts.PHONE_OPEN_AVAILABILITY_OBJECTIVE
_Q7_PART_RE = re.compile(r",\s*and\s+(?P<part>how open are you to negotiating[^?]*)\?\s*$", re.I)
_Q9_PARTS_RE = re.compile(
    r"if so,\s*(?P<area>which part of the city),\s*or if not,\s*(?P<relocation>are you willing to "
    r"relocate)\?\s*$", re.I)
_BANGALORE = frozenset({"bangalore", "bengaluru", "blr", "bengalooru"})


@dataclass(frozen=True)
class Objective:
    kind: str
    spec_id: str
    city: str | None
    #: part id -> the plan question's own words for that part
    parts: tuple[tuple[str, str], ...] = ()

    def part_text(self, part: str) -> str:
        return dict(self.parts).get(part, "")


def objective_of(question: Any) -> Objective | None:
    """The supported factual objective of a plan question, or None (asked normally).

    Matched on the DELIVERED objective (``spoken_text``): a dated q8 whose date
    survives is unsupported in v1 (its start-by part has no delivery anchors),
    while S09's open rewrite of it is a plain notice question.
    """
    spoken = getattr(question, "spoken_text", question)
    if not isinstance(spoken, str):
        return None
    if " ".join(spoken.split()) == _REWRITTEN_NOTICE:
        return Objective(NOTICE, "q8.notice_rewritten", None)
    resolved = phone_question_slots.resolve_question_spec(spoken)
    if resolved is None:
        return None
    spec, match = resolved
    kind = _SPEC_KIND.get(spec.spec_id)
    if kind is None:
        return None
    clean = phone_question_slots._normalise(spoken)
    if kind == EXPECTED_CTC:
        part = _Q7_PART_RE.search(clean)
        if part is None:
            return None
        return Objective(kind, spec.spec_id, None, (("stance", part.group("part").strip()),))
    if kind == LOCATION:
        parts = _Q9_PARTS_RE.search(clean)
        city = " ".join((match.groupdict().get("city") or "").casefold().split())
        if parts is None or not city:
            return None
        return Objective(kind, spec.spec_id, city, (
            ("area", parts.group("area")), ("relocation", parts.group("relocation"))))
    return Objective(kind, spec.spec_id, None)


# ── strict extraction ─────────────────────────────────────────────────────

_NUMW = (r"one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|"
         r"fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|"
         r"eighty|ninety|hundred")
_NUM = r"(?:\d+(?:\.\d+)?|(?:" + _NUMW + r")(?:[\s-](?:" + _NUMW + r"))?(?:\s+and\s+a\s+half)?|a|an)"
_UNIT_DUR = r"(?:days?|weeks?|months?)"
_DUR_RE = re.compile(r"\b(?P<v>" + _NUM + r"\s*(?:\+\s*)?" + _UNIT_DUR + r")\b"
                     r"|\b(?P<h>\d+\s*(?:din|mahine|mahina|hafte|hafta))\b", re.I)
_DUR_RANGE_RE = re.compile(r"\b" + _NUM + r"\s*(?:" + _UNIT_DUR + r")?\s*(?:to|-|–|or)\s*" + _NUM
                           + r"\s*" + _UNIT_DUR + r"\b", re.I)
_IMMEDIATE_RE = re.compile(
    r"\b(?P<v>immediate\s+joiner|join(?:ing)?\s+immediately|immediately\s+join(?:ing)?|"
    r"available\s+immediately|immediately\s+available|join\s+right\s+away|no\s+notice\s+period|"
    r"immediate\s+join)\b", re.I)
_IMMEDIATE_SCOPE_RE = re.compile(
    r"\bimmediate(?:ly)?\s+(?:after|once|when|post|following)\b|"
    r"\b(?:available|free)\s+(?:immediately\s+)?(?:for|to)\s+(?:the\s+|this\s+|a\s+)?"
    r"(?:interview|call|meeting|discussion|chat|talk|round|conversation)\b|"
    r"\bimmediately\s+for\s+(?:the\s+|this\s+|a\s+)?(?:interview|call|meeting|discussion|chat|talk)\b", re.I)
_NOTICE_WORD_RE = re.compile(r"\bnotice\b", re.I)
_JOIN_DUR_RE = re.compile(
    r"\b(?:i\s+can|i\s+will|i'll|i\s+would\s+be\s+able\s+to|i\s+am\s+able\s+to|i'm\s+able\s+to|"
    r"able\s+to|can)\s+(?:join|start)\s+(?:in|within|after)\s+(?P<v>" + _NUM + r"\s*" + _UNIT_DUR + r")\b",
    re.I)
#: Notice already served, finished, remaining or "back": never a notice period.
_SERVED_RE = re.compile(
    r"\b(?:back|served|over|ended|finished|completed|relieved|resigned|free\s+for|already|left|"
    r"remaining|last\s+working\s+day|lwd|more\s+days|done)\b", re.I)
_NEG_RE = re.compile(
    r"\b(?:not|never|no|nope|don'?t|doesn'?t|didn'?t|isn'?t|aren'?t|wasn'?t|haven'?t|hasn'?t|"
    r"can'?t|cannot|won'?t|wouldn'?t|couldn'?t|shouldn'?t|unable|nahi|nahin|difficult|hard\s+to|"
    r"impossible)\b|n't\b", re.I)
_HEDGE_RE = re.compile(
    r"\b(?:maybe|may\s+be|i\s+think|i\s+guess|not\s+sure|can'?t\s+say|probably|approximately|"
    r"perhaps|possibly|might|i\s+believe|roughly|tentative\w*|not\s+confirmed|let\s+me\s+check|"
    r"i'?ll\s+check|depends|depending|provided)\b", re.I)
_SELECTION_IF_RE = re.compile(
    r"\bif\s+(?:i\s+am|i'?m|i\s+get|i\s+got|we\s+get|everything|things|it|all)\s+(?:gets?\s+)?"
    r"(?:selected|shortlisted|offered|an\s+offer|the\s+offer|goes|go|works|move|moves|moving|"
    r"finali[sz]ed|confirmed)\b(?:\s+ahead|\s+well|\s+fine|\s+out)?", re.I)
_HYPO_RE = re.compile(r"\b(?:if|suppose|supposing|in\s+case|unless|whether|hypothetically|imagine|"
                      r"assuming)\b", re.I)
_PAST_RE = re.compile(
    r"\b(?:previous|last|earlier|former|old|prior|ex)[\s-]+(?:company|companies|organi[sz]ations?|"
    r"employer|job|role|org|firm|office|team|work|place)\b|\bused\s+to\b|\bback\s+then\b|"
    r"\bat\s+that\s+time\b|\bpreviously\b|\bearlier\s+i\b|\bwhen\s+i\s+was\b|\bago\b|"
    r"\bwas\s+(?:getting|drawing|earning|paid|living|staying|located|based|in|at)\b|"
    r"\bwere\s+(?:living|staying)\b|\bthere\s+i\s+was\b", re.I)
_PAST_VERB_RE = re.compile(r"\b(?:was|were|had)\b", re.I)
_PAST_EXPECT_RE = re.compile(r"\b(?:i|we)\s+(?:had\s+)?expected\b|\blast\s+(?:year|month|time|appraisal|cycle)\b", re.I)
#: Living WITH someone is still the candidate's own residence.
_WITH_FAMILY_RE = re.compile(
    r"\bwith\s+(?:my\s+)?(?:family|parents|wife|husband|kids|children|friends?|roommates?|cousins?|"
    r"relatives?|brother|sister|spouse)\b", re.I)
_THIRD_RE = re.compile(
    r"\b(?:my\s+(?:friend|friends|husband|wife|brother|sister|father|mother|dad|mom|parents|colleague|"
    r"colleagues|manager|team|cousin|relative|relatives|uncle|aunt|family|roommate|spouse)|"
    r"(?:friend|husband|wife|brother|sister|father|mother)'s|they|their|them|he|she|his|her|people|"
    r"others|everyone|everybody|usually|generally|normally|typically|industry|market\s+standard|"
    r"most\s+companies|in\s+general)\b", re.I)
_INTERROGATIVE_RE = re.compile(
    r"^\W*(?:(?:uh+|um+|so|and|but|okay|ok|sir|ma'?am)\W+)*(?:what|is|are|can|could|will|would|do|"
    r"does|did|how|which|when|where|why|shall|should|may)\b", re.I)
_SENTENCE_RE = re.compile(r"(?:[^.?!;]|(?<=\d)\.(?=\d))+[.?!;]*")
_CLAUSE_SPLIT_RE = re.compile(
    r",\s*(?=(?:but|and|so|also|plus|however|whereas|though|although)\b)|\bbut\b|\bhowever\b|"
    r"\bwhereas\b|\balthough\b|\bthough\b|\bbecause\b|"
    r"\band\s+(?=(?:i|i'm|i'?ve|my|we|we're)\b)", re.I)
_NO_NOTICE_RE = re.compile(r"\bno\s+notice\s+period\b", re.I)
_HINDI_NUM_UNIT_RE = re.compile(
    r"\b(?:ek|do|teen|char|chaar|paanch|panch|chhe|saat|aath|das|pandrah|bees|tees|saath|nabbe)\s+"
    r"(?:din|mahine|mahina|hafte|hafta|days?|months?|weeks?)\b", re.I)
_CORRECTION_CUE_RE = re.compile(
    r"\b(?:actually|sorry|correction|i\s+mean|to\s+correct|let\s+me\s+correct|my\s+mistake|"
    r"not\s+\w+\s+but)\b|^\W*no\b", re.I)

# Pay.
_MONEY_UNIT = r"(?:lpa|l\.p\.a\.?|lakhs?|lacs?|lakh|crores?|cr)"
_MONEY_RE = re.compile(
    r"\b(?P<v>" + _NUM + r"(?:\s*(?:to|-|–)\s*" + _NUM + r")?\s*" + _MONEY_UNIT + r"\b"
    r"(?:\s+(?:per\s+annum|p\.?\s?a\.?|annually|a\s+year|per\s+year|fixed|ctc|"
    r"plus\s+(?:incentives?|variable)|negotiable|in\s+hand|take\s+home))*)", re.I)
_MONEY_ANY_RE = re.compile(r"\b\d+(?:\.\d+)?\s*(?:k|thousand|lpa|lakhs?|lacs?|lakh|crores?|cr)\b|"
                           r"\b(?:" + _NUMW + r")\s+(?:thousand|lakhs?|lacs?|lakh|crores?)\b", re.I)
_HIKE_RE = re.compile(
    r"\b(?P<v>" + _NUM + r"\s*(?:%|percent|per\s+cent)\s*(?:of\s+)?(?:a\s+)?(?:hike|increment|raise|"
    r"jump|increase))", re.I)
_HIKE_BASE_RE = re.compile(
    r"\b(?:on|over|from)\s+(?:my\s+|the\s+)?current(?:\s+(?:ctc|salary|package|one))?\b", re.I)
_EXPECT_RE = re.compile(r"\b(?:expect(?:ed|ing|ation|ations)?|looking\s+for|my\s+ask|asking\s+for)\b", re.I)
_CURRENT_RE = re.compile(
    r"\b(?:current(?:ly)?|present(?:ly)?|right\s+now|as\s+of\s+now|i\s+am\s+(?:getting|drawing|earning)|"
    r"i'?m\s+(?:getting|drawing|earning)|i\s+(?:get|draw|earn))\b", re.I)
_MONEY_OTHER_RE = re.compile(
    r"\b(?:targets?|revenue|ticket|tickets|sales|conversions?|achiev\w*|deals?|business|collections?|"
    r"leads?|fees?|courses?|programs?|programmes?|worth|turnover|quota|incentives?|bonus|commission|"
    r"variable|calls?|clients?|customers?|loan|emi|rent|budget|price|cost)\b", re.I)
_OFFER_RE = re.compile(
    r"\b(?:offer\w*|new\s+(?:company|job|role|organi[sz]ation|employer)|appraisal|revis\w*|counter|"
    r"will\s+be|from\s+next\s+month|next\s+year|next\s+month|this\s+role|the\s+role|you\s+(?:are\s+)?"
    r"(?:offer\w*|pay\w*|giv\w*)|your\s+(?:company|budget|range|band)|the\s+(?:budget|range|band)|"
    r"company\s+(?:norms|standards?)|as\s+per)\b", re.I)
_INHAND_RE = re.compile(r"\b(?:in\s*-?\s*hand|take\s*-?\s*home|per\s+month|a\s+month|monthly|thousand)\b|"
                        r"\b\d+\s*k\b", re.I)
_STANCE_RE = re.compile(
    r"\b(?:negotiab\w*|non-?\s?negotiable|negotiat\w*|flexib\w*|open\s+to\s+(?:negotiat\w*|discuss\w*|"
    r"adjust\w*)|room\s+for\s+(?:negotiat\w*|discussion)|fixed\s+on\s+(?:that|this|it)|firm\s+on)\b", re.I)

# Location.
_BLR_AREAS = frozenset((
    "koramangala hsr whitefield indiranagar btm jayanagar marathahalli hebbal yelahanka banashankari "
    "rajajinagar malleshwaram malleswaram bellandur sarjapur hennur bannerghatta basavanagudi "
    "vijayanagar kengeri yeshwanthpur yeshwantpur ulsoor domlur madiwala madivala banaswadi "
    "mahadevapura nagawara kammanahalli bommanahalli hoodi peenya jalahalli majestic magadi "
    "uttarahalli kanakapura bommasandra chandapura attibele varthur kadugodi devanahalli "
    "thanisandra horamavu ramamurthy jakkur vidyaranyapura nagarbhavi basaveshwaranagar hulimavu "
    "arekere begur kudlu haralur brookefield"
).split())
_BLR_AREA_PHRASES = ("jp nagar", "electronic city", "kr puram", "hbr layout", "kalyan nagar",
                     "rt nagar", "hsr layout", "btm layout", "indira nagar", "mg road")
_OTHER_CITIES = frozenset((
    "chennai hyderabad mumbai bombay pune delhi noida gurgaon gurugram kolkata calcutta mysore mysuru "
    "kochi cochin trivandrum coimbatore mangalore mangaluru hubli dharwad belgaum ahmedabad jaipur "
    "lucknow patna bhubaneswar indore bhopal nagpur chandigarh vizag visakhapatnam vijayawada madurai "
    "tirupati ranchi guwahati dehradun kanpur varanasi surat vadodara goa raipur thane bangalore "
    "bengaluru"
).split())
_RESIDE_VERB = r"(?:living|staying|residing|stay|live|reside|settled|based)"
_RESIDE_RE = re.compile(
    r"\b(?:i'?m|i\s+am|i|we'?re|we\s+are|we|currently|presently|right\s+now|now|i'?ve\s+been|"
    r"i\s+have\s+been)\b(?:\s+\w+){0,2}?\s+" + _RESIDE_VERB
    + r"\s+(?:in|at|near|around|close\s+to|out\s+of)\s+(?:the\s+)?(?P<place>[a-z][a-z .'-]{1,40})", re.I)
_IM_IN_RE = re.compile(
    r"\b(?:i'?m|i\s+am)\s+(?:currently\s+|presently\s+)?in\s+(?P<place>[a-z][a-z .'-]{1,40})", re.I)
_HINDI_RESIDE_RE = re.compile(
    r"\b(?P<place>[a-z]+(?:\s+layout|\s+nagar)?)\s+(?:mein|me)\s+(?:hi\s+)?(?:rehta|rehti|rehte|"
    r"reh\s+raha|reh\s+rahi|reh\s+rahe|stay\s+karta|stay\s+karti|stay\s+kar\s+raha|stay\s+kar\s+rahi)\b",
    re.I)
_PLACE_WORD_RE = re.compile(r"[a-z]+", re.I)
_WANT_FUTURE_RE = re.compile(
    r"\b(?:want|wanted|wish|would|will|'ll|planning|plan|going\s+to|gonna|ready\s+to|willing\s+to|"
    r"can|could|might|may|hoping|hope|prefer|like\s+to|shift\w*|moving|move|relocat\w*|soon|"
    r"next\s+(?:week|month|year))\b", re.I)
_WORK_CONTEXT_RE = re.compile(
    r"\b(?:branch|office|company|institute|college|campus|university|school|iit|iim|headquarters|hq|"
    r"centre|center|startup|start-up|sales|field|job|work|working|training|guest\s+house|hostel|pg\s+for|"
    r"project|client|site|side|for\s+now|temporarily|temporary|for\s+a\s+few|this\s+week|today|"
    r"had\s+to|stepped\s+out|for\s+a\s+call|guest)\b", re.I)
_PAST_MOVE_RE = re.compile(r"\b(?:shifted|moved|relocated|came)\s+(?:to|in|here|into)\b", re.I)
_FUTURE_CUE_RE = re.compile(r"\b(?:will|'ll|going\s+to|gonna|planning|plan\s+to|next\s+(?:week|month|year)|soon|"
                            r"want|wish|would|might|may)\b", re.I)
_MOVE_RE = re.compile(r"\b(?:shift\w*|mov(?:e|ed|ing)|relocat\w*|settl\w*|come\s+to|coming\s+to)\b", re.I)
_ORIGIN_RE = re.compile(
    r"\b(?:i'?m|i\s+am|am)\s+(?:originally\s+|basically\s+)?from\b|\bnative\b|\bhometown\b|"
    r"\bbelong\s+to\b", re.I)
_RELOCATE_YES_RE = re.compile(
    r"\b(?:ready|willing|okay|ok|fine|happy|comfortable|open|can|will|no\s+problem)\b[^.]{0,20}?"
    r"\b(?:relocat\w*|shift\w*|move|moving)\b|\b(?:relocat\w*|shifting)\b[^.]{0,15}\b(?:no\s+problem|"
    r"fine|okay|ok|possible)\b", re.I)
_RELOCATE_NO_RE = re.compile(
    r"\b(?:not|cannot|can'?t|won'?t|unable)\b[^.]{0,15}\b(?:relocat\w*|shift\w*|move)\b", re.I)

#: Keyword prefilter: no match, no further work.
_PREFILTER = {
    NOTICE: re.compile(r"notice|join|immediate", re.I),
    EXPECTED_CTC: re.compile(r"expect|looking for|my ask|asking for", re.I),
    LOCATION: re.compile(r"liv|stay|resid|based|settled|i'?m in|i am in|rehta|rehti|rehte|reh ra|shift|"
                         r"mov|relocat", re.I),
}

#: Refusal categories that are neutral next to a strict map in the same turn
#: (they talk about something else); every other refusal makes the turn ask.
_NEUTRAL = {
    NOTICE: frozenset({"past_or_other_employer", "third_party_or_general", "topic_no_value"}),
    EXPECTED_CTC: frozenset({"past_or_other_employer", "third_party_or_general", "money_other_thing",
                             "topic_no_value", "current_pay"}),
    LOCATION: frozenset({"origin_not_residence", "place_no_residence_verb", "past_or_other_employer",
                         "third_party_or_general", "future_no_residence", "past_move"}),
}


@dataclass(frozen=True)
class Extract:
    decision: str  # "map" or "ask"
    category: str
    span: str = ""
    #: comparable value ("" for an ask)
    value: str = ""
    #: parts answered in the same turn (q7 "stance", q9 "relocation")
    parts: frozenset = frozenset()
    #: the clause the value came from (S13 fragments)
    clause: str = ""


def _clauses(text: str) -> list[tuple[str, str, bool]]:
    """(clause, its sentence, the sentence is a question)."""
    out = []
    for m in _SENTENCE_RE.finditer(text):
        sentence = m.group(0).strip()
        if not sentence:
            continue
        question = sentence.endswith("?") or bool(_INTERROGATIVE_RE.match(sentence))
        body = sentence.rstrip(".?!;")
        for clause in _CLAUSE_SPLIT_RE.split(body):
            if clause and clause.strip(" ,"):
                out.append((clause.strip(" ,"), sentence, question))
    return out


def _span(text: str) -> str:
    clean = " ".join(str(text).replace('"', "'").split())
    return clean[:SPAN_MAX].rstrip(" ,")


def _number_value(span: str, family: str) -> str:
    """Comparable "family:value" for a span ("" when no number of that family)."""
    pairs, _ = phone_warm_facts._number_claims(span)
    values = sorted({value for fam, value, _ in pairs if fam == family})
    return family + ":" + ",".join(str(v) for v in values) if values else ""


def _hypothetical(clause: str) -> bool:
    return _HYPO_RE.search(_SELECTION_IF_RE.sub(" ", clause)) is not None


def _notice_clause(clause: str, sentence: str) -> Extract | None:
    imm = _IMMEDIATE_RE.search(clause)
    notice = _NOTICE_WORD_RE.search(clause)
    joined = _JOIN_DUR_RE.search(clause)
    if not (imm or notice or joined):
        return None
    if _HINDI_NUM_UNIT_RE.search(clause):
        return Extract("ask", "hindi_number_word")
    if _PAST_RE.search(clause) or _PAST_VERB_RE.search(clause):
        return Extract("ask", "past_or_other_employer")
    if _THIRD_RE.search(clause):
        return Extract("ask", "third_party_or_general")
    # M1/M2: the whole sentence is read for negation, difficulty, hedges,
    # served notice and interview-scope "immediately".
    scan = sentence
    if _NEG_RE.search(_NO_NOTICE_RE.sub(" ", scan)):
        return Extract("ask", "negation")
    if _HEDGE_RE.search(scan):
        return Extract("ask", "hedge")
    if _SERVED_RE.search(scan):
        return Extract("ask", "served_or_remaining")
    if _hypothetical(clause):
        return Extract("ask", "hypothetical")
    if _IMMEDIATE_SCOPE_RE.search(sentence):
        return Extract("ask", "immediate_other_scope")
    if _DUR_RANGE_RE.search(clause):
        return Extract("ask", "range")
    # Every duration in the SENTENCE counts ("30 days because they may
    # extend it to 60 days" is two values, not a notice of 30 days).
    durations = [m.group(0) for m in _DUR_RE.finditer(sentence)]
    if imm:
        if durations:
            return Extract("ask", "two_values")
        return Extract("map", "immediate", _span(imm.group("v")), "immediate", clause=clause)
    if len({d.casefold() for d in durations}) > 1:
        return Extract("ask", "two_values")
    if notice and durations:
        span = _span(durations[0])
        value = _number_value(span, "time_d") or _number_value(span, "time_y") or span.casefold()
        return Extract("map", "notice_duration", span, value, clause=clause)
    if joined:
        span = _span(joined.group("v"))
        value = _number_value(span, "time_d") or _number_value(span, "time_y") or span.casefold()
        return Extract("map", "join_duration", span, value, clause=clause)
    return Extract("ask", "topic_no_value")


def _notice_plausible(extract: Extract) -> bool:
    if extract.category == "immediate":
        return True
    low = extract.span.casefold()
    pairs, _ = phone_warm_facts._number_claims(low)
    if not pairs:
        hindi = re.search(r"(\d+)\s*(din|mahine|mahina|hafte|hafta)", low)
        if hindi is None:
            return False
        value, unit = float(hindi.group(1)), hindi.group(2)
        limit = (1, 180) if unit == "din" else ((0.5, 6) if unit.startswith("mahin") else (1, 26))
        return limit[0] <= value <= limit[1]
    for family, value, raw in pairs:
        if "day" in low and not 1 <= raw <= 180:
            return False
        if "week" in low and not 1 <= raw <= 26:
            return False
        if "month" in low and not 0.5 <= raw <= 6:
            return False
    return True


def _expected_clause(clause: str, sentence: str) -> Extract | None:
    expect = _EXPECT_RE.search(clause)
    money = _MONEY_RE.search(clause)
    hike = _HIKE_RE.search(clause)
    money_any = _MONEY_ANY_RE.search(clause)
    if not (expect or money or hike or money_any):
        return None
    if not expect:
        if money or hike or money_any:
            if _MONEY_OTHER_RE.search(clause):
                return Extract("ask", "money_other_thing")
            if _CURRENT_RE.search(clause) and not hike:
                return Extract("ask", "current_pay")
            return Extract("ask", "money_no_slot_marker")
        return None
    if not (money or hike or money_any):
        return Extract("ask", "topic_no_value")
    current_text = _HIKE_BASE_RE.sub(" ", clause) if hike else clause
    if _CURRENT_RE.search(current_text) and not hike:
        return Extract("ask", "current_expected_mixed")
    if _MONEY_OTHER_RE.search(clause) and not hike:
        return Extract("ask", "money_other_thing")
    if _PAST_RE.search(clause) or _PAST_VERB_RE.search(clause) or _PAST_EXPECT_RE.search(clause):
        return Extract("ask", "past_or_other_employer")
    if _OFFER_RE.search(sentence):
        return Extract("ask", "offer_or_future_pay")
    if _THIRD_RE.search(clause):
        return Extract("ask", "third_party_or_general")
    if _NEG_RE.search(sentence):
        return Extract("ask", "negation")
    if _HEDGE_RE.search(sentence):
        return Extract("ask", "hedge")
    if _hypothetical(clause):
        return Extract("ask", "hypothetical")
    if _INHAND_RE.search(clause):
        return Extract("ask", "monthly_or_inhand")
    if hike and money:
        return Extract("ask", "two_values")
    if hike:
        if len(_HIKE_RE.findall(clause)) > 1:
            return Extract("ask", "two_values")
        span = _span(_hedged(clause, hike))
        return Extract("map", "hike_percent", span, "pct:" + _first_number(hike.group("v")), clause=clause)
    if money is None:
        return Extract("ask", "number_no_unit")
    if len(_MONEY_RE.findall(clause)) > 1:
        return Extract("ask", "two_values")
    span = _span(_hedged(clause, money))
    value = _number_value(money.group("v"), "money")
    if not value:
        return Extract("ask", "number_no_unit")
    return Extract("map", "labelled_value", span, value, clause=clause)


_HEDGE_PREFIX_RE = re.compile(r"(?:around|about|minimum|at\s+least|nearly|close\s+to|only)\s+$", re.I)


def _hedged(clause: str, match: "re.Match[str]") -> str:
    before = clause[:match.start()]
    hedge = _HEDGE_PREFIX_RE.search(before)
    return (hedge.group(0) if hedge else "") + match.group("v")


def _first_number(text: str) -> str:
    pairs, bare = phone_warm_facts._number_claims(text + " days")
    values = sorted({raw for _, _, raw in pairs} | set(bare))
    return str(values[0]) if values else text.casefold()


def _expected_plausible(extract: Extract) -> bool:
    low = extract.span.casefold()
    if extract.category == "hike_percent":
        value = _first_number(low.split("%")[0].split("percent")[0].split("per cent")[0])
        try:
            return 1 <= float(value) <= 200
        except ValueError:
            return False
    pairs, _ = phone_warm_facts._number_claims(low)
    values = [value for family, value, _ in pairs if family == "money"]
    if not values:
        return False
    if len(values) >= 2 and min(values) > 0 and max(values) / min(values) > 3:
        return False
    return all(0.5 <= v <= 100 for v in values)


def _place_class(place: str, city: str | None) -> tuple[str, str] | None:
    """("local_area"|"local_city"|"away_city", token) or None (unknown)."""
    low = " " + " ".join(_PLACE_WORD_RE.findall(place.casefold())) + " "
    words = low.split()
    city_tokens = set((city or "").split())
    bangalore = bool(city_tokens & _BANGALORE)
    others = {w for w in words if w in _OTHER_CITIES and w not in city_tokens
              and not (bangalore and w in _BANGALORE)}
    if bangalore:
        for phrase in _BLR_AREA_PHRASES:
            if " " + phrase + " " in low:
                return (None if others else ("local_area", phrase))
        for word in words[:4]:
            if word in _BLR_AREAS:
                return (None if others else ("local_area", word))
    if city_tokens and words[:len(city_tokens)] == (city or "").split():
        return (None if others else ("local_city", city or ""))
    if bangalore and words and words[0] in _BANGALORE:
        return "local_city", words[0]
    if words and words[0] in _OTHER_CITIES and not (bangalore and words[0] in _BANGALORE):
        return "away_city", words[0]
    if bangalore and any(word in _BLR_AREAS for word in words):
        return "local_area_unsure", ""
    return None


def _mentions_place(low: str, city: str | None) -> bool:
    words = set(_PLACE_WORD_RE.findall(low))
    if city and city in low:
        return True
    if words & _OTHER_CITIES:
        return True
    return bool(words & _BLR_AREAS) or any(phrase in low for phrase in _BLR_AREA_PHRASES)


def _location_clause(clause: str, sentence: str, city: str | None) -> Extract | None:
    low = clause.casefold()
    if not _mentions_place(low, city):
        return None
    reside = _RESIDE_RE.search(clause) or _HINDI_RESIDE_RE.search(clause)
    im_in = None if reside else _IM_IN_RE.search(clause)
    if _RELOCATE_YES_RE.search(clause) or _RELOCATE_NO_RE.search(clause):
        if not reside and not im_in:
            return Extract("ask", "relocation_stance", clause=clause)
    if _PAST_RE.search(clause):
        return Extract("ask", "past_or_other_employer")
    if not reside and not im_in:
        if _ORIGIN_RE.search(clause):
            return Extract("ask", "origin_not_residence")
        if _PAST_MOVE_RE.search(clause) and not _FUTURE_CUE_RE.search(clause):
            return Extract("ask", "past_move")  # "I shifted to Bangalore": already moved
        if _WANT_FUTURE_RE.search(clause) or _hypothetical(clause):
            # A move is a real contest; a wish about the office is not.
            if _MOVE_RE.search(clause):
                return Extract("ask", "future_move")
            return Extract("ask", "future_no_residence")
        if _NEG_RE.search(clause):
            return Extract("ask", "negation")
        return Extract("ask", "place_no_residence_verb")
    if _NEG_RE.search(sentence):
        return Extract("ask", "negation")
    if _THIRD_RE.search(_WITH_FAMILY_RE.sub(" ", clause)):
        return Extract("ask", "third_party_or_general")
    if _WANT_FUTURE_RE.search(clause) or _hypothetical(clause):
        return Extract("ask", "future_or_hypothetical")
    if _HEDGE_RE.search(clause):
        return Extract("ask", "hedge")
    if _WORK_CONTEXT_RE.search(clause):
        return Extract("ask", "work_or_temporary_not_residence")
    place = (reside or im_in).group("place")
    found = _place_class(place, city)
    if found is None:
        return Extract("ask", "unknown_place")
    category, token = found
    if category == "local_area_unsure":
        return Extract("ask", "unknown_place")
    if im_in is not None:
        # M3: "I'm in <place>" never proves an area; only the plan city itself.
        rest = " ".join(_PLACE_WORD_RE.findall(place.casefold()))
        city_words = (city or "").split()
        tail = rest.split()[len(city_words):] if category == "local_city" else rest.split()
        if category != "local_city" or any(w not in {"only", "itself", "city"} for w in tail[:3]):
            return Extract("ask", "presence_not_residence")
    found_match = reside or im_in
    whole = clause[found_match.start():found_match.end()].split(",")[0]
    cut = whole.casefold().find(token) if token else -1
    span = _span(whole[:cut + len(token)] if cut >= 0 else whole)
    return Extract("map", category, span, category.split("_")[0] + ":" + token, clause=clause)


#: Per-clause topic words: a clause without them cannot carry the kind.
_CLAUSE_TOPIC = {
    NOTICE: re.compile(r"notice|join|immediate", re.I),
    EXPECTED_CTC: re.compile(r"expect|looking|ask|lakh|lac|lpa|crore|\bcr\b|%|percent|hike|increment|"
                             r"raise|jump|increase|\d\s*k\b|thousand", re.I),
    LOCATION: None,
}


_NON_ASCII_RE = re.compile(r"[^\x00-\x7f]")
_MOVE_WORD_RE = re.compile(r"relocat|shift|mov", re.I)
#: "and uh" / "and um" ends a thought on the phone (e0995421 shape); other
#: fillers are dropped so "I am uh staying in X" stays one clause.
_FILLERS_RE = re.compile(r"\band\s+(?:uh+|um+|hmm+)\b,?|\b(?:uh+|um+|hmm+)\b,?\s*", re.I)


def _filler(match: "re.Match[str]") -> str:
    return ";" if match.group(0)[:3].casefold() == "and" else ""


@functools.lru_cache(maxsize=8)
def _prepare(text: str) -> tuple[str, tuple, bool]:
    """(normalised text, clauses, has non-Latin letters): once per turn text."""
    clean = phone_question_slots._normalise(text)
    if not clean:
        return "", (), False
    non_latin = not clean.isascii() and any(
        ch.isalpha() for ch in _NON_ASCII_RE.findall(clean))
    split = _FILLERS_RE.sub(_filler, clean)
    return clean, tuple(_clauses(split)), non_latin


def extract(kind: str, text: Any, *, city: str | None = None) -> Extract | None:
    """The strongest strict decision for ``kind`` over one candidate turn.

    None: the topic is not mentioned. ``ask``: mentioned, but not safe to map.
    ``map``: a strict value with the candidate's own words as ``span``. Any
    refusal of the same kind in the same turn (other than a neutral mention of
    something else), two different values, or local plus away, means ask.
    """
    if kind not in _PREFILTER or not isinstance(text, str):
        return None
    clean, clauses, non_latin = _prepare(text)
    if not clean or _PREFILTER[kind].search(clean) is None:
        return None
    if non_latin:
        return Extract("ask", "non_latin_script")
    maps: list[Extract] = []
    asks: list[Extract] = []
    relocation: list[str] = []
    topic = _CLAUSE_TOPIC[kind]
    for clause, sentence, question in clauses:
        if topic is not None and topic.search(clause) is None:
            continue
        if kind == NOTICE:
            result = _notice_clause(clause, sentence)
        elif kind == EXPECTED_CTC:
            result = _expected_clause(clause, sentence)
        else:
            if _MOVE_WORD_RE.search(clause) is not None:
                if _RELOCATE_NO_RE.search(clause):
                    relocation.append("no")
                elif _RELOCATE_YES_RE.search(clause):
                    relocation.append("yes")
            result = _location_clause(clause, sentence, city)
        if result is None:
            continue
        if question:
            # A question about something else that names the topic in
            # passing ("is the office in Koramangala?") is neutral; a value
            # or a refusal inside a question is not a statement: ask.
            neutral = result.decision == "ask" and result.category in _NEUTRAL[kind]
            asks.append(result if neutral else Extract("ask", "question"))
            continue
        if result.decision == "map":
            plausible = _notice_plausible(result) if kind == NOTICE else (
                _expected_plausible(result) if kind == EXPECTED_CTC else True)
            if not plausible:
                asks.append(Extract("ask", "garbled_or_implausible"))
                continue
            maps.append(result)
        else:
            asks.append(result)
    if not maps:
        return asks[0] if asks else None
    categories = {m.category for m in maps}
    if kind == LOCATION:
        local = categories & {"local_area", "local_city"}
        if local and "away_city" in categories:
            return Extract("ask", "contradictory")
        values = {m.value for m in maps if m.category == "local_area"} or {m.value for m in maps}
        if len(values) > 1:
            return Extract("ask", "contradictory")
        vetoes = [a for a in asks if a.category not in _NEUTRAL[kind] and not (
            a.category == "relocation_stance" and "away_city" in categories)]
        if vetoes:
            return Extract("ask", "refused_in_turn:" + vetoes[0].category)
        best = next((m for m in maps if m.category == "local_area"), maps[-1])
        parts = set()
        if best.category == "away_city" and relocation and len(set(relocation)) == 1:
            parts.add("relocation")
        elif best.category == "away_city" and len(set(relocation)) > 1:
            return Extract("ask", "contradictory")
        return Extract("map", best.category, best.span, best.value, frozenset(parts), best.clause)
    if len({m.value for m in maps}) > 1:
        return Extract("ask", "contradictory")
    vetoes = [a for a in asks if a.category not in _NEUTRAL[kind]]
    if vetoes:
        return Extract("ask", "refused_in_turn:" + vetoes[0].category)
    best = maps[-1]
    parts = set()
    if kind == EXPECTED_CTC and _STANCE_RE.search(clean):
        parts.add("stance")
    return Extract("map", best.category, best.span, best.value, frozenset(parts), best.clause)


# ── say-back fidelity (M8): an S23-owned check, never a widening of S09 ──


def _clause_location_tokens(clause: str) -> set[str]:
    low = " " + " ".join(_PLACE_WORD_RE.findall(clause.casefold())) + " "
    tokens = {w for w in low.split() if w in _BLR_AREAS or w in _OTHER_CITIES}
    tokens |= {p for p in _BLR_AREA_PHRASES if " " + p + " " in low}
    return tokens


def sayback_heard(line: Any, facts: Any) -> bool:
    """The delivered bot line carried every said-back value (number-equal or
    the place word itself). Pure."""
    if not isinstance(line, str) or not line.strip() or not facts:
        return False
    spoken = phone_question_slots._normalise(line).casefold()
    claims = {(f, v) for f, v, _ in phone_warm_facts._number_claims(spoken)[0]}
    for kind, span in facts:
        low = span.casefold()
        if kind == LOCATION:
            tokens = _clause_location_tokens(low)
            if not tokens or not any(token in spoken for token in tokens):
                return False
        elif "immediate" in low:
            if "immediate" not in spoken:
                return False
        else:
            wanted = {(f, v) for f, v, _ in phone_warm_facts._number_claims(low)[0]}
            percent = re.findall(r"\d+(?:\.\d+)?", low) if re.search(r"%|percent", low) else []
            if wanted and not wanted <= claims:
                return False
            if percent and not all(number in spoken for number in percent):
                return False
            if not wanted and not percent:
                return False
    return True


@dataclass(frozen=True)
class SayBack:
    kind: str
    span: str


def sayback_mismatch(clause: Any, facts: Any, current_answer: Any = "") -> bool:
    """True when an acknowledgement clause states a value of a said-back kind
    that is neither the candidate's own earlier value nor in the answer just
    given ("60 days" when they said 30; "Whitefield" when they said
    Koramangala). Pure; only used while a say-back rider is armed."""
    if not isinstance(clause, str) or not clause.strip() or not facts:
        return False
    current = current_answer if isinstance(current_answer, str) else ""
    claims, _ = phone_warm_facts._number_claims(clause)
    for fact in facts:
        kind, span = getattr(fact, "kind", None), getattr(fact, "span", "")
        allowed = span + " " + current
        if kind in (NOTICE, EXPECTED_CTC):
            family = {"money"} if kind == EXPECTED_CTC else {"time_d", "time_y"}
            ok_pairs, _ = phone_warm_facts._number_claims(allowed)
            ok = {(f, v) for f, v, _ in ok_pairs} | {(f, raw) for f, _, raw in ok_pairs}
            for fam, value, raw in claims:
                if fam in family and (fam, value) not in ok and (fam, raw) not in ok:
                    return True
            if kind == EXPECTED_CTC and re.search(r"%|percent|per\s+cent", clause, re.I):
                said = set(re.findall(r"\d+(?:\.\d+)?", allowed))
                for number in re.findall(r"(\d+(?:\.\d+)?)\s*(?:%|percent|per\s+cent)", clause, re.I):
                    if number not in said:
                        return True
        elif kind == LOCATION:
            said = _clause_location_tokens(allowed)
            if _clause_location_tokens(clause) - said:
                return True
    return False


# ── the per-leg ledger ────────────────────────────────────────────────────


@dataclass
class _Entry:
    key: str
    kind: str
    extract: Extract
    exchange_id: int
    revision: int
    source_index: int
    contested: bool = False
    seq: int = 0


@dataclass(frozen=True)
class Coverage:
    status: str
    kind: str = ""
    span: str = ""
    missing: str = ""
    part_text: str = ""
    clause: str = ""


@dataclass
class EarlyAnswerLedger:
    """One per call leg; installed only when the flag is effective."""

    entries: dict = field(default_factory=dict)
    #: key -> (exchange id, Extract) for keys skipped by this leg
    skipped: dict = field(default_factory=dict)
    #: key -> missing part id, for the key the bot asks partly
    partial: dict = field(default_factory=dict)
    sayback: dict | None = None
    rearm: list = field(default_factory=list)
    #: (plan question key, spoken text) -> Objective | None, computed once per leg
    objectives: dict = field(default_factory=dict)
    #: observation order; queued (deferred) observations keep their place
    seq: int = 0
    deferred: list = field(default_factory=list)
    correction: tuple | None = None
    counters: dict = field(default_factory=dict)

    def objective(self, question: Any) -> Objective | None:
        cache_key = (getattr(question, "key", None), getattr(question, "spoken_text", None))
        if cache_key not in self.objectives:
            self.objectives[cache_key] = objective_of(question)
        return self.objectives[cache_key]

    def _count(self, name: str) -> None:
        self.counters[name] = self.counters.get(name, 0) + 1

    def defer(self, text: Any, *, plan: Any, answering_index: int, exchange_id: int,
              revision: int, skip_kinds: tuple = ()) -> None:
        """Queue an observation (its order is fixed now); ``drain`` runs it later."""
        self.seq += 1
        self.deferred.append((text, plan, answering_index, exchange_id, revision,
                              tuple(skip_kinds), self.seq))

    def drain(self) -> list[tuple[str, str, int]]:
        events: list[tuple[str, str, int]] = []
        queued, self.deferred = self.deferred, []
        for text, plan, answering_index, exchange_id, revision, skip_kinds, seq in queued:
            events += self.observe(text, plan=plan, answering_index=answering_index,
                                   exchange_id=exchange_id, revision=revision,
                                   skip_kinds=skip_kinds, seq=seq)
        return events

    def observe(self, text: Any, *, plan: Any, answering_index: int, exchange_id: int,
                revision: int, kinds: tuple | None = None, skip_kinds: tuple = (),
                seq: int | None = None) -> list[tuple[str, str, int]]:
        """Read one candidate turn; returns content-free (category, kind, plan index) events.

        ``kinds`` limits the read to those kinds (the synchronous part);
        ``skip_kinds`` leaves out kinds already read synchronously. Within one
        exchange, an older observation never overwrites a newer one.
        """
        if seq is None:
            self.seq += 1
            seq = self.seq
        events: list[tuple[str, str, int]] = []
        if not isinstance(text, str) or not text.strip():
            return events
        questions = list(getattr(plan, "questions", None) or [])
        for index, question in enumerate(questions):
            objective = self.objective(question)
            if objective is None:
                continue
            if (kinds is not None and objective.kind not in kinds) or objective.kind in skip_kinds:
                continue
            key = getattr(question, "key", None)
            if key in self.skipped:
                self._observe_correction(key, objective, text, events, index)
                continue
            if index <= answering_index:
                continue
            got = extract(objective.kind, text, city=objective.city)
            if got is None:
                continue
            previous = self.entries.get(key)
            if previous is not None and previous.exchange_id == exchange_id and previous.seq > seq:
                continue  # a newer read of this exchange already decided
            if got.decision != "map":
                events.append(("observed_ask", objective.kind, index))
                if got.category in _NEUTRAL[objective.kind]:
                    continue  # a mention of something else never contests a value
                if previous is not None and previous.exchange_id != exchange_id and not previous.contested:
                    previous.contested = True
                    events.append(("contested", objective.kind, index))
                elif previous is not None and previous.exchange_id == exchange_id:
                    # The same exchange re-read with more words: latest wins.
                    previous.contested = True
                    previous.seq = seq
                continue
            events.append(("observed_map", objective.kind, index))
            if previous is None or previous.exchange_id == exchange_id:
                self.entries[key] = _Entry(key, objective.kind, got, exchange_id, revision,
                                           answering_index, seq=seq)
                continue
            if previous.extract.value == got.value:
                continue
            if _CORRECTION_CUE_RE.search(phone_question_slots._normalise(text)):
                self.entries[key] = _Entry(key, objective.kind, got, exchange_id, revision,
                                           answering_index, seq=seq)
                events.append(("replaced_by_correction", objective.kind, index))
            else:
                previous.contested = True
                events.append(("contested", objective.kind, index))
        return events

    def _observe_correction(self, key, objective, text, events, index) -> None:
        exchange_id, before = self.skipped[key]
        got = extract(objective.kind, text, city=objective.city)
        if got is None or got.decision != "map" or got.value == before.value:
            return
        self.skipped[key] = (exchange_id, got)
        self.correction = (LABEL[objective.kind], got.span)
        events.append(("corrected_after_skip", objective.kind, index))
        self._count("corrected_after_skip")

    def coverage(self, question: Any, *, exchange_id: int | None = None) -> Coverage:
        objective = self.objective(question)
        if objective is None:
            return Coverage(UNSUPPORTED)
        key = getattr(question, "key", None)
        entry = self.entries.get(key)
        if entry is None or entry.contested or entry.extract.decision != "map":
            return Coverage(NONE, objective.kind)
        got = entry.extract
        if objective.kind == NOTICE:
            return Coverage(FULL, objective.kind, got.span, clause=got.clause)
        if objective.kind == EXPECTED_CTC:
            if "stance" in got.parts:
                return Coverage(FULL, objective.kind, got.span, clause=got.clause)
            return Coverage(PARTIAL, objective.kind, got.span, "q7.stance",
                            objective.part_text("stance"), got.clause)
        if got.category == "local_area":
            return Coverage(FULL, objective.kind, got.span, clause=got.clause)
        if got.category == "local_city":
            return Coverage(PARTIAL, objective.kind, got.span, "q9.area", objective.part_text("area"),
                            got.clause)
        if got.category == "away_city":
            if "relocation" in got.parts:
                return Coverage(FULL, objective.kind, got.span, clause=got.clause)
            return Coverage(PARTIAL, objective.kind, got.span, "q9.relocation",
                            objective.part_text("relocation"), got.clause)
        return Coverage(NONE, objective.kind)

    def vetoes_inherited(self, question: Any, text: Any) -> bool:
        """M7/D5: S23 narrows the inherited same-turn skip only by a real refusal."""
        objective = self.objective(question)
        if objective is None:
            return False
        got = extract(objective.kind, text, city=objective.city)
        if got is None or got.decision == "map":
            return False
        return got.category not in _NEUTRAL[objective.kind] and got.category not in {
            "money_no_slot_marker", "relocation_stance"}

    def note_skipped(self, question: Any, exchange_id: int) -> None:
        key = getattr(question, "key", None)
        entry = self.entries.get(key)
        if entry is not None:
            self.skipped[key] = (exchange_id, entry.extract)

    def arm_sayback(self, facts: list, exchange_id: int) -> None:
        self.sayback = {"facts": list(facts), "exchange_id": exchange_id}

    def on_new_turn(self, exchange_id: int, *, prior_first_audio: bool,
                    delivered_line: Any = None) -> str | None:
        """At each candidate turn: settle the previous say-back reply.

        Played only when that reply reached audio AND the line actually
        carried the candidate's value (a recovery fallback or a cut line that
        never said it does not count). Otherwise the facts are re-armed once
        for the next plain reply. A further final of the SAME exchange keeps
        its own reply instead. Returns "sayback_played" / "sayback_unheard".
        """
        armed = self.sayback
        self.rearm = []
        if armed is None or armed["exchange_id"] == exchange_id:
            return None
        self.sayback = None
        if prior_first_audio and sayback_heard(delivered_line, armed["facts"]):
            return "sayback_played"
        self.rearm = list(armed["facts"])
        return "sayback_unheard"

    def take_rearm(self) -> list:
        facts, self.rearm = self.rearm, []
        return facts

    def take_correction(self) -> tuple[str, str] | None:
        correction, self.correction = self.correction, None
        return correction

    def arm_partial(self, question: Any, coverage: Coverage) -> None:
        self.partial = {getattr(question, "key", None): coverage}

    def partial_for(self, question: Any) -> Coverage | None:
        return self.partial.get(getattr(question, "key", None))

    def partial_ask_delivered(self, question: Any, prompt: Any) -> bool:
        """The delivered line asked the armed missing part (S13's own anchors)."""
        armed = self.partial_for(question)
        if armed is None or not armed.missing:
            return False
        anchors = phone_question_slots.ASKED_ANCHORS.get(armed.missing, ())
        asked = phone_question_slots._question_clause(prompt)
        return bool(asked) and any(anchor in asked for anchor in anchors)

    def partial_answered(self, question: Any, text: Any) -> bool:
        """The turn's OWN words answer the armed missing part (strict)."""
        armed = self.partial_for(question)
        if armed is None or not isinstance(text, str):
            return False
        clean = phone_question_slots._normalise(text)
        # A leading yes / no answers the one binary part the line asked
        # ("Yeah, obviously." to "would you be willing to relocate?").
        lead = bool(phone_question_slots._AFFIRM_RE.match(clean) or phone_question_slots._NEGATE_RE.match(clean))
        if armed.missing == "q7.stance":
            return (bool(_STANCE_RE.search(clean)) or lead) and not _hypothetical(clean)
        if armed.missing == "q9.relocation":
            return bool(_RELOCATE_YES_RE.search(clean) or _RELOCATE_NO_RE.search(clean) or lead)
        if armed.missing == "q9.area":
            low = " " + " ".join(_PLACE_WORD_RE.findall(clean.casefold())) + " "
            return any(" " + w + " " in low for w in _BLR_AREAS) or any(
                " " + p + " " in low for p in _BLR_AREA_PHRASES)
        return False

    def fragments_for(self, question: Any) -> list[str]:
        armed = self.partial_for(question)
        return [armed.clause] if armed is not None and armed.clause else []

    def known_note(self, question: Any) -> str:
        armed = self.partial_for(question)
        if armed is None:
            return ""
        return KNOWN_NOTE.format(facts=facts_text([(armed.kind, armed.span)]), part=armed.part_text)

    def clear_partial(self) -> None:
        self.partial = {}


def values_text(facts: list) -> str:
    """The value words the say-back must carry: the place, or the number with its unit."""
    out = []
    for kind, span in facts:
        value = _span(span)
        if kind == LOCATION:
            tokens = sorted(_clause_location_tokens(value), key=len, reverse=True)
            if tokens:
                low = value.casefold()
                start = low.find(tokens[0])
                value = value[start:start + len(tokens[0])] if start >= 0 else tokens[0]
        out.append('"' + value + '"')
    return " and ".join(out)


def facts_text(facts: list) -> str:
    """'their notice period: "30 days"; where they live: "staying in Koramangala"'."""
    out = []
    for kind, span in facts:
        out.append(LABEL.get(kind, "a detail") + ': "' + _span(span) + '"')
    return "; ".join(out)


def sayback_facts(facts: list) -> tuple[SayBack, ...]:
    return tuple(SayBack(kind, span) for kind, span in facts)
