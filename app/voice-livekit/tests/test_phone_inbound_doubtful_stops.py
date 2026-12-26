"""M065: turns that only look like "stop calling me", and recordings of people
who are not the candidate.

A false stop blocks a number for good, so the words alone decide a stop only
when nothing in the turn speaks against it; the judge or the next sentence can
still catch the rest. Synthetic people only.
"""

from __future__ import annotations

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
        # As before: the judge reads these before the questions.
        ("Why don't you delete my number?", False, "unsure"), ("Why won't you delete my number?", False, "unsure"),
        ("Can't you delete my number?", False, "unsure"), ("You never stop calling me.", False, "unsure"),
        ("I told you and they never remove it.", False, None), ("You still haven't deleted it.", False, None),
        ("Don't keep my number, delete it.", False, None),
    )

    def test_a_request_to_keep_them_is_no_stop_anywhere(self):
        for line in self.KEEP:
            for text in {line, line.rstrip(".").replace(",", "").lower()}:
                with self.subTest(text=text):
                    self.assertNotIn(read(text), (phone.CLASSIFY_OPT_OUT, phone.CLASSIFY_REFUSED))
                    self.assertFalse(agent_mod._inbound_stop_heard(text))  # unread words at a hang-up
                    self.assertNotIn(midcall(text), (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE))
                    self.assertNotEqual(
                        phone.classify_unsure_confirm_reply(text, midcall(text)), phone.WITHDRAWAL_REPLY_STOP)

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
                self.assertEqual(phone.classify_unsure_confirm_reply(text, midcall(text)), phone.WITHDRAWAL_REPLY_CONTINUE)
        self.assertEqual(phone.classify_unsure_confirm_reply("Yes, stop.", None), phone.WITHDRAWAL_REPLY_STOP)

    def test_what_customers_say_beside_an_order_asks_first(self):
        for text in ("Don't call me again. I said sorry clearly.", "Stop calling me. Bye. I get this.",
                     "Not interested, not looking, don't call me again, this is what I get.",
                     "Stop calling me. I am busy. I am in a meeting. I got a job. All this."):
            with self.subTest(text=text):
                self.assertEqual(midcall(text), phone.MIDCALL_UNSURE)
        self.assertEqual(midcall("I told you, stop calling me."), phone.MIDCALL_OPT_OUT)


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
