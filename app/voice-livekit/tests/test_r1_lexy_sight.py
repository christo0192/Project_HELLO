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


# ======================================================= review of the foundation PR (M1, M2)

SIGHT_STATES = ("present", "absent", "stalled", "unknown")


class TestEverydayWordsStay(unittest.TestCase):
    """M1: the guard never rewrites or drops an ordinary sentence, in any state or turn."""

    REVIEWER = (
        "Yes, you're coming through loud and clear.",
        "Okay, I get the picture.",
        "Got it, I've got the picture.",
        "I can see you clearly have done your homework.",
        "I see you there.",
        "I don't see anything there.",
        "You have a great background in sales.",
        "That's a great background for this role.",
        "I love your background in B2B sales.",
    )
    EVERYDAY = (
        "I see what you mean.",
        "I see, so you moved from support into sales.",
        "I can see you've prepared for this.",
        "I can see you are ready for the mock call.",
        "I can see you in a data role a year from now.",
        "I can see you really care about your team.",
        "I can see you so clearly enjoy selling.",
        "I can see that this matters to you.",
        "I can see why the weekend batch suits you.",
        "I can see how you'd handle that objection.",
        "Now I see where you're coming from.",
        "See you tomorrow at ten.",
        "See you in the next round.",
        "See you soon, and good luck.",
        "Let's see how the mock call goes.",
        "Let me see if I have that right.",
        "We'll see what the hiring team says.",
        "You'll see the results in the second month.",
        "You'll see the dashboard once you log in.",
        "Let's look at your last role.",
        "Look, I understand the worry about the fee.",
        "That looks like a strong answer.",
        "It looks like you've thought about this.",
        "You look like a good fit for this team.",
        "You look good on paper for this role.",
        "Looking forward to hearing more.",
        "Take a look at the curriculum later.",
        "Let's step back and look at the bigger picture.",
        "That paints a clear picture of your goals.",
        "You have a clear view of your goals.",
        "From my point of view, that was a fair answer.",
        "In your view, what makes a good sales call?",
        "That's a very clear answer.",
        "Is that clear?",
        "Your point is clear.",
        "Your answer was clear and short.",
        "Clear enough, thank you.",
        "Your goals are visible in how you answered.",
        "The results are visible within a few weeks.",
        "Your background in B2B sales helps here.",
        "With your background, the switch makes sense.",
        "Tell me a bit about your background.",
        "Your experience shows in that answer.",
        "The course has recorded video lessons.",
        "Every class is recorded on video.",
        "Your video lessons are available for a year.",
        "You can watch the video lessons on your phone.",
        "We'll do the mock call on camera like any normal call.",
        "Light reading before the session helps.",
        "That sheds some light on your choice.",
        "Let me shed light on how the mock call works.",
        "I'd love to see you succeed in this role.",
        "It would be great to see you in the next round.",
        "We don't see many candidates with that mix.",
        "I don't see a problem with that.",
        "I don't see you having any trouble with the role-play.",
        "Can't wait to see you in the next round.",
        "That's a great setup for a demo call.",
        "You've got a nice setup for remote work, from what you described.",
        "I get the point.",
        "I've got the gist of it.",
        "I have your answer, thank you.",
        "I have your resume in front of me.",
        "Yes, I can hear you loud and clear.",
        "You're coming through fine, I can hear you well.",
        "Your voice is coming through clearly.",
        "You come across as confident.",
        "You seem ready.",
        "Your face lit up when you mentioned coaching.",
        "Picture this: a learner who has a job but wants a better one.",
        "Picture yourself a year from now.",
        "Watch out for the price objection.",
    )

    def test_the_reviewer_sentences_are_kept(self) -> None:
        self.assertAllKept(self.REVIEWER)

    def test_everyday_sentences_are_kept(self) -> None:
        self.assertGreaterEqual(len(self.EVERYDAY), 60)
        self.assertAllKept(self.EVERYDAY)

    def assertAllKept(self, sentences: tuple[str, ...]) -> None:  # noqa: N802 - unittest style
        for sentence in sentences:
            for key in SIGHT_STATES:
                for camera_turn in (True, False):
                    with self.subTest(sentence=sentence, state=key, camera_turn=camera_turn):
                        verdict = sight_check(sentence, SightGuard(key, camera_turn))
                        self.assertEqual(verdict, ("keep", ""))


