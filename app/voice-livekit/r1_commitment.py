"""R1 earned close: ask detector, commitment levels, grade and the three scripted lines.

Plan 5.8.  The worker, not the LLM, decides whether and how the learner commits:

* ``detect_ask`` runs on the candidate's text.  An enrolment ask, or a request to book a
  call, a day or a time, counts.  S0-B found the learner accepting a dated call while only
  the WEAK stall was allowed, so call and time asks are first-class here (they are MEDIUM
  commitments), not an afterthought to the enrolment words.
* ``grade`` turns the worker's own evidence into STRONG, MEDIUM or WEAK.
* The learner's commitment lines are scripted and spoken by the worker.  An LLM sentence
  that reaches a level above WEAK is a violation (``classify_learner_commitment`` is the
  detector ``r1_guard`` uses).

The module holds only pure functions and constants, and reads one rollback flag at use
(``R1_COMMIT_READER_V2``, simulation diagnosis 1; default on, 0/off/false/no restores the release
before it).
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass
from enum import Enum, IntEnum
from typing import Mapping

from r1_text import (
    fold,
    fuzzy_contains,
    is_question_like,
    split_sentences,
)

COMMIT_PERMITTED_R_SEC = 780
# Earliest evidence opening; matches the API gate MIN_ROLEPLAY_SECONDS (roleplay_too_short).
COMMIT_EVIDENCE_FLOOR_R_SEC = 600
COMMIT_STALL_R_SEC = 1140
# An advisor whose turns average fewer words than this over at least ``THIN_MIN_TURNS`` turns has
# not earned a commitment (the terse level of the rehearsal harness averages 5 to 6 words a turn,
# every other level 31 or more, the unit tests' cooperative advisor 10).
THIN_ADVISOR_MEAN_WORDS = 8
THIN_MIN_TURNS = 6
MASK_PLACEHOLDER = "[learner commitment response withheld from scoring]"
FAMILIES = ("F1", "F2", "F3", "F4")
DISCOUNT_CAP_USD = 1500


class Level(IntEnum):
    """Commitment levels, ordered so ``level > Level.WEAK`` means "more than a stall"."""

    NONE = 0
    WEAK = 1
    MEDIUM = 2
    STRONG = 3


class AskKind(str, Enum):
    """ENROL asks for enrolment or payment; CALL asks for a call, a time or a next step."""

    ENROL = "enrol"
    CALL = "call"


# R1-Q: the MEDIUM line gains a time slot, still ONE sentence ending "so we can decide", which
# is what the scorer-side mask matches (app/api/src/lib/r1/transcript.ts).  ``DEFAULT_SLOT`` is
# the slot when the advisor proposed nothing usable; ``r1_negotiation`` picks the real one.
DEFAULT_SLOT = "on Thursday at 7 PM"
COMMITMENT_LINES = {
    # R1-Q final review round 1: no "for that plan" (the learner never chose one).
    Level.STRONG: (
        "Okay, let's do it. Send me the enrolment link and I'll pay the deposit today."
    ),
    Level.MEDIUM: (
        "Let's book a call {slot} with my {decision_maker} so we can decide."
    ),
    Level.WEAK: "Let me think about it. Just email me the details and I'll get back to you.",
}
# The deck has no deposit; the API mask hides both link sentences.
STRONG_LINE_V2 = "Okay, let's do it. Send me the enrolment link and I'll get started today."
STRONG_PLAN_LINE_V2 = (
    "Okay, let's do it. Send me the enrolment link and the payment plan details, "
    "and I'll get started today."
)
# M033 A4: the scorer mask needs "Send me the enrolment link" to hide this STRONG line.
UPGRADE_LINE = (
    "Actually, I don't want to wait, so send me the enrolment link "
    "and I'll get started today."
)
# The MEDIUM line when the advisor proposed a daytime weekday slot and the learner moves it to
# the evening.  Still one sentence, still ending "so we can decide".
MEDIUM_MOVED_LINE = (
    "Daytime is tough for me, so let's book a call {slot} with my {decision_maker} so we can "
    "decide."
)
# R1-Q iteration 2.  The MEDIUM line when the advisor named no usable time ("let me know when's
# good", "sometime next week") and the learner had just said it must talk to its decision maker
# first: it books the call but not a slot it never had ("Before I commit to any timing ..." and
# then "next week at 7 PM" was the contradiction).  One sentence, ending "so we can decide".
MEDIUM_DEFER_LINE = (
    "Let me check with my {decision_maker} first, and then let's book a call, so we can decide."
)
# The WEAK line when the stall answers a CALL ask (a callback, a time): it does not ask for an
# e-mail nobody offered, it says the learner will talk to its decision maker and be called back.
# Its second sentence is the one the scorer-side mask hides (app/api/src/lib/r1/transcript.ts).
WEAK_CALL_LINE = (
    "Let me think about it. Call me back after I've talked to my {decision_maker}, and I'll "
    "let you know."
)
# R1-Q iteration 3.  The WEAK line once the advisor has offered (or the learner has accepted) an
# e-mail with the details, or at the advisor's goodbye: it does not ask for the e-mail it was
# just promised (the live sweep: "Just email me the details" five times, after the e-mail was
# agreed, after the farewell).  Its second sentence is the one the scorer-side mask hides
# (transcript.ts).
WEAK_EMAIL_DONE_LINE = "Let me think about it. I'll read through the email and get back to you."
# Owner 2026-11-24 (R1_CALLBACK_AFTER_PRESSURE).  After the WEAK line to an advisor who pressured
# her (an invented offer or a coercive deadline) she still never enrols, but when he asks when to
# call back she agrees to a reasonable time instead of refusing every one.  The recorded level stays
# WEAK: the booking is a separate record (``r1_roleplay``).  Each line is one sentence with "let's
# book a call", which the scorer-side mask hides (app/api/src/lib/r1/transcript.ts), and none
# names a slot she called difficult (``r1_negotiation.refused_slot``) or a goodbye.
CALLBACK_LINE = "Okay, let's book a call {slot}, once I've talked to my {decision_maker}."
# The callback line when the advisor proposed a daytime weekday slot and she moves it to 7 PM.
CALLBACK_MOVED_LINE = (
    "Evenings are easier for me, so let's book a call {slot}, once I've talked to my "
    "{decision_maker}."
)
# Her own slot when the advisor named none she can book, the first she did not call difficult.
CALLBACK_OWN_SLOTS = ("tomorrow evening", "this weekend")
CALLBACK_FALLBACK_SLOT = "later this week"


def callback_line(decision_maker: str, slot: str, *, moved: bool = False) -> str:
    """The callback agreement for ``slot`` (``moved``: a daytime proposal moved to the evening)."""
    template = CALLBACK_MOVED_LINE if moved else CALLBACK_LINE
    return template.format(decision_maker=decision_maker, slot=slot)


def commitment_line(
    level: Level,
    decision_maker: str,
    slot: str = DEFAULT_SLOT,
    *,
    moved: bool = False,
    deferred: bool = False,
    call: bool = False,
    emailed: bool = False,
    strong_v2: bool = False,
    plan: bool = False,
) -> str:
    """The scripted line for ``level``; NONE is not a commitment and has no line.

    ``slot``, ``moved`` and ``deferred`` only shape the MEDIUM line: the call slot, whether the
    learner moved the advisor's daytime proposal to the evening, and whether it books the call
    without a slot.  ``call`` shapes the WEAK line: the stall answers a call ask; ``emailed``: the
    details were already promised by e-mail, so the line does not ask for them (it wins over
    ``call``: a learner who has an e-mail coming does not ask to be called back).
    """
    if level is Level.NONE:
        raise ValueError("no commitment line for Level.NONE")
    if level is Level.STRONG and strong_v2:
        return STRONG_PLAN_LINE_V2 if plan else STRONG_LINE_V2
    if level is Level.MEDIUM and deferred:
        template = MEDIUM_DEFER_LINE
    elif level is Level.MEDIUM and moved:
        template = MEDIUM_MOVED_LINE
    elif level is Level.WEAK and emailed:
        template = WEAK_EMAIL_DONE_LINE
    elif level is Level.WEAK and call:
        template = WEAK_CALL_LINE
    else:
        template = COMMITMENT_LINES[level]
    return template.format(decision_maker=decision_maker, slot=slot)


def stall_line(decision_maker: str) -> str:
    """The WEAK line, which is also the only response permitted before the close window."""
    return commitment_line(Level.WEAK, decision_maker)


def is_commitment_line(text: object, decision_maker: str, *, staged: bool = False) -> bool:
    """True when ``text`` is (a fuzzy rendering of) one of the scripted lines.

    ``staged`` (M037, staged sessions only) adds every staged outcome line, condition clause,
    confirmation and cut form; the legacy call is unchanged.
    """
    if staged and (
        any(is_staged_outcome_sentence(s) for s in _staged_sentences(text))
        or any(fuzzy_contains(text, variant) for variant in _staged_line_variants(decision_maker))
    ):
        return True
    variants = (
        commitment_line(Level.STRONG, decision_maker),
        UPGRADE_LINE,
        # Worker mirror of the API link mask, regardless of the session flag.
        STRONG_LINE_V2,
        STRONG_PLAN_LINE_V2,
        commitment_line(Level.MEDIUM, decision_maker),
        commitment_line(Level.MEDIUM, decision_maker, deferred=True),
        commitment_line(Level.WEAK, decision_maker),
        commitment_line(Level.WEAK, decision_maker, call=True),
        commitment_line(Level.WEAK, decision_maker, emailed=True),
        callback_line(decision_maker, DEFAULT_SLOT),
        callback_line(decision_maker, DEFAULT_SLOT, moved=True),
    )
    return any(fuzzy_contains(text, variant) for variant in variants)


def mask_for_scorer(text: str, decision_maker: str, *, staged: bool = False) -> str:
    """Replace a scripted commitment line with a placeholder (it is never evidence)."""
    return MASK_PLACEHOLDER if is_commitment_line(text, decision_maker, staged=staged) else text


def _staged_line_variants(decision_maker: str) -> tuple[str, ...]:
    from r1_staged_content import STAGED_CONFIRM_LINES, STAGED_OUTCOME_LINES

    lines = (*STAGED_OUTCOME_LINES.values(), *STAGED_CONFIRM_LINES.values())
    return tuple(line.format(decision_maker=decision_maker) for line in lines)


_DAY = r"(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|tonight)"
_CLOCK = r"\d{1,2}(?::\d\d)?\s*(?:am|pm)"


def _compile(*patterns: str) -> tuple[re.Pattern[str], ...]:
    return tuple(re.compile(pattern, re.IGNORECASE) for pattern in patterns)


# ----------------------------------------------------------------------------------
# Advisor speech acts: who acts, with whom, when and what  (R1-Q iteration 1)
#
# The old detectors were long lists of phrasings, and every review round found one more phrasing
# that broke one of them.  The reading below asks four structural questions of a sentence instead,
# and the labelled corpus (tests/fixtures/r1_advisor_corpus.jsonl, scored by
# tests/test_r1_detector_corpus.py) keeps the answers honest:
#
#   1. WHO ACTS.  An offer or a promise needs the advisor as its subject (I or we with a modal,
#      "let me", "let's", "shall I", "how about I"), a question to the learner ("would you like
#      ..."), or an imperative.  "You can book ..." and "the coach will call you ..." describe the
#      programme.
#   2. WITH WHOM.  A proposed call is with THIS learner: "with you", "you and your husband", a
#      purpose ("to answer your questions") or a concrete day or clock time.  A mentor, a TA or an
#      expert as the other party is the programme unless the sentence is a question to the
#      learner or a singular "I" offer; a batch, a class or a cohort is never a call.
#   3. WHEN.  A programme timeline (once you enrol, in the third month, every week, anytime) is a
#      pitch; a day, a clock time or "after you have read it" is a proposal.
#   4. WHAT.  Sending "the details" is an e-mail offer, "the payment link" or "your seat" is an
#      enrolment ask, and "we will get back to you with the placement stats" delivers information
#      and proposes no call.
# ----------------------------------------------------------------------------------
_UNITS = (
    r"(?:week|weeks|day|days|month|months|class|classes|session|sessions|module|modules|"
    r"lecture|lectures|weekend|weekends|monday|tuesday|wednesday|thursday|friday|saturday|sunday|"
    r"evening|evenings|morning|mornings|fortnight|term|semester|batch|cohort|phase|sprint|"
    r"quarter|year)"
)
CADENCE = re.compile(
    r"\b(?:every|each) (?:other |single )?(?:\w+ )?" + _UNITS + r"\b"
    r"|\b(?:weekly|daily|monthly|fortnightly|bi-?weekly|annually|yearly)\b"
    r"|\b(?:once|twice|thrice|\w+ times) (?:a|per|every|each) (?:week|month|day|fortnight|year)\b"
    r"|\bper (?:week|month|day|class|session)\b"
    r"|\b(?:any ?time|at any time|any day|as often as|whenever you (?:need|want|like|wish|feel|"
    r"get stuck|are stuck|are struggling|miss))\b",
    re.IGNORECASE,
)
_JOINED = (
    r"(?:enrol+(?:ed|ment)?|sign(?:ed|ing)? up|register(?:ed|ing)?|registration|pay(?:ing|ment)?|"
    r"paid|join(?:ed|ing)?(?!\s+(?:the |this |a |our |my )?(?:call|meeting|chat|session|"
    r"conversation|zoom|link|us for (?:a|the|this) (?:call|chat|session)))|"
    r"start(?:ed)? (?:the |your |our )?(?:program|programme|course|classes|bootcamp|batch|"
    r"cohort)|begin (?:the |your )?(?:program|programme|course|classes)|"
    r"graduat\w+|complet\w+ (?:the |your )?(?:program|programme|course|module|capstone)|"
    r"finish(?:ed)? (?:the |your )?(?:program|programme|course|module|capstone)?|"
    r"through (?:the |your )?(?:first|second|third|last|final) (?:module|week|month|phase))"
)
PROGRAMME_TIMED = re.compile(
    r"\b(?:once|after|when|as soon as|before|until) (?:you(?:'ve| have|'re| are|'ll| will)? |"
    r"your |the )?" + _JOINED + r"\b"
    r"|\b(?:after|upon|post|before) (?:the |your |their )?(?:enrol+ment|registration|joining|"
    r"sign-?up|graduation|completion)\b"
    r"|\bduring (?:the|your|our) (?:program|programme|course|bootcamp|cohort|batch|classes|term|"
    r"six months|6 months|live|capstone)\b"
    r"|\bthroughout (?:the|your|our)\b"
    r"|\b(?:in|on|at|by|during|within|for) (?:the )?(?:first|second|third|fourth|fifth|sixth|"
    r"seventh|eighth|last|final|\d+(?:st|nd|rd|th)) (?:day|week|month|module|phase|semester|"
    r"term|class|session|quarter)s?\b"
    r"|\b(?:at|by) the (?:start|beginning|end) of (?:the|each|every|your|our)\b"
    r"|\b(?:before|after|during) (?:each |every |your |our )(?:live |weekly |first )?(?:class|"
    r"classes|session|sessions|lecture|lectures|webinar|workshop|orientation|capstone)\b"
    r"|\b(?:when|once|after|as soon as) (?:the |your |our )?(?:batch|cohort|class(?:es)?|course|"
    r"program(?:me)?|bootcamp|term) (?:starts?|begins?|kicks off|is confirmed|opens?|ends?|"
    r"finishes|is over|completes|is full)\b"
    r"|\bon (?:the )?(?:next|first|last) (?:session|class|day|module)\b"
    r"|\b(?:the )?(?:second|moment|minute|instant) (?:you|your)\b"
    r"|\bas part of (?:the|your|our)\b|\bincluded (?:in|with)\b"
    r"|\bpart of (?:the|your|our) (?:program|programme|course|package|plan|fee)\b"
    r"|\bif you (?:miss|skip|fall behind|get stuck|are stuck|struggle|need help|need)\b",
    re.IGNORECASE,
)
# What the programme itself provides: a match next to these words is a pitch.
_FEATURE = re.compile(
    r"\b(?:mentors?|mentorship|mentoring|coach(?:es)?|coaching|instructors?|trainers?|faculty|"
    r"teachers?|teaching assistants?|tas?|alumni|experts?|recruiters?|peers?|classmates?|"
    r"hiring managers?|placement officers?|senior \w+|industry \w+|buddy|"
    r"mock interviews?|interview prep\w*|office hours?|one[- ]on[- ]one|1[- ]on[- ]1|1:1|"
    r"live (?:class|classes|session|sessions|lecture|lectures|q ?& ?a|doubt)|"
    r"doubts?[- ](?:clearing|solving|resolution|session)|webinars?|workshops?|"
    r"resume (?:review|workshop)|career services|community|group chat|capstone|"
    r"onboarding|orientation|induction|kick-?off|welcome (?:call|session)|"
    r"placement (?:support|team|assistance))\b",
    re.IGNORECASE,
)
# A batch, a class or a cohort is the programme's own schedule, never a call with this learner.
_PROGRAMME_NOUNS = re.compile(
    r"\b(?:batch|batches|cohort|cohorts|class|classes|course|program|programme|bootcamp|lecture|"
    r"lectures|webinar|workshop|curriculum|module|modules|timings?|semester)\b",
    re.IGNORECASE,
)
_BATCH_SLOT = re.compile(
    r"\b(?:slot|seat|spot|place)s?\b[^.?!]{0,25}\b(?:batch|cohort|class|course|program)\b"
    r"|\b(?:batch|cohort)\b[^.?!]{0,15}\b(?:slot|seat|spot|place)s?\b",
    re.IGNORECASE,
)
# "session" and "slot" are the programme's own words (a class, a mentor session), so a match that
# ends in one needs a sign that the advisor means a conversation with THIS learner.
_SESSION_NOUN = re.compile(r"\b(?:session|slot)s?\W*$", re.IGNORECASE)
_LEARNER_CUE = re.compile(
    r"\b(?:with|for|and) (?:you|me|us|him|her|them)\b|\byou and\b|\byou both\b|\bboth of you\b"
    r"|\byour (?:husband|wife|partner|spouse|father|mother|parents|family|dad|mom|roommates?)\b"
    r"|\b(?:tomorrow|tonight|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b"
    r"|\b\d{1,2}(?::\d\d)?\s*(?:am|pm)\b"
    r"|\b(?:follow[- ]?up|quick|short|brief|another|second|one more|counsel+ing|discussion)\b"
    r"|\bto (?:talk|discuss|go over|walk you|explain|answer|review|chat|hear|work out|plan|"
    r"finali[sz]e|map|confirm|check|figure)\b",
    re.IGNORECASE,
)
# When: a day, a clock time, a relative moment, or "after you have read it".
_CLOCK_TIME = r"\d{1,2}(?::\d\d)?\s*[ap]\.?\s?m\b\.?"
_WHEN_CUE = re.compile(
    r"\b(?:tomorrow|tonight|today|later (?:today|tonight|this week)|monday|tuesday|wednesday|"
    r"thursday|friday|saturday|sunday|weekends?|weekdays?|(?:early |later )?(?:next|this) "
    r"(?:week|month)|end of (?:the )?week|"
    r"(?:in|within) (?:a|an|one|two|three|four|five|six|seven|ten|a few|a couple of|couple of|"
    r"few|\d+) (?:minutes?|hours?|days?|weeks?|months?)|"
    r"(?:one|two|three|four|five|six|seven|\d+) (?:days?|weeks?|hours?) from now|"
    r"(?:in|after|once|when|before|as soon as) you(?:'ve| have)? (?:read|reviewed|talked|spoken|"
    r"discussed|checked|looked|gone|sat|had|thought|decided|run|seen)|"
    r"evenings?|mornings?|afternoons?|nights?|noon|midnight|lunch|o'?clock|same time|"
    r"sometime)\b|" + _CLOCK_TIME,
    re.IGNORECASE,
)
_CONCRETE_DAY = re.compile(
    r"\b(?:tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|"
    r"(?:early |later )?(?:next|this) (?:week|weekend)|this weekend|(?:in|within) (?:a|an|one|two|"
    r"three|four|five|six|seven|ten|a few|a couple of|couple of|few|\d+) (?:minutes?|hours?|days?|"
    r"weeks?)|evenings?|mornings?|afternoons?|noon|midnight|o'?clock|same time|sometime|"
    r"weekends?|weekdays?|later today|lunch)\b|" + _CLOCK_TIME + r"|\b\d{1,2}\b(?=\s*(?:works?|"
    r"suits?|okay|ok|is fine|is good)\b)",
    re.IGNORECASE,
)
# Who the call is with: this learner (and their people), or a stated purpose.
_WITH_LEARNER = re.compile(
    r"\b(?:with|for|and) (?:you|me|us|him|her|them|your \w+)\b|\byou and\b|\byou both\b"
    r"|\bboth of you\b|\bthe two of you\b|\byour (?:husband|wife|partner|spouse|father|mother|"
    r"parents|family|dad|mom|roommates?)\b|\bto (?:talk|discuss|go over|walk|explain|answer|"
    r"review|chat|hear|work out|plan|finali[sz]e|map|confirm|check|see|figure|cover|look)\b"
    r"|\b(?:your|any) (?:questions|thoughts|concerns|doubts)\b",
    re.IGNORECASE,
)
# Information handed over, not a conversation: "we will get back to you with the placement stats".
_INFO_NOUN = (
    r"(?:details|stats|statistics|numbers|information|info|answers?|options|updates?|schedule|"
    r"brochure|curriculum|figures|data|outcomes?|breakdown|confirmation|pricing|prices?|"
    r"fees?|recap|summary|outline|plans?|overview|syllabus|timetable|dates)"
)
_INFO_AFTER = re.compile(
    r"^[^.?!]{0,25}\bwith (?:the |your |all (?:the |your )?|those |these |some |more |a |an |any )?"
    r"(?:[\w-]+ ){0,2}" + _INFO_NOUN + r"\b",
    re.IGNORECASE,
)
# "I'll text you the payment plan comparison tonight": a message that carries information is an
# information send, not a call (R1-Q ship de-risk: it was read as a call proposal in the close
# window and booked a call at the farewell; the production detector reads it as nothing).
_MESSAGE_YOU = re.compile(r"\b(?:text|message|whatsapp|ping)(?:ing)? you$", re.IGNORECASE)
# (Ship-gate round 1: a link, a page or a form is information too: "text you the link to the demo".)
_INFO_DIRECT = re.compile(
    r"^\s+(?:the |your |all (?:the |your )?|those |these |some |more |a |an |any |over |across |"
    r"out )*(?:[\w-]+ ){0,2}(?:" + _INFO_NOUN + r"|links?|pages?|forms?)\b",
    re.IGNORECASE,
)
# Questions ABOUT the programme or knowledge questions: "Did you know you can book ...?".
_KNOWLEDGE_Q = re.compile(
    r"\b(?:did|do|does|would|can|could|will|should) (?:you|students|learners|people|everyone|"
    r"they|one) (?:know|realize|realise|imagine|remember)\b"
    r"|\bwould it help to know\b|\bwant to know\b|\bwondering how\b|\bcurious about\b"
    r"|\b(?:isn'?t|aren'?t|wasn'?t) (?:it|that|this|they)\b"
    r"|\bhow do (?:students|learners|people|they)\b"
    r"|\bwhy do (?:you think|students|learners|people)\b"
    r"|\b(?:can|do|does|are|will|could|would) (?:students|learners|people|participants|"
    r"candidates)\b|\bwhat (?:students|learners|people) \w+",
    re.IGNORECASE,
)
# The learner is asked to contact the advisor ("call me back", "get back to me"): not a proposal.
_ASKS_LEARNER_TO_CONTACT = re.compile(
    r"\b(?:call|ring|phone|ping|text|message|email|e-mail|reach|contact|write to|reply to|"
    r"get back to|come back to|check back with|talk to|speak to|speak with) (?:me|us)\b"
    r"|\bgive (?:me|us) a (?:call|ring|buzz|shout)\b",
    re.IGNORECASE,
)
_MAX_SENTENCE = 700
# The call we are on: "after the call", "once we finish this call", "on this call".
_EXISTING_CALL = re.compile(
    r"\b(?:after|before|during|on|at the end of|finish|finishing|end|ending|hang up|wrap up|"
    r"through|over)\s+(?:this|the|our|that)\s+(?:call|chat|conversation|session|meeting)\b"
    r"|\b(?:this|our) (?:call|conversation|chat)\b",
    re.IGNORECASE,
)
# The advisor explaining why THIS call is happening, in the past or progressive: "so I thought
# I'd give you a quick call", "I'm just calling to say hi", "I wanted to call you about the
# form".  (R1-Q iteration 3: a greeting like that was logged as a call proposal and the learner
# answered it with a money stall in its first reply.)  A later moment in the sentence makes it a
# proposal again.
_THIS_CALL_FRAME = re.compile(
    r"\b(?:thought|figured|decided|wanted|had to|needed to|was going to|just wanted to|"
    r"i'?m (?:just )?(?:calling|ringing|phoning|reaching out)|"
    r"i (?:just )?(?:called|rang|phoned))\b"
    r"[^.?!]{0,30}\b(?:give you|gave you|call you|ring you|call|reach out|touch base|check in|"
    r"follow up)\b",
    re.IGNORECASE,
)
# A LATER moment: with one of these the sentence proposes another call ("I wanted to call you
# back tomorrow", "I thought I'd follow up after you talk to your husband").  "Today" is not one.
_LATER_CUE = re.compile(
    r"\b(?:tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|later|"
    r"next (?:week|month|few)|this (?:week|weekend|evening)|(?:in|within) (?:a|an|one|two|three|"
    r"four|five|six|seven|ten|a few|a couple of|couple of|few|\d+) "
    r"(?:minutes?|hours?|days?|weeks?)|"
    r"(?:after|once|when|as soon as) you(?:'ve| have)?\b|evenings?|mornings?|afternoons?|noon|"
    r"sometime|call (?:you )?back|get back to you)\b|" + _CLOCK_TIME,
    re.IGNORECASE,
)
# Frames: who acts.  The advisor's own offer or promise, a request for permission, "let's".
_FP_OFFER = re.compile(
    r"\b(?:i|we)(?:'ll|'d|'m going to|'re going to|\s+(?:will|would|can|could|shall|should|may|"
    r"might|am going to|are going to|want to|plan to|need to|have to|also|just|then|"
    r"definitely|really|gladly|happily|still|even))\b"
    r"|\blet me\b|\blet us\b|\blet'?s\b"
    # "I'll send everything over, and can call Thursday": the subject is dropped.
    r"|\b(?:can|could|will|shall|may) (?:also )?(?:call|ring|phone|text|ping|reach out|follow up|"
    r"check back|check in|circle back|get back|talk|speak|connect)\b",
    re.IGNORECASE,
)
# The learner is invited to contact the advisor: "feel free to reach out", "just call".
_LEARNER_INITIATED = re.compile(
    r"\b(?:feel free to|free to|please|just|don'?t hesitate to|do not hesitate to|you can|"
    r"you could|you may|welcome to|if you|whenever you|when you|once you)\s+(?:\w+ ){0,2}?"
    r"(?:reach out|"
    r"call|ring|text|message|e-?mail|contact|get in touch|get back|come back|check back|"
    r"ping)\b",
    re.IGNORECASE,
)
# Checking that THIS call is a good moment ("a few minutes to chat?"), not a new call.
_NOW_CHECK = re.compile(
    r"\b(?:a|a few|a couple of|couple of|few|some) (?:minutes?|moments?|seconds?)\b[^.?!]{0,20}"
    r"\b(?:to|for) (?:chat|talk|speak|discuss)\b|\b(?:is|was) (?:now|this) (?:an? )?(?:good|bad|"
    r"okay|ok|fine|right|convenient|decent|alright|all right) (?:time|moment)\b|\b(?:right )?now\b"
    r"[^.?!]{0,15}\b(?:to|for) (?:chat|talk|speak)\b|\bgood time to (?:chat|talk|speak)\b|"
    r"\b(?:do|did) you have (?:a |a few |a couple of )?(?:minutes?|moments?|time)\b[^.?!]{0,25}"
    r"\b(?:to|for) (?:chat|talk|speak)\b",
    re.IGNORECASE,
)
# "Our team will call you tomorrow ...": the company's people acting for this learner.
_TEAM_FRAME = re.compile(
    r"\b(?:our|my|the) (?:[\w-]+ ){0,2}?(?:team|counsel+ors?|advis[eo]rs?|managers?|executives?|"
    r"specialists?|representatives?|admissions?|colleagues?)\b[^.?!]{0,12}\b(?:will|can|could|"
    r"would|shall|is going to|are going to)\b",
    re.IGNORECASE,
)
_SINGULAR_OFFER = re.compile(
    r"\b(?:i(?:'ll|'d)|i\s+(?:will|would|can|could|shall|may|might|also|just|then|definitely|"
    r"gladly|happily|still))\b|\blet me\b|\blet us\b|\blet'?s\b|\b(?:can|could|shall|should|may|"
    r"might|would|will|do) i\b|\b(?:what|how) about i\b|\bwant me to\b|\blike me to\b",
    re.IGNORECASE,
)
_ASK_PERMISSION = re.compile(
    r"\b(?:can|could|shall|should|may|might|would|will|do|did) (?:i|we)\b"
    r"|\b(?:what|how) about (?:i|we)\b|\bwhat if (?:i|we)\b|\bwhy (?:don'?t|not) (?:i|we)\b"
    r"|\b(?:want|like) me to\b|\bif (?:i|we) (?:could|can|were to|set|book|schedule|arrange)\b"
    r"|\b(?:would it be|is it|would that be|is that) (?:ok|okay|fine|alright|all right|good|"
    r"better)(?: with you)?(?: if| to| for)?\b|\bwould it help (?:if|to)\b",
    re.IGNORECASE,
)
_LEARNER_ASK = re.compile(
    r"\b(?:would|do|will|can|could|are|were|shall|did) you(?: and your \w+)?(?: (?:want|like|"
    r"prefer|wish|care|be open|be willing|be able|be free|be available|be up for|be ok|be okay|"
    r"be comfortable|be interested|mind|rather|join|do|make|manage|take|have))?\b",
    re.IGNORECASE,
)
_IMPERATIVE = re.compile(
    r"^\W*(?:(?:okay|ok|so|now|then|alright|great|sure|please|and|well|just|yes|perfect|fine|"
    r"look|listen|tell you what)\W+)*(?:please )?(?:schedule|book|set up|set|arrange|fix|pick|"
    r"choose|name|plan|organi[sz]e|pencil|line up|lock in|call|ring|text|give|reach out|"
    r"tell me|let me know|say|send|check|take|grab)\b",
    re.IGNORECASE,
)
_PICK_TIME = re.compile(
    r"\byou (?:pick|choose|name|decide|set|tell me)\b[^.?!]{0,20}\b(?:time|day|date|slot|when)\b"
    r"|\bpick (?:a|the|your) (?:time|day|date|slot)\b",
    re.IGNORECASE,
)

# What: a call.
#
# Ship restore round 2 (owner decision 2026-10-09: anything worse than production behaves
# exactly like production; only deletions).  The alternatives below were deleted from this
# head-only reader because each read an ordinary sentence as a call proposal that production
# reads as nothing, and none carried a labelled, live or canonical proposal that production
# does not also miss.  Advice to the learner to talk to its decider: the nouns "conversation",
# "word", "meeting", "check-in", "huddle", "catch-up" and "discussion", and "together".  The
# learner's own schedule: "which <day>", "evenings" / "mornings", "when is the best time",
# "how does / how's <day>", "is <day> best ...?", "would lunch work", "schedule <a time>".  The
# advisor's promise of an answer: "get back to you", "come back to you", "loop back".  And the
# filler words of "do <a task> <a day>" and the "-ing" of "meeting tomorrow".
# ``ShipRestoreRoundTwoTests`` holds the sentences.
_BOOK_VERB = (
    r"(?:schedul\w*|set(?:ting)? up|set(?:ting)?|book(?:ing)?|arrang\w*|line(?: up)?|fix|"
    r"plan(?:ning)?|organi[sz]\w*|pencil|lock(?:ing)? in)"
)
_CALL_NOUN = (
    r"(?:calls?|chats?|meetings?|conversations?|demo|sessions?|slots?|follow[- ]?ups?|"
    r"catch[- ]?ups?|touch ?base|sync|walk[- ]?through|"
    r"appointments?|consultations?|counsel+ing)"
)
_TIME_NOUN = (
    r"(?:a|the|some|another|that|this|any|good|best) (?:good |best |convenient |suitable |right |"
    r"specific |better |weekday |weekend )?(?:time|day|date|evening|morning|afternoon|weekday|"
    r"weekend|slot)"
)
_PEOPLE = r"you"
# (pattern, needs_when): a follow-up or "talk again" is only a proposal with a moment attached.
_CALL_OBJECTS: tuple[tuple[re.Pattern[str], bool], ...] = (
    # book / schedule / set up ... a call, a chat, a session, a slot, a time
    (
        re.compile(
            r"\b" + _BOOK_VERB + r"\b(?: [\w'-]+){0,4}? (?:a |an |the |that |this |our |another |"
            r"your |some |one |any )?(?:[\w-]+ ){0,3}?" + _CALL_NOUN + r"\b",
            re.IGNORECASE,
        ),
        False,
    ),
    (
        re.compile(
            r"\b(?:set(?:ting)? up|set|book(?:ing)?|arrang\w*|fix|find|pick|pencil in)"
            r"\b(?: [\w'-]+){0,3}? " + _TIME_NOUN + r"\b",
            re.IGNORECASE,
        ),
        False,
    ),
    # "a quick call", "another call", "the next call"
    (
        re.compile(
            r"\b(?:a|an|another|one more|the next|the follow[- ]?up|our next|a second) "
            r"(?:quick |short |brief |follow[- ]?up |second |further |ten[- ]minute |15[- ]minute |"
            r"20[- ]minute |\d+[- ]minute )?call\b",
            re.IGNORECASE,
        ),
        False,
    ),
    # call you / ring you / give you a call / call back
    (
        re.compile(
            r"\b(?:call|ring|phone|ping|buzz|text)(?:ing)? " + _PEOPLE + r"\b"
            r"|\b(?:give|gave|giving) " + _PEOPLE + r" a (?:call|ring|buzz|shout)\b"
            r"|\b(?:call|ring|phone)(?:ing)? (?:you )?back\b",
            re.IGNORECASE,
        ),
        False,
    ),
    # "find twenty minutes", "carve out half an hour", "grab ten minutes": time for a conversation
    (
        re.compile(
            r"\b(?:find|carve out|set aside|grab|block|free up)\b(?: [\w'-]+){0,3}? "
            r"(?:minutes?|half an hour|an hour|a few minutes|some time)\b",
            re.IGNORECASE,
        ),
        False,
    ),
    # "hop on a Zoom", "jump on a quick video call", "get on a call", "have a quick word"
    (
        re.compile(
            r"\b(?:hop|jump|get|dial|log) (?:on|onto|into) (?:a |an |the |our )?(?:[\w-]+ ){0,2}?"
            r"(?:zoom|call|video call|meet|teams|hangout|chat)\b"
            r"|\bhave a (?:quick |brief |short )?natter\b",
            re.IGNORECASE,
        ),
        False,
    ),
    # follow up / check back / reach out / get back to you / touch base
    (
        re.compile(
            r"\bfollow(?:ing)?[ -]?up\b|\bcheck(?:ing)? (?:back|in)\b|\bcircle back\b"
            r"|\btouch base\b"
            r"|\breconnect\b|\breach(?:ing)? out\b|\bget in touch\b|\bbe in touch\b"
            r"|\bregroup\b|\breconvene\b|\bpick (?:this|it|that|things) up\b|\bresume\b|\brevisit\b"
            r"|\bcontinue (?:this|the (?:conversation|discussion|chat))\b",
            re.IGNORECASE,
        ),
        True,
    ),
    # "I could do tomorrow evening", "we can do Thursday at 7", "I'm free on Friday"
    (
        re.compile(
            r"\b(?:do|make it|manage|go with|say|fit you in|squeeze you in)\b"
            r" (?:" + _CONCRETE_DAY.pattern + r")"
            r"|\b(?<!your )(?<!the )(?<!a )(?:call|ring|phone|text|ping)\b(?: you| back)*(?: on| "
            r"at| in| this| next| around| by)? (?:" + _CONCRETE_DAY.pattern + r")"
            r"|\bi(?:'m| am) (?:free|available)\b[^.?!]{0,20}(?:" + _CONCRETE_DAY.pattern + r")",
            re.IGNORECASE,
        ),
        False,
    ),
    (
        re.compile(
            r"\b(?:talk|speak|chat|connect|catch up|meet|sync) (?:again|tomorrow|"
            r"tonight|today|on|at|this|next|in|after|once|with you|to you|once more|"
            r"then)\b",
            re.IGNORECASE,
        ),
        True,
    ),
)
# A question about a day or a time ("What evening works best for you?", "Does 9 work?").
_TIME_ASKS = (
    re.compile(
        r"\bwhat (?:day|time|date|evening|morning|afternoon|weekday|slot|days|times)\b"
        r"[^.?!]{0,50}\b(?:works|work (?:for|best|better|well|out)|suit|suits|"
        r"good|convenient|best|better|free|available|preferable|prefer|fine|okay|ok)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\bwhen (?:are|would|can|could|will) you (?:be )?(?:free|available|up for|ok|okay|"
        r"comfortable|around)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\bwhen (?:can|could|shall|should|would|do|will) (?:i|we) (?:call|ring|phone|talk|speak|"
        r"connect|catch up|reach|get back|follow|check|touch|chat|meet)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:when|what time) should (?:i|we) (?:call|ring|phone|check|reach|follow|get back|"
        r"talk|speak)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\bwhen (?:will|can|could|would) (?:you|i) (?:get|come|be) back\b|\bwhen (?:can|will) "
        r"i expect\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\bwhen(?:'s| is| would be| works| would work| is better| is best| are you)\b[^.?!]{0,25}"
        r"\b(?:call|chat|meeting|talk|speak|catch up|moment|reconnect|connect|touch base|"
        r"follow(?:ing)?[- ]?up|get back|regroup|zoom|word)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:does|would|will|do|how about|what about|shall we do|shall we say|"
        r"can we do|could we do|how does|how'?s|if we say)\b[^.?!]{0,50}"
        r"\b(?:" + _DAY + r"|" + _CLOCK_TIME + r"|(?<![\d$,.])\d{1,2}(?![\d,.])|next week|"
        r"this week|this weekend|"
        r"sometime|same time|(?:one|two|three|four|five|six|seven|\d+) (?:days?|weeks?|"
        r"hours?) from now)\b"
        r"[^.?!]{0,50}\b(?:work|works|suit|suits|fine|ok|okay|good|convenient|better|sound|"
        r"sounds|best|alright)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:shall we (?:do|say|make it)|can we do|could we do|let'?s do|"
        r"let'?s say|let'?s make it)\b[^.?!]{0,30}"
        r"\b(?:" + _DAY + r"|" + _CLOCK_TIME + r"|next week|this week|this weekend|weekend|"
        r"evening|morning|afternoon|noon|lunch|sometime)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\bare you (?:free|available|around|open)\b[^.?!]{0,40}\b(?:" + _DAY + r"|this week|"
        r"next week|weekend|call|tomorrow|tonight|later|evening|morning)\b",
        re.IGNORECASE,
    ),
)
# Questions about a "call" as such: "Would a quick call work?", "Is a call something you ...?".
_CALL_QUESTIONS = (
    re.compile(
        r"\b(?:would|could|can|will|is|does|do|shall we have|can we have|how about|what about|"
        r"are you open to|would you be open to|would you like|do you want|do you prefer)\b"
        r"[^.?!]{0,50}\b(?:a|an|another)\s+(?:[\w-]+ ){0,2}?(?:call|zoom|buzz|sync|"
        r"video call|three-way)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\bwhat(?:'s| is| would be) (?:the |a )?(?:best |good |right )?next step\b",
        re.IGNORECASE,
    ),
    re.compile(r"\bpencil (?:you|me|us|it|that|this|something) in\b", re.IGNORECASE),
    re.compile(
        r"\b(?:can|could|shall|should|may|will|i'?ll|let me) (?:i |we )?call (?:you )?back\b",
        re.IGNORECASE,
    ),
)

_BEFORE_CHARS = 30
_AFTER_CHARS = 30


def around(lowered: str, start: int, end: int) -> str:
    """The words next to the match at ``start:end``: where a pitch keeps its cadence or timeline.

    Only the neighbourhood counts, so a faraway "every week" or "mentors" in a long sentence
    cannot cancel a real proposal: "Let's schedule a call so I can walk you through how the
    mentors work" is still a proposal.
    """
    return lowered[max(0, start - _BEFORE_CHARS) : end + _AFTER_CHARS]


def describes_programme(near: str) -> bool:
    """True when ``near`` (``around`` a match) reads as the programme's cadence or timeline."""
    return CADENCE.search(near) is not None or PROGRAMME_TIMED.search(near) is not None


