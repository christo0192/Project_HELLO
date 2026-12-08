"""M036 S02: bounded, speech-aware first-audio recovery (PHONE_WATCHDOG_SPEECH_PAUSE).

Drives the REAL native coordinator on S12's virtual clock (application time and
event-loop deadlines move together), with synthetic schedules only. Every ON
assertion is paired with the inherited OFF behaviour, and master OFF with the
child ON must equal the baseline exactly.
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
from unittest.mock import MagicMock, patch

from tests.test_m036_timing_bank import _FIRST, _Q2, _VirtualCoordinatorTest
from tests.test_phone_gate import _FakeSpeech

import agent as agent_mod
import phone_m036_bundle
import observability
import phone
import phone_recovery


#: Bundle review A (minor): every M036 child pinned OFF unless the arm says
#: otherwise, so an arm never inherits children from the ambient environment
#: (an all-children-ON run then still compares like with like).
#: M036 S13: these suites pin the fixed follow-up wording (the rollback value);
#: model-worded follow-ups are covered by tests.test_m036_followup_wording_flow.
_M036_BASE = {**{name: "off" for name in phone_m036_bundle.CHILD_NAMES},
              "PHONE_FOLLOWUP_WORDING": "fixed"}
_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", "PHONE_WATCHDOG_SPEECH_PAUSE": "off"}
_MASTER_OFF_CHILD_ON = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", "PHONE_WATCHDOG_SPEECH_PAUSE": "on"}
_CHILD_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", "PHONE_WATCHDOG_SPEECH_PAUSE": "off"}
_ON = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", "PHONE_WATCHDOG_SPEECH_PAUSE": "on"}
_DARK = (_OFF, _MASTER_OFF_CHILD_ON, _CHILD_OFF)

_VL = Path(__file__).resolve().parents[1]
_REPO = _VL.parents[1]


class _Recorder(phone_recovery.RecoveryController):
    """The real controller, remembered so a test can read its record."""

    instances: list = []

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.episodes: list = []
        _Recorder.instances.append(self)

    def fire(self, *args, **kwargs):
        episode = super().fire(*args, **kwargs)
        if episode is not None and episode not in self.episodes:
            self.episodes.append(episode)
        return episode


class _InferencePump:
    """Fresh VAD inference stamps on the shared speech-state dict (0.1 s).

    ``words`` (default: the same as ``speaking``) also stamps transcript
    activity once a second, as real speech produces finals; ``words=False``
    while speaking models background noise or a stuck latch.
    """

    def __init__(self, state, *, speaking, silence=0.0, words=None):
        self.state = state
        self.speaking = speaking
        self.silence = silence
        self.words = speaking if words is None else words
        self.task = asyncio.ensure_future(self._run())

    def stamp_words(self, tick):
        if self.words and tick % 10 == 0:
            phone_recovery.note_transcript_activity(self.state, agent_mod._monotonic())

    async def _run(self):
        tick = 0
        while True:
            event = types.SimpleNamespace(speaking=self.speaking, silence_duration=self.silence)
            phone_recovery.note_vad_event(
                self.state, "inference_done", event, agent_mod._monotonic(),
            )
            self.stamp_words(tick)
            tick += 1
            if not self.speaking:
                self.silence += 0.1
            await asyncio.sleep(0.1)

    async def stop(self):
        self.task.cancel()
        await asyncio.gather(self.task, return_exceptions=True)


class _WordsPump(_InferencePump):
    """Transcript activity only (no VAD heartbeat), once a second."""

    async def _run(self):
        while True:
            phone_recovery.note_transcript_activity(self.state, agent_mod._monotonic())
            await asyncio.sleep(1.0)


class _RecoveryCase(_VirtualCoordinatorTest):
    """Run one recovery scenario through the real coordinator."""

    def setUp(self):
        _Recorder.instances = []

    def run_profile(self, profile, body, *, speaking=None, handle="fake",
                    output_delay=0.3, prompt_sec=None):
        def scenario(clock):
            return self._scenario(clock, body, speaking, handle, output_delay, prompt_sec)
        with patch.object(phone_recovery, "RecoveryController", _Recorder):
            return self.run_virtual(scenario, profile)

    async def _scenario(self, clock, body, speaking, handle, output_delay, prompt_sec):
        metrics = agent_mod._new_phone_call_metrics()
        speaking = speaking if speaking is not None else {"value": False}
        ended = asyncio.Event()
        extra = []
        if prompt_sec is not None:
            p = patch.object(agent_mod, "CANDIDATE_SILENCE_PROMPT_SEC", prompt_sec)
            p.start()
            extra.append(p)
        agent, session, _, client, hooks = await self.coordinator(
            call_metrics=metrics, candidate_speaking=speaking, candidate_speech_ended=ended,
        )
        says: list[tuple[float, str]] = []
        original_say = session.say

        def say(text, **kwargs):
            result = original_say(text, **kwargs)
            says.append((round(clock.now_s, 4), text))
            if output_delay is not None:
                asyncio.get_running_loop().call_later(
                    output_delay, hooks["speech_first_audio"].set,
                )
            return result

        session.say = say
        ctx = types.SimpleNamespace(
            clock=clock, agent=agent, session=session, client=client, hooks=hooks,
            metrics=metrics, speaking=speaking, ended=ended, says=says, pumps=[],
        )
        try:
            await self.turn(hooks, _FIRST)
            await agent._on_reply_expected()
            ctx.armed_at = round(clock.now_s, 4)
            ctx.generation = agent._expected_reply_generation_snapshot()
            if handle == "fake":
                handle = _FakeSpeech()
            ctx.handle = handle
            hooks["reply_handle"][0] = handle
            hooks["reply_started"].set()
            ctx.before = len(session.say_calls)
            result = await body(ctx)
            ctx.live_fallback = dict(agent._endpointing_reply_snapshot).get("fallback")
            categories = sorted({
                call.kwargs.get("error_category") for call in hooks["log"].method_calls
                if call.kwargs.get("error_type") == "phone_speech_lifecycle"
            })
        finally:
            for pump in ctx.pumps:
                await pump.stop()
            await self.close(hooks)
            for p in extra:
                p.stop()
        # Read the controller record AFTER teardown: nothing may stay owned.
        controller = _Recorder.instances[-1] if _Recorder.instances else None
        return {
            "result": result,
            "says": [(at - ctx.armed_at, text) for at, text in says],
            "watchdog": metrics["watchdog_fired_count"],
            "fallbacks": metrics["deterministic_fallback_count"],
            "keys": list(client.committed_keys),
            "objective": agent._generation_objective,
            "lifecycle": categories,
            "live_fallback": ctx.live_fallback,
            "exits": list(controller.exits) if controller else None,
            "counters": dict(controller.counters) if controller else None,
            "active": controller.active is not None if controller else None,
            "enabled": controller.enabled if controller else None,
            "episodes": [
                (ep.said_mono, ep.first_output_mono) for ep in controller.episodes
            ] if controller else None,
            "in_flight": controller.turns_in_flight if controller else None,
            "tracked": hasattr(agent._on_user_turn, "__wrapped__"),
        }


_CTL_KEYS = {"exits", "counters", "active", "enabled", "episodes", "in_flight", "tracked"}


def _strip_ctl(outcome):
    """The inherited part of an outcome (the controller record removed)."""
    return {k: v for k, v in outcome.items() if k not in _CTL_KEYS}


class _Stall(_FakeSpeech):
    async def wait_for_playout(self):
        await asyncio.Event().wait()


# -- flag reader -------------------------------------------------------------

class TestFlagReader(unittest.TestCase):
    def test_master_and_child_are_both_required_and_trimmed(self):
        cases = [
            ({}, False), (_OFF, False), (_MASTER_OFF_CHILD_ON, False), (_CHILD_OFF, False),
            (_ON, True),
            ({"PHONE_M036_BUNDLE": " ON ", "PHONE_WATCHDOG_SPEECH_PAUSE": "On\n"}, True),
            ({"PHONE_M036_BUNDLE": "on", "PHONE_WATCHDOG_SPEECH_PAUSE": "true"}, False),
            ({"PHONE_M036_BUNDLE": "true", "PHONE_WATCHDOG_SPEECH_PAUSE": "on"}, False),
            ({"PHONE_M036_BUNDLE": "on", "PHONE_WATCHDOG_SPEECH_PAUSE": ""}, False),
            ({"PHONE_M036_BUNDLE": "on", "PHONE_WATCHDOG_SPEECH_PAUSE": "1"}, False),
            ({"PHONE_M036_BUNDLE": "yes", "PHONE_WATCHDOG_SPEECH_PAUSE": "yes"}, False),
        ]
        for env, expected in cases:
            with self.subTest(env=env), patch.dict(os.environ, env, clear=False):
                for name in ("PHONE_M036_BUNDLE", "PHONE_WATCHDOG_SPEECH_PAUSE"):
                    if name not in env:
                        os.environ.pop(name, None)
                self.assertIs(phone_recovery.watchdog_speech_pause_enabled(), expected)

    def test_disabled_controller_is_inert(self):
        log = MagicMock()
        ctl = phone_recovery.RecoveryController(enabled=False, clock=lambda: 0.0, log=log)
        self.assertIsNone(ctl.arm(1, rearm=False))
        self.assertIsNone(ctl.fire(None, generation=1, exchange=1, revision=1,
                                   snapshot={"fallback": "Q?"}, cause="no_first_audio"))
        self.assertFalse(ctl.blocks_silence())
        ctl.count("stale_event_rejected")
        self.assertEqual(ctl.counters, {})
        log.assert_not_called()


# -- quiet classification (pure) ---------------------------------------------

class TestAssessQuiet(unittest.TestCase):
    def test_classification(self):
        q = phone_recovery.assess_quiet
        self.assertEqual(q({"value": False}, 10.0), ("quiet", None))
        self.assertEqual(q({"value": False, "ended_mono": 9.0}, 10.0), ("quiet", 9.0))
        # Latch only, no heartbeat source on this call: the latch is believed.
        self.assertEqual(q({"value": True}, 10.0), ("speaking", None))
        fresh = {"value": True, "inference_mono": 9.9, "inference_speaking": True,
                 "inference_silence": 0.0}
        self.assertEqual(q(fresh, 10.0), ("speaking", None))
        # A lost end-of-speech, reconciled ONLY from fresh not-speaking >= 1.5 s.
        lost = dict(fresh, inference_speaking=False, inference_silence=1.5)
        self.assertEqual(q(lost, 10.0), ("quiet_inferred", 9.9 - 1.5))
        self.assertEqual(q(dict(lost, inference_silence=1.499), 10.0), ("speaking", None))
        # An unknown speaking bit never reconciles.
        self.assertEqual(q(dict(lost, inference_speaking=None), 10.0), ("speaking", None))
        # A stale heartbeat (> 2.0 s) is missing evidence, not silence.
        self.assertEqual(q(dict(lost, inference_mono=7.9), 10.0), ("missing_evidence", None))
        self.assertEqual(q(dict(lost, inference_mono=8.0), 10.0), ("quiet_inferred", 8.0 - 1.5))

    def test_no_words_classification(self):
        q = phone_recovery.assess_quiet
        noisy = {"value": True, "inference_mono": 19.9, "inference_speaking": True,
                 "inference_silence": 0.0}
        # Without a reference time the words rule is off (pure VAD verdicts).
        self.assertEqual(q(noisy, 20.0), ("speaking", None))
        # 6.0 s since the fire with no words: noise, not speech.
        self.assertEqual(q(noisy, 20.0, 14.0), ("no_words", None))
        self.assertEqual(q(noisy, 20.0, 14.001), ("speaking", None))
        # A later transcript or VAD start restarts the words window.
        self.assertEqual(q(dict(noisy, transcript_mono=15.0), 20.0, 10.0), ("speaking", None))
        self.assertEqual(q(dict(noisy, started_mono=15.0), 20.0, 10.0), ("speaking", None))
        self.assertEqual(q(dict(noisy, transcript_mono=13.9), 20.0, 10.0), ("no_words", None))
        # Latch only, no heartbeat source: words decide.
        self.assertEqual(q({"value": True}, 20.0, 14.0), ("no_words", None))
        self.assertEqual(q({"value": True, "transcript_mono": 19.0}, 20.0, 14.0),
                         ("speaking", None))
        # Stale heartbeat: missing evidence while words are recent, else no_words.
        stale = dict(noisy, inference_mono=10.0)
        self.assertEqual(q(dict(stale, transcript_mono=19.0), 20.0, 10.0),
                         ("missing_evidence", None))
        self.assertEqual(q(stale, 20.0, 10.0), ("no_words", None))
        # A fresh quiet inference still wins (lost VAD end), and a clear latch is quiet.
        lost = dict(noisy, inference_speaking=False, inference_silence=2.0)
        self.assertEqual(q(lost, 20.0, 10.0), ("quiet_inferred", 19.9 - 2.0))
        self.assertEqual(q({"value": False, "ended_mono": 3.0}, 20.0, 10.0), ("quiet", 3.0))

    def test_finals_only_stt_never_calls_a_live_talker_noise(self):
        # Bundle review B (minor, S02 x S03): Saaras v4 server segmentation can
        # deliver no final until the speaker stops. While a FRESH heartbeat
        # still hears speech, "6 s without words" is not noise.
        q = phone_recovery.assess_quiet
        talking = {"value": True, "inference_mono": 19.9, "inference_speaking": True,
                   "inference_silence": 0.0}
        self.assertEqual(q(talking, 20.0, 10.0), ("no_words", None))  # inherited
        self.assertEqual(q(talking, 20.0, 10.0, finals_only_stt=True), ("speaking", None))
        # The other verdicts are unchanged with finals-only STT.
        self.assertEqual(q(dict(talking, inference_mono=10.0), 20.0, 10.0, finals_only_stt=True),
                         ("no_words", None), "stale heartbeat: nothing proves speech")
        self.assertEqual(q({"value": True}, 20.0, 14.0, finals_only_stt=True), ("no_words", None))
        lost = dict(talking, inference_speaking=False, inference_silence=2.0)
        self.assertEqual(q(lost, 20.0, 10.0, finals_only_stt=True), ("quiet_inferred", 19.9 - 2.0))

    def test_transcript_stamp_is_content_free_and_never_raises(self):
        state = {"value": True}
        phone_recovery.note_transcript_activity(state, 5.0)
        self.assertEqual(state, {"value": True, "transcript_mono": 5.0})
        phone_recovery.note_transcript_activity(None, 6.0)  # never raises

    def test_vad_stamps_are_content_free_and_never_raise(self):
        state = {"value": False}
        phone_recovery.note_vad_event(state, "start_of_speech", object(), 1.0)
        phone_recovery.note_vad_event(
            state, "inference_done",
            types.SimpleNamespace(speaking=False, silence_duration=0.7), 2.0,
        )
        phone_recovery.note_vad_event(state, "inference_done", object(), 3.0)
        phone_recovery.note_vad_event(
            state, "inference_done", types.SimpleNamespace(speaking=1, silence_duration="x"), 4.0,
        )
        self.assertEqual(state["started_mono"], 1.0)
        self.assertEqual(state["inference_mono"], 3.0)
        self.assertIsNone(state["inference_speaking"])
        self.assertEqual(set(state), {"value", "started_mono", "inference_mono",
                                      "inference_speaking", "inference_silence"})


# -- dark equivalence --------------------------------------------------------

class TestDarkEquivalence(_RecoveryCase):
    """Every dark profile (incl. master OFF + child ON) equals the baseline."""

    def _all_dark(self, body, **kwargs):
        outcomes = [self.run_profile(profile, body, **kwargs) for profile in _DARK]
        for outcome in outcomes:
            self.assertFalse(outcome["enabled"])
            self.assertEqual(outcome["exits"], [])
            self.assertEqual(outcome["counters"], {})
        self.assertEqual(outcomes[0], outcomes[1])
        self.assertEqual(outcomes[0], outcomes[2])
        return outcomes[0]

    def test_healthy_first_audio(self):
        async def body(ctx):
            await asyncio.sleep(3.999)
            agent_mod_gen = ctx.generation
            ctx.agent._on_tts_first_frame(agent_mod_gen, ctx.clock.monotonic(), ctx.clock.wall())
            await asyncio.sleep(3)
        outcome = self._all_dark(body)
        self.assertEqual(outcome["says"], [])
        self.assertEqual(outcome["watchdog"], 0)

    def test_not_speaking_recovers_at_four_seconds(self):
        async def body(ctx):
            await asyncio.sleep(6)
        outcome = self._all_dark(body)
        self.assertEqual(len(outcome["says"]), 1)
        self.assertAlmostEqual(outcome["says"][0][0], 4.0, delta=0.001)

    def test_monologue_baseline_speaks_at_ten_seconds(self):
        async def body(ctx):
            await asyncio.sleep(12)
        outcome = self._all_dark(body, speaking={"value": True})
        # Known baseline: 4.0 s watchdog + 6.0 s defer speaks over the latch.
        self.assertEqual(len(outcome["says"]), 1)
        self.assertAlmostEqual(outcome["says"][0][0], 10.0, delta=0.002)

    def test_missing_objective_baseline_speaks_the_captured_question(self):
        async def body(ctx):
            await asyncio.sleep(3)  # after the background commit settled
            ctx.agent._endpointing_reply_snapshot.clear()
            await asyncio.sleep(3)
        outcome = self._all_dark(body)
        # The captured snapshot still wins in the baseline.
        self.assertEqual(len(outcome["says"]), 1)
        self.assertIn(_Q2, outcome["says"][0][1])

    def test_drain_stall_baseline_blocks(self):
        class Stall(_FakeSpeech):
            async def wait_for_playout(self):
                await asyncio.Event().wait()

        async def body(ctx):
            await asyncio.sleep(16)
        outcome = self._all_dark(body, handle=Stall())
        self.assertEqual(outcome["says"], [])
        self.assertIn("stale_handle_cancel_failed", outcome["lifecycle"])


# -- behaviour ---------------------------------------------------------------

class TestRecoveryOn(_RecoveryCase):
    def test_healthy_first_audio_is_untouched(self):
        async def body(ctx):
            await asyncio.sleep(3.999)
            ctx.agent._on_tts_first_frame(ctx.generation, ctx.clock.monotonic(), ctx.clock.wall())
            await asyncio.sleep(3)
        on = self.run_profile(_ON, body)
        off = self.run_profile(_OFF, body)
        self.assertEqual(_strip_ctl(on), _strip_ctl(off))
        self.assertEqual(on["exits"], [])
        self.assertEqual(on["counters"], {})

    def test_quiet_recovery_has_baseline_timing_and_one_fallback(self):
        async def body(ctx):
            await asyncio.sleep(8)
        on = self.run_profile(_ON, body)
        off = self.run_profile(_OFF, body)
        self.assertEqual(len(on["says"]), 1)
        # Request/start timing identical to the baseline within 1 ms.
        self.assertLessEqual(abs(on["says"][0][0] - off["says"][0][0]), 0.001)
        # Spoken from the live authorized snapshot (the settled commit's own
        # acknowledgement variant), still the current question.
        self.assertEqual(on["says"][0][1], " ".join(on["live_fallback"].split()))
        self.assertIn(_Q2, on["says"][0][1])
        self.assertIn(_Q2, off["says"][0][1])
        self.assertEqual(on["fallbacks"], 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertEqual(on["counters"].get("success"), 1)
        self.assertEqual(on["counters"].get("eligible"), 1)
        self.assertFalse(on["active"])
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["objective"], _Q2)

    def test_quiet_grace_after_recent_speech_end(self):
        async def body(ctx):
            # The candidate stopped 0.5 s before the watchdog fires.
            await asyncio.sleep(3.5)
            ctx.speaking["ended_mono"] = agent_mod._monotonic()
            await asyncio.sleep(6)
        on = self.run_profile(_ON, body)
        self.assertEqual(len(on["says"]), 1)
        # Fired at 4.0, waits for 1.5 s of quiet after the 3.5 s end -> 5.0.
        self.assertAlmostEqual(on["says"][0][0], 5.0, delta=0.26)
        self.assertGreaterEqual(on["says"][0][0], 5.0)

    def test_prolonged_speech_never_spoken_over_then_one_fallback(self):
        async def body(ctx):
            pump = _InferencePump(ctx.speaking, speaking=True)
            ctx.pumps.append(pump)
            await asyncio.sleep(14)  # 10 s+ of continuous speech past the watchdog
            self.assertEqual(ctx.says, [])
            await pump.stop()
            ctx.pumps.remove(pump)
            ctx.speaking["value"] = False
            ctx.speaking["ended_mono"] = agent_mod._monotonic()
            ctx.ended.set()
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=False))
            stop_at = ctx.clock.now_s - ctx.armed_at
            await asyncio.sleep(8)
            return stop_at
        on = self.run_profile(_ON, body, speaking={"value": True})
        self.assertEqual(len(on["says"]), 1)
        gap = on["says"][0][0] - on["result"]
        # Fresh speech after the fire: hold the full 4.0 s budget (literal, so a
        # changed constant cannot pass), never longer.
        self.assertGreaterEqual(gap, 4.0 - phone_recovery.POLL_SEC)
        self.assertLessEqual(gap, 4.0 + 0.26)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertEqual(on["counters"].get("deferred_speaking"), 1)

    def test_stale_latch_with_real_monologue_never_speaks(self):
        async def body(ctx):
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=True))
            await asyncio.sleep(30)
            return _Recorder.instances[-1].active is not None if _Recorder.instances else None
        on = self.run_profile(_ON, body, speaking={"value": True})
        off = self.run_profile(_OFF, body, speaking={"value": True})
        self.assertEqual(on["says"], [])
        self.assertEqual(len(off["says"]), 1)  # the baseline spoke over it at 10 s
        self.assertTrue(on["result"])  # still owned, bounded by SPEECH_WAIT_CAP_SEC
        self.assertEqual(on["exits"], ["cancelled"])

    def test_speech_wait_cap_releases_the_one_fallback(self):
        async def body(ctx):
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=True))
            await asyncio.sleep(4 + phone_recovery.SPEECH_WAIT_CAP_SEC + 2)
        on = self.run_profile(_ON, body, speaking={"value": True})
        # Never silent with the ladder held: one interruptible fallback at the cap.
        self.assertEqual(len(on["says"]), 1)
        self.assertAlmostEqual(on["says"][0][0], 4 + phone_recovery.SPEECH_WAIT_CAP_SEC,
                               delta=phone_recovery.POLL_SEC + 0.01)
        self.assertEqual(on["counters"].get("forced_speech_cap"), 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertFalse(on["active"])

    def test_noise_without_words_speaks_once_within_ten_seconds(self):
        async def body(ctx):
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=True, words=False))
            await asyncio.sleep(16)
        on = self.run_profile(_ON, body, speaking={"value": True})
        off = self.run_profile(_OFF, body, speaking={"value": True})
        self.assertEqual(len(on["says"]), 1)
        # fire 4.0 + 6.0 s without words: never later than the baseline re-ask.
        self.assertAlmostEqual(on["says"][0][0], 4 + phone_recovery.NO_WORDS_SEC,
                               delta=phone_recovery.POLL_SEC + 0.01)
        self.assertLessEqual(on["says"][0][0], off["says"][0][0] + phone_recovery.POLL_SEC)
        self.assertEqual(on["counters"].get("no_words_speech"), 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertFalse(on["active"])

    def test_stuck_latch_without_heartbeat_or_words_speaks_once(self):
        async def body(ctx):
            await asyncio.sleep(16)
        on = self.run_profile(_ON, body, speaking={"value": True})
        self.assertEqual(len(on["says"]), 1)
        self.assertLessEqual(on["says"][0][0], 10.0 + phone_recovery.POLL_SEC + 0.01)
        self.assertEqual(on["exits"], ["fallback_spoken"])

    def test_real_speech_with_words_is_held_past_the_no_words_window(self):
        async def body(ctx):
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=True))
            await asyncio.sleep(4 + phone_recovery.NO_WORDS_SEC + 8)
            return _Recorder.instances[-1].active is not None
        on = self.run_profile(_ON, body, speaking={"value": True})
        self.assertEqual(on["says"], [])
        self.assertTrue(on["result"])
        self.assertNotIn("no_words_speech", on["counters"])

    def test_lost_vad_end_reconciled_from_fresh_quiet_inference(self):
        async def body(ctx):
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=False, silence=0.0))
            await asyncio.sleep(8)
        on = self.run_profile(_ON, body, speaking={"value": True})
        self.assertEqual(len(on["says"]), 1)
        self.assertEqual(on["counters"].get("inferred_boundary"), 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertTrue(on["result"] is None)

    def test_short_quiet_inference_does_not_reconcile(self):
        class Pump(_InferencePump):
            async def _run(self):
                while True:
                    phone_recovery.note_vad_event(
                        self.state, "inference_done",
                        types.SimpleNamespace(speaking=False, silence_duration=1.4),
                        agent_mod._monotonic(),
                    )
                    phone_recovery.note_transcript_activity(self.state, agent_mod._monotonic())
                    await asyncio.sleep(0.1)

        async def body(ctx):
            ctx.pumps.append(Pump(ctx.speaking, speaking=False))
            await asyncio.sleep(12)
            return _Recorder.instances[-1].active is not None
        on = self.run_profile(_ON, body, speaking={"value": True})
        self.assertEqual(on["says"], [])
        self.assertTrue(on["result"])  # still owned while unresolved
        self.assertEqual(on["exits"], ["cancelled"])  # teardown retired it

    def test_stopped_inference_is_missing_evidence_with_bounded_exit(self):
        async def body(ctx):
            phone_recovery.note_vad_event(
                ctx.speaking, "inference_done",
                types.SimpleNamespace(speaking=True, silence_duration=0.0),
                agent_mod._monotonic(),
            )
            await asyncio.sleep(4 + 2 + phone_recovery.MISSING_EVIDENCE_EXIT_SEC + 0.5)
        on = self.run_profile(_ON, body, speaking={"value": True})
        # Detected at the fire (4.0); no words either, so the one fallback goes
        # out at fire + 6.0, inside the 10 s bound, instead of a silent exit.
        self.assertEqual(len(on["says"]), 1)
        self.assertAlmostEqual(on["says"][0][0], 4 + 6.0, delta=phone_recovery.POLL_SEC + 0.01)
        self.assertEqual(on["counters"].get("no_words_speech"), 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertEqual(on["counters"].get("missing_observation"), 1)
        self.assertFalse(on["active"])

    def test_missing_evidence_with_words_releases_within_ten_seconds(self):
        async def body(ctx):
            phone_recovery.note_vad_event(
                ctx.speaking, "inference_done",
                types.SimpleNamespace(speaking=True, silence_duration=0.0),
                agent_mod._monotonic(),
            )
            ctx.pumps.append(_WordsPump(ctx.speaking, speaking=True))
            await asyncio.sleep(4 + phone_recovery.MISSING_EVIDENCE_EXIT_SEC + 2)
        on = self.run_profile(_ON, body, speaking={"value": True})
        self.assertEqual(len(on["says"]), 1)
        self.assertLessEqual(on["says"][0][0], 4 + phone_recovery.MISSING_EVIDENCE_EXIT_SEC
                             + phone_recovery.POLL_SEC + 0.01)
        self.assertEqual(on["counters"].get("forced_missing_evidence"), 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])

    def test_missing_evidence_that_resumes_recovers(self):
        async def body(ctx):
            phone_recovery.note_vad_event(
                ctx.speaking, "inference_done",
                types.SimpleNamespace(speaking=True, silence_duration=0.0),
                agent_mod._monotonic(),
            )
            await asyncio.sleep(7)
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=False))
            await asyncio.sleep(5)
        on = self.run_profile(_ON, body, speaking={"value": True})
        self.assertEqual(len(on["says"]), 1)
        self.assertGreater(on["says"][0][0], 7 + phone_recovery.QUIET_GRACE_SEC - 0.01)
        self.assertEqual(on["exits"], ["fallback_spoken"])

    def test_interrupt_refusal_is_named(self):
        async def body(ctx):
            await asyncio.sleep(8)
        on = self.run_profile(_ON, body, handle=object())
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["interrupt_refused"])

    def test_drain_failure_is_named(self):
        class Fails(_FakeSpeech):
            async def wait_for_playout(self):
                raise RuntimeError("synthetic")

        async def body(ctx):
            await asyncio.sleep(8)
        on = self.run_profile(_ON, body, handle=Fails())
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["drain_failed"])

    def test_drain_timeout_then_sdk_completion_speaks_after_completion(self):
        class Slow(_FakeSpeech):
            async def wait_for_playout(self):
                await asyncio.sleep(2.5)

        async def body(ctx):
            await asyncio.sleep(10)
        handle = Slow()
        on = self.run_profile(_ON, body, handle=handle)
        self.assertEqual(handle.interrupt_calls, [True])
        self.assertEqual(len(on["says"]), 1)
        # Never before the exact handle completed (fire 4.0 + 2.5 drain).
        self.assertGreaterEqual(on["says"][0][0], 6.5)
        self.assertLessEqual(on["says"][0][0], 6.5 + phone_recovery.POLL_SEC + 0.01)
        self.assertEqual(on["counters"].get("drain_timeout"), 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])

    def test_drain_never_completes_exits_at_ten_seconds_after_quiet(self):
        class Stall(_FakeSpeech):
            async def wait_for_playout(self):
                await asyncio.Event().wait()

        async def body(ctx):
            await asyncio.sleep(4 + phone_recovery.DRAIN_WAIT_SEC + phone_recovery.HARD_EXIT_SEC + 1)
            return ctx.clock.now_s
        on = self.run_profile(_ON, body, handle=Stall())
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["drain_unconfirmed"])
        self.assertEqual(on["counters"].get("exit_10s"), 1)
        self.assertFalse(on["active"])

    def test_inferred_quiet_with_a_stalled_drain_still_hits_the_hard_exit(self):
        class Stall(_FakeSpeech):
            async def wait_for_playout(self):
                await asyncio.Event().wait()

        async def body(ctx):
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=False))
            await asyncio.sleep(4 + phone_recovery.DRAIN_WAIT_SEC + phone_recovery.HARD_EXIT_SEC + 1)
        on = self.run_profile(_ON, body, speaking={"value": True}, handle=Stall())
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["drain_unconfirmed"])

    def test_failed_tts_gets_one_attempt_and_a_named_exit(self):
        async def body(ctx):
            calls = []

            def boom(text, **kwargs):
                calls.append(text)
                raise RuntimeError("429")
            ctx.session.say = boom
            await asyncio.sleep(20)
            return len(calls)
        on = self.run_profile(_ON, body)
        self.assertEqual(on["result"], 1)
        self.assertEqual(on["exits"], ["fallback_failed"])
        self.assertIn("fallback_failed", on["lifecycle"])

    def test_fallback_without_output_is_cut_and_named_once(self):
        async def body(ctx):
            await asyncio.sleep(4 + phone_recovery.HARD_EXIT_SEC + 2)
            return ctx.session.say_calls[-1]["text"] if ctx.session.say_calls else None
        on = self.run_profile(_ON, body, output_delay=None)
        self.assertEqual(len(on["says"]), 1)
        self.assertEqual(on["exits"], ["fallback_no_output"])
        self.assertEqual(on["counters"].get("fallback_output_late"), 1)

    def test_slow_output_within_ten_seconds_is_kept_and_counted(self):
        async def body(ctx):
            await asyncio.sleep(12)
        on = self.run_profile(_ON, body, output_delay=3.5)
        self.assertEqual(len(on["says"]), 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertEqual(on["counters"].get("fallback_output_late"), 1)

    def test_late_old_generation_frame_is_rejected(self):
        async def body(ctx):
            await asyncio.sleep(4.05)
            ctx.agent._on_tts_first_frame(
                ctx.generation - 1, ctx.clock.monotonic(), ctx.clock.wall(),
            )
            await asyncio.sleep(4)
        on = self.run_profile(_ON, body)
        self.assertEqual(on["counters"].get("stale_event_rejected"), 1)
        self.assertEqual(len(on["says"]), 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])

    def test_late_stale_output_is_cleared_and_cannot_vouch_for_the_fallback(self):
        async def body(ctx):
            await asyncio.sleep(4.0)
            ctx.speaking["ended_mono"] = agent_mod._monotonic()
            await asyncio.sleep(0.2)
            ctx.hooks["speech_first_audio"].set()  # the cancelled reply surfaced
            await asyncio.sleep(6)
        on = self.run_profile(_ON, body, output_delay=0.3)
        self.assertEqual(on["counters"].get("late_stale_output"), 1)
        self.assertEqual(len(on["says"]), 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        # The fallback's own output (0.3 s after say) vouched, not the stale one.
        (said, first_output), = on["episodes"]
        self.assertGreaterEqual(first_output - said, 0.3 - 0.001)

    def test_disconnect_retires_the_episode_and_every_task(self):
        async def body(ctx):
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=True))
            await asyncio.sleep(6)
            self.assertTrue(_Recorder.instances[-1].active is not None)
        # run_virtual itself fails on any leaked task.
        on = self.run_profile(_ON, body, speaking={"value": True})
        self.assertEqual(on["says"], [])
        self.assertFalse(on["active"])
        self.assertEqual(on["exits"], ["cancelled"])

    def test_new_turn_supersedes_the_waiting_episode(self):
        async def body(ctx):
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=True))
            await asyncio.sleep(6)
            await ctx.agent._on_reply_expected()
            ctx.agent._on_tts_first_frame(
                ctx.agent._expected_reply_generation_snapshot(),
                ctx.clock.monotonic(), ctx.clock.wall(),
            )
            await asyncio.sleep(10)
        on = self.run_profile(_ON, body, speaking={"value": True})
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"][0], "superseded")

    def test_rearm_keeps_ownership_and_never_adopts_a_second_fallback(self):
        async def body(ctx):
            ctl = _Recorder.instances[-1]
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=True))
            await asyncio.sleep(5)
            episode = ctl.active
            self.assertIsNotNone(episode)
            await ctx.agent._on_reply_expected(rearm_only=True)
            # Ownership moved to the new timer without a gap.
            self.assertIs(ctl.active, episode)
            self.assertTrue(ctl.blocks_silence())
            await asyncio.sleep(5)
            self.assertIs(ctl.active, episode)
            return episode.cause
        on = self.run_profile(_ON, body, speaking={"value": True})
        self.assertEqual(on["says"], [])
        self.assertEqual(on["result"], "no_first_audio")

    def test_two_pre_output_cancellations_per_exchange(self):
        async def body(ctx):
            ctl = _Recorder.instances[-1]
            ctx.pumps.append(_InferencePump(ctx.speaking, speaking=True))
            handles = [ctx.handle]
            for _ in range(2):
                await asyncio.sleep(5)
                await ctx.agent._on_reply_expected(rearm_only=True)
                fresh = _FakeSpeech()
                handles.append(fresh)
                ctx.hooks["reply_handle"][0] = fresh
            await asyncio.sleep(5)
            return [h.interrupt_calls for h in handles], dict(ctl.cancels)
        on = self.run_profile(_ON, body, speaking={"value": True})
        calls, cancels = on["result"]
        self.assertEqual(calls, [[True], [True], []])
        self.assertEqual(list(cancels.values()), [2])
        self.assertIn("cancel_cap", on["exits"])
        self.assertEqual(on["says"], [])

    def test_late_created_reply_that_plays_is_not_doubled(self):
        async def body(ctx):
            ctx.speaking["value"] = True
            await asyncio.sleep(5)
            late = _FakeSpeech()
            ctx.hooks["reply_handle"][0] = late  # speech created after the fire
            ctx.hooks["speech_first_audio"].set()  # ...and it is playing
            ctx.speaking["value"] = False
            ctx.speaking["ended_mono"] = agent_mod._monotonic()
            await asyncio.sleep(8)
            return late.interrupt_calls
        on = self.run_profile(_ON, body, handle=None)
        self.assertEqual(on["result"], [])
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["first_audio"])

    def test_late_created_silent_reply_is_cancelled_before_the_fallback(self):
        async def body(ctx):
            ctx.speaking["value"] = True
            await asyncio.sleep(5)
            late = _FakeSpeech()
            ctx.hooks["reply_handle"][0] = late
            ctx.speaking["value"] = False
            ctx.speaking["ended_mono"] = agent_mod._monotonic()
            await asyncio.sleep(8)
            return late.interrupt_calls
        on = self.run_profile(_ON, body, handle=None)
        self.assertEqual(on["result"], [True])
        self.assertEqual(len(on["says"]), 1)
        self.assertEqual(on["exits"], ["fallback_spoken"])

    def test_rearm_during_a_pending_drain_keeps_observing_it(self):
        class Slow(_FakeSpeech):
            async def wait_for_playout(self):
                await asyncio.sleep(3)

        async def body(ctx):
            await asyncio.sleep(4.5)  # fired at 4.0, drain pending
            await ctx.agent._on_reply_expected(rearm_only=True)
            await asyncio.sleep(10)
            return ctx.handle.interrupt_calls
        on = self.run_profile(_ON, body, handle=Slow())
        self.assertEqual(on["result"], [True])  # the exact handle, once
        self.assertEqual(len(on["says"]), 1)
        self.assertGreaterEqual(on["says"][0][0], 8.5)  # after the rearmed 4.0 s
        self.assertEqual(on["exits"], ["fallback_spoken"])

    def test_missing_objective_is_an_explicit_failure(self):
        async def body(ctx):
            await asyncio.sleep(3)  # after the background commit settled
            ctx.agent._endpointing_reply_snapshot.clear()
            await asyncio.sleep(5)
        on = self.run_profile(_ON, body)
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["missing_objective"])
        self.assertEqual(on["fallbacks"], 0)

    def test_fallback_uses_the_currently_authorized_action(self):
        live = "What is your current notice period, in weeks?"

        async def body(ctx):
            await asyncio.sleep(3)
            ctx.agent._endpointing_reply_snapshot.update(
                fallback=live, fallback_without_prefix=live, objective=live,
            )
            await asyncio.sleep(6)
        on = self.run_profile(_ON, body)
        off = self.run_profile(_OFF, body)
        self.assertEqual(on["says"][0][1], live)
        self.assertNotEqual(off["says"][0][1], live)  # baseline: captured snapshot

    def test_wedged_fallback_playout_never_holds_the_silence_ladder(self):
        async def body(ctx):
            inner = ctx.session.say

            def wedged(text, **kwargs):
                inner(text, **kwargs)
                return _Stall()
            ctx.session.say = wedged
            ctx.hooks["agent_listening"].set()
            await asyncio.sleep(40)
            return [t for _, t in ctx.says]
        on = self.run_profile(_ON, body, prompt_sec=5.0)
        off = self.run_profile(_OFF, body, prompt_sec=5.0)
        self.assertIn(phone.PHONE_SILENCE_PROMPT_TEXT, off["result"])
        # The episode ended at the fallback's first output; the ladder runs.
        self.assertIn(phone.PHONE_SILENCE_PROMPT_TEXT, on["result"])
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertEqual(on["fallbacks"], 1)

    def test_playout_error_after_output_is_not_a_fallback_failure(self):
        class LateError(_FakeSpeech):
            async def wait_for_playout(self):
                await asyncio.sleep(1.0)
                raise RuntimeError("socket closed")

        async def body(ctx):
            inner = ctx.session.say

            def failing(text, **kwargs):
                inner(text, **kwargs)
                return LateError()
            ctx.session.say = failing
            await asyncio.sleep(8)
        on = self.run_profile(_ON, body)
        self.assertEqual(on["exits"], ["fallback_spoken"])
        self.assertNotIn("fallback_error", on["counters"])
        self.assertIn("fallback_failed", on["lifecycle"])  # inherited log unchanged

    def _turn_in_flight(self, *, refill_at, hook_sec, arm_after):
        """Fire while speaking; speech ends at 5.0; the candidate's turn hook
        runs from 7.0 for ``hook_sec`` (clears the live snapshot, refills it
        with the NEXT question at 7.0 + ``refill_at``); the SDK arms the next
        generation right after the hook when ``arm_after``."""
        nxt = "ADV NEXT QUESTION?"

        async def body(ctx):
            ctl = _Recorder.instances[-1]
            pump = _InferencePump(ctx.speaking, speaking=True)
            await asyncio.sleep(5.0)
            await pump.stop()
            ctx.speaking["value"] = False
            ctx.speaking["ended_mono"] = agent_mod._monotonic()
            ctx.ended.set()
            await asyncio.sleep(2.0)
            snap = ctx.agent._endpointing_reply_snapshot

            async def hook():
                snap.clear()
                await asyncio.sleep(refill_at)
                snap.update(fallback=nxt, fallback_without_prefix=nxt, objective=nxt,
                            phase="screening")
                await asyncio.sleep(hook_sec - refill_at)
            await ctl.track_turn(hook)()
            held = [t for _, t in ctx.says]
            if arm_after:
                await ctx.agent._on_reply_expected()
                ctx.agent._on_tts_first_frame(
                    ctx.agent._expected_reply_generation_snapshot(),
                    ctx.clock.monotonic(), ctx.clock.wall(),
                )
            await asyncio.sleep(4)
            return held
        return self.run_profile(_ON, body, speaking={"value": True})

    def test_turn_in_flight_never_speaks_the_next_question_under_the_old_generation(self):
        on = self._turn_in_flight(refill_at=1.0, hook_sec=2.5, arm_after=True)
        self.assertEqual(on["result"], [])
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["superseded"])
        self.assertEqual(on["counters"].get("turn_hold"), 1)
        self.assertEqual(on["fallbacks"], 0)

    def test_turn_in_flight_with_a_cleared_snapshot_is_not_missing_objective(self):
        on = self._turn_in_flight(refill_at=2.4, hook_sec=2.5, arm_after=True)
        self.assertEqual(on["says"], [])
        self.assertEqual(on["exits"], ["superseded"])
        self.assertNotIn("missing_objective", on["counters"])

    def test_turn_that_arms_nothing_releases_the_hold_and_recovers_once(self):
        on = self._turn_in_flight(refill_at=1.0, hook_sec=2.5, arm_after=False)
        self.assertEqual(on["result"], [])
        self.assertEqual(len(on["says"]), 1)
        self.assertGreaterEqual(on["says"][0][0], 9.5)
        self.assertLessEqual(on["says"][0][0], 9.5 + phone_recovery.POLL_SEC + 0.01)
        self.assertEqual(on["says"][0][1], "ADV NEXT QUESTION?")
        self.assertEqual(on["exits"], ["fallback_spoken"])

    def test_turn_hold_is_bounded_by_a_named_exit(self):
        on = self._turn_in_flight(refill_at=1.0, hook_sec=phone_recovery.HARD_EXIT_SEC + 2,
                                  arm_after=False)
        self.assertEqual(on["result"], [])
        self.assertEqual(on["exits"][0], "turn_unresolved")
        self.assertEqual(on["in_flight"], 0)

    def test_real_turn_hook_is_tracked_only_when_on(self):
        async def body(ctx):
            await asyncio.sleep(1)
        on = self.run_profile(_ON, body)
        self.assertTrue(on["tracked"])
        self.assertEqual(on["in_flight"], 0)  # the real hook ran through it and left
        for profile in _DARK:
            self.assertFalse(self.run_profile(profile, body)["tracked"])

    def test_silence_ladder_defers_to_the_recovery_owner(self):
        class Stall(_FakeSpeech):
            async def wait_for_playout(self):
                await asyncio.Event().wait()

        async def body(ctx):
            ctx.hooks["agent_listening"].set()
            await asyncio.sleep(4 + phone_recovery.HARD_EXIT_SEC - 1)
            mid = [t for _, t in ctx.says]
            await asyncio.sleep(12)
            return mid, [t for _, t in ctx.says]
        on = self.run_profile(_ON, body, handle=Stall(), prompt_sec=5.0)
        mid, end = on["result"]
        self.assertNotIn(phone.PHONE_SILENCE_PROMPT_TEXT, mid)
        self.assertGreaterEqual(on["counters"].get("silence_deferred", 0), 1)
        # After the named exit the ordinary ladder owns inactivity again.
        self.assertEqual(on["exits"], ["drain_unconfirmed"])
        self.assertIn(phone.PHONE_SILENCE_PROMPT_TEXT, end)

    def test_a_silent_exit_hands_inactivity_back_within_the_quiet_grace(self):
        # Bundle reviews A/B (minor): after a SILENT named exit the ladder must
        # not restart a full 10 s window on top of the episode's own bound.
        class Stall(_FakeSpeech):
            async def wait_for_playout(self):
                await asyncio.Event().wait()

        async def body(ctx):
            ctx.hooks["agent_listening"].set()
            await asyncio.sleep(40)
            return [(at, t) for at, t in ctx.says]
        on = self.run_profile(_ON, body, handle=Stall())
        self.assertEqual(on["exits"], ["drain_unconfirmed"])
        prompts = [at for at, text in on["says"] if text == phone.PHONE_SILENCE_PROMPT_TEXT]
        self.assertTrue(prompts, on["says"])
        # Fired at the 4 s first-audio deadline, bounded by HARD_EXIT_SEC; then
        # at most one quiet-grace poll and one quiet-grace window (+ slack),
        # never a further full CANDIDATE_SILENCE_PROMPT_SEC.
        bound = (agent_mod.PHONE_SPEECH_FIRST_AUDIO_TIMEOUT_SEC + phone_recovery.HARD_EXIT_SEC
                 + 2 * phone_recovery.QUIET_GRACE_SEC + 1.0)
        self.assertLess(prompts[0], bound)
        self.assertLess(bound, agent_mod.PHONE_SPEECH_FIRST_AUDIO_TIMEOUT_SEC
                        + phone_recovery.HARD_EXIT_SEC + agent_mod.CANDIDATE_SILENCE_PROMPT_SEC)


# -- logger allowlist --------------------------------------------------------

class TestNamedExits(unittest.TestCase):
    def test_every_exit_used_in_the_module_is_listed(self):
        source = (_VL / "phone_recovery.py").read_text(encoding="utf-8")
        used = set(re.findall(r'_finish\(\s*\w+,\s*"([a-z_]+)"', source))
        used |= set(re.findall(r'"fallback_spoken" if active\.fallback_said else "([a-z_]+)"', source))
        self.assertTrue(used)
        self.assertLessEqual(used, phone_recovery.EXITS)
        ctl = phone_recovery.RecoveryController(enabled=True, clock=lambda: 0.0, log=MagicMock())
        token = ctl.arm(1, rearm=False)
        ep = ctl.fire(token, generation=1, exchange=1, revision=1, snapshot={}, cause="x")
        ctl.fail(ep, "not_a_listed_exit")
        self.assertEqual(ctl.exits, ["unlisted"])


class TestTrackTurn(unittest.IsolatedAsyncioTestCase):
    async def test_disabled_returns_the_hook_itself(self):
        async def hook():
            return 1
        ctl = phone_recovery.RecoveryController(enabled=False, clock=lambda: 0.0, log=MagicMock())
        self.assertIs(ctl.track_turn(hook), hook)

    async def test_counts_while_running_and_always_releases(self):
        ctl = phone_recovery.RecoveryController(enabled=True, clock=lambda: 0.0, log=MagicMock())
        seen = []

        async def hook(text, message, ctx=None):
            seen.append(ctl.turns_in_flight)
            if text == "boom":
                raise RuntimeError("stop")
            return text

        tracked = ctl.track_turn(hook)
        self.assertEqual(await tracked("a", None), "a")
        with self.assertRaises(RuntimeError):
            await tracked("boom", None, ctx=1)
        self.assertEqual(seen, [1, 1])
        self.assertEqual(ctl.turns_in_flight, 0)


class TestLoggerAllowlist(unittest.IsolatedAsyncioTestCase):
    async def test_every_emitted_field_survives_the_allowlist(self):
        lines: list[str] = []
        logger = observability.StructuredLogger("agent", writer=lines.append)
        sent: list[dict] = []

        def log(level, **fields):
            sent.append(fields)
            getattr(logger, level)("unknown_event", **fields)
        clock = [100.0]
        ctl = phone_recovery.RecoveryController(enabled=True, clock=lambda: clock[0], log=log)
        token = ctl.arm(1, rearm=False)
        ep = ctl.fire(token, generation=1, exchange=1, revision=1,
                      snapshot={"fallback": "Q?", "phase": "screening"}, cause="no_first_audio")
        ctl.blocks_silence()
        ctl._forced_release(ep, "speech_cap", 101.0)
        first = asyncio.Event()
        first.set()
        ep.quiet_anchor = 99.0
        await ctl.after_say(ep, _FakeSpeech(), first)
        ep2 = ctl.fire(ctl.arm(2, rearm=False), generation=2, exchange=2, revision=1,
                       snapshot={"fallback": "Q?", "phase": "screening"}, cause="no_handle")
        ctl.fail(ep2, "turn_unresolved")
        self.assertTrue(sent)
        self.assertEqual(len(lines), len(sent))
        for fields, line in zip(sent, lines):
            payload = json.loads(line)
            meta = {k: v for k, v in payload.items() if k in fields}
            self.assertEqual(set(meta), set(fields), fields)
            for key, value in fields.items():
                self.assertEqual(payload[key], value)
                if isinstance(value, str):
                    self.assertRegex(value, r"^[a-z0-9_]{1,64}$")
        self.assertNotIn("Q?", "".join(lines))


# -- wiring and packaging pins -----------------------------------------------

class TestWiring(unittest.TestCase):
    def test_env_contract_and_manifests(self):
        schema = json.loads((_REPO / "config" / "environment.schema.json").read_text(encoding="utf-8"))
        voice = schema["components"]["voice-livekit"]["variables"]
        self.assertEqual(voice["PHONE_WATCHDOG_SPEECH_PAUSE"],
                         {"requiredInProduction": False, "secret": False})
        for name, component in schema["components"].items():
            if name != "voice-livekit":
                self.assertNotIn("PHONE_WATCHDOG_SPEECH_PAUSE", component.get("variables", {}))
        example = (_VL / ".env.example").read_text(encoding="utf-8").splitlines()
        self.assertIn("PHONE_WATCHDOG_SPEECH_PAUSE=off", example)
        phone_toml = (_VL / "fly.phone.toml").read_text(encoding="utf-8")
        self.assertEqual(
            re.findall(r'^\s*PHONE_WATCHDOG_SPEECH_PAUSE\s*=\s*"([^"]*)"', phone_toml, re.M),
            ["off"],
        )
        self.assertNotIn("PHONE_WATCHDOG_SPEECH_PAUSE", (_VL / "fly.toml").read_text(encoding="utf-8"))

    def test_module_packaging_and_literal_reads(self):
        dockerfile = (_VL / "Dockerfile").read_text(encoding="utf-8")
        copy = [line for line in dockerfile.splitlines() if line.startswith("COPY agent.py")]
        self.assertEqual(len(copy), 1)
        self.assertIn(" phone_recovery.py ", copy[0])
        quality = (_REPO / ".github" / "workflows" / "quality.yml").read_text(encoding="utf-8")
        self.assertIn("app/voice-livekit/phone_recovery.py", quality)
        source = (_VL / "phone_recovery.py").read_text(encoding="utf-8")
        self.assertEqual(
            set(re.findall(r'os\.getenv\("([A-Z0-9_]+)"\)', source)),
            {"PHONE_WATCHDOG_SPEECH_PAUSE"},
        )
        self.assertIn("master_on = phone_m036_bundle.master_on()", source)  # M036 S11: the one master reader
        self.assertNotIn("import agent", source)
        self.assertNotIn("livekit", source.split('"""', 2)[2])

    @staticmethod
    def _agent_function(name):
        tree = ast.parse((_VL / "agent.py").read_text(encoding="utf-8"))
        found = [node for node in ast.walk(tree)
                 if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name]
        assert len(found) == 1, name
        return found[0]

    @staticmethod
    def _is_call(stmt, attr):
        return (
            isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call)
            and isinstance(stmt.value.func, ast.Attribute)
            and stmt.value.func.attr == attr
            and isinstance(stmt.value.func.value, ast.Name)
            and stmt.value.func.value.id == "phone_recovery"
        )

    def test_vad_hook_stamps_every_event_before_any_return(self):
        fn = self._agent_function("_on_phone_vad_event")
        body = [stmt for stmt in fn.body if not (
            isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant))]
        index = next(i for i, stmt in enumerate(body) if self._is_call(stmt, "note_vad_event"))
        # Unconditional, before the first branch that can return.
        self.assertTrue(all(isinstance(stmt, ast.Assign) for stmt in body[:index]))
        args = [ast.unparse(arg) for arg in body[index].value.args]
        self.assertEqual(args, ["candidate_speaking", "event_type", "event", "_monotonic()"])

    def test_transcript_hook_stamps_words_for_every_non_empty_transcript(self):
        fn = self._agent_function("_on_phone_transcript_activity")
        # The non-empty-transcript guard is the first top-level `if` on
        # `.strip()`. Anything before it (M036 S03's final diagnostics) must be
        # a plain `if` that cannot return, so the guard is always reached.
        index = next(i for i, stmt in enumerate(fn.body)
                     if isinstance(stmt, ast.If) and "strip" in ast.unparse(stmt.test)
                     and not ast.unparse(stmt.test).startswith("stt_final_diagnostics"))
        for before in fn.body[:index]:
            self.assertIsInstance(before, ast.If)
            self.assertFalse(before.orelse)
            self.assertFalse(any(isinstance(node, (ast.Return, ast.Raise))
                                 for node in ast.walk(before)))
        guard = fn.body[index]
        self.assertEqual(ast.unparse(guard.test),
                         "str(getattr(event, 'transcript', '') or '').strip()")
        self.assertTrue(self._is_call(guard.body[0], "note_transcript_activity"))
        self.assertEqual([ast.unparse(a) for a in guard.body[0].value.args],
                         ["candidate_speaking", "_monotonic()"])

    def test_turn_hook_is_installed_through_the_tracker(self):
        source = (_VL / "agent.py").read_text(encoding="utf-8")
        self.assertIn(
            # S27 conflict hold: with auto question parts on, the hook releases a held
            # answer first and then runs the same native turn; off = on_native_turn.
            'setattr(agent, "_on_user_turn", m036_recovery.track_turn(  # M036 S02\n'
            '        _s27_turn_with_hold_release if auto_question_parts else on_native_turn))',
            source,
        )
        self.assertEqual(source.count('setattr(agent, "_on_user_turn"'), 1)

    def test_browser_and_r1_never_import_the_recovery_module(self):
        for path in _VL.glob("r1_*.py"):
            self.assertNotIn("phone_recovery", path.read_text(encoding="utf-8"), path.name)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
