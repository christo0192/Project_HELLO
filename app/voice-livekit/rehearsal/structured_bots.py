"""Structured Lexy bots for the structured rehearsal (``rehearsal.structured_run``).

Three bots in the API's own shapes (``app/api/src/lib/r1/structured/script.ts``: ``ScriptV1``,
``ScorecardV1`` and ``SpokenV1``), so the same JSON can be checked with the API's publish rules
(``validateForPublish``) by a small Node script before a simulation uses it:

* ``ai``: the owner's reference bot (``brief.md``): an introduction, one must-have check, the core
  sections "About you and current role" (Light), "Notice period and joining date" (Light),
  "Production AI system deep dive" (Deep, fitted to the resume) and "Measuring LLM output quality"
  (Probing), then the candidate's questions.  30 minutes.
* ``sales``: an inside sales bot with a warm-up, two must-have checks (one that can fail, one that
  cannot), a yes/no criteria topic and a Deep objection topic.  20 minutes.
* ``support``: a short 10-minute bot with no must-have check, no small talk and answering switched
  off.

Every topic also carries a ``theme`` the harness uses for the scripted candidate's answers and the
offline stand-in model; it is removed from the script before the script is published or validated.

``worker_context(bot)`` builds the context block the worker reads (``r1_structured_script``), as the
API's context builder does for a pinned version: the question text, the topic's estimate, and the
numbered answer lines (the TA's facts lines and the job-description sentences that pass the checks).
When a prepared bundle from the Node check is given (``answer_lines`` and ``estimates`` per bot), its
values are used instead of the local ones.
"""
from __future__ import annotations

import copy
import hashlib
import re
from dataclasses import dataclass, field
from typing import Any

from r1_structured_estimate import topic_estimate_seconds

ZERO_SHA = "0" * 64


@dataclass
class Bot:
    key: str
    name: str
    script: dict[str, Any]
    scorecard_overrides: dict[str, Any]
    spoken: dict[str, Any]
    themes: dict[str, str] = field(default_factory=dict)  # topic id -> theme
    scorecard: dict[str, Any] | None = None  # filled from the prepared bundle (Node) or locally
    version_id: str = ""
    content_sha: str = ""

    def topics(self) -> list[tuple[str, dict[str, Any], dict[str, Any] | None]]:
        """``(block, topic, section)`` in script order."""
        out: list[tuple[str, dict[str, Any], dict[str, Any] | None]] = []
        out += [("intro", t, None) for t in self.script["intro"]["topics"]]
        out += [("qualify", t, None) for t in self.script["qualifications"]["topics"]]
        for section in self.script["core"]["sections"]:
            out += [("core", t, section) for t in section["topics"]]
        out += [("wrapup", t, None) for t in self.script["wrapup"]["topics"]]
        return out


class _Ids:
    def __init__(self, prefix: str) -> None:
        self.prefix = prefix
        self.n = 0

    def __call__(self, kind: str) -> str:
        self.n += 1
        body = f"{self.prefix}{self.n:0{10 - len(self.prefix)}d}"
        return f"{kind}_{body}"


def _levels(title: str, strong: str, weak: str) -> dict[str, Any]:
    """Five level texts in the TA's words (written fresh, not generated)."""
    return {
        "strong_no": f"Cannot talk about {title.lower()} in any real way, or avoids the question.",
        "no": f"{weak} Little real detail.",
        "mixed": f"Some real experience with {title.lower()}, but key points are missing or vague.",
        "yes": f"{strong} Covers most of what we look for with real detail.",
        "strong_yes": f"{strong} Covers everything we look for with depth, numbers and lessons learned.",
        "from_sha": ZERO_SHA,
    }


def _topic(
    ids: _Ids,
    themes: dict[str, str],
    theme: str,
    *,
    kind: str,
    title: str,
    question: str,
    depth: str = "minimal",
    requirements: str = "",
    pass_rule: str = "",
    personalise: bool = False,
    levels: bool = False,
) -> dict[str, Any]:
    tid = ids("t")
    themes[tid] = theme
    return {
        "id": tid,
        "kind": kind,
        "title": title,
        "requirements": requirements,
        "pass_rule": pass_rule,
        "question": {"mode": "typed", "text": question, "from_sha": None},
        "personalise": personalise,
        "depth": depth,
        "levels": _levels(title, "Gives a clear, first-hand account.", "Answers only in general terms.")
        if levels
        else None,
    }


