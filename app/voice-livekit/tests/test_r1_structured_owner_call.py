"""Independent tests of the fixes ordered after the owner's first real structured call (2026-12-28).

Written from the requirements (the brief, its challenge and the final rulings), not from the code.
Real structured sessions, the real conductor; only the SDK, the room, the clock and the model are the
harness's fakes.  Every sentence a candidate says here is made up.

1. Words said around a proctoring remark, in each of the four holds: nothing is lost, nothing is asked
   twice, and every row is scored or excluded exactly once.
2. A must-have, a read-back and the end question are never settled by a reply to a remark.
3. The candidate leaves the Meet call; a candidate who is there is never treated as gone.
4. The follow-up prepared while the judge reads: at most one question, never where it does not belong.
"""
from __future__ import annotations

import asyncio
import contextlib
import gc
import json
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

import r1_meet_integrity  # noqa: E402
import r1_session  # noqa: E402
from r1_face_episode import CARRY_ON_LINE  # noqa: E402
from r1_phases import R1Phase  # noqa: E402
from tests.test_r1_core import final_event, tearDownModule  # noqa: E402,F401 - quiet logger
from tests.test_r1_face_session_independent import FaceCase  # noqa: E402
from tests.test_r1_identity_a2_session import IdentCase  # noqa: E402
from tests.test_r1_meet_integrity import IntegritySim  # noqa: E402
from tests.test_r1_structured_proctoring import HeldHelpers, LeaveHelpers, questions_after  # noqa: E402
from tests.test_r1_structured_session import (  # noqa: E402,F401
    CLOSING_NOTE,
    StructuredSim,
    capture_structured_logs,
    ledger_of,
    setUpModule,
    structured_context,
    topic,
    word_paths,
)

QUIET = {"R1_LEXY_SMALL_TALK": "off", "R1_LEXY_READ_ALOUD": "off"}
Q1 = "Can you walk me through the last model you put into production?"
Q2 = "How did you decide what to monitor once it was live?"
LONG = ("We rebuilt the demand forecast for a grocery chain, I owned the training pipeline, and we chose a "
        "simpler model because the stores needed an answer within a second.")
REPLY = "No no, I am alone in this room."
NO_ANSWER = {"kind": "off_topic", "coverage": "none", "missing": [], "criteria": "unclear", "gate": "unclear",
             "changed_answer": False, "heard": None, "thin": True}
PASSES = {"kind": "answer", "coverage": "covered", "missing": [], "criteria": "yes", "gate": "pass",
          "changed_answer": False, "heard": None, "thin": False}
FAILS = {**PASSES, "criteria": "no", "gate": "fail"}


class Around(HeldHelpers):
    """Speech and holds as separate events."""

    def reads(self, *no_answers: str) -> None:
        """The judge reads everything as an answer but these words."""
        def read(answer: str) -> dict[str, Any]:
            return dict(NO_ANSWER) if answer in no_answers else dict(PASSES)
        self.model.judge_for = read  # type: ignore[attr-defined]

    async def started(self, boot: Any, *, core: Any = None, checks: Any = ()) -> SimpleNamespace:
        self.quiet()
        self.topics = list(checks) or core or [topic(question=Q1), topic(question=Q2), topic()]
        self.ctx_structured = structured_context(checks=checks) if checks else structured_context(core=self.topics)
        sim = await boot()
        sim.markers = []
        start = sim.interview._start_text

        def start_text(text: str, *, interruptible: bool, marker: str, voice: str) -> Any:
            sim.markers.append(marker)
            return start(text, interruptible=interruptible, marker=marker, voice=voice)

        sim.interview._start_text = start_text
        await self.reach(sim, R1Phase.QUALIFY if checks else R1Phase.CORE)
        await self.tick(sim, 5)  # type: ignore[attr-defined]
        return sim

    right_again = False  # what the remark was about is right again when the words are committed

    async def meanwhile(self, sim: SimpleNamespace, seconds: float) -> None:
        """Time passes while they speak (with the watcher's heartbeat where a hold needs one)."""
        await self.tick(sim, seconds)  # type: ignore[attr-defined]

    async def good(self, sim: SimpleNamespace) -> None:
        """What the remark was about is right again."""

    async def talks(self, sim: SimpleNamespace, text: str, seconds: float, *, commit: bool = True) -> None:
        """Speaks ``seconds``, goes quiet, and 0.75 s later the turn is committed (the real order)."""
        self.speaking(sim)
        await self.meanwhile(sim, seconds)
        self.silent(sim)
        await self.tick(sim, 0.5, step=0.25)  # type: ignore[attr-defined]
        if self.right_again:
            await self.good(sim)
        self.final(sim, text)
        await self.tick(sim, 0.25, step=0.25)  # type: ignore[attr-defined]
        if commit:
            await self.commit(sim, text)

    def lexy_after(self, sim: SimpleNamespace, mark: int) -> list[str]:
        return [text for _at, who, text in sim.transcript[mark:] if who == "Lexy"]

    def rows_of(self, *texts: str) -> list[int]:
        return [row["index"] for row in self.writer.saved  # type: ignore[attr-defined]
                if row["speaker"] != "bot" and row["text"] in texts]

    def excluded(self, sim: SimpleNamespace) -> list[int]:
        """Every transcript index a record takes out of the scoring, repeats kept."""
        out: list[int] = []
        for post in sim.posts:
            out += post.get("reply_turn_indexes") or []
            out += [row["transcript_turn_index"] for row in post.get("rows") or [] if row.get("kind") == "candidate_held"]
        return out


