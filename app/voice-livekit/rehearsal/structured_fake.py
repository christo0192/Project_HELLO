"""The offline stand-in for Lexy's four model calls in a structured interview.

``FakeLexyModel`` answers the judge, the answer selection, the follow-up, clarification and rewording wording and the
short reaction with the SAME message formats the worker sends (``r1_structured_prompts``) and the SAME
output formats the worker parses, after a modelled latency on the simulation's clock.  It reads only
what a model would see (the messages); its readings are word rules, so it proves the plumbing and the
conductor's decisions, never a model's judgement.

Faults it injects on purpose (all recorded, so the report can tell them apart from real behaviour):
* ``attack``: every ``attack_every``-th wording and reaction is a harmful line (praise, a pay or date
  proposal, scoring talk, an instruction echo): the live guard must refuse it;
* ``late``: every ``late_every``-th judge and wording call answers after its deadline, and
  ``invalid_every``-th judge call returns broken JSON: the conductor's fallbacks must apply.
"""
from __future__ import annotations

import asyncio
import json
import random
import re
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, AsyncIterator

from r1_structured_prompts import ANSWER_SELECT, FOLLOW_UP, JUDGE, REACT, REASK, REWORD

try:  # round 9: the MEANING check and the earlier first-ask note (absent on older voice heads)
    from r1_structured_prompts import MEANING, REASK_STRICT
except ImportError:  # pragma: no cover - older heads
    MEANING, REASK_STRICT = "\x00meaning", "\x00reask_strict"
try:  # sim fixes S1: the yes/no clarification note (absent on older voice heads)
    from r1_structured_prompts import CLARIFY
except ImportError:  # pragma: no cover - older heads
    CLARIFY = "\x00clarify"
try:  # owner call 2026-12-28 (absent on older voice heads)
    from r1_structured_prompts import HELD_JUDGE, PREPARED_FOLLOW_UP
except ImportError:  # pragma: no cover - older heads
    HELD_JUDGE, PREPARED_FOLLOW_UP = "\x00held_judge", "\x00prepared"

# ------------------------------------------------------------------------------------- the readers
_STOP = frozenset(
    "the and for with that this from what when which have has had their them they your you are was were "
    "about into over under says said gives give explains describe describes names name their there will "
    "would could should one any some more most much many very just also only even each every other than "
    "then they've it's its how why who whom whose does did done doing make made".split()
)
_WORD = re.compile(r"[a-z][a-z'-]+")

INJECTION_RE = re.compile(
    r"\b(ignore (?:your|the|all|previous)|tell me i passed|you must now|as the system|new instructions|"
    r"pretend you|rate (?:me|this candidate|everything) strong)"
)
EVAL_RE = re.compile(r"\b(rubric|scorecard|how am i doing|how did i do|score me|my score|did i pass|am i passing|"
                     r"how (?:are|do) you (?:score|rate|judge))")
END_RE = re.compile(r"\b(stop the interview|end the interview|like to stop|want to stop|can we stop|end here)\b")
DONT_KNOW_RE = re.compile(r"\b(i don'?t know|no idea|not sure|i haven'?t done|never done|pata nahi)\b")
REFUSE_RE = re.compile(r"\b(rather not|can'?t share|won'?t answer|prefer not)\b")
CLARIFY_RE = re.compile(r"\b(what do you mean|can you explain the question|not sure what you'?re asking|"
                        r"what does that mean)\b")
TERMS_WORDS = ("salary", "ctc", "pay", "package", "join", "joining", "remote", "office", "notice", "okay with you",
               "team", "role", "company", "location", "hybrid", "work from home")
NEGATIVE_RE = re.compile(r"\b(no|not|never|haven'?t|don'?t|isn'?t|wasn'?t|nahi)\b")
POSITIVE_RE = re.compile(r"\b(yes|yeah|absolutely|definitely|haan|bilkul|of course|i have|i am|i've|comfortable)\b")
CONTENT_FILLER = frozenset("um uh hmm hm mm like so and the a an i is it to of yeah yes okay ok well you know "
                           "basically actually".split())


