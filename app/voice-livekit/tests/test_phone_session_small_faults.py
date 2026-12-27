"""Two faults of ``agent._run_phone_session`` that only show when something
else goes wrong: the metrics cannot be attached, or the garbage collector runs
while a reply is still playing.
"""

from __future__ import annotations

import asyncio
import gc
import types
import unittest
import weakref
from unittest.mock import patch

from tests import test_phone_inbound_session as calls


class SmallFaults(unittest.IsolatedAsyncioTestCase):
    async def test_a_session_that_takes_no_metrics_keeps_the_call(self):
        class Slotted(calls.Session):
            def __setattr__(self, name, value):
                if name == "_call_metrics":
                    raise AttributeError(name)
                super().__setattr__(name, value)

        with patch.object(calls, "Session", Slotted):
            call = calls.Call(["Hi, this is Asha."])
            result = await call.run()
        self.assertTrue(result.assessment_allowed)
        self.assertIn("attach_failed", call.stdout.getvalue())

    async def test_the_playout_watch_outlives_a_garbage_collection(self):
        waiting: list = []

        class Handle:
            interrupted = False

            async def wait_for_playout(self):
                playing = asyncio.get_running_loop().create_future()
                waiting.append(weakref.ref(playing))
                await playing

        class Speaking(calls.Session):
            def say(self, text, **kwargs):
                if not waiting and "speech_created" in self.handlers:
                    self.handlers["speech_created"](types.SimpleNamespace(speech_handle=Handle()))
                return super().say(text, **kwargs)

        collected: list = []

        async def collect():
            while not waiting:
                await asyncio.sleep(0.001)
            await asyncio.sleep(0)
            gc.collect()
            playing = waiting[0]()
            collected.append(playing is None)
            if playing is not None:
                playing.set_result(None)

        with patch.object(calls, "Session", Speaking):
            watcher = asyncio.create_task(collect())
            await calls.Call(["Hi, this is Asha."]).run()
            await asyncio.wait_for(watcher, 2)
        self.assertEqual(collected, [False])


if __name__ == "__main__":
    unittest.main()
