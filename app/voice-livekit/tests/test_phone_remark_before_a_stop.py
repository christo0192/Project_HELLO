"""A short remark and then a clear order, on a call we placed.

"I've heard enough, don't call me again" is the order. "The usual answer is no,
don't call me again" may be what a customer says, and is asked about. Also: a
complaint in front of an order does not take it away when they then say
nothing, and "candidate list" is our list. Synthetic people only.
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

REMARKS = (
    "I've heard enough", "The answer is no", "Too late now", "Listen, I'm busy with my own business", "I have made up my mind",
    "This is going nowhere", "No means no", "I don't trust this", "You are too pushy", "This is not for me", "My decision is final",
    "I'm sorry, it's a no from me", "Honestly, this is too much", "Enough is enough", "I have other plans", "I can't deal with this",
    "It's not worth it", "I'm really upset", "Forget it", "I'm not in the mood", "This is getting on my nerves", "For the last time",
    "Once is enough", "You ring without asking", "You people never listen", "You have called me five times", "What nonsense",
    "I'm not the right person", "Bahut ho gaya", "Mujhe ye pasand nahi", "Main pareshaan ho gaya hoon")
STOPS = ("don't call me again", "stop calling me", "please remove my number", "take my number off your list",
         "mujhe dobara call mat karna")
SURE = tuple(f"{remark}, {stop}." for remark in REMARKS for stop in STOPS) + (
    "I've heard enough so don't call me again.", "I have decided and please stop calling me.",
    "Listen, I'm busy with my own business, stop calling.", "The answer is no, stop calling me, okay?",
    "The answer is no, will you stop calling me?", "The answer is no, remove this number and don't call me again.",
    "The answer is no. Stop calling me. Thank you, bye.", "Stop the calls.", "Please stop the calls.")
#: A customer's words, a habit, a feeling about the work, another number, role
#: or list, a time, a question, a wish to go on, or something behind the order.
NOT_SURE = (
    "The usual answer is no, don't call me again.", "Most of them say it's too late, stop calling me.",
    "The first line is always no, don't call me again.", "The answer is no nine times out of ten, don't call me again.",
    "Customer is upset, don't call me again.", "He was rude, don't call me again.", "Objection number one, don't call me again.",
    "I picked up and heard it, don't call me again.", "In sales you hear no, don't call me again.", "I don't take no, don't call me again.",
    "The answer is no, don't call me again. I hear that every day.", "The answer is no, don't call me again, then I hang up.",
    "The hardest part is this, don't call me again.", "Rejection is part of it, don't call me again.", "I'm not upset by it, don't call me again.",
    "The answer is no, remove my number. Okay sir. Done.", "Bhai, remove my number. Okay sir. Done.", "Leave it, don't call me again.",
    "I stay calm, don't call me again.", "I handle that well, don't call me again.", "It's too much, stop calling me, and I say sorry.",
    "I'm in a meeting, don't call me now.", "I'm driving, don't call me.", "I'm busy, don't call me.", "I can't talk, don't call me.", "I'm not free, don't call me.", "Now is fine, don't call me later.",
    "I have a new number, don't call me on this one.", "I do not want the night slot, take my name off that list.",
    "What is this about? Don't call me again.", "Let's continue, don't call me again.", "I'm interested, but don't call me again.",
    "He was rude, will you stop calling me?", "The answer is no, remove this number and call the next one.",
    "Log gussa hote hain, mujhe call mat karo.", "Ek customer tha, mujhe dobara call mat karna.",
    "Abhi office mein hoon, mujhe call mat karo.", "Bahut gussa, mujhe call mat karo.")
#: What stands in front is a complaint or a remark: the order is still theirs.
THE_ORDER_STANDS = (
    "You ring without asking, don't call me again.", "For the last time, I am at work, stop calling me.",
    "Once is enough, I am at work, don't call me again.", "That's the usual line, I am at work, don't call me again.")
#: Here the same words speak about the order itself and limit it or take it back.
IT_DOES_NOT = (
    "Don't call me again. It is the third time so I close it.",
    "Don't call me without texting first.", "Don't call me in future without asking.", "Don't call me again. That's the usual reply.",
    "Baar baar call mat karo, ek baar bahut hai.")
OUR_LISTS = ("candidate", "recruitment", "job", "company", "call wali", "interview")


class TheWords(unittest.TestCase):
    def test_a_short_remark_leaves_the_order_sure(self):
        for text in SURE:
            with self.subTest(text):
                self.assertEqual(ours(text), phone.MIDCALL_OPT_OUT)

    def test_more_than_a_remark_is_asked_about(self):
        for text in NOT_SURE:
            with self.subTest(text):
                self.assertNotEqual(ours(text), phone.MIDCALL_OPT_OUT)

    def test_a_question_whether_it_stops_then_is_no_order(self):
        self.assertEqual(ours("Will you stop calling me after this?"), phone.MIDCALL_UNSURE)
        self.assertEqual(ours("Will you stop calling me?"), phone.MIDCALL_OPT_OUT)
        self.assertEqual(ours("Will you stop calling me after this? Don't call me again."), phone.MIDCALL_OPT_OUT)

    def test_a_complaint_in_front_does_not_take_the_order_away(self):
        for way, read in READERS.items():
            for text in THE_ORDER_STANDS:
                with self.subTest(way=way, text=text):
                    self.assertTrue(read(text) == phone.MIDCALL_OPT_OUT or phone.unsure_holds_an_order(text, read))
            for text in IT_DOES_NOT:
                with self.subTest(way=way, text=text):
                    self.assertNotEqual(read(text), phone.MIDCALL_OPT_OUT)
                    self.assertFalse(phone.unsure_holds_an_order(text, read))

    def test_our_list_by_any_of_its_names(self):
        read = READERS["inbound"]
        for name in OUR_LISTS:
            for text in (f"Mera naam {name} list se hata do.", f"Mera number {name} list se nikal dijiye."):
                with self.subTest(text):
                    self.assertIsNotNone(read(text))
                    self.assertTrue(read(text) == phone.MIDCALL_OPT_OUT or phone.unsure_holds_an_order(text, read))
        for name in ("evening shift", "tech", "sales"):
            with self.subTest(name):
                self.assertFalse(phone.unsure_holds_an_order(f"Mera naam {name} list se hata do.", read))

    def test_a_long_turn_is_read_at_once(self):
        for piece in ("the answer is no, ", "stop calling me, ", "enough so stop calling me and ", "mera naam job list se ",
                      "don't call me without ", "will you stop calling "):
            for way, read in READERS.items():
                with self.subTest(piece=piece, way=way):
                    said = (piece * 300)[:2000]
                    began = time.process_time()
                    read(said)
                    phone.unsure_holds_an_order(said, read)
                    self.assertLess(time.process_time() - began, 3.0)


class OnACallWeMade(mid._OrchestratorCase):
    call = outbound_case.TestUnsureOnACallWeMade.call
    says, silent, logged = inbound_case.Unsure.says, inbound_case.Unsure.silent, inbound_case.Unsure.logged

    async def test_a_remark_and_an_order_end_the_call(self):
        for text in ("I've heard enough, don't call me again.", "The answer is no, stop calling me.",
                     "Too late now, take my number off your list.", "Listen, I'm busy with my own business, stop calling."):
            with self.subTest(text):
                c = await self.call()
                await self.says(c, text, BYE)
                await self._deliver_and_finish(c)
                self._assert_opted_out(c)

    async def test_what_may_be_a_customers_line_is_asked_about(self):
        c = await self.call()
        await self.says(c, "The usual answer is no, don't call me again.", ASK)
        self.assertNotIn("candidate.opt_out", c.client.event_types)


if __name__ == "__main__":
    unittest.main()
