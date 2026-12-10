"""0169 phone bot types through the REAL gate and the REAL native coordinator.

K3: the cold call is frozen. The five ``*_is_byte_identical`` tests compare what
the leg decides (opener, gate arguments, the A13 line), what the gate speaks and
returns, and what the coordinator uses, between today's call and each switch /
type combination that must equal it.
"""

from __future__ import annotations

import asyncio
import os
import unittest
from unittest import mock
from unittest.mock import patch

from tests import gate_replay as gr  # installs the SDK stub first
from tests import test_phone_gate as _fx
from tests import test_phone_gate_judge_wiring as jw
from tests.test_m036_interest_reading import GateGreetingAndInterestLine
from tests.test_phone_conversational_gate import _GateHarness

import agent as agent_mod  # noqa: E402
import phone  # noqa: E402
import phone_interest as pi  # noqa: E402

ROLE = "Sales Program Advisor"
ON = {"PHONE_GATE_JUDGE": "llm", "PHONE_M036_BUNDLE": "on", pi.FLAG: "on", pi.OPENERS_FLAG: "on"}


def _leg(flag, bot_type, *, callback=False):
    """What the agent decides per leg (agent.py, the resolver and the gate call)."""
    opener = pi.opener_type(flag, bot_type)
    interest_on = opener is not None
    return {
        "opener": opener,
        "interest_on": interest_on,
        "interest_return": interest_on and callback is True,
        "gate": {"interest_check": interest_on, "reason_role_title": ROLE if interest_on else None,
                 "interest_return": interest_on and callback is True, **pi.gate_opener_kwargs(opener)},
        "a13": pi.opener_call_summary(opener=opener, interest_return=interest_on and callback is True,
                                      consent_availability=True),
    }


def _today(flag, *, callback=False):
    """PR #538's leg, as agent.py computed it before 0169."""
    interest_on = pi.interest_check_enabled(flag)
    return {
        "opener": pi.COLD if interest_on else None,
        "interest_on": interest_on,
        "interest_return": interest_on and callback is True,
        "gate": {"interest_check": interest_on, "reason_role_title": ROLE if interest_on else None,
                 "interest_return": interest_on and callback is True},
        "a13": pi.call_summary(interest_on=interest_on, interest_return=interest_on and callback is True,
                               consent_availability=True),
    }


class _Gate(unittest.IsolatedAsyncioTestCase):
    setUp = GateGreetingAndInterestLine.setUp
    gate = GateGreetingAndInterestLine.gate

    async def spoken_for(self, leg, *, consent_reply=None, model=None, consent_replies=None):
        h = _GateHarness(replies=["Yes, this is Priya."], verdicts=["self"])
        extra = dict(leg["gate"])
        if model is not None:
            extra["speak_interest_line"] = model
        if consent_reply is not None:
            extra["consent_reply_out"] = [consent_reply]
        if consent_replies is not None:
            # every reply the consent reader consumed, in order (the last one granted)
            extra["consent_reply_out"] = list(consent_replies)
        result, prefetch = await self.gate(h, **extra)
        return {
            "spoken": list(h.spoken),
            "interest_open": result.interest_open,
            "opener_type": result.opener_type,
            "prefetch": prefetch.called,
        }


