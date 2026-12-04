"""Microphone and camera required in a Google Meet R1 interview (``r1_meet_media``, 2026-12-04).

Pure parts (the switch, the attribute values, the tracker's rules, the phase machine's media pause)
and scripted whole-session simulations: the real ``R1Interview.run`` over the session fakes of
``test_r1_core``, a manual clock (``Clock``) that the scenario advances, no model, no network.  Each
simulation records who said what, in order, and the scenario reads the transcript end to end.

The learner's own lines come from the model in production; where a scenario needs one (the mock
call), it is placed in the interview's history the way a delivered learner line is.
"""
from __future__ import annotations

import asyncio
import contextlib
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock
import unittest

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_meet_media  # noqa: E402
import r1_session  # noqa: E402
from r1_meet import MEET_PROFILES, MeetChannel  # noqa: E402
from r1_meet_media import (  # noqa: E402
    ASK_LINES,
    END_LINES,
    MediaTracker,
    PAUSE_LINES,
    REMINDER_LINES,
    RESUME_LINE,
    START_RESUME_LINE,
    end_line,
    kinds_label,
    media_mode,
    parse_attribute,
    start_pause_line,
)
from r1_phases import R1Phase, R1PhaseMachine  # noqa: E402
from r1_session import R1Interview  # noqa: E402
from r1_tts import INTERVIEWER, LEARNER  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    FakeChatMessage,
    setUpModule,  # noqa: F401 - the structured logger stays quiet in this module too
    tearDownModule,  # noqa: F401
    Clock,
    FakeContext,
    FakeParticipant,
    FakeSession,
    R1TestCase,
    append,
    capture_r1_logs,
    error_types,
    final_event,
)

MEET_IDENTITY = "meet-3f2a9c1e"
MEET_ROOM = "screening-3f2a9c1e-5b7d-4e2a-9c1e-0123456789ab"
MEET_CHANNEL = MeetChannel(MEET_IDENTITY, MEET_PROFILES["r1_dex_sales"])
TRANSCRIPTS = os.environ.get("R1_MEDIA_SIM_TRANSCRIPTS")  # optional: a folder to write them to


# ------------------------------------------------------------------------------------- pure

class TestTheSwitch(unittest.TestCase):
    def test_closed_values(self) -> None:
        # ON by default (owner 2026-12-05); off is the kill switch.
        self.assertEqual(media_mode({}), ("on", False))
        for value in ("", " ", "on", "ON"):
            self.assertEqual(media_mode({"R1_MEET_MEDIA_REQUIRED": value}), ("on", False))
        for value in ("off", " OFF "):
            self.assertEqual(media_mode({"R1_MEET_MEDIA_REQUIRED": value}), ("off", False))
        self.assertEqual(media_mode({"R1_MEET_MEDIA_REQUIRED": " Observe "}), ("observe", False))
        self.assertEqual(media_mode({"R1_MEET_MEDIA_REQUIRED": "ON"}), ("on", False))
        for value in ("1", "true", "yes", "enabled"):
            self.assertEqual(media_mode({"R1_MEET_MEDIA_REQUIRED": value}), ("off", True))

    def test_attribute_values(self) -> None:
        self.assertEqual(parse_attribute("on:1764800000000"), (True, 1764800000000))
        self.assertEqual(parse_attribute("off:5"), (False, 5))
        self.assertEqual(parse_attribute("unknown:9"), (None, 9))
        for value in (None, 3, "", "on", "on:", "on:-1", "ON:5", "maybe:5", "on:5:6", "on:1.5", "unknown"):
            self.assertIsNone(parse_attribute(value), value)


class TestTheLines(unittest.TestCase):
    def test_no_line_names_a_role_play_and_none_is_a_question(self) -> None:
        lines = [
            *PAUSE_LINES.values(), *ASK_LINES.values(), *REMINDER_LINES.values(),
            *END_LINES.values(), RESUME_LINE, START_RESUME_LINE,
            *(start_pause_line(label) for label in PAUSE_LINES),
        ]
        for text in lines:
            with self.subTest(text=text):
                self.assertNotRegex(text.lower(), r"role[\s-]?play")
                self.assertNotIn("?", text)
                self.assertNotIn("—", text)  # no em dash
        self.assertTrue(all("one minute" in line or "next minute" in line for line in REMINDER_LINES.values()))

    def test_the_owner_lines_are_verbatim(self) -> None:
        self.assertEqual(RESUME_LINE, "Thank you. Let us continue.")
        self.assertEqual(
            END_LINES["cam"],
            "Since your camera has not been turned on, we cannot take this interview forward, so I "
            "am ending the call here. Good luck.",
        )
        self.assertEqual(end_line(("mic",)), END_LINES["mic"])
        self.assertEqual(end_line(("mic", "cam")), END_LINES["cam"])
        self.assertEqual(kinds_label(("mic", "cam")), "both")