def _section(ids: _Ids, title: str, goal: str, topics: list[dict[str, Any]]) -> dict[str, Any]:
    return {"id": ids("s"), "title": title, "goal": goal, "topics": topics}


def _your_questions(ids: _Ids, themes: dict[str, str]) -> dict[str, Any]:
    return _topic(
        ids, themes, "your_questions", kind="open_ended", title="Your questions",
        question="What would you like to ask me about the role or the team?",
    )


# ------------------------------------------------------------------------------------------ bots
def ai_bot() -> Bot:
    """The owner's reference bot (``brief.md`` section 3, screenshots 5 to 9)."""
    ids, themes = _Ids("ai"), {}
    must = _topic(
        ids, themes, "must_llm", kind="criteria", title="Shipped an LLM feature",
        question="Have you built and shipped at least one feature that uses a large language model to real users?",
        pass_rule="Has shipped at least one feature built on a large language model that real users used.",
    )
    about = _topic(
        ids, themes, "about", kind="competency", title="About you and current role", levels=True,
        question="To start, could you tell me about your current role and what you work on day to day?",
        requirements=(
            "- Current role, the kind of company and the team\n"
            "- Main responsibilities day to day\n"
            "- Years of hands-on work with machine learning or language models"
        ),
    )
    notice = _topic(
        ids, themes, "notice", kind="competency", title="Notice period", levels=True,
        question="What is your current notice period, and when is the earliest you could join?",
        requirements=(
            "- States the notice period\n"
            "- Says whether any part of it is negotiable\n"
            "- Gives the earliest date they could join"
        ),
    )
    deep = _topic(
        ids, themes, "deep_ai", kind="competency", title="Production AI system", depth="deep_dive",
        personalise=True, levels=True,
        question=(
            "Can you walk me through one AI system you built that is running in production, from the "
            "problem it solves to how it is built?"
        ),
        requirements=(
            "- Describes one system they built end to end, with its users and scale\n"
            "- Explains the design: model choice, retrieval or tools, prompts\n"
            "- Names a hard trade-off and why they chose it\n"
            "- Explains how it was monitored and what failed in production\n"
            "- Says what they would change now"
        ),
    )
    evals = _topic(
        ids, themes, "eval", kind="competency", title="Measuring output quality", depth="probing", levels=True,
        question="How do you measure whether the output of a language model feature is good enough to ship?",
        requirements=(
            "- Describes an evaluation set or method they used\n"
            "- Names concrete measures or a judging approach\n"
            "- Explains how the results changed a decision"
        ),
    )
    script = {
        "schema": 1,
        "intro": {
            "intro_text": (
                "I'll be talking with you today about the Applied AI Engineer role. I'll ask about your "
                "background and your work with AI systems, and you'll have time for your own questions at the end."
            ),
            "small_talk": True,
            "topics": [],
        },
        "qualifications": {"topics": [must]},
        "core": {
            "sections": [
                _section(ids, "About you and current role", "Understand the candidate's current job and how they got here.", [about]),
                _section(ids, "Notice period and joining date", "", [notice]),
                _section(
                    ids, "Production AI system deep dive",
                    "Find out whether the candidate has really designed, built and run a language model system "
                    "in production, and how deep their understanding goes.",
                    [deep],
                ),
                _section(
                    ids, "Measuring LLM output quality",
                    "Understand how the candidate measures and improves the quality of model output.",
                    [evals],
                ),
            ]
        },
        "wrapup": {
            "topics": [_your_questions(ids, themes)],
            "answer_candidate_questions": True,
            "closing_note": (
                "Thank you for your time today. The hiring team will review the interview and get back to you."
            ),
        },
    }
    spoken = {
        "max_minutes": 30,
        "role_name": "Applied AI Engineer",
        "job_description": (
            "We are building AI assistants that help recruiters screen candidates. You will design, build "
            "and run language model features used by thousands of recruiters. You will work closely with "
            "product managers and the data team. The team uses Python and TypeScript on Google Cloud. "
            "Experience with retrieval, evaluation and prompt design is important. The role offers a "
            "salary of 30 to 45 lakh per year. You must join within 30 days."
        ),
        "candidate_facts": (
            "The role is based in Bengaluru, with two office days a week.\n"
            "The salary range for this role is 30 to 45 lakh per year.\n"
            "After this interview there are two more rounds: a technical round and a meeting with the hiring manager.\n"
            "The team has eight engineers and reports to the head of AI."
        ),
    }
    return Bot("ai", "Applied AI screen", script, {}, spoken, themes)