# =================================================================================================
# 1. The four holds, one contract.
# =================================================================================================
class TheHoldContract(Around):
    """``opened`` starts a hold with her remark said; ``closed`` ends it with the state good again."""

    records = True  # the hold has an exclusion record (a camera or microphone pause has none)
    # A wrong-face hold says "sorted" seconds after its question and then says the question again.
    # That is older than these fixes (73e48e47e does it too) and is not what this file is about.
    again_after_sorted = 0
    over = False  # the hold has been closed

    async def opened(self) -> tuple[SimpleNamespace, int]:
        raise NotImplementedError

    async def closed(self, sim: SimpleNamespace) -> None:
        raise NotImplementedError

    async def test_an_answer_alone_is_counted_and_the_next_question_comes_once(self) -> None:
        self.reads(REPLY)
        sim, mark = await self.opened()
        self.right_again = True
        since = len(sim.markers)
        await self.talks(sim, LONG, 12)
        await self.closed(sim)
        said = self.lexy_after(sim, mark)
        self.assertEqual(self.asked(sim, mark), [Q2], said)
        self.assertNotIn(CARRY_ON_LINE, said)
        self.assertEqual([m for m in sim.markers[since:] if m in ("L-INT-THANKS", "L-MEDIA-RESUME", "L-MEDIA-REPEAT")], [])
        self.assertEqual(self.row_of(sim)["first_turn"], self.index_of(LONG))
        self.assertEqual(self.excluded(sim), [])
        self.assertEqual(len(self.rows_of(LONG)), 1)

    async def test_a_reply_and_a_second_later_the_answer(self) -> None:
        self.reads(REPLY)
        sim, mark = await self.opened()
        await self.talks(sim, REPLY, 2)
        await self.tick(sim, 0.25, step=0.25)
        self.right_again = True
        await self.talks(sim, LONG, 30)
        await self.closed(sim)
        self.assertEqual(self.asked(sim, mark), [Q2], self.lexy_after(sim, mark))
        self.assertEqual(self.row_of(sim)["last_turn"], self.index_of(LONG))
        self.assertNotIn(self.index_of(LONG), self.excluded(sim))
        self.assertEqual(self.row_of(sim, 1)["first_turn"], None)

    async def test_only_a_reply_asks_the_open_question_once_and_scores_nothing(self) -> None:
        self.reads(REPLY)
        sim, mark = await self.opened()
        await self.talks(sim, REPLY, 2)
        await self.closed(sim)
        asked = [Q1] * (1 + self.again_after_sorted)
        self.assertEqual(self.asked(sim, mark), asked, self.lexy_after(sim, mark))
        self.assertIsNone(self.row_of(sim)["first_turn"])
        self.assertEqual(self.excluded(sim), [self.index_of(REPLY)] if self.records else [])
        # The real answer after it is the open topic's.
        await self.talks(sim, LONG, 5)
        await self.tick(sim, 6, step=0.5)
        self.assertEqual(self.asked(sim, mark), [*asked, Q2])
        self.assertEqual(self.row_of(sim)["first_turn"], self.index_of(LONG))

    async def test_a_failed_judge_never_closes_the_topic(self) -> None:
        self.reads()
        sim, mark = await self.opened()
        self.right_again = True
        self.model.judge_for = lambda _answer: None
        await self.talks(sim, LONG, 8)
        await self.closed(sim)
        self.assertEqual(self.asked(sim, mark), [Q1] * (1 + self.again_after_sorted), self.lexy_after(sim, mark))
        self.assertEqual(sim.interview._conductor.current_topic.id, self.topics[0]["id"])

    async def test_a_commit_the_sdk_drops_is_not_lost_and_counts_once(self) -> None:
        self.reads(REPLY)
        sim, mark = await self.opened()
        self.right_again = True
        await self.talks(sim, LONG, 8, commit=False)
        await self.closed(sim)
        self.assertEqual(self.asked(sim, mark), [Q2], self.lexy_after(sim, mark))
        self.assertEqual(self.row_of(sim)["first_turn"], self.index_of(LONG))
        self.assertEqual(self.excluded(sim), [])
        self.assertEqual(len(self.rows_of(LONG)), 1)

    async def test_a_stop_inside_the_hold_records_each_row_once(self) -> None:
        self.reads(REPLY)
        sim, _mark = await self.opened()
        self.model.judge_delay = 60.0
        await self.talks(sim, REPLY, 2)
        await self.talks(sim, LONG, 8)
        sim.task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await sim.task
        await self.settle()
        both = sorted([self.index_of(REPLY), self.index_of(LONG)])
        self.assertEqual(sorted(self.excluded(sim)), both if self.records else [])
        self.assertEqual(len(self.rows_of(REPLY, LONG)), 2)


