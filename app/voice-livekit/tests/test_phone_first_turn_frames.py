"""The first short word of a caller: how much voice the speech service needs first.

The service drops what comes before 8 voiced frames in a row (256 ms) in the first
turn, so "Hi," in front of a pause was lost on real calls. The inbound app asks for 3.
"""
from __future__ import annotations

import os
import pathlib
import re
import unittest
from unittest.mock import patch

import phone
import phone_stt
from tests.test_m036_saaras_v4 import fake_sdk

VOICE = pathlib.Path(__file__).resolve().parents[1]
NAME = "PHONE_SARVAM_FIRST_TURN_MIN_SPEECH_FRAMES"
OPTION = "first_turn_min_speech_frames"


def options(value: str | None) -> dict:
    with patch.dict(os.environ, {}, clear=False):
        os.environ.pop(NAME, None)
        if value is not None:
            os.environ[NAME] = value
        return phone.phone_sarvam_vad_options()


def toml_value(name: str) -> str | None:
    found = re.search(rf'^\s*{NAME}\s*=\s*"([^"]*)"', (VOICE / name).read_text(encoding="utf-8"), re.MULTILINE)
    return found.group(1) if found else None


class FirstTurnFrames(unittest.TestCase):
    def test_unset_leaves_the_request_as_it_was(self):
        for value in (None, ""):
            with self.subTest(value=value):
                self.assertNotIn(OPTION, options(value))

    def test_a_number_in_range_is_passed_on(self):
        self.assertEqual(options("3")[OPTION], 3)
        self.assertEqual(options("100")[OPTION], 100)

    def test_below_three_a_cough_became_a_yes_so_it_is_refused(self):
        for value in ("2", "1", "0", "-3", "101", "3.5", "three"):
            with self.subTest(value=value):
                self.assertNotIn(OPTION, options(value))

    def test_it_reaches_the_recogniser_and_keeps_the_fixed_phone_values(self):
        sdk = fake_sdk()
        built = phone_stt.build_phone_stt(
            sdk, enabled=True, model="saaras:v3", language="en-IN", options=options("3"), sdk=sdk, version="1.6.4")
        self.assertEqual(built.kwargs[OPTION], 3)
        self.assertEqual(built.kwargs["model"], "saaras:v4")
        for key, value in phone_stt.PHONE_PARAMS.items():
            self.assertEqual(built.kwargs[key], value)

    def test_only_the_inbound_app_sets_it(self):
        self.assertEqual(toml_value("fly.phone-inbound.toml"), "3")
        self.assertIsNone(toml_value("fly.phone.toml"))


if __name__ == "__main__":
    unittest.main()
