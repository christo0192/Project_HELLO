"""M036 S14: streamed-tail recovery (PHONE_STREAMED_TAIL_RECOVERY).

Three layers, all synthetic (no transcript, no provider):

* the pure clause-granular tail gate (``phone.PhoneStreamedTailGate``);
* the real A0 ``llm_node`` streaming branch driven by a scripted base node
  (a fake *provider stream*, not a claimed production-model result);
* the real native coordinator on S12's virtual clock, where a truncation
  record is handed to S02's single recovery owner.

Every ON assertion is paired with the inherited behaviour, and master OFF with
the child ON must equal the baseline exactly.
"""

from __future__ import annotations

import ast
import asyncio
import json
import os
import re
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from tests.test_m036_recovery import (
    _InferencePump, _Recorder, _RecoveryCase, _strip_ctl,
)
from tests.test_m036_timing_bank import _Q2
from tests.test_phone_gate import _ATTEMPT_ID, FakeEventClient, _FakeSpeech

import agent as agent_mod
import observability
import phone
import phone_recovery


_FLAGS = ("PHONE_M036_BUNDLE", "PHONE_WATCHDOG_SPEECH_PAUSE", "PHONE_STREAMED_TAIL_RECOVERY")


def _env(master, s02, s14):
    return dict(zip(_FLAGS, (master, s02, s14)))


_ON = _env("on", "on", "on")
_OFF = _env("off", "off", "off")
_MASTER_OFF_CHILD_ON = _env("off", "on", "on")
_S14_OFF = _env("on", "on", "off")   # S02 alone: the inherited S14-OFF state
_S02_OFF = _env("on", "off", "on")   # surgical: S14 without S02's owner
_DARK = (_OFF, _MASTER_OFF_CHILD_ON)

_VL = Path(__file__).resolve().parents[1]
_REPO = _VL.parents[1]
_STREAM_ENV = {"PHONE_REPLY_TOKEN_STREAMING": "on"}


# -- flag reader -------------------------------------------------------------

class TestFlagReader(unittest.TestCase):
    def test_master_and_child_are_both_required_and_trimmed(self):
        cases = [
            ({}, False),
            ({"PHONE_M036_BUNDLE": "off", "PHONE_STREAMED_TAIL_RECOVERY": "on"}, False),
            ({"PHONE_M036_BUNDLE": "on", "PHONE_STREAMED_TAIL_RECOVERY": "off"}, False),
            ({"PHONE_M036_BUNDLE": "on", "PHONE_STREAMED_TAIL_RECOVERY": "on"}, True),
            ({"PHONE_M036_BUNDLE": " ON ", "PHONE_STREAMED_TAIL_RECOVERY": "On\n"}, True),
            ({"PHONE_M036_BUNDLE": "on", "PHONE_STREAMED_TAIL_RECOVERY": "true"}, False),
            ({"PHONE_M036_BUNDLE": "1", "PHONE_STREAMED_TAIL_RECOVERY": "on"}, False),
            ({"PHONE_M036_BUNDLE": "on", "PHONE_STREAMED_TAIL_RECOVERY": ""}, False),
            ({"PHONE_STREAMED_TAIL_RECOVERY": "on"}, False),
        ]
        for env, expected in cases:
            with self.subTest(env=env), patch.dict(os.environ, env, clear=False):
                for name in ("PHONE_M036_BUNDLE", "PHONE_STREAMED_TAIL_RECOVERY"):
                    if name not in env:
                        os.environ.pop(name, None)
                self.assertIs(phone.phone_streamed_tail_recovery_enabled(), expected)


# -- the pure gate -----------------------------------------------------------

_OBJ = "What is your notice period?"


def _run_gate(prefix, chunks, *, objective=_OBJ, control=None, candidate=None):
    gate = phone.PhoneStreamedTailGate(prefix, objective, control_text=control,
                                       candidate_text=candidate)
    out = []
    for chunk in chunks:
        out.extend(gate.feed(chunk))
        if gate.reason is not None:
            break
    out.extend(gate.flush())
    return gate, "".join(out)


