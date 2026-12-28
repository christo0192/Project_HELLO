"""The day of an earlier reply stays in the call-back talk.

"Yes, tomorrow evening." -> "What day and time works for you?" -> "At six.":
that is tomorrow at 18:00. Before, only the last reply was read and today was
taken. A day in the later reply wins; a day they can not, or one that cannot be
read, is never filled in: she asks. Synthetic people only.
"""

from __future__ import annotations

import asyncio
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from tests import test_phone_busy_reply_with_a_time as rt

import phone  # noqa: E402

NOW = datetime(2026, 12, 28, 8, 30, tzinfo=timezone.utc)  # Monday, 14:00 IST
ASK = phone._CALLBACK_ASK_TIME_TEXT
NOT_TODAY = phone.schedule_refusal_text("slot_not_yet_eligible")
SIX = "At six."


class Client:
    """Takes every slot, except (as the server) one on the day of the call."""

    def __init__(self, same_day=True, refusals=()):
        self.same_day, self.asked, self.refusals = same_day, [], list(refusals)

    async def propose_callback(self, _attempt, starts_at):
        slot = phone._parse_utc_iso(starts_at).astimezone(phone._IST_ZONE)
        self.asked.append(slot.strftime("%a %d %H:%M"))
        if self.refusals:
            return phone.PhoneApiOutcome(ok=False, status=self.refusals.pop(0)), None
        if not self.same_day and slot.date() == NOW.astimezone(phone._IST_ZONE).date():
            return phone.PhoneApiOutcome(ok=False, status="slot_not_yet_eligible"), None
        return phone.PhoneApiOutcome(ok=True, status="proposal_valid"), None

    async def confirm_callback(self, _attempt, _starts_at):
        return phone.PhoneApiOutcome(ok=True, status="ok")


def talk(*replies, same_day=True, refusals=()):
    async def run():
        flow, client, decision = phone.CallbackFlowState(), Client(same_day, refusals), None
        spoken = []
        for text in replies:
            assert decision is None or not decision.terminal, (replies, spoken)
            decision = await phone.run_callback_turn(flow, client, "a1", text, NOW)
            spoken.append(decision.spoken)
        return client.asked, decision, spoken
    return asyncio.run(run())


