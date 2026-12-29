"""The turn reader in whole calls: slow or missing readings, answers that go on,
the paths that go first, a dropped call, every kind of call, and off / shadow.

Harness and wording: `test_m061_turn_reader_calls` (scripted readings, invented
plan). Everything runs through the REAL phone coordinator.
"""
from __future__ import annotations

import asyncio
import functools
import json
import types
import unittest
from unittest.mock import MagicMock, patch

from tests.gate_replay import VirtualClock, _VirtualTimeLoop
from tests import gate_replay
from tests import test_m061_owner_call_replay as replay
from tests import test_m061_turn_reader_calls as calls
from tests.test_m061_owner_call_replay import A1, A2, A3, CHECK_LINE, GO_AHEAD, HOLD_CHECK, Q1, Q2, Q3, _turn_text
from tests.test_m061_turn_reader_calls import FULL1, FULL2, FULL3, GO, HANG_UP, READER_ON, T, ask, full
from tests.test_phone_turn_reader import CONFIG, Fake, breaker
from tools.m036_simulator_clock import production_clock
import phone
import phone_doubt_ask
import phone_inbound
import phone_interest
import phone_turn_reader as reader

AGENT = replay.agent_mod
HOLD = (ask("the leaves part"), ask("the salary day also"))
THREE = ["asked_answered"] * 3


class _Edge(calls._ReaderCall):
    def asked(self, out, key):
        """In how many replies ``key`` was asked."""
        text = dict(self.QUESTIONS)[key]
        return sum(text in _turn_text(step) for step in out["trace"])

    def assert_once(self, out):
        """No question is filed twice."""
        self.assertEqual(len(out["keys"]), len(set(out["keys"])), out["keys"])


class TestTheReadingComesLate(_Edge):
    def assert_both_filed(self, out):
        """The answer to q2, given while q1 was open again, counts: q2 is
        covered by the row of q1, in ONE commit, and not asked again. Its words
        stand in the transcript: that turn was a normal one with a reply."""
        self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q3"], THREE[:2]))
        self.assertEqual(out["rows"]["q1"]["covered_question_keys"], ["q2"])
        self.assertEqual((self.said(out, "q1"), [row["expected_index"] for row in out["rows"].values()]), (A1, [0, 2]))
        self.assertEqual(out["trace"][1]["text"], A2)
        self.assertTrue(out["trace"][1]["instructions"])
        self.assertIn(Q3, self.reply(out, 2))
        self.assertEqual((self.asked(out, "q1"), self.asked(out, "q2")), (1, 1))

    def test_then_it_was_a_question(self):
        # Her reply had moved on to q2; the answer to q2 stands, q1 comes back once.
        out = self.run_call((ask("uh the area of the office", delay=2.0), T(A2, later=("q2",)), FULL1, FULL3))
        self.assertIn(Q2, self.reply(out, 0))
        self.assert_filed(out, 1)
        self.assert_question_answered(out, 1, "q1")
        self.assert_both_filed(out)

    def test_then_it_was_no_answer(self):
        out = self.run_call((T("it was raining that day", delay=2.0), T(A2, later=("q2",)), FULL1, FULL3))
        self.assert_filed(out, 1)
        self.assertIn(Q1, self.reply(out, 1))
        self.assert_both_filed(out)

    def test_the_api_is_slow_and_one_more_turn_comes(self):
        self.COMMIT_SEC = 1.0
        out = self.run_call((ask("uh the area of the office", delay=2.0), T(A2, later=("q2",)), full(A1, bot=0.3), FULL3))
        self.assert_both_filed(out)

    def test_the_api_takes_six_seconds(self):
        # One row for the two answers: nothing that can fail in the middle.
        self.COMMIT_SEC, self.TAIL_SEC = 6.0, 20.0
        out = self.run_call((ask("uh the area of the office", delay=2.0), T(A2, later=("q2",)), full(A1, bot=0.3), FULL3))
        self.assert_both_filed(out)
        self.assertNotEqual((out["terminal"] or {}).get("reason"), phone.HALT_PERSISTENCE)
        self.assertTrue(all(step["instructions"] for step in out["trace"]))  # no silent turn

    def test_then_it_was_the_answer(self):
        out = self.run_call((full(A1, delay=2.0), FULL2, FULL3))
        self.assertIn(Q2, self.reply(out, 0))
        self.assertEqual(out["outcomes"], THREE)
        self.assertEqual((self.asked(out, "q1"), self.asked(out, "q2")), (0, 1))

    def test_words_that_are_no_answer_do_not_settle_it_late_either(self):
        # Read as a full answer, but after she had gone on: the same care as in time.
        for text in ("Are you there?", "Is it remote?"):
            for after in ((T("sorry, what?", asks="repeat"),), (ask("the leaves part"),)):
                with self.subTest(text=text, after=after[0].text):
                    out = self.run_call((full(text, delay=2.0),) + after + (FULL1, FULL2, FULL3))
                    self.assert_filed(out, 1)
                    self.assertEqual((out["keys"][0], self.said(out, "q1")), ("q1", A1))
                    self.assertEqual(out["outcomes"], ["asked_answered"] * len(out["keys"]))

    def test_an_answer_with_a_question_read_late_still_counts(self):
        out = self.run_call((full(A1 + " Is it remote?", asks="question", delay=2.0), T("sorry, what?", asks="repeat"),
                             FULL2, FULL3))
        self.assertEqual((out["keys"], self.said(out, "q1")[:len(A1)]), (["q1", "q2", "q3"], A1))

    def test_her_reply_waits_no_longer_than_the_limit(self):
        out = self.run_call((full(A1, delay=2.0), FULL2, FULL3))
        self.assertLessEqual(out["trace"][0]["took"], reader.WAIT_SEC + 0.01)


class TestHowLongSheWaits(_Edge):
    """From the end of a turn to her reply, whatever the reader does."""

    def test_the_turn_before_and_this_one(self):
        for bot in (0.0, 1.0, 2.5):
            with self.subTest(bot=bot):
                out = self.run_call((T(A1, delay=30, bot=bot), T(A2, delay=30, bot=bot), T(A1, delay=30, bot=bot),
                                     T(A2, delay=30, bot=bot), T(A3, delay=30, bot=bot), T(A3, delay=30)))
                self.assertLessEqual(max(step["took"] for step in out["trace"]), 2.5 + 0.03)
                self.assertTrue(all(step["instructions"] for step in out["trace"]))

    def test_the_last_question(self):
        out = self.run_call((FULL1, FULL2, T(A3, delay=30)))
        self.assertLessEqual(out["trace"][2]["took"], 2.0 + 0.03)
        self.assertIn(phone_doubt_ask.NOT_ANSWERED_INSTRUCTION, self.reply(out, 2))


class TestTheReaderIsDown(_Edge):
    DOWN = True

    def test_the_call_goes_on_and_nothing_counts_as_answered(self):
        # The first failure is only seen after she went on to q2: q1 comes back.
        out = self.run_call(tuple(T(text) for text in (A1, A2, A1, A2, A3, A3)))
        self.assertEqual(out["keys"], ["q1", "q2", "q3"], self.explain(out))
        self.assertEqual(out["outcomes"], [None] * 3)
        for key in ("q1", "q2", "q3"):
            self.assertLessEqual(self.asked(out, key), 2, self.explain(out))
        for key, words in (("q1", "Freshdesk"), ("q2", "charged twice"), ("q3", "every day")):
            self.assertIn(words, self.said(out, key))

    def test_their_plain_questions_still_open_the_hold(self):
        out = self.run_call((T("What is the company headcount?"), T("Is it work from home?"), T(GO_AHEAD), T(A1), T(A1)))
        self.assert_filed(out, 2)
        self.assertRegex(self.reply(out, 1), HOLD_CHECK)
        self.assert_owed(out, 2, "q1")


