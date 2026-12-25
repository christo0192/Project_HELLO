"""Slice S5: the worker's time estimate (``r1_structured_estimate.py``) mirrors the API estimate.

Design v3 section 2.4: ``estimateScript`` (``app/api/src/lib/r1/structured/estimate.ts``) and its
Python mirror are both tested against ``__fixtures__/estimate-cases.json``, read here from the
repository path.  A missing fixture FAILS (never skips).

Seconds per topic::

    kind         Light  Probing  Deep
    competency     90     240     420
    criteria       30      60      90
    open_ended     90     180     300

Fixed: hello and introduction 60; small talk 60 when on; each main-interview section bridge 10;
closing line 30.

Written by the independent test writer from the design.  Names the design does not fix are in the
ONE assumption block below.  Pure: bare python.
"""
from __future__ import annotations

import importlib
import json
import sys
import unittest
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parents[1]  # app/voice-livekit
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

FIXTURE = HERE.parent / "api" / "src" / "lib" / "r1" / "structured" / "__fixtures__" / "estimate-cases.json"

# =================================================================================================
# ASSUMPTIONS (names the design does not fix).  Align with the builder here, in one edit.
#
#   r1_structured_estimate.estimate_script(script)   -> total and per-topic seconds; ``script`` is
#       the ScriptV1 shape of the fixture (intro / qualifications / core.sections / wrapup).  The
#       result exposes ``total_seconds`` and ``topics`` (each with ``topic_id`` and ``seconds``),
#       as attributes or dict keys (the TypeScript ``ScriptEstimate``).
#   r1_structured_estimate.topic_estimate_seconds(kind, depth) -> int (the table above).
# If the builder's mirror reads the worker's context block instead of ScriptV1, ``estimate`` below
# converts the fixture script to that block once and calls it again (see ``_as_context``).
# =================================================================================================
MODULE = "r1_structured_estimate"
ESTIMATE_FN = "estimate_script"
TOPIC_FN = "topic_estimate_seconds"


def _module() -> Any:
    try:
        return importlib.import_module(MODULE)
    except ModuleNotFoundError as exc:
        if exc.name == MODULE:
            raise AssertionError(f"{MODULE}.py does not exist yet (slice S5, design 2.4 and 5.1)") from None
        raise


def _get(value: Any, name: str) -> Any:
    return value.get(name) if isinstance(value, dict) else getattr(value, name, None)


def _as_context(script: dict[str, Any]) -> dict[str, Any]:
    """The same script as the worker's context block (design 3.4): lists instead of wrappers."""
    def topic(t: dict[str, Any]) -> dict[str, Any]:
        return {"id": t["id"], "kind": t["kind"], "title": t["title"], "requirements": t["requirements"],
                "pass_rule": t["pass_rule"], "depth": t["depth"], "question": t["question"]["text"],
                "question_source": "typed"}
    return {
        "schema": 1,
        "intro": {"intro_text": script["intro"]["intro_text"], "small_talk": script["intro"]["small_talk"],
                  "topics": [topic(t) for t in script["intro"]["topics"]]},
        "qualifications": [topic(t) for t in script["qualifications"]["topics"]],
        "sections": [{"id": s["id"], "title": s["title"], "goal": s["goal"], "topics": [topic(t) for t in s["topics"]]}
                     for s in script["core"]["sections"]],
        "wrapup": {"topics": [topic(t) for t in script["wrapup"]["topics"]],
                   "answer_candidate_questions": script["wrapup"]["answer_candidate_questions"],
                   "closing_note": script["wrapup"]["closing_note"], "answer_lines": []},
    }


def estimate(script: dict[str, Any]) -> tuple[int, dict[str, int]]:
    fn = getattr(_module(), ESTIMATE_FN, None)
    if not callable(fn):
        raise AssertionError(f"{MODULE}.{ESTIMATE_FN} is missing (the mirror of estimateScript)")
    try:
        result = fn(script)
    except (KeyError, TypeError, AttributeError):
        result = fn(_as_context(script))
    total = _get(result, "total_seconds")
    topics = _get(result, "topics") or []
    per_topic = {str(_get(t, "topic_id")): int(_get(t, "seconds")) for t in topics}
    return int(total), per_topic