class TestTheTracker(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = Clock()
        self.tracker = MediaTracker(self.clock)
        self.ms = 1_000

    def set(self, mic: str | None = None, cam: str | None = None, ms: int | None = None) -> list[str]:
        self.ms += 1
        at = self.ms if ms is None else ms
        values = {}
        if mic is not None:
            values["r1_meet_mic"] = f"{mic}:{at}"
        if cam is not None:
            values["r1_meet_cam"] = f"{cam}:{at}"
        return self.tracker.observe(values)

    def test_with_no_state_at_all_nothing_is_inferred(self) -> None:
        self.tracker.start()
        self.clock.advance(600)
        self.assertEqual(self.tracker.off_kinds(), ())
        self.assertFalse(self.tracker.pause_due())
        self.assertIsNone(self.tracker.wake_in())

    def test_an_unknown_camera_is_off_after_the_grace_and_an_unknown_microphone_is_on(self) -> None:
        self.tracker.start()
        self.set(mic="on")
        self.assertEqual(self.tracker.off_kinds(), ())
        self.clock.advance(29.9)
        self.assertEqual(self.tracker.off_kinds(), ())
        self.clock.advance(0.1)
        self.assertEqual(self.tracker.off_kinds(), ("cam",))
        self.assertFalse(self.tracker.pause_due())
        self.assertAlmostEqual(self.tracker.wake_in(), 5.0)
        self.clock.advance(5)
        self.assertTrue(self.tracker.pause_due())

    def test_holds_and_a_quick_toggle(self) -> None:
        self.tracker.start()
        self.assertEqual(self.set(mic="on", cam="on"), ["mic_on", "cam_on"])
        self.clock.advance(1)
        self.assertEqual(self.set(mic="off"), ["mic_off"])
        self.clock.advance(3)
        self.assertEqual(self.set(mic="on"), ["mic_on"])
        self.clock.advance(10)
        self.assertFalse(self.tracker.pause_due())
        self.set(cam="off")
        self.clock.advance(4.9)
        self.assertFalse(self.tracker.pause_due())
        self.clock.advance(0.1)
        self.assertTrue(self.tracker.pause_due())
        self.set(cam="on")
        self.clock.advance(1.9)
        self.assertFalse(self.tracker.resume_due())
        self.clock.advance(0.1)
        self.assertTrue(self.tracker.resume_due())

    def test_a_rejoin_unknown_resets_an_old_on_and_the_camera_grace_runs_again(self) -> None:
        # S1: Recall gives a rejoining candidate a new participant id; the API then writes unknown with
        # the new join time, so the old id's "on" does not carry over.
        self.tracker.start()
        self.set(mic="on", cam="on")
        self.clock.advance(100)
        self.assertEqual(self.set(mic="unknown", cam="unknown"), ["mic_unknown", "cam_unknown"])
        self.assertEqual(self.tracker.state("cam"), "unknown")
        self.clock.advance(29)
        self.assertEqual(self.tracker.off_kinds(), ())
        self.clock.advance(1)
        self.assertEqual(self.tracker.off_kinds(), ("cam",))
        self.clock.advance(5)
        self.assertTrue(self.tracker.pause_due())
        # An older unknown (a stale write) never resets a newer state.
        self.set(cam="on")
        self.assertEqual(self.set(cam="unknown", ms=1), [])
        self.assertEqual(self.tracker.state("cam"), "on")

    def test_stale_or_repeated_values_never_win(self) -> None:
        self.set(cam="on", ms=500)
        self.assertEqual(self.set(cam="off", ms=400), [])
        self.assertEqual(self.tracker.state("cam"), "on")
        self.assertEqual(self.set(cam="on", ms=500), [])
        self.assertEqual(self.set(cam="on", ms=600), [])
        self.assertEqual(self.set(cam="off", ms=700), ["cam_off"])
        self.assertEqual(self.tracker.observe({"r1_meet_cam": "garbage"}), [])
        self.assertEqual(self.tracker.observe("not a mapping"), [])


class TestTheMachinePause(unittest.TestCase):
    def test_r_and_s_stop_and_the_phase_resumes(self) -> None:
        clock = Clock()
        machine = R1PhaseMachine(clock)
        machine.transition(R1Phase.OPENING)
        machine.transition(R1Phase.ICEBREAKER)
        clock.advance(60)
        machine.begin_media_pause()
        self.assertIs(machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertEqual(machine.transcript_phase(), "icebreaker")
        clock.advance(100)
        self.assertEqual(machine.session_clock, 60)
        self.assertEqual(machine.remaining_icebreaker_seconds(), 210)
        self.assertIs(machine.end_media_pause(), R1Phase.ICEBREAKER)
        machine.transition(R1Phase.TRANSITION)
        machine.transition(R1Phase.ROLEPLAY)
        clock.advance(30)
        machine.begin_media_pause()
        self.assertEqual(machine.transcript_phase(), "aside")
        clock.advance(300)
        machine.end_media_pause()
        clock.advance(10)
        self.assertEqual(machine.roleplay_elapsed, 40)
        self.assertEqual(machine.session_clock, 100)
        with self.assertRaises(RuntimeError):
            machine.end_media_pause()

    def test_the_wrapup_budget_waits_too(self) -> None:
        clock = Clock()
        machine = R1PhaseMachine(clock)
        for phase in (R1Phase.OPENING, R1Phase.ICEBREAKER, R1Phase.TRANSITION, R1Phase.ROLEPLAY,
                      R1Phase.ROLEPLAY_EXIT, R1Phase.WRAPUP):
            machine.transition(phase)
        clock.advance(20)
        machine.begin_media_pause()
        clock.advance(200)
        machine.end_media_pause()
        self.assertEqual(machine.remaining_wrapup_seconds(), 100)

    def test_no_pause_outside_the_live_phases(self) -> None:
        machine = R1PhaseMachine(Clock())
        with self.assertRaises(RuntimeError):
            machine.begin_media_pause()


# ------------------------------------------------------------------------------- simulations

class TimedSession(FakeSession):
    """A session whose lines take time on the manual clock (2.5 words a second, at least 1 s), so
    "while she speaks" is a span of the clock.  ``manual``: the next line plays until ``release()``."""

    def __init__(self, clock: Clock, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.clock = clock
        self.manual = False
        self._release: asyncio.Event | None = None

    def release(self) -> None:
        if self._release is not None:
            self._release.set()

    async def _play(self, handle, text: str) -> None:
        self.log.append(("play_start", text))
        self.current_speech = handle
        self.emit("agent_state_changed", SimpleNamespace(old_state="listening", new_state="speaking"))
        if self.manual:
            self.manual = False
            self._release = asyncio.Event()
            await self._release.wait()
            self._release = None
        else:
            self.clock.advance(max(1.0, len(text.split()) / 2.5))
        await asyncio.sleep(0)
        interrupted, self.next_interrupted = self.next_interrupted or handle.interrupted, False
        message = FakeChatMessage(text, interrupted=interrupted)
        handle.chat_items.append(message)
        self.emit("conversation_item_added", SimpleNamespace(item=message))
        self.current_speech = None
        self.emit("agent_state_changed", SimpleNamespace(old_state="speaking", new_state="listening"))
        self.log.append(("play_end", text))
        handle.finish()


class MediaSim(R1TestCase):
    """A Meet interview run by the real driver; the bridge carries the media attributes."""

    async def boot(self, mode: str | None = "on", *, mic: str | None = None, cam: str | None = None,
                   meet: bool = True, timed: bool = False) -> SimpleNamespace:
        env = {"R1_MEET_MEDIA_REQUIRED": mode} if mode is not None else {}
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        if mode is None:
            os.environ.pop("R1_MEET_MEDIA_REQUIRED", None)
        ctx = FakeContext(self.order)
        identity = MEET_IDENTITY if meet else "candidate"
        bridge = FakeParticipant(identity)
        bridge.attributes = {}
        ctx.room.remote_participants[identity] = bridge
        clock = Clock()
        session = TimedSession(clock, log=self.order) if timed else FakeSession(log=self.order)
        context: dict[str, Any] = {"first_name": "Asha"}
        if not meet:
            context["candidate_identity"] = "candidate"
        interview = R1Interview(
            ctx, context, session, self.writer, clock=clock,
            recorder_finish=lambda: append(self.order, "recording"),
            meet=MEET_CHANNEL if meet else None,
        )
        sim = SimpleNamespace(ctx=ctx, bridge=bridge, session=session, clock=clock, interview=interview,
                              transcript=[], ms=1_764_800_000_000, early_ends=[])
        original = interview._start_text

        def start_text(text: str, *, interruptible: bool, marker: str, voice: str) -> Any:
            who = "Lexy" if voice == INTERVIEWER else "Learner"
            sim.transcript.append((round(clock.value, 1), who, text))
            return original(text, interruptible=interruptible, marker=marker, voice=voice)

        interview._start_text = start_text  # type: ignore[method-assign]
        finish = interview._finish

        async def finish_spy(outcome: str, *, system: bool = False) -> str:
            sim.early_ends.append(outcome)
            return await finish(outcome, system=system)

        interview._finish = finish_spy  # type: ignore[method-assign]
        if mic is not None or cam is not None:
            self.media(sim, mic=mic, cam=cam, emit=False)
        sim.task = asyncio.create_task(interview.run())
        self.addCleanup(self.stop, sim)
        await self.until(lambda: session.agent is not None)
        await self.pass_sound_check(session, interview)
        return sim

    async def stop(self, sim: SimpleNamespace) -> None:
        transcript = list(sim.transcript)  # before the teardown's own stop line
        if not sim.task.done():
            sim.task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await sim.task
        sim.transcript = transcript
        if TRANSCRIPTS:
            name = self.id().rsplit(".", 1)[-1]
            Path(TRANSCRIPTS).mkdir(parents=True, exist_ok=True)
            lines = [f"[{at:7.1f}s] {who}: {text}" for at, who, text in sim.transcript]
            (Path(TRANSCRIPTS) / f"{name}.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")

    def media(self, sim: SimpleNamespace, *, mic: str | None = None, cam: str | None = None,
              at_ms: int | None = None, emit: bool = True) -> None:
        sim.ms += 1000
        stamp = sim.ms if at_ms is None else at_ms
        if mic is not None:
            sim.bridge.attributes["r1_meet_mic"] = f"{mic}:{stamp}"
        if cam is not None:
            sim.bridge.attributes["r1_meet_cam"] = f"{cam}:{stamp}"
        if emit:
            sim.ctx.room.emit("participant_attributes_changed", {}, sim.bridge)

    async def tick(self, sim: SimpleNamespace, seconds: float, step: float = 1.0) -> None:
        """Advance the manual clock in steps, waking the driver at each one."""
        remaining = seconds
        while remaining > 1e-9:
            dt = min(step, remaining)
            sim.clock.advance(dt)
            remaining -= dt
            sim.interview._wake()
            await self.settle()
            await self.played_out(sim)

    async def played_out(self, sim: SimpleNamespace) -> None:
        for _ in range(200):
            if not [task for task in sim.session._tasks if not task.done()]:
                return
            await asyncio.sleep(0)
        await self.settle()

    async def speak(self, sim: SimpleNamespace, text: str) -> None:
        """The candidate says something: the final, then the SDK's committed turn."""
        sim.transcript.append((round(sim.clock.value, 1), "Candidate", text))
        sim.session.emit("user_input_transcribed", final_event(text))
        await self.settle()
        with contextlib.suppress(r1_session.StopResponse):
            await sim.session.agent.on_user_turn_completed(
                None, SimpleNamespace(text_content=text, id=f"msg_media_{len(sim.transcript)}")
            )
        await self.settle()
        await self.played_out(sim)

    async def in_icebreaker(self, sim: SimpleNamespace) -> None:
        await self.until(lambda: sim.interview.machine.phase is R1Phase.ICEBREAKER)
        await self.settle()
        await self.played_out(sim)

    def said(self, sim: SimpleNamespace, who: str | None = None) -> list[str]:
        return [text for _at, speaker, text in sim.transcript if who is None or speaker == who]

    def assert_reads_like_a_person(self, sim: SimpleNamespace) -> None:
        """No line twice in a row from the same speaker, every line whole, no media line from the learner."""
        media_lines = r1_meet_media._MEDIA_LINES
        previous = None
        for _at, who, text in sim.transcript:
            self.assertTrue(text and text[-1] in ".?!", text)
            if who == "Learner":
                self.assertNotIn(text, media_lines)
            self.assertNotEqual((who, text), previous)
            previous = (who, text)


class TestTheMicrophoneCountsOnTheCandidatesTurn(MediaSim):
    """Owner 2026-12-04: a muted microphone counts only on the candidate's turn (many candidates mute
    while the interviewer talks).  The camera counts at any time.  Lines take clock time here."""

    async def test_muted_through_her_opening_then_unmuted_2_s_after_her_question_is_never_told(self) -> None:
        sim = await self.boot("on", mic="off", cam="on", timed=True)
        await self.in_icebreaker(sim)
        self.assertGreater(sim.clock.value, 10)  # her opening took clock time, all of it muted
        await self.tick(sim, 2)
        self.media(sim, mic="on")
        await self.tick(sim, 30, step=1)
        self.assertFalse([text for _at, _who, text in sim.transcript if text in r1_meet_media._MEDIA_LINES])
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_muted_through_her_question_and_5_s_of_their_turn_is_told(self) -> None:
        sim = await self.boot("on", mic="off", cam="on", timed=True)
        await self.in_icebreaker(sim)
        question_end = sim.clock.value
        await self.tick(sim, 4)
        self.assertNotIn(PAUSE_LINES["mic"], self.said(sim))
        await self.tick(sim, 1)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["mic"])
        self.assertEqual(sim.transcript[-1][0], round(question_end + 5, 1))
        self.media(sim, mic="on")
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assert_reads_like_a_person(sim)

    async def test_muted_while_the_learner_speaks_and_unmuted_in_time_is_never_told(self) -> None:
        sim = await self.boot("on", mic="on", cam="on", timed=True)
        await self.in_icebreaker(sim)
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        await self.played_out(sim)
        before = len(sim.transcript)
        self.media(sim, mic="off")
        line = "Yes, I did fill in that form, and to be honest I have a few questions about how the classes work."
        await sim.interview._say_text(line, interruptible=True, marker="sim-learner", voice=LEARNER)
        await self.played_out(sim)
        await self.tick(sim, 3)
        self.media(sim, mic="on")
        await self.tick(sim, 20)
        self.assertEqual([text for _at, _who, text in sim.transcript[before:]], [line])
        self.assertIs(sim.interview.machine.phase, R1Phase.ROLEPLAY)

    async def test_a_camera_pause_does_not_wait_for_the_mic_which_is_told_5_s_after_the_question(self) -> None:
        sim = await self.boot("on", mic="on", cam="on", timed=True)
        await self.in_icebreaker(sim)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["cam"])
        self.media(sim, mic="off")  # muted for the rest of the pause
        await self.tick(sim, 20)
        self.media(sim, cam="on")
        await self.tick(sim, 2)
        await self.played_out(sim)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertEqual(self.said(sim)[-2], RESUME_LINE)
        repeated_at = sim.transcript[-1][0]
        await self.tick(sim, 4)
        self.assertNotIn(PAUSE_LINES["mic"], self.said(sim))
        await self.tick(sim, 1)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["mic"])
        self.assertGreaterEqual(sim.transcript[-1][0], repeated_at + 5)
        self.assert_reads_like_a_person(sim)

    async def test_the_camera_going_off_while_she_speaks_is_raised_once_her_line_ends(self) -> None:
        sim = await self.boot("on", mic="on", cam="on", timed=True)
        await self.in_icebreaker(sim)
        sim.session.manual = True
        reply = "That sounds like a good background. Tell me more about the customers you worked with."
        speaking = asyncio.create_task(
            sim.interview._say_text(reply, interruptible=True, marker="sim-reply", voice=INTERVIEWER)
        )
        await self.settle()
        self.media(sim, cam="off")
        await self.tick(sim, 8)
        self.assertNotIn(PAUSE_LINES["cam"], self.said(sim))  # her line is still playing
        sim.session.release()
        await speaking
        await self.until(lambda: sim.interview.machine.phase is R1Phase.PAUSED_MEDIA)
        await self.played_out(sim)
        self.assertEqual(self.said(sim)[-2:], [reply, PAUSE_LINES["cam"]])
        self.assert_reads_like_a_person(sim)

    async def test_a_mic_pause_then_the_camera_goes_off_too_says_the_camera_line_once_and_waits_for_both(self) -> None:
        sim = await self.boot("on", mic="on", cam="on", timed=True)
        await self.in_icebreaker(sim)
        await self.tick(sim, 2)
        self.media(sim, mic="off")
        await self.tick(sim, 5)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["mic"])
        paused_at = sim.transcript[-1][0]
        await self.tick(sim, 5)
        self.media(sim, cam="off")
        await self.tick(sim, 30, step=1)
        self.assertEqual(self.said(sim).count(PAUSE_LINES["cam"]), 1)
        self.media(sim, mic="on")
        await self.tick(sim, 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)  # still waiting for the camera
        self.media(sim, cam="on")
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertLess(sim.transcript[-1][0] - paused_at, 300)
        self.assert_reads_like_a_person(sim)

    async def test_observe_would_pause_follows_the_same_turn_rule(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot("observe", mic="off", cam="on", timed=True)
            await self.in_icebreaker(sim)
            await self.tick(sim, 2)
            self.media(sim, mic="on")
            await self.tick(sim, 10)
            self.media(sim, mic="off")
            await self.tick(sim, 5)
        would = [(line["error_type"], line.get("error_category")) for line in logs
                 if line.get("error_type", "").startswith("r1_meet_media_would")]
        self.assertEqual(would, [("r1_meet_media_would_pause", "mic")])


class TestMediaSimulations(MediaSim):
    async def test_camera_never_on_then_on_at_1_00(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot("on", mic="on")
            await self.in_icebreaker(sim)
            question = self.said(sim, "Lexy")[-1].split(". ")[-1]
            await self.tick(sim, 34)
            self.assertNotIn(PAUSE_LINES["cam"], self.said(sim))
            await self.tick(sim, 1)
            self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
            self.assertEqual(self.said(sim)[-1], PAUSE_LINES["cam"])
            s_at_pause = sim.interview.machine.session_clock
            await self.tick(sim, 25)  # the camera comes on at 1:00
            self.media(sim, cam="on")
            await self.tick(sim, 1)
            self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
            await self.tick(sim, 1)
            self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
            self.assertEqual(self.said(sim)[-2:], [RESUME_LINE, question])
            # S stood still for the pause (27 s): the icebreaker lost none of its time.
            self.assertAlmostEqual(sim.interview.machine.session_clock, s_at_pause, delta=0.01)
        kinds = error_types(logs)
        self.assertIn("r1_meet_media_pause", kinds)
        self.assertIn("r1_meet_media_resume", kinds)
        self.assertEqual([line.get("error_category") for line in logs if line.get("error_type") == "r1_meet_media_state"], ["mic_on", "cam_on"])
        self.assert_reads_like_a_person(sim)
        published = [item[1].get("phase") for item in self.order if isinstance(item, tuple) and item[0] == "attributes"]
        self.assertIn("paused_media", published)

    async def test_off_for_five_minutes_reminds_at_4_00_and_ends_once(self) -> None:
        sim = await self.boot("on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["cam"])
        await self.tick(sim, 239, step=10)
        self.assertNotIn(REMINDER_LINES["cam"], self.said(sim))
        await self.tick(sim, 1)
        self.assertEqual(self.said(sim)[-1], REMINDER_LINES["cam"])
        await self.tick(sim, 59, step=10)
        self.assertFalse(sim.task.done())
        await self.tick(sim, 1)
        await asyncio.wait_for(sim.task, 10)
        # Its own closed outcome (0159): the API ends the Meet call on it for good.
        self.assertEqual(sim.task.result(), "media_off")
        self.assertEqual(sim.early_ends, ["media_off"])
        self.assertEqual(self.said(sim)[-1], END_LINES["cam"])
        self.assertEqual(self.said(sim).count(END_LINES["cam"]), 1)
        self.assertEqual(self.writer.outcomes, ["media_off"])
        # A quiet ending: the page is never told "aborted" and no system-stop line is said.
        published = [item[1].get("phase") for item in self.order if isinstance(item, tuple) and item[0] == "attributes"]
        self.assertNotIn("aborted", published)
        self.assert_reads_like_a_person(sim)

    async def test_mic_muted_in_the_mock_call_then_back(self) -> None:
        sim = await self.boot("on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        await self.played_out(sim)
        learner = "Yes, I did fill in that form. So what is the course actually about?"
        sim.interview._history.append({"seq": 999, "role": "bot", "text": learner, "phase": "roleplay", "voice": LEARNER})
        sim.transcript.append((round(sim.clock.value, 1), "Learner", learner))
        await self.tick(sim, 20)
        r_before = sim.interview.machine.roleplay_elapsed
        self.media(sim, mic="off")
        await self.tick(sim, 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["mic"])
        self.assertEqual(sim.transcript[-1][1], "Lexy")
        r_at_pause = sim.interview.machine.roleplay_elapsed
        await self.tick(sim, 40, step=5)
        self.media(sim, mic="on")
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.ROLEPLAY)
        self.assertEqual(sim.transcript[-2][1:], ("Lexy", RESUME_LINE))
        self.assertEqual(sim.transcript[-1][1:], ("Learner", learner))
        # R stopped exactly for the pause: 5 s of hold ran, the 42 s of pause did not.
        self.assertAlmostEqual(r_at_pause - r_before, 5.0, delta=0.01)
        self.assertAlmostEqual(sim.interview.machine.roleplay_elapsed, r_at_pause, delta=0.01)
        await self.tick(sim, 10)
        self.assertAlmostEqual(sim.interview.machine.roleplay_elapsed, r_at_pause + 10, delta=0.01)
        self.assert_reads_like_a_person(sim)

    async def test_camera_off_mid_icebreaker_then_back_on_at_1_00(self) -> None:
        sim = await self.boot("on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        await self.speak(sim, "Sure. I have worked in retail sales for three years.")
        await self.tick(sim, 10)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["cam"])
        await self.tick(sim, 45, step=5)  # 1:00 into the interview
        self.media(sim, cam="on")
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertEqual(self.said(sim, "Lexy")[-2], RESUME_LINE)
        self.assert_reads_like_a_person(sim)

    async def test_the_forced_close_waits_for_the_pause(self) -> None:
        sim = await self.boot("on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        self.assertIsNotNone(sim.interview._forced_close_handle)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertIsNone(sim.interview._forced_close_handle)
        self.media(sim, cam="on")
        await self.tick(sim, 2)
        self.assertIsNotNone(sim.interview._forced_close_handle)
        self.assertFalse(sim.interview._forced_close_due)

    async def test_both_off(self) -> None:
        sim = await self.boot("on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        self.media(sim, mic="off", cam="off")
        await self.tick(sim, 5)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["both"])
        self.media(sim, mic="on")
        await self.tick(sim, 3)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.media(sim, cam="on")
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assert_reads_like_a_person(sim)

    async def test_a_three_second_toggle_interrupts_nothing(self) -> None:
        sim = await self.boot("on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        before = list(sim.transcript)
        self.media(sim, cam="off")
        await self.tick(sim, 3)
        self.media(sim, cam="on")
        await self.tick(sim, 10)
        self.assertEqual(sim.transcript, before)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_the_candidate_speaks_while_paused(self) -> None:
        sim = await self.boot("on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        await self.tick(sim, 3)
        await self.speak(sim, "Sorry, give me a second, my camera is not working.")
        # The pause line was said 3 s ago: no ask yet (at most one per 20 s).
        self.assertEqual(self.said(sim)[-1], "Sorry, give me a second, my camera is not working.")
        await self.tick(sim, 20)
        await self.speak(sim, "Can you still hear me?")
        self.assertEqual(self.said(sim)[-1], ASK_LINES["cam"])
        await self.tick(sim, 5)
        await self.speak(sim, "Okay, trying again.")
        self.assertEqual(self.said(sim).count(ASK_LINES["cam"]), 1)
        self.assertEqual(sim.session.generated, [])
        self.media(sim, cam="on")
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assert_reads_like_a_person(sim)

    async def test_two_separate_pauses_each_get_their_own_five_minutes(self) -> None:
        sim = await self.boot("on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        await self.tick(sim, 200, step=20)
        self.media(sim, cam="on")
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.media(sim, mic="off")
        await self.tick(sim, 5)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["mic"])
        await self.tick(sim, 200, step=20)
        self.assertFalse(sim.task.done())
        self.assertNotIn(END_LINES["mic"], self.said(sim))
        self.media(sim, mic="on")
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertEqual(self.said(sim).count(RESUME_LINE), 2)

    async def test_no_events_at_all_never_pause_anyone(self) -> None:
        sim = await self.boot("on")
        await self.in_icebreaker(sim)
        before = list(sim.transcript)
        await self.tick(sim, 120, step=5)
        self.assertEqual(sim.transcript, before)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_out_of_order_values_never_win(self) -> None:
        sim = await self.boot("on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        newest = sim.ms + 50_000
        self.media(sim, cam="on", at_ms=newest)
        self.media(sim, cam="off", at_ms=newest - 10_000)  # an older event delivered late
        await self.tick(sim, 10)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertNotIn(PAUSE_LINES["cam"], self.said(sim))

    async def test_a_camera_known_off_at_the_start_is_raised_before_the_opening(self) -> None:
        sim = await self.boot("on", mic="on", cam="off")
        await self.until(lambda: sim.interview.machine.phase is R1Phase.PAUSED_MEDIA)
        await self.played_out(sim)
        self.assertEqual(self.said(sim), [start_pause_line("cam")])
        self.assertTrue(self.said(sim)[0].startswith("Before we begin, I notice your camera"))
        self.media(sim, cam="on")
        await self.tick(sim, 2)
        await self.in_icebreaker(sim)
        self.assertEqual(self.said(sim)[1], START_RESUME_LINE)
        self.assertGreater(len(self.said(sim)), 2)  # then the opening as always
        self.assert_reads_like_a_person(sim)

    async def test_observe_only_logs_what_on_would_do(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot("observe", mic="on", cam="on")
            await self.in_icebreaker(sim)
            before = list(sim.transcript)
            self.media(sim, cam="off")
            await self.tick(sim, 4)
            would = [line for line in logs if line.get("error_type", "").startswith("r1_meet_media_would")]
            self.assertEqual(would, [])
            await self.tick(sim, 1)
            self.media(sim, cam="on")
            await self.tick(sim, 2)
            self.media(sim, mic="off")
            await self.tick(sim, 5)
            await self.tick(sim, 300, step=20)
        # Nothing of hers is said (the icebreaker runs on and, past its 4:30, the briefing starts as
        # usual: S was never stopped in observe), and the interview never paused.
        self.assertEqual(sim.transcript[: len(before)], before)
        media_lines = r1_meet_media._MEDIA_LINES
        self.assertFalse([text for _at, _who, text in sim.transcript if text in media_lines])
        self.assertNotIn("paused_media", [item[1].get("phase") for item in self.order
                                          if isinstance(item, tuple) and item[0] == "attributes"])
        states = [line.get("error_category") for line in logs if line.get("error_type") == "r1_meet_media_state"]
        self.assertEqual(states, ["mic_on", "cam_on", "cam_off", "cam_on", "mic_off"])
        would = [(line["error_type"], line.get("error_category")) for line in logs
                 if line.get("error_type", "").startswith("r1_meet_media_would")]
        self.assertEqual(would, [
            ("r1_meet_media_would_pause", "cam"),
            ("r1_meet_media_would_resume", "cam"),
            ("r1_meet_media_would_pause", "mic"),
            ("r1_meet_media_would_end", "mic"),
        ])
        self.assertNotIn("r1_meet_media_pause", error_types(logs))
        self.assertFalse(sim.task.done())

    async def test_unset_is_on(self) -> None:
        sim = await self.boot(None, mic="on", cam="on")
        await self.in_icebreaker(sim)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["cam"])

    async def test_off_changes_nothing_and_logs_nothing(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot("off", mic="off", cam="off")
            await self.in_icebreaker(sim)
            before = list(sim.transcript)
            self.media(sim, cam="off")
            await self.tick(sim, 60, step=5)
        self.assertEqual(sim.transcript, before)
        self.assertIsNone(sim.interview._media)
        self.assertNotIn("participant_attributes_changed", sim.ctx.room.handlers)
        self.assertFalse([kind for kind in error_types(logs) if kind.startswith("r1_meet_media")])

    async def test_an_invalid_value_is_off_with_one_alert(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot("yes", mic="off", cam="off")
            await self.in_icebreaker(sim)
        self.assertIsNone(sim.interview._media)
        self.assertEqual(error_types(logs).count("r1_meet_media_switch_invalid"), 1)
        self.assertNotIn("yes", [line.get("error_category") for line in logs])

    async def test_a_rejoin_with_the_camera_off_is_caught_after_the_grace(self) -> None:
        # S1 end to end: on, then the candidate rejoins Meet (a new Recall id) with the camera off and
        # toggles nothing. The API writes unknown with the new join time; the old "on" is dropped.
        sim = await self.boot("on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        await self.tick(sim, 20)
        self.media(sim, mic="unknown", cam="unknown")
        await self.tick(sim, 34)
        self.assertNotIn(PAUSE_LINES["cam"], self.said(sim))
        await self.tick(sim, 1)
        self.assertEqual(self.said(sim)[-1], PAUSE_LINES["cam"])

    async def test_the_worker_off_and_the_api_on_changes_nothing(self) -> None:
        # S2: the owner sets the two secrets one after the other. API on, worker off: the attributes
        # arrive and are never read.
        with capture_r1_logs() as logs:
            sim = await self.boot("off", mic="off", cam="off")
            await self.in_icebreaker(sim)
            before = list(sim.transcript)
            self.media(sim, mic="off", cam="off")
            await self.tick(sim, 60, step=5)
        self.assertEqual(sim.transcript, before)
        self.assertIsNone(sim.interview._media)
        self.assertFalse([kind for kind in error_types(logs) if kind.startswith("r1_meet_media")])

    async def test_the_worker_on_and_the_api_off_pauses_nobody(self) -> None:
        # S2, the other order: worker on, API off (no attribute ever arrives): nothing is inferred.
        sim = await self.boot("on")
        await self.in_icebreaker(sim)
        before = list(sim.transcript)
        await self.tick(sim, 120, step=10)
        self.assertEqual(sim.transcript, before)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_a_browser_session_never_intervenes(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot("on", meet=False)
            await self.in_icebreaker(sim)
            before = list(sim.transcript)
            await self.tick(sim, 60, step=5)
        self.assertIsNone(sim.interview._media)
        self.assertEqual(sim.transcript, before)
        self.assertFalse([kind for kind in error_types(logs) if kind.startswith("r1_meet_media")])


if __name__ == "__main__":
    unittest.main()
