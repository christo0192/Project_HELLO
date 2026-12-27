"""An order to stop that names its time, and people who are tired of telesales.

"Don't call me anymore", "never ring me ever again" and "aaj ke baad mujhe call
mat karna" are the plain stop, on a call we made and on one they made. "I want
to stop calling and move to a manager role" is an answer to our question why
they change jobs: no stop before the questions, none during them, and silence
after it stays silence. Synthetic people only.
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
READERS, GATES = plain_case.READERS, plain_case.GATES

ORDERS = ("Don't call me", "Do not contact me", "Never ring me", "Stop calling me", "Please don't phone this number",
          "Don't dial this number")
TIMES = ("anymore", "any more", "any longer", "ever", "ever again", "again, ever", "in future", "in the future",
         "from now on", "from today", "going forward", "henceforth", "hereafter", "after today", "another time")
SURE = tuple(f"{order} {word}." for order in ORDERS for word in TIMES) + (
    "From now on, don't call me.", "Henceforth, please stop calling me.", "Don't call me anymore, okay?",
    "Okay, never call me ever again, thank you.", "I got a job, don't call me anymore.",
    "I'm not interested, don't contact me in future.", "This is annoying, stop calling me from now on.",
    "I don't want you to call me anymore.", "Don't call me anymore and remove my number.",
    "Stop your calls.", "Just stop these calls now.", "Okay stop these calls yaar.", "Enough, stop your calls!",
    "Stop all these calls.", "From today stop your calls.", "From tomorrow don't call me.", "Stop your calls, I'm not interested.",
    "Aaj ke baad mujhe call mat karna.", "Aage se call mat karo.", "Ab se mujhe phone mat karna.",
    "Mujhe phir kabhi call mat karna.", "Mujhe roz roz phone mat kiya karo.", "Har roz mujhe call mat kiya karo.",
    "Please yaar roz roz call mat karo.", "Please bhai baar baar phone mat karo.",
    "Mujhe job mil gayi, aage se call mat karna.")
#: At least the check question, and the order stands when they then say nothing.
HEARD = (
    "I would be grateful if these calls stopped.", "I'd be glad if you stopped the calls.", "From today, no more calls.",
    "From now on don't ring.", "Please stop phoning.", "These calls are irritating, stop these calls.",
    "Aapke calls se pareshaan hoon, ye calls band karo.", "I request you to take my name off your list.",
    "I would like you to please take my name off the list.", "I'd like to have my number removed.",
    "I want to stop you calling me.", "I want to stop these calls.", "I need to stop receiving calls from you.",
    "I'd like to not be called again.", "Stop calls to my number.", "From tomorrow, no calls please.", "I want to quit telecalling, so stop calling me.")
LIMITED = (
    "Don't call me today, call me tomorrow.", "Don't call me after nine.", "Don't call me today anymore, call me tomorrow.",
    "Aaj call mat karna, kal karna.", "Customers say don't call me anymore, and I still close them.",
    "I told my team to stop these calls.", "My manager said stop your calls and do the paperwork.",
    "From tomorrow don't call before ten.", "I don't call old leads anymore.", "My manager says don't call them from now on.",
    "I don't work there anymore, so don't call that number.", "Don't call my old number anymore, this one is fine.",
    "Log bolte hain roz roz call mat karo, phir bhi main karta hoon.", "Please stop calling is what customers tell me.")
#: Why they want another job. Nobody is told to do anything.
OWN_WORK = (
    "I want to quit cold calling.", "I would like to stop dialling leads all day.",
    "I need to stop doing calls, that's why I'm looking.", "I want to stop calling and move to a manager role.",
    "I'd prefer to stop calling and do field sales.", "Honestly I'd love to stop phoning strangers.",
    "I want to stop these cold calls.", "I want to stop calling because my manager gives me two hundred numbers a day.",
    "I wish to leave telecalling, my throat hurts.", "I'm trying to get out of calling, I want marketing.",
    "I need to stop calling customers and start leading a team.",
    "Main call karna band karna chahta hoon, isliye job change kar raha hoon.",
    "Calling se mujhe ab hatna hai, main call karna band karna chahta hoon.",
    "Mujhe calling chhodna hai, field job chahiye.", "Main calling ka kaam band karna chahti hoon.",
    "Telecalling band karna hai mujhe, growth nahi hai.",
    "I want to stop calling, bahut ho gaya, ab sales manager banna hai.")

#: An order stands in them, and still nobody wants us to stop for good: denied,
#: asked, limited, about something else, or they want to go on now.
OPEN = (
    "Maine kab bola ki call mat karo, main ready hoon.", "Maine kabhi nahi bola ki mera number hatao, aap galat samjhe.",
    "Night shift se mera naam hata do, day shift chalega.", "Remove my name from the Monday list, Thursday is better.",
    "Take my name off the driver list, I want the sales one.", "Bhai ke phone pe call mat karo, mere pe karo.",
    "Dusre number pe call mat karna, is number pe karo.", "No need to call me again, we can finish now.",
    "Dobara call karne ki zaroorat nahi, abhi kar lete hain.", "Will you never call me again if I fail?",
    "Do you people stop calling if I say no?", "Don't call me in the near future, I have exams, after April is fine.",
    "Don't call me again this week, next week is fine.", "Is hafte call mat karna, agle hafte karna.",
    "I hope you don't have to call me again, let's complete it.", "Don't call me again, let's just continue now.",
    "Don't call me again for this, let's finish it now.",
    "Main yeh nahi keh raha hoon ki call mat karo, thoda slow boliye.", "Mera naam evening shift se hata do, morning wali chahiye.",
    "Mera number tech list se hata do, sales wali mein rakho.", "Mere papa ke number pe phone mat karna, mera yahi hai.",
    "Baar baar call mat karo, ek baar bahut hai.", "Remove my name from the list for Friday, Saturday works.",
    "Don't call me in future without texting first.", "Don't call me again, that's the usual answer when I sell.")
#: Such words beside a real order do not take it away.
STILL_AN_ORDER = (
    "Mera number turant list se hata do, baar baar call mat karo.", "Mera naam aapki calling list se hata do.",
    "Mere bhai ke number pe bhi call mat karo aur mujhe bhi call mat karo.", "Main keh raha hoon ki mujhe call mat karo.",
    "I'm at a wedding, everybody is waiting, don't call me again, okay?", "Why do you keep calling? Don't call me again.",
    "Are you deaf? I am at work, stop calling me.", "I already told you before, do not call me again.",
    "You called me ten times this week, I am at work, don't call me again.", "Before you say anything, don't call me again.",
    "I just want to finish my work, stop calling me.", "I would like to go on your do not call list, I am at work, don't call me again.", "My shift is long and I am tired, please don't call me again.")


class TheWords(unittest.TestCase):
    def test_the_time_word_leaves_the_order_sure(self):
        for way, read in READERS.items():
            for text in SURE:
                with self.subTest(way=way, text=text):
                    self.assertEqual(read(text), phone.MIDCALL_OPT_OUT)

    def test_the_other_kinds_are_asked_about_and_silence_counts(self):
        for way, read in READERS.items():
            for text in HEARD:
                with self.subTest(way=way, text=text):
                    found = read(text)
                    self.assertIn(found, (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE))
                    self.assertTrue(found == phone.MIDCALL_OPT_OUT or phone.unsure_holds_an_order(text, read))

    def test_again_and_again_is_often_and_not_never(self):
        self.assertEqual(READERS["inbound"]("I'm busy, stop calling me again and again."), phone.MIDCALL_UNSURE)

    def test_these_calls_may_be_the_ones_they_make(self):
        self.assertEqual(READERS["outbound"]("I want to stop these calls."), phone.MIDCALL_UNSURE)
        self.assertEqual(READERS["outbound"]("I want to stop these calls, don't call me again."), phone.MIDCALL_OPT_OUT)
        self.assertIsNone(READERS["outbound"]("I want to stop these calls and move to field sales."))

    def test_a_turn_that_leaves_the_calls_open_holds_no_order(self):
        for way, read in READERS.items():
            for text in OPEN:
                with self.subTest(way=way, text=text):
                    self.assertNotEqual(read(text), phone.MIDCALL_OPT_OUT)
                    self.assertFalse(phone.unsure_holds_an_order(text, read))
            for text in STILL_AN_ORDER:
                with self.subTest(way=way, text=text):
                    self.assertTrue(read(text) == phone.MIDCALL_OPT_OUT or phone.unsure_holds_an_order(text, read))

    def test_a_limited_time_or_somebody_elses_words_are_no_order(self):
        for way, read in READERS.items():
            for text in LIMITED:
                with self.subTest(way=way, text=text):
                    self.assertNotEqual(read(text), phone.MIDCALL_OPT_OUT)
                    self.assertFalse(phone.unsure_holds_an_order(text, read))

    def test_their_own_work_is_no_order_anywhere(self):
        for way, read in READERS.items():
            for text in OWN_WORK:
                with self.subTest(way=way, text=text):
                    self.assertNotEqual(GATES[way](text), phone.CLASSIFY_OPT_OUT)
                    self.assertNotEqual(read(text), phone.MIDCALL_OPT_OUT)
                    self.assertFalse(phone.unsure_holds_an_order(text, read))

    def test_a_long_turn_is_read_at_once(self):
        for piece in ("don't call me ever again ", "again ever ", "from now on, ", "i want to stop ",
                      "mujhe roz roz call mat ", "aap log ", "calling ka kaam ", "i'd be glad if these calls ",
                      "i want to stop these calls, ", "okay just stop your calls now "):
            for way, read in READERS.items():
                with self.subTest(piece=piece, way=way):
                    said = (piece * 300)[:2000]
                    began = time.process_time()
                    read(said)
                    phone.unsure_holds_an_order(said, read)
                    GATES[way](said)
                    self.assertLess(time.process_time() - began, 3.0)


class OnACallWeMade(mid._OrchestratorCase):
    call = outbound_case.TestUnsureOnACallWeMade.call
    says, silent, logged = inbound_case.Unsure.says, inbound_case.Unsure.silent, inbound_case.Unsure.logged

    async def test_a_stop_with_a_time_word_ends_the_call(self):
        for text in ("Don't call me anymore.", "Never contact me ever again.", "Stop calling me in future.",
                     "Mujhe roz roz phone mat kiya karo."):
            with self.subTest(text):
                c = await self.call()
                await self.says(c, text, BYE)
                await self._deliver_and_finish(c)
                self._assert_opted_out(c)

    async def test_silence_after_a_complaint_and_an_order_is_the_stop(self):
        c = await self.call()
        await self.says(c, "I am at work and you keep ringing, don't call me anymore.", ASK)
        await self.silent(c)
        self._assert_opted_out(c)

    async def test_silence_after_no_order_is_silence(self):
        for text in OWN_WORK + OPEN:
            with self.subTest(text):
                c = await self.call()
                await self._turn(c, text)
                await self.silent(c)
                self.assertNotIn("candidate.opt_out", c.client.event_types)


class OnACallTheyMade(OnACallWeMade):
    call = inbound_case.Unsure.call


if __name__ == "__main__":
    unittest.main()