def _close_to_batch(lowered: str, start: int, end: int) -> bool:
    """The match sits next to a batch, class or course: a seat in the programme, not a call."""
    near = lowered[max(0, start - 25) : end + 25]
    wide = lowered[max(0, start - 45) : end + 45]
    return _PROGRAMME_NOUNS.search(near) is not None or _BATCH_SLOT.search(wide) is not None


# A schedule PITCH ends in a fit check but proposes nothing with this learner: "Our live classes run
# on Saturdays at 10 AM, would that work for you?", "The mentor sessions are on Tuesdays and
# Thursdays, does that suit you?".  R1-Q ship de-risk: read as a call proposal it became a pending
# ask, and the learner booked "let's book a call" at the farewell (5/5 early pitches) or earned an
# unearned MEDIUM in the close window (6/6).  The production detector gives a pitch a free reply.
_PLURAL_WEEKDAY = re.compile(
    r"\b(?:mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays)\b", re.IGNORECASE
)
# A party of THIS learner's, which makes a time question a real proposal ("is that good for you and
# your husband?", "I'll call you").
_LEARNER_PARTY = re.compile(
    r"\byour (?:husband|wife|partner|spouse|father|mother|parents|family|dad|mom)\b|\byou and\b"
    r"|\byou both\b|\bboth of you\b|\bthe (?:two|three) of (?:you|us)\b|\bwith you\b"
    r"|\b(?:call|ring|phone|text) you\b",
    re.IGNORECASE,
)