BOOKED = (
    # the day and the part of the day are kept
    (("I can join on Friday, but not now. Call me on Wednesday.", SIX), "Wed 30 18:00"),
    (("I'm having lunch, call me tomorrow.", SIX), "Tue 29 18:00"),
    (("I'm in the metro, Thursday.", "At eleven in the morning."), "Thu 31 11:00"),
    (("Yes, tomorrow evening.", SIX), "Tue 29 18:00"),
    (("Wednesday.", "At six in the evening."), "Wed 30 18:00"),
    (("Can you call me tomorrow?", "At six in the evening."), "Tue 29 18:00"),
    (("Tomorrow morning.", "At ten."), "Tue 29 10:00"),
    (("Tomorrow evening.", "At seven."), "Tue 29 19:00"),
    (("Tomorrow evening.", "7:30"), "Tue 29 19:30"),
    (("Tomorrow evening.", "18:30"), "Tue 29 18:30"),
    (("Maybe on Wednesday evening, after office.", "At 7 o'clock"), "Wed 30 19:00"),
    (("Tomorrow after lunch.", "At two."), "Tue 29 14:00"),
    (("5th of January.", SIX), "Tue 05 18:00"),
    (("Not tomorrow, Wednesday.", SIX), "Wed 30 18:00"),
    (("Tomorrow, but not in the evening.", "At ten."), "Tue 29 10:00"),
    (("Day after tomorrow.", SIX), "Wed 30 18:00"),
    (("Good morning, call me tomorrow.", SIX), "Tue 29 18:00"),
    (("Tomorrow only.", SIX), "Tue 29 18:00"),
    (("I'm in a meeting till evening, call me later.", "Tomorrow at six."), "Tue 29 18:00"),
    (("I called customers in the morning. Can you call me later?", "Tomorrow at three."), "Tue 29 15:00"),
    (("I can't talk now, call me on Friday. Yes.", SIX), "Fri 01 18:00"),
    # until they name another one
    (("Tomorrow.", "No, Wednesday at six."), "Wed 30 18:00"),
    (("Tomorrow evening.", "No, Wednesday at seven."), "Wed 30 19:00"),
    (("Tomorrow evening.", "At ten in the morning."), "Tue 29 10:00"),
    (("Kal shaam ko.", "Tomorrow at six."), "Tue 29 18:00"),
    # a day they can not is not the day; the one they ask for is
    (("I'm busy today, call me tomorrow.", SIX), "Tue 29 18:00"),
    (("I can't talk now call me tomorrow", SIX), "Tue 29 18:00"),
    (("I'm busy tomorrow, call me on Wednesday.", SIX), "Wed 30 18:00"),
    (("I'm busy today, can you call me later?", "At eleven in the morning."), "Tue 29 11:00"),
    (("I'm working in the morning, call me later.", "Tomorrow at three."), "Tue 29 15:00"),
    (("Busy this evening, call later.", "Tomorrow at six."), "Tue 29 18:00"),
    # nothing said before: as it was
    (("Can you call me later?", "At four."), "Mon 28 16:00"),
    (("Tomorrow evening at six.",), "Tue 29 18:00"),
    (("I'm busy right now tomorrow at ten.",), "Tue 29 10:00"),
    (("I'm busy right now Wednesday.", SIX), "Wed 30 18:00"),
)
#: Main booked a guess for each of these.
IN_DOUBT = (
    ("Next week.", SIX), ("Tomorrow or Friday.", SIX), ("On the 5th.", SIX), ("After Wednesday.", SIX),
    ("I'm busy tomorrow, call me later.", SIX), ("Don't call me tomorrow.", SIX), ("Tomorrow I have an exam.", SIX),
    ("Tomorrow.", "Not tomorrow, at six."), ("Kal shaam ko.", SIX), ("\u0915\u0932 \u0936\u093e\u092e \u0915\u094b\u0964", SIX),
    ("Tomorrow evening.", "At nine."), ("Tomorrow evening.", "At twelve."), ("Tomorrow morning.", SIX),
    ("Friday onwards.", SIX), ("I'm busy tomorrow.", SIX), ("Kal ya Wednesday.", SIX), ("Tomorrow won't work.", SIX),
    # a wish in words the reader of times does not know: once more, no guess
    ("Can't you call tomorrow?", SIX), ("Give me a call on Friday.", SIX), ("Would tomorrow evening work?", SIX),
    ("On the 5th of January.", SIX),
    # the day of something else, joined to the first reply of the talk
    ("I can join on Friday, but not now. Yes.", SIX), ("I am available to join on Friday. Can you call me later? Yes.", SIX),
    ("I have another call on Friday. Yes.", SIX), ("I talk to customers on Friday. Yes.", SIX),
    ("I will talk to my manager on Friday. Yes, call me.", SIX), ("I joined on Friday. Yes, please.", "At seven in the evening."),
)


