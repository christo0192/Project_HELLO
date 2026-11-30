"""Offline atomic profile, production factory, ownership and packaging controls."""
from __future__ import annotations

import copy
import importlib.util
import json
import os
from pathlib import Path
import types
import unittest
from unittest.mock import MagicMock, patch

from tests import test_phone_gate as fixtures
from tests import test_m036_phone_stt_wiring as stt_harness
import agent as agent_mod
import phone
import phone_tts
from observability import StructuredLogger

ROOT = Path(__file__).resolve().parents[3]
VOICE = ROOT / "app/voice-livekit"


class ProfileControls(unittest.TestCase):
    def setUp(self):
        self.calls, self.events, self.identities = [], [], []

        def construct(**kwargs):
            self.calls.append(kwargs)
            return types.SimpleNamespace(kwargs=kwargs)

        self.provider = types.SimpleNamespace(TTS=construct)
        self.env = patch.dict(os.environ, {}, clear=True)
        self.env.start()
        self.addCleanup(self.env.stop)

    def record(self, status, **identity):
        self.events.append(status)
        self.identities.append(identity)

    def build(self, **changes):
        options = dict(enabled=True, model="legacy-model", speaker="legacy-voice",
                       pace=1.0, temperature=0.9, diagnostic=self.record)
        options.update(changes)
        return phone_tts.build_phone_tts(self.provider, **options)

    def assert_profile(self, result, *, fallback=False, voice=phone_tts.DEFAULT_V4_VOICE):
        expected = dict(model="bulbul:v3" if fallback else "bulbul:v4-flash",
                        speaker="simran" if fallback else voice,
                        target_language_code="en-IN", speech_sample_rate=22050,
                        num_channels=1, pace=1.0)
        if fallback:
            expected["temperature"] = 1.0
        self.assertEqual(result.kwargs, expected)
        self.assertEqual(result.phone_tts_release_blocked, fallback)

    def test_default_and_comparison_voices_resolve_one_atomic_constructor(self):
        self.assert_profile(self.build())
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.events, ["selected_v4"])
        for voice in phone_tts.V4_VOICES:
            with patch.dict(os.environ, {"PHONE_BULBUL_V4_VOICE": voice}):
                self.assert_profile(self.build(), voice=voice)

    def test_padded_allowlisted_voice_is_trimmed_not_rejected(self):
        with patch.dict(os.environ, {"PHONE_BULBUL_V4_VOICE": " simran_en_conversation \t"}):
            self.assert_profile(self.build())
        self.assertEqual(self.events, ["selected_v4"])

    def test_proven_r1_simran_id_is_a_config_switch(self):
        # The live-proven Simran v4 id must be selectable without a code change
        # if the rehearsal rejects the owner's default.
        self.assertIn("simran_en_customer", phone_tts.V4_VOICES)
        self.assertEqual(phone_tts.DEFAULT_V4_VOICE, "simran_en_conversation")
        with patch.dict(os.environ, {"PHONE_BULBUL_V4_VOICE": "simran_en_customer"}):
            self.assert_profile(self.build(), voice="simran_en_customer")
        self.assertEqual(self.events, ["selected_v4"])

    def test_diagnostics_carry_live_profile_identity_never_raw_config(self):
        with patch.dict(os.environ, {"PHONE_BULBUL_V4_VOICE": "zarina_en_conversation"}):
            self.build(pace=1.1)
        self.assertEqual(self.identities[-1], dict(model="bulbul:v4-flash",
                         schema="zarina_en_conversation", phase="pace_1.10"))
        with patch.dict(os.environ, {"PHONE_BULBUL_V4_VOICE": "private words"}):
            self.build(pace=0.9)
        self.assertEqual(self.events[-1], "release_blocked_invalid_profile")
        self.assertEqual(self.identities[-1], dict(model="bulbul:v3", schema="simran",
                                                   phase="pace_0.90"))
        self.build(pace=float("nan"))
        self.assertEqual(self.identities[-1]["phase"], "pace_1.00")

    def test_invalid_configuration_never_reaches_v4_constructor(self):
        for voice in ("", "simran", "deven_en_conversation", "simran_enhi_customer",
                      "unknown", "private words https://private.invalid/?key=secret"):
            with self.subTest(voice=voice), patch.dict(os.environ, {"PHONE_BULBUL_V4_VOICE": voice}):
                self.calls.clear()
                self.assert_profile(self.build(), fallback=True)
                self.assertEqual(len(self.calls), 1)
                self.assertEqual(self.events[-1], "release_blocked_invalid_profile")
                if voice:
                    self.assertNotIn(voice, repr(self.events))

    def test_constructor_failure_falls_back_atomically_once_without_exception_content(self):
        original = self.provider.TTS

        def fail_v4(**kwargs):
            if kwargs["model"] == phone_tts.V4_MODEL:
                self.calls.append(kwargs)
                raise ValueError("private provider URL, phone, transcript and key")
            return original(**kwargs)

        self.provider.TTS = fail_v4
        self.assert_profile(self.build(), fallback=True)
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.events, ["release_blocked_constructor"])

    def test_failed_known_fallback_fails_closed_and_diagnostics_cannot_mask_it(self):
        def fail(**kwargs):
            self.calls.append(kwargs)
            raise ValueError("private provider detail")

        self.provider.TTS = fail
        with self.assertRaisesRegex(RuntimeError, "known v3 profile unavailable") as caught:
            self.build()
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.events, ["release_blocked_constructor", "release_blocked_fallback"])
        self.assertNotIn("private", str(caught.exception))
        self.assertTrue(caught.exception.__suppress_context__)
        with self.assertRaises(RuntimeError):
            self.build(diagnostic=lambda _: (_ for _ in ()).throw(ValueError("private")))

    def test_legacy_off_kwargs_and_errors_pass_through_exactly(self):
        with patch.dict(os.environ, {"PHONE_BULBUL_V4_VOICE": "invalid"}):
            result = self.build(enabled=False)
        self.assertEqual(result.kwargs, dict(model="legacy-model", speaker="legacy-voice",
                                             pace=1.0, temperature=0.9))
        self.assertFalse(hasattr(result, "phone_tts_profile"))
        self.assertEqual(self.events, [])
        error = ValueError("legacy error")
        with patch.object(self.provider, "TTS", side_effect=error) as factory:
            with self.assertRaises(ValueError) as caught:
                self.build(enabled=False)
            self.assertIs(caught.exception, error)
            factory.assert_called_once()

    def test_pace_and_options_are_isolated_without_stale_profile_fields(self):
        first = self.build(pace=0.9, speech_sample_rate=8000, num_channels=2,
                           target_language_code="hi-IN")
        self.assertEqual(first.kwargs["pace"], 0.9)
        self.assertEqual(first.kwargs["speech_sample_rate"], 22050)
        self.assertEqual(first.kwargs["num_channels"], 1)
        self.assertEqual(first.kwargs["target_language_code"], "en-IN")
        first.kwargs["speaker"] = "mutated"
        self.assert_profile(self.build())
        for pace in (float("nan"), float("inf"), 0, 4, True, "1.0"):
            self.assert_profile(self.build(pace=pace), fallback=True)

    def test_provenance_marking_never_forces_a_second_constructor(self):
        # A provider without instance attributes must still yield exactly the
        # one selected v4 TTS, not a fallback construction or an exception.
        def construct(**kwargs):
            self.calls.append(kwargs)
            return object()

        self.provider.TTS = construct
        self.assertIsInstance(self.build(), object)
        self.assertEqual([call["model"] for call in self.calls], [phone_tts.V4_MODEL])
        self.assertEqual(self.events, ["selected_v4"])

    def test_logger_keeps_only_content_free_profile_status(self):
        rows = []
        logger = StructuredLogger("voice", writer=rows.append)
        diagnostic = phone_tts.profile_logger(logger)
        self.build(diagnostic=diagnostic)
        with patch.dict(os.environ, {"PHONE_BULBUL_V4_VOICE": "private transcript"}):
            self.build(diagnostic=diagnostic)
        original = self.provider.TTS

        def fail_v4(**kwargs):
            if kwargs["model"] == phone_tts.V4_MODEL:
                raise ValueError("private provider detail")
            return original(**kwargs)

        self.provider.TTS = fail_v4
        self.build(diagnostic=diagnostic)
        self.provider.TTS = MagicMock(side_effect=ValueError("private provider detail"))
        with self.assertRaises(RuntimeError):
            self.build(diagnostic=diagnostic)
        parsed = [json.loads(row) for row in rows]
        self.assertEqual([(row["level"], row["error_category"]) for row in parsed], [
            ("info", "selected_v4"), ("warn", "release_blocked_invalid_profile"),
            ("warn", "release_blocked_constructor"), ("warn", "release_blocked_constructor"),
            ("warn", "release_blocked_fallback")])
        # The live voice identity survives the logger allowlist.
        self.assertEqual({k: parsed[0][k] for k in ("error_type", "model", "schema", "phase")},
                         dict(error_type="phone_tts_profile", model="bulbul:v4-flash",
                              schema="simran_en_conversation", phase="pace_1.00"))
        self.assertEqual((parsed[1]["model"], parsed[1]["schema"]), ("bulbul:v3", "simran"))
        self.assertNotIn("schema", parsed[-1])
        self.assertNotIn("private", repr(rows))