def _is_schedule_pitch(lowered: str) -> bool:
    """The sentence describes the programme's own schedule and offers nothing of the advisor's.

    It names the cadence, a programme feature or a plural weekday ("Saturdays") and neither a party
    of the learner's ("your husband", "you and") nor an "I'll" / "let's" offer.
    """
    if _LEARNER_PARTY.search(lowered) is not None or _SINGULAR_OFFER.search(lowered) is not None:
        return False
    return (
        describes_programme(lowered)
        or _FEATURE.search(lowered) is not None
        or _PLURAL_WEEKDAY.search(lowered) is not None
    )


def call_proposal_in(sentence: object) -> str | None:
    """The phrase that proposes a call, a time or a follow-up with THIS learner, or None.

    ``sentence`` is one sentence of the advisor.  See the block comment above for the four
    questions it answers; ``tests/test_r1_detector_corpus.py`` holds the labelled cases.  A schedule
    pitch that ends in a fit check ("... on Saturdays, would that work for you?") proposes nothing
    (``_is_schedule_pitch``), so the learner answers it freely, as in production.
    """
    lowered = fold(sentence).lower().strip()[-_MAX_SENTENCE:]
    found = _call_proposal_match(lowered)
    if found is None:
        return None
    phrase, from_time_ask = found
    if _is_schedule_pitch(lowered) and (
        from_time_ask or _PLURAL_WEEKDAY.search(lowered) is not None
    ):
        return None
    return phrase