class TestByteIdentical(_Gate):
    def env(self, **values):
        patcher = patch.dict(os.environ, {**ON, **values})
        patcher.start()
        self.addCleanup(patcher.stop)

    async def test_not_chosen_is_byte_identical(self):
        self.env()
        self.assertEqual(_leg(False, None), _today(False))
        self.assertEqual(_leg(None, None), _today(None))
        self.assertEqual(await self.spoken_for(_leg(False, None)), await self.spoken_for(_today(False)))
        today = await self.spoken_for(_today(False))
        self.assertIn(phone.phone_role_opening_text(ROLE), today["spoken"])
        self.assertIsNone(today["opener_type"])

    async def test_openers_switch_off_is_byte_identical_for_warm_and_reactivation(self):
        self.env(**{pi.OPENERS_FLAG: "off"})
        baseline = await self.spoken_for(_today(False))
        for bot_type in (pi.WARM, pi.REACTIVATION):
            with self.subTest(bot_type=bot_type):
                self.assertEqual(_leg(False, bot_type), _today(False))
                self.assertEqual(await self.spoken_for(_leg(False, bot_type)), baseline)
        # cold is not affected by this switch
        self.assertEqual(_leg(True, pi.COLD), _today(True))

    async def test_interest_check_off_is_byte_identical_for_every_type(self):
        self.env(**{pi.FLAG: "off"})
        baseline = await self.spoken_for(_today(False))
        for flag, bot_type in ((True, pi.COLD), (False, pi.WARM), (False, pi.REACTIVATION), (True, None),
                               (False, None)):
            with self.subTest(bot_type=bot_type):
                self.assertEqual(_leg(flag, bot_type), _today(False))
                self.assertEqual(await self.spoken_for(_leg(flag, bot_type)), baseline)

    async def test_master_off_is_byte_identical_for_every_type(self):
        self.env(PHONE_M036_BUNDLE="off")
        baseline = await self.spoken_for(_today(False))
        for flag, bot_type in ((True, pi.COLD), (False, pi.WARM), (False, pi.REACTIVATION), (True, None)):
            with self.subTest(bot_type=bot_type):
                self.assertEqual(_leg(flag, bot_type), _today(False))
                self.assertEqual(await self.spoken_for(_leg(flag, bot_type)), baseline)

    async def test_cold_is_byte_identical_to_pr538(self):
        self.env()
        for callback in (False, True):
            with self.subTest(callback=callback):
                self.assertEqual(_leg(True, pi.COLD, callback=callback), _today(True, callback=callback))
                self.assertEqual(_leg(True, None, callback=callback), _today(True, callback=callback))
                self.assertEqual(_leg(True, pi.COLD, callback=callback)["gate"],
                                 _leg(True, None, callback=callback)["gate"])
        cold = await self.spoken_for(_leg(True, pi.COLD))
        self.assertEqual(cold, await self.spoken_for(_today(True)))
        self.assertIn(pi.interest_line_text(ROLE), cold["spoken"])
        self.assertIsNone(cold["opener_type"])
        # a model line goes through the same callable for both
        model = mock.AsyncMock(return_value=None)
        self.assertEqual(await self.spoken_for(_leg(True, pi.COLD), model=model),
                         await self.spoken_for(_today(True), model=model))
        # the coordinator's texts are the PR #538 objects (see test_m036_bot_types_reading)
        self.assertIs(pi.opener_texts(cold["opener_type"] or pi.COLD), pi.COLD_TEXTS)

    async def test_a_cold_consent_denial_does_not_change_the_cold_call(self):
        self.env()
        reply = "I never applied, but okay."
        self.assertEqual(await self.spoken_for(_leg(True, pi.COLD), consent_reply=reply),
                         await self.spoken_for(_today(True), consent_reply=reply))