class FactoryControls(unittest.TestCase):
    def construct(self, master="off", child="off", *, phone_mode=True,
                  voice="simran_en_conversation", extra_env=None):
        with patch.dict(os.environ, {"PHONE_M036_BUNDLE": master, "PHONE_BULBUL_V4": child,
                    "PHONE_SAARAS_V4": "off", "PHONE_BULBUL_V4_VOICE": voice,
                    "SARVAM_TTS_MODEL": "legacy-model", "SARVAM_TTS_VOICE": "legacy-voice",
                    "PHONE_TTS_PACE": "1.0", **(extra_env or {})}), \
             patch.object(agent_mod, "AgentSession", fixtures._FakePhoneSession), \
             patch.object(agent_mod, "_build_phone_vad", return_value=None), \
             patch.object(agent_mod, "_build_phone_interviewer_llm", return_value=object()), \
             patch.object(agent_mod.sarvam, "TTS", side_effect=lambda **kw: types.SimpleNamespace(**kw)) as tts:
            agent_mod._build_provider_session(phone_mode=phone_mode)
        tts.assert_called_once()
        return tts.call_args.kwargs

    def test_master_child_matrix_including_unset_trimmed_and_malformed(self):
        values = (None, "", "off", "false", "true", "1", "invalid", "on", " ON ")
        for master in values:
            for child in values:
                env = {k: v for k, v in {"PHONE_M036_BUNDLE": master,
                       "PHONE_BULBUL_V4": child}.items() if v is not None}
                with patch.dict(os.environ, env, clear=True):
                    self.assertEqual(phone.phone_bulbul_v4_enabled(),
                                     master in ("on", " ON ") and child in ("on", " ON "))
        baseline = self.construct()
        self.assertEqual(baseline, dict(model="legacy-model", speaker="legacy-voice", pace=1.0, temperature=1.0))
        for master, child in (("off", "on"), ("on", "off"), ("bad", "on"), ("on", "bad")):
            self.assertEqual(self.construct(master, child), baseline)
        selected = self.construct(" ON ", " On ")
        self.assertEqual(selected["model"], "bulbul:v4-flash")
        self.assertEqual(selected["speaker"], "simran_en_conversation")
        self.assertNotIn("temperature", selected)

    def test_production_factory_logs_release_blocks_at_warn(self):
        log = MagicMock()
        with patch.object(agent_mod, "_log", log):
            self.construct("on", "on", voice="not_a_voice")
        log.warn.assert_any_call("unknown_event", error_type="phone_tts_profile",
                                 error_category="release_blocked_invalid_profile",
                                 model="bulbul:v3", schema="simran", phase="pace_1.00")
        log = MagicMock()
        with patch.object(agent_mod, "_log", log):
            self.construct("on", "on")
        # Lane D: the v4 profile speaks at its own pace (PHONE_BULBUL_V4_PACE,
        # default 1.2), no longer the v3 knob's 1.0; the v3 rollback above
        # still logs the v3 pace.
        log.info.assert_any_call("unknown_event", error_type="phone_tts_profile",
                                 error_category="selected_v4", model="bulbul:v4-flash",
                                 schema="simran_en_conversation", phase="pace_1.20")

    def test_browser_never_enters_phone_factory_and_keeps_temperature(self):
        with patch.object(phone_tts, "build_phone_tts", side_effect=AssertionError("phone leak")):
            for master, child in (("off", "off"), ("off", "on"), ("on", "on")):
                self.assertEqual(self.construct(master, child, phone_mode=False),
                                 dict(model="legacy-model", speaker="legacy-voice", pace=1.0, temperature=0.8))


