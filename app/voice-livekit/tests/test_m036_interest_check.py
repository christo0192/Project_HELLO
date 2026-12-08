"""The opening interest check through the REAL native coordinator (A1 to A4, A10).

The gate's interest line is stood in by `result.interest_open=True` and the
interest line as the latest bot line; the judge is the recorded-transport
harness of `test_phone_gate_judge_wiring` (no provider), keyed by utterance.
"""

from __future__ import annotations

import os
import unittest
from unittest.mock import patch

from tests import gate_replay as gr  # installs the SDK stub first
from tests import test_phone_gate_judge_wiring as jw

import agent as agent_mod  # noqa: E402
import phone  # noqa: E402
import phone_interest as pi  # noqa: E402

ON = {"PHONE_GATE_JUDGE": "llm", "PHONE_M036_BUNDLE": "on", pi.FLAG: "on"}
ROLE_LINE = "This is about the Sales role at Interview Kickstart. Would you be interested in hearing about it?"


def _j(intent, evidence, **extra):
    return gr.judge_json(intent, evidence, **extra)


class _Interest(jw._OrchestratorCase):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        env = patch.dict(os.environ, ON)
        env.start()
        self.addCleanup(env.stop)

    async def coordinator(self, answers=(), *, interest=True):
        window, transport, logs = jw._window(dict(answers))
        original = phone.PhoneGateResult

        def result(*args, **kwargs):
            return original(*args, **{**kwargs, "interest_open": interest})

        with patch.object(phone, "PhoneGateResult", result):
            c = await jw._coordinator(window)
        return c, window, transport

    def interest_lines(self, c):
        return self._categories(c.log, pi.LOG_TYPE, "info")

    def q1(self, c):
        return c.state.question_at(c.state.cursor).spoken_text


class TestOneReadingPerReplyA1(_Interest):
    async def test_question_one_waits_and_the_window_is_paused(self):
        c, window, transport = await self.coordinator()
        self.assertNotIn(self.q1(c), c.session.spoken)
        self.assertTrue(window.paused)
        window.on_final("No.")
        self.assertEqual(transport.calls, [])  # no speculative post_consent judgement
        await self._hang_up(c)

    async def test_plain_no_is_never_a_withdrawal_or_busy_confirmation(self):
        for reply in ("No.", "Nahi.", "Not interested."):
            with self.subTest(reply=reply):
                c, _, transport = await self.coordinator()
                injected, _ = await self._turn(c, reply)
                self.assertNotIn(phone.PHONE_WITHDRAWAL_CONFIRM_TEXT, injected)
                self.assertNotIn(phone.PHONE_REVOCATION_BUSY_CONFIRM_TEXT, injected)
                self.assertLessEqual(len(transport.calls), 1)
                self.assertTrue(all(call["phase"] == "interest" for call in transport.calls))
                await self._hang_up(c)
                self.assertNotIn("candidate.opt_out", c.client.event_types)

    async def test_recording_and_do_not_call_keep_their_existing_paths(self):
        c, _, _ = await self.coordinator()
        injected, _ = await self._turn(c, "Please don't call me again.")
        self.assertIn(phone.PHONE_OPT_OUT_TEXT, injected)
        await self._deliver_and_finish(c)
        self.assertIn("candidate.opt_out", c.client.event_types)


class TestDecisions(_Interest):
    async def test_yes_asks_question_one_and_reopens_the_window(self):
        c, window, transport = await self.coordinator()
        injected, _ = await self._turn(c, "Haan ji.")
        self.assertIn(self.q1(c), injected)
        self.assertFalse(window.paused)
        self.assertEqual(transport.calls, [])  # deterministic
        self.assertIn("interested", self.interest_lines(c))
        await self._hang_up(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)

    async def test_explicit_not_interested_ends_at_once_as_not_interested(self):
        c, _, _ = await self.coordinator()
        injected, _ = await self._turn(c, "No thanks, I'm happy where I am.")
        self.assertIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, injected)
        await self._deliver_and_finish(c)
        self.assertIn("candidate.not_interested", c.client.event_types)
        self.assertNotIn("assessment.completed", c.client.event_types)
        self.assertEqual(c.client.committed_keys, [])
        self.assertIn("candidate_not_interested", self._categories(c.log, "phone_room_teardown", "info"))

    async def test_bare_no_gets_one_clarifier_then_the_second_no_ends(self):
        c, _, _ = await self.coordinator()
        injected, _ = await self._turn(c, "No.")
        self.assertIn(pi.INTEREST_CLARIFY_INSTRUCTION, injected)
        injected, _ = await self._turn(c, "Nahi.")
        self.assertIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, injected)
        await self._deliver_and_finish(c)
        self.assertIn("candidate.not_interested", c.client.event_types)

    async def test_bare_no_then_not_a_good_time_takes_the_callback_flow(self):
        later = "Abhi time nahi hai, baad mein call karo."
        c, _, _ = await self.coordinator({later: jw._busy("baad mein call karo")})
        await self._turn(c, "No.")
        injected, _ = await self._turn(c, later)
        self.assertIn(phone.PHONE_REVOCATION_BUSY_CONFIRM_TEXT, injected)
        await self._hang_up(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)

    async def test_two_questions_answered_the_third_deferred_then_yes(self):
        qs = ["What is this role about?", "Is it remote?", "What is the salary?"]
        c, _, _ = await self.coordinator({q: _j("question", q.rstrip("?"), question="other") for q in qs})
        first, _ = await self._turn(c, qs[0])
        second, _ = await self._turn(c, qs[1])
        third, _ = await self._turn(c, qs[2])
        self.assertIn(pi.INTEREST_ANSWER_INSTRUCTION, first)
        self.assertIn(pi.INTEREST_ANSWER_INSTRUCTION, second)
        self.assertIn(pi.INTEREST_DECIDE_INSTRUCTION, third)
        self.assertNotIn(pi.INTEREST_ANSWER_INSTRUCTION, third)
        injected, _ = await self._turn(c, "Okay, yes.")
        self.assertIn(self.q1(c), injected)
        await self._hang_up(c)

    async def test_unclear_twice_goes_on_to_the_questions(self):
        c, _, _ = await self.coordinator()
        first, _ = await self._turn(c, "Hello?")
        self.assertIn(pi.INTEREST_REASK_INSTRUCTION, first)
        second, _ = await self._turn(c, "hmm")
        self.assertIn(self.q1(c), second)
        self.assertIn("unclear_proceed", self.interest_lines(c))
        await self._hang_up(c)

    async def test_end_call_stays_end_call(self):
        bye = "Okay bye, I have to go now."
        c, _, _ = await self.coordinator({bye: _j("end_call", "I have to go now")})
        injected, _ = await self._turn(c, bye)
        self.assertNotIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, injected)
        await self._deliver_and_finish(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)

    async def test_judge_question_on_a_mixed_reply_then_no(self):
        q = "Who is this, how did you get my number?"
        c, _, _ = await self.coordinator({q: _j("question", "how did you get my number", question="other")})
        injected, _ = await self._turn(c, q)
        self.assertIn("never name a website", injected)
        injected, _ = await self._turn(c, "Not interested.")
        self.assertIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, injected)
        await self._hang_up(c)


class TestOffIsTodayA10(_Interest):
    async def test_interest_closed_asks_question_one_in_the_preloop_as_today(self):
        c, window, _ = await self.coordinator(interest=False)
        self.assertEqual(c.session.spoken[-1], self.q1(c))
        self.assertFalse(window.paused)
        self.assertEqual(self.interest_lines(c), [])
        await self._hang_up(c)


if __name__ == "__main__":
    unittest.main()
