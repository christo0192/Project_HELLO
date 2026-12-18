"""Smoke tests for Lexy's face episode (``r1_face_episode``): switched off it does nothing, ``log``
only logs, and ``on`` speaks, holds, records and picks up where she was.

The real ``R1Interview.run`` over the session fakes of ``test_r1_core`` and the Meet harness of
``test_r1_meet_media`` (a manual clock, no model, no network; the utterance route is a fake).  The
full contract tests are written separately from ``C:/tmp/lexy-vision/briefs/speaks-for-tester.md``.
"""
from __future__ import annotations

import asyncio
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

from r1_face_episode import CARRY_ON_LINE, SETTLE_LINE  # noqa: E402
from r1_face_lines import FIXED_LINES  # noqa: E402
from r1_phases import R1Phase  # noqa: E402
from r1_tts import INTERVIEWER, LEARNER  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    setUpModule,  # noqa: F401 - the structured logger stays quiet in this module too
    tearDownModule,  # noqa: F401
    capture_r1_logs,
    error_types,
)
from tests.test_r1_face_session_independent import FaceCase  # noqa: E402
from tests.test_r1_lexy_sight import packet  # noqa: E402
from tests.test_r1_meet_media import MediaSim  # noqa: E402

FACE_LINES = {text for texts in FIXED_LINES.values() for text in texts}


class FaceSim(MediaSim):
    async def boot_face(self, face: str | None, **kwargs: Any) -> SimpleNamespace:
        env = {"R1_LEXY_SIGHT": "on"}
        if face is not None:
            env["R1_LEXY_FACE_EVERY_TIME"] = face
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        if face is None:
            os.environ.pop("R1_LEXY_FACE_EVERY_TIME", None)
        os.environ.pop("R1_LEXY_FACE_POOL", None)
        sim = await self.boot("off", **kwargs)  # the camera-and-microphone pause is off
        sim.posts = []
        sim.seq = 0

        async def poster(body: Any) -> tuple[int, str]:
            sim.posts.append(body)
            return 200, "ok"

        if sim.interview._face_switch != "off":
            sim.interview._face_poster = poster
        return sim

    def send(self, sim: SimpleNamespace, face: str, **extra: Any) -> None:
        sim.seq += 1
        data = packet(face, seq=sim.seq, **extra)
        sim.ctx.room.emit("data_received", SimpleNamespace(topic="r1presence", participant=None, data=data))

    def face_said(self, sim: SimpleNamespace) -> list[str]:
        return [text for _at, who, text in sim.transcript if who == "Lexy" and text in FACE_LINES]

    def rows(self, sim: SimpleNamespace) -> list[dict]:
        return [row for body in sim.posts for row in body["rows"]]