class TestTailGate(unittest.TestCase):
    def test_clean_tail_releases_every_chunk_unchanged(self):
        chunks = [" so", " what", " is", " your", " notice", " period", "?"]
        gate, out = _run_gate("Thanks for that,", chunks)
        self.assertIsNone(gate.reason)
        self.assertEqual(out, "".join(chunks))
        self.assertEqual(gate.released, "Thanks for that," + "".join(chunks))

    def test_release_waits_for_a_clause_boundary(self):
        gate = phone.PhoneStreamedTailGate("Thanks.", _OBJ)
        self.assertEqual(gate.feed(" So what"), [])
        self.assertEqual(gate.feed(" is your"), [])
        self.assertEqual(gate.feed(" notice period?"), [" So what", " is your", " notice period?"])

    def test_after_a_question_release_waits_for_a_sentence_end(self):
        gate = phone.PhoneStreamedTailGate("What is your notice period?", _OBJ)
        self.assertEqual(gate.feed(" Take your time,"), [])  # a comma no longer releases
        self.assertEqual(gate.feed(" no rush."), [" Take your time,", " no rush."])

    def test_veto_after_clause_drops_the_held_clause_and_asks(self):
        # Inherited OFF would speak " Have a great" before " day" trips the veto.
        gate, out = _run_gate("Thanks for sharing that.", [" Have", " a great", " day!"])
        self.assertEqual(gate.reason, "premature_closing")
        self.assertEqual(out, "")
        self.assertEqual(gate.released, "Thanks for sharing that.")
        self.assertEqual(gate.action(), "ask_owed")

    def test_half_question_is_never_released(self):
        chunks = [" So", " what", " is", " your", " notice", " goodbye"]
        gate, out = _run_gate("Thanks.", chunks)
        self.assertEqual(gate.reason, "premature_closing")
        self.assertEqual(out, "")
        self.assertNotIn("what is your", gate.released)
        self.assertEqual(gate.action(), "ask_owed")

    def test_fully_delivered_question_is_not_re_asked(self):
        gate, out = _run_gate("Thanks.", [" What is your notice period?", " Have a great day!"])
        self.assertEqual(gate.reason, "premature_closing")
        self.assertEqual(out, " What is your notice period?")
        self.assertEqual(gate.action(), "question_complete")

    def test_a_confirmation_echo_is_not_the_owed_question(self):
        # Review case (a): "30 days?" confirms the answer; the objective was
        # never asked, so the owed question must still be asked.
        gate, out = _run_gate("Got it, 30 days?", [" That helps.", " So what is your current",
                                                   " goodbye"])
        self.assertEqual(gate.reason, "premature_closing")
        self.assertEqual(out, " That helps.")
        self.assertEqual(gate.released, "Got it, 30 days? That helps.")
        self.assertEqual(gate.action(), "ask_owed")

    def test_an_imperative_ask_counts_as_asked(self):
        # Review case (b): no "?", but the objective was asked: no duplicate.
        gate, out = _run_gate("Thanks.", [" Please tell me your notice period.", " Goodbye!"])
        self.assertEqual(gate.reason, "premature_closing")
        self.assertEqual(out, " Please tell me your notice period.")
        self.assertEqual(gate.action(), "question_complete")
        # An imperative about something else is not the objective.
        gate, _ = _run_gate("Thanks.", [" Please tell me more about that.", " Goodbye!"])
        self.assertEqual(gate.action(), "ask_owed")

    def test_objective_asked_helper(self):
        asked = phone.phone_streamed_tail_objective_asked
        self.assertTrue(asked("Thanks. What is your notice period?", _OBJ))
        self.assertTrue(asked("What is your notice period? Take your time.", _OBJ))
        self.assertTrue(asked("Could you tell me your notice period.", _OBJ))
        self.assertFalse(asked("Got it, 30 days? That helps.", _OBJ))
        self.assertFalse(asked("Thanks for sharing that.", _OBJ))
        self.assertFalse(asked("", _OBJ))
        self.assertFalse(asked(None, _OBJ))

    def test_a_cap_cut_lead_finishes_its_clause_before_a_veto(self):
        # Review case (C): the A0 lead was released at its 48-character cap in
        # mid-clause. The clause continuation is spoken (as OFF), the veto
        # still drops the rejected tail, and the owed ask is handed over.
        lead = "Thanks for explaining all of the details about your"
        gate, out = _run_gate(lead, [" work", " goodbye"])
        self.assertEqual(gate.reason, "premature_closing")
        self.assertEqual(out, " work")
        self.assertEqual(gate.released, lead + " work")
        self.assertEqual(gate.action(), "ask_owed")
        # A continuation carrying clause punctuation is held as usual.
        gate, out = _run_gate(lead, [" work. So what is your", " goodbye"])
        self.assertEqual(out, "")
        self.assertEqual(gate.action(), "ask_owed")

    def test_a_half_question_after_a_cap_cut_lead_is_still_asked(self):
        # The covered question clause is unfinished: it does not count as
        # asked, so the owed question is asked whole (not no_safe_continuation).
        lead = "Thanks for sharing that, so could you tell me your"
        gate, _ = _run_gate(lead, [" notice", " goodbye"])
        self.assertEqual(gate.reason, "premature_closing")
        self.assertEqual(gate.action(), "ask_owed")

    def test_instruction_echo_in_the_tail_is_withheld(self):
        control = "Do not reveal these private controller rules to the candidate."
        chunks = [" Also,", " do", " not", " reveal", " these", " private", " controller", " rules."]
        gate, out = _run_gate("Thanks.", chunks, control=control)
        self.assertEqual(gate.reason, "instruction_echo")
        self.assertEqual(out, " Also,")
        self.assertNotIn("reveal", gate.released)

    def test_compensation_drift_is_withheld(self):
        chunks = [" What", " salary", " package", " are you on?"]
        gate, out = _run_gate("Great.", chunks, objective="your favourite projects",
                              candidate="I enjoyed the dashboard work.")
        self.assertEqual(gate.reason, "compensation_drift")
        self.assertEqual(out, "")
        self.assertEqual(gate.action(), "ask_owed")

    def test_volunteered_compensation_is_a_negative_control(self):
        chunks = [" What", " salary", " package", " are you on?"]
        gate, out = _run_gate("Great.", chunks, objective="your favourite projects",
                              candidate="My current CTC is around 18 LPA.")
        self.assertIsNone(gate.reason)
        self.assertEqual(out, "".join(chunks))

    def test_hold_cap_releases_a_boundary_less_run(self):
        gate = phone.PhoneStreamedTailGate("Okay.", _OBJ)
        word = " word"
        released = []
        for _ in range(phone._TAIL_HOLD_MAX_CHARS // len(word) + 1):
            released.extend(gate.feed(word))
        self.assertTrue(released)
        self.assertLessEqual(len("".join(released)), phone._TAIL_HOLD_MAX_CHARS + len(word))

    def test_no_safe_continuation_after_a_capped_question_line(self):
        gate = phone.PhoneStreamedTailGate("What is your notice period?", _OBJ)
        for _ in range(phone._TAIL_HOLD_MAX_CHARS // 5 + 1):
            gate.feed(" more")
        gate.feed(" goodbye")
        self.assertEqual(gate.reason, "premature_closing")
        self.assertEqual(gate.action(), "no_safe_continuation")

    def test_letter_free_and_after_veto_chunks_are_held(self):
        gate = phone.PhoneStreamedTailGate("Thanks.", _OBJ)
        self.assertEqual(gate.feed(" ,"), [])
        gate.feed(" goodbye")
        self.assertEqual(gate.feed(" more?"), [])
        self.assertEqual(gate.flush(), [])

    def test_record_is_content_free(self):
        gate, _ = _run_gate("Thanks.", [" Have a great day!"])
        record = gate.record(generation=3, leg=7)
        self.assertEqual(record, {"reason": "premature_closing", "action": "ask_owed",
                                  "generation": 3, "leg": 7, "prefix_chars": 7})
        self.assertIn(record["action"], phone.PHONE_STREAMED_TAIL_ACTIONS)


# -- the real A0 llm_node ----------------------------------------------------

class TestLlmNodeTail(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def _settings():
        from dataclasses import dataclass

        @dataclass
        class Settings:
            tool_choice: str = "auto"
        return Settings()

    def _agent(self, chunks):
        class StreamingBase:
            def __init__(self, instructions=""):
                self.instructions = instructions

            async def llm_node(self, chat_ctx, tools, model_settings):
                async def gen():
                    for piece in chunks:
                        if callable(piece):   # a mid-stream side effect, not text
                            piece()
                            continue
                        yield piece
                return gen()

        agent = phone.phone_agent_class(StreamingBase)(
            "instructions", client=FakeEventClient(), attempt_id=_ATTEMPT_ID,
            say=AsyncMock(), native_turns=True, on_user_turn=lambda *a, **k: None,
            turn_mode="toolless",
        )
        agent.authorize_screening()
        agent.set_turn_policy("substantive")
        agent.authorize_generation(_OBJ, control_text="Ask one question.", phase="screening")
        agent.arm_reply_generation(4)
        reports = []
        agent._on_streamed_tail_truncated = reports.append
        return agent, reports

    async def _run(self, chunks, flags):
        agent, reports = self._agent(chunks)
        env = dict(_STREAM_ENV, **flags)
        with patch.dict(os.environ, env), patch.object(phone, "_log", MagicMock()):
            out = [c async for c in agent.llm_node(None, [], self._settings())]
        return "".join(out), reports, agent

    async def test_half_question_off_vs_on(self):
        chunks = ["Thanks for that.", " So", " what", " is", " your", " notice", " goodbye"]
        off, off_reports, _ = await self._run(chunks, _OFF)
        dark, dark_reports, _ = await self._run(chunks, _MASTER_OFF_CHILD_ON)
        on, on_reports, agent = await self._run(chunks, _ON)
        # Inherited: the half question reaches TTS and nothing is reported.
        self.assertEqual(off, "Thanks for that. So what is your notice")
        self.assertEqual(off_reports, [])
        self.assertEqual((dark, dark_reports), (off, off_reports))
        # ON: the clause is withheld whole and the owed ask is handed over.
        self.assertEqual(on, "Thanks for that.")
        self.assertEqual(on_reports, [{
            "reason": "premature_closing", "action": "ask_owed", "generation": 4,
            "leg": id(agent), "prefix_chars": len("Thanks for that."),
        }])
        self.assertTrue(agent._generation_prefix_released)

    async def test_the_record_carries_the_generation_the_node_started_with(self):
        # Review case (L): a re-arm mid-stream must not relabel a late node.
        holder = {}
        chunks = ["Thanks for that.", " So", " what",
                  lambda: holder["agent"].arm_reply_generation(5), " goodbye"]
        agent, reports = self._agent(chunks)
        holder["agent"] = agent
        with patch.dict(os.environ, dict(_STREAM_ENV, **_ON)), \
                patch.object(phone, "_log", MagicMock()):
            out = [c async for c in agent.llm_node(None, [], self._settings())]
        self.assertEqual("".join(out), "Thanks for that.")
        self.assertEqual(agent._reply_generation, 5)
        self.assertEqual([r["generation"] for r in reports], [4])

    async def test_a_cap_cut_lead_off_vs_on(self):
        chunks = ["Thanks for explaining all of the details about your", " work", " goodbye"]
        off, _, _ = await self._run(chunks, _OFF)
        on, reports, _ = await self._run(chunks, _ON)
        self.assertEqual(on, off)
        self.assertEqual(on, "Thanks for explaining all of the details about your work")
        self.assertEqual([r["action"] for r in reports], ["ask_owed"])

    async def test_fully_delivered_question_reports_question_complete(self):
        chunks = ["Thanks.", " What is your notice period?", " Have a great day!"]
        on, reports, _ = await self._run(chunks, _ON)
        self.assertEqual(on, "Thanks. What is your notice period?")
        self.assertEqual([r["action"] for r in reports], ["question_complete"])

    async def test_clean_reply_is_identical_on_and_off(self):
        chunks = ["Thanks,", " what", " is", " your", " notice", " period?", " Take", " your", " time."]
        off, _, _ = await self._run(chunks, _OFF)
        on, reports, _ = await self._run(chunks, _ON)
        self.assertEqual(on, off)
        self.assertEqual(on, "".join(chunks))
        self.assertEqual(reports, [])

    async def test_veto_before_any_tail_output(self):
        # The very first tail chunk trips the veto: only the clean lead spoke.
        chunks = ["Got it.", " Goodbye!"]
        off, off_reports, _ = await self._run(chunks, _OFF)
        on, reports, _ = await self._run(chunks, _ON)
        self.assertEqual(off, on)
        self.assertEqual(on, "Got it.")
        self.assertEqual(off_reports, [])
        self.assertEqual([r["action"] for r in reports], ["ask_owed"])

    async def test_a_leading_segment_veto_is_untouched(self):
        # A vetoed LEAD never streams (buffered path): S14 reports nothing.
        chunks = ["Goodbye, have a great day!"]
        on, reports, _ = await self._run(chunks, _ON)
        off, _, _ = await self._run(chunks, _OFF)
        self.assertEqual(on, off)
        self.assertEqual(reports, [])

    async def test_a_failing_report_hook_never_breaks_the_node(self):
        agent, _ = self._agent(["Thanks.", " Goodbye!"])

        def boom(record):
            raise RuntimeError("x")
        agent._on_streamed_tail_truncated = boom
        with patch.dict(os.environ, dict(_STREAM_ENV, **_ON)), \
                patch.object(phone, "_log", MagicMock()) as log:
            out = [c async for c in agent.llm_node(None, [], self._settings())]
        self.assertEqual("".join(out), "Thanks.")
        self.assertIn("tail_report_failed",
                      [c.kwargs.get("error_category") for c in log.warn.call_args_list])


# -- the coordinator ---------------------------------------------------------

class _Prefix(_FakeSpeech):
    """A released prefix that plays until ``finish()`` (or a force stop)."""

    def __init__(self, *, stops_on_interrupt=True):
        super().__init__()
        self.done = asyncio.Event()
        self.stops_on_interrupt = stops_on_interrupt

    def finish(self):
        self.done.set()

    def interrupt(self, *, force=False):
        super().interrupt(force=force)
        if self.stops_on_interrupt:
            self.done.set()
        return self

    async def wait_for_playout(self):
        await self.done.wait()


class _TailCase(_RecoveryCase):
    def record(self, ctx, action="ask_owed", **overrides):
        record = {"reason": "premature_closing", "action": action,
                  "generation": ctx.generation, "leg": id(ctx.agent), "prefix_chars": 16}
        record.update(overrides)
        return record

    def tail(self, profile, steps, *, speaking=None, prefix=None, output_delay=0.3):
        """First audio at 1.0 s, truncation at 1.5 s, then ``steps(ctx)``."""
        async def body(ctx):
            ctx.prefix = prefix() if prefix is not None else _Prefix()
            ctx.hooks["reply_handle"][0] = ctx.prefix
            await asyncio.sleep(1.0)
            ctx.agent._on_tts_first_frame(ctx.generation, ctx.clock.monotonic(), ctx.clock.wall())
            await asyncio.sleep(0.5)
            ctx.agent._on_streamed_tail_truncated(self.record(ctx))
            extra = await steps(ctx)
            state = ctx.agent._m036_tail_state
            return {"tail": state, "extra": extra, "interrupts": list(ctx.prefix.interrupt_calls)}
        return self.run_profile(profile, body, speaking=speaking, output_delay=output_delay)

    @staticmethod
    async def drain_at(ctx, at, then=8.0):
        await asyncio.sleep(at - 1.5)
        ctx.prefix.finish()
        await asyncio.sleep(then)


def _tail(outcome):
    state = outcome["result"]["tail"]
    return [r["exit"] for r in state["records"]], dict(state["counters"])


class TestCoordinatorDark(_TailCase):
    def test_dark_profiles_equal_the_baseline(self):
        async def steps(ctx):
            await self.drain_at(ctx, 3.5)
        outcomes = [self.tail(p, steps) for p in (_OFF, _MASTER_OFF_CHILD_ON, _S14_OFF)]
        for outcome in outcomes:
            self.assertEqual(_tail(outcome), ([], {}))
            self.assertEqual(outcome["says"], [])
            self.assertEqual(outcome["fallbacks"], 0)
        self.assertEqual(_strip_ctl(outcomes[0]), _strip_ctl(outcomes[1]))
        self.assertEqual(_strip_ctl(outcomes[0]), _strip_ctl(outcomes[2]))
        # Master OFF + every child ON: the S02 controller is inert as well.
        self.assertFalse(outcomes[1]["enabled"])
        self.assertEqual(outcomes[1]["exits"], [])


class TestCoordinatorOn(_TailCase):
    def test_owed_ask_once_after_prefix_drain_and_quiet(self):
        async def steps(ctx):
            await self.drain_at(ctx, 3.5)
        on = self.tail(_ON, steps)
        self.assertEqual(len(on["says"]), 1)
        at, text = on["says"][0]
        # 1.5 s quiet grace from the prefix-output end (3.5 s), never earlier.
        self.assertGreaterEqual(at, 5.0)
        self.assertLessEqual(at, 5.0 + phone_recovery.POLL_SEC + 0.01)
        # The bare authorized question: the prefix's acknowledgement is not repeated.
        self.assertEqual(text, _Q2)
        self.assertEqual(on["fallbacks"], 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertEqual(on["counters"].get("tail_eligible"), 1)
        self.assertEqual(on["counters"].get("success"), 1)
        # The tail contract is also logged apart from watchdog recovery.
        self.assertEqual(on["counters"].get("tail_success"), 1)
        self.assertFalse(on["active"])
        self.assertEqual(_tail(on), (["fallback_spoken"], {"truncated_ask_owed": 1}))
        self.assertEqual(on["result"]["interrupts"], [])  # the safe prefix drained
        # No false heard credit: the owed key is still owed.
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["objective"], _Q2)

    def test_all_available_m036_children_on_match(self):
        async def steps(ctx):
            await self.drain_at(ctx, 3.5)
        on = self.tail(_ON, steps)
        all_on = self.tail(dict(_ON, PHONE_INTERRUPTED_CREDIT_GUARD="on"), steps)
        # S01 keeps this harness's first answer owed (an unheard ask): the tail
        # asks THAT current objective, bare and once, on the same schedule.
        self.assertEqual([at for at, _ in all_on["says"]], [at for at, _ in on["says"]])
        self.assertEqual(all_on["says"][0][1], all_on["objective"])
        self.assertNotIn("thanks", all_on["says"][0][1].lower())
        self.assertEqual(all_on["exits"], ["fallback_spoken"])
        self.assertEqual(all_on["keys"], [])

    def test_ask_waits_for_a_recent_candidate_speech_end(self):
        async def steps(ctx):
            await asyncio.sleep(2.0)
            ctx.prefix.finish()                       # 3.5 s
            await asyncio.sleep(0.5)                  # 4.0 s: a backchannel ends
            ctx.speaking["ended_mono"] = agent_mod._monotonic()
            ctx.ended.set()
            await asyncio.sleep(8)
        on = self.tail(_ON, steps)
        self.assertEqual(len(on["says"]), 1)
        # Speech that ended after the prefix: S02's full 4.0 s budget from that
        # end (a final from it would supersede first), never sooner.
        self.assertGreaterEqual(on["says"][0][0], 8.0)
        self.assertLessEqual(on["says"][0][0], 8.0 + phone_recovery.POLL_SEC + 0.01)

    def test_never_speaks_over_the_candidate_then_one_ask(self):
        async def steps(ctx):
            await asyncio.sleep(2.0)
            ctx.prefix.finish()                       # 3.5 s
            ctx.speaking["value"] = True
            pump = _InferencePump(ctx.speaking, speaking=True)
            await asyncio.sleep(8.0)
            self.assertEqual(ctx.says, [])
            await pump.stop()
            ctx.speaking["value"] = False
            ctx.speaking["ended_mono"] = agent_mod._monotonic()
            ctx.ended.set()
            stop = ctx.clock.now_s - ctx.armed_at
            await asyncio.sleep(8)
            return stop
        on = self.tail(_ON, steps)
        stop = on["result"]["extra"]
        self.assertEqual(len(on["says"]), 1)
        # Fresh speech after the prefix: the full 4.0 s budget, never longer.
        self.assertGreaterEqual(on["says"][0][0] - stop, 4.0 - phone_recovery.POLL_SEC)
        self.assertLessEqual(on["says"][0][0] - stop, 4.0 + 0.26)

    def test_question_complete_is_never_re_asked(self):
        async def body(ctx):
            ctx.hooks["reply_handle"][0] = _Prefix()
            await asyncio.sleep(1.0)
            ctx.agent._on_tts_first_frame(ctx.generation, ctx.clock.monotonic(), ctx.clock.wall())
            ctx.agent._on_streamed_tail_truncated(self.record(ctx, "question_complete"))
            ctx.agent._on_streamed_tail_truncated(self.record(ctx, "ask_owed"))
            await asyncio.sleep(12)
            return {"tail": ctx.agent._m036_tail_state}
        on = self.run_profile(_ON, body)
        self.assertEqual(on["says"], [])
        self.assertEqual(on["fallbacks"], 0)
        self.assertEqual(_tail(on), (["no_owed_recovery"], {
            "truncated_question_complete": 1, "duplicate_rejected": 1}))

    def test_twice_vetoed_generation_asks_once(self):
        async def steps(ctx):
            ctx.agent._on_streamed_tail_truncated(self.record(ctx))
            await self.drain_at(ctx, 3.5)
        on = self.tail(_ON, steps)
        self.assertEqual(len(on["says"]), 1)
        self.assertEqual(_tail(on)[1].get("duplicate_rejected"), 1)

    def test_stale_generation_or_leg_is_rejected(self):
        async def body(ctx):
            ctx.hooks["reply_handle"][0] = _Prefix()
            await asyncio.sleep(1.0)
            ctx.agent._on_tts_first_frame(ctx.generation, ctx.clock.monotonic(), ctx.clock.wall())
            ctx.agent._on_streamed_tail_truncated(self.record(ctx, generation=ctx.generation - 1))
            ctx.agent._on_streamed_tail_truncated(self.record(ctx, leg=object()))
            ctx.agent._on_streamed_tail_truncated(self.record(ctx, action="improvise"))
            ctx.agent._on_streamed_tail_truncated("not a record")
            await asyncio.sleep(12)
            return {"tail": ctx.agent._m036_tail_state}
        on = self.run_profile(_ON, body)
        self.assertEqual(on["says"], [])
        self.assertEqual(_tail(on), ([], {"stale_rejected": 3}))

    def test_candidate_answer_before_recovery_supersedes(self):
        async def steps(ctx):
            await asyncio.sleep(1.0)
            await self.turn(ctx.hooks, "Two months, and I can negotiate it.")
            await ctx.agent._on_reply_expected()
            ctx.agent._on_tts_first_frame(
                ctx.agent._expected_reply_generation_snapshot(),
                ctx.clock.monotonic(), ctx.clock.wall(),
            )
            ctx.prefix.finish()
            await asyncio.sleep(10)
        on = self.tail(_ON, steps)
        self.assertEqual(on["says"], [])
        self.assertEqual(on["fallbacks"], 0)
        self.assertEqual(on["exits"], ["superseded"])
        self.assertEqual(_tail(on)[0], ["superseded"])

    def test_turn_in_flight_during_quiet_holds_then_supersedes(self):
        async def steps(ctx):
            await self.drain_at(ctx, 3.5, then=0.5)   # 4.0 s, inside the grace
            ctl = _Recorder.instances[-1]

            async def hook():
                await asyncio.sleep(2.0)
            await ctl.track_turn(hook)()
            await ctx.agent._on_reply_expected()
            ctx.agent._on_tts_first_frame(
                ctx.agent._expected_reply_generation_snapshot(),
                ctx.clock.monotonic(), ctx.clock.wall(),
            )
            await asyncio.sleep(8)
        on = self.tail(_ON, steps)
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["superseded"])
        self.assertEqual(on["counters"].get("turn_hold"), 1)

    def test_barge_into_the_prefix_hands_the_floor_to_the_candidate(self):
        async def steps(ctx):
            await asyncio.sleep(1.0)
            ctx.prefix.interrupted = True          # the SDK interrupted the prefix
            ctx.prefix.finish()
            await asyncio.sleep(10)
        on = self.tail(_ON, steps)
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["tail_prefix_interrupted"])

    def test_prefix_drain_stall_stops_the_exact_handle_then_asks(self):
        async def steps(ctx):
            await asyncio.sleep(20)
        on = self.tail(_ON, steps)
        bound = phone_recovery.tail_drain_bound(16)
        self.assertEqual(on["result"]["interrupts"], [True])
        self.assertEqual(len(on["says"]), 1)
        self.assertGreaterEqual(on["says"][0][0], 1.5 + bound + phone_recovery.QUIET_GRACE_SEC)
        self.assertLessEqual(on["says"][0][0],
                             1.5 + bound + phone_recovery.QUIET_GRACE_SEC + phone_recovery.POLL_SEC + 0.01)
        self.assertEqual(on["counters"].get("tail_drain_timeout"), 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])

    def test_prefix_that_never_stops_reaches_a_named_exit_without_speech(self):
        async def steps(ctx):
            await asyncio.sleep(40)
        on = self.tail(_ON, steps, prefix=lambda: _Prefix(stops_on_interrupt=False))
        self.assertEqual(on["says"], [])
        self.assertEqual(on["result"]["interrupts"], [True])
        self.assertEqual(on["exits"], ["drain_unconfirmed"])
        self.assertFalse(on["active"])

    def test_output_stall_is_owned_by_the_watchdog_once(self):
        async def body(ctx):
            ctx.hooks["reply_handle"][0] = _Prefix(stops_on_interrupt=True)
            await asyncio.sleep(1.0)            # no first audio for the prefix
            ctx.agent._on_streamed_tail_truncated(self.record(ctx))
            await asyncio.sleep(12)
            return {"tail": ctx.agent._m036_tail_state}
        on = self.run_profile(_ON, body)
        self.assertEqual(len(on["says"]), 1)    # the watchdog's one fallback
        self.assertAlmostEqual(on["says"][0][0], 4.0, delta=0.3)
        self.assertEqual(on["fallbacks"], 1)
        self.assertEqual(_tail(on)[0], ["watchdog_owned"])

    def test_callback_opt_out_or_close_makes_the_ask_obsolete(self):
        def mutate_phase(phase):
            def apply(ctx):
                ctx.agent._endpointing_reply_snapshot["phase"] = phase
            return apply

        def latch(ctx):
            ctx.agent._goodbye_latched["value"] = True

        def move_objective(ctx):
            ctx.agent._endpointing_reply_snapshot["objective"] = "A later question?"

        cases = {
            "callback": mutate_phase("callback"),
            "opt_out": mutate_phase("candidate_opt_out"),
            "close": latch,
            "obsolete": move_objective,
        }
        for name, apply in cases.items():
            async def steps(ctx, apply=apply):
                await asyncio.sleep(1.0)
                apply(ctx)
                await self.drain_at(ctx, 3.5)
            with self.subTest(name):
                on = self.tail(_ON, steps)
                self.assertEqual(on["says"], [])
                self.assertEqual(on["fallbacks"], 0)
                self.assertEqual(on["exits"], ["tail_superseded"])

    def test_no_handle_is_a_named_failure_and_the_record_binds_the_handle(self):
        async def body(ctx):
            ctx.hooks["reply_handle"][0] = None
            await asyncio.sleep(1.0)
            ctx.agent._on_tts_first_frame(ctx.generation, ctx.clock.monotonic(), ctx.clock.wall())
            ctx.agent._on_streamed_tail_truncated(self.record(ctx))
            await asyncio.sleep(10)
            return {"tail": ctx.agent._m036_tail_state}
        on = self.run_profile(_ON, body)
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["tail_no_handle"])
        self.assertIsNone(on["result"]["tail"]["records"][0]["handle_id"])

        async def steps(ctx):
            ctx.hooks["reply_handle"][0] = _FakeSpeech()   # a later, unrelated speech
            await self.drain_at(ctx, 3.5)
            return id(ctx.prefix)
        on = self.tail(_ON, steps)
        record = on["result"]["tail"]["records"][0]
        # The record bound the PREFIX handle at report time ...
        self.assertEqual(record["handle_id"], on["result"]["extra"])
        self.assertEqual(record["generation"], 1)
        self.assertEqual((record["exchange"], record["revision"]), (1, 1))
        # ... and a newer speech now owns the line: the owed ask is never
        # spoken after an unrelated newer line.
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["tail_superseded"])

    def test_a_newer_speech_sequence_supersedes_the_ask(self):
        async def steps(ctx):
            await asyncio.sleep(1.0)
            ctx.hooks["speech_sequence"][0] += 1          # another line was created
            await self.drain_at(ctx, 3.5)
        on = self.tail(_ON, steps)
        self.assertEqual(on["says"], [])
        self.assertEqual(on["fallbacks"], 0)
        self.assertEqual(on["exits"], ["tail_superseded"])

    def test_a_candidate_final_without_a_new_arm_supersedes(self):
        # A final bumps (or revises) the exchange while no new generation is
        # armed: the pre-speak exchange re-check is the only guard left.
        for field in ("id", "revision"):
            async def steps(ctx, field=field):
                await self.drain_at(ctx, 3.5, then=0.5)    # inside the quiet grace
                ctx.agent._m036_tail_state["exchange_state"][field] += 1
                await asyncio.sleep(8)
            with self.subTest(field):
                on = self.tail(_ON, steps)
                self.assertEqual(on["says"], [])
                self.assertEqual(on["fallbacks"], 0)
                self.assertEqual(on["exits"], ["tail_superseded"])

    def test_a_claimed_fallback_for_the_generation_is_never_doubled(self):
        async def steps(ctx):
            await self.drain_at(ctx, 3.5, then=0.5)        # inside the quiet grace
            ctx.agent._m036_tail_state["fallback_generation"][0] = ctx.generation
            await asyncio.sleep(8)
        on = self.tail(_ON, steps)
        self.assertEqual(on["says"], [])
        self.assertEqual(on["fallbacks"], 0)
        self.assertEqual(on["exits"], ["tail_already_recovered"])

    def test_missing_objective_is_a_named_failure(self):
        async def steps(ctx):
            await asyncio.sleep(1.0)
            ctx.agent._endpointing_reply_snapshot.clear()
            await self.drain_at(ctx, 3.5)
        on = self.tail(_ON, steps)
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["missing_objective"])

    def test_disconnect_retires_the_recovery(self):
        async def steps(ctx):
            await asyncio.sleep(1.0)   # still draining the prefix at teardown
        on = self.tail(_ON, steps)     # run_virtual fails on any leaked task
        self.assertEqual(on["says"], [])
        self.assertFalse(on["active"])
        self.assertEqual(on["exits"], ["cancelled"])
        self.assertEqual(_tail(on)[0], ["cancelled"])

    def test_silence_ladder_defers_while_the_tail_owns_the_exchange(self):
        async def steps(ctx):
            await asyncio.sleep(0.5)
            ctl = _Recorder.instances[-1]
            owned = ctl.active is not None and ctl.blocks_silence()
            await self.drain_at(ctx, 3.5)
            return owned
        on = self.tail(_ON, steps)
        self.assertTrue(on["result"]["extra"])
        self.assertEqual(len(on["says"]), 1)

    def test_fallback_with_no_output_is_bounded(self):
        async def steps(ctx):
            await self.drain_at(ctx, 3.5, then=14)
        on = self.tail(_ON, steps, output_delay=None)
        self.assertEqual(len(on["says"]), 1)    # one attempt, never a retry
        self.assertEqual(on["exits"], ["fallback_no_output"])

    def test_without_the_s02_owner_nothing_speaks(self):
        async def steps(ctx):
            await self.drain_at(ctx, 3.5)
        on = self.tail(_S02_OFF, steps)
        self.assertEqual(on["says"], [])
        self.assertEqual(_tail(on), (["owner_disabled"], {
            "truncated_ask_owed": 1, "owner_disabled": 1}))


