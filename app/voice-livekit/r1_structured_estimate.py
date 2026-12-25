"""Structured Lexy bots: the time estimate (design v3 section 2.4).

The worker's mirror of ``app/api/src/lib/r1/structured/estimate.ts``, tested against the same
fixture (``app/api/src/lib/r1/structured/__fixtures__/estimate-cases.json``).  Integer seconds.

    total = 60 (hello and introduction) + 60 if small talk + 10 per main-interview section
          + 30 (closing line) + the table below for every topic of every block

    seconds per topic   minimal  probing  deep_dive
    competency             90      240       420
    criteria               30       60        90
    open_ended             90      180       300

``estimate_script`` reads the API's ``ScriptV1`` shape (the fixture's); ``estimate_structured`` reads
the parsed worker context (``r1_structured_script.StructuredScript``).  Pure, no imports beyond the
standard library.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping

TOPIC_SECONDS: dict[str, dict[str, int]] = {
    "competency": {"minimal": 90, "probing": 240, "deep_dive": 420},
    "criteria": {"minimal": 30, "probing": 60, "deep_dive": 90},
    "open_ended": {"minimal": 90, "probing": 180, "deep_dive": 300},
}

ESTIMATE_HELLO_SECONDS = 60
ESTIMATE_SMALL_TALK_SECONDS = 60
ESTIMATE_SECTION_BRIDGE_SECONDS = 10
ESTIMATE_CLOSING_SECONDS = 30

DEPTH_ORDER = ("minimal", "probing", "deep_dive")


@dataclass(frozen=True)
class TopicEstimate:
    topic_id: str
    block: str  # intro | qualify | core | wrapup
    section_id: str | None
    seconds: int


@dataclass(frozen=True)
class ScriptEstimate:
    total_seconds: int
    fixed_seconds: int
    topics: tuple[TopicEstimate, ...]


def topic_estimate_seconds(kind: str, depth: str) -> int:
    """Seconds for one topic of ``kind`` at ``depth``; unknown values raise ``KeyError``."""
    return TOPIC_SECONDS[kind][depth]


def _total(fixed: int, topics: list[TopicEstimate]) -> ScriptEstimate:
    return ScriptEstimate(
        total_seconds=fixed + sum(topic.seconds for topic in topics),
        fixed_seconds=fixed,
        topics=tuple(topics),
    )


def estimate_script(script: Mapping[str, Any]) -> ScriptEstimate:
    """The estimate of a ``ScriptV1`` value (``estimateScript``)."""
    topics: list[TopicEstimate] = []

    def add(block: str, section_id: str | None, topic: Mapping[str, Any]) -> None:
        topics.append(
            TopicEstimate(str(topic["id"]), block, section_id, topic_estimate_seconds(topic["kind"], topic["depth"]))
        )

    for topic in script["intro"]["topics"]:
        add("intro", None, topic)
    for topic in script["qualifications"]["topics"]:
        add("qualify", None, topic)
    sections = script["core"]["sections"]
    for section in sections:
        for topic in section["topics"]:
            add("core", str(section["id"]), topic)
    for topic in script["wrapup"]["topics"]:
        add("wrapup", None, topic)
    fixed = (
        ESTIMATE_HELLO_SECONDS
        + (ESTIMATE_SMALL_TALK_SECONDS if script["intro"]["small_talk"] else 0)
        + ESTIMATE_SECTION_BRIDGE_SECONDS * len(sections)
        + ESTIMATE_CLOSING_SECONDS
    )
    return _total(fixed, topics)


def estimate_structured(script: Any) -> ScriptEstimate:
    """The same estimate for a parsed worker context (``StructuredScript``)."""
    topics: list[TopicEstimate] = []
    for topic in script.intro_topics:
        topics.append(TopicEstimate(topic.id, "intro", None, topic_estimate_seconds(topic.kind, topic.depth)))
    for topic in script.qualifications:
        topics.append(TopicEstimate(topic.id, "qualify", None, topic_estimate_seconds(topic.kind, topic.depth)))
    for section in script.sections:
        for topic in section.topics:
            topics.append(TopicEstimate(topic.id, "core", section.id, topic_estimate_seconds(topic.kind, topic.depth)))
    for topic in script.wrapup_topics:
        topics.append(TopicEstimate(topic.id, "wrapup", None, topic_estimate_seconds(topic.kind, topic.depth)))
    fixed = (
        ESTIMATE_HELLO_SECONDS
        + (ESTIMATE_SMALL_TALK_SECONDS if script.small_talk else 0)
        + ESTIMATE_SECTION_BRIDGE_SECONDS * len(script.sections)
        + ESTIMATE_CLOSING_SECONDS
    )
    return _total(fixed, topics)


def estimate_minutes(seconds: float) -> int:
    """Whole minutes shown for ``seconds``, rounded up (``estimateMinutes``)."""
    return (max(0, int(seconds)) + 59) // 60


def estimate_over_limit(total_seconds: float, max_minutes: int) -> bool:
    return total_seconds > max_minutes * 60


def downgrade(depth: str) -> str:
    """One depth level lighter (``deep_dive`` to ``probing`` to ``minimal``; ``minimal`` stays)."""
    index = DEPTH_ORDER.index(depth)
    return DEPTH_ORDER[max(0, index - 1)]
