"""M036 bundle fix: a line whose playout wedges after it started is bounded.

Bundle review B (major): S02 bounded only "no first TTS frame". A playout
that wedges after the first frame (Bulbul v4's in-band stall, delegated to
S02 by S10), and every gate / pre-loop line, had no bound at all: the S12
scenario ``stalled_tts_output`` ended only at the simulator's wall cap in
every arm. With S02 on, ``_m036_bounded_playout`` bounds the wait, force-stops
the exact handle and reports the stall; OFF it is the inherited await.
Synthetic handles only.
"""

from __future__ import annotations

import asyncio
import os
import unittest
from unittest.mock import MagicMock, patch

import tests.test_phone_gate  # noqa: F401 - installs the SDK stubs

import agent as agent_mod
import phone_recovery

ON = {"PHONE_M036_BUNDLE": "on", "PHONE_WATCHDOG_SPEECH_PAUSE": "on"}
OFF = {"PHONE_M036_BUNDLE": "off", "PHONE_WATCHDOG_SPEECH_PAUSE": "off"}
MASTER_OFF = {"PHONE_M036_BUNDLE": "off", "PHONE_WATCHDOG_SPEECH_PAUSE": "on"}


class _Speech:
    def __init__(self, finish_after=None):
        self.interrupt_calls = []
        self._done = asyncio.get_running_loop().create_future()
        if finish_after is not None:
            asyncio.get_running_loop().call_later(finish_after, self._finish)

    def _finish(self):
        if not self._done.done():
            self._done.set_result(None)

    def interrupt(self, *, force=False):
        self.interrupt_calls.append(force)
        self._finish()

    async def wait_for_playout(self):
        await asyncio.shield(self._done)


class TestBound(unittest.TestCase):
    def test_bound_grows_with_the_text_and_is_capped(self):
        short = phone_recovery.playout_stall_bound("Hello.")
        longer = phone_recovery.playout_stall_bound("x" * 400)
        self.assertGreaterEqual(short, phone_recovery.PLAYOUT_STALL_BASE_SEC)
        self.assertGreater(longer, short)
        self.assertEqual(phone_recovery.playout_stall_bound("x" * 100000),
                         phone_recovery.PLAYOUT_STALL_MAX_SEC)
        self.assertEqual(phone_recovery.playout_stall_bound(None),
                         phone_recovery.PLAYOUT_STALL_BASE_SEC)

    def test_a_healthy_line_never_meets_the_bound(self):
        # Even at a slow 10 characters per second a line plays well inside it.
        for chars in (20, 150, 400):
            self.assertGreater(phone_recovery.playout_stall_bound("x" * chars), chars / 10.0)


class TestBoundedPlayout(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.log = MagicMock()
        patcher = patch.object(agent_mod, "_log", self.log)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _stalls(self):
        return [c for c in self.log.warn.call_args_list
                if c.kwargs.get("error_category") == "output_stalled"]

    async def test_on_a_wedged_playout_is_force_stopped_and_reported(self):
        with patch.dict(os.environ, ON), patch.object(
            phone_recovery, "playout_stall_bound", return_value=0.05,
        ):
            speech = _Speech()  # never finishes on its own
            played = await asyncio.wait_for(
                agent_mod._m036_bounded_playout(speech, "Hello.", site="gate"), timeout=2)
        self.assertFalse(played)
        self.assertEqual(speech.interrupt_calls, [True])
        self.assertEqual(len(self._stalls()), 1)
        self.assertEqual(self._stalls()[0].kwargs.get("phase"), "gate")

    async def test_on_a_line_that_finishes_is_untouched(self):
        with patch.dict(os.environ, ON), patch.object(
            phone_recovery, "playout_stall_bound", return_value=1.0,
        ):
            speech = _Speech(finish_after=0.02)
            played = await agent_mod._m036_bounded_playout(speech, "Hello.", site="gate")
        self.assertTrue(played)
        self.assertEqual(speech.interrupt_calls, [])
        self.assertEqual(self._stalls(), [])

    async def test_off_and_master_off_keep_the_unbounded_await(self):
        for profile in (OFF, MASTER_OFF):
            with self.subTest(profile=profile), patch.dict(os.environ, profile), patch.object(
                phone_recovery, "playout_stall_bound", return_value=0.01,
            ):
                speech = _Speech(finish_after=0.1)  # longer than the bound
                played = await agent_mod._m036_bounded_playout(speech, "Hello.", site="gate")
                self.assertTrue(played)
                self.assertEqual(speech.interrupt_calls, [])
        self.assertEqual(self._stalls(), [])

    async def test_playout_errors_propagate_unchanged(self):
        class _Gone:
            async def wait_for_playout(self):
                raise RuntimeError("AgentSession isn't running")

        for profile in (OFF, ON):
            with self.subTest(profile=profile), patch.dict(os.environ, profile):
                with self.assertRaises(RuntimeError):
                    await agent_mod._m036_bounded_playout(_Gone(), "Hi.", site="gate")


if __name__ == "__main__":
    unittest.main()
