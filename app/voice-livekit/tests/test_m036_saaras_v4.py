"""Offline control matrix for the bounded phone adapter and numeric diagnostics."""
from __future__ import annotations

import copy
import dataclasses
import os
import types
import unittest
from unittest.mock import patch

import phone
import phone_stt as subject


@dataclasses.dataclass(frozen=True)
class Config:
    supports_prompt: bool = True
    supports_mode: bool = True
    supports_language: bool = True
    supports_vad_params: bool = True
    default_language: str = "en-IN"
    default_mode: str = "transcribe"
    use_translate_endpoint: bool = False
    use_translate_method: bool = False
    allowed_languages: set[str] = dataclasses.field(default_factory=lambda: {"en-IN", "hi-IN"})


def fake_sdk():
    sdk = types.ModuleType("synthetic_sarvam")
    sdk.MODEL_CONFIGS = {"saaras:v3": Config()}
    # Minimal shape-compatible dependency graph, deliberately unlike a real
    # transport. Real SDK URL/stream delivery is covered in the required suite.
    exec("""
def _get_model_config(model):
    return MODEL_CONFIGS.get(model)
def _model_supports_mode(model):
    return bool(_get_model_config(model))
def _model_supports_vad_params(model):
    return bool(_get_model_config(model))
def _build_websocket_url(base_url, opts):
    return (_model_supports_mode(opts.model), _model_supports_vad_params(opts.model))
class SpeechStream:
    async def _run_connection(self):
        return _build_websocket_url('', self._opts)
class STT:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
    def stream(self):
        return SpeechStream()
""", vars(sdk))
    return sdk