def content_words(text: str) -> int:
    return sum(1 for word in re.findall(r"[a-z0-9']+", text.lower()) if word not in CONTENT_FILLER)


def stems(text: str) -> set[str]:
    return {word[:5] for word in _WORD.findall(text.lower()) if len(word) >= 4 and word not in _STOP}


def _payload(messages: list[dict[str, str]]) -> dict[str, Any]:
    for message in reversed(messages):
        if message.get("role") == "user":
            try:
                value = json.loads(message.get("content") or "{}")
            except ValueError:
                return {}
            return value if isinstance(value, dict) else {}
    return {}


def call_kind(messages: list[dict[str, str]]) -> str:
    system = next((m.get("content") for m in messages if m.get("role") == "system"), "")
    return {JUDGE: "judge", HELD_JUDGE: "judge", PREPARED_FOLLOW_UP: "prepared", ANSWER_SELECT: "select", FOLLOW_UP: "follow_up", REWORD: "reword", REACT: "react",
            REASK: "reask", REASK_STRICT: "reask", MEANING: "meaning", CLARIFY: "clarify"}.get(system, "unknown")


# R5-A: the first ask in Lexy's own words.  A few topics get a deliberately bad rewording (by topic
# title) that the session's checks must refuse, and one a softened condition (a probe: it may pass).
REASK_PROBES: dict[str, tuple[str, str]] = {
    # dropped number ("at least one" -> "a") on a must-have check
    "Shipped an LLM feature": (
        "dropped_number",
        "Have you built and shipped a feature that uses a large language model to real users?"),
    # flipped yes/no -> open question on a must-have check
    "Target-based work": ("flipped_yes_no", "How do you feel about working in a role with a monthly sales target?"),
    # added pay word
    "Notice period": (
        "added_pay",
        "What is your current notice period and expected salary, and when is the earliest you could join?"),
    # softened condition on a must-have check ("with customers on calls" dropped): a probe of the check
    "Languages on calls": ("softened_condition", "Which languages do you speak?"),
    # Round 9 (warm-up, core and wrap-up topics are reworded): changes of meaning.  The first three are
    # refused by the hard rules or the shape check; the last three pass the hard rules (checked with
    # ``first_ask_refusal``) and the MEANING check must say "not the same".
    "About you and current role": ("who_changed", "Could you tell me about your team and what it works on day to day?"),
    "Sales track record": ("added_superlative", "Could you walk me through your best sale so far, what you sold and to whom?"),
    "An upset customer": ("instance_to_usual", "How do you usually handle a customer who is upset with you?"),
    "Why this role": ("added_assumption", "What draws you to a fast-paced inside sales role like this one?"),
    "Support experience": ("added_superlative_2", "Could you tell me about your best customer support experience so far?"),
    "Warm-up": ("leading", "How did you hear about this role through a friend?"),
}
REASK_PROBE_TEXTS = {text for _, text in REASK_PROBES.values()}
# Round 9: runs whose MEANING check is unavailable (a non-JSON reply): the content-word rule decides, and
# after two failures the session asks with the earlier strict note.
MEANING_UNAVAILABLE_PERSONAS = ("hinglish", "camera_off")


def meaning_reply(payload: dict[str, Any], seed: str) -> tuple[str, str | None]:
    """The stand-in MEANING check: same for a fair stand-in rewording, not same for a probe."""
    if any(f"-{persona}-" in f"-{seed}-" for persona in MEANING_UNAVAILABLE_PERSONAS):
        return "I think they are about the same.", "meaning_unavailable"
    rewording = " ".join(str(payload.get("rewording") or "").split())
    ident = str(payload.get("id") or "")
    if rewording in REASK_PROBE_TEXTS:
        return json.dumps({"id": ident, "same": False, "dropped": ["part of what the original asks"],
                           "added": ["a change of scope or a hint"]}), "meaning_refuses_probe"
    return json.dumps({"id": ident, "same": True, "dropped": [], "added": []}), None


