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
#: The whole turn, and nothing else. These were left out until 2026-12-26 as a
#: possible start of "don't call me now"; whoever says it asks not to be called.
_BARE = ("Don't call me.", "Please don't call me.", "Do not call me please", "No, don't call me.",
         "Don't call me yaar.", "Sir, don't call me.")
#: What follows decides, in the same turn or in the one joined to it.
_BARE_WITH_MORE = (
    ("Don't call me", "now, I'm driving."), ("Don't call me.", "Now."), ("Don't call me", "before six."),
    ("Don't call me.", "Priya, it's Priyanka."), ("Don't call me", "sir."),
    ("Don't call me.", "That is what customers say."), ("Don't call me", "on this one, use my other number."),
)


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

    def test_a_bare_dont_call_me_is_a_request(self):
        for text in _BARE:
            with self.subTest(text):
                self.assertEqual(phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)

    def test_what_follows_a_bare_dont_call_me_decides(self):
        for first, rest in _BARE_WITH_MORE:
            with self.subTest(first=first, rest=rest):
                self.assertNotEqual(
                    phone.classify_midcall_withdrawal(f"{first.rstrip('.')} {rest}"), phone.MIDCALL_OPT_OUT)
                self.assertTrue(phone.takes_back_dont_call_me(first, rest))
        for first, rest in (("Don't call me.", "Please."), ("Don't call me", "again."), ("Don't call me.", "Bye."),
                            ("Don't call me.", "I am fed up with this."), ("Don't call me again.", "Now."),
                            ("Stop calling me.", "Now."), ("", "now.")):
            with self.subTest(first=first, rest=rest):
                self.assertFalse(phone.takes_back_dont_call_me(first, rest))

    def test_the_whole_reply_rule_reads_the_joined_turn(self):
        words = phone.CallerWords()
        words.acted_on("The customers always said", continued=False)
        self.assertFalse(words.is_midcall_stop("please stop calling.", continued=True))
        self.assertTrue(words.is_midcall_stop("please stop calling.", continued=False))


if __name__ == "__main__":
    unittest.main()