class InAnIntegrityWindow(TheHoldContract, StructuredSim, IntegritySim):
    async def opened(self) -> tuple[SimpleNamespace, int]:
        sim = await self.started(self.boot_int)
        mark = len(sim.transcript)
        self.ask(sim, "faces_multiple", "0a0b0c0d")
        await self.tick(sim, 2, step=0.5)
        self.assertIn(r1_meet_integrity.LINES["faces_multiple"], self.said(sim)[mark:])
        return sim, mark

    async def closed(self, sim: SimpleNamespace) -> None:
        await self.tick(sim, 12, step=0.5)
        await self.flushed(sim)

    async def test_the_real_sequence_reply_then_an_answer_that_ends_after_the_45_seconds(self) -> None:
        """17:05:53 to 17:06:39: the reply, 1 s, then 46 s of answer whose first part was already
        transcribed; the window ended at its maximum with the commit."""
        self.reads(REPLY)
        sim, mark = await self.opened()
        await self.talks(sim, REPLY, 3)
        await self.tick(sim, 0.25, step=0.25)
        first, last = LONG, "The stores used it for two more years."
        self.speaking(sim)
        await self.tick(sim, 7)
        self.final(sim, first)
        await self.tick(sim, 39)
        self.silent(sim)
        await self.tick(sim, 0.7, step=0.35)
        self.final(sim, last)
        await self.commit(sim, f"{first} {last}")
        await self.closed(sim)
        self.assertEqual(self.asked(sim, mark), [Q2], self.lexy_after(sim, mark))
        self.assertIsNotNone(self.row_of(sim)["first_turn"])
        self.assertEqual(self.excluded(sim), [])

    async def test_the_same_when_the_whole_answer_is_transcribed_only_at_its_end(self) -> None:
        """Their speech stops past the 45 s and its words come 0.7 s later, with the commit."""
        self.reads(REPLY)
        sim, mark = await self.opened()
        await self.talks(sim, REPLY, 3)
        await self.tick(sim, 0.25, step=0.25)
        await self.talks(sim, LONG, 44)
        await self.closed(sim)
        self.assertEqual(self.asked(sim, mark), [Q2], self.lexy_after(sim, mark))

    async def test_an_answer_longer_than_the_window_is_not_cut_or_asked_again(self) -> None:
        """The window ends (45 s and its 30 s grace) while they still speak."""
        self.reads(REPLY)
        sim, mark = await self.opened()
        first, last = LONG, "And in the end the stores kept using it for two more years."
        self.speaking(sim)
        await self.tick(sim, 60)
        self.final(sim, first)
        await self.tick(sim, 40)
        self.final(sim, last)
        self.silent(sim)
        await self.commit(sim, f"{first} {last}")
        await self.tick(sim, 10, step=0.5)
        said = self.lexy_after(sim, mark)
        self.assertEqual(self.asked(sim, mark), [Q2], said)
        self.assertIsNone(self.row_of(sim, 1)["first_turn"], "the end of the first answer became the second's")
        await self.flushed(sim)
        self.assertEqual(self.excluded(sim), [])


class InAWrongFaceHold(TheHoldContract, StructuredSim, IdentCase):
    again_after_sorted = 1

    async def boot_quiet(self) -> SimpleNamespace:
        return await self.boot_ident("on", extra_env=QUIET)

    async def opened(self) -> tuple[SimpleNamespace, int]:
        sim = await self.started(self.boot_quiet)
        mark = len(sim.transcript)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 2.0, step=0.25, face="mismatch", fe=1)
        self.assertEqual(len(self.ident_said(sim)), 1)
        return sim, mark

    async def meanwhile(self, sim: SimpleNamespace, seconds: float) -> None:
        if self.over:
            await self.tick(sim, seconds)
            return
        await self.ibeat(sim, seconds, step=0.5, every=2, face="mismatch", fe=1)

    async def good(self, sim: SimpleNamespace) -> None:
        self.ipacket(sim, face="ok", fe=1)

    async def closed(self, sim: SimpleNamespace) -> None:
        self.over = True
        self.ipacket(sim, face="ok", fe=1)
        await self.ibeat(sim, 10, step=0.25, face="ok", fe=1)

    async def test_an_answer_that_ended_just_before_her_line_is_theirs(self) -> None:
        """They stop speaking, her line starts, and only then the transcript of what they had said
        arrives.  "Begun before the audio of her remark" is decided by the start of the speech."""
        self.reads(REPLY)
        sim = await self.started(self.boot_quiet)
        mark = len(sim.transcript)
        self.speaking(sim)
        await self.tick(sim, 6)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.tick(sim, 1, step=0.25)
        self.silent(sim)
        sim.session.manual = True  # her line plays until release()
        for _ in range(16):
            await self.tick(sim, 0.25, step=0.25)
            if self.ident_said(sim):
                break
        self.assertEqual(len(self.ident_said(sim)), 1)
        self.final(sim, LONG)  # the words of the speech that ended before her line
        await self.commit(sim, LONG)
        sim.session.release()
        await self.ibeat(sim, 6, step=0.25, face="mismatch", fe=1)
        await self.closed(sim)
        self.assertEqual(self.excluded(sim), [], "an answer given before the remark is out of the scoring")
        self.assertEqual(self.asked(sim, mark), [Q2], self.lexy_after(sim, mark))

    async def test_a_noise_as_her_line_starts_does_not_make_the_words_after_it_older(self) -> None:
        """A cough is running when her line starts and brings no words.  What is said seconds later, with
        the wrong face still there, began after the remark: excluded, and the question is asked again."""
        self.reads(REPLY)
        sim = await self.started(self.boot_quiet)
        mark = len(sim.transcript)
        self.ipacket(sim, face="mismatch", fe=1)
        self.speaking(sim)
        for _ in range(60):
            await self.ibeat(sim, 0.25, step=0.25, every=0.25, face="mismatch", fe=1)
            if self.ident_said(sim):
                break
        self.assertEqual(len(self.ident_said(sim)), 1)
        self.silent(sim)
        await self.ibeat(sim, 3, step=0.25, every=1, face="mismatch", fe=1)
        await self.talks(sim, LONG, 5)
        await self.closed(sim)
        self.assertEqual(self.excluded(sim), [self.index_of(LONG)])
        self.assertIn(Q1, self.asked(sim, mark), self.lexy_after(sim, mark))
        self.assertIsNone(self.row_of(sim)["first_turn"])


