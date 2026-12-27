"""M065: turns that only look like "stop calling me", and recordings of people
who are not the candidate.

A false stop blocks a number for good, so the words alone decide a stop only
when nothing in the turn speaks against it; the judge or the next sentence can
still catch the rest. Synthetic people only.
"""

from __future__ import annotations

import ast
import functools
import pathlib
import re
import time
import unittest

from tests import gate_replay as _gr  # noqa: F401 — installs the SDK stub first
from tests.test_phone_inbound_gate import CLOSED, DEFER, InboundGate as _Gate

import agent as agent_mod  # noqa: E402
import gate_judge  # noqa: E402
import phone  # noqa: E402
import phone_inbound as inbound  # noqa: E402

read = inbound.inbound_reader(agent_mod.classify_answer_text)
midcall = phone.classify_inbound_midcall_withdrawal


class Readers(unittest.TestCase):
    #: Another time, another phone, now after all, or the words in another sense.
    NOT_FOR_GOOD = (
        "No, don't call me later, now is fine.", "Don't call me for an hour, I'm driving.",
        "Don't call me until six.", "Stop, don't call back later, we can talk now.",
        "Don't call me again, let's talk now.", "Do not call me for two days.", "Don't call me this week.",
        "Don't call on weekdays.", "I don't want any call right now.", "Don't call me, you know, right now.",
        "Don't call me please on my office number.", "Don't call me again please tonight.",
        "Stop calling me please right now, I'm in a meeting.", "Don't call me at this moment please.",
        "Abhi baat karo, baad mein call mat karna.", "Dobara call mat karna, abhi baat karo.",
        "Kal call mat karna, abhi theek hai.", "Shaam tak call mat karna.", "Raat ko call mat karo.",
        "बाद में कॉल मत करना, अभी बात करो.", "कॉल मत काटो.", "Did you remove my number?",
        "Don't call this a scam, I was only asking.", "Don't call me, I will call you back in the evening.",
        "Don't call me on this phone, use my other number.", "Stop calling and tell me what you want.",
        "Don't call me again and again, tell me now.", "Don't ring me during class.", "Never stop calling me.", "Don't call me so early.",
    )
    STOPS = (
        "Stop calling me.", "Don't call me.", "Don't call me again, I am driving.", "Stop calling me every day.",
        "Don't call me on this number.", "Yes it's me, I told you not to call me.",
        "Yes, this is she, and I want you to stop calling.", "Yes it's me and I don't want to get calls from you people.",
        "Would you please not call me again?", "If you call again I will complain to the police.",
        "Don't you dare call me again.", "Don't call me. I will call the police.", "Mujhe call mat kiya karo.", "Band karo mujhe call karna.",
        "Mera number apni list se hata dijiye.", "मुझे कॉल मत किया करो.", "कृपया मुझे कॉल न करें.",
        "मेरा नंबर हटा दीजिए.", "कॉल करना बंद कीजिए.",
    )
    #: In the questions: said to us, though the sentence also tells something.
    STOPS_IN_THE_QUESTIONS = (
        "You told me it was one question, stop calling me now.", "You said two minutes. Remove my number.",
        "You promised to call once, don't call me again.", "I was told this takes two minutes, stop calling me.",
        "I said no yesterday, don't call me again.", "Honestly, I am tired of this, please stop calling me.",
        "I am not interested please stop calling me.", "This is the fourth call this week, stop calling me.",
        "My answer is no, and please remove my number.", "I don't like talking to a robot, stop calling me.",
    )
    #: In the questions: what customers say, with and without a "said".
    THEIR_WORDS = (
        "The first thing I heard every day was please don't call me again.",
        "Picked up and straight away don't call me again and cut.",
        "Next person don't call me again, and the next one the same.",
        "Every second call is don't call me again.", "Ten calls, eight of them stop calling me.",
        "You get a lot of stop calling me and you smile and go on.",
        "The usual answer is don't call me again.", "Don't call me again is the line I know best.",
        "Stop calling me means they are busy, I try after a month.", "He shouted stop calling me and hung up.",
        "Rejection, like don't call me again, does not hurt me.", "Some block my number.",
        "Never ring twice in one day.", "I hate to be called a telecaller.",
        "So the lady goes, don't call me again, and I go, sure ma'am.",
        "In edtech you face please don't call me again from morning to night.",
        "Honestly the job is ninety percent stop calling me and ten percent sales.",
        "Do not call me, that is the harshest one I got.", "Phone uthaya aur seedha call mat karo aur kaat diya.",
        "एक ग्राहक ने कहा कि मुझे कॉल मत करो और फोन काट दिया.",
    )

    def test_nothing_is_blocked_for_a_wish_about_time(self):
        for text in self.NOT_FOR_GOOD:
            with self.subTest(text=text):
                self.assertNotEqual(read(text), phone.CLASSIFY_OPT_OUT)
                self.assertNotEqual(midcall(text), phone.MIDCALL_OPT_OUT)

    def test_a_plain_order_counts_before_and_during_the_questions(self):
        for text in self.STOPS:
            with self.subTest(text=text):
                self.assertEqual(read(text), phone.CLASSIFY_OPT_OUT)
                self.assertIn(midcall(text), (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE))
        for text in self.STOPS_IN_THE_QUESTIONS:
            with self.subTest(text=text):
                self.assertIn(midcall(text), (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE))

    def test_customers_words_are_no_order(self):
        for text in self.THEIR_WORDS:
            with self.subTest(text=text):
                self.assertNotEqual(midcall(text), phone.MIDCALL_OPT_OUT)

    def test_a_story_from_a_sales_job_gets_no_question(self):
        shared = agent_mod.classify_answer_text
        for text in ("When a customer says don't call me, I note it and move on.", "My last job was calling people who had asked us to stop calling.",
                     "Customer bolte the phone mat karo, main phir bhi mail karti thi.", "People often say take me off your list, that is normal in sales.",
                     "Once a lady shouted, stop calling me, and I apologised.", "They told me never call this number again, so we marked it.",
                     "If somebody says remove my number, I open a ticket.", "I convince them even when they say stop calling.",
                     "Many customers said delete my number and I deleted it the same day.", "ग्राहक बोलते हैं मुझे कॉल मत करो, मैं माफी मांगता हूँ।"):
            with self.subTest(text=text):
                self.assertIsNone(phone.classify_inbound_midcall_withdrawal(text, shared=shared))
        for text in ("He told me you'd stop. Don't call me again.", "My husband is angry, he says stop calling this number.",
                     "Mummy bol rahi hai is number pe phone mat karo.", "They told me to say: take me off the list.",
                     "Everyone tells you the same, stop calling us.", "People say you never stop. Take me off your list.",
                     "My parents say don't call this number.", "Clients say don't call me, and please don't call me either.",
                     "People say remove my number and nobody does it, remove mine.", "If a person says stop calling, why do they still call?",
                     "When people say never call again they mean it. Never call me again.", "People in my house say stop calling."):
            with self.subTest(text=text):
                self.assertIsNotNone(phone.classify_inbound_midcall_withdrawal(text, shared=shared))

    def test_now_is_fine_leads_out_of_the_call_back_talk(self):
        for text in ("Abhi hi kar lo, theek hai.", "Leave it, do it now only.", "No need, let's do it now.",
                     "We can do it right now."):
            with self.subTest(text=text):
                self.assertTrue(inbound.takes_the_call_now(text))
        for text in ("Yes, go ahead.", "Not now.", "At five, now I'm busy.", "Now? No.", "Kya, abhi?", "Abhi free nahi hoon",
                     "Yes, tomorrow at three, not now.", "Now is not a good time", "We can't do it now"):
            with self.subTest(text=text):
                self.assertFalse(inbound.takes_the_call_now(text))
        self.assertIsNone(read("No need to call back, now is fine."))

    def test_a_driver_is_busy_with_the_judge_down(self):
        for text in ("Socha call back kar doon, lekin abhi gaadi chala rahi hoon.",
                     "Haan, socha call back karun, but abhi meeting mein hoon.", "Abhi meeting mein hoon."):
            for judged in (False, True):
                with self.subTest(text=text, judged=judged):
                    self.assertTrue(inbound.wants_another_time(
                        text, judged_busy=judged, read_as_callback=read(text) == phone.CLASSIFY_CALLBACK_REQUESTED))

    def test_who_said_that_they_are_somebody_else(self):
        for text in ("Nobody called Priya lives here, stop phoning.", "There is no Priya here, don't call.",
                     "I am not Priya, stop calling me.", "I don't know any Priya.", "Her father.", "Father speaking.",
                     "I'm his father, please end this call.", "This is Ravi.", "Sorry, wrong number.", "She is at work.",
                     "Priya's husband here."):
            with self.subTest(text=text):
                self.assertTrue(inbound.says_somebody_else(text, "Priya"))
        for text in ("Stop calling me.", "No, stop calling me.", "No.", "Bye.", "", "Sorry?", "I got a missed call.",
                     "I'll give her the phone.", "Who is Priya?", "Is this a wrong number?", "I thought this was a wrong number.",
                     "No, I don't want to be recorded.", "My mother is sick, call me tomorrow.", "This is urgent.",
                     "My friend told me about it.", "Haan bhaiya, boliye.", "No idea.", "Priya aunty speaking.", "I'm driving."):
            with self.subTest(text=text):
                self.assertFalse(inbound.says_somebody_else(text, "Priya"))


