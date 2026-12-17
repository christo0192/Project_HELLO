"""Independent tests for Lexy's face-missing episodes, in the session (``r1_face_episode`` hooks).

Written from the specification (design v3 B/C/F, its challenge, ``briefs/pr7-notes.md``) and the
code's public behaviour: the real ``R1Interview.run`` on the session fakes of ``test_r1_core`` and
the Meet harness of ``test_r1_meet_media``, a manual clock, presence packets on ``r1presence`` and
an in-memory utterance route.  A few cases need the real loop clock for the 1.0 s pause wait (it is
measured on the loop clock in the code), and are kept short.

No LiveKit SDK, no network, no audio.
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

import r1_face_episode  # noqa: E402
import r1_face_lines  # noqa: E402
import r1_session  # noqa: E402
from r1_face_episode import CARRY_ON_LINE, SETTLE_LINE  # noqa: E402
from r1_face_lines import FIXED_LINES  # noqa: E402
from r1_phases import R1Phase  # noqa: E402
from r1_replies import Reply, session_facts_event  # noqa: E402
from r1_tts import INTERVIEWER, LEARNER  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    setUpModule,  # noqa: F401 - the structured logger stays quiet in this module too
    tearDownModule,  # noqa: F401
    FakeChatMessage,
    FakeSpeechHandle,
    capture_r1_logs,
    error_types,
)
from tests.test_r1_face_independent import route_body_problem  # noqa: E402
from tests.test_r1_lexy_sight import packet  # noqa: E402
from tests.test_r1_meet_media import MediaSim, TimedSession  # noqa: E402

FACE_TEXTS = {text for texts in FIXED_LINES.values() for text in texts} | {SETTLE_LINE}
SESSION_UUID = "00000000-0000-4000-8000-000000000001"  # the fake room is screening-<this>


class QueueSession(TimedSession):
    """Speech the way the SDK queues it: one line plays at a time, in order; ``interrupt(force=True)``
    cuts the line playing AND drops every queued one (1.6.4).  Texts in ``held`` play until
    ``release()`` or a cut; every other line takes 2.5 words a second on the manual clock."""

    def __init__(self, clock: Any, **kwargs: Any) -> None:
        super().__init__(clock, **kwargs)
        self.queue: list[FakeSpeechHandle] = []
        self.held: set[str] = set()
        self._player: asyncio.Task | None = None
        self._gate: asyncio.Event | None = None

    def say(self, text: str, **kwargs: Any) -> FakeSpeechHandle:
        self.spoken.append(text)
        handle = FakeSpeechHandle(text, allow_interruptions=kwargs.get("allow_interruptions", True))
        self.handles.append(handle)
        self.emit("speech_created", SimpleNamespace(speech_handle=handle, source="say", user_initiated=True))
        self.queue.append(handle)
        if self._player is None or self._player.done():
            self._player = asyncio.ensure_future(self._run())
            self._tasks.append(self._player)
        return handle

    async def _run(self) -> None:
        while self.queue:
            handle = self.queue.pop(0)
            if handle.interrupted:
                self.log.append(("dropped", handle.text))
                handle.finish()
                continue
            await self._play_one(handle)

    async def _play_one(self, handle: FakeSpeechHandle) -> None:
        text = handle.text
        self.log.append(("play_start", text))
        self.current_speech = handle
        self.emit("agent_state_changed", SimpleNamespace(old_state="listening", new_state="speaking"))
        if text in self.held:
            self._gate = asyncio.Event()
            await self._gate.wait()
            self._gate = None
        else:
            self.clock.advance(max(1.0, len(text.split()) / 2.5))
        await asyncio.sleep(0)
        message = FakeChatMessage(text, interrupted=handle.interrupted)
        handle.chat_items.append(message)
        self.emit("conversation_item_added", SimpleNamespace(item=message))
        self.current_speech = None
        self.emit("agent_state_changed", SimpleNamespace(old_state="speaking", new_state="listening"))
        self.log.append(("play_end", text))
        handle.finish()

    def release(self) -> None:
        if self._gate is not None:
            self._gate.set()

    async def interrupt(self, *, force: bool = False) -> None:
        self.interrupts += int(force)
        if self.current_speech is not None:
            self.current_speech.interrupted = True
        for handle in self.queue:
            handle.interrupted = True
        for handle in self.generated:
            handle.interrupted = True
            handle.finish()
        self.release()


class FaceCase(MediaSim):
    async def boot_face(self, face: str | None = "on", *, media: str = "off", pool: bool = False,
                        session: str = "plain", sight: str = "on", **kwargs: Any) -> SimpleNamespace:
        env = {"R1_LEXY_SIGHT": sight}
        if face is not None:
            env["R1_LEXY_FACE_EVERY_TIME"] = face
        if pool:
            env["R1_LEXY_FACE_POOL"] = "on"
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        if face is None:
            os.environ.pop("R1_LEXY_FACE_EVERY_TIME", None)
        if not pool:
            os.environ.pop("R1_LEXY_FACE_POOL", None)
        if session == "queue":
            original = r1_session_timed_factory(self)
            sim = await original(media, **kwargs)
        else:
            sim = await self.boot(media, timed=(session == "timed"), **kwargs)
        sim.posts = []
        sim.seq = 0
        sim.poster_calls = 0

        async def poster(body: Any) -> tuple[int, str]:
            sim.poster_calls += 1
            sim.posts.append(body)
            return 200, "ok"

        if sim.interview._face_switch != "off":
            sim.interview._face_poster = poster
        return sim

    def send(self, sim: SimpleNamespace, face: str, mode: str | None = "say", **extra: Any) -> None:
        sim.seq += 1
        if mode is not None:
            extra.setdefault("face_mode", mode)
        data = packet(face, seq=extra.pop("seq", sim.seq), **extra)
        sim.ctx.room.emit("data_received", SimpleNamespace(topic="r1presence", participant=None, data=data))

    async def beat(self, sim: SimpleNamespace, seconds: float, face: str, *, step: float = 0.5,
                   every: float = 4.0, **extra: Any) -> None:
        """Advance the clock with the watcher's heartbeat (one packet every ``every`` s, as the
        watcher's 5 s heartbeat keeps the state from going stale after 12 s)."""
        since = 0.0
        remaining = seconds
        while remaining > 1e-9:
            dt = min(step, remaining)
            await self.tick(sim, dt, step=dt)
            remaining -= dt
            since += dt
            if since >= every - 1e-9:
                since = 0.0
                self.send(sim, face, **dict(extra))

    def face_said(self, sim: SimpleNamespace) -> list[str]:
        return [text for _at, who, text in sim.transcript if who == "Lexy" and text in FACE_TEXTS]

    def face_timed(self, sim: SimpleNamespace) -> list[tuple[float, str]]:
        return [(at, text) for at, who, text in sim.transcript if who == "Lexy" and text in FACE_TEXTS]

    def rows(self, sim: SimpleNamespace) -> list[dict]:
        return [row for body in sim.posts for row in body["rows"]]

    def plays(self, sim: SimpleNamespace) -> list[str]:
        return [text for kind, text in (e for e in sim.session.log if isinstance(e, tuple) and len(e) == 2)
                if kind == "play_start"]


