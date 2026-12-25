"""No time pressure for structured Lexy interviews: the conductor (``r1_structured_conductor.py``), pure.

The owner (2026-12-25): no timing pressure; every topic at its full follow-up level however long it
takes; only a fixed 60-minute safety stop for a call that never ends.  The orchestrator's rulings
(``rulings-notime.md``, R1 and the voice items of R5) are the contract these tests encode:

* R1.1  one constant ``SAFETY_STOP_SECONDS = 3600.0`` replaces ``script.max_seconds`` in the limits; it
        runs on WALL time since Lexy's first line (holds count); ``interview_seconds`` stays the
        interview clock (holds excluded).
* R1.2/3 no downgrade, no topic skipped ahead of time, no ``S-TOPIC-TIME``, no 2x backstop.
* R1.4  before the landing the follow-up level alone bounds a topic, at any minute.
* R1.5  the landing: at a boundary where ``remaining() <= 0`` nothing more is asked in the main part,
        ``S-TIME-SHORT`` once when a wrap-up question follows, then the wrap-up and the closing; a
        candidate still talking at the hard deadline gets ``S-TIME-UP`` and the closing.
* R1.6  at the landing an open topic with no answer is ``skipped_time`` + ``time_cut``; with an answer
        ``partial`` + ``time_cut``; unasked topics ``skipped_time``; a confirmed must-have fail keeps
        ``end_reason`` ``gate_failed``.
* R1.7  holds unchanged.   R1.8  at most 2 give-backs of a cut follow-up per topic.
* R1.9  ``pacing == {effective_minutes: 30, downgrades: 0, skipped_for_time: n}``; a 20-minute ledger
        parses under the OLD API bounds.
* R1.11 ``S-AGENDA`` says the estimate ("This interview usually takes about {minutes} minutes."),
        rounded up and capped at 60; ``S-TIME-UP`` is "Thank you. We've reached the end of our time today."

Written by the independent test writer from the rulings and from main at 8b6f4fee8 (the builder's
worktree was not read).  Tests of NEW rules fail on main's engine (a 30-minute timed engine); tests of
unchanged rules may pass there.  Pure: bare python, no LiveKit SDK.  The helpers (scripts, judge
readings, the manual-clock driver) are imported from ``test_r1_structured_conductor``.

=====================================================================================================
ASSUMPTIONS (names the rulings do not fix).  Align with the builder here; the assertions stay.

* The stop clock is wall time since ``Conductor.mark_first_line()`` (the session calls it just before
  ``L-OPEN-HI``).  These tests build the conductor at clock 0 and call ``mark_first_line()`` at once, so
  wall since the first line is the manual clock's value; holds are ``pause()`` / ``resume()``.  If the
  builder's wall clock is set elsewhere (construction, or a new method), adapt ``NRun.__init__`` only.
* The conductor is built as the session builds it: ``residency_seconds=STRUCTURED_RESIDENCY_SECONDS``
  (4680, R1.10) and ``bind_forced_close`` reading the structured forced close (4380 minus S, with S
  taken as wall since the first line).  The conductor's own default ``RESIDENCY_SECONDS`` is not used.
* The reserves that main already has and R1 keeps are read from the module, never hard-coded:
  ``CLOSING_RESERVE_SECONDS``, ``HARD_CAP_MARGIN_SECONDS``, ``TIME_GRACE_SECONDS`` and the wrap-up
  reserve (``Conductor._wrap_reserve()``, else ``WRAP_MIN_SECONDS`` / ``WRAP_EXTRA_SECONDS``).  From
  them: LANDING = 3600 - closing reserve - wrap reserve (``remaining() <= 0`` from here); SOFT =
  LANDING + grace (the deadline of the questions); HARD = 3600 - closing reserve - hard-cap margin.
* Ledger: ``pacing`` has exactly the keys ``effective_minutes`` (always 30), ``downgrades``,
  ``skipped_for_time``.  Clamps follow design section 1.1 (V29, V30, not changed by the rulings):
  topic ``seconds`` and ``interview_seconds`` up to 4800 and truthful below that.
* The lines module keeps the ids ``S-AGENDA`` (placeholder ``{minutes}``), ``S-TIME-SHORT``,
  ``S-TIME-UP``.  ``S-TOPIC-TIME`` may stay defined (R1.11): only that it is never said is tested.
=====================================================================================================
"""
from __future__ import annotations

import json
import math
import re
import sys
import unittest
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parents[1]  # app/voice-livekit
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from tests import test_r1_structured_conductor as base  # noqa: E402
from tests.test_r1_structured_conductor import (  # noqa: E402
    ANSWER_90,
    COVERED,
    FAIL_READING,
    LONG_ANSWER,
    PARTIAL,
    SHORT_ANSWER,
    M,
    context,
    gate_ctx,
    judge,
    norm,
    section,
    topic,
)

# ---- the spec's numbers (rulings R1.1, R1.10) ------------------------------------------------------
SAFETY_STOP_SECONDS = 3600.0
STRUCTURED_RESIDENCY_SECONDS = 4680.0
STRUCTURED_FORCED_CLOSE_SECONDS = 4380.0
RETIRED_MINUTES = 30  # max_minutes / effective_minutes, retired in place (R1.9, R2.1)
CAPS = {"minimal": 1, "probing": 2, "deep_dive": 4}  # unchanged follow-up maximum per level
MINIMUMS = {"minimal": 0, "probing": 1, "deep_dive": 2}  # unchanged minimum, now at any minute (R1.4)
TIME_LINES = ("S-TIME-SHORT", "S-TIME-UP", "S-TOPIC-TIME")
AGENDA_TEXT = "This interview usually takes about {minutes} minutes."
TIME_UP_TEXT = "Thank you. We've reached the end of our time today."
CLOSING_NOTE = "Thank you for talking with me about the platform role."
FIXTURE = HERE.parent / "api" / "src" / "lib" / "r1" / "structured" / "__fixtures__" / "estimate-cases.json"


def conductor_module() -> Any:
    return base._import(base.CONDUCTOR_MODULE)


def constant(name: str) -> float:
    value = getattr(conductor_module(), name, None)
    if value is None:
        raise AssertionError(f"{base.CONDUCTOR_MODULE}.{name} is gone; the rulings keep it (R1, attack S1)")
    return float(value)


