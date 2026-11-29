"""S12 deterministic PHONE timing scaffolding, not bundle qualification.

Screening schedules below are synthetic. Gate provenance is preserved: the
existing bank contains TWO anonymised relative timelines and TWO synthetic
shapes, not four recovered audio timelines. The real native coordinator runs
against its existing inert session and in-memory event client. No model, SDK
transport, audio delivery or pending M036 improvement is certified here.
"""

from __future__ import annotations

import asyncio
import functools
import os
import sys
import types
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from tests import gate_replay as gr
from tests.test_phone_gate import _FakeSpeech, _default_state, _make_native_coordinator

import agent as agent_mod
import phone_m036_bundle
import gate_judge
import phone
import provider_resilience
from tools.m036_simulator_clock import production_clock


_Q1 = "Tell me about your recent role."
_Q2 = "What is your notice period?"
_FIRST = "I have worked in operations for six years."
_CORRECTION = "Correction, seven years including my first role."
#: Bundle review A (minor): every M036 child pinned OFF unless the arm says
#: otherwise, so an arm never inherits children from the ambient environment.
#: M036 S13: these suites pin the fixed follow-up wording (the rollback value);
#: model-worded follow-ups are covered by tests.test_m036_followup_wording_flow.
_M036_BASE = {**{name: "off" for name in phone_m036_bundle.CHILD_NAMES},
              "PHONE_FOLLOWUP_WORDING": "fixed"}
_PROFILES = (
    {**_M036_BASE, "PHONE_M036_BUNDLE": "off", "PHONE_M036_SIMULATION": "off"},
    {**_M036_BASE, "PHONE_M036_BUNDLE": "off", "PHONE_M036_SIMULATION": "on"},
    {**_M036_BASE, "PHONE_M036_BUNDLE": "on", "PHONE_M036_SIMULATION": "on"},
)


class _VirtualCoordinatorTest(unittest.TestCase):
    """One exact clock owns application time AND event-loop deadlines."""

    def run_virtual(self, scenario, profile=_PROFILES[0]):
        clock = gr.VirtualClock()
        loop = gr._VirtualTimeLoop(clock)
        proxy = gr._TimeModuleProxy(clock)
        errors = []
        loop.set_exception_handler(lambda _loop, context: errors.append(context))
        try:
            # ONE clock for coordinator time, wall dates, callback-date
            # resolution, judge/provider breakers and loop deadlines.
            with patch.dict(os.environ, profile), production_clock(clock), \
                    patch.object(agent_mod, "_log", MagicMock()), \
                    patch.object(agent_mod, "_delete_livekit_room", new_callable=AsyncMock):
                result = loop.run_until_complete(scenario(clock))
                # The coordinator must clean up its own workers; cancellation
                # in the emergency finally below does NOT satisfy this check.
                remaining = [task for task in asyncio.all_tasks(loop) if not task.done()]
                self.assertEqual(remaining, [], "coordinator leaked background tasks")
                self.assertEqual(errors, [], "unhandled event-loop callback failure")
                return result
        finally:
            remaining = [task for task in asyncio.all_tasks(loop) if not task.done()]
            for task in remaining:
                task.cancel()
            if remaining:
                loop.run_until_complete(asyncio.gather(*remaining, return_exceptions=True))
            loop.close()

    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": "k1", "text": _Q1, "mandatory": True, "hint": None},
            {"key": "k2", "text": _Q2, "mandatory": True, "hint": None},
        ])
        # The historical helper predates the first-frame hook and omits its
        # session-owned latency dict. Supply the real coordinator argument;
        # retain its implementation and all its event hooks unchanged.
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={})
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = _Q1
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    async def turn(self, hooks, text):
        context = types.SimpleNamespace(items=[])
        try:
            await hooks["on_native_turn"](
                text, types.SimpleNamespace(text_content=text), context,
            )
        except sys.modules["livekit.agents"].StopResponse:
            pass
        return context

    async def close(self, hooks):
        hooks["task"].cancel()
        try:
            await asyncio.gather(hooks["task"], return_exceptions=True)
            # Allow cancelled child tasks' finally blocks to settle without
            # advancing any virtual deadline.
            for _ in range(12):
                await asyncio.sleep(0)
        finally:
            hooks["log_patch"].stop()

    @staticmethod
    def snapshot(agent, client, hooks):
        return {
            "boundaries": [
                (row["question_key"], row["expected_index"], row["source_event_id"],
                 tuple((turn["speaker"], turn["text"]) for turn in row["turns"]))
                for row in client.boundaries
            ],
            "keys": list(client.committed_keys),
            "logical_turns": agent._native_turn_seq[0],
            "answer_reasks": dict(agent._answer_reask_counts),
            "interrupt_reasks": dict(agent._interrupted_reask_counts),
            "continuations": dict(agent._continuation_counts),
            "generation": agent._expected_reply_generation_snapshot(),
            "objective": agent._generation_objective,
            "phase": agent._generation_phase,
            "delivered": hooks["assistant_delivery_complete"].is_set(),
            "first_audio": hooks["speech_first_audio"].is_set(),
            "terminal": dict(agent._native_terminal_reason),
        }


