"""Slice S5: Lexy's full vision, proctoring and voice stack in the structured phases.

Design v3 sections 1.2, 5.2 and 5.4 (B1: one live-phase constant), owner requirement C of
``decisions-3.md`` (every structured bot runs the same vision, proctoring and voice stack as the mock
call; the read-aloud that enrols the candidate's voice runs in every structured interview whatever
the small-talk setting), and the S5 acceptance list of 9.1: on Meet, in QUALIFY and CORE, the camera
off pauses, a missing face starts an episode, the identity line is spoken, the integrity line is
spoken, a disconnect pauses and resumes the same phase; each module's phase set equals the shared
constant of ``r1_phases``.

Part 1 (the phase sets) is pure and runs today; it fails until the voice engine slice points every
module at the shared constants.  Part 2 runs real structured sessions on the harnesses of
``test_r1_meet_media``, ``test_r1_face_session_independent``, ``test_r1_identity_a2_session`` and
``test_r1_meet_integrity`` through ``test_r1_structured_session.StructuredSim``.

Written by the independent test writer from the design.  Names the design does not fix are in the
assumption block of ``test_r1_structured_session``.
"""
from __future__ import annotations

import asyncio
import contextlib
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

import r1_lexy_scene  # noqa: E402
import r1_meet_integrity  # noqa: E402
import r1_phases  # noqa: E402
import r1_script  # noqa: E402
import r1_session  # noqa: E402
from r1_face_episode import CARRY_ON_LINE  # noqa: E402
from r1_face_lines import FIXED_LINES  # noqa: E402
from r1_meet_media import PAUSE_LINES, RESUME_LINE  # noqa: E402
from r1_phases import R1Phase  # noqa: E402
from r1_session import R1Interview  # noqa: E402
from tests.test_r1_core import tearDownModule  # noqa: E402,F401 - quiet logger
from tests.test_r1_structured_session import setUpModule  # noqa: E402,F401 - the SDK guard + quiet logger
from tests.test_r1_face_session_independent import FaceCase  # noqa: E402
from tests.test_r1_identity_a2_session import IdentCase  # noqa: E402
from tests.test_r1_meet_integrity import IntegritySim  # noqa: E402
from tests.test_r1_structured_session import (  # noqa: E402
    ANSWER,
    ledger_of,
    StructuredSim,
    structured_context,
    topic,
)

LIVE = frozenset(r1_phases.LIVE_PHASES)
SCENE = frozenset(r1_phases.SCENE_PHASES)
INTEGRITY_EXTRA = frozenset(r1_phases.INTEGRITY_SPEAK_EXTRA)


# =================================================================================================
# Part 1. Each module's phase set equals the shared constant (design 5.4, B1).  Pure.
# =================================================================================================
class _Stub(SimpleNamespace):
    pass


