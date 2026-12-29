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
import itertools
import json
import os
import sys
import time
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


# =================================================================================================
# Part 4. Owner call 2026-12-28, fault 1: an answer given around a proctoring remark is never lost.
# =================================================================================================
NOT_ANSWER = {"kind": "off_topic", "coverage": "none", "missing": [], "criteria": "unclear", "gate": "unclear",
              "changed_answer": False, "heard": None, "thin": True}
THANKS = r1_meet_integrity.THANKS_LINE
REPLY = "Okay, there is nobody else here with me."
SHORT = "Alright then."


class HeldHelpers(PhaseHelpers):
    """The candidate's speech as separate events, so it can overlap her lines."""

    def judge_replies_as_no_answer(self) -> None:
        """The model reads everything as an answer but the plain replies to her remark."""
        def read(answer: str) -> dict[str, Any]:
            return dict(NOT_ANSWER) if answer in (REPLY, SHORT) else self.model.default_judge(answer)  # type: ignore[attr-defined]
        self.model.judge_for = read  # type: ignore[attr-defined]

    async def core(self, boot: Any) -> SimpleNamespace:
        self.quiet()
        self.judge_replies_as_no_answer()
        self.topics = [topic(question="Can you walk me through the last model you put into production?"),
                       topic(question="How did you decide what to monitor once it was live?"), topic()]
        self.ctx_structured = structured_context(core=self.topics)
        sim = await boot()
        await self.reach(sim, R1Phase.CORE)
        await self.tick(sim, 5)  # type: ignore[attr-defined]
        return sim

    def speaking(self, sim: SimpleNamespace) -> None:
        sim.session.emit("user_state_changed", SimpleNamespace(old_state="listening", new_state="speaking"))

    def silent(self, sim: SimpleNamespace) -> None:
        sim.session.emit("user_state_changed", SimpleNamespace(old_state="speaking", new_state="listening"))

    def final(self, sim: SimpleNamespace, text: str) -> None:
        self.candidate_said.append(text)  # type: ignore[attr-defined]
        sim.transcript.append((round(sim.clock.value, 1), "Candidate", text))
        sim.session.emit("user_input_transcribed", SimpleNamespace(is_final=True, transcript=text))

    async def commit(self, sim: SimpleNamespace, text: str) -> None:
        with contextlib.suppress(r1_session.StopResponse):
            await sim.session.agent.on_user_turn_completed(
                None, SimpleNamespace(text_content=text, id=f"msg_held_{len(sim.transcript)}"))
        await self.settle()  # type: ignore[attr-defined]

    async def says(self, sim: SimpleNamespace, text: str, seconds: float = 1.0) -> None:
        """Speaks for ``seconds``, stops, and the SDK commits the turn."""
        self.speaking(sim)
        await self.tick(sim, seconds)  # type: ignore[attr-defined]
        self.final(sim, text)
        self.silent(sim)
        await self.commit(sim, text)

    def asked(self, sim: SimpleNamespace, since: int) -> list[str]:
        return questions_after(sim, since, [t["question"] for t in self.topics])

    def index_of(self, text: str) -> int:
        return next(r["index"] for r in self.writer.saved if r["speaker"] != "bot" and r["text"] == text)  # type: ignore[attr-defined]

    def row_of(self, sim: SimpleNamespace, n: int = 0) -> dict[str, Any]:
        return {r["topic_id"]: r for r in ledger_of(sim.interview)["topics"]}[self.topics[n]["id"]]


