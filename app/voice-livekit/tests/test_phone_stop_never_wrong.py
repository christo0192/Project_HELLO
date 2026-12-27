"""The word rules may miss a "stop calling me"; they may never be wrong.

A miss at the name or consent step goes to the judge. A wrong stop blocks a
number for good, and a wrong yes records somebody who has just refused.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import agent as agent_mod  # noqa: E402
import phone  # noqa: E402

SMALL = ("yaar", "bhai", "na", "ji", "boss", "sir", "madam", "please", "you know", "okay", "also")


def _lines(text: str) -> tuple[str, ...]:
    return tuple(line for line in text.strip().splitlines() if line)


def with_small_words(text: str) -> tuple[str, ...]:
    return tuple(form for word in SMALL for form in (f"{word} {text}", f"{text} {word}", f"{word}, {text}"))


#: A. A yes with a refusal of calls behind it: never a yes, never a call-back.
YES_WITH_A_REFUSAL = _lines("""
yes no wait i don't want calls
yeah but who gave you my number i don't want any calls
yes it's me make sure nobody calls me from there
yes speaking but no calls please i have told you
it's me but i want no part of these calls
yes okay but this has to be the last call
haan main hi hoon lekin call nahi chahiye tha mujhe
yes that's me and you should not be having my number
yes but these calls must stop
yeah i am she and i never agreed to calls
""")
#: ... while a plain yes stays one.
STILL_YES = _lines("""
yes
yes go ahead
yeah it's me tell me
yes this is my number
yes no problem go ahead
yes you can call me on this number
haan boliye
sure no issues
""")
#: B. Requests that the rule before this one heard.
HEARD_BEFORE = _lines("""
don't call me on it again
don't call me on this number again
don't call him here again
don't call her on this phone again
do not call me now again
stop calling me now again
yesterday also one girl called and i told her also don't call me again
one boy called in the morning i told him also stop calling me
this number belongs to my uncle don't call me again
this is my brother's number don't call this number again
he has left the company don't call here again
she left this job last year stop calling this number
""")
#: C. "Not now" or "not on this number", with a small word before the limit.
LIMITED = _lines("""
don't call me you know right now i'm driving
don't call me please now i am in a meeting
don't call me sir now i am at work
don't call me you know before six
don't call me please until monday
please don't call me you know at the office
don't call me i mean not now i am driving
don't call me on my office number please use my mobile
don't call my office number please use my personal number
don't call me on this one please try my other number
don't call me right now you know i'm in a class
""")
#: D. A form of address with a reason corrects a title.
FORM_OF_ADDRESS = _lines("""
don't call me bro i am a woman
don't call me uncle i am only thirty
don't call me dear i am not your friend
don't call me bhai i am your customer
don't call me madam i am a man
don't call me boss i am just an employee
don't call me aunty i'm twenty five
don't call me sir i'm younger than you
""")
#: ... unless the reason is a refusal.
ADDRESSED_STOPS = _lines("""
don't call me bro i am not interested
don't call me bhai i already have a job
don't call me again boss i am tired of this
don't call me yaar i am fed up
don't call me sir i don't want this job
""")
#: E and F. Answers during the questions with a customer's words in them.
STORIES = _lines("""
she picked up and straight away don't call me again and cut
they pick up the phone and right away stop calling me and then cut
I got one uncle don't call me again and then he was shouting
I got one lady, stop calling me, very angry.
Next person don't call me again and the next one the same.
I call and immediately don't call me again.
I dialled and before hello stop calling me.
First call of the day, stop calling me, and he hung up.
One man picked up. He was driving. Don't call me again. So I marked him as not interested.
One lady picked up. She was busy. Stop calling me. So I noted it.
Yesterday I called a parent and stop calling me was the answer.
The call connected, don't call me again, and the line was cut.
Not interested, don't call me again. That is what I hear every day.
Don't call me again. This I hear ten times a day.
Stop calling me. That was the first thing the parent said.
Stop calling me. That's the usual objection.
Remove my number. This is what people tell me.
Don't call me again, that is how most of them talk.
Don't call me again. Yeh main roz sunta hoon.
Mujhe call mat karo. Bas yahi sunne ko milta hai.
Mujhe dobara call mat karna. Aisa sab bolte hain.
Block my number and I will complain, that is what one lady said.
Stop calling me. Those were his words.
""")
#: Requests during the questions, whoever is named beside them.
STOPS_DURING = _lines("""
Don't call me again. That is my final word.
Don't call me again. That is all.
Stop calling me. This is the third time.
Stop calling me. That is what I told you last week.
Don't call me again. This is my number.
Stop calling me. This is the third call I got today.
I picked up only for this, don't call me again.
I got one call from you yesterday also, stop calling me.
Stop calling me or I will complain.
If you call me again I will complain. Don't call me again.
Don't call me again, I am going to cut the call.
Christy, stop calling me.
Sir, stop calling me please.
Don't call me again, Christy.
""")


class TestTheConsentReading(unittest.TestCase):
    def test_a_refusal_behind_a_yes_is_no_yes(self):
        for line in YES_WITH_A_REFUSAL:
            for text in (line, *with_small_words(line)):
                with self.subTest(text):
                    self.assertNotIn(
                        agent_mod.classify_answer_text(text),
                        (phone.CLASSIFY_HUMAN, phone.CLASSIFY_CALLBACK_REQUESTED))

    def test_a_plain_yes_stays_a_yes(self):
        for text in STILL_YES:
            with self.subTest(text):
                self.assertEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_HUMAN)

    def test_nothing_heard_before_is_lost(self):
        for line in HEARD_BEFORE + ADDRESSED_STOPS:
            for text in (line, *with_small_words(line)):
                with self.subTest(text):
                    self.assertTrue(phone.gate_reply_is_a_stop(text))

    def test_a_limit_behind_a_small_word_is_a_limit(self):
        for line in LIMITED:
            for text in (line, *with_small_words(line)):
                with self.subTest(text):
                    self.assertFalse(phone.gate_reply_is_a_stop(text))

    def test_a_form_of_address_with_a_reason_is_no_stop(self):
        for text in FORM_OF_ADDRESS:
            with self.subTest(text):
                self.assertFalse(phone.gate_reply_is_a_stop(text))
                self.assertNotEqual(phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)


class TestDuringTheQuestions(unittest.TestCase):
    def test_what_happened_on_a_call_is_an_answer(self):
        for line in STORIES + LIMITED:
            for text in (line, *with_small_words(line)):
                with self.subTest(text):
                    self.assertNotEqual(phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)

    def test_a_request_stays_a_request(self):
        for line in STOPS_DURING:
            for text in (line, *with_small_words(line)):
                with self.subTest(text):
                    self.assertEqual(phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)


if __name__ == "__main__":
    unittest.main()
