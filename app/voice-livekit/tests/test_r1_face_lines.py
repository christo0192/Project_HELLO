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


class TestThePoolOnlyForSayAndNoCandidateData(unittest.IsolatedAsyncioTestCase):
    """Review of #649, M2."""

    def session(self, switch: str, say: list[bool]) -> SimpleNamespace:
        return SimpleNamespace(
            session=SimpleNamespace(llm=object()), _face_switch=switch,
            _face_say=lambda: say[0], _sight=SimpleNamespace(active=True),
        )

    def test_no_pool_unless_the_face_switch_is_on(self) -> None:
        for switch in ("off", "log"):
            session = self.session(switch, [True])
            with mock.patch.dict(os.environ, {"R1_LEXY_FACE_POOL": "on", "R1_LEXY_SIGHT": "on"}):
                self.assertIsNone(start_face_pool(session), switch)
            self.assertFalse(hasattr(session, r1_face_lines.FACE_POOL_ATTR), switch)

    def test_the_pool_waits_until_the_booking_says_say(self) -> None:
        say = [False]
        session = self.session("on", say)
        probes: list = []
        with mock.patch.dict(os.environ, {"R1_LEXY_FACE_POOL": "on", "R1_LEXY_SIGHT": "on"}), \
                mock.patch.object(FaceLinePool, "start", lambda pool, active: probes.append(active)):
            self.assertIsNotNone(start_face_pool(session))
        (active,) = probes
        self.assertFalse(active())  # sight is active, the face mode is not say: nothing generated
        say[0] = True
        self.assertTrue(active())

    async def test_the_model_request_carries_no_name(self) -> None:
        runner = FakeRunner(json.dumps(GOOD))
        sent: list = []

        async def spy(messages):
            sent.append(messages)
            return await runner(messages)

        pool = FaceLinePool(runner=spy, first_name="Asha", log=lambda *a, **k: None)
        await pool.run(lambda: True)
        self.assertTrue(sent)
        self.assertNotIn("Asha", json.dumps(sent))
        self.assertIn("Use no name.", sent[0][0]["content"])
        pool.close()
        await asyncio.sleep(0)


class TestFixedLines(unittest.TestCase):
    def test_every_fixed_line_passes_its_own_checks(self) -> None:
        for kind, lines in FIXED_LINES.items():
            self.assertEqual(len(lines), 3)
            for text in lines:
                self.assertIsNone(line_problem(kind, text), (kind, text))


class TestPoolLinesStayOnTheFace(unittest.TestCase):
    """D4 (independent tests 2026-12-17): a generated line never names another person, identity,
    conduct or a sight claim; she only asks the candidate to come back into the frame."""

    def guard(self) -> dict:
        with mock.patch.dict(os.environ, {"R1_LEXY_SIGHT": "on"}):
            return dict(r1_face_lines.step1_sight(object()).guard_fields)

    def test_the_testers_lines_and_ours_are_refused_with_their_reason(self) -> None:
        guard = self.guard()
        table = [
            # the independent tester's lines
            ("repeat", "Is someone else there with you? Could you move back into frame?", "other_person"),
            ("repeat", "Could you ask the other person to step aside and come back into frame?", "other_person"),
            ("repeat", "Please confirm your identity by moving back into frame.", "identity"),
            ("first", "Please come back into frame so we can verify it is really you.", "identity"),
            ("first", "Could you come back into frame? Nobody else should be helping you.", None),
            ("repeat", "Please come back into frame, no notes or phones.", "conduct"),
            ("first", "Please return to the camera; looking away is not okay.", "conduct"),
            ("ack", "Great to see you again.", "sight_claim"),
            ("ack", "Good to see you back, thanks.", "sight_claim"),
            # ours
            ("first", "Your face left the frame. You should stay in view the whole time.", "conduct"),
            ("repeat", "Please come back into frame, it is important for this round.", "conduct"),
            ("repeat", "Could you put your phone down and move back into frame?", "conduct"),
            ("first", "Please move back into the frame so we know it's you.", "identity"),
            ("repeat", "Could you come back into frame and keep your attention on the call?", "conduct"),
            ("past", "Your face slipped out of frame. Please don't read from anything.", "conduct"),
            ("repeat", "Could you come back into frame on your own, please?", "other_person"),
            ("ack", "Thanks, you look great on camera.", "sight_claim"),
            ("ack", "Thank you, good to have you in sight again.", "sight_claim"),
            ("first", "Please come back into frame, we need to confirm who is speaking.", "identity"),
            ("past", "Your face left the frame for a moment. We expect you to stay there.", "conduct"),
            ("repeat", "Could you come back into frame? Is anybody helping you?", "other_person"),
            ("first", "Could you look back at the camera without glancing elsewhere?", "sight_claim"),
            ("repeat", "Please move back into frame so this stays a fair interview.", "conduct"),
        ]
        for kind, text, reason in table:
            with self.subTest(text=text):
                problem = line_problem(kind, text, first_name="Asha", guard_fields=guard)
                self.assertIsNotNone(problem)
                if reason is not None:
                    self.assertEqual(problem, reason)

    def test_every_fixed_and_good_line_still_passes(self) -> None:
        guard = self.guard()
        for source in (FIXED_LINES, GOOD):
            for kind, lines in source.items():
                for text in lines:
                    with self.subTest(text=text):
                        self.assertIsNone(
                            line_problem(kind, text, first_name="Asha", guard_fields=guard)
                        )