class NRun(base.Run):
    """The neighbouring ``Run`` driver with the conductor built as the structured session builds it,
    the first line at clock 0, and the clock time of every move kept (``timed``)."""

    def __init__(self, ctx: dict[str, Any], *, pre: float = 0.0, track: bool = False) -> None:
        self.ctx = ctx
        self.clock = base.Clock()
        self.c = conductor_module().Conductor(
            base.parse_script(ctx), clock=self.clock, first_name="Asha", worker_started_at=0.0,
            residency_seconds=STRUCTURED_RESIDENCY_SECONDS, track_delivery=track,
        )
        self.c.mark_first_line()  # Lexy's first line: wall since the first line = the clock's value
        self.c.bind_forced_close(lambda: STRUCTURED_FORCED_CLOSE_SECONDS - self.clock.value)
        self.moves: list[M] = []
        self.index = 0
        self.ended: str | None = None
        self.timed: list[tuple[float, M]] = []
        self.delivered_moves: list[M] = []
        # ``pre``: the interview before the first topic took this long (the opening ran long), so the
        # first topic is asked at ``pre`` seconds after Lexy's first line.
        self.clock.advance(pre)

    def _keep(self, moves: Any) -> list[M]:
        got = super()._keep(moves)
        self.timed.extend((self.clock.value, move) for move in got)
        return got

    say_all = base.DRun.say_all  # delivery tracking (``track=True``), as the session would

    # ---- the landing's numbers, from the module's own reserves
    def wrap_reserve(self) -> float:
        reserve = getattr(self.c, "_wrap_reserve", None)
        if callable(reserve):
            return float(reserve())
        module = conductor_module()
        wrap = sum(t["estimate_seconds"] for t in self.ctx["structured"]["wrapup"]["topics"])
        return max(float(module.WRAP_MIN_SECONDS), float(wrap)) + float(module.WRAP_EXTRA_SECONDS)

    def landing(self) -> float:
        return SAFETY_STOP_SECONDS - constant("CLOSING_RESERVE_SECONDS") - self.wrap_reserve()

    def soft(self) -> float:
        return self.landing() + constant("TIME_GRACE_SECONDS")

    @staticmethod
    def hard_point() -> float:
        return SAFETY_STOP_SECONDS - constant("CLOSING_RESERVE_SECONDS") - constant("HARD_CAP_MARGIN_SECONDS")

    # ---- readings
    def times_of(self, line_id: str) -> list[float]:
        return [at for at, m in self.timed if m.line == line_id]

    def ask_times(self, t: dict[str, Any]) -> list[float]:
        return [at for at, m in self.timed if m.kind == "ta" and m.text and t["question"] in m.text]

    def follow_up_times(self, t: dict[str, Any]) -> list[float]:
        return [at for at, m in self.timed if m.kind == "worded" and m.purpose == "follow_up" and m.topic == t["id"]]

    def finish_times(self) -> list[float]:
        return [at for at, m in self.timed if m.kind == "end"]


class NoTimeCase(unittest.TestCase):
    def run_at(self, ctx: dict[str, Any], *, pre: float = 0.0) -> NRun:
        run = NRun(ctx, pre=pre)
        run.start()
        return run

    def assertNoTimeLine(self, run: NRun, upto: float | None = None) -> None:
        said = [(at, m.line) for at, m in run.timed if m.line in TIME_LINES and (upto is None or at < upto)]
        self.assertEqual(said, [], f"a time line was said: {said}")


def light_core(n: int) -> list[dict[str, Any]]:
    return [topic() for _ in range(n)]


def sections_of(topics: list[dict[str, Any]], size: int) -> list[dict[str, Any]]:
    return [section(*topics[i:i + size]) for i in range(0, len(topics), size)]


def rated_rows(run: NRun) -> list[dict[str, Any]]:
    return [row for row in run.ledger()["topics"] if row["block"] in ("qualify", "core")]


def cut_short_floor_refuses(rows: list[dict[str, Any]]) -> bool:
    """The API's cut-short floor (``scorecard.ts``, step 4), mirrored: ``skipped_time`` and
    ``skipped_gate`` leave ``eligible``; covered, partial and declined count as answered."""
    eligible = [row for row in rows if row["status"] not in ("skipped_time", "skipped_gate")]
    answered = [row for row in eligible if row["status"] in ("covered", "partial", "declined")]
    return bool(eligible) and len(answered) * 2 < len(eligible)


# =================================================================================================
# 0. One constant, one line text (R1.1, R1.11).
# =================================================================================================
class TestTheSafetyStopAndTheLines(unittest.TestCase):
    def test_the_conductor_names_one_safety_stop_of_3600_seconds(self) -> None:
        module = conductor_module()
        self.assertEqual(getattr(module, "SAFETY_STOP_SECONDS", None), 3600.0, "R1.1: SAFETY_STOP_SECONDS = 3600.0")
        source = (HERE / f"{base.CONDUCTOR_MODULE}.py").read_text(encoding="utf-8")
        # The API's parity test reads this literal line (design 1.5).
        self.assertRegex(source, r"(?m)^SAFETY_STOP_SECONDS = 3600\.0\b")

    def test_the_agenda_line_says_an_estimate(self) -> None:
        lines = base._import("r1_structured_lines")
        self.assertEqual(lines.render("S-AGENDA", {"minutes": "27"}), AGENDA_TEXT.format(minutes=27))

    def test_the_time_up_line_is_the_rulings_text(self) -> None:
        lines = base._import("r1_structured_lines")
        self.assertEqual(lines.render("S-TIME-UP"), TIME_UP_TEXT)
        self.assertIn("S-TIME-UP", lines.UNINTERRUPTIBLE)

    def test_the_last_part_line_is_still_there_and_cannot_be_cut(self) -> None:
        lines = base._import("r1_structured_lines")
        self.assertIn("S-TIME-SHORT", lines.LINES)
        self.assertIn("S-TIME-SHORT", lines.UNINTERRUPTIBLE)

    def test_the_lines_pin_matches_the_lines(self) -> None:
        lines = base._import("r1_structured_lines")
        self.assertEqual(lines.lines_digest(), lines.STRUCTURED_LINES_SHA256, "a spoken line changed without its pin")


