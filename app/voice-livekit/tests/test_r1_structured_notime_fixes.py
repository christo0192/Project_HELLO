"""No time pressure, the two review fixes (``review-voice.md`` findings 1 and 2, the orchestrator's ruling).

F1 (finding 1, fix b).  A ledger post the API refuses with HTTP 400 is posted ONCE more with
    ``interview_seconds`` clamped to 2200 and every topic's ``seconds`` clamped to 1800 (the previous API
    release's bounds); everything else is identical (statuses, flags, ``end_reason``, ``pacing``).  For
    checkpoints and the final ledger.  Only on a 400, only once per post, never a loop; a ledger within
    the old bounds is never re-posted with other values; a failure that is not a 400 is not re-posted
    with clamped values.
F2 (finding 2).  When a media hold or a reconnect ends and the landing is already due, Lexy does not
    say the open question again: she lands at once, once (``S-TIME-SHORT`` and the closing topic when a
    wrap-up question follows and time allows, otherwise the closing).  A hold that ends BEFORE the
    landing still restates the open question exactly once.

Session level (F1) on the harness of ``test_r1_structured_session``; conductor level (F2) with delivery
tracking on, as the session drives it (``hold_ended(restate=...)`` and ``rejoined()``, never
``tick()``).  The whole module sits behind the same SDK ``setUpModule`` guard as
``test_r1_structured_session`` (it imports the session harness), so it belongs to the r1-sdk suite.

Written by the independent test writer from the review, the ruling and main at 8b6f4fee8 (the
builder's worktree was not read).  On main both rules are new: these tests fail there.

=====================================================================================================
ASSUMPTIONS.  Align with the builder here; the assertions stay.

* The post seam is main's: ``R1StructuredInterview._st_post_ledger`` posts through
  ``writer.structured_ledger(ledger, seq=, final=, room=)`` when the writer has it (the tests' writer
  does), else through ``r1_context._request_json(LEDGER_PATH, payload, timeout)``.  A refusal is the
  exception that path raises in production: ``urllib.error.HTTPError`` with ``code`` (and ``status``)
  400.  The fake API raises exactly that; a non-400 failure is ``HTTPError`` 500.
* The re-post happens inside the same post (posts are serialised by the ledger lock), so it is the next
  post the API sees.  Posts are matched by content (``seq`` is not read): the re-post's ledger must equal
  the refused ledger with only ``interview_seconds`` and topic ``seconds`` clamped.
* F2: the landing is due once ``deadline_left() <= 0`` in a questions phase; the holds here end at
  3490 s (about minute 58), past both the landing (``remaining() <= 0``) and the soft deadline, so either
  reading of "due" holds.  A disconnect is ``pause()`` then ``rejoined()`` (the session's
  ``_begin_disconnect`` and ``_handle_disconnect``).
=====================================================================================================
"""
from __future__ import annotations

import asyncio
import copy
import io
import sys
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from tests import test_r1_structured_conductor as cb  # noqa: E402
from tests import test_r1_structured_notime as nt  # noqa: E402
from tests.test_r1_core import final_event, tearDownModule  # noqa: E402,F401 - quiet logger
from tests.test_r1_structured_session import setUpModule  # noqa: E402,F401 - the SDK guard + quiet logger
from tests.test_r1_structured_session import (  # noqa: E402
    ANSWER,
    YOUR_QUESTIONS,
    LedgerWriter,
    ledger_of,
    topic,
)
from tests.test_r1_structured_notime_session import NoTimeSim, multi_section_context  # noqa: E402

OLD_INTERVIEW_MAX = 2200.0
OLD_TOPIC_MAX = 1800.0
LEDGER_PATH = "/api/internal/r1/structured/ledger"


def clamp(ledger: dict[str, Any]) -> dict[str, Any]:
    """The ruling's re-post: the old API's bounds on the two clocks, nothing else changed."""
    out = copy.deepcopy(ledger)
    out["interview_seconds"] = min(OLD_INTERVIEW_MAX, out["interview_seconds"])
    for row in out["topics"]:
        row["seconds"] = min(OLD_TOPIC_MAX, row["seconds"])
    return out


def over_old_bounds(ledger: dict[str, Any]) -> bool:
    return ledger["interview_seconds"] > OLD_INTERVIEW_MAX or any(r["seconds"] > OLD_TOPIC_MAX for r in ledger["topics"])


