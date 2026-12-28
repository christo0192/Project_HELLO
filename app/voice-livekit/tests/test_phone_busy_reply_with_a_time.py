"""The reply to "Would you prefer I call you back at a better time?" that names
the time instead of saying yes.

"Can you call me later?", the question, "Tomorrow at eleven in the morning.":
that is the call back, and it is booked. Before, only a yes counted, and the
screening went on with a promise nobody had written down. An answer with times
in it, and "now is fine", carry on. Synthetic people only.
"""

from __future__ import annotations

import functools
import time
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from tests import test_phone_gate_judge_wiring as jw

import agent as agent_mod  # noqa: E402
import phone  # noqa: E402
import phone_inbound  # noqa: E402

OFFER = phone.PHONE_REVOCATION_BUSY_CONFIRM_TEXT
LATER = "Sorry, I have to go now. Can you call me later?"
TOMORROW = "Tomorrow at eleven in the morning."

A_TIME = (
    "I am free tomorrow at eleven.", "I am available after six.", "Tomorrow at the same time.", "Tomorrow same time.",
    "Tomorrow at eleven in the morning.", "Tomorrow at eleven", "Tomorrow, at 11 a.m.", "Tomorrow eleven.", "In the evening.", "Evening is better.",
    "After six.", "After 6 pm please", "Monday morning.", "Next Monday at 4:30", "In an hour.", "In half an hour please", "After two hours.",
    "Later today.", "Later.", "Maybe later.", "Some other time.", "Another day, please.", "Not now but at five.", "No, not now. Tomorrow.",
    "No, tomorrow evening.", "Um, tomorrow.", "Yes, tomorrow at five.", "Yes, um, after six in the evening.", "I would prefer tomorrow morning.",
    "I'd prefer Friday afternoon, please.", "I would prefer after lunch.", "You can call me at five.", "Could you call me on Wednesday?",
    "Tomorrow would be better.", "Tomorrow is fine.", "I'm busy right now, tomorrow at ten.", "I'm driving. After seven.",
    "Not tomorrow. Friday at three.", "How about tomorrow?", "Anytime tomorrow.", "Tomorrow anytime after five.", "Day after tomorrow.",
    "Let's continue tomorrow at five.", "Around 4 p.m.", "Half past ten tomorrow.", "On the 5th of January.", "Next week.", "I'm free after six.",
    "Sorry, tomorrow. Thank you.", "Eleven o'clock tomorrow.", "Between five and six.", "Today at 5 pm.", "Ask me tomorrow.", "When I'm free.",
    "Tonight.", "Five thirty.", "Kal subah gyarah baje.", "Shaam ko.", "Ek ghante baad.", "Thodi der mein.", "Haan, kal shaam ko.",
    "Nahi, kal subah.", "Kal call karna.", "Abhi nahi, shaam ko call kijiye.", "Baad mein.", "Kal gyarah baje call kar lijiye.", "Somvar ko.",
    "Do ghante ke baad.", "Phir kabhi.", "Kal shaam paanch baje theek rahega.", "Aaj shaam ko saat baje.", "Chhe baje ke baad.", "Ji, kal.",
    "\u0915\u0932 \u0938\u0941\u092c\u0939 \u0917\u094d\u092f\u093e\u0930\u0939 \u092c\u091c\u0947\u0964", "\u0936\u093e\u092e \u0915\u094b\u0964",
    "\u090f\u0915 \u0918\u0902\u091f\u0947 \u092c\u093e\u0926\u0964", "\u0925\u094b\u0921\u093c\u0940 \u0926\u0947\u0930 \u092e\u0947\u0902\u0964",
    "\u0939\u093e\u0901, \u0915\u0932 \u0936\u093e\u092e \u0915\u094b \u092a\u093e\u0901\u091a \u092c\u091c\u0947\u0964",
    "\u0928\u0939\u0940\u0902, \u0915\u0932 \u0938\u0941\u092c\u0939\u0964",
    "\u0905\u092d\u0940 \u0928\u0939\u0940\u0902, \u0936\u093e\u092e \u0915\u094b \u0915\u0949\u0932 \u0915\u0940\u091c\u093f\u090f\u0964",
    "\u092c\u093e\u0926 \u092e\u0947\u0902\u0964", "\u0938\u094b\u092e\u0935\u093e\u0930 \u0915\u094b \u0926\u0938 \u092c\u091c\u0947\u0964",
    "\u091f\u0941\u092e\u093e\u0930\u094b \u092e\u0949\u0930\u094d\u0928\u093f\u0902\u0917\u0964",
    "\u0926\u094b \u0918\u0902\u091f\u0947 \u0915\u0947 \u092c\u093e\u0926\u0964", "\u0915\u0932 11 \u092c\u091c\u0947\u0964",
    "Good evening, tomorrow please.", "We can talk tomorrow.", "Can I speak tomorrow?", "Can we do it on Saturday?", "Let's do it tomorrow evening.",
    "Mujhe kal call karo.", "Shaam ke paanch baje.", "Ek do ghante baad.", "Kal baat karte hain.", "Main abhi busy hoon kal subah.",
    "Main abhi driving kar raha hoon, shaam ko call karna.", "Kal rakh lijiye.", "Kal ya parson.", "Abhi nahi kal subah.", "At 10.30 tomorrow.",
    "Tomorrow at 10.30", "I'm in a meeting, call me at five.", "What about Monday at three?", "Umm maybe tomorrow around 11 o'clock.",
    "Actually can you call me tomorrow at eleven?", "In fifteen minutes.", "After my shift.", "12 noon tomorrow.", "Tomorrow 5 PM India time.",
    "\u092e\u0948\u0902 \u0905\u092d\u0940 \u092e\u0940\u091f\u093f\u0902\u0917 \u092e\u0947\u0902 \u0939\u0942\u0901, \u0936\u093e\u092e \u0915\u094b\u0964",
    "\u092a\u0930\u0938\u094b\u0902 \u0936\u093e\u092e \u091b\u0939 \u092c\u091c\u0947\u0964", "Kal subah, theek hai?",
    "Tomorrow at eleven in the morning, please. Thank you, bye.", "Yeah, tomorrow, eleven in the morning.", "Not today, tomorrow.",
)
CARRY_ON = (
    "I am free now.", "I am free today.", "I am working tomorrow.", "At the same time I did sales.",
    "Now is fine.", "No, now is fine.", "No.", "No, go on.", "Go ahead.", "Ask me.", "Ask me the question.", "No, it's fine, let's continue.",
    "Today is fine.", "No, today is good.", "I work from nine to six in sales.", "I joined two years ago.",
    "Till last month I was with a training company.", "I have ten minutes now.", "I'm free until three.", "I'm free till evening.", "I'm free now.",
    "I have five years of experience in sales.", "Eleven.", "Two.", "Two years.", "Ten minutes.", "I can talk for ten minutes.",
    "I worked the night shift.", "I work in the morning.", "I can work in the evening.", "I want to work at night.", "I prefer the evening shift.",
    "Monday to Friday, nine to six.", "I can join next week.", "I can start on Monday.", "I was working there since January.", "I left last week.",
    "I'm available from Monday.", "I'm busy in the evening.", "I'm busy tomorrow.", "Not tomorrow.", "Tomorrow is not possible.",
    "I make calls in the morning and visits after lunch.", "In the morning I call customers.", "After six months I got promoted.",
    "After two years I moved.", "I called them the next day.", "Yesterday evening.", "I get up at five.", "My shift is over at five.",
    "At five lakhs.", "After ten calls I stop.", "Okay.", "Hmm.", "Okay, tell me", "Ji", "I told them I would call tomorrow.",
    "A customer asked me to call him tomorrow at eleven.", "No, not now.", "At a company called Monday.", "In sales, at night, by phone.",
    "Subah se shaam tak kaam karta hoon.", "Main raat mein kaam karta hoon.", "Abhi theek hai.", "Do saal pehle join kiya.", "Main kal join karunga.",
    "Nau se chhe baje tak.", "Teen saal.", "Das minute hai.", "Nahi, boliye.", "Kal maine interview diya.",
    "\u0905\u092d\u0940 \u0920\u0940\u0915 \u0939\u0948\u0964",
    "\u092e\u0948\u0902 \u0938\u0941\u092c\u0939 \u0928\u094c \u0938\u0947 \u091b\u0939 \u0915\u093e\u092e \u0915\u0930\u0924\u093e \u0939\u0942\u0901\u0964",
    "\u0926\u094b \u0938\u093e\u0932 \u092a\u0939\u0932\u0947\u0964", "\u0928\u0939\u0940\u0902, \u092c\u094b\u0932\u093f\u090f\u0964",
    "\u092e\u0947\u0930\u0947 \u092a\u093e\u0938 \u0926\u0938 \u092e\u093f\u0928\u091f \u0939\u0948\u0964",
    "\u0924\u0940\u0928 \u0938\u093e\u0932\u0964",
    "\u0915\u0932 \u092e\u0948\u0902\u0928\u0947 \u0907\u0902\u091f\u0930\u0935\u094d\u092f\u0942 \u0926\u093f\u092f\u093e\u0964", "Good morning.",
    "Good evening, sir.", "3.50", "10.30", "I call in the morning.", "We call at night.", "I will call in the evening.", "I'll call you tomorrow.",
    "We do it in the evening.", "I do night shifts.", "Not after six.", "Later I joined another company.", "It was in the evening.",
    "Tomorrow I have an interview.", "I was free yesterday.", "I talk to twenty customers a day.", "From nine in the morning.",
    "Until six in the evening.", "Every morning.", "Two or three.", "Sir, five years.", "In 2019.", "In January.", "May 2021.",
    "My day starts at eleven in the morning.", "Usually after six.", "I'm studying in the evening.", "Kal se.", "Shaam tak.", "Paanch saal.",
    "Main subah call karta tha.",
)
#: A time at which they can not is none for the call back.
CAN_NOT_THEN = (
    "No time tomorrow.", "Shaam ko nahi ho payega.", "Aaj aur kal busy hoon.", "Tomorrow evening is not possible for me.",
    "Tomorrow I will be busy.", "After six I will be busy.", "Tomorrow I'll be busy.", "In the evening I'm busy.", "I will be busy tomorrow.",
    "I'm busy today and tomorrow.", "Not today or tomorrow.", "Neither today nor tomorrow.", "I can't talk tomorrow.", "Tomorrow I can't.",
    "I won't be free tomorrow.", "On Monday I will be travelling.", "Tomorrow I will be in a meeting.", "Tomorrow won't work.",
    "I'm not available after six.", "I am not free in the evening.", "Tomorrow is difficult.", "Kal main busy hoon.", "Kal main baat nahi kar sakta.",
    "Kal baat nahi ho sakti.", "Shaam ko main free nahi hoon.", "Na aaj, na kal.", "Na aaj na kal.", "Kal nahi.", "Kal shaam ko nahi.",
    "Kal main office mein hoon.", "Kal mushkil hai.", "\u0915\u0932 \u092e\u0948\u0902 \u092c\u093f\u091c\u0940 \u0939\u0942\u0901\u0964",
    "\u0915\u0932 \u092e\u0948\u0902 \u092c\u093e\u0924 \u0928\u0939\u0940\u0902 \u0915\u0930 \u0938\u0915\u0924\u093e\u0964",
    "\u0915\u0932 \u092e\u0948\u0902 \u092c\u093e\u0924 \u0928\u0939\u0940\u0902 \u0915\u0930 \u0938\u0915\u0924\u0940\u0964",
    "\u0936\u093e\u092e \u0915\u094b \u092e\u0948\u0902 \u092b\u094d\u0930\u0940 \u0928\u0939\u0940\u0902 \u0939\u0942\u0901\u0964",
    "\u0928\u093e \u0906\u091c, \u0928\u093e \u0915\u0932\u0964", "\u0915\u0932 \u0928\u0939\u0940\u0902\u0964",
    "\u0915\u0932 \u092e\u0948\u0902 \u0935\u094d\u092f\u0938\u094d\u0924 \u0939\u0942\u0901\u0964",
)
#: The time that is left is one.
ANOTHER_TIME = (
    "Not in the morning, in the evening.", "Kal subah, abhi main bahar hoon.", "Tomorrow, I'm driving now.", "I'm not free now but tomorrow is good.",
    "Not today, tomorrow.", "Not today, tomorrow at ten.", "I'm busy right now, tomorrow at ten.", "I'm busy right now tomorrow at ten.",
    "I can't talk now, call me tomorrow.", "I can't talk right now, after six.", "Tomorrow I will be busy, Friday at three.",
    "Tomorrow I'm busy but Friday is fine.", "Tomorrow won't work, Monday please.", "Today I'm busy, tomorrow morning.", "Kal nahi, parson.",
    "Kal main busy hoon, parson call karo.", "Aaj main busy hoon, kal subah.", "Abhi baat nahi kar sakta, shaam ko.", "Abhi nahi, kal.",
    "Nahi kal subah.", "Why not tomorrow?", "\u0915\u0932 \u0928\u0939\u0940\u0902, \u092a\u0930\u0938\u094b\u0902\u0964",
    "\u0905\u092d\u0940 \u092e\u0948\u0902 \u092c\u093f\u091c\u0940 \u0939\u0942\u0901, \u0936\u093e\u092e \u0915\u094b \u0915\u0949\u0932 \u0915\u0930\u094b\u0964",
    "\u0905\u092d\u0940 \u092c\u093e\u0924 \u0928\u0939\u0940\u0902 \u0915\u0930 \u0938\u0915\u0924\u093e, \u0915\u0932 \u0938\u0941\u092c\u0939\u0964",
    "\u0906\u091c \u0928\u0939\u0940\u0902, \u0915\u0932\u0964",
)
#: Do it now, and quickly.
HURRY_UP = (
    "Can you do it in five minutes?", "Can we do it in ten minutes?", "Within ten minutes please.", "Within five minutes.",
    "Please make it in five minutes.", "Can you finish it in ten minutes?", "In five minutes can you do it?", "Can you do it in half an hour?",
    "Paanch minute mein kar lo.", "Das minute mein kar lijiye.", "Paanch minute mein khatam karo.",
    "\u092a\u093e\u0901\u091a \u092e\u093f\u0928\u091f \u092e\u0947\u0902 \u0915\u0930 \u0932\u094b\u0964",
    "\u0926\u0938 \u092e\u093f\u0928\u091f \u092e\u0947\u0902 \u0915\u0930 \u0932\u0940\u091c\u093f\u090f\u0964",
)
#: A call in some minutes.
SOON = (
    "Call me in five minutes.", "Can you call me in ten minutes?", "Can we talk in ten minutes?", "In fifteen minutes.", "After ten minutes.",
    "Ten minutes later.", "Call me back within an hour.", "Paanch minute mein call karo.", "Das minute baad.", "Das minute baad kar lo.",
    "\u0926\u0938 \u092e\u093f\u0928\u091f \u092c\u093e\u0926\u0964",
    "\u092a\u093e\u0901\u091a \u092e\u093f\u0928\u091f \u092e\u0947\u0902 \u0915\u0949\u0932 \u0915\u0930\u094b\u0964",
)
#: Yes, go ahead.
GO_ON = (
    "Haan, pooch lijiye.", "Yes, shoot.", "Haan suniye.", "Ji haan, bolte rahiye.",
    "Haan boliye.", "Ji boliye.", "Haan bolo.", "Haan ji boliye.", "Haan puchiye.", "Haan pucho.", "Haan, bataiye.", "Yes tell me.",
    "Yes, please tell me.", "Yes, boliye.", "Haan, shuru karo.", "Yes, start.", "Haan, abhi baat kar sakte hain.",
    "\u0939\u093e\u0901 \u092c\u094b\u0932\u093f\u090f\u0964", "\u091c\u0940 \u092c\u094b\u0932\u093f\u090f\u0964",
    "\u0939\u093e\u0901, \u092c\u094b\u0932\u094b\u0964", "\u0939\u093e\u0901 \u092a\u0942\u091b\u093f\u090f\u0964",
    "\u0939\u093e\u0901, \u092c\u0924\u093e\u0907\u090f\u0964",
)
YES = (
    "Yes.", "Haan.", "Yes, please.", "Haan, kal.", "Haan ji, shaam ko.", "Haan ji.", "Around six.", "Around six please.", "Lunch ke baad.",
    "Office ke baad.", "Thoda baad mein.", "Can we do this at five?", "Can we do this tomorrow?",
    "\u0932\u0902\u091a \u0915\u0947 \u092c\u093e\u0926\u0964", "\u0911\u092b\u093f\u0938 \u0915\u0947 \u092c\u093e\u0926\u0964",
    "\u0925\u094b\u0921\u093c\u093e \u092c\u093e\u0926 \u092e\u0947\u0902\u0964",
)

