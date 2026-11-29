"""M036 lane G: the live rig's playout queue (test-only harness, real SDK).

Skipped in bare-Python discovery (no SDK). The CI real-SDK step runs it with
M036_LIVE_RIG_SDK_REQUIRED=1, which turns the skip into a failure.
"""

from __future__ import annotations

import asyncio
import os
import types
import unittest

REQUIRED = os.getenv("M036_LIVE_RIG_SDK_REQUIRED") == "1"

try:  # the real SDK (C:\tmp\r1v, CI's ns-venv); bare CI has none
    from livekit import rtc as _rtc
    from livekit.agents.voice import io as _sdk_io  # noqa: F401
    _HAVE_SDK = True
except Exception:  # noqa: BLE001
    if REQUIRED:
        raise
    _HAVE_SDK = False


def _output():
    from tools import m036_live_providers as providers

    timeline = types.SimpleNamespace(now=lambda: 0.0, add=lambda *a, **k: None)
    recorder = types.SimpleNamespace(add=lambda *a, **k: None)
    _inp, out = providers.sdk_io(timeline, recorder, lambda *_: None, lambda *_: None)
    return providers, out


@unittest.skipUnless(_HAVE_SDK, "needs the LiveKit SDK")
class TestRigPlayoutMarker(unittest.IsolatedAsyncioTestCase):
    """bbca7083 / 97002006 (new arm): a long line filled the rig's playout queue,
    flush() raised QueueFull, the end marker was lost and the line 'played'
    silent until the S02 bound cut it. The marker now always lands."""

    async def test_flush_on_a_full_queue_keeps_the_end_marker(self):
        providers, out = _output()
        for _ in range(providers.OUTPUT_QUEUE_FRAMES):
            out.queue.put_nowait((out.generation, b"\x00\x00"))
        out.flush()  # raised asyncio.QueueFull before the fix
        items = [out.queue.get_nowait() for _ in range(out.queue.qsize())]
        self.assertEqual(items[-1], (out.generation, None))
        self.assertEqual(len(items), providers.OUTPUT_QUEUE_FRAMES + 1)

    async def test_a_frame_waiting_on_back_pressure_keeps_its_line(self):
        # Review finding 6: the generation was read AFTER the wait, so a cut
        # (clear_buffer) during it made the cut line's frame play at the start
        # of the next line.
        providers, out = _output()
        for _ in range(providers.OUTPUT_QUEUE_FRAMES):
            out.queue.put_nowait((out.generation, b"\x00\x00"))
        line = out.generation
        frame = _rtc.AudioFrame(b"\x01\x00" * 441, 22050, 1, 441)
        task = asyncio.ensure_future(out.capture_frame(frame))
        for _ in range(5):
            await asyncio.sleep(0)
        self.assertFalse(task.done())  # waiting on the full queue
        out.clear_buffer()             # the line is cut
        self.assertEqual(out.generation, line + 1)
        await asyncio.wait_for(task, 2)
        items = [out.queue.get_nowait() for _ in range(out.queue.qsize())]
        self.assertEqual([gen for gen, _ in items], [line])


if __name__ == "__main__":
    unittest.main()
