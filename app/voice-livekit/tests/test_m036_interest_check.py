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

    async def test_bare_no_gets_one_clarifier_then_a_bare_no_is_reasked_never_the_outro(self):
        # R2: a bare word after the either-or clarifier is not decided; one re-ask, then Q1.
        c, _, _ = await self.coordinator()
        injected, _ = await self._turn(c, "No.")
        self.assertIn(pi.INTEREST_CLARIFY_INSTRUCTION, injected)
        injected, _ = await self._turn(c, "Nahi.")
        self.assertIn(pi.INTEREST_CLARIFY_REASK_INSTRUCTION, injected)
        self.assertNotIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, injected)
        injected, _ = await self._turn(c, "No.")
        self.assertIn(self.q1(c), injected)
        await self._hang_up(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)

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


class TestReviewRound(_Interest):
    """interest-check-REVIEW.md R1 to R6."""

    async def test_r1_recording_objection_takes_the_withdrawal_confirmation(self):
        text = "I don't want this recorded."
        c, _, transport = await self.coordinator({text: _j("consent_declined", "don't want this recorded")})
        injected, _ = await self._turn(c, text)
        self.assertEqual([call["phase"] for call in transport.calls], ["interest"])  # never decided without the judge
        self.assertIn(phone.PHONE_WITHDRAWAL_CONFIRM_TEXT, injected)
        self.assertNotIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, injected)
        self.assertIn("withdrawal", self.interest_lines(c))
        await self._hang_up(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)

    async def test_r1_i_dont_want_it_goes_to_the_judge(self):
        text = "I don't want it."
        c, _, transport = await self.coordinator({text: _j("not_interested", "I don't want it")})
        injected, _ = await self._turn(c, text)
        self.assertEqual([call["phase"] for call in transport.calls], ["interest"])
        self.assertIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, injected)
        await self._hang_up(c)

    async def test_r2_clarifier_then_yes_judged_busy_takes_the_callback(self):
        c, _, transport = await self.coordinator({"yes": jw._busy("yes")})
        await self._turn(c, "No.")
        injected, _ = await self._turn(c, "yes")
        self.assertEqual(len(transport.calls), 1)  # a bare yes after the clarifier is judged
        self.assertIn(phone.PHONE_REVOCATION_BUSY_CONFIRM_TEXT, injected)
        await self._hang_up(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)

    async def test_r2_clarifier_then_yes_judged_unclear_reasks_then_questions(self):
        c, _, _ = await self.coordinator({"yes": _j("unclear", ""), "haan": _j("unclear", "")})
        await self._turn(c, "No.")
        injected, _ = await self._turn(c, "yes")
        self.assertIn(pi.INTEREST_CLARIFY_REASK_INSTRUCTION, injected)
        injected, _ = await self._turn(c, "haan")
        self.assertIn(self.q1(c), injected)
        await self._hang_up(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)

    async def test_r2_clarifier_then_not_a_good_time_takes_the_callback(self):
        text = "Not a good time."
        c, _, _ = await self.coordinator({text: jw._busy("Not a good time")})
        await self._turn(c, "No.")
        injected, _ = await self._turn(c, text)
        self.assertIn(phone.PHONE_REVOCATION_BUSY_CONFIRM_TEXT, injected)
        await self._hang_up(c)

    async def test_r2_clarifier_then_not_interested_ends(self):
        c, _, transport = await self.coordinator()
        await self._turn(c, "No.")
        injected, _ = await self._turn(c, "Not interested.")
        self.assertEqual(transport.calls, [])  # explicit: decided at once
        self.assertIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, injected)
        await self._deliver_and_finish(c)
        self.assertIn("candidate.not_interested", c.client.event_types)

    async def test_r2_clarifier_then_the_role_is_fine_asks_question_one(self):
        text = "The role is fine, go ahead."
        c, _, _ = await self.coordinator({text: _j("interested", "The role is fine, go ahead")})
        await self._turn(c, "No.")
        injected, _ = await self._turn(c, text)
        self.assertIn(self.q1(c), injected)
        await self._hang_up(c)

    async def test_r3_short_judged_not_interested_is_clarified_first(self):
        text = "nope, sorry"
        c, _, _ = await self.coordinator({text: _j("not_interested", "nope, sorry")})
        injected, _ = await self._turn(c, text)
        self.assertIn(pi.INTEREST_CLARIFY_INSTRUCTION, injected)
        self.assertNotIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, injected)
        await self._hang_up(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)

    async def test_r4_silence_nudge_repeats_the_interest_ask_never_question_one(self):
        with patch.object(agent_mod, "CANDIDATE_SILENCE_PROMPT_SEC", 0.05):
            c, _, _ = await self.coordinator()
            c.agent_listening.set()
            for _ in range(100):
                await __import__("asyncio").sleep(0.01)
                if pi.INTEREST_SILENCE_NUDGE_TEXT in c.session.spoken:
                    break
        self.assertIn(pi.INTEREST_SILENCE_NUDGE_TEXT, c.session.spoken)
        self.assertNotIn(phone.PHONE_SILENCE_PROMPT_TEXT, c.session.spoken)
        self.assertNotIn(self.q1(c), c.session.spoken)
        self.assertIn("silence_nudge", self.interest_lines(c))
        # It counted as one unclear: the next unclear reply goes on to the questions.
        injected, _ = await self._turn(c, "hmm")
        self.assertIn(self.q1(c), injected)
        await self._hang_up(c)

    async def test_r5_wrong_person_ends_politely_on_the_candidate_ended_path(self):
        text = "This is his brother speaking."
        c, _, _ = await self.coordinator({text: _j("wrong_person", "This is his brother speaking")})
        injected, _ = await self._turn(c, text)
        self.assertIn("candidate-end compliance closing", injected)
        self.assertNotIn(pi.INTEREST_REASK_INSTRUCTION, injected)
        self.assertIn("wrong_person", self.interest_lines(c))
        await self._deliver_and_finish(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)
        self.assertEqual(c.client.committed_keys, [])

    async def test_r6_interest_turn_fallback_is_the_short_fixed_ask(self):
        c, _, _ = await self.coordinator()
        await self._turn(c, "Hello?")
        snapshot = c.agent._endpointing_reply_snapshot  # noqa: SLF001 — the live reply snapshot
        self.assertEqual(snapshot["fallback"], pi.INTEREST_DECISION_FALLBACK_TEXT)
        self.assertEqual(snapshot["phase"], "interest_check")
        await self._hang_up(c)


