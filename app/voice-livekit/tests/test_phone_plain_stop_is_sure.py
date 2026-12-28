"""A plain order to stop is SURE, whatever polite or own wish stands beside it.

"I request you to stop calling me" and "This wastes my time, don't call me
again" end the call as the stop they are, on a call we made and on one they
made. An order that still gets the check question stands when they then say
nothing. Synthetic people only.
"""

from __future__ import annotations

import functools
import time
import unittest
from unittest.mock import patch

from tests import test_phone_inbound_unsure_stop as inbound_case
from tests import test_phone_midcall_opt_out as mid
from tests import test_phone_outbound_unsure_stop as outbound_case

import phone_inbound  # noqa: E402

agent_mod, phone = mid.agent_mod, mid.phone
ASK, BYE = inbound_case.ASK, inbound_case.BYE
GATE = agent_mod.classify_answer_text
READERS = {
    "outbound": phone.classify_outbound_midcall_withdrawal,
    "inbound": functools.partial(phone.classify_inbound_midcall_withdrawal, shared=GATE),
}
GATES = {"outbound": GATE, "inbound": phone_inbound.inbound_reader(GATE)}

POLITE = (
    "I'm asking you politely, stop calling me.", "I request you not to call me again.",
    "I'd like you to take me off your list.", "I'm begging you, please stop calling me.",
    "I'm telling you for the last time, don't call me.", "I want you guys to stop calling me.",
    "I need you to delete my number.", "I'd be grateful if you didn't call me again.",
    "I would really appreciate it if you would stop calling me.", "It would be great if you removed my number.",
    "I insist that you stop calling me.", "Aapse request hai, mujhe dobara call mat karna.",
    "Main keh raha hoon, mujhe call mat karo.", "Meri request hai ki mera number hata do.",
)
BESIDE = (
    "Let's end this here, don't call me again.", "Let us stop, please remove my number.",
    "Please end the call and don't call me again.", "Stop this interview, never call me again.",
    "I don't want to do this interview, don't call me again.", "This interview is a waste of time, don't call me again.",
    "You are wasting my time, stop calling me.", "I don't have time for this, don't call me again.",
    "I'm done with this, remove my number.", "This is taking too long, please don't call me again.",
    "I don't want this interview, I request you to stop calling me.",
    "Mujhe interview nahi dena, dobara call mat karna.", "Mera time waste ho raha hai, mujhe call mat karo.",
)
#: The same openings and wishes with no order to us behind them.
NO_ORDER = (
    "I request you to call me later.", "I would like you to tell me more.", "I need you to repeat the question.",
    "I want you to know I never stop calling leads.", "I'm telling you, I don't stop until they say yes.",
    "I'd appreciate it if you called me tomorrow.", "The customer said I request you to stop calling me.",
    "He told me I would like you to delete my number.", "They say this is a waste of time, stop calling me.",
    "I tell customers don't stop now.", "Let's stop here for today, call me tomorrow.",
    "I'm not asking you to stop calling me.", "I don't want you to delete my number.",
    "I never said I want you to remove my number.",
)
#: Messages, or the number of an old employer: our calls to them may go on.
ANOTHER_MATTER = (
    "Don't message me about the salary again, just call.", "Don't text me again, call instead.",
    "Don't message me any more, please call.", "Delete my old company's number.",
    "Please delete my old company's number from your records.", "Remove my previous employer's number.",
)
#: The check question is asked, and the order in it is theirs.
AN_ORDER_IN_IT = (
    "I am at work and you keep ringing, stop calling me.",
    "I am happy where I am with my family, so stop calling me.",
    "My mother is not well and I am in the hospital with her, please remove my number.",
)
NOT_THEIR_ORDER = (
    outbound_case.STORY, inbound_case.STORY, "The second time I rang, don't call me again.",
    "Don't call my old number, this one is fine.", "Take me off the old role, this one is fine.",
    "Don't text me, phone me.", "Will you delete my number after the call?",
    "She said don't call me again and I marked it.", "My father said don't call me again.",
    "Stop calling me. That is normal in sales.", "I never told you to delete my number.",
)