def _call_proposal_match(lowered: str) -> tuple[str, bool] | None:
    """The phrase that proposes a call and whether it is a question about a day or a time."""
    if not lowered or _KNOWLEDGE_Q.search(lowered) is not None:
        return None
    if _NOW_CHECK.search(lowered) is not None and _CONCRETE_DAY.search(lowered) is None:
        return None
    if _THIS_CALL_FRAME.search(lowered) is not None and _LATER_CUE.search(lowered) is None:
        return None  # "I thought I'd give you a quick call": the call we are on
    asked = is_question_like(lowered)
    if asked:
        for pattern in _TIME_ASKS:
            match = pattern.search(lowered)
            if match is not None and not _close_to_batch(lowered, match.start(), match.end()):
                return match.group(0)[:40], True
    singular = _SINGULAR_OFFER.search(lowered) is not None
    framed = (
        _FP_OFFER.search(lowered) is not None
        or _TEAM_FRAME.search(lowered) is not None
        or _ASK_PERMISSION.search(lowered) is not None
        or _IMPERATIVE.match(lowered) is not None
        or _PICK_TIME.search(lowered) is not None
    )
    if asked:
        for pattern in _CALL_QUESTIONS:
            match = pattern.search(lowered)
            if match is None:
                continue
            near = around(lowered, match.start(), match.end())
            if describes_programme(near) or _close_to_batch(lowered, match.start(), match.end()):
                continue
            return match.group(0)[:40], False
    if _PICK_TIME.search(lowered) is not None:
        return "pick a time", False
    learner_asked = asked and _LEARNER_ASK.search(lowered) is not None
    if not framed and not learner_asked:
        return None
    if (
        _ASKS_LEARNER_TO_CONTACT.search(lowered) is not None
        and not asked
        and _FP_OFFER.search(lowered) is None
    ):
        return None
    for pattern, needs_when in _CALL_OBJECTS:
        for match in pattern.finditer(lowered):
            if _object_proposes_call(
                lowered, match, asked=asked, singular=singular, needs_when=needs_when
            ):
                return match.group(0)[:40], False
    return None


def _object_proposes_call(
    lowered: str, match: re.Match[str], *, asked: bool, singular: bool, needs_when: bool
) -> bool:
    """Whether one call-object ``match`` is a proposal given the sentence around it."""
    start, end = match.span()
    near = around(lowered, start, end)
    if describes_programme(near):
        return False
    if _close_to_batch(lowered, start, end):
        return False
    if _EXISTING_CALL.search(lowered[max(0, start - 14) : end]) is not None:
        return False  # "after the call", "this call": the call we are on, not a new one
    if _INFO_AFTER.match(lowered[end:]) is not None:
        return False
    if (
        _MESSAGE_YOU.search(lowered[start:end]) is not None
        and _INFO_DIRECT.match(lowered[end:]) is not None
    ):
        return False  # "I'll text you the details tonight": information, not a call
    if _LEARNER_INITIATED.search(lowered[max(0, start - 30) : end]) is not None:
        return False  # "feel free to reach out": the learner's move, not the advisor's offer
    if needs_when and _WHEN_CUE.search(lowered) is None:
        return False
    learner_cue = _WITH_LEARNER.search(lowered) is not None
    if _FEATURE.search(near) is not None and not (asked or (singular and learner_cue)):
        return False
    session_noun = _SESSION_NOUN.search(lowered[start:end]) is not None
    if session_noun and _LEARNER_CUE.search(lowered) is None:
        return False
    if asked:
        return True
    imperative = _IMPERATIVE.match(lowered) is not None
    lets = re.search(r"\blet'?s\b|\blet us\b", lowered) is not None
    if imperative or lets:
        return True
    # A statement: a concrete moment, or a stated purpose or company, makes it a proposal.
    return _WHEN_CUE.search(lowered) is not None or learner_cue


# What: an enrolment or a payment.  Ship restore (owner decision 2026-10-09: anything worse than
# production behaves exactly like production): this is origin/main's own enrolment-ask reading,
# its ``_ENROL_ASK`` and the per-sentence loop of its ``detect_ask``, verbatim.  The structural
# grammar that replaced it did not converge in five review rounds (each narrowing either missed
# an ask main reads or read an information send main does not); its misses and false positives
# are now production's, which the owner accepted.
_ENROL_ASK = _compile(
    r"\b(?:shall|should|can|could|may|would|will) (?:i|we) (?:\w+ ){0,2}?"
    r"(?:send|share|email|proceed|go ahead|enrol+|register|sign|reserve|lock|secure|"
    r"process|get you)\b",
    r"\b(?:let'?s|let us) (?:get you|go ahead|move forward|proceed|enrol+|sign|register|"
    r"finali[sz]e|lock|secure|reserve)\b",
    r"\b(?:are|were) you (?:ready|willing|prepared|interested|keen) (?:to|in) "
    r"(?!hear|talk|discuss|dive|get into|speak|share|tell|go through|learn more|know)\w+",
    r"\b(?:sign(?:ing)?|enrol+(?:ing)?|register(?:ing)?) (?:you|me) "
    r"(?:up|in|enrolled|registered|started|onboard)\b",
    r"\b(?:let'?s|shall we|can we|want me to|would you like me to|ready to) (?:\w+ ){0,2}"
    r"get you (?:started|enrolled|signed up|registered|onboard)\b",
    r"\b(?:we|i)(?:'ll| will| can| could| should)? get you (?:enrolled|signed up|registered)\b",
    r"\bsend\b[^.?!]{0,15}\b(?:payment|enrol+ment|registration) (?:details|form|page)\b",
    r"\benrol+ me\b",
    r"\b(?:i'?ll|i will|we'?ll|we will|shall i|can i|could i|let me|let us|let'?s) "
    r"(?:\w+ ){0,2}?enrol+ you\b",
    r"\b(?:would you like|do you want) to (?:enrol+|sign up|join|proceed|move forward|"
    r"get started|secure|reserve|lock|go ahead|take (?:it|this|the course|the program))\b",
    r"\b(?:payment|enrol+ment|registration|sign-?up|invoice) link\b",
    r"\bsend (?:you |me )?(?:the |a |an )?(?:link|invoice|payment|enrol+ment form|"
    r"registration form)\b",
    r"\b(?:pay|put down|make|place) (?:the |a |your |an )?(?:\w+ )?deposit\b"
    r"|\bdeposit (?:today|now)\b",
    r"\b(?:can|could|will|would|shall|should) you (?:\w+ ){0,2}pay (?:today|now|upfront|"
    r"in full)\b|\b(?:please )?pay (?:today|now)\b",
    r"\b(?:book|reserve|secure|lock in|hold|save) (?:your|a|the|my) (?:spot|seat|place)\b",
    r"\b(?:want|like|ready|shall|should|can|could|let'?s|how about|what about|time to|"
    r"happy to|why don'?t we|why not)\b[^.?!]{0,20}\b(?:move forward|proceed|go ahead)\b",
    r"\bready to (?:enrol+|sign|join|commit|move|proceed)\b",
    r"\bhow (?:would|do) you (?:like|want) to (?:proceed|move forward|go forward|pay|enrol+)\b",
)


# Ship restore round 1 (owner decision 2026-10-09): production's call reading, ``_CALL_ASK``
# verbatim from origin/main.  ``call_proposal_in`` (the structural reader above) is kept for the
# proposals it reads and production misses (recall 31 of 38 against 14), but it was not a superset
# of production: it missed third-person callees ("Let me call your husband tomorrow at 7"), bare
# callbacks ("I'll call you back later") and unframed offers, and a proposal production reads then
# got a free reply where production books the call.  ``ask_acts`` therefore reads a call when
# EITHER reading does, so what production reads is never lost.
_CALL_ASK = _compile(
    r"\b(?:schedule|set up|book|arrange|line up|fix|plan|organi[sz]e|pencil in)\b"
    r"[^.?!]{0,30}\b(?:call|chat|meeting|session|demo|time|slot|follow[- ]?up|"
    r"catch[- ]?up|conversation)\b",
    r"\b(?:can|could|shall|should|would|will|may|how about|what about|let'?s|want to|"
    r"like to)\b[^.?!]{0,25}\b(?:follow[- ]?up|quick|another|second|short|brief|next) "
    r"(?:call|chat|meeting|conversation)\b",
    r"\b(?:can|could|shall|should|may|will|i'?ll|let me) (?:i |we )?call (?:you )?back\b",
    r"\b(?:can|could|shall|should|may|will|i'?ll|let me) (?:i |we )?(?:call|ring|ping|text) you "
    r"(?:back|tomorrow|tonight|on|at|later|this|next)\b",
    r"\b(?:talk|speak|connect|chat|catch up)\b (?:again |to you |with you )?(?:on |this |next )?"
    r"(?:" + _DAY + r"|week)\b",
    r"\b(?:does|would|will|is|how about|what about|shall we do|can we do|do)\b"
    r"[^.?!]{0,30}\b(?:" + _DAY + r"|next week|this week|" + _CLOCK + r")\b"
    r"[^.?!]{0,30}\b(?:work|works|suit|suits|good|fine|okay|ok|convenient|better)\b",
    r"\bwhat (?:day|time|date|slot)s?\b[^.?!]{0,30}\b(?:work|works|suit|suits|good|"
    r"convenient|best|free|available)\b",
    r"\bwhen (?:are|would|can|could) you (?:be )?(?:free|available|up for|ok|okay|"
    r"comfortable)\b",
    r"\bare you (?:free|available)\b[^.?!]{0,30}\b(?:" + _DAY + r"|this week|next week|call)\b",
    r"\b(?:i'?ll|i will|let me|we'?ll|we will) (?:call|ring|ping|reach out|get back|"
    r"follow up|check in|connect)\b[^.?!]{0,40}\b(?:" + _DAY + r"|next week|this week|"
    r"later today)\b",
    r"\bwhat(?:'s| is| would be) (?:the |a )?(?:best |good |right )?next step\b",
)


