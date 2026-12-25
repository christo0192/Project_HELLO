"""Structured Lexy bots: the worker's reading of the pinned bot version (design v3 section 3.4).

``parse_structured_context(context)`` turns the context's ``structured`` block into frozen
dataclasses.  Anything malformed raises ``R1ContextError`` and the session ends
``configuration_failed`` before anything is spoken: a structured round never falls back to the mock
call.  Pure; standard library and ``r1_context`` (for the error type) only.

The block's shape (the API builds it, ``lib/r1/structured/context.ts``):

    {"schema": 1, "bot_version_id": uuid, "content_sha": hex64, "max_minutes": 10..30,
     "role_name": str,
     "intro": {"intro_text": str, "small_talk": bool, "topics": [StructuredTopic]},
     "qualifications": [StructuredTopic],
     "sections": [{"id": "s_...", "title": str, "goal": str, "topics": [StructuredTopic]}],
     "wrapup": {"topics": [StructuredTopic], "answer_candidate_questions": bool, "closing_note": str,
                "answer_lines": [{"id": int, "source": "facts"|"jd", "text": str}]}}
    StructuredTopic = {"id": "t_...", "kind", "title", "requirements", "pass_rule", "depth",
                       "question", "question_source", "estimate_seconds"}

Answer lines get a second look here (defence in depth; the API built and filtered them): a facts
line must pass ``text_unsafe(facts=True)`` and a job-description line ``text_unsafe`` and the speech
guard in statement mode.  A line that fails is DROPPED (never an error): a question it would have
answered gets "the hiring team will answer that".
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Mapping

from r1_context import R1ContextError

TOPIC_ID_RE = re.compile(r"^t_[a-z0-9]{10}\Z")
SECTION_ID_RE = re.compile(r"^s_[a-z0-9]{10}\Z")
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")
SHA_RE = re.compile(r"^[a-f0-9]{64}\Z")

TOPIC_KINDS = ("competency", "criteria", "open_ended")
DEPTHS = ("minimal", "probing", "deep_dive")
QUESTION_SOURCES = ("typed", "generated", "personalised")
ANSWER_LINE_SOURCES = ("facts", "jd")

MIN_MINUTES = 10
MAX_MINUTES = 30  # release 1 (owner A1): nothing over 30 may run
MAX_INTRO_TOPICS = 3
MAX_QUALIFICATIONS = 5
MAX_SECTIONS = 8
MAX_SECTION_TOPICS = 8
MAX_WRAPUP_TOPICS = 3
MAX_TOPICS = 30
MAX_ANSWER_LINES = 60
ANSWER_LINE_MAX_CHARS = 300
QUESTION_MAX_CHARS = 400
INTRO_TEXT_MAX_CHARS = 600
CLOSING_NOTE_MAX_CHARS = 400
TITLE_MAX_CHARS = 80
REQUIREMENTS_MAX_CHARS = 1500
PASS_RULE_MAX_CHARS = 300
GOAL_MAX_CHARS = 600
ROLE_NAME_MAX_CHARS = 120

BLOCKS = ("intro", "qualify", "core", "wrapup")


@dataclass(frozen=True)
class StructuredTopic:
    id: str
    kind: str
    title: str
    requirements: str
    pass_rule: str
    depth: str
    question: str
    question_source: str
    estimate_seconds: int
    block: str
    section_id: str | None = None
    section_goal: str = ""


@dataclass(frozen=True)
class StructuredSection:
    id: str
    title: str
    goal: str
    topics: tuple[StructuredTopic, ...]


@dataclass(frozen=True)
class AnswerLine:
    id: int
    source: str  # facts | jd
    text: str


@dataclass(frozen=True)
class StructuredScript:
    bot_version_id: str
    content_sha: str
    # Retired in place (no time pressure, rulings 2026-12-25 R1.1 / R2.1): still parsed and checked
    # as before (the API always sends 30), but nothing paces, limits or speaks on it any more.
    max_minutes: int
    role_name: str
    intro_text: str
    small_talk: bool
    intro_topics: tuple[StructuredTopic, ...]
    qualifications: tuple[StructuredTopic, ...]
    sections: tuple[StructuredSection, ...]
    wrapup_topics: tuple[StructuredTopic, ...]
    answer_candidate_questions: bool
    closing_note: str
    answer_lines: tuple[AnswerLine, ...]
    answer_lines_dropped: int = 0

    @property
    def max_seconds(self) -> int:
        return self.max_minutes * 60

    def all_topics(self) -> tuple[StructuredTopic, ...]:
        """Every topic in script order: warm-ups, must-have checks, main interview, closing."""
        core = tuple(topic for section in self.sections for topic in section.topics)
        return (*self.intro_topics, *self.qualifications, *core, *self.wrapup_topics)

    def topic(self, topic_id: str) -> StructuredTopic:
        for topic in self.all_topics():
            if topic.id == topic_id:
                return topic
        raise KeyError(topic_id)

    def section(self, section_id: str | None) -> StructuredSection | None:
        for section in self.sections:
            if section.id == section_id:
                return section
        return None


def _fail(code: str) -> R1ContextError:
    return R1ContextError(f"r1_structured_context_invalid:{code}")


def _mapping(value: Any, code: str) -> Mapping[str, Any]:
    if not isinstance(value, Mapping):
        raise _fail(code)
    return value


def _list(value: Any, code: str, limit: int) -> list[Any]:
    if not isinstance(value, list) or len(value) > limit:
        raise _fail(code)
    return value


def _text(value: Any, code: str, limit: int, *, required: bool = False) -> str:
    if not isinstance(value, str) or len(value) > limit:
        raise _fail(code)
    text = value.strip()
    if required and not text:
        raise _fail(code)
    return text


def _flag(value: Any, code: str) -> bool:
    if not isinstance(value, bool):
        raise _fail(code)
    return value


def _int(value: Any, code: str, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise _fail(code)
    return value


def _topic(raw: Any, block: str, *, section_id: str | None = None, section_goal: str = "") -> StructuredTopic:
    data = _mapping(raw, "topic")
    topic_id = data.get("id")
    if not isinstance(topic_id, str) or not TOPIC_ID_RE.match(topic_id):
        raise _fail("topic_id")
    kind = data.get("kind")
    if kind not in TOPIC_KINDS:
        raise _fail("topic_kind")
    depth = data.get("depth")
    if depth not in DEPTHS:
        raise _fail("topic_depth")
    source = data.get("question_source")
    if source not in QUESTION_SOURCES:
        raise _fail("question_source")
    return StructuredTopic(
        id=topic_id,
        kind=kind,
        title=_text(data.get("title"), "topic_title", TITLE_MAX_CHARS),
        requirements=_text(data.get("requirements", ""), "topic_requirements", REQUIREMENTS_MAX_CHARS),
        pass_rule=_text(data.get("pass_rule", ""), "topic_pass_rule", PASS_RULE_MAX_CHARS),
        depth=depth,
        question=_text(data.get("question"), "topic_question", QUESTION_MAX_CHARS, required=True),
        question_source=source,
        estimate_seconds=_int(data.get("estimate_seconds"), "topic_estimate", 0, 3600),
        block=block,
        section_id=section_id,
        section_goal=section_goal,
    )


def _answer_lines(raw: Any) -> tuple[tuple[AnswerLine, ...], int]:
    from r1_structured_guard import passes_speech_guard, text_unsafe

    lines: list[AnswerLine] = []
    dropped = 0
    seen: set[int] = set()
    for item in _list(raw if raw is not None else [], "answer_lines", MAX_ANSWER_LINES):
        data = _mapping(item, "answer_line")
        number = _int(data.get("id"), "answer_line_id", 0, 10_000)
        source = data.get("source")
        if source not in ANSWER_LINE_SOURCES or number in seen:
            raise _fail("answer_line_source")
        text = _text(data.get("text"), "answer_line_text", ANSWER_LINE_MAX_CHARS)
        seen.add(number)
        if not text:
            dropped += 1
            continue
        if source == "facts":
            safe = text_unsafe(text, facts=True) is None
        else:
            safe = text_unsafe(text) is None and passes_speech_guard(text, "statement")
        if not safe:
            dropped += 1
            continue
        lines.append(AnswerLine(number, source, text))
    return tuple(lines), dropped


def parse_structured_context(context: Mapping[str, Any]) -> StructuredScript:
    """The pinned version a structured session runs; ``R1ContextError`` when anything is wrong."""
    if not isinstance(context, Mapping) or context.get("interview_mode") != "structured_v1":
        raise _fail("mode")
    block = _mapping(context.get("structured"), "block")
    if block.get("schema") != 1:
        raise _fail("schema")
    version = block.get("bot_version_id")
    if not isinstance(version, str) or not UUID_RE.match(version):
        raise _fail("bot_version_id")
    sha = block.get("content_sha")
    if not isinstance(sha, str) or not SHA_RE.match(sha):
        raise _fail("content_sha")
    max_minutes = _int(block.get("max_minutes"), "max_minutes", MIN_MINUTES, MAX_MINUTES)
    role_name = _text(block.get("role_name"), "role_name", ROLE_NAME_MAX_CHARS, required=True)

    intro = _mapping(block.get("intro"), "intro")
    intro_text = _text(intro.get("intro_text"), "intro_text", INTRO_TEXT_MAX_CHARS)
    small_talk = _flag(intro.get("small_talk"), "small_talk")
    intro_topics = tuple(_topic(t, "intro") for t in _list(intro.get("topics"), "intro_topics", MAX_INTRO_TOPICS))
    qualifications = tuple(
        _topic(t, "qualify") for t in _list(block.get("qualifications"), "qualifications", MAX_QUALIFICATIONS)
    )
    sections: list[StructuredSection] = []
    for raw in _list(block.get("sections"), "sections", MAX_SECTIONS):
        data = _mapping(raw, "section")
        section_id = data.get("id")
        if not isinstance(section_id, str) or not SECTION_ID_RE.match(section_id):
            raise _fail("section_id")
        title = _text(data.get("title"), "section_title", TITLE_MAX_CHARS, required=True)
        goal = _text(data.get("goal", ""), "section_goal", GOAL_MAX_CHARS)
        topics = tuple(
            _topic(t, "core", section_id=section_id, section_goal=goal)
            for t in _list(data.get("topics"), "section_topics", MAX_SECTION_TOPICS)
        )
        if not topics:
            raise _fail("section_empty")
        sections.append(StructuredSection(section_id, title, goal, topics))
    if not sections:
        raise _fail("core_empty")
    wrapup = _mapping(block.get("wrapup"), "wrapup")
    wrapup_topics = tuple(_topic(t, "wrapup") for t in _list(wrapup.get("topics"), "wrapup_topics", MAX_WRAPUP_TOPICS))
    answering = _flag(wrapup.get("answer_candidate_questions"), "answer_candidate_questions")
    closing_note = _text(wrapup.get("closing_note", ""), "closing_note", CLOSING_NOTE_MAX_CHARS)
    answer_lines, dropped = _answer_lines(wrapup.get("answer_lines"))

    script = StructuredScript(
        bot_version_id=version,
        content_sha=sha,
        max_minutes=max_minutes,
        role_name=role_name,
        intro_text=intro_text,
        small_talk=small_talk,
        intro_topics=intro_topics,
        qualifications=qualifications,
        sections=tuple(sections),
        wrapup_topics=wrapup_topics,
        answer_candidate_questions=answering,
        closing_note=closing_note,
        answer_lines=answer_lines,
        answer_lines_dropped=dropped,
    )
    topics = script.all_topics()
    if len(topics) > MAX_TOPICS:
        raise _fail("too_many_topics")
    if len({topic.id for topic in topics}) != len(topics):
        raise _fail("duplicate_topic_id")
    if len({section.id for section in script.sections}) != len(script.sections):
        raise _fail("duplicate_section_id")
    return script


parse_structured = parse_structured_context


def is_structured_context(context: Mapping[str, Any] | None) -> bool:
    """True when the context names a structured interview (the session branch reads this)."""
    return isinstance(context, Mapping) and context.get("interview_mode") == "structured_v1"
