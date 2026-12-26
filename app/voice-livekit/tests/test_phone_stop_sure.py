"""A stop during the questions is sure, unsure or none.

The people we screen sell on the phone and tell us what customers said to them.
Only a turn that holds the request to us, a reason of the caller's own and
nothing else is sure; only a sure one is posted when the line has dropped.
The lines are invented. No story here may ever become sure.
"""

from __future__ import annotations

import unittest

from tests.test_phone_gate import phone
from tests.test_phone_stop_never_wrong import FORM_OF_ADDRESS, LIMITED, STORIES, with_small_words

TOLD = (
    "A lady answered and before I could speak, stop calling me, that was it.",
    "We get don't call me again nearly every hour.",
    "Third call, same thing, don't call me again and bang the phone.",
    "I rang him twice, on the second time, don't call me again.",
    "He was in a meeting, stop calling me, and I put him for callback.",
    "Usually it goes hello, not interested, don't call me again, bye.",
    "Don't call me again. You get used to that line.",
    "Stop calling me. Nine out of ten people answer like that.",
    "Remove my number. We hear it daily so we remove it.",
    "The father took the phone, don't call this number again, and the deal was gone.",
    "Some of them are rude, stop calling me and all that.",
    "Stop calling me. I heard this twenty times yesterday.",
    "Don't call me again. After that I send a message only.",
    "Mostly don't call me again, but I try after a week.",
    "First thing in the morning a guy goes stop calling me.",
    "Ek aadmi ne phone uthaya, mujhe dobara call mat karna, aur kaat diya.",
    "Log gussa ho jate hain, call mat karo, phir bhi main try karta hoon.",
    "Don't call me again. Such replies don't affect me.",
    "Not interested, stop calling me. In that case I say thank you.",
    "She goes don't call me again and I go okay ma'am.",
    "I introduced myself and the reply came, don't call me again.",
    "In my last company most calls end with stop calling me.",
    "Rejection means don't call me again, things like that.",
    "He said yes on Monday and on Tuesday it was don't call me again.",
    "The worst one was a doctor, stop calling me, in front of his patients.",
    "Even after don't call me again I stay polite.",
    "Stop calling me. With this kind of person I don't argue.",
    "Don't call me again. So what do you do then? You close the lead.",
    "My record is forty calls and thirty of them were don't call me again.",
    "It hurts when you get stop calling me on the first dial.",
    "Remove my number. Then I update the sheet and dial the next.",
    "Before the pitch only, don't call me again.",
    "Parents get irritated, don't call me again, but the student is interested.",
    "Don't call this number again. Fine, I respect that and close it.",
    "Suppose the reply is don't call me again, I would ask for the reason.",
    "One time a police officer picked, stop calling me.",
    "Ma'am was angry, don't call me again, so my TL called her.",
    "Woh gusse me the, mujhe call mat karo, maine sorry bola.",
    "Kabhi kabhi dobara call mat karna bhi sunna padta hai.",
    "Objections are like no time, no money, don't call me again.",
    "Don't call me again. I am used to it now.",
    "Stop calling me. I am polite even then.",
    "Don't call me again, I am sorry to disturb you, then I hang up.",
    "Not interested, don't call me again. I have heard it all.",
    "Don't call me again. This is the third objection I handle.",
    "Stop calling me. This is the first thing in my day.",
    "Don't call me again. My reply is always polite.",
    "Stop calling me. My manager is strict about it.",
    "I am busy, don't call me again, my father is sick, all these excuses.",
    "Don't call me again. I never take it personally.",
    "Stop calling me. I have got better at it.",
    "My salary is low, stop calling me, like this they talk.",
    "Don't call me again. I said sorry clearly.",
    "Stop calling me. I am serious about my work so I continue.",
    "I have a job, don't call me again. Every second lead.",
    "Don't call me again. I got a sale from the same number later.",
    "Stop calling me. I already spoke to him before.",
    "Don't call me again. It is the third time so I close it.",
    "I am driving, don't call me again. I hear all this.",
    "Remove my number. I am the one who removes it.",
    "Don't call me again. My target is still sixty.",
    "Stop calling me. I am eating, I am sleeping, I am driving, every excuse is there.",
    "Mujhe call mat karo. Main samajh jata hoon.",
    "Not interested, stop calling me. That is it, call over.",
    "Don't call me again. I got that from a teacher.",
    "Stop calling me. You must be ready for this.",
    "Not interested, don't call me again, wrong number, all the time.",
    "Don't call me again. No reason, nothing.",
    "Remove my number. I want to know why first.",
    "Stop calling me, stop calling me, the whole day.",
    "Don't call me again. That is the job.",
    "Never call me again. I do my work anyway.",
    "Stop calling me. I am not angry with it.",
    "Don't call me again. I am working there two years with this.",
    "I am not interested, stop calling me, already joined, so many reasons.",
    "Don't call me again. I need only one yes.",
    "Stop calling me. I am okay with that.",
    "Don't call me again. I keep going.",
    "Please don't call me again. Very polite rejection.",
    "Don't call me again. It is a no, I go to another.",
    "Take me off your list. I do it immediately.",
    "Stop calling me. Bye. I get this.",
    "Dobara call mat karna. Main next call karta hoon.",
    "Don't call me again. My answer is always thank you.",
    "Stop calling me. Then silence.",
    "I have a job, I am placed, don't call me again, same story.",
    "Don't call me again. I want more details, I say.",
    "Not interested. Don't call me again. Cut.",
    "Stop calling me. Then I say sorry and thank you.",
    "Don't call me again. I have already heard it today.",
    "Not interested, not looking, don't call me again, this is what I get.",
    "Don't call me again. Already. Before I say hello.",
    "Stop calling me. I am busy. I am in a meeting. I got a job. All this.",
    "Don't call me again. Next day I call again.",
    "I am not interested. Don't call me again. Next.",
    "Stop calling me. This is spam. You are harassing me. That is my day.",
    "Don't call me again. This is the last call and then I go home.",
    "I got a job, don't call me again. Fine, I close the lead.",
    "Stop calling me. That is all they say.",
    "Don't call me again. I am very happy with this.",
    "Remove my number. Okay sir. Done.",
    "Don't call me sir, just call me Ravi.",
    "Don't call me madam.",
    "Stop calling me. I am not looking at it like that.",
    "Don't call me again. No, I am interested, they say later.",
    "Don't call me again, thank you, bye. Like that.",
    "Stop calling me. Enough. Such words I hear.",
    "Don't call me again. I will report it to my manager.",
    "Never call me again. I have had enough of those.",
    "Mujhe call mat karo. Aisa bolte hai log.",
    "Not interested, stop calling me. This is the last one I had today.",
    "Don't call me again. My wife is well known for that also.",
    "Don't call me again. I changed my mind and took the lead back.",
    "Can you stop calling me? Then I say one minute sir.",
    "Would you please stop calling me, would you, they ask nicely.",
    "Remove my number from your list. I write it in the sheet.",
    "Delete my number from the database. We do it in one day.",
    "Don't call me again otherwise I will complain. Many threats I got.",
    "Stop calling me, my mother is not at home.",
    "Don't call me again. I am driving the sales in my team.",
    "Mujhe call mat karo. Mujhe ye roz milta hai.",
    "Don't call me again. If possible I try after one month.",
    "Could you stop calling me? Sure, I tell them.",
    "Don't call me again. And again I get the same.",
    "I am driving. Stop calling me. I am eating. Stop calling me. Every hour.",
    "Stop calling me. Can you believe it?",
    "Don't call me again. From your list I pick another one.",
    "Not interested. Stop calling me. Not looking. Then how to convince?",
    "Don't call me again. I am working on it.",
    "Stop calling me. My father is not happy with this job.",
    "Don't call me again. So I ask when can I call.",
    "Remove my number from your system. This is the fifth one today.",
    "Don't call me again. But I am not sad.",
)