class AdapterControls(unittest.TestCase):
    def setUp(self):
        self.sdk = fake_sdk()
        self.statuses = []

    def build(self, **overrides):
        args = dict(enabled=True, model="stale-model", language="hi-IN",
                    options={}, sdk=self.sdk, version="1.6.4", diagnostic=self.statuses.append,
                    api_key="synthetic-secret")
        args.update(overrides)
        return subject.build_phone_stt(self.sdk, **args)

    def test_off_is_exact_legacy_constructor_without_sdk_inspection(self):
        options = {"mode": "translate", "negative_frames_count": 7, "high_vad_sensitivity": True}
        result = self.build(enabled=False, sdk=object(), version="bad", options=options)
        self.assertEqual(result.kwargs, dict(model="stale-model", language="hi-IN",
                                            api_key="synthetic-secret", **options))
        self.assertEqual(self.statuses, [])
        self.assertFalse(hasattr(result, "phone_stt_profile"))

    def test_atomic_profile_overrides_stale_model_and_tuned_options(self):
        options = {"mode": "translate", "negative_speech_threshold": 0.1,
                   "negative_frames_count": 3, "negative_frames_window": 4,
                   "high_vad_sensitivity": True}
        snapshot = copy.deepcopy(options)
        result = self.build(options=options)
        self.assertEqual(result.kwargs, dict(model="saaras:v4", language="hi-IN",
                                            api_key="synthetic-secret", high_vad_sensitivity=True,
                                            **subject.PHONE_PARAMS))
        self.assertEqual(options, snapshot)
        self.assertEqual(self.statuses, ["local_v4"])
        self.assertFalse(result.phone_stt_release_blocked)

    def test_double_initialization_has_independent_private_config_copies(self):
        original = self.sdk.MODEL_CONFIGS["saaras:v3"]
        first, second = self.build(), self.build()
        one = first.stream.__func__.__globals__["MODEL_CONFIGS"]
        two = second.stream.__func__.__globals__["MODEL_CONFIGS"]
        self.assertIsNot(one, two)
        self.assertIsNot(one["saaras:v4"], original)
        one["saaras:v4"].allowed_languages.add("synthetic")
        self.assertNotIn("synthetic", two["saaras:v4"].allowed_languages)
        self.assertNotIn("synthetic", original.allowed_languages)
        self.assertEqual(set(self.sdk.MODEL_CONFIGS), {"saaras:v3"})

    def test_native_v4_entry_is_used_without_copy_or_overwrite(self):
        native = Config()
        self.sdk.MODEL_CONFIGS["saaras:v4"] = native
        result = self.build()
        self.assertIs(type(result), self.sdk.STT)
        self.assertIs(self.sdk.MODEL_CONFIGS["saaras:v4"], native)
        self.assertEqual(result.phone_stt_profile, "native_v4")
        self.assertEqual(result.kwargs["model"], "saaras:v4")

    def test_malformed_native_v4_falls_back_without_overwriting(self):
        for native in (None, {}, Config(supports_vad_params=False), Config(default_mode="translate")):
            with self.subTest(native=native):
                self.sdk.MODEL_CONFIGS["saaras:v4"] = native
                result = self.build()
                self.assertIs(self.sdk.MODEL_CONFIGS["saaras:v4"], native)
                self.assertEqual(result.kwargs["model"], "saaras:v3")
                self.assertTrue(result.phone_stt_release_blocked)
                for key, value in subject.PHONE_PARAMS.items():
                    self.assertEqual(result.kwargs[key], value)

    def test_native_v4_language_mismatch_falls_back_without_overwriting(self):
        native = Config(allowed_languages={"en-IN"})
        self.sdk.MODEL_CONFIGS["saaras:v4"] = native
        result = self.build(language="hi-IN")
        self.assertEqual(result.kwargs["model"], "saaras:v3")
        self.assertEqual(result.kwargs["language"], "hi-IN")
        self.assertTrue(result.phone_stt_release_blocked)
        self.assertEqual(self.statuses, ["release_blocked"])
        self.assertIs(self.sdk.MODEL_CONFIGS["saaras:v4"], native)
        compatible = self.build(language="en-IN")
        self.assertEqual(compatible.kwargs["model"], "saaras:v4")
        self.assertEqual(compatible.phone_stt_profile, "native_v4")
        self.assertIs(self.sdk.MODEL_CONFIGS["saaras:v4"], native)

    def test_unsupported_version_falls_back_and_blocks_release(self):
        for version in ("1.6.3", "1.6.5", "1.6.4+custom", "", 164):
            with self.subTest(version=version):
                result = self.build(version=version)
                self.assertEqual(result.kwargs["model"], "saaras:v3")
                self.assertTrue(result.phone_stt_release_blocked)
                self.assertEqual(set(self.sdk.MODEL_CONFIGS), {"saaras:v3"})

    def test_malformed_private_function_shapes_fail_to_known_v3(self):
        for name, value in (("_build_websocket_url", None), ("_get_model_config", lambda: None),
                            ("SpeechStream", object), ("_model_supports_mode", lambda model: True)):
            with self.subTest(name=name), patch.object(self.sdk, name, value):
                result = self.build()
                self.assertEqual(result.kwargs["model"], "saaras:v3")
                self.assertTrue(result.phone_stt_release_blocked)

    def test_missing_or_malformed_v3_fails_closed_before_construction(self):
        invalid = (None, {}, Config(supports_mode=1), Config(allowed_languages={"hi-IN"}),
                   Config(allowed_languages=["en-IN"]), Config(allowed_languages={"en-IN", 7}))
        for config in invalid:
            with self.subTest(config=config):
                self.sdk.MODEL_CONFIGS = {} if config is None else {"saaras:v3": config}
                with self.assertRaisesRegex(RuntimeError, "known v3 profile unavailable"):
                    self.build()
                self.assertEqual(self.statuses[-1], "release_blocked")
        self.sdk.MODEL_CONFIGS = None
        with self.assertRaises(RuntimeError):
            self.build()

    def test_provider_identity_mismatch_cannot_silently_switch_provider(self):
        other = fake_sdk()
        result = self.build(sdk=other)
        self.assertIs(type(result), self.sdk.STT)
        self.assertTrue(result.phone_stt_release_blocked)

    def test_language_is_preserved_and_invalid_language_is_rejected(self):
        self.assertEqual(self.build(language="hi-IN").kwargs["language"], "hi-IN")
        for native in (False, True):
            with self.subTest(native=native):
                if native:
                    self.sdk.MODEL_CONFIGS["saaras:v4"] = Config()
                self.statuses.clear()
                with self.assertRaisesRegex(ValueError, "language unsupported"):
                    self.build(language="xx-private")
                self.assertEqual(self.statuses, ["release_blocked"])

    def test_diagnostic_failure_cannot_change_profile_or_mask_fail_closed(self):
        def fail(*args):
            raise RuntimeError("private payload")
        self.assertEqual(self.build(diagnostic=fail).phone_stt_profile, "local_v4")
        self.sdk.MODEL_CONFIGS = {}
        with self.assertRaisesRegex(RuntimeError, "known v3 profile unavailable"):
            self.build(diagnostic=fail)