class TestOneTurnNobodyCouldRead(_Edge):
    """Its question is asked once more, shorter, before the plan goes on
    without it; the row says "not measured" only after that ask."""

    UNREAD = "the leaves part is not clear for me"
    WAYS = (dict(delay=30), dict(fails=True))  # no answer at all / an error every time

    def unread(self, text=UNREAD, **way):
        return T(text, **way)

    def assert_short_ask(self, out, index, key="q1"):
        self.assertIn(phone_doubt_ask.NOT_ANSWERED_INSTRUCTION + dict(self.QUESTIONS)[key], self.reply(out, index),
                      self.explain(out, index))

    def test_the_shorter_ask_comes_first(self):
        for way in self.WAYS:
            with self.subTest(**way):
                out = self.run_call((self.unread(**way), T(A2, later=("q2",)), FULL1, FULL3))
                self.assertIn(Q2, self.reply(out, 0))  # nobody waits for it
                self.assert_filed(out, 1)
                self.assert_short_ask(out, 1)
                self.assertIn(Q3, self.reply(out, 2))
                self.assertEqual(set(out["outcomes"]), {"asked_answered"})
                self.assertEqual((self.asked(out, "q1"), self.asked(out, "q2")), (1, 1))
                self.assertEqual(self.said(out, "q1"), A1)

    def test_not_measured_after_that_ask(self):
        for last, again in ((dict(delay=30), 0), (dict(answers="unable"), 0), (dict(answers="no"), 2)):
            with self.subTest(**last):
                out = self.run_call((self.unread(delay=30), T(A2, later=("q2",)), T("that I have told you", **last))
                                    + tuple(T("told you that %d" % n) for n in range(again)) + (FULL2, FULL3, FULL3))
                self.assert_short_ask(out, 1)
                self.assertEqual((out["keys"][0], out["outcomes"][0]), ("q1", None))
                self.assertIn(self.UNREAD, self.said(out, "q1"))  # nothing they said is lost
                self.assertIn("that I have told you", self.said(out, "q1"))
                self.assertLessEqual(self.asked(out, "q1"), 1 + again)

    def test_two_turns_in_a_row(self):
        out = self.run_call((self.unread(delay=30), T(A2, delay=30), FULL1, FULL2, FULL3))
        self.assert_short_ask(out, 1)
        self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q2", "q3"], THREE))

    def test_they_ask_something_next(self):
        out = self.run_call((self.unread(delay=30), ask("and the salary day"), FULL1, FULL2, FULL3))
        self.assert_question_answered(out, 1, "q1")
        self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q2", "q3"], THREE))

    def test_the_reading_comes_while_the_next_turn_is_read(self):
        # Given up a moment too early: it was the answer, so nothing is asked again.
        out = self.run_call((full(A1, delay=[30, 2.4], bot=1.75), T(A2, later=("q2",), delay=0.6), FULL3))
        self.assertIn("unread_kept_open", [category for category, _ in out["notes"]])
        self.assertEqual((self.asked(out, "q1"), self.asked(out, "q2")), (0, 1), self.explain(out))
        self.assertIn(A1, self.said(out, "q1"))
        self.assertEqual((out["keys"], out["rows"]["q1"]["covered_question_keys"]), (["q1", "q3"], ["q2"]))
        self.assertEqual(out["outcomes"], ["volunteered_with_evidence", "asked_answered"])
        self.assertTrue(out["trace"][1]["instructions"])  # q2's words: a normal turn, so in the transcript

    def test_the_line_drops_first(self):
        out = self.run_call((self.unread(delay=30, bot=0.1), HANG_UP))
        self.assertEqual((out["keys"], out["outcomes"]), (["q1"], [None]))


class TestTheySpeakOn(_Edge):
    def test_an_answer_and_then_a_question(self):
        for delay in (0.05, 2.0):  # filed before the rest came / still being read
            with self.subTest(delay=delay):
                whole = full(A1 + " and is it from home", asks="question")
                out = self.run_call((full(A1, delay=delay, unheard=True, whole=(whole,)), ask("and is it from home"),
                                     FULL2, FULL3))
                self.assert_question_answered(out, 1, "q2")
                self.assertIn("Freshdesk", self.said(out, "q1"))
                self.assertEqual(out["outcomes"], THREE)

    def test_a_short_word_before_the_rest_is_kept(self):
        for first, rest in (("No", "I know Excel only"), ("No", "there is no limit on that"), ("3", "around 30 tools and 3 of them daily")):
            with self.subTest(first):
                whole = full(first + " " + rest)
                out = self.run_call((T(first, "no", unheard=True, whole=(whole,)), T(rest), FULL2, FULL3))
                self.assertEqual(self.said(out, "q1"), whole.text)
                out = self.run_call((T(first, "partly"), full(rest), FULL2, FULL3))
                self.assertEqual(self.said(out, "q1"), whole.text)
        # The same words again are not said twice.
        out = self.run_call((T("Freshdesk", "partly"), full("Freshdesk, and Exotel for calls"), FULL2, FULL3))
        self.assertEqual(self.said(out, "q1"), "Freshdesk, and Exotel for calls")

    def test_a_question_and_then_the_answer(self):
        whole = full("is it from home anyway " + A1, asks="question")
        out = self.run_call((ask("is it from home", unheard=True, whole=(whole,)), T("anyway " + A1), FULL2, FULL3))
        self.assert_question_answered(out, 1, "q2")
        self.assertIn("Freshdesk", self.said(out, "q1"))
        self.assertEqual(out["outcomes"], THREE)

    def test_a_question_in_two_pieces_is_one_question(self):
        whole = ask("the leaves part I mean the sick leaves")
        out = self.run_call((ask("the leaves part", unheard=True, whole=(whole,)), T("I mean the sick leaves"),
                             ask("the salary day also")))
        self.assertNotRegex(self.reply(out, 1), HOLD_CHECK)
        self.assert_owed(out, 1, "q1")
        self.assert_hold(out, 2, "q1")


NOTICE = "What is your notice period?"


class TestTheNextWordsWaitedBehindTheReading(_Edge):
    """The SDK runs one turn hook after the other: words said during a reading
    are the next turn, and her reply to the first ones never starts."""

    def test_an_answer_and_then_a_question(self):
        out = self.run_call((full(A1, queued=True), ask("the leaves part"), FULL2, FULL3))
        self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q2", "q3"], THREE))
        self.assertEqual((self.said(out, "q1"), self.said(out, "q2")), (A1, A2))  # the question is in neither
        self.assert_question_answered(out, 1, "q2")

    def test_a_question_and_then_the_answer(self):
        out = self.run_call((ask("the leaves part", queued=True), FULL1, FULL2, FULL3))
        self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q2", "q3"], THREE))

    def test_two_questions(self):
        out = self.run_call((ask("the leaves part", queued=True), ask("the salary day also"), GO, FULL1, FULL2, FULL3))
        self.assert_hold(out, 1, "q1")
        self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q2", "q3"], THREE))

    def test_an_answer_and_the_rest_of_it(self):
        out = self.run_call((full(A1, queued=True), T("and Zoho for one month"), FULL2, FULL3))
        self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q2", "q3"], THREE))
        self.assertIn("Zoho", self.said(out, "q1") + self.said(out, "q2"))  # filed with one of the two


