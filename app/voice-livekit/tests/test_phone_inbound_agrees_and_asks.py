"""M065: "okay, that works. Which job is this?" as the reply to the consent line.

The first rounds are the outbound ones: the question is answered, the recording
line said again. Only where the call used to end for want of a further round
does the agreement in the last reply count, on a call they made.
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
    "Okay, that's fine. Which job is this about?", "Okay, that works. Could you tell me what the salary is for this role?",
    "Sure, that's okay. And how long will it take?", "Yes, go ahead. How long is it?", "Yes. How long will it take?",
    "Yes, how long will this take?", "No problem, which role is this?", "Okay sure, what is the salary",
    "I don't mind. Is this a sales job?", "Sure. How long is it?", "Of course, which role is it?", "Theek hai, kitna time lagega?",
    "Haan ji, theek hai. Kaunsa role hai?", "ठीक है, कौन सा रोल है?", "Yes I'm available. Is it a remote job?",
    "Fine with me. Do I need my laptop?", "Yes, that's fine, but how long will it take?",
    "Okay, that's fine and how many questions are there?", "I'm okay with that. What is the salary?",
    "Yes, sure, go ahead, but what's the location?", "Yes. What are the timings?", "No problem at all. Is this full time job?",
    "Yes yes, go ahead, just tell me which company is this?", "No problem, go ahead. Will I get the result today?",
)
#: No agreement, one that is about somebody else or something else, or a question
#: that is not about the job: in doubt the screening does not start.
NO_AGREEMENT = (
    "Okay, but who are you?", "Sure, but who are you?", "Okay, how long will it take?", "Okay. Which job is this?",
    "Fine, but don't record.", "Okay, but can you not record this?", "That's fine, but can we do it without recording?",
    "Yes, who is this?", "Yes, what is this about?", "How long will it take?", "Which job is this?", "Is it fine if I ask something?",
    "Okay, why is it recorded?", "That's fine if you don't record. How long?", "Okay, that's fine, can you call me later?",
    "Is that okay with you?", "Yes, is the recording necessary?", "That's fine. Can we do this tomorrow?", "No. How long will it take?",
    "I'm not sure. How long is it?", "That's not okay. Who are you?", "Sure, but do I have to be recorded?",
    "Okay, will you delete the recording?", "I'm busy, that's fine, how long?", "Theek hai, bina recording ke ho sakta hai kya?",
    "I'm fine, how are you?", "I'm good, thanks. Who is this?", "I'm fine. What is it?", "All good, but could you call in one hour?",
    "Theek hai, lekin recording kyun?", "Theek hai, recording kyun ho rahi hai?", "Okay fine, whatever, who gave you my number?",
    "It's fine for you, but what about me?", "That's good for you. What do you want?", "My sister said it's fine, but is it?",
    "Yes that works for him, can I ask who you want?", "Yes, but can you call after some time?", "Yes, can we do it at six?",
    "That's fine, can we do the job interview at six?", "I'm fine. How long will it take?", "I'm good. Which role is this?",
    "That's good. Which role?", "Okay fine. How long?", "That's fine. Is the recording part of the job?",
    "Yes, how long will you keep the recording?", "Yes, how long have you been calling me?", "Is that fine? How long is it?",
    "Yes? How long?", "It's fine for my wife. What is the job?", "Yes, she is fine with it. Which job?", "Yes, but not now. Which job?",
    "That's fine, but I'm driving. How long is it?", "Yes, what job are you calling my husband about?",
    "Sure, sure, how did you get my number for this job?", "Yes. How long will it take? I don't want to be recorded.",
    "Yes. I don't want this recorded. How long?", "That's fine. Which job? Actually no.", "Yes, if you don't record, how long?",
    "Haan, kitna time lagega? Record mat karna.", "That's not fine. How long?", "I agree with my wife, which job is it?",
    "Yes, that's fine for later, which role?", "No problem is there? Which role?", "Sure as hell not, which role?",
    "Yes, I'm available, that's fine. But first, are you a real person or a bot?",
    "Fine, that's good, but who will listen to the recording?",
)
FIRST_TWO = ("Yes, I'm available, that's fine. But first, are you a real person or a bot?", "Okay, that's fine. Which job is this about?")


class Words(unittest.TestCase):
    def test_a_clear_agreement_beside_a_question(self):
        for text in AGREES:
            self.assertTrue(inbound.agrees_and_asks(text), text)
        for text in NO_AGREEMENT:
            self.assertFalse(inbound.agrees_and_asks(text), text)

    def test_a_long_or_repeated_reply_is_read_at_once(self):
        for words in ("okay ", "okay that's fine, ", "and but so ", "how long ", "yes, ", "... ", "tell me "):
            for length in (300, 399, 4000):
                begun = time.perf_counter()
                inbound.agrees_and_asks((words * 1000)[:length] + "?")
                self.assertLess(time.perf_counter() - begun, 0.2, words)


class WithTheJudge(unittest.TestCase):
    """The real reader and the judge's question verdicts, three replies long."""

    def replies(self, *texts, kinds=("is_ai", "what_role", "other"), intent="question", inbound_call=True):
        speech = [_speech(12000 + at * 14000, 13000 + at * 14000, 13500 + at * 14000, 13510 + at * 14000, text)
                  for at, text in enumerate(texts)]
        judged = [(gr.judge_json(intent, text.rstrip("?."), question=kind) if intent == "question" else gr.judge_json(intent), 500)
                  for text, kind in zip(texts, kinds)]
        read = functools.partial(agent_mod._classify_phone_answer, inbound=inbound_call)
        with mock.patch.object(agent_mod, "_classify_phone_answer", read):
            return _llm(_fixture("agrees_and_asks", speech=speech),
                        {"consent": judged[:1], "consent_retry": judged[1:]}, role_title="Sales Program Advisor")

    def test_the_third_agreement_starts_the_screening(self):
        for third, kind, last in (("Okay, that works. Could you tell me what the salary is for this role?", "other", None),
                                  ("Sure, that's okay. And how long will it take?", "how_long", phone.PHONE_CONSENT_FAQ_HOW_LONG_TEXT)):
            with self.subTest(third=third):
                result = self.replies(*FIRST_TWO, third, kinds=("is_ai", "what_role", kind))
                self.assertEqual(result.decision, phone.CLASSIFY_HUMAN)
                spoken = [line.text for line in result.spoken if line.kind == "reask"]
                self.assertEqual(spoken.count(phone.PHONE_CONSENT_REASK_AFTER_ANSWER_TEXT), 2)  # the first two as before
                self.assertEqual(spoken[4:], [last] if last else [])
                self.assertEqual(len(_logs(result, "phone_consent_reask")), 2)
                self.assertIn(third.split()[0], str(result.candidate_rows()[-1]))  # the reply that agreed is on record

    def test_every_agreement_and_nothing_else_starts_it(self):
        for third in AGREES:
            with self.subTest(third=third):
                self.assertEqual(self.replies(*FIRST_TWO, third).decision, phone.CLASSIFY_HUMAN)
        for third in NO_AGREEMENT:
            with self.subTest(third=third):
                self.assertNotEqual(self.replies(*FIRST_TWO, third).decision, phone.CLASSIFY_HUMAN)
        # agreed before, not in the last reply
        self.assertNotEqual(self.replies(AGREES[0], AGREES[1], "How long will it take?").decision, phone.CLASSIFY_HUMAN)

    def test_outbound_ends_as_before(self):
        for third in AGREES:
            self.assertEqual(self.replies(*FIRST_TWO, third, inbound_call=False).decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)

    def test_a_judge_that_heard_no_question_is_not_overruled(self):
        for third in AGREES[:4]:
            self.assertEqual(self.replies(*FIRST_TWO, third, intent="unclear").decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)


class WithoutTheJudge(unittest.IsolatedAsyncioTestCase):
    async def test_the_last_reply_decides(self):
        async def read(*replies, inbound_call=True):
            return await another_time.Consent.read(self, *replies, inbound_call=inbound_call)
        for last in AGREES:
            with self.subTest(last=last):
                self.assertEqual(await read("Which job is this?", last), phone.CLASSIFY_HUMAN)
        for last in NO_AGREEMENT:
            with self.subTest(last=last):
                got = await read("Which job is this?", last)
                if got == phone.CLASSIFY_HUMAN:  # only where the shared reader hears a yes, as on outbound
                    self.assertEqual(await read("Which job is this?", last, inbound_call=False), phone.CLASSIFY_HUMAN)


if __name__ == "__main__":
    unittest.main()
