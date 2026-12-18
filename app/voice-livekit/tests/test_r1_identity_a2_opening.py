"""Independent tests of design v2 packet A2, the opening: small talk (O3-O5), the read-aloud (O6-O8),
the switches (O1, O2, test 16) and the time credit (O10).

Written from the design (``design-v2.md``), not from the builder's code.  The real driver runs on the
Meet harness of ``test_r1_meet_media`` (manual clock, timed lines) with the shipped constants.  The
opening waits on loop time (the reply wait, the read-aloud listening), so the event loop's clock
follows the manual clock here (``ClockedLoop``): every wait runs on ticks, and no test depends on how
much wall time passes (a condition is waited for, never a fixed sleep).
"""
from __future__ import annotations

import asyncio
import os
import sys
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_script  # noqa: E402
import r1_session  # noqa: E402
from r1_phases import R1Phase  # noqa: E402
from tests import test_r1_meet_media  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    Clock,
    capture_r1_logs,
    error_types,
    setUpModule,  # noqa: F401
    tearDownModule,  # noqa: F401
)
from tests.test_r1_meet_media import MediaSim  # noqa: E402

SWITCHES = ("R1_LEXY_SMALL_TALK", "R1_LEXY_READ_ALOUD", "R1_LEXY_IDENTITY_SPEAK")


def length(text: str) -> float:
    return max(1.0, len(text.split()) / 2.5)


class ClockedLoop:
    """The event loop's clock follows the harness's manual clock.

    Every ``Clock`` the harness makes (one per boot) becomes the loop's clock from then on: loop
    time is real time plus the manual clock's advance, so a loop-time wait of the code (a reply
    wait, the read-aloud listening, the 1.0 s cut wait, the 1.0 s hold poll) ends when the test
    ticks past it.  Real time still passes underneath, so nothing can hang, but it is far below
    every window the tests rely on.  ``until`` waits on a condition with a wall deadline that only
    matters when the test is about to fail."""

    def install_clocked_loop(self) -> None:
        loop = asyncio.get_running_loop()
        real = type(loop).time.__get__(loop)
        state: dict[str, Any] = {"clock": None, "base": 0.0, "carried": 0.0}

        def now() -> float:
            clock = state["clock"]
            moved = 0.0 if clock is None else clock.value - state["base"]
            return real() + state["carried"] + moved

        class LoopClock(Clock):
            def __init__(self) -> None:
                super().__init__()
                state["carried"] = now() - real()  # never backwards when a second sim boots
                state["clock"], state["base"] = self, self.value

        loop.time = now  # type: ignore[method-assign]
        loop.slow_callback_duration = 1e9  # a tick jumps loop time: not a slow callback
        self.addCleanup(lambda: loop.__dict__.pop("time", None))  # type: ignore[attr-defined]
        patcher = mock.patch.object(test_r1_meet_media, "Clock", LoopClock)
        patcher.start()
        self.addCleanup(patcher.stop)  # type: ignore[attr-defined]

    async def until(self, predicate: Callable[[], bool], timeout: float = 10.0) -> None:
        """A condition reached by loop turns only (no tick); the wall deadline is a backstop."""
        deadline = time.monotonic() + timeout
        while not predicate():
            if time.monotonic() > deadline:
                self.fail("condition not reached in time")  # type: ignore[attr-defined]
            await asyncio.sleep(0)

    async def tick_until(self, sim: SimpleNamespace, predicate: Callable[[], bool], *,
                         step: float = 0.25, limit: float = 180.0, what: str = "") -> float:
        """Tick the manual clock until ``predicate``; returns the simulated seconds it took."""
        spent = 0.0
        while True:
            await self.settle()  # type: ignore[attr-defined]
            if predicate():
                return spent
            if spent >= limit:
                self.fail(f"not reached in {limit} simulated seconds: {what}")  # type: ignore[attr-defined]
            await self.tick(sim, step, step=step)  # type: ignore[attr-defined]
            spent += step