def http_error(code: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(LEDGER_PATH, code, "Bad Request" if code == 400 else "Server Error", None,
                                  io.BytesIO(b"{}"))


class FakeLedgerApi:
    """The ledger endpoint.  ``mode``: "old" (the previous release: 400 for anything over the old
    schema, ``test_r1_structured_notime.ledger_problems`` with the OLD bounds), "new" (4800), "always400",
    "error500" (500 for anything over the old bounds)."""

    def __init__(self, mode: str) -> None:
        self.mode = mode
        self.posts: list[dict[str, Any]] = []

    def answer(self, ledger: dict[str, Any], final: bool, seq: Any) -> int:
        if self.mode == "always400":
            code = 400
        elif self.mode == "error500":
            code = 500 if over_old_bounds(ledger) else 201
        else:
            bounds = nt.OLD_BOUNDS if self.mode == "old" else nt.NEW_BOUNDS
            code = 400 if nt.ledger_problems(ledger, **bounds) else 201
        self.posts.append({"ledger": copy.deepcopy(ledger), "final": bool(final), "seq": seq, "code": code})
        return code

    async def structured_ledger(self, ledger: dict[str, Any], *, seq: int, final: bool, room: str) -> Any:
        code = self.answer(ledger, final, seq)
        if code != 201:
            raise http_error(code)
        return SimpleNamespace(ok=True, status=201)

    def request_json(self, path: str, payload: dict[str, Any], timeout: float) -> dict[str, Any]:
        """``r1_context._request_json`` for the ledger path (production's seam)."""
        assert path == LEDGER_PATH, path
        code = self.answer(payload["ledger"], payload.get("final", False), payload.get("seq"))
        if code != 201:
            raise http_error(code)
        return {"ok": True}

    # ---- readings
    def groups(self) -> list[list[dict[str, Any]]]:
        """Posts grouped as (a post, then its clamped re-posts): a post that equals the clamp of the
        group's first post, right after a refused one, belongs to that group."""
        groups: list[list[dict[str, Any]]] = []
        for post in self.posts:
            if groups and groups[-1][-1]["code"] != 201 and post["ledger"] == clamp(groups[-1][0]["ledger"]):
                groups[-1].append(post)
            else:
                groups.append([post])
        return groups

    def held_final(self) -> dict[str, Any] | None:
        finals = [p["ledger"] for p in self.posts if p["final"] and p["code"] == 201]
        return finals[-1] if finals else None


class LedgerSim(NoTimeSim):
    """A structured interview whose candidate answers at length, against a fake ledger API."""

    async def talk(self, sim: SimpleNamespace, seconds: float) -> None:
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

    async def run_interview(self, api: FakeLedgerApi, answers: list[float], *, core_count: int,
                        production_path: bool = False) -> SimpleNamespace:
        """Answer every question (``answers[i]`` seconds for the i-th, the last value after that) until
        the interview ends; the closing topic gets "No, that's all"."""
        self.quiet()
        self.core = [topic() for _ in range(core_count)]
        self.ctx_structured = multi_section_context(self.core)
        if production_path:
            self.writer = NoLedgerWriter(self.order)
            post = api.request_json
            real_to_thread = asyncio.to_thread

            async def to_thread(fn: Any, /, *args: Any, **kwargs: Any) -> Any:
                # Polish P1: the fake API answers in the loop, with no thread and no real waiting, so
                # the post's limit (on the loop clock, which the test ticks) can never run out first.
                if fn is post:
                    inline.append(args[0])
                    return fn(*args, **kwargs)
                return await real_to_thread(fn, *args, **kwargs)

            inline: list[str] = []
            self.inline_posts = inline

            patchers = [mock.patch("r1_context._request_json", post), mock.patch("asyncio.to_thread", to_thread)]
        else:
            self.writer.structured_ledger = api.structured_ledger  # type: ignore[attr-defined]
            patchers = []
        for patcher in patchers:
            patcher.start()
            self.addCleanup(patcher.stop)
        sim = await self.boot(meet=False)
        await self.until_said(sim, lambda t: self.core[0]["question"] in t)
        first_at = self.first_at(sim)
        answered = 0
        while not sim.task.done() and sim.clock.value < first_at + 4000:
            transcript = sim.transcript
            last_candidate = max((i for i, (_a, who, _t) in enumerate(transcript) if who == "Candidate"), default=-1)
            pending = [text for i, (_a, who, text) in enumerate(transcript)
                       if who == "Lexy" and i > last_candidate and text.rstrip().endswith("?")]
            if not pending:
                await self.tick(sim, 1)
                continue
            if YOUR_QUESTIONS in pending[-1] or "anything else" in pending[-1].lower():
                await self.say_to_lexy(sim, "No, that's all, thank you.")
                continue
            await self.talk(sim, answers[min(answered, len(answers) - 1)])
            answered += 1
        for _ in range(30):  # the exit drain posts the final ledger
            if sim.task.done():
                break
            await self.tick(sim, 1)
        self.assertTrue(sim.task.done(), f"the interview never ended; last lines: {self.lexy(sim)[-4:]}")
        return sim

    # About 44 minutes: a first answer of 1950 s (its topic passes 1800 s) and five answers of 125 s.
    LONG = [1950.0, 125.0]
    LONG_CORE = 6

    def assertRefusedPostsComeBackClamped(self, api: FakeLedgerApi) -> None:
        for group in api.groups():
            first = group[0]
            if first["code"] == 400 and over_old_bounds(first["ledger"]):
                with self.subTest(final=first["final"], seconds=first["ledger"]["interview_seconds"]):
                    self.assertEqual(len(group), 2, "a refused ledger was not posted exactly once more, clamped")
                    self.assertEqual(group[1]["ledger"], clamp(first["ledger"]))
            self.assertLessEqual(len(group), 2, "a ledger was posted more than twice (a loop)")


class NoLedgerWriter(LedgerWriter):
    """The tests' writer without ``structured_ledger``: the session posts through ``_request_json``."""

    def __getattr__(self, name: str) -> Any:
        if name == "structured_ledger":
            raise AttributeError(name)
        return super().__getattr__(name)


# =================================================================================================
# F1. The clamped re-post after a 400.
# =================================================================================================
class TestARefusedLedgerIsPostedOnceMoreClamped(LedgerSim):
    async def test_a_45_minute_interview_against_the_previous_api_leaves_a_clamped_truthful_final(self) -> None:
        api = FakeLedgerApi("old")
        sim = await self.run_interview(api, self.LONG, core_count=self.LONG_CORE)
        self.assertEqual(await self.outcome(sim), "complete")
        refused = [p for p in api.posts if p["code"] == 400]
        self.assertTrue(refused, "the scenario must pass the old bounds (its ledgers must be refused)")
        self.assertTrue(any(p["final"] for p in refused), "the final ledger must pass the old bounds")
        self.assertTrue(any(not p["final"] for p in refused), "some checkpoint must pass the old bounds")
        self.assertRefusedPostsComeBackClamped(api)
        held = api.held_final()
        self.assertIsNotNone(held, "the API holds no final ledger")
        computed = next(p["ledger"] for p in api.posts if p["final"])  # what the worker computed and posted
        self.assertEqual(held, clamp(computed))
        self.assertEqual(held["end_reason"], "completed")
        worker = ledger_of(sim.interview)
        self.assertEqual(held["end_reason"], worker["end_reason"])
        self.assertEqual([(r["topic_id"], r["status"], r["flags"]) for r in held["topics"]],
                         [(r["topic_id"], r["status"], r["flags"]) for r in worker["topics"]])
        self.assertEqual(held["pacing"], worker["pacing"])
        self.assertEqual(held["interview_seconds"], OLD_INTERVIEW_MAX)
        self.assertEqual(next(r for r in held["topics"] if r["topic_id"] == self.core[0]["id"])["seconds"],
                         OLD_TOPIC_MAX)

    async def test_against_the_new_api_nothing_is_posted_twice_and_the_seconds_are_truthful(self) -> None:
        api = FakeLedgerApi("new")
        sim = await self.run_interview(api, self.LONG, core_count=self.LONG_CORE)
        self.assertEqual(await self.outcome(sim), "complete")
        self.assertEqual([p for p in api.posts if p["code"] != 201], [])
        self.assertTrue(all(len(group) == 1 for group in api.groups()))
        self.assertEqual(len([p for p in api.posts if p["final"]]), 1, "the final ledger was posted more than once")
        held = api.held_final()
        self.assertIsNotNone(held)
        self.assertGreater(held["interview_seconds"], OLD_INTERVIEW_MAX)
        self.assertGreater(next(r for r in held["topics"] if r["topic_id"] == self.core[0]["id"])["seconds"],
                           OLD_TOPIC_MAX)
        self.assertEqual(held, ledger_of(sim.interview))

    async def test_a_20_minute_interview_is_never_posted_twice(self) -> None:
        api = FakeLedgerApi("old")
        sim = await self.run_interview(api, [125.0], core_count=9)
        self.assertEqual(await self.outcome(sim), "complete")
        self.assertEqual([p for p in api.posts if p["code"] != 201], [], "a 20-minute ledger was refused")
        self.assertEqual(len([p for p in api.posts if p["final"]]), 1)
        self.assertTrue(all(not over_old_bounds(p["ledger"]) for p in api.posts))
        self.assertEqual(api.held_final(), ledger_of(sim.interview))

    async def test_an_api_that_always_answers_400_gets_at_most_two_posts_per_ledger(self) -> None:
        """Never a loop: a ledger over the old bounds is posted exactly twice (the second clamped), one
        within them at most twice, and the interview ends normally."""
        api = FakeLedgerApi("always400")
        sim = await self.run_interview(api, self.LONG, core_count=self.LONG_CORE)
        self.assertEqual(await self.outcome(sim), "complete")
        self.assertTrue(any(over_old_bounds(p["ledger"]) for p in api.posts), "the scenario must pass the old bounds")
        self.assertRefusedPostsComeBackClamped(api)
        finals = [g for g in api.groups() if g[0]["final"]]
        self.assertEqual(len(finals), 1)
        self.assertEqual(len(finals[0]), 2, "the refused final ledger was not posted once more")
        self.assertEqual(self.writer.terminals[-1][0], "complete")

    async def test_a_failure_that_is_not_a_400_is_not_posted_again_with_clamped_values(self) -> None:
        api = FakeLedgerApi("error500")
        sim = await self.run_interview(api, self.LONG, core_count=self.LONG_CORE)
        self.assertEqual(await self.outcome(sim), "complete")
        failed = [i for i, p in enumerate(api.posts) if p["code"] == 500]
        self.assertTrue(failed, "the scenario must pass the old bounds")
        for i in failed:
            later = api.posts[i + 1:i + 2]
            if later:
                self.assertNotEqual(later[0]["ledger"], clamp(api.posts[i]["ledger"]),
                                    "a 500 was answered with a clamped re-post")

    async def test_the_production_post_path_is_covered_too(self) -> None:
        """Through ``r1_context._request_json`` (no ``structured_ledger`` on the writer): its
        ``HTTPError`` 400 brings the same single clamped re-post.  Polish P1: the fake answers in the
        loop (no thread), so no post can time out on the ticked loop clock; every post is answered."""
        api = FakeLedgerApi("old")
        sim = await self.run_interview(api, self.LONG, core_count=self.LONG_CORE, production_path=True)
        self.assertEqual(await self.outcome(sim), "complete")
        self.assertEqual(len(self.inline_posts), len(api.posts), "a ledger post went through a real thread")
        self.assertTrue([p for p in api.posts if p["code"] == 400 and p["final"]], "the final must pass the old bounds")
        self.assertRefusedPostsComeBackClamped(api)
        computed = next(p["ledger"] for p in api.posts if p["final"])
        self.assertEqual(api.held_final(), clamp(computed))


# =================================================================================================
# F2. A hold or a reconnect across the landing lands at once, and never restates.
# =================================================================================================
NOTE = "Thank you for talking with me about the platform role."
RESTATE_LINES = ("S-AS-I-WAS-ASKING", "S-REWORD-FALLBACK", "S-PROBE-MORE", "S-PROBE-EXAMPLE")


class TestAHoldAcrossTheLanding(unittest.TestCase):
    def open_topic(self) -> tuple[nt.NRun, dict[str, Any], dict[str, Any], dict[str, Any]]:
        """A deep dive asked at 3290 s (about minute 55), answered, its follow-up heard; everything
        delivered, as the session would have it when a camera goes off at 3300 s."""
        t, nxt = cb.topic("competency", "deep_dive"), cb.topic()
        wrap = cb.topic("open_ended", title="Your questions", question="What would you like to ask me about the role?")
        run = nt.NRun(cb.context(sections=[cb.section(t, nxt)], wrap=[wrap], closing_note=NOTE), pre=3290.0, track=True)
        run.start()
        run.say_all()
        self.assertEqual(run.ask_times(t), [3290.0], "the topic was not asked at minute 55")
        run.turn(cb.LONG_ANSWER, cb.PARTIAL, after=5.0)
        self.assertEqual(len(run.follow_up_times(t)), 1, "no follow-up before the hold")
        run.say_all()
        self.assertEqual(list(run.c.current_prompt()), [], "something was still owed before the hold")
        run.clock.advance(5.0)  # 3300 s
        return run, t, nxt, wrap

    def assertNoRestate(self, run: nt.NRun, moves: list[cb.M], t: dict[str, Any]) -> None:
        said = [m for m in moves if m.kind in ("line", "ta", "worded")]
        self.assertFalse([m for m in said if m.line in RESTATE_LINES or m.kind == "worded"
                          or (m.text and t["question"] in m.text)], f"the open question was said again: {said}")

    def assertLandsWithTheWrapUp(self, run: nt.NRun, moves: list[cb.M], t: dict[str, Any], nxt: dict[str, Any],
                                 wrap: dict[str, Any]) -> None:
        self.assertNoRestate(run, moves, t)
        lines = [m.line for m in moves]
        self.assertEqual(lines.count("S-TIME-SHORT"), 1, f"the landing was not said once: {lines}")
        ask = [i for i, m in enumerate(moves) if m.text and wrap["question"] in m.text]
        self.assertTrue(ask and ask[0] > lines.index("S-TIME-SHORT"), "the closing topic did not follow")
        run.say_all()
        delivered = [m.line for m in run.delivered_moves]
        self.assertEqual(delivered.count("S-TIME-SHORT"), 1)
        row = run.row(t["id"])
        self.assertEqual(row["status"], "partial")
        self.assertIn("time_cut", row["flags"])
        self.assertEqual(run.row(nxt["id"])["status"], "skipped_time")
        self.assertFalse(run.ask_times(nxt))

    def test_a_hold_from_minute_55_to_58_lands_at_once_and_never_restates(self) -> None:
        run, t, nxt, wrap = self.open_topic()
        run.event("hold_started")
        run.clock.advance(190.0)  # 3490 s: past the landing and the soft deadline
        moves = run._keep(run.c.hold_ended(restate=True))
        self.assertLandsWithTheWrapUp(run, moves, t, nxt, wrap)

    def test_a_reconnect_across_the_landing_lands_at_once_and_never_restates(self) -> None:
        run, t, nxt, wrap = self.open_topic()
        run.c.pause()  # the candidate drops at 3300 s (the session's _begin_disconnect)
        run.clock.advance(190.0)
        moves = run._keep(run.c.rejoined())  # back at 3490 s (the session's _handle_disconnect)
        self.assertLandsWithTheWrapUp(run, moves, t, nxt, wrap)

    def test_a_hold_that_ends_after_the_wrapup_time_goes_straight_to_the_closing(self) -> None:
        run, t, _nxt, wrap = self.open_topic()
        run.event("hold_started")
        run.clock.advance(265.0)  # 3565 s: no time for a closing-topic question either
        moves = run._keep(run.c.hold_ended(restate=True))
        self.assertNoRestate(run, moves, t)
        self.assertFalse([m for m in moves if m.text and wrap["question"] in m.text], "a question with no time left")
        self.assertTrue([m for m in moves if m.text and NOTE in m.text], "the closing note was not owed")
        self.assertEqual([m.outcome for m in moves if m.kind == "end"], ["complete"])
        self.assertEqual(run.ledger()["end_reason"], "time")

    def test_control_a_hold_that_ends_before_the_landing_restates_the_question_once(self) -> None:
        run, t, _nxt, _wrap = self.open_topic()
        run.event("hold_started")
        run.clock.advance(100.0)  # 3400 s: the landing (3435 s) is still ahead
        self.assertGreater(run.landing(), run.clock.value)
        moves = run._keep(run.c.hold_ended(restate=True))
        restates = [m for m in moves if m.line == "S-AS-I-WAS-ASKING" or (m.kind == "ta" and m.text and t["question"] in m.text)]
        self.assertEqual(len(restates), 1, f"the open question was not said once after the hold: {moves}")
        self.assertFalse([m for m in moves if m.line in nt.TIME_LINES], "a time line before the landing")
        self.assertEqual([m for m in moves if m.kind == "end"], [])


if __name__ == "__main__":
    unittest.main()