class TestEveryModuleReadsTheSharedPhaseConstants(unittest.TestCase):
    def test_the_shared_constants_hold_the_structured_phases(self) -> None:
        for phase in (R1Phase.INTRO, R1Phase.QUALIFY, R1Phase.CORE):
            with self.subTest(phase=phase.value):
                self.assertIn(phase, LIVE)
                self.assertIn(phase, SCENE)
                self.assertIn(phase, INTEGRITY_EXTRA)

    def test_the_session_live_phases_are_the_shared_constant(self) -> None:
        self.assertEqual(set(r1_session._LIVE_PHASES), set(LIVE))

    def test_the_media_gate_live_phases_are_the_shared_constant(self) -> None:
        # The face and identity episodes are gated by the same method (design 5.4).
        method = R1Interview._media_in_live_phase
        for phase in R1Phase:
            stub = _Stub(_exiting=False, _candidate_present=True, machine=SimpleNamespace(phase=phase))
            with self.subTest(phase=phase.value):
                self.assertEqual(bool(method(stub)), phase in LIVE)

    def test_the_integrity_speak_phases_add_exactly_the_structured_phases(self) -> None:
        speak = r1_meet_integrity.SPEAK_PHASES
        spoken = r1_meet_integrity.SPOKEN_RULES
        # The role-play entries are unchanged.
        self.assertEqual(speak[R1Phase.ICEBREAKER], spoken)
        self.assertEqual(speak[R1Phase.TRANSITION], spoken - r1_meet_integrity.FACE_READING_RULES)
        self.assertEqual(speak[R1Phase.ROLEPLAY], r1_meet_integrity.MOCK_CALL_RULES)
        self.assertEqual(speak[R1Phase.WRAPUP], spoken)
        self.assertEqual(set(speak), {R1Phase.ICEBREAKER, R1Phase.TRANSITION, R1Phase.ROLEPLAY, R1Phase.WRAPUP}
                         | set(INTEGRITY_EXTRA))
        for phase in INTEGRITY_EXTRA:
            with self.subTest(phase=phase.value):
                self.assertEqual(speak[phase], spoken)

    def scene_block(self, phase: R1Phase) -> str | None:
        rt = SimpleNamespace(compliments=SimpleNamespace(enabled=True),
                             receiver=SimpleNamespace(newest=SimpleNamespace(compliments=True, note=None)),
                             window=None, ask=None)
        stub = _Stub(_scene=rt, _face=None, _media_holding=False, _integrity=None, _ident=None,
                     machine=SimpleNamespace(phase=phase), _stop_outcome=lambda: "stopping", _clock=lambda: 0.0)
        return R1Interview._scene_block(stub, rt)

    def test_the_scene_compliment_phases_are_the_shared_constant(self) -> None:
        for phase in R1Phase:
            with self.subTest(phase=phase.value):
                result = self.scene_block(phase)
                self.assertEqual(result != "phase", phase in SCENE, result)

    def test_the_scene_ask_phases_are_the_shared_constant(self) -> None:
        for phase in R1Phase:
            rt = SimpleNamespace(ask=SimpleNamespace(deferred=False, received_at=0.0), m044_at=None)
            stub = _Stub(machine=SimpleNamespace(phase=phase), _clock=lambda: 0.0,
                         _sight_state=lambda: SimpleNamespace(face="present", faces=2),
                         _face_busy=lambda: False, _scene_ask_block=lambda _rt: None)
            result = R1Interview._scene_ask_state(stub, rt)
            with self.subTest(phase=phase.value):
                if phase in (R1Phase.ROLEPLAY, R1Phase.ASIDE, R1Phase.ROLEPLAY_EXIT):
                    self.assertEqual(result, "defer")
                elif phase in (R1Phase.CLOSING, R1Phase.FINISHING, R1Phase.ABORTED):
                    self.assertEqual(result, "expired")
                else:
                    self.assertEqual(result, "due" if phase in SCENE else "wait")

    def test_no_module_keeps_its_own_copy_of_the_list(self) -> None:
        old = "R1Phase.OPENING, R1Phase.ICEBREAKER, R1Phase.TRANSITION, R1Phase.WRAPUP"
        source = Path(r1_lexy_scene.__file__).read_text(encoding="utf-8")
        self.assertNotIn(old, source, "r1_lexy_scene still holds its own scene phase list")
        self.assertIn("SCENE_PHASES", source)
        media = (HERE / "r1_meet_media.py").read_text(encoding="utf-8")
        self.assertIn("LIVE_PHASES", media)


# =================================================================================================
# Part 2. Real structured sessions on Meet.
# =================================================================================================
QUIET_OPENING = {"R1_LEXY_SMALL_TALK": "off", "R1_LEXY_READ_ALOUD": "off"}