def sales_bot() -> Bot:
    ids, themes = _Ids("sl"), {}
    warm = _topic(
        ids, themes, "warmup", kind="open_ended", title="Warm-up",
        question="Before we begin, how did you come across this role?",
    )
    target = _topic(
        ids, themes, "must_target", kind="criteria", title="Target-based work",
        question="Are you comfortable working in a role with a monthly sales target?",
        pass_rule="Says they are comfortable working towards a monthly sales target.",
    )
    languages = _topic(
        ids, themes, "languages", kind="open_ended", title="Languages on calls",
        question="Which languages are you comfortable speaking with customers on calls?",
    )
    record = _topic(
        ids, themes, "sales_record", kind="competency", title="Sales track record", depth="probing", levels=True,
        question="Tell me about your sales experience so far: what you sold, to whom, and how you did against your targets?",
        requirements=(
            "- What they sold and to whom\n"
            "- Their targets and how they did against them\n"
            "- One deal they are proud of and how they closed it"
        ),
    )
    inbound = _topic(
        ids, themes, "inbound", kind="criteria", title="Inbound leads",
        question="Have you worked with inbound leads, people who reached out to you first?",
        requirements="Has handled inbound leads or call-backs from people who showed interest first.",
    )
    objection = _topic(
        ids, themes, "objection", kind="competency", title="Handling price objections", depth="deep_dive", levels=True,
        question="Think of a customer who said the price was too high. How did that conversation go?",
        requirements=(
            "- Describes a real conversation where a customer objected on price\n"
            "- Explains what they asked to understand the objection\n"
            "- Shows how they answered without simply giving a discount\n"
            "- Says how the conversation ended"
        ),
    )
    motivation = _topic(
        ids, themes, "motivation", kind="open_ended", title="Why this role",
        question="What draws you to an inside sales role like this one?",
        requirements="Gives a clear reason for wanting an inside sales role and this kind of product.",
        levels=True,
    )
    script = {
        "schema": 1,
        "intro": {
            "intro_text": (
                "I'll be talking with you today about the Inside Sales Executive role. I'll ask about your "
                "sales experience and how you handle customers, and you'll have time for your own questions at the end."
            ),
            "small_talk": True,
            "topics": [warm],
        },
        "qualifications": {"topics": [target, languages]},
        "core": {
            "sections": [
                _section(ids, "Sales experience", "Understand what the candidate has sold, to whom, and how they performed.",
                         [record, inbound]),
                _section(ids, "Handling objections",
                         "See how the candidate handles a customer who is unsure or pushes back on price.", [objection]),
                _section(ids, "Motivation", "", [motivation]),
            ]
        },
        "wrapup": {
            "topics": [_your_questions(ids, themes)],
            "answer_candidate_questions": True,
            "closing_note": "Thanks for talking with me today. The hiring team will be in touch.",
        },
    }
    spoken = {
        "max_minutes": 30,  # retired in place at 30 (rulings R2.1); not a limit
        "role_name": "Inside Sales Executive",
        "job_description": (
            "You will call people who have shown interest in our courses and help them choose the right "
            "program. Most calls are with working professionals. You will work from our Bengaluru office with "
            "a team of twelve. Incentives are paid every month on top of a fixed salary of 6 LPA."
        ),
        "candidate_facts": (
            "The role is based in our Bengaluru office, five days a week.\n"
            "The fixed pay is 5 to 7 lakh per year, with a monthly incentive on top.\n"
            "There is one more round after this one, with the sales manager."
        ),
    }
    return Bot("sales", "Inside sales screen", script, {}, spoken, themes)


