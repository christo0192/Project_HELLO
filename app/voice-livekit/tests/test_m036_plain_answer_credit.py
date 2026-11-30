"""Lane J: a plain answer to the CURRENT question is credited, never re-asked.

Through the real native coordinator (S23 harness, virtual clock) with the
whole bundle on. Synthetic generic phrases only; the shapes come from the
anonymised real calls and their replays:

* the location question answered plainly ("I stay in <area>.") was filed
  ``asked_unanswered`` with every child on (the topic check knows no area
  names), and the same for a city plus area;
* an answer said over a cut line that never reached the question (the
  candidate kept talking over the bot) was treated as the previous answer's
  continuation and the question asked again, up to four times, although the
  words answered it fully (products and tech courses);
* an answer said together with a question of the candidate's own ("Sorry,
  which part? I stay in <area>.", or the answer first and the question
  after, over a cut line) was read as a question back or carried to the
  previous answer, and the question asked three and four times;
* a candidate who asks a question back instead of answering was answered
  and re-asked with no cap at all: the location question was asked five and
  six times (call 70e01100's shape, replayed by the responsive caller).

Owners: the plain-answer credit is S23's (PHONE_EARLY_ANSWER_MAPPING: never
ask what was already answered), read with S13's per-shape evaluators; the
question-back cap is S20's (PHONE_REPAIR_BUDGET: every bot re-ask under the
one ledger).

What must not change: a real non-answer (a question back, "what?", a repeat
request, an off-topic line) is still re-asked within today's caps; a partial
answer to a two-part question gets S13's one follow-up, not a re-ask; and a
child flag off keeps the inherited behaviour (the defects included).
"""
from __future__ import annotations

import asyncio
import os
import unittest
from unittest.mock import patch

# The test fixtures first: tests.test_phone_gate installs the dependency stubs
# (dotenv and the rest) the bare test environment needs before agent imports.
from tests import m036_early_answer_harness as h
from tests.test_m036_early_answers_flow import _Flow, _script
from tests.test_phone_gate import _FakeSpeech
import agent as agent_mod
import phone
import phone_question_slots as slots

PLAIN = h.PLAIN
S23_OFF = h.CHILD_OFF
S20_OFF = {**h.ON, "PHONE_REPAIR_BUDGET": "off"}

#: Plain answers to the location question (generic wording, real shapes).
LOCATION_FULL = (
    "I stay in Koramangala.",
    "Koramangala.",
    "I am staying in Bengaluru BTM Layout",
    "Yes, I live in Bangalore, in HSR Layout.",
    "I live in Whitefield.",
    "Electronic City Phase Two",
    "Near Marathahalli",
    "I'm in Chennai right now, but I can relocate.",
    "No, I'm in Pune but I can move.",
    "Currently in Hyderabad, ready to relocate",
)
#: Answers to one part only: the follow-up's case, never a full credit.
LOCATION_PARTIAL = ("Yes, Bangalore only.", "I'm from Kerala.")
#: Not an answer to the location question: never credited.
LOCATION_NON_ANSWERS = (
    "Yes", "Yeah", "What?", "Sorry, can you repeat?", "Hello, can you hear me?",
    "How many working days are there?", "I don't know", "I don't have that information to add.",
    "I was working in sales for two years.", "I worked at Byjus for two years",
    "I have two years in sales", "I am fine with it.", "No problem for that",
    "Okay UG and PG, online UG and PG.",
)


