"""M065: "okay, that works. Which job is this?" as the reply to the consent line.

The first rounds are the outbound ones: the question is answered, the recording
line said again. Only where the call used to end for want of a further round
does the agreement in the last reply count, on a call they made.
"""

from __future__ import annotations

import functools
import unittest
from unittest import mock

import agent as agent_mod
import phone
import phone_inbound as inbound
from tests import gate_replay as gr
from tests.test_phone_gate_judge_wiring import _fixture, _llm, _logs, _speech
from tests import test_phone_inbound_another_time as another_time

AGREES = (
    "Yes, I'm available, that's fine. But first, are you a real person or a bot?", "Okay, that's fine. Which job is this about?",
    "Okay, that works. Could you tell me what the salary is for this role?", "Sure, that's okay. And how long will it take?",
    "Yes, go ahead. How long is it?", "Yes. How long will it take?", "Yes, how long will this take?", "No problem, which role is this?",
    "Okay sure, what is the salary", "Fine, that's good, but who will listen to the recording?", "I don't mind. Is this a sales job?",
    "Sure. How long is it?", "Of course, which role is it?",
    "Theek hai, kitna time lagega?", "Haan ji, theek hai. Kaunsa role hai?", "ठीक है, कौन सा रोल है?",
)
NO_AGREEMENT = (
    "Okay, but who are you?", "Sure, but who are you?", "Okay, how long will it take?", "Okay. Which job is this?",
    "Fine, but don't record.", "Okay, but can you not record this?", "That's fine, but can we do it without recording?",
    "Yes, who is this?", "Yes, what is this about?", "How long will it take?", "Which job is this?", "Is it fine if I ask something?",
    "Okay, why is it recorded?", "That's fine if you don't record. How long?", "Okay, that's fine, can you call me later?",
    "Is that okay with you?", "Yes, is the recording necessary?", "That's fine. Can we do this tomorrow?", "No. How long will it take?",
    "I'm not sure. How long is it?", "That's not okay. Who are you?", "Sure, but do I have to be recorded?", "Okay, will you delete the recording?",
    "I'm busy, that's fine, how long?", "Theek hai, bina recording ke ho sakta hai kya?",
)


class Words(unittest.TestCase):
    def test_a_clear_agreement_beside_a_question(self):
        for text in AGREES:
            self.assertTrue(inbound.agrees_and_asks(text), text)
        for text in NO_AGREEMENT:
            self.assertFalse(inbound.agrees_and_asks(text), text)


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
        texts = AGREES[:3]
        for third, kind, last in ((texts[2], "other", None), (AGREES[3], "how_long", phone.PHONE_CONSENT_FAQ_HOW_LONG_TEXT)):
            with self.subTest(third=third):
                result = self.replies(texts[0], texts[1], third, kinds=("is_ai", "what_role", kind))
                self.assertEqual(result.decision, phone.CLASSIFY_HUMAN)
                spoken = [line.text for line in result.spoken if line.kind == "reask"]
                self.assertEqual(spoken.count(phone.PHONE_CONSENT_REASK_AFTER_ANSWER_TEXT), 2)  # the first two as before
                self.assertEqual(spoken[4:], [last] if last else [])
                self.assertEqual(len(_logs(result, "phone_consent_reask")), 2)
                self.assertIn(third.split()[0], str(result.candidate_rows()[-1]))  # the reply that agreed is on record

    def test_what_is_no_agreement_still_ends_as_before(self):
        for third in ("How long will it take?", "Yes, who is this?", "Okay, but can you not record this?"):
            with self.subTest(third=third):
                self.assertEqual(self.replies(*AGREES[:2], third).decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)

    def test_outbound_ends_as_before(self):
        self.assertEqual(self.replies(*AGREES[:3], inbound_call=False).decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)

    def test_a_judge_that_heard_no_question_is_not_overruled(self):
        self.assertEqual(self.replies(*AGREES[:3], intent="unclear").decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)


class WithoutTheJudge(unittest.IsolatedAsyncioTestCase):
    async def test_the_last_reply_decides(self):
        read = functools.partial(another_time.Consent.read, self)
        self.assertEqual(await read("Which job is this?", AGREES[2]), phone.CLASSIFY_HUMAN)
        self.assertNotEqual(await read("Which job is this?", "How long will it take?"), phone.CLASSIFY_HUMAN)
        self.assertNotEqual(await read("Which job is this?", "Fine, but don't record. How long?"), phone.CLASSIFY_HUMAN)


if __name__ == "__main__":
    unittest.main()