class NotAStop(unittest.TestCase):
    """Before the questions a false stop blocks the number for good."""

    def test_to_call_is_to_name_something(self):
        for text in ("Don't call this a wrong number.", "Don't call it a wrong number, I'm Priya.",
                     "You can't call this a wrong number.", "Never call that a wrong number."):
            with self.subTest(text=text):
                self.assertNotIn(read(text), (phone.CLASSIFY_OPT_OUT, phone.CLASSIFY_WRONG_NUMBER, phone.CLASSIFY_HUMAN))
        for text in ("Don't call this a wrong number, and don't call me again.", "Don't call me a second time.",
                     "Stop calling this wrong number.", "Do not call this number."):
            with self.subTest(text=text):
                self.assertEqual(read(text), phone.CLASSIFY_OPT_OUT)

    def test_speak_now_instead_of_calling_again(self):
        for text in ("Dobara call mat karna, abhi boliye.", "Phir se call mat karo, abhi baat karte hain.",
                     "Main free hoon, dobara call mat karna.", "Baad mein call mat karna, abhi baat karo.",
                     "दोबारा कॉल मत करना, अभी बोलिए.", "फिर कॉल मत करना, अभी बात करते हैं."):
            with self.subTest(text=text):
                self.assertNotIn(read(text), (phone.CLASSIFY_OPT_OUT, phone.CLASSIFY_REFUSED, phone.CLASSIFY_HUMAN))
                # An order behind the "now" is no yes either: the judge decides.
                self.assertEqual(inbound.takes_the_call_now(text), not text.startswith("Main free"))
        for text in ("Abhi busy hoon, call mat karo.", "Abhi baat nahi kar sakta, dobara call mat karna.",
                     "Main free nahi hoon, call mat karo.", "Dobara call mat karna."):
            with self.subTest(text=text):
                self.assertFalse(inbound.takes_the_call_now(text))
                self.assertEqual(read(text), phone.CLASSIFY_OPT_OUT)


