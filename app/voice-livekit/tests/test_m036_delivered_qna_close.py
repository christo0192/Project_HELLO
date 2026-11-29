"""M036 S15: delivered Q&A invite and bounded goodbye. Synthetic only.

No providers, recordings or database. The real native coordinator runs on the
inert session from `test_phone_gate`; every playout callback is driven by
hand so delivery, interruption and races are explicit. OFF assertions keep
the baseline (including its known defects); ON assertions are separate.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import sys
import time
import types
import unittest
from unittest.mock import AsyncMock, patch

from tests.test_phone_gate import (
    _FakeSpeech,
    _HeldQnaJudgeTransport,
    _QnaEventClient,
    _default_state,
    _make_native_coordinator,
    _qna_verdict,
    _qna_window,
)
from tests import test_phone_gate as gate_tests
from tests import test_phone_overlap_merge as overlap_tests
import agent as agent_mod
import phone_m036_bundle
import closing as closing_mod
import phone

FLAG = "PHONE_DELIVERED_QNA_CLOSE"
#: Bundle review A (minor): every M036 child pinned OFF unless the arm says
#: otherwise, so an arm never inherits children from the ambient environment
#: (an all-children-ON run then still compares like with like).
#: M036 S13: these suites pin the fixed follow-up wording (the rollback value);
#: model-worded follow-ups are covered by tests.test_m036_followup_wording_flow.
_M036_BASE = {**{name: "off" for name in phone_m036_bundle.CHILD_NAMES},
              "PHONE_FOLLOWUP_WORDING": "fixed"}
ON = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", FLAG: "on"}
OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", FLAG: "off"}
MASTER_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", FLAG: "on"}
CHILD_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", FLAG: "off"}
INVITE = "Thank you. Do you have any questions about the role, team, company, or process?"
LAST_QUESTION = "First question?"
GOODBYE = (
    "Thanks so much for your time today, the team will review and be in "
    "touch soon. Take care, bye."
)
ANSWER_MARK = "do not ask a question or invite more questions"
CLOSE_MARK = "wish them well, and say goodbye"
REINVITE = closing_mod.PHONE_QNA_REINVITE_TEXT


def _stop_response():
    """Read at use time: test discovery can import another module that
    replaces the ``livekit.agents`` stub after this one was imported."""
    return sys.modules["livekit.agents"].StopResponse


class TestS15LogAllowlist(overlap_tests.TestNewLogCallsUseOnlyAllowlistedKeys):
    WATCHED = {"phone_qna_invite"}


class TestFlagsAndPackaging(unittest.TestCase):
    def test_literal_flags_require_both_trimmed_on(self):
        for master in (None, "", "off", "false", "invalid", "ON", " on "):
            for child in (None, "", "off", "false", "invalid", "ON", " on "):
                with self.subTest(master=master, child=child), \
                        patch.dict(os.environ, {}, clear=True):
                    if master is not None:
                        os.environ["PHONE_M036_BUNDLE"] = master
                    if child is not None:
                        os.environ[FLAG] = child
                    self.assertEqual(
                        closing_mod.delivered_qna_close_enabled(),
                        master in ("ON", " on ") and child in ("ON", " on "),
                    )

    def test_voice_only_dark_wiring(self):
        worker = Path(__file__).resolve().parents[1]
        root = worker.parents[1]
        schema = json.loads(
            (root / "config/environment.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["components"]["voice-livekit"]["variables"][FLAG],
                         {"requiredInProduction": False, "secret": False})
        self.assertNotIn(FLAG, schema["components"]["api"]["variables"])
        self.assertIn(FLAG + "=off", (worker / ".env.example").read_text(encoding="utf-8"))
        self.assertIn(FLAG + ' = "off"', (worker / "fly.phone.toml").read_text(encoding="utf-8"))
        self.assertNotIn(FLAG, (worker / "fly.toml").read_text(encoding="utf-8"))
        # Scanner-visible literal reads, in a module the image already copies.
        source = (worker / "closing.py").read_text(encoding="utf-8")
        self.assertIn('os.getenv("PHONE_DELIVERED_QNA_CLOSE")', source)
        self.assertIn("master_on = phone_m036_bundle.master_on()", source)  # M036 S11: the one master reader
        self.assertIn('os.getenv("PHONE_M036_BUNDLE")',
                      (worker / "phone_m036_bundle.py").read_text(encoding="utf-8"))
        self.assertIn(" closing.py ", (worker / "Dockerfile").read_text(encoding="utf-8"))


class TestDeterministicReaders(unittest.TestCase):
    def test_stop_and_decline_controls(self):
        for text, expected in (
            ("Can we wind up?", "stop"),
            ("Can we wind up? Thank you.", "stop"),
            ("Let's wrap up.", "stop"),
            ("Stop here.", "stop"),
            ("We can stop the call, thank you", "stop"),
            ("Sure, not an issue, thank you", "decline"),
            ("No problem, that's all", "decline"),
            ("No problem that's all", "decline"),
            ("Nothing else from my side, thanks", "decline"),
            ("No ma'am, thank you so much.", "decline"),
            # Negative controls: never a close.
            ("Sure", None),
            ("Sure.", None),
            ("Okay", None),
            ("No problem", None),
            ("the salary part", None),
            ("No, the salary part", None),
            ("Can we wind up the process faster?", None),
            ("No problem, but what is the salary?", None),
            # Review fix: bare barge-in words are not a request to end.
            ("Stop.", None),
            ("Stop stop", None),
            ("Okay stop", None),
            ("Enough", None),
            ("That's enough", None),
            # Review fix: a "?" decline may ask whether the call is over.
            ("No, that's all?", None),
            ("That's it?", None),
            ("Nothing else?", None),
            ("So that's it then?", None),
        ):
            with self.subTest(text=text):
                self.assertEqual(closing_mod.qna_deterministic_close(text), expected)

    def test_elliptical_question_controls(self):
        for text in ("the salary part", "office location", "And the shift timings?",
                     "No, the salary part", "what about leaves"):
            with self.subTest(text=text):
                self.assertTrue(closing_mod.qna_elliptical_question(text))
        for text in ("my team was great", "Sure", "No problem, that's all", "Okay",
                     "Thank you", "I worked in sales for six years at a large bank",
                     # Review fix: statements with a predicate are not questions.
                     "No, the process is clear", "No, the role is clear",
                     "No, the next steps are clear", "Salary is okay",
                     "No that's it, the process is clear", "the role sounds good",
                     "Not the salary"):
            with self.subTest(text=text):
                self.assertFalse(closing_mod.qna_elliptical_question(text))

    def test_real_invite_phrasings_count_as_delivered(self):
        outcome = closing_mod.invite_delivery_outcome
        for text in (
            "Would you like to ask anything about the role or the company?",
            "Do you want to ask me anything about the role?",
            "Is there anything you want to know about the team or the process?",
            "What would you like to know about the role?",
            "Is there something you'd like to know about the company?",
            "Before we finish, is there anything about the role you'd like to ask?",
            "Thank you. Do you have any questions about the role, team, company, or process.",
        ):
            with self.subTest(text=text):
                self.assertEqual(outcome(interrupted=False, text=text, fresh=True), "delivered")
        for text in ("Great, thanks for sharing that.",
                     "Any questions for me? Okay then, take care, bye.",
                     "Do you have any questions? Thank you, have a great day."):
            with self.subTest(text=text):
                self.assertEqual(outcome(interrupted=False, text=text, fresh=True), "drifted")

    def test_question_key_repeat_request_and_deferral_readers(self):
        key = closing_mod.qna_question_key
        self.assertEqual(key("What is the salary range?"), key("But what is the salary range, again?"))
        self.assertNotEqual(key("What are the office timings?"), key("Where is the office located?"))
        self.assertNotEqual(key("What is the salary?"), key("Is the salary fixed or variable?"))
        for text in ("Sorry, can you repeat that?", "Sorry?", "I didn't catch that",
                     "Can you say that again?"):
            with self.subTest(text=text):
                self.assertTrue(closing_mod.qna_repeat_request(text))
        self.assertFalse(closing_mod.qna_repeat_request("What is the salary range?"))
        self.assertTrue(closing_mod.qna_reply_is_deferral(
            "The hiring team will be able to share the exact salary details."))
        self.assertTrue(closing_mod.qna_reply_is_deferral(
            "I don't have that detail right now, sorry."))
        self.assertFalse(closing_mod.qna_reply_is_deferral(
            "The role is based in our Bengaluru office."))

    def test_invite_delivery_outcome(self):
        outcome = closing_mod.invite_delivery_outcome
        self.assertEqual(outcome(interrupted=False, text=INVITE, fresh=True), "delivered")
        self.assertEqual(outcome(interrupted=False, text=REINVITE, fresh=True), "delivered")
        self.assertEqual(outcome(interrupted=True, text=INVITE, fresh=True), "interrupted")
        self.assertEqual(outcome(interrupted=False, text=INVITE, fresh=False), "empty")
        self.assertEqual(outcome(interrupted=False, text="", fresh=True), "empty")
        self.assertEqual(
            outcome(interrupted=False, text="Great, thanks for sharing that.", fresh=True),
            "drifted")
        self.assertEqual(
            outcome(interrupted=False,
                    text="Any questions for me? Okay then, take care, bye.", fresh=True),
            "drifted")

    def test_qna_recovery_has_no_screening_reask_prefix(self):
        deferral = "The hiring team can help with that detail."
        # Baseline: a repeated fallback gets a screening re-ask prefix.
        self.assertNotEqual(
            phone.phone_vary_repeated_fallback(deferral, deferral, 0), deferral)
        repeat = closing_mod.qna_fallback_without_reask_prefix(
            deferral, deferral, "candidate_qna")
        self.assertEqual(repeat, closing_mod.PHONE_QNA_REPEAT_DEFERRAL_TEXT)
        for prefix in phone.PHONE_REASK_VARIATION_PREFIXES:
            self.assertFalse(repeat.startswith(prefix))
        self.assertEqual(
            closing_mod.qna_fallback_without_reask_prefix(INVITE, INVITE, "wind_down"),
            INVITE)
        self.assertEqual(
            closing_mod.qna_fallback_without_reask_prefix(deferral, None, "candidate_qna"),
            deferral)
        # Review nit: compared with the line last SPOKEN, a third identical
        # fallback alternates back instead of repeating the replacement.
        self.assertEqual(
            closing_mod.qna_fallback_without_reask_prefix(deferral, repeat, "candidate_qna"),
            deferral)

    def test_state_machine_invite_evidence(self):
        machine = closing_mod.ClosingStateMachine()
        self.assertIsNone(machine.invite_delivered)
        machine.plan_completed()
        machine.invite_unresolved()
        self.assertIs(machine.invite_delivered, False)
        self.assertEqual(machine.state, closing_mod.ClosingState.CANDIDATE_QNA)
        with self.assertRaisesRegex(RuntimeError, "closing_invalid_wind_down_transition"):
            machine.invite_unresolved()
        played = closing_mod.ClosingStateMachine()
        played.plan_completed()
        played.invite_played()
        self.assertIs(played.invite_delivered, True)


def _state():
    return _default_state(questions=[
        {"key": "k1", "text": LAST_QUESTION, "mandatory": True, "hint": None},
    ])


class _S15Case(unittest.IsolatedAsyncioTestCase):
    async def _start(self, env, *, qna_close_window=None, **coordinator):
        env_patch = patch.dict(os.environ, env)
        env_patch.start()
        self.addCleanup(env_patch.stop)
        client = _QnaEventClient()
        agent, session, state, client, hooks = await _make_native_coordinator(
            turn_mode="toolless", client=client, state=_state(),
            qna_close_window=qna_close_window, **coordinator,
        )
        self.addAsyncCleanup(self._stop, hooks)
        # The last screening question played in full before the answer.
        hooks["latest_assistant"][0] = LAST_QUESTION
        await agent._on_reply_delivered(False, 0)
        agent._pending.update({
            "question": state.question_at(0), "prompt": LAST_QUESTION,
            "candidate": "A substantive answer.", "message": None,
            "turn_ctx": types.SimpleNamespace(items=[]), "probe_used": False,
            "source_event_id": phone.plan_source_event_id("k1"),
        })
        outcome = await agent._on_advance()
        self.assertIn("whether the candidate has any questions", outcome)
        session.spoken.clear()  # Q1 was said at the start of the leg
        return agent, session, client, hooks

    async def _stop(self, hooks):
        task = hooks["task"]
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        try:
            hooks["log_patch"].stop()
        except RuntimeError:
            pass

    @staticmethod
    def _state_of(agent):
        return agent._closing_state_machine.state.value

    @staticmethod
    async def _turn(hooks, text):
        ctx = types.SimpleNamespace(items=[])
        try:
            await hooks["on_native_turn"](
                text, types.SimpleNamespace(text_content=text), ctx)
        except _stop_response():
            return str(ctx.items).lower(), True
        return str(ctx.items).lower(), False

    @staticmethod
    async def _deliver(agent, hooks, text, seq, *, interrupted=False):
        hooks["speech_sequence"][0] = seq
        hooks["latest_assistant"][0] = (
            phone.INTERRUPTED_QUESTION_PREFIX + text if interrupted else text)
        await agent._on_reply_delivered(interrupted, seq)

    @staticmethod
    def _invite_logs(hooks):
        return [
            c.kwargs.get("error_category") for c in hooks["log"].info.call_args_list
            if c.kwargs.get("error_type") == "phone_qna_invite"
        ]

    @staticmethod
    def _qna_logs(hooks):
        return [
            c.kwargs.get("error_category") for c in hooks["log"].info.call_args_list
            if c.kwargs.get("error_type") == "phone_qna_close"
        ]

    async def _end(self, hooks):
        with patch.object(agent_mod, "_delete_livekit_room", new_callable=AsyncMock):
            await asyncio.wait_for(hooks["task"], timeout=20)


class TestInviteDelivery(_S15Case):
    async def test_off_and_master_off_keep_the_baseline_transition(self):
        for env in (OFF, MASTER_OFF, CHILD_OFF):
            with self.subTest(env=env):
                agent, _, _, hooks = await self._start(env)
                # Baseline: authorization is (wrongly) treated as delivery.
                self.assertEqual(self._state_of(agent), "candidate_qna")
                self.assertIsNone(agent._closing_state_machine.invite_delivered)
                self.assertEqual(self._invite_logs(hooks), [])
                await self._stop(hooks)

    async def test_invite_must_play_before_qna_opens(self):
        agent, _, _, hooks = await self._start(ON)
        self.assertEqual(self._state_of(agent), "wind_down_pending")
        await self._deliver(agent, hooks, INVITE, 1)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, True)
        self.assertEqual(self._invite_logs(hooks), ["invite_authorized", "invite_delivered"])

    async def test_toolless_invite_that_played_before_the_commit_counts(self):
        env_patch = patch.dict(os.environ, ON)
        env_patch.start()
        self.addCleanup(env_patch.stop)
        agent, _, state, client, hooks = await _make_native_coordinator(
            turn_mode="toolless", client=_QnaEventClient(), state=_state())
        self.addAsyncCleanup(self._stop, hooks)
        await self._deliver(agent, hooks, LAST_QUESTION, 0)
        await self._deliver(agent, hooks, INVITE, 1)  # the invite played first
        agent._pending.update({
            "question": state.question_at(0), "prompt": LAST_QUESTION,
            "candidate": "A substantive answer.", "message": None,
            "turn_ctx": None, "probe_used": False,
            "source_event_id": phone.plan_source_event_id("k1"),
        })
        hooks["reply_started"].set()
        await agent._on_advance()
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, True)

    async def test_interrupted_invite_keeps_an_early_question_and_answers_it(self):
        agent, session, _, hooks = await self._start(ON)
        await self._deliver(agent, hooks, "Thank you. Do you", 1, interrupted=True)
        self.assertEqual(self._state_of(agent), "wind_down_pending")
        out, stopped = await self._turn(hooks, "What are the work timings?")
        self.assertFalse(stopped)
        self.assertIn(ANSWER_MARK, out)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, False)
        self.assertNotIn(REINVITE.lower(), out)
        self.assertEqual(session.spoken, [])
        self.assertIn("invite_superseded_question", self._invite_logs(hooks))

    async def test_interrupted_invite_filler_gets_one_reinvite_then_qna(self):
        agent, _, _, hooks = await self._start(ON)
        await self._deliver(agent, hooks, "Thank you. Do you", 1, interrupted=True)
        out, stopped = await self._turn(hooks, "Sure.")
        self.assertFalse(stopped)
        self.assertIn(REINVITE.lower(), out)
        self.assertNotIn(CLOSE_MARK, out)
        self.assertEqual(self._state_of(agent), "wind_down_pending")
        # The re-invite plays in full: delivered, Q&A open.
        await self._deliver(agent, hooks, REINVITE, 2)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, True)
        out, _ = await self._turn(hooks, "What is the salary range?")
        self.assertIn(ANSWER_MARK, out)

    async def test_failed_reinvite_is_bounded_and_never_claims_delivery(self):
        agent, _, _, hooks = await self._start(ON)
        await self._deliver(agent, hooks, "Thank you. Do you", 1, interrupted=True)
        await self._turn(hooks, "Okay.")
        await self._deliver(agent, hooks, "Before we wrap", 2, interrupted=True)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, False)
        self.assertIn("reinvite_interrupted", self._invite_logs(hooks))
        out, _ = await self._turn(hooks, "Okay.")
        self.assertNotIn(REINVITE.lower(), out)  # never a second re-invite
        self.assertEqual(self._invite_logs(hooks).count("reinvite_spoken"), 1)

    async def test_drifted_invite_gets_the_fixed_reinvite_say(self):
        with patch.object(closing_mod, "REINVITE_SETTLE_SEC", 0.01):
            agent, session, _, hooks = await self._start(ON)
            await self._deliver(agent, hooks, "Great, thanks for sharing that.", 1)
            for _ in range(100):
                if self._state_of(agent) != "wind_down_pending":
                    break
                await asyncio.sleep(0.01)
        self.assertEqual(session.spoken, [REINVITE])
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, True)
        self.assertIn("reinvite_delivered", self._invite_logs(hooks))

    async def test_rejected_or_empty_invite_defers_to_a_newer_fallback_handle(self):
        with patch.object(closing_mod, "REINVITE_SETTLE_SEC", 0.05):
            agent, session, _, hooks = await self._start(ON)
            # No new bot line captured: the generation was empty/rejected.
            await self._deliver(agent, hooks, LAST_QUESTION, 1)
            self.assertIn("invite_empty", self._invite_logs(hooks))
            # The watchdog's own fallback (a newer handle) speaks the invite.
            hooks["speech_sequence"][0] = 2
            await asyncio.sleep(0.1)
            self.assertEqual(session.spoken, [])  # no competing re-invite
            await self._deliver(agent, hooks, INVITE, 2)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, True)
        self.assertEqual(agent._s15_tasks, set())

    async def test_question_before_the_invite_callback_waits_bounded(self):
        agent, _, _, hooks = await self._start(ON)
        hooks["speech_sequence"][0] = 1  # the invite's handle exists
        turn = asyncio.ensure_future(self._turn(hooks, "What is the salary range?"))
        await asyncio.sleep(0.05)
        self.assertFalse(turn.done())  # held for the invite's own callback
        await self._deliver(agent, hooks, INVITE, 1)
        out, _ = await asyncio.wait_for(turn, timeout=2)
        self.assertIn(ANSWER_MARK, out)
        self.assertIs(agent._closing_state_machine.invite_delivered, True)

    async def test_lost_invite_callback_is_bounded_not_endless(self):
        agent, _, _, hooks = await self._start(ON)
        hooks["speech_sequence"][0] = 1
        started = time.monotonic()
        out, _ = await self._turn(hooks, "What is the salary range?")
        self.assertLess(time.monotonic() - started, 1.6)
        self.assertIn(ANSWER_MARK, out)
        self.assertIs(agent._closing_state_machine.invite_delivered, False)
        self.assertIn("invite_callback_wait_timeout", self._invite_logs(hooks))

    async def test_callback_in_wind_down_keeps_callback_semantics(self):
        results = {}
        for label, env in (("off", OFF), ("on", ON)):
            agent, session, client, hooks = await self._start(env)
            if env is ON:
                await self._deliver(agent, hooks, "Thank you. Do", 1, interrupted=True)
            out, stopped = await self._turn(hooks, "Can you call me back tomorrow?")
            results[label] = (self._state_of(agent), out, stopped,
                              list(session.spoken), list(client.event_types))
            if env is ON:
                # The callback ask resolved the invite: undelivered, no
                # re-invite spoken or authored, no fabricated delivery bit.
                self.assertEqual(agent._s15_invite["resolved"], "invite_superseded_callback")
                self.assertIs(agent._closing_state_machine.invite_delivered, False)
                self.assertNotIn(REINVITE.lower(), out)
                self.assertEqual(self._invite_logs(hooks).count("reinvite_spoken"), 0)
            await self._stop(hooks)
        # The callback flow itself is the baseline's, byte for byte.
        self.assertEqual(results["on"], results["off"])
        self.assertEqual(results["on"][0], "screening")

    async def test_explicit_stop_the_call_is_owned_by_the_end_call_route(self):
        # The protected candidate-end route runs BEFORE the S15 wind-down hook,
        # so the hook never sees this turn and never re-invites over it.
        agent, _, _, hooks = await self._start(ON)
        await self._deliver(agent, hooks, "Thank you. Do", 1, interrupted=True)
        out, _ = await self._turn(hooks, "Please stop the call")
        self.assertIn("candidate-end", out)
        self.assertIsNone(agent._s15_invite["resolved"])
        self.assertEqual(self._invite_logs(hooks).count("reinvite_spoken"), 0)
        self.assertEqual(agent._s15_tasks, set())

    async def test_silent_candidate_gets_reinvite_then_nudge_then_one_goodbye(self):
        spoken = {}
        for label, env in (("off", OFF), ("on", ON)):
            with patch.object(agent_mod, "CANDIDATE_SILENCE_PROMPT_SEC", 0.05):
                agent, session, client, hooks = await self._start(env)
                if env is ON:
                    await self._deliver(agent, hooks, "Thank you. Do", 1, interrupted=True)
                hooks["agent_listening"].set()
                await self._end(hooks)
            spoken[label] = list(session.spoken)
            self.assertEqual(agent._native_terminal_reason.get("reason"), "completed")
            self.assertIn("assessment.completed", client.event_types)
        self.assertEqual(spoken["off"], [
            phone.PHONE_SILENCE_PROMPT_TEXT, phone.PHONE_ASSESSMENT_CLOSING_TEXT])
        self.assertEqual(spoken["on"], [
            REINVITE, phone.PHONE_SILENCE_PROMPT_TEXT,
            phone.PHONE_ASSESSMENT_CLOSING_TEXT])

    async def test_teardown_retires_a_pending_reinvite_task(self):
        with patch.object(closing_mod, "REINVITE_SETTLE_SEC", 5.0):
            agent, session, _, hooks = await self._start(ON)
            await self._deliver(agent, hooks, "Great, thanks for sharing that.", 1)
            self.assertEqual(len(agent._s15_tasks), 1)
            task = next(iter(agent._s15_tasks))
            hooks["close_event"].set()
            agent._native_terminal_reason["reason"] = "disconnect"
            agent._native_finished.set()
            await self._end(hooks)
        self.assertTrue(task.done())
        self.assertEqual(agent._s15_tasks, set())
        self.assertEqual(session.spoken, [])


class TestQnaJudgeAndClose(_S15Case):
    async def test_can_we_wind_up_and_stop_end_qna_despite_punctuation(self):
        for text in ("Can we wind up? Thank you.", "Can we wind up?", "Stop here."):
            outs = {}
            for label, env in (("off", OFF), ("on", ON)):
                agent, _, _, hooks = await self._start(env)
                if env is ON:
                    await self._deliver(agent, hooks, INVITE, 1)
                out, _ = await self._turn(hooks, text)
                outs[label] = (out, self._state_of(agent))
                await self._stop(hooks)
            with self.subTest(text=text):
                # Baseline defect: answered as a question.
                self.assertIn(ANSWER_MARK, outs["off"][0])
                self.assertIn(CLOSE_MARK, outs["on"][0])
                self.assertEqual(outs["on"][1], "closing_pending")

    async def test_sure_alone_is_not_a_decline_but_sure_not_an_issue_is(self):
        agent, _, _, hooks = await self._start(ON)
        await self._deliver(agent, hooks, INVITE, 1)
        out, _ = await self._turn(hooks, "Sure")
        self.assertNotIn(CLOSE_MARK, out)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        await self._stop(hooks)
        for text in ("Sure, not an issue, thank you", "No problem, that's all"):
            outs = {}
            for label, env in (("off", OFF), ("on", ON)):
                agent, _, _, hooks = await self._start(env)
                if env is ON:
                    await self._deliver(agent, hooks, INVITE, 1)
                out, _ = await self._turn(hooks, text)
                outs[label] = out
                await self._stop(hooks)
            with self.subTest(text=text):
                self.assertNotIn(CLOSE_MARK, outs["off"])
                self.assertIn(CLOSE_MARK, outs["on"])

    async def test_salary_part_stays_a_question_when_the_judge_says_other(self):
        outs = {}
        for label, env in (("off", OFF), ("on", ON)):
            window, _, _ = _qna_window({
                "the salary part": _qna_verdict("unclear", "the salary part")})
            agent, _, _, hooks = await self._start(env, qna_close_window=window)
            if env is ON:
                await self._deliver(agent, hooks, INVITE, 1)
            out, _ = await self._turn(hooks, "the salary part")
            outs[label] = out
            await self._stop(hooks)
        self.assertNotIn(ANSWER_MARK, outs["off"])  # baseline: "Understood."
        self.assertIn(ANSWER_MARK, outs["on"])

    async def test_slow_judge_falls_back_bounded_not_silent(self):
        transport = _HeldQnaJudgeTransport({}, hold_text="the salary part")
        window, _, _ = _qna_window(transport=transport)  # judge timeout 0.5 s
        agent, _, _, hooks = await self._start(ON, qna_close_window=window)
        await self._deliver(agent, hooks, INVITE, 1)
        started = time.monotonic()
        out, stopped = await self._turn(hooks, "the salary part")
        self.assertLess(time.monotonic() - started, 1.5)
        self.assertFalse(stopped)
        self.assertIn(ANSWER_MARK, out)
        self.assertIn("judge_unavailable", self._qna_logs(hooks))
        self.assertIn("elliptical_question", self._qna_logs(hooks))
        transport.release.set()

    async def test_unavailable_judge_still_closes_on_a_deterministic_stop(self):
        window, transport, _ = _qna_window(fail=True)
        agent, _, _, hooks = await self._start(ON, qna_close_window=window)
        await self._deliver(agent, hooks, INVITE, 1)
        out, _ = await self._turn(hooks, "Can we wind up? Thank you.")
        self.assertIn(CLOSE_MARK, out)
        self.assertEqual(transport.calls, [])  # the rule decided, no judge wait
        self.assertIn("deterministic_stop", self._qna_logs(hooks))

    async def test_stale_question_verdict_cannot_override_a_stop(self):
        window, _, _ = _qna_window({
            "Can we wind up?": _qna_verdict("question", "Can we wind up")})
        agent, _, _, hooks = await self._start(ON, qna_close_window=window)
        await self._deliver(agent, hooks, INVITE, 1)
        window.on_final("Can we wind up?")
        out, _ = await self._turn(hooks, "Can we wind up?")
        self.assertIn(CLOSE_MARK, out)

    async def test_wind_up_never_reopens_a_pending_goodbye(self):
        results = {}
        for label, env in (("off", OFF), ("on", ON)):
            agent, _, _, hooks = await self._start(env)
            if env is ON:
                await self._deliver(agent, hooks, INVITE, 1)
            await self._turn(hooks, "Nothing else")
            self.assertEqual(self._state_of(agent), "closing_pending")
            stale = _FakeSpeech()
            hooks["reply_handle"][0] = stale
            await self._turn(hooks, "Can we wind up?")
            results[label] = (stale.interrupt_calls, self._state_of(agent))
            await self._stop(hooks)
        self.assertEqual(results["off"], ([True], "candidate_qna"))  # baseline reopen
        self.assertEqual(results["on"], ([], "closing_pending"))

    async def test_late_elliptical_question_preempts_an_unplayed_close(self):
        agent, _, _, hooks = await self._start(ON)
        await self._deliver(agent, hooks, INVITE, 1)
        await self._turn(hooks, "Nothing else")
        stale = _FakeSpeech()
        hooks["reply_handle"][0] = stale
        out, stopped = await self._turn(hooks, "the salary part")
        self.assertFalse(stopped)
        self.assertEqual(stale.interrupt_calls, [True])
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIn(ANSWER_MARK, out)

    RIDER = "asked this same question earlier"
    DEFERRAL = "The hiring team will be able to share the exact salary details."

    async def _two_questions(self, env, first, second, first_reply):
        agent, _, _, hooks = await self._start(env)
        if env is ON:
            await self._deliver(agent, hooks, INVITE, 1)
        else:
            hooks["speech_sequence"][0] = 1
        one, _ = await self._turn(hooks, first)
        await self._deliver(agent, hooks, first_reply, 2)  # the answer played
        two, _ = await self._turn(hooks, second)
        await self._stop(hooks)
        return one, two, self._qna_logs(hooks)

    async def test_a_repeated_question_never_loops_the_same_deferral(self):
        for env in (OFF, ON):
            one, two, _ = await self._two_questions(
                env, "What is the salary range?", "But what is the salary range?",
                self.DEFERRAL)
            self.assertNotIn(self.RIDER, one)
            self.assertIn(ANSWER_MARK, one)
            if env is ON:
                self.assertIn(self.RIDER, two)
                self.assertIn(ANSWER_MARK, two)
            else:
                self.assertNotIn(self.RIDER, two)

    async def test_rider_needs_the_same_whole_question_and_a_played_deferral(self):
        # Review fix: a shared topic word, a real first answer, or an explicit
        # repeat request never tells the bot to defer.
        for first, second, reply in (
            ("What are the office timings?", "Where is the office located?",
             "The hiring team will be able to share the timings."),
            ("What is the salary?", "Is the salary fixed or variable?", self.DEFERRAL),
            ("What is the salary range?", "What is the salary range?",
             "It is between six and eight lakh per year."),
            ("Sorry, can you repeat that?", "Sorry, can you repeat that?", self.DEFERRAL),
        ):
            with self.subTest(first=first, second=second):
                _, two, logs = await self._two_questions(ON, first, second, reply)
                self.assertNotIn(self.RIDER, two)
                self.assertNotIn("asked about this earlier", two)
                self.assertNotIn("repeat_question_rider", logs)


class _HeldSpeech(_FakeSpeech):
    def __init__(self, release):
        super().__init__()
        self.release = release

    async def wait_for_playout(self):
        await self.release.wait()


class TestGoodbye(_S15Case):
    async def _close_with_pending_goodbye(self, env):
        agent, session, client, hooks = await self._start(env)
        if env is ON:
            await self._deliver(agent, hooks, INVITE, 1)
        else:
            hooks["speech_sequence"][0] = 1
        out, _ = await self._turn(hooks, "Nothing else")
        self.assertIn(CLOSE_MARK, out)
        return agent, session, client, hooks

    async def test_goodbye_ack_before_callback_gets_exactly_one_goodbye(self):
        spoken = {}
        for label, env in (("off", OFF), ("on", ON)):
            agent, session, client, hooks = await self._close_with_pending_goodbye(env)
            release = asyncio.Event()
            hooks["speech_sequence"][0] = 2  # the armed goodbye's handle
            hooks["reply_started"].set()
            hooks["reply_handle"][0] = _HeldSpeech(release)
            # The candidate's "Okay, bye" final beats the goodbye's callback.
            _, stopped = await self._turn(hooks, "Okay, bye")
            self.assertTrue(stopped)
            ending = asyncio.ensure_future(self._end(hooks))
            await asyncio.sleep(2.4)  # a long goodbye still playing
            release.set()
            hooks["latest_assistant"][0] = GOODBYE
            await agent._on_reply_delivered(False, 2)
            await asyncio.wait_for(ending, timeout=20)
            spoken[label] = list(session.spoken)
            self.assertIn("assessment.completed", client.event_types)
        # Baseline defect: the 2 s poll expired and a second goodbye was said.
        self.assertEqual(spoken["off"], [phone.PHONE_ASSESSMENT_CLOSING_TEXT])
        self.assertEqual(spoken["on"], [])

    async def test_failed_fixed_goodbye_is_never_marked_delivered(self):
        states = {}
        for label, env in (("off", OFF), ("on", ON)):
            agent, session, client, hooks = await self._close_with_pending_goodbye(env)
            # The generated goodbye was barged over: not delivered.
            hooks["latest_assistant"][0] = GOODBYE
            await agent._on_reply_delivered(True, 2)
            session.say = lambda text, **kwargs: (
                session.spoken.append(text) or _FakeSpeech(interrupted=True))
            await self._turn(hooks, "Okay, bye")
            await self._end(hooks)
            states[label] = self._state_of(agent)
            self.assertEqual(session.spoken, [phone.PHONE_ASSESSMENT_CLOSING_TEXT])
            self.assertIn("assessment.completed", client.event_types)
            if env is ON:
                warns = [c.kwargs.get("error_category")
                         for c in hooks["log"].warn.call_args_list]
                self.assertIn("fixed_closing_undelivered", warns)
        self.assertEqual(states, {"off": "closing_played", "on": "closing_pending"})

    async def test_disconnected_room_goodbye_is_explicitly_undelivered(self):
        spoken = {}
        for label, env in (("off", OFF), ("on", ON)):
            agent, session, client, hooks = await self._close_with_pending_goodbye(env)
            await self._turn(hooks, "Okay, bye")
            hooks["close_event"].set()  # the handset is already gone
            await self._end(hooks)
            spoken[label] = list(session.spoken)
            self.assertEqual(agent._native_terminal_reason.get("reason"), "completed")
            if env is ON:
                warns = [c.kwargs.get("error_category")
                         for c in hooks["log"].warn.call_args_list]
                self.assertIn("fixed_closing_undelivered_disconnected", warns)
                self.assertEqual(self._state_of(agent), "closing_pending")
        self.assertEqual(spoken["off"], [phone.PHONE_ASSESSMENT_CLOSING_TEXT])
        self.assertEqual(spoken["on"], [])

    async def test_healthy_close_has_one_goodbye_and_nothing_after_it(self):
        agent, session, client, hooks = await self._start(ON)
        await self._deliver(agent, hooks, INVITE, 1)
        out, _ = await self._turn(hooks, "What are the work timings?")
        self.assertIn(ANSWER_MARK, out)
        await self._deliver(agent, hooks, "They are nine to six.", 2)
        out, _ = await self._turn(hooks, "No, that's all, thanks")
        self.assertIn(CLOSE_MARK, out)
        hooks["speech_sequence"][0] = 3
        hooks["latest_assistant"][0] = GOODBYE
        await agent._on_reply_delivered(False, 3)
        self.assertEqual(self._state_of(agent), "closing_played")
        await self._end(hooks)
        self.assertEqual(session.spoken, [])  # no fixed or second goodbye
        self.assertNotIn(LAST_QUESTION, session.spoken)
        self.assertIn("assessment.completed", client.event_types)
        self.assertEqual(agent._s15_tasks, set())


class TestOffEquivalence(_S15Case):
    async def _trace(self, env):
        agent, session, client, hooks = await self._start(env)
        outs = []
        for text in ("What are the work timings?", "the salary part",
                     "Can we wind up?", "No, that's all, thanks"):
            out, stopped = await self._turn(hooks, text)
            outs.append((out, stopped, self._state_of(agent)))
            if self._state_of(agent) != "candidate_qna":
                break
        await self._stop(hooks)
        return outs, list(session.spoken), list(client.event_types), self._invite_logs(hooks)

    async def test_master_off_with_child_on_equals_baseline(self):
        baseline = await self._trace(OFF)
        self.assertEqual(await self._trace(MASTER_OFF), baseline)
        self.assertEqual(await self._trace(CHILD_OFF), baseline)
        self.assertEqual(baseline[3], [])


class TestS06RepeatOverAnUndeliveredInvite(_S15Case):
    """Bundle review B (major): with S06 on, a repeat / presence request over
    an interrupted invite asks for the invite, not a Q&A answer. It takes the
    one fixed re-invite and spends no Q&A round."""

    TEXTS = ("Sorry, can you repeat that?", "Hello? Are you there?",
             "Sorry, what was the question?")

    async def _case(self, env, text):
        agent, session, _, hooks = await self._start(env)
        await self._deliver(agent, hooks, "Thank you. Do you", 1, interrupted=True)
        self.assertEqual(self._state_of(agent), "wind_down_pending")
        out, stopped = await self._turn(hooks, text)
        return agent, hooks, out, stopped

    async def test_repeat_or_presence_request_gets_the_reinvite(self):
        env = {**ON, "PHONE_REPEAT_PRESENCE_REPAIR": "on"}
        for text in self.TEXTS:
            with self.subTest(text=text):
                agent, hooks, out, stopped = await self._case(env, text)
                self.assertFalse(stopped)
                self.assertIn(REINVITE.lower(), out)
                self.assertNotIn(ANSWER_MARK, out)
                logs = self._invite_logs(hooks)
                self.assertNotIn("invite_superseded_question", logs)
                # Lane A: authored (scheduled) here; "spoken" needs its playout.
                self.assertIn("reinvite_scheduled", logs)
                self.assertNotIn("reinvite_spoken", logs)
                self.assertEqual(self._state_of(agent), "wind_down_pending")
                await self._stop(hooks)

    async def test_repeat_right_after_a_delivered_invite_resays_it_once(self):
        env = {**ON, "PHONE_REPEAT_PRESENCE_REPAIR": "on"}
        agent, session, _, hooks = await self._start(env)
        await self._deliver(agent, hooks, INVITE, 1)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        rounds = agent._qna_rounds["value"] if hasattr(agent, "_qna_rounds") else None
        out, stopped = await self._turn(hooks, "Sorry, can you repeat that?")
        self.assertFalse(stopped)
        self.assertIn(REINVITE.lower(), out)
        self.assertNotIn(ANSWER_MARK, out)
        self.assertIn("qna_invite_repeated", self._invite_logs(hooks))
        if rounds is not None:
            self.assertEqual(agent._qna_rounds["value"], rounds)
        # Once only: a second repeat request takes the ordinary Q&A path.
        await self._deliver(agent, hooks, REINVITE, 2)
        out2, _ = await self._turn(hooks, "Sorry, can you repeat that?")
        self.assertNotIn(REINVITE.lower(), out2)
        self.assertEqual(self._invite_logs(hooks).count("qna_invite_repeated"), 1)
        await self._stop(hooks)

    async def test_s06_off_keeps_the_reviewed_s15_reading(self):
        # S15 alone (its reviewed profile): "what was the question?" carries a
        # question word and is kept as an early question, exactly as before.
        agent, hooks, out, stopped = await self._case(ON, "Sorry, what was the question?")
        self.assertIn("invite_superseded_question", self._invite_logs(hooks))
        await self._stop(hooks)


class TestReviewFixes(_S15Case):
    """The adversarial review's ON regressions, each pinned behaviourally."""

    async def test_judge_question_verdict_beats_the_decline_rule(self):
        window, _, _ = _qna_window({"No ma'am": _qna_verdict("question", "No ma'am")})
        agent, _, _, hooks = await self._start(ON, qna_close_window=window)
        await self._deliver(agent, hooks, INVITE, 1)
        out, _ = await self._turn(hooks, "No ma'am")
        self.assertIn("do not say goodbye yet", out)
        self.assertNotIn(CLOSE_MARK, out)
        self.assertEqual(self._state_of(agent), "candidate_qna")

    async def test_judged_decline_with_a_question_mark_never_closes(self):
        text = "No, that's all?"
        window, _, _ = _qna_window({text: _qna_verdict("end_call", "No, that's all")})
        agent, _, _, hooks = await self._start(ON, qna_close_window=window)
        await self._deliver(agent, hooks, INVITE, 1)
        out, _ = await self._turn(hooks, text)
        self.assertNotIn("no more questions", out)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertNotIn("deterministic_decline", self._qna_logs(hooks))

    async def test_rule_decline_still_closes_when_the_judge_reads_other(self):
        text = "Sure, not an issue, thank you"
        window, transport, _ = _qna_window({text: _qna_verdict("unclear", "")})
        agent, _, _, hooks = await self._start(ON, qna_close_window=window)
        await self._deliver(agent, hooks, INVITE, 1)
        out, _ = await self._turn(hooks, text)
        self.assertIn(CLOSE_MARK, out)
        self.assertEqual(self._state_of(agent), "closing_pending")
        self.assertIn("deterministic_decline", self._qna_logs(hooks))
        # Same bookkeeping as a judged turn: the judge was read once.
        self.assertEqual([c["phase"] for c in transport.calls], ["qna_close"])

    async def test_statement_fragment_with_a_judged_decline_closes_like_off(self):
        text = "No, the process is clear"
        outs = {}
        for label, env in (("off", OFF), ("on", ON)):
            window, _, _ = _qna_window({text: _qna_verdict("end_call", "No, the process is clear")})
            agent, _, _, hooks = await self._start(env, qna_close_window=window)
            if env is ON:
                await self._deliver(agent, hooks, INVITE, 1)
            out, _ = await self._turn(hooks, text)
            outs[label] = (CLOSE_MARK in out, self._state_of(agent))
            if env is ON:
                self.assertNotIn("elliptical_question", self._qna_logs(hooks))
            await self._stop(hooks)
        self.assertEqual(outs["on"], outs["off"])
        self.assertEqual(outs["on"], (True, "closing_pending"))

    async def test_statement_never_reopens_an_armed_goodbye(self):
        for text in ("the process is clear", "No, the process is clear", "Salary is okay"):
            with self.subTest(text=text):
                agent, _, _, hooks = await self._start(ON)
                await self._deliver(agent, hooks, INVITE, 1)
                await self._turn(hooks, "Nothing else")
                self.assertEqual(self._state_of(agent), "closing_pending")
                stale = _FakeSpeech()
                hooks["reply_handle"][0] = stale
                out, _ = await self._turn(hooks, text)
                self.assertEqual(stale.interrupt_calls, [])
                self.assertEqual(self._state_of(agent), "closing_pending")
                self.assertNotIn(ANSWER_MARK, out)
                await self._stop(hooks)

    async def test_late_question_after_a_rule_decline_is_answered_once(self):
        late = "Wait, what's the salary?"
        decline = "Sure, not an issue, thank you"
        for label, make in (
            ("llm", lambda: _qna_window({
                decline: _qna_verdict("unclear", ""),
                "Thank you so much": _qna_verdict("end_call", "Thank you so much"),
                late: _qna_verdict("question", "what's the salary")})[0]),
            ("llm_judge_down", lambda: _qna_window(fail=True)[0]),
        ):
            with self.subTest(label):
                agent, _, client, hooks = await self._start(ON, qna_close_window=make())
                await self._deliver(agent, hooks, INVITE, 1)
                out, _ = await self._turn(hooks, decline)
                self.assertIn(CLOSE_MARK, out)
                self.assertIn("deterministic_decline", self._qna_logs(hooks))
                await self._deliver(agent, hooks, GOODBYE, 2)
                self.assertEqual(self._state_of(agent), "closing_played")
                _, stopped = await self._turn(hooks, "Thank you so much")
                self.assertTrue(stopped)
                out, stopped = await self._turn(hooks, late)
                self.assertFalse(stopped)
                self.assertIn("goodbye again", out)
                _, stopped = await self._turn(hooks, "And where is the office?")
                self.assertTrue(stopped)
                await self._deliver(agent, hooks, "It is nine to six. Bye!", 3)
                await self._end(hooks)
                self.assertEqual(client.event_types.count("assessment.completed"), 1)
                answered = [
                    c.kwargs.get("error_category") for c in hooks["log"].info.call_args_list
                    if c.kwargs.get("error_type") == "phone_qna_late_question"
                ]
                self.assertEqual(answered, ["late_question_answered"])

    async def test_stop_rule_consumes_its_stale_judge_entries(self):
        window, transport, _ = _qna_window({
            "Can we wind up?": _qna_verdict("question", "Can we wind up")})
        agent, _, _, hooks = await self._start(ON, qna_close_window=window)
        await self._deliver(agent, hooks, INVITE, 1)
        window.on_final("Can we wind up?")
        await self._turn(hooks, "Can we wind up?")
        self.assertTrue(window._entries)
        self.assertEqual({e.consumed_by for e in window._entries}, {"rule"})

    async def test_real_invite_phrasing_opens_qna_without_a_reinvite(self):
        with patch.object(closing_mod, "REINVITE_SETTLE_SEC", 0.01):
            agent, session, _, hooks = await self._start(ON)
            await self._deliver(
                agent, hooks,
                "Would you like to ask anything about the role or the company?", 1)
            await asyncio.sleep(0.1)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, True)
        self.assertEqual(session.spoken, [])
        self.assertNotIn("invite_drifted", self._invite_logs(hooks))

    async def test_fresh_speech_inside_the_grace_hands_the_invite_to_the_turn(self):
        for label in ("speaking", "just_ended"):
            with self.subTest(label), \
                    patch.object(closing_mod, "REINVITE_SETTLE_SEC", 0.05):
                speaking = {"value": False, "ended_mono": None}
                agent, session, _, hooks = await self._start(
                    ON, candidate_speaking=speaking)
                await self._deliver(agent, hooks, "Great, thanks for sharing that.", 1)
                self.assertIn("invite_drifted", self._invite_logs(hooks))
                # The candidate starts answering right after the drifted line.
                if label == "speaking":
                    speaking["value"] = True
                else:
                    speaking["ended_mono"] = agent_mod._monotonic()
                await asyncio.sleep(0.2)
                self.assertEqual(session.spoken, [])  # no re-invite over them
                self.assertEqual(self._state_of(agent), "wind_down_pending")
                self.assertIn("reinvite_yielded_to_candidate", self._invite_logs(hooks))
                self.assertEqual(agent._s15_tasks, set())
                # Their turn then owns the invite (a filler gets the re-invite).
                speaking["value"] = False
                out, _ = await self._turn(hooks, "Sure.")
                self.assertIn(REINVITE.lower(), out)
                await self._stop(hooks)

    async def test_goodbye_wait_ends_at_once_on_disconnect(self):
        agent, session, client, hooks = await self._start(ON)
        await self._deliver(agent, hooks, INVITE, 1)
        await self._turn(hooks, "Nothing else")
        hooks["speech_sequence"][0] = 2  # the armed goodbye's handle
        hooks["reply_started"].set()
        hooks["reply_handle"][0] = _HeldSpeech(asyncio.Event())  # never finishes
        _, stopped = await self._turn(hooks, "Okay, bye")
        self.assertTrue(stopped)
        started = time.monotonic()
        ending = asyncio.ensure_future(self._end(hooks))
        await asyncio.sleep(0.2)
        hooks["close_event"].set()  # the handset hangs up mid-goodbye
        await asyncio.wait_for(ending, timeout=20)
        self.assertLess(time.monotonic() - started, 3.0)
        self.assertEqual(session.spoken, [])  # nothing said into a closed room
        self.assertIn("assessment.completed", client.event_types)

    async def test_no_goodbye_speech_created_adds_no_grace(self):
        agent, session, client, hooks = await self._start(ON)
        await self._deliver(agent, hooks, INVITE, 1)
        await self._turn(hooks, "Nothing else")  # armed for seq 2, never created
        await self._turn(hooks, "Okay, bye")
        started = time.monotonic()
        with patch.object(phone, "PHONE_CLOSE_TAIL_GRACE_SEC", 0.0):
            await self._end(hooks)
        self.assertLess(time.monotonic() - started, 1.0)  # was a 2 s poll
        self.assertEqual(session.spoken, [phone.PHONE_ASSESSMENT_CLOSING_TEXT])
        self.assertIn("assessment.completed", client.event_types)