class TheDayIsKept(unittest.TestCase):
    def test_what_was_said_before_fills_in_what_is_missing(self):
        for replies, when in BOOKED:
            with self.subTest(replies):
                asked, decision, _ = talk(*replies)
                self.assertEqual(asked, [when])
                self.assertTrue(decision.booked)

    def test_in_doubt_she_asks_and_books_nothing(self):
        for replies in IN_DOUBT:
            with self.subTest(replies):
                asked, decision, spoken = talk(*replies)
                self.assertEqual((asked, spoken, decision.terminal), ([], [ASK, ASK], False))
                asked, decision, _ = talk(*replies, "Wednesday at eleven in the morning.")
                self.assertEqual((asked, decision.booked), (["Wed 30 11:00"], True))
                asked, decision, _ = talk(*replies, "I don't know.")
                self.assertEqual((asked, decision.terminal), ([], True))

    def test_a_reply_that_is_no_time_ends_it_as_before(self):
        for replies in (("Kal shaam ko.", "chhe baje"), ("Tomorrow.", "In the evening."), ("Tomorrow evening.", "Whenever.")):
            with self.subTest(replies):
                asked, decision, _ = talk(*replies)
                self.assertEqual((asked, decision.sub_reason), ([], "unparseable"))

    def test_not_today_ends_at_tomorrow(self):
        # The server never takes the day of the call; her line says from tomorrow.
        for first in ("Not today.", "I'm busy today. Can you call me later?", "I can't talk today."):
            with self.subTest(first):
                asked, _, spoken = talk(first, SIX, SIX, same_day=False)
                self.assertEqual(asked, ["Mon 28 18:00", "Tue 29 18:00"])
                self.assertEqual(spoken[1], NOT_TODAY)

    def test_after_a_refused_time_the_day_stays(self):
        for status in ("lead_time_too_short", "window_closed", "slot_full", "slot_straddles_ist_midnight"):
            with self.subTest(status):
                for replies in (("Friday at five in the evening.",), ("Friday evening.", "At five.")):
                    asked, decision, _ = talk(*replies, "Then seven in the evening.", refusals=[status])
                    self.assertEqual((asked, decision.booked), (["Fri 01 17:00", "Fri 01 19:00"], True))
                asked, _, _ = talk("Friday at five in the evening.", "Wednesday at six.", refusals=[status])
                self.assertEqual(asked, ["Fri 01 17:00", "Wed 30 18:00"])

    def test_the_words_before_the_question_only_add_a_clear_wish(self):
        for before, replies, slot in (
                ("I'm having lunch.", ("Tomorrow.", "Eleven in the morning."), "Tue 29 11:00"),
                ("I'm in a bus", ("Yes, Wednesday.", SIX), "Wed 30 18:00"),
                ("I have an interview tomorrow I can't talk now", ("Yes.", "Eleven in the morning."), "Tue 29 11:00"),
                ("Call me tomorrow, I'm in a bus.", ("Yes.", SIX), "Tue 29 18:00"),
                ("Call me tomorrow, I'm in a bus.", ("Wednesday.", SIX), "Wed 30 18:00"),
                ("Can you call me tomorrow?", ("Yes, at six in the evening.",), "Tue 29 18:00"),
                ("Can you call me at six in the evening?", ("Yes, tomorrow.",), "Tue 29 18:00"),
                ("Call me tomorrow at five pm.", ("Friday at eleven in the morning.",), "Fri 01 11:00")):
            with self.subTest(before=before, replies=replies):
                async def run():
                    flow, client = phone.CallbackFlowState(before=before), Client()
                    for text in replies:
                        await phone.run_callback_turn(flow, client, "a1", text, NOW)
                    return client.asked
                self.assertEqual(asyncio.run(run()), [slot])

    def test_an_hour_alone_never_books_against_the_day_they_want(self):
        eleven = "At eleven in the morning."
        for before in ("Not now, call me next week.", "I'm driving, call me after Friday.", "Not now, call me on the weekend.",
                       "Not now, call me on Wednesday or Thursday.", "Not now, call me in two days.",
                       "I'm not free tomorrow, please call another day."):
            for hour in (SIX, eleven):
                with self.subTest(before=before, hour=hour):
                    self.assertEqual(self.after(before, "Yes.", hour, hour).asked, [])

    def test_a_day_that_is_no_wish_leaves_it_as_it_was(self):
        eleven = "At eleven in the morning."
        for before in ("I have an interview tomorrow, I can't talk now.", "I'm busy today and tomorrow, call me later.",
                       "I join the new office on Friday."):
            with self.subTest(before):
                self.assertEqual(self.after(before, "Yes.", eleven).asked, ["Tue 29 11:00"])
                # today is refused, and "from tomorrow onwards" is not taken for a wish
                self.assertEqual(self.after(before, "Yes.", SIX, SIX, same_day=False).asked, ["Mon 28 18:00"] * 2)
        for reply in ("I can join on Friday.", "My client will call me on Friday.", "I'm so busy tomorrow."):
            with self.subTest(reply):
                asked, decision, spoken = talk(reply, eleven, eleven)
                self.assertEqual((asked, decision.booked), (["Tue 29 11:00"], True))
                self.assertIn("What day and time works for you?", spoken[1])

    def test_the_wish_behind_the_reason_needs_no_comma(self):
        for words, slot in (("I'm driving so call me on Wednesday.", "Wed 30 18:00"),
                            ("I'm at work and please call me tomorrow.", "Tue 29 18:00"),
                            ("I'm at work and you can call me on Thursday.", "Thu 31 18:00")):
            with self.subTest(words):
                self.assertEqual(talk(words, SIX)[0], [slot])
                self.assertEqual(self.after(words, "Yes.", SIX).asked, [slot])

    @staticmethod
    def after(before, *replies, same_day=True):
        async def run():
            flow, client = phone.CallbackFlowState(before=before), Client(same_day)
            for text in replies:
                if (await phone.run_callback_turn(flow, client, "a1", text, NOW)).terminal:
                    break
            return client
        return asyncio.run(run())

    def test_this_evening_is_today_after_another_day(self):
        for reply, slot in (("This evening at six.", "Mon 28 18:00"), ("This afternoon at four.", "Mon 28 16:00"),
                            ("Aaj shaam 6 pm.", "Mon 28 18:00")):
            with self.subTest(reply):
                self.assertEqual(talk("Tomorrow.", reply)[0], [slot])

    def test_after_a_refused_evening_an_hour_may_stand_alone(self):
        asked, decision, _ = talk("Tomorrow at six in the evening.", "At ten.", refusals=("slot_full",))
        self.assertEqual((asked, decision.booked), (["Tue 29 18:00", "Tue 29 10:00"], True))

    def test_a_refused_day_is_not_carried_on(self):
        for status in ("daily_attempt_exists", "slot_not_yet_eligible"):
            with self.subTest(status):
                asked, decision, _ = talk("Friday at five in the evening.", "Then seven in the evening.", refusals=[status])
                self.assertEqual((asked, decision.sub_reason), (["Fri 01 17:00"], "retime_spent"))
                asked, _, _ = talk("Friday at five in the evening.", "Saturday at seven in the evening.", refusals=[status])
                self.assertEqual(asked, ["Fri 01 17:00", "Sat 02 19:00"])

    def test_the_talk_before_consent_is_as_it_was(self):
        flow = phone.CallbackFlowState(conversational=True)
        flow.day = NOW.date() + timedelta(days=2)
        phone._retry_refusal_text("daily_attempt_exists", flow, NOW)
        self.assertEqual((flow.day, flow.doubt), (NOW.date() + timedelta(days=2), None))

    def test_after_the_refusal_of_today_an_hour_is_tomorrow(self):
        asked, decision, spoken = talk("This evening.", SIX, "At six then.", same_day=False)
        self.assertEqual(asked[0], "Mon 28 18:00")
        self.assertEqual(spoken[1], NOT_TODAY)
        self.assertNotIn("Mon 28 18:00", asked[1:])
        asked, decision, _ = talk("Today at six.", SIX, same_day=False)
        self.assertEqual((asked, decision.booked), (["Mon 28 18:00", "Tue 29 18:00"], True))

    def test_a_long_reply_is_read_at_once(self):
        for text in ("tomorrow ", "call me back on the ", "in the evening ", "not not ", "would work ", "after the "):
            with self.subTest(text):
                began = time.perf_counter()
                phone._callback_keep(phone.CallbackFlowState(), (text * 400)[:2000], NOW)
                self.assertLess(time.perf_counter() - began, 1.0)

    def test_nothing_is_kept_from_another_talk(self):
        talk("Wednesday.")
        self.assertEqual(talk("Can you call me later?", SIX)[0], ["Mon 28 18:00"])