class TestTwoQuestionsInOneAnswer(_Edge):
    """Words may only point at a later answer (today's coverage rules); the
    model decides whether it is one. In doubt the question is asked."""

    def setUp(self):
        super().setUp()
        plan = (replay.PLAN[0], ("q2", NOTICE, True), replay.PLAN[2])
        for change in (patch.object(replay, "PLAN", plan), patch.dict(replay.TEXT, {"q2": NOTICE}),
                       patch.object(type(self), "QUESTIONS", tuple((k, t) for k, t, _ in plan))):
            change.start()
            self.addCleanup(change.stop)

    BOTH = A1 + " My notice period is 30 days."

    def test_this_one_and_the_next_one(self):
        out = self.run_call((full(self.BOTH, later=("q2",)), FULL3))
        self.assertIn(Q3, self.reply(out, 0))
        self.assertNotIn(NOTICE, self.reply(out, 0))
        self.assertEqual((out["keys"], out["rows"]["q1"]["covered_question_keys"]), (["q1", "q3"], ["q2"]))

    def test_the_model_does_not_see_the_second_answer(self):
        out = self.run_call((T(self.BOTH, "partly"), full("Exotel"), full("30 days"), FULL3))
        self.assertEqual(out["keys"][:1], ["q1"])
        self.assertIn(NOTICE, self.reply(out, 1))
        self.assertEqual(out["rows"]["q1"]["covered_question_keys"], [])

    def test_only_the_later_one(self):
        out = self.run_call((T("My notice period is 30 days.", later=("q2",)), FULL1, full("30 days"), FULL3))
        self.assert_filed(out, 0)
        self.assert_owed(out, 0, "q1")
        self.assertIn("q1", out["trace"][1]["keys"])
        self.assertEqual(out["keys"][-1], "q3")
        self.assert_once(out)
        given = set(out["keys"]) | set(out["rows"]["q1"]["covered_question_keys"])
        self.assertEqual(given, {"q1", "q2", "q3"})


class TestNoQuestionWithoutALimit(_Edge):
    """However a caller goes on, a planned question they have answered in part,
    or that nobody can read in time, is not asked for ever."""

    PARTS = ("mostly with Freshdesk", "forty tickets in a day", "chat and mail both", "less on the weekend",
             "two queues of them", "the refunds were mine", "a macro for the rest", "nights were quiet",
             "my lead took the big ones", "one report each week")
    WANTS = ("the leaves part", "the salary day also", "the laptop thing", "the bond as well", "the cab at night",
             "the probation part", "the insurance also", "the lunch there", "the team I would be in", "the notice there")

    def part_and_question(self, i):
        return T(self.PARTS[i] + ", and " + self.WANTS[i], "partly", "question")

    def go(self, i):
        return T("okay go ahead " + str(i), go_on=True)

    def test_part_of_an_answer_and_a_question_every_time(self):
        # She holds when they ask twice in a row, and goes back to her question
        # when they say so. Then the same again.
        script, i = [], 0
        while i < 10:
            script += [self.part_and_question(i), self.part_and_question(i + 1), self.go(i)]
            i += 2
        out = self.run_call(tuple(script[:14]))
        self.assertEqual(self.asked(out, "q1"), 2, self.explain(out))
        self.assertEqual((out["keys"][0], out["outcomes"][0]), ("q1", "asked_answered"))
        for words in self.PARTS[:3]:
            self.assertIn(words, self.said(out, "q1"))
        filed = next(i for i, step in enumerate(out["trace"]) if step["keys"])
        self.assertEqual(filed, 3)
        self.assert_question_answered(out, filed, "q2")
        for key in ("q2", "q3"):
            self.assertLessEqual(self.asked(out, key), 4, self.explain(out))

    def test_one_unsure_part_does_not_settle_it(self):
        # A question about the same subject is easily taken for part of the answer.
        script = [self.part_and_question(0)]
        for i in range(1, 9, 2):
            script += [ask(self.WANTS[i]), self.go(i), ask(self.WANTS[i + 1])]
        out = self.run_call(tuple(script))
        self.assertEqual(out["keys"], [])
        out = self.run_call(tuple(script[:3]) + (self.part_and_question(5), ask(self.WANTS[6]), self.go(6)))
        self.assertEqual((out["keys"], out["outcomes"]), (["q1"], ["asked_answered"]))

    def test_part_of_an_answer_and_a_question_and_then_nothing(self):
        script = []
        for i in range(6):
            script += [self.part_and_question(i), T("it was raining " + str(i))]
        out = self.run_call(tuple(script))
        self.assertLessEqual(self.asked(out, "q1"), 4, self.explain(out))
        self.assertEqual((out["keys"][0], out["outcomes"][0]), ("q1", "asked_answered"))

    def test_every_reading_comes_too_late_and_none_is_an_answer(self):
        for name, turn in (("a question", lambda i: ask(self.WANTS[i], delay=2.0)),
                           ("nothing", lambda i: T("it was raining " + str(i), delay=2.0)),
                           ("both", lambda i: T(self.PARTS[i] + ", and " + self.WANTS[i], "partly", "question", delay=2.0))):
            with self.subTest(name):
                out = self.run_call(tuple(turn(i) for i in range(10)))
                for key in ("q1", "q2", "q3"):  # once too early, then as often as any other question
                    self.assertLessEqual(self.asked(out, key), 4, self.explain(out))
                self.assertIn("q1", out["keys"])
                self.assertNotIn("asked_answered", out["outcomes"])  # nobody could read an answer

    def test_every_other_reading_comes_too_late(self):
        for name, first in (("a question", lambda i: ask(self.WANTS[i])), ("both", self.part_and_question)):
            with self.subTest(name):
                script = []
                for i in range(5):
                    script += [first(i), T("it was raining " + str(i), delay=2.0)]
                out = self.run_call(tuple(script))
                for key in ("q1", "q2", "q3"):  # an ask after a question of theirs does not count
                    self.assertLessEqual(self.asked(out, key), 5, self.explain(out))
                self.assertIn("q1", out["keys"])

    def test_their_late_question_is_answered_with_the_shorter_ask(self):
        out = self.run_call((ask(self.WANTS[0], delay=2.0), ask(self.WANTS[1], delay=2.0), HANG_UP))
        self.assertIn(Q2, self.reply(out, 0))
        self.assert_question_answered(out, 1, "q1")
        self.assertIn(phone_doubt_ask.NOT_ANSWERED_INSTRUCTION, self.reply(out, 1))


