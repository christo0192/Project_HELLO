""" "Block my number" and "mujhe phone mat karo" during the screening.

Candidates here often sell on the phone and quote their customers all day, so
these wordings count only when they are the whole turn: "customers say block my
number" is an answer.
"""

from __future__ import annotations

import unittest

from tests import test_phone_midcall_opt_out as midcall

phone = midcall.phone

#: The whole turn is the request.
_STOPS = (
    "Block my number.", "Please block my number.", "block my number please",
    "Can you block my number?", "Could you please block my number?", "Sir, please block my number.",
    "No, block my number.", "Just block my number, thank you.", "I want you to block my number.",
    "Remove my number.", "Please remove my number.", "Can you remove my number from your list?",
    "Sorry, please delete my number.", "I want my number removed.",
    "I want my number to be deleted, please.",
    "mujhe phone mat karo", "Mujhe call mat karo.", "please call mat karo", "call mat karo",
    "mujhe dobara call mat karna", "Aaj ke baad call mat karna.", "sir mujhe phone mat kijiye",
    "is number par call mat karo", "call karna band karo", "mera number hata do",
    "please mera number delete kar do", "mera number block kar dijiye",
    "mere number ko hata do", "मुझे कॉल मत करो", "मुझे फोन मत करना", "दोबारा कॉल मत करना", "मेरा नंबर हटा दो",
    "कृपया मुझे कॉल मत कीजिए",
)

#: Answers. Each is one candidate turn; a "|" marks where it is also cut into
#: two final transcripts.
_ANSWERS = (
    "When a customer says | don't call me again, I note it and close the lead.",
    "When a customer says block my number, | I say sorry and I block it.",
    "I remove their number | and block it.",
    "I remove their number from the list | and block it.",
    "bahut log bolte hain | phone mat karo",
    "Customers tell me | block my number.",
    "Some people say | please remove my number.",
    "He told me | delete my number.",
    "If they say remove my number, | I remove it the same day.",
    "Then the client says | block my number, please.",
    "I tell my team | block this number.",
    "We block this number | and move to the next lead.",
    "Block this number | is what I tell my junior.",
    "I would delete this number | from my sheet.",
    "I delete this number.",
    "I will remove this number.",
    "We remove this number.",
    "My manager asked me to | delete this number.",
    "I had to | remove this number from the list.",
    "First I apologise, | then I remove this number.",
    "Please don't | delete my number.",
    "Please don't delete my number, | I want this job.",
    "Did you | delete my number?",
    "Do not remove my number | from your list.",
    "Nobody ever told me to | block my number.",
    "The most common objection is | remove my number.",
    "They get angry | and shout block my number.",
    "Block my number and I will complain, | that is what one lady said.",
    "My old company did not | block my number.",
    "My bank had to | block my number once.",
    "I changed my number | and they removed my number.",
    "You can block my number | if I do not reach the target.",
    "customer bolta hai | mujhe phone mat karo",
    "unhone bola | call mat karo",
    "wo kehte hain | mujhe dobara call mat karna",
    "customer ne kaha | mera number hata do",
    "log gussa hote hain, | bolte hain call mat karo",
    "agar koi bole | phone mat karo to main sorry bolti hoon",
    "main unko bolti hoon | tension mat karo",
    "mera manager bolta hai | Sunday ko call mat karo",
    "raat ko call mat karo, | ye hamara rule hai",
    "customer ko baar baar | call mat karo",
    "team ko bola ki | purane leads ko call mat karo",
    "phone band karo | aur meeting mein aao",
    "call band karo",
    "abhi call mat karo",
    "abhi call mat karo, | shaam ko karna",
    "pehle data dekho, | phir call karo",
    "number hata do | list se, main ye bolti hoon",
    "number hata do",
    "galat number ho to | number delete kar do",
    # Not cut in two: a turn that ENDS after "call mat karo" is the request.
    "call mat karo matlab customer interested nahi hai",
    "call na karna | bhi ek tareeka hai",
    "main | call karna band kar deti hoon",
    "ग्राहक बोलते हैं | मुझे कॉल मत करो",
    "लोग कहते हैं | मेरा नंबर हटा दो",
    "अभी | कॉल मत करो",
    "रात को | कॉल मत करो",
)

#: "Did you", "please don't" and the caller's own work: read as a stop before.
_NOT_THE_REQUEST = (
    "I will delete this number.", "We will remove this number from the list.", "I'll remove this number.",
    "I would remove this number.", "Have you deleted my number?", "Please do not delete my details.",
    "Don't remove my contact.", "I just delete this number.", "I note it and remove this number.",
    "I always remove this number from the sheet.", "We then delete this number.",
    "My team lead will remove this number.", "The system would delete this number.",
    "Then we have to remove this number.", "I had to delete this number.",
    "Remove this number and call the next one.", "You remove this number and call the next one.",
    "and then remove this contact.", "Please don't worry, I delete this number.",
)
#: ...and what that must not lose.
_STILL_A_STOP = (
    "I want to remove my number from your list.", "I would like to delete my details.",
    "I need you to remove this number.", "I'm not interested, please remove my number.",
    "Did you delete my number? Please delete my number.", "Remove this number.",
    "Please remove this number from your list.", "Can you delete this number?", "You can remove my number.",
    "I already have a job so remove my number.", "I am not interested, remove this number.",
    "i am not interested remove this number", "I am not interested and please remove this number.",
    "Remove this number and don't call me again.", "Yes, block my number.", "Take my number off your list.",
)


class TestNumberRequestsDuringTheScreening(unittest.TestCase):

    def test_the_request_alone_is_an_opt_out(self):
        for text in _STOPS:
            with self.subTest(text):
                self.assertEqual(phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)

    def test_an_answer_with_the_same_words_is_an_answer(self):
        self.assertGreaterEqual(len(_ANSWERS), 40)
        for marked in _ANSWERS:
            text = marked.replace("| ", "")
            with self.subTest(text):
                self.assertNotEqual(phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)

    def test_an_answer_cut_into_two_finals_is_an_answer(self):
        """As the turn hook and the hang-up read it: the second final with the first."""
        for marked in _ANSWERS:
            if "|" not in marked:
                continue
            first, second = (part.strip() for part in marked.split("|"))
            for one_turn in (True, False):
                with self.subTest(marked, one_turn=one_turn):
                    words = phone.CallerWords()
                    words.on_final(first)
                    if not one_turn:
                        self.assertFalse(words.is_midcall_stop(continued=False))
                        words.acted_on(first, continued=False)
                    words.on_final(second)
                    self.assertFalse(words.is_midcall_stop(continued=not one_turn))

    def test_the_callers_own_work_and_a_dont_are_no_request(self):
        for text in _NOT_THE_REQUEST:
            with self.subTest(text):
                self.assertNotEqual(phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)
        for text in _STILL_A_STOP:
            with self.subTest(text):
                self.assertEqual(phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)

    def test_a_long_turn_is_never_the_request_alone(self):
        self.assertNotEqual(
            phone.classify_midcall_withdrawal(
                "please please sir sir mujhe mujhe please sir dobara call mat karo"),
            phone.MIDCALL_OPT_OUT)


if __name__ == "__main__":
    unittest.main()