def r1_session_timed_factory(case: FaceCase):
    """``MediaSim.boot`` with a ``QueueSession`` in place of the plain fake."""

    async def boot(media: str, **kwargs: Any) -> SimpleNamespace:
        original = sys.modules["tests.test_r1_meet_media"].TimedSession
        with mock.patch.object(sys.modules["tests.test_r1_meet_media"], "TimedSession", QueueSession):
            return await case.boot(media, timed=True, **kwargs)
        del original

    return boot


# ======================================================================== switched off / log


class TestOffAndLog(FaceCase):
    async def test_all_switches_off_is_today_s_path(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_face(None, sight="off")
            await self.in_icebreaker(sim)
            self.send(sim, "absent", episode="1-1")
            await self.tick(sim, 30)
        interview = sim.interview
        self.assertIsNone(interview._face)
        self.assertEqual(interview._face_switch, "off")
        self.assertIsNone(interview._face_driver)
        self.assertFalse(hasattr(interview, "_face_queue"))
        self.assertIsNone(r1_face_lines.face_pool_of(interview))
        self.assertEqual(self.face_said(sim), [])
        self.assertEqual([t for t in error_types(logs) if t.startswith("r1_face")], [])
        self.assertNotIn(R1Phase.PAUSED_MEDIA, [interview.machine.phase])

    async def test_sight_on_and_face_off_builds_nothing_and_logs_nothing_new(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_face("off")
            await self.in_icebreaker(sim)
            self.send(sim, "absent", episode="1-1")
            await self.tick(sim, 30)
        self.assertIsNone(sim.interview._face)
        self.assertFalse(hasattr(sim.interview, "_face_queue"))
        self.assertEqual(self.face_said(sim), [])
        self.assertEqual([t for t in error_types(logs) if t.startswith("r1_face")], [])
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_face_on_but_sight_off_does_nothing(self) -> None:
        sim = await self.boot_face("on", sight="off")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="1-1")
        await self.tick(sim, 15)
        self.assertEqual(sim.interview._face_switch, "off")
        self.assertIsNone(sim.interview._face)
        self.assertEqual(self.face_said(sim), [])

    async def test_no_face_mode_in_any_packet_means_nothing_is_built(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        tasks_before = len(asyncio.all_tasks())
        for _ in range(4):
            self.send(sim, "absent", mode=None)
            await self.tick(sim, 5)
        self.assertIsNone(sim.interview._face)
        self.assertEqual(self.face_said(sim), [])
        self.assertLessEqual(len(asyncio.all_tasks()), tasks_before)
        self.assertEqual(sim.poster_calls, 0)

    async def test_log_mode_never_speaks_holds_cuts_or_posts(self) -> None:
        for packet_mode in ("log", "say"):
            with self.subTest(packet_mode=packet_mode):
                with capture_r1_logs() as logs:
                    sim = await self.boot_face("log")
                    await self.in_icebreaker(sim)
                    interrupts = sim.session.interrupts
                    phases = []
                    self.send(sim, "absent", mode=packet_mode, episode="5-1")
                    for _ in range(10):
                        await self.beat(sim, 3, "absent", mode=packet_mode, episode="5-1", every=3)
                        phases.append(sim.interview.machine.phase)
                    self.send(sim, "present", mode=packet_mode, episode="5-1")
                    for _ in range(12):
                        await self.tick(sim, 0.25, step=0.25)
                        await asyncio.sleep(0.03)  # the log driver ticks on the loop clock
                    await self.speak(sim, "Sorry, I was adjusting my camera.")
                self.assertEqual(sim.interview._face.mode, "log")
                self.assertEqual(self.face_said(sim), [])
                self.assertNotIn(R1Phase.PAUSED_MEDIA, phases)
                self.assertEqual(sim.session.interrupts, interrupts)
                self.assertEqual(sim.posts, [])
                # Ruling 2026-12-17 (utterance count): a session that could post rows (sight on)
                # writes 0 when it posted none, whatever the face mode.
                self.assertEqual(sim.interview._face_facts(), {"integrity_utterances": 0})
                kinds = [line.get("error_category") for line in logs if line.get("error_type") == "r1_face_would_speak"]
                self.assertEqual(kinds[0], "first")
                self.assertIn("repeat", kinds)
                self.assertEqual(kinds[-1], "ack")
                await self.stop(sim)
                await self.settle()
                self.assertTrue(sim.interview._face.tick_task is None or sim.interview._face.tick_task.done())

    async def test_the_mode_is_fixed_by_the_first_packet(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "present", mode="log")
        await self.settle()
        self.send(sim, "absent", mode="say", episode="6-1")
        await self.tick(sim, 5)
        self.assertEqual(sim.interview._face.mode, "log")
        self.assertEqual(self.face_said(sim), [])


# ======================================================================== she speaks: timing


class TestTiming(FaceCase):
    async def test_quiet_first_line_at_once_then_repeats_10_plus_or_minus_1_s_after_each_line(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        sent_at = sim.clock.value
        self.send(sim, "absent", episode="1-1")
        await self.settle()
        await self.played_out(sim)
        timed = self.face_timed(sim)
        self.assertEqual(len(timed), 1)
        self.assertLess(timed[0][0] - sent_at, 0.1)
        self.assertIn(timed[0][1], FIXED_LINES["first"])
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        await self.beat(sim, 60, "absent", step=0.25, episode="1-1")
        timed = self.face_timed(sim)
        starts = [at for at, _t in timed]
        gaps = [b - a for a, b in zip(starts, starts[1:])]  # the fake plays a line in no time
        self.assertGreaterEqual(len(gaps), 5)
        for gap in gaps:
            self.assertGreaterEqual(gap, 9.0 - 0.26)
            self.assertLessEqual(gap, 11.0 + 0.26)
        for _at, text in timed[1:]:
            self.assertIn(text, FIXED_LINES["repeat"])

    async def test_a_two_minute_absence_never_goes_silent_and_never_says_one_line_twice_in_a_row(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="2-1")
        await self.beat(sim, 120, "absent", episode="2-1")
        said = self.face_said(sim)
        self.assertGreaterEqual(len(said), 11)
        self.assertLessEqual(len(said), 14)
        for previous, line in zip(said, said[1:]):
            self.assertNotEqual(previous, line)
        starts = [at for at, _t in self.face_timed(sim)]
        self.assertLessEqual(max(b - a for a, b in zip(starts, starts[1:])), 11.5)  # never silent
        self.assertTrue(all(row["source"] == "fixed" for row in self.rows(sim) if row["speaker"] == "bot"))
        self.assertEqual({row["episode_id"] for row in self.rows(sim)}, {"2-1"})

    async def test_thanks_one_second_after_back_then_her_question_again(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        question = [text for _at, who, text in sim.transcript if who == "Lexy"][-1]
        self.send(sim, "absent", episode="3-1")
        await self.tick(sim, 4)
        back_at = sim.clock.value
        self.send(sim, "present", episode="3-1")
        await self.tick(sim, 0.5, step=0.25)
        self.assertNotIn(self.face_said(sim)[-1], FIXED_LINES["ack"])
        await self.tick(sim, 1.0, step=0.25)
        timed = self.face_timed(sim)
        self.assertIn(timed[-1][1], FIXED_LINES["ack"])
        self.assertGreaterEqual(timed[-1][0] - back_at, 1.0)
        self.assertLessEqual(timed[-1][0] - back_at, 1.3)
        lexy = [text for _at, who, text in sim.transcript if who == "Lexy"]
        self.assertTrue(question.endswith(lexy[-1]) or lexy[-1] in question)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_a_flicker_shorter_than_one_second_gets_nothing(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="4-1")
        await self.tick(sim, 3)
        count = len(self.face_said(sim))
        self.send(sim, "present", episode="4-1")
        await self.tick(sim, 0.75, step=0.25)
        self.send(sim, "absent", episode="4-1")
        await self.tick(sim, 2)
        self.assertEqual(len(self.face_said(sim)), count)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)

    async def test_lost_again_within_3_s_is_a_line_at_once_in_the_same_episode(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="5-1")
        await self.tick(sim, 3)
        self.send(sim, "present", episode="5-1")
        await self.tick(sim, 2)
        self.assertIn(self.face_said(sim)[-1], FIXED_LINES["ack"])
        lost_at = sim.clock.value + 1.0
        await self.tick(sim, 1.0)
        self.send(sim, "absent", episode="5-2")
        await self.settle()
        await self.played_out(sim)
        timed = self.face_timed(sim)
        self.assertLess(timed[-1][0] - lost_at, 0.1)
        self.assertNotIn(timed[-1][1], FIXED_LINES["first"])  # a repeat, not a new first line
        self.assertEqual({row["episode_id"] for row in self.rows(sim)}, {"5-1"})

    async def test_lost_again_after_3_s_is_a_new_episode_with_a_new_id(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="6-1")
        await self.tick(sim, 3)
        self.send(sim, "present", episode="6-1")
        await self.tick(sim, 2)
        await self.tick(sim, 5)
        self.send(sim, "absent", episode="6-2")
        await self.settle()
        await self.played_out(sim)
        self.assertIn(self.face_said(sim)[-1], FIXED_LINES["first"])
        ids = [row["episode_id"] for row in self.rows(sim)]
        self.assertEqual(ids[0], "6-1")
        self.assertEqual(ids[-1], "6-2")

    async def test_without_a_wire_episode_the_id_is_still_valid_and_stable(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent")
        await self.tick(sim, 12)
        self.send(sim, "present")
        await self.tick(sim, 2)
        ids = {row["episode_id"] for row in self.rows(sim)}
        self.assertEqual(len(ids), 1)
        for value in ids:
            self.assertRegex(value, r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")


class TestCannotCheck(FaceCase):
    async def test_stalled_and_unknown_packets_alone_never_start_an_episode(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        for face, video in (("unknown", "stalled"), ("unknown", "unknown"), ("unknown", "stalled")):
            self.send(sim, face, video=video, why="stalled" if video == "stalled" else "lag")
            await self.tick(sim, 10)
        await self.tick(sim, 30)  # packets stop: stale, unknown
        self.assertEqual(self.face_said(sim), [])
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertEqual(sim.posts, [])

    async def test_stalled_in_an_episode_pauses_repeats_and_says_the_stalled_line_once(self) -> None:
        # Review of #649, B2 (ruling 2026-12-18): after the one stalled line a stall that goes on
        # settles like unknown ("Let's carry on." about 20 s later) instead of holding for ever.
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="7-1")
        await self.tick(sim, 2)
        self.send(sim, "unknown", video="stalled", why="stalled", episode="7-1")
        for _ in range(5):  # to 27 s: the stalled line came at 12 s, the settle is due at 32 s
            await self.tick(sim, 5)
            self.send(sim, "unknown", video="stalled", why="stalled", episode="7-1")  # heartbeat
        said = self.face_said(sim)
        self.assertEqual(said[0] in FIXED_LINES["first"], True)
        stalled = [line for line in said if line in FIXED_LINES["stalled"]]
        self.assertEqual(len(stalled), 1)
        self.assertFalse([line for line in said if line in FIXED_LINES["repeat"]])
        kinds = [row["kind"] for row in self.rows(sim)]
        self.assertEqual(kinds.count("video_stopped"), 1)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        for _ in range(6):  # the stall goes on: she settles and the interview carries on
            await self.tick(sim, 5)
            self.send(sim, "unknown", video="stalled", why="stalled", episode="7-1")
        said = self.face_said(sim)
        self.assertEqual(said.count(SETTLE_LINE), 1)
        self.assertEqual(len([line for line in said if line in FIXED_LINES["stalled"]]), 1)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_unknown_for_20_s_says_let_s_carry_on_and_resumes(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="8-1")
        await self.tick(sim, 2)
        self.send(sim, "unknown", video="unknown", why="lag", episode="8-1")
        await self.tick(sim, 25)
        said = self.face_said(sim)
        self.assertIn(SETTLE_LINE, said)
        self.assertEqual(said.count(SETTLE_LINE), 1)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertIn("face_ack", [row["kind"] for row in self.rows(sim)])

    async def test_two_faces_out_of_order_packets_and_heartbeats_change_nothing(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "present", faces=2, seq=10)
        await self.tick(sim, 3)
        self.send(sim, "absent", seq=4, episode="9-1")  # older than seq 10: refused
        await self.tick(sim, 3)
        sim.seq = 10
        for _ in range(12):
            self.send(sim, "present")  # 5 s heartbeat
            await self.tick(sim, 5)
        self.assertEqual(self.face_said(sim), [])
        self.assertIsNone(sim.interview._face.engine.episode)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)


# ======================================================================== held turns and recording


class TestHeldTurns(FaceCase):
    async def test_a_turn_out_of_view_is_written_held_recorded_and_never_answered(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        interview = sim.interview
        self.send(sim, "absent", episode="10-1")
        await self.tick(sim, 2)
        generated = len(sim.session.generated)
        latency = interview._latency
        headline, lost = len(latency._headline), len(latency._lost)
        history = len(interview._history)
        ib_questions = list(interview._ib_questions)
        held_text = "Sorry, one moment, my laptop slipped."
        hook = sim.session.agent.on_user_turn_completed
        sim.session.emit("user_input_transcribed", SimpleNamespace(is_final=True, transcript=held_text))
        await self.settle()
        with self.assertRaises(r1_session.StopResponse):
            await hook(None, SimpleNamespace(text_content=held_text, id="msg_held_1"))
        await self.settle()
        await self.played_out(sim)
        self.assertEqual(len(sim.session.generated), generated)  # no reply, no model call
        self.assertEqual(len(interview._history), history)  # not an answer, not context
        self.assertEqual(interview._ib_questions, ib_questions)
        self.assertIsNone(latency._turn)  # closed
        self.assertEqual((len(latency._headline), len(latency._lost)), (headline, lost))  # out of p95
        self.assertEqual(latency._recent[-1].kind, "held")
        await self.flush()
        saved = [row for row in self.writer.saved if row["speaker"] == "candidate" and row["text"] == held_text]
        self.assertEqual(len(saved), 1)
        held_rows = [row for row in self.rows(sim) if row["kind"] == "candidate_held"]
        self.assertEqual(len(held_rows), 1)
        self.assertEqual(held_rows[0]["speaker"], "candidate")
        self.assertEqual(held_rows[0]["transcript_turn_index"], saved[0]["index"])
        self.assertNotIn("text", held_rows[0])
        self.assertNotIn("source", held_rows[0])
        # after the hold the next real turn is handled normally (no StopResponse from the hook)
        self.send(sim, "present", episode="10-1")
        await self.tick(sim, 2)
        self.assertIs(interview.machine.phase, R1Phase.ICEBREAKER)
        answer = "I have worked in sales for three years, mostly with small businesses."
        sim.session.emit("user_input_transcribed", SimpleNamespace(is_final=True, transcript=answer))
        await self.settle()
        try:
            await hook(None, SimpleNamespace(text_content=answer, id="msg_after_1"))
            stopped = False
        except r1_session.StopResponse:
            stopped = True
        self.assertFalse(stopped)
        self.assertTrue(any(item.get("text") == answer for item in interview._history))

    async def test_an_end_request_during_the_hold_is_held_as_design_c_says(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="11-1")
        await self.tick(sim, 2)
        await self.speak(sim, "I'd like to end the interview now, thank you.")
        await self.tick(sim, 3)
        self.assertEqual(sim.early_ends, [])
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertIn("candidate_held", [row["kind"] for row in self.rows(sim)])

    async def test_a_generation_during_the_hold_says_nothing_and_its_reply_is_asked_again(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        interview = sim.interview
        self.send(sim, "absent", episode="12-1")
        await self.tick(sim, 2)
        reply = Reply(phase="icebreaker", candidate_text="Hello?")
        interview._last_reply = interview._latest_reply = reply
        calls = []
        stream = interview.llm_node_stream(None, lambda messages: calls.append(messages))
        chunks = [chunk async for chunk in stream]
        self.assertEqual(chunks, [])
        self.assertEqual(calls, [])  # the model is never called in a hold
        self.assertEqual(reply.attempt, 1)
        self.assertIs(interview._face.cut_reply, reply)


class TestRecording(FaceCase):
    async def test_rows_pass_the_route_validator_and_match_their_transcript_rows(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="13-1")
        await self.tick(sim, 1)
        await self.speak(sim, "Just a second please.")
        await self.tick(sim, 11)
        self.send(sim, "present", episode="13-1")
        await self.tick(sim, 3)
        await self.flush()
        await asyncio.sleep(0)
        self.assertGreaterEqual(len(sim.posts), 4)
        for body in sim.posts:
            self.assertEqual(len(body["rows"]), 1)
            self.assertEqual(body["session_id"], SESSION_UUID)
            self.assertIsNone(route_body_problem(body), body)
        rows = self.rows(sim)
        self.assertEqual([row["kind"] for row in rows], ["face_first", "candidate_held", "face_repeat", "face_ack"])
        indexes = [row["transcript_turn_index"] for row in rows]
        self.assertEqual(len(set(indexes)), len(indexes))
        saved = {row["index"]: row for row in self.writer.saved}
        self.assertEqual(len(saved), len(self.writer.saved))  # no transcript index twice
        for row in rows:
            transcript = saved[row["transcript_turn_index"]]
            self.assertEqual(transcript["speaker"], row["speaker"])  # the API excludes by speaker+index
            if row["speaker"] == "bot":
                self.assertEqual(transcript["text"], row["text"])
                self.assertIn(row["text"], FACE_TEXTS)
                self.assertEqual(row["source"], "fixed")
                self.assertIsInstance(row["interrupted"], bool)
                self.assertFalse(row["interrupted"])
                self.assertIsNone(row["flag_id"])
        # the re-asked question has its own row, after the thank-you's
        reask = [row for row in self.writer.saved if row["speaker"] == "bot"][-1]
        self.assertNotIn(reask["text"], FACE_TEXTS)
        self.assertGreater(reask["index"], max(indexes))
        # the count equals the rows attempted, and reaches session_facts under the API's key
        self.assertEqual(sim.interview._face_facts(), {"integrity_utterances": len(rows)})
        self.assertEqual(sim.interview._repair_facts().get("integrity_utterances"), len(rows))
        event = session_facts_event(None, {}, roleplay_seconds=1.0, extra=sim.interview._repair_facts())
        self.assertEqual(event["payload"]["integrity_utterances"], len(rows))
        # her face lines never reach a model's context
        self.assertFalse([item for item in sim.interview._history if item.get("text") in FACE_TEXTS])

    async def test_text_is_cut_at_400_code_points_and_played_ms_is_kept_when_it_finished(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "present")
        await self.settle()
        face = sim.interview._face
        face.engine.observe("absent", sim.clock.value)
        long = "😀" * 380 + "a" * 100  # 480 code points, 860 UTF-16 units
        face.tagged["h-long"] = r1_face_episode._Tag("face_first", long, "generated", "14-1", 1_766_000_000.0)
        slot = SimpleNamespace(handle=SimpleNamespace(id="h-long"), finished_at=1.0, played_seconds=2.345)
        sim.interview._face_after_bot_turn(77, slot, False)
        await asyncio.sleep(0)
        row = self.rows(sim)[-1]
        self.assertEqual(len(row["text"]), 400)
        self.assertEqual(row["text"], long[:400])
        self.assertEqual(row["played_ms"], 2345)
        self.assertEqual(row["spoken_at"], "2025-12-17T19:33:20.000Z")
        self.assertIsNone(route_body_problem(sim.posts[-1]))
        face.tagged["h-cut"] = r1_face_episode._Tag("face_repeat", "Hi.", "weird", "14-1", 1_766_000_000.0)
        sim.interview._face_after_bot_turn(78, SimpleNamespace(handle=SimpleNamespace(id="h-cut"), finished_at=None), True)
        await asyncio.sleep(0)
        row = self.rows(sim)[-1]
        self.assertNotIn("played_ms", row)
        self.assertTrue(row["interrupted"])
        self.assertEqual(row["source"], "fixed")

    async def test_nothing_awaits_a_post_a_hanging_route_delays_nothing(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        hang = asyncio.Event()
        calls = []

        async def hanging(body: Any) -> tuple[int, str]:
            calls.append(body)
            await hang.wait()
            return 200, "ok"

        sim.interview._face_poster = hanging
        self.send(sim, "absent", episode="15-1")
        await self.tick(sim, 12)
        await self.speak(sim, "One moment.")
        self.send(sim, "present", episode="15-1")
        await self.tick(sim, 3)
        said = self.face_said(sim)
        self.assertGreaterEqual(len(said), 3)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertGreaterEqual(len(calls), 4)
        hang.set()
        await self.settle()

    async def test_a_session_without_a_screening_room_counts_nothing_it_did_not_try(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        sim.ctx.room.name = "not-a-screening-room"
        self.send(sim, "absent", episode="16-1")
        await self.tick(sim, 3)
        self.assertEqual(sim.posts, [])
        self.assertEqual(sim.interview._face_facts(), {"integrity_utterances": 0})


# ======================================================================== in flight when it starts


class TestInFlight(FaceCase):
    async def test_scripted_lines_cut_and_queued_are_said_again_whole_in_order_once(self) -> None:
        sim = await self.boot_face("on", session="queue")
        await self.in_icebreaker(sim)
        session, interview = sim.session, sim.interview
        reaction = "That sounds like a really useful background for this role."
        brief = "Here is how the next part works: you will call a lead and help them decide."
        present = "Take a breath, then begin whenever you are ready."
        session.held.add(reaction)

        async def bridge() -> None:
            first = interview._start_text(reaction, interruptible=False, marker="L-TEST-REACT", voice=INTERVIEWER)
            second = interview._start_text(brief, interruptible=False, marker="L-TEST-BRIEF", voice=INTERVIEWER)
            interview._start_text(present, interruptible=False, marker="L-TEST-PRESENT", voice=INTERVIEWER)
            await interview._await_playout(first, "L-TEST-REACT", 60)
            await interview._await_playout(second, "L-TEST-BRIEF", 60)

        task = asyncio.ensure_future(bridge())
        await self.settle()
        self.assertEqual(self.plays(sim)[-1], reaction)
        session.held.discard(reaction)
        self.send(sim, "absent", episode="17-1")
        await asyncio.sleep(1.2)  # the pause wait is on the loop clock: at most 1.0 s, then the cut
        await self.settle()
        await self.played_out(sim)
        during = self.plays(sim)
        self.assertNotIn(brief, during)  # the queued brief did not play during the episode
        self.assertIn(during[-1], FIXED_LINES["first"])
        self.send(sim, "present", episode="17-1")
        await self.tick(sim, 3)
        await asyncio.wait_for(task, 5)
        plays = self.plays(sim)
        ack_at = max(i for i, text in enumerate(plays) if text in FIXED_LINES["ack"])
        after = plays[ack_at + 1:]
        self.assertEqual(after[:3], [reaction, brief, present])
        self.assertEqual(plays.count(brief), 1)
        self.assertEqual(plays.count(present), 1)
        self.assertEqual(plays.count(reaction), 2)  # cut once, said whole once more

    async def test_a_protected_line_is_never_cut_she_waits_then_speaks(self) -> None:
        sim = await self.boot_face("on", session="queue")
        await self.in_icebreaker(sim)
        session, interview = sim.session, sim.interview
        goodbye = "Thank you so much for your time today, it was lovely to talk."
        session.held.add(goodbye)
        task = asyncio.ensure_future(
            interview._say_text(goodbye, interruptible=False, marker="L-CLOSE-TEST", voice=INTERVIEWER)
        )
        await self.settle()
        interrupts = session.interrupts
        self.send(sim, "absent", episode="18-1")
        await asyncio.sleep(1.6)  # past the 1.0 s wait: the cut must still wait for the protected line
        await self.settle()
        self.assertEqual(session.interrupts, interrupts)
        self.assertFalse(session.handles[-1].interrupted)
        self.assertFalse([t for t in self.plays(sim) if t in FACE_TEXTS])
        session.held.discard(goodbye)
        session.release()
        await asyncio.wait_for(task, 5)
        # the cut polls the protected line every 0.05 s on the loop clock: the first line follows
        await self.until(lambda: self.plays(sim)[-1] in FIXED_LINES["first"], timeout=3.0)
        plays = self.plays(sim)
        self.assertEqual(plays.count(goodbye), 1)  # never cut, never replayed

    async def test_a_model_reply_in_flight_is_cut_bumped_and_asked_again_after_the_hold(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        session, interview = sim.session, sim.interview
        reply = Reply(phase="icebreaker", candidate_text="I sold insurance for two years.")
        interview._latest_reply = reply
        handle = session.generate_reply()
        session.emit("agent_state_changed", SimpleNamespace(old_state="thinking", new_state="speaking"))
        await self.settle()
        slot = interview._speeches[handle.id]
        self.assertIs(slot.reply, reply)

        def cut() -> None:
            handle.interrupted = True
            handle.finish()
            session.emit("agent_state_changed", SimpleNamespace(old_state="speaking", new_state="listening"))

        session.interrupt_hook = cut
        self.send(sim, "absent", episode="19-1")
        await asyncio.sleep(1.2)
        await self.settle()
        await self.played_out(sim)
        self.assertTrue(slot.cut_by_face)
        self.assertEqual(reply.attempt, 1)
        self.assertGreaterEqual(session.interrupts, 1)
        self.assertEqual(len(session.generated), 1)  # nothing asked during the hold
        self.assertIn(self.face_said(sim)[-1], FIXED_LINES["first"])
        await self.tick(sim, 3)
        self.assertEqual(len(session.generated), 1)
        self.send(sim, "present", episode="19-1")
        await self.tick(sim, 2)
        self.assertEqual(len(session.generated), 2)  # the same reply asked for again, once
        self.assertIs(interview._last_reply, reply)

    async def test_the_candidate_cut_mid_turn_is_asked_to_carry_on(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        session = sim.session
        session.emit("user_state_changed", SimpleNamespace(old_state="listening", new_state="speaking"))
        await self.settle()
        self.send(sim, "absent", episode="20-1")
        await asyncio.sleep(1.2)  # they never pause: at most 1.0 s (loop clock), then she cuts in
        await self.tick(sim, 1.0, step=0.25)  # ... and the engine's own 1 s (manual clock)
        self.assertIn(self.face_said(sim)[-1], FIXED_LINES["first"])
        session.emit("user_state_changed", SimpleNamespace(old_state="speaking", new_state="listening"))
        self.send(sim, "present", episode="20-1")
        await self.tick(sim, 3)
        lexy = [text for _at, who, text in sim.transcript if who == "Lexy"]
        self.assertEqual(lexy[-1], CARRY_ON_LINE)
        self.assertIn(lexy[-2], FIXED_LINES["ack"])

    async def test_face_back_while_she_speaks_cuts_nothing_and_the_past_line_waits(self) -> None:
        sim = await self.boot_face("on", session="queue")
        await self.in_icebreaker(sim)
        session, interview = sim.session, sim.interview
        line = "Before we move on, let me explain a little about the next stage of today's call."
        session.held.add(line)
        task = asyncio.ensure_future(
            interview._say_text(line, interruptible=False, marker="L-TEST-LINE", voice=INTERVIEWER)
        )
        await self.settle()
        self.send(sim, "absent", episode="21-1")
        await asyncio.sleep(0.3)
        self.send(sim, "present", episode="21-1")
        await asyncio.sleep(1.2)
        await self.settle()
        self.assertFalse(session.handles[-1].interrupted)
        self.assertEqual(self.face_said(sim), [])
        session.held.discard(line)
        session.release()
        await asyncio.wait_for(task, 5)
        await self.tick(sim, 1)
        said = self.face_said(sim)
        self.assertEqual(len(said), 1)
        self.assertIn(said[0], FIXED_LINES["past"])
        await self.tick(sim, 5)
        self.assertEqual(len(self.face_said(sim)), 1)  # no thank-you after a past line
        self.assertEqual(self.plays(sim).count(line), 1)
        self.assertEqual([row["kind"] for row in self.rows(sim)], ["face_past"])


class TestTheMockCall(FaceCase):
    async def test_the_learner_mid_line_stops_r_freezes_and_she_says_it_again_once(self) -> None:
        sim = await self.boot_face("on", session="queue")
        await self.in_icebreaker(sim)
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        await self.played_out(sim)
        session, interview = sim.session, sim.interview
        learner = "Honestly I'm not sure I have the time for a course like this right now."
        session.held.add(learner)
        task = asyncio.ensure_future(
            interview._say_text(learner, interruptible=True, marker="L-TEST-LEARNER", voice=LEARNER)
        )
        await self.settle()
        self.send(sim, "absent", episode="22-1")
        await asyncio.sleep(1.2)
        await self.settle()
        await self.played_out(sim)
        self.assertIs(interview.machine.phase, R1Phase.PAUSED_MEDIA)
        r_paused = interview.machine.roleplay_elapsed
        session.held.discard(learner)
        await self.tick(sim, 25, step=5)
        self.assertAlmostEqual(interview.machine.roleplay_elapsed, r_paused, delta=0.01)
        self.send(sim, "present", episode="22-1")
        await self.tick(sim, 3)
        await asyncio.wait_for(task, 5)
        self.assertIs(interview.machine.phase, R1Phase.ROLEPLAY)
        plays = self.plays(sim)
        ack_at = max(i for i, text in enumerate(plays) if text in FIXED_LINES["ack"])
        self.assertEqual(plays[ack_at + 1:], [learner])
        self.assertEqual(plays.count(learner), 2)
        voices = [who for _at, who, text in sim.transcript if text == learner]
        self.assertEqual(voices, ["Learner", "Learner"])  # said again in the learner's voice
        self.assertFalse([item for item in interview._history if item.get("text") in FACE_TEXTS])

    async def test_published_phase_is_paused_face_and_the_tile_keeps_the_mock_call(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        await self.played_out(sim)
        self.send(sim, "absent", episode="23-1")
        await self.tick(sim, 2)
        published = [item[1] for item in self.order
                     if isinstance(item, tuple) and len(item) == 2 and item[0] == "attributes"]
        phases = [attrs.get("phase") for attrs in published if "phase" in attrs]
        self.assertEqual(phases[-1], "paused_face")
        self.assertNotIn("paused_media", phases)


class TestOtherPhasesAndPauses(FaceCase):
    async def test_absent_during_the_opening_holds_then_asks_the_first_question(self) -> None:
        sim = await self.boot_face("on")
        self.assertIs(sim.interview.machine.phase, R1Phase.OPENING)
        self.send(sim, "absent", episode="40-1")
        await self.settle()
        await self.beat(sim, 12, "absent", episode="40-1")
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        said = self.face_said(sim)
        self.assertIn(said[0], FIXED_LINES["first"])
        self.assertIn(said[1], FIXED_LINES["repeat"])
        self.send(sim, "present", episode="40-1")
        await self.beat(sim, 3, "present", episode="40-1")
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        lexy = [text for _at, who, text in sim.transcript if who == "Lexy"]
        self.assertIn(lexy[-2], FIXED_LINES["ack"])
        self.assertTrue(lexy[-1].endswith("?"))
        self.assertEqual(sum(1 for text in lexy if text == lexy[-1]), 1)

    async def test_an_existing_camera_pause_is_never_talked_over_by_face_lines(self) -> None:
        sim = await self.boot_face("on", media="on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        before = len(sim.transcript)
        self.send(sim, "absent", episode="41-1")
        await self.beat(sim, 25, "absent", episode="41-1")
        self.assertEqual(self.face_said(sim), [])
        self.assertEqual(len(sim.transcript), before)
        self.assertEqual(sim.posts, [])

    async def test_the_camera_going_off_during_a_face_hold_takes_over(self) -> None:
        sim = await self.boot_face("on", media="on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="42-1")
        await self.beat(sim, 3, "absent", episode="42-1")
        self.assertTrue(sim.interview._face.holding)
        face_lines = len(self.face_said(sim))
        self.media(sim, cam="off")
        await self.beat(sim, 25, "absent", episode="42-1")
        self.assertFalse(sim.interview._face.holding)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertEqual(len(self.face_said(sim)), face_lines)  # no face repeat over the camera pause
        lexy = [text for _at, who, text in sim.transcript if who == "Lexy"]
        self.assertNotIn(lexy[-1], FACE_TEXTS)  # her last line is the camera line


# ======================================================================== never blocks


class TestNeverBlocks(FaceCase):
    async def test_an_interrupt_that_never_returns_is_bounded(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        sim.session.interrupt_delay = 60.0
        sim.interview._agent_state = "speaking"  # something plays: the cut must call interrupt
        self.send(sim, "absent", episode="24-1")
        loop = asyncio.get_running_loop()
        started = loop.time()
        await asyncio.sleep(1.0)
        sim.interview._agent_state = "listening"
        await self.until(lambda: bool(self.face_said(sim)), timeout=6.0)
        self.assertLess(loop.time() - started, 4.5)  # 1.0 s wait + 2.0 s interrupt bound + slack

    async def test_a_pool_that_hangs_gives_a_fixed_line_in_time(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)

        class Hanging(r1_face_lines.FaceLinePool):
            async def next(self, kind: str, episode_id: str) -> Any:  # type: ignore[override]
                await asyncio.Event().wait()

        pool = Hanging.__new__(Hanging)
        setattr(sim.interview, r1_face_lines.FACE_POOL_ATTR, pool)
        loop = asyncio.get_running_loop()
        started = loop.time()
        self.send(sim, "absent", episode="25-1")
        await self.until(lambda: bool(self.face_said(sim)), timeout=3.0)
        self.assertLess(loop.time() - started, 1.0)  # the first line waits 0.25 s for the pool
        self.assertIn(self.face_said(sim)[0], FIXED_LINES["first"])
        await self.played_out(sim)
        await self.settle()
        self.assertEqual(self.rows(sim)[0]["source"], "fixed")
        delattr(sim.interview, r1_face_lines.FACE_POOL_ATTR)

    async def test_a_face_line_whose_playout_never_ends_is_bounded(self) -> None:
        sim = await self.boot_face("on", session="queue")
        await self.in_icebreaker(sim)
        for text in FIXED_LINES["first"]:
            sim.session.held.add(text)
        with mock.patch.object(r1_face_episode, "FACE_LINE_PLAYOUT_SECONDS", 0.3), capture_r1_logs() as logs:
            self.send(sim, "absent", episode="26-1")
            await asyncio.sleep(0.8)
            await self.settle()
        self.assertIn("r1_playout_timeout", error_types(logs))
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertFalse(sim.task.done())

    async def test_a_departure_during_the_hold_ends_the_hold_and_nothing_more_is_said(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="27-1")
        await self.tick(sim, 3)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertTrue(sim.interview._face.holding)
        said = len(self.face_said(sim))
        sim.ctx.room.remote_participants.pop(sim.bridge.identity, None)
        sim.ctx.room.emit("participant_disconnected", sim.bridge)
        await self.tick(sim, 60, step=2)
        self.assertFalse(sim.interview._face.holding)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_DISCONNECTED)
        self.assertEqual(len(self.face_said(sim)), said)  # nothing said into an empty room
        self.assertFalse(sim.task.done())
        self.assertEqual(sim.early_ends, [])

    async def test_a_close_during_a_hold_leaves_no_task_behind_and_raises_nothing(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="29-1")
        await self.tick(sim, 3)
        self.assertTrue(sim.interview._face.holding)
        hang = asyncio.Event()

        async def hanging(body: Any) -> tuple[int, str]:
            await hang.wait()
            return 200, "ok"

        sim.interview._face_poster = hanging
        await self.beat(sim, 11, "absent", episode="29-1")  # one repeat, its post hanging
        with capture_r1_logs() as logs:
            sim.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait_for(sim.task, 10)
            await self.settle()
        face = sim.interview._face
        self.assertTrue(face.hold_done.is_set())
        self.assertIsNone(face.tick_task)
        self.assertIn("r1_face_summary", error_types(logs))
        self.assertFalse([t for t in error_types(logs) if t in ("r1_face_hold_failed", "r1_face_failed")])
        driver_tasks = [t for t in asyncio.all_tasks()
                        if "_face_hold" in repr(t.get_coro()) or "_face_tick_loop" in repr(t.get_coro())]
        self.assertEqual(driver_tasks, [])
        hang.set()
        await self.settle()
        self.assertFalse([p for p in face.posts if not p.done()])

    async def test_the_residency_deadline_ends_a_hold_that_never_ends_and_the_session_closes(self) -> None:
        # A face that never comes back holds forever (R1_LEXY_FACE_END_SECONDS is 0 by default);
        # the interview's own residency cap (loop clock) still ends it and writes its terminal row.
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="30-1")
        await self.beat(sim, 25, "absent", episode="30-1")
        self.assertTrue(sim.interview._face.holding)
        said = len(self.face_said(sim))
        sim.interview._on_residency_deadline()
        await self.until(lambda: sim.task.done(), timeout=10.0)
        self.assertIsNone(sim.task.exception())
        self.assertFalse(sim.interview._face.holding)
        self.assertEqual(len(self.face_said(sim)), said)
        self.assertTrue(self.writer.terminals)
        self.assertEqual(self.writer.terminals[-1][0], "residency_timeout")

    async def test_a_packet_path_failure_is_contained(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "present")
        await self.settle()
        with mock.patch.object(r1_face_episode.PacketStats, "note", side_effect=RuntimeError("boom")), \
                capture_r1_logs() as logs:
            self.send(sim, "absent", episode="28-1")
            await self.tick(sim, 2)
        self.assertIn("r1_face_packet_failed", error_types(logs))
        self.assertFalse(sim.task.done())
        self.assertEqual(sim.early_ends, [])


# ======================================================================== the line pool in the session


class TestPoolInTheSession(FaceCase):
    async def test_warming_never_delays_the_opening_or_the_first_question(self) -> None:
        async def boot(pool: bool) -> list[tuple[float, str, str]]:
            calls: list[Any] = []

            async def hanging(messages: Any) -> tuple[str, int]:
                calls.append(messages)
                await asyncio.Event().wait()
                return "", 0

            with mock.patch.object(r1_face_lines, "_session_runner", lambda _s: hanging):
                sim = await self.boot_face("on", pool=pool)
                self.send(sim, "present")  # the sight feature becomes active at once
                await self.in_icebreaker(sim)
            transcript = list(sim.transcript)
            if pool:
                self.assertIsNotNone(r1_face_lines.face_pool_of(sim.interview))
            await self.stop(sim)
            return transcript

        without = await boot(False)
        with_pool = await boot(True)
        self.assertEqual(with_pool, without)


# The tests the tester left out of 4379bb2f (they exposed D1, D2, D3 and D5), added unchanged.
class TestLeftOutDefects(FaceCase):
    async def test_an_exception_in_the_episode_ends_the_episode_not_the_interview(self) -> None:
        # Spec: "an exception anywhere in the episode ends the episode and the interview continues";
        # brief invariant 6: "No face path ends the interview while R1_LEXY_FACE_END_SECONDS is 0".
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        with mock.patch.object(type(sim.interview), "_face_line_text", side_effect=RuntimeError("boom")):
            self.send(sim, "absent", episode="50-1")
            await self.beat(sim, 3, "absent", episode="50-1")
        await self.settle()
        self.assertEqual(sim.early_ends, [])  # actual: ['provider_error']
        self.assertFalse(sim.task.done())  # actual: done, terminal ('provider_error', activated)
        self.send(sim, "present", episode="50-1")
        await self.beat(sim, 3, "present", episode="50-1")
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_a_failure_in_the_attention_check_refresh_is_contained_too(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "present")
        await self.settle()
        with mock.patch.object(type(sim.interview), "_face_observe", side_effect=RuntimeError("boom")):
            self.send(sim, "absent", episode="51-1")  # the packet path catches it ...
            await self.tick(sim, 2)  # ... the driver's _face_refresh does not
        self.assertEqual(sim.early_ends, [])  # actual: ['provider_error']
        self.assertFalse(sim.task.done())

    async def test_no_fixed_line_is_said_twice_back_to_back_across_episodes(self) -> None:
        # Pool off: episode 1 uses repeat [0],[1],[2] then the fallback counter (fixed_turns, kept
        # ACROSS episodes) gives [0],[1]; episode 2 uses [0],[1],[2] then the counter gives [2].
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="52-1")
        await self.beat(sim, 58, "absent", episode="52-1")
        self.send(sim, "present", episode="52-1")
        await self.beat(sim, 8, "present", episode="52-1")
        self.send(sim, "absent", episode="52-2")
        await self.beat(sim, 48, "absent", episode="52-2")
        said = self.face_said(sim)
        self.assertGreaterEqual(len(said), 11)
        for previous, line in zip(said, said[1:]):
            self.assertNotEqual(previous, line)  # actual: repeat[2] at 98.5 s and again at 108.5 s

    async def test_after_a_camera_takeover_nothing_else_is_replayed(self) -> None:
        # Brief 4.6: "the face hold releases and the media hold takes over. After it, nothing else
        # is replayed".  Actual: the camera pause re-asks the question, then the face episode
        # (still open) says its thank-you and re-asks the same question a second time.
        sim = await self.boot_face("on", media="on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        question = [text for _at, who, text in sim.transcript if who == "Lexy"][-1]
        self.send(sim, "absent", episode="53-1")
        await self.beat(sim, 3, "absent", episode="53-1")
        self.media(sim, cam="off")
        await self.beat(sim, 12, "absent", episode="53-1")
        mark = len(sim.transcript)
        self.media(sim, cam="on")
        self.send(sim, "present", episode="53-1")
        await self.beat(sim, 4, "present", episode="53-1")
        after = [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]
        asked = [text for text in after if text.endswith("?") and text in question]
        self.assertEqual(len(asked), 1, after)  # actual: 2 (camera resume + face ack resume)
        self.assertFalse([text for text in after if text in FIXED_LINES["ack"]], after)


if __name__ == "__main__":
    unittest.main()