class V4PaceControls(unittest.TestCase):
    """Lane D: Bulbul v4 at the v3 pace (1.0) spoke the Legal opener in about
    12.6-12.9 s against 8.75-9.0 s on today's v3 voice (rig and WS probe), and
    calls ran ~19% longer. The v4 profile now has its own pace,
    PHONE_BULBUL_V4_PACE (default 1.2: the six probe lines land +3.7% of
    today's v3 time, read-back word-exact). The v3 path and its rollback keep
    PHONE_TTS_PACE; OFF is unchanged."""

    construct = FactoryControls.construct  # the production factory, no inherited tests

    def construct_with(self, env, master="on", child="on"):
        return self.construct(master, child, extra_env=env)

    def test_default_v4_pace_is_the_measured_parity_value(self):
        self.assertEqual(phone_tts.DEFAULT_V4_PACE, 1.2)
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(phone_tts.v4_pace_setting(), 1.2)
        selected = self.construct("on", "on")
        self.assertEqual(selected["model"], "bulbul:v4-flash")
        self.assertEqual(selected["pace"], 1.2)

    def test_v4_pace_is_independent_of_the_v3_pace_knob(self):
        selected = self.construct_with({"PHONE_TTS_PACE": "0.9"})
        self.assertEqual((selected["model"], selected["pace"]), ("bulbul:v4-flash", 1.2))
        selected = self.construct_with({"PHONE_BULBUL_V4_PACE": " 1.1 "})
        self.assertEqual(selected["pace"], 1.1)

    def test_invalid_v4_pace_is_an_invalid_profile_with_the_v3_rollback_pace(self):
        for raw in ("", "fast", "nan", "inf", "0.4", "2.5", "1,2"):
            with self.subTest(raw=raw):
                log = MagicMock()
                with patch.object(agent_mod, "_log", log):
                    fallback = self.construct_with({"PHONE_BULBUL_V4_PACE": raw, "PHONE_TTS_PACE": "0.9"})
                self.assertEqual(fallback["model"], "bulbul:v3")
                self.assertEqual(fallback["pace"], 0.9)
                log.warn.assert_any_call("unknown_event", error_type="phone_tts_profile",
                                         error_category="release_blocked_invalid_profile",
                                         model="bulbul:v3", schema="simran", phase="pace_0.90")

    def test_off_profiles_ignore_the_v4_pace(self):
        for master, child in (("off", "off"), ("off", "on"), ("on", "off")):
            with self.subTest(master=master, child=child):
                legacy = self.construct_with({"PHONE_BULBUL_V4_PACE": "1.5", "PHONE_TTS_PACE": "0.9"},
                                             master, child)
                self.assertEqual(legacy, dict(model="legacy-model", speaker="legacy-voice",
                                              pace=0.9, temperature=1.0))

    def test_identity_log_carries_the_v4_pace(self):
        log = MagicMock()
        with patch.object(agent_mod, "_log", log):
            self.construct_with({"PHONE_BULBUL_V4_PACE": "1.25"})
        log.info.assert_any_call("unknown_event", error_type="phone_tts_profile",
                                 error_category="selected_v4", model="bulbul:v4-flash",
                                 schema="simran_en_conversation", phase="pace_1.25")

    def test_builder_without_a_v4_pace_keeps_its_inherited_contract(self):
        calls = []
        provider = types.SimpleNamespace(TTS=lambda **kw: calls.append(kw) or types.SimpleNamespace(**kw))
        with patch.dict(os.environ, {}, clear=True):
            phone_tts.build_phone_tts(provider, enabled=True, model="m", speaker="s", pace=0.9,
                                      temperature=1.0)
        self.assertEqual(calls[-1]["pace"], 0.9)


