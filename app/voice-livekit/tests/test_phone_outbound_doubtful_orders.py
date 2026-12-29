"""Orders on a call we make that concern something else, and those that do not.

Before the questions the stop wins: a turn is no stop only when it plainly
speaks of another role or number, certain hours, or asks what we will do.
During the questions a doubtful one gets the check question.
"""

from __future__ import annotations

import unittest

import agent as agent_mod
import phone

#: No stop before the questions, never a sure one during them.
ELSEWHERE = (
    "Take me off the old role please.", "Remove my name from the previous application.", "Remove me from the other job's list.",
    "Take my name out of my old application.", "Please delete my office number.", "Don't call me on my work number.",
    "Stop calling my old number.", "Don't call the landline.", "Remove my previous number from your system.",
)
HOURS = ("Don't call me after eight.", "Don't call me before eleven.", "Please don't call me on Saturdays.", "Never call me at night.")
NOT_NOW = ("Could you not call me now?", "Can you please not call me today?")
WILL_WE = (
    "Will you delete my number after the call?", "Are you going to remove my name after this?",
    "Will you take me off the list after the interview?", "Are you going to block me after this?",
)
DENIED = (
    "I never told you to delete my number.", "I didn't ask you to stop calling.", "We never said stop calling us.",
    "Maine kabhi nahi kaha ki call mat karo.", "Maine nahi bola number delete karo.",
    "I never gave you an order to delete my name.", "We never instructed you to delete my name.", "I never asked for my number to be deleted.", "We didn't make any request to remove our number.",
)
OUR_LIST_TOO = (
    "Take me off the previous role and off your calling list.", "Remove me from the other position, and the list too.",
    "Remove my name from the old application as well as your database.", "Drop me from the former role and from your records.",
    "Take me off the second job's list and yours.", "Mujhe pichli job se hata dijiye aur aapki list se bhi.",
)
KEEP = (
    "Mera naam list se mat nikaliye.", "Mera number delete nahi karna hai.", "Number hatana mat.", "Mera naam nahi hatana please.",
    "Mera number block mat kijiyega.", "Don't unsubscribe me.", "I do not want to be taken off your list.", "मेरा नाम मत हटाइए।", "मेरा नंबर डिलीट नहीं करना है।",
)
#: A stop before the questions, and at least asked about during them.
ORDERS = (
    "Take me off that job.", "Remove me from the sales role.", "Take me off the night shift list.",
    "Don't call my old number or this one.", "Delete my old number and mine too.", "Take me off the other role and all your lists.",
    "Remove my office number and this number.", "Don't call me after eight, don't call me at all.",
    "Stop calling my work number and stop calling me.", "I told you never to call me again.",
    "Are you going to delete my number? Delete it now.", "I never asked for this, remove my number.",
    "Interested nahi hoon, abhi phone mat karo.", "Mujhe interest nahi hai, abhi call mat karna.",
    "मुझे इंटरेस्ट नहीं है, अभी फोन मत करो।",
    "I didn't tell you to call me, stop calling.", "Maine nahi bola phone karo, phone mat karo.",
    "Humne kab bola call karne ko, number delete karo.",
    "Are you going to stop ringing me?", "Are you ever going to stop calling this number?", "Will you stop these calls?",
    "If possible, don't ring me again.", "If you can, remove my number.", "Don't call me a second time please.",
    "I would like to be on the do not call list.", "You said it takes one minute, stop calling me.",
    "I was told nobody would call, don't call me again.",
)
#: A threat, a last warning, "I've told you so many times": both directions.
WARNINGS = (
    "Don't you dare ring me again.", "You dare not call me again.", "Call me again and I will go to the police.",
    "Call this number once more and I will report you.", "One more call from you and I am going to the police.",
    "Final warning, do not call me.", "This is my last warning, no more calls.", "If you call again I'm going to report it.",
    "I've told you five times not to call.", "I have told you at least ten times not to call this number.",
    "We've asked you so many times not to call us.", "I told your people a hundred times to stop calling.",
    "How many times do I have to tell you to stop calling?", "How many times must I say don't call me?",
    "Khabardar jo phir call kiya.", "Agar dobara call kiya toh main police mein complaint karunga.",
    "Paanch baar bola hai call mat karo.", "Call karne ki himmat mat karna dobara.",
)
#: The same words with another meaning.
NO_WARNINGS = (
    "Call me again after five.", "Call me once more and I will pick up.", "If you call again in the evening I will answer.",
    "I have told you twice, my notice period is thirty days.", "I told him five times not to call the client.",
    "How many times do I have to call you people?", "Next time call me on WhatsApp.", "One more call and I am done with my target.",
    "My last warning was in 2019.", "Last time I spoke to your colleague.",
)
#: During the questions these are answers about their work.
WORK = (
    "I don't call anybody after eight.", "We never call customers on Saturdays.", "The client told me to take her off the old list.",
    "I never asked them to delete the number.", "He said don't call me before eleven.",
)
ASKED = (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE)


