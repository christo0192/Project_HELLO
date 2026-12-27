"""A stop during the questions of a call WE made: sure, unsure or none.

The same rules as on a call they made (`test_phone_inbound_unsure_stop`): a sure
one ends the call, an unsure one gets the existing confirmation question, at
most twice in a call. Through the REAL ``_run_native_phone_screening``.
Synthetic people only.
"""

from __future__ import annotations

import unittest
from unittest.mock import patch

from tests import test_phone_inbound_doubtful_stops as inbound_lists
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
        self.assertIs(agent_mod._midcall_withdrawal_reader(inbound=False), phone.classify_outbound_midcall_withdrawal)
        self.assertIs(agent_mod._midcall_withdrawal_reader(inbound=True).func, phone.classify_inbound_midcall_withdrawal)

    def test_a_request_beside_not_interested_is_no_plain_decline(self):
        for inbound in (False, True):
            read = agent_mod._midcall_withdrawal_reader(inbound=inbound)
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


#: The opposite of a stop, and orders that only look like it.
KEEP_ME = (
    "Please don't delete my number.", "Do not remove my number from your list.", "Don't remove my number.",
    "Please do not delete my details.", "Don't take me off your list.", "Don't take my number off the list.",
    "Never delete my number.", "Don't block my number.", "Please don't remove me from the list, I want this job.",
    "I don't want you to remove my number.", "You should not delete my number.", "Mera number delete mat karo.",
    "Mera number mat hatao.", "Did you delete my number?",
    # Hopes and fears.
    "I hope you didn't delete my number.", "I hope you won't delete my number.", "I hope you don't remove me from the list.",
    "I am afraid you deleted my number.", "I'm worried you will remove my number.", "Hopefully you didn't block my number.")
REMOVE_ME = (
    "Why don't you just remove my number.", "You don't remove my number, stop calling me.",
    "Don't call me and remove my number.", "Don't call me again, delete my number.",
    "You did not remove my number.", "Please remove my number, don't call.", "Remove my number from your list.",
    "Don't delete my number, just stop calling me.",
    "I never want you to call me again.", "I don't ever want you to call me again.", "I hope you delete my number.",
    "I hope you never call me again.", "I hope you stop calling me.")


class TestKeepMyNumber(unittest.TestCase):
    def test_a_request_to_keep_the_number_is_no_stop(self):
        for inbound in (False, True):
            read = agent_mod._midcall_withdrawal_reader(inbound=inbound)
            for text in KEEP_ME:
                with self.subTest(text, inbound=inbound):
                    self.assertIsNone(read(text))
                    self.assertFalse(agent_mod._gate_words_are_a_stop(text, inbound=inbound))
                    # Nor is it a yes to the recording.
                    self.assertNotEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_HUMAN)

    def test_off_the_speaker_or_hold_is_about_this_call(self):
        for inbound in (False, True):
            read = agent_mod._midcall_withdrawal_reader(inbound=inbound)
            for text in ("Can you take me off speaker?", "Please take me off hold.", "Take me off mute.",
                         "Please take me off loudspeaker, I can't hear you.", "You put me on hold, take me off.",
                         "Take me off the call.", "Mera number hatao mat.", "Number delete karo mat.", "नंबर हटाओ मत"):
                with self.subTest(text, inbound=inbound):
                    self.assertIsNone(read(text))
                    self.assertFalse(agent_mod._gate_words_are_a_stop(text, inbound=inbound))
            for text in ("Take me off hold and take me off your list.", "Take me off your list.", "Mera number hata do na.",
                         "Mera number delete karo, mat call karo.", "You put me on hold, take me off your list."):
                with self.subTest(text, inbound=inbound):
                    self.assertIsNotNone(read(text))
                    self.assertTrue(agent_mod._gate_words_are_a_stop(text, inbound=inbound))

    def test_rather_now_than_another_call_is_no_stop_at_the_gate(self):
        for text in ("Dobara call mat karna, abhi baat karo.", "Main free hoon, dobara call mat karna.",
                     "No need to call back, now is fine.", "No need to call again, we can talk now.",
                     "दोबारा कॉल मत करना, अभी बोलिए.", "I don't want any call right now."):
            with self.subTest(text):
                self.assertFalse(phone.gate_reply_is_a_stop(text))
                self.assertNotEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_HUMAN)
        for text in ("Dobara call mat karna.", "Don't call me again, I am busy now.", "Now is fine, but remove my number.",
                     "Not interested, don't call me again, I am free now."):
            with self.subTest(text):
                self.assertTrue(phone.gate_reply_is_a_stop(text))

    def test_an_order_beside_it_stays_one(self):
        for inbound in (False, True):
            read = agent_mod._midcall_withdrawal_reader(inbound=inbound)
            for text in REMOVE_ME:
                with self.subTest(text, inbound=inbound):
                    self.assertIn(read(text), (phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE))
                    self.assertTrue(agent_mod._gate_words_are_a_stop(text, inbound=inbound))
        self.assertEqual(phone.classify_outbound_midcall_withdrawal(
            "Why don't you delete my number?"), phone.MIDCALL_UNSURE)