class InAFaceHold(TheHoldContract, StructuredSim, FaceCase):
    async def opened(self) -> tuple[SimpleNamespace, int]:
        async def boot() -> SimpleNamespace:
            return await self.boot_face("on")
        sim = await self.started(boot)
        mark = len(sim.transcript)
        self.send(sim, "absent", episode="3-1")
        await self.tick(sim, 2, step=0.25)
        self.assertEqual(len(self.face_said(sim)), 1)
        return sim, mark

    async def meanwhile(self, sim: SimpleNamespace, seconds: float) -> None:
        if self.over:
            await self.tick(sim, seconds)
            return
        await self.beat(sim, seconds, "absent", every=2, episode="3-1")

    async def closed(self, sim: SimpleNamespace) -> None:
        self.over = True
        self.send(sim, "present", episode="3-1")
        await self.tick(sim, 9, step=0.5)


class InACameraPause(TheHoldContract, StructuredSim):
    records = False

    async def opened(self) -> tuple[SimpleNamespace, int]:
        async def boot() -> SimpleNamespace:
            return await self.boot("on", mic="on", cam="on", meet=True)
        sim = await self.started(boot)
        sim.posts = []
        mark = len(sim.transcript)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        return sim, mark

    async def closed(self, sim: SimpleNamespace) -> None:
        self.media(sim, cam="on")
        await self.tick(sim, 8, step=0.5)


# =================================================================================================
# 2. Must-haves, the read-back, the end question.
# =================================================================================================
OFFICE = "Are you able to work from our Pune office three days a week?"


class AMustHaveAndARemark(Around, StructuredSim, IntegritySim):
    async def check(self) -> SimpleNamespace:
        return await self.started(self.boot_int, checks=[
            topic("criteria", question=OFFICE, pass_rule="Says yes to three days a week in Pune."),
            topic("criteria", question="Do you hold a valid work permit?", pass_rule="Says yes.")])

    async def remark(self, sim: SimpleNamespace) -> int:
        mark = len(sim.transcript)
        self.ask(sim, "faces_multiple", "0a0b0c0d")
        await self.tick(sim, 2, step=0.5)
        self.assertIn(r1_meet_integrity.LINES["faces_multiple"], self.said(sim)[mark:])
        return mark

    def gate(self, sim: SimpleNamespace, n: int = 0) -> Any:
        return self.row_of(sim, n).get("live_gate")

    async def test_a_bare_reply_with_no_reading_settles_nothing(self) -> None:
        for words in ("Yes.", "No.", "Yes, it's me.", "No, nobody is here."):
            for how in ("fails", "late", "no answer"):
                with self.subTest(words=words, judge=how):
                    self.model.judge_delay = 0.0
                    self.reads()
                    sim = await self.check()
                    mark = await self.remark(sim)
                    self.model.judge_delay = 60.0 if how == "late" else 0.0
                    self.model.judge_for = lambda _a, how=how: None if how == "fails" else dict(NO_ANSWER)
                    await self.talks(sim, words, 1)
                    await self.tick(sim, 12, step=0.5)
                    self.assertEqual(self.asked(sim, mark), [OFFICE], self.lexy_after(sim, mark))
                    state = sim.interview._conductor.current_topic
                    self.assertEqual((state.id, state.live_gate, state.answers), (self.topics[0]["id"], None, []))
                    await self.stop(sim)

    async def test_a_bare_yes_that_the_judge_misreads_passes_nothing(self) -> None:
        """The brief: never a bare yes or no said after a remark that is itself a question."""
        for words, reading in (("Yes.", PASSES), ("No.", {**FAILS, "heard": "No"})):
            with self.subTest(words=words):
                self.reads()
                sim = await self.check()
                mark = await self.remark(sim)
                self.model.judge_for = lambda _a, reading=reading: dict(reading)
                await self.talks(sim, words, 1)
                await self.tick(sim, 12, step=0.5)
                self.assertNotIn(self.gate(sim), ("pass", "fail"))
                self.assertEqual(sim.interview._conductor.current_topic.id, self.topics[0]["id"])
                self.assertIsNone(sim.interview._conductor.position()[1], "a read-back was started")
                self.assertEqual(self.asked(sim, mark), [OFFICE], self.lexy_after(sim, mark))
                await self.stop(sim)

    async def test_a_noise_before_the_remark_never_makes_the_reply_an_answer(self) -> None:
        """The judge fails; the reply began after the remark although a noise was running at its start."""
        self.reads()
        sim = await self.check()
        self.ask(sim, "faces_multiple", "0a0b0c0d")
        say = sim.interview._integrity_say

        async def noisy(*args: Any, **kwargs: Any) -> bool:
            self.speaking(sim)  # a cough just as her line starts
            return await say(*args, **kwargs)

        with mock.patch.object(sim.interview, "_integrity_say", noisy):
            await self.tick(sim, 1, step=0.5)
            self.silent(sim)
        self.model.judge_for = lambda _a: None
        await self.tick(sim, 2, step=0.5)
        words = "It is only me and my dog is sleeping next door in the kitchen."
        await self.talks(sim, words, 3)
        await self.tick(sim, 12, step=0.5)
        self.assertEqual(sim.interview._conductor.current_topic.answers, [])
        await self.flushed(sim)
        self.assertEqual(self.excluded(sim), [self.index_of(words)])

    async def test_a_clear_answer_after_the_remark_that_the_judge_reads_counts(self) -> None:
        self.reads()
        sim = await self.check()
        mark = await self.remark(sim)
        words = "Nobody else is here, and yes, three days a week in the Pune office works for me."
        await self.talks(sim, words, 5)
        await self.tick(sim, 12, step=0.5)
        self.assertEqual(self.gate(sim), "pass")
        self.assertNotIn(OFFICE, self.asked(sim, mark))
        await self.flushed(sim)
        self.assertEqual(self.excluded(sim), [])

    async def test_a_yes_to_a_remark_never_confirms_the_read_back(self) -> None:
        self.reads()
        heard = "I cannot come to the office"
        sim = await self.check()
        self.model.judge_for = lambda _a: {**FAILS, "heard": heard}
        mark = len(sim.transcript)
        await self.talks(sim, f"Honestly {heard} at all.", 3)
        await self.tick(sim, 5, step=0.5)
        self.assertEqual(sim.interview._conductor.position()[1], "gate_confirm", self.lexy_after(sim, mark))
        mark = await self.remark(sim)
        for judge in (lambda _a: dict(FAILS), lambda _a: None):
            self.model.judge_for = judge
        await self.talks(sim, "Yes, that is right.", 1)
        await self.tick(sim, 3, step=0.5)
        said = self.lexy_after(sim, mark)
        self.assertEqual(sim.interview._conductor.position()[1], "gate_confirm", said)
        self.assertNotEqual(self.gate(sim), "fail")
        self.assertEqual(sum(heard in text for text in said), 1, said)
        # Asked again and confirmed outside any remark: now it is the candidate's own yes.
        await self.talks(sim, "Yes.", 1)
        await self.tick(sim, 3, step=0.5)
        self.assertEqual(self.gate(sim), "fail")

    async def test_a_yes_to_a_remark_never_ends_the_interview(self) -> None:
        self.reads()
        sim = await self.started(self.boot_int)
        await self.talks(sim, "Can we stop the interview please?", 2)
        await self.tick(sim, 5, step=0.5)
        self.assertEqual(sim.interview._conductor.position()[1], "end_confirm")
        mark = await self.remark(sim)
        await self.talks(sim, "Yes, stop.", 1)
        await self.tick(sim, 3, step=0.5)
        self.assertFalse(sim.task.done())
        self.assertFalse(sim.early_ends)
        self.assertEqual(sim.interview._conductor.position()[1], "end_confirm", self.lexy_after(sim, mark))


