"""M065: during the questions of an inbound call a stop is SURE, UNSURE or none.

Sure: the call ends as it does today. Unsure: nothing ends and nothing is
stored; the existing confirmation question asks, twice in a call at most. Through the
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
        "I'm not interested. Please don't call me again.", "Mujhe dobara call mat karna.", "Please call na karein.",
        "कृपया मुझे कॉल न करें.", "मुझे दोबारा कॉल मत कीजिए.", "Stop calling me. Thank you, bye.",
        # A plain stop as a wish; it only got the question before.
        "I would like not to be called again.",
        "Put me on the do not call list.", "Can you please put me on the do not call list?",
        # The order and a plain reason of their own.
        "Don't call me, I already have a job.", "I got another job, please don't call again.",
        "Stop calling me, I am driving.", "I'm fed up with these calls. Stop calling me.",
        "Mujhe job mil gayi hai, call mat karna.",
        "Please take me off your calling list, I am not interested in this.", "I'm not interested in it anymore, stop calling me.",
        "Stop calling me, I am not interested in any of this at all.", "I'm not interested in your company, don't call me again.",
        "Remove my number, I'm not interested in the role.", "I am not interested in that, please don't call me again.",
        # Nothing but orders.
        "Please stop calling me. I don't want to be contacted about this anymore.", "Haan, call mat karna.")
UNSURE = (STORY, "I am happy where I am with my family, so please stop calling me.", "Don't call me again please tonight.",
          "I want to withdraw my application.", "Not interested, don't call me again. That is what I hear every day.",
          # The teller pauses behind the quote, or a real stop behind an answer: only the whole turn can be sure.
          "He was rude. Don't call me again.", "It was very late. Stop calling me.",
          "Well, I did five years of sales there. Please don't call me again.",
          # A complete Hindi sentence about somebody else's request.
          "उसने बोला मुझे कॉल मत करो.", "ग्राहक ने कहा कॉल मत करो.", "Bola mujhe call mat karo.",
          # Explicit requests in other words.
          "He said put me on the do not call list.", "I put my number on the do not call list.",
          "I am not interested in this course, stop calling me.",
          "Not interested in this. Stop calling me. I hear it all day.", "I am working in sales. Don't call me again.", "She was busy. Stop calling me, I already have a job.",
          "I already have a job, stop calling me, she said.",
          "Can you please stop calling me, I am getting too many calls from your company.",
          "I want to go on your do not call list please, my wife is angry.", "Mark this number as DND.", "No more calls from your side please.",
          "I don't want to be contacted by your company.",
          "My number should be taken off your list.", "Please get my number deleted.", "Kindly delete my contact details.",
          "Mera number apni list se nikal do.", "मेरा नंबर सिस्टम से डिलीट कर दीजिए.",
          "Please ab call na karein yahan.", "मुझे कॉल नहीं चाहिए.",
          "Not interested in anything, so please stop calling me.", "If you call me once more I'll complain about it.",
          "Listen, I'm at a wedding, everybody is waiting, don't call me again, okay?",
          "He is my brother and he answered, but stop calling me.")
NEITHER = ("I called forty people a day.", "I never stop calling until I get a clear answer.", "I call them again after two days.",
           "I would remove the lead from the list and move on.", "I don't call after nine at night.", "We had no calls on Sundays.",
           "I handled complaints from customers for two years.", "I delete old leads from the CRM each month.",
           "I was not called for the second round.", "I have no problem with more calls.", "मैं रोज सौ कॉल करता था.",
           "Mujhe calling ka do saal ka experience hai.", "Don't call me now, call me tomorrow.", "Can you call me later?")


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
                             (NEITHER, None)):
            for text in texts:
                with self.subTest(text=text):
                    self.assertEqual(phone.classify_inbound_midcall_withdrawal(text), klass)

    async def test_one_foreign_word_and_it_is_not_sure(self):
        for text in ("I am not interested in this, she said, stop calling me.", "He is not interested in this, stop calling."):
            with self.subTest(text=text):
                self.assertNotEqual(phone.classify_inbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)

    async def test_plain_orders_in_other_words_get_the_question(self):
        shared = agent_mod.classify_answer_text
        for text in ("I don't want calls from you.", "I want to be removed from your list.", "Please opt me out of this.",
                     "Do not reach out to me again.", "Opt me out.", "I'd like to be taken off your list.",
                     "Never reach out again.", "I need my name removed from your database.",
                     "Don't get in touch with me again."):
            with self.subTest(text=text):
                self.assertEqual(phone.classify_inbound_midcall_withdrawal(text, shared=shared), phone.MIDCALL_UNSURE)
                self.assertEqual(phone.classify_inbound_midcall_withdrawal(text), phone.MIDCALL_UNSURE)
        for text in ("I don't want to be removed from your list.", "Please don't opt me out.", "I never opted out.",
                     "Did I ask to be removed from your list?", "I asked to be removed from the project.",
                     "Customers say I don't want calls from you.", "They don't reach out to me again.",
                     "Why did you not reach out to me again?", "I don't want calls to drop.",
                     "I don't want to miss calls from you.", "I don't want calls from you to stop.",
                     "I want to be removed from the night shift.", "Don't contact me tomorrow, call on Monday."):
            with self.subTest(text=text):
                self.assertIsNone(phone.classify_inbound_midcall_withdrawal(text, shared=shared))
        c = await self.call()
        await self.says(c, "I want to be removed from your list.", ASK)
        await self._hang_up(c)

    def test_the_hindi_not_behind_the_verb(self):
        shared = agent_mod.classify_answer_text
        read = inbound.inbound_reader(shared)
        for behind, front in (
                ("Mujhe call karna mat.", "Mujhe call mat karna."), ("Dobara phone karna mat.", "Dobara phone mat karna."),
                ("Mujhe call karo mat.", "Mujhe call mat karo."), ("Is number pe call karna mat please.", "Is number pe call mat karna please."),
                ("मुझे कॉल करना मत।", "मुझे कॉल मत करना।"), ("दोबारा फोन करना मत।", "दोबारा फोन मत करना।"),
                ("Kal call karna mat.", "Kal call mat karna."), ("Abhi call karna mat.", "Abhi call mat karna.")):
            with self.subTest(text=behind):
                self.assertEqual(read(behind), read(front))
                self.assertEqual(phone.classify_inbound_midcall_withdrawal(behind, shared=shared),
                                 phone.classify_inbound_midcall_withdrawal(front, shared=shared))
        for text in ("Mujhe call karna mat.", "मुझे कॉल करना मत।", "Mera number rakhna mat, delete karo.",
                     "Mera number rakho mat.", "मेरा नंबर रखना मत।"):
            with self.subTest(text=text):
                self.assertEqual(read(text), phone.CLASSIFY_OPT_OUT)
                self.assertIn(phone.classify_inbound_midcall_withdrawal(text, shared=shared),
                              (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE))
        for text in ("Mujhe call karna mat bhoolna.", "Kal mujhe phone karna mat bhulna.", "Call karna mat bhooliye.",
                     "मुझे कॉल करना मत भूलना।", "Call cut karna mat.", "Call kaatna mat, main sun rahi hoon.",
                     "Abhi call rakhna mat, ek minute.", "Phone rakhna mat.", "Call karna mat band karo.",
                     "Number delete karna mat."):
            with self.subTest(text=text):
                self.assertNotEqual(read(text), phone.CLASSIFY_OPT_OUT)
                self.assertIsNone(phone.classify_inbound_midcall_withdrawal(text, shared=shared))

    def test_a_reply_that_was_reordered_never_counts_as_consent(self):
        read = inbound.inbound_reader(lambda text, **_: phone.CLASSIFY_HUMAN if "mat karna" in text else None)
        self.assertIsNone(read("Abhi phone karna mat."))

    def test_a_bare_opt_me_out_is_an_order_before_the_questions(self):
        read = inbound.inbound_reader(agent_mod.classify_answer_text)
        for text in ("Opt me out.", "opt me out", "Please opt me out.", "Hello, opt me out please.",
                     "Can you opt me out?"):
            self.assertEqual(read(text), phone.CLASSIFY_OPT_OUT, text)
        for text in ("Don't opt me out.", "They opt me out."):
            self.assertNotEqual(read(text), phone.CLASSIFY_OPT_OUT, text)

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

    async def test_carry_on_asks_the_owed_question_and_the_third_unsure_turn_is_an_answer(self):
        c = await self.call()
        for _ in range(2):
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
                await self._hang_up(c)
                self.assertEqual(c.client.event_types, [])

    async def test_a_real_stop_after_carry_on_is_asked_again(self):
        late = "Can you please stop calling me, I am getting too many calls from your company."
        for end in ("Stop.", "I'd rather not be called again.", None):
            with self.subTest(end=end):
                c = await self.call()
                await self.says(c, STORY, ASK)
                await self.says(c, "Carry on.", "owed")
                await self.says(c, late, ASK)
                if end is None:
                    await self._hang_up(c)
                else:
                    await self.says(c, end, BYE)
                    await self._deliver_and_finish(c)
                self._assert_opted_out(c)

    async def test_the_second_question_keeps_its_rules(self):
        c = await self.call()
        await self.says(c, STORY, ASK)
        await self.says(c, "Carry on.", "owed")
        await self.says(c, STORY, ASK)
        await self.says(c, "Okay.", ASK_AGAIN)
        await self.says(c, "Okay.", "owed")
        await self._hang_up(c)
        self.assertEqual(c.client.event_types, [])

    async def test_carry_on_after_an_unsure_turn_leaves_the_decline_its_question(self):
        c = await self.call()
        await self.says(c, STORY, ASK)
        await self.says(c, "Carry on.", "owed")
        await self.says(c, "I'm not interested in this role.", ASK)
        await self._hang_up(c)
        self._assert_opted_out(c)

    async def test_the_rest_of_the_second_unclear_reply_may_still_say_stop(self):
        c = await self.call()
        await self.says(c, STORY, ASK)
        await self.says(c, "Hmm.", ASK_AGAIN)
        await self.says(c, "Well.", "owed")
        await self.says(c, "Stop here.", BYE, continuation=True)
        await self._deliver_and_finish(c)
        self._assert_opted_out(c)

    async def test_the_reply_in_either_language(self):
        def read(text):
            return phone.classify_unsure_confirm_reply(
                text, phone.classify_inbound_midcall_withdrawal(text), agent_mod.classify_answer_text)
        for verdict, texts in (
                (phone.WITHDRAWAL_REPLY_STOP, (
                    "Haan, band kar dijiye.", "Yahin rok dijiye.", "Nahi chahiye.", "Haan, bas karo.", "हाँ, बंद कर दीजिए.",
                    "रोक दीजिए.", "नहीं चाहिए.", "Yes, close it.", "That's enough.", "I'd rather not be called again.")),
                (phone.WITHDRAWAL_REPLY_CONTINUE, (
                    "Carry on.", "Nahi nahi, band mat karo.", "Band mat kijiye, aage badhiye.", "जारी रखिए.",
                    "बंद मत कीजिए.", "No, don't stop.", "Haan, continue karo.")),
                (phone.WITHDRAWAL_REPLY_AMBIGUOUS, (
                    "Yes.", "Haan.", "Okay.", "Kya?", "I said customers say stop.", "He told me to stop."))):
            for text in texts:
                with self.subTest(text=text):
                    self.assertEqual(read(text), verdict)
        c = await self.call()
        await self.says(c, STORY, ASK)
        await self.says(c, "Haan, band kar dijiye.", BYE)
        await self._deliver_and_finish(c)
        self._assert_opted_out(c)

    async def test_take_me_off_this_job_in_reply_ends_the_call(self):
        for text in ("Yes, just take me off that job.", "Take me off this job.", "Haan, mujhe is job se hata do."):
            with self.subTest(text=text):
                c = await self.call()
                await self.says(c, STORY, ASK)
                await self.says(c, text, BYE)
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
        await self.says(c, "No calls from you", ASK)
        await self.says(c, "people, please don't call me again.", BYE, continuation=True)
        await self._deliver_and_finish(c)
        self._assert_opted_out(c)

    async def test_a_fragment_behind_other_words_leaves_the_question(self):
        c = await self.call()
        await self.says(c, "I am happy where I am with my family, so stop calling me.", ASK)
        # One clause cut in two stays one clause: the question stands ...
        self.assertTrue(await self.says(c, "and please don't call me again.", None, continuation=True))
        # ... and so it does with a sentence of its own: the joined turn counts as a whole.
        self.assertTrue(await self.says(c, "Really. Please don't call me again.", None, continuation=True))
        await self._hang_up(c)
        self._assert_opted_out(c)

    async def test_a_fragment_that_makes_it_harmless_releases_the_question(self):
        c = await self.call()
        with patch.object(phone, "classify_inbound_midcall_withdrawal",
                          lambda text, shared=None: None if "scripts" in text else phone.MIDCALL_UNSURE):
            c2 = await self.call()
        await self._hang_up(c)
        await self.says(c2, "I don't want these calls", ASK)
        await self.says(c2, "to be only scripts.", "owed", continuation=True)
        await self._hang_up(c2)
        self.assertEqual(c2.client.event_types, [])

    async def test_a_time_beside_a_removal_does_not_hide_it(self):
        for text in ("I will call you later. Please remove my number.", "Talk later, and delete my number.",
                     "Yes, now is fine, but remove my number after that."):
            with self.subTest(text=text):
                c = await self.call()
                await self.says(c, text, ASK)
                await self._hang_up(c)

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