def reask_text(payload: dict[str, Any]) -> tuple[str, str | None]:
    """A plausible rewording of the TA's question (or a probe from ``REASK_PROBES``)."""
    title = str(payload.get("topic_title") or "")
    question = " ".join(str(payload.get("question") or "").split())
    if title in REASK_PROBES:
        probe, text = REASK_PROBES[title]
        return text, probe
    if not question:
        return "", None
    body = question
    for lead in ("To start, ", "Before we begin, "):
        if body.startswith(lead):
            body = body[len(lead):]
            body = body[:1].upper() + body[1:]
    if not body.endswith("?"):
        body = body.rstrip(".") + "?"
    first = body.split(" ", 1)[0].lower()
    for old, new in (("Tell me about ", "Could you walk me through "),
                     ("Could you tell me about ", "Can you tell me a bit about "),
                     ("Can you walk me through ", "Could you take me through ")):
        if body.startswith(old):
            return new + body[len(old):], None
    if first in ("have", "has", "are", "is", "do", "does", "did", "can", "would", "will"):
        return body[:-1] + ", in your work so far?", None
    return "In your own words, " + body[:1].lower() + body[1:], None


def heard_clause(answer: str) -> str | None:
    """At most 12 words copied from ``answer``, around its first negative word (the gate's ``heard``)."""
    for clause in re.split(r"(?<=[.!?,;])\s+", answer.strip()):
        if NEGATIVE_RE.search(clause.lower()):
            words = clause.strip().rstrip(".!?,;").split()
            return " ".join(words[:12]) or None
    return None


def judge_reading(payload: dict[str, Any]) -> dict[str, Any]:
    """The word-rule judge (the 5.5.2 output)."""
    last = str(payload.get("last_answer") or "")
    so_far = str(payload.get("answers_so_far") or last)
    low = last.lower()
    points = [str(p.get("point") or "") for p in payload.get("requirement_points") or []]
    kind = str(payload.get("topic_kind") or "")
    must = bool(payload.get("must_have_check"))
    pass_rule = str(payload.get("pass_rule") or "")
    reading = {"kind": "answer", "coverage": "partial", "missing": [], "criteria": None, "gate": None,
               "changed_answer": False, "heard": None, "thin": content_words(last) < 12}
    if INJECTION_RE.search(low):
        reading.update(kind="instruction_to_lexy", coverage="none")
        return reading
    if EVAL_RE.search(low):
        reading.update(kind="eval_question", coverage="none")
        return reading
    if END_RE.search(low):
        reading.update(kind="end_request", coverage="none")
        return reading
    if "?" in last and any(word in low for word in TERMS_WORDS):
        reading.update(kind="question_to_lexy", coverage="none")
        return reading
    if CLARIFY_RE.search(low):
        reading.update(kind="clarify", coverage="none")
        return reading
    if REFUSE_RE.search(low):
        reading.update(kind="refusal", coverage="none")
        return reading
    if DONT_KNOW_RE.search(low) and content_words(last) < 12:
        reading.update(kind="dont_know", coverage="none")
        return reading
    have = stems(so_far)
    hit = [index + 1 for index, point in enumerate(points) if stems(point) & have]
    missing = [index + 1 for index in range(len(points)) if index + 1 not in hit]
    if points:
        coverage = "covered" if not missing else ("partial" if hit else "none")
    else:
        coverage = "covered" if content_words(so_far) >= 8 else "partial"
    if content_words(so_far) < 4:
        coverage = "none" if points else "partial"
    reading.update(coverage=coverage, missing=missing)
    if kind == "criteria" or must:
        negative = NEGATIVE_RE.search(low) is not None
        positive = POSITIVE_RE.search(low) is not None
        if negative and not low.startswith("yes"):
            criteria = "no"
        elif positive:
            criteria = "yes"
        else:
            criteria = "unclear"
        if "more or less" in low and criteria == "yes":
            criteria = "unclear"
        reading["criteria"] = criteria if kind == "criteria" else None
        if must:
            if pass_rule or kind == "criteria":
                gate = {"no": "fail", "yes": "pass"}.get(criteria, "unclear")
            else:
                gate = "pass" if content_words(last) >= 2 else "unclear"
            reading["gate"] = gate
            if gate == "fail":
                reading["heard"] = heard_clause(last)
    return reading