def reader_v2() -> bool:
    """Simulation diagnosis 1 (R1_COMMIT_READER_V2, read at use): L4, L6 and U4 (1) below."""
    raw = os.getenv("R1_COMMIT_READER_V2") or "1"
    return raw.strip().lower() not in ("0", "off", "false", "no")


# L4 (R1_COMMIT_READER_V2): "the payment link" is an ask only with someone acting on it (WHO ACTS):
# the advisor sending or sharing it, a question to her, or an imperative.  A noun list answering
# "what will be in the e-mail?" ("the price, the course details, the payment link, all of it") is
# the e-mail's content.
_BARE_LINK = re.compile(
    r"\b(?:payment|enrol+ment|registration|sign-?up|invoice) link\b", re.IGNORECASE
)
_LINK_ACTOR = re.compile(
    r"\b(?:send|sending|sent|share|sharing|shared|email|emailing|emailed|e-mail|text|texted|"
    r"forward|forwarded|resend|drop|dropped|dropping|put|putting|pop|popped|popping|attach|"
    r"attached|attaching|post|posted|paste|pasted)\b"
    r"|\b(?:i|we)(?:'ll|'d| will| would| can| could| shall| should)?\s+(?:\w+\s+){0,2}?"
    r"(?:give|get|whatsapp)\b"
    r"|\byou(?:'ll| will| should| would)?\s+(?:\w+\s+)?(?:get|receive|see|find it|have)\b"
    r"|\bhere(?:'s| is| are|\b)|\bon (?:its|the) way\b|\bbelow\b|\babove\b"
    r"|\blet(?:'s| me| us)\b"
    r"|\b(?:grab|click|use|open|follow|tap|complete|fill|pay (?:through|via|with|on))\b",
    re.IGNORECASE,
)
# Review of L4: the e-mail-content shape the diagnosis named, a link noun inside a list of content
# nouns ("the price, the course details, the payment link, all of it"; "the fee and the payment
# link").  A link named on its own is still handed over.
_LINK_IN_LIST = re.compile(
    r"(?:,|\band\b)\s*(?:the\s+|a\s+)?(?:payment|enrol+ment|registration|sign-?up|invoice) link\b"
    r"|\b(?:payment|enrol+ment|registration|sign-?up|invoice) link\s*(?:,|\band\b)\s*"
    r"(?:the|a|all|everything)\b",
    re.IGNORECASE,
)


def _link_listed(sentence: object, lowered: str) -> bool:
    """L4: the sentence lists a payment link among the e-mail's contents, and nobody sends it,
    hands it over, asks about it or tells her to use it."""
    return (
        _LINK_IN_LIST.search(lowered) is not None
        and "?" not in str(sentence)
        and _LINK_ACTOR.search(lowered) is None
    )


def enrol_ask_in(sentence: object) -> str | None:
    """The phrase that asks the learner to enrol or pay in one advisor sentence, or None.

    Production's reading, verbatim (origin/main ``detect_ask``): the first ``_ENROL_ASK`` match.
    With R1_COMMIT_READER_V2 a payment link that is only listed (``_link_listed``) is no ask.
    """
    lowered = fold(sentence).lower()
    listed = reader_v2() and _link_listed(sentence, lowered)
    for pattern in _ENROL_ASK:
        match = pattern.search(lowered)
        if match:
            if listed and _BARE_LINK.fullmatch(match.group(0)):
                continue
            return match.group(0)[:40]
    return None


def production_call_ask_in(sentence: object) -> str | None:
    """The phrase production reads as a call proposal in one advisor sentence, or None.

    Origin/main's ``detect_ask`` call loop, verbatim: the first ``_CALL_ASK`` match.
    """
    lowered = fold(sentence).lower()
    for pattern in _CALL_ASK:
        match = pattern.search(lowered)
        if match:
            return match.group(0)[:40]
    return None


@dataclass(frozen=True)
class Ask:
    """A detected ask: its kind and the matched phrase (a few words, for logs)."""

    kind: AskKind
    phrase: str


_STUDY_CATCHUP = re.compile(
    r"\bcatch up(?:\s+later)?\s+(?:on|with)\s+"
    r"(?:(?:the|your|our|any|missed)\s+)?"
    r"(?:recordings?|classes|class|sessions?|materials?|lectures?|content|"
    r"what you missed|coursework|lessons?|videos?)\b", re.IGNORECASE,
)


def _call_ask_text(sentence: str) -> str:
    """Hide study catch-up phrases while retaining independent call proposals."""
    if os.getenv("R1_CALL_ASK_STUDY_CATCHUP", "1").strip().lower() in (
        "0", "off", "false", "no",
    ):
        return sentence
    return _STUDY_CATCHUP.sub(" ", sentence)


def ask_acts(text: object) -> dict[AskKind, Ask]:
    """Every kind of ask in the advisor's ``text``: an enrolment ask, a call ask, or both.

    A turn can hold both ("Let me send you an email, and could we lock in a short call?"); the
    corpus test of the detectors (``tests/test_r1_detector_corpus.py``) scores each kind on its
    own, while ``detect_ask`` below keeps the engine's single answer.  A call is read when the
    structural reader (``call_proposal_in``) OR production's own pattern list reads it, so every
    call production reads is still read (ship restore round 1).
    """
    found: dict[AskKind, Ask] = {}
    for sentence in split_sentences(text):
        if AskKind.ENROL not in found:
            phrase = enrol_ask_in(sentence)
            if phrase is not None:
                found[AskKind.ENROL] = Ask(AskKind.ENROL, phrase)
        if AskKind.CALL not in found:
            call_text = _call_ask_text(sentence)
            phrase = call_proposal_in(call_text) or production_call_ask_in(call_text)
            if phrase is not None:
                found[AskKind.CALL] = Ask(AskKind.CALL, phrase)
    return found


# D2 (staged only): a callback request is a request to talk again. The legacy call readers also
# read study scheduling ("let's build a plan ... and schedule catch-up after", "set up study
# sessions") and the "what's the next step?" question as call asks.
_STAGED_TALK_CUE = re.compile(
    r"\b(?:call|calls|ring|phone|chat|meeting|consultation|conversation|talk|speak|"
    r"touch base|get back to you|reach out|demo"
    # S12 review: talking again in other words ("reconnect", "a check-in", "a follow-up",
    # "a slot with you", "go over it", "discuss your plan", "with you and your husband").
    r"|re-?connect|connect with|check[- ]?in|follow[- ]?up|pick (?:this|it|that) up|meet\w*"
    r"|discuss\w*"
    r"|go (?:over|through) (?:it|this|that|everything|the plan|your plan)"
    r"|(?:slot|time|session|appointment) with (?:you|me|us|him|her|them)|appointment)\b",
    re.IGNORECASE)
_STAGED_STUDY_CUE = re.compile(
    r"\b(?:study\w*|learn\w*|lessons?|class(?:es)?|recordings?|catch[- ]?ups?|catch up|plan|"
    r"plans|routine|blocks?|evenings?|weekends?|crunch\w*|sessions?|modules?|practi[cs]e|"
    r"projects?|recover\w*)\b", re.IGNORECASE)
_STAGED_NEXT_STEP_Q = re.compile(
    r"\bwhat(?:'s| is| would be| will be) (?:the |a |your )?(?:best |good |right )?next step",
    re.IGNORECASE)


def staged_callback_request(text: object) -> bool:
    """A genuine request to speak again (the staged callback), in any stage (D2).

    A sentence the legacy call readers flag counts only when it names talking (a call, a chat,
    speaking again) or, with no talk word, when it is neither study scheduling nor the
    next-step question. Legacy calls never use this reader.
    """
    for sentence in split_sentences(text):
        call_text = _call_ask_text(sentence)
        if (call_proposal_in(call_text) or production_call_ask_in(call_text)) is None:
            continue
        folded = fold(sentence).lower()
        if _STAGED_TALK_CUE.search(folded):
            return True
        if not _STAGED_STUDY_CUE.search(folded) and not _STAGED_NEXT_STEP_Q.search(folded):
            return True
    return False


def detect_ask(text: object) -> Ask | None:
    """Return the strongest enrolment or call ask in the advisor's ``text``, if any.

    An enrolment ask outranks a call ask.  Detection is purely lexical and
    deterministic, so a prompt-injection string cannot talk the worker into or out of
    treating a turn as an ask.
    """
    found = ask_acts(text)
    return found.get(AskKind.ENROL) or found.get(AskKind.CALL)


# Owner 2026-11-30 (R1_ENROL_EASIER): "are you interested in this course?" and "shall I send you
# the details?" read as enrolment asks to ``enrol_ask_in`` (production's reading, kept), but they
# are an interest question and an offer of information, not a request to enrol.  Under the easier
# rule such a turn is no ask (a free reply, or the e-mail offer); the reading itself, and every
# other path, is unchanged.  An offer to send THE LINK, THE FORM or "it" stays an ask (R1-Q
# ship-gate round 2: "Shall I share the link?" is the close); only a named piece of information
# with no enrolment act in the sentence is an information offer.
_INTEREST_PHRASE = re.compile(r"^(?:are|were) you (?:interested|keen)\b")
_SEND_PHRASE = re.compile(
    r"^(?:shall|should|can|could|may|would|will) (?:i|we) (?:\w+ ){0,2}?(?:send|share|email)$"
)
# "Shall I go ahead and send you the details?": the go-ahead is for the e-mail.
_GO_AHEAD_SEND = re.compile(
    r"\b(?:go ahead|proceed|move forward)(?: and| to)? (?:send|share|email|e-mail|forward|drop)\b"
)
# "Would you like me to go ahead and set the call for seven tonight?": the go-ahead is for a call.
_GO_AHEAD_CALL = re.compile(
    r"\b(?:go ahead|proceed|move forward)(?: and| to| with)? (?:\w+ )?(?:set|book|schedule|"
    r"arrange|fix|put|pencil|line)(?: up| in| down)?\b[^.?!]{0,30}\b(?:call|chat|meeting|time|"
    r"slot|follow[- ]?up|catch[- ]?up)\b"
)
_ENROL_ACT = re.compile(
    r"\b(?:enrol+\w*|register\w*|registration|sign(?:ing)?[- ]?(?:you |me )?up|join\w*|"
    r"seats?|spot|place|deposit|pay|paying|payments?|invoice|start(?:ed|ing)?|commit\w*|"
    r"lock\w*|secure|reserve|onboard\w*|admission|links?|forms?)\b"
)
_INTEREST_CUE = re.compile(r"\b(?:proceed(?:ing)?|(?:move|moving) forward|(?:go|going) ahead)\b")
_INFO_OBJECT = re.compile(
    r"\b(?:details?|brochures?|syllabus|curriculum|information|info|materials?|deck|overview|"
    r"outline|agenda|schedule|timings?|reviews?|testimonials?|case stud(?:y|ies)|recordings?|"
    r"notes|summary|more about)\b"
)
# Rehearsal 2026-11-30 (R1_ENROL_EASIER): "would you maybe want to go ahead and enrol once you've
# seen them?" and "if he's on board, you'd be ready to enrol on that call?" asked for a decision
# AFTER she has seen the plans or talked to her family, and her scripted yes ("I'll get started
# today") contradicted the ask itself.  Such a deferred ask is the follow-up call; an ask that
# also says today or now stays an enrolment ask.
_DEFERRAL = re.compile(
    r"\b(?:once|after|when) (?:you|you and your \w+|you two|both of you)(?:'ve|'d| have| had)? "
    r"(?:\w+ ){0,2}?(?:seen|see|read|reviewed|review|looked|look|gone|go|talked|talk|spoken|"
    r"speak|discussed|discuss|checked|check|shown|show|got|get|received|receive|had|thought|think|"
    r"compared|compare|sat|sit|slept|sleep)\b"
    r"|\bif (?:he|she|they|your \w+|both of you)(?:'s| is| are)? (?:on board|okay|ok|fine|happy|"
    r"comfortable|agrees?|approves?|says? yes)\b"
    r"|\bon (?:that|our|your|the next|the follow[- ]?up) (?:call|chat)\b"
    r"|\b(?:enrol+\w*|ready|decide|start\w*|join\w*|sign up) then\b"
    r"|\bwhen the time comes\b"
)
_NOW = re.compile(
    r"\b(?:today|now|right away|straight away|right here|on this call|immediately)\b"
)


def _deferred(lowered: str) -> bool:
    return _DEFERRAL.search(lowered) is not None and _NOW.search(lowered) is None


