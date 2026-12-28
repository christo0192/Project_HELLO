"""M061 (PHONE_TURN_READER): the switch, its start-up line, and the real phone
session feeding the reader. Every word here is synthetic."""

from __future__ import annotations

import json
import os
import re
import tomllib
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import phone_turn_reader as reader
from tests import test_phone_gate as fixtures
from tests import test_phone_stop_before_hangup as hangup

agent_mod = fixtures.agent_mod
_WORKER = Path(__file__).resolve().parents[1]
_REPO = _WORKER.parents[1]

ENDPOINT = {
    "PHONE_JUDGE_SDK": "openai", "PHONE_JUDGE_URL": "https://api.deepseek.com/v1/chat/completions",
    "PHONE_JUDGE_MODEL": "deepseek-v4-flash", "PHONE_GATE_JUDGE_MODEL": "deepseek-v4-flash",
    "PHONE_JUDGE_API_KEY": "test-key", "SARVAM_API_KEY": "test-key",
}
HOLD = {"PHONE_M036_BUNDLE": "on", "PHONE_CANDIDATE_QNA_HOLD": "on"}


def env(value, **changes):
    values = {**ENDPOINT, **HOLD, "PHONE_TURN_READER": value, **changes}
    return patch.dict(os.environ, {k: v for k, v in values.items() if v is not None})


class TestTheSwitch(unittest.TestCase):
    def state(self, value, **changes):
        with env(value, **changes):
            return reader.switch_state()

    def test_the_three_values(self):
        for value, expected in (("off", "off"), ("", "off"), ("shadow", "shadow"), ("on", "on"), (" ON ", "on")):
            with self.subTest(value=value):
                self.assertEqual(self.state(value), (expected, None))

    def test_never_half_on(self):
        for changes, reason in (
            ({"PHONE_M036_BUNDLE": "off"}, "needs_bundle_and_hold"),
            ({"PHONE_CANDIDATE_QNA_HOLD": "off"}, "needs_bundle_and_hold"),
            ({"PHONE_JUDGE_SDK": "google"}, "sdk_not_openai"),
            ({"PHONE_JUDGE_API_KEY": "", "DEEPSEEK_API_KEY": ""}, "missing_key"),
        ):
            with self.subTest(changes=changes):
                self.assertEqual(self.state("on", **changes), ("off", reason))
        self.assertEqual(self.state("yes"), ("off", "unknown_value"))

    def test_the_window_of_a_call_follows_it(self):
        notes = []
        with env("on"):
            self.assertTrue(reader.window_for_call(lambda *a, **k: notes.append(a)).on)
        with env("shadow"):
            window = reader.window_for_call(lambda *a, **k: notes.append(a))
            self.assertEqual((window.on, window.running), (False, True))
        with env("off"):
            self.assertFalse(reader.window_for_call(lambda *a, **k: notes.append(a)).running)
        self.assertEqual(notes, [])
        with env("on", PHONE_JUDGE_SDK="google"):
            self.assertFalse(reader.window_for_call(lambda *a, **k: notes.append((a, k))).running)
        self.assertEqual(notes, [(("switch_inert",), {"rejection_reason": "sdk_not_openai"})])


class TestTheStartUpLine(unittest.TestCase):
    def lines(self, value, **changes):
        written = []
        logger = agent_mod.StructuredLogger("agent", writer=lambda line: written.append(json.loads(line)))
        with env(value, **changes), patch.object(agent_mod, "_log", logger):
            agent_mod._log_turn_reader_switch()
        return written

    def test_it_says_the_mode_and_the_prompt(self):
        for value in reader.MODES:
            with self.subTest(value=value):
                (line,) = self.lines(value)
                self.assertEqual((line["level"], line["error_type"], line["error_category"]),
                                 ("info", "phone_turn_reader_switch", "mode_" + value))
                self.assertEqual(line["schema"].replace("-", ""), reader.PROMPT_VERSION)

    def test_a_switch_that_does_not_act_is_an_error_line(self):
        (line,) = self.lines("on", PHONE_CANDIDATE_QNA_HOLD="off")
        self.assertEqual((line["level"], line["error_category"], line["rejection_reason"]),
                         ("error", "mode_off", "needs_bundle_and_hold"))

    def test_the_phone_worker_writes_it_at_its_start(self):
        with patch.dict(os.environ, {"PHONE_AGENT_NAME": "test-phone-agent"}), \
                patch.object(agent_mod.phone, "phone_coverage_judge_enabled", return_value=False), \
                patch.object(agent_mod, "WorkerOptions"), \
                patch.object(agent_mod, "_log_turn_reader_switch") as line:
            agent_mod.build_worker_options()
        line.assert_called_once_with()

    def test_the_browser_worker_does_not(self):
        with patch.dict(os.environ, {"PHONE_AGENT_NAME": ""}), \
                patch.object(agent_mod, "WorkerOptions"), \
                patch.object(agent_mod, "_log_turn_reader_switch") as line:
            agent_mod.build_worker_options()
        line.assert_not_called()

    def test_its_notes_survive_the_logger(self):
        written = []
        logger = agent_mod.StructuredLogger("agent", writer=lambda line: written.append(json.loads(line)))
        with patch.object(agent_mod, "_log", logger):
            agent_mod._turn_reader_note(
                "read_question_no_go_on", rejection_reason=None, duration_ms=510, phase="early", option_count=1)
            agent_mod._turn_reader_note("unavailable", rejection_reason="late", duration_ms=1200, phase="fresh", option_count=1)
        self.assertEqual([(l["error_type"], l["error_category"], l.get("rejection_reason"), l["duration_sec"]) for l in written],
                         [("phone_turn_reader", "read_question_no_go_on", None, 0.51),
                          ("phone_turn_reader", "unavailable", "late", 1.2)])