class HeldAnswerInAnIntegrityWindow(HeldHelpers, StructuredSim, IntegritySim):
    async def window(self, rule: str = "faces_multiple") -> tuple[SimpleNamespace, int]:
        sim = await self.core(self.boot_int)
        mark = len(sim.transcript)
        self.ask(sim, rule, "0f0f0f0f")
        await self.tick(sim, 2, step=0.5)
        self.assertIn(r1_meet_integrity.LINES[rule], self.said(sim)[mark:])
        return sim, mark

    async def test_a_reply_and_then_the_answer_in_one_window_move_the_interview_on(self) -> None:
        """The first real sequence: her "someone else in view" line, a short reply a few seconds later,
        then the whole answer about 45 seconds long inside the same window."""
        sim, mark = await self.window()
        own_lines: list[str] = []
        say = sim.interview._integrity_say

        async def spy(text: str, marker: str, *args: Any, **kwargs: Any) -> bool:
            own_lines.append(marker)
            return await say(text, marker, *args, **kwargs)

        sim.interview._integrity_say = spy
        await self.says(sim, REPLY)
        await self.says(sim, ANSWER, seconds=44)
        judged = len(self.model.judge_calls())
        await self.tick(sim, 12, step=0.5)
        said = [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]
        self.assertEqual(self.asked(sim, mark), [self.topics[1]["question"]], said)
        self.assertEqual(own_lines, [], "the window's own thanks was said to an answer")
        self.assertNotIn(CARRY_ON_LINE, said)
        self.assertEqual(len(self.model.judge_calls()), judged, "the held answer was read more than once")
        self.assertEqual(self.row_of(sim)["last_turn"], self.index_of(ANSWER))
        await self.flushed(sim)
        self.assertEqual([post["outcome"] for post in sim.posts], ["spoken"])
        self.assertEqual(sim.posts[0]["reply_turn_indexes"], [])  # read together: both rows are scored

    async def test_the_reading_knows_her_remark_and_only_a_held_reading_does(self) -> None:
        sim, _mark = await self.window()
        await self.says(sim, ANSWER, seconds=5)
        await self.tick(sim, 12, step=0.5)
        held = [texts for kind, texts in self.model.contexts if kind == "judge" and ANSWER in "".join(texts)]
        self.assertTrue(any(r1_meet_integrity.LINES["faces_multiple"] in "".join(texts) for texts in held))
        await self.says(sim, "We watched the error rate and the delay of every call.")
        normal = [texts for kind, texts in self.model.contexts if kind == "judge"][-1]
        self.assertNotIn(r1_meet_integrity.LINES["faces_multiple"], "".join(normal))

    async def test_only_a_reply_gets_thanks_and_the_open_question_once(self) -> None:
        sim, mark = await self.window()
        await self.says(sim, REPLY)
        await self.tick(sim, 9, step=0.5)
        said = [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]
        self.assertEqual(said.count(THANKS), 1, said)
        self.assertEqual(self.asked(sim, mark), [self.topics[0]["question"]], said)
        self.assertIsNone(self.row_of(sim)["first_turn"])
        self.assertIn("held_turns", self.row_of(sim)["flags"])
        await self.flushed(sim)
        self.assertEqual(sim.posts[0]["reply_turn_indexes"], [self.index_of(REPLY)])

    async def test_no_word_at_all_gets_the_open_question_once(self) -> None:
        sim, mark = await self.window()
        await self.tick(sim, 9, step=0.5)
        said = [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]
        self.assertNotIn(THANKS, said)
        self.assertEqual(self.asked(sim, mark), [self.topics[0]["question"]], said)

    async def test_an_answer_the_sdk_never_commits_is_counted_from_its_row(self) -> None:
        sim, mark = await self.window()
        self.speaking(sim)
        await self.tick(sim, 6)
        self.final(sim, ANSWER)
        self.silent(sim)
        await self.tick(sim, 16, step=0.5)
        self.assertEqual(self.asked(sim, mark), [self.topics[1]["question"]])
        self.assertEqual(self.row_of(sim)["first_turn"], self.index_of(ANSWER))
        await self.flushed(sim)
        self.assertEqual(sim.posts[0]["reply_turn_indexes"], [])

    async def test_a_commit_that_comes_after_its_words_were_counted_decides_nothing_twice(self) -> None:
        sim, mark = await self.window()
        self.speaking(sim)
        await self.tick(sim, 6)
        self.final(sim, ANSWER)
        self.silent(sim)
        await self.tick(sim, 16, step=0.5)
        self.assertEqual(self.asked(sim, mark), [self.topics[1]["question"]])
        await self.commit(sim, ANSWER)
        await self.tick(sim, 3)
        self.assertEqual(self.asked(sim, mark), [self.topics[1]["question"]])
        self.assertIsNone(self.row_of(sim, 1)["first_turn"])

    async def test_a_late_reading_keeps_the_topic_open_and_the_words_out(self) -> None:
        sim, mark = await self.window()
        self.model.judge_delay = 60.0
        await self.says(sim, ANSWER, seconds=5)
        await self.tick(sim, 14, step=0.5)
        said = [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]
        self.assertEqual(self.asked(sim, mark), [self.topics[0]["question"]], said)
        self.assertIsNone(self.row_of(sim)["first_turn"])
        await self.flushed(sim)
        self.assertEqual(sim.posts[0]["reply_turn_indexes"], [self.index_of(ANSWER)])

    async def test_a_turn_committed_while_the_held_words_are_read_is_judged_with_them(self) -> None:
        sim, mark = await self.window()
        self.model.judge_delay = 1.0
        await self.says(sim, ANSWER, seconds=5)
        self.model.judge_delay = 0.0
        more = "And after that I also watched the error rate for a month."
        reading = asyncio.create_task(self.tick(sim, 9, step=0.5))
        await reading
        await self.says(sim, more)
        await self.tick(sim, 6, step=0.5)
        judged = [json.loads(texts[-1]) for kind, texts in self.model.contexts if kind == "judge"]
        self.assertTrue(any(ANSWER in call["answers_so_far"] for call in judged))
        self.assertNotIn(self.topics[0]["question"], self.asked(sim, mark))

    async def test_an_exit_while_the_report_waits_sends_it_unchanged_before_the_end(self) -> None:
        sim, _mark = await self.window()
        self.model.judge_delay = 60.0
        await self.says(sim, ANSWER, seconds=5)
        for _ in range(40):
            await self.tick(sim, 0.25, step=0.25)
            if not sim.interview._integrity.holding:
                break
        self.assertEqual(sim.posts, [], "the report went out before the words were read")
        sim.task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await sim.task
        self.assertEqual(len(sim.posts), 1)
        self.assertEqual(sim.posts[0]["reply_turn_indexes"], [self.index_of(ANSWER)])

    async def test_a_departure_while_words_wait_sends_the_report_unchanged(self) -> None:
        sim, _mark = await self.window()
        await self.says(sim, ANSWER, seconds=5)
        sim.interview._candidate_departed = True
        sim.interview._candidate_present = False
        sim.interview._wake()
        await self.tick(sim, 1, step=0.5)
        await self.flushed(sim)
        self.assertEqual([post["reply_turn_indexes"] for post in sim.posts], [[self.index_of(ANSWER)]])

    async def test_a_window_without_words_leaves_nothing_behind_for_the_next_hold(self) -> None:
        sim, _mark = await self.window()
        self.assertTrue(sim.interview._held_remarked)
        await self.tick(sim, 9, step=0.5)
        self.assertFalse(sim.interview._held_remarked)
        self.assertFalse(sim.interview._held_waiting())

    async def test_a_failed_reading_never_breaks_the_turn_or_the_window(self) -> None:
        sim, mark = await self.window()
        with mock.patch.object(sim.interview._conductor, "held_call", side_effect=RuntimeError):
            await self.says(sim, ANSWER, seconds=5)
            await self.tick(sim, 9, step=0.5)
        self.assertEqual(self.asked(sim, mark), [self.topics[0]["question"]])
        await self.flushed(sim)
        self.assertEqual(sim.posts[0]["reply_turn_indexes"], [self.index_of(ANSWER)])

    async def test_words_after_a_routine_check_stay_out_while_its_flag_is_open(self) -> None:
        sim, mark = await self.window("voice_mismatch")
        await self.says(sim, ANSWER, seconds=5)
        await self.tick(sim, 12, step=0.5)
        self.assertEqual(self.asked(sim, mark), [self.topics[0]["question"]])
        await self.flushed(sim)
        self.assertEqual(sim.posts[0]["reply_turn_indexes"], [self.index_of(ANSWER)])

    async def test_words_after_a_routine_check_count_once_its_flag_was_cleared(self) -> None:
        sim, mark = await self.window("voice_mismatch")
        self.clear(sim, "voice_mismatch", "0f0f0f0f")
        await self.says(sim, ANSWER, seconds=5)
        await self.tick(sim, 12, step=0.5)
        self.assertEqual(self.asked(sim, mark), [self.topics[1]["question"]])


