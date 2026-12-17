"""Smoke tests for Lexy's face-line pool (``r1_face_lines``): it imports, it is inert while
``R1_LEXY_FACE_POOL`` is off, and one generation fills a pool that hands out a line.

Pure python: the model is a fake, nothing is synthesised, no network.  The full contract tests
are written separately against ``pr6-for-tester.md``.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_face_lines  # noqa: E402
from r1_face_lines import (  # noqa: E402
    FIXED_LINES,
    KIND_COUNTS,
    FaceLinePool,
    line_problem,
    start_face_pool,
    stop_face_pool,
)

GOOD = {
    "first": [
        "Your face has left the camera's frame. Could you move back into view?",
        "Could you shift back into the camera's frame, please?",
        "Asha, could you come back into the frame for me?",
        "Your face is out of the camera's frame. Please come back into view.",
    ],
    "repeat": [f"Could you move back into the camera's frame, step {word}?" for word in (
        "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
        "eleven", "twelve")],
    "past": [
        "Your face slipped out of frame for a moment. Please keep in view.",
        "Your face was out of the frame briefly. Please stay in frame.",
        "Your face left the frame for a second. Do keep in view, please.",
    ],
    "ack": ["Thank you.", "Thanks, that's perfect.", "Thanks so much.", "Thank you, that works."],
    "stalled": [
        "Your video has stopped reaching me. Could you check it's on?",
        "Your video seems to have frozen. Could you check your camera?",
    ],
}


class FakeRunner:
    def __init__(self, answer: str) -> None:
        self.answer = answer
        self.calls = 0

    async def __call__(self, messages):
        self.calls += 1
        return self.answer, 321


class TestSwitchOff(unittest.TestCase):
    def test_off_by_default_does_nothing(self) -> None:
        session = SimpleNamespace(session=SimpleNamespace(llm=object()))
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("R1_LEXY_FACE_POOL", None)
            with mock.patch.object(r1_face_lines, "step1_sight") as seam:
                self.assertIsNone(start_face_pool(session))
                seam.assert_not_called()
        self.assertFalse(hasattr(session, r1_face_lines.FACE_POOL_ATTR))
        stop_face_pool(session)  # never started: nothing to do, never raises

    def test_on_without_the_sight_feature_builds_nothing(self) -> None:
        session = SimpleNamespace(session=SimpleNamespace(llm=object()))
        with mock.patch.dict(os.environ, {"R1_LEXY_FACE_POOL": "on"}):
            self.assertIsNone(start_face_pool(session))
        self.assertFalse(hasattr(session, r1_face_lines.FACE_POOL_ATTR))


class TestFixedLines(unittest.TestCase):
    def test_every_fixed_line_passes_its_own_checks(self) -> None:
        for kind, lines in FIXED_LINES.items():
            self.assertEqual(len(lines), 3)
            for text in lines:
                self.assertIsNone(line_problem(kind, text), (kind, text))


class TestHappyPath(unittest.IsolatedAsyncioTestCase):
    async def test_one_generation_fills_the_pool_and_hands_out_a_line(self) -> None:
        runner = FakeRunner("```json\n" + json.dumps(GOOD) + "\n```")
        events: list[tuple[str, dict]] = []
        pool = FaceLinePool(
            runner=runner, first_name="Asha", log=lambda kind, **meta: events.append((kind, meta))
        )
        await pool.run(lambda: True)
        self.assertEqual(runner.calls, 1)
        self.assertEqual(pool.status, "ready")
        self.assertEqual(pool.counts(), dict(KIND_COUNTS))
        line = await pool.next("first", "episode-1")
        self.assertIsNotNone(line)
        self.assertEqual(line.source, "generated")
        self.assertIn(line.text, GOOD["first"])
        self.assertIn("r1_face_pool_ready", [kind for kind, _ in events])
        for _, meta in events:  # closed labels and counts only, never a line
            for value in meta.values():
                self.assertNotIn(value, [text for texts in GOOD.values() for text in texts])
        pool.close()
        await asyncio.sleep(0)


class TestStep1CameraRulesKeepEveryPoolLine(unittest.TestCase):
    """Step 1's camera rules (``r1_lexy_sight.sight_check`` in ``r1_guard.StreamGuard``) never
    rewrite or drop a pool line, fixed or sample, in any presence state or turn kind."""

    LINES = [(kind, text) for kind, texts in FIXED_LINES.items() for text in texts] + [
        (kind, text) for kind, texts in GOOD.items() for text in texts
    ]

    def test_the_stream_guard_says_every_line_as_it_would_without_the_rules(self) -> None:
        from r1_guard import GuardContext, StreamGuard
        from r1_lexy_sight import TRUTH, SightGuard

        for kind, text in self.LINES:
            plain = StreamGuard(GuardContext(phase="icebreaker", candidate_first_name="Asha"))
            expected = [*plain.feed(text), *plain.flush()]
            for key in TRUTH:
                for camera_turn in (False, True):
                    ctx = GuardContext(phase="icebreaker", candidate_first_name="Asha",
                                       sight=SightGuard(key, camera_turn))
                    guard = StreamGuard(ctx)
                    out = [*guard.feed(text), *guard.flush()]
                    self.assertEqual(out, expected, (kind, text, key, camera_turn))
                    self.assertEqual(guard.sight_hits, [], (kind, text, key, camera_turn))

    def test_the_seam_turns_the_rules_on_for_generated_lines(self) -> None:
        with mock.patch.dict(os.environ, {"R1_LEXY_SIGHT": "on"}):
            link = r1_face_lines.step1_sight(SimpleNamespace(_sight=SimpleNamespace(active=True)))
        self.assertTrue(link.switch_on)
        self.assertTrue(link.active())
        self.assertIn("sight", link.guard_fields)
        for kind, text in self.LINES:
            self.assertIsNone(line_problem(kind, text, guard_fields=link.guard_fields), text)
        # a line the camera rules would rewrite never enters the pool
        self.assertEqual(
            line_problem("first", "Your camera is off. Could you check it, please?",
                         guard_fields=link.guard_fields),
            r1_face_lines.REASON_SIGHT,
        )
        with mock.patch.dict(os.environ, {"R1_LEXY_SIGHT": "off"}):
            self.assertIs(r1_face_lines.step1_sight(SimpleNamespace()), r1_face_lines.SIGHT_NOT_ACTIVE)
        with mock.patch.dict(os.environ, {"R1_LEXY_SIGHT": "on"}):
            self.assertFalse(r1_face_lines.step1_sight(SimpleNamespace(_sight=None)).active())


if __name__ == "__main__":
    unittest.main()
