"""No time pressure for structured Lexy interviews: the real session (``r1_structured_session.py``).

Rulings ``rulings-notime.md`` R1 and the voice items of R5, at session level:

* R1.10  a structured session's worker residency is 4680 s and its forced close is at S = 4380, by a
         subclass override (no edit to ``r1_session.py``, ``r1_phases.py``, ``r1_stages.py``); the
         role-play keeps 2160 / 1920 and never builds the structured objects (R5 g).
* R1.11  the agenda the candidate hears is the estimate, rounded up and capped at 60, whatever the
         context's retired ``max_minutes`` says.
* R1.5   (d) a candidate who never stops is cut in on once near 60:00 with ``S-TIME-UP``, then the TA's
         closing note and the goodbye; the session settles ``complete`` with a final ledger whose
         ``end_reason`` is ``time``; the residency and the forced close never fire first.
* R1.5   (c) a candidate who answers at length reaches the landing near 60:00: nothing more is asked in
         the main part, ``S-TIME-SHORT`` once, the closing topic, the closing once.

The real ``R1Interview`` machinery runs on the harness of ``test_r1_structured_session`` (manual clock,
fake LiveKit session, scripted model).  Bare CI has no livekit-agents: the module is skipped there by
the same ``setUpModule`` guard (imported from ``test_r1_structured_session``) and runs in the r1-sdk
suite.

Written by the independent test writer from the rulings and from main at 8b6f4fee8 (the builder's
worktree was not read).  Tests of NEW rules fail on main (a 30-minute timed engine, 2160 / 1920).

=====================================================================================================
ASSUMPTIONS (names the rulings do not fix).  Align with the builder here; the assertions stay.

* The structured session's phase machine carries the structured timing profile:
  ``interview.machine.timing_profile.forced_close_sec == 4380`` and ``.residency_sec == 4680`` (design
  4.2: ``STRUCTURED_TIMING = dataclasses.replace(LEGACY_TIMING, ...)`` passed to ``R1PhaseMachine``).
* The residency deadline is still the base class's ``_residency_handle`` (an ``asyncio`` timer handle,
  scheduled by ``_schedule_residency_deadline``, which the structured class overrides) and the forced
  close is ``_forced_close_handle``; ``_residency_expired`` and ``_forced_close_due`` are the flags they
  set (all four exist on main).
* The first Lexy line in the transcript (``L-OPEN-HI``) is where ``mark_first_line`` starts the stop
  clock; the session reads ``CLOSING_RESERVE_SECONDS`` and ``HARD_CAP_MARGIN_SECONDS`` from the conductor
  (unchanged on main) for the hard deadline.
=====================================================================================================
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

import r1_session  # noqa: E402
from r1_session import R1Interview  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    Clock,
    FakeContext,
    FakeParticipant,
    FakeSession,
    FakeWriter,
    final_event,
    tearDownModule,  # noqa: F401 - quiet logger
)
from tests.test_r1_structured_session import setUpModule  # noqa: E402,F401 - the SDK guard + quiet logger
from tests.test_r1_structured_session import (  # noqa: E402
    ANSWER,
    CLOSING_NOTE,
    YOUR_QUESTIONS,
    ReviewSim,
    sline,
    structured_context,
    topic,
)

SAFETY_STOP_SECONDS = 3600.0
STRUCTURED_RESIDENCY_SECONDS = 4680.0
STRUCTURED_FORCED_CLOSE_SECONDS = 4380.0
ROLEPLAY_RESIDENCY_SECONDS = 2160.0
ROLEPLAY_FORCED_CLOSE_SECONDS = 1920.0
AGENDA_TEXT = "This interview usually takes about {minutes} minutes."
STRUCTURED_MODULES = (
    "r1_structured_script", "r1_structured_conductor", "r1_structured_estimate", "r1_structured_lines",
    "r1_structured_prompts", "r1_structured_guard", "r1_structured_held", "r1_structured_left",
    "r1_structured_session",
)
ROLEPLAY_CONTEXT = {"first_name": "Asha", "candidate_identity": "candidate", "round_id": "round",
                    "attempt_id": "attempt", "attempt": {}, "settings": {}}
_SECTION_IDS = iter(range(900_000_000, 999_999_999))


def conductor_constant(name: str) -> float:
    import r1_structured_conductor

    return float(getattr(r1_structured_conductor, name))


def multi_section_context(core: list[dict[str, Any]], *, size: int = 8, **kwargs: Any) -> dict[str, Any]:
    """``structured_context`` puts every main topic in one section (at most 8 parse); this splits them."""
    ctx = structured_context(core=core, **kwargs)
    ctx["structured"]["sections"] = [
        {"id": f"s_{next(_SECTION_IDS):010d}", "title": f"Part {n + 1}", "goal": "", "topics": core[i:i + size]}
        for n, i in enumerate(range(0, len(core), size))
    ]
    return ctx


def clean_env() -> Any:
    """No residency override and no staged role-play: the code's own ceilings are what is tested."""
    patcher = mock.patch.dict(os.environ, {})
    patcher.start()
    for name in ("R1_SESSION_MAX_RESIDENCY_SEC", "R1_STAGED_ROLEPLAY"):
        os.environ.pop(name, None)
    return patcher