#: "Not then, but now", with and without a pause: the order of the words decides.
NOW_NOT_THEN = (
    "Kal nahi abhi karte hain.", "Baad mein nahi abhi karo.", "Kal busy hoon abhi karo.", "Shaam ko nahi abhi.", "Now not later.",
    "Right now not tomorrow.", "Tomorrow I can't now is fine.", "Kal nahi, abhi karte hain.", "Not tomorrow now.", "Not later now.",
    "No not tomorrow right now is good.", "Tomorrow is not possible now is okay.", "Later I will be busy so now.", "Kal nahi aaj karte hain.",
    "Kal nahi abhi karo.", "Nahi abhi karo.", "Nahi abhi kar lete hain.", "Baad mein time nahi milega abhi karo.", "Abhi karo kal nahi.",
    "Abhi hi karte hain baad mein nahi.", "Now only, not later.", "Let's do it now, tomorrow I'm busy.", "Now is better than tomorrow.",
    "Tomorrow no, now yes.", "After six I'm busy do it now.", "कल नहीं अभी करते हैं", "बाद में नहीं अभी करो", "अभी करो कल नहीं",
    "I can talk now not later.", "Not in the evening now is fine.", "Now itself.", "Abhi theek hai.", "Kal kaam hai abhi karo.",
    "Tomorrow I have work now okay.", "Instead of tomorrow now.", "Kal busy hoon abhi.", "Tomorrow I can't now.", "Kal nahi abhi.",
    "Later I can't now please.", "Shaam ko busy rahunga abhi theek hai.", "Kal nahi abhi theek hai.", "Tomorrow not possible now possible.",
    "I'm not free tomorrow now is good.", "I am free now not tomorrow.", "Evening not okay now okay.",
)

