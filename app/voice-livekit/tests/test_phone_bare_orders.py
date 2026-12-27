"""An order about calls that nothing ties to us, or that may hold only now.

We ask these people how many calls they make and what they do when a customer
says no. "No calls" and "just stop calling" are answers to that, and "I'm
eating, don't ring me" is about this hour. None of them ends a call by itself
or through silence; they get the check question. Synthetic people only.
"""

from __future__ import annotations

import time
import unittest

from tests import test_phone_inbound_unsure_stop as inbound_case
from tests import test_phone_midcall_opt_out as mid
from tests import test_phone_outbound_unsure_stop as outbound_case
from tests import test_phone_plain_stop_is_sure as plain_case

agent_mod, phone = mid.agent_mod, mid.phone
ASK, BYE = inbound_case.ASK, inbound_case.BYE
READERS = plain_case.READERS
ours = READERS["outbound"]

BARE = (
    "No calls.", "No calls at all.", "Just stop calling.", "Don't call.", "No more calls.", "Stop calling.", "Stop all calls.",
    "Okay, no calls.", "No further calls.")
#: On a call they made the plain stop stays what it is: "I", a refusal in
#: front, or "the" and "here" make it more than an answer.
SURE_ON_THEIR_CALL = (
    "I don't want any calls.", "I don't want to receive calls.", "No, don't call.", "No thanks, no more calls.", "Stop the calls.",
    "Don't call here.")
#: How they work, and their own doing: nothing in the order names us or them.
THEIR_OWN_DOING = (
    "It's a clear no, so I note it and don't call again.", "I don't force anyone, I move on and don't call again.",
    "They are not interested, I close the lead and never call again.", "It's their choice, I leave it and don't call again.",
    "I'm fine with it, I mark it and never call again.")
BESIDE_THEIR_WORK = (
    "I'm not pushy with anyone, stop calling.", "I don't argue, don't call.", "I can't force it, just stop calling.",
    "I have made up my mind to be polite, stop calling.", "It's not worth it, stop calling.")
FOR_NOW = (
    "I'm eating, don't ring me.", "I am praying, don't phone me.", "My child is crying, don't ring me.",
    "I'm at the doctor, please don't ring me.", "Somebody is at the door, don't ring me.", "I'm on a train, don't ring me.",
    "Don't ring me, I'm with the doctor.", "I'm praying don't ring me",
    "Yes this is my number but don't call it.")
#: Asked about; what a customer says of the wares, and what the caller may too.
WARES = (
    "I don't need insurance, don't call me again.", "I don't need a loan, stop calling me.", "I'm not buying anything, stop calling me.",
    "I do not want your policy, don't call me again.", "I can't afford it, don't call me again.",
    "I'm not interested in this course, stop calling me.")
ANOTHER_WAY = (
    "Message me, no calls please.", "WhatsApp is fine, no calls please.", "No calls please, WhatsApp me.",
    "No more calls, I want field work.", "I want no more calls, I prefer field sales.")
#: Asked about before this rule as well, and silence was a stop: it stays one.
SILENCE_STAYS_A_STOP = (
    "Don't call me now, I'm not interested.", "Not now, not later, please don't call me.",
    "My son has gone abroad, don't call this number.", "Main Priya nahi hoon, call mat karo.", "I don't want calls from you.",
    "I would like to be on the do not call list.", "Never call me again. I do my work anyway.")
SURE = (
    "Don't call me.", "Don't ring me.", "Please don't phone me.", "Don't call again.", "No calls please.", "No more calls please.",
    "Stop calling please.", "I'm not interested and don't call again.", "Stop your calls.", "Never call me.",
    "I'm eating, don't ring me again.", "I have other plans, don't call me again.", "I've heard enough, stop calling me.",
    "Don't message me and don't call me.", "Scrap my application and don't ring me.", "Okay but please don't ring this mobile.",
    "I got a job, don't call me.")