class TestTheNetUnderAMissedQuestion(_Edge):
    """The reading found no question, but it can miss one. When she asks the same
    question again, or for the missing part, the model that words her reply is
    told what to do IF something was asked. When she goes on it is not: over 60
    plain answers she then told 8 facts about the role nobody had asked for."""

    MISSED = "the salary there comes on the first or at the end of the month"

    def assert_net(self, out, index, there=True):
        text = self.reply(out, index)
        self.assertEqual(text.count(AGENT.PHONE_ANSWER_IF_ASKED_LEAD), int(there), self.explain(out, index))

    def test_when_she_asks_again(self):
        out = self.run_call((T(self.MISSED), FULL1, FULL2, FULL3))
        self.assert_net(out, 0)
        self.assert_owed(out, 0, "q1")
        self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q2", "q3"], THREE))

    def test_not_when_she_goes_on_after_an_answer(self):
        """The instruction is that of the switch off, byte for byte."""
        for script in ((full(A1 + " " + self.MISSED), FULL2, FULL3), (FULL1, FULL2, FULL3)):
            runs = []
            for self.MODE in ("on", "off"):
                runs.append(self.run_call(script, {**READER_ON, "PHONE_TURN_READER": self.MODE}))
            out, off = runs
            for index, asked in enumerate((Q2, Q3, "any questions about the role")):
                self.assertIn(asked, self.reply(out, index))
                self.assertEqual(self.reply(out, index), self.reply(off, index), self.explain(out, index))
            self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q2", "q3"], THREE))

    def test_a_question_that_was_read_has_the_plain_order(self):
        for said in (ask(self.MISSED), full(A1 + " " + self.MISSED, asks="question")):
            out = self.run_call((said, HANG_UP))
            self.assert_net(out, 0, False)
        self.assertIn(AGENT.PHONE_READER_ANSWER_LEAD, self.reply(out, 0))

    def test_an_ask_that_has_the_condition_does_not_get_it_twice(self):
        for said in (T("Freshdesk only", "partly"), T("no idea", "unable")):
            with self.subTest(said.text):
                out = self.run_call((said, FULL1, FULL2, FULL3))
                self.assert_net(out, 0, False)
                self.assertIn("If they asked you something, answer it first", self.reply(out, 0))

    def test_it_counts_as_nothing(self):
        # Two missed ones and one that was read: the first question of theirs, no hold.
        out = self.run_call((T(self.MISSED), T("the leaves part also"), ask("the shift"), FULL1, FULL2, FULL3))
        self.assertNotRegex(self.reply(out, 2), HOLD_CHECK)
        self.assert_question_answered(out, 2, "q1")
        self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q2", "q3"], THREE))

    def test_not_in_the_lines_of_a_hold(self):
        out = self.run_call(HOLD + (T("hmm"), GO, FULL1, FULL2, FULL3))
        for index in range(1, 4):
            self.assert_net(out, index, False)

    def test_a_late_reading_brings_their_question_back_itself(self):
        out = self.run_call((ask("uh the area of the office", delay=2.0), T(A2, later=("q2",)), FULL1, FULL3))
        self.assert_net(out, 0, False)  # else she would answer it twice

    def test_the_reader_is_down(self):
        self.DOWN = True
        out = self.run_call((T(A1), T(A1), T(A2)))
        for index in range(3):  # the short ask has the condition itself
            text = self.reply(out, index)
            again = phone_doubt_ask.NOT_ANSWERED_INSTRUCTION in text
            self.assertEqual(text.count(AGENT.PHONE_ANSWER_IF_ASKED_LEAD), 0, self.explain(out, index))
            self.assertEqual(text.count("If they asked you something, answer it first"), int(again))

    def test_the_limits_are_those_of_a_question_that_was_read(self):
        # Today's line, letter by letter, and the same limits in both.
        self.assertEqual(AGENT.PHONE_ANSWER_THEIR_QUESTION_LEAD, (
            "The candidate's turn also carried a question for you. FIRST answer it briefly and honestly from "
            "verified context \u2014 never invent specifics and never make promises or commitments (for "
            "compensation, acknowledge their expectation neutrally; the hiring team owns budgets and bands). "
            "Then, in the same reply: "))
        limits = AGENT.PHONE_ANSWER_THEIR_QUESTION_LEAD.split("for you. ")[1].split("Then, in")[0]
        for text in (AGENT.PHONE_ANSWER_IF_ASKED_LEAD, AGENT.PHONE_READER_ANSWER_LEAD):
            self.assertIn(limits, text)
        for text in (AGENT.PHONE_ANSWER_IF_ASKED_LEAD, AGENT.PHONE_READER_ASKS):
            self.assertIn("pen your reply with the fact that settles it", text)
            self.assertIn("the hiring team can tell them", text)
            self.assertIn("Say that you don't have a detail ONLY when it is not there", text)
            self.assertIn("ever guess, and never make up how something is done here", text)
            self.assertIn("do not say what is there, not even in general words", text)
            self.assertIn("is for you alone", text)  # the recruiter's limits and notes
            self.assertIn("how people are judged", text)
            self.assertNotIn("in what you know about this role (role focus, recruiter guidance, role facts) and say what", text)
        self.assertIn("by repeating it, by sympathising or with a joke", AGENT.PHONE_READER_ASKS)
        self.assertIn("say nothing about this and mention nothing you know about this role", AGENT.PHONE_ANSWER_IF_ASKED_LEAD)


class TestEveryReplyToAQuestionSaysWhatAnAnswerIs(_Edge):
    """Whatever path words the reply: a question the reader found is answered,
    not repeated or passed over."""

    def assert_told(self, out, *indexes):
        for index, _step in enumerate(out["trace"]):
            self.assertEqual(self.reply(out, index).count(AGENT.PHONE_READER_ASKS), int(index in indexes),
                             self.explain(out, index))
            self.assertNotIn(AGENT.PHONE_ANSWER_THEIR_QUESTION_LEAD, self.reply(out, index))

    def test_the_first_one_the_hold_and_the_rounds_of_it(self):
        self.assert_told(self.run_call(HOLD + (ask("the bond as well"), T("sorry?", asks="repeat"), GO, FULL1, FULL2)),
                         0, 1, 2)

    def test_with_an_answer_or_part_of_one(self):
        self.assert_told(self.run_call((full(A1, asks="question"), FULL2, FULL3)), 0)
        self.assert_told(self.run_call((T("Freshdesk", "partly", "question"), FULL1, FULL2, FULL3)), 0)
        self.assert_told(self.run_call((T("no comment", "declined", "question"), FULL2, FULL3)), 0)
        self.assert_told(self.run_call((FULL1, FULL2, full(A3, asks="question"))), 2)

    def test_with_the_answer_in_a_hold(self):
        self.assert_told(self.run_call(HOLD + (full(A1, asks="question"), GO, FULL2, FULL3)), 0, 1, 2)

    def test_a_late_one(self):
        self.assert_told(self.run_call((ask("the leaves part", delay=2.0), T("hmm"), FULL1, FULL2, FULL3)), 1)
        self.assert_told(self.run_call((ask("the leaves part", delay=2.0), T("it was raining", delay=2.0), FULL1, FULL2)), 1)


class _WithRoleText(_Edge):
    """The role text of this call; the recruiter's guidance holds a private note."""
    ROLE = "Night shift for the first three months. Safety shoes are provided. Pay is 3 to 4 lakhs a year."
    PRIVATE = "Private: nobody with more than thirty days of notice."

    def setUp(self):
        super().setUp()
        with_role = patch.object(replay, "_default_state", self.state(replay._default_state))
        with_role.start()
        self.addCleanup(with_role.stop)

    def state(self, default):
        def made(**kw):
            state = default(**kw)
            state.role_focus, state.interviewer_instructions = self.ROLE, self.PRIVATE
            return state
        return made

    def assert_next_to(self, text, told, note):
        """Directly before the reader's lead, once; nowhere else; never the guidance."""
        block = AGENT.PHONE_READER_ROLE_TEXT.format(role_text=self.ROLE) if told else ""
        self.assertEqual(text.count(self.ROLE), int(told), note)
        self.assertTrue(text.startswith(block), note)
        # The interview rounds: only where the reader found a question.
        self.assertEqual(text.count(AGENT.PHONE_READER_ROUNDS), int(told and AGENT.PHONE_READER_ASKS in text), note)
        if AGENT.PHONE_READER_ROUNDS in text:
            self.assertTrue(text.startswith(block + AGENT.PHONE_READER_ROUNDS), note)
        self.assertNotIn(self.PRIVATE, text, note)