class NoTimeSim(ReviewSim):
    async def asyncSetUp(self) -> None:
        await super().asyncSetUp()
        self.addCleanup(clean_env().stop)

    @staticmethod
    def first_at(sim: SimpleNamespace) -> float:
        return next(at for at, who, _t in sim.transcript if who == "Lexy")

    def lexy_after(self, sim: SimpleNamespace, at: float) -> list[tuple[float, str]]:
        return [(t, text) for t, who, text in sim.transcript if who == "Lexy" and t >= at]


# =================================================================================================
# 1. (g) The ceilings: structured 4680 / 4380, role-play 2160 / 1920 (R1.10).
# =================================================================================================
class TestTheStructuredCeilings(NoTimeSim):
    async def test_a_structured_session_has_a_4680_second_residency_and_a_4380_forced_close(self) -> None:
        import r1_stages

        sim = await self.reach_first_topic(core=[topic(), topic()])
        interview = sim.interview
        profile = interview.machine.timing_profile
        self.assertEqual(profile.forced_close_sec, STRUCTURED_FORCED_CLOSE_SECONDS)
        self.assertEqual(profile.residency_sec, STRUCTURED_RESIDENCY_SECONDS)
        loop = asyncio.get_running_loop()
        self.assertIsNotNone(interview._residency_handle, "no residency deadline was scheduled")
        left = interview._residency_handle.when() - loop.time()
        self.assertAlmostEqual(left, STRUCTURED_RESIDENCY_SECONDS - interview.machine.session_elapsed, delta=3.0)
        self.assertIsNotNone(interview._forced_close_handle, "no forced close was scheduled")
        forced = interview._forced_close_handle.when() - loop.time()
        self.assertAlmostEqual(forced, interview.machine.remaining_forced_close_seconds(), delta=3.0)
        self.assertGreater(interview.machine.remaining_forced_close_seconds(), STRUCTURED_FORCED_CLOSE_SECONDS - 120)
        # The shared legacy profile is never changed in place.
        self.assertEqual((r1_stages.LEGACY_TIMING.forced_close_sec, r1_stages.LEGACY_TIMING.residency_sec),
                         (int(ROLEPLAY_FORCED_CLOSE_SECONDS), int(ROLEPLAY_RESIDENCY_SECONDS)))