class TheWords(unittest.TestCase):
    def each(self, texts, readers=READERS):
        for way, read in readers.items():
            for text in texts:
                with self.subTest(way=way, text=text):
                    yield text, read

    def test_a_polite_opening_or_a_wish_beside_it_leaves_the_order_sure(self):
        for text, read in self.each(POLITE + BESIDE):
            self.assertEqual(read(text), phone.MIDCALL_OPT_OUT)
        for text, gate in self.each(POLITE + BESIDE, GATES):
            self.assertEqual(gate(text), phone.CLASSIFY_OPT_OUT)

    def test_the_same_words_without_an_order_are_no_sure_stop(self):
        for text, read in self.each(NO_ORDER):
            self.assertNotEqual(read(text), phone.MIDCALL_OPT_OUT)

    def test_a_denial_of_the_order_is_read_as_said(self):
        for text in ("I am not requesting you to stop calling me.", "Main ye nahi bol raha hoon ki mera number hatao.",
                     "I never said I would like you to stop calling me."):
            self.assertEqual(phone_inbound.without_a_polite_opening(text), text)
            for way, read in READERS.items():
                with self.subTest(way=way, text=text):
                    self.assertNotEqual(read(text), phone.MIDCALL_OPT_OUT)

    def test_messages_or_an_old_employers_number_are_no_stop_before_the_questions(self):
        for text, gate in self.each(ANOTHER_MATTER, GATES):
            self.assertNotEqual(gate(text), phone.CLASSIFY_OPT_OUT)
        for text, read in self.each(ANOTHER_MATTER):
            self.assertNotEqual(read(text), phone.MIDCALL_OPT_OUT)

    def test_which_doubtful_turn_holds_an_order(self):
        for text, read in self.each(AN_ORDER_IN_IT):
            self.assertEqual(read(text), phone.MIDCALL_UNSURE)
            self.assertTrue(phone.unsure_holds_an_order(text, read))
        for text, read in self.each(NOT_THEIR_ORDER):
            self.assertFalse(phone.unsure_holds_an_order(text, read))

    def test_us_and_our_number_get_the_question_on_a_call_we_made(self):
        read = READERS["outbound"]
        for text in ("Stop calling us.", "Remove our number.", "We would like you to remove our number."):
            with self.subTest(text):
                self.assertEqual(read(text), phone.MIDCALL_UNSURE)
        self.assertIsNone(read("They said stop calling us."))

    def test_a_long_turn_is_read_at_once(self):
        for piece in ("i request you to ", "please ", "look listen sorry ", "i would appreciate it if you ",
                      "main request karta hoon ", "aapse bas ek ", "let's stop here ", "my old company's "):
            for way, read in READERS.items():
                with self.subTest(piece=piece, way=way):
                    said = (piece * 300)[:2000]
                    began = time.process_time()
                    read(said)
                    phone.unsure_holds_an_order(said, read)
                    self.assertLess(time.process_time() - began, 2.0)


class SilenceOnACallWeMade(mid._OrchestratorCase):
    call = outbound_case.TestUnsureOnACallWeMade.call
    says, silent, logged = inbound_case.Unsure.says, inbound_case.Unsure.silent, inbound_case.Unsure.logged

    async def test_silence_after_an_order_is_the_stop(self):
        for text in AN_ORDER_IN_IT:
            with self.subTest(text):
                c = await self.call()
                await self.says(c, text, ASK)
                await self.silent(c)
                self._assert_opted_out(c)
                self.assertIn("latched_silence", self.logged(c))

    async def test_an_order_in_the_rest_of_the_turn_counts_too(self):
        with patch.object(phone, "classify_outbound_midcall_withdrawal", lambda text: phone.MIDCALL_UNSURE), \
             patch.object(phone, "classify_inbound_midcall_withdrawal", lambda text, shared=None: phone.MIDCALL_UNSURE), \
             patch.object(phone, "unsure_holds_an_order", lambda text, read: "stop calling" in text):
            c = await self.call()
            await self.says(c, "I am at work and you keep ringing,", ASK)
            self.assertTrue(await self.says(c, "so stop calling me.", None, continuation=True))
            await self.silent(c)
        self._assert_opted_out(c)

    async def test_carry_on_after_an_order_still_carries_on(self):
        c = await self.call()
        await self.says(c, AN_ORDER_IN_IT[0], ASK)
        await self.says(c, "Carry on.", "owed")
        await self.silent(c)
        self.assertNotIn("candidate.opt_out", c.client.event_types)

    async def test_the_later_doubt_counts_not_the_first(self):
        c = await self.call()
        await self.says(c, AN_ORDER_IN_IT[0], ASK)
        await self.says(c, "Carry on.", "owed")
        await self.says(c, outbound_case.STORY, ASK)
        await self.silent(c)
        self.assertNotIn("candidate.opt_out", c.client.event_types)
        self.assertIn("unsure_silence", self.logged(c))

    async def test_a_polite_order_ends_the_call_at_once(self):
        for text in (POLITE[0], BESIDE[4]):
            with self.subTest(text):
                c = await self.call()
                await self.says(c, text, BYE)
                await self._deliver_and_finish(c)
                self._assert_opted_out(c)


class SilenceOnACallTheyMade(SilenceOnACallWeMade):
    call = inbound_case.Unsure.call


if __name__ == "__main__":
    unittest.main()