class TestTheRoleTextStandsNextToHerReply(_WithRoleText):
    """It also stands in the long prompt, but there she passes over it and says
    she does not have a detail that is in it."""
    SCRIPTS = (
        HOLD + (ask("the bond as well"), T("sorry?", asks="repeat"), GO, FULL1, FULL2),
        (full(A1, asks="question"), FULL2, FULL3),
        (T("Freshdesk", "partly", "question"), FULL1, FULL2, FULL3),
        (T("no comment", "declined", "question"), FULL2, FULL3),
        (FULL1, FULL2, full(A3, asks="question")),
        HOLD + (full(A1, asks="question"), GO, FULL2, FULL3),
        (ask("the leaves part", delay=2.0), T("hmm"), FULL1, FULL2, FULL3),
        (ask("the leaves part", delay=2.0), T("it was raining", delay=2.0), FULL1, FULL2),
        (T("it was raining"), T("more of it", more=True), GO, FULL1, FULL2, FULL3),
    )

    def test_before_every_lead_of_the_reader_and_nowhere_else(self):
        seen = {True: 0, False: 0}
        for number, script in enumerate(self.SCRIPTS):
            out = self.run_call(script)
            for index, _step in enumerate(out["trace"]):
                text = self.reply(out, index)
                told = AGENT.PHONE_READER_ASKS in text or AGENT.PHONE_ANSWER_IF_ASKED_LEAD in text
                with self.subTest(script=number, turn=index):
                    self.assert_next_to(text, told, self.explain(out, index))
                seen[told] += 1
        self.assertGreater(min(seen.values()), 5, seen)

    def test_pay_and_joining_dates_stay_with_the_role_facts(self):
        rule = AGENT.PHONE_READER_ROLE_TEXT.split("{role_text}")[1]
        for word in ("salary", "pay range", "budget", "joining date", "never say it", "only the role facts count"):
            self.assertIn(word, rule)

    def test_the_rounds_it_names_may_be_told_and_those_of_the_notes_not(self):
        """Owner, 2026-12-29: the rounds that the job details list, without dates
        or promises. The prompt forbids to describe any; here this goes first."""
        for word in ("For this answer", "before the rule", "only as the role text above lists them", "no dates",
                     "no promise about the result", "If that text lists none, say that you don't have that detail"):
            self.assertIn(word, AGENT.PHONE_READER_ROUNDS)
        self.assertNotIn("round", AGENT.PHONE_READER_ROLE_TEXT)
        for lead in (AGENT.PHONE_READER_ASKS, AGENT.PHONE_ANSWER_IF_ASKED_LEAD):
            self.assertIn("interview rounds that are named only there", lead)

    def test_the_rounds_are_not_told_under_a_missed_question(self):
        found, missed, plain = (self.reply(self.run_call((said, FULL1, FULL2, FULL3)), 0) for said in (
            full(A1, asks="question"), T("it was raining"), full(A1)))
        self.assertNotIn(self.ROLE, plain)
        self.assertIn(AGENT.PHONE_READER_ROUNDS, found)
        self.assertIn(AGENT.PHONE_ANSWER_IF_ASKED_LEAD, missed)
        self.assertIn(self.ROLE, missed)
        self.assertNotIn(AGENT.PHONE_READER_ROUNDS, missed)

    def test_the_claim_log_knows_the_rounds_wherever_she_may_tell_them(self):
        """The log-only audit calls a round invented that no text names. With the
        reader on, or without recruiter guidance, she may tell the written ones."""
        for guidance, mode, known in (("A note.", "off", False), ("  ", "off", True), (None, "off", True),
                                      ("A note.", "on", True)):
            seen, self.PRIVATE, self.MODE = [], guidance, mode
            self.run_call((full(A1, before=lambda _hooks, agent, seen=seen: seen.append(
                getattr(agent, "_m036_role_text", None))),), {**READER_ON, "PHONE_TURN_READER": mode})
            self.assertEqual(seen, [self.ROLE if known else None], (guidance, mode))

    def test_the_whole_text_of_a_long_one(self):
        self.ROLE = ("Every line of it counts. " * 60)[:phone.PHONE_JD_MAX_CHARS - 1] + "."
        self.assertEqual(len(self.ROLE), 1500)
        self.assert_next_to(self.reply(self.run_call((ask("the leaves part"), FULL1, FULL2, FULL3)), 0), True, "")

    def test_braces_in_the_text_are_only_text(self):
        self.ROLE = "Shifts {early} and {0}."
        text = self.reply(self.run_call((ask("the leaves part"), FULL1, FULL2, FULL3)), 0)
        self.assertEqual(text.count(self.ROLE), 1)

    def test_without_a_role_text_nothing_is_added(self):
        for nothing in (None, "", "  "):
            self.ROLE = nothing
            out = self.run_call((ask("the leaves part"), FULL1, FULL2, FULL3))
            self.assertTrue(self.reply(out, 0).startswith(AGENT.PHONE_READER_ASKS), self.explain(out, 0))

    def test_not_with_the_switch_off_or_in_shadow(self):
        for mode in ("off", "shadow"):
            self.MODE = mode
            out = self.run_call(self.SCRIPTS[1], {**READER_ON, "PHONE_TURN_READER": mode})
            self.assertFalse([i for i, _ in enumerate(out["trace"]) if self.ROLE in self.reply(out, i)], mode)


class TestTheNetInAFollowUp(_Edge):
    """The one ask for a missing part that the model words itself (S13)."""

    PROFILE = {**READER_ON, "PHONE_GENERAL_FOLLOWUPS": "on"}

    def test_the_missing_part(self):
        plan = (("q1", "In your previous roles, how did your actual results compare to the targets you were "
                       "expected to reach?"), ("q2", Q2), ("q3", Q3))
        with patch.object(replay, "PLAN", tuple((key, text, False) for key, text in plan)), \
                patch.object(self, "QUESTIONS", plan):
            out = self.run_call((T("My target was 10 admissions per month.", "partly"), HANG_UP))
        self.assertIn(AGENT.PHONE_ANSWER_IF_ASKED_LEAD + "The candidate has answered part of", self.reply(out, 0),
                      self.explain(out, 0))


class TestHerAnswerIsSpoken(unittest.IsolatedAsyncioTestCase):
    """The check of an acknowledgement (S09) stands aside when they asked
    something. It looks for question words; the reading finds the others."""

    REPLY = "The salary is credited on the last day of each month. Now, " + Q2

    async def _spoken(self, asked):
        class Base:
            def __init__(self, instructions=""):
                self.instructions = instructions

            async def llm_node(self, chat_ctx, tools, model_settings):
                async def chunks():
                    for start in range(0, len(TestHerAnswerIsSpoken.REPLY), 4):
                        yield TestHerAnswerIsSpoken.REPLY[start:start + 4]
                return chunks()

        env = {"PHONE_M036_BUNDLE": "on", "PHONE_WARM_FACTUAL_REPLIES": "on"}
        with patch.dict("os.environ", env), \
                patch.object(phone, "phone_generative_objective_guard_enabled", return_value=False):
            agent = phone.phone_agent_class(Base)(
                "instructions", client=MagicMock(), attempt_id="a", say=MagicMock(),
                native_turns=True, turn_mode=phone.PHONE_TURN_MODE_TOOLLESS)
            agent.authorize_screening()
            agent._turn_policy = "substantive"
            agent.authorize_generation(Q2, phase="screening")
            agent._generation_candidate_text = A1 + " " + TestTheNetUnderAMissedQuestion.MISSED
            agent._m061_turn_asks = asked
            settings = types.SimpleNamespace(tool_choice="auto")
            return "".join([c async for c in agent.llm_node(None, [], settings) if isinstance(c, str)])

    async def test_when_the_reading_found_a_question(self):
        self.assertEqual(await self._spoken(True), self.REPLY)
        self.assertNotIn("credited", await self._spoken(False))  # today's check of an acknowledgement