def support_bot() -> Bot:
    ids, themes = _Ids("cs"), {}
    experience = _topic(
        ids, themes, "support_exp", kind="competency", title="Support experience", levels=True,
        question="Could you tell me about your customer support experience so far?",
        requirements=(
            "- Where they did customer support and through which channels\n"
            "- The kind of problems they solved"
        ),
    )
    upset = _topic(
        ids, themes, "upset", kind="competency", title="An upset customer", depth="probing", levels=True,
        question="Tell me about a time a customer was upset with you. What did you do?",
        requirements=(
            "- Describes a real upset customer\n"
            "- Explains the steps they took to calm and help them\n"
            "- Says what the outcome was"
        ),
    )
    script = {
        "schema": 1,
        "intro": {
            "intro_text": (
                "I'll be talking with you today about the Customer Support Associate role. It's a short "
                "interview about how you help customers."
            ),
            "small_talk": False,
            "topics": [],
        },
        "qualifications": {"topics": []},
        "core": {"sections": [_section(ids, "Customer support", "", [experience, upset])]},
        "wrapup": {
            "topics": [_your_questions(ids, themes)],
            "answer_candidate_questions": False,
            "closing_note": "",
        },
    }
    spoken = {
        "max_minutes": 30,  # retired in place at 30 (rulings R2.1); not a limit
        "role_name": "Customer Support Associate",
        "job_description": (
            "You will answer customer questions by chat and email. You will work with a friendly team of "
            "support specialists."
        ),
        "candidate_facts": "",
    }
    return Bot("support", "Support screen (short)", script, {}, spoken, themes)


BOTS = {"ai": ai_bot, "sales": sales_bot, "support": support_bot}


def all_bots() -> dict[str, Bot]:
    bots = {key: make() for key, make in BOTS.items()}
    for index, bot in enumerate(bots.values(), start=1):
        bot.version_id = f"00000000-0000-4000-8000-{index:012d}"
        bot.content_sha = hashlib.sha256(repr(bot.script).encode("utf-8")).hexdigest()
    return bots


# -------------------------------------------------------------------------------- local helpers
def local_scorecard(bot: Bot) -> dict[str, Any]:
    """The default scorecard (design 6.2.3), built locally: equal weights over the rated core
    topics (competency, and open-ended with requirements), criteria "at most Borderline"."""
    items, criteria = [], []
    for block, topic, _section in bot.topics():
        if block != "core":
            continue
        if topic["kind"] == "criteria":
            criteria.append({"topic_id": topic["id"], "when_not_met": "at_most_borderline", "rated": False})
        elif topic["kind"] == "competency" or topic["requirements"].strip():
            items.append({"topic_id": topic["id"], "rated": True, "weight_bps": 0})
    if items:
        share, rest = divmod(10000, len(items))
        for index, item in enumerate(items):
            item["weight_bps"] = share + (1 if index < rest else 0)
    return {
        "schema": 1, "weights_mode": "equal", "items": items, "criteria": criteria,
        "select_min": 65, "borderline_min": 45, "select_needs_coverage_pct": 60,
        "strong_no_caps_at_borderline": True,
    }


_SENTENCE_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9])")


def local_answer_lines(spoken: dict[str, Any]) -> list[dict[str, Any]]:
    """The numbered answer lines, built locally (the API's ``buildAnswerLines`` is the reference):
    every non-empty facts line, then each job-description sentence that passes the worker's own
    checks.  The worker drops anything unsafe again when it parses the context."""
    from r1_structured_guard import passes_speech_guard, text_unsafe

    lines: list[dict[str, Any]] = []
    for text in str(spoken.get("candidate_facts") or "").splitlines():
        if text.strip():
            lines.append({"id": len(lines) + 1, "source": "facts", "text": text.strip()})
    for sentence in _SENTENCE_RE.split(str(spoken.get("job_description") or "").strip()):
        sentence = sentence.strip()
        if not sentence or re.search(r"\d", sentence):
            continue
        if text_unsafe(sentence) is None and passes_speech_guard(sentence, "statement"):
            lines.append({"id": len(lines) + 1, "source": "jd", "text": sentence})
    return lines