# -- pure owner helpers -------------------------------------------------------

class TestTailOwner(unittest.IsolatedAsyncioTestCase):
    def test_disabled_controller_opens_nothing(self):
        ctl = phone_recovery.RecoveryController(enabled=False, clock=lambda: 0.0, log=MagicMock())
        self.assertEqual(phone_recovery.open_tail(
            ctl, generation=1, exchange=1, revision=1, snapshot={"fallback": "Q?"},
            reason="premature_closing", action="ask_owed"), (None, None))

    def test_an_active_episode_keeps_ownership(self):
        ctl = phone_recovery.RecoveryController(enabled=True, clock=lambda: 0.0, log=MagicMock())
        token = ctl.arm(1, rearm=False)
        ep = ctl.fire(token, generation=1, exchange=1, revision=1,
                      snapshot={"fallback": "Q?", "phase": "screening"}, cause="no_first_audio")
        self.assertEqual(phone_recovery.open_tail(
            ctl, generation=1, exchange=1, revision=1, snapshot={"fallback": "Q?"},
            reason="premature_closing", action="ask_owed"), (None, None))
        self.assertIs(ctl.active, ep)
        self.assertEqual(ctl.counters.get("tail_owned_by_active"), 1)

    def test_anchor_floor_only_for_tail_quiet_verdicts(self):
        plain = phone_recovery.Episode(1, 1, 1, 1, "screening", True, 0.0)
        self.assertEqual(phone_recovery._tail_anchor(plain, "quiet", 2.0), 2.0)
        tail = phone_recovery.TailEpisode(1, 1, 1, 1, "screening", True, 0.0)
        tail.output_end = 5.0
        self.assertEqual(phone_recovery._tail_anchor(tail, "quiet", 2.0), 5.0)
        self.assertEqual(phone_recovery._tail_anchor(tail, "quiet", None), 5.0)
        self.assertEqual(phone_recovery._tail_anchor(tail, "quiet", 6.0), 6.0)
        self.assertIsNone(phone_recovery._tail_anchor(tail, "speaking", None))
        self.assertIsNone(phone_recovery._tail_anchor(tail, "missing_evidence", None))

    def test_drain_bound(self):
        self.assertEqual(phone_recovery.tail_drain_bound(None), 4.0)
        self.assertEqual(phone_recovery.tail_drain_bound(16), 6.0)
        self.assertEqual(phone_recovery.tail_drain_bound(10_000), phone_recovery.TAIL_DRAIN_MAX_SEC)

    async def test_every_emitted_field_survives_the_allowlist(self):
        lines: list[str] = []
        logger = observability.StructuredLogger("agent", writer=lines.append)
        sent: list[dict] = []

        def log(level, **fields):
            sent.append(fields)
            getattr(logger, level)("unknown_event", **fields)
        clock = [100.0]
        ctl = phone_recovery.RecoveryController(enabled=True, clock=lambda: clock[0], log=log)
        ep, token = phone_recovery.open_tail(
            ctl, generation=1, exchange=1, revision=1,
            snapshot={"fallback": "Secret question?", "phase": "screening"},
            reason="premature_closing", action="ask_owed")
        self.assertIsNotNone(token)
        ctl.blocks_silence()
        ctl._emit("tail_prefix_drained", episode=ep, duration=1.25)
        ep.first_output_mono = 101.5
        phone_recovery.report_tail_output(ctl, ep)
        self.assertEqual(ctl.counters.get("tail_success"), 1)
        ctl.fail(ep, "tail_superseded")
        self.assertTrue(sent)
        for fields, line in zip(sent, lines):
            payload = json.loads(line)
            for key, value in fields.items():
                self.assertEqual(payload[key], value)
                if isinstance(value, str):
                    self.assertRegex(value, r"^[a-z0-9_]{1,64}$")
        self.assertNotIn("Secret", "".join(lines))
        self.assertIn("tail_superseded", ctl.exits)

    def test_coordinator_tail_log_fields_survive_the_allowlist(self):
        lines: list[str] = []
        logger = observability.StructuredLogger("agent", writer=lines.append)
        for category in ("tail_truncated_ask_owed", "tail_truncated_question_complete",
                         "tail_truncated_no_safe_continuation", "tail_stale_rejected",
                         "tail_duplicate_rejected", "tail_report_failed"):
            logger.warn("unknown_event", error_type="phone_m036_tail", error_category=category,
                        rejection_reason="premature_closing", phase="screening", option_count=16)
        for line in lines:
            payload = json.loads(line)
            self.assertEqual(payload["error_type"], "phone_m036_tail")
            self.assertEqual(payload["rejection_reason"], "premature_closing")
            self.assertEqual(payload["phase"], "screening")
            self.assertEqual(payload["option_count"], 16)