class TestGateWarmAndReactivation(_Gate):
    def setUp(self):
        super().setUp()
        patcher = patch.dict(os.environ, ON)
        patcher.start()
        self.addCleanup(patcher.stop)

    async def test_warm_speaks_the_warm_pitch_after_the_approved_greeting_and_consent(self):
        got = await self.spoken_for(_leg(False, pi.WARM))
        self.assertTrue(got["interest_open"])
        self.assertEqual(got["opener_type"], pi.WARM)
        self.assertFalse(got["prefetch"], "no Q1 prefetch while the opener is open")
        self.assertIn("calling about the Sales Program Advisor role", got["spoken"][0])
        self.assertNotIn("appl", got["spoken"][0].lower(), "the greeting never says they applied")
        cold = await self.spoken_for(_leg(True, pi.COLD))
        self.assertEqual(got["spoken"][:2], cold["spoken"][:2], "greeting and consent line are the cold call's")
        self.assertIn(pi.warm_pitch_text(ROLE), got["spoken"])
        self.assertNotIn(pi.interest_line_text(ROLE), got["spoken"])

    async def test_reactivation_speaks_the_reactivation_pitch(self):
        got = await self.spoken_for(_leg(False, pi.REACTIVATION))
        self.assertEqual(got["opener_type"], pi.REACTIVATION)
        self.assertIn(pi.reactivation_pitch_text(ROLE), got["spoken"])
        self.assertFalse(any(pi.has_source_claim(line) for line in got["spoken"]))

    async def test_a_model_pitch_is_used_and_no_fixed_line_follows(self):
        model = mock.AsyncMock(return_value="(spoken by the model)")
        got = await self.spoken_for(_leg(False, pi.WARM), model=model)
        model.assert_awaited_once_with(ROLE)
        self.assertNotIn(pi.warm_pitch_text(ROLE), got["spoken"])
        self.assertEqual(got["opener_type"], pi.WARM)

    async def test_a_callback_leg_hears_the_return_check_for_every_type(self):
        for bot_type in (pi.WARM, pi.REACTIVATION):
            with self.subTest(bot_type=bot_type):
                got = await self.spoken_for(_leg(False, bot_type, callback=True))
                self.assertIn(pi.interest_return_text(ROLE), got["spoken"])
                self.assertNotIn(pi.opener_texts(bot_type).pitch_text(ROLE), got["spoken"])
                self.assertEqual(got["opener_type"], bot_type)

    async def test_warm_denial_at_the_consent_step_speaks_the_cold_pitch(self):
        model = mock.AsyncMock(return_value="(warm model line)")
        with patch.object(phone, "_log") as log:
            got = await self.spoken_for(_leg(False, pi.WARM), consent_reply="I never applied, but okay go ahead.",
                                        model=model)
        model.assert_not_awaited()
        self.assertIn(pi.interest_line_text(ROLE), got["spoken"])
        self.assertNotIn(pi.warm_pitch_text(ROLE), got["spoken"])
        self.assertIsNone(got["opener_type"], "the coordinator starts in cold")
        self.assertTrue(got["interest_open"])
        cats = [c.kwargs.get("error_category") for c in log.info.call_args_list
                if c.kwargs.get("error_type") == "phone_interest"]
        self.assertIn("warm_downgraded", cats)

    async def test_a_warm_consent_reply_that_does_not_deny_keeps_the_warm_pitch(self):
        got = await self.spoken_for(_leg(False, pi.WARM), consent_reply="Yes, I applied last week, go ahead.")
        self.assertIn(pi.warm_pitch_text(ROLE), got["spoken"])
        self.assertEqual(got["opener_type"], pi.WARM)

    async def test_a_denial_in_an_earlier_consent_reply_downgrades_too(self):
        # Review round 2 (B3): the denial was in the first reply (read as unclear,
        # re-asked); consent was granted on a plain "Yes." afterwards.
        model = mock.AsyncMock(return_value="(warm model line)")
        with patch.object(phone, "_log") as log:
            got = await self.spoken_for(
                _leg(False, pi.WARM), model=model,
                consent_replies=["Yes, go ahead, though I never applied for anything.", "Yes."])
        model.assert_not_awaited()
        self.assertIn(pi.interest_line_text(ROLE), got["spoken"])
        self.assertNotIn(pi.warm_pitch_text(ROLE), got["spoken"])
        self.assertIsNone(got["opener_type"], "the coordinator starts in cold")
        cats = [c.kwargs.get("error_category") for c in log.info.call_args_list
                if c.kwargs.get("error_type") == "phone_interest"]
        self.assertEqual(cats.count("warm_downgraded"), 1)

    async def test_a_denial_only_in_the_granting_reply_still_downgrades(self):
        got = await self.spoken_for(_leg(False, pi.WARM),
                                    consent_replies=["Sorry?", "Okay, go ahead, though I never applied."])
        self.assertIn(pi.interest_line_text(ROLE), got["spoken"])
        self.assertNotIn(pi.warm_pitch_text(ROLE), got["spoken"])

    async def test_no_denial_in_any_consent_reply_keeps_the_warm_pitch(self):
        got = await self.spoken_for(_leg(False, pi.WARM), consent_replies=["Sorry, what?", "Yes, go ahead."])
        self.assertIn(pi.warm_pitch_text(ROLE), got["spoken"])
        self.assertEqual(got["opener_type"], pi.WARM)

    async def test_cold_and_reactivation_ignore_earlier_consent_denials(self):
        replies = ["Yes, go ahead, though I never applied for anything.", "Yes."]
        cold = await self.spoken_for(_leg(True, pi.COLD), consent_replies=replies)
        self.assertEqual(cold, await self.spoken_for(_today(True), consent_replies=replies))
        react = await self.spoken_for(_leg(False, pi.REACTIVATION), consent_replies=replies)
        self.assertIn(pi.reactivation_pitch_text(ROLE), react["spoken"])

    async def test_reactivation_ignores_a_denial_at_consent(self):
        got = await self.spoken_for(_leg(False, pi.REACTIVATION), consent_reply="I never applied, okay.")
        self.assertIn(pi.reactivation_pitch_text(ROLE), got["spoken"])