# =================================================================================================
# 1. (a) The follow-up minimums at minute 45 and minute 55 (R1.4).
# =================================================================================================
class TestFollowUpLevelsLateInTheInterview(NoTimeCase):
    MINUTES = (45, 55)

    def topic_at(self, minute: int, kind: str, depth: str, reading: dict[str, Any], *, text: str = LONG_ANSWER,
                 after: float = 10.0) -> tuple[NRun, dict[str, Any], dict[str, Any]]:
        t, nxt = topic(kind, depth), topic()
        run = self.run_at(context(sections=[section(t, nxt)]), pre=minute * 60.0)
        self.assertEqual(run.ask_times(t), [minute * 60.0], f"the topic was not asked at minute {minute}")
        run.answer_topic(t, reading, text=text, after=after)
        self.assertTrue(run.ask_times(nxt), "the next topic was not asked after this one")
        self.assertNoTimeLine(run)
        return run, t, run.row(t["id"])

    def test_a_deep_dive_with_a_covered_first_answer_gets_exactly_two(self) -> None:
        for minute in self.MINUTES:
            with self.subTest(minute=minute):
                _run, _t, row = self.topic_at(minute, "competency", "deep_dive", COVERED)
                self.assertEqual(row["follow_ups"], 2)
                self.assertEqual(row["depth_used"], "deep_dive")
                self.assertEqual(row["status"], "covered")

    def test_a_deep_dive_with_points_missing_gets_four_never_five(self) -> None:
        for minute in self.MINUTES:
            with self.subTest(minute=minute):
                _run, _t, row = self.topic_at(minute, "competency", "deep_dive", PARTIAL)
                self.assertEqual(row["follow_ups"], 4)
                self.assertEqual(row["depth_used"], "deep_dive")

    def test_a_probing_topic_with_a_covered_first_answer_gets_exactly_one(self) -> None:
        for minute in self.MINUTES:
            with self.subTest(minute=minute):
                _run, _t, row = self.topic_at(minute, "competency", "probing", COVERED)
                self.assertEqual(row["follow_ups"], 1)
                self.assertEqual(row["depth_used"], "probing")

    def test_a_probing_topic_with_a_point_missing_gets_two(self) -> None:
        for minute in self.MINUTES:
            with self.subTest(minute=minute):
                _run, _t, row = self.topic_at(minute, "competency", "probing", PARTIAL)
                self.assertEqual(row["follow_ups"], 2)

    def test_a_light_topic_gets_none_when_covered_and_one_when_thin(self) -> None:
        for minute in self.MINUTES:
            with self.subTest(minute=minute, answer="covered"):
                _run, _t, row = self.topic_at(minute, "competency", "minimal", COVERED)
                self.assertEqual(row["follow_ups"], 0)
            with self.subTest(minute=minute, answer="thin"):
                _run, _t, row = self.topic_at(minute, "competency", "minimal", judge(thin=True), text=SHORT_ANSWER)
                self.assertEqual(row["follow_ups"], 1)

    def test_criteria_topics_get_one_two_two_clarifications_while_unclear(self) -> None:
        unclear = judge(coverage="partial", criteria="unclear")
        for minute in self.MINUTES:
            for depth, expected in (("minimal", 1), ("probing", 2), ("deep_dive", 2)):
                with self.subTest(minute=minute, depth=depth):
                    _run, _t, row = self.topic_at(minute, "criteria", depth, unclear)
                    self.assertEqual(row["follow_ups"], expected)
            with self.subTest(minute=minute, depth="probing", reading="clear yes"):
                _run, _t, row = self.topic_at(minute, "criteria", "probing", judge(criteria="yes"))
                self.assertEqual(row["follow_ups"], 0)

    def test_answers_of_five_minutes_each_still_get_every_follow_up_and_nothing_about_time(self) -> None:
        """Design 8.1 test 6: one deep dive whose answers take 5 minutes each (25 minutes on the topic,
        far past 1.5x and 2x its 420 s estimate) still gets 4 follow-ups."""
        _run, _t, row = self.topic_at(20, "competency", "deep_dive", PARTIAL, after=300.0)
        self.assertEqual(row["follow_ups"], 4)
        self.assertNotEqual(row["status"], "skipped_time")
        self.assertNotIn("time_cut", row["flags"])

    def test_a_warm_up_with_a_thin_answer_at_minute_40_gets_its_one_follow_up(self) -> None:
        warm = topic("open_ended", title="Warm-up", question="How has your week been going so far?")
        core = topic()
        run = self.run_at(context(warmups=[warm], sections=[section(core)]), pre=40 * 60.0)
        got = run.turn("Fine.", judge(coverage="partial", thin=True))
        self.assertEqual(len(run.worded("follow_up", got)), 1, f"no follow-up on a thin warm-up: {run.lines(got)}")
        self.assertNoTimeLine(run)
        run.turn(LONG_ANSWER, COVERED)
        self.assertTrue(run.ask_times(core), "the interview did not go on after the warm-up")
        self.assertEqual(run.row(warm["id"])["follow_ups"], 1)


# =================================================================================================
# 2. (b) A long interview: no time line, no downgrade, no skip (R1.2, R1.3).
# =================================================================================================
class TestNoTimePressureInALongInterview(NoTimeCase):
    def test_a_50_minute_interview_of_slow_answers_has_no_time_line_no_downgrade_no_skip(self) -> None:
        deep = [topic("competency", "deep_dive") for _ in range(5)]
        probing = [topic("competency", "probing") for _ in range(2)]
        core = [*deep, *probing]
        run = self.run_at(context(sections=sections_of(core, 4)))
        run.drive(lambda t: PARTIAL, after=100.0)  # every answer takes 100 s and leaves a point missing
        self.assertEqual(run.ended, "complete")
        self.assertGreaterEqual(run.clock.value, 50 * 60.0, "the scenario must run past 50 minutes")
        self.assertLess(run.clock.value, run.landing(), "the scenario must end before the landing")
        self.assertNoTimeLine(run)
        for t in core:
            row = run.row(t["id"])
            with self.subTest(topic=t["id"], depth=t["depth"]):
                self.assertEqual(row["depth_used"], row["depth_planned"])
                self.assertEqual(row["follow_ups"], CAPS[t["depth"]])
                self.assertNotEqual(row["status"], "skipped_time")
                self.assertNotIn("time_cut", row["flags"])
        ledger = run.ledger()
        self.assertEqual(ledger["pacing"], {"effective_minutes": RETIRED_MINUTES, "downgrades": 0, "skipped_for_time": 0})
        self.assertEqual(ledger["end_reason"], "completed")

    def test_a_script_estimated_at_over_three_hours_is_neither_downgraded_nor_skipped(self) -> None:
        """Design 8.1 test 7: 28 deep dives (196 minutes of estimate) answered quickly: every topic is
        asked at its planned level with its two minimum follow-ups."""
        core = [topic("competency", "deep_dive") for _ in range(28)]
        run = self.run_at(context(sections=sections_of(core, 7)))
        run.drive(lambda t: COVERED, after=10.0)
        self.assertEqual(run.ended, "complete")
        self.assertNoTimeLine(run)
        for t in core:
            row = run.row(t["id"])
            with self.subTest(topic=t["id"]):
                self.assertEqual(row["depth_used"], "deep_dive")
                self.assertEqual(row["follow_ups"], MINIMUMS["deep_dive"])
                self.assertEqual(row["status"], "covered")
        self.assertEqual(run.ledger()["pacing"]["downgrades"], 0)
        self.assertEqual(run.ledger()["pacing"]["skipped_for_time"], 0)

    def test_a_topic_that_takes_35_minutes_keeps_its_follow_ups_and_gets_no_topic_time_line(self) -> None:
        t, nxt = topic("competency", "deep_dive"), topic()
        run = self.run_at(context(sections=[section(t, nxt)]))
        run.answer_topic(t, PARTIAL, after=420.0)  # five answers of seven minutes each
        self.assertEqual(run.row(t["id"])["follow_ups"], 4)
        self.assertNotIn("S-TOPIC-TIME", run.lines())
        self.assertTrue(run.ask_times(nxt))