class PhaseHelpers:
    async def reach(self, sim: SimpleNamespace, phase: R1Phase, seconds: float = 180) -> None:
        waited = 0.0
        while sim.interview.machine.phase is not phase:
            if sim.task.done() or waited > seconds:
                self.fail(f"never reached {phase.value}; at {sim.interview.machine.phase.value}")  # type: ignore[attr-defined]
            await self.tick(sim, 1)  # type: ignore[attr-defined]
            waited += 1
        await self.played_out(sim)  # type: ignore[attr-defined]
        await self.tick(sim, 2)  # type: ignore[attr-defined]

    def script_for(self, phase: R1Phase) -> dict[str, Any]:
        if phase is R1Phase.QUALIFY:
            return structured_context(checks=[topic("criteria", pass_rule="Says yes to working from Bengaluru."),
                                              topic("criteria", pass_rule="Says yes.")])
        return structured_context(core=[topic(), topic()])

    def quiet(self, extra: dict[str, str] | None = None) -> None:
        patcher = mock.patch.dict(os.environ, {**QUIET_OPENING, **(extra or {})})
        patcher.start()
        self.addCleanup(patcher.stop)  # type: ignore[attr-defined]


class StructuredMedia(PhaseHelpers, StructuredSim):
    async def check_camera_pause(self, phase: R1Phase) -> None:
        self.quiet()
        self.ctx_structured = self.script_for(phase)
        sim = await self.boot("on", mic="on", cam="on", meet=True)
        await self.reach(sim, phase)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["cam"])
        self.assertEqual(sim.interview.machine.transcript_phase(), phase.value)
        self.media(sim, cam="on")
        await self.tick(sim, 3)
        self.assertIs(sim.interview.machine.phase, phase)
        self.assertIn(RESUME_LINE, self.said(sim))

    async def test_camera_off_pauses_in_core(self) -> None:
        await self.check_camera_pause(R1Phase.CORE)

    async def test_camera_off_pauses_in_qualify(self) -> None:
        await self.check_camera_pause(R1Phase.QUALIFY)

    async def check_disconnect(self, phase: R1Phase) -> None:
        self.quiet()
        self.ctx_structured = self.script_for(phase)
        sim = await self.boot("on", mic="on", cam="on", meet=True)
        await self.reach(sim, phase)
        participant = sim.ctx.room.remote_participants[sim.bridge.identity]
        sim.ctx.room.emit("participant_disconnected", participant)
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_DISCONNECTED)
        self.assertEqual(sim.interview.machine.transcript_phase(), phase.value)
        sim.ctx.room.emit("participant_connected", participant)
        await self.tick(sim, 3)
        self.assertIs(sim.interview.machine.phase, phase)
        self.assertFalse(sim.task.done())

    async def test_a_disconnect_in_core_pauses_and_resumes_core(self) -> None:
        await self.check_disconnect(R1Phase.CORE)

    async def test_a_disconnect_in_qualify_pauses_and_resumes_qualify(self) -> None:
        await self.check_disconnect(R1Phase.QUALIFY)

    async def test_after_a_rejoin_the_open_question_is_restated_once(self) -> None:
        self.quiet()
        first = topic(question="Can you walk me through the last model you put into production?")
        self.ctx_structured = structured_context(core=[first, topic()])
        sim = await self.boot("on", mic="on", cam="on", meet=True)
        await self.reach(sim, R1Phase.CORE)
        before = len(self.said(sim))
        participant = sim.ctx.room.remote_participants[sim.bridge.identity]
        sim.ctx.room.emit("participant_disconnected", participant)
        await self.tick(sim, 5)
        sim.ctx.room.emit("participant_connected", participant)
        await self.tick(sim, 5)
        restated = [text for text in self.said(sim)[before:] if first["question"] in text]
        self.assertEqual(len(restated), 1, self.said(sim)[before:])


class StructuredFace(PhaseHelpers, StructuredSim, FaceCase):
    async def check_face(self, phase: R1Phase) -> None:
        self.quiet()
        self.ctx_structured = self.script_for(phase)
        sim = await self.boot_face("on")
        await self.reach(sim, phase)
        self.send(sim, "absent", episode="9-1")
        await self.settle()
        await self.played_out(sim)
        said = self.face_said(sim)
        self.assertEqual(len(said), 1, said)
        self.assertIn(said[0], FIXED_LINES["first"])
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertEqual(sim.interview.machine.transcript_phase(), phase.value)
        self.assertIs(sim.interview.machine.resume_phase, phase)
        # Back in view: the thanks about 1 s later, then the interview resumes where it was.
        self.send(sim, "present", episode="9-1")
        await self.tick(sim, 2.0, step=0.25)
        self.assertIn(self.face_said(sim)[-1], FIXED_LINES["ack"])
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, phase)

    async def test_a_missing_face_starts_an_episode_in_core(self) -> None:
        await self.check_face(R1Phase.CORE)

    async def test_a_missing_face_starts_an_episode_in_qualify(self) -> None:
        await self.check_face(R1Phase.QUALIFY)