class _TypedInterest(jw._OrchestratorCase):
    """The PR #538 coordinator harness, with the gate's opener_type and a role."""

    async def asyncSetUp(self):
        await super().asyncSetUp()
        env = patch.dict(os.environ, ON)
        env.start()
        self.addCleanup(env.stop)

    async def coordinator(self, opener, answers=()):
        window, transport, _ = jw._window(dict(answers))
        original = phone.PhoneGateResult

        def result(*args, **kwargs):
            return original(*args, **{**kwargs, "interest_open": True, "opener_type": opener})

        with patch.object(phone, "PhoneGateResult", result):
            c = await jw._coordinator(window, state=_fx._default_state(role_title=ROLE))
        return c, window, transport

    def lines(self, c):
        return [x for x in self._categories(c.log, pi.LOG_TYPE, "info") if x != "waiting"]

    def q1(self, c):
        return c.state.question_at(c.state.cursor).spoken_text

    def snapshot(self, c):
        return c.agent._endpointing_reply_snapshot  # noqa: SLF001


def _j(intent, evidence, **extra):
    return gr.judge_json(intent, evidence, **extra)


class TestWarmCoordinator(_TypedInterest):
    async def test_yes_asks_question_one_with_the_warm_rider(self):
        c, window, _ = await self.coordinator(pi.WARM)
        injected, _ = await self._turn(c, "Yes, interested.")
        self.assertIn(self.q1(c), injected)
        self.assertIn(pi.WARM_RULE.strip(), injected)
        self.assertNotIn(pi.SOURCE_NEUTRAL_RULE.strip(), injected)
        self.assertIn("interested", self.lines(c))
        self.assertFalse(window.paused)
        await self._hang_up(c)

    async def test_explicit_no_ends_as_not_interested(self):
        c, _, _ = await self.coordinator(pi.WARM)
        injected, _ = await self._turn(c, "Not interested.")
        self.assertIn(pi.WARM_DECLINED_CLOSE_INSTRUCTION, injected)
        await self._deliver_and_finish(c)
        self.assertIn("candidate.not_interested", c.client.event_types)
        self.assertEqual(c.client.committed_keys, [])

    async def test_unclear_reask_uses_the_warm_texts_and_fallback(self):
        c, _, _ = await self.coordinator(pi.WARM)
        injected, _ = await self._turn(c, "Hello?")
        self.assertIn(pi.WARM_REASK_INSTRUCTION, injected)
        self.assertEqual(self.snapshot(c)["fallback"], pi.WARM_DECISION_FALLBACK_TEXT)
        await self._hang_up(c)

    async def test_i_didnt_apply_switches_to_cold_then_yes_asks_question_one(self):
        c, _, transport = await self.coordinator(pi.WARM)
        injected, _ = await self._turn(c, "I didn't apply for anything.")
        self.assertIn(pi.warm_denial_instruction(ROLE), injected)
        self.assertEqual(self.snapshot(c)["fallback"], pi.warm_denial_text(ROLE))
        self.assertEqual(transport.calls, [], "the denial is read deterministically, never by the judge")
        self.assertNotIn(self.q1(c), injected)
        injected, _ = await self._turn(c, "Okay, sure.")
        self.assertIn(self.q1(c), injected)
        self.assertIn(pi.SOURCE_NEUTRAL_RULE.strip(), injected, "cold texts from now on")
        self.assertNotIn(pi.WARM_RULE.strip(), injected)
        self.assertEqual(self.lines(c)[:2], ["denied_applying", "interested"])
        await self._hang_up(c)

    async def test_after_the_denial_the_reask_is_cold(self):
        c, _, _ = await self.coordinator(pi.WARM)
        await self._turn(c, "I never applied.")
        injected, _ = await self._turn(c, "Hello?")
        self.assertIn(pi.INTEREST_REASK_INSTRUCTION, injected)
        self.assertEqual(self.snapshot(c)["fallback"], pi.INTEREST_DECISION_FALLBACK_TEXT)
        await self._hang_up(c)

    async def test_i_never_applied_not_interested_ends_with_an_apology(self):
        c, _, _ = await self.coordinator(pi.WARM)
        injected, _ = await self._turn(c, "I never applied, not interested.")
        self.assertIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION + pi.WARM_DENIAL_CLOSE_RIDER, injected)
        self.assertEqual(self.snapshot(c)["fallback"], pi.INTEREST_DECLINED_FALLBACK_TEXT)
        await self._deliver_and_finish(c)
        self.assertIn("candidate.not_interested", c.client.event_types)
        self.assertEqual(self.lines(c)[:2], ["denied_applying", "not_interested"])

    async def test_do_not_call_still_wins_over_the_denial(self):
        c, _, _ = await self.coordinator(pi.WARM)
        await self._turn(c, "I never applied, please don't call me again.")
        self.assertNotIn("denied_applying", self.lines(c))
        await self._hang_up(c)

    async def test_silence_nudge_is_the_warm_one(self):
        with patch.object(agent_mod, "CANDIDATE_SILENCE_PROMPT_SEC", 0.05):
            c, _, _ = await self.coordinator(pi.WARM)
            c.agent_listening.set()
            for _ in range(100):
                await asyncio.sleep(0.01)
                if pi.WARM_SILENCE_NUDGE_TEXT in c.session.spoken:
                    break
        self.assertIn(pi.WARM_SILENCE_NUDGE_TEXT, c.session.spoken)
        self.assertNotIn(pi.INTEREST_SILENCE_NUDGE_TEXT, c.session.spoken)
        await self._hang_up(c)


