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
read (the scorer reads every answer from the transcript itself, and the
carried-answer credit skips every ``:coverage:`` row). No carried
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
#: Review int4c M2 (N4): a repeat request (S06) or an essential repair (S07)
#: after the partial ask, when the bot's own delivered partial ask cannot be
#: replayed. Facts for the model only (it words the ask); followed by the
#: authorized question for reference and KNOWN_NOTE.
PARTIAL_REPEAT_LEAD = (
    "The candidate asked you to repeat your question or checked that you are there; they "
    "have not answered it yet. Say a very short lead, then ask ONE short question about only "
    "the remaining part of the authorized question below, in your own words, and wait. Do not "
    "thank them, do not react as if they answered, and do not ask about anything else. The "
    "full authorized question, for reference only: "
)
PARTIAL_REPAIR_LEAD = (
    "The candidate's reply did not answer the remaining part of the authorized question "
    "below; it may have been unrelated or the line may have garbled it. Without commenting on "
    "or judging what they said, ask ONE short question about only that remaining part, in "
    "your own words, and wait. The full authorized question, for reference only: "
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

#: Review MF8: a dispute of what was said back (facts only; the model words it).
DISPUTE_ASK_LEAD = (
    "The candidate says a detail you said back is not right ({facts}). Acknowledge that "
    "briefly in your own words and ask them, in a few words, what the correct detail is. Ask "
    "nothing else in this reply and do not move on yet."
)
DISPUTE_VALUE_LEAD = (
    "The candidate has just corrected a detail you said back ({facts}); the correct detail is "
    "in their last words. Acknowledge the correction in a few words, saying back their new "
    "detail in their own words, and add nothing they did not say. "
)
DISPUTE_FOLLOWUP_LEAD = (
    "The candidate has just given the correct detail you asked for ({facts} was not right). "
    "Acknowledge it in a few words, saying it back in their own words, and add nothing they "
    "did not say. "
)
DISPUTE_ASK_AGAIN = (
    "Then ask one clear question that reaches this authorized objective in your own words: "
)
#: The generation control while a dispute is held (the cursor does not move).
DISPUTE_CONTROL = (
    "The candidate corrected a detail you said back. Acknowledge it warmly and briefly. Do "
    "not advance to a new topic and do not invent any detail."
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
    #: part id -> S13's description of that part (`PART_LABEL`, filled from
    #: the plan question): facts for the model, never spoken copy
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
    # The remaining part is described with S13's ONE missing-part table
    # (`phone_question_slots.PART_LABEL`, placeholders from this plan question
    # only): a description for the model, never a sentence the bot speaks.
    if kind == EXPECTED_CTC:
        stance = phone_question_slots.part_label(resolved, "q7.stance")
        if _Q7_PART_RE.search(clean) is None or not stance:
            return None
        return Objective(kind, spec.spec_id, None, (("stance", stance),))
    if kind == LOCATION:
        parts = _Q9_PARTS_RE.search(clean)
        city = " ".join((match.groupdict().get("city") or "").casefold().split())
        area = phone_question_slots.part_label(resolved, "q9.area")
        relocation = phone_question_slots.part_label(resolved, "q9.relocation")
        if parts is None or not city or not area or not relocation:
            return None
        return Objective(kind, spec.spec_id, city, (("area", area), ("relocation", relocation)))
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
#: Notice already served, finished, remaining, "back", or being served now
#: (review MF5): never a notice period.
_SERVED_RE = re.compile(
    r"\b(?:back|served|serving|over|ended|finished|completed|relieved|resign\w*|free\s+for|already|left|"
    r"remaining|last\s+working\s+day|lwd|more\s+days|done|on\s+notice|to\s+go|pending|"
    r"put\s+(?:down\s+|in\s+)?(?:my\s+)?papers|papers\s+(?:down|in))\b", re.I)
#: Review MF1 / N2: a qualifier anywhere in the turn leaves the notice value open.
_NOTICE_QUALIFIER_RE = re.compile(
    r"\b(?:around|about|approx\w*|nearly|roughly|or\s+so|extend\w*|buy\s*-?\s*out|negotiab\w*|"
    r"reduc\w*|early\s+release|max|maximum|at\s+(?:the\s+)?most|at\s+least|minimum|tops|up\s+to|"
    r"officially|on\s+paper|policy|probation|discuss|check\s+with|confirm\w*)\b|"
    r"\blike\s+(?=\d|a\s+month|(?:one|two|three|four|five|six|fifteen|twenty|thirty|forty|forty|"
    r"forty-five|sixty|ninety)\b)", re.I)
#: Review MF5: joining after an event (not a duration) is not a notice value.
_JOIN_EVENT_RE = re.compile(
    r"\b(?:join|joining|start|starting)\b[^.;?]{0,40}?\b(?:after|once|when|post|following|from)\b"
    r"(?!\s+(?:\d|a\s+(?:week|month|day)|an?\s+|(?:one|two|three|four|five|six|seven|eight|nine|ten|"
    r"fifteen|twenty|thirty|forty|forty-five|sixty|ninety)\b|next\b|tomorrow\b|today\b|now\b))", re.I)
#: Joining in N days FOR something else (a training, an interview).
_JOIN_SCOPE_RE = re.compile(
    r"\bjoin\w*\b[^.;?]{0,30}?\bfor\s+(?:the\s+|a\s+|an\s+)?(?:training|interview|call|meeting|session|"
    r"round|assessment|test|discussion)\b", re.I)
_HINDI_UNIT_RE = re.compile(r"\b(?:din|mahine|mahina|hafte|hafta)\b", re.I)
_NEG_RE = re.compile(
    r"\b(?:not|never|no|nope|don'?t|doesn'?t|didn'?t|isn'?t|aren'?t|wasn'?t|haven'?t|hasn'?t|"
    r"can'?t|cannot|won'?t|wouldn'?t|couldn'?t|shouldn'?t|unable|nahi|nahin|difficult|hard\s+to|"
    r"impossible)\b|n't\b", re.I)
_HEDGE_RE = re.compile(
    r"\b(?:maybe|may\s+be|i\s+think|i\s+guess|not\s+sure|can'?t\s+say|probably|approximately|"
    r"perhaps|possibly|might|i\s+believe|roughly|tentative\w*|not\s+confirmed|let\s+me\s+check|"
    r"i'?ll\s+check|depends|depending|provided|discuss\w*|check\s+with|consult\w*|think\s+about|"
    r"let\s+me\s+think)\b", re.I)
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
    r"\band\s+(?=(?:i|i'm|i'?ve|my|we|we're)\b)|"
    r",\s*(?=(?:it'?s|it\s+is|that'?s|that\s+is|which|now)\b)|"
    r"\s+so\s+(?=(?:the\s+)?(?:office|commute|travel\w*|distance|location|reaching)\b)", re.I)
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
#: Review: pay that varies over time or is monthly / variable is not one expected CTC.
_PAY_SENTENCE_RE = re.compile(
    r"\b(?:incentives?|variable|bonus|commission|in\s*-?\s*hand|take\s*-?\s*home|monthly|per\s+month|"
    r"a\s+month)\b", re.I)
_PAY_TIME_RE = re.compile(
    r"\b(?:first|second|third|1st|2nd|3rd)\s+year\b|\bnext\s+year\b|\bfrom\s+next\b|"
    r"\bafter\s+(?:a|one|the\s+first)\s+year\b|\bafter\s+(?:probation|confirmation)\b", re.I)
#: A number with a unit or a counted noun after it is not a bare number.
_UNIT_AFTER_RE = re.compile(
    r"\s*(?:%|percent|per\s+cent|lpa|l\.p\.a|lakhs?|lacs?|lakh|crores?|cr\b|k\b|thousand|years?|yrs?|"
    r"months?|days?|weeks?|hours?|hrs?|minutes?|mins?|calls?|members?|people|times?|x\b|am\b|pm\b|"
    r"st\b|nd\b|rd\b|th\b|plus\b|\+)", re.I)
_DIGITS_RE = re.compile(r"(?<![\w.])\d+(?:\.\d+)?\b")
#: Corrections and changes AFTER a mapped value in the same turn (review
#: MF1 / MF4): a cue followed by a value of the same kind, or a later past
#: marker or move for a place, means ask.
_LATE_CUE_RE = re.compile(
    r"\b(?:actually|sorry|correction|i\s+mean|i\s+meant|my\s+mistake|or\s+rather|rather|wait|"
    r"make\s+(?:that|it)|not\s+\w+\s+but|no\s+no)\b|(?:^|[.,;!?])\s*no\s*(?=[.,;!?]|$)", re.I)
_LOC_LATE_RE = re.compile(
    r"\b(?:used\s+to|was\s+(?:living|staying)|were\s+(?:living|staying)|old\s+(?:place|house|home|"
    r"address)|previously|not\s+anymore|no\s+longer|moved|shifted|relocated|shifting|moving|"
    r"going\s+back|go\s+back|leaving|returning)\b", re.I)
_LOC_VALUE_WORD_RE = re.compile(
    r"\b(?:liv\w*|stay\w*|resid\w*|based|moved|shifted|relocated|place|house|home|area)\b", re.I)
#: A later notice change with no new number still opens the value (review MF2).
_NOTICE_CHANGE_RE = re.compile(
    r"\b(?:extend\w*|reduc\w*|buy\s*-?\s*out|serving|resign\w*|relieve\w*|release\w*|on\s+notice|"
    r"papers)\b", re.I)
_NOTICE_CONTEXT_RE = re.compile(
    r"\b(?:need|needs|take|takes|require\w*|join\w*|start\w*|notice|wrap\w*|serve|relieve\w*|"
    r"release\w*|before|after|immediate\w*)\b", re.I)
_NUMBER_ANY_RE = re.compile(
    r"\b(?:\d+(?:\.\d+)?|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|"
    r"thirty|forty|fifty|sixty|ninety)\b", re.I)
_STANCE_NEG_RE = re.compile(
    r"\b(?:not|non|never|no|isn'?t|can'?t|cannot|won'?t)\b[^.]{0,20}?\b(?:negotiab\w*|negotiat\w*|"
    r"flexib\w*)|\bnon-?\s?negotiable\b|\b(?:fixed|firm)\s+on\b", re.I)

# Location.
_BLR_AREAS = frozenset((
    "koramangala hsr whitefield indiranagar btm jayanagar marathahalli hebbal yelahanka banashankari "
    "rajajinagar malleshwaram malleswaram bellandur sarjapur hennur bannerghatta basavanagudi "
    "vijayanagar kengeri yeshwanthpur yeshwantpur ulsoor domlur madiwala madivala banaswadi "
    "mahadevapura nagawara kammanahalli bommanahalli hoodi peenya jalahalli majestic magadi "
    "uttarahalli kanakapura bommasandra chandapura attibele varthur kadugodi devanahalli "
    "thanisandra horamavu ramamurthy jakkur vidyaranyapura nagarbhavi basaveshwaranagar hulimavu "
    "arekere begur kudlu haralur brookefield belandur"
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
#: Review MF4: a temporary residence anywhere in the turn is not where they live.
_TEMPORAL_RE = re.compile(
    r"\b(?:till|until|untill|for\s+now|for\s+the\s+time\s+being|month\s+end|end\s+of\s+(?:this|the)\s+"
    r"month|for\s+(?:a\s+)?(?:few|couple\s+of|some)\s+(?:days|weeks|months)|for\s+some\s+time|"
    r"for\s+a\s+while|temporar\w*|pg|paying\s+guest|hostel|guest\s+house)\b", re.I)
#: Review N3: "near X, 20 km away" is not an area answer.
_DISTANCE_RE = re.compile(
    r"\b\d+\s*(?:km|kms|kilomet\w*|minutes?|mins?|hours?|hrs?)\b|\b(?:one|two|three|four|five|ten|"
    r"fifteen|twenty|thirty|forty|fifty)\s+(?:km|kms|kilomet\w*|minutes?|mins?|hours?)\b|"
    r"\bfar\s+from\b|\baway\b", re.I)
#: Review MF10: "<city> road" (and friends) is a locality, never the city.
_LOCALITY_SUFFIX = frozenset((
    "road rd highway layout nagar circle cross main colony street stage phase block sector extension "
    "junction gate bypass side area camp outskirts"
).split())
#: Review N1: "day shift(s)" is the work schedule, never a move.
_WORKSHIFT_RE = re.compile(
    r"\b(?:day|night|rotational|rotating|general|morning|evening|late|early|fixed|weekend|split|"
    r"double|us|uk)\s+shifts?\b", re.I)
_NO_ISSUE_RE = re.compile(
    r"\b(?:no\s+issues?|no\s+problems?|not\s+(?:a|an|any)\s+(?:problem|issue)|no\s+worries)\b", re.I)
#: Alias groups a say-back may use for the same place (review MF6).
_PLACE_ALIASES = (
    frozenset({"bangalore", "bengaluru", "blr", "bengalooru"}), frozenset({"mumbai", "bombay"}),
    frozenset({"gurgaon", "gurugram"}), frozenset({"mysore", "mysuru"}), frozenset({"kolkata", "calcutta"}),
    frozenset({"kochi", "cochin"}), frozenset({"mangalore", "mangaluru"}),
    frozenset({"vizag", "visakhapatnam"}),
)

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


def _clauses(text: str) -> list[tuple[str, str, bool, int]]:
    """(clause, its sentence, the sentence is a question, end offset of the
    clause in ``text``)."""
    out = []
    for m in _SENTENCE_RE.finditer(text):
        sentence = m.group(0).strip()
        if not sentence:
            continue
        question = sentence.endswith("?") or bool(_INTERROGATIVE_RE.match(sentence))
        body = sentence.rstrip(".?!;")
        base = m.start() + (len(m.group(0)) - len(m.group(0).lstrip()))
        cursor = 0
        for clause in _CLAUSE_SPLIT_RE.split(body):
            if clause and clause.strip(" ,"):
                piece = clause.strip(" ,")
                at = body.find(piece, cursor)
                at = cursor if at < 0 else at
                cursor = at + len(piece)
                out.append((piece, sentence, question, base + cursor))
    return out


_WORD_VALUE = {
    "a": 1, "an": 1, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7,
    "eight": 8, "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14,
    "fifteen": 15, "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19, "twenty": 20,
    "thirty": 30, "forty": 40, "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90,
}
_DUR_UNIT_RE = re.compile(r"^(?P<n>.*?)\s*(?:\+\s*)?(?P<u>day|week|month|din|mahin|haft)\w*$", re.I)


def _num_value(text: str) -> float | None:
    low = " ".join(text.casefold().replace("-", " ").split())
    if re.fullmatch(r"\d+(?:\.\d+)?", low):
        return float(low)
    half = 0.5 if low.endswith("and a half") else 0.0
    low = low[:-len("and a half")].strip() if half else low
    total = 0.0
    for word in low.split():
        if word == "hundred":
            total = max(total, 1.0) * 100
        elif word in _WORD_VALUE:
            total += _WORD_VALUE[word]
        else:
            return None
    return total + half if low else None


def _durations(text: str) -> list[float]:
    """Every duration in ``text``, in days (a month is 30, a week 7)."""
    out = []
    for m in _DUR_RE.finditer(text):
        raw = (m.group("v") or m.group("h") or "").strip()
        parts = _DUR_UNIT_RE.match(raw)
        if parts is None:
            continue
        value = _num_value(parts.group("n"))
        if value is None:
            continue
        unit = parts.group("u").casefold()
        factor = 30 if unit in ("month", "mahin") else (7 if unit in ("week", "haft") else 1)
        out.append(round(value * factor, 3))
    return out


def _bare_number(text: str) -> bool:
    """A digit-number with no unit after it and outside every value phrase."""
    covered = [m.span() for regex in (_MONEY_RE, _MONEY_ANY_RE, _HIKE_RE, _DUR_RE)
               for m in regex.finditer(text)]
    for m in _DIGITS_RE.finditer(text):
        if any(start <= m.start() < end for start, end in covered):
            continue
        if _UNIT_AFTER_RE.match(text, m.end()):
            continue
        return True
    return False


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
    if len({round(day, 1) for day in _durations(sentence)} or {d.casefold() for d in durations}) > 1:
        return Extract("ask", "two_values")
    if notice and durations:
        span = _span(durations[0])
        return Extract("map", "notice_duration", span, _days_value(span), clause=clause)
    if joined:
        span = _span(joined.group("v"))
        return Extract("map", "join_duration", span, _days_value(span), clause=clause)
    return Extract("ask", "topic_no_value")


def _days_value(span: str) -> str:
    """Comparable notice value: the duration in days ("30 days" == "one month")."""
    days = _durations(span)
    return "d:%g" % days[0] if days else span.casefold()


def _notice_turn_veto(best: Extract, split: str, after: str, sentence: str = "") -> str | None:
    """Review MF1 / MF5 / N2: turn-level reasons a notice map must ask.

    Qualifiers are read from the value's own clause to its sentence end (a pay "negotiable"
    elsewhere in the turn is about pay); a notice-only change word anywhere."""
    days = _durations(split)
    if best.category == "immediate":
        if days:
            return "duration_with_immediate"
    else:
        own = _durations(best.span)
        if not own or any(abs(day - own[0]) > 0.01 for day in days):
            return "two_values_in_turn"
    at = sentence.find(best.clause) if best.clause and sentence else -1
    own_tail = sentence[at:] if at >= 0 else (best.clause or sentence or split)
    if _NOTICE_QUALIFIER_RE.search(own_tail) or _NOTICE_CHANGE_RE.search(split):
        return "qualified"
    if _SERVED_RE.search(own_tail):
        return "served_or_remaining"
    if _JOIN_EVENT_RE.search(split) or _JOIN_SCOPE_RE.search(split):
        return "join_after_event"
    if _HINDI_UNIT_RE.search(split) or _HINDI_NUM_UNIT_RE.search(split):
        return "hindi_number_word"
    cue = _LATE_CUE_RE.search(after)
    if cue is not None and (_NUMBER_ANY_RE.search(after, cue.end()) or _durations(after[cue.end():])
                            or re.search(r"immediate|notice|join", after[cue.end():], re.I)):
        return "corrected_in_turn"
    if _bare_number(split) and re.search(r"\b\d+(?:\.\d+)?\s*(?:max|maximum|tops)\b", split, re.I):
        return "qualified"
    return None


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


def _expected_turn_veto(best: Extract, sentence: str, split: str, after: str) -> str | None:
    """Review: turn-level reasons an expected-CTC map must ask."""
    if _PAY_SENTENCE_RE.search(sentence):
        return "monthly_or_variable"
    if _PAY_TIME_RE.search(split):
        return "pay_over_time"
    if _bare_number(split):
        return "bare_number_in_turn"
    cue = _LATE_CUE_RE.search(after)
    if cue is not None and _NUMBER_ANY_RE.search(after, cue.end()):
        return "corrected_in_turn"
    return None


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
            return 1 <= float(value) <= 100
        except ValueError:
            return False
    pairs, _ = phone_warm_facts._number_claims(low)
    values = [value for family, value, _ in pairs if family == "money"]
    if not values:
        return False
    if len(values) >= 2 and min(values) > 0 and max(values) / min(values) > 3:
        return False
    # Review: 60 LPA for this role family is an STT slip or a misheard number.
    return all(0.5 <= v <= 30 for v in values)


def _place_class(place: str, city: str | None) -> tuple[str, str] | None:
    """("local_area"|"local_city"|"away_city", token) or None (unknown)."""
    low = " " + " ".join(_PLACE_WORD_RE.findall(place.casefold())) + " "
    words = low.split()
    city_tokens = set((city or "").split())
    bangalore = bool(city_tokens & _BANGALORE)
    if len(words) > 1 and words[1] in _LOCALITY_SUFFIX and (
            words[0] in _OTHER_CITIES or words[0] in city_tokens):
        return None  # review MF10: "Mysore road" is a locality, never the city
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
            # "I shifted to Bangalore": already moved (neutral). Review MF3: a
            # move to a NAMED area or another city is a real change of place.
            moved = _PAST_MOVE_PLACE_RE.search(clause)
            found = _place_class(moved.group("place"), city) if moved is not None else None
            if found is not None and found[0] in ("local_area", "away_city"):
                return Extract("ask", "past_move_place",
                               value=found[0].split("_")[0] + ":" + found[1])
            return Extract("ask", "past_move")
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
    if category == "local_city":
        # Review: "Pune Camp area" / "Bangalore outskirts" says more than the
        # city: never a city-only answer (the area part may already be given).
        rest = " ".join(_PLACE_WORD_RE.findall(place.casefold())).split()
        tail = rest[len((city or token).split()):] if rest[:1] != [token] else rest[1:]
        if any(w not in {"only", "itself", "city", "currently", "right", "now", "and", "but", "so",
                         "with", "my", "family", "since", "last", "year", "years", "the"} for w in tail[:3]):
            return Extract("ask", "city_with_more_detail")
    found_match = reside or im_in
    whole = clause[found_match.start():found_match.end()].split(",")[0]
    cut = whole.casefold().find(token) if token else -1
    if cut >= 0:
        whole = clause[found_match.start():].split(",")[0]
    end = cut + len(token)
    if cut >= 0:
        # Never cut inside a place phrase ("BTM Layout 2nd stage").
        more = _PLACE_TAIL_RE.match(whole, end)
        end = more.end() if more is not None else end
    span = _span(whole[:end] if cut >= 0 else whole)
    return Extract("map", category, span, category.split("_")[0] + ":" + token, clause=clause)


_PAST_MOVE_PLACE_RE = re.compile(
    r"\b(?:shifted|moved|relocated|came)\s+(?:to|in|into)\s+(?:the\s+)?(?P<place>[a-z][a-z .'-]{1,40})", re.I)
_PLACE_TAIL_RE = re.compile(
    r"(?:\s+(?:road|layout|nagar|main|cross|stage|phase|block|sector|extension|colony|circle))+"
    r"(?:\s+(?:\d+(?:st|nd|rd|th)?|one|two|three|four|five|i{1,3}))?", re.I)


def _location_turn_veto(best: Extract, maps: list, best_sentence: str, clauses: tuple,
                        split: str, after: str, city: str | None) -> str | None:
    """Review MF4 / MF10 / N3: turn-level reasons a place map must ask."""
    if _TEMPORAL_RE.search(split):
        return "temporary_residence"
    if _DISTANCE_RE.search(best_sentence):
        return "near_with_distance"
    city_tokens = set((city or "").split())
    bangalore = bool(city_tokens & _BANGALORE)
    plan_aliases = set(city_tokens) | (set(_BANGALORE) if bangalore else set())
    statement_areas: set[str] = set()
    sentence_areas = _clause_location_tokens(best_sentence) - plan_aliases - set(_OTHER_CITIES)
    if len(_dedupe_places(sentence_areas)) > 1:
        return "two_places"
    for clause, sentence, question, _end in clauses:
        if question:
            continue
        low = clause.casefold()
        tokens = _clause_location_tokens(low) - plan_aliases
        if not tokens:
            continue
        if bangalore:
            statement_areas |= {t for t in tokens if t not in _OTHER_CITIES}
        others = {t for t in tokens if t in _OTHER_CITIES}
        if not others:
            continue
        if _ORIGIN_RE.search(clause) or _PAST_RE.search(clause) or _THIRD_RE.search(
                _WITH_FAMILY_RE.sub(" ", clause)):
            continue
        own = best.value.split(":", 1)[-1]
        if best.category in ("local_area", "local_city") or others - {own}:
            return "other_city_in_turn"
    if best.category == "local_city" and statement_areas:
        return "city_with_area"
    if best.category == "away_city" and "relocation" not in best.parts and re.search(
            r"relocat\w*|\bshift(?:ing)?\b|\bmov(?:e|ing)\b", split, re.I):
        return "relocation_unclear"
    if best.category == "away_city":
        # "...and I'm fine moving to Bangalore" is the relocation answer itself.
        after = _RELOCATE_YES_RE.sub(" ", _RELOCATE_NO_RE.sub(" ", after))
    if _LOC_LATE_RE.search(after):
        return "changed_in_turn"
    cue = _LATE_CUE_RE.search(after)
    if cue is not None:
        rest = after[cue.end():]
        if _clause_location_tokens(rest) or _LOC_VALUE_WORD_RE.search(rest):
            return "corrected_in_turn"
    return None


def _dedupe_places(tokens: set) -> set:
    """Area phrases subsume their own words ("hsr layout" and "hsr")."""
    return {t for t in tokens if not any(t != other and t in other.split() for other in tokens)}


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
def _prepare(text: str) -> tuple[str, tuple, bool, str]:
    """(normalised text, clauses, has non-Latin letters, the clause text):
    once per turn text. "day shift(s)" is the schedule, never a move, and "no
    issues" / "not a problem" is a yes, never a negation (review N1)."""
    clean = phone_question_slots._normalise(text)
    if not clean:
        return "", (), False, ""
    non_latin = not clean.isascii() and any(
        ch.isalpha() for ch in _NON_ASCII_RE.findall(clean))
    split = _FILLERS_RE.sub(_filler, clean)
    split = _NO_ISSUE_RE.sub("fine", _WORKSHIFT_RE.sub("workslot", split))
    return clean, tuple(_clauses(split)), non_latin, split


def extract(kind: str, text: Any, *, city: str | None = None) -> Extract | None:
    """The strongest strict decision for ``kind`` over one candidate turn.

    None: the topic is not mentioned. ``ask``: mentioned, but not safe to map.
    ``map``: a strict value with the candidate's own words as ``span``. Any
    refusal of the same kind in the same turn (other than a neutral mention of
    something else), two different values, or local plus away, means ask.
    """
    if kind not in _PREFILTER or not isinstance(text, str):
        return None
    clean, clauses, non_latin, split = _prepare(text)
    if not clean or _PREFILTER[kind].search(clean) is None:
        return None
    if non_latin:
        return Extract("ask", "non_latin_script")
    maps: list[Extract] = []
    #: id(map) -> (end offset of its clause in ``split``, its sentence)
    where: dict[int, tuple[int, str]] = {}
    asks: list[Extract] = []
    relocation: list[str] = []
    topic = _CLAUSE_TOPIC[kind]
    for clause, sentence, question, end in clauses:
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
            where[id(result)] = (end, sentence)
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
        best = next((m for m in maps if m.category == "local_area"), maps[-1])
        vetoes = [a for a in asks if a.category not in _NEUTRAL[kind] and not (
            a.category == "relocation_stance" and "away_city" in categories) and not (
            a.category == "past_move_place" and a.value == best.value)]
        if vetoes:
            return Extract("ask", "refused_in_turn:" + vetoes[0].category)
        parts = set()
        if best.category == "away_city" and relocation and len(set(relocation)) == 1:
            parts.add("relocation")
        elif best.category == "away_city" and len(set(relocation)) > 1:
            return Extract("ask", "contradictory")
        end, sentence = where[id(best)]
        best = Extract("map", best.category, best.span, best.value, frozenset(parts), best.clause)
        veto = _location_turn_veto(best, maps, sentence, clauses, split, split[end:], city)
        return Extract("ask", "turn:" + veto) if veto else best
    if len({m.value for m in maps}) > 1:
        return Extract("ask", "contradictory")
    vetoes = [a for a in asks if a.category not in _NEUTRAL[kind]]
    if vetoes:
        return Extract("ask", "refused_in_turn:" + vetoes[0].category)
    best = maps[-1]
    end, sentence = where[id(best)]
    veto = (_notice_turn_veto(best, split, split[end:], sentence) if kind == NOTICE
            else _expected_turn_veto(best, sentence, split, split[end:]))
    if veto:
        return Extract("ask", "turn:" + veto)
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


def _allowed_places(said: set) -> set:
    """The place words a say-back may use: the candidate's own, their aliases,
    and, for a local answer, the plan city itself (review MF6). Area names
    are recognised for Bangalore plans only, so an area means Bangalore."""
    allowed = set(said)
    for group in _PLACE_ALIASES:
        if allowed & group:
            allowed |= group
    if said & (_BLR_AREAS | set(_BLR_AREA_PHRASES)):
        allowed |= _BANGALORE
    return allowed


def _notice_days_ok(spoken_days: list, own_days: list) -> bool:
    return all(any(abs(day - own) < 0.01 for own in own_days) for day in spoken_days)


def sayback_heard(line: Any, facts: Any) -> bool:
    """The delivered bot line carried every said-back value (the place word,
    an equal duration in any unit, or the number). Pure."""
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
        elif kind == NOTICE:
            own, said = _durations(low), _durations(spoken)
            if not own or not any(abs(day - own[0]) < 0.01 for day in said):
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


#: A sentence about the role, the office or the company states a role fact,
#: never the candidate's own value (review MF7): S23 never judges it.
_ROLE_FACT_RE = re.compile(
    r"\b(?:office|offices|branch|centre|center|campus|company|role|job|team|shift|shifts|facility|"
    r"located|location|site|headquarters|hq|we|we're|our|us|interview|training)\b", re.I)
_YOU_RE = re.compile(r"\b(?:you|you're|youre|your|you've|you'd|you'll|yours)\b", re.I)


def sayback_mismatch(clause: Any, facts: Any, current_answer: Any = "") -> bool:
    """True when an acknowledgement clause states a value of a said-back kind
    that is neither the candidate's own earlier value nor in the answer just
    given ("60 days" when they said 30; "Whitefield" when they said
    Koramangala). A clause about the role or the office is never judged, the
    plan city is allowed with a local answer, and an equal duration in other
    units passes. Pure; only used while a say-back rider is armed."""
    if not isinstance(clause, str) or not clause.strip() or not facts:
        return False
    if _ROLE_FACT_RE.search(clause) and not _YOU_RE.search(clause):
        return False
    current = current_answer if isinstance(current_answer, str) else ""
    claims, _ = phone_warm_facts._number_claims(clause)
    for fact in facts:
        kind, span = getattr(fact, "kind", None), getattr(fact, "span", "")
        allowed = span + " " + current
        if kind == NOTICE:
            if not _notice_days_ok(_durations(clause), _durations(allowed)):
                return True
        elif kind == EXPECTED_CTC:
            ok_pairs, _ = phone_warm_facts._number_claims(allowed)
            ok = {(f, v) for f, v, _ in ok_pairs} | {(f, raw) for f, _, raw in ok_pairs}
            for fam, value, raw in claims:
                if fam == "money" and (fam, value) not in ok and (fam, raw) not in ok:
                    return True
            if re.search(r"%|percent|per\s+cent", clause, re.I):
                said = set(re.findall(r"\d+(?:\.\d+)?", allowed))
                for number in re.findall(r"(\d+(?:\.\d+)?)\s*(?:%|percent|per\s+cent)", clause, re.I):
                    if number not in said:
                        return True
        elif kind == LOCATION:
            said = _allowed_places(_clause_location_tokens(allowed))
            # The destination of a move ("open to relocating to Bangalore")
            # is the role's city, never a claim about where they live.
            judged = _RELOCATION_DESTINATION_RE.sub(" ", clause)
            if _clause_location_tokens(judged) - said:
                return True
    return False


_RELOCATION_DESTINATION_RE = re.compile(
    r"\b(?:relocat(?:e|ing|ion)|move|moving|shift|shifting|come|coming)\s+(?:over\s+)?(?:to|into)\s+"
    r"(?:the\s+)?[a-z]+(?:\s+[a-z]+)?", re.I)


# ── later turns (review MF2 / MF3) ────────────────────────────────────────

_LOC_PAST_RESIDENCE_RE = re.compile(
    r"\b(?:used\s+to\s+(?:live|stay)|old\s+(?:place|house|home|address)|was\s+(?:living|staying)|"
    r"were\s+(?:living|staying)|no\s+longer|not\s+anymore|going\s+back|go\s+back|leaving|returning|"
    r"moving\s+out)\b", re.I)
_LOC_FUTURE_MOVE_RE = re.compile(
    r"\b(?:shifting|moving|relocating)\s+(?:next|soon|in\s+a|this|after|by)\b|"
    r"\b(?:will|'ll|going\s+to|gonna|planning\s+to|plan\s+to|have\s+to)\s+(?:shift|move|relocate)\b", re.I)


def _later_sentences(text: str) -> list[str]:
    clean = phone_question_slots._normalise(text)
    return [m.group(0).strip() for m in _SENTENCE_RE.finditer(_FILLERS_RE.sub(_filler, clean))
            if m.group(0).strip()]


def _sentence_contests(kind: str, sentence: str, before: Extract, city: str | None,
                       strict: bool) -> bool:
    cue = _CORRECTION_CUE_RE.search(sentence) or _LATE_CUE_RE.search(sentence)
    if kind == NOTICE:
        days = _durations(sentence)
        own = _durations(before.span)
        other_days = [day for day in days if not own or abs(day - own[0]) > 0.01]
        if strict:
            return bool(cue and (other_days or (
                "immediate" in sentence.casefold() and before.category != "immediate")))
        if _NOTICE_CHANGE_RE.search(sentence):
            return True
        if cue and (other_days or _NUMBER_ANY_RE.search(sentence, cue.end())):
            return True
        return bool(other_days and _NOTICE_CONTEXT_RE.search(sentence))
    if kind == EXPECTED_CTC:
        money = _MONEY_RE.search(sentence) or _MONEY_ANY_RE.search(sentence) or _HIKE_RE.search(sentence)
        if strict:
            return bool(cue and money)
        if cue and (money or _NUMBER_ANY_RE.search(sentence, cue.end())):
            return True
        if _STANCE_RE.search(sentence) and (cue or _STANCE_NEG_RE.search(sentence)):
            return True
        return False
    tokens = _clause_location_tokens(sentence)
    city_tokens = set((city or "").split())
    aliases = _allowed_places(city_tokens) if city_tokens else set()
    own = _allowed_places(_clause_location_tokens(before.span))
    new_places = tokens - own - aliases
    if strict:
        return bool(cue and new_places)
    if _LOC_PAST_RESIDENCE_RE.search(sentence) or _LOC_FUTURE_MOVE_RE.search(sentence):
        return True
    if cue and (tokens or _LOC_VALUE_WORD_RE.search(sentence)):
        return True
    moved = _PAST_MOVE_PLACE_RE.search(sentence)
    if moved is not None:
        # "moved to Whitefield" is a new place; "shifted to Bangalore" (the
        # plan city that holds the area on record) is not.
        destination = _clause_location_tokens(moved.group("place"))
        return bool(destination - own - aliases)
    return False


def later_contest(kind: str, text: Any, before: Extract, city: str | None = None, *,
                  strict: bool = False) -> bool:
    """A later turn with no strict value still changes an earlier value.

    Not strict (before the question is reached): any correction cue with a
    value of the same family, a notice change word, a negated stance, a past
    residence or a move to a new place opens the value, so the question is
    asked normally. Strict (after a skip, for the correction rider): a cue
    with a NEW value of the same family. Pure.
    """
    if not isinstance(text, str) or not text.strip() or before is None:
        return False
    return any(_sentence_contests(kind, sentence, before, city, strict)
               for sentence in _later_sentences(text))


def _contest_span(kind: str, text: str, before: Extract, city: str | None) -> str:
    """The candidate's own words of the correcting sentence (bounded)."""
    for sentence in _later_sentences(text):
        if _sentence_contests(kind, sentence, before, city, True):
            return _span(sentence.rstrip(".?!;"))
    return _span(text)


# ── disputes and partial asks (review MF8 / MF9 / N7) ─────────────────────

@dataclass(frozen=True)
class Dispute:
    #: the said-back (kind, the candidate's earlier words) being disputed
    facts: tuple
    #: the turn also gave a different value of that kind
    has_value: bool


_DISPUTE_RE = re.compile(
    r"\b(?:(?:that'?s|that\s+is|it'?s|it\s+is|this\s+is)\s+(?:not\s+(?:right|correct|true|it|what\s+i\s+"
    r"(?:said|meant))|wrong|incorrect)|not\s+(?:right|correct)|(?:you'?re|you\s+are|you\s+got\s+"
    r"(?:it|that))\s+wrong|i\s+(?:didn'?t|did\s+not|never)\s+(?:say|said|tell|told|mean|meant)|"
    r"no\s+longer|not\s+anymore)\b", re.I)
_DISPUTE_LEAD_RE = re.compile(
    r"^\W*(?:(?:uh+|um+|hmm+|oh|sir|ma'?am|madam)\W+)*(?:no|nope|nahi|nahin|not|actually|sorry|wait|"
    r"correction)\b", re.I)
_DEFER_RE = re.compile(
    r"\b(?:let\s+me\s+think|think\s+about|later|not\s+sure|no\s+idea|can'?t\s+say|get\s+back|"
    r"will\s+(?:let|tell)\s+you|i\s+don'?t\s+know|maybe)\b", re.I)
_PART_OBJECT_ANCHORS = {
    "q7.stance": ("negotiat", "flexib"),
    "q9.area": ("which part", "part of the city", "which area", "what area", "locality", "where in",
                "where exactly", "which locality"),
    "q9.relocation": ("relocat", "move to", "shift to", "moving to", "shifting to"),
}


def _dispute_value(kind: str, clean: str, span: str) -> tuple[bool, bool]:
    """(the turn names this kind's value family, the value differs from the span)."""
    if kind == LOCATION:
        tokens = _clause_location_tokens(clean)
        own = _allowed_places(_clause_location_tokens(span))
        named = bool(tokens) or bool(re.search(r"\b(?:liv\w*|stay\w*|moved|shifted|relocated)\b",
                                               clean, re.I))
        return named, bool(tokens - own)
    if kind == NOTICE:
        days, own = _durations(clean), _durations(span)
        named = bool(days) or bool(re.search(r"\b(?:notice|immediate\w*|join\w*)\b", clean, re.I))
        fresh = any(not own or abs(day - own[0]) > 0.01 for day in days) or (
            "immediate" in clean.casefold() and "immediate" not in span.casefold())
        return named, fresh
    pairs, _ = phone_warm_facts._number_claims(clean)
    own_pairs, _ = phone_warm_facts._number_claims(span)
    money = {value for fam, value, _ in pairs if fam == "money"}
    own_money = {value for fam, value, _ in own_pairs if fam == "money"}
    named = bool(money) or bool(re.search(r"\b(?:lpa|lakhs?|ctc|expect\w*|package|salary)\b", clean, re.I))
    return named, bool(money - own_money)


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
    #: new turns an unheard say-back may still wait for a plain reply (N6)
    rearm_ttl: int = 0
    #: (plan question key, spoken text) -> Objective | None, computed once per leg
    objectives: dict = field(default_factory=dict)
    #: observation order; queued (deferred) observations keep their place
    seq: int = 0
    deferred: list = field(default_factory=list)
    correction: tuple | None = None
    counters: dict = field(default_factory=dict)
    #: review MF8: the exchange right after a PLAYED say-back may dispute it
    dispute_window: dict | None = None
    #: the held dispute exchange (re-applied on a further final of it)
    dispute_held: dict | None = None
    #: a bare dispute asked for the right detail: the next turn gives it
    dispute_followup: dict | None = None
    disputed: set = field(default_factory=set)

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
            previous = self.entries.get(key)
            if (
                previous is not None and previous.exchange_id != exchange_id and not previous.contested
                and (got is None or (got.decision != "map" and got.category in _NEUTRAL[objective.kind]))
                and later_contest(objective.kind, text, previous.extract, objective.city)
            ):
                # Review MF2 / MF3: a later turn corrects or moves away without
                # a strict value: latest wins, so the question is asked normally.
                previous.contested = True
                events.append(("contested", objective.kind, index))
                continue
            if got is None:
                continue
            if previous is not None and previous.exchange_id == exchange_id and previous.seq > seq:
                continue  # a newer read of this exchange already decided
            if got.decision != "map":
                events.append(("observed_ask", objective.kind, index))
                if got.category in _NEUTRAL[objective.kind]:
                    continue  # a mention of something else never contests a value
                if (got.category == "past_move_place" and previous is not None
                        and got.value == previous.extract.value):
                    continue  # moved to the very place on record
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
        if got is not None and got.decision == "map":
            if got.value == before.value:
                return
            self.skipped[key] = (exchange_id, got)
            self.correction = (LABEL[objective.kind], got.span)
        elif later_contest(objective.kind, text, before, objective.city, strict=True):
            # Review MF2: a correction with no strict value ("not Koramangala,
            # I meant Kammanahalli"): the model hears the candidate's own words.
            self.correction = (LABEL[objective.kind], _contest_span(objective.kind, text, before,
                                                                    objective.city))
        else:
            return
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
        window = self.dispute_window
        if window is not None and window["exchange_id"] != exchange_id:
            self.dispute_window = None
        if armed is None or armed["exchange_id"] == exchange_id:
            if armed is None and self.rearm:
                # N6: an unheard say-back waits one more turn for a plain
                # reply (an S06 repeat or a clarification turn is not one).
                self.rearm_ttl -= 1
                if self.rearm_ttl < 0:
                    self.rearm, self.rearm_ttl = [], 0
            return None
        self.sayback = None
        if prior_first_audio and sayback_heard(delivered_line, armed["facts"]):
            # MF8: this exchange may dispute what it just heard.
            self.dispute_window = {"exchange_id": exchange_id, "facts": list(armed["facts"])}
            return "sayback_played"
        self.rearm, self.rearm_ttl = list(armed["facts"]), 1
        return "sayback_unheard"

    def take_rearm(self) -> list:
        facts, self.rearm, self.rearm_ttl = self.rearm, [], 0
        return facts

    def dispute_check(self, text: Any, exchange_id: int) -> "Dispute | None":
        """Review MF8: the turn right after a played say-back disputes it.

        An explicit dispute ("that's not right", "I didn't say that"), or a
        leading no / actually / sorry with a value of a said-back kind that is
        not the one said back. Facts only: which said-back details are
        disputed and whether a new value came with it. Pure."""
        window = self.dispute_window
        if window is None or window["exchange_id"] != exchange_id or not isinstance(text, str):
            return None
        held = self.dispute_held is not None and self.dispute_held.get("exchange_id") == exchange_id
        facts = [fact for fact in window["facts"] if held or fact[0] not in self.disputed]
        if not facts:
            return None
        clean = phone_question_slots._normalise(text)
        head = clean[:200]
        explicit = _DISPUTE_RE.search(head) is not None
        lead = _DISPUTE_LEAD_RE.match(clean) is not None
        valued, new_value = [], False
        for kind, span in facts:
            got, fresh = _dispute_value(kind, clean, span)
            if got:
                valued.append((kind, span))
                new_value = new_value or fresh
        if explicit:
            return Dispute(tuple(valued or facts), new_value)
        if lead and valued and (new_value or _LOC_PAST_RESIDENCE_RE.search(clean)
                                or re.search(r"\b(?:moved|shifted|relocated)\b", clean, re.I)):
            return Dispute(tuple(valued), new_value)
        return None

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
        # Review N7: the part's own object, never a bare "open" or "area".
        anchors = _PART_OBJECT_ANCHORS.get(armed.missing, ())
        asked = phone_question_slots._question_clause(prompt)
        return bool(asked) and any(anchor in asked for anchor in anchors)

    def partial_answered(self, question: Any, text: Any) -> bool:
        """The turn's OWN words answer the armed missing part (strict)."""
        armed = self.partial_for(question)
        if armed is None or not isinstance(text, str):
            return False
        clean = phone_question_slots._normalise(text)
        # Review MF9: a decline, a deferral or "let me think" never answers
        # the part, whatever word leads it (S13's own decline reader first).
        if phone_question_slots._DECLINE_RE.search(clean) or _DEFER_RE.search(clean):
            return False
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