# =================================================================================================
# 3. (c) The landing near 60 minutes (R1.5, R1.6, R1.9).
# =================================================================================================
class LandingScenario:
    """12 deep dives in two sections and the default closing topic.  Every answer takes 70 s and
    leaves a point missing, so each topic takes 5 answers (350 s): topics 1 to 9 end by 3150 s, topic
    10 is asked at 3150 s and is still open at the landing, topics 11 and 12 are never asked."""

    def __init__(self) -> None:
        self.core = [topic("competency", "deep_dive") for _ in range(12)]
        self.wrap = topic("open_ended", title="Your questions", question="What would you like to ask me about the role?")
        self.run = NRun(context(sections=sections_of(self.core, 6), wrap=[self.wrap], closing_note=CLOSING_NOTE))
        self.run.start()
        self.run.drive(lambda t: PARTIAL, after=70.0)


class TestTheLandingNearSixtyMinutes(NoTimeCase):
    def test_no_time_line_and_no_skip_before_the_landing(self) -> None:
        s = LandingScenario()
        run = s.run
        self.assertNoTimeLine(run, upto=run.landing())
        for t in s.core[:9]:
            row = run.row(t["id"])
            with self.subTest(topic=t["id"]):
                self.assertEqual(row["follow_ups"], 4)
                self.assertEqual(row["depth_used"], "deep_dive")
                self.assertNotIn("time_cut", row["flags"])

    def test_nothing_new_is_asked_in_the_main_part_once_the_time_is_up(self) -> None:
        s = LandingScenario()
        run = s.run
        landing = run.landing()
        for t in s.core:
            for at in [*run.ask_times(t), *run.follow_up_times(t)]:
                with self.subTest(topic=t["id"], at=at):
                    self.assertLess(at, landing, f"asked at {at:.0f} s, after the landing at {landing:.0f} s")
        self.assertFalse(run.ask_times(s.core[10]) or run.ask_times(s.core[11]),
                         "topics 11 and 12 cannot fit before the landing and must never be asked")

    def test_the_last_part_line_is_said_once_then_the_wrapup_question(self) -> None:
        s = LandingScenario()
        run = s.run
        said = run.times_of("S-TIME-SHORT")
        self.assertEqual(len(said), 1, f"S-TIME-SHORT said {len(said)} times")
        self.assertGreaterEqual(said[0], run.landing())
        self.assertLessEqual(said[0], run.soft())
        wrap_asks = run.ask_times(s.wrap)
        self.assertTrue(wrap_asks and wrap_asks[0] >= said[0], "the wrap-up question did not follow the last-part line")
        self.assertNotIn("S-TIME-UP", run.lines())
        self.assertNotIn("S-TOPIC-TIME", run.lines())

    def test_the_interview_closes_once_with_end_reason_time(self) -> None:
        s = LandingScenario()
        run = s.run
        self.assertEqual(run.ended, "complete")
        finishes = run.finish_times()
        self.assertEqual(len(finishes), 1)
        self.assertLessEqual(finishes[0], SAFETY_STOP_SECONDS - constant("CLOSING_RESERVE_SECONDS") + 5.0,
                             "the closing was decided too late to end by 60:00")
        notes = [at for at, m in run.timed if m.text and CLOSING_NOTE in m.text]
        self.assertEqual(len(notes), 1, "the TA's closing note was not said exactly once")
        self.assertEqual(run.ledger()["end_reason"], "time")

    def test_statuses_and_pacing_at_the_landing(self) -> None:
        s = LandingScenario()
        run = s.run
        open_row = run.row(s.core[9]["id"])
        self.assertEqual(open_row["status"], "partial", "an open topic with an answer stays partial (R1.6)")
        self.assertIn("time_cut", open_row["flags"])
        for t in s.core[10:]:
            self.assertEqual(run.row(t["id"])["status"], "skipped_time")
        ledger = run.ledger()
        skipped = sum(1 for row in ledger["topics"] if row["status"] == "skipped_time")
        self.assertEqual(skipped, 2)
        self.assertEqual(ledger["pacing"], {"effective_minutes": RETIRED_MINUTES, "downgrades": 0,
                                            "skipped_for_time": skipped})

    def test_away_from_sixty_minutes_the_wrapup_runs_in_full(self) -> None:
        """Design 8.1 test 9: at minute 55 a wrap-up of two topics runs both topics and three candidate
        questions, then the closing; nothing is said about time."""
        core = topic()
        wrap1 = topic("open_ended", title="Anything to add", question="Is there anything you would like to add?")
        wrap2 = topic("open_ended", title="Your questions", question="What would you like to ask me about the team?")
        run = self.run_at(context(sections=[section(core)], wrap=[wrap1, wrap2], closing_note=CLOSING_NOTE), pre=3270.0)
        self.assertEqual(run.ask_times(core), [3270.0])
        run.turn(LONG_ANSWER, COVERED)
        self.assertTrue(run.ask_times(wrap1), "the first wrap-up topic was not asked")
        run.turn("No, I think I covered everything I wanted to say.", judge())
        self.assertTrue(run.ask_times(wrap2), "the second wrap-up topic was not asked")
        for question in ("What does the team work on?", "How big is the team?", "Who would I report to?"):
            run.turn(question, judge("question_to_lexy", "none"))
        self.assertEqual(run.lines().count("S-THANKS-QUESTIONS"), 1)
        self.assertEqual(run.lines().count("S-ANYTHING-ELSE"), 2)
        self.assertEqual(run.ended, "complete")
        self.assertEqual(run.ledger()["end_reason"], "completed")
        self.assertNoTimeLine(run)

    def test_the_context_maximum_changes_no_move(self) -> None:
        """R1.1: ``script.max_minutes`` is no longer read for pacing or limits.  The same interview at
        minute 25 with a context maximum of 10 and of 30 makes exactly the same moves (the agenda
        included) and the same ledger rows."""
        def one(max_minutes: int) -> tuple[list[tuple[Any, ...]], list[tuple[Any, ...]]]:
            core = [topic("competency", "probing", question=f"Tell me about project number {n}?") for n in range(4)]
            for n, t in enumerate(core):
                t["id"] = f"t_fixedid{n:03d}"
            run = self.run_at(context(sections=[section(*core, title="Projects")], max_minutes=max_minutes),
                              pre=25 * 60.0)
            run.drive(lambda t: PARTIAL, after=40.0)
            moves = [(m.kind, m.line, m.text, m.purpose, m.outcome) for m in run.moves]
            rows = [(r["topic_id"], r["status"], r["follow_ups"], r["depth_used"]) for r in run.ledger()["topics"]]
            return moves, rows

        moves_10, rows_10 = one(10)
        moves_30, rows_30 = one(30)
        self.assertEqual(moves_10, moves_30)
        self.assertEqual(rows_10[:-1], rows_30[:-1])  # the closing topic's id differs between the scripts