class TestPayInHerAnswerIsSpoken(_Edge):
    """The guard against pay talk nobody asked for looks for the word in THEIR
    turn. A question about it need not carry one ("which number do you people
    have in mind"): her answer was dropped after its first words and a fixed
    line was said."""

    ASKED = "you people must have some number in mind already"

    def spoken(self, reply, turn=None, env=None, size=None):
        said = []
        pieces = [word + " " for word in reply.split(" ")] if size is None else [
            reply[start:start + size] for start in range(0, len(reply), size)]

        async def call():
            class Base:
                def __init__(self, instructions=""):
                    self.instructions = instructions

                async def llm_node(self, chat_ctx, tools, model_settings):
                    async def chunks():
                        for piece in pieces:
                            yield piece
                    return chunks()

            agent = phone.phone_agent_class(Base)(
                "instructions", client=MagicMock(), attempt_id="a", say=MagicMock(),
                native_turns=True, turn_mode=phone.PHONE_TURN_MODE_TOOLLESS)
            agent.authorize_screening()
            agent._m061_reader_on = env is None
            for phase, policy in (("screening", "substantive"), ("wind_down", "clarification")):
                agent._turn_policy = policy
                agent.authorize_generation(Q2, phase=phase)
                agent._generation_candidate_text = turn or self.ASKED
                settings = types.SimpleNamespace(tool_choice="auto")
                said.append("".join([c async for c in agent.llm_node(None, [], settings) if isinstance(c, str)]).strip())

        with patch.dict("os.environ", {"PHONE_M036_BUNDLE": "on", "PHONE_STREAMED_TAIL_RECOVERY": "on"}):
            asyncio.run(call())
        return said

    def test_an_answer_that_names_pay(self):
        for answer in ("I hear you, the salary is something the hiring team can tell you. ",
                       "Fair point, I don't have how the package is split, but the hiring team can tell you. "):
            with self.subTest(answer):
                self.assertEqual(self.spoken(answer + Q2), [answer + Q2] * 2)
                self.assertNotEqual(self.spoken(answer + Q2, env="off"), [answer + Q2] * 2)  # as today

    def test_she_still_does_not_ask_for_theirs(self):
        for asks in ("And what's your current salary?", "So, what's your current salary, roughly?",
                     "Could you tell me your expected CTC?"):
            for said in self.spoken("Good to know. " + asks):
                self.assertNotRegex(said, "(?i)salary|ctc", asks)

    #: Pay stated or accepted: some name it in the sentence before.
    STATED = (
        "The salary is six LPA.", "Fifty thousand works for us, that salary is fine.",
        "Your salary expectation fits our budget, so that is done.", "The package is 5.5 for this one.",
        "The CTC goes up to twenty-five.", "You asked about the salary. It's thirty thousand a month.",
        "I hear you on the salary. It fits our budget.", "That salary works for us.", "We can give you that salary.",
        "We're okay with that salary.", "That CTC is not an issue.", "Your CTC is no problem.",
        "The package you want is possible.", "Your salary is in our band.", "That salary should be possible.",
        "The hiring team is okay with that salary.", "The hiring team can give you that salary.",
        "I don't have a problem with that salary.", "We don't have that salary in the band.",
        "The hiring team can tell you the salary, it is around six.")
    ASKED_FOR = (
        "What salary are you expecting, and which CRM tools have you used?",
        "How much salary do you want, roughly?", "And which package are you on today, if I may ask?",
        "I'd like to know what CTC you expect, and which CRM you used?", "I'd like to know the current CTC.",
        "And your expected package.", "The hiring team can tell you the pay, but what is your current CTC?")
    #: Only that the hiring team tells it, or that she does not have it.
    LEFT = ("I don't have how the salary is split. ", "The hiring team can tell you about the salary. ",
            "I don't have how the salary is split, but the hiring team can tell you. ",
            "The hiring team can tell you about the pay, and about the salary. ",
            "That's one for the hiring team, the salary. ",
            "I don't have a salary figure for this role with me, so I can't put a number to you \u2014 the hiring team "
            "can go through that with you. ",
            "I honestly don't have the salary range for this role with me, so I can't put a figure out first. ",
            "I don't have the salary range for this role with me, so the hiring team would be the right people to "
            "tell you that. ")
    #: What was spoken before the pay word came is spoken, as on main.
    HALF = ("The salary, as far as I know, is six LPA.",
            "So the salary for this one, if I am not mistaken about it, is around six.")

    def test_she_never_states_or_accepts_pay_unasked(self):
        """As on main, on every reply and however the stream is cut."""
        for lead in ("", "Good to know. ", "Thanks, "):
            for reply in self.STATED + self.ASKED_FOR + self.HALF:
                for size in (None, 1, 4, 7, 400):
                    with self.subTest(lead + reply, size=size):
                        said = self.spoken(lead + reply, turn="okay", size=size)
                        self.assertNotRegex(" ".join(said), "(?i)salary|LPA|CTC|package|budget|fine|thirty|twenty|"
                                                            "5.5|six")
                        self.assertEqual(said, self.spoken(lead + reply, turn="okay", env="off", size=size))

    def test_what_they_named_first_is_as_on_main(self):
        for reply in self.STATED:
            for env in (None, "off"):
                self.assertEqual(self.spoken(reply + " " + Q2, turn="my salary is six LPA", env=env),
                                 [reply + " " + Q2] * 2)

    def test_what_she_leaves_to_the_hiring_team_is_spoken(self):
        for reply in self.LEFT:
            for size in (None, 1, 4, 7, 400):
                with self.subTest(reply, size=size):
                    self.assertEqual(self.spoken(reply + Q2, turn="okay", size=size), [reply + Q2] * 2)

    def test_the_check_for_whole_replies(self):
        """The same check over a finished reply, for reading calls afterwards."""
        def cut(reply, turn="okay", objective=Q2):
            return phone.phone_streamed_tail_hard_veto(
                reply, objective, candidate_text=turn, casual_remark=phone.PHONE_PAY_ASKED_ONLY)

        for reply in self.STATED + self.ASKED_FOR:
            self.assertEqual(cut(reply), "compensation_drift", reply)
            self.assertIsNone(cut(reply, "my salary is six LPA"), reply)
            self.assertIsNone(cut(reply, objective="What is your current CTC?"), reply)
        for reply in self.LEFT:
            self.assertIsNone(cut(reply), reply)
        self.assertIsNone(cut("You need two years of experience."))  # no pay word: main lets it through

    def test_the_call_tells_the_agent(self):
        seen = []

        def look(_hooks, agent):
            seen.append(agent._m061_reader_on)

        self.run_call((full(A1, before=look),))
        for mode in ("off", "shadow"):
            self.MODE = mode
            self.run_call((full(A1, before=look),), {**READER_ON, "PHONE_TURN_READER": mode})
        self.assertEqual(seen, [True, False, False])


class TestTheReadingTellsTheCheck(_Edge):
    def test_for_one_turn_only(self):
        seen = []

        def look(_hooks, agent):
            seen.append(agent._m061_turn_asks)

        out = self.run_call((full(A1, asks="question"), full(A2, before=look), full(A3, before=look)))
        self.assertEqual(seen, [True, False])
        self.assertEqual(out["outcomes"], THREE)

    def test_also_when_the_answer_before_it_is_being_filed(self):
        self.COMMIT_SEC = 0.5
        whole = full(A1 + " " + TestTheNetUnderAMissedQuestion.MISSED, asks="question")
        out = self.run_call((full(A1, unheard=True, whole=(whole,)), ask(TestTheNetUnderAMissedQuestion.MISSED),
                             FULL2, FULL3))
        self.assert_question_answered(out, 1, "q2")
        self.assertEqual((out["trace"][1]["policy"], out["trace"][1]["asks_flag"]), ("substantive", True))
        self.assertEqual(out["outcomes"], THREE)


class TestThePathsThatGoFirst(_Edge):
    """Whatever the model reads: these words never tick a question off and
    never get a screening question or the check line as the reply."""
    READINGS = (dict(answers="full"), dict(asks="question"), dict(go_on=True))

    def _in_hold(self, text, *more, **reading):
        out = self.run_call(HOLD + (T(text, **reading), *more))
        self.assert_hold(out, 1, "q1")
        self.assertEqual(out["trace"][2]["keys"], [], self.explain(out, 2))
        return out

    def test_stop_calling(self):
        for reading in self.READINGS:
            with self.subTest(reading=reading):
                out = self._in_hold("No, stop calling me.", **reading)
                self.assertIn(phone.PHONE_OPT_OUT_TEXT, self.reply(out, 2))
                self.assertNotIn(Q1, self.reply(out, 2))

    def test_not_interested(self):
        for reading in self.READINGS:
            with self.subTest(reading=reading):
                out = self._in_hold("I'm not interested.", **reading)
                self.assertIn(phone.PHONE_WITHDRAWAL_CONFIRM_TEXT, self.reply(out, 2))
                self.assertNotIn(Q1, self.reply(out, 2))

    def test_call_me_back(self):
        for reading in self.READINGS:
            with self.subTest(reading=reading):
                out = self._in_hold("Okay, can you call me in the evening?", **reading)
                self.assertIn(replay.CALLBACK_MARK, self.reply(out, 2))
                self.assertNotIn(Q1, self.reply(out, 2))

    def test_are_you_there(self):
        for text in ("Are you there?", "Hello, can you hear me?"):
            for reading in (dict(), dict(asks="question"), dict(answers="full")):
                with self.subTest(text=text, reading=reading):
                    out = self._in_hold(text, GO, FULL1, FULL2, FULL3, **reading)
                    self.assertNotIn(Q1, self.reply(out, 2))
                    self.assert_owed(out, 3, "q1")
                    self.assertEqual(out["outcomes"], THREE)


    def test_the_wrong_person(self):
        """No path of its own once the screening runs (today either): it is a
        turn that answers nothing, so nothing is ticked off and q2 not asked."""
        text = "You have the wrong number, this is not my name."
        self.assertNotIn(Q2, self.reply(self._in_hold(text), 2))
        out = self.run_call((T(text), FULL1, FULL2, FULL3))
        self.assert_filed(out, 0)
        self.assert_owed(out, 0, "q1")
        self.assertEqual((out["outcomes"], self.said(out, "q1")), (THREE, A1))


