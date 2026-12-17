"""Slice 1, "Lexy tells the truth about the camera" (``r1_lexy_sight``, ``R1_LEXY_SIGHT``).

Pure parts (the switch, the receiver, the question detector, the guard rules) and scripted Meet
sessions on the fakes of ``test_r1_core`` / ``test_r1_meet_media`` (no model, no network).
"""
from __future__ import annotations

import json
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from r1_guard import GuardContext, StreamGuard  # noqa: E402
from r1_lexy_sight import (  # noqa: E402
    SIGHT_STALE_SECONDS,
    STEP_OUT_FIXED,
    TRUTH,
    PresenceReceiver,
    SightGuard,
    SightState,
    facts_block,
    is_camera_question,
    sight_check,
    sight_enabled,
)
from r1_phases import R1Phase  # noqa: E402
from r1_tts import LEARNER  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    setUpModule,  # noqa: F401 - the structured logger stays quiet in this module too
    tearDownModule,  # noqa: F401
    capture_r1_logs,
    error_types,
)
from tests.test_r1_meet_media import MediaSim  # noqa: E402


def packet(face: str = "present", *, epoch: int = 1, seq: int = 1, faces: int | None = None,
           video: str = "on", why: str = "ok", absent_ms: int = 0, **extra: Any) -> bytes:
    body = {
        "v": 1, "kind": "presence", "epoch": epoch, "seq": seq, "face": face,
        "faces": (1 if face == "present" else 0) if faces is None else faces,
        "video": video, "why": why, "absent_ms": absent_ms, **extra,
    }
    return json.dumps(body).encode()


class Clock:
    def __init__(self) -> None:
        self.value = 0.0

    def __call__(self) -> float:
        return self.value


# ------------------------------------------------------------------------------------- pure


class TestTheSwitch(unittest.TestCase):
    def test_only_on_is_on(self) -> None:
        self.assertFalse(sight_enabled({}))
        for value in ("", "off", "1", "true", "yes", "enabled", "staff"):
            self.assertFalse(sight_enabled({"R1_LEXY_SIGHT": value}), value)
        for value in ("on", " ON ", "On"):
            self.assertTrue(sight_enabled({"R1_LEXY_SIGHT": value}), value)