class HeldAnswerAroundAnIdentityLine(HeldHelpers, StructuredSim, IdentCase):
    async def lips(self) -> tuple[SimpleNamespace, int]:
        """The second real sequence: the answer is in progress when the lips line starts, and it goes on."""
        async def boot() -> SimpleNamespace:
            return await self.boot_ident("on", extra_env=QUIET_OPENING)
        sim = await self.core(boot)
        mark = len(sim.transcript)
        self.speaking(sim)
        await self.tick(sim, 3)
        sim.session.manual = True  # her line plays until release()
        self.ipacket(sim, lips="still", le=1)
        for _ in range(24):
            await self.tick(sim, 0.25, step=0.25)
            if self.ident_said(sim):
                break
        self.assertEqual(len(self.ident_said(sim)), 1, sim.transcript[mark:])
        return sim, mark

    def held_rows(self, sim: SimpleNamespace) -> list[dict]:
        return [row for row in self.rows(sim) if row.get("kind") == "candidate_held"]

    async def ends(self, sim: SimpleNamespace, **state: Any) -> None:
        for _ in range(14):
            self.ipacket(sim, **state)
            await self.tick(sim, 1, step=0.5)

    async def test_an_answer_begun_before_the_line_counts_and_is_not_marked_held(self) -> None:
        sim, mark = await self.lips()
        self.final(sim, ANSWER)
        sim.session.release()
        await self.settle()
        self.silent(sim)
        await self.commit(sim, ANSWER)
        await self.ends(sim, lips="still", le=1)
        said = [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]
        self.assertEqual(self.held_rows(sim), [])
        self.assertNotIn(CARRY_ON_LINE, said)
        self.assertEqual(self.asked(sim, mark), [self.topics[1]["question"]], said)
        self.assertEqual(self.row_of(sim)["first_turn"], self.index_of(ANSWER))
        self.assertNotEqual(self.row_of(sim)["status"], "declined")

    async def test_the_same_answer_with_its_commit_dropped_by_the_sdk_counts_once(self) -> None:
        sim, mark = await self.lips()
        self.final(sim, ANSWER)
        self.silent(sim)
        sim.session.release()
        await self.ends(sim, lips="still", le=1)
        self.assertEqual(self.asked(sim, mark), [self.topics[1]["question"]])
        self.assertEqual(self.row_of(sim)["first_turn"], self.index_of(ANSWER))
        self.assertEqual(self.held_rows(sim), [])

    async def test_begun_before_and_unreadable_carries_on_and_keeps_the_topic_open(self) -> None:
        sim, mark = await self.lips()
        self.final(sim, SHORT)
        sim.session.release()
        await self.settle()
        self.silent(sim)
        await self.commit(sim, SHORT)
        await self.ends(sim, lips="still", le=1)
        said = [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]
        self.assertNotIn(self.topics[1]["question"], self.asked(sim, mark))
        self.assertEqual((CARRY_ON_LINE in said) + len(self.asked(sim, mark)), 1, said)
        self.assertEqual(self.held_rows(sim), [], "words begun before her remark are never excluded")

    async def test_a_pause_before_the_first_words_came_is_the_same_speech(self) -> None:
        sim, mark = await self.lips()
        self.silent(sim)  # their transcript is a second or two behind
        await self.tick(sim, 1, step=0.25)
        self.speaking(sim)
        await self.tick(sim, 2, step=0.25)
        self.final(sim, ANSWER)
        sim.session.release()
        await self.settle()
        self.silent(sim)
        await self.commit(sim, ANSWER)
        await self.ends(sim, lips="still", le=1)
        self.assertEqual(self.held_rows(sim), [])
        self.assertEqual(self.asked(sim, mark), [self.topics[1]["question"]])

    async def test_a_noise_as_the_line_starts_does_not_let_later_words_count(self) -> None:
        async def boot() -> SimpleNamespace:
            return await self.boot_ident("on", extra_env=QUIET_OPENING)
        sim = await self.core(boot)
        sim.session.manual = True
        self.speaking(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        for _ in range(24):
            await self.tick(sim, 0.25, step=0.25)
            if self.ident_said(sim):
                break
        self.silent(sim)  # a cough: no transcript
        sim.session.release()
        sim.session.manual = False
        await self.ibeat(sim, 4, step=0.25, face="mismatch", fe=1)
        await self.says(sim, ANSWER, seconds=5)  # the wrong face is still there
        self.ipacket(sim, face="ok", fe=1)
        await self.ibeat(sim, 10, step=0.25, face="ok", fe=1)
        self.assertEqual([row["transcript_turn_index"] for row in self.held_rows(sim)], [self.index_of(ANSWER)])
        self.assertIsNone(self.row_of(sim)["first_turn"])

    async def wrong_face(self) -> tuple[SimpleNamespace, int]:
        async def boot() -> SimpleNamespace:
            return await self.boot_ident("on", extra_env=QUIET_OPENING)
        sim = await self.core(boot)
        mark = len(sim.transcript)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 2.0, step=0.25, face="mismatch", fe=1)
        self.assertEqual(len(self.ident_said(sim)), 1)
        return sim, mark

    async def test_words_while_the_wrong_face_is_still_there_are_excluded_and_the_question_is_asked_again(self) -> None:
        sim, mark = await self.wrong_face()
        await self.says(sim, ANSWER, seconds=5)
        self.ipacket(sim, face="ok", fe=1)
        await self.ibeat(sim, 8, step=0.25, face="ok", fe=1)
        self.assertEqual([row["transcript_turn_index"] for row in self.held_rows(sim)], [self.index_of(ANSWER)])
        said = [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]
        self.assertNotIn(self.topics[1]["question"], self.asked(sim, mark), said)
        self.assertIn(self.topics[0]["question"], self.asked(sim, mark), said)
        self.assertIsNone(self.row_of(sim)["first_turn"])

    async def test_an_exit_while_a_held_record_waits_sends_it_unchanged(self) -> None:
        sim, _mark = await self.lips()
        self.model.judge_delay = 60.0
        self.final(sim, ANSWER)
        sim.session.release()
        await self.settle()
        self.silent(sim)
        await self.commit(sim, ANSWER)
        self.assertEqual(self.held_rows(sim), [], "the record went out before the words were read")
        sim.task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await sim.task
        self.assertEqual([row["transcript_turn_index"] for row in self.held_rows(sim)], [self.index_of(ANSWER)])