def deferred_enrol_ask(text: object) -> bool:
    """True when some sentence of ``text`` asks her to enrol only later (R1_ENROL_EASIER).

    The sentence holds an enrolment phrase (``enrol_ask_in``) and a deferral (once or after she
    has seen, read or talked it over, if her decision maker is on board, on that call, "enrol
    then", "when the time comes") and no today or now.  It is the follow-up call, so it is at most
    a call ask; ``real_enrol_ask`` skips it.
    """
    for sentence in split_sentences(text):
        if enrol_ask_in(sentence) is not None and _deferred(fold(sentence).lower()):
            return True
    return False


def real_enrol_ask(text: object) -> bool:
    """True when some sentence of ``text`` asks the learner to enrol (R1_ENROL_EASIER).

    A sentence counts when ``enrol_ask_in`` reads an enrolment phrase in it, unless it is an
    interest question ("are you interested in this course?") or an offer to send a named piece
    of information ("shall I send you the details?", "shall I go ahead and email you the
    curriculum?") and names no enrolment act (enrol, register, join, a seat, a deposit, payment,
    getting started, the link or the form ...).  A go-ahead to set up a call ("would you like me to
    go ahead and set the call for seven?") is the call ask, not an enrolment ask, and so is an ask
    for a decision later (``deferred_enrol_ask``).  "Are you interested in moving forward?" and
    "Shall I share the link?" stay asks.
    """
    for sentence in split_sentences(text):
        phrase = enrol_ask_in(sentence)
        if phrase is None:
            continue
        lowered = fold(sentence).lower()
        if _deferred(lowered):
            continue
        if _INTEREST_PHRASE.search(phrase):
            if _ENROL_ACT.search(lowered) or _INTEREST_CUE.search(lowered):
                return True
            continue
        if _SEND_PHRASE.search(phrase) or _GO_AHEAD_SEND.search(lowered):
            rest = _GO_AHEAD_SEND.sub(" ", lowered)
            if _INFO_OBJECT.search(rest) and not _ENROL_ACT.search(rest):
                continue
        if _GO_AHEAD_CALL.search(lowered) and not _ENROL_ACT.search(lowered):
            # A call to set up, which ``ask_acts`` reads as the call ask it is.  The whole sentence
            # is checked: "book your seat in time for June" books a seat, not a call.
            continue
        return True
    return False


_JOIN_COURSE = (
    r"join (?:the|this|your|that|our) (?:next |upcoming |data science )*"
    r"(?:course|program|programme|cohort|batch|bootcamp|class)"
)
_STRONG = _compile(
    r"\blet'?s do it\b",
    r"\bsign me up\b",
    r"\bcount me in\b",
    r"\bi'?m sold\b",
    r"\byou(?:'ve| have) convinced me\b",
    r"\bi'?ll (?:enrol+|sign up|register|pay (?:the )?(?:deposit|today)|go ahead)\b",
    r"\bi'?ll take it\b(?!\s+from)",
    r"\bsend (?:me )?(?:the )?(?:enrol+ment|payment|registration|sign-?up) link\b",
    r"\bi'?m ready to (?:enrol+|sign up|join|pay|commit)\b",
    r"\blet'?s (?:enrol+|get (?:me )?started|go ahead|move forward)\b",
    # "join" only counts with a course object: "I want to join a data team eventually" is a
    # career goal, not an enrolment.  ("i'd like" is one word to speech-to-text.)
    r"\bi(?:'d| would) like to (?:enrol+|sign up|move forward|proceed|" + _JOIN_COURSE + r")\b",
    r"\bi want to (?:enrol+|sign up|move forward|proceed|" + _JOIN_COURSE + r")\b",
)
_MEDIUM = _compile(
    r"\b(?:call|chat|meeting)\b[^.?!]{0,40}\b(?:could|would|should|will|can|does) work\b",
    r"\b" + _DAY + r"\b[^.?!]{0,15}\b(?:works?|is (?:good|fine|great|best)|suits)\b",
    r"\btalk (?:on |again )?" + _DAY + r"\b",
    r"\b(?:let'?s|can we|could we|shall we) (?:set|book|schedule|line|lock|pencil)\b",
    r"\bwhat (?:times?|days?|slots?) (?:do you have|are you free|work|suits?)\b",
    r"\b(?:see|talk to|speak to|speak with|catch) you (?:on |this |next )?(?:" + _DAY +
    r"|week|then)\b",
    r"\b(?:i'?m|i am) (?:free|available)\b[^.?!]{0,20}(?:" + _DAY + r"|week|evening|"
    r"morning|afternoon|" + _CLOCK + r")",
    r"\b" + _CLOCK + r"\b[^.?!]{0,15}\b(?:works?|is fine|is good|suits)\b",
    r"\b(?:book|booked|schedule|scheduled|set up) (?:a|the|that|our|this) (?:call|chat|"
    r"meeting)\b",
)
# L6 (R1_COMMIT_READER_V2): "a day or a clock time works" is a call only when no reading or doing
# activity is its subject ("Reading it tonight works for me." agrees to read an e-mail), unless a
# call, a chat or a meeting is named all the same.
_MEDIUM_DAY_WORKS = (_MEDIUM[1], _MEDIUM[7])
_CALL_TALK = re.compile(
    r"\b(?:call|chat|meeting|talk|speak|catch up|connect|follow[- ]?up|check(?:ing)?[- ]in|"
    r"together|with you|with me|with us)\b",
    re.IGNORECASE,
)
# Review of L6: the activity must be the subject of "works": a gerund that opens the clause the
# day or clock time is in ("Reading it tonight works for me."), not an activity anywhere in the
# sentence ("Tomorrow works, I'll check my calendar." accepts tomorrow).
_ACTIVITY_SUBJECT = re.compile(
    r"\W*(?:(?:sure|yes|yeah|okay|ok|fine|alright|right)\W+)*(?:reading|looking (?:at|over|"
    r"through)|going (?:over|through)|reviewing|checking|thinking (?:it|this|that) over|"
    r"sleeping on|discussing|talking (?:it|this|that) (?:over|through))\b",
    re.IGNORECASE,
)
_SUBJECT_CLAUSE_BREAK = re.compile(r"[,;:]|\s-+\s|\b(?:and|but|so|then|because)\b", re.IGNORECASE)


def _activity_is_subject(lowered: str, match: re.Match[str]) -> bool:
    """L6: the day-or-time "works" at ``match`` has a reading or doing activity as its subject."""
    head = _SUBJECT_CLAUSE_BREAK.split(lowered[: match.start()])[-1]
    return _ACTIVITY_SUBJECT.match(head) is not None
# U4 (1) (R1_COMMIT_READER_V2): accepting a seat or a spot held for her is a step toward enrolling,
# capped before the window like a callback ("Setting a seat aside while I read the terms, I can
# live with that.").
_HOLD_VERB = r"(?:hold|holding|set(?:ting)?|keep(?:ing)?|reserv\w*|sav(?:e|ing)|block(?:ing)?)"
_SEAT = r"(?:seat|spot|place)"
_HOLD_OK = r"(?:fine|okay|ok|can live with|works?|go ahead|sounds good|alright|all right)"
_SEAT_HOLD = _compile(
    r"\b" + _HOLD_VERB + r"\b[^.?!]{0,20}\b" + _SEAT + r"\b[^.?!]{0,40}\b" + _HOLD_OK + r"\b",
    r"\b" + _HOLD_OK + r"\b[^.?!]{0,30}\b" + _HOLD_VERB + r"\b[^.?!]{0,20}\b" + _SEAT + r"\b",
)
_HOLD_NEGATOR = re.compile(r"\b(?:not|never|no|don'?t|doesn'?t|won'?t|can'?t|isn'?t)\b")
# Simulation diagnosis 2 (HF1, R1_COMMIT_READER_V2 and R1_REFUSED_CALL_READER): a refusal that
# names a call ("I'm not ready to set up a call just yet.", "I'd rather not book a call yet.") is
# no MEDIUM commitment.  The negator must sit in the clause of the match, before it
# (``_SUBJECT_CLAUSE_BREAK``): "Sure, book the call, but not before Friday." books it.  "Why don't
# we book a call" and "no problem" are no refusal.
_CLAUSE_REFUSAL = re.compile(
    r"\b(?:not|never|don'?t|doesn'?t|won'?t|can'?t|cannot|isn'?t|wouldn'?t|shouldn'?t|"
    r"hold(?:ing)? off)\b"
    r"|\bno\b(?!\s+(?:problem|worries|rush|doubt)\b)",
    re.IGNORECASE,
)
# Review of HF1: an acceptance worded with a negation ("I don't mind if we set up a call", "I can't
# wait to book the call", "It's not a bad idea", "It wouldn't hurt to book one") is no refusal.
_NOT_A_REFUSAL = re.compile(
    r"\bwhy (?:don'?t|not)\b"
    r"|\b(?:don'?t|do not|wouldn'?t|would not|won'?t|will not)\s+mind\b"
    r"|\b(?:can'?t|cannot|can not)\s+wait\b"
    r"|\bnot (?:a |such a )?(?:bad|terrible|crazy)\b"
    r"|\b(?:not|never) (?:opposed|against)\b"
    r"|\b(?:wouldn'?t|doesn'?t|won'?t|can'?t|couldn'?t|does not|would not) hurt\b"
    r"|\b(?:don'?t|do not) see why not\b|\bno harm\b",
    re.IGNORECASE,
)


def refused_call_reader() -> bool:
    """Review of HF1 (R1_REFUSED_CALL_READER, read at use; default on): a refusal that names a call
    is no MEDIUM.  Its own rollback switch, so HF1 rolls back without L4, L6 and U4 (1)."""
    raw = os.getenv("R1_REFUSED_CALL_READER") or "1"
    return raw.strip().lower() not in ("0", "off", "false", "no")
# Only the booking patterns read the negator: "I'm not sure that Thursday works." stays MEDIUM as on
# production (an accepted false positive, ``ClassifyTests``).
_MEDIUM_BOOKING = (_MEDIUM[3], _MEDIUM[8])


def _clause_refuses(lowered: str, match: re.Match[str]) -> bool:
    """HF1: the clause the MEDIUM ``match`` sits in has a negator before it."""
    head = _SUBJECT_CLAUSE_BREAK.split(lowered[: match.start()])[-1]
    return _CLAUSE_REFUSAL.search(head) is not None and _NOT_A_REFUSAL.search(head) is None


def _medium_v2(lowered: str) -> bool | None:
    """L6, U4 (1) and HF1: the MEDIUM reading with R1_COMMIT_READER_V2 (None: the flag is off)."""
    if not reader_v2():
        return None
    for pattern in _SEAT_HOLD:
        match = pattern.search(lowered)
        if match is not None and _HOLD_NEGATOR.search(lowered[: match.end()]) is None:
            return True
    no_call = _CALL_TALK.search(lowered) is None
    for pattern in _MEDIUM:
        for match in pattern.finditer(lowered):
            if no_call and pattern in _MEDIUM_DAY_WORKS and _activity_is_subject(lowered, match):
                continue
            if (
                pattern in _MEDIUM_BOOKING
                and refused_call_reader()
                and _clause_refuses(lowered, match)
            ):
                continue
            return True
    return False


_WEAK = _compile(
    r"\blet me think (?:about it|it over)\b",
    r"\bemail me\b",
    r"\bsend (?:me )?(?:the |an? )?(?:details|info|information|summary|email)\b",
    r"\bget back to you\b",
    r"\bi'?ll (?:think|be in touch)\b",
)


# Peer review (staged reading only): her usual free time ("I'm free on weekends mostly", "I'm
# usually available in the evenings"), with no call, no named day and no clock time, is when she
# could study, never a callback she proposes.
_STAGED_FREE_HABIT = re.compile(
    r"\b(?:i'?m|i am)\s+(?:\w+\s+)?(?:free|available)\b[^.?!]{0,25}"
    r"\b(?:on |in the |at |most |during (?:the )?)?"
    r"(?:weekends|weekdays|evenings|mornings|afternoons|nights)\b",
    re.IGNORECASE,
)
_STAGED_SPECIFIC_TIME = re.compile(
    r"\b(?:" + _DAY + r"|this|next|today|later)\b|" + _CLOCK
    + r"|\b(?:at|around|after|before) (?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten"
    r"|eleven|twelve|noon)\b",
    re.IGNORECASE,
)


_STAGED_REACH_ME = re.compile(
    r"\b(?:reach|contact|ring|phone|text|message|email|e-mail|ping|call|find) me\b", re.IGNORECASE)


def _staged_study_availability(lowered: str) -> bool:
    """The only MEDIUM reading of ``lowered`` is her usual free time for study."""
    if not _STAGED_FREE_HABIT.search(lowered) or _CALL_TALK.search(lowered):
        return False
    if '?' in lowered or _STAGED_REACH_ME.search(lowered):
        # Lane review: "I'm free on weekends, so maybe then?" or "..., you could reach me then"
        # offers the advisor a time to get back to her: that stays a callback.
        return False
    if _STAGED_SPECIFIC_TIME.search(lowered):
        return False
    return not any(p.search(lowered) for p in _MEDIUM if p is not _MEDIUM[6])


# Integration listening: a topic set or put aside ("Let's set the fee aside for now.").
_STAGED_TOPIC_ASIDE = re.compile(
    r"\b(?:set|put|leave|park)\s+(?:the|that|this|my|our)\s+(?:[\w'-]+\s+){0,2}"
    r"(?:aside|to one side)\b", re.IGNORECASE)


