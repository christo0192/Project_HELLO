"""M065: "okay, that works. Which job is this?" as the reply to the consent line.

The question is answered and the recording line said again, as on outbound. When
no round is left, a reply that also agrees gets one more round. It is never a
consent itself: the next reply decides, and there is one such round per call.
"""

from __future__ import annotations

import functools
import time
import unittest
from unittest import mock

import agent as agent_mod
import phone
import phone_inbound as inbound
from tests import gate_replay as gr
from tests.test_phone_gate_judge_wiring import _fixture, _llm, _logs, _speech
from tests import test_phone_inbound_another_time as another_time

AGREES = (
    "Okay, that works. Could you tell me what the salary is for this role?", "Sure, that's okay. And how long will it take?",
    "Yes, go ahead. How long is it?", "How long will it take? Yes, let's start.", "What is the salary? Go ahead anyway.", "Is it a remote job? Fine, continue.",
    "Haan, shuru karo, kitna time lagega?", "Kaunsa role hai? Haan theek hai.", "Kitna time lagega? Chalo aage badho.", "No problem, which role is this?",
    "Yes I'm available. Is it a remote job?", "Fine with me. Do I need my laptop?", "Okay, but who are you?", "ठीक है, कौन सा रोल है?",
    "Can we start? Which role is it?", "Yes, am I on speaker?",
)
#: A question alone, a refusal, or another time: no more rounds than on outbound.
NO_AGREEMENT = (
    "How long will it take?", "Which job is this?", "Who is this?", "Okay, but can you not record this?", "Yes, can I refuse?",
    "That's fine, but I refuse to be recorded. How long is it?", "Fine, but don't record. How long?", "That's not okay. Who are you?",
    "Okay, that's fine, can you call me later?", "Yes, can we do this tomorrow?", "Theek hai, bina recording ke ho sakta hai kya?", "Haan, kal call karo, theek hai?",
    "I'm busy, that's fine, how long?", "Okay.", "That's fine, thanks.",
)
FIRST_TWO = ("Yes, I'm available, that's fine. But first, are you a real person or a bot?", "Okay, that's fine. Which job is this about?")
DEFERRED = phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE


class Words(unittest.TestCase):
    def test_a_word_of_agreement_beside_a_question(self):
        for text in AGREES:
            self.assertTrue(inbound.agrees_and_asks(text), text)
        for text in NO_AGREEMENT:
            self.assertFalse(inbound.agrees_and_asks(text), text)

    def test_a_long_or_repeated_reply_is_read_at_once(self):
        for words in ("okay ", "okay that's fine, ", "and but so ", "how long ", "yes, ", "... ", "tell me ", "no ", "koi "):
            for length in (300, 599, 4000):
                begun = time.perf_counter()
                inbound.agrees_and_asks((words * 1000)[:length] + "?")
                self.assertLess(time.perf_counter() - begun, 0.2, words)


class WithTheJudge(unittest.TestCase):
    """The real reader and the judge's verdicts, reply by reply."""

    def replies(self, *texts, kinds=("is_ai", "what_role", "other", "other", "other"), intents=("question",) * 5, inbound_call=True):
        speech = [_speech(12000 + at * 14000, 13000 + at * 14000, 13500 + at * 14000, 13510 + at * 14000, text)
                  for at, text in enumerate(texts)]
        judged = [(gr.judge_json(intent, text.rstrip("?."), question=kind) if intent == "question" else gr.judge_json(intent, text.rstrip("?.")), 500)
                  for text, kind, intent in zip(texts, kinds, intents)]
        read = functools.partial(agent_mod._classify_phone_answer, inbound=inbound_call)
        with mock.patch.object(agent_mod, "_classify_phone_answer", read):
            return _llm(_fixture("agrees_and_asks", speech=speech),
                        {"consent": judged[:1], "consent_retry": judged[1:]}, role_title="Sales Program Advisor")

    def test_the_third_such_reply_gets_one_more_round_and_the_fourth_decides(self):
        for third in AGREES:
            with self.subTest(third=third):
                result = self.replies(*FIRST_TWO, third, "Yes.", intents=("question",) * 3 + ("consent_granted",))
                self.assertEqual(result.decision, phone.CLASSIFY_HUMAN)
                self.assertEqual(len(_logs(result, "phone_consent_reask")), 3)
                self.assertIn("Yes.", str(result.candidate_rows()[-1]))  # the reply that consents is on record
        result = self.replies(*FIRST_TWO, "Sure, that's okay. And how long will it take?", "Yes.", kinds=("is_ai", "what_role", "how_long", "other"),
                              intents=("question",) * 3 + ("consent_granted",))
        spoken = [line.text for line in result.spoken if line.kind == "reask"]
        self.assertEqual(spoken[4:], [phone.PHONE_CONSENT_FAQ_HOW_LONG_TEXT, phone.PHONE_CONSENT_REASK_AFTER_ANSWER_TEXT])

    def test_it_never_starts_by_itself_and_comes_once(self):
        for third in AGREES:
            with self.subTest(third=third):
                self.assertEqual(self.replies(*FIRST_TWO, third).decision, DEFERRED)
                self.assertEqual(self.replies(*FIRST_TWO, third, third, "Yes.").decision, DEFERRED)  # no fifth round
        self.assertEqual(self.replies(*FIRST_TWO, AGREES[0], "No, I refuse.", intents=("question",) * 3 + ("consent_declined",)).decision,
                         phone.CLASSIFY_REFUSED)

    def test_no_agreement_and_outbound_end_at_the_third_as_before(self):
        for third in NO_AGREEMENT:
            with self.subTest(third=third):
                self.assertNotEqual(self.replies(*FIRST_TWO, third, "Yes.", intents=("question",) * 3 + ("consent_granted",)).decision, phone.CLASSIFY_HUMAN)
        for third in AGREES:
            with self.subTest(third=third, call="outbound"):
                result = self.replies(*FIRST_TWO, third, "Yes.", intents=("question",) * 3 + ("consent_granted",), inbound_call=False)
                self.assertEqual(result.decision, DEFERRED)

    def test_a_judge_that_heard_no_question_is_not_overruled(self):
        for third in AGREES[:4]:
            result = self.replies(*FIRST_TWO, third, "Yes.", intents=("question", "question", "unclear", "consent_granted"))
            self.assertEqual(result.decision, DEFERRED)


class WithoutTheJudge(unittest.IsolatedAsyncioTestCase):
    async def test_the_next_reply_decides(self):
        async def read(*replies, inbound_call=True):
            return await another_time.Consent.read(self, *replies, inbound_call=inbound_call)
        for last in AGREES:
            with self.subTest(last=last):
                alone = await read("Which job is this?", last, inbound_call=False)
                if alone != phone.CLASSIFY_HUMAN:  # the shared reader takes some of them for a yes, as on outbound
                    self.assertNotEqual(await read("Which job is this?", last), phone.CLASSIFY_HUMAN)
                    self.assertEqual(await read("Which job is this?", last, "Yes."), phone.CLASSIFY_HUMAN)
        self.assertNotEqual(await read("Which job is this?", "How long will it take?", "Yes."), phone.CLASSIFY_HUMAN)


if __name__ == "__main__":
    unittest.main()
