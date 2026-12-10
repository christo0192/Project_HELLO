"""Lexy's calm integrity lines in a Google Meet R1 interview (``r1_meet_integrity``, M044 lane C).

Pure parts (the switch, the attribute values, the question-back reader, the frozen lines and their
parity fixture, the tracker) and scripted whole-session simulations: the real ``R1Interview.run``
over the session fakes of ``test_r1_core`` (through ``test_r1_meet_media``'s ``MediaSim``), a manual
clock the scenario advances, no model, no network.  The report is captured by a fake poster.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock
import unittest

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_meet_integrity  # noqa: E402
import r1_session  # noqa: E402
from r1_meet_integrity import (  # noqa: E402
    ASK_TTL_SECONDS,
    FROZEN_LINES,
    IntegrityTracker,
    LINES,
    NEUTRAL_ANSWER_LINE,
    ROUTINE_CHECK_LINE,
    THANKS_LINE,
    integrity_mode,
    is_question_back,
    is_routine_hold,
    iso_ms,
    parse_value,
    session_id_of_room,
)
from r1_meet_media import PAUSE_LINES  # noqa: E402
from r1_phases import R1Phase  # noqa: E402
from r1_tts import INTERVIEWER, LEARNER  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    SESSION_ID,
    setUpModule,  # noqa: F401 - the structured logger stays quiet in this module too
    tearDownModule,  # noqa: F401
    Clock,
    capture_r1_logs,
    error_types,
    final_event,
    state_event,
)
from tests.test_r1_meet_media import MediaSim  # noqa: E402

FIXTURE = HERE / "tests" / "fixtures" / "r1_meet_integrity_lines.json"
WALL0 = 1_765_000_000.0
# contracts.md section 5, copied by hand (the constants must equal the contract, not themselves).
CONTRACT_LINES = {
    "face_absent": "I notice I can no longer see you on camera. Please make sure your face is in view, and let us carry on.",
    "faces_multiple": "I notice there is someone else in view of your camera. Please make sure you take this interview on your own, and let us carry on.",
    "still_face_in_view": "I can see a face in the background of your camera. If someone is there with you, please make sure you take this interview on your own, and let us carry on.",
    "head_turned_while_speaking": "Just a small request: please try to face your camera while you answer, so I can follow you clearly. Let us carry on.",
    "eyes_away_while_speaking": "Just a small request: please keep your attention on this call while you answer, so I can follow you clearly. Let us carry on.",
    "participant_joined": "I notice someone else has joined this call. Please make sure you take this interview on your own, and let us carry on.",
    "other_participant_speech": "I can hear another voice on the call. Please make sure you take this interview on your own, and let us carry on.",
    "voice_mismatch": "Before we go on, a quick routine check. Please look at your camera, turn your head slowly to one side and back, and tell me your full name.",
    "face_mismatch": "Before we go on, a quick routine check. Please look at your camera, turn your head slowly to one side and back, and tell me your full name.",
    "identity_after_rejoin": "Before we go on, a quick routine check. Please look at your camera, turn your head slowly to one side and back, and tell me your full name.",
    "speech_without_lip_movement": "Before we go on, a quick routine check. Please look at your camera, turn your head slowly to one side and back, and tell me your full name.",
    "neutral_answer": "It is just a routine part of the interview, nothing to worry about. Let us carry on.",
    "thanks": "Thank you.",
}
INTEGRITY_TEXTS = frozenset(FROZEN_LINES.values())


# ------------------------------------------------------------------------------------- pure

class TestTheSwitch(unittest.TestCase):
    def test_closed_values(self) -> None:
        self.assertEqual(integrity_mode({}), ("off", False))  # OFF by default
        for value in ("", " ", "off", " OFF "):
            self.assertEqual(integrity_mode({"R1_MEET_INTEGRITY": value}), ("off", False))
        for value in ("on", " On ", "ON"):
            self.assertEqual(integrity_mode({"R1_MEET_INTEGRITY": value}), ("on", False))
        for value in ("1", "true", "observe", "staff", "yes"):
            self.assertEqual(integrity_mode({"R1_MEET_INTEGRITY": value}), ("off", True))


class TestTheValues(unittest.TestCase):
    def test_ask_and_clear(self) -> None:
        self.assertEqual(parse_value("ask:0a1b2c3d:1765000000123:say"), r1_meet_integrity.Value("ask", "0a1b2c3d", 1765000000123, "say"))
        self.assertEqual(parse_value("ask:0a1b2c3d:5:log").action, "log")
        self.assertEqual(parse_value("clear:0a1b2c3d:7"), r1_meet_integrity.Value("clear", "0a1b2c3d", 7))

    def test_anything_else_is_malformed(self) -> None:
        for value in (
            None, 5, "", "ask", "ask:0a1b2c3d:5", "ask:0a1b2c3d:5:speak", "ask:0A1B2C3D:5:say",
            "ask:0a1b2c3:5:say", "ask:0a1b2c3d:-5:say", "ask:0a1b2c3d:1.5:say", "clear:0a1b2c3d",
            "clear:0a1b2c3d:5:say", " ask:0a1b2c3d:5:say", "ask:0a1b2c3d:5:say ", "ASK:0a1b2c3d:5:say",
            "ask:0a1b2c3d:12345678901234567:say",
        ):
            self.assertIsNone(parse_value(value), value)

    def test_session_and_times(self) -> None:
        self.assertEqual(session_id_of_room(f"screening-{SESSION_ID}"), SESSION_ID)
        self.assertIsNone(session_id_of_room("screening-nope"))
        self.assertEqual(iso_ms(1765000000.1234), "2025-12-06T05:46:40.123Z")
        self.assertIsNone(iso_ms(None))


class TestQuestionBack(unittest.TestCase):
    def test_questions_back(self) -> None:
        for text in (
            "Why?", "Why do you need that", "What do you mean", "What's this for", "How is this relevant",
            "Is this being recorded", "Can I ask why", "Sorry, what was that", "sorry", "Okay but why?",
            "  why are you asking  ", "WHY", "How's that relevant.",
        ):
            self.assertTrue(is_question_back(text), text)

    def test_not_questions_back(self) -> None:
        for text in (
            "", "   ", "Okay.", "Sure, my name is Asha Rao.", "Done.", "Isn't it fine.", "Whatever.",
            "Island.", "Canada is far.", "Show me.", "My camera froze.", "Yes I am alone.", "1 second",
        ):
            self.assertFalse(is_question_back(text), text)

    def test_routine_hold(self) -> None:
        for text in ("Okay.", "Sure.", "Yeah, one second.", "Give me a moment.", "Ok"):
            self.assertTrue(is_routine_hold(text), text)
        for text in ("", "My name is Asha Rao.", "Okay, Asha Rao.", "Why?", "Sorry?"):
            self.assertFalse(is_routine_hold(text), text)


class TestTheLines(unittest.TestCase):
    def test_the_lines_are_the_contract_verbatim(self) -> None:
        self.assertEqual(FROZEN_LINES, CONTRACT_LINES)
        self.assertEqual(set(LINES), set(r1_meet_integrity.RULE_IDS) - {"candidate_unclear"})

    def test_the_parity_fixture_is_the_constants(self) -> None:
        # Lane A's API mirror test reads this same file.
        data = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertEqual(data["lines"], FROZEN_LINES)
        self.assertEqual(list(data["lines"]), list(CONTRACT_LINES))

    def test_calm_wording(self) -> None:
        for key, text in FROZEN_LINES.items():
            with self.subTest(key=key):
                lowered = text.lower()
                self.assertNotIn("?", text)
                self.assertNotIn("—", text)
                self.assertNotRegex(lowered, r"role[\s-]?play")
                for word in ("identity", "verif", "detect", "match", "cheat", "someone else is answering", "sound different", "look different"):
                    self.assertNotIn(word, lowered)
        self.assertEqual(len({LINES[rule] for rule in r1_meet_integrity.ROUTINE_CHECK_RULES}), 1)
        self.assertEqual(LINES["voice_mismatch"], ROUTINE_CHECK_LINE)


class TestTheTracker(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = Clock()
        self.tracker = IntegrityTracker(self.clock, wall=lambda: WALL0 + self.clock.value)

    def kinds(self, attributes: dict[str, Any]) -> list[tuple[str, str, str]]:
        return [(kind, ask.rule, ask.flag8) for kind, ask in self.tracker.observe(attributes)]

    def test_say_log_clear_and_the_newest_time(self) -> None:
        self.assertEqual(self.kinds({"r1_meet_int_face_absent": "ask:aaaaaaaa:100:say"}), [("ask", "face_absent", "aaaaaaaa")])
        ask = self.tracker.pending["face_absent"]
        self.assertEqual((ask.ms, ask.seen_at, ask.asked_wall), (100, 0.0, WALL0))
        # An older value (a stale write) and the same value again change nothing.
        self.assertEqual(self.kinds({"r1_meet_int_face_absent": "clear:aaaaaaaa:90"}), [])
        self.assertEqual(self.kinds({"r1_meet_int_face_absent": "clear:aaaaaaaa:90"}), [])
        self.assertIn("face_absent", self.tracker.pending)
        self.assertEqual(self.kinds({"r1_meet_int_face_absent": "clear:aaaaaaaa:200"}), [("cleared", "face_absent", "aaaaaaaa")])
        self.assertEqual(self.tracker.pending, {})
        # A log ask is resolved at once and never waits.
        self.assertEqual(self.kinds({"r1_meet_int_faces_multiple": "ask:bbbbbbbb:300:log"}), [("log", "faces_multiple", "bbbbbbbb")])
        self.assertEqual(self.tracker.pending, {})

    def test_a_newer_episode_replaces_a_waiting_one(self) -> None:
        self.kinds({"r1_meet_int_face_absent": "ask:aaaaaaaa:100:say"})
        self.assertEqual(
            self.kinds({"r1_meet_int_face_absent": "ask:cccccccc:300:say"}),
            [("cleared", "face_absent", "aaaaaaaa"), ("ask", "face_absent", "cccccccc")],
        )
        # The same flag again with a newer time is the same episode: one answer per flag.
        self.assertEqual(self.kinds({"r1_meet_int_face_absent": "ask:cccccccc:400:say"}), [])
        # A clear of an unseen episode also ends the one waiting (the attribute moved past it).
        self.assertEqual(self.kinds({"r1_meet_int_face_absent": "clear:dddddddd:500"}), [("cleared", "face_absent", "cccccccc")])

    def test_malformed_and_unknown_are_ignored_and_counted_once(self) -> None:
        attributes = {
            "r1_meet_int_face_absent": "ask:aaaaaaaa:100:shout",
            "r1_meet_int_teleport": "ask:aaaaaaaa:100:say",
            "r1_meet_int_candidate_unclear": "ask:eeeeeeee:100:say",
            "r1_meet_mic": "on:5",
            "other": "x",
        }
        self.assertEqual(self.kinds(attributes), [])
        self.assertEqual(self.tracker.malformed, 1)
        self.assertEqual(self.tracker.unknown, 2)
        self.assertEqual(self.kinds(attributes), [])  # the same values again are not counted again
        self.assertEqual((self.tracker.malformed, self.tracker.unknown), (1, 2))
        self.assertEqual(self.kinds("not a mapping"), [])  # type: ignore[arg-type]


# ------------------------------------------------------------------------------- simulations

class IntegritySim(MediaSim):
    """A Meet interview run by the real driver; the bridge carries the integrity attributes."""

    async def boot_int(self, integrity: str | None = "on", *, media: str | None = "on", mic: str | None = "on",
                       cam: str | None = "on", meet: bool = True, timed: bool = False,
                       statuses: list[int] | None = None) -> SimpleNamespace:
        env = {"R1_MEET_INTEGRITY": integrity} if integrity is not None else {}
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        if integrity is None:
            os.environ.pop("R1_MEET_INTEGRITY", None)
        sim = await self.boot(media, mic=mic, cam=cam, meet=meet, timed=timed)
        sim.posts = []
        sim.statuses = list(statuses or [])
        state = sim.interview._integrity
        if state is not None:
            state.wall = lambda: WALL0 + sim.clock.value

            async def poster(body: dict[str, Any]) -> tuple[int | None, str]:
                sim.posts.append(dict(body))
                status = sim.statuses.pop(0) if sim.statuses else 200
                return status, "ok" if status == 200 else "status"

            sim.interview._integrity_poster = poster
            sim.interview._integrity_retry_delays = (0.0,)
        return sim

    def int_attr(self, sim: SimpleNamespace, rule: str, value: str) -> None:
        sim.bridge.attributes[f"r1_meet_int_{rule}"] = value
        sim.ctx.room.emit("participant_attributes_changed", {}, sim.bridge)

    def ask(self, sim: SimpleNamespace, rule: str, flag8: str = "a1b2c3d4", action: str = "say") -> None:
        sim.ms += 1000
        self.int_attr(sim, rule, f"ask:{flag8}:{sim.ms}:{action}")

    def clear(self, sim: SimpleNamespace, rule: str, flag8: str = "a1b2c3d4") -> None:
        sim.ms += 1000
        self.int_attr(sim, rule, f"clear:{flag8}:{sim.ms}")

    async def reply(self, sim: SimpleNamespace, text: str) -> bool:
        """The candidate says something; True when the SDK hook held it (no reply)."""
        sim.transcript.append((round(sim.clock.value, 1), "Candidate", text))
        sim.session.emit("user_input_transcribed", final_event(text))
        await self.settle()
        held = False
        try:
            await sim.session.agent.on_user_turn_completed(
                None, SimpleNamespace(text_content=text, id=f"msg_int_{len(sim.transcript)}")
            )
        except r1_session.StopResponse:
            held = True
        await self.settle()
        await self.played_out(sim)
        return held

    async def flushed(self, sim: SimpleNamespace) -> None:
        await self.settle()
        posts = getattr(sim.interview, "_integrity_posts", set())
        if posts:
            await asyncio.gather(*list(posts), return_exceptions=True)
        await self.settle()

    def outcomes(self, sim: SimpleNamespace) -> list[tuple[str, str]]:
        return [(post["rule_id"], post["outcome"]) for post in sim.posts]

    def int_lines(self, sim: SimpleNamespace) -> list[tuple[str, str]]:
        return [(who, text) for _at, who, text in sim.transcript if text in INTEGRITY_TEXTS]

    def assert_never_in_a_model_context(self, sim: SimpleNamespace, *held: str) -> None:
        history_texts = [entry.get("text") for entry in sim.interview._history]
        for text in INTEGRITY_TEXTS:
            self.assertNotIn(text, history_texts)
        for text in held:
            self.assertNotIn(text, history_texts)
        self.assertFalse(any(entry.get("integrity") for entry in sim.interview._history))

    def saved_row(self, index: int) -> dict[str, Any]:
        return next(row for row in self.writer.saved if row["index"] == index)


class TestSpeaking(IntegritySim):
    async def test_a_say_ask_is_spoken_at_a_clean_point_then_the_question_again(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_int()
            await self.in_icebreaker(sim)
            question = self.said(sim, "Lexy")[-1].split(". ")[-1]
            await self.tick(sim, 5)  # past the sound check's commit settle
            before = len(sim.transcript)
            self.ask(sim, "face_absent", "0f0f0f0f")
            await self.tick(sim, 0.1, step=0.1)
            self.assertEqual(self.said(sim)[before:], [LINES["face_absent"]])
            self.assertEqual(sim.transcript[before][1], "Lexy")
            await self.tick(sim, 5.8, step=0.2)
            self.assertEqual(len(sim.transcript), before + 1)  # the window is still open
            await self.tick(sim, 0.4, step=0.2)
            # No reply: no "Thank you.", the question she was on again.
            self.assertEqual(self.said(sim)[before:], [LINES["face_absent"], question])
            await self.flushed(sim)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertEqual(len(sim.posts), 1)
        post = sim.posts[0]
        line_row = next(row for row in self.writer.saved if row["text"] == LINES["face_absent"])
        self.assertEqual(post, {
            "session_id": SESSION_ID, "rule_id": "face_absent", "flag8": "0f0f0f0f", "outcome": "spoken",
            "line_turn_index": line_row["index"], "reply_turn_indexes": [], "asked_at": post["asked_at"],
            "spoken_at": post["spoken_at"], "neutral_answer_used": False,
        })
        self.assertRegex(post["asked_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertRegex(post["spoken_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertEqual(line_row["speaker"], "bot")
        self.assert_never_in_a_model_context(sim)
        kinds = error_types(logs)
        for word in ("r1_meet_integrity_ask", "r1_meet_integrity_line", "r1_meet_integrity_window",
                     "r1_meet_integrity_resolved", "r1_meet_integrity_reported"):
            self.assertIn(word, kinds)
        window = next(line for line in logs if line.get("error_type") == "r1_meet_integrity_window")
        self.assertEqual(window.get("error_category"), "silence")
        self.assert_reads_like_a_person(sim)

    async def test_she_waits_for_her_own_line_and_the_candidates_quiet(self) -> None:
        sim = await self.boot_int(timed=True)
        await self.in_icebreaker(sim)
        await self.tick(sim, 5)
        sim.session.manual = True
        reply = "That sounds like a good background. Tell me more about the customers you worked with."
        speaking = asyncio.create_task(
            sim.interview._say_text(reply, interruptible=True, marker="sim-reply", voice=INTERVIEWER)
        )
        await self.settle()
        self.ask(sim, "faces_multiple", "1a2b3c4d")
        await self.tick(sim, 10)
        self.assertNotIn(LINES["faces_multiple"], self.said(sim))  # she is still speaking
        sim.session.release()
        await speaking
        await self.played_out(sim)
        # The candidate starts talking right away: not a clean point while they speak.
        sim.session.emit("user_state_changed", state_event("speaking"))
        await self.tick(sim, 3)
        self.assertNotIn(LINES["faces_multiple"], self.said(sim))
        sim.session.emit("user_state_changed", state_event("listening"))
        await self.tick(sim, 1.0, step=0.5)
        self.assertNotIn(LINES["faces_multiple"], self.said(sim))  # quiet for 1.0 s only
        await self.tick(sim, 0.5, step=0.5)
        self.assertEqual(self.said(sim)[-1], LINES["faces_multiple"])

    async def test_a_clear_first_says_nothing(self) -> None:
        sim = await self.boot_int(timed=True)
        await self.in_icebreaker(sim)
        sim.session.manual = True
        speaking = asyncio.create_task(
            sim.interview._say_text("Tell me about your last role.", interruptible=True, marker="sim", voice=INTERVIEWER)
        )
        await self.settle()
        self.ask(sim, "face_absent", "abcdef01")
        await self.tick(sim, 3)
        self.clear(sim, "face_absent", "abcdef01")
        sim.session.release()
        await speaking
        await self.tick(sim, 20)
        await self.flushed(sim)
        self.assertEqual(self.int_lines(sim), [])
        self.assertEqual(self.outcomes(sim), [("face_absent", "cleared_first")])
        self.assertEqual(sim.posts[0]["line_turn_index"], None)
        self.assertEqual(sim.posts[0]["spoken_at"], None)
        self.assertEqual(sim.posts[0]["reply_turn_indexes"], [])

    async def test_no_clean_point_in_45_s_drops_the_ask(self) -> None:
        sim = await self.boot_int(timed=True)
        await self.in_icebreaker(sim)
        sim.session.manual = True
        speaking = asyncio.create_task(
            sim.interview._say_text("A very long reply that goes on and on.", interruptible=True, marker="sim", voice=INTERVIEWER)
        )
        await self.settle()
        self.ask(sim, "face_absent", "abcdef02")
        await self.tick(sim, ASK_TTL_SECONDS - 1)
        await self.flushed(sim)
        self.assertEqual(sim.posts, [])
        await self.tick(sim, 1)
        await self.flushed(sim)
        self.assertEqual(self.outcomes(sim), [("face_absent", "no_clean_point")])
        sim.session.release()
        await speaking
        await self.tick(sim, 10)
        self.assertEqual(self.int_lines(sim), [])

    async def test_a_log_ask_only_logs(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_int()
            await self.in_icebreaker(sim)
            await self.tick(sim, 5)
            before = list(sim.transcript)
            self.ask(sim, "faces_multiple", "77777777", action="log")
            await self.tick(sim, 20)
            await self.flushed(sim)
        self.assertEqual(sim.transcript, before)
        self.assertEqual(self.outcomes(sim), [("faces_multiple", "observe_only")])
        would = [line.get("error_category") for line in logs if line.get("error_type") == "r1_meet_integrity_would_speak"]
        self.assertEqual(would, ["faces_multiple"])
        self.assertEqual(sim.posts[0]["line_turn_index"], None)
        self.assertFalse(sim.posts[0]["neutral_answer_used"])


class TestTheWindow(IntegritySim):
    async def asked(self, rule: str = "face_absent", **kwargs: Any) -> SimpleNamespace:
        sim = await self.boot_int(**kwargs)
        await self.in_icebreaker(sim)
        sim.question = self.said(sim, "Lexy")[-1].split(". ")[-1]
        await self.tick(sim, 5)
        sim.before = len(sim.transcript)
        self.ask(sim, rule, "5e5e5e5e")
        await self.tick(sim, 0.1, step=0.1)
        self.assertEqual(self.said(sim)[-1], LINES[rule])
        return sim

    async def test_a_reply_is_held_and_ends_the_window_after_1_5_s(self) -> None:
        sim = await self.asked()
        await self.tick(sim, 1)
        self.assertTrue(await self.reply(sim, "Oh sorry, my laptop slipped. Is it better now"))
        self.assertFalse(sim.interview._integrity.active.neutral_used)  # "Oh" first: not a question back
        await self.tick(sim, 1.4, step=0.2)
        self.assertNotIn(THANKS_LINE, self.said(sim))
        await self.tick(sim, 0.2, step=0.2)
        self.assertEqual(self.said(sim)[-2:], [THANKS_LINE, sim.question])
        await self.flushed(sim)
        held_row = next(row for row in self.writer.saved if row["text"].startswith("Oh sorry"))
        self.assertEqual(held_row["speaker"], "candidate")
        self.assertEqual(sim.posts[0]["reply_turn_indexes"], [held_row["index"]])
        self.assertEqual(sim.posts[0]["outcome"], "spoken")
        self.assert_never_in_a_model_context(sim, "Oh sorry, my laptop slipped. Is it better now")
        # After the window the next answer is an ordinary turn again (not held).
        await self.tick(sim, 2)
        self.assertFalse(await self.reply(sim, "I sold cars for two years."))
        self.assertIn("I sold cars for two years.", [entry.get("text") for entry in sim.interview._history])

    async def test_a_question_back_gets_one_neutral_answer_and_then_nothing(self) -> None:
        sim = await self.asked()
        self.assertTrue(await self.reply(sim, "Why are you asking me that?"))
        await self.played_out(sim)
        self.assertEqual(self.said(sim)[-1], NEUTRAL_ANSWER_LINE)
        await self.tick(sim, 1)
        self.assertTrue(await self.reply(sim, "But what is this for? I do not like this."))
        await self.tick(sim, 1.6, step=0.2)
        lines = self.said(sim)[sim.before:]
        self.assertEqual(lines.count(NEUTRAL_ANSWER_LINE), 1)
        self.assertEqual(lines[-2:], [THANKS_LINE, sim.question])
        self.assertEqual(
            [who for who, text in self.int_lines(sim)], ["Lexy", "Lexy", "Lexy"]
        )
        await self.flushed(sim)
        post = sim.posts[0]
        self.assertTrue(post["neutral_answer_used"])
        self.assertEqual(len(post["reply_turn_indexes"]), 2)
        self.assert_never_in_a_model_context(sim, "Why are you asking me that?", "But what is this for? I do not like this.")

    async def test_after_the_neutral_answer_six_seconds_of_silence_end_it(self) -> None:
        sim = await self.asked()
        await self.reply(sim, "Sorry?")
        await self.played_out(sim)
        self.assertEqual(self.said(sim)[-1], NEUTRAL_ANSWER_LINE)
        await self.tick(sim, 5.8, step=0.2)
        self.assertEqual(self.said(sim)[-1], NEUTRAL_ANSWER_LINE)
        await self.tick(sim, 0.4, step=0.2)
        self.assertEqual(self.said(sim)[-2:], [THANKS_LINE, sim.question])

    async def test_45_s_is_the_most_and_a_turn_in_progress_is_never_cut(self) -> None:
        sim = await self.asked()
        # The candidate keeps talking in short turns, each less than 1.5 s apart.
        for _ in range(42):
            await self.reply(sim, "And another thing I wanted to say.")
            await self.tick(sim, 1)
        self.assertNotIn(THANKS_LINE, self.said(sim))
        sim.session.emit("user_state_changed", state_event("speaking"))
        await self.tick(sim, 6)  # past 45 s, mid-turn: the window waits for the turn
        self.assertNotIn(THANKS_LINE, self.said(sim))
        sim.session.emit("user_state_changed", state_event("listening"))
        self.assertTrue(await self.reply(sim, "And that is all."))
        await self.tick(sim, 0.2, step=0.2)
        self.assertEqual(self.said(sim)[-2:], [THANKS_LINE, sim.question])
        await self.flushed(sim)
        self.assertEqual(len(sim.posts[0]["reply_turn_indexes"]), 3)  # at most three

    async def test_the_routine_check_waits_past_an_okay_for_the_name(self) -> None:
        sim = await self.asked("voice_mismatch")
        self.assertEqual(self.said(sim)[-1], ROUTINE_CHECK_LINE)
        self.assertTrue(await self.reply(sim, "Okay."))
        await self.tick(sim, 3)  # the head turn: no end at 1.5 s after "Okay."
        self.assertNotIn(THANKS_LINE, self.said(sim))
        self.assertTrue(await self.reply(sim, "My name is Asha Rao."))
        await self.tick(sim, 1.6, step=0.2)
        self.assertEqual(self.said(sim)[-2:], [THANKS_LINE, sim.question])
        await self.flushed(sim)
        self.assertEqual(len(sim.posts[0]["reply_turn_indexes"]), 2)
        self.assert_never_in_a_model_context(sim, "My name is Asha Rao.")
        # The routine check is said at most once per interview, across its four rules.
        await self.tick(sim, 200, step=10)
        self.ask(sim, "face_mismatch", "6e6e6e6e")
        await self.tick(sim, 5)
        await self.flushed(sim)
        self.assertEqual(self.said(sim).count(ROUTINE_CHECK_LINE), 1)
        self.assertEqual(self.outcomes(sim)[-1], ("face_mismatch", "cap"))

    async def test_no_model_call_reads_the_window(self) -> None:
        sim = await self.boot_int()
        await self.in_icebreaker(sim)
        await self.tick(sim, 5)
        calls: list[str] = []
        interview = sim.interview
        for name in ("_speculate_end_intent", "_speculate_reply", "_speculate_turn_reader",
                     "_start_turn_reader_call", "_learn_spoken_name", "note_turn"):
            original = getattr(interview, name)

            def spy(*args: Any, _name: str = name, _original: Any = original, **kwargs: Any) -> Any:
                if interview._integrity is not None and interview._integrity.holding:
                    calls.append(_name)
                return _original(*args, **kwargs)

            setattr(interview, name, spy)
        self.ask(sim, "face_absent", "8f8f8f8f")
        await self.tick(sim, 0.1, step=0.1)
        self.assertTrue(interview._integrity.holding)
        self.assertFalse(interview._turn_reader_wanted("roleplay"))
        await self.reply(sim, "My name is Asha and I am right here.")
        await self.tick(sim, 2)
        self.assertEqual(calls, [])
        self.assertFalse(interview._integrity.holding)
        self.assertEqual(interview._turns.qsize(), 0)  # the driver never saw the held reply
        self.assert_never_in_a_model_context(sim, "My name is Asha and I am right here.")


class TestTheMockCall(IntegritySim):
    async def in_mock_call(self, **kwargs: Any) -> SimpleNamespace:
        sim = await self.boot_int(**kwargs)
        await self.in_icebreaker(sim)
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        await self.played_out(sim)
        sim.learner = "Yes, I did fill in that form. So what is the course actually about?"
        sim.interview._history.append({"seq": 999, "role": "bot", "text": sim.learner, "phase": "roleplay", "voice": LEARNER})
        sim.transcript.append((round(sim.clock.value, 1), "Learner", sim.learner))
        await self.tick(sim, 6)
        return sim

    async def test_no_face_in_the_mock_call_lexy_steps_out_and_the_learner_asks_again(self) -> None:
        sim = await self.in_mock_call()
        r_before = sim.interview.machine.roleplay_elapsed
        s_before = sim.interview.machine.session_clock
        self.ask(sim, "face_absent", "9a9a9a9a")
        await self.tick(sim, 0.1, step=0.1)
        self.assertEqual(sim.transcript[-1][1:], ("Lexy", LINES["face_absent"]))
        await self.tick(sim, 1)
        self.assertTrue(await self.reply(sim, "Okay, I am back now."))
        await self.tick(sim, 1.6, step=0.2)
        self.assertEqual(sim.transcript[-2][1:], ("Lexy", THANKS_LINE))
        self.assertEqual(sim.transcript[-1][1:], ("Learner", sim.learner))
        self.assertIs(sim.interview.machine.phase, R1Phase.ROLEPLAY)  # no phase change
        # R did not count the intervention (only the 0.1 s before her line began); S ran on (as in an
        # aside).
        self.assertAlmostEqual(sim.interview.machine.roleplay_elapsed, r_before + 0.1, delta=0.01)
        self.assertGreater(sim.interview.machine.session_clock, s_before + 2)
        await self.tick(sim, 10)
        self.assertAlmostEqual(sim.interview.machine.roleplay_elapsed, r_before + 10.1, delta=0.01)
        # The candidate's reply never reached the engine or a model.
        self.assert_never_in_a_model_context(sim, "Okay, I am back now.")
        published = [item[1].get("phase") for item in self.order if isinstance(item, tuple) and item[0] == "attributes"]
        self.assertNotIn("aside", published[-3:])
        self.assertNotIn("paused_media", published)

    async def test_the_head_eye_and_lip_rules_never_speak_in_the_mock_call(self) -> None:
        sim = await self.in_mock_call()
        for number, rule in enumerate(("head_turned_while_speaking", "eyes_away_while_speaking",
                                       "speech_without_lip_movement", "still_face_in_view", "voice_mismatch")):
            self.ask(sim, rule, f"b{number}b{number}b{number}b{number}")
        await self.tick(sim, 2)
        await self.flushed(sim)
        self.assertEqual(self.int_lines(sim), [])
        self.assertEqual(sorted(outcome for _rule, outcome in self.outcomes(sim)), ["phase_blocked"] * 5)


class TestPhases(IntegritySim):
    """The phase rule on its own (``_integrity_status``), phase by phase."""

    async def bench(self) -> SimpleNamespace:
        sim = await self.boot_int()
        await self.in_icebreaker(sim)
        await self.tick(sim, 6)
        sim.task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await sim.task
        interview = sim.interview
        interview._exiting = False
        return sim

    def status(self, sim: SimpleNamespace, rule: str, phase: R1Phase) -> tuple[str, str | None]:
        interview = sim.interview
        interview.machine.phase = phase
        ask = r1_meet_integrity.Ask(rule, "c0c0c0c0", 1, sim.clock.value, WALL0, interview._integrity_media_mark())
        return interview._integrity_status(ask, sim.clock.value)

    async def test_where_each_rule_may_speak(self) -> None:
        sim = await self.bench()
        face_reading = ("head_turned_while_speaking", "eyes_away_while_speaking", "speech_without_lip_movement")
        for rule in LINES:
            with self.subTest(rule=rule):
                self.assertEqual(self.status(sim, rule, R1Phase.ICEBREAKER), ("speak", None))
                self.assertEqual(self.status(sim, rule, R1Phase.WRAPUP)[0], "speak")
                expected = ("resolve", "phase_blocked") if rule in face_reading else ("speak", None)
                self.assertEqual(self.status(sim, rule, R1Phase.TRANSITION), expected)
                in_mock_call = rule in ("face_absent", "faces_multiple", "participant_joined", "other_participant_speech")
                self.assertEqual(self.status(sim, rule, R1Phase.ROLEPLAY),
                                 ("speak", None) if in_mock_call else ("resolve", "phase_blocked"))
                self.assertEqual(self.status(sim, rule, R1Phase.ASIDE),
                                 ("wait", "phase") if in_mock_call else ("resolve", "phase_blocked"))
                self.assertEqual(self.status(sim, rule, R1Phase.OPENING), ("wait", "phase"))
                self.assertEqual(self.status(sim, rule, R1Phase.ROLEPLAY_EXIT), ("wait", "phase"))
                for closed in (R1Phase.CLOSING, R1Phase.FINISHING, R1Phase.ABORTED):
                    self.assertEqual(self.status(sim, rule, closed), ("resolve", "phase_blocked"))
                for paused in (R1Phase.PAUSED_MEDIA, R1Phase.PAUSED_DISCONNECTED):
                    self.assertEqual(self.status(sim, rule, paused), ("resolve", "paused"))

    async def test_a_waiting_phase_ends_as_phase_blocked_at_45_s(self) -> None:
        sim = await self.bench()
        interview = sim.interview
        interview.machine.phase = R1Phase.OPENING
        ask = r1_meet_integrity.Ask("face_absent", "c1c1c1c1", 1, sim.clock.value, WALL0, 0.0)
        sim.clock.advance(ASK_TTL_SECONDS)
        self.assertEqual(interview._integrity_status(ask, sim.clock.value), ("resolve", "phase_blocked"))

    async def test_the_end_guards(self) -> None:
        sim = await self.bench()
        machine = sim.interview.machine
        with mock.patch.object(machine, "remaining_forced_close_seconds", return_value=59.0):
            self.assertEqual(self.status(sim, "face_absent", R1Phase.ICEBREAKER), ("resolve", "cap"))
        with mock.patch.object(machine, "remaining_wrapup_seconds", return_value=59.0):
            self.assertEqual(self.status(sim, "face_absent", R1Phase.WRAPUP), ("resolve", "cap"))
            self.assertEqual(self.status(sim, "face_absent", R1Phase.ICEBREAKER), ("speak", None))
        with mock.patch.object(machine, "remaining_wrapup_seconds", return_value=61.0):
            self.assertEqual(self.status(sim, "face_absent", R1Phase.WRAPUP), ("speak", None))


class TestTheCaps(IntegritySim):
    async def spoken_once(self) -> SimpleNamespace:
        sim = await self.boot_int()
        await self.in_icebreaker(sim)
        await self.tick(sim, 5)
        self.ask(sim, "face_absent", "d0d0d0d0")
        await self.tick(sim, 7)  # the line, 6 s of silence, the question again
        self.assertEqual(self.said(sim).count(LINES["face_absent"]), 1)
        return sim

    async def test_90_s_apart_a_too_early_ask_is_capped_and_a_near_one_waits(self) -> None:
        sim = await self.spoken_once()
        await self.tick(sim, 10)
        self.ask(sim, "faces_multiple", "d1d1d1d1")  # 90 s are 80 s away: past its 45 s
        await self.tick(sim, 0.2, step=0.2)
        await self.flushed(sim)
        self.assertEqual(self.outcomes(sim)[-1], ("faces_multiple", "cap"))
        await self.tick(sim, 60, step=5)  # 70 s after the last one ended
        self.ask(sim, "faces_multiple", "d2d2d2d2")
        await self.tick(sim, 19)
        self.assertEqual(self.said(sim).count(LINES["faces_multiple"]), 0)
        await self.tick(sim, 2)
        self.assertEqual(self.said(sim).count(LINES["faces_multiple"]), 1)

    async def test_at_most_four_per_interview(self) -> None:
        sim = await self.boot_int()
        await self.in_icebreaker(sim)
        await self.tick(sim, 5)
        rules = ["face_absent", "faces_multiple", "participant_joined", "other_participant_speech", "still_face_in_view"]
        for number, rule in enumerate(rules):
            self.ask(sim, rule, f"e{number}e{number}e{number}e{number}")
            await self.tick(sim, 95, step=5)
        await self.flushed(sim)
        spoken = [rule for rule, outcome in self.outcomes(sim) if outcome == "spoken"]
        self.assertEqual(spoken, rules[:4])
        self.assertEqual(self.outcomes(sim)[-1], ("still_face_in_view", "cap"))
        self.assertNotIn(LINES["still_face_in_view"], self.said(sim))


class TestPausesHavePriority(IntegritySim):
    async def test_an_ask_during_the_camera_pause_is_paused(self) -> None:
        sim = await self.boot_int()
        await self.in_icebreaker(sim)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.ask(sim, "faces_multiple", "f0f0f0f0")
        await self.tick(sim, 3)
        self.media(sim, cam="on")
        await self.tick(sim, 20)
        await self.flushed(sim)
        self.assertEqual(self.outcomes(sim), [("faces_multiple", "paused")])
        self.assertEqual(self.int_lines(sim), [])

    async def test_an_ask_waiting_when_the_pause_begins_is_paused(self) -> None:
        sim = await self.boot_int(timed=True)
        await self.in_icebreaker(sim)
        sim.session.manual = True
        speaking = asyncio.create_task(
            sim.interview._say_text("Tell me about your last role.", interruptible=True, marker="sim", voice=INTERVIEWER)
        )
        await self.settle()
        self.ask(sim, "faces_multiple", "f1f1f1f1")
        self.media(sim, cam="off")
        await self.tick(sim, 6)
        sim.session.release()
        await speaking
        await self.until(lambda: sim.interview.machine.phase is R1Phase.PAUSED_MEDIA)
        await self.played_out(sim)
        self.media(sim, cam="on")
        await self.tick(sim, 30)
        await self.flushed(sim)
        self.assertEqual(self.outcomes(sim), [("faces_multiple", "paused")])
        self.assertEqual(self.int_lines(sim), [])

    async def test_a_camera_known_off_holds_the_ask(self) -> None:
        # observe: the camera rule never pauses, but she still says nothing while it is known off.
        sim = await self.boot_int(media="observe")
        await self.in_icebreaker(sim)
        await self.tick(sim, 5)
        self.media(sim, cam="off")
        self.ask(sim, "face_absent", "f2f2f2f2")
        await self.tick(sim, ASK_TTL_SECONDS + 1, step=5)
        await self.flushed(sim)
        self.assertEqual(self.int_lines(sim), [])
        self.assertEqual(self.outcomes(sim), [("face_absent", "paused")])

    async def test_the_camera_going_off_in_the_window_hands_over_to_the_pause(self) -> None:
        sim = await self.boot_int()
        await self.in_icebreaker(sim)
        await self.tick(sim, 5)
        self.ask(sim, "faces_multiple", "f3f3f3f3")
        await self.tick(sim, 0.2, step=0.2)
        self.assertEqual(self.said(sim)[-1], LINES["faces_multiple"])
        self.media(sim, cam="off")
        await self.tick(sim, 5, step=0.5)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["cam"])
        self.assertNotIn(THANKS_LINE, self.said(sim))
        await self.flushed(sim)
        self.assertEqual(self.outcomes(sim), [("faces_multiple", "spoken")])
        self.media(sim, cam="on")
        await self.tick(sim, 3)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_the_candidate_leaving_pauses_a_waiting_ask(self) -> None:
        sim = await self.boot_int(timed=True)
        await self.in_icebreaker(sim)
        sim.session.manual = True
        speaking = asyncio.create_task(
            sim.interview._say_text("Tell me about your last role.", interruptible=True, marker="sim", voice=INTERVIEWER)
        )
        await self.settle()
        self.ask(sim, "faces_multiple", "f4f4f4f4")
        sim.ctx.room.emit("participant_disconnected", sim.bridge)
        await self.flushed(sim)
        self.assertEqual(self.outcomes(sim), [("faces_multiple", "paused")])
        sim.session.release()
        await speaking


class TestTheReport(IntegritySim):
    async def test_retries_then_success(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_int(statuses=[503, 429, 200])
            await self.in_icebreaker(sim)
            self.ask(sim, "faces_multiple", "a0a0a0a0", action="log")
            await self.flushed(sim)
        self.assertEqual(len(sim.posts), 3)
        reported = [line for line in logs if line.get("error_type") == "r1_meet_integrity_reported"]
        self.assertEqual([line.get("option_count") for line in reported], [3])

    async def test_a_rejection_is_not_retried_and_failures_end_bounded(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_int(statuses=[400, 500, 500, 500])
            await self.in_icebreaker(sim)
            self.ask(sim, "faces_multiple", "a1a1a1a1", action="log")
            await self.flushed(sim)
            self.ask(sim, "participant_joined", "a2a2a2a2", action="log")
            await self.flushed(sim)
        self.assertEqual(len(sim.posts), 4)  # one rejected, then three tries
        failed = [(line.get("error_category"), line.get("http_status")) for line in logs
                  if line.get("error_type") == "r1_meet_integrity_post_failed"]
        self.assertEqual(failed, [("rejected", 400), ("retry_exhausted", 500)])
        self.assertFalse(sim.task.done())  # the interview never noticed

    async def test_the_default_poster_uses_the_worker_credential(self) -> None:
        import r1_recorder

        sent: list[dict[str, Any]] = []

        def request(self_client: Any, method: str, url: str, *, headers: Any, body: Any, **kwargs: Any) -> Any:
            sent.append({"method": method, "url": url, "headers": dict(headers), "body": json.loads(body)})
            return r1_recorder.HttpReply(200, {}, b'{"ok":true}')

        env = {"WORKER_CONTEXT_SECRET": "test-only-not-a-secret", "API_BASE": "https://api.example.test/"}
        with mock.patch.dict(os.environ, env), mock.patch.object(r1_recorder.HttpClient, "request", request):
            result = await r1_meet_integrity.post_intervention({"session_id": SESSION_ID, "outcome": "cap"})
        self.assertEqual(result, (200, "ok"))
        self.assertEqual(sent[0]["method"], "POST")
        self.assertEqual(sent[0]["url"], "https://api.example.test/api/internal/r1/integrity/v1/intervention")
        self.assertEqual(sent[0]["headers"]["Authorization"], "Bearer test-only-not-a-secret")
        self.assertEqual(sent[0]["body"], {"session_id": SESSION_ID, "outcome": "cap"})
        with mock.patch.dict(os.environ, {"WORKER_CONTEXT_SECRET": ""}):
            self.assertEqual(await r1_meet_integrity.post_intervention({}), (None, "no_secret"))

    async def test_every_outcome_body_has_the_contract_shape(self) -> None:
        sim = await self.boot_int()
        await self.in_icebreaker(sim)
        interview = sim.interview
        ask = r1_meet_integrity.Ask("face_absent", "abcabc12", 5, 0.0, WALL0, 0.0)
        keys = ["session_id", "rule_id", "flag8", "outcome", "line_turn_index", "reply_turn_indexes",
                "asked_at", "spoken_at", "neutral_answer_used"]
        for outcome in sorted(r1_meet_integrity.OUTCOMES - {"spoken"}):
            body = interview._integrity_body(ask, outcome)
            self.assertEqual(list(body), keys)
            self.assertEqual((body["line_turn_index"], body["reply_turn_indexes"], body["spoken_at"],
                              body["neutral_answer_used"], body["outcome"]), (None, [], None, False, outcome))
            self.assertEqual(body["asked_at"], "2025-12-06T05:46:40.000Z")
        active = r1_meet_integrity.Intervention(ask, spoken_wall=WALL0 + 2.5, line_index=41,
                                                replies=[(42, "Words one", 1.0), (44, "Words two", 2.0), (None, "Words three", 3.0)],
                                                heard_rows={43, 45}, neutral_used=True)
        body = interview._integrity_body(ask, "spoken", active)
        self.assertEqual((body["line_turn_index"], body["reply_turn_indexes"], body["spoken_at"], body["neutral_answer_used"]),
                         (41, [42, 43, 44], "2025-12-06T05:46:42.500Z", True))
        self.assertNotIn("Words", json.dumps(body))  # never the candidate's words

    async def test_logs_carry_closed_words_only(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_int()
            await self.in_icebreaker(sim)
            await self.tick(sim, 5)
            self.ask(sim, "voice_mismatch", "abcd1234")
            await self.tick(sim, 0.2, step=0.2)
            await self.reply(sim, "My name is Asha Rao.")
            await self.tick(sim, 2)
            self.int_attr(sim, "face_absent", "garbage")
            await self.flushed(sim)
        integrity = [line for line in logs if line.get("error_type", "").startswith("r1_meet_integrity")]
        self.assertTrue(integrity)
        dumped = json.dumps(integrity)
        for secret in ("Asha", "abcd1234", SESSION_ID, "garbage", MEDIA_ID_FRAGMENT):
            self.assertNotIn(secret, dumped)
        for line in integrity:
            category = line.get("error_category")
            if category is not None:
                self.assertRegex(category, r"^[a-z_]+(?::[a-z_]+)?$")


MEDIA_ID_FRAGMENT = "3f2a9c1e"


class TestEdges(IntegritySim):
    async def test_in_the_briefing_the_wait_for_ready_does_not_count_it(self) -> None:
        sim = await self.boot_int()
        await self.in_icebreaker(sim)
        await self.advance_to_transition(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        await self.tick(sim, 5)
        paused_before = sim.interview._transition_paused_seconds
        self.ask(sim, "head_turned_while_speaking", "aa11aa11")  # the card is on her tile: never here
        self.ask(sim, "faces_multiple", "bb22bb22")
        await self.tick(sim, 0.2, step=0.2)
        self.assertEqual(self.said(sim)[-1], LINES["faces_multiple"])
        await self.tick(sim, 7)
        await self.flushed(sim)
        self.assertIs(sim.interview.machine.phase, R1Phase.TRANSITION)
        self.assertGreater(sim.interview._transition_paused_seconds, paused_before)
        self.assertEqual(sorted(self.outcomes(sim)), [("faces_multiple", "spoken"), ("head_turned_while_speaking", "phase_blocked")])
        self.assertNotIn(LINES["head_turned_while_speaking"], self.said(sim))

    async def test_an_ask_still_waiting_at_the_end_is_phase_blocked(self) -> None:
        sim = await self.boot_int(timed=True)
        await self.in_icebreaker(sim)
        sim.session.manual = True
        speaking = asyncio.create_task(
            sim.interview._say_text("Tell me about your last role.", interruptible=True, marker="sim", voice=INTERVIEWER)
        )
        await self.settle()
        self.ask(sim, "faces_multiple", "cc33cc33")
        sim.interview._begin_exit("complete")
        await self.flushed(sim)
        self.assertEqual(self.outcomes(sim), [("faces_multiple", "phase_blocked")])
        sim.session.release()
        await speaking

    async def test_a_line_the_tts_refuses_ends_quietly_and_counts_nothing(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_int()
            await self.in_icebreaker(sim)
            await self.tick(sim, 5)
            sim.session.raise_on_say = True
            self.ask(sim, "faces_multiple", "dd44dd44")
            await self.tick(sim, 1)
            await self.flushed(sim)
        self.assertFalse(sim.task.done())
        self.assertEqual(self.outcomes(sim), [("faces_multiple", "no_clean_point")])
        self.assertEqual(sim.interview._integrity.spoken, 0)
        self.assertIn("r1_meet_integrity_say_failed", error_types(logs))
        self.assertFalse(sim.interview._integrity.holding)


class TestOffIsInert(IntegritySim):
    # Today's handlers (before this module): the integrity mixin adds nothing to either list.
    ROOM_HANDLERS = {
        "participant_connected": ["_on_participant_connected"],
        "participant_disconnected": ["_on_participant_disconnected"],
        "track_muted": ["_on_track_muted"],
        "track_unmuted": ["_on_track_unmuted"],
        "track_published": ["_on_track_published"],
        "track_unpublished": ["_on_track_unpublished"],
        "disconnected": ["_on_room_disconnected"],
        "data_received": ["_on_data_received"],
        "participant_attributes_changed": ["_on_media_attributes_changed"],
    }

    def handler_names(self, emitter: Any) -> dict[str, list[str]]:
        return {name: [getattr(handler, "__name__", repr(handler)) for handler in handlers]
                for name, handlers in emitter.handlers.items()}

    async def run_traced(self, integrity: str | None) -> tuple[SimpleNamespace, list[str], list[dict]]:
        """A scripted stretch of interview with every integrity attribute set, with a spy on every
        function and method of ``r1_meet_integrity`` installed after the interview was built."""
        calls: list[str] = []

        def spy(name: str, original: Any) -> Any:
            def wrapper(*args: Any, **kwargs: Any) -> Any:
                calls.append(name)
                return original(*args, **kwargs)
            return wrapper

        with capture_r1_logs() as logs:
            sim = await self.boot_int(integrity)
            await self.in_icebreaker(sim)
            with contextlib.ExitStack() as stack:
                mixin = r1_meet_integrity.MeetIntegrityMixin
                for name, value in list(vars(mixin).items()):
                    if callable(value) and not name.startswith("__"):
                        stack.enter_context(mock.patch.object(mixin, name, spy(name, value)))
                for name, value in list(vars(r1_meet_integrity).items()):
                    if (callable(value) and getattr(value, "__module__", None) == r1_meet_integrity.__name__
                            and not isinstance(value, type)):
                        stack.enter_context(mock.patch.object(r1_meet_integrity, name, spy(name, value)))
                tracker = r1_meet_integrity.IntegrityTracker
                stack.enter_context(mock.patch.object(tracker, "observe", spy("observe", tracker.observe)))
                for number, rule in enumerate(LINES):
                    self.ask(sim, rule, f"{number:08x}")
                self.int_attr(sim, "face_absent", "garbage")
                await self.tick(sim, 30, step=1)
                await self.reply(sim, "I worked in retail for three years.")
                await self.tick(sim, 30, step=1)
        return sim, calls, logs

    async def test_off_and_unset_are_inert(self) -> None:
        for value in ("off", None):
            with self.subTest(value=value):
                sim, calls, logs = await self.run_traced(value)
                self.assertIsNone(sim.interview._integrity)
                self.assertEqual(calls, [])  # no integrity code ran after construction
                self.assertEqual(self.handler_names(sim.ctx.room), self.ROOM_HANDLERS)
                self.assertFalse([kind for kind in error_types(logs) if kind.startswith("r1_meet_integrity")])
                self.assertEqual(self.int_lines(sim), [])
                await self.stop(sim)

    async def test_the_spies_see_the_module_when_on(self) -> None:
        # Non-vacuous: the same stretch with the switch on runs the module (and says the lines).
        sim, calls, _logs = await self.run_traced("on")
        for name in ("_integrity_note_participant", "observe", "_integrity_due", "_integrity_turn_held",
                     "_integrity_handle_attention", "parse_value"):
            self.assertIn(name, calls)
        self.assertTrue(self.int_lines(sim))

    async def test_on_adds_exactly_one_handler(self) -> None:
        sim = await self.boot_int("on")
        expected = dict(self.ROOM_HANDLERS)
        expected["participant_attributes_changed"] = ["_on_media_attributes_changed", "_on_integrity_attributes_changed"]
        self.assertEqual(self.handler_names(sim.ctx.room), expected)

    async def test_an_invalid_value_is_off_with_one_alert(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_int("observe")
            await self.in_icebreaker(sim)
        self.assertIsNone(sim.interview._integrity)
        self.assertEqual(error_types(logs).count("r1_meet_integrity_switch_invalid"), 1)
        self.assertNotIn("observe", [line.get("error_category") for line in logs])

    async def test_a_browser_session_never_has_it(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_int("on", meet=False)
            await self.in_icebreaker(sim)
        self.assertIsNone(sim.interview._integrity)
        self.assertFalse([kind for kind in error_types(logs) if kind.startswith("r1_meet_integrity")])

    def test_every_session_hook_is_guarded(self) -> None:
        source = (HERE / "r1_session.py").read_text(encoding="utf-8").splitlines()
        hooks = [number for number, line in enumerate(source) if "M-INTEGRITY" in line]
        self.assertGreaterEqual(len(hooks), 15)
        structural = ("from r1_meet_integrity import", "class R1Interview(", "self._integrity_init(")
        for number in hooks:
            line = source[number]
            if any(marker in line for marker in structural):
                continue
            window = " ".join(source[max(0, number - 1): number + 1])
            with self.subTest(line=line.strip()):
                self.assertIn("self._integrity is not None", window)
        # Every call into the mixin from the session sits behind that guard (no await, no read when off).
        calls = [number for number, line in enumerate(source) if re.search(r"self\._integrity_[a-z_]+\(", line)]
        self.assertGreaterEqual(len(calls), 12)
        for number in calls:
            line = source[number]
            if "self._integrity_init(" in line:
                continue
            with self.subTest(call=line.strip()):
                self.assertIn("self._integrity is not None", " ".join(source[number - 1: number + 1]))


if __name__ == "__main__":
    unittest.main()
