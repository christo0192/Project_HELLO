"""Plain ways to say "no more calls" on a call we placed, during the questions.

"Please don't ring this mobile", "no further calls" and "scrap my application
and don't ring me" got no reaction at all, while a call they made to us heard
them. A customer's words, a time, a form of address and their own work still
get none. Synthetic people only.
"""

from __future__ import annotations

import time
import unittest

from tests import test_phone_inbound_unsure_stop as inbound_case
from tests import test_phone_midcall_opt_out as mid
from tests import test_phone_outbound_unsure_stop as outbound_case

agent_mod, phone = mid.agent_mod, mid.phone
ASK, BYE = inbound_case.ASK, inbound_case.BYE
read = agent_mod._midcall_withdrawal_reader(inbound=False)

SURE = (
    "Okay but please don't ring this mobile.", "Never call me.", "Never ring me.", "Don't phone me.", "Don't ring me.",
    "No further calls please.", "No more calls please.",
    "Stop calling me now!",
    "Don't call me at all.", "Don't message or call me.", "Stop bothering me.",
    "Scrap my application and don't ring me.", "Cancel my application and never call me.", "Mujhe ring mat karo.")
ASKED = (
    "I don't want any more calls.", "Mera application cancel karo aur phone mat karna.",
    "Stop the calls.", "Don't call here.",
    "No further calls, thank you.", "No more calls.", "I want no more calls.", "No calls, no messages.", "No messages and no calls.", "Stop all calls.",
    "Just stop calling, okay?", "Yes this is my number but don't call it.",
    "Leave me in peace.", "Leave me alone.", "You have the right number, but don't ring it.", "Kindly refrain from calling me.",
    "Please avoid calling me.", "I'd rather not be called again.", "I don't want to be contacted by your company.",
    "Stop calling my number.", "Stop calling the wrong number.", "Take my name off and don't ring.", "Stop calling me now, I am driving.",
    "I already told you to delete my number.", "No calls please, email me the details.")
NOTHING = (
    "Recruiters never call me.", "They never ring me back.", "I get no calls these days.", "We had no further calls that day.",
    "I want a role with no more calls.", "No calls, only field work.", "I don't want any more calls in my job.",
    "I don't ring the same lead twice.", "Never phone a lead twice, that is my rule.", "He said leave me in peace.",
    "The parent goes, leave me alone.", "Some say leave me alone and cut.", "Leave me a message.", "Don't scrap my application.",
    "Don't ring me now, ring me at six.", "Don't ring me tomorrow.", "No messages, just call me.", "No need to call me again, I will join.",
    "Why don't you ring me again?", "If I say no will you never call me?", "I had to stop phoning them.", "I want to stop phoning people.",
    "I avoid calling at lunch.", "Never call me sir.", "Never call me by my first name.", "Don't call me sir.",
    "Don't call me madam, I am Asha.", "Don't call me, I am driving.", "I'm driving, please don't ring.", "Don't call me, call me later.",
    "No need to call me again, we can finish now.", "Do you people stop calling if I say no?", "That is my old number, don't call it.",
    "Non-stop calling, about a hundred a day.", "It's not like I want you to stop calling me.", "Log bolte hain mujhe phone mat karo.",
    "Mujhe call mat karo. Main samajh jata hoon.", "Koi call nahi aaya.")


class TheWords(unittest.TestCase):
    def test_the_plain_order_is_sure_in_other_words_too(self):
        for text in SURE:
            with self.subTest(text):
                self.assertEqual(read(text), phone.MIDCALL_OPT_OUT)

    def test_what_only_the_other_reader_heard_is_asked_about(self):
        for text in ASKED:
            with self.subTest(text):
                self.assertEqual(read(text), phone.MIDCALL_UNSURE)

    def test_a_story_a_time_or_their_own_work_is_nothing(self):
        for text in NOTHING:
            with self.subTest(text):
                self.assertIsNone(read(text))

    def test_another_number_is_no_sure_order(self):
        for text in ("Don't ring my old number.", "Don't ring this number, ring the other one."):
            with self.subTest(text):
                self.assertNotEqual(read(text), phone.MIDCALL_OPT_OUT)

    def test_taking_the_application_back_alone_is_that(self):
        for text in ("Please withdraw my application.", "I want to withdraw my application."):
            with self.subTest(text):
                self.assertEqual(read(text), phone.MIDCALL_WITHDRAW_EXPLICIT)

    def test_a_long_turn_is_read_at_once(self):
        for piece in ("no calls and no messages ", "don't ring this mobile, ", "scrap my application and ", "leave me alone ",
                      "i don't want any more calls ", "never call me "):
            with self.subTest(piece):
                began = time.process_time()
                read((piece * 300)[:2000])
                read((piece * 300)[:590])
                self.assertLess(time.process_time() - began, 3.0)


class OnACallWeMade(mid._OrchestratorCase):
    call = outbound_case.TestUnsureOnACallWeMade.call
    says, silent, logged = inbound_case.Unsure.says, inbound_case.Unsure.silent, inbound_case.Unsure.logged

    async def test_the_order_ends_the_call(self):
        for text in ("Okay but please don't ring this mobile.", "No further calls please.", "Scrap my application and don't ring me."):
            with self.subTest(text):
                c = await self.call()
                await self.says(c, text, BYE)
                await self._deliver_and_finish(c)
                self._assert_opted_out(c)

    async def test_a_withdrawal_stays_one_beside_a_bare_order(self):
        self.assertEqual(read("Withdraw my application, no more calls."), phone.MIDCALL_WITHDRAW_EXPLICIT)

    async def test_leave_me_in_peace_is_asked_about(self):
        c = await self.call()
        await self.says(c, "Leave me in peace.", ASK)
        self.assertNotIn("candidate.opt_out", c.client.event_types)


if __name__ == "__main__":
    unittest.main()
