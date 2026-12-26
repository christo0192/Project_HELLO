"""An explicit "stop calling" is never lost to the gate judge's one label.

The judge gives ONE intent per reply. "No, this isn't Asha. Please stop calling
this number." is a wrong person AND a stop; the judge names the first, and the
call used to end as a deferral, with no do-not-call row and another dial later.
The code's own word rule now reads the same reply after the judge.

Judged busy is left alone: the callback conversation reads the words first.
No candidate data appears anywhere: every utterance is synthetic.
"""

from __future__ import annotations

import unittest

from tests import test_phone_gate as fixtures
from tests import test_phone_gate_judge_wiring as wiring
from tests.phone_stop_phrases import (
    HARMLESS, NOT_A_YES, NOT_NOW, STILL_A_YES, STOPS,
)


agent_mod = fixtures.agent_mod
phone = fixtures.phone
gr = wiring.gr

_WRONG_PERSON_STOP = "No, this isn't Asha. Please stop calling this number."

_NOT_BUSY = ("wrong_person", "end_call", "consent_declined", "unclear", "question",
             "identity_confirmed")


class TestStopAtTheNameQuestion(wiring.TestIdentityJudgeThroughTheGate):

    async def _reply(self, text, *intents, then="No."):
        h = wiring._GateHarness(replies=[text, then, ""], verdicts=[])
        result, _, _ = await self._gate(
            h, wiring._Judge(*intents), classify_gate_reply=agent_mod.classify_answer_text)
        return h, result

    async def test_a_wrong_person_who_says_stop_is_put_on_the_list(self):
        h, result = await self._reply(_WRONG_PERSON_STOP, "wrong_person", "wrong_person")
        self.assertEqual(result.outcome, phone.CLASSIFY_OPT_OUT)
        self.assertEqual(h.events.count("candidate.opt_out"), 1)
        self.assertNotIn("candidate.deferred_pre_disclosure", h.events)
        self.assertIn(phone.PHONE_OPT_OUT_TEXT, h.spoken)
        self.assertNotIn(phone.phone_identity_reask_text(wiring.NAME), h.spoken)

    async def test_a_strangers_stop_still_discards_the_strangers_recording(self):
        _, judged = await self._reply(_WRONG_PERSON_STOP, "wrong_person")
        _, no_judge = await self._reply("Wrong number, stop calling me.", None)
        _, callback = await self._reply("Wrong number, stop calling me.", "not_now_busy")
        _, candidate = await self._reply("Yes, this is Asha. Stop calling me.", "identity_confirmed")
        for result, stranger in ((judged, True), (no_judge, True), (callback, True), (candidate, False)):
            self.assertEqual(result.outcome, phone.CLASSIFY_OPT_OUT)
            self.assertIs(result.not_the_candidate, stranger)

    async def test_a_strangers_stop_at_the_consent_question_discards_too(self):
        h = wiring._GateHarness(replies=["Yes, speaking."], verdicts=[])
        reply = ["Wrong number, stop calling me."]

        async def classify():
            return phone.CLASSIFY_OPT_OUT
        result, _, _ = await self._gate(
            h, wiring._Judge("identity_confirmed"), classify=classify, consent_reply_out=reply)
        self.assertEqual(result.outcome, phone.CLASSIFY_OPT_OUT)
        self.assertTrue(result.not_the_candidate)

    async def test_the_stop_may_come_in_the_second_answer(self):
        h, result = await self._reply(
            "No.", "wrong_person", "wrong_person", then=_WRONG_PERSON_STOP)
        self.assertEqual(result.outcome, phone.CLASSIFY_OPT_OUT)
        self.assertEqual(h.events.count("candidate.opt_out"), 1)

    async def test_every_stop_wins_over_every_label_that_would_drop_it(self):
        for text in STOPS:
            for intent in _NOT_BUSY:
                with self.subTest(text=text, intent=intent):
                    h, result = await self._reply(text, intent, intent)
                    self.assertEqual(result.outcome, phone.CLASSIFY_OPT_OUT)
                    self.assertEqual(h.events.count("candidate.opt_out"), 1)

    async def test_words_that_are_no_stop_change_nothing(self):
        for text in HARMLESS + NOT_NOW:
            for intent in _NOT_BUSY:
                with self.subTest(text=text, intent=intent):
                    h, result = await self._reply(text, intent, intent)
                    self.assertNotIn("candidate.opt_out", h.events)
                    self.assertNotEqual(result.outcome, phone.CLASSIFY_OPT_OUT)

    async def test_a_stop_judged_busy_is_read_by_the_callback_talk(self):
        h, result = await self._reply(
            "She is not here. Stop calling this number.", "not_now_busy")
        self.assertEqual(result.outcome, phone.CLASSIFY_OPT_OUT)
        self.assertEqual(h.events.count("candidate.opt_out"), 1)

    async def test_a_recorded_message_is_never_a_stop(self):
        h, result = await self._reply("Please do not call this number again.", "voicemail_machine")
        self.assertNotIn("candidate.opt_out", h.events)