#: Asked of us, and wanted done.
WANTED = (
    "Can't you remove my number?", "Why won't you just delete my name?", "Why haven't you removed my number?",
    "Have you erased my number? Erase it now.", "Did you take my name off the list? Please remove it.",
)
#: The last sentence is the order, and nobody else is named as the speaker.
AT_THE_END = (
    "Look, my train is here, the kids are crying, don't ring me again, okay?",
    "I sold insurance in Nagpur. The branch shut. I have settled now. Don't call me again.",
    "The last round went well. Nobody wrote back. I have had enough. Remove my number, please.",
)
TOLD = (
    "Client bolta hai, mujhe phone mat karo.", "The usual objection is remove my number.",
    "The parent said, don't call me again.", "A lead tells me, remove my number.", "The first client told me, stop calling me.",
)


class TestDoubtfulOrdersOnACallWeMade(unittest.TestCase):
    def gate(self, texts, stop):
        for text in texts:
            with self.subTest(text, at="gate"):
                self.assertEqual(agent_mod._gate_words_are_a_stop(text), stop)
                if not stop:
                    self.assertNotEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_OPT_OUT)

    def during(self, texts, wanted):
        for text in texts:
            with self.subTest(text, at="questions"):
                self.assertIn(phone.classify_outbound_midcall_withdrawal(text), wanted)

    def test_a_request_beside_other_words_gets_the_question(self):
        for text in WANTED + AT_THE_END:
            with self.subTest(text):
                self.assertEqual(phone.classify_outbound_midcall_withdrawal(text), phone.MIDCALL_UNSURE)
        for text in TOLD + ("Did you delete my old application?", "Have you removed the first question?"):
            with self.subTest(text):
                self.assertIsNone(phone.classify_outbound_midcall_withdrawal(text))

    def test_will_you_remove_my_number_is_an_order_before_the_questions(self):
        for text in ("Will you remove my name?", "Would you erase my number?", "Hello, will you delete my number?"):
            with self.subTest(text):
                self.assertEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_OPT_OUT)
        for text in WANTED[-2:]:
            with self.subTest(text):
                self.assertTrue(agent_mod._gate_words_are_a_stop(text))
                self.assertTrue(agent_mod._gate_words_are_a_stop(text, inbound=True))

    def test_something_else_is_asked_about(self):
        self.gate(ELSEWHERE + HOURS + WILL_WE + DENIED, False)
        self.during(ELSEWHERE + HOURS + WILL_WE, (phone.MIDCALL_UNSURE,))

    def test_they_never_ordered_it_and_the_call_goes_on(self):
        """The check question would make a stop of a hang-up."""
        self.during(DENIED, (None,))
        for text in DENIED:
            with self.subTest(text, inbound=True):
                self.assertIsNone(phone.classify_inbound_midcall_withdrawal(text, shared=agent_mod.classify_answer_text))
                self.assertFalse(agent_mod._gate_words_are_a_stop(text, inbound=True))
        for text in ("I never told you to stop calling, but now delete my number.", "I never asked you to call. Delete my name."):
            with self.subTest(text):
                self.assertIsNotNone(phone.classify_outbound_midcall_withdrawal(text))
                self.assertTrue(agent_mod._gate_words_are_a_stop(text))

    def test_a_reproach_about_the_calls_and_stop_it(self):
        for text in ("You people keep ringing me, please stop it.", "Your team calls me every day. Just stop this.", "You always phone me at night, stop it."):
            for inbound in (False, True):
                with self.subTest(text, inbound=inbound):
                    self.assertTrue(agent_mod._gate_words_are_a_stop(text, inbound=inbound))
            self.during((text, "Block my number from your side."), (phone.MIDCALL_UNSURE, phone.MIDCALL_OPT_OUT))
            self.assertIsNotNone(phone.classify_inbound_midcall_withdrawal(text, shared=agent_mod.classify_answer_text))
        for text in ("The customer said you keep calling me, stop it.", "You keep asking the same question, stop it.",
                     "If you keep calling people daily they say stop it.", "There is noise, please stop it."):
            with self.subTest(text):
                self.assertFalse(agent_mod._gate_words_are_a_stop(text))
                self.assertIsNone(phone.classify_outbound_midcall_withdrawal(text))

    def test_an_explicit_wish_in_longer_words_is_asked_about(self):
        wanted = (phone.MIDCALL_UNSURE, phone.MIDCALL_OPT_OUT)
        for text in (
            "Mera naam aur number aapke record se hata dijiye.", "Apni list se mera number nikaal do.", "मेरा नंबर आपके सिस्टम से हटा दीजिए।",
            "Roz call aata hai, ise band karo.", "Itne phone aate hain, please band kijiye.", "रोज कॉल आता है, इसे बंद करो।",
            "Please make sure nobody from your company contacts me again.", "Ask your team to stop calling me.", "No one from your office should phone me.",
            "I get calls from you daily and I want it to stop.", "Your calls come every day, this has to stop.",
            "Don't contact me about vacancies again.", "Mujhe koi baat nahi karni, number delete karo.", "When I say don't call me, I mean it.",
        ):
            with self.subTest(text):
                self.assertIn(phone.classify_outbound_midcall_withdrawal(text), wanted)
                self.assertIn(phone.classify_inbound_midcall_withdrawal(text, shared=agent_mod.classify_answer_text), wanted)
        for text in (
            "Customers say mera naam list se nikaal do.", "Grahak kehta hai roz phone aata hai, band karo.", "There is noise, band karo.",
            "Beta, music band karo.", "I want this course to end soon.", "Make sure nobody from your team calls me after nine.",
            "Nobody from your team calls me back.", "Tell your team not to call me before ten.", "I got calls every day and I wanted it to stop so I left that job.",
            "Mera number list se mat hatana.", "I told my team not to call them again.", "Roz customers ke phone aate the, phir woh band ho gaya.",
        ):
            with self.subTest(text):
                self.assertIsNone(phone.classify_outbound_midcall_withdrawal(text))
                self.assertIsNone(phone.classify_inbound_midcall_withdrawal(text, shared=agent_mod.classify_answer_text))

    def test_another_number_in_hindi_is_no_stop(self):
        """The rule for "don't call my old number", in Hindi and mixed."""
        for text in (
            "Mere purane number par call mat karna, yahi number theek hai.", "Doosre number pe phone mat karo, isi pe karo.",
            "Office wale number pe call mat kijiye, yeh mera personal hai.", "Ghar ke number pe mat call karo, mummy uthati hain.",
            "Purana number hata do, naya wala yeh hai.", "Us number pe phone mat karo.", "Landline pe call mat karo.",
            "Old number pe call mat karo, this one is correct.", "Woh wala role ke liye call mat karo, yeh wala chahiye.",
            "Dukaan ke number par phone mat kijiye.", "Purane number pe call mat karo, is pe bhi kar sakte ho.",
            "मेरे पुराने नंबर पर कॉल मत करना, यही ठीक है।",
        ):
            for inbound in (False, True):
                with self.subTest(text, inbound=inbound):
                    self.assertFalse(agent_mod._gate_words_are_a_stop(text, inbound=inbound))
            self.assertNotEqual(phone.classify_outbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)
            self.assertNotEqual(phone.classify_inbound_midcall_withdrawal(text, shared=agent_mod.classify_answer_text), phone.MIDCALL_OPT_OUT)
        for text in (
            "Is number pe call mat karo.", "Mere number pe phone mat karo.", "Mere dono number pe call mat karo.",
            "Purane number pe bhi aur is number pe bhi call mat karo.", "Kisi bhi number pe call mat karo.",
            "Call mat karo, purana number bhi delete karo.", "Purane number pe call mat karo aur is number pe bhi mat karo.",
            "Purana number hata do aur mujhe call mat karo.", "Is purane number pe call mat karo.", "Purane number pe call mat karo. Mera number delete karo.",
            "पुराने नंबर पर कॉल मत करना, इस पर भी मत करना।",
        ):
            for inbound in (False, True):
                with self.subTest(text, inbound=inbound):
                    self.assertTrue(agent_mod._gate_words_are_a_stop(text, inbound=inbound))

    def test_whoever_says_which_number_to_use_does_not_stop_us(self):
        for text in (
                "Pehle wale number pe call mat karo, yeh naya hai.", "Purana number band ho gaya hai, us par call mat karna.",
                "Papa ke number pe call mat karo, mere number pe karo.", "Papa ke number pe call mat karo mere number pe karo.",
                "Mujhe papa ke number pe call mat karo, mere number pe karo.", "Mummy ke phone pe call mat karo, yahi number sahi hai.",
                "Papa ke number pe call mat karo, mobile pe karo.", "Papa ke number pe call mat karo, this one is correct.",
                "Don't call on my father's number, mere number pe karo."):
            with self.subTest(text):
                for inbound in (False, True):
                    self.assertFalse(agent_mod._gate_words_are_a_stop(text, inbound=inbound))
                self.assertNotEqual(phone.classify_outbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)
                self.assertNotEqual(phone.classify_inbound_midcall_withdrawal(text, shared=agent_mod.classify_answer_text), phone.MIDCALL_OPT_OUT)
        for text in (
                "Purane number pe call mat karo, is number pe bhi mat karo.", "Call mat karo, mere number pe mat karo.",
                "Papa ke number pe call mat karo, mere number pe bhi mat karo.", "Call mat karo, yeh number delete karo.",
                "Mujhe call mat karo, theek hai?", "Mujhe call mat karo, yeh number sahi hai.", "Yahan call mat karo, yeh number sahi hai.",
                "Is number pe call mat karo, yeh naya hai.", "Is number pe call karna band karo.", "Don't call me again, this number is correct.",
                "Papa ke number pe call mat karo, mere number pe karo, aur mera number list se hata do.",
                "Mere number pe call mat karo, isi number pe message karo."):
            for inbound in (False, True):
                with self.subTest(text, inbound=inbound):
                    self.assertTrue(agent_mod._gate_words_are_a_stop(text, inbound=inbound))

    def test_this_number_or_every_number_in_hindi_is_asked_about(self):
        for text in ("Kisi bhi number pe call mat karo.", "Isi number pe call mat karo.", "Mere dono number pe call mat karo.",
                     "Yeh number hata do."):
            with self.subTest(text):
                self.assertEqual(phone.classify_outbound_midcall_withdrawal(text), phone.MIDCALL_UNSURE)
                self.assertIsNotNone(phone.classify_inbound_midcall_withdrawal(text, shared=agent_mod.classify_answer_text))

    def test_our_list_beside_the_old_role_is_a_stop(self):
        for text in ("Take me off the old role but not off your list.", "Take me off the old role and put me on the list for this one."):
            self.assertFalse(agent_mod._gate_words_are_a_stop(text), text)
        for text in OUR_LIST_TOO:
            for inbound in (False, True):
                with self.subTest(text, inbound=inbound):
                    self.assertTrue(agent_mod._gate_words_are_a_stop(text, inbound=inbound))
            self.during((text,), (phone.MIDCALL_UNSURE, phone.MIDCALL_OPT_OUT))

    def test_keep_my_number_is_nothing(self):
        self.gate(KEEP, False)
        self.during(KEEP, (None,))
        self.gate(NOT_NOW, False)

    def test_the_stop_wins(self):
        self.gate(ORDERS, True)
        self.during(ORDERS, ASKED)

    def test_a_warning_is_a_stop_in_both_directions(self):
        self.gate(WARNINGS, True)
        self.during(WARNINGS, ASKED)
        for text in WARNINGS:
            with self.subTest(text, at="inbound"):
                self.assertTrue(agent_mod._gate_words_are_a_stop(text, inbound=True))
                self.assertIn(phone.classify_inbound_midcall_withdrawal(text), ASKED)
        self.gate(NO_WARNINGS, False)
        self.during(NO_WARNINGS, (None,))

    def test_answers_about_their_work(self):
        self.during(WORK, (None,))

    def test_the_reply_to_the_check_question(self):
        """About something else, it is no "stop" to our question either."""
        for text in ELSEWHERE + HOURS + WILL_WE + DENIED + KEEP:
            with self.subTest(text):
                self.assertNotEqual(phone.classify_unsure_confirm_reply(
                    text, phone.classify_outbound_midcall_withdrawal(text)), phone.WITHDRAWAL_REPLY_STOP)
        for text in ("Yes, stop calling me.", "Remove my number.", "Take me off the other role and stop calling me.",
                     "Don't ring my work number or this one.", "Delete my old number and mine as well."):
            with self.subTest(text):
                self.assertEqual(phone.classify_unsure_confirm_reply(
                    text, phone.classify_outbound_midcall_withdrawal(text)), phone.WITHDRAWAL_REPLY_STOP)


if __name__ == "__main__":
    unittest.main()
