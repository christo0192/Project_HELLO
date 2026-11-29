"""M036 lane G: the live rig's playout end marker is never refused (test-only harness)."""

from __future__ import annotations

import types
import unittest


# ── rig: the playout end marker is never refused (test-only harness) ────────

try:  # the real SDK (C:\tmp\r1v); bare CI has none
    from livekit.agents.voice import io as _sdk_io  # noqa: F401
    _HAVE_SDK = True
except Exception:  # noqa: BLE001
    _HAVE_SDK = False


@unittest.skipUnless(_HAVE_SDK, "needs the LiveKit SDK")
class TestRigPlayoutMarker(unittest.IsolatedAsyncioTestCase):
    """bbca7083 / 97002006 (new arm): a long line filled the rig's playout queue,
    flush() raised QueueFull, the end marker was lost and the line 'played'
    silent until the S02 bound cut it. The marker now always lands."""

    async def test_flush_on_a_full_queue_keeps_the_end_marker(self):
        from tools import m036_live_providers as providers

        timeline = types.SimpleNamespace(now=lambda: 0.0, add=lambda *a, **k: None)
        recorder = types.SimpleNamespace(add=lambda *a, **k: None)
        _inp, out = providers.sdk_io(timeline, recorder, lambda *_: None, lambda *_: None)
        for _ in range(providers.OUTPUT_QUEUE_FRAMES):
            out.queue.put_nowait((out.generation, b"\x00\x00"))
        out.flush()  # raised asyncio.QueueFull before the fix
        items = [out.queue.get_nowait() for _ in range(out.queue.qsize())]
        self.assertEqual(items[-1], (out.generation, None))
        self.assertEqual(len(items), providers.OUTPUT_QUEUE_FRAMES + 1)


if __name__ == "__main__":
    unittest.main()
