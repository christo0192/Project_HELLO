"""Smoke tests for the face-episode timing engine (``r1_face_presence``), the optional presence packet
fields (``r1_lexy_sight.parse_presence_packet``) and the switch (``r1_face_episode.face_switch``).

Pure python, an injected clock, no SDK, no network.  The full contract tests are written separately
from ``C:/tmp/lexy-vision/briefs/speaks-for-tester.md``.
"""
from __future__ import annotations

import json
import random
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from r1_face_episode import face_end_seconds, face_switch, is_protected, retry_post  # noqa: E402
from r1_face_presence import (  # noqa: E402
    FaceEpisodes,
    FaceLogDriver,
    PacketStats,
)
from r1_lexy_sight import parse_presence, parse_presence_packet  # noqa: E402


def packet(**extra: object) -> bytes:
    body = {"v": 1, "kind": "presence", "epoch": 3, "seq": 7, "face": "absent", "faces": 0,
            "video": "on", "why": "ok", "absent_ms": 1400, **extra}
    return json.dumps(body).encode()


class TestPackets(unittest.TestCase):
    def test_with_and_without_the_new_fields(self) -> None:
        self.assertIsNotNone(parse_presence(packet()))
        epoch, seq, state, extras = parse_presence_packet(packet(face_mode="say", episode="3-2", machine="abc123"))
        self.assertEqual((epoch, seq, state.key), (3, 7, "absent"))
        self.assertEqual((extras.face_mode, extras.episode, extras.machine, extras.dropped), ("say", "3-2", "abc123", 0))

    def test_a_bad_field_is_dropped_and_the_packet_kept(self) -> None:
        _e, _s, _state, extras = parse_presence_packet(packet(face_mode="shout", episode="x", machine="A B"))
        self.assertEqual((extras.face_mode, extras.episode, extras.machine, extras.dropped), (None, None, None, 3))
        self.assertIsNotNone(parse_presence(packet(other=1)))  # step 1: unknown keys are ignored
        self.assertIsNone(parse_presence(packet(v="1")))  # the version must be the integer 1


class TestSwitch(unittest.TestCase):
    def test_values(self) -> None:
        self.assertEqual(face_switch({}), ("off", False))
        self.assertEqual(face_switch({"R1_LEXY_FACE_EVERY_TIME": " ON "}), ("on", False))
        self.assertEqual(face_switch({"R1_LEXY_FACE_EVERY_TIME": "log"}), ("log", False))
        self.assertEqual(face_switch({"R1_LEXY_FACE_EVERY_TIME": "yes"}), ("off", True))
        # ``staff`` is the API's word: the same as ``on`` here (the API picks the bookings).
        self.assertEqual(face_switch({"R1_LEXY_FACE_EVERY_TIME": "staff"}), ("on", False))
        self.assertEqual(face_switch({"R1_LEXY_FACE_EVERY_TIME": " STAFF "}), ("on", False))
        self.assertEqual(face_end_seconds({}), 0.0)
        self.assertEqual(face_end_seconds({"R1_LEXY_FACE_END_SECONDS": "300"}), 0.0)  # M4: not yet
        self.assertEqual(face_end_seconds({"R1_LEXY_FACE_END_SECONDS": "-1"}), 0.0)

    def test_protected_lines_and_retries(self) -> None:
        for marker in ("L-EXIT", "L-CLOSE-SHORT", "L-MEDIA-PAUSE", "L-INT-NEUTRAL", "L-FACE-LINE-FIRST"):
            self.assertTrue(is_protected(marker), marker)
        for marker in ("L-OPEN", "L-ASIDE-COACH", "L-FACE-AGAIN", "llm"):
            self.assertFalse(is_protected(marker), marker)
        self.assertTrue(retry_post(503, "status"))
        self.assertTrue(retry_post(None, "network"))
        for status in (400, 404, 409, 413, 500):
            self.assertFalse(retry_post(status, "status"), status)