class TestTheRolePlayCeilingsAreUnchanged(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.addCleanup(clean_env().stop)

    async def test_a_role_play_session_keeps_2160_and_1920_and_builds_no_structured_object(self) -> None:
        from r1_stages import LEGACY_TIMING

        for module in STRUCTURED_MODULES:
            sys.modules.pop(module, None)
        order: list = []
        ctx = FakeContext(order)
        ctx.room.remote_participants["candidate"] = FakeParticipant("candidate")
        interview = R1Interview(ctx, dict(ROLEPLAY_CONTEXT), FakeSession(log=order), FakeWriter(order), clock=Clock())
        self.assertIs(type(interview), R1Interview)
        self.assertIs(interview.machine.timing_profile, LEGACY_TIMING)
        self.assertEqual(interview.machine.remaining_forced_close_seconds(), ROLEPLAY_FORCED_CLOSE_SECONDS)
        self.assertEqual(r1_session.residency_seconds(), ROLEPLAY_RESIDENCY_SECONDS)
        loop = asyncio.get_running_loop()
        interview._schedule_residency_deadline()
        try:
            left = interview._residency_handle.when() - loop.time()
            self.assertAlmostEqual(left, ROLEPLAY_RESIDENCY_SECONDS, delta=1.0)
        finally:
            interview._cancel_deadlines()
        self.assertIsNone(getattr(interview, "_conductor", None))
        for module in STRUCTURED_MODULES:
            self.assertNotIn(module, sys.modules, f"a role-play session imported {module}")


# =================================================================================================
# 2. (k) The agenda the candidate hears (R1.11).
# =================================================================================================
class TestTheAgendaInTheSession(NoTimeSim):
    async def test_the_agenda_says_the_estimate_and_never_the_context_maximum(self) -> None:
        from r1_structured_estimate import estimate_minutes, estimate_structured
        from r1_structured_script import parse_structured_context

        sim = await self.reach_first_topic(core=[topic(), topic()], max_minutes=10)
        total = estimate_structured(parse_structured_context(sim.context)).total_seconds
        minutes = min(estimate_minutes(total), 60)
        self.assertEqual(minutes, 7, "the fixture: 100 s fixed, two light topics and the closing topic")
        said = self.lexy(sim)
        self.assertTrue(any(AGENDA_TEXT.format(minutes=minutes) in text for text in said),
                        f"the agenda did not say the estimate: {said[:4]}")
        self.assertFalse([text for text in said if "10 minutes" in text], "the agenda said the context's maximum")


# =================================================================================================
# 3. (d) The hard cut-in near 60 minutes in the real session (R1.5, design 8.1 test 23).
# =================================================================================================
class TestTheHardCutInNearSixtyMinutes(NoTimeSim):
    async def test_a_candidate_who_never_stops_hears_the_time_up_line_near_sixty_minutes(self) -> None:
        sim = await self.reach_first_topic(core=[topic(), topic()], closing_note=CLOSING_NOTE)
        first_at = self.first_at(sim)
        says: list[tuple[str, bool]] = []
        original = sim.session.say

        def say(text: str, **kwargs: Any) -> Any:
            says.append((text, bool(kwargs.get("allow_interruptions", True))))
            return original(text, **kwargs)

        sim.session.say = say  # type: ignore[method-assign]
        before = len(self.lexy(sim))
        sim.session.emit("user_state_changed", SimpleNamespace(old_state="listening", new_state="speaking"))
        part = 0
        while len(self.lexy(sim)) == before and sim.clock.value < first_at + SAFETY_STOP_SECONDS + 120 \
                and not sim.task.done():
            part += 1
            if part % 5 == 0:
                sim.session.emit("user_input_transcribed",
                                 final_event(f"and then in part {part} we rebuilt the pipeline again"))
            await self.tick(sim, 1)
        self.assertGreater(len(self.lexy(sim)), before, "Lexy never cut in")
        cut_at = [at for at, who, _t in sim.transcript if who == "Lexy"][before]
        hard = SAFETY_STOP_SECONDS - conductor_constant("CLOSING_RESERVE_SECONDS") \
            - conductor_constant("HARD_CAP_MARGIN_SECONDS")
        self.assertGreaterEqual(cut_at - first_at, hard - 3.0,
                                f"Lexy cut in at {cut_at - first_at:.0f} s, before the hard deadline near 60:00")
        self.assertLessEqual(cut_at - first_at, SAFETY_STOP_SECONDS - conductor_constant("CLOSING_RESERVE_SECONDS"))
        # The candidate talks on through the closing (a new final every 5 s) until the session exits.
        while not sim.task.done() and sim.clock.value < cut_at + 180:
            part += 1
            if part % 5 == 0:
                sim.session.emit("user_input_transcribed",
                                 final_event(f"and then in part {part} we rebuilt the pipeline again"))
            await self.tick(sim, 1)
        self.assertTrue(sim.task.done(), f"the session did not exit; last lines: {self.lexy(sim)[-4:]}")
        self.assertEqual(await self.outcome(sim), "complete")
        closing = [text for _at, text in self.lexy_after(sim, cut_at)]
        time_up = sline("S-TIME-UP")
        self.assertIn(closing[0], time_up, f"the cut-in did not start with the time-up line: {closing}")
        self.assertEqual(sum(1 for text in self.lexy(sim) if text in time_up), 1)
        self.assertEqual([flag for text, flag in says if text in time_up], [False], "S-TIME-UP could be cut")
        self.assertTrue(any(CLOSING_NOTE in text for text in closing[1:]), f"no closing note: {closing}")
        goodbye = sim.interview.render_line("L-CLOSE")
        self.assertEqual(self.lexy(sim).count(goodbye), 1)
        self.assertEqual(closing[-1], goodbye)
        self.assertFalse(set(self.lexy(sim)) & sline("S-TIME-SHORT"), "the last-part line before a cut-in")
        last_at = self.lexy_after(sim, cut_at)[-1][0]
        self.assertLessEqual(last_at - first_at, SAFETY_STOP_SECONDS + 30.0, "the goodbye started after 60:30")
        self.assertFalse(sim.interview._forced_close_due, "the forced close fired")
        self.assertFalse(sim.interview._residency_expired, "the residency deadline fired")
        finals = [ledger for _p, ledger, final in self.writer.ledger_posts() if final]
        self.assertEqual(len(finals), 1, "the final ledger was not posted once")
        self.assertEqual(finals[0]["end_reason"], "time")
        open_row = next(row for row in finals[0]["topics"] if row["topic_id"] == self.core[0]["id"])
        self.assertIn("time_cut", open_row["flags"])
        self.assertEqual(open_row["status"], "partial", "the answer in progress was not kept for its topic")


# =================================================================================================
# 4. (c) The landing near 60 minutes with a candidate who answers at length (R1.5, R1.6).
# =================================================================================================
class TestTheLandingWithASlowTalker(NoTimeSim):
    ANSWER_SECONDS = 125.0

    async def talk(self, sim: SimpleNamespace, seconds: float) -> None:
        """The candidate talks for ``seconds`` (a final every 4 s), then the turn commits."""
        sim.session.emit("user_state_changed", SimpleNamespace(old_state="listening", new_state="speaking"))
        stop_at = sim.clock.value + seconds
        part = 0
        while sim.clock.value < stop_at and not sim.task.done():
            part += 1
            if part % 4 == 0:
                sim.session.emit("user_input_transcribed",
                                 final_event(f"and in step {part} of that project we measured the results"))
            await self.tick(sim, 1)
        if not sim.task.done():
            await self.say_to_lexy(sim, ANSWER)

    async def test_nothing_more_is_asked_after_the_landing_then_the_wrapup_and_the_closing(self) -> None:
        core = [topic() for _ in range(29)]  # 29 light topics of about 130 s each: more than 60 minutes
        self.quiet()
        self.core = core
        self.ctx_structured = multi_section_context(core)
        sim = await self.boot(meet=False)
        await self.until_said(sim, lambda t: core[0]["question"] in t)
        first_at = self.first_at(sim)
        wrap_reserve = sim.interview._conductor._wrap_reserve()
        landing = SAFETY_STOP_SECONDS - conductor_constant("CLOSING_RESERVE_SECONDS") - wrap_reserve
        answered = 0
        while not sim.task.done() and sim.clock.value < first_at + SAFETY_STOP_SECONDS + 300:
            transcript = sim.transcript
            last_candidate = max((i for i, (_a, who, _t) in enumerate(transcript) if who == "Candidate"), default=-1)
            pending = [text for i, (_a, who, text) in enumerate(transcript)
                       if who == "Lexy" and i > last_candidate and text.rstrip().endswith("?")]
            if not pending:
                await self.tick(sim, 1)
                continue
            question = pending[-1]
            if YOUR_QUESTIONS in question or "anything else" in question.lower():
                await self.say_to_lexy(sim, "No, that's all, thank you.")
                continue
            now = sim.clock.value - first_at
            seconds = self.ANSWER_SECONDS
            if now < landing < now + seconds + 5:
                # End this answer just after the landing point, well before the hard deadline, so the
                # turn boundary (not the cut-in) decides what comes next.
                seconds = max(5.0, landing + 10.0 - now)
            await self.talk(sim, seconds)
            answered += 1
        self.assertTrue(sim.task.done(), f"the interview never ended; last lines: {self.lexy(sim)[-4:]}")
        self.assertEqual(await self.outcome(sim), "complete")
        lexy = [(at - first_at, text) for at, who, text in sim.transcript if who == "Lexy"]
        short = [at for at, text in lexy if text in sline("S-TIME-SHORT")]
        self.assertEqual(len(short), 1, f"S-TIME-SHORT said {len(short)} times")
        self.assertGreaterEqual(short[0], landing - 1.0, f"the landing came at {short[0]:.0f} s, before {landing:.0f} s")
        self.assertLessEqual(short[0], SAFETY_STOP_SECONDS)
        for t in core:
            asks = [at for at, text in lexy if t["question"] in text]
            for at in asks:
                self.assertLess(at, short[0], f"a main-interview question after the landing: {t['question']}")
        wrap_asks = [at for at, text in lexy if YOUR_QUESTIONS in text]
        self.assertTrue(wrap_asks and wrap_asks[0] > short[0], "the closing topic did not follow the last-part line")
        said = [text for _at, text in lexy]
        self.assertFalse(set(said) & (sline("S-TIME-UP") | sline("S-TOPIC-TIME")))
        goodbye = sim.interview.render_line("L-CLOSE")
        self.assertEqual(said.count(goodbye), 1)
        self.assertEqual(said[-1], goodbye)
        self.assertEqual(sum(1 for text in said if CLOSING_NOTE in text), 1)
        self.assertLessEqual(lexy[-1][0], SAFETY_STOP_SECONDS + 30.0)
        self.assertFalse(sim.interview._forced_close_due, "the forced close fired")
        self.assertFalse(sim.interview._residency_expired, "the residency deadline fired")
        finals = [ledger for _p, ledger, final in self.writer.ledger_posts() if final]
        self.assertEqual(len(finals), 1)
        ledger = finals[0]
        self.assertEqual(ledger["end_reason"], "time")
        rows = {row["topic_id"]: row for row in ledger["topics"]}
        skipped = [t for t in core if rows[t["id"]]["status"] == "skipped_time"]
        self.assertTrue(skipped, "no main topic was left for the landing (the scenario is too short)")
        asked = [t for t in core if any(t["question"] in text for text in said)]
        self.assertEqual(len(asked) + len(skipped), len(core), "a topic was neither asked nor skipped for time")
        for t in asked:
            self.assertIn(rows[t["id"]]["status"], ("covered", "partial"), t["id"])
        self.assertEqual(ledger["pacing"], {"effective_minutes": 30, "downgrades": 0, "skipped_for_time": len(skipped)})
        self.assertGreater(answered, 20)


if __name__ == "__main__":
    unittest.main()