class TheWords(unittest.TestCase):
    def test_a_bare_order_is_asked_about_in_both_directions(self):
        for way, read in READERS.items():
            for text in BARE:
                with self.subTest(way=way, text=text):
                    self.assertEqual(read(text), phone.MIDCALL_UNSURE)
                    self.assertFalse(phone.unsure_holds_an_order(text, read))

    def test_the_plain_stop_on_their_call_stays_sure(self):
        for text in SURE_ON_THEIR_CALL:
            with self.subTest(text):
                self.assertEqual(READERS["inbound"](text), phone.MIDCALL_OPT_OUT)
                self.assertFalse(phone.unsure_holds_an_order(text, ours))

    def test_their_own_doing_is_no_stop(self):
        for text in THEIR_OWN_DOING:
            with self.subTest(text):
                self.assertNotEqual(ours(text), phone.MIDCALL_OPT_OUT)
                self.assertFalse(phone.unsure_holds_an_order(text, ours))

    def test_before_the_questions_nothing_changes(self):
        for text in ("Stop calling.", "Don't call.", "No more calls."):
            with self.subTest(text):
                self.assertEqual(plain_case.GATES["inbound"](text), phone.CLASSIFY_OPT_OUT)

    def test_beside_their_work_or_a_reason_for_now_silence_is_no_stop(self):
        for text in BESIDE_THEIR_WORK + FOR_NOW:
            with self.subTest(text):
                self.assertEqual(ours(text), phone.MIDCALL_UNSURE)
                self.assertFalse(phone.unsure_holds_an_order(text, ours))

    def test_an_order_beside_wares_is_asked_about(self):
        for text in WARES:
            with self.subTest(text):
                self.assertEqual(ours(text), phone.MIDCALL_UNSURE)

    def test_another_way_or_other_work_is_no_stop_through_silence(self):
        for text in ANOTHER_WAY:
            with self.subTest(text):
                self.assertFalse(phone.unsure_holds_an_order(text, ours))
                self.assertNotEqual(ours(text), phone.MIDCALL_OPT_OUT)

    def test_silence_that_was_a_stop_stays_one(self):
        for text in SILENCE_STAYS_A_STOP:
            with self.subTest(text):
                self.assertTrue(ours(text) == phone.MIDCALL_OPT_OUT or phone.unsure_holds_an_order(text, ours))

    def test_silence_on_a_call_they_made_stays_what_it_was(self):
        read = READERS["inbound"]
        for text in ("This is my number now, not hers, stop calling.", "There is no Priya here, don't call.",
                     "Don't call me tomorrow also, stop calling.", "The number is right but don't call.",
                     "No more messages, no more calls.", "WhatsApp is fine, no calls please."):
            with self.subTest(text):
                self.assertEqual(read(text), phone.MIDCALL_UNSURE)
                self.assertTrue(phone.unsure_holds_an_order(text, read))

    def test_silence_is_no_stop_where_only_the_newer_rules_hear_one(self):
        """It may be said to a child, or to somebody beside them."""
        for text in ("Stop disturbing me, go and play, don't ring this mobile.", "Stop calling and send me a message.",
                     "Don't call me, I'm on the DND list.", "I don't want any more calls."):
            with self.subTest(text):
                self.assertFalse(phone.unsure_holds_an_order(text, ours))

    def test_what_is_tied_to_us_stays_sure(self):
        for text in SURE:
            with self.subTest(text):
                self.assertEqual(ours(text), phone.MIDCALL_OPT_OUT)

    def test_a_long_turn_is_read_at_once(self):
        for piece in ("no calls ", "no messages and no calls ", "don't call or ring or phone ", "stop calling me and ",
                      "i don't need insurance ", "remove take delete ", "mujhe aap ab please ", "i want to do "):
            for way, read in READERS.items():
                with self.subTest(piece=piece, way=way):
                    said = (piece * 300)[:2000]
                    began = time.process_time()
                    read(said)
                    read(said[:590])
                    phone.unsure_holds_an_order(said, read)
                    self.assertLess(time.process_time() - began, 3.0)


class OnACallWeMade(mid._OrchestratorCase):
    call = outbound_case.TestUnsureOnACallWeMade.call
    says, silent, logged = inbound_case.Unsure.says, inbound_case.Unsure.silent, inbound_case.Unsure.logged

    async def test_silence_after_a_bare_order_is_no_stop(self):
        for text in ("No calls.", "Just stop calling."):
            with self.subTest(text):
                c = await self.call()
                await self.says(c, text, ASK)
                await self.silent(c)
                self.assertNotIn("candidate.opt_out", c.client.event_types)

    async def test_hanging_up_on_the_question_is_a_stop(self):
        for text in ("Stop calling.", "No calls."):
            with self.subTest(text):
                c = await self.call()
                await self.says(c, text, ASK)
                await self._hang_up(c)
                self.assertIn("candidate.opt_out", c.client.event_types)


class OnACallTheyMade(OnACallWeMade):
    call = inbound_case.Unsure.call


class OnlyOnACallWeMade(OnACallWeMade):
    async def test_silence_after_a_reason_for_now_is_no_stop(self):
        for text in ("I'm eating, don't ring me.", "I can't force it, just stop calling."):
            with self.subTest(text):
                c = await self.call()
                await self.says(c, text, ASK)
                await self.silent(c)
                self.assertNotIn("candidate.opt_out", c.client.event_types)


if __name__ == "__main__":
    unittest.main()