class StructuredIdentity(PhaseHelpers, StructuredSim, IdentCase):
    async def check_identity(self, phase: R1Phase) -> None:
        self.quiet()
        self.ctx_structured = self.script_for(phase)
        sim = await self.boot_ident("on", extra_env=QUIET_OPENING)
        await self.reach(sim, phase)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 2.0, step=0.25, face="mismatch", fe=1)
        said = self.ident_said(sim)
        self.assertEqual(len(said), 1, f"identity lines in {phase.value}: {said}")
        self.assertIn(said[0], r1_script.IDENTITY_LINES["face"]["first"])
        # The wrong-face hold holds the interview where it was, as in the mock call.
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertEqual(sim.interview.machine.transcript_phase(), phase.value)
        self.assertIs(sim.interview.machine.resume_phase, phase)

    async def test_the_identity_line_is_spoken_in_core(self) -> None:
        await self.check_identity(R1Phase.CORE)

    async def test_the_identity_line_is_spoken_in_qualify(self) -> None:
        await self.check_identity(R1Phase.QUALIFY)


class StructuredIntegrity(PhaseHelpers, StructuredSim, IntegritySim):
    async def check_integrity(self, phase: R1Phase) -> None:
        self.quiet()
        self.ctx_structured = self.script_for(phase)
        sim = await self.boot_int()
        await self.reach(sim, phase)
        await self.tick(sim, 5)
        before = len(sim.transcript)
        self.ask(sim, "faces_multiple", "0f0f0f0f")
        await self.tick(sim, 2, step=0.1)
        self.assertIn(r1_meet_integrity.LINES["faces_multiple"], self.said(sim)[before:])

    async def test_the_integrity_line_is_spoken_in_core(self) -> None:
        await self.check_integrity(R1Phase.CORE)

    async def test_the_integrity_line_is_spoken_in_qualify(self) -> None:
        await self.check_integrity(R1Phase.QUALIFY)


class StructuredReadAloud(PhaseHelpers, StructuredSim):
    """Owner requirement C: the read-aloud that enrols the candidate's voice runs in every structured
    interview whatever the small-talk setting (with its own switch on, as today)."""

    async def check_read_aloud(self, small_talk_switch: str, script_small_talk: bool) -> None:
        self.quiet({"R1_LEXY_READ_ALOUD": "on", "R1_LEXY_SMALL_TALK": small_talk_switch})
        first = topic(question="Can you walk me through the last model you put into production?")
        self.ctx_structured = structured_context(core=[first, topic()], small_talk=script_small_talk)
        sim = await self.boot("on", mic="on", cam="on", meet=True)
        waited = 0
        while not any(first["question"] in text for text in self.said(sim)) and waited < 240 and not sim.task.done():
            await self.tick(sim, 1)
            waited += 1
        said = self.said(sim)
        self.assertIn(r1_script.READ_REQUEST, said, "the read-aloud did not run")
        ask = next(i for i, text in enumerate(said) if first["question"] in text)
        self.assertLess(said.index(r1_script.READ_REQUEST), ask)

    async def test_the_read_aloud_runs_with_small_talk_off_everywhere(self) -> None:
        await self.check_read_aloud("off", False)

    async def test_the_read_aloud_runs_when_the_bot_turns_small_talk_off(self) -> None:
        await self.check_read_aloud("on", False)

    async def test_the_read_aloud_runs_with_small_talk_on(self) -> None:
        await self.check_read_aloud("on", True)