#: "Not now, but then": the call back.
THEN_NOT_NOW = (
    "Abhi nahi kal karte hain.", "Abhi nahi, kal.", "Abhi nahi shaam ko.", "Not now tomorrow at eleven.", "Not now, tomorrow.", "No not now later.",
    "Tomorrow not now.", "Tomorrow, not now.", "Kal abhi nahi.", "I'm busy right now tomorrow at ten.", "I'm busy now call me later.",
    "Abhi busy hoon kal call karo.", "Abhi main busy hoon shaam ko call kijiye.", "Right now I'm driving after seven please.",
    "I can't talk now tomorrow at eleven.", "Not today tomorrow.", "Aaj nahi kal.", "Now is not good, tomorrow.", "Now I'm busy tomorrow evening.",
    "Nahi abhi busy hoon kal karo.", "अभी नहीं कल", "अभी नहीं कल सुबह", "अभी बिजी हूँ शाम को कॉल करो", "Later not now.", "After six not now.",
    "At the moment I'm busy, tomorrow at five.", "In the evening, I'm busy now.", "Tomorrow but not now.", "Tomorrow not today.", "Kal aaj nahi.",
    "Sorry not now, maybe tomorrow evening.", "I can't right now but tomorrow is fine.",
)


class TheReply(unittest.TestCase):
    def test_not_then_but_now_is_no_call_back(self) -> None:
        for text in NOW_NOT_THEN:
            with self.subTest(text=text):
                self.assertEqual(phone.classify_revocation_busy_confirm_reply(text), phone.REVOCATION_CONFIRM_CONTINUE)
        for text in THEN_NOT_NOW:
            with self.subTest(text=text):
                self.assertEqual(phone.classify_revocation_busy_confirm_reply(text), phone.REVOCATION_CONFIRM_CALLBACK)

    def test_a_time_is_the_call_back(self):
        for text in A_TIME:
            with self.subTest(text):
                self.assertEqual(phone.classify_revocation_busy_confirm_reply(text), phone.REVOCATION_CONFIRM_CALLBACK)

    def test_an_answer_and_a_go_on_carry_on(self):
        for text in CARRY_ON:
            with self.subTest(text):
                self.assertEqual(phone.classify_revocation_busy_confirm_reply(text), phone.REVOCATION_CONFIRM_CONTINUE)

    def test_a_time_at_which_they_can_not_takes_that_time_away(self):
        for text in CAN_NOT_THEN:
            with self.subTest(text):
                self.assertEqual(phone.classify_revocation_busy_confirm_reply(text), phone.REVOCATION_CONFIRM_CONTINUE)
        for text in ANOTHER_TIME:
            with self.subTest(text):
                self.assertEqual(phone.classify_revocation_busy_confirm_reply(text), phone.REVOCATION_CONFIRM_CALLBACK)

    def test_hurry_up_and_go_on_are_no_call_back(self):
        for text in HURRY_UP + GO_ON:
            with self.subTest(text):
                self.assertEqual(phone.classify_revocation_busy_confirm_reply(text), phone.REVOCATION_CONFIRM_CONTINUE)
        for text in SOON + YES:
            with self.subTest(text):
                self.assertEqual(phone.classify_revocation_busy_confirm_reply(text), phone.REVOCATION_CONFIRM_CALLBACK)

    def test_a_long_reply_is_read_at_once(self):
        for text in ("in the ", "tomorrow at ", "do do do ", "five thirty ", "not not ", "kal subah ", "kal nahi ", "busy now and ", "in ten minutes do "):
            for size in (199, 2000):
                with self.subTest(text=text, size=size):
                    began = time.perf_counter()
                    phone.classify_revocation_busy_confirm_reply((text * 400)[:size])
                    self.assertLess(time.perf_counter() - began, 1.0)