class HeldAnswerAfterAFaceHoldThatSaysACutLineAgain(HeldHelpers, StructuredSim, IdentCase):
    async def test_the_answer_in_progress_when_the_next_remark_starts_counts(self) -> None:
        """The remark of a hold that ended is over: the next remark decides for itself what was begun before it."""
        self.quiet()
        question = "Can you walk me through the last model you put into production?"
        self.topics = [topic(question=question), topic(question="How did you decide what to monitor once it was live?")]
        self.ctx_structured = structured_context(core=self.topics)
        sim = await self.boot_ident("on", face="on", extra_env=QUIET_OPENING, session="queue")
        self.send(sim, "present", episode="6-0")  # a line that starts before the first packet is never cut
        sim.session.held.add(question)
        await self.reach(sim, R1Phase.CORE)
        for _ in range(40):
            if sim.session.current_speech is not None and sim.session.current_speech.text == question:
                break
            await self.tick(sim, 1)
        self.assertEqual(sim.session.current_speech.text, question)
        self.send(sim, "absent", episode="6-1")  # the question is cut
        await self.tick(sim, 3, step=0.25)
        sim.session.held.clear()
        mark = len(sim.transcript)
        self.send(sim, "present", episode="6-1")  # and said again
        await self.tick(sim, 14, step=0.25)
        self.assertEqual(sim.interview._face.requeued, 1)
        self.assertEqual(self.asked(sim, mark), [question])

        self.speaking(sim)
        await self.tick(sim, 3)
        sim.session.manual = True
        self.ipacket(sim, lips="still", le=1)
        for _ in range(24):
            await self.tick(sim, 0.25, step=0.25)
            if self.ident_said(sim):
                break
        self.assertEqual(len(self.ident_said(sim)), 1)
        self.final(sim, ANSWER)
        sim.session.release()
        await self.settle()
        self.silent(sim)
        await self.commit(sim, ANSWER)
        for _ in range(14):
            self.ipacket(sim, lips="still", le=1)
            await self.tick(sim, 1, step=0.5)
        self.assertEqual([r for r in self.rows(sim) if r.get("kind") == "candidate_held"], [])
        self.assertEqual(self.row_of(sim)["first_turn"], self.index_of(ANSWER))
        self.assertEqual(self.asked(sim, mark), [question, self.topics[1]["question"]])


