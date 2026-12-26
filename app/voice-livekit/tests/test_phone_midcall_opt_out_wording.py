"""Stop wordings the mid-call rule missed, from a real call whose caller was
told "I'll make sure that request is noted" and then was not recorded.

`phone.classify_midcall_withdrawal` ends a screening for good, so every new
wording comes with answers that hold the same words and must stay answers.
"""

from __future__ import annotations

import unittest

from tests import test_phone_midcall_opt_out as midcall

phone = midcall.phone

_STOPS = (
    # A new ending after "stop calling me / this number".
    "Can you please stop calling me if possible?",
    "Stop calling me if possible.",
    "Please stop calling this number if possible, thank you.",
    "Stop calling me from now on.",
    "Please stop calling this number from now on.",
    "Stop calling me ever again.",
    "Stop contacting me from now on, please.",
    # Only as the whole reply.
    "Please stop calling.",
    "Please stop calling, thank you.",
    "Kindly stop calling, sir.",
    "Stop calling, please.",
    "Can you please stop calling?",
    "Sorry, please stop calling.",
    "Can you not call me again?",
    "Can you please not call me again?",
    "Could you not call me again, please?",
)

_ANSWERS = (
    # Reported speech and role-play.
    "The customer said please stop calling.",
    "Customers say can you not call me again.",
    "Some leads tell us to stop calling me from now on.",
    "If the customer says stop calling me if possible, I close the lead.",
    "She said stop calling me ever again.",
    "They asked can you please stop calling me if possible.",
    "I would tell him sorry when the client says please stop calling.",
    "I never said stop calling me from now on.",
    # The words inside an answer about the job.
    "I would stop calling them if possible.",
    "I would stop calling if possible.",
    "We stop calling from now on when the lead is closed.",
    "Please stop calling is what I hear most days.",
    "Please stop calling them after six.",
    "I say please stop calling the wrong list.",
    "My manager will say stop, and then we stop calling.",
    "From now on I want a day shift.",
    "If possible, I would like to work from home.",
    "I will stop calling once the target is over.",
    "Can you not call me again and again for the same lead, that is what they say.",
    "Stop calling.",  # no "please": as likely an answer as a request
    # Only for now.
    "Stop calling me from now until Monday.",
    "Stop calling me if possible after six.",
    "Stop calling me if possible, today I am busy.",
    "Can you not call me again today?",
    "Can you not call me now?",
    "Please stop calling at work.",
    "Please stop calling now.",
)

#: Left out on purpose: often the start of "don't call me now".
_LEFT_OUT = ("Don't call me.", "Please don't call me.")


class TestMoreStopWordings(unittest.TestCase):
    def test_stops(self):
        for text in _STOPS:
            with self.subTest(text):
                self.assertEqual(
                    phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)

    def test_answers_with_the_same_words(self):
        self.assertGreaterEqual(len(_ANSWERS), 15)
        for text in _ANSWERS:
            with self.subTest(text):
                self.assertNotEqual(
                    phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)

    def test_a_bare_dont_call_me_is_left_out(self):
        for text in _LEFT_OUT:
            with self.subTest(text):
                self.assertIsNone(phone.classify_midcall_withdrawal(text))

    def test_the_whole_reply_rule_reads_the_joined_turn(self):
        words = phone.CallerWords()
        words.acted_on("The customers always said", continued=False)
        self.assertFalse(words.is_midcall_stop("please stop calling.", continued=True))
        self.assertTrue(words.is_midcall_stop("please stop calling.", continued=False))


if __name__ == "__main__":
    unittest.main()
