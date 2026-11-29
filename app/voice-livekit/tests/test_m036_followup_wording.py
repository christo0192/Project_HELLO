"""S13 model-worded follow-ups: the rollback value and the pure pieces.

Synthetic, no providers. `PHONE_FOLLOWUP_WORDING` = ``model`` (default) |
``fixed`` (rollback: today's fixed S13 lines, byte for byte). It is a child
configuration value of S13 (no new child flag), read only when S13 is
effective, declared like ``PHONE_SPEECH_YIELD_SEC``.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import unittest
from unittest.mock import patch

import phone
import phone_m036_bundle as bundle

VOICE = Path(__file__).resolve().parents[1]
ROOT = VOICE.parents[1]
NAME = "PHONE_FOLLOWUP_WORDING"

#: Pinned with scripts/m036-release-profile.test.mjs (VOICE_ROLLBACK_WORDING).
FINGERPRINT_ROLLBACK_WORDING = "979a-512e-38da-60df"


class TestRollbackValue(unittest.TestCase):
    def test_reader_is_exact_and_defaults_to_model(self):
        cases = {
            None: ("model", False), "model": ("model", False), " model ": ("model", False),
            "fixed": ("fixed", False), " fixed ": ("fixed", False),
            "": ("model", True), "FIXED": ("model", True), "Fixed": ("model", True),
            "garbage": ("model", True), "off": ("model", True),
        }
        for raw, (value, invalid) in cases.items():
            with self.subTest(raw=raw), patch.dict(os.environ, {}, clear=True):
                if raw is not None:
                    os.environ[NAME] = raw
                self.assertEqual(phone.phone_followup_wording(), value)
                self.assertEqual(phone.phone_followup_wording_invalid(), invalid)
        self.assertEqual((phone.PHONE_FOLLOWUP_WORDING_MODEL, phone.PHONE_FOLLOWUP_WORDING_FIXED),
                         ("model", "fixed"))

    def test_literal_read_is_scanner_visible(self):
        source = (VOICE / "phone.py").read_text(encoding="utf-8")
        self.assertEqual(source.count(f'os.getenv("{NAME}")'), 1)

    def test_declared_like_the_other_bundle_config_values(self):
        self.assertIn((NAME, "model"), bundle.CONFIG_DEFAULTS)
        schema = json.loads((ROOT / "config/environment.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["components"]["voice-livekit"]["variables"][NAME],
                         {"requiredInProduction": False, "secret": False})
        self.assertNotIn(NAME, schema["components"]["api"]["variables"])
        example = (VOICE / ".env.example").read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(rf"^{NAME}=model$", example, re.M)), 1)
        manifest = (VOICE / "fly.phone.toml").read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(rf'^  {NAME} = "model"$', manifest, re.M)), 1)
        self.assertNotIn(NAME, (VOICE / "fly.toml").read_text(encoding="utf-8"))
        contract = json.loads((ROOT / "config/m036-bundle-profile.json").read_text(encoding="utf-8"))
        voice = contract["apps"]["voice"]
        self.assertEqual(voice["config"][NAME], "model")
        self.assertEqual(voice["configRollback"], {NAME: "fixed"})
        from tools import m036_phone_simulator
        self.assertIn(NAME, m036_phone_simulator.BOUNDED_CONFIG)

    def test_rollback_fingerprint_is_pinned_and_differs(self):
        from tests.test_m036_bundle import ALL_ON, FINGERPRINT_ALL_ON
        self.assertEqual(bundle.fingerprint({**ALL_ON, NAME: "fixed"}), FINGERPRINT_ROLLBACK_WORDING)
        self.assertEqual(bundle.fingerprint({**ALL_ON, NAME: "model"}), FINGERPRINT_ALL_ON)
        self.assertNotEqual(FINGERPRINT_ROLLBACK_WORDING, FINGERPRINT_ALL_ON)
        runbook = (ROOT / "docs/runbooks/phone-m036-bundle.md").read_text(encoding="utf-8")
        self.assertIn(f"`{FINGERPRINT_ROLLBACK_WORDING}`", runbook)
        self.assertIn("rollback:PHONE_FOLLOWUP_WORDING", runbook)


if __name__ == "__main__":
    unittest.main()