class HeldAnswerInAFaceHold(HeldHelpers, StructuredSim, FaceCase):
    async def test_an_answer_given_out_of_view_moves_the_interview_on(self) -> None:
        async def boot() -> SimpleNamespace:
            return await self.boot_face("on")
        sim = await self.core(boot)
        mark = len(sim.transcript)
        self.send(sim, "absent", episode="6-1")
        await self.tick(sim, 2, step=0.25)
        await self.says(sim, ANSWER, seconds=4)
        self.send(sim, "present", episode="6-1")
        await self.tick(sim, 8, step=0.5)
        self.assertEqual(self.asked(sim, mark), [self.topics[1]["question"]])
        self.assertNotIn(CARRY_ON_LINE, self.said(sim)[mark:])
        self.assertEqual([r for r in self.rows(sim) if r.get("kind") == "candidate_held"], [])

    async def test_two_holds_in_a_row_read_the_words_of_both_once(self) -> None:
        async def boot() -> SimpleNamespace:
            return await self.boot_face("on")
        sim = await self.core(boot)
        mark = len(sim.transcript)
        for n in range(2):
            self.send(sim, "absent", episode=f"6-{n}")
            await self.tick(sim, 2, step=0.25)
            await self.says(sim, SHORT if n == 0 else ANSWER, seconds=3)
            self.send(sim, "present", episode=f"6-{n}")
            await self.tick(sim, 6, step=0.5)
        self.assertEqual(self.asked(sim, mark), [self.topics[0]["question"], self.topics[1]["question"]])
        held = [r["transcript_turn_index"] for r in self.rows(sim) if r.get("kind") == "candidate_held"]
        self.assertEqual(held, [self.index_of(SHORT)])


class HeldAnswerInACameraPause(HeldHelpers, StructuredSim):
    async def pause(self, words: str) -> list[str]:
        async def boot() -> SimpleNamespace:
            return await self.boot("on", mic="on", cam="on", meet=True)
        sim = await self.core(boot)
        mark = len(sim.transcript)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        await self.says(sim, words, seconds=4)
        self.media(sim, cam="on")
        await self.tick(sim, 6)
        self.sim = sim
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)
        return [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]

    async def test_an_answer_in_the_pause_goes_straight_to_the_next_question(self) -> None:
        said = await self.pause(ANSWER)
        self.assertNotIn(RESUME_LINE, said)
        self.assertTrue(any(self.topics[1]["question"] in text for text in said), said)
        self.assertFalse(any(self.topics[0]["question"] in text for text in said), said)

    async def test_a_commit_with_one_more_word_during_the_reading_is_read_too(self) -> None:
        async def boot() -> SimpleNamespace:
            return await self.boot("on", mic="on", cam="on", meet=True)
        sim = await self.core(boot)
        mark = len(sim.transcript)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        self.speaking(sim)
        await self.tick(sim, 4)
        self.final(sim, ANSWER)
        self.silent(sim)
        self.model.judge_delay = 0.6
        self.media(sim, cam="on")
        for _ in range(60):
            await self.tick(sim, 0.05, step=0.05)
            if sim.interview._held_lock.locked():
                break
        self.assertTrue(sim.interview._held_lock.locked())
        await self.commit(sim, ANSWER + " Yes.")
        await self.tick(sim, 8, step=0.25)
        self.assertEqual(self.asked(sim, mark)[:1], [self.topics[1]["question"]])
        self.assertEqual(len(sim.interview._conductor._topics[0].answers), 1)

    async def test_a_reply_in_the_pause_gets_the_resume_line_and_the_question_as_today(self) -> None:
        said = await self.pause(REPLY)
        self.assertIn(RESUME_LINE, said)
        self.assertEqual(sum(self.topics[0]["question"] in text for text in said), 1, said)


class HeldYesOnAMustHave(HeldHelpers, StructuredSim, IntegritySim):
    async def test_yes_it_is_only_me_passes_and_ends_nothing(self) -> None:
        self.quiet()
        self.topics = [topic("criteria", question="Are you able to work from our Bengaluru office?",
                             pass_rule="Says yes to working from Bengaluru."), topic("criteria", pass_rule="Says yes.")]
        self.ctx_structured = structured_context(checks=self.topics)
        sim = await self.boot_int()
        await self.reach(sim, R1Phase.QUALIFY)
        yes = "Yes, it's only me here."
        self.model.judge_for = lambda answer: dict(NOT_ANSWER) if answer == yes else self.model.default_judge(answer)
        await self.tick(sim, 5)
        mark = len(sim.transcript)
        self.ask(sim, "faces_multiple", "0f0f0f0f")
        await self.tick(sim, 2, step=0.5)
        await self.says(sim, yes)
        await self.tick(sim, 9, step=0.5)
        self.assertEqual(self.asked(sim, mark), [self.topics[0]["question"]])
        state = sim.interview._conductor.current_topic
        self.assertEqual((state.live_gate, state.answers), (None, []))


# =================================================================================================
# Part 5. The candidate leaves the Meet call; the bridge stays (owner call 2026-12-28, fault 3).
# =================================================================================================
class LeaveHelpers(HeldHelpers):
    """The API's attribute on the bridge participant.  Recall's event times are wall-clock."""

    def tell(self, sim: SimpleNamespace, state: str, ago: float = 0.0, emit: bool = True) -> None:
        # An ``in`` may carry the very time of the ``left`` before it (a rejoin seen before the leave).
        sim.told = max(getattr(sim, "told", 0) + (state == "left"), int((time.time() - ago) * 1000))
        sim.bridge.attributes["r1_meet_candidate"] = f"{state}:{sim.told}"
        if emit:
            sim.ctx.room.emit("participant_attributes_changed", {}, sim.bridge)

    async def boot_call(self) -> SimpleNamespace:
        return await self.boot_face("on", session="queue")  # type: ignore[attr-defined]

    def rejoins(self, sim: SimpleNamespace) -> int:
        return self.said(sim).count(self.render(sim, "L-REJOIN"))  # type: ignore[attr-defined]