class TestSourceNeutralAddendum3(_Interest):
    async def test_how_did_you_get_my_profile_is_answered_without_a_source_claim(self):
        q = "I never applied anywhere, how did you get my profile?"
        c, _, _ = await self.coordinator({q: _j("question", "how did you get my profile", question="other")})
        injected, _ = await self._turn(c, q)
        self.assertIn(pi.INTEREST_ANSWER_INSTRUCTION, injected)
        self.assertIn("don't have the details of how their profile reached the team", injected)
        self.assertNotIn("came across their profile", injected)
        # The fixed fallback the turn would speak makes no claim either.
        snapshot = c.agent._endpointing_reply_snapshot  # noqa: SLF001
        self.assertFalse(pi.has_source_claim(snapshot["fallback"]))
        await self._hang_up(c)


class TestCallbackLegReturnCheck(_Interest):
    """Decision 5: after the return check ("is now a good time?") the SAME
    reader decides: yes -> Q1; not now -> today's busy confirmation; no -> outro."""

    async def test_yes_goes_to_question_one(self):
        c, _, _ = await self.coordinator()
        injected, _ = await self._turn(c, "Haan ji.")
        self.assertIn(self.q1(c), injected)
        await self._hang_up(c)

    async def test_not_now_takes_the_busy_confirmation(self):
        text = "Not now, call me tomorrow."
        c, _, _ = await self.coordinator({text: jw._busy("call me tomorrow")})
        injected, _ = await self._turn(c, text)
        self.assertIn(phone.PHONE_REVOCATION_BUSY_CONFIRM_TEXT, injected)
        await self._hang_up(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)

    async def test_not_interested_still_ends(self):
        c, _, _ = await self.coordinator()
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