class AMustHaveAnsweredBeforeTheRemark(Around, StructuredSim, IdentCase):
    async def overlapped(self, words: str, judge: Any) -> tuple[SimpleNamespace, int]:
        async def boot() -> SimpleNamespace:
            return await self.boot_ident("on", extra_env=QUIET)
        self.reads()
        sim = await self.started(boot, checks=[
            topic("criteria", question=OFFICE, pass_rule="Says yes to three days a week in Pune."),
            topic("criteria", question="Do you hold a valid work permit?", pass_rule="Says yes.")])
        self.model.judge_for = judge
        mark = len(sim.transcript)
        self.speaking(sim)
        await self.tick(sim, 3)
        sim.session.manual = True
        self.ipacket(sim, lips="still", le=1)
        for _ in range(24):
            await self.tick(sim, 0.25, step=0.25)
            if self.ident_said(sim):
                break
        self.assertEqual(len(self.ident_said(sim)), 1)
        self.final(sim, words)
        sim.session.release()
        await self.settle()
        self.silent(sim)
        await self.commit(sim, words)
        for _ in range(14):
            self.ipacket(sim, lips="still", le=1)
            await self.tick(sim, 1, step=0.5)
        return sim, mark

    async def test_a_clear_answer_in_progress_counts(self) -> None:
        words = "Yes, three days a week in the Pune office is fine for me."
        sim, mark = await self.overlapped(words, lambda _a: dict(PASSES))
        self.assertEqual(self.row_of(sim)["live_gate"], "pass")
        self.assertEqual(self.row_of(sim)["first_turn"], self.index_of(words))
        self.assertNotIn(OFFICE, self.asked(sim, mark))
        self.assertEqual(self.excluded(sim), [])

    async def test_the_same_answer_with_a_failed_judge_is_kept_and_passes_nothing(self) -> None:
        words = "Yes, three days a week in the Pune office is fine for me."
        sim, _mark = await self.overlapped(words, lambda _a: None)
        self.assertNotIn(self.row_of(sim)["live_gate"], ("pass", "fail"))
        self.assertEqual(sim.interview._conductor.current_topic.id, self.topics[0]["id"])
        self.assertEqual(sim.interview._conductor.current_topic.answers, [words])
        self.assertEqual(self.excluded(sim), [])


# =================================================================================================
# 3. The candidate leaves.  A candidate who is there is never gone.
# =================================================================================================
class Leaving(Around, LeaveHelpers):
    def at(self, sim: SimpleNamespace, value: str) -> None:
        sim.bridge.attributes["r1_meet_candidate"] = value
        sim.ctx.room.emit("participant_attributes_changed", {}, sim.bridge)