# =================================================================================================
# 4. (d) The hard cut-in near 60 minutes (R1.5).
# =================================================================================================
class TestTheHardCutIn(NoTimeCase):
    def test_a_candidate_who_never_stops_is_cut_in_on_once_near_sixty_minutes(self) -> None:
        core = light_core(4)
        run = self.run_at(context(sections=[section(*core)], closing_note=CLOSING_NOTE))
        start = len(run.moves)
        while not run.ended and run.clock.value < SAFETY_STOP_SECONDS + 60:
            run.clock.advance(1)
            run._keep(run.c.tick(candidate_speaking=True))
            if any(m.kind in ("line", "ta", "worded", "end") for m in run.moves[start:]):
                break
        cut = [(at, m) for at, m in run.timed[start:] if m.kind in ("line", "ta", "worded", "end")]
        self.assertTrue(cut, "Lexy never cut in")
        cut_at, first = cut[0]
        self.assertGreaterEqual(cut_at, run.hard_point() - 1.0,
                                f"Lexy talked over the candidate at {cut_at:.0f} s, before the hard deadline")
        self.assertLessEqual(cut_at, SAFETY_STOP_SECONDS - constant("CLOSING_RESERVE_SECONDS"),
                             "the cut-in came too late for the closing to end by 60:00")
        self.assertEqual(first.line, "S-TIME-UP", f"the cut-in did not start with the time-up line: {cut[:3]}")
        if not run.ended:
            run.turn(LONG_ANSWER, COVERED, after=0)  # the answer in progress commits at the cut
        if not run.ended:
            run.drive()
        self.assertEqual(run.lines().count("S-TIME-UP"), 1)
        self.assertNotIn("S-TIME-SHORT", run.lines())
        note = [i for i, m in enumerate(run.moves) if m.text and CLOSING_NOTE in m.text]
        end = [i for i, m in enumerate(run.moves) if m.kind == "end"]
        self.assertEqual(len(note), 1)
        self.assertEqual(len(end), 1)
        self.assertLess(note[0], end[0])
        self.assertEqual(run.ended, "complete")
        self.assertEqual(run.ledger()["end_reason"], "time")
        row = run.row(core[0]["id"])
        self.assertIn("time_cut", row["flags"])
        self.assertNotEqual(row["status"], "unanswered", "our stop was counted as the candidate's silence (R1.6)")


