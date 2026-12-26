"""M065: a caller who was offered a call-back and says that now is fine.

A wrong reading of "call back" must not cost a screening: the call goes on
from where it was. "Yes, go ahead" is no such answer, it accepts a time.
"""

from __future__ import annotations

import unittest

from tests import test_phone_inbound_gate as gate_case
from tests.test_phone_inbound_gate import CONSENT, DEFER, MATCHED, ROLE, YES_LINE

import gate_judge
import phone
import phone_inbound as inbound

NOW = "No, now is fine, please carry on."
HINDI = "Arre abhi toh main free hoon, aap baat kar sakte ho."
LATER = "This is Priya, can you call me later?"


class TheReading(unittest.TestCase):
    def test_now(self):
        for text in (NOW, HINDI, "Nahi nahi, abhi is fine, aap baat karo na.", "Now.", "Right now.", "Abhi.",
                     "Abhi baat karo.", "No no, I'm free now.", "Let's talk now.", "Actually now works."):
            with self.subTest(text=text):
                self.assertTrue(inbound.takes_the_call_now(text))

    def test_not_now(self):
        for text in ("Yes, go ahead.", "Yes.", "Tomorrow at three.", "Kal baat karo.", "Shaam ko baat kar sakte ho.",
                     "Abhi toh main free nahi hoon.", "Not now.", "Now is not good.", "I'm busy now, call at five.",
                     "Abhi baat nahi kar sakta.", "Baad mein baat karte hain.", "5 baje baat karo.",
                     "Now I am driving.", "Abhi nahi.", ""):
            with self.subTest(text=text):
                self.assertFalse(inbound.takes_the_call_now(text))

    def test_i_thought_i_would_call_back_in_hindi_is_no_wish_for_another_time(self):
        thought = "Haan ji, main Priya bol rahi hoon. Aapne call kiya tha, toh maine socha call back kar doon."
        for judged_busy in (False, True):
            self.assertFalse(inbound.wants_another_time(
                thought, read_as_callback=False, judged_busy=judged_busy))
        self.assertTrue(inbound.wants_another_time(
            "Maine socha kal call back karun.", read_as_callback=False, judged_busy=True))


class TheCallGoesOn(gate_case.InboundGate):
    async def test_after_the_given_name(self):
        for reply in (NOW, HINDI):
            with self.subTest(reply=reply):
                result = await self.gate([LATER, reply])
                self.assertTrue(result.assessment_allowed)
                self.assertEqual(self.h.spoken[1], MATCHED)
                self.assertEqual(self.h.spoken[3], CONSENT)
                self.assertNotIn(DEFER, self.client.names())

    async def test_after_the_closed_question(self):
        for judge in (None, {"Yes, but call me later.": gate_judge.INTENT_NOT_NOW_BUSY}):
            with self.subTest(judge=judge):
                result = await self.gate(["I got a missed call.", "Yes, but call me later.", NOW], judge=judge)
                self.assertTrue(result.assessment_allowed)
                self.assertEqual(self.h.spoken[3:5], [YES_LINE, CONSENT])
                self.assertNotIn(ROLE, " ".join(self.h.spoken[:3]))

    async def at_consent(self, replies, answers):
        heard, answers = [], list(answers)

        async def classify():
            verdict, words = answers.pop(0)
            heard.append(words)
            return verdict
        result = await self.gate(["This is Priya.", *replies], classify=classify, consent_reply_out=heard)
        self.assertEqual(answers, [])
        return result

    async def test_at_the_consent_question_it_is_asked_once_more(self):
        """"Now is fine" is no yes to the recording."""
        busy = (phone.CLASSIFY_CALLBACK_REQUESTED, "Can you call me later?")
        result = await self.at_consent([NOW], [busy, (phone.CLASSIFY_HUMAN, "Yes.")])
        self.assertTrue(result.assessment_allowed)
        self.assertEqual(self.h.spoken.count(CONSENT), 2)
        self.assertEqual(self.client.gate_turns[-2:], [
            {"speaker": "bot", "text": CONSENT}, {"speaker": "candidate", "text": "Yes."}])
        for second, event in ((phone.CLASSIFY_REFUSED, "disclosure.refused"),
                              (phone.CLASSIFY_OPT_OUT, "candidate.opt_out"),
                              (phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE, DEFER)):
            with self.subTest(second=second):
                result = await self.at_consent([NOW], [busy, (second, "No.")])
                self.assertFalse(result.assessment_allowed)
                self.assertIn(event, self.client.names())
                self.assertNotIn("CONSENT_AND_START", self.client.names())

    async def test_a_second_wish_for_later_ends_with_the_call_back(self):
        busy = (phone.CLASSIFY_CALLBACK_REQUESTED, "Can you call me later?")
        result = await self.at_consent([NOW, NOW, NOW, NOW, NOW, NOW, NOW], [busy, busy])
        self.assertFalse(result.assessment_allowed)
        self.assertEqual(self.client.names()[-1], DEFER)

    async def test_an_order_after_the_now_is_no_yes(self):
        for reply in ("Okay now, and please remove my number.", "Now is fine. Don't call me again."):
            with self.subTest(reply=reply):
                result = await self.gate([LATER] + [reply] * 7)
                self.assertFalse(result.assessment_allowed)
                self.assertNotIn(CONSENT, self.h.spoken)
        self.assertTrue(inbound.takes_the_call_now("Don't call me again, let's talk now."))
        self.assertTrue(inbound.takes_the_call_now("Now is fine, don't call me later."))
        self.assertTrue(inbound.time_in_the_same_turn("Now is fine but don't call me later."))

    async def test_what_still_ends_the_talk(self):
        for stop in ("Now is fine but stop calling me.", "Now is fine, but please don't call me again."):
            with self.subTest(stop=stop):
                await self.gate([LATER, stop])
                self.assertIn("candidate.opt_out", self.client.names())
        for reply in ("Yes, go ahead.", "Not now."):
            with self.subTest(reply=reply):
                result = await self.gate([LATER, reply, reply, reply, reply, reply, reply, reply])
                self.assertFalse(result.assessment_allowed)
                self.assertNotIn(CONSENT, self.h.spoken)


#: Only the tests above: the shared gate cases run in their own module.
for _name in [n for n in dir(gate_case.InboundGate) if n.startswith("test_")]:
    if _name not in TheCallGoesOn.__dict__:
        setattr(TheCallGoesOn, _name, None)


if __name__ == "__main__":
    unittest.main()