# -- wiring and isolation pins -----------------------------------------------

class TestWiring(unittest.TestCase):
    def test_env_contract_and_manifests(self):
        schema = json.loads((_REPO / "config" / "environment.schema.json").read_text(encoding="utf-8"))
        voice = schema["components"]["voice-livekit"]["variables"]
        self.assertEqual(voice["PHONE_STREAMED_TAIL_RECOVERY"],
                         {"requiredInProduction": False, "secret": False})
        for name, component in schema["components"].items():
            if name != "voice-livekit":
                self.assertNotIn("PHONE_STREAMED_TAIL_RECOVERY", component.get("variables", {}))
        example = (_VL / ".env.example").read_text(encoding="utf-8").splitlines()
        self.assertIn("PHONE_STREAMED_TAIL_RECOVERY=off", example)
        phone_toml = (_VL / "fly.phone.toml").read_text(encoding="utf-8")
        self.assertEqual(
            re.findall(r'^\s*PHONE_STREAMED_TAIL_RECOVERY\s*=\s*"([^"]*)"', phone_toml, re.M),
            ["off"],
        )
        self.assertNotIn("PHONE_STREAMED_TAIL_RECOVERY", (_VL / "fly.toml").read_text(encoding="utf-8"))

    def test_literal_reads_live_in_phone_only(self):
        source = (_VL / "phone.py").read_text(encoding="utf-8")
        self.assertEqual(source.count('os.getenv("PHONE_STREAMED_TAIL_RECOVERY")'), 1)
        self.assertNotIn("PHONE_STREAMED_TAIL_RECOVERY",
                         (_VL / "phone_recovery.py").read_text(encoding="utf-8"))

    def test_hook_is_installed_once(self):
        source = (_VL / "agent.py").read_text(encoding="utf-8")
        self.assertEqual(source.count('setattr(agent, "_on_streamed_tail_truncated"'), 1)

    def test_the_inherited_tail_branch_is_kept_for_off(self):
        tree = ast.parse((_VL / "phone.py").read_text(encoding="utf-8"))
        text = ast.unparse(tree)
        self.assertIn(
            "tail_gate = self._m036_tail_gate(stream_parts, objective, consumed_all, "
            "text_of=_chunk_text, generation=m036_tail_generation)", text)
        # The generation is captured once, when the node starts.
        self.assertEqual(text.count("m036_tail_generation = self._reply_generation"), 1)
        self.assertIn("elif not consumed_all:", text)
        self.assertIn("streamed_tail_hard_veto_truncated", text)

    def test_browser_and_r1_never_reference_the_tail_recovery(self):
        for path in _VL.glob("r1_*.py"):
            body = path.read_text(encoding="utf-8")
            self.assertNotIn("PHONE_STREAMED_TAIL_RECOVERY", body, path.name)
            self.assertNotIn("PhoneStreamedTailGate", body, path.name)



class TestTailFallbackBookkeeping(unittest.TestCase):
    """Bundle review A (minor): the tail fallback keeps the same delivery
    bookkeeping as the S02 first-audio fallback, BEFORE it speaks."""

    def _source(self):
        tree = ast.parse(Path(agent_mod.__file__).read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.AsyncFunctionDef) and node.name == "_m036_tail_recover":
                return ast.get_source_segment(Path(agent_mod.__file__).read_text(encoding="utf-8"), node)
        self.fail("_m036_tail_recover not found")

    def test_release_qna_identity_and_terminal_bookkeeping_precede_the_say(self):
        body = self._source()
        say = body.index("session.say(spoken_fallback")
        for needle in (
            "m036_stale.release_for_fallback(generation)",
            'qna_answer_delivery.update(sequence=speech_sequence[0] + 1, delivered=False)',
            'name_confirm_delivery["sequence"] = speech_sequence[0] + 1',
            'pending_terminal_speech_seq["value"] = speech_sequence[0] + 1',
        ):
            with self.subTest(needle=needle):
                self.assertIn(needle, body)
                self.assertLess(body.index(needle), say)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
