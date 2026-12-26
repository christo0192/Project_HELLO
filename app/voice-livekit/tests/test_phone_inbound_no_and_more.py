"""M065: a "no" to "Am I speaking to Priya?" with more words behind it.

Three kinds, each through the real gate with every judge there can be: the rest
speaks of the candidate as another person or names a place (a stranger, whose
recording goes), the rest only says "not now" (asked once more), and the rest
takes the "no" back (the candidate, whose recording stays).
"""

from __future__ import annotations

import unittest

from tests import test_phone_inbound_identity as identity
from tests.test_phone_inbound_identity import (
    CONFIRMED, LATER, OTHER, SELF, UNCLEAR, UNSURE, WRONG)

import phone_inbound as inbound

NAMES = ("Priya", "Sharma")

NOT_HER = (
    "No, he's in the canteen.", "No, she's in a meeting.", "No, he is driving.", "No, she went out.",
    "No, he has gone to the market.", "No, she left for work.", "No, he'll be back later.", "No, she will be home at six.",
    "No, he is busy right now, call him later.", "No, sorry, she has just stepped out.", "Nope, she's taking a shower.",
    "No no, he went to buy milk.", "No, Priya went out.", "No, Priya is in a meeting.", "No, they are travelling this week.",
    "No, she doesn't use this phone.", "No she is at the gym", "No, he will call you back.",
    "Nahi, woh bahar gayi hain.", "Nahi, woh so rahi hai.", "Nahi, wo office gaye hain.", "Nahi ji, woh kaam pe gaya hai.",
    "Nahi, woh abhi meeting mein hai.", "Nahi, Priya bahar gayi hai.", "Nahi woh shaam ko aayegi.",
    "\u0928\u0939\u0940\u0902, वो बाहर गई हैं।", "नहीं, वह सो रही है।", "नहीं, वो ऑफिस गए हैं।", "नहीं वो मीटिंग में हैं",
    "No, this is the reception.", "No, this is the office.", "No, you've reached the front desk.", "No, this is a shop.",
    "No, he left the company.", "No, she's on another call.", "No, call her later.", "No, her phone is charging here, she went down.",
    "No, this is the security desk.", "Nahi, woh chhutti pe hai.",
    "No, this is Apollo clinic.", "No, this is a restaurant.", "No, this is customer care.", "No, reception.",
    "No, you have reached Sunrise Traders.", "Nahi, yeh dukaan hai.", "Nahi, yeh office hai.", "नहीं, यह दुकान है।",
)
NOT_NOW = (
    "No, not now.", "No bhai, not now.", "No sister, I'm driving.", "Nahi bhaiya, abhi nahi.", "No, not right now.",
    "No, I'm busy.", "No sir, I am in a meeting.", "No, call me later.", "No, later.", "Nahi, baad mein.",
    "No boss, busy.", "No, this is not a good time", "No, abhi busy hoon.", "नहीं, अभी नहीं।", "No, can't talk now.",
    "No, this is a bad time.", "No, not a good moment.", "No madam, call me in the evening.", "No, I'm at work.",
    "No, my battery is low, call later.", "No, some other day.", "Nahi didi, main gaadi chala rahi hoon.", "No, I'm in the middle of something.",
)
#: About the moment or the line: nothing about who they are.
SAYS_NOT_WHO = (
    "No, it's too loud here.", "No, this is urgent.", "No, it's okay.", "No, he called me.",
    "No, she called me yesterday from your team.", "No, this is my office number.", "No, it's very noisy here.",
    "No, this is the first time I hear this.", "No, someone from your team told me she would call.",
    "Nahi, woh call aaya tha.", "Nahi, woh ghar ka kaam chal raha hai.", "No, it's lunch time.", "No, it's a different company.",
    "No, they're making too much noise.", "No, you've reached Priya.", "No, you've reached the right person.",
    "No, Priya is correct.", "No, who is he?", "No, this is not the office.", "No, he asked me to call.", "No, this is not a good time.",
)
HERSELF = (
    "No no, it's me, tell me.", "No, no, I am Priya.", "No no, speaking.", "No no, this is she.", "No no, it's me.",
    "Nahi nahi, main hi bol rahi hoon.", "Nahi nahi, main hi hoon, boliye.", "No sorry, yes, speaking.",
    "No no, that's me, go ahead.", "No, sorry, yes, this is Priya.", "No no no, it's me.", "No no, yes, tell me.", "No no it's me",
    "Nahi nahi, main hi bol raha hoon ji.", "No no, Priya speaking, tell me.",
)
NOT_HERSELF = (
    "No no, it's me, Vikram.", "No, it's me, her mother.", "No, it's not me.", "No, it's me Rahul.", "No, it's me.",
    "Nahi nahi, main hi bol rahi hoon, uski mummy.", "No no, it's me, the reception.", "No no, speaking, this is her office.",
    "No no, it's not me.", "No no, main uski behen bol rahi hoon.", "Nahi nahi, main hi bol raha hoon, Vikram.",
    "No no, that's me, her husband.", "No no.", "No, no, no.", "No yes.", "No no, tell me.",
    "No no, it's me and she is out.", "No no, yes, wrong number.", "No no, this is he, the office.",
)