# =================================================================================================
# 5. (e) Our stop never counts against the candidate (R1.6, M5).
# =================================================================================================
class TestOurStopNeverCountsAgainstTheCandidate(NoTimeCase):
    def test_the_cut_short_floor_example_gives_a_verdict(self) -> None:
        """Design 2.3's example with the M5 change.  10 rated topics: 6 reached (3 answered, 3 left
        unanswered by silence), a 7th asked five seconds before the landing and not answered when the
        time runs out, 3 never asked.  The 7th is ours (``skipped_time`` + ``time_cut``): eligible 6,
        answered 3, so the floor gives a verdict."""
        core = light_core(10)
        ctx = context(sections=sections_of(core, 5))
        probe = NRun(ctx)
        landing = probe.landing()
        # t1..t6 take 315 s (three 60 s answers, three 45 s silence ladders): t7 is asked at landing - 5.
        run = self.run_at(ctx, pre=landing - 320.0)
        for n in range(6):
            if n % 2 == 0:
                run.turn(LONG_ANSWER, COVERED, after=60.0)
            else:
                last = 0
                for total in (10, 25, 45):
                    run.clock.advance(total - last)
                    last = total
                    run.silence(total)
        self.assertEqual(run.ask_times(core[6]), [landing - 5.0], "the scenario's timing is off")
        # The candidate asks Lexy something instead of answering (no answer kept), then thinks.
        run.turn("Sorry, before that, what does the team work on day to day?", judge("question_to_lexy", "none"),
                 after=10.0)
        last = 0
        for total in (10, 25):
            run.clock.advance(total - last)
            last = total
            run.silence(total)
        while run.clock.value < run.soft() + 1 and not run.ended:
            run.tick(1.0)
        rows = {row["topic_id"]: row for row in run.ledger()["topics"]}
        self.assertEqual([rows[t["id"]]["status"] for t in core[:6]],
                         ["covered", "unanswered", "covered", "unanswered", "covered", "unanswered"])
        seventh = rows[core[6]["id"]]
        self.assertEqual(seventh["status"], "skipped_time", "an open topic with no answer at the landing (R1.6)")
        self.assertIn("time_cut", seventh["flags"])
        for t in core[7:]:
            self.assertEqual(rows[t["id"]]["status"], "skipped_time")
        self.assertFalse(cut_short_floor_refuses(rated_rows(run)), "our own stop took the verdict away")
        skipped = sum(1 for row in rows.values() if row["status"] == "skipped_time")
        self.assertEqual(skipped, 4)
        self.assertEqual(run.ledger()["pacing"]["skipped_for_time"], skipped)

    def test_a_stop_after_a_confirmed_must_have_fail_keeps_gate_failed(self) -> None:
        ctx, check, _core, wrap = gate_ctx()
        probe = NRun(ctx)
        run = self.run_at(ctx, pre=probe.landing() - 40.0)
        self.assertTrue(run.ask_times(check), "the must-have check was not asked before the landing")
        run.turn(ANSWER_90, FAIL_READING)
        got = run.turn("Yes, that's right.", judge())
        self.assertIn("S-GATE-END", run.lines(got))
        self.assertTrue(run.ask_times(wrap), "the wrap-up question did not follow the gate")
        while not run.ended and run.clock.value < SAFETY_STOP_SECONDS + 60:  # the candidate talks on
            run.clock.advance(1)
            run._keep(run.c.tick(candidate_speaking=True))
        self.assertEqual(run.ended, "complete")
        ledger = run.ledger()
        self.assertEqual(ledger["end_reason"], "gate_failed")
        self.assertEqual(ledger["gate"]["status"], "failed")

    def test_a_candidate_who_asks_to_stop_at_minute_50_keeps_not_reached(self) -> None:
        """Design 8.1 test 20: the candidate's own stop is not ours: unreached topics stay
        ``not_reached`` (never ``skipped_time``) and the reason is ``candidate_end``."""
        a1, a2, a3, a4 = light_core(4)
        run = self.run_at(context(sections=[section(a1, a2, a3, a4)]), pre=50 * 60.0)
        run.answer_topic(a1, COVERED)
        run.turn("I want to stop the interview.", judge("end_request", "none"))
        run.turn("yes, stop", judge("end_request", "none"))
        self.assertEqual(run.ended, "complete")
        self.assertEqual(run.ledger()["end_reason"], "candidate_end")
        for t in (a3, a4):
            self.assertEqual(run.row(t["id"])["status"], "not_reached")
        self.assertEqual(run.ledger()["pacing"]["skipped_for_time"], 0)


# =================================================================================================
# 6. Holds and the wall clock (R1.1, R1.7).
# =================================================================================================
class TestHoldsAndTheStopClock(NoTimeCase):
    def test_holds_count_toward_the_stop_and_the_interview_clock_leaves_them_out(self) -> None:
        """Two four-minute holds do not move the landing (wall time since the first line); the ledger's
        ``interview_seconds`` still leaves them out (R1.1: unchanged)."""
        core = light_core(29)
        run = self.run_at(context(sections=sections_of(core, 8)))

        def holds(r: NRun, step: int) -> None:
            if step in (5, 15):
                r.event("hold_started")
                r.clock.advance(240.0)
                r.event("hold_ended")

        run.drive(lambda t: COVERED, after=120.0, on_turn=holds)
        said = run.times_of("S-TIME-SHORT")
        self.assertEqual(len(said), 1, "the landing did not happen once")
        self.assertGreaterEqual(said[0], run.landing())
        self.assertLessEqual(said[0], run.soft() + 5.0, "the holds stretched the safety stop")
        finish = run.finish_times()[0]
        self.assertAlmostEqual(run.ledger()["interview_seconds"], finish - 480.0, delta=1.0)
        self.assertEqual(run.ledger()["end_reason"], "time")

    def test_a_hold_in_progress_at_the_landing_delays_it_until_the_hold_ends(self) -> None:
        t, nxt = topic("competency", "deep_dive"), topic()
        ctx = context(sections=[section(t, nxt)])
        landing = NRun(ctx).landing()
        run = self.run_at(ctx, pre=landing - 20.0)
        run.turn(LONG_ANSWER, PARTIAL, after=5.0)  # landing - 15: a follow-up, normally
        self.assertEqual(len(run.follow_up_times(t)), 1)
        run.clock.advance(5.0)
        run.event("hold_started")  # landing - 10: the camera goes off
        quiet: list[M] = []
        while run.clock.value < landing + 100.0:
            quiet += run.tick(5.0)
        self.assertEqual([m for m in quiet if m.kind in ("line", "ta", "worded", "end")], [],
                         "Lexy spoke during the hold")
        run.event("hold_ended")
        got = run.tick(0.0)
        self.assertEqual(run.lines(got).count("S-TIME-SHORT"), 1, f"the landing did not run after the hold: {run.lines(got)}")
        self.assertNoTimeLine(run, upto=landing + 100.0)
        self.assertFalse(run.ask_times(nxt), "a new topic was asked after the landing")
        row = run.row(t["id"])
        self.assertEqual(row["status"], "partial")
        self.assertIn("time_cut", row["flags"])
        self.assertEqual(run.lines().count("S-TIME-SHORT"), 1)


# =================================================================================================
# 7. Unchanged rules late in the interview.
# =================================================================================================
class TestUnchangedRulesLate(NoTimeCase):
    def test_the_silence_ladder_at_minute_50(self) -> None:
        a1, a2, a3, a4 = light_core(4)
        run = self.run_at(context(sections=[section(a1, a2, a3, a4)]), pre=50 * 60.0)
        run.answer_topic(a1, COVERED)
        run.clock.advance(10)
        self.assertIn("S-TAKE-TIME", run.lines(run.silence(10)))
        run.clock.advance(15)
        self.assertIn("S-OFFER-REPEAT", run.lines(run.silence(25)))
        run.clock.advance(20)
        got = run.silence(45)
        self.assertEqual(run.row(a2["id"])["status"], "unanswered")
        self.assertTrue(run.asked(a3, got))
        self.assertNoTimeLine(run)