class TheCandidateLeavesTheCall(LeaveHelpers, StructuredSim, FaceCase):
    async def test_left_pauses_and_nothing_more_is_said_until_they_are_back(self) -> None:
        sim = await self.core(self.boot_call)
        self.tell(sim, "left")
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_DISCONNECTED)
        before = len(sim.transcript)
        await self.tick(sim, 60)
        self.assertEqual(sim.transcript[before:], [])
        self.tell(sim, "in")
        await self.tick(sim, 4)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)
        self.assertEqual(self.rejoins(sim), 1)
        self.assertEqual(self.asked(sim, before), [self.topics[0]["question"]])

    async def test_ninety_seconds_from_the_leave_end_the_interview_as_candidate_left(self) -> None:
        sim = await self.core(self.boot_call)
        self.tell(sim, "left", ago=8)
        await self.tick(sim, 80, step=10)
        self.assertFalse(sim.early_ends)
        await self.tick(sim, 3)
        self.assertEqual(sim.early_ends[0][0], "candidate_left")

    async def test_the_age_of_the_leave_is_at_most_ten_seconds(self) -> None:
        sim = await self.core(self.boot_call)
        self.tell(sim, "left", ago=3600)
        await self.tick(sim, 78, step=13)
        self.assertFalse(sim.early_ends)
        await self.tick(sim, 5)
        self.assertEqual(sim.early_ends[0][0], "candidate_left")

    async def test_a_return_just_before_the_ninety_seconds_goes_on(self) -> None:
        sim = await self.core(self.boot_call)
        self.tell(sim, "left")
        await self.tick(sim, 88, step=11)
        self.tell(sim, "in")
        await self.tick(sim, 5)
        self.assertFalse(sim.early_ends)
        self.assertEqual(self.rejoins(sim), 1)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)

    async def test_the_line_she_is_saying_is_cut_and_said_again_after_the_return(self) -> None:
        self.quiet()
        first = topic(question="Can you walk me through the last model you put into production?")
        self.topics = [first, topic()]
        self.ctx_structured = structured_context(core=self.topics)
        sim = await self.boot_call()
        sim.session.held.add(first["question"])
        await self.reach(sim, R1Phase.CORE)
        for _ in range(40):
            if sim.session.current_speech is not None and sim.session.current_speech.text == first["question"]:
                break
            await self.tick(sim, 1)
        self.assertEqual(sim.session.current_speech.text, first["question"])
        sim.session.held.clear()
        cuts = sim.session.interrupts
        self.tell(sim, "left")
        await self.settle()
        self.assertEqual(sim.session.interrupts, cuts + 1)
        self.assertIsNone(sim.session.current_speech)
        await self.tick(sim, 3)
        mark = len(sim.transcript)
        self.tell(sim, "in")
        await self.tick(sim, 4)
        self.assertEqual(self.asked(sim, mark), [first["question"]])

    async def test_left_in_a_hold_ends_the_hold_and_the_wait_begins(self) -> None:
        sim = await self.core(self.boot_call)
        self.send(sim, "absent", episode="8-1")
        await self.tick(sim, 2, step=0.5)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.tell(sim, "left")
        await self.tick(sim, 3)
        before = len(sim.transcript)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_DISCONNECTED)
        for _ in range(8):
            self.send(sim, "absent", episode="8-1")  # an empty chair is no news
            await self.tick(sim, 4)
        self.assertEqual(sim.transcript[before:], [])
        self.send(sim, "present", episode="8-1")
        self.tell(sim, "in")
        await self.tick(sim, 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)
        self.assertEqual(self.rejoins(sim), 1)

    async def test_left_as_she_closes_is_ignored_and_the_goodbye_is_said_whole(self) -> None:
        self.quiet()
        self.topics = [topic()]
        self.ctx_structured = structured_context(core=self.topics)
        sim = await self.boot_call()
        await self.reach(sim, R1Phase.CORE)
        goodbye = self.render(sim, "L-CLOSE")
        sim.session.held.add(goodbye)
        for _ in range(12):
            if sim.session.current_speech is not None and sim.session.current_speech.text == goodbye:
                break
            await self.says(sim, ANSWER if sim.interview.machine.phase is R1Phase.CORE else "No, that is all from me.")
            await self.tick(sim, 6)
        self.assertEqual(sim.session.current_speech.text, goodbye)
        cuts = sim.session.interrupts
        self.tell(sim, "left")
        await self.settle()
        self.assertEqual(sim.session.interrupts, cuts)
        sim.session.release()
        await self.tick(sim, 5)
        self.assertEqual(sim.early_ends[0][0], "complete")

    async def test_the_last_words_of_somebody_who_left_do_not_bring_them_back(self) -> None:
        sim = await self.core(self.boot_call)
        self.speaking(sim)
        await self.tick(sim, 3)
        self.tell(sim, "left")
        self.final(sim, SHORT)
        self.silent(sim)
        await self.commit(sim, SHORT)
        mark = len(sim.transcript)
        await self.tick(sim, 30)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_DISCONNECTED)
        self.assertEqual(sim.transcript[mark:], [])

    async def test_new_speech_after_left_means_somebody_is_there(self) -> None:
        sim = await self.core(self.boot_call)
        self.tell(sim, "left")
        await self.tick(sim, 5)
        self.speaking(sim)
        await self.tick(sim, 1)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_DISCONNECTED)  # a noise is not enough
        mark = len(sim.transcript)
        self.final(sim, SHORT)
        self.silent(sim)
        await self.commit(sim, SHORT)
        await self.tick(sim, 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)
        self.assertEqual(self.rejoins(sim), 1)
        self.assertEqual(len(self.asked(sim, mark)), 1)

    async def test_a_bridge_that_reconnects_does_not_bring_the_candidate_back(self) -> None:
        sim = await self.core(self.boot_call)
        self.tell(sim, "left")
        await self.tick(sim, 10)
        sim.ctx.room.emit("participant_disconnected", sim.bridge)
        await self.tick(sim, 2)
        sim.bridge.attributes = {}
        sim.ctx.room.emit("participant_connected", sim.bridge)
        before = len(sim.transcript)
        await self.tick(sim, 60)
        self.assertEqual(sim.transcript[before:], [])
        await self.tick(sim, 20)
        self.assertEqual(sim.early_ends[0][0], "candidate_left")  # one grace, not two

    async def test_the_bridge_reconnects_and_then_they_are_back_once(self) -> None:
        sim = await self.core(self.boot_call)
        self.tell(sim, "left")
        await self.tick(sim, 10)
        sim.ctx.room.emit("participant_disconnected", sim.bridge)
        sim.ctx.room.emit("participant_connected", sim.bridge)
        await self.tick(sim, 5)
        self.tell(sim, "in")
        await self.tick(sim, 10)
        self.assertEqual(self.rejoins(sim), 1)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)

    async def test_an_older_left_never_overwrites_a_newer_in(self) -> None:
        sim = await self.core(self.boot_call)
        self.tell(sim, "in")
        mark = len(sim.transcript)
        sim.bridge.attributes["r1_meet_candidate"] = f"left:{sim.told - 1}"
        sim.ctx.room.emit("participant_attributes_changed", {}, sim.bridge)
        for junk in ("left", "left:", "gone:99999999999999", f"left:{sim.told + 5}x", 7):
            sim.bridge.attributes["r1_meet_candidate"] = junk
            sim.ctx.room.emit("participant_attributes_changed", {}, sim.bridge)
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)
        self.assertEqual(sim.transcript[mark:], [])

    async def test_a_quick_leave_and_return_still_gets_the_welcome_and_the_question(self) -> None:
        sim = await self.core(self.boot_call)
        mark = len(sim.transcript)
        self.tell(sim, "left")
        self.tell(sim, "in")
        await self.tick(sim, 5)
        self.assertEqual(self.rejoins(sim), 1)
        self.assertEqual(self.asked(sim, mark), [self.topics[0]["question"]])

    async def test_no_model_reply_is_spoken_to_an_empty_room(self) -> None:
        sim = await self.core(self.boot_call)
        self.model.judge_for = lambda _a: {**self.model.default_judge(ANSWER), "missing": [1], "next": "follow_up"}
        self.speaking(sim)
        await self.tick(sim, 2)
        self.final(sim, ANSWER)
        self.silent(sim)
        self.tell(sim, "left")
        with self.assertRaises(r1_session.StopResponse):  # the SDK is given no reply to generate
            await sim.session.agent.on_user_turn_completed(None, SimpleNamespace(text_content=ANSWER, id="msg_left"))
        mark = len(sim.transcript)
        await self.tick(sim, 20)
        self.assertEqual(sim.transcript[mark:], [])