class TestPlainAnswerPredicate(unittest.TestCase):
    def test_plain_location_answers(self):
        for text in LOCATION_FULL:
            with self.subTest(text=text):
                self.assertEqual(slots.plain_answer(h.Q9, text), slots.PLAIN_FULL)
        for text in LOCATION_PARTIAL:
            with self.subTest(text=text):
                self.assertEqual(slots.plain_answer(h.Q9, text), slots.PLAIN_PARTIAL)

    def test_location_non_answers_abstain(self):
        for text in LOCATION_NON_ANSWERS:
            with self.subTest(text=text):
                self.assertIsNone(slots.plain_answer(h.Q9, text))

    def test_other_template_shapes(self):
        cases = [
            (h.Q10, PLAIN[h.Q10], slots.PLAIN_FULL),
            (h.Q10, "Okay, I was handling data science, data analytics, and DevOps courses", slots.PLAIN_FULL),
            (h.Q10, "UG and PG courses", slots.PLAIN_PARTIAL),
            (h.Q10, "Yes Yeah yeah", None),
            (h.Q10, "I was hang", None),
            (h.Q10, "What do you mean?", None),
            (h.Q8_OPEN, PLAIN[h.Q8_OPEN], slots.PLAIN_FULL),
            (h.Q8_OPEN, "15 days", slots.PLAIN_FULL),
            (h.Q8_OPEN, "Yes", None),
            (h.Q8_OPEN, "I stay in Koramangala.", None),
            (h.Q7, PLAIN[h.Q7], slots.PLAIN_FULL),
            (h.Q7, "6 LPA", slots.PLAIN_PARTIAL),
            (h.Q7, "Not sure", None),
            (h.Q5, PLAIN[h.Q5], slots.PLAIN_FULL),
            (h.Q3, PLAIN[h.Q3], slots.PLAIN_FULL),
            (h.Q3, "I stay in Koramangala.", None),
            (h.Q4, PLAIN[h.Q4], slots.PLAIN_FULL),
            (h.Q4, "Yeah, I will.", None),
            # q6: a figure that is not a duration, a time, a count or a hike.
            (h.Q6, PLAIN[h.Q6], slots.PLAIN_FULL),
            (h.Q6, "So now I'm planning to Yes It's 4 LPA", slots.PLAIN_FULL),
            (h.Q6, "It's all fixed 9.07", slots.PLAIN_FULL),
            (h.Q6, "6,75,000", slots.PLAIN_FULL),
            (h.Q6, "I have given 7 years to Vedantu.", None),
            (h.Q6, "8:00 AM I can talk", None),
            (h.Q6, "I am expecting a 30% hike.", None),
            (h.Q6, "I'd rather not say.", None),
            (h.Q6, "It is fixed", None),
            (h.Q6, "Around 120 calls a day", None),
        ]
        for question, text, expected in cases:
            with self.subTest(question=question[:30], text=text):
                self.assertEqual(slots.plain_answer(question, text), expected)

    def test_shapes_whose_evaluator_cannot_tell_abstain(self):
        # Single-part asks read anything as answered; q2's result words are
        # broad: never a plain-answer credit (the inherited gates own them).
        for question, text in ((h.Q1, PLAIN[h.Q1]), (h.Q2, PLAIN[h.Q2])):
            with self.subTest(question=question[:30]):
                self.assertIsNone(slots.plain_answer(question, text))
        self.assertIsNone(slots.plain_answer("Tell me about a deal you closed?", "I closed a big one."))
        self.assertIsNone(slots.plain_answer(None, "I stay in Koramangala."))
        self.assertIsNone(slots.plain_answer(h.Q9, None))

    def test_an_answer_then_a_question_of_their_own(self):
        tail = dict(question_tail=True)
        self.assertEqual(slots.plain_answer(h.Q9, "I stay in Koramangala. What are the timings?", **tail),
                         slots.PLAIN_FULL)
        self.assertIsNone(slots.plain_answer(h.Q9, "I stay in Koramangala. What are the timings?"))
        # One sentence that ends as a question, or only a question: abstain.
        self.assertIsNone(slots.plain_answer(
            h.Q9, "I stay in Koramangala, how many working days are there?", **tail))
        self.assertIsNone(slots.plain_answer(h.Q9, "How many working days are there?", **tail))
        self.assertIsNone(slots.plain_answer(h.Q9, "I stay in Koramangala.", **tail), "no question: not this case")
        self.assertIsNone(slots.plain_answer(h.Q9, "Is it near? What are the timings?", **tail))

    def test_fragments_join_and_environment_is_never_read(self):
        self.assertEqual(slots.plain_answer(h.Q9, ["I stay", "in Koramangala."]), slots.PLAIN_FULL)
        with patch.dict(os.environ, {"PHONE_M036_BUNDLE": "off", "PHONE_GENERAL_FOLLOWUPS": "off"}):
            off = [slots.plain_answer(h.Q9, t) for t in LOCATION_FULL + LOCATION_NON_ANSWERS]
        on = [slots.plain_answer(h.Q9, t) for t in LOCATION_FULL + LOCATION_NON_ANSWERS]
        self.assertEqual(off, on)


def _q9_row(result):
    return [c for c in result["commits"] if c["key"] == "q9"]


class TestPlainLocationAnswerIsCredited(_Flow):
    def test_plain_area_answer_is_filed_answered_and_asked_once(self):
        script = _script({})
        on = self.run_call(h.ON, script)
        self.assertEqual(len(self.asked(on, h.Q9)), 1)
        self.assertEqual([(c["disposition"], c["covered"]) for c in _q9_row(on)], [("asked_answered", [])])
        self.assertIn("q10", [c["key"] for c in on["commits"]])

    def test_every_plain_shape_is_filed_answered(self):
        for answer in ("I am staying in Bengaluru BTM Layout", "Koramangala.", "Near Marathahalli"):
            with self.subTest(answer=answer):
                on = self.run_call(h.ON, _script({h.Q9: answer}))
                self.assertEqual(len(self.asked(on, h.Q9)), 1)
                self.assertEqual([c["disposition"] for c in _q9_row(on)], ["asked_answered"])

    def test_an_answer_with_a_question_of_their_own_is_kept(self):
        mixed = "I stay in Koramangala. What are the timings?"
        on = self.run_call(h.ON, _script({h.Q9: [mixed, PLAIN[h.Q9]]}))
        self.assertEqual(len(self.asked(on, h.Q9)), 1, "answered: never asked again")
        self.assertEqual([c["disposition"] for c in _q9_row(on)], ["asked_answered"])
        child_off = self.run_call(S23_OFF, _script({h.Q9: [mixed, PLAIN[h.Q9]]}))
        self.assertEqual(len(self.asked(child_off, h.Q9)), 2, "the inherited re-ask, kept OFF")

    def test_child_off_and_master_off_keep_the_inherited_filing(self):
        script = _script({})
        off = self.run_call(h.OFF, script)
        self.assertEqual(self.run_call(h.MASTER_OFF, script), off)
        # The inherited defect, kept when the owning child is off.
        self.assertEqual([c["disposition"] for c in _q9_row(off)], ["asked_unanswered"])
        child_off = self.run_call(S23_OFF, script)
        self.assertEqual([c["disposition"] for c in _q9_row(child_off)], ["asked_unanswered"])

    def test_an_off_topic_reply_is_still_filed_unanswered(self):
        # A part-answer whose words share nothing with the question keeps the
        # inherited filing too ("from Kerala" is an origin, not a residence).
        for reply in ("I enjoy cooking Italian food on weekends.", "No problem for that", "I'm from Kerala."):
            with self.subTest(reply=reply):
                on = self.run_call(h.ON, _script({h.Q9: reply}))
                self.assertEqual([c["disposition"] for c in _q9_row(on)], ["asked_unanswered"])

    def test_non_answers_are_still_asked_again(self):
        for reply in ("How many working days are there?", "What?", "Sorry, can you repeat the question?"):
            with self.subTest(reply=reply):
                on = self.run_call(h.ON, _script({h.Q9: [reply, PLAIN[h.Q9]]}))
                self.assertEqual(len(self.asked(on, h.Q9)), 2, "re-asked once, then answered")
                self.assertEqual([c["disposition"] for c in _q9_row(on)], ["asked_answered"])