# =================================================================================================
# Part 3. Review B2 and the hold residual: after any hold, Lexy and the conductor are in step.
# =================================================================================================
def questions_after(sim: SimpleNamespace, since: int, questions: list[str]) -> list[str]:
    """Which of ``questions`` Lexy said after transcript position ``since``, in order (repeats kept)."""
    said = []
    for _at, who, text in sim.transcript[since:]:
        if who != "Lexy":
            continue
        for question in questions:
            if question in text:
                said.append(question)
    return said


class StructuredHoldsInStep(PhaseHelpers, StructuredSim, FaceCase):
    async def reach_core(self, *, face: bool = False, media: str = "off") -> SimpleNamespace:
        self.quiet()
        self.core = [topic(question="Can you walk me through the last model you put into production?"),
                     topic(question="How did you decide what to monitor once it was live?"),
                     topic()]
        self.ctx_structured = structured_context(core=self.core)
        if face:
            sim = await self.boot_face("on")
        else:
            sim = await self.boot(media, mic="on", cam="on", meet=True)
        await self.reach(sim, R1Phase.CORE)
        return sim

    def qs(self) -> list[str]:
        return [t["question"] for t in self.core]

    async def test_a_face_hold_while_the_judge_is_in_flight_leaves_one_next_question(self) -> None:
        sim = await self.reach_core(face=True)
        self.model.judge_delay = 0.8  # inside the 1.2 s judge deadline
        mark = len(sim.transcript)
        self.candidate_said.append(ANSWER)
        sim.session.emit("user_input_transcribed", SimpleNamespace(is_final=True, transcript=ANSWER))
        commit = asyncio.create_task(sim.session.agent.on_user_turn_completed(
            None, SimpleNamespace(text_content=ANSWER, id="msg_judge_hold")))
        await self.tick(sim, 0.25, step=0.25)
        self.send(sim, "absent", episode="7-1")
        await self.tick(sim, 1.0, step=0.25)
        with contextlib.suppress(r1_session.StopResponse):
            await asyncio.wait_for(commit, 10)
        self.send(sim, "present", episode="7-1")
        await self.tick(sim, 8, step=0.5)
        after = questions_after(sim, mark, self.qs())
        self.assertEqual(after.count(self.qs()[1]), 1, after)
        self.assertEqual(after.count(self.qs()[0]), 0, f"the answered question was asked again: {after}")
        rows = {row["topic_id"]: row for row in ledger_of(sim.interview)["topics"]}
        self.assertIsNotNone(rows[self.core[0]["id"]]["first_turn"], "the answer was dropped")
        self.assertEqual(sim.interview._conductor.current_topic.id, self.core[1]["id"])

    async def test_a_media_hold_while_the_driver_speaks_a_decided_list_asks_exactly_one_question(self) -> None:
        # Coordinator residual C: the hold ends while the next topic's first ask is still queued.  The
        # shared hold code must not re-ask the previous question before the queued ask.
        sim = await self.reach_core(media="on")
        mark = len(sim.transcript)
        sim.session.manual = True  # the line after the answer plays until release()
        await self.say_to_lexy(sim, ANSWER)
        await self.tick(sim, 0.5, step=0.25)
        self.media(sim, cam="off")
        await self.tick(sim, 6)
        sim.session.release()
        await self.tick(sim, 3)
        self.media(sim, cam="on")
        await self.tick(sim, 8)
        after = questions_after(sim, mark, self.qs())
        self.assertEqual(after, [self.qs()[1]], f"after the hold Lexy asked {after}")
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)

    async def test_after_a_face_hold_the_current_question_is_asked_exactly_once(self) -> None:
        sim = await self.reach_core(face=True)
        mark = len(sim.transcript)
        self.send(sim, "absent", episode="8-1")
        await self.tick(sim, 2, step=0.25)
        self.send(sim, "present", episode="8-1")
        await self.tick(sim, 6, step=0.5)
        after = questions_after(sim, mark, self.qs())
        self.assertEqual(after, [self.qs()[0]], after)
        # Round 4 minor: one resume line, the hold's own "carry on" or the conductor's restate, not both.
        lexy_after = [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]
        self.assertFalse(CARRY_ON_LINE in lexy_after and any(self.qs()[0] in t for t in lexy_after),
                         f"two resume lines after the hold: {lexy_after}")
        # The answer that follows is the current topic's, never dropped as stale.
        await self.say_to_lexy(sim, ANSWER)
        await self.tick(sim, 4)
        rows = {row["topic_id"]: row for row in ledger_of(sim.interview)["topics"]}
        self.assertIsNotNone(rows[self.core[0]["id"]]["first_turn"])
        self.assertIn(self.qs()[1], questions_after(sim, mark, self.qs()))

    async def test_r3_n3_after_a_hold_the_queued_question_comes_at_once_not_after_dead_air(self) -> None:
        """Round 3, N3: when a hold ends, the session re-derives and speaks at once: the next topic's
        ask follows the resume line within a few seconds (no 10 to 20 s of silence)."""
        sim = await self.reach_core(media="on")
        sim.session.manual = True
        await self.say_to_lexy(sim, ANSWER)
        await self.tick(sim, 0.5, step=0.25)
        self.media(sim, cam="off")
        await self.tick(sim, 6)
        sim.session.release()
        await self.tick(sim, 3)
        self.media(sim, cam="on")
        resumed_at = None
        asked_at = None
        for _ in range(40):
            await self.tick(sim, 0.5, step=0.5)
            for at, who, text in sim.transcript:
                if who == "Lexy" and text == RESUME_LINE and resumed_at is None:
                    resumed_at = at
                if resumed_at is not None and who == "Lexy" and self.qs()[1] in text and at >= resumed_at:
                    asked_at = at
            if asked_at is not None:
                break
        self.assertIsNotNone(resumed_at, "the hold never ended")
        self.assertIsNotNone(asked_at, "the next question never came after the hold")
        self.assertLessEqual(asked_at - resumed_at, 4.0, "dead air after the hold")


