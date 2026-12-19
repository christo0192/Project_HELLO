"""Independent session tests of design v2 packet A2: Lexy's identity episodes in a running interview.

Written from the design (``design-v2.md``: section 0, rules V1-V12, the A2 test list), not from the
builder's code or claims.  The real ``R1Interview.run`` runs on the fakes of ``test_r1_core`` and
the Meet harness of ``test_r1_meet_media`` (through ``test_r1_face_session_independent.FaceCase``):
a manual clock, presence packets on ``r1presence`` carrying the relayed ``identity`` object, and an
in-memory utterance poster.  No LiveKit SDK, no network, no audio.
"""
from __future__ import annotations

import asyncio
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

import r1_identity_episode  # noqa: E402
import r1_session  # noqa: E402
import r1_script  # noqa: E402
from r1_face_lines import FIXED_LINES  # noqa: E402
from r1_lexy_sight import TRUTH  # noqa: E402
from r1_phases import R1Phase  # noqa: E402
from r1_tts import INTERVIEWER, LEARNER  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    capture_r1_logs,
    error_types,
    setUpModule,  # noqa: F401 - the structured logger stays quiet in this module too
    tearDownModule,  # noqa: F401
)
from tests.test_r1_face_session_independent import FaceCase  # noqa: E402
from tests.test_r1_identity_a2_opening import ClockedLoop  # noqa: E402

IDENT_TEXTS = {
    text for kinds in r1_script.IDENTITY_LINES.values() for texts in kinds.values() for text in texts
} | set(r1_script.IDENTITY_ACK_LINES)
FRAME_OPEN = tuple(r1_script.IDENTITY_FRAME_OPEN)


def ident(face: str = "ok", voice: str = "ok", lips: str = "ok", *, fe: int = 0, ve: int = 0, le: int = 0,
          vn: int = 0, ln: int = 0, mode: str = "say", modes: dict | None = None) -> dict[str, Any]:
    return {
        "v": 1, "face": face, "voice": voice, "lips": lips, "tmpl": "locked",
        "fe": fe, "ve": ve, "le": le, "vn": vn, "ln": ln,
        "modes": modes or {"face": mode, "voice": mode, "lips": mode},
    }


def is_ident(text: str) -> bool:
    return text in IDENT_TEXTS or any(text.startswith(opener) for opener in FRAME_OPEN)


class IdentCase(ClockedLoop, FaceCase):
    """Loop time follows the manual clock (``ClockedLoop``): the 1.0 s cut wait, the 1.0 s hold
    poll and the opening's waits run on ticks; no test waits on a short span of wall time."""

    async def asyncSetUp(self) -> None:
        await super().asyncSetUp()
        self.install_clocked_loop()

    async def boot_ident(self, speak: str | None = "on", *, face: str | None = None, sight: str = "on",
                         session: str = "timed", extra_env: dict | None = None, **kwargs: Any) -> SimpleNamespace:
        env = dict(extra_env or {})
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ("R1_LEXY_IDENTITY_SPEAK", "R1_LEXY_READ_ALOUD", "R1_LEXY_SMALL_TALK"):
            if name not in env:
                os.environ.pop(name, None)
        if speak is not None:
            os.environ["R1_LEXY_IDENTITY_SPEAK"] = speak
        sim = await self.boot_face(face, session=session, sight=sight, **kwargs)

        async def poster(body: Any) -> tuple[int, str]:
            sim.poster_calls += 1
            sim.posts.append(body)
            return 200, "ok"

        sim.interview._face_poster = poster  # every utterance row, face or identity
        return sim

    def ipacket(self, sim: SimpleNamespace, face_word: str = "present", **ident_kwargs: Any) -> None:
        """One presence packet with the relayed identity (no face_mode: the face switch is its own)."""
        mode = ident_kwargs.pop("face_mode", None)
        self.send(sim, face_word, mode=mode, identity=ident(**ident_kwargs))

    async def ibeat(self, sim: SimpleNamespace, seconds: float, face_word: str = "present", *,
                    step: float = 0.5, every: float = 4.0, **ident_kwargs: Any) -> None:
        since = 0.0
        remaining = seconds
        while remaining > 1e-9:
            dt = min(step, remaining)
            await self.tick(sim, dt, step=dt)
            remaining -= dt
            since += dt
            if since >= every - 1e-9:
                since = 0.0
                self.ipacket(sim, face_word, **dict(ident_kwargs))

    def ident_said(self, sim: SimpleNamespace) -> list[str]:
        return [text for _at, who, text in sim.transcript if who == "Lexy" and is_ident(text)]

    def ident_timed(self, sim: SimpleNamespace) -> list[tuple[float, str]]:
        return [(at, text) for at, who, text in sim.transcript if who == "Lexy" and is_ident(text)]

    def ident_rows(self, sim: SimpleNamespace) -> list[dict]:
        return [row for row in self.rows(sim) if str(row.get("episode_id", "")).startswith("id-")]

    async def candidate(self, sim: SimpleNamespace, text: str) -> bool:
        """The candidate says something; True when the turn was answered (handled as a normal turn
        and kept as context), False when it was held (StopResponse, not in the history)."""
        sim.transcript.append((round(sim.clock.value, 1), "Candidate", text))
        sim.session.emit("user_input_transcribed", SimpleNamespace(is_final=True, transcript=text))
        await self.settle()
        try:
            await sim.session.agent.on_user_turn_completed(
                None, SimpleNamespace(text_content=text, id=f"msg_ident_{len(sim.transcript)}")
            )
            stopped = False
        except r1_session.StopResponse:
            stopped = True
        await self.settle()
        await self.played_out(sim)
        return not stopped and any(item.get("text") == text for item in sim.interview._history)


# ======================================================================== switched off (byte for byte)


class TestOffIsToday(IdentCase):
    async def _scripted_run(self, speak: str | None, with_identity: bool) -> tuple[list, list, list]:
        sim = await self.boot_ident(speak)
        await self.in_icebreaker(sim)
        for n in range(10):
            if with_identity:
                self.ipacket(sim, face="mismatch", voice="mismatch", lips="still", fe=1, ve=1, le=1,
                             vn=n * 3, ln=n * 3)
            else:
                self.send(sim, "present", mode=None)
            await self.tick(sim, 4)
        await self.candidate(sim, "I have worked in retail for three years and I enjoy talking to people.")
        await self.tick(sim, 5)
        phases = [item[1].get("phase") for item in self.order
                  if isinstance(item, tuple) and len(item) == 2 and item[0] == "attributes"
                  and "phase" in item[1]]
        transcript = [(who, text) for _at, who, text in sim.transcript]
        await self.stop(sim)
        return transcript, list(sim.posts), phases

    async def test_unset_off_and_an_invalid_word_say_and_store_exactly_what_today_does(self) -> None:
        baseline, base_posts, base_phases = await self._scripted_run(None, with_identity=False)
        self.assertEqual(base_posts, [])
        for speak in (None, "off", "maybe", "1", "staff"):
            with self.subTest(speak=speak):
                self.order.clear()
                with capture_r1_logs() as logs:
                    transcript, posts, phases = await self._scripted_run(speak, with_identity=True)
                self.assertEqual(transcript, baseline)
                self.assertEqual(posts, [])
                self.assertNotIn("paused_face", phases)
                types = [t for t in error_types(logs) if t.startswith("r1_identity")]
                if speak in (None, "off"):
                    self.assertEqual(types, [])
                else:
                    self.assertEqual(types, ["r1_identity_switch_invalid"])  # one alert per read

    async def test_switched_off_builds_no_runtime_and_the_camera_answer_is_today_s(self) -> None:
        sim = await self.boot_ident("off")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.tick(sim, 3)
        self.assertIsNone(sim.interview._ident)
        state = sim.interview._sight_camera_turn("Can you see me?")
        self.assertIsNotNone(state)
        self.assertEqual(state.key, "present")

    async def test_switch_on_but_sight_off_does_nothing(self) -> None:
        sim = await self.boot_ident("on", sight="off")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.tick(sim, 10)
        self.assertIsNone(sim.interview._ident)
        self.assertEqual(self.ident_said(sim), [])

    async def test_switch_on_without_identity_in_any_packet_is_silent(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        for _ in range(8):
            self.send(sim, "present", mode=None)
            await self.tick(sim, 4)
        self.assertEqual(self.ident_said(sim), [])
        self.assertEqual(sim.posts, [])
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)


# ======================================================================== log mode (V10)


class TestLogMode(IdentCase):
    async def test_log_says_holds_and_writes_nothing_and_logs_each_would_be_line(self) -> None:
        with capture_r1_logs() as logs:  # the log tick (0.25 s) runs on loop time: the manual clock
            sim = await self.boot_ident("on")
            await self.in_icebreaker(sim)
            interrupts = sim.session.interrupts
            phases = []
            self.ipacket(sim, face="mismatch", fe=1, mode="log")
            for _ in range(80):  # 40 s
                await self.tick(sim, 0.5, step=0.25)
                phases.append(sim.interview.machine.phase)
                if _ % 8 == 0:
                    self.ipacket(sim, face="mismatch", fe=1, mode="log")
            replies = await self.candidate(sim, "Sorry, I was adjusting my camera there.")
            self.ipacket(sim, face="ok", fe=1, mode="log")
            await self.tick(sim, 5, step=0.25)
        self.assertEqual(self.ident_said(sim), [])
        self.assertNotIn(R1Phase.PAUSED_MEDIA, phases)
        self.assertEqual(sim.session.interrupts, interrupts)
        self.assertEqual(self.ident_rows(sim), [])
        self.assertTrue(replies)  # answered: nothing is held in log mode
        lines = [line for line in logs if line.get("error_type") == "r1_identity_line"]
        self.assertTrue(lines)
        self.assertTrue(all(line.get("rejection_reason") == "would_say" for line in lines))
        kinds = [line.get("schema") for line in lines]
        self.assertEqual(kinds[0], "first")
        self.assertIn("repeat", kinds)
        self.assertEqual(kinds[-1], "ack")
        self.assertEqual(kinds.count("first"), 1)
        for line in lines:  # closed fields only: kind, rule, phase
            self.assertEqual(line.get("error_category"), "face")
            for key in ("text", "transcript", "content"):
                self.assertNotIn(key, line)

    async def test_log_mode_camera_answer_is_i_can_see_someone(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1, mode="log")
        await self.tick(sim, 1)
        state = sim.interview._sight_camera_turn("Can you see me?")
        self.assertIsNotNone(state)
        self.assertEqual(state.key, "someone")
        self.assertEqual(TRUTH[state.key], "I can see someone on camera.")


# ======================================================================== the wrong face (V3-V5, V7)


