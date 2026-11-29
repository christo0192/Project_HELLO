"""M036 S21: the livekit-agents 1.6.4 SpeechHandle facts the output lease rests on.

Run against the REAL SDK in CI's "Speech admission real-SDK contract" step
(``PHONE_SPEECH_ADMISSION_SDK_REQUIRED=1``; a skip is a failure). The
bare-python worker step stubs the SDK, so there these tests skip.

1. ``SpeechHandle.done()`` is a real boolean: False while the line plays,
   True once the SDK marks it done (also after an interruption, and through
   the 5 s interruption failsafe). The lease reads only this.
2. ``wait_for_playout()`` waits on a SHIELDED done future: the admission's
   observer timing out at the playout-stall bound, or being cancelled when an
   S02 episode stops observing, never cancels or completes the real handle.
3. A handle the SDK ends with an error: the observer never raises and the
   lease is released (the line is done).

No candidate data: synthetic handles only.
"""

from __future__ import annotations

import asyncio
import os
import unittest

# Imported at module level (not inside a test) so the bare-python run, where
# these tests skip, still fails loudly if a name moves (review M1).
import phone_speech_admission as psa

_REQUIRED = os.environ.get("PHONE_SPEECH_ADMISSION_SDK_REQUIRED") == "1"


def _real_sdk():
    try:
        import livekit.agents as agents  # noqa: PLC0415
        from livekit.agents.voice import speech_handle  # noqa: PLC0415
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(getattr(agents, "__version__", None), str):
        return None  # the bare-python test stub
    return {"agents": agents, "speech_handle": speech_handle}


_SDK = _real_sdk()


def setUpModule():  # noqa: N802
    if _SDK is None:
        if _REQUIRED:
            raise RuntimeError(
                "PHONE_SPEECH_ADMISSION_SDK_REQUIRED=1 but the real livekit-agents SDK is not importable")
        raise unittest.SkipTest("real livekit-agents SDK not installed (bare-python CI step)")


class _Clock:
    def __init__(self, loop):
        self._loop = loop

    def __call__(self):
        return self._loop.time()


class TestPinnedVersion(unittest.TestCase):
    def test_the_pinned_sdk_is_what_these_contracts_were_measured_on(self):
        self.assertEqual(_SDK["agents"].__version__, "1.6.4")


class TestSpeechHandleLease(unittest.IsolatedAsyncioTestCase):
    def handle(self, allow=True):
        return _SDK["speech_handle"].SpeechHandle.create(allow_interruptions=allow)

    def admission(self):
        return psa, psa.SpeechAdmission(
            clock=_Clock(asyncio.get_running_loop()), log=lambda *a, **k: None)

    async def test_done_is_a_real_boolean_that_holds_and_releases_the_lease(self):
        pr, adm = self.admission()
        handle = self.handle()
        self.assertIs(handle.done(), False)
        adm.bind(handle, pr.PRESENCE, "silence_prompt", "Are you still there?")
        self.assertIsNotNone(adm.busy())
        self.assertFalse(adm.admit(pr.PRESENCE, "silence_nudge").admitted)
        handle._mark_done()
        self.assertIs(handle.done(), True)
        self.assertIsNone(adm.busy())
        self.assertTrue(adm.admit(pr.PRESENCE, "silence_nudge").admitted)

    async def test_an_interrupted_line_holds_until_the_sdk_marks_it_done(self):
        pr, adm = self.admission()
        handle = self.handle()
        adm.bind(handle, pr.PRESENCE, "silence_prompt", "x")
        handle.interrupt()
        self.assertTrue(handle.interrupted)
        self.assertIs(handle.done(), False, "interrupt() alone is not done")
        self.assertIsNotNone(adm.busy())
        handle._mark_done()
        self.assertIsNone(adm.busy())

    async def test_the_interruption_failsafe_ends_the_lease(self):
        pr, adm = self.admission()
        handle = self.handle()
        adm.bind(handle, pr.PRESENCE, "silence_prompt", "x" * 400)
        from livekit.agents.voice import speech_handle as sh  # noqa: PLC0415
        original = sh.INTERRUPTION_TIMEOUT
        sh.INTERRUPTION_TIMEOUT = 0.05
        try:
            handle.interrupt()
            await asyncio.sleep(0.2)
        finally:
            sh.INTERRUPTION_TIMEOUT = original
        self.assertIs(handle.done(), True)
        self.assertIsNone(adm.busy())

    async def test_the_observer_never_cancels_or_completes_the_real_handle(self):
        pr, adm = self.admission()
        handle = self.handle()
        lease = adm.bind(handle, pr.LEGAL, "revocation_confirm", "x")
        observer = adm.playout_future(lease)
        await asyncio.sleep(0.01)
        observer.cancel()
        await asyncio.gather(observer, return_exceptions=True)
        self.assertIs(handle.done(), False)
        self.assertIs(adm.lease, lease, "cancelling the observer keeps the lease")
        lease.limit_sec = 0.05  # the bound passes
        observer = adm.playout_future(lease)
        await asyncio.wait_for(observer, timeout=1.0)
        self.assertIs(handle.done(), False, "a timed-out observer leaves the line alone")
        self.assertFalse(handle.interrupted)
        # A second waiter on the same handle still completes normally.
        waiter = asyncio.ensure_future(handle.wait_for_playout())
        handle._mark_done()
        await asyncio.wait_for(waiter, timeout=1.0)

    async def test_a_line_ended_with_an_error_releases_without_raising(self):
        pr, adm = self.admission()
        handle = self.handle()
        lease = adm.bind(handle, pr.LEGAL, "revocation_confirm", "x")
        observer = adm.playout_future(lease)
        handle._mark_done(RuntimeError("tts failed"))
        await asyncio.wait_for(observer, timeout=1.0)
        self.assertIsNone(observer.exception())
        self.assertIsNone(adm.lease)
        handle._done_fut.exception()  # retrieved: no unhandled-future warning


if __name__ == "__main__":
    unittest.main()