class StructuredRound5Holds(PhaseHelpers, StructuredSim, FaceCase):
    async def test_y2_three_face_holds_on_one_question_never_close_the_topic(self) -> None:
        """Y2: hold restates are not counted by the loop breaker: after three face holds on the same
        question (no candidate turn between them) the question is restated and a real answer is still
        accepted for that topic."""
        self.quiet()
        self.core = [topic(question="Can you walk me through the last model you put into production?"),
                     topic(question="How did you decide what to monitor once it was live?"), topic()]
        self.ctx_structured = structured_context(core=self.core)
        sim = await self.boot_face("on")
        await self.reach(sim, R1Phase.CORE)
        for n in range(3):
            self.send(sim, "absent", episode=f"5-{n}")
            await self.tick(sim, 2, step=0.25)
            self.send(sim, "present", episode=f"5-{n}")
            await self.tick(sim, 5, step=0.5)
            self.assertIs(sim.interview.machine.phase, R1Phase.CORE, f"after hold {n + 1}")
        lexy = [text for _at, who, text in sim.transcript if who == "Lexy"]
        self.assertTrue(any(self.core[0]["question"] in text for text in lexy[-3:]),
                        f"the question was not restated after the third hold: {lexy[-3:]}")
        self.assertFalse(any(self.core[1]["question"] in text for text in lexy), "the topic was closed by the holds")
        answer = "We shipped a ranking model and I owned its feature pipeline end to end."
        await self.say_to_lexy(sim, answer)
        await self.tick(sim, 4)
        rows = {row["topic_id"]: row for row in ledger_of(sim.interview)["topics"]}
        index = next(r["index"] for r in self.writer.saved if r["speaker"] != "bot" and r["text"] == answer)
        self.assertEqual(rows[self.core[0]["id"]]["first_turn"], index)
        self.assertNotIn(rows[self.core[0]["id"]]["status"], ("unanswered",))
        self.assertNotIn("not_understood", rows[self.core[0]["id"]]["flags"])

if __name__ == "__main__":
    unittest.main()