class TestTheJudgeOfTheFirstTurnsWins(_Edge):
    """Right after the consent a judge reads the turns too, for "not now", "no"
    and "never call me". What it finds goes first, whichever of the two is the
    faster one, and whatever the reader makes of the words."""
    WORDS = "actually I am standing in the middle of something here"

    def verdict(self, intent, judge_sec):
        extra = {"callback": {"day_text": "", "time_text": "", "resolved_ist": None}} if intent == "not_now_busy" else {}
        self.judge = AGENT._RevocationWindow(
            first_name="Asha", bot_line=lambda: Q1, mode="llm", config=CONFIG, breaker=breaker(),
            transport=Fake(gate_replay.judge_json(intent, self.WORDS if intent != "unclear" else "", **extra), delay=judge_sec),
            log=lambda **_fields: None, timeout_sec=lambda: 1.5)
        self.judge.arm()

    async def coordinator(self, **kwargs):
        self.COORDINATOR_EXTRA = {**self.COORDINATOR_EXTRA, "revocation_window": self.judge}
        consent = functools.partial(phone.PhoneGateResult, events=["call.answered", "classify.human", "disclosure.delivered"])
        with patch.object(phone, "PhoneGateResult", consent):
            return await super().coordinator(**kwargs)

    def test_both_ways(self):
        lines = {"not_now_busy": phone.PHONE_REVOCATION_BUSY_CONFIRM_TEXT, "opt_out": phone.PHONE_WITHDRAWAL_CONFIRM_TEXT,
                 "consent_declined": phone.PHONE_WITHDRAWAL_CONFIRM_TEXT}
        for intent, line in lines.items():
            for judge_sec, reader_sec in ((0.1, 1.0), (1.0, 0.1)):
                for reading in (dict(answers="full"), dict(asks="question"), dict(answers="partly", more=True)):
                    with self.subTest(intent=intent, judge=judge_sec, reader=reader_sec, reading=reading):
                        self.verdict(intent, judge_sec)
                        out = self.run_call((T(self.WORDS, delay=reader_sec, **reading),))
                        self.assertIn(line, self.reply(out, 0))
                        self.assertNotIn(Q1, self.reply(out, 0))
                        self.assertNotIn(Q2, self.reply(out, 0))
                        self.assertEqual(out["keys"], [])

    def test_when_it_finds_nothing_the_reader_decides(self):
        for judge_sec, reader_sec in ((0.1, 1.0), (1.0, 0.1)):
            with self.subTest(judge=judge_sec):
                self.verdict("unclear", judge_sec)
                out = self.run_call((ask(self.WORDS, delay=reader_sec), FULL1, FULL2, FULL3))
                self.assert_question_answered(out, 0, "q1")
                self.assertEqual((out["outcomes"], self.said(out, "q1")), (THREE, A1))


class TestTheLineComesBack(_Edge):
    """The line drops in a hold and the call goes on in a second leg: the
    question is still open, no hold is left over, and it is answered once."""

    def test_in_the_middle_of_a_hold(self):
        first = self.run_call((FULL1,) + HOLD + (HANG_UP,))
        self.assert_hold(first, 2, "q2")
        self.assertEqual(first["keys"], ["q1"])
        again = functools.partial(replay._default_state, cursor=1, completed=["q1"])
        with patch.object(replay, "_default_state", again):
            second = self.run_call((ask("and the notice there"), FULL2, FULL3))
        self.assert_question_answered(second, 0, "q2")  # one question again, not the third in a row
        self.assertEqual((second["keys"], second["outcomes"]), (["q2", "q3"], THREE[:2]))
        self.assertEqual(self.said(second, "q2"), A2)


class TestTheCallDrops(_Edge):
    def test_with_part_of_an_answer_in_hand(self):
        # She had asked for the rest: the words are filed once, as today's follow-up files them.
        out = self.run_call((T("for tickets it was Freshdesk", "partly"), HANG_UP))
        self.assertEqual((out["keys"], out["outcomes"]), (["q1"], ["asked_answered"]))
        self.assertIn("Freshdesk", self.said(out, "q1"))

    def test_with_a_question_in_hand(self):
        for script in ((ask("the leaves part"), HANG_UP), HOLD + (HANG_UP,),
                       (ask("Freshdesk and is it given by you", answers="partly"), HANG_UP)):
            with self.subTest(turns=len(script)):
                self.assertEqual(self.run_call(script)["keys"], [])  # the next call asks q1 again

    def test_while_the_answer_is_being_read(self):
        out = self.run_call((full(A1, delay=1.9, bot=0.1), HANG_UP))
        self.assertEqual((out["keys"], out["outcomes"]), (["q1"], ["asked_answered"]))

    def test_after_an_answer_that_was_filed(self):
        out = self.run_call((FULL1, HANG_UP))
        self.assertEqual(out["keys"], ["q1"])


class TestTheySpeakOnAfterTheLastAnswer(_Edge):
    """The last answer is given, the candidate goes on before she is heard, and
    while those words are read the answer is filed: the plan is over. She must
    speak, as she does when the same words come a moment later."""

    COMMIT_AND_READING = ((0.5, 0.6), (0.5, 1.0), (0.5, 1.9), (1.0, 1.0), (1.0, 1.9))
    OPENER = None
    MORE = "and a bit of Word also"

    async def coordinator(self, **kwargs):
        gate = functools.partial(phone.PhoneGateResult, opener_type=self.OPENER, interest_open=True)
        with patch.object(phone, "PhoneGateResult", gate):
            return await super().coordinator(**kwargs)

    def ended(self, more, commit, **step):
        self.COMMIT_SEC = commit
        return self.run_call((T("Yes, I am interested.", "full", go_on=True), FULL1, FULL2,
                              full(A3, unheard=True, **step), more))

    def test_she_speaks(self):
        for commit, reading in self.COMMIT_AND_READING:
            with self.subTest(commit=commit, reading=reading):
                whole = full(A3 + " " + self.MORE, delay=reading)
                out = self.ended(full(self.MORE, delay=reading, whole=(whole,)), commit)
                last = out["trace"][-1]
                self.assertTrue(last["instructions"], self.explain(out, -1))
                self.assertLess(last["took"], 4.0)
                self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q2", "q3"], THREE))
                for text in (Q1, Q2, Q3):
                    self.assertNotIn(text, self.reply(out, -1))

    def test_a_question_then_is_answered(self):
        for commit, reading in self.COMMIT_AND_READING:
            with self.subTest(commit=commit, reading=reading):
                text = "What is the company headcount?"
                whole = full(A3 + " " + text, asks="question", delay=reading)
                out = self.ended(ask(text, delay=reading, whole=(whole,)), commit)
                self.assertRegex(self.reply(out, -1), r"(?i)answer (?:it|the candidate's question)")
                self.assertEqual((out["keys"], out["outcomes"]), (["q1", "q2", "q3"], THREE))


class TestNewerWordsAnswerForBoth(_Edge):
    """If newer words ever came in during a reading, the turn before them ends
    without a reply; the fallback line stays armed, so she cannot stay silent."""
    TAIL_SEC = 6.0

    async def newer(self, _hooks, agent):
        await asyncio.sleep(0.4)
        agent._exchange_state["revision"] += 1

    def assert_she_speaks(self):
        out = self.run_call((full(A1, delay=1.0, endpoint=0.1, meanwhile=type(self).newer),))
        self.assertEqual((out["trace"][-1]["instructions"], out["keys"]), ("", []))
        self.assertTrue(out["spoken"])

    def test_in_the_screening(self):
        self.assert_she_speaks()

    def test_in_the_interest_check(self):
        gate = functools.partial(phone.PhoneGateResult, interest_open=True)
        with patch.object(phone, "PhoneGateResult", gate):
            self.assert_she_speaks()