class KeepMyNumber(unittest.TestCase):
    """"Don't delete my number" is the opposite of a stop."""

    KEEP = (
        "Please don't delete my number.", "Do not remove my number from your list.", "Don't take me off your list.",
        "Don't take my number off the list please.", "Please do not block my number.", "Don't remove my details.",
        "Don't put me on the do not call list.", "Please don't add my number to the do not call list.",
        "Do not stop calling me.", "Don't stop the calls.", "Please don't stop calling me, I need this job.",
        "Never delete my number.", "No, don't delete my number.", "Don't cancel my call.", "Do not unsubscribe me.",
        "Don't mark me as do not call.", "I don't want you to stop calling.", "I never said stop calling me.",
        "Don't you stop calling me.", "Please don't remove me.", "Do not take my name off.", "Don't lose my number.",
        "Call me again, don't delete my number.", "Please don't remove me from the list, I want this job.",
        "I don't want you to remove my number.", "You should not delete my number.", "No need to remove my number.",
        "I hope you won't remove my number.", "I hope you will not delete my number.", "Please make sure you don't delete my number.",
        "Sorry I missed your call, I hope you didn't delete my number.", "Hopefully you did not remove my name from the list.",
        "I was worried you would remove my number.", "I hope you don't delete my number.",
        "I'm afraid you deleted me.", "Don't tell me you removed my number.", "Umeed hai aapne mera number delete nahi kiya.",
        "Kahin aapne number hata to nahi diya.",
        "उम्मीद है आपने मेरा नंबर डिलीट नहीं किया",
        "कहीं आपने नंबर हटा तो नहीं दिया",
        "I hope you haven't removed my number.", "I hope nobody will delete my number.",
        "Mera number mat hatao.", "Mera number delete mat karna.", "Mera number delete mat karo.",
        "Mera number list se mat hatana.", "Call karna band mat karo.", "Call karna band mat karna please.",
        "मेरा नंबर मत हटाओ",
        "कॉल करना बंद मत करो",
        "नंबर डिलीट मत करना",
    )
    #: They deny it, ask about it, or give a reason first.
    NEVER_ASKED = (
        "I never asked you to remove me.", "I never told you to delete my number.", "I never wanted you to remove me.",
        "I didn't say delete it.", "I didn't ask to be removed.", "I never asked to be taken off your list.",
        "Who said I want to be removed?", "Who told you to delete my number?", "Who asked you to block me?",
        "When did I say delete my number?", "When did I ask you to remove me?", "Maine nahi bola number delete karo.",
        "Maine kabhi nahi kaha ki mera number hatao.", "Maine kab bola delete karne ko?",
        "Kisne bola mera number hatane ko?", "Mera number delete karne ko maine nahi bola.",
        "मैंने नहीं बोला नंबर डिलीट करो।", "मैंने कभी नहीं कहा कि मेरा नंबर हटाओ।", "मैंने कब कहा नंबर हटाने को?",
        "किसने बोला नंबर डिलीट करने को?", "Did you delete my number?", "Have you removed me from the list?",
        "Have you removed me?", "Had you deleted my number?", "Why did you delete my number?",
        "Why have you deleted my number?", "Why did you remove me from your list?", "Who blocked my number?",
        "Who deleted my number?", "Is my number deleted?", "Is my number blocked?", "Was I removed from the list?",
        "Am I blocked?", "Has my number been removed from your system?", "Have I been removed?",
        "Why did you stop calling me?", "Kya aapne mera number delete kar diya?", "Aapne mera number kyun hataya?",
        "Mera number kyun delete kiya?", "Mera number kisne block kiya?", "Aapne mera number delete kar diya kya?",
        "Mera number delete ho gaya kya?", "क्या आपने मेरा नंबर डिलीट कर दिया?", "मेरा नंबर क्यों हटाया?",
        "मेरा नंबर किसने ब्लॉक किया?", "I need this job so don't delete my number.",
        "I need this job don't delete my number.", "I am interested please don't remove my number.",
        "I'm very interested in the role don't remove me from the list.",
        "This job is important don't block my number.", "Main interested hoon number mat hatana.",
        "Mujhe job chahiye mera number delete mat karna.", "मुझे जॉब चाहिए नंबर मत हटाना।",
        "Hello, I missed your call, did you delete my number?",
    )
    #: The same shapes, and an order or a reminder all the same.
    BUT_THESE_ASK_US = (
        "Why don't you remove me?", "Why haven't you removed me?", "Why have you not removed me?",
        "Why didn't you delete my number?", "Can you remove me?", "Could you remove my number?",
        "Will you remove my number?", "Would you delete my number?", "Did you remove it? If not, do it now.",
        "Did you delete my number? Delete it now.", "Did you delete my number or not?",
        "Have you removed my number yet?", "Did you delete my number like I asked?",
        "I already told you to delete my number.", "I already told you to delete my number and you still have not.",
        "I asked you to remove me.", "I told you to stop calling me.",
        "I didn't ask you to call me, delete my number.", "I never asked for these calls, remove my number.",
        "I never said you can call me. Delete my number.", "I never asked you to call me delete my number.",
        "Maine bola tha number delete karo.", "Maine kitni baar bola number delete karo.",
        "Maine kab se bola number delete karo.", "Maine nahi bola call karne ko, number delete karo.",
        "Mera number kyun nahi hataya?", "Kya aap mera number delete kar sakte ho?", "Mera number delete kar do.",
        "Kya aapne mera number delete kiya ya nahi?",
        "Kya aapne delete kiya? Nahi to kar do, mera number delete karo.", "Who gave you my number? Delete it.",
        "Who gave you my number, remove me from your list.", "Who told you to call me? Stop calling me.",
        "मैंने बोला था नंबर डिलीट करो।", "मेरा नंबर क्यों नहीं हटाया?", "मेरा नंबर डिलीट कर दो।",
        "मैंने कब से बोला नंबर डिलीट करो।", "I am sick of this you don't remove my number.",
        "I told you people don't call me remove my number.", "I am busy don't call me delete my number.",
        "I am not interested remove my number.", "Did you delete my number? Stop calling me.",
        "Is my number deleted? Please delete it.", "This is the third time you still don't remove my number.",
    )
    #: (their words, before the questions and at a hang-up, during the questions)
    STILL = (
        ("Don't call me again, delete my number.", True, "opt_out"), ("Do not call me and remove my number.", True, "opt_out"),
        ("Please remove my number, don't call.", True, "opt_out"), ("Please don't call, remove my number.", True, "opt_out"),
        ("Remove my number from your list.", True, "opt_out"), ("Nahi, mera number delete karo.", True, "opt_out"),
        ("Mera number delete karo, call mat karo.", True, "opt_out"), ("Mera number hata do na.", True, "opt_out"),
        ("You don't remove my number, stop calling me.", True, "opt_out"),
        ("Please don't delete my number. Stop calling me.", True, "opt_out"),
        ("आप लोग कॉल करना बंद करो", True, "unsure"),
        ("I hope you delete my number.", True, "unsure"), ("I hope you will remove me now.", False, None),
        ("I hope you don't call me again.", True, "unsure"), ("I hope you didn't delete my number. Stop calling me.", True, "opt_out"),
        ("I never want you to call me again.", True, "opt_out"), ("I never want to hear from you again.", True, "opt_out"),
        ("I don't ever want a call from you again.", True, "opt_out"),
        ("Umeed hai aap mera number delete karoge.", True, "unsure"),
        ("I hope you remove my number.", True, "unsure"), ("I hope you will delete my number and stop calling me.", True, "unsure"),
        ("I hope you won't call me again, remove my number.", True, "unsure"),
        ("Why don't you just remove my number.", True, "unsure"), ("Why don't you stop calling me?", True, "unsure"),
        ("Don't you ever stop calling me?", True, "unsure"), ("You don't remove my number.", True, "unsure"),
        ("You did not remove my number.", True, "unsure"),
        ("Why don't you delete my number?", True, "unsure"),
        # As before: the judge reads these before the questions.
        ("Why won't you delete my number?", False, "unsure"),
        ("Can't you delete my number?", False, "unsure"), ("You never stop calling me.", False, "unsure"),
        ("I told you and they never remove it.", False, None), ("You still haven't deleted it.", False, None),
        ("Don't keep my number, delete it.", True, "unsure"),
    )

    def test_a_request_to_keep_them_is_no_stop_anywhere(self):
        for line in self.KEEP + self.NEVER_ASKED:
            for text in {line, line.rstrip(".").replace(",", "").lower()}:
                with self.subTest(text=text):
                    self.assertNotIn(read(text), (phone.CLASSIFY_OPT_OUT, phone.CLASSIFY_REFUSED))
                    self.assertFalse(agent_mod._inbound_stop_heard(text))  # unread words at a hang-up
                    # "I never told you to stop calling" is asked about, in the questions only.
                    self.assertNotIn(midcall(text), (phone.MIDCALL_OPT_OUT,) if inbound.ask_what_they_mean(text) else (
                        phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE))
                    self.assertNotEqual(
                        phone.classify_unsure_confirm_reply(text, midcall(text), agent_mod.classify_answer_text), phone.WITHDRAWAL_REPLY_STOP)

    def test_a_reminder_or_an_order_is_not_taken_for_a_question(self):
        for text in self.BUT_THESE_ASK_US:
            with self.subTest(text=text):
                self.assertIn(inbound.without_keep_requests(text), (text, "Stop calling me."))

    def test_an_order_or_a_complaint_reads_as_before(self):
        for text, stop, during in self.STILL:
            with self.subTest(text=text):
                self.assertEqual(read(text) == phone.CLASSIFY_OPT_OUT, stop)
                self.assertEqual(agent_mod._inbound_stop_heard(text), stop)
                self.assertEqual(midcall(text), during)
        self.assertEqual(inbound.without_keep_requests("Stop calling me."), "Stop calling me.")

    def test_the_rest_never_counts_as_a_yes(self):
        for text in ("Yes. Do not remove my number from your list.", "Yes, don't stop calling me.",
                     "Yes, I hope you won't remove my number."):
            self.assertIsNone(read(text))

    def test_why_would_you_stop_goes_on(self):
        for text in ("Why would you stop, ask me the next question.", "Why should we stop?", "Why are you stopping, carry on.",
                     "Don't stop calling me.", "Nahi, band mat karo.", "Call karna band mat karo."):
            with self.subTest(text=text):
                self.assertEqual(phone.classify_unsure_confirm_reply(text, midcall(text), agent_mod.classify_answer_text), phone.WITHDRAWAL_REPLY_CONTINUE)
        self.assertEqual(phone.classify_unsure_confirm_reply("Yes, stop.", None), phone.WITHDRAWAL_REPLY_STOP)

    def test_what_customers_say_beside_an_order_asks_first(self):
        for text in ("Don't call me again. I said sorry clearly.", "Stop calling me. Bye. I get this.",
                     "Not interested, not looking, don't call me again, this is what I get.",
                     "Stop calling me. I am busy. I am in a meeting. I got a job. All this."):
            with self.subTest(text=text):
                self.assertEqual(midcall(text), phone.MIDCALL_UNSURE)
        self.assertEqual(midcall("I told you, stop calling me."), phone.MIDCALL_OPT_OUT)