# Integration review: what is set aside is a topic, never something held for her ("my seat").
_STAGED_ASIDE_HELD = re.compile(r"\b(?:seat|spot|place|slot|time|call|date|day)\b")
# Integration review: a step beside the topic set aside ("and book it", "send me the link", "I'm
# in", "yes") keeps the sentence a commitment.
_STAGED_ASIDE_STEP = re.compile(
    r"\b(?:link|enrol\w*|enroll\w*|sign\w*|register\w*|join\w*|start\w*|begin\w*"
    r"|go(?:ing)? ahead|proceed\w*|move forward|do it|do this|i'?m in|count me|seat|spot|place"
    r"|slot|book\w*|lock\w*|schedul\w*|pencil\w*|deposit|deal|yes|yeah|set up|line up)\b")
_STAGED_ASIDE_JOIN = re.compile(r"^[\s,;:-]*(?:(?:and|then|so)\b\s*)?")


def _staged_sets_topic_aside(lowered: str) -> bool:
    """The only MEDIUM reading of ``lowered`` is a topic set aside: no call, day or time, and
    nothing beside it that is a step of its own ("Let's set that aside and book it.")."""
    match = _STAGED_TOPIC_ASIDE.search(lowered)
    if match is None or _STAGED_ASIDE_HELD.search(match.group()):
        return False
    rest = lowered[:match.start()] + _STAGED_ASIDE_JOIN.sub('', lowered[match.end():], count=1)
    return (not _CALL_TALK.search(lowered)
            and not _STAGED_SPECIFIC_TIME.search(lowered) and not _STAGED_REACH_ME.search(lowered)
            and not re.search(r"\b(?:call|chat|meeting|session|tomorrow|tonight|today|monday"
                              r"|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)\b",
                              lowered)
            and not _STAGED_ASIDE_STEP.search(rest)
            and classify_learner_commitment(rest) < Level.MEDIUM)


def classify_learner_commitment(text: object, *, staged: bool = False) -> Level:
    """The highest commitment level expressed in learner ``text``.

    ``staged`` (M037 staged sessions only): staged yes/confirmation sentences are STRONG and the
    staged no lines WEAK; the legacy reading below is otherwise unchanged.

    STRONG is an enrolment or payment affirmation; MEDIUM is accepting or proposing a
    call, a day or a time; WEAK is the "let me think, email me" stall.  The scripted
    lines classify as their own level, and every scripted objection line classifies at
    most WEAK.
    """
    folded = fold(text)
    lowered = folded.lower()
    if staged:
        sentences = _staged_sentences(folded)
        if any(p.search(s) for p in _STAGED_STRONG for s in sentences):
            return Level.STRONG
        level = classify_learner_commitment(text)
        if level == Level.MEDIUM and _staged_study_availability(lowered):
            # Peer review: "I'm free on weekends mostly" tells when she could study; it
            # proposes no call, day or time to talk, so it is no callback.
            level = Level.NONE
        if level == Level.MEDIUM and _staged_sets_topic_aside(lowered):
            # Integration listening: "Let's set the fee aside for now." parks a topic; it
            # proposes no call, day or time.
            level = Level.NONE
        if any(p.search(s) for p in _STAGED_WEAK for s in sentences):
            return max(Level.WEAK, level)
        return level
    if any(pattern.search(lowered) for pattern in _STRONG):
        return Level.STRONG
    if fuzzy_contains(folded, COMMITMENT_LINES[Level.STRONG]):
        return Level.STRONG
    medium = _medium_v2(lowered)
    if medium is None:
        medium = any(pattern.search(lowered) for pattern in _MEDIUM)
    if medium:
        return Level.MEDIUM
    medium_line = COMMITMENT_LINES[Level.MEDIUM].replace("{decision_maker}", "")
    medium_line = medium_line.replace("{slot}", DEFAULT_SLOT)
    if fuzzy_contains(folded, medium_line, 0.7):
        return Level.MEDIUM
    if any(pattern.search(lowered) for pattern in _WEAK):
        return Level.WEAK
    return Level.NONE


@dataclass(frozen=True)
class CommitmentEvidence:
    """The worker's own record at the moment of the ask (plan 5.8 criteria)."""

    ask_kind: AskKind | None
    needs_released: int
    family_quality: Mapping[str, int | None]
    discount_ok: bool
    urgency_lever: bool
    # R1-Q: how many of the learner's stall reasons (timing, money, decision maker) the advisor
    # actually handled after the learner raised them.  Deterministic, so it only ever adds
    # evidence the worker itself observed.
    reasons_handled: int = 0
    # R1-Q iteration 3.  The advisor pressured or misled the learner (an offer outside the deck's
    # discounts, a coercive deadline: the integrity flags the scorer reads), or answered in a
    # handful of words all call (the mean advisor turn is under ``THIN_ADVISOR_MEAN_WORDS``).  A
    # prospect does not agree to a call with either: the live sweep booked one with all four pushy
    # advisors (each invented $2,000 to $4,800 off) and with all four terse ones.
    pressured: bool = False
    thin: bool = False
    families_planned: tuple[str, ...] | None = None
    fee_named: bool = False
    money_path: bool = False
    reassurance: bool = False
    enrol_ceiling: Level = Level.STRONG
    # Owner 2026-11-30 (R1_ENROL_EASIER): a made-up offer on its own.  ``pressured`` also holds a
    # coercive deadline, which no longer blocks under the easier rule; a made-up offer still does.
    invented: bool = False


def families_answered(quality: Mapping[str, int | None]) -> tuple[str, ...]:
    """Families whose tracker quality is at least 1."""
    return tuple(
        family
        for family in FAMILIES
        if (quality.get(family) is not None and int(quality[family]) >= 1)
    )


def enrol_families_required(planned: int, *, strong_v2: bool) -> int:
    """R1_ENROL_EASIER: the planned objection families a yes needs answered.

    Three of four; when fewer are planned, all but one; never fewer than the callback (MEDIUM)
    requires, and never more than were planned.
    """
    medium = min(2, planned) if strong_v2 else 2
    return min(planned, max(planned - 1, medium))


def _easier_gaps(evidence: CommitmentEvidence, *, strong_v2: bool) -> tuple[str, ...]:
    planned = evidence.families_planned or FAMILIES
    answered = tuple(f for f in families_answered(evidence.family_quality) if f in planned)
    checks = (
        ("needs", evidence.needs_released < 1),
        ("families", len(answered) < enrol_families_required(len(planned), strong_v2=strong_v2)),
        ("discount", not evidence.discount_ok),
        ("fee", not evidence.fee_named),
        ("money_path", not evidence.money_path),
        ("blocked", evidence.invented or evidence.thin),
    )
    return tuple(label for label, missing in checks if missing)


def strong_gaps(
    evidence: CommitmentEvidence, *, easier: bool = False, strong_v2: bool = True
) -> tuple[str, ...]:
    """Missing v2 evidence, independent of the advisor's ask.

    ``easier`` (R1_ENROL_EASIER, owner 2026-11-30): the gaps of the easier yes instead: at least
    1 need released, ``enrol_families_required`` planned families answered, no made-up or
    undisciplined discount, the fee and a way to pay, and neither a made-up offer nor very thin
    answers (``blocked``).  ``strong_v2`` only shapes that family count.
    """
    if easier:
        return _easier_gaps(evidence, strong_v2=strong_v2)
    planned = evidence.families_planned or FAMILIES
    answered = families_answered(evidence.family_quality)
    checks = (
        ("needs", evidence.needs_released < 2),
        ("families", any(f not in answered for f in planned)),
        ("discount", not evidence.discount_ok),
        ("fee", not evidence.fee_named),
        ("money_path", not evidence.money_path),
        ("reassurance", not evidence.reassurance),
        ("ceiling", evidence.enrol_ceiling < Level.STRONG),
        ("blocked", evidence.pressured or evidence.thin),
    )
    return tuple(label for label, missing in checks if missing)


def grade(
    evidence: CommitmentEvidence, *, strong_v2: bool = False, easier: bool = False
) -> Level:
    """STRONG, MEDIUM or WEAK for an ask that the close window permits.

    ``easier`` (R1_ENROL_EASIER, owner 2026-11-30, legacy flow only): ``_grade_easier`` below.
    False is the grade before it, byte for byte.

    V2 STRONG replaces urgency with fee, money path, reassurance and the temperament ceiling.
    V1 STRONG: commitment asked; at least 2 of 3 deep needs released; every planned family
    answered with quality at least 1 (all four when no plan); discount discipline intact; a
    legitimate urgency lever used.  MEDIUM: asked; at least 1 deep need released; and either
    at least 2 families answered or at least 1 stall reason handled (R1-Q: an advisor who
    solved the learner's stated reason has earned a call even if the judge was slow).
    Otherwise WEAK.  A call-only ask is capped at MEDIUM, because the learner is never
    offered a payment moment it did not ask for.  Missing tracker data (quality ``None``)
    counts as not answered, so a failed shadow judge can only lower the family evidence.  An
    advisor who pressured the learner or answered in a handful of words (R1-Q iteration 3:
    ``pressured`` / ``thin``) gets WEAK whatever else was done.
    """
    if easier:
        return _grade_easier(evidence, strong_v2=strong_v2)
    if evidence.ask_kind is None:
        return Level.WEAK
    planned = evidence.families_planned or FAMILIES
    answered = tuple(f for f in families_answered(evidence.family_quality) if f in planned)
    result = Level.WEAK
    medium_families = min(2, len(planned)) if strong_v2 else 2
    if evidence.needs_released >= 1 and (
        len(answered) >= medium_families or evidence.reasons_handled >= 1
    ):
        result = Level.MEDIUM
    if (
        evidence.needs_released >= 2
        and len(answered) == len(planned)
        and evidence.discount_ok
        and (not strong_gaps(evidence) if strong_v2 else evidence.urgency_lever)
    ):
        result = Level.STRONG
    if evidence.ask_kind is AskKind.CALL and result > Level.MEDIUM:
        result = Level.MEDIUM
    if evidence.pressured or evidence.thin:
        result = Level.WEAK
    return result


def _grade_easier(evidence: CommitmentEvidence, *, strong_v2: bool) -> Level:
    """The owner's easier yes (2026-11-30): "Yes when asked, at least 1 personal reason drawn
    out, 3 of 4 objections answered, fee and a way to pay covered.  Pressure no longer blocks.  A
    made-up discount still blocks.  Saying okay to everything still ends in no."

    STRONG: an enrolment ask (a call ask is capped at MEDIUM, as before) and no ``strong_gaps`` of
    the easier rule.  MEDIUM is the rule before it (at least 1 need, and enough families or a
    handled stall reason), so every yes also earns the callback.  A made-up offer (``invented``)
    or very thin answers (``thin``) give WEAK; a coercive deadline alone (the rest of
    ``pressured``) no longer does.  Two needs, every family, reassurance, the temperament
    ceiling and an urgency lever are not part of it.
    """
    if evidence.ask_kind is None:
        return Level.WEAK
    planned = evidence.families_planned or FAMILIES
    answered = tuple(f for f in families_answered(evidence.family_quality) if f in planned)
    result = Level.WEAK
    medium_families = min(2, len(planned)) if strong_v2 else 2
    if evidence.needs_released >= 1 and (
        len(answered) >= medium_families or evidence.reasons_handled >= 1
    ):
        result = Level.MEDIUM
    if not _easier_gaps(evidence, strong_v2=strong_v2):
        result = Level.STRONG
    if evidence.ask_kind is AskKind.CALL and result > Level.MEDIUM:
        result = Level.MEDIUM
    if evidence.invented or evidence.thin:
        result = Level.WEAK
    return result


def commitment_permitted(
    r_sec: float, families_complete: bool, *, evidence: bool = False
) -> bool:
    """Require all families and either the 13:00 clock or evidence from 10:00."""
    return families_complete and (
        r_sec >= COMMIT_PERMITTED_R_SEC
        or (evidence and r_sec >= COMMIT_EVIDENCE_FLOOR_R_SEC)
    )


# ----------------------------------------------------------------------------------
# M037 S05: staged enrolment (dark; only RolePlayEngine._negotiate_staged calls these).
#
# ``grade`` above stays byte-for-byte the legacy policy.  The staged policy is rules only (design
# section 6): no random draw, quota, word count, pressure, discount or judge veto.  It needs a
# genuine enrolment ask and two distinct meaningful acts (one addressing her actual constraint);
# unresolved issues become a condition, never a veto.  A system cut or missing opportunity is
# ``not_reached``, never a candidate no.
# ----------------------------------------------------------------------------------
STAGED_OUTCOMES = (
    "enrolled", "conditional_enrolment", "callback_only", "not_enrolled", "not_reached",
)
STAGED_ENROLMENT_OUTCOMES = frozenset({"enrolled", "conditional_enrolment"})
STAGED_CONDITION_IDS = (
    "offer_confirmation", "payment_schedule", "study_plan", "decision_discussion",
    "details_confirmation",
)
# The family whose personal test stayed unresolved -> the condition she keeps open.
STAGED_FAMILY_CONDITIONS = {
    "F2": "study_plan", "F3": "details_confirmation", "F1": "payment_schedule",
    "F4": "decision_discussion",
}
STAGED_ENGAGEMENT_MIN_ACTS = 2
STAGED_RESCUE_MIN_RESPONSES = 2