class SessionOwnership(unittest.IsolatedAsyncioTestCase):
    async def test_tts_flag_selects_model_only_and_leaves_stt_trace_counters_and_teardown(self):
        # TTS is a stand-in here: this checks model selection per flag mix and
        # that the STT/boundary trace, counters and teardown stay identical.
        helper = stt_harness.TestSessionDiagnostics(methodName="runTest")
        traces = []
        for master, stt, metrics, tts in (("off", "off", "off", "off"),
                ("off", "on", "on", "on"), ("on", "on", "on", "on"),
                ("on", "off", "on", "on"), ("on", "on", "off", "on"),
                ("on", "on", "on", "off")):
            with patch.dict(os.environ, {"PHONE_BULBUL_V4": tts,
                        "PHONE_BULBUL_V4_VOICE": "simran_en_conversation"}), \
                 patch.object(agent_mod.sarvam, "TTS", side_effect=lambda **kw: types.SimpleNamespace(kwargs=kw)) as factory:
                trace, observed, logs, session = await helper.run_session(master, metrics, stt)
            traces.append(copy.deepcopy(trace))
            factory.assert_called_once()
            selected = factory.call_args.kwargs
            self.assertEqual(selected["model"], "bulbul:v4-flash" if master == tts == "on" else "bulbul:v3")
            if observed:
                self.assertEqual(observed[0].counts, dict(final=3, empty_final=1, fragment=1, no_final=1))
                self.assertTrue(observed[0].closed)
        for trace in traces[1:]:
            self.assertEqual(trace, traces[0])
        self.assertEqual(traces[0]["boundaries"][0]["expected_index"], 0)
        self.assertIn({"speaker": "candidate", "text": "thirty days"}, traces[0]["boundaries"][0]["turns"])


