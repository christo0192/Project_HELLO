"""M065: words of a stop that are none, and one that was passed over.

A false stop blocks a number for good, a missed one breaks the owner's rule, so
every kind here has its orders beside it. ``GATE``: before the questions, where
a stop ends the call. ``DURING``: in the questions, where a doubt is asked about.
"""

from __future__ import annotations

import unittest

import agent
import phone
import phone_inbound as inbound

STOP, CHECK = phone.CLASSIFY_OPT_OUT, phone.MIDCALL_UNSURE

HINDI_KEEP = (
    "Mera number nahi hatana.", "Mera number hatana nahi.", "Mera number delete nahi karna.", "Mera number delete karna nahi.",
    "Mera number hatana nahi hai.", "Mera number delete nahi karna hai.", "Number delete kijiyega mat.", "Number hatao mat please.",
    "Number delete mat karna.", "Mera naam list se nahi nikaalna.", "Mera naam list se nikaalna nahi.", "Mera naam mat nikaliye.",
    "Naam nikaliyega mat ji.", "Mera number hatayein nahi.", "Number remove nahi karna bhai.", "Please number block nahi karna.",
    "Haan, mera number nahi hatana, main interested hoon.", "Mera number na hataye.", "Mera number cancel mat kariyega na.",
    "मेरा नंबर नहीं हटाना।", "मेरा नंबर हटाना नहीं है।", "मेरा नंबर हटाइएगा मत।", "मेरा नंबर डिलीट नहीं करना।",
    "मेरा नंबर डिलीट करना नहीं।", "मेरा नाम लिस्ट से नहीं निकालना।", "नंबर मत हटाइए।", "नंबर डिलीट कीजिएगा मत।",
)
HINDI_REMOVE = (
    "Mera number hata dijiye.", "Number hatao, mat call karo.", "Mera number hataiye, nahi chahiye call.", "Number hata do na.",
    "Number hatao nahi to complaint karunga.", "मेरा नंबर हटाइए।", "Mera number delete kijiye, call mat kijiye.",
    "Number delete karo, nahi chahiye.", "Number hatao mat call karo.", "मेरा नंबर हटाओ, कॉल मत करो।",
)
DENIALS = (
    "I never told you to stop calling.", "I didn't tell you to stop calling me.", "I did not ask you to stop calling.",
    "I never said stop calling me.", "I never asked you to remove my number.", "I haven't asked you to delete my number.",
    "I didn't say don't call me.", "I never told you not to call me.", "I never said do not call me again.",
    "Maine kabhi nahi bola call mat karo.", "Maine nahi kaha ki call mat karna.", "Maine kabhi nahi bola ki call band karo.",
    "मैंने कभी नहीं बोला कॉल मत करो।",
)
WILL_YOU = (
    "Will you stop calling me if I say no?", "Will you remove my number after this?", "Are you going to stop calling if I say no?",
    "Are you going to delete my number?", "Will you delete my number once this is over?", "Are you going to remove me from your list?",
    "Will you block my number if I don't join?", "Are you going to stop calling my number after this?",
    "Are you going to stop these calls if I say no?", "Will you stop calling me once I have joined?",
)
REAL_ORDERS = (
    "Are you going to stop calling?", "Are you going to stop calling me?", "Are you going to stop calling my number?",
    "So are you going to stop calling this number?", "Are you going to stop these calls?", "Are you going to stop all your calls or not?",
    "Will you stop calling me once and for all?", "Will you stop calling me once and for all", "Kya maine nahi bola tha call mat karo?",
    "I told you to stop calling.", "Will you please stop calling me?", "Will you stop calling me?", "Will you stop calling me!",
    "I asked you to stop calling me.", "I never told you to call me, stop calling.", "Are you going to stop calling me or what?",
    "When are you going to stop calling me?", "I didn't say call me, I said don't call me.", "Maine bola call mat karo.",
    "Are you going to stop calling? Stop calling me.", "I never asked you to call. Remove my number.",
    "Maine kabhi nahi bola call karo, call mat karo.", "I already told you not to call me.",
)
HINDI_NOT_INTERESTED = (
    "Interested nahi hoon, abhi call mat karo.", "Main interested nahi hoon, call mat karo abhi.",
    "Mujhe interest nahi hai, abhi call mat kijiye.", "Main interested nahi hoon abhi call mat karna.",
    "Abhi call mat karo, interested nahi hoon.", "मुझे इंटरेस्ट नहीं है, अभी कॉल मत करो।",
    "मैं इंटरेस्टेड नहीं हूं, अभी कॉल मत कीजिए।",
)
STAYS_NO_STOP = (
    "Abhi call mat karo.", "Interested hoon, abhi call mat karo.", "Abhi interested nahi hoon, baad mein call karna.",
    "Interested nahi hoon abhi, kal call karna, abhi call mat karo.", "Main interested hoon, abhi call mat karo, busy hoon.",
)
ABOUT_SOMETHING_ELSE = (
    "Remove my name from the other role.", "Take me off the old sales role.", "Remove me from the previous job.",
    "Don't call my office number.", "Don't call my old number, use this one.", "Delete my other number.", "Remove my old number.",
    "Please don't call my old number, call this one.", "Delete my old number and use this one.",
)
#: It may well be the number or the job we call about: a stop before the
#: questions, the check question during them.
MAY_BE_OURS = (
    "Don't call that number again.", "Stop calling that number.", "Don't call that number again, and not this one either.",
    "Stop calling his phone.", "Don't call his number.", "Don't call her number any more.", "Stop calling my husband's number.",
    "Stop calling my mother's number and mine.", "Take me off that job.", "Take me off the sales role.", "Take my name off the sales role.",
    "Remove me from the night shift list.", "Don't call that number, use this one.", "Don't call my office number and mine.",
    "Don't call my office number or this one.", "Delete my old number and this one too.", "I told you never to call me.",
)
A_LIMIT = ("Don't call me after nine.", "Don't call me before ten.", "Don't call me on Sundays.", "Please don't call me after 9 pm.")
ABOUT_THIS_NUMBER = (
    "Remove my number.", "Don't call this number again.", "Stop all calls.", "Don't call me on this number or any other.",
    "Remove my number from your list and from the other role.", "Please remove my number and add this new number instead.",
    "Remove me from the list.", "Don't call me again.", "Don't call my office number or this one, stop calling me.",
    "Remove my number from the sales list.", "Take my name off the calling list.", "Don't call me for any role.",
    "Take me off the other role and stop calling me.", "Take me off this job's calling list.", "Remove my number from this job.",
    "Don't call on that number again, or this one.", "Are you going to stop calling me? I said stop.",
)


