"""Phone STT wiring over the real factory and session with existing offline fakes."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import types
import unittest
from unittest.mock import MagicMock, patch

from tests import test_phone_gate as fixtures
import agent as agent_mod
import phone
import phone_stt

ROOT = Path(__file__).resolve().parents[3]
VOICE = ROOT / "app" / "voice-livekit"


class TestFactory(unittest.TestCase):
    def construct(self, *, master="off", child="off", phone_mode=True):
        captured = []

        def stt(**kwargs):
            captured.append(kwargs)
            return types.SimpleNamespace(kwargs=kwargs)

        with patch.dict(os.environ, {"PHONE_M036_BUNDLE": master, "PHONE_SAARAS_V4": child,
                         "SARVAM_STT_MODEL": "legacy-override", "SARVAM_LANGUAGE": "hi-IN",
                         "PHONE_SARVAM_NEGATIVE_SPEECH_THRESHOLD": "0.55",
                         "PHONE_SARVAM_NEGATIVE_FRAMES_COUNT": "22",
                         "PHONE_SARVAM_NEGATIVE_FRAMES_WINDOW": "28"}), \
             patch.object(agent_mod.sarvam, "STT", side_effect=stt), \
             patch.object(agent_mod, "AgentSession", fixtures._FakePhoneSession), \
             patch.object(agent_mod, "_build_phone_vad", return_value=None), \
             patch.object(agent_mod, "_build_phone_interviewer_llm", return_value=object()):
            agent_mod._build_provider_session(phone_mode=phone_mode)
        return captured

    def test_off_master_off_and_malformed_flags_preserve_legacy_kwargs(self):
        baseline = self.construct()
        self.assertEqual(baseline, [{"model": "legacy-override", "language": "hi-IN",
                         "negative_speech_threshold": 0.55, "negative_frames_count": 22,
                         "negative_frames_window": 28}])
        for master, child in (("off", "on"), ("false", "on"), ("bad", "on"),
                              ("on", "off"), ("on", "false"), ("on", "bad")):
            with self.subTest(master=master, child=child):
                self.assertEqual(self.construct(master=master, child=child), baseline)

    def test_browser_never_enters_phone_factory_even_when_all_on(self):
        with patch.object(phone_stt, "build_phone_stt", side_effect=AssertionError("phone leak")):
            for master, child in (("off", "off"), ("off", "on"), ("on", "on")):
                self.assertEqual(self.construct(master=master, child=child, phone_mode=False),
                                 [{"model": "legacy-override", "language": "hi-IN"}])

    def test_enabled_model_selection_is_one_phone_factory_call(self):
        with patch.object(phone_stt, "build_phone_stt", return_value=object()) as factory:
            self.assertEqual(self.construct(master=" ON ", child=" on "), [])
        factory.assert_called_once()
        self.assertTrue(factory.call_args.kwargs["enabled"])
        self.assertEqual(factory.call_args.kwargs["language"], "hi-IN")
        self.assertEqual(factory.call_args.kwargs["options"], {
            "negative_speech_threshold": 0.55, "negative_frames_count": 22,
            "negative_frames_window": 28})


class _ObservedSession(fixtures._FakePhoneSession):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.provider_stt = kwargs["stt"]

    async def start(self, **kwargs):
        await super().start(**kwargs)
        state = self.handlers["user_state_changed"]
        final = self.handlers["user_input_transcribed"]
        state(types.SimpleNamespace(old_state="listening", new_state="speaking"))
        for text in ("", "thirty", "days"):
            final(types.SimpleNamespace(is_final=True, transcript=text))
        final(types.SimpleNamespace(is_final=False, transcript="interim"))
        state(types.SimpleNamespace(old_state="speaking", new_state="listening"))
        state(types.SimpleNamespace(old_state="listening", new_state="speaking"))
        state(types.SimpleNamespace(old_state="speaking", new_state="listening"))


class TestSessionDiagnostics(unittest.IsolatedAsyncioTestCase):
    async def run_session(self, master, metrics, model="off"):
        from tests.test_m036_saaras_v4 import fake_sdk
        sdk = fake_sdk()
        original_factory = phone_stt.build_phone_stt

        def construct(provider, **kwargs):
            return original_factory(provider, sdk=sdk, version="1.6.4", **kwargs)

        helper = fixtures.TestPhoneSessionFlow(methodName="runTest")
        helper.setUp()
        observations = []
        original = phone_stt.FinalDiagnostics

        def make(emit):
            instance = original(emit)
            observations.append(instance)
            return instance

        spy = MagicMock(wraps=agent_mod._log)
        before = set(asyncio.all_tasks())
        try:
            with patch.dict(os.environ, {"PHONE_M036_BUNDLE": master,
                       "PHONE_SAARAS_V4": model, "PHONE_STT_FINAL_METRICS": metrics}), \
                 patch.object(fixtures, "_FakePhoneSession", _ObservedSession), \
                 patch.object(agent_mod.sarvam, "STT", sdk.STT), \
                 patch.object(phone_stt, "build_phone_stt", side_effect=construct), \
                 patch.object(phone_stt, "FinalDiagnostics", side_effect=make), \
                 patch.object(agent_mod, "_log", spy):
                result, client, recording, delete, session, persistence = await helper._run_session(
                    answers=("Yes, that's fine.",), replies=["thirty days", "no", "okay but forty days"])
        finally:
            helper.doCleanups()
        await asyncio.sleep(0)
        self.assertFalse([task for task in set(asyncio.all_tasks()) - before if not task.done()])
        logs = [call.kwargs for call in spy.info.call_args_list
                if call.kwargs.get("error_type") == "phone_stt_final_metrics"]
        # Semantic ownership trace, ignoring per-call times/IDs. Raw answer facts
        # and objective provenance are retained in boundary rows, not reconstructed.
        trace = {"spoken": session.spoken, "instructions": session.instructions,
                 "events": [row[1] for row in client.calls],
                 "boundaries": [{"question_key": body["question_key"],
                                 "expected_index": body["expected_index"],
                                 "disposition": body["disposition"],
                                 "turns": [{key: value for key, value in turn.items()
                                            if key != "turn_started_at_ms"}
                                           for turn in body["turns"]]}
                                for body in client.boundaries]}
        return trace, observations, logs, session

    async def test_metrics_are_observational_off_equivalence_and_late_callback_teardown(self):
        baseline, observations, logs, _ = await self.run_session("off", "off")
        self.assertEqual(observations, [])
        self.assertEqual(logs, [])
        self.assertTrue(baseline["boundaries"])
        self.assertEqual(baseline["boundaries"][0]["expected_index"], 0)
        self.assertIn({"speaker": "candidate", "text": "thirty days"},
                      baseline["boundaries"][0]["turns"])
        for master, child in (("off", "on"), ("on", "off"), ("bad", "on")):
            trace, observations, logs, _ = await self.run_session(master, child)
            self.assertEqual(trace, baseline)
            self.assertEqual(observations, [])
            self.assertEqual(logs, [])
        trace, observations, logs, session = await self.run_session(" ON ", " On ")
        self.assertEqual(trace, baseline)
        self.assertEqual(len(observations), 1)
        observed = observations[0]
        self.assertTrue(observed.closed)
        self.assertEqual(observed.counts, {"final": 3, "empty_final": 1,
                                           "fragment": 1, "no_final": 1})
        snapshot = dict(observed.counts)
        session.handlers["user_input_transcribed"](types.SimpleNamespace(
            is_final=True, transcript="late private words"))
        session.handlers["user_state_changed"](types.SimpleNamespace(
            old_state="listening", new_state="speaking"))
        self.assertEqual(observed.counts, snapshot)
        self.assertEqual({row["error_category"] for row in logs},
                         {"final", "empty_final", "fragment", "no_final"})
        self.assertNotIn("thirty", json.dumps(logs))

    async def test_all_on_and_each_surgical_off_preserve_objective_and_raw_facts(self):
        baseline, _, _, _ = await self.run_session("off", "off")
        for master, metrics, model in (("off", "on", "on"), ("on", "off", "on"),
                                       ("on", "on", "off"), ("on", "on", "on")):
            with self.subTest(master=master, metrics=metrics, model=model):
                trace, diagnostics, logs, session = await self.run_session(master, metrics, model)
                self.assertEqual(trace, baseline)
                self.assertEqual(bool(diagnostics), master == metrics == "on")
                self.assertEqual(bool(logs), bool(diagnostics))
                selected = session.provider_stt
                if master == model == "on":
                    self.assertEqual(selected.phone_stt_profile, "local_v4")
                    self.assertEqual(selected.kwargs["model"], "saaras:v4")
                    for key, value in phone_stt.PHONE_PARAMS.items():
                        self.assertEqual(selected.kwargs[key], value)
                else:
                    self.assertFalse(hasattr(selected, "phone_stt_profile"))


class TestPlacement(unittest.TestCase):
    def test_flags_schema_defaults_phone_manifest_and_literal_reads(self):
        schema = json.loads((ROOT / "config/environment.schema.json").read_text(encoding="utf-8"))
        source = (VOICE / "phone.py").read_text(encoding="utf-8")
        example = (VOICE / ".env.example").read_text(encoding="utf-8")
        manifest = (VOICE / "fly.phone.toml").read_text(encoding="utf-8")
        browser = (VOICE / "fly.toml").read_text(encoding="utf-8")
        for flag in ("PHONE_M036_BUNDLE", "PHONE_SAARAS_V4", "PHONE_STT_FINAL_METRICS"):
            with self.subTest(flag=flag):
                self.assertEqual(schema["components"]["voice-livekit"]["variables"][flag],
                                 {"requiredInProduction": False, "secret": False})
                self.assertEqual(example.count(flag + "=off"), 1)
                self.assertEqual(manifest.count(flag + ' = "off"'), 1)
                reader = ((VOICE / "phone_m036_bundle.py").read_text(encoding="utf-8")
                          if flag == "PHONE_M036_BUNDLE" else source)  # M036 S11: the one master reader
                self.assertIn('os.getenv("' + flag + '")', reader)
                self.assertNotIn(flag, browser)

    def test_adapter_is_packaged_compiled_and_required_sdk_cannot_skip_in_ci(self):
        docker = (VOICE / "Dockerfile").read_text(encoding="utf-8")
        self.assertTrue(any(line.startswith("COPY agent.py ") and "phone_stt.py" in line
                            for line in docker.splitlines()))
        workflow = (ROOT / ".github/workflows/quality.yml").read_text(encoding="utf-8")
        compile_line = next(line for line in workflow.splitlines() if "python3 -m py_compile" in line)
        self.assertIn("app/voice-livekit/phone_stt.py", compile_line)
        self.assertIn("PHONE_SAARAS_V4_SDK_REQUIRED=1 /tmp/ns-venv/bin/python -m unittest "
                      "tests.test_m036_saaras_v4_sdk", workflow)
        self.assertIn('skipped=" /tmp/saaras-v4-contract.log', workflow)


if __name__ == "__main__":
    unittest.main()
