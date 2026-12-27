"""M065: "I thought it was the wrong number, sorry, yes, go ahead." is a yes.

Asked once more at most; a caller who said yes twice never gets the goodbye.
"""

from __future__ import annotations

import unittest

from tests import test_phone_inbound_gate as gate_case
from tests.test_phone_inbound_gate import DEFER

import gate_judge
import phone_inbound as inbound

NAMES = ("Priya", "Sharma")
BACK = (
    "I thought this was a wrong number, stop it Rohan, sorry, yes go ahead.", "I thought it was the wrong number, sorry, yes, go ahead.",
    "Oh, I thought wrong number, yes, speaking.", "Wrong number. Oh wait, sorry, yes, that's me.", "Sounded like a wrong call. Sorry, yes.",
    "Wrong number, no no, sorry, yes, tell me.", "I thought it's a wrong number. Yes, Priya speaking.",
    "Mujhe laga wrong number hai, sorry, haan boliye.", "Galat number samjha, sorry, haan ji.", "मुझे लगा गलत नंबर है, सॉरी, हाँ बोलिए।",
)
NOT_BACK = (
    "Yes, wrong number.", "Wrong number, sorry.", "Sorry, wrong number, yes.", "Yes, I think it's the wrong number.", "I thought so, wrong number.",
    "I thought it was the wrong number, and yes, it is the wrong number.", "I thought it was a wrong number. Yes, this is Rohan.",
    "I thought it was a wrong number, yes, I'm her brother.", "I thought it was the wrong number. Yes, she's out.",
    "I thought it was a wrong number. Who is this?", "Wrong number, wait, no.", "I thought wrong number, yes, this is not Priya.",
    "Is this a wrong number?", "Not a wrong number, is it?",
)
JUDGES = (None, gate_judge.INTENT_WRONG_PERSON, gate_judge.INTENT_UNCLEAR, gate_judge.INTENT_NOT_NOW_BUSY,
          gate_judge.INTENT_QUESTION, gate_judge.INTENT_IDENTITY_CONFIRMED)


class TakenBack(unittest.IsolatedAsyncioTestCase):
    async def run_call(self, *replies, judge):
        case, phases = gate_case.InboundGate(), {}
        judged = None if judge is None else dict.fromkeys(replies, judge)
        result = await case.gate(["I got a missed call.", *replies, "Yes.", "Yes."], judge=judged,
                                 verdicts=["unclear"] * 3 + ["human_affirmative"] * 3, phase_out=phases)
        return case, result, phases

    def test_the_reading(self):
        for text in BACK:
            self.assertTrue(inbound.takes_the_wrong_number_back(text, NAMES), text)
        for text in NOT_BACK:
            self.assertFalse(inbound.takes_the_wrong_number_back(text, NAMES), text)

    async def test_two_yeses_are_never_a_goodbye(self):
        for text in BACK:
            for second in (text, "Yes, go ahead."):
                for judge in JUDGES:
                    with self.subTest(first=text, second=second, judge=judge):
                        case, _, phases = await self.run_call(text, second, judge=judge)
                        self.assertFalse(case.client.kw(DEFER))
                        self.assertNotIn("not_the_candidate", phases)
                        self.assertIn(gate_case.CONSENT, case.h.spoken)

    async def test_what_speaks_for_them_is_asked_once_more_and_kept(self):
        for text in ("Wrong number, just kidding.", "Wrong number, arre nahi, main hi hoon.", "Wrong number. No wait.", "Wrong number, that's me.",
                     "Wrong number, I'm Priya.", "Wrong number, no no, it's me only."):
            with self.subTest(text=text):
                case, _, phases = await self.run_call(text, "Yes, go ahead.", judge=None)
                self.assertNotIn("not_the_candidate", phases)
                self.assertIn(gate_case.CONSENT, case.h.spoken)
                case, _, phases = await self.run_call(text, "Hmm.", judge=None)
                self.assertNotIn("not_the_candidate", phases)
        for text in ("Wrong number.", "Wrong number, sorry.", "Wrong number, this is Rohan.", "Wrong number, don't wait for me."):
            with self.subTest(text=text):
                _, _, phases = await self.run_call(text, "Hmm.", judge=None)
                self.assertIn("not_the_candidate", phases)

    async def test_a_denied_wrong_number_is_nothing(self):
        """Asked twice, they say it is NOT the wrong number and who they are."""
        for text in ("No no, this isn't a wrong number. I'm Priya.", "It is not the wrong number, my name is Priya.",
                     "You have not got the wrong number, this is Priya.", "Arre galat number nahi hai, main Priya bol rahi hoon.",
                     "नहीं, रॉन्ग नंबर नहीं है, मैं प्रिया बोल रही हूँ।"):
            for first in ("Hmm, what?", text):
                with self.subTest(first=first, second=text):
                    case, _, phases = await self.run_call(first, text, judge=gate_judge.INTENT_IDENTITY_CONFIRMED)
                    self.assertFalse(case.client.kw(DEFER))
                    self.assertNotIn("not_the_candidate", phases)
                    self.assertIn(gate_case.CONSENT, case.h.spoken)
        # At the first question already, and for a thought or a question as well.
        for text in ("I'm Priya. I thought this was a wrong number.", "I had assumed it was a wrong call. I'm Priya.", "I'm Priya, is this a wrong number?",
                     "No, it isn't a wrong number, I am Priya.", "Mujhe laga wrong number hai. Main Priya bol rahi hoon.", "I'm Priya, not a wrong number.", "I was thinking it's a wrong number. I'm Priya."):
            with self.subTest(first=text):
                case, _, phases = await self.run_call(text, judge=gate_judge.INTENT_IDENTITY_CONFIRMED)
                self.assertEqual(sum("Priya" in line and line.endswith("?") for line in case.h.spoken), 1, case.h.spoken)
                self.assertNotIn("not_the_candidate", phases)
                self.assertIn(gate_case.CONSENT, case.h.spoken)
        for text in ("I'm Priya, you have the wrong number.", "I'm Priya. I think you've got the wrong number.",
                     "I'm Priya, I thought it was a wrong number and it is a wrong number."):
            self.assertFalse(inbound.says_i_am_them(text, NAMES), text)
        for text in ("Not a wrong number, is it?", "Isn't it a wrong number?", "It's not a wrong number.", "Wrong number, this isn't Priya."):
            self.assertEqual(inbound.without_a_denied_wrong_number(text), text)

    async def test_a_wrong_number_that_stays_one(self):
        for text in ("Yes, wrong number.", "I thought it was a wrong number. Yes, this is Rohan.", "I thought it was the wrong number. Yes, she's out."):
            for judge in (None, gate_judge.INTENT_WRONG_PERSON, gate_judge.INTENT_UNCLEAR):
                with self.subTest(text=text, judge=judge):
                    case, _, _ = await self.run_call(text, text, judge=judge)
                    self.assertNotIn(gate_case.CONSENT, case.h.spoken)


if __name__ == "__main__":
    unittest.main()