class OnACallWeMade(jw.TestRevocationWindow):
    """Whole turns through the real coordinator."""

    opening = None

    async def asyncSetUp(self):
        await super().asyncSetUp()
        real = agent_mod._run_native_phone_screening
        patcher = patch.object(
            agent_mod, "_run_native_phone_screening", functools.partial(real, inbound_opening=self.opening))
        patcher.start()
        self.addCleanup(patcher.stop)

    async def the_offer(self, *, preloop=False):
        window, _, self.logs = jw._window({LATER: jw._busy("I have to go now")})
        client = jw._fx.FakeEventClient()
        self.slot = phone.parse_callback_time_ist(TOMORROW, datetime.now(timezone.utc))
        client.script_proposal(self.slot, "proposal_valid")
        if preloop:
            window.on_final(LATER)
        c = await jw._coordinator(window, client=client)
        if preloop:
            self.assertEqual(c.session.spoken, [OFFER])
        else:
            injected, _ = await self._turn(c, LATER)
            self.assertIn(OFFER, injected)
        return c

    async def booked(self, c, text):
        injected, _ = await self._turn(c, text)
        self.assertIn(phone._callback_booked_text(self.slot), injected)
        self.assertNotIn(self._q1(c), injected)
        self.assertEqual([starts_at for _, starts_at in c.client.propose_calls], [self.slot])
        self.assertIn("busy_confirmed_callback", jw._notes(self.logs))
        await self._deliver_and_finish(c)
        self.assertNotIn("candidate.opt_out", c.client.event_types)

    async def test_the_time_is_booked(self):
        await self.booked(await self.the_offer(), TOMORROW)

    async def test_the_time_is_booked_when_asked_before_the_first_question(self):
        await self.booked(await self.the_offer(preloop=True), "Um, tomorrow at eleven in the morning, please.")

    async def test_a_part_of_the_day_gets_the_question_for_the_time(self):
        for text in ("Tomorrow evening.", "Kal shaam ko.", "After six."):
            with self.subTest(text):
                c = await self.the_offer()
                injected, _ = await self._turn(c, text)
                self.assertIn("What day and time works for you?", injected)
                self.assertNotIn(self._q1(c), injected)
                self.assertEqual(c.client.propose_calls, [])
                await self._hang_up(c)

    async def test_an_answer_with_times_goes_on(self):
        for text in ("I work from nine to six in sales.", "No, now is fine.", "Tomorrow I will be busy.",
                     "Can you do it in five minutes?", "Haan boliye."):
            with self.subTest(text):
                c = await self.the_offer()
                injected, _ = await self._turn(c, text)
                self.assertIn(self._q1(c), injected)
                self.assertIn("busy_declined_continue", jw._notes(self.logs))
                self.assertEqual(c.client.propose_calls, [])
                await self._hang_up(c)

    async def test_no_interest_beats_the_time(self):
        c = await self.the_offer()
        injected, _ = await self._turn(c, "I want to withdraw my application. On Monday I join another company.")
        self.assertNotIn("busy_confirmed_callback", jw._notes(self.logs))
        self.assertEqual(c.client.propose_calls, [])
        await self._hang_up(c)


class OnACallTheyMade(OnACallWeMade):
    opening = phone_inbound.InboundOpening(role_title="Sales")


for _case in (OnACallWeMade, OnACallTheyMade):  # the parent's own tests run in its file
    for _name in dir(jw.TestRevocationWindow):
        if _name.startswith("test_"):
            setattr(_case, _name, None)
del _case, _name


if __name__ == "__main__":
    unittest.main()