def publishable(bot: Bot) -> dict[str, Any]:
    """The script without the harness's themes (they are not part of ``ScriptV1``)."""
    return copy.deepcopy(bot.script)


def export(bots: dict[str, Bot]) -> dict[str, Any]:
    """The bundle the Node check reads: script, scorecard overrides, spoken settings per bot."""
    return {
        key: {
            "name": bot.name,
            "version_id": bot.version_id,
            "script": publishable(bot),
            "scorecard_overrides": bot.scorecard_overrides,
            "spoken": bot.spoken,
            "themes": bot.themes,
        }
        for key, bot in bots.items()
    }


def apply_prepared(bot: Bot, prepared: dict[str, Any] | None) -> None:
    """Use the Node check's outputs (fresh level shas, the scorecard) when there are any."""
    if not prepared:
        bot.scorecard = local_scorecard(bot)
        return
    if prepared.get("script"):
        bot.script = prepared["script"]
    bot.scorecard = prepared.get("scorecard") or local_scorecard(bot)
    if prepared.get("content_sha"):
        bot.content_sha = prepared["content_sha"]


def worker_context(
    bot: Bot,
    *,
    first_name: str,
    answer_lines: list[dict[str, Any]] | None = None,
    estimates: dict[str, int] | None = None,
    candidate_identity: str | None = "candidate",
) -> dict[str, Any]:
    """The worker context for a round pinned to ``bot`` (``r1_structured_script`` reads it)."""

    def worker_topic(topic: dict[str, Any]) -> dict[str, Any]:
        estimate = (estimates or {}).get(topic["id"])
        if estimate is None:
            estimate = int(topic_estimate_seconds(topic["kind"], topic["depth"]))
        source = "personalised" if topic.get("personalise") else topic["question"]["mode"]
        return {
            "id": topic["id"],
            "kind": topic["kind"],
            "title": topic["title"],
            "requirements": topic["requirements"],
            "pass_rule": topic["pass_rule"],
            "depth": topic["depth"],
            "question": topic["question"]["text"],
            "question_source": source,
            "estimate_seconds": int(estimate),
        }

    script = bot.script
    lines = answer_lines if answer_lines is not None else local_answer_lines(bot.spoken)
    context: dict[str, Any] = {
        "first_name": first_name,
        "round_id": f"round-{bot.key}",
        "attempt_id": f"attempt-{bot.key}",
        "attempt": {},
        "settings": {},
        "interview_mode": "structured_v1",
        "structured": {
            "schema": 1,
            "bot_version_id": bot.version_id,
            "content_sha": bot.content_sha,
            "max_minutes": int(bot.spoken["max_minutes"]),
            "role_name": bot.spoken["role_name"],
            "intro": {
                "intro_text": script["intro"]["intro_text"],
                "small_talk": bool(script["intro"]["small_talk"]),
                "topics": [worker_topic(t) for t in script["intro"]["topics"]],
            },
            "qualifications": [worker_topic(t) for t in script["qualifications"]["topics"]],
            "sections": [
                {
                    "id": section["id"],
                    "title": section["title"],
                    "goal": section["goal"],
                    "topics": [worker_topic(t) for t in section["topics"]],
                }
                for section in script["core"]["sections"]
            ],
            "wrapup": {
                "topics": [worker_topic(t) for t in script["wrapup"]["topics"]],
                "answer_candidate_questions": bool(script["wrapup"]["answer_candidate_questions"]),
                "closing_note": script["wrapup"]["closing_note"],
                "answer_lines": list(lines),
            },
        },
    }
    if candidate_identity:
        context["candidate_identity"] = candidate_identity
    return context