# =================================================================================================
# 8. (j) The give-back bound (R1.8, attack m1).
# =================================================================================================
class TestTheGiveBackBound(NoTimeCase):
    @staticmethod
    def follow_up_owed(run: NRun, t: dict[str, Any]) -> Any:
        for move in run.c.current_prompt():
            m = norm([move])[0]
            if m.topic == t["id"] and (m.purpose == "follow_up" or m.line in ("S-PROBE-MORE", "S-PROBE-EXAMPLE")):
                return move
        return None

    def test_follow_ups_cut_before_they_are_heard_give_back_at_most_twice(self) -> None:
        """The candidate starts talking again before each follow-up begins, every time.  The first two
        cut follow-ups give their count back; the third and later count.  So the topic ends after at
        most 4 + 2 cut follow-ups, never by time."""
        t, nxt = topic("competency", "deep_dive"), topic()
        run = NRun(context(sections=[section(t, nxt)]), track=True)
        run.start()
        run.say_all()
        issued = 0
        counted_after_three: int | None = None
        left = False
        for _ in range(16):
            got = run.turn(LONG_ANSWER, PARTIAL)
            if run.ended or run._left(t, got):
                left = True
                break
            move = self.follow_up_owed(run, t)
            if move is None:
                run.say_all()
                continue
            issued += 1
            token = run.c.heard_token()
            run.c.cut(move, heard_audio=False)  # cut before any of it was heard
            run.c.route_turn(token)  # the next turn is more of the answer
            if issued == 3:
                counted_after_three = run.row(t["id"])["follow_ups"]
        self.assertEqual(counted_after_three, 1, "the third cut follow-up must still count (R1.8)")
        self.assertTrue(left, f"the topic never ended after {issued} cut follow-ups")
        self.assertLessEqual(issued, CAPS["deep_dive"] + 2)
        self.assertLessEqual(run.row(t["id"])["follow_ups"], CAPS["deep_dive"])
        self.assertNoTimeLine(run)


# =================================================================================================
# 9. (k) The agenda says the estimate (R1.11).
# =================================================================================================
def agenda_minutes(run: NRun) -> str | None:
    for at, m in run.timed:
        del at
        if m.line == "S-AGENDA":
            match = re.search(r"about (\d+) minutes", m.text or "")
            return match.group(1) if match else (m.text or "")
    return None


def expected_minutes(total_seconds: float) -> int:
    return min(math.ceil(total_seconds / 60.0), 60)


def fixture_context(script: dict[str, Any]) -> dict[str, Any]:
    """A fixture ``ScriptV1`` as the worker's context block (empty question and section texts filled:
    the estimate does not read them, the worker's parser requires them)."""
    estimate = base._import("r1_structured_estimate")

    def topic_of(t: dict[str, Any]) -> dict[str, Any]:
        return {"id": t["id"], "kind": t["kind"], "title": t["title"], "requirements": t["requirements"],
                "pass_rule": t["pass_rule"], "depth": t["depth"],
                "question": t["question"]["text"] or "Can you tell me about that?", "question_source": "typed",
                "estimate_seconds": estimate.topic_estimate_seconds(t["kind"], t["depth"])}

    ctx = context()
    ctx["structured"].update({
        "intro": {"intro_text": script["intro"]["intro_text"], "small_talk": script["intro"]["small_talk"],
                  "topics": [topic_of(t) for t in script["intro"]["topics"]]},
        "qualifications": [topic_of(t) for t in script["qualifications"]["topics"]],
        "sections": [{"id": s["id"], "title": s["title"] or "Section", "goal": s["goal"],
                      "topics": [topic_of(t) for t in s["topics"]]} for s in script["core"]["sections"]],
        "wrapup": {"topics": [topic_of(t) for t in script["wrapup"]["topics"]],
                   "answer_candidate_questions": script["wrapup"]["answer_candidate_questions"],
                   "closing_note": script["wrapup"]["closing_note"], "answer_lines": []},
    })
    return ctx


class TestTheAgendaSaysTheEstimate(NoTimeCase):
    def test_an_estimate_of_27_minutes_is_said_as_27(self) -> None:
        # Fixed 60 + 10 (one section) + 30 = 100; 3 deep dives 1260, a light competency 90, a light
        # criteria 30, the light closing topic 90: 1570 s, 26.2 minutes, rounded up to 27.
        core = [*(topic("competency", "deep_dive") for _ in range(3)), topic(), topic("criteria")]
        run = self.run_at(context(sections=[section(*core)]))
        self.assertEqual(agenda_minutes(run), "27")
        agenda = [m for m in run.moves if m.line == "S-AGENDA"]
        self.assertEqual(agenda[0].text, AGENDA_TEXT.format(minutes=27))

    def test_an_estimate_over_60_minutes_is_said_as_60(self) -> None:
        core = [topic("competency", "deep_dive") for _ in range(12)]  # 84 minutes of topics
        run = self.run_at(context(sections=sections_of(core, 6)))
        self.assertEqual(agenda_minutes(run), "60")

    def test_the_context_maximum_never_reaches_the_agenda(self) -> None:
        for max_minutes in (10, 30):
            with self.subTest(max_minutes=max_minutes):
                run = self.run_at(context(sections=[section(topic())], max_minutes=max_minutes))
                # 100 fixed + 90 + 90 = 280 s: 5 minutes, whatever the context's maximum says.
                self.assertEqual(agenda_minutes(run), "5")

    def test_the_agenda_equals_the_api_estimate_for_every_shared_fixture(self) -> None:
        self.assertTrue(FIXTURE.is_file(), f"missing shared fixture {FIXTURE}")
        cases = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]
        checked = 0
        for case in cases:
            if not case["script"]["core"]["sections"]:
                continue  # a script with no main interview never reaches a worker (the parser refuses it)
            with self.subTest(case=case["name"]):
                run = self.run_at(fixture_context(case["script"]))
                self.assertEqual(agenda_minutes(run), str(expected_minutes(case["expected"]["total_seconds"])))
                checked += 1
        self.assertGreaterEqual(checked, 15, "too few fixture cases were checked")


# =================================================================================================
# 10. The ledger (R1.9, design 1.1 V29/V30, attack M1).
# =================================================================================================
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
TOPIC_ID_RE = re.compile(r"^t_[a-z0-9]{10}$")