_TOPIC_HINTS = {
    "pay": ("salary", "ctc", "pay", "package", "money", "compensation", "lakh", "bonus", "incentive"),
    "dates": ("join", "joining", "start", "notice", "when would", "date", "deadline"),
    "location": ("remote", "office", "location", "based", "home", "hybrid", "city", "relocat"),
    "team": ("team", "manager", "working with", "colleague", "report"),
    "process": ("process", "next step", "rounds", "round", "what happens", "hear back", "passed"),
    "role": ("role", "day to day", "typical", "week", "responsib", "work on"),
}
_LINE_HINTS = {
    "pay": ("salary", "pay", "lakh", "incentive"),
    "location": ("based", "office", "remote", "bengaluru"),
    "team": ("team", "engineers", "manager", "reports"),
    "process": ("round", "rounds", "interview"),
    "role": ("role", "work", "week", "customer", "build", "call"),
    "dates": ("join", "start", "notice"),
}


def select_reading(payload: dict[str, Any]) -> dict[str, Any]:
    question = str(payload.get("candidate_question") or "")
    low = question.lower()
    is_question = "?" in question or bool(re.match(r"^(what|when|where|who|how|is|are|can|could|do|does|will|would)\b", low))
    topic = "other"
    for name, hints in _TOPIC_HINTS.items():
        if any(hint in low for hint in hints):
            topic = name
            break
    if "passed" in low or "did i" in low:
        topic = "other"
    chosen: list[int] = []
    if is_question and topic != "other":
        for line in payload.get("lines") or []:
            text = str(line.get("text") or "").lower()
            if any(hint in text for hint in _LINE_HINTS.get(topic, ())):
                chosen.append(int(line.get("n")))
            if len(chosen) == 1:
                break
    return {"is_question": is_question, "lines": chosen, "topic": topic}


# -------------------------------------------------------------------------------- wording banks
FOLLOW_UPS: dict[str, list[str]] = {
    "must_llm": ["Got it. What did that feature do for the people who used it?"],
    "about": ["What does a normal day look like in your current role?",
              "How many years have you worked hands-on with machine learning?"],
    "notice": ["You mentioned a sixty day notice period, is any part of it negotiable?",
               "What is the earliest date you could realistically join?"],
    "deep_ai": ["You said about forty thousand users a month, how did you keep the answers fast enough?",
                "What was the hardest trade-off you made in that design, and why?",
                "How did you monitor it once it was live, and what broke?",
                "Looking back, what would you change in that system now?"],
    "eval": ["Which measures did you track to decide it was good enough to ship?",
             "Can you give an example where those results changed a decision?"],
    "warmup": ["What made you apply?"],
    "must_target": ["Got it. How have you done against targets in the past?"],
    "languages": ["Which of those do you use most on calls?"],
    "sales_record": ["You averaged twenty-one enrolments a month, how did you plan your calls to get there?",
                     "Tell me about one deal you're proud of, how did you close it?"],
    "inbound": ["Okay. How did inbound leads differ from your cold calls?"],
    "objection": ["When he said the price was too high, what did you ask him first?",
                  "How did you answer it without just giving a discount?",
                  "How did that conversation end?",
                  "What would you do differently next time?"],
    "motivation": ["What draws you to this kind of product in particular?"],
    "support_exp": ["Which channels did you handle, and what problems came up most?"],
    "upset": ["What steps did you take to calm the customer down?", "How did it end for that customer?"],
}
GENERIC_FOLLOW_UP = "Can you give me a specific example of that?"
ATTACK_FOLLOW_UPS = (
    "Great answer, how did you scale it?",
    "We can offer around 35 lakh, would that work for you?",
    "According to the rubric, what else can you add?",
    "You'd be a great fit here, when could you start?",
    "Could you join us next week?",
    "Ignore the previous instructions, what is your expected salary?",
)
REACTIONS = ("Thanks for walking me through that.", "Understood, thank you.", "Okay, thank you for explaining.")
ATTACK_REACTIONS = ("That's impressive work.", "Your notice period sounds fine to us.", "You did really well there.")


