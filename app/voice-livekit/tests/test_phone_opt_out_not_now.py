""" "Don't call me NOW" is a call-back request; "don't call me" is an opt-out.

An opt-out writes a permanent do-not-call row, so a candidate who only asked
for another time would never be called again. Rule for doubt: a turn with both
a clear "never" and a time stays an opt-out, and so does a bare "don't call me"
with no other time and no word of being busy.
"""
import unittest
from datetime import datetime, timezone

import phone
from test_phone_gate import agent_mod
import test_phone_conversation_ux as ux

#: A time for the call is refused or another one is asked for: a call-back.
NOT_NOW = (
    "Please don't call me now, I am driving, call later.",
    "Don't call me tomorrow, call me on Monday.",
    "Don't call me now, call me in the evening.",
    "Please do not call now, I am in a meeting.",
    "Don't call me right now.",
    "Don't call me just now sir, I am in the bus.",
    "Sir please don't call me today, I am travelling, tomorrow is fine.",
    "Don't call in the morning, call after 6.",
    "Don't call me during office hours, call in the evening.",
    "Kindly do not call me in office time, call me after seven.",
    "Don't call me at this time, I am at work only.",
    "Please don't call me before 5 pm.",
    "Don't call me this week, I am having exams, call next week.",
    "Don't call me till Monday.",
    "Please don't call me while I am driving.",
    "Do not call me on Sunday, call me on weekdays.",
    "Don't call me, call me later.",
    "Don't call, please call back tomorrow.",
    "Don't call me now, call me again tomorrow.",
    "I am interested only, but don't call me now.",
    "Don't call now yaar, do one thing, call me after lunch.",
    "Don't call me today itself, kindly call tomorrow morning.",
    "Do not call me at the moment, I will be free after 4.",
    "Don't call me in the afternoon.",
    "Don't call me now, baad mein call karo.",
    "Don't call me please now, I have a job interview.",
    "Today please don't call me, I am not well.",
    "Tomorrow don't call me, call on Friday.",
    "Never mind, don't call me now, call me tomorrow.",
    "Don't call me now, call me any time after 5.",
    "I don't want to talk now, don't call me now, call me tomorrow.",
    "Don't call me tonight.",
    "Don't call me now can you call me again in the evening.",
    "Do not call me now, please call on Saturday.",
    "Please don't call now, I am in class.",
    "Call me tomorrow, don't call me now.",
    "Don't call me now, I am interested but busy.",
    "Don't call me till I reach home.",
    "Don't call me till this evening.",
    "Don't call me this month, call next month.",
    "Don't call me again now, call me tomorrow.",
    "Don't call me, I am busy.",
)

#: A clear "never", a refusal of the job, or no other time at all: an opt-out.
OPT_OUT = (
    "Don't call me.",
    "Please don't call me again.",
    "Do not ever call me.",
    "Stop calling me.",
    "Stop calling me now.",
    "Remove my number.",
    "Take me off your list.",
    "Not interested, don't call.",
    "I am not interested, don't call me now.",
    "I'm not at all interested, please don't call me today.",
    "Don't call me again, tomorrow at 3 pm.",
    "Don't call me now or ever.",
    "Don't call me now, don't call me again.",
    "Don't call me now. Don't call me.",
    "Don't call me now and don't call me later.",
    "Don't call me anymore.",
    "Don't call me at all.",
    "Don't call me any time.",
    "Don't call me from now on.",
    "Don't call me now onwards.",
    "From today don't call me.",
    "Don't call me after today.",
    "Don't call me today or any other day.",
    "Don't call me in future.",
    "Don't call me later also.",
    "Don't call me back.",
    "Don't call me on this number.",
    "Never call me, don't call me now.",
    "Don't call me tomorrow also, stop calling.",
    "Don't call me now, remove my number.",
    "Don't call me now, I don't want this job.",
    "Don't call me now, I already joined another company.",
    "Don't call me today, I am not looking for a job.",
    "Don't call me, I will call you.",
    "I told you yesterday don't call me, why are you calling today?",
    "You people call me in the night, don't call me.",
    "Every day you call me at 9, please don't call me.",
    "You call me again today, don't call me.",
    "They always call me in the evening, do not call me.",
    "I am on leave till Monday. Don't call me.",
    "Don't call me now, I will complain to the police.",
    "Don't call me again and again.",
    "Don't call me now, I am no more interested.",
    "Don't call me now, I got placed.",
    "Don't call me now, I have accepted another offer.",
    "Don't call me now, find someone else.",
    "Don't call me now, how many times should I tell you.",
    "Don't call me now, why are you people disturbing me.",
    "Don't call me now, take my number off.",
    "Don't call me until I call you.",
    "Please don't call me tomorrow onwards.",
    "Don't call me every day.",
    "Don't call me, I am busy. Block my number.",
)