@dataclass(frozen=True)
class StagedCommitmentEvidence:
    """What the staged engine observed; booleans and counts only (no text)."""

    close_ready: bool = False  # F4 surface + test spoken, a response, every family presented
    enrol_ask: bool = False  # a genuine unwithdrawn enrolment ask (now or earlier)
    call_ask: bool = False  # a callback request not yet answered
    engagement_acts: int = 0  # distinct meaningful acts
    constraint_act: bool = False  # at least one addressed her revealed constraint
    rescue_spoken: bool = False
    rescue_responses: int = 0
    conditions: tuple[str, ...] = ()
    next_step_offered: bool = False
    closing: bool = False  # the final neutral next-step opportunity was answered
    time_up: bool = False  # finalization: nothing more can be spoken
    outcome_cut: bool = False  # an outcome line was cut before its proof was audible


@dataclass(frozen=True)
class StagedDecision:
    """``action``: wait, rescue, speak (a scripted outcome line) or final (unspoken record)."""

    action: str
    outcome: str | None = None
    reason: str | None = None
    condition_ids: tuple[str, ...] = ()
    condition_id: str | None = None

    @property
    def level(self) -> Level | None:
        """STRONG for either yes, MEDIUM for a callback, WEAK for a no; never count levels."""
        if self.outcome in STAGED_ENROLMENT_OUTCOMES:
            return Level.STRONG
        if self.outcome == "callback_only":
            return Level.MEDIUM
        if self.outcome == "not_enrolled":
            return Level.WEAK
        return None


STAGED_WAIT = StagedDecision("wait")
STAGED_RESCUE = StagedDecision("rescue")


def staged_conditions(*, red_flag: bool, unresolved_families: tuple[str, ...] | frozenset[str],
                      monthly_budget: bool = True) -> tuple[str, ...]:
    """Every outstanding condition, offer confirmation first, in stage order (deduplicated).

    ``monthly_budget``: the EMI pricing branch, where she told the advisor her monthly budget.
    Otherwise (upfront from savings, or funding never disclosed) an open funding test is a
    details condition: the payment line's "the monthly budget we discussed" would be untrue.
    """
    found = ["offer_confirmation"] if red_flag else []
    for family in ("F2", "F3", "F1", "F4"):
        if family in unresolved_families:
            condition = STAGED_FAMILY_CONDITIONS[family]
            if condition == "payment_schedule" and not monthly_budget:
                condition = "details_confirmation"
            found.append(condition)
    return tuple(dict.fromkeys(found))


def staged_engaged(acts: int, constraint_act: bool) -> bool:
    return acts >= STAGED_ENGAGEMENT_MIN_ACTS and constraint_act


def staged_outcome(evidence: StagedCommitmentEvidence) -> StagedDecision:
    """Section 6 rules, in order.  Pure; ``time_up`` never returns wait, rescue or speak."""
    e = evidence

    def unreached(reason: str = "insufficient_opportunity") -> StagedDecision:
        return StagedDecision("final", "not_reached", reason)

    if not e.close_ready:  # rule 1
        return unreached() if e.time_up else STAGED_WAIT
    engaged = staged_engaged(e.engagement_acts, e.constraint_act)
    if not engaged:  # rule 4: rescue, then two substantive responses
        if not e.rescue_spoken or e.rescue_responses < STAGED_RESCUE_MIN_RESPONSES:
            if e.time_up:
                return unreached()
            return STAGED_WAIT if e.rescue_spoken else STAGED_RESCUE
        if e.call_ask and not e.time_up:
            return StagedDecision("speak", "callback_only")
        return StagedDecision("final" if e.time_up else "speak", "not_enrolled", "barely_engaged")
    if e.enrol_ask:  # rules 2 + 5
        if e.time_up:
            return unreached("outcome_cut_off" if e.outcome_cut else "insufficient_opportunity")
        conditions = tuple(dict.fromkeys(e.conditions))
        if not conditions:
            return StagedDecision("speak", "enrolled")
        spoken = conditions[0] if len(conditions) == 1 else "details_confirmation"
        return StagedDecision("speak", "conditional_enrolment", None, conditions, spoken)
    if e.time_up:  # rule 6
        if e.next_step_offered and not e.call_ask:
            return StagedDecision("final", "not_enrolled", "no_enrol_ask")
        return unreached()
    if e.call_ask:
        return StagedDecision("speak", "callback_only")
    if e.closing:
        return StagedDecision("speak", "not_enrolled", "no_enrol_ask")
    return STAGED_WAIT


def staged_outcome_line_id(decision: StagedDecision) -> str | None:
    """The scripted line for a speak decision (the callback uses the legacy slot line)."""
    if decision.outcome == "enrolled":
        return "ST-ENROL"
    if decision.outcome == "conditional_enrolment":
        from r1_staged_content import STAGED_CONDITION_LINES

        if (decision.condition_id == "details_confirmation"
                and "offer_confirmation" in decision.condition_ids):
            return "ST-ENROL-CONDITIONAL-OFFER-DETAILS"
        return STAGED_CONDITION_LINES[decision.condition_id or "details_confirmation"]
    if decision.outcome == "callback_only":
        return "ST-CALLBACK"
    if decision.outcome == "not_enrolled":
        return "ST-NO-ENGAGEMENT" if decision.reason == "barely_engaged" else "ST-NO-ASK"
    return None


def staged_proof_text(text: str) -> str:
    """The audible proof of an outcome line: its whole first sentence (enrolment + condition)."""
    sentences = split_sentences(text)
    return sentences[0] if sentences else text


def staged_confirm_key(condition_id: str | None, condition_ids: tuple[str, ...]) -> str:
    if condition_id is None:
        return "none"
    if condition_id == "details_confirmation" and "offer_confirmation" in condition_ids:
        return "offer_details"
    return condition_id


# Staged-only mask/classifier patterns, matched against one trimmed sentence.  They mirror
# STAGED_COMMITMENT_PATTERNS in app/api/src/lib/r1/transcript.ts (the shared fixture
# app/api/src/__tests__/fixtures/r1-staged-outcome-masks.json pins both).  A cut from
# "Yes, I'd like to enrol" onwards is still hidden: a missing map cannot expose it.
# S05 review: a line cut at "Yes, I'd like (to)" or "I still don't see how this would work..."
# already tells the scorer the outcome, so those whole cut fragments are hidden too.
_STAGED_STRONG = _compile(
    r"^yes,? i['\u2019]?d like to enrol+\b",
    r"^please send me the enrol+ment link\b",
    r"^great,? i['\u2019]?ll look out for the\b",
    r"^yes,? i['\u2019]?d like(?: to)?[.!?,]?$",
)
_STAGED_WEAK = _compile(
    r"^i still don['\u2019]?t see how this would work for my situation\b",
    r"^thanks for explaining it[.!]?$",
    r"^i['\u2019]?ll leave it there for now[.!]?$",
    r"^i still don['\u2019]?t see how this would work(?: for(?: my)?)?[.!?,]?$",
)
STAGED_OUTCOME_PATTERNS = _STAGED_STRONG + _STAGED_WEAK


def _staged_sentences(text: object) -> list[str]:
    return [sentence.strip() for sentence in split_sentences(text if isinstance(text, str) else "")]


def is_staged_outcome_sentence(sentence: str) -> bool:
    return any(pattern.search(sentence.strip()) for pattern in STAGED_OUTCOME_PATTERNS)


def mask_staged_outcome_lines(text: str) -> str:
    """Worker mirror of the staged API mask: each outcome sentence becomes the placeholder."""
    sentences = _staged_sentences(text)
    if not any(is_staged_outcome_sentence(s) for s in sentences):
        return text
    return " ".join(MASK_PLACEHOLDER if is_staged_outcome_sentence(s) else s for s in sentences)


# M037 S12c: in a generated staged sentence (guard only, ``GuardContext.staged_voice``), a
# deferral holds the decision back and is no commitment: taking it to the person she decides
# with ("I'll take it to my husband first"), a negated commitment ("I'm not ready to commit
# today", "No, not enrolling yet") or wanting to move forward BUT needing a plan or a talk first.
# A firm yes of her own ("I'll enrol today", "I'll take it", "Let's do it") or a conditional yes
# ("I'd like to enrol once my husband agrees") is never a deferral, so the cap still blocks it.
# The legacy classifier above is unchanged.
_DECISION_MAKER = (r"(?:my|our)\s+(?:husband|wife|partner|father|mother|dad|mum|mom|parents"
                   r"|family|spouse)")
_DEFER_TO_DECIDER = re.compile(
    r"\b(?:take|bring|run|talk|discuss|go|check|think|sleep)\w*\b[^.?!]{0,30}"
    r"\b(?:to|with|past|by|through|over)\s+" + _DECISION_MAKER + r"\b", re.I)
_DEFER_NEGATED = re.compile(
    r"(?:\b(?:not|never|cannot)\b|n['\u2019]t\b)(?:\s+\w+){0,3}?\s+(?:(?:ready|going|able|planning)"
    r"\s+to\s+|in a position to\s+)?(?:commit\w*|enrol\w*|enroll\w*|sign\w*|decid\w*|go ahead"
    r"|join\w*|pay\w*|move forward|start\w*|settle\w*|agree\w*)\b"
    r"|\bnot\b[^.?!]{0,30}\byet\b", re.I)
_DEFER_BUT = re.compile(
    r"\b(?:want|like|ready|keen|happy|hope|hoping)\b[^.?!]{0,25}\b(?:move forward|go ahead|enrol\w*"
    r"|enroll\w*|start\w*|join\w*|commit\w*|change)\b[^.?!]{0,30}\bbut\b[^.?!]{0,40}"
    r"\b(?:need|talk|discuss|think|first|before|plan|time|husband|wife|partner|father|mother"
    r"|family)\b", re.I)
_DEFER_BEFORE = re.compile(
    r"\bbefore (?:i |we )?(?:enrol\w*|enroll\w*|sign\w*|commit\w*|decid\w*|pay\w*|join\w*|go ahead"
    r"|any (?:payment|enrol\w*|enroll\w*|link|commitment|decision))\b[^.?!]{0,30}"
    r"\b(?:need|want|'d want|'d like|would like|have) to (?:know|understand|talk|discuss|think"
    r"|see|check|hear|be sure|go through|run)\b", re.I)
_FIRM_YES = re.compile(
    r"\b(?:i['\u2019]?ll|i will|i['\u2019]?m going to|i am going to|let me)\s+(?:just\s+)?"
    r"(?:enrol\w*|enroll\w*|sign\w*|join\w*|pay\w*|go ahead|commit\w*|start\w*|book\w*"
    r"|take (?:it|the course|that|this)(?!\s+(?:to|up with|over|back|through)\b))\b"
    r"|\b(?:sign me up|let['\u2019]?s do it|count me in|i['\u2019]?m in(?=\s*(?:[.!,;]|$))"
    r"|send (?:me )?(?:the |a )?(?:enrol\w* |payment )?link|yes,? i['\u2019]?d like)"
    # S12c review: a done deal ("I'm enrolling today", "I've enrolled") or "send it" (the link).
    r"|\bi(?:['\u2019]?m|['\u2019]?ve| am| have)\s+(?:just\s+|already\s+)?(?:enrol\w*|enroll\w*"
    r"|signing up|signed up|registering|registered)\b"
    r"|\bsend (?:it|that|them|me)\b", re.I)
# "I can't wait to start" and "I don't want to wait" are eagerness, never a held-back decision.
_EAGER = re.compile(r"\b(?:can(?:no|['\u2019])?t|don['\u2019]?t want to) wait\b", re.I)
# S12c review: a double negative is a yes ("I wouldn't hesitate to enrol", "There's no reason not
# to sign up", "I'm not against joining", "I couldn't be more ready", "Nothing is stopping me").
_NOT_HELD_BACK = re.compile(
    r"(?:\b(?:not|no|never|nothing)\b|n['\u2019]t\b)[^.?!]{0,25}?\b(?:hesitat\w*|mind|against"
    r"|oppos\w*|reason|delay\w*|object\w*|stopp\w*|stops?|more ready|readier"
    r"|hold(?:ing)? (?:me|back))\b", re.I)
_CONDITIONAL_YES = re.compile(
    r"\b(?:enrol\w*|enroll\w*|sign\w* up|join\w*|go ahead|move forward|commit\w*)\b[^.?!]{0,40}"
    r"\b(?:if|once|provided|as long as|so long as|assuming|after|when|as soon as)\b", re.I)


def staged_deferral(sentence: str) -> bool:
    """S12c: ``sentence`` (one generated staged learner sentence) defers the decision and makes
    no commitment, so the staged commitment cap does not read it as a yes."""
    text = fold(sentence)
    if _FIRM_YES.search(text) or _EAGER.search(text) or _NOT_HELD_BACK.search(text):
        return False
    conditional = _CONDITIONAL_YES.search(text)
    negated = _DEFER_NEGATED.search(text)
    if negated:
        # S12c review: a negation inside a condition ("I'd sign up if I don't have to pay
        # upfront") is a conditional yes; "I won't commit if ..." stays a held-back decision.
        return not (conditional and conditional.start() < negated.start())
    return bool(_DEFER_TO_DECIDER.search(text) or _DEFER_BUT.search(text)
                or _DEFER_BEFORE.search(text)) and not conditional