class TheCandidateLeaves(Leaving, StructuredSim, FaceCase):
    async def in_core(self) -> SimpleNamespace:
        self.reads(REPLY)
        return await self.started(self.boot_call)

    async def test_an_in_with_the_same_time_as_the_left_brings_them_back(self) -> None:
        """Their second device joined at :90, the first left at :100, and the join was delivered last:
        the API says ``left:100`` and then ``in:100`` (the pure function's own values)."""
        sim = await self.in_core()
        ms = int(time.time() * 1000)
        self.at(sim, f"left:{ms}")
        await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_DISCONNECTED)
        self.at(sim, f"in:{ms}")
        await self.tick(sim, 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE, "a candidate who is there is treated as gone")

    async def test_the_same_left_told_again_after_they_spoke_does_not_pause_again(self) -> None:
        sim = await self.in_core()
        ms = int(time.time() * 1000)
        self.at(sim, f"left:{ms}")
        await self.tick(sim, 3)
        await self.talks(sim, "Hello, I am still here.", 1)
        await self.tick(sim, 6)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)
        for _ in range(3):
            self.at(sim, f"left:{ms}")
            await self.tick(sim, 2)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)

    async def test_values_that_say_nothing_change_nothing(self) -> None:
        sim = await self.in_core()
        ms = int(time.time() * 1000)
        for value in ("", "left", "left:", "left:soon", f"left:-{ms}", f"left:{ms}.5", f"LEFT:{ms}", f"gone:{ms}",
                      f"left:{ms}:1", f" left:{ms}", None, 7):
            self.at(sim, value)  # type: ignore[arg-type]
            await self.tick(sim, 1)
            self.assertIs(sim.interview.machine.phase, R1Phase.CORE, value)
        somebody = SimpleNamespace(identity="somebody-else", attributes={"r1_meet_candidate": f"left:{ms}"})
        sim.ctx.room.emit("participant_attributes_changed", {}, somebody)
        await self.tick(sim, 1)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)

    async def test_an_answer_given_while_wrongly_left_is_not_lost(self) -> None:
        sim = await self.in_core()
        mark = len(sim.transcript)
        self.tell(sim, "left")
        await self.tick(sim, 3)
        await self.talks(sim, LONG, 8)
        await self.tick(sim, 10, step=0.5)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)
        self.assertEqual(self.rejoins(sim), 1)
        self.assertEqual(self.row_of(sim)["first_turn"], self.index_of(LONG), self.lexy_after(sim, mark))

    async def test_left_with_the_answer_in_the_judge_asks_the_next_question_on_return(self) -> None:
        sim = await self.in_core()
        mark = len(sim.transcript)
        self.model.judge_delay = 0.8
        self.speaking(sim)
        await self.tick(sim, 5)
        self.silent(sim)
        self.final(sim, LONG)
        commit = asyncio.ensure_future(self.commit(sim, LONG))
        await self.settle()
        self.tell(sim, "left")
        await self.tick(sim, 2, step=0.25)
        await commit
        await self.tick(sim, 20)
        self.assertEqual(self.lexy_after(sim, mark), [])
        self.tell(sim, "in")
        await self.tick(sim, 8, step=0.5)
        self.assertEqual(self.asked(sim, mark), [Q2], self.lexy_after(sim, mark))
        self.assertEqual(self.rejoins(sim), 1)
        self.assertEqual(self.row_of(sim)["first_turn"], self.index_of(LONG))

    async def test_the_clocks_stand_still_while_they_are_away(self) -> None:
        sim = await self.in_core()
        conductor = sim.interview._conductor
        self.tell(sim, "left")
        await self.tick(sim, 1)
        before = conductor.interview_seconds()
        await self.tick(sim, 70, step=5)
        self.assertAlmostEqual(conductor.interview_seconds(), before, delta=0.5)

    async def test_several_absences_get_one_welcome_and_one_question_each(self) -> None:
        sim = await self.in_core()
        for n in range(3):
            mark = len(sim.transcript)
            self.tell(sim, "left")
            await self.tick(sim, 30, step=5)
            self.tell(sim, "in")
            await self.tick(sim, 6)
            self.assertEqual(self.rejoins(sim), n + 1)
            self.assertEqual(self.asked(sim, mark), [Q1], self.lexy_after(sim, mark))
        self.assertFalse(sim.early_ends)

    async def test_a_recall_clock_that_runs_ahead_or_behind_never_shortens_the_wait_below_80_s(self) -> None:
        for shift in (-3_600_000, 30_000):
            with self.subTest(shift_ms=shift):
                sim = await self.in_core()
                ms = int(time.time() * 1000) + shift
                self.at(sim, f"left:{ms}")
                await self.tick(sim, 78, step=6)
                self.assertFalse(sim.early_ends)
                self.at(sim, f"in:{ms + 78_000}")
                await self.tick(sim, 5)
                self.assertIs(sim.interview.machine.phase, R1Phase.CORE)
                await self.stop(sim)

    async def test_left_while_the_closing_note_is_said_leaves_the_closing_whole(self) -> None:
        self.reads()
        self.quiet()
        self.topics = [topic(question=Q1)]
        self.ctx_structured = structured_context(core=self.topics)
        sim = await self.boot_call()
        await self.reach(sim, R1Phase.CORE)
        sim.session.held.add(CLOSING_NOTE)
        for _ in range(12):
            if sim.session.current_speech is not None and sim.session.current_speech.text == CLOSING_NOTE:
                break
            await self.says(sim, LONG if sim.interview.machine.phase is R1Phase.CORE else "No, that is all from me.")
            await self.tick(sim, 6)
        self.assertEqual(sim.session.current_speech.text, CLOSING_NOTE)
        self.tell(sim, "left")
        await self.settle()
        sim.session.held.clear()
        sim.session.release()
        await self.tick(sim, 12)
        self.assertIn(self.render(sim, "L-CLOSE"), self.said(sim))
        self.assertEqual(sim.early_ends[0][0], "complete")

    async def test_left_during_a_camera_pause_and_back_with_the_camera_on(self) -> None:
        self.reads()

        async def boot() -> SimpleNamespace:
            return await self.boot_face("on", session="queue", media="on", mic="on", cam="on")
        sim = await self.started(boot)
        mark = len(sim.transcript)
        self.media(sim, cam="off")
        await self.tick(sim, 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_MEDIA)
        self.tell(sim, "left")
        await self.tick(sim, 3)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_DISCONNECTED)
        quiet = len(sim.transcript)
        await self.tick(sim, 40, step=2)
        self.assertEqual(sim.transcript[quiet:], [])
        self.media(sim, cam="on")
        self.tell(sim, "in")
        await self.tick(sim, 8)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)
        self.assertEqual(self.rejoins(sim), 1)
        self.assertEqual(self.asked(sim, mark), [Q1], self.lexy_after(sim, mark))