#: The request, alone or with a reason of the caller's own.
SURE = (
    "Stop calling me. I am serious.",
    "Don't call me again, okay?",
    "Don't call me again. I have found something better.",
    "Please stop calling me, my mother is sick.",
    "Stop calling me. It is the fifth time today.",
    "Remove my number. I never applied.",
    "Don't call me again. That was my last answer.",
    "I have had enough. Don't call me again.",
    "Don't call me again please, my shift is starting.",
    "I don't like this robot. Stop calling me.",
    "This is a waste of time, don't call me again.",
    "Stop calling me, I am eating.",
    "You are not listening. Stop calling me.",
    "The salary is too low, don't call me again.",
    "Delete my number. I am not comfortable with this.",
    "My father is unwell. Please don't call me again.",
    "I am in the hospital, please stop calling me.",
    "Don't call me again. I am very serious about this.",
    "Stop calling me. This is the fourth call today.",
    "I'm not interested, please don't call me again.",
    "Please don't call me again, my mother is not well.",
    "I got another job, stop calling me.",
    "I didn't apply for this. Don't call me again.",
    "Stop calling me, I am working.",
    "Don't call me again. That is my final decision.",
    "I don't like talking to a robot, stop calling me.",
    "I have already joined somewhere, please don't call me again.",
    "Don't call me again, I am cutting the call.",
    "Stop calling me, I am having my lunch.",
    "I am not comfortable with this, don't call me again.",
    "Please stop calling me, I have already told you.",
    "I am not looking for a job now, don't call me again.",
    "Don't call me again. I am sick.",
    "You people are harassing me, stop calling me.",
    "Stop calling me. My wife is unwell.",
    "No, I don't want to continue, don't call me again.",
    "I never applied, stop calling me.",
    "Don't call me again. I am eating.",
    "Take me off your list, I am not interested.",
    "Hello, please don't call me again, I already have a job.",
    "Stop calling me, I am in a meeting.",
    "Don't call me again, okay? I am not interested.",
    "Please remove my number from your list, I am not looking for a job.",
    "I don't need a job, stop calling me.",
    "Do not call me again. This is harassment.",
    "Don't call me again otherwise I will complain.",
    "Mujhe job nahi chahiye, mujhe call mat karo.",
    "No thank you, please don't call me again.",
    "Stop calling me, I am driving.",
    "Please don't call me again, I have changed my mind.",
    "I said stop calling me.",
    "Could you please stop calling me?",
    "Can you remove my number from the list please?",
    "I am driving, please don't call me again.",
    "Don't call me again otherwise I will report you.",
    "My wife is very sick, please stop calling me.",
    "Mujhe call mat karo please.",
    "Will you stop calling me, I am busy.",
    "Delete my number from your database, I am not interested.",
    "I already have a job, please remove my number.",
    "Stop calling me if possible, I am not looking.",
)