class TestWarmWrongPersonSafetyNet(_TypedInterest):
    """Review round 1 (B2): a judge wrong_person reading on a warm call whose reply
    talks about applying is a denial (apology, cold texts), never the ending."""

    async def test_wrong_person_with_an_application_word_is_the_denial_branch(self):
        text = "Who applied? That was not me."
        c, _, transport = await self.coordinator(pi.WARM, {text: _j("wrong_person", "That was not me")})
        self.assertFalse(pi.denies_applying(text), "the regex misses it, so the judge reads it")
        injected, _ = await self._turn(c, text)
        self.assertTrue(transport.calls, "the judge read it")
        self.assertIn(pi.warm_denial_instruction(ROLE), injected)
        self.assertNotIn("candidate-end compliance closing", injected)
        self.assertEqual(self.snapshot(c)["fallback"], pi.warm_denial_text(ROLE))
        self.assertIn("denied_applying", self.lines(c))
        self.assertNotIn("wrong_person", self.lines(c))
        sources = [call.kwargs.get("schema") for call in c.log.info.call_args_list
                   if call.kwargs.get("error_category") == "denied_applying"]
        self.assertEqual(sources, ["judge"])
        injected, _ = await self._turn(c, "Okay, sure.")
        self.assertIn(self.q1(c), injected)
        self.assertIn(pi.SOURCE_NEUTRAL_RULE.strip(), injected, "cold texts from now on")
        await self._hang_up(c)

    async def test_wrong_person_without_an_application_word_keeps_todays_ending(self):
        text = "This is his brother speaking."
        c, _, _ = await self.coordinator(pi.WARM, {text: _j("wrong_person", "This is his brother speaking")})
        injected, _ = await self._turn(c, text)
        self.assertIn("candidate-end compliance closing", injected)
        self.assertIn("wrong_person", self.lines(c))
        self.assertNotIn("denied_applying", self.lines(c))
        await self._deliver_and_finish(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)

    async def test_reactivation_and_cold_wrong_person_with_an_application_word_still_end(self):
        text = "Who applied? That was not me."
        for opener in (pi.REACTIVATION, None):
            with self.subTest(opener=opener):
                c, _, _ = await self.coordinator(opener, {text: _j("wrong_person", "That was not me")})
                injected, _ = await self._turn(c, text)
                self.assertIn("candidate-end compliance closing", injected)
                self.assertNotIn("denied_applying", self.lines(c))
                await self._deliver_and_finish(c)


