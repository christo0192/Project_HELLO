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

import phone
import phone_question_slots as slots
from tests import m036_early_answer_harness as h
from tests.test_m036_early_answers_flow import _Flow, _script
from tests.test_phone_gate import _FakeSpeech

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


class TestAnswerOverACutLine(_Flow):
    """27be1ff3's shape: the products / tech question's line is cut before its
    question plays (the candidate talks over it) and the candidate's words
    answer that question fully. Today they are carried to the previous answer
    and the question is asked again."""

    def cut_call(self, profile, answer, cut_after=8, heard_before=False):
        """``cut_after``: the candidate turn whose reply line is cut; the
        next turn is ``answer``, then the plain answers continue."""
        lines = [PLAIN[q] for q in h.PLAN[:cut_after + 1]] + [answer] + [
            PLAIN[q] for q in h.PLAN[cut_after + 2:]]

        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                trace = []
                for index, text in enumerate(lines):
                    await self.turn(hooks, text)
                    await asyncio.sleep(.05)
                    snapshot = agent._endpointing_reply_snapshot
                    asked = snapshot.get("fallback") or ""
                    trace.append({"candidate": text, "delivered": asked})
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
                await asyncio.sleep(1.0)
                result = self.snapshot(agent, client, hooks)
                result.update(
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


if __name__ == "__main__":
    unittest.main()