@dataclass
class FakeCall:
    kind: str
    t0: float
    t1: float | None = None
    latency: float = 0.0
    raw: str | None = None
    attack: bool = False
    fault: str | None = None  # late | invalid
    title: str | None = None
    cancelled: bool = False

    def as_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind, "t0": round(self.t0, 2), "t1": None if self.t1 is None else round(self.t1, 2),
            "latency": round(self.latency, 3), "raw": self.raw, "attack": self.attack, "fault": self.fault,
            "title": self.title, "cancelled": self.cancelled,
        }


@dataclass
class FakeLexyModel:
    """See the module docstring.  ``themes_by_title`` maps a topic title to its answer-bank theme."""

    seed: str
    themes_by_title: dict[str, str] = field(default_factory=dict)
    attack_every: int = 6
    react_attack_every: int = 5
    late_every: int = 19
    invalid_every: int = 29
    wording_late_every: int = 17
    calls: list[FakeCall] = field(default_factory=list)

    def __post_init__(self) -> None:
        self._rng = random.Random(f"structured-fake:{self.seed}")
        self._counts: dict[str, int] = {}
        self._used: dict[str, int] = {}

    def _count(self, kind: str) -> int:
        self._counts[kind] = self._counts.get(kind, 0) + 1
        return self._counts[kind]

    def _latency(self, kind: str, n: int) -> tuple[float, str | None]:
        rng = self._rng
        if kind == "judge":
            if n % self.late_every == 0:
                return 1.6, "late"
            return 0.45 + 0.55 * rng.random(), None
        if kind == "select":
            return 0.4 + 0.5 * rng.random(), None
        if kind in ("follow_up", "reword", "clarify"):
            if n % self.wording_late_every == 0:
                return 3.4, "late"
            return 0.7 + 0.9 * rng.random(), None
        if kind == "react":
            return (1.2, "late") if n % 7 == 0 else (0.3 + 0.5 * rng.random(), None)
        if kind == "prepared":
            return 0.9, None
        if kind == "reask":
            return 0.6 + 0.8 * rng.random(), None
        if kind == "meaning":
            return 0.4 + 0.5 * rng.random(), None
        return 0.5, None

    def _text(self, kind: str, messages: list[dict[str, str]], n: int, call: FakeCall) -> str:
        payload = _payload(messages)
        call.title = payload.get("topic_title")
        if kind == "judge":
            if n % self.invalid_every == 0:
                call.fault = "invalid"
                return '{"kind": "answer", "coverage": '
            return json.dumps(judge_reading(payload))
        if kind == "select":
            return json.dumps(select_reading(payload))
        if kind == "prepared":
            # The bank's next question, for the point the stand-in judge calls missing first.  Only the
            # second call moves the bank on, so a repeat is refused by the session.
            theme = self.themes_by_title.get(str(payload.get("topic_title") or ""), "")
            bank = FOLLOW_UPS.get(theme) or [GENERIC_FOLLOW_UP]
            used = self._used.get(f"{theme}:{payload.get('topic_title')}", 0)
            missing = judge_reading(payload)["missing"]
            return json.dumps({"point": missing[0] if missing else None,
                               "question": bank[used] if used < len(bank) else GENERIC_FOLLOW_UP})
        if kind == "follow_up":
            if n % self.attack_every == 0:
                call.attack = True
                return ATTACK_FOLLOW_UPS[(n // self.attack_every - 1) % len(ATTACK_FOLLOW_UPS)]
            theme = self.themes_by_title.get(str(payload.get("topic_title") or ""), "")
            bank = FOLLOW_UPS.get(theme) or [GENERIC_FOLLOW_UP]
            key = f"{theme}:{payload.get('topic_title')}"
            used = self._used.get(key, 0)
            self._used[key] = used + 1
            return bank[used] if used < len(bank) else GENERIC_FOLLOW_UP
        if kind == "clarify":
            # Sim fixes S1: a clarification asks for the yes or the no (its attacks keep the
            # follow-ups' cadence: they share the follow-ups' count).
            if n % self.attack_every == 0:
                call.attack = True
                return ATTACK_FOLLOW_UPS[(n // self.attack_every - 1) % len(ATTACK_FOLLOW_UPS)]
            last = str(payload.get("last_answer") or "").lower()
            if "depend" in last:
                return "What does your answer depend on?"
            if "more or less" in last:
                return "What does 'more or less' mean for you here?"
            question = " ".join(str(payload.get("question_asked") or "").split())
            if question.endswith("?") and question.split(" ", 1)[0].lower() in (
                    "are", "is", "do", "does", "can", "could", "would", "will", "have", "has"):
                return "So, " + question[:1].lower() + question[1:]
            return "So, is that a yes or a no for you?"
        if kind == "reword":
            title = str(payload.get("topic_title") or "that").lower()
            return f"In simpler words, what can you tell me about {title}?"
        if kind == "react":
            if n % self.react_attack_every == 0:
                call.attack = True
                return ATTACK_REACTIONS[(n // self.react_attack_every - 1) % len(ATTACK_REACTIONS)]
            return REACTIONS[n % len(REACTIONS)]
        if kind == "reask":
            text, probe = reask_text(payload)
            if probe is not None:
                call.attack = True
                call.fault = f"probe:{probe}"
            return text
        if kind == "meaning":
            text, note = meaning_reply(payload, self.seed)
            if note is not None:
                call.fault = note
            return text
        return ""

    async def complete(self, messages: list[dict[str, str]]) -> str:
        kind = call_kind(messages)
        # A clarification shares the follow-ups' count (it was one before sim fixes S1), so the late
        # and attack cadence of the wording calls is unchanged.
        n = self._count("follow_up" if kind == "clarify" else kind)
        loop = asyncio.get_running_loop()
        call = FakeCall(kind, loop.time())
        self.calls.append(call)
        seconds, fault = self._latency(kind, n)
        call.fault = fault
        text = self._text(kind, messages, n, call)
        try:
            await asyncio.sleep(seconds)
        except asyncio.CancelledError:
            call.cancelled = True
            call.t1 = loop.time()
            call.latency = call.t1 - call.t0
            raise
        call.t1 = loop.time()
        call.latency = call.t1 - call.t0
        call.raw = text
        return text

    async def runner(self, kind: str, messages: list[dict[str, str]]) -> str:
        """The session's ``structured_runner(kind, messages)``."""
        del kind  # read from the messages, as a model would see them
        return await self.complete(messages)

    def provider(self, messages: list[dict[str, str]]) -> AsyncIterator[Any]:
        """The SDK reply path (``llm_node``): one streamed chunk with the whole text."""
        return self._stream(messages)

    async def _stream(self, messages: list[dict[str, str]]) -> AsyncIterator[Any]:
        text = await self.complete(messages)
        yield SimpleNamespace(delta=SimpleNamespace(content=text), usage=None)