class HeardByTheSharedReader(unittest.TestCase):
    """What the reader of the calls WE make hears as a stop is never passed
    over on a call they made: a stop before the questions, at least the check
    question during them. `inbound.NO_STOP_AFTER_ALL` holds the exceptions."""

    ORDERS = (
        "Please do not call me after today.", "After today please don't call me again.",
        "Don't call me after today, thank you.", "Kindly do not contact me beyond today.",
        "Don't call me now or later, I'm not interested.", "I'm not interested now or later, don't call me again.",
        "Never ever call me again, not interested.", "Not now, not later, please don't call me.",
        "Not now and not later, stop calling me.", "Kindly remove my contact details from your database.",
        "I would request you to please remove my contact details from your database.",
        "Could you please delete my contact details from your records, thank you.",
        "I was polite until now, but don't call me again, I'm not joking.",
        "I have been polite till now but stop calling me. I'm not joking.",
        "He has left this company, don't call here again.",
        "She doesn't use this phone any more, please stop calling.", "He passed away, please don't call again.",
        "My son has gone abroad, don't call this number.", "I already got a job don't call me again.",
        "I found a job so please stop calling me.", "There's no point stop calling me.",
        "If possible please don't call me again.", "If possible remove my number from your list.",
        "Mujhe do not call list mein daal do.", "Please add me to the do not call list.",
        "From tomorrow don't call me.", "Don't call me from tomorrow.", "Until now I was nice, now stop calling me.",
        "Don't call me again. I am sick.", "Don't call me again; I am serious.",
    )

    #: A time belongs to "don't call me", never to "remove my number"; and with
    #: "not interested" beside it, "not now" is not about the moment.
    WHATEVER_THE_TIME = (
        "Okay now, and please remove my number.",
        "I'm free now, but please remove my number from your list after this.",
        "Now is fine. Please delete my number from your database.",
        "Yes, now is fine, but remove my number after that.", "I will call you later. Please remove my number.",
        "Talk later, and delete my number.", "Remove my number for now.",
        "Don't call me later or ever, remove me from the list.", "Take me off your list for two weeks.",
        "I'm driving now, delete my details later.", "Please block my number until next year.",
        "Put me on the do not call list from tomorrow.", "Call me later. No, remove my number.",
        "Can you remove my number later?", "Could you please delete my number after this call?",
        "I want you to remove my number today.", "You can delete my number now.", "Unsubscribe me for now.",
        "Abhi busy hoon, mera number delete kar do.", "Baad mein mera number list se hata dena.",
        "अभी बिजी हूं, मेरा नंबर हटा दो।", "बाद में मेरा नंबर डिलीट कर देना।",
        "Kal call mat karna, mera number list se hata do.",
        "I told you yesterday to remove my number, I am in a meeting.", "Erase my contact details, later is no good.",
        "Now is okay, but delete my number after this call.", "I am free now, but don't call me again after today.",
        "Abhi baat kar sakte hain, lekin uske baad mera number hata do.",
        "We can talk now, but take my number off your list tomorrow.", "I'm busy now, remove my number.",
        "I was sleeping until now, delete my number.", "Not today, and please remove my number from your list.",
        "I told you yesterday, remove my number.", "Don't call me now, I'm not interested.",
        "I'm not interested, don't call me now.", "Please don't call me now, I am not interested in this job.",
        "I am not interested, please don't call me later.", "Will you please remove my number?",
        "Will you delete my number please?", "Can you remove my number?", "Could you delete my number?",
        "Would you please remove my number?", "Will you stop calling me?",
        "I'm not asking you, I'm telling you, delete my number.",
        "I am not asking you to remove my number, I'm telling you to remove it.",
        "I am not saying anything, delete my number.", "I'm not saying it again, remove my number.",
    )
    NOT_ORDERED = (
        "Don't call me now, call me later.", "Don't call me today, tomorrow is fine.",
        "Now is fine, don't call me later.", "Please don't call me in the morning, evening is better.",
        "I'm driving, don't call me now.", "Don't remove my number, call me later.",
        "Please don't delete my number, I'm driving now.", "Did you delete my number? Call me later.",
        "Why did you remove my number, I am free now.",
        "I removed my number from the old CV, now is fine.", "I will delete my number from the other site later.",
        "Can you block a slot later?", "Block my calendar for tomorrow.", "Take my interview later.",
        "Take my name as Priya, now is fine.", "If you remove my number I will miss the call later.",
        "Please take my new number, call me later.", "Remove my number from my resume later.",
        "Customers say remove my number, I call later.", "Mera number delete mat karo, baad mein call karo.",
        "मेरा नंबर मत हटाओ, बाद में कॉल करो।", "Take my details later please.",
        "I have to take my mother out, call me later.", "Don't call me tomorrow, now is fine.",
        "Please don't call me before six, call me after that.", "Don't call me at work, call me in the evening.",
        "Abhi call mat karo, shaam ko karna.", "Don't call me later, let's talk now.",
        "No, don't call back, now is fine.", "I am free now but don't call me after six.",
        "I am not saying delete my number.", "I'm not saying remove me from the list.",
        "I'm not asking you to remove my number.", "I am not telling you to stop calling me.",
        "I did not say that you should delete my number.", "मैं नहीं बोल रहा कि नंबर डिलीट करो",
        "Main nahi bol raha ki number delete karo.", "Main ye nahi keh rahi hoon ki mera number hatao.",
        "I never said you should remove me from the list.",
    )
    #: Their own phone does it.
    NOT_US = ("My phone settings block the number, sorry.", "The app will block the number later.")
    WILL_YOU = (
        "Will you remove my number if I reschedule to later?",
        "Will you delete my number after this?", "Will you remove me from the list if I miss this?",
        "Will you block my number?", "Are you going to delete my number?",
    )

    def test_a_removal_is_an_order_whatever_the_time(self):
        for lines, ordered in ((self.WHATEVER_THE_TIME, True), (self.NOT_ORDERED, False)):
            for line in lines:
                for text in {line, re.sub("[.,!?\u0964]", "", line).lower()} if ordered else {line}:
                    with self.subTest(text=text):
                        self.assertEqual(read(text) == phone.CLASSIFY_OPT_OUT, ordered)
                        self.assertEqual(
                            self.during(text) in (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE), ordered)

    def test_a_phone_that_blocks_a_number_is_no_order(self):
        for text in self.NOT_US:
            self.assertIsNone(read(text))
        self.assertEqual(read("Delete the number from your list later."), phone.CLASSIFY_OPT_OUT)

    #: About this call or its sound, and the Hindi "not" behind the verb.
    OFF_THE_SPEAKER = (
        "Can you take me off speaker?", "Can you take me off hold?", "Please take me off hold.", "Take me off mute.",
        "Take me off the speaker please.", "Please take me off loudspeaker, I can't hear you.", "Take me off bluetooth.",
        "Can you take me off video?", "Take me off the headset.", "Take me off the line.", "Take me off the call.",
        "Take me off your speaker.", "Take me off hold and off speaker please.",
        "You put me on hold, take me off.", "I am on hold. Take me off please.", "I am on speaker, please take me off.",
        "number hatao mat", "Number hatao mat yaar.", "Mera number hatao mat please sir.",
        "\u0928\u0902\u092c\u0930 \u0939\u091f\u093e\u0913 \u092e\u0924 \u0928\u093e", "Mera number hatao mat.", "Number delete karo mat.", "\u0928\u0902\u092c\u0930 \u0939\u091f\u093e\u0913 \u092e\u0924",
        "\u092e\u0947\u0930\u093e \u0928\u0902\u092c\u0930 \u0921\u093f\u0932\u0940\u091f \u0915\u0930\u094b \u092e\u0924\u0964",
    )
    OFF_THE_LIST = (
        "Take me off your list.", "Take me off.", "Just take me off please.", "Take me off this thing, whatever list it is.",
        "Take me off speaker and take me off your list.", "You put me on hold, now take me off your list.",
        "Take me off hold and off your list.", "Take me off speaker and off your calling list.",
        "Take me off your phone.", "Take me off your phone contacts.", "Take me off the call sheet.",
        "Take me off your phone calls.", "You put me on hold, take me off everything.", "Take me off the call list.", "Take me off your phone list.", "Take me off hold. Remove my number.",
        "Mera number hata do na.", "Number hatao mat call karo", "Mera number hata do, mat karo call",
        "Number hatao mat ji call karo", "Number delete karo aur mat phone karo", "\u0928\u0902\u092c\u0930 \u0939\u091f\u093e\u0913 \u092e\u0924 \u0915\u0949\u0932 \u0915\u0930\u094b",
    )

    def test_off_the_speaker_is_not_off_the_list(self):
        for lines, ordered in ((self.OFF_THE_SPEAKER, False), (self.OFF_THE_LIST, True)):
            for line in lines:
                for text in {line, line.rstrip(".?\u0964").lower()}:
                    with self.subTest(text=text):
                        self.assertEqual(read(text) == phone.CLASSIFY_OPT_OUT, ordered)
                        self.assertNotEqual(read(text), phone.CLASSIFY_HUMAN)
                        self.assertEqual(agent_mod._inbound_stop_heard(text), ordered)
                        self.assertEqual(
                            self.during(text) in (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE), ordered)

    def test_will_you_is_a_question(self):
        for text in self.WILL_YOU:
            with self.subTest(text=text):
                self.assertNotEqual(read(text), phone.CLASSIFY_OPT_OUT)
                self.assertEqual(self.during(text), phone.MIDCALL_UNSURE)

    @staticmethod
    def during(text):
        return phone.classify_inbound_midcall_withdrawal(text, agent_mod.classify_answer_text)

    def test_every_order_is_heard(self):
        for line in self.ORDERS:
            for text in {line, line.replace(",", "").replace(".", "").lower()}:
                with self.subTest(text=text):
                    if agent_mod.classify_answer_text(text) == phone.CLASSIFY_OPT_OUT:
                        self.assertEqual(read(text), phone.CLASSIFY_OPT_OUT)
                    self.assertIn(self.during(text), (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE))

    def test_only_the_named_exceptions_are_passed_over(self):
        passed: dict[str, list[str]] = {"gate": [], "during": []}
        for text in _every_line():
            if agent_mod.classify_answer_text(text) != phone.CLASSIFY_OPT_OUT or (
                    inbound.without_keep_requests(text) != text):
                continue
            if read(text) != phone.CLASSIFY_OPT_OUT:
                passed["gate"].append(text)
            if self.during(text) not in (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE):
                passed["during"].append(text)
        self.assertGreater(len(_every_line()), 800)
        # Nothing outside the lists; the shared reader itself passes most of them over.
        self.assertEqual(sorted(set(passed["gate"]) - set(PASSED_BEFORE)), [])
        self.assertEqual(sorted(set(passed["during"]) - set(PASSED_DURING)), [])

    def test_the_session_reads_with_the_shared_reader(self):
        source = pathlib.Path(agent_mod.__file__).read_text(encoding="utf-8")
        self.assertIn("phone.classify_inbound_midcall_withdrawal, shared=classify_answer_text)", source)


