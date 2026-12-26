"""A stop during the questions of a call WE made: sure, unsure or none.

The same rules as on a call they made (`test_phone_inbound_unsure_stop`): a sure
one ends the call, an unsure one gets the existing confirmation question, at
most twice in a call. Through the REAL ``_run_native_phone_screening``.
Synthetic people only.
"""

from __future__ import annotations

import unittest
from unittest.mock import patch

from tests import test_phone_inbound_unsure_stop as inbound_case
from tests import test_phone_midcall_opt_out as mid

agent_mod, phone = mid.agent_mod, mid.phone
ASK, ASK_AGAIN, BYE = inbound_case.ASK, inbound_case.ASK_AGAIN, inbound_case.BYE
STORY = "Don't call me again. I am used to it now."
#: The caller's own request, in words that may as well be a customer's.
REQUEST = "I am at work and you keep ringing, stop calling me."


class TestUnsureOnACallWeMade(mid._OrchestratorCase):
    says, silent, logged = (
        inbound_case.Unsure.says, inbound_case.Unsure.silent, inbound_case.Unsure.logged)

    async def call(self):
        c = await mid._make_coordinator()
        self.owed = c.state.question_at(c.state.cursor).spoken_text
        return c

    async def test_a_sure_stop_ends_the_call_at_once(self):
        for text in ("Stop calling me.", "I'm not interested, please don't call me again.",
                     "Mujhe dobara call mat karna."):
            with self.subTest(text):
                c = await self.call()
                await self.says(c, text, BYE)
                await self._deliver_and_finish(c)
                self._assert_opted_out(c)

    async def test_unsure_asks_and_stores_nothing(self):
        for text in (STORY, REQUEST):
            with self.subTest(text):
                c = await self.call()
                await self.says(c, text, ASK)
                self.assertEqual(c.client.event_types, [])
                self.assertEqual(c.client.committed_keys, [])
                await self.says(c, "Carry on.", "owed")
                await self._hang_up(c)
                self.assertEqual(c.client.event_types, [])

    async def test_stop_or_a_hang_up_on_the_question_is_a_stop(self):
        for reply in ("Stop.", "Stop calling me.", "Haan, band kar dijiye.", "रोक दीजिए.", None):
            with self.subTest(reply):
                c = await self.call()
                await self.says(c, REQUEST, ASK)
                if reply is None:
                    await self._hang_up(c)
                else:
                    await self.says(c, reply, BYE)
                    await self._deliver_and_finish(c)
                self._assert_opted_out(c)

    async def test_two_unclear_replies_or_silence_are_no_stop(self):
        c = await self.call()
        await self.says(c, STORY, ASK)
        await self.says(c, "Okay.", ASK_AGAIN)
        await self.says(c, "Okay.", "owed")
        await self._hang_up(c)
        self.assertEqual(c.client.event_types, [])
        c = await self.call()
        await self.says(c, STORY, ASK)
        await self.silent(c)
        self.assertNotIn("candidate.opt_out", c.client.event_types)
        self.assertIn("unsure_silence", self.logged(c))

    async def test_it_is_asked_twice_at_most_and_a_sure_one_still_ends_the_call(self):
        c = await self.call()
        for _ in range(2):
            await self.says(c, STORY, ASK)
            await self.says(c, "No, let's carry on.", "owed")
        await self.says(c, STORY, None)
        await self.says(c, "Stop calling me.", BYE)
        await self._deliver_and_finish(c)
        self.assertEqual(c.client.event_types, ["candidate.opt_out"])

    async def test_a_rest_that_makes_it_harmless_releases_the_question(self):
        with patch.object(phone, "classify_outbound_midcall_withdrawal",
                          lambda text: None if "scripts" in text else phone.MIDCALL_UNSURE):
            c = await self.call()
        await self.says(c, "I don't want these calls", ASK)
        await self.says(c, "to be only scripts.", "owed", continuation=True)
        await self._hang_up(c)
        self.assertEqual(c.client.event_types, [])

    async def test_the_switch_turns_the_question_off_too(self):
        with patch.dict(phone.os.environ, {"PHONE_MIDCALL_OPT_OUT": "off"}):
            c = await self.call()
            await self.says(c, STORY, None)


class TestTheReaderOfTheLeg(unittest.TestCase):
    def test_each_direction_has_its_own(self):
        self.assertIs(phone.midcall_withdrawal_reader(inbound=False), phone.classify_outbound_midcall_withdrawal)
        self.assertIs(phone.midcall_withdrawal_reader(inbound=True), phone.classify_inbound_midcall_withdrawal)

    def test_a_request_beside_not_interested_is_no_plain_decline(self):
        for inbound in (False, True):
            read = phone.midcall_withdrawal_reader(inbound=inbound)
            for text in ("Not interested, don't call me again. That is what I hear every day.",
                         "Not interested in this. Stop calling me. I hear it all day."):
                with self.subTest(text, inbound=inbound):
                    self.assertEqual(read(text), phone.MIDCALL_UNSURE)
            self.assertEqual(read("I'm not interested in this role."), phone.MIDCALL_DECLINE)

    def test_and_hang_up_is_one_more_order(self):
        for text in ("Stop calling me and hang up.", "Don't call me again and please cut the call."):
            with self.subTest(text):
                self.assertEqual(phone.classify_outbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)
        self.assertNotEqual(phone.classify_outbound_midcall_withdrawal(
            "Stop calling me and hang up. I hear that daily."), phone.MIDCALL_OPT_OUT)

    def test_a_decline_and_a_withdrawal_keep_their_ways(self):
        for text in ("I'm not interested in this role.", "I want to withdraw my application.", "I sold courses."):
            with self.subTest(text):
                self.assertEqual(phone.classify_outbound_midcall_withdrawal(text),
                                 phone.classify_midcall_withdrawal(text))


class TestWhoLosesTheRecording(unittest.TestCase):
    """Words the gate had not read when the line dropped."""

    def test_only_a_stop_from_somebody_else_throws_it_away(self):
        stranger = agent_mod._gate_stop_by_a_stranger
        for text, expected in (("Wrong number, stop calling me.", True), ("Stop calling me.", False),
                               ("Wrong number.", False), ("I thought it was fine, go on.", False)):
            with self.subTest(text):
                self.assertIs(stranger(text), expected)
        for text, expected in (("I am not Asha, stop calling this number.", True),
                               ("Stop calling me.", False), ("Yes, this is Asha.", False)):
            with self.subTest(text):
                self.assertIs(stranger(text, inbound=True, record_name="Asha Rao"), expected)


if __name__ == "__main__":
    unittest.main()