class ANoWithMore(unittest.IsolatedAsyncioTestCase):
    end = identity.ClosedQuestion.end

    async def test_the_candidate_as_another_person_or_a_place_is_somebody_else(self):
        for reply in NOT_HER:
            with self.subTest(reply=reply, reads="words"):
                self.assertTrue(inbound.says_somebody_else(reply, NAMES))
                self.assertEqual(inbound.read_identity_reply(reply, NAMES), inbound.IDENTITY_NO)
            for judge in ({reply: WRONG}, {reply: LATER}, {reply: UNSURE}, None):
                with self.subTest(reply=reply, judge=judge):
                    self.assertEqual(await self.end(reply, judge), OTHER)
            with self.subTest(reply=reply, judge="confirmed"):
                self.assertIn(await self.end(reply, {reply: CONFIRMED}), (UNCLEAR, identity.BUSY))  # "Apollo": a name, not asked again

    async def test_not_now_names_nobody_else(self):
        for reply in NOT_NOW:
            with self.subTest(reply=reply, reads="words"):
                self.assertFalse(inbound.says_somebody_else(reply, NAMES))
            for judge in ({reply: WRONG}, {reply: LATER}, {reply: UNSURE}, None):
                with self.subTest(reply=reply, judge=judge):
                    self.assertEqual(await self.end(reply, judge), UNCLEAR)

    async def test_the_moment_the_line_and_our_own_call_say_not_who_they_are(self):
        for reply in SAYS_NOT_WHO:
            with self.subTest(reply=reply):
                self.assertFalse(inbound.says_somebody_else(reply, NAMES))
                self.assertEqual(inbound.read_identity_reply(reply, NAMES), inbound.IDENTITY_UNCLEAR)
                self.assertEqual(await self.end(reply, None), UNCLEAR)

    async def test_a_bare_no_stays_a_no(self):
        for reply in ("No.", "No, no.", "Nahi.", "No sir.", "No thanks."):
            for judge in ({reply: WRONG}, None):
                self.assertEqual(await self.end(reply, judge), OTHER, reply)
            self.assertFalse(inbound.says_somebody_else(reply, NAMES))

    async def test_a_no_taken_back_is_the_candidate(self):
        for reply in HERSELF:
            with self.subTest(reply=reply, reads="words"):
                self.assertFalse(inbound.says_somebody_else(reply, NAMES))
                self.assertEqual(inbound.read_identity_reply(reply, NAMES), inbound.IDENTITY_YES)
            for judge, end in (({reply: CONFIRMED}, SELF), (None, SELF), (
                    {reply: WRONG}, SELF if inbound.says_i_am_them(reply, NAMES) else UNCLEAR)):  # "I am Priya" settles it
                with self.subTest(reply=reply, judge=judge):
                    self.assertEqual(await self.end(reply, judge), end)
        for reply in NOT_HERSELF:
            with self.subTest(reply=reply):
                self.assertNotEqual(inbound.read_identity_reply(reply, NAMES), inbound.IDENTITY_YES)
                self.assertNotEqual(await self.end(reply, None), SELF)


if __name__ == "__main__":
    unittest.main()
