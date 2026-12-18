"""Independent tests of design v2 packet A2, the opening: small talk (O3-O5), the read-aloud (O6-O8),
the switches (O1, O2, test 16) and the time credit (O10).

Written from the design (``design-v2.md``), not from the builder's code.  The real driver runs on the
Meet harness of ``test_r1_meet_media`` (manual clock, timed lines).  The real-time waits of the
opening (the reply wait, the read-aloud listening) are shortened by patching their constants only.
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

import r1_script  # noqa: E402
import r1_session  # noqa: E402
from r1_phases import R1Phase  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    capture_r1_logs,
    error_types,
    setUpModule,  # noqa: F401
    tearDownModule,  # noqa: F401
)
from tests.test_r1_meet_media import MediaSim  # noqa: E402

SWITCHES = ("R1_LEXY_SMALL_TALK", "R1_LEXY_READ_ALOUD", "R1_LEXY_IDENTITY_SPEAK")
FAST = {
    "OPEN_SMALL_TALK_WAIT_SECONDS": 0.4,
    "OPEN_SMALL_TALK_LOOK_GRACE_SECONDS": 0.05,
    "READ_START_SECONDS": 0.3,
    "READ_CEILING_SECONDS": 2.0,
    "READ_SENTENCE_CEILING_SECONDS": 0.3,
    "READ_END_QUIET_SECONDS": 0.15,
    "READ_MIN_SPEECH_SECONDS": 0.3,
}


def length(text: str) -> float:
    return max(1.0, len(text.split()) / 2.5)


class OpeningCase(MediaSim):
    async def asyncSetUp(self) -> None:
        await super().asyncSetUp()
        for name, value in FAST.items():
            patcher = mock.patch.object(r1_session, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    async def boot_opening(self, small_talk: str | None, read_aloud: str | None) -> SimpleNamespace:
        env = {}
        if small_talk is not None:
            env["R1_LEXY_SMALL_TALK"] = small_talk
        if read_aloud is not None:
            env["R1_LEXY_READ_ALOUD"] = read_aloud
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in SWITCHES:
            if name not in env:
                os.environ.pop(name, None)
        return await self.boot("on", mic="on", cam="on", timed=True)

    def lexy(self, sim: SimpleNamespace) -> list[str]:
        return [text for _at, who, text in sim.transcript if who == "Lexy"]

    def readtext_writes(self) -> list[str]:
        return [item[1][r1_session.READTEXT_ATTRIBUTE] for item in self.order
                if isinstance(item, tuple) and len(item) == 2 and item[0] == "attributes"
                and r1_session.READTEXT_ATTRIBUTE in item[1]]

    async def wait_said(self, sim: SimpleNamespace, texts: Any, timeout: float = 10.0) -> None:
        wanted = {texts} if isinstance(texts, str) else set(texts)
        await self.until(lambda: any(t in wanted for t in self.lexy(sim)), timeout)
        await self.settle()

    async def reply(self, sim: SimpleNamespace, text: str) -> None:
        sim.transcript.append((round(sim.clock.value, 1), "Candidate", text))
        sim.session.emit("user_input_transcribed", SimpleNamespace(is_final=True, transcript=text))
        await self.settle()

    async def read_out(self, sim: SimpleNamespace, seconds: float) -> None:
        """The candidate reads for ``seconds`` of real time (the session's VAD says speaking)."""
        sim.interview._user_state = "speaking"
        await asyncio.sleep(seconds)
        sim.interview._user_state = "listening"

    async def through_opening(self, sim: SimpleNamespace) -> None:
        await self.until(lambda: sim.interview.machine.phase is R1Phase.ICEBREAKER, 15)
        await self.wait_said(sim, r1_script_line(sim, "L-OPEN-AGENDA-PLAIN"))
        await self.played_out(sim)


def r1_script_line(sim: SimpleNamespace, line_id: str) -> str:
    return sim.interview.render_line(line_id)


class TestSwitchesOff(OpeningCase):
    async def test_unset_off_and_invalid_give_today_s_opening_and_no_readtext(self) -> None:
        for small, read in ((None, None), ("off", "off"), ("yes", "1")):
            with self.subTest(small=small, read=read):
                self.order.clear()
                with capture_r1_logs() as logs:
                    sim = await self.boot_opening(small, read)
                    await self.through_opening(sim)
                    lexy = self.lexy(sim)
                    hi, agenda = r1_script_line(sim, "L-OPEN-HI"), r1_script_line(sim, "L-OPEN-AGENDA-PLAIN")
                    await self.stop(sim)
                self.assertEqual(lexy[:2], [hi, agenda])
                self.assertEqual(self.readtext_writes(), [])
                self.assertEqual(sim.interview.machine._s_credit_total, 0.0)
                invalid = error_types(logs).count("r1_opening_switch_invalid")
                self.assertEqual(invalid, 2 if small == "yes" else 0)


class TestSmallTalk(OpeningCase):
    async def test_order_hi_question_ack_read_request_thanks_agenda(self) -> None:
        sim = await self.boot_opening("on", "on")
        generated = len(sim.session.generated)
        await self.wait_said(sim, r1_script.SMALL_TALK_QUESTIONS)
        await self.reply(sim, "I'm doing well, thank you for asking.")
        await self.wait_said(sim, r1_script.READ_REQUEST)
        await self.read_out(sim, 0.5)
        await self.through_opening(sim)
        lexy = self.lexy(sim)
        hi, agenda = r1_script_line(sim, "L-OPEN-HI"), r1_script_line(sim, "L-OPEN-AGENDA-PLAIN")
        self.assertEqual(lexy[0], hi)
        self.assertIn(lexy[1], r1_script.SMALL_TALK_QUESTIONS)
        self.assertIn(lexy[2], r1_script.SMALL_TALK_ACKS)  # no scene: no compliment
        self.assertEqual(lexy[3:6], [r1_script.READ_REQUEST, r1_script.READ_THANKS, agenda])
        # neither the small-talk reply nor the passage is an answer, a model turn or context
        self.assertEqual(len(sim.session.generated), generated)
        self.assertFalse([item for item in sim.interview._history
                          if "doing well" in str(item.get("text", ""))])
        writes = self.readtext_writes()
        self.assertEqual(len(writes), 2)
        self.assertIn(writes[0], ("p1", "p2", "p3", "p4"))
        self.assertEqual(writes[1], "")

    async def test_negative_reply_gets_the_sorry_line_and_nothing_else(self) -> None:
        sim = await self.boot_opening("on", None)
        await self.wait_said(sim, r1_script.SMALL_TALK_QUESTIONS)
        await self.reply(sim, "Honestly not great, I'm a bit tired today.")
        await self.through_opening(sim)
        lexy = self.lexy(sim)
        self.assertEqual(lexy[2], r1_script.SMALL_TALK_SORRY)
        self.assertEqual(lexy[3], r1_script_line(sim, "L-OPEN-AGENDA-PLAIN"))

    async def test_silence_gets_no_ack_and_no_compliment(self) -> None:
        sim = await self.boot_opening("on", None)
        await self.through_opening(sim)
        lexy = self.lexy(sim)
        self.assertIn(lexy[1], r1_script.SMALL_TALK_QUESTIONS)
        self.assertEqual(lexy[2], r1_script_line(sim, "L-OPEN-AGENDA-PLAIN"))


class TestReadAloud(OpeningCase):
    async def test_ignored_read_one_fallback_of_two_sentences_then_thanks_never_a_second_prompt(self) -> None:
        sim = await self.boot_opening(None, "on")
        await self.through_opening(sim)
        lexy = self.lexy(sim)
        text_id = self.readtext_writes()[0]
        one, two = r1_script.read_sentences(text_id)
        self.assertEqual(lexy[1:6], [r1_script.READ_REQUEST, r1_script.READ_FALLBACK, one, two,
                                     r1_script.READ_THANKS_SHORT])
        self.assertEqual(lexy.count(r1_script.READ_FALLBACK), 1)
        self.assertEqual(lexy.count(r1_script.READ_REQUEST), 1)
        self.assertEqual(self.readtext_writes(), [text_id, ""])

    async def test_readtext_is_cleared_when_the_interview_is_stopped_mid_read(self) -> None:
        sim = await self.boot_opening(None, "on")
        await self.wait_said(sim, r1_script.READ_REQUEST)
        sim.interview._user_state = "speaking"  # reading, never ends on its own before the stop
        await self.settle()
        self.assertEqual(len(self.readtext_writes()), 1)
        await self.stop(sim)
        await self.settle()
        for _ in range(50):
            await asyncio.sleep(0)
        self.assertEqual(self.readtext_writes()[-1], "")

    async def test_the_passage_read_out_is_never_a_reply_or_a_model_turn(self) -> None:
        sim = await self.boot_opening(None, "on")
        generated = len(sim.session.generated)
        await self.wait_said(sim, r1_script.READ_REQUEST)
        sim.interview._user_state = "speaking"
        passage = r1_script.READ_TEXTS[self.readtext_writes()[0]]
        await self.reply(sim, passage)
        await asyncio.sleep(0.4)
        sim.interview._user_state = "listening"
        await self.through_opening(sim)
        self.assertEqual(len(sim.session.generated), generated)
        self.assertFalse([item for item in sim.interview._history if item.get("text") == passage])
        self.assertIn(r1_script.READ_THANKS, self.lexy(sim))


class TestTimeCredit(OpeningCase):
    async def test_the_extras_span_is_credited_to_s_and_the_forced_close_moves(self) -> None:
        sim = await self.boot_opening("on", "on")
        interview = sim.interview
        seen: dict[str, Any] = {}
        credit = interview._opening_credit

        def credit_spy(span: float) -> None:
            handle = interview._forced_close_handle
            seen["before"] = handle.when() if handle is not None else None
            credit(span)
            seen["after"] = interview._forced_close_handle.when()
            seen["loop"] = asyncio.get_running_loop().time()
            seen["remaining"] = interview.machine.remaining_forced_close_seconds()
            seen["span"] = span

        interview._opening_credit = credit_spy  # type: ignore[method-assign]
        await self.wait_said(sim, r1_script.SMALL_TALK_QUESTIONS)
        await self.reply(sim, "Good, thanks.")
        await self.wait_said(sim, r1_script.READ_REQUEST)
        await self.read_out(sim, 0.5)
        await self.through_opening(sim)
        machine = sim.interview.machine
        timed = [(at, text) for at, who, text in sim.transcript if who == "Lexy"]
        q_at = timed[1][0]
        thanks_at, thanks = next((at, t) for at, t in timed if t == r1_script.READ_THANKS)
        span = thanks_at + length(thanks) - q_at
        self.assertAlmostEqual(machine._s_credit_total, span, delta=0.5)
        # the icebreaker has its whole budget: the opening extras cost it nothing
        # the forced close is scheduled again from the S left: moved later by the credited span
        self.assertIsNotNone(seen.get("before"))
        self.assertAlmostEqual(seen["after"] - seen["loop"], seen["remaining"], delta=0.5)
        # (the old handle's loop time cannot be compared: the harness clock is manual, the loop's is not)
        self.assertNotEqual(seen["after"], seen["before"])

    async def test_a_camera_pause_inside_the_small_talk_is_not_credited_twice(self) -> None:
        """O10: the span is credited once; a media pause inside it is already in the pause total."""
        sim = await self.boot_opening("on", None)
        interview = sim.interview
        seen: dict[str, Any] = {}
        credit = interview._opening_credit

        def credit_spy(mark: Any) -> None:
            credit(mark)
            handle = interview._forced_close_handle
            seen["after"] = None if handle is None else handle.when()
            seen["loop"] = asyncio.get_running_loop().time()
            seen["remaining"] = interview.machine.remaining_forced_close_seconds()

        interview._opening_credit = credit_spy  # type: ignore[method-assign]
        await self.wait_said(sim, r1_script.SMALL_TALK_QUESTIONS)
        start = sim.clock.value
        self.media(sim, cam="off")
        await self.tick(sim, 20, step=1)
        self.media(sim, cam="on")
        await self.tick(sim, 3, step=1)
        await self.reply(sim, "Good, thanks.")
        for _ in range(40):
            await self.tick(sim, 1, step=1)
            if machine_in_icebreaker(sim):
                break
        await self.through_opening(sim)
        machine = sim.interview.machine
        timed = [(at, text) for at, who, text in sim.transcript if who == "Lexy"]
        q_at = next(at for at, t in timed if t in r1_script.SMALL_TALK_QUESTIONS)
        agenda_at = next(at for at, t in timed if t == r1_script_line(sim, "L-OPEN-AGENDA-PLAIN"))
        del start
        # everything from the question to the agenda is either credit or pause, counted once
        self.assertLessEqual(machine._s_credit_total + machine._s_pause_total, agenda_at - q_at + 0.5,
                             (machine._s_credit_total, machine._s_pause_total, agenda_at - q_at, timed))
        self.assertGreaterEqual(machine._s_credit_total + machine._s_pause_total, agenda_at - q_at - 0.5)
        # the forced close is scheduled again from the corrected S
        self.assertIsNotNone(seen.get("after"))
        self.assertAlmostEqual(seen["after"] - seen["loop"], seen["remaining"], delta=0.5)


class TestReadAloudAndTheMediaPause(OpeningCase):
    async def test_the_read_aloud_hands_over_to_the_camera_pause_then_listens_again(self) -> None:
        sim = await self.boot_opening(None, "on")
        await self.wait_said(sim, r1_script.READ_REQUEST)
        sim.interview._user_state = "speaking"  # reading has started (keeps the listening open)
        self.media(sim, cam="off")
        await self.tick(sim, 8, step=1)
        # the listening polls every 0.05 s of loop time: give it real time to see the pause
        await self.until(lambda: sim.interview.machine.phase is R1Phase.PAUSED_MEDIA, 3)
        sim.interview._user_state = "listening"
        self.media(sim, cam="on")
        await self.tick(sim, 3, step=1)
        await self.read_out(sim, 0.6)  # the candidate reads after the pause: heard, no fallback
        await self.through_opening(sim)
        lexy = self.lexy(sim)
        self.assertIn(r1_script.READ_THANKS, lexy, lexy)
        self.assertNotIn(r1_script.READ_FALLBACK, lexy)
        self.assertEqual(self.readtext_writes()[-1], "")

    async def test_at_most_three_restarts_then_the_ceiling_holds(self) -> None:
        sim = await self.boot_opening(None, "on")
        await self.wait_said(sim, r1_script.READ_REQUEST)
        sim.interview._user_state = "speaking"  # never quiet: only the ceiling can end the listening
        loop = asyncio.get_running_loop()
        resumed: list[float] = []
        for _ in range(5):
            self.media(sim, cam="off")
            await self.tick(sim, 8, step=1)
            self.media(sim, cam="on")
            await self.tick(sim, 3, step=1)
            resumed.append(loop.time())
            if r1_script.READ_THANKS in self.lexy(sim):
                break
        await self.until(lambda: r1_script.READ_THANKS in self.lexy(sim), 10)
        ended = loop.time()
        sim.interview._user_state = "listening"
        # restarts 4 and 5 did not start the listening again: it ends a ceiling after restart 3
        self.assertLessEqual(ended - resumed[min(2, len(resumed) - 1)],
                             r1_session.READ_CEILING_SECONDS + 1.5, (resumed, ended))


def machine_in_icebreaker(sim: SimpleNamespace) -> bool:
    return sim.interview.machine.phase is R1Phase.ICEBREAKER


if __name__ == "__main__":
    unittest.main()
