"""M065: during the questions of an inbound call a stop is SURE, UNSURE or none.

Sure: the call ends as it does today. Unsure: nothing ends and nothing is
stored; the existing confirmation question asks, once in a call. Through the
REAL ``_run_native_phone_screening``. Synthetic people only.
"""

from __future__ import annotations

import functools
from unittest.mock import patch

from tests import test_phone_midcall_opt_out as mid

import phone_inbound as inbound  # noqa: E402

agent_mod, phone = mid.agent_mod, mid.phone
ASK, ASK_AGAIN, BYE = (phone.PHONE_WITHDRAWAL_CONFIRM_TEXT, phone.PHONE_WITHDRAWAL_CONFIRM_REASK_TEXT,
                       phone.PHONE_OPT_OUT_TEXT)
STORY = "The first thing I heard every day was please don't call me again."
SURE = ("Stop calling me.", "Don't call me again, thank you.", "I'm not interested, please remove my number from your list.",
        "Well, I did five years of sales there. Please don't call me again.", "Mujhe dobara call mat karna.",
        "कृपया मुझे कॉल न करें.", "Stop calling me. Thank you, bye.")
UNSURE = (STORY, "I am happy where I am with my family, so please stop calling me.", "Don't call me again please tonight.",
          "I want to withdraw my application.", "Not interested, don't call me again. That is what I hear every day.")