def load_cases() -> list[dict[str, Any]]:
    if not FIXTURE.is_file():
        raise AssertionError(f"shared fixture missing: {FIXTURE} (slice S2 writes it; design 2.4)")
    data = json.loads(FIXTURE.read_text(encoding="utf-8"))
    cases = data.get("cases") if isinstance(data, dict) else None
    if not cases:
        raise AssertionError(f"shared fixture has no cases: {FIXTURE}")
    return cases


TABLE = {
    "competency": {"minimal": 90, "probing": 240, "deep_dive": 420},
    "criteria": {"minimal": 30, "probing": 60, "deep_dive": 90},
    "open_ended": {"minimal": 90, "probing": 180, "deep_dive": 300},
}


class TestTheFixture(unittest.TestCase):
    def test_the_fixture_exists_with_named_cases_and_expectations(self) -> None:
        cases = load_cases()
        self.assertGreaterEqual(len(cases), 10)
        for case in cases:
            with self.subTest(case=case.get("name")):
                self.assertEqual(sorted(case), ["expected", "name", "script"])
                self.assertIsInstance(case["expected"]["total_seconds"], int)
                self.assertIsInstance(case["expected"]["topic_seconds"], dict)

    def test_the_fixture_reaches_thirty_minutes_and_has_the_boundaries(self) -> None:
        names = {case["name"] for case in load_cases()}
        self.assertIn("exactly_ten_minutes", names)
        self.assertIn("exactly_thirty_minutes", names)
        by_name = {case["name"]: case for case in load_cases()}
        self.assertEqual(by_name["exactly_ten_minutes"]["expected"]["total_seconds"], 600)
        self.assertEqual(by_name["exactly_thirty_minutes"]["expected"]["total_seconds"], 1800)

    def test_the_fixture_agrees_with_the_design_table(self) -> None:
        # The fixture is the contract; this recomputes it from section 2.4, so a fixture edit that
        # drifts from the design is caught on the worker side too.
        for case in load_cases():
            script = case["script"]
            topics = [*script["intro"]["topics"], *script["qualifications"]["topics"],
                      *(t for s in script["core"]["sections"] for t in s["topics"]), *script["wrapup"]["topics"]]
            fixed = 60 + (60 if script["intro"]["small_talk"] else 0) + 10 * len(script["core"]["sections"]) + 30
            with self.subTest(case=case["name"]):
                self.assertEqual(
                    fixed + sum(TABLE[t["kind"]][t["depth"]] for t in topics), case["expected"]["total_seconds"]
                )


class TestTheEstimateMirror(unittest.TestCase):
    def test_every_fixture_case_total(self) -> None:
        _module()
        for case in load_cases():
            with self.subTest(case=case["name"]):
                total, _per_topic = estimate(case["script"])
                self.assertEqual(total, case["expected"]["total_seconds"])

    def test_every_fixture_case_per_topic(self) -> None:
        _module()
        for case in load_cases():
            with self.subTest(case=case["name"]):
                _total, per_topic = estimate(case["script"])
                for topic_id, seconds in case["expected"]["topic_seconds"].items():
                    self.assertEqual(per_topic.get(topic_id), seconds, topic_id)

    def test_the_seconds_per_topic_table(self) -> None:
        fn = getattr(_module(), TOPIC_FN, None)
        self.assertTrue(callable(fn), f"{MODULE}.{TOPIC_FN} is missing")
        for kind, depths in TABLE.items():
            for depth, seconds in depths.items():
                with self.subTest(kind=kind, depth=depth):
                    self.assertEqual(fn(kind, depth), seconds)

    def test_the_module_is_pure(self) -> None:
        _module()
        source = (HERE / f"{MODULE}.py").read_text(encoding="utf-8")
        for banned in ("import livekit", "from livekit", "import phone", "from phone", "import agent",
                       "from agent", "import persistence", "from persistence"):
            self.assertNotIn(banned, source)


if __name__ == "__main__":
    unittest.main()