class TestReactivationCoordinator(_TypedInterest):
    async def test_yes_asks_question_one(self):
        c, _, _ = await self.coordinator(pi.REACTIVATION)
        injected, _ = await self._turn(c, "Haan ji.")
        self.assertIn(self.q1(c), injected)
        self.assertIn(pi.REACTIVATION_RULE.strip(), injected)
        await self._hang_up(c)

    async def test_no_ends_as_not_interested(self):
        c, _, _ = await self.coordinator(pi.REACTIVATION)
        injected, _ = await self._turn(c, "Not interested anymore.")
        self.assertIn(pi.REACTIVATION_DECLINED_CLOSE_INSTRUCTION, injected)
        await self._deliver_and_finish(c)
        self.assertIn("candidate.not_interested", c.client.event_types)

    async def test_which_role_was_that_gets_the_reactivation_answer_turn(self):
        q = "Which role was that earlier?"
        c, _, _ = await self.coordinator(pi.REACTIVATION, {q: _j("question", "Which role was that", question="other")})
        injected, _ = await self._turn(c, q)
        self.assertIn(pi.REACTIVATION_ANSWER_INSTRUCTION, injected)
        self.assertEqual(self.snapshot(c)["fallback"], pi.REACTIVATION_DECISION_FALLBACK_TEXT)
        self.assertIn("question_answered", self.lines(c))
        await self._hang_up(c)

    async def test_why_are_you_calling_again_then_yes(self):
        q = "Why are you calling me again?"
        c, _, _ = await self.coordinator(pi.REACTIVATION, {q: _j("question", "Why are you calling me again", question="other")})
        injected, _ = await self._turn(c, q)
        self.assertIn(pi.REACTIVATION_ANSWER_INSTRUCTION, injected)
        injected, _ = await self._turn(c, "Okay, yes.")
        self.assertIn(self.q1(c), injected)
        await self._hang_up(c)

    async def test_busy_takes_the_busy_confirmation(self):
        text = "Abhi busy hoon, baad mein."
        c, _, _ = await self.coordinator(pi.REACTIVATION, {text: jw._busy("busy hoon")})
        injected, _ = await self._turn(c, text)
        self.assertIn(phone.PHONE_REVOCATION_BUSY_CONFIRM_TEXT, injected)
        self.assertIn("busy_callback", self.lines(c))
        await self._hang_up(c)

    async def test_unclear_twice_goes_on_to_the_questions(self):
        c, _, _ = await self.coordinator(pi.REACTIVATION)
        injected, _ = await self._turn(c, "Hello?")
        self.assertIn(pi.REACTIVATION_REASK_INSTRUCTION, injected)
        injected, _ = await self._turn(c, "hmm")
        self.assertIn(self.q1(c), injected)
        await self._hang_up(c)

    async def test_a_denial_is_not_intercepted_on_reactivation(self):
        c, _, _ = await self.coordinator(pi.REACTIVATION)
        await self._turn(c, "I never applied.")
        self.assertNotIn("denied_applying", self.lines(c))
        await self._hang_up(c)


class TestColdCoordinatorUnchanged(_TypedInterest):
    async def test_no_opener_type_is_cold_and_a_denial_is_not_intercepted(self):
        c, _, _ = await self.coordinator(None)
        injected, _ = await self._turn(c, "Hello?")
        self.assertIn(pi.INTEREST_REASK_INSTRUCTION, injected)
        self.assertEqual(self.snapshot(c)["fallback"], pi.INTEREST_DECISION_FALLBACK_TEXT)
        await self._turn(c, "I never applied.")
        self.assertNotIn("denied_applying", self.lines(c))
        await self._hang_up(c)


class TestWorkerContext(unittest.TestCase):
    def test_parses_bot_type(self):
        import persistence
        base = {"session_id": "s", "candidate_id": "c", "role_id": "r", "candidate_name": None,
                "room_name": "phone-x", "status": "waiting"}
        self.assertIsNone(persistence.parse_worker_context(base).bot_type)
        for value in ("cold", "warm", "reactivation"):
            self.assertEqual(persistence.parse_worker_context({**base, "bot_type": value}).bot_type, value)
        for value in ("hot", "", 1, None):
            self.assertIsNone(persistence.parse_worker_context({**base, "bot_type": value}).bot_type)


if __name__ == "__main__":
    unittest.main()