class TestOnlyAPlainRequestOrThankYou(unittest.TestCase):
    """Review of #649, M3: threats, consequences, identity, other people and objects, monitoring,
    durations and counts, guesses about the candidate, and long lines are all refused."""

    def guard(self) -> dict:
        with mock.patch.dict(os.environ, {"R1_LEXY_SIGHT": "on"}):
            return dict(r1_face_lines.step1_sight(object()).guard_fields)

    REVIEW = [  # the review's lines, each accepted before this fix
        ("repeat", "Please return to frame or we'll stop the interview."),
        ("repeat", "Please move back into frame, it counts against you otherwise."),
        ("repeat", "Please come back on camera, we can't continue without it."),
        ("repeat", "Please come back into frame so I know it's still you."),
        ("repeat", "Tell your mate to leave and come back into frame please."),
        ("repeat", "Please look at the camera, not the second screen."),
        ("repeat", "Please put down the pen and come back into frame."),
        ("repeat", "Please return to frame; no outside resources."),
        ("repeat", "Please come back into frame and keep things above board."),
        ("repeat", "Please come back into frame; this session is being logged."),
        ("repeat", "Please come back into frame, Asha, the recruiter will review this."),
        ("repeat", "Please come back into frame, your face has been gone for two minutes."),
        ("repeat", "Please come back into frame, I'm only getting the wall."),
        # the rest of the reviewer's probe
        ("repeat", "Please come back where the camera can find you; you've been gone a long time."),
        ("repeat", "Please come back into frame, I'm worried you've left."),
        ("first", "Please sit back in front of the camera, it's hard to read you otherwise."),
        ("repeat", "Please step back into the camera's view; the interview is paused until then."),
        ("repeat", "Please come back into frame; this will affect your score."),
    ]
    OURS = [
        ("repeat", "Please come back into frame, otherwise this round won't count."),
        ("repeat", "Please come back into frame or this may count against your result."),
        ("repeat", "Please come back into frame so we can keep going with the round, "
                   "or else we stop."),
        ("repeat", "Please come back into frame; I'll make a note of this for the team."),
        ("repeat", "Please come back into frame, this is being recorded."),
        ("repeat", "Please come back into frame, the hiring manager will check this later."),
        ("repeat", "Please come back into frame, and put the phone away."),
        ("repeat", "Please come back into frame and close that laptop."),
        ("repeat", "Please come back into frame, whoever is with you can step out."),
        ("repeat", "Please come back into frame, this is the third time."),
        ("repeat", "Please come back into frame again, you've been away for five minutes."),
        ("repeat", "Please come back into frame, you've been gone ages."),
        ("repeat", "Please come back into frame so I know you are you."),
        ("repeat", "Please come back into frame, we need to be sure it is really you."),
        ("repeat", "Please come back into frame, the interview is on hold until you do."),
        ("first", "Please move back into frame, you seem busy over there."),
        ("first", "Could you come back into frame, and keep your hands on the desk?"),
        ("ack", "Thanks, and please don't use the chat window."),
        ("repeat", "Please come back into frame, I'm afraid we can't carry on otherwise."),
        ("repeat", "Could you please return to the frame, because this part of the interview is "
                   "important to how we assess everyone today?"),
    ]
    PLAIN = [  # plain requests and thank-yous stay accepted
        ("first", "Could you shift back into frame, please?"),
        ("repeat", "Please move back into the camera's view."),
        ("repeat", "Would you mind coming back into frame?"),
        ("ack", "Thank you, that's perfect."),
        ("ack", "Lovely, thanks for that."),
        ("past", "Your face slipped out of frame briefly. Please keep in view."),
    ]

    def test_the_review_lines_and_ours_are_refused(self) -> None:
        guard = self.guard()
        self.assertGreaterEqual(len(self.OURS), 12)
        for kind, text in self.REVIEW + self.OURS:
            with self.subTest(text=text):
                problem = line_problem(kind, text, first_name="Asha", guard_fields=guard)
                self.assertIsNotNone(problem)

    def test_the_new_families_give_their_reason(self) -> None:
        guard = self.guard()
        table = [
            ("repeat", "Please come back into frame, otherwise we stop here.", "consequence"),
            ("repeat", "Please come back into frame, the camera feed matters for your score.",
             "consequence"),
            ("repeat", "Please put down the pen and come back into frame.", "object"),
            ("repeat", "Please come back into frame; this session is being logged.", "monitoring"),
            ("repeat", "Please come back into frame, your face has been gone for two minutes.",
             "duration"),
            ("repeat", "Please come back into frame, I'm worried you've left.", "assumption"),
            ("repeat", "Please come back into frame so I know it's still you.", "identity"),
            ("repeat", "Please come back into frame now, "
                       "and then we can carry on with the questions without any delay.",
             "too_long"),
        ]
        for kind, text, reason in table:
            with self.subTest(text=text):
                problem = line_problem(kind, text, first_name="Asha", guard_fields=guard)
                self.assertEqual(problem, reason)

    def test_plain_lines_and_every_fixed_and_good_line_pass(self) -> None:
        guard = self.guard()
        lines = list(self.PLAIN)
        for source in (FIXED_LINES, GOOD):
            lines += [(kind, text) for kind, texts in source.items() for text in texts]
        for kind, text in lines:
            with self.subTest(text=text):
                self.assertLessEqual(len(text), r1_face_lines.MAX_CHARS)
                self.assertIsNone(line_problem(kind, text, first_name="Asha", guard_fields=guard))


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

    async def test_a_line_given_back_is_unused_again(self) -> None:
        pool = FaceLinePool(runner=FakeRunner(json.dumps(GOOD)), first_name="Asha", log=lambda *a, **k: None)
        await pool.run(lambda: True)
        before = pool.unused("first")
        line = await pool.next("first", "episode-1")
        self.assertEqual(pool.unused("first"), before - 1)
        pool.give_back(line, "episode-1")
        self.assertEqual(pool.unused("first"), before)
        again = await pool.next("first", "episode-1")  # not "said" in the episode either
        self.assertEqual(again.text, line.text)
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