class TestQuestionBackIsBounded(_Flow):
    """70e01100's shape: the candidate asks a question back on every re-ask."""

    LOOP = ["How many working days are there?"] * 5

    def test_a_question_back_loop_stops_at_the_inherited_cap(self):
        on = self.run_call(h.ON, _script({h.Q9: self.LOOP, h.Q10: PLAIN[h.Q10]}))
        asks = len(self.asked(on, h.Q9))
        self.assertLessEqual(asks, 3, "one ask plus at most two re-asks (the answer cap)")
        self.assertGreaterEqual(asks, 2, "a question back is still re-asked")
        self.assertEqual([c["disposition"] for c in _q9_row(on)], ["asked_unanswered"])
        self.assertTrue(self.asked(on, h.Q10), "the plan moves on")

    def test_repair_budget_off_keeps_the_inherited_loop(self):
        child_off = self.run_call(S20_OFF, _script({h.Q9: self.LOOP, h.Q10: PLAIN[h.Q10]}))
        self.assertEqual(len(self.asked(child_off, h.Q9)), 6, "the inherited defect, kept OFF")
        off = self.run_call(h.OFF, _script({h.Q9: self.LOOP, h.Q10: PLAIN[h.Q10]}))
        self.assertEqual(len(self.asked(off, h.Q9)), 6)

    def test_one_question_back_then_an_answer(self):
        on = self.run_call(h.ON, _script({h.Q9: ["How many working days are there?", PLAIN[h.Q9]]}))
        self.assertEqual(len(self.asked(on, h.Q9)), 2)
        self.assertEqual([c["disposition"] for c in _q9_row(on)], ["asked_answered"])
        # One question back is today's turn: no answer budget is spent on it.
        self.assertEqual(on["answer_reasks"], {})

    def test_question_backs_and_non_answers_share_the_one_cap(self):
        script = _script({h.Q9: ["How many working days are there?", "I am fine with it.",
                                 "What is the salary?", "Where is the office?"], h.Q10: PLAIN[h.Q10]})
        on = self.run_call(h.ON, script)
        self.assertLessEqual(len(self.asked(on, h.Q9)), 3)
        self.assertTrue(self.asked(on, h.Q10), "the plan moves on")
        self.assertNotIn("asked_answered", [c["disposition"] for c in _q9_row(on)])

    def test_repeat_requests_keep_their_own_limit(self):
        # "Can you repeat the question?" is a repeat request, not a question
        # back: never counted against the answer cap (S06's own limit owns it).
        repeat = "Can you repeat the question?"
        on = self.run_call(h.ON, _script({h.Q9: [repeat, repeat, PLAIN[h.Q9]]}))
        cats = [dict(log[1]).get("error_category") for log in on["logs"]
                if dict(log[1]).get("error_type") == "phone_answer_gate"]
        self.assertNotIn("question_back_cap_advancing", cats)
        self.assertEqual([c["disposition"] for c in _q9_row(on)], ["asked_answered"])


