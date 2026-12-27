"""M065: the closed question, asked once more in other words.

A reply that is neither yes nor no ("Yes, who is this?", "One second") gets one
repeat of the question before the call ends. The role is still never said
before the name check, and every wish to stop, end or postpone still comes
first.
"""

from __future__ import annotations

import unittest

from tests import test_phone_inbound_gate as gate_case
from tests.test_phone_inbound_gate import CLOSED, DEFER, ROLE, YES_LINE

import gate_judge
import phone
import phone_inbound as inbound

REPEAT = "Sorry, I just need to check I have the right person first. Am I speaking to Priya?"
FIRST = "I got a missed call."
BYE = inbound.DEFERRAL_GOODBYE_TEXT


class RepeatLine(unittest.IsolatedAsyncioTestCase):
    async def run_gate(self, *replies, **kw):
        case = gate_case.InboundGate()
        kw.setdefault("verdicts", ["unclear"] * 4)
        result = await case.gate([FIRST, *replies], **kw)
        self.case = case
        return result

    def after_closed(self):
        self.assertEqual(self.case.h.spoken[1], CLOSED)
        return self.case.h.spoken[2:]

    async def test_a_yes_after_the_repeat_goes_on_as_usual(self):
        for reply in ("Yes, who is this?", "Who is this?", "What is this about?", "One second.", "Priya.",
                      "Is this a wrong number?", "Yes, this is Riya.", "Hmm."):
            for judge in (None, {reply: gate_judge.INTENT_QUESTION}, {reply: gate_judge.INTENT_UNCLEAR}):
                with self.subTest(reply=reply, judge=judge):
                    result = await self.run_gate(reply, "Yes, speaking.", judge=judge)
                    self.assertEqual(self.after_closed()[:2], [REPEAT, YES_LINE])
                    self.assertTrue(result.assessment_allowed)
                    self.assertNotIn(ROLE, " ".join(self.case.h.spoken[:3]))

    async def test_a_second_unclear_reply_ends_the_call(self):
        result = await self.run_gate("Who is this?", "What do you want?", "Yes.")
        self.assertEqual(self.after_closed(), [REPEAT, BYE])
        self.assertFalse(result.assessment_allowed)
        self.assertNotIn(ROLE, " ".join(self.case.h.spoken))

    async def test_a_yes_with_a_question_after_the_repeat_is_a_yes(self):
        """Asked by name twice, an annoyed candidate is not sent away while the
        judge is down; a judge that is not sure still needs a plain yes."""
        reply = "Yes, and I am very annoyed. What do you want?"
        for judge, passes in ((None, True), ({reply: gate_judge.INTENT_QUESTION}, True),
                              ({reply: gate_judge.INTENT_UNCLEAR}, False),
                              ({reply: gate_judge.INTENT_WRONG_PERSON}, False)):
            with self.subTest(judge=judge):
                await self.run_gate("Who is this?", reply, judge=judge)
                self.assertEqual(self.after_closed()[:2], [REPEAT, YES_LINE if passes else BYE])

    async def test_silence_after_the_first_question_asks_once_more(self):
        """A caller who had just begun to speak was sent away."""
        result = await self.run_gate("", "Yes.")
        self.assertEqual(self.after_closed()[:2], [REPEAT, YES_LINE])
        self.assertTrue(result.assessment_allowed)

    async def test_a_no_after_the_silence_is_the_wrong_person(self):
        phases: dict = {}
        await self.run_gate("", "No, wrong number.", phase_out=phases)
        self.assertEqual(self.after_closed(), [REPEAT, inbound.WRONG_PERSON_TEXT])
        self.assertEqual(self.case.client.kw(DEFER)[0].get("inbound_deferral"), "wrong_person")
        self.assertIn("not_the_candidate", phases)

    async def test_silence_twice_ends_the_call_and_notes_nobody(self):
        for first in ("", "Who is this?"):
            with self.subTest(first=first):
                phases: dict = {}
                result = await self.run_gate(first, "", phase_out=phases)
                self.assertEqual(self.after_closed(), [REPEAT, BYE])
                self.assertFalse(result.assessment_allowed)
                self.assertFalse(result.not_the_candidate)
                self.assertNotIn("not_the_candidate", phases)
                [post] = self.case.client.kw(DEFER)
                self.assertNotIn("inbound_deferral", post)
                self.assertNotIn("recording_discarded", post)

    async def test_a_stop_or_a_goodbye_after_the_silence(self):
        await self.run_gate("", "Stop calling me.", "Yes")
        self.assertIn("candidate.opt_out", self.case.client.names())
        self.assertEqual(self.after_closed(), [REPEAT, phone.PHONE_OPT_OUT_TEXT])
        await self.run_gate("", "Bye.", "Yes")
        self.assertNotIn(YES_LINE, self.after_closed())
        self.assertNotIn("candidate.opt_out", self.case.client.names())

    async def test_silence_without_a_name_on_record_is_as_before(self):
        await self.run_gate("", "Yes", candidate_name="")
        self.assertEqual(len(self.case.h.spoken), 3)
        self.assertEqual(self.case.h.spoken[-1], BYE)

    async def test_a_no_after_the_repeat_is_the_wrong_person(self):
        await self.run_gate("Who is this?", "No, I am her mother.")
        self.assertEqual(self.after_closed(), [REPEAT, inbound.WRONG_PERSON_TEXT])
        self.assertEqual(self.case.client.kw(DEFER)[0].get("inbound_deferral"), "wrong_person")

    async def test_a_stop_or_an_end_or_another_time_after_the_repeat(self):
        await self.run_gate("Who is this?", "Stop calling me.")
        self.assertIn("candidate.opt_out", self.case.client.names())
        self.assertEqual(self.after_closed(), [REPEAT, phone.PHONE_OPT_OUT_TEXT])
        await self.run_gate("Who is this?", "I have to go, bye.", "Yes")
        self.assertNotIn(YES_LINE, self.after_closed())
        await self.run_gate("Who is this?", "Call me later please.")
        self.assertEqual(self.after_closed(), [REPEAT, BYE])  # nobody identified: no call is promised

    async def test_a_clear_answer_gets_no_repeat(self):
        for reply in ("Yes.", "No.", "Stop calling me.", "Call me later please.", "This is Vikram.",
                      "No, I am her mother."):
            with self.subTest(reply=reply):
                await self.run_gate(reply, "Yes")
                self.assertNotIn(REPEAT, self.case.h.spoken)

    async def test_an_old_word_of_the_judge_does_not_count_for_the_second_reply(self):
        # The judge answered once and is down for the second reply.
        reply = "Who is this?"

        async def judge(text):
            return gate_judge.INTENT_QUESTION if text == reply else None
        result = await self.run_gate(reply, "Yes, my mother told me you called.", judge_identity=judge)
        self.assertTrue(result.assessment_allowed)

    async def test_the_person_who_is_handed_the_phone_is_read_from_scratch(self):
        case = gate_case.InboundGate()
        result = await case.gate(["Call later please, I am driving", "I'll give her the phone.", "Hello?", "Yes, speaking."],
                                 verdicts=["unclear"] * 4)
        self.assertEqual(case.h.spoken[1:4], [CLOSED, REPEAT, YES_LINE])
        self.assertTrue(result.assessment_allowed)
        for reply, line in (("No, I'm her brother.", inbound.WRONG_PERSON_TEXT), ("Yes.", YES_LINE)):
            await self.run_gate("Yes, hold on, I'll give her the phone.", "Hello?", reply)
            self.assertEqual(self.after_closed()[:2], [REPEAT, line])

    async def test_no_repeat_past_the_time_budget(self):
        clock, case = [0.0], gate_case.InboundGate()

        async def judge(text):
            if text == "Who is this?":
                clock[0] = 10_000.0
        await case.gate([FIRST, "Who is this?", "Yes"], judge_identity=judge, verdicts=["unclear"] * 4,
                        gate_budget=phone.GateBudget(150.0, clock=lambda: clock[0]))
        self.assertEqual(case.h.spoken[1:], [CLOSED, BYE])

    def test_it_is_fixed_copy(self):
        self.assertTrue(inbound.is_inbound_copy(REPEAT))
        self.assertFalse(inbound.is_inbound_copy(REPEAT + " And more."))