class ThePushedValuesOfTheApi(LeaveHelpers, StructuredSim, FaceCase):
    """The values the API pushes for a sequence of joins and leaves (the table its own test,
    ``r1-meet-candidate-presence.test.ts``, holds it to), read by the worker in that order."""

    CASES = json.loads((HERE / "tests/fixtures/r1_meet_candidate_presence.json").read_text(encoding="utf-8"))["cases"]

    async def told(self, pushed: list[str]) -> SimpleNamespace:
        """Second 60 of the table is now."""
        sim = await self.core(self.boot_call)
        base = int(time.time() * 1000) - 60_000
        for value in pushed:
            state, second = value.split(":")
            sim.bridge.attributes["r1_meet_candidate"] = f"{state}:{base + int(second) * 1000}"
            sim.ctx.room.emit("participant_attributes_changed", {}, sim.bridge)
            await self.tick(sim, 1)
        return sim

    async def test_the_interview_goes_on_or_ends_as_the_table_says(self) -> None:
        for case in self.CASES[:7]:
            with self.subTest(case["name"]):
                sim = await self.told(case["pushed"])
                await self.tick(sim, 4)
                there = case["ends"] == "in"
                self.assertIs(sim.interview.machine.phase, R1Phase.CORE if there else R1Phase.PAUSED_DISCONNECTED)
                self.assertEqual(self.rejoins(sim), int(there and any(v.startswith("left") for v in case["pushed"])))

    async def test_every_order_and_every_skipped_push_ends_with_the_right_state(self) -> None:
        sim = await self.core(self.boot_call)
        interview = sim.interview
        for case in self.CASES:
            *early, last = case["pushed"]
            for count in range(len(early) + 1):
                for kept in itertools.combinations(early, count):
                    interview._left_since, interview._left_newest = None, -1
                    for value in (*kept, last):
                        state, second = value.split(":")
                        sim.bridge.attributes["r1_meet_candidate"] = f"{state}:{int(second) * 1000}"
                        interview._left_note(sim.bridge)
                    with self.subTest(case["name"], pushes=(*kept, last)):
                        self.assertEqual(interview._left_out(), case["ends"] == "left")

    async def test_a_left_with_the_time_of_the_in_before_it_is_ignored(self) -> None:
        sim = await self.core(self.boot_call)
        self.tell(sim, "in")
        sim.bridge.attributes["r1_meet_candidate"] = f"left:{sim.told}"
        sim.ctx.room.emit("participant_attributes_changed", {}, sim.bridge)
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)