class OpeningCase(ClockedLoop, MediaSim):
    async def asyncSetUp(self) -> None:
        await super().asyncSetUp()
        self.install_clocked_loop()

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

    async def readtext_cleared(self) -> None:
        """The attribute pump publishes in its own task: wait for the write, not for a span."""
        await self.until(lambda: self.readtext_writes()[-1:] == [""], 10)

    async def wait_said(self, sim: SimpleNamespace, texts: Any, limit: float = 60.0) -> None:
        wanted = {texts} if isinstance(texts, str) else set(texts)
        await self.tick_until(sim, lambda: any(t in wanted for t in self.lexy(sim)), limit=limit,
                              what=str(sorted(wanted))[:120])

    async def reply(self, sim: SimpleNamespace, text: str) -> None:
        sim.transcript.append((round(sim.clock.value, 1), "Candidate", text))
        sim.session.emit("user_input_transcribed", SimpleNamespace(is_final=True, transcript=text))
        await self.settle()

    async def read_out(self, sim: SimpleNamespace, seconds: float) -> None:
        """The candidate reads for ``seconds`` of the manual clock (the session's VAD says speaking)."""
        sim.interview._user_state = "speaking"
        await self.tick(sim, seconds, step=0.5)
        sim.interview._user_state = "listening"

    async def through_opening(self, sim: SimpleNamespace) -> None:
        await self.tick_until(sim, lambda: sim.interview.machine.phase is R1Phase.ICEBREAKER, what="icebreaker")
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
        await self.read_out(sim, 8.0)  # past the 6 s of speech: no fallback
        await self.through_opening(sim)
        await self.readtext_cleared()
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
        await self.readtext_cleared()
        self.assertEqual(self.readtext_writes(), [text_id, ""])

    async def test_readtext_is_cleared_when_the_interview_is_stopped_mid_read(self) -> None:
        sim = await self.boot_opening(None, "on")
        await self.wait_said(sim, r1_script.READ_REQUEST)
        sim.interview._user_state = "speaking"  # reading, never ends on its own before the stop
        await self.until(lambda: len(self.readtext_writes()) == 1, 10)
        await self.tick(sim, 2, step=0.5)
        self.assertEqual(len(self.readtext_writes()), 1)
        await self.stop(sim)
        await self.readtext_cleared()

    async def test_the_passage_read_out_is_never_a_reply_or_a_model_turn(self) -> None:
        sim = await self.boot_opening(None, "on")
        generated = len(sim.session.generated)
        await self.wait_said(sim, r1_script.READ_REQUEST)
        sim.interview._user_state = "speaking"
        passage = r1_script.READ_TEXTS[self.readtext_writes()[0]]
        await self.reply(sim, passage)
        await self.tick(sim, 8, step=0.5)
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
        await self.read_out(sim, 8.0)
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
        # moved (the old handle's exact loop time also holds the real time that passed: not compared)
        self.assertGreater(seen["after"], seen["before"])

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
        await self.tick_until(sim, lambda: sim.interview.machine.phase is R1Phase.PAUSED_MEDIA,
                              step=0.5, limit=15, what="the camera pause")
        sim.interview._user_state = "listening"
        self.media(sim, cam="on")
        await self.tick(sim, 3, step=0.5)
        await self.read_out(sim, 8.0)  # the candidate reads after the pause: heard, no fallback
        await self.through_opening(sim)
        lexy = self.lexy(sim)
        self.assertIn(r1_script.READ_THANKS, lexy, lexy)
        self.assertNotIn(r1_script.READ_FALLBACK, lexy)
        await self.readtext_cleared()

    async def test_at_most_three_restarts_then_the_ceiling_holds(self) -> None:
        """O7 + V1: each media pause starts the listening again, at most three times; after that the
        35 s ceiling counts from the third restart (a pause in progress still has priority)."""
        sim = await self.boot_opening(None, "on")
        await self.wait_said(sim, r1_script.READ_REQUEST)
        interview = sim.interview
        handed_back: list[float] = []  # the manual clock each time a pause hands the listening back
        handle = interview._media_handle_attention

        async def handle_spy(*args: Any, **kwargs: Any) -> Any:
            result = await handle(*args, **kwargs)
            if interview._read_open:
                handed_back.append(sim.clock.value)
            return result

        interview._media_handle_attention = handle_spy  # type: ignore[method-assign]
        interview._user_state = "speaking"  # never quiet: only the ceiling can end the listening
        for cycle in range(4):
            self.media(sim, cam="off")
            await self.tick_until(sim, lambda: interview.machine.phase is R1Phase.PAUSED_MEDIA,
                                  step=0.5, limit=15, what="the camera pause")
            self.media(sim, cam="on")
            await self.tick_until(sim, lambda n=cycle: len(handed_back) > n, step=0.5, limit=30,
                                  what="the listening handed back")
            self.assertNotIn(r1_script.READ_THANKS, self.lexy(sim), cycle)
        await self.tick_until(sim, lambda: r1_script.READ_THANKS in self.lexy(sim), step=0.5,
                              limit=r1_session.READ_CEILING_SECONDS + 10, what="the thanks")
        interview._user_state = "listening"
        thanks_at = next(at for at, who, t in sim.transcript if who == "Lexy" and t == r1_script.READ_THANKS)
        self.assertEqual(len(handed_back), 4, handed_back)
        third, fourth = handed_back[2], handed_back[3]
        ceiling = r1_session.READ_CEILING_SECONDS
        # the ceiling counts from the third restart, not the fourth
        self.assertLessEqual(thanks_at - third, ceiling + 1.0, (handed_back, thanks_at))
        self.assertGreaterEqual(thanks_at - third, ceiling - 1.0, (handed_back, thanks_at))
        self.assertLess(thanks_at - fourth, ceiling - 1.0, (handed_back, thanks_at))


def machine_in_icebreaker(sim: SimpleNamespace) -> bool:
    return sim.interview.machine.phase is R1Phase.ICEBREAKER


if __name__ == "__main__":
    unittest.main()