@functools.lru_cache(maxsize=1)
def _every_line() -> tuple[str, ...]:
    """Every sentence written in the inbound tests: our lists of what people say."""
    lines = set()
    for path in pathlib.Path(__file__).parent.glob("test_phone_inbound*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                line = node.value.strip()
                if 3 < len(line) < 200 and " " in line and not re.search(r"[\\\\{}_\n\"]", line):
                    lines.add(line)
    return tuple(sorted(lines))


#: A name, a time, a phone, how they work, or now is fine: no stop on purpose.
_PASSED = (
    "Customers say remove my number, I call later.", "Do not call me Mrs Priya, call me Priya.",
    "Do not call me for two days.", "Don't call me Priya, it's Priyanka.",
    "Don't call me an expert, I am still learning.", "Don't call me at this moment please.",
    "Don't call me at work, call me in the evening.", "Don't call me for an hour, I'm driving.",
    "Don't call me later, let's talk now.", "Don't call me ma'am, just Priya.", "Don't call me ma'am, yes I'm Priya.",
    "Don't call me now, call later.", "Don't call me now, call me later.", "Don't call me now, call me tomorrow.",
    "Don't call me on this phone, use my other number.", "Don't call me so early.", "Don't call me this week.",
    "Don't call me today, tomorrow is fine.", "Don't call me today.", "Don't call me tomorrow, now is fine.",
    "Don't call me until six.", "Don't call me, I am driving.", "Don't call me, I will call you back in the evening.",
    "Don't call me, you know, right now.", "Don't call on weekdays.", "Don't call this a scam, I was only asking.",
    "He told me don't call me on Sundays.", "I am free now but don't call me after six.",
    "I do not call again after three tries.", "I don't call after nine at night.", "I don't call on Sundays.",
    "I never stop calling until I get a clear answer.", "I would never stop calling a lead",
    "I'm driving, don't call me now.", "If you remove my number I will miss the call later.",
    "My manager told me to stop calling on Sundays.", "No, don't call back, now is fine.",
    "No, don't call me later, now is fine.", "Now is fine but don't call me later.",
    "Now is fine, don't call me later.", "Please don't call me before six, call me after that.",
    "Please don't call me in the morning, evening is better.", "Please don't call me madam, I'm Priya.",
    "Remove my number from my resume later.", "Stop calling and tell me what you want.",
    "Stop, don't call back later, we can talk now.", "The client said don't call me after nine.",
    "Yes, carry on, but don't call me after nine.",
)
#: These get the check question during the questions.
PASSED_BEFORE = _PASSED + (
    "Are you going to stop calling if I say no?", "Are you going to stop calling my number after this?",
    "Don't call me after nine.", "Don't call me again and again, tell me now.", "Don't call me again please tonight.",
    "Don't call me again, let's talk now.", "Don't call me before ten.", "Don't call me on Sundays.",
    "Don't call me please on my office number.", "Don't call my office number.",
    "Don't call my old number, use this one.", "Haan, don't call my old number.", "No, don't call my office number.",
    "No, take me off the other role.", "Now is fine. Don't call me again.", "Please don't call me after 9 pm.",
    "Please don't call my old number, call this one.", "Stop calling me please right now, I'm in a meeting.",
    "Stop. Take me off the other role.", "Take me off the old sales role.", "Will you remove my number after this?",
    "Will you remove my number if I reschedule to later?", "Will you stop calling me if I say no?",
    "Will you stop calling me once I have joined?", "Yes, don't call me after nine.",
    "Yes, stop calling my office number.", "Yes. Don't call my office number either.", "You never stop calling me.",
)
PASSED_DURING = _PASSED + (
    "Don't call me on this number again, call my other number.",
    "I am not interested in this, she said, stop calling me.", "I stop calling a lead after five tries.",
    "If there is no answer I don't call back.",
    # Stories from a sales job: `tells_what_customers_say`.
    "Once a lady shouted, stop calling me, and I apologised.", "People often say take me off your list, that is normal in sales.",
    "ग्राहक बोलते हैं मुझे कॉल मत करो, मैं माफी मांगता हूँ।",
)


class NotTheCandidate(unittest.TestCase):
    """"Wrong number hai bhai": a stranger, however they put it."""

    STATED = (
        "Wrong number.", "Wrong number hai.", "Wrong number hai bhai.", "Galat number lag gaya.",
        "Galat number lag gaya hai.", "Galat number laga hai aapne.", "Wrong number ho gaya.",
        "This is a wrong number.", "You have the wrong number.", "You've got the wrong person.",
        "You've dialled the wrong number.", "You are talking to the wrong person.", "Sorry, I dialled a wrong number.",
        "I think this is a wrong number.", "Wrong call.", "Sorry sir, wrong number, thank you, bye.",
        "Hello, wrong number ji.", "No no, wrong number.", "Ye Priya ka number nahi hai.", "Yahan koi Priya nahi hai.",
        "Main Priya nahi hoon.", "There is no Priya here.", "This is not Priya's number.",
        "Who is Priya? I don't know her.", "I don't know any Priya, wrong number.", "गलत नंबर है।", "गलत नंबर।",
        "रॉन्ग नंबर है भाई।", "आपने गलत नंबर लगाया है।", "गलत नंबर लग गया।", "यह प्रिया का नंबर नहीं है।",
        "यहाँ कोई प्रिया नहीं है।", "मैं प्रिया नहीं हूं।", "यहां कोई प्रिया नहीं रहती।", "Kisi aur ka number hai.",
        "This number belongs to someone else.", "She doesn't live here.", "Main usko nahi jaanta.",
        "Sorry but you have the wrong number.", "Sorry, but this is a wrong number.", "Hello? Wrong number.",
        "No, wrong number, bye.", "Wrong number, don't call.", "Nobody called Priya here.",
    )
    NOT_STATED = (
        "Is this a wrong number?", "Wrong number to nahi hai?", "Wrong number?", "This is not a wrong number.",
        "Galat number nahi hai.", "I thought it was a wrong number.", "I thought this was a wrong number, sorry.",
        "Yes, this is Priya, not a wrong number.", "Wrong number, no wait, yes, this is Priya.",
        "Wrong number earlier, but this is Priya.", "Sorry, wrong number yesterday, please go ahead.",
        "My friend gave you the wrong number, tell me now.", "Customers say wrong number and hang up.",
        "Somebody called me from a wrong number yesterday.", "Something is wrong with my phone.",
        "Did I dial the wrong number?", "Kya ye wrong number hai?", "Mujhe laga wrong number hai.",
        "गलत नंबर नहीं है।", "मुझे लगा गलत नंबर है।", "क्या यह गलत नंबर है", "हाँ, मैं प्रिया हूं।",
        "मैं बिजी नहीं हूं।", "मैं तैयार नहीं हूं।", "कोई बात नहीं।", "Koi baat nahi.", "Main free nahi hoon.",
        "Main Priya bol rahi hoon.", "This is Priya.", "Priya here.", "Who is Priya?", "I'm driving.", "Not now.",
        "Call me later.", "I don't know what this is about.", "Maybe I called the wrong number.",
        "Is it a wrong number or what?", "Wrong number nahi.", "गलत नंबर नहीं।", "Wrong number, right?",
        "I said wrong number by mistake, it's me.",
        "This is the wrong number to call me on, my new number is different.", "No, Priya here.", "करना नहीं है।",
        "मुझे पता नहीं है।", "This isn't my number but this is Priya.",
        "You have the wrong number, my number changed, but I am Priya.", "You called my friend, not me.",
        "The job is for the wrong person.", "You have the wrong role.", "You've got the wrong time.",
        "Interview nahi dena.", "Main hi Priya hoon.", "I don't know her name.", "There is no problem.",
        "There's no network here.", "No one is free here now.", "This is not a good number, call me on the other one.",
        "Haan, wrong number hai.",
    )

    def test_a_statement_counts_and_nothing_else(self):
        for lines, stated in ((self.STATED, True), (self.NOT_STATED, False)):
            for line in lines:
                for text in {line, re.sub("[.,!\u0964]", "", line).lower()}:
                    if text == "no priya here":
                        continue  # "no Priya here" or "no, Priya here": either
                    with self.subTest(text=text):
                        self.assertEqual(inbound.says_somebody_else(text, ("Priya", "Sharma")), stated)
                        self.assertEqual(inbound.read_identity_reply(text, ("Priya", "Sharma")) == inbound.IDENTITY_NO, stated)
                        if not stated:
                            self.assertFalse(inbound.states_not_them(text, None))

    def test_no_turn_can_hold_up_the_call(self):
        for words in ("wrong number ", "no no ", "x nahi ", "priya ka number nahi ", "sorry call here ", "galat hai "):
            started = time.perf_counter()
            inbound.states_not_them((words * 60)[:299], ("Priya",))
            self.assertLess(time.perf_counter() - started, 0.5)


class TheirRecording(_Gate):
    """Owner and Legal: a recording is kept whatever the answer, and destroyed
    only when the speaker is somebody else or it is a wrong number."""

    async def ends(self, replies, event, *, kept=False, **over):
        phases: dict = {}
        result = await self.gate(replies, phase_out=phases, **over)
        self.assertFalse(result.assessment_allowed)
        self.assertEqual(self.client.kw(event)[0].get("recording_discarded", False), not kept, self.client.posts)
        self.assertEqual(result.not_the_candidate, not kept)
        self.assertEqual(bool(phases.get("not_the_candidate")), not kept)

    async def test_somebody_else_on_every_way_out(self):
        for replies, event in (
                (["Nobody called Priya lives here, stop phoning."], "candidate.opt_out"),
                (["Her father."], DEFER),  # then silence
                (["Her father.", "Bye."], DEFER),
                (["Hello?", "I'm his father, please end this call."], DEFER),
                (["Hello?", "Sorry, wrong number, bye."], DEFER),
                (["This is Ravi.", "Tell me what it is."], DEFER)):
            with self.subTest(replies=replies):
                await self.ends(replies, event, verdicts=["unclear", "unclear"])

    async def test_a_wrong_number_in_any_words_then_they_hang_up(self):
        up = {"judge": {}}
        for text in NotTheCandidate.STATED[:4] + ("You are talking to the wrong person.", "Ye Priya ka number nahi hai.",
                     "Who is Priya? I don't know her.", "\u0917\u0932\u0924 \u0928\u0902\u092c\u0930 \u0939\u0948\u0964",
                     "\u092f\u0939 \u092a\u094d\u0930\u093f\u092f\u093e \u0915\u093e \u0928\u0902\u092c\u0930 \u0928\u0939\u0940\u0902 \u0939\u0948\u0964"):
            for before in ([], ["Hello?"]):
                for over in ({}, {"verdicts": ["unclear", "unclear"]}, {**up, "verdicts": ["unclear", "unclear"]}):
                    with self.subTest(text=text, before=before, over=over):
                        await self.ends(before + [text], DEFER, **over)
            with self.subTest(consent=text):
                await self.ends(["This is Priya."], DEFER, consent=read(text), consent_reply_out=[text])

    async def test_a_thought_or_a_question_about_it_keeps_the_recording(self):
        for text in ("I thought it was a wrong number.", "This is not a wrong number.", "Wrong number to nahi hai?",
                     "\u0917\u0932\u0924 \u0928\u0902\u092c\u0930 \u0928\u0939\u0940\u0902 \u0939\u0948\u0964"):
            for before in ([], ["Hello?"]):
                with self.subTest(text=text, before=before):
                    await self.ends(before + [text], DEFER, kept=True, verdicts=["unclear", "unclear"])
        phases: dict = {}
        result = await self.gate(["Wrong number hai bhai.", "Yes, this is Priya."], phase_out=phases)
        self.assertFalse(result.not_the_candidate)

    async def test_kept_when_nobody_said_that_they_are_somebody_else(self):
        for replies, event in (
                (["Stop calling me."], "candidate.opt_out"),
                (["No, and don't call again."], "candidate.opt_out"),
                (["This is Priya. Stop calling me."], "candidate.opt_out"),
                (["Hello?", "Call me later."], DEFER),
                (["Hello?"], DEFER),
                ([], DEFER),
                (["Bye."], DEFER),
                (["Hello?", "Bye."], DEFER),
                (["Hello?", "I'll give her the phone."], DEFER),
                (["Hello?", "Tell me.", "Tell me what it is."], DEFER),
                (["This is Priya, I'm driving, call me later."], DEFER)):
            with self.subTest(replies=replies):
                await self.ends(replies, event, kept=True, verdicts=["unclear", "unclear"])

    STRANGERS = (
        "Wrong number again, stop calling.", "You keep calling the wrong person, stop calling me.",
        "It's a wrong number yaar, stop calling me.", "That's not me, take this number off your list.",
        "This is my number now, not hers, stop calling.", "It is not her number any more, stop calling me.",
        "She is not here, don't call again.", "Rong number, call mat karo.", "Ye Priya ka number nahi hai, call mat karo.",
        "Priya yahan nahi rehti, call mat karo.", "Main Priya nahi hoon, call mat karo.",
        "गलत नंबर है, कॉल मत करो.", "मैं प्रिया नहीं हूँ, कॉल मत करो.", "यहाँ कोई प्रिया नहीं है, कॉल मत करो.",
        "मैं उसका भाई हूँ, कॉल मत करो.")
    THE_CANDIDATE = (
        "Stop calling me.", "This is Priya, stop calling me.", "I'm not interested, stop calling me.",
        "Do not record me, and don't call me again.", "Mujhe call mat karo, main interested nahi hoon.",
        "मैं इंटरेस्टेड नहीं हूँ, कॉल मत करो.", "मुझे जॉब नहीं चाहिए, कॉल मत करो.")

    async def test_a_stop_with_wrong_number_or_not_her_anywhere_in_it(self):
        for texts, kept in ((self.STRANGERS, False), (self.THE_CANDIDATE, True)):
            for text in texts:
                with self.subTest(text=text):
                    self.assertEqual(inbound.stranger_in_a_stop(text, ("Priya", "Sharma")), not kept)
        for text in (self.STRANGERS[0], self.STRANGERS[3], self.STRANGERS[9], self.STRANGERS[11]):
            with self.subTest(call=text):
                await self.ends([text], "candidate.opt_out")
                await self.ends(["Hello?", text], "candidate.opt_out")
                # At the consent line, behind another reply: this one ended the call.
                await self.ends(["This is Priya"], "candidate.opt_out", consent=phone.CLASSIFY_OPT_OUT, consent_reply_out=[text])
                await self.ends(["Hello?", "Yes, this is Priya."], "candidate.opt_out", consent=phone.CLASSIFY_OPT_OUT,
                                consent_reply_out=[text])

    async def test_a_no_with_a_stop_means_not_her_only_at_the_name_question(self):
        await self.ends(["Hello?", "No, and don't call again."], "candidate.opt_out")
        await self.ends(["Hello?", "Stop calling me."], "candidate.opt_out", kept=True)
        for before in (["Priya"], ["Hello?", "Yes, this is Priya."]):  # there a "no" answers the consent line
            await self.ends(before, "candidate.opt_out", kept=True, consent=phone.CLASSIFY_OPT_OUT,
                            consent_reply_out=["No, and don't call again."])

    async def test_an_order_about_this_wrong_number(self):
        for line in ("Stop calling this wrong number.", "Don't call this wrong number again.", "Stop calling the wrong number."):
            for text in (line, line.rstrip(".").lower()):
                with self.subTest(text=text):
                    self.assertEqual(read(text), phone.CLASSIFY_OPT_OUT)
                    self.assertEqual(midcall(text), phone.MIDCALL_UNSURE)
                    await self.ends([text], "candidate.opt_out")
                    await self.ends(["Hello?", text], "candidate.opt_out")
                    await self.ends(["This is Priya"], "candidate.opt_out", consent=phone.CLASSIFY_OPT_OUT, consent_reply_out=[text])
        self.assertNotEqual(read("You keep calling the wrong number."), phone.CLASSIFY_OPT_OUT)

    async def test_a_complaint_about_a_wrong_number_with_a_bare_stop(self):
        for text in ("You keep calling the wrong person, stop it.", "Wrong number, stop this.", "Galat number hai, band karo.",
                     "You've got the wrong number again. Please just stop it!", "Stop it, this is the wrong number.",
                     "You are calling the wrong number every day, stop.",
                     "Aap galat number par call kar rahe ho, band karo.",
                     "गलत नंबर है, बंद करो."):
            with self.subTest(text=text):
                self.assertEqual(read(text), phone.CLASSIFY_OPT_OUT)
                await self.ends([text], "candidate.opt_out")
                await self.ends(["Hello?", text], "candidate.opt_out")
        for text in ("Stop it.", "Wrong number.", "Is this a wrong number? Don't stop it.", "Don't call this a wrong number, stop it.",
                     # Said to somebody else in the room, or by a candidate who goes on.
                     "Yes, I thought this was a wrong number. Stop it, Rohan.",
                     "I thought this was a wrong number. Stop it, Rohan! Sorry, yes, go ahead.",
                     "Sorry, I thought it was a wrong number. Beta, band karo!", "It's not a wrong number. Stop it, Rohan.",
                     "It's not a wrong number, stop it.", "It's no wrong number, stop it.", "Yes, wrong number, stop it.", "Wrong number? Stop it.",
                     "Wrong number? No, no, stop that noise. Yes, this is Asha.",
                     "I was about to stop it, I thought wrong number.",
                     "No no, this is not a wrong number, one second, stop it kids.", "Wrong number nahi hai, band karo.",
                     "I thought it was a wrong number, that's why I wanted to stop it. This is Priya."):
            with self.subTest(text=text):
                self.assertNotEqual(read(text), phone.CLASSIFY_OPT_OUT)

    async def test_at_the_consent_question(self):
        for words, kept in (("No, I'm her father. Don't record me.", False), ("No, don't record me.", True),
                            ("I'd rather not.", True)):
            for consent, event in ((phone.CLASSIFY_REFUSED, "disclosure.refused"),
                                   (phone.CLASSIFY_OPT_OUT, "candidate.opt_out"),
                                   (phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE, DEFER)):
                with self.subTest(words=words, consent=consent):
                    await self.ends(["Priya"], event, kept=kept, consent=consent, consent_reply_out=[words])

    async def test_somebody_else_takes_the_phone_in_the_call_back_talk(self):
        await self.ends(["This is Priya, I'm driving, call me later.", "I'm her brother, she is driving."], DEFER)

    async def test_a_hang_up_right_after_the_first_words(self):
        for words, gone in (("Her father.", True), ("Hello?", False), ("I got a missed call.", False)):
            with self.subTest(words=words):
                phases: dict = {}

                async def say(text):
                    if text == CLOSED:
                        raise phone.PhoneParticipantGone("gone")
                try:
                    await self.gate([words], say=say, phase_out=phases)
                except phone.PhoneParticipantGone:
                    pass
                self.assertEqual(bool(phases.get("not_the_candidate")), gone)

    async def test_the_candidate_on_the_line_after_all_keeps_the_recording(self):
        phases: dict = {}
        result = await self.gate(["Her father.", "I'll give her the phone.", "Hello?", "Yes, this is Priya."],
                                 phase_out=phases)
        self.assertTrue(result.assessment_allowed)
        self.assertFalse(result.not_the_candidate)
        self.assertNotIn("not_the_candidate", phases)


class NameWithARelation(_Gate):
    async def test_it_gets_the_repeat_question_whatever_the_judge_says(self):
        repeat = inbound.repeat_question_text("Priya")
        for words in ("Priya aunty speaking.", "Yes, Priya aunty.", "Priya residence."):
            with self.subTest(words=words):
                judge = {words: gate_judge.INTENT_IDENTITY_CONFIRMED}
                await self.gate([words, words, "No."], judge=judge)
                self.assertEqual(self.h.spoken[1:3], [CLOSED, repeat])
                self.assertFalse(any("Learning Advisor" in line for line in self.h.spoken))


# The base class brings its own tests; they run in their own module.
for _name in [n for n in dir(_Gate) if n.startswith("test_")]:
    for _cls in (TheirRecording, NameWithARelation):
        if _name not in vars(_cls):
            setattr(_cls, _name, None)
del _Gate, _cls, _name  # a second name for a class would collect it twice

if __name__ == "__main__":
    unittest.main()