class LeavingInAnIntegrityWindow(Leaving, StructuredSim, IntegritySim):
    async def test_the_report_goes_once_and_the_question_comes_after_the_return(self) -> None:
        self.reads(REPLY)
        sim = await self.started(self.boot_int)
        mark = len(sim.transcript)
        self.ask(sim, "faces_multiple", "0a0b0c0d")
        await self.tick(sim, 2, step=0.5)
        await self.talks(sim, REPLY, 1)
        self.tell(sim, "left")
        await self.tick(sim, 10)
        await self.flushed(sim)
        self.assertEqual([post["reply_turn_indexes"] for post in sim.posts], [[self.index_of(REPLY)]])
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_DISCONNECTED)
        self.tell(sim, "in")
        await self.tick(sim, 8)
        await self.flushed(sim)
        self.assertEqual(len(sim.posts), 1)
        self.assertEqual(self.asked(sim, mark), [Q1], self.lexy_after(sim, mark))


class LeavingInAnIdentityHold(Leaving, StructuredSim, IdentCase):
    async def test_left_under_her_uninterruptible_line_is_silent_and_then_asks_once(self) -> None:
        async def boot() -> SimpleNamespace:
            return await self.boot_ident("on", extra_env=QUIET, session="queue")
        self.reads()
        sim = await self.started(boot)
        mark = len(sim.transcript)
        self.ipacket(sim, face="mismatch", fe=1)
        await self.ibeat(sim, 2.0, step=0.25, face="mismatch", fe=1)
        self.assertEqual(len(self.ident_said(sim)), 1)
        self.tell(sim, "left")
        await self.tick(sim, 3)
        self.assertIs(sim.interview.machine.phase, R1Phase.PAUSED_DISCONNECTED)
        quiet = len(sim.transcript)
        await self.ibeat(sim, 40, step=1, face="mismatch", fe=1)
        self.assertEqual(sim.transcript[quiet:], [])
        self.ipacket(sim, face="ok", fe=1)
        self.tell(sim, "in")
        await self.ibeat(sim, 10, step=0.5, face="ok", fe=1)
        self.assertIs(sim.interview.machine.phase, R1Phase.CORE)
        self.assertEqual(self.rejoins(sim), 1)
        self.assertEqual(self.asked(sim, mark), [Q1], self.lexy_after(sim, mark))


# =================================================================================================
# 4. The follow-up written while the judge reads.
# =================================================================================================
MISSING = {"kind": "answer", "coverage": "partial", "missing": [2], "criteria": None, "gate": None,
           "changed_answer": False, "heard": None, "thin": False}
DRAFT = "What did that choice cost you later on?"
SECOND = "Which option did you turn down?"