class TestTheReceiver(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = Clock()
        self.rx = PresenceReceiver(self.clock)

    def test_inactive_until_the_first_valid_packet(self) -> None:
        self.assertFalse(self.rx.active)
        self.assertIsNone(self.rx.current())
        self.assertEqual(self.rx.accept(b"not json")[0], "payload")
        self.assertFalse(self.rx.active)
        self.assertEqual(self.rx.accept(packet())[0], "first")
        self.assertTrue(self.rx.active)
        self.assertEqual(self.rx.current(), SightState("present", 1, "on", "ok"))

    def test_ordered_by_epoch_then_seq_and_a_reconnect_restarts_seq(self) -> None:
        self.rx.accept(packet(seq=5))
        self.assertEqual(self.rx.accept(packet("absent", seq=4))[0], "order")
        self.assertEqual(self.rx.accept(packet("absent", seq=5))[0], "order")
        self.assertEqual(self.rx.current().face, "present")
        self.assertEqual(self.rx.accept(packet(seq=6))[0], "same")
        # the watcher reconnected: a new epoch, seq starts again at 1
        self.assertEqual(self.rx.accept(packet("absent", epoch=2, seq=1))[0], "change")
        self.assertEqual(self.rx.current().face, "absent")
        self.assertEqual(self.rx.accept(packet(epoch=1, seq=99))[0], "order")

    def test_stale_after_12_s_of_its_own_receive_time(self) -> None:
        self.rx.accept(packet())
        self.clock.value = SIGHT_STALE_SECONDS
        self.assertEqual(self.rx.current().face, "present")
        self.clock.value = SIGHT_STALE_SECONDS + 0.1
        self.assertEqual(self.rx.current().key, "unknown")
        self.assertTrue(self.rx.take_stale_note())
        self.assertFalse(self.rx.take_stale_note())  # once per silence
        self.rx.accept(packet(seq=2))
        self.assertEqual(self.rx.current().face, "present")

    def test_the_payload_is_pinned(self) -> None:
        bad = [
            packet(face="maybe"), packet(video="off"), packet(why="camera"), packet(faces=33),
            packet(seq=0), packet(epoch=0), packet(absent_ms=-1), packet(v=True), packet(v=1.0),
            json.dumps({"v": 2, "kind": "presence"}).encode(), json.dumps([1]).encode(),
            b"x" * 600, "a string, not bytes",
        ]
        for data in bad:
            self.assertEqual(self.rx.accept(data)[0], "payload", data)
        self.assertFalse(self.rx.active)

    def test_an_unknown_extra_key_is_ignored(self) -> None:
        # The API may add fields before every voice worker is updated: the known keys still count.
        self.assertEqual(self.rx.accept(packet(extra=1, scene="desk"))[0], "first")
        self.assertEqual(self.rx.current().face, "present")
        self.assertEqual(self.rx.accept(packet(seq=2, extra=1, face="maybe"))[0], "payload")


class TestTheQuestion(unittest.TestCase):
    YES = [
        "Can you see me?",
        "can you see me",
        "Could you see me okay?",
        "Do you see me?",
        "Are you able to see me?",
        "Are you seeing me?",
        "Can you see my face?",
        "Can you see my camera?",
        "can you see my video",
        "You can see me, right?",
        "You can see me?",
        "Is my camera on?",
        "Is my video working?",
        "Is my face visible?",
        "is my camera showing",
        "Am I visible?",
        "Am I on camera?",
        "Am I in frame?",
        "Am I in view?",
        "Lexy, is the camera working on your side?",
        "Lexy can you see me now?",
        "Can you seem me?",
        "Hello? Can you see me now?",
        "Sorry, just checking, can you see me?",
        "Can you see me, Lexy?",
    ]
    NO = [
        "I see.",
        "Let me see.",
        "See you tomorrow.",
        "You'll see.",
        "As you can see, I have five years in sales.",
        "Do you see my point?",
        "Can you see me helping you with this course?",
        "Can you see the link I sent?",
        "Can you see your screen?",
        "Can you see my screen?",
        "Can you see the slides?",
        "Did you get the brochure?",
        "Can you see me, Meera?",
        "I can see why that matters to you.",
        "So yeah, you can see my experience fits the role well and I really want this.",
        "",
        "Can you see me on that course with my background and my two kids and the job and everything going on?",
    ]

    def test_asks(self) -> None:
        for text in self.YES:
            self.assertTrue(is_camera_question(text), text)

    def test_does_not_ask(self) -> None:
        for text in self.NO:
            self.assertFalse(is_camera_question(text), text)


class TestTheGuardRules(unittest.TestCase):
    def test_audio_only_is_always_replaced(self) -> None:
        for sentence in ("This is an audio-only call.", "We're audio only here.", "I only have your audio.",
                         "It's just audio on my side.", "It's a voice-only interview."):
            for key in TRUTH:
                for camera_turn in (True, False):
                    self.assertEqual(sight_check(sentence, SightGuard(key, camera_turn))[0], "replace", sentence)

    def test_claims_that_match_the_check_on_a_camera_turn_stay(self) -> None:
        self.assertEqual(sight_check("Yes, I can see you.", SightGuard("present", True)), ("keep", ""))
        self.assertEqual(sight_check("Your camera is on.", SightGuard("present", True)), ("keep", ""))
        self.assertEqual(sight_check("I can't see your face right now.", SightGuard("absent", True)), ("keep", ""))
        self.assertEqual(sight_check("I can't see you at the moment.", SightGuard("stalled", True)), ("keep", ""))

    def test_claims_against_the_check_or_unprompted_are_replaced(self) -> None:
        self.assertEqual(sight_check("Yes, I can see you clearly.", SightGuard("absent", True))[1], "claim_contradicts")
        self.assertEqual(sight_check("I can't see you.", SightGuard("present", True))[1], "claim_contradicts")
        self.assertEqual(sight_check("I can't see you.", SightGuard("unknown", True))[1], "claim_contradicts")
        self.assertEqual(sight_check("Your camera is off.", SightGuard("present", True))[1], "claim_contradicts")
        self.assertEqual(sight_check("I can see you now.", SightGuard("present", False))[1], "claim_unprompted")

    def test_ordinary_seeing_passes(self) -> None:
        for sentence in ("I see.", "I see, that makes sense.", "I can see why that matters.",
                         "I can see how that would help.", "I can see that you've done this before.",
                         "As you can see, it's a long course.", "See you soon.", "I can see you're keen.",
                         "I see you've worked in sales."):
            self.assertEqual(sight_check(sentence, SightGuard("absent", False)), ("keep", ""), sentence)

    def test_appearance_remarks_go(self) -> None:
        for sentence in ("You look great today.", "Nice background!", "You're looking sharp."):
            self.assertEqual(sight_check(sentence, SightGuard("present", True))[0], "drop", sentence)

    def test_the_stream_guard_swaps_in_the_truth_once(self) -> None:
        ctx = GuardContext(phase="icebreaker", sight=SightGuard("unknown", True))
        guard = StreamGuard(ctx)
        out = [*guard.feed("Sure. This is an audio-only call. I can't see you either. Tell me more."), *guard.flush()]
        text = " ".join(out)
        self.assertNotIn("audio", text.lower())
        self.assertEqual(text.count(TRUTH["unknown"]), 1)
        self.assertIn("Tell me more.", text)
        # logged on their own: never a guard row, never in the ledger or the three-hit limit
        self.assertEqual({hit.category for hit in guard.sight_hits}, {"sight"})
        self.assertEqual(guard.result.hits, ())

    def test_without_sight_the_guard_is_unchanged(self) -> None:
        text = "Sure. This is an audio-only call. Tell me more."
        plain = StreamGuard(GuardContext(phase="icebreaker"))
        self.assertIn("audio-only", " ".join([*plain.feed(text), *plain.flush()]))

    def test_the_facts_block_is_undated(self) -> None:
        block = facts_block(SightState("present", 1, "on", "ok"))
        self.assertTrue(block.startswith("[camera check: face=present; faces=1; video=on]"))
        self.assertNotRegex(block, r"\d{1,2}:\d{2}|\d{4}-\d{2}")


# ------------------------------------------------------------------------------------- sessions


class SightSim(MediaSim):
    async def boot_sight(self, sight: str | None = "on", **kwargs: Any) -> SimpleNamespace:
        patcher = mock.patch.dict(os.environ, {"R1_LEXY_SIGHT": sight} if sight is not None else {})
        patcher.start()
        self.addCleanup(patcher.stop)
        if sight is None:
            os.environ.pop("R1_LEXY_SIGHT", None)
        sim = await self.boot("on", mic="on", cam="on", **kwargs)
        sim.phases = []
        start = sim.interview._start_text

        def spy(text: str, *, interruptible: bool, marker: str, voice: str) -> Any:
            sim.phases.append((marker, sim.interview.machine.phase))
            return start(text, interruptible=interruptible, marker=marker, voice=voice)

        sim.interview._start_text = spy  # type: ignore[method-assign]
        return sim

    def send(self, sim: SimpleNamespace, data: bytes, *, participant: Any = None) -> None:
        sim.ctx.room.emit("data_received", SimpleNamespace(topic="r1presence", participant=participant, data=data))

    async def note_for(self, sim: SimpleNamespace, text: str) -> str | None:
        await self.speak(sim, text)
        return sim.interview._latest_reply.note


class TestInert(SightSim):
    async def test_off_ignores_packets_and_changes_no_note(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_sight(None)
            self.assertIsNone(sim.interview._sight)
            await self.in_icebreaker(sim)
            self.send(sim, packet())
            note = await self.note_for(sim, "Can you see me?")
        self.assertNotIn("camera check", note or "")
        self.assertNotIn("r1_lexy_presence", error_types(logs))
        self.assertIsNone(getattr(sim.interview._latest_reply, "sight_turn", None))

    async def test_on_but_before_any_packet_nothing_changes(self) -> None:
        sim = await self.boot_sight("on")
        self.assertIsNotNone(sim.interview._sight)
        await self.in_icebreaker(sim)
        note = await self.note_for(sim, "Can you see me?")
        self.assertNotIn("camera check", note or "")
        ctx = sim.interview._interviewer_guard_context(sim.interview._latest_reply)
        self.assertIsNone(ctx.sight)

    async def test_a_packet_from_a_participant_is_refused(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_sight("on")
            self.send(sim, packet(), participant=SimpleNamespace(identity="meet-3f2a9c1e"))
        self.assertFalse(sim.interview._sight.active)
        self.assertIn("r1_lexy_presence_rejected", error_types(logs))

    async def test_a_browser_round_never_turns_it_on(self) -> None:
        sim = await self.boot_sight("on", meet=False)
        self.assertIsNone(sim.interview._sight)


class TestInterviewerPhases(SightSim):
    async def test_a_camera_turn_gets_the_facts_and_other_turns_are_byte_identical(self) -> None:
        off = await self.boot_sight(None)
        await self.in_icebreaker(off)
        plain_note = await self.note_for(off, "I work in retail sales at the moment.")

        sim = await self.boot_sight("on")
        await self.in_icebreaker(sim)
        with capture_r1_logs() as logs:
            self.send(sim, packet("present"))
        self.assertIn("r1_lexy_presence", error_types(logs))
        self.assertTrue(sim.interview._sight.active)
        note = await self.note_for(sim, "I work in retail sales at the moment.")
        self.assertEqual(note, plain_note)
        self.assertNotIn("camera check", note or "")
        reply = sim.interview._latest_reply
        self.assertFalse(sim.interview._interviewer_guard_context(reply).sight.camera_turn)

        self.send(sim, packet("absent", seq=2))
        note = await self.note_for(sim, "Sorry, can you see me?")
        self.assertIn("[camera check: face=absent; faces=0; video=on]", note)
        reply = sim.interview._latest_reply
        sight = sim.interview._interviewer_guard_context(reply).sight
        self.assertTrue(sight.camera_turn)
        self.assertEqual(sight.state_key, "absent")

    async def test_a_silent_watcher_reads_unknown_after_12_s(self) -> None:
        sim = await self.boot_sight("on")
        await self.in_icebreaker(sim)
        self.send(sim, packet("present"))
        sim.clock.advance(SIGHT_STALE_SECONDS + 1)
        note = await self.note_for(sim, "Can you see me?")
        self.assertIn("[camera check: face=unknown; faces=0; video=unknown]", note)


class TestTheMockCall(SightSim):
    LEARNER_LINE = "Yes, I did fill in that form. So what is the course actually about?"

    async def into_roleplay(self, sim: SimpleNamespace) -> None:
        await self.in_icebreaker(sim)
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        await self.played_out(sim)
        sim.interview._history.append(
            {"seq": 999, "role": "bot", "text": self.LEARNER_LINE, "phase": "roleplay", "voice": LEARNER}
        )

    async def test_steps_out_answers_then_the_learner_says_her_line_again(self) -> None:
        sim = await self.boot_sight("on")
        await self.into_roleplay(sim)
        self.send(sim, packet("present"))

        async def runner(messages: list[dict[str, str]]) -> str:
            self.assertIn("face=present", messages[0]["content"])
            return "Yes, I can see you on camera just fine, so let's get back to the call."

        sim.interview._sight_runner = runner
        before = len(sim.transcript)
        with capture_r1_logs() as logs:
            await self.speak(sim, "Sorry, can you see me?")
            await self.tick(sim, 1)
        lines = sim.transcript[before + 1:]
        self.assertEqual(lines[0][1:], ("Lexy", "Yes, I can see you on camera just fine, so let's get back to the call."))
        self.assertEqual(lines[1][1:], ("Learner", self.LEARNER_LINE))
        # R stopped while she answered (ASIDE), and the replay is in the role-play again
        self.assertIn(("L-SIGHT-STEP-OUT", R1Phase.ASIDE), sim.phases)
        self.assertIn(("L-SIGHT-REPLAY", R1Phase.ROLEPLAY), sim.phases)
        self.assertIs(sim.interview.machine.phase, R1Phase.ROLEPLAY)
        # the turn is out of the learner's context, as every aside turn
        asked = [item for item in sim.interview._history if item.get("role") == "candidate"][-1]
        self.assertEqual(asked.get("phase"), "aside")
        steps = [line for line in logs if line.get("error_type") == "r1_lexy_step_out"]
        self.assertEqual([line.get("error_category") for line in steps], ["generated"])
        turns = [line for line in logs if line.get("error_type") == "r1_lexy_camera_turn"]
        self.assertEqual([line.get("error_category") for line in turns], ["step_out"])

    async def test_a_camera_question_while_the_learner_line_is_said_again_is_absorbed(self) -> None:
        sim = await self.boot_sight("on")
        await self.into_roleplay(sim)
        self.send(sim, packet("present"))
        sim.interview._sight_stepping = True  # the replay is under way (role-play again)
        turn = sim.interview.engine.turn
        with capture_r1_logs() as logs:
            await self.speak(sim, "Hello? Can you see me?")
            await self.tick(sim, 1)
        self.assertEqual(sim.interview.engine.turn, turn)  # never a learner turn
        turns = [line.get("error_category") for line in logs if line.get("error_type") == "r1_lexy_camera_turn"]
        self.assertEqual(turns, ["absorbed"])
        self.assertNotIn("r1_lexy_step_out", [line.get("error_type") for line in logs])  # no second step-out
        asked = [item for item in sim.interview._history if item.get("role") == "candidate"][-1]
        self.assertEqual(asked.get("phase"), "aside")

    async def test_the_replay_and_an_aside_answer_are_aside_rows_in_any_phase(self) -> None:
        sim = await self.boot_sight("on")
        interview = sim.interview
        interview._sight_aside_speeches.add("speech-9")
        replay = SimpleNamespace(handle=SimpleNamespace(id="speech-9"), reply=None)
        self.assertEqual(interview._sight_slot_phase(replay, "roleplay"), "aside")
        self.assertEqual(interview._sight_slot_phase(replay, "roleplay"), "roleplay")  # used once
        answer = SimpleNamespace(handle=SimpleNamespace(id="speech-10"), reply=SimpleNamespace(sight_aside=True))
        self.assertEqual(interview._sight_slot_phase(answer, "roleplay"), "aside")
        other = SimpleNamespace(handle=SimpleNamespace(id="speech-11"), reply=SimpleNamespace(plan=None))
        self.assertEqual(interview._sight_slot_phase(other, "roleplay"), "roleplay")

    async def test_a_late_or_failed_generation_speaks_a_fixed_line(self) -> None:
        sim = await self.boot_sight("on")
        await self.into_roleplay(sim)
        self.send(sim, packet("absent", absent_ms=4000))

        async def failing(_messages: list[dict[str, str]]) -> str:
            raise RuntimeError("provider down")

        sim.interview._sight_runner = failing
        before = len(sim.transcript)
        await self.speak(sim, "Can you see me?")
        await self.tick(sim, 1)
        lines = sim.transcript[before + 1:]
        self.assertIn(lines[0][2], STEP_OUT_FIXED["absent"])
        self.assertEqual(lines[0][1], "Lexy")
        self.assertEqual(lines[1][1:], ("Learner", self.LEARNER_LINE))

    async def test_a_generated_sentence_against_the_check_is_never_spoken(self) -> None:
        sim = await self.boot_sight("on")
        await self.into_roleplay(sim)
        self.send(sim, packet("unknown", video="stalled", why="stalled"))

        async def wrong(_messages: list[dict[str, str]]) -> str:
            return "Yes, I can see you perfectly, back to the call."

        sim.interview._sight_runner = wrong
        before = len(sim.transcript)
        await self.speak(sim, "Am I on camera?")
        await self.tick(sim, 1)
        self.assertIn(sim.transcript[before + 1][2], STEP_OUT_FIXED["stalled"])

    async def test_an_ordinary_turn_in_the_mock_call_is_untouched(self) -> None:
        sim = await self.boot_sight("on")
        await self.into_roleplay(sim)
        self.send(sim, packet("present"))
        called = []

        async def runner(_messages: list[dict[str, str]]) -> str:
            called.append(1)
            return "x"

        sim.interview._sight_runner = runner
        await self.speak(sim, "Can you see the link I sent you?")
        self.assertEqual(called, [])
        self.assertNotIn(("L-SIGHT-STEP-OUT", R1Phase.ASIDE), sim.phases)

    async def test_speculation_skips_a_camera_turn_only(self) -> None:
        sim = await self.boot_sight("on")
        await self.into_roleplay(sim)
        self.send(sim, packet("present"))
        interview = sim.interview
        interview._spec_enabled = True
        interview._spec_runner = lambda _messages: None
        self.assertIsNotNone(interview.engine)  # built lazily
        interview._user_state = "listening"
        sim.session.current_speech = None
        interview._turn_finals = ["Can you see me?"]
        interview._speculate_reply(SimpleNamespace(index=77))
        self.assertEqual(interview._spec_counts.get("skipped_camera"), 1)
        interview._turn_finals = ["What does the course cost?"]
        interview._speculate_reply(SimpleNamespace(index=78))
        self.assertEqual(interview._spec_counts.get("skipped_camera"), 1)

    async def test_off_the_camera_question_goes_to_the_learner_as_before(self) -> None:
        sim = await self.boot_sight(None)
        await self.into_roleplay(sim)
        self.send(sim, packet("present"))
        await self.speak(sim, "Can you see me?")
        await self.tick(sim, 1)
        self.assertNotIn("L-SIGHT-STEP-OUT", [marker for marker, _phase in sim.phases])


if __name__ == "__main__":
    unittest.main()