class _CutLine(_Flow):
    def cut_call(self, profile, answer, cut_after=8, heard_before=False, slow_key=None, then=None):
        """``cut_after``: the candidate turn whose reply line is cut; the
        next turn is ``answer``, then the plain answers continue.
        ``slow_key``: that key's commit outlives the bounded commit wait (a
        slow API); ``then``: a candidate line said right after ``answer``."""
        lines = [PLAIN[q] for q in h.PLAN[:cut_after + 1]] + [answer] + (
            [then] if then is not None else []) + [PLAIN[q] for q in h.PLAN[cut_after + 2:]]

        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            if slow_key is not None:
                original_commit = client.commit_boundary

                async def slow_commit(*args, **kwargs):
                    key = kwargs.get("question_key", args[1] if len(args) > 1 else None)
                    if key == slow_key:
                        await asyncio.sleep(3.5)
                    return await original_commit(*args, **kwargs)
                client.commit_boundary = slow_commit
            try:
                hooks["assistant_delivery_complete"].set()
                trace = []
                for index, text in enumerate(lines):
                    context = await self.turn(hooks, text)
                    await asyncio.sleep(.05)
                    snapshot = agent._endpointing_reply_snapshot
                    asked = snapshot.get("fallback") or ""
                    trace.append({"candidate": text, "delivered": asked,
                                  "instructions": [str(i.get("content")) for i in context.items]})
                    if index == cut_after:
                        # The q10 line is cut after its bridge: the question
                        # itself never played.
                        hooks["speech_sequence"][0] = agent._advance_reply["seq"]
                        hooks["reply_started"].set()
                        hooks["speech_first_audio"].set()
                        hooks["reply_handle"][0] = _FakeSpeech(interrupted=True)
                        hooks["latest_assistant"][0] = phone.INTERRUPTED_QUESTION_PREFIX + "Thanks."
                        hooks["assistant_delivery_complete"].clear()
                        agent._prior_turn_interrupted_snapshot()["value"] = True
                        agent._spoken_source_parts = [asked]
                        if heard_before:
                            # The key was asked and heard earlier: the cut line
                            # is a later re-ask, so the inherited interrupted
                            # path (not the S01 guard) owns the next turn.
                            getattr(agent, "_guard_delivered_keys", set()).add(
                                h.plan_state().questions[cut_after + 1].key)
                    else:
                        self.deliver(hooks, asked)
                await asyncio.sleep(4.0 if slow_key is not None else 1.0)
                result = self.snapshot(agent, client, hooks)
                calls = hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
                result.update(
                    categories=[call.kwargs.get("error_category") for call in calls
                                if call.kwargs.get("error_type") in {
                                    "phone_interrupted_recovery", "phone_m036_plain_answer"}],
                    trace=trace,
                    commits=[{"key": row["question_key"], "disposition": row["disposition"],
                              "covered": row["covered_question_keys"],
                              "words": [t["text"] for t in row["turns"] if t["speaker"] == "candidate"]}
                             for row in client.boundaries],
                )
                return result
            finally:
                await self.close(hooks)
        return self.run_virtual(scenario, {**h.CONFIG, **profile})


class TestAnswerOverACutLine(_CutLine):
    """27be1ff3's shape: the products / tech question's line is cut before its
    question plays (the candidate talks over it) and the candidate's words
    answer that question fully. Today they are carried to the previous answer
    and the question is asked again."""

    def test_a_full_answer_over_a_cut_line_is_credited(self):
        on = self.cut_call(h.ON, PLAIN[h.Q10])
        last = on["trace"][-1]["delivered"]
        self.assertNotIn(h.Q10, last, "the products question is not asked again")
        q10 = [c for c in on["commits"] if c["key"] == "q10"]
        self.assertEqual([c["disposition"] for c in q10], ["volunteered_with_evidence"])
        # The words are q10's answer once: never also the location answer's.
        self.assertEqual(q10[0]["words"], [PLAIN[h.Q10]])
        q9 = [c for c in on["commits"] if c["key"] == "q9"]
        self.assertNotIn(PLAIN[h.Q10], " ".join(q9[0]["words"]))

    def test_a_current_ctc_figure_over_a_cut_line_is_credited(self):
        on = self.cut_call(h.ON, "So now I'm planning to Yes It's 4 LPA", cut_after=4)
        self.assertNotIn(h.Q6, on["trace"][5]["delivered"], "the pay question is not asked again")
        self.assertIn(h.Q7, on["trace"][5]["delivered"])
        q6 = [c for c in on["commits"] if c["key"] == "q6"]
        self.assertEqual([c["disposition"] for c in q6], ["volunteered_with_evidence"])
        child_off = self.cut_call(S23_OFF, "So now I'm planning to Yes It's 4 LPA", cut_after=4)
        self.assertIn(h.Q6, child_off["trace"][5]["delivered"], "the inherited re-ask, kept OFF")

    def test_words_that_equally_answer_the_previous_question_stay_with_it(self):
        # "4 LPA" over the cut expected-CTC line may restate the current CTC
        # just given: ambiguous, so the inherited carry and re-ask stand.
        on = self.cut_call(h.ON, "It is 4 LPA, and I am open to negotiation.", cut_after=5)
        self.assertIn(h.Q7, on["trace"][6]["delivered"], "asked again, never credited")
        self.assertNotIn("volunteered_with_evidence",
                         [c["disposition"] for c in on["commits"] if c["key"] == "q7"])

    def test_a_short_full_answer_on_the_inherited_interrupted_path(self):
        # Under five words and no figure: the inherited rule never credited it.
        short = "Data science courses, yes."
        self.assertEqual(slots.plain_answer(h.Q10, short), slots.PLAIN_FULL)
        on = self.cut_call(h.ON, short, heard_before=True)
        self.assertNotIn(h.Q10, on["trace"][-1]["delivered"], "credited, not asked again")
        child_off = self.cut_call(S23_OFF, short, heard_before=True)
        self.assertIn(h.Q10, child_off["trace"][-1]["delivered"], "the inherited re-ask, kept OFF")

    def test_words_that_also_answer_the_previous_question_are_not_credited(self):
        both = "I stay in Koramangala and sold data science courses, yes."
        self.assertEqual(slots.plain_answer(h.Q9, both), slots.PLAIN_FULL)
        self.assertEqual(slots.plain_answer(h.Q10, both), slots.PLAIN_FULL)
        for heard_before in (False, True):
            with self.subTest(heard_before=heard_before):
                on = self.cut_call(h.ON, both, heard_before=heard_before)
                self.assertIn(h.Q10, on["trace"][-1]["delivered"], "ambiguous: asked again")

    def test_a_non_answer_over_a_cut_line_is_still_asked(self):
        on = self.cut_call(h.ON, "Yes Yeah yeah")
        self.assertIn(h.Q10, on["trace"][-1]["delivered"])

    def test_child_off_keeps_the_inherited_reask(self):
        child_off = self.cut_call(S23_OFF, PLAIN[h.Q10])
        self.assertIn(h.Q10, child_off["trace"][-1]["delivered"], "the inherited defect, kept OFF")