class TestTheClaimFamiliesStillCount(unittest.TestCase):
    """M1: the fix keeps every real claim and denial caught."""

    POSITIVE = (
        "Yes, I can see you.", "I can see you clearly.", "I can see you clearly now.",
        "I see you fine.", "Yes, I'm able to see you.", "I am able to see you.",
        "I can clearly see you.", "Yes, I'm able to see you, back to the call.",
        "Yep, can see you fine.", "I can see your face now.", "I have your video.",
        "Your camera is on.", "Your camera's working.", "Your video is working.",
        "Your video is coming through fine.", "You're on camera.", "You are visible.",
        "Yes, you're on my screen.", "I can see you, so let's begin.",
    )
    NEGATIVE = (
        "I can't see you.", "I cannot see your face.", "I'm not able to see you.",
        "I'm unable to see you.", "I'm not seeing you.", "Sorry, I'm not able to see your face.",
        "I can't really see you.", "Nope, can't see you.", "Your camera isn't on.",
        "Your face isn't visible.", "I don't have your video.", "Your camera seems to be off.",
        "Your video is frozen.", "You're not on camera.", "You're out of frame.",
        "I'm not getting your video.", "I can't see you at all anymore.",
    )

    def test_positive_claims(self) -> None:
        for sentence in self.POSITIVE:
            with self.subTest(sentence=sentence):
                self.assertEqual(sight_check(sentence, SightGuard("present", True)), ("keep", ""))
                self.assertEqual(sight_check(sentence, SightGuard("absent", True))[0], "replace")
                self.assertEqual(sight_check(sentence, SightGuard("present", False))[0], "replace")

    def test_negative_claims(self) -> None:
        for sentence in self.NEGATIVE:
            with self.subTest(sentence=sentence):
                self.assertEqual(sight_check(sentence, SightGuard("absent", True)), ("keep", ""))
                self.assertEqual(sight_check(sentence, SightGuard("present", True))[0], "replace")
                self.assertEqual(sight_check(sentence, SightGuard("absent", False))[0], "replace")

    def test_a_remark_about_how_they_look_or_what_is_behind_them_still_goes(self) -> None:
        for sentence in ("You look great today.", "Lovely background.", "I love your background.",
                         "Nice background!", "I like the bookshelf behind you.",
                         "Nice room behind you.", "You're looking sharp."):
            with self.subTest(sentence=sentence):
                self.assertEqual(sight_check(sentence, SightGuard("present", True))[0], "drop")


class TestSellingTurnsAreNotCameraQuestions(unittest.TestCase):
    """M2: the name plus a camera word is never enough; a selling turn stays in the role-play."""

    REVIEWER = (
        "Lexy, our course includes recorded video lessons, so is that okay?",
        "So Lexy, do you prefer live classes or video?",
        "Is the video quality an issue for you, Lexy?",
        "Lexy, are you comfortable on camera for the mock interviews?",
        "Can you see my point about the video sessions, Lexy?",
    )
    SELLING = (
        "We record every class on video, so you never miss one.",
        "Lexy, every live class is also recorded on video.",
        "Do you prefer live classes or recorded videos?",
        "Is a webcam needed? Yes, any laptop camera works.",
        "Lexy, do you have a laptop with a camera?",
        "You only need a laptop with a working camera and a mic.",
        "Is your camera okay for the live sessions, Lexy?",
        "Can you see the dashboard on your laptop?",
        "You'll see the dashboard as soon as you enrol.",
        "Can you see the value of the mock interviews?",
        "Do you see how this fits your goals, Lexy?",
        "Can you see yourself in a data role next year?",
        "Can you see me as your mentor for the next six months?",
        "Can you see me helping you prepare for interviews?",
        "Can you see me on Monday for the demo class?",
        "Can you see me at the office on Friday?",
        "Do you see my video on the course page?",
        "Did you see my video on LinkedIn?",
        "Have you seen the video I sent you, Lexy?",
        "Is the video lesson length okay for you?",
        "Is the camera on during the mock interviews? Yes, it is.",
        "Is my video on the website useful?",
        "My video is on the course page, have a look.",
        "Look, the live classes are on camera, just like a real interview.",
        "Let's look at the schedule, Lexy.",
        "Take a look at the screen share during the demo.",
        "Can you see my screen? I'm sharing the brochure.",
        "Do you see the brochure in the chat?",
        "Our mentors review your mock interview video.",
        "The video sessions are ninety minutes long.",
        "Lexy, the video recordings stay with you for a year.",
        "Would you like to see the curriculum video?",
        "Are you getting my point about the EMI option?",
        "Are you able to see the value here, Lexy?",
        "You can see the results on our website, right?",
        "You'll see a big change in your interviews.",
        "So Lexy, is video or live better for you?",
        "Lexy, is the webcam on your laptop working for the demo?",
        "Are you seeing the benefits yet?",
        "Is my explanation of the video lessons clear?",
        "Lexy, can you see why people choose the weekend batch?",
        "Is the video player working on your phone?",
    )

    def test_the_reviewer_sentences_are_not_camera_questions(self) -> None:
        for text in self.REVIEWER:
            with self.subTest(text=text):
                self.assertFalse(is_camera_question(text))

    def test_selling_turns_are_not_camera_questions(self) -> None:
        self.assertGreaterEqual(len(self.SELLING), 40)
        for text in self.SELLING:
            with self.subTest(text=text):
                self.assertFalse(is_camera_question(text))

    def test_real_camera_questions_with_the_name_are_still_caught(self) -> None:
        for text in ("Lexy, can you see me?", "Lexy, is the camera working on your side?",
                     "Lexy is my camera on?", "Hello Lexy, am I visible?",
                     "Are you able to see me, Lexy?", "Lexy, is my video coming?"):
            with self.subTest(text=text):
                self.assertTrue(is_camera_question(text))


if __name__ == "__main__":
    unittest.main()