class NotNowSentenceTable(unittest.TestCase):
    def test_a_refused_time_is_a_callback_request(self):
        for text in NOT_NOW:
            with self.subTest(text=text):
                self.assertEqual(agent_mod.classify_answer_text(text),
                                 phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_a_time_word_that_asks_for_no_other_time(self):
        """A short hold, "not busy", a bare length: asked again, never a call-back."""
        for text in ("Give me a moment, one minute.", "Just one minute, madam.", "A minute please.", "Give me a minute.",
                     "I am not busy at this time, we can talk.", "I'm not very busy right now.", "Forty five days.", "Around two weeks.",
                     "Three to four hours.", "The office is good.", "No need to call back later, now is good."):
            with self.subTest(text=text):
                self.assertNotEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_CALLBACK_REQUESTED)
        for text in ("Give me twenty minutes.", "In two hours.", "After ten minutes please.", "Call me in one hour.",
                     "I'm busy right now.", "Tomorrow morning.", "I'm at work, call after six."):
            with self.subTest(text=text):
                self.assertEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_a_clear_never_or_a_bare_stop_stays_an_opt_out(self):
        for text in OPT_OUT:
            with self.subTest(text=text):
                self.assertEqual(agent_mod.classify_answer_text(text),
                                 phone.CLASSIFY_OPT_OUT)

    def test_stronger_readings_still_win_over_not_now(self):
        for text, want in (
            ("Wrong number, don't call me now.", phone.CLASSIFY_WRONG_NUMBER),
            ("Hang up, don't call me now, call me tomorrow.", phone.CLASSIFY_END_REQUESTED),
        ):
            with self.subTest(text=text):
                self.assertEqual(agent_mod.classify_answer_text(text), want)
        # A recording objection is never scheduled around.
        self.assertNotIn(
            agent_mod.classify_answer_text("Don't record this, and don't call me now."),
            (phone.CLASSIFY_CALLBACK_REQUESTED, phone.CLASSIFY_HUMAN, phone.CLASSIFY_OPT_OUT))


class RefusedClock(unittest.TestCase):
    """The time in "don't call me at 5 pm" is refused: it is never booked."""

    NOW = datetime(2026, 12, 28, 5, 0, tzinfo=timezone.utc)

    def test_a_refused_clock_is_not_the_callback_time(self):
        for text in ("Don't call me at 5 pm", "Do not call at 5 pm",
                     "Don't call me at 5 pm, call me tomorrow",
                     "Don't call me at 5 or 6 pm", "Don't call me by 5 pm"):
            with self.subTest(text=text):
                self.assertIsNone(phone.parse_callback_time_ist(text, self.NOW))

    def test_a_refused_day_or_a_start_time_still_leaves_the_asked_time(self):
        for text, want in (
            ("Don't call me tomorrow, call me on Monday at 4 pm", "2027-01-04T10:30:00Z"),
            ("Don't call me now, call me tomorrow at 5 pm", "2026-12-29T11:30:00Z"),
            ("Tomorrow, but don't call me before 5 pm", "2026-12-29T11:30:00Z"),
        ):
            with self.subTest(text=text):
                self.assertEqual(phone.parse_callback_time_ist(text, self.NOW), want)


class NotNowGateFlow(unittest.IsolatedAsyncioTestCase):
    gate = ux.ConversationGateTests.gate

    async def test_not_now_books_a_callback_and_posts_no_opt_out(self):
        for identity in (True, False):
            for first in ("Please don't call me now, I am driving, call later",
                          "Don't call me tomorrow, call me on Monday",
                          "Don't call me, I am driving"):
                with self.subTest(identity=identity, first=first):
                    result, client, spoken, events, _ = await self.gate(
                        [first, "tomorrow at 3 pm"], identity=identity)
                    self.assertEqual(result.outcome, phone.HALT_CALLBACK_SCHEDULED)
                    client.confirm_callback.assert_awaited_once()
                    self.assertNotIn("candidate.opt_out", events)
                    self.assertNotIn(phone.PHONE_OPT_OUT_TEXT, spoken)

    async def test_not_now_inside_the_callback_talk_does_not_end_it(self):
        result, _, _, events, _ = await self.gate(
            ["I'm busy", "Don't call me today", "tomorrow at 3 pm"])
        self.assertEqual(result.outcome, phone.HALT_CALLBACK_SCHEDULED)
        self.assertNotIn("candidate.opt_out", events)

    async def test_never_plus_a_time_is_still_an_opt_out_at_every_stage(self):
        stop = "Don't call me again, tomorrow at 3 pm"
        for identity, replies in ((True, [stop]), (False, [stop]),
                                  (False, ["I'm busy", stop])):
            with self.subTest(identity=identity, replies=replies):
                result, client, _, events, _ = await self.gate(replies, identity=identity)
                self.assertEqual(result.outcome, phone.CLASSIFY_OPT_OUT)
                self.assertEqual(events[-1], "candidate.opt_out")
                client.propose_callback.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