class TestS12VirtualClock(_VirtualCoordinatorTest):
    def test_wall_monotonic_loop_deadlines_advance_together(self):
        async def scenario(clock):
            start = (agent_mod.time.monotonic(), phone.time_module.time(),
                     asyncio.get_running_loop().time())
            observed = []
            asyncio.get_running_loop().call_later(.799, lambda: observed.append(clock.now_ms))
            asyncio.get_running_loop().call_later(.800, lambda: observed.append(clock.now_ms))
            asyncio.get_running_loop().call_later(.801, lambda: observed.append(clock.now_ms))
            await asyncio.sleep(.802)
            self.assertEqual(observed, [799, 800, 801])
            end = (agent_mod.time.monotonic(), phone.time_module.time(),
                   asyncio.get_running_loop().time())
            for before, after in zip(start, end):
                self.assertAlmostEqual(after - before, .802, places=6)
            self.assertEqual(clock.now_ms, 802)
        self.run_virtual(scenario)


class TestS12OneInjectedClock(_VirtualCoordinatorTest):
    def test_one_day_advance_moves_callback_dates_breakers_and_judge_clocks(self):
        """Finding 7: every production clock moves with the ONE harness clock."""
        async def scenario(clock):
            callback_before = phone._callback_now()
            breaker_before = provider_resilience.RealClock().time()
            judge_before = gate_judge.time.monotonic()
            wall_before = agent_mod.time.time()
            loop_before = asyncio.get_running_loop().time()
            await asyncio.sleep(86_400)
            self.assertEqual((phone._callback_now() - callback_before).total_seconds(), 86_400)
            self.assertAlmostEqual(provider_resilience.RealClock().time() - breaker_before, 86_400, places=6)
            self.assertAlmostEqual(gate_judge.time.monotonic() - judge_before, 86_400, places=6)
            self.assertAlmostEqual(agent_mod.time.time() - wall_before, 86_400, places=6)
            self.assertAlmostEqual(asyncio.get_running_loop().time() - loop_before, 86_400, places=6)
            # The breaker built at import holds a RealClock: it must agree.
            breaker_clock = phone._PHONE_COVERAGE_BREAKER._config.clock
            self.assertAlmostEqual(breaker_clock.time(), provider_resilience.RealClock().time(), places=6)
        self.run_virtual(scenario)

    def test_every_patched_clock_is_restored_after_the_harness(self):
        real_time = __import__("time")
        self.run_virtual(lambda clock: asyncio.sleep(1))
        self.assertIs(agent_mod.time, real_time)
        self.assertIs(phone.time_module, real_time)
        self.assertIs(provider_resilience.time, real_time)
        self.assertIs(gate_judge.time, real_time)