class TestAnOrderBeforeTheQuestions(unittest.TestCase):
    """The loose pattern of `main` heard these; before the questions the stop wins."""

    STOPS = (
        "I told you to stop calling.", "I asked you to stop calling me.", "I have told you to stop calling this number.",
        "I already told your people to stop calling.", "I told you never to call me.", "I told you yesterday to stop calling me.",
        "I didn't say call me, I said don't call me.", "Are you going to stop calling me or what?",
        "Don't call that number again.", "Stop calling that number.", "Don't call his number.", "Never call her number again.",
        "Stop calling his phone.", "Stop calling my husband's number.", "Please don't call my mother's number and mine.",
        "Don't call that number again, and not this one either.", "Don't call me on this number again, call my other number.",
        "Don't call me on this number, call me on my other number.",
        "Don't call this number after today, I am changing it, here is my new number.",
    )
    NO_STOPS = (
        "I told him to stop calling.", "I asked them to stop calling me sir.", "They asked me to stop calling.",
        "I told you I stop calling after three tries.", "I asked you to call me tomorrow.", "I told you to call me in the evening.",
        "I didn't say call me, I said call me later.", "I never told you to stop calling.", "I never call that number.",
        "They told me don't call his number.", "He said stop calling her number.", "I stop calling that number after three tries.",
        "If you stop calling that number I am fine.", "Don't call my customer's number.", "Don't call that number now, call after six.",
    )

    def test_an_order_is_a_stop(self):
        for text in self.STOPS:
            for said in (text, text.rstrip(".?").lower()):
                with self.subTest(said):
                    self.assertTrue(agent_mod._gate_words_are_a_stop(said))

    def test_other_peoples_calls_are_no_order(self):
        for text in self.NO_STOPS:
            with self.subTest(text):
                self.assertFalse(agent_mod._gate_words_are_a_stop(text))
                self.assertNotEqual(phone.classify_outbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)


class TestTheInboundLists(unittest.TestCase):
    """What the inbound tests say about removals and times, on a call we make."""

    LISTS = inbound_lists.HeardByTheSharedReader
    #: Not heard during the questions (`main` hears none of them either).
    PASSED = (
        "I am free now, but don't call me again after today.", "I am not interested, please don't call me later.",
        "I'm not asking you, I'm telling you, delete my number.", "I am not saying anything, delete my number.",
        "I'm not saying it again, remove my number.")

    def test_a_removal_is_heard_whatever_the_time(self):
        for text in self.LISTS.WHATEVER_THE_TIME:
            with self.subTest(text):
                self.assertTrue(agent_mod._gate_words_are_a_stop(text))
                self.assertEqual(phone.classify_outbound_midcall_withdrawal(text) in (
                    phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE), text not in self.PASSED)

    #: Nobody asked us to stop, and yet they speak of it: we ask.
    DENIED = (
        "I never said stop calling me.", "I never asked you to remove me.", "I never told you to delete my number.",
        "I never wanted you to remove me.", "Maine nahi bola number delete karo.", "Maine kabhi nahi kaha ki mera number hatao.",
    )

    def test_what_is_no_order_is_none_here_either(self):
        keep = inbound_lists.KeepMyNumber
        for text in self.LISTS.NOT_ORDERED + self.LISTS.NOT_US + keep.KEEP + keep.NEVER_ASKED:
            with self.subTest(text):
                self.assertFalse(agent_mod._gate_words_are_a_stop(text))
                # "I never told you to delete my number": we ask what they want.
                self.assertEqual(phone.classify_outbound_midcall_withdrawal(text) in (
                    phone.MIDCALL_OPT_OUT, phone.MIDCALL_UNSURE), text in self.DENIED)

    def test_will_you_delete_it_is_a_question(self):
        for text in self.LISTS.WILL_YOU:
            with self.subTest(text):
                self.assertFalse(agent_mod._gate_words_are_a_stop(text))
                self.assertEqual(phone.classify_outbound_midcall_withdrawal(text), phone.MIDCALL_UNSURE)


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