#: An answer said together with a question of the candidate's own, in its own
#: sentence (generic wording; the shapes of simulated calls e52ab7ce and
#: 70e01100, where the answer was lost and the question asked three and four
#: times).
QUESTION_FIRST = (
    "Sorry, which part? I stay in HSR Layout.",
    "Is the office in Koramangala? I live in Whitefield.",
)
ANSWER_THEN_QUESTION = "I stay in Koramangala. What are the working days?"


class TestAnswerWithAQuestionOfTheirOwn(_CutLine):
    def test_a_question_first_then_a_full_answer_is_credited(self):
        for reply in QUESTION_FIRST:
            with self.subTest(reply=reply):
                self.assertEqual(slots.plain_answer(h.Q9, reply, question_tail=True), slots.PLAIN_FULL)
                script = _script({h.Q9: [reply, PLAIN[h.Q9]]})
                on = self.run_call(h.ON, script)
                self.assertEqual(len(self.asked(on, h.Q9)), 1, "answered: never asked again")
                self.assertEqual([c["disposition"] for c in _q9_row(on)], ["asked_answered"])
                self.assertIn("q10", [c["key"] for c in on["commits"]])

    def test_child_off_keeps_the_inherited_question_back(self):
        script = _script({h.Q9: [QUESTION_FIRST[0], PLAIN[h.Q9]]})
        child_off = self.run_call(S23_OFF, script)
        self.assertEqual(len(self.asked(child_off, h.Q9)), 2, "the inherited re-ask, kept OFF")
        self.assertEqual(self.run_call(h.MASTER_OFF, script), self.run_call(h.OFF, script))

    def test_an_answer_and_a_question_over_a_cut_line_is_credited(self):
        # The location line is cut before its question plays; the candidate's
        # words answer it and then ask something: credited, never carried back
        # to the notice answer and asked again (e52ab7ce's shape).
        for heard_before in (False, True):
            with self.subTest(heard_before=heard_before):
                on = self.cut_call(h.ON, ANSWER_THEN_QUESTION, cut_after=7, heard_before=heard_before)
                self.assertNotIn(h.Q9, on["trace"][8]["delivered"], "the location question is not asked again")
                self.assertIn(h.Q10, on["trace"][8]["delivered"])
                q9 = [c for c in on["commits"] if c["key"] == "q9"]
                self.assertEqual(len(q9), 1)
                self.assertIn(q9[0]["disposition"], {"volunteered_with_evidence", "asked_answered"})
                self.assertIn(ANSWER_THEN_QUESTION, q9[0]["words"])
                q8 = [c for c in on["commits"] if c["key"] == "q8"]
                self.assertNotIn(ANSWER_THEN_QUESTION, " ".join(q8[0]["words"]))
                child_off = self.cut_call(S23_OFF, ANSWER_THEN_QUESTION, cut_after=7, heard_before=heard_before)
                self.assertIn(h.Q9, child_off["trace"][8]["delivered"], "the inherited re-ask, kept OFF")

    def test_a_question_first_answer_over_a_cut_line_is_credited(self):
        reply = QUESTION_FIRST[0]
        on = self.cut_call(h.ON, reply, cut_after=7)
        self.assertNotIn(h.Q9, on["trace"][8]["delivered"], "the location question is not asked again")
        q9 = [c for c in on["commits"] if c["key"] == "q9"]
        self.assertEqual(len(q9), 1)
        self.assertIn(q9[0]["disposition"], {"volunteered_with_evidence", "asked_answered"})

    def test_a_question_with_no_full_answer_keeps_the_question_back(self):
        # A part-answer or no answer beside the question: today's handling.
        for reply in ("Sorry, which part? Bangalore only.", "How many working days are there? I am fine with it."):
            with self.subTest(reply=reply):
                self.assertNotEqual(slots.plain_answer(h.Q9, reply, question_tail=True), slots.PLAIN_FULL)
                script = _script({h.Q9: [reply, PLAIN[h.Q9]]})
                on = self.run_call(h.ON, script)
                # Review N6: today's handling exactly (S23 off), re-ask included.
                child_off = self.run_call(S23_OFF, script)
                self.assertEqual(len(self.asked(on, h.Q9)), len(self.asked(child_off, h.Q9)))
                # The reply to the question-and-part turn is today's line. (The
                # row may differ: the LATER plain answer is filed answered ON.)
                self.assertEqual(on["trace"][8]["delivered"], child_off["trace"][8]["delivered"])
                self.assertNotIn("question_first", self.plain_logs(on))

    @staticmethod
    def plain_logs(result):
        return [dict(log[1]).get("error_category") for log in result["logs"]
                if dict(log[1]).get("error_type") == "phone_m036_plain_answer"]