class TestEngine(unittest.TestCase):
    def engine(self) -> FaceEpisodes:
        return FaceEpisodes(rng=random.Random(1))

    def test_first_at_once_when_quiet_and_within_1_s_when_busy(self) -> None:
        engine = self.engine()
        self.assertEqual(engine.observe("absent", 10.0, wire="3-1"), "opened")
        self.assertEqual(engine.step(10.0), "first")
        busy = self.engine()
        busy.observe("absent", 10.0)
        self.assertIsNone(busy.step(10.5, busy=True))
        self.assertEqual(busy.step(11.0, busy=True), "first")

    def test_past_when_back_before_she_spoke(self) -> None:
        engine = self.engine()
        engine.observe("absent", 0.0)
        engine.observe("present", 0.5)
        self.assertEqual(engine.step(0.6), "past")
        engine.line_started("past", 0.6)
        engine.line_ended("past", 3.0)
        self.assertIsNone(engine.open_episode())

    def test_repeat_every_10_s_then_ack_after_1_s_back(self) -> None:
        engine = self.engine()
        engine.observe("absent", 0.0)
        engine.line_started("first", 0.0)
        engine.line_ended("first", 3.0)
        gap = engine.episode.repeat_gap
        self.assertTrue(9.0 <= gap <= 11.0)
        self.assertIsNone(engine.step(3.0 + gap - 0.1))
        self.assertEqual(engine.step(3.0 + gap), "repeat")
        engine.observe("present", 20.0)
        self.assertIsNone(engine.step(20.8))  # a 0.8 s flicker gets nothing
        self.assertEqual(engine.step(21.0), "ack")

    def test_lost_again_within_3_s_of_the_ack_is_the_same_episode_and_due_at_once(self) -> None:
        engine = self.engine()
        engine.observe("absent", 0.0)
        engine.line_started("first", 0.0)
        engine.line_ended("first", 2.0)
        engine.observe("present", 4.0)
        engine.line_started("ack", 5.0)
        engine.line_ended("ack", 6.0)
        self.assertEqual(engine.observe("absent", 8.0), "continued")
        self.assertTrue(engine.hold_due())
        self.assertEqual(engine.step(8.0), "repeat")
        engine.line_started("repeat", 8.0)
        engine.line_ended("repeat", 10.0)
        engine.observe("present", 11.0)
        engine.line_started("ack", 12.0)
        engine.line_ended("ack", 13.0)
        self.assertEqual(engine.observe("absent", 30.0), "opened")  # later: a new episode
        self.assertEqual(engine.episodes, 2)

    def test_an_episode_closed_by_the_camera_or_a_failure_is_never_continued(self) -> None:
        for ended_by in ("camera", "departed", "error"):
            engine = self.engine()
            engine.observe("absent", 0.0)
            engine.line_started("first", 0.0)
            engine.line_ended("first", 2.0)
            engine.end(3.0, ended_by)
            engine.observe("present", 3.5)
            self.assertEqual(engine.observe("absent", 4.0), "opened", ended_by)
            self.assertEqual(engine.continued, 0)

    def test_no_episode_starts_in_the_camera_pause_and_one_still_due_starts_after_it(self) -> None:
        engine = self.engine()
        self.assertIsNone(engine.observe("absent", 0.0, may_open=False))
        self.assertIsNone(engine.open_episode())
        self.assertEqual(engine.observe("absent", 5.0), "opened")  # the pause is over, still absent

    def test_a_quiet_end_waits_for_the_face_state_to_change(self) -> None:
        engine = self.engine()
        engine.observe("absent", 0.0)
        engine.end(1.0, "error", quiet=True)
        self.assertIsNone(engine.observe("absent", 2.0))
        self.assertIsNone(engine.open_episode())
        engine.observe("present", 3.0)
        self.assertEqual(engine.observe("absent", 4.0), "opened")

    def test_a_stall_that_goes_on_settles_20_s_after_the_stalled_line_and_stays_closed(self) -> None:
        engine = self.engine()
        engine.observe("absent", 0.0)
        engine.line_started("first", 0.0)
        engine.line_ended("first", 2.0)
        engine.observe("stalled", 3.0)
        self.assertEqual(engine.step(13.0), "stalled")
        engine.line_started("stalled", 13.0)
        engine.line_ended("stalled", 15.0)
        self.assertIsNone(engine.step(34.9))
        self.assertAlmostEqual(engine.wake_in(30.0), 5.0)
        self.assertEqual(engine.step(35.0), "settle")
        engine.line_started("settle", 35.0)
        engine.line_ended("settle", 36.0)
        self.assertIsNone(engine.open_episode())
        self.assertEqual(engine.episode.ended_by, "stalled")
        self.assertIsNone(engine.observe("stalled", 300.0))  # the stall goes on: nothing opens
        self.assertEqual(engine.observe("absent", 301.0), "opened")  # a real change: new episode
        self.assertEqual(engine.continued, 0)

    def test_stalled_once_and_unknown_settles(self) -> None:
        engine = self.engine()
        engine.observe("absent", 0.0)
        engine.line_started("first", 0.0)
        engine.line_ended("first", 2.0)
        engine.observe("stalled", 5.0)
        self.assertIsNone(engine.step(14.9))
        self.assertEqual(engine.step(15.0), "stalled")
        engine.line_started("stalled", 15.0)
        engine.line_ended("stalled", 17.0)
        self.assertIsNone(engine.step(36.9))  # (B2: a stall that goes on settles at 37.0)
        engine.observe("unknown", 36.9)
        self.assertEqual(engine.step(56.9), "settle")


class TestLogDriver(unittest.TestCase):
    def test_would_speak_and_summary_never_speak(self) -> None:
        now = [0.0]
        lines: list[tuple[str, dict]] = []
        driver = FaceLogDriver(
            clock=lambda: now[0], state=lambda: "absent", agent_speaking=lambda: False,
            user_speaking=lambda: False, log=lambda kind, **meta: lines.append((kind, meta)),
            rng=random.Random(2),
        )
        driver.on_packet("absent", 0.0, "3-1", 1400)
        self.assertEqual([meta["error_category"] for kind, meta in lines if kind == "r1_face_would_speak"], ["first"])
        for second in range(1, 16):
            now[0] = float(second)
            driver.tick()
        self.assertEqual(driver.would["repeat"], 1)
        stats = PacketStats()
        stats.note(3, 1, 0.0, "abc")
        self.assertEqual(stats.note(3, 4, 1.0, None), 2)  # two packets lost
        self.assertEqual(stats.note(4, 1, 2.0, None), 0)  # a new epoch is not a gap
        driver.summary(stats)
        summary = {meta["schema"]: meta for kind, meta in lines if kind == "r1_face_summary"}
        self.assertEqual(summary["gaps"]["option_count"], 1)
        self.assertEqual(summary["would_first"]["option_count"], 1)


if __name__ == "__main__":
    unittest.main()