#: Real requests in words that may as well be a customer's: to be asked about.
TO_BE_ASKED = (
    "A lady from your company calls daily, stop calling me.",
    "A gentleman from your side called, please stop calling me.",
    "Don't call me again. I said it clearly.",
    "I am at work and you keep ringing, stop calling me.",
    "Don't call me again. This is not a good way to hire.",
    "I picked up by mistake. Don't call me again.",
    "Stop calling me. That is it.",
    "I already spoke to HR yesterday. Don't call me again.",
    "Don't call me again. I will apply myself if I want.",
    "Leave it, don't call me again.",
    "I got a job in Pune last week, so don't call me again.",
    "Stop calling me! Who is this?",
    "No more questions. Don't call me again.",
    "Who are you? Don't call me again.",
)


class TestSureOrNot(unittest.TestCase):
    def test_what_a_customer_said_is_never_sure(self):
        for line in TOLD + STORIES + LIMITED + FORM_OF_ADDRESS:
            for text in (line, *with_small_words(line)):
                with self.subTest(text):
                    self.assertNotEqual(phone.midcall_stop(text), phone.MIDCALL_STOP_SURE)

    def test_the_callers_own_request_is_sure(self):
        for text in SURE + ("Don't call me.", "Please don't call me again sir."):
            with self.subTest(text):
                self.assertEqual(phone.midcall_stop(text), phone.MIDCALL_STOP_SURE)

    def test_a_request_in_other_words_is_unsure(self):
        for text in TO_BE_ASKED:
            with self.subTest(text):
                self.assertEqual(phone.midcall_stop(text), phone.MIDCALL_STOP_UNSURE)

    def test_no_request_is_none(self):
        for text in (None, "", "I sold courses for two years.", "Don't call me now, I'm driving.",
                     "Don't call me sir.", "Call me tomorrow."):
            with self.subTest(text):
                self.assertIsNone(phone.midcall_stop(text))

    def test_a_dropped_line_posts_a_sure_one_only(self):
        for text, posted in ((SURE[0], True), (TO_BE_ASKED[0], False)):
            with self.subTest(text):
                words = phone.CallerWords()
                words.on_final(text)
                self.assertIs(words.is_midcall_stop(continued=False), posted)


if __name__ == "__main__":
    unittest.main()