class FlagControls(unittest.TestCase):
    def test_full_master_child_matrix_and_off_provider_equivalence(self):
        values = (None, "", "off", "false", "true", "1", "invalid", "on", " ON ")
        for master in values:
            for child in values:
                env = {k: v for k, v in {"PHONE_M036_BUNDLE": master,
                       "PHONE_SAARAS_V4": child, "PHONE_STT_FINAL_METRICS": child}.items() if v is not None}
                with self.subTest(master=master, child=child), patch.dict(os.environ, env, clear=True):
                    expected = master in ("on", " ON ") and child in ("on", " ON ")
                    self.assertEqual(phone.phone_saaras_v4_enabled(), expected)
                    self.assertEqual(phone.phone_stt_final_metrics_enabled(), expected)
                    if not expected:
                        sdk = fake_sdk()
                        result = subject.build_phone_stt(sdk, enabled=phone.phone_saaras_v4_enabled(),
                            model="inherited-override", language="hi-IN", options={"mode": "translate"})
                        self.assertEqual(result.kwargs, {"model": "inherited-override",
                                                         "language": "hi-IN", "mode": "translate"})

    def test_children_are_independent_under_master_on(self):
        with patch.dict(os.environ, {"PHONE_M036_BUNDLE": "on", "PHONE_SAARAS_V4": "on",
                                    "PHONE_STT_FINAL_METRICS": "off"}, clear=True):
            self.assertTrue(phone.phone_saaras_v4_enabled())
            self.assertFalse(phone.phone_stt_final_metrics_enabled())
        with patch.dict(os.environ, {"PHONE_M036_BUNDLE": "on", "PHONE_SAARAS_V4": "off",
                                    "PHONE_STT_FINAL_METRICS": "on"}, clear=True):
            self.assertFalse(phone.phone_saaras_v4_enabled())
            self.assertTrue(phone.phone_stt_final_metrics_enabled())


class DiagnosticsControls(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.diag = subject.FinalDiagnostics(lambda *row: self.events.append(row))

    def test_fragmented_and_empty_finals_are_distinct_scalar_counters(self):
        self.diag.state("speaking")
        self.diag.final(nonempty=False)
        self.diag.final(nonempty=True)
        self.diag.state("listening")
        self.diag.final(nonempty=True)
        self.diag.close()
        self.assertEqual(self.diag.counts, dict(final=3, empty_final=1, fragment=1, no_final=0))
        self.assertTrue(all(type(kind) is str and type(count) is int for kind, count in self.events))
        self.assertEqual(set(vars(self.diag)), {"emit", "counts", "active", "finals", "speaking", "closed"})

    def test_final_before_or_after_listening_has_identical_counts(self):
        results = []
        for final_first in (True, False):
            diag = subject.FinalDiagnostics(None)
            diag.state("speaking")
            actions = [lambda: diag.final(nonempty=True), lambda: diag.state("listening")]
            for action in actions if final_first else reversed(actions):
                action()
            diag.close()
            results.append(diag.counts)
        self.assertEqual(results[0], results[1])
        self.assertEqual(results[0], dict(final=1, empty_final=0, fragment=0, no_final=0))

    def test_no_final_is_counted_once_at_next_segment_and_teardown(self):
        self.diag.state("speaking")
        self.diag.state("speaking")
        self.diag.final(nonempty=False)
        self.diag.state("listening")
        self.diag.state("speaking")
        self.diag.close()
        self.diag.close()
        self.assertEqual(self.diag.counts, dict(final=1, empty_final=1, fragment=0, no_final=2))

    def test_late_callbacks_and_new_call_are_isolated(self):
        self.diag.state("speaking")
        self.diag.close()
        before = copy.deepcopy(self.diag.counts)
        for state in ("speaking", "listening", "away"):
            self.diag.state(state)
            self.diag.final(nonempty=True)
            self.diag.final(nonempty=False)
        self.assertEqual(self.diag.counts, before)
        new = subject.FinalDiagnostics(None)
        new.state("speaking")
        new.final(nonempty=True)
        new.close()
        self.assertEqual(new.counts["no_final"], 0)
        self.assertEqual(self.diag.counts["no_final"], 1)

    def test_finals_without_observed_speech_do_not_fabricate_segments(self):
        self.diag.final(nonempty=True)
        self.diag.final(nonempty=True)
        self.diag.close()
        self.assertEqual(self.diag.counts, dict(final=2, empty_final=0, fragment=0, no_final=0))

    def test_failing_emitter_does_not_change_counts_or_teardown(self):
        def fail(*args):
            raise RuntimeError("synthetic-private-message")
        diag = subject.FinalDiagnostics(fail)
        diag.state("speaking")
        diag.final(nonempty=False)
        diag.state("listening")
        diag.state("speaking")
        diag.final(nonempty=True)
        diag.final(nonempty=True)
        diag.close()
        diag.final(nonempty=True)
        self.assertEqual(diag.counts, dict(final=3, empty_final=1, fragment=1, no_final=1))
        self.assertTrue(diag.closed)
        self.assertFalse(diag.active)

    def test_reentrant_close_emits_no_duplicate_no_final(self):
        diag = subject.FinalDiagnostics(lambda *_: diag.close())
        diag.state("speaking")
        diag.close()
        self.assertEqual(diag.counts["no_final"], 1)
        self.assertTrue(diag.closed)
        self.assertFalse(diag.active)


if __name__ == "__main__":
    unittest.main()