class Unsure(mid._OrchestratorCase):
    async def call(self, *, inbound_call=True):
        real = agent_mod._run_native_phone_screening
        opening = inbound.InboundOpening() if inbound_call else None
        with patch.object(agent_mod, "_run_native_phone_screening",
                          functools.partial(real, inbound_opening=opening)):
            c = await mid._make_coordinator()
        self.owed = c.state.question_at(c.state.cursor).spoken_text
        return c

    async def says(self, c, text, expected, **kw):
        injected, swallowed = await self._turn(c, text, **kw)
        for line in (ASK, ASK_AGAIN, BYE):
            self.assertEqual(line in injected, line == expected, (text, injected[:300]))
        if expected == "owed":
            self.assertIn(self.owed, injected)
        return swallowed

    def logged(self, c):
        return self._categories(c.log, "phone_midcall_withdrawal")

    async def test_the_three_results(self):
        for texts, klass in ((SURE, phone.MIDCALL_OPT_OUT), (UNSURE, phone.MIDCALL_UNSURE),
                             (("I'm not interested in this role.",), phone.MIDCALL_DECLINE),
                             (("I called forty people a day.", "The customer said, lose my number."), None)):
            for text in texts:
                with self.subTest(text=text):
                    self.assertEqual(phone.classify_inbound_midcall_withdrawal(text), klass)

    async def test_a_sure_stop_ends_the_call_at_once(self):
        c = await self.call()
        await self.says(c, SURE[3], BYE)
        await self._deliver_and_finish(c)
        self._assert_opted_out(c)

    async def test_unsure_asks_and_stop_ends_it(self):
        for reply in ("Stop.", "Yes, please stop here.", "Stop calling me.", "I already have a job, so don't call me again."):
            with self.subTest(reply=reply):
                c = await self.call()
                await self.says(c, STORY, ASK)
                self.assertEqual(c.client.event_types, [])
                self.assertEqual(c.client.committed_keys, [])
                await self.says(c, reply, BYE)
                await self._deliver_and_finish(c)
                self._assert_opted_out(c)
                self.assertIn("unsure_confirm_asked", self.logged(c))

    async def test_carry_on_asks_the_owed_question_and_a_later_unsure_turn_is_an_answer(self):
        c = await self.call()
        await self.says(c, STORY, ASK)
        await self.says(c, "No, let's carry on.", "owed")
        await self.says(c, STORY, None)
        await self.says(c, "Stop calling me.", BYE)  # a sure one still ends it
        await self._deliver_and_finish(c)
        self.assertEqual(c.client.event_types, ["candidate.opt_out"])

    async def test_two_unclear_replies_are_no_stop(self):
        for second in ("Okay.", "Every customer told me to stop.", "He shouted, stop calling me."):
            with self.subTest(second=second):
                c = await self.call()
                await self.says(c, STORY, ASK)
                await self.says(c, "The customer told me don't call me again.", ASK_AGAIN)
                await self.says(c, second, "owed")
                self.assertIn("unsure_unclear_continue", self.logged(c))
                await self.says(c, STORY, None)
                await self._hang_up(c)
                self.assertEqual(c.client.event_types, [])

    async def test_the_rest_of_the_second_unclear_reply_may_still_say_stop(self):
        c = await self.call()
        await self.says(c, STORY, ASK)
        await self.says(c, "Hmm.", ASK_AGAIN)
        await self.says(c, "Well.", "owed")
        await self.says(c, "Stop here.", BYE, continuation=True)
        await self._deliver_and_finish(c)
        self._assert_opted_out(c)

    async def test_a_hang_up_on_the_question_is_a_stop(self):
        c = await self.call()
        await self.says(c, STORY, ASK)
        await self._hang_up(c)
        self._assert_opted_out(c)
        self.assertIn("latched_drop", self.logged(c))

    async def silent(self, c):
        with patch.object(agent_mod, "CANDIDATE_SILENCE_PROMPT_SEC", 0.001), \
             patch.object(agent_mod, "CANDIDATE_SILENCE_END_SEC", 0.001), \
             patch.object(agent_mod, "CANDIDATE_SILENCE_SECOND_NUDGE_SEC", 0.001):
            c.agent_listening.set()
            await self._await_task(c)

    async def test_silence_on_the_question_is_silence(self):
        plain = await self.call()
        await self.silent(plain)
        c = await self.call()
        await self.says(c, STORY, ASK)
        await self.silent(c)
        self.assertEqual(c.client.event_types, plain.client.event_types)
        self.assertNotIn("candidate.opt_out", c.client.event_types)
        self.assertIn("unsure_silence", self.logged(c))

    async def test_a_fragment_that_makes_it_sure_ends_the_call(self):
        c = await self.call()
        await self.says(c, "I am happy where I am with my family, so stop calling me.", ASK)
        # One clause cut in two stays one clause: the question stands ...
        self.assertTrue(await self.says(c, "and please don't call me again.", None, continuation=True))
        # ... and a sentence of its own ends the call.
        await self.says(c, "Really. Please don't call me again.", BYE, continuation=True)
        await self._deliver_and_finish(c)
        self._assert_opted_out(c)

    async def test_a_fragment_that_makes_it_harmless_releases_the_question(self):
        c = await self.call()
        with patch.object(phone, "classify_inbound_midcall_withdrawal",
                          lambda text: None if "scripts" in text else phone.MIDCALL_UNSURE):
            c2 = await self.call()
        await self._hang_up(c)
        await self.says(c2, "I don't want these calls", ASK)
        await self.says(c2, "to be only scripts.", "owed", continuation=True)
        await self._hang_up(c2)
        self.assertEqual(c2.client.event_types, [])

    async def test_a_plain_decline_keeps_todays_way(self):
        for inbound_call in (True, False):
            with self.subTest(inbound=inbound_call):
                c = await self.call(inbound_call=inbound_call)
                await self.says(c, "I'm not interested in this role.", ASK)
                await self.says(c, "Okay.", ASK_AGAIN)
                await self.says(c, "Okay.", BYE)
                await self._deliver_and_finish(c)
                self._assert_opted_out(c)
                self.assertIn("ambiguous_after_reask", self.logged(c))
                c = await self.call(inbound_call=inbound_call)
                await self.says(c, "I'm not interested in this role.", ASK)
                await self.silent(c)
                self._assert_opted_out(c)

    async def test_an_outbound_call_never_hears_unsure(self):
        c = await self.call(inbound_call=False)
        await self.says(c, "I want to withdraw my application.", BYE)
        await self._deliver_and_finish(c)
        self._assert_opted_out(c)


if __name__ == "__main__":
    import unittest
    unittest.main()