class TestStopAtTheConsentQuestion(unittest.TestCase):

    def _run(self, text, intent):
        fixture = wiring._fixture("stop", speech=[
            wiring._speech(12000, 14000, 14500, 14510, text)])
        return wiring._llm(fixture, {
            "consent": [(gr.judge_json(intent, text), 500)],
            "consent_retry": [(gr.judge_json("unclear"), 500)] * 2,
        })

    def test_a_refusal_with_a_stop_is_a_stop(self):
        for intent in ("consent_declined", "end_call", "unclear", "question"):
            with self.subTest(intent=intent):
                result = self._run("No, I am not interested. Don't call me again.", intent)
                self.assertEqual(result.decision, phone.CLASSIFY_OPT_OUT)

    def test_a_wrong_person_here_stays_the_ending_that_blocks_and_discards(self):
        result = self._run("I am her father. Don't call me again.", "wrong_person")
        self.assertEqual(result.decision, phone.CLASSIFY_WRONG_NUMBER)

    def test_a_plain_refusal_stays_a_refusal(self):
        result = self._run("No, I am not interested.", "consent_declined")
        self.assertEqual(result.decision, phone.CLASSIFY_REFUSED)

    def test_a_corrected_name_beside_a_yes_is_no_stop(self):
        result = self._run("Yes, but don't call me Priya.", "unclear")
        self.assertNotEqual(result.decision, phone.CLASSIFY_OPT_OUT)


class TestTheWordReaderWithoutTheJudge(unittest.TestCase):
    """`classify_answer_text` decides alone when the judge is down."""

    def test_every_stop_is_a_stop(self):
        for text in STOPS:
            with self.subTest(text=text):
                self.assertEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_OPT_OUT)
                self.assertTrue(phone.gate_reply_is_a_stop(text))
                self.assertTrue(agent_mod._gate_words_are_a_stop(text))

    def test_no_harmless_sentence_is_a_stop(self):
        for text in HARMLESS:
            with self.subTest(text=text):
                self.assertNotEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_OPT_OUT)
                self.assertFalse(phone.gate_reply_is_a_stop(text))

    def test_a_refused_moment_is_a_call_back(self):
        for text in NOT_NOW:
            with self.subTest(text=text):
                self.assertEqual(
                    agent_mod.classify_answer_text(text), phone.CLASSIFY_CALLBACK_REQUESTED)
                self.assertFalse(phone.gate_reply_is_a_stop(text))

    def test_a_plain_wrong_number_stays_one(self):
        for text in ("Wrong number.", "Sorry, wrong number, no one with that name here."):
            self.assertEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_WRONG_NUMBER)

    def test_a_negated_yes_is_never_a_yes(self):
        for text in NOT_A_YES:
            with self.subTest(text=text):
                self.assertNotEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_HUMAN)

    def test_a_plain_yes_stays_a_yes(self):
        for text in STILL_A_YES:
            with self.subTest(text=text):
                self.assertEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_HUMAN)


# The base class is here for its `_gate`; its own tests run in their own module.
for _name in [n for n in dir(wiring.TestIdentityJudgeThroughTheGate) if n.startswith("test_")]:
    setattr(TestStopAtTheNameQuestion, _name, None)
del _name


if __name__ == "__main__":
    unittest.main()