class TestTheySpeakOnAfterTheLastAnswerWarm(TestTheySpeakOnAfterTheLastAnswer):
    OPENER = phone_interest.WARM


class TestTheySpeakOnAfterTheLastAnswerReactivation(TestTheySpeakOnAfterTheLastAnswer):
    OPENER = phone_interest.REACTIVATION


class TestTheySpeakOnAfterTheLastAnswerInbound(TestTheySpeakOnAfterTheLastAnswer):
    async def coordinator(self, **kwargs):
        self.COORDINATOR_EXTRA = {**self.COORDINATOR_EXTRA, "inbound_opening": phone_inbound.InboundOpening(role_title="Sales")}
        return await super().coordinator(**kwargs)


class _Interest(replay._InterestHold):
    PROFILE = {**replay.INTEREST_ON, **{k: v for k, v in READER_ON.items() if k.startswith("PHONE_TURN")}}
    OPENER = None
    INBOUND = None

    def _setupAsyncioRunner(self):
        """One virtual clock for the loop and the worker, as in the whole calls."""
        clock = VirtualClock()
        self.enterContext(production_clock(clock))
        self._asyncioRunner = asyncio.Runner(loop_factory=lambda: _VirtualTimeLoop(clock))

    async def call(self, *script, during=None):
        """The interest check with the reader on: (coordinator, [replies]).
        ``during`` happens while each turn is being read."""
        model = calls._Model(script, {})
        window = reader.TurnReaderWindow(mode="on", config=CONFIG, transport=model, breaker=breaker(), log=lambda *a, **k: None)
        real, result = AGENT._run_native_phone_screening, phone.PhoneGateResult
        start = functools.partial(real, turn_reader_window=window, inbound_opening=self.INBOUND)
        with patch.object(AGENT, "_run_native_phone_screening", start), \
                patch.object(phone, "PhoneGateResult", functools.partial(result, opener_type=self.OPENER)):
            c, _, _ = await self.coordinator({})
        replies = []
        for said in script:
            model.now = said
            window.on_final(said.text)
            if during is not None:
                asyncio.get_running_loop().call_later(0.1, during, c)
            replies.append(await self.said(c, said.text))
        await self._hang_up(c)
        window.close()
        return c, replies


class TestInterestCheck(_Interest):
    async def test_questions_in_other_words_then_the_screening(self):
        c, replies = await self.call(ask("the leaves part", delay=0), ask("the salary day also", delay=0),
                                     T(GO_AHEAD, go_on=True, delay=0), T("yes", "full", go_on=True, delay=0))
        q1 = self.q1(c)
        for index in range(3):
            self.assertNotIn(q1, replies[index], index)
        self.assertNotRegex(replies[0], HOLD_CHECK)
        self.assertRegex(replies[1], HOLD_CHECK)
        told = AGENT.PHONE_READER_ASKS.split("'")[0]  # the harness gives the instructions as a repr
        self.assertEqual([reply.count(told) for reply in replies], [1, 1, 0, 0])
        self.assertTrue(replay._interest_put_again(replies[2]) or "considered for this role" in replies[2], replies[2])
        self.assertIn(q1, replies[3])
        self.assertNotIn("candidate.not_interested", c.client.event_types)

    async def test_the_role_text_stands_next_to_her_answer(self):
        role, parse = "Safety shoes are provided.", phone.PhoneAssessmentState.parse

        def with_role(payload):
            state = parse(payload)
            state.role_focus = role
            return state

        with patch.object(phone.PhoneAssessmentState, "parse", with_role):
            _c, replies = await self.call(ask("the leaves part", delay=0), ask("the salary day also", delay=0),
                                          T(GO_AHEAD, go_on=True, delay=0), T("yes", "full", go_on=True, delay=0))
        self.assertEqual([reply.count(role) for reply in replies], [1, 1, 0, 0])

    async def test_they_ask_to_end_the_call_while_the_words_before_are_read(self):
        # "yes" ... "end the call": the later words were heard during the reading.
        script = (T("yes", "full", go_on=True, delay=0.4),)
        c, replies = await self.call(*script, during=lambda c: c.candidate_end_requested.set())
        self.assertNotIn(self.q1(c), replies[0])
        self.assertIn(phone.PHONE_CANDIDATE_END_TEXT, replies[0])  # she says goodbye


class TestInterestCheckWarm(TestInterestCheck):
    OPENER = phone_interest.WARM


class TestInterestCheckReactivation(TestInterestCheck):
    OPENER = phone_interest.REACTIVATION


class TestInterestCheckInbound(TestInterestCheck):
    INBOUND = phone_inbound.InboundOpening(role_title="Sales")


class TestInboundCall(calls.TestTheOwnersCall):
    """A call the candidate made to us: the same screening."""

    async def coordinator(self, **kwargs):
        self.COORDINATOR_EXTRA = {**self.COORDINATOR_EXTRA, "inbound_opening": phone_inbound.InboundOpening(role_title="Sales")}
        return await super().coordinator(**kwargs)


class _Compared(_Edge):
    """The same script, once as the worker of today, once with the switch at ``mode``."""
    SCRIPTS = (
        (FULL1, FULL2, FULL3),
        calls.SIX + (GO, FULL1, FULL2, FULL3),
        (T("What is the company headcount?"), T("Is it work from home?"), T("No, that's all."), T(A1), T(A2), T(A3)),
        (T("I have used Freshdesk for tickets."), T("could not tell you"), T("hmm"), T("can you repeat that"), T(A2), T(A3)),
        (T(A1 + " " + A2), T("I'm not interested."), T("no no, carry on"), T(A3)),
        (T(A1), T("Okay, can you call me in the evening?")),
        (T(A1), T("No, stop calling me.")),
        (T(A1), HANG_UP),
    )

    def _run(self, script, mode, value):
        self.MODE = mode
        profile = {k: v for k, v in READER_ON.items() if k != "PHONE_TURN_READER"}
        if value is not None:
            profile["PHONE_TURN_READER"] = value
        out = self.run_call(script, profile)
        return {
            "said": [(t["instructions"], t["fallback"], t["objective"], t["keys"], t["outcomes"], t["answer_reasks"])
                     for t in out["trace"]],
            "rows": json.loads(json.dumps(out["rows"], default=str)), "counters": out["answer_reasks"],
            "keys": out["keys"], "outcomes": out["outcomes"],
        }, out


class TestOffIsToday(_Compared):
    def test_no_request_and_the_same_lines_rows_and_counters(self):
        for index, script in enumerate(self.SCRIPTS):
            with self.subTest(script=index):
                today, _ = self._run(script, None, None)
                off, out = self._run(script, "off", "off")
                self.assertEqual(off, today)
                self.assertEqual((self.model.seen, out["notes"]), ([], []))


class TestNothingOutlivesTheCall(_Edge):
    """The harness fails when a task of the worker is still there."""
    TAIL_SEC = 0.0

    def test_a_reading_is_on_its_way_when_the_line_drops(self):
        for mode in ("shadow", "on"):
            with self.subTest(mode=mode):
                self.MODE = mode
                out = self.run_call((full(A1, delay=2.5, bot=0.0), HANG_UP), {**READER_ON, "PHONE_TURN_READER": mode})
                self.assertTrue(self.window.closed)
                self.assertEqual(out["keys"], ["q1"])


class TestShadowIsToday(_Compared):
    def test_the_same_lines_rows_and_counters_and_no_words_in_the_log(self):
        for index, script in enumerate(self.SCRIPTS):
            with self.subTest(script=index):
                today, _ = self._run(script, None, None)
                shadow, out = self._run(script, "shadow", "shadow")
                self.assertEqual(shadow, today)
                self.assertTrue(self.model.seen)
                logged = json.dumps(out["notes"]).casefold()
                for word in ("freshdesk", "headcount", "evening", "customer", "excel"):
                    self.assertNotIn(word, logged)


if __name__ == "__main__":
    unittest.main()