def _slot(day, hour):
    return datetime(2026, 12, day, hour, tzinfo=phone._IST_ZONE).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class OnACallWeMade(rt.OnACallWeMade):
    """Whole calls, on Monday 28 December at 14:00 IST."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        real = phone.run_callback_turn

        async def at_the_fixed_hour(flow, client, attempt_id, text, _now, **more):
            return await real(flow, client, attempt_id, text, NOW, **more)

        patcher = patch.object(phone, "run_callback_turn", at_the_fixed_hour)
        patcher.start()
        self.addCleanup(patcher.stop)

    async def after(self, words):
        with patch.object(rt, "LATER", words):
            return await self.the_offer()

    async def two_replies(self, c, first, second, slot):
        c.client.script_proposal(slot, "proposal_valid")
        injected, _ = await self._turn(c, first)
        self.assertIn("What day and time works for you?", injected)
        self.assertEqual(c.client.propose_calls, [])
        injected, _ = await self._turn(c, second)
        self.assertEqual([starts_at for _, starts_at in c.client.propose_calls], [slot])
        self.assertIn(phone._callback_booked_text(slot), injected)
        await self._deliver_and_finish(c)

    async def test_tomorrow_evening_then_six(self):
        await self.two_replies(await self.the_offer(), "Yes, tomorrow evening.", SIX, _slot(29, 18))

    async def test_a_weekday_then_six_in_the_evening(self):
        await self.two_replies(await self.the_offer(), "Wednesday.", "At six in the evening.", _slot(30, 18))

    async def test_the_later_day_wins(self):
        await self.two_replies(await self.the_offer(), "Tomorrow.", "No, Wednesday at six.", _slot(30, 18))

    async def test_the_day_of_the_turn_that_opened_the_talk(self):
        c = await self.after("Sorry, I have to go now. Can you call me on Wednesday?")
        await self.two_replies(c, "Yes, please.", "At six in the evening.", _slot(30, 18))

    async def test_a_refused_time_leaves_the_day(self):
        c = await self.the_offer()
        c.client.script_proposal(_slot(30, 17), "slot_full")
        c.client.script_proposal(_slot(30, 19), "proposal_valid")
        injected, _ = await self._turn(c, "Wednesday at five in the evening.")
        self.assertIn(phone.schedule_refusal_text("slot_full"), injected)
        injected, _ = await self._turn(c, "Then seven in the evening.")
        self.assertEqual([starts_at for _, starts_at in c.client.propose_calls], [_slot(30, 17), _slot(30, 19)])
        self.assertIn(phone._callback_booked_text(_slot(30, 19)), injected)
        await self._deliver_and_finish(c)

    async def test_a_day_in_doubt_is_not_booked(self):
        c = await self.the_offer()
        await self._turn(c, "Kal shaam ko.")
        injected, _ = await self._turn(c, SIX)
        self.assertIn("What day and time works for you?", injected)
        self.assertEqual(c.client.propose_calls, [])
        await self._hang_up(c)

    async def test_why_they_cannot_talk_does_not_cost_the_day(self):
        for before, first, second, slot in (
                ("I'm having lunch, I have to go now.", "Tomorrow.", "Eleven in the morning.", _slot(29, 11)),
                ("I'm with my family at the hospital, I have to go now", "Yes, tomorrow evening.", SIX, _slot(29, 18)),
                ("I have an interview tomorrow, I have to go now.", "Wednesday.", "At six in the evening.", _slot(30, 18)),
                ("I can join on Friday, but I have to go now.", "Yes.", "Eleven in the morning.", _slot(29, 11))):
            with self.subTest(before):
                await self.two_replies(await self.after(before), first, second, slot)


class OnACallTheyMade(OnACallWeMade):
    opening = rt.OnACallTheyMade.opening


for _case in (OnACallWeMade, OnACallTheyMade):  # the parent's own tests run in its file
    for _name in dir(rt.OnACallWeMade):
        if _name.startswith("test_"):
            setattr(_case, _name, None)
del _case, _name


if __name__ == "__main__":
    unittest.main()