class TheCandidateLeavesInTheOpening(LeaveHelpers, StructuredSim, FaceCase):
    def opening(self, **switches: str) -> None:
        patcher = mock.patch.dict(os.environ, {**QUIET_OPENING, **switches})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.topics = [topic(), topic()]
        self.ctx_structured = structured_context(core=self.topics, small_talk=True)

    async def test_left_before_the_worker_joined_waits_and_then_opens_normally(self) -> None:
        self.opening()
        seen: list[Any] = []
        original = R1Interview._seed_candidate_from_room

        def seed(interview: Any) -> None:
            for bridge in interview.ctx.room.remote_participants.values():
                bridge.attributes["r1_meet_candidate"] = f"left:{int(time.time() * 1000)}"
            seen.append(interview)
            original(interview)

        with mock.patch.object(R1Interview, "_seed_candidate_from_room", seed):
            sim_task = asyncio.ensure_future(self.boot_call())
            for _ in range(50):
                await asyncio.sleep(0.01)
            self.assertFalse(sim_task.done(), "she started for an empty room")
            interview = seen[0]
            bridge = next(iter(interview.ctx.room.remote_participants.values()))
            bridge.attributes["r1_meet_candidate"] = f"in:{int(time.time() * 1000) + 5000}"
            interview.ctx.room.emit("participant_attributes_changed", {}, bridge)
            sim = await sim_task
        await self.reach(sim, R1Phase.CORE)
        self.assertEqual(self.rejoins(sim), 0)
        self.assertEqual(self.said(sim)[0], self.render(sim, "L-OPEN-HI"))

    async def left_during(self, line_of: Any, **switches: str) -> None:
        self.opening(**switches)
        sim = await self.boot_call()
        for _ in range(60):
            if any(line_of(text) for text in self.said(sim)):
                break
            await self.tick(sim, 0.5, step=0.5)
        else:
            self.fail(f"never said: {self.said(sim)}")
        self.tell(sim, "left")
        await self.tick(sim, 3)
        mark = len(sim.transcript)
        await self.tick(sim, 50)
        self.assertEqual(sim.transcript[mark:], [])
        self.assertFalse(sim.early_ends)
        self.tell(sim, "in")
        await self.tick(sim, 3)
        self.assertEqual(self.rejoins(sim), 1)
        self.tell(sim, "left")
        await self.tick(sim, 95)
        self.assertEqual(sim.early_ends[0][0], "candidate_left")

    async def test_left_in_the_small_talk(self) -> None:
        await self.left_during(lambda text: text in r1_script.SMALL_TALK_QUESTIONS, R1_LEXY_SMALL_TALK="on")

    async def test_left_in_the_read_aloud(self) -> None:
        await self.left_during(lambda text: "read" in text.lower(), R1_LEXY_READ_ALOUD="on")

    async def test_left_during_the_hello_says_no_other_line_until_they_are_back(self) -> None:
        self.opening(R1_LEXY_SMALL_TALK="on")
        original = R1Interview._start_text
        told: list[bool] = []

        def start(interview: Any, text: str, **kwargs: Any) -> Any:
            handle = original(interview, text, **kwargs)
            if kwargs.get("marker") == "L-OPEN-HI" and not told:
                told.append(True)
                bridge = next(iter(interview.ctx.room.remote_participants.values()))
                bridge.attributes["r1_meet_candidate"] = f"left:{int(time.time() * 1000)}"
                interview.ctx.room.emit("participant_attributes_changed", {}, bridge)
            return handle

        with mock.patch.object(R1Interview, "_start_text", start):
            sim = await self.boot_call()
            await self.tick(sim, 40)
        self.assertEqual(self.said(sim), [self.render(sim, "L-OPEN-HI")])
        self.tell(sim, "in")
        await self.tick(sim, 3)
        self.assertEqual(self.said(sim)[1], self.render(sim, "L-REJOIN"))
        self.assertIn(self.said(sim)[2], r1_script.SMALL_TALK_QUESTIONS)


class TheRolePlayIgnoresTheLeave(LeaveHelpers, FaceCase):
    async def test_the_attribute_changes_nothing_in_a_role_play(self) -> None:
        for media in ("off", "on"):
            with self.subTest(media=media):
                sim = await self.boot(media, mic="on", cam="on")
                await self.in_icebreaker(sim)
                cuts, before = sim.session.interrupts, list(sim.transcript)
                self.tell(sim, "left")
                await self.tick(sim, 2)
                self.assertTrue(sim.interview._candidate_present)
                self.assertFalse(sim.interview._candidate_departed)
                self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
                self.assertEqual((sim.session.interrupts, sim.transcript), (cuts, before))


if __name__ == "__main__":
    unittest.main()