class NotAStop(unittest.TestCase):
    def setUp(self):
        self.gate = inbound.inbound_reader(agent.classify_answer_text)

    def during(self, text):
        return phone.classify_inbound_midcall_withdrawal(text, shared=agent.classify_answer_text)

    def check(self, texts, *, gate, during):
        for text in texts:
            with self.subTest(text=text, at="gate"):
                (self.assertEqual if gate else self.assertNotEqual)(self.gate(text), STOP)
                if not text.startswith("Haan"):
                    self.assertNotEqual(self.gate(text), phone.CLASSIFY_HUMAN)
            with self.subTest(text=text, at="during"):
                self.assertIn(self.during(text), during)

    def test_keep_my_number_in_every_hindi_verb_form(self):
        self.check(HINDI_KEEP, gate=False, during=(None,))
        self.check(HINDI_REMOVE, gate=True, during=(STOP, CHECK))

    def test_a_denial_and_a_question_are_asked_about(self):
        self.check(DENIALS, gate=False, during=(None,))  # no order and no doubt: the call goes on
        self.check(WILL_YOU, gate=False, during=(CHECK,))
        self.check(REAL_ORDERS, gate=True, during=(STOP, CHECK))

    def test_an_answer_about_their_work_is_no_denial(self):
        for text in ("I never asked them to stop calling customers.", "I didn't ask them to stop calling.",
                     "I never told the client not to call.", "I did not ask them to cancel the interview."):
            self.assertIsNone(self.during(text), text)

    def test_the_reply_to_the_check_question_is_no_stop_either(self):
        def reply(text):
            return phone.classify_unsure_confirm_reply(text, self.during(text), agent.classify_answer_text)
        for text in DENIALS + WILL_YOU + ABOUT_SOMETHING_ELSE + A_LIMIT + HINDI_KEEP:
            with self.subTest(text=text):
                self.assertNotEqual(reply(text), phone.WITHDRAWAL_REPLY_STOP)
                self.assertNotEqual(reply("No, " + text), phone.WITHDRAWAL_REPLY_STOP)
                if text not in HINDI_KEEP:
                    self.assertEqual(reply("Carry on. " + text), phone.WITHDRAWAL_REPLY_CONTINUE)
        for text in ("Yes, stop calling me.", "Remove my number.", "Stop calling me.",
                     "Take me off the other role and stop calling me."):
            self.assertEqual(reply(text), phone.WITHDRAWAL_REPLY_STOP, text)

    def test_a_yes_to_the_check_question_is_the_stop_whatever_it_names(self):
        def reply(text):
            return phone.classify_unsure_confirm_reply(text, self.during(text), agent.classify_answer_text)
        for text in ("Yes, stop calling that number.", "Yes. Take me off your job list.", "Yes, take me off that role and your list.",
                     "Yes, stop calling my office number.", "Stop. Take me off the other role.", "Haan, don't call my old number.",
                     "Yes, don't call me after nine."):
            self.assertEqual(reply(text), phone.WITHDRAWAL_REPLY_STOP, text)
        for text in ("Yes, carry on, but don't call me after nine.", "Yes, I never told you to stop calling.", "No, don't call my office number."):
            self.assertNotEqual(reply(text), phone.WITHDRAWAL_REPLY_STOP, text)

    def test_a_stop_before_the_questions_is_one_in_reply_to_the_check_question(self):
        def reply(text):
            return phone.classify_unsure_confirm_reply(text, self.during(text), agent.classify_answer_text)
        for text in ("Yes, just take me off that job.", "Yes, I want you to take me off this job.", "Okay, take me off that role.",
                     "Take me off this job.", "Take my name off this role.", "Haan, mujhe is job se hata do.", "Mujhe is role se nikal do.", "Haan, is job se nikal do mujhe.",
                     "Haan ji, mera naam is job se hata dijiye.", "हाँ, मुझे इस जॉब से हटा दो।", "Then remove me from this position.",
                     "Don't call my office number or this one.", "Stop calling my mother's number and mine."):
            with self.subTest(text=text):
                self.assertEqual(self.gate(text), STOP)
                self.assertEqual(reply(text), phone.WITHDRAWAL_REPLY_STOP)
                self.assertNotEqual(reply("Carry on. " + text), phone.WITHDRAWAL_REPLY_STOP)
        for text in ("The customer told me to take him off that job.", "Customers said stop calling me all day.", "Unhone bola mujhe is job se hata do.",
                     "Mujhe doosri job se hata do.", "Mujhe pichli job se nikal diya tha.", "No, take me off the other role."):
            with self.subTest(text=text):
                self.assertNotEqual(reply(text), phone.WITHDRAWAL_REPLY_STOP)

    def test_the_end_of_this_call_is_not_the_end_of_all_calls(self):
        for text in ("Are you going to stop the call?", "Are you going to end the call now?", "Are you going to end this call?"):
            self.assertNotEqual(self.gate(text), STOP, text)

    def test_a_story_during_the_questions_is_no_order(self):
        for text in ("I had to change my phone last month.", "I would delete the old number and update the CRM.",
                     "I'd call the customer, delete the old number and update the CRM.", "We had to remove the old number from the system."):
            self.assertIsNone(self.during(text), text)
        for text in ("Remove my old number.", "I want you to remove my old number.", "Can you remove my old number?"):
            self.assertEqual(self.during(text), CHECK, text)

    def test_hindi_not_interested_beside_not_now_is_a_stop(self):
        self.check(HINDI_NOT_INTERESTED, gate=True, during=(STOP, CHECK))
        self.check(STAYS_NO_STOP, gate=False, during=(None, phone.MIDCALL_DECLINE))

    def test_an_order_about_something_else_is_asked_about(self):
        self.check(ABOUT_SOMETHING_ELSE + A_LIMIT, gate=False, during=(CHECK,))
        self.check(ABOUT_THIS_NUMBER, gate=True, during=(STOP, CHECK))
        self.assertEqual(self.gate("Don't call me on this number again, call my other number."), STOP)
        self.check(MAY_BE_OURS, gate=True, during=(STOP, CHECK))
        for text in ("I don't call after nine at night.", "We never call customers before ten.", "I don't call on Sundays.",
                     "He told me don't call me on Sundays.", "The client said don't call me after nine."):
            self.assertIsNone(self.during(text), text)


if __name__ == "__main__":
    unittest.main()