class TestPartialAnswerGetsTheOneFollowUp(_Flow):
    """A part-answer to a two-part question gets S13's one follow-up for the
    missing part, never a re-ask of the whole question and never a credit.

    Integration 4d: this harness delivers the reply snapshot's fallback when
    no bot line is scripted. Under S13's default model wording that fallback
    is the planned question (a stalled model follow-up recovers with it,
    the accepted N4 design), so the follow-up itself must be scripted as the
    model's own words. Both wordings are pinned with the same assertions:
    ``fixed`` (the rollback: the fixed follow-up line is the snapshot) and
    ``model`` (the default: a scripted stand-in for the model's line, which
    the delivery check must accept as asking the missing part)."""

    CASES = (
        (h.Q9, "Yes, Bangalore only.", "I stay in Koramangala.",
         "Got it. Which part of the city do you stay in?"),
        (h.Q10, "UG and PG courses", "Yes, I have sold tech courses too.",
         "Okay. Have you sold any tech courses before?"),
    )

    def _check(self, profile, question, part, rest, model_line=None):
        self.assertEqual(slots.plain_answer(question, part), slots.PLAIN_PARTIAL)
        script = _script({question: [part, rest]})
        lines = {script.index(part): model_line} if model_line is not None else None
        on = self.run_call(profile, script, lines=lines)
        self.assertEqual(len(self.asked(on, question)), 1, "the whole question is asked once")
        index = next(i for i, t in enumerate(on["trace"]) if t["candidate"] == part)
        follow_up = on["trace"][index]["delivered"]
        self.assertTrue(follow_up, "a follow-up was asked")
        self.assertNotIn(question, follow_up)
        nxt = h.PLAN[h.PLAN.index(question) + 1] if question != h.PLAN[-1] else None
        if nxt is not None:
            self.assertNotIn(nxt, follow_up, "the plan did not move on past the missing part")
        key = "q%d" % (h.PLAN.index(question) + 1)
        rows = [c for c in on["commits"] if c["key"] == key]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["disposition"], "asked_answered")
        return on

    def test_the_missing_part_is_asked_once_not_the_whole_question(self):
        fixed = {**h.ON, "PHONE_FOLLOWUP_WORDING": "fixed"}
        for question, part, rest, _model_line in self.CASES:
            with self.subTest(wording="fixed", question=question[:30]):
                self._check(fixed, question, part, rest)

    def test_model_wording_asks_the_missing_part_once_not_the_whole_question(self):
        model = {**h.ON, "PHONE_FOLLOWUP_WORDING": "model"}
        for question, part, rest, model_line in self.CASES:
            with self.subTest(wording="model", question=question[:30]):
                on = self._check(model, question, part, rest, model_line)
                categories = [dict(log[1]).get("error_category") for log in on["logs"]
                              if dict(log[1]).get("error_type") == "phone_general_followup"]
                self.assertIn("general_hold", categories)
                self.assertIn("general_followup_delivered", categories)
                self.assertNotIn("general_followup_drift", categories)


#: Real non-answers (generic wording): never credited, and S23's plain-answer
#: credit changes nothing about how they are handled (the child-off arm).
NON_ANSWER_BANK = {
    h.Q9: ("How many working days are there?", "What?", "Sorry?", "Hello?", "Okay",
           "I don't know", "I enjoy cooking Italian food on weekends.", "Can you repeat the question?"),
    h.Q8_OPEN: ("Yes", "Why do you ask?", "Hmm"),
    h.Q10: ("Yes", "What do you mean?", "I stay in Koramangala."),
    h.Q3: ("Yes", "Sorry, come again?"),
}


class TestNonAnswerBank(_Flow):
    def test_the_predicate_never_credits_a_non_answer(self):
        for question, replies in NON_ANSWER_BANK.items():
            for reply in replies + ("", "   "):
                with self.subTest(question=question[:30], reply=reply):
                    self.assertIsNone(slots.plain_answer(question, reply))
                    self.assertIsNone(slots.plain_answer(question, reply, question_tail=True))
        self.assertIsNone(slots.plain_answer(h.Q9, []))

    def test_a_non_answer_is_handled_exactly_as_with_the_child_off(self):
        for question, replies in NON_ANSWER_BANK.items():
            key = "q%d" % (h.PLAN.index(question) + 1)
            for reply in replies:
                with self.subTest(question=question[:30], reply=reply):
                    script = _script({question: [reply, PLAIN[question]]})
                    on = self.run_call(h.ON, script)
                    child_off = self.run_call(S23_OFF, script)
                    self.assertEqual(len(self.asked(on, question)), len(self.asked(child_off, question)))
                    self.assertLessEqual(len(self.asked(on, question)), 3, "within today's caps")
                    reply_turn = next(i for i, t in enumerate(on["trace"]) if t["candidate"] == reply)
                    self.assertEqual(on["trace"][reply_turn]["delivered"],
                                     child_off["trace"][reply_turn]["delivered"])
                    # Never credited: a row filed answered got its answer from
                    # the later plain answer, after the bot stayed on the key.
                    on_rows = [c["disposition"] for c in on["commits"] if c["key"] == key]
                    if on_rows == ["asked_answered"]:
                        if question == h.PLAN[-1]:
                            self.assertNotEqual(on["trace"][reply_turn]["delivered"], "",
                                                "the bot stayed on the last key")
                        else:
                            nxt = h.PLAN[h.PLAN.index(question) + 1]
                            self.assertNotIn(nxt, on["trace"][reply_turn]["delivered"])