class PlacementControls(unittest.TestCase):
    def test_schema_readers_dark_defaults_browser_isolation_and_packaging(self):
        schema = json.loads((ROOT / "config/environment.schema.json").read_text(encoding="utf-8"))
        example = (VOICE / ".env.example").read_text(encoding="utf-8")
        manifest = (VOICE / "fly.phone.toml").read_text(encoding="utf-8")
        source = (VOICE / "phone.py").read_text(encoding="utf-8") + (VOICE / "phone_tts.py").read_text(encoding="utf-8")
        browser = (VOICE / "fly.toml").read_text(encoding="utf-8")
        for flag, default in (("PHONE_BULBUL_V4", "off"), ("PHONE_BULBUL_V4_VOICE", "simran_en_conversation"),
                              ("PHONE_BULBUL_V4_PACE", "1.2")):
            self.assertEqual(schema["components"]["voice-livekit"]["variables"][flag],
                             {"requiredInProduction": False, "secret": False})
            self.assertIn(f'os.getenv("{flag}"', source)
            self.assertIn(f"{flag}={default}", example)
            self.assertIn(f'{flag} = "{default}"', manifest)
            self.assertNotIn(flag, browser)
            self.assertNotIn(flag, schema["components"]["api"]["variables"])
        self.assertIn('PHONE_TTS_FLUSH_MIN_CHARS = "35"', manifest)
        workflow = (ROOT / ".github/workflows/quality.yml").read_text(encoding="utf-8")
        self.assertIn("app/voice-livekit/phone_tts.py", next(line for line in workflow.splitlines() if "python3 -m py_compile" in line))
        self.assertIn("PHONE_BULBUL_V4_SDK_REQUIRED=1 /tmp/ns-venv/bin/python -m unittest tests.test_m036_bulbul_v4_sdk", workflow)
        self.assertIn('skipped=" /tmp/bulbul-v4-contract.log', workflow)
        self.assertNotIn("r1_", (VOICE / "phone_tts.py").read_text(encoding="utf-8"))
        spec = importlib.util.spec_from_file_location("s10_closure", ROOT / "scripts/docker_import_closure.py")
        closure = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(closure)
        result = closure.analyze(str(VOICE))
        self.assertIn("phone_tts", result["closure"])
        for key in ("entry_error", "missing", "bad_dest", "bad_workdir", "forbidden"):
            self.assertFalse(result[key], key)


if __name__ == "__main__":
    unittest.main()