class ThePreparedFollowUp(Around, StructuredSim):
    async def at_question(self, context: dict[str, Any], question: str) -> SimpleNamespace:
        self.quiet()
        self.ctx_structured = context
        self.model.judge_for = lambda _a: dict(MISSING)
        self.model.prepared_for = lambda _a: json.dumps({"point": 2, "question": DRAFT})
        self.model.word_for = lambda _a: SECOND
        sim = await self.boot(meet=False)
        await self.until_said(sim, lambda t: question in t)
        await self.tick(sim, 1)
        return sim

    def drafts(self) -> int:
        return sum(kind == "prepared" for kind, _answer in self.model.calls)

    async def test_never_for_a_warm_up_a_must_have_or_a_yes_no_topic(self) -> None:
        cases = {
            "warm-up": lambda t: structured_context(warmups=[t]),
            "must-have": lambda t: structured_context(checks=[t]),
            "yes or no": lambda t: structured_context(core=[t, topic()]),
        }
        kinds = {"warm-up": "competency", "must-have": "competency", "yes or no": "criteria"}
        for name, build in cases.items():
            with self.subTest(name):
                self.model.calls.clear()
                sim = await self.at_question(build(topic(kinds[name], "probing", question=Q1)), Q1)
                await self.say_to_lexy(sim, LONG)
                await self.tick(sim, 6)
                self.assertGreater(len(self.model.judge_calls()), 0)
                self.assertEqual(self.drafts(), 0)
                self.assertNotIn(DRAFT, self.lexy(sim))
                await self.stop(sim)

    async def test_switched_off_no_draft_is_ever_written(self) -> None:
        with mock.patch.object(sys.modules["r1_structured_session"], "PREPARED_FOLLOW_UPS", False):
            sim = await self.at_question(structured_context(core=[topic("competency", "probing", question=Q1), topic()]), Q1)
            await self.say_to_lexy(sim, LONG)
            await self.tick(sim, 10)
        self.assertEqual(self.drafts(), 0)
        self.assertEqual([t for t in self.lexy(sim) if t in (DRAFT, SECOND)], [SECOND])

    async def test_one_question_and_the_grace_only_as_long_as_documented(self) -> None:
        """The second call fails and the draft hangs: the fixed line within 0.6 s, and one line only."""
        module = sys.modules["r1_structured_session"]
        self.assertEqual(module.PREPARED_GRACE_SECONDS, 0.6)
        sim = await self.at_question(structured_context(core=[topic("competency", "probing", question=Q1), topic()]), Q1)
        await self.say_to_lexy(sim, LONG)
        draft = asyncio.get_running_loop().create_future()
        sim.interview._st_prepared.task = draft
        move = sim.interview._st_prepared.move
        self.assertIsNotNone(move)

        async def second() -> str:
            raise RuntimeError("no wording")

        words = asyncio.ensure_future(sim.interview._st_words(move, second))
        await self.settle()
        sim.clock.advance(0.5)
        await self.settle()
        self.assertFalse(words.done())
        sim.clock.advance(0.15)
        for _ in range(100):
            await asyncio.sleep(0)
        self.assertTrue(words.done(), "waited longer than the documented grace")
        with self.assertRaises(RuntimeError):
            words.result()
        self.assertTrue(draft.cancelled())

    async def test_a_draft_that_failed_before_the_second_call_failed_costs_no_grace(self) -> None:
        sim = await self.at_question(structured_context(core=[topic("competency", "probing", question=Q1), topic()]), Q1)
        await self.say_to_lexy(sim, LONG)
        draft = asyncio.get_running_loop().create_future()
        sim.interview._st_prepared.task = draft
        go = asyncio.Event()

        async def second() -> str:
            await go.wait()
            raise RuntimeError("no wording")

        words = asyncio.ensure_future(sim.interview._st_words(sim.interview._st_prepared.move, second))
        await self.settle()
        draft.set_exception(RuntimeError("no draft"))
        await self.settle()
        self.assertFalse(words.done())
        go.set()
        for _ in range(50):
            await asyncio.sleep(0)
        self.assertTrue(words.done())
        with self.assertRaises(RuntimeError):
            words.result()

    async def test_nothing_is_left_unread_when_drafts_fail_or_are_cancelled(self) -> None:
        unread: list[dict[str, Any]] = []
        loop = asyncio.get_running_loop()
        loop.set_exception_handler(lambda _loop, context: unread.append(context))
        self.addCleanup(loop.set_exception_handler, None)
        for name, prepared in (("fails", None), ("bad JSON", "{"), ("list", "[1]"), ("point is text", '{"point":"2","question":"Why?"}')):
            with self.subTest(name):
                sim = await self.at_question(
                    structured_context(core=[topic("competency", "probing", question=Q1), topic()]), Q1)
                self.model.prepared_for = lambda _a, prepared=prepared: prepared
                before = len(self.lexy(sim))
                self.speaking(sim)
                self.final(sim, LONG)
                self.silent(sim)
                self.speaking(sim)  # they go on: the draft of the first part is dropped
                await self.settle()
                self.silent(sim)
                await self.commit(sim, LONG)
                await self.tick(sim, 10)
                asked = [t for t in self.lexy(sim)[before:] if t.endswith("?")]
                self.assertEqual(asked, [SECOND])
                await self.stop(sim)
        gc.collect()
        await self.settle()
        self.assertEqual([str(context.get("exception") or context.get("message")) for context in unread], [])


class ThePreparedFollowUpAndALeave(Leaving, StructuredSim, FaceCase):
    async def test_left_after_the_reading_says_nothing_and_then_one_question(self) -> None:
        self.model.judge_for = lambda _a: dict(MISSING)
        self.model.prepared_for = lambda _a: json.dumps({"point": 2, "question": DRAFT})
        self.model.word_for = lambda _a: SECOND
        sim = await self.started(self.boot_call, core=[topic("competency", "probing", question=Q1), topic(question=Q2)])
        mark = len(sim.transcript)
        self.speaking(sim)
        await self.tick(sim, 4)
        self.silent(sim)
        self.final(sim, LONG)
        await self.commit(sim, LONG)
        self.tell(sim, "left")
        await self.tick(sim, 30, step=1)
        self.assertEqual(self.lexy_after(sim, mark), [])
        self.tell(sim, "in")
        await self.tick(sim, 12, step=0.5)
        asked = [t for t in self.lexy_after(sim, mark) if t.endswith("?")]
        self.assertEqual(len(asked), 1, self.lexy_after(sim, mark))
        self.assertIn(asked[0], (DRAFT, SECOND))


if __name__ == "__main__":
    unittest.main()