def ledger_problems(ledger: dict[str, Any], *, seconds_max: float, topic_seconds_max: float,
                    effective_required: bool, effective_max: int) -> list[str]:
    """The API's ``LedgerV1`` (``app/api/src/schemas/r1-bots.ts``), mirrored with its bounds as
    parameters: the OLD bounds (main) are 2200 / 1800 / required / 30; the new ones (R2.2) 4800 /
    4800 / optional / 60."""
    problems: list[str] = []

    def check(ok: bool, what: str) -> None:
        if not ok:
            problems.append(what)

    def is_int(value: Any, low: int, high: int) -> bool:
        return isinstance(value, int) and not isinstance(value, bool) and low <= value <= high

    def is_num(value: Any, low: float, high: float) -> bool:
        return isinstance(value, (int, float)) and not isinstance(value, bool) and low <= value <= high

    allowed = {"schema", "bot_version_id", "content_sha", "interview_seconds", "end_reason", "rated_part_reached",
               "gate", "topics", "pacing", "lexy_model_turns"}
    check(set(ledger) <= allowed and set(ledger) >= allowed - {"lexy_model_turns"}, f"keys {sorted(ledger)}")
    check(ledger.get("schema") == 1, "schema")
    check(isinstance(ledger.get("bot_version_id"), str) and bool(UUID_RE.match(ledger["bot_version_id"])), "bot_version_id")
    check(isinstance(ledger.get("content_sha"), str) and bool(re.match(r"^[a-f0-9]{64}$", ledger["content_sha"])), "sha")
    check(is_num(ledger.get("interview_seconds"), 0, seconds_max), f"interview_seconds {ledger.get('interview_seconds')}")
    check(ledger.get("end_reason") in (None, "completed", "time", "gate_failed", "candidate_end", "candidate_left",
                                       "silence", "system"), "end_reason")
    check(isinstance(ledger.get("rated_part_reached"), bool), "rated_part_reached")
    gate = ledger.get("gate") or {}
    check(set(gate) == {"status", "failed_topic_id", "confirmed", "heard"}, "gate keys")
    check(gate.get("status") in ("not_run", "passed", "failed"), "gate status")
    topics = ledger.get("topics") or []
    check(len(topics) <= 30, "topics")
    for row in topics:
        tid = row.get("topic_id")
        check(set(row) == {"topic_id", "block", "status", "question_source", "depth_planned", "depth_used",
                           "follow_ups", "rewordings", "holds", "first_turn", "last_turn", "seconds", "live_gate",
                           "flags"}, f"{tid} keys")
        check(isinstance(tid, str) and bool(TOPIC_ID_RE.match(tid)), f"{tid} id")
        check(row.get("status") in base.STATUSES, f"{tid} status")
        check(is_int(row.get("follow_ups"), 0, 8), f"{tid} follow_ups")
        check(is_int(row.get("rewordings"), 0, 4), f"{tid} rewordings")
        check(is_int(row.get("holds"), 0, 6), f"{tid} holds")
        check(is_num(row.get("seconds"), 0, topic_seconds_max), f"{tid} seconds {row.get('seconds')}")
        check(len(row.get("flags") or []) <= 7 and set(row.get("flags") or []) <= base.TOPIC_FLAGS, f"{tid} flags")
    pacing = ledger.get("pacing") or {}
    keys = {"downgrades", "skipped_for_time", "effective_minutes"}
    check(set(pacing) == keys if effective_required else set(pacing) <= keys and set(pacing) >= keys - {"effective_minutes"},
          f"pacing keys {sorted(pacing)}")
    check(is_int(pacing.get("downgrades"), 0, 30), "downgrades")
    check(is_int(pacing.get("skipped_for_time"), 0, 30), "skipped_for_time")
    if "effective_minutes" in pacing or effective_required:
        check(is_int(pacing.get("effective_minutes"), 10, effective_max), f"effective_minutes {pacing.get('effective_minutes')}")
    turns = ledger.get("lexy_model_turns", [])
    check(isinstance(turns, list) and len(turns) <= 400, "lexy_model_turns")
    return problems


OLD_BOUNDS = {"seconds_max": 2200.0, "topic_seconds_max": 1800.0, "effective_required": True, "effective_max": 30}
NEW_BOUNDS = {"seconds_max": 4800.0, "topic_seconds_max": 4800.0, "effective_required": False, "effective_max": 60}


class TestTheLedger(NoTimeCase):
    def test_pacing_is_retired_in_place(self) -> None:
        run = self.run_at(context(sections=[section(topic(), topic("competency", "probing"))]))
        run.drive(lambda t: COVERED, after=30.0)
        self.assertEqual(run.ledger()["pacing"], {"effective_minutes": RETIRED_MINUTES, "downgrades": 0,
                                                  "skipped_for_time": 0})

    def test_effective_minutes_is_30_whatever_the_context_maximum(self) -> None:
        """Protective reading of R1.9 ("retired in place, like max_minutes"): the key is always 30, so
        a ledger never claims a pace the engine no longer keeps."""
        run = self.run_at(context(sections=[section(topic())], max_minutes=10))
        run.drive(lambda t: COVERED, after=30.0)
        self.assertEqual(run.ledger()["pacing"]["effective_minutes"], RETIRED_MINUTES)

    def test_a_20_minute_ledger_from_the_new_worker_parses_under_the_old_api_bounds(self) -> None:
        core = light_core(18)
        run = self.run_at(context(sections=sections_of(core, 6)))
        run.drive(lambda t: COVERED, after=60.0)
        self.assertEqual(run.ended, "complete")
        ledger = run.ledger()
        self.assertGreater(ledger["interview_seconds"], 18 * 60.0)
        self.assertLessEqual(ledger["interview_seconds"], 22 * 60.0)
        self.assertEqual(ledger_problems(ledger, **OLD_BOUNDS), [])

    def test_a_58_minute_ledger_parses_under_the_new_bounds_and_its_clock_is_truthful(self) -> None:
        s = LandingScenario()
        ledger = s.run.ledger()
        self.assertEqual(ledger_problems(ledger, **NEW_BOUNDS), [])
        finish = s.run.finish_times()[0]
        self.assertGreater(finish, 2200.0)
        self.assertAlmostEqual(ledger["interview_seconds"], finish, delta=1.0)

    def test_a_topic_of_35_minutes_reports_its_seconds(self) -> None:
        t, nxt = topic("competency", "deep_dive"), topic()
        run = self.run_at(context(sections=[section(t, nxt)]))
        run.answer_topic(t, PARTIAL, after=420.0)
        self.assertAlmostEqual(run.row(t["id"])["seconds"], 2100.0, delta=1.0)


if __name__ == "__main__":
    unittest.main()