class TestBoundedCandidateQnaAllOn(gate_tests.TestBoundedCandidateQna):
    """The pinned Q&A owner rules re-run with S15 ON (integration readiness).

    The only harness change: the "any questions?" invite is delivered by its
    own playout callback before the first Q&A turn, because under S15 Q&A
    opens on delivery, not authorization. Expected ON differences are
    overridden below, each with the reason; everything else must match OFF.
    """

    def setUp(self):
        env_patch = patch.dict(os.environ, ON)
        env_patch.start()
        self.addCleanup(env_patch.stop)

    async def _enter_qna(self, qna_close_window=None):
        agent, session, state, client, hooks = await super()._enter_qna(qna_close_window)
        self.assertEqual(agent._closing_state_machine.state.value, "wind_down_pending")
        hooks["speech_sequence"][0] = 1
        hooks["latest_assistant"][0] = INVITE
        await agent._on_reply_delivered(False, 1)
        self.assertEqual(agent._closing_state_machine.state.value, "candidate_qna")
        return agent, session, state, client, hooks

    async def test_round5_judged_other_question_mark_alone_does_not_reopen(self):
        # EXPECTED ON DIFFERENCE: "And the stipend for interns?" is a topic
        # fragment, so with the judge reading OTHER it reopens the unplayed
        # goodbye and is answered (S15: "the salary part" stays a question).
        # A bare "?" on a greeting still never reopens (round-5 greeting test).
        text = "And the stipend for interns?"
        window, _, _ = gate_tests._qna_window({
            "No thank you": _qna_verdict("end_call", "No thank you"),
            text: gate_tests._QNA_UNCLEAR})
        agent, _, _, _, hooks = await self._enter_qna(window)
        await self._qna_turn(hooks, "No thank you")
        stale = _FakeSpeech()
        hooks["reply_handle"][0] = stale
        out, stopped = await self._qna_turn(hooks, text)
        self.assertFalse(stopped)
        self.assertEqual(stale.interrupt_calls, [True])
        self.assertEqual(agent._closing_state_machine.state.value, "candidate_qna")
        self.assertIn("do not say goodbye yet", out.lower())
        await self._stop(hooks)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