class NoNameOnRecord(unittest.IsolatedAsyncioTestCase):
    async def test_the_question_is_not_repeated(self):
        for record in (None, "", "12345"):
            for reply in ("Who is this?", "Hmm.", "I'll give her the phone."):
                with self.subTest(record=record, reply=reply):
                    case = gate_case.InboundGate()
                    result = await case.gate([FIRST, reply, "Yes."], candidate_name=record, verdicts=["unclear"] * 3)
                    self.assertFalse(result.assessment_allowed)
                    self.assertEqual(len(case.h.spoken), 3)
                    self.assertEqual(case.h.spoken[-1], BYE)
                    self.assertEqual(case.h.replies, ["Yes."])  # nobody is waited for
                    self.assertFalse(any("check I have the right person" in line for line in case.h.spoken))


class Goodbye(unittest.IsolatedAsyncioTestCase):
    async def test_somebody_who_leaves_is_asked_nothing_more(self):
        for replies in (["Bye."], ["Okay, thank you, bye."], ["Hello?", "Bye bye."], ["Hello?", "Sorry?", "Okay, bye."]):
            with self.subTest(replies=replies):
                case = gate_case.InboundGate()
                result = await case.gate(replies, verdicts=["unclear"] * 3)
                self.assertFalse(result.assessment_allowed)
                self.assertEqual(case.h.spoken[-1], phone.PHONE_CANDIDATE_END_TEXT)
                self.assertEqual(len(case.h.spoken), len(replies) + 1)
        self.assertFalse(inbound.only_says_goodbye("Bye the way, who is this?"))


if __name__ == "__main__":
    unittest.main()