#: The review's non-answers (generic wording): someone else's answer, a
#: different question's answer, an unpunctuated question back, any number
#: that is not a pay figure. None of them answers the question asked, so the
#: predicate must abstain on every one under both readings (full or partial).
REVIEW_NON_ANSWERS = (
    (h.Q9, "My brother stays in Koramangala."),
    (h.Q9, "The office is in Koramangala right"),
    (h.Q9, "Is the office near Koramangala"),
    (h.Q9, "Which part of Bangalore is the office in"),
    (h.Q9, "Sorry?"),
    (h.Q9, "Yes."),
    (h.Q9, "It's fine."),
    (h.Q9, "I would rather not say where I live."),
    (h.Q9, "My parents live in Patna."),
    (h.Q9, "My previous company was in Whitefield."),
    (h.Q9, "I worked near Silk Board for two years."),
    (h.Q9, "Can I work from home? I stay far."),
    (h.Q9, "Ko ra man ga la hmm the the"),
    (h.Q6, "I have 2 kids."),
    (h.Q6, "I can join in 15 days."),
    (h.Q6, "My friend gets 4 lakh there."),
    (h.Q6, "The job posting said 3.5 lakh"),
    (h.Q6, "Is it 5 lakh for this role"),
    (h.Q6, "I worked at 2 companies."),
    (h.Q6, "I handled 2 products."),
    (h.Q6, "Sorry?"),
    (h.Q6, "Yes."),
    (h.Q6, "Rather not share that."),
    (h.Q6, "Ninety nine one"),
    (h.Q6, "I was there for 2 years and 3 months."),
    (h.Q6, "Around 120 calls daily."),
    (h.Q6, "I'm 25."),
    (h.Q6, "Last year I got 3 offers."),
    (h.Q6, "Overall I have seven plus years of experience."),
    (h.Q6, "And then I worked in two more companies."),
    (h.Q6, "The first company I left in the year 2019, things were not good there."),
    (h.Q8_OPEN, "Can I join in two weeks"),
    (h.Q8_OPEN, "My friend joined in 15 days."),
    (h.Q8_OPEN, "I stayed two years there."),
    (h.Q8_OPEN, "Yes."),
    (h.Q8_OPEN, "It's fine."),
    (h.Q7, "Is 5 lakh negotiable"),
    (h.Q7, "My current is 4 lakh and I'm flexible."),
    (h.Q7, "What is the budget, 6 lakh is it okay"),
    (h.Q7, "Yes."),
    (h.Q3, "How many calls do you expect, 100 calls"),
    (h.Q3, "My team did 200 calls and 3 hours."),
    (h.Q3, "Yes."),
    (h.Q4, "Is the Bangalore office near Silk Board"),
    (h.Q4, "My sister works day shift in the office."),
    (h.Q4, "Yes."),
    (h.Q4, "It's fine."),
    (h.Q5, "My manager left after 2 years because of salary."),
    (h.Q5, "How long should I explain, 2 years"),
    (h.Q5, "Yes."),
    (h.Q10, "Do you sell data science courses"),
    (h.Q10, "My friend sold tech courses."),
    (h.Q10, "Yes."),
    (h.Q10, "It's fine."),
)
#: Plain answers the tightening must keep crediting (first person beside a
#: relative, a bare or spelled pay figure with its marker).
STILL_FULL = (
    (h.Q9, "I stay with my parents in Koramangala."),
    (h.Q9, "Koramangala."),
    (h.Q9, "Currently in Hyderabad, ready to relocate"),
    (h.Q6, "4 LPA"),
    (h.Q6, "Around 3.5 lakh per annum."),
    (h.Q6, "My fixed is 25000 per month."),
    (h.Q6, "6,75,000"),
    (h.Q10, PLAIN[h.Q10]),
    (h.Q8_OPEN, "15 days"),
    (h.Q5, PLAIN[h.Q5]),
    (h.Q3, PLAIN[h.Q3]),
    (h.Q4, PLAIN[h.Q4]),
    (h.Q7, PLAIN[h.Q7]),
    (h.Q7, "I am expecting 6 LPA, and I am open to negotiation if an offer comes through."),
    (h.Q9, "I stay near my office, in Koramangala."),
)


class TestReviewNonAnswerBank(unittest.TestCase):
    def test_the_predicate_abstains_on_every_review_non_answer(self):
        for question, reply in REVIEW_NON_ANSWERS:
            with self.subTest(question=question[:30], reply=reply):
                self.assertIsNone(slots.plain_answer(question, reply))
                self.assertIsNone(slots.plain_answer(question, reply, question_tail=True))

    def test_plain_answers_are_still_credited(self):
        for question, reply in STILL_FULL:
            with self.subTest(question=question[:30], reply=reply):
                self.assertEqual(slots.plain_answer(question, reply), slots.PLAIN_FULL)


#: Lane J review M1: words said over a line cut before its question played,
#: which are NOT that question's answer (the previous answer continued, or
#: someone else's fact). Never credited: the question is asked.
UNHEARD_NON_ANSWERS = (
    (4, h.Q6, "Overall I have seven plus years of experience."),
    (4, h.Q6, "And then I worked in two more companies."),
    (4, h.Q6, "The first company I left in the year 2019, things were not good there."),
    (7, h.Q9, "My brother stays in Koramangala."),
)
GUARD_OFF = {**h.ON, "PHONE_INTERRUPTED_CREDIT_GUARD": "off"}


