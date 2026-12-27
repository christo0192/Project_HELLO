"""Which number an order means: the one we called, or another one.

"Never ring this old number again" is about the number we called, whatever the
caller names it. An order is passed over before the questions only when it
names another number itself; in doubt the stop wins. Read by the word rule
alone (the judge away) and through the whole gate (the judge right), on calls
we make and on calls they make. Every utterance is synthetic.
"""

from __future__ import annotations

import unittest

from tests import test_phone_gate_judge_wiring as wiring
from tests import test_phone_inbound_gate as gate_case

import agent as agent_mod
import phone

shared = agent_mod.classify_answer_text

THIS_ONE = (
    "Never ring this old number again.", "This is my old number, please don't call it again.", "Don't call this old line of mine any more.",
    "This is my office number, don't call it.", "This is my office number, don't call my office number.", "It's my old number, stop calling it.",
    "Remove this old number from your list.", "Please stop calling this landline.", "This is an old number of mine, delete it.",
    "Yeh purana number hai, is pe call mat karo.", "Yeh mera office number hai, yahan call mat karo.", "Yeh office ka number hai, ispe phone mat karna.",
)
BOTH = (
    "Don't call my office line, nor this one.", "Don't ring the old number or this one again.", "Not on my other number and not on this one either, stop calling.",
    "Don't call my office number. This one as well.", "Never call my old number. Same for this one.", "Not on the old number, and not on any number.",
    "Purane number pe mat karo, aur kisi number pe bhi mat karo.", "Purane number pe bhi mat karo, is pe bhi mat karo.",
    "Office number pe bhi call mat karo aur mujhe bhi mat karo.",
)
NO_OTHER_NAMED = (
    "This is the correct number, but please stop calling.", "Yes this number is fine, so stop calling me now.", "This one is correct. Please don't call me.",
    "Haan yahi number sahi hai, par ab phone mat karo.", "Yeh number chalu hai lekin call mat kijiye.", "Yeh number sahi hai call mat karo.",
)
WITH_A_MESSAGE = (
    "Don't message me and don't call me.", "Don't text me or call me again.", "Don't text me, don't phone me.", "Take my name off your list.",
    "Take me off the weekend shift and stop calling me.", "Don't message me any more, take me off your list.",
)
STOPS = THIS_ONE + BOTH + NO_OTHER_NAMED + WITH_A_MESSAGE

SHIFT_OR_MESSAGE = (
    "Remove my name from the evening shift, morning is fine.", "Take me off the weekend shift please.", "Remove my name from the time table for Monday.",
    "Don't WhatsApp me about the salary again, just ring me.", "Don't email me any more, call me instead.", "Don't text me, phone me.",
    "Don't message me again, please call me.", "Stop texting me, give me a call.",
)
ANOTHER_ONE = (
    "Don't call my old number, this one is fine.", "That is my old number, don't call it.", "Don't call my old number, call this one too if I miss it.",
    "Papa ke number pe call mat karo, mere number pe karo.", "Don't call my office number, use this one.",
)
NO_STOPS = SHIFT_OR_MESSAGE + ANOTHER_ONE


class TheWordRule(unittest.TestCase):
    def test_our_number_is_a_stop(self):
        for text in STOPS:
            for inbound in (False, True):
                with self.subTest(text, inbound=inbound):
                    self.assertTrue(agent_mod._gate_words_are_a_stop(text, inbound=inbound))
            with self.subTest(text, during="inbound"):
                self.assertIsNotNone(phone.classify_inbound_midcall_withdrawal(text, shared=shared))

    def test_something_else_is_none(self):
        for text in NO_STOPS:
            for inbound in (False, True):
                with self.subTest(text, inbound=inbound):
                    self.assertFalse(agent_mod._gate_words_are_a_stop(text, inbound=inbound))
            with self.subTest(text, during=True):
                self.assertNotEqual(phone.classify_outbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)
                self.assertNotEqual(phone.classify_inbound_midcall_withdrawal(text, shared=shared), phone.MIDCALL_OPT_OUT)


class BesideAWishOfTheirOwn(unittest.TestCase):
    """What the caller wants for themselves makes the order surer, not weaker."""

    OWN = (
        "I want to withdraw", "I want to withdraw my application", "I'd like to withdraw from the process", "I want to drop out", "Please cancel my application",
        "I got a job", "I've already got a job now", "I'm not looking any more", "I'm not interested any more", "I don't want this job",
        "I have accepted another offer", "I'm happy in my current job",
    )

    def test_the_stop_is_sure_during_the_questions(self):
        for own in self.OWN:
            for text in (f"Please stop calling me. {own}.", f"{own}. Please stop calling me.", f"{own}, so don't call me again.",
                         f"Take me off your list, {own}."):
                with self.subTest(text):
                    self.assertEqual(phone.classify_outbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)
                    self.assertEqual(phone.classify_inbound_midcall_withdrawal(text, shared=shared), phone.MIDCALL_OPT_OUT)

    def test_the_wish_alone_is_no_stop(self):
        for text in ("I want to withdraw.", "Cancel my application.", "Customers say stop calling me, I want to cancel my application."):
            with self.subTest(text):
                self.assertNotEqual(phone.classify_outbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)
                self.assertNotEqual(phone.classify_inbound_midcall_withdrawal(text, shared=shared), phone.MIDCALL_OPT_OUT)


class ThroughTheGate(wiring.TestIdentityJudgeThroughTheGate):
    async def _stopped(self, text, intent, *, inbound):
        if inbound:
            case = gate_case.InboundGate()
            await case.gate([text, ""], judge={text: intent} if intent else None, verdicts=["unclear"] * 3)
            return "candidate.opt_out" in case.client.names()
        h = wiring._GateHarness(replies=[text, "", ""], verdicts=[])
        await self._gate(h, wiring._Judge(intent, intent), classify_gate_reply=shared)
        return "candidate.opt_out" in h.events

    async def test_a_stop_with_the_judge_right_wrong_and_away(self):
        for text in STOPS:
            for intent in ("opt_out", "question", None):
                for inbound in (False, True):
                    with self.subTest(text, intent=intent, inbound=inbound):
                        self.assertTrue(await self._stopped(text, intent, inbound=inbound))

    async def test_something_else_with_the_judge_right_and_away(self):
        for text in NO_STOPS:
            for intent in ("question", "unclear", None):
                for inbound in (False, True):
                    with self.subTest(text, intent=intent, inbound=inbound):
                        self.assertFalse(await self._stopped(text, intent, inbound=inbound))


# The base class is here for its `_gate`; its own tests run in their own module.
for _name in [n for n in dir(wiring.TestIdentityJudgeThroughTheGate) if n.startswith("test_")]:
    setattr(ThroughTheGate, _name, None)
del _name


if __name__ == "__main__":
    unittest.main()