class TestTheSessionFeedsTheReader(hangup._GateCase):
    """The real session, its real transcript handler. Nothing goes to a network."""

    def setUp(self):
        super().setUp()
        self.warm = AsyncMock()
        phone = agent_mod.phone
        for change in (
            patch.object(reader.TurnReaderWindow, "warm", self.warm),
            patch.object(phone, "phone_warm_judge_connection", AsyncMock()),
            patch.object(phone, "phone_warm_prefix_cache", AsyncMock()),
            patch.object(phone, "_default_phone_interviewer_text", AsyncMock(return_value=None)),
        ):
            change.start()
            self.addCleanup(change.stop)

    def recorded(self, broken=False):
        heard = []

        def on_final(_window, text):
            heard.append(text)
            if broken:
                raise RuntimeError("synthetic")

        return heard, patch.object(reader.TurnReaderWindow, "on_final", on_final)

    async def test_every_final_and_no_interim(self):
        heard, spy = self.recorded()
        with env("on"), spy:
            await self._drop("Yes, this is me.", hangup._final("still talk", final=False), "Go ahead.")
        self.assertEqual(heard, ["Yes, this is me.", "Go ahead."])

    async def test_a_fault_in_it_changes_nothing(self):
        heard, spy = self.recorded(broken=True)
        with env("on"), spy:
            h = await self._drop(hangup._STOP)
        self.assertEqual(heard, [hangup._STOP])
        self.assertEqual(h.client.event_types, ["candidate.opt_out"])

    async def test_its_connection_is_opened_during_the_ring_and_nothing_stays_open(self):
        # The line drops in the opening: no screening ever closed the window.
        for value, warmed in (("on", 1), ("shadow", 1), ("off", 0)):
            with self.subTest(value=value):
                windows, made = [], reader.window_for_call
                self.warm.reset_mock()

                def window_for_call(log):
                    windows.append(made(log))
                    return windows[-1]

                with env(value), patch.object(reader, "window_for_call", window_for_call):
                    await self._drop("Yes, this is me.")
                self.assertEqual((self.warm.await_count, [w.closed for w in windows]), (warmed, [True]))

    async def test_the_screening_gets_the_window_of_this_call(self):
        for value, on in (("on", True), ("off", False)):
            with self.subTest(value=value):
                seen = []

                async def screening(*_args, **kwargs):
                    seen.append(kwargs["turn_reader_window"].on)
                    raise agent_mod.phone.PhoneParticipantGone("gone")

                with env(value), patch.object(agent_mod, "_run_native_phone_screening", screening):
                    await hangup._owner_of("_run_session")()._run_session(
                        answers=("Yes, that's fine.",), client=fixtures.FakeEventClient())
                self.assertEqual(seen, [on])


class TestWhereTheSwitchIsWrittenDown(unittest.TestCase):
    """Both phone workers name it, as off: production turns it on with a secret."""

    def test_the_two_phone_workers(self):
        for name in ("fly.phone.toml", "fly.phone-inbound.toml"):
            with self.subTest(name=name):
                values = tomllib.loads((_WORKER / name).read_text(encoding="utf-8"))["env"]
                self.assertEqual(values["PHONE_TURN_READER"], "off")

    def test_example_schema_and_runbook(self):
        example = (_WORKER / ".env.example").read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(r"^PHONE_TURN_READER=off$", example, re.M)), 1)
        schema = json.loads((_REPO / "config/environment.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["components"]["voice-livekit"]["variables"]["PHONE_TURN_READER"],
                         {"requiredInProduction": False, "secret": False})
        runbook = (_REPO / "docs/runbooks/phone-m036-bundle.md").read_text(encoding="utf-8")
        for value in reader.MODES:
            self.assertIn(f"PHONE_TURN_READER={value}", runbook)


if __name__ == "__main__":
    unittest.main()