class TestUnheardLineNeverCreditsANonAnswer(_CutLine):
    def test_words_over_a_cut_line_that_do_not_answer_it_are_not_credited(self):
        # Both unheard paths: the S01 guard (bundle on) and the inherited
        # router (the guard off); each against S23 off on the same path.
        for on_profile, off_profile in ((h.ON, S23_OFF), (GUARD_OFF, {**GUARD_OFF, h.FLAG: "off"})):
            for cut_after, question, words in UNHEARD_NON_ANSWERS:
                key = "q%d" % (cut_after + 2)
                with self.subTest(guard=on_profile.get("PHONE_INTERRUPTED_CREDIT_GUARD"), words=words):
                    on = self.cut_call(on_profile, words, cut_after=cut_after)
                    child_off = self.cut_call(off_profile, words, cut_after=cut_after)
                    self.assertIn(question, on["trace"][cut_after + 1]["delivered"], "the question is asked")
                    self.assertEqual(on["trace"][cut_after + 1]["delivered"],
                                     child_off["trace"][cut_after + 1]["delivered"])
                    rows = [c["disposition"] for c in on["commits"] if c["key"] == key]
                    self.assertNotIn("volunteered_with_evidence", rows)
                    self.assertNotIn("volunteered", on["categories"])
                    self.assertNotIn("router", on["categories"])

    def test_someone_elses_area_is_never_filed_answered(self):
        # Review N1: heard, "My brother stays in <area>." is not the
        # candidate's location: filed exactly as with S23 off.
        script = _script({h.Q9: ["My brother stays in Koramangala.", PLAIN[h.Q9]]})
        on = self.run_call(h.ON, script)
        child_off = self.run_call(S23_OFF, script)
        self.assertEqual([c["disposition"] for c in _q9_row(on)],
                         [c["disposition"] for c in _q9_row(child_off)])
        self.assertNotIn("related", TestAnswerWithAQuestionOfTheirOwn.plain_logs(on))


class TestQuestionBacksThenNonAnswersShareTheCap(_Flow):
    """Review M2: two question backs, then counter-questions the router does
    not take (they reach the answer gate as non-answers). One cap covers both,
    whichever comes first."""

    QB = "How many working days are there?"
    COND = "If I tell you where I live, will you give me work from home?"

    def test_question_backs_then_gate_non_answers_stop_at_the_cap(self):
        for schedule in ([self.QB, self.QB, self.COND, self.COND, self.COND],
                         [self.COND, self.COND, self.QB, self.QB, self.QB],
                         [self.QB, self.COND, self.QB, self.COND, self.COND]):
            with self.subTest(schedule=schedule):
                on = self.run_call(h.ON, _script({h.Q9: schedule + [PLAIN[h.Q9]], h.Q10: PLAIN[h.Q10]}))
                self.assertEqual(len(self.asked(on, h.Q9)), 3, "one ask plus at most two re-asks")
                self.assertTrue(self.asked(on, h.Q10), "the plan moves on")
                self.assertNotIn("asked_answered", [c["disposition"] for c in _q9_row(on)])

    def test_repair_budget_off_keeps_the_inherited_five_asks(self):
        script = _script({h.Q9: [self.QB, self.QB, self.COND, self.COND, self.COND, PLAIN[h.Q9]],
                          h.Q10: PLAIN[h.Q10]})
        self.assertEqual(len(self.asked(self.run_call(S20_OFF, script), h.Q9)), 5)
        self.assertEqual(len(self.asked(self.run_call(h.OFF, script), h.Q9)), 5)


class TestPlainAnswerWhileThePreviousCommitIsInFlight(_CutLine):
    """Review M3: the previous answer's commit outlives the bounded wait.
    Words over the cut location line that answer it fully are held for that
    key and played back for a check (the inherited held-answer path), never
    dropped and asked as new."""

    def test_the_words_are_held_and_joined_not_lost(self):
        confirm = "Yes, that's right."
        on = self.cut_call(h.ON, PLAIN[h.Q9], cut_after=7, slow_key="q8", then=confirm)
        held_turn = on["trace"][8]
        self.assertTrue(any(agent_mod.PHONE_UNSETTLED_ANSWER_CHECK_INSTRUCTION in i
                            for i in held_turn["instructions"]), "played back and checked")
        self.assertFalse(any(agent_mod.PHONE_CONTINUATION_ASK_INSTRUCTION in i
                             for i in held_turn["instructions"]), "never asked as new")
        self.assertIn("held_answer_joined", on["categories"])
        q9 = [c for c in on["commits"] if c["key"] == "q9"]
        self.assertEqual(len(q9), 1)
        # One answer: the held words and the reply to the check, joined. (The
        # slow-commit wrapper does not record dispositions.)
        self.assertEqual(q9[0]["words"], [PLAIN[h.Q9] + " " + confirm])
        self.assertNotIn("reask", on["categories"])
        q8 = [c for c in on["commits"] if c["key"] == "q8"]
        self.assertEqual(len(q8), 1)
        self.assertNotIn(PLAIN[h.Q9], " ".join(q8[0]["words"]))
        self.assertIn(h.Q10, on["trace"][9]["delivered"], "the plan moves on after the check")
        # S23 off: the inherited carry and re-ask (the words ride the row as a
        # carried turn), kept OFF.
        child_off = self.cut_call(S23_OFF, PLAIN[h.Q9], cut_after=7, slow_key="q8", then=confirm)
        self.assertIn("continuation_carried", child_off["categories"])
        self.assertNotIn("held_answer_joined", child_off["categories"])


if __name__ == "__main__":
    unittest.main()