class TestWrongFace(IdentCase):
    async def test_first_line_about_1_s_after_mismatch_then_repeats_every_15_s(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        sent = sim.clock.value
        self.ipacket(sim, face="mismatch", fe=1)
        await self.tick(sim, 0.75, step=0.25)
        self.assertEqual(self.ident_said(sim), [])  # not before 1.0 s
        await self.ibeat(sim, 1.0, step=0.25, face="mismatch", fe=1)
        timed = self.ident_timed(sim)
        self.assertEqual(len(timed), 1)
        self.assertIn(timed[0][1], r1_script.IDENTITY_LINES["face"]["first"])
        self.assertGreaterEqual(timed[0][0] - sent, 1.0 - 0.01)
        self.assertLessEqual(timed[0][0] - sent, 1.0 + 0.3)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        await self.ibeat(sim, 80, step=0.25, face="mismatch", fe=1)
        timed = self.ident_timed(sim)
        self.assertGreaterEqual(len(timed), 5)
        first_at = timed[0][0]
        for (a, ta), (b, tb) in zip(timed, timed[1:]):
            self.assertIn(tb, r1_script.IDENTITY_LINES["face"]["repeat"])
            if b > first_at + 60:
                continue  # inside the 60 s hold here; after it, see the next test
            # the fake plays a line in (words / 2.5) s on the manual clock; the gap is from its end
            gap = b - (a + max(1.0, len(ta.split()) / 2.5))
            self.assertGreaterEqual(gap, 14.0 - 0.3)
            self.assertLessEqual(gap, 16.0 + 0.3)
        texts = [t for _a, t in timed]
        for x, y in zip(texts, texts[1:]):
            self.assertNotEqual(x, y)  # never the same variant twice in a row

    async def test_after_the_60_s_hold_she_keeps_repeating_every_15_s(self) -> None:
        """Design line 677: after 60 s she keeps repeating every 15 s (turns answered again).
        Her other lines (the question said again) may delay a repeat while she speaks plus the 3 s
        gap (V3), never more: the quiet time between two repeats stays within 15 + 1 + 3 s."""
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 150, step=0.25, face="mismatch", fe=1)
        lexy = [(at, text) for at, who, text in sim.transcript if who == "Lexy"]
        timed = self.ident_timed(sim)
        first_at = timed[0][0]
        late = [(at, text) for at, text in timed if at > first_at + 60]
        self.assertGreaterEqual(len(late), 2, lexy)

        def length(text: str) -> float:
            return max(1.0, len(text.split()) / 2.5)

        for (a, ta), (b, _tb) in zip(late, late[1:]):
            end = a + length(ta)
            other = sum(length(t) for at, t in lexy if end <= at < b and not is_ident(t))
            quiet = (b - end) - other
            self.assertLessEqual(quiet, 15.0 + 1.0 + 3.0 + 0.5, (a, b, lexy))

    async def test_held_for_60_s_then_answered_again_and_the_thanks_after_1_s_of_ok(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 2, step=0.25, face="mismatch", fe=1)
        first_at = self.ident_timed(sim)[0][0]
        replies = await self.candidate(sim, "Yes it is me, I just moved my laptop a little bit.")
        self.assertFalse(replies)
        held = [row for row in self.rows(sim) if row.get("kind") == "candidate_held"]
        self.assertEqual(len(held), 1)
        self.assertEqual(held[0]["episode_id"], "id-face-1-1")
        await self.ibeat(sim, 30, face="mismatch", fe=1)
        replies = await self.candidate(sim, "It's really me, I promise. Shall we go on with the question?")
        self.assertFalse(replies)
        self.assertEqual(len([r for r in self.rows(sim) if r.get("kind") == "candidate_held"]), 2)
        # past 60 s after her first line: answered and scored again, while she keeps repeating
        await self.ibeat(sim, max(0.0, first_at + 61 - sim.clock.value), face="mismatch", fe=1)
        repeats_before = len(self.ident_said(sim))
        replies = await self.candidate(sim, "I have worked in retail for three years and I enjoy it a lot.")
        self.assertTrue(replies)
        self.assertEqual(len([r for r in self.rows(sim) if r.get("kind") == "candidate_held"]), 2)
        await self.ibeat(sim, 32, face="mismatch", fe=1)
        self.assertGreater(len(self.ident_said(sim)), repeats_before)
        # fixed: the thanks after 1.0 s of ok
        self.ipacket(sim, face="ok", fe=1)
        await self.tick(sim, 0.75, step=0.25)
        self.assertNotIn(self.ident_said(sim)[-1], r1_script.IDENTITY_ACK_LINES)
        await self.ibeat(sim, 2, step=0.25, face="ok", fe=1)
        self.assertIn(self.ident_said(sim)[-1], r1_script.IDENTITY_ACK_LINES)
        await self.tick(sim, 3)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_the_end_of_the_episode_releases_the_hold_at_once(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 5, step=0.25, face="mismatch", fe=1)
        self.ipacket(sim, face="ok", fe=1)
        await self.ibeat(sim, 3, step=0.25, face="ok", fe=1)
        replies = await self.candidate(sim, "Sorry about that, my brother walked past the camera just now.")
        self.assertTrue(replies)
        self.assertEqual(len([r for r in self.rows(sim) if r.get("kind") == "candidate_held"]), 0)

    async def test_utterance_rows_are_bot_identity_kinds_with_the_episode_id(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=4)
        await self.ibeat(sim, 20, step=0.25, face="mismatch", fe=4)
        self.ipacket(sim, face="ok", fe=4)
        await self.ibeat(sim, 4, step=0.25, face="ok", fe=4)
        await self.posted_all(sim)
        bot = [row for row in self.ident_rows(sim) if row["speaker"] == "bot"]
        self.assertEqual([row["kind"] for row in bot], ["identity_first", "identity_repeat", "identity_ack"])
        for row in bot:
            self.assertEqual(row["episode_id"], "id-face-1-4")
            self.assertEqual(row["source"], "fixed")
            self.assertIn(row["text"], IDENT_TEXTS)
        # her identity lines never reach a model's context
        self.assertFalse([item for item in sim.interview._history if item.get("text") in IDENT_TEXTS])

    async def test_a_single_false_mismatch_that_clears_in_half_a_second_is_never_heard(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.tick(sim, 0.5, step=0.25)
        self.ipacket(sim, face="ok", fe=1)
        await self.ibeat(sim, 30, face="ok", fe=1)
        self.assertEqual(self.ident_said(sim), [])
        self.assertEqual(self.ident_rows(sim), [])
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
        self.assertTrue(await self.candidate(sim, "I have been in sales for three years now, mostly retail."))

    async def posted_all(self, sim: SimpleNamespace) -> None:
        rt = sim.interview._ident
        for _ in range(100):
            if rt is None or not [t for t in rt.posts if not t.done()]:
                break
            await asyncio.sleep(0)
        await self.settle()


# ======================================================================== voice and lips (V4, V7)


class TestVoiceAndLips(IdentCase):
    async def test_one_reply_is_held_then_the_next_is_answered(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, voice="mismatch", ve=1, vn=4)
        await self.ibeat(sim, 2, step=0.25, voice="mismatch", ve=1, vn=4)
        said = self.ident_said(sim)
        self.assertEqual(len(said), 1)
        self.assertIn(said[0], r1_script.IDENTITY_LINES["voice"]["first"])
        first = await self.candidate(sim, "Yes, that is me speaking, sorry about the noise here.")
        self.assertFalse(first)
        held = [row for row in self.rows(sim) if row.get("kind") == "candidate_held"]
        self.assertEqual(len(held), 1)
        self.assertEqual(held[0]["episode_id"], "id-voice-1-1")
        await self.tick(sim, 3)
        second = await self.candidate(sim, "I have worked in retail sales for three years now.")
        self.assertTrue(second)
        self.assertEqual(len([r for r in self.rows(sim) if r.get("kind") == "candidate_held"]), 1)

    async def test_the_reply_window_closes_after_8_s_without_a_reply(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, lips="still", le=1, ln=6)
        await self.ibeat(sim, 2, step=0.25, lips="still", le=1, ln=6)
        self.assertEqual(len(self.ident_said(sim)), 1)
        await self.ibeat(sim, 9, step=0.5, lips="still", le=1, ln=6)
        self.assertIsNot(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.assertTrue(await self.candidate(sim, "Sorry, I was thinking about the question for a bit."))

    async def test_repeats_only_while_the_counter_grows(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, voice="mismatch", ve=1, vn=4)
        await self.ibeat(sim, 60, voice="mismatch", ve=1, vn=4)
        self.assertEqual(len(self.ident_said(sim)), 1)  # vn never grew: no repeat
        vn = 4
        for _ in range(10):
            vn += 2
            self.ipacket(sim, voice="mismatch", ve=1, vn=vn)
            await self.tick(sim, 4)
        timed = self.ident_timed(sim)
        self.assertGreaterEqual(len(timed), 2)
        for (a, ta), (b, tb) in zip(timed, timed[1:]):  # at most one per 15 s from her line's end
            self.assertIn(tb, r1_script.IDENTITY_LINES["voice"]["repeat"])
            self.assertGreaterEqual(b - (a + max(1.0, len(ta.split()) / 2.5)), 14.0 - 0.3)

    async def test_unknown_says_nothing(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        for _ in range(10):
            self.ipacket(sim, face="unknown", voice="unknown", lips="unknown", fe=1, ve=1, le=1, vn=9, ln=9)
            await self.tick(sim, 4)
        self.assertEqual(self.ident_said(sim), [])

    async def test_the_thanks_when_the_voice_is_fixed(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, voice="mismatch", ve=1, vn=4)
        await self.ibeat(sim, 2, step=0.25, voice="mismatch", ve=1, vn=4)
        await self.tick(sim, 10)
        self.ipacket(sim, voice="ok", ve=1, vn=4)
        await self.tick(sim, 4)
        self.assertIn(self.ident_said(sim)[-1], r1_script.IDENTITY_ACK_LINES)


# ======================================================================== failures (V7)


class TestFailures(IdentCase):
    async def test_three_failures_switch_identity_off_and_the_face_missing_lines_still_work(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_ident("on", face="on")
            await self.in_icebreaker(sim)
            rt = sim.interview._ident
            self.assertIsNotNone(rt)
            with mock.patch.object(rt.ident, "observe", side_effect=RuntimeError("boom")):
                for _ in range(3):
                    self.ipacket(sim, face="mismatch", fe=1, face_mode="say")
                    await self.tick(sim, 1)
            self.assertTrue(rt.dead)
            self.ipacket(sim, face="mismatch", fe=2, face_mode="say")
            await self.tick(sim, 20)
            self.assertEqual(self.ident_said(sim), [])
            self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)
            # the face-missing episode still speaks
            self.send(sim, "absent", episode="9-1")
            await self.tick(sim, 3)
        self.assertIn(self.face_said(sim)[0], FIXED_LINES["first"])
        self.assertEqual(error_types(logs).count("r1_identity_off"), 1)
        self.assertEqual(sim.interview._face_switch, "on")

    async def test_a_failing_hold_never_ends_the_interview(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        with mock.patch.object(type(sim.interview), "_ident_speak", side_effect=RuntimeError("tts down")):
            self.ipacket(sim, face="mismatch", fe=1)
            await self.ibeat(sim, 10, face="mismatch", fe=1)
        self.assertEqual(sim.early_ends, [])
        self.assertIn(sim.interview.machine.phase, (R1Phase.ICEBREAKER, R1Phase.PAUSED_MEDIA))
        await self.ibeat(sim, 5, face="ok", fe=1)
        self.assertEqual(sim.early_ends, [])


# ======================================================================== the coordinator (V1, V3)


class TestCoordinator(IdentCase):
    async def test_face_missing_first_then_identity_only_after_its_thanks_and_3_s(self) -> None:
        sim = await self.boot_ident("on", face="on")
        await self.in_icebreaker(sim)
        holds = []
        orig = sim.interview._ident_hold

        async def spy() -> Any:
            face = sim.interview._face
            holds.append(bool(face is not None and face.holding))
            return await orig()

        sim.interview._ident_hold = spy  # type: ignore[method-assign]
        # the face is missing AND a voice mismatch is open at the same moment
        self.send(sim, "absent", mode="say", episode="1-1", identity=ident(voice="mismatch", ve=1, vn=4))
        await self.tick(sim, 3, step=0.25)
        self.assertEqual(self.ident_said(sim), [])
        self.assertIn(self.face_said(sim)[0], FIXED_LINES["first"])
        for _ in range(4):
            self.send(sim, "absent", mode="say", episode="1-1", identity=ident(voice="mismatch", ve=1, vn=4))
            await self.tick(sim, 3, step=0.5)
        self.assertEqual(self.ident_said(sim), [])
        self.send(sim, "present", mode="say", episode="1-1", identity=ident(voice="mismatch", ve=1, vn=4))
        await self.tick(sim, 12, step=0.25)
        timeline = [(at, text) for at, who, text in sim.transcript if who == "Lexy"]
        face_ack = [at for at, text in timeline if text in FIXED_LINES["ack"]]
        ident_at = [at for at, text in timeline if is_ident(text)]
        self.assertTrue(face_ack, timeline)
        self.assertTrue(ident_at, timeline)
        self.assertGreater(ident_at[0], face_ack[0])
        ack_text = next(text for at, text in timeline if text in FIXED_LINES["ack"])
        ack_end = face_ack[0] + max(1.0, len(ack_text.split()) / 2.5)
        self.assertGreaterEqual(ident_at[0] - ack_end, 3.0 - 0.01)  # V1: 3 s after the other line
        self.assertFalse(any(holds))  # never two holds

    async def test_never_two_identity_lines_queued_or_spoken_over_each_other(self) -> None:
        sim = await self.boot_ident("on", session="queue")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", voice="mismatch", lips="still", fe=1, ve=1, le=1, vn=3, ln=3)
        await self.tick(sim, 0.5, step=0.25)
        self.ipacket(sim, face="mismatch", voice="mismatch", lips="still", fe=1, ve=1, le=1, vn=3, ln=3)
        await self.ibeat(sim, 3, step=0.25, face="mismatch", voice="mismatch", lips="still",
                         fe=1, ve=1, le=1, vn=3, ln=3)
        plays = [text for text in self.plays(sim) if is_ident(text)]
        self.assertEqual(len(plays), 1)  # one combined first line, not three
        self.assertEqual(plays[0], r1_script.IDENTITY_LINES["multi"]["first"][0])


# ======================================================================== truthful answers (V11)


class TestTruthfulAnswers(IdentCase):
    async def test_during_a_mismatch_she_never_claims_to_see_the_candidate(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.tick(sim, 0.25, step=0.25)
        state = sim.interview._sight_camera_turn("Can you see me?")
        self.assertEqual(state.key, "mismatch")
        self.assertEqual(TRUTH[state.key],
                         "I can see someone on camera, but I'm not sure it's the same person who started the interview.")
        guard = sim.interview._sight_guard_for(SimpleNamespace(sight_turn=True))
        self.assertEqual(guard.state_key, "mismatch")
        self.assertTrue(sim.interview._ident_blocks_scene())
        self.ipacket(sim, face="ok", fe=1)
        await self.tick(sim, 0.25, step=0.25)
        # an episode closed before her line: back to today's answer at once
        self.assertEqual(sim.interview._sight_camera_turn("Can you see me?").key, "present")


# ======================================================================== the mock call (V9)


class TestMockCall(IdentCase):
    async def test_framed_lines_r_frozen_the_learner_line_replayed_and_the_rows(self) -> None:
        sim = await self.boot_ident("on", session="queue")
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
        r_before = interview.machine.roleplay_elapsed
        self.ipacket(sim, voice="mismatch", ve=1, vn=4)
        # her learner line never pauses: the cut comes at most 1.0 s (loop time = manual clock)
        # after the line became due, then the framed identity line
        await self.tick_until(sim, lambda: any(is_ident(t) for _a, who, t in sim.transcript if who == "Lexy"),
                              step=0.25, limit=5, what="the framed identity line")
        session.held.discard(learner)  # the replay plays on its own
        samples = []
        for _ in range(60):
            await self.tick(sim, 0.5, step=0.5)
            samples.append((sim.clock.value, interview.machine.roleplay_elapsed))
        await self.until(task.done, 10)
        lexy = [text for _at, who, text in sim.transcript if who == "Lexy" and is_ident(text)]
        self.assertTrue(lexy)
        framed = lexy[0]
        self.assertTrue(framed.startswith(FRAME_OPEN), framed)
        self.assertTrue(framed.endswith(tuple(r1_script.IDENTITY_FRAME_CLOSE)), framed)
        self.assertTrue(any(line in framed for line in r1_script.IDENTITY_LINES["voice"]["first"]))
        plays = self.plays(sim)
        at = max(i for i, text in enumerate(plays) if text == framed)
        self.assertIn(learner, plays[at + 1:])  # the learner line is said again after the frame
        self.assertEqual(plays.count(learner), 2)
        self.assertIs(interview.machine.phase, R1Phase.ROLEPLAY)
        # R did not run while she stepped out (the frame and the reply window)
        # R does not run from her identity line until the learner line is said again
        replay_at = [at for at, who, text in sim.transcript if text == learner][-1]
        frame_at = [at for at, who, text in sim.transcript if text == framed][0]
        self.assertGreater(replay_at, frame_at)
        frame_end = frame_at + len(framed.split()) / 2.5
        inside = [r for t, r in samples if frame_at + 0.5 <= t <= replay_at - 0.5]
        if inside:
            self.assertLessEqual(max(inside) - min(inside), 0.51, samples)  # R frozen while she steps out
        del r_before, frame_end
        rows = self.rows(sim)
        kinds = [row.get("kind") for row in rows]
        # accepted deviation: the step-out frame and the identity line are ONE row of kind
        # identity_first (one row per episode and line); no separate step_out row for the episode
        self.assertNotIn("step_out", kinds, kinds)
        ident_bot = [row for row in rows if row.get("speaker") == "bot" and str(row.get("kind", "")).startswith("identity_")]
        self.assertEqual([row["kind"] for row in ident_bot][:1], ["identity_first"])
        self.assertTrue(all(row["episode_id"] == "id-voice-1-1" for row in ident_bot))
        self.assertTrue(ident_bot[0]["text"].startswith(FRAME_OPEN), ident_bot[0]["text"])
        self.assertEqual(ident_bot[0]["text"], framed)


# ======================================================================== honest-candidate harm: the opening


class FastIdentCase(IdentCase):
    """Formerly the opening's waits shortened; now the shipped constants on the clocked loop."""


class TestDuringTheReadAloud(FastIdentCase):
    async def test_a_mismatch_during_the_read_aloud_never_talks_over_it_and_readtext_is_cleared(self) -> None:
        sim = await self.boot_ident("on", extra_env={"R1_LEXY_READ_ALOUD": "on"})
        said = lambda text: text in [t for _a, _w, t in sim.transcript]  # noqa: E731
        await self.tick_until(sim, lambda: said(r1_script.READ_REQUEST), what="the read request")
        self.ipacket(sim, face="mismatch", voice="mismatch", fe=1, ve=1, vn=5)
        sim.interview._user_state = "speaking"  # the candidate reads the passage (8 s: no fallback)
        await self.tick(sim, 8, step=0.5)
        sim.interview._user_state = "listening"
        await self.tick_until(sim, lambda: said(r1_script.READ_THANKS), step=0.5, limit=30, what="the thanks")
        lexy = [text for _at, who, text in sim.transcript if who == "Lexy"]
        start, end = lexy.index(r1_script.READ_REQUEST), lexy.index(r1_script.READ_THANKS)
        self.assertFalse([t for t in lexy[start:end + 1] if is_ident(t)], lexy)
        def writes() -> list[str]:
            return [item[1]["readtext"] for item in self.order if isinstance(item, tuple) and len(item) == 2
                    and item[0] == "attributes" and "readtext" in item[1]]

        # the attribute pump publishes in its own task: wait for the write, not for a span of time
        await self.until(lambda: writes()[-1:] == [""], 10)


class TestMediaPauseTakesOver(FastIdentCase):
    async def test_the_camera_going_off_during_an_identity_hold_takes_over(self) -> None:
        """V1: the media pause outranks identity speech; it is never talked over."""
        from tests.test_r1_meet_media import PAUSE_LINES

        sim = await self.boot_ident("on", media="on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 3, step=0.25, face="mismatch", fe=1)
        self.assertEqual(len(self.ident_said(sim)), 1)
        self.media(sim, cam="off")
        await self.ibeat(sim, 10, step=0.5, face="mismatch", fe=1)  # a plain camera pause needs about 5 s
        lexy = [text for _at, who, text in sim.transcript if who == "Lexy"]
        self.assertIn(PAUSE_LINES["cam"], lexy, lexy)
        at = lexy.index(PAUSE_LINES["cam"])
        await self.ibeat(sim, 30, face="mismatch", fe=1)
        later = [text for _at, who, text in sim.transcript if who == "Lexy"][at + 1:]
        self.assertFalse([t for t in later if is_ident(t)], later)  # no identity line during the pause


    async def _credited_once(self, sim: SimpleNamespace) -> None:
        await self.tick_until(sim, lambda: sim.interview.machine.phase is R1Phase.ICEBREAKER, step=0.5,
                              limit=120, what="the icebreaker")
        agenda = sim.interview.render_line("L-OPEN-AGENDA-PLAIN")
        await self.tick_until(sim, lambda: agenda in [t for _a, _w, t in sim.transcript], step=0.5,
                              limit=60, what="the agenda")
        timed = [(at, t) for at, who, t in sim.transcript if who == "Lexy"]
        q_at = next(at for at, t in timed if t in r1_script.SMALL_TALK_QUESTIONS)
        agenda_at = next(at for at, t in timed if t == agenda)
        machine = sim.interview.machine
        total = machine._s_credit_total + machine._s_pause_total
        self.assertAlmostEqual(total, agenda_at - q_at, delta=0.6,
                               msg=(machine._s_credit_total, machine._s_pause_total, agenda_at - q_at, timed))

    async def _small_talk_question(self, sim: SimpleNamespace) -> None:
        await self.tick_until(sim, lambda: any(t in r1_script.SMALL_TALK_QUESTIONS for _a, _w, t in sim.transcript),
                              what="the small-talk question")

    async def test_a_face_missing_hold_in_the_small_talk_is_counted_once(self) -> None:
        sim = await self.boot_ident(None, face="on", extra_env={"R1_LEXY_SMALL_TALK": "on"})
        await self._small_talk_question(sim)
        self.send(sim, "absent", episode="5-1")
        await self.beat(sim, 15, "absent", episode="5-1")
        self.send(sim, "present", episode="5-1")
        await self.tick(sim, 4)
        sim.session.emit("user_input_transcribed", SimpleNamespace(is_final=True, transcript="Good, thanks."))
        await self._credited_once(sim)

    async def test_an_identity_mismatch_in_the_small_talk_is_counted_once(self) -> None:
        sim = await self.boot_ident("on", extra_env={"R1_LEXY_SMALL_TALK": "on"})
        await self._small_talk_question(sim)
        for _ in range(5):
            self.ipacket(sim, face="mismatch", voice="mismatch", fe=1, ve=1, vn=4)
            await self.tick(sim, 2, step=0.5)
        sim.session.emit("user_input_transcribed", SimpleNamespace(is_final=True, transcript="Good, thanks."))
        agenda = sim.interview.render_line("L-OPEN-AGENDA-PLAIN")
        # no more packets: the episodes go unknown and any hold ends
        await self.tick_until(sim, lambda: agenda in [t for _a, _w, t in sim.transcript], step=0.5,
                              limit=150, what="the agenda")
        await self._credited_once(sim)

# ======================================================================== the media pause fix (V1)


def pause_lines() -> set[str]:
    from tests.test_r1_meet_media import PAUSE_LINES

    return set(PAUSE_LINES.values())


class TestMediaPreemption(IdentCase):
    async def boot_media(self) -> SimpleNamespace:
        return await self.boot_ident("on", media="on", mic="on", cam="on")

    def lexy(self, sim: SimpleNamespace) -> list[tuple[float, str]]:
        return [(at, text) for at, who, text in sim.transcript if who == "Lexy"]

    async def test_a_voice_and_a_lips_reply_window_give_way_to_the_camera_pause(self) -> None:
        for kind, word, number, counter in (("voice", "mismatch", "ve", "vn"), ("lips", "still", "le", "ln")):
            with self.subTest(kind=kind):
                sim = await self.boot_media()
                await self.in_icebreaker(sim)
                bad = {kind: word, number: 1, counter: 4}
                self.ipacket(sim, **bad)
                await self.ibeat(sim, 2, step=0.25, **bad)
                self.assertEqual(len(self.ident_said(sim)), 1)  # her line; the reply window is open
                self.media(sim, cam="off")
                await self.ibeat(sim, 10, step=0.5, **bad)
                texts = [t for _a, t in self.lexy(sim)]
                self.assertTrue(pause_lines() & set(texts), texts)
                at = max(i for i, t in enumerate(texts) if t in pause_lines())
                grow = dict(bad)
                for n in range(8):  # evidence keeps growing during the pause: still no identity line
                    grow[counter] = 5 + n
                    self.ipacket(sim, **grow)
                    await self.tick(sim, 4)
                later = [t for _a, t in self.lexy(sim)][at + 1:]
                self.assertFalse([t for t in later if is_ident(t)], later)
                self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
                await self.stop(sim)

    async def test_after_the_pause_nothing_queued_is_said_and_the_next_line_needs_a_fresh_packet(self) -> None:
        sim = await self.boot_media()
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 3, step=0.25, face="mismatch", fe=1)
        self.media(sim, cam="off")
        await self.ibeat(sim, 40, step=0.5, face="mismatch", fe=1)  # repeats were due all along
        said_before = len(self.ident_said(sim))
        self.media(sim, cam="on")
        await self.tick(sim, 20, step=0.5)  # no packet after the resume
        self.assertEqual(len(self.ident_said(sim)), said_before, self.lexy(sim))
        await self.ibeat(sim, 25, step=0.5, face="mismatch", fe=1)  # fresh packets: she asks again
        self.assertGreater(len(self.ident_said(sim)), said_before, self.lexy(sim))

    async def test_the_60_s_cap_counts_hold_time_only(self) -> None:
        sim = await self.boot_media()
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 2, step=0.25, face="mismatch", fe=1)
        first_at = self.ident_timed(sim)[0][0]
        await self.ibeat(sim, 15, face="mismatch", fe=1)
        self.media(sim, cam="off")
        await self.ibeat(sim, 30, face="mismatch", fe=1)
        paused_from = next(at for at, t in self.lexy(sim) if t in pause_lines())
        self.media(sim, cam="on")
        for _ in range(6):  # fresh evidence after the resume, a packet a second
            self.ipacket(sim, face="mismatch", fe=1)
            await self.tick(sim, 1, step=0.5)
        self.assertTrue(sim.interview._ident.ident.face_hold_active(sim.clock.value))
        resumed = next(at for at, t in self.lexy(sim) if at > paused_from and t not in pause_lines())
        held_time = (paused_from - first_at) + (sim.clock.value - resumed)
        self.assertGreater(sim.clock.value - first_at, 60)  # over 60 s of wall time since her line
        self.assertLess(held_time, 60)  # but under 60 s of hold time: the turn is still held
        answered = await self.candidate(sim, "Yes, it is me, I was fixing my camera just now.")
        self.assertFalse(answered, self.lexy(sim))

    async def test_with_media_required_off_identity_speech_is_as_before_the_fix(self) -> None:
        sim = await self.boot_ident("on", media="off", mic="on", cam="on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 2, step=0.25, face="mismatch", fe=1)
        self.media(sim, cam="off")  # the attribute is ignored with R1_MEET_MEDIA_REQUIRED off
        await self.ibeat(sim, 40, step=0.5, face="mismatch", fe=1)
        texts = [t for _a, t in self.lexy(sim)]
        self.assertFalse(pause_lines() & set(texts))
        self.assertGreaterEqual(len(self.ident_said(sim)), 3)
        self.assertIsNone(sim.interview._ident.ident.media_since)


# ======================================================================== point 3: the transition wait


from tests.test_r1_meet_integrity import IntegritySim  # noqa: E402


class TestIntegrityLinesNeverNestAHold(IdentCase):
    """Point 3, answered by reading and pinned here: every integrity line (``L-INT-*``) is protected
    (r1_face_episode.py:116-118, ``is_protected``), so ``_face_await_playout_inner`` arms no face or
    identity watcher while one plays (r1_face_episode.py:723, :729-731) and no hold can start inside
    it; a face episode that becomes due ends the clarification window instead
    (r1_meet_integrity.py:813-815, "pause"), and its hold runs from the driver afterwards.  So the
    ``held`` that ``_integrity_intervene`` subtracts (r1_meet_integrity.py:844, :884-885) is always 0
    today: the transition's wait for "ready" is credited exactly as on main.  No live wait changed."""

    def test_every_integrity_line_is_protected(self) -> None:
        from r1_face_episode import is_protected
        from r1_meet_integrity import LINES, marker_for

        markers = [marker_for(rule) for rule in LINES] + ["L-INT-NEUTRAL", "L-INT-THANKS", "L-INT-REPEAT"]
        self.assertGreaterEqual(len(markers), 10)
        for marker in markers:
            self.assertTrue(is_protected(marker), marker)

    async def test_a_wrong_face_during_an_integrity_line_in_the_transition_holds_nothing_inside_it(self) -> None:
        """The real driver runs the intervention (``_handle_attention`` -> ``_integrity_intervene``):
        while her integrity line plays, a wrong face that becomes due starts no hold and cuts
        nothing; the identity hold comes after the intervention, and the transition's wait is
        credited the intervention's whole span once (``held`` is 0)."""
        from r1_meet_integrity import LINES
        from tests.test_r1_meet_integrity import WALL0

        sim = await self.boot_ident("on", session="queue", media="on", mic="on", cam="on",
                                    extra_env={"R1_MEET_INTEGRITY": "on"})
        session, interview = sim.session, sim.interview
        state = interview._integrity
        self.assertIsNotNone(state)
        state.wall = lambda: WALL0 + sim.clock.value
        posts: list[dict] = []

        async def poster(body: dict[str, Any]) -> tuple[int | None, str]:
            posts.append(dict(body))
            return 200, "ok"

        interview._integrity_poster = poster
        interview._integrity_retry_delays = (0.0,)
        await self.in_icebreaker(sim)
        await self.advance_to_transition(SimpleNamespace(clock=sim.clock, interview=interview, session=session))
        await self.played_out(sim)
        self.assertIs(interview.machine.phase, R1Phase.TRANSITION)
        credited: list[tuple[float, float]] = []
        credit = interview._integrity_credit

        def credit_spy(phase: Any, r_before: Any, loop_span: float) -> None:
            before = interview._transition_paused_seconds
            credit(phase, r_before, loop_span)
            credited.append((loop_span, interview._transition_paused_seconds - before))

        interview._integrity_credit = credit_spy  # type: ignore[method-assign]
        line = LINES["faces_multiple"]
        session.held.add(line)
        sim.ms += 1000
        sim.bridge.attributes["r1_meet_int_faces_multiple"] = f"ask:bb22bb22:{sim.ms}:say"
        sim.ctx.room.emit("participant_attributes_changed", {}, sim.bridge)
        await self.tick_until(sim, lambda: line in self.plays(sim), step=0.25, limit=10, what="her integrity line")
        before, interrupts = interview._transition_paused_seconds, session.interrupts
        self.ipacket(sim, face="mismatch", fe=1)
        holding = []
        for _ in range(20):  # 10 s, far past the 1.0 s cut wait
            await self.tick(sim, 0.5, step=0.5)
            holding.append(interview._ident.holding)
            if _ % 8 == 7:
                self.ipacket(sim, face="mismatch", fe=1)
        self.assertTrue(interview._ident_line_due(hold=False))  # the identity line IS due
        self.assertEqual(holding, [False] * 20)  # yet no hold starts inside her integrity line
        self.assertEqual(session.interrupts, interrupts)
        self.assertFalse(session.handles[-1].interrupted)
        self.assertEqual(self.ident_said(sim), [])
        self.assertEqual(interview._transition_paused_seconds, before)
        session.held.discard(line)
        session.release()
        await self.ibeat(sim, 30, step=0.5, face="mismatch", fe=1)
        said = self.ident_said(sim)
        self.assertTrue(said, self.plays(sim))  # the identity line comes after the intervention
        plays = self.plays(sim)
        self.assertEqual(plays.count(line), 1)  # never cut, never replayed
        self.assertLess(plays.index(line), plays.index(said[0]))
        self.assertEqual(len(credited), 1, credited)
        span, added = credited[0]
        self.assertGreater(span, 10.0)
        self.assertAlmostEqual(added, span, delta=1e-6)  # the whole span, once: nothing subtracted


class TestTransitionWaitCreditedOnce(IntegritySim):
    """The arithmetic of r1_meet_integrity.py:844/:884-885 on a path that CANNOT occur today (an
    integrity line is protected: no hold nests inside it, see ``TestIntegrityLinesNeverNestAHold``).
    Kept only as a guard for a future change that let a hold nest: it would still count once.  Her
    line's playout is replaced by a stand-in that does what such a nested 10 s hold would do (loop
    time follows the manual clock)."""

    LINE_S, HOLD_S, WINDOW_S = 4.0, 10.0, 3.0

    async def test_a_nested_hold_would_count_once_a_path_that_cannot_occur_today(self) -> None:
        for name in ("R1_LEXY_IDENTITY_SPEAK", "R1_LEXY_SMALL_TALK", "R1_LEXY_READ_ALOUD"):
            self.assertIsNone(os.environ.get(name))
        sim = await self.boot_int()
        await self.in_icebreaker(sim)
        await self.advance_to_transition(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        await self.tick(sim, 2)
        interview = sim.interview
        loop = asyncio.get_running_loop()
        real = loop.time
        base = sim.clock.value
        loop.time = lambda: real() + (sim.clock.value - base)  # type: ignore[method-assign]
        self.addCleanup(lambda: loop.__dict__.pop("time", None))

        async def say(text: str, marker: str, kind: str | None, voice: str = "") -> bool:
            if kind != "line":
                return True
            sim.clock.advance(self.LINE_S / 2)
            started = loop.time()  # a hold as r1_face_episode.py:937 would credit it
            sim.clock.advance(self.HOLD_S)
            interview._transition_paused_seconds += loop.time() - started
            sim.clock.advance(self.LINE_S / 2)
            return True

        async def window(active: Any) -> str:
            sim.clock.advance(self.WINDOW_S)
            return "silence"

        async def resume(active: Any, phase: Any) -> None:
            return None

        credited: list[float] = []
        credit = interview._integrity_credit

        def credit_spy(phase: Any, r_before: Any, loop_span: float) -> None:
            credited.append(loop_span)
            credit(phase, r_before, loop_span)

        interview._integrity_say = say  # type: ignore[method-assign]
        interview._integrity_window = window  # type: ignore[method-assign]
        interview._integrity_resume = resume  # type: ignore[method-assign]
        interview._integrity_credit = credit_spy  # type: ignore[method-assign]
        before = interview._transition_paused_seconds
        self.ask(sim, "faces_multiple", "bb22bb22")
        for _ in range(40):
            await self.settle()
            if credited:
                break
        self.assertIs(interview.machine.phase, R1Phase.TRANSITION)
        self.assertEqual(len(credited), 1)
        span = self.LINE_S + self.HOLD_S + self.WINDOW_S
        added = interview._transition_paused_seconds - before
        self.assertAlmostEqual(added, span, delta=0.2)  # each second once, were a hold ever nested


# ======================================================================== the hold back after a pause (05a47c78)


class TestHoldBackAfterPause(FastIdentCase):
    """r1_identity_episode.py:343/:392/:542/:576, r1_face_episode.py:775, r1_identity_presence.py:248."""

    def lexy(self, sim: SimpleNamespace) -> list[tuple[float, str]]:
        return [(at, text) for at, who, text in sim.transcript if who == "Lexy"]

    async def wrong_face_then_camera_pause(self, sim: SimpleNamespace, *, packets_in_pause: bool) -> None:
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 3, step=0.25, face="mismatch", fe=1)
        self.assertEqual(len(self.ident_said(sim)), 1)
        self.media(sim, cam="off")
        await self.tick(sim, 12, step=0.5)  # no packet from here: the last one predates the pause
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA, self.lexy(sim))
        if packets_in_pause:
            self.ipacket(sim, face="mismatch", fe=1)
            await self.tick(sim, 2, step=0.5)
        self.media(sim, cam="on")
        await self.tick(sim, 1, step=0.5)

    async def resumed(self, sim: SimpleNamespace) -> None:
        for _ in range(60):
            if sim.interview.machine.phase is R1Phase.ICEBREAKER:
                break
            await self.tick(sim, 0.5, step=0.5)
        self.assertIs(sim.interview.machine.phase, R1Phase.ICEBREAKER)

    async def test_a_mismatch_packet_after_the_resume_brings_the_hold_back_at_once_without_a_line(self) -> None:
        sim = await self.boot_ident("on", media="on", mic="on", cam="on")
        await self.wrong_face_then_camera_pause(sim, packets_in_pause=False)
        await self.resumed(sim)
        said = len(self.ident_said(sim))
        self.ipacket(sim, face="mismatch", fe=1)
        await self.tick(sim, 1, step=0.25)
        self.assertTrue(sim.interview._ident.holding)
        self.assertEqual(len(self.ident_said(sim)), said)  # no line until the 15 s cadence allows
        held_before = len([r for r in self.rows(sim) if r.get("kind") == "candidate_held"])
        text = "Yes it is me, the camera just dropped for a moment there."
        self.assertFalse(await self.candidate(sim, text))  # held, not scored, not context
        held = [r for r in self.rows(sim) if r.get("kind") == "candidate_held"]
        self.assertEqual(len(held), held_before + 1)
        self.assertEqual(held[-1]["episode_id"], "id-face-1-1")
        self.assertFalse([i for i in sim.interview._history if i.get("text") == text])

    async def test_the_hold_coming_back_never_cuts_the_line_she_is_speaking(self) -> None:
        sim = await self.boot_ident("on", media="on", mic="on", cam="on", session="queue")
        question = "To start, could you tell me a bit about yourself, and any sales or customer-facing work you've done?"
        await self.wrong_face_then_camera_pause(sim, packets_in_pause=False)
        sim.session.held.add(question)  # her question asked again after the resume keeps playing
        await self.tick(sim, 4, step=0.5)
        self.assertEqual(self.plays(sim)[-1], question, self.plays(sim))
        interrupts = sim.session.interrupts
        for _ in range(4):  # a mismatch packet while she speaks; no line is due (15 s cadence)
            self.ipacket(sim, face="mismatch", fe=1)
            await self.tick(sim, 0.5, step=0.25)
        self.assertEqual(sim.session.interrupts, interrupts)
        self.assertEqual(self.plays(sim)[-1], question)
        sim.session.held.discard(question)
        sim.session.release()
        await self.tick(sim, 3, step=0.5)
        self.assertEqual(sim.session.interrupts, interrupts)

    async def test_a_last_packet_from_before_the_pause_is_stale_no_hold(self) -> None:
        sim = await self.boot_ident("on", media="on", mic="on", cam="on")
        await self.wrong_face_then_camera_pause(sim, packets_in_pause=False)
        await self.resumed(sim)
        engine = sim.interview._ident.ident
        self.assertEqual(engine.effective("face", sim.clock.value), "unknown")
        self.assertFalse(engine.face_hold_active(sim.clock.value))
        self.assertTrue(await self.candidate(sim, "I have worked in retail for three years, mostly sales."))

    async def test_a_packet_received_during_the_pause_counts_until_the_next_packet_or_15_s(self) -> None:
        """Can it hold on evidence no longer true?  Yes: a mismatch received during the pause holds
        on resume with no newer packet.  It lasts until the next packet (an ok ends it at once) or
        15 s after that packet (PACKET_SILENCE_S), whichever is first."""
        sim = await self.boot_ident("on", media="on", mic="on", cam="on")
        await self.wrong_face_then_camera_pause(sim, packets_in_pause=True)
        engine = sim.interview._ident.ident
        received = engine.received_at
        for _ in range(60):  # until the identity episodes resume (the media is back)
            if engine.media_since is None:
                break
            await self.tick(sim, 0.5, step=0.5)
        self.assertIsNone(engine.media_since)
        self.assertEqual(engine.effective("face", sim.clock.value), "bad")  # a packet in the pause counts
        self.assertTrue(engine.face_hold_active(sim.clock.value))
        lasted = None
        now = sim.clock.value
        for step in range(400):  # probe the engine's clock-only answer, 0.1 s apart, no newer packet
            if not engine.face_hold_active(now + step * 0.1):
                lasted = now + step * 0.1 - received
                break
        self.assertIsNotNone(lasted)
        print(f"\n[05a47c78] a mismatch received in the pause held until {lasted:.1f} s after it (no newer packet)")
        self.assertLessEqual(lasted, ip_packet_silence() + 1.0)

    async def test_an_ok_packet_after_the_resume_ends_a_hold_from_a_pause_packet_at_once(self) -> None:
        sim = await self.boot_ident("on", media="on", mic="on", cam="on")
        await self.wrong_face_then_camera_pause(sim, packets_in_pause=True)
        await self.resumed(sim)
        self.ipacket(sim, face="ok", fe=1)
        await self.tick(sim, 0.25, step=0.25)
        self.assertFalse(sim.interview._ident.ident.face_hold_active(sim.clock.value))
        self.assertTrue(await self.candidate(sim, "I have worked in retail for three years, mostly sales."))

    async def test_a_face_missing_episode_suspends_identity_timers_and_cap_and_takes_over(self) -> None:
        sim = await self.boot_ident("on", face="on")
        await self.in_icebreaker(sim)
        self.send(sim, "present", mode="say", episode="1-1", identity=ident(face="mismatch", fe=1))
        await self.tick(sim, 3, step=0.25)
        self.assertEqual(len(self.ident_said(sim)), 1)
        ep = sim.interview._ident.ident.open_episode("face")
        suspended = ep.suspended
        # the face goes missing during the identity hold: the face-missing line takes over
        self.send(sim, "absent", mode="say", episode="1-2", identity=ident(face="mismatch", fe=1))
        await self.tick(sim, 3, step=0.25)
        self.assertIn(self.face_said(sim)[0], FIXED_LINES["first"])
        self.assertIsNotNone(sim.interview._ident.ident.media_since)  # identity suspended
        said = len(self.ident_said(sim))
        await self.beat(sim, 30, "absent", mode="say", episode="1-2", identity=ident(face="mismatch", fe=1))
        self.assertEqual(len(self.ident_said(sim)), said)  # no identity line while the face is missing
        self.send(sim, "present", mode="say", episode="1-2", identity=ident(face="mismatch", fe=1))
        await self.tick(sim, 6, step=0.5)
        self.assertGreater(ep.suspended - suspended, 25.0)  # the cap is not charged for the episode



# ======================================================================== review round: B-G


def held_rows(case: Any, sim: SimpleNamespace) -> list[dict]:
    return [row for row in case.rows(sim) if row.get("kind") == "candidate_held"]


class TestEveryHeldTurnIsRecorded(IdentCase):
    """B: every turn an identity hold keeps from an answer is a ``candidate_held`` row (so it is
    never scored), and none of them is answered: in the cut, during her first line, and every
    extra reply in a voice or lips window."""

    QUESTION = "Tell me about a time you had to persuade a customer to change their mind."

    async def test_turns_in_the_cut_and_during_her_first_face_line_are_held_and_recorded(self) -> None:
        sim = await self.boot_ident("on", session="queue")
        await self.in_icebreaker(sim)
        session, interview = sim.session, sim.interview
        session.held.add(self.QUESTION)
        session.held.update(r1_script.IDENTITY_LINES["face"]["first"])
        task = asyncio.ensure_future(
            interview._say_text(self.QUESTION, interruptible=True, marker="L-TEST-Q", voice=INTERVIEWER)
        )
        await self.settle()
        self.ipacket(sim, face="mismatch", fe=1)
        await self.tick_until(sim, lambda: interview._ident.holding, step=0.1, limit=3, what="the hold")
        self.assertEqual(self.ident_said(sim), [])  # the cut: her line has not started yet
        in_cut = await self.candidate(sim, "Sorry, could you say the question again please?")
        await self.tick_until(sim, lambda: bool(self.ident_said(sim)), step=0.1, limit=3, what="her first line")
        during_line = await self.candidate(sim, "Yes it is me, I only moved my chair a little.")
        self.assertFalse(in_cut)
        self.assertFalse(during_line)
        rows = held_rows(self, sim)
        self.assertEqual(len(rows), 2, rows)
        self.assertEqual({row["episode_id"] for row in rows}, {"id-face-1-1"})
        history = [item.get("text") for item in interview._history]
        self.assertNotIn("Sorry, could you say the question again please?", history)
        self.assertNotIn("Yes it is me, I only moved my chair a little.", history)
        session.held.clear()
        session.release()
        await self.ibeat(sim, 5, face="mismatch", fe=1)
        await self.until(task.done, 10)

    async def test_extra_replies_in_a_voice_or_lips_window_are_recorded_when_held(self) -> None:
        cases = {
            "voice": dict(voice="mismatch", ve=1, vn=4),
            "lips": dict(lips="still", le=1, ln=6),
        }
        for kind, packet_kwargs in cases.items():
            with self.subTest(kind=kind):
                sim = await self.boot_ident("on")
                await self.in_icebreaker(sim)
                self.ipacket(sim, **packet_kwargs)
                await self.ibeat(sim, 2, step=0.25, **packet_kwargs)
                self.assertEqual(len(self.ident_said(sim)), 1)
                before = len(held_rows(self, sim))
                texts = [
                    "Yes that is me, sorry, the line is a bit noisy here.",
                    "And just to add, nobody else is in the room with me.",
                    "Shall we carry on with the question you asked before?",
                ]
                answered = []
                for text in texts:  # back to back, inside the window
                    answered.append(await self.candidate(sim, text))
                rows = held_rows(self, sim)[before:]
                self.assertFalse(answered[0])  # the reply to her line is held
                # every held reply is recorded, and none recorded was answered
                self.assertEqual(len(rows), answered.count(False), (answered, rows))
                self.assertEqual({row["episode_id"] for row in rows}, {f"id-{kind}-1-1"})
                history = [item.get("text") for item in sim.interview._history]
                for text, was_answered in zip(texts, answered):
                    self.assertEqual(text in history, was_answered, text)
                await self.stop(sim)


class TestIdentityFailuresOnTheFacePath(IdentCase):
    """C: an exception in the identity branch of the face playout path is identity's failure (its
    counter only); three switch identity off while the face-missing lines still work."""

    LINE = "Tell me what you enjoy most about talking to customers every day."

    async def _line_with_identity_due(self, sim: SimpleNamespace, number: int) -> None:
        session, interview = sim.session, sim.interview
        session.held.add(self.LINE)
        task = asyncio.ensure_future(
            interview._say_text(self.LINE, interruptible=True, marker=f"L-TEST-{number}", voice=INTERVIEWER)
        )
        await self.settle()
        self.ipacket(sim, face="mismatch", fe=number)
        await self.tick(sim, 3, step=0.25)
        session.held.discard(self.LINE)
        session.release()
        await self.until(task.done, 10)
        await self.tick(sim, 1, step=0.25)

    async def _face_lines_still_work(self, sim: SimpleNamespace) -> None:
        self.send(sim, "absent", episode="41-1")
        await self.beat(sim, 6, "absent", episode="41-1")
        self.assertTrue(self.face_said(sim), self.plays(sim))

    async def test_the_playout_branch_raising_counts_on_identity_and_three_switch_it_off(self) -> None:
        sim = await self.boot_ident("on", face="on", session="queue")
        await self.in_icebreaker(sim)
        self.ipacket(sim)  # a say packet: identity is live before the first line
        await self.tick(sim, 0.5, step=0.25)
        interview = sim.interview
        due = interview._ident_due

        def due_never_held_by_the_driver() -> bool:
            due()  # sets or clears the due event as always
            return False  # so only her playing line meets it (the face playout path)

        async def boom(ident: Any) -> None:
            raise RuntimeError("identity branch")

        interview._ident_due = due_never_held_by_the_driver  # type: ignore[method-assign]
        interview._ident_playout_due = boom  # type: ignore[method-assign]
        with capture_r1_logs() as logs:
            for number in (1, 2, 3):
                await self._line_with_identity_due(sim, number)
        failed = [line for line in logs if line.get("error_type") == "r1_identity_failed"]
        self.assertEqual([line.get("schema") for line in failed], ["playout"] * 3)
        self.assertEqual(interview._ident_failures, 3)
        self.assertEqual(getattr(interview, "_face_failures", 0), 0)
        self.assertFalse([line for line in logs if line.get("error_type") == "r1_face_failed"])
        self.assertIsNone(interview._ident_live())
        self.assertEqual(self.ident_said(sim), [])
        await self._face_lines_still_work(sim)
        self.assertEqual(getattr(interview, "_face_failures", 0), 0)

    async def test_an_identity_check_raising_inside_the_playout_is_identity_s_too(self) -> None:
        sim = await self.boot_ident("on", face="on", session="queue")
        await self.in_icebreaker(sim)
        self.ipacket(sim)
        await self.tick(sim, 0.5, step=0.25)
        interview = sim.interview
        may_hold, due = interview._ident_may_hold, interview._ident_due

        def due_never_held_by_the_driver() -> bool:
            due()
            return False  # only the face playout path meets identity

        interview._ident_due = due_never_held_by_the_driver  # type: ignore[method-assign]

        def boom() -> bool:
            # only the face playout's guarded check raises (``_ident_guard``'s lambda calls it)
            if sys._getframe(1).f_code.co_name == "<lambda>":
                raise RuntimeError("identity check")
            return may_hold()

        interview._ident_may_hold = boom  # type: ignore[method-assign]
        with capture_r1_logs() as logs:
            await self._line_with_identity_due(sim, 1)
            await self._line_with_identity_due(sim, 2)
            await self._line_with_identity_due(sim, 3)
        failed = [line for line in logs if line.get("error_type") == "r1_identity_failed"]
        self.assertEqual([line.get("schema") for line in failed], ["playout_may"] * 3)
        self.assertEqual(getattr(interview, "_face_failures", 0), 0)
        self.assertFalse([line for line in logs if line.get("error_type") == "r1_face_failed"])
        self.assertIsNone(interview._ident_live())
        await self._face_lines_still_work(sim)


class TestEpisodeEndsReleaseTheHold(IdentCase):
    """D: the watcher stops asserting (all unknown with ``tmpl`` off), identity absent for the
    silence limit, or a new watcher epoch: the hold is released at once, no thanks is said, and
    nothing carries over."""

    async def _held(self, sim: SimpleNamespace) -> int:
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 3, step=0.25, face="mismatch", fe=1)
        self.assertTrue(sim.interview._ident.holding)
        self.assertFalse(await self.candidate(sim, "Yes it is still me here, honestly."))
        return len(self.ident_said(sim))

    def _no_thanks(self, sim: SimpleNamespace, said: int) -> None:
        later = self.ident_said(sim)[said:]
        self.assertFalse([t for t in later if t in r1_script.IDENTITY_ACK_LINES], later)

    async def test_all_unknown_with_the_template_off_releases_the_hold_at_once(self) -> None:
        sim = await self.boot_ident("on")
        said = await self._held(sim)
        body = ident(face="unknown", voice="unknown", lips="unknown")
        body["tmpl"] = "off"
        self.send(sim, "present", mode=None, identity=body)
        await self.tick(sim, 0.5, step=0.25)
        self.assertFalse(sim.interview._ident.holding)
        self.assertTrue(await self.candidate(sim, "I have worked in retail for three years now."))
        await self.tick(sim, 20, step=0.5)
        self._no_thanks(sim, said)
        self.assertEqual(len(self.ident_said(sim)), said)

    async def test_identity_absent_for_the_silence_limit_ends_the_episode_without_thanks(self) -> None:
        sim = await self.boot_ident("on")
        said = await self._held(sim)
        start = sim.clock.value
        while sim.clock.value - start < ip_packet_silence() + 1.0:  # presence goes on, identity gone
            self.send(sim, "present", mode=None)
            await self.tick(sim, 2, step=0.5)
        self.assertFalse(sim.interview._ident.holding)
        self.assertIsNone(sim.interview._ident.ident.open_episode("face"))
        self._no_thanks(sim, said)
        self.assertTrue(await self.candidate(sim, "I have worked in retail for three years now."))
        # the same watcher episode bad again continues: no second first line (5d01ecc8) ...
        said_now = len(self.ident_said(sim))
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 3, step=0.25, face="mismatch", fe=1)
        self.assertFalse([t for t in self.ident_said(sim)[said_now:]
                          if t in r1_script.IDENTITY_LINES["face"]["first"]])
        # ... while a new watcher episode number is a fresh episode: her first line again
        while sim.interview._ident.ident.open_episode("face") is not None:
            self.send(sim, "present", mode=None)
            await self.tick(sim, 2, step=0.5)
        self.ipacket(sim, face="mismatch", fe=2)
        await self.ibeat(sim, 3, step=0.25, face="mismatch", fe=2)
        self.assertIn(self.ident_said(sim)[-1], r1_script.IDENTITY_LINES["face"]["first"])

    async def test_a_new_watcher_epoch_releases_the_hold_and_carries_nothing_over(self) -> None:
        sim = await self.boot_ident("on")
        said = await self._held(sim)
        self.send(sim, "present", mode=None, epoch=2, identity=ident(fe=0))
        await self.tick(sim, 0.5, step=0.25)
        self.assertFalse(sim.interview._ident.holding)
        self.assertTrue(await self.candidate(sim, "I have worked in retail for three years now."))
        await self.tick(sim, 5, step=0.5)
        self._no_thanks(sim, said)
        self.send(sim, "present", mode=None, epoch=2, identity=ident(face="mismatch", fe=1))
        for _ in range(6):
            await self.tick(sim, 0.5, step=0.25)
            self.send(sim, "present", mode=None, epoch=2, identity=ident(face="mismatch", fe=1))
        self.assertIn(self.ident_said(sim)[-1], r1_script.IDENTITY_LINES["face"]["first"])
        rows = [row for row in self.ident_rows(sim) if row.get("speaker") == "bot"]
        await self.tick(sim, 1)
        self.assertIn("id-face-2-1", {row["episode_id"] for row in self.ident_rows(sim)}, rows)


class TestReadAloudEnds(IdentCase):
    """E: a departure during the read-aloud means nothing more is said into the empty room; speech
    after a 2.5 s pause or past the 35 s ceiling is still the passage until her thanks."""

    def lexy(self, sim: SimpleNamespace) -> list[str]:
        return [text for _at, who, text in sim.transcript if who == "Lexy"]

    async def _reading(self, sim: SimpleNamespace) -> None:
        await self.tick_until(sim, lambda: r1_script.READ_REQUEST in self.lexy(sim), what="the read request")
        sim.interview._user_state = "speaking"
        await self.tick(sim, 2, step=0.5)

    async def test_a_departure_during_the_read_aloud_says_nothing_more(self) -> None:
        sim = await self.boot_ident(None, extra_env={"R1_LEXY_READ_ALOUD": "on"})
        await self._reading(sim)
        said = len(self.lexy(sim))
        sim.interview._user_state = "listening"
        sim.ctx.room.remote_participants.pop(sim.bridge.identity, None)
        sim.ctx.room.emit("participant_disconnected", sim.bridge)
        await self.tick(sim, 120, step=1)  # past the 90 s rejoin grace
        self.assertEqual(self.lexy(sim)[said:], [])  # no fallback, no sentence, no thanks, no goodbye

    async def test_speech_after_the_listening_ended_is_the_passage_until_her_thanks(self) -> None:
        for reading in (8.0, r1_session.READ_CEILING_SECONDS + 2.0):  # a 2.5 s pause / the ceiling
            with self.subTest(reading=reading):
                sim = await self.boot_ident(None, session="queue", extra_env={"R1_LEXY_READ_ALOUD": "on"})
                session, interview = sim.session, sim.interview
                session.held.add(r1_script.READ_THANKS)
                await self._reading(sim)
                generated = len(session.generated)
                await self.tick(sim, reading - 2.0, step=0.5)
                interview._user_state = "listening"
                await self.tick_until(sim, lambda: r1_script.READ_THANKS in self.plays(sim), step=0.5,
                                      limit=10, what="her thanks (held)")
                tail = "and watch the street wake up in the morning light."
                self.assertFalse(await self.candidate(sim, tail))
                self.assertNotIn(tail, [item.get("text") for item in interview._history])
                self.assertEqual(len(session.generated), generated)
                session.held.clear()
                session.release()
                await self.until(lambda: not interview._read_open, 10)
                self.assertFalse(interview._read_open)
                await self.through_agenda(sim)
                answer = "I sold mobile phones at a store in Pune for two years."
                self.assertTrue(await self.candidate(sim, answer))  # the first real answer: a normal turn
                self.assertIn(answer, [item.get("text") for item in interview._history])
                await self.stop(sim)

    async def through_agenda(self, sim: SimpleNamespace) -> None:
        agenda = sim.interview.render_line("L-OPEN-AGENDA-PLAIN")
        await self.tick_until(sim, lambda: agenda in self.lexy(sim), step=0.5, limit=60, what="the agenda")
        await self.played_out(sim)


class TestFirstLineWaitsForAPause(IdentCase):
    """F: her first line waits up to 1.0 s past due for a pause in the candidate's speech; a line
    that is due but blocked does not spin the timer."""

    async def _speaking(self, sim: SimpleNamespace, on: bool) -> None:
        old, new = ("listening", "speaking") if on else ("speaking", "listening")
        sim.session.emit("user_state_changed", SimpleNamespace(old_state=old, new_state=new))
        await self.settle()

    async def test_mid_sentence_she_waits_1_0_s_past_due_then_speaks(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        await self._speaking(sim, True)
        t0 = sim.clock.value
        self.ipacket(sim, face="mismatch", fe=1)
        await self.tick_until(sim, lambda: bool(self.ident_said(sim)), step=0.1, limit=4, what="her first line")
        at = self.ident_timed(sim)[0][0]
        # not at due (1.0 s): she waited for a pause (nominally 2.0 s; the cut wait runs on loop
        # time, which real time can only bring forward, so the bound is loose below, tight above)
        self.assertGreaterEqual(at - t0, 1.5)
        self.assertLessEqual(at - t0, 2.25)  # and no more than 1.0 s past due

    async def test_a_pause_after_due_lets_her_speak_at_once(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        await self._speaking(sim, True)
        t0 = sim.clock.value
        self.ipacket(sim, face="mismatch", fe=1)
        await self.tick(sim, 1.4, step=0.1)
        self.assertEqual(self.ident_said(sim), [])
        await self._speaking(sim, False)
        await self.tick_until(sim, lambda: bool(self.ident_said(sim)), step=0.1, limit=1, what="her first line")
        at = self.ident_timed(sim)[0][0]
        self.assertLessEqual(at - t0, 1.4 + 0.25)

    async def test_a_due_line_blocked_by_the_read_aloud_polls_at_the_hold_pace(self) -> None:
        sim = await self.boot_ident("on", extra_env={"R1_LEXY_READ_ALOUD": "on"})
        interview = sim.interview
        await self.tick_until(sim, lambda: r1_script.READ_REQUEST in [t for _a, _w, t in sim.transcript],
                              what="the read request")
        fires: list[float] = []
        fire = interview._ident_timer_fire

        def fire_spy() -> None:
            fires.append(sim.clock.value)
            fire()

        interview._ident_timer_fire = fire_spy  # type: ignore[method-assign]
        interview._user_state = "speaking"
        self.ipacket(sim, face="mismatch", fe=1)
        start = sim.clock.value
        await self.ibeat(sim, 10, step=0.1, face="mismatch", fe=1)
        self.assertTrue(interview._read_open)
        self.assertEqual(self.ident_said(sim), [])  # never over the read-aloud
        in_window = [at for at in fires if at >= start + 2.0]  # due from about 1 s after the packet
        self.assertLessEqual(len(in_window), 10, fires)  # about once a second, never 10 a second


class TestAReplayIsCutOnce(IdentCase):
    """G: a line said again after an identity hold (here the learner line of the mock call) is not
    cut a second time in the same episode: the next identity line waits for it."""

    async def test_the_replayed_learner_line_plays_to_its_end_through_a_repeat(self) -> None:
        sim = await self.boot_ident("on", session="queue")
        await self.in_icebreaker(sim)
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        await self.played_out(sim)
        session, interview = sim.session, sim.interview
        learner = "Honestly I'm not sure I have the time for a course like this right now."
        session.held.add(learner)  # the first play AND its replay are held until released
        task = asyncio.ensure_future(
            interview._say_text(learner, interruptible=True, marker="L-TEST-LEARNER", voice=LEARNER)
        )
        await self.settle()
        vn = 4
        self.ipacket(sim, voice="mismatch", ve=1, vn=vn)
        await self.tick_until(sim, lambda: self.plays(sim).count(learner) == 2, step=0.25, limit=30,
                              what="the replay")
        interrupts, said = session.interrupts, len(self.ident_said(sim))
        for _ in range(30):  # 30 s past the replay start: a repeat is due on the 15 s cadence
            vn += 2
            self.ipacket(sim, voice="mismatch", ve=1, vn=vn)
            await self.tick(sim, 1, step=0.25)
        self.assertEqual(session.interrupts, interrupts)  # the replay is never cut again
        self.assertEqual(self.plays(sim).count(learner), 2)
        self.assertEqual(len(self.ident_said(sim)), said)  # her next line waits for the replay
        session.held.discard(learner)
        session.release()
        await self.until(task.done, 10)
        for _ in range(10):
            vn += 2
            self.ipacket(sim, voice="mismatch", ve=1, vn=vn)
            await self.tick(sim, 1, step=0.25)
        self.assertGreater(len(self.ident_said(sim)), said)  # then the repeat comes
        self.assertEqual(session.interrupts, interrupts)  # and still nothing of hers was cut again


class TestMediaWaitInsideAHold(IdentCase):
    """A: a hold waits for the media pause at most ``MEDIA_WAIT_S`` (10 s).  The camera off for
    longer than that during a hold: the media pause (due after 5 s) takes over and stays in force;
    only the identity hold may lapse, never the media pause."""

    async def _held_then_camera_off(self) -> tuple[SimpleNamespace, float]:
        sim = await self.boot_ident("on", media="on", mic="on", cam="on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 3, step=0.25, face="mismatch", fe=1)
        self.assertTrue(sim.interview._ident.holding)
        self.media(sim, cam="off")
        return sim, sim.clock.value

    async def test_the_camera_off_for_40_s_in_a_hold_the_media_pause_holds_throughout(self) -> None:
        from tests.test_r1_meet_media import PAUSE_LINES

        sim, off_at = await self._held_then_camera_off()
        interview = sim.interview
        samples = []
        while sim.clock.value - off_at < 40:
            await self.ibeat(sim, 1, step=0.5, face="mismatch", fe=1)
            samples.append((round(sim.clock.value - off_at, 1), interview._media_holding, interview._ident.holding))
        lexy = [t for _a, w, t in sim.transcript if w == "Lexy"]
        self.assertIn(PAUSE_LINES["cam"], lexy)
        # from 8 s on (the pause is due at 5 s and her pause line has played) the media pause holds
        self.assertTrue(all(media for at, media, _i in samples if at >= 8), samples)
        self.assertFalse([t for t in lexy[lexy.index(PAUSE_LINES["cam"]) + 1:] if is_ident(t)])

    async def test_a_media_pause_that_cannot_come_lets_the_identity_hold_lapse_after_10_s(self) -> None:
        sim, off_at = await self._held_then_camera_off()
        interview = sim.interview
        tracker = interview._media
        tracker.pause_due = lambda *a, **k: False  # type: ignore[method-assign]
        tracker.kind_due = lambda *a, **k: False  # type: ignore[method-assign]
        holding = []
        while sim.clock.value - off_at < 14:
            await self.ibeat(sim, 0.25, step=0.25, face="mismatch", fe=1)
            holding.append((round(sim.clock.value - off_at, 2), interview._ident.holding))
        still = [at for at, held in holding if held]
        self.assertTrue(still and max(still) >= r1_identity_episode.MEDIA_WAIT_S - 0.5, holding)
        self.assertLessEqual(max(still), r1_identity_episode.MEDIA_WAIT_S + 0.75, holding)
        self.assertTrue(await self.candidate(sim, "Sorry, my camera just switched itself off."))


# ================================================================== last review round: N1-N3


class TestIdentityLineFailsToStart(IdentCase):
    """N1 (1ea10f2e, 1f61f148): a speech start that fails counts nothing as said, opens no reply
    window and leaves no hold; it is tried again one repeat gap later, and then it is the FIRST line."""

    def fail_identity_starts(self, sim: SimpleNamespace, times: int | None) -> list[float]:
        """Every identity line's start raises (``times`` of them, or all with None)."""
        failed: list[float] = []
        start = sim.interview._start_text

        def start_text(text: str, *, interruptible: bool, marker: str, voice: str) -> Any:
            if marker.startswith("L-IDENT-") and (times is None or len(failed) < times):
                failed.append(sim.clock.value)
                raise RuntimeError("tts start failed")
            return start(text, interruptible=interruptible, marker=marker, voice=voice)

        sim.interview._start_text = start_text  # type: ignore[method-assign]
        return failed

    async def test_a_failed_first_line_holds_nothing_and_returns_as_the_first_line(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        failed = self.fail_identity_starts(sim, 1)
        with capture_r1_logs() as logs:
            self.ipacket(sim, face="mismatch", fe=1)
            await self.ibeat(sim, 3, step=0.25, face="mismatch", fe=1)
            self.assertEqual(len(failed), 1)
            self.assertEqual(self.ident_said(sim), [])
            self.assertFalse(sim.interview._ident.holding)  # no hold left by a line never heard
            self.assertTrue(await self.candidate(sim, "I have worked in retail for three years now."))
            for step in range(100):  # up to 25 s, a packet every 2 s
                if self.ident_said(sim):
                    break
                if step % 8 == 0:
                    self.ipacket(sim, face="mismatch", fe=1)
                await self.tick(sim, 0.25, step=0.25)
            self.assertTrue(self.ident_said(sim), "the line tried again")
        said_at, text = self.ident_timed(sim)[0]
        self.assertIn(text, r1_script.IDENTITY_LINES["face"]["first"])  # the FIRST line, not a repeat
        self.assertGreaterEqual(said_at - failed[0], ip_repeat_low() - 0.3)
        self.assertLessEqual(said_at - failed[0], ip_repeat_high() + 0.5)
        failures = [line for line in logs if line.get("error_type") == "r1_identity_say_failed"]
        self.assertEqual([line.get("error_category") for line in failures], ["first"])
        ep = sim.interview._ident.ident.open_episode("face")
        assert ep is not None
        self.assertEqual((ep.lines["first"], ep.lines["repeat"]), (1, 0))
        await self.tick(sim, 1)
        kinds = [row.get("kind") for row in self.ident_rows(sim) if row.get("speaker") == "bot"]
        self.assertEqual(kinds, ["identity_first"])

    async def test_a_failed_voice_line_opens_no_reply_window(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.fail_identity_starts(sim, 1)
        self.ipacket(sim, voice="mismatch", ve=1, vn=4)
        await self.ibeat(sim, 3, step=0.25, voice="mismatch", ve=1, vn=4)
        self.assertEqual(self.ident_said(sim), [])
        self.assertFalse(sim.interview._ident.holding)
        self.assertTrue(await self.candidate(sim, "Yes that is me, sorry, the line is a bit noisy here."))
        self.assertFalse([row for row in self.rows(sim) if row.get("kind") == "candidate_held"])

    async def test_a_failed_line_says_nothing_else_in_its_place(self) -> None:
        # nothing of hers was cut and no identity line was heard: her last question is not said
        # again (the replay after a hold is for a hold the candidate actually heard)
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        failed = self.fail_identity_starts(sim, 1)
        before = [t for _a, w, t in sim.transcript if w == "Lexy"]
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 4, step=0.25, face="mismatch", fe=1)
        self.assertEqual(len(failed), 1)
        after = [t for _a, w, t in sim.transcript if w == "Lexy"][len(before):]
        self.assertEqual(after, [], after)

    async def test_three_failed_starts_count_on_identity_and_switch_it_off(self) -> None:
        sim = await self.boot_ident("on", face="on")
        await self.in_icebreaker(sim)
        failed = self.fail_identity_starts(sim, None)
        interview = sim.interview
        answered = []
        with capture_r1_logs() as logs:
            self.ipacket(sim, face="mismatch", fe=1)
            for _ in range(4):  # about 60 s: a try about every 15 s
                await self.ibeat(sim, 15, step=0.5, face="mismatch", fe=1)
                answered.append(await self.candidate(sim, "I have worked in retail for three years now."))
        # what the candidate experiences: nothing said, never held, every turn answered
        self.assertEqual(self.ident_said(sim), [])
        self.assertEqual(answered, [True] * 4)
        self.assertGreaterEqual(len(failed), 3, failed)
        self.assertEqual(getattr(interview, "_face_failures", 0), 0)
        self.assertFalse([line for line in logs if line.get("error_type") == "r1_face_failed"])
        # three failures in a row are identity's own failures: identity speech is off
        self.assertGreaterEqual(int(getattr(interview, "_ident_failures", 0) or 0), 3, len(failed))
        self.assertIsNone(interview._ident_live())


class TestCloseSummaryEndedCounts(IdentCase):
    """N2 (cc58f499): the close summary logs how many episodes unknown, a rollback and a new
    epoch ended (log only)."""

    async def test_one_of_each_is_logged_once(self) -> None:
        sim = await self.boot_ident("on")
        await self.in_icebreaker(sim)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 3, step=0.25, face="mismatch", fe=1)
        start = sim.clock.value
        while sim.clock.value - start < ip_packet_silence() + 1.0:  # identity gone: unknown end
            self.send(sim, "present", mode=None)
            await self.tick(sim, 2, step=0.5)
        self.ipacket(sim, face="mismatch", fe=2)
        await self.ibeat(sim, 3, step=0.25, face="mismatch", fe=2)
        body = ident(face="unknown", voice="unknown", lips="unknown")
        body["tmpl"] = "off"
        self.send(sim, "present", mode=None, identity=body)  # rollback
        await self.tick(sim, 0.5, step=0.25)
        self.ipacket(sim, face="mismatch", fe=3)
        await self.ibeat(sim, 3, step=0.25, face="mismatch", fe=3)
        self.send(sim, "present", mode=None, epoch=2, identity=ident())  # a new epoch
        await self.tick(sim, 0.5, step=0.25)
        with capture_r1_logs() as logs:
            sim.interview._ident_close()
        summary = {line.get("schema"): line.get("option_count") for line in logs
                   if line.get("error_type") == "r1_identity_summary"}
        self.assertEqual((summary.get("ended_unknown"), summary.get("ended_rollback"), summary.get("ended_epoch")),
                         (1, 1, 1), summary)


class TestReadTailRowWithoutAStart(IdentCase):
    """N3 (efc7b391): after her thanks, a row with no start time is the passage only if the
    candidate was still speaking when the thanks ended; a row begun before the thanks ended is the
    passage; a row begun after it is a normal answered turn."""

    TAIL = "and watch the street wake up in the morning light."

    async def _thanks_held(self) -> SimpleNamespace:
        sim = await self.boot_ident(None, session="queue", extra_env={"R1_LEXY_READ_ALOUD": "on"})
        sim.session.held.add(r1_script.READ_THANKS)
        await self.tick_until(sim, lambda: r1_script.READ_REQUEST in [t for _a, _w, t in sim.transcript],
                              what="the read request")
        sim.interview._user_state = "speaking"
        await self.tick(sim, 8, step=0.5)
        sim.interview._user_state = "listening"
        await self.tick_until(sim, lambda: r1_script.READ_THANKS in self.plays(sim), step=0.5,
                              limit=10, what="her thanks (held)")
        return sim

    async def _thanks_ends(self, sim: SimpleNamespace) -> None:
        sim.session.held.clear()
        sim.session.release()
        await self.until(lambda: not sim.interview._read_open and sim.interview._read_tail_ms is not None, 10)

    def emit_state(self, sim: SimpleNamespace, new: str) -> None:
        old = "listening" if new == "speaking" else "speaking"
        sim.session.emit("user_state_changed", SimpleNamespace(old_state=old, new_state=new, created_at=time.time()))

    def in_history(self, sim: SimpleNamespace, text: str) -> bool:
        return text in [item.get("text") for item in sim.interview._history]

    async def test_no_start_time_and_still_speaking_at_the_thanks_end_is_the_passage(self) -> None:
        sim = await self._thanks_held()
        sim.interview._user_state = "speaking"  # their reading carries across her thanks (no VAD event)
        await self._thanks_ends(sim)
        self.assertTrue(sim.interview._read_tail_speaking)
        sim.interview._user_state = "listening"
        self.assertFalse(await self.candidate(sim, self.TAIL))
        self.assertFalse(self.in_history(sim, self.TAIL))

    async def test_no_start_time_and_quiet_at_the_thanks_end_is_a_normal_answered_turn(self) -> None:
        sim = await self._thanks_held()
        await self._thanks_ends(sim)
        self.assertFalse(sim.interview._read_tail_speaking)
        answer = "I sold mobile phones at a store in Pune for two years."
        self.assertTrue(await self.candidate(sim, answer))
        self.assertTrue(self.in_history(sim, answer))

    async def test_speech_begun_before_the_thanks_ended_is_the_passage(self) -> None:
        sim = await self._thanks_held()
        self.emit_state(sim, "speaking")  # a real start, before her thanks ends
        self.emit_state(sim, "listening")
        await self.settle()
        await self._thanks_ends(sim)
        self.assertFalse(sim.interview._read_tail_speaking)  # only the start time decides here
        self.assertFalse(await self.candidate(sim, self.TAIL))
        self.assertFalse(self.in_history(sim, self.TAIL))

    async def test_speech_begun_after_the_thanks_ended_is_a_normal_answered_turn(self) -> None:
        sim = await self._thanks_held()
        await self._thanks_ends(sim)
        tail_ms = sim.interview._read_tail_ms
        while int(time.time() * 1000) <= tail_ms:  # a start strictly after the thanks ended
            await asyncio.sleep(0.005)
        self.emit_state(sim, "speaking")
        self.emit_state(sim, "listening")
        await self.settle()
        answer = "I sold mobile phones at a store in Pune for two years."
        self.assertTrue(await self.candidate(sim, answer))
        self.assertTrue(self.in_history(sim, answer))


def ip_repeat_low() -> float:
    import r1_identity_presence

    return r1_identity_presence.REPEAT_S - r1_identity_presence.REPEAT_JITTER_S


def ip_repeat_high() -> float:
    import r1_identity_presence

    return r1_identity_presence.REPEAT_S + r1_identity_presence.REPEAT_JITTER_S


def ip_packet_silence() -> float:
    import r1_identity_presence

    return r1_identity_presence.PACKET_SILENCE_S


if __name__ == "__main__":
    unittest.main()