class TestS12NativeTimingBank(_VirtualCoordinatorTest):
    async def split_schedule(self, clock, *, resume_ms, first_audio_ms=None,
                             order="final_first", duplicate=False):
        agent, session, state, client, hooks = await self.coordinator()
        try:
            context = await self.turn(hooks, _FIRST)
            self.assertTrue(context.items, "real coordinator must assemble a turn context")
            hooks["reply_handle"][0] = _FakeSpeech()
            hooks["reply_started"].set()
            start = clock.now_ms
            events = []

            async def final():
                await asyncio.sleep(resume_ms / 1000)
                events.append(("final", clock.now_ms - start))
                await self.turn(hooks, _CORRECTION)
                if duplicate:
                    hooks["reply_started"].set()
                    await self.turn(hooks, _CORRECTION)

            async def audio():
                await asyncio.sleep(first_audio_ms / 1000)
                events.append(("first_audio", clock.now_ms - start))
                agent._on_tts_first_frame(
                    agent._expected_reply_generation_snapshot(),
                    clock.monotonic(), clock.wall(),
                )

            functions = [final]
            if first_audio_ms is not None:
                functions = [final, audio] if order == "final_first" else [audio, final]
            await asyncio.gather(*(function() for function in functions))
            await asyncio.sleep(.7)
            result = self.snapshot(agent, client, hooks)
            result["events"] = events
            result["prompt"] = str(context.items)
            result["provenance"] = "synthetic_coordinator_schedule"
            return result
        finally:
            await self.close(hooks)

    def test_resumptions_pin_baseline_and_flag_profile_equivalence(self):
        # Long gaps currently exceed the 650 ms commit-settle window. Record
        # the baseline faithfully; this is not S01/S04 correction preservation
        # or cancellation qualification.
        for delay in (300, 800, 1500, 2500):
            with self.subTest(resume_ms=delay):
                observed = []
                for profile in _PROFILES:
                    observed.append(self.run_virtual(
                        lambda clock: self.split_schedule(clock, resume_ms=delay), profile,
                    ))
                self.assertEqual(observed[0], observed[1])
                self.assertEqual(observed[0], observed[2])
                result = observed[0]
                self.assertEqual(result["events"], [("final", delay)])
                self.assertEqual(result["keys"][0], "k1")
                first_words = str(result["boundaries"][0])
                self.assertIn(_FIRST, first_words)
                if delay < 650:
                    self.assertIn(_CORRECTION, first_words)
                    self.assertEqual(result["keys"], ["k1"])
                    self.assertEqual(result["logical_turns"], 1)
                else:
                    self.assertNotIn(_CORRECTION, first_words)
                self.assertFalse(result["delivered"])
                self.assertFalse(result["first_audio"])
                self.assertEqual(result["answer_reasks"], {})
                self.assertEqual(result["interrupt_reasks"], {})

    def test_output_boundary_plus_minus_one_ms_and_both_same_tick_orders(self):
        for offset in (-1, 0, 1):
            for order in ("final_first", "audio_first"):
                with self.subTest(offset=offset, order=order):
                    results = [self.run_virtual(
                        lambda clock: self.split_schedule(
                            clock, resume_ms=300, first_audio_ms=300 + offset, order=order,
                        ), profile,
                    ) for profile in _PROFILES]
                    self.assertEqual(results[0], results[1])
                    self.assertEqual(results[0], results[2])
                    result = results[0]
                    self.assertEqual(sorted(result["events"]), sorted([
                        ("final", 300), ("first_audio", 300 + offset),
                    ]))
                    if offset == 0:
                        expected_first = "final" if order == "final_first" else "first_audio"
                        self.assertEqual(result["events"][0][0], expected_first)
                    # A fresh final after output starts resets the current
                    # generation's audio latch. A frame is not playout proof.
                    final_before_audio = offset > 0 or (offset == 0 and order == "final_first")
                    self.assertEqual(result["first_audio"], final_before_audio)
                    self.assertFalse(result["delivered"])
                    self.assertEqual(result["keys"][0], "k1")
                    self.assertIn(_FIRST, str(result["boundaries"][0]))
                    # First audio arriving before the split final exposes an
                    # existing wrong-key second commit in this reconstruction.
                    # Pin it in OFF and ON alike: the simulator flag cannot fix
                    # ownership, and this must never be reported as a passing
                    # bundle ownership control.
                    if offset == 0 and order == "audio_first":
                        self.assertEqual(result["keys"], ["k1", "k1"])
                        self.assertIn(_CORRECTION, str(result["boundaries"][1]))
                        self.assertEqual(result["boundaries"][1][1], 1)
                    else:
                        self.assertEqual(result["keys"], ["k1"])

    def test_duplicate_split_final_does_not_duplicate_commit_or_fact(self):
        results = [self.run_virtual(
            lambda clock: self.split_schedule(clock, resume_ms=300, duplicate=True), profile,
        ) for profile in _PROFILES]
        self.assertEqual(results[0], results[1])
        self.assertEqual(results[0], results[2])
        result = results[0]
        self.assertEqual(result["keys"], ["k1"])
        self.assertEqual(result["logical_turns"], 1)
        self.assertEqual(str(result["boundaries"]).count(_CORRECTION), 1)

    def test_commit_settle_threshold_plus_minus_one_ms(self):
        self.assertEqual(agent_mod.PHONE_CONTINUATION_SETTLE_SEC, .65)
        for delay in (649, 650, 651):
            with self.subTest(resume_ms=delay):
                results = [self.run_virtual(
                    lambda clock: self.split_schedule(clock, resume_ms=delay), profile,
                ) for profile in _PROFILES]
                self.assertEqual(results[0], results[1])
                self.assertEqual(results[0], results[2])
                self.assertEqual(results[0]["keys"], ["k1"])
                self.assertEqual(_CORRECTION in str(results[0]["boundaries"][0]), delay < 650)
                self.assertEqual(results[0]["objective"], _Q2)

    def test_stale_tts_generation_cannot_claim_current_audio(self):
        async def scenario(clock):
            agent, _, _, client, hooks = await self.coordinator()
            try:
                await self.turn(hooks, _FIRST)
                await agent._on_reply_expected()
                generation = agent._expected_reply_generation_snapshot()
                agent._on_tts_first_frame(generation - 1, clock.monotonic(), clock.wall())
                self.assertFalse(hooks["speech_first_audio"].is_set())
                agent._on_tts_first_frame(generation, clock.monotonic(), clock.wall())
                self.assertTrue(hooks["speech_first_audio"].is_set())
                self.assertFalse(hooks["assistant_delivery_complete"].is_set())
                await asyncio.sleep(.7)
                self.assertEqual(client.committed_keys, ["k1"])
                self.assertEqual(agent._generation_objective, _Q2)
                return self.snapshot(agent, client, hooks)
            finally:
                await self.close(hooks)
        results = [self.run_virtual(scenario, profile) for profile in _PROFILES]
        self.assertEqual(results[0], results[1])
        self.assertEqual(results[0], results[2])

    def test_watchdog_faults_have_named_baseline_outcomes_and_bounded_cleanup(self):
        class DrainFailure(_FakeSpeech):
            async def wait_for_playout(self):
                raise RuntimeError("synthetic drain failure")

        class DrainStall(_FakeSpeech):
            async def wait_for_playout(self):
                await asyncio.Event().wait()

        async def scenario(clock, fault):
            metrics = agent_mod._new_phone_call_metrics()
            agent, session, _, client, hooks = await self.coordinator(call_metrics=metrics)
            try:
                await self.turn(hooks, _FIRST)
                await agent._on_reply_expected()
                handle = {
                    "no_handle": None,
                    "empty_generation": _FakeSpeech(),
                    "non_interruptible": object(),
                    "drain_failure": DrainFailure(),
                    "drain_stall": DrainStall(),
                    "output_failure": _FakeSpeech(),
                    "stalled_tts": _FakeSpeech(),
                }[fault]
                hooks["reply_handle"][0] = handle
                hooks["reply_started"].set()
                baseline_says = len(session.say_calls)
                if fault == "output_failure":
                    session.say = MagicMock(side_effect=RuntimeError("synthetic output failure"))
                if fault == "empty_generation":
                    agent._on_generation_empty("synthetic_empty")
                await asyncio.sleep(5.1)
                categories = [call.kwargs.get("error_category")
                              for call in hooks["log"].method_calls]
                blocked = fault in {"non_interruptible", "drain_failure", "drain_stall"}
                self.assertEqual(metrics["watchdog_fired_count"], 1)
                self.assertEqual(metrics["deterministic_fallback_count"], 0 if blocked else 1)
                self.assertEqual(client.committed_keys, ["k1"])
                self.assertEqual(agent._generation_objective, _Q2)
                self.assertFalse(hooks["assistant_delivery_complete"].is_set())
                expected_category = {
                    "no_handle": "no_first_audio", "empty_generation": "generation_completed_empty",
                    "non_interruptible": "stale_handle_not_interruptible",
                    "drain_failure": "stale_handle_cancel_failed",
                    "drain_stall": "stale_handle_cancel_failed",
                    "output_failure": "fallback_failed", "stalled_tts": "no_first_audio",
                }[fault]
                self.assertIn(expected_category, categories)
                expected_says = 0 if blocked or fault == "output_failure" else 1
                self.assertEqual(len(session.say_calls) - baseline_says, expected_says)
                if expected_says:
                    self.assertTrue(session.say_calls[-1]["allow_interruptions"])
                return (self.snapshot(agent, client, hooks), metrics["watchdog_fired_count"],
                        metrics["deterministic_fallback_count"], expected_category, expected_says)
            finally:
                await self.close(hooks)
        for fault in ("no_handle", "empty_generation", "non_interruptible", "drain_failure",
                      "drain_stall", "output_failure", "stalled_tts"):
            with self.subTest(fault=fault):
                results = [self.run_virtual(lambda clock: scenario(clock, fault), profile)
                           for profile in _PROFILES]
                self.assertEqual(results[0], results[1])
                self.assertEqual(results[0], results[2])

    def test_missing_vad_end_characterizes_bounded_speech_defer_without_delivery_credit(self):
        async def scenario(clock):
            speaking = {"value": True}
            metrics = agent_mod._new_phone_call_metrics()
            agent, session, _, client, hooks = await self.coordinator(
                call_metrics=metrics, candidate_speaking=speaking,
                candidate_speech_ended=asyncio.Event(),
            )
            try:
                await self.turn(hooks, _FIRST)
                await agent._on_reply_expected()
                hooks["reply_handle"][0] = _FakeSpeech()
                hooks["reply_started"].set()
                start_says = len(session.say_calls)
                await asyncio.sleep(9.999)
                self.assertEqual(len(session.say_calls), start_says)
                await asyncio.sleep(.002)
                # Existing baseline recovers at the 4 + 6 second ceiling even
                # with the speech latch still set. This is a known limitation,
                # NOT proof of the pending no-recovery-over-speech requirement.
                self.assertTrue(speaking["value"])
                self.assertEqual(len(session.say_calls), start_says + 1)
                self.assertEqual(metrics["deterministic_fallback_count"], 1)
                self.assertFalse(hooks["assistant_delivery_complete"].is_set())
                self.assertEqual(client.committed_keys, ["k1"])
                return self.snapshot(agent, client, hooks)
            finally:
                await self.close(hooks)
        results = [self.run_virtual(scenario, profile) for profile in _PROFILES]
        self.assertEqual(results[0], results[1])
        self.assertEqual(results[0], results[2])

    def test_long_answer_and_correction_preserve_exact_words_and_single_debit(self):
        long_answer = " ".join(f"operation{index}" for index in range(350)) + "."

        async def scenario(clock):
            agent, _, _, client, hooks = await self.coordinator()
            try:
                await self.turn(hooks, long_answer)
                hooks["reply_handle"][0] = _FakeSpeech()
                hooks["reply_started"].set()
                await asyncio.sleep(.3)
                await self.turn(hooks, _CORRECTION)
                await asyncio.sleep(.7)
                self.assertEqual(client.committed_keys, ["k1"])
                text = str(client.boundaries[0]["turns"])
                self.assertIn(long_answer, text)
                self.assertIn(_CORRECTION, text)
                self.assertEqual(text.count(_CORRECTION), 1)
                self.assertEqual(agent._native_turn_seq[0], 1)
                self.assertEqual(agent._generation_objective, _Q2)
                self.assertEqual(dict(agent._answer_reask_counts), {})
                return self.snapshot(agent, client, hooks)
            finally:
                await self.close(hooks)
        results = [self.run_virtual(scenario, profile) for profile in _PROFILES]
        self.assertEqual(results[0], results[1])
        self.assertEqual(results[0], results[2])

    def test_first_frame_racing_watchdog_deadline_has_bounded_at_most_once_recovery(self):
        async def scenario(clock, offset):
            metrics = agent_mod._new_phone_call_metrics()
            agent, session, _, client, hooks = await self.coordinator(call_metrics=metrics)
            try:
                await self.turn(hooks, _FIRST)
                await agent._on_reply_expected()
                generation = agent._expected_reply_generation_snapshot()
                handle = _FakeSpeech()
                hooks["reply_handle"][0] = handle
                hooks["reply_started"].set()
                baseline_says = len(session.say_calls)
                await asyncio.sleep(4 + offset / 1000)
                agent._on_tts_first_frame(generation, clock.monotonic(), clock.wall())
                await asyncio.sleep(2)
                self.assertLessEqual(metrics["watchdog_fired_count"], 1)
                self.assertLessEqual(metrics["deterministic_fallback_count"], 1)
                self.assertEqual(len(session.say_calls) - baseline_says,
                                 metrics["deterministic_fallback_count"])
                self.assertEqual(client.committed_keys, ["k1"])
                self.assertFalse(hooks["assistant_delivery_complete"].is_set())
                if offset < 0:
                    self.assertEqual(metrics["deterministic_fallback_count"], 0)
                    self.assertEqual(handle.interrupt_calls, [])
                return (self.snapshot(agent, client, hooks),
                        metrics["deterministic_fallback_count"], handle.interrupt_calls)
            finally:
                await self.close(hooks)
        for offset in (-1, 0, 1):
            with self.subTest(offset_ms=offset):
                results = [self.run_virtual(lambda clock: scenario(clock, offset), profile)
                           for profile in _PROFILES]
                self.assertEqual(results[0], results[1])
                self.assertEqual(results[0], results[2])

    def test_fresh_quiet_releases_recovery_and_new_turn_supersedes_old_fallback(self):
        async def scenario(clock, new_turn):
            speaking = {"value": True}
            ended = asyncio.Event()
            metrics = agent_mod._new_phone_call_metrics()
            agent, session, _, client, hooks = await self.coordinator(
                call_metrics=metrics, candidate_speaking=speaking,
                candidate_speech_ended=ended,
            )
            try:
                await self.turn(hooks, _FIRST)
                await agent._on_reply_expected()
                hooks["reply_handle"][0] = _FakeSpeech()
                hooks["reply_started"].set()
                before = len(session.say_calls)
                await asyncio.sleep(4.1)
                self.assertEqual(len(session.say_calls), before)
                if new_turn:
                    await self.turn(hooks, _CORRECTION)
                    await agent._on_reply_expected()
                    agent._on_tts_first_frame(agent._expected_reply_generation_snapshot(),
                                              clock.monotonic(), clock.wall())
                speaking["value"] = False
                ended.set()
                await asyncio.sleep(.1)
                self.assertEqual(len(session.say_calls) - before, 0 if new_turn else 1)
                self.assertEqual(metrics["deterministic_fallback_count"], 0 if new_turn else 1)
                self.assertFalse(hooks["assistant_delivery_complete"].is_set())
                return (self.snapshot(agent, client, hooks), metrics["deterministic_fallback_count"])
            finally:
                await self.close(hooks)
        for new_turn in (False, True):
            with self.subTest(new_turn=new_turn):
                results = [self.run_virtual(lambda clock: scenario(clock, new_turn), profile)
                           for profile in _PROFILES]
                self.assertEqual(results[0], results[1])
                self.assertEqual(results[0], results[2])

    def test_protected_requests_do_not_spend_plan_answer_or_clarification_budget(self):
        # The phone-agent routing layer consumes these requests before the
        # screening turn assembler. This test checks ownership, not the full
        # callback/withdrawal persistence flow (covered by session tests).
        requests = ("Could you repeat that?", "Are you still there?",
                    "Which company is this?", "Please stop calling me.",
                    "Can we schedule a callback tomorrow?")

        async def scenario(clock, request):
            agent, _, _, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, request)
                await asyncio.sleep(.7)
                self.assertEqual(client.boundaries, [])
                self.assertEqual(dict(agent._answer_reask_counts), {})
                self.assertEqual(dict(agent._interrupted_reask_counts), {})
                return self.snapshot(agent, client, hooks)
            finally:
                await self.close(hooks)
        for request in requests:
            with self.subTest(request=request):
                results = [self.run_virtual(lambda clock: scenario(clock, request), profile)
                           for profile in _PROFILES]
                self.assertEqual(results[0], results[1])
                self.assertEqual(results[0], results[2])

    def test_disconnect_cleans_tasks_without_claiming_completion_or_delivery(self):
        async def scenario(clock):
            agent, _, _, client, hooks = await self.coordinator()
            try:
                await self.turn(hooks, _FIRST)
                await asyncio.sleep(.7)
                hooks["close_event"].set()
                await asyncio.wait_for(hooks["task"], timeout=10)
                self.assertNotIn("assessment.completed", client.event_types)
                self.assertNotIn("assessment.aborted", client.event_types)
                self.assertFalse(hooks["assistant_delivery_complete"].is_set())
                self.assertEqual(client.committed_keys, ["k1"])
                categories = [call.kwargs.get("error_category")
                              for call in hooks["log"].method_calls]
                self.assertIn("disconnect_nonterminal", categories)
                self.assertIn("disconnect", categories)
                return self.snapshot(agent, client, hooks)
            finally:
                await self.close(hooks)
        results = [self.run_virtual(scenario, profile) for profile in _PROFILES]
        self.assertEqual(results[0], results[1])
        self.assertEqual(results[0], results[2])