class TestSwitchedOff(FaceSim):
    async def test_off_builds_nothing_and_says_nothing(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_face(None)
            await self.in_icebreaker(sim)
            self.send(sim, "absent", face_mode="say", episode="1-1")
            await self.tick(sim, 15)
        self.assertIsNone(sim.interview._face)
        self.assertEqual(self.face_said(sim), [])
        self.assertFalse([kind for kind in error_types(logs) if kind.startswith("r1_face")])

    async def test_on_without_face_mode_in_the_packet_builds_nothing(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent")
        await self.tick(sim, 15)
        self.assertIsNone(sim.interview._face)
        self.assertEqual(self.face_said(sim), [])


class TestLogOnly(FaceSim):
    async def test_log_logs_when_she_would_speak_and_never_speaks(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_face("log")
            await self.in_icebreaker(sim)
            before = len(sim.transcript)
            self.send(sim, "absent", face_mode="say", episode="1-1")
            await self.settle()
        self.assertEqual(sim.interview._face.mode, "log")
        self.assertIn("r1_face_would_speak", error_types(logs))
        self.assertEqual(len(sim.transcript), before)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)


class TestSheSpeaks(FaceSim):
    async def test_first_line_repeat_held_turn_thanks_then_her_question_again(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_face("on")
            await self.in_icebreaker(sim)
            question = [text for _at, who, text in sim.transcript if who == "Lexy"][-1]
            self.send(sim, "absent", face_mode="say", episode="1-1")
            await self.settle()
            await self.played_out(sim)
            said = self.face_said(sim)
            self.assertEqual(len(said), 1)
            self.assertIn(said[0], FIXED_LINES["first"])
            self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)

            # What the candidate says out of view is held: no reply, recorded as held.
            replies = len(sim.session.generated)
            await self.speak(sim, "Sorry, one second, I'm fixing my laptop.")
            self.assertEqual(len(sim.session.generated), replies)

            await self.tick(sim, 12)
            said = self.face_said(sim)
            self.assertEqual(len(said), 2)
            self.assertIn(said[1], FIXED_LINES["repeat"])

            self.send(sim, "present", face_mode="say", episode="1-1")
            await self.tick(sim, 2)
            said = self.face_said(sim)
            self.assertIn(said[-1], FIXED_LINES["ack"])
            await self.played_out(sim)
            self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
            lexy = [text for _at, who, text in sim.transcript if who == "Lexy"]
            self.assertTrue(lexy[-1].endswith("?"))
            self.assertIn(lexy[-1], question)  # her last question, asked again
            await asyncio.sleep(0)
        kinds = [row["kind"] for row in self.rows(sim)]
        self.assertEqual(kinds, ["face_first", "candidate_held", "face_repeat", "face_ack"])
        indexes = [row["transcript_turn_index"] for row in self.rows(sim)]
        self.assertEqual(len(set(indexes)), len(indexes))  # each line its own transcript row
        for row in self.rows(sim):
            self.assertEqual(row["episode_id"], "1-1")
            self.assertIsNone(row["flag_id"])
            if row["speaker"] == "bot":
                self.assertEqual(row["source"], "fixed")
                self.assertIn("interrupted", row)
        self.assertEqual(sim.interview._face_facts(), {"integrity_utterances": 4})
        published = [
            item[1].get("phase") for item in self.order
            if isinstance(item, tuple) and len(item) == 2 and item[0] == "attributes"
        ]
        self.assertIn("paused_face", published)
        self.assertIn("r1_face_turn_held", error_types(logs))
        # her face lines never reach a model's context
        self.assertFalse([item for item in sim.interview._history if item.get("text") in FACE_LINES])

    async def test_back_before_she_spoke_gets_the_past_tense_line(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        sim.session.agent_state_hold = True
        sim.interview._agent_state = "speaking"  # she is mid-line: the episode waits for a pause
        self.send(sim, "absent", face_mode="say", episode="2-1")
        self.send(sim, "present", face_mode="say", episode="2-1")
        sim.interview._agent_state = "listening"
        sim.interview._wake()
        await self.tick(sim, 1)
        said = self.face_said(sim)
        self.assertEqual(len(said), 1)
        self.assertIn(said[0], FIXED_LINES["past"])
        await self.played_out(sim)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertEqual([row["kind"] for row in self.rows(sim)], ["face_past"])


class TestOffTheDriverTask(FaceSim):
    async def test_a_line_on_another_task_is_cut_then_said_again_after_the_hold(self) -> None:
        sim = await self.boot_face("on", timed=True)
        await self.in_icebreaker(sim)
        session = sim.session

        def cut() -> None:
            speech = session.current_speech
            if speech is not None:
                speech.interrupt(force=True)
            session.release()

        session.interrupt_hook = cut
        line = "Let me tell you a little about how the next part works before we start."
        session.manual = True
        aside = asyncio.ensure_future(
            sim.interview._say_text(line, interruptible=False, marker="L-TEST-ASIDE", voice=INTERVIEWER)
        )
        await self.settle()
        self.send(sim, "absent", face_mode="say", episode="3-1")
        await asyncio.sleep(1.3)  # she waits up to 1.0 s (real time) for a pause, then cuts in
        await self.settle()
        await self.played_out(sim)
        self.send(sim, "present", face_mode="say", episode="3-1")
        await self.tick(sim, 2)
        await asyncio.wait_for(aside, 10)
        lexy = [text for _at, who, text in sim.transcript if who == "Lexy"]
        first = next(i for i, text in enumerate(lexy) if text in FIXED_LINES["first"])
        self.assertEqual(lexy[first - 1], line)  # cut ...
        self.assertEqual(lexy[-1], line)  # ... and said whole again after the thank-you
        self.assertIn(lexy[-2], FIXED_LINES["ack"])
        self.assertNotIn(CARRY_ON_LINE, lexy)


class TestTheMockCall(FaceSim):
    async def test_she_steps_out_r_stops_then_the_learner_says_her_last_line_again(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        await self.played_out(sim)
        learner = "Yes, I did fill in that form. So what is the course actually about?"
        sim.interview._history.append({"seq": 999, "role": "bot", "text": learner, "phase": "roleplay", "voice": LEARNER})
        sim.transcript.append((round(sim.clock.value, 1), "Learner", learner))
        await self.tick(sim, 5)
        self.send(sim, "absent", face_mode="say", episode="4-1")
        await self.settle()
        await self.played_out(sim)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertEqual(sim.transcript[-1][1], "Lexy")  # out of the learner's role
        r_paused = sim.interview.machine.roleplay_elapsed
        await self.tick(sim, 25, step=5)
        self.assertAlmostEqual(sim.interview.machine.roleplay_elapsed, r_paused, delta=0.01)
        self.send(sim, "present", face_mode="say", episode="4-1")
        await self.tick(sim, 2)
        await self.played_out(sim)
        self.assertIs(sim.interview.machine.phase, R1Phase.ROLEPLAY)
        self.assertIn(sim.transcript[-2][2], FIXED_LINES["ack"])
        self.assertEqual(sim.transcript[-1][1:], ("Learner", learner))


class TestNothingHoldsForEver(FaceCase):
    """Review of #649, B2: a stalled video inside an episode, and the hold's backstop."""

    def lines(self, sim: Any) -> int:
        return len([t for t in sim.transcript if t[1] in ("Lexy", "Learner")])

    async def test_a_stall_for_five_minutes_settles_and_she_answers_the_candidate(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        self.send(sim, "absent", episode="70-1")
        await self.tick(sim, 2)
        self.send(sim, "unknown", video="stalled", why="stalled", episode="70-1")
        before = None
        for i in range(60):  # 300 s of watcher heartbeats saying stalled (probe_stalled.py)
            await self.tick(sim, 5)
            self.send(sim, "unknown", video="stalled", why="stalled", episode="70-1")
            if i == 10:
                before = self.lines(sim)
                await self.speak(sim, "Hello? Can you hear me? Is everything okay?")
                await self.tick(sim, 5)
        said = self.face_said(sim)
        self.assertEqual(said.count(SETTLE_LINE), 1)
        self.assertEqual(len([line for line in said if line in FIXED_LINES["stalled"]]), 1)
        self.assertGreater(self.lines(sim) - before, 0)  # she answered him
        self.assertIsNot(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)  # it carried on
        self.assertEqual(sim.early_ends, [])
        self.assertFalse(sim.task.done())

    async def test_a_hold_with_no_line_for_35_s_is_released_and_the_interview_goes_on(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_face("on")
            await self.in_icebreaker(sim)
            self.send(sim, "absent", episode="71-1")
            await self.beat(sim, 3, "absent", episode="71-1")
            self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
            engine = type(sim.interview._face.engine)
            with mock.patch.object(engine, "step", return_value=None), \
                    mock.patch.object(engine, "wake_in", return_value=None):
                await self.beat(sim, 40, "absent", episode="71-1")
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        stuck = [line for line in logs if line.get("error_type") == "r1_face_failed"]
        self.assertEqual([line.get("error_category") for line in stuck], ["FaceHoldStuck"])
        self.assertEqual(sim.early_ends, [])
        self.assertFalse(sim.task.done())


class TestNoTimedEndingYet(FaceCase):
    """Review of #649, M4: R1_LEXY_FACE_END_SECONDS is read as 0, with one alert line."""

    async def test_a_set_value_is_ignored_and_reported_once(self) -> None:
        patcher = mock.patch.dict(os.environ, {"R1_LEXY_FACE_END_SECONDS": "5"})
        patcher.start()
        self.addCleanup(patcher.stop)
        with capture_r1_logs() as logs:
            sim = await self.boot_face("on")
            await self.in_icebreaker(sim)
            self.send(sim, "absent", episode="74-1")
            await self.beat(sim, 60, "absent", episode="74-1")
        self.assertEqual(sim.interview._face_end_s, 0.0)
        self.assertEqual(error_types(logs).count("r1_lexy_face_end_seconds_ignored"), 1)
        self.assertEqual(sim.early_ends, [])
        self.assertFalse(sim.task.done())
        self.assertIsNone(sim.interview._face_ended)


class TestTheExitWaitsForFacePosts(FaceCase):
    """Review of #649, S1: a row still in flight at the exit is in the count it lands in time."""

    async def test_a_post_in_flight_at_the_exit_is_counted(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        posted: list[dict] = []

        async def admin_log(event_type: str, **row: Any) -> None:
            posted.append({"event_type": event_type, **row})

        sim.interview.writer.admin_log = admin_log
        gate = asyncio.Event()

        async def slow_route(body: Any) -> tuple[int, str]:
            sim.posts.append(body)
            await gate.wait()
            return 200, "ok"

        sim.interview._face_poster = slow_route
        self.send(sim, "absent", episode="72-1")
        await self.beat(sim, 3, "absent", episode="72-1")
        self.assertTrue(sim.interview._face.posts)  # her first line's row is still in flight
        self.assertEqual(sim.interview._face_facts(), {"integrity_utterances": 0})
        asyncio.get_running_loop().call_later(0.2, gate.set)  # it lands well inside the bound
        await self.stop(sim)
        facts = [event["payload"] for event in posted if event["event_type"] == "session_facts"]
        self.assertEqual(facts, [{"integrity_utterances": len(self.rows(sim))}])
        self.assertGreater(len(self.rows(sim)), 0)

    async def test_the_full_facts_row_reads_the_count_after_the_posts_settle(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        gate = asyncio.Event()

        async def slow_route(body: Any) -> tuple[int, str]:
            sim.posts.append(body)
            await gate.wait()
            return 200, "ok"

        sim.interview._face_poster = slow_route
        self.send(sim, "absent", episode="73-1")
        await self.beat(sim, 3, "absent", episode="73-1")
        events = [{"event_type": "session_facts", "turn_index": None, "family_id": None,
                   "payload": {"roleplay_seconds": 1.0, **sim.interview._face_facts()}}]
        self.assertEqual(events[0]["payload"]["integrity_utterances"], 0)
        posted: list[dict] = []

        async def admin_log(event_type: str, **row: Any) -> None:
            posted.append(row["payload"])

        asyncio.get_running_loop().call_later(0.2, gate.set)
        await sim.interview._post_fidelity_counted(admin_log, events)
        self.assertEqual(posted, [{"roleplay_seconds": 1.0, "integrity_utterances": len(self.rows(sim))}])
        self.assertGreater(len(self.rows(sim)), 0)
        await self.stop(sim)


class TestFollowUp20261217(FaceCase):
    async def test_only_rows_the_route_stored_are_counted(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        answers = iter([(503, "status"), (200, "ok"), (400, "status")])

        async def poster(body: Any) -> tuple[int, str]:
            return next(answers, (200, "ok"))

        sim.interview._face_poster = poster
        sim.interview._face_retry_delays = (0.0,)
        row = {"speaker": "bot", "transcript_turn_index": 3}
        await sim.interview._face_deliver({"session_id": "s", "rows": [row]})  # 503, then 200
        await sim.interview._face_deliver({"session_id": "s", "rows": [dict(row, transcript_turn_index=4)]})
        self.assertEqual(sim.interview._face_facts(), {"integrity_utterances": 1})  # 400: not stored

    """The coordinator's rulings on the independent tests (D1-D5, pool timeout, the count)."""

    async def test_three_failures_switch_the_face_off_and_the_interview_goes_on(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_face("on")
            await self.in_icebreaker(sim)
            with mock.patch.object(type(sim.interview), "_face_line_text", side_effect=RuntimeError("boom")):
                for number in (1, 2, 3):
                    self.send(sim, "absent", episode=f"60-{number}")
                    await self.beat(sim, 3, "absent", episode=f"60-{number}")
                    self.send(sim, "present", episode=f"60-{number}")
                    await self.beat(sim, 3, "present", episode=f"60-{number}")
                self.send(sim, "absent", episode="60-4")
                await self.beat(sim, 5, "absent", episode="60-4")
        self.assertEqual(sim.early_ends, [])
        self.assertFalse(sim.task.done())
        self.assertEqual(sim.interview._face_failures, 3)
        self.assertEqual(sim.interview._face.mode, "off")
        self.assertEqual(sim.interview._face_switch, "off")
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertEqual(self.face_said(sim), [])
        failed = [line for line in logs if line.get("error_type") == "r1_face_failed"]
        self.assertEqual(len(failed), 3)
        for line in failed:  # the error's type only, never its message
            self.assertEqual(line.get("error_category"), "RuntimeError")
            self.assertNotIn("boom", repr(line))
        self.assertIn("r1_face_off", error_types(logs))

    async def test_camera_back_while_the_face_is_away_the_face_line_comes_not_a_second_question(self) -> None:
        sim = await self.boot_face("on", media="on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        question = [text for _at, who, text in sim.transcript if who == "Lexy"][-1]
        self.send(sim, "absent", episode="61-1")
        await self.beat(sim, 3, "absent", episode="61-1")
        self.media(sim, cam="off")
        await self.beat(sim, 12, "absent", episode="61-1")
        mark = len(sim.transcript)
        self.media(sim, cam="on")
        await self.beat(sim, 6, "absent", episode="61-2")
        self.send(sim, "present", episode="61-2")
        await self.beat(sim, 4, "present", episode="61-2")
        await self.played_out(sim)
        after = [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]
        asks = [i for i, text in enumerate(after) if text.endswith("?") and text in question]
        self.assertEqual(len(asks), 1, after)
        faces = [i for i, text in enumerate(after) if text in FIXED_LINES["first"] + FIXED_LINES["repeat"]]
        self.assertTrue(faces and faces[0] < asks[0], after)  # the face line first, the question once
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_a_slow_pool_line_is_not_said_and_is_given_back(self) -> None:
        import r1_face_lines

        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        pool = r1_face_lines.FaceLinePool(runner=None, first_name="Asha", log=lambda *a, **k: None)
        late = r1_face_lines.FaceLine("first", "Could you shift back into the camera's frame, please?",
                                      r1_face_lines.SOURCE_GENERATED, False)
        given_back: list[str] = []

        async def slow(kind: str, episode_id: str) -> Any:
            await asyncio.sleep(0.6)
            return late

        pool.next = slow  # type: ignore[method-assign]
        pool.give_back = lambda line, episode_id: given_back.append(line.text)  # type: ignore[method-assign]
        setattr(sim.interview, r1_face_lines.FACE_POOL_ATTR, pool)
        self.send(sim, "absent", episode="62-1")
        await self.settle()
        await asyncio.sleep(0.8)
        await self.settle()
        self.assertEqual(self.face_said(sim)[:1], [FIXED_LINES["first"][0]])
        self.assertNotIn(late.text, [text for _at, _who, text in sim.transcript])
        self.assertEqual(given_back, [late.text])

    async def test_the_count_is_zero_when_it_could_post_and_left_out_when_it_could_not(self) -> None:
        sim = await self.boot_face("off")
        await self.in_icebreaker(sim)
        self.assertEqual(sim.interview._face_facts(), {"integrity_utterances": 0})
        # a later bundle posts with the face mode off; a retry of the same row counts once
        rows = [{"speaker": "bot", "transcript_turn_index": 7}, {"speaker": "candidate",
                                                                "transcript_turn_index": 8}]
        sim.interview._note_integrity_stored(rows)
        sim.interview._note_integrity_stored(rows[:1])
        self.assertEqual(sim.interview._face_facts(), {"integrity_utterances": 2})
        plain = await self.boot_face("off", sight="off")
        self.assertEqual(plain.interview._face_facts(), {})

    async def test_rows_posted_before_the_mock_call_get_a_count_only_facts_row(self) -> None:
        sim = await self.boot_face("on")
        await self.in_icebreaker(sim)
        posted: list[dict] = []

        async def admin_log(event_type: str, **row: Any) -> None:
            posted.append({"event_type": event_type, **row})

        sim.interview.writer.admin_log = admin_log
        self.send(sim, "absent", episode="63-1")
        await self.beat(sim, 3, "absent", episode="63-1")
        self.send(sim, "present", episode="63-1")
        await self.beat(sim, 3, "present", episode="63-1")
        await self.played_out(sim)
        rows = len(self.rows(sim))
        self.assertGreater(rows, 0)
        self.assertFalse(sim.interview.machine.roleplay_entered)
        sim.interview._queue_utterance_count()
        await self.settle()
        facts = [event for event in posted if event["event_type"] == "session_facts"]
        self.assertEqual([event["payload"] for event in facts], [{"integrity_utterances": rows}])


if __name__ == "__main__":
    unittest.main()