class TestS12GateFixtureBank(unittest.TestCase):
    def test_all_four_replays_keep_provenance_and_off_profile_behavior(self):
        expected = {
            "replay_9f60523d.json": "real_timing_anonymised",
            "replay_32757295.json": "real_timing_anonymised",
            "replay_7a84dc44_shape.json": "synthetic_shape",
            "replay_8b7df64a_shape.json": "synthetic_shape",
        }
        self.assertEqual({path.name for path in gr.fixture_paths()}, set(expected))
        for name, provenance in expected.items():
            with self.subTest(fixture=name):
                normalized = []
                for profile in _PROFILES:
                    with patch.dict(os.environ, profile):
                        result = gr.replay(name)
                    self.assertEqual(result.fixture.provenance, provenance)
                    self.assertEqual(result.leaked_text_in_logs(), [])
                    self.assertTrue(result.spoken)
                    self.assertIsNotNone(result.decision)
                    for line in result.spoken:
                        self.assertLessEqual(line.start_ms, line.first_audio_ms)
                        self.assertLessEqual(line.first_audio_ms, line.playout_end_ms)
                    normalized.append((
                        result.identity_reply, result.identity_verdict,
                        result.decision, result.decision_at_ms,
                        result.consumed, result.spoken, result.enqueued,
                        result.dropped_commits, result.candidate_rows(),
                    ))
                self.assertEqual(normalized[0], normalized[1])
                self.assertEqual(normalized[0], normalized[2])


if __name__ == "__main__":
    unittest.main()
